import { taskFailure } from '../mcp/lib/connectors/task-failures.js';
// One maintenance child, using the existing parent-independent kernel guard.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
export function derivedHeapMb({execArgv=process.execArgv,nodeOptions=process.env.NODE_OPTIONS||'',fallback=8192}={}) {
  // Node applies command-line options after NODE_OPTIONS. Preserve the parent's
  // explicit heap envelope; reject malformed values rather than silently shrink.
  const values=[...nodeOptions.matchAll(/(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s+)([^\s]+)/g)].map(x=>x[1]);
  for(let i=0;i<execArgv.length;i++) {
    const m=/^--max[-_]old[-_]space[-_]size=(.*)$/.exec(execArgv[i]);
    if(m)values.push(m[1]);else if(/^--max[-_]old[-_]space[-_]size$/.test(execArgv[i]))values.push(execArgv[++i]);
  }
  const value=values.length?values.at(-1):fallback;
  if(!/^\d+$/.test(String(value))||!Number.isSafeInteger(Number(value))||Number(value)<128||Number(value)>1048576)throw new TypeError('invalid derived worker heap');
  return Number(value);
}

export function runDerivedWorker(task, {lockPath, timeoutMs=30*60_000, execute=execFile, node=process.execPath, python='/usr/bin/python3', heapMb=derivedHeapMb()}={}) {
  if (!['thread','project','bm25','index'].includes(task) || typeof lockPath !== 'string' || !Number.isSafeInteger(timeoutMs) || timeoutMs<=0 || timeoutMs>86400000 || !Number.isSafeInteger(heapMb) || heapMb<128 || heapMb>1048576) throw new TypeError('invalid derived worker request');
  return new Promise((resolve,reject)=>{
    let outcome;
    const child=execute(python,[fileURLToPath(new URL('./reembed-worker-guard.py',import.meta.url)),lockPath,String(timeoutMs/1000),node,`--max-old-space-size=${heapMb}`,fileURLToPath(new URL('./derived-maintenance-worker.mjs',import.meta.url)),task],{encoding:'utf8',maxBuffer:256*1024},(error,stdout)=>{
      if(error){outcome={error:taskFailure('worker_failed')};return;}
      try {const result=JSON.parse(stdout);if(!result||result.task!==task||typeof result.result!=='object'||result.result===null)throw Error();outcome={result:result.result};}
      catch{outcome={error:taskFailure('worker_invalid_result')};}
    });
    // Callback/AbortError is not proof of process reaping. Keep the lane owned
    // until close; guard timeout kills/reaps its process group independently.
    child.once('close',()=>{if(outcome?.error)reject(outcome.error);else if(outcome)resolve(outcome.result);else reject(taskFailure('worker_no_result'));});
  });
}
