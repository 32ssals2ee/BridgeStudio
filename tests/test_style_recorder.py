"""Synthetic graphs and tag-only metadata. No external model or running ComfyUI required."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / part) for part in ('py', 'plugins', 'plugins/toolflow', 'plugins/intake')]
TEMP = tempfile.TemporaryDirectory(dir=ROOT / 'tests')
unittest.addModuleCleanup(TEMP.cleanup)
for key in list(os.environ):
    if key.startswith(('AGENT_BRIDGE_', 'INTAKE_', 'TAG_LIBRARY_', 'COMFY')):
        del os.environ[key]
os.environ.update(AGENT_BRIDGE_HOME=TEMP.name, AGENT_BRIDGE_ROOT=str(ROOT))

from agentbridge import registry, style_record
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from agentbridge.services import lora
from agentbridge.services.workflow import validate_graph
from intake_core import lib_styles, style_render
from intake_core.lib_dedupe import _style_core_key
from toolflow_core import importer, mimi, runner, uiconvert

PACK = ROOT / 'companions' / 'ComfyUI-BridgeStudio-Style-Recorder'
KIND = 'BridgeStudioStyleRecorder'
MANAGER = 'Lora Loader (LoraManager)'
INK = '<lora:ink:-0.75:0>'
SECOND = '<lora:ink:0.333:0.3335>'
BOOST = '<lora:boost:1>'
K2 = '<lora:wash:0.7:-0.5>'
RECIPE = dict(v=1, moss=[dict(tag=tag, fixed=tag == BOOST) for tag in (INK, BOOST, SECOND)],
              k2=[dict(tag=K2, fixed=False)])


def load_recorder():
    spec = importlib.util.spec_from_file_location('recorder_fixture', PACK / '__init__.py')
    package = importlib.util.module_from_spec(spec)
    links = SimpleNamespace(is_link=lambda value: isinstance(value, list) and len(value) == 2
                            and isinstance(value[0], str) and type(value[1]) is int)
    with patch.dict(sys.modules, {spec.name: package, 'comfy_execution.graph_utils': links,
                                  'comfy.cli_args': SimpleNamespace(args=SimpleNamespace(disable_metadata=False)),
                                  'nodes': SimpleNamespace(SaveImage=object)}):
        spec.loader.exec_module(package)
    return package.NODE_CLASS_MAPPINGS[KIND]


Recorder = load_recorder()


def node(kind, **inputs):
    return dict(class_type=kind, inputs=inputs)


def cached(text, model=None):
    return SimpleNamespace(outputs=[[model], [], [], [text]])


def run(graph, cache):
    execution = SimpleNamespace(dynprompt=SimpleNamespace(get_node=graph.__getitem__),
                                output_cache=SimpleNamespace(get_local=cache.get))
    return Recorder().record(None, graph['10']['inputs'].get('mode', 'auto'), False, '', 'BOOST', execution, '10')


def sampler(model, image):
    return node('KSampler', model=[model, 0], latent_image=[image, 0])


class RecorderTests(unittest.TestCase):
    def setUp(self):
        self.graph = {
            '1': node('EmptyLatentImage'), '2': node('CheckpointLoaderSimple'),
            '481': node(MANAGER, model=['2', 0]), '445': node(MANAGER, model=['481', 0]),
            '440': node(MANAGER, model=['445', 0], loras={'__value__': [
                dict(name='off', active=False), dict(name='ink', strength=.333, clipStrength=.3335, active=True)]}),
            '479': node(MANAGER, model=['2', 0]), 'old': node(MANAGER, model=['2', 0]),
            '618': node('easy anythingIndexSwitch', value0=['440', 0], value1=['old', 0], index=0),
            '667': node('easy anythingIndexSwitch', value0=['old', 0], value1=['479', 0], index=['idx', 0]),
            'idx': node('PrimitiveInt', value=1), 'shift': node('ModelSamplingFlux', model=['667', 0]),
            '8': sampler('618', '1'), '276': sampler('shift', '8'), '9': node('VAEDecode', samples=['276', 0]),
            '10': node(KIND, images=['9', 0], moss_model=['618', 0], k2_model=['shift', 0],
                       moss_1=['481', 3], moss_2=['445', 3], moss_3=['440', 3],
                       k2_1=['479', 3], k2_2=['old', 3]),
        }
        self.cache = {'481': cached(INK), '445': cached(BOOST), '440': cached('<lora:ink:0.333>'),
                      '479': cached(K2), 'old': cached('<lora:cached:1>'), 'idx': SimpleNamespace(outputs=[[1]])}
        self.taps = self.graph['10']['inputs']

    def check_empty(self):
        result = run(self.graph, self.cache)
        self.assertEqual(result['result'], ('',) * 4)
        self.assertEqual(result['ui']['bridge_style'], [])
        self.assertTrue(result['ui']['bridge_warning'])

    def test_active_branch_order_clip_and_cached_single_sampler(self):
        for mode in ('auto', 'STRING'):
            self.taps.update(mode=mode, images=['9', 0])
            self.graph['276'] = sampler('shift', '8')
            result = run(self.graph, self.cache)
            self.assertEqual(result['ui']['bridge_style'], [RECIPE])
            self.assertEqual(result['result'], (INK + ' ' + SECOND, K2, ' '.join([INK, BOOST, SECOND]), K2))
            self.taps['images'] = ['8', 0]
            self.assertEqual(run(self.graph, self.cache)['result'][1::2], ('', ''))
            self.taps['images'] = ['9', 0]
            self.graph['276'] = sampler('shift', '1')
            self.assertEqual(run(self.graph, self.cache)['result'][::2], ('', ''))

    def test_mimi_recorder_follows_compiled_branches_and_save_gates(self):
        nodes = {nid: dict(type='Fixture') for nid in (
            19, 22, 23, 26, 27, 28, 29, 54, 76, 77, 83, 269, 270, 271, 276, 277, 291, 292,
            293, 302, 454, 556, 559, 563, 564, 567, 700, 701, 702, 703, 704, 705, 706)}
        for nid in (290, 473):
            nodes[nid] = dict(type='JoinStringMulti', widgets_values=[3, ' '])
        nodes[10] = dict(type=KIND, inputs=[dict(name='images', link=1)],
                         widgets_values=['auto', True, 'Recorder', 'BOOST', ''])
        luts = {277:704, 556:705, 564:706}
        values = dict(bus='只用 B', MB='m', KB='k', on305=False, on474=False, on475=False,
                      save302=False, save54=True, save559=True, save567=True,
                      on434=False, on435=False, on704=True, on705=False, on706=True, compare=False)
        library = dict(m=dict(rows=registry.parse_lora_specs(INK)), k=dict(rows=registry.parse_lora_specs(K2)))
        cache = dict(style_m=cached(INK), style_k=cached(K2))
        notes = []

        def compile_branch(mode, source):
            taps = mimi._recorders(nodes, [[1, source, 0, 10, 0, 'IMAGE']], luts, notes)
            plan = dict(nodes=nodes, fields=[], dual=700, single=701, shift=702, flux=703,
                        luts=luts, recorders=taps)
            return mimi.build(plan, dict(values, mode=mode), library)[0]

        for mode, source, image, expected in [('双采', 553, '704', (INK, K2)),
                                              ('双采', 23, '23', (INK, '')),
                                              ('MOSS 单采', 705, '556', (INK, '')),
                                              ('K2 单采', 564, '564', ('', K2))]:
            graph = compile_branch(mode, source)
            tap = graph['10']['inputs']
            self.assertEqual(tap['images'], [image, 0])
            self.assertEqual((tap['save_png'], tap['filename_prefix'], tap['fixed_names']), (True, 'Recorder', 'BOOST'))
            self.assertEqual(run(graph, cache)['result'][:2], expected)
        self.assertNotIn('10', compile_branch('双采', 552))
        self.assertNotIn('10', compile_branch('MOSS 单采', 553))
        self.assertFalse(notes)
        extra = {707:dict(type='ImageApplyLUT+'), 812:nodes[10]}
        links = [[1, 23, 0, 707, 0, 'IMAGE'], [2, 707, 0, 812, 0, 'IMAGE']]
        self.assertFalse(mimi._recorders(extra, links, {**luts, 23:707}, notes))
        self.assertIn('#812', notes[0])
        self.assertIn('ComfyUI', notes.pop())
        self.assertNotIn('10', compile_branch('双采', 999))
        nodes[10]['widgets_values'][0] = 'STRING'
        self.assertNotIn('10', compile_branch('双采', 553))
        self.assertEqual(len(notes), 2)
        self.assertTrue(all('#10' in message and 'ComfyUI' in message for message in notes))

    def test_incoming_stack_precedes_widget_and_model_only_clip_is_zero(self):
        self.graph['stack'] = node('Lora Stacker (LoraManager)')
        self.graph['440']['inputs']['lora_stack'] = ['stack', 0]
        self.cache['stack'] = SimpleNamespace(outputs=[[[('ink.safetensors', -.0001, 0)]]])
        self.cache['440'] = cached('<lora:ink:-0.0001> <lora:ink:0.333>')
        self.graph['445'] = node('LoraLoaderModelOnly', model=['481', 0], lora_name='fast.safetensors',
                                 strength_model=-.4)
        self.assertEqual(run(self.graph, self.cache)['result'][0], ' '.join([
            INK, '<lora:fast:-0.4:0>', '<lora:ink:-0.0001:0>', SECOND]))

    def test_text_loader_replay_restores_clip_only_for_matching_pure_tags(self):
        self.graph['stack'] = node('Lora Stacker (LoraManager)')
        self.cache['stack'] = SimpleNamespace(outputs=[[[('boost.safetensors', 1, 1)]]])
        self.graph['tags'] = node('PrimitiveStringMultiline', value=INK + ' ' + SECOND)
        self.graph['440'] = node('LoRA Text Loader (LoraManager)', model=['2', 0],
                                 lora_stack=['stack', 0], lora_syntax=['tags', 0])
        self.cache['440'] = cached(BOOST + ' ' + INK + ' <lora:ink:0.333>')
        for mode in ('auto', 'STRING'):
            self.taps.update(mode=mode)
            self.assertEqual(run(self.graph, self.cache)['result'][0], INK + ' ' + SECOND)
        self.graph['tags']['inputs']['value'] = INK + ' <lora:other:0.333:0.3335>'
        self.assertEqual(run(self.graph, self.cache)['result'][0], INK + ' <lora:ink:0.333>')
        self.graph['tags'] = node('UnknownString')
        self.assertEqual(run(self.graph, self.cache)['result'][0], INK + ' <lora:ink:0.333>')

    def test_ambiguous_branch_missing_cache_and_bad_connections(self):
        self.graph['618'] = node('Any Switch (rgthree)', any_01=['old', 0], any_02=['440', 0])
        model = object()
        self.cache['618'] = cached('', model)
        self.cache['440'].outputs[0] = [model]
        self.assertEqual(run(self.graph, self.cache)['ui']['bridge_style'], [RECIPE])
        self.cache['old'].outputs[0] = [model]
        self.check_empty()
        del self.graph['618']['inputs']['any_01']
        del self.cache['445']
        self.check_empty()
        self.taps.update(mode='MOSS', moss_1=['481', 2])
        self.check_empty()
        self.taps.update(moss_1=['old', 3], moss_2=['idx', 0])
        self.check_empty()

    def test_explicit_string_ports_and_no_fallback_to_unrelated_cache(self):
        self.graph['s'] = node('PrimitiveString', value=INK + ' ' + INK)
        self.taps.update(mode='K2', k2_1=['s', 0], k2_2='<lora:other:1e-5:-0.4>')
        expected = ' '.join([INK, INK, '<lora:other:0.00001:-0.4>'])
        self.assertEqual(run(self.graph, {})['result'], ('', expected, '', expected))
        self.taps.update(k2_1='invalid ' + INK)
        self.check_empty()

    def test_ordered_constants_follow_connected_model_anchors_on_single_sampler(self):
        self.taps.update(mode='STRING', moss_1=INK, moss_2='', moss_3='', k2_1=K2, k2_2='')
        self.assertEqual(run(self.graph, self.cache)['result'][:2], (INK, K2))
        self.taps['images'] = ['8', 0]
        self.assertEqual(run(self.graph, self.cache)['result'][:2], (INK, ''))
        self.taps['images'] = ['9', 0]
        self.graph['276'] = sampler('shift', '1')
        self.assertEqual(run(self.graph, self.cache)['result'][:2], ('', K2))

    def test_fixed_name_survives_toolflow_extension_and_honors_relative_folder(self):
        self.cache['445'] = cached('<lora:boost.safetensors:1> <lora:sub/boost:1>')
        style, _, full, _ = run(self.graph, self.cache)['result']
        self.assertEqual(style, f'{INK} <lora:sub/boost:1> {SECOND}')
        self.assertIn('<lora:boost.safetensors:1>', full)

    def test_lazy_join_reads_only_the_selected_sources_without_running_the_join(self):
        self.graph['join'] = node('JoinStringMulti', inputcount=3, return_list=False,
                                  string_1=['old', 3], string_2=['440', 3], string_3=['481', 3])
        self.graph['concat'] = node('StringConcatenate', string_a=['join', 0], string_b=['445', 3])
        self.taps.update(mode='MOSS', moss_1=['concat', 0], moss_2='', moss_3='')
        self.assertEqual(run(self.graph, self.cache)['result'][2], ' '.join([SECOND, INK, BOOST]))
        self.graph['join']['inputs']['return_list'] = True
        self.check_empty()

    def test_manager_parameter_roundtrip_and_native_chain_rebuild(self):
        spec = dict(id='sample', fields=[dict(key='lora_stack', type='loras', node='481', input='loras')])
        graph = {'2': node('Base'), '481': node(MANAGER, model=['2', 0], clip=['2', 1], text=''),
                 '10': node(KIND, images=['8', 0], moss_model=['481', 0], moss_1=['481', 3]),
                 '8': sampler('481', '1'), '1': node('EmptyLatentImage')}
        text = INK + ' ' + SECOND
        graph = registry.apply_values(graph, spec, {'lora_stack': text})
        with patch.object(registry, 'load_graph', return_value=graph):
            entries, source = lora.current_stack(spec)
        self.assertEqual((source, registry._loras_text(entries)), ('graph', text))
        with patch.object(lora, '_lora_index', return_value={}):
            native = lora.rebuild_chain(graph, entries)
            self.assertNotIn('moss_1', native['10']['inputs'])
            self.assertEqual(registry.parse_lora_specs(run(native, {})['result'][0]), entries)
            self.assertEqual(run(lora.rebuild_chain(graph, []), {})['ui']['bridge_warning'], [])
            graph['10']['inputs']['mode'] = 'STRING'
            with self.assertRaises(CliError):
                lora.rebuild_chain(graph, entries)

    def test_toolflow_filter_keeps_clip_and_repeated_names(self):
        entries = registry.parse_lora_specs(INK + ' ' + BOOST + ' ' + SECOND)
        graph = {'481': node(MANAGER, loras={'__value__': entries}, text='')}
        stack = dict(node='481', items=[{}, {'status': 'missing'}, {}])
        importer.filter_missing_lora_graph(graph, dict(lora=dict(stacks=[stack])))
        self.assertEqual(graph['481']['inputs']['text'], INK + ' ' + SECOND)

    def test_toolflow_manager_serialized_widgets_match_api_inputs(self):
        stacker = 'Lora Stacker (LoraManager)'
        hidden = '__lm_autocomplete_meta_text'
        meta = dict(version=1, textWidgetName='text')
        rows = [dict(name='ink', active=True, strength=-.75, clipStrength='0'),
                dict(name='other', active=False, strength=1, clipStrength=1)]
        info = {stacker: dict(input=dict(required=dict(text=['AUTOCOMPLETE_TEXT_LORAS'], loras=['LORAS'])))}
        api = {'5': node(stacker, text='', loras=rows, __lm_autocomplete_meta_text=meta)}
        with patch.object(importer, '_object_info', return_value=info), patch.object(importer.assets, 'inventory', return_value={'lora': []}):
            expected = importer.preview(text=json.dumps(api))['graph']['5']['inputs']
        self.assertEqual(expected, {'text': '', 'loras': {'__value__': rows}})
        for names, values in (([hidden, 'text', 'loras'], [meta, '', rows]),
                              (['loras', hidden, 'text'], [rows, meta, '']),
                              ([], [meta, '', rows]), ([], ['', rows])):
            ui = dict(nodes=[dict(id=5, type=stacker, widgets_values=values,
                                  properties={'__lm_widget_ids': names})])
            graph = uiconvert.convert(ui, info)['graph']
            self.assertEqual(graph['5']['inputs'], expected)

    def test_toolflow_flattens_two_sixty_slot_banks(self):
        def bank(name, enabled):
            nodes, links = [], []
            for i in range(1, 61):
                rows = [dict(name=name + str(i), active=True, strength=-.25, clipStrength=0)]
                widgets = [dict(version=1, textWidgetName='text'), '', rows] if name == 'MB' else ['', rows]
                nodes.append(dict(id=i, type=MANAGER, mode=0 if i == enabled else 4, widgets_values=widgets,
                                  inputs=[dict(name='model', type='MODEL', link=i)],
                                  outputs=[dict(name='MODEL', type='MODEL', links=[i + 1])]))
                links.append([i, i - 1 if i > 1 else -10, 0, i, 0, 'MODEL'])
            links.append([61, 60, 0, -20, 0, 'MODEL'])
            return dict(id=name, name=name, inputNode=dict(id=-10), outputNode=dict(id=-20), nodes=nodes,
                        links=links, inputs=[dict(id='i', name='model', type='MODEL', linkIds=[1])],
                        outputs=[dict(id='o', name='model', type='MODEL', linkIds=[61])])

        def ui_node(nid, kind, links, outputs, widgets=()):
            return dict(id=nid, type=kind, mode=0, widgets_values=list(widgets),
                        inputs=[dict(name=name, type=typ, link=link) for name, typ, link in links],
                        outputs=[dict(name=typ, type=typ, links=consumers) for typ, consumers in outputs])

        nodes = [ui_node(1, 'Base', [], [('MODEL', [1, 2]), ('IMAGE', [3])]),
                 ui_node(2, 'MB', [('model', 'MODEL', 1)], [('MODEL', [4, 7])]),
                 ui_node(3, 'KB', [('model', 'MODEL', 2)], [('MODEL', [5, 8])]),
                 ui_node(8, 'Sample', [('model', 'MODEL', 4), ('latent_image', 'IMAGE', 3)], [('IMAGE', [6])]),
                 ui_node(9, 'Sample', [('model', 'MODEL', 5), ('latent_image', 'IMAGE', 6)], [('IMAGE', [9])]),
                 ui_node(10, KIND, [('images', 'IMAGE', 9), ('moss_model', 'MODEL', 7), ('k2_model', 'MODEL', 8)],
                         [], ['auto', False, 'synthetic', ''])]
        links = [[1, 1, 0, 2, 0, 'MODEL'], [2, 1, 0, 3, 0, 'MODEL'], [3, 1, 1, 8, 1, 'IMAGE'],
                 [4, 2, 0, 8, 0, 'MODEL'], [5, 3, 0, 9, 0, 'MODEL'], [6, 8, 0, 9, 1, 'IMAGE'],
                 [7, 2, 0, 10, 1, 'MODEL'], [8, 3, 0, 10, 2, 'MODEL'], [9, 9, 0, 10, 0, 'IMAGE']]
        ui = dict(nodes=nodes, links=links, definitions=dict(subgraphs=[bank('MB', 17), bank('KB', 60)]))
        info = {'Base': dict(input=dict(required={}), output=['MODEL', 'IMAGE']),
                'Sample': dict(input=dict(required=dict(model=['MODEL'], latent_image=['IMAGE'])), output=['IMAGE']),
                MANAGER: dict(input=dict(required=dict(model=['MODEL'], text=['AUTOCOMPLETE_TEXT_LORAS'],
                                                        loras=['LORAS'])), output=['MODEL', 'CLIP', 'STRING', 'STRING']),
                KIND: dict(input=json.loads(json.dumps(Recorder.INPUT_TYPES())), output_node=True,
                           output=list(Recorder.RETURN_TYPES))}
        result = uiconvert.convert(ui, info)
        self.assertEqual(result['stats']['subgraphs'], 2)
        graph = result['graph']
        self.assertIsNotNone(graph, str(result)[:600])
        report = validate_graph(graph, info)
        self.assertTrue(report['valid'], report)
        active = {key: n['inputs']['loras']['__value__'][0] for key, n in graph.items() if n['class_type'] == MANAGER}
        self.assertCountEqual([row['name'] for row in active.values()], ['MB17', 'KB60'])
        cache = {key: cached(registry._loras_text([row])) for key, row in active.items()}
        self.assertEqual(run(graph, cache)['result'][:2], ('<lora:MB17:-0.25:0>', '<lora:KB60:-0.25:0>'))


class BridgeTests(unittest.TestCase):
    def test_tag_validation_and_invalid_history(self):
        recipe = style_record.blocks(RECIPE)
        self.assertEqual(recipe['moss'], INK + ' ' + SECOND)
        self.assertEqual(recipe['moss_all'], ' '.join([INK, BOOST, SECOND]))
        for tag in ('invalid', INK + 'x', '<lora:../ink:1>', '<lora:a:101>', '<lora:b:nan>'):
            self.assertIsNone(style_record.blocks(dict(RECIPE, k2=[dict(tag=tag, fixed=False)])))
        self.assertIsNone(style_record.from_png('{"v":1,"moss":[],"k2":[],"k2":[]}'))
        hist = dict(status=dict(status_str='success', completed=True), prompt=[0, 'a'],
                    outputs={'10': dict(bridge_style=[RECIPE])})
        self.assertFalse(style_record.from_history(hist, 'b'))
        for status in (dict(status_str='error'), dict(status_str='success', completed=False),
                       dict(status_str='success', messages=[['execution_interrupted', {}]])):
            self.assertFalse(style_record.from_history(dict(hist, status=status), 'a'))
        client = ComfyClient(base_url='http://127.0.0.1:12345')
        with patch.object(runner, 'ComfyClient', return_value=client), patch.object(client, 'history', return_value=hist):
            job = runner.job('a')
            self.assertEqual(job['status'], 'done')
            self.assertEqual(job['style_records'], [dict(recipe, node='10')])
            hist['outputs']['10']['bridge_style'].append(RECIPE)
            self.assertTrue(runner.job('a')['style_records'][0]['unavailable'])

    def test_blank_and_fixed_only_blocks(self):
        record = dict(v=1, moss=[], k2=[dict(tag=BOOST, fixed=True)])
        recipe = style_record.blocks(record)
        self.assertEqual(recipe, dict(moss='', k2='', k2_all=BOOST))
        self.assertEqual(list(style_record.groups(recipe)), [])

    def test_style_markdown_and_dedup_preserve_order(self):
        groups = list(style_record.groups(style_record.blocks(RECIPE)))
        md = style_render._render_style_md('', 'comfyui', 'synthetic', '', '', '', groups, {}, '')
        read, _ = lib_styles._md_groups(md)
        self.assertEqual([g['stage'] for g in read], ['moss', 'k2'])
        self.assertEqual([row['clip_weight'] for row in read[0]['loras']], [0, .3335])

        def key():
            return _style_core_key('', '', '', groups, [], '', '', '')

        original = key()
        groups[0]['loras'].reverse()
        self.assertNotEqual(key(), original)
        groups[0]['loras'].reverse()
        self.assertEqual(key(), original)


if __name__ == '__main__':
    unittest.main()
