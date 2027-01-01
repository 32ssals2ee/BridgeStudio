"""Offline unit tests for setup detection, field inference, registration and upload."""
from __future__ import annotations

import contextlib
import importlib.util
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py')]
from agentbridge import config, instances, models_ops, plugins, registry
from agentbridge.output import CliError
from agentbridge.services import lora, models, run_api, setup


def load_plugin_web_api(name: str, plugin: str):
    path = ROOT / 'plugins' / plugin / 'web_api.py'
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeWeb:
    timeout = 2.0

    def ok(self, data):
        return 200, {'ok': True, 'data': data, 'error': None}

    def err(self, code, message, hint='', status=400):
        return status, {'ok': False, 'data': None,
                        'error': {'code': code, 'message': message, 'hint': hint}}


class SetupFlowTests(unittest.TestCase):
    def test_monitor_skips_connections_and_follows_positive(self):
        graph = {
            '1': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'negative'}},
            '2': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'sunrise'}},
            '3': {'class_type': 'EmptyLatentImage', 'inputs': {'width': ['19', 0], 'height': ['19', 1], 'batch_size': 1}},
            '4': {'class_type': 'KSampler', 'inputs': {'positive': ['2', 0], 'negative': ['1', 0],
                                                        'steps': ['7', 0], 'cfg': 1.5}},
        }
        info = setup.summarize_graph(graph)
        self.assertEqual(info['prompts'], ['sunrise'])
        self.assertEqual(info['size'], {'batch_size': 1})
        self.assertEqual(info['sampler'], {'cfg': 1.5})

    @classmethod
    def setUpClass(cls):
        cls.setup_web_api = load_plugin_web_api('agentbridge_setup_web_api_test', 'setup')
        cls.workflow_web_api = load_plugin_web_api('agentbridge_workflow_web_api_test', 'workflow')
        cls._network = patch.object(
            socket.socket, 'connect', side_effect=AssertionError('network disabled')
        )
        cls._network.start()
        cls.addClassCleanup(cls._network.stop)

    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.base = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix='bs-setup-flow-')))
        self.home = self.base / 'home'
        self.home.mkdir()
        self.app = self.base / 'app'
        self.app.mkdir()
        env = {
            'AGENT_BRIDGE_ROOT': str(self.app),
            'AGENT_BRIDGE_HOME': str(self.app),
            'TAG_LIBRARY_HOME': str(self.app),
            'HOME': str(self.home),
            'USERPROFILE': str(self.home),
            'OneDrive': '',
            'OneDriveConsumer': '',
            'OneDriveCommercial': '',
            'COMFYUI_DIR': '',
            'COMFY_DIR': '',
        }
        self.stack.enter_context(patch.dict(os.environ, env))
        self.stack.enter_context(patch.object(config, 'ROOT', self.app))
        self.stack.enter_context(patch.object(config, '_data_root', None))
        self.stack.enter_context(patch.object(config, '_cache', None))
        self.stack.enter_context(patch.object(config, '_active_path', None))
        self.stack.enter_context(patch.object(config, 'CONFIG_PATH', self.app / 'config.json'))
        self.stack.enter_context(patch.object(registry, '_cache', None))
        self.stack.enter_context(patch.object(registry, '_errors', []))
        self.stack.enter_context(patch.object(setup, '_scan_cache', {}))
        self.stack.enter_context(patch.object(setup, '_default_bases_cache', None))

    def test_same_filename_overwrite_targets_one_registration(self):
        (self.app / 'tools').mkdir()
        (self.app / 'tools/ui2api.py').touch()
        def convert(cmd, **kwargs):
            name = json.loads(Path(cmd[-2]).read_text(encoding='utf8'))['name']
            graph = {'1':{'class_type':'CLIPTextEncode', 'inputs':{'text':name}}}
            Path(cmd[-1]).write_text(json.dumps(graph), encoding='utf8')
            return SimpleNamespace(returncode=0, stdout='', stderr='')
        def upload(name, **kw):
            return setup.import_upload(json.dumps(dict(name=name)), 'similar.json', **kw)['id']
        with patch.object(setup.subprocess, 'run', side_effect=convert) as run:
            a, b = upload('alpha'), upload('beta')
            self.assertNotEqual(a,b)
            original = registry.get_wf_file(a).parent / f'_src_{a}.ui.json'
            saved = original.read_bytes()
            self.assertEqual(upload('beta', overwrite=True),b)
            self.assertEqual(original.read_bytes(),saved)
            with self.assertRaisesRegex(CliError,'多个同名'):
                upload('gamma',overwrite=True)
            self.assertEqual(run.call_count,3)
            self.assertEqual(upload('gamma',overwrite=True,wf_id=b),b)
            self.assertEqual(original.read_bytes(),saved)
            self.assertEqual(registry.load_graph(registry.get(a))['1']['inputs']['text'],'alpha')

    def test_repeat_large_workflow(self):
        (self.app / 'tools').mkdir()
        (self.app / 'tools/ui2api.py').touch()
        graph = {'1': {'class_type':'CLIPTextEncode', 'inputs':{'text':'test'}}}
        def convert(cmd, **kwargs):
            Path(cmd[-1]).write_text(json.dumps(graph), encoding='utf-8')
            return SimpleNamespace(returncode=0, stdout='', stderr='')
        data = json.dumps({'nodes':[{'id':i, 'type':'CLIPTextEncode', 'widgets_values':['z'*1200]}
                                    for i in range(8000)]})
        with patch.object(setup.subprocess, 'run', side_effect=convert) as run:
            first = setup.import_upload(data, 'big.json')
            second = setup.import_upload(data, 'big.json')
            self.assertTrue(second['skipped'])
            self.assertEqual(first['id'], second['id'])
            self.assertEqual(run.call_count, 1)
            self.assertEqual(setup.import_upload(data, 'big.json', overwrite=True)['id'], first['id'])
            self.assertEqual(run.call_count, 2)

    def test_instance_scan_only_opens_roots_and_named_containers(self):
        drive = self.base / 'drive'
        direct = drive / 'ComfyUI-main'
        portable = drive / 'AI' / 'ComfyUI_windows_portable' / 'ComfyUI'
        extracted = drive / 'ComfyUI_windows_portable_nvidia' / 'ComfyUI_windows_portable' / 'ComfyUI'
        for target in (direct, portable, extracted, drive / 'photos' / 'ComfyUI', drive / 'AI' / 'other' / 'ComfyUI'):
            (target / 'comfy').mkdir(parents=True)
            (target / 'main.py').touch()
        (drive / 'ComfyUI-models').mkdir()
        (direct / 'models').mkdir()
        with patch.object(setup, '_drive_roots', return_value=[drive]), \
                patch.object(setup, '_user_scan_roots', return_value=[]), \
                patch.object(os, 'scandir', wraps=os.scandir) as scan:
            found = setup.detect_comfy(shallow=True)
        self.assertEqual({Path(row['path']) for row in found}, {direct.resolve(), portable.resolve(), extracted.resolve()})
        self.assertEqual([call.args[0] for call in scan.call_args_list], [drive, drive / 'AI'])

    def test_detect_comfy_finds_nested_downloads_and_onedrive(self):
        target = (self.home / 'Downloads' / 'ComfyUI_windows_portable_nvidia'
                  / 'ComfyUI_windows_portable' / 'ComfyUI')
        (target / 'comfy').mkdir(parents=True)
        (target / 'main.py').write_text('# comfy\n', encoding='utf-8')
        one = self.home / 'OneDrive' / 'Desktop' / 'ComfyUI'
        (one / 'comfy').mkdir(parents=True)
        (one / 'main.py').write_text('# comfy\n', encoding='utf-8')
        with patch.object(setup, '_scan_drive_comfy_dirs'):
            found = setup.detect_comfy()
        found_keys = {os.path.normcase(str(Path(d['path']).resolve())): d for d in found}
        for expected in (target, one):
            key = os.path.normcase(str(expected.resolve()))
            self.assertIn(key, found_keys)
            self.assertEqual(found_keys[key]['source'], '用户目录扫描')
        keys = [os.path.normcase(str(Path(d['path']).resolve())) for d in found]
        self.assertEqual(len(keys), len(set(keys)))

    def test_auto_id_and_offline_setup_save(self):
        self.assertEqual(setup._auto_workflow_id('foo.api'), 'foo')
        self.assertEqual(setup._auto_workflow_id('my.raw'), 'my')
        self.assertTrue(registry.valid_id(setup._auto_workflow_id('CON')))
        res = setup.save_setup({'comfy_dir': '', 'lora_dir': '', 'lora_loader': ''})
        self.assertEqual(res['comfy_dir'], '')
        with self.assertRaises(CliError):
            setup.save_setup({'comfy_dir': '', 'workflows': [{'path': 'x.json'}]})

    def test_auto_fields_traverses_conditioning_and_reroute(self):
        graph = {
            '1': {'class_type': 'KSampler', 'inputs': {
                'positive': ['20', 0], 'negative': ['21', 0],
                'seed': 1, 'steps': 20, 'cfg': 7.0,
                'sampler_name': 'euler', 'scheduler': 'normal'}},
            '3': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'sun'}},
            '4': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'fog'}},
            '41': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'alt'}},
            '20': {'class_type': 'ConditioningCombine', 'inputs': {
                'conditioning_1': ['30', 0], 'conditioning_2': ['40', 0]}},
            '30': {'class_type': 'Reroute', 'inputs': {'input': ['3', 0], 'loop': ['20', 0]}},
            '40': {'class_type': 'Reroute', 'inputs': {'input': ['41', 0]}},
            '21': {'class_type': 'ConditioningConcat', 'inputs': {
                'conditioning_1': ['31', 0]}},
            '31': {'class_type': 'Reroute', 'inputs': {'input': ['4', 0]}},
        }
        auto = setup.auto_fields(graph)
        self.assertEqual(auto['prompt_slot'], 'positive')
        fields = {f['key']: f for f in auto['fields']}
        self.assertEqual((fields['positive']['node'], fields['positive']['input'],
                          fields['positive']['type']), ('3', 'text', 'textarea'))
        self.assertEqual((fields['negative']['node'], fields['negative']['input'],
                          fields['negative']['type']), ('4', 'text', 'textarea'))
        self.assertTrue(any('上游' in n for n in auto['notes']))

    def test_bridge_save_keeps_main_branch_with_independent_preview(self):
        graph = {
            '1': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'rain'}},
            '2': {'class_type': 'KSampler', 'inputs': {'positive': ['1', 0], 'seed': 0, 'steps': 15}},
            '3': {'class_type': 'VAEDecode', 'inputs': {'samples': ['2', 0]}},
            '4': {'class_type': 'BridgeStudioSaveImage', 'inputs': {'images': ['3', 0]}},
            '5': {'class_type': 'LoadImage', 'inputs': {'image': 'ref.png'}},
            '6': {'class_type': 'PreviewImage', 'inputs': {'images': ['5', 0]}},
            '7': {'class_type': 'KSampler', 'inputs': {'seed': 99}},
        }
        auto = setup.auto_fields(graph)
        self.assertEqual(auto['prompt_slot'], 'positive')
        fields = {f['key']: f['node'] for f in auto['fields']}
        self.assertEqual((fields['positive'], fields['seed'], fields['steps']), ('1', '2', '2'))
        self.assertNotIn('7', fields.values())

    def test_auto_fields_infers_video_workflow_controls(self):
        graph = {
            '1': {'class_type': 'VHS_LoadVideo', 'inputs': {
                'video': 'in.mp4', 'force_rate': 12, 'force_size': 'Disabled',
                'custom_width': 512, 'custom_height': 512, 'frame_load_cap': 16,
                'skip_first_frames': 0, 'select_every_nth': 1}},
            '2': {'class_type': 'VHS_VideoCombine', 'inputs': {
                'images': ['1', 0], 'frame_rate': 12, 'format': 'video/h264-mp4',
                'filename_prefix': 'out', 'loop_count': 0, 'pingpong': False, 'crf': 19}},
        }
        auto = setup.auto_fields(graph)
        fields = {f['key']: f for f in auto['fields']}
        for key in ('video', 'force_rate', 'force_size', 'custom_width', 'custom_height',
                    'frame_load_cap', 'skip_first_frames', 'select_every_nth',
                    'frame_rate', 'format', 'filename_prefix', 'loop_count', 'pingpong', 'crf'):
            self.assertIn(key, fields)
        self.assertEqual((fields['video']['node'], fields['video']['type']), ('1', 'text'))
        self.assertEqual(fields['force_rate']['type'], 'float')
        self.assertEqual(fields['frame_rate']['type'], 'float')
        self.assertEqual(fields['pingpong']['type'], 'bool')
        self.assertEqual(fields['crf']['node'], '2')

    def test_auto_fields_handles_zeroed_negative_and_resolution_selector(self):
        graph = {
            '1': {'class_type': 'KSampler', 'inputs': {
                'positive': ['3', 0], 'negative': ['40', 0],
                'seed': 1, 'steps': 20, 'cfg': 7.0,
                'sampler_name': 'euler', 'scheduler': 'normal'}},
            '3': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'sun'}},
            '4': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'fog'}},
            '40': {'class_type': 'VRAMCleanup', 'inputs': {
                'anything': ['41', 0], 'model': ['50', 0]}},
            '41': {'class_type': 'ConditioningZeroOut', 'inputs': {'conditioning': ['4', 0]}},
            '50': {'class_type': 'CLIPLoader', 'inputs': {
                'clip_name': 'qwen.safetensors', 'type': 'moss_image', 'device': 'default'}},
            '20': {'class_type': 'ResolutionSelector', 'inputs': {
                'aspect_ratio': '9:16 (Portrait Widescreen)', 'megapixels': 2, 'multiple': 16}},
            '21': {'class_type': 'EmptyLatentImage', 'inputs': {
                'width': ['20', 0], 'height': ['20', 1], 'batch_size': 1}},
        }
        auto = setup.auto_fields(graph)
        fields = {f['key']: f for f in auto['fields']}
        self.assertNotIn('negative', fields)
        self.assertTrue(any('置零' in n for n in auto['notes']))
        self.assertEqual((fields['aspect_ratio']['node'], fields['aspect_ratio']['type']),
                         ('20', 'select'))
        self.assertEqual(fields['megapixels']['type'], 'float')
        self.assertEqual(fields['multiple']['type'], 'int')
        self.assertNotIn('width', fields)

    def test_auto_fields_resolves_joined_prompt_and_resolution_lookup(self):
        graph = {
            '1': {'class_type': 'KSampler', 'inputs': {
                'positive': ['291', 0], 'negative': ['475', 0], 'latent_image': ['22', 0],
                'seed': 1, 'steps': 12, 'cfg': 1.0,
                'sampler_name': 'euler', 'scheduler': 'simple'}},
            '76': {'class_type': 'PrimitiveStringMultiline', 'inputs': {'value': 'main prompt'},
                   '_meta': {'title': '主提示词 / MOSS 与 K2 共用'}},
            '293': {'class_type': 'PrimitiveStringMultiline', 'inputs': {'value': 'prefix'},
                    '_meta': {'title': '质量前缀'}},
            '290': {'class_type': 'JoinStringMulti', 'inputs': {
                'inputcount': 2, 'delimiter': ' ', 'return_list': False,
                'string_1': ['293', 0], 'string_2': ['76', 0]}},
            '291': {'class_type': 'CLIPTextEncode', 'inputs': {'text': ['290', 0], 'clip': ['29', 0]}},
            '26': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'bad'}},
            '475': {'class_type': 'ConditioningZeroOut', 'inputs': {'conditioning': ['26', 0]}},
            '19': {'class_type': 'ResolutionSelector', 'inputs': {
                'aspect_ratio': '9:16 (Portrait Widescreen)', 'megapixels': 2, 'multiple': 16}},
            '22': {'class_type': 'EmptyLatentImage', 'inputs': {
                'width': ['19', 0], 'height': ['19', 1], 'batch_size': 1}},
        }
        auto = setup.auto_fields(graph)
        fields = {f['key']: f for f in auto['fields']}
        self.assertEqual((fields['positive']['node'], fields['positive']['input']), ('76', 'value'))
        self.assertEqual(fields['aspect_ratio']['lookup'], ['19', 'aspect_ratio'])
        self.assertEqual(fields['megapixels']['type'], 'float')
        self.assertNotIn('negative', fields)

    def test_multi_prompt_targets_and_writeback(self):
        from agentbridge import registry
        graph = {
            'a': dict(class_type='KSampler', inputs=dict(positive=['p', 0], negative=['n', 0])),
            'b': dict(class_type='KSamplerAdvanced', inputs=dict(positive=['s', 0], negative=['n', 0])),
            'p': dict(class_type='CLIPTextEncode', inputs=dict(text=['j', 0])),
            'n': dict(class_type='CLIPTextEncodeSDXL', inputs=dict(text_g='low', text_l='low2')),
            'j': dict(class_type='JoinStringMulti', inputs=dict(string_1=['q',0], string_2=['m',0], delimiter=' ')),
            'q': dict(class_type='PrimitiveString', inputs=dict(value='quality'*20), _meta=dict(title='质量正文')),
            'm': dict(class_type='PrimitiveStringMultiline', inputs=dict(value=''), _meta=dict(title='主提示词')),
            's': dict(class_type='CLIPTextEncode', inputs=dict(text='second')),
        }
        spec = setup.auto_fields(graph)
        fields = [f for f in spec['fields'] if f['type'] == 'textarea']
        self.assertEqual(len(fields), 5)
        self.assertEqual(next(f['node'] for f in fields if f['key']==spec['prompt_slot']), 'm')
        changed = registry.apply_values(graph, spec, {f['key']:f['key'] for f in fields})
        for field in fields:
            self.assertEqual(changed[field['node']]['inputs'][field['input']], field['key'])
        self.assertEqual(changed['j'], graph['j'])
        self.assertEqual(changed['p'], graph['p'])
        self.assertEqual(graph['m']['inputs']['value'], '')

    def test_prompt_zeroed_branch_does_not_hide_live_branch(self):
        graph = {
            'a': dict(class_type='KSampler',inputs=dict(positive=['p',0],negative=['j',0])),
            'p': dict(class_type='CLIPTextEncode',inputs=dict(text='sun')),
            'j': dict(class_type='ConditioningCombine',inputs=dict(conditioning_1=['z',0],conditioning_2=['n',0])),
            'z': dict(class_type='ConditioningZeroOut',inputs=dict(conditioning=['p',0])),
            'n': dict(class_type='CLIPTextEncode',inputs=dict(text='rain')),
        }
        fields = {f['key']: f for f in setup.auto_fields(graph)['fields']}
        self.assertEqual(fields['negative']['node'], 'n')
        self.assertEqual(fields['positive']['node'], 'p')

    def test_list_options_accepts_new_combo_schema(self):
        from agentbridge.comfy import list_options
        info = {'Node': {'input': {
            'required': {'a': ['COMBO', {'options': ['x', 'y']}], 'b': [['old1', 'old2'], {}]},
            'optional': {'c': ['COMBO', {'options': ['z']}]},
        }}}
        self.assertEqual(list_options(info, 'Node', 'a'), ['x', 'y'])
        self.assertEqual(list_options(info, 'Node', 'b'), ['old1', 'old2'])
        self.assertEqual(list_options(info, 'Node', 'c'), ['z'])
        self.assertEqual(list_options(info, 'Node', 'missing'), [])

    def test_model_selection_precedes_node_requests(self):
        args = SimpleNamespace(all=False, folder=None, only='schedulers', grep='KAR', human=False)
        info = {'KSampler': {'input': {'required': {'scheduler': [['normal', 'karras']]}}}}
        with patch.object(models, 'ComfyClient') as client, patch.object(models, 'emit_ok') as emit:
            fetch = client.return_value.object_info_for
            fetch.return_value = info
            models.run_models(args)
            fetch.assert_called_once_with(['KSampler'])
            self.assertEqual(emit.call_args.args[0], {'schedulers': ['karras']})
        api = load_plugin_web_api('agentbridge_models_web_api_test', 'models')
        web = FakeWeb()
        web.first = dict.get
        web.upstream = lambda fn: fn()
        with patch.object(api, 'ComfyClient') as client:
            fetch = client.return_value.object_info_for
            fetch.return_value = info
            self.assertEqual(api.api_models(web, {'only': 'unknown'})[1]['data'], {})
            fetch.assert_not_called()
            self.assertEqual(api.api_models(web, {})[1]['data']['schedulers'], ['normal', 'karras'])
            self.assertEqual(fetch.call_args.args[0].count('KSampler'), 1)

    def test_inventory_reads_selected_folder_and_reports_local_fallback(self):
        local = self.app / 'models' / 'vae'
        local.mkdir(parents=True)
        (local / 'file.pt').touch()
        with patch.object(models, 'ComfyClient') as client, patch.object(config, 'path', return_value=self.app):
            get = client.return_value.get
            get.side_effect = [['loras', 'other', 'text encoders'], ['a.pt']]
            result = models.inventory('text encoders')
            self.assertEqual([item.args[0] for item in get.call_args_list], ['/models', '/models/text%20encoders'])
            self.assertEqual((result['source'], result['count']), ('comfy', 1))
            get.side_effect = [['other']]
            result = models.inventory('vae')
            self.assertEqual(result, {'source': 'fs', 'count': 1,
                                      'folders': [{'name': 'vae', 'files': ['file.pt'], 'count': 1}]})
            client.return_value.alive.return_value = False
            self.assertEqual(models.inventory(), result)

    def test_lora_scan_counts_files_and_limits_sorted_directories(self):
        root = self.app / 'models' / 'loras'
        for n in reversed(range(32)):
            directory = root / 'artist' / f'{n:02d}'
            directory.mkdir(parents=True)
            for name in ('a.SAFETENSORS', 'b.ckpt', 'a.json'):
                (directory / name).touch()
        (root / 'c.pt').touch()
        (root / 'folder.pt').mkdir()
        result = setup.scan_loras(str(self.app))
        self.assertEqual(result['count'], 65)
        self.assertEqual(result['dirs'], [f'artist/{n:02d}' for n in range(30)])

    def test_sampler_order_active_branch_and_literal_targets(self):
        def node(kind, **inputs):
            return dict(class_type=kind, inputs=inputs)
        graph = {'end':node('SaveImage',images=['switch',0]),
                 'switch':node('ComfySwitchNode', switch=False, on_true=['unused',0], on_false=['second',0]),
                 'unused':node('KSampler',seed=12),
                 'second':node('KSamplerAdvanced',noise_seed=9,cfg=0,steps=['steps',0],latent_image=['first',0]),
                 'first':node('KSampler',seed=3,steps=15,cfg=4,denoise=.7,latent_image=['latent',0]),
                 'latent':node('EmptyLatentImage',width=800,height=640)}
        auto=setup.auto_fields(graph)
        fields={f['key']:f for f in auto['fields']}
        self.assertEqual(fields['seed']['node'],'first')
        self.assertEqual(fields['seed_2']['input'],'noise_seed')
        self.assertNotIn('steps_2',fields)
        self.assertNotIn('seed_3',fields)
        self.assertEqual(fields['width']['node'],'latent')
        changed=registry.apply_values(graph,auto,dict(seed_2='11',cfg_2=0))
        self.assertEqual(changed['second']['inputs']['noise_seed'],11)
        self.assertEqual(graph['first'],changed['first'])
        self.assertEqual(changed['second']['inputs']['steps'],['steps',0])

    def test_skip_inactive_inputs_and_unresolved_seeds(self):
        def n(kind, **inputs):
            return dict(class_type=kind, inputs=inputs)
        graph = {
            'out': n('SaveImage', images=['switch', 0]),
            'switch': n('ComfySwitchNode', switch=True, on_true=['pair', 0], on_false=['off', 0]),
            'off': n('LoadImage', image='unused.png'),
            'pair': n('ImageBatch', image1=['linked', 0], image2=['decode', 0]),
            'linked': n('LoadImage', image=['name', 0]),
            'name': n('PrimitiveString', value='original.png'),
            'decode': n('VAEDecode', samples=['a', 0]),
            'a': n('SamplerCustomAdvanced', noise=['noise', 0], latent_image=['b', 0]),
            'noise': n('RandomNoise', noise_seed=['num', 0]),
            'b': n('KSampler', seed=['num', 0], latent_image=['c', 0]),
            'c': n('SamplerCustomAdvanced', noise=['other', 0]),
            'num': n('PrimitiveInt', value=123),
            'other': n('SomeNoiseNode', noise_seed=11),
        }
        spec = setup.auto_fields(graph)
        self.assertFalse(any(f['type'] in ('image', 'seed') for f in spec['fields']))
        for name in ('#linked', '#noise', '#b', '#c'):
            self.assertIn(name, ' '.join(spec['notes']))
        self.assertEqual(registry.apply_values(graph, spec, {}), graph)

    def test_independent_seed_defaults_roundtrip_through_web(self):
        graph = {
            'base': dict(class_type='KSampler', inputs={'seed': 17}),
            'a': dict(class_type='RandomNoise', inputs={'noise_seed': 2**64 - 1}),
            'b': dict(class_type='RandomNoise', inputs={'noise_seed': 0}),
            'x': dict(class_type='SamplerCustomAdvanced', inputs={'noise': ['a', 0], 'latent_image': ['base', 0]}),
            'y': dict(class_type='SamplerCustomAdvanced', inputs={'noise': ['b', 0], 'latent_image': ['x', 0]}),
        }
        spec = dict(setup.auto_fields(graph), id='seed_inputs', _file=str(self.app / 'workflows/demo.json'),
                    api_file='demo.api.json')
        web = FakeWeb()
        web.first = lambda q, key: spec['id']
        with patch.object(registry, 'get', return_value=spec), patch.object(registry, 'load_graph', return_value=graph):
            _, data = self.workflow_web_api.api_workflows(web, {})
        values = {f['key']: f['default'] for f in data['data']['fields'] if f['type'] == 'seed'}
        self.assertEqual(values, {'seed': '17', 'noise_seed': str(2**64 - 1), 'noise_seed_2': '0'})
        self.assertEqual(registry.apply_values(graph, spec, values), graph)

    def test_auto_image_is_reference_only_and_batch_keeps_it(self):
        from agentbridge.services import batch, run_api
        graph = {'i': dict(class_type='LoadImage', inputs={'image': 'refs/one.png'})}
        spec = dict(setup.auto_fields(graph), id='ref')
        params = {'image': 'refs/two.png'}
        with patch.object(run_api, 'stage_image') as stage, patch.object(registry, 'get', return_value=spec), \
                patch.object(registry, 'load_graph', return_value=graph), patch.object(batch, 'save_batch'), \
                patch.object(batch, 'ComfyClient') as client, patch.object(plugins, 'run_hooks', return_value=None):
            for value in ('', '  ', '/outside.png', '../image.png', 'refs/../two.png', 'file.png [output]'):
                with self.subTest(value=value), self.assertRaises(CliError):
                    run_api.prepare_submission('ref', {'image': value})
            self.assertEqual(run_api.prepare_submission('ref', {})['graph'], graph)
            with patch.object(config, 'input_dir', return_value=self.base):
                with self.assertRaises(CliError):
                    run_api.validate_remote_images(spec, {}, 'example.invalid')
                (self.base / 'refs').mkdir()
                (self.base / 'refs/one.png').touch()
                run_api.validate_remote_images(spec, {}, 'example.invalid')
            spec['fields'].append(dict(key='positive', type='textarea', node='p', input='text'))
            graph['p'] = dict(class_type='CLIPTextEncode', inputs={'text': ''})
            batch.submit(dict(workflow='ref', params=params, prompt_slot='positive',
                              jobs=[dict(status='pending', caption=x) for x in ('sun', 'moon')]))
            sent = client.return_value.submit.call_args_list
            self.assertEqual([c.args[0]['i']['inputs']['image'] for c in sent], ['refs/two.png'] * 2)
            stage.assert_not_called()
            manual = dict(fields=[dict(key='image', type='image')])
            run_api._stage_images(manual, dict(params), client=client)
            stage.assert_called_once_with('refs/two.png', client)

    def test_custom_sampler_and_two_latents(self):
        graph={'1':dict(class_type='SamplerCustom',inputs=dict(noise_seed=4,steps=5,cfg=0)),
               '2':dict(class_type='SamplerCustomAdvanced',inputs=dict(noise=['3',0],denoise=.2)),
               'a':dict(class_type='EmptyLatentImage',inputs=dict(width=512,height=768)),
               'b':dict(class_type='EmptySD3LatentImage',inputs=dict(width=1024,height=1024))}
        fields={f['key']:f for f in setup.auto_fields(graph)['fields']}
        self.assertEqual(fields['seed']['input'],'noise_seed')
        self.assertEqual(fields['denoise_2']['node'],'2')
        self.assertEqual(fields['height_2']['node'],'b')

    def test_scan_registered_matches_custom_id_by_source_path(self):
        comfy = self.base / 'ComfyUI'
        (comfy / 'comfy').mkdir(parents=True)
        (comfy / 'main.py').write_text('#\n', encoding='utf-8')
        wf_dir = comfy / 'user' / 'default' / 'workflows'
        wf_dir.mkdir(parents=True)
        src = wf_dir / 'my_flow.json'
        src.write_text(json.dumps({'nodes': [], 'links': []}), encoding='utf-8')
        (self.app / 'tools').mkdir()
        (self.app / 'tools' / 'ui2api.py').write_text('# stub\n', encoding='utf-8')
        api_graph = {
            '1': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'hi'}},
            '2': {'class_type': 'KSampler', 'inputs': {
                'positive': ['1', 0], 'negative': ['1', 0],
                'seed': 1, 'steps': 20, 'cfg': 7.0,
                'sampler_name': 'euler', 'scheduler': 'normal'}},
        }

        def fake_run(cmd, **kwargs):
            Path(cmd[-1]).write_text(json.dumps(api_graph), encoding='utf-8')
            return SimpleNamespace(returncode=0, stdout='', stderr='')

        with patch.object(setup.subprocess, 'run', side_effect=fake_run):
            res = setup.import_one(src, wf_id='custom-id', allow_external=True)
        self.assertEqual(res['id'], 'custom-id')
        spec = registry.load_all(refresh=True)['custom-id']
        self.assertEqual(spec['source_path'], str(src.resolve()))

        # A second workflow whose source_path uses Windows-style separator/case variants.
        src2 = wf_dir / 'other_case.json'
        src2.write_text(json.dumps({'nodes': []}), encoding='utf-8')
        source2 = str(src2.resolve())
        if os.name == 'nt':
            source2 = source2.replace('\\', '/').upper()
        wf_root = self.app / 'workflows'
        wf_root.mkdir(exist_ok=True)
        (wf_root / 'case-id.json').write_text(json.dumps({
            'id': 'case-id', 'name': 'Case', 'api_file': 'case-id.api.json',
            'prompt_slot': None, 'fields': [], 'defaults': {},
            'source_path': source2,
        }), encoding='utf-8')
        (wf_root / 'case-id.api.json').write_text(json.dumps(api_graph), encoding='utf-8')
        registry.load_all(refresh=True)

        other = wf_dir / 'unregistered.json'
        other.write_text(json.dumps({'nodes': []}), encoding='utf-8')
        report = setup.scan_workflows_report(str(comfy))
        by_name = {item['name']: item for item in report['items']}
        self.assertTrue(by_name['my_flow']['registered'])
        self.assertEqual(by_name['my_flow']['registered_id'], 'custom-id')
        self.assertTrue(by_name['other_case']['registered'])
        self.assertEqual(by_name['other_case']['registered_id'], 'case-id')
        self.assertFalse(by_name['unregistered']['registered'])
        self.assertIsNone(by_name['unregistered']['registered_id'])

    def test_scan_includes_framework_builtins_and_nested_comfy_workflows(self):
        comfy = self.base / 'comfy-scan'
        (comfy / 'comfy').mkdir(parents=True)
        (comfy / 'main.py').write_text('#\n', encoding='utf-8')
        deep = comfy / 'user' / 'default' / 'workflows' / 'group' / 'sub'
        deep.mkdir(parents=True)
        (deep / 'deep_flow.json').write_text(json.dumps({'nodes': [{}, {}], 'links': []}), encoding='utf-8')
        (deep / 'deep_flow.api.json').write_text(json.dumps({'1': {'class_type': 'KSampler', 'inputs': {}}}), encoding='utf-8')
        fw = self.app / 'workflows' / '_builtin'
        (fw / 'nested').mkdir(parents=True)
        (fw / 'demo.api.json').write_text(json.dumps({
            '1': {'class_type': 'KSampler', 'inputs': {}},
            '2': {'class_type': 'SaveImage', 'inputs': {}},
        }), encoding='utf-8')
        (fw / 'demo.json').write_text(json.dumps({
            'id': 'demo', 'name': 'Demo Base', 'api_file': 'demo.api.json',
            'prompt_slot': 'positive', 'fields': [], 'defaults': {},
        }), encoding='utf-8')
        (fw / 'nested' / 'extra.api.json').write_text(json.dumps({'1': {'class_type': 'SaveImage', 'inputs': {}}}), encoding='utf-8')
        (fw / 'nested' / 'extra.json').write_text(json.dumps({
            'id': 'extra', 'name': 'Extra Base', 'api_file': 'extra.api.json',
            'prompt_slot': 'positive', 'fields': [], 'defaults': {},
        }), encoding='utf-8')
        (fw / 'ui_only.json').write_text(json.dumps({'nodes': [{}]}), encoding='utf-8')
        registry.load_all(refresh=True)

        report = setup.scan_workflows_report(str(comfy))
        by_name = {row['name']: row for row in report['items']}
        deep_item = by_name['deep_flow']
        self.assertEqual(deep_item['folder'], 'user/default/workflows/group/sub')
        self.assertEqual((deep_item['nodes'], deep_item['source'], deep_item['registered']), (2, 'comfyui', False))
        demo = by_name['Demo Base']
        self.assertEqual((demo['id'], demo['nodes'], demo['source'], demo['registered'], demo['folder']),
                         ('demo', 2, 'framework', True, '框架基础工作流'))
        # registry.load_all only loads top-level _builtin specs; nested or UI files are not "registered".
        self.assertNotIn('Extra Base', by_name)
        self.assertNotIn('ui_only', by_name)
        self.assertFalse(any(row['name'].endswith('.api') for row in report['items']))
        self.assertTrue(setup._is_framework_workflow_file(fw / 'demo.json'))
        self.assertFalse(setup._is_framework_workflow_file(deep / 'deep_flow.json'))

    def test_scan_without_configured_comfy_uses_default_locations(self):
        target = self.home / 'ComfyUI'
        (target / 'comfy').mkdir(parents=True)
        (target / 'main.py').write_text('#\n', encoding='utf-8')
        wf = target / 'user' / 'default' / 'workflows' / 'nested'
        wf.mkdir(parents=True)
        (wf / 'from_default.json').write_text(json.dumps({'nodes': [{}]}), encoding='utf-8')
        fw = self.app / 'workflows' / '_builtin'
        fw.mkdir(parents=True, exist_ok=True)
        (fw / 'base.api.json').write_text(json.dumps({'1': {'class_type': 'SaveImage', 'inputs': {}}}), encoding='utf-8')
        (fw / 'base.json').write_text(json.dumps({
            'id': 'base', 'name': 'Base', 'api_file': 'base.api.json',
            'prompt_slot': 'positive', 'fields': [], 'defaults': {},
        }), encoding='utf-8')
        with patch.object(setup, '_scan_drive_comfy_dirs'):
            report = setup.scan_workflows_report()
        by_name = {row['name']: row for row in report['items']}
        self.assertIn('from_default', by_name)
        self.assertIn('Base', by_name)
        self.assertEqual(by_name['from_default']['folder'], 'user/default/workflows/nested')
        self.assertEqual(by_name['from_default']['source'], 'comfyui')
        self.assertEqual(by_name['Base']['source'], 'framework')
        # Second call within the cache TTL should be served from cache.
        with patch.object(setup, '_scan_drive_comfy_dirs'):
            assert setup.scan_workflows_report()['cached'] is True

    def test_scan_respects_file_byte_and_directory_budgets(self):
        comfy = self.base / 'comfy-budget'
        (comfy / 'comfy').mkdir(parents=True)
        (comfy / 'main.py').write_text('#\n', encoding='utf-8')
        root = comfy / 'user' / 'default' / 'workflows'
        for i in range(4):
            folder = root / ('a' if i < 2 else 'b') / f'level{i}'
            folder.mkdir(parents=True)
            (folder / f'flow{i}.json').write_text(json.dumps({'nodes': []}), encoding='utf-8')
        limited = setup.scan_workflows_report(str(comfy), max_files=2)
        self.assertEqual(len(limited['items']), 2)
        self.assertTrue(limited['truncated'])
        tiny = setup.scan_workflows_report(str(comfy), max_bytes=1)
        self.assertEqual(tiny['items'], [])
        self.assertTrue(tiny['truncated'])
        with patch.object(setup, 'SCAN_MAX_DIRS', 1):
            shallow = setup.scan_workflows_report(str(comfy))
        self.assertTrue(shallow['truncated'])
        self.assertEqual(shallow['items'], [])
        with patch.object(setup, 'SCAN_MAX_DEPTH', 1):
            depth_limited = setup.scan_workflows_report(str(comfy))
        self.assertTrue(depth_limited['truncated'])

    def test_scan_skips_linked_roots_and_reads_nested_cache_changes(self):
        comfy = self.base / 'comfy-cache'
        (comfy / 'comfy').mkdir(parents=True)
        (comfy / 'main.py').write_text('#\n', encoding='utf-8')
        sub = comfy / 'user' / 'default' / 'workflows' / 'group'
        sub.mkdir(parents=True)
        (sub / 'first.json').write_text(json.dumps({'nodes': [{}]}), encoding='utf-8')
        first = setup.scan_workflows_report(str(comfy))
        self.assertIn('first', {row['name'] for row in first['items']})
        (sub / 'second.json').write_text(json.dumps({'nodes': [{}]}), encoding='utf-8')
        second = setup.scan_workflows_report(str(comfy))
        self.assertIn('second', {row['name'] for row in second['items']})
        self.assertFalse(second['cached'])

        linked = self.base / 'comfy-linked'
        (linked / 'comfy').mkdir(parents=True)
        (linked / 'main.py').write_text('#\n', encoding='utf-8')
        outside = self.base / 'outside-workflows'
        outside.mkdir()
        (outside / 'leak.json').write_text(json.dumps({'nodes': [{}]}), encoding='utf-8')
        link = linked / 'user' / 'default' / 'workflows'
        link.parent.mkdir(parents=True)
        if os.name == 'nt':
            made = subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(outside)],
                                  capture_output=True, stdin=subprocess.DEVNULL).returncode == 0
        else:
            try:
                link.symlink_to(outside, target_is_directory=True)
                made = True
            except OSError:
                made = False
        self.assertTrue(made, 'Unable to create a link for the scan-root test')
        try:
            report = setup.scan_workflows_report(str(linked))
            self.assertNotIn('leak', {row['name'] for row in report['items']})
        finally:
            try:
                if os.name == 'nt':
                    os.rmdir(link)
                else:
                    link.unlink()
            except OSError:
                pass

    def test_scan_multiple_bases_and_framework_api_bounds(self):
        bases = []
        for name in ('ComfyOne', 'ComfyTwo'):
            base = self.base / name
            (base / 'comfy').mkdir(parents=True)
            (base / 'main.py').write_text('#\n', encoding='utf-8')
            wf = base / 'user' / 'default' / 'workflows' / 'nested'
            wf.mkdir(parents=True)
            (wf / f'{name}.json').write_text(json.dumps({'nodes': [{}]}), encoding='utf-8')
            bases.append(str(base))
        report = setup.scan_workflows_report(bases=bases)
        by_name = {row['name']: row for row in report['items']}
        self.assertEqual(by_name['ComfyOne']['folder'], 'ComfyOne/user/default/workflows/nested')
        self.assertEqual(by_name['ComfyTwo']['folder'], 'ComfyTwo/user/default/workflows/nested')

        fw = self.app / 'workflows' / '_builtin'
        fw.mkdir(parents=True, exist_ok=True)
        outside = self.base / 'outside-graph.json'
        outside.write_text(json.dumps({'1': {'class_type': 'SaveImage', 'inputs': {}}}), encoding='utf-8')
        (fw / 'evil.json').write_text(json.dumps({
            'id': 'evil', 'name': 'Evil Base', 'api_file': str(outside),
            'prompt_slot': 'positive', 'fields': [], 'defaults': {},
        }), encoding='utf-8')
        registry.load_all(refresh=True)
        bounded = setup.scan_workflows_report(bases=bases)
        evil = {row['name']: row for row in bounded['items']}['Evil Base']
        self.assertEqual((evil['nodes'], evil['registered'], evil['source']), (0, True, 'framework'))

    def test_save_setup_skips_framework_workflow_entries(self):
        comfy = self.base / 'comfy-save'
        (comfy / 'comfy').mkdir(parents=True)
        (comfy / 'main.py').write_text('#\n', encoding='utf-8')
        fw = self.app / 'workflows' / '_builtin'
        fw.mkdir(parents=True, exist_ok=True)
        (fw / 'demo.api.json').write_text(json.dumps({'1': {'class_type': 'SaveImage', 'inputs': {}}}), encoding='utf-8')
        (fw / 'demo.json').write_text(json.dumps({
            'id': 'demo', 'name': 'Demo Base', 'api_file': 'demo.api.json',
            'prompt_slot': 'positive', 'fields': [], 'defaults': {},
        }), encoding='utf-8')
        result = setup.save_setup({
            'comfy_dir': str(comfy),
            'workflows': [{'path': str(fw / 'demo.json'), 'id': 'demo', 'source': 'framework', 'overwrite': True}],
        })
        self.assertTrue(result['imported'][0].get('skipped'))

    def test_import_upload_validation_and_temp_cleanup(self):
        self.assertEqual(setup.MAX_WORKFLOW_BYTES, 20 * 1024 * 1024)
        calls = []

        def fake_import(path, **kwargs):
            p = Path(path)
            self.assertTrue(p.is_file())
            calls.append((p, p.read_text(encoding='utf-8'), kwargs))
            return {'id': kwargs.get('wf_id'), 'path': str(p)}

        tmp_dir = config.state_dir('workflow_store') / 'tmp'
        with patch.object(setup, 'import_one', side_effect=fake_import):
            res = setup.import_upload('{"nodes": []}', filename='My Flow')
        self.assertEqual(res['id'], 'My_Flow')
        temp_path, content, kwargs = calls[-1]
        self.assertEqual(content, '{"nodes": []}')
        self.assertEqual(kwargs['wf_id'], 'My_Flow')
        self.assertEqual(kwargs['name'], 'My Flow')
        self.assertTrue(kwargs['allow_external'])
        self.assertEqual(kwargs.get('source_path'), '')
        self.assertFalse(temp_path.exists())
        self.assertEqual(list(tmp_dir.glob('*.json')), [])

        with patch.object(setup, 'import_one', side_effect=fake_import):
            res = setup.import_upload('{"nodes": []}', filename=None)
        self.assertEqual(res['id'], 'workflow')
        self.assertEqual(calls[-1][2]['name'], 'workflow')
        self.assertFalse(calls[-1][0].exists())

        for text, filename in (
            (b'not text', 'a.json'),
            ('{}', '../../evil.json'),
            ('{}', 'evil.txt'),
            ('{}', 'bad\nname.json'),
        ):
            with self.subTest(filename=filename):
                with self.assertRaises(CliError) as error:
                    setup.import_upload(text, filename=filename)
                self.assertEqual(error.exception.code, 'bad_param')

        too_big = 'x' * (setup.MAX_WORKFLOW_BYTES + 1)
        with self.assertRaises(CliError) as error:
            setup.import_upload(too_big, filename='big.json')
        self.assertEqual(error.exception.code, 'bad_param')
        self.assertEqual(list(tmp_dir.glob('*.json')), [])

        with patch.object(setup, 'import_one',
                          side_effect=CliError('convert_failed', 'boom')):
            with self.assertRaises(CliError):
                setup.import_upload('{"nodes": []}', filename='broken.json')
        self.assertEqual(list(tmp_dir.glob('*.json')), [])

    def installation(self, name):
        root = self.base / name
        (root / 'comfy').mkdir(parents=True)
        (root / 'main.py').touch()
        return root.resolve()

    def scan(self, **query):
        class ScanWeb(FakeWeb):
            def first(self, q, key):
                return q.get(key, '')

            def upstream(self, fn):
                return []

        with plugins.request_context('admin', '127.0.0.1'):
            status, response = self.setup_web_api.api_setup_scan(ScanWeb(), query)
        self.assertEqual(status, 200, response.get('error'))
        return response['data']

    def test_first_launch_only_fills_a_missing_root_once(self):
        root = self.installation('drive/AI/ComfyUI_windows_portable/ComfyUI')
        (root / 'models/loras').mkdir(parents=True)
        (root / 'models/loras/ink.safetensors').touch()
        api = self.setup_web_api
        with plugins.request_context('admin', '127.0.0.1'), \
                patch.object(setup, '_drive_roots', return_value=[self.base / 'drive']) as drives, \
                patch.object(setup, 'scan_loras') as scan, patch.object(setup, 'scan_workflows_report') as workflows:
            result = api.paths({}, {'action': 'discover'})
            self.assertEqual(result['selected'], str(root))
            self.assertFalse(config.CONFIG_PATH.exists())
            self.assertEqual(api.paths({}, {'action': 'discover'}), result)
            fill = dict(action='fill', path=str(root), revision=result['revision'])
            api.paths({}, fill)
            config.reset_cache()
            self.assertTrue(api.paths({}, {'action': 'discover'})['skip'])
            drives.assert_called_once()
            scan.assert_not_called()
            workflows.assert_not_called()
        self.assertEqual(config.path('comfy_dir'), root)
        self.assertEqual(config.input_dir(), root / 'input')
        self.assertEqual(config.output_dir(), root / 'output')
        self.assertFalse(config.load()['comfy_lora_dir'])
        self.assertEqual(self.scan()['loras']['count'], 1)

    def observe_scan_wait(self):
        joined = threading.Event()
        wait = setup.wait

        def observe(*args, **kwargs):
            joined.set()
            return wait(*args, **kwargs)

        self.stack.enter_context(patch.object(setup, 'wait', observe))
        return joined

    def test_rescan_shares_pending_reads_but_rechecks_after_completion(self):
        root = self.installation('ComfyUI')
        setup.save_setup(dict(comfy_dir=str(root)))
        folder = root / 'models/loras'
        folder.mkdir(parents=True)
        (folder / 'first.pt').touch()
        manual = self.base / 'manual'
        manual.mkdir()
        joined = self.observe_scan_wait()
        entered = threading.Event()
        release = threading.Event()
        repeated = threading.Event()
        scandir = os.scandir

        def pause(path):
            if path == manual:
                if entered.is_set():
                    repeated.set()
                entered.set()
                self.assertTrue(release.wait(5))
            return scandir(path)

        self.stack.enter_context(patch.object(setup, '_drive_roots', return_value=[]))
        with patch.object(os, 'scandir', side_effect=pause), ThreadPoolExecutor(3) as pool:
            first = pool.submit(self.scan, lora_dir=str(manual))
            try:
                self.assertTrue(entered.wait(2))
                retry = pool.submit(self.scan, refresh='1', lora_dir=str(manual))
                corrected = pool.submit(self.scan, comfy_dir=str(root), lora_auto='1')
                self.assertEqual(corrected.result(timeout=2)['loras']['path'], str(folder))
                self.assertTrue(joined.wait(2))
            finally:
                release.set()
            old, new = first.result(), retry.result()
            self.assertEqual(old['comfy_dirs'][0]['source'], 'specified')
            self.assertEqual(new['comfy_dirs'][0]['source'], 'config.json')
            self.assertEqual(old['loras'], new['loras'])
            self.assertIsNot(old['loras'], new['loras'])
            self.assertFalse(repeated.is_set())
        (manual / 'later.pt').touch()
        updated = self.scan(comfy_dir=str(root), lora_dir=str(manual))
        self.assertEqual(updated['loras']['count'], new['loras']['count'] + 1)

    def test_cancel_startup_then_refresh_shares_discovery_only(self):
        root = self.installation('home/ComfyUI')
        joined = self.observe_scan_wait()
        entered = threading.Event()
        release = threading.Event()
        repeated = threading.Event()

        def drives():
            if entered.is_set():
                repeated.set()
            entered.set()
            self.assertTrue(release.wait(5))
            return []

        with patch.object(setup, '_drive_roots', side_effect=drives), ThreadPoolExecutor(2) as pool:
            startup = pool.submit(setup.discover_paths, startup=True)
            try:
                self.assertTrue(entered.wait(2))
                retry = pool.submit(self.scan, refresh='1')
                self.assertTrue(joined.wait(2))
            finally:
                release.set()
            self.assertEqual(retry.result()['selected'], str(root))
            self.assertNotIn('workflows', startup.result())
            self.assertFalse(repeated.is_set())
            self.assertNotIn('workflows', setup.discover_paths(startup=True))
            self.scan(refresh='1')
            self.assertTrue(repeated.is_set())

    def test_failed_scan_releases_waiters_and_rejects_an_instance_switch(self):
        root = self.installation('ComfyUI')
        instances.add_instance(dict(id='second', comfy_dir=str(root)))
        joined = self.observe_scan_wait()
        entered = threading.Event()

        def fail(*args, **kwargs):
            entered.set()
            self.assertTrue(joined.wait(3))
            raise setup.ScanBusy('扫描中')

        with patch.object(setup, 'scan_loras', fail), ThreadPoolExecutor(2) as pool:
            first = pool.submit(setup.scan_setup, str(root))
            self.assertTrue(entered.wait(2))
            second = pool.submit(setup.scan_setup, str(root))
            for request in (first, second):
                with self.assertRaisesRegex(setup.ScanBusy, '扫描中'):
                    request.result(timeout=4)
        self.assertEqual(self.scan(comfy_dir=str(root))['instance'], 'default')
        with patch.object(setup, 'scan_loras', side_effect=lambda *a, **kw: instances.switch_instance('second')):
            with self.assertRaisesRegex(CliError, '重新检测'):
                setup.scan_setup(str(root))
        self.assertEqual(self.scan(comfy_dir=str(root))['instance'], 'second')

    def test_parent_portable_multiple_and_stale_selection(self):
        parent = self.base / 'my packages'
        parent.mkdir()
        self.assertEqual(self.scan(comfy_dir=str(parent))['comfy_dirs'], [])
        root = self.installation('my packages/renamed/ComfyUI')
        for directory in (root, root.parent, parent):
            report = self.scan(comfy_dir=str(directory))
            self.assertEqual(report['selected'], str(root))
        other = self.installation('my packages/other')
        report = self.scan(comfy_dir=str(parent))
        self.assertEqual({d['path'] for d in report['comfy_dirs']}, {str(root), str(other)})
        self.assertNotIn('selected', report)
        self.assertIsNone(report['loras']['path'])
        with self.assertRaises(CliError):
            setup.save_setup(dict(comfy_dir=str(parent)))
        self.assertFalse(config.CONFIG_PATH.exists())
        chosen = self.scan(comfy_dir=str(other))
        instances.add_instance(dict(id='second', comfy_dir=str(root)))
        instances.switch_instance('second')
        with self.assertRaisesRegex(CliError, '重新检测'):
            setup.save_setup(dict(comfy_dir=chosen['selected'], revision=chosen['revision']))
        self.assertEqual(config.path('comfy_dir'), root)
        self.assertEqual(instances.get_instance('default')['comfy_dir'], '')

    def test_first_launch_skips_remote_partial_and_concurrent_edits(self):
        root = self.installation('ComfyUI')
        with patch.object(setup, '_drive_roots', return_value=[]), \
                patch.dict(os.environ, COMFYUI_DIR=str(root)):
            report = setup.discover_paths(startup=True)
            config.update(lambda cfg: cfg.update(comfy_lora_dir=str(self.base)))
            with self.assertRaises(CliError):
                setup.fill_discovered(str(root), report['revision'])
        self.assertEqual(config.lora_dir(), self.base)
        self.assertFalse(config.path('comfy_dir'))
        with patch.object(setup, 'COMFY_SCAN_TOTAL_SECONDS', 0):
            result = setup.discover_paths(str(root))
            self.assertTrue(result['truncated'])
            self.assertNotIn('selected', result)
        config.update(lambda cfg: cfg.update(remote=True))
        with patch.object(setup, 'detect_comfy') as detect:
            self.assertTrue(setup.discover_paths(startup=True)['skip'])
            with self.assertRaises(CliError):
                setup.scan_setup(str(root))
            detect.assert_not_called()
        for role, peer in [('viewer', '127.0.0.1'), ('admin', '192.0.2.1')]:
            with plugins.request_context(role, peer), self.assertRaises(CliError):
                self.setup_web_api.paths({}, {'action': 'pick'})

    def test_old_override_and_explicit_return_to_auto(self):
        old = self.installation('old')
        root = self.installation('new/package/ComfyUI')
        manual = self.base / '手工'
        manual.mkdir()
        (manual / 'manual.pt').touch()
        cfg = dict(comfy_dir=str(old), comfy_lora_dir=str(manual), output_dir=str(self.home),
                   comfy_python='saved', comfy_start_bat='saved.bat', default_workflow='saved')
        config.CONFIG_PATH.write_text(json.dumps(cfg), encoding='utf-8')
        preview = self.scan(comfy_dir=str(root.parent))
        self.assertEqual(preview['loras']['path'], str(manual))
        self.assertEqual(preview['loras']['count'], 1)
        saved = setup.save_setup(dict(comfy_dir=str(root.parent)))
        self.assertEqual(saved['comfy_dir'], str(root))
        config.reset_cache()
        for key in set(cfg) - {'comfy_dir'}:
            self.assertEqual(config.load()[key], cfg[key])
        self.assertEqual(config.input_dir(), root / 'input')
        self.assertEqual(self.scan(lora_auto='1')['loras']['path'], str(root / 'models/loras'))
        setup.save_setup(dict(comfy_dir=str(root), revision=saved['revision'], lora_auto=True))
        self.assertEqual(config.lora_dir(), root / 'models/loras')
        self.assertEqual(config.output_dir(), self.home)
        self.assertEqual(config.load()['comfy_lora_dir'], '')
        with self.assertRaises(CliError):
            setup.save_setup(dict(comfy_dir=str(old), lora_dir=str(self.base / 'missing')))
        self.assertEqual(config.path('comfy_dir'), root)

    def native_lora_workflow(self, local_names, external_names):
        root = self.installation('ComfyUI')
        local = root / 'models/loras'
        external = self.base / 'external'
        for base, names in [(local, local_names), (external, external_names)]:
            for name in names:
                path = base / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
        (root / 'extra_model_paths.yaml').write_text('pack:\n  loras: ../external\n', encoding='utf-8')
        setup.save_setup(dict(comfy_dir=str(root)))
        graph = {'1': dict(class_type='CheckpointLoaderSimple', inputs={}),
                 '2': dict(class_type='LoraLoader', inputs=dict(model=['1', 0], clip=['1', 1], lora_name='top.pt')),
                 '3': dict(class_type='KSampler', inputs=dict(model=['2', 0]))}
        spec = dict(id='demo', fields=[dict(key='weights', type='loras', node='2', input='lora_name')])
        self.stack.enter_context(patch.object(registry, 'get', return_value=spec))
        self.stack.enter_context(patch.object(registry, 'load_graph', return_value=graph))
        self.stack.enter_context(patch.object(plugins, 'run_hooks', return_value=None))
        return local, graph

    def test_native_lora_moved_paths_never_reach_submission(self):
        files = ['only_pt.pt', 'only_ckpt.ckpt', 'only_bin.bin', 'only_safetensors.safetensors']
        self.native_lora_workflow(['A/local.pt'], ['B/' + name for name in files])
        send = self.stack.enter_context(patch.object(run_api.ComfyClient, 'submit', return_value='simulated'))

        for filename in files:
            for name in ('old/' + filename, 'old\\' + filename.upper(), ' old/' + filename + ' '):
                params = {'weights': [dict(name=name)]}
                for dry_run in (True, False):
                    with self.subTest(name=name, dry_run=dry_run):
                        send.reset_mock()
                        with self.assertRaisesRegex(CliError, '精确匹配') as error:
                            run_api.submit('demo', params, dry_run=dry_run)
                        self.assertEqual(error.exception.code, 'bad_param')
                        send.assert_not_called()

            old = 'old/' + filename
            studio = run_api.prepare_submission('demo', {'studio_loras_0': [dict(name=old)]}, dry_run=True)
            self.assertEqual(studio['graph']['bs_lora_0_0']['inputs']['lora_name'], old)
            target = 'B/' + filename
            stem = Path(filename).stem
            cases = [(target, target), (' ' + target + ' ', target), ('b\\' + filename.upper(), 'b/' + filename.upper()),
                     (stem, target), ('old/' + stem, target)]
            if filename.endswith('.safetensors'):
                with self.assertRaisesRegex(CliError, '精确匹配'):
                    run_api.prepare_submission('demo', {'weights': [dict(name=filename)]}, dry_run=True)
            else:
                cases.append((filename, target))
            for name, expected in cases:
                with self.subTest(name=name):
                    send.reset_mock()
                    params = {'weights': [dict(name=old, active=False), dict(name=name)]}
                    preview = run_api.prepare_submission('demo', params, dry_run=True)['graph']
                    send.assert_not_called()
                    self.assertEqual(run_api.submit('demo', params)['status'], 'queued')
                    send.assert_called_once_with(preview)
                    actual = preview['ab_lora_1_1']['inputs']['lora_name']
                    self.assertEqual(actual.replace(chr(92), '/'), expected)

    def test_native_lora_dry_runs_resolve_local_and_yaml_names_without_root_order(self):
        local, graph = self.native_lora_workflow(
            ['A/dual.safetensors', 'A/other.pt', 'A/top.pt', 'same/x.pt'],
            ['B/dual.safetensors', 'B/other.pt', 'B/solo.safetensors', 'top.pt', 'same/x.pt'])

        def prepare(key, name):
            rows = [dict(name=name, strength=0, clipStrength=-0.5), dict(name='dual', active=False)]
            result = run_api.prepare_submission('demo', {key: rows}, dry_run=True)
            node = 'ab_lora_1_1' if key == 'weights' else 'bs_lora_0_0'
            inputs = result['graph'][node]['inputs']
            self.assertEqual((inputs['strength_model'], inputs['strength_clip']), (0, -0.5))
            return inputs['lora_name'].replace(chr(92), '/')

        with lora.batch_index(), patch.object(lora, 'local_files', wraps=lora.local_files) as files:
            for key in ('weights', 'studio_loras_0'):
                for name in ('dual', 'dual.safetensors', 'old/dual', 'old/dual.safetensors', 'old/other.pt', 'top'):
                    with self.subTest(key=key, name=name), self.assertRaisesRegex(CliError, '同名.*相对路径'):
                        prepare(key, name)
                for name in ('x', 'same/x.pt'):
                    with self.subTest(key=key, name=name), self.assertRaisesRegex(CliError, '同名.*目录'):
                        prepare(key, name)
                for name, expected in [('top.pt', 'top.pt'), ('B/dual.safetensors', 'B/dual.safetensors'),
                                       (r'A\other.pt', 'A/other.pt'), ('B/dual', 'B/dual.safetensors'),
                                       ('old/solo', 'B/solo.safetensors'), ('solo', 'B/solo.safetensors'),
                                       ('b/SOLO.safetensors', 'b/SOLO.safetensors'),
                                       ('missing.pt', 'missing.pt'), ('old/solo.pt', 'old/solo.pt')]:
                    with self.subTest(key=key, name=name):
                        self.assertEqual(prepare(key, name), expected)
            self.assertEqual(prepare('studio_loras_0', 'old/solo.safetensors'), 'old/solo.safetensors')
            with self.assertRaisesRegex(CliError, '精确匹配'):
                prepare('weights', 'old/solo.safetensors')
            files.assert_called_once()
        self.assertEqual(graph['2']['inputs']['lora_name'], 'top.pt')
        (local / 'A/solo.safetensors').touch()
        with self.assertRaisesRegex(CliError, '同名'):
            lora.resolve_lora_name('solo')

    def test_model_roots_match_preview_and_read_only_lora_inventory(self):
        root = self.installation('ComfyUI')
        shared = self.base / 'shared'
        external = self.base / '资源'
        for folder, name in [(root / 'models/loras', 'local.pt'), (external / 'ink', 'ink.bin'),
                             (external / 'style/deep', 'deep.safetensors'), (shared / 'loras', 'shared.ckpt'),
                             (external / 'weights', 'base.safetensors'), (external / 'more', 'more.pt')]:
            folder.mkdir(parents=True)
            (folder / name).touch()
        (root / 'extra_model_paths.yaml').write_text(
            'one:\n  base_path: ../资源\n  is_default: true\n  loras: |\n    ink\n    style\n    ink\n'
            '  checkpoints: weights\ntwo:\n  loras:\n    - "' + (external / 'more').as_posix() + '"\n'
            '    - ../shared/loras\n    - ../资源/missing\nbad:\n  loras: !wrong value\n', encoding='utf-8')
        config.update(lambda cfg: cfg.update(extra_model_dirs=[str(shared)]))
        preview = self.scan(comfy_dir=str(root))
        self.assertTrue(preview['loras']['warnings'])
        self.assertEqual(preview['loras']['count'], 5)
        self.assertIsNone(config.path('comfy_dir'))
        setup.save_setup(dict(comfy_dir=str(root), revision=preview['revision']))
        config.reset_cache()
        library = models_ops.scan_models(category='loras')
        self.assertEqual(library['total'], 5)
        self.assertEqual(models_ops.scan_models(category='checkpoints')['total'], 1)
        self.assertEqual({row['name'] for row in library['items']},
                         {row['file'] for row in lora.scan_loras(source='fs')})
        self.assertTrue(all(not r['writable'] for r in library['items'] if r['name'] != 'local.pt'))
        self.assertEqual(config.lora_dir(), root / 'models/loras')
        self.assertEqual(lora.resolve_lora_name('deep').replace(chr(92), '/'), 'deep/deep.safetensors')
        self.assertEqual(config.load()['extra_model_dirs'], [str(shared)])
        self.assertFalse(config.load()['shared_model_dirs'])
        with patch.object(setup, 'SCAN_TIME_BUDGET', 0):
            self.assertTrue(setup.scan_loras()['truncated'])

    def test_nested_user_install_competes_with_drive_and_truncation_never_auto_fills(self):
        first = self.installation('drive/ComfyUI')
        second = self.installation('home/Downloads/renamed/ComfyUI')
        with patch.object(setup, '_drive_roots', return_value=[self.base / 'drive']):
            report = setup.discover_paths(startup=True)
            self.assertEqual({row['path'] for row in report['comfy_dirs']}, {str(first), str(second)})
            self.assertNotIn('selected', report)
            with self.assertRaises(CliError):
                setup.fill_discovered(str(first), report['revision'])
            with patch.object(setup, 'COMFY_USER_SCAN_MAX_DIRS', 1):
                partial = setup.discover_paths(refresh=True)
            self.assertTrue(partial['truncated'])
            self.assertNotIn('selected', partial)
        self.assertFalse(config.CONFIG_PATH.exists())

    def test_external_only_setup_status_and_reopen_after_switch(self):
        root = self.installation('pack/ComfyUI')
        external = self.base / 'LoRA 外置'
        external.mkdir()
        (external / 'example.pt').touch()
        (root / 'extra_model_paths.yaml').write_text(
            'models:\n  base_path: ../..\n  loras: ["LoRA 外置", "LoRA 外置"]\n', encoding='utf-8')
        setup.save_setup(dict(comfy_dir=str(root)))
        web = FakeWeb()
        web.probe = lambda: {'up': False}
        with plugins.request_context('admin', '127.0.0.1'):
            status, response = self.setup_web_api.api_setup_status(web, {})
        self.assertEqual((status, response['data']['lora_state']), (200, 'ready'))
        self.assertEqual([item['file'] for item in lora.scan_loras(source='fs')], ['example.pt'])
        second = self.installation('other')
        instances.add_instance(dict(id='other', comfy_dir=str(second)))
        instances.switch_instance('other')
        config.reset_cache()
        self.assertEqual(self.scan()['loras']['count'], 0)
        instances.switch_instance('default')
        config.reset_cache()
        self.assertEqual(self.scan()['loras']['count'], 1)
        (root / 'extra_model_paths.yaml').write_text('group:\n  loras: *loop\n', encoding='utf-8')
        self.assertEqual(self.scan()['loras']['count'], 0)

    def test_same_name_profiles_keep_independent_registration_and_import_ids(self):
        root = self.installation('ComfyUI')
        paths = []
        for profile in ('default', 'bob', 'carol'):
            path = root / 'user' / profile / 'workflows' / 'same.json'
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({'nodes': []}), encoding='utf-8')
            paths.append(str(path))
        (root / 'workflows').mkdir()
        (self.app / 'tools').mkdir()
        (self.app / 'tools/ui2api.py').touch()

        def convert(command, **kwargs):
            Path(command[-1]).write_text(json.dumps({'1': {'class_type': 'SaveImage', 'inputs': {}}}))
            return SimpleNamespace(returncode=0, stdout='', stderr='')

        with patch.object(setup.subprocess, 'run', side_effect=convert):
            first = setup.save_setup(dict(comfy_dir=str(root), workflows=[{'path': paths[1]}]))
            self.assertEqual(first['imported'][0]['id'], 'same')
            report = self.scan()
            self.assertEqual(len(report['workflow_roots']), 4)
            self.assertEqual([r['path'] for r in report['workflows'] if r['registered']], [paths[1]])
            second = setup.save_setup(dict(comfy_dir=str(root), workflows=[{'path': paths[2]}],
                                          default_workflow='path:' + paths[2]))
            self.assertEqual(second['default_workflow'], 'same_2')
            self.assertEqual(registry.get('same_2')['source_path'], paths[2])
        with patch.object(setup, 'MAX_PROFILES', 1):
            self.assertTrue(setup.scan_workflows_report(str(root))['truncated'])

    def test_api_setup_import_text_rejects_non_loopback(self):
        api = self.setup_web_api
        web = FakeWeb()
        with patch.object(setup, 'import_upload') as upload:
            with plugins.request_context('admin', '192.0.2.1'):
                status, body = api.api_setup_import(
                    web, {}, {'text': '{"nodes": []}', 'filename': 'x.json'}
                )
            self.assertEqual(status, 403)
            self.assertEqual(body['error']['code'], 'forbidden')
            upload.assert_not_called()

        with patch.object(setup, 'import_upload', return_value={'id': 'x'}) as upload:
            with plugins.request_context('admin', '127.0.0.1'):
                status, body = api.api_setup_import(
                    web, {}, {'text': '{"nodes": []}', 'filename': 'x.json'}
                )
            self.assertEqual(status, 200)
            self.assertEqual(body['data'], {'id': 'x'})
            upload.assert_called_once()
            args, kwargs = upload.call_args
            self.assertEqual(args[0], '{"nodes": []}')
            self.assertEqual(kwargs['filename'], 'x.json')
            self.assertIsNone(kwargs['wf_id'])

    def test_workflow_api_options_error_is_reported_and_sanitized(self):
        api = self.workflow_web_api

        class BreakingClient:
            def __init__(self, timeout=None):
                pass

            def object_info_for(self, classes):
                raise CliError('comfy_down', '连不上 secret-local-comfy')

        detail = {
            'id': 'demo',
            'fields': [{'key': 'sampler', 'type': 'select',
                        'lookup': ['1', 'sampler_name'], 'options': []}],
        }

        class DetailWeb(FakeWeb):
            timeout = 2.0

            def first(self, q, key):
                return 'demo' if key == 'id' else ''

            def upstream(self, fn):
                return fn()

        with patch.object(api.registry, 'get', return_value={'id': 'demo'}), \
                patch.object(api.registry, 'describe', return_value=detail), \
                patch.object(api.registry, 'load_graph', return_value={
                    '1': {'class_type': 'KSampler', 'inputs': {}}}), \
                patch.object(api, 'ComfyClient', BreakingClient):
            status, data = api.api_workflows(DetailWeb(), {'id': ['demo']})
        self.assertEqual(status, 200)
        payload = data['data']
        self.assertEqual(payload['options_error'], 'ComfyUI 没在运行，下拉选项未刷新')
        self.assertTrue(payload['options_partial'])
        self.assertNotIn('secret', json.dumps(data, ensure_ascii=False))


if __name__ == '__main__':
    unittest.main()
