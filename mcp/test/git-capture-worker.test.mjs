import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,mkdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {startEventHealth,probeEventHealth} from '../lib/connectors/event-health.js';
import {createGitCaptureWorker} from '../lib/connectors/git-capture-worker.js';

test('one capture owner can block on synchronous work while controller stays responsive; stop reaps',async t=>{
 const root=mkdtempSync('/tmp/gw-');
 const gate = new Int32Array(new SharedArrayBuffer(8));
 const entry = join(root,'fixture.mjs');
 writeFileSync(entry, `import {parentPort,workerData} from 'node:worker_threads';
 const gate = workerData.options.gate;
 parentPort.on('message', m => {
   if (m.kind === 'stop') return parentPort.close();
   Atomics.store(gate,0,1);
   Atomics.notify(gate,0);
   Atomics.wait(gate,1,0,15000);
   parentPort.postMessage({id:m.id,result:{appended:0,scope:m.scope}});
 });`);
 const worker=createGitCaptureWorker({gate}, {workerURL:pathToFileURL(entry)});t.after(()=>worker.stop());
 const healthOptions={source:'git-log',rootId:'fixture',runtimeDir:join(root,'health')};
 const health=await startEventHealth({...healthOptions,getStatus:()=>({runState:'ready',watcherReady:true,watcherCount:1,watcherError:'none',running:worker.status().active})});t.after(()=>health.close());
 const drain=worker.drain({kind:'full'});
 try {
   await assert.rejects(worker.drain(),/not_available/);
   await Atomics.waitAsync(gate,0,0,10000).value;
   assert.equal(Atomics.load(gate,0),1);
   assert.equal((await probeEventHealth({...healthOptions,expectedInstanceId:health.instanceId})).outcome,'running');
 } finally {
   Atomics.store(gate,1,1);
   Atomics.notify(gate,1);
   await drain;
 }
 assert.deepEqual(await drain,{appended:0,scope:{kind:'full'}});await worker.stop();assert.equal(worker.status().exited,true);
 await health.close();rmSync(root,{recursive:true,force:true});
});

test('actual worker imports connector and handles empty isolated source without live capture',async t=>{
 const root=mkdtempSync(join(tmpdir(),'git-worker-empty-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const previous=process.env.MEMORY_ROOT;process.env.MEMORY_ROOT=root;
 const worker=createGitCaptureWorker({repoRoots:[root],sourceLedgerPath:join(root,'source.jsonl'),cursorPath:join(root,'state.json')});if(previous===undefined)delete process.env.MEMORY_ROOT;else process.env.MEMORY_ROOT=previous;t.after(()=>worker.stop());
 const result=await worker.drain({kind:'full'});assert.equal(result.repos,0);assert.equal(result.errors,0);await worker.stop();assert.equal(worker.status().exited,true);
});


test('actual selected capture leaves independent repository cursor and frontier intact',async t=>{
 const root=mkdtempSync(join(tmpdir(),'git-worker-scope-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const git=(p,...args)=>{const r=spawnSync('git',['-C',p,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
 const repos=['a','b'].map(name=>{const p=join(root,name);mkdirSync(p);git(p,'init','-q');git(p,'config','user.name','Fixture');git(p,'config','user.email','fixture@example.invalid');writeFileSync(join(p,'a'),'a');git(p,'add','.');git(p,'commit','-qm','fixture baseline');return p;});
 const previous=process.env.MEMORY_ROOT;process.env.MEMORY_ROOT=root;
 const cursorPath=join(root,'state.json');const worker=createGitCaptureWorker({repoRoots:repos,classifyBypass:true,sourceLedgerPath:join(root,'source.jsonl'),cursorPath});if(previous===undefined)delete process.env.MEMORY_ROOT;else process.env.MEMORY_ROOT=previous;t.after(()=>worker.stop());
 const first=await worker.drain({kind:'full'});assert.equal(first.errors,0);assert.equal(first.repos,2);const before=JSON.parse(readFileSync(cursorPath));
 writeFileSync(join(repos[0],'a'),'next');git(repos[0],'commit','-qam','fixture successor');
 const next=await worker.drain({kind:'selected_surfaces',surfaces:[repos[0]]});assert.equal(next.errors,0);assert.equal(next.repos,1);const after=JSON.parse(readFileSync(cursorPath));
 assert.equal(after.per_repo_cursors[repos[1]],before.per_repo_cursors[repos[1]]);assert.equal(after.per_repo_cursors[repos[0]],git(repos[0],'rev-parse','HEAD'));await worker.stop();
});

test('cold and changed topology yield to actual nonce health during asynchronous metadata resolution',async t=>{
 const {watchGitInputs}=await import('../lib/connectors/git-events.js');
 const {startObservedEventRunner}=await import('../lib/connectors/event-health.js');
 const {execFile}=await import('node:child_process');
 const root=mkdtempSync('/tmp/gt-'),repo=join(root,'repo');mkdirSync(repo);mkdirSync(join(repo,'.git'));for(let i=0;i<140;i++)mkdirSync(join(root,'d'+i));
 const watches=[];let entered=0,drains=0,yields=0;
 const runner=await startObservedEventRunner({source:'git-log',memoryRoot:root,healthOptions:{runtimeDir:join(root,'health')},drain:async()=>{drains++;return {errors:0};},startRunner:callbacks=>watchGitInputs({repoRoots:[root],minIntervalMs:0,debounceMs:0,now:()=>0,...callbacks,
  // This fixture exercises nonce responses during topology resolution.
  // Duty-cycle accounting has its own deterministic-clock coverage.
  yieldControl:()=>new Promise(resolve=>setImmediate(()=>{yields++;resolve();})),
  resolveMetadata:async p=>{entered++;await new Promise((resolve,reject)=>execFile(process.execPath,['-e','Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300)'],e=>e?reject(e):resolve()));return [join(p,'.git')];},
  watch:(p,o,cb)=>{const w={p,cb,closed:false,on(){},close(){this.closed=true}};watches.push(w);return w;}})});
 t.after(async()=>{await runner.stop();rmSync(root,{recursive:true,force:true})});
 const wait=async predicate=>{const deadline=Date.now()+5000;while(!predicate()){assert.ok(Date.now()<deadline);await new Promise(r=>setTimeout(r,5))}};
 const {eventHealthConfig}=await import('../lib/connectors/event-health.js');const options={...eventHealthConfig({source:'git-log',memoryRoot:root}),runtimeDir:join(root,'health'),expectedInstanceId:runner.instanceId};
 await wait(()=>entered===1);const cold=await probeEventHealth(options);assert.notEqual(cold.outcome,'unreachable');assert.equal(cold.running,true);await wait(()=>drains===1&&!runner.status().active);
 mkdirSync(join(root,'new'));mkdirSync(join(root,'new','.git'));watches.find(w=>w.p===root&&!w.closed).cb('rename','new');await wait(()=>entered===2);const changed=await probeEventHealth(options);assert.notEqual(changed.outcome,'unreachable');assert.equal(changed.running,true);await wait(()=>drains===2&&!runner.status().active);assert.ok(yields>=4);assert.equal(runner.status().scheduled,false);
});

test('native bounded capture pages durable history across worker restart and serves independent surfaces', {timeout:180000}, async t=>{
 const {realpathSync}=await import('node:fs');
 const {watchNativeGitInputs}=await import('../lib/connectors/git-native-events.js');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'git-native-slices-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const group=join(root,'repos');mkdirSync(group);
 const git=(p,...args)=>{const r=spawnSync('git',['-C',p,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
 const repos=['a','b','c'].map(name=>{const p=join(group,name);mkdirSync(p);git(p,'init','-q');git(p,'config','user.name','Fixture');git(p,'config','user.email','fixture@example.invalid');return p;});
 for(let i=0;i<36;i++)git(repos[0],'commit','--allow-empty','-qm',`Implement capture invariant ${i}`,'-m','Distinct durable implementation detail');
 for(const p of repos.slice(1))git(p,'commit','--allow-empty','-qm','Implement independent capture path');
 const cursorPath=join(root,'state.json'),sourceLedgerPath=join(root,'source.jsonl');
 const options={repoRoots:[group],walkDepth:1,classifyBypass:true,operatorEmails:['fixture@example.invalid'],sourceLedgerPath,cursorPath};
 const create=()=>{const old=process.env.MEMORY_ROOT;process.env.MEMORY_ROOT=root;try{return createGitCaptureWorker(options);}finally{if(old===undefined)delete process.env.MEMORY_ROOT;else process.env.MEMORY_ROOT=old;}};
 let worker=create();let runner;const scopes=[],results=[],durations=[];let restarted=false;
 t.after(async()=>{await runner?.stop();await worker.stop();});
 runner=watchNativeGitInputs({repoRoots:[group],walkDepth:1,boundedCapture:true,minIntervalMs:0,debounceMs:10,
   // Real native attachment and worker execution; only duty-clock elapsed is
   // fixed in this fixture to avoid spending minutes on deliberately old data.
   now:()=>0,
   drain:async scope=>{
     scopes.push(scope);const before=performance.now();const r=await worker.drain(scope);durations.push(performance.now()-before);results.push(r);
     assert.equal(r.errors,0);assert.ok(r.walked<=1);assert.equal(scope.surfaces.length,1);
     if(!restarted){
       const pending=JSON.parse(readFileSync(join(root,'state.heavy.json'),'utf8')).per_repo_pending_walks[repos[0]];
       assert.equal(pending.offset,1);assert.ok(pending.spool);assert.equal(pending.tips.length>0,true);
       await worker.stop();worker=create();restarted=true;
       git(repos[2],'commit','--allow-empty','-qm','Implement later native event delivery');
     }
     return r;
   }});
 const until=Date.now()+120000;
 while(Date.now()<until){const s=runner.status();if(results.length&& !s.active&&!s.dirty&&!s.scheduled)break;await new Promise(r=>setTimeout(r,30));}
 const status=runner.status();assert.equal(status.lastObserverFailure,null);assert.equal(status.dirty,false);assert.equal(status.scheduled,false);assert.equal(status.active,false);
 assert.ok(restarted);assert.equal(new Set(scopes.flatMap(s=>s.surfaces)).size,3);
 const rows=readFileSync(sourceLedgerPath,'utf8').trim().split('\n').map(JSON.parse);
 assert.equal(rows.length,39);assert.equal(new Set(rows.map(x=>x.source_msg_id)).size,39);
 const sorted=[...durations].sort((a,b)=>a-b);t.diagnostic(JSON.stringify({requests:durations.length,totalWorkerMs:durations.reduce((a,b)=>a+b,0),medianWorkerMs:sorted[Math.floor(sorted.length/2)],maxWorkerMs:sorted.at(-1),rows:rows.length}));
 const before=scopes.length;await new Promise(r=>setTimeout(r,500));assert.equal(scopes.length,before);
 await runner.stop();await worker.stop();
});
