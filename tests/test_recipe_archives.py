"""旧画风档案与可选工作流的只读转换。"""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT / 'plugins'), str(ROOT / 'tests')]
from agentbridge import plugins
from intake.intake_core import api, lib_styles, recipe_archives, thumbs
from test_intake_paths import picture


class Archives(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        self.library = self.state / 'styles'
        self.library.mkdir()
        for ctx in (patch.dict(os.environ, INTAKE_REGISTRY='', INTAKE_VAULT=''),
                    patch.multiple(api, _STATE_DIR=self.state, _VAULT_ROOT=None)):
            ctx.start()
            self.addCleanup(ctx.stop)
        api.registry_path(self.state).write_text(json.dumps([
            dict(type='style-md', id='s', name='旧库', path='styles'),
            dict(type='style-md', id='off', path='styles', enabled=False),
        ]), encoding='utf8')

    def collect(self):
        return recipe_archives.collect(self.state, {})

    def test_archive_stack_source_and_cache(self):
        row = dict(name='ink', active=True, model_weight=.6000002, clip_weight=.75)
        saved = api.libs.import_style(dict(path='styles'), dict(
            title='云', source='workshop', positive='sky', negative='dust', model='base',
            trigger='wash', note='纸纹', sampler={'steps': 12, 'seed': 2**63 + 1}, asset_sha256='a' * 64,
            groups=[dict(stage='moss', loras=[row, dict(row, clip_weight=0),
                                             dict(row, active=False, clip_weight=-.25)])]), self.state)
        path = Path(saved['path'])
        api.libs.pin(path, True)
        before = path.read_bytes()
        old, = api.collect_styles(self.state, self.state)
        self.assertEqual(len(old['groups'][0]['loras']), 2)
        self.assertNotIn('asset_sha256', old)
        with patch.object(lib_styles, 'read_md', side_effect=AssertionError('重复解析')):
            item, = self.collect()
            snapshot = item['snapshot']
            self.assertEqual(snapshot['model'], 'base')
            self.assertEqual(snapshot['positive'], 'sky')
            self.assertEqual(snapshot['sampler'], {'steps': 12, 'seed_text': str(2**63 + 1)})
            active, inactive = snapshot['groups']
            self.assertEqual(active['stage'], 'moss')
            self.assertEqual([r['clip_weight'] for r in active['loras']], [.75, 0])
            self.assertEqual(active['loras'][0]['model_weight'], .6000002)
            self.assertFalse(inactive['loras'][0]['active'])
            self.assertEqual(inactive['loras'][0]['clip_weight'], -.25)
            self.assertEqual(item['source']['aliases'], ['云'])
            self.assertEqual(item['source']['note'], '纸纹')
            self.assertEqual(item['source']['source'], 'workshop')
            self.assertTrue(item['favorite'])
            self.assertEqual(item['asset_sha256'], 'a' * 64)
            self.assertEqual(item['thumb_url'], old['thumb_url'])
            active['loras'].clear()
            self.assertEqual(len(self.collect()[0]['snapshot']['groups'][0]['loras']), 2)
        self.assertEqual(path.read_bytes(), before)
        path.write_bytes(before.replace('云'.encode(), '云层'.encode()))
        updated, = self.collect()
        self.assertEqual(updated['key'], item['key'])
        self.assertEqual(updated['title'], '云层')

    def test_old_image_digest_backfill_and_isolation(self):
        data = picture(9)
        old_hash = hashlib.sha1(data).hexdigest()
        folder = self.library / 'images'
        folder.mkdir()
        sample = folder / 'sample.png'
        sample.write_bytes(data)
        (self.library / 'one.md').write_text('# One', encoding='utf8')
        api.libs.save_style_index(self.state, {'one.md': dict(image='images/sample.png', sha1=old_hash)})
        other = self.state / 'hidden.png'
        other.write_bytes(picture(3))
        (self.library / 'two.md').write_text(f'# Two\n- **来源**：{other}\n- 示例图：../hidden.png', encoding='utf8')
        before = set(self.state.rglob('*'))
        one, two = self.collect()
        self.assertEqual(one['asset_sha256'], hashlib.sha256(data).hexdigest())
        self.assertEqual(one['thumb_url'], thumbs.thumb_url(old_hash, ''))
        self.assertFalse(two['asset_sha256'] or two['thumb_url'])
        self.assertNotIn(str(self.state), str(two))
        self.assertEqual(set(self.state.rglob('*')), before)
        with patch.object(recipe_archives, '_read_limited', side_effect=api.CliError('bad_param', 'large')):
            missing, other = self.collect()
            self.assertEqual(missing['source']['image_status'], 'unavailable')
            self.assertEqual(missing['title'], 'One')
            self.assertEqual(other['title'], 'Two')
        sample.write_bytes(picture(5))
        self.assertFalse(self.collect()[0]['asset_sha256'])

    def test_optional_sources_and_local_admin(self):
        row = dict(name='ink', active=True, strength=.7000001, clipStrength=0)
        style = dict(name='云', workflow='demo', chain=['base', '云'], extends='base',
                     params={'positive': 'sky'}, lora=[row, dict(row, active=False)])

        def capability(name, payload, plugin):
            if plugin == 'style':
                self.assertEqual((name, payload), ('style.snapshots', {}))
                return {'result': {'instance_id': 'demo', 'items': [style, {'name': 'bad', 'error': 'invalid_style'}]}}
            self.assertEqual((plugin, name), ('annotations', 'annotations.query'))
            self.assertEqual(payload['keys'], [dict(type='style', id='["云"]')])
            return {'result': {'items': [dict(payload['keys'][0], favorite=True, note='memo')]}}

        with patch.object(plugins, 'call_capability', side_effect=capability) as call:
            self.assertEqual(self.collect(), [])
            with plugins.request_context('viewer', '127.0.0.1'):
                self.assertEqual(self.collect(), [])
            with plugins.request_context('admin', '127.0.0.1'):
                with patch.object(api, '_STANDALONE', True):
                    self.assertEqual(self.collect(), [])
                call.assert_not_called()
                token = api._HOST_PATHS.set(api.InstancePaths(self.state, self.state, 'different'))
                try:
                    with self.assertRaises(api.CliError) as caught:
                        self.collect()
                    self.assertEqual(caught.exception.code, 'asset_conflict')
                finally:
                    api._HOST_PATHS.reset(token)
                item, = self.collect()
                self.assertTrue(item['favorite'])
                self.assertEqual(item['source']['annotation']['note'], 'memo')
                snap = item['snapshot']
                self.assertEqual(snap['params'], style['params'])
                self.assertEqual(snap['workflow'], style['workflow'])
                self.assertEqual(snap['chain'], style['chain'])
                first, last = snap['groups'][0]['loras']
                self.assertEqual((first['model_weight'], first['clip_weight']), (.7000001, 0))
                self.assertFalse(last['active'])
                call.side_effect = api.CliError('capability_not_found', 'missing')
                self.assertEqual(self.collect(), [])

    def test_scoped_asset_favorites(self):
        self.assertIsNone(recipe_archives.asset_favorites('a'))
        with plugins.request_context('admin', '127.0.0.1'), patch.object(
                plugins, 'capability_providers', return_value=[]) as providers:
            self.assertIsNone(recipe_archives.asset_favorites('a'))
            providers.return_value = [{'plugin': 'annotations'}]
            page = dict(items=[{'id': key} for key in [
                '["a","3"]', '["b","8"]', '[]', '["a",4]', '["a","0"]', 'bad', '["a","9223372036854775808"]',
            ]], total=7)
            with patch.object(plugins, 'call_capability', return_value={'result': page}) as call:
                self.assertEqual(recipe_archives.asset_favorites('a'), {3})
                call.assert_called_once_with('annotations.query', dict(type='asset', favorite=True, offset=0, limit=100),
                                             plugin='annotations')


if __name__ == '__main__':
    unittest.main()
