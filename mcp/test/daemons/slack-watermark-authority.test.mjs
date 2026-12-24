import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

test('watermark admits a committed API or native family and fences incomplete, restricted and removed rows',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wm-slack-auth-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  process.env.MEMORY_ROOT=root;
  for(const [key,dir] of Object.entries({CONNECTORS_BASE_DIR:'connectors',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',HOOKS_BASE_DIR:'hooks',DAEMONS_BASE_DIR:'daemons'})){
    process.env[key]=path.join(root,dir);fs.mkdirSync(process.env[key],{recursive:true});
  }
  process.env.MEMORY_QUERYD='off';process.env.MEMORY_TEST_STUB_EMBEDDER='1';
  const wm=await import('../../../daemons/watermark.js');
  const {canonicalJson}=await import('../../lib/validation.js');
  const {openHistoryAuthority,publishHistoryAuthority}=await import('../../lib/connectors/slack-history-exclusions.js');
  const {acquireSlackPromotionLease}=await import('../../lib/connectors/slack-source-transaction.js');
  const cursor=path.join(root,'connectors/slack/state.json'),source=path.join(wm.SOURCES_DIR,'slack.jsonl');
  fs.mkdirSync(path.dirname(cursor),{recursive:true});fs.mkdirSync(wm.SOURCES_DIR,{recursive:true});fs.mkdirSync(wm.WATERMARK_STATE_DIR,{recursive:true});
  const counters={stage0:0,score:0,promote:0};let testLock=false,whileScoring=null;
  wm._setCascadeModsForTest({
    stage0:{dispatch(){counters.stage0++;return {decision:'PASS'};}},
    salience:{async scoreCandidate(){counters.score++;if(testLock){const lease=await acquireSlackPromotionLease(source);await lease.close();}if(whileScoring){const changed=whileScoring;whileScoring=null;changed();}return {decision:'PROMOTE'};}},
    promote:{async promoteSourceRow(){if(testLock)await assert.rejects(acquireSlackPromotionLease(source),/busy/);counters.promote++;return {};}}
  });
  const rows=[];
  function append(ts,desktop,padding=0){
    const text='Synthetic record '+ts+'z'.repeat(padding),id='slack:T01:C01:'+ts;
    const body={id,source:'slack',source_msg_id:id,ts:new Date().toISOString(),parties:['self'],attachments:[],raw_content:{text,workspace_id:'T01',channel_id:'C01',channel_kind:'public_channel',ts,...(desktop&&{capture_method:'desktop_cache'})}};
    const row={...body,checksum:createHash('blake2b512').update(canonicalJson(body)).digest().subarray(0,16).toString('hex')};
    const bytes=JSON.stringify(row)+'\n',offset=fs.existsSync(source)?fs.statSync(source).size:0;
    fs.appendFileSync(source,bytes,{mode:0o600});rows.push([id,{sourceId:id,edited:null,digest:createHash('sha256').update(text).digest('hex'),offset,length:Buffer.byteLength(bytes)}]);return id;
  }
  const drain=()=>wm.drainSourceLedgerOnce('slack'), floor=()=>wm.readSourceCursor('slack')?.last_offset;
  async function held(){const before=floor(),promotes=counters.promote;await assert.rejects(drain(),{code:'SOURCE_PROMOTION_DURABILITY'});assert.equal(floor(),before);assert.equal(counters.promote,promotes);}
  const ts='1700000000.000001';append(ts,false);
  await held();
  fs.writeFileSync(cursor,JSON.stringify({workspaces:{T01:{channels_seen:['C01']}}}),{mode:0o600});
  const channel=path.join(wm.SOURCES_DIR,'slack-cursors/T01/C01.json');fs.mkdirSync(path.dirname(channel),{recursive:true});
  fs.writeFileSync(channel,JSON.stringify({last_ts:'1700000000.000000'}),{mode:0o600});await held();
  fs.writeFileSync(channel,JSON.stringify({last_ts:ts}));testLock=true;assert((await drain()).progress);assert.equal(counters.promote,1);
  append('1700000000.000002',true);await held();
  const ev=()=>({ambiguous:[],members:{},channels:{},removed:[],restricted:[],overflow:false});
  function commit(evidence,ack=true){
    const before=openHistoryAuthority(cursor);
    const digest=publishHistoryAuthority(cursor,before,evidence);
    if(ack){
      const st=fs.statSync(source),identity=JSON.stringify({dev:String(st.dev),ino:String(st.ino),birth:String(st.birthtimeMs)});
      fs.writeFileSync(cursor,JSON.stringify({cache_history_digest:digest,cache_revision_index:{version:1,identity,offset:st.size,entries:Object.fromEntries(rows)}}));
    }
  }
  commit(ev(),false);await held();commit(ev());assert((await drain()).progress);assert.equal(counters.promote,2);
  const removed=append('1700000000.000003',true);await held();
  const denied={...ev(),removed:[removed],members:{'slack:T01:C01':'blocked'}};
  commit(denied,false);await held();commit(denied);
  assert((await drain()).progress);assert.equal(counters.promote,2);
  const restricted=append('1700000000.000004',true);commit({...denied,restricted:[restricted]});
  assert((await drain()).progress);assert.equal(counters.score,2);
  assert.equal(wm.readSourceCursor('slack').slack_deferred.length,1);
  assert(!(await drain()).progress);
  append('1700000000.000005',true);
  commit({...ev(),removed:[removed],restricted:[restricted]});
  assert((await drain()).progress);
  assert.equal(counters.promote,3);
  const beforeRestore=floor();
  commit({...ev(),removed:[removed]});
  assert((await drain()).progress);assert.equal(counters.promote,4);
  assert.equal(floor(),beforeRestore);assert.equal(wm.readSourceCursor('slack').slack_deferred.length,0);
  assert(!(await drain()).progress);
  const racing=append('1700000000.000006',true);
  commit({...ev(),removed:[removed]});whileScoring=()=>commit({...ev(),removed:[removed],restricted:[racing]});
  assert((await drain()).progress);assert.equal(counters.promote,4);
  commit({...ev(),removed:[removed,racing]});
  assert((await drain()).progress);assert.equal(counters.promote,4);
  assert.equal(wm.readSourceCursor('slack').slack_deferred.length,0);
  const backlog=[];
  for(let i=7;i<18;i++)backlog.push(append('1700000000.'+String(i).padStart(6,'0'),true));
  commit({...ev(),removed:[removed,racing],restricted:backlog});
  await drain();
  assert.equal(wm.readSourceCursor('slack').slack_deferred.length,11);
  const mainFloor=floor();
  commit({...ev(),removed:[removed,racing]});
  const page=await drain();assert(page.progress && page.backlog);
  assert.equal(wm.readSourceCursor('slack').slack_deferred.length,3);
  const tail=await drain();assert(tail.progress && !tail.backlog);assert.equal(floor(),mainFloor);
  assert.equal(counters.promote,15);
  const oversized=[append('1700000000.000018',true,48000),append('1700000000.000019',true,48000)];
  commit({...ev(),removed:[removed,racing],restricted:oversized});
  await drain();await drain();
  const largeFloor=floor();
  append('1700000000.000020',true,48000);
  commit({...ev(),removed:[removed,racing]});
  assert((await drain()).backlog);assert.equal(counters.promote,16);assert.equal(floor(),largeFloor);
  assert((await drain()).backlog);assert.equal(counters.promote,17);assert.equal(floor(),largeFloor);
  assert(!(await drain()).backlog);assert.equal(counters.promote,18);assert.notEqual(floor(),largeFloor);
  append('1700000000.000021',true);fs.unlinkSync(cursor);await held();
  fs.unlinkSync(path.join(path.dirname(cursor),'slack-history-exclusions.json'));await held();
  assert.equal(counters.promote,18);assert.equal(counters.stage0,19);
});
