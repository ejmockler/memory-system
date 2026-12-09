import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startLocalLedgerWake, stopWatermarkObservers, finishOwnedLedgerShutdown } from '../../../daemons/local-ledger-wake.js';
function fixture(drain, maintenance, extra = {}) {
 let time=0,id=0,inode=1; const timers=new Map(), observers=[];
 const f={timers,observers,get time(){return time;},allocations:0,replace(){inode++;},async advance(ms){
  const end=time+ms;
  for(let n=0;n<500;n++){
   for(let j=0;j<20;j++)await Promise.resolve();
   const t=[...timers].filter(([,v])=>v.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];
   if(!t){time=end;return;}time=t[1].at;timers.delete(t[0]);t[1].fn();
  }throw new Error('unbounded work');
 }};
 f.runner=startLocalLedgerWake({sources:['slack','mail','telegram'], directory:'/fixture/sources',drain,jobs:maintenance ? {'@maintenance':maintenance} : {},
  now:()=>time,stat:()=>({ino:inode,dev:1,size:0,isFile:()=>true,isDirectory:()=>true,isSymbolicLink:()=>false}),
  watch:(path,callback)=>{const o=new EventEmitter();o.hint=callback;o.path=path;o.closed=false;o.close=()=>o.closed=true;observers.push(o);return o;},
  setTimer:(fn,delay)=>{f.allocations++;timers.set(++id,{fn,at:time+delay});return id;},clearTimer:i=>timers.delete(i),...extra});return f;
}
test('shared round robin drains startup backlog with aggregate spacing and zero idle work',async()=>{
 const calls=[],counts={};const f=fixture(async source=>{calls.push(source);counts[source]=(counts[source]||0)+1;return{progress:true,backlog:source==='slack'&&counts[source]<4};});
 await f.advance(2000);assert.deepEqual(calls,['slack','mail','telegram','slack','slack','slack']);assert.equal(f.timers.size,0);
 await f.advance(10000);assert.equal(calls.length,6);await f.runner.stop();assert.ok(f.observers.every(o=>o.closed));
});
test('failing source retries finitely without starving other source or named maintenance job',async()=>{
 const calls=[];let periodic=0;const f=fixture(async source=>{calls.push(source);if(source==='slack')throw Error('fixture');return{};},async()=>periodic++);
 f.runner.wake('@maintenance');await f.advance(20000);assert.equal(calls.filter(s=>s==='slack').length,4);assert.equal(calls.filter(s=>s==='mail').length,1);assert.equal(calls.filter(s=>s==='telegram').length,1);assert.equal(periodic,1);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('unknown-name storm bounded by fixed dirty set and one timer; own cursor hints do not loop',async()=>{
 const calls=[];const f=fixture(async s=>{calls.push(s);return{};},undefined,{cursorDirectory:'/fixture/watermark-state'});await f.advance(1000);
 f.observers[0].hint('rename',null);const allocated=f.allocations;
 for(let i=0;i<1000;i++)f.observers[0].hint('change',null);
 assert.equal(f.allocations,allocated);assert.equal(f.timers.size,1);await f.advance(1000);assert.equal(calls.length,6);
 for(const s of ['slack','mail','telegram'])f.observers[2].hint('rename',s+'.json');await f.advance(1000);assert.equal(calls.length,6);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('mute transition resumes only affected source without new data',async()=>{
 let muted=true;const calls=[];const f=fixture(async s=>{calls.push(s);return{blocked:s==='mail'&&muted};},undefined,{cursorDirectory:'/fixture/watermark-state',blocked:s=>s==='mail'&&muted});await f.advance(1000);muted=false;f.observers[2].hint('rename','mail.json');await f.advance(1000);assert.deepEqual(calls,['slack','mail','telegram','mail']);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('expensive source cooldown is aggregate, not multiplied per ledger',async()=>{
 let release;const calls=[];const f=fixture(async s=>{calls.push(s);if(s==='slack')await new Promise(r=>release=r);return{};});await f.advance(0);await f.advance(1000);release();await f.advance(8999);assert.deepEqual(calls,['slack']);await f.advance(1);assert.deepEqual(calls,['slack','mail']);await f.advance(250);assert.deepEqual(calls,['slack','mail','telegram']);await f.runner.stop();
});
test('policy rescind wakes blocked backlog; ordinary fact writes do not rescan source ledgers',async()=>{
 let revoked=true;const calls=[];const f=fixture(async s=>{calls.push(s);return{blocked:s==='mail'&&revoked};},undefined,{policyPath:'/fixture/ledgers/memory.jsonl',blocked:s=>s==='mail'&&revoked});
 await f.advance(1000);assert.equal(calls.length,3);
 f.observers[2].hint('change','memory.jsonl');await f.advance(1000);assert.equal(calls.length,3);
 revoked=false;for(let i=0;i<1000;i++)f.observers[2].hint('change','memory.jsonl');await f.advance(1000);assert.deepEqual(calls,['slack','mail','telegram','mail']);assert.equal(f.timers.size,0);await f.runner.stop();assert.ok(f.observers.every(o=>o.closed));
});
test('root replacement during watch attachment fails closed and closes all handles',()=>{
 let inode=1;const observers=[];assert.throws(()=>startLocalLedgerWake({sources:['slack'],directory:'/fixture/sources',drain:async()=>({}),stat:()=>({ino:inode,dev:1,size:0,isFile:()=>true,isDirectory:()=>true,isSymbolicLink:()=>false}),watch:()=>{const o=new EventEmitter();o.closed=false;o.close=()=>o.closed=true;observers.push(o);if(observers.length===2)inode++;return o;}}),/changed_during_attachment/);assert.equal(observers.length,2);assert.ok(observers.every(o=>o.closed));
});
test('unnamed cursor storm coalesces disk policy checks outside native callbacks',async()=>{
 let reads=0;const f=fixture(async()=>({}),undefined,{cursorDirectory:'/fixture/watermark-state',blocked:()=>{reads++;return false;}});await f.advance(1000);const before=reads;
 for(let i=0;i<1000;i++)f.observers[2].hint('rename',null);
 assert.equal(reads,before);assert.equal(f.timers.size,1);await f.advance(1000);assert.equal(reads-before,3);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('derived jobs share source serialization, retry bounds and idle state',async()=>{
 const calls=[];let running=0,max=0;
 const work=async name=>{max=Math.max(max,++running);calls.push(name);await Promise.resolve();running--;if(name==='fail')throw Error('fixture');return{};};
 const f=fixture(s=>work(s),undefined,{jobs:{'@facts':()=>work('facts'),'@fail':()=>work('fail')}});
 await f.advance(20000);assert.equal(max,1);assert.equal(calls.filter(n=>n==='fail').length,4);assert.equal(calls.filter(n=>n==='facts').length,1);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('ledger, engagement and cursor events wake only their coalesced jobs',async()=>{
 const calls=[];const f=fixture(async s=>{calls.push(s);return{};},undefined,{policyPath:'/fixture/ledgers/memory.jsonl',cursorDirectory:'/fixture/watermark-state',jobs:{'@classify':()=>calls.push('classify'),'@lag':()=>calls.push('lag'),'@engagement':()=>calls.push('engagement')},ledgerJobs:['@classify'],sourceJobs:['@lag'],cursorJobs:['@lag'],jobFiles:[{path:'/fixture/policy/engagement-queue.jsonl',tasks:['@engagement']}]});
 await f.advance(3000);calls.length=0;
 const ledger=f.observers.find(o=>o.path==='/fixture/ledgers');const queue=f.observers.find(o=>o.path==='/fixture/policy');const cursor=f.observers.find(o=>o.path==='/fixture/watermark-state');
 for(let i=0;i<1000;i++){ledger.hint('change','memory.jsonl');queue.hint('rename','engagement-queue.jsonl');cursor.hint('rename','mail.json');}
 assert.equal(calls.length,0);assert.equal(f.timers.size,1);await f.advance(3000);assert.deepEqual(calls.sort(),['classify','engagement','lag']);assert.equal(f.timers.size,0);
 queue.hint('rename','engagement-queue.jsonl.draining.1');await f.advance(1000);assert.equal(calls.length,3);await f.runner.stop();assert.ok(f.observers.every(o=>o.closed));
});
test('production adapter plus real ledger ignores its own output and preserves a fact appended during work',async()=>{
 const {createDerivedMaintenance}=await import('../../../daemons/derived-ledger-input.js');
 const {mkdtempSync,writeFileSync,appendFileSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const root=mkdtempSync(join(tmpdir(),'derived-queue-')),path=join(root,'memory.jsonl');writeFileSync(path,'');
 let f,inject=false;const counts={thread:0,project:0,bm25:0};
 const hint=()=>f.observers.find(o=>o.path===root).hint('change','memory.jsonl');
 const append=kind=>{appendFileSync(path,JSON.stringify({kind,id:kind==='fact'?'fixture':undefined,content:'synthetic'})+'\n');hint();};
 const adapter=createDerivedMaintenance({ledgerPath:path,queuePath:'/fixture/policy/engagement-queue.jsonl',wake:n=>f.runner.wake(n),thread:async()=>{counts.thread++;append('reconstructed');if(inject){inject=false;append('fact');}return{};},project:()=>{counts.project++;append('reconstructed');return{};},bm25:()=>{counts.bm25++;append('policy.bm25_index_rebuild');return{action:'rebuilt'};},engagement:()=>({signals:0}),lag:()=>({}),queueExists:()=>false});
 try{f=fixture(async()=>({}),undefined,{...adapter,policyPath:path});await f.advance(10000);assert.deepEqual(counts,{thread:1,project:1,bm25:1});assert.equal(f.timers.size,0);
 inject=true;append('fact');await f.advance(10000);assert.equal(counts.thread,3);assert.ok(counts.project>=2&&counts.project<=3);assert.ok(counts.bm25>=2&&counts.bm25<=3);assert.equal(f.timers.size,0);const before={...counts};await f.advance(100000);assert.deepEqual(counts,before);
 }finally{await f?.runner.stop();rmSync(root,{recursive:true,force:true});}
});
test('missing queue rename progress retries finitely, not on a perpetual maintenance clock',async()=>{
 let calls=0;const f=fixture(async()=>({}),undefined,{jobs:{'@engagement':()=>{calls++;return{backlog:true,progress:false};}}});await f.advance(20000);assert.equal(calls,4);assert.equal(f.timers.size,0);await f.advance(100000);assert.equal(calls,4);f.runner.wake('@engagement');await f.advance(1000);assert.equal(calls,5);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('causal deadline fires once, native hint advances it, completed work goes idle',async()=>{
 let count=0;const f=fixture(async()=>({}),undefined,{jobs:{'@window':()=>++count===1?{nextDelayMs:10000}:{}}});
 await f.advance(2000);assert.equal(count,1);assert.equal(f.timers.size,1);
 f.runner.wake('@window');await f.advance(1000);assert.equal(count,2);assert.equal(f.timers.size,0);
 await f.advance(20000);assert.equal(count,2);await f.runner.stop();
});
test('future window eligibility runs without a new hint then clears timer',async()=>{
 let count=0;const f=fixture(async()=>({}),undefined,{jobs:{'@window':()=>++count===1?{nextDelayMs:1000}:{}}});
 await f.advance(1749);assert.equal(count,1);await f.advance(1);assert.equal(count,2);assert.equal(f.timers.size,0);await f.runner.stop();
});

// Integration boundary: aggregator contract -> production adapter -> wake queue.
test('partial aggregation failure retains future input deadlines after finite retries exhaust',async()=>{
 const {createDerivedMaintenance}=await import('../../../daemons/derived-ledger-input.js');
 const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const root=mkdtempSync(join(tmpdir(),'derived-failure-deadline-')),path=join(root,'memory.jsonl');
 writeFileSync(path,'');
 const base=Date.parse('2026-01-01T00:00:00Z'),seen=[];let f;
 const adapter=createDerivedMaintenance({ledgerPath:path,queuePath:'/fixture/policy/queue',wake:n=>f.runner.wake(n),wallNow:()=>base+f.time,paused:()=>false,
  thread:()=>{seen.push(f.time);return f.time<50000
   ? {errors:1,next_transition_ms:base+50000}
   : f.time<100001 ? {errors:1,next_transition_ms:base+100001} : {errors:0,next_transition_ms:null};},
  project:()=>({}),bm25:()=>({}),engagement:()=>({}),lag:()=>({}),queueExists:()=>false});
 try{
  f=fixture(async()=>({}),undefined,{...adapter,policyPath:path});
  await f.advance(20000);assert.equal(seen.length,4);
  assert.equal(f.timers.size,1,'finite retries exhausted but future input keeps one deadline');
  await f.advance(30000);assert.equal(seen.length,5);assert.equal(seen.at(-1),50000);
  await f.advance(50001);assert.equal(seen.length,6);assert.equal(seen.at(-1),100001);
  assert.equal(f.timers.size,0);
  await f.advance(100000);assert.equal(seen.length,6);
 }finally{await f?.runner.stop();rmSync(root,{recursive:true,force:true});}
});

test('companion-only source growth drains once; 10000 unchanged companion hints coalesce without a drain', async () => {
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'slack-companion-test-')));
 const directory=path.join(root,'sources');fs.mkdirSync(directory);
 const ledger=path.join(directory,'slack.jsonl');fs.writeFileSync(ledger,'a\n');
 let drains=0,ack=0,stats=0,f;
 try {
  f=fixture(async()=>{drains++;ack=fs.statSync(ledger).size;return{progress:true,backlog:false};},undefined,{
   sources:['slack'],directory,stat:p=>{stats++;return fs.lstatSync(p);}
  });
  await f.advance(1000);assert.equal(ack,2);assert.equal(drains,1);
  const observer=f.observers.find(o=>o.path===directory);assert.ok(observer);
  fs.appendFileSync(ledger,'b\n');
  observer.hint('rename','slack.jsonl.append-intent');
  await f.advance(1000);assert.equal(ack,4);assert.equal(drains,2);
  const before={drains,stats,timers:f.allocations};
  for(let i=0;i<10000;i++)observer.hint('rename','slack.jsonl.reconcile.json.tmp.abcdef');
  assert.equal(stats,before.stats,'native callbacks must not read disk');
  assert.equal(f.timers.size,1);
  await f.advance(1000);
  assert.equal(drains,before.drains);assert.equal(stats-before.stats,1);
  assert.equal(f.allocations-before.timers,1);assert.equal(f.timers.size,0);
  assert.equal(f.runner.status().dirty,false);
  await f.advance(10000);assert.equal(stats-before.stats,1);assert.equal(drains,before.drains);
 } finally {await f?.runner.stop();fs.rmSync(root,{recursive:true,force:true});}
});


test('health snapshot uses no source metadata and preserves failure across unrelated lane success',async()=>{
 let stats=0,calls=0;
 const f=fixture(async source=>{calls++;if(source==='slack')throw Error('fixture');return {progress:true};},undefined,{stat:()=>{stats++;return {ino:1,dev:1,size:0,isFile:()=>true,isDirectory:()=>true,isSymbolicLink:()=>false};}});
 await f.advance(800);let h=f.runner.healthStatus();assert.equal(h.backoff,true);assert.ok(h.nextRetryAt>Date.now());assert.ok(h.lastCursorProgressAt);assert.ok(h.consecutiveFailures>0);
 await f.advance(20000);h=f.runner.healthStatus();assert.equal(h.retryState,'exhausted');assert.equal(h.nextRetryAt,null);assert.equal(h.backoff,false);
 const before={stats,calls,allocations:f.allocations};for(let i=0;i<100;i++)f.runner.healthStatus();assert.deepEqual({stats,calls,allocations:f.allocations},before);
 await f.runner.stop();assert.equal(f.runner.healthStatus().watcherReady,false);
});

test('health reports either active lane until both have completed',async()=>{
 let endSource,endJob;
 const f=fixture(async source=>{if(source==='slack')await new Promise(r=>endSource=r);return{};},async()=>new Promise(r=>endJob=r),{laneShares:{main:.05,maintenance:.05},jobLanes:{'@maintenance':'maintenance'}});
 await f.advance(0);assert.equal(f.runner.healthStatus().running,true);endSource();await f.advance(1000);assert.equal(f.runner.healthStatus().running,true);endJob();await f.advance(1000);assert.equal(f.runner.healthStatus().running,false);await f.runner.stop();
});


test('maintenance progress is not source cursor progress',async()=>{
 const f=fixture(async()=>({}),async()=>({progress:true}));await f.advance(2000);
 assert.equal(f.runner.healthStatus().lastCursorProgressAt,null);await f.runner.stop();
});


test('cleanup failure attempts health close but never releases an uncertain ownership lease',async()=>{
 for(const fail of ['runner','health']){
  const calls=[];
  await assert.rejects(finishOwnedLedgerShutdown({
   stop:()=>stopWatermarkObservers({stop:async()=>{calls.push('runner');if(fail==='runner')throw Error('fixture');}}, {close:async()=>{calls.push('health');if(fail==='health')throw Error('fixture');}}),
   clearHeartbeat:()=>calls.push('clear'),releaseLock:()=>calls.push('release'),
  }));assert.deepEqual(calls,['runner','health']);
 }
});


test('policy failure after durable source work records one failed pass without false success', async () => {
 let completed = false;
 const f = fixture(async () => { completed = true; return { progress: true }; }, undefined, {
  blocked: () => { if (completed) throw Error('policy read failed'); return false; },
 });
 await f.advance(0);
 const health = f.runner.healthStatus();
 assert.equal(health.lastSuccessfulReconcileAt, null);
 assert.ok(health.lastCursorProgressAt > 0);
 assert.equal(health.lastReconcile.sequence, 1);
 assert.equal(health.lastReconcile.success, false);
 assert.equal(health.consecutiveFailures, 1);
 await f.runner.stop();
});


test('maintenance failure attribution survives other task success and resets only recovered task',async()=>{
 let fail=true;
 const f=fixture(async()=>({}),undefined,{maxRetries:0,jobs:{'@bm25':async()=>{if(fail)throw Object.assign(Error('PRIVATE'),{taskFailureKind:'worker_failed'});},'@thread':async()=>{throw Error('PRIVATE');},'@secret':async()=>{throw Error('PRIVATE');}}});
 try {
  await f.advance(5000);
  const {projectStatus}=await import('../../lib/connectors/event-health.js');
  let h=projectStatus(f.runner.healthStatus());
  assert.deepEqual(h.taskFailures.map(x=>[x.task,x.kind,x.failures]),[['@thread','unclassified',1],['@bm25','worker_failed',1]]);
  assert.ok(!JSON.stringify(h).includes('PRIVATE'));assert.ok(!JSON.stringify(h).includes('@secret'));
  const timers=f.allocations;for(let i=0;i<100;i++)projectStatus(f.runner.healthStatus());assert.equal(f.allocations,timers);
  fail=false;f.runner.wake('@bm25');await f.advance(1000);
  h=projectStatus(f.runner.healthStatus());assert.deepEqual(h.taskFailures.map(x=>x.task),['@thread']);
  const unsafe=projectStatus({taskFailures:[{task:'@bm25',failures:1,kind:'SECRET',lastFailureAt:NaN,message:'PRIVATE'}]});
  assert.deepEqual(unsafe.taskFailures,[{task:'@bm25',failures:1,kind:'unclassified',lastFailureAt:null}]);
 }finally{await f.runner.stop();}
});

test('worker diagnostic classes discard raw child errors and stay within health wire limit',async()=>{
 const {runDerivedWorker}=await import('../../../daemons/derived-worker-client.js');
 for(const [mode,expected] of [['error','worker_failed'],['invalid','worker_invalid_result'],['none','worker_no_result']]) {
  await assert.rejects(runDerivedWorker('bm25',{lockPath:'/private/fixture',execute:(_p,_a,_o,callback)=>{const child=new EventEmitter();queueMicrotask(()=>{if(mode!=='none')callback(mode==='error'?Error('PRIVATE'):null,'PRIVATE');child.emit('close');});return child;}}),e=>e.taskFailureKind===expected&&!e.message.includes('PRIVATE'));
 }
 const {projectStatus,LIMITS}=await import('../../lib/connectors/event-health.js');
 const failures=['@classify','@thread','@project','@bm25','@engagement','@lag','@index','@policy'].map(task=>({task,failures:1000000,kind:'worker_invalid_result',lastFailureAt:Date.now()}));
 const status=projectStatus({runState:'ready',watcherReady:true,watcherError:'none',taskFailures:failures,nextRetryAt:Date.now(),nextScheduledAt:Date.now(),lastSuccessfulReconcileAt:Date.now(),lastSourceProgressAt:Date.now(),lastCursorProgressAt:Date.now(),lastReconcile:{sequence:1000000,causes:['startup','filesystem','retry','continuation'],nativeSignals:1000000,success:false,durationMs:86400000},lastProgressReconcile:{sequence:1000000,causes:['startup','filesystem','retry','continuation'],nativeSignals:1000000,success:true,durationMs:86400000}});
 const response={schema:1,source:'watermark',rootId:'a'.repeat(64),nonce:'a'.repeat(64),instanceId:'a'.repeat(36),pid:999999,startedAt:Date.now(),...status};
 assert.ok(Buffer.byteLength(JSON.stringify(response)+'\n')<=LIMITS.responseBytes);
});


test('source and maintenance attribution retain latest four with omitted count and typed no progress', async () => {
 const f = fixture(async () => ({backlog:true,progress:false}), undefined, {maxRetries:0,
  jobs:{'@thread':async()=>{throw Object.assign(Error('SECRET'),{taskFailureKind:'derived_result_rejected'});},
        '@bm25':async()=>{throw Object.assign(Error('SECRET'),{taskFailureKind:'worker_failed'});}}});
 try {
  await f.advance(5000);
  const {projectStatus}=await import('../../lib/connectors/event-health.js');
  const h=projectStatus(f.runner.healthStatus());
  assert.equal(h.taskFailures.length,4);assert.equal(h.omittedTaskFailures,1);
  assert.deepEqual(h.taskFailures.map(v=>v.task),['@bm25','@thread','telegram','mail']);
  assert.deepEqual(h.taskFailures.map(v=>v.kind),['worker_failed','derived_result_rejected','no_cursor_progress','no_cursor_progress']);
  assert.deepEqual(projectStatus(h).taskFailures,h.taskFailures);
  assert.equal(projectStatus(h).omittedTaskFailures,1);
  assert.ok(!JSON.stringify(h).includes('SECRET'));
 } finally {await f.runner.stop();}
});
test('capture ACK alone resumes authority-held Slack after finite retries, without new source bytes',async()=>{
 let ack=false,calls=0,delivered=0;
 const f=fixture(async source=>{
  if(source!=='slack')return{};
  calls++;
  if(!ack){const error=new Error('authority pending');error.code='SOURCE_PROMOTION_DURABILITY';throw error;}
  delivered++;return{progress:true,backlog:false};
 },undefined,{jobFiles:[{path:'/fixture/connectors/slack/state.json',tasks:['slack']} ]});
 await f.advance(20000);assert.equal(calls,4);assert.equal(delivered,0);assert.equal(f.timers.size,0);
 ack=true;f.observers.find(o=>o.path==='/fixture/connectors/slack').hint('rename','state.json');
 await f.advance(1000);assert.equal(calls,5);assert.equal(delivered,1);assert.equal(f.timers.size,0);
 await f.advance(20000);assert.equal(calls,5);await f.runner.stop();
});

test('only configured ledger names may wake work through the source directory',async()=>{
 const calls=[];
 const f=fixture(async source=>{calls.push(source)},undefined,{
   jobs:{'@index':async()=>calls.push('@index'),'@lag':async()=>calls.push('@lag')},
   sourceJobs:['@lag'],
 });
 await f.advance(5000);
 calls.length=0;
 const [sourceDirectory]=f.observers;
 for (const name of ['@index.jsonl','@policy.jsonl','@lag.jsonl','unknown.jsonl']) {
   sourceDirectory.hint('rename',Buffer.from(name));
 }
 assert.equal(f.runner.status().dirty,false);
 assert.equal(f.timers.size,0);
 sourceDirectory.hint('change',Buffer.from('mail.jsonl'));
 await f.advance(5000);
 assert.deepEqual(calls.sort(),['@lag','mail']);
 calls.length=0;
 sourceDirectory.hint('rename',null);
 await f.advance(5000);
 assert.deepEqual(calls.sort(),['@lag','mail','slack','telegram']);
 await f.runner.stop();
});
