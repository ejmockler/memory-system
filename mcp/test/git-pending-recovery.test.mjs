import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'git-page-')));
for(const [key,sub] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'})){process.env[key]=path.join(root,sub);fs.mkdirSync(process.env[key],{recursive:true});}
const {GitLogConnector}=await import('../lib/connectors/git-log-local.js');
const group=path.join(root,'repos'),repo=path.join(group,'repo');fs.mkdirSync(repo,{recursive:true});
function git(...args){const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_COMMITTER_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_EMAIL:'fixture@example.test'}});assert.equal(r.status,0,r.stderr);return r.stdout.trim();}
git('init','-q','-b','master');git('commit','--allow-empty','-qm','Initial commit');const sentinel=git('rev-parse','HEAD');
for(let i=0;i<38;i++)git('commit','--allow-empty','-qm',`Implement durable parser invariant ${i}`,'-m','Detailed semantic rationale '.repeat(300));
git('checkout','-qb','side',sentinel);for(let i=0;i<5;i++)git('commit','--allow-empty','-qm',`Implement independent sibling functionality ${i}`,'-m','Detailed separate lineage rationale '.repeat(300));git('checkout','-q','master');
const make=()=>new GitLogConnector({repoRoots:[group],walkDepth:1,operatorEmails:['fixture@example.test'],classifyBypass:true,logMaxCommitsFirstRun:3,logMaxBufferBytes:5000});
test('overflow retains frozen frontier, restart pages all lineages and later arriving commit',async()=>{
 let c=make(),r=await c.pollOnce();assert.equal(r.errors,1);let state=await c.readCursor();assert(state.per_repo_pending_walks[repo]);assert(!state.per_repo_ref_tips?.[repo]);assert.equal(state.per_repo_pending_walks[repo].offset,0);
 // A newer tip must not move the frozen paging universe or get acknowledged by it.
 git('commit','--allow-empty','-qm','Implement late arriving independent durable action');
 let sawMore=false;for(let i=0;i<5;i++){c=make();r=await c.pollOnce();assert.equal(r.errors,0,JSON.stringify(r));sawMore ||= r.hasMore;state=await c.readCursor();if(!state.per_repo_pending_walks[repo])break;}
 assert(sawMore);assert(!state.per_repo_pending_walks[repo]);assert.equal(r.hasMore,true);assert.deepEqual(r.continuationSurfaces,[repo]);
 c=make();r=await c.pollOnce();assert.equal(r.errors,0);assert.equal(r.appended,1);
 const rows=fs.readFileSync(path.join(root,'storage/sources/git-log.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows.length,44);assert.equal(new Set(rows.map(x=>x.source_msg_id)).size,44);
 assert.equal((await make().pollOnce()).walked,0);
});
test('failed append preserves pending offset and restart completes without duplicates',async()=>{
 for(let i=0;i<3;i++)git('commit','--allow-empty','-qm',`Implement crash retry transaction safety ${i}`,'-m','Detailed durable retry explanation '.repeat(300));
 let c=make();assert.equal((await c.pollOnce()).errors,1);const before=await c.readCursor();const tips=before.per_repo_ref_tips[repo];
 c=make();const append=c.appendLedgerRow.bind(c);let calls=0;c.appendLedgerRow=async row=>{if(++calls===2)throw Object.assign(new Error('injected'),{code:'TEST_APPEND'});return append(row);};assert.equal((await c.pollOnce()).errors,1);
 const interrupted=await c.readCursor();assert.equal(interrupted.per_repo_pending_walks[repo].offset,0);assert.deepEqual(interrupted.per_repo_ref_tips[repo],tips);
 c=make();assert.equal((await c.pollOnce()).errors,0);assert(!(await c.readCursor()).per_repo_pending_walks[repo]);
 const rows=fs.readFileSync(path.join(root,'storage/sources/git-log.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows.length,47);assert.equal(new Set(rows.map(x=>x.source_msg_id)).size,47);
});
test('same worker retries an append failure after dedup reservation',async()=>{
 git('commit','--allow-empty','-qm','Implement same worker durable retry');
 const c=make(),write=c._appendPreparedLedgerBytes.bind(c);let first=true;
 c._appendPreparedLedgerBytes=async bytes=>{if(first){first=false;throw Object.assign(new Error('injected'),{code:'TEST_PREWRITE'});}return write(bytes);};
 assert.equal((await c.pollOnce()).errors,1);
 assert.equal((await c.pollOnce()).appended,1);
 assert.equal((await c.pollOnce()).appended,0);
});
test('quarantine failure retains frontier until durable retry',async()=>{
 git('checkout','--orphan','quarantine');git('commit','--allow-empty','-qm','Initial commit');
 const q=path.join(root,'storage/quarantine/git-log');fs.rmSync(q,{recursive:true,force:true});fs.writeFileSync(q,'blocked');
 const c=make(),before=await c.readCursor();assert.equal((await c.pollOnce()).errors,1);
 assert.deepEqual((await c.readCursor()).per_repo_ref_tips[repo],before.per_repo_ref_tips[repo]);
 fs.unlinkSync(q);assert.equal((await c.pollOnce()).errors,0);assert.notDeepEqual((await c.readCursor()).per_repo_ref_tips[repo],before.per_repo_ref_tips[repo]);
});
test('missing pinned object refuses without closing pending work',async()=>{const c=make();await assert.rejects(()=>c._readPendingGitPage(repo,{version:1,tips:['f'.repeat(40)],exclude:[],offset:0}),e=>e.code==='GIT_PENDING_READ_FAILED');});
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));

function graphFixture(name) {
 const p=path.join(root,name);fs.mkdirSync(p);const run=(...args)=>{const r=spawnSync('git',['-C',p,...args],{encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_COMMITTER_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_EMAIL:'fixture@example.test'}});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
 run('init','-q');const ids=[];for(let i=0;i<6;i++){run('commit','--allow-empty','-qm',`Implement graph coverage ${name} ${i}`);ids.push(run('rev-parse','HEAD'));}
 const make=(lane='bounded')=>new GitLogConnector({repoRoots:[p],walkDepth:0,operatorEmails:['fixture@example.test'],classifyBypass:true,sourceLedgerPath:path.join(root,`${name}-${lane}.jsonl`),cursorPath:path.join(root,`${name}-${lane}.json`)});
 return {p,run,ids,make,scope:{kind:'selected_surfaces',surfaces:[p],boundedPage:true}};
}
async function completeGraph(f,max=20) {
 let r;for(let i=0;i<max;i++){r=await f.make().pollOnce(f.scope);assert.equal(r.errors,0,JSON.stringify(r));assert.ok(r.walked<=1);if(!r.hasMore)return r;}assert.fail('bounded graph did not settle');
}
function graphIds(name,lane='bounded'){return fs.readFileSync(path.join(root,`${name}-${lane}.jsonl`),'utf8').trim().split('\n').map(x=>JSON.parse(x).source_msg_id).sort();}

test('native pages preserve ordinary shallow, replacement and graft capture with restart',async()=>{
 for(const type of ['shallow','replacement','graft']) {
   const f=graphFixture(type);
   if(type==='shallow')fs.writeFileSync(path.join(f.p,'.git','shallow'),f.ids[3]+'\n');
   if(type==='replacement')f.run('replace',f.ids[4],f.ids[1]);
   if(type==='graft')fs.mkdirSync(path.join(f.p,'.git','info'),{recursive:true});
   if(type==='graft')fs.writeFileSync(path.join(f.p,'.git','info','grafts'),`${f.ids[5]} ${f.ids[2]}\n`);
   assert.equal((await f.make('manual').pollOnce()).errors,0);
   await completeGraph(f);assert.deepEqual(graphIds(type),graphIds(type,'manual'));
 }
});

test('graph deepening during awaited publication cannot close old universe; restart recovers every row',async()=>{
 const f=graphFixture('deepening');const shallow=path.join(f.p,'.git','shallow');fs.writeFileSync(shallow,f.ids[3]+'\n');
 const c=f.make();const append=c.appendLedgerRow.bind(c);let changed=false;
 c.appendLedgerRow=async row=>{const result=await append(row);if(!changed){changed=true;fs.unlinkSync(shallow);}return result;};
 const first=await c.pollOnce(f.scope);assert.equal(first.errors,1);assert.equal(changed,true);
 const state=await c.readCursor();assert.equal(state.per_repo_ref_tips?.[f.p],undefined);assert.equal(state.per_repo_pending_walks[f.p],undefined);
 await completeGraph(f);assert.equal(graphIds('deepening').length,6);assert.equal(new Set(graphIds('deepening')).size,6);
});

test('missing exclusion broadens only exclusions and preserves all positive roots across restart',async()=>{
 const f=graphFixture('missing-exclusion');await completeGraph(f);
 f.run('commit','--allow-empty','-qm','Implement fresh positive branch');
 f.run('checkout','-qb','other',f.ids[1]);f.run('commit','--allow-empty','-qm','Implement second independent branch');
 const c=f.make(),state=await c.readCursor();state.per_repo_ref_tips[f.p]=['f'.repeat(40)];await c.writeCursor(state);
 await completeGraph(f);assert.equal(graphIds('missing-exclusion').length,8);assert.equal(new Set(graphIds('missing-exclusion')).size,8);
});

test('legacy ordinary frontier adoption does not rewalk acknowledged historical commits',async()=>{
 const f=graphFixture('legacy-adoption');const c=f.make();assert.equal((await c.pollOnce()).errors,0);
 const before=await c.readCursor();assert.equal(before.per_repo_graph_signatures,undefined);
 const result=await f.make().pollOnce(f.scope);assert.equal(result.errors,0);assert.equal(result.walked,0);assert.equal(result.hasMore,false);
 assert.equal(graphIds('legacy-adoption').length,6);
});

test('background position survives first-page interruption without acknowledging or rewriting Git frontiers',async()=>{
  const f=graphFixture('background-claim'),g=graphFixture('foreground-preservation');
  await completeGraph(f);
  let c=f.make();
  const before=await c.readCursor(), originalWrite=c.writeCursor.bind(c);
  const heavyBefore=fs.statSync(c.heavyCursorPath,{bigint:true});
  c.writeCursor=async state=>{await originalWrite(state);throw Error('synthetic owner exit after durable claim');};
  await assert.rejects(c.pollOnce({...f.scope,backgroundPage:true}),/synthetic owner exit/);
  assert.deepEqual(await c.readCursor(),{...before,last_background_surface:f.p});
  assert.equal(fs.statSync(c.heavyCursorPath,{bigint:true}).ino,heavyBefore.ino);
  c=f.make();
  const actual=c.writeCursor.bind(c);let writes=0;
  c.writeCursor=async state=>{writes++;return actual(state);};
  await c.pollOnce({...f.scope,backgroundPage:true});assert.equal(writes,2,'one extra write on first turn per owner');
  await c.pollOnce({...f.scope,backgroundPage:true});assert.equal(writes,3,'ordinary background turns piggyback existing write');
  await c.pollOnce(g.scope);assert.equal((await c.readCursor()).last_background_surface,f.p);
  await c.pollOnce({...g.scope,backgroundPage:true});assert.equal((await c.readCursor()).last_background_surface,g.p);
});
