import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,appendFileSync,renameSync,readFileSync,statSync,rmSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {prepareQueueRecovery} from '../../lib/recall/resident-queue-recovery.mjs';
import {runResidentRepair} from '../../lib/recall/resident-repair-worker.mjs';
const identity=s=>[s.dev,s.ino,s.birthtimeMs].join('/');
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'queue-recovery-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const d of ['policy','ledgers'])mkdirSync(join(root,d));
 const queue=join(root,'policy/re-embed-sweep.jsonl'),cursorPath=join(root,'policy/re-embed-sweep.cursor'),old=join(root,'retained.jsonl');
 const line=id=>JSON.stringify({fact_id:id})+'\n';
 writeFileSync(queue,line('mem_old_acked')+line('mem_old_pending'));
 const prior={offset:Buffer.byteLength(line('mem_old_acked')),identity:identity(statSync(queue))};
 writeFileSync(cursorPath,JSON.stringify(prior));renameSync(queue,old);writeFileSync(queue,line('mem_new'));
 writeFileSync(join(root,'ledgers/memory.jsonl'),['mem_old_acked','mem_old_pending','mem_new','mem_later'].map(id=>JSON.stringify({id,kind:'fact',content:'private fixture',source_refs:[{source:'codex-cli',consent_basis:'first_party'}]})+'\n').join(''));
 const env=process.env.MEMORY_ROOT;process.env.MEMORY_ROOT=root;t.after(()=>{if(env===undefined)delete process.env.MEMORY_ROOT;else process.env.MEMORY_ROOT=env;});
 const seen=new Set(),opts={root,readCursor:()=>JSON.parse(readFileSync(cursorPath)),commitCursor:(offset,identity)=>writeFileSync(cursorPath,JSON.stringify({offset,identity})),embed:async texts=>texts.map(()=>Array.from({length:4096},(_,i)=>i===0?1:0)),append:(_m,r)=>seen.add(r.factId),appendVector:()=>{}};
 return {root,queue,cursorPath,old,prior,line,seen,opts};
}
async function drain(f){let recovered=false;for(let i=0;i<100;i++){const r=await runResidentRepair(f.opts);recovered ||=r.queueRecovery;if(!r.hasMore)return {r,recovered};}throw Error('unbounded continuation');}
test('rotation recovery preserves old acknowledged/pending rows and new arrivals; dry run is inert',async t=>{
 const f=fixture(t),before=readFileSync(f.cursorPath);await assert.rejects(runResidentRepair(f.opts),/inode changed|identity or length changed/);
 const plan=prepareQueueRecovery({root:f.root,oldQueue:f.old});assert.equal(plan.oldBytes,statSync(f.old).size);assert.deepEqual(readFileSync(f.cursorPath),before);
 const prepared=prepareQueueRecovery({root:f.root,oldQueue:f.old,apply:true});assert.deepEqual(readFileSync(f.cursorPath),before);
 appendFileSync(f.queue,f.line('mem_later'));const {recovered}=await drain(f);assert.equal(recovered,true);
 assert.deepEqual(f.seen,new Set(['mem_old_acked','mem_old_pending','mem_new','mem_later']));assert.equal(JSON.parse(readFileSync(f.cursorPath)).offset,statSync(f.queue).size);
 assert.equal(readFileSync(prepared.retained,'utf8'),readFileSync(f.old,'utf8'));
});
test('copied backup requires prior identity/hash proof; truncated new generation is covered',async t=>{
 const f=fixture(t),copy=join(f.root,'backup.jsonl');copyFileSync(f.old,copy);renameSync(f.old,f.queue);writeFileSync(f.queue,'');
 assert.throws(()=>prepareQueueRecovery({root:f.root,oldQueue:copy,apply:true}),/backup proof/);
 const bytes=readFileSync(copy),proof={identity:f.prior.identity,sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length};
 prepareQueueRecovery({root:f.root,oldQueue:copy,backupProof:proof,apply:true});appendFileSync(f.queue,f.line('mem_new'));await drain(f);
 assert.deepEqual(f.seen,new Set(['mem_old_acked','mem_old_pending','mem_new']));
});
test('owner lock and missing old coverage refuse without changing cursor or queue',t=>{
 const f=fixture(t),before=readFileSync(f.cursorPath),q=readFileSync(f.queue),lock=join(f.root,'policy/reembed-drain.lock');writeFileSync(lock,'prior-owner');
 assert.throws(()=>prepareQueueRecovery({root:f.root,oldQueue:f.old,apply:true}),/EEXIST/);assert.equal(readFileSync(lock,'utf8'),'prior-owner');
 assert.deepEqual(readFileSync(f.cursorPath),before);assert.deepEqual(readFileSync(f.queue),q);
 assert.throws(()=>prepareQueueRecovery({root:f.root,oldQueue:f.old,maxBytes:1}),/coverage unavailable/);
});
test('retained bytes modified after preparation refuse rather than acknowledge',async t=>{
 const f=fixture(t),p=prepareQueueRecovery({root:f.root,oldQueue:f.old,apply:true});appendFileSync(p.retained,f.line('mem_later'));
 await assert.rejects(runResidentRepair(f.opts),/retained recovery queue changed/);assert.equal(f.seen.size,0);
});
test('restart after cursor write before pending receipt deletion is idempotent',async t=>{
 const f=fixture(t);prepareQueueRecovery({root:f.root,oldQueue:f.old,apply:true});let once=true;const commit=f.opts.commitCursor;
 f.opts.commitCursor=(offset,id)=>{commit(offset,id);if(once){once=false;throw Error('injected death after cursor');}};
 await assert.rejects(runResidentRepair(f.opts),/injected death/);await drain(f);assert.deepEqual(f.seen,new Set(['mem_old_acked','mem_old_pending','mem_new']));
});
