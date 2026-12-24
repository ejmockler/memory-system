import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
import io
import json
import os
import tempfile
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('reader', Path(__file__).parents[1] / 'lib/connectors/slack-cache/read_cache.py')
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)

class ReaderTest(unittest.TestCase):
    def test_latest_tombstone_wins(self):
        records = [SimpleNamespace(user_key=b'a', seq=1, value='old'),
                   SimpleNamespace(user_key=b'a', seq=3, value=None),
                   SimpleNamespace(user_key=b'a', seq=2, value='stale')]
        self.assertIs(reader.latest_records(records)[0], records[1])

    def test_projection_allowlist_and_privacy(self):
        msg = dict(type='message', ts='1730000000.000001', user='U02', text='hello',
                   token='secret', files=None, thread_ts='1730000000.000000')
        snapshot = dict(selfTeamIds={'teamId':'T01'}, bootData={'user_id':'U01','token':'secret'},
                        channels={}, messages={'C01':{msg['ts']:msg}})
        rows = reader.project(snapshot)
        self.assertEqual(rows[0]['channelKind'], 'private_channel')
        self.assertNotIn('secret', str(rows))
        self.assertEqual(rows[0]['msg']['thread_ts'], msg['thread_ts'])
        msg['edited'] = {'ts': '1730000100.000001', 'token': 'secret'}
        self.assertEqual(reader.project(snapshot)[0]['msg']['edited'], {'ts': '1730000100.000001'})
        msg['edited']['ts'] = 'invalid'
        self.assertNotIn('edited', reader.project(snapshot)[0]['msg'])
        msg['subtype'] = 'tombstone'
        self.assertEqual(reader.project(snapshot), [])
        msg.pop('subtype');msg['is_beyond_free_limit'] = True
        self.assertEqual(reader.project(snapshot), [])

    def test_missing_identity_fails(self):
        with self.assertRaises(ValueError): reader.project({'messages':{}})

class ProjectedRowBudgetTest(unittest.TestCase):
    def test_exact_utf8_boundary_and_escaped_scalar_chunks(self):
        text = '日本語𐀀\n\t"\\' * 6000
        row = {'msg': {'text': text, 'files': [{'id': 'F00'}]}}
        expected = json.dumps(row, ensure_ascii=False, separators=(',', ':')).encode()
        out = io.BytesIO()
        reader.write_projected_row(out, row, max_bytes=len(expected))
        self.assertEqual(out.getvalue(), expected + b'\n')
        out = io.BytesIO()
        with self.assertRaisesRegex(ValueError, 'too_large'):
            reader.write_projected_row(out, row, max_bytes=len(expected) - 1)
        self.assertLess(len(out.getvalue()), len(expected))

    def test_file_projection_is_lazy_and_commits_no_partial_row(self):
        visited = []
        def attachments():
            for _ in range(2000):
                visited.append(True)
                yield {'id': 'FA', 'private_data': 'omitted'}
        ts = '1730000000.000001'
        msg = {'type': 'message', 'ts': ts, 'files': attachments()}
        snapshot = {'selfTeamIds': {'teamId': 'T01'}, 'bootData': {'user_id': 'U01'},
                    'messages': {'D01': {ts: msg}}}
        row, = reader.project_rows(snapshot, lazy_files=True)
        self.assertFalse(visited)
        out = io.BytesIO()
        out.write(b'prior\n')
        self.assertFalse(reader.append_projected_row(out, row, max_bytes=300))
        self.assertEqual(len(visited), 2000)
        self.assertEqual(out.getvalue(), b'prior\n')
        self.assertTrue(reader.append_projected_row(out, {'text': 'after'}, max_bytes=300))
        self.assertEqual(out.getvalue(), b'prior\n{"text":"after"}\n')

    def test_malformed_after_oversize_still_invalidates_decode(self):
        out = io.BytesIO()
        with self.assertRaises(UnicodeEncodeError):
            reader.append_projected_row(out, {'text': 'x'*200, 'bad': '\ud800'}, max_bytes=50)

    def test_unexpected_writer_error_propagates(self):
        class Broken(io.BytesIO):
            def truncate(self, *args):
                raise OSError('fixture write failure')
        with self.assertRaises(OSError):
            reader.append_projected_row(Broken(), {'text': 'x'*200}, max_bytes=50)

class SnapshotTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.profile = root / 'profile'
        self.copy = root / 'copy'
        self.copy.mkdir()
        index = self.profile / 'IndexedDB'
        self.db = index / 'https_app.slack.com_0.indexeddb.leveldb'
        self.blob = index / 'https_app.slack.com_0.indexeddb.blob'
        self.db.mkdir(parents=True)
        self.blob.mkdir()
        self.file = self.db / '001.ldb'
        self.file.write_bytes(b'old')

    def test_nested_held_blob_is_covered_by_quote_pins(self):
        import sys
        with patch.object(sys, 'path', [str(Path(reader.__file__).parent), *sys.path]):
            from quote_visibility import QuoteVisibility
            nested = self.blob / '1' / '02'
            nested.mkdir(parents=True)
            leaf = nested / '27'
            leaf.write_bytes(b'old')
            for n in range(300):
                (nested / str(n + 100)).touch()
            visibility = QuoteVisibility()
            reader.snapshot_cache(self.profile, self.copy, visibility)
            name = str(leaf.relative_to(self.profile / 'IndexedDB'))
            receipt = visibility.finish()
            self.assertGreater(len(receipt['pins']), 300)
            before = receipt['pins'][name]
            with leaf.open('ab') as writer:
                writer.write(b'new')
                writer.flush()
                os.fsync(writer.fileno())
                self.assertNotEqual(str(leaf.stat().st_size), before[3])
            for i in range(1000):
                visibility.start(str(i))
            self.assertLessEqual(len(visibility.teams), 128)
            self.assertIsNone(visibility.finish())

    def test_only_regular_cache_inputs_copied(self):
        (self.db / 'LOG').symlink_to(self.file)
        reader.snapshot_cache(self.profile, self.copy)
        self.assertEqual((self.copy / self.db.name / self.file.name).read_bytes(), b'old')
        self.assertFalse((self.copy / self.db.name / 'LOG').exists())

    def test_link_to_unrelated_profile_file_rejected(self):
        external = self.profile / 'other'
        external.write_bytes(b'private fixture')
        (self.blob / 'linked').symlink_to(external)
        with self.assertRaises(ValueError):
            reader.snapshot_cache(self.profile, self.copy)
        self.assertFalse((self.copy / self.blob.name / 'linked').exists())

    def test_atomic_replacement_same_size_and_mtime_invalidates_copy(self):
        old = self.file.stat()
        real_visit = reader._snapshot_tree
        def replace_after_first_copy(parent, name, dest, manifest, relative, pins=None):
            real_visit(parent, name, dest, manifest, relative, pins)
            if name == self.db.name and dest is not None:
                new = self.profile / 'replacement'
                new.write_bytes(b'new')
                os.utime(new, ns=(old.st_atime_ns, old.st_mtime_ns))
                os.replace(new, self.file)
        with patch.object(reader, '_snapshot_tree', replace_after_first_copy):
            with self.assertRaisesRegex(RuntimeError, 'changed_during_copy'):
                reader.snapshot_cache(self.profile, self.copy)

class HistoryExclusionTest(unittest.TestCase):
    def test_explicit_native_target_and_reversible_hidden_wrapper(self):
        helper = importlib.util.spec_from_file_location('history_exclusions', Path(reader.__file__).with_name('history_exclusions.py'))
        module = importlib.util.module_from_spec(helper)
        helper.loader.exec_module(module)
        state = module.HistoryExclusions()
        ts, event = '1730000000.000001', '1730000030.000001'
        state.message('T01','C01',event,{'ts':event, 'hidden':True, 'subtype':'message_changed','previous_message':{'ts':ts}})
        self.assertEqual(state.removed,set())
        self.assertEqual(state.restricted,{'slack:T01:C01:'+event})
        state.message('T01','C01',event,{'ts':event,'subtype':'message_deleted','deleted_ts':ts})
        self.assertEqual(state.removed,{'slack:T01:C01:'+ts})

if __name__ == '__main__': unittest.main()
