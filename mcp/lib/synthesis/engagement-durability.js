// Private durability primitives. Call damping functions only under its writer lock.
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
const hash = value => createHash('sha256').update(value).digest('hex');
const flags = fs.constants;
export function syncDirectory(path) { const fd=fs.openSync(path,flags.O_RDONLY|flags.O_NOFOLLOW);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);} }
export function privateDirectory(path) { fs.mkdirSync(path,{recursive:true,mode:0o700});const st=fs.lstatSync(path);if(!st.isDirectory()||st.isSymbolicLink())throw Error('engagement_invalid_directory');syncDirectory(dirname(path)); }
export function readPrivateJson(path) {
 let fd;try{fd=fs.openSync(path,flags.O_RDONLY|flags.O_NOFOLLOW);}catch(e){if(e.code==='ENOENT')return null;throw e;}
 try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1)throw Error('engagement_invalid_state');return JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}
}
export function atomicJson(path,value) {
 const temp=path+'.tmp.'+randomUUID();const fd=fs.openSync(temp,flags.O_WRONLY|flags.O_CREAT|flags.O_EXCL|flags.O_NOFOLLOW,0o600);
 try{try{writeAll(fd,Buffer.from(JSON.stringify(value)+'\n'));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.renameSync(temp,path);syncDirectory(dirname(path));}catch(e){try{fs.unlinkSync(temp);}catch{}throw e;}
}
function writeAll(fd,bytes){for(let at=0;at<bytes.length;){const n=fs.writeSync(fd,bytes,at,bytes.length-at);if(n<=0)throw Error('engagement_zero_write');at+=n;}}
function readAt(fd,start,length){const result=Buffer.alloc(length);let at=0;while(at<length){const n=fs.readSync(fd,result,at,Math.min(65536,length-at),start+at);if(!n)break;at+=n;}return result.subarray(0,at);}
function paths(root,id){return {pending:join(root,'pending.json'),receipt:join(root,hash(id)+'.json')};}
function checkRecord(record){if(record?.version!==1||typeof record.id!=='string'||!Number.isSafeInteger(record.offset)||record.offset<0||typeof record.line!=='string'||!record.line.endsWith('\n')||record.sha256!==hash(record.line))throw Error('engagement_invalid_intent');}
function verifyIdentity(fd,record){const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.dev!==record.dev||st.ino!==record.ino||st.size<record.offset)throw Error('engagement_damping_identity_changed');return st;}
export function recoverDampingIntent(fd,root,hook=()=>{}) {
 const pending=join(root,'pending.json'),record=readPrivateJson(pending);if(!record)return;
 checkRecord(record);const st=verifyIdentity(fd,record),bytes=Buffer.from(record.line),existing=readAt(fd,record.offset,bytes.length);
 if(!existing.equals(bytes.subarray(0,existing.length))||st.size>record.offset+bytes.length)throw Error('engagement_intent_conflict');
 if(existing.length<bytes.length)writeAll(fd,bytes.subarray(existing.length));
 fs.fsyncSync(fd);hook('effect_synced');
 atomicJson(paths(root,record.id).receipt,record);hook('receipt_synced');
 fs.unlinkSync(pending);syncDirectory(root);
}
export function appendDurableEngagement(fd,root,id,row,hook=()=>{}) {
 if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))throw Error('engagement_invalid_delivery_id');
 privateDirectory(root);recoverDampingIntent(fd,root,hook);
 const p=paths(root,id),prior=readPrivateJson(p.receipt);
 if(prior){checkRecord(prior);if(prior.id!==id)throw Error('engagement_receipt_id_mismatch');const saved=JSON.parse(prior.line);const {ts:oldTs,...oldValue}=saved;const {ts:newTs,...newValue}=row;if(JSON.stringify(oldValue)!==JSON.stringify(newValue))throw Error('engagement_delivery_payload_changed');verifyIdentity(fd,prior);if(hash(readAt(fd,prior.offset,Buffer.byteLength(prior.line)))!==prior.sha256)throw Error('engagement_receipt_bytes_changed');fs.fsyncSync(fd);return JSON.parse(prior.line);}
 const st=fs.fstatSync(fd);if(st.size&&readAt(fd,st.size-1,1)[0]!==10)throw Error('engagement_unowned_partial_damping_tail');const line=JSON.stringify(row)+'\n';
 const record={version:1,id,dev:st.dev,ino:st.ino,offset:st.size,line,sha256:hash(line)};
 atomicJson(p.pending,record);hook('intent_synced');recoverDampingIntent(fd,root,hook);return row;
}

// The queue inode is never renamed/unlinked by this consumer. Producers with
// already-open O_APPEND descriptors remain visible to its durable byte cursor.
export function consumeEngagementQueue(path,apply,{maxSignals=64,maxBytes=1048576}={}) {
 return consume(path,apply,maxSignals,maxBytes);
}
async function consume(path,apply,maxSignals,maxBytes){
 const root=path+'.delivery';privateDirectory(root);
 const base=path.split('/').at(-1);
 const files=fs.readdirSync(dirname(path)).filter(n=>n.startsWith(base+'.draining.')||(n.startsWith(base+'.pending.')&&/^[a-f0-9]{32}$/.test(n.slice((base+'.pending.').length)))).sort().map(n=>join(dirname(path),n));files.push(path);
 let signals=0,bytes=0,backlog=false,quarantined=0;
 for(const file of files){
  let fd;try{fd=fs.openSync(file,flags.O_RDONLY|flags.O_NOFOLLOW);}catch(e){if(e.code==='ENOENT')continue;throw e;}
  try{
   const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1)throw Error('engagement_invalid_queue');
   const key=hash(file),statePath=join(root,key+'.json');let state=readPrivateJson(statePath);
   if(state&&(state.version!==1||state.dev!==st.dev||state.ino!==st.ino||!Number.isSafeInteger(state.offset)||state.offset<0||state.offset>st.size))throw Error('engagement_queue_changed');
   state??={version:1,dev:st.dev,ino:st.ino,offset:0};
   while(state.offset<st.size&&signals<maxSignals&&bytes<maxBytes){
    const chunks=[];let length=0,position=state.offset,complete=false;
    while(position<st.size){const chunk=readAt(fd,position,Math.min(65536,st.size-position)),end=chunk.indexOf(10);const part=end<0?chunk:chunk.subarray(0,end+1);chunks.push(part);length+=part.length;position+=part.length;if(end>=0){complete=true;break;}}
    if(!complete)break; // No acknowledgement of a partial line.
    const line=Buffer.concat(chunks,length);const id=hash(`${file}:${st.dev}:${st.ino}:${state.offset}:`+hash(line));
    let signal,malformed=false;try{signal=JSON.parse(line.toString('utf8'));}catch{malformed=true;}
    try { if(malformed) { const e=Error('engagement_malformed_queue_record');e.quarantine=true;throw e; } await apply(signal,id); }
    catch(e) { if(!e.quarantine)throw e;atomicJson(join(root,id+'.quarantine.json'),{version:1,id,reason:'invalid_signal',line:line.toString('base64')});quarantined++; } // transient failures retain the record
    fs.fsyncSync(fd);state={...state,offset:position};atomicJson(statePath,state);signals++;bytes+=length;
   }
   if(file.startsWith(path+'.pending.')&&state.offset===st.size){fs.unlinkSync(file);syncDirectory(dirname(file));}
   if(state.offset<fs.fstatSync(fd).size&&(signals>=maxSignals||bytes>=maxBytes))backlog=true;
  }finally{fs.closeSync(fd);}
  if(signals>=maxSignals||bytes>=maxBytes){backlog=true;break;}
 }
 return {signals,backlog,progress:signals>0,quarantined};
}

// Persist the complete effect plan before the first write. Detector/configuration
// changes on restart cannot change partially delivered results.
export function engagementEffectPlan(queuePath,id,build){
 const root=queuePath+'.delivery';privateDirectory(root);const path=join(root,id+'.plan.json');const prior=readPrivateJson(path);
 if(prior){if(prior.version!==1||prior.id!==id||!Array.isArray(prior.rows))throw Error('engagement_invalid_plan');return prior.rows;}
 const rows=build();atomicJson(path,{version:1,id,rows});return rows;
}
