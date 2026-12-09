import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,appendFile,rm} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {readRolloutPage,extractRolloutText} from '../lib/connectors/codex-stream.js';
import {watchCodexFiles} from '../lib/connectors/codex-events.js';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<500;i++){if(fn())return;await sleep(10);}throw Error('timeout');}
async function fixture(fn){const root=realpathSync(await mkdtemp(join(tmpdir(),'codex-successor-')));try{await fn(root);}finally{await rm(root,{recursive:true,force:true});}}
const fakeWatch=()=>Object.assign(new EventEmitter(),{close(){}});
const msg=(role,content)=>JSON.stringify({type:'response_item',payload:{type:'message',role,content}})+'\n';
test('text extraction retains legacy text-only string semantics',()=>{
 assert.equal(extractRolloutText([{text:'a'},null,{text:''},{input_text:'ignored'},{output_text:'ignored'},'ignored',{text:4},{text:'b'}]),'a\n\nb');
 assert.equal(extractRolloutText('direct'),'direct');assert.equal(extractRolloutText({text:'ignored'}),'');
});
test('large partial source line reads new bytes only until newline then reconstructs once',()=>fixture(async root=>{
 const f=join(root,'rollout-a.jsonl'),value='a'.repeat(2*1024*1024)+'漢字',line=msg('assistant',value);
 await writeFile(f,line.slice(0,-1));let s,r,total=0;
 do{r=await readRolloutPage(f,s,()=>assert.fail(),{maxBytes:16384});s=JSON.parse(JSON.stringify(r.state));total+=r.sourceBytesRead;assert.ok(r.sourceBytesRead<=16384+128);}while(r.hasMore);
 assert.ok(total<3*1024*1024);assert.ok(JSON.stringify(s).length<1024);
 r=await readRolloutPage(f,s,()=>assert.fail());assert.equal(r.bytes,0);assert.ok(r.sourceBytesRead<=128);
 await appendFile(f,'\n');const out=[];r=await readRolloutPage(f,s,t=>out.push(t));assert.equal(out[0].assistant_text,value);assert.equal(out.length,1);
}));
test('legacy text-bearing checkpoint is replaced without re-persisting text',()=>fixture(async root=>{
 const f=join(root,'rollout-a.jsonl');await writeFile(f,msg('user','fresh')+msg('assistant','answer'));
 const out=[];const r=await readRolloutPage(f,{version:1,user:{text:'old-secret'},fragment:'old-secret',developers:['old-secret']},t=>out.push(t));
 assert.equal(out.length,1);assert.equal(r.state.version,2);assert.equal(JSON.stringify(r.state).includes('old-secret'),false);
}));
test('hot file admitted under full discovery pressure and cold backlog still progresses',()=>fixture(async root=>{
 for(let i=0;i<20;i++)await writeFile(join(root,`rollout-${i}.jsonl`),'{}\n');
 let release;const blocked=new Promise(r=>release=r),seen=[];
 const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],maxPending:4,minIntervalMs:1,watchFn:fakeWatch,drain:async file=>{seen.push(file);if(seen.length===1)await blocked;return {};}});
 try{await until(()=>seen.length===1);const hot=join(root,'rollout-hot.jsonl');await writeFile(hot,'{}\n');r.hint(root,'change','rollout-hot.jsonl');release();await until(()=>seen.includes(hot));assert.ok(seen.indexOf(hot)<=2);await until(()=>!r.status().active&&!r.status().timer);assert.equal(new Set(seen).size,21);assert.ok(r.status().pending<=4);const n=seen.length;await sleep(100);assert.equal(seen.length,n);}finally{release();await r.stop();}
}));
test('default runner schedules at least one second between drains with epoch deadline',()=>fixture(async root=>{
 await writeFile(join(root,'rollout-a.jsonl'),'{}\n');const times=[];
 const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],watchFn:fakeWatch,drain:async()=>{times.push(Date.now());return {hasMore:times.length===1};}});
 try{await until(()=>times.length===1&&r.status().scheduled);assert.ok(r.status().nextScheduledAt>=times[0]+1000);await until(()=>times.length===2);assert.ok(times[1]-times[0]>=990);}finally{await r.stop();}
}));
test('discovery held by a full retry queue waits for its actual deadline',()=>fixture(async root=>{
 for(let i=0;i<8;i++)await writeFile(join(root,`rollout-${i}.jsonl`),'{}\n');const calls=[];
 const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],maxPending:4,minIntervalMs:1,retryBaseMs:500,watchFn:fakeWatch,drain:async()=>{calls.push(Date.now());throw Error('synthetic');}});
 try{await until(()=>calls.length===3&&!r.status().active&&r.status().scheduled);assert.ok(r.status().nextScheduledAt>=calls[0]+500);await sleep(100);assert.equal(calls.length,3);}finally{await r.stop();}
}));

test('wall steps affect epoch reporting only, never cooldown or retry admission',()=>fixture(async root=>{
 await writeFile(join(root,'rollout-a.jsonl'),'{}\n');let wall=1700000000000;const times=[];
 const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],minIntervalMs:80,retryBaseMs:100,epochNow:()=>wall,watchFn:fakeWatch,drain:async()=>{times.push(performance.now());if(times.length===1)throw Error('retry');return {hasMore:times.length===2};}});
 try{await until(()=>times.length===1&&r.status().scheduled);wall-=86400000;assert.ok(r.status().nextScheduledAt>=wall&&r.status().nextScheduledAt<=wall+200);await until(()=>times.length===2&&r.status().scheduled);wall+=172800000;assert.ok(r.status().nextScheduledAt>=wall&&r.status().nextScheduledAt<=wall+200);await until(()=>times.length===3);assert.ok(times[1]-times[0]>=90);assert.ok(times[2]-times[1]>=70);await until(()=>!r.status().active&&!r.status().scheduled);assert.equal(r.status().nextScheduledAt,null);}finally{await r.stop();}
}));
test('cold legacy validation batches are finite, yield to hot hints and retain cold fairness',()=>fixture(async root=>{
 for(let i=0;i<150;i++)await writeFile(join(root,`rollout-${String(i).padStart(3,'0')}.jsonl`),'{}\n');
 const seen=[],at=[];let hot;const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],minIntervalMs:40,maxColdBatch:16,coldSliceMs:100,watchFn:fakeWatch,drain:async file=>{seen.push(file);at.push(performance.now());if(seen.length===2){hot=join(root,'rollout-hot.jsonl');r.hint(root,'change','rollout-hot.jsonl');}return file===hot?{}:{legacyUnchanged:true,bytes:0,sourceBytesRead:0};}});
 try{await until(()=>seen.includes(hot));assert.ok(seen.indexOf(hot)<=3);await until(()=>!r.status().active&&!r.status().scheduled);assert.equal(new Set(seen).size,151);assert.ok(at.at(-1)-at[0]<3000,'cold files do not each pay a slice floor');let burst=1,max=1;for(let i=1;i<at.length;i++){burst=at[i]-at[i-1]<20?burst+1:1;max=Math.max(max,burst);}assert.ok(max<=16);const count=seen.length;await sleep(80);assert.equal(seen.length,count);}finally{await r.stop();}
}));
test('unvalidated zero-byte results do not bypass per-slice spacing',()=>fixture(async root=>{
 for(let i=0;i<3;i++)await writeFile(join(root,`rollout-${i}.jsonl`),'{}\n');const at=[];
 const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],minIntervalMs:50,watchFn:fakeWatch,drain:async()=>{at.push(performance.now());return {bytes:0,sourceBytesRead:0};}});
 try{await until(()=>!r.status().active&&!r.status().scheduled&&at.length===3);assert.ok(at[1]-at[0]>=40);assert.ok(at[2]-at[1]>=40);}finally{await r.stop();}
}));
