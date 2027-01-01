"""Streaming gallery preview, cache invalidation and work-ledger hints in isolation."""
from __future__ import annotations

import contextvars
from contextlib import closing
import importlib
import json
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image, PngImagePlugin

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT / 'web')]
TEMP = tempfile.TemporaryDirectory(dir=ROOT.parent, prefix='gallery-recent-')
unittest.addModuleCleanup(TEMP.cleanup)
HOME = Path(TEMP.name)
for key in list(os.environ):
    if key.startswith(('AGENT_BRIDGE_', 'INTAKE_', 'EXTRACTOR_', 'TAG_LIBRARY_', 'PREVIZ_')):
        del os.environ[key]
os.environ.update(AGENT_BRIDGE_HOME=str(HOME), AGENT_BRIDGE_ROOT=str(ROOT),
                  EXTRACTOR_HOME=str(HOME / 'extractor'), INTAKE_STATE=str(HOME), INTAKE_VAULT=str(HOME))
(HOME / 'config.json').write_text('{}')

from agentbridge import config, plugins, sqlite_util
from agentbridge.output import CliError
from agentbridge.services import batch_ledger, work_index


def picture(path: Path, color: str = 'teal') -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new('RGB', (32, 32), color).save(path)


def novel_picture(path: Path, positive: str, negative: str = 'dust') -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Software', 'NovelAI')
    meta.add_text('Comment', json.dumps(dict(prompt=positive, uc=negative, seed=18446744073709551001,
                                              sampler='k_euler', steps=20)))
    Image.new('RGB', (32, 32), 'teal').save(path, pnginfo=meta)


def reference(item: dict) -> dict:
    return {key: item[key] for key in ('scope', 'relative', 'version')}


class GalleryRecentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        plugins.discover()
        cls.routes = {(method, path.rsplit('/', 1)[-1]): handler for method, path, handler in plugins.all_routes()
                      if path.startswith('/api/gallery/')}

    def setUp(self):
        data = tempfile.TemporaryDirectory(dir=HOME)
        self.addCleanup(data.cleanup)
        self.base = Path(data.name)
        self.output = self.base / 'output'
        self.output.mkdir()
        self.state = self.base / 'state'
        self.global_state = self.base / '.state'

        def state(sub=''):
            path = self.state / sub
            path.mkdir(parents=True, exist_ok=True)
            return path

        mocks = (
            patch.object(config, 'output_dir', return_value=self.output),
            patch.object(config, 'state_dir', side_effect=state),
            patch.object(config, 'global_state_root', side_effect=lambda *, cfg=None: self.global_state),
        )
        for mock in mocks:
            mock.start()
            self.addCleanup(mock.stop)
        context = plugins.request_context('admin', '127.0.0.1')
        context.__enter__()
        self.addCleanup(context.__exit__, None, None, None)
        self.shelf = sys.modules[self.routes['GET', 'list'].__module__]
        self.folders = self.shelf.folders
        self.recent = importlib.import_module(self.shelf.__package__ + '.recent')

    def get(self, name, **params):
        query = {key: [str(value)] for key, value in params.items()}
        return plugins.call_route(self.routes['GET', name], query)

    def post(self, name, **data):
        return plugins.call_route(self.routes['POST', name], {}, data)

    def make_images(self, count, prefix='f'):
        rows = []
        base = 1_700_000_000
        for index in range(count):
            path = self.output / f'{prefix}{index:03}.png'
            picture(path, ('teal', 'orange', 'navy')[index % 3])
            os.utime(path, (base + index, base + index))
            rows.append(path)
        return rows

    def stream_body(self, **changes):
        body = {'scope': '', 'kind': 'image', 'offset': '0', 'limit': '12',
                'index_batch': '64', 'instance': config.load()['active_instance']}
        body.update(changes)
        return body

    def stream_sync(self, **changes):
        events = []
        with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: 'session-token'):
            produce = plugins.call_route(self.routes['POST', 'recent'], {}, self.stream_body(**changes))
            produce(events.append)
        return events

    def stream_thread(self, body, events, errors, result):
        copied = contextvars.copy_context()

        def run():
            def target():
                try:
                    with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: 'session-token'):
                        produce = plugins.call_route(self.routes['POST', 'recent'], {}, body)
                        produce(events.append)
                except BaseException as exc:  # Surface every worker failure to the test thread.
                    errors.append(exc)
                finally:
                    result.set()
            copied.run(target)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread

    @staticmethod
    def item_keys(events):
        return [(item['scope'], item['relative'], item['version'])
                for event in events for item in event.get('items', [])]

    def test_stream_emits_bounded_chunks_before_scan_finishes_and_finalizes_page(self):
        paths = self.make_images(20)
        original_scan = self.folders._scan
        scan_paused = threading.Event()
        release_scan = threading.Event()

        def gated_scan(*args, **kwargs):
            source = original_scan(*args, **kwargs)
            first = next(source)
            yield first
            scan_paused.set()
            if not release_scan.wait(10):
                raise RuntimeError('scan gate timed out')
            yield from source

        events, errors = [], []
        done = threading.Event()
        body = self.stream_body(limit='10')
        self.addCleanup(release_scan.set)
        with patch.object(self.folders, '_scan', side_effect=gated_scan), \
                patch.object(self.recent, '_storage', return_value='ssd'):
            thread = self.stream_thread(body, events, errors, done)
            self.assertTrue(scan_paused.wait(5), 'stream did not reach the paused full scan')
            self.assertFalse(release_scan.is_set())
            self.assertTrue(thread.is_alive())
            before_release = list(events)
            self.assertTrue(before_release, 'first chunk must be emitted before the scan completes')
            self.assertTrue(any(event.get('items') for event in before_release))
            self.assertFalse(any('page' in event for event in before_release))
            release_scan.set()
            thread.join(10)
            self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])

        packets = [event for event in events if event.get('items')]
        self.assertGreaterEqual(len(packets), 2)
        self.assertTrue(all(1 <= len(event['items']) <= 12 for event in packets))
        self.assertTrue(all(event.get('medium') == 'ssd' for event in packets))
        flattened = self.item_keys(packets)
        self.assertGreaterEqual(len(flattened), 1)
        self.assertLessEqual(len(flattened), 20, 'streamed replacement budget is 2 * limit')
        self.assertEqual(len(flattened), len(set(flattened)))
        for event in packets:
            stamps = [item['mtime'] for item in event['items']]
            self.assertEqual(stamps, sorted(stamps, reverse=True))

        page_events = [event for event in events if 'page' in event]
        self.assertEqual(len(page_events), 1)
        self.assertIs(events[-1], page_events[0])
        page = page_events[0]['page']
        self.assertEqual((page['count'], page['offset'], page['more']), (20, 0, True))
        expected = {self.folders.version_for(path.lstat()) for path in paths}
        self.assertTrue({key[2] for key in set(flattened)} <= expected)
        self.assertEqual([item['version'] for item in page['items']],
                         [self.folders.version_for(path.lstat())
                          for path in sorted(paths, key=lambda p: p.stat().st_mtime, reverse=True)[:10]])

    def test_hdd_stream_uses_bounded_smaller_chunks_and_reports_medium(self):
        self.make_images(10)
        with patch.object(self.recent, '_storage', return_value='hdd'):
            events = self.stream_sync(limit='10')
        packets = [event for event in events if event.get('items')]
        self.assertGreaterEqual(len(packets), 2)
        self.assertTrue(all(1 <= len(event['items']) <= 4 for event in packets))
        self.assertTrue(all(event.get('medium') == 'hdd' for event in packets))
        self.assertEqual(len(set(self.item_keys(packets))), 10)
        self.assertEqual(events[-1]['page']['count'], 10)

    def test_storage_classification_respects_unknown_and_mixed_sources(self):
        if os.name != 'nt':
            self.skipTest('Windows seek-penalty property only')
        win_directory = importlib.import_module(self.shelf.__package__ + '.win_directory')
        drive_paths = {letter: Path(letter + ':' + '/') for letter in ('G', 'D')}
        sources = [SimpleNamespace(root=drive_paths[letter]) for letter in ('G', 'D')]
        for values, expected in (
            ({'G:': False}, 'ssd'),
            ({'D:': True}, 'hdd'),
            ({'G:': False, 'D:': True}, 'hdd'),
            ({'G:': None, 'D:': False}, 'unknown'),
            ({'G:': False, 'D:': None}, 'unknown'),
        ):
            with self.subTest(values=values), patch.object(
                    win_directory, 'seek_penalty', side_effect=lambda root, values=values: values[root.drive]):
                chosen = sources[:1] if len(values) == 1 else sources
                if len(values) == 1:
                    chosen = [SimpleNamespace(root=Path(next(iter(values)) + '/'))]
                self.assertEqual(self.recent._storage(chosen), expected)

    def test_existing_snapshot_streams_newest_window_before_latest_check(self):
        paths = self.make_images(30)
        initial = self.get('list', kind='image', limit=48)
        snapshot = initial['snapshot']
        self.assertEqual(initial['count'], 30)
        original_latest = self.folders._latest
        entered = threading.Event()
        release = threading.Event()
        first_call = [True]

        def gated_latest(*args, **kwargs):
            if first_call[0]:
                first_call[0] = False
                entered.set()
                if not release.wait(10):
                    raise RuntimeError('latest gate timed out')
            return original_latest(*args, **kwargs)

        events, errors = [], []
        done = threading.Event()
        self.addCleanup(release.set)
        with patch.object(self.folders, '_latest', side_effect=gated_latest):
            thread = self.stream_thread(self.stream_body(limit='12'), events, errors, done)
            self.assertTrue(entered.wait(5), 'stream did not pause before the latest check')
            before_release = list(events)
            self.assertFalse(release.is_set())
            flattened = self.item_keys(before_release)
            expected = [str(path.relative_to(self.output)).replace('\\', '/')
                        for path in sorted(paths, key=lambda p: p.stat().st_mtime, reverse=True)]
            self.assertEqual([key[1] for key in flattened], expected[:12])
            release.set()
            thread.join(10)
            self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        page = events[-1]['page']
        self.assertEqual(page['snapshot'], snapshot)
        self.assertEqual([item['relative'] for item in page['items']], expected[:12])

    def test_expired_snapshot_only_seeds_validated_hints(self):
        paths = self.make_images(6)
        old = self.get('list', kind='image', limit=48)['snapshot']
        with self.folders._store() as (db, _):
            with sqlite_util.immediate_tx(db):
                db.execute('UPDATE gallery_snapshots SET expires_ns=0 WHERE snapshot_id=?', (old,))
        events = self.stream_sync(limit='12')
        packets = [event for event in events if event.get('items')]
        self.assertEqual(len(self.item_keys(packets)), len(paths))
        page = events[-1]['page']
        self.assertNotEqual(page['snapshot'], old)
        self.assertEqual(page['count'], len(paths))
        with self.folders._store() as (db, _):
            self.assertIsNone(db.execute('SELECT 1 FROM gallery_snapshots WHERE snapshot_id=?', (old,)).fetchone())
            self.assertIsNone(db.execute('SELECT 1 FROM gallery_totals WHERE snapshot_id=?', (old,)).fetchone())

    def test_stale_deleted_and_hardlinked_files_never_seed_or_return(self):
        paths = [self.output / name for name in
                 ('kept.png', 'modified.png', 'deleted.png', 'hardlinked.png')]
        for index, path in enumerate(paths):
            picture(path, 'teal')
            os.utime(path, (1_700_000_000 + index, 1_700_000_000 + index))
        initial = self.get('list', kind='image', limit=48)
        before = {row['relative']: row for row in initial['items']}
        picture(paths[1], 'red')
        os.utime(paths[1], (1_700_000_100, 1_700_000_100))
        paths[2].unlink()
        outside = self.base / 'outside-link.png'
        os.link(paths[3], outside)
        try:
            events = self.stream_sync(limit='12')
            self.assertTrue(paths[3].is_file() and outside.is_file())
            packets = [event for event in events if event.get('items')]
            emitted = self.item_keys(packets)
            self.assertEqual(len(emitted), len(set(emitted)))
            relative = {key[1] for key in emitted}
            self.assertEqual(relative, {'kept.png', 'modified.png'})
            self.assertNotIn('deleted.png', relative)
            self.assertNotIn('hardlinked.png', relative)
            modified = next(row for row in emitted if row[1] == 'modified.png')
            self.assertNotEqual(modified[2], before['modified.png']['version'])
            kept = next(row for row in emitted if row[1] == 'kept.png')
            self.assertEqual(kept[2], before['kept.png']['version'])
            page = events[-1]['page']
            self.assertEqual(page['count'], 2)
            self.assertEqual({row['relative'] for row in page['items']}, {'kept.png', 'modified.png'})
        finally:
            if outside.exists():
                outside.unlink()

    def test_work_index_recent_images_filters_scope_status_type_and_old_batches(self):
        scope = work_index.output_scope()
        with batch_ledger._ledger() as db:
            for number in range(1, 10):
                db.execute('''INSERT INTO batches(operation_id,batch_id,target,url,created,request_hash,request)
                              VALUES(?,?,?,?,?,?,?)''',
                           (f'op{number}', f'batch{number}', 'instance', 'http://127.0.0.1:8188',
                            float(number), 'hash', '{}'))

            def job(job_id, operation, position, status, outputs, record_scope=scope):
                db.execute('''INSERT INTO jobs(job_id,operation_id,position,workflow,status,graph_hash,outputs)
                              VALUES(?,?,?,?,?,?,?)''',
                           (job_id, operation, position, 'wf', status, 'graph',
                            json.dumps(outputs, ensure_ascii=False)))
                db.execute('INSERT INTO work_records VALUES(?,?,?,?,?)',
                           (job_id, None, None, None, record_scope))

            job('old-good', 'op1', 0, 'completed',
                [{'filename': 'old.png', 'subfolder': '', 'type': 'output', 'kind': 'image'}])
            job('good', 'op9', 0, 'completed',
                [{'filename': 'good.png', 'subfolder': '', 'type': 'output', 'kind': 'image'}])
            job('temporary', 'op9', 1, 'completed',
                [{'filename': 'tmp.png', 'subfolder': '', 'type': 'temp', 'kind': 'image'}])
            job('video', 'op9', 2, 'completed',
                [{'filename': 'vid.mp4', 'subfolder': '', 'type': 'output', 'kind': 'video'}])
            job('failed', 'op9', 3, 'failed',
                [{'filename': 'failed.png', 'subfolder': '', 'type': 'output', 'kind': 'image'}])
            job('other-scope', 'op9', 4, 'completed',
                [{'filename': 'other.png', 'subfolder': '', 'type': 'output', 'kind': 'image'}],
                record_scope='another-scope')
            db.commit()
            self.assertEqual(work_index.recent_images(db, scope), ['good.png'])

        good = self.output / 'good.png'
        picture(good, 'navy')
        os.utime(good, (1_700_000_200, 1_700_000_200))
        events = self.stream_sync(limit='12')
        first = next(event for event in events if event.get('items'))
        self.assertEqual(first['items'][0]['relative'], 'good.png')
        self.assertEqual(events[-1]['page']['items'][0]['relative'], 'good.png')

    def test_recent_body_validation_session_binding_and_concurrency_cap(self):
        base = self.stream_body()

        def opened(body, *, role='admin', remote='127.0.0.1', browser=True):
            with plugins.request_context(role, remote,
                                         browser_check=(lambda: 'tag') if browser else None):
                return plugins.call_route(self.routes['POST', 'recent'], {}, body)

        invalid = []
        for change in ({'instance': ''}, {'scope': 0}, {'kind': 'json'}, {'offset': '-1'},
                       {'limit': '201'}, {'index_batch': '65'}, {'extra': '1'}):
            body = dict(base, **change)
            if change.get('instance') == '':
                body.pop('instance')
            invalid.append(body)
        for body in invalid:
            with self.subTest(body=body), self.assertRaises(CliError) as found:
                opened(body)
            self.assertEqual(found.exception.code, 'bad_param')

        with self.assertRaises(CliError) as found:
            opened(base, role='viewer')
        self.assertEqual(found.exception.code, 'forbidden')
        with self.assertRaises(CliError) as found:
            opened(base, remote='192.0.2.5')
        self.assertEqual(found.exception.code, 'forbidden')

        no_browser = opened(base, browser=False)
        with self.assertRaises(CliError) as found:
            no_browser(lambda event: None)
        self.assertEqual(found.exception.code, 'unauthorized')

        mismatch = opened(dict(base, instance='wrong-instance'))
        with self.assertRaises(CliError) as found:
            mismatch(lambda event: None)
        self.assertEqual(found.exception.code, 'stale_root')

        started = threading.Event()
        count_lock = threading.Lock()
        started_count = [0]
        release = threading.Event()
        errors, events = [], []
        self.addCleanup(release.set)

        def held(params, emit, retired):
            with count_lock:
                started_count[0] += 1
                if started_count[0] == 2:
                    started.set()
            if not release.wait(10):
                raise RuntimeError('stream cap gate timed out')

        with patch.object(self.recent, '_stream', side_effect=held):
            workers = []
            for _ in range(2):
                body = self.stream_body()
                worker = threading.Thread(
                    target=lambda body=body: self._run_held_stream(body, errors), daemon=True)
                worker.start()
                workers.append(worker)
            self.assertTrue(started.wait(5))
            with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: 'tag'):
                third = plugins.call_route(self.routes['POST', 'recent'], {}, self.stream_body())
                with self.assertRaises(CliError) as found:
                    third(lambda event: events.append(event))
            self.assertEqual(found.exception.code, 'busy')
            release.set()
            for worker in workers:
                worker.join(10)
                self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(started_count[0], 2)

    def _run_held_stream(self, body, errors):
        try:
            with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: 'tag'):
                produce = plugins.call_route(self.routes['POST', 'recent'], {}, body)
                produce(lambda event: None)
        except BaseException as exc:
            errors.append(exc)

    def test_thumbnail_cache_reuses_and_protects_invalidated_entries(self):
        source = self.output / 'cache.png'
        picture(source, 'teal')
        item = self.get('list', kind='image')['items'][0]
        old_key = reference(item)
        with patch.object(self.shelf, '_make_webp', wraps=self.shelf._make_webp) as encode:
            first = self.get('thumb', **old_key, size='320')
            self.assertEqual((first[0], first[1]['Content-Type']), (200, 'image/webp'))
            self.assertEqual(encode.call_count, 1)
            second = self.get('thumb', **old_key, size='320')
            self.assertEqual(second[2], first[2])
            self.assertEqual(encode.call_count, 1)

            picture(source, 'red')
            os.utime(source, (1_700_000_500, 1_700_000_500))
            with self.assertRaises(CliError) as changed:
                self.get('thumb', **old_key, size='320')
            self.assertEqual(changed.exception.code, 'version_conflict')
            self.assertTrue(source.is_file())

            fresh = self.get('list', kind='image')['items'][0]
            new_key = reference(fresh)
            self.assertNotEqual(new_key['version'], old_key['version'])
            current = self.get('thumb', **new_key, size='320')
            self.assertEqual(current[0], 200)
            self.assertEqual(encode.call_count, 2)
            self.assertEqual(self.shelf.preview_usage()['entries'], 2)

            outside = self.base / 'outside-link.png'
            os.link(source, outside)
            try:
                with self.assertRaises(CliError) as linked:
                    self.get('thumb', **new_key, size='320')
                self.assertEqual(linked.exception.code, 'path_denied')
                self.assertTrue(source.is_file() and outside.is_file())
                self.assertEqual(self.shelf.clear_previews()['removed_bytes'], 0)
                self.assertEqual(self.shelf.preview_usage()['entries'], 2)
            finally:
                if outside.exists():
                    outside.unlink()

            restored = self.get('thumb', **new_key, size='320')
            self.assertEqual(restored[2], current[2])
            self.assertEqual(encode.call_count, 2)
            cleaned = self.shelf.clear_previews()
            self.assertEqual(cleaned['removed_bytes'], len(current[2]))
            self.assertEqual(cleaned['entries'], 1)

    def test_thumbnail_cache_hit_rechecks_original_read_access(self):
        source = self.output / 'permission.png'
        picture(source, 'navy')
        item = self.get('list', kind='image')['items'][0]
        key = reference(item)
        original_bytes = source.read_bytes()
        with patch.object(self.shelf, '_make_webp', wraps=self.shelf._make_webp) as encode:
            cached = self.get('thumb', **key, size='320')
            self.assertEqual(cached[0], 200)
            self.assertEqual(encode.call_count, 1)
            target = os.path.normcase(str(source.resolve()))
            original_open = Path.open

            def denied(path, *args, **kwargs):
                if os.path.normcase(str(path.resolve())) == target:
                    raise PermissionError('synthetic read denial')
                return original_open(path, *args, **kwargs)

            with patch.object(Path, 'open', denied):
                with self.assertRaises(CliError) as found:
                    self.get('thumb', **key, size='320')
            self.assertEqual(found.exception.code, 'gallery_io')
            self.assertEqual(source.read_bytes(), original_bytes)
            self.assertEqual(self.get('thumb', **key, size='320')[2], cached[2])
            self.assertEqual(encode.call_count, 1)

    def test_gallery_totals_and_sparse_counts_follow_mixed_kinds_and_manual_overrides(self):
        names = ('known.png', 'plain.png', 'manual.png', 'cleared.png', 'late.png')
        base = 1_700_010_000
        novel_picture(self.output / 'known.png', 'known positive')
        picture(self.output / 'plain.png', 'orange')
        picture(self.output / 'manual.png', 'navy')
        novel_picture(self.output / 'cleared.png', 'will be manually cleared')
        picture(self.output / 'late.png', 'teal')
        for index, name in enumerate(names):
            os.utime(self.output / name, (base + index, base + index))
        (self.output / 'clip.mp4').write_bytes(b'not a real video')
        (self.output / 'source.json').write_text(json.dumps(
            {'positive': 'json prompt', 'negative': 'json negative', 'settings': {}}), encoding='utf-8')
        (self.output / 'empty.json').write_text('{}', encoding='utf-8')

        initial = self.get('list', kind='image', snapshot='', index_batch=0, limit=50)
        snapshot = initial['snapshot']
        self.assertEqual((initial['count'], initial['pending'], len(initial['items'])), (5, 5, 5))
        rows = {item['relative']: item for item in initial['items']}
        with self.folders._store() as (db, _):
            totals = db.execute('SELECT images,videos,sidecars FROM gallery_totals WHERE snapshot_id=?',
                                (snapshot,)).fetchone()
        self.assertEqual(tuple(totals), (5, 1, 2))

        known = self.get('detail', **reference(rows['known.png']))
        plain = self.get('detail', **reference(rows['plain.png']))
        self.assertFalse(known['metadata_pending'])
        self.assertFalse(plain['metadata_pending'])
        self.assertEqual((known['source'], plain['source']), ('novelai', ''))

        with patch.object(self.shelf, '_sparse_counts', wraps=self.shelf._sparse_counts) as sparse:
            pending = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                               missing='pending', limit=50)
            self.assertEqual((pending['count'], pending['pending'], len(pending['items'])), (3, 3, 3))
            self.assertTrue(all(item['relative'] not in {'known.png', 'plain.png'} for item in pending['items']))
            unrecognized = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                                    missing='unrecognized', limit=50)
            self.assertEqual((unrecognized['count'], [item['relative'] for item in unrecognized['items']]),
                             (1, ['plain.png']))
            missing = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                               missing='positive', limit=50)
            self.assertEqual((missing['count'], [item['relative'] for item in missing['items']]),
                             (1, ['plain.png']))

            json_page = self.get('list', kind='json', snapshot=snapshot, index_batch=64, limit=50)
            self.assertEqual((json_page['count'], [item['relative'] for item in json_page['items']]),
                             (1, ['source.json']))
            mixed = self.get('list', snapshot=snapshot, index_batch=0, limit=50)
            self.assertEqual(mixed['count'], 7)
            self.assertEqual({item['relative'] for item in mixed['items']},
                             {*names, 'clip.mp4', 'source.json'})
        self.assertGreaterEqual(sparse.call_count, 4)

        self.post('edit', **reference(rows['plain.png']), positive='manual rescue')
        self.assertEqual(self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                                  missing='positive', limit=50)['count'], 0)
        self.assertEqual(self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                                  missing='unrecognized', limit=50)['count'], 1)
        self.assertEqual(self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                                  missing='pending', limit=50)['count'], 3)

        self.post('edit', **reference(rows['known.png']), positive='')
        cleared = self.get('detail', **reference(rows['known.png']))
        self.assertEqual((cleared['positive'], cleared['missing_positive'], cleared['manual']['positive']),
                         ('', True, ''))
        missing = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                           missing='positive', limit=50)
        self.assertEqual((missing['count'], [item['relative'] for item in missing['items']]),
                         (1, ['known.png']))
        self.assertEqual(self.get('list', snapshot=snapshot, index_batch=0, missing='positive',
                                  limit=50)['count'], 1)
        self.assertEqual(self.get('list', snapshot=snapshot, index_batch=0, missing='unrecognized',
                                  limit=50)['count'], 1)

    def test_legacy_snapshot_without_totals_and_old_schema_migration_fallback(self):
        for index in range(3):
            picture(self.output / f'f{index}.png', ('teal', 'orange', 'navy')[index])
        (self.output / 'clip.mp4').write_bytes(b'video')
        (self.output / 'recipe.json').write_text(json.dumps(
            {'positive': 'sidecar', 'negative': '', 'settings': {}}), encoding='utf-8')
        initial = self.get('list', kind='image', snapshot='', index_batch=0, limit=50)
        snapshot = initial['snapshot']
        self.assertEqual(initial['count'], 3)
        with self.folders._store() as (db, _):
            with sqlite_util.immediate_tx(db):
                self.assertEqual(db.execute('DELETE FROM gallery_totals WHERE snapshot_id=?',
                                            (snapshot,)).rowcount, 1)

        image_page = self.get('list', kind='image', snapshot=snapshot, index_batch=0, limit=50)
        self.assertEqual((image_page['count'], image_page['pending'], len(image_page['items'])), (3, 3, 3))
        video_page = self.get('list', kind='video', snapshot=snapshot, index_batch=0, limit=50)
        self.assertEqual((video_page['count'], video_page['pending']), (1, 1))
        default_page = self.get('list', snapshot=snapshot, index_batch=0, limit=50)
        self.assertEqual(default_page['count'], 4)

        database = config.state_dir('gallery') / 'folders.sqlite3'
        with closing(sqlite3.connect(database)) as raw:
            raw.execute('DROP TABLE gallery_totals')
            raw.commit()
        sqlite_util.forget_schema(database)
        migrated = self.get('list', kind='image', snapshot=snapshot, index_batch=0, limit=50)
        self.assertEqual((migrated['count'], migrated['pending'], len(migrated['items'])), (3, 3, 3))
        with self.folders._store() as (db, _):
            table = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gallery_totals'").fetchone()
            row = db.execute('SELECT 1 FROM gallery_totals WHERE snapshot_id=?', (snapshot,)).fetchone()
        self.assertIsNotNone(table)
        self.assertIsNone(row)

    def test_unreadable_changed_and_removed_rows_leave_holes_without_blocking_pages(self):
        paths = []
        for index in range(5):
            path = self.output / f'f{index:02}.png'
            picture(path, ('teal', 'orange', 'navy')[index % 3])
            os.utime(path, (1_700_020_000 + index, 1_700_020_000 + index))
            paths.append(path)
        initial = self.get('list', kind='image', snapshot='', index_batch=0, limit=50)
        snapshot = initial['snapshot']
        old = {item['relative']: item for item in initial['items']}
        scope = initial['items'][0]['scope']
        paths[3].unlink()
        outside = self.base / 'outside-link.png'
        os.link(paths[2], outside)
        picture(paths[1], 'red')
        os.utime(paths[1], (1_700_020_100, 1_700_020_100))
        try:
            first = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                             offset=0, limit=2)
            self.assertEqual([item['relative'] for item in first['items']], ['f04.png'])
            self.assertEqual((first['count'], first['more'], first['next_offset'], first['unavailable']),
                             (5, True, 2, 1))
            target = os.path.normcase(str(paths[1].resolve()))
            original_open = Path.open

            def restricted(path, *args, **kwargs):
                if os.path.normcase(str(path.resolve())) == target:
                    raise PermissionError('synthetic replacement read denial')
                return original_open(path, *args, **kwargs)

            with patch.object(Path, 'open', restricted):
                denied = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                                  offset=first['next_offset'], limit=2)
            self.assertEqual(denied['items'], [])
            self.assertEqual((denied['count'], denied['more'], denied['next_offset'], denied['unavailable']),
                             (5, True, 4, 2))

            second = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                              offset=first['next_offset'], limit=2)
            self.assertEqual(second['items'], [{
                'scope': scope, 'relative': 'f01.png', 'version': old['f01.png']['version'],
                'unavailable': True,
            }])
            self.assertEqual((second['count'], second['more'], second['next_offset'], second['unavailable']),
                             (5, True, 4, 2))

            pool = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                            offset=first['next_offset'], limit=2, image_pool='1')
            self.assertEqual(pool['items'], [])
            self.assertEqual((pool['more'], pool['next_offset'], pool['unavailable']), (True, 4, 2))
            streamed = self.shelf.listing(dict(
                scope='', kind='image', snapshot=snapshot, index_batch='0',
                offset=str(first['next_offset']), limit='2'), streaming=True)
            self.assertEqual(streamed['items'], [])
            self.assertEqual((streamed['more'], streamed['next_offset'], streamed['unavailable']),
                             (True, 4, 2))

            third = self.get('list', kind='image', snapshot=snapshot, index_batch=0,
                             offset=second['next_offset'], limit=2)
            self.assertEqual([item['relative'] for item in third['items']], ['f00.png'])
            self.assertEqual((third['count'], third['more']), (5, False))
            self.assertNotIn('next_offset', third)
            self.assertNotIn('unavailable', third)
            self.assertTrue(paths[1].is_file() and paths[2].is_file() and outside.is_file())
        finally:
            if outside.exists():
                outside.unlink()

    def test_quick_snapshot_detects_only_link_count_change_and_refreshes_without_deleting_source(self):
        paths = []
        for index in range(4):
            path = self.output / f'f{index}.png'
            picture(path, ('teal', 'orange', 'navy')[index % 3])
            os.utime(path, (1_700_030_000 + index, 1_700_030_000 + index))
            paths.append(path)
        initial = self.get('list', kind='image', snapshot='', index_batch=0, limit=50)
        self.assertEqual(initial['count'], 4)
        outside = self.base / 'linked-newest.png'
        os.link(paths[-1], outside)
        try:
            refreshed = self.get('list', kind='image', limit=50, index_batch=0)
            self.assertEqual(refreshed['count'], 3)
            self.assertNotEqual(refreshed['snapshot'], initial['snapshot'])
            self.assertNotIn('f03.png', {item['relative'] for item in refreshed['items']})
            self.assertEqual({item['relative'] for item in refreshed['items']},
                             {'f0.png', 'f1.png', 'f2.png'})
            self.assertTrue(paths[-1].is_file() and outside.is_file())
        finally:
            if outside.exists():
                outside.unlink()

    def _snapshot_expiry(self, snapshot):
        with self.folders._store() as (db, _):
            row = db.execute('SELECT expires_ns FROM gallery_snapshots WHERE snapshot_id=?',
                             (snapshot,)).fetchone()
        self.assertIsNotNone(row)
        # Start one second into the 120 s lifetime, then cross expiry inside the
        # operation so pre-existing remaining-TTL headroom does not hide the case.
        return row[0], {
            'now': row[0] - self.folders._SNAPSHOT_TTL_NS + 1_000_000_000,
            'advanced': False,
        }

    def _scan_expiring(self, expiry, clock):
        if os.name == 'nt':
            original = self.folders._windows_signature

            def scan(*args, **kwargs):
                result = original(*args, **kwargs)
                if not clock['advanced']:
                    clock['advanced'] = True
                    clock['now'] = expiry + 1
                return result

            return patch.object(self.folders, '_windows_signature', scan)
        original = self.folders._tree_entries

        def scan(*args, **kwargs):
            yield from original(*args, **kwargs)
            if not clock['advanced']:
                clock['advanced'] = True
                clock['now'] = expiry + 1

        return patch.object(self.folders, '_tree_entries', scan)

    def test_auto_snapshot_expiry_during_quick_tree_scan_rebuilds(self):
        self.make_images(3)
        first = self.get('list', kind='image', index_batch=0, limit=50)
        expiry, clock = self._snapshot_expiry(first['snapshot'])
        if os.name != 'nt':
            self.skipTest('Windows quick directory signature')
        with patch.object(self.folders.time, 'time_ns', lambda: clock['now']), \
                self._scan_expiring(expiry, clock):
            data = self.get('list', kind='image', index_batch=0, limit=50)
        self.assertTrue(clock['advanced'])
        self.assertNotEqual(data['snapshot'], first['snapshot'])
        self.assertEqual((data['count'], len(data['items'])), (3, 3))

    def test_auto_snapshot_expiry_during_exact_tree_scan_rebuilds(self):
        self.make_images(3)
        first = self.get('list', kind='image', index_batch=0, limit=50)
        expiry, clock = self._snapshot_expiry(first['snapshot'])
        original = self.folders._tree_entries

        def scan(*args, **kwargs):
            yield from original(*args, **kwargs)
            if not clock['advanced']:
                clock['advanced'] = True
                clock['now'] = expiry + 1

        with patch.object(self.folders.time, 'time_ns', lambda: clock['now']), \
                patch.object(self.folders, '_tree_entries', scan):
            data = self.get('list', kind='image', refresh='1', index_batch=0, limit=50)
        self.assertTrue(clock['advanced'])
        self.assertNotEqual(data['snapshot'], first['snapshot'])
        self.assertEqual((data['count'], len(data['items'])), (3, 3))

    def test_auto_snapshot_expiry_during_page_read_retries_once(self):
        self.make_images(3)
        first = self.get('list', kind='image', index_batch=0, limit=50)
        expiry, clock = self._snapshot_expiry(first['snapshot'])
        original = self.shelf._read_page
        calls = [0]

        def read(*args, **kwargs):
            result = original(*args, **kwargs)
            calls[0] += 1
            if calls[0] == 1:
                clock['now'] = expiry + 1
            return result

        with patch.object(self.folders.time, 'time_ns', lambda: clock['now']), \
                patch.object(self.shelf, '_read_page', read):
            data = self.get('list', kind='image', index_batch=0, limit=50)
        self.assertEqual(calls[0], 2)
        self.assertNotEqual(data['snapshot'], first['snapshot'])
        self.assertEqual((data['count'], len(data['items'])), (3, 3))

    def test_explicit_snapshot_expiring_during_read_still_rejects(self):
        self.make_images(2)
        first = self.get('list', kind='image', index_batch=0, limit=50)
        expiry, clock = self._snapshot_expiry(first['snapshot'])
        original = self.shelf._read_page
        calls = [0]

        def read(*args, **kwargs):
            result = original(*args, **kwargs)
            calls[0] += 1
            if calls[0] == 1:
                clock['now'] = expiry + 1
            return result

        with patch.object(self.folders.time, 'time_ns', lambda: clock['now']), \
                patch.object(self.shelf, '_read_page', read):
            with self.assertRaises(CliError) as found:
                self.get('list', kind='image', snapshot=first['snapshot'], index_batch=0, limit=50)
        self.assertEqual(found.exception.code, 'stale')
        self.assertEqual(calls[0], 1, 'explicit snapshots must not retry or rebuild')

    def test_registry_change_during_read_is_not_retried(self):
        self.make_images(3)
        self.get('list', kind='image', index_batch=0, limit=50)
        other = self.base / 'registered-later'
        other.mkdir()
        original = self.shelf._read_page
        calls = [0]

        def read(*args, **kwargs):
            result = original(*args, **kwargs)
            calls[0] += 1
            if calls[0] == 1:
                self.folders.add_source(str(other))
            return result

        with patch.object(self.shelf, '_read_page', read):
            with self.assertRaises(CliError) as found:
                self.get('list', kind='image', index_batch=0, limit=50)
        self.assertEqual(found.exception.code, 'stale')
        self.assertEqual(calls[0], 1, 'registry changes must not trigger a TTL retry')

    def test_registry_change_during_scan_is_not_retried(self):
        self.make_images(2)
        self.get('list', kind='image', index_batch=0, limit=50)
        other = self.base / 'registered-during-scan'
        other.mkdir()
        calls = [0]
        if os.name == 'nt':
            original = self.folders._windows_signature

            def scan(*args, **kwargs):
                result = original(*args, **kwargs)
                calls[0] += 1
                self.folders.add_source(str(other))
                return result
            method = '_windows_signature'
        else:
            original = self.folders._tree_entries

            def scan(*args, **kwargs):
                yield from original(*args, **kwargs)
                calls[0] += 1
                self.folders.add_source(str(other))
            method = '_tree_entries'
        with patch.object(self.folders, method, scan):
            with self.assertRaises(CliError) as found:
                self.get('list', kind='image', index_batch=0, limit=50)
        self.assertEqual(found.exception.code, 'stale')
        self.assertEqual(calls[0], 1, 'a registration change during scan must not be retried')

    def test_complex_filter_recovers_when_auto_snapshot_expires_during_scan(self):
        novel_picture(self.output / 'known.png', 'known positive')
        picture(self.output / 'plain.png', 'orange')
        first = self.get('list', kind='image', index_batch=64, limit=50)
        self.assertEqual(self.get('list', kind='image', snapshot=first['snapshot'],
                                  index_batch=0, missing='positive', limit=50)['count'], 1)
        expiry, clock = self._snapshot_expiry(first['snapshot'])
        with patch.object(self.folders.time, 'time_ns', lambda: clock['now']), \
                self._scan_expiring(expiry, clock):
            data = self.get('list', kind='image', index_batch=0, missing='positive', limit=50)
        self.assertTrue(clock['advanced'])
        self.assertNotEqual(data['snapshot'], first['snapshot'])
        self.assertEqual(data['count'], 1)
        self.assertEqual([item['relative'] for item in data['items']], ['plain.png'])

    def test_stream_recovers_when_auto_snapshot_expires_during_scan(self):
        self.make_images(4)
        first = self.get('list', kind='image', index_batch=0, limit=50)
        expiry, clock = self._snapshot_expiry(first['snapshot'])
        with patch.object(self.folders.time, 'time_ns', lambda: clock['now']), \
                self._scan_expiring(expiry, clock):
            events = self.stream_sync(limit='4')
        self.assertTrue(clock['advanced'])
        page = events[-1]['page']
        self.assertNotEqual(page['snapshot'], first['snapshot'])
        self.assertEqual(page['count'], 4)
        self.assertEqual(page['offset'], 0)

    def test_stream_blocks_and_final_page_carry_exact_version_ratings(self):
        self.make_images(3)
        initial = self.get('list', kind='image', index_batch=0, limit=50)
        target = initial['items'][0]
        self.assertEqual(target['relative'], 'f002.png')
        instance = config.load()['active_instance']
        with patch.object(config, 'state_root', return_value=self.state):
            rated = self.post('batch', action='rate', items=[reference(target)], rating=5, instance=instance)
        self.assertEqual((rated['success'], rated['failed']), (1, 0))
        events = self.stream_sync(limit='3', index_batch='0')
        packets = [item for event in events for item in event.get('items', [])]
        self.assertTrue(packets)
        self.assertTrue(all('rating' in item for item in packets))
        self.assertEqual({item['relative']: item['rating'] for item in packets},
                         {'f000.png': 0, 'f001.png': 0, 'f002.png': 5})
        page = events[-1]['page']
        self.assertEqual({item['relative']: item['rating'] for item in page['items']},
                         {'f000.png': 0, 'f001.png': 0, 'f002.png': 5})


if __name__ == '__main__':
    unittest.main()
