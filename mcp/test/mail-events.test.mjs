import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, renameSync, writeFileSync, statSync, lstatSync, watch as nativeWatch } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const root = mkdtempSync(join(tmpdir(), 'mail-events-'));
for (const [key, sub] of Object.entries({MEMORY_ROOT:'', POLICY_BASE_DIR:'policy', STORAGE_BASE_DIR:'storage', LEDGERS_BASE_DIR:'ledgers', CONNECTORS_BASE_DIR:'connectors'})) {
  process.env[key] = join(root, sub); mkdirSync(process.env[key], {recursive:true});
}
process.on('exit', () => rmSync(root, {recursive:true, force:true}));
const {MailConnector}=await import('../lib/connectors/mail.js');
import {EventEmitter} from 'node:events';
import {watchSqliteInputs} from '../lib/connectors/sqlite-events.js';
let sequence=0;
function fixture(){const dir=join(root,`case-${++sequence}`);mkdirSync(dir);const dbPath=join(dir,'Envelope Index');const db=new DatabaseSync(dbPath);db.exec(readFileSync(new URL('./fixtures/mail-fixture-sql.sql',import.meta.url),'utf8'));db.exec('DELETE FROM messages WHERE ROWID > 2');db.close();const bodies=join(dir,'bodies');mkdirSync(bodies);return {dir,bodies,dbPath,sourceLedgerPath:join(dir,'rows.jsonl'),cursorPath:join(dir,'cursor.json')}}
function connector(e,k){return new MailConnector({...e,envelopeIndexPath:e.dbPath,mailRoot:e.bodies,identityMapPath:join(e.dir,'identity.json'),...(k?{now:()=>new Date(k.epochNow()).toISOString()}: {})})}
function rows(e){return existsSync(e.sourceLedgerPath)?readFileSync(e.sourceLedgerPath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]}
function body(e,id){const raw='From: alice@example.com\nTo: bob@example.com\nSubject: Synthetic\n\nSynthetic body';writeFileSync(join(e.bodies,id+'.emlx'),Buffer.byteLength(raw)+'\n'+raw)}
function clock() {
 let t=0,id=0; const tasks=new Map(), watches=[];
 const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
 return {get t(){return t}, watches, tasks,
  now:()=>t, epochNow:()=>Date.parse('2026-01-01T00:00:00Z')+t,
  setTimer:(fn,ms)=>{const n=++id;tasks.set(n,{fn,at:t+ms});return n},clearTimer:n=>tasks.delete(n),
  watch:(path,options,callback)=>{const w=new EventEmitter();w.path=path;w.callback=callback;w.closed=false;w.close=()=>w.closed=true;watches.push(w);return w},
  stat:()=>({isDirectory:()=>true,isSymbolicLink:()=>false,dev:1,ino:2}),
  async advance(ms){const end=t+ms;let n=0;while(true){const next=[...tasks].filter(([,v])=>v.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;if(++n>300)throw Error('timer runaway');t=next[1].at;tasks.delete(next[0]);await next[1].fn();await flush()}t=end;await flush()},flush,
 };
}

test('event startup retains delayed body, pages backlog, schedules only durable pending deadline',async()=>{
 const e=fixture(),k=clock(),c=connector(e,k);body(e,'msg-2');let calls=0;const base=c.pollOnce.bind(c);c.pollOnce=o=>{calls++;return base(o)};const r=c.startWatching({limit:1,watcher:k});try{await k.advance(3000);assert.deepEqual(rows(e).map(x=>x.source_msg_id),['msg-2']);assert.equal((await c.readCursor()).last_message_rowid,2);assert.ok(r.status().durableRetryAt>k.epochNow());body(e,'msg-1');await k.advance(60000);assert.deepEqual(rows(e).map(x=>x.source_msg_id),['msg-2','msg-1']);assert.ok(rows(e).every(x=>x.raw_content.body_resolved));assert.equal(r.status().durableRetryAt,null);const n=calls;await k.advance(300000);assert.equal(calls,n);assert.equal(k.tasks.size,0)}finally{await r.stop()}
});
test('restart resumes persisted body deadline and append failure retains durable retry after immediate allowance',async()=>{
 const e=fixture(),k=clock(),c=connector(e,k);let r=c.startWatching({watcher:k});await k.advance(25);await r.stop();body(e,'msg-1');body(e,'msg-2');const c2=connector(e,k);const append=c2.appendLedgerRow.bind(c2);let failing=true;c2.appendLedgerRow=async row=>{if(failing)throw Error('append');return append(row)};r=c2.startWatching({watcher:k});try{await k.advance(70000);assert.equal(rows(e).length,0);assert.ok(r.status().durableRetryAt>k.epochNow());assert.equal(Object.keys((await c2.readCursor()).pending_mail_bodies).length,2);failing=false;await k.advance(60000);assert.equal(rows(e).length,2);assert.equal(new Set(rows(e).map(x=>x.source_msg_id)).size,2);assert.equal(k.tasks.size,0)}finally{await r.stop()}
});
test('source failure without durable obligation remains finite and SHM/foreign hints do not poll',async()=>{
 const e=fixture(),k=clock(),c=connector(e,k);renameSync(e.dbPath,e.dbPath+'.away');let calls=0;const base=c.pollOnce.bind(c);c.pollOnce=o=>{calls++;return base(o)};const r=c.startWatching({watcher:k});try{await k.advance(20000);assert.equal(calls,4);assert.equal(k.tasks.size,0);k.watches[0].callback('change','Envelope Index-shm');k.watches[0].callback('change','foreign');await k.advance(100000);assert.equal(calls,4);body(e,'msg-1');body(e,'msg-2');renameSync(e.dbPath+'.away',e.dbPath);k.watches[0].callback('rename','Envelope Index');await k.advance(25);assert.equal(rows(e).length,2)}finally{await r.stop()}
});
test('durable retry deadline survives errors after finite immediate retries; no obligation means no timer',async()=>{
 const k=clock();let calls=0;const r=watchSqliteInputs({dbPath:'/input/db',...k,drain:()=>{calls++;return {errors:1,retryAt:k.epochNow()+60000}}});try{await k.advance(15000);assert.equal(calls,4);assert.equal(r.status().durableRetryAt,Date.parse('2026-01-01T00:00:00Z')+67025);assert.ok(k.tasks.size);await k.advance(60000);assert.equal(calls,5)}finally{await r.stop()}assert.equal(k.tasks.size,0)
});
test('invalid page limits refuse; manual missing-body export stays metadata-first',async()=>{const e=fixture(),c=connector(e);for(const limit of [0,-1,1.5])await assert.rejects(c.pollOnce({limit}),/invalid Mail/);assert.equal((await c.runOnce()).appended,2);assert.ok(rows(e).every(x=>!x.raw_content.body_resolved))});
test('Mail health observes committed cursor and durable deadline without source reads',async()=>{
 const {startObservedEventRunner,eventHealthConfig,probeEventHealth,observeConnectorRunners}=await import('../lib/connectors/event-health.js');const e=fixture(),k=clock(),c=connector(e,k);let calls=0;const r=await startObservedEventRunner({source:'mail',memoryRoot:root,drain:()=>{calls++;return c.pollOnce()},startRunner:callbacks=>c.startWatching({watcher:{...k,...callbacks}})});const cfg=eventHealthConfig({source:'mail',memoryRoot:root});try{assert.equal(calls,0);await k.advance(25);const before=statSync(e.cursorPath).mtimeMs;for(let i=0;i<5;i++){const h=await probeEventHealth(cfg);assert.ok(h.lastCursorProgressAt>0);assert.equal(h.nextRetryAt,r.status().durableRetryAt)}assert.equal(calls,1);assert.equal(statSync(e.cursorPath).mtimeMs,before);assert.notEqual((await observeConnectorRunners([{source:'mail',status:'stale'}],{memoryRoot:root}))[0].runner.outcome,'unknown')}finally{await r.stop();rmSync(cfg.runtimeDir,{recursive:true,force:true})}
});
function insert(db,id){db.prepare('INSERT INTO messages(ROWID,document_id,sender,subject,date_received,mailbox) VALUES(?,?,1,1,1700000000,1)').run(id,'event-'+id)}
test('native held WAL commits, bounded storm, quiet beyond rest, replacement and root shutdown', {timeout:40000},async()=>{
 const e=fixture();body(e,'msg-1');body(e,'msg-2');const c=connector(e);let db=new DatabaseSync(e.dbPath);db.exec('PRAGMA journal_mode=WAL');let calls=0,stats=0,fatal=0,maxDrainMs=0,active=0,maxActive=0;const base=c.pollOnce.bind(c);c.pollOnce=async o=>{calls++;maxActive=Math.max(maxActive,++active);const start=performance.now();try{return await base(o)}finally{active--;maxDrainMs=Math.max(maxDrainMs,performance.now()-start)}};
 const published=[];const r=c.startWatching({limit:20,watcher:{onResult:(result,metadata)=>published.push({rows:result.appended,metadata}),stat:p=>{stats++;return lstatSync(p)},onFatal:()=>fatal++}});const cpu=process.cpuUsage(),started=performance.now();const wait=async pred=>{const end=Date.now()+10000;while(!pred()){if(Date.now()>end)throw Error('native deadline '+JSON.stringify({calls,rows:rows(e).length,status:r.status()}));await new Promise(resolve=>setTimeout(resolve,10))}};
 try{await wait(()=>rows(e).length===2);await wait(()=>!r.status().active&&!r.status().scheduled);await new Promise(resolve=>setTimeout(resolve,1100));const before=calls;const cutoff=published.length;for(let i=100;i<140;i++){body(e,'event-'+i);insert(db,i)}for(let i=0;i<160;i++)db.exec(`UPDATE messages SET read=${i%2} WHERE ROWID=100`);await wait(()=>rows(e).length===42);await wait(()=>!r.status().active&&!r.status().scheduled);
 const burst=published.slice(cutoff);
 assert.ok(burst.some(({rows,metadata})=>rows>0&&metadata.success&&metadata.causes.includes('filesystem')&&metadata.nativeSignals>0));
 assert.equal(burst.reduce((all,result)=>all+result.rows,0),40);
 assert.equal(r.status().lastSourceProgress.reconcile,burst.filter(result=>result.rows>0).at(-1).metadata);
 const settled=calls;assert.ok(11000>9*maxDrainMs);await new Promise(resolve=>setTimeout(resolve,11000));assert.equal(calls,settled);assert.equal(maxActive,1);assert.ok(settled-before<=5);db.close();const p=e.dbPath+'.new';const replacement=new DatabaseSync(p);replacement.exec(readFileSync(new URL('./fixtures/mail-fixture-sql.sql',import.meta.url),'utf8'));replacement.exec('DELETE FROM messages');insert(replacement,500);replacement.close();body(e,'event-500');renameSync(p,e.dbPath);await wait(()=>rows(e).length===43);renameSync(e.dir,e.dir+'-moved');await wait(()=>fatal===1);await r.stop();assert.equal(r.status().observers,0);assert.equal(r.status().scheduled,false);console.log(JSON.stringify({nativeMail:{writes:200,stormDrains:settled-before,statCalls:stats,maxDrainMs,maxActive,idleMs:11000,idleDrains:0,parentFatal:fatal,observers:0,cpu:process.cpuUsage(cpu),wallMs:performance.now()-started}}))}finally{try{db.close()}catch{}await r.stop()}
});
test('normal runForever uses health readiness, durable backlog, restart dedup and graceful signals',{timeout:15000},async()=>{
 const {spawn}=await import('node:child_process');const {eventHealthConfig,probeEventHealth}=await import('../lib/connectors/event-health.js');const e=fixture();body(e,'msg-1');body(e,'msg-2');const memoryRoot=join(e.dir,'memory');mkdirSync(memoryRoot);const script=join(e.dir,'run.mjs');writeFileSync(script,`import {MailConnector} from ${JSON.stringify(new URL('../lib/connectors/mail.js',import.meta.url).href)};await new MailConnector(${JSON.stringify({envelopeIndexPath:e.dbPath,mailRoot:e.bodies,identityMapPath:join(e.dir,'identity.json'),sourceLedgerPath:e.sourceLedgerPath,cursorPath:e.cursorPath})}).runForever({limit:1});`);const cfg=eventHealthConfig({source:'mail',memoryRoot});const env={...process.env,MEMORY_ROOT:memoryRoot,POLICY_BASE_DIR:join(memoryRoot,'policy'),STORAGE_BASE_DIR:join(memoryRoot,'storage'),LEDGERS_BASE_DIR:join(memoryRoot,'ledgers'),CONNECTORS_BASE_DIR:join(memoryRoot,'connectors')};let child,exited,stderr='';const launch=()=>{child=spawn(process.execPath,[script],{env,stdio:['ignore','ignore','pipe']});child.stderr.on('data',b=>stderr+=b);exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})))};const wait=async pred=>{const end=Date.now()+6000;while(!await pred()){if(Date.now()>end)throw Error('entrypoint timeout '+stderr);await new Promise(resolve=>setTimeout(resolve,20))}};const stop=async()=>{child.kill('SIGTERM');const result=await Promise.race([exited,new Promise((_,reject)=>setTimeout(()=>reject(Error('stop timeout')),3000).unref())]);assert.equal(result.code,0);assert.equal((await probeEventHealth(cfg)).outcome,'unreachable')};try{launch();await wait(async()=>(await probeEventHealth(cfg)).watcherReady);await wait(()=>rows(e).length===2);await wait(()=>existsSync(e.cursorPath)&&JSON.parse(readFileSync(e.cursorPath,'utf8')).last_message_rowid===2);const before=statSync(e.cursorPath).mtimeMs;for(let i=0;i<3;i++)assert.equal((await probeEventHealth(cfg)).watcherReady,true);assert.equal(statSync(e.cursorPath).mtimeMs,before);await stop();launch();await wait(async()=>(await probeEventHealth(cfg)).watcherReady);body(e,'event-700');const db=new DatabaseSync(e.dbPath);try{insert(db,700);await wait(()=>rows(e).length===3)}finally{db.close()}assert.equal(new Set(rows(e).map(x=>x.source_msg_id)).size,3);await stop()}finally{if(child&&child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited}rmSync(cfg.runtimeDir,{recursive:true,force:true})}
});

test('SQLite reconciliation pairs results with captured hints, timers, and failed partial writes', async () => {
  const k = clock(), completed = [], errors = [], results = [
    {appended:1, hasMore:true}, {appended:2, errors:1}, {appended:0},
    {appended:3, retryAt:k.epochNow()+100}, {appended:0}, {appended:4}
  ];
  const runner = watchSqliteInputs({...k, dbPath:'/input/db', debounceMs:0, minIntervalMs:0, retryMs:20,
    drain:()=>results.shift(), onResult:(result,meta)=>completed.push({result,meta}), onError:err=>errors.push(err)});
  const event = () => k.watches[0].callback('change','db-wal');
  try {
    // The run continues once without a native signal and fails after appending.
    await k.advance(0);
    assert.deepEqual(completed.map(x=>x.meta.causes),[['startup']]);
    const partial = runner.status().lastSourceProgress;
    assert.deepEqual(partial.reconcile,{sequence:2, causes:['continuation'],nativeSignals:0,success:false,durationMs:0});
    await k.advance(20);
    assert.deepEqual(completed.at(-1).meta.causes,['retry']);
    assert.equal(runner.status().lastSourceProgress,partial);
    runner.wake('filesystem'); await k.advance(0);
    assert.deepEqual(completed.at(-1).meta.causes,[]);assert.equal(completed.at(-1).meta.nativeSignals,0);
    await k.advance(80);
    assert.deepEqual(completed.at(-1).meta.causes,['retry']);
    event();event();runner.wake();await k.advance(0);
    assert.deepEqual(completed.at(-1).meta.causes,['filesystem']);assert.equal(completed.at(-1).meta.nativeSignals,2);
    assert.equal(runner.status().lastSourceProgress.reconcile,completed.at(-1).meta);
    assert.equal(errors.length,1);assert.equal(k.tasks.size,0);
  } finally {await runner.stop();}
});

test('SQLite hint arriving inside a running drain belongs to its successor', async () => {
  const k=clock(), observed=[]; let resolveFirst;
  const first=new Promise(r=>{resolveFirst=r});
  const runner=watchSqliteInputs({...k,dbPath:'/input/db',debounceMs:0,minIntervalMs:0,
    drain:()=>observed.length?{}:first,onResult:(r,m)=>observed.push(m)});
  try{
    const task=k.advance(0);await k.flush();
    assert.equal(runner.status().active,true);assert.equal(runner.status().lastReconcile,null);
    for(let n=0;n<3;n++)k.watches[0].callback('change','db');
    resolveFirst({appended:1,hasMore:true});await task;
    assert.deepEqual(observed.map(r=>[r.sequence,[...r.causes].sort(),r.nativeSignals]),[[1,['startup'],0],[2,['continuation','filesystem'],3]]);
    assert.equal(runner.status().lastSourceProgress.reconcile,observed[0]);
  } finally {await runner.stop();}
});
