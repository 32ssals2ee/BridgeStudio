"""Synthetic images through the two local plugin routes and the persistent cache."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, ExitStack
import importlib
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT / 'web')]
from agentbridge import config, plugins
from agentbridge.output import CliError
from agentbridge.services import preview_cache

ASSETS = '/api/intake/assets'
PREVIEW = ASSETS + '/preview'
THUMB = '/api/gallery/thumb'


class Previews(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.output = self.base / 'output'
        self.output.mkdir()
        self.frame = self.output / 'image.png'
        Image.new('RGB', (900, 450), 'teal').save(self.frame)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('INTAKE_', 'AGENT_BRIDGE_', 'COMFY'))}
        env.update(AGENT_BRIDGE_HOME=temp.name, AGENT_BRIDGE_ROOT=str(ROOT))
        settings = self.base / 'config.json'
        settings.write_text(json.dumps({'output_dir': str(self.output)}), encoding='utf8')
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.dict(os.environ, env, clear=True))
        stack.enter_context(patch.multiple(config, _data_root=self.base, _active_path=settings, _cache=None))
        contexts = []
        for name in ('gallery', 'intake'):
            ctx, entry = plugins._prepare(ROOT / 'plugins' / name)
            plugins._setup_local(ctx, entry)
            self.addCleanup(plugins._drop_package, ctx._package)
            contexts.append(ctx)
        stack.enter_context(patch.object(plugins, 'discover', return_value=contexts))
        self.routes = {(m, path): handler for m, path, handler in plugins.all_routes()}
        self.shelf = importlib.import_module(contexts[0]._package + '.shelf')
        self.intake = sys.modules[contexts[1]._package]
        self.previews = importlib.import_module(self.intake.__name__ + '.intake_core.asset_previews')
        self.resources = self.intake.api.resources
        stack.enter_context(plugins.request_context('admin', '127.0.0.1'))
        row, = self.get('/api/gallery/list', kind='image')['items']
        self.gallery = parse_qs(urlsplit(row['thumb']).query)
        self.scope = self.get(ASSETS + '/scope')['scope']
        self.post('scan', scope=self.scope)
        item, = self.get(ASSETS, view='image')['items']
        self.asset = {key: item[key] for key in ('scope', 'resource_id', 'version')}
        self.asset_id = item['id']

    def get(self, route, **params):
        query = {k: v if isinstance(v, list) else [str(v)] for k, v in params.items()}
        return plugins.call_route(self.routes['GET', route], query)

    def post(self, action, **args):
        return plugins.call_route(self.routes['POST', ASSETS], {}, dict(action=action, **args))

    def image(self, path, edge, **params):
        status, headers, raw = self.get(path, **params)
        self.assertEqual((status, headers['Content-Type']), (200, 'image/webp'))
        self.assertIn('private', headers['Cache-Control'])
        with Image.open(io.BytesIO(raw)) as frame:
            self.assertEqual(max(frame.size), edge)
        return raw

    def denied(self, code, route, **query):
        with self.assertRaises(CliError) as found:
            self.get(route, **query)
        self.assertEqual(found.exception.code, code)

    def test_sizes_legacy_and_guards(self):
        for path, ref, legacy, cache in ((THUMB, self.gallery, 420, self.shelf),
                                         (PREVIEW, self.asset, 160, self.previews)):
            self.image(path, legacy, **ref)
            sizes = [self.image(path, edge, size=edge, **ref) for edge in (320, 640)]
            with patch.object(Image, 'open', side_effect=AssertionError('decoded a hit')):
                for edge, expected in zip((320, 640), sizes):
                    self.assertEqual(self.get(path, size=edge, **ref)[2], expected)
            self.assertEqual(cache.preview_usage()['entries'], 3 if path == THUMB else 2)
            for invalid in ('', '160', '420', '+320', ['320', '640']):
                self.denied('bad_param', path, size=invalid, **ref)
            for role, remote in (('viewer', '127.0.0.1'), ('admin', '192.0.2.1')):
                with plugins.request_context(role, remote):
                    self.denied('forbidden', path, size=320, **ref)
        self.image(PREVIEW, 320, id=self.asset_id, scope=self.scope, size=320)
        self.denied('bad_param', PREVIEW, size=320, **{k: v for k, v in self.asset.items() if k != 'scope'})
        self.denied('asset_conflict', PREVIEW, size=320, **dict(self.asset, version='old'))
        self.denied('not_found', PREVIEW, size=320, **dict(self.asset, scope='other'))
        self.denied('asset_conflict', PREVIEW, size=320, id=self.asset_id + 1, **self.asset)
        self.denied('bad_param', PREVIEW, size=320, path='image.png', **self.asset)
        self.post('trash', **self.asset)
        self.denied('not_found', PREVIEW, size=320, **self.asset)
        self.post('restore', **self.asset)
        self.image(PREVIEW, 320, size=320, **self.asset)

    def test_offline_and_only_examples(self):
        micro = self.image(PREVIEW, 160, **self.asset)
        original = self.frame.read_bytes()
        self.image(THUMB, 320, size=320, **self.gallery)
        detail = self.image(PREVIEW, 640, size=640, **self.asset)
        index = self.resources.open_index()
        sample = index.import_text(prompt={'positive': 'example'}, preview=micro)
        saved = index.import_image(original)
        self.assertEqual(saved['id'], self.asset_id)
        self.frame.unlink()
        self.assertEqual(self.image(PREVIEW, 640, size=640, **self.asset), detail)
        self.assertEqual(self.previews.clear_previews()['removed_bytes'], len(detail))
        self.assertEqual(self.shelf.clear_previews()['removed_bytes'], 0)
        self.assertEqual(self.image(PREVIEW, 160, size=640, id=sample['id'], scope=self.scope), micro)
        self.assertEqual(self.image(PREVIEW, 160, **self.asset), micro)
        self.assertEqual(self.get(ASSETS + '/original', **self.asset)[2], original)

    def test_unavailable_external_and_recovery(self):
        micro = self.image(PREVIEW, 160, **self.asset)
        disconnected = self.base / 'disconnected'
        self.output.rename(disconnected)
        self.assertEqual(self.image(PREVIEW, 160, size=640, **self.asset), micro)
        disconnected.rename(self.output)
        detail = self.image(PREVIEW, 640, size=640, **self.asset)
        self.output.rename(disconnected)
        self.assertEqual(self.previews.clear_previews()['removed_bytes'], 0)
        self.assertEqual(self.image(PREVIEW, 640, size=640, **self.asset), detail)
        self.image(PREVIEW, 320, size=320, **self.asset)
        with patch.object(self.previews.thumbs, 'pillow_image', side_effect=ImportError):
            self.assertEqual(self.image(PREVIEW, 160, size=320, **self.asset), micro)
        disconnected.rename(self.output)
        with patch.object(self.resources, '_roots', return_value=[]):
            self.denied('path_denied', PREVIEW, size=640, **self.asset)
        self.assertEqual(self.intake._in_instance(self.previews.clear_previews)()['removed_bytes'], len(detail))
        self.assertEqual(self.image(PREVIEW, 160, **self.asset), micro)

    def test_offline_fallback_rechecks_access_before_returning(self):
        self.output.rename(self.base / 'offline')
        image = self.resources._image

        def switch(*args, **kwargs):
            result = image(*args, **kwargs)
            self.intake.api.update_settings({'asset_index': str(self.base / 'other.db')})
            return result

        with patch.object(self.resources, '_image', side_effect=switch):
            self.denied('not_found', PREVIEW, size=640, **self.asset)

    def test_change_while_waiting_for_a_hit(self):
        self.image(THUMB, 320, size=320, **self.gallery)
        self.image(PREVIEW, 320, size=320, **self.asset)
        fetch = preview_cache.PreviewCache.fetch

        def change(cache, key, create):
            saved = fetch(cache, key, create)
            if key[0] == self.scope:
                self.post('trash', **self.asset)
            else:
                Image.new('RGB', (300, 300), 'navy').save(self.frame)
            return saved

        with patch.object(preview_cache.PreviewCache, 'fetch', change):
            self.denied('not_found', PREVIEW, size=320, **self.asset)
            self.denied('version_conflict', THUMB, size=320, **self.gallery)

    def test_version_changed_between_resolution_and_variant(self):
        index = self.resources.open_index()
        original = index.image_variant(self.asset_id, 'original')
        replacement = dict(original, version='other', sha256='other', original_sha256='other')
        with patch.object(type(index), 'image_variant', return_value=replacement):
            self.denied('asset_conflict', PREVIEW, size=320, **self.asset)

    def test_duplicate_requests_and_switch_during_render(self):
        for path, ref, module, name in ((THUMB, self.gallery, self.shelf, '_make_webp'),
                                        (PREVIEW, self.asset, self.previews, '_encode')):
            def read(_):
                with plugins.request_context('admin', '127.0.0.1'):
                    return self.get(path, size=320, **ref)[2]
            with patch.object(module, name, wraps=getattr(module, name)) as encode:
                with ThreadPoolExecutor(6) as workers:
                    blobs = list(workers.map(read, range(6)))
                self.assertEqual(len(set(blobs)), 1)
                encode.assert_called_once()
        encode = self.previews._encode

        def switch(*args):
            blob = encode(*args)
            self.intake.api.update_settings({'asset_index': str(self.base / 'other.db')})
            return blob

        with patch.object(self.previews, '_encode', side_effect=switch):
            self.denied('not_found', PREVIEW, size=640, **self.asset)
        self.denied('not_found', PREVIEW, size=320, **self.asset)
        self.intake.api.update_settings({'asset_index': ''})
        self.image(PREVIEW, 640, size=640, **self.asset)

    def test_gallery_migration_generation_and_cleanup(self):
        path = config.state_dir('gallery') / 'previews.sqlite3'
        with io.BytesIO() as buffer:
            Image.new('RGB', (420, 210), 'gold').save(buffer, 'WEBP')
            old = buffer.getvalue()
        with closing(sqlite3.connect(path)) as db:
            db.execute('CREATE TABLE previews(scope,relative,version,created,data,PRIMARY KEY(scope,relative))')
            key = [self.gallery[k][0] for k in ('scope', 'relative', 'version')]
            db.execute('INSERT INTO previews VALUES(?,?,?,1,?)', (*key, old))
            db.commit()
        self.assertEqual(self.image(THUMB, 420, **self.gallery), old)
        self.assertEqual(self.shelf.preview_usage()['bytes'], len(old))
        self.assertEqual(self.shelf.clear_previews()['removed_bytes'], len(old))
        self.image(THUMB, 320, size=320, **self.gallery)
        Image.new('RGB', (900, 450), 'red').save(self.frame)
        self.denied('version_conflict', THUMB, size=320, **self.gallery)
        self.denied('asset_conflict', PREVIEW, size=320, **self.asset)
        row, = self.get('/api/gallery/list', kind='image')['items']
        fresh = parse_qs(urlsplit(row['thumb']).query)
        self.assertNotEqual(self.gallery['version'], fresh['version'])
        self.image(THUMB, 320, size=320, **fresh)

    def test_thumb_check_batch_contract_and_source_revocation(self):
        handler = self.routes['POST', '/api/gallery/thumb-check']
        ref = {key: values[0] for key, values in self.gallery.items()}

        def check(items):
            return plugins.call_route(handler, {}, {'items': items})

        self.assertEqual(check([ref]), {'readable': [True]})
        wrong = dict(ref, version='old')
        missing = dict(ref, relative='missing.png')
        self.assertEqual(check([ref, wrong, missing]), {'readable': [True, False, False]})
        for invalid in ([], [ref] * 9, [dict(ref, relative='notes.txt')], [{'bad': 1}]):
            with self.assertRaises(CliError) as caught:
                check(invalid)
            self.assertEqual(caught.exception.code, 'bad_param')

        offline = self.base / 'offline.png'
        self.frame.rename(offline)
        self.assertEqual(check([ref]), {'readable': [False]})
        offline.rename(self.frame)
        self.assertEqual(check([ref]), {'readable': [True]})

    def test_image_without_micro_preview(self):
        frame = self.output / 'second.png'
        Image.new('RGB', (480, 720), 'gold').save(frame)
        saved = self.resources.open_index().import_image(frame)
        params = dict(scope=self.scope, resource_id=saved['resource_id'], version=saved['version'])
        self.denied('not_found', PREVIEW, **params)
        self.image(PREVIEW, 320, size=320, **params)
        self.image(PREVIEW, 640, size=640, **params)
        self.denied('not_found', PREVIEW, **params)


class Storage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)

    def test_cleanup_skips_a_concurrent_hit_and_rejects_unrelated_storage(self):
        key = ('s', 'active', 'v', 320)

        def probe(scope, item, version):
            self.assertEqual(cache.get(key), b'active')
            return True

        cache = preview_cache.PreviewCache(self.base / 'cache.db', probe)
        cache.fetch(key, lambda: b'active')
        self.assertEqual(cache.clear()['removed_bytes'], 0)
        self.assertEqual(cache.get(key), b'active')
        path = self.base / 'index.db'
        with closing(sqlite3.connect(path)) as db:
            db.execute('CREATE TABLE assets(id INTEGER PRIMARY KEY)')
        unrelated = preview_cache.PreviewCache(path, probe)
        with self.assertRaises(CliError) as denied:
            unrelated.clear()
        self.assertEqual(denied.exception.code, 'path_denied')
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("SELECT name FROM sqlite_master").fetchall(), [('assets',)])

    def test_byte_budget_touch_recovery_and_no_overshoot(self):
        path = self.base / 'cache.db'
        cache = preview_cache.PreviewCache(path, lambda _, item, version: item != 'offline')

        def read(item, blob):
            return cache.fetch(('s', item, 'v', 320), lambda: blob)

        with patch.object(preview_cache, 'BUDGET_BYTES', 12):
            read('offline', b'1' * 4)
            read('a', b'2' * 4)
            read('b', b'3' * 4)
            self.assertEqual(read('a', b'wrong'), b'2' * 4)
            read('c', b'4' * 3)
            self.assertEqual(cache.usage()['bytes'], 11)
            self.assertEqual(read('b', b'5'), b'5')
            self.assertEqual(read('a', b'wrong'), b'2' * 4)
            read('too big', b'big' * 5)
            self.assertEqual(cache.usage()['bytes'], 12)
            self.assertEqual(cache.clear()['removed_bytes'], 8)
            self.assertEqual(cache.clear()['removed_bytes'], 0)
            self.assertEqual(read('offline', b'wrong'), b'1' * 4)
            with closing(sqlite3.connect(path)) as db:
                db.execute('''CREATE TRIGGER interrupt BEFORE INSERT ON preview_data
                              BEGIN SELECT RAISE(ABORT,'interrupted'); END''')
                with self.assertRaises(sqlite3.IntegrityError):
                    read('d', b'other')
                self.assertEqual(cache.usage()['bytes'], 4)
                db.execute('DROP TRIGGER interrupt')
            self.assertEqual(read('d', b'other'), b'other')
            self.assertEqual(cache.usage()['bytes'], 9)

    def test_gallery_zero_budget_shares_decode_and_survives_owner_disconnect(self):
        path = self.base / 'shared.sqlite3'
        revoked = threading.Event()
        started = threading.Event()
        release = threading.Event()
        calls = []

        def owner_check():
            if revoked.is_set():
                raise CliError('unauthorized', '预览请求已结束或登录已失效。')

        owner = preview_cache.PreviewCache(path, lambda *_: True, category='gallery', check=owner_check)
        waiter = preview_cache.PreviewCache(path, lambda *_: True, category='gallery', check=lambda: None)
        owner._budget = waiter._budget = lambda: 0

        def create():
            calls.append(1)
            started.set()
            self.assertTrue(release.wait(5))
            return b'shared'

        results = {}

        def run(name, cache):
            try:
                results[name] = cache.fetch(('s', 'same.png', 'v1', 320), create)
            except Exception as error:
                results[name] = error

        first = threading.Thread(target=run, args=('owner', owner))
        first.start()
        self.assertTrue(started.wait(5))
        second = threading.Thread(target=run, args=('waiter', waiter))
        second.start()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with preview_cache._PENDING_LOCK:
                if any(key[0] == path and read.waiters
                       for key, read in preview_cache._PENDING.items()):
                    break
            time.sleep(0.005)
        else:
            self.fail('second request did not join the in-flight gallery read')
        revoked.set()
        release.set()
        first.join(5)
        second.join(5)
        self.assertFalse(first.is_alive() or second.is_alive())
        self.assertEqual(results['waiter'], b'shared')
        self.assertIsInstance(results['owner'], CliError)
        self.assertEqual(results['owner'].code, 'unauthorized')
        self.assertEqual(len(calls), 1)
        self.assertEqual(owner.usage()['bytes'], 0)

    def test_gallery_decoder_waiter_survives_owner_disconnect(self):
        class ObservedSemaphore:
            def __init__(self):
                self.slots = threading.BoundedSemaphore(1)
                self.contended = threading.Event()

            def acquire(self, timeout=None):
                acquired = self.slots.acquire(timeout=timeout)
                if not acquired:
                    self.contended.set()
                return acquired

            def release(self):
                self.slots.release()

        started = threading.Event()
        release = threading.Event()
        revoked = threading.Event()
        decoders = ObservedSemaphore()

        def owner_check():
            if revoked.is_set():
                raise CliError('unauthorized', '预览请求已结束或登录已失效。')

        owner = preview_cache.PreviewCache(
            self.base / 'owner.sqlite3', lambda *_: True, check=owner_check,
        )
        waiter = preview_cache.PreviewCache(
            self.base / 'waiter.sqlite3', lambda *_: True, check=lambda: None,
        )
        results = {}

        def run(name, cache, key, create):
            try:
                results[name] = cache.fetch(key, create)
            except Exception as error:
                results[name] = error

        def create_owner():
            started.set()
            self.assertTrue(release.wait(5))
            return b'owner'

        with patch.object(preview_cache, 'DECODERS', decoders):
            first = threading.Thread(
                target=run, args=('owner', owner, ('s', 'one.png', 'v1', 320), create_owner),
            )
            first.start()
            self.assertTrue(started.wait(5))
            second = threading.Thread(
                target=run, args=('waiter', waiter, ('s', 'two.png', 'v1', 320), lambda: b'waiter'),
            )
            second.start()
            self.assertTrue(decoders.contended.wait(5), 'initialized waiter did not reach the busy decoder')
            revoked.set()
            release.set()
            first.join(5)
            second.join(5)
        self.assertFalse(first.is_alive() or second.is_alive())
        self.assertIsInstance(results['owner'], CliError)
        self.assertEqual(results['owner'].code, 'unauthorized')
        self.assertEqual(results['waiter'], b'waiter')

    def test_gallery_legacy_cache_migrates_and_hits_batch_lru_writes(self):
        path = self.base / 'legacy.sqlite3'
        blob = b'legacy-webp'
        legacy = preview_cache.PreviewCache(path, lambda *_: True)
        legacy._budget = lambda: 4096
        self.assertEqual(legacy.fetch(('s', 'old.png', 'v1', 320), lambda: blob), blob)
        with closing(sqlite3.connect(path)) as db:
            columns = {row[1] for row in db.execute("PRAGMA table_info(preview_total)")}
            self.assertNotIn('touch_until_ns', columns)

        cache = preview_cache.PreviewCache(path, lambda *_: True, category='gallery')
        cache._budget = lambda: 4096
        self.assertEqual(cache.usage()['entries'], 1)
        self.assertEqual(cache.get(('s', 'old.png', 'v1', 320)), blob)
        with closing(sqlite3.connect(path)) as db:
            columns = {row[1]: row for row in db.execute("PRAGMA table_info(preview_total)")}
            self.assertIn('touch_until_ns', columns)
            self.assertEqual(columns['touch_until_ns'][4], '0')
            self.assertEqual(db.execute("SELECT bytes FROM preview_total").fetchone()[0], len(blob))
            self.assertEqual(db.execute("SELECT count(*) FROM preview_data").fetchone()[0], 1)
        watcher = sqlite3.connect(path)
        self.addCleanup(watcher.close)
        before = watcher.execute("PRAGMA data_version").fetchone()[0]
        raw = watcher.execute("SELECT used_ns FROM preview_entries WHERE item='old.png'").fetchone()[0]
        for _ in range(5):
            self.assertEqual(cache.fetch(('s', 'old.png', 'v1', 320), lambda: b'wrong'), blob)
        self.assertEqual(watcher.execute("PRAGMA data_version").fetchone()[0], before)
        self.assertEqual(
            watcher.execute("SELECT used_ns FROM preview_entries WHERE item='old.png'").fetchone()[0], raw,
        )
        cache.cleanup_plan()
        self.assertNotEqual(watcher.execute("PRAGMA data_version").fetchone()[0], before)
        self.assertGreater(
            watcher.execute("SELECT used_ns FROM preview_entries WHERE item='old.png'").fetchone()[0], raw,
        )

    def test_gallery_multithread_startup_and_cleanup_plan_invalidation(self):
        path = self.base / 'parallel.sqlite3'
        barrier = threading.Barrier(10)

        def start(index):
            cache = preview_cache.PreviewCache(path, lambda *_: True, category='gallery')
            cache._budget = lambda: 8192
            barrier.wait(5)
            key = ('s', f'item-{index}.png', 'v1', 320)
            return cache.fetch(key, lambda: b'x' * 64), cache

        with ThreadPoolExecutor(max_workers=10) as workers:
            results = list(workers.map(start, range(10)))
        cache = results[0][1]
        keys = [('s', f'item-{index}.png', 'v1', 320) for index in range(10)]
        usage = cache.usage()
        self.assertEqual((usage['entries'], usage['bytes'], usage['budget_bytes']), (10, 640, 8192))
        plan = cache.cleanup_plan()
        self.assertEqual(
            (plan['entries'], plan['bytes'], plan['protected_entries']), (10, 640, 0),
        )

        def hit(key):
            return cache.get(key)

        with ThreadPoolExecutor(max_workers=10) as workers:
            self.assertEqual(list(workers.map(hit, keys)), [b'x' * 64] * 10)
        with self.assertRaises(CliError) as stale:
            cache.clear_checked(plan['revision'], lambda: None)
        self.assertEqual(stale.exception.code, 'version_conflict')
        self.assertEqual(cache.usage()['entries'], 10)


if __name__ == '__main__':
    unittest.main()
