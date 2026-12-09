import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const moduleURL = new URL('../lib/connectors/slack-cache.js', import.meta.url).href;
const child = `
const root=process.argv[1], mode=process.argv[2], variant=process.argv[3];
process.env.MEMORY_ROOT=root;
for(const [key,part] of Object.entries({POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'}))process.env[key]=root+'/'+part;
const fs=await import('node:fs');
const {SlackCacheConnector}=await import(${JSON.stringify(moduleURL)});
const count=variant==='large'?2:258;
const rows=Array.from({length:count},(_,i)=>({workspaceId:'T01',channelId:'D01',channelKind:'im',selfUserId:'U01',msg:{ts:'1730000000.'+String(i).padStart(6,'0'),user:'U02',text:variant==='large'&&i===1?'Substantive fixture content '.repeat(100000):'Substantive private synthetic delivery fixture details.'}}));
const clock=mode==='normal'?'2026-01-02T00:00:00.000Z':'2026-01-01T00:00:00.000Z';
const c=new SlackCacheConnector({now:()=>clock,readCache:async()=>({snapshots:1,rows})});
const original=c.writeCursor.bind(c);
if(mode==='torn') {
  const mutable=(await import('node:fs')).default;
  const originalWrite=mutable.writeSync;
  mutable.writeSync=(fd,buffer,offset,length,position)=>{
    let isSource=false;
    try { const a=mutable.fstatSync(fd),b=mutable.statSync(c.sourceLedgerPath);isSource=a.ino===b.ino&&a.dev===b.dev; }catch{}
    if(isSource) { originalWrite(fd,buffer,offset,Math.min(length,19),position);mutable.fsyncSync(fd);process.kill(process.pid,'SIGKILL'); }
    return originalWrite(fd,buffer,offset,length,position);
  };
  (await import('node:module')).syncBuiltinESMExports();
}
if(mode==='crash')c.writeCursor=async()=>process.kill(process.pid,'SIGKILL');
if(mode==='after-cursor')c.writeCursor=async state=>{await original(state);process.kill(process.pid,'SIGKILL')};
if(mode==='partial')c.writeCursor=async state=>{fs.appendFileSync(c.sourceLedgerPath,'{"partial":');await original(state)};
try { await c.pollOnce(); } catch(error) { console.error(error.message);process.exitCode=2; }
`;
function run(root, mode, variant='bulk') {
  return spawnSync(process.execPath, ['--input-type=module','-e',child,root,mode,variant], { encoding:'utf8', timeout:30000 });
}
function readRows(root) { return readFileSync(join(root,'storage/sources/slack.jsonl'),'utf8').trim().split('\n').map(JSON.parse); }
for(const variant of ['bulk','large']) test(`SIGKILL append-before-cursor: ${variant} survives restart without tail-window duplicates`,()=>{
  const root=mkdtempSync(join(tmpdir(),'slack-transaction-'));
  try {
    assert.equal(run(root,'crash',variant).signal,'SIGKILL');
    const before=readRows(root);
    assert.equal(before.length,variant==='bulk'?258:2);
    if(variant==='large')assert.ok(readFileSync(join(root,'storage/sources/slack.jsonl')).length>2*1024*1024);
    const resumed=run(root,'normal',variant);assert.equal(resumed.status,0,resumed.stderr);
    assert.deepEqual(readRows(root),before);
    const cursor=JSON.parse(readFileSync(join(root,'connectors/slack/state.json')));
    assert.equal(cursor.cache_seen_ids.length,before.length);
    assert.equal(cursor.last_cursor_advance_ts,"2026-01-02T00:00:00.000Z");
    assert.equal(existsSync(join(root,'storage/sources/slack.jsonl.reconcile.json')),false);
  } finally {rmSync(root,{recursive:true,force:true});}
});
test('committed cursor before journal retirement survives restart',()=>{
  const root=mkdtempSync(join(tmpdir(),'slack-transaction-'));
  try {
    assert.equal(run(root,'after-cursor').signal,'SIGKILL');
    const before=readRows(root);
    const resumed=run(root,'normal');assert.equal(resumed.status,0,resumed.stderr);
    assert.deepEqual(readRows(root),before);
    const cursor=JSON.parse(readFileSync(join(root,'connectors/slack/state.json')));
    assert.equal(cursor.last_cursor_advance_ts,"2026-01-01T00:00:00.000Z");
  } finally {rmSync(root,{recursive:true,force:true});}
});
test('partial appended tail refuses checkpoint and restart; preserves bytes and intent',()=>{
  const root=mkdtempSync(join(tmpdir(),'slack-transaction-'));
  try {
    const failed=run(root,'partial');assert.equal(failed.status,2);assert.match(failed.stderr,/partial_tail/);
    const path=join(root,'storage/sources/slack.jsonl'),before=readFileSync(path);
    assert.equal(existsSync(join(root,'connectors/slack/state.json')),false);
    assert.equal(existsSync(path+'.reconcile.json'),true);
    const retry=run(root,'normal');assert.equal(retry.status,2);assert.match(retry.stderr,/partial_tail/);
    assert.deepEqual(readFileSync(path),before);
    assert.equal(existsSync(join(root,'connectors/slack/state.json')),false);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('SIGKILL inside exact stamped append resumes matching prefix without truncation',()=>{
  const root=mkdtempSync(join(tmpdir(),'slack-transaction-'));
  try {
    assert.equal(run(root,'torn').signal,'SIGKILL');
    const path=join(root,'storage/sources/slack.jsonl');
    assert.equal(readFileSync(path).length,19);
    assert.equal(existsSync(path+'.append-intent'),true);
    const resumed=run(root,'normal');assert.equal(resumed.status,0,resumed.stderr);
    const rows=readRows(root);assert.equal(rows.length,258);
    assert.equal(new Set(rows.map(row=>row.source_msg_id)).size,258);
    assert.equal(existsSync(path+'.append-intent'),false);
  } finally {rmSync(root,{recursive:true,force:true});}
});
test('tampered anchored torn prefix preserves source and exact intent',()=>{
  const root=mkdtempSync(join(tmpdir(),'slack-transaction-'));
  try {
    assert.equal(run(root,'torn').signal,'SIGKILL');
    const path=join(root,'storage/sources/slack.jsonl');
    const bytes=readFileSync(path);bytes[3]^=1;writeFileSync(path,bytes);
    const intent=readFileSync(path+'.append-intent');
    const resumed=run(root,'normal');assert.equal(resumed.status,2);assert.match(resumed.stderr,/prefix_mismatch/);
    assert.deepEqual(readFileSync(path),bytes);assert.deepEqual(readFileSync(path+'.append-intent'),intent);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('physical Slack tail checks retain escaping, line windows and same-inode updates', async t => {
  const { SlackConnector } = await import('../lib/connectors/slack.js');
  const { ConnectorBase } = await import('../lib/connectors/index.js');
  const root = mkdtempSync(join(tmpdir(), 'slack-tail-physical-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source.jsonl');
  const args = { sourceLedgerPath: source, cursorPath: join(root, 'state.json') };
  const slack = new SlackConnector(args);
  const generic = new ConnectorBase({ ...args, source: 'fixture', sourcePolicyForRow: () => ({}) });
  generic.dedupTailLines = slack.dedupTailLines = 2;
  function verify(lines, ids) {
    writeFileSync(source, lines.join('\n') + '\n');
    for (const [id, expected] of ids) {
      assert.equal(generic._isDuplicate(id), expected);
      assert.equal(slack._isDuplicate(id), expected);
    }
  }
  verify(['{"source_msg_id":"old"}','{"source_msg_id":"slack:T1:D1:12.3","content":"no-match"}',
    '{"source_msg_id":"\\u0061bc","text":"only-in-body"}'],
    [['old',false],['abc',true],['slack:T1:D1:12.3',true],['only-in-body',false],['missing',false]]);
  verify(['{"source_msg_id":"old"}','{"source_msg_id":"café"}','{"source_msg_id":"with\\nnewline"}'],
    [['old',false],['café',true],['with\nnewline',true],['abc',false]]);
  verify(['{"source_msg_id":"cross-cut","padding":"'+'x'.repeat(512*1024)+'"}','{"source_msg_id":"visible"}'],
    [['cross-cut',false],['visible',true]]);
  verify(['{"source_msg_id":"new"}'], [['new',true],['visible',false]]);
  writeFileSync(source, '{"source_msg_id":"partial"}');
  for (const c of [slack, generic]) assert.throws(() => c._isDuplicate('absent'), { code: 'CONNECTOR_INCOMPLETE_TAIL' });
});
