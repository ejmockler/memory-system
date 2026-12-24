import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,appendFileSync,renameSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'tg-event-proof-'));
for(const [key,rel] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'})) {process.env[key]=join(root,rel);mkdirSync(join(root,rel),{recursive:true});}
const {TelegramConnector}=await import('../lib/connectors/telegram.js');
const {watchTelegramStaging}=await import('../lib/connectors/telegram-events.js');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<300;i++){if(fn())return;await sleep(10);}throw Error('bounded fixture deadline');}
const evt=n=>JSON.stringify({peer_type:'user',peer_id:123,message_id:n,ts:'2026-06-06T10:00:00.000Z',sender_id:123,text:'synthetic 😀 '+n,is_outgoing:false,is_self:false,raw:{}})+'\n';
test('real directory events preserve capped backlog, partial Unicode, busy append, rotation and restart',async()=>{
 const dir=join(root,'staging');mkdirSync(dir);const file=join(dir,'telegram.jsonl');
 const cursorPath=join(root,'connectors','cursor.json');let appended=[],calls=0,active=0,maxActive=0,runner,failNext=false,injectRace=false;
 function connector(){const c=new TelegramConnector({stagingFile:file,cursorPath,sourceLedgerPath:join(root,'storage','synthetic.jsonl')});c.appendLedgerRow=async row=>{if(failNext){failNext=false;throw Error('synthetic');}if(injectRace){injectRace=false;appendFileSync(file,evt(8001));await sleep(30);}appended.push(row.source_msg_id);return {appended:true,id:row.source_msg_id};};return c;}
 let c=connector();
 function start(){runner=watchTelegramStaging({stagingFile:file,minIntervalMs:10,debounceMs:2,retryMs:10,drain:async()=>{calls++;active++;maxActive=Math.max(maxActive,active);try{return await c.pollOnce();}finally{active--;}}});}
 try{
  writeFileSync(file,Array.from({length:2001},(_,n)=>evt(n+1)).join(''));start();await until(()=>appended.length===2001);assert.ok(calls>=2);assert.equal(maxActive,1);
  await sleep(120);const idle=calls;await sleep(200);assert.equal(calls,idle);assert.equal(runner.status().scheduled,false);
  const partial=evt(7000);appendFileSync(file,partial.slice(0,-1));await until(()=>calls>idle);await sleep(120);assert.equal(appended.length,2001);const state=await c.readCursor();assert.equal(state.staging_offset,readFileSync(file,'utf8').length-(partial.length-1));
  appendFileSync(file,'\n');await until(()=>appended.length===2002);
  injectRace=true;appendFileSync(file,evt(8000));await until(()=>appended.length===2004);assert.equal(maxActive,1);
  failNext=true;appendFileSync(file,evt(9000));await until(()=>appended.length===2005);assert.ok((await c.readCursor()).staging_offset===readFileSync(file,'utf8').length);
  const replacement=evt(10000)+' '.repeat(readFileSync(file,'utf8').length)+'\n';writeFileSync(join(dir,'replacement'),replacement);renameSync(join(dir,'replacement'),file);await until(()=>appended.length===2006);assert.equal((await c.readCursor()).staging_offset,replacement.length);
  writeFileSync(file,evt(11000));await until(()=>appended.length===2007);
  await runner.stop();c=connector();const count=appended.length;start();await until(()=>!runner.status().active&&!runner.status().scheduled);await sleep(100);assert.equal(appended.length,count);
  for(let i=0;i<500;i++)appendFileSync(file,'\n');await until(()=>!runner.status().dirty&&!runner.status().active&&!runner.status().scheduled);await sleep(100);assert.equal(maxActive,1);assert.equal(appended.length,count);
 }finally{await runner?.stop();rmSync(root,{recursive:true,force:true});}
});
