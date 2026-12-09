import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {watchOptionalFiles} from '../../../daemons/optional-file-wake.js';
import {startLocalLedgerWake} from '../../../daemons/local-ledger-wake.js';
const make = () => fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'optional-wal-')));
async function until(fn) {for(let i=0;i<100;i++){if(fn())return;await sleep(20);}assert.ok(fn(),'bounded native transition');}

test('native missing components, WAL creation, model replacement and later append reattach without mkdir or idle polling',async()=>{
 const root=make(), model=join(root,'indices','legacy'), file=join(model,'index-wal.jsonl');
 let wakes=0,fatal=0,stats=0;
 const watcher=watchOptionalFiles({anchor:root,files:[{path:file,tasks:['@index']}],wake:()=>wakes++,onFatal:()=>fatal++,stat:p=>{stats++;return fs.lstatSync(p);}});
 try{
  assert.equal(fs.existsSync(join(root,'indices')),false);
  // macOS can deliver the fixture creation hint after watcher registration.
  await sleep(100);const before=stats;await sleep(100);assert.equal(stats,before);
  fs.mkdirSync(model,{recursive:true});fs.writeFileSync(file,'one\n');await until(()=>wakes>0);assert.equal(fatal,0);
  let cut=wakes;fs.appendFileSync(file,'two\n');await until(()=>wakes>cut);
  fs.renameSync(model,model+'-old');fs.mkdirSync(model);fs.writeFileSync(file,'new\n');cut=wakes;await until(()=>wakes>cut);assert.equal(fatal,0);
  cut=wakes;fs.appendFileSync(file,'again\n');await until(()=>wakes>cut);assert.equal(fatal,0);
  await sleep(100);const idle=stats;await sleep(100);assert.equal(stats,idle);
 }finally{watcher.close();assert.equal(watcher.count(),0);fs.rmSync(root,{recursive:true,force:true});}
});

test('symlink intermediate and WAL are rejected; later symlink replacement closes all handles',async()=>{
 const root=make(),file=join(root,'indices','m','index-wal.jsonl');let fatal=0;
 try{
  fs.mkdirSync(join(root,'outside'));fs.symlinkSync(join(root,'outside'),join(root,'indices'));
  assert.throws(()=>watchOptionalFiles({anchor:root,files:[{path:file,tasks:[]}],wake(){},onFatal(){}}),/unsafe/);
  fs.unlinkSync(join(root,'indices'));fs.mkdirSync(join(root,'indices','m'),{recursive:true});
  fs.writeFileSync(join(root,'outside','wal'),'x');fs.symlinkSync(join(root,'outside','wal'),file);
  assert.throws(()=>watchOptionalFiles({anchor:root,files:[{path:file,tasks:[]}],wake(){},onFatal(){}}),/unsafe/);
  fs.unlinkSync(file);
  const w=watchOptionalFiles({anchor:root,files:[{path:file,tasks:[]}],wake(){},onFatal(){fatal++;}});
  try{await sleep(100);fs.symlinkSync(join(root,'outside','wal'),file);await until(()=>fatal===1);assert.equal(w.count(),0);}finally{w.close();}
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('unknown-name burst coalesces rechecks; irrelevant names do no work; stop cancels pending refresh',async()=>{
 const root=make(),file=join(root,'absent','index-wal.jsonl'),observers=[],queue=[];let stats=0,wakes=0;
 const w=watchOptionalFiles({anchor:root,files:[{path:file,tasks:['@index']}],wake:()=>wakes++,onFatal:()=>assert.fail('fatal'),stat:p=>{stats++;return fs.lstatSync(p);},enqueue:fn=>queue.push(fn),watch:(path,cb)=>{const o=new EventEmitter();o.path=path;o.cb=cb;o.closed=false;o.close=()=>o.closed=true;observers.push(o);return o;}});
 try{
  assert.deepEqual(observers.map(o=>o.path),[root]); // No /, /Users, /private, or anchor parents.
  const o=observers.find(o=>o.path===root),cut=stats;
  for(let i=0;i<10000;i++)o.cb('change','unrelated');assert.equal(queue.length,0);assert.equal(stats,cut);
  for(let i=0;i<10000;i++)o.cb('rename',null);assert.equal(queue.length,1);assert.equal(stats,cut);
  queue.shift()();assert.equal(wakes,1);assert.ok(stats-cut<256);assert.equal(queue.length,0);
  o.cb('rename',null);w.close();queue.shift()();assert.equal(wakes,1);assert.ok(observers.every(o=>o.closed));
 }finally{w.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('registration race creating missing components refuses and closes each attached handle',()=>{
 const root=make(),file=join(root,'absent','wal'),observers=[];let changed=false;
 try{assert.throws(()=>watchOptionalFiles({anchor:root,files:[{path:file,tasks:[]}],wake(){},onFatal(){},watch:(path,cb)=>{const o=new EventEmitter();o.close=()=>o.closed=true;observers.push(o);if(path===root&&!changed){changed=true;fs.mkdirSync(join(root,'absent'));}return o;}}),/attachment_race/);assert.ok(observers.every(o=>o.closed));}
 finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('actual local queue starts with absent model, rechecks durable file on native wake, then becomes timer-free',async()=>{
 const root=make(),sources=join(root,'sources'),file=join(root,'indices','m','index-wal.jsonl');fs.mkdirSync(sources);let runs=0,observed=false,fatal=0;
 const r=startLocalLedgerWake({sources:['slack'],directory:sources,optionalFileRoot:root,drain:async()=>({}),jobs:{'@index':async()=>{runs++;observed ||= fs.existsSync(file);return{};}},jobFiles:[{path:file,optional:true,tasks:['@index']}],minIntervalMs:1,debounceMs:1,onFatal:()=>fatal++});
 try{await until(()=>runs>=1&&!r.status().timer&&!r.status().active);assert.equal(fs.existsSync(join(root,'indices')),false);
 fs.mkdirSync(join(root,'indices','m'),{recursive:true});fs.writeFileSync(file,'durable\n');await until(()=>observed&&!r.status().timer&&!r.status().active);assert.equal(fatal,0);
 await sleep(100);const cut=runs;await sleep(100);assert.equal(runs,cut);assert.equal(r.status().timer,false);
 }finally{await r.stop();assert.equal(r.status().observers,0);fs.rmSync(root,{recursive:true,force:true});}
});

test('explicit canonical anchor rejects outside paths and watches only immediate path components inside memory root',()=>{
 const root=make(),observers=[];const model=join(root,'indices','m');fs.mkdirSync(model,{recursive:true});
 const watch=(path,cb)=>{const o=new EventEmitter();o.path=path;o.cb=cb;o.close=()=>o.closed=true;observers.push(o);return o;};
 try{
  for(const path of [join(root,'..','foreign','wal'),root,root+'-sibling/wal']) assert.throws(()=>watchOptionalFiles({anchor:root,files:[{path,tasks:[]}],wake(){},onFatal(){},watch}),/outside anchor/);
  assert.equal(observers.length,0);
  const w=watchOptionalFiles({anchor:root,files:[{path:join(model,'index-wal.jsonl'),tasks:[]}],wake(){},onFatal(){},watch});
  assert.deepEqual(observers.map(o=>o.path),[root,join(root,'indices'),model]);w.close();assert.ok(observers.every(o=>o.closed));
  const alias=root+'-alias';fs.symlinkSync(root,alias);try{assert.throws(()=>watchOptionalFiles({anchor:alias,files:[{path:join(alias,'wal'),tasks:[]}],wake(){},onFatal(){},watch}),/unsafe_optional_anchor/);}finally{fs.unlinkSync(alias);}
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('real anchor replacement fails closed on its own native rename without watching its parent',async()=>{
 const root=make(),old=root+'-old';let fatal=0;
 const w=watchOptionalFiles({anchor:root,files:[{path:join(root,'indices','m','wal'),tasks:[]}],wake(){},onFatal(){fatal++;}});
 try{await sleep(100);fs.renameSync(root,old);fs.mkdirSync(root);await until(()=>fatal===1);assert.equal(w.count(),0);}
 finally{w.close();fs.rmSync(root,{recursive:true,force:true});fs.rmSync(old,{recursive:true,force:true});}
});
