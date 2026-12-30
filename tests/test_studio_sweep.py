"""Exercise the complete dry build and row checks with an in-memory ComfyUI."""
from copy import deepcopy
import json
from pathlib import Path
import runpy
import sys
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'py'))
from agentbridge import registry, plugins
from agentbridge.output import CliError
from agentbridge.services import lora, run_api, studio_sweep as sweep


def node(kind, **inputs):
    return dict(class_type=kind, inputs=inputs)


class SweepTests(unittest.TestCase):
    def setUp(self):
        self.graph = {
            'model': node('CheckpointLoaderSimple', ckpt_name='test.safetensors'),
            'image': node('LoadImage', image='refs/sky.png'),
            'text': node('CLIPTextEncode', clip=['model', 1], text='clouds'),
            's1': node('KSampler', model=['model', 0], seed=0, positive=['text', 0], latent_image=['image', 0]),
            'g': node('BasicGuider', model=['model', 0], conditioning=['text', 0]),
            'n': node('RandomNoise', noise_seed=2**64-1),
            's2': node('SamplerCustomAdvanced', noise=['n', 0], guider=['g', 0], latent_image=['s1', 0]),
            'out': node('SaveImage', images=['s2', 0]),
        }
        self.spec = dict(id='flow', fields=[])
        self.plan = dict(workflow='flow', key='studio_loras_0', index=1, weights=[.8, 0, .4],
                         params=dict(studio_loras_0=[
                             dict(name='line.safetensors', strength=.5, clipStrength=.7, active=True),
                             dict(name='ink.safetensors', strength=.6, clipStrength=0, active=True)]))

        def mock(obj, attr, **kw):
            p = patch.object(obj, attr, **kw)
            self.addCleanup(p.stop)
            return p.start()

        mock(sweep, '_records', new={})
        mock(registry, 'get', return_value=self.spec)
        mock(registry, 'load_graph', side_effect=lambda *a: deepcopy(self.graph))
        mock(lora, '_lora_index', return_value={})
        self.target = mock(run_api, 'submission_target', return_value=('desk', 'http://localhost'))
        self.hooks = mock(plugins, 'run_hooks', return_value=None)
        self.client = mock(sweep, 'ComfyClient').return_value.__enter__.return_value
        self.info = {n['class_type']: {'input': {}} for n in self.graph.values()}
        self.info['LoraLoader'] = {'input': {'required': {'strength_model': ['FLOAT', {'min': -2, 'max': 2}]}}}
        self.client.object_info_for.return_value = self.info
        self.client.submit.side_effect = ['one', 'two', 'three']

    def preview(self):
        self.summary = sweep.execute(dict(action='preview', plan=self.plan))
        self.ticket = self.summary['ticket']
        return self.summary

    def submit(self, confirm=True):
        return sweep.execute(dict(action='submit', plan=self.plan, ticket=self.ticket, confirm=confirm))

    def status(self):
        return sweep.execute(dict(action='status', ticket=self.ticket))

    def test_local_admin_route_only(self):
        ctx = Mock()
        runpy.run_path(str(ROOT / 'plugins/studio/plugin.py'))['setup'](ctx)
        route, = [call.args[2] for call in ctx.register_route.call_args_list
                  if call.args[:2] == ('POST', '/api/studio/sweep')]
        self.assertTrue(route.local_browser_only and route.no_store)
        for local, role, write in [(False, 'admin', True), (True, 'viewer', True), (True, 'admin', False)]:
            ctx.is_loopback.return_value = local
            ctx.current_role.return_value = role
            ctx.can_write.return_value = write
            with self.assertRaisesRegex(CliError, '仅限本机管理员'):
                route({}, dict(action='preview', plan=self.plan))
        self.assertEqual(sweep._records, {})
        ctx.can_write.return_value = True
        self.assertFalse(route({}, dict(action='preview', plan=self.plan))['submitted'])
        self.client.submit.assert_not_called()

    def test_lab_modes(self):
        stack = self.plan['params']['studio_loras_0']
        stack[0]['name'] = stack[1]['name']
        self.plan.update(mode='off', weights=[])
        self.assertEqual(self.preview()['weights'], ['L1', 'L2'])
        self.submit()
        for i, call in enumerate(self.client.submit.call_args_list):
            for j, entry in enumerate(stack):
                inputs = call.args[0][f'bs_lora_0_{j}']['inputs']
                self.assertEqual(inputs['strength_model'], 0 if i == j else entry['strength'])
                self.assertEqual(inputs['strength_clip'], 0 if i == j else entry['clipStrength'])
        stack[1]['clipStrength'] = .6
        self.plan.update(mode='linked', weights=[.6, .4, .4])
        self.assertEqual(self.preview()['weights'], [.4])
        self.submit()
        result = self.client.submit.call_args.args[0]['bs_lora_0_1']['inputs']
        self.assertEqual((result['strength_model'], result['strength_clip']), (.4, .4))

    def test_ambiguous_native_and_third_party_loaders(self):
        stack = self.plan['params']['studio_loras_0']
        stack[0]['name'] = stack[1]['name']
        with self.assertRaisesRegex(CliError, '唯一可达'):
            self.preview()
        stack[0]['active'] = False

        def replace_loader(_, payload):
            payload['graph']['bs_lora_0_1']['class_type'] = 'CustomLora'
        self.hooks.side_effect = replace_loader
        with self.assertRaisesRegex(CliError, '唯一可达'):
            self.preview()
        self.client.submit.assert_not_called()

    def test_only_one_model_weight_changes(self):
        original = deepcopy(self.graph)
        summary = self.preview()
        self.client.submit.assert_not_called()
        self.assertEqual([s['value'] for s in summary['seeds']], ['0', str(2**64-1)])
        self.assertEqual(summary['images'], [dict(node='image', ref='refs/sky.png')])
        self.assertEqual(summary['clip'], 0)
        self.assertNotIn('clouds', json.dumps(summary))
        self.assertNotIn('clouds', str(sweep._records))
        self.assertEqual(self.submit()['state'], 'queued')
        sent = [call.args[0] for call in self.client.submit.call_args_list]
        self.assertEqual([g[summary['node']]['inputs'].pop('strength_model') for g in sent], [0, .4, .8])
        for g in sent:
            self.assertEqual(g, sent[0])
            self.assertEqual(g['s1']['inputs']['seed'], 0)
            self.assertEqual(g['n']['inputs']['noise_seed'], 2**64-1)
            self.assertEqual(g[summary['node']]['inputs']['strength_clip'], 0)
        self.assertEqual(self.graph, original)
        self.assertEqual(self.plan['params']['studio_loras_0'][1]['strength'], .6)
        self.client.object_info_for.assert_called_once()
        self.client.upload_image.assert_not_called()

    def test_builtin_moss_dual_uses_original_seeds(self):
        root = ROOT / 'workflows/_builtin'
        self.graph = json.loads((root / 'mimi_moss_k2_native.api.json').read_text(encoding='utf8'))
        self.spec.update(json.loads((root / 'mimi_moss_k2_native.json').read_text(encoding='utf8')))
        slot = lora.studio_fields(self.graph, 'dual')[0]['key']
        self.plan['key'] = slot
        self.plan['params'] = {slot: self.plan['params']['studio_loras_0'], 'run_mode': 'dual'}
        result = self.preview()
        self.assertEqual({s['node']: s['value'] for s in result['seeds']},
                         {'16': '795073221152557', '276': '945871504766238'})

    def test_native_chain_and_inactive_entry(self):
        self.graph['load'] = node('LoraLoader', model=['model', 0], clip=['model', 1],
                                  lora_name='test.safetensors', strength_model=1, strength_clip=1)
        self.graph['s1']['inputs']['model'] = ['load', 0]
        self.spec['fields'] = [dict(key='stack', node='load', input='lora_name', type='loras')]
        self.plan['key'] = 'stack'
        stack = self.plan['params'].pop('studio_loras_0')
        stack[0]['active'] = False
        self.plan['params']['stack'] = stack
        self.assertEqual(self.preview()['node'], 'ab_lora_1_1')
        self.submit()
        self.assertEqual(self.client.submit.call_count, 3)

    def test_rejects_bad_inputs(self):
        for weights in ([1], [0, 0], [1, True], [0, None], [0, float('nan')], list(range(9))):
            self.plan['weights'] = weights
            with self.assertRaises(CliError):
                self.preview()
        self.plan['weights'] = [0, 1]
        self.plan['params']['studio_loras_0'][1]['active'] = False
        with self.assertRaises(CliError):
            self.preview()
        self.client.submit.assert_not_called()

    def test_rejects_extra_differences_and_unknown_sources(self):
        def hook(_, payload):
            g = payload['graph']
            g['s1']['inputs']['steps'] = 12 + g['bs_lora_0_1']['inputs']['strength_model']
        self.hooks.side_effect = hook
        with self.assertRaisesRegex(CliError, '其他变化'):
            self.preview()
        self.hooks.side_effect = None
        self.graph['n']['inputs']['noise_seed'] = ['ext', 0]
        with self.assertRaisesRegex(CliError, '种子'):
            self.preview()
        self.graph['n']['class_type'] = 'OtherNoise'
        self.graph['n']['inputs'] = {}
        with self.assertRaisesRegex(CliError, '噪声来源'):
            self.preview()
        self.client.submit.assert_not_called()

    def test_all_checked_before_first_send(self):
        self.preview()
        self.info['LoraLoader']['input']['required']['strength_model'][1]['max'] = .6
        with self.assertRaisesRegex(CliError, '0.8'):
            self.submit()
        self.client.submit.assert_not_called()
        self.assertEqual([r['status'] for r in self.status()['rows']], ['pending']*3)

    def test_drift_and_confirmation(self):
        self.preview()
        with self.assertRaises(CliError):
            self.submit(confirm='true')
        self.plan['weights'][0] = .9
        with self.assertRaises(CliError):
            self.submit()
        self.preview()
        self.target.return_value = ('another', 'http://localhost')
        with self.assertRaises(CliError):
            self.submit()
        self.preview()
        self.graph['text']['inputs']['text'] = 'changed'
        with self.assertRaises(CliError):
            self.submit()
        self.client.submit.assert_not_called()

    def test_partial_receipt_cannot_replay(self):
        self.preview()
        self.client.submit.side_effect = ['job-a', TimeoutError(), 'job-c']
        receipt = self.submit()
        self.assertEqual(receipt['state'], 'stopped')
        self.assertEqual(receipt['rows'][0]['prompt_id'], 'job-a')
        self.assertEqual([r['status'] for r in receipt['rows']], ['queued', 'unknown', 'pending'])
        self.assertEqual(self.status(), receipt)
        with self.assertRaises(CliError):
            self.submit()
        self.assertEqual(self.client.submit.call_count, 2)

    def test_expired_and_in_flight(self):
        self.preview()
        with patch.object(sweep.time, 'monotonic', return_value=10**20), self.assertRaises(CliError):
            self.submit()
        self.preview()
        def in_flight(graph, *, require_receipt):
            self.assertTrue(require_receipt)
            with self.assertRaises(CliError):
                self.submit()
            self.target.return_value = ('new', 'http://localhost')
            return 'job-id'
        self.client.submit.side_effect = in_flight
        self.assertEqual([r['status'] for r in self.submit()['rows']], ['queued', 'pending', 'pending'])
        self.client.submit.assert_called_once()

    def test_xy_model_prompt_and_trigger_words_do_not_leak_into_receipts(self):
        self.spec.update(prompt_slot='description', fields=[
            dict(key='base', node='model', input='ckpt_name', type='select'),
            dict(key='description', node='text', input='text', type='textarea')])
        self.plan = dict(workflow='flow', params=dict(description='start', __studio_words=['fixed']), axes=[
            dict(kind='model', key='base', values=['a.safetensors', 'b.safetensors']),
            dict(kind='prompt', key='description', values=['red sky', 'blue sky'])])
        cells = self.preview()['cells']
        self.assertEqual(len(set(c['hash'] for c in cells)), 4)
        self.assertEqual(cells[-1]['changes'], {'base': 'b.safetensors', 'description': 'blue sky'})
        self.assertEqual(cells[-1]['mergedPrompt'], 'blue sky, fixed')
        self.assertNotIn('blue sky', str(sweep._records))
        with self.assertRaisesRegex(CliError,'整批未提交'):
            self.submit()
        self.client.submit.assert_not_called()
        self.info['CheckpointLoaderSimple']['input']['required'] = {'ckpt_name':[['a.safetensors','b.safetensors']]}
        self.preview()
        self.client.submit.side_effect = ['A', 'B', 'C', 'D']
        self.submit()
        for i, call in enumerate(self.client.submit.call_args_list):
            expected = deepcopy(self.graph)
            expected['model']['inputs']['ckpt_name'] = 'ab'[i%2]+'.safetensors'
            expected['text']['inputs']['text'] = ['red sky', 'blue sky'][i//2]+', fixed'
            self.assertEqual(call.args[0], expected)
            self.assertEqual(sweep._digest(expected), cells[i]['hash'])

    def test_fixed_trigger_prompt_is_returned_once_for_archive_backfill(self):
        self.spec.update(prompt_slot='description', fields=[dict(key='description', node='text', input='text', type='textarea')])
        self.plan['params'].update(description='X', __studio_words=['ink'])
        summary = self.preview()
        self.assertEqual(summary['mergedPrompt'], 'X, ink')
        self.assertTrue(all('mergedPrompt' not in cell for cell in summary['cells']))

    def test_unmapped_unet_component_and_second_sampler_only(self):
        self.graph['base2'] = node('UNETLoader', unet_name='a.pt')
        self.graph['g']['inputs']['model'] = ['base2', 0]
        self.graph['s1']['inputs']['steps'] = 12
        self.graph['s3'] = node('KSampler', model=['base2', 0], latent_image=['s2', 0], seed=9, steps=8)
        self.graph['out']['inputs']['images'] = ['s3', 0]
        self.spec['fields'] = [dict(key='steps_3', type='int', input='steps', node='s3')]
        edits = sweep.studio_edits
        slot = next(f for f in edits.component_fields(self.spec, self.graph, None) if f['node'] == 'base2')
        self.plan = dict(workflow='flow', params={}, axes=[dict(kind='model', key=slot['key'], values=['a.pt','b.pt']),
                                                          dict(kind='steps', key='steps_3', values=[4,8])])
        self.info['UNETLoader'] = {'input': {'required': {'unet_name': [['a.pt', 'b.pt']]}}}
        self.client.submit.side_effect = ['A', 'B', 'C', 'D']
        with patch.object(edits, 'with_options', side_effect=lambda fs:[dict(f,options=['a.pt','b.pt']) for f in fs]):
            self.assertEqual([a['node'] for a in self.preview()['axes']], ['base2','s3'])
            self.submit()
        for i, call in enumerate(self.client.submit.call_args_list):
            self.assertEqual(call.args[0]['s1'], self.graph['s1'])
            self.assertEqual(call.args[0]['s3']['inputs']['steps'], [4,8][i//2])
            self.assertEqual(call.args[0]['base2']['inputs']['unet_name'], ['a.pt','b.pt'][i%2])

    def test_same_axis_conflicts_limit_disconnected_slots_and_changed_graph(self):
        self.graph['s1']['inputs'].update(steps=5, cfg=3)
        self.spec['fields'] = [dict(key=k, node='s1', input=k, type=t) for k,t in [('steps','int'),('cfg','float')]]
        steps = dict(kind='steps', key='steps', values=[1,2,3,4])
        cfg = dict(kind='cfg', key='cfg', values=[1,2,3,4])
        self.plan = dict(workflow='flow', params={}, axes=[steps,cfg])
        for axes, message in [([steps,cfg], '12'), ([steps,steps], '同一'), ([dict(steps,key='cfg')], '映射'),
                              ([dict(steps,values=[True,2])], '采样'), ([dict(cfg,values=[1,1])], '相同')]:
            self.plan['axes'] = axes
            with self.assertRaisesRegex(CliError,message):
                self.preview()
        self.plan['axes'] = [steps]
        self.graph['s1']['inputs']['steps'] = ['n',0]
        with self.assertRaisesRegex(CliError,'连线'):
            self.preview()
        self.graph['s1']['inputs']['steps'] = 5
        def alter(_, payload):
            payload['graph']['s1']['inputs']['seed'] = payload['graph']['s1']['inputs']['steps']
        self.hooks.side_effect = alter
        with self.assertRaisesRegex(CliError,'其他变化'):
            self.preview()
        self.client.submit.assert_not_called()

    def test_combo_file_and_strength_changes_preserve_other_inputs(self):
        key = self.plan['key']
        self.plan = dict(workflow='flow', params=self.plan['params'], axes=[
            dict(kind='combo', key=key, index=0, values=[[0],[0,1],[]])])
        cells = self.preview()['cells']
        self.assertEqual([[x['strength'] for x in c['changes'][key]] for c in cells], [[.5,0],[.5,.6],[0,0]])
        self.plan['axes'] = [dict(kind='file', key=key, index=0, values=['a/one.pt','b/two.pt']),
                             dict(kind='strength', key=key, index=0, values=[0,.3])]
        self.info['LoraLoader']['input']['required']['lora_name'] = [['a/one.pt','b/two.pt','ink.safetensors']]
        self.preview()
        self.client.submit.side_effect = ['A','B','C','D']
        self.submit()
        for i, call in enumerate(self.client.submit.call_args_list):
            inputs = call.args[0]['bs_lora_0_0']['inputs']
            self.assertEqual(inputs['lora_name'], ['a/one.pt','b/two.pt'][i%2])
            self.assertEqual(inputs['strength_model'], [0,.3][i//2])
            self.assertEqual(inputs['strength_clip'], .7)

    def test_manager_uses_verified_names_and_preserves_text_outside_tags(self):
        kind = 'Lora Loader (LoraManager)'
        self.graph['mgr'] = node(kind, model=['model',0], clip=['model',1], text='fixed words', loras={'__value__':[]})
        self.graph['s1']['inputs']['model'] = ['mgr',0]
        self.spec['fields'] = [dict(key='group', type='loras', input='loras', node='mgr')]
        self.plan = dict(workflow='flow', params={'group':self.plan['params'][self.plan['key']]},
                         axes=[dict(kind='file', key='group', index=0, values=['a.pt','b.pt'])])
        self.info[kind] = {'input':{}}
        self.client.get.return_value = ['a.pt','ink.safetensors']
        self.preview()
        with self.assertRaisesRegex(CliError,'缺少'):
            self.submit()
        self.client.submit.assert_not_called()
        self.client.get.return_value = ['a.pt','b.pt','ink.safetensors']
        self.preview()
        self.submit()
        self.assertEqual(self.client.get.call_count, 2)
        for i, call in enumerate(self.client.submit.call_args_list):
            inputs = call.args[0]['mgr']['inputs']
            self.assertTrue(inputs['text'].startswith('fixed words <lora:'+['a.pt','b.pt'][i]))
            self.assertEqual(inputs['loras']['__value__'][1]['clipStrength'], '0')

    def test_invalid_or_duplicate_receipt_stops_remaining_tasks_and_cannot_be_resent(self):
        for second in ('invalid/id', 'one'):
            self.client.submit.reset_mock()
            self.client.submit.side_effect = ['one', second, 'third']
            self.preview()
            self.assertEqual([r['status'] for r in self.submit()['rows']], ['queued','unknown','pending'])
            with self.assertRaises(CliError):
                self.submit()
            self.assertEqual(self.client.submit.call_count, 2)


if __name__ == '__main__':
    unittest.main()
