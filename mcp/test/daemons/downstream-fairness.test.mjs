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
  now:()=>time,stat:()=>({ino:inode,dev:1,size:0,isFile:()=>true,isDirectory:()=>true,isSymbolicLink:()=>false}),
  watch:(path,callback)=>{const o=new EventEmitter();o.hint=callback;o.path=path;o.closed=false;o.close=()=>o.closed=true;observers.push(o);return o;},
  setTimer:(fn,delay)=>{f.allocations++;timers.set(++id,{fn,at:time+delay});return id;},clearTimer:i=>timers.delete(i),...extra});return f;
}
test('maintenance cannot block foreground and its cooldown stays in its lane',async()=>{
 let release;const calls=[];const f=fixture(async s=>{calls.push([s,f.time]);return{};},undefined,{sources:['slack'],laneShares:{main:.05,maintenance:.05},jobLanes:{'@heavy':'maintenance'},jobs:{'@heavy':async()=>{calls.push(['heavy',f.time]);await new Promise(r=>release=r);return{};}}});
 try{await f.advance(1000);assert.deepEqual(calls.map(x=>x[0]),['slack','heavy']);f.runner.wake('slack');await f.advance(1000);assert.equal(calls.filter(x=>x[0]==='slack').length,2);release();await f.advance(0);f.runner.wake('@heavy');f.runner.wake('slack');await f.advance(1000);assert.equal(calls.filter(x=>x[0]==='slack').length,3);assert.equal(calls.filter(x=>x[0]==='heavy').length,1);await f.advance(37000);assert.equal(calls.filter(x=>x[0]==='heavy').length,2);release();await f.advance(0);}finally{release?.();await f.runner.stop();}assert.equal(f.timers.size,0);
});
test('job floors constrain repeated hints and leave no timer after work',async()=>{
 const starts=[];const f=fixture(async()=>({}),undefined,{sources:['slack'],jobs:{'@job':()=>{starts.push(f.time);return{};}},jobFloors:{'@job':300000}});
 try{await f.advance(1000);for(let i=0;i<1000;i++)f.runner.wake('@job');await f.advance(299249);assert.equal(starts.length,1);await f.advance(1);assert.deepEqual(starts,[250,300250]);assert.equal(f.timers.size,0);}finally{await f.runner.stop();}
});
test('lane allocation cannot silently exceed total ten percent',()=>{
 assert.throws(()=>fixture(async()=>({}),undefined,{laneShares:{main:.1,maintenance:.1}}));
});
test('production derived floors preserve graph minimum intervals',async()=>{
 const {DERIVED_JOB_FLOORS}=await import('../../../daemons/derived-ledger-input.js');
 assert.deepEqual(DERIVED_JOB_FLOORS,{'@thread':300000,'@project':300000,'@lag':300000,'@bm25':1200000,'@index':1200000});
});

test('continuous maintenance cannot reset a busy source lane to its first ledger', async () => {
  const starts = [];
  const until = 2000;
  const keepWorking = () => ({progress: true, backlog: f.time < until});
  const f = fixture(source => {
    starts.push(source);
    return keepWorking();
  }, undefined, {
    laneShares: {main: 0.05, maintenance: 0.05},
    jobLanes: {'@heavy': 'maintenance'},
    jobs: {'@heavy': keepWorking},
  });
  try {
    await f.advance(1500);
    assert.deepEqual(starts.slice(0, 6), ['slack', 'mail', 'telegram', 'slack', 'mail', 'telegram']);
    await f.advance(4000);
    assert.equal(f.timers.size, 0);
  } finally { await f.runner.stop(); }
});
