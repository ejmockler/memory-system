import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {runDerivedWorker,derivedHeapMb} from '../../../daemons/derived-worker-client.js';
test('worker preserves task policy, bounds child and waits for actual close',async()=>{
 let cb,args,options;const child=new EventEmitter();let settled=false;
 const promise=runDerivedWorker('bm25',{lockPath:'/private/fixture/worker.flock',execute:(exe,a,o,c)=>{assert.equal(exe,'/usr/bin/python3');args=a;options=o;cb=c;return child;}}).then(x=>{settled=true;return x;});
 assert.equal(args[1],'/private/fixture/worker.flock');assert.equal(args[2],'1800');assert.ok(args.includes('--max-old-space-size=8192'));assert.equal(args.at(-1),'bm25');assert.equal(options.maxBuffer,262144);
 cb(null,JSON.stringify({task:'bm25',result:{action:'skipped'}}));await Promise.resolve();assert.equal(settled,false);child.emit('close',0);assert.deepEqual(await promise,{action:'skipped'});
});
test('worker failure stays failed after close without leaking stderr',async()=>{
 let cb;const child=new EventEmitter();const promise=runDerivedWorker('thread',{lockPath:'/fixture/lock',execute:(_e,_a,_o,c)=>{cb=c;return child;}});
 cb(Error('private data'),'');child.emit('close',1);await assert.rejects(promise,/derived_worker_failed/);
});
test('worker rejects mismatched task reply and invalid bounds',async()=>{
 let cb;const child=new EventEmitter();const promise=runDerivedWorker('project',{lockPath:'/fixture/lock',execute:(_e,_a,_o,c)=>{cb=c;return child;}});cb(null,'{"task":"bm25","result":{}}');child.emit('close',0);await assert.rejects(promise,/invalid_result/);
 assert.throws(()=>runDerivedWorker('other',{lockPath:'/fixture/lock'}));assert.throws(()=>runDerivedWorker('bm25',{lockPath:'/fixture/lock',timeoutMs:0}));
});
test('actual existing kernel guard enforces private timeout and releases ownership',async()=>{
 const {mkdtempSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {execFile}=await import('node:child_process');const {fileURLToPath}=await import('node:url');
 const root=mkdtempSync(join(tmpdir(),'derived-guard-')),lock=join(root,'worker.flock'),guard=fileURLToPath(new URL('../../../daemons/reembed-worker-guard.py',import.meta.url));
 const run=(seconds,code)=>new Promise(resolve=>execFile('/usr/bin/python3',[guard,lock,seconds,process.execPath,'-e',code],{timeout:5000},(error,stdout)=>resolve({error,stdout})));
 try{const stopped=await run('0.1','setInterval(()=>{},1000)');assert.equal(stopped.error?.code,124);const next=await run('2','process.stdout.write("released")');assert.equal(next.error,null);assert.equal(next.stdout,'released');}finally{rmSync(root,{recursive:true,force:true});}
});

test('child preserves explicit parent heap and validates fallback',()=>{
 assert.equal(derivedHeapMb({execArgv:['--max-old-space-size=12288'],nodeOptions:'--max-old-space-size=8192'}),12288);
 assert.equal(derivedHeapMb({execArgv:[],nodeOptions:'--max_old_space_size=8192'}),8192);
 assert.equal(derivedHeapMb({execArgv:[],nodeOptions:''}),8192);
 assert.throws(()=>derivedHeapMb({execArgv:['--max-old-space-size=bad'],nodeOptions:''}));
});
