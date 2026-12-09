import test from 'node:test';
import assert from 'node:assert/strict';
import {createLaunchdLifecycle} from '../../scripts/install-event-ingestion.mjs';
function rig(extra={}) {let time=0;const events=[];const state={job:{pid:12},oldAlive:true,newAlive:false,launches:0};
 const io=createLaunchdLifecycle({loaded:async()=>state.job,pidAlive:async p=>p===12?state.oldAlive:state.newAlive,
 now:()=>time,wait:async ms=>{time+=ms;events.push(['wait',time]);extra.tick?.(state,time);},stepMs:10,unloadTimeoutMs:50,startupTimeoutMs:40,
 bootout:async()=>{events.push(['bootout',time]);extra.bootout?.(state);},bootstrap:async()=>{state.launches++;events.push(['bootstrap',time]);if(extra.bootstrap)return extra.bootstrap(state);state.job={pid:13};},});
 return {io,state,events,time:()=>time};}
test('waits for domain AND old process disappearance, then genuine startup before returning',async()=>{
 const r=rig({tick:(s,t)=>{if(t>=10)s.job=null;if(t>=30)s.oldAlive=false;if(t>=50){s.job={pid:13};s.newAlive=true;}}});
 await r.io.unload('x');assert.equal(r.time(),30);await r.io.load('x');assert.equal(r.time(),50);assert.deepEqual(r.events.filter(x=>x[0]==='bootstrap'),[['bootstrap',30]]);
});
test('lingering old process refuses boundedly without a bootstrap',async()=>{const r=rig({bootout:s=>s.job=null});await assert.rejects(r.io.unload('x'),/old owner/);assert.equal(r.time(),50);assert.equal(r.state.launches,0);});
test('transient EIO only after confirmed removal gets at most three bootstrap attempts',async()=>{
 const r=rig({bootout:s=>{s.job=null;s.oldAlive=false;},bootstrap:s=>{if(s.launches<3)throw Object.assign(Error('EIO'),{status:5});s.job={pid:13};s.newAlive=true;}});
 await r.io.unload('x');await r.io.load('x');assert.equal(r.state.launches,3);assert.equal(r.time(),20);
});
test('persistent EIO and real bootstrap failure are bounded without repeated real failures',async()=>{
 for(const status of [5,78]){const r=rig({bootout:s=>{s.job=null;s.oldAlive=false;},bootstrap:()=>{throw Object.assign(Error('failure'),{status});}});await r.io.unload('x');await assert.rejects(r.io.load('x'));assert.equal(r.state.launches,status===5?3:1);}
});
test('fresh install EIO is not treated as an unload race',async()=>{const r=rig({bootstrap:()=>{throw Object.assign(Error('EIO'),{status:5});}});r.state.job=null;await r.io.unload('x');await assert.rejects(r.io.load('x'));assert.equal(r.state.launches,1);});
test('job registered despite bootstrap error is not launched again; waits for real PID',async()=>{
 const r=rig({bootout:s=>{s.job=null;s.oldAlive=false;},bootstrap:s=>{s.job={pid:0};throw Object.assign(Error('EIO'),{status:5});},tick:(s,t)=>{if(t>=20){s.job={pid:13};s.newAlive=true;}}});await r.io.unload('x');await r.io.load('x');assert.equal(r.state.launches,1);assert.equal(r.time(),20);
});
test('loaded but never started job fails startup bound with exactly one launch',async()=>{
 const r=rig({bootout:s=>{s.job=null;s.oldAlive=false;},bootstrap:s=>{s.job={pid:0};}});await r.io.unload('x');await assert.rejects(r.io.load('x'),/did not start/);assert.equal(r.time(),40);assert.equal(r.state.launches,1);
});

test('failed unload retains old PID across rollback unload and refuses direct load',async()=>{
 const r=rig({bootout:s=>s.job=null});await assert.rejects(r.io.unload('x'),/old owner/);
 await assert.rejects(r.io.unload('x'),/old owner/);await assert.rejects(r.io.load('x'),/outgoing owner/);assert.equal(r.state.launches,0);
 r.state.oldAlive=false;await r.io.unload('x');r.state.newAlive=true;await r.io.load('x');assert.equal(r.state.launches,1);
});
test('rollback of loaded inactive job waits for registration but does not demand PID',async()=>{
 const r=rig({bootout:s=>{s.job=null;s.oldAlive=false;},bootstrap:s=>{s.job={pid:0};}});r.state.job={pid:0};await r.io.unload('x');await r.io.load('x',{requireRunning:false});assert.equal(r.state.launches,1);assert.equal(r.time(),0);
});

test('registered incomplete arguments remain present and startup waits for publication',async()=>{
 const r=rig({bootout:s=>{s.job=null;s.oldAlive=false;},bootstrap:s=>{s.job={pid:13,argv:null};s.newAlive=true;},tick:(s,t)=>{if(t>=20)s.job={pid:13,argv:['/private/worker']};}});
 await r.io.unload('x');await r.io.load('x');assert.equal(r.time(),20);assert.equal(r.state.launches,1);
});
test('incomplete arguments time out without repeated bootstrap',async()=>{
 const r=rig({bootout:s=>{s.job=null;s.oldAlive=false;},bootstrap:s=>{s.job={pid:13,argv:null};s.newAlive=true;}});
 await r.io.unload('x');await assert.rejects(r.io.load('x'),{code:'CUTOVER_STARTUP_TIMEOUT'});assert.equal(r.state.launches,1);
});
test('inventory parser retains presence but never invents arguments',async()=>{
 const {parseLaunchdInventory}=await import('../../scripts/install-event-ingestion.mjs');
 assert.deepEqual(parseLaunchdInventory('job = {\n state = running\n pid = 123\n runs = 2\n}'),{argv:null,pid:123,runs:2});
 assert.deepEqual(parseLaunchdInventory('job = {\n arguments = {\n /bin/sleep\n 30\n }\n pid = 123\n}'),{argv:['/bin/sleep','30'],pid:123,runs:0});
});

test('signal zero distinguishes a protected process from an absent owner', async () => {
 const {processExists}=await import('../../scripts/install-event-ingestion.mjs');
 const probe=code=>(pid, sig)=>{assert.equal(sig,0);assert.equal(pid,12);throw Object.assign(Error(),{code});};
 assert.equal(processExists(12,probe('EPERM')),true);
 assert.equal(processExists(12,probe('ESRCH')),false);
 assert.throws(()=>processExists(12,probe('EINVAL')),{code:'EINVAL'});
});
