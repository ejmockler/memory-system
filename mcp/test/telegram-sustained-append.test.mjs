import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,appendFileSync,readSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const pythonModule=fileURLToPath(new URL('../lib/connectors/telegram',import.meta.url));
function produce(file, row) {
 const code="import sys,json;sys.path.insert(0,sys.argv[1]);from telegram_history import CaptureStore;s=CaptureStore(sys.argv[2]+'.sqlite',sys.argv[2]);s.append(json.loads(sys.stdin.read()));s.close()";
 const r=spawnSync('python3',['-c',code,pythonModule,file],{input:row,encoding:'utf8'});assert.equal(r.status,0,r.stderr);
}
const root=mkdtempSync(join(tmpdir(),'tg-append-progress-'));
for(const [k,p] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'})){process.env[k]=join(root,p);mkdirSync(join(root,p),{recursive:true});}
const {TelegramConnector}=await import('../lib/connectors/telegram.js');
const event=(id,padding='')=>JSON.stringify({peer_type:'user',peer_id:123,message_id:id,ts:'2026-06-06T10:00:00.000Z',sender_id:123,text:'synthetic 😀',is_outgoing:false,raw:{padding}})+'\n';
test('oversized retained row advances while legitimate complete records continue to append',async()=>{
 const file=join(root,'stage');const c=new TelegramConnector({stagingFile:file,sourceLedgerPath:join(root,'ledger'),cursorPath:join(root,'cursor')});
 writeFileSync(file,event(1,'x'.repeat(3*1024*1024)).slice(0,-1));
 let bytes=0;c._readStaging=(...args)=>{const n=readSync(...args);bytes+=n;return n;};
 const turn=async()=>{bytes=0;const result=await c.pollOnce();assert.ok(bytes<=1024*1024);return result;};
 for(let i=0;i<8;i++){const r=await turn();if(!r.hasMore)break;}
 appendFileSync(file,'\n');let appended=0;
 for(let i=0;i<12;i++){produce(file,event(i+2));const r=await turn();appended+=r.appended;assert.equal(r.errors,0);}
 const state=await c.readCursor();console.log(JSON.stringify({turns:12,appended,acknowledgedBytes:state?.staging_byte_offset||0,verificationBytes:c._stagingVerification?.bytes||0}));
 assert.equal(appended,13);
 assert.ok(appended>0,'legitimate append traffic must not indefinitely restart retained-row verification');
});
test.after(()=>rmSync(root,{recursive:true,force:true}));

test('producer proof retains nanosecond revision only across its own appends and renews after external rewrite',async()=>{
 const {readFileSync,statSync,renameSync}=await import('node:fs');
 const dir=join(root,'proof');mkdirSync(dir,{mode:0o700});const file=join(dir,'stage');
 produce(file,event(50));const a=JSON.parse(readFileSync(file+'.append-proof.json'));
 const st=statSync(file,{bigint:true});assert.equal(a.revision,`${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
 produce(file,event(51));const b=JSON.parse(readFileSync(file+'.append-proof.json'));assert.equal(b.generation,a.generation);
 // Completed append before proof publication simulates the conservative crash cut.
 appendFileSync(file,event(52));produce(file,event(53));const c=JSON.parse(readFileSync(file+'.append-proof.json'));assert.notEqual(c.generation,b.generation);
 writeFileSync(file+'.append-proof.json','broken');produce(file,event(54));const d=JSON.parse(readFileSync(file+'.append-proof.json'));assert.notEqual(d.generation,c.generation);
 writeFileSync(join(dir,'new'),event(55));renameSync(join(dir,'new'),file);produce(file,event(56));const e=JSON.parse(readFileSync(file+'.append-proof.json'));assert.notEqual(e.identity,d.identity);assert.notEqual(e.generation,d.generation);
 assert.deepEqual(readFileSync(file,'utf8').trim().split('\n').map(x=>JSON.parse(x).message_id),[55,56]);
});

test('stale proof never authenticates unsupported same-inode rewrite',async()=>{
 const {readFileSync}=await import('node:fs');const dir=join(root,'rewrite');mkdirSync(dir,{mode:0o700});const file=join(dir,'stage');
 produce(file,event(70));const c=new TelegramConnector({stagingFile:file,sourceLedgerPath:join(dir,'ledger'),cursorPath:join(dir,'cursor')});
 const append=c.appendLedgerRow.bind(c);let once=true;c.appendLedgerRow=async row=>{const r=await append(row);if(once){once=false;writeFileSync(file,event(71));}return r;};
 const r=await c.pollOnce();assert.equal(r.retryable,true);assert.equal((await c.readCursor()).staging_byte_offset,undefined);
 assert.equal((await c.pollOnce()).appended,1);assert.equal(readFileSync(join(dir,'ledger'),'utf8').trim().split('\n').length,2);
});

test('post-append commit settles across continuing cooperating appends without repeating source writes',async()=>{
 const dir=join(root,'commit');mkdirSync(dir,{mode:0o700});const file=join(dir,'stage');
 writeFileSync(file,event(90,'x'.repeat(3*1024*1024)));
 const c=new TelegramConnector({stagingFile:file,sourceLedgerPath:join(dir,'ledger'),cursorPath:join(dir,'cursor')});
 let calls=0,bytes=0;const append=c.appendLedgerRow.bind(c);
 c.appendLedgerRow=async row=>{calls++;const r=await append(row);if(calls===1)produce(file,event(91));return r;};
 c._readStaging=(...args)=>{const n=readSync(...args);bytes+=n;return n;};
 for(let i=0;i<20;i++){if(c._stagingPendingCommit)produce(file,event(100+i));bytes=0;const r=await c.pollOnce();assert.ok(bytes<=1024*1024);assert.equal(r.errors,0);if(!r.hasMore)break;}
 assert.ok((await c.readCursor()).staging_byte_offset>3*1024*1024);assert.equal(c._stagingPendingCommit,null);
 const {readFileSync}=await import('node:fs');const rows=readFileSync(join(dir,'ledger'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows.length,calls);assert.equal(new Set(rows.map(r=>r.source_msg_id)).size,rows.length);
});

test('abrupt producer exit after staging fsync before proof leaves replayable pending row',async()=>{
 const {readFileSync}=await import('node:fs');const dir=join(root,'crash');mkdirSync(dir,{mode:0o700});const file=join(dir,'stage');
 const code="import sys,json,os;sys.path.insert(0,sys.argv[1]);import telegram_history as h;s=h.CaptureStore(sys.argv[2]+'.sqlite',sys.argv[2]);h.publish_append_proof=lambda *a:os._exit(71);s.append(json.loads(sys.stdin.read()))";
 const r=spawnSync('python3',['-c',code,pythonModule,file],{input:event(120),encoding:'utf8'});assert.equal(r.status,71);
 produce(file,event(120));const rows=readFileSync(file,'utf8').trim().split('\n');assert.equal(rows.length,1);assert.equal(JSON.parse(rows[0]).message_id,120);
 const proof=JSON.parse(readFileSync(file+'.append-proof.json'));assert.equal(proof.schema,1);
 const c=new TelegramConnector({stagingFile:file,sourceLedgerPath:join(dir,'ledger'),cursorPath:join(dir,'cursor')});assert.equal((await c.pollOnce()).appended,1);
});
