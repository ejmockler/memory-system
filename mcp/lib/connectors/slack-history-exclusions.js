import fs from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {dirname, join} from 'node:path';
// Only source identifiers and native audience classes belong in this cursor.
const channelPattern = /^slack:[A-Z][A-Z0-9]{1,31}:[A-Z][A-Z0-9]{1,31}$/;
const messagePattern = /^slack:[A-Z][A-Z0-9]{1,31}:[A-Z][A-Z0-9]{1,31}:[0-9]{1,16}\.[0-9]{6}$/;
const scopes = new Set(['public_channel','private_channel','im','mpim','blocked']);
const isRecord = x => x !== null && typeof x === 'object' && !Array.isArray(x);
export function validHistoryEvidence(e) {
  return isRecord(e) && Object.keys(e).length === 6 && Array.isArray(e.ambiguous) && e.ambiguous.length <= 128 &&
    e.ambiguous.every(team => typeof team === 'string' && /^[A-Z][A-Z0-9]{1,31}$/.test(team)) && isRecord(e.channels) && isRecord(e.members) &&
    Object.entries(e.members).length <= 8192 &&
    Object.entries(e.members).every(([key,v])=>channelPattern.test(key) && ['member','blocked'].includes(v)) && Array.isArray(e.restricted) && e.restricted.length <= 8192 && e.restricted.every(k=>typeof k==='string' && messagePattern.test(k)) && Array.isArray(e.removed) && typeof e.overflow === 'boolean' &&
    e.removed.length <= 8192 && Object.entries(e.channels).length <= 8192 &&
    e.removed.every(k=>typeof k==='string' && messagePattern.test(k)) &&
    Object.entries(e.channels).every(([k,v])=>channelPattern.test(k) && scopes.has(v));
}
export function historyState(value) {
  if (!validHistoryEvidence(value)) throw Error('slack_history_evidence_invalid');
  return {channels:value.channels, members:value.members, removed:new Set(value.removed), restricted:new Set(value.restricted), overflow:value.overflow};
}
export function mergeHistoryExclusions(previous, evidence, retained, restored = [], coherent = false) {
  if (!validHistoryEvidence(evidence) || (previous && !validHistoryEvidence(previous))) throw Error('slack_history_evidence_invalid');
  const removed = new Set(previous?.removed);
  const restricted = new Set(previous?.restricted);
  if (coherent) for (const base of restored) restricted.delete(base);
  const ambiguous = new Set(evidence.ambiguous);
  const permitsRelease = key => coherent && !ambiguous.has(key.split(':')[1]);
  const channels = {...previous?.channels};
  const members = {...previous?.members};
  let overflow = previous?.overflow === true || evidence.overflow;
  // Scope authorization can update even when that channel has no cached messages.
  const trackedChannels = new Set(Object.keys(retained).map(base=>base.slice(0,base.lastIndexOf(':'))));
  for (const [key,scope] of Object.entries(evidence.channels)) {
    if (!trackedChannels.has(key)) continue;
    if (permitsRelease(key) || !Object.hasOwn(channels,key) || channels[key]===scope) channels[key]=scope;
    else channels[key]='blocked';
  }
  for (const [key,member] of Object.entries(evidence.members)) {
    if (trackedChannels.has(key) && (permitsRelease(key) || member==='blocked')) members[key] = member;
  }
  for (const base of evidence.removed) if (Object.hasOwn(retained,base)) removed.add(base);
  for (const base of evidence.restricted) if (Object.hasOwn(retained,base)) restricted.add(base);
  if (restricted.size>8192 || Object.keys(members).length>8192 || Object.keys(channels).length>8192 || removed.size>8192) overflow=true;
  if (overflow) return {ambiguous:[],channels:previous?.channels??{},members:previous?.members??{},removed:previous?.removed??[],restricted:previous?.restricted??[],overflow:true};
  return {ambiguous:[],channels,members,removed:[...removed],restricted:[...restricted],overflow:false};
}

const authorityPath = cursor => join(dirname(cursor),'slack-history-exclusions.json');
const sameFile = (a,b) => ['dev','ino','size','ctimeNs','mtimeNs'].every(k=>a[k]===b[k]);
const digestOf = bytes => createHash('sha256').update(bytes).digest('hex');
export function openHistoryAuthority(cursor) {
  const path = authorityPath(cursor);
  let fd;
  try {fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch (e) {
    if(e.code!=='ENOENT') throw e;
    return {value:null,digest:null,previous:null,verify(){
      try {fs.lstatSync(path);return false;}catch(e){return e.code==='ENOENT';}
    }};
  }
  try {
    const stat=fs.fstatSync(fd,{bigint:true});
    if (!stat.isFile() || stat.nlink!==1n || stat.uid!==BigInt(process.getuid()) ||
        (stat.mode & 0o077n)!==0n || stat.size>4n*1024n*1024n) throw Error('slack_history_authority_invalid');
    const bytes=fs.readFileSync(fd);
    const envelope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    if (!isRecord(envelope) || envelope.version!==1 || Object.keys(envelope).length!==3 ||
        !(envelope.previous===null || (typeof envelope.previous==='string' && /^[a-f0-9]{64}$/.test(envelope.previous))))
      throw Error('slack_history_authority_invalid');
    const value=envelope.evidence;
    if (!validHistoryEvidence(value) || !sameFile(stat,fs.fstatSync(fd,{bigint:true}))) throw Error('slack_history_authority_invalid');
    const verify=()=>{try {return sameFile(stat,fs.lstatSync(path,{bigint:true}));}catch{return false;}};
    if(!verify())throw Error('slack_history_authority_changed');
    return {value,digest:digestOf(bytes),previous:envelope.previous,verify};
  } finally {fs.closeSync(fd);}
}

// All supported producers serialize under the shared Slack source transaction.
// Publish the negative authority durably before acknowledging its digest in the cursor.
export function publishHistoryAuthority(cursor,old,value,acknowledged=old.digest) {
  if(!old.verify())throw Error('slack_history_authority_changed');
  if(old.value && JSON.stringify(value)===JSON.stringify(old.value))return old.digest;
  const bytes=Buffer.from(JSON.stringify({version:1,previous:acknowledged,evidence:value}));
  const digest=digestOf(bytes);
  const path=authorityPath(cursor),temp=path+'.tmp-'+randomUUID();
  fs.mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const fd=fs.openSync(temp,'wx',0o600);
  try {
    try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
    if(!old.verify())throw Error('slack_history_authority_changed');
    fs.renameSync(temp,path);
    const dir=fs.openSync(dirname(path),'r');
    try {fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
  }finally{try{fs.unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}}
  return digest;
}
