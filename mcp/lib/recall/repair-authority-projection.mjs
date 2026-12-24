// Private resumable authority projection. Derived offsets are never fact truth.
import {DatabaseSync} from 'node:sqlite';
import {openSync,closeSync,readSync,fstatSync,lstatSync,mkdirSync,chmodSync,constants} from 'node:fs';
import {dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {captureCheckpoint,verifyPrefix,readAppended,emptyCheckpoint,serializeCheckpoint,deserializeCheckpoint} from '../synthesis/ledger-checkpoint.js';
import {openVectorStore,forEachVectorRecord,readVectorRecordAt,decodeVectorId,decodeVector,isVectorRecordBoundary,VECTOR_HEADER_BYTES,VECTOR_RECORD_BYTES} from './vector-store.js';
const hash = text => createHash('sha256').update(text).digest('hex');
const identity = st => `${st.dev}:${st.ino}`;
export class RepairAuthorityProjection {
  constructor({ledgerPath,databasePath,pageBytes=1024*1024,maxLineBytes=16*1024*1024,kind="ledger"}) {
    if(!Number.isSafeInteger(pageBytes)||pageBytes<65536||pageBytes>16*1024*1024)throw Error('invalid projection page bound');
    if(!['ledger','telegram','vectors','predicates','drops'].includes(kind))throw Error('invalid projection kind');
    this.kind=kind;
    this.path=ledgerPath;this.pageBytes=pageBytes;this.maxLineBytes=maxLineBytes;
    mkdirSync(dirname(databasePath),{recursive:true,mode:0o700});
    try { const st=lstatSync(databasePath);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw Error('unsafe projection database'); } catch(e){if(e.code!=='ENOENT')throw e;}
    this.db=new DatabaseSync(databasePath);chmodSync(databasePath,0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS facts (id TEXT PRIMARY KEY, offset INTEGER NOT NULL, length INTEGER NOT NULL, digest TEXT NOT NULL, copies INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS exclusions (event TEXT NOT NULL, target TEXT, source TEXT, active INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS exclusions_target ON exclusions(target);
      CREATE INDEX IF NOT EXISTS exclusions_source ON exclusions(source);
      CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, offset INTEGER NOT NULL, length INTEGER NOT NULL, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rescinds (event TEXT PRIMARY KEY);
    `);
    const schema=this.db.prepare('SELECT value FROM state WHERE key=?').get('schema');
    if(schema&&schema.value!==`resident-v1:${kind}`)throw Error('projection schema differs');
    this.db.prepare('INSERT OR IGNORE INTO state VALUES (?,?)').run('schema',`resident-v1:${kind}`);
    const path=this.db.prepare('SELECT value FROM state WHERE key=?').get('path');
    if(path&&path.value!==ledgerPath)throw Error('projection ledger differs');
    this.db.prepare('INSERT OR IGNORE INTO state VALUES (?,?)').run('path',ledgerPath);
  }
  close(){this.db.close();}
  state(){const row=this.db.prepare('SELECT value FROM state WHERE key=?').get('coverage');return row?JSON.parse(row.value):null;}
  // The vector store is packed binary, not JSONL: it is paged by whole
  // records. Its checkpoint is the covered end offset plus a digest of the
  // last covered record (or of the header alone), re-read to verify the prefix.
  vectorWitness(store,eof){
    if(eof===0)return hash(Buffer.alloc(0));
    const from=Math.max(0,eof-VECTOR_RECORD_BYTES),bytes=Buffer.alloc(eof-from);let used=0;
    while(used<bytes.length){const n=readSync(store.fd,bytes,used,bytes.length-used,from+used);if(!n)throw Error('vector witness short read');used+=n;}
    return hash(bytes);
  }
  vectorPrefixHolds(store,cp){
    return !!cp&&Number.isSafeInteger(cp.eof)&&(cp.eof===0||isVectorRecordBoundary(cp.eof))&&cp.eof<=store.dataEnd&&this.vectorWitness(store,cp.eof)===cp.witness;
  }
  advanceVectors() {
    const st=lstatSync(this.path);
    if(!st.isFile()||st.isSymbolicLink())throw Error('projection input not regular');
    const previous=this.state(),from=previous?previous.checkpoint:{eof:0};
    if(previous&&previous.identity!==identity(st))throw Error('projection identity changed; explicit rebuild required');
    const store=openVectorStore(this.path);
    try {
      if(identity(store.stat)!==identity(st))throw Error('projection changed during page');
      if(previous&&!this.vectorPrefixHolds(store,from))throw Error('projection prefix changed; explicit rebuild required');
      // Whole records only. A torn tail is never covered and reports partial.
      const start=from.eof===0?Math.min(VECTOR_HEADER_BYTES,store.dataEnd):from.eof;
      const count=Math.min(Math.floor(this.pageBytes/VECTOR_RECORD_BYTES),(store.dataEnd-start)/VECTOR_RECORD_BYTES);
      const target=start+count*VECTOR_RECORD_BYTES;
      if(target===from.eof){
        if(!previous&&store.size===0)this.db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run('coverage',JSON.stringify({identity:identity(st),checkpoint:{eof:0,witness:this.vectorWitness(store,0)}}));
        return {advanced:false,covered:from.eof,observed:store.size,complete:from.eof===store.size,partial:from.eof<store.size};
      }
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const save=this.db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)');
        if(count)forEachVectorRecord(store,{start,end:target},(id,record,offset)=>{
          if(id===null)throw Error('projection record identity invalid');
          save.run(id,offset,VECTOR_RECORD_BYTES,hash(record));
        });
        const to={eof:target,witness:this.vectorWitness(store,target)};
        if(identity(lstatSync(this.path))!==identity(st)||!this.vectorPrefixHolds(store,to))throw Error('projection changed during page');
        this.db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run('coverage',JSON.stringify({identity:identity(st),checkpoint:to}));
        this.db.exec('COMMIT');
        return {advanced:true,covered:target,observed:store.size,complete:target===store.size,bytes:target-from.eof};
      } catch(error){this.db.exec('ROLLBACK');throw error;}
    } finally {store.close();}
  }
  advance() {
    if(this.kind==='vectors')return this.advanceVectors();
    const st=lstatSync(this.path);
    if(!st.isFile()||st.isSymbolicLink())throw Error('projection input not regular');
    const previous=this.state(),from=previous?deserializeCheckpoint(previous.checkpoint):emptyCheckpoint();
    if(previous&&(!from||previous.identity!==identity(st)))throw Error('projection identity changed; explicit rebuild required');
    if(previous&&!verifyPrefix(this.path,from).ok)throw Error('projection prefix changed; explicit rebuild required');
    const target=Math.min(st.size,from.eof+this.pageBytes);
    let to=captureCheckpoint(this.path,{prev:from,upTo:target});
    if(!to)throw Error('projection checkpoint unavailable');
    // One existing supported oversized complete row may exceed the ordinary
    // page. This escalation is capped; partial/oversized authority is not skipped.
    if(to.eof===from.eof&&st.size>from.eof)to=captureCheckpoint(this.path,{prev:from,upTo:Math.min(st.size,from.eof+this.maxLineBytes+1)});
    if(!to||to.eof<from.eof||to.eof-from.eof>this.maxLineBytes+1)throw Error('projection page unavailable');
    if(to.eof===from.eof){
      if(st.size-from.eof>this.maxLineBytes)throw Error('projection authority line exceeds bound');
      if(!previous&&st.size===0)this.db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run('coverage',JSON.stringify({identity:identity(st),checkpoint:serializeCheckpoint(to)}));
      return {advanced:false,covered:from.eof,observed:st.size,complete:from.eof===st.size,partial:from.eof<st.size};
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let offset=from.eof;
      const hasDispositions=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dispositions'").get();
      const result=readAppended(this.path,from,to,(text,lineOffset,lineLength)=>{
        // readAppended supplies byte offsets; verify API use rather than
        // deriving positions from JSON serialization or JavaScript length.
        if(text.includes('\ufffd')) {
          const fd=openSync(this.path,constants.O_RDONLY|constants.O_NOFOLLOW);
          try {
            const bytes=Buffer.alloc(lineLength);let used=0;
            while(used<bytes.length){const n=readSync(fd,bytes,used,Math.min(65536,bytes.length-used),lineOffset+used);if(!n)throw Error('authority UTF-8 short read');used+=n;}
            if(new TextDecoder('utf-8',{fatal:true}).decode(bytes)!==text)throw Error('authority changed during UTF-8 validation');
          } finally {closeSync(fd);}
        }
        const row=JSON.parse(text);
        if(!row||typeof row!=='object'||Array.isArray(row))throw Error('malformed authority row');
        if(this.kind!=='ledger'){
          const key=row[this.kind==='telegram'?'source_msg_id':this.kind==='predicates'?'predicate_id':this.kind==='drops'?'target_memory_id':'id'];
          if(typeof key!=='string'||!key)throw Error('projection record identity invalid');
          this.db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)').run(key,lineOffset,lineLength,hash(text));
        }
        if(this.kind==='ledger'&&row.kind==='fact'){
          if(typeof row.id!=='string')throw Error('malformed fact identity');
          this.db.prepare(`INSERT INTO facts VALUES (?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET offset=excluded.offset,length=excluded.length,digest=excluded.digest,copies=copies+1`).run(row.id,lineOffset,lineLength,hash(text));
          if(hasDispositions)this.db.prepare("UPDATE dispositions SET signature='fact-arrived' WHERE id=? AND status='unresolved'").run(row.id);
        }
        if(this.kind==='ledger'&&row.kind==='policy')this.foldPolicy(row,lineOffset);
        offset=lineOffset+lineLength;
      },{maxLineBytes:this.maxLineBytes});
      if(result.error||result.skipped_oversized)throw Error('incomplete authority page');
      if(identity(lstatSync(this.path))!==identity(st)||!verifyPrefix(this.path,to).ok)throw Error('projection changed during page');
      const coverage={identity:identity(st),checkpoint:serializeCheckpoint(to)};
      this.db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run('coverage',JSON.stringify(coverage));
      this.db.exec('COMMIT');
      return {advanced:true,covered:to.eof,observed:st.size,complete:to.eof===st.size,bytes:result.bytes_scanned};
    } catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  foldPolicy(row,offset) {
    if(!['excise','connector_revoke','rescind'].includes(row.policy_kind))return;
    this.db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run('policy-revision',String(offset));
    const event=typeof row.id==='string'?row.id:`offset:${offset}`;
    if(row.policy_kind==='rescind'){
      if(!Array.isArray(row.targets)||row.targets.some(t=>typeof t!=='string'))throw Error('invalid rescind authority');
      for(const target of row.targets)this.db.prepare('INSERT OR IGNORE INTO rescinds VALUES (?)').run(target);
    }else if(row.policy_kind==='excise'){
      if(!Array.isArray(row.targets)||row.targets.some(t=>typeof t!=='string'))throw Error('invalid excise authority');
      for(const target of row.targets)this.db.prepare('INSERT INTO exclusions VALUES (?,?,NULL,?)').run(event,target,row.active===false?0:1);
    }else{
      if(typeof row.target_source!=='string'||!row.target_source)throw Error('invalid revocation authority');
      this.db.prepare('INSERT INTO exclusions VALUES (?,NULL,?,?)').run(event,row.target_source,row.active===false?0:1);
    }
  }
  assertCurrent() {
    if(this.kind==='vectors'){
      const coverage=this.state(),st=lstatSync(this.path);
      if(!st.isFile()||st.isSymbolicLink()||!coverage||identity(st)!==coverage.identity||coverage.checkpoint.eof!==st.size)throw Error('authority catchup required');
      const store=openVectorStore(this.path);
      try{if(identity(store.stat)!==coverage.identity||store.size!==st.size||!this.vectorPrefixHolds(store,coverage.checkpoint))throw Error('authority catchup required');}finally{store.close();}
      return coverage;
    }
    const coverage=this.state(), cp=coverage&&deserializeCheckpoint(coverage.checkpoint),st=lstatSync(this.path);
    if(!st.isFile()||st.isSymbolicLink()||!cp||identity(st)!==coverage.identity||cp.eof!==st.size||!verifyPrefix(this.path,cp).ok)throw Error('authority catchup required');
    return coverage;
  }
  recordIds(limit=1024) {
    this.assertCurrent();
    const rows=this.db.prepare('SELECT id FROM records LIMIT ?').all(limit+1);
    if(rows.length>limit)throw Error('authority inventory exceeds bound');
    return rows.map(r=>r.id);
  }
  vectorRecords(ids) {
    const result=new Map(),store=openVectorStore(this.path);
    try {
      if(identity(store.stat)!==this.state().identity)throw Error('record identity changed');
      for(const id of ids){
        const entry=this.db.prepare('SELECT * FROM records WHERE id=?').get(id);
        if(!entry)continue;
        if(entry.length!==VECTOR_RECORD_BYTES)throw Error('record exceeds bound');
        const record=readVectorRecordAt(store,entry.offset);
        if(hash(record)!==entry.digest||decodeVectorId(record)!==id)throw Error('record changed');
        // Same row shape the JSONL sidecar gave: a plain number array.
        result.set(id,{id,v:Array.from(decodeVector(record))});
      }
      this.assertCurrent();return result;
    }finally{store.close();}
  }
  records(ids) {
    this.assertCurrent();
    if(ids.length>1024)throw Error('record selection exceeds bound');
    if(this.kind==='vectors')return this.vectorRecords(ids);
    const result=new Map(),fd=openSync(this.path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try {
      if(identity(fstatSync(fd))!==this.state().identity)throw Error('record identity changed');
      for(const id of ids){
        const entry=this.db.prepare('SELECT * FROM records WHERE id=?').get(id);
        if(!entry)continue;
        if(entry.length>this.maxLineBytes)throw Error('record exceeds bound');
        const bytes=Buffer.alloc(entry.length);let used=0;
        while(used<bytes.length){const n=readSync(fd,bytes,used,Math.min(65536,bytes.length-used),entry.offset+used);if(!n)throw Error('record short read');used+=n;}
        const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
        if(hash(text)!==entry.digest)throw Error('record changed');
        result.set(id,JSON.parse(text));
      }
      this.assertCurrent();return result;
    }finally{closeSync(fd);}
  }
  select(ids) {
    if(!Array.isArray(ids)||ids.length>1000||!ids.length||new Set(ids).size!==ids.length)throw Error('invalid bounded selection');
    const coverage=this.state(),cp=coverage&&deserializeCheckpoint(coverage.checkpoint),st=lstatSync(this.path);
    if(!cp||identity(st)!==coverage.identity||cp.eof!==st.size||!verifyPrefix(this.path,cp).ok)throw Error('authority catchup required');
    const fd=openSync(this.path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try {
      if(identity(fstatSync(fd))!==coverage.identity)throw Error('selection identity changed');
      const rows=[],excluded=[],unresolved=[];
      for(const id of ids){
        const entry=this.db.prepare('SELECT * FROM facts WHERE id=?').get(id);
        if(!entry||entry.copies!==1){unresolved.push({id,reason:entry?'duplicate-fact':'missing-fact'});continue;}
        if(entry.length>this.maxLineBytes+1)throw Error('selected fact exceeds bound');
        const bytes=Buffer.alloc(entry.length);let used=0;
        while(used<bytes.length){const n=readSync(fd,bytes,used,Math.min(65536,bytes.length-used),entry.offset+used);if(!n)throw Error('selected fact short read');used+=n;}
        const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/\n$/,'');
        if(hash(text)!==entry.digest)throw Error('selected fact changed');
        const row=JSON.parse(text);if(row.id!==id)throw Error('selected identity mismatch');
        const sources=(row.source_refs||[]).map(r=>r.source).filter(s=>typeof s==='string');
        const direct=this.db.prepare('SELECT 1 FROM exclusions e WHERE e.active=1 AND e.target=? AND NOT EXISTS(SELECT 1 FROM rescinds r WHERE r.event=e.event) LIMIT 1').get(id);
        const revoked=sources.some(source=>this.db.prepare('SELECT 1 FROM exclusions e WHERE e.active=1 AND e.source=? AND NOT EXISTS(SELECT 1 FROM rescinds r WHERE r.event=e.event) LIMIT 1').get(source));
        if(direct||revoked)excluded.push({id,reason:'excised-or-revoked'});else rows.push(row);
      }
      this.assertCurrent();
      return {rows,excluded,unresolved,checkpoint:coverage.checkpoint};
    }finally{closeSync(fd);}
  }
}
