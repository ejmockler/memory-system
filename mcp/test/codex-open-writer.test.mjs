import test from 'node:test';
import assert from 'node:assert/strict';
import {open,mkdir,mkdtemp,writeFile,readFile,rename,rm,realpath} from 'node:fs/promises';
import {renameSync,watch} from 'node:fs';
import {createRolloutLeafWatches} from '../lib/connectors/codex-leaf-watches.js';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {watchCodexFiles} from '../lib/connectors/codex-events.js';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(message,predicate){for(let i=0;i<250;i++){if(await predicate())return;await sleep(20);}throw Error(message);}
async function settled(w){await until('watcher pending',()=>w.status().coverageReady&&!w.status().dirty&&!w.status().active&&!w.status().scheduled);}
async function fixture(fn){const base=await realpath(await mkdtemp(join(tmpdir(),'codex-open-writer-')));try{await fn(base);}finally{await rm(base,{recursive:true,force:true});}}

test('an open existing rollout, a reopened dormant rollout and its replaced inode each wake while held',()=>fixture(async base=>{
  const root=join(base,'sessions'),day=join(root,'2026/11/03');
  const first=join(day,'rollout-a.jsonl'),second=join(day,'rollout-b.jsonl');
  await mkdir(day,{recursive:true});await writeFile(first,'a');await writeFile(second,'b');
  const fds=[await open(first,'a')];const latest=new Map();let drains=0;
  const w=watchCodexFiles({globs:[join(root,'*/*/*/rollout-*.jsonl')],minIntervalMs:10,
    drain:async f=>{drains++;latest.set(f,await readFile(f,'utf8'));return {};},});
  try{
    await settled(w);assert.equal(w.status().registeredLeafWatches,2);
    await fds[0].write('1');await until('preopened file',()=>latest.get(first)==='a1');
    fds.push(await open(second,'a'));await fds[1].write('2');await until('reopened file',()=>latest.get(second)==='b2');
    await writeFile(join(day,'scratch'),'replacement');await rename(join(day,'scratch'),second);await until('replacement',()=>latest.get(second)==='replacement');
    fds.push(await open(second,'a'));await fds[2].write('3');await until('replacement append',()=>latest.get(second)==='replacement3');
    await settled(w);await sleep(700);const idle=drains;await sleep(600);assert.equal(drains,idle);
    await rename(day,join(base,'away'));await until('departed subtree',()=>w.status().registeredLeafWatches===0);
    await mkdir(day);await writeFile(second,'new');await until('recreated subtree',()=>latest.get(second)==='new'&&w.status().registeredLeafWatches===1);
  }finally{await w.stop();for(const fd of fds)await fd.close();}
  assert.equal(w.status().registeredLeafWatches,0);
}));

test('descriptor scarcity keeps ordinary capture active and reports partial coverage',()=>fixture(async base=>{
  for(const [limit,osFault,reason] of [[2,false,'codex_leaf_watch_limit'],[10,true,'EMFILE']]){
    const root=join(base,reason);await mkdir(root);
    for(let i=0;i<3;i++)await writeFile(join(root,`rollout-${i}.jsonl`),'{}\n');
    const paths=new Set();let faults=0;
    const w=watchCodexFiles({globs:[join(root,'rollout-*.jsonl')],minIntervalMs:0,maxLeafWatches:limit,
      watchFn(path,...args){if(osFault&&['/.vol/','/dev/fd/','/proc/self/fd/'].some(prefix=>path.startsWith(prefix))){faults++;throw Object.assign(Error('descriptor ceiling'),{code:'EMFILE'});}return watch(path,...args);},
      drain:async file=>{paths.add(file);return {};}});
    try{
      await until('capture stalled at limit',()=>paths.size===3&&!w.status().dirty&&!w.status().active);
      assert.equal(w.status().coverageReady,false);assert.equal(w.status().coverageFault,reason);
      assert.equal(w.status().closed,false);assert.equal(w.status().observers,0);
      assert.equal(w.status().registeredLeafWatches,osFault?0:2);
      if(osFault)assert.equal(faults,1);
      const added=join(root,'rollout-next.jsonl');await writeFile(added,'ok');await until('directory capture after cap',()=>paths.has(added));
    }finally{await w.stop();}
    assert.equal(w.status().registeredLeafWatches,0);
  }
}));

test('temporary exchange during attachment cannot bind a foreign inode',()=>fixture(async dir=>{
  const source=join(dir,'rollout-a.jsonl'),retired=join(dir,'other'),hold=join(dir,'holding');
  await writeFile(source,'source');await writeFile(retired,'other');
  let hints=0,registered,swaps=0;
  const registry=createRolloutLeafWatches({limit:4,onError:error=>assert.fail(error),onHint:()=>hints++,
    watchFn(path,...args){
      renameSync(source,hold);renameSync(retired,source);
      try{swaps++;registered=watch(path,...args);return registered;}
      finally{renameSync(source,retired);renameSync(hold,source);}
    }});
  const fds=[];
  try{
    assert.equal(registry.verify(source,dir,dir),true);assert.equal(swaps,1);
    await sleep(200);hints=0;
    fds.push(await open(source,'a'));await fds[0].write('1');await until('original inode missed',()=>hints>0);
    await sleep(150);const seen=hints;fds.push(await open(retired,'a'));await fds[1].write('2');await sleep(250);assert.equal(hints,seen);
    registry.close();registered.emit('error',Error('stale owner'));
  }finally{registry.close();for(const fd of fds)await fd.close();}
}));
