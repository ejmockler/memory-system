import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createSlackSupportWorker} from '../../../daemons/slack-revision-support-worker.js';
function fixture(){
 const children=[],failures=[];
 const worker=createSlackSupportWorker({minSpacingMs:0,now:()=>0,onFailure:x=>failures.push(x),spawnChild:()=>{
  const child=new EventEmitter();child.kills=[];child.kill=s=>child.kills.push(s);children.push(child);return child;
 }});
 return {children,failures,worker};
}
test('new non-Slack corroboration after restart refreshes without any Slack signal',()=>{
 const f=fixture();
 f.worker.persisted([{kind:'policy.legacy',source:'mail'}]);assert.equal(f.children.length,0);
 f.worker.persisted([{kind:'policy.corroboration',source_ref:{source:'mail'}}]);assert.equal(f.children.length,1);
 for(let i=0;i<100;i++) f.worker.persisted([{kind:'policy.corroboration'}]);
 assert.equal(f.children.length,1);f.children[0].emit('exit',0);assert.equal(f.children.length,2);
 f.children[1].emit('exit',0);assert.equal(f.children.length,2);f.worker.stop();
});
test('failure is typed; stopping active refresh forbids queued successor',()=>{
 const f=fixture();f.worker.request();f.worker.request();f.worker.stop();
 assert.deepEqual(f.children[0].kills,['SIGTERM']);f.children[0].emit('exit',null);
 assert.deepEqual(f.failures,['slack_support_refresh_held']);assert.equal(f.children.length,1);
 f.worker.request();assert.equal(f.children.length,1);
});
test('spawn failure cannot turn a committed audit into a failed flush',()=>{
 const failures=[];const worker=createSlackSupportWorker({spawnChild:()=>{throw Error('private');},onFailure:x=>failures.push(x)});
 assert.doesNotThrow(()=>worker.persisted([{kind:'policy.corroboration'}]));
 assert.deepEqual(failures,['slack_support_refresh_held']);worker.stop();
});

test('storm has one pending cooldown, no overlap, and no idle retry',()=>{
 let clock=0,serial=0,starts=0,active=0,peak=0;
 const timers=new Map(),children=[];
 const worker=createSlackSupportWorker({now:()=>clock,
  setTimer:(fn,delay)=>{const id=++serial;timers.set(id,{fn,at:clock+delay});return id;},
  clearTimer:id=>timers.delete(id),spawnChild:()=>{
   starts++;active++;peak=Math.max(peak,active);
   const child=new EventEmitter();child.kill=()=>{};children.push(child);return child;
  }});
 worker.request();assert.equal(starts,1);
 for(let i=0;i<10000;i++)worker.request();
 clock=10000;active--;children[0].emit('exit',0);
 assert.equal(timers.size,1);assert.equal([...timers.values()][0].at,100000);
 for(let i=0;i<10000;i++)worker.request();assert.equal(timers.size,1);
 clock=100000;const [id,t]=[...timers][0];timers.delete(id);t.fn();
 assert.equal(starts,2);assert.equal(peak,1);
 active--;children[1].emit('exit',0);assert.equal(timers.size,0);
 clock=1e9;assert.equal(starts,2);worker.stop();
});

test('real watermark flush offers refresh only after durable corroboration commit',async()=>{
 const fs=await import('node:fs');const vm=await import('node:vm');
 const text=fs.readFileSync(new URL('../../../daemons/watermark.js',import.meta.url),'utf8');
 const start=text.indexOf('function flushPendingPolicyEvents() {');
 const end=text.indexOf('\nfunction bufferPolicyEvent(',start);
 const order=[],f=fixture();
 const context={__pendingPolicyEvents:[{kind:'policy.corroboration',source_ref:{source:'mail'}}],
  appendPolicyEventsBatch:()=>order.push('commit'),
  slackSupportWorker:{persisted:events=>{order.push('refresh');f.worker.persisted(events);}},
  process:{stderr:{write:()=>{}}}};
 vm.createContext(context);vm.runInContext(text.slice(start,end),context);
 assert.equal(context.flushPendingPolicyEvents(),true);assert.deepEqual(order,['commit','refresh']);assert.equal(f.children.length,1);
 f.children[0].emit('exit',0);f.worker.stop();
 context.__pendingPolicyEvents=[{kind:'policy.corroboration'}];
 context.appendPolicyEventsBatch=()=>{throw Error('private');};
 assert.equal(context.flushPendingPolicyEvents(),false);assert.equal(context.__pendingPolicyEvents.length,1);
 assert.deepEqual(order,['commit','refresh']);
});
