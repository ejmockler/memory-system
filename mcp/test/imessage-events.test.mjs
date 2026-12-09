import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, renameSync, writeFileSync, statSync, lstatSync, watch as nativeWatch } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const root = mkdtempSync(join(tmpdir(), 'imessage-events-'));
for (const [key, sub] of Object.entries({MEMORY_ROOT:'', POLICY_BASE_DIR:'policy', STORAGE_BASE_DIR:'storage', LEDGERS_BASE_DIR:'ledgers', CONNECTORS_BASE_DIR:'connectors'})) {
  process.env[key] = join(root, sub); mkdirSync(process.env[key], {recursive:true});
}
process.on('exit', () => rmSync(root, {recursive:true, force:true}));
const { IMessageConnector } = await import('../lib/connectors/imessage.js');
import {EventEmitter} from 'node:events';
import {watchSqliteInputs} from '../lib/connectors/sqlite-events.js';
let sequence=0;
function fixture(){const dir=join(root,`case-${++sequence}`);mkdirSync(dir);const dbPath=join(dir,'chat.db');const db=new DatabaseSync(dbPath);db.exec(readFileSync(new URL('./fixtures/imessage-fixture.sql',import.meta.url),'utf8'));db.close();return {dir,dbPath,sourceLedgerPath:join(dir,'rows.jsonl'),cursorPath:join(dir,'cursor.json')}}
function connector(e){return new IMessageConnector({...e,chatDbPath:e.dbPath,resolveContactNames:false})}
function rows(e){return existsSync(e.sourceLedgerPath)?readFileSync(e.sourceLedgerPath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]}
function insert(db,id){db.exec(`INSERT INTO message(ROWID,guid,text,is_from_me,handle_id,date,service) VALUES(${id},'event${id}','fixture',0,1,770000000,'iMessage')`)}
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

test('startup pages drain all rows without another hint and remain quiet; append gap retries same prefix',async()=>{
 const e=fixture(),c=connector(e),k=clock();let calls=0;const base=c.pollOnce.bind(c);c.pollOnce=opts=>{calls++;return base(opts)};
 const r=c.startWatching({limit:2,watcher:k});try{await k.advance(10000);assert.equal(rows(e).length,15);assert.equal(calls,8);await k.advance(60000);assert.equal(calls,8);assert.equal(k.tasks.size,0)}finally{await r.stop()}
 const e2=fixture(),c2=connector(e2),k2=clock();let fail=true;const append=c2.appendLedgerRow.bind(c2);c2.appendLedgerRow=async row=>{if(fail&&row.source_msg_id===c2._failedId){fail=false;throw Error('append')}return append(row)};
 const db=new DatabaseSync(e2.dbPath);c2._failedId=db.prepare('SELECT guid FROM message WHERE ROWID=2').get().guid;db.close();const r2=c2.startWatching({limit:2,watcher:k2});try{await k2.advance(25);assert.equal((await c2.readCursor()).last_message_rowid,1);await k2.advance(10000);assert.equal(rows(e2).length,15);assert.equal(new Set(rows(e2).map(x=>x.source_msg_id)).size,15);assert.equal(k2.tasks.size,0)}finally{await r2.stop()}
});
test('absent DB has finite retries; actual input hint resumes, unrelated sibling and SHM do not',async()=>{
 const e=fixture();renameSync(e.dbPath,e.dbPath+'.away');const c=connector(e),k=clock();let calls=0;const base=c.pollOnce.bind(c);c.pollOnce=opts=>{calls++;return base(opts)};const r=c.startWatching({watcher:k});try{await k.advance(20000);assert.equal(calls,4);assert.equal(r.status().retryState,'exhausted');assert.equal(k.tasks.size,0);k.watches[0].callback('change','chat.db-shm');k.watches[0].callback('rename','foreign');await k.advance(10000);assert.equal(calls,4);renameSync(e.dbPath+'.away',e.dbPath);k.watches[0].callback('rename','chat.db');await k.advance(25);assert.equal(rows(e).length,15);assert.equal(r.status().failures,0)}finally{await r.stop()}
});
test('additional file inputs use bounded direct watches and parent discovery without extra SQL idle polling',async()=>{
 const k=clock(),files=new Map([['/input/chat.db',1],['/prefs/dnd',2]]);let calls=0,stats=0;
 const stat=path=>{stats++;return files.has(path)?{isDirectory:()=>false,isFile:()=>true,isSymbolicLink:()=>false,dev:1,ino:files.get(path)}:{isDirectory:()=>true,isSymbolicLink:()=>false,dev:1,ino:5}};
 const r=watchSqliteInputs({dbPath:'/input/chat.db',additionalPaths:['/prefs/dnd'],drain:()=>{calls++;return {}},...k,stat});try{await k.advance(25);const w=k.watches.find(w=>w.path==='/prefs/dnd');assert.ok(w);const before=stats;for(let i=0;i<10000;i++)w.callback('change');assert.equal(stats,before);await k.advance(1000);assert.equal(calls,2);await k.advance(100000);assert.equal(calls,2);assert.equal(k.tasks.size,0)}finally{await r.stop()}assert.ok(k.watches.every(w=>w.closed));assert.throws(()=>watchSqliteInputs({dbPath:'/x',additionalPaths:Array(9).fill('/p'),drain(){}}),/invalid additional/)
});
test('zero/negative/fractional page limit refuses before any source work',async()=>{const c=connector(fixture());for(const limit of [0,-1,1.5])await assert.rejects(c.pollOnce({limit}),/positive integer/)});
test('health adapter observes completed cursor progress without source reads',async()=>{
 const {startObservedEventRunner,eventHealthConfig,probeEventHealth,observeConnectorRunners}=await import('../lib/connectors/event-health.js');const e=fixture(),c=connector(e),k=clock();let calls=0;
 const r=await startObservedEventRunner({source:'imessage',memoryRoot:root,drain:()=>{calls++;return c.pollOnce()},startRunner:callbacks=>c.startWatching({watcher:{...k,...callbacks}})});const cfg=eventHealthConfig({source:'imessage',memoryRoot:root});try{assert.equal(calls,0);assert.equal((await probeEventHealth(cfg)).watcherReady,true);await k.advance(25);const before=statSync(e.cursorPath).mtimeMs;for(let i=0;i<5;i++){const h=await probeEventHealth(cfg);assert.equal(h.outcome,'healthy_idle');assert.ok(h.lastCursorProgressAt>0)}assert.equal(calls,1);assert.equal(statSync(e.cursorPath).mtimeMs,before);assert.equal((await observeConnectorRunners([{source:'imessage',status:'stale'}],{memoryRoot:root}))[0].status,'ok')}finally{await r.stop();rmSync(cfg.runtimeDir,{recursive:true,force:true})}
});
test('held-open native WAL storm, quiet beyond rest, DB inode replacement, parent fatal and cleanup', {timeout:45000},async()=>{
 const e=fixture(),c=connector(e);let db=new DatabaseSync(e.dbPath);db.exec('PRAGMA journal_mode=WAL');let calls=0,active=0,maxActive=0,maxDrainMs=0,stats=0,fatal=0;const base=c.pollOnce.bind(c);c.pollOnce=async opts=>{calls++;maxActive=Math.max(maxActive,++active);const t=performance.now();try{return await base(opts)}finally{maxDrainMs=Math.max(maxDrainMs,performance.now()-t);active--}};
 const r=c.startWatching({limit:20,watcher:{stat:path=>{stats++;return lstatSync(path)},onFatal:()=>fatal++}});const start=performance.now(),cpu=process.cpuUsage();const wait=async pred=>{const end=Date.now()+10000;while(!pred()){if(Date.now()>end)throw Error('native deadline '+JSON.stringify({calls,count:rows(e).length,status:r.status()}));await new Promise(resolve=>setTimeout(resolve,10))}};
 try{await wait(()=>rows(e).length===15);await wait(()=>!r.status().active&&!r.status().scheduled);await new Promise(resolve=>setTimeout(resolve,1100));const initial=calls;for(let i=0;i<40;i++)insert(db,100+i);for(let i=0;i<160;i++)db.exec(`UPDATE message SET text='changed${i}' WHERE ROWID=100`);await wait(()=>rows(e).length===55);await wait(()=>!r.status().active&&!r.status().scheduled);const settled=calls;assert.ok(11000>9*maxDrainMs);await new Promise(resolve=>setTimeout(resolve,11000));assert.equal(calls,settled);assert.equal(maxActive,1);assert.ok(settled-initial<=5);
 db.close();const replaced=e.dbPath+'.next';const copy=new DatabaseSync(replaced);copy.exec(readFileSync(new URL('./fixtures/imessage-fixture.sql',import.meta.url),'utf8'));insert(copy,500);copy.close();renameSync(replaced,e.dbPath);await wait(()=>rows(e).length===56);assert.equal((await c.readCursor()).last_message_rowid,500);renameSync(e.dir,e.dir+'-moved');await wait(()=>fatal===1);await r.stop();assert.equal(r.status().observers,0);assert.equal(r.status().scheduled,false);console.log(JSON.stringify({nativeIMessage:{writes:200,stormDrains:settled-initial,statCalls:stats,idleMs:11000,idleDrains:0,maxActive,maxDrainMs,dbReplacement:true,parentFatal:fatal,observers:0,wallMs:performance.now()-start,cpu:process.cpuUsage(cpu)}}))
 }finally{try{db.close()}catch{}await r.stop()}
});
test('normal runForever entrypoint health readiness, restart dedup and SIGTERM cleanup', {timeout:20000},async()=>{
 const {spawn}=await import('node:child_process');const {eventHealthConfig,probeEventHealth}=await import('../lib/connectors/event-health.js');const e=fixture(),memoryRoot=join(e.dir,'memory');mkdirSync(memoryRoot);const script=join(e.dir,'run.mjs');writeFileSync(script,`import {IMessageConnector} from ${JSON.stringify(new URL('../lib/connectors/imessage.js',import.meta.url).href)};await new IMessageConnector(${JSON.stringify({chatDbPath:e.dbPath,sourceLedgerPath:e.sourceLedgerPath,cursorPath:e.cursorPath,resolveContactNames:false})}).runForever({limit:4});`);
 const env={...process.env,MEMORY_ROOT:memoryRoot,POLICY_BASE_DIR:join(memoryRoot,'policy'),STORAGE_BASE_DIR:join(memoryRoot,'storage'),LEDGERS_BASE_DIR:join(memoryRoot,'ledgers'),CONNECTORS_BASE_DIR:join(memoryRoot,'connectors')};const cfg=eventHealthConfig({source:'imessage',memoryRoot});let child,exited,stderr='';const launch=()=>{child=spawn(process.execPath,[script],{env,stdio:['ignore','ignore','pipe']});child.stderr.on('data',b=>stderr+=b);exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})))};const wait=async pred=>{const end=Date.now()+7000;while(!await pred()){if(Date.now()>end)throw Error('CLI deadline '+stderr);await new Promise(resolve=>setTimeout(resolve,20))}};const stop=async()=>{child.kill('SIGTERM');const result=await Promise.race([exited,new Promise((_,reject)=>setTimeout(()=>reject(Error('stop deadline')),3000).unref())]);assert.equal(result.code,0);assert.equal((await probeEventHealth(cfg)).outcome,'unreachable')};
 try{launch();await wait(async()=> (await probeEventHealth(cfg)).watcherReady);await wait(()=>rows(e).length===15);await wait(()=>existsSync(e.cursorPath)&&JSON.parse(readFileSync(e.cursorPath,'utf8')).last_message_rowid===15);const before=statSync(e.cursorPath).mtimeMs;for(let i=0;i<3;i++)assert.equal((await probeEventHealth(cfg)).watcherReady,true);assert.equal(statSync(e.cursorPath).mtimeMs,before);await stop();launch();await wait(async()=> (await probeEventHealth(cfg)).watcherReady);const db=new DatabaseSync(e.dbPath);try{insert(db,700);await wait(()=>rows(e).length===16)}finally{db.close()}assert.equal(new Set(rows(e).map(x=>x.source_msg_id)).size,16);await stop()}finally{if(child&&child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited}rmSync(cfg.runtimeDir,{recursive:true,force:true})}
});
