"""Positive quote eligibility from a single live Redux record per workspace."""
import hashlib
import json
import re
import stat

ID = re.compile(r'^[A-Z][A-Z0-9]{1,31}$')
TS = re.compile(r'^[0-9]{1,16}\.[0-9]{6}$')


MAX_PINS = 1024


class QuoteVisibility:
    def __init__(self):
        self.teams = {}
        self.active = True
        self.rows = self.bytes = 0
        self.pins = {}

    def start(self, team):
        if not self.active:
            return
        if team in self.teams:
            # Multiple live persistence keys have no cross-key recency ordering.
            self.teams[team] = None
        elif len(self.teams) >= 128:
            self.active = False
        else:
            self.teams[team] = {}

    def observe(self, team, self_id, channel, meta, ts, msg):
        members = self.teams.get(team)
        if not self.active or members is None:
            return
        if self.rows >= 4096:
            self.active = False
            return
        self.rows += 1
        if not ID.fullmatch(channel) or not ID.fullmatch(team):
            return
        if not isinstance(msg, dict):
            return
        base = f'slack:{team}:{channel}:'
        hidden = (msg.get('subtype') in ('tombstone', 'message_deleted') or
                  any(msg.get(k) for k in ('hidden', 'deleted', 'deleted_ts', 'is_deleted',
                                           'no_display', 'is_beyond_free_limit')))
        if hidden:
            previous = msg.get('previous_message')
            for target in (ts, msg.get('ts'), msg.get('deleted_ts'),
                           previous.get('ts') if isinstance(previous, dict) else None):
                if isinstance(target, str) and TS.fullmatch(target):
                    members[base+target] = None
            return
        text, user = msg.get('text'), msg.get('user')
        if (not isinstance(ts,str) or not TS.fullmatch(ts) or msg.get('ts') != ts or msg.get('type') != 'message'
                or meta.get('is_archived') or meta.get('is_deleted') or meta.get('is_member') is False
                or not isinstance(text,str) or not text or len(text)>128*1024
                or not isinstance(user,str) or not ID.fullmatch(user)):
            return
        if channel.startswith('D') or meta.get('is_im'):
            scope = 'im'
        elif meta.get('is_mpim'):
            scope = 'mpim'
        elif meta.get('is_private') is False and meta.get('is_channel') is True:
            scope = 'public_channel'
        elif meta.get('is_private') is True or meta.get('is_group') is True:
            scope = 'private_channel'
        else:
            return  # Unknown privacy is never authorization.
        key = base + ts
        if key in members:
            return
        data = text.encode('utf-8')
        self.bytes += len(data)
        if self.bytes > 4*1024*1024:
            self.active = False
            return
        self_authored = user == self_id
        consent = 'first_party' if self_authored else ('public_observation' if scope == 'public_channel' else 'third_party_inferred')
        bot = bool(msg.get('bot_id') or msg.get('bot_profile') or msg.get('app_id'))
        thread = msg.get('thread_ts') or ''
        if not isinstance(thread,str) or (thread and not TS.fullmatch(thread)):
            return
        subtype = msg.get('subtype')
        if subtype is not None and not isinstance(subtype,str):
            from ccl_chromium_reader.serialization_formats.ccl_v8_value_deserializer import Deserializer
            if subtype is Deserializer.Undefined:
                subtype = None
        if subtype is not None and (not isinstance(subtype,str) or not re.fullmatch(r'[a-z0-9_]{1,64}',subtype)):
            return
        classification = 'message' if subtype in (None,'message_changed') else subtype
        fields = [key,user,scope,consent,classification,'1' if self_authored else '0','1' if bot else '0',thread,hashlib.sha256(data).hexdigest()]
        members[key] = hashlib.sha256('\0'.join(fields).encode()).hexdigest()

    def finish(self):
        if not self.active or not self.pins or any(len(name)>512 for name in self.pins):
            return None
        hashes = sorted({value for members in self.teams.values() if members
                         for value in members.values() if value})
        receipt = {'version':2, 'pins':self.pins, 'hashes':hashes}
        # Leave space for row/snapshot/error counters in the terminal manifest.
        return receipt if len(json.dumps(receipt).encode()) <= 512*1024-1024 else None


def pin(pins, name, st, identity_only=False):
    if pins is None or len(pins) > MAX_PINS:
        return
    values = [st.st_dev,st.st_ino,stat.S_IFMT(st.st_mode)]
    if not identity_only:
        values.extend([st.st_size,st.st_mtime_ns,st.st_ctime_ns])
    pins[str(name)] = [str(n) for n in values]
