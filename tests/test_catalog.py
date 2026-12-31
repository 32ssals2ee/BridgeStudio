"""用合成资源验证索引消费、重建、真实宿主 HTTP 及跨插件读取。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from http.server import HTTPServer
import json
from pathlib import Path
from select import select
import sys
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'web')]
import test_resources
from agentbridge import config, plugins
from intake_core import api, catalog, resources
from intake_core.errors import CliError
from test_intake_paths import picture
from test_resources import ref


class Catalog(unittest.TestCase):
    setUp = test_resources.Resources.setUp
    post = test_resources.Resources.post
    get = test_resources.Resources.get

    def test_existing_database_and_old_callers(self):
        database = test_resources.Resources.legacy(self)
        api.update_settings({'asset_index': str(database)})
        page = self.get(view='resource')
        self.assertEqual([r['id'] for r in page['items']], [37])
        self.assertEqual(self.get(collection='archive', offset=0)['items'][0]['id'], 37)
        self.assertEqual(self.get(trash=1)['items'][0]['id'], 45)
        self.post('restore', id=45)
        self.assertEqual(self.get(view='resource')['counts']['texts'], 1)
        self.assertEqual(self.get(view='image')['counts']['total'], 1)
        indexed = resources.open_index()
        row = indexed.import_image(picture(10), prompt={'loras': [{'name': 'A', 'strength': 0.6}]},
                                   style={'slug': 'legacy'}, tags=['Art'])
        filters = {'tags_all': ['art'], 'lora_weight': {'name': 'a', 'model_max': 0.6, 'clip_min': 0.6}}
        found = self.get(filters=json.dumps(filters))
        self.assertEqual([ref(r) for r in found['items']], [ref(row)])
        self.assertEqual(self.caps['asset.list']({'filters': filters}), found)
        self.assertEqual(self.caps['asset.list']({'tag': 'art'})['items'][0]['id'], row['id'])

    def test_atomic_checkpoint_failure_restart_and_rebuild(self):
        index = resources.open_index()
        scope = resources.index_scope(index.database)
        stack = {'groups': [{'stage': 'moss', 'loras': [
            {'name': 'Ink', 'model_weight': 0.123456789, 'clip_weight': -0.5},
            {'name': 'Ink', 'active': False}, {'name': 'Ink', 'model_weight': 0}]}]}
        saved = index.import_image(picture(10), style=stack, prompt=stack, tags=['kept'], collections=['manual'])
        index.import_text(prompt={'positive': 'sample'})
        first = self.post('sync', scope=scope, limit=1)
        self.assertEqual((first['processed'], first['done']), (1, False))
        with index._transaction(write=True) as db:
            db.execute('CREATE TABLE manual_groups(resource_id TEXT PRIMARY KEY, choice TEXT)')
            db.execute('INSERT INTO manual_groups VALUES(?,?)', (saved['resource_id'], 'kept'))
            members = db.execute('''SELECT position,name,model_weight,clip_weight,active,stage
                                    FROM catalog_loras ORDER BY position''').fetchall()
            self.assertEqual([tuple(r) for r in members], [(0, 'ink', 0.123456789, -0.5, 1, 'moss'),
                                                           (1, 'ink', 1, 1, 0, 'moss'), (2, 'ink', 0, 0, 1, 'moss')])
        more = index.import_image(picture(11))
        project = catalog._project

        def interrupt(db, change):
            project(db, change)
            if change['id'] == more['id']:
                raise InterruptedError

        for action in ('sync', 'rebuild'):
            with patch.object(catalog, '_project', interrupt), self.assertRaises(InterruptedError):
                self.post(action, scope=scope)
            with resources.open_index()._transaction() as db:
                self.assertEqual(catalog._checkpoint(db), first['after'])
                self.assertEqual(db.execute('SELECT count(*) FROM catalog_items').fetchone()[0], 1)
        self.assertEqual(self.post('sync', scope=scope)['processed'], 2)
        before = self.get(view='resource')
        self.assertEqual(before['counts']['total'], 3)
        self.assertFalse(self.post('rebuild', scope=scope, limit=1)['done'])
        self.assertEqual(self.get(view='resource'), before)
        self.assertEqual(self.post('sync', scope=scope)['processed'], 0)
        self.assertEqual(self.get('/original', **ref(saved))[2], picture(10))
        self.assertEqual(self.caps['asset.source'](ref(saved))['style']['groups'], stack['groups'])
        self.assertEqual(self.get(**ref(saved))['collections'], ['manual'])
        with index._transaction(write=True) as db:
            self.assertEqual(db.execute('SELECT choice FROM manual_groups').fetchone()[0], 'kept')
            self.assertFalse(db.execute('PRAGMA foreign_key_check').fetchall())
            db.execute('DROP TABLE catalog_loras')
        self.assertEqual(self.get(view='resource'), before)

    def test_latest_change_only_and_no_file_reads(self):
        index = resources.open_index()
        row = index.import_image(picture(20), tags=['old'])
        self.get(view='image')
        new = index.import_image(picture(21), tags=['old'])
        index.replace_tags(new['id'], ['new'])
        index.collection(new['id'], 'manual', attach=True)
        index.soft_delete(row['id'])
        with (patch.object(catalog, '_project', wraps=catalog._project) as project,
              patch.object(type(index), 'read_image', side_effect=AssertionError)):
            page = self.get(view='image')
            self.assertEqual([r['id'] for r in page['items']], [new['id']])
            self.assertEqual(self.get(view='image'), page)
            self.assertEqual(self.caps['asset.list']({'filters': {'tags_any': ['old']}})['items'], [])
            self.assertEqual(project.call_count, 1)
            self.assertEqual(project.call_args.args[1]['id'], new['id'])
        index.restore(row['id'])
        self.assertEqual(self.get(view='image')['counts']['total'], 2)
        self.assertEqual(self.post('sync', scope=page['scope'])['after'], index.changes()['next_cursor'])

    def test_concurrent_consumers_and_updates(self):
        index = resources.open_index()
        scope = resources.index_scope(index.database)
        rows = [index.import_text(prompt={'positive': str(n)}) for n in range(14)]
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda _: catalog.sync(index, limit=3), range(6)))
            self.assertEqual(sum(batch['processed'] for batch in results), len(rows))
            writes = [pool.submit(index.replace_tags, row['id'], ['ready']) for row in rows]
            pages = [pool.submit(catalog.page, index, {'view': 'resource'}, scope) for _ in range(3)]
            for write in writes:
                write.result()
            for page in pages:
                self.assertEqual(page.result()['counts']['total'], len(rows))
        ready = self.caps['asset.list']({'view': 'resource', 'filters': {'tags_any': ['ready']}})
        self.assertEqual(ready['counts']['total'], len(rows))
        self.assertEqual({r['change_seq'] for r in ready['items']}, {r['change_seq'] for r in index.changes()['items']})

    def test_rejected_admin_and_query_requests(self):
        scope = self.get()['scope']
        for action in ('sync', 'rebuild', 'scan'):
            for payload in ({}, {'scope': 'stale'}, {'scope': scope, 'path': 'other'},
                            {'scope': scope, 'limit': True}, {'scope': scope, 'limit': 201}):
                with self.subTest(action=action, payload=payload), self.assertRaises(CliError):
                    self.post(action, **payload)
            for role, peer in [('admin', '203.0.113.9'), ('viewer', '127.0.0.1')]:
                with plugins.request_context(role, peer), self.assertRaises(CliError) as caught:
                    self.post(action, scope=scope)
                self.assertEqual(caught.exception.code, 'forbidden')
            with self.assertRaises(CliError):
                resources.change({'action': action, 'scope': scope})
        for args in ({'filters': '{'}, {'filters': '[]'}, {'view': 'image', 'offset': 3},
                     {'view': 'image', 'limit': '2.0'}, {'view': 'image', 'scope': 'stale'}):
            with self.subTest(args=args), self.assertRaises(CliError):
                self.get(**args)
        with self.assertRaises(CliError):
            resources.get({'view': ['image', 'resource']})
        with resources.open_index()._transaction() as db:
            self.assertIsNone(catalog._checkpoint(db))

    def test_host_http_scan_paging_and_preview(self):
        settings = self.home / 'config.json'
        settings.write_text(json.dumps({'output_dir': str(self.output)}), encoding='utf8')
        with patch.multiple(config, _data_root=self.home, _active_path=settings, _cache=None):
            ctx, entry = plugins._prepare(HERE.parent / 'plugins' / 'intake')
            plugins._setup_local(ctx, entry)
            self.addCleanup(plugins._drop_package, ctx._package)
            with patch.object(plugins, 'discover', return_value=[ctx]):
                self._host_requests()

    def _host_requests(self):
        import server
        http = HTTPServer(('127.0.0.1', 0), server.Handler)
        worker = threading.Thread(target=http.serve_forever, args=(0.01,), daemon=True)
        worker.start()
        self.addCleanup(http.server_close)
        self.addCleanup(worker.join, 2)
        self.addCleanup(http.shutdown)
        session = server._new_session('admin')
        self.addCleanup(server._revoke_session, session)
        origin = 'http://127.0.0.1:' + str(http.server_port)

        def request(suffix='', *, body=None, status=200, **params):
            path = '/api/intake/assets' + suffix + '?' + urlencode(params)
            headers = {'Origin': origin, 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session}
            with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
                client.request('GET' if body is None else 'POST', path,
                               None if body is None else json.dumps(body), headers)
                if body and body.get('action') == 'scan':
                    # AssetIndex._transaction allows 15 s for a writer. Only the first
                    # byte of the scan response needs that extra budget.
                    first_byte_timeout = client.timeout + 15
                    readable, _, _ = select([client.sock], [], [], first_byte_timeout)
                    if not readable:
                        raise TimeoutError(f'POST /api/intake/assets scan: no response within {first_byte_timeout:g}s')
                response = client.getresponse()
                raw = response.read()
                self.assertEqual(response.status, status, raw[:256])
                if response.getheader('Content-Type').startswith('image/'):
                    return raw
                result = json.loads(raw)
                self.assertNotIn(str(self.home), str(result))
                self.assertNotIn('external_path', str(result))
                return result['data' if status == 200 else 'error']

        scope = request('/scope')['scope']
        (self.output / 'second.png').write_bytes(picture(10))
        scan = {'action': 'scan', 'scope': scope}
        self.assertEqual(request(body=scan, t=session)['imported'], 2)
        self.assertEqual(request(body=scan)['sync']['processed'], 0)
        filters = {'model': 'sample', 'loras_all': ['ink'], 'storage': 'external'}
        params = {'view': 'image', 'filters': json.dumps(filters), 'limit': 1}
        first = request(t=session, **params)
        self.assertEqual(first['counts']['total'], 2)
        listed = plugins.call_capability('asset.list', dict(params, filters=filters))['result']
        self.assertEqual(listed, first)
        next_page = request(cursor=first['next_cursor'], **params)
        self.assertIsNone(next_page['next_cursor'])
        item, = next_page['items']
        self.assertNotEqual(item['id'], first['items'][0]['id'])
        key = dict(ref(item), scope=scope)
        snapshot = plugins.call_capability('asset.source', key)['result']
        self.assertEqual(ref(snapshot), ref(item))
        self.assertTrue(item['preview_ready'])
        self.assertEqual(request('/preview', **key)[8:12], b'WEBP')
        self.assertIn(request('/original', **key), (picture(9), picture(10)))
        self.assertEqual(request(body={'action': 'rebuild', 'scope': scope})['processed'], 2)
        self.assertEqual(request(**params), first)
        self.assertEqual(request(filters='{', status=400)['code'], 'bad_param')
        self.assertEqual(request(body={'action': 'sync'}, status=400)['code'], 'bad_param')


if __name__ == '__main__':
    unittest.main()
