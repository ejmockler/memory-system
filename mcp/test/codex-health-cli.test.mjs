import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,appendFile,rm,stat,readFile} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {eventHealthConfig,probeEventHealth,observeConnectorRunners} from '../lib/connectors/event-health.js';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<700;i++){const r=await fn();if(r)return r;await sleep(20);}throw Error('deadline');}
const msg=(role,text)=>JSON.stringify({type:'response_item',timestamp:'2026-11-21T00:00:00Z',payload:{type:'message',role,content:[{text}]}})+'\n';
test('actual CLI health binds before drains, observes progress without reads, stops and restarts',async()=>{
 const root=realpathSync(await mkdtemp(join(tmpdir(),'codex-cli-health-')));let child;
 const config=eventHealthConfig({source:'codex-cli',memoryRoot:root});
 try{
  for(const d of ['policy','storage/sources','ledgers','connectors','sessions'])await mkdir(join(root,d),{recursive:true});
  const f=join(root,'sessions/rollout-fixture.jsonl');await writeFile(f,JSON.stringify({type:'session_meta',payload:{id:'synthetic'}})+'\n'+msg('user','Explain the synthetic health fixture in detail.')+msg('assistant','The fixture confirms request-driven health without source reads.'));
  const env={PATH:process.env.PATH,HOME:root,MEMORY_ROOT:root,POLICY_BASE_DIR:join(root,'policy'),STORAGE_BASE_DIR:join(root,'storage'),LEDGERS_BASE_DIR:join(root,'ledgers'),CONNECTORS_BASE_DIR:join(root,'connectors'),CODEX_CLI_CONSENT_BASIS:'first_party',CODEX_CLI_SESSIONS_GLOB:join(root,'sessions/rollout-*.jsonl')};
  const launch=()=>{const p=spawn(process.execPath,[fileURLToPath(new URL('../lib/connectors/codex-cli.js',import.meta.url))],{env,stdio:['ignore','ignore','pipe']});p.stderr.resume();p.finished=new Promise(resolve=>p.once('close',(code,signal)=>resolve({code,signal})));return p;};
  child=launch();await until(async()=>{const h=await probeEventHealth(config);return h.outcome==='healthy_idle'&&h.lastSourceProgressAt&&h;});
  const cursor=join(root,'connectors/codex-cli/state.json');const before=await stat(cursor),bytes=await readFile(cursor);
  for(let i=0;i<5;i++)assert.equal((await probeEventHealth(config)).outcome,'healthy_idle');
  await sleep(1200);assert.equal((await stat(cursor)).mtimeMs,before.mtimeMs);assert.deepEqual(await readFile(cursor),bytes);
  const projected=await observeConnectorRunners([{source:'codex-cli',status:'stale'}],{memoryRoot:root});assert.equal(projected[0].status,'ok');
  await appendFile(f,msg('user','Describe the next synthetic filesystem event.')+msg('assistant','The watcher delivers the second synthetic turn after the native hint.'));
  await until(async()=>{const h=await probeEventHealth(config);return h.lastProgressReconcile?.causes?.includes('filesystem')&&h;});
  child.kill('SIGTERM');assert.deepEqual(await child.finished,{code:0,signal:null});child=null;
  assert.equal((await probeEventHealth(config)).outcome,'unreachable');
  child=launch();await until(async()=>(await probeEventHealth(config)).outcome==='healthy_idle');child.kill('SIGTERM');assert.equal((await child.finished).code,0);child=null;
 }finally{if(child){child.kill('SIGTERM');await child.finished;}await rm(root,{recursive:true,force:true});await rm(config.runtimeDir,{recursive:true,force:true});}
});
