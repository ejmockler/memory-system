import {CAPS} from '../validation.js';
// Explicit stopped recovery, never an automatic interpretation of lost bytes.
import {openSync,closeSync,fstatSync,lstatSync,readSync,writeSync,fsyncSync,mkdirSync,readFileSync,unlinkSync,constants} from 'node:fs';
import {join} from 'node:path';import {createHash,randomBytes} from 'node:crypto';
import {ResidentRepairAuthority} from './resident-repair-authority.mjs';
const identity=s=>[s.dev,s.ino,s.birthtimeMs].join('/');
const stamp=s=>JSON.stringify([s.dev,s.ino,s.birthtimeMs,s.size,s.mtimeMs,s.ctimeMs]);
const hash=b=>createHash('sha256').update(b).digest('hex');
function allWrite(fd,b){let offset=0;while(offset<b.length){const n=writeSync(fd,b,offset,b.length-offset);if(!n)throw Error('recovery short write');offset+=n;}}
export function prepareQueueRecovery({root,oldQueue,backupProof=null,apply=false,modelVersion=CAPS.ACTIVE_EMBED_MODEL_VERSION,maxBytes=64*1024*1024}) {
 if(modelVersion!==CAPS.ACTIVE_EMBED_MODEL_VERSION)throw Error('inactive recovery model');
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>1024*1024*1024)throw Error('invalid recovery size bound');
 const cursorPath=join(root,'policy/re-embed-sweep.cursor'),currentPath=join(root,'policy/re-embed-sweep.jsonl');
 const cursorBytes=readFileSync(cursorPath),cursor=JSON.parse(cursorBytes),current=lstatSync(currentPath);
 if(!cursor.identity||!Number.isSafeInteger(cursor.offset)||cursor.offset<0||!current.isFile()||current.isSymbolicLink())throw Error('recovery requires pinned prior cursor and regular new queue');
 const oldFd=openSync(oldQueue,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes,old;
 try{old=fstatSync(oldFd);if(!old.isFile()||old.size>maxBytes||old.size<cursor.offset)throw Error('old queue coverage unavailable');bytes=Buffer.alloc(old.size);let n=0;while(n<bytes.length){const got=readSync(oldFd,bytes,n,Math.min(65536,bytes.length-n),n);if(!got)throw Error('old queue short read');n+=got;}const after=fstatSync(oldFd);if(after.size!==old.size||after.mtimeMs!==old.mtimeMs||after.ctimeMs!==old.ctimeMs)throw Error('old queue changed');}finally{closeSync(oldFd);}
 if(identity(old)===identity(current))throw Error('old and new queue must be independent retained files');
 if(identity(old)!==cursor.identity){if(!backupProof||backupProof.identity!==cursor.identity||backupProof.sha256!==hash(bytes)||backupProof.size!==bytes.length)throw Error('old copied queue requires prior identity/hash backup proof');}
 if(bytes.length&&bytes.at(-1)!==10)throw Error('old queue has incomplete tail; explicit tail recovery required');
 for(const line of new TextDecoder('utf-8',{fatal:true}).decode(bytes).split('\n'))if(line.trim()){const row=JSON.parse(line);if(typeof row.fact_id!=='string'||!/^mem_[a-zA-Z0-9_-]+$/.test(row.fact_id))throw Error('old queue row invalid');}
 const plan={version:1,priorCursorSha256:hash(cursorBytes),priorCursor:cursor,newIdentity:identity(current),newSize:current.size,oldSha256:hash(bytes),oldBytes:bytes.length,modelVersion};
 if(!apply)return plan;
 const lockPath=join(root,'policy/reembed-drain.lock'),lock=openSync(lockPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{
  allWrite(lock,Buffer.from(JSON.stringify({pid:process.pid,ts:new Date().toISOString(),operation:'queue-recovery'})));fsyncSync(lock);
  if(stamp(lstatSync(oldQueue))!==stamp(old))throw Error('retained old queue changed before recovery');
  if(hash(readFileSync(cursorPath))!==plan.priorCursorSha256)throw Error('cursor changed before recovery');
  const now=lstatSync(currentPath);if(identity(now)!==plan.newIdentity||now.size<plan.newSize)throw Error('new queue changed generation');
  const directory=join(root,'storage/repair-projections');mkdirSync(directory,{recursive:true,mode:0o700});
  const retained=join(directory,'retained-sweep-'+randomBytes(16).toString('hex')+'.jsonl');
  const fd=openSync(retained,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{allWrite(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
  const dir=openSync(directory,constants.O_RDONLY);try{fsyncSync(dir);}finally{closeSync(dir);}
  const authority=new ResidentRepairAuthority({root,modelVersion});
  try{const db=[...authority.projections.values()].find(p=>p.kind==='ledger').db;
   if(db.prepare('SELECT value FROM state WHERE key=?').get('queue-recovery'))throw Error('queue recovery already pending');
   const prior=Object.fromEntries(['historical-end','historical-cursor','historical-source'].map(key=>[key,db.prepare('SELECT value FROM state WHERE key=?').get(key)?.value??null]));
   // Do not overwrite an earlier retained generation whose work is unfinished.
   if(prior['historical-source']&&Number(prior['historical-cursor'])<Number(prior['historical-end']))throw Error('finish prior retained recovery generation first');
   db.exec('BEGIN IMMEDIATE');try{
    const save=db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)');
    save.run('historical-source',retained);save.run('historical-source-stamp',stamp(lstatSync(retained)));save.run('historical-end',String(bytes.length));save.run('historical-cursor','0');
    save.run('queue-recovery',JSON.stringify({...plan,retained,prior}));db.exec('COMMIT');
   }catch(e){db.exec('ROLLBACK');throw e;}
  }finally{authority.close();}
  return {...plan,retained,status:'prepared-for-locked-resident-recovery'};
 }finally{closeSync(lock);unlinkSync(lockPath);}
}
export function finishQueueRecovery(db,{root,cursor,commitCursor}) {
 const record=db.prepare('SELECT value FROM state WHERE key=?').get('queue-recovery');if(!record)return cursor;
 assertRetainedQueue(db);
 const pending=JSON.parse(record.value),st=lstatSync(join(root,'policy/re-embed-sweep.jsonl'));
 if(identity(st)!==pending.newIdentity||st.size<pending.newSize)throw Error('pending recovery new queue changed');
 const old=cursor.offset===pending.priorCursor.offset&&cursor.identity===pending.priorCursor.identity;
 const resumed=cursor.offset===0&&cursor.identity===pending.newIdentity;
 if(!old&&!resumed)throw Error('pending recovery cursor changed');
 commitCursor(0,pending.newIdentity);
 db.prepare('DELETE FROM state WHERE key=?').run('queue-recovery');
 return {offset:0,identity:pending.newIdentity,queueRecovery:true};
}

export function assertRetainedQueue(db) {
 const path=db.prepare('SELECT value FROM state WHERE key=?').get('historical-source')?.value;
 if(!path)return;
 const expected=db.prepare('SELECT value FROM state WHERE key=?').get('historical-source-stamp')?.value;
 const st=lstatSync(path);
 if(!st.isFile()||st.isSymbolicLink()||!expected||stamp(st)!==expected)throw Error('retained recovery queue changed');
}
