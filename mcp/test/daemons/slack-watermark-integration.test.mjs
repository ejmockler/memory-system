import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,appendFileSync,statSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root=mkdtempSync(join(tmpdir(),'slack-watermark-'));
process.env.MEMORY_ROOT=root;
for(const [key,leaf] of Object.entries({POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',HOOKS_BASE_DIR:'hooks',DAEMONS_BASE_DIR:'daemons'})){
 process.env[key]=join(root,leaf);mkdirSync(join(root,leaf),{recursive:true});
}
process.env.MEMORY_QUERYD='off';process.env.MEMORY_TEST_STUB_EMBEDDER='1';
const wm=await import('../../../daemons/watermark.js');
mkdirSync(wm.SOURCES_DIR,{recursive:true});mkdirSync(wm.WATERMARK_STATE_DIR,{recursive:true});
const mods={stage0:{dispatch:()=>({decision:'DROP',reason:'fixture'})},salience:null,promote:null,normalizeSourceEvent:null,localEmbedBatch:null,indexCache:null};
wm._setCascadeModsForTest(mods);
after(()=>rmSync(root,{recursive:true,force:true}));
const row=(source,id)=>JSON.stringify({id,source,source_msg_id:id,ts:new Date().toISOString(),raw_content:{text:'synthetic'},parties:['user'],attachments:[],checksum:'synthetic'})+'\n';
test('Slack lane commits only Slack; periodic selection preserves other source processing',async()=>{
 writeFileSync(join(wm.SOURCES_DIR,'slack.jsonl'),row('slack','s1'));
 writeFileSync(join(wm.SOURCES_DIR,'mail.jsonl'),row('mail','m1'));
 const result=await wm.drainSourceLedgerOnce('slack');assert.equal(result.progress,true);assert.equal(result.backlog,false);
 assert.equal(wm.readSourceCursor('mail'),null);assert.equal(wm.readSourceCursor('slack').last_event_id,'s1');
 const tick=await wm.tickSourcesOnce({excludeSources:['slack']});assert.equal(tick.sources_walked,1);assert.equal(wm.readSourceCursor('mail').last_event_id,'m1');
});
test('module outage preserves cursor; successful later drain commits appended row',async()=>{
 const before=wm.readSourceCursor('slack').last_offset;
 appendFileSync(join(wm.SOURCES_DIR,'slack.jsonl'),row('slack','s2'));
 wm._setCascadeModsForTest(null);
 wm._setCascadeLoadFailureForTest(new Error('fixture outage'));
 // Remove the override so the real loader failure seam is reached.
 const stalled=await wm.drainSourceLedgerOnce('slack');assert.equal(stalled.progress,false);assert.equal(stalled.backlog,true);assert.equal(wm.readSourceCursor('slack').last_offset,before);
 wm._setCascadeLoadFailureForTest(null);wm._setCascadeModsForTest(mods);const recovered=await wm.drainSourceLedgerOnce('slack');assert.equal(recovered.progress,true);assert.equal(recovered.backlog,false);assert.equal(wm.readSourceCursor('slack').last_event_id,'s2');
});
test('partial line remains uncommitted until completed by append',async()=>{
 const path=join(wm.SOURCES_DIR,'slack.jsonl'),before=wm.readSourceCursor('slack').last_offset,line=row('slack','s3');
 appendFileSync(path,line.slice(0,-1));const partial=await wm.drainSourceLedgerOnce('slack');assert.equal(partial.progress,false);assert.equal(partial.backlog,true);assert.equal(wm.readSourceCursor('slack').last_offset,before);
 appendFileSync(path,'\n');await wm.drainSourceLedgerOnce('slack');assert.equal(BigInt(wm.readSourceCursor('slack').last_offset),BigInt(statSync(path).size));assert.equal(wm.readSourceCursor('slack').last_event_id,'s3');
});
test('real bounded tail leaves durable backlog then drains remaining rows without new append',async()=>{
 const path=join(wm.SOURCES_DIR,'slack.jsonl');
 for(let i=0;i<90;i++)appendFileSync(path,JSON.stringify({id:`backlog-${i}`,source:'slack',source_msg_id:`backlog-${i}`,ts:new Date().toISOString(),raw_content:{text:'x'.repeat(32768)},parties:['user'],attachments:[],checksum:'synthetic'})+'\n');
 const first=await wm.drainSourceLedgerOnce('slack');assert.equal(first.progress,true);assert.equal(first.backlog,true);
 const mid=BigInt(wm.readSourceCursor('slack').last_offset);assert.ok(mid<BigInt(statSync(path).size));
 let remaining=89;while(remaining--){const next=await wm.drainSourceLedgerOnce('slack');assert.equal(next.progress,true);assert.equal(next.backlog,remaining>0);}assert.equal(wm.readSourceCursor('slack').last_event_id,'backlog-89');
 const idle=await wm.drainSourceLedgerOnce('slack');assert.equal(idle.progress,false);assert.equal(idle.backlog,false);
});
test('source selection excludes file existence probes before touching other ledgers',async()=>{
 const fs=(await import('node:fs')).default,{syncBuiltinESMExports}=await import('node:module');
 const original=fs.existsSync,probes=[];
 fs.existsSync=path=>{probes.push(String(path));return original(path);};syncBuiltinESMExports();
 try{
  wm.listSourceLedgers({onlySources:['slack']});assert.deepEqual(probes.filter(p=>p.endsWith('.jsonl')),[join(wm.SOURCES_DIR,'slack.jsonl')]);
  probes.length=0;wm.listSourceLedgers({excludeSources:['slack']});assert.ok(!probes.includes(join(wm.SOURCES_DIR,'slack.jsonl')));
 }finally{fs.existsSync=original;syncBuiltinESMExports();}
});
test('local sources independently commit durable tails and captured-only source remains unacknowledged',async()=>{
 for(const source of ['telegram','imessage','git-log']) {
  writeFileSync(join(wm.SOURCES_DIR,source+'.jsonl'),row(source,source+'-fixture'));
  const result=await wm.drainSourceLedgerOnce(source);assert.equal(result.progress,true);assert.equal(result.backlog,false);assert.equal(wm.readSourceCursor(source).last_event_id,source+'-fixture');
 }
 writeFileSync(join(wm.SOURCES_DIR,'screentime.jsonl'),row('screentime','capture-only'));
 const blocked=await wm.drainSourceLedgerOnce('screentime');assert.equal(blocked.blocked,true);assert.equal(wm.readSourceCursor('screentime'),null);
});

test('native entrypoint limits rows; manual tick retains larger batch and blanks advance',async()=>{
 const path=join(wm.SOURCES_DIR,'slack.jsonl');
 for(let i=0;i<41;i++)appendFileSync(path,row('slack','bounded-'+i));
 await wm.drainSourceLedgerOnce('slack');assert.equal(wm.readSourceCursor('slack').last_event_id,'bounded-15');
 await wm.drainSourceLedgerOnce('slack');assert.equal(wm.readSourceCursor('slack').last_event_id,'bounded-31');
 const manual=await wm.tickSourcesOnce({onlySources:['slack']});assert.equal(manual.rows_read,9);
 for(let i=0;i<40;i++)appendFileSync(path,row('slack','manual-'+i));
 const large=await wm.tickSourcesOnce({onlySources:['slack']});assert.equal(large.rows_read,40);
 appendFileSync(path,' \n\n');assert.equal((await wm.drainSourceLedgerOnce('slack')).backlog,false);
});
test('actual native queue continues bounded source batches fairly without more hints',async()=>{
 const {startLocalLedgerWake}=await import('../../../daemons/local-ledger-wake.js');
 const {EventEmitter}=await import('node:events');
 const path=join(wm.SOURCES_DIR,'slack.jsonl');
 for(let i=0;i<35;i++)appendFileSync(path,row('slack','queue-'+i));
 appendFileSync(join(wm.SOURCES_DIR,'mail.jsonl'),row('mail','queue-mail'));
 let time=0,id=0;const timers=new Map(),calls=[];
 const runner=startLocalLedgerWake({sources:['slack','mail'],directory:wm.SOURCES_DIR,
  drain:async source=>{calls.push(source);return wm.drainSourceLedgerOnce(source);},
  now:()=>time,watch:()=>{const e=new EventEmitter();e.close=()=>{};return e;},
  setTimer:(fn,ms)=>{timers.set(++id,{fn,at:time+ms});return id;},clearTimer:key=>timers.delete(key)});
 try{
  for(let n=0;n<20;n++){
   await new Promise(resolve=>setImmediate(resolve));
   const entry=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];if(!entry)break;
   timers.delete(entry[0]);time=entry[1].at;entry[1].fn();
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['slack','mail','slack','slack']);assert.equal(timers.size,0);
  assert.equal(wm.readSourceCursor('slack').last_event_id,'queue-34');
 }finally{await runner.stop();}
});
