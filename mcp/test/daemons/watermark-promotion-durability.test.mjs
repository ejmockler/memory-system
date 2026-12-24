import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const root=fs.mkdtempSync(join(tmpdir(),'wm-durable-'));
process.env.MEMORY_ROOT=root;process.env.MEMORY_QUERYD='off';process.env.MEMORY_TEST_STUB_EMBEDDER='1';
for(const[k,v]of Object.entries({POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',HOOKS_BASE_DIR:'hooks',DAEMONS_BASE_DIR:'daemons',TELEMETRY_BASE_DIR:'telemetry'})){process.env[k]=join(root,v);fs.mkdirSync(join(root,v),{recursive:true});}
const wm=await import('../../../daemons/watermark.js');
const promote=await import('../../lib/tools/distill-promote-fact.js');
const {CAPS}=await import('../../lib/validation.js');
const wal=await import('../../lib/recall/index-wal.js');
fs.mkdirSync(wm.SOURCES_DIR,{recursive:true});fs.mkdirSync(wm.WATERMARK_STATE_DIR,{recursive:true});
after(()=>fs.rmSync(root,{recursive:true,force:true}));
test('actual WAL failure pins source cursor; recovery precedes subsequent Stage-0/dedup decisions',async()=>{
 const event={id:'fixture-source',source:'git-log',source_msg_id:'fixture-source',ts:'2026-11-21T00:00:00Z',raw_content:{subject:'durable source fixture'},source_policy:{consent_basis:'first_party'}};
 fs.writeFileSync(join(wm.SOURCES_DIR,'git-log.jsonl'),JSON.stringify(event)+'\n');
 const mods={stage0:{dispatch:()=>({decision:'PASS'})},salience:{scoreCandidate:async()=>({decision:'PROMOTE',score:0.8,embedding_4096:Array.from({length:4096},(_,i)=>i===0?1:0)})},promote,normalizeSourceEvent:null,localEmbedBatch:null,indexCache:null};wm._setCascadeModsForTest(mods);
 const original=fs.openSync;fs.openSync=function(path,...args){if(String(path).endsWith('/index-wal.jsonl'))throw Error('private WAL injection');return original(path,...args);};syncBuiltinESMExports();
 try{await assert.rejects(wm.drainSourceLedgerOnce('git-log'),{code:'SOURCE_PROMOTION_DURABILITY'});}finally{fs.openSync=original;syncBuiltinESMExports();}
 assert.equal(BigInt(wm.readSourceCursor('git-log')?.last_offset||0),0n);
 const facts=()=>fs.readFileSync(join(root,'ledgers/memory.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 assert.equal(facts().length,1);
 // A later stage0 drop cannot strand the already committed fact's vector:
 // recovery must have run before the row can bypass promotion on this tick.
 let reached=false;mods.stage0.dispatch=()=>{const a=[];wal.readWalTail(join(root,'indices',CAPS.ACTIVE_EMBED_MODEL_VERSION),{afterSeq:0,fromOffset:0},r=>a.push(r));assert.equal(a.length,1);assert.equal(a[0].fact_id,facts()[0].id);reached=true;return{decision:'DROP',reason:'fixture-later-decision'};};
 const result=await wm.drainSourceLedgerOnce('git-log');assert.equal(reached,true);assert.equal(result.progress,true);assert.equal(result.backlog,false);assert.equal(facts().length,1);
});
