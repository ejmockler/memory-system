import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {fileURLToPath} from 'node:url';import {createGitNativeBackend} from '../lib/connectors/git-native-events.js';
const binary=fileURLToPath(new URL('../../bin/git-events-native',import.meta.url));
async function command(args,input){const child=spawn(args[0],args.slice(1),{stdio:['pipe','pipe','pipe']});let out='';child.stdout.on('data',x=>out+=x);child.stdin.on('error',()=>{});const done=new Promise(r=>child.on('exit',(code,signal)=>r({code,signal,out})));child.stdin.write(input);const timeout=setTimeout(()=>child.kill('SIGKILL'),3000);const result=await done;clearTimeout(timeout);return result;}
test('native subprocess refuses insufficient file limit instead of partial coverage',async()=>{const r=await command(['/bin/sh','-c','ulimit -n 256; exec "$1"','fixture',binary],'{}\n');assert.equal(r.code,71);assert.equal(JSON.parse(r.out.trim()).code,'native_fd_limit_below_4096');});
test('native subprocess closes invalid and excessive stream-root plans',async()=>{
 const bad=await command([binary],'{}\n');assert.equal(bad.code,71);assert.equal(JSON.parse(bad.out.trim()).code,'invalid_plan');
 const subscriptions=Array.from({length:257},(_,i)=>({id:String(i),path:'/tmp/git-root-limit-'+i,recursive:false,discovery:true,guardOnly:false,names:[],children:[]}));
 const many=await command([binary],JSON.stringify({generation:1,subscriptions})+'\n');assert.equal(many.code,71);assert.equal(JSON.parse(many.out.trim()).code,'native_stream_root_limit');
});
test('missing native executable fails flush and notifies observer; no fallback polling',async()=>{const b=createGitNativeBackend({binary:'/nonexistent/git-native-fixture'});let errors=0;b.watch('/tmp',{recursive:false,getRules:()=>({discovery:true,guardOnly:false,names:[],children:[]})},()=>{}).on('error',()=>errors++);await assert.rejects(b.flush(),/git_native/);assert.equal(errors,1);assert.equal(b.status().ready,false);await b.stop();});
test('UTF-8 event split across stdout chunks stays exact; already signaled child stop completes',async()=>{
 const {EventEmitter}=await import('node:events'),{PassThrough}=await import('node:stream');const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.pid=123;child.exitCode=null;child.signalCode=null;child.kill=()=>assert.fail('already closed child must not be killed');
 let plan;child.stdin.on('data',data=>{plan=JSON.parse(data);queueMicrotask(()=>child.stdout.write(JSON.stringify({type:'ready',generation:plan.generation,subscriptions:1,streamRoots:1,boundaryDescriptors:0})+'\n'));});
 const b=createGitNativeBackend({spawnProcess:()=>child});let got,errors=0;b.watch('/tmp',{recursive:false,getRules:()=>({discovery:true,guardOnly:false,names:[],children:[]})},(_e,name)=>got=name).on('error',()=>errors++);await b.flush();
 const name='日本語-🛰️',payload=Buffer.from(JSON.stringify({type:'event',id:plan.subscriptions[0].id,event:'rename',name})+'\n');const cut=payload.indexOf(Buffer.from('🛰'))+1;child.stdout.write(payload.subarray(0,cut));child.stdout.write(payload.subarray(cut));assert.equal(got,name);
 child.signalCode='SIGTERM';child.emit('exit',null,'SIGTERM');child.emit('close',null,'SIGTERM');assert.equal(errors,1);
 await Promise.race([b.stop(),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('stop hung')),100);t.unref();})]);
});

test('native rejection preserves bounded reason through the real child and observer', async () => {
  const backend = createGitNativeBackend();
  let failure;
  try {
    for (let i = 0; i < 257; i++) {
      backend.watch('/tmp/git-root-limit-' + i, {
        recursive: false,
        getRules: () => ({discovery: true, guardOnly: false, names: [], children: []})
      }, () => {}).on('error', error => { failure = error.message; });
    }
    await assert.rejects(backend.flush(), {message: 'git_native_stream_root_limit'});
    assert.equal(failure, 'git_native_stream_root_limit');
  } finally {
    await backend.stop();
  }
});

test('unknown child error payload stays private, including after process exit', async () => {
  const backend = createGitNativeBackend({
    spawnProcess: () => spawn(process.execPath, ['-e',
      'process.stdin.once("data", () => { console.log(JSON.stringify({type:"fatal",code:"/private/private-marker"})); process.exitCode=71; process.stdin.destroy(); })'
    ], {stdio: ['pipe','pipe','pipe']})
  });
  let failure;
  try {
    backend.watch('/tmp', {
      recursive: false,
      getRules: () => ({discovery: true, guardOnly: false, names: [], children: []})
    }, () => {}).on('error', error => { failure = error.message; });
    await assert.rejects(backend.flush(), {message: 'git_native_unknown_failure'});
    assert.equal(failure, 'git_native_unknown_failure');
  } finally {
    await backend.stop();
  }
});

test('real native root replacement reports root loss through transport', async () => {
 const fs=await import('node:fs');const os=await import('node:os');const path=await import('node:path');
 const parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'git-root-loss-')));
 const root=path.join(parent,'observed');fs.mkdirSync(root);
 const backend=createGitNativeBackend();let timer;
 let resolve;const loss=new Promise(r=>resolve=r);
 try {
  backend.watch(root,{recursive:true,getRules:()=>({discovery:false,guardOnly:false,names:[],children:[]})},()=>{}).on('error',e=>resolve(e.message));
  await backend.flush();assert.equal(backend.status().ready,true);
  fs.renameSync(root,path.join(parent,'old'));fs.mkdirSync(root);
  const reason=await Promise.race([loss,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('root loss not observed')),10000);})]);
  assert.equal(reason,'git_native_root_changed');assert.equal(backend.status().ready,false);
 } finally {clearTimeout(timer);await backend.stop();fs.rmSync(parent,{recursive:true,force:true});}
});

test('all differentiated native loss reasons retain exact allowlisted code',async()=>{
 for(const code of ['kernel_dropped','user_dropped','event_ids_wrapped','root_changed','must_scan_subdirs']){
  const backend=createGitNativeBackend({spawnProcess:()=>spawn(process.execPath,['-e',`process.stdin.once('data',()=>{console.log(JSON.stringify({type:'fatal',code:'native_${code}'}));process.stdin.destroy();});`],{stdio:['pipe','pipe','pipe']})});
  try{backend.watch('/tmp',{recursive:false,getRules:()=>({discovery:false,guardOnly:false,names:[],children:[]})},()=>{});await assert.rejects(backend.flush(),{message:'git_native_'+code});}finally{await backend.stop();}
 }
});

test('native recursive subscription wakes for a filename beginning with a combining mark', async () => {
  const fs = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'git-recursive-mark-')));
  const backend = createGitNativeBackend();
  let timer;
  try {
    const delivered = new Promise((resolve, reject) => {
      backend.watch(directory, {
        recursive: true,
        getRules: () => ({discovery:false, guardOnly:false, names:[], children:[]})
      }, (_event, name) => {
        if (name?.endsWith('retained-ref')) resolve();
      }).on('error', reject);
    });
    await backend.flush();
    fs.writeFileSync(join(directory, '\u0301retained-ref'), 'fixture');
    await Promise.race([delivered, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('recursive wake missing')), 4000);
    })]);
  } finally {
    clearTimeout(timer);
    await backend.stop();
    fs.rmSync(directory, {recursive:true, force:true});
  }
});

test('a recoverable notice keeps an acknowledged stream usable and later hard loss fails closed', async()=>{
 const {EventEmitter}=await import('node:events'),{PassThrough}=await import('node:stream');
 const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
 let loss=0,events=0,failure,plan;
 function send(value){child.stdout.write(JSON.stringify(value)+'\n');}
 child.stdin.on('data',data=>{plan=JSON.parse(data);queueMicrotask(()=>send({type:'ready',generation:plan.generation,subscriptions:1,streamRoots:1,boundaryDescriptors:0}));});
 child.stdin.on('finish',()=>queueMicrotask(()=>child.emit('close',0)));
 const backend=createGitNativeBackend({spawnProcess:()=>child,onRescan:()=>loss++});
 try{
  backend.watch('/tmp',{recursive:false,getRules:()=>({discovery:false,guardOnly:false,names:[],children:[]})},()=>events++).on('error',e=>failure=e.message);
  await backend.flush();
  send({type:'rescan',code:'native_user_dropped'});
  send({type:'event',id:plan.subscriptions[0].id,event:'rename',name:'HEAD'});
  assert.equal(loss,1);assert.equal(events,1);assert.equal(backend.status().ready,true);
  send({type:'fatal',code:'native_root_changed'});
  assert.equal(failure,'git_native_root_changed');assert.equal(backend.status().ready,false);
 }finally{await backend.stop();}
});
