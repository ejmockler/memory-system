import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {GIT_SERVICE_MIN_INTERVAL_MS, watchGitInputs} from '../lib/connectors/git-events.js';
import {watchNativeGitInputs} from '../lib/connectors/git-native-events.js';
const git=(p,...args)=>{const r=spawnSync('git',['-C',p,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
function repo(p){fs.mkdirSync(p,{recursive:true});git(p,'init','-q');git(p,'config','user.name','Fixture');git(p,'config','user.email','fixture@example.invalid');fs.writeFileSync(join(p,'a'),'a');git(p,'add','.');git(p,'commit','-qm','init');return p;}
function rig(t){const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'git-events-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));let time=0,seq=0;const timers=new Map(),watches=[];const r={root,timers,watches,calls:0,fatals:0,
 watch:(p,o,cb)=>{const x={p,o,cb,closed:false,on(name,fn){if(name==='error')this.error=fn;},close(){this.closed=true;}};watches.push(x);return x;},
 advance:ms=>{time+=ms;},now:()=>time,wallNow:()=>100000+time,setTimer:(fn,ms)=>{const id=++seq;timers.set(id,{fn,at:time+ms});return id;},clearTimer:id=>timers.delete(id),
 async tick(){assert.ok(timers.size);const [id,x]=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];timers.delete(id);time=x.at;x.fn();for(let i=0;i<1000;i++)await Promise.resolve();},
 emit(p,name,event='rename'){const xs=watches.filter(x=>!x.closed&&x.p===p);assert.ok(xs.length,p);xs.forEach(x=>x.cb(event,name));},
 start(extra={}){r.runner=watchGitInputs({repoRoots:[root],walkDepth:3,...r,resolveMetadata:async p=>{const x=spawnSync('git',['-C',p,'rev-parse','--path-format=absolute','--absolute-git-dir','--git-common-dir'],{encoding:'utf8'});return x.status===0?x.stdout.trim().split('\n'):[];},yieldControl:async()=>{},minIntervalMs:10,debounceMs:1,retryMs:1,drain:async()=>{r.calls++;return {errors:0};},onFatal:()=>r.fatals++,...extra});t.after(()=>r.runner.stop());return r.runner;}};return r;}

test('durable backlog schedules selected pages then reaches timer-free idle',async t=>{const r=rig(t),a=repo(join(r.root,'a')),scopes=[];r.start({drain:async scope=>{scopes.push(scope);return scopes.length<3?{hasMore:true,continuationSurfaces:[a]}:{hasMore:false};}});await r.tick();assert.equal(r.timers.size,1);await r.tick();assert.deepEqual(scopes[1],{kind:'selected_surfaces',surfaces:[a]});await r.tick();assert.equal(scopes.length,3);assert.equal(r.timers.size,0);});


test('bounded coverage alternates fresh hints with retained surfaces and exhausts only failing surface',async t=>{
 const r=rig(t);const repos=Array.from({length:9},(_,i)=>repo(join(r.root,`r${i}`)));const seen=[];
 r.start({boundedCapture:true,maxRetries:1,drain:async scope=>{
   assert.equal(scope.kind,'selected_surfaces');assert.equal(scope.boundedPage,true);assert.equal(scope.surfaces.length,1);
   const p=scope.surfaces[0];seen.push(p);return {errors:p===repos[0]?1:0};
 }});
 await r.tick();
 // A late hint overtakes background, without starving background thereafter.
 r.emit(join(repos[8],'.git'),'HEAD');await r.tick();assert.equal(seen[1],repos[8]);
 for(let i=0;i<30&&r.timers.size;i++)await r.tick();
 assert.equal(r.timers.size,0);assert.equal(new Set(seen).size,9);
 assert.equal(seen.filter(x=>x===repos[0]).length,2);
 assert.equal(r.runner.status().exhaustedSurfaces,1);assert.equal(r.runner.status().failedSurfaces,1);
 assert.equal(r.runner.status().retryState,'exhausted');
});

test('bounded slices keep event arriving during capture and do not charge discovery to capture rest',async t=>{
 const r=rig(t),a=repo(join(r.root,'a')),b=repo(join(r.root,'b'));const seen=[];let release,entered;
 const started=new Promise(resolve=>entered=resolve);
 r.start({boundedCapture:true,drain:async scope=>{seen.push(scope.surfaces[0]);if(seen.length===1){entered();await new Promise(resolve=>release=resolve);}return {errors:0};}});
 await r.tick();await started;r.emit(join(a,'.git'),'HEAD');release();
 for(let i=0;i<100;i++)await Promise.resolve();
 for(let i=0;i<8&&r.timers.size;i++)await r.tick();
 assert.deepEqual(seen,[a,a,b]);assert.equal(r.timers.size,0);
});


test('initial discovery wall cost does not multiply into inter-surface capture cooldown',async t=>{
 const r=rig(t);repo(join(r.root,'a'));repo(join(r.root,'b'));
 r.start({boundedCapture:true,resolveMetadata:async()=>{r.advance(1000);return [];},drain:async()=>({errors:0})});
 await r.tick();assert.equal(r.timers.size,1);
 const next=[...r.timers.values()][0];assert.ok(next.at-r.now()<=10);
 await r.tick();assert.equal(r.timers.size,0);
});


test('graft metadata changes select the covered repository without unrelated info churn',async t=>{
 const r=rig(t),a=repo(join(r.root,'a'));const scopes=[];
 const info=join(a,'.git','info');
 fs.mkdirSync(info,{recursive:true});
 r.start({boundedCapture:true,drain:async scope=>{scopes.push(scope);return {errors:0};}});
 await r.tick();assert.equal(r.timers.size,0);
 const observer=r.watches.find(x=>!x.closed&&x.p===info);
 assert.ok(observer);assert.deepEqual(observer.o.getRules().names,['.git','grafts']);
 r.emit(info,'exclude');assert.equal(r.timers.size,0);
 fs.writeFileSync(join(info,'grafts'),'# fixture metadata change\n');
 r.emit(info,'grafts');await r.tick();
 assert.equal(scopes.length,2);assert.deepEqual(scopes[1].surfaces,[a]);
 assert.equal(r.timers.size,0);
});

test('bounded production Git enforces the floor after slow discovery, retries and early timers', async t => {
  const r = rig(t);
  const a = repo(join(r.root, 'a')), b = repo(join(r.root, 'b'));
  const calls = [];
  r.start({
    boundedCapture:true, minIntervalMs:GIT_SERVICE_MIN_INTERVAL_MS,
    afterRefresh:async () => { r.advance(15_000); },
    drain:async scope => {
      calls.push({ at:r.now(), repo:scope.surfaces[0] });
      if (calls.length === 1) {
        for (let i = 0; i < 500; i++) r.emit(join(a, '.git'), 'HEAD', 'change');
        return { errors:1 };
      }
      // The nine-times rest remains stronger than the floor for this capture.
      if (calls.length === 2) r.advance(1_500);
      return { errors:0 };
    },
  });
  await r.tick();
  assert.deepEqual(calls, [{at:15_000, repo:a}]);
  const [key, timer] = [...r.timers][0];
  assert.equal(timer.at, 25_000);
  r.timers.delete(key);
  r.advance(9_999.5);
  await timer.fn();
  assert.equal(calls.length, 1);
  assert.equal(r.timers.size, 1);
  await r.tick();
  await r.tick();
  assert.deepEqual(calls.map(x => x.repo), [a, a, b]);
  assert.ok(calls[1].at - calls[0].at >= 10_000);
  assert.ok(calls[2].at - calls[1].at >= 15_000);
  assert.equal(r.timers.size, 0);
});

test('background admission rotates across owner loss, removed positions and changed roots',async t=>{
  const r=rig(t), one=join(r.root,'one'), two=join(r.root,'two');
  const a=repo(join(one,'a')), b=repo(join(one,'b')), c=repo(join(two,'c'));
  let after=null; const attempts=[];
  async function epoch(roots, hint) {
    r.start({repoRoots:roots,boundedCapture:true,readBackgroundPosition:async()=>after,
      afterRefresh:async()=>{if(hint)r.emit(join(hint,'.git'),'HEAD');},
      drain:async scope=>{
        const selected=scope.surfaces[0];
        assert.equal(scope.backgroundPage,true,'first restarted turn admits background despite a fresh hint');
        after=selected;attempts.push(selected);
        return {errors:selected===b?1:0};
      }});
    await r.tick();await r.runner.stop();
  }
  await epoch([one],a); await epoch([one],a); // b is a repeatable failed page
  fs.rmSync(b,{recursive:true});
  await epoch([two,one],a); // closest successor of removed b is c
  await epoch([two,one],c); // wrap across roots
  assert.deepEqual(attempts,[a,b,c,a]);
});
