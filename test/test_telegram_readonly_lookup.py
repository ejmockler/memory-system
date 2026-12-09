import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import shutil
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / 'mcp/lib/connectors/telegram/telegram_tail.py'

class LookupCLI(unittest.TestCase):
    def call(self, path, *args):
        env = dict(os.environ, TELEGRAM_CAPTURE_STATE=str(path),
                   TELEGRAM_STAGING_FILE=str(path.parent/'must-not-create.jsonl'),
                   TELEGRAM_RECONCILE_ON_STARTUP='1')
        return subprocess.run([sys.executable, '-B', str(CLI), '--resolve-name', '@Example', *args],
            env=env, capture_output=True, text=True)

    def test_readonly_alias_and_ambiguity(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root)/'state.sqlite3'
            with sqlite3.connect(path) as db:
                db.executescript('CREATE TABLE dialogs(id TEXT PRIMARY KEY,state TEXT); CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);')
                db.execute('INSERT INTO dialogs VALUES (?,?)', ('user:1', json.dumps({'aliases':['EXAMPLE']})))
                db.execute('INSERT INTO meta VALUES (?,?)', ('history_controller_v1', json.dumps({'jobs':[{'key':'user:2','aliases':['example']}]})))
            before = path.read_bytes()
            path.chmod(0o400)
            proc=self.call(path)
            self.assertEqual(proc.returncode,0,proc.stderr)
            out=json.loads(proc.stdout)
            self.assertTrue(out['ambiguous'])
            self.assertEqual(len(out['matches']),2)
            self.assertEqual(path.read_bytes(),before)
            self.assertEqual(sorted(p.name for p in path.parent.iterdir()),['state.sqlite3'])

    def test_missing_and_uninitialized(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)/'missing'/'state.sqlite3'
            proc=self.call(path)
            self.assertEqual(proc.returncode,4)
            self.assertEqual(json.loads(proc.stdout)['status'],'store_missing')
            self.assertFalse(path.parent.exists())
            path=Path(root)/'empty.sqlite3'
            sqlite3.connect(path).close()
            proc=self.call(path)
            self.assertEqual(proc.returncode,4)
            self.assertEqual(json.loads(proc.stdout)['status'],'store_uninitialized')

    def test_conflicting_modes_fail_before_store(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)/'missing'/'state.sqlite3'
            for flags in [('--check',),('--coverage',),('--seed-ledger','absent'),
                          ('--initialize-empty',),('--history-drain',),('--reconcile',),
                          ('--history-human-dms',),('--dialog','user:1')]:
                proc=self.call(path,*flags)
                self.assertEqual(proc.returncode,2,flags)
                self.assertFalse(path.parent.exists())

    def test_committed_wal_and_missing_shm_are_readonly(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)/'state.sqlite3'
            db=sqlite3.connect(path)
            try:
                db.execute('PRAGMA journal_mode=WAL')
                db.execute('PRAGMA wal_autocheckpoint=0')
                db.executescript('CREATE TABLE dialogs(id TEXT,state TEXT); CREATE TABLE meta(key TEXT,value TEXT);')
                db.execute('INSERT INTO dialogs VALUES (?,?)',('user:1',json.dumps({'aliases':['Example']})))
                db.commit()
                before={p.name:p.read_bytes() for p in Path(root).iterdir()}
                proc=self.call(path)
                self.assertEqual(proc.returncode,0,proc.stderr)
                self.assertEqual(len(json.loads(proc.stdout)['matches']),1)
                self.assertEqual({p.name:p.read_bytes() for p in Path(root).iterdir()},before)
                copy=Path(root)/'copy';copy.mkdir();target=copy/'state.sqlite3'
                shutil.copyfile(path,target);shutil.copyfile(str(path)+'-wal',str(target)+'-wal')
                before={p.name:p.read_bytes() for p in copy.iterdir()}
                proc=self.call(target)
                self.assertEqual(proc.returncode,4,proc.stderr)
                self.assertEqual(json.loads(proc.stdout)['status'],'store_unavailable')
                self.assertEqual({p.name:p.read_bytes() for p in copy.iterdir()},before)
            finally: db.close()

    def test_malformed_private_metadata_is_sanitized(self):
        for metadata in [{'aliases':[17]}, {'aliases':None}, {'aliases':'Example'}]:
            with tempfile.TemporaryDirectory() as root:
                path=Path(root)/'state.sqlite3'
                with sqlite3.connect(path) as db:
                    db.executescript('CREATE TABLE dialogs(id TEXT,state TEXT); CREATE TABLE meta(key TEXT,value TEXT);')
                    db.execute('INSERT INTO dialogs VALUES (?,?)',('user:1',json.dumps(metadata)))
                proc=self.call(path)
                self.assertEqual(proc.returncode,4)
                self.assertEqual(json.loads(proc.stdout)['status'],'store_unavailable')
                self.assertEqual(proc.stderr,'')
                self.assertNotIn('user:1',proc.stdout)

    def test_default_invocation_creates_no_module_bytecode(self):
        with tempfile.TemporaryDirectory() as root:
            root=Path(root);modules=root/'modules';modules.mkdir()
            for name in ('telegram_tail.py','telegram_history.py'):
                shutil.copyfile(CLI.parent/name,modules/name)
            path=root/'missing.sqlite3'
            env=dict(os.environ,TELEGRAM_CAPTURE_STATE=str(path))
            env.pop('PYTHONDONTWRITEBYTECODE',None)
            env.pop('PYTHONPYCACHEPREFIX',None)
            proc=subprocess.run([sys.executable,str(modules/'telegram_tail.py'),
                                 '--resolve-name','Example'],env=env,capture_output=True,text=True)
            self.assertEqual(proc.returncode,4,proc.stderr)
            self.assertEqual(json.loads(proc.stdout)['status'],'store_missing')
            self.assertEqual(sorted(p.name for p in modules.iterdir()),['telegram_history.py','telegram_tail.py'])
            self.assertFalse(path.exists())

if __name__=='__main__': unittest.main()
