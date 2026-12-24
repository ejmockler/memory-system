import {test} from 'node:test';
import assert from 'node:assert/strict';
import {stage0} from '../lib/ingest/stage0/telegram.js';
import {buildRow,computeSourceMsgId,classifyConsent} from '../lib/connectors/telegram.js';
test('historical aliases survive normalization without changing identity or consent',()=>{
 const evt={peer_type:'user',peer_id:42,message_id:4,peer_name:'handle',peer_aliases:['handle','Given Family','Old Handle'],sender_name:'handle',sender_aliases:['Given Family'],edit_seq:123,is_edit:true,capture_origin:'history_snapshot',text:'fixture'};
 const row=buildRow(evt);
 assert.deepEqual(row.parties,['handle','Given Family','Old Handle']);
 assert.equal(row.source_msg_id,computeSourceMsgId(42,4,123));
 assert.equal(row.raw_content.capture_origin,'history_snapshot');
 assert.equal(row.raw_content._consent_basis,'first_party');
 for(const [peer_type,is_outgoing,is_self,expected] of [['group',false,false,'third_party_inferred'],['group',true,false,'first_party'],['channel',false,false,'public_observation']]){
  const out=buildRow({...evt,peer_type,is_outgoing,is_self});
  assert.equal(out.raw_content._consent_basis,expected);
 }
});

test('historical capture preserves existing short-TTL policy and self exception',()=>{
 const event={peer_type:'user',peer_id:42,message_id:4,sender_name:'person',capture_origin:'history_snapshot',text:'fixture',ttl_seconds:604800};
 assert.equal(stage0(buildRow(event)).reason,'ephemeral_short_ttl');
 assert.equal(stage0(buildRow({...event,is_self:true})).decision,'PASS');
 assert.equal(stage0(buildRow({...event,ttl_seconds:604801})).decision,'PASS');
});
