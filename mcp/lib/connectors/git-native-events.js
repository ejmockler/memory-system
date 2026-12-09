// Grouped macOS FSEvents transport. The child only observes names/flags; source
// capture and durable acknowledgement remain in the existing connector.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {watchGitInputs} from './git-events.js';
// Only codes emitted by the bundled Swift helper may reach health or stderr.
const childFailureCodes = new Set([
  'boundary_identity_changed', 'boundary_open_failed', 'input_limit', 'invalid_json',
  'invalid_plan', 'invalid_subscription', 'native_boundary_limit', 'native_coverage_lost',
  'native_fd_limit_below_4096', 'native_stream_root_limit', 'recursive_home_forbidden',
  'stream_create_failed', 'stream_start_failed',
  'native_kernel_dropped', 'native_user_dropped', 'native_event_ids_wrapped',
  'native_root_changed', 'native_must_scan_subdirs'
]);
function childFailure(code) {
  if (!childFailureCodes.has(code)) return 'git_native_unknown_failure';
  if (code === 'native_fd_limit_below_4096') return 'git_native_fd_limit_too_low';
  return code.startsWith('native_') ? 'git_' + code : 'git_native_' + code;
}
export function createGitNativeBackend({binary=fileURLToPath(new URL('../../../bin/git-events-native',import.meta.url)),spawnProcess=spawn,onRescan,readyTimeoutMs=15000}={}) {
 const entries=new Map();let child=null,stopped=false,failed=false,ready=false,id=0,generation=0,pending=null,lastPlan='',buffer='';let childClosed=false,childDone=null;let metrics=null,activity={rawEvents:0,emittedEvents:0,eventBatches:0};
 function fatal(code) {
  if(failed||stopped)return;failed=true;ready=false;
  if(pending){clearTimeout(pending.timer);pending.reject(new Error(code));pending=null;}
  for(const e of entries.values()){if(e.error){e.error(new Error(code));break;}}
 }
 function launch() {
  child=spawnProcess(binary,[],{stdio:['pipe','pipe','pipe']});
  childDone=new Promise(resolve=>child.once('close',()=>{childClosed=true;resolve();}));
  child.stdout.setEncoding('utf8');
  child.on('error',()=>fatal('git_native_spawn_failed'));child.on('close',()=>fatal('git_native_exited'));
  child.stderr.on('data',()=>{});child.stdin.on('error',()=>fatal('git_native_input_failed'));
  child.stdout.on('data',data=>{
   buffer+=data;if(buffer.length>1024*1024){fatal('git_native_output_limit');return;}
   for(let newline;(newline=buffer.indexOf('\n'))>=0;){const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);let msg;
    try{msg=JSON.parse(line);}catch{fatal('git_native_invalid_output');return;}
    if(msg.type==='ready') {
     if(!pending||msg.generation!==pending.generation){fatal('git_native_wrong_generation');return;}
     metrics={streamRoots:msg.streamRoots,boundaryDescriptors:msg.boundaryDescriptors,subscriptions:msg.subscriptions};
     ready=true;clearTimeout(pending.timer);pending.resolve();pending=null;
    } else if(msg.type==='stats') {activity={rawEvents:msg.rawEvents,emittedEvents:msg.emittedEvents,eventBatches:msg.eventBatches};
    } else if(msg.type==='event') {
     const e=entries.get(msg.id);if(e)e.callback(msg.event,msg.name);
    } else if(msg.type==='rescan' && msg.code==='native_user_dropped') {
     if(typeof onRescan!=='function'){fatal(childFailure(msg.code));return;}
     onRescan();
    } else if(msg.type==='fatal') {fatal(childFailure(msg.code));return;}
    else {fatal('git_native_invalid_output');return;}
   }
  });
 }
 return {
  watch(path,options,callback){if(stopped||failed)throw new Error('git_native_closed');const key=String(++id);const e={path,options,callback,error:null};entries.set(key,e);return {on(name,fn){if(name==='error')e.error=fn;},close(){entries.delete(key);}};},
  async flush(){
   if(stopped||failed)throw new Error('git_native_closed');
   const records=[...entries].map(([id,e])=>{const rules=e.options.getRules();return {id,path:e.path,recursive:e.options.recursive,...rules};});
   const plan=JSON.stringify(records);if(plan===lastPlan&&ready)return;
   if(pending)await pending.promise;
   if(!child)launch();ready=false;generation++;
   let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});
   const timer=setTimeout(()=>fatal('git_native_ready_timeout'),readyTimeoutMs);
   pending={generation,promise,resolve,reject,timer};lastPlan=plan;
   child.stdin.write(JSON.stringify({generation,subscriptions:records})+'\n');await promise;
  },
  async stop(){if(stopped)return;stopped=true;ready=false;
   if(pending){clearTimeout(pending.timer);pending.reject(new Error('git_native_stopped'));pending=null;}
   entries.clear();if(child&&!childClosed){child.stdin.end();const timer=setTimeout(()=>child.kill('SIGKILL'),1000);await childDone;clearTimeout(timer);}
  },
  status:()=>({ready,failed,pid:child?.pid??null,...metrics,...activity})
 };
}
export function watchNativeGitInputs(options) {
 let runner;
 const backend=createGitNativeBackend({...options.nativeOptions,onRescan:()=>runner.requestFullRescan()});
 try {runner=watchGitInputs({...options,watch:backend.watch,afterRefresh:()=>backend.flush()});}catch(e){void backend.stop();throw e;}
 return {coverage:runner.coverage,status:()=>({...runner.status(),native:backend.status(),observers:backend.status().ready?runner.status().observers:0}),
  stop:async()=>{await backend.stop();await runner.stop();}};
}
