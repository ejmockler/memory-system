// The sole capture owner lives off the health/notification event loop. Persistent
// connector state retains dedup and classification caches across causal drains.
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
if(!isMainThread)void (async()=>{
 const {GitLogConnector}=await import('./git-log-local.js');
 const connector=new GitLogConnector(workerData.options);let active=false;
 parentPort.on('message',async message=>{
  if(message?.kind==='stop'){if(active)throw new Error('git_capture_stop_while_active');parentPort.close();return;}
  if(message?.kind!=='drain'||active)throw new Error('git_capture_invalid_request');
  active=true;try{parentPort.postMessage({id:message.id,result:await connector.pollOnce(message.scope)});}
  catch{parentPort.postMessage({id:message.id,error:'git_capture_failed'});}finally{active=false;}
 });
})().catch(()=>process.exit(1));
export function createGitCaptureWorker(options={}, {workerURL=new URL(import.meta.url),onFailure=()=>{}}={}){
 const worker=new Worker(workerURL,{workerData:{options}});let pending=null,id=0,closing=false,exited=false,failure=null;
 const exit=new Promise(resolve=>worker.once('exit',code=>{exited=true;if(!closing||code!==0){failure=new Error('git_capture_worker_exit');onFailure();}pending?.reject(failure??new Error('git_capture_worker_stopped'));pending=null;resolve(code);}));
 worker.on('error',()=>{failure=new Error('git_capture_worker_error');onFailure();pending?.reject(failure);pending=null;});
 worker.on('message',m=>{if(!pending||m?.id!==pending.id){failure=new Error('git_capture_worker_protocol');pending?.reject(failure);pending=null;void worker.terminate();return;}const p=pending;pending=null;m.error?p.reject(new Error('git_capture_failed')):p.resolve(m.result);});
 return {drain(scope){if(closing||exited||failure||pending)return Promise.reject(failure??new Error('git_capture_not_available'));return new Promise((resolve,reject)=>{pending={id:++id,resolve,reject};worker.postMessage({kind:'drain',id,scope});});},async stop(){if(closing)return exit;if(pending)throw new Error('git_capture_stop_before_drain_settled');closing=true;if(!exited)worker.postMessage({kind:'stop'});await exit;},status:()=>({active:Boolean(pending),exited,failed:Boolean(failure)})};
}
