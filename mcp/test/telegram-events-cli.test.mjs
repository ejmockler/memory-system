import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,statSync,rmSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {eventHealthConfig,probeEventHealth} from '../lib/connectors/event-health.js';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<400;i++){if(fn())return;await delay(10);}throw Error('CLI deadline');}
test('installed no-argument CLI mode drains once, stays quiet, accepts events and stops/restarts',async()=>{
 const root=mkdtempSync(join(tmpdir(),'tg-cli-proof-'));const env={...process.env};
 for(const [key,rel] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'})){env[key]=join(root,rel);mkdirSync(env[key],{recursive:true});}
 const staging=join(root,'staging');mkdirSync(staging);const file=join(staging,'telegram.jsonl');env.TELEGRAM_STAGING_FILE=file;
 const healthOptions=eventHealthConfig({memoryRoot:root,source:'telegram'});
 const cursor=join(root,'connectors/telegram/state.json');const row=n=>JSON.stringify({peer_type:'user',peer_id:123,message_id:n,ts:'2026-06-06T10:00:00.000Z',sender_id:123,text:'synthetic only',is_outgoing:false,is_self:false,raw:{}})+'\n';
 writeFileSync(file,row(1));let child,exit,errors='';
 const state=()=>{try{return JSON.parse(readFileSync(cursor,'utf8'));}catch{return {};}};
 function start(){child=spawn(process.execPath,[fileURLToPath(new URL('../lib/connectors/telegram.js',import.meta.url))],{env,stdio:['ignore','ignore','pipe']});child.stderr.on('data',b=>errors+=b);exit=new Promise(r=>child.once('exit',(code,signal)=>r({code,signal})));}
 async function stop(){child.kill('SIGTERM');const result=await Promise.race([exit,delay(2000).then(()=>{throw Error('shutdown deadline');})]);assert.equal(result.code,0);}
 try{
  start();await until(()=>state().staging_offset===row(1).length);await delay(400);const mtime=statSync(cursor).mtimeMs;await delay(500);assert.equal(statSync(cursor).mtimeMs,mtime);
  for(let i=0;i<5;i++){const h=await probeEventHealth(healthOptions);assert.equal(h.outcome,'healthy_idle');assert.deepEqual(h.lastProgressReconcile.causes,['startup']);}
  assert.equal(statSync(cursor).mtimeMs,mtime);
  appendFileSync(file,row(2));await until(()=>state().staging_offset===(row(1)+row(2)).length);const fresh=await probeEventHealth(healthOptions);assert.ok(fresh.lastProgressReconcile.causes.includes('filesystem'));assert.ok(fresh.lastProgressReconcile.nativeSignals>0);assert.equal(fresh.lastCursorProgressAt,Date.parse(state().last_cursor_advance_ts));
  appendFileSync(file,'\n');await until(()=>state().staging_offset===(row(1)+row(2)).length+1);const skipped=await probeEventHealth(healthOptions);assert.equal(skipped.lastCursorProgressAt,Date.parse(state().last_cursor_advance_ts));assert.equal(skipped.lastSourceProgressAt,fresh.lastSourceProgressAt);
  await stop();assert.equal((await probeEventHealth(healthOptions)).outcome,'unreachable');
  const ledger=join(root,'storage/sources/telegram.jsonl');const before=readFileSync(ledger);start();await until(()=>state().last_polled_ts);await delay(600);await stop();assert.deepEqual(readFileSync(ledger),before);assert.equal(errors,'');
 }finally{if(child?.exitCode===null)child.kill('SIGKILL');rmSync(root,{recursive:true,force:true});rmSync(healthOptions.runtimeDir,{recursive:true,force:true});}
});
