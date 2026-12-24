import asyncio
import json
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'mcp/lib/connectors/telegram'))
from telegram_history import CaptureStore
from telegram_history_controller import drain_history,status
from telegram_tail import event_to_record
from test_telegram_history import User,Message

class InputPeerUser:
    def __init__(self,i): self.user_id=i; self.access_hash=i*10
class FloodWaitError(Exception):
    def __init__(self,seconds): self.seconds=seconds
class Client:
    def __init__(self,n=2,size=5):
        self.users={i:User(i) for i in range(1,n+1)}
        self.messages={i:[Message(k,u) for k in range(size,0,-1)] for i,u in self.users.items()}
        self.census=0;self.calls=[];self.fault={};self.after=None
    async def iter_dialogs(self,limit):
        self.census+=1
        for i,u in list(self.users.items())[:limit]: yield SimpleNamespace(entity=u,message=self.messages[i][0] if self.messages[i] else None)
    async def get_input_entity(self,u): return InputPeerUser(u.id)
    async def get_entity(self,i): return self.users[i]
    async def iter_messages(self,u,limit,offset_id,min_id,max_id):
        self.calls.append(u.id)
        if self.fault.get(u.id): raise self.fault[u.id]
        for m in [m for m in self.messages[u.id] if min_id<m.id<max(offset_id,max_id)][:limit]: yield m
        if self.after: self.after(self,u)

class ControllerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
        self.store=CaptureStore(self.root/'state.db',self.root/'staging');self.store.bind_account(99)
        with self.store.db:self.store.db.execute("INSERT INTO meta VALUES ('seeded','true')")
        self.t=1000;self.sleeps=[]
    def tearDown(self):self.store.close();self.temp.cleanup()
    async def sleep(self,n):self.sleeps.append(n);self.t+=n;await asyncio.sleep(0)
    async def run_controller(self,c,**kw):
        return await drain_history(c,self.store,event_to_record,99,page_size=2,now=lambda:self.t,sleep=self.sleep,
                                   peer_decoder=lambda p:p['fields']['user_id'],**kw)
    def rows(self):return [json.loads(x) for x in (self.root/'staging').read_text().splitlines()]
    async def test_v1_blocked_offset_resumes_without_recensus_or_newer_capture(self):
        c = Client(2, 5)
        await self.run_controller(c)
        state = status(self.store)
        state.update(version=1, outcome='blocked')
        job = state['jobs'][0]
        job.update(done=False, attempts=3, due=9999, error='RuntimeError', offset=3)
        job['aliases'] = ['Pending Alias']
        from telegram_history_controller import save
        save(self.store, state)
        coverage = self.store.coverage('@Pending Alias')
        self.assertEqual(coverage['history_generation']['currently_failed'], 1)
        self.assertFalse(coverage['matching_dialogs'][0]['generation']['done'])
        self.assertNotIn('access_hash', json.dumps(coverage))
        self.assertEqual(self.store.coverage(job['key'])['matching_dialogs'][0]['generation']['offset'], 3)
        c.calls.clear()
        resumed = await self.run_controller(c)
        self.assertEqual(c.calls, [1, 1])
        self.assertEqual(c.census, 1)
        self.assertEqual(resumed['jobs'][0]['v1_attempts'], 3)
        self.assertEqual(resumed['outcome'], 'complete')
        self.assertEqual(len(self.rows()), 10)

    async def test_all_249_fair_once_census_and_terminal_no_work(self):
        c=Client(249,3);s=await self.run_controller(c)
        self.assertEqual(s['outcome'],'complete');self.assertEqual(len(self.rows()),747)
        self.assertEqual(c.calls[:249],sorted(c.users,key=lambda i:f'user:{i}'))
        self.assertEqual(c.census,1);before=(len(c.calls),len(self.sleeps))
        await self.run_controller(c);self.assertEqual((len(c.calls),len(self.sleeps)),before)
    async def test_restart_no_census_and_no_duplicate_partial_page(self):
        c=Client();orig=self.store.append;n=0
        def interrupted(row):
            nonlocal n
            n+=1;result=orig(row)
            if n==2:raise asyncio.CancelledError()
            return result
        self.store.append=interrupted
        with self.assertRaises(asyncio.CancelledError):await self.run_controller(c)
        self.store.close();self.store=CaptureStore(self.root/'state.db',self.root/'staging')
        s=await self.run_controller(c);self.assertEqual(s['outcome'],'complete');self.assertEqual(c.census,1)
        self.assertEqual(len(self.rows()),10);self.assertEqual(s['jobs'][0]['attempts'],0)
    async def test_live_new_messages_do_not_extend_generation_or_frontier(self):
        c=Client(1,3)
        def incoming(client,u):
            k=client.messages[u.id][0].id+1;m=Message(k,u);client.messages[u.id].insert(0,m)
            self.store.append(event_to_record(SimpleNamespace(message=m,chat=u,sender=u,out=False),99))
        c.after=incoming;s=await self.run_controller(c)
        self.assertEqual(s['outcome'],'complete');self.assertEqual(s['jobs'][0]['upper'],3)
        self.assertEqual(self.store.get('user:1')['highwater'],3)
        self.assertTrue(any(r['message_id']>3 for r in self.rows()))
        c.after=None;await self.run_controller(c,new_generation=True);self.assertEqual(c.census,2)
        self.assertEqual(self.store.get('user:1')['highwater'],5)
    async def test_human_dm_bootstrap_excludes_bots_and_self_and_bounds_census(self):
        c=Client(100,1)
        for user in c.users.values(): user.bot = user.id != 1
        c.users[99].bot=False
        c.users[2].bot=False; c.users[2].deleted=True
        with self.assertRaisesRegex(RuntimeError,'truncated'):
            await self.run_controller(c,human_dms_only=True,dialog_limit=30)
        s=await self.run_controller(c,human_dms_only=True)
        self.assertEqual([j['key'] for j in s['jobs']],['user:1'])
        self.assertEqual(c.calls,[1])
        self.assertTrue(s['human_dms_only'])

    async def test_failed_dialog_finite_and_does_not_starve_peer(self):
        c=Client();c.fault[1]=RuntimeError();s=await self.run_controller(c)
        self.assertEqual(s['outcome'],'blocked');self.assertEqual(c.calls.count(1),3)
        self.assertTrue(next(j for j in s['jobs'] if j['key']=='user:2')['done'])
        before=len(c.calls);await self.run_controller(c);self.assertEqual(len(c.calls),before)
    async def test_flood_deadline_persists_across_cancel(self):
        c=Client(1);c.fault[1]=FloodWaitError(40)
        async def cancel(n):raise asyncio.CancelledError()
        self.sleep=cancel
        with self.assertRaises(asyncio.CancelledError):await self.run_controller(c)
        self.assertEqual(status(self.store)['jobs'][0]['due'],1040)
        self.sleep=ControllerTests.sleep.__get__(self);c.fault.clear()
        s=await self.run_controller(c);self.assertEqual(s['outcome'],'complete');self.assertGreaterEqual(self.sleeps[0],40)
    async def test_excess_flood_blocks_without_sleeping_flood_duration(self):
        c=Client(1);c.fault[1]=FloodWaitError(10000);s=await self.run_controller(c)
        self.assertEqual(s['outcome'],'blocked');self.assertEqual(c.calls,[1]);self.assertLess(sum(self.sleeps),1)
    async def test_truncated_census_never_commits_partial_worklist(self):
        with self.assertRaisesRegex(RuntimeError,'truncated'):await self.run_controller(Client(),dialog_limit=1)
        self.assertIsNone(status(self.store))
    async def test_page_budget_is_persistent_not_reset_on_restart(self):
        c=Client();s=await self.run_controller(c,max_pages=1)
        self.assertEqual(s['outcome'],'blocked_page_budget');self.assertEqual(len(c.calls),1)
        await self.run_controller(c,max_pages=100);self.assertEqual(len(c.calls),1)
    async def test_completion_write_failure_keeps_job_pending_until_frontier_commits(self):
        c=Client(1,1); original=self.store.put; calls=0; cuts=[]
        def fail_once(key,state):
            nonlocal calls
            calls+=1
            if calls==1: raise OSError('injected completion write failure')
            return original(key,state)
        self.store.put=fail_once
        ordinary_sleep=self.sleep
        async def capture_cut(delay):
            current=status(self.store)
            if calls==1:
                cuts.append((current['outcome'],current['jobs'][0]['done'],
                             current['jobs'][0]['attempts'],self.store.get('user:1')['highwater']))
            await ordinary_sleep(delay)
        self.sleep=capture_cut
        result=await self.run_controller(c)
        self.assertTrue(cuts)
        self.assertTrue(all(cut==('running',False,1,0) for cut in cuts))
        self.assertEqual(calls,2)
        self.assertEqual(result['outcome'],'complete')
        self.assertTrue(result['jobs'][0]['done'])
        self.assertEqual(result['jobs'][0]['attempts'],1)
        self.assertTrue(self.store.get('user:1')['history_exhausted'])
        self.assertEqual(self.store.get('user:1')['highwater'],1)
        self.assertEqual(len(self.rows()),1)

    async def test_request_timeout_finite_and_lock_released(self):
        c=Client(1)
        async def blocked(i):await asyncio.Event().wait()
        c.get_entity=blocked;s=await self.run_controller(c,request_timeout=.01)
        self.assertEqual(s['outcome'],'blocked');self.assertEqual(s['jobs'][0]['attempts'],3)
        await self.run_controller(c)


    async def connected(self,c,epoch,**kw):
        from telegram_history_controller import recover_connection
        return await recover_connection(c,self.store,event_to_record,99,epoch,page_size=2,now=lambda:self.t,
                                        sleep=self.sleep,peer_decoder=lambda p:p['fields']['user_id'],**kw)

    async def test_cold_restart_dedups_live_overlap_repairs_new_peer_and_stops_at_gap(self):
        from datetime import datetime, timezone
        c=Client(1,1)
        await self.run_controller(c,human_dms_only=True)
        for k in [2,3]:
            m=Message(k,c.users[1]);c.messages[1].insert(0,m)
        self.store.append(event_to_record(SimpleNamespace(chat=c.users[1],message=m,sender=c.users[1],out=False),99))
        c.users[2]=User(2)
        old=Message(90,c.users[2]);old.date=datetime.fromtimestamp(1,timezone.utc)
        fresh=Message(91,c.users[2]);fresh.date=datetime.fromtimestamp(1001,timezone.utc)
        c.messages[2]=[fresh,old]
        c.users[3]=User(3);c.users[3].bot=True;c.messages[3]=[Message(92,c.users[3])]
        c.calls.clear()
        result=await self.connected(c,'one')
        self.assertEqual(result['outcome'],'complete')
        self.assertCountEqual([(r['peer_id'],r['message_id']) for r in self.rows()],[(1,1),(1,2),(1,3),(2,91)])
        self.assertFalse(self.store.get('user:2')['history_exhausted'])
        self.assertEqual(self.store.get('user:2')['connection_highwater'],91)
        c.calls.clear();census=c.census
        await self.connected(c,'one')
        self.assertEqual((c.census,c.calls),(census,[]))
        await self.connected(c,'two')
        self.assertEqual((c.census,c.calls),(census+1,[]))

    async def test_interrupted_snapshot_finishes_then_repairs_later_heads(self):
        from telegram_history_controller import status
        c=Client(1,3);orig=self.store.append
        def interrupt(row):
            orig(row)
            raise asyncio.CancelledError()
        self.store.append=interrupt
        with self.assertRaises(asyncio.CancelledError): await self.run_controller(c,human_dms_only=True)
        self.store.append=orig
        c.messages[1].insert(0,Message(4,c.users[1]))
        result=await self.connected(c,'rebound')
        self.assertEqual(result['connection'],'rebound');self.assertEqual(c.census,2)
        self.assertCountEqual([r['message_id'] for r in self.rows()],[1,2,3,4])

    async def test_failed_census_has_finite_persisted_obligation(self):
        c=Client(1,1);await self.run_controller(c,human_dms_only=True)
        original=c.iter_dialogs;attempts=[]
        async def failing(**kw):
            attempts.append(1)
            raise FloodWaitError(30)
            yield
        c.iter_dialogs=failing
        with self.assertRaisesRegex(RuntimeError,'budget exhausted'): await self.connected(c,'failed')
        self.assertEqual(len(attempts),3)
        self.assertEqual(self.store.coverage()['connection_recovery']['outcome'],'blocked_census')
        with self.assertRaisesRegex(RuntimeError,'budget exhausted'): await self.connected(c,'resumed')
        self.assertEqual(len(attempts),3)
        c.iter_dialogs=original

    async def test_connection_cannot_resume_broad_generation(self):
        c=Client(1,1);original=self.store.append
        def cancel(row): raise asyncio.CancelledError()
        self.store.append=cancel
        with self.assertRaises(asyncio.CancelledError): await self.run_controller(c)
        self.store.append=original;c.calls.clear()
        with self.assertRaisesRegex(RuntimeError,'consent scope'): await self.connected(c,'narrow')
        self.assertEqual(c.calls,[])

    async def test_first_failed_census_preserves_window_across_restart(self):
        from datetime import datetime, timezone
        c=Client(1,1)
        c.messages[1][0].date=datetime.fromtimestamp(1001,timezone.utc)
        original=c.iter_dialogs
        async def failed(**kw):
            self.t=1002
            raise asyncio.CancelledError()
            yield
        c.iter_dialogs=failed
        with self.assertRaises(asyncio.CancelledError): await self.connected(c,'first')
        self.t=1003;c.iter_dialogs=original
        await self.connected(c,'second')
        self.assertEqual([r['message_id'] for r in self.rows()],[1])
        self.assertFalse(self.store.get('user:1')['history_exhausted'])

if __name__=='__main__':unittest.main()
