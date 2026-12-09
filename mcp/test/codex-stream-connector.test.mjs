import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root=realpathSync(mkdtempSync(join(tmpdir(),'codex-connector-event-')));
for(const d of ['policy','ledgers','storage','connectors'])mkdirSync(join(root,d));
Object.assign(process.env,{MEMORY_ROOT:root,POLICY_BASE_DIR:join(root,'policy'),STORAGE_BASE_DIR:join(root,'storage'),LEDGERS_BASE_DIR:join(root,'ledgers'),CONNECTORS_BASE_DIR:join(root,'connectors'),CODEX_CLI_CONSENT_BASIS:'first_party'});
process.on('exit',()=>rmSync(root,{recursive:true,force:true}));
const {CodexCliConnector}=await import('../lib/connectors/codex-cli.js');
const line=(role,text)=>JSON.stringify({type:'response_item',timestamp:'2026-11-21T00:00:00Z',payload:{type:'message',role,content:[{type:'text',text}]}})+'\n';
function connector(name){const d=join(root,name);mkdirSync(d);return {f:join(d,'rollout-test.jsonl'),ledger:join(d,'ledger.jsonl'),cursor:join(d,'state.json'),c:new CodexCliConnector({sourceLedgerPath:join(d,'ledger.jsonl'),cursorPath:join(d,'state.json')})};}
const rows=p=>existsSync(p)?readFileSync(p,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
async function drain(c,f){let r;do{r=await c.drainFile(f,{maxBytes:53});}while(r.hasMore);}
test('actual connector preserves existing cursor maps and durable replay IDs across restart',async()=>{
 const x=connector('restart');await x.c.writeCursor({per_session_cursors:{old:3},per_session_offsets:{old:42},last_cursor_advance_ts:null});
 await writeFile(x.f,JSON.stringify({type:'session_meta',payload:{id:'new',cwd:'/fixture'}})+'\n'+line('user','Please explain the synthetic fixture result in detail.'));
 await drain(x.c,x.f);assert.equal(rows(x.ledger).length,0);
 const c=new CodexCliConnector({sourceLedgerPath:x.ledger,cursorPath:x.cursor});await appendFile(x.f,line('assistant','The synthetic fixture verifies incremental source ingestion with a durable cursor.'));
 await drain(c,x.f);assert.equal(rows(x.ledger).length,1);assert.equal(rows(x.ledger)[0].source_msg_id,'codex:new:0');
 assert.equal((await c.readCursor()).per_session_offsets.old,42);assert.equal((await c.readCursor()).per_session_cursors.old,3);
 await drain(new CodexCliConnector({sourceLedgerPath:x.ledger,cursorPath:x.cursor}),x.f);assert.equal(rows(x.ledger).length,1);
 assert.equal(readFileSync(x.cursor,'utf8').includes('Please explain'),false);
 c.sessionsGlobs=[x.f];await c.pollOnce();assert.equal(rows(x.ledger).length,1);
});
test('actual append error retains unacknowledged turn for retry',async()=>{
 const x=connector('retry');await writeFile(x.f,JSON.stringify({type:'session_meta',payload:{id:'retry'}})+'\n'+line('user','Describe this synthetic recovery fixture in detail.')+line('assistant','The synthetic recovery fixture confirms append-before-checkpoint ordering.'));
 const original=x.c.appendLedgerRow.bind(x.c);let failed=false;x.c.appendLedgerRow=async r=>{if(!failed){failed=true;throw new Error('injected');}return original(r);};
 await assert.rejects(drain(x.c,x.f),/injected/);await drain(x.c,x.f);assert.equal(rows(x.ledger).length,1);assert.equal(rows(x.ledger)[0].source_msg_id,'codex:retry:0');
});
test('legacy acknowledged history is not reappended during streaming adoption',async()=>{
 const x=connector('adopt');await x.c.writeCursor({per_session_cursors:{prior:0}});await writeFile(x.f,JSON.stringify({type:'session_meta',payload:{id:'prior'}})+'\n'+line('user','An older acknowledged synthetic question.')+line('assistant','An older acknowledged synthetic answer.')+line('user','A newly completed synthetic question.')+line('assistant','A newly completed synthetic answer.'));
 await drain(x.c,x.f);assert.deepEqual(rows(x.ledger).map(r=>r.source_msg_id),['codex:prior:1']);
});

test('unchanged validated legacy rollout is skipped without parsing or cursor writes',async()=>{
 const x=connector('legacy-complete');await writeFile(x.f,'not JSON: validated legacy bytes\n');
 const {stat}=await import('node:fs/promises');const st=await stat(x.f);
 await x.c.writeCursor({per_session_file_meta:{'rollout-test.jsonl':{size:st.size,mtime_ms:st.mtimeMs,ingest_complete:true}},per_session_offsets:{'rollout-test.jsonl':st.size},per_session_cursors:{prior:0}});
 const before=readFileSync(x.cursor,'utf8');const r=await x.c.drainFile(x.f);
 assert.equal(r.legacyUnchanged,true);assert.equal(r.sourceBytesRead,0);assert.equal(readFileSync(x.cursor,'utf8'),before);
 await appendFile(x.f,JSON.stringify({type:'session_meta',payload:{id:'new-history'}})+'\n'+line('user','A fresh synthetic question after the validated history.')+line('assistant','A fresh synthetic answer after the validated history.'));
 await drain(x.c,x.f);assert.equal(rows(x.ledger).length,1);
});

test('durable stream checkpoints contain only source spans for developer user and partial content',async()=>{
 const x=connector('private-spans');const secret='PRIVATE-SYNTHETIC-PROMPT-漢字';
 await writeFile(x.f,line('developer',secret)+line('user',secret)+line('assistant',secret).slice(0,-12));await drain(x.c,x.f);
 const {readdir}=await import('node:fs/promises');const names=await readdir(x.cursor+'.streams');
 const raw=readFileSync(join(x.cursor+'.streams',names[0]),'utf8');const state=JSON.parse(raw);
 assert.equal(state.version,2);assert.ok(state.user.start>=0);assert.ok(state.developers[0].end>0);assert.ok(state.offset>state.lineStart);
 for(const value of [secret,Buffer.from(secret).toString('base64'),'fragment','"text"'])assert.equal(raw.includes(value),false);
 await appendFile(x.f,line('assistant',secret).slice(-12));
 await drain(new CodexCliConnector({sourceLedgerPath:x.ledger,cursorPath:x.cursor}),x.f);
 assert.equal(rows(x.ledger).length,1);
});
