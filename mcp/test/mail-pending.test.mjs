import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
const root=mkdtempSync(join(tmpdir(),'mail-pending-'));
for(const [k,v] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'})){process.env[k]=join(root,v);mkdirSync(process.env[k],{recursive:true});}
process.on('exit',()=>rmSync(root,{recursive:true,force:true}));
const {MailConnector}=await import('../lib/connectors/mail.js');
let seq=0;
function fixture(delayInitialBody=false){
 const dir=join(root,String(seq++));mkdirSync(dir);const dbpath=join(dir,'Envelope Index');const db=new DatabaseSync(dbpath);
 db.exec(readFileSync(new URL('./fixtures/mail-fixture-sql.sql',import.meta.url),'utf8'));db.exec('DELETE FROM messages WHERE ROWID > 2');db.close();
 const bodies=join(dir,'bodies');mkdirSync(bodies);let clock=Date.parse('2026-01-01T00:00:00Z');
 const opts={envelopeIndexPath:dbpath,mailRoot:bodies,identityMapPath:join(dir,'identity.json'),sourceLedgerPath:join(dir,'ledger'),cursorPath:join(dir,'cursor'),delayInitialBody,now:()=>new Date(clock).toISOString()};
 return {opts,bodies,advance:n=>clock+=n,rows:()=>existsSync(opts.sourceLedgerPath)?readFileSync(opts.sourceLedgerPath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[],make:()=>new MailConnector(opts)};
}
function body(f,id){const raw='From: alice@example.com\nTo: bob@example.com\nSubject: Synthetic\n\nSynthetic body';writeFileSync(join(f.bodies,id+'.emlx'),Buffer.byteLength(raw)+'\n'+raw);}
test('manual missing bodies export metadata immediately and remain immutable',async()=>{const f=fixture();const c=f.make();assert.equal((await c.pollOnce()).appended,2);assert.ok(f.rows().every(r=>r.raw_content.body_resolved===false));body(f,'msg-1');assert.equal((await c.pollOnce()).appended,0);assert.equal(f.rows().length,2);});
for(const after of [false,true])test(`append exception ${after?'after':'before'} durable write retains input prefix`,async()=>{const f=fixture();const c=f.make();const append=c.appendLedgerRow.bind(c);let calls=0;c.appendLedgerRow=async row=>{calls++;if(calls===1){if(after)await append(row);throw Error('injected');}return append(row);};assert.equal((await c.pollOnce()).errors,1);assert.equal(calls,1);assert.equal((await c.readCursor())?.last_message_rowid??null,null);await f.make().pollOnce();assert.deepEqual(f.rows().map(r=>r.source_msg_id),['msg-1','msg-2']);});
test('pending persists before ack, later body-ready row proceeds, restart delivers same ID',async()=>{const f=fixture(true);body(f,'msg-2');const c=f.make();await c.pollOnce();let state=await c.readCursor();assert.equal(state.last_message_rowid,2);assert.equal(Object.keys(state.pending_mail_bodies).length,1);assert.deepEqual(f.rows().map(r=>r.source_msg_id),['msg-2']);body(f,'msg-1');f.advance(60_000);await f.make().pollOnce();assert.deepEqual(f.rows().map(r=>r.source_msg_id),['msg-2','msg-1']);assert.ok(f.rows().every(r=>r.raw_content.body_resolved));assert.equal((await c.readCursor()).pending_mail_bodies['msg-1'],undefined);});
test('same resolver cached miss invalidated on due retry',async()=>{const f=fixture(true),c=f.make();await c.pollOnce();body(f,'msg-1');f.advance(60_000);await c.pollOnce();assert.equal(f.rows().length,1);assert.equal(f.rows()[0].raw_content.body_resolved,true);});
test('72h expiry preserves metadata; append failure retains obligation; retry once only',async()=>{const f=fixture(true);await f.make().pollOnce();f.advance(72*60*60_000);const c=f.make();c.appendLedgerRow=async()=>{throw Error('injected');};assert.equal((await c.pollOnce()).errors,2);assert.equal(Object.keys((await c.readCursor()).pending_mail_bodies).length,2);f.advance(60_000);await f.make().pollOnce();assert.equal(f.rows().length,2);assert.ok(f.rows().every(r=>r.raw_content.body_resolved===false));body(f,'msg-1');f.advance(60_000);await f.make().pollOnce();assert.equal(f.rows().length,2);});
test('pending persistence failure never acknowledges input',async()=>{const f=fixture(true),c=f.make();c.writeCursor=async()=>{throw Error('injected persistence');};assert.equal((await c.pollOnce()).errors,1);assert.equal(await c.readCursor(),null);assert.equal(f.rows().length,0);});

test('delayed mode does not consume truncated framed bytes; same instance resolves replacement',async()=>{const f=fixture(true);writeFileSync(join(f.bodies,'msg-1.emlx'),'9000\nFrom: alice@example.com\n\npartial');const c=f.make();await c.pollOnce();assert.equal(f.rows().length,0);body(f,'msg-1');f.advance(60_000);await c.pollOnce();assert.equal(f.rows().length,1);assert.equal(f.rows()[0].raw_content.body_resolved,true);});

test('pending input ack is not ingestion success; later pending-only append stamps actual success',async()=>{const f=fixture(true),c=f.make();await c.pollOnce();assert.equal((await c.readCursor()).last_appended_ts,null);const advanced=(await c.readCursor()).last_cursor_advance_ts;body(f,'msg-1');f.advance(60_000);await c.pollOnce();assert.equal((await c.readCursor()).last_appended_ts,'2026-01-01T00:01:00.000Z');assert.equal((await c.readCursor()).last_cursor_advance_ts,advanced);});

test('body work refreshes changed directories and preserves full-body and duplicate precedence', async () => {
  const { createMailBodyResolver } = await import('../lib/connectors/mail-body-resolver.js');
  const { readdir, rename, rm } = await import('node:fs/promises');
  const fixtureRoot = mkdtempSync(join(root, 'directory-membership-'));
  const shallow = join(fixtureRoot, 'shallow');
  const deep = join(fixtureRoot, 'nested', 'deep');
  mkdirSync(shallow);
  mkdirSync(deep, { recursive:true });
  const partial = join(shallow, '7.partial.emlx');
  const shallowFull = join(shallow, '7.emlx');
  const deepFull = join(deep, '7.emlx');
  writeFileSync(partial, 'partial');
  const reads = [];
  const resolver = createMailBodyResolver(fixtureRoot, {
    readDirectory(anchor, options, path) { reads.push(path); return readdir(anchor, options); },
  });
  const id = 'rowid:7';
  const resolve = async () => { await resolver.prepare([id]); return resolver(id); };
  assert.equal(await resolve(), partial);
  assert.equal(reads.length, 4);
  reads.length = 0;
  assert.equal(await resolve(), partial);
  assert.deepEqual(reads, []);
  writeFileSync(shallowFull, 'full');
  writeFileSync(deepFull, 'deeper');
  assert.equal(await resolve(), deepFull);
  assert.deepEqual(reads.sort(), [shallow, deep].sort());
  await rename(deepFull, join(deep, '8.emlx'));
  assert.equal(await resolve(), shallowFull);
  await rm(shallowFull);
  assert.equal(await resolve(), partial);
});

test('body discovery and reads stay anchored when a Mail directory or file is replaced', async () => {
  const { createMailBodyResolver } = await import('../lib/connectors/mail-body-resolver.js');
  const { readdir, rename, rm, symlink } = await import('node:fs/promises');
  const tree = mkdtempSync(join(root, 'pinned-mail-'));
  const outside = mkdtempSync(join(root, 'outside-mail-'));
  const dir = join(tree, 'messages');
  const saved = join(root, 'saved-messages');
  const name = '37.emlx';
  mkdirSync(dir);
  writeFileSync(join(dir, name), 'inside');
  writeFileSync(join(outside, name), 'outside');
  writeFileSync(join(outside, 'outside-only.emlx'), 'outside');
  let swap = true;
  const resolver = createMailBodyResolver(tree, {
    async readDirectory(anchor, options, path) {
      if (swap && path === dir) {
        swap = false;
        await rename(dir, saved);
        await symlink(outside, dir);
        const names = await readdir(anchor, options);
        assert.deepEqual(names.map(x => x.name), [name]);
        return names;
      }
      return readdir(anchor, options);
    },
  });
  const id = 'rowid:37';
  await resolver.prepare([id]);
  assert.equal(resolver(id), null);
  await rm(dir);
  await rename(saved, dir);
  await resolver.prepare([id]);
  const path = resolver(id);
  assert.equal(resolver.read(path).toString(), 'inside');
  await rename(dir, saved);
  await symlink(outside, dir);
  assert.throws(() => resolver.read(path));
  await rm(dir);
  await rename(saved, dir);
  await rm(path);
  await symlink(join(outside, name), path);
  assert.throws(() => resolver.read(path));
});
