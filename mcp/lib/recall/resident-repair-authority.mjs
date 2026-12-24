import {CAPS} from '../validation.js';
// Bounded, restartable projections; source files remain the authority.
import {lstatSync,opendirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {RepairAuthorityProjection} from './repair-authority-projection.mjs';
import {rowToIndexEntry} from './index-cache.js';
import {predicateMaskForCandidate} from './hard-gates.js';
import {VECTOR_STORE_FILENAME,assertVectorStoreMigrated} from './vector-store.js';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const stamp=path=>{try{const s=lstatSync(path);if(s.isSymbolicLink())throw Error('authority symlink');return [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs];}catch(e){if(e.code==='ENOENT')return null;throw e;}};
class Excluded extends Error {}
export class ResidentRepairAuthority {
  constructor({root,modelVersion,pageBytes=1024*1024,projectionRoot=join(root,'storage/repair-projections')}) {
    if(modelVersion!==CAPS.ACTIVE_EMBED_MODEL_VERSION)throw Error('resident authority requires active model');
    if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(modelVersion))throw Error('invalid model');
    this.root=root;this.model=modelVersion;this.projections=new Map();this.pins=new Map();
    const files=[['ledger','ledgers/memory.jsonl'],['telegram','storage/sources/telegram.jsonl'],['vectors',`indices/${modelVersion}/${VECTOR_STORE_FILENAME}`],['predicates','policy/predicates.jsonl']];
    const drops=join(root,'storage/salience-sidecars');this.pins.set(drops,stamp(drops));
    if(this.pins.get(drops)){
      const dir=opendirSync(drops);let n=0;
      try{for(let item;(item=dir.readSync());){if(++n>1024)throw Error('drop inventory exceeds bound');if(/^retroactive-drop-.*\.jsonl$/.test(item.name))files.push(['drops',`storage/salience-sidecars/${item.name}`]);}}finally{dir.closeSync();}
    }
    try {for(const [kind,path] of files){
      const full=join(root,path),pin=stamp(full);this.pins.set(full,pin);
      if(!pin){if(kind==='ledger')throw Error('ledger unavailable');if(kind==='vectors')assertVectorStoreMigrated(full);continue;}
      const p=new RepairAuthorityProjection({ledgerPath:full,databasePath:join(projectionRoot,digest([modelVersion,kind,path])+'.sqlite'),kind,pageBytes});
      this.projections.set(path,p);
    }}catch(e){this.close();throw e;}
  }
  close(){for(const p of this.projections.values())p.close();}
  signature(){const ledger=[...this.projections.values()].find(p=>p.kind==='ledger');return digest({pins:[...this.pins].filter(([p])=>!p.includes('/indices/')&&p!==join(this.root,'ledgers/memory.jsonl')),policy:ledger.db.prepare('SELECT value FROM state WHERE key=?').get('policy-revision')?.value??null});}
  advance() {
    // At most one page per turn. Partial tails do not schedule quiet retries.
    let partial=false;
    const all=[...this.projections.values()],db=all[0].db;
    const start=Number(db.prepare('SELECT value FROM state WHERE key=?').get('next-page')?.value||0)%all.length;
    for(let i=0;i<all.length;i++) {
      const index=(start+i)%all.length,p=all[index];
      const pin=this.pins.get(p.path),state=p.state();
      if(state?.checkpoint?.eof===pin[2])continue;
      const result=p.advance();
      if(result.advanced){db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run('next-page',String((index+1)%all.length));return {ready:false,hasMore:true,reason:'authority-catchup',bytes:result.bytes};}
      partial ||= !!result.partial;
    }
    return {ready:!partial,hasMore:false,reason:partial?'authority-partial':'authority-ready'};
  }
  assertCurrent() {
    for(const [path,pin] of this.pins)if(!path.includes('/indices/')&&JSON.stringify(stamp(path))!==JSON.stringify(pin))throw Error('authority changed; bounded catchup required');
    for(const p of this.projections.values())if(p.kind!=='vectors')p.assertCurrent();
  }
  records(kind,ids){const p=[...this.projections.values()].find(p=>p.kind===kind);return p?p.records(ids):new Map();}
  authorize(ids,now=Date.now()) {
    this.assertCurrent();
    const ledger=[...this.projections.values()].find(p=>p.kind==='ledger');
    const selected=ledger.select(ids),excluded=[...selected.excluded],unresolved=[...selected.unresolved],entries=new Map(),expiries=[];
    const refs=[...new Set(selected.rows.flatMap(r=>(r.source_refs||[]).filter(x=>x.source==='telegram').map(x=>x.source_msg_id)))];
    const telegram=this.records('telegram',refs);
    const predicates=[];
    const pred=[...this.projections.values()].find(p=>p.kind==='predicates');
    if(pred)for(const row of pred.records(pred.recordIds(256)).values()){
      if(typeof row.active!=='boolean')throw Error('predicate active invalid');
      if(!row.active)continue;
      const v=row.query_embedding??row.query_embedding_3072,dim=row.query_embedding?row.embedding_dim:v?.length;
      if(!Array.isArray(v)||!Number.isInteger(dim)||dim<1||v.length!==dim||!v.every(Number.isFinite))throw Error('predicate vector invalid');
      predicates.push({...row,query_embedding:v,embedding_dim:dim});
    }
    const dropped=new Set();for(const p of this.projections.values())if(p.kind==='drops')for(const id of p.records(ids).keys())dropped.add(id);
    const expiry=value=>{if(value==null)return;const date=Date.parse(value);if(!Number.isFinite(date))throw Error('retention-invalid');if(date<=now)throw new Excluded('retention-expired');expiries.push(date);};
    for(const row of selected.rows){try{
      if(dropped.has(row.id))throw new Excluded('retroactively-dropped');
      if(typeof row.content!=='string'||!row.content.trim()||!Array.isArray(row.source_refs)||!row.source_refs.length)throw Error('fact-unsupported');
      expiry(row.expires_at);
      if(!Array.isArray(row.derived_from??[])||(row.derived_from??[]).length)throw Error('derived-authority-unresolved');
      for(const ref of row.source_refs){
        if(ref.consent_basis==='denied')throw new Excluded('consent-denied');
        if(!['first_party','second_party_dm','third_party_explicit','third_party_inferred'].includes(ref.consent_basis))throw Error('consent-unknown');
        if(ref.source==='telegram'){
          const source=telegram.get(ref.source_msg_id),raw=source?.raw_content;
          if(source?.source_policy?.consent_basis==='denied')throw new Excluded('consent-denied');
          if(!source||!raw||!['first_party','second_party_dm','third_party_explicit','third_party_inferred'].includes(source.source_policy?.consent_basis))throw Error('telegram-authority-missing');
          if(raw.ttl_seconds!=null&&(typeof raw.ttl_seconds!=='number'||!Number.isFinite(raw.ttl_seconds)||raw.ttl_seconds<0))throw Error('telegram-ttl-invalid');
          if(raw.ttl_seconds>0&&raw.ttl_seconds<=604800&&raw.is_self!==true)throw new Excluded('telegram-ttl');
          expiry(source.expires_at);expiry(source.source_policy?.expires_at);
        }
      }
      const entry=rowToIndexEntry(row,this.model);
      if(predicateMaskForCandidate(entry,null,predicates).masked)throw new Excluded('predicate');
      entries.set(row.id,entry);
    }catch(e){(e instanceof Excluded?excluded:unresolved).push({id:row.id,reason:e.message});}}
    this.assertCurrent();
    return {entries,predicates,excluded,unresolved,assertCurrent:()=>{this.assertCurrent();if(expiries.some(e=>e<=Date.now()))throw Error('retention changed before publication');}};
  }
}
