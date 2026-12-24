import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,appendFileSync,readSync,rmSync,openSync,closeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'tg-byte-proof-'));
for(const [key,rel] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'})){process.env[key]=join(root,rel);mkdirSync(join(root,rel),{recursive:true});}
const {TelegramConnector,STAGING_READ_BYTES,readStagingChunk}=await import('../lib/connectors/telegram.js');
const row=n=>JSON.stringify({peer_type:'user',peer_id:123,message_id:n,ts:'2026-06-06T10:00:00.000Z',sender_id:123,text:'synthetic 😀 漢 '+n,is_outgoing:false,raw:{}})+'\n';
test('legacy Unicode translation is bounded and restartable; later append reads only tail',async()=>{
 const file=join(root,'stage'),cursorPath=join(root,'cursor');const reads=[];
 const make=()=>{const c=new TelegramConnector({stagingFile:file,cursorPath,sourceLedgerPath:join(root,'ledger'),readStaging:(fd,b,o,l,p)=>{reads.push({length:l,position:p});return readSync(fd,b,o,l,p);}});c.appendLedgerRow=async()=>({appended:true,id:'synthetic'});return c;};
 try{
 const history=(JSON.stringify({text:'😀 漢'})+'\n').repeat(180000);writeFileSync(file,history);let c=make();await c.writeCursor({staging_offset:history.length});
 let result=await c.pollOnce();assert.equal(result.hasMore,true);assert.equal(result.appended,0);assert.ok((await c.readCursor()).staging_translation.bytes>0);assert.equal(reads.length,1);assert.ok(reads[0].length<=STAGING_READ_BYTES);
 c=make();for(let i=0;result.hasMore&&i<20;i++)result=await c.pollOnce();assert.equal(result.hasMore,false);assert.equal((await c.readCursor()).staging_byte_offset,Buffer.byteLength(history));assert.equal((await c.readCursor()).staging_offset,history.length);
 reads.length=0;const tail=row(9);appendFileSync(file,tail);result=await c.pollOnce();assert.equal(result.appended,1);assert.deepEqual(reads,[{length:Buffer.byteLength(tail),position:Buffer.byteLength(history)}]);
 reads.length=0;await c.pollOnce();assert.equal(reads.length,0);
 const bytes=Buffer.from(row(10));const emoji=bytes.indexOf(Buffer.from('😀'));appendFileSync(file,bytes.subarray(0,emoji+2));await c.pollOnce();assert.equal((await c.readCursor()).staging_byte_offset,Buffer.byteLength(history+tail));appendFileSync(file,bytes.subarray(emoji+2));result=await c.pollOnce();assert.equal(result.appended,1);assert.equal((await c.readCursor()).staging_offset,(history+tail+row(10)).length);
 const fd=openSync(file,'r');try{const short=readStagingChunk(fd,Buffer.byteLength(history),Buffer.byteLength(history+tail),(fd,b,o,l,p)=>readSync(fd,b,o,Math.min(l,3),p));assert.equal(short.text,tail);}finally{closeSync(fd);}
 const caught=(await c.readCursor()).staging_byte_offset;
 const huge=JSON.stringify({peer_type:'user',peer_id:123,message_id:99,ts:'2026-06-06T10:00:00.000Z',sender_id:123,text:'valid',raw:{payload:'x'.repeat(STAGING_READ_BYTES*2+10)}})+'\n';
 appendFileSync(file,huge.slice(0,-1));let loops=0;do{result=await c.pollOnce();assert.equal(result.appended,0);assert.equal((await c.readCursor()).staging_byte_offset,caught);assert.ok(++loops<10);}while(result.hasMore);
 reads.length=0;await c.pollOnce();assert.equal(reads.length,0);appendFileSync(file,'\n'+row(100));let totalAppended=0;do{reads.length=0;result=await c.pollOnce();totalAppended+=result.appended;assert.ok(reads.reduce((n,r)=>n+r.length,0)<=STAGING_READ_BYTES);assert.ok(++loops<20);}while(result.hasMore);assert.equal(totalAppended,2);assert.equal((await c.readCursor()).staging_byte_offset,caught+Buffer.byteLength(huge+row(100)));assert.ok(reads.every(r=>r.length<=STAGING_READ_BYTES));
 }finally{rmSync(root,{recursive:true,force:true});}
});
