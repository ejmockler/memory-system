import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {startEventHealth,probeEventHealth,projectStatus,LIMITS} from '../lib/connectors/event-health.js';
function fixture(){
 const entries=new Map(),listeners=new Map(),fds=new Map();let ino=0,fd=0;
 const stat=(type,mode)=>({dev:1,ino:++ino,uid:42,mode,isFile:()=>type==='file',isDirectory:()=>type==='dir',isSymbolicLink:()=>false,isSocket:()=>type==='socket'});
 const error=code=>Object.assign(Error(code),{code});
 const fs={mkdirSync(p,{mode}){if(entries.has(p))throw error('EEXIST');entries.set(p,stat('dir',mode));},lstatSync(p){if(!entries.has(p))throw error('ENOENT');return entries.get(p);},openSync(p,flags,mode){if(entries.has(p))throw error('EEXIST');const s=stat('file',mode);entries.set(p,s);fds.set(++fd,s);return fd;},fstatSync:n=>fds.get(n),closeSync:n=>fds.delete(n),unlinkSync:p=>{if(!entries.delete(p))throw error('ENOENT');},chmodSync(p,mode){entries.get(p).mode=mode;}};
 function pair(){const a=new EventEmitter(),b=new EventEmitter();for(const [x,y] of [[a,b],[b,a]]){x.dead=false;x.write=data=>queueMicrotask(()=>{if(!y.dead)y.emit('data',Buffer.from(data));});x.destroy=()=>{if(x.dead)return;x.dead=true;x.emit('close');if(!y.dead){y.dead=true;y.emit('close');}};x.end=data=>{if(data)x.write(data);queueMicrotask(()=>{if(!y.dead)y.emit('end');x.destroy();});};}return[a,b];}
 const net={createServer(handler){const s=new EventEmitter();s.listen=p=>{s.path=p;if(listeners.has(p)){queueMicrotask(()=>s.emit('error',error('EADDRINUSE')));return;}entries.set(p,stat('socket',0o755));listeners.set(p,{s,handler});s.listening=true;queueMicrotask(()=>s.emit('listening'));};s.close=cb=>{listeners.delete(s.path);entries.delete(s.path);s.listening=false;queueMicrotask(()=>cb());};return s;},createConnection(p){const [client,peer]=pair();queueMicrotask(()=>{const owner=listeners.get(p);if(!owner){client.emit('error',error('ECONNREFUSED'));return;}owner.handler(peer);client.emit('connect');});return client;}};
 const legacyOpen=fs.openSync,locked=new Set();
 fs.openSync=(path,flags,mode)=>{
  if(typeof flags==='string')return legacyOpen(path,flags,mode);
  if(!entries.has(path))entries.set(path,stat('file',mode));
  const identity=entries.get(path);
  if(locked.has(identity))throw error('EAGAIN');
  locked.add(identity);fds.set(++fd,identity);return fd;
 };
 fs.closeSync=id=>{locked.delete(fds.get(id));fds.delete(id);};
 fs.linkSync=(from,to)=>{
  if(entries.has(to))throw error('EEXIST');
  entries.set(to,fs.lstatSync(from));
 };
 const dependencies={fs,net,uid:42,platform:'darwin'};const options={source:'telegram',rootId:'fixture-root',runtimeDir:'/fixture',dependencies};
 return {options,entries,listeners,fs,net};
}
const ready=()=>({runState:'ready',watcherReady:true,watcherCount:2,watcherError:'none'});
test('on-demand idle nonce/source/root/instance and closed status projection without source work',async()=>{
 const f=fixture();let calls=0;const owner=await startEventHealth({...f.options,getStatus:()=>{calls++;return {...ready(),secret:'private',lastSuccessfulReconcileAt:123};}});
 const r=await probeEventHealth({...f.options,expectedInstanceId:owner.instanceId});assert.equal(r.outcome,'healthy_idle');assert.equal(calls,1);assert.equal(r.lastSuccessfulReconcileAt,123);assert.ok(!JSON.stringify(r).includes('private'));
 assert.equal((await probeEventHealth({...f.options,expectedInstanceId:'foreign'})).outcome,'unreachable');
 assert.equal((await probeEventHealth({...f.options,rootId:'other'})).outcome,'unreachable');
 await owner.close();await owner.close();assert.equal((await probeEventHealth(f.options)).outcome,'unreachable');
});
test('duplicate healthy or ambiguous owner refuses; guard residue is never reclaimed',async()=>{
 const f=fixture(),o=await startEventHealth({...f.options,getStatus:ready});
 await assert.rejects(startEventHealth({...f.options,getStatus:ready}),{code:'duplicate_owner'});
 const key=o.endpoint.replace('.sock','.guard');f.fs.openSync(key,'wx',0o600);
 await assert.rejects(startEventHealth({...f.options,getStatus:ready}),{code:'ownership_busy'});f.fs.unlinkSync(key);await o.close();
});
test('post-bind crash residue recovered, predecessor cleanup cannot unlink successor',async()=>{
 const f=fixture(),old=await startEventHealth({...f.options,getStatus:ready});f.listeners.delete(old.endpoint);
 const next=await startEventHealth({...f.options,getStatus:ready});assert.notEqual(old.instanceId,next.instanceId);
 await assert.rejects(old.close(),{code:'endpoint_identity_changed'});
 assert.equal((await probeEventHealth({...f.options,expectedInstanceId:next.instanceId})).outcome,'healthy_idle');await next.close();
});
test('concurrent starters serialize inspect/remove/bind and only one wins',async()=>{
 const f=fixture();const results=await Promise.allSettled([startEventHealth({...f.options,getStatus:ready}),startEventHealth({...f.options,getStatus:ready})]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);await results.find(x=>x.status==='fulfilled').value.close();
});
test('flood bounds status work and clients; oversized requests do not call getStatus',async()=>{
 const f=fixture();let calls=0;const o=await startEventHealth({...f.options,getStatus:()=>{calls++;return ready();}});
 for(let i=0;i<50;i++)await probeEventHealth({...f.options,timeoutMs:10});assert.ok(calls<=LIMITS.admissionsPerSecond);
 const clients=Array.from({length:30},()=>f.net.createConnection(o.endpoint));await new Promise(r=>setImmediate(r));assert.ok(clients.filter(c=>!c.dead).length<=LIMITS.clients);
 await o.close();assert.ok(clients.every(c=>c.dead));
});
test('absolute request deadline is not prolonged by trickle; oversized request refuses',async()=>{
 const f=fixture();let calls=0;const o=await startEventHealth({...f.options,getStatus:()=>{calls++;return ready();}});
 const large=f.net.createConnection(o.endpoint);await new Promise(r=>setImmediate(r));large.write('x'.repeat(513));await new Promise(r=>setImmediate(r));assert.equal(large.dead,true);
 const slow=f.net.createConnection(o.endpoint);await new Promise(r=>setImmediate(r));slow.write('{');await new Promise(r=>setTimeout(r,300));slow.write(' ');await new Promise(r=>setTimeout(r,230));assert.equal(slow.dead,true);assert.equal(calls,0);await o.close();
});
test('unsafe directory refused and lifecycle/error/backoff never appear healthy',async()=>{
 const f=fixture();f.fs.mkdirSync('/fixture',{mode:0o755});await assert.rejects(startEventHealth({...f.options,getStatus:ready}),{code:'unsafe_runtime_directory'});
 for(const state of ['starting','stopping','stopped'])assert.equal(projectStatus({...ready(),runState:state}).outcome,'watch_degraded');
 assert.equal(projectStatus({...ready(),watcherReady:false}).outcome,'watch_degraded');assert.equal(projectStatus({...ready(),consecutiveFailures:1}).outcome,'reconcile_failed');assert.equal(projectStatus({...ready(),running:true}).outcome,'running');assert.equal(projectStatus({...ready(),nextRetryAt:NaN}).nextRetryAt,null);
});

test('runner observation separates idle from source freshness and preserves actual source errors',async()=>{
 const {observeConnectorRunners}=await import('../lib/connectors/event-health.js');let probes=0;
 const rows=await observeConnectorRunners([{source:'slack',status:'stale'},{source:'telegram',status:'degraded'},{source:'unsupported-fixture',status:'stale'}],{memoryRoot:'/fixture',probe:async()=>{probes++;return {outcome:'healthy_idle'};}});
 assert.equal(probes,2);assert.equal(rows[0].status,'ok');assert.equal(rows[0].source_status,'stale');assert.equal(rows[1].status,'degraded');assert.equal(rows[2].status,'stale');assert.equal(rows[2].runner.outcome,'unknown');
 const unavailable=await observeConnectorRunners([{source:'slack',status:'ok'}],{memoryRoot:'/fixture',probe:async()=>({outcome:'unreachable'})});assert.equal(unavailable[0].status,'degraded');
});

test('producer status samples public state only and health requests never trigger drains',async()=>{
 const {startObservedEventRunner}=await import('../lib/connectors/event-health.js');const f=fixture();let drains=0,callbacks,stopped=false;
 const owner=await startObservedEventRunner({source:'telegram',memoryRoot:'/fixture',healthOptions:f.options,
  startRunner:c=>{callbacks=c;return {status:()=>({observers:2,stopped,active:false,dirty:false,scheduled:false}),stop:async()=>{stopped=true;}};},
  drain:async()=>{drains++;return {appended:0};}});
 for(let i=0;i<5;i++)assert.equal((await probeEventHealth(f.options)).outcome,'healthy_idle');assert.equal(drains,0);
 await callbacks.drain();const r=await probeEventHealth(f.options);assert.equal(drains,1);assert.ok(r.lastSuccessfulReconcileAt);assert.equal(r.lastSourceProgressAt,null);assert.equal(r.lastCursorProgressAt,null);await owner.stop();assert.equal(stopped,true);
});

test('last progress retains completed native wake evidence across later idle reconciliation',async()=>{
 const {startObservedEventRunner}=await import('../lib/connectors/event-health.js');const f=fixture();let callbacks,lastReconcile=null;
 const owner=await startObservedEventRunner({source:'slack',memoryRoot:'/fixture',healthOptions:f.options,
 startRunner:c=>{callbacks=c;return{status:()=>({observers:2,stopped:false,lastReconcile}),stop:async()=>{}};},drain:async()=>({appended:1})});
 const first={sequence:1,causes:['filesystem'],nativeSignals:3,success:true,durationMs:2};lastReconcile=first;await callbacks.drain();callbacks.onResult({appended:1},first);
 lastReconcile={sequence:2,causes:['retry'],nativeSignals:0,success:true,durationMs:1};callbacks.onResult({appended:0},lastReconcile);
 const r=await probeEventHealth(f.options);assert.deepEqual(r.lastProgressReconcile,first);assert.deepEqual(r.lastReconcile,lastReconcile);await owner.stop();
});

test('bridge exposes actual retry scheduling and acknowledged cursor-only progress',async()=>{
 const {startObservedEventRunner}=await import('../lib/connectors/event-health.js');const f=fixture();let callbacks;
 const state={observers:2,stopped:false,active:false,dirty:false,scheduled:false,nextScheduledAt:null,retryState:'none'};
 let result={appended:0,errors:0,cursorProgressAt:1234};
 const owner=await startObservedEventRunner({source:'telegram',memoryRoot:'/fixture',healthOptions:f.options,startRunner:c=>{callbacks=c;return{status:()=>state,stop:async()=>{}};},drain:async()=>result});
 await callbacks.drain();let h=await probeEventHealth(f.options);assert.equal(h.lastCursorProgressAt,1234);assert.equal(h.lastSourceProgressAt,null);
 result={appended:0,errors:1,cursorProgressAt:null};await callbacks.drain();Object.assign(state,{scheduled:true,nextScheduledAt:9999,retryState:'scheduled'});
 h=await probeEventHealth(f.options);assert.equal(h.outcome,'backoff');assert.equal(h.nextScheduledAt,9999);assert.equal(h.nextRetryAt,null);assert.equal(h.lastCursorProgressAt,1234);
 Object.assign(state,{scheduled:false,nextScheduledAt:null,retryState:'exhausted'});h=await probeEventHealth(f.options);assert.equal(h.outcome,'reconcile_failed');assert.equal(h.retryState,'exhausted');assert.equal(h.nextScheduledAt,null);assert.equal(h.lastCursorProgressAt,1234);await owner.stop();
});

test('Darwin startup recovers its interrupted guard link and pre-chmod socket',async()=>{
 const f=fixture();
 const prior=await startEventHealth({...f.options,getStatus:ready});
 const guard=prior.endpoint.replace('.sock','.guard');
 // Model kernel close-on-exit while leaving both directory entries in place.
 f.fs.linkSync(guard+'.lease',guard);
 f.listeners.delete(prior.endpoint);f.fs.chmodSync(prior.endpoint,0o755);
 const successor=await startEventHealth({...f.options,getStatus:ready});
 assert.equal((await probeEventHealth({...f.options,expectedInstanceId:successor.instanceId})).outcome,'healthy_idle');
 await assert.rejects(prior.close(),{code:'endpoint_identity_changed'});
 await successor.close();
 assert.equal(f.entries.has(guard),false);
});

test('portable guard preserves exclusive ownership across open and close', async () => {
 const f = fixture();
 f.options.dependencies.platform = 'linux';
 const owner = await startEventHealth({...f.options, getStatus: ready});
 const guard = owner.endpoint.replace('.sock', '.guard');
 assert.equal(f.entries.has(guard + '.lease'), false);
 await assert.rejects(startEventHealth({...f.options, getStatus: ready}), {code: 'duplicate_owner'});
 await owner.close();
 f.fs.openSync(guard, 'wx', 0o600);
 await assert.rejects(startEventHealth({...f.options, getStatus: ready}), {code: 'ownership_busy'});
});


test('successful independent surface cannot hide another exhausted surface',async()=>{
 const {startObservedEventRunner}=await import('../lib/connectors/event-health.js');const f=fixture();let callbacks;
 const state={observers:1,failedSurfaces:1,retryState:'exhausted'};
 const owner=await startObservedEventRunner({source:'git-log',memoryRoot:'/fixture',healthOptions:f.options,startRunner:c=>{callbacks=c;return{status:()=>state,stop:async()=>{}};},drain:async()=>({errors:0})});
 try {await callbacks.drain();const status=await probeEventHealth({...f.options,expectedInstanceId:owner.instanceId});assert.equal(status.outcome,'reconcile_failed');assert.equal(status.consecutiveFailures,1);state.failedSurfaces=0;state.retryState='none';assert.equal((await probeEventHealth({...f.options,expectedInstanceId:owner.instanceId})).outcome,'healthy_idle');}finally{await owner.stop();}
});

test('partial native file coverage reports degraded while the runner continues servicing drains',async()=>{
 const {startObservedEventRunner}=await import('../lib/connectors/event-health.js');
 const f=fixture(),state={observers:130,coverageIncomplete:true};let calls=0,callbacks;
 const owner=await startObservedEventRunner({source:'slack',memoryRoot:'/fixture',healthOptions:f.options,
   startRunner:c=>{callbacks=c;return {status:()=>state,stop:async()=>{}};},drain:async()=>{calls++;return {errors:0};}});
 try{
   await callbacks.drain();
   const r=await probeEventHealth(f.options);assert.equal(calls,1);assert.equal(r.outcome,'watch_degraded');
   assert.equal(r.watcherError,'coverage_incomplete');assert.equal(r.watcherReady,true);
   state.coverageIncomplete=false;assert.equal((await probeEventHealth(f.options)).outcome,'healthy_idle');
 }finally{await owner.stop();}
});
