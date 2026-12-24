import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
const root=mkdtempSync(join(tmpdir(),'publication-'));
process.env.MEMORY_ROOT=root;process.env.LEDGERS_BASE_DIR=join(root,'ledgers');
const {publishRepair,authorizeRepair}=await import('../../lib/recall/reembed-publication.js');
const model='qwen3-embedding-8b-fp16';
const v=Array(4096).fill(0);v[0]=1;
const fact={id:'mem_fixture',kind:'fact',content:'violet synthetic recovery',source_refs:[{source:'telegram',source_msg_id:'synthetic',consent_basis:'first_party'}]};
const {encodeVectorStoreHeader,encodeVectorRecords,appendVectorRows,openVectorStore,forEachVectorId}=await import('../../lib/recall/vector-store.js');
const packed=rows=>Buffer.concat([encodeVectorStoreHeader(),encodeVectorRecords(rows)]);
function putVectors(rows){mkdirSync(join(root,'indices',model),{recursive:true});writeFileSync(join(root,'indices',model,'vectors.f32'),packed(rows));}
function put(path,rows){mkdirSync(join(root,path,'..'),{recursive:true});writeFileSync(join(root,path),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');}
function reset(){rmSync(root,{recursive:true,force:true});mkdirSync(root);put('ledgers/memory.jsonl',[fact]);put('storage/sources/telegram.jsonl',[{source_msg_id:'synthetic',source_policy:{consent_basis:'first_party'},raw_content:{is_self:false,ttl_seconds:0}}]);}
const ids=['mem_fixture'];
test('lexical repair uses canonical projection and repeats without changing facts',async()=>{reset();let records=[];const before=readFileSync(join(root,'ledgers/memory.jsonl'));for(let i=0;i<2;i++)await publishRepair(ids,{root,modelVersion:model,lexicalOnly:true,append:(_,r)=>records.push(r)});assert.equal(records.length,2);assert.deepEqual(records[0],records[1]);assert.equal(records[0].vector,null);assert.equal(records[0].bm25Entry.memory_id,ids[0]);assert.deepEqual(readFileSync(join(root,'ledgers/memory.jsonl')),before);});
test('sidecar dense publishes normalized vector; missing coverage never appends',async()=>{reset();putVectors([{id:ids[0],v}]);let records=[];await publishRepair(ids,{root,modelVersion:model,append:(_,r)=>records.push(r)});assert.equal(records[0].vector[0],1);putVectors([{id:'mem_other',v}]);await assert.rejects(publishRepair(ids,{root,modelVersion:model,append:()=>assert.fail()}),/coverage/);});
test('policy and source refusals never publish',async()=>{for(const policy of [{kind:'policy',policy_kind:'excise',id:'p',targets:ids},{kind:'policy',policy_kind:'connector_revoke',id:'p',target_source:'telegram'}]){reset();put('ledgers/memory.jsonl',[fact,policy]);assert.equal((await publishRepair(ids,{root,modelVersion:model,lexicalOnly:true,append:()=>assert.fail()})).excluded.length,1);}reset();put('storage/sources/telegram.jsonl',[{source_msg_id:'synthetic',source_policy:{consent_basis:'first_party'},raw_content:{ttl_seconds:60}}]);assert.equal((await authorizeRepair(ids,{root,modelVersion:model})).excluded[0].reason,'telegram-ttl');});
test('partial authority and changed policy fail closed',async()=>{reset();writeFileSync(join(root,'ledgers/memory.jsonl'),'{}');await assert.rejects(authorizeRepair(ids,{root,modelVersion:model}),/partial/);reset();const a=await authorizeRepair(ids,{root,modelVersion:model});put('policy/predicates.jsonl',[{predicate_id:'p',active:false}]);assert.throws(a.assertCurrent,/appeared/);});
test('retroactive drop and malformed active predicate refuse',async()=>{reset();put('storage/salience-sidecars/retroactive-drop-test.jsonl',[{target_memory_id:ids[0]}]);assert.equal((await authorizeRepair(ids,{root,modelVersion:model})).excluded[0].reason,'retroactively-dropped');reset();put('policy/predicates.jsonl',[{predicate_id:'p',active:true}]);await assert.rejects(authorizeRepair(ids,{root,modelVersion:model}),/incomplete/);});
test('real lexical CLI durably writes WAL without ledger changes',()=>{reset();const selection=join(root,'ids');writeFileSync(selection,ids.join('\n'));const before=readFileSync(join(root,'ledgers/memory.jsonl'));const child=spawnSync(process.execPath,[fileURLToPath(new URL('../../scripts/repair-index-publication.mjs',import.meta.url)),'--ids-file',selection,'--lexical-only'],{env:{...process.env,MEMORY_ROOT:root},encoding:'utf8'});assert.equal(child.status,0,child.stderr);assert.equal(JSON.parse(child.stdout).published,1);assert.deepEqual(readFileSync(join(root,'ledgers/memory.jsonl')),before);assert.ok(existsSync(join(root,'indices',model,'index-wal.jsonl')));});
test('mixed denied and allowed batch publishes allowed facts with explicit exclusion',async()=>{reset();const other={...fact,id:'mem_allowed'};put('ledgers/memory.jsonl',[fact,other,{id:'policy',kind:'policy',policy_kind:'excise',targets:ids}]);const writes=[];const result=await publishRepair([...ids,other.id],{root,modelVersion:model,lexicalOnly:true,append:(_,r)=>writes.push(r)});assert.equal(writes.length,1);assert.equal(writes[0].factId,other.id);assert.deepEqual(result.excluded,[{id:ids[0],reason:'excised-or-revoked'}]);});
test('real reembed CLI publishes existing sidecar and writes complete receipt without network',()=>{reset();putVectors([{id:ids[0],v}]);const selection=join(root,'ids'),receipt=join(root,'receipt');writeFileSync(selection,ids.join('\n'));const child=spawnSync(process.execPath,[fileURLToPath(new URL('../../scripts/reembed-local-4096.mjs',import.meta.url)),'--ids-file',selection,'--publish-repair','--publication-receipt',receipt],{env:{...process.env,MEMORY_ROOT:root,LOCAL_EMBED_URL:'http://127.0.0.1:1'},encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(readFileSync(receipt)).publishedIds,ids);assert.ok(existsSync(join(root,'indices',model,'index-wal.jsonl')));});
test('chunk coverage is complete and vector-only publication never duplicates lexical rows',async()=>{reset();const giant={...fact,content:'synthetic giant '.repeat(30000)};put('ledgers/memory.jsonl',[giant]);const {planEmbedItems}=await import('../../scripts/reembed-local-4096.mjs');const items=planEmbedItems({contents:new Map([[fact.id,{content:giant.content}]]),want:new Set(ids),done:new Set()}).items;assert.ok(items.length>1);putVectors(items.slice(1).map(x=>({id:x.id,v})));await assert.rejects(publishRepair(ids,{root,modelVersion:model,append:()=>assert.fail()}),/coverage/);putVectors([{id:fact.id,v},...items.map(x=>({id:x.id,v}))]);const lexical=[],dense=[];await publishRepair(ids,{root,modelVersion:model,append:(_,r)=>lexical.push(r),appendVector:(_,r)=>dense.push(r)});assert.equal(lexical.length,1);assert.equal(lexical[0].vector,null);assert.equal(dense.length,items.length);});
test('actual WAL replay serves both lexical and dense and remains idempotent',async()=>{reset();putVectors([{id:ids[0],v}]);await publishRepair(ids,{root,modelVersion:model});await publishRepair(ids,{root,modelVersion:model});const {loadIndices}=await import('../../lib/recall/index-cache.js');const index=loadIndices(model);assert.ok(index.bm25._docLen.has(ids[0]));assert.ok(index.hnsw.has(ids[0]));assert.equal(index.bm25._docLen.size,1);});
test('vector-only chunk WAL survives replay without a synthetic lexical document',async()=>{reset();const {journalIndexVector,journalIndexAdd,loadIndices,_resetCaches}=await import('../../lib/recall/index-cache.js');_resetCaches();const mv=model;journalIndexAdd(mv,{factId:fact.id,bm25Entry:{memory_id:fact.id,kind:'fact',content:fact.content},vector:null});journalIndexVector(mv,{vectorId:fact.id+'#0',vector:v});const index=loadIndices(mv);assert.ok(index.hnsw.has(fact.id+'#0'));assert.equal(index.bm25._docLen.size,1);assert.equal(index.bm25._docLen.has(fact.id+'#0'),false);});
test('all-source expiry and final-time expiry are enforced; malformed TTL is uncertainty',async()=>{reset();put('ledgers/memory.jsonl',[{...fact,source_refs:[{source:'git',consent_basis:'first_party'}],expires_at:'2020-01-01T00:00:00Z'}]);assert.equal((await authorizeRepair(ids,{root,modelVersion:model})).excluded[0].reason,'retention-expired');reset();put('ledgers/memory.jsonl',[{...fact,expires_at:new Date(Date.now()+100000).toISOString()}]);const authority=await authorizeRepair(ids,{root,modelVersion:model});const original=Date.now;Date.now=()=>original()+200000;try{assert.throws(authority.assertCurrent,/retention changed/);}finally{Date.now=original;}reset();put('storage/sources/telegram.jsonl',[{source_msg_id:'synthetic',source_policy:{consent_basis:'first_party'},raw_content:{ttl_seconds:'60'}}]);await assert.rejects(authorizeRepair(ids,{root,modelVersion:model}),/TTL authority invalid/);});
test('selected local repair journals its computed vector and retains rebuild input', async () => {
  reset();
  const writes = [];
  const result = await publishRepair(ids, {
    root, modelVersion: model, append: (_, record) => writes.push(record),
    embedSelected: async (text, version) => {
      assert.equal(text, fact.content);
      assert.equal(version, model);
      return v;
    },
  });
  assert.equal(result.published, 1);
  assert.deepEqual(writes[0].vector, v);
  const sidecar = readFileSync(join(root, 'indices', model, 'vectors.f32'));
  assert.deepEqual(sidecar, packed([{id: fact.id, v}]));
});

test('selected local repair rechecks revocation before durable output', async () => {
  reset();
  await assert.rejects(publishRepair(ids, {
    root, modelVersion: model, append: () => assert.fail('unexpected publication'),
    embedSelected: async () => {
      put('ledgers/memory.jsonl', [fact, {kind: 'policy', policy_kind: 'excise', targets: ids}]);
      return v;
    },
  }), /authority changed/);
  assert.equal(existsSync(join(root, 'indices', model, 'vectors.f32')), false);
});

test('selected local repair preserves a partial sidecar tail', async () => {
  reset();
  const dir = join(root, 'indices', model);
  mkdirSync(dir, {recursive: true});
  const partial = join(dir, 'vectors.f32');
  const torn = Buffer.concat([packed([{id: 'mem_unrelated', v}]), Buffer.from('torn')]);
  writeFileSync(partial, torn);
  await assert.rejects(publishRepair(ids, {
    root, modelVersion: model, embedSelected: async () => v, append: () => assert.fail(),
  }), /partial tail/);
  assert.deepEqual(readFileSync(partial), torn);
});
test.after(()=>rmSync(root,{recursive:true,force:true}));

test('fresh replay reuses retained exact vector and appends no duplicate sidecar IDs', async()=>{
  reset();const writes=[];let calls=0;
  const embedSelected=async()=>{calls++;return v;};
  await publishRepair(ids,{root,modelVersion:model,embedSelected,append:(_,r)=>writes.push(r)});
  const path=join(root,'indices',model,'vectors.f32'),before=readFileSync(path);
  await publishRepair(ids,{root,modelVersion:model,embedSelected:()=>assert.fail('retained vector must be reused'),append:(_,r)=>writes.push(r)});
  assert.equal(calls,1);assert.deepEqual(readFileSync(path),before);assert.deepEqual(writes[0],writes[1]);
});
test('fresh repair refuses conflicting historical sidecar values without publication',async()=>{
  reset();const other=[...v];other[0]=0;other[1]=1;
  putVectors([{id:ids[0],v},{id:ids[0],v:other}]);
  const path=join(root,'indices',model,'vectors.f32'),before=readFileSync(path);
  await assert.rejects(publishRepair(ids,{root,modelVersion:model,embedSelected:()=>assert.fail(),append:()=>assert.fail()}),/conflicting/);
  assert.deepEqual(readFileSync(path),before);
});
test('fresh repair refuses sidecar mutation during asynchronous embedding',async()=>{
  reset();let calls=0;
  await assert.rejects(publishRepair(ids,{root,modelVersion:model,embedSelected:async()=>{
    calls++;putVectors([{id:ids[0],v}]);return v;
  },append:()=>assert.fail()}),/authority appeared/);
  assert.equal(calls,1);
});
test('selected HTTP embedding requires response model authority and document phase',async()=>{
  const {createServer}=await import('node:http');let responseModel='wrong-model';const requests=[];
  const server=createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{
    requests.push(JSON.parse(body));res.setHeader('content-type','application/json');res.end(JSON.stringify({embeddings:[v],model_version:responseModel}));
  });});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const prior=process.env.LOCAL_EMBED_URL;
  try{
    process.env.LOCAL_EMBED_URL=`http://127.0.0.1:${server.address().port}`;
    const {embedSelectedRepairText}=await import('../../scripts/reembed-local-4096.mjs?authority-test');
    await assert.rejects(embedSelectedRepairText('synthetic',model),/model authority mismatch/);
    responseModel=undefined;await assert.rejects(embedSelectedRepairText('synthetic',model),/model authority mismatch/);
    responseModel=model;assert.deepEqual(await embedSelectedRepairText('synthetic',model),v);
    assert.equal(requests.length,3);for(const request of requests){assert.equal(request.is_query,false);assert.equal(request.dim,4096);}
  }finally{if(prior===undefined)delete process.env.LOCAL_EMBED_URL;else process.env.LOCAL_EMBED_URL=prior;await new Promise(r=>server.close(r));}
});
test('interrupted WAL publication reuses durable sidecar on explicit retry',async()=>{
  reset();let calls=0;
  await assert.rejects(publishRepair(ids,{root,modelVersion:model,embedSelected:async()=>{calls++;return v;},append:()=>{throw Error('injected WAL interruption');}}),/WAL interruption/);
  const path=join(root,'indices',model,'vectors.f32'),before=readFileSync(path),writes=[];
  await publishRepair(ids,{root,modelVersion:model,embedSelected:()=>assert.fail('must reuse committed sidecar'),append:(_,r)=>writes.push(r)});
  assert.equal(calls,1);assert.deepEqual(readFileSync(path),before);assert.deepEqual(writes[0].vector,v);
});
test('competing append to an existing sidecar during embedding refuses publication',async()=>{
  reset();putVectors([{id:'mem_unrelated',v}]);
  let writes=0;
  await assert.rejects(publishRepair(ids,{root,modelVersion:model,embedSelected:async()=>{
    appendVectorRows(join(root,'indices',model,'vectors.f32'),[{id:'mem_competing',v}]);return v;
  },append:()=>writes++}),/authority changed/);
  assert.equal(writes,0);
  const store=openVectorStore(join(root,'indices',model,'vectors.f32')),stored=[];
  try{forEachVectorId(store,{},id=>{stored.push(id);});}finally{store.close();}
  assert.deepEqual(stored,['mem_unrelated','mem_competing']);
});

test('fresh selected membership reads never authorize revoked source content',async()=>{
  reset();
  put('ledgers/memory.jsonl',[fact,{kind:'policy',policy_kind:'excise',id:'exc',targets:ids}]);
  putVectors([{id:ids[0],v}]);
  const result=await publishRepair(ids,{root,modelVersion:model,embedSelected:()=>assert.fail(),append:()=>assert.fail()});
  assert.equal(result.published,0);
  assert.equal(result.excluded.length,1);
});

test('explicit fresh CLI preserves existing drain ownership and refuses early',()=>{
  reset();
  const lock=join(root,'policy','reembed-drain.lock'),selected=join(root,'selected');
  mkdirSync(join(root,'policy'),{recursive:true});writeFileSync(lock,'owner');writeFileSync(selected,ids.join('\n'));
  const proc=spawnSync(process.execPath,[fileURLToPath(new URL('../../scripts/repair-index-publication.mjs',import.meta.url)),'--ids-file',selected,'--embed-local'],{env:{...process.env,MEMORY_ROOT:root},encoding:'utf8'});
  assert.equal(proc.status,1);assert.match(proc.stderr,/repair writer already active/);
  assert.equal(readFileSync(lock,'utf8'),'owner');
});

test('selected publication refuses a legacy index target before touching its tree',async()=>{
  reset();const legacy='gemini-embedding-001';
  await assert.rejects(publishRepair(ids,{root,modelVersion:legacy,lexicalOnly:true}),/invalid repair model/);
  assert.equal(existsSync(join(root,'indices',legacy)),false);
});


test('repair accepts supported historical DM and explicit consent on both source and fact', async () => {
  for (const basis of ['second_party_dm', 'third_party_explicit']) {
    reset();
    const row = {...fact, source_refs: [{...fact.source_refs[0], consent_basis: basis}]};
    put('ledgers/memory.jsonl', [row]);
    put('storage/sources/telegram.jsonl', [{
      source_msg_id: 'synthetic', source_policy: {consent_basis: basis},
      raw_content: {is_self: false, ttl_seconds: 0},
    }]);
    assert.equal((await authorizeRepair(ids, {root, modelVersion: model})).entries.size, 1);
    put('storage/sources/telegram.jsonl', [{
      source_msg_id: 'synthetic', source_policy: {consent_basis: 'future_unknown'},
      raw_content: {is_self: false, ttl_seconds: 0},
    }]);
    await assert.rejects(() => authorizeRepair(ids, {root, modelVersion: model}), /authority missing/);
  }
});
