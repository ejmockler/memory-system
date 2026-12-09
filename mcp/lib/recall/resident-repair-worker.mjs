import {CAPS} from '../validation.js';
// Normal resident path: bounded authority catchup, exact vector membership,
// durable dispositions, then cursor. No full-ledger or vector-sidecar scan.
import {openSync,closeSync,readSync,fstatSync,lstatSync,constants,mkdirSync,writeSync,fsyncSync} from 'node:fs';
import {join,resolve} from 'node:path';
import http from 'node:http';
import {finishQueueRecovery,assertRetainedQueue} from './resident-queue-recovery.mjs';
import {appendResidentVectors,recoverResidentVectors} from './resident-vector-append.mjs';
import {ResidentRepairAuthority} from './resident-repair-authority.mjs';
import {planEmbedItems} from '../../scripts/reembed-local-4096.mjs';
import {journalIndexAdd,journalIndexVector} from './index-cache.js';
import {predicateMaskForCandidate} from './hard-gates.js';
import {l2Renormalize} from '../vector-math.js';

export function embedResident(texts,{modelVersion,signal,url=process.env.LOCAL_EMBED_URL||'http://127.0.0.1:8359',timeoutMs=60000}={}) {
  if(modelVersion!==CAPS.ACTIVE_EMBED_MODEL_VERSION)return Promise.reject(Error('resident endpoint requires active model'));
  return new Promise((resolve,reject)=>{
    const u=new URL(url),payload=JSON.stringify({texts,is_query:false,dim:4096});
    if(u.protocol!=='http:'||!['localhost','127.0.0.1','[::1]'].includes(u.hostname))return reject(Error('resident embedding endpoint must be local'));
    const request=http.request({hostname:u.hostname,port:u.port,path:'/embed',method:'POST',agent:false,signal,timeout:timeoutMs,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload),Connection:'close'}},response=>{
      const chunks=[];let bytes=0;
      response.on('data',chunk=>{bytes+=chunk.length;if(bytes>4*1024*1024){request.destroy(Error('embedding response exceeds bound'));return;}chunks.push(chunk);});
      response.on('error',reject);
      response.on('end',()=>{try{
        if(response.statusCode!==200)throw Error('embedding endpoint refused');
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(body.model_version!==modelVersion)throw Error('embedding response model differs');
        if(!Array.isArray(body.embeddings)||body.embeddings.length!==texts.length)throw Error('embedding response shape differs');
        resolve(body.embeddings.map(validateVector));
      }catch(e){reject(e);}});
    });
    request.on('timeout',()=>request.destroy(Error('embedding timeout')));request.on('error',reject);request.end(payload);
  });
}
function validateVector(v){
  if(!Array.isArray(v)||v.length!==4096||!v.every(Number.isFinite)||!v.some(x=>x!==0))throw Error('resident vector invalid');
  return Array.from(l2Renormalize(v));
}
function readQueue(path,offset,batch=16,ceiling=Infinity) {
  let fd;try{fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);}catch(e){if(e.code==='ENOENT'&&offset===0)return {ids:[],end:offset,size:offset};throw e;}
  try{
    const st=fstatSync(fd);if(!st.isFile()||offset>st.size)throw Error('sweep identity or length changed');
    const end=Math.min(st.size,ceiling);
    const bytes=Buffer.alloc(Math.min(65536,end-offset));let used=0;
    while(used<bytes.length){const n=readSync(fd,bytes,used,bytes.length-used,offset+used);if(!n)throw Error('sweep short read');used+=n;}
    const ids=new Set();let start=0,lines=0;
    for(let i=0;i<used;i++)if(bytes[i]===10){
      const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(start,i));
      if(text.trim()) {const row=JSON.parse(text);if(typeof row.fact_id!=='string'||!/^mem_[a-zA-Z0-9_-]+$/.test(row.fact_id))throw Error('sweep record invalid');ids.add(row.fact_id);}
      start=i+1;if(++lines>=batch)break;
    }
    if(!start&&used===65536)throw Error('sweep row exceeds bound');
    const after=lstatSync(path);if(after.dev!==st.dev||after.ino!==st.ino||after.size<st.size)throw Error('sweep changed');
    return {ids:[...ids],end:offset+start,size:end,identity:[st.dev,st.ino,st.birthtimeMs].join("/"),partial:start===0&&used>0};
  }finally{closeSync(fd);}
}

export async function runResidentRepair({root,modelVersion=CAPS.ACTIVE_EMBED_MODEL_VERSION,pageBytes,readCursor,commitCursor,signal,embed=embedResident,append=journalIndexAdd,appendVector=journalIndexVector,afterPublication=()=>{},afterDisposition=()=>{}}) {
  if(modelVersion!==CAPS.ACTIVE_EMBED_MODEL_VERSION)throw Error('resident model differs from active model');
  if(resolve(root)!==resolve(process.env.MEMORY_ROOT||decodeURIComponent(new URL('../../..',import.meta.url).pathname)))throw Error('resident index root differs');
  mkdirSync(join(root,'storage/repair-projections'),{recursive:true,mode:0o700});
  recoverResidentVectors(join(root,'indices',modelVersion));
  const authority=new ResidentRepairAuthority({root,modelVersion,pageBytes});
  try{
    const ledger=[...authority.projections.values()].find(p=>p.kind==='ledger'),db=ledger.db;
    db.exec('CREATE TABLE IF NOT EXISTS dispositions (id TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT, signature TEXT NOT NULL); CREATE INDEX IF NOT EXISTS dispositions_pending ON dispositions(status,signature,id)');
    const rawCursor=readCursor();
    const before=finishQueueRecovery(db,{root,cursor:typeof rawCursor==='number'?{offset:rawCursor}:rawCursor,commitCursor});
    const offset=before.offset;
    if(!Number.isSafeInteger(offset)||offset<0)throw Error('resident cursor invalid');
    const state=key=>db.prepare('SELECT value FROM state WHERE key=?').get(key)?.value;
    db.prepare('INSERT OR IGNORE INTO state VALUES (?,?)').run('historical-end',String(offset));
    db.prepare('INSERT OR IGNORE INTO state VALUES (?,?)').run('historical-cursor','0');
    const historicalEnd=Number(state('historical-end')),historicalBefore=Number(state('historical-cursor'));
    // Bootstrap shares the existing measured 10% scheduler. Yield between
    // independent durable pages; never exceed 8 pages or start another after
    // 80ms / 8MiB. One preexisting exceptional line can exceed one page budget.
    const started=performance.now();let progress,projectionBytes=0,pages=0;
    do {progress=authority.advance();projectionBytes+=progress.bytes||0;pages++;
      if(progress.ready||!progress.hasMore)break;
      await new Promise(resolve=>setImmediate(resolve));
    }while(pages<8&&projectionBytes<8*1024*1024&&performance.now()-started<80);
    if(!progress.ready)return {queueRecovery:!!before.queueRecovery,exitCode:0,drained:0,failed:0,...progress,projectionBytes,pages,historicalRemainingBytes:historicalEnd-historicalBefore};
    const signature=authority.signature();
    const deferred=db.prepare("SELECT id FROM dispositions INDEXED BY dispositions_pending WHERE status='unresolved' AND signature<? ORDER BY signature,id LIMIT 4").all(signature);
    if(deferred.length<4)deferred.push(...db.prepare("SELECT id FROM dispositions INDEXED BY dispositions_pending WHERE status='unresolved' AND signature>? ORDER BY signature,id LIMIT ?").all(signature,4-deferred.length));
    const sweep=readQueue(join(root,'policy/re-embed-sweep.jsonl'),offset,8);
    if(before.identity&&sweep.identity&&before.identity!==sweep.identity)throw Error('sweep inode changed');
    assertRetainedQueue(db);
    // Borrow only unused foreground/retry slots; total authority selection stays
    // within the existing 8 + 4 + 4 ID ceiling. Foreground remains first.
    const historicalSlots=16-sweep.ids.length-deferred.length;
    const historical=readQueue(state('historical-source')||join(root,'policy/re-embed-sweep.jsonl'),historicalBefore,historicalSlots,historicalEnd);
    assertRetainedQueue(db);
    const ids=[...new Set([...sweep.ids,...deferred.map(r=>r.id),...historical.ids])];
    if(!ids.length){if(sweep.end>offset)commitCursor(sweep.end,sweep.identity);
      db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run('historical-cursor',String(historical.end));
      return {queueRecovery:!!before.queueRecovery,exitCode:0,reason:sweep.partial?'sweep-partial':'idle',hasUnresolved:!!db.prepare("SELECT 1 FROM dispositions INDEXED BY dispositions_pending WHERE status='unresolved' LIMIT 1").get(),drained:0,failed:0,offsetBefore:offset,offsetAfter:sweep.end,sweepSize:sweep.size,hasMore:(sweep.end>offset&&sweep.end<sweep.size)||(historical.end>historicalBefore&&historical.end<historicalEnd),historicalBytesAdvanced:historical.end-historicalBefore,historicalRemainingBytes:historicalEnd-historical.end};}
    const authorized=authority.authorize(ids),vectors=new Map();
    let expected=planEmbedItems({contents:new Map([...authorized.entries].map(([id,e])=>[id,{content:e.content}])),done:new Set(),want:new Set(ids),contextual:false,conversationIndex:null}).items;
    for(const id of [...authorized.entries.keys()])if(expected.filter(item=>item.id===id||item.id.startsWith(id+'#')).length>64){authorized.entries.delete(id);authorized.unresolved.push({id,reason:'chunk-budget-exceeded'});}
    let admittedCount=0;
    for(const id of [...authorized.entries.keys()]){const count=expected.filter(item=>item.id===id||item.id.startsWith(id+'#')).length;
      if(admittedCount+count>64){authorized.entries.delete(id);authorized.unresolved.push({id,reason:'turn-chunk-budget'});}else admittedCount+=count;}
    const admitted=expected.filter(item=>authorized.entries.has(item.id.replace(/#\d+$/,'')));
    if(admitted.length>1024)throw Error('resident total chunk bound');
    expected=admitted;
    const retained=authority.records('vectors',expected.map(i=>i.id));
    for(const item of expected){
      const row=retained.get(item.id);
      // A historical invalid representation is not publication evidence.
      // Recompute only after the same current authority checks as a missing row.
      if(row){
        try { vectors.set(item.id,validateVector(row.v)); }
        catch { /* Preserve the old bytes; append a verified replacement below. */ }
      }
    }
    // One request at a time, at most four texts. No endpoint or model fallback.
    const missing=expected.filter(i=>!vectors.has(i.id));
    for(let i=0;i<missing.length;i+=4){
      authorized.assertCurrent();
      const items=missing.slice(i,i+4),values=await embed(items.map(x=>x.text),{modelVersion,signal});
      if(!Array.isArray(values)||values.length!==items.length)throw Error('embedding count differs');
      items.forEach((item,j)=>vectors.set(item.id,validateVector(values[j])));
    }
    authorized.assertCurrent();
    const denied=new Set();
    for(const item of expected){const id=item.id.replace(/#\d+$/,'');if(predicateMaskForCandidate(authorized.entries.get(id),vectors.get(item.id),authorized.predicates).masked)denied.add(id);}
    for(const id of denied){authorized.entries.delete(id);authorized.excluded.push({id,reason:'predicate'});}
    // Preserve the canonical full-rebuild input before served WAL acceptance.
    // The caller owns reembed-drain.lock across both operations.
    const fresh=missing.filter(item=>authorized.entries.has(item.id.replace(/#\d+$/,'')));
    if(fresh.length){authorized.assertCurrent();appendResidentVectors(join(root,'indices',modelVersion),fresh.map(item=>({id:item.id,v:vectors.get(item.id)})));}
    for(const [id,entry] of authorized.entries){
      if(!expected.some(item=>item.id===id||item.id.startsWith(id+'#')))throw Error('resident content has no embeddings');
      authorized.assertCurrent();append(modelVersion,{factId:id,bm25Entry:entry,vector:vectors.get(id)||null});
      for(const item of expected)if(item.id.startsWith(id+'#')){authorized.assertCurrent();appendVector(modelVersion,{vectorId:item.id,vector:vectors.get(item.id)});}
    }
    await afterPublication();
    authorized.assertCurrent();
    db.exec('BEGIN IMMEDIATE');
    try{
      const save=db.prepare('INSERT OR REPLACE INTO dispositions VALUES (?,?,?,?)');
      for(const id of authorized.entries.keys())save.run(id,'published',null,signature);
      for(const row of authorized.excluded)save.run(row.id,'excluded',row.reason,signature);
      for(const row of authorized.unresolved)save.run(row.id,'unresolved',row.reason,row.reason==='turn-chunk-budget'?'budget-deferred':signature);
      db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run('historical-cursor',String(historical.end));
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    await afterDisposition();
    // Advancing only after the WAL and FULL-synchronous disposition commit
    // makes replay safe even if death happens between these two commits.
    commitCursor(sweep.end,sweep.identity);
    const pending=!!db.prepare("SELECT 1 FROM dispositions INDEXED BY dispositions_pending WHERE status='unresolved' AND signature<? LIMIT 1").get(signature)||!!db.prepare("SELECT 1 FROM dispositions INDEXED BY dispositions_pending WHERE status='unresolved' AND signature>? LIMIT 1").get(signature);
    return {queueRecovery:!!before.queueRecovery,exitCode:0,reason:'published',hasUnresolved:!!db.prepare("SELECT 1 FROM dispositions INDEXED BY dispositions_pending WHERE status='unresolved' LIMIT 1").get(),drained:authorized.entries.size,excluded:authorized.excluded.length,unresolved:authorized.unresolved.length,failed:0,offsetBefore:offset,offsetAfter:sweep.end,sweepSize:sweep.size,historicalBytesAdvanced:historical.end-historicalBefore,historicalRemainingBytes:historicalEnd-historical.end,hasMore:(historical.end>historicalBefore&&historical.end<historicalEnd)||(sweep.end>offset&&sweep.end<sweep.size)||pending};
  }finally{authority.close();}
}
