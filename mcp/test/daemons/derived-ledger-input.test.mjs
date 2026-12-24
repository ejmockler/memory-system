import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,appendFileSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDerivedLedgerInput} from '../../../daemons/derived-ledger-input.js';
function fixture(initial='') {
 const root=mkdtempSync(join(tmpdir(),'derived-input-')),path=join(root,'memory.jsonl');writeFileSync(path,initial);
 let calls=0;const input=createDerivedLedgerInput({path,changed:()=>calls++,batchBytes:32,maxLineBytes:256});
 return {root,path,input,get calls(){return calls;},close(){rmSync(root,{recursive:true,force:true});},drain(){for(let i=0;i<100;i++)if(!input.step().backlog)return;throw Error('unbounded');}};
}
const row=kind=>JSON.stringify({kind,content:'synthetic'})+'\n';
test('cold reconciliation once, external facts trigger, own output does not feedback',()=>{
 const f=fixture(row('fact'));try{f.drain();assert.equal(f.calls,1);appendFileSync(f.path,row('reconstructed')+row('policy.test'));f.drain();assert.equal(f.calls,1);appendFileSync(f.path,row('fact'));f.drain();assert.equal(f.calls,2);for(let i=0;i<20;i++)f.input.step();assert.equal(f.calls,2);}finally{f.close();}
});
test('startup incomplete final fact remains eligible when completed',()=>{
 const full=row('fact'),f=fixture(row('policy.test')+full.slice(0,-4));try{f.drain();assert.equal(f.calls,1);assert.ok(f.input.status().partialBytes>0);appendFileSync(f.path,full.slice(-4));f.drain();assert.equal(f.calls,2);assert.equal(f.input.status().partialBytes,0);}finally{f.close();}
});
test('bounded chunks retain split UTF8 and restart recovers unobserved durable input',()=>{
 const f=fixture();try{f.drain();appendFileSync(f.path,JSON.stringify({kind:'fact',content:'界'.repeat(30)})+'\n');const first=f.input.step();assert.equal(first.backlog,true);assert.equal(f.input.status().offset,32);f.drain();assert.equal(f.calls,2);let recovered=0;const restart=createDerivedLedgerInput({path:f.path,changed:()=>recovered++});restart.step();assert.equal(recovered,1);}finally{f.close();}
});
test('rotation and truncation reconcile consumer checkpoints once, own subsequent output stays idle',()=>{
 const f=fixture(row('fact'));try{f.drain();writeFileSync(f.path+'.new',row('fact'));renameSync(f.path+'.new',f.path);f.drain();assert.equal(f.calls,2);writeFileSync(f.path,'');f.drain();assert.equal(f.calls,3);appendFileSync(f.path,row('reconstructed'));f.drain();assert.equal(f.calls,3);}finally{f.close();}
});
test('overlong row fails without silently treating it as consumed; retry remains possible',()=>{
 const f=fixture();try{f.drain();appendFileSync(f.path,'x'.repeat(300));assert.throws(()=>f.drain(),/line_exceeds_bound/);const offset=f.input.status().offset;assert.ok(offset<300);assert.throws(()=>f.input.step(),/line_exceeds_bound/);assert.equal(f.input.status().offset,offset);}finally{f.close();}
});
test('enqueue failure does not consume fact chunk',()=>{
 const f=fixture();try{let fail=false,calls=0;const input=createDerivedLedgerInput({path:f.path,changed:()=>{if(fail)throw Error('enqueue');calls++;}});input.step();appendFileSync(f.path,row('fact'));fail=true;assert.throws(()=>input.step(),/enqueue/);assert.equal(input.status().offset,0);fail=false;input.step();assert.equal(calls,2);}finally{f.close();}
});

test('production adapter preserves pause, error, queue backlog and independent repair result semantics',async()=>{
 const {createDerivedMaintenance}=await import('../../../daemons/derived-ledger-input.js');const f=fixture();
 try{let paused=true,thread=0,queued=true;const woke=[];
 const adapter=createDerivedMaintenance({ledgerPath:f.path,queuePath:join(f.root,'engagement-queue.jsonl'),wake:n=>woke.push(n),thread:()=>{thread++;return {errors:0};},project:()=>({errors:1}),bm25:()=>({action:'rebuild_failed'}),engagement:()=>({signals:0,errors:0}),lag:()=>({}),queueExists:()=>queued,paused:()=>paused});
 assert.deepEqual(await adapter.jobs['@thread'](),{blocked:true});assert.equal(thread,0);paused=false;await adapter.jobs['@thread']();assert.equal(thread,1);await assert.rejects(adapter.jobs['@project'](),/derived_work_failed/);await assert.rejects(adapter.jobs['@bm25'](),/derived_work_failed/);
 assert.deepEqual(await adapter.jobs['@engagement'](),{backlog:true,progress:false});queued=false;assert.deepEqual(await adapter.jobs['@engagement'](),{backlog:false,progress:false});
 adapter.jobs['@classify']();assert.deepEqual(woke,['@thread','@project','@bm25']);assert.deepEqual(adapter.sourceJobs,['@lag']);assert.deepEqual(adapter.cursorJobs,['@lag']);
 }finally{f.close();}
});
test('BM25 non-fact eligibility is distinct from aggregation; invalidation ignores unindexable policy rows',async()=>{
 const {createDerivedMaintenance}=await import('../../../daemons/derived-ledger-input.js');const f=fixture();const woke=[];
 try{const adapter=createDerivedMaintenance({ledgerPath:f.path,queuePath:join(f.root,'queue'),wake:n=>woke.push(n),thread:()=>({}),project:()=>({}),bm25:()=>({}),engagement:()=>({}),lag:()=>({}),queueExists:()=>false});adapter.jobs['@classify']();woke.length=0;
 appendFileSync(f.path,JSON.stringify({kind:'reconstructed',id:'recon',content:'synthetic'})+'\n');adapter.jobs['@classify']();assert.deepEqual(woke,['@bm25']);woke.length=0;
 appendFileSync(f.path,JSON.stringify({kind:'fact',id:'fact',content:'synthetic'})+'\n');adapter.jobs['@classify']();assert.deepEqual(woke,['@thread','@project','@bm25']);woke.length=0;
 appendFileSync(f.path,JSON.stringify({kind:'policy.bm25_index_rebuild',id:'policy'})+'\n');adapter.jobs['@classify']();assert.deepEqual(woke,[]);
 }finally{f.close();}
});

import {aggregateThreads} from '../../lib/synthesis/thread-aggregator.js';
import {aggregateProjects} from '../../lib/synthesis/project-aggregator.js';
for (const [name,aggregate] of [['thread',aggregateThreads],['project',aggregateProjects]]) for (const incremental of [false,true]) {
 test(`${name} ${incremental?'incremental':'full'} exposes actual eligibility and inclusive expiry deadlines without new input`,async()=>{
  const f=fixture();try{
   const ts=Date.parse('2026-01-01T00:00:00Z');
   writeFileSync(f.path,JSON.stringify({kind:'fact',id:'fixture',content:'one synthetic fact',source:'git-log',ts:new Date(ts).toISOString(),raw_content:{repo_path:'/fixture',author_email:'fixture@example.invalid'}})+'\n');
   const run=now=>aggregate({ledgerPath:f.path,sinceMs:1000,now,incremental,checkpointPath:join(f.root,'checkpoint.json')});
   assert.equal((await run(ts-100)).next_transition_ms,ts);
   assert.equal((await run(ts)).next_transition_ms,ts+1001);
   assert.equal((await run(ts+1000)).next_transition_ms,ts+1001);
   assert.equal((await run(ts+1001)).next_transition_ms??null,null);
  }finally{f.close();}
 });
}
test('production adapter maps aggregator wall deadline to one-shot delay only',async()=>{
 const {createDerivedMaintenance}=await import('../../../daemons/derived-ledger-input.js');
 const f=fixture();try{
  const adapter=createDerivedMaintenance({ledgerPath:f.path,queuePath:join(f.root,'queue'),wake:()=>{},wallNow:()=>1000,paused:()=>false,thread:async()=>({errors:0,next_transition_ms:1250}),project:async()=>({errors:0}),bm25:async()=>({}),engagement:async()=>({}),lag:async()=>({}),queueExists:()=>false});
  assert.equal((await adapter.jobs['@thread']()).nextDelayMs,250);
  assert.equal((await adapter.jobs['@project']()).nextDelayMs,undefined);
 }finally{f.close();}
});

// Index work is an independent durable WAL cause, not ledger-fact timing.
test('index maintenance maps exact WAL hints and preserves bounded worker outcomes',async()=>{
 const {createDerivedMaintenance,DERIVED_JOB_FLOORS}=await import('../../../daemons/derived-ledger-input.js');
 const f=fixture();try{let calls=0,fail=false;const wal=join(f.root,'index-wal.jsonl');
 const a=createDerivedMaintenance({ledgerPath:f.path,queuePath:join(f.root,'queue'),wake:()=>{},thread:()=>({}),project:()=>({}),bm25:()=>({}),engagement:()=>({}),lag:()=>({}),queueExists:()=>false,indexWalPaths:[wal],indexCompaction:async()=>{calls++;if(fail)throw Error('lease busy');return {progress:true,backlog:true};}});
 assert.deepEqual(a.jobFiles.find(x=>x.path===wal),{path:wal,optional:true,tasks:['@index']});
 assert.equal(calls,0);assert.equal(DERIVED_JOB_FLOORS['@index'],1200000);
 assert.deepEqual(await a.jobs['@index'](),{progress:true,backlog:true});
 fail=true;await assert.rejects(a.jobs['@index'](),/lease busy/);assert.equal(calls,2);
 }finally{f.close();}
});

test('engagement acknowledges durable quarantine and retries unresolved errors', async () => {
 const {createDerivedMaintenance}=await import('../../../daemons/derived-ledger-input.js');
 const f=fixture();
 try {
  let result = {signals:2, quarantined:1, errors:1, backlog:true};
  const adapter=createDerivedMaintenance({ledgerPath:f.path,queuePath:join(f.root,'queue'),
    wake:()=>{},engagement:async()=>result,queueExists:()=>false});
  const run=adapter.jobs['@engagement'];
  assert.deepEqual(await run(),{backlog:true,progress:true});
  result = {signals:1, quarantined:1, errors:1, backlog:false};
  assert.deepEqual(await run(),{backlog:false,progress:true});
  result = {signals:1, quarantined:1, errors:2};
  await assert.rejects(run(),/derived_work_failed/);
  result = {signals:0, quarantined:1, errors:1};
  await assert.rejects(run(),/derived_work_failed/);
 } finally { f.close(); }
});
