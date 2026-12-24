// Rebuild-sidecar append intent. Called only under reembed-drain.lock. Recovery
// repairs only the exact recorded prefix; foreign/ambiguous bytes remain intact.
// The sidecar is the packed store; its byte layout lives in vector-store.js.
// The intent carries the exact bytes to append (base64), header included when
// the store is still empty, so recovery stays a byte-prefix comparison.
import {openSync,closeSync,readSync,writeSync,fsyncSync,fstatSync,renameSync,unlinkSync,constants,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {vectorStorePath,assertVectorStoreMigrated,encodeVectorStoreHeader,encodeVectorRecords,checkVectorStoreHeader,vectorStoreLayout,VECTOR_HEADER_BYTES} from './vector-store.js';
const digest=b=>createHash('sha256').update(b).digest('hex');
const identity=s=>[s.dev,s.ino,s.birthtimeMs].join('/');
const maxBytes=8*1024*1024;
function syncDir(dir){const fd=openSync(dir,constants.O_RDONLY);try{fsyncSync(fd);}finally{closeSync(fd);}}
function writeAll(fd,b){let n=0;while(n<b.length){const count=writeSync(fd,b,n,b.length-n);if(!count)throw Error('vector append short write');n+=count;}}
export function recoverResidentVectors(directory){
 const intent=join(directory,'.resident-vector-intent.json');let intentFd;
 try{intentFd=openSync(intent,constants.O_RDONLY|constants.O_NOFOLLOW);}catch(e){if(e.code==='ENOENT')return false;throw e;}
 let record;
 try{const st=fstatSync(intentFd);if(!st.isFile()||st.size>maxBytes*2)throw Error('invalid vector intent');const b=Buffer.alloc(st.size);let n=0;while(n<b.length){const count=readSync(intentFd,b,n,Math.min(65536,b.length-n),n);if(!count)throw Error('intent short read');n+=count;}record=JSON.parse(b.toString('utf8'));}finally{closeSync(intentFd);}
 if(record.version!==2||!Number.isSafeInteger(record.offset)||record.offset<0||typeof record.bytes!=='string')throw Error('vector intent schema');
 const bytes=Buffer.from(record.bytes,'base64');if(bytes.length>maxBytes||digest(bytes)!==record.digest)throw Error('vector intent digest');
 const fd=openSync(vectorStorePath(directory),constants.O_RDWR|constants.O_APPEND|constants.O_NOFOLLOW);
 try{
  const st=fstatSync(fd);if(!st.isFile()||identity(st)!==record.identity||st.size<record.offset)throw Error('vector intent identity');
  const present=Math.min(bytes.length,st.size-record.offset),chunk=Buffer.alloc(65536);let used=0;
  while(used<present){const n=readSync(fd,chunk,0,Math.min(chunk.length,present-used),record.offset+used);if(!n||!chunk.subarray(0,n).equals(bytes.subarray(used,used+n)))throw Error('ambiguous vector append; explicit repair required');used+=n;}
  if(present<bytes.length){if(fstatSync(fd).size!==record.offset+present)throw Error('vector append changed');writeAll(fd,bytes.subarray(present));}
  // Also fsync already-present complete bytes after a killed writer.
  fsyncSync(fd);
 }finally{closeSync(fd);}
 unlinkSync(intent);syncDir(directory);return true;
}
export function appendResidentVectors(directory,rows,{afterIntent=()=>{},afterWrite=()=>{}}={}){
 if(!rows.length)return;mkdirSync(directory,{recursive:true,mode:0o700});recoverResidentVectors(directory);
 const records=encodeVectorRecords(rows);
 const file=vectorStorePath(directory);assertVectorStoreMigrated(file);
 const fd=openSync(file,constants.O_RDWR|constants.O_CREAT|constants.O_APPEND|constants.O_NOFOLLOW,0o600);
 try{
  const st=fstatSync(fd);if(!st.isFile())throw Error('vector sidecar not regular');
  // Append only behind a valid header and whole records; a torn tail is
  // reported, never appended to.
  if(st.size){
   if(vectorStoreLayout(st.size).tornBytes)throw Error('vector sidecar has a torn tail; explicit repair required');
   const head=Buffer.alloc(VECTOR_HEADER_BYTES);let n=0;while(n<head.length){const count=readSync(fd,head,n,head.length-n,n);if(!count)throw Error('vector sidecar short read');n+=count;}
   checkVectorStoreHeader(head,file);
  }
  const bytes=st.size?records:Buffer.concat([encodeVectorStoreHeader(),records]);if(bytes.length>maxBytes)throw Error('vector append intent bound');
  fsyncSync(fd);syncDir(directory);
  const body=Buffer.from(JSON.stringify({version:2,identity:identity(st),offset:st.size,bytes:bytes.toString('base64'),digest:digest(bytes)}));
  const temp=join(directory,'.resident-vector-intent.'+randomBytes(8).toString('hex')+'.tmp');
  const tmp=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{writeAll(tmp,body);fsyncSync(tmp);}finally{closeSync(tmp);}
  renameSync(temp,join(directory,'.resident-vector-intent.json'));syncDir(directory);afterIntent();
  if(fstatSync(fd).size!==st.size)throw Error('vector sidecar changed before append');
  writeAll(fd,bytes);afterWrite();fsyncSync(fd);
 }finally{closeSync(fd);}
 // Readback verifies exact complete bytes before retiring the intent.
 recoverResidentVectors(directory);
}
