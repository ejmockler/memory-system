import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ConnectorBase} from '../lib/connectors/index.js';

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(),'connector-write-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const owner = () => new ConnectorBase({
    source: 'fixture', sourceLedgerPath: join(dir,'ledger'), cursorPath: join(dir,'state'),
    sourcePolicyForRow: () => ({deletion_semantics:'immutable',consent_basis:'operator'})
  });
  return {dir, owner, row: {source_msg_id:'test:one'}};
}
async function fault(name, wrap, operation) {
  const original = fs[name];
  fs[name] = wrap(original); syncBuiltinESMExports();
  try { await operation(); } finally { fs[name] = original; syncBuiltinESMExports(); }
}

test('complete ledger line must become durable before duplicate acknowledgement after restart', async t => {
  const {owner,row} = fixture(t);
  await fault('fsyncSync', () => () => {throw Object.assign(Error('injected'),{code:'EIO'});}, async () => {
    await assert.rejects(owner().appendLedgerRow(row),{code:'EIO'});
    await assert.rejects(owner().appendLedgerRow(row),{code:'EIO'});
  });
  assert.equal((await owner().appendLedgerRow(row)).appended,false);
  assert.equal(fs.readFileSync(owner().sourceLedgerPath,'utf8').trimEnd().split('\n').length,1);
});
test('unterminated record cannot acknowledge a cursor or absorb a subsequent row', async t => {
  const {owner,row} = fixture(t);
  for(const prefix of ['{"source_msg_id":"test:one"}','{"source_msg_id":']) {
    fs.writeFileSync(owner().sourceLedgerPath,prefix);
    await assert.rejects(owner().appendLedgerRow(row),{code:'CONNECTOR_INCOMPLETE_TAIL'});
    assert.equal(fs.readFileSync(owner().sourceLedgerPath,'utf8'),prefix);
  }
});
test('zero progress fails on the first write and discards an incomplete private cursor temp', async t => {
  const {dir,owner} = fixture(t);
  await owner().writeCursor({last:1});
  let calls = 0;
  await fault('writeSync', () => () => {
    if (++calls>1) throw Error('unexpected repeated write');
    return 0;
  }, async () => {await assert.rejects(owner().writeCursor({last:2}),{code:'CONNECTOR_WRITE_STALLED'});});
  assert.equal(calls,1);
  assert.deepEqual(await owner().readCursor(),{last:1});
  assert.deepEqual(fs.readdirSync(dir),['state']);
});

test('Telegram holds its staging cursor across a completed source write with failed sync and resumes exactly once', async t => {
  const {TelegramConnector} = await import('../lib/connectors/telegram.js');
  const {dir} = fixture(t);
  const opts = {stagingFile:join(dir,'input.jsonl'),cursorPath:join(dir,'tg-state.json'),sourceLedgerPath:join(dir,'tg-source.jsonl')};
  const line = JSON.stringify({peer_type:'user',peer_id:61,message_id:7,ts:'2026-06-06T10:00:00Z',
    sender_id:61,text:'Synthetic message for the committed source test',is_outgoing:false,is_self:false})+'\n';
  fs.writeFileSync(opts.stagingFile,line);
  const connector = () => new TelegramConnector(opts);
  await fault('fsyncSync', original => fd => {
    if(fs.existsSync(opts.sourceLedgerPath) && fs.fstatSync(fd).ino===fs.statSync(opts.sourceLedgerPath).ino)
      throw Object.assign(Error('injected source sync failure'),{code:'EIO'});
    return original(fd);
  }, async () => {
    for(let i=0;i<2;i++) {
      const c=connector();
      assert.ok((await c.pollOnce()).errors>0);
      assert.equal((await c.readCursor())?.staging_byte_offset??0,0);
    }
  });
  const c=connector();
  assert.equal((await c.pollOnce()).errors,0);
  assert.equal((await c.readCursor()).staging_byte_offset,Buffer.byteLength(line));
  assert.equal(fs.readFileSync(opts.sourceLedgerPath,'utf8').trimEnd().split('\n').length,1);
});

test('duplicate acknowledgement waits for directory publication', async t => {
  const {owner,row} = fixture(t);
  await fault('fsyncSync', original => fd => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(Error('directory sync failed'), {code: 'EIO'});
    return original(fd);
  }, async () => {
    await assert.rejects(owner().appendLedgerRow(row), {code:'EIO'});
    await assert.rejects(owner().appendLedgerRow(row), {code:'EIO'});
  });
  assert.equal((await owner().appendLedgerRow(row)).appended, false);
});

test('duplicate acknowledgement detects a name replaced with a symlink to its inode', async t => {
  const {owner,row} = fixture(t);
  const ledger = owner().sourceLedgerPath;
  await owner().appendLedgerRow(row);
  await fault('fsyncSync', original => fd => {
    if (fs.fstatSync(fd).isDirectory()) {
      fs.renameSync(ledger, ledger + '.original');
      fs.symlinkSync(ledger + '.original', ledger);
    }
    return original(fd);
  }, async () => {
    await assert.rejects(owner().appendLedgerRow(row), {code:'CONNECTOR_SOURCE_CHANGED'});
  });
});
