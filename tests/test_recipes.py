"""临时实例中的画风库三视图、历史版本、增量与人工调整。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from http.server import HTTPServer
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'web')]
import test_resources
from agentbridge import config, plugins
from intake_core import api, catalog, recipe_store, resources
from intake_core.errors import CliError
from test_intake_paths import picture


PATH = '/api/intake/recipes'


def stack(weight=0.7, *extra, **fields):
    loras = [dict(name=name, version='1', active=True, model_weight=weight, clip_weight=0.5)
             for name in ('A', *extra)]
    data = dict(model='base', model_version='1', style_words='ink', groups=[dict(stage='moss', loras=loras)],
                workflow='demo', params={'steps': 15})
    return dict(data, **fields)


def ref(row):
    return {key: row[key] for key in ('scope', 'recipe_id', 'version')}


class Recipes(unittest.TestCase):
    def setUp(self):
        test_resources.Resources.setUp(self)
        self.index = resources.open_index()
        self.scope = resources.index_scope(self.index.database)
        self.read = self.routes['GET', PATH]
        self.write = self.routes['POST', PATH]

    def page(self, view='recipe', **params):
        query = dict(scope=self.scope, view=view, **params)
        if 'filters' in query:
            query['filters'] = json.dumps(query['filters'])
        result = self.read({k: [str(v)] for k, v in query.items()})
        self.revision = result['revision']
        return result

    def post(self, action, **params):
        result = self.write({}, dict(scope=self.scope, revision=self.revision, action=action, **params))
        self.revision = result['revision']
        return result

    def create(self, title, snapshot):
        return self.post('create', title=title, snapshot=snapshot)['recipe']

    def detail(self, recipe):
        return self.page(recipe_id=recipe['recipe_id'], version=recipe['version'])['item']

    def image(self, n):
        row = self.index.import_image(picture(n))
        return dict(scope=self.scope, **test_resources.ref(row))

    def test_fold_only_after_filter_and_preserve_per_image_versions(self):
        first = self.index.import_image(picture(1), style=stack(slug='A1', note='note', seed=3), tags=['one'])
        self.index.import_image(picture(2), style=stack(slug='A2', author='author', seed=4), collections=['art'])
        self.assertTrue(self.index.import_image(picture(1))['duplicate'])
        result = self.page()
        self.assertEqual(result['counts'], dict(image=2, recipe=1, family=1))
        row, = result['items']
        self.assertEqual((row['image_count'], row['source_count']), (2, 2))
        recipe = ref(row)
        detail = self.detail(recipe)
        self.assertEqual({s['title'] for s in detail['sources']}, {'A1', 'A2'})
        self.assertEqual({self.detail(v)['snapshot']['seed'] for v in detail['versions']}, {3, 4})
        self.assertEqual(self.page('image', **test_resources.ref(first))['item']['recipes'][0]['version'],
                         recipe['version'])
        second = self.create('weights', stack(0.700001))
        third = self.create('combination', stack(0.7, 'B'))
        self.assertEqual(self.page()['counts'], dict(image=2, recipe=3, family=2))
        by_weight = {'lora_weight': {'name': 'A', 'model_min': 0.700001}, 'loras_exact': ['a']}
        family, = self.page('family', filters=by_weight)['items']
        self.assertEqual((family['main'], ref(family['recipe'])), (recipe, second))
        self.assertEqual(family['image_count'], 0)
        self.assertEqual(self.page(filters={'collection': 'art'})['items'][0]['image_count'], 1)
        self.assertEqual(self.page(filters={'tags_all': ['one']})['items'][0]['cover']['resource_id'], first['resource_id'])
        for relation, expected in [('weight', second), ('combination', third)]:
            match, = self.page(filters={'relation': relation, 'relative_to': recipe['recipe_id']})['items']
            self.assertEqual(ref(match), expected)
        variants = self.page('family', family_id=row['family_id'])['item']['recipes']
        self.assertTrue(variants[1]['diff']['weights'])
        self.assertEqual(self.page(filters={'q': 'author'})['counts'], dict(image=1, recipe=1, family=1))

    def test_archive_sync_and_existing_asset_favorite(self):
        image = self.image(9)
        asset_id = self.index.resolve(image['resource_id'], image['version'])
        library = next(lib for lib in api.libs.load_registry(api.registry_path(self.state), self.state)
                       if lib['id'] == 'default-styles')
        saved = api.libs.import_style(library, dict(title='Paper', positive='paint', note='first',
                                                   asset_sha256=image['version']), self.state)
        path = Path(saved['path'])
        previous = path.read_bytes()
        with patch.object(recipe_store.recipe_archives, 'asset_favorites', return_value={asset_id}):
            item, = self.page('image', filters={'favorite': True})['items']
        old, = item['recipes']
        detail = self.detail(old)
        self.assertEqual(detail['sources'][0]['note'], 'first')
        self.assertEqual(detail['cover']['resource_id'], image['resource_id'])
        self.assertEqual(path.read_bytes(), previous)
        path.write_bytes(previous.replace(b'first', b'second'))
        self.post('sync')
        latest, = self.page(filters={'collection': 'default-styles'})['items']
        self.assertEqual(latest['recipe_id'], old['recipe_id'])
        self.assertNotEqual(latest['version'], old['version'])
        self.assertEqual(self.detail(old)['source']['note'], 'first')
        self.assertEqual(self.detail(ref(latest))['source']['note'], 'second')
        self.assertTrue(self.page('image')['items'][0]['favorite'])
        self.post('favorite', image=image, value=False)
        self.assertFalse(self.page('image')['items'][0]['favorite'])
        self.post('undo')
        self.assertTrue(self.page('image')['items'][0]['favorite'])

    def test_unknown_image_multiple_links_updates_and_recovery(self):
        image = self.image(1)
        self.assertEqual(self.page('image')['items'][0]['recipes'], [])
        left = self.create('base', stack())
        self.assertEqual(self.create('base', stack()), left)
        right = self.create('other', stack(0.8, 'B', derived_from=left))
        for recipe in (left, right):
            self.post('link', recipe=recipe, image=image)
        self.assertFalse(self.post('link', recipe=right, image=image)['changed'])
        self.assertEqual(self.page('image')['counts'], dict(image=1, recipe=2, family=2))
        filtered = self.page('image', filters={'loras_all': ['B']})['items'][0]
        self.assertEqual(list(map(ref, filtered['recipes'])), [right])
        self.assertEqual(ref(self.page(filters={'relation': 'derived', 'relative_to': left['recipe_id']})['items'][0]), right)
        updated = self.post('update', recipe=left, snapshot=stack(0.9))['recipe']
        self.assertEqual(left['recipe_id'], updated['recipe_id'])
        self.assertNotEqual(left['version'], updated['version'])
        with self.assertRaises(CliError):
            self.post('main', recipe=left)
        self.post('unlink', recipe=right, image=image)
        self.assertEqual(ref(self.page('image')['items'][0]['recipes'][0]), left)
        self.assertEqual(self.detail(left)['snapshot'], stack())
        self.post('undo')
        self.post('rebuild')
        self.assertEqual(len(self.page('image')['items'][0]['recipes']), 2)
        self.assertEqual(self.detail(updated)['snapshot'], stack(0.9))
        self.assertEqual(self.detail(left)['current_version'], updated['version'])
        self.index.soft_delete(self.index.resolve(image['resource_id'], image['version']))
        self.assertEqual(self.page()['counts']['image'], 0)
        self.assertEqual(self.detail(updated)['images'], [])
        self.index.restore(self.index.resolve(image['resource_id'], image['version']))
        self.assertEqual(self.page()['counts']['image'], 1)

    def test_folded_manual_sources_can_link_the_selected_snapshot(self):
        image = self.image(12)
        self.page()
        first = self.create('first', stack())
        other = self.create('second', stack(workflow='another', params={'steps': 18}))
        self.assertEqual(first['recipe_id'], other['recipe_id'])
        self.post('link', recipe=other, image=image)
        self.assertEqual(ref(self.page('image')['items'][0]['recipes'][0]), other)
        self.post('update', recipe=first, snapshot=stack(0.75))
        self.assertEqual(self.detail(other)['snapshot']['params'], {'steps': 18})
        self.post('unlink', recipe=other, image=image)
        with self.assertRaises(CliError):
            self.post('link', recipe=other, image=image)
        self.assertEqual(self.page('image')['items'][0]['recipes'], [])

    def test_manual_choices_rebuild_reopen_and_undo(self):
        image = self.image(3)
        self.page()
        a = self.create('A', stack())
        b = self.create('B', stack(0.71))
        c = self.create('C', stack(0.7, 'B'))
        key = self.detail(a)['family_id']
        self.post('main', recipe=b)
        self.assertEqual(self.page('family', family_id=key)['item']['main'], b)
        self.post('split', recipe=b)
        self.post('rebuild')
        catalog.sync(resources.open_index(), rebuild=True)
        self.assertEqual(self.page()['counts']['family'], 3)
        self.post('undo')
        self.assertEqual(self.page('family', family_id=key)['item']['main'], b)
        self.post('merge', recipe=c, target=a)
        self.assertEqual(self.page()['counts']['family'], 1)
        self.post('exclude', recipe=a, target=c)
        self.assertNotIn(c, list(map(ref, self.detail(a)['related'])))
        self.post('undo')
        self.assertIn(c, list(map(ref, self.detail(a)['related'])))
        for field, value in [('recipe', a), ('image', image), ('family_id', key)]:
            self.post('favorite', value=True, **{field: value})
        self.post('use', recipe=b)
        self.post('rebuild')
        for view in ('recipe', 'family', 'image'):
            item, = self.page(view, filters={'favorite': True})['items']
            self.assertTrue(item['favorite'])
        self.assertEqual(ref(self.page(filters={'min_uses': 1, 'main': True})['items'][0]), b)
        self.assertEqual(self.page('family', family_id=key)['item']['recipe_count'], 3)

    def test_candidates_words_and_workflow_entry(self):
        unknown = stack()
        del unknown['groups'][0]['loras'][0]['version']
        for n in (4, 5):
            self.index.import_image(picture(n), style=unknown)
        self.assertEqual(self.page(filters={'candidate': True})['counts']['recipe'], 2)
        words = self.create('words', stack(groups=[], style_words='artist1', artist='artist1'))
        self.create('other', stack(groups=[], style_words='artist2'))
        self.assertEqual(ref(self.page(filters={'artist': 'Artist1', 'loras_exact': [], 'max_images': 0})['items'][0]), words)
        self.assertEqual(self.page()['counts']['family'], 4)
        more = self.create('more', stack(groups=[], style_words='artist1, wash'))
        related, = self.detail(words)['related']
        self.assertEqual((ref(related), related['relation']), (more, 'similar'))
        groups = [{'loras': [dict(name='X', active=False, model_weight=0.12345678, clip_weight=-0.35)]}]
        body = dict(scope=self.scope, slug='manual', targets=['default-styles'], groups=groups)
        self.routes['POST', '/api/intake/assets/style']({}, body)
        saved, = self.page(filters={'q': 'manual', 'collection': 'default-styles'})['items']
        self.assertTrue(saved['candidate'])
        self.assertEqual(self.detail(ref(saved))['snapshot']['groups'], groups)

    def test_atomic_progress_rebuild_and_concurrent_writers(self):
        self.page()
        for n in (6, 7):
            self.index.import_image(picture(n), style=stack(n / 10))
        project = recipe_store._project

        def interrupt(db, key):
            project(db, key)
            raise InterruptedError

        with patch.object(recipe_store, '_project', interrupt), self.assertRaises(InterruptedError):
            self.page()
        with self.index._transaction() as db:
            self.assertEqual(recipe_store._status(db)[0], 0)
            self.assertEqual(db.execute('SELECT count(*) FROM recipe_versions').fetchone()[0], 0)
        before = self.page()
        with patch.object(recipe_store, '_project', interrupt), self.assertRaises(InterruptedError):
            self.post('rebuild')
        self.assertEqual(self.page(), before)
        recipe = ref(before['items'][0])
        body = dict(scope=self.scope, revision=self.revision, action='use', recipe=recipe)

        def use(_):
            with plugins.request_context('admin', '127.0.0.1'):
                try:
                    return self.write({}, body)['revision']
                except CliError as error:
                    return error.code

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertCountEqual(pool.map(use, range(2)), [self.revision + 1, 'asset_conflict'])
        self.assertEqual(self.detail(recipe)['uses'], 1)
        with self.index._transaction(write=True) as db:
            db.execute('DROP TABLE recipe_loras')
        self.assertEqual(self.page()['counts'], before['counts'])
        with self.index._transaction() as db:
            self.assertFalse(db.execute('PRAGMA foreign_key_check').fetchall())

    def test_cursor_permissions_scope_and_rejections(self):
        self.page()
        for n in range(4):
            self.create(str(n), stack(n / 10))
        first = self.page(limit=2)
        token = first['next_cursor']
        second = self.page(limit=2, cursor=token)
        self.assertIsNone(second['next_cursor'])
        self.assertEqual(first['items'] + second['items'], self.page()['items'])
        for params in ({'limit': 0}, {'cursor': token, 'sort': 'oldest'}, {'cursor': token, 'filters': {'main': False}},
                       {'filters': {'favorite': 'true'}}, {'filters': {'loras_exact': 'A'}}, {'offset': 0}):
            with self.assertRaises(CliError):
                self.page(**params)
        recipe = ref(first['items'][0])
        for role, peer in [('viewer', '127.0.0.1'), ('admin', '203.0.113.1')]:
            with plugins.request_context(role, peer):
                with self.assertRaises(CliError):
                    self.page()
                with self.assertRaises(CliError):
                    self.post('split', recipe=recipe)
        for field in ('scope', 'version'):
            with self.assertRaises(CliError):
                self.post('split', recipe=dict(recipe, **{field: 'stale'}))
        self.post('split', recipe=recipe)
        with self.assertRaises(CliError):
            self.page(cursor=token)
        api.update_settings({'asset_index': str(self.state / 'another.sqlite3')})
        with self.assertRaises(CliError):
            self.detail(recipe)
        with self.assertRaises(CliError):
            self.post('main', recipe=recipe)
        self.assertEqual(self.read({})['items'], [])

    def test_host_routes_and_optional_presets(self):
        import server
        settings = self.home / 'config.json'
        settings.write_text(json.dumps({'output_dir': str(self.output)}), encoding='utf8')
        with patch.multiple(config, _data_root=self.home, _active_path=settings, _cache=None):
            active = []
            for name in ('intake', 'style'):
                ctx, entry = plugins._prepare(HERE.parent / 'plugins' / name)
                plugins._setup_local(ctx, entry)
                self.addCleanup(plugins._drop_package, ctx._package)
                active.append(ctx)
            with patch.object(plugins, 'discover', return_value=active):
                style = sys.modules[active[1]._package + '.service']
                style.define_style('local', workflow='demo', stack=[{'name': 'L', 'strength': 0.37}],
                                   params={'steps': 16})
                http = HTTPServer(('127.0.0.1', 0), server.Handler)
                thread = threading.Thread(target=http.serve_forever, args=(0.01,), daemon=True)
                thread.start()
                self.addCleanup(http.server_close)
                self.addCleanup(thread.join, 2)
                self.addCleanup(http.shutdown)
                session = server._new_session('admin')
                self.addCleanup(server._revoke_session, session)
                headers = {'Origin': 'http://127.0.0.1:' + str(http.server_port), 'Content-Type': 'application/json',
                           'Authorization': 'Bearer ' + session}

                def request(body=None):
                    with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
                        client.request('GET' if body is None else 'POST', PATH,
                                       None if body is None else json.dumps(body), headers)
                        response = client.getresponse()
                        raw = response.read()
                        self.assertEqual(response.status, 200, raw[:256])
                        result = json.loads(raw)['data']
                        self.assertNotIn(str(self.home), str(result))
                        return result

                page = request()
                preset, = page['items']
                self.assertEqual(preset['title'], 'local')
                self.assertTrue(preset['candidate'])
                active.pop()
                request(dict(action='sync', scope=page['scope'], revision=page['revision']))
                self.assertEqual(request()['items'], page['items'])


if __name__ == '__main__':
    unittest.main()
