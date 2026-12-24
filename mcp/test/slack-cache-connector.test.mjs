import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'slack-cache-test-'));
process.env.MEMORY_ROOT = root;
for (const [env, dir] of [['POLICY_BASE_DIR','policy'],['STORAGE_BASE_DIR','storage'],['LEDGERS_BASE_DIR','ledgers'],['CONNECTORS_BASE_DIR','connectors']]) {
  process.env[env] = join(root, dir); mkdirSync(join(root, dir), { recursive: true });
}
const { openDesktopSnapshot } = await import('../lib/connectors/slack-cache-stream.js');
const { SlackCacheConnector, readDesktopCache } = await import('../lib/connectors/slack-cache.js');
const event = (ts, extra = {}) => ({ workspaceId: 'T01', channelId: 'D01', channelKind: 'im', selfUserId: 'U01',
  msg: { ts, user: 'U02', text: 'A substantive message about our upcoming project meeting and agenda.', ...extra } });
let rows = [event('1730000000.000001'), event('1730000001.000001', { user: 'U01' }),
  event('1730000002.000001', { bot_id: 'B01' })];
const readCache = async () => ({ snapshots: 1, rows });
try {
  let c = new SlackCacheConnector({ readCache });
  assert.match(c.cursorPath, /state.json$/);
  let result = await c.pollOnce();
  assert.equal(result.appended, 2); assert.equal(result.dropped, 1);
  const state = await c.readCursor();
  c = new SlackCacheConnector({ readCache });
  assert.equal((await c.pollOnce()).appended, 0);
  assert.equal((await c.readCursor()).last_cursor_advance_ts, state.last_cursor_advance_ts);
  rows.push(event('1720000000.000001')); // newly visible older history
  assert.equal((await c.pollOnce()).appended, 1);
  const ledger = readFileSync(join(root, 'storage/sources/slack.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(ledger.length, 3);
  assert.equal(ledger[0].raw_content.consent_classification, 'third_party_inferred');
  assert.equal(ledger[1].raw_content.consent_classification, 'first_party');
  assert.equal(ledger[0].source_msg_id, 'slack:T01:D01:1730000000.000001');
  const beforeFailure = (await c.readCursor()).cache_seen_ids;
  c.readCache = async () => { throw new Error('private content must never be persisted'); };
  assert.equal((await c.pollOnce()).errors, 1);
  assert.deepEqual((await c.readCursor()).cache_seen_ids, beforeFailure);
  assert.equal((await c.readCursor()).last_error_kind, 'slack_cache_read_failed');
  c.readCache = readCache;
  rows.push(event('1730000010.000001'));
  const append = c.appendLedgerRow.bind(c);
  c.appendLedgerRow = async () => { throw new Error('failure'); };
  assert.equal((await c.pollOnce()).errors, 1);
  assert.deepEqual((await c.readCursor()).cache_seen_ids, beforeFailure);
  c.appendLedgerRow = append;
  assert.equal((await c.pollOnce()).appended, 1);
  const legacy = await c.readCursor();
  delete legacy.cache_revision_index; delete legacy.cache_revision_observations;
  await c.writeCursor(legacy);
  const originalBytes = readFileSync(c.sourceLedgerPath);
  const originalEvent = rows[0];
  rows = [event('1730000000.000001', { text: 'The project meeting has moved to Thursday with a different agenda.', edited: { ts: '1730000100.000001' } })];
  assert.equal((await c.pollOnce()).appended, 1);
  let stored = readFileSync(c.sourceLedgerPath, 'utf8').trim().split('\n').map(JSON.parse);
  const revision = stored.at(-1);
  assert.equal(revision.raw_content.subtype, 'message_changed');
  assert.equal(revision.raw_content.original_source_msg_id, ledger[0].source_msg_id);
  assert.equal(revision.raw_content.previous_revision_source_msg_id, ledger[0].source_msg_id);
  assert.equal('previous_text' in revision.raw_content, false);
  assert.equal(revision.ts, ledger[0].ts);
  assert(readFileSync(c.sourceLedgerPath).subarray(0, originalBytes.length).equals(originalBytes));
  assert(!JSON.stringify(await c.readCursor()).includes(rows[0].msg.text));
  for (let i = 0; i < 4; i++) assert.equal((await c.pollOnce()).appended, 0);
  c = new SlackCacheConnector({ readCache });
  assert.equal((await c.pollOnce()).appended, 0);
  rows = []; assert.equal((await c.pollOnce()).appended, 0);
  rows = [originalEvent]; assert.equal((await c.pollOnce()).appended, 0);
  rows = [event('1730000000.000001', { text: 'A conflicting text at the already captured edit timestamp.', edited: { ts: '1730000100.000001' } })];
  assert.equal((await c.pollOnce()).errors, 1);
  for (const ts of ['invalid', '1730000000.000000', '1730000090.000001']) {
    rows = [event('1730000000.000001', { text: 'Untrusted or stale replacement content remains unacknowledged.', edited: { ts } })];
    assert.equal((await c.pollOnce()).appended, 0);
  }
  rows = [event('1730000000.000001', { text: 'A second authenticated change records the latest final plan.', edited: { ts: '1730000200.000001' } })];
  assert.equal((await c.pollOnce()).appended, 1);
  stored = readFileSync(c.sourceLedgerPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(stored.at(-1).raw_content.previous_revision_source_msg_id, revision.source_msg_id);
  // Abrupt death after the durable revision append but before cursor publication.
  rows = [event('1730000000.000001', { text: 'The third authenticated edit survives a process interruption.', edited: { ts: '1730000300.000001' } })];
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const {SlackCacheConnector}=await import(${JSON.stringify(new URL('../lib/connectors/slack-cache.js', import.meta.url).href)});
    const c=new SlackCacheConnector({readCache:async()=>({snapshots:1,rows:${JSON.stringify(rows)}})});
    const write=c.writeCursor.bind(c);
    c.writeCursor=async state=>{if(state.cache_revision_observations?.['slack:T01:D01:1730000000.000001']?.edited==='1730000300.000001')process.exit(77);return write(state)};
    await c.pollOnce();
  `], { env: process.env, timeout: 10000 });
  assert.equal(child.status, 77);
  const afterCrash = readFileSync(c.sourceLedgerPath);
  c = new SlackCacheConnector({ readCache });
  assert.equal((await c.pollOnce()).appended, 0);
  assert(readFileSync(c.sourceLedgerPath).equals(afterCrash));
  const current = await c.readCursor();
  const savedIndex = current.cache_revision_index;
  await c.writeCursor({ ...current, cache_revision_index: { ...savedIndex, offset: 1 } });
  await assert.rejects(c.pollOnce(), /slack_revision_record_boundary/);
  await c.writeCursor(current);
  await c.writeCursor({ ...current, cache_revision_index: { ...savedIndex, identity: 'foreign' } });
  await assert.rejects(c.pollOnce(), /slack_revision_projection_changed/);
  await c.writeCursor(current);
  rows = Array.from({ length: 260 }, (_, n) => event(`${1740000000 + n}.000001`));
  assert.equal((await c.pollOnce()).appended, 260);
  const populated = await c.readCursor();
  delete populated.cache_revision_index;
  await c.writeCursor(populated);
  let decodes = 0;
  c.readCache = async () => { decodes++; return { snapshots: 1, rows }; };
  const firstPage = await c.pollOnce();
  assert.equal(firstPage.hasMore, true);
  assert.equal(decodes, 0);
  assert.equal(Object.keys((await c.readCursor()).cache_revision_index.entries).length <= 256, true);
  assert.equal((await c.pollOnce()).appended, 0);
  assert.equal(decodes, 1);
  const projected = (await c.readCursor()).cache_revision_index;
  assert.equal(projected.offset, readFileSync(c.sourceLedgerPath).length);
  assert.equal((await c.pollOnce()).appended, 0);
  assert.equal((await c.readCursor()).cache_revision_index.offset, projected.offset);
  rows = [event('1750000000.000001', { text: '' })];
  assert.equal((await c.pollOnce()).dropped, 1);
  rows = [event('1750000000.000001', { text: 'A previously empty message now contains an actionable meeting proposal.', edited: { ts: '1750000001.000001' } })];
  assert.equal((await c.pollOnce()).appended, 1);
  const firstRetained = readFileSync(c.sourceLedgerPath, 'utf8').trim().split('\n').map(JSON.parse).at(-1);
  assert.equal(firstRetained.source_msg_id, 'slack:T01:D01:1750000000.000001');
  assert.equal(firstRetained.raw_content.provider_edited_ts, '1750000001.000001');
  assert.equal(firstRetained.raw_content.original_source_msg_id, undefined);
  rows = [event('1750000000.000001', { text: 'The actionable meeting proposal has now changed to a later date.', edited: { ts: '1750000002.000001' } })];
  assert.equal((await c.pollOnce()).appended, 1);
  rows = [event('1750000000.000001', { text: 'A previously empty message now contains an actionable meeting proposal.', edited: { ts: '1750000001.000001' } })];
  assert.equal((await c.pollOnce()).appended, 0);
  const secret = 'PRIVATE_OLD_TEXT_SENTINEL_MUST_NOT_CROSS_CONSENT';
  rows = [event('1760000000.000001', { text: secret })];
  assert.equal((await c.pollOnce()).appended, 1);
  const quarantineRoot = join(root, 'quarantine-revision');
  process.env.QUARANTINE_BASE_DIR = quarantineRoot;
  rows = [event('1760000000.000001', { text: '', edited: { ts: '1760000001.000001' } })];
  assert.equal((await c.pollOnce()).dropped, 1);
  const quarantineFiles = readdirSync(quarantineRoot, { recursive: true }).filter(name => name.endsWith('.jsonl'));
  assert(quarantineFiles.length > 0);
  const quarantineBytes = quarantineFiles.map(name => readFileSync(join(quarantineRoot, name), 'utf8')).join('');
  assert(!quarantineBytes.includes(secret));
  assert(!quarantineBytes.includes('previous_text'));
  // Exercise the actual child-process protocol separately from injected readCache arrays.
  const parser = join(root, 'row-parser');
  writeFileSync(parser, `#!/usr/bin/env python3
import json, os, sys, time
mode = sys.argv[2]
count = 512 if mode == 'large' else 2
with os.fdopen(3, 'wb') as out:
    for i in range(count):
        msg = {'ts': f'{1780000000+i}.000001', 'files': [], 'user': 'U02',
               'text': 'This project planning message has sufficient content.' if mode != 'large' else 'x'*67500}
        row = {'workspaceId':'T01','channelId':'D01','channelKind':'im','selfUserId':'U01','msg':msg}
        if mode == 'invalid-ts' and i == 1: msg['ts'] = 'unknown'
        data = json.dumps(row).encode()
        if mode == 'invalid-utf8' and i == 1: data = b'\\xff'
        out.write(data + b'\\n')
if mode == 'stalled': time.sleep(30)
if mode == 'nonzero': sys.exit(1)
manifest = {'rows': 3 if mode == 'wrong-count' else count, 'snapshots': 1}
if mode == 'invalid-history': manifest['history']={'removed':['bad']}
if mode == 'oversized': manifest['oversized'] = 1
if mode == 'bad-oversized': manifest['oversized'] = True
if mode == 'unbounded-oversized': manifest['oversized'] = 1000001
if mode == 'zero-oversized': manifest['oversized'] = 0
print(json.dumps(manifest))
`, { mode: 0o700 });
  const beforeStream = readFileSync(c.sourceLedgerPath);
  const previousIds = (await c.readCursor()).cache_seen_ids;
  for (const profile of ['invalid-history','nonzero', 'wrong-count', 'invalid-ts', 'invalid-utf8', 'bad-oversized', 'zero-oversized', 'unbounded-oversized', 'stalled']) {
    const reader = new SlackCacheConnector({ python: parser, profile,
      signal: profile === 'stalled' ? AbortSignal.timeout(200) : undefined });
    assert.equal((await reader.pollOnce()).errors, 1, profile);
    assert(readFileSync(c.sourceLedgerPath).equals(beforeStream), profile);
    assert.deepEqual((await c.readCursor()).cache_seen_ids, previousIds, profile);
  }
  const large = await openDesktopSnapshot({ python: parser, profile: 'large' });
  try {
    assert.equal(large.count, 512);
    let bytes = 0;
    for await (const row of large.rows) bytes += row.msg.text.length;
    assert(bytes > 32 * 1024 * 1024);
  } finally { await large.close(); }
  const publicCache = await readDesktopCache({ python: parser, profile: 'complete' });
  assert.equal(publicCache.snapshots, 1);
  assert.equal(publicCache.rows.length, 2);
  const cancel = new AbortController();
  const interrupted = new SlackCacheConnector({ python: parser, profile: 'complete', signal: cancel.signal });
  const save = interrupted.appendLedgerRow.bind(interrupted);
  interrupted.appendLedgerRow = async row => { const result = await save(row); cancel.abort(); return result; };
  await assert.rejects(interrupted.pollOnce(), { name: 'AbortError' });
  const resumed = new SlackCacheConnector({ python: parser, profile: 'complete' });
  assert.equal((await resumed.pollOnce()).appended, 1);
  const sourceAfterResume = readFileSync(c.sourceLedgerPath);
  assert.equal((await resumed.pollOnce()).appended, 0);
  assert(readFileSync(c.sourceLedgerPath).equals(sourceAfterResume));
  const recoveredIds = (await resumed.readCursor()).cache_seen_ids;
  for (const value of publicCache.rows) {
    const id = 'slack:T01:D01:' + value.msg.ts;
    assert(recoveredIds.includes(id));
    assert.equal(sourceAfterResume.toString('utf8').split('\n').filter(Boolean).map(JSON.parse).filter(r => r.source_msg_id === id).length, 1);
  }
  const partial = new SlackCacheConnector({ python: parser, profile: 'oversized' });
  const partialResult = await partial.pollOnce();
  assert.equal(partialResult.oversized, 1);
  assert.equal(partialResult.appended, 0);
  assert.equal(partialResult.errors, 1);
  assert.equal(partialResult.cached, 3);
  const partialState = await partial.readCursor();
  assert.equal(partialState.cache_oversized_rows, 1);
  assert.equal(partialState.last_error_kind, 'slack_cache_row_too_large');
  assert.deepEqual(partialState.cache_seen_ids, recoveredIds);
  assert.equal((await resumed.pollOnce()).errors, 0);
  assert.equal((await resumed.readCursor()).cache_oversized_rows, 0);
  const sidecar = join(root,'connectors/slack/slack-history-exclusions.json');
  const previousState=readFileSync(c.cursorPath), previousEvidence=readFileSync(sidecar);
  const removedId=ledger[0].source_msg_id;
  const native=new SlackCacheConnector({readCache:async()=>({rows:[],snapshots:1,
    history:{ambiguous:[],removed:[removedId],restricted:[],members:{},channels:{},overflow:false}})});
  await native.pollOnce();
  const evidence=readFileSync(sidecar);
  assert.deepEqual(JSON.parse(evidence).evidence.removed,[removedId]);
  writeFileSync(sidecar,previousEvidence);
  await assert.rejects(native.pollOnce(),/authority_unrecognized/);
  writeFileSync(sidecar,evidence);writeFileSync(c.cursorPath,previousState);
  assert.equal((await native.pollOnce()).errors,0);
  assert.deepEqual(JSON.parse(readFileSync(sidecar)).evidence.removed,[removedId]);
  rmSync(sidecar);rmSync(c.cursorPath);
  await assert.rejects(native.pollOnce(),/restore_required/);
  console.log('PASS Slack cache: replay, restart, late history, policy, read failure, append retry');
} finally { rmSync(root, { recursive: true, force: true }); }
