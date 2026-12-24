import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
const root=fs.mkdtempSync(join(tmpdir(),'jw-'));
process.env.MEMORY_ROOT=root;
for(const [key,dir] of Object.entries({POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',TELEMETRY_BASE_DIR:'telemetry'})) {
 process.env[key]=join(root,dir);fs.mkdirSync(process.env[key],{recursive:true});
}
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));
const cache=await import('../../lib/recall/index-cache.js');
const wal=await import('../../lib/recall/index-wal.js');
const {Bm25Index}=await import('../../lib/recall/bm25-index.js');
const {HnswIndex}=await import('../../lib/recall/hnsw-index.js');
const {Queryd,querydPaths,queryOnce}=await import('../../daemon/queryd.js');
const vector=[1,0,0,0,0,0,0,0];
const add=id=>({factId:id,bm25Entry:{memory_id:id,kind:'fact',content:`journalword ${id}`,ts:'2026-11-21T00:00:00Z',entities:[],valence:null,consent_basis:'first_party'},vector});
const dir=mv=>join(root,'indices',mv);
function seed(mv){cache._resetCaches();cache.saveIndices(mv,{bm25:new Bm25Index(),hnsw:new HnswIndex({dims:8,embedding_model_version:mv,maxElements:128})});cache._resetCaches();}
function tail(mv){const c=wal.readAppliedCursor(dir(mv));const rows=[];const t=wal.readWalTail(dir(mv),{afterSeq:c.applied_seq,fromOffset:c.applied_offset},r=>rows.push(r));assert.equal(t.error,null);return rows;}

test('journal append does not deserialize invalid members or schedule a save',async()=>{
 const mv='journal-no-load';fs.mkdirSync(dir(mv),{recursive:true});fs.writeFileSync(join(dir(mv),'bm25.json'),'invalid index');
 cache.journalIndexAdd(mv,add('one'));await sleep(20);
 assert.equal(fs.readFileSync(join(dir(mv),'bm25.json'),'utf8'),'invalid index');
 assert.equal(cache.flushIndicesNow(mv),false);assert.equal(tail(mv).length,1);assert.deepEqual(tail(mv)[0].vector,vector);
});
test('queryd existing WAL absorption serves vector and text before compaction; restart retains both',async()=>{
 const mv='journal-queryd';seed(mv);const daemon=new Queryd({modelVersions:[mv],watchIntervalMs:20});
 await daemon.start();await daemon.ready;
 try {
  cache.journalIndexAdd(mv,add('visible'));
  let answer;
  for(let i=0;i<50;i++){answer=await queryOnce(querydPaths().socketPath,{type:'bm25_search',model_version:mv,query_text:'journalword',k:5});if(answer.results?.length)break;await sleep(20);}
  assert.equal(answer.ok,true);assert.equal(answer.results.length,1);
  assert.equal(cache.loadIndices(mv).hnsw.has('visible'),true);
  assert.equal(wal.readAppliedCursor(dir(mv)).applied_seq,0);
 }finally{await daemon.stop();cache._resetCaches();}
 assert.deepEqual(cache.compactIndexJournal(mv),{progress:true,backlog:false});
 cache._resetCaches();const loaded=cache.loadIndices(mv);assert.equal(loaded.bm25.size(),1);assert.equal(loaded.hnsw.has('visible'),true);
 assert.deepEqual(cache.compactIndexJournal(mv),{progress:false,backlog:false});
});
test('lease contention retains every vector and has no hidden retry; later invocation succeeds',()=>{
 const mv='journal-lease';seed(mv);cache.journalIndexAdd(mv,add('lease'));const lease=wal.acquireFlushLease(dir(mv));assert.ok(lease);
 try{assert.throws(()=>cache.compactIndexJournal(mv),/deferred/);assert.equal(tail(mv).length,1);assert.equal(cache.flushIndicesNow(mv),false);}finally{wal.releaseLease(lease);}
 assert.equal(cache.compactIndexJournal(mv).progress,true);
});
test('failed member save preserves journal and cursor then a new invocation recovers',()=>{
 const mv='journal-fail';seed(mv);cache.journalIndexAdd(mv,add('retry'));const original=HnswIndex.prototype.save;
 HnswIndex.prototype.save=function(){throw new Error('synthetic ENOSPC');};
 try{assert.throws(()=>cache.compactIndexJournal(mv));assert.equal(tail(mv).length,1);assert.equal(wal.readAppliedCursor(dir(mv)).applied_seq,0);}finally{HnswIndex.prototype.save=original;}
 // Member publication is nontransactional until manifest activation. Existing
 // retained-generation recovery is exercised by the normal loader here.
 assert.equal(cache.compactIndexJournal(mv).progress,true);assert.equal(cache.loadIndices(mv).hnsw.has('retry'),true);
});
test('append during member save stays unretired and survives next compaction',()=>{
 const mv='journal-concurrent';seed(mv);cache.journalIndexAdd(mv,add('first'));const original=HnswIndex.prototype.save;let once=false;
 HnswIndex.prototype.save=function(...args){if(!once){once=true;cache.journalIndexAdd(mv,add('second'));}return original.apply(this,args);};
 try{assert.deepEqual(cache.compactIndexJournal(mv),{progress:true,backlog:true});}finally{HnswIndex.prototype.save=original;}
 assert.deepEqual(tail(mv).map(r=>r.fact_id),['second']);assert.equal(cache.compactIndexJournal(mv).backlog,false);
 cache._resetCaches();assert.equal(cache.loadIndices(mv).hnsw.size(),2);
});
test('SIGKILL after manifest publication before cursor rename is replayable without vector loss',()=>{
 const mv='journal-crash';seed(mv);cache.journalIndexAdd(mv,add('crash'));
 const script=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const original=fs.renameSync;fs.renameSync=function(a,b){if(String(b).endsWith('/index-wal.applied.json'))process.kill(process.pid,'SIGKILL');return original(a,b);};syncBuiltinESMExports();const c=await import(${JSON.stringify(new URL('../../lib/recall/index-cache.js',import.meta.url).href)});c.compactIndexJournal(${JSON.stringify(mv)});`;
 const child=spawnSync(process.execPath,['--input-type=module','-e',script],{env:{...process.env,HOME:root,TMPDIR:root},encoding:'utf8',timeout:10000,maxBuffer:65536});
 assert.equal(child.signal,'SIGKILL');assert.equal(tail(mv).length,1);assert.equal(wal.readAppliedCursor(dir(mv)).applied_seq,0);
 // Actual lease owner died. Existing lease policy requires age as well as dead
 // PID; advance only this private lock's timestamp to exercise that boundary.
 const old=new Date(Date.now()-120000);fs.utimesSync(join(dir(mv),wal.WAL_LEASE_FILE),old,old);
 cache._resetCaches();assert.equal(cache.compactIndexJournal(mv).progress,true);assert.equal(cache.loadIndices(mv).hnsw.has('crash'),true);assert.equal(tail(mv).length,0);
});
test('unreplayable vector is never retired as a successful compaction',()=>{
 const mv='journal-bad-vector';seed(mv);cache.journalIndexAdd(mv,{...add('invalid'),vector:[1,0]});
 assert.throws(()=>cache.compactIndexJournal(mv));assert.equal(tail(mv).length,1);assert.equal(wal.readAppliedCursor(dir(mv)).applied_seq,0);
});
test('actual foreground promotion writes durable vector WAL without loading damaged index members',async()=>{
 const {CAPS}=await import('../../lib/validation.js');const mv=CAPS.ACTIVE_EMBED_MODEL_VERSION;
 fs.mkdirSync(dir(mv),{recursive:true});fs.writeFileSync(join(dir(mv),'bm25.json'),'intentionally unreadable member');
 const {promoteSourceRow}=await import('../../lib/tools/distill-promote-fact.js');
 const vector4096=Array.from({length:4096},(_,i)=>i===0?1:0);
 const result=await promoteSourceRow({source:'git-log',event:{source_msg_id:'journal-foreground',ts:'2026-11-21T00:00:00Z',raw_content:{subject:'synthetic foreground journal fixture'},source_policy:{consent_basis:'first_party'}},salience:{decision:'PROMOTE',score:0.8,components:{},weights_hash:'fixture',version:'v1',embedding_4096:vector4096}});
 assert.equal(result.ok,true);const records=tail(mv);assert.equal(records.length,1);assert.equal(records[0].fact_id,result.memory_event_id);assert.deepEqual(records[0].vector,vector4096);
 assert.equal(fs.readFileSync(join(dir(mv),'bm25.json'),'utf8'),'intentionally unreadable member');assert.equal(cache.flushIndicesNow(mv),false);
 const rows=fs.readFileSync(join(root,'ledgers','memory.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.ok(rows.some(row=>row.id===result.memory_event_id));
});

test('compacting absent optional WAL never creates a legacy model directory',()=>{
 const mv='never-created-legacy';
 assert.equal(fs.existsSync(dir(mv)),false);
 assert.deepEqual(cache.compactIndexJournal(mv),{progress:false,backlog:false});
 assert.equal(fs.existsSync(dir(mv)),false);
});
