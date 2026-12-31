"""通过宿主读取画风候选并核对当前版本。"""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import test_recipes
from agentbridge import plugins
from intake_core import recipe_query, recipe_store, recipes, resources
from intake_core.errors import CliError
from test_intake_paths import picture
from test_recipes import ref, stack


class DrawRecipes(unittest.TestCase):
    def setUp(self):
        self.lib = test_recipes.Recipes()
        self.addCleanup(self.lib.doCleanups)
        self.lib.setUp()
        ctx = plugins.PluginContext('intake', HERE.parent / 'plugins/intake', {})
        resources.routes(ctx)
        self.enterContext(patch.object(plugins, 'discover', return_value=[ctx]))

    def draw(self, **payload):
        return plugins.call_capability('recipe.candidates', payload, plugin='intake')['result']

    def test_filter_then_fold_and_page_without_card_details(self):
        lib = self.lib
        lib.index.import_image(picture(1), style=stack(), tags=['one'])
        lib.index.import_image(picture(2), style=stack(), tags=['two'])
        first = ref(lib.page()['items'][0])
        second = lib.create('variant', stack(0.9))
        lib.post('favorite', recipe=second, value=True)
        lib.post('use', recipe=second)
        expected = lib.page()
        with patch.object(recipe_query, '_recipe', side_effect=AssertionError):
            page = self.draw(limit=1)
            tail = self.draw(limit=1, scope=page['scope'], cursor=page['next_cursor'])
            rows = page['items'] + tail['items']
            self.assertEqual(page['revision'], expected['revision'])
            self.assertEqual(page['scope'], lib.scope)
            self.assertIsNone(tail['next_cursor'])
            self.assertEqual([r['recipe'] for r in rows], list(map(ref, expected['items'])))
            self.assertEqual(rows[0]['family_id'], rows[1]['family_id'])
            self.assertNotIn('snapshot', rows[0])
            self.assertEqual(self.draw(filters={'tags_all': ['two']})['items'][0]['recipe'], first)
            self.assertEqual(self.draw(filters={'tags_all': ['one', 'two']})['items'], [])
            chosen, = self.draw(filters={'favorite': True, 'min_uses': 1})['items']
            self.assertEqual(chosen, dict(recipe=second, entry_id=second['recipe_id'], field='style',
                                          text='ink', favorite=True, uses=1, family_id=rows[0]['family_id']))
        with self.assertRaises(CliError):
            self.draw(cursor=page['next_cursor'], filters={'main': True})
        lib.post('split', recipe=second)
        with self.assertRaises(CliError) as stale:
            self.draw(cursor=page['next_cursor'])
        self.assertEqual(stale.exception.code, 'asset_conflict')

    def test_tag_stream_matches_catalog_after_edits_and_borrowed_images(self):
        lib = self.lib
        asset = lib.index.import_image(picture(7), tags=['paper', 'blue'])
        image = {key: asset[key] for key in ('resource_id', 'version')}
        image['scope'] = lib.scope
        saved = lib.caps['asset.contribute'](dict(scope=lib.scope, targets=['default-styles'],
                                                style_words='charcoal', tags=['drawing'], image=image))
        archive = dict(key='old', title='old', source={}, snapshot=stack(), asset_sha256=image['version'],
                       favorite=False, thumb_url='')
        with patch.object(recipe_store, 'archives', return_value=([archive], {saved['id']})):
            lib.page()
        manual = lib.create('manual', stack(0.9))
        lib.post('link', recipe=manual, image=image)
        lib.post('use', recipe=manual)

        def compare(filters):
            expected = lib.page(filters=filters)['items']
            batches = []
            with patch.object(recipe_query, 'prepare', side_effect=AssertionError('unexpected full view')):
                self.draw(filters=filters, consume=batches.extend, limit=1)
            self.assertEqual([row['recipe'] for row in batches], list(map(ref, expected)))
            for row, card in zip(batches, expected):
                for key in ('family_id', 'favorite', 'uses'):
                    self.assertEqual(row[key], card[key])
            return batches

        self.assertEqual(len(compare({})), 3)
        registered, = compare(dict(tags_all=['drawing']))
        self.assertTrue(registered['favorite'])
        self.assertEqual(len(compare(dict(tags_all=['paper', 'blue']))), 2)
        self.assertEqual(compare(dict(tags_any=['blue'], tags_none=['paper'])), [])
        lib.post('favorite', recipe=registered['recipe'], value=False)
        lib.post('unlink', recipe=manual, image=image)
        lib.post('split', recipe=manual)
        self.assertFalse(compare(dict(tags_all=['drawing']))[0]['favorite'])
        self.assertEqual(len(compare(dict(tags_any=['paper']))), 1)
        self.assertEqual(len(compare({})), 3)

    def test_consume_once_and_propagate_interruption(self):
        self.lib.page()
        for weight in (0.1, 0.2, 0.3):
            self.lib.create('variant', stack(weight))
        filters = {'lora_status': 'unknown'}
        expected = self.draw(filters=filters)
        batches = []
        with (patch.object(recipes, '_lora_inventory', wraps=recipes._lora_inventory) as inventory,
              patch.object(recipe_query, '_match', wraps=recipe_query._match) as match):
            result = self.draw(filters=filters, consume=batches.append, limit=2)
            inventory.assert_called_once()
            match.assert_called_once()
        self.assertEqual(result, dict(scope=self.lib.scope, revision=expected['revision']))
        self.assertEqual(list(map(len, batches)), [2, 1])
        self.assertEqual(batches[0] + batches[1], expected['items'])

        def cancel(items):
            raise CliError('cancelled', '停止抽取')

        with self.assertRaises(CliError) as error:
            self.draw(consume=cancel, limit=1)
        self.assertEqual(error.exception.code, 'cancelled')
        self.assertEqual(self.draw(filters=filters), expected)
        for params in [dict(consume=True), dict(consume=cancel, cursor='other')]:
            with self.assertRaises(CliError) as invalid:
                self.draw(**params)
            self.assertEqual(invalid.exception.code, 'bad_param')

    def test_current_version_and_original_artist(self):
        lib = self.lib
        lib.page()
        snapshot = stack(style_words='', artist='Artist A')
        old = lib.create('title', snapshot)
        candidate, = self.draw()['items']
        self.assertEqual(candidate['text'], 'Artist A')
        self.assertEqual(self.draw(recipe=old), dict(candidate, snapshot=snapshot))
        current = lib.post('update', recipe=old, snapshot=stack(style_words=''))['recipe']
        self.assertEqual(self.draw(recipe=current)['text'], 'title')
        self.assertEqual(lib.detail(old)['snapshot'], snapshot)
        with self.assertRaises(CliError) as stale:
            self.draw(recipe=old)
        self.assertEqual(stale.exception.code, 'asset_conflict')
        for payload in [dict(scope='other'), dict(recipe=dict(current, scope='other')),
                        dict(recipe=current, filters={}), dict(recipe={}), dict(path='other'),
                        dict(filters=[]), dict(limit=True), dict(limit=201), dict(limit=0)]:
            with self.subTest(payload=payload), self.assertRaises(CliError):
                self.draw(**payload)

    def test_local_admin_and_private_data(self):
        for role, remote in [('admin', '192.0.2.1'), ('viewer', '127.0.0.1')]:
            with plugins.request_context(role, remote), self.assertRaises(CliError) as denied:
                self.draw()
            self.assertEqual(denied.exception.code, 'forbidden')
        self.lib.page()
        recipe = self.lib.create('title', stack(params={'extra': ['source: ' + str(self.lib.frame)]}))
        self.assertNotIn(str(self.lib.frame), str(self.draw()))
        with self.assertRaises(CliError) as private:
            self.draw(recipe=recipe)
        self.assertNotIn(self.lib.frame.name, str(private.exception))


if __name__ == '__main__':
    unittest.main()
