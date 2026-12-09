import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {_toEnvelope,foldRows,revisionIdentity} from '../../lib/messaging/adapters/slack.js';
const base={source_msg_id:'slack:T01:D01:1730000000.000001',ts:'2024-10-27T03:33:20.000Z',parties:['U02'],source_policy:{consent_basis:'third_party_inferred',deletion_semantics:'full_excise'},raw_content:{workspace_id:'T01',channel_id:'D01',channel_kind:'im',user:'U02',ts:'1730000000.000001',text:'Original text',consent_classification:'third_party_inferred',is_bot:false}};
function revision(text,stamp='1730000001.000001',previous=base.source_msg_id){const digest=createHash('sha256').update(text).digest('hex');return {...base,source_msg_id:`${base.source_msg_id}:edit:v1:${stamp}:${digest}`,raw_content:{...base.raw_content,text,capture_method:'desktop_cache',subtype:'message_changed',original_source_msg_id:base.source_msg_id,provider_edited_ts:stamp,previous_revision_source_msg_id:previous,revision_digest_version:1,revision_text_sha256:digest}}}
test('latest provider revision replaces original in either append order and retains exact reference/time',()=>{const a=revision('Edited text'),b=revision('Newest text','1730000002.000001',a.source_msg_id);for(const rows of [[base,a,b],[b,a,base]]){const before=JSON.stringify(rows);assert.deepEqual(foldRows(rows),[b]);const env=_toEnvelope(foldRows(rows)[0]);assert.equal(env.content,'Newest text');assert.equal(env.source_msg_id,b.source_msg_id);assert.equal(env.ts,Date.parse(base.ts));assert.equal(JSON.stringify(rows),before)}});
test('bounded tail can expose justified revision without original, duplicates collapse',()=>{const a=revision('Edited text');assert.deepEqual(foldRows([a,a]),[a]);assert.deepEqual(foldRows([a]),[a])});
test('forged digest/base/predecessor or backwards timestamp cannot supersede original',()=>{const good=revision('Edited text');for(const patch of [{capture_method:'api'},{revision_text_sha256:'0'.repeat(64)},{original_source_msg_id:'slack:OTHER:D01:1730000000.000001'},{previous_revision_source_msg_id:'foreign'},{provider_edited_ts:'1730000000.000000'}]){const bad={...good,raw_content:{...good.raw_content,...patch}};assert.equal(revisionIdentity(bad),null);assert.deepEqual(foldRows([base,bad]),[base]);assert.throws(()=>_toEnvelope(bad),/invalid_revision/)}});
test('equal-stamp conflict does not invent winner; unrelated messages remain',()=>{const a=revision('Edited A'),b=revision('Edited B');const unrelated={...base,source_msg_id:'slack:T01:D02:1730000000.000001',raw_content:{...base.raw_content,channel_id:'D02'}};for(const rows of [[base,a,b,unrelated],[b,a,base,unrelated]])assert.deepEqual(foldRows(rows),[unrelated])});
test('normal registry async and sync envelope loaders consume revision fold',async()=>{
 const {mkdtempSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const root=mkdtempSync(join(tmpdir(),'slack-revision-view-'));
 const keys=['MEMORY_ROOT','HOME','POLICY_BASE_DIR','STORAGE_BASE_DIR','LEDGERS_BASE_DIR'];const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 process.env.MEMORY_ROOT=root;process.env.HOME=root;process.env.POLICY_BASE_DIR=join(root,'policy');process.env.STORAGE_BASE_DIR=join(root,'storage');process.env.LEDGERS_BASE_DIR=join(root,'ledgers');
 try{const {loadEnvelopesFromSources,loadEnvelopesFromSourcesSync,handler,setDefaultSourceLoader,resetDefaultSourceLoader}=await import('../../lib/messaging/catchup.js');const a=revision('Can you review the updated design proposal before tomorrow?');for(const envelopes of [loadEnvelopesFromSourcesSync({slack:[base,a]}),await loadEnvelopesFromSources({slack:[base,a]})]){assert.equal(envelopes.length,1);assert.equal(envelopes[0].content,a.raw_content.text);assert.equal(envelopes[0].source_msg_id,a.source_msg_id);assert.deepEqual(envelopes[0].sender,_toEnvelope(base).sender)}const peer={...base,source_msg_id:'slack:T01:D02:1730000000.000001',raw_content:{...base.raw_content,channel_id:'D02',user:'U03',text:'Can you review the unrelated peer request?'}};setDefaultSourceLoader(()=>({slack:[base,a,peer]}));const realNow=Date.now;Date.now=()=>Date.parse(base.ts)+3600000;try{const result=await handler({platforms:['slack'],since_ms:86400000,min_score:0,persona:false});assert.equal(result.ok,true);assert.equal(result.data.count,2);const edited=result.data.rows.find(r=>r.thread_id==='slack:T01:D01');assert.equal(edited.last_msg,a.raw_content.text);assert.equal(edited.ts,Date.parse(base.ts));assert.deepEqual(a.source_policy,base.source_policy);assert.equal(a.raw_content.consent_classification,base.raw_content.consent_classification);assert(result.data.rows.some(r=>r.last_msg===peer.raw_content.text));assert.equal(a.ts,base.ts);assert.equal(a.raw_content.user,base.raw_content.user);const {predicateMaskForCandidate}=await import('../../lib/recall/hard-gates.js');const pred=[{predicate_id:'fixture-predicate',context_entities:['fixture-person'],query_embedding:[1,0],similarity_threshold:0.9}];assert.equal(predicateMaskForCandidate({entities:['fixture-person']},null,pred).masked,true);assert.equal(predicateMaskForCandidate({entities:['fixture-person'],source_refs:[{source:'slack',source_msg_id:a.source_msg_id}]},null,pred).masked,true);assert.equal(predicateMaskForCandidate({entities:['unrelated-person']},null,pred).masked,false)}finally{Date.now=realNow;resetDefaultSourceLoader()}}finally{rmSync(root,{recursive:true,force:true});for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k]}}
});

test('real capture DROP suppresses old public catchup row; fixture loaders remain stateless',async()=>{
 const {spawnSync}=await import('node:child_process');
 const program=`
 import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'slack-drop-public-'));
 for(const [key,dir] of Object.entries({MEMORY_ROOT:'',HOME:'',STORAGE_BASE_DIR:'storage',POLICY_BASE_DIR:'policy',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'}))process.env[key]=path.join(root,dir);
 process.env.CATCHUP_PROJECTION='0';
 try{
 const {SlackCacheConnector}=await import(${JSON.stringify(new URL('../../lib/connectors/slack-cache.js',import.meta.url).href)});
 const event=(channel,text,edited)=>({workspaceId:'T01',channelId:channel,channelKind:'im',selfUserId:'U01',msg:{ts:'1730000000.000001',user:channel==='D01'?'U02':'U03',text,...(edited?{edited:{ts:edited}}:{})}});
 let rows=[event('D01','Can you review the detailed project proposal before tomorrow?'),event('D02','Can you review the separate peer proposal before tomorrow?')];
 const c=new SlackCacheConnector({readCache:async()=>({snapshots:1,rows})});assert.equal((await c.pollOnce()).appended,2);
 const retained=fs.readFileSync(c.sourceLedgerPath,'utf8').trim().split('\\n').map(JSON.parse);
 rows=[event('D01','','1730000100.000001'),rows[1]];assert.equal((await c.pollOnce()).dropped,1);
 const state=await c.readCursor();assert.equal(state.cache_revision_observations[retained[0].source_msg_id].disposition,'DROP');
 const {handler,setDefaultSourceLoader,resetDefaultSourceLoader}=await import(${JSON.stringify(new URL('../../lib/messaging/catchup.js',import.meta.url).href)});
 const oldNow=Date.now;Date.now=()=>1730003600000;
 try{const args={platforms:['slack'],since_ms:86400000,min_score:0,persona:false};
 const result=await handler(args);assert.equal(result.data.rows.length,1);assert.equal(result.data.rows[0].thread_id,'slack:T01:D02');
 setDefaultSourceLoader(()=>({slack:retained}));assert.equal((await handler(args)).data.rows.length,2);resetDefaultSourceLoader();
 const damaged=await c.readCursor();damaged.cache_revision_index.entries[retained[0].source_msg_id].length=1;await c.writeCursor(damaged);
 const local=await handler(args);assert.equal(local.data.rows.length,1);assert.equal(local.data.rows[0].thread_id,'slack:T01:D02');
 }finally{Date.now=oldNow;resetDefaultSourceLoader();}
 }finally{fs.rmSync(root,{recursive:true,force:true});}
 `;
 const run=spawnSync(process.execPath,['--input-type=module','-e',program],{cwd:new URL('../../',import.meta.url),encoding:'utf8',timeout:30000});assert.equal(run.status,0,run.stderr);
});
