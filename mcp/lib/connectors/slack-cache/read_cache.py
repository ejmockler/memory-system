"""Read current Slack Redux snapshots from a private copy of its IndexedDB.
Only allowlisted message fields leave this process. Never read session tokens.
The pinned CCL reader exposes historical records: collapse by user_key BEFORE
resolving blobs, including tombstones, so obsolete versions cannot resurface.
"""
import contextlib
import json
import re
import os
import stat
import signal
import sys
import tempfile
from pathlib import Path
from types import GeneratorType, MethodType

ID = re.compile(r'^[A-Z][A-Z0-9]+$')
TS = re.compile(r'^\d{10,}\.[0-9]{6}$')


def latest_records(records):
    latest = {}
    for rec in records:
        if rec.user_key not in latest or rec.seq > latest[rec.user_key].seq:
            latest[rec.user_key] = rec
    return list(latest.values())


def get_blob(self, db, store, key, index):
    # Chromium shards by the low eight bits of (blob_number >> 8).
    number = self.get_blob_info(db, store, key, index).blob_number
    return (self._blob_dir / f'{db:x}' / f'{(number >> 8) & 255:02x}' / f'{number:x}').open('rb')


def project_rows(snapshot, *, lazy_files=False, visibility=None):
    team = snapshot.get('selfTeamIds', {}).get('teamId')
    user = snapshot.get('bootData', {}).get('user_id')
    if not isinstance(team, str) or not ID.fullmatch(team) or not isinstance(user, str) or not ID.fullmatch(user):
        raise ValueError('slack_cache_identity_missing')
    if visibility is not None:
        visibility.start(team)
    channels = snapshot.get('channels', {})
    exclusions = getattr(visibility, 'history', None)
    if exclusions is not None:
        exclusions.workspace(team, channels)
    messages = snapshot.get('messages')
    if not isinstance(messages, dict):
        raise ValueError('slack_cache_messages_shape')
    for channel, bucket in messages.items():
        if not ID.fullmatch(channel) or not isinstance(bucket, dict):
            raise ValueError('slack_cache_channel_shape')
        meta = channels.get(channel, {})
        # Unknown channel privacy must never default to public observation.
        kind = ('im' if meta.get('is_im') or channel.startswith('D') else
                'mpim' if meta.get('is_mpim') else
                'public_channel' if meta.get('is_private') is False and meta.get('is_channel') is True else
                'private_channel')
        for ts, msg in bucket.items():
            if exclusions is not None:
                exclusions.message(team, channel, ts, msg)
            if visibility is not None:
                visibility.observe(team, user, channel, meta, ts, msg)
            if not isinstance(msg, dict) or not TS.fullmatch(ts) or msg.get('ts') != ts:
                continue
            if msg.get('type') != 'message' or msg.get('subtype') in ('message_deleted', 'tombstone'):
                continue
            if msg.get('is_deleted') or msg.get('deleted') or msg.get('no_display') or msg.get('is_beyond_free_limit'):
                continue
            safe = {k: msg[k] for k in ('ts', 'user', 'subtype', 'text', 'thread_ts', 'bot_id')
                    if isinstance(msg.get(k), str)}
            edited = msg.get('edited')
            if isinstance(edited, dict) and isinstance(edited.get('ts'), str) and TS.fullmatch(edited['ts']):
                safe['edited'] = {'ts': edited['ts']}
            files = ({'id': f['id']} for f in (msg.get('files') or [])
                     if isinstance(f, dict) and isinstance(f.get('id'), str))
            safe['files'] = files if lazy_files else list(files)
            yield dict(workspaceId=team, channelId=channel, channelKind=kind,
                       selfUserId=user, msg=safe)


def project(snapshot):
    return list(project_rows(snapshot))


_CACHE_STEM = 'https_app.slack.com_0.indexeddb'
_DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_IGNORED = {'LOCK', 'LOG', 'LOG.old'}


def _snapshot_tree(parent, name, destination, manifest, relative, pins=None):
    """Use the same open inode for copying and for recording file identity."""
    fd = os.open(name, _DIRECTORY, dir_fd=parent)
    try:
        info = os.fstat(fd)
        manifest[relative] = (info.st_dev, info.st_ino)
        if pins is not None:
            from quote_visibility import pin
            pin(pins, relative, info)
        if destination is not None:
            destination.mkdir()
        for child in sorted(os.listdir(fd)):
            if child in _IGNORED:
                continue
            entry = os.stat(child, dir_fd=fd, follow_symlinks=False)
            key = relative / child
            target = destination / child if destination is not None else None
            if stat.S_ISDIR(entry.st_mode):
                _snapshot_tree(fd, child, target, manifest, key, pins)
                continue
            if not stat.S_ISREG(entry.st_mode):
                raise ValueError('slack_cache_unexpected_entry')
            def stamp(s):
                return (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
            manifest[key] = stamp(entry)
            if pins is not None:
                pin(pins, key, entry)
            if target is None:
                continue
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            with os.fdopen(os.open(child, flags, dir_fd=fd), 'rb') as src:
                if stamp(os.fstat(src.fileno())) != manifest[key]:
                    raise RuntimeError('slack_cache_changed_during_copy')
                remaining = entry.st_size
                with target.open('xb') as dst:
                    while remaining:
                        chunk = src.read(min(remaining, 256 * 1024))
                        if not chunk:
                            raise RuntimeError('slack_cache_short_read')
                        dst.write(chunk)
                        remaining -= len(chunk)
                if stamp(os.fstat(src.fileno())) != manifest[key]:
                    raise RuntimeError('slack_cache_changed_during_copy')
    finally:
        os.close(fd)


def snapshot_cache(profile, destination, visibility=None):
    def visit(target, pins):
        manifest = {}
        profile_fd = os.open(profile, _DIRECTORY)
        try:
            index_fd = os.open('IndexedDB', _DIRECTORY, dir_fd=profile_fd)
            try:
                if pins is not None:
                    from quote_visibility import pin
                    pin(pins, '@profile', os.fstat(profile_fd), True)
                    pin(pins, '@index', os.fstat(index_fd), True)
                for ext in ('.leveldb', '.blob'):
                    name = _CACHE_STEM + ext
                    _snapshot_tree(index_fd, name, target / name if target else None,
                                   manifest, Path(name), pins)
            finally:
                os.close(index_fd)
        finally:
            os.close(profile_fd)
        return manifest
    first, second = ({}, {}) if visibility is not None else (None, None)
    if visit(destination, first) != visit(None, second):
        raise RuntimeError('slack_cache_changed_during_copy')
    if visibility is not None:
        from quote_visibility import MAX_PINS
        if len(first) <= MAX_PINS and first == second:
            visibility.pins = first


def scan_cache(profile, emit, *, lazy_files=False, visibility=None):
    from ccl_chromium_reader import ccl_chromium_indexeddb as idb
    stem = _CACHE_STEM
    with tempfile.TemporaryDirectory(prefix='memory-slack-') as temp:
        if visibility is None:
            snapshot_cache(profile, Path(temp))
        else:
            snapshot_cache(profile, Path(temp), visibility)
        wrapper = idb.WrappedIndexDB(Path(temp) / (stem + '.leveldb'), Path(temp) / (stem + '.blob'))
        raw = wrapper._raw_db
        raw._fetched_records = latest_records(raw._fetched_records)
        raw.get_blob = MethodType(get_blob, raw)
        count, snapshots, oversized = 0, 0, 0
        try:
            for db in wrapper.database_ids:
                if db.name != 'reduxPersistence':
                    continue
                for record in wrapper[db.dbid_no]['reduxPersistenceStore'].iterate_records():
                    if record.is_live and isinstance(record.value, dict):
                        for row in project_rows(record.value, lazy_files=lazy_files, visibility=visibility):
                            if emit(row) is False:
                                oversized = min(1_000_000, oversized + 1)
                            else:
                                count += 1
                        snapshots += 1
        finally:
            raw.close()
        if not snapshots:
            raise ValueError('slack_cache_no_snapshots')
        result = dict(rows=count, snapshots=snapshots)
        if oversized:
            result['oversized'] = oversized
        return result


# Keep this limit in sync with the Node spool verifier's MAX_ROW (newline excluded).
MAX_ROW_BYTES = 32 * 1024 * 1024
_STRING_CHARS = 16 * 1024


def _json_tokens(value):
    """Compact JSON for the three value types in our allowlisted projection."""
    if isinstance(value, str):
        if len(value) <= _STRING_CHARS:
            yield json.encoder.encode_basestring(value).encode('utf-8')
            return
        yield b'"'
        for start in range(0, len(value), _STRING_CHARS):
            piece = value[start:start + _STRING_CHARS]
            yield json.encoder.encode_basestring(piece)[1:-1].encode('utf-8')
        yield b'"'
    elif isinstance(value, dict):
        yield b'{'
        for position, (key, item) in enumerate(value.items()):
            if position:
                yield b','
            yield from _json_tokens(key)
            yield b':'
            yield from _json_tokens(item)
        yield b'}'
    elif isinstance(value, (list, GeneratorType)):
        yield b'['
        for position, item in enumerate(value):
            if position:
                yield b','
            yield from _json_tokens(item)
        yield b']'
    else:
        raise ValueError('slack_cache_projection_shape')


class ProjectedRowTooLarge(ValueError):
    pass


def write_projected_row(stream, row, *, max_bytes=MAX_ROW_BYTES):
    size = 0
    for token in _json_tokens(row):
        size += len(token)
        # Validate the entire projection even after crossing the budget.
        # A later encoding error must invalidate the whole decoder manifest.
        if size <= max_bytes:
            stream.write(token)
    if size > max_bytes:
        raise ProjectedRowTooLarge('slack_cache_projected_row_too_large')
    stream.write(b'\n')


def append_projected_row(stream, row, *, max_bytes=MAX_ROW_BYTES):
    start = stream.tell()
    try:
        write_projected_row(stream, row, max_bytes=max_bytes)
    except ProjectedRowTooLarge:
        # The descriptor is private. No consumer reads until the final manifest.
        stream.seek(start)
        stream.truncate()
        return False
    return True


def read_cache(profile):
    rows = []
    manifest = scan_cache(profile, rows.append)
    return dict(rows=rows, snapshots=manifest['snapshots'])


if __name__ == '__main__':
    # Unwind TemporaryDirectory and close the reader when the owner cancels.
    def cancel(signum, frame):
        raise SystemExit(1)
    signal.signal(signal.SIGTERM, cancel)
    try:
        with open(os.devnull, 'w') as diagnostics, contextlib.redirect_stdout(diagnostics), contextlib.redirect_stderr(diagnostics):
            if sys.argv[2:] in (['--rows'], ['--rows', '--quote-visibility'], ['--rows','--quote-visibility','--history-exclusions']):
                visibility = None
                if '--quote-visibility' in sys.argv[2:]:
                    from quote_visibility import QuoteVisibility
                    visibility = QuoteVisibility()
                    if '--history-exclusions' in sys.argv[2:]:
                        from history_exclusions import HistoryExclusions
                        visibility.history = HistoryExclusions()
                # The parent unlinks this private spool before passing fd 3.
                with os.fdopen(3, 'wb') as stream:
                    result = scan_cache(sys.argv[1], lambda row: append_projected_row(stream, row),
                                        lazy_files=True, visibility=visibility)
                if visibility is not None:
                    result['visibility'] = visibility.finish()
                    if hasattr(visibility,'history'):
                        evidence = visibility.history.manifest()
                        if len(json.dumps(evidence)) > 240*1024:
                            evidence = {'ambiguous':[],'channels':{},'members':{},'removed':[],'restricted':[],'overflow':True}
                        result['history'] = evidence
            else:
                result = read_cache(sys.argv[1])
        print(json.dumps(result, ensure_ascii=False))
    except Exception:
        print('slack_cache_read_failed', file=sys.stderr)
        sys.exit(1)
