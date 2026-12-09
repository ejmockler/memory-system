import test from 'node:test';
import { realpathSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRolloutPage } from '../lib/connectors/codex-stream.js';
import { watchCodexFiles } from '../lib/connectors/codex-events.js';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const meta=id=>JSON.stringify({type:'session_meta',payload:{id,cwd:'/fixture'}})+'\n';
const message=(role,value)=>JSON.stringify({type:'response_item',timestamp:'2026-11-21T00:00:00Z',payload:{type:'message',role,content:[{type:'text',text:value}]}})+'\n';
async function fixture(fn){const root=realpathSync(await mkdtemp(join(tmpdir(),'codex-event-')));try{await fn(root);}finally{await rm(root,{recursive:true,force:true});}}
async function until(fn){for(let i=0;i<600;i++){if(await fn())return;await sleep(10);}throw new Error('wait expired');}
async function pages(file,state,emit,options){let r;do{r=await readRolloutPage(file,state,emit,options);state=r.state;}while(r.hasMore);return state;}
test('stream preserves turn identity, Unicode, unmatched user and partial newline across byte pages/restart',()=>fixture(async root=>{
 const f=join(root,'rollout-a.jsonl'), out=[];
 await writeFile(f,meta('a')+message('user','漢字').trimEnd());
 let s=await pages(f,null,async t=>out.push(t),{maxBytes:17});assert.equal(out.length,0);
 s=JSON.parse(JSON.stringify(s));await appendFile(f,'\n'+message('assistant','答え')+message('user','next'));
 s=await pages(f,s,async t=>out.push(t),{maxBytes:19});assert.equal(out.length,1);assert.equal(out[0].user_text,'漢字');
 await appendFile(f,message('assistant','done'));s=await pages(f,s,async t=>out.push(t),{maxBytes:31});assert.deepEqual(out.map(t=>t.turn_index),[0,1]);assert.equal(out[1].user_text,'next');
 const idle=await readRolloutPage(f,s,()=>assert.fail());assert.equal(idle.bytes,0);assert.equal(idle.hasMore,false);
}));
test('failed emission does not acknowledge page, restart reoffers exact turn',()=>fixture(async root=>{
 const f=join(root,'rollout-a.jsonl');await writeFile(f,meta('a')+message('user','u')+message('assistant','a'));
 await assert.rejects(readRolloutPage(f,null,async()=>{throw new Error('append');}),/append/);
 const turns=[];await pages(f,null,async t=>turns.push(t));assert.deepEqual(turns.map(t=>t.turn_index),[0]);
}));
test('rotation and truncation restart parser without borrowing predecessor turn count',()=>fixture(async root=>{
 const f=join(root,'rollout-a.jsonl');await writeFile(f,meta('a')+message('assistant','a'));let s=await pages(f,null,async()=>{});
 await rename(f,f+'.old');await writeFile(f,meta('b')+message('assistant','b'));let got=[];s=await pages(f,s,async(t,p)=>got.push([p.session,t.turn_index]));assert.deepEqual(got,[['b',0]]);
 await writeFile(f,meta('c'));s=await pages(f,s,async()=>assert.fail());assert.equal(s.session,'c');assert.equal(s.turn,0);
}));
test('more than legacy 50000 rows continues with finite byte pages',()=>fixture(async root=>{
 const f=join(root,'rollout-a.jsonl');await writeFile(f,meta('a')+'{"type":"irrelevant"}\n'.repeat(50100)+message('user','u')+message('assistant','a'));
 const out=[];let pagesRead=0,s,r;do{r=await readRolloutPage(f,s,async t=>out.push(t),{maxBytes:4096});s=r.state;pagesRead++;assert.ok(r.bytes<=4096);}while(r.hasMore);
 assert.ok(pagesRead>100);assert.equal(out.length,1);assert.equal(out[0].turn_index,0);
}));
test('oversized incomplete line fails explicitly rather than acknowledging loss',()=>fixture(async root=>{
 const f=join(root,'rollout-a.jsonl');await writeFile(f,'x'.repeat(1025));await assert.rejects(readRolloutPage(f,null,async()=>{}, {maxBytes:2048,maxLineBytes:1024}),/line_limit/);
}));
test('native nested creation, storm coalescing, fair backlog, idle and cleanup',()=>fixture(async root=>{
 const sessions=join(root,'sessions');await mkdir(sessions);const states=new Map(),out=[],counts=new Map();let active=0,maxActive=0;
 const runner=watchCodexFiles({globs:[join(sessions,'*/*/*/rollout-*.jsonl')],minIntervalMs:1,maxPending:4,drain:async f=>{
   active++;maxActive=Math.max(active,maxActive);counts.set(f,(counts.get(f)||0)+1);
   try{const r=await readRolloutPage(f,states.get(f),async t=>out.push(t),{maxBytes:128});states.set(f,r.state);return r;}finally{active--;}
 }});
 try{
  await until(()=>runner.status().scans>=1&&!runner.status().active&&!runner.status().timer);
  const d=join(sessions,'2026/11/21');await mkdir(d,{recursive:true});
  for(let i=0;i<8;i++)await writeFile(join(d,`rollout-${i}.jsonl`),meta(String(i))+message('user','u')+message('assistant','a'));
  const f=join(d,'rollout-0.jsonl');for(let i=0;i<10000;i++)runner.hint(sessions,'change','2026/11/21/rollout-0.jsonl');
  await until(()=>out.length===8&&!runner.status().active&&!runner.status().timer).catch(e=>{console.log(JSON.stringify({status:runner.status(),out:out.length,counts:[...counts.values()]}));throw e;});
  assert.equal(maxActive,1);assert.ok(runner.status().pending<=4);
  const before=runner.status().drains;await sleep(200);assert.equal(runner.status().drains,before);assert.equal(runner.status().timer,false);
  await appendFile(f,message('user','later'));await until(()=>states.get(f)?.user && states.get(f)?.offset===states.get(f)?.size);await appendFile(f,message('assistant','answer'));
  await until(()=>out.length===9);
 }finally{await runner.stop();}assert.equal(runner.status().pending,0);assert.equal(runner.status().timer,false);
}));
test('native root replacement fails visibly and closes watcher ownership',()=>fixture(async root=>{
 const sessions=join(root,'sessions');await mkdir(sessions);const r=watchCodexFiles({globs:[join(sessions,'rollout-*.jsonl')],minIntervalMs:1,drain:async()=>({})});const failure=assert.rejects(r.done,/replaced|ENOENT/);
 await until(()=>r.status().scans>=1&&!r.status().active&&!r.status().timer);await rename(sessions,sessions+'.old');await mkdir(sessions);await failure;assert.equal(r.status().closed,true);
}));
test('finite retry exhausts and idles until a genuine later hint',()=>fixture(async root=>{
 const f=join(root,'rollout-f.jsonl');await writeFile(f,'{}\n');let calls=0,fail=true;
 const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],minIntervalMs:0,retryBaseMs:5,watchFn:()=>({on(){},close(){}}),drain:async()=>{calls++;if(fail)throw new Error('fixture');return{};}});
 try {await until(()=>calls===4&&!r.status().active&&!r.status().timer);await sleep(50);assert.equal(calls,4);fail=false;r.hint(root,'change','rollout-f.jsonl');await until(()=>calls===5&&!r.status().active&&!r.status().timer);}finally{await r.stop();}
}));
test('duration-based cooldown bounds sustained expensive drain; stop awaits active',()=>fixture(async root=>{
 await writeFile(join(root,'rollout-f.jsonl'),'{}\n');const starts=[],ends=[];
 const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],minIntervalMs:0,watchFn:()=>({on(){},close(){}}),drain:async()=>{starts.push(Date.now());await sleep(25);ends.push(Date.now());return {hasMore:starts.length<2};}});
 try{await until(()=>ends.length===2&&!r.status().active&&!r.status().timer);assert.ok(starts[1]-starts[0]>=9*(ends[0]-starts[0]));r.hint(root,'change','rollout-f.jsonl');await until(()=>starts.length===3);await r.stop();assert.equal(ends.length,3);}finally{await r.stop();}
}));
test('turn cap preserves next line and pending pairing without rereading acknowledged prefix',()=>fixture(async root=>{
 const f=join(root,'rollout-a.jsonl');await writeFile(f,meta('a')+Array.from({length:250},(_,i)=>message('user','q'+i)+message('assistant','a'+i)).join(''));
 const out=[];let s,r,calls=0;do{r=await readRolloutPage(f,s,async t=>out.push(t),{maxTurns:7});s=r.state;calls++;}while(r.hasMore);
 assert.equal(out.length,250);assert.deepEqual(out.map(x=>x.turn_index),Array.from({length:250},(_,i)=>i));assert.ok(calls>=36);
}));
test('native 200-write rollout burst drains exact turns and becomes idle',()=>fixture(async root=>{
 const f=join(root,'rollout-burst.jsonl');await writeFile(f,meta('burst'));let state;const out=[],cpu=process.cpuUsage(),started=performance.now();
 const r=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],minIntervalMs:10,drain:async file=>{const p=await readRolloutPage(file,state,async t=>out.push(t));state=p.state;return p;}});
 try{await until(()=>state&&!r.status().active&&!r.status().timer);for(let i=0;i<200;i++)await appendFile(f,message('user','q'+i)+message('assistant','a'+i));
 await until(()=>out.length===200&&!r.status().active&&!r.status().timer);assert.deepEqual(out.map(t=>t.turn_index),Array.from({length:200},(_,i)=>i));
 // Darwin can deliver the final coalesced native hint after the last row.
 // Establish a bounded quiescent-hint cut before measuring timer-free idle.
 let stableHints=-1,stableAt=Date.now();await until(()=>{const s=r.status();if(s.hints!==stableHints||s.active||s.timer){stableHints=s.hints;stableAt=Date.now();return false;}return Date.now()-stableAt>=500;});
 const before=r.status().drains;await sleep(500);assert.equal(r.status().drains,before);assert.equal(r.status().timer,false);
 console.log(JSON.stringify({fixture:'native200',writes:200,turns:out.length,status:r.status(),wallMs:performance.now()-started,cpuMicroseconds:process.cpuUsage(cpu)}));
 }finally{await r.stop();}
}));

function inertWatch() { return { on(){return this;}, close(){} }; }
async function settled(w) { await until(()=>!w.status().dirty&&!w.status().active&&!w.status().timer); }
test('named topology scopes populated moves, editor files, deletion and symlinks without unrelated reoffers',()=>fixture(async root=>{
 const old=join(root,'old');await mkdir(old);
 for(let i=0;i<160;i++)await writeFile(join(old,`rollout-${i}.jsonl`),'{}\n');
 const calls=[];const w=watchCodexFiles({globs:[join(root,'**/rollout-*.jsonl')],watchFn:inertWatch,minIntervalMs:0,
 drain:async f=>{calls.push(f);return {legacyUnchanged:true,bytes:0,sourceBytesRead:0};}});
 try {
  await settled(w);assert.equal(new Set(calls).size,160);calls.length=0;
  await writeFile(join(root,'editor.tmp'),'x');w.hint(root,'rename','editor.tmp');await settled(w);
  assert.equal(calls.length,0);assert.equal(w.status().scans,1);
  const incoming=join(root,'incoming');await mkdir(join(incoming,'nested'),{recursive:true});
  await writeFile(join(incoming,'rollout-new.jsonl'),'{}\n');await writeFile(join(incoming,'nested','rollout-deep.jsonl'),'{}\n');
  await rename(incoming,join(root,'new-day'));w.hint(root,'rename','incoming');w.hint(root,'rename','new-day');await settled(w);
  assert.equal(calls.length,2);assert.ok(calls.every(f=>f.includes('/new-day/')));assert.equal(w.status().scans,1);
  calls.length=0;await rm(join(root,'new-day'),{recursive:true});w.hint(root,'rename','new-day');await settled(w);assert.equal(calls.length,0);
  const {symlink}=await import('node:fs/promises');await symlink(old,join(root,'linked'));
  w.hint(root,'rename','linked');w.hint(root,'change','linked/rollout-0.jsonl');await settled(w);assert.equal(calls.length,0);
  w.hint(root,'rename',null);await settled(w);assert.equal(new Set(calls).size,160);assert.equal(w.status().scans,2);
 } finally {await w.stop();}
}));
test('target overflow retains full recovery and discovery yields fairly to hot named work',()=>fixture(async root=>{
 await mkdir(join(root,'old'));for(let i=0;i<200;i++)await writeFile(join(root,'old',`rollout-${i}.jsonl`),'{}\n');
 const calls=[];let w;w=watchCodexFiles({globs:[join(root,'**/rollout-*.jsonl')],watchFn:inertWatch,minIntervalMs:0,maxPending:4,
 drain:async f=>{calls.push(f);return {legacyUnchanged:true,bytes:0,sourceBytesRead:0};}});
 try {
  await until(()=>calls.length>0);
  await mkdir(join(root,'fresh'));await writeFile(join(root,'fresh','rollout-live.jsonl'),'{}\n');
  w.hint(root,'rename','fresh');
  const cut=calls.length;await until(()=>calls.some(f=>f.endsWith('rollout-live.jsonl')));
  assert.ok(calls.findIndex(f=>f.endsWith('rollout-live.jsonl'))-cut<30);
  for(let i=0;i<20;i++)w.hint(root,'rename',`missing-${i}`);
  await settled(w);assert.equal(new Set(calls).size,201);assert.ok(w.status().scans>=2);assert.ok(w.status().discoveryPending<=4);
 }finally{await w.stop();}
}));
test('imported cold subtree cannot displace a named file behind topology flood or lose a mid-slice move',()=>fixture(async root=>{
 await mkdir(join(root,'old'));const live=join(root,'old','rollout-live.jsonl');await writeFile(live,'{}\n');
 const calls=[];let moved=false,w;
 w=watchCodexFiles({globs:[join(root,'**/rollout-*.jsonl')],watchFn:inertWatch,minIntervalMs:0,maxPending:4,
 drain:async f=>{calls.push(f);
  if(f.includes('/imported/')&&!moved){moved=true;await rename(join(root,'imported'),join(root,'moved'));w.hint(root,'rename','imported');w.hint(root,'rename','moved');}
  return {legacyUnchanged:true,bytes:0,sourceBytesRead:0};}});
 try {
  await settled(w);calls.length=0;
  await mkdir(join(root,'imported'));for(let i=0;i<100;i++)await writeFile(join(root,'imported',`rollout-${i}.jsonl`),'{}\n');
  w.hint(root,'rename','imported');await until(()=>moved);
  for(let i=0;i<30;i++)w.hint(root,'rename',`editor-${i}`);
  const cut=calls.length;w.hint(root,'change','old/rollout-live.jsonl');
  await until(()=>calls.includes(live));assert.ok(calls.indexOf(live)-cut<20);
  await settled(w);assert.equal(new Set(calls.filter(f=>f.includes('/moved/'))).size,100);
  assert.equal(w.status().closed,false);assert.equal(w.status().errors,0);
 }finally{await w.stop();}
}));
test('named file resets future retry behind full cold queue without waiting retry deadline',()=>fixture(async root=>{
 await mkdir(join(root,'day'));for(let i=0;i<3;i++)await writeFile(join(root,'day',`rollout-${i}.jsonl`),'{}\n');
 let allow=false,recovered=false;const w=watchCodexFiles({globs:[join(root,'**/rollout-*.jsonl')],watchFn:inertWatch,minIntervalMs:0,maxPending:4,retryBaseMs:30000,
 drain:async f=>{if(allow&&f.endsWith('rollout-0.jsonl')){recovered=true;return {bytes:0};}throw new Error('fixture transient');}});
 try {await until(()=>w.status().pending===3&&!w.status().active);allow=true;
  const begin=performance.now();w.hint(root,'change','day/rollout-0.jsonl');await until(()=>recovered);
  assert.ok(performance.now()-begin<1000,'must not wait 30 second retry');
 }finally{await w.stop();}
}));
test('configured symlink root captures native changes but retarget fails closed',()=>fixture(async root=>{
 const {symlink,unlink}=await import('node:fs/promises');
 const real=join(root,'real'),other=join(root,'other'),alias=join(root,'alias');
 await mkdir(join(real,'day'),{recursive:true});await mkdir(join(other,'day'),{recursive:true});
 await writeFile(join(real,'day','rollout-one.jsonl'),'{}\n');await symlink(real,alias);
 const calls=[];
 const w=watchCodexFiles({globs:[join(alias,'**/rollout-*.jsonl')],minIntervalMs:0,drain:async f=>{calls.push(f);return {bytes:0};}});
 const terminal=w.done.then(()=>null,e=>e);
 try {
  await settled(w);assert.ok(calls.some(f=>f.endsWith('rollout-one.jsonl')));
  await writeFile(join(real,'day','rollout-two.jsonl'),'{}\n');await until(()=>calls.some(f=>f.endsWith('rollout-two.jsonl')));
  await symlink(other,join(real,'nested-link'));w.hint(alias,'rename','nested-link');await settled(w);
  await writeFile(join(other,'day','rollout-foreign.jsonl'),'{}\n');
  await unlink(alias);await symlink(other,alias);
  await until(()=>w.status().closed);
  const error=await terminal;assert.ok(error);assert.match(error.message,/codex_watch_root_replaced|ENOENT/);
  assert.equal(calls.some(f=>f.endsWith('rollout-foreign.jsonl')),false);assert.equal(w.status().observers,0);
 }finally{await w.stop().catch(()=>{});}
}));
test('named FIFO never reaches drain while later regular file remains actionable',()=>fixture(async root=>{
 const {execFileSync}=await import('node:child_process');const fifo=join(root,'rollout-pipe.jsonl');execFileSync('/usr/bin/mkfifo',[fifo]);
 const calls=[];const w=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],watchFn:inertWatch,minIntervalMs:0,drain:async file=>{calls.push(file);return {bytes:0};}});
 try{await settled(w);w.hint(root,'change','rollout-pipe.jsonl');await settled(w);assert.deepEqual(calls,[]);
  await sleep(20);const regular=join(root,'rollout-regular.jsonl');await writeFile(regular,'{}\n');w.hint(root,'rename','rollout-regular.jsonl');await settled(w);assert.deepEqual(calls,[regular]);
 }finally{await w.stop();}
}));
