import {closeSync,constants,fstatSync,lstatSync,openSync,realpathSync} from 'node:fs';
import {join,dirname,relative} from 'node:path';

const absent=e=>['ENOENT','ENOTDIR','ELOOP'].includes(e.code);
const exhausted=e=>['EMFILE','ENFILE','ENOSPC'].includes(e.code);

// On Darwin directory events can wait for a rollout's writer to close. Each
// eligible file therefore gets its own descriptor, independent of directory
// notifications. Never open a body for parsing here.
export function createRolloutLeafWatches({watchFn,limit,onHint,onError,onCapacityAvailable}){
  const leaves=new Map(),descendants=new Map(),missing=new Map();
  let closed=false,unknownMissing=false,ceiling=limit,reason=null,nextResourceAttempt=0,resourceOutage=false,earlyRecovery=false;
  const incomplete=()=>unknownMissing||missing.size>0;
  function remember(file,root){
    if(missing.size<32768||missing.has(file))missing.set(file,root);else unknownMissing=true;
  }
  function forgetMissing(file){
    if(!missing.delete(file))return;
    if(!incomplete())reason=null;
  }
  function forget(file,allowRecovery=true){
    const entry=leaves.get(file);
    if(!entry)return;
    leaves.delete(file);entry.handle.close();
    let parent=dirname(file);
    while(true){
      const group=descendants.get(parent);
      group?.delete(file);if(group?.size===0)descendants.delete(parent);
      if(parent===entry.root)break;
      parent=dirname(parent);
    }
    if(allowRecovery&&incomplete()&&leaves.size<ceiling)onCapacityAvailable?.();
  }
  function shortage(cause,file,root){
    remember(file,root);reason??=cause;
    // Reserve several descriptors for normal source reads on an OS ceiling.
    if(cause!=='codex_leaf_watch_limit'){
      if(!resourceOutage){resourceOutage=true;earlyRecovery=true;}
      nextResourceAttempt=performance.now()+60000;
      ceiling=Math.max(0,leaves.size-8);
      while(leaves.size>ceiling){
        const [released,owner]=leaves.entries().next().value;
        remember(released,owner.root);forget(released,false);
      }
    }
  }
  function verify(file,root,canonicalRoot){
    if(closed)return false;
    let info;
    try{
      info=lstatSync(file);
      if(!info.isFile()||realpathSync(file)!==join(canonicalRoot,relative(root,file))){forgetMissing(file);forget(file);return false;}
    }catch(e){if(absent(e)){forgetMissing(file);forget(file);return false;}throw e;}
    const old=leaves.get(file);
    if(old?.dev===info.dev&&old.ino===info.ino){forgetMissing(file);return true;}
    forget(file);
    if(leaves.size>=ceiling){shortage('codex_leaf_watch_limit',file,root);return true;}
    let handle,fd;
    const changed=event=>{if(!closed&&leaves.get(file)?.handle===handle)onHint(root,event,relative(root,file));};
    try{
      // Pin the expected inode until the independent watch descriptor exists.
      // On APFS volfs names the exact identity even if the rollout pathname is
      // temporarily exchanged and restored between two lstat observations.
      fd=openSync(file,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
      const pinned=fstatSync(fd);
      if(!pinned.isFile()||pinned.dev!==info.dev||pinned.ino!==info.ino){
        onHint(root,'rename',relative(root,file));return false;
      }
      if(process.platform==='darwin'){
        try{handle=watchFn('/.vol/'+info.dev+'/'+info.ino,{},changed);}
        catch(e){
          if(!absent(e)&&e.code!=='ENOTSUP')throw e;
          handle=watchFn('/dev/fd/'+fd,{},changed);
        }
      }else{handle=watchFn('/proc/self/fd/'+fd,{},changed);}
    }catch(e){
      if(exhausted(e)){shortage(e.code,file,root);return true;}
      if(absent(e)&&fd===undefined){forgetMissing(file);forget(file);return false;}
      throw e;
    }finally{if(fd!==undefined)closeSync(fd);}
    handle.on('error',error=>{if(!closed&&leaves.get(file)?.handle===handle)onError(error);});
    const entry={root,handle,dev:info.dev,ino:info.ino};leaves.set(file,entry);forgetMissing(file);
    let parent=dirname(file);
    while(true){
      let group=descendants.get(parent);
      if(!group){group=new Set();descendants.set(parent,group);}
      group.add(file);if(parent===root)break;
      parent=dirname(parent);
    }
    let after;
    try{after=lstatSync(file);}
    catch(e){if(!absent(e))throw e;}
    if(!after||after.dev!==entry.dev||after.ino!==entry.ino){
      forget(file);onHint(root,'rename',relative(root,file));return false;
    }
    return true;
  }
  function* tree(path){
    if(leaves.has(path))yield path;
    yield*(descendants.get(path)||[]);
    if(missing.has(path))yield path;
    else for(const f of missing.keys())yield f.startsWith(path+'/')?f:null;
  }
  function beginCensus(){
    // The complete directory walk will reoffer every extant missing file.
    // Clearing names here also bounds recovery when a large missing subtree
    // disappeared while a scarce descriptor was unavailable.
    missing.clear();unknownMissing=false;if(!nextResourceAttempt)reason=null;
    if(!nextResourceAttempt)ceiling=limit;
  }
  function finishCensus(){if(!incomplete()){resourceOutage=false;nextResourceAttempt=0;reason=null;}}
  function retryOnHint(topology){
    if(nextResourceAttempt&&((topology&&earlyRecovery)||performance.now()>=nextResourceAttempt)){
      earlyRecovery=false;nextResourceAttempt=0;onCapacityAvailable?.(true);
    }
  }
  function close(){closed=true;for(const f of leaves.values())f.handle.close();leaves.clear();descendants.clear();missing.clear();}
  return {verify,tree,beginCensus,finishCensus,retryOnHint,close,get size(){return leaves.size;},get incomplete(){return incomplete();},get reason(){return reason;}};
}
