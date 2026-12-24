"""Read display names from the Slack desktop cache: workspace, members, channels.
Names only. Never emails, phones, tokens or message text. Prints one JSON line:
{"teams": {<team>: {"self": <user>, "name": str|null,
                    "users": {<user>: name}, "channels": {<chan>: {"name", "kind", "user"}}}}}
"""
import contextlib
import json
import os
import sys
import tempfile
import unicodedata
from pathlib import Path
from types import MethodType

from read_cache import ID, _CACHE_STEM, get_blob, latest_records, snapshot_cache

MAX_NAME = 80
MAX_ENTRIES = 20000


def clean(value):
    if not isinstance(value, str):
        return None
    text = ''.join(ch for ch in value if unicodedata.category(ch)[0] != 'C').strip()
    return text[:MAX_NAME] if text else None


def member_name(member):
    if not isinstance(member, dict):
        return None
    profile = member.get('profile') if isinstance(member.get('profile'), dict) else {}
    for candidate in (profile.get('display_name'), member.get('real_name'), profile.get('real_name'), member.get('name')):
        name = clean(candidate)
        if name:
            return name
    return None


def channel_kind(channel, meta):
    return ('im' if meta.get('is_im') or channel.startswith('D') else
            'mpim' if meta.get('is_mpim') else
            'public_channel' if meta.get('is_private') is False and meta.get('is_channel') is True else
            'private_channel')


def project_directory(snapshot):
    team = snapshot.get('selfTeamIds', {}).get('teamId')
    user = snapshot.get('bootData', {}).get('user_id')
    if not isinstance(team, str) or not ID.fullmatch(team) or not isinstance(user, str) or not ID.fullmatch(user):
        return None
    teams = snapshot.get('teams') if isinstance(snapshot.get('teams'), dict) else {}
    own = teams.get(team) if isinstance(teams.get(team), dict) else {}
    users, channels = {}, {}
    members = snapshot.get('members') if isinstance(snapshot.get('members'), dict) else {}
    for key, member in members.items():
        if len(users) >= MAX_ENTRIES:
            break
        name = member_name(member)
        if isinstance(key, str) and ID.fullmatch(key) and name:
            users[key] = name
    metas = snapshot.get('channels') if isinstance(snapshot.get('channels'), dict) else {}
    for key, meta in metas.items():
        if len(channels) >= MAX_ENTRIES:
            break
        if not isinstance(key, str) or not ID.fullmatch(key) or not isinstance(meta, dict):
            continue
        kind = channel_kind(key, meta)
        entry = {'kind': kind}
        peer = meta.get('user')
        if kind == 'im' and isinstance(peer, str) and ID.fullmatch(peer):
            entry['user'] = peer
        name = clean(meta.get('name'))
        if name and kind != 'im':
            entry['name'] = name
        channels[key] = entry
    return team, {'self': user, 'name': clean(own.get('name')), 'users': users, 'channels': channels}


def scan_directory(profile):
    from ccl_chromium_reader import ccl_chromium_indexeddb as idb
    out = {}
    with tempfile.TemporaryDirectory(prefix='memory-slack-dir-') as temp:
        snapshot_cache(profile, Path(temp))
        wrapper = idb.WrappedIndexDB(Path(temp) / (_CACHE_STEM + '.leveldb'), Path(temp) / (_CACHE_STEM + '.blob'))
        raw = wrapper._raw_db
        raw._fetched_records = latest_records(raw._fetched_records)
        raw.get_blob = MethodType(get_blob, raw)
        try:
            for db in wrapper.database_ids:
                if db.name != 'reduxPersistence':
                    continue
                for record in wrapper[db.dbid_no]['reduxPersistenceStore'].iterate_records():
                    if record.is_live and isinstance(record.value, dict):
                        projected = project_directory(record.value)
                        if projected:
                            out[projected[0]] = projected[1]
        finally:
            raw.close()
    return {'teams': out}


if __name__ == '__main__':
    try:
        with open(os.devnull, 'w') as quiet, contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
            result = scan_directory(sys.argv[1])
        print(json.dumps(result, ensure_ascii=False))
    except Exception:
        print('slack_directory_read_failed', file=sys.stderr)
        sys.exit(1)
