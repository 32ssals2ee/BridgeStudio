"""资源 v1 引用的离线回归。临时实例、合成图片、真实 SQLite 和本机路由。"""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlencode

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path[:0] = [str(HERE), str(ROOT / 'plugins/intake'), str(ROOT / 'py')]
from agentbridge import plugins
from intake_core import api, assets, catalog, resources
from intake_core.errors import CliError
import standalone
from test_intake_paths import picture


def ref(item):
    return {key: item[key] for key in ('resource_id', 'version')}


class Resources(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.state = self.home / 'state'
        self.output = self.home / 'output'
        self.output.mkdir()
        self.frame = self.output / 'frame.png'
        self.frame.write_bytes(picture(9))
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('INTAKE_', 'AGENT_BRIDGE_', 'COMFY'))}
        env.update(AGENT_BRIDGE_HOME=temp.name, INTAKE_STATE=str(self.state))
        for context in (patch.dict(os.environ, env, clear=True),
                        patch.multiple(api, _STATE_DIR=self.state, _VAULT_ROOT=self.state, _OUTPUT_DIR=self.output,
                                       _STANDALONE=True)):
            context.start()
            self.addCleanup(context.stop)
        self.addCleanup(api.libs.bind_settings, {})
        api.ensure_state()
        api.update_settings({'legacy_write': False})
        ctx = Mock()
        resources.routes(ctx)
        self.caps = {call.args[0]: call.args[1] for call in ctx.register_capability.call_args_list}
        self.routes = {(c.args[0], c.args[1]): c.args[2] for c in ctx.register_route.call_args_list}
        session = plugins.request_context('admin', '127.0.0.1')
        session.__enter__()
        self.addCleanup(session.__exit__, None, None, None)

    def post(self, action, **fields):
        return self.routes['POST', '/api/intake/assets']({}, dict(fields, action=action))

    def get(self, suffix='', **params):
        route = self.routes['GET', '/api/intake/assets' + suffix]
        return plugins.call_route(route, {k: [str(v)] for k, v in params.items()})

    def indexed(self, q='needle', **params):
        query = {'indexed_only': 1, 'view': 'image', 'filters': json.dumps({'q': q}),
                 'limit': 24, **params}
        return self.get(**query)

    def registration(self):
        first = self.post('external', path=self.frame.name, collections=['favorites'], tags=['manual'])
        second = resources.open_index().import_image(picture(10))
        scope = first['scope']
        config = dict(base='base.safetensors', arch='sd15', epochs=2, rank=16, learning_rate=.0001, resolution=512)
        return dict(scope=scope, operation_id='a' * 32, collection='training v1',
                    result=dict(name='training/test.safetensors', version='b' * 64),
                    dataset=dict(id='c' * 32, revision=1, name='study', config=config),
                    items=[dict(ref(row), scope=scope, caption=caption, confirmed=True)
                           for row, caption in [(first, '  night, 星  '), (second, 'dawn')]])

    def test_collection_record_atomic_retries_and_frozen_versions(self):
        body = self.registration()
        first, second = body['items']
        cursor = self.get('/changes')['next_cursor']
        original = assets.AssetIndex._touch

        def interrupt(db, key):
            original(db, key)
            raise OSError('interrupted')

        with patch.object(assets.AssetIndex, '_touch', side_effect=interrupt), self.assertRaises(OSError):
            self.post('register_collection', **body)
        self.assertEqual(self.get('/changes', scope=body['scope'], after=cursor)['items'], [])
        self.assertNotIn(body['collection'], self.get('/facets')['collections'])

        def register(_):
            with plugins.request_context('admin', '127.0.0.1'):
                return self.post('register_collection', **body)['changed']

        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(pool.map(register, range(2)), [True, False])
        changes = self.get('/changes', scope=body['scope'], after=cursor)['items']
        self.assertEqual(list(map(ref, changes)), [ref(first), ref(second)])
        page = self.get(collection=body['collection'])
        self.assertEqual(len(page['items']), 2)
        self.assertEqual(page['registration']['dataset'], body['dataset'])
        other = dict(body, operation_id='d' * 32, collection='another result')
        changed = [dict(first, caption='updated'), second]
        for conflict in (dict(body, result=dict(body['result'], version='e' * 64)), dict(other, items=changed),
                         dict(body, collection='different'), dict(other, collection=body['collection'])):
            with self.assertRaises(CliError) as error:
                self.post('register_collection', **conflict)
            self.assertEqual(error.exception.code, 'asset_conflict')
        self.post('register_collection', **other)
        self.post('register_collection', **dict(body, operation_id='f' * 32, collection='training v2',
                                               dataset=dict(body['dataset'], revision=2), items=changed))
        rows = self.get(**ref(first))['registrations']
        self.assertEqual([r['caption'] for r in rows], ['updated', first['caption'], first['caption']])
        self.assertEqual([r['dataset']['revision'] for r in rows], [2, 1, 1])
        with closing(sqlite3.connect(resources.open_index().database)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM dataset_members').fetchone()[0], 4)

    def test_collection_record_survives_offline_rebuild_and_detach(self):
        body = self.registration()
        first, second = body['items']
        key = dict(ref(first), scope=body['scope'])
        before = self.get(**key)
        self.output.rename(self.home / 'offline')
        self.assertEqual(self.post('status', **key)['status'], 'offline')
        self.post('register_collection', **body)
        self.post('rebuild', scope=body['scope'])
        item = self.get(**key)
        self.assertEqual(item['variants'], before['variants'])
        self.assertEqual(item['tags'], ['manual'])
        record, = item['registrations']
        self.assertEqual(record['result'], body['result'])
        self.assertEqual((record['position'], record['caption']), (1, first['caption']))
        self.assertNotIn('registrations', self.caps['asset.source'](key))
        self.assertNotIn('registration', self.caps['asset.list'](dict(collection=body['collection'])))
        self.post('detach', **key, collection=body['collection'])
        self.assertFalse(self.post('register_collection', **body)['changed'])
        self.assertNotIn('registrations', self.get(**key))
        self.assertEqual(self.get(**key)['collections'], ['favorites'])
        self.assertEqual(self.get(**ref(second))['registrations'][0]['caption'], second['caption'])
        self.assertEqual(self.get(collection=body['collection'])['registration']['count'], 2)
        self.post('attach', **key, collection=body['collection'])
        self.assertEqual(self.get(**key)['registrations'], [record])
        self.assertFalse(list((self.state / 'originals').rglob('*.safetensors')))

    def test_collection_record_rejects_unconfirmed_stale_and_unauthorized_inputs(self):
        body = self.registration()
        first, second = body['items']
        with self.assertRaises(CliError) as stale:
            self.post('register_collection', instance='other', **body)
        self.assertEqual(stale.exception.code, 'version_conflict')
        for role, remote in [('admin', '203.0.113.8'), ('viewer', '127.0.0.1')]:
            with plugins.request_context(role, remote):
                with self.assertRaises(CliError):
                    self.post('register_collection', **body)
                with self.assertRaises(CliError):
                    self.get(**ref(first))
        text = resources.open_index().import_text(prompt={'positive': 'sample'})
        for row in (dict(second, scope='another'), dict(second, version='stale'), dict(second, confirmed=False),
                    dict(second, suggestion='pending'), dict(second, **ref(text)), first):
            with self.assertRaises(CliError):
                self.post('register_collection', **dict(body, items=[first, row]))
        for changes in (dict(scope='another'), dict(result=dict(body['result'], name='../file')),
                        dict(dataset=dict(body['dataset'], path='private')), dict(items=[])):
            with self.assertRaises(CliError):
                self.post('register_collection', **dict(body, **changes))
        self.post('trash', **ref(second))
        with self.assertRaises(CliError):
            self.post('register_collection', **body)
        self.assertNotIn(body['collection'], self.get('/facets')['collections'])
        self.assertEqual(self.get(**ref(first))['collections'], ['favorites'])

    def test_path_import_offline_reconnect_relocate_and_manage(self):
        saved = api.import_images({'path': self.frame.name, 'targets': ['prompt']})['asset']
        key = ref(saved)
        self.assertEqual(saved['storage'], 'external')
        self.assertNotIn(self.frame.name, (self.state / 'imports.jsonl').read_text(encoding='utf-8'))
        self.assertEqual(saved['version'], hashlib.sha256(picture(9)).hexdigest())
        self.assertEqual(self.get('/original', **key)[2], picture(9))
        self.assertEqual(self.get('/original', id=saved['id'])[2], picture(9))
        self.assertEqual(self.get('/lookup', sha256=saved['version'])['items'][0]['resource_id'], key['resource_id'])
        self.assertEqual(list((self.state / 'originals').rglob('*.png')), [])
        self.assertTrue(saved['preview_ready'])
        preview = self.get('/preview', **key)[2]
        offline = self.home / 'disconnected'
        self.output.rename(offline)
        self.assertEqual(self.post('status', **key)['status'], 'offline')
        self.assertEqual(self.get(**key)['last_status'], 'offline')
        self.assertEqual(self.get('/preview', **key)[2], preview)
        with self.assertRaises(CliError):
            self.post('manage', **key)
        offline.rename(self.output)
        self.assertEqual(self.post('status', **key)['status'], 'available')
        moved = self.output / 'renamed.png'
        self.frame.rename(moved)
        self.assertEqual(self.post('status', **key)['status'], 'missing')
        self.assertEqual(self.post('status', **key, path=moved.name)['status'], 'moved')
        with self.assertRaises(CliError):
            self.get('/original', **key)
        changed = bytearray(picture(9))
        changed[len(changed) // 2] ^= 1
        self.frame.write_bytes(changed)
        self.assertEqual(self.post('status', **key)['status'], 'modified')
        for action in ('manage', 'relocate'):
            with self.assertRaises(CliError) as error:
                self.post(action, **key, path=self.frame.name)
            self.assertEqual(error.exception.code, 'asset_conflict')
        with self.assertRaises(CliError):
            self.get('/original', id=saved['id'])
        self.assertTrue(self.post('relocate', **key, path=moved.name)['changed'])
        self.assertFalse(self.post('relocate', **key, path=moved.name)['changed'])
        managed = self.post('manage', **key)
        self.assertEqual((managed['storage'], ref(managed)), ('managed', key))
        self.assertEqual(moved.read_bytes(), picture(9))
        moved.unlink()
        self.assertFalse(self.post('manage', **key)['changed'])
        self.assertEqual(self.get('/original', **key)[2], picture(9))
        self.assertEqual(len(list((self.state / 'originals').rglob('*.png'))), 1)
        with self.assertRaises(CliError):
            self.post('relocate', **key, path=self.frame.name)

    def test_contribution_and_cross_collection_handles(self):
        payload = dict(positive='sample', targets=['default-prompts'], keep_original=True,
                       image_b64=base64.b64encode(picture(9)).decode('ascii'))
        saved = self.caps['asset.contribute'](payload)
        key = ref(saved)
        with self.assertRaises(CliError):
            self.caps['asset.contribute'](dict(payload, scope='stale'))
        self.assertEqual(saved['storage'], 'managed')
        self.assertEqual(ref(self.caps['asset.contribute'](payload)), key)
        self.assertEqual(self.post('external', path=self.frame.name)['storage'], 'managed')
        for collection in ('training', 'favorites'):
            self.assertTrue(self.post('attach', collection=collection, **key)['changed'])
            self.assertFalse(self.post('attach', collection=collection, **key)['changed'])
        self.assertTrue(self.post('detach', collection='favorites', **key)['changed'])
        self.assertFalse(self.post('detach', collection='favorites', **key)['changed'])
        self.assertFalse(self.caps['asset.list']({'collection': 'favorites'})['items'])
        row, = self.caps['asset.list']({'collection': 'training'})['items']
        self.assertEqual(ref(row), key)
        self.assertEqual(self.caps['asset.source'](key)['collections'], ['default-prompts', 'training'])
        self.assertEqual(self.get('/original', **key)[2], picture(9))
        self.post('trash', **key)
        with self.assertRaises(CliError):
            self.post('attach', collection='more', **key)
        with self.assertRaises(CliError):
            self.get('/original', **key)
        self.post('restore', id=saved['id'])
        self.assertEqual(ref(self.get(id=saved['id'])), key)
        self.assertEqual(self.get('/original', **key)[2], picture(9))

    def test_authority_scope_version_and_path(self):
        outside = self.home / 'private.png'
        outside.write_bytes(picture(9))
        upload = self.state / 'uploads/upload.png'
        upload.write_bytes(picture(9))
        for role, addr in [('admin', '203.0.113.5'), ('viewer', '127.0.0.1')]:
            with plugins.request_context(role, addr), self.assertRaises(CliError) as error:
                self.post('external', path=self.frame.name)
            self.assertEqual(error.exception.code, 'forbidden')
        self.assertFalse((self.state / 'index').exists())
        for path in (outside, upload):
            with self.assertRaises(CliError) as error:
                self.post('external', path=str(path))
            self.assertNotIn(str(path), str(error.exception))
        with self.assertRaises(CliError):
            self.caps['asset.contribute'](dict(path=str(outside), targets=['default-prompts']))
        saved = self.post('external', path=self.frame.name)
        key = ref(saved)
        for result in (saved, self.get(**key), self.get(), self.caps['asset.source'](key), self.get('/changes')):
            self.assertNotIn(self.frame.name, str(result))
            self.assertNotIn('external_path', str(result))
            self.assertNotIn('storage_key', str(result))
        for params in [dict(key, version='stale'), dict(key, id=saved['id'] + 1), dict(key, scope='stale'),
                       dict(resource_id=key['resource_id']), dict(version=key['version'])]:
            with self.assertRaises(CliError):
                self.caps['asset.source'](params)
            with self.assertRaises(CliError):
                self.get('/original', **params)
            with self.assertRaises(CliError):
                self.post('manage', **params)
        with patch.object(api, '_OUTPUT_DIR', self.home / 'other'):
            self.assertEqual(self.post('status', **key)['status'], 'denied')
            with self.assertRaises(CliError):
                self.get('/original', **key)
        api.update_settings({'asset_root': 'other'})
        other = self.post('external', path=self.frame.name)
        self.assertEqual(other['id'], saved['id'])
        self.assertNotEqual(ref(other), key)
        with self.assertRaises(CliError):
            self.post('trash', **key)

    def test_http_reference_and_change_feed(self):
        def request(suffix='', body=None, status=200, **headers):
            with closing(HTTPConnection(*server.server_address, timeout=5)) as conn:
                conn.request('POST' if body else 'GET', '/api/intake/assets' + suffix,
                             json.dumps(body) if body else None,
                             {'Content-Type': 'application/json', 'X-Intake-Token': server.auth_token, **headers})
                response = conn.getresponse()
                raw = response.read()
                self.assertEqual(response.status, status)
                if response.getheader('Content-Type').startswith('application/json'):
                    return json.loads(raw)['data']
                return raw

        with standalone.StandaloneServer(('127.0.0.1', 0), standalone.StandaloneHandler) as server:
            server.auth_token = 'synthetic'
            worker = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05})
            worker.start()
            try:
                body = {'action': 'external', 'path': self.frame.name}
                request(body=body, status=403, Origin='https://example.invalid')
                with patch.object(standalone, '_loopback_host', return_value=False):
                    request(body=body, status=403)
                    request('/changes', status=403)
                key = ref(request(body=body))
                self.assertEqual(ref(request('/changes')['items'][0]), key)
                self.assertEqual(request('/original?' + urlencode(key)), picture(9))
                request('/original?' + urlencode(key) + '&version=stale', status=400)
            finally:
                server.shutdown()
                worker.join(5)

    def test_change_cursor_tracks_only_committed_changes(self):
        first = self.post('external', path=self.frame.name)
        second = resources.open_index().import_text(prompt={'positive': 'two'})
        page = self.get('/changes', limit=1)
        self.assertEqual(ref(page['items'][0]), ref(first))
        scope = page['scope']
        page = self.get('/changes', scope=scope, after=page['next_cursor'])
        self.assertEqual([ref(v) for v in page['items']], [ref(second)])
        cursor = page['next_cursor']
        self.post('external', path=self.frame.name)
        with self.assertRaises(CliError):
            self.post('attach', collection='', **ref(first))
        self.assertEqual(self.get('/changes', scope=scope, after=cursor)['items'], [])
        self.post('tags', tags=['new'], id=first['id'])
        self.post('attach', collection='other', **ref(first))
        self.post('trash', **ref(second))
        changed, deleted = self.get('/changes', after=cursor, scope=scope)['items']
        self.assertEqual(ref(changed), ref(first))
        self.assertIsNotNone(deleted['deleted_at'])
        self.post('restore', **ref(second))
        restored, = self.get('/changes', after=deleted['change_seq'], scope=scope)['items']
        self.assertEqual(ref(restored), ref(second))
        self.assertIsNone(restored['deleted_at'])
        with self.assertRaises(CliError):
            self.get('/changes', after=cursor, scope='stale')

    def test_concurrent_external_and_managed(self):
        barrier = threading.Barrier(8, timeout=10)

        def store(n):
            index = resources.open_index()
            barrier.wait()
            return index.import_image(self.frame, external_root=self.output if n % 2 else None,
                                      collections=[str(n)])

        with ThreadPoolExecutor(max_workers=8) as pool:
            rows = list(pool.map(store, range(8)))
        self.assertEqual(len({item['resource_id'] for item in rows}), 1)
        self.assertEqual(sum(not item['duplicate'] for item in rows), 1)
        item = self.get(**ref(rows[0]))
        self.assertEqual(item['collections'], list('01234567'))
        self.assertEqual(item['storage'], 'managed')
        self.assertEqual(len(list((self.state / 'originals').rglob('*.png'))), 1)
        self.assertEqual(self.frame.read_bytes(), picture(9))

    def test_changed_during_import_and_managed_override(self):
        request = {'path': self.frame.name, 'targets': ['prompt']}
        preview = resources._preview_bytes

        def replace(raw):
            self.frame.write_bytes(picture(7))
            return preview(raw)

        with patch.object(resources, '_preview_bytes', side_effect=replace), self.assertRaises(CliError) as error:
            api.import_images(request)
        self.assertEqual(error.exception.code, 'asset_conflict')
        self.assertEqual(self.get('/changes')['items'], [])
        saved = api.import_images(dict(request, storage='managed'))['asset']
        self.assertEqual(saved['storage'], 'managed')
        self.frame.unlink()
        self.assertEqual(self.get('/original', **ref(saved))[2], picture(7))
        with self.assertRaises(CliError):
            api.import_images(dict(request, storage='external', data_b64=base64.b64encode(picture(8)).decode()))

    def test_recovery_of_missing_managed_object_updates_cursor(self):
        index = resources.open_index()
        row = index.import_image(self.frame)
        original, = index.root.rglob('*.png')
        original.unlink()
        self.assertEqual(self.post('status', **ref(row))['status'], 'missing')
        cursor = index.changes()['next_cursor']
        self.assertEqual(ref(index.import_image(self.frame)), ref(row))
        change, = index.changes(cursor)['items']
        self.assertEqual(change['last_status'], 'available')
        self.assertEqual(self.get('/original', **ref(row))[2], picture(9))

    def test_process_exit_between_publish_and_commit(self):
        saved = self.post('external', path=self.frame.name)
        index = resources.open_index()
        child = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', str(HERE / 'offline.py'),
                                str(Path(__file__).resolve()), '--interrupt', str(index.database), str(index.root),
                                str(saved['id'])], cwd=self.home, timeout=15)
        self.assertEqual(child.returncode, 73)
        self.assertEqual(self.get(**ref(saved))['storage'], 'external')
        self.assertEqual(self.get('/changes')['items'][0]['change_seq'], 1)
        before, = index.root.rglob('*.png')
        stamp = before.stat().st_mtime_ns
        self.assertEqual(self.post('manage', **ref(saved))['storage'], 'managed')
        self.assertEqual(before.stat().st_mtime_ns, stamp)
        self.assertFalse(list(index.root.glob('.import-*')))
        self.assertEqual(list(index.root.rglob('*.png')), [before])
        self.assertEqual(self.get('/original', **ref(saved))[2], picture(9))

    def test_indexed_only_does_not_create_migrate_or_catch_up_an_unready_index(self):
        missing = self.state / 'index' / 'missing.sqlite3'
        api.update_settings({'asset_index': str(missing)})
        with self.assertRaises(CliError) as error:
            self.indexed()
        self.assertEqual(error.exception.code, 'index_pending')
        self.assertFalse(missing.exists())
        self.assertFalse(missing.parent.exists())

        legacy = self.legacy()
        api.update_settings({'asset_index': str(legacy)})
        before = legacy.read_bytes()
        with self.assertRaises(CliError) as error:
            self.indexed()
        self.assertEqual(error.exception.code, 'index_pending')
        self.assertEqual(legacy.read_bytes(), before)
        self.assertEqual(list(self.state.glob('legacy.sqlite3.v1-*.bak')), [])
        with closing(sqlite3.connect(legacy)) as db:
            self.assertEqual(db.execute('PRAGMA user_version').fetchone(), (1,))

        backlog = self.state / 'backlog.sqlite3'
        api.update_settings({'asset_index': str(backlog)})
        index = resources.open_index()
        index.import_image(picture(11), style={'positive': 'needle', 'source': 'test'})
        self.assertTrue(catalog.sync(index, limit=200)['done'])
        index.import_image(picture(12), style={'positive': 'needle', 'source': 'test'})
        with self.assertRaises(CliError) as error:
            self.indexed()
        self.assertEqual(error.exception.code, 'index_pending')
        with closing(sqlite3.connect(backlog)) as db:
            self.assertEqual(db.execute('SELECT after_seq FROM catalog_progress').fetchone(), (1,))
            self.assertEqual(db.execute('SELECT max(change_seq) FROM assets').fetchone(), (2,))
            self.assertEqual(db.execute('SELECT count(*) FROM catalog_items').fetchone(), (1,))

    def test_indexed_only_reads_published_summaries_and_pages_manually(self):
        database = self.state / 'index' / 'ready.sqlite3'
        api.update_settings({'asset_index': str(database)})
        index = resources.open_index()
        for number in range(15):
            index.import_image(picture(20 + number),
                               style={'positive': 'needle', 'source': 'test'})
        self.assertTrue(catalog.sync(index, limit=200)['done'])
        index.import_text(prompt={'positive': 'needle', 'source': 'test'})
        self.assertTrue(catalog.sync(index, limit=200)['done'])

        first = self.indexed(limit=24)
        self.assertEqual((first['indexed_only'], len(first['items']), first['scanned']), (True, 12, 12))
        self.assertTrue(first['scope'])
        self.assertTrue(first['next_cursor'])
        for item in first['items']:
            self.assertEqual(set(item), {'scope', 'resource_id', 'version', 'kind',
                                         'slug', 'caption', 'last_status'})
            self.assertEqual((item['scope'], item['kind']), (first['scope'], 'image'))

        second = self.indexed(limit=24, scope=first['scope'], cursor=first['next_cursor'])
        self.assertEqual((len(second['items']), second['scanned'], second['next_cursor']), (3, 3, None))
        self.assertEqual(len({item['resource_id'] for item in first['items'] + second['items']}), 15)

        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM catalog_items').fetchone(), (16,))
            self.assertEqual(db.execute('SELECT after_seq FROM catalog_progress').fetchone(), (16,))

    def test_indexed_only_is_local_admin_readonly_and_rejects_non_quick_shapes(self):
        database = self.state / 'index' / 'scope.sqlite3'
        api.update_settings({'asset_index': str(database)})
        index = resources.open_index()
        index.import_image(picture(31), style={'positive': 'needle', 'source': 'test'})
        self.assertTrue(catalog.sync(index, limit=200)['done'])
        for role, remote in (('viewer', '127.0.0.1'), ('admin', '203.0.113.9')):
            with self.subTest(role=role, remote=remote), plugins.request_context(role, remote):
                with self.assertRaises(CliError) as error:
                    self.indexed()
            self.assertEqual(error.exception.code, 'forbidden')
        for changes in (
            {'indexed_only': 0},
            {'view': 'resource'},
            {'sort': 'oldest'},
            {'filters': json.dumps({'q': 'needle', 'status': 'available'})},
            {'scope': 'stale'},
        ):
            with self.subTest(changes=changes), self.assertRaises(CliError) as error:
                self.indexed(**changes)
            self.assertIn(error.exception.code, ('bad_param', 'not_found'))
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute('PRAGMA user_version').fetchone(), (assets._VERSION,))
            self.assertEqual(db.execute('SELECT count(*) FROM catalog_items').fetchone(), (1,))

    def test_intake_wrapper_skips_state_prepare_only_for_indexed_lookup(self):
        ctx, entry = plugins._prepare(ROOT / 'plugins' / 'intake')
        plugins._setup_local(ctx, entry)
        self.addCleanup(plugins._drop_package, ctx._package)
        module = sys.modules[ctx._package]
        module._CTX = ctx
        handler = lambda query: query
        handler.indexed_lookup = True
        seen = []
        with patch.dict(os.environ, {'INTAKE_STATE': str(self.state)}), \
                patch.object(module, '_prepared_state', object()), \
                patch.object(module, '_prepare_state', side_effect=lambda state: seen.append(state)), \
                patch.object(module.framework_config, 'load',
                             return_value={'active_instance': 'local', 'output_dir': str(self.output)}), \
                patch.object(module.framework_config, 'path', return_value=self.output):
            wrapped = module._in_instance(handler)
            self.assertEqual(wrapped({'indexed_only': ['1']}), {'indexed_only': ['1']})
            self.assertEqual(seen, [])
            self.assertEqual(wrapped({}), {})
            self.assertEqual(seen, [self.state])

    def test_indexed_only_ready_empty_or_text_only_projection_requires_scan(self):
        database = self.state / 'index' / 'empty-ready.sqlite3'
        api.update_settings({'asset_index': str(database)})
        index = resources.open_index()
        self.assertEqual(catalog.sync(index, limit=200), {'processed': 0, 'after': 0, 'done': True})
        before = database.read_bytes()
        with self.assertRaises(CliError) as error:
            self.indexed()
        self.assertEqual(error.exception.code, 'index_pending')
        self.assertIn('暂无图片', error.exception.message)
        self.assertIn('增量扫描', error.exception.message)
        self.assertEqual(database.read_bytes(), before)

        index.import_text(prompt={'positive': 'needle', 'source': 'test'})
        self.assertTrue(catalog.sync(index, limit=200)['done'])
        with self.assertRaises(CliError) as error:
            self.indexed()
        self.assertEqual(error.exception.code, 'index_pending')
        self.assertIn('暂无图片', error.exception.message)

    def test_indexed_only_external_filename_leaf_casefold_permissions_and_denied(self):
        folder = self.output / 'OnlyParentMarker'
        folder.mkdir()
        path = folder / 'g5roll_scroll_067_Cobalt_HALO.PNG'
        path.write_bytes(picture(41))
        index = resources.open_index()
        saved = index.import_image(
            path.resolve(), external_root=self.output.resolve(),
            style={'slug': 'stored-slug', 'source': 'probe'},
        )
        self.assertTrue(catalog.sync(index, limit=200)['done'])

        first = self.indexed(q='cobalt_halo', limit=24)
        self.assertIs(first['indexed_only'], True)
        self.assertEqual((first['scanned'], len(first['items'])), (1, 1))
        item = first['items'][0]
        self.assertEqual(set(item), {'scope', 'resource_id', 'version', 'kind',
                                     'slug', 'caption', 'last_status'})
        self.assertEqual(
            (item['resource_id'], item['version'], item['kind'], item['slug'],
             item['caption'], item['last_status']),
            (saved['resource_id'], saved['version'], 'image', path.name, '', 'available'),
        )
        self.assertEqual(self.indexed(q='onlyparentmarker')['items'], [])
        self.assertEqual(self.indexed(q='stored-slug')['items'][0]['slug'], 'stored-slug')

        for role, remote in (('viewer', '127.0.0.1'), ('admin', '203.0.113.9')):
            with self.subTest(role=role, remote=remote), \
                    plugins.request_context(role, remote), self.assertRaises(CliError) as error:
                self.indexed(q='cobalt_halo')
            self.assertEqual(error.exception.code, 'forbidden')

        with patch.object(api, '_OUTPUT_DIR', self.home / 'other'):
            self.assertEqual(self.post('status', **ref(saved))['status'], 'denied')
        self.assertTrue(catalog.sync(index, limit=200)['done'])
        denied = self.indexed(q='cobalt_halo', limit=24)
        self.assertEqual((denied['scanned'], denied['items']), (1, []))
        self.assertEqual(self.indexed(q='stored-slug')['items'][0]['last_status'], 'denied')

    def legacy(self):
        db_path = self.state / 'legacy.sqlite3'
        raw = picture(9)
        version = hashlib.sha256(raw).hexdigest()
        storage_key = f'{version[:2]}/{version}.png'
        path = self.state / 'originals' / storage_key
        path.parent.mkdir()
        path.write_bytes(raw)
        text = json.dumps([{'positive': 'sample'}, None, None], sort_keys=True)
        with closing(sqlite3.connect(db_path)) as db:
            for sql in assets._SCHEMA:
                db.execute(sql)
            db.execute(f'PRAGMA application_id={assets._APP_ID}')
            db.execute('PRAGMA user_version=1')
            db.execute('INSERT INTO assets(id) VALUES(37)')
            db.execute("INSERT INTO dedupe VALUES(?,?,?,'image/png',480,320)", (version, len(raw), storage_key))
            for role in ('original', 'preview'):
                db.execute('INSERT INTO variants VALUES(37,?,?)', (role, version))
            db.execute("INSERT INTO collections VALUES(1,'archive')")
            db.execute('INSERT INTO collection_assets VALUES(1,37)')
            db.execute("INSERT INTO assets(id,kind,deleted_at) VALUES(45,'text',CURRENT_TIMESTAMP)")
            db.execute("INSERT INTO prompts VALUES(45,'sample','','{}')")
            db.execute('CREATE TABLE text_dedupe(sha256 TEXT PRIMARY KEY,asset_id INTEGER UNIQUE REFERENCES assets(id))')
            db.execute('INSERT INTO text_dedupe VALUES(?,45)', (hashlib.sha256(text.encode()).hexdigest(),))
            db.commit()
        return db_path

    def test_migration_backup_reopen_and_deduplication(self):
        database = self.legacy()
        api.update_settings({'asset_index': str(database)})
        first = self.get(id=37)
        self.assertEqual(first['collections'], ['archive'])
        self.assertEqual(first['storage'], 'managed')
        self.assertEqual(self.get('/original', **ref(first))[2], picture(9))
        self.assertEqual(ref(resources.open_index().import_image(self.frame)), ref(first))
        old_text = self.get(id=45, trash='1')
        self.post('restore', **ref(old_text))
        self.assertEqual(ref(resources.open_index().import_text(prompt={'positive': 'sample'})), ref(old_text))
        backup, = self.state.glob('legacy.sqlite3.v1-*.bak')
        with closing(sqlite3.connect(backup)) as db:
            self.assertEqual(db.execute('PRAGMA user_version').fetchone(), (1,))
            self.assertEqual(db.execute('SELECT count(*) FROM assets').fetchone(), (2,))
            self.assertEqual(db.execute('PRAGMA integrity_check').fetchone(), ('ok',))

    def test_migration_interruption_and_future_version(self):
        database = self.legacy()
        with closing(sqlite3.connect(database)) as db:
            db.execute("CREATE TRIGGER stop BEFORE UPDATE ON assets BEGIN SELECT RAISE(ABORT,'stop'); END")
            with self.assertRaises(sqlite3.IntegrityError):
                assets.AssetIndex(database, self.state / 'originals')
            self.assertEqual(db.execute('PRAGMA user_version').fetchone(), (1,))
            self.assertNotIn('version', [r[1] for r in db.execute('PRAGMA table_info(assets)')])
            db.execute('DROP TRIGGER stop')
            self.assertEqual(assets.AssetIndex(database, self.state / 'originals').get(37)['id'], 37)
            db.execute('PRAGMA user_version=99')
        before = database.read_bytes()
        with self.assertRaises(CliError):
            assets.AssetIndex(database, self.state / 'originals')
        self.assertEqual(database.read_bytes(), before)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--interrupt']:
        index = assets.AssetIndex(Path(sys.argv[2]), Path(sys.argv[3]))
        publish = index._publish

        def stop(*args):
            publish(*args)
            os._exit(73)

        with patch.object(index, '_publish', side_effect=stop):
            index.manage(int(sys.argv[4]))
    else:
        unittest.main()
