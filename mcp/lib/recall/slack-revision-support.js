import {historyState,openHistoryAuthority} from '../connectors/slack-history-exclusions.js';
import {quoteVisibilityGate} from '../connectors/slack-quote-visibility.js';
import {revisionIdentity} from '../messaging/slack-revision-identity.js';
import fs from 'node:fs';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {canonicalJson} from '../validation.js';
import {STORAGE_DIR,POLICY_DIR,connectorStatePath} from '../config.js';
const hash = b=>createHash('sha256').update(b).digest('hex');
const privateFile = s=>s.isFile() && s.nlink===1 && (!process.getuid || s.uid===process.getuid());
function readPrivate(path,max=64*1024*1024) {
  const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {const s=fs.fstatSync(fd);if(!privateFile(s)||s.size>max)throw Error('slack_revision_file_refused');return {bytes:fs.readFileSync(fd),stat:s};}
  finally {fs.closeSync(fd);}
}
const pathsDefault={source:join(STORAGE_DIR,'sources/slack.jsonl'),cursor:connectorStatePath('slack'),policy:POLICY_DIR,database:join(STORAGE_DIR,'slack-revision-support.sqlite')};
function policyFiles(paths){return fs.readdirSync(paths.policy).filter(n=>/^policy-events-\d{4}-\d{2}\.jsonl$/.test(n)).sort().map(n=>join(paths.policy,n));}
function openIndex(paths,readonly=false){
 if(!readonly){fs.mkdirSync(dirname(paths.database),{recursive:true,mode:0o700});}
 if(fs.existsSync(paths.database)&&!privateFile(fs.lstatSync(paths.database)))throw Error('slack_support_index_refused');
 const db=new DatabaseSync(paths.database,{readOnly:readonly});
 if(!readonly){fs.chmodSync(paths.database,0o600);db.exec(`PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS coverage(path TEXT PRIMARY KEY,dev TEXT,ino TEXT,offset INTEGER,tail TEXT);
 CREATE TABLE IF NOT EXISTS support(target TEXT,source TEXT,id TEXT,receipt TEXT,ref TEXT,PRIMARY KEY(target,source,id,receipt));
 CREATE INDEX IF NOT EXISTS support_target ON support(target);`);}
 return db;
}
// Explicit bootstrap repeats bounded pages; normal watermark uses the same
// incremental primitive. No canonical fact/vector ledger is read or copied.
export function advanceSlackSupport({paths=pathsDefault,maxBytes=1024*1024}={}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1024||maxBytes>16*1024*1024)throw Error('slack_support_bound');
 const db=openIndex(paths);let remaining=maxBytes,complete=true,rows=0;
 try{for(const path of policyFiles(paths)){
  const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{const st=fs.fstatSync(fd);if(!privateFile(st))throw Error('slack_policy_file_refused');
   const c=db.prepare('SELECT * FROM coverage WHERE path=?').get(path);let offset=c?.offset||0;
   if(c&&(c.dev!==String(st.dev)||c.ino!==String(st.ino)||offset>st.size))throw Error('slack_policy_generation_changed');
   const prefix=Buffer.alloc(Math.min(65536,offset));fs.readSync(fd,prefix,0,prefix.length,offset-prefix.length);
   if(c&&hash(prefix)!==c.tail)throw Error('slack_policy_prefix_changed');
   if(offset===st.size){
    if(!c)db.prepare('INSERT INTO coverage VALUES(?,?,?,?,?)').run(path,String(st.dev),String(st.ino),0,hash(Buffer.alloc(0)));
    continue;
   }
   if(remaining===0){complete=false;continue;}
   const bytes=Buffer.alloc(Math.min(st.size-offset,remaining));const n=fs.readSync(fd,bytes,0,bytes.length,offset);remaining-=n;
   const end=bytes.subarray(0,n).lastIndexOf(10)+1;
   if(!end){return {complete:false,rows,bytes:maxBytes-remaining,hold: n===maxBytes?'policy_record_exceeds_page':'policy_partial_record'};}
   const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,end));
   db.exec('BEGIN IMMEDIATE');
   try{for(const line of text.split('\n').slice(0,-1)){
    if(!line.trim())continue;const row=JSON.parse(line);const {checksum,...body}=row;
    const expected=createHash('blake2b512').update(canonicalJson(body)).digest().subarray(0,16).toString('hex');
    if(row.kind==='policy.corroboration'&&checksum!==expected)throw Error('slack_policy_checksum_refused');
    if(row.kind==='policy.corroboration'&&typeof row.target_memory_id==='string'&&typeof row.source_ref?.source==='string'&&typeof row.source_ref?.source_msg_id==='string'){
      db.prepare('INSERT OR IGNORE INTO support VALUES(?,?,?,?,?)').run(row.target_memory_id,row.source_ref.source,row.source_ref.source_msg_id,checksum,JSON.stringify(row.source_ref));
    }rows++;
   }
   offset+=end;const tail=Buffer.alloc(Math.min(65536,offset));fs.readSync(fd,tail,0,tail.length,offset-tail.length);
   db.prepare('INSERT OR REPLACE INTO coverage VALUES(?,?,?,?,?)').run(path,String(st.dev),String(st.ino),offset,hash(tail));db.exec('COMMIT');
   }catch(e){db.exec('ROLLBACK');throw e;}
   if(offset!==fs.fstatSync(fd).size)complete=false;
  }finally{fs.closeSync(fd);}
 }}finally{db.close();}
 return {complete,rows,bytes:maxBytes-remaining};
}

// The Web API producer writes a per-channel checkpoint after its source rows.
// It shares the native message namespace. A missing native authority alone is
// insufficient evidence that an existing tagged row belongs to this producer.
function committedApiRow(row,state,paths) {
 const raw=row?.raw_content;
 if (!raw || raw.capture_method || raw.original_source_msg_id || !state.workspaces ||
     Object.keys(state).some(k=>k.startsWith('cache_') && k!=='cache_seen_ids')) return false;
 const {workspace_id:team, channel_id:channel, ts}=raw;
 if (typeof team!=='string' || !/^[A-Z][A-Z0-9]{1,31}$/.test(team) ||
     typeof channel!=='string' || !/^[A-Z][A-Z0-9]{1,31}$/.test(channel) ||
     typeof ts!=='string' || !/^\d{1,16}\.\d{6}$/.test(ts) ||
     row.source_msg_id!==`slack:${team}:${channel}:${ts}`) return false;
 const {checksum,...body}=row;
 if(row.source!=='slack' || typeof row.id!=='string' || typeof checksum!=='string' ||
    createHash('blake2b512').update(canonicalJson(body)).digest().subarray(0,16).toString('hex')!==checksum) return false;
 const seen=state.workspaces[team]?.channels_seen;
 if (!Array.isArray(seen) || !seen.includes(channel)) return false;
 const proof=join(dirname(paths.source),'slack-cursors',team,channel+'.json');
 const {last_ts:last}=JSON.parse(readPrivate(proof,16*1024).bytes);
 return typeof last==='string' && /^\d{1,16}\.\d{6}$/.test(last) &&
   BigInt(last.replace('.',''))>=BigInt(ts.replace('.',''));
}

// A read snapshot is authoritative only while source and cursor generation
// remain pinned. The capture cursor is a projection, never an EOF guess.
export function slackRevisionSnapshot({paths=pathsDefault,support=true,watermarkRow,maxCursorBytes=64*1024*1024}={}){
 const authority=openHistoryAuthority(paths.cursor);
 let cursor;try{cursor=readPrivate(paths.cursor,maxCursorBytes);}catch(e){if(e.code==='ENOENT' && !authority.value){
   let source;try{source=fs.lstatSync(paths.source);}catch(error){if(error.code!=='ENOENT')throw error;}
   if(!watermarkRow && (!source || source.size===0))return null;
   throw Error('slack_history_restore_required');
 }throw e;}
 const state=JSON.parse(cursor.bytes);const index=state.cache_revision_index;
 if((state.cache_history_digest??null)!==authority.digest || (authority.value && !index))throw Error('slack_history_authority_pending');
 if(!index){
   if(watermarkRow){
     if(!authority.value && committedApiRow(watermarkRow,state,paths))return null;
     throw Error('slack_watermark_authority_pending');
   }
   if (!state.cache_snapshots && fs.existsSync(paths.source) && fs.lstatSync(paths.source).size)
     throw Error('slack_history_restore_required');
   return null;
 }
 const source=fs.lstatSync(paths.source);
 if(!privateFile(source)||index.version!==1||index.identity!==JSON.stringify({dev:String(source.dev),ino:String(source.ino),birth:String(source.birthtimeMs)})||index.offset!==source.size)throw Error('slack_revision_coverage_pending');
 if(!index.entries||Array.isArray(index.entries))throw Error('slack_revision_index_invalid');
 const observations=state.cache_revision_observations||{};
 const validated=new Set();let checkedBytes=0;
 let visibility;
 const eligible=new Map();
 const history=authority.value?historyState(authority.value):null;
 function visible(row,base) {
  if(visibility===undefined)visibility=quoteVisibilityGate(state.cache_quote_visibility);
  return !!visibility && visibility.matches(row,base);
 }
 function validateHead(base,head,readRow=false){
  if(validated.has(base)&&!readRow)return;
  if(!Number.isSafeInteger(head.offset)||head.offset<0||!Number.isSafeInteger(head.length)||head.length<1||head.length>64*1024*1024+1||head.offset+head.length>source.size||checkedBytes+head.length>128*1024*1024)throw Error('slack_revision_head_bound');
  checkedBytes+=head.length;
  const fd=fs.openSync(paths.source,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  let bytes;
  try{const st=fs.fstatSync(fd);if(st.dev!==source.dev||st.ino!==source.ino)throw Error('slack_revision_source_changed');bytes=Buffer.alloc(head.length);if(fs.readSync(fd,bytes,0,bytes.length,head.offset)!==bytes.length)throw Error('slack_revision_head_short');}finally{fs.closeSync(fd);}
  if(bytes.at(-1)!==10)throw Error('slack_revision_head_partial');
  const row=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));const {checksum,...body}=row;
  if(createHash('blake2b512').update(canonicalJson(body)).digest().subarray(0,16).toString('hex')!==checksum||row.source!=='slack'||row.source_msg_id!==head.sourceId||hash(row.raw_content?.text||'')!==head.digest)throw Error('slack_revision_head_invalid');
  const raw=row.raw_content;
  if(raw.original_source_msg_id){
   if(!revisionIdentity(row)||raw.original_source_msg_id!==base||raw.capture_method!=='desktop_cache'||raw.subtype!=='message_changed'||raw.revision_digest_version!==1||raw.revision_text_sha256!==head.digest||!/^\d{1,16}\.\d{6}$/.test(head.edited)||head.sourceId!==`${base}:edit:v1:${head.edited}:${head.digest}`||raw.provider_edited_ts!==head.edited)throw Error('slack_revision_head_lineage');
  }else if(row.source_msg_id!==base)throw Error('slack_revision_head_base');
  validated.add(base);
  return row;
 }
 let db=null;
 function supportDatabase(){
  if(db)return db;
  const opened=openIndex(paths,true);
  try {
   for(const covered of opened.prepare('SELECT * FROM coverage').all()) {
    const path=covered.path;
    const st=fs.lstatSync(path);
    if(!privateFile(st)||!covered||covered.dev!==String(st.dev)||covered.ino!==String(st.ino)||covered.offset>st.size)throw Error('slack_support_coverage_pending');
    const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {const bytes=Buffer.alloc(Math.min(65536,covered.offset));if(fs.readSync(fd,bytes,0,bytes.length,covered.offset-bytes.length)!==bytes.length||hash(bytes)!==covered.tail)throw Error('slack_support_prefix_changed');}finally{fs.closeSync(fd);}
   }
   db=opened;
   return db;
  }catch(error){opened.close();throw error;}
 }
 let closed=false;
 return {
  historyGeneration:authority.digest,
  watermarkDropReason(row) {
   const ref={source:'slack',source_msg_id:row.source_msg_id};
   const base=ref.source_msg_id.split(':edit:v1:')[0];
   if (!history || !Object.hasOwn(index.entries,base)) throw Error('slack_watermark_authority_pending');
   if (!this.current(ref)) return 'slack_revision_superseded';
   const head=validateHead(base,index.entries[base],true);
   if(head.checksum!==row.checksum || head.id!==row.id)throw Error('slack_watermark_head_changed');
   if(history.removed.has(base))return 'slack_history_removed';
   return this.retainedHistory(ref,head) ? null : 'slack_history_restricted';
  },
  currentCapture(ref){
   if(ref.source!=='slack')return true;
   if(typeof ref.source_msg_id!=='string')return false;
   const id=ref.source_msg_id;
   if(eligible.has(id))return eligible.get(id);
   const base=id.split(':edit:v1:')[0];
   const head=Object.hasOwn(index.entries,base) && index.entries[base];
   const observed=observations[base];
   let allowed=false;
   if(head && id===head.sourceId && !state.last_error_kind && !state.cache_oversized_rows &&
      (!observed || ((!observed.disposition || observed.disposition==='RETAINED') && observed.digest===head.digest && !observed.drop_reason)) &&
      this.current(ref)){
    const row=validateHead(base,head,true);
    allowed=visible(row,base);
   }
   eligible.set(id,allowed);
   return allowed;
  },
  retainedHistory(ref, retainedRow) {
   if (ref.source!=='slack') return true;
   if (!this.current(ref)) return false;
   if (!history) return true;
   const base=ref.source_msg_id.split(':edit:v1:')[0];
   if (history.overflow || history.removed.has(base) || history.restricted.has(base)) return false;
   const channel=base.slice(0,base.lastIndexOf(':'));
   if (history.members[channel]==='blocked') return false;
   const scope=history.channels[channel];
   if (!scope) return true;
   if (scope==='blocked') return false;
   const head=index.entries[base];
   if (!head && !retainedRow) return false;
   const row=retainedRow || validateHead(base,head,true);
   return row.raw_content?.channel_kind===scope;
  },
  readRetainedMessage(id){
   const base=id.split(':edit:v1:')[0];
   const head=Object.hasOwn(index.entries,base) && index.entries[base];
   const observed=observations[base];
   if(!head || head.length>128*1024 || state.last_error_kind || state.cache_oversized_rows ||
      (observed && ((observed.disposition && observed.disposition!=='RETAINED') || observed.digest!==head.digest || observed.drop_reason)) ||
      (id!==base && id!==head.sourceId))return null;
   const row=validateHead(base,head,true);
   return this.retainedHistory({source:'slack',source_msg_id:head.sourceId},row) && visible(row,base) ? row:null;
  },
  current(ref){
   if(ref.source!=='slack')return true;
   const id=ref.source_msg_id;if(typeof id!=='string')return false;
   const base=id.split(':edit:v1:')[0],head=index.entries[base],observed=observations[base];
   if(!head)return !id.includes(':edit:v1:');
   if(head.edited||observed?.edited||id.includes(':edit:v1:'))validateHead(base,head);
   if(observed?.digest&&observed.digest!==head.digest){
    if(!/^[a-f0-9]{64}$/.test(observed.digest)||!/^\d{1,16}\.\d{6}$/.test(observed.edited))throw Error('slack_revision_observation_invalid');
    const seen=BigInt(observed.edited.replace('.',''));
    const retained=head.edited?BigInt(head.edited.replace('.','')):null;
    if(retained!==null&&seen<retained)return id===head.sourceId;
    if(retained!==null&&seen===retained)throw Error('slack_revision_observation_conflict');
    if(observed.disposition!=='DROP'||typeof observed.drop_reason!=='string'||!observed.drop_reason)throw Error('slack_revision_observation_pending');
    return false;
   }
   return id===head.sourceId;
  },
  support(target){const rows=supportDatabase().prepare('SELECT source,id,ref FROM support WHERE target=? LIMIT 257').all(target);if(rows.length>256)throw Error('slack_support_fanout_refused');return rows.map(r=>JSON.parse(r.ref));},
  verify(){if(!authority.verify())throw Error('slack_history_authority_changed');if(visibility && !visibility.verify())throw Error('slack_cache_visibility_changed');const now=readPrivate(paths.cursor,maxCursorBytes),s=fs.lstatSync(paths.source);if(!now.bytes.equals(cursor.bytes)||s.dev!==source.dev||s.ino!==source.ino||s.size!==source.size||s.mtimeMs!==source.mtimeMs||(visibility && s.ctimeMs!==source.ctimeMs))throw Error('slack_revision_snapshot_changed');},
  close(){if(!closed){closed=true;db?.close();}}
 };
}

// Only Slack source support changes. Existing hard gates run afterwards and
// remain authoritative over target exclusions, consent and derivation policy.
export function projectSlackRevisionRows(rows,{paths=pathsDefault,revokedSources=new Set()}={}){
 const rejected=new Set();
 const affected=[...rows].filter(([,row])=>Array.isArray(row.source_refs)&&row.source_refs.some(ref=>ref.source==='slack'));
 if(!affected.length)return {rejected,verify:()=>true};
 if(typeof revokedSources==='function')revokedSources=revokedSources();
 let snapshot, unavailable=false;
 try {snapshot=slackRevisionSnapshot({paths,support:false});}
 catch {unavailable=true;}
 if(!snapshot && !unavailable)return {rejected,verify:()=>true};
 const allowed=ref=>!revokedSources.has(ref.source) && (ref.source!=='slack' || (!unavailable && snapshot.retainedHistory(ref)));
 const dependent=new Set(affected.map(([id])=>id));
 const children=new Map();
 for(const [id,row] of rows){
  for(const parent of Array.isArray(row.derived_from)?row.derived_from:[]){
   if(!children.has(parent))children.set(parent,[]);
   children.get(parent).push(id);
  }
 }
 for(const parent of dependent){
  for(const child of children.get(parent)??[])dependent.add(child);
 }
 try {
  for(const [id,row] of affected){
   try {
    const direct=row.source_refs;
    const current=direct.filter(allowed);
    if(current.length===direct.length)continue;
    let extra=[];
    // Independent direct support needs no ancillary database. Missing or stale
    // corroboration coverage holds this fact only, never unrelated recall.
    if(!current.length)extra=(snapshot?.support(id)??[]).filter(allowed);
    const unique=new Map([...current,...extra].map(ref=>[JSON.stringify([ref.source,ref.source_msg_id]),ref]));
    if(!unique.size){rejected.add(id);continue;}
    rows.set(id,{...row,parties:[],raw_content:undefined,source_refs:[...unique.values()],source:[...unique.values()][0].source,
     provenance:{...row.provenance,conversation_id:null},features:{...row.features,raw_content:undefined,attribution:{},thread_keys:{}}});
   }catch {rejected.add(id);}
  }
  try {snapshot?.verify();}catch {for(const [id] of affected)rejected.add(id);}
  let finalChecked=false, finalValid=false;
  return {rejected,verify:(id)=>{if(rejected.has(id))return false;if(!dependent.has(id))return true;if(!finalChecked){finalChecked=true;try{snapshot?.verify();finalValid=true;}catch{finalValid=false;}}return finalValid;}};
 }finally {snapshot?.close();}
}
