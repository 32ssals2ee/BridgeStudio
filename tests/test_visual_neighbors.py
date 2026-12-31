"""真实素材实例、路由及可清理缓存上的离线视觉检索。"""
import importlib
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_previews
from agentbridge import plugins
from agentbridge.output import CliError
from agentbridge.services import ai_cache, storage


ROUTE = '/api/intake/recipes'


def picture(color, number=0):
    frame = Image.new('RGB', (180, 90), color)
    frame.putpixel((0, 0), (number, 10, 10))
    stream = io.BytesIO()
    frame.save(stream, 'PNG')
    return stream.getvalue()


class VisualNeighbors(unittest.TestCase):
    def setUp(self):
        self.host = host = test_previews.Previews()
        self.addCleanup(host.doCleanups)
        host.setUp()
        self.index = host.intake._in_instance(host.resources.open_index)()
        self.visual = importlib.import_module(host.intake.__name__ + '.intake_core.visual_neighbors')
        self.anchor = host.asset

    def ref(self, row):
        return dict(scope=self.host.scope, resource_id=row['resource_id'], version=row['version'])

    def add(self, number=0, color='teal', micro=True, **kwargs):
        raw = picture(color, number)
        preview = self.host.resources._preview_bytes(raw) if micro else None
        return self.ref(self.index.import_image(raw, preview=preview, **kwargs))

    def search(self, image=None, **kwargs):
        return self.host.get(ROUTE, view='visual', **(image or self.anchor), **kwargs)

    def write(self, action, **kwargs):
        page = self.host.get(ROUTE, view='recipe', limit=1)
        data = dict(scope=page['scope'], revision=page['revision'], action=action, **kwargs)
        return plugins.call_route(self.host.routes['POST', ROUTE], {}, data)

    def create(self, name, image):
        recipe = self.write('create', title=name, snapshot=dict(style_words=name, groups=[]))['recipe']
        self.write('link', image=image, recipe=recipe)
        return recipe

    def test_no_parameters_no_lora_and_color_without_layout(self):
        blank = self.add()
        self.add(1, 'red')
        example = self.index.import_text(style=dict(style_words='ink', groups=[]),
                                         preview=self.host.resources._preview_bytes(picture('teal')))
        text = self.ref(self.index.import_text(prompt={'positive': 'no image'}))
        self.host.denied('not_found', ROUTE, view='visual', **text)
        result = self.search()
        self.assertEqual((result['checked'], result['skipped']), (3, 0))
        rows = {r['resource_id']: r for r in result['items']}
        self.assertEqual(set(rows), {blank['resource_id'], example['resource_id']})
        self.assertFalse(rows[blank['resource_id']]['suggested'])
        self.assertTrue(rows[example['resource_id']]['suggested'])
        self.assertEqual(rows[example['resource_id']]['recipes'][0]['lora_count'], 0)
        frame = Image.new('RGB', (80, 80), 'black')
        frame.paste('white', (0, 0, 40, 80))
        features = []
        for image in (frame, frame.transpose(Image.Transpose.FLIP_LEFT_RIGHT)):
            raw = io.BytesIO()
            image.save(raw, 'PNG')
            features.append(self.visual._features(raw.getvalue()))
        score = self.visual._compare(*features)
        self.assertEqual(score['color'], 100)
        self.assertFalse(score['suggested'])

    def test_historical_links_manual_groups_exclusion_rebuild_and_undo(self):
        target = self.add()
        left = self.create('left', self.anchor)
        old = self.create('original', target)
        current = self.write('update', recipe=old, title='edited', snapshot=dict(style_words='new', groups=[]))['recipe']
        self.write('split', recipe=current)
        detail = self.host.get(ROUTE, view='recipe', **old)['item']
        item, = self.search()['items']
        link, = item['recipes']
        self.assertEqual((link['title'], link['version'], link['current_version'], link['family_id']),
                         ('original', old['version'], current['version'], detail['family_id']))
        self.assertTrue(item['suggested'])
        self.write('exclude', recipe=left, target=current)
        item, = self.search()['items']
        self.assertEqual((item['recipes'], item['suggested'], item['excluded']), ([], False, True))
        self.assertTrue(self.write('exclude_visual', image=self.anchor, target=target)['changed'])
        self.assertFalse(self.write('exclude_visual', image=target, target=self.anchor)['changed'])
        self.write('rebuild')
        self.assertEqual(self.search()['items'], [])
        self.assertEqual(self.search(target)['items'], [])
        self.write('undo')
        self.assertTrue(self.search()['items'][0]['excluded'])
        self.write('undo')
        self.assertEqual(self.search()['items'][0]['recipes'], [link])
        self.assertEqual(self.host.get(ROUTE, view='recipe', **old)['item'], detail)

    def test_batch_resume_budget_stale_cursor_and_recovery(self):
        images = [self.add(i, micro=False) for i in range(4)]
        first = self.search()
        self.assertEqual(first['checked'], 2)
        second = self.search(cursor=first['next_cursor'])
        self.assertIsNone(second['next_cursor'])
        self.assertCountEqual([self.ref(r) for r in first['items'] + second['items']], images)
        self.host.denied('bad_param', ROUTE, view='visual', cursor=first['next_cursor'], **images[0])
        with patch.object(storage, 'budgets', return_value=dict(storage.budgets(), index_batch=1)):
            self.assertEqual(self.search()['checked'], 1)
        self.host.post('trash', **images[0])
        self.host.denied('asset_conflict', ROUTE, view='visual', cursor=first['next_cursor'], **self.anchor)
        self.assertNotIn(images[0], [self.ref(r) for r in self.search()['items']])
        self.host.post('restore', **images[0])
        recovered = self.search()
        self.assertEqual(recovered['items'], first['items'])
        self.assertNotEqual(recovered['next_cursor'], first['next_cursor'])

    def test_borrowed_image_and_direct_source_use_the_same_versions_as_detail(self):
        target = self.add(style={'style_words': 'direct', 'groups': []})
        self.index.import_text(style={'style_words': 'borrowed', 'groups': [], 'example_image': target})
        detail = self.host.get(ROUTE, view='image', **target)['item']
        item, = self.search()['items']
        self.assertEqual(len(item['recipes']), 2)
        self.assertCountEqual([r['version'] for r in detail['recipes']], [r['version'] for r in item['recipes']])
        self.assertEqual(self.host.get(ROUTE, view='image', **target)['item'], detail)

    def test_missing_manual_version_never_opens_the_current_head(self):
        target = self.add()
        recipe = self.create('ink', target)
        with self.index._transaction(write=True) as db:
            db.execute("UPDATE recipe_choices SET value='missing' WHERE kind='link' AND subject=?",
                       (recipe['recipe_id'],))
        row, = self.search()['items']
        self.assertFalse(row['suggested'])
        link, = row['recipes']
        self.assertTrue(link['missing'])
        self.assertEqual((link['version'], link['current_version']), ('missing', recipe['version']))

    def test_upgrade_preview_invalidates_only_affected_features(self):
        target = self.add(micro=False)
        self.search()
        self.assertEqual(self.add(), target)
        with patch.object(self.visual, '_features', wraps=self.visual._features) as build:
            item, = self.search()['items']
            self.assertTrue(item['preview_ready'])
            build.assert_called_once()

    def test_offline_cached_access_revocation_and_switch(self):
        target = self.add()
        self.host.output.rename(self.host.base / 'offline')
        first = self.search()
        self.assertEqual(self.ref(first['items'][0]), target)
        with patch.object(type(self.index), 'read_image', side_effect=AssertionError('read a cache hit')):
            self.assertEqual(self.search(), first)
            with patch.object(self.host.resources, '_roots', return_value=[]):
                self.host.denied('path_denied', ROUTE, view='visual', **self.anchor)
                self.assertEqual(self.search(target)['skipped'], 1)
        for user, remote in [('viewer', '127.0.0.1'), ('admin', '192.0.2.1')]:
            with plugins.request_context(user, remote):
                self.host.denied('forbidden', ROUTE, view='visual', **self.anchor)
        self.host.intake.api.update_settings({'asset_index': str(self.host.base / 'different.db')})
        self.host.denied('not_found', ROUTE, view='visual', **self.anchor)
        self.assertNotEqual(self.host.get(test_previews.ASSETS + '/scope')['scope'], self.host.scope)

    def test_disabling_a_scanned_style_library_hides_even_cached_neighbors(self):
        host = self.host
        api = host.intake.api
        state = host.intake._in_instance(api.state_dir)()
        path = host.base / 'samples'
        registry = api.registry_path(state)
        lib = api.libs.add_library(registry, None, name='example', lib_type='style-md', path=str(path))
        (path / 'images' / 'test.png').write_bytes(picture('teal', 3))
        host.post('scan', root='library', library=lib['id'], scope=host.scope)
        row, = self.search()['items']
        self.add(8)
        cursor = self.search(limit=1)['next_cursor']
        api.libs.update_library(registry, None, lib_id=lib['id'], enabled=False)
        host.denied('bad_param', ROUTE, view='visual', cursor=cursor, **self.anchor)
        self.assertEqual(self.search()['skipped'], 1)
        host.denied('path_denied', ROUTE, view='visual', **self.ref(row))
        api.libs.update_library(registry, None, lib_id=lib['id'], enabled=True)
        self.assertIn(row, self.search()['items'])

    def test_micro_missing_uses_existing_preview_and_unavailable_candidate_skips(self):
        self.host.image(test_previews.PREVIEW, 320, size=320, **self.anchor)
        self.add(color=(0, 118, 119))
        self.host.frame.unlink()
        obj = self.index.image_variant(self.host.asset_id, 'preview')
        self.index.object_path(obj['storage_key']).unlink()
        self.assertEqual(len(self.search()['items']), 1)
        missing = self.add(2, color=(20, 117, 120))
        obj = self.index.image_variant(self.index.resolve(missing['resource_id'], missing['version']), 'preview')
        self.index.object_path(obj['storage_key']).unlink()
        self.assertEqual(self.search()['skipped'], 1)
        self.host.denied('not_found', ROUTE, view='visual', **missing)

    def test_cache_invalidation_cleanup_and_zero_budget(self):
        target = self.add()
        first = self.search()
        self.assertEqual(ai_cache.usage()['entries'], 2)
        with patch.object(self.visual, '_features', wraps=self.visual._features) as build:
            self.search(target)
            build.assert_not_called()
            with patch.object(self.visual, '_METHOD', 'test.new-method'):
                self.assertEqual(self.search(), first)
            self.assertEqual(build.call_count, 2)
            ai_cache.clear_checked(ai_cache.cleanup_plan()['revision'])
            self.assertEqual(ai_cache.usage()['entries'], 0)
            with patch.object(storage, 'budgets', return_value=dict(storage.budgets(), ai_bytes=0)):
                self.assertEqual(self.search(), first)
                self.assertEqual(ai_cache.usage()['entries'], 0)
            self.assertEqual(build.call_count, 4)

    def test_invalid_reference_busy_interruption_and_concurrent_change(self):
        target = self.add()
        self.host.denied('bad_param', ROUTE, view='visual', scope=self.host.scope)
        self.host.denied('bad_param', ROUTE, view='visual', limit=201, **self.anchor)
        self.host.denied('asset_conflict', ROUTE, view='visual', **dict(target, version='old'))
        for invalid in [self.anchor, dict(target, scope='other'), dict(target, version='old')]:
            with self.assertRaises(CliError):
                self.write('exclude_visual', image=self.anchor, target=invalid)
        with self.visual._worker:
            self.host.denied('busy', ROUTE, view='visual', **self.anchor)
        with patch.object(plugins, 'browser_session_revoked', return_value=True):
            self.host.denied('forbidden', ROUTE, view='visual', **self.anchor)
        compare = self.visual._compare

        def mutate(*args):
            self.host.post('trash', **target)
            return compare(*args)

        with patch.object(self.visual, '_compare', side_effect=mutate):
            self.host.denied('asset_conflict', ROUTE, view='visual', **self.anchor)
        self.host.post('restore', **target)
        self.assertEqual(self.ref(self.search()['items'][0]), target)


if __name__ == '__main__':
    unittest.main()
