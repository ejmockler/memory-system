import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,renameSync,readSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'tg-integrity-'));
for(const [k,p] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'})){process.env[k]=join(root,p);mkdirSync(join(root,p),{recursive:true});}
const {TelegramConnector,computeSourceMsgId}=await import('../lib/connectors/telegram.js');
const event=id=>JSON.stringify({peer_type:'user',peer_id:123,message_id:id,ts:'2026-06-06T10:00:00.000Z',sender_id:123,text:'synthetic 😀',is_outgoing:false,raw:{}})+'\n';
function setup(name){const dir=join(root,name);mkdirSync(dir);const file=join(dir,'stage');const ledger=join(dir,'ledger');return {dir,file,ledger,c:new TelegramConnector({stagingFile:file,sourceLedgerPath:ledger,cursorPath:join(dir,'cursor')})};}
test('same inode truncate/regrow never combines a cached old prefix with a new valid record',async()=>{
 const {file,ledger,c}=setup('regrow');const old=event(1),fresh=event(2);const cut=old.indexOf('text');writeFileSync(file,old.slice(0,cut));assert.equal((await c.pollOnce()).appended,0);writeFileSync(file,fresh);const r=await c.pollOnce();assert.equal(r.appended,1);const rows=readFileSync(ledger,'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows.length,1);assert.equal(rows[0].source_msg_id,computeSourceMsgId(123,2,0));
});
test('replacement while a real source append is awaited is read from its beginning next pass',async()=>{
 const {file,ledger,c,dir}=setup('replace');writeFileSync(file,event(3));const append=c.appendLedgerRow.bind(c);let once=true;c.appendLedgerRow=async row=>{const r=await append(row);if(once){once=false;writeFileSync(join(dir,'new'),event(4));renameSync(join(dir,'new'),file);}return r;};await c.pollOnce();await c.pollOnce();const rows=readFileSync(ledger,'utf8').trim().split('\n').map(JSON.parse);assert.deepEqual(rows.map(r=>r.source_msg_id),[3,4].map(id=>computeSourceMsgId(123,id,0)));
});
test('rewrite during descriptor read refuses mixed bytes and leaves cursor unacknowledged',async()=>{
 const {file,ledger,c}=setup('during-read');writeFileSync(file,event(5));let once=true;
 c._readStaging=(fd,b,o,l,pos)=>{const n=readSync(fd,b,o,l,pos);if(once){once=false;writeFileSync(file,event(6));}return n;};
 const refused=await c.pollOnce();assert.equal(refused.appended,0);assert.equal(refused.retryable,true);assert.equal((await c.readCursor()).staging_byte_offset,undefined);
 assert.equal((await c.pollOnce()).appended,1);const rows=readFileSync(ledger,'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows[0].source_msg_id,computeSourceMsgId(123,6,0));
});
test('same inode rewrite during awaited append cannot acknowledge replacement bytes',async()=>{
 const {file,ledger,c}=setup('commit-rewrite');writeFileSync(file,event(7));const append=c.appendLedgerRow.bind(c);let once=true;
 c.appendLedgerRow=async row=>{const r=await append(row);if(once){once=false;writeFileSync(file,event(8));}return r;};
 const refused=await c.pollOnce();assert.equal(refused.retryable,true);assert.equal((await c.readCursor()).staging_byte_offset,undefined);
 assert.equal((await c.pollOnce()).appended,1);const rows=readFileSync(ledger,'utf8').trim().split('\n').map(JSON.parse);assert.deepEqual(rows.map(r=>r.source_msg_id),[7,8].map(id=>computeSourceMsgId(123,id,0)));
});


test('changed large partial verification shares the turn budget and settles quietly after appends stop',async()=>{
 const {file,ledger,c}=setup('budget-tail');
 const large=JSON.parse(event(20));large.raw={padding:'x'.repeat(3*1024*1024)};
 const line=JSON.stringify(large)+'\n';writeFileSync(file,line.slice(0,-1));
 let bytes=0;c._readStaging=(...args)=>{const n=readSync(...args);bytes+=n;return n;};
 const turn=async()=>{bytes=0;const r=await c.pollOnce();assert.ok(bytes<=1024*1024,`read ${bytes}`);return r;};
 let r;for(let i=0;i<10;i++){r=await turn();if(!r.hasMore)break;}
 assert.equal(r.hasMore,false);await turn();assert.equal(bytes,0);
 const {appendFileSync}=await import('node:fs');appendFileSync(file,'\n');
 r=await turn();assert.equal(r.hasMore,true);assert.equal(r.appended,0);
 // A further append changes the snapshot: verification restarts, never
 // acknowledging an incompletely verified prefix. Finite traffic then drains.
 appendFileSync(file,event(21));let total=0;
 for(let i=0;i<20;i++){r=await turn();total+=r.appended;if(!r.hasMore)break;}
 assert.equal(r.hasMore,false);assert.equal(total,2);
 assert.equal(readFileSync(ledger,'utf8').trim().split('\n').length,2);
 await turn();assert.equal(bytes,0);
});

test('post-append verification continues without reappending rows or exceeding total read budget',async()=>{
 const {file,ledger,c}=setup('budget-commit');
 const large=JSON.parse(event(30));large.raw={padding:'x'.repeat(3*1024*1024)};
 writeFileSync(file,JSON.stringify(large)+'\n');let calls=0,bytes=0;
 const {appendFileSync}=await import('node:fs');const append=c.appendLedgerRow.bind(c);
 c.appendLedgerRow=async row=>{calls++;const result=await append(row);if(calls===1)appendFileSync(file,event(31));return result;};
 c._readStaging=(...args)=>{const n=readSync(...args);bytes+=n;return n;};
 let r,total=0;for(let i=0;i<30;i++){bytes=0;r=await c.pollOnce();assert.ok(bytes<=1024*1024);total+=r.appended;if(!r.hasMore)break;}
 // The selected snapshot can finish before newly appended data; a subsequent
 // source wake (or explicit call here) drains that later snapshot.
 bytes=0;r=await c.pollOnce();assert.ok(bytes<=1024*1024);total+=r.appended;
 assert.equal(total,2);assert.equal(calls,2);
 assert.equal(readFileSync(ledger,'utf8').trim().split('\n').length,2);
});

test('chunk-leading Unicode format character preserves exact bytes and the following cursor',async()=>{
 const {file,ledger,c}=setup('format-character');
 const base=JSON.parse(event(40));base.text='';base.raw={padding:'',suffix:'x'};
 const prefix=JSON.stringify(base).split('"padding":"')[0]+'"padding":"';
 base.raw.padding='x'.repeat(1024*1024-Buffer.byteLength(prefix))+'\uFEFFkept';
 const line=JSON.stringify(base)+'\n';assert.equal(Buffer.from(line).subarray(1024*1024,1024*1024+3).toString(),'\uFEFF');
 writeFileSync(file,line+event(41));
 let result;for(let i=0;i<8;i++){result=await c.pollOnce();if(!result.hasMore)break;}
 assert.equal(result.hasMore,false);
 assert.equal((await c.readCursor()).staging_byte_offset,Buffer.byteLength(line+event(41)));
 assert.deepEqual(readFileSync(ledger,'utf8').trim().split('\n').map(x=>JSON.parse(x).source_msg_id),[40,41].map(id=>computeSourceMsgId(123,id,0)));
});
test('file-leading BOM remains parseable and consumes its original three bytes',async()=>{
 const {file,ledger,c}=setup('stream-marker');const body='\uFEFF'+event(42);
 writeFileSync(file,body);assert.equal((await c.pollOnce()).appended,1);
 assert.equal((await c.readCursor()).staging_byte_offset,Buffer.byteLength(body));
 assert.equal(JSON.parse(readFileSync(ledger,'utf8')).source_msg_id,computeSourceMsgId(123,42,0));
});
test.after(()=>rmSync(root,{recursive:true,force:true}));
