"""One durable finite history generation; no periodic account census or idle timer."""
import asyncio
import fcntl
import json
import os
import time
from types import SimpleNamespace
from telegram_history import aliases

KEY = 'history_controller_v1'

def status(store):
    row = store.db.execute('SELECT value FROM meta WHERE key=?', (KEY,)).fetchone()
    return json.loads(row[0]) if row else None

def save(store, state):
    with store.db:
        store.db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', (KEY, json.dumps(state)))

def encode_peer(peer):
    kind = type(peer).__name__
    fields = {'InputPeerUser': ('user_id', 'access_hash'), 'InputPeerChannel': ('channel_id', 'access_hash'),
              'InputPeerChat': ('chat_id',), 'InputPeerSelf': ()}
    if kind not in fields: raise ValueError('unsupported input peer')
    return {'kind': kind, 'fields': {k: getattr(peer, k) for k in fields[kind]}}

def decode_peer(value):
    from telethon.tl import types
    allowed = {'InputPeerUser', 'InputPeerChannel', 'InputPeerChat', 'InputPeerSelf'}
    if value['kind'] not in allowed: raise ValueError('unsupported stored peer')
    return getattr(types, value['kind'])(**value['fields'])

def is_human_dm(entity, self_id):
    return (type(entity).__name__ == 'User' and getattr(entity, 'id', None) != self_id
            and not any(getattr(entity, attr, False) for attr in ('bot', 'deleted', 'is_self')))

async def drain_history(client, store, converter, self_id, *, dialog_limit=1000, page_size=100,
                        request_timeout=120, max_attempts=3, max_flood_wait=3600,
                        max_pages=100000, page_rest=.25, new_generation=False, human_dms_only=False,
                        now=time.time, sleep=asyncio.sleep, peer_decoder=decode_peer, connection=None, initial_since=None):
    """Resume the same frozen worklist until complete or explicitly blocked.

    Each page is independently deadline bounded. Failed pages retain offsets and own
    finite retry authority; FloodWait deadlines persist. Cancellation never consumes a
    retry or advances an unappended message. Only an explicit new generation recensuses.
    """
    if not (1 <= dialog_limit <= 10000 and 1 <= page_size <= 100 and 0 < request_timeout <= 3600
            and 1 <= max_attempts <= 10 and 0 <= max_flood_wait <= 86400
            and 1 <= max_pages <= 1000000 and 0 <= page_rest <= 60):
        raise ValueError('invalid controller bounds')
    if not store.db.execute("SELECT 1 FROM meta WHERE key='seeded'").fetchone():
        raise RuntimeError('dedup bootstrap required')
    if not store.db.execute("SELECT 1 FROM meta WHERE key='account' AND value=?", (str(self_id),)).fetchone():
        raise RuntimeError('bound account required')
    lock = open(str(store.path)+'.reconcile.lock', 'a+b'); os.chmod(lock.name, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = status(store)
        if human_dms_only and state and not state.get('human_dms_only') and state['outcome'] != 'complete':
            raise RuntimeError('an active generation has a different consent scope')
        if new_generation and state and state['outcome'] != 'complete':
            raise RuntimeError('existing generation must settle before replacement')
        if state is None or new_generation:
            started_at = now()
            # The previous census could have frozen an early peer before created_at was written.
            # Older records include a request timeout, but no census start timestamp.
            since = None
            if connection is not None:
                since = (state.get('census_started_at', state['created_at'] - state['limits']['request_timeout'])
                         if state else initial_since)
            async def census():
                from telegram_tail import classify_peer
                jobs = []
                observed = 0
                async for dialog in client.iter_dialogs(limit=dialog_limit+1):
                    observed += 1
                    if observed > dialog_limit: raise RuntimeError('census truncated; increase explicit limit')
                    entity = dialog.entity
                    kind, pid, _ = classify_peer(SimpleNamespace(chat=entity, sender=None))
                    if human_dms_only and not is_human_dm(entity, self_id):
                        continue
                    key = f'{kind}:{pid}'
                    upper = int(getattr(getattr(dialog, 'message', None), 'id', 0) or 0)
                    previous = store.get(key)
                    floor = previous['highwater'] if previous['history_exhausted'] else 0
                    cutoff = None
                    if connection is not None and not previous['history_exhausted']:
                        floor = previous.get('connection_highwater', 0)
                        if not floor:
                            cutoff = int(since)
                    names = list(dict.fromkeys(previous['aliases']+aliases(entity)))
                    done = upper == 0 or (connection is not None and upper <= floor)
                    latest_date = getattr(getattr(dialog, 'message', None), 'date', None)
                    if cutoff is not None and latest_date is not None and latest_date.timestamp() < cutoff:
                        done = True
                    if done and names != previous['aliases']:
                        store.put(key, {**previous, 'aliases':names})
                    peer = None if done else encode_peer(await client.get_input_entity(entity))
                    jobs.append({'key':key, 'peer':peer, 'aliases':names, 'since':cutoff,
                                 'upper':upper, 'floor':floor,
                                 'offset':upper+1, 'done':done, 'attempts':0, 'due':0, 'error':None, 'visited':0})
                return jobs
            # Incomplete census has no committed generation. A later explicit/restarted
            # invocation repeats only this bounded preparation, never a partially selected list.
            jobs = await asyncio.wait_for(census(), request_timeout)
            state = {'version':2, 'created_at':now(), 'outcome':'running', 'jobs':jobs, 'pages':0, 'connection':connection, 'census_started_at':started_at,
                     'sequence':0, 'limits':{'page_size':page_size,'max_attempts':max_attempts,
                     'max_flood_wait':max_flood_wait,'max_pages':max_pages,'request_timeout':request_timeout},
                     'human_dms_only':human_dms_only, 'scope':'accessible census snapshot; message upper bound per dialog; not indexed coverage'}
            save(store,state)
        if state['version'] == 1:
            # v1 requested the frozen snapshot upper bound on every page. Telethon
            # selects the greater of max_id and offset_id and thus replayed page one.
            # Preserve every cursor, settled dialog and unrelated retry budget.
            for job in state['jobs']:
                if (not job['done'] and job['error'] == 'RuntimeError'
                        and job['offset'] < job['upper'] + 1):
                    job['v1_attempts'] = job['attempts']
                    job.update(attempts=0, due=0, error=None)
                    if state['outcome'] == 'blocked':
                        state['outcome'] = 'running'
            state['version'] = 2
            save(store, state)
        if state['outcome'] != 'running': return state
        limits = state['limits']  # Restart cannot silently grant a larger retry/page budget.
        while True:
            pending = [j for j in state['jobs'] if not j['done'] and j['attempts'] < limits['max_attempts']]
            if not pending:
                state['outcome'] = 'complete' if all(j['done'] for j in state['jobs']) else 'blocked'
                save(store,state); return state
            if state['pages'] >= limits['max_pages']:
                state['outcome']='blocked_page_budget'; save(store,state); return state
            ready = [j for j in pending if j['due'] <= now()]
            if not ready:
                # A known durable failed-page deadline, never a recurring census/quiet poll.
                await sleep(max(0,min(j['due'] for j in pending)-now())); continue
            job = min(ready, key=lambda j:(j['visited'],j['key']))
            state['sequence']+=1; job['visited']=state['sequence']; state['pages']+=1
            save(store,state)  # Persist admission before network work; crash cannot grant unbounded pages.
            async def page():
                entity = await client.get_entity(peer_decoder(job['peer']))
                if state.get('human_dms_only') and not is_human_dm(entity, self_id):
                    job.update(done=True, excluded='outside_human_dm_scope')
                    return
                count=0
                async for msg in client.iter_messages(entity, limit=limits['page_size'], offset_id=job['offset'],
                                                       min_id=job['floor'], max_id=job['offset']):
                    if not (job['floor'] < msg.id <= job['upper'] and msg.id < job['offset']):
                        raise RuntimeError('history ordering/bound violation')
                    if job.get('since') is not None and msg.date.timestamp() < job['since']:
                        break
                    sender=await msg.get_sender()
                    record=converter(SimpleNamespace(message=msg,chat=entity,sender=sender,out=bool(msg.out)),
                                     self_id,is_edit=bool(getattr(msg,'edit_date',None)))
                    if record is None: raise ValueError('history message lacks record')
                    record['capture_origin']='history_snapshot'; record['peer_aliases']=job['aliases']
                    store.append(record)
                    # Each append is durable and deduplicated. Checkpoint the worklist once per page.
                    job['offset']=msg.id; count+=1
                if count < limits['page_size']:
                    previous=store.get(job['key'])
                    previous.update(aliases=job['aliases'], error=None)
                    if state.get('connection') and not previous['history_exhausted']:
                        # A time-bounded outage repair is not proof of older history.
                        previous['connection_highwater'] = max(previous.get('connection_highwater', 0), job['upper'])
                    else:
                        previous.update(history_exhausted=True, highwater=max(previous['highwater'], job['upper']))
                    store.put(job['key'],previous)
                    # Completion cannot precede its durable frontier write.
                    job['done']=True
            try:
                await asyncio.wait_for(page(),limits['request_timeout'])
                job['error']=None; job['due']=0
            except Exception as exc:
                job['attempts']+=1; job['error']=type(exc).__name__
                seconds=getattr(exc,'seconds',None)
                flood=type(exc).__name__ in ('FloodWaitError','FloodWait') and isinstance(seconds,(int,float)) and seconds>=0
                delay=seconds if flood else min(60,2**job['attempts'])
                if flood and delay>limits['max_flood_wait']: job['attempts']=limits['max_attempts']
                job['due']=now()+delay
            save(store,state)
            await sleep(page_rest)  # Fair cooperative yield only while unfinished work exists.
    finally:
        lock.close()

async def recover_connection(client, store, converter, self_id, connection, *, now=time.time,
                             sleep=asyncio.sleep, **bounds):
    """One finite human-DM census for an authenticated connection, after any interrupted page debt."""
    if not store.db.execute("SELECT 1 FROM meta WHERE key='seeded'").fetchone() or not store.db.execute(
            "SELECT 1 FROM meta WHERE key='account' AND value=?", (str(self_id),)).fetchone():
        raise RuntimeError('bound, seeded account required before connection recovery')
    async def run(**changes):
        return await drain_history(client, store, converter, self_id, human_dms_only=True,
                                   now=now, sleep=sleep, **bounds, **changes)
    state = status(store)
    if state and state['outcome'] == 'running':
        state = await run()
    if state and (state['outcome'] != 'complete' or state.get('connection') == connection):
        return state
    # A failed census must not erase its predecessor or mint more attempts after a crash.
    key = 'connection_history_census_v1'
    prior = store.db.execute('SELECT value FROM meta WHERE key=?', (key,)).fetchone()
    debt = json.loads(prior[0]) if prior else {}
    anchor = (state.get('connection') or state['created_at']) if state else None
    if debt.get('anchor') != anchor or 'attempts' not in debt:
        debt = {'anchor':anchor, 'attempts':0, 'due':0, 'error':None, 'since':int(now())}
    def persist():
        with store.db:
            store.db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', (key,json.dumps(debt)))
    while debt['attempts'] < bounds.get('max_attempts', 3):
        if debt['due'] > now():
            await sleep(debt['due']-now())
        debt['attempts'] += 1
        debt['outcome'] = 'census_pending'
        persist()
        try:
            return await run(new_generation=state is not None, connection=connection, initial_since=debt['since'])
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            debt['error'] = type(exc).__name__
            delay = min(60, 2**debt['attempts'])
            if debt['error'] in ('FloodWaitError', 'FloodWait'):
                delay = getattr(exc, 'seconds', delay)
                if delay > bounds.get('max_flood_wait', 3600):
                    debt['attempts'] = bounds.get('max_attempts', 3)
            debt['due'] = now() + delay
            persist()
            # Once a generation exists its persisted pages own their own retry budget.
            current = status(store)
            if current and current.get('connection') == connection:
                raise
    debt['outcome'] = 'blocked_census'
    persist()
    raise RuntimeError('connection history census budget exhausted')
