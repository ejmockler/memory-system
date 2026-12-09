import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {watchGitInputs} from '../lib/connectors/git-events.js';
import {watchNativeGitInputs} from '../lib/connectors/git-native-events.js';
const git=(p,...args)=>{const r=spawnSync('git',['-C',p,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
function repo(p){fs.mkdirSync(p,{recursive:true});git(p,'init','-q');git(p,'config','user.name','Fixture');git(p,'config','user.email','fixture@example.invalid');fs.writeFileSync(join(p,'a'),'a');git(p,'add','.');git(p,'commit','-qm','init');return p;}
function rig(t){const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'git-events-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));let time=0,seq=0;const timers=new Map(),watches=[];const r={root,timers,watches,calls:0,fatals:0,
 watch:(p,o,cb)=>{const x={p,o,cb,closed:false,on(name,fn){if(name==='error')this.error=fn;},close(){this.closed=true;}};watches.push(x);return x;},
 now:()=>time,wallNow:()=>100000+time,setTimer:(fn,ms)=>{const id=++seq;timers.set(id,{fn,at:time+ms});return id;},clearTimer:id=>timers.delete(id),
 async tick(){assert.ok(timers.size);const [id,x]=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];timers.delete(id);time=x.at;x.fn();for(let i=0;i<1000;i++)await Promise.resolve();},
 emit(p,name,event='rename'){const xs=watches.filter(x=>!x.closed&&x.p===p);assert.ok(xs.length,p);xs.forEach(x=>x.cb(event,name));},
 start(extra={}){r.runner=watchGitInputs({repoRoots:[root],walkDepth:3,...r,resolveMetadata:async p=>{const x=spawnSync('git',['-C',p,'rev-parse','--path-format=absolute','--absolute-git-dir','--git-common-dir'],{encoding:'utf8'});return x.status===0?x.stdout.trim().split('\n'):[];},yieldControl:async()=>{},minIntervalMs:10,debounceMs:1,retryMs:1,drain:async()=>{r.calls++;return {errors:0};},onFatal:()=>r.fatals++,...extra});t.after(()=>r.runner.stop());return r.runner;}};return r;}
test('discovery parity: all surfaces, overlapping roots, bounded traversal, linked worktree metadata',async t=>{const r=rig(t),a=repo(join(r.root,'a')),linked=join(r.root,'linked');git(a,'worktree','add','-qb','fixture',linked);repo(join(r.root,'group','b'));repo(join(r.root,'.hidden'));repo(join(r.root,'node_modules','hidden'));repo(join(r.root,'a','nested'));fs.symlinkSync(a,join(r.root,'alias'));r.start();await r.tick();assert.deepEqual(r.runner.coverage(),[a,join(r.root,'group','b'),linked].sort());assert.ok(r.watches.some(x=>!x.o.recursive&&x.p===join(a,'.git','worktrees','linked')));assert.ok(r.watches.filter(x=>x.o.recursive).every(x=>x.p.includes('.git')));assert.ok(r.watches.some(x=>x.p===r.root&&!x.o.recursive));assert.equal(r.timers.size,0);});
test('new directory, .git creation, removal and missing root are causal discovery',async t=>{const r=rig(t),missing=join(r.root,'future','code');r.start({repoRoots:[missing]});await r.tick();fs.mkdirSync(join(r.root,'future'));r.emit(r.root,'future');await r.tick();fs.mkdirSync(missing);r.emit(join(r.root,'future'),'code');await r.tick();const p=repo(join(missing,'new'));r.emit(missing,'new');await r.tick();assert.deepEqual(r.runner.coverage(),[p]);fs.rmSync(p,{recursive:true});r.emit(missing,'new');await r.tick();assert.deepEqual(r.runner.coverage(),[]);});
test('ordinary file/object reads are ignored; ref storm coalesces and quiet has no timers',async t=>{const r=rig(t),a=repo(join(r.root,'a'));r.start();await r.tick();r.emit(r.root,'unrelated');r.emit(a,'a','change');r.emit(join(a,'.git'),'objects/ab/file','change');assert.equal(r.timers.size,0);for(let i=0;i<500;i++)r.emit(join(a,'.git','refs'),'heads/main','change');assert.equal(r.timers.size,1);await r.tick();assert.equal(r.calls,2);assert.equal(r.timers.size,0);assert.equal(r.runner.status().lastReconcile.nativeSignals,500);});
test('native hints during active work survive as one follow-up',async t=>{const r=rig(t),a=repo(join(r.root,'a'));let release;t.after(()=>release?.());let active=0,max=0;r.start({drain:async()=>{r.calls++;max=Math.max(max,++active);if(r.calls===1)await new Promise(x=>release=x);active--;return {};}});await r.tick();for(let i=0;i<500;i++)r.emit(join(a,'.git'),'HEAD','change');assert.equal(r.timers.size,0);release();for(let i=0;i<1000;i++)await Promise.resolve();assert.equal(r.timers.size,1);await r.tick();assert.equal(max,1);assert.equal(r.calls,2);});
test('failures retry finitely, then new genuine event reactivates; observer failure closes all',async t=>{const r=rig(t),a=repo(join(r.root,'a'));r.start({maxRetries:2,drain:async()=>{r.calls++;return {errors:1};}});await r.tick();await r.tick();await r.tick();assert.equal(r.calls,3);assert.equal(r.timers.size,0);assert.equal(r.runner.status().retryState,'exhausted');r.emit(join(a,'.git'),'HEAD');await r.tick();assert.equal(r.calls,4);r.watches.find(x=>!x.closed).error(new Error());assert.equal(r.fatals,1);assert.ok(r.watches.every(x=>x.closed));assert.equal(r.timers.size,0);});
test('replaced metadata and surface are rebound, old observers closed; bounds fail visibly',async t=>{const r=rig(t),a=repo(join(r.root,'a'));r.start();await r.tick();const old=r.watches.find(x=>x.p===join(a,'.git'));fs.renameSync(join(a,'.git'),join(a,'oldgit'));git(a,'init','-q');r.emit(a,'.git');await r.tick();assert.ok(old.closed);assert.ok(r.watches.some(x=>!x.closed&&x.p===join(a,'.git')));const bounded=watchGitInputs({repoRoots:[r.root],drain:async()=>assert.fail('limited plan must not capture'),watch:r.watch,maxObservers:1,minIntervalMs:0});await new Promise(resolve=>setTimeout(resolve,30));assert.equal(bounded.status().stopped,true);await bounded.stop();});
test('native fixture: startup, actual commit, burst, new surface, quiet and restart', {timeout:45000}, async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'git-native-')));let runner;
 t.after(async()=>{await runner?.stop();fs.rmSync(root,{recursive:true,force:true});});
 const a=repo(join(root,'a'));let calls=0,seen=new Set(),active=0,maxActive=0;
 const drain=async()=>{maxActive=Math.max(maxActive,++active);calls++;for(const p of runner.coverage())seen.add(git(p,'rev-parse','HEAD'));await new Promise(r=>setTimeout(r,2));active--;return {};};
 const wait=async predicate=>{const end=Date.now()+10000;while(!predicate()){assert.ok(Date.now()<end,'native causal work reached deadline');await new Promise(r=>setTimeout(r,20));}};
 const start=()=>watchNativeGitInputs({repoRoots:[root],drain,minIntervalMs:50,debounceMs:10,onFatal:e=>assert.fail(e)});
 runner=start();await wait(()=>calls>=1&&!runner.status().active&&!runner.status().scheduled);
 fs.writeFileSync(join(a,'a'),'next');git(a,'commit','-qam','next');const head=git(a,'rev-parse','HEAD');await wait(()=>seen.has(head)&&!runner.status().active&&!runner.status().scheduled);
 const branch=git(a,'branch','--show-current');for(let i=0;i<500;i++)fs.writeFileSync(join(a,'.git','HEAD'),'ref: refs/heads/'+branch+'\n');
 const b=repo(join(root,'group','b'));await wait(()=>runner.coverage().includes(b)&&!runner.status().active&&!runner.status().scheduled);
 // Kernel delivery is asynchronous: first reach bounded observed quiescence,
 // rather than treating the completion of one drain as an event-stream fence.
 let quietSince=Date.now(),signature='',quietDeadline=Date.now()+20000;
 while(Date.now()-quietSince<1500){const s=runner.status(),next=JSON.stringify([calls,s.active,s.scheduled,s.native.emittedEvents]);if(next!==signature||s.active||s.scheduled){signature=next;quietSince=Date.now();}assert.ok(Date.now()<quietDeadline,'native stream settles within bound');await new Promise(r=>setTimeout(r,20));}
 t.diagnostic(JSON.stringify({settledCalls:calls,native:runner.status().native}));
 const before=calls;await new Promise(r=>setTimeout(r,750));assert.equal(calls,before);assert.equal(runner.status().scheduled,false);const rawBefore=runner.status().native.rawEvents;for(let i=0;i<200;i++)fs.writeFileSync(join(a,'a'),String(i));await new Promise(r=>setTimeout(r,500));assert.equal(calls,before,'worktree content without ref changes is ignored');assert.ok(runner.status().native.rawEvents>rawBefore);assert.equal(maxActive,1);assert.ok(calls<15,`bounded drains: ${calls}`);
 await runner.stop();const old=calls;runner=start();await wait(()=>calls>old&&!runner.status().active&&!runner.status().scheduled);assert.deepEqual(runner.coverage(),[a,b]);
});
test('valid symlink Git metadata is watched at resolved target without following discovery symlinks',async t=>{
 const r=rig(t),a=repo(join(r.root,'a')),target=join(r.root,'metadata');fs.renameSync(join(a,'.git'),target);fs.symlinkSync(target,join(a,'.git'));r.start();await r.tick();assert.ok(r.watches.some(x=>!x.closed&&!x.o.recursive&&x.p===target));r.emit(target,'HEAD','change');await r.tick();assert.equal(r.calls,2);
});
test('native root replacement fails visibly and stop reaps child', {timeout:10000},async t=>{
 const parent=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'git-native-replace-'))),root=join(parent,'root');repo(join(root,'a'));let fatal=0;
 const runner=watchNativeGitInputs({repoRoots:[root],drain:async()=>({}),debounceMs:1,minIntervalMs:1,onFatal:()=>fatal++});
 t.after(async()=>{await runner.stop();fs.rmSync(parent,{recursive:true,force:true});});
 const wait=async fn=>{const end=Date.now()+7000;while(!fn()){assert.ok(Date.now()<end);await new Promise(r=>setTimeout(r,20));}};
 await wait(()=>runner.status().native.ready&&!runner.status().active);const pid=runner.status().native.pid;
 fs.renameSync(root,join(parent,'old'));fs.mkdirSync(root);await wait(()=>fatal===1);assert.equal(runner.status().stopped,true);await runner.stop();assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});
test('broken linked common-directory recovery retains an external causal guard',async t=>{
 const r=rig(t),surface=join(r.root,'surface'),worktree=join(r.root,'worktree-meta'),common=join(r.root,'external','common');fs.mkdirSync(surface);fs.mkdirSync(worktree);fs.mkdirSync(join(r.root,'external'));fs.writeFileSync(join(surface,'.git'),'gitdir: '+worktree+'\n');fs.writeFileSync(join(worktree,'commondir'),common+'\n');r.start({repoRoots:[surface]});await r.tick();assert.ok(r.watches.some(x=>!x.closed&&x.p===join(r.root,'external')));fs.mkdirSync(common);r.emit(join(r.root,'external'),'common');await r.tick();assert.ok(r.watches.some(x=>!x.closed&&x.p===common));
});
test('replacement or new child during native ack catches up before capture without rebuilding stable repositories',async t=>{
 for(const kind of ['replace','new-child']) {
  const r=rig(t),a=repo(join(r.root,'a')),stable=repo(join(r.root,'stable'));
  const resolved=new Map();let acknowledgements=0;
  r.start({resolveMetadata:async p=>{resolved.set(p,(resolved.get(p)||0)+1);return [join(p,'.git')];},
   afterRefresh:async()=>{acknowledgements++;if(acknowledgements!==1)return;
    if(kind==='replace'){fs.renameSync(a,join(r.root,'old'));fs.mkdirSync(a);}else repo(join(r.root,'new-child'));},
   drain:async()=>{r.calls++;assert.ok(acknowledgements>=2);return {};}});
  await r.tick();assert.equal(acknowledgements,2);assert.equal(r.calls,1);assert.equal(r.fatals,0);
  assert.equal(resolved.get(stable),1);assert.equal(r.runner.status().topologyPending,false);
  assert.deepEqual(r.runner.coverage(),[stable,join(r.root,kind==='replace'?'old':'a'),...(kind==='new-child'?[join(r.root,'new-child')]:[])].sort());
  assert.equal(r.timers.size,0);
 }
});
test('continuing attachment churn holds after finite catchup; a later hint recovers without lost coverage',async t=>{
 const r=rig(t);repo(join(r.root,'stable'));let acknowledgements=0,churn=true;
 r.start({maxRetries:0,afterRefresh:async()=>{acknowledgements++;if(churn)fs.mkdirSync(join(r.root,'new'+acknowledgements));}});
 await r.tick();assert.equal(acknowledgements,3);assert.equal(r.calls,0);assert.equal(r.fatals,0);
 assert.equal(r.runner.status().retryState,'exhausted');assert.equal(r.runner.status().topologyPending,true);assert.equal(r.timers.size,0);
 churn=false;r.emit(r.root,'new3');await r.tick();assert.equal(r.calls,1);assert.equal(r.runner.status().topologyPending,false);assert.equal(r.timers.size,0);
});

test('metadata wakes select affected surfaces; shared common-dir fans out; discovery scoped and retry full',async t=>{
 const r=rig(t),a=repo(join(r.root,'a')),b=repo(join(r.root,'b')),linked=join(r.root,'linked');git(a,'worktree','add','-qb','linked',linked);
 const scopes=[];let fail=false;
 r.start({drain:async scope=>{scopes.push(scope);return {errors:fail?1:0};}});await r.tick();assert.equal(scopes.at(-1).kind,'full');
 r.emit(join(b,'.git'),'HEAD');await r.tick();assert.deepEqual(scopes.at(-1),{kind:'selected_surfaces',surfaces:[b]});
 r.emit(join(a,'.git','refs'),'heads/main');await r.tick();assert.equal(scopes.at(-1).kind,'selected_surfaces');assert.deepEqual(new Set(scopes.at(-1).surfaces),new Set([a,linked]));
 const c=repo(join(r.root,'c'));r.emit(r.root,'c');await r.tick();assert.deepEqual(scopes.at(-1),{kind:'selected_surfaces',surfaces:[c]});assert.ok(r.runner.coverage().includes(c));
 fail=true;r.emit(join(b,'.git'),'HEAD');await r.tick();fail=false;await r.tick();assert.equal(scopes.at(-1).kind,'full');
});

test('ordinary file churn during attachment preserves coverage; a new .git marker invalidates it', async t=>{
 for(const marker of [false,true]){
  const r=rig(t), a=repo(join(r.root,'a')), empty=join(r.root,'empty');fs.mkdirSync(empty);
  let acknowledgements=0;
  r.start({afterRefresh:async()=>{
   acknowledgements++;
   fs.writeFileSync(join(r.root,'ordinary.txt'),'x');
   fs.writeFileSync(join(a,'.git','unrelated.tmp'),'x');
   if(marker && acknowledgements===1)fs.writeFileSync(join(empty,'.git'),'gitdir: unavailable\n');
  }});
  await r.tick();
  assert.equal(r.calls,1);assert.equal(r.fatals,0);assert.equal(acknowledgements,marker?2:1);
 }
});

test('unnamed boundary hints only wake for a changed guarded path', async t => {
  const r = rig(t);
  const missing = join(r.root, 'future');
  r.start({repoRoots: [missing]});
  await r.tick();
  for (let i = 0; i < 100; i++) r.emit(r.root, null, 'change');
  assert.equal(r.timers.size, 0);
  fs.mkdirSync(missing);
  r.emit(r.root, null, 'change');
  assert.equal(r.timers.size, 1);
  await r.tick();
  assert.equal(r.calls, 2);
});

test('incremental attachment catchup rereads changed ancestry, not stable directory censuses',async t=>{
 const r=rig(t),reads=new Map(),metadata=new Map();
 for(let i=0;i<8;i++){const group=join(r.root,'group'+i);fs.mkdirSync(group);repo(join(group,'repo'));fs.mkdirSync(join(group,'empty'));}
 let acknowledgements=0;
 r.start({readDirectory:(p,o)=>{reads.set(p,(reads.get(p)||0)+1);return fs.readdirSync(p,o);},
  resolveMetadata:async p=>{metadata.set(p,(metadata.get(p)||0)+1);return [join(p,'.git')];},
  afterRefresh:async()=>{if(++acknowledgements===1)repo(join(r.root,'group0','new'));}});
 await r.tick();assert.equal(r.calls,1);assert.equal(acknowledgements,2);assert.equal(r.runner.coverage().length,9);
 for(let i=1;i<8;i++){assert.equal(reads.get(join(r.root,'group'+i)),1);assert.equal(reads.get(join(r.root,'group'+i,'empty')),1);assert.equal(metadata.get(join(r.root,'group'+i,'repo')),1);}
 assert.equal(r.timers.size,0);
});

test('actual native child interruption during active capture reports immediately and cannot certify freshness', {timeout:15000},async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'git-native-loss-'))),a=repo(join(root,'a'));
 let runner,release,completed=0,successes=0,reason=null,entered=false;
 const wait=async pred=>{const end=Date.now()+7000;while(!pred()){assert.ok(Date.now()<end);await new Promise(r=>setTimeout(r,10));}};
 t.after(async()=>{release?.();await runner?.stop();fs.rmSync(root,{recursive:true,force:true});});
 runner=watchNativeGitInputs({repoRoots:[root],minIntervalMs:1,debounceMs:1,
  drain:async()=>{entered=true;await new Promise(r=>release=r);completed++;return {};},
  onObserverFailure:code=>{reason=code;},onResult:()=>successes++});
 await wait(()=>entered&&runner.status().native.ready);const oldPid=runner.status().native.pid;
 process.kill(oldPid,'SIGKILL');await wait(()=>reason!==null);
 assert.equal(reason,'git_native_exited');assert.equal(completed,0);assert.equal(runner.status().stopped,true);
 release();await runner.stop();assert.equal(completed,1);assert.equal(successes,0);assert.equal(runner.status().lastReconcile.success,false);
 assert.throws(()=>process.kill(oldPid,0),{code:'ESRCH'});
 fs.writeFileSync(join(a,'a'),'during interruption');git(a,'commit','-qam','during interruption');const head=git(a,'rev-parse','HEAD');let sampled=null;
 runner=watchNativeGitInputs({repoRoots:[root],minIntervalMs:1,debounceMs:1,drain:async()=>{sampled=git(a,'rev-parse','HEAD');return {};}});
 await wait(()=>sampled===head&&!runner.status().active);assert.deepEqual(runner.coverage(),[a]);
});


test('bounded named metadata topology hints retain unrelated holds and completed surfaces', async t=>{
 const r=rig(t),a=repo(join(r.root,'a')),b=repo(join(r.root,'b')),c=repo(join(r.root,'c'));
 const seen=[];
 r.start({boundedCapture:true,maxRetries:1,drain:async scope=>{const p=scope.surfaces[0];seen.push(p);return {errors:p===b?1:0};}});
 for(let i=0;r.timers.size&&i<20;i++)await r.tick();
 assert.equal(seen.filter(p=>p===b).length,2);assert.equal(r.runner.status().exhaustedSurfaces,1);
 const before=seen.length;
 for(let round=0;round<4;round++) {r.emit(join(a,'.git'),'refs');for(let i=0;r.timers.size&&i<20;i++)await r.tick();}
 assert.deepEqual(seen.slice(before),[a,a,a,a]);
 assert.equal(r.runner.status().exhaustedSurfaces,1);assert.equal(r.timers.size,0);
 r.emit(join(b,'.git'),'HEAD');for(let i=0;r.timers.size&&i<20;i++)await r.tick();
 assert.equal(seen.filter(p=>p===b).length,4,'own genuine metadata event reopens its finite allowance');
});

test('bounded named topology refresh reattaches replaced refs and retains hints during refresh',async t=>{
 const r=rig(t),a=repo(join(r.root,'a'));repo(join(r.root,'b'));const seen=[];let hint=false;
 r.start({boundedCapture:true,afterRefresh:async()=>{if(hint){hint=false;r.emit(join(a,'.git'),'HEAD');}},drain:async scope=>{seen.push(...scope.surfaces);return {errors:0};}});
 for(let i=0;r.timers.size&&i<20;i++)await r.tick();
 const before=seen.length,old=r.watches.find(w=>w.p===join(a,'.git','refs')&&!w.closed);
 fs.renameSync(join(a,'.git','refs'),join(a,'.git','refs-old'));fs.mkdirSync(join(a,'.git','refs'));hint=true;
 r.emit(join(a,'.git'),'refs');for(let i=0;r.timers.size&&i<20;i++)await r.tick();
 assert.ok(old.closed);assert.ok(r.watches.some(w=>w.p===old.p&&!w.closed));
 assert.deepEqual(seen.slice(before),[a]);assert.equal(r.runner.status().topologyPending,false);assert.equal(r.timers.size,0);
 const c=repo(join(r.root,'c'));r.emit(r.root,'c');for(let i=0;r.timers.size&&i<20;i++)await r.tick();
 assert.ok(r.runner.coverage().includes(c));assert.ok(seen.includes(c));
});

for (const mutation of ['new-surface','replaced-refs']) test('review: scoped refresh captures unannounced '+mutation, async t=>{
 const r=rig(t),a=repo(join(r.root,'a')),b=repo(join(r.root,'b'));let armed=false,target;const seen=[];
 r.start({boundedCapture:true,afterRefresh:async()=>{if(!armed)return;armed=false;if(mutation==='new-surface')target=repo(join(r.root,'c'));else{target=b;fs.renameSync(join(b,'.git','refs'),join(b,'.git','old-refs'));fs.mkdirSync(join(b,'.git','refs'));}},drain:async scope=>{seen.push(...scope.surfaces);return {errors:0};}});
 for(let i=0;r.timers.size&&i<30;i++)await r.tick();seen.length=0;armed=true;r.emit(join(a,'.git'),'refs');
 for(let i=0;r.timers.size&&i<30;i++)await r.tick();
 assert.ok(r.runner.coverage().includes(target));assert.ok(seen.includes(target),'validated changed surface must be captured without another hint');assert.equal(r.timers.size,0);
});

test('review: changed shared metadata queues every linked owner',async t=>{
 const r=rig(t),a=repo(join(r.root,'a')),b=repo(join(r.root,'b')),linked=join(r.root,'linked');git(b,'worktree','add','-qb','review-linked',linked);let armed=false;const seen=[];
 r.start({boundedCapture:true,afterRefresh:async()=>{if(!armed)return;armed=false;fs.renameSync(join(b,'.git','refs'),join(b,'.git','old-refs'));fs.mkdirSync(join(b,'.git','refs'));},drain:async scope=>{seen.push(...scope.surfaces);return {errors:0};}});
 for(let i=0;r.timers.size&&i<30;i++)await r.tick();seen.length=0;armed=true;r.emit(join(a,'.git'),'refs');for(let i=0;r.timers.size&&i<30;i++)await r.tick();
 assert.deepEqual([...new Set(seen)].sort(),[a,b,linked].sort());assert.equal(r.timers.size,0);
});

for (const boundedCapture of [false,true]) test('discovery-only empty folder does not recapture or reopen holds bounded='+boundedCapture,async t=>{
 const r=rig(t),a=repo(join(r.root,'a')),b=repo(join(r.root,'b'));const seen=[];
 r.start({boundedCapture,maxRetries:1,drain:async scope=>{seen.push(scope);return {errors:boundedCapture&&scope.surfaces?.[0]===b?1:0};}});
 for(let i=0;r.timers.size&&i<30;i++)await r.tick();
 const before=seen.length,held=r.runner.status().exhaustedSurfaces;
 const folder=join(r.root,'unrelated');fs.mkdirSync(folder);r.emit(r.root,'unrelated');
 for(let i=0;r.timers.size&&i<30;i++)await r.tick();
 fs.rmdirSync(folder);r.emit(r.root,'unrelated');
 for(let i=0;r.timers.size&&i<30;i++)await r.tick();
 assert.equal(seen.length,before,'empty discovery changes must not capture repositories');
 assert.equal(r.runner.status().exhaustedSurfaces,held);assert.equal(r.timers.size,0);
});

for (const boundedCapture of [false,true]) test('discovery scope preserves new copied moved replaced repositories bounded='+boundedCapture,async t=>{
 const r=rig(t),a=repo(join(r.root,'a')),b=repo(join(r.root,'b'));const seen=[];
 r.start({boundedCapture,maxRetries:1,drain:async scope=>{seen.push(scope);return {errors:boundedCapture&&scope.surfaces?.[0]===b?1:0};}});
 const settle=async()=>{for(let i=0;r.timers.size&&i<40;i++)await r.tick();assert.equal(r.timers.size,0);};await settle();seen.length=0;
 const folder=join(r.root,'group'),c=repo(join(folder,'c'));r.emit(r.root,'group');await settle();
 assert.deepEqual(seen.flatMap(x=>x.surfaces||[]),[c]);seen.length=0;
 const copied=join(r.root,'copy');fs.cpSync(folder,copied,{recursive:true});r.emit(r.root,'copy');await settle();
 assert.deepEqual(seen.flatMap(x=>x.surfaces||[]),[join(copied,'c')]);seen.length=0;
 const moved=join(r.root,'moved');fs.renameSync(copied,moved);r.emit(r.root,'copy');r.emit(r.root,'moved');await settle();
 assert.deepEqual(seen.flatMap(x=>x.surfaces||[]),[join(moved,'c')]);assert.ok(!r.runner.coverage().includes(join(copied,'c')));seen.length=0;
 fs.rmSync(folder,{recursive:true});repo(c);r.emit(r.root,'group');await settle();
 assert.deepEqual(seen.flatMap(x=>x.surfaces||[]),[c]);assert.equal(r.runner.status().exhaustedSurfaces,boundedCapture?1:0);
 assert.ok(r.runner.coverage().includes(a));assert.equal(r.fatals,0);
});

test('ambiguous empty-owner recursive event during attachment retains full fallback',async t=>{
 const r=rig(t);repo(join(r.root,'a'));let injected=false;const seen=[];
 r.start({watch:(p,o,cb)=>{const w=r.watch(p,o,cb);if(o.recursive&&!injected){injected=true;cb('change','heads/main');}return w;},drain:async scope=>{seen.push(scope.kind);return {errors:0};}});
 for(let i=0;r.timers.size&&i<20;i++)await r.tick();
 assert.equal(injected,true);assert.deepEqual(seen,['full','full']);assert.equal(r.timers.size,0);
});
for(const boundedCapture of [false,true])test('discovery-only hint preserves active foreground capture bounded='+boundedCapture,async t=>{
 const r=rig(t),a=repo(join(r.root,'a'));const seen=[];let release,hold=false;
 r.start({boundedCapture,drain:async scope=>{seen.push(scope);if(hold){hold=false;await new Promise(resolve=>release=resolve);}return {errors:0};}});
 for(let i=0;r.timers.size&&i<20;i++)await r.tick();seen.length=0;hold=true;
 r.emit(join(a,'.git'),'HEAD');await r.tick();assert.equal(typeof release,'function');
 fs.mkdirSync(join(r.root,'empty'));r.emit(r.root,'empty');assert.equal(r.runner.status().active,true);
 release();for(let i=0;i<100;i++)await Promise.resolve();for(let i=0;r.timers.size&&i<20;i++)await r.tick();
 assert.deepEqual(seen.map(s=>s.surfaces),[[a]]);assert.equal(r.runner.status().active,false);assert.equal(r.timers.size,0);
});
for(const boundedCapture of [false,true])test('detached discovery null rename is scoped; intact ambiguity remains full bounded='+boundedCapture,async t=>{
 const r=rig(t);repo(join(r.root,'a'));const empty=join(r.root,'empty');fs.mkdirSync(empty);const seen=[];
 r.start({boundedCapture,drain:async scope=>{seen.push(scope);return {errors:0};}});
 const settle=async()=>{for(let i=0;r.timers.size&&i<30;i++)await r.tick();assert.equal(r.timers.size,0);};await settle();seen.length=0;
 r.emit(empty,null);await settle();assert.equal(seen.length,1,'intact unnamed rename retains full fallback');seen.length=0;
 fs.rmdirSync(empty);r.emit(empty,null);r.emit(r.root,'empty');await settle();assert.equal(seen.length,0);
 fs.mkdirSync(empty);r.emit(r.root,'empty');await settle();seen.length=0;
 fs.renameSync(empty,join(r.root,'old-empty'));const replacement=repo(join(empty,'new'));r.emit(empty,null);r.emit(r.root,'empty');await settle();
 assert.deepEqual(seen.flatMap(s=>s.surfaces||[]),[replacement]);assert.ok(r.runner.coverage().includes(replacement));
});

test('a sustained stream overrun reconciles lost refs and topology, then settles without restarting', async t=>{
  const r=rig(t), a=repo(join(r.root,'a')), b=repo(join(r.root,'b')), heads=new Map();
  let pages=0;
  r.start({boundedCapture:true, drain:async scope=>{
    assert.equal(scope.surfaces.length,1);
    const path=scope.surfaces[0];
    heads.set(path,git(path,'rev-parse','HEAD'));
    pages++;
    return {errors:0};
  }});
  const settle=async()=>{for(let i=0;r.timers.size&&i<20;i++)await r.tick();assert.equal(r.timers.size,0);};
  await settle();
  const retained=r.watches.filter(w=>!w.closed);
  const first=heads.get(a);
  git(a,'commit','--allow-empty','-qm','missed');
  const c=repo(join(r.root,'c'));
  for(let i=0;i<500;i++)r.runner.requestFullRescan();
  await r.tick();
  git(a,'commit','--allow-empty','-qm','during scan');
  for(let i=0;i<500;i++)r.runner.requestFullRescan();
  while (r.runner.status().lossScans !== 2) await r.tick();
  // Another real overrun during the trailing scan must have its own later
  // census. Even a large burst cannot restart the ongoing pass per hint.
  git(a,'commit','--allow-empty','-qm','during second scan');
  for(let i=0;i<500;i++)r.runner.requestFullRescan();
  await settle();
  assert.equal(r.runner.status().completedLossScans,3);
  assert.equal(r.runner.status().lossScans,3);
  assert.equal(pages,11);
  assert.notEqual(first,heads.get(a));
  for(const path of [a,b,c])assert.equal(heads.get(path),git(path,'rev-parse','HEAD'));
  assert.ok(retained.every(w=>!w.closed));
  assert.equal(r.fatals,0);
});
