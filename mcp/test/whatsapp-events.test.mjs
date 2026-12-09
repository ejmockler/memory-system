// whatsapp-voice-connector.test.mjs — wa-voice-stt V3: STT wiring inside
// WhatsAppConnector.pollOnce (in-band + late path) and --backfill-voice.
//
// HERMETIC BY CONSTRUCTION (no daemon-activity skip, so it can never pass
// vacuously):
//   - every path is under one mkdtemp root: synthetic ChatStorage built from
//     fixtures/whatsapp-fixture.sql plus voice rows, a fake mediaRoot of dummy
//     .opus files, per-case ledger / cursor / tmp dirs, and a pause flag path;
//   - every connector gets explicit sourceLedgerPath / cursorPath / voice.*
//     paths, so it is correct even under `node --test --test-isolation=none`
//     where lib/config.js may already be cached by another file;
//   - the STT runner is an in-process fake that records its calls. The CLI
//     case points the real defaultPythonRunner at `node fake-stt.mjs` in the
//     tmp root, so no python and no real media is ever touched.
//
// Env is set, and the modules are imported, inside before() — node --test
// loads every file before it runs any test, so a top-level import here would
// pin lib/config.js to this root for sibling files in the same process.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  watch as nativeWatch,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = mkdtempSync(join(tmpdir(), "whatsapp-voice-conn-test-"));
const WHATSAPP_JS = fileURLToPath(new URL("../lib/connectors/whatsapp.js", import.meta.url));
const FIXTURE_SQL = fileURLToPath(new URL("./fixtures/whatsapp-fixture.sql", import.meta.url));

let WhatsAppConnector;
let V;
let stage0;
let DatabaseSync;

before(async () => {
  for (const d of ["policy", "ledgers", "storage/sources", "connectors"]) {
    mkdirSync(join(ROOT, d), { recursive: true });
  }
  process.env.MEMORY_ROOT = ROOT;
  process.env.POLICY_BASE_DIR = join(ROOT, "policy");
  process.env.STORAGE_BASE_DIR = join(ROOT, "storage");
  process.env.LEDGERS_BASE_DIR = join(ROOT, "ledgers");
  process.env.CONNECTORS_BASE_DIR = join(ROOT, "connectors");
  ({ WhatsAppConnector } = await import("../lib/connectors/whatsapp.js"));
  V = await import("../lib/connectors/whatsapp-voice.js");
  ({ stage0 } = await import("../lib/ingest/stage0/whatsapp.js"));
  ({ DatabaseSync } = await import("node:sqlite"));
});

after(() => {
  try { rmSync(ROOT, { recursive: true, force: true }); } catch {}
});

// ---------------------------------------------------------------------------
// Fixture: fixture.sql + ZMOVIEDURATION + voice rows.
//   Z_PK 9  voice-dm-1     inbound 1:1 voice   (second_party_dm)  5 s
//   Z_PK 10 voice-group-1  inbound group voice (third_party)      4 s
//   Z_PK 11 voice-dm-2     outbound 1:1 voice  (first_party)      3 s
//   Z_PK 12 text-after-voice inbound 1:1 text
// ---------------------------------------------------------------------------
const VOICE_IDS = ["voice-dm-1", "voice-dm-2"];

function voiceSql({ dm1Duration = 5 } = {}) {
  return `
ALTER TABLE ZWAMEDIAITEM ADD COLUMN ZMOVIEDURATION INTEGER;
INSERT INTO ZWAMEDIAITEM (Z_PK, ZMEDIALOCALPATH, ZTITLE, ZMOVIEDURATION)
  VALUES (10, 'Media/voice-dm-1.opus', NULL, ${Number(dm1Duration)});
INSERT INTO ZWAMEDIAITEM (Z_PK, ZMEDIALOCALPATH, ZTITLE, ZMOVIEDURATION)
  VALUES (11, 'Media/voice-group-1.opus', NULL, 4);
INSERT INTO ZWAMEDIAITEM (Z_PK, ZMEDIALOCALPATH, ZTITLE, ZMOVIEDURATION)
  VALUES (12, 'Media/voice-dm-2.opus', NULL, 3);
INSERT INTO ZWAMESSAGE
  (Z_PK, ZSTANZAID, ZTEXT, ZISFROMME, ZMESSAGETYPE, ZGROUPEVENTTYPE,
   ZCHATSESSION, ZPARENTMESSAGE, ZMESSAGEDATE, ZFROMJID, ZTOJID, ZMEDIAITEM)
  VALUES (9, 'voice-dm-1', NULL, 0, 3, 0, 1, NULL, 770000480.0,
          '1234567890@s.whatsapp.net', NULL, 10);
INSERT INTO ZWAMESSAGE
  (Z_PK, ZSTANZAID, ZTEXT, ZISFROMME, ZMESSAGETYPE, ZGROUPEVENTTYPE,
   ZCHATSESSION, ZPARENTMESSAGE, ZMESSAGEDATE, ZFROMJID, ZTOJID, ZMEDIAITEM,
   ZGROUPMEMBER)
  VALUES (10, 'voice-group-1', NULL, 0, 3, 0, 2, NULL, 770000540.0,
          '8888888888@s.whatsapp.net', 'group-1234@g.us', 11, 1);
INSERT INTO ZWAMESSAGE
  (Z_PK, ZSTANZAID, ZTEXT, ZISFROMME, ZMESSAGETYPE, ZGROUPEVENTTYPE,
   ZCHATSESSION, ZPARENTMESSAGE, ZMESSAGEDATE, ZFROMJID, ZTOJID, ZMEDIAITEM)
  VALUES (11, 'voice-dm-2', NULL, 1, 3, 0, 1, NULL, 770000600.0,
          NULL, '1234567890@s.whatsapp.net', 12);
INSERT INTO ZWAMESSAGE
  (Z_PK, ZSTANZAID, ZTEXT, ZISFROMME, ZMESSAGETYPE, ZGROUPEVENTTYPE,
   ZCHATSESSION, ZPARENTMESSAGE, ZMESSAGEDATE, ZFROMJID, ZTOJID, ZMEDIAITEM)
  VALUES (12, 'text-after-voice', 'plain text after the voice notes', 0, 0, 0, 1,
          NULL, 770000660.0, '1234567890@s.whatsapp.net', NULL, NULL);
`;
}

let caseSeq = 0;
function makeEnv(opts = {}) {
  caseSeq += 1;
  const dir = join(ROOT, `case-${caseSeq}`);
  mkdirSync(join(dir, "media", "Media"), { recursive: true });
  const dbPath = join(dir, "chatstorage.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(readFileSync(FIXTURE_SQL, "utf8"));
  db.exec(voiceSql(opts));
  if (typeof opts.extraSql === "string") db.exec(opts.extraSql);
  db.close();
  for (const name of ["voice-dm-1", "voice-group-1", "voice-dm-2", ...(opts.extraMedia || [])]) {
    writeFileSync(join(dir, "media", "Media", `${name}.opus`), Buffer.alloc(4000, 7));
  }
  return {
    dir,
    dbPath,
    mediaRoot: join(dir, "media"),
    flagPath: join(dir, "paused"),
    tmpDir: join(dir, "tmp-voice"),
    ledgerPath: join(dir, "whatsapp.jsonl"),
    cursorPath: join(dir, "state", "state.json"),
  };
}

// Fake runner: records every call; per-id behaviour via `plan`.
//   plan[id] = "throw" | "none" | {text, ...fields}; default = good transcript.
function makeRunner(plan = {}, hooks = {}) {
  const calls = [];
  const runner = async (jobs) => {
    calls.push(jobs.map((j) => ({ id: j.id, path: j.path, exists: existsSync(j.path) })));
    if (typeof hooks.beforeReturn === "function") hooks.beforeReturn(jobs);
    if (jobs.some((j) => plan[j.id] === "throw") || plan.__all === "throw") {
      throw new Error("fake runner failure");
    }
    const out = [];
    for (const j of jobs) {
      const p = plan[j.id];
      if (p === "none") continue;
      out.push({
        id: j.id,
        text: `hello ${j.id}`,
        language: "en",
        avg_logprob: -0.2,
        no_speech_prob: 0.01,
        compression_ratio: 1.2,
        duration_s: 4,
        ...(p && typeof p === "object" ? p : {}),
      });
    }
    return out;
  };
  return { runner, calls, ids: () => calls.flat().map((c) => c.id) };
}

function makeConn(env, { enabled = true, runner, now } = {}) {
  return new WhatsAppConnector({
    chatStoragePath: env.dbPath,
    sourceLedgerPath: env.ledgerPath,
    cursorPath: env.cursorPath,
    now,
    voice: {
      enabled,
      runner: runner || (async () => { throw new Error("runner must not be called"); }),
      mediaRoot: env.mediaRoot,
      tmpDir: env.tmpDir,
      flagPath: env.flagPath,
    },
  });
}

function readLedger(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
function readState(env) {
  return JSON.parse(readFileSync(env.cursorPath, "utf8"));
}
function stripVolatile(row) {
  const { id, checksum, ...rest } = row;
  return rest;
}
function byId(rows) {
  return Object.fromEntries(rows.map((r) => [r.source_msg_id, r]));
}
function tmpLeftovers(env) {
  return existsSync(env.tmpDir) ? readdirSync(env.tmpDir) : [];
}

// ---------------------------------------------------------------------------


import { EventEmitter } from "node:events";
import { watchWhatsAppInputs } from "../lib/connectors/whatsapp-events.js";

function clock() {
 let t=0,id=0; const tasks=new Map(), watches=[];
 const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
 return {get t(){return t}, watches, tasks,
  now:()=>t, epochNow:()=>Date.parse('2026-01-01T00:00:00Z')+t,
  setTimer:(fn,ms)=>{const n=++id;tasks.set(n,{fn,at:t+ms});return n},clearTimer:n=>tasks.delete(n),
  watch:(path,options,callback)=>{const w=new EventEmitter();w.path=path;w.callback=callback;w.closed=false;w.close=()=>w.closed=true;watches.push(w);return w},
  stat:()=>({isDirectory:()=>true,isSymbolicLink:()=>false,dev:1,ino:2}),
  async advance(ms){const end=t+ms;let n=0;while(true){const next=[...tasks].filter(([,v])=>v.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;if(++n>300)throw Error('timer runaway');t=next[1].at;tasks.delete(next[0]);next[1].fn();await flush()}t=end;await flush()},flush,
 };
}
function watchWith(k,drain,extra={}){return watchWhatsAppInputs({dbPath:'/fixture/db',mediaRoot:'/fixture/media',pauseFlag:'/fixture/pause',drain,...k,...extra})}
test('10000 WAL hints coalesce; serial dirty during drain, minimum spacing, quiet and cleanup',async()=>{
 const k=clock();let count=0,active=0,max=0,release;const r=watchWith(k,async()=>{count++;max=Math.max(max,++active);if(count===1)await new Promise(x=>release=x);active--;return {}});
 await k.advance(25);for(let i=0;i<10000;i++)k.watches[0].callback('change','db-wal');assert.equal(count,1);release();await k.flush();await k.advance(1000);assert.equal(count,2);assert.equal(max,1);await k.advance(60000);assert.equal(count,2);assert.equal(k.tasks.size,0);await r.stop();assert.ok(k.watches.every(w=>w.closed));
});
test('failure retries are finite; foreign siblings ignored, unknown names wake, stop clears timer',async()=>{
 const k=clock();let n=0;const r=watchWith(k,()=>{n++;return {errors:1}});await k.advance(20000);assert.equal(n,4);assert.equal(k.tasks.size,0);k.watches[0].callback('rename','unrelated');k.watches[0].callback('change','db-shm');await k.advance(2000);assert.equal(n,4);k.watches[0].callback('rename',null);await k.advance(25);assert.equal(n,5);await r.stop();assert.equal(k.tasks.size,0);
});
test('absolute durable deadline wakes once without recurring idle scan',async()=>{
 const k=clock();let n=0;const r=watchWith(k,()=>({retryAt:++n===1?k.epochNow()+5000:null}));assert.equal(r.status().nextScheduledAt,k.epochNow()+25);await k.advance(25);const due=k.epochNow()+5000;assert.equal(r.status().nextScheduledAt,due);await k.advance(1000);assert.equal(r.status().nextScheduledAt,due);await k.advance(4000);assert.equal(n,2);assert.equal(r.status().nextScheduledAt,null);await k.advance(100000);assert.equal(n,2);await r.stop();
});
test('attachment identity race fails closed',async()=>{
 const k=clock();let checks=0;assert.throws(()=>watchWith(k,()=>({}),{stat:path=>{checks++;return {isDirectory:()=>true,isSymbolicLink:()=>false,dev:1,ino:checks>3?9:2}}}),/root_changed/);assert.ok(k.watches.every(w=>w.closed));
});
test('SQLite pages drain without second event and append exception preserves contiguous restart cursor',async()=>{
 const e=makeEnv();const c=makeConn(e,{enabled:false});c.eventScheduling=true;
 const orig=c.appendLedgerRow.bind(c);let fail=true;c.appendLedgerRow=async row=>{if(fail&&row.source_msg_id==='voice-dm-1')throw Error('append');return orig(row)};
 let result;for(let i=0;i<10;i++){result=await c.pollOnce({limit:2});if(result.errors||!result.hasMore)break}assert.equal(result.errors,1);assert.equal((await c.readCursor()).last_zpk,8);fail=false;
 const d=makeConn(e,{enabled:false});d.eventScheduling=true;for(let i=0;i<10;i++){result=await d.pollOnce({limit:2});if(!result.hasMore)break}assert.equal((await d.readCursor()).last_zpk,12);assert.equal(readLedger(e.ledgerPath).length,12);assert.equal((await d.pollOnce()).appended,0);
});
test('voice retry deadline survives restart and unrelated hints cannot spend attempts early',async()=>{
 const e=makeEnv();let time=Date.parse('2026-01-01T00:00:00Z');const bad=makeRunner({__all:'throw'});const c=makeConn(e,{runner:bad.runner,now:()=>new Date(time).toISOString()});c.eventScheduling=true;
 const first=await c.pollOnce();assert.equal(bad.calls.length,1);const state=await c.readCursor();assert.equal(state.voice_pending[0].attempts,1);assert.equal(first.retryAt,time+120000);await c.pollOnce();assert.equal(bad.calls.length,1);
 const good=makeRunner();const d=makeConn(e,{runner:good.runner,now:()=>new Date(time).toISOString()});d.eventScheduling=true;await d.pollOnce();assert.equal(good.calls.length,0);time+=120000;await d.pollOnce();assert.equal(good.calls.length,1);assert.equal((await d.readCursor()).voice_pending.length,0);
});
test('paused jobs expire durably without STT or input timestamp advancement',async()=>{
 const e=makeEnv();let time=Date.parse('2026-01-01T00:00:00Z');writeFileSync(e.flagPath,'pause');const f=makeRunner();const c=makeConn(e,{runner:f.runner,now:()=>new Date(time).toISOString()});c.eventScheduling=true;let r=await c.pollOnce();const initial=await c.readCursor();assert.equal(f.calls.length,0);assert.equal(r.retryAt,time+72*3600000);time+=72*3600000;r=await c.pollOnce();const expired=await c.readCursor();assert.equal(expired.voice_pending.length,0);assert.equal(expired.voice_failed.length,2);assert.equal(expired.last_cursor_advance_ts,initial.last_cursor_advance_ts);assert.equal(f.calls.length,0);assert.equal(r.retryAt,null);
});
test('more than twenty ready pending voice jobs continue under batch caps without new input',async()=>{
 const e=makeEnv();const db=new DatabaseSync(e.dbPath);for(let i=0;i<25;i++){const id=100+i;db.exec(`INSERT INTO ZWAMEDIAITEM(Z_PK,ZMEDIALOCALPATH,ZMOVIEDURATION) VALUES(${id},'Media/extra${i}.opus',1); INSERT INTO ZWAMESSAGE(Z_PK,ZSTANZAID,ZISFROMME,ZMESSAGETYPE,ZCHATSESSION,ZMESSAGEDATE,ZMEDIAITEM) VALUES(${id},'extra${i}',0,3,1,770001000,${id});`);writeFileSync(join(e.mediaRoot,'Media',`extra${i}.opus`),Buffer.alloc(4000,7))}db.close();writeFileSync(e.flagPath,'pause');const f=makeRunner();const c=makeConn(e,{runner:f.runner});c.eventScheduling=true;await c.pollOnce();assert.equal((await c.readCursor()).voice_pending.length,27);unlinkSync(e.flagPath);let passes=0,r;do{r=await c.pollOnce();assert.ok(++passes<10)}while(r.hasMore);assert.equal((await c.readCursor()).voice_pending.length,0);assert.ok(passes>=2);assert.equal(new Set(f.ids()).size,27);
});

test('missing media root is covered from one parent; deeper missing ancestry refuses',async()=>{
 const k=clock();let n=0;const missing=path=>{if(path==='/fixture/media')throw Object.assign(Error('missing'),{code:'ENOENT'});return k.stat(path)};
 const r=watchWith(k,()=>{n++;return {}},{stat:missing});await k.advance(25);k.watches[2].callback('rename','media/new/deep.opus');await k.advance(1000);assert.equal(n,2);await r.stop();
 const q=clock();assert.throws(()=>watchWith(q,()=>({}),{stat:()=>{throw Object.assign(Error('missing'),{code:'ENOENT'})}}),/missing/);assert.ok(q.watches.every(w=>w.closed));
});
test('store UUID rebuild drains finite SQL recovery pages and keeps all message identities',async()=>{
 const e=makeEnv();const db=new DatabaseSync(e.dbPath);db.exec("CREATE TABLE Z_METADATA (Z_UUID TEXT); INSERT INTO Z_METADATA VALUES('replacement-store')");db.close();
 const c=makeConn(e,{enabled:false});c.eventScheduling=true;await c.writeCursor({last_zpk:100,last_message_date:769999000,store_uuid:'prior-store'});
 let n=0,r;do{r=await c.pollOnce({limit:3});assert.ok(++n<20);assert.equal(r.errors,0)}while(r.hasMore);
 const state=await c.readCursor();assert.equal(state.last_zpk,12);assert.equal(state.store_uuid,'replacement-store');assert.equal(state.recovery_after_zpk,undefined);assert.equal(new Set(readLedger(e.ledgerPath).map(x=>x.source_msg_id)).size,12);
});
test('late media readiness without SQL mutation completes pending jobs and preserves input cursor',async()=>{
 const e=makeEnv();unlinkSync(join(e.mediaRoot,'Media','voice-dm-1.opus'));unlinkSync(join(e.mediaRoot,'Media','voice-dm-2.opus'));
 const f=makeRunner();let time=Date.parse('2026-01-01T00:00:00Z');const c=makeConn(e,{runner:f.runner,now:()=>new Date(time).toISOString()});c.eventScheduling=true;
 await c.pollOnce();const before=await c.readCursor();assert.equal(before.voice_pending.length,2);assert.equal(f.calls.length,0);
 time+=1000;for(const id of VOICE_IDS)writeFileSync(join(e.mediaRoot,'Media',`${id}.opus`),Buffer.alloc(4000,7));const result=await c.pollOnce();const after=await c.readCursor();assert.equal(result.appended,2);assert.equal(after.last_appended_ts,new Date(time).toISOString());assert.equal(after.voice_pending.length,0);assert.equal(f.ids().length,2);assert.equal(after.last_zpk,before.last_zpk);assert.equal(after.last_cursor_advance_ts,before.last_cursor_advance_ts);
});
test('native WAL storm drains serially; idle, restart and parent replacement cleanup', {timeout:45000}, async()=>{
 const e=makeEnv();const db=new DatabaseSync(e.dbPath);db.exec('PRAGMA journal_mode=WAL');
 const c=makeConn(e,{enabled:false});let calls=0,active=0,maxActive=0,maxDrainMs=0,fatal=0;const base=c.pollOnce.bind(c);c.pollOnce=async opts=>{calls++;maxActive=Math.max(maxActive,++active);const t=performance.now();try{return await base(opts)}finally{maxDrainMs=Math.max(maxDrainMs,performance.now()-t);active--}};
 const wait=async(pred)=>{const end=Date.now()+12000;while(!pred()){if(Date.now()>end){console.log(JSON.stringify({timeout:{calls,rows:readLedger(e.ledgerPath).length,events,status:r.status()}}));throw Error('native timeout')}await new Promise(r=>setTimeout(r,10))}};
 let statCalls=0;const observedStat=path=>{statCalls++;return lstatSync(path)};
 const events={};const observedWatch=(path,opts,cb)=>nativeWatch(path,opts,(kind,name)=>{const key=String(name);events[key]=(events[key]||0)+1;cb(kind,name)});
 let r=c.startWatching({limit:10,watcher:{watch:observedWatch,stat:observedStat,onFatal:()=>fatal++}});const cpu=process.cpuUsage(),started=performance.now();
 try{
  await wait(()=>readLedger(e.ledgerPath).length===12);await new Promise(r=>setTimeout(r,1100));const initial=calls;
  for(let i=0;i<20;i++)db.exec(`INSERT INTO ZWAMESSAGE(Z_PK,ZSTANZAID,ZTEXT,ZISFROMME,ZMESSAGETYPE,ZCHATSESSION,ZMESSAGEDATE) VALUES(${100+i},'native${i}','fixture',0,0,1,770002000)`);
  for(let i=0;i<180;i++)db.exec(`UPDATE ZWAMESSAGE SET ZTEXT='fixture${i}' WHERE Z_PK=100`);
  await wait(()=>readLedger(e.ledgerPath).length===32);await wait(()=>!r.status().scheduled&&!r.status().active);const settled=calls;assert.ok(11000>9*maxDrainMs);await new Promise(r=>setTimeout(r,11000));console.log(JSON.stringify({nativeCut:{calls,settled,events,status:r.status()}}));assert.equal(calls,settled);assert.equal(r.status().scheduled,false);assert.equal(maxActive,1);assert.ok(settled-initial<=5);
  await r.stop();assert.equal(r.status().observers,0);r=c.startWatching({limit:10,watcher:{onFatal:()=>fatal++}});await wait(()=>calls>settled);db.exec("INSERT INTO ZWAMESSAGE(Z_PK,ZSTANZAID,ZTEXT,ZISFROMME,ZMESSAGETYPE,ZCHATSESSION,ZMESSAGEDATE) VALUES(400,'restart','fixture',0,0,1,770003000)");await wait(()=>readLedger(e.ledgerPath).length===33);
  db.close();renameSync(e.dir,e.dir+'-moved');await wait(()=>fatal===1);await r.stop();assert.equal(r.status().observers,0);assert.equal(r.status().scheduled,false);
  console.log(JSON.stringify({nativeWA:{writes:200,statCalls,stormDrains:settled-initial,idleMs:11000,idleDrains:0,maxActive,maxDrainMs,rows:33,restarted:true,parentReplacementFatal:fatal,wallMs:performance.now()-started,cpu:process.cpuUsage(cpu),observers:r.status().observers}}));
 }finally{try{db.close()}catch{}await r.stop()}
});

test('WhatsApp health binds before drain; probes do not read source and retain durable epoch deadline',async()=>{
 const {startObservedEventRunner,probeEventHealth,eventHealthConfig,observeConnectorRunners}=await import('../lib/connectors/event-health.js');
 const k=clock();let reads=0;const future=k.epochNow()+60000;
 const config=eventHealthConfig({source:'whatsapp',memoryRoot:ROOT});
 const r=await startObservedEventRunner({source:'whatsapp',memoryRoot:ROOT,startRunner:callbacks=>watchWith(k,()=>({}),callbacks),drain:()=>{reads++;return {appended:1,cursorProgressAt:k.epochNow(),retryAt:future}}});
 try {
  assert.equal(reads,0);const starting=await probeEventHealth(config);assert.equal(starting.watcherReady,true);await k.advance(25);assert.equal(reads,1);
  for(let i=0;i<5;i++){const health=await probeEventHealth(config);assert.equal(health.nextRetryAt,future);assert.equal(health.lastCursorProgressAt,k.epochNow());assert.equal(health.watcherReady,true)}
  assert.equal(reads,1);const entries=await observeConnectorRunners([{source:'whatsapp',status:'stale'}],{memoryRoot:ROOT});assert.equal(entries[0].status,'ok');assert.equal(entries[0].runner.nextRetryAt,future);
 }finally{await r.stop()}
 assert.equal((await probeEventHealth(config)).outcome,'unreachable');assert.equal(k.tasks.size,0);rmSync(config.runtimeDir,{recursive:true,force:true});
});

test('direct SQLite file slots rebind create/replace and ignore SHM without leaking old subscriptions',async()=>{
 const {createSqliteFileWatches}=await import('../lib/connectors/sqlite-file-watches.js');
 const existing=new Map([['/db',1]]),handles=[];let wakes=0,stats=0;
 const stat=path=>{stats++;if(!existing.has(path))throw Object.assign(Error('missing'),{code:'ENOENT'});return {dev:1,ino:existing.get(path),isFile:()=>true,isSymbolicLink:()=>false}};
 const files=createSqliteFileWatches({dbPath:'/db',stat,onChange:()=>wakes++,onFatal:()=>assert.fail('unexpected fatal'),watch:(path,opts,callback)=>{const w=new EventEmitter();Object.assign(w,{path,callback,closed:false,close(){this.closed=true}});handles.push(w);return w}});
 try{files.refresh();assert.equal(files.size(),1);existing.set('/db-wal',2);existing.set('/db-shm',3);files.refresh();assert.equal(files.size(),2);assert.ok(!handles.some(w=>w.path.endsWith('-shm')));const old=handles[1];const before=stats;for(let i=0;i<10000;i++)old.callback('change');assert.equal(stats,before);assert.equal(wakes,10000);existing.set('/db-wal',4);old.callback('rename');assert.ok(old.closed);assert.equal(files.size(),2);assert.equal(wakes,10001);existing.delete('/db-wal');files.refresh();assert.equal(files.size(),1)}finally{files.close()}
 assert.ok(handles.every(w=>w.closed));assert.equal(files.size(),0);
});

test('production runForever publishes health, observes private WAL and gracefully releases socket', {timeout:15000}, async()=>{
 const {spawn}=await import('node:child_process');const {eventHealthConfig,probeEventHealth}=await import('../lib/connectors/event-health.js');
 const e=makeEnv();const root=join(e.dir,'memory');mkdirSync(root,{recursive:true});
 const script=join(e.dir,'run.mjs');writeFileSync(script,`import {WhatsAppConnector} from ${JSON.stringify(new URL('../lib/connectors/whatsapp.js',import.meta.url).href)};await new WhatsAppConnector(${JSON.stringify({chatStoragePath:e.dbPath,sourceLedgerPath:e.ledgerPath,cursorPath:e.cursorPath,voice:{enabled:false}})}).runForever();`);
 const env={...process.env,MEMORY_ROOT:root,POLICY_BASE_DIR:join(root,'policy'),STORAGE_BASE_DIR:join(root,'storage'),LEDGERS_BASE_DIR:join(root,'ledgers'),CONNECTORS_BASE_DIR:join(root,'connectors')};
 const child=spawn(process.execPath,[script],{env,stdio:['ignore','pipe','pipe']});let errors='';child.stderr.on('data',b=>errors+=b);const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));const config=eventHealthConfig({source:'whatsapp',memoryRoot:root});
 const wait=async pred=>{const end=Date.now()+5000;while(!await pred()){if(Date.now()>end)throw Error('child timeout '+errors);await new Promise(r=>setTimeout(r,20))}};
 try{await wait(async()=> (await probeEventHealth(config)).watcherReady===true);await wait(()=>readLedger(e.ledgerPath).length===12);await wait(()=>existsSync(e.cursorPath)&&JSON.parse(readFileSync(e.cursorPath,'utf8')).last_zpk===12);const before=statSync(e.cursorPath).mtimeMs;for(let i=0;i<3;i++)assert.ok((await probeEventHealth(config)).watcherReady);assert.equal(statSync(e.cursorPath).mtimeMs,before);
 const db=new DatabaseSync(e.dbPath);db.exec('PRAGMA journal_mode=WAL');db.exec("INSERT INTO ZWAMESSAGE(Z_PK,ZSTANZAID,ZTEXT,ZISFROMME,ZMESSAGETYPE,ZCHATSESSION,ZMESSAGEDATE) VALUES(400,'child-wal','fixture',0,0,1,770003000)");await wait(()=>readLedger(e.ledgerPath).length===13);db.close();
 child.kill('SIGTERM');const result=await Promise.race([exited,new Promise((_,reject)=>setTimeout(()=>reject(Error('child stop timeout')),3000).unref())]);assert.equal(result.code,0);assert.equal((await probeEventHealth(config)).outcome,'unreachable');
 }finally{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited}rmSync(config.runtimeDir,{recursive:true,force:true})}
});


test('native late voice file delivery drains without another SQLite write', {timeout: 15000}, async () => {
  const env = makeEnv();
  const missing = VOICE_IDS.map(id => join(env.mediaRoot, 'Media', id + '.opus'));
  for (const path of missing) unlinkSync(path);
  const fixture = makeRunner();
  const connector = makeConn(env, {runner: fixture.runner});
  const initial = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  let passes = 0;
  const runner = connector.startWatching({watcher: {
    onResult(outcome) {
      if (++passes === 1) initial.resolve();
      else if (outcome.appended === 2) delivered.resolve();
    },
    onFatal(code) {
      initial.reject(new Error(code));
      delivered.reject(new Error(code));
    },
  }});
  try {
    await initial.promise;
    const before = await connector.readCursor();
    assert.equal(before.voice_pending.length, 2);
    assert.equal(fixture.calls.length, 0);
    // Missing media retains a durable expiry deadline. Let startup hints settle
    // and require that no retry can run during this test's delivery window.
    await new Promise(resolve => setTimeout(resolve, 1500));
    const quiet = runner.status();
    assert.equal(quiet.active, false);
    assert.equal(quiet.dirty, false);
    assert.ok(quiet.nextScheduledAt == null || quiet.nextScheduledAt > Date.now() + 15000);
    const database = statSync(env.dbPath);
    for (const path of missing) writeFileSync(path, Buffer.alloc(4000, 7));
    await delivered.promise;
    const after = await connector.readCursor();
    assert.deepEqual(fixture.ids().sort(), [...VOICE_IDS].sort());
    assert.equal(after.voice_pending.length, 0);
    assert.equal(after.last_zpk, before.last_zpk);
    assert.equal(after.last_cursor_advance_ts, before.last_cursor_advance_ts);
    assert.equal(statSync(env.dbPath).mtimeMs, database.mtimeMs);
    assert.ok(after.last_appended_ts >= before.last_appended_ts);
  } finally {
    await runner.stop();
  }
});

for (const reason of ['batch_cap', 'deferred', 'dedup_inband']) {
 test(`stale voice identity ${reason} exhausts finite event retries without losing pending work`, async () => {
  const e=makeEnv(); const k=clock(); const f=makeRunner();
  const c=makeConn(e,{runner:f.runner,now:()=>new Date(k.epochNow()).toISOString()});
  await c.writeCursor({last_zpk:12,voice_pending:[{zpk:9,stanza:'zpk:9',first_seen:new Date(k.epochNow()).toISOString(),attempts:0,reason}],voice_done:[],voice_failed:[]});
  let calls=0;const poll=c.pollOnce.bind(c);c.pollOnce=async opts=>{calls++;return poll(opts)};
  const r=c.startWatching({watcher:k});
  const settle=async()=>{for(let i=0;r.status().active&&i<2000;i++)await new Promise(resolve=>setTimeout(resolve,1));assert.equal(r.status().active,false)};
  try {
   for(let i=0;i<20;i++){await k.advance(1000);await settle()}
   assert.equal(calls,4,'startup plus three finite retries');
   const before=calls;await k.advance(60000);await settle();assert.equal(calls,before,'quiet without source events');
   const state=await c.readCursor();assert.equal(state.voice_pending[0].stanza,'zpk:9');assert.equal(state.voice_pending[0].attempts,0);assert.equal(state.voice_failed.length,0);assert.equal(f.calls.length,0);
   assert.ok(r.status().nextScheduledAt>k.epochNow()+60000,'only durable expiry remains');
   // A genuine source change restores the old identity; no retargeting occurs.
   const db=new DatabaseSync(e.dbPath);db.exec('UPDATE ZWAMESSAGE SET ZSTANZAID=NULL WHERE Z_PK=9');db.close();
   k.watches[0].callback('change','chatstorage.sqlite-wal');await k.advance(1000);await settle();
   assert.equal((await c.readCursor()).voice_pending.length,0);assert.equal(f.calls.length,1);
  } finally {await r.stop()}
  assert.equal(k.tasks.size,0);assert.ok(k.watches.every(w=>w.closed));
 });
}

test('stale identity cannot starve more than four voice batches or source pages', async () => {
 const e=makeEnv();const k=clock();const f=makeRunner();const db=new DatabaseSync(e.dbPath);
 const pending=[{zpk:9,stanza:'zpk:9',first_seen:new Date(k.epochNow()).toISOString(),attempts:0,reason:'batch_cap'}];
 for(let i=0;i<105;i++){const id=100+i;
  db.exec(`INSERT INTO ZWAMEDIAITEM(Z_PK,ZMEDIALOCALPATH,ZMOVIEDURATION) VALUES(${id},'Media/mixed${i}.opus',1); INSERT INTO ZWAMESSAGE(Z_PK,ZSTANZAID,ZISFROMME,ZMESSAGETYPE,ZCHATSESSION,ZMESSAGEDATE,ZMEDIAITEM) VALUES(${id},'mixed${i}',0,3,1,770001000,${id});`);
  writeFileSync(join(e.mediaRoot,'Media',`mixed${i}.opus`),Buffer.alloc(4000,7));
  pending.push({zpk:id,stanza:`mixed${i}`,first_seen:new Date(k.epochNow()).toISOString(),attempts:0,reason:'batch_cap'});
 }
 for(let i=0;i<12;i++)db.exec(`INSERT INTO ZWAMESSAGE(Z_PK,ZSTANZAID,ZTEXT,ZISFROMME,ZMESSAGETYPE,ZCHATSESSION,ZMESSAGEDATE) VALUES(${300+i},'page${i}','fixture',0,0,1,770002000)`);
 db.close();const c=makeConn(e,{runner:f.runner,now:()=>new Date(k.epochNow()).toISOString()});
 await c.writeCursor({last_zpk:204,voice_pending:pending});let calls=0,outputs=[];const poll=c.pollOnce.bind(c);c.pollOnce=async opts=>{calls++;const r=await poll(opts);outputs.push(r);return r};
 const r=c.startWatching({limit:2,watcher:k});const settle=async()=>{for(let i=0;r.status().active&&i<3000;i++)await new Promise(resolve=>setTimeout(resolve,1));assert.equal(r.status().active,false)};
 try {
  for(let i=0;i<180;i++){await k.advance(1000);await settle()}
  assert.equal((await c.readCursor()).last_zpk,311);assert.equal(new Set(f.ids()).size,105);assert.equal((await c.readCursor()).voice_pending.length,1);
  assert.equal(outputs.at(-1).hasMore,false);assert.equal(outputs.at(-1).retryable,true);
  const count=calls;await k.advance(60000);await settle();assert.equal(calls,count);
 }finally{await r.stop()}
 assert.equal(k.tasks.size,0);
});
