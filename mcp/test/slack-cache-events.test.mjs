import test from 'node:test';
import {watch as nativeWatch,mkdtempSync,realpathSync,mkdirSync,renameSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchSlackCache } from '../lib/connectors/slack-cache-events.js';
function fixture(drain, options = {}) {
  let time = 0, id = 0, inode = 1;
  const timers = new Map(), observers = [];
  const f = { timers, observers, replace: () => inode++,
    async advance(ms) {
      const end = time + ms;
      for (let rounds = 0; rounds < 1000; rounds++) {
        for (let flush = 0; flush < 12; flush++) await Promise.resolve();
        const due = [...timers].filter(([, v]) => v.at <= end).sort((a,b) => a[1].at-b[1].at)[0];
        if (!due) { time = end; return; }
        time = due[1].at; timers.delete(due[0]); due[1].fn();
      }
      throw new Error('unbounded fixture work');
    },
  };
  f.runner = watchSlackCache({ profile: '/fixture/Slack', drain, now: () => time,
    stat: () => ({ dev: 1, ino: inode, isDirectory: () => true, isSymbolicLink: () => false }),
    watch: (path, opts, cb) => { const e = new EventEmitter(); e.path=path; e.opts=opts; e.emitChange=cb; e.closed=false; e.close=()=>{e.closed=true;}; observers.push(e); return e; },
    setTimer: (fn, delay) => { timers.set(++id, { fn, at: time + delay }); return id; },
    clearTimer: key => timers.delete(key), minIntervalMs: 100, debounceMs: 10, retryMs: 100, ...options });
  return f;
}
test('startup attaches before drain, idle has no periodic work, irrelevant paths ignored', async () => {
  let calls=0; const f=fixture(async()=>{calls++; return {errors:0};});
  assert.equal(f.observers.length,2); await f.advance(0); assert.equal(calls,1);
  for (const name of ['logs/log', 'IndexedDB/unrelated/00001',
    'IndexedDB/https_app.slack.com_0.indexeddb.leveldb/LOCK',
    'IndexedDB/https_app.slack.com_0.indexeddb.leveldb/LOG',
    'IndexedDB/https_app.slack.com_0.indexeddb.leveldb/LOG.old'])
    f.observers[0].emitChange('change',name);
  await f.advance(10000);
  assert.equal(calls,1); assert.equal(f.timers.size,0); await f.runner.stop();
});
test('storm is constant pending state, rate bounded and follows changes during active drain', async () => {
  let calls=0, release; const f=fixture(()=>{calls++; return calls===1?new Promise(r=>release=r):{errors:0};});
  await f.advance(0);
  for(let n=0;n<1000;n++) f.observers[0].emitChange('rename',`IndexedDB/https_app.slack.com_0.indexeddb.blob/${n}`);
  assert.equal(calls,1); assert.equal(f.timers.size,0); assert.equal(f.runner.status().dirty,true);
  release({errors:0}); await f.advance(99); assert.equal(calls,1);
  await f.advance(1); assert.equal(calls,2); await f.advance(10000);
  assert.equal(calls,2); assert.equal(f.timers.size,0); await f.runner.stop();
});
test('finite failure retries exhaust; later native event wakes without autonomous polling', async () => {
  let calls=0; const f=fixture(async()=>{calls++; return {errors:1};});
  await f.advance(10000); assert.equal(calls,4); assert.equal(f.timers.size,0);
  f.observers[0].emitChange('change',null); await f.advance(100); assert.equal(calls,5);
  await f.advance(10000); assert.equal(calls,5); await f.runner.stop();
});
test('parent metadata hint retains observer; actual profile replacement closes and reports fatal', async () => {
  let fatal=0; const f=fixture(async()=>({errors:0}),{onFatal:()=>fatal++});
  await f.advance(0); f.observers[1].emitChange('rename','Slack'); assert.equal(fatal,0);
  f.replace(); f.observers[1].emitChange('rename','Slack');
  assert.equal(fatal,1); assert.equal(f.runner.status().stopped,true);
  assert.ok(f.observers.every(o=>o.closed)); assert.equal(f.timers.size,0);
});
test('observer error is fatal; stop cancels delayed work and waits for active drain', async () => {
  const f=fixture(async()=>({errors:0})); f.observers[0].emit('error',new Error('private'));
  await f.advance(1000); assert.equal(f.runner.status().stopped,true); assert.equal(f.timers.size,0);
  let release; const g=fixture(()=>new Promise(r=>release=r)); await g.advance(0);
  let done=false; const stopping=g.runner.stop().then(()=>done=true);
  await Promise.resolve(); assert.equal(done,false); release({errors:0}); await stopping;
  assert.equal(g.timers.size,0); assert.ok(g.observers.every(o=>o.closed));
});

test('expensive drain imposes measured10percent duty cooldown only when dirty', async () => {
  let calls=0, release;
  const f=fixture(()=>{calls++; return calls===1?new Promise(r=>release=r):{errors:0};});
  await f.advance(0);
  for(let i=0;i<1000;i++) f.observers[0].emitChange('change','IndexedDB/https_app.slack.com_0.indexeddb.blob/1');
  await f.advance(1000); release({errors:0}); await f.advance(0);
  assert.equal(calls,1); assert.equal(f.timers.size,1);
  await f.advance(8999); assert.equal(calls,1);
  await f.advance(1); assert.equal(calls,2);
  await f.advance(10000); assert.equal(f.timers.size,0);
  f.observers[0].emitChange('rename','IndexedDB');
  await f.advance(10); assert.equal(calls,3); await f.runner.stop();
});

for(const replace of [false,true])test(`real registration replacement=${replace}`,async()=>{
 const base=realpathSync(mkdtempSync(join(tmpdir(), 'slack-attach-'))),profile=join(base,'profile');mkdirSync(profile);
 let attachments=0,closed=0,timers=0,drains=0,runner;
 const watch=(path,options,callback)=>{
  // Move the original inode after its recursive watcher exists but BEFORE
  // parent subscription. No callback is synthesized; both watches are native.
  if(++attachments===2&&replace){renameSync(profile,join(base,'old'));mkdirSync(profile);}
  const w=nativeWatch(path,options,callback),close=w.close.bind(w);let done=false;
  w.close=()=>{if(!done){done=true;closed++;}return close();};return w;
 };
 const start=()=>runner=watchSlackCache({profile,watch,drain:async()=>{drains++;return{};},setTimer:()=>{timers++;return 1;},clearTimer:()=>{}});
 try{
  if(replace){assert.throws(start,/slack_cache_profile_changed_during_attach/);assert.equal(closed,2);assert.equal(timers,0);assert.equal(drains,0);}
  else{start();assert.equal(runner.status().observers,2);assert.equal(timers,1);await runner.stop();assert.equal(closed,2);}
 }finally{await runner?.stop();rmSync(base,{recursive:true,force:true});}
});

test('bounded baseline continuation drains without a new hint then becomes idle', async () => {
  let calls = 0;
  const f = fixture(async () => ({ errors: 0, hasMore: ++calls < 3 }));
  await f.advance(1000);
  assert.equal(calls, 3);
  assert.equal(f.timers.size, 0);
  await f.advance(10000);
  assert.equal(calls, 3);
  await f.runner.stop();
});

import fs from 'node:fs';
import {dirname} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createSlackFileWatches} from '../lib/connectors/slack-cache-file-watches.js';

const level='IndexedDB/https_app.slack.com_0.indexeddb.leveldb',blob='IndexedDB/https_app.slack.com_0.indexeddb.blob';
function heldFixture(t) {
  const base=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'held-slack-'))),root=join(base,'profile');
  fs.mkdirSync(root);
  const fds=new Set(), cleanups=[];
  const path=rel=>join(root,rel);
  t.after(async()=>{for(const fn of cleanups.reverse())await fn();for(const fd of fds)fs.closeSync(fd);fs.rmSync(base,{force:true,recursive:true});});
  return {base,root,path,cleanups,open(rel){const name=path(rel);fs.mkdirSync(dirname(name),{recursive:true});const fd=fs.openSync(name,'a+');fds.add(fd);return fd;}};
}
async function withDeadline(p) {
 let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('native wake deadline')),5000);})]);}finally{clearTimeout(timer);}
}
function nativeFixture(f) {
 let next,record=[],fatalCount=0;
 const runner=watchSlackCache({profile:f.root,minIntervalMs:60,debounceMs:20,drain:()=>({}),onResult:(_r,w)=>{record.push(w);if(next){next(w);next=null;}},onFatal:()=>fatalCount++});
 f.cleanups.push(()=>runner.stop());
 return {runner,record,fatal:()=>fatalCount,reply:()=>withDeadline(new Promise(ok=>next=ok))};
}
for(const rel of [level+'/000052.log',level+'/MANIFEST-000207',blob+'/1/00/17']){
 test('held before startup receives native writes before close: '+rel,async t=>{
  const f=heldFixture(t),fd=f.open(rel),v=nativeFixture(f);await v.reply();
  const wake=v.reply();fs.writeSync(fd,'after');fs.fsyncSync(fd);const r=await wake;
  assert.deepEqual(r.causes,['filesystem']);assert.ok(r.nativeSignals>=1);assert.equal(fs.fstatSync(fd).size,5);
  assert.equal(v.runner.status().observers,3);assert.equal(v.fatal(),0);
 });
}
for(const name of [level+'/000123.log',level+'/MANIFEST-000103',blob+'/2/00/18']){
 test('create and replace then receive held native writes: '+name,async t=>{
  const f=heldFixture(t),v=nativeFixture(f);await v.reply();const creation=v.reply(),first=f.open(name);await creation;
  assert.equal(v.runner.status().observers,3);await sleep(160);
  const old=v.reply();fs.writeSync(first,'old');fs.fsyncSync(first);await old;
  const moved=v.reply();fs.renameSync(f.path(name),join(f.base,'removed'));const second=f.open(name);await moved;await sleep(160);
  const start=v.record.length;
  fs.writeSync(first,'stale');fs.fsyncSync(first);await sleep(150);assert.equal(v.record.length,start);
  const current=v.reply();fs.writeSync(second,'current');fs.fsyncSync(second);await current;
  assert.equal(v.runner.status().observers,3);assert.equal(v.fatal(),0);
 });
}
test('topology discovery is bounded, in-place writes do not enumerate, saturated rotation sheds removed handles first',async t=>{
 const f=heldFixture(t),name=level+'/000001.log',fd=f.open(name);let opened=0,scans=0,wakes=0;
 const files=createSlackFileWatches({root:f.root,maxFiles:1,watch:(p,o,cb)=>{opened++;return fs.watch(p,o,cb);},
   openDir:p=>{scans++;return fs.opendirSync(p);},onChange:()=>wakes++,onFatal:()=>assert.fail()});
 f.cleanups.push(()=>files.close());files.refresh();assert.equal(opened,1);const initial=scans;await sleep(80);
 for(let i=0;i<50;i++){fs.writeSync(fd,'a');fs.fsyncSync(fd);}
 await sleep(70);assert.ok(wakes);files.refresh();assert.equal(scans,initial);
 fs.renameSync(f.path(name),join(f.base,'retired'));f.open(level+'/000002.log');
 files.hint(null);files.refresh();assert.equal(files.size(),1);assert.equal(opened,2);
 f.open(level+'/000003.log');files.hint(null);files.refresh();assert.equal(files.size(),1);assert.equal(files.partial(),true);
});
test('symlink dirs and path traversal never attach to outside file',async t=>{
 const f=heldFixture(t);fs.mkdirSync(dirname(f.path(level)),{recursive:true});
 fs.symlinkSync(f.base,f.path(level));let opened=0;
 const files=createSlackFileWatches({root:f.root,watch:()=>{opened++;throw Error('unexpected open');},onChange:()=>{},onFatal:()=>{}});
 f.cleanups.push(()=>files.close());assert.throws(()=>files.refresh(),/unsafe/);assert.equal(opened,0);
 files.hint(blob+'/../external');files.refresh();assert.equal(opened,0);
});
test('directory-enumeration limit bounds startup work',async t=>{
 const f=heldFixture(t);for(let i=0;i<8;i++)f.open(level+'/'+String(i).padStart(6,'0')+'.ldb');
 const files=createSlackFileWatches({root:f.root,maxEntries:4,onChange:()=>{},onFatal:()=>{}});
 f.cleanups.push(()=>files.close());files.refresh();assert.equal(files.partial(),true);assert.equal(files.size(),0);
});

test('a WAL discovered after saturation takes priority and over-limit blob inventory still permits capture',async t=>{
 const f=heldFixture(t),blobFile=blob+'/1/00/17';
 f.open(blobFile);
 let bound=[];
 const files=createSlackFileWatches({root:f.root,maxFiles:1,onChange:()=>{},onFatal:()=>{},watch:(p,...args)=>{bound.push(p);return fs.watch(p,...args);}});
 f.cleanups.push(()=>files.close());files.refresh();assert.equal(files.partial(),false);
 const wal=level+'/000009.log';f.open(wal);files.hint(wal);files.refresh();
 assert.equal(files.size(),1);assert.equal(files.partial(),true);
 assert.equal(fs.statSync(bound.at(-1)).ino,fs.statSync(f.path(wal)).ino);
 fs.unlinkSync(f.path(wal));files.hint(wal);files.refresh();assert.equal(files.size(),1);
 assert.equal(files.partial(),false);assert.equal(fs.statSync(bound.at(-1)).ino,fs.statSync(f.path(blobFile)).ino);
});
test('Darwin vnode attachment survives path swap and restore while watch is being registered', {skip:process.platform!=='darwin'},async t=>{
 const f=heldFixture(t),name=level+'/000009.log',live=f.path(name),save=join(f.base,'original'),fd=f.open(name);
 let wake,swapped=false;
 const files=createSlackFileWatches({root:f.root,onChange:()=>wake?.(),onFatal:()=>assert.fail(),watch:(p,...args)=>{
   fs.renameSync(live,save);fs.writeFileSync(live,'unrelated');
   try{const w=fs.watch(p,...args);swapped=true;return w;}finally{fs.renameSync(live,join(f.base,'other'));fs.renameSync(save,live);}
 }});
 f.cleanups.push(()=>files.close());files.refresh();assert.ok(swapped);await sleep(100);
 const signal=withDeadline(new Promise(ok=>wake=ok));fs.writeSync(fd,'real');fs.fsyncSync(fd);await signal;
});

test('large blob profile continues serving WAL events under the production descriptor budget',async t=>{
 const f=heldFixture(t),wal=level+'/000009.log',fd=f.open(wal);f.open(level+'/MANIFEST-000001');
 fs.mkdirSync(f.path(blob+'/1/00'),{recursive:true});
 for(let i=0;i<1025;i++)fs.writeFileSync(f.path(blob+'/1/00/'+i),'fixture');
 const v=nativeFixture(f);await v.reply();
 assert.equal(v.runner.status().coverageIncomplete,true);assert.equal(v.runner.status().observers,130);
 const result=v.reply();fs.writeSync(fd,'held');fs.fsyncSync(fd);assert.deepEqual((await result).causes,['filesystem']);
 assert.equal(v.fatal(),0);assert.equal(v.runner.status().stopped,false);
});
test('read-only decoding from watched leaves stays idle',async t=>{
 const f=heldFixture(t),log=level+'/000019.log',leaf=blob+'/1/00/10';f.open(log);f.open(leaf);
 const v=nativeFixture(f);await v.reply();await sleep(150);const start=v.record.length;
 for(let i=0;i<10;i++){fs.readFileSync(f.path(log));fs.readFileSync(f.path(leaf));}
 await sleep(400);assert.equal(v.record.length,start);assert.equal(v.runner.status().scheduled,false);
});

test('unavailable native inode namespace degrades direct coverage without stopping recursive capture',async t=>{
 const f=heldFixture(t);f.open(level+'/000077.log');
 let calls=0;const files=createSlackFileWatches({root:f.root,watch:()=>{calls++;throw Object.assign(Error('unavailable'),{code:'ENOTSUP'});},onChange:()=>{},onFatal:()=>assert.fail()});
 f.cleanups.push(()=>files.close());files.refresh();assert.equal(calls,1);assert.equal(files.partial(),true);assert.equal(files.size(),0);
});
test('rotation inside native registration retries only the changed file and retains the replacement',async t=>{
 const f=heldFixture(t),name=level+'/000102.log';f.open(name);let fd,opens=0,wake;
 const files=createSlackFileWatches({root:f.root,onChange:()=>wake?.(),onFatal:()=>assert.fail(),watch:(path,...args)=>{
  opens++;if(opens===1){fs.renameSync(f.path(name),join(f.base,'old'));fd=f.open(name);}
  return fs.watch(path,...args);
 }});
 f.cleanups.push(()=>files.close());files.refresh();assert.equal(opens,2);assert.equal(files.size(),1);assert.equal(files.partial(),false);
 await sleep(80);const result=withDeadline(new Promise(ok=>wake=ok));fs.writeSync(fd,'changed');fs.fsyncSync(fd);await result;
});

test('deleting the only unobserved blob restores native coverage at the descriptor limit', async t => {
  const f = heldFixture(t), directory = blob + '/1/00';
  fs.mkdirSync(f.path(directory), {recursive:true});
  const paths = Array.from({length:129}, (_, i) => f.path(join(directory, String(i))));
  for (const path of paths) fs.writeFileSync(path, '');
  const attached = new Set();
  let report;
  const until = predicate => withDeadline(new Promise(resolve => {
    report = () => { if (predicate()) { report = undefined; resolve(); } };
  }));
  const runner = watchSlackCache({
    profile:f.root, minIntervalMs:60, debounceMs:20, drain:() => ({}), onResult:() => report?.(),
    watch(path, options, callback) {
      const identity = fs.statSync(path);
      if (identity.isFile()) attached.add(identity.ino);
      return fs.watch(path, options, callback);
    },
  });
  f.cleanups.push(() => runner.stop());
  await until(() => runner.status().coverageIncomplete);
  const omitted = paths.filter(path => !attached.has(fs.statSync(path).ino));
  assert.equal(omitted.length, 1);
  const restored = until(() => !runner.status().coverageIncomplete);
  fs.unlinkSync(omitted[0]);
  await restored;
  assert.equal(runner.status().observers, 130);
});

for (const action of ['remove', 'attach']) {
  test('file-level EMFILE clears on causal ' + action + ' with no enumeration on observed writes', t => {
    const f = heldFixture(t), watched = blob + '/1/00/01', missed = blob + '/1/00/02';
    f.open(watched); f.open(missed);
    const unavailable = fs.statSync(f.path(missed)).ino;
    let fail = true, scans = 0;
    const files = createSlackFileWatches({
      root:f.root, onChange:() => {}, onFatal:() => assert.fail(),
      openDir:path => { scans++; return fs.opendirSync(path); },
      watch(path, options, callback) {
        if (fail && fs.statSync(path).ino === unavailable)
          throw Object.assign(new Error('fixture descriptor limit'), {code:'EMFILE'});
        return fs.watch(path, options, callback);
      },
    });
    f.cleanups.push(() => files.close());
    files.refresh();
    assert.equal(files.partial(), true);
    const initial = scans;
    for (let i = 0; i < 50; i++) { files.hint(watched); files.refresh(); }
    assert.equal(scans, initial);
    fail = false;
    if (action === 'remove') fs.unlinkSync(f.path(missed));
    files.hint(missed); files.refresh();
    assert.equal(files.partial(), false);
    assert.equal(files.size(), action === 'attach' ? 2 : 1);
    assert.equal(scans, 2 * initial);
  });
}

test('unproven missing names do not repeat an entry-limited inventory walk', t => {
  const f = heldFixture(t);
  for (let i = 0; i < 8; i++) f.open(level + '/' + i + '.ldb');
  let scans = 0;
  const files = createSlackFileWatches({
    root:f.root, maxEntries:3, openDir:path => { scans++; return fs.opendirSync(path); },
    onChange:() => {}, onFatal:() => assert.fail(),
  });
  f.cleanups.push(() => files.close());
  files.refresh();
  const initial = scans;
  assert.equal(files.partial(), true);
  for (let i = 0; i < 20; i++) { files.hint(level + '/' + i + '.log'); files.refresh(); }
  assert.equal(scans, initial);
  assert.equal(files.partial(), true);
});

test('LevelDB namespace changes can reveal a held WAL after entry-budget exhaustion', async t => {
  const f = heldFixture(t);
  fs.mkdirSync(f.path(level), {recursive:true});
  const tables = Array.from({length:24}, (_, i) => level + '/' + i + '.ldb');
  for (const name of tables) fs.writeFileSync(f.path(name), 'table');
  const wal = level + '/999999.log';
  const fd = f.open(wal);
  let directories = 0, resolveWake;
  const files = createSlackFileWatches({
    root:f.root, maxEntries:3,
    openDir(path) {
      directories++;
      // Put tables first so the initial inventory stops before reaching the WAL
      // on every filesystem. All entries and watches themselves are real.
      const entries = fs.readdirSync(path, {withFileTypes:true}).sort((a,b) =>
        Number(a.name.endsWith('.log')) - Number(b.name.endsWith('.log')));
      let index = 0;
      return {readSync:() => entries[index++] ?? null, closeSync() {}};
    },
    onChange:() => resolveWake?.(), onFatal:() => assert.fail('native observer failed'),
  });
  f.cleanups.push(() => files.close());
  files.refresh();
  assert.equal(files.partial(), true);
  assert.equal(files.size(), 0);
  const start = directories;
  fs.appendFileSync(f.path(tables[0]), 'content');
  for (let i = 0; i < 50; i++) { files.hint(tables[0]); files.refresh(); }
  assert.equal(directories, start);
  fs.unlinkSync(f.path(tables.pop()));
  files.hint(tables[0]); files.refresh();
  assert.equal(directories, start + 1);
  assert.equal(files.partial(), true);
  for (const name of tables) { fs.unlinkSync(f.path(name)); files.hint(name); }
  files.refresh();
  assert.equal(directories, start + 2);
  assert.equal(files.size(), 1);
  assert.equal(files.partial(), false);
  for (let i = 0; i < 50; i++) { files.hint(tables[0]); files.refresh(); }
  assert.equal(directories, start + 2);
  await sleep(60);
  const signal = withDeadline(new Promise(ok => { resolveWake = ok; }));
  fs.writeSync(fd, 'held');
  fs.fsyncSync(fd);
  await signal;
});

test('a newly discovered blob tree refills a held leaf watch after nested directory deletions', async t => {
  const f = heldFixture(t);
  let resolveWake;
  const watchers = createSlackFileWatches({
    root:f.root, maxEntries:4, onChange:() => resolveWake?.(), onFatal:() => assert.fail(),
    openDir(path) {
      const names = fs.readdirSync(path, {withFileTypes:true}).sort((a,b) => a.name.localeCompare(b.name));
      let index = 0;
      return {readSync:() => names[index++] ?? null, closeSync() {}};
    },
  });
  f.cleanups.push(() => watchers.close());
  watchers.refresh();
  assert.equal(watchers.partial(), false);
  const nested = blob + '/00';
  const dirs = Array.from({length:12}, (_,i) => nested + '/d' + i);
  for (const dir of dirs) fs.mkdirSync(f.path(dir), {recursive:true});
  const fd = f.open(nested + '/z-held');
  watchers.hint(blob);
  watchers.refresh();
  assert.equal(watchers.partial(), true);
  assert.equal(watchers.size(), 0);
  for (const dir of dirs) { fs.rmdirSync(f.path(dir)); watchers.hint(dir); }
  watchers.refresh();
  assert.equal(watchers.partial(), false);
  assert.equal(watchers.size(), 1);
  await sleep(60);
  const signal = withDeadline(new Promise(ok => { resolveWake = ok; }));
  fs.writeSync(fd, 'held');
  fs.fsyncSync(fd);
  await signal;
});

test('native partial progress stays paired across exhausted oversized retries and later recovery', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    if (calls === 1 || calls === 6) return {errors:0,appended:1};
    return {errors:1,oversized:1,appended:calls === 2 ? 2 : 0};
  }, { wallNow: () => calls * 1000 });
  await f.advance(0);
  f.observers[0].emitChange('change','IndexedDB');
  await f.advance(10000);
  const failed = f.runner.status();
  assert.equal(calls,5);
  assert.equal(failed.retryState,'exhausted');
  assert.deepEqual(failed.lastReconcile.causes,['retry']);
  assert.equal(failed.lastSourceProgress.at,2000);
  assert.equal(failed.lastSourceProgress.reconcile.sequence,2);
  assert.deepEqual(failed.lastSourceProgress.reconcile.causes,['filesystem']);
  assert.equal(failed.lastSourceProgress.reconcile.nativeSignals,1);
  assert.equal(failed.lastSourceProgress.reconcile.success,false);
  assert.equal(f.timers.size,0);
  f.observers[0].emitChange('change','IndexedDB');
  await f.advance(100);
  assert.equal(f.runner.status().lastSourceProgress.reconcile.success,true);
  assert.equal(f.runner.status().lastSourceProgress.at,6000);
  await f.runner.stop();
});
