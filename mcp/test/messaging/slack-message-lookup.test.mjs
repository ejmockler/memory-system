import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const root=fs.mkdtempSync(join(tmpdir(),'retained-message-'));
for(const [key,dir] of Object.entries({MEMORY_ROOT:'',HOME:'',STORAGE_BASE_DIR:'storage',POLICY_BASE_DIR:'policy',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'}))process.env[key]=join(root,dir);
for(const dir of ['storage','policy','ledgers'])fs.mkdirSync(join(root,dir));
const {SlackCacheConnector}=await import('../../lib/connectors/slack-cache.js');
const {RepairAuthorityProjection}=await import('../../lib/recall/repair-authority-projection.mjs');
const {CAPS}=await import('../../lib/validation.js');
const {TOOL}=await import('../../lib/messaging/catchup.js');
const ledger=join(root,'ledgers/memory.jsonl');
const file=createHash('sha256').update(JSON.stringify([CAPS.ACTIVE_EMBED_MODEL_VERSION,'ledger','ledgers/memory.jsonl'])).digest('hex')+'.sqlite';
fs.writeFileSync(ledger,'');
const db=new RepairAuthorityProjection({ledgerPath:ledger,databasePath:join(root,'storage/repair-projections',file)});
const publish=()=>{db.advance();db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');};
const channel='C123',base='slack:T123:C123:1730000000.000001';
const make=(text,stamp,kind='public_channel')=>({workspaceId:'T123',channelId:channel,channelKind:kind,selfUserId:'U01',msg:{ts:'1730000000.000001',user:'U02',text,...(stamp&&{edited:{ts:stamp}})}});
let rows=[make('Original message in a public channel')];
const profile=join(root,'Slack'), index=join(profile,'IndexedDB');
const stem='https_app.slack.com_0.indexeddb';
for(const suffix of ['.leveldb','.blob'])fs.mkdirSync(join(index,stem+suffix),{recursive:true});
const wal=join(index,stem+'.leveldb','000001.log');
fs.writeFileSync(wal,'fixture');
process.env.SLACK_CACHE_PROFILE=profile;
const modules=fileURLToPath(new URL('../../lib/connectors/slack-cache/',import.meta.url));
const prepare=`
import json, os, sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from quote_visibility import QuoteVisibility, pin
proof = QuoteVisibility()
profile = Path(sys.argv[2])
index = profile/'IndexedDB'
pin(proof.pins,'@profile',profile.stat(),True)
pin(proof.pins,'@index',index.stat(),True)
for path in index.rglob('*'):
    pin(proof.pins,path.relative_to(index),path.stat())
proof.start('T123')
for row in json.load(sys.stdin):
    msg=dict(row['msg'],type='message')
    meta={'is_private':row['channelKind']=='private_channel','is_channel':True}
    proof.observe(row['workspaceId'],row['selfUserId'],row['channelId'],meta,msg['ts'],msg)
print(json.dumps(proof.finish()))
`;
const c=new SlackCacheConnector({readCache:async()=>({
  snapshots:1,rows,visibility:JSON.parse(execFileSync('python3',['-c',prepare,modules,profile],{input:JSON.stringify(rows)}))
})});
const get=async(id=base,extra={})=>(await TOOL.handler({message_lookup:{source_msg_id:id,...extra}})).data.message_lookup;
const no=async(id=base)=>assert.deepEqual(await get(id),{status:'unavailable'});
test('public exact lookup follows authenticated native revisions and independently enforces exclusions',async()=>{
 try{
  assert.equal((await c.pollOnce()).appended,1);
  await no(); // Missing policy checkpoint.
  db.advance();await no();db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal((await get()).text,rows[0].msg.text);
  assert.equal((await get(base,{thread_id:'slack:T123:C999'})).status,'unavailable');
  await assert.rejects(TOOL.handler({message_lookup:{source_msg_id:base},limit:5}));
  // A verified self-root may gain a thread after its immutable source row was captured.
  const sourceRoot=rows[0], originalText=sourceRoot.msg.text;
  async function presentParent(thread,extra={}) {
    rows=[{...sourceRoot,...extra,msg:{...sourceRoot.msg,thread_ts:thread}}];
    const outcome=await c.pollOnce();
    assert.equal(outcome.appended,0);
    assert.equal(outcome.errors,0);
  }
  await presentParent(sourceRoot.msg.ts);
  assert.equal((await get()).text,originalText);
  fs.appendFileSync(wal,'stale root receipt');await no();
  await presentParent('1729999999.000001');await no();
  await presentParent(sourceRoot.msg.ts,{channelKind:'private_channel'});await no();
  await presentParent(sourceRoot.msg.ts);assert.equal((await get()).status,'found');
  const threaded=make('Recorded reply with an explicit parent');
  threaded.msg.ts='1730000005.000001';
  threaded.msg.thread_ts='1730000001.000001';
  const replyId='slack:T123:C123:'+threaded.msg.ts;
  rows=[threaded];assert.equal((await c.pollOnce()).appended,1);
  assert.equal((await get(replyId)).text,threaded.msg.text);
  rows=[{...threaded,msg:{...threaded.msg,thread_ts:threaded.msg.ts}}];
  assert.equal((await c.pollOnce()).appended,0);
  await no(replyId);
  rows=[make('A distinct good revision about the project','1730000010.000001')];
  assert.equal((await c.pollOnce()).appended,1);
  const first=await get();
  assert.equal(first.text,rows[0].msg.text);assert.notEqual(first.source_msg_id,base);
  assert.deepEqual(await get(first.source_msg_id),first);
  rows=[make('Newest revised public project status and owner','1730000020.000001')];
  assert.equal((await c.pollOnce()).appended,1);
  await no(first.source_msg_id);
  assert.equal((await get()).text,rows[0].msg.text);
  fs.appendFileSync(wal,'dirty native cache');await no();
  await c.pollOnce();assert.equal((await get()).status,'found');
  rows=[{...rows[0],channelKind:'private_channel'}];await c.pollOnce();await no();
  rows=[{...rows[0],channelKind:'public_channel'}];await c.pollOnce();
  assert.equal((await get()).status,'found');
  const add=(kind,extra)=>fs.appendFileSync(ledger,JSON.stringify({kind:'policy',policy_kind:kind,...extra})+'\n');
  fs.appendFileSync(ledger,JSON.stringify({kind:'fact',id:'public-fixture'})+'\n');
  await no(); // No full-ledger replay, even when an empty checkpoint exists.
  publish();
  fs.appendFileSync(ledger,JSON.stringify({kind:'fact',id:'benign-new-fact'})+'\n');
  assert.equal((await get()).status,'found'); // Bounded, complete fact-only suffix.
  add('connector_revoke',{id:'revoke',target_source:'slack'});await no();publish();await no();
  add('rescind',{id:'restore',targets:['revoke']});publish();
  assert.equal((await get()).status,'found');
  add('connector_revoke',{id:'other',target_source:'mail'});publish();await no();
  add('rescind',{id:'restoreother',targets:['other']});publish();
  add('excise',{id:'forget',targets:['canonical-fact']});publish();await no();
  add('rescind',{id:'restore2',targets:['forget']});publish();
  fs.writeFileSync(join(root,'policy/predicates.jsonl'),'{}\n');await no();fs.unlinkSync(join(root,'policy/predicates.jsonl'));
  const drops=join(root,'storage/salience-sidecars');fs.mkdirSync(drops);fs.writeFileSync(join(drops,'retroactive-drop-fixture.jsonl'),'{}\n');await no();fs.rmSync(drops,{recursive:true});
  const original=await c.readCursor();
  await c.writeCursor({...original,cache_oversized_rows:1});await no();await c.writeCursor(original);
  rows=[make('','1730000030.000001')];assert.equal((await c.pollOnce()).dropped,1);await no();
  rows=[make('Private replacement after a public-channel transition','1730000040.000001','private_channel')];assert.equal((await c.pollOnce()).appended,1);await no();
  rows=[make('Legitimate content after the update','1730000050.000001')];assert.equal((await c.pollOnce()).appended,1);assert.equal((await get()).status,'found');
  rows=[make('The verification code is 123456 for your membership','1730000060.000001')];assert.equal((await c.pollOnce()).appended,1);await no();
  rows=[make('Project dashboard https://example.org/plan?token=secret-fixture','1730000070.000001')];assert.equal((await c.pollOnce()).appended,1);await no();
  rows=[make('Readable status after redaction checks','1730000080.000001')];assert.equal((await c.pollOnce()).appended,1);assert.equal((await get()).status,'found');
  const broadcastTs='1730000000.000101', broadcastId='slack:T123:C123:'+broadcastTs;
  const broadcast=(parent,extra={})=>({...make('A broadcast reply from a public project channel'),msg:{
    ts:broadcastTs,user:'U02',text:'A broadcast reply from a public project channel',
    subtype:'thread_broadcast',thread_ts:parent,root:{text:'Hidden parent excerpt'},...extra
  }});
  rows=[broadcast('1729999999.000001')];await c.pollOnce();
  const delivered=await get(broadcastId);assert.equal(delivered.text,rows[0].msg.text);
  assert.ok(!JSON.stringify(delivered).includes('Hidden parent excerpt'));
  rows=[broadcast('1729999999.000001',{edited:{ts:'1730000100.000001'},text:'Edited broadcast with project details'})];
  assert.equal((await c.pollOnce()).appended,1);
  const edit=await get(broadcastId);
  assert.equal(edit.text,rows[0].msg.text);assert.notEqual(edit.source_msg_id,broadcastId);
  assert.deepEqual(await get(edit.source_msg_id),edit);
  rows=[broadcast('1729999998.000001')];await c.pollOnce();await no(broadcastId);
  rows=[broadcast('1729999999.000001',{subtype:'channel_join',text:'System edit at a new timestamp',edited:{ts:'1730000150.000001'}})];
  assert.equal((await c.pollOnce()).appended,1);await no(broadcastId);
  for(const [idx,parent] of [broadcastTs,undefined,'bad','1730999999.000101'].entries()){
    const ts='1730000000.00010'+(idx+2);
    rows=[broadcast(idx===0?ts:parent,{ts})];await c.pollOnce();await no('slack:T123:C123:'+ts);
  }
  const cur=await c.readCursor();cur.cache_revision_index.entries[base].offset++;await c.writeCursor(cur);await no();
 }finally{db.close();fs.rmSync(root,{recursive:true,force:true});}
});
