"""旧画风档案与可选工作流的只读转换。"""
import hashlib
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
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
from intake import capabilities
from intake.intake_core import api, lib_styles, recipe_archives, thumbs
from test_intake_paths import picture


class Archives(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        vault = lib_styles._io._ACTIVE_VAULT
        self.addCleanup(vault.reset, vault.set(self.state))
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

    def save(self, groups, **fields):
        payload = dict(title='Wash', source='workflow:source', model='base', model_version='v1',
                       style_words='wash', groups=groups, **fields)
        return api.libs.import_style(dict(path='styles'), payload, self.state)

    def test_single_pair_and_save_as_preserve_every_row(self):
        def side(stage, enabled):
            rows = [dict(name='ink', active=i % 4 != 1, model_weight=.5 + i * 1e-8,
                         clip_weight=0 if i % 2 else -1e-12, version=str(i)) for i in range(16)]
            return dict(stage=stage, unet=stage + '.safetensors', version='source-1', active=enabled, loras=rows)

        moss, k2 = side('moss', True), side('k2', False)
        originals = {}
        for groups in ([moss], [k2], [moss, k2]):
            saved = self.save(groups)
            self.assertFalse(saved['skipped'])
            path = Path(saved['path'])
            originals[path] = path.read_bytes()
            self.assertEqual(api.libs.read_md(path)['archive_groups'], groups)
        pair = next(i for i in api.styles(state=self.state, vault=self.state)['items'] if i['file'] == path.name)
        self.assertEqual(pair['archive_status'], 'complete')
        self.assertEqual(pair['archive_groups'], [moss, k2])
        self.assertEqual([g['stage'] for g in pair['groups']], ['moss'])
        self.assertEqual(len(pair['inactive']), 20)
        self.assertEqual(len(pair['groups'][0]['loras']), 12)
        edited = pair['archive_groups']
        edited[0]['loras'][1]['clip_weight'] = .123456789012345
        self.assertEqual(self.save([moss, k2])['path'], str(path))
        variants = [edited, [k2, moss], [moss, dict(k2, active=True)],
                    [k2, dict(k2, loras=[])], [moss, dict(k2, loras=k2['loras'][::-1])]]
        for groups in variants:
            result = self.save(groups)
            self.assertFalse(result['skipped'])
            self.assertEqual(api.libs.read_md(Path(result['path']))['archive_groups'], groups)
        entries = {item['source']['file']: item for item in self.collect()}
        self.assertEqual(entries[path.name]['snapshot']['groups'], [moss, k2])
        self.assertEqual(entries[path.name]['source']['source'], 'workflow:source')
        self.assertEqual(entries[path.name]['source']['archive_version'], pair['archive_version'])
        self.assertEqual(entries[path.name]['snapshot']['model_version'], 'v1')
        self.assertIn(edited, [item['snapshot']['groups'] for item in entries.values()])
        for path, before in originals.items():
            self.assertEqual(path.read_bytes(), before)

    def test_capability_and_cross_library_identity(self):
        flat = [dict(stage=stage, name='wash', active=False, strength=.7, clip_strength=0, version='a')
                for stage in ('moss', 'k2', 'moss')]
        saved = capabilities.cap_style_save(dict(loras=flat))
        item, = capabilities.cap_style_list()['items']
        self.assertEqual(item['loras'], [])
        self.assertEqual(item['model'], '')
        groups = item['archive_groups']
        self.assertEqual([g['stage'] for g in groups], ['moss', 'k2', 'moss'])
        self.assertTrue(capabilities.cap_style_save(dict(groups=groups))['duplicate'])
        groups[0]['active'] = False
        self.assertFalse(capabilities.cap_style_save(dict(groups=groups, loras=flat))['duplicate'])
        library = dict(type='style-md', id='s', path='styles')
        other = dict(library, id='other', path='second')
        payload = dict(groups=groups, source='toolflow')
        hit = api.libs.import_style(other, payload, self.state, cross_libs=[library, other])
        self.assertEqual(hit['duplicate_library']['id'], 's')
        groups[0]['loras'][0]['version'] = 'b'
        self.assertFalse(api.libs.import_style(other, payload, self.state, cross_libs=[library, other])['skipped'])
        self.assertEqual(api.libs.read_md(Path(saved['file']))['archive_groups'][0]['loras'][0]['version'], 'a')

    def test_visible_edits_invalid_records_and_ambiguous_legacy(self):
        row = dict(name='ink', active=True, model_weight=1, clip_weight=.75)
        path = Path(self.save([dict(loras=[row, dict(row, clip_weight=1)])],
                              positive='<!-- intake-stack-v1: fake -->')['path'])
        api.libs.pin(path, True)
        before = path.read_bytes().replace(b'Wash', b'Paper')
        path.write_bytes(before)
        valid, = self.collect()
        self.assertEqual(valid['snapshot']['groups'][0]['stage'], 'unknown')
        self.assertEqual(valid['source']['archive_status'], 'complete')
        marker = next(line for line in before.splitlines(True) if line.startswith(b'<!-- intake-stack-'))
        for changed in (before.replace(marker, marker * 2), before.replace(marker, b'<!-- intake-stack-v1: ? -->\n'),
                        before.replace(b'| 1.00 |', b'| 0.25 |'), before.replace(b'0.75,1.00', b'0.25,1.00')):
            path.write_bytes(changed)
            item, = api.collect_styles(self.state, self.state)
            self.assertEqual(item['archive_status'], 'conflict')
            self.assertNotIn('archive_groups', item)
            self.assertEqual(self.collect()[0]['source']['archive_status'], 'conflict')
            self.assertEqual(path.read_bytes(), changed)
        legacy = b''.join(line for line in before.splitlines(True)
                          if line != marker and not line.startswith(b'<!-- intake-clip-map:'))
        path.write_bytes(legacy)
        info = api.libs.read_md(path)
        self.assertEqual(info['archive_status'], 'conflict')
        self.assertEqual([r['clip_weight'] for r in info['groups'][0]['loras']], [1, 1])
        self.assertEqual(api.libs.clip_map_candidate(legacy.decode())[1], 'ambiguous')
        self.assertEqual(path.read_bytes(), legacy)

    def test_legacy_without_stage_stays_unknown_and_does_not_swallow_save_as(self):
        path = self.library / 'old.md'
        old = ('# Old\n- **底模**：**MOSS**\n## 启用清单\n- `ink` 0.7\n'
               '## 备注\n- CLIP 权重差异：`ink` 模型 0.7 / CLIP 0.1234567890123\n')
        path.write_text(old, encoding='utf8')
        original = path.read_bytes()
        entry, = self.collect()
        group, = entry['snapshot']['groups']
        self.assertEqual(group['stage'], 'unknown')
        self.assertEqual(group['loras'][0]['clip_weight'], .1234567890123)
        self.assertEqual(api.libs.clip_map_candidate(old), ('0.1234567890123', 'ok'))
        result = api.libs.import_style(dict(path='styles'), dict(model='MOSS', groups=[group]), self.state)
        self.assertFalse(result['skipped'])
        self.assertEqual(path.read_bytes(), original)

    def test_same_sample_different_versions(self):
        thumb = self.state / 'sample.png'
        thumb.write_bytes(picture(1))
        row = dict(name='ink', active=False, model_weight=.3, clip_weight=0, version='1')
        first = self.save([dict(stage='moss', loras=[row])], thumb_src=str(thumb))
        before = Path(first['path']).read_bytes()
        row['version'] = '2'
        second = self.save([dict(stage='moss', loras=[row])], thumb_src=str(thumb))
        self.assertFalse(second['skipped'])
        self.assertTrue(self.save([dict(stage='moss', loras=[row])], thumb_src=str(thumb))['skipped'])
        self.assertEqual(Path(first['path']).read_bytes(), before)

    def test_rejected_interrupted_and_concurrent_saves(self):
        groups = [dict(stage='k2', loras=[dict(name='ink', clip_weight=0)])]
        with self.assertRaises(api.CliError):
            self.save([dict(loras=[dict(name='ink', model_weight=float('inf'))])])
        with patch.object(lib_styles._io, '_replace_with_retry', side_effect=InterruptedError), self.assertRaises(InterruptedError):
            self.save(groups)
        self.assertFalse(list(self.library.glob('*.md')))
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(self.save, [groups, deepcopy(groups)]))
        self.assertEqual(sum(r['skipped'] for r in results), 1)
        self.assertEqual(len(self.collect()), 1)

    def test_archive_stack_source_and_cache(self):
        row = dict(name='ink', active=True, model_weight=.6000002, clip_weight=.75)
        saved = api.libs.import_style(dict(path='styles'), dict(
            title='云', source='workshop', positive='sky', negative='dust', model='base',
            trigger='wash', note='纸纹', sampler={'steps': 12, 'seed': 2**63 + 1}, asset_sha256='a' * 64,
            groups=[dict(stage='moss', loras=[row, dict(row, clip_weight=0),
                                             dict(row, active=False, clip_weight=-.25)])]), self.state)
        path = Path(saved['path'])
        # 旧档只有逐行 CLIP 映射，没有停用行所属的组与原位置。
        path.write_bytes(b''.join(line for line in path.read_bytes().splitlines(True)
                                  if not line.startswith(b'<!-- intake-stack-')))
        api.libs.pin(path, True)
        before = path.read_bytes()
        old, = api.collect_styles(self.state, self.state)
        self.assertEqual(old['archive_status'], 'legacy')
        self.assertNotIn('archive_groups', old)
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
            self.assertEqual(inactive['stage'], 'unknown')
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
