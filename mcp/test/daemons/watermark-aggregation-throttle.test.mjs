// Real scheduler replacement for retired tick-counter/guard regressions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startLocalLedgerWake } from '../../../daemons/local-ledger-wake.js';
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
  now:()=>time,stat:path=>({ino:inode,dev:1,size:0,isFile:()=>path.endsWith('.jsonl'),isDirectory:()=>!path.endsWith('.jsonl'),isSymbolicLink:()=>false}),
  watch:(path,callback)=>{const o=new EventEmitter();o.hint=callback;o.path=path;o.closed=false;o.close=()=>o.closed=true;observers.push(o);return o;},
  setTimer:(fn,delay)=>{f.allocations++;timers.set(++id,{fn,at:time+delay});return id;},clearTimer:i=>timers.delete(i),...extra});return f;
}

import { DERIVED_JOB_FLOORS, createDerivedMaintenance } from '../../../daemons/derived-ledger-input.js';
for (const name of ['@thread','@project','@lag','@bm25','@index']) test(`${name} causal job respects production floor and stops when idle`,async()=>{
 const starts=[];const f=fixture(async()=>({}),undefined,{jobs:{[name]:()=>{starts.push(f.time);return{};}},jobFloors:{[name]:DERIVED_JOB_FLOORS[name]}});
 try{await f.advance(2000);const first=starts[0];assert.equal(starts.length,1);
 for(let i=0;i<1000;i++)f.runner.wake(name);
 await f.advance(first+DERIVED_JOB_FLOORS[name]-f.time-1);assert.equal(starts.length,1);
 await f.advance(1);assert.equal(starts.length,2);assert.equal(starts[1]-first,DERIVED_JOB_FLOORS[name]);
 assert.equal(f.timers.size,0);await f.advance(2400000);assert.equal(starts.length,2);
 }finally{await f.runner.stop();assert.ok(f.observers.every(o=>o.closed));}
});
test('active maintenance retains one coalesced followup without overlapping work',async()=>{
 let release,calls=0,active=0,max=0;const f=fixture(async()=>({}),undefined,{jobs:{'@thread':async()=>{max=Math.max(max,++active);if(++calls===1)await new Promise(r=>release=r);active--;return{};}}});
 try{await f.advance(1000);assert.equal(calls,1);for(let i=0;i<1000;i++)f.runner.wake('@thread');await f.advance(1000);assert.equal(calls,1);release();await f.advance(30000);assert.equal(calls,2);assert.equal(max,1);assert.equal(f.timers.size,0);
 }finally{release?.();await f.runner.stop();}
});
for(const sync of [false,true])test(`failed maintenance clears active ownership and retries finitely (sync=${sync})`,async()=>{
 let fail=true,calls=0;const f=fixture(async()=>({}),undefined,{jobs:{'@thread':()=>{calls++;if(fail){if(sync)throw Error('fixture');return Promise.reject(Error('fixture'));}return{};}}});
 try{await f.advance(20000);assert.equal(calls,4);assert.equal(f.timers.size,0);await f.advance(100000);assert.equal(calls,4);fail=false;f.runner.wake('@thread');await f.advance(1000);assert.equal(calls,5);assert.equal(f.timers.size,0);}finally{await f.runner.stop();}
});
test('production adapter pause blocks synthesis and resumes only on a causal wake',async()=>{
 let paused=true,calls=0;const adapter=createDerivedMaintenance({ledgerPath:'/fixture/memory.jsonl',queuePath:'/fixture/queue',wake:()=>{},paused:()=>paused,thread:()=>{calls++;return{};},project:()=>{calls++;return{};},bm25:()=>({}),engagement:()=>({}),lag:()=>({}),queueExists:()=>false});
 const f=fixture(async()=>({}),undefined,{jobs:{'@thread':adapter.jobs['@thread'],'@project':adapter.jobs['@project']}});
 try{await f.advance(20000);assert.equal(calls,0);assert.equal(f.timers.size,0);paused=false;await f.advance(20000);assert.equal(calls,0);f.runner.wake('@thread');f.runner.wake('@project');await f.advance(1000);assert.equal(calls,2);assert.equal(f.timers.size,0);}finally{await f.runner.stop();}
});
