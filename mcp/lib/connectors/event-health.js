// Request-driven runner observation. This module never reads source/cursor data.
import { EVENT_RUNNER_SOURCES, projectTaskFailures } from './task-failures.js';
export { EVENT_RUNNER_SOURCES };
// Downstream workers have resident health endpoints but no capture ledger.
export const EVENT_RUNNERS = Object.freeze([...EVENT_RUNNER_SOURCES, 'watermark', 'reembed']);
import * as fs from 'node:fs';
import * as net from 'node:net';
import {createHash, randomUUID} from 'node:crypto';
import {join, resolve} from 'node:path';
export const LIMITS = Object.freeze({requestBytes:512,responseBytes:2048,clients:8,deadlineMs:500,admissionsPerSecond:20});
const hash = x => createHash('sha256').update(x).digest('hex');
const fail = code => Object.assign(new Error(code), {code});
const deps = d => ({fs,net,now:Date.now,uuid:randomUUID,setTimer:setTimeout,clearTimer:clearTimeout,uid:process.getuid(),platform:process.platform,...d});
const same = (a,b) => a.dev===b.dev && a.ino===b.ino && a.uid===b.uid && a.mode===b.mode;
function names({source,rootId,runtimeDir}) {
 if(!/^[a-z][a-z0-9_-]{0,31}$/.test(source)||typeof rootId!=='string'||rootId.length<1||rootId.length>128)throw fail('invalid_identity');
 const base=join(resolve(runtimeDir),hash(rootId+'\0'+source).slice(0,24));
 if(Buffer.byteLength(base+'.sock')>100)throw fail('endpoint_path_too_long');
 return {endpoint:base+'.sock',guard:base+'.guard'};
}
export function eventHealthConfig({memoryRoot,source}) {
 const rootId=hash(resolve(memoryRoot));
 return {source,rootId,runtimeDir:join(fs.realpathSync('/tmp'),`mh-${process.getuid()}-${rootId.slice(0,12)}`)};
}
function privateDir(path,d,create=false) {
 if(create){try{d.fs.mkdirSync(path,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}}
 const st=d.fs.lstatSync(path);
 if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==d.uid||(st.mode&0o777)!==0o700)throw fail('unsafe_runtime_directory');
 return st;
}
function guard(path,d) {
 let fd;try{fd=d.fs.openSync(path,'wx',0o600);}catch{throw fail('ownership_busy');}
 const identity=d.fs.fstatSync(fd);
 return ()=>{try{if(!same(identity,d.fs.lstatSync(path)))throw fail('guard_identity_changed');d.fs.unlinkSync(path);}finally{d.fs.closeSync(fd);}};
}
// Darwin takes the exclusive flock atomically with open. Node exposes other
// open(2) flags through fs.constants but omits Darwin's O_EXLOCK.
const DARWIN_O_EXLOCK = 0x20;
function acquireHealthGuard(path, d) {
 if (d.platform !== 'darwin') return guard(path, d);
 const lease = path + '.lease';
 const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW |
   fs.constants.O_NONBLOCK | DARWIN_O_EXLOCK;
 let fd;
 try { fd = d.fs.openSync(lease, flags, 0o600); }
 catch (error) {
  if (['EAGAIN','EWOULDBLOCK'].includes(error.code)) throw fail('ownership_busy');
  throw error;
 }
 try {
  const identity = d.fs.fstatSync(fd);
  if (!identity.isFile() || identity.uid !== d.uid || (identity.mode & 0o777) !== 0o600 ||
      !same(identity, d.fs.lstatSync(lease))) throw fail('unsafe_guard');
  // Older owners take this same transient path with O_EXCL. A link to our
  // exact locked inode is recoverable after its previous process exited.
  let recovered = false;
  try { d.fs.linkSync(lease, path); }
  catch (error) {
   if (error.code !== 'EEXIST') throw error;
   if (!same(identity, d.fs.lstatSync(path))) throw fail('ownership_busy');
   recovered = true;
  }
  const release = () => {
   try {
    if (!same(identity, d.fs.lstatSync(path))) throw fail('guard_identity_changed');
    d.fs.unlinkSync(path);
   } finally { d.fs.closeSync(fd); }
  };
  release.recovered = recovered;
  return release;
 } catch (error) { d.fs.closeSync(fd); throw error; }
}
function socketIdentity(path,d,allowPreChmod=false) {
 const st=d.fs.lstatSync(path);
 if(!st.isSocket()||st.isSymbolicLink()||st.uid!==d.uid||(!allowPreChmod && (st.mode&0o777)!==0o600))throw fail('unsafe_endpoint');
 return st;
}
function connectionState(endpoint,d) {
 return new Promise(resolve=>{
  const socket=d.net.createConnection(endpoint);let done=false;
  const finish=value=>{if(done)return;done=true;d.clearTimer(timer);socket.destroy();resolve(value);};
  const timer=d.setTimer(()=>finish('ambiguous'),LIMITS.deadlineMs);
  socket.once('connect',()=>finish('alive'));
  socket.once('error',e=>finish(e.code==='ECONNREFUSED'?'refused':'ambiguous'));
 });
}
const timestamp=n=>Number.isFinite(n)&&n>=0?n:null;
const count=n=>Number.isSafeInteger(n)&&n>=0?Math.min(n,1000000):0;
function reconcileMetadata(value) {
 if(!value || !Number.isSafeInteger(value.sequence))return null;
 return {sequence:count(value.sequence),causes:['startup','filesystem','retry','continuation'].filter(c=>Array.isArray(value.causes)&&value.causes.includes(c)),
  nativeSignals:count(value.nativeSignals),success:value.success===true,durationMs:timestamp(value.durationMs)};
}
export function projectStatus(value) {
 const s=value||{};
 const runState=['starting','ready','stopping','stopped'].includes(s.runState)?s.runState:'starting';
 const watcherReady=s.watcherReady===true;
 const watcherError=['none','observer_failed','coverage_incomplete'].includes(s.watcherError)?s.watcherError:'coverage_incomplete';
 const failures=count(s.consecutiveFailures);
 const running=s.running===true,pending=s.pending===true;
 const outcome=runState!=='ready'||!watcherReady||watcherError!=='none'?'watch_degraded':
  running?'running':s.backoff===true?'backoff':failures>0?'reconcile_failed':pending?'running':'healthy_idle';
 return {runState,watcherReady,watcherCount:count(s.watcherCount),watcherError,running,pending,backoff:s.backoff===true,
  ...projectTaskFailures(s.taskFailures, s.omittedTaskFailures),
  nextRetryAt:timestamp(s.nextRetryAt),nextScheduledAt:timestamp(s.nextScheduledAt),
  retryState:['none','scheduled','event_pending','exhausted'].includes(s.retryState)?s.retryState:'none',consecutiveFailures:failures,
  lastSuccessfulReconcileAt:timestamp(s.lastSuccessfulReconcileAt),lastSourceProgressAt:timestamp(s.lastSourceProgressAt),
  lastCursorProgressAt:timestamp(s.lastCursorProgressAt),lastReconcile:reconcileMetadata(s.lastReconcile),
  lastProgressReconcile:reconcileMetadata(s.lastProgressReconcile),outcome};
}
export async function startEventHealth(options) {
 const {source,rootId,runtimeDir,getStatus}=options,d=deps(options.dependencies);
 if(typeof getStatus!=='function')throw fail('status_required');
 const {endpoint,guard:guardPath}=names(options);
 const dirIdentity=privateDir(runtimeDir,d,true),release=acquireHealthGuard(guardPath,d);
 let server,identity,closed=false,closing=null,stopping=false;
 const clients=new Set();let windowStart=d.now(),admissions=0;
 const instanceId=d.uuid(),startedAt=d.now();
 const checkDir=()=>{if(!same(dirIdentity,privateDir(runtimeDir,d)))throw fail('runtime_identity_changed');};
 try {
  let old;try{old=socketIdentity(endpoint,d,release.recovered);}catch(e){if(e.code!=='ENOENT')throw e;}
  if(old){
   const state=await connectionState(endpoint,d);
   if(state!=='refused')throw fail(state==='alive'?'duplicate_owner':'ambiguous_owner');
   checkDir();if(!same(old,socketIdentity(endpoint,d,release.recovered)))throw fail('endpoint_identity_changed');
   // All cooperating start/close paths hold this non-reclaimed guard.
   d.fs.unlinkSync(endpoint);
  }
  server=d.net.createServer(socket=>{
   if(stopping||clients.size>=LIMITS.clients){socket.destroy();return;}
   const now=d.now();if(now-windowStart>=1000){windowStart=now;admissions=0;}
   if(admissions>=LIMITS.admissionsPerSecond){socket.destroy();return;}admissions++;
   clients.add(socket);let bytes=0,buffer='',handled=false;
   const timer=d.setTimer(()=>socket.destroy(),LIMITS.deadlineMs);
   socket.once('close',()=>{d.clearTimer(timer);clients.delete(socket);});socket.on('error',()=>{});
   socket.on('data',chunk=>{
    if(handled)return;bytes+=chunk.length;
    if(bytes>LIMITS.requestBytes){handled=true;socket.destroy();return;}
    buffer+=chunk.toString('utf8');if(!buffer.includes('\n'))return;handled=true;
    try{
     const request=JSON.parse(buffer);
     if(Object.keys(request).sort().join(',')!=='nonce,rootId,schema,source'||request.schema!==1||
      request.source!==source||request.rootId!==rootId||typeof request.nonce!=='string'||!/^[a-f0-9-]{16,64}$/.test(request.nonce))throw fail('invalid_request');
     const status=projectStatus(getStatus());
     if(stopping){status.runState='stopping';status.outcome='watch_degraded';}
     const response=JSON.stringify({schema:1,source,rootId,nonce:request.nonce,instanceId,pid:process.pid,startedAt,...status})+'\n';
     if(Buffer.byteLength(response)>LIMITS.responseBytes)throw fail('response_limit');
     socket.end(response);
    }catch{socket.destroy();}
   });
  });
  server.maxConnections=LIMITS.clients;
  await new Promise((resolve,reject)=>{const error=e=>{server.off('listening',ready);reject(e);};const ready=()=>{server.off('error',error);resolve();};server.once('error',error);server.once('listening',ready);server.listen(endpoint);});
  d.fs.chmodSync(endpoint,0o600);identity=socketIdentity(endpoint,d);checkDir();
  // Late server failure is observable and cannot leave health looking ready.
  server.on('error',()=>{stopping=true;});
 }catch(e){
  for(const client of clients)client.destroy();
  if(server?.listening)await new Promise(resolve=>server.close(resolve));
  throw e;
 }finally{release();}
 return {endpoint,instanceId,
  close(){
   if(closed)return Promise.resolve();if(closing)return closing;stopping=true;
   closing=(async()=>{
    checkDir();const unlock=acquireHealthGuard(guardPath,d);
    try{
     if(!same(identity,socketIdentity(endpoint,d)))throw fail('endpoint_identity_changed');
     for(const client of clients)client.destroy();
     await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
     // Node removes its socket as part of close, under the same guard.
     try{const remaining=socketIdentity(endpoint,d);if(!same(identity,remaining))throw fail('endpoint_identity_changed');d.fs.unlinkSync(endpoint);}catch(e){if(e.code!=='ENOENT')throw e;}
     closed=true;
    }finally{unlock();}
   })();closing.catch(()=>{closing=null;});return closing;
  }};
}
export async function probeEventHealth(options) {
 const d=deps(options.dependencies),{source,rootId,expectedInstanceId}=options;
 const {endpoint}=names(options),nonce=d.uuid();
 const timeoutMs=options.timeoutMs??LIMITS.deadlineMs;
 if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>5000)throw fail('invalid_timeout');
 try{privateDir(options.runtimeDir,d);socketIdentity(endpoint,d);}catch{return {outcome:'unreachable',reason:'endpoint_unavailable'};}
 return new Promise(resolve=>{
  let done=false,bytes=0,buffer='';const socket=d.net.createConnection(endpoint);
  const finish=result=>{if(done)return;done=true;d.clearTimer(timer);socket.destroy();resolve(result);};
  const timer=d.setTimer(()=>finish({outcome:'unreachable',reason:'timeout'}),timeoutMs);
  socket.once('connect',()=>socket.write(JSON.stringify({schema:1,source,rootId,nonce})+'\n'));
  socket.on('error',()=>finish({outcome:'unreachable',reason:'connection_failed'}));
  socket.on('end',()=>{if(!done)finish({outcome:'unreachable',reason:'incomplete_response'});});
  socket.on('data',chunk=>{
   bytes+=chunk.length;if(bytes>LIMITS.responseBytes)return finish({outcome:'unreachable',reason:'response_limit'});
   buffer+=chunk.toString('utf8');if(!buffer.includes('\n'))return;
   try{
    const value=JSON.parse(buffer);
    if(value.schema!==1||value.source!==source||value.rootId!==rootId||value.nonce!==nonce||
     typeof value.instanceId!=='string'||value.instanceId.length>64||
     (expectedInstanceId&&value.instanceId!==expectedInstanceId))throw fail('identity_mismatch');
    const projection=projectStatus(value);
    if(value.outcome!==projection.outcome)throw fail('invalid_outcome');
    finish({schema:1,source,rootId,instanceId:value.instanceId,pid:count(value.pid),startedAt:timestamp(value.startedAt),...projection});
   }catch{finish({outcome:'unreachable',reason:'invalid_response'});}
  });
 });
}

// Producer bridge: observations come only from completed drains and public
// in-memory watcher state. Health probes never call drain or read a cursor.
export async function startObservedEventRunner({source,memoryRoot,startRunner,drain,
 isFailure=result=>Boolean(result?.errors),onResult=()=>{},onError=()=>{},onFatal=()=>{},healthOptions={}}) {
 let runner,stopping=false,lastSuccessfulReconcileAt=null,lastSourceProgressAt=null,lastCursorProgressAt=null,failures=0,lastProgressReconcile=null;
 const health=await startEventHealth({...eventHealthConfig({source,memoryRoot}),...healthOptions,getStatus:()=>{
  const s=runner?.status();
  const paired=s && Object.hasOwn(s,"lastSourceProgress");
  return {runState:stopping?'stopping':s?'ready':'starting',watcherReady:Boolean(s&&!s.stopped&&s.observers>0),
   watcherCount:s?.observers??0,watcherError:s?.stopped?'observer_failed':s&&!s.coverageIncomplete?'none':'coverage_incomplete',
   running:s?.active===true,pending:s?.dirty===true||s?.scheduled===true,backoff:failures>0&&s?.scheduled===true,
   consecutiveFailures:Math.max(failures,count(s?.failedSurfaces)),nextRetryAt:timestamp(s?.durableRetryAt),nextScheduledAt:s?.nextScheduledAt??null,retryState:s?.retryState??'none',lastSuccessfulReconcileAt,lastSourceProgressAt:paired?s.lastSourceProgress?.at:lastSourceProgressAt,lastCursorProgressAt,lastReconcile:s?.lastReconcile,lastProgressReconcile:paired?s.lastSourceProgress?.reconcile:lastProgressReconcile};
 }});
 let closing;
 const stop=()=>closing??=(async()=>{stopping=true;await runner?.stop();await health.close();})();
 try{
  runner=startRunner({drain:async(...args)=>{
   try{const result=await drain(...args);if(isFailure(result)){failures++;}else{failures=0;lastSuccessfulReconcileAt=Date.now();}if(result?.appended>0)lastSourceProgressAt=Date.now();
    if(timestamp(result?.cursorProgressAt)!==null)lastCursorProgressAt=result.cursorProgressAt;return result;}catch(e){failures++;throw e;}
  },onResult:(result,metadata)=>{if(result?.appended>0)lastProgressReconcile=metadata;onResult(result,metadata);},onError,onFatal:code=>{stopping=true;void stop().then(()=>onFatal(code),()=>onFatal('health_cleanup_failed'));}});
 }catch(e){await health.close();throw e;}
 return {stop,status:()=>runner.status(),endpoint:health.endpoint,instanceId:health.instanceId};
}

export async function observeConnectorRunners(entries,{memoryRoot,probe=probeEventHealth}={}) {
 return Promise.all(entries.map(async entry=>{
  const source_status=entry.status;
  if(!EVENT_RUNNERS.includes(entry.source))return {...entry,source_status,runner:{outcome:'unknown'}};
  let runner;try{runner=await probe(eventHealthConfig({memoryRoot,source:entry.source}));}catch{runner={outcome:'unreachable',reason:'probe_failed'};}
  const responsive=['healthy_idle','running'].includes(runner.outcome);
  // Only cursor-age staleness is superseded by positive runner evidence.
  // Genuine source errors, captured-only modes and backlog warnings survive.
  const status=source_status==='captured_only'?source_status:
   responsive&&source_status==='stale'?'ok':
   !responsive&&['ok','stale'].includes(source_status)?'degraded':source_status;
  return {...entry,status,source_status,runner};
 }));
}
