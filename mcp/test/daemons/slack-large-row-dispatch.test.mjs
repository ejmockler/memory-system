import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const root = fs.mkdtempSync(join(tmpdir(), 'slack-large-dispatch-'));
process.env.MEMORY_ROOT = root;
for (const [key, leaf] of Object.entries({ POLICY_BASE_DIR: 'policy', STORAGE_BASE_DIR: 'storage', LEDGERS_BASE_DIR: 'ledgers', HOOKS_BASE_DIR: 'hooks', DAEMONS_BASE_DIR: 'daemons' })) {
  process.env[key] = join(root, leaf); fs.mkdirSync(join(root, leaf), { recursive: true });
}
process.env.MEMORY_QUERYD = 'off'; process.env.MEMORY_TEST_STUB_EMBEDDER = '1';
const wm = await import('../../../daemons/watermark.js');
fs.mkdirSync(wm.SOURCES_DIR, { recursive: true });
fs.mkdirSync(wm.WATERMARK_STATE_DIR, { recursive: true });
const delivered = [];
// Exercises real source selection/reader/cursor, not promotion or embeddings.
wm._setCascadeModsForTest({ stage0: { dispatch: event => { delivered.push({ source: event.source }); return { decision: 'DROP', reason: 'fixture' }; } }, salience: null, promote: null, normalizeSourceEvent: null, localEmbedBatch: null, indexCache: null });
after(() => fs.rmSync(root, { recursive: true, force: true }));
const file = join(wm.SOURCES_DIR, 'slack.jsonl');
const row = (id, text) => JSON.stringify({ id, source: 'slack', source_msg_id: id, ts: new Date().toISOString(), raw_content: { text }, parties: ['user'], attachments: [], checksum: 'fixture' }) + '\n';
async function measuredDrain() {
  const original = fs.readSync; let bytes = 0, maxRead = 0;
  const source = fs.statSync(file);
  fs.readSync = function(fd, buffer, offset, length, position) {
    const stat = fs.fstatSync(fd), count = original(fd, buffer, offset, length, position);
    if (stat.dev === source.dev && stat.ino === source.ino) { bytes += count; maxRead = Math.max(maxRead, length); }
    return count;
  };
  syncBuiltinESMExports();
  try { return { result: await wm.drainSourceLedgerOnce('slack'), bytes, maxRead }; }
  finally { fs.readSync = original; syncBuiltinESMExports(); }
}
test('normal native dispatch admits one large Slack row, then ordinary row without a new append', async () => {
  const text = '語😀'.repeat(600000); // 4.2 MiB UTF-8, no real content.
  const first = row('large-first', text), second = row('ordinary-next', 'synthetic');
  const firstBytes = Buffer.byteLength(first);
  fs.writeFileSync(file, first + second);
  const a = await measuredDrain();
  assert.equal(a.result.progress, true); assert.equal(a.result.backlog, true);
  assert.equal(wm.readSourceCursor('slack').last_offset, String(firstBytes));
  assert.equal(delivered.length, 1);
  assert.ok(a.bytes <= firstBytes + 4096); assert.ok(a.maxRead <= 4096);
  const b = await measuredDrain();
  assert.equal(b.result.progress, true); assert.equal(b.result.backlog, false);
  assert.equal(wm.readSourceCursor('slack').last_event_id, 'ordinary-next');
  assert.equal(delivered.length, 2); assert.ok(b.bytes <= Buffer.byteLength(second));
});
test('large partial tail remains unacknowledged and completes through the same native entrypoint', async () => {
  const before = wm.readSourceCursor('slack').last_offset;
  const line = Buffer.from(row('partial-large', '😀'.repeat(600000)));
  fs.appendFileSync(file, line.subarray(0, -1));
  const partial = await measuredDrain();
  assert.equal(partial.result.progress, false); assert.equal(partial.result.backlog, true);
  assert.equal(wm.readSourceCursor('slack').last_offset, before); assert.equal(delivered.length, 2);
  fs.appendFileSync(file, '\n');
  const done = await measuredDrain();
  assert.equal(done.result.progress, true); assert.equal(done.result.backlog, false);
  assert.equal(wm.readSourceCursor('slack').last_event_id, 'partial-large'); assert.equal(delivered.length, 3);
});
