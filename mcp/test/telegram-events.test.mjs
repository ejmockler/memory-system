import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchTelegramStaging } from '../lib/connectors/telegram-events.js';
function fixture(drain, options = {}) {
  let time = 0, id = 0, inode = 1;
  const timers = new Map(), observers = [];
  const f = { timers, observers, replace: () => inode++,
    async advance(ms) {
      const end = time + ms;
      for (let rounds = 0; rounds < 1000; rounds++) {
        for (let flush = 0; flush < 12; flush++) await Promise.resolve();
        const due = [...timers].filter(([, v]) => v.at <= end).sort((a,b) => a[1].at-b[1].at)[0];
        if (!due) { time = end; return; }
        time = due[1].at; timers.delete(due[0]); due[1].fn();
      }
      throw new Error('unbounded fixture work');
    },
  };
  f.runner = watchTelegramStaging({ stagingFile: '/fixture/staging/telegram.jsonl', drain, now: () => time,
    stat: () => ({ dev: 1, ino: inode, isDirectory: () => true, isSymbolicLink: () => false }),
    watch: (path, opts, cb) => { const e = new EventEmitter(); e.path=path; e.opts=opts; e.emitChange=cb; e.closed=false; e.close=()=>{e.closed=true;}; observers.push(e); return e; },
    setTimer: (fn, delay) => { timers.set(++id, { fn, at: time + delay }); return id; },
    clearTimer: key => timers.delete(key), minIntervalMs: 100, debounceMs: 10, retryMs: 100, ...options });
  return f;
}
test('startup attaches before drain, idle has no periodic work, irrelevant paths ignored', async () => {
  let calls=0; const f=fixture(async()=>{calls++; return {errors:0};});
  assert.equal(f.observers.length,2); await f.advance(0); assert.equal(calls,1);
  for (const name of ['other.jsonl', 'other.tmp', 'unrelated'])
    f.observers[0].emitChange('change',name);
  await f.advance(10000);
  assert.equal(calls,1); assert.equal(f.timers.size,0); await f.runner.stop();
});
test('storm is constant pending state, rate bounded and follows changes during active drain', async () => {
  let calls=0, release; const f=fixture(()=>{calls++; return calls===1?new Promise(r=>release=r):{errors:0};});
  await f.advance(0);
  for(let n=0;n<1000;n++) f.observers[0].emitChange('rename','telegram.jsonl');
  assert.equal(calls,1); assert.equal(f.timers.size,0); assert.equal(f.runner.status().dirty,true);
  release({errors:0}); await f.advance(99); assert.equal(calls,1);
  await f.advance(1); assert.equal(calls,2); await f.advance(10000);
  assert.equal(calls,2); assert.equal(f.timers.size,0); await f.runner.stop();
});
test('finite failure retries exhaust; later native event wakes without autonomous polling', async () => {
  let calls=0; const f=fixture(async()=>{calls++; return {retryable:true};});
  await f.advance(10000); assert.equal(calls,4); assert.equal(f.timers.size,0);
  f.observers[0].emitChange('change',null); await f.advance(100); assert.equal(calls,5);
  await f.advance(10000); assert.equal(calls,5); await f.runner.stop();
});
test('parent metadata hint retains observer; actual staging directory replacement closes and reports fatal', async () => {
  let fatal=0; const f=fixture(async()=>({errors:0}),{onFatal:()=>fatal++});
  await f.advance(0); f.observers[1].emitChange('rename','staging'); assert.equal(fatal,0);
  f.replace(); f.observers[1].emitChange('rename','staging');
  assert.equal(fatal,1); assert.equal(f.runner.status().stopped,true);
  assert.ok(f.observers.every(o=>o.closed)); assert.equal(f.timers.size,0);
});
test('observer error is fatal; stop cancels delayed work and waits for active drain', async () => {
  const f=fixture(async()=>({errors:0})); f.observers[0].emit('error',new Error('private'));
  await f.advance(1000); assert.equal(f.runner.status().stopped,true); assert.equal(f.timers.size,0);
  let release; const g=fixture(()=>new Promise(r=>release=r)); await g.advance(0);
  let done=false; const stopping=g.runner.stop().then(()=>done=true);
  await Promise.resolve(); assert.equal(done,false); release({errors:0}); await stopping;
  assert.equal(g.timers.size,0); assert.ok(g.observers.every(o=>o.closed));
});

test('expensive drain imposes measured10percent duty cooldown only when dirty', async () => {
  let calls=0, release;
  const f=fixture(()=>{calls++; return calls===1?new Promise(r=>release=r):{errors:0};});
  await f.advance(0);
  for(let i=0;i<1000;i++) f.observers[0].emitChange('change','telegram.jsonl');
  await f.advance(1000); release({errors:0}); await f.advance(0);
  assert.equal(calls,1); assert.equal(f.timers.size,1);
  await f.advance(8999); assert.equal(calls,1);
  await f.advance(1); assert.equal(calls,2);
  await f.advance(10000); assert.equal(f.timers.size,0);
  f.observers[0].emitChange('rename','telegram.jsonl');
  await f.advance(10); assert.equal(calls,3); await f.runner.stop();
});

test('capped complete backlog schedules continuation without another event; partial tail is idle', async () => {
  let calls=0; const f=fixture(async()=>({hasMore:++calls<4}));
  await f.advance(1000); assert.equal(calls,4); assert.equal(f.timers.size,0);
  await f.advance(100000); assert.equal(calls,4); await f.runner.stop();
});

test('replacement during observer attachment closes both observers before any drain',()=>{
 let reads=0,calls=0;const observers=[];
 assert.throws(()=>watchTelegramStaging({stagingFile:'/fixture/staging/file',drain:()=>calls++,
 stat:()=>({dev:1,ino:++reads,isDirectory:()=>true,isSymbolicLink:()=>false}),
 watch:()=>{const e=new EventEmitter();e.close=()=>e.closed=true;observers.push(e);return e;}}),/changed_during_attach/);
 assert.equal(calls,0);assert.equal(observers.length,2);assert.ok(observers.every(o=>o.closed));
});

test('completed reconcile metadata distinguishes startup, filesystem burst and causal retry',async()=>{
 let fail=false;const f=fixture(async()=>({retryable:fail}));
 await f.advance(0);assert.deepEqual(f.runner.status().lastReconcile.causes,['startup']);assert.equal(f.runner.status().lastReconcile.nativeSignals,0);
 for(let n=0;n<1000;n++)f.observers[0].emitChange('change','telegram.jsonl');await f.advance(100);
 assert.deepEqual(f.runner.status().lastReconcile.causes,['filesystem']);assert.equal(f.runner.status().lastReconcile.nativeSignals,1000);
 fail=true;f.observers[0].emitChange('change','telegram.jsonl');await f.advance(100);assert.equal(f.runner.status().lastReconcile.success,false);await f.advance(100);
 assert.deepEqual(f.runner.status().lastReconcile.causes,['retry']);assert.equal(f.runner.status().lastReconcile.nativeSignals,0);await f.runner.stop();
});

test('actual one-shot timer distinguishes scheduled retry from exhausted failures',async()=>{
 const f=fixture(async()=>({retryable:true}),{wallNow:()=>100000});await f.advance(0);
 assert.equal(f.runner.status().retryState,'scheduled');assert.equal(f.runner.status().nextScheduledAt,100100);
 await f.advance(10000);assert.equal(f.runner.status().retryState,'exhausted');assert.equal(f.runner.status().scheduled,false);assert.equal(f.runner.status().nextScheduledAt,null);
 f.observers[0].emitChange('change','telegram.jsonl');assert.equal(f.runner.status().retryState,'event_pending');assert.ok(f.runner.status().nextScheduledAt);await f.runner.stop();assert.equal(f.runner.status().nextScheduledAt,null);
});
