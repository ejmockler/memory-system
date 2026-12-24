import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'overlay-spill-'));
for(const [key,sub] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',TELEMETRY_BASE_DIR:'telemetry'}))process.env[key]=path.join(root,sub);
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));
const {HnswIndex}=await import('../../lib/recall/hnsw-index.js');
const {Bm25Index}=await import('../../lib/recall/bm25-index.js');
const {loadIndices,saveIndices,scheduleSaveIndices,flushIndicesNow,_resetCaches}=await import('../../lib/recall/index-cache.js');
const {appendWalRecord,readAppliedCursor,WAL_FILE}=await import('../../lib/recall/index-wal.js');
const model='spill-private',dir=path.join(root,'indices',model);
const entry=id=>({memory_id:id,kind:'fact',content:'private synthetic '+id,consent_basis:'first_party'});
function seed(){const bm25=new Bm25Index(),hnsw=new HnswIndex({dims:2,embedding_model_version:model,maxElements:32});bm25.add(entry('base'));hnsw.add('base',[1,0]);saveIndices(model,{bm25,hnsw});_resetCaches();for(let i=0;i<3;i++)appendWalRecord(dir,{fact_id:'r'+i,ts:new Date().toISOString(),bm25_entry:entry('r'+i),vector:[0,1]});}
const originalAdd=HnswIndex.prototype.addRecovered,originalInsert=HnswIndex.prototype._nativeInsert;
HnswIndex.prototype.addRecovered=function(...args){this._deltaMaxRows=2;return originalAdd.apply(this,args)};
test('infrastructure spill failure cannot retire a valid WAL row',()=>{
 seed();let failures=2;
 HnswIndex.prototype._nativeInsert=function(...args){if(failures-->0)throw Object.assign(new Error('injected spill failure'),{code:'ENOMEM'});return originalInsert.apply(this,args)};
 let indices;
 try {indices=loadIndices(model);} catch(e){assert.equal(e.code,'ENOMEM');assert.equal(readAppliedCursor(dir).applied_seq,0);failures=0;indices=loadIndices(model);}
 scheduleSaveIndices(model,indices,{factId:'base',bm25Entry:entry('base'),vector:[1,0]});
 try{flushIndicesNow(model);}catch(e){assert.equal(e.code,'ENOMEM');failures=0;flushIndicesNow(model);}
 HnswIndex.prototype._nativeInsert=originalInsert;
 _resetCaches();const reopened=loadIndices(model);
 console.log(JSON.stringify({reopenedDense:reopened.hnsw.size(),reopenedLexical:reopened.bm25._docLen.size,applied:readAppliedCursor(dir).applied_seq}));
 assert.equal(reopened.hnsw.size(),4,'all durable valid rows survive flush/reopen');
 assert.equal(reopened.hnsw.has('r2'),true);
});
test('flush-time spill failure preserves cursor and journal; retry publishes all rows',()=>{
 _resetCaches();const indices=loadIndices(model);
 indices.hnsw._deltaMaxRows=1;
 indices.hnsw.addRecovered('pending-a',[0,1]);
 scheduleSaveIndices(model,indices,{factId:'pending-a',bm25Entry:entry('pending-a'),vector:[0,1]});
 appendWalRecord(dir,{fact_id:'pending-b',ts:new Date().toISOString(),bm25_entry:entry('pending-b'),vector:[1,0]});
 const cursor=readAppliedCursor(dir),wal=fs.readFileSync(path.join(dir,WAL_FILE));
 HnswIndex.prototype._nativeInsert=function(){throw Object.assign(new Error('spill unavailable'),{code:'ENOMEM'})};
 assert.equal(flushIndicesNow(model),false);
 assert.deepEqual(readAppliedCursor(dir),cursor);
 assert.deepEqual(fs.readFileSync(path.join(dir,WAL_FILE)),wal);
 assert.equal(fs.existsSync(path.join(dir,'index-wal.corrupt-strike.json')),false);
 HnswIndex.prototype._nativeInsert=originalInsert;
 assert.equal(flushIndicesNow(model),true);
 _resetCaches();const reopened=loadIndices(model);
 assert.equal(reopened.hnsw.has('pending-a'),true);
 assert.equal(reopened.hnsw.has('pending-b'),true);
});
test('malformed historical vector preserves lexical replay and healthy neighboring vectors',()=>{
 appendWalRecord(dir,{fact_id:'bad-dims',ts:new Date().toISOString(),bm25_entry:entry('bad-dims'),vector:[1,0,0]});
 _resetCaches();const result=loadIndices(model);
 assert.equal(result.hnsw.has('bad-dims'),false);
 assert.equal(result.bm25._docLen.has('bad-dims'),true);
 assert.equal(result.hnsw.has('pending-b'),true);
});

test('assembled WAL load supports legacy has/add indices and propagates their mutation failures',()=>{
 const validate=HnswIndex.prototype.validateRecoveredVector;
 const recovered=HnswIndex.prototype.addRecovered;
 const add=HnswIndex.prototype.add;
 appendWalRecord(dir,{fact_id:'legacy-compatible',ts:new Date().toISOString(),bm25_entry:entry('legacy-compatible'),vector:[1,0]});
 // Isolate this compatibility path from the earlier malformed-input case.
 // Retain lexical evidence and remove its malformed WAL only through normal flush.
 const current=loadIndices(model);
 scheduleSaveIndices(model,current,{factId:'base',bm25Entry:entry('base'),vector:[1,0]});
 assert.equal(flushIndicesNow(model),true);
 appendWalRecord(dir,{fact_id:'legacy-fresh',ts:new Date().toISOString(),bm25_entry:entry('legacy-fresh'),vector:[0,1]});
 const cursor=readAppliedCursor(dir), bytes=fs.readFileSync(path.join(dir,WAL_FILE));
 try {
   HnswIndex.prototype.validateRecoveredVector=undefined;
   HnswIndex.prototype.addRecovered=undefined;
   HnswIndex.prototype.add=function(){throw Object.assign(new Error('native allocation unavailable'),{code:'ENOMEM'})};
   _resetCaches();assert.throws(()=>loadIndices(model),e=>e.code==='ENOMEM');
   assert.deepEqual(readAppliedCursor(dir),cursor);
   assert.deepEqual(fs.readFileSync(path.join(dir,WAL_FILE)),bytes);
   HnswIndex.prototype.add=add;
   _resetCaches();const loaded=loadIndices(model);
   assert.equal(loaded.hnsw.has('legacy-fresh'),true);
   assert.equal(loaded.bm25._docLen.has('legacy-fresh'),true);
 } finally {
   HnswIndex.prototype.validateRecoveredVector=validate;
   HnswIndex.prototype.addRecovered=recovered;
   HnswIndex.prototype.add=add;
   _resetCaches();
 }
});
