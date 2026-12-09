import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {canonicalJson} from '../../lib/validation.js';
import {advanceSlackSupport,projectSlackRevisionRows,slackRevisionSnapshot} from '../../lib/recall/slack-revision-support.js';
const sha=x=>createHash('sha256').update(x).digest('hex');
const stamped=x=>({...x,checksum:createHash('blake2b512').update(canonicalJson(x)).digest().subarray(0,16).toString('hex')});
function fixture(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'revision-support-'));
 const paths={source:path.join(root,'source'),cursor:path.join(root,'cursor'),policy:path.join(root,'policy'),database:path.join(root,'support.sqlite')};fs.mkdirSync(paths.policy);
 const base='slack:W:C:100.000000',stamp='101.000000',digest=sha('changed'),id=`${base}:edit:v1:${stamp}:${digest}`;
 const row=stamped({source:'slack',source_msg_id:id,raw_content:{text:'changed',ts:'100.000000',workspace_id:'W',channel_id:'C',capture_method:'desktop_cache',subtype:'message_changed',original_source_msg_id:base,previous_revision_source_msg_id:base,revision_digest_version:1,revision_text_sha256:digest,provider_edited_ts:stamp}});
 const bytes=JSON.stringify(row)+'\n';fs.writeFileSync(paths.source,bytes);const st=fs.statSync(paths.source);
 const state={cache_revision_index:{version:1,identity:JSON.stringify({dev:String(st.dev),ino:String(st.ino),birth:String(st.birthtimeMs)}),offset:st.size,entries:{[base]:{sourceId:id,digest,edited:stamp,offset:0,length:Buffer.byteLength(bytes)}}},cache_revision_observations:{}};
 const save=()=>fs.writeFileSync(paths.cursor,JSON.stringify(state));save();
 return {paths,base,id,state,save,close:()=>fs.rmSync(root,{recursive:true,force:true}),rows:()=>new Map([['old',{source_refs:[{source:'slack',source_msg_id:base}]}],['new',{source_refs:[{source:'slack',source_msg_id:id}]}],['mail',{source_refs:[{source:'mail',source_msg_id:'independent'}]}]])};
}
test('non-Slack calls never open unavailable cursor or support DB',()=>{
 const rows=new Map([['mail',{source_refs:[{source:'mail'}]}]]);
 assert.equal(projectSlackRevisionRows(rows,{paths:{cursor:'/absent'}}).rejected.size,0);
});
test('missing ancillary evidence holds stale fact only; new direct head and mail remain',()=>{
 const f=fixture();try {const p=projectSlackRevisionRows(f.rows(),{paths:f.paths});assert.deepEqual([...p.rejected],['old']);assert.equal(p.verify('new'),true);assert.equal(p.verify('mail'),true);}finally{f.close();}
});
test('legacy unrelated audits and empty files bootstrap; independent corroboration rescues stale support',()=>{
 const f=fixture();try {
 fs.writeFileSync(path.join(f.paths.policy,'policy-events-2026-01.jsonl'),JSON.stringify({kind:'policy.legacy'})+'\n'+JSON.stringify(stamped({kind:'policy.corroboration',target_memory_id:'old',source_ref:{source:'mail',source_msg_id:'independent'}}))+'\n');
 fs.writeFileSync(path.join(f.paths.policy,'policy-events-2026-02.jsonl'),'');
 assert.equal(advanceSlackSupport({paths:f.paths}).complete,true);
 const rows=f.rows();assert.equal(projectSlackRevisionRows(rows,{paths:f.paths}).rejected.size,0);assert.equal(rows.get('old').source_refs[0].source,'mail');
 assert(projectSlackRevisionRows(f.rows(),{paths:f.paths,revokedSources:new Set(['mail'])}).rejected.has('old'));
 }finally{f.close();}
});
test('DROP successor hides retained head without making unrelated reads unavailable',()=>{
 const f=fixture();try {f.state.cache_revision_observations[f.base]={digest:sha('dropped'),edited:'102.000000',disposition:'DROP',drop_reason:'policy'};f.save();const p=projectSlackRevisionRows(f.rows(),{paths:f.paths});assert(p.rejected.has('new'));assert(!p.rejected.has('mail'));}finally{f.close();}
});
test('source ahead of cursor holds Slack only',()=>{
 const f=fixture();try {fs.appendFileSync(f.paths.source,'\n');const p=projectSlackRevisionRows(f.rows(),{paths:f.paths});assert.equal(p.rejected.size,2);assert(!p.rejected.has('mail'));}finally{f.close();}
});
test('oversize policy row reports terminal hold; usable corrupt corroboration refuses',()=>{
 const f=fixture();try {const file=path.join(f.paths.policy,'policy-events-2026-01.jsonl');fs.writeFileSync(file,JSON.stringify({kind:'legacy',padding:'x'.repeat(2048)})+'\n');assert.equal(advanceSlackSupport({paths:f.paths,maxBytes:1024}).hold,'policy_record_exceeds_page');fs.writeFileSync(file,JSON.stringify({kind:'policy.corroboration',checksum:'bad'})+'\n');assert.throws(()=>advanceSlackSupport({paths:f.paths}),/checksum/);}finally{f.close();}
});

import {mergeHistoryExclusions,openHistoryAuthority,publishHistoryAuthority} from '../../lib/connectors/slack-history-exclusions.js';
const emptyEvidence = () => ({ambiguous:[],channels:{},members:{},restricted:[],removed:[],overflow:false});
test('a cache eviction preserves history and only a coherent confirmation restores a restricted source',()=>{
 const channel='slack:T01:C01',id=channel+':1700000000.000001', foreign=channel+':1700000000.000002';
 const retained={[id]:{}}, closed={...emptyEvidence(),channels:{[channel]:'private_channel'},members:{[channel]:'blocked'},restricted:[id],removed:[foreign]};
 const initial=mergeHistoryExclusions(null,closed,retained,[],true);
 assert.deepEqual(initial.removed,[]);
 const eviction=mergeHistoryExclusions(initial,emptyEvidence(),retained);
 assert.deepEqual(eviction,initial);
 const reopen={...emptyEvidence(),channels:{[channel]:'public_channel'},members:{[channel]:'member'}};
 const partial=mergeHistoryExclusions(initial,reopen,retained,[id],false);
 assert.equal(partial.members[channel],'blocked');assert.equal(partial.channels[channel],'blocked');
 assert.deepEqual(partial.restricted,[id]);
 const ambiguous=mergeHistoryExclusions(partial,{...reopen,ambiguous:['T01']},retained,[],true);
 assert.equal(ambiguous.members[channel],'blocked');assert.equal(ambiguous.channels[channel],'blocked');
 const full=mergeHistoryExclusions(partial,reopen,retained,[id],true);
 assert.equal(full.members[channel],'member');assert.equal(full.channels[channel],'public_channel');assert.deepEqual(full.restricted,[]);
 const dead=mergeHistoryExclusions(full,{...emptyEvidence(),removed:[id]},retained,[],true);
 assert.deepEqual(mergeHistoryExclusions(dead,reopen,retained,[id],true).removed,[id]);
});
test('durable negative authority precedes cursor ACK and fences stale, removed and incomplete cursors',()=>{
 const f=fixture(), id='slack:T01:C01:1700000000.000001';
 try {
   const none=openHistoryAuthority(f.paths.cursor);
   const old=slackRevisionSnapshot({paths:f.paths,support:false});
   const value={...emptyEvidence(),removed:[id]};
   const digest=publishHistoryAuthority(f.paths.cursor,none,value);
   assert.equal(none.verify(),false);assert.throws(()=>old.verify(),/history_authority/);old.close();
   assert.throws(()=>slackRevisionSnapshot({paths:f.paths,support:false}),/history_authority/);
   f.state.cache_history_digest=digest;f.save();
   const current=slackRevisionSnapshot({paths:f.paths,support:false});
   assert.equal(current.retainedHistory({source:'slack',source_msg_id:id}),false);current.close();
   fs.unlinkSync(f.paths.cursor);
   const rows=new Map([['mixed',{source_refs:[{source:'slack',source_msg_id:id},{source:'mail',source_msg_id:'one'}]}]]);
   assert.equal(projectSlackRevisionRows(rows,{paths:f.paths}).rejected.size,0);
   assert.deepEqual(rows.get('mixed').source_refs.map(x=>x.source),['mail']);
   assert.throws(()=>slackRevisionSnapshot({paths:f.paths,support:false}));
   fs.writeFileSync(f.paths.cursor,'{}');
   assert.throws(()=>slackRevisionSnapshot({paths:f.paths,support:false}),/history_authority/);
   f.save();const side=path.join(path.dirname(f.paths.cursor),'slack-history-exclusions.json');
   assert.equal(fs.statSync(side).mode&0o777,0o600);
   fs.unlinkSync(side);assert.throws(()=>slackRevisionSnapshot({paths:f.paths,support:false}),/history_authority/);
 }finally{f.close();}
});
