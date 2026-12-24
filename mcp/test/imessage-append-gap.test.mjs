import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const root = mkdtempSync(join(tmpdir(), 'imessage-gap-'));
for (const [key, sub] of Object.entries({MEMORY_ROOT:'', POLICY_BASE_DIR:'policy', STORAGE_BASE_DIR:'storage', LEDGERS_BASE_DIR:'ledgers', CONNECTORS_BASE_DIR:'connectors'})) {
  process.env[key] = join(root, sub); mkdirSync(process.env[key], {recursive:true});
}
process.on('exit', () => rmSync(root, {recursive:true, force:true}));
const { IMessageConnector } = await import('../lib/connectors/imessage.js');
for (const mode of ['append-before', 'append-after', 'build']) for (const failAt of [1, 2]) {
  test(`${mode} row ${failAt}: contiguous cursor, restart retry, no duplicate or skipped rows`, async () => {
    const dir = join(root, `${mode}-${failAt}`); mkdirSync(dir);
    const dbPath = join(dir, 'chat.db'); const db = new DatabaseSync(dbPath);
    db.exec(readFileSync(new URL('./fixtures/imessage-fixture.sql', import.meta.url), 'utf8'));
    const expected = db.prepare('SELECT ROWID AS rowid, guid FROM message ORDER BY ROWID').all(); db.close();
    const opts = {chatDbPath:dbPath, sourceLedgerPath:join(dir,'rows.jsonl'), cursorPath:join(dir,'cursor.json'), resolveContactNames:false};
    const c = new IMessageConnector(opts); const append = c.appendLedgerRow.bind(c); const build = c._buildLedgerRow.bind(c);
    const calls = []; let fired = false;
    c.appendLedgerRow = async row => {
      calls.push(row.source_msg_id);
      if (mode.startsWith('append') && row.source_msg_id === expected[failAt-1].guid && !fired) {
        fired = true; if (mode === 'append-after') await append(row);
        throw new Error('injected append failure');
      }
      return append(row);
    };
    c._buildLedgerRow = row => {
      if (mode === 'build' && row.rowid === failAt && !fired) { fired = true; throw new Error('injected build failure'); }
      return build(row);
    };
    const first = await c.pollOnce(); assert.equal(fired, true); assert.equal(first.errors, 1);
    assert.equal(first.latest_message_rowid, failAt === 1 ? null : failAt-1);
    assert.equal((await c.readCursor())?.last_message_rowid ?? null, failAt === 1 ? null : failAt-1);
    assert.ok(!calls.includes(expected[failAt].guid), 'later row must not pass failed row');
    const restarted = new IMessageConnector(opts); const retry = await restarted.pollOnce(); assert.equal(retry.errors, 0);
    assert.equal((await restarted.readCursor()).last_message_rowid, expected.at(-1).rowid);
    const rows = readFileSync(opts.sourceLedgerPath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(r => r.source_msg_id), expected.map(r => r.guid));
    assert.equal(new Set(rows.map(r => r.source_msg_id)).size, expected.length);
    assert.equal((await restarted.pollOnce()).appended, 0);
    assert.equal(readFileSync(opts.sourceLedgerPath,'utf8').trim().split('\n').length, expected.length);
  });
}
