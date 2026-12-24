import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,appendFileSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {runResidentRepair,embedResident} from '../../lib/recall/resident-repair-worker.mjs';
import {runDrain} from '../../../daemons/reembed-drain.mjs';
import {encodeVectorStoreHeader,encodeVectorRecords,decodeVectorId,decodeVector,VECTOR_HEADER_BYTES,VECTOR_ID_BYTES,VECTOR_RECORD_BYTES} from '../../lib/recall/vector-store.js';
const packed=rows=>Buffer.concat([encodeVectorStoreHeader(),encodeVectorRecords(rows)]);
const model='qwen3-embedding-8b-fp16';
const vector=()=>Array.from({length:4096},(_,i)=>i===0?1:0);
const fact=id=>({id,kind:'fact',content:'private test text',source_refs:[{source:'codex-cli',consent_basis:'first_party'}]});
function fixture(t,rows){
 const root=mkdtempSync(join(tmpdir(),'resident-private-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const dir of ['ledgers','policy','storage/sources','daemons/logs'])mkdirSync(join(root,dir),{recursive:true});
 writeFileSync(join(root,'ledgers/memory.jsonl'),rows.map(r=>JSON.stringify(r)+'\n').join(''));
 writeFileSync(join(root,'policy/re-embed-sweep.jsonl'),rows.filter(r=>r.kind==='fact').map(r=>JSON.stringify({fact_id:r.id})+'\n').join(''));
 const previous=process.env.MEMORY_ROOT;process.env.MEMORY_ROOT=root;t.after(()=>{if(previous===undefined)delete process.env.MEMORY_ROOT;else process.env.MEMORY_ROOT=previous;});
 let cursor=0;const published=[];
 return {root,published,options:{root,modelVersion:model,pageBytes:65536,readCursor:()=>cursor,commitCursor:n=>{cursor=n;},embed:async texts=>texts.map(vector),append:(_m,row)=>published.push(row.factId),appendVector:()=>{}},cursor:()=>cursor};
}
async function drain(f,options={}){for(let i=0;i<100;i++){const result=await runResidentRepair({...f.options,...options});if(!result.hasMore)return result;}throw Error('no finite completion');}
test('normal daemon entry processes >16 rows via bounded continuation without explicit CLI',async t=>{
 const f=fixture(t,Array.from({length:35},(_,i)=>fact('mem_'+i)));
 let result;
 for(let i=0;i<20;i++){
 result=await runDrain({residentPublication:true,memoryRoot:f.root,modelVersion:model,lockPath:join(f.root,'policy/lock'),cursorPath:join(f.root,'policy/cursor'),logPath:join(f.root,'daemons/logs/log'),pageBytes:65536,residentTestDependencies:{embed:f.options.embed,append:f.options.append,appendVector:()=>{}}});
 if(!result.hasMore)break;
 }
 assert.equal(result.exitCode,0);assert.equal(new Set(f.published).size,35);
 assert.equal(JSON.parse(readFileSync(join(f.root,'policy/cursor'))).offset,readFileSync(join(f.root,'policy/re-embed-sweep.jsonl')).length);
});
test('global revocation excludes while unsupported derivation defers without stranding allowed',async t=>{
 const denied={...fact('mem_denied'),source_refs:[{source:'revoked',consent_basis:'first_party'}]},derived={...fact('mem_derived'),derived_from:['mem_parent']};
 const f=fixture(t,[denied,derived,fact('mem_ok'),{kind:'policy',id:'p1',policy_kind:'connector_revoke',target_source:'revoked'}]);
 const result=await drain(f);assert.equal(result.excluded,1);assert.equal(result.unresolved,1);assert.deepEqual(f.published,['mem_ok']);assert.ok(f.cursor()>0);
 const idle=await runResidentRepair(f.options);assert.equal(idle.reason,'idle');assert.equal(idle.hasMore,false);
});
test('retained vector uses bounded indexed membership, no embedding call',async t=>{
 const f=fixture(t,[fact('mem_a')]);mkdirSync(join(f.root,'indices',model),{recursive:true});
 writeFileSync(join(f.root,'indices',model,'vectors.f32'),packed([{id:'mem_a',v:vector()}]));
 await drain(f,{embed:()=>{throw Error('must reuse');}});assert.deepEqual(f.published,['mem_a']);
});
test('authority arriving during embedding leaves cursor pinned and excludes on continuation',async t=>{
 const f=fixture(t,[fact('mem_a')]);let once=true;
 await assert.rejects(drain(f,{embed:async texts=>{if(once){once=false;appendFileSync(join(f.root,'ledgers/memory.jsonl'),JSON.stringify({kind:'policy',policy_kind:'excise',targets:['mem_a']})+'\n');}return texts.map(vector);}}),/authority changed/);
 assert.equal(f.cursor(),0);assert.equal(f.published.length,0);const result=await drain(f);assert.equal(result.excluded,1);assert.equal(f.published.length,0);
});
test('publication failure and death boundary before disposition do not advance cursor',async t=>{
 const f=fixture(t,[fact('mem_a')]);await assert.rejects(drain(f,{afterPublication:()=>{throw Error('crash');}}),/crash/);assert.equal(f.cursor(),0);
 await drain(f);assert.ok(f.cursor()>0);assert.deepEqual(new Set(f.published),new Set(['mem_a']));
});
test('HTTP response wrong model is rejected before vector acceptance',async t=>{
 const server=createServer((req,res)=>{req.resume();req.on('end',()=>{res.end(JSON.stringify({model_version:'wrong',embeddings:[vector()]}));});});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
 await assert.rejects(embedResident(['text'],{modelVersion:model,url:`http://127.0.0.1:${server.address().port}`}),/model differs/);
});
test('Telegram unknown defers, later source authority wake makes it eligible',async t=>{
 const row={...fact('mem_tg'),source_refs:[{source:'telegram',source_msg_id:'fixture-msg',consent_basis:'first_party'}]},f=fixture(t,[row]);
 const first=await drain(f);assert.equal(first.unresolved,1);assert.equal(f.published.length,0);
 writeFileSync(join(f.root,'storage/sources/telegram.jsonl'),JSON.stringify({source_msg_id:'fixture-msg',raw_content:{},source_policy:{consent_basis:'first_party'}})+'\n');
 await drain(f);assert.deepEqual(f.published,['mem_tg']);
});
test('expiry crossing during embedding prevents every source publication',async t=>{
 const f=fixture(t,[{...fact('mem_exp'),expires_at:new Date(Date.now()+100).toISOString()}]);
 await assert.rejects(drain(f,{embed:async texts=>{await new Promise(r=>setTimeout(r,125));return texts.map(vector);}}),/retention changed/);
 assert.equal(f.cursor(),0);assert.equal(f.published.length,0);
 const retry=await drain(f);assert.equal(retry.excluded,1);
});
test('incomplete authority tail settles without continuation until completed',async t=>{
 const f=fixture(t,[fact('mem_a')]);appendFileSync(join(f.root,'ledgers/memory.jsonl'),'{"kind":"policy"');
 const first=await drain(f);assert.equal(first.reason,'authority-partial');assert.equal(first.hasMore,false);assert.equal(f.cursor(),0);
 appendFileSync(join(f.root,'ledgers/memory.jsonl'),'}\n');await drain(f);assert.deepEqual(f.published,['mem_a']);
});
test('legacy acknowledged prefix catches up separately without rewinding primary cursor',async t=>{
 const f=fixture(t,Array.from({length:11},(_,i)=>fact('mem_old'+i))),end=readFileSync(join(f.root,'policy/re-embed-sweep.jsonl')).length;let cursor=end;
 const result=await drain(f,{readCursor:()=>cursor,commitCursor:n=>{assert.ok(n>=end);cursor=n;}});
 assert.equal(result.historicalRemainingBytes,0);assert.equal(cursor,end);assert.equal(new Set(f.published).size,11);
});
test('rebuild sidecar retains newly computed exact vectors and restart reuses them',async t=>{
 const f=fixture(t,[fact('mem_rebuild')]);await assert.rejects(drain(f,{afterPublication:()=>{throw Error('restart');}}),/restart/);
 const stored=readFileSync(join(f.root,'indices',model,'vectors.f32'));
 assert.equal(stored.length,VECTOR_HEADER_BYTES+VECTOR_RECORD_BYTES);assert.equal(decodeVectorId(stored,VECTOR_HEADER_BYTES),'mem_rebuild');assert.deepEqual(Array.from(decodeVector(stored,VECTOR_HEADER_BYTES)),vector());
 const {HnswIndex}=await import('../../lib/recall/hnsw-index.js');
 const rebuilt=new HnswIndex({dims:4096,embedding_model_version:model});
 rebuilt.add(decodeVectorId(stored,VECTOR_HEADER_BYTES),Array.from(decodeVector(stored,VECTOR_HEADER_BYTES)));
 assert.equal(rebuilt.size(),1);assert.equal(rebuilt.has('mem_rebuild'),true);
 assert.equal(rebuilt.search(vector(),1)[0].memory_id,'mem_rebuild');
 await drain(f,{embed:()=>{throw Error('rebuild input must be reused');}});assert.ok(f.cursor()>0);
});
test('supported bilateral and explicit consent repair without relaxing unknown',async t=>{
 const rows=['second_party_dm','third_party_explicit','future_unknown'].map((consent_basis,i)=>({...fact('mem_c'+i),source_refs:[{source:'imessage',consent_basis}]})),f=fixture(t,rows);
 const result=await drain(f);assert.equal(result.unresolved,1);assert.deepEqual(f.published,['mem_c0','mem_c1']);
});
test('unrelated fact append does not retry unresolved population',async t=>{
 const f=fixture(t,[{...fact('mem_unknown'),derived_from:['mem_parent']}]);await drain(f);
 appendFileSync(join(f.root,'ledgers/memory.jsonl'),JSON.stringify(fact('mem_other'))+'\n');
 const result=await drain(f);assert.equal(result.reason,'idle');assert.equal(result.hasMore,false);
});

test('resident rejects inactive model before projection or publication',async t=>{const f=fixture(t,[fact('mem_a')]);await assert.rejects(runResidentRepair({...f.options,modelVersion:'another-model'}),/active model/);assert.equal(f.cursor(),0);});

test('bootstrap turn commits multiple bounded pages and yields before repair',async t=>{const f=fixture(t,Array.from({length:2000},(_,i)=>({...fact('mem_boot'+i),content:'x'.repeat(1000)})));const result=await runResidentRepair(f.options);assert.equal(result.reason,'authority-catchup');assert.ok(result.pages>1&&result.pages<=8);assert.ok(result.projectionBytes<=8*65536);assert.equal(f.cursor(),0);assert.equal(f.published.length,0);});
test('environment override cannot authorize retired-model reads, observers or writes',async t=>{
 const f=fixture(t,[fact('mem_a')]),old=process.env.ACTIVE_EMBED_MODEL_VERSION,retired='gemini-embedding-001';
 process.env.ACTIVE_EMBED_MODEL_VERSION=retired;t.after(()=>{if(old===undefined)delete process.env.ACTIVE_EMBED_MODEL_VERSION;else process.env.ACTIVE_EMBED_MODEL_VERSION=old;});
 const {ResidentRepairAuthority}=await import('../../lib/recall/resident-repair-authority.mjs');
 const {watchResidentRepairAuthority}=await import('../../../daemons/resident-repair-wake.js');
 const {startReembedWatcher}=await import('../../../daemons/reembed-drain.mjs');
 const {prepareQueueRecovery}=await import('../../lib/recall/resident-queue-recovery.mjs');
 let watched=0;
 assert.throws(()=>new ResidentRepairAuthority({root:f.root,modelVersion:retired}),/active model/);
 assert.throws(()=>watchResidentRepairAuthority({root:f.root,modelVersion:retired,watch:()=>{watched++;}}),/active model/);
 await assert.rejects(startReembedWatcher({memoryRoot:f.root,watcher:{watch:()=>{watched++;}}}),/active model/);
 await assert.rejects(runDrain({residentPublication:true,memoryRoot:f.root}),/active model/);
 await assert.rejects(runResidentRepair({...f.options,modelVersion:retired}),/active model/);
 await assert.rejects(embedResident(['fixture'],{modelVersion:retired}),/active model/);
 assert.throws(()=>prepareQueueRecovery({root:f.root,oldQueue:'absent',modelVersion:retired}),/inactive recovery model/);
 assert.equal(watched,0);assert.equal(f.cursor(),0);assert.equal(f.published.length,0);
});

test('history borrows unused slots within sixteen IDs while foreground stays first',async t=>{
 const rows=Array.from({length:40},(_,i)=>fact('mem_slots'+i)),f=fixture(t,rows);
 const lines=readFileSync(join(f.root,'policy/re-embed-sweep.jsonl'),'utf8').split(/(?<=\n)/);
 let cursor=Buffer.byteLength(lines.slice(0,32).join('')),calls=0,maxTexts=0;
 const options={...f.options,readCursor:()=>cursor,commitCursor:n=>{assert.ok(n>=cursor);cursor=n;},embed:async texts=>{calls++;maxTexts=Math.max(maxTexts,texts.length);return texts.map(vector);}};
 let result;for(let i=0;i<20;i++){result=await runResidentRepair(options);if(result.reason==='published')break;}
 assert.equal(result.drained,16);assert.deepEqual(f.published.slice(0,8),rows.slice(32).map(x=>x.id));assert.equal(maxTexts,4);
 const second=await runResidentRepair(options);assert.equal(second.drained,16);
 await drain(f,options);assert.equal(new Set(f.published).size,40);
 const prior=calls;const idle=await runResidentRepair(options);assert.equal(idle.hasMore,false);assert.equal(calls,prior);
});

test('due large retries precede new history across bounded chunk-limited turns',async t=>{
 const {chunksFor}=await import('../../scripts/reembed-local-4096.mjs');
 const content='x'.repeat(230400),chunks=chunksFor('mem_probe',content).length;
 assert.ok(chunks>32&&chunks<=64,`fixture must admit exactly one job: ${chunks}`);
 const rows=Array.from({length:24},(_,i)=>({...fact('mem_large'+String(i).padStart(2,'0')),content})),f=fixture(t,rows);
 const end=readFileSync(join(f.root,'policy/re-embed-sweep.jsonl')).length;let cursor=end,turnChunks=0;
 const options={...f.options,readCursor:()=>cursor,commitCursor:n=>{assert.equal(n,end);cursor=n;},embed:async texts=>{assert.ok(texts.length<=4);turnChunks+=texts.length;return texts.map(vector);}};
 const turns=[];
 for(let i=0;i<120;i++){
 turnChunks=0;const count=f.published.length,r=await runResidentRepair(options);assert.ok(turnChunks<=64);
 if(r.reason==='published'){turns.push(f.published.slice(count));assert.equal(r.drained,1);}
 if(!r.hasMore)break;
 }
 assert.equal(turns.length,24);assert.deepEqual(turns[0],['mem_large00']);
 // These retry IDs were deferred by the first historical batch; freshly
 // encountered history16+ must not consume the next turn's chunk admission.
 assert.deepEqual(turns[1],['mem_large01']);assert.deepEqual(turns[2],['mem_large02']);
 assert.equal(new Set(f.published).size,24);
 // Newly written vector bytes require bounded authority catchup before idle.
 const idle=await drain(f,options);assert.equal(idle.hasMore,false);assert.equal(idle.hasUnresolved,false);
});

 test('invalid retained zero vector is repaired durably and reused after restart',async t=>{
 const f=fixture(t,[fact('mem_zero')]);mkdirSync(join(f.root,'indices',model),{recursive:true});
 const path=join(f.root,'indices',model,'vectors.f32');const original=packed([{id:'mem_zero',v:Array(4096).fill(0)}]);writeFileSync(path,original);
 let requests=0;await assert.rejects(drain(f,{embed:async texts=>{requests++;return texts.map(vector)},afterPublication:()=>{throw Error('restart-cut')}}),/restart-cut/);
 assert.equal(requests,1);assert.ok(readFileSync(path).subarray(0,original.length).equals(original));
 await drain(f,{embed:()=>{throw Error('must reuse repaired append')}});assert.ok(f.cursor()>0);
 const {replayCanonicalVectors}=await import('../../scripts/reembed-local-4096.mjs');
 const {HnswIndex}=await import('../../lib/recall/hnsw-index.js');const h=new HnswIndex({dims:4096,embedding_model_version:model});
 const result=await replayCanonicalVectors(path,h);assert.equal(result.invalid,1);assert.equal(h.size(),1);assert.equal(h.search(vector(),1)[0].memory_id,'mem_zero');
 });

test('canonical replay uses latest valid duplicate and refuses infrastructure failure',async t=>{
 const f=fixture(t,[fact('mem_replay')]);const path=join(f.root,'policy','vectors-test.f32');const newer=Array.from({length:4096},(_,i)=>i===1?1:0);
 // Records the encoder refuses are patched in as raw bytes: a NaN component and an empty id field.
 const bytes=packed([{id:'mem_replay',v:vector()},{id:'mem_replay',v:newer},{id:'mem_replay',v:Array(4096).fill(0)},{id:'mem_replay',v:Array(4096).fill(1e-300)},{id:'mem_replay',v:vector()},{id:'mem_noid',v:vector()}]);
 bytes.writeFloatLE(NaN,VECTOR_HEADER_BYTES+4*VECTOR_RECORD_BYTES+VECTOR_ID_BYTES+8);bytes.fill(0,VECTOR_HEADER_BYTES+5*VECTOR_RECORD_BYTES,VECTOR_HEADER_BYTES+5*VECTOR_RECORD_BYTES+VECTOR_ID_BYTES);
 writeFileSync(path,bytes);
 const {replayCanonicalVectors}=await import('../../scripts/reembed-local-4096.mjs');const {HnswIndex}=await import('../../lib/recall/hnsw-index.js');const h=new HnswIndex({dims:4096,embedding_model_version:model});
 const r=await replayCanonicalVectors(path,h);assert.equal(r.invalid,4);assert.equal(h.size(),1);assert.equal(h.search(newer,1)[0].memory_id,'mem_replay');assert.ok(h.search(newer,1)[0].cosine_distance<0.01);
 await assert.rejects(replayCanonicalVectors(path,{has(){return false},add(){throw Error('native-failure')}}),/native-failure/);
 await assert.rejects(replayCanonicalVectors(path,{has(){throw Error('native-has-failure')}}),/native-has-failure/);
 await assert.rejects(replayCanonicalVectors(path,{has(){return true},remove(){throw Error('native-remove-failure')}}),/native-remove-failure/);
});
