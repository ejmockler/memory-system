"""Finite explicit account-history reconciliation. No background timer or account writes.

Coverage describes accessible API snapshots staged locally, never downstream retention,
all historical edits, deleted messages, inaccessible chats, or exhaustive account history.
"""
import asyncio
import fcntl
import hashlib
import json
import os
import sqlite3
import time
import secrets
import stat
from pathlib import Path
from types import SimpleNamespace


def staging_revision(st):
    return {"identity": f"{st.st_dev}:{st.st_ino}",
            "revision": f"{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}"}


def append_generation(staging, before):
    """Only our exact previous committed state permits retaining a generation."""
    path = str(staging) + '.append-proof.json'
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077 or st.st_size > 4096:
                raise ValueError('unsafe append proof')
            proof = json.loads(os.read(fd, 4097))
        finally:
            os.close(fd)
        generation = proof.get('generation')
        if (proof.get('schema') == 1 and isinstance(generation, str) and len(generation) == 64
                and all(c in '0123456789abcdef' for c in generation)
                and all(proof.get(k) == v for k, v in staging_revision(before).items())):
            return generation
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    return secrets.token_hex(32)


def publish_append_proof(staging, stream, generation):
    """Private metadata only; publication follows staging durability, before ACK."""
    path = str(staging) + '.append-proof.json'
    temp = path + '.' + secrets.token_hex(16) + '.tmp'
    data = (json.dumps({'schema': 1, 'generation': generation,
                       **staging_revision(os.fstat(stream.fileno()))}) + '\n').encode()
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, path)
        directory = os.open(Path(path).parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        try:
            os.unlink(temp)
        except FileNotFoundError:
            pass


def aliases(entity):
    values = [getattr(entity, 'username', None), getattr(entity, 'title', None), getattr(entity, 'first_name', None),
              ' '.join(filter(None, [getattr(entity, 'first_name', None), getattr(entity, 'last_name', None)]))]
    return list(dict.fromkeys(v for v in values if isinstance(v, str) and v.strip()))


def source_id(record):
    value = f"tg:{record['peer_id']}:{record['message_id']}:{record.get('edit_seq', 0)}"
    return 'tg_' + hashlib.sha256(value.encode()).hexdigest()[:32]


class CaptureStore:
    """Serializes cooperating writers; recoverable append intent closes append/DB crash gap.

    The staging stream must be append-only while an intent exists. Unexpected replacement
    or nonmatching bytes fail closed, never truncate or guess. SQLite contains private
    metadata/pending payload and must live in a private directory on local disk.
    """
    def __init__(self, path, staging):
        self.path, self.staging = Path(path), Path(staging)
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.path.parent.stat().st_mode & 0o077:
            raise PermissionError('capture state directory must be private')
        self.lock = open(str(self.path) + '.lock', 'a+b')
        os.chmod(self.lock.name, 0o600)
        self.db = sqlite3.connect(self.path)
        os.chmod(self.path, 0o600)
        self.db.executescript('''
          CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY, dev INTEGER, ino INTEGER, offset INTEGER, payload BLOB);
          CREATE TABLE IF NOT EXISTS dialogs(id TEXT PRIMARY KEY, state TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        ''')
        self.db.commit()

    def close(self):
        self.db.close()
        self.lock.close()

    def _recover(self, stream, *, verify_stage=None):
        for key, dev, ino, offset, payload in self.db.execute('SELECT * FROM pending').fetchall():
            st = os.fstat(stream.fileno())
            if (st.st_dev, st.st_ino) != (dev, ino) or st.st_size < offset:
                raise RuntimeError('pending staging identity changed; operator repair required')
            generation = append_generation(self.staging, st)
            stream.seek(offset)
            actual = stream.read(len(payload))
            if actual != payload[:len(actual)] or (len(actual) < len(payload) and st.st_size != offset + len(actual)):
                raise RuntimeError('pending staging bytes changed; operator repair required')
            if len(actual) < len(payload):
                stream.seek(0, 2)
                stream.write(payload[len(actual):])
                stream.flush()
            # Matching bytes may still only be in the OS cache after a crash.
            stream.flush()
            os.fsync(stream.fileno())
            publish_append_proof(self.staging, stream, generation)
            if verify_stage is not None:
                verify_stage()
            with self.db:
                self.db.execute('INSERT OR IGNORE INTO seen VALUES (?)', (key,))
                self.db.execute('DELETE FROM pending WHERE id=?', (key,))

    def recover_pending(self):
        """Replay a prior owner's intent without creating or scanning a quiet staging file."""
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        try:
            if not self.db.execute('SELECT 1 FROM pending LIMIT 1').fetchone():
                return
            fd = os.open(self.staging, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'r+b') as stream:
                opened = os.fstat(fd)
                def verify_stage():
                    named = os.lstat(self.staging)
                    if not stat.S_ISREG(named.st_mode) or not os.path.samestat(opened, named):
                        raise RuntimeError('pending staging identity changed; operator repair required')
                verify_stage()
                self._recover(stream, verify_stage=verify_stage)
        finally:
            fcntl.flock(self.lock, fcntl.LOCK_UN)

    def append(self, record):
        key = source_id(record)
        payload = (json.dumps(record, ensure_ascii=False, default=str) + '\n').encode()
        self.staging.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        try:
            fd = os.open(self.staging, os.O_RDWR | os.O_CREAT, 0o600)
            with os.fdopen(fd, 'r+b') as stream:
                self._recover(stream)
                if self.db.execute('SELECT 1 FROM seen WHERE id=?', (key,)).fetchone():
                    return False
                st = os.fstat(stream.fileno())
                with self.db:
                    self.db.execute('INSERT INTO pending VALUES (?,?,?,?,?)', (key, st.st_dev, st.st_ino, st.st_size, payload))
                self._recover(stream)
                return True
        finally:
            fcntl.flock(self.lock, fcntl.LOCK_UN)

    def seed(self, ledger, staging=False):
        """Explicit streaming bootstrap from existing canonical source IDs, no content output.

        Caller stops capture/drain for a stable input. Repeating is idempotent. Not an
        implicit periodic ledger scan. One exceptional JSONL row determines peak memory.
        """
        count = 0
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        try:
            with open(ledger, encoding='utf8') as rows, self.db:
                for line in rows:
                    row = json.loads(line)
                    key = source_id(row) if staging else row.get('source_msg_id')
                    if not isinstance(key, str) or not key.startswith('tg_'):
                        raise ValueError('non Telegram source ledger identity')
                    self.db.execute('INSERT OR IGNORE INTO seen VALUES (?)', (key,))
                    count += 1
            return count
        finally:
            fcntl.flock(self.lock, fcntl.LOCK_UN)

    def bind_account(self, account_id):
        previous = self.db.execute("SELECT value FROM meta WHERE key='account'").fetchone()
        if previous and previous[0] != str(account_id):
            raise RuntimeError('capture state belongs to another account')
        with self.db:
            self.db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', ('account', str(account_id)))

    def get(self, key):
        row = self.db.execute('SELECT state FROM dialogs WHERE id=?', (key,)).fetchone()
        return json.loads(row[0]) if row else {'aliases': [], 'history_offset': 0, 'history_exhausted': False, 'highwater': 0}

    def put(self, key, state):
        with self.db:
            self.db.execute('INSERT OR REPLACE INTO dialogs VALUES (?,?)', (key, json.dumps(state)))

    def history_generation(self):
        row = self.db.execute("SELECT value FROM meta WHERE key='history_controller_v1'").fetchone()
        return json.loads(row[0]) if row else None

    @classmethod
    def resolve_readonly(cls, path, name):
        """Query existing local metadata without initialization, locks, or recovery.

        A normal read transaction includes committed WAL state; immutable mode is
        intentionally not used because capture may be running concurrently.
        """
        path = Path(path).expanduser().absolute()
        if not path.exists():
            return {'status': 'store_missing', 'account_requests': 0}
        try:
            db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
            try:
                db.execute('PRAGMA query_only=ON')
                db.execute('BEGIN')
                tables = {row[0] for row in db.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'")}
                if not {'dialogs', 'meta'} <= tables:
                    return {'status': 'store_uninitialized', 'account_requests': 0}
                reader = object.__new__(cls)
                reader.db = db
                return reader.resolve(name, strict=True)
            finally:
                db.close()
        except (sqlite3.Error, ValueError, KeyError, TypeError, AttributeError):
            # Do not leak database paths, aliases, or corrupted private metadata.
            return {'status': 'store_unavailable', 'account_requests': 0}

    def resolve(self, name, strict=False):
        token = name.strip().lstrip('@').casefold()
        def aliases(value):
            if strict and (not isinstance(value, list) or not all(isinstance(v, str) for v in value)):
                raise ValueError('Invalid local metadata')
            return value
        names = {key: aliases(json.loads(raw)['aliases']) for key, raw in self.db.execute('SELECT * FROM dialogs')}
        generation = self.history_generation()
        if strict and generation is not None and not isinstance(generation, dict):
            raise ValueError('Invalid local metadata')
        for job in (generation or {}).get('jobs', []):
            if strict:
                aliases(job['aliases'])
            names[job['key']] = list(dict.fromkeys(names.get(job['key'], []) + job['aliases']))
        matches = [{'dialog': key, 'aliases': values} for key, values in sorted(names.items())
                   if any(alias.lstrip('@').casefold() == token for alias in values)]
        return {'matches': matches, 'ambiguous': len(matches) > 1, 'scope': 'locally inventoried dialogs only; no name match is not account absence'}

    def coverage(self, target=None):
        out = self.summary()
        generation = self.history_generation()
        jobs = {job['key']: job for job in generation['jobs']} if generation else {}
        if generation:
            out['history_generation'] = {
                'created_at': generation['created_at'], 'state': generation['outcome'],
                'page_requests_admitted': generation['pages'], 'admitted_dialogs': len(jobs),
                'settled': sum(job['done'] for job in jobs.values()),
                'excluded': sum(bool(job.get('excluded')) for job in jobs.values()),
                'currently_failed': sum(bool(job['error']) for job in jobs.values()),
                'human_dms_only': generation.get('human_dms_only', False),
            }
        census = self.db.execute("SELECT value FROM meta WHERE key='connection_history_census_v1'").fetchone()
        if census:
            debt = json.loads(census[0])
            anchor = (generation.get('connection') or generation['created_at']) if generation else None
            if debt['anchor'] == anchor:
                out['connection_recovery'] = {k:debt.get(k) for k in ('attempts','due','error','outcome')}
        if target:
            keys = {m['dialog'] for m in self.resolve(target)['matches']}
            if target in jobs or self.db.execute('SELECT 1 FROM dialogs WHERE id=?', (target,)).fetchone():
                keys.add(target)
            out['matching_dialogs'] = []
            for key in sorted(keys):
                dialog = {'dialog': key, **self.get(key)}
                if key in jobs:
                    job = jobs[key]
                    dialog['aliases'] = list(dict.fromkeys(dialog['aliases'] + job['aliases']))
                    dialog['generation'] = {field: job.get(field) for field in
                                            ('done', 'upper', 'offset', 'floor', 'error', 'excluded')}
                out['matching_dialogs'].append(dialog)
            out['ambiguous'] = len(keys) > 1
            out['absence_means'] = 'not in local bounded census, not account absence'
        return out

    def summary(self):
        states = [json.loads(row[0]) for row in self.db.execute('SELECT state FROM dialogs')]
        census = self.db.execute("SELECT value FROM meta WHERE key='census'").fetchone()
        last_run = self.db.execute("SELECT value FROM meta WHERE key='last_run'").fetchone()
        return {'last_run': json.loads(last_run[0]) if last_run else None, 'dialogs': len(states), 'accessible_history_exhausted': sum(bool(s.get('history_exhausted')) for s in states),
                'failed_dialogs': sum(bool(s.get('error')) for s in states),
                'census': json.loads(census[0]) if census else None,
                'coverage': 'partial', 'limitations': ['bounded explicit runs', 'accessible snapshots only', 'old edits and deletions not exhaustively reconciled', 'staged does not mean policy retained, indexed or searchable']}


async def reconcile(client, store, converter, self_id, *, dialog_limit=1000, dialogs_per_run=25, page_size=100, timeout=120, target=None):
    """One finite run, two at-most-page_size history requests per selected dialog.

    A complete capped census rotates fairly by last visit; a truncated census is never
    called complete. Each dialog has independent descending history and head-gap cursors.
    """
    if not (1 <= dialog_limit <= 10000 and 1 <= dialogs_per_run <= 1000 and 1 <= page_size <= 100 and 0 < timeout <= 3600):
        raise ValueError('invalid finite reconciliation budget')
    if not store.db.execute("SELECT 1 FROM meta WHERE key='seeded'").fetchone():
        raise RuntimeError('explicit ledger/staging dedup bootstrap required before history')
    runlock = open(str(store.path) + '.reconcile.lock', 'a+b')
    os.chmod(runlock.name, 0o600)
    try:
        fcntl.flock(runlock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        runlock.close()
        raise RuntimeError('reconciliation already active')

    async def work():
        dialogs = []
        async for dialog in client.iter_dialogs(limit=dialog_limit + 1):
            dialogs.append(dialog)
        truncated = len(dialogs) > dialog_limit
        dialogs = dialogs[:dialog_limit]
        selected = []
        for dialog in dialogs:
            entity = dialog.entity
            probe = SimpleNamespace(chat=entity, sender=None)
            from telegram_tail import classify_peer
            kind, pid, _ = classify_peer(probe)
            key = f'{kind}:{pid}'
            state = store.get(key)
            state['aliases'] = list(dict.fromkeys(state['aliases'] + aliases(entity)))
            store.put(key, state)
            selected.append((state.get('visited', 0), key, entity))
        with store.db:
            store.db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', ('census', json.dumps({'at': time.time(), 'examined': len(dialogs), 'truncated': truncated})))
        if target:
            matches = {m['dialog'] for m in store.resolve(target)['matches']}
            selected = [item for item in selected if item[1] == target or item[1] in matches]
            if len(selected) != 1:
                raise ValueError('target absent or ambiguous in bounded current census; use numeric type:id')
        for _, key, entity in sorted(selected, key=lambda x: (x[0], x[1]))[:dialogs_per_run]:
            state = store.get(key)
            state['visited'] = time.time()
            state['error'] = None
            store.put(key, state)
            try:
                for mode in ('head', 'history'):
                    if mode == 'history' and state['history_exhausted']:
                        continue
                    if mode == 'head' and 'head_floor' not in state:
                        state.update(head_floor=state['highwater'], head_offset=0, head_top=state['highwater'])
                    offset = state[mode + '_offset']
                    floor = state['head_floor'] if mode == 'head' else 0
                    count = 0
                    async for msg in client.iter_messages(entity, limit=page_size, offset_id=offset, min_id=floor):
                        count += 1
                        sender = await msg.get_sender()
                        event = SimpleNamespace(message=msg, chat=entity, sender=sender, out=bool(msg.out))
                        record = converter(event, self_id, is_edit=bool(getattr(msg, 'edit_date', None)))
                        if record is None:
                            raise ValueError('history message lacks record')
                        record['capture_origin'] = 'history_snapshot'
                        record['peer_aliases'] = state['aliases']
                        store.append(record)
                        state[mode + '_offset'] = msg.id
                        if mode == 'head':
                            state['head_top'] = max(state['head_top'], msg.id)
                        store.put(key, state)
                    if count < page_size:
                        if mode == 'history':
                            state['history_exhausted'] = True
                        else:
                            state['highwater'] = state.pop('head_top')
                            state.pop('head_floor')
                            state['head_offset'] = 0
                    state['last_page_at'] = time.time()
                    store.put(key, state)
            except Exception as exc:
                state['error'] = type(exc).__name__
                store.put(key, state)
        return store.summary()
    try:
        await asyncio.wait_for(work(), timeout)
        outcome = 'bounded_run_complete'
    except BaseException as exc:
        with store.db:
            store.db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', ('last_run', json.dumps({'at': time.time(), 'outcome': type(exc).__name__})))
        raise
    else:
        with store.db:
            store.db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', ('last_run', json.dumps({'at': time.time(), 'outcome': outcome})))
        return store.summary()
    finally:
        runlock.close()
