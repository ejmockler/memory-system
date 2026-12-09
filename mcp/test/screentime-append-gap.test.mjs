import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ScreenTimeConnector} from '../lib/connectors/screentime.js';

const sql = readFileSync(new URL('./fixtures/screentime-fixture.sql', import.meta.url), 'utf8');
for (const writeFirst of [false, true]) {
  test(`retry the failed Screen Time row after restart, durable write before failure = ${writeFirst}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'screen-prefix-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const opts = {
      knowledgeDbPath: join(dir, 'knowledgeC.db'), dndAssertionsPath: join(dir, 'dnd.json'),
      sourceLedgerPath: join(dir, 'screen.jsonl'), cursorPath: join(dir, 'cursor.json'),
    };
    const db = new DatabaseSync(opts.knowledgeDbPath);
    try { db.exec(sql); db.exec("UPDATE ZOBJECT SET ZSTREAMNAME = '/app/usage' WHERE Z_PK IN (11, 12)"); } finally { db.close(); }
    const c = new ScreenTimeConnector(opts);
    const append = c.appendLedgerRow.bind(c);
    c.appendLedgerRow = async row => {
      if (row.source_msg_id !== 'screentime:11') return append(row);
      if (writeFirst) await append(row);
      throw new Error('interrupted');
    };
    const first = await c.pollOnce();
    assert.equal(first.errors.some(x => x.kind === 'append_failed'), true, JSON.stringify(first.errors));
    assert.equal((await c.readCursor()).last_z_pk, 10);
    const resumed = new ScreenTimeConnector(opts);
    await resumed.pollOnce();
    assert.equal((await resumed.readCursor()).last_z_pk, 22);
    const ids = readFileSync(opts.sourceLedgerPath, 'utf8').trim().split('\n').map(x => JSON.parse(x).source_msg_id);
    assert.ok(ids.includes('screentime:11'));
    assert.ok(ids.includes('screentime:12'));
    assert.equal(ids.length, new Set(ids).size);
  });
}

test('filtered full page continues only when another source row exists', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'screen-page-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const opts = {
    knowledgeDbPath: join(dir, 'knowledgeC.db'), dndAssertionsPath: join(dir, 'dnd.json'),
    sourceLedgerPath: join(dir, 'screen.jsonl'), cursorPath: join(dir, 'cursor.json'),
  };
  const db = new DatabaseSync(opts.knowledgeDbPath);
  try {
    db.exec(sql);
    db.exec("DELETE FROM ZOBJECT; WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<2000) INSERT INTO ZOBJECT (Z_PK, ZSTREAMNAME) SELECT n, '/filtered' FROM ids");
  } finally { db.close(); }
  const c = new ScreenTimeConnector(opts);
  const first = await c.pollOnce();
  assert.equal(first.appended,0);
  assert.equal(first.hasMore,true);
  assert.ok(Number.isFinite(first.cursorProgressAt));
  assert.equal((await c.readCursor()).last_z_pk,1000);
  const next = await new ScreenTimeConnector(opts).pollOnce();
  assert.equal(next.hasMore,false);
  assert.equal((await c.readCursor()).last_z_pk,2000);
  assert.equal((await c.pollOnce()).cursorProgressAt,null);
});

test('replacing and restoring Core Data stores retains independent cursor positions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'screen-store-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const opts = {
    knowledgeDbPath: join(dir, 'A.db'), dndAssertionsPath: join(dir, 'dnd.json'),
    sourceLedgerPath: join(dir, 'screen.jsonl'), cursorPath: join(dir, 'cursor.json'),
  };
  for (const store of ['A','B']) {
    const db = new DatabaseSync(join(dir,store+'.db'));
    try {
      db.exec(sql);
      db.exec("CREATE TABLE Z_METADATA(Z_UUID TEXT); DELETE FROM ZOBJECT WHERE Z_PK <> 10");
      db.prepare('INSERT INTO Z_METADATA VALUES (?)').run(store);
    } finally {db.close();}
  }
  const capture = store => new ScreenTimeConnector({...opts,knowledgeDbPath:join(dir,store+'.db')}).pollOnce();
  assert.equal((await capture('A')).appended,1);
  assert.equal((await capture('B')).appended,1);
  assert.equal((await capture('A')).appended,0);
  assert.equal((await capture('B')).appended,0);
  const ids = readFileSync(opts.sourceLedgerPath,'utf8').trim().split('\n').map(row=>JSON.parse(row).source_msg_id);
  assert.deepEqual(ids,['screentime:10','screentime:uuid:B:10']);
});
