import assert from 'node:assert/strict';
import { _toEnvelope } from '../../lib/messaging/adapters/slack.js';
import { ADAPTER_MODULES } from '../../lib/messaging/adapters/registry.js';
import { validateEnvelope } from '../../lib/messaging/envelope.js';
const row = { source_msg_id: 'slack:T01:D01:1730000000.000001', ts: '2024-10-27T03:33:20.000Z', parties:['U02'],
  raw_content: { workspace_id:'T01',channel_id:'D01',channel_kind:'im',user:'U02',ts:'1730000000.000001',
    thread_ts:'1720000000.000001',text:'Hello <@U01>',is_bot:false } };
const before = JSON.stringify(row);
const envelope = _toEnvelope(row);
assert.deepEqual(validateEnvelope(envelope), {ok:true,errors:[]});
assert.equal(envelope.reply_to_id, 'slack:T01:D01:1720000000.000001');
assert.equal(envelope.mentions[0].id, 'slack:T01:U01');
assert.equal(envelope.directed_at_me_signals.addressed_to_me, true);
assert.equal(envelope.capabilities.self_identity_reliable, false);
assert.equal(JSON.stringify(row), before);
assert(ADAPTER_MODULES.some(m=>m.PLATFORM === 'slack'));
row.raw_content.workspace_id = 'T02';
assert.notEqual(_toEnvelope(row).thread_id, envelope.thread_id);
row.parties = ['self'];
assert.equal(_toEnvelope(row).sender.id, 'user');
console.log('PASS Slack adapter: envelope, namespace isolation, threads, mentions, authorship, registry');
