"""Evidence of explicit native visibility changes, distinct from cache eviction."""
import re

ID = re.compile(r'[A-Z][A-Z0-9]{1,31}')
TS = re.compile(r'\d{1,16}\.\d{6}', re.ASCII)
LIMIT = 8192


class HistoryExclusions:
    def __init__(self):
        self.channels = {}
        self.members = {}
        self.teams = set()
        self.ambiguous = set()
        self.removed = set()
        self.restricted = set()
        self.overflow = False

    def add(self, table, key, value=None):
        if key not in table and len(self.channels) + len(self.members) + len(self.removed) + len(self.restricted) >= LIMIT:
            self.overflow = True
            return
        if isinstance(table, set):
            table.add(key)
        else:
            old = table.get(key)
            # Multiple live Redux keys have no trusted cross-key recency.
            table[key] = value if old is None or old == value else 'blocked'

    def workspace(self, team, channels):
        if team not in self.teams and len(self.teams) >= 128:
            self.overflow = True
            return
        if team in self.teams:
            self.ambiguous.add(team)
        self.teams.add(team)
        if not isinstance(channels, dict):
            return
        for channel, meta in channels.items():
            if not isinstance(channel, str) or not ID.fullmatch(channel) or not isinstance(meta, dict):
                continue
            key = f'slack:{team}:{channel}'
            member = meta.get('is_member')
            if type(member) is bool:
                self.add(self.members, key, 'member' if member else 'blocked')
            if meta.get('is_deleted') is True:
                self.add(self.members, key, 'blocked')
            if meta.get('is_deleted') is True:
                scope = 'blocked'
            elif meta.get('is_im') is True or channel.startswith('D'):
                scope = 'im'
            elif meta.get('is_mpim') is True:
                scope = 'mpim'
            elif meta.get('is_private') is False and meta.get('is_channel') is True:
                scope = 'public_channel'
            elif meta.get('is_private') is True or meta.get('is_group') is True:
                scope = 'private_channel'
            else:
                continue
            self.add(self.channels, f'slack:{team}:{channel}', scope)

    def message(self, team, channel, key, msg):
        if not isinstance(msg, dict):
            return
        if not isinstance(key, str) or not TS.fullmatch(key) or msg.get('ts') != key:
            return
        subtype = msg.get('subtype')
        if subtype == 'message_deleted':
            previous = msg.get('previous_message')
            target = msg.get('deleted_ts') or (previous.get('ts') if isinstance(previous, dict) else None)
            if isinstance(target, str) and TS.fullmatch(target):
                self.add(self.removed, f'slack:{team}:{channel}:{target}')
        elif subtype == 'tombstone' or msg.get('is_deleted') is True or msg.get('deleted') is True:
            self.add(self.removed, f'slack:{team}:{channel}:{key}')
        elif any(msg.get(name) is True for name in ('hidden', 'no_display', 'is_beyond_free_limit')):
            # Enclosing events can carry a previous_message. The visibility bit
            # applies to the envelope, never the embedded message's timestamp.
            self.add(self.restricted, f'slack:{team}:{channel}:{key}')

    def manifest(self):
        return {'ambiguous':sorted(self.ambiguous),'channels':self.channels,'members':self.members,'removed':sorted(self.removed),'restricted':sorted(self.restricted),'overflow':self.overflow}
