import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
// A committed corroboration or Slack drain/ACK offers work. No idle polling.
export function createSlackSupportWorker({onFailure=()=>{},spawnChild=spawn,
 now=()=>performance.now(),setTimer=setTimeout,clearTimer=clearTimeout,
 minSpacingMs=60000}={}) {
 let child=null,dirty=false,stopped=false,timer=null,nextStart=-Infinity;
 function schedule() {
  if(stopped||child||!dirty||timer)return;
  const delay=Math.max(0,nextStart-now());
  if(delay>0){timer=setTimer(()=>{timer=null;schedule();},delay);timer.unref?.();return;}
  dirty=false;
  const started=now();nextStart=started+minSpacingMs;
  try {
   child=spawnChild(process.execPath,['--max-old-space-size=192',fileURLToPath(new URL('../mcp/scripts/slack-revision-support.mjs',import.meta.url))],{stdio:'ignore',env:process.env});
  } catch {onFailure('slack_support_refresh_held');return;}
  const current=child;
  const deadline=setTimer(()=>current.kill('SIGTERM'),125000);deadline.unref?.();
  let settled=false;
  const finish=code=>{
   if(settled)return;
   settled=true;clearTimer(deadline);child=null;
   nextStart=Math.max(nextStart,started+10*Math.max(0,now()-started));
   if(code!==0)onFailure('slack_support_refresh_held');
   schedule();
  };
  current.once('error',()=>finish(2));current.once('exit',finish);
 }
 function request(){if(!stopped){dirty=true;schedule();}}
 function persisted(events){
  if(events.some(event=>event?.kind==='policy.corroboration'))request();
 }
 function stop(){
  stopped=true;dirty=false;
  if(timer){clearTimer(timer);timer=null;}
  if(child)child.kill('SIGTERM');
 }
 return {request,stop,persisted};
}
