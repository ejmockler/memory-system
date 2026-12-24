import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startLocalLedgerWake, finishOwnedLedgerShutdown } from '../../../daemons/local-ledger-wake.js';
function fixture(drain, maintenance, extra = {}) {
 let time=0,id=0,inode=1; const timers=new Map(), observers=[];
 const f={timers,observers,allocations:0,replace(){inode++;},async advance(ms){
  const end=time+ms;
  for(let n=0;n<500;n++){
   for(let j=0;j<20;j++)await Promise.resolve();
   const t=[...timers].filter(([,v])=>v.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];
   if(!t){time=end;return;}time=t[1].at;timers.delete(t[0]);t[1].fn();
  }throw new Error('unbounded work');
 }};
 f.runner=startLocalLedgerWake({sources:['slack'],directory:'/fixture/sources',drain,jobs:maintenance ? {'@maintenance':maintenance} : {},
  now:()=>time,stat:path=>({ino:inode,dev:1,size:0,isFile:()=>path.endsWith('.jsonl'),isDirectory:()=>!path.endsWith('.jsonl'),isSymbolicLink:()=>false}),
  watch:(path,callback)=>{const o=new EventEmitter();o.hint=callback;o.path=path;o.closed=false;o.close=()=>o.closed=true;observers.push(o);return o;},
  setTimer:(fn,delay)=>{f.allocations++;timers.set(++id,{fn,at:time+delay});return id;},clearTimer:i=>timers.delete(i),...extra});return f;
}
test('startup backlog continues by committed progress, then no idle scans',async()=>{
 let offset=0;const f=fixture(async()=>{offset+=10;return{progress:true,backlog:offset<40};});
 assert.equal(f.observers.length,2);await f.advance(249);assert.equal(offset,10);await f.advance(1);assert.equal(offset,20);await f.advance(750);assert.equal(offset,40);assert.equal(f.timers.size,0);
 f.observers[0].hint('change','mail.jsonl');await f.advance(5000);assert.equal(offset,40);
 await f.runner.stop();assert.ok(f.observers.every(o=>o.closed));
});
test('burst during active drain retained, causal work serialized and coalesced',async()=>{
 let release,calls=0,p=0,active=0,max=0;
 const f=fixture(async()=>{max=Math.max(max,++active);calls++;if(calls===1)await new Promise(r=>release=r);active--;return{};},async()=>{max=Math.max(max,++active);p++;active--;});
 await f.advance(0);for(let i=0;i<1000;i++){f.observers[0].hint('rename','slack.jsonl');f.runner.wake('@maintenance');}
 assert.equal(f.timers.size,0);release();await f.advance(1000);
 assert.equal(calls,2);assert.equal(p,1);assert.equal(max,1);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('no-progress failures finite; fresh event retries; pending tail not acknowledged',async()=>{
 let calls=0,offset=0;const f=fixture(async()=>{calls++;return{progress:false,backlog:true};});
 await f.advance(20000);assert.equal(calls,4);assert.equal(offset,0);assert.equal(f.timers.size,0);
 f.observers[0].hint('change',null);await f.advance(1000);assert.equal(calls,5);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('blocked source does not self-reschedule; stop awaits active drain',async()=>{
 let calls=0;const f=fixture(async()=>{calls++;return{backlog:true,progress:false,blocked:true};});await f.advance(5000);assert.equal(calls,1);assert.equal(f.timers.size,0);await f.runner.stop();
 let release;const g=fixture(()=>new Promise(r=>release=r));await g.advance(0);let done=false;const stop=g.runner.stop().then(()=>done=true);await Promise.resolve();assert.equal(done,false);release({});await stop;assert.equal(done,true);
});
test('root replacement and observer errors stop and surface restart requirement',async()=>{
 let fatal=0;const f=fixture(async()=>({}),undefined,{onFatal:()=>fatal++});await f.advance(0);
 f.observers[1].hint('rename','sources');assert.equal(fatal,0);f.replace();f.observers[1].hint('rename','sources');assert.equal(fatal,1);assert.equal(f.timers.size,0);assert.ok(f.observers.every(o=>o.closed));
 const g=fixture(async()=>({}),undefined,{onFatal:()=>fatal++});g.observers[0].emit('error',new Error('private'));assert.equal(fatal,2);await g.runner.stop();
});
test('maintenance lane progresses while sustained Slack drains rest',async()=>{
 let release,calls=0,p=0;const f=fixture(async()=>{calls++;if(calls===1)await new Promise(r=>release=r);return{backlog:calls<2,progress:true};},async()=>p++,{laneShares:{main:.05,maintenance:.05},jobLanes:{"@maintenance":"maintenance"}});
 await f.advance(0);assert.equal(p,1);await f.advance(1000);release();await f.advance(0);f.runner.wake('@maintenance');await f.advance(24);assert.equal(p,1);await f.advance(1);assert.equal(p,2);
 await f.advance(18974);assert.equal(calls,1);await f.advance(1);assert.equal(calls,2);assert.equal(f.timers.size,0);await f.runner.stop();
});
test('pending storm retains a single timer; explicit unmute wakes without ledger append',async()=>{
 let blocked=true,calls=0;const f=fixture(async()=>{calls++;return{blocked,backlog:blocked};},undefined,{cursorDirectory:'/fixture/watermark-state',blocked:()=>blocked});
 await f.advance(0);assert.equal(calls,1);assert.equal(f.timers.size,0);
 blocked=false;f.observers[2].hint('rename','slack.json');const allocations=f.allocations;
 for(let i=0;i<1000;i++)f.observers[0].hint('change','slack.jsonl');
 assert.equal(f.allocations,allocations);assert.equal(f.timers.size,1);
 await f.advance(1000);assert.equal(calls,2);assert.equal(f.timers.size,0);
 f.observers[2].hint('rename','slack.json');await f.advance(1000);assert.equal(calls,2);await f.runner.stop();
});
test('partial startup subscription failure closes already attached observers',()=>{
 const observers=[];assert.throws(()=>startLocalLedgerWake({sources:['slack'],directory:'/fixture/sources',drain:async()=>({}),stat:()=>({ino:1,dev:1,isDirectory:()=>true,isSymbolicLink:()=>false}),watch:()=>{if(observers.length)throw new Error('fixture');const o=new EventEmitter();o.closed=false;o.close=()=>o.closed=true;observers.push(o);return o;}}),/fixture/);assert.equal(observers.length,1);assert.equal(observers[0].closed,true);
});

test('graceful drain retains heartbeat past stale-lock horizon and releases only after settling',async()=>{
 let settle,heartbeatActive=true,released=false,beats=0;
 const done=finishOwnedLedgerShutdown({stop:()=>new Promise(r=>settle=r),
  clearHeartbeat:()=>{heartbeatActive=false;},releaseLock:()=>{assert.equal(heartbeatActive,false);released=true;}});
 // Fifteen5s heartbeat opportunities exceed the60s reclaim horizon.
 for(let time=5000;time<=75000;time+=5000){await Promise.resolve();if(heartbeatActive)beats++;assert.equal(released,false);}
 assert.equal(beats,15);settle();await done;assert.equal(released,true);assert.equal(heartbeatActive,false);
});
