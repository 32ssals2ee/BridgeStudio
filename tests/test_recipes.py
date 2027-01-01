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
from urllib.parse import urlencode

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'web')]
import test_resources
from agentbridge import config, plugins
from agentbridge.services import lora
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

    def test_stack_filter_keeps_weight_diffs_and_name_queries(self):
        self.page()
        source = self.create('original', stack(0.7, 'B', 'A'))
        variant = self.create('variant', stack(0.700001, 'B', 'A', artist='new'))
        self.create('weight', stack(0.8, 'B', 'A'))
        self.create('order', stack(0.7, 'A', 'B', artist='new'))
        candidate = self.create('unknown', stack(0.7, 'B', 'A', artist='new', model_version='?'))
        filters = dict(relation='stack', relative_to=source['recipe_id'])
        self.assertEqual(list(map(ref, self.page(filters=filters)['items'])), [variant])
        self.assertEqual(self.page(filters={'loras_exact': ['B', 'A', 'A']})['counts']['recipe'], 5)
        self.assertEqual(self.page(filters={'loras_exact': ['B', 'A']})['counts']['recipe'], 0)
        unknown, = self.page(filters=dict(filters, relation='candidate'))['items']
        self.assertEqual(ref(unknown), candidate)
        diff = next(row['diff'] for row in self.detail(source)['related'] if ref(row) == variant)
        self.assertEqual(diff['changes'], ['artist'])
        self.assertEqual(diff['weights'][2]['model_delta'], 0.000001)
        self.post('exclude', recipe=variant, target=source)
        self.assertEqual(self.page(filters=filters)['items'], [])
        self.post('undo')
        self.post('update', recipe=source, snapshot=stack(0.7, 'B', 'A', model_version='?'))
        self.assertEqual(self.page(filters=filters)['items'], [])

    def bind_inventory(self, folder, instance='default'):
        settings = self.home / 'config.json'
        settings.write_text(json.dumps({'instances': [{'id': instance, 'comfy_lora_dir': str(folder)}],
                                        'active_instance': instance}), encoding='utf8')
        config.load(settings)
        token = api._HOST_PATHS.set(api.InstancePaths(self.state, self.output, instance))
        self.addCleanup(api._HOST_PATHS.reset, token)

    def test_lora_files_resolved_once_before_filtering_and_folding(self):
        folder = self.home / 'loras'
        for name in ('one/A.safetensors', 'two/B.pt', 'one/B.pt'):
            path = folder / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.touch()
        image = self.image(1)
        self.image(2)
        self.page()
        found = self.create('found', stack(0.7, 'A', 'two/B.pt'))
        absent = self.create('absent', stack(0.8, 'B', 'C'))
        self.create('ambiguous', stack(0.8, 'B'))
        self.create('invalid', stack(0.8, '../A'))
        self.create('unnamed', stack(0.8, ''))
        self.create('legacy', {'style_words': 'ink'})
        self.create('words', stack(groups=[]))
        disabled = stack(0.8, 'C')
        for row in disabled['groups'][0]['loras']:
            row['active'] = False
        self.create('disabled', disabled)
        for recipe in (found, absent):
            self.post('link', recipe=recipe, image=image)
        self.post('merge', recipe=absent, target=found)
        with patch.multiple(config, _cache=None, _active_path=None), patch.object(
                lora, 'scan_loras', wraps=lora.scan_loras) as scan:
            self.bind_inventory(folder)
            self.page(filters={'loras_all': ['A']})
            with self.assertRaises(CliError):
                self.page(filters={'lora_status': 'available'})
            scan.assert_not_called()
            page = self.page(filters={'lora_status': 'complete'})
            scan.assert_called_once_with(with_meta=False, source='fs')
            self.assertEqual({row['title'] for row in page['items']}, {'found', 'disabled', 'words'})
            missing = dict(lora_status='missing', status='available', loras_all=['C'])
            family, = self.page('family', filters=missing)['items']
            self.assertEqual((family['recipe_count'], ref(family['recipe'])), (1, absent))
            item, = self.page('image', filters=missing)['items']
            self.assertEqual(list(map(ref, item['recipes'])), [absent])
            unknown = self.page(filters={'lora_status': 'unknown'})
            self.assertEqual({row['title'] for row in unknown['items']}, {'ambiguous', 'invalid', 'unnamed', 'legacy'})
            self.assertEqual(unknown['counts']['image'], 0)
            self.assertEqual(scan.call_count, 4)

    def test_lora_files_refresh_and_bind_cursor_to_instance(self):
        self.page()
        self.create('a', stack())
        self.create('b', stack(0.8))
        self.create('words', stack(groups=[]))
        filters = {'lora_status': 'complete'}
        folder = self.home / 'loras'
        with patch.multiple(config, _cache=None, _active_path=None):
            self.bind_inventory(folder)
            self.assertEqual(self.page(filters={'lora_status': 'unknown'})['counts']['recipe'], 2)
            self.assertEqual(self.page(filters=filters)['items'][0]['title'], 'words')
            folder.mkdir()
            path = folder / 'A.safetensors'
            path.touch()
            cursor = self.page(filters=filters, limit=1)['next_cursor']
            self.assertEqual(len(self.page(filters=filters, cursor=cursor)['items']), 2)
            path.unlink()
            with self.assertRaises(CliError):
                self.page(filters=filters, cursor=cursor)
            self.assertEqual(self.page(filters={'lora_status': 'missing'})['counts']['recipe'], 2)
            with patch.object(lora, 'scan_loras', return_value=[]), patch.object(Path, 'iterdir', side_effect=PermissionError):
                self.assertEqual(self.page(filters={'lora_status': 'unknown'})['counts']['recipe'], 2)
            path.touch()
            self.bind_inventory(folder, 'other')
            with self.assertRaises(CliError):
                self.page(filters=filters, cursor=cursor)
            with patch.object(lora, 'scan_loras', side_effect=PermissionError):
                self.assertEqual(self.page(filters={'lora_status': 'unknown'})['counts']['recipe'], 2)

            def switch_during_scan(**kwargs):
                self.bind_inventory(folder, 'new')
                return []

            with patch.object(lora, 'scan_loras', side_effect=switch_during_scan), self.assertRaises(CliError) as error:
                self.page(filters=filters)
            self.assertEqual(error.exception.code, 'asset_conflict')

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

    def test_registered_example_uses_its_own_terms_and_survives_restore(self):
        image = self.image(19)
        body = dict(scope=self.scope, targets=['default-styles'], style_words='charcoal', model='base',
                    model_version='1', tags=['drawing'], image=image)
        saved = self.caps['asset.contribute'](body)
        self.assertTrue(self.caps['asset.contribute'](body)['duplicate'])
        filters = dict(collection='default-styles', q='charcoal', tags_all=['drawing'], source='text')
        row, = self.page(filters=filters)['items']
        self.assertFalse(row['candidate'])
        self.assertEqual(row['cover']['resource_id'], image['resource_id'])
        self.assertEqual(row['cover']['version'], image['version'])
        recipe = ref(row)
        self.assertEqual(self.detail(recipe)['source']['image'], image)
        self.assertNotIn('example_image', self.detail(recipe)['snapshot'])
        self.post('unlink', recipe=recipe, image=image)
        self.assertEqual(self.detail(recipe)['images'], [])
        self.post('undo')
        self.post('rebuild')
        self.assertEqual(self.detail(recipe)['images'][0]['recipe_version'], recipe['version'])
        self.post('unlink', recipe=recipe, image=image)
        self.post('link', recipe=recipe, image=image)
        self.assertEqual(self.page(filters=filters)['items'], [row])
        original = self.index.resolve(image['resource_id'], image['version'])
        self.index.soft_delete(original)
        self.assertIsNone(self.page(filters=filters)['items'][0]['cover'])
        self.index.restore(original)
        self.assertEqual(self.page(filters=filters)['items'], [row])
        self.index.soft_delete(saved['id'])
        self.assertEqual(self.page()['counts'], dict(image=1, recipe=0, family=0))
        self.index.restore(saved['id'])
        self.assertEqual(self.page(filters=filters)['items'], [row])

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

    def test_manager_projection_upgrades_both_indexes_without_changing_sources(self):
        row = dict(name='ink', version='v1', active=True, model_weight=.75, clip_weight=0)
        groups = [dict(stage='moss', active=False, loras=[row, dict(row, active=False)]),
                  dict(stage='k2', active=True, loras=[dict(row, name='wash')])]
        body = dict(scope=self.scope, slug='sample', groups=groups, targets=['default-styles'])
        saved = self.routes['POST', '/api/intake/assets/style']({}, body)
        handle = dict(scope=self.scope, **test_resources.ref(saved))
        filters = dict(loras_exact=['wash'], loras_none=['ink'])
        current, = self.page(filters=filters)['items']
        original = self.detail(current)
        self.assertEqual(original['snapshot']['groups'], groups)
        self.assertEqual(original['lora_count'], 1)
        with self.index._transaction(write=True) as db:
            # 模拟旧的逐行投影，两个进度均已经追平。
            for kind, key in [('catalog', 'asset_id'), ('recipe', 'seq')]:
                db.execute(f'DROP INDEX {kind}_member_v2')
                db.execute(f'CREATE INDEX {kind}_member ON {kind}_loras(name,active,{key})')
                db.execute(f'UPDATE {kind}_loras SET active=1 WHERE position=0')
            db.execute('UPDATE catalog_items SET lora_count=2')
            db.execute('UPDATE recipe_cards SET lora_count=2')
        for explicit in [False, True]:
            if explicit:
                catalog.sync(self.index, rebuild=True)
                self.post('rebuild')
            asset, = catalog.page(self.index, dict(view='resource', filters=filters), self.scope)['items']
            self.assertEqual(asset['lora_count'], 1)
            head, = self.page(filters=filters)['items']
            self.assertEqual(head['lora_count'], 1)
            self.assertEqual(ref(head), ref(current))
            self.assertEqual(self.detail(head)['snapshot'], original['snapshot'])
            self.assertEqual(resources.source(handle)['style']['groups'], groups)

    def test_versioned_text_variants_require_live_lineage_and_complete_members(self):
        group = dict(stack()['groups'][0], active=False, version='ink-1')
        saved = self.caps['asset.contribute'](dict(targets=['default-styles'], editable_groups=True,
                                                   positive='sample', groups=[group]))
        parent, = self.page()['items']
        original = self.detail(parent)['snapshot']
        changed = dict(group, loras=[dict(group['loras'][0], clip_weight=-.375)])
        snapshot = dict(original, derived_from=ref(parent), groups=[changed])
        variant = self.create('edit', snapshot)
        self.assertTrue(self.detail(variant)['candidate'])
        self.assertTrue(self.detail(variant)['source']['editable_groups'])
        again = self.create('next', dict(snapshot, derived_from=variant))
        self.assertTrue(self.detail(again)['source']['editable_groups'])
        complete = self.create('complete', dict(snapshot, derived_from=variant, model='base',
                                                model_version='1', style_words='ink'))
        self.assertFalse(self.detail(complete)['candidate'])
        for incomplete in (original, dict(snapshot, groups=[dict(changed, version='?')]),
                           dict(snapshot, groups=[dict(changed, loras=[dict(changed['loras'][0], version='')])])):
            item = self.detail(self.create('legacy', incomplete))
            self.assertTrue(item['candidate'])
            self.assertNotIn('editable_groups', item['source'])
        self.post('rebuild')
        self.assertEqual(self.detail(parent)['snapshot'], original)
        self.assertEqual(self.detail(variant)['snapshot'], snapshot)
        self.index.soft_delete(saved['id'])
        self.assertNotIn('editable_groups', self.detail(again)['source'])
        self.index.restore(saved['id'])
        self.assertTrue(self.detail(again)['source']['editable_groups'])

    def test_old_group_version_candidates_reindex_without_merging_separate_records(self):
        data = stack()
        data['groups'][0]['version'] = 'ink-1'
        for n in (1, 2):
            self.index.import_image(picture(n), style=dict(data, slug=str(n)))
        identity = recipe_store.recipe_model.analyze(data)
        with patch.object(recipe_store.recipe_model, 'analyze', return_value=dict(identity, exact=None, family=None)):
            old = self.page()['items']
        self.assertEqual(len(old), 2)
        with self.index._transaction(write=True) as db:
            db.execute('DROP INDEX recipe_family_v2')
            db.execute('CREATE INDEX recipe_family ON recipe_cards(auto_family,seq)')
        current = self.page()['items']
        self.assertCountEqual(list(map(ref, current)), list(map(ref, old)))
        self.assertEqual(sum(not row['candidate'] for row in current), 1)
        for row in old:
            self.assertFalse(self.detail(row)['candidate'])
            self.assertEqual(self.detail(row)['snapshot']['groups'], data['groups'])

    def test_preexisting_separate_candidates_survive_rebuild(self):
        data = stack()
        data['groups'][0]['active'] = False
        for n in (1, 2):
            self.index.import_image(picture(n), style=dict(data, slug=str(n)))
        identity = recipe_store.recipe_model.analyze(data)
        with patch.object(recipe_store.recipe_model, 'analyze', return_value=dict(identity, exact=None, family=None)):
            old = self.page()['items']
        self.assertEqual(len(old), 2)
        self.post('rebuild')
        self.assertCountEqual([ref(r) for r in self.page()['items']], [ref(r) for r in old])
        for head in old:
            self.assertEqual(self.detail(head)['snapshot']['groups'], data['groups'])

    def test_dual_archive_sync_and_rebuild_keep_unedited_side_and_original_version(self):
        library = next(lib for lib in api.libs.load_registry(api.registry_path(self.state), self.state)
                       if lib['id'] == 'default-styles')
        rows = [dict(name='A', version=str(i), model_weight=i * .0123456789, clip_weight=-.1,
                     active=i % 2 == 0) for i in range(16)]
        groups = [dict(stage='moss', active=True, loras=rows), dict(stage='k2', active=False, loras=rows)]
        payload = dict(title='Pair', source='archive', model='base', model_version='v1', style_words='ink')
        path = Path(api.libs.import_style(library, dict(payload, groups=groups), self.state)['path'])
        before = path.read_bytes()
        old, = self.page()['items']
        self.assertEqual(old['lora_count'], 8)
        self.assertFalse(old['candidate'])
        modified = self.detail(old)['snapshot']['groups']
        modified[0]['loras'][1]['clip_weight'] = 0
        result = api.libs.import_style(library, dict(payload, groups=modified), self.state)
        self.assertFalse(result['skipped'])
        for action in ('sync', 'rebuild'):
            self.post(action)
            heads = self.page()['items']
            self.assertEqual(len(heads), 2)
            new, = [r for r in heads if r['recipe_id'] != old['recipe_id']]
            self.assertEqual(self.detail(old)['snapshot']['groups'], groups)
            self.assertEqual(self.detail(new)['snapshot']['groups'], modified)
            self.assertEqual(self.detail(new)['snapshot']['groups'][1], groups[1])
            self.assertEqual(path.read_bytes(), before)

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
        folder = self.home / 'loras'
        folder.mkdir()
        settings.write_text(json.dumps({'output_dir': str(self.output), 'comfy_lora_dir': str(folder)}), encoding='utf8')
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

                def request(body=None, *, status=None):
                    query = '?' + urlencode({'filters': json.dumps({'lora_status': status})}) if status else ''
                    with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
                        client.request('GET' if body is None else 'POST', PATH + query,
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
                self.assertEqual(request(status='missing')['items'], [preset])
                (folder / 'L.safetensors').touch()
                self.assertEqual(request(status='complete')['items'], [preset])
                active.pop()
                request(dict(action='sync', scope=page['scope'], revision=page['revision']))
                self.assertEqual(request()['items'], page['items'])


if __name__ == '__main__':
    unittest.main()
