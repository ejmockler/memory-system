import asyncio
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from datetime import datetime, timezone
from types import SimpleNamespace
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'mcp/lib/connectors/telegram'))
from telegram_history import CaptureStore, reconcile, source_id
from telegram_tail import event_to_record

class User:
    def __init__(self, ident, username='handle', first='Given', last='Family'):
        self.id, self.username, self.first_name, self.last_name = ident, username, first, last

class Message:
    def __init__(self, ident, user, edited=False):
        self.id, self.user, self.out = ident, user, False
        self.date = datetime(2020, 1, 1, tzinfo=timezone.utc)
        self.edit_date = datetime(2021, 1, 1, tzinfo=timezone.utc) if edited else None
        self.message = 'synthetic fixture'
    async def get_sender(self): return self.user
    def to_dict(self): return {'id': self.id}

class Client:
    def __init__(self, ids=(1,), size=7):
        self.users = [User(i) for i in ids]
        self.messages = {u.id: [Message(i, u) for i in range(size, 0, -1)] for u in self.users}
        self.calls, self.fail = [], None
    async def iter_dialogs(self, limit):
        for user in self.users[:limit]: yield SimpleNamespace(entity=user)
    async def iter_messages(self, entity, limit, offset_id, min_id):
        self.calls.append((entity.id, limit, offset_id, min_id))
        if self.fail == entity.id: raise RuntimeError('synthetic')
        values = [m for m in self.messages[entity.id] if (not offset_id or m.id < offset_id) and m.id > min_id]
        for msg in values[:limit]: yield msg

class HistoryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = CaptureStore(self.root/'state.sqlite3', self.root/'staging.jsonl')
        with self.store.db: self.store.db.execute("INSERT INTO meta VALUES ('seeded','true')")
        self.store.bind_account(123)
    def tearDown(self): self.store.close(); self.tmp.cleanup()
    def records(self):
        return [json.loads(x) for x in (self.root/'staging.jsonl').read_text().splitlines()]
    async def run_scan(self, client, **kw):
        return await reconcile(client, self.store, event_to_record, 123, page_size=2, **kw)
    async def test_history_resumes_and_deduplicates_across_restart(self):
        c = Client()
        await self.run_scan(c)
        self.assertEqual(len(self.records()), 2)
        self.store.close(); self.store = CaptureStore(self.root/'state.sqlite3', self.root/'staging.jsonl')
        for _ in range(4): await self.run_scan(c)
        self.assertEqual(sorted(r['message_id'] for r in self.records()), list(range(1,8)))
        self.assertTrue(self.store.get('user:1')['history_exhausted'])
        self.assertEqual(self.store.summary()['coverage'], 'partial')
    async def test_new_head_gap_larger_than_page_is_not_skipped(self):
        c=Client(size=1)
        await self.run_scan(c)
        c.messages[1]=[Message(i,c.users[0]) for i in range(8,0,-1)]
        for _ in range(5): await self.run_scan(c)
        self.assertEqual(sorted(r['message_id'] for r in self.records()),list(range(1,9)))
        self.assertEqual(self.store.get('user:1')['highwater'],8)
    async def test_alias_ambiguity_numeric_target_and_old_alias(self):
        c=Client(ids=(1,2))
        with self.assertRaisesRegex(ValueError,'ambiguous'): await self.run_scan(c,target='Given Family')
        self.assertTrue(self.store.resolve('@handle')['ambiguous'])
        await self.run_scan(c,target='user:2')
        self.assertEqual({r['peer_id'] for r in self.records()},{2})
        c.users[1].username='changed'
        await self.run_scan(c,target='user:2')
        self.assertIn('handle',self.store.get('user:2')['aliases'])
    async def test_errors_isolated_and_capped_census_honest(self):
        c=Client(ids=(1,2,3)); c.fail=1
        report=await self.run_scan(c,dialog_limit=2)
        self.assertTrue(report['census']['truncated'])
        self.assertEqual(report['failed_dialogs'],1)
        self.assertEqual({r['peer_id'] for r in self.records()},{2})
        self.assertEqual(len(c.calls),3)
    async def test_fair_dialog_budget(self):
        c=Client(ids=(1,2,3))
        for _ in range(3): await self.run_scan(c,dialogs_per_run=1)
        self.assertEqual({r['peer_id'] for r in self.records()},{1,2,3})
    async def test_current_edited_snapshot_never_invented_original(self):
        c=Client(size=1); c.messages[1][0].edit_date=datetime(2021,1,1,tzinfo=timezone.utc)
        await self.run_scan(c)
        r=self.records()[0]
        self.assertTrue(r['is_edit']); self.assertGreater(r['edit_seq'],0)
        self.assertEqual(r['peer_aliases'],['handle','Given','Given Family'])
        self.assertFalse(r['is_outgoing']); self.assertEqual(r['capture_origin'],'history_snapshot')
    async def test_crash_after_append_before_commit_recovers_without_duplicate(self):
        r=event_to_record(SimpleNamespace(chat=User(1),sender=User(1),message=Message(1,User(1)),out=False),123)
        payload=(json.dumps(r,ensure_ascii=False,default=str)+'\n').encode()
        path=self.root/'staging.jsonl'; path.write_bytes(payload)
        st=path.stat()
        with self.store.db: self.store.db.execute('INSERT INTO pending VALUES (?,?,?,?,?)',(source_id(r),st.st_dev,st.st_ino,0,payload))
        sync = os.fsync
        calls = []
        def observe_sync(fd):
            self.assertIsNone(self.store.db.execute('SELECT 1 FROM seen WHERE id=?',(source_id(r),)).fetchone())
            synced = os.fstat(fd)
            calls.append((synced.st_dev, synced.st_ino))
            return sync(fd)
        with patch('telegram_history.os.fsync', observe_sync):
            self.assertFalse(self.store.append(r))
        # Staging, private proof, and proof parent all precede the seen ACK.
        self.assertEqual(len(calls),3)
        self.assertEqual(calls[0], (st.st_dev, st.st_ino))
        self.assertNotEqual(calls[1], calls[0])
        self.assertNotEqual(calls[2], calls[0])
        self.assertEqual(path.read_bytes(),payload)
    async def test_partial_append_recovery_and_rotation_fail_closed(self):
        r=event_to_record(SimpleNamespace(chat=User(1),sender=User(1),message=Message(1,User(1)),out=False),123)
        payload=(json.dumps(r,ensure_ascii=False,default=str)+'\n').encode()
        path=self.root/'staging.jsonl'; path.write_bytes(payload[:20]); st=path.stat()
        with self.store.db: self.store.db.execute('INSERT INTO pending VALUES (?,?,?,?,?)',(source_id(r),st.st_dev,st.st_ino,0,payload))
        self.assertFalse(self.store.append(r)); self.assertEqual(path.read_bytes(),payload)
        with self.store.db:
            self.store.db.execute('DELETE FROM seen')
            self.store.db.execute('INSERT INTO pending VALUES (?,?,?,?,?)',(source_id(r),st.st_dev,st.st_ino,0,payload))
        path.rename(self.root/'old');path.write_bytes(b'')
        with self.assertRaisesRegex(RuntimeError,'identity'): self.store.append(r)
    async def test_existing_ledger_seed_and_account_mismatch(self):
        r=event_to_record(SimpleNamespace(chat=User(1),sender=User(1),message=Message(1,User(1)),out=False),123)
        ledger=self.root/'ledger.jsonl';ledger.write_text(json.dumps({'source_msg_id':source_id(r)})+'\n')
        self.assertEqual(self.store.seed(ledger),1);self.assertFalse(self.store.append(r))
        with self.assertRaisesRegex(RuntimeError,'another account'): self.store.bind_account(456)
    async def test_timeout_is_finite_and_progress_retained(self):
        class Slow(Client):
            async def iter_messages(self,*args,**kwargs):
                async for msg in super().iter_messages(*args,**kwargs):
                    yield msg
                    await asyncio.sleep(1)
        with self.assertRaises(asyncio.TimeoutError): await self.run_scan(Slow(),timeout=.03)
        self.assertEqual(self.store.get('user:1')['head_offset'],7)
        self.assertEqual(len(self.records()),1)
    async def test_cli_coverage_is_offline_and_unseeded_scan_refuses_before_connection(self):
        entry = Path(__file__).resolve().parents[1]/'mcp/lib/connectors/telegram/telegram_tail.py'
        env = dict(os.environ, TELEGRAM_CAPTURE_STATE=str(self.root/'cli'/'state.sqlite3'), TELEGRAM_STAGING_FILE=str(self.root/'cli-staging'))
        env.pop('TELEGRAM_RECONCILE_ON_STARTUP',None)
        result = subprocess.run([sys.executable,str(entry),'--coverage'],env=env,text=True,capture_output=True)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(json.loads(result.stdout)['coverage'],'partial')
        result = subprocess.run([sys.executable,str(entry),'--reconcile'],env=env,text=True,capture_output=True)
        self.assertNotEqual(result.returncode,0)
        self.assertIn('bootstrap required before history connection',result.stderr)
    async def test_requires_explicit_dedup_bootstrap(self):
        with self.store.db: self.store.db.execute("DELETE FROM meta WHERE key='seeded'")
        with self.assertRaisesRegex(RuntimeError,'bootstrap'): await self.run_scan(Client())


class QuietRestartTests(unittest.TestCase):

    def test_idle_startup_does_not_open_stage_when_no_debt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);stage=root/'never-created';store=CaptureStore(root/'state',stage)
            try:
                with patch('telegram_history.os.open',side_effect=AssertionError('opened stage without intent')):
                    store.recover_pending()
                self.assertFalse(stage.exists())
                self.assertFalse(Path(str(stage)+'.append-proof.json').exists())
            finally:store.close()

    def test_startup_missing_replaced_or_symlink_stage_preserves_debt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);stage=root/'stage';stage.write_bytes(b'first')
            store=CaptureStore(root/'state',stage);st=stage.stat()
            try:
                with store.db:store.db.execute('INSERT INTO pending VALUES (?,?,?,?,?)',('fixture',st.st_dev,st.st_ino,5,b'rest'))
                stage.rename(root/'retired')
                with self.assertRaises(FileNotFoundError):store.recover_pending()
                self.assertFalse(stage.exists())
                stage.write_bytes(b'foreign')
                with self.assertRaisesRegex(RuntimeError,'identity'):store.recover_pending()
                self.assertEqual(stage.read_bytes(),b'foreign')
                stage.unlink();stage.symlink_to(root/'retired')
                with self.assertRaises(OSError):store.recover_pending()
                self.assertEqual((root/'retired').read_bytes(),b'first')
                self.assertEqual(store.db.execute('SELECT count(*) FROM pending').fetchone()[0],1)
                self.assertEqual(store.db.execute('SELECT count(*) FROM seen').fetchone()[0],0)
                self.assertFalse(Path(str(stage)+'.append-proof.json').exists())
            finally:store.close()

    def test_startup_proof_and_stage_sync_failures_leave_intent_for_replay(self):
        for fail_at in (1,2,3):
            with self.subTest(fail_at=fail_at), tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp);stage=root/'stage';stage.write_bytes(b'x');st=stage.stat()
                store=CaptureStore(root/'state',stage);sync=os.fsync;calls=[]
                def cut(fd):
                    calls.append(fd)
                    if len(calls)==fail_at:raise OSError('injected fsync failure')
                    return sync(fd)
                try:
                    with store.db:store.db.execute('INSERT INTO pending VALUES (?,?,?,?,?)',('fixture',st.st_dev,st.st_ino,0,b'xyz'))
                    with patch('telegram_history.os.fsync',cut), self.assertRaises(OSError):
                        store.recover_pending()
                    self.assertEqual(store.db.execute('SELECT count(*) FROM pending').fetchone()[0],1)
                    self.assertEqual(store.db.execute('SELECT count(*) FROM seen').fetchone()[0],0)
                    store.recover_pending()
                    self.assertEqual(stage.read_bytes(),b'xyz')
                    self.assertEqual(store.db.execute('SELECT count(*) FROM seen').fetchone()[0],1)
                finally:store.close()

    def test_quiet_authenticated_restart_recovers_partial_channel_row(self):
        import telegram_tail
        class QuietClient:
            def __init__(self,*args,**kwargs):
                self.loop=asyncio.new_event_loop()
            def on(self,event): return lambda fn:fn
            def __enter__(self): return self
            def __exit__(self,*args): self.loop.close()
            async def get_me(self): return SimpleNamespace(id=123)
            def run_until_disconnected(self): pass
        transport = SimpleNamespace(TelegramClient=QuietClient,events=SimpleNamespace(
            NewMessage=lambda **kw:None,MessageEdited=lambda **kw:None))
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);stage=root/'stage';state=root/'state'
            # Crash between the first partial write and the durable seen acknowledgement.
            record={'peer_type':'channel','peer_id':-900,'message_id':1,'text':'fixture'}
            payload=(json.dumps(record)+'\n').encode();stage.write_bytes(payload[:10])
            store=CaptureStore(state,stage);store.bind_account(123);st=stage.stat()
            with store.db:store.db.execute('INSERT INTO pending VALUES (?,?,?,?,?)',(source_id(record),st.st_dev,st.st_ino,0,payload))
            store.close()
            env={'HOME':tmp,'TELEGRAM_STAGING_FILE':str(stage),'TELEGRAM_CAPTURE_STATE':str(state),'TELEGRAM_SESSION_STRING':'synthetic'}
            with patch.dict(os.environ,env,clear=True),patch.dict(sys.modules,{'telethon':transport,'telethon.sessions':SimpleNamespace(StringSession=lambda s:None)}),patch.object(sys,'argv',['telegram_tail.py']):
                self.assertEqual(telegram_tail.main(),0)
                self.assertEqual(telegram_tail.main(),0)
            self.assertEqual(stage.read_bytes(),payload)
            store=CaptureStore(state,stage)
            try:
                self.assertEqual(store.db.execute('SELECT count(*) FROM pending').fetchone()[0],0)
                self.assertEqual(store.db.execute('SELECT count(*) FROM seen').fetchone()[0],1)
            finally:store.close()

if __name__=='__main__': unittest.main()
