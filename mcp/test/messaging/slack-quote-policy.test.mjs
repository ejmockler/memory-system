import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, unlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {RepairAuthorityProjection} from '../../lib/recall/repair-authority-projection.mjs';
import {CAPS} from '../../lib/validation.js';
import {openSlackQuotePolicy} from '../../lib/messaging/slack-quote-policy.js';

// The policy reader runs SQLite in a read-only OS sandbox. That needs Darwin and a
// process that is not itself sandboxed (sandbox-exec cannot nest).
const SANDBOX = process.platform==='darwin' && spawnSync('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)','/usr/bin/true']).status===0;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'slack-batch-policy-'));
  for (const name of ['ledgers', 'policy', 'storage']) mkdirSync(join(root, name));
  const ledger = join(root, 'ledgers/memory.jsonl');
  writeFileSync(ledger, '');
  const id = createHash('sha256').update(JSON.stringify([CAPS.ACTIVE_EMBED_MODEL_VERSION, 'ledger', 'ledgers/memory.jsonl'])).digest('hex');
  const db = new RepairAuthorityProjection({ledgerPath: ledger, databasePath: join(root, 'storage/repair-projections', id + '.sqlite')});
  t.after(() => { db.close(); rmSync(root, {recursive: true, force: true}); });
  const add = row => appendFileSync(ledger, JSON.stringify(row) + '\n');
  const publish = () => { while (db.advance().advanced) {} db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); };
  return {root, ledger, add, publish, projection:db, guard: () => openSlackQuotePolicy({root})};
}

test('a canonical exclusion or revoke suppresses raw Slack quotes across direct and corroborated native IDs', t => {
  const {add, publish, guard} = fixture(t);
  const ref = {source: 'slack', source_msg_id: 'native-slack-row'};
  add({kind: 'fact', id: 'direct', source_refs: [ref]});
  add({kind: 'fact', id: 'other-source', source_refs: [{source: 'mail', source_msg_id: 'mail-row'}]});
  add({kind: 'policy', policy_kind: 'corroboration', id: 'link', targets: ['other-source'], payload: {source_ref: ref}});
  publish();
  for (const event of [
    {policy_kind: 'excise', targets: ['native-slack-row']},
    {policy_kind: 'excise', targets: ['direct']},
    {policy_kind: 'excise', targets: ['other-source']},
    {policy_kind: 'connector_revoke', target_source: 'mail'},
    {policy_kind: 'connector_revoke', target_source: 'slack'},
  ].entries()) {
    const [sequence, fields] = event, id = 'exclude-' + sequence;
    const snapshot = guard();
    assert.equal(snapshot?.verify(), true);
    add({kind: 'policy', id, ...fields});
    assert.equal(snapshot.verify(), false);
    assert.equal(guard(), null);
    publish();
    assert.equal(guard(), null);
    add({kind: 'policy', policy_kind: 'rescind', id: 'restore-' + sequence, targets: [id]});
    publish();
    assert.equal(guard()?.verify(), true);
  }
});

test('an incomplete prefix, ambiguous suffix, predicate, retrospective drop, or namespace change closes the batch', t => {
  const {root, add, publish, guard} = fixture(t);
  assert.equal(guard(), null);
  publish();
  add({kind: 'fact', id: 'f'});
  assert.equal(guard(), null);
  publish();
  add({kind: 'fact', id: 'small-fact'});
  assert.equal(guard()?.verify(), true);
  const old = guard();
  const predicates = join(root, 'policy/predicates.jsonl');
  writeFileSync(predicates, '{}\n');
  assert.equal(old.verify(), false);
  assert.equal(guard(), null);
  unlinkSync(predicates);
  const dropDir = join(root, 'storage/salience-sidecars');
  mkdirSync(dropDir);
  const snapshot = guard();
  writeFileSync(join(dropDir, 'retroactive-drop-test.jsonl'), '{}\n');
  assert.equal(snapshot.verify(), false);
  assert.equal(guard(), null);
  rmSync(dropDir, {recursive: true});
  add({kind: 'fact', id: 'oversized', text: 'f'.repeat(65536)});
  assert.equal(guard(), null);
});

import {openSlackHistoryPolicy} from '../../lib/messaging/slack-quote-policy.js';
import {renameSync, readFileSync} from 'node:fs';
test('ordinary disclosure refreshes one clean projection change, holds actual policy and namespace changes',t=>{
  const {root, ledger, add, publish}=fixture(t);
  add({kind:'fact',id:'seed'});publish();
  let view=openSlackHistoryPolicy({root});
  add({kind:'fact',id:'ordinary'});publish();assert.equal(view.verify(),true);
  add({kind:'fact',id:'second'});publish();assert.equal(view.verify(),false);
  view=openSlackHistoryPolicy({root});add({kind:'policy',policy_kind:'connector_revoke',id:'revoke',target_source:'mail'});
  assert.equal(view.verify(),false);publish();assert.equal(view.verify(),false);
  add({kind:'policy',policy_kind:'rescind',id:'undo',targets:['revoke']});publish();
  view=openSlackHistoryPolicy({root});writeFileSync(join(root,'policy/predicates.jsonl'),'{}\n');assert.equal(view.verify(),false);
  unlinkSync(join(root,'policy/predicates.jsonl'));
  view=openSlackHistoryPolicy({root});const data=readFileSync(ledger);renameSync(ledger,ledger+'.old');writeFileSync(ledger,data);assert.throws(publish,/identity/);
  assert.equal(view.verify(),false);
});
test('a previously accepted unprojected fact suffix cannot be rewritten during refresh',t=>{
  const {root,ledger,add,publish}=fixture(t);add({kind:'fact',id:'seed'});publish();add({kind:'fact',id:'first-tail'});
  const view=openSlackHistoryPolicy({root});assert.equal(view.verify(),true);
  writeFileSync(ledger,readFileSync(ledger,'utf8').replace('first-tail','other-tail'));add({kind:'fact',id:'another'});publish();
  assert.equal(view.verify(),false);
});

test('ordinary history tolerates unrelated policy sidecar writes while fencing directory replacement',t=>{
 const {root,add,publish}=fixture(t);add({kind:'fact',id:'seed'});publish();
 let view=openSlackHistoryPolicy({root});writeFileSync(join(root,'policy/rerank-work.tmp'),'unrelated');
 assert.equal(view.verify(),true);
 view=openSlackHistoryPolicy({root});renameSync(join(root,'policy'),join(root,'old-policy'));mkdirSync(join(root,'policy'));
 assert.equal(view.verify(),false);
 view=openSlackHistoryPolicy({root});mkdirSync(join(root,'storage/salience-sidecars'));writeFileSync(join(root,'storage/salience-sidecars/retroactive-drop-test.jsonl'),'{}\n');
 assert.equal(view.verify(),false);
});

import {openSlackHistoryPolicyForCatchup} from '../../lib/messaging/slack-quote-policy.js';
test('catchup acquisition waits for a finite WAL checkpoint, and still checks newly committed revocation',async t=>{
  const {root,add,publish,projection}=fixture(t);
  add({kind:'fact',id:'seed'});publish();
  add({kind:'fact',id:'new'});projection.advance();
  assert.equal(openSlackHistoryPolicy({root}),null);
  setTimeout(publish,10);
  assert.equal((await openSlackHistoryPolicyForCatchup({root}))?.verify(),true);
  add({kind:'policy',policy_kind:'connector_revoke',id:'r',target_source:'mail'});projection.advance();
  setTimeout(publish,10);
  assert.equal(await openSlackHistoryPolicyForCatchup({root}),null);
});

test('final disclosure waits only once for an identified WAL and synchronously rechecks all original authority',async t=>{
  const {root,add,publish,projection}=fixture(t);
  add({kind:'fact',id:'seed'});publish();
  const prior=await openSlackHistoryPolicyForCatchup({root});
  add({kind:'fact',id:'new'});projection.advance();
  assert.equal(prior.verify(),false);
  setTimeout(publish,10);await prior.settle();assert.equal(prior.verify(),true);
  add({kind:'fact',id:'churn'});projection.advance();publish();
  assert.equal(prior.verify(),false);await prior.settle();assert.equal(prior.verify(),false);
  const revoked=await openSlackHistoryPolicyForCatchup({root});
  add({kind:'policy',policy_kind:'connector_revoke',id:'r',target_source:'mail'});projection.advance();
  assert.equal(revoked.verify(),false);
  await Promise.all([new Promise(resolve=>setTimeout(()=>{publish();resolve();},10)),revoked.settle()]);
  assert.equal(revoked.verify(),false);
});

test('an open writer serves a committed snapshot without writing SHM and detects a policy present only in WAL',async t=>{
  const {root,ledger,add,publish,projection}=fixture(t);
  add({kind:'fact',id:'seed'});publish();
  const prior=await openSlackHistoryPolicyForCatchup({root});
  add({kind:'fact',id:'new'});projection.advance();
  assert.equal(prior.verify(),false);
  const file=projection.db.prepare('PRAGMA database_list').get().file;
  const sidecars=()=>['','-wal','-shm'].map(s=>createHash('sha256').update(readFileSync(file+s)).digest('hex'));
  const before=sidecars();
  const [first]=await Promise.all([openSlackHistoryPolicyForCatchup({root}),prior.settle()]);
  if (!SANDBOX) {assert.equal(first,null);assert.equal(prior.verify(),false);return;}
  assert.equal(first?.verify(),true);assert.equal(prior.verify(),true);
  assert.deepEqual(sidecars(),before);
  // No ledger drift can explain this denial: the uncheckpointed projection
  // actually contains an active revocation absent from the immutable main.
  projection.db.prepare('INSERT INTO exclusions VALUES (?,NULL,?,1)').run('held-wal-revoke','mail');
  assert.equal(first.verify(),false);await first.settle();assert.equal(first.verify(),false);
  assert.equal(await openSlackHistoryPolicyForCatchup({root}),null);
});

test('a missing SHM on a sustained WAL stays missing and the source is withheld',async t=>{
  const {root,add,publish,projection}=fixture(t);
  add({kind:'fact',id:'seed'});publish();add({kind:'fact',id:'new'});projection.advance();
  const file=projection.db.prepare('PRAGMA database_list').get().file;
  renameSync(file+'-shm',file+'.retained-shm');
  try {
    assert.equal(await openSlackHistoryPolicyForCatchup({root}),null);
    assert.throws(()=>readFileSync(file+'-shm'),{code:'ENOENT'});
  } finally {renameSync(file+'.retained-shm',file+'-shm');}
});

test('an oversized active WAL is outside the request recovery budget',async t=>{
  const {root,add,publish,projection}=fixture(t);add({kind:'fact',id:'seed'});publish();
  projection.db.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE spill(b BLOB); INSERT INTO spill VALUES(zeroblob(4194304));');
  assert.equal(await openSlackHistoryPolicyForCatchup({root}),null);
});

test('concurrent reads of one sustained authority share one sandbox child and independently validate their responses',async t=>{
  if (!SANDBOX) return t.skip('needs the Darwin read-only sandbox, unavailable here');
  const {createHook}=await import('node:async_hooks');
  const {root,add,publish,projection}=fixture(t);add({kind:'fact',id:'seed'});publish();
  add({kind:'fact',id:'new'});projection.advance();
  let spawned=0;
  const hook=createHook({init(_id,type){if(type==='PROCESSWRAP')spawned++;}}).enable();
  try {
    const views=await Promise.all(Array.from({length:12},()=>openSlackHistoryPolicyForCatchup({root})));
    assert.ok(views.every(v=>v?.verify()));
    assert.equal(spawned,1);
    add({kind:'policy',id:'excise',policy_kind:'excise',targets:['seed']});
    assert.ok(views.every(v=>!v.verify()));
  } finally {hook.disable();}
});
