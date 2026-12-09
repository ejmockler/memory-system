// Explicit repair only: immutable facts remain authoritative; no new fact rows.
import {appendFileSync, mkdirSync, fsyncSync, lstatSync, openSync, readSync, closeSync, readdirSync, fstatSync, constants} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {rowToIndexEntry, journalIndexAdd, journalIndexVector} from './index-cache.js';
import {loadActivePredicates, predicateMaskForCandidate} from './hard-gates.js';
import {planEmbedItems} from '../../scripts/reembed-local-4096.mjs';
import {CAPS} from '../validation.js';
import {l2Renormalize} from '../vector-math.js';

class Excluded extends Error {}
const same = (a,b) => ['dev','ino','size','mtimeMs','ctimeMs'].every(k=>a[k]===b[k]);
// One pinned regular-file descriptor; 64 KiB reads and a hard line bound.
// Invalid UTF-8/JSON and partial tails are uncertainty, never authorization.
function scan(path, consume, optional = false) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw Error('repair authority is not regular');
    const chunk = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let position = 0, pending = Buffer.alloc(0);
    while (position < before.size) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, before.size-position), position);
      if (!n) throw Error('repair authority short read');
      position += n;
      let start = 0;
      for (let i = 0; i < n; i++) {
        if (chunk[i] !== 10) continue;
        const part = chunk.subarray(start,i);
        if (pending.length + part.length > 16 * 1024 * 1024) throw Error('repair authority line too large');
        const line = decoder.decode(pending.length ? Buffer.concat([pending,part]) : part);
        if (line.trim()) consume(JSON.parse(line));
        pending = Buffer.alloc(0);
        start = i+1;
      }
      if (pending.length + n-start > 16 * 1024 * 1024) throw Error('repair authority line too large');
      pending = Buffer.concat([pending,chunk.subarray(start,n)]);
    }
    if (pending.length) throw Error('repair authority has partial tail');
    if (!same(before,fstatSync(fd)) || !same(before,lstatSync(path))) throw Error('repair authority changed');
    return before;
  } finally { closeSync(fd); }
}
function assertPins(pins){for(const [path,pin] of pins) {
  if(pin===null){try{lstatSync(path);}catch(e){if(e.code==='ENOENT')continue;throw e;}throw Error('repair authority appeared');}
  if(!same(pin,lstatSync(path)))throw Error('repair authority changed');
}}
function validateSelection(ids,modelVersion) {
  if(modelVersion!==CAPS.ACTIVE_EMBED_MODEL_VERSION)throw Error('invalid repair model');
  if(!Array.isArray(ids)||!ids.length||ids.length>1000||new Set(ids).size!==ids.length||ids.some(id=>!/^mem_[a-zA-Z0-9_-]+$/.test(id)))throw Error('invalid bounded repair selection');
}
const supportedRepairConsent = new Set(['first_party', 'second_party_dm', 'third_party_explicit', 'third_party_inferred']);

export async function authorizeRepair(ids,{root,modelVersion,now=Date.now()}={}) {
  validateSelection(ids,modelVersion);
  const wanted=new Set(ids), rows=new Map(), policies=[], rescinded=new Set(), pins=[], expiries=[];
  const ledger=join(root,'ledgers/memory.jsonl');
  pins.push([ledger,scan(ledger,row=>{
    if(wanted.has(row.id)){if(rows.has(row.id))throw Error('duplicate repair fact');rows.set(row.id,row);}
    if(row.kind==='policy'&&['excise','connector_revoke','rescind'].includes(row.policy_kind))policies.push(row);
  })]);
  for(const p of policies)if(p.policy_kind==='rescind')for(const id of p.targets||[])rescinded.add(id);
  const predicatePath=join(root,'policy/predicates.jsonl');
  const predicateRows=new Map();
  pins.push([predicatePath,scan(predicatePath,row=>{
    if(!row || typeof row.predicate_id!=='string' || typeof row.active!=='boolean')throw Error('repair predicate malformed');
    predicateRows.set(row.predicate_id,row);
  },true)]);
  const predicates=await loadActivePredicates({policy_dir:join(root,'policy')});
  const active=[...predicateRows.values()].filter(row=>row.active);
  if(active.length!==predicates.length || active.some(row=>!predicates.some(p=>p.predicate_id===row.predicate_id)) || predicates.some(p=>!p.query_embedding.every(Number.isFinite)))throw Error('repair predicate authority incomplete');
  const dropped=new Set();
  const drops=join(root,'storage/salience-sidecars');
  let directory=null;
  try{directory=lstatSync(drops);if(!directory.isDirectory()||directory.isSymbolicLink())throw Error('repair policy directory invalid');}catch(e){if(e.code!=='ENOENT')throw e;}
  pins.push([drops,directory]);
  if(directory)for(const name of readdirSync(drops).filter(n=>/^retroactive-drop-.*\.jsonl$/.test(n))) {
    const path=join(drops,name);
    pins.push([path,scan(path,row=>{if(wanted.has(row.target_memory_id))dropped.add(row.target_memory_id);})]);
  }
  const telegram=new Map();
  for(const row of rows.values())for(const ref of row.source_refs||[])if(ref.source==='telegram')telegram.set(ref.source_msg_id,null);
  if(telegram.size){const path=join(root,'storage/sources/telegram.jsonl');pins.push([path,scan(path,row=>{if(telegram.has(row.source_msg_id))telegram.set(row.source_msg_id,row);})]);}
  const entries=new Map(), excluded=[];
  for(const id of ids){
    try {
    if(dropped.has(id))throw new Excluded('retroactively-dropped');
    const row=rows.get(id);
    if(!row||row.kind!=='fact'||typeof row.content!=='string'||!row.content.trim()||!Array.isArray(row.source_refs)||!row.source_refs.length)throw Error('repair fact missing or unsupported');
    for(const p of policies)if(p.active!==false&&!rescinded.has(p.id)&&
      (p.policy_kind==='excise'&&(p.targets||[]).includes(id)||p.policy_kind==='connector_revoke'&&row.source_refs.some(r=>r.source===p.target_source)))throw new Excluded('excised-or-revoked');
    if(row.expires_at!=null){const expiry=Date.parse(row.expires_at);if(!Number.isFinite(expiry))throw Error('repair retention invalid');if(expiry<=now)throw new Excluded('retention-expired');expiries.push(expiry);}
    // Repairs do not infer permission from absent consent or unknown derivation.
    if((row.derived_from||[]).length)throw Error('derived repair requires separate authority');
    for(const ref of row.source_refs){
      if(ref.consent_basis==='denied')throw new Excluded('consent-denied');
      if(!supportedRepairConsent.has(ref.consent_basis))throw Error('repair consent unknown');
      if(ref.source==='telegram'){
        const source=telegram.get(ref.source_msg_id),rc=source?.raw_content;
        if(source?.source_policy?.consent_basis==='denied')throw new Excluded('consent-denied');
        if(!source||!supportedRepairConsent.has(source.source_policy?.consent_basis)||!rc)throw Error('telegram repair source authority missing');
        if(rc.ttl_seconds!=null && (typeof rc.ttl_seconds!=='number'||!Number.isFinite(rc.ttl_seconds)||rc.ttl_seconds<0))throw Error('telegram TTL authority invalid');
        if(rc.ttl_seconds>0&&rc.ttl_seconds<=604800&&rc.is_self!==true)throw new Excluded('telegram-ttl');
        for(const expiry of [source.expires_at,source.source_policy?.expires_at,row.expires_at])if(expiry!=null){if(!Number.isFinite(Date.parse(expiry)))throw Error('repair retention invalid');if(Date.parse(expiry)<=now)throw new Excluded('retention-expired');expiries.push(Date.parse(expiry));}
      }
    }
    const entry=rowToIndexEntry(row,modelVersion);
    if(predicateMaskForCandidate(entry,null,predicates).masked)throw new Excluded('predicate');
    entries.set(id,entry);
    } catch(error) { if(!(error instanceof Excluded))throw error;excluded.push({id,reason:error.message}); }
  }
  assertPins(pins);
  return {entries,predicates,excluded,assertCurrent:()=>{assertPins(pins);if(expiries.some(expiry=>expiry<=Date.now()))throw Error('repair retention changed during publication');}};
}
export async function publishRepair(ids,{root,modelVersion,lexicalOnly=false,embedSelected=null,append=journalIndexAdd,appendVector=journalIndexVector}={}) {
  if(resolve(root)!==resolve(process.env.MEMORY_ROOT||decodeURIComponent(new URL('../../..',import.meta.url).pathname)))throw Error('repair root differs from index authority');
  validateSelection(ids,modelVersion);
  if (embedSelected && (lexicalOnly || ids.length > 16)) throw Error('fresh repair requires at most 16 selected facts');
  const vectors=new Map(), sidecar=join(root,'indices',modelVersion,'vectors.jsonl');
  let sidecarPin = null;
  function readSelectedVectors(selected) {
    return scan(sidecar,row=>{
      if(typeof row.id!=='string')return;
      const base=row.id.replace(/#\d+$/,'');if(!selected.has(base))return;
      if(!Array.isArray(row.v)||row.v.length!==4096||!row.v.every(Number.isFinite))throw Error('repair vector invalid');
      const vector = l2Renormalize(row.v);
      if (vectors.has(row.id) && vectors.get(row.id).some((n,i)=>n!==vector[i])) {
        throw Error('conflicting repair sidecar vectors');
      }
      vectors.set(row.id,vector);
    }, Boolean(embedSelected));
  }
  // Membership is read-only. Take the current policy snapshot after this
  // potentially long scan and before sending any document to the local model.
  if (embedSelected) sidecarPin = readSelectedVectors(new Set(ids));
  const authority = await authorizeRepair(ids,{root,modelVersion});
  let allowed = [...authority.entries.keys()];
  if (!embedSelected && !lexicalOnly && allowed.length) {
    sidecarPin = readSelectedVectors(new Set(allowed));
  }

  const retainedVectorIds = new Set(vectors.keys());
  if(lexicalOnly && authority.predicates.length)throw Error('lexical repair requires resolved predicate vectors');
  let expected = lexicalOnly ? [] : planEmbedItems({
    contents:new Map([...authority.entries].map(([id,entry])=>[id,{content:entry.content}])),
    done:new Set(),want:new Set(ids),contextual:false,conversationIndex:null,
  }).items;
  if(!lexicalOnly && allowed.some(id=>!expected.some(item=>item.id===id||item.id.startsWith(id+'#'))))throw Error('repair has no embeddable content');
  if (embedSelected) {
    if (expected.length > 32) throw Error('fresh repair exceeds 32 embedding chunks');
    for (const item of expected) {
      authority.assertCurrent();
      if (vectors.has(item.id)) continue; // Reuse canonical rebuild input; never replace its vector.
      const vector = await embedSelected(item.text, modelVersion);
      authority.assertCurrent();
      if (!Array.isArray(vector) || vector.length !== 4096 || !vector.every(Number.isFinite)) {
        throw Error('invalid local repair vector');
      }
      vectors.set(item.id, l2Renormalize(vector));
    }
  }
  for(const item of expected){
    const vector=vectors.get(item.id),base=item.id.replace(/#\d+$/,'');
    if(!vector)throw Error('repair vector coverage incomplete');
    if(predicateMaskForCandidate(authority.entries.get(base),vector,authority.predicates).masked && allowed.includes(base)){authority.excluded.push({id:base,reason:'predicate'});allowed=allowed.filter(id=>id!==base);}
  }
  expected=expected.filter(item=>allowed.includes(item.id.replace(/#\d+$/,'')));
  authority.assertCurrent();
  if (embedSelected && expected.length) {
    // Explicit one-shot membership scan above, never a resident census.
    assertPins([[sidecar, sidecarPin]]);
    // Preserve the same append-only rebuild input as the regular worker.
    // Excluded facts have been removed, including vector predicate matches.
    mkdirSync(dirname(sidecar), {recursive: true, mode: 0o700});
    const fd = openSync(sidecar, constants.O_RDWR | constants.O_APPEND |
      constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const current = fstatSync(fd);
      if (!current.isFile()) throw Error('invalid repair vector sidecar');
      if (sidecarPin && !same(sidecarPin,current)) throw Error('repair sidecar changed before append');
      if (!sidecarPin && current.size !== 0) throw Error('repair sidecar appeared before append');
      if (current.size) {
        const end = Buffer.alloc(1);
        if (readSync(fd, end, 0, 1, current.size - 1) !== 1 || end[0] !== 10) {
          throw Error('incomplete repair vector sidecar');
        }
      }
      for (const item of expected) {
        if (retainedVectorIds.has(item.id)) continue;
        authority.assertCurrent();
        appendFileSync(fd, JSON.stringify({id: item.id, v: vectors.get(item.id)}) + '\n');
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }
  for(const id of allowed){authority.assertCurrent();append(modelVersion,{factId:id,bm25Entry:authority.entries.get(id),vector:expected.some(item=>item.id===id)?vectors.get(id):null});}
  for(const item of expected)if(item.id.includes('#')){
    authority.assertCurrent();appendVector(modelVersion,{vectorId:item.id,vector:vectors.get(item.id)});
  }
  return {published:allowed.length,publishedIds:allowed,excluded:authority.excluded,lexicalOnly};
}
