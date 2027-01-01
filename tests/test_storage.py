"""Storage plans against isolated gallery and intake instances, with real host routes."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from http.server import HTTPServer
from importlib import import_module
import json
from pathlib import Path
import sqlite3
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_previews
from agentbridge import config, plugins
from agentbridge.output import CliError
from agentbridge.services import storage

ROUTE = '/api/gallery/storage'


class Space(unittest.TestCase):
    setUp = test_previews.Previews.setUp
    get = test_previews.Previews.get
    post = test_previews.Previews.post

    def manage(self, action, **fields):
        fields.setdefault('revision', storage.snapshot()['revision'])
        return plugins.call_route(self.routes['POST', ROUTE], {}, dict(action=action, **fields))

    def reject(self, code, action, **fields):
        with self.assertRaises(CliError) as result:
            self.manage(action, **fields)
        self.assertEqual(result.exception.code, code)

    def test_host_routes_panel_and_local_admin(self):
        import server
        http = HTTPServer(('127.0.0.1', 0), server.Handler)
        thread = threading.Thread(target=http.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(http.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(http.shutdown)
        session = server._new_session('admin')
        self.addCleanup(server._revoke_session, session)
        origin = 'http://127.0.0.1:' + str(http.server_port)

        def request(path, status=200, body=None, **extra):
            headers = {'Origin': origin, 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session}
            with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
                client.request('GET' if body is None else 'POST', path,
                               None if body is None else json.dumps(body), {**headers, **extra})
                response = client.getresponse()
                raw = response.read()
                self.assertEqual(response.status, status, raw[:200])
                if status == 200 and path == ROUTE:
                    self.assertIn('no-store', response.getheader('Cache-Control'))
                    return json.loads(raw)['data']
                return raw

        self.assertIn('gallery', {panel['id'] for panel in plugins.panels()})
        self.assertIn(b'storage.js', request('/plugin/gallery/'))
        self.assertIn(ROUTE.encode(), request('/plugin/gallery/storage.js'))
        data = request(ROUTE)
        doc = dict(action='budgets', revision=data['revision'], budgets=data['budgets'])
        request(ROUTE, 403, doc, Origin='http://example.invalid')
        request(ROUTE, body=doc)
        request(ROUTE, 409, doc)
        for role, remote in [('admin', '192.0.2.1'), ('viewer', '127.0.0.1')]:
            with plugins.request_context(role, remote):
                with self.assertRaises(CliError) as error:
                    self.get(ROUTE)
                self.assertEqual(error.exception.code, 'forbidden')
                self.reject('forbidden', 'plan', category='gallery')

    def test_thumbnail_routes_keep_legacy_admin_get_and_browser_only_post(self):
        import server
        http = HTTPServer(('127.0.0.1', 0), server.Handler)
        thread = threading.Thread(target=http.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(http.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(http.shutdown)
        session = server._new_session('admin')
        self.addCleanup(server._revoke_session, session)
        origin = 'http://127.0.0.1:' + str(http.server_port)
        cookie = server._cookie_header(session).split(';', 1)[0]
        ref = {key: values[0] for key, values in self.gallery.items()}
        payload = json.dumps({'items': [ref]}).encode('utf-8')

        with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
            client.request(
                'GET', test_previews.THUMB + '?' + urlencode(dict(ref, size=320)),
                headers={'Authorization': 'Bearer ' + session, 'Sec-Fetch-Site': 'same-origin'},
            )
            response = client.getresponse()
            body = response.read()
            self.assertEqual(response.status, 200, body[:200])
            self.assertEqual(body[:4], b'RIFF')
            self.assertEqual(response.getheader('Content-Type'), 'image/webp')

        with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
            client.request(
                'POST', '/api/gallery/thumb-check', payload,
                {'Authorization': 'Bearer ' + session, 'Origin': origin,
                 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json'},
            )
            response = client.getresponse()
            response.read()
            self.assertEqual(response.status, 403, 'browser-only POST must reject bearer auth')

        with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
            client.request(
                'POST', '/api/gallery/thumb-check', payload,
                {'Cookie': cookie, 'Origin': origin, 'Sec-Fetch-Site': 'same-origin',
                 'Content-Type': 'application/json'},
            )
            response = client.getresponse()
            body = response.read()
            self.assertEqual(response.status, 200, body[:200])
            self.assertEqual(json.loads(body)['data'], {'readable': [True]})

        server._revoke_session(session)
        with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
            client.request(
                'POST', '/api/gallery/thumb-check', payload,
                {'Cookie': cookie, 'Origin': origin, 'Sec-Fetch-Site': 'same-origin',
                 'Content-Type': 'application/json'},
            )
            response = client.getresponse()
            body = response.read()
            self.assertEqual(response.status, 401, body[:200])

    def test_categories_and_content_not_filenames(self):
        root = config.state_dir('plugin_data/sample')
        (root / 'keep.txt').write_bytes(b'keep')
        (self.output / 'copy.png').write_bytes(self.frame.read_bytes())
        info = self.get(ROUTE)
        rows = {r['key']:r for r in info['categories']}
        self.assertTrue({'external','managed','examples','index','gallery','assets','ai','plugins',
                         'trash'} <= rows.keys())
        self.assertNotIn('training', rows)
        self.assertEqual(rows['external']['bytes'], self.frame.stat().st_size)
        self.assertEqual(rows['media']['bytes'], 2 * self.frame.stat().st_size)
        self.assertEqual(rows['managed']['bytes'], 0)
        self.assertGreater(rows['examples']['bytes'], 0)
        self.assertGreater(rows['index']['bytes'], 0)
        self.assertGreaterEqual(rows['plugins']['bytes'], 4)
        self.assertGreater(info['drives'][0]['total'], 0)
        result = self.manage('duplicates')
        self.assertEqual(result['scanned'], 2)  # one source is also linked by intake
        group, = result['groups']
        self.assertEqual(group['digest'], self.asset['version'])
        self.assertEqual(len(group['items']), 2)
        self.assertEqual((root / 'keep.txt').read_bytes(), b'keep')
        with patch.object(plugins, 'discover', return_value=plugins.discover()[:1]):
            missing = self.get(ROUTE)
            self.assertIsNone(missing['locations'])
            self.assertIsNone(missing['categories'][0]['bytes'])
            self.reject('not_found', 'plan', category='assets')

    def test_training_cleanup_rechecks_provider_session_and_activity(self):
        instance = storage.snapshot()['instance']
        state = dict(instance=instance, active=False)
        usage = dict(bytes=80, entries=3, reclaimable=60, revision='training-version')
        calls = []
        service = {'label': '训练临时文件', 'usage': 'training.usage', 'status': 'training.status', 'clear': 'clear'}
        manifest = {'id': 'training', 'panel': {'storage': service}}
        ctx = plugins.PluginContext('training', self.base, manifest, permissions_decl={'fs': ['read', 'write']})
        ctx._worker = SimpleNamespace(panel=True, closed=False)
        ctx.register_capability('training.usage', lambda: usage, admin_only=True, scope='local')
        ctx.register_capability('training.status', lambda: state, admin_only=True, scope='local')

        def clear(query, body):
            calls.append(body)
            if usage['revision'] == 'interrupted':
                raise CliError('unavailable', '清理中断，请重新核对。')
            if body['revision'] != usage['revision']:
                raise CliError('conflict', '缓存已变化。')
            return dict(bytes=20, entries=1, reclaimable=0, revision='next')

        clear.local_browser_only = True
        ctx.register_route('POST', '/api/training/clear', clear)
        providers = plugins.discover()
        providers.append(ctx)

        def row():
            return next(item for item in self.get(ROUTE)['categories'] if item['key'] == 'training')

        def preview():
            plan = self.manage('plan', category='training')
            self.assertEqual(plan['bytes'], 60)
            return dict(category='training', plan=plan['plan'], confirm=True)

        self.assertTrue(row()['can_clean'])
        fields = preview()
        self.reject('bad_param', 'clear', **dict(fields, confirm=1))
        state['active'] = True
        self.assertFalse(row()['can_clean'])
        self.reject('busy', 'clear', **fields)
        state['active'] = False
        self.reject('version_conflict', 'clear', **fields)
        fields = preview()
        ctx.permissions['fs'].remove('write')
        self.assertFalse(row()['can_clean'])
        self.reject('permission_denied', 'clear', **fields)
        ctx.permissions['fs'].append('write')
        fields = preview()
        with patch.object(plugins, 'browser_session_revoked', return_value=True):
            self.reject('forbidden', 'clear', **fields)
        fields = preview()
        providers.remove(ctx)
        self.reject('bad_param', 'clear', **fields)
        providers.append(ctx)
        fields = preview()
        with patch.object(storage.time, 'monotonic', return_value=10**12):
            self.reject('version_conflict', 'clear', **fields)
        fields = preview()
        state['instance'] = 'other'
        self.reject('version_conflict', 'clear', **fields)
        state['instance'] = instance
        self.assertEqual(calls, [])
        fields = preview()
        usage['revision'] = 'changed'
        self.reject('conflict', 'clear', **fields)
        self.assertEqual(calls, [dict(instance=instance, confirm=True, revision='training-version')])
        usage['revision'] = 'interrupted'
        fields = preview()
        self.reject('unavailable', 'clear', **fields)
        self.reject('version_conflict', 'clear', **fields)
        usage['revision'] = 'recovered'
        fields = preview()
        self.assertEqual(self.manage('clear', **fields)['removed_bytes'], 60)
        self.reject('version_conflict', 'clear', **fields)
        self.assertEqual([call['revision'] for call in calls], ['training-version', 'interrupted', 'recovered'])
        usage['reclaimable'] = 0
        self.assertIsNone(self.manage('plan', category='training')['plan'])
        usage.pop('revision')
        self.assertIsNone(row()['bytes'])

    def test_ai_cleanup_delegates_only_to_registered_owner(self):
        owner = SimpleNamespace(usage=lambda: dict(entries=3, bytes=60, database_bytes=8192, budget_bytes=1024))
        with patch.dict(sys.modules, {'agentbridge.services.ai_cache': owner}):
            cache = self.get(ROUTE)['caches'][-1]
            self.assertEqual((cache['key'], cache['bytes'], cache['can_clean']), ('ai', 60, False))
            self.reject('not_found', 'plan', category='ai')
            owner.cleanup_plan = lambda: dict(entries=2, bytes=40, revision='owner-generation')
            owner.clear_checked = Mock(return_value=dict(removed_bytes=40))
            preview = self.manage('plan', category='ai')
            self.assertEqual(preview['bytes'], 40)
            result = self.manage('clear', category='ai', plan=preview['plan'], confirm=True)
            self.assertEqual(result['removed_bytes'], 40)
            owner.clear_checked.assert_called_once_with('owner-generation')

    def test_budgets_durable_isolated_and_serialized(self):
        origin = self.get(ROUTE)
        before = origin['revision']
        values = dict(origin['budgets'], gallery_bytes=0, assets_bytes=0, index_batch=7, trash_days=2)
        for changes in [dict(index_batch=True), dict(ai_bytes=1), dict(trash_days=0), dict(extra=1)]:
            self.reject('bad_param', 'budgets', budgets=dict(values, **changes))
        with patch.object(storage, 'atomic_write_json', side_effect=OSError('interrupted')):
            self.reject('gallery_io', 'budgets', budgets=values)
        self.assertEqual(self.get(ROUTE)['revision'], before)

        def write(_):
            with plugins.request_context('admin', '127.0.0.1'):
                try:
                    self.manage('budgets', budgets=values, revision=before)
                except CliError as exc:
                    return exc.code
                return 'saved'

        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(pool.map(write, range(2)), ['saved', 'version_conflict'])
        self.assertEqual(storage.budgets(), values)
        self.assertEqual(storage.ai_cache_path(), config.state_root() / 'ai-cache.sqlite3')
        first = storage.snapshot()['revision']
        with patch.object(config, 'load', return_value=dict(config.load(), active_instance='other')):
            self.assertEqual(storage.budgets(), storage.DEFAULTS)
            self.reject('version_conflict', 'budgets', budgets=values, revision=first)
        self.get(test_previews.THUMB, size=320, **self.gallery)
        self.get(test_previews.PREVIEW, size=320, **self.asset)
        for cache in self.get(ROUTE)['caches'][:2]:
            self.assertEqual((cache['entries'], cache['budget_bytes']), (0, 0))

    def test_confirmation_expiry_changed_source_and_touch(self):
        raw = self.get(test_previews.THUMB, size=320, **self.gallery)[2]
        self.reject('bad_param', 'plan', category='trash')
        self.reject('bad_param', 'plan', category='gallery', path=str(self.frame))
        def preview():
            result = self.manage('plan', category='gallery')
            self.assertEqual((result['entries'], result['bytes']), (1, len(raw)))
            return dict(category='gallery', plan=result['plan'], confirm=True)
        plan = preview()
        self.reject('bad_param', 'clear', **dict(plan, confirm=1))
        self.reject('version_conflict', 'clear', **dict(plan, category='assets'))
        plan = preview()
        with patch.object(storage.time, 'monotonic', return_value=10**12):
            self.reject('version_conflict', 'clear', **plan)
        plan = preview()
        self.get(test_previews.THUMB, size=320, **self.gallery)
        self.reject('version_conflict', 'clear', **plan)
        plan = preview()
        self.output.rename(self.base / 'offline')
        self.reject('version_conflict', 'clear', **plan)
        self.assertEqual(self.manage('plan', category='gallery')['protected_entries'], 1)
        self.assertEqual(self.shelf.preview_usage()['bytes'], len(raw))
        self.assertFalse(self.output.exists())

    def test_hit_during_confirmation_invalidates_entire_plan(self):
        raw = self.get(test_previews.THUMB, size=320, **self.gallery)[2]
        cache = self.shelf._previews(self.shelf.folders._home())
        plan = self.manage('plan', category='gallery')
        original_check = cache.rebuildable

        def touch(scope, item, version):
            self.assertEqual(cache.get((scope, item, version, 320)), raw)
            return original_check(scope, item, version)

        cache.rebuildable = touch
        with patch.object(self.shelf, '_previews', return_value=cache):
            self.reject('version_conflict', 'clear', category='gallery', confirm=True, plan=plan['plan'])
        self.assertEqual(cache.usage()['bytes'], len(raw))

    def test_checked_cleanup_rollback_replay_and_protected_content(self):
        original = self.frame.read_bytes()
        ref = {k:v[0] for k,v in self.gallery.items()}
        self.shelf.edit(dict(ref, positive='kept'))
        micro = self.get(test_previews.PREVIEW, **self.asset)[2]
        sample = self.resources.open_index().import_text(prompt={'positive':'kept'}, preview=micro)
        for category, path, params in [('gallery', test_previews.THUMB, self.gallery),
                                       ('assets', test_previews.PREVIEW, self.asset)]:
            blobs = [self.get(path, size=edge, **params)[2] for edge in (320,640)]
            plan = self.manage('plan', category=category)
            self.assertEqual(plan['entries'], 2)
            if category == 'gallery':
                database = config.state_dir('gallery') / 'previews.sqlite3'
                with closing(sqlite3.connect(database)) as db:
                    db.execute('''CREATE TRIGGER fail BEFORE DELETE ON preview_entries WHEN OLD.edge=640
                                  BEGIN SELECT RAISE(ABORT,'interrupt'); END''')
                    self.reject('gallery_io','clear', category=category, confirm=True, plan=plan['plan'])
                    self.assertEqual(self.shelf.preview_usage()['entries'], 2)
                    db.execute('DROP TRIGGER fail')
                plan = self.manage('plan', category=category)
            fields = dict(category=category, confirm=True, plan=plan['plan'])
            result = self.manage('clear', **fields)
            self.assertEqual(result['removed_bytes'], sum(map(len,blobs)))
            self.reject('version_conflict', 'clear', **fields)
            self.assertEqual(self.get(path, size=320, **params)[2], blobs[0])
        self.assertEqual(self.shelf.detail(ref)['manual']['positive'], 'kept')
        self.assertEqual(self.get(test_previews.PREVIEW, scope=self.scope, id=sample['id'])[2], micro)
        self.assertEqual(self.frame.read_bytes(), original)

    def test_recycle_deadline_is_review_only_and_restore_still_works(self):
        folders = self.shelf.folders
        ref = [self.gallery[k][0] for k in ('scope','relative','version')]
        record = folders.recycle(*ref)
        with folders._store() as (db, _):
            db.execute('UPDATE trash SET created_ns=1')
        self.post('trash', **self.asset)
        info = self.get(ROUTE)
        self.assertEqual(info['trash_due'], 1)
        self.assertEqual(next(r for r in info['categories'] if r['key']=='trash')['entries'], 2)
        folders.restore(record['trash_id'], *ref)
        self.post('restore', **self.asset)
        self.assertTrue(self.frame.exists())

    def test_location_estimates_group_by_device_and_report_unknown_capacity(self):
        management = import_module(self.shelf.__package__ + '.storage')
        paths = dict(asset_index=self.base, original_image_dir=self.output, preview_dir=self.output)
        required = dict(asset_index=100, original_image_dir=200, preview_dir=50)
        original_stat = Path.stat

        def stat_device(path, **kwargs):
            result = original_stat(path, **kwargs)
            return SimpleNamespace(st_mode=result.st_mode, st_dev=1 if path == self.base else 2)

        def usage(path):
            if path == self.output:
                raise OSError('offline')
            return SimpleNamespace(total=1000, free=600)

        with patch.object(Path, 'stat', stat_device), patch.object(management.shutil, 'disk_usage', usage):
            drives = management._drives(paths, required)
        self.assertEqual([(drive['required'], drive['free']) for drive in drives], [(100, 600), (250, None)])

    def test_location_preview_binds_target_and_library(self):
        old = self.get(ROUTE)['locations']
        target = dict(asset_index=str(self.base / 'other' / 'assets.db'),
                      original_image_dir=str(self.base / 'media'), preview_dir=str(self.base / 'previews'))
        preview = self.manage('location_plan', locations=target)
        self.assertTrue(preview['can_apply'])
        self.assertGreater(preview['drives'][0]['required'], 0)
        self.reject('version_conflict', 'location_apply', locations=old, confirm=True, plan=preview['plan'])
        plan = self.manage('location_plan', locations=target)['plan']
        self.resources.open_index().import_text(prompt={'positive':'keep'})
        self.reject('version_conflict', 'location_apply', locations=target, confirm=True, plan=plan)
        for dest in (target,old):
            plan = self.manage('location_plan', locations=dest)['plan']
            self.manage('location_apply', locations=dest, confirm=True, plan=plan)
            self.assertEqual(self.get(ROUTE)['locations'], dest)
        self.assertEqual(self.get(test_previews.ASSETS + '/original', **self.asset)[2], self.frame.read_bytes())


if __name__ == '__main__':
    unittest.main()
