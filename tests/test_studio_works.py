"""Exercise the real work-history and relay routes with a disposable ledger and upstream."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tests'))
import test_batch_http as host
import test_batch_ledger as ledger
from test_intake_paths import picture
from agentbridge import plugins, registry, sqlite_util
from agentbridge.services import batch, batch_ledger, run_api, studio_relay, studio_works, work_index

WORKS = '/api/studio/works'
RELAY = '/api/studio/relay'
RECIPE = dict(scope='library1', recipe_id='ink', version='v1')
RESOURCE = dict(scope='library1', resource_id='r1', version='v1')


class WorkTests(unittest.TestCase):
    upstream = ledger.LedgerTests.upstream
    configure = ledger.LedgerTests.configure
    assertCode = ledger.LedgerTests.assertCode
    http = host.BatchHTTPTests.http

    def setUp(self):
        host.BatchHTTPTests.setUp(self)
        self.install('studio')

    def install(self, name):
        shutil.copytree(ROOT / 'plugins' / name, self.root / 'plugins' / name)
        self.assertIn(name, [ctx.plugin_id for ctx in plugins.discover(refresh=True)], plugins.errors())

    def finish(self, operation='op1', status='success'):
        self.assertEqual(batch.dispatch(operation)['status'], 'submitted')
        row = self.api.pending.pop()
        self.api.history[row[1]] = ledger.history(row, status)
        return batch.reconcile(operation)['items'][0]['job_id']

    def detail(self, job):
        return self.http(WORKS, dict(action='detail', job_id=job))

    def test_workshop_negative_prompts_reach_the_declared_input_per_saved_page(self):
        path = self.graph.parent / 'moss.json'
        spec = json.loads(path.read_text())
        spec['negative_slot'] = 'avoid'
        spec['fields'].append(dict(key='avoid', node='1', input='exclude', type='textarea'))
        path.write_text(json.dumps(spec))
        graph = json.loads(self.graph.read_text())
        graph['1']['inputs']['exclude'] = 'default'
        self.graph.write_text(json.dumps(graph))
        self.install('run')
        self.install('creative_studio')
        route = '/api/creative_studio/'
        state = self.http(route + 'state', {})
        pages = state['doc']['series'][0]['pages']
        template = pages.pop()
        for i, negative in enumerate(('first', 'second', '   ')):
            page = deepcopy(template)
            page.update(id=f'page{i}', negative=negative)
            for j, section in enumerate(page['sections']):
                section['id'] = f'section{i}_{j}'
            page['sections'][0]['text'] = f'scene{i}'
            pages.append(page)
        saved = self.http(route + 'save', dict(doc=state['doc'], rev=state['rev']))
        info = {'Draw': {'input': {'required': {'text': ['STRING'], 'seed': ['INT'], 'exclude': ['STRING']}}}}
        target = ['avoid', '1', 'exclude']
        items = [dict(id=f'token{i}', page=page['id']) for i, page in enumerate(pages)]
        plan = dict(id='group', workflow='moss', mode='写词', rev=saved['rev'], confirm=True,
                    items=items, params={'caption': 'old', 'avoid': 'inherited'}, negative_target=target)
        self.http(route + 'prepare', plan)
        with patch.object(ledger.ComfyClient, 'object_info_for', return_value=info):
            for i, item in enumerate(items):
                current = self.http(route + 'plan', {})['plan']
                self.assertEqual([entry['status'] for entry in current['items']], ['queued']*i + ['unsent']*(3-i))
                pending = current['items'][i]
                self.assertEqual((pending['id'], pending['page']), (item['id'], item['page']))
                body = dict(item, plan=current['id'], workflow='moss', rev=saved['rev'], confirm=True)
                result = self.http(route + 'submit', body)
                self.assertEqual(result['status'], 'queued')
                self.assertEqual(result, self.http(route + 'submit', body))
        actual = [post[2]['1']['inputs'] for post in self.api.posts]
        self.assertEqual([(x['text'], x['exclude']) for x in actual],
                         [('scene0', 'first'), ('scene1', 'second'), ('scene2', 'inherited')])
        jobs = self.http(route + 'jobs', {})['items']
        self.assertEqual([j['params']['avoid'] for j in jobs], ['inherited', 'second', 'first'])
        self.assertTrue(all(j['negative_target'] == target and 'negative' not in j['params'] for j in jobs))

    def test_plan_binding_blocks_wrong_instance_for_resume_refresh_and_retry(self):
        second = self.upstream()
        self.configure(active='local', other=second)
        self.install('run')
        self.install('creative_studio')
        route = '/api/creative_studio/'
        state = self.http(route + 'state', {})
        pages = state['doc']['series'][0]['pages']
        template = pages.pop()
        for index in range(3):
            page = deepcopy(template)
            page.update(id=f'page{index}', title=f'Page {index}', sections=[
                dict(section, id=f'section{index}_{position}', text=f'scene{index}')
                for position, section in enumerate(page['sections'])])
            pages.append(page)
        saved = self.http(route + 'save', dict(doc=state['doc'], rev=state['rev']))
        items = [dict(id=f'token{index}', page=page['id']) for index, page in enumerate(pages)]
        plan = dict(id='group', workflow='moss', mode='写词', rev=saved['rev'], confirm=True,
                    items=items, params={'seed': 37})
        self.http(route + 'prepare', plan)
        self.assertEqual(self.http(route + 'plan', {})['plan']['instance'], 'local')
        requests = [
            dict(item, plan='group', workflow='moss', rev=saved['rev'], confirm=True)
            for item in items
        ]
        first = self.http(route + 'submit', requests[0])
        self.assertEqual((first['status'], first.get('code')), ('queued', None))
        self.assertEqual(len(self.api.posts), 1)
        self.assertEqual(self.http('/api/instances', dict(action='switch', id='other'))['active'], 'other')
        local_calls, other_calls = len(self.api.calls), len(second.calls)

        self.http(route + 'submit', requests[1], status=400, error='conflict')
        self.http(route + 'refresh', dict(id=items[0]['id']), status=400, error='conflict')
        self.assertEqual((len(self.api.calls), len(second.calls)), (local_calls, other_calls))
        self.assertEqual([item['status'] for item in self.http(route + 'plan', {})['plan']['items']],
                         ['queued', 'unsent', 'unsent'])

        self.http('/api/instances', dict(action='switch', id='local'))
        failed = dict(id='bad', workflow='moss', mode='写词', rev=saved['rev'], confirm=True,
                      items=[dict(id=f'bad{index}', page=page['id']) for index, page in enumerate(pages[:2])],
                      params={'seed': 'not-an-int'}, previous='group')
        self.http(route + 'prepare', failed)
        first = self.http(route + 'submit', dict(failed['items'][0], plan='bad', workflow='moss',
                                                rev=saved['rev'], confirm=True))
        self.assertEqual((first['status'], first['code']), ('failed', 'bad_param'))
        self.http('/api/instances', dict(action='switch', id='other'))
        self.http(route + 'submit', dict(id='retry', retry=first['id'], confirm=True),
                  status=400, error='conflict')
        self.assertEqual((len(self.api.calls), len(second.calls)), (local_calls, other_calls))
        jobs = self.http(route + 'jobs', {})['items']
        self.assertFalse(any(job.get('retry_id') for job in jobs))

        self.http('/api/instances', dict(action='switch', id='local'))
        self.api.history['p1'] = ledger.history(self.api.posts[0])
        self.assertEqual(self.http(route + 'refresh', dict(id=items[0]['id']))['status'], 'done')
        self.assertEqual(self.http(route + 'submit', requests[1])['status'], 'queued')
        self.assertEqual(len(second.posts), 0)
        self.assertEqual(len(self.api.posts), 2)

    def test_plan_template_binding_blocks_same_name_workflow_model_change(self):
        self.install('run')
        self.install('creative_studio')
        graph = json.loads(self.graph.read_text())
        graph['2'] = dict(class_type='CheckpointLoaderSimple',
                          inputs={'ckpt_name': 'before.safetensors'})
        graph['1']['inputs']['model'] = ['2', 0]
        self.graph.write_text(json.dumps(graph))
        route = '/api/creative_studio/'
        state = self.http(route + 'state', {})
        pages = state['doc']['series'][0]['pages']
        template = pages.pop()
        for index in range(3):
            page = deepcopy(template)
            page.update(id=f'page{index}', title=f'Page {index}', sections=[
                dict(section, id=f'section{index}_{position}', text=f'scene{index}')
                for position, section in enumerate(page['sections'])])
            pages.append(page)
        saved = self.http(route + 'save', dict(doc=state['doc'], rev=state['rev']))
        items = [dict(id=f'token{index}', page=page['id']) for index, page in enumerate(pages)]
        plan = dict(id='group', workflow='moss', mode='写词', rev=saved['rev'], confirm=True,
                    items=items, params={'seed': 37})
        self.http(route + 'prepare', plan)
        requests = [
            dict(item, plan='group', workflow='moss', rev=saved['rev'], confirm=True)
            for item in items
        ]
        first = self.http(route + 'submit', requests[0])
        self.assertEqual((first['status'], first.get('code')), ('queued', None))
        graph['2']['inputs']['ckpt_name'] = 'after.safetensors'
        self.graph.write_text(json.dumps(graph))

        self.http(route + 'submit', requests[1], status=400, error='conflict')
        self.assertEqual(len(self.api.posts), 1)
        self.assertEqual([item['status'] for item in self.http(route + 'plan', {})['plan']['items']],
                         ['queued', 'unsent', 'unsent'])
        self.assertEqual([job['id'] for job in self.http(route + 'jobs', {})['items']], [items[0]['id']])

        graph['2']['inputs']['ckpt_name'] = 'before.safetensors'
        self.graph.write_text(json.dumps(graph))
        self.assertEqual(self.http(route + 'submit', requests[1])['status'], 'queued')
        self.assertEqual([post[2]['2']['inputs']['ckpt_name'] for post in self.api.posts],
                         ['before.safetensors', 'before.safetensors'])

    def test_local_routes_filter_before_paging_and_do_not_read_graphs(self):
        for endpoint in (WORKS, RELAY):
            for options in (dict(role='viewer'), dict(origin=False)):
                self.http(endpoint, {}, status=403, error='forbidden', **options)
            self.host.peer = host.LAN
            self.http(endpoint, {}, status=403, error='forbidden')
            self.host.peer = host.LOCAL
        for fn in (studio_works.execute, studio_relay.execute):
            with plugins.request_context('viewer', host.LOCAL):
                self.assertCode('forbidden', fn, {})
        self.assertFalse(self.path.exists())
        first = self.request['items'][0]
        first.update(recipe=RECIPE)
        self.request['items'] = [first, dict(first, recipe=dict(RECIPE, scope='other')), first]
        result = batch.accept(self.request)
        query = dict(action='list', recipe=RECIPE, limit=1)
        with patch.object(batch_ledger, 'work_input', side_effect=AssertionError):
            page = self.http(WORKS, query)
            self.assertEqual(page['items'][0]['position'], 0)
            self.assertEqual(page['next_cursor'], result['items'][0]['job_id'])
            next_page = self.http(WORKS, dict(query, cursor=page['next_cursor']))
            self.assertEqual(next_page['items'][0]['position'], 2)
            self.assertIsNone(next_page['next_cursor'])
            self.assertFalse(self.http(WORKS, dict(query, recipe=dict(RECIPE, version='v2')))['items'])
            self.http(WORKS, dict(query, recipe={'recipe_id': 'ink'}), status=400, error='bad_param')
            self.http(WORKS, dict(query, limit=True), status=400, error='bad_param')
        self.assertNotIn('params', page['items'][0])
        with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
            db.execute('DELETE FROM work_links')
            db.execute('DELETE FROM work_records')
        self.assertEqual(len(self.http(WORKS, dict(action='list', resource=RESOURCE))['items']), 3)
        self.assertEqual(self.api.calls, [])

    def test_frozen_draft_precision_mapping_and_missing_dependencies(self):
        saved = self.http('/api/draft', dict(draft_id='main', format_version=1, revision=0,
                          content=dict(workflow='moss', selected=RECIPE, materials=[RESOURCE])))
        self.request.update(draft_id='main', revision=saved['revision'])
        rows = [dict(name='Ink.safetensors', strength=.987654321, clipStrength=0, active=active)
                for active in (True, False)]
        graph = json.loads(self.graph.read_text())
        graph['1']['inputs'].update(seed=18446744073709551615, text='actual')
        graph['2'] = dict(class_type='Lora Loader (LoraManager)', inputs={'loras': {'__value__': rows}})
        graph['3'] = dict(class_type='CheckpointLoaderSimple', inputs={'ckpt_name': 'missing.safetensors'})
        spec = deepcopy(registry.get('moss'))
        spec['fields'].append(dict(key='ink', node='2', input='loras', type='loras'))
        prepared = run_api.prepare_graph(spec, graph, dict(seed=101, caption='before'))
        job = batch.accept_prepared(self.request, prepared)['items'][0]['job_id']
        self.http('/api/draft', dict(saved, content={'workflow': 'moss'}))
        item = self.detail(job)
        self.assertEqual(item['recipe'], RECIPE)
        self.assertEqual(item['materials'], [RESOURCE])
        self.assertEqual(item['seeds'][0]['value'], '18446744073709551615')
        self.assertEqual(item['draw'], self.request['items'][0]['draw'])
        self.assertNotIn('graph', item)
        self.assertNotIn(self.api.url, json.dumps(item))
        self.assertTrue(any('模型' in msg for msg in item['warnings']))
        self.assertTrue(any('插件' in msg for msg in item['warnings']))
        self.assertEqual(self.http(WORKS, dict(action='list', recipe=RECIPE))['items'][0]['job_id'], job)
        restored = self.http(WORKS, dict(action='restore', job_id=job))['patch']
        self.assertEqual(restored['params'], dict(seed='18446744073709551615', caption='actual'))
        self.assertEqual(restored['loraDrafts']['ink']['stack'], rows)
        self.assertEqual(restored['selected'], RECIPE)
        self.assertEqual(self.api.calls, [])

    def managers(self, *keys):
        path = self.graph.parent / 'moss.json'
        spec = json.loads(path.read_text())
        graph = json.loads(self.graph.read_text())
        groups = {}
        for order, key in enumerate(keys):
            node = str(order + 2)
            spec['fields'].append(dict(key=key, node=node, input='loras', type='loras'))
            graph[node] = dict(class_type='Lora Loader (LoraManager)', inputs={'loras': {'__value__': []}})
            rows = [dict(name=f'{key}/{i % 4}.safetensors', strength=.87654321, clipStrength=i / 16,
                         active=i % 3 != 1, version=f'row-{i}') for i in range(16)]
            groups[key] = dict(stack=rows, active=key != 'moss', stage=key, order=order, version='archive-1')
        path.write_text(json.dumps(spec))
        self.graph.write_text(json.dumps(graph))
        return groups

    def save_groups(self, groups, revision=0):
        saved = deepcopy(groups)
        params = self.request['items'][0]['params']
        for key, group in saved.items():
            group.update(target=json.dumps([key, str(group['order'] + 2), 'loras']), dirty=True,
                         future={'origin': 'private'})
            params[key] = [dict(name=row['name'], strength=row['strength'], clipStrength=row['clipStrength'],
                                active=group['active'] and row['active']) for row in group['stack']]
        document = self.http('/api/draft', dict(draft_id='d1', format_version=1, revision=revision,
                             content=dict(workflow='moss', loraDrafts=saved, selected=RECIPE)))
        self.request['revision'] = document['revision']
        return document

    def test_disabled_manager_retains_editable_rows_across_reopen_reseed_and_one_side_edit(self):
        groups = self.managers('moss', 'k2')
        saved = self.save_groups(groups)
        accepted = self.http(host.BATCHES, self.request)
        job = accepted['items'][0]['job_id']
        edited = deepcopy(groups)
        edited['k2']['stack'][1]['clipStrength'] = .0123456789
        edited['k2']['version'] = 'archive-2'
        original = deepcopy(self.request)
        self.save_groups(edited, saved['revision'])
        self.assertEqual(self.http(host.BATCHES, original), accepted)
        second = self.http(host.BATCHES, dict(self.request, operation_id='edit'))['items'][0]['job_id']
        registry.load_all(refresh=True)
        detail = self.detail(job)
        params = original['items'][0]['params']
        self.assertEqual(detail['loraDrafts'], {k: dict(stack=params[k]) for k in groups})
        self.assertFalse(any(name.startswith('moss/') for name in detail['models']))
        self.assertNotIn('future', json.dumps(detail))
        info = {'Draw': {'input': {}}, 'Lora Loader (LoraManager)': {'input': {}}}
        with patch.object(ledger.ComfyClient, 'object_info_for', return_value=info):
            self.assertEqual(self.finish(), job)
        graph = self.api.posts[0][2]
        for node, count in [('2', 0), ('3', 11)]:
            self.assertEqual(sum(row['active'] for row in graph[node]['inputs']['loras']['__value__']), count)
        child = self.http(RELAY, dict(action='reseed', job_id=job, operation_id='new', target='local',
                                      confirm=True, seed='205'))['items'][0]['job_id']
        for key, expected in [(second, edited), (child, groups), (job, groups)]:
            restored = self.http(WORKS, dict(action='restore', job_id=key))
            self.assertEqual(restored['patch']['loraDrafts'], expected)
            self.assertEqual(studio_works.read_work(key)['draft']['loraDrafts']['moss']['future'], {'origin': 'private'})
        self.assertEqual(len(self.api.posts), 1)

    def test_single_group_never_borrows_metadata_from_different_execution_or_revision(self):
        groups = self.managers('k2')
        self.save_groups(groups)
        item = self.request['items'][0]
        rows = item['params']['k2']
        changed = deepcopy(rows)
        changed[0], changed[4] = changed[4], changed[0]  # Same name, different CLIP and switch.
        self.request['items'] = [item, dict(item, params=dict(item['params'], k2=changed)),
                                 dict(item, recipe=dict(RECIPE, version='v2'))]
        jobs = self.http(host.BATCHES, self.request)['items']
        first = self.http(WORKS, dict(action='restore', job_id=jobs[0]['job_id']))
        self.assertEqual(first['patch']['loraDrafts'], groups)
        stale = self.http(host.BATCHES, dict(self.request, operation_id='stale', revision=2))['items'][0]
        for job, expected in [(jobs[1], changed), (jobs[2], rows), (stale, rows)]:
            result = self.http(WORKS, dict(action='restore', job_id=job['job_id']))
            self.assertEqual(result['patch']['loraDrafts'], {'k2': dict(stack=expected)})
            self.assertTrue(any('LoRA' in warning for warning in result['warnings']))

    def test_unverified_group_never_populates_execution_or_moves_to_a_new_target(self):
        groups = self.managers('moss')
        self.save_groups(groups)
        item = self.request['items'][0]
        job = batch.accept(self.request)['items'][0]['job_id']
        prepared = run_api.prepare_submission('moss', item['params'])
        del prepared['graph']['2']
        incomplete = batch.accept_prepared(dict(self.request, operation_id='missing'), prepared)['items'][0]
        detail = self.detail(incomplete['job_id'])
        self.assertFalse(detail['loraDrafts'])
        self.assertTrue(any('执行栈' in message for message in detail['warnings']))
        self.assertNotIn('loraDrafts', self.http(WORKS, dict(action='restore', job_id=incomplete['job_id']))['patch'])
        fields = registry.get('moss')['fields']
        for replacement in [[dict(fields[-1], node='9')], [fields[-1], dict(fields[-1], key='other')]]:
            with patch.dict(registry.get('moss'), fields=fields[:-1] + replacement):
                result = self.http(WORKS, dict(action='restore', job_id=job))
                self.assertNotIn('loraDrafts', result['patch'])
                self.assertTrue(any('LoRA' in warning for warning in result['warnings']))

    def test_virtual_group_checks_the_loader_not_just_the_slot_number(self):
        graph = json.loads(self.graph.read_text())
        graph['2'] = dict(class_type='LoraLoader', inputs=dict(model=['1', 0], clip=['1', 1], lora_name='old'))
        self.graph.write_text(json.dumps(graph))
        key = 'studio_loras_0'
        row = dict(name='Ink.safetensors', strength=.5, clipStrength=0, active=True)
        group = dict(active=False, stack=[dict(row, version='v1')], stage='moss')
        content = dict(workflow='moss', loraDrafts={key: dict(group, target=json.dumps([key, key, 'loras']))})
        saved = self.http('/api/draft', dict(draft_id='d1', revision=0, format_version=1, content=content))
        self.request['items'][0]['params'][key] = [dict(row, active=False)]
        job = self.http(host.BATCHES, dict(self.request, revision=saved['revision']))['items'][0]['job_id']
        self.assertNotIn('2', studio_works.read_work(job)['graph'])
        result = self.http(WORKS, dict(action='restore', job_id=job))
        self.assertEqual(result['patch']['loraDrafts'], {key: group})
        self.assertTrue(any('动态' in warning for warning in result['warnings']))
        graph['5'] = graph.pop('2')
        for replacement in (graph, {'nodes': []}):
            self.graph.write_text(json.dumps(replacement))
            moved = self.http(WORKS, dict(action='restore', job_id=job))
            self.assertNotIn('loraDrafts', moved['patch'])
            self.assertTrue(any('映射' in warning for warning in moved['warnings']))

    def test_old_stack_only_or_conflicting_source_keeps_the_verified_execution(self):
        groups = self.managers('moss')
        saved = self.save_groups(groups)
        item = self.request['items'][0]
        actual = item['params']['moss']
        group = saved['content']['loraDrafts']['moss']
        for i, source in enumerate([dict(stack=actual), dict(stack=group['stack']),
                                    dict(group, target='["moss","9","loras"]'), dict(group, active=0),
                                    dict(group, order=-1), dict(group, version='')]):
            saved['content']['loraDrafts']['moss'] = source
            saved = self.http('/api/draft', saved)
            accepted = batch.accept(dict(self.request, operation_id=f'old{i}', revision=saved['revision']))
            result = self.http(WORKS, dict(action='restore', job_id=accepted['items'][0]['job_id']))
            self.assertEqual(result['patch']['loraDrafts'], {'moss': dict(stack=actual)})
            self.assertTrue(any('LoRA' in warning for warning in result['warnings']))

    def extract_request(self):
        os.environ.update(INTAKE_STATE=str(self.root / 'intake'), INTAKE_VAULT=str(self.root / 'vault'))
        self.install('intake')
        libraries = self.http('/api/intake/libraries')['defaults']
        return dict(action='extract', targets=[libraries['style-md']], confirm=True,
                    scope=self.http('/api/intake/assets/scope')['scope'])

    def completed_managers(self):
        self.http(host.BATCHES, self.request)
        info = {'Draw': {'input': {}}, 'Lora Loader (LoraManager)': {'input': {}}}
        with patch.object(ledger.ComfyClient, 'object_info_for', return_value=info):
            return self.finish(self.request['operation_id'])

    def read_style(self, receipt):
        source = plugins.call_capability('asset.source', work_index.reference(receipt), plugin='intake')
        return source['result']['style']

    def test_extract_editable_reopens_original_order_switches_and_versions_in_library(self):
        body = self.extract_request()
        groups = self.managers('moss', 'k2')
        groups['moss']['stack'][0].update(strength=0, clipStrength=-.625)
        groups['k2']['stack'][12]['strength'] = .123456789
        saved = self.save_groups(groups)
        frozen = saved['content']['loraDrafts']
        frozen['moss'].update(order=1, stage='MOSS')
        frozen['k2'].update(order=0, version='edited-2')
        self.request['revision'] = self.http('/api/draft', saved)['revision']
        body['job_id'] = self.completed_managers()
        self.http(WORKS, dict(body, group_mode='other'), status=400, error='bad_param')
        execution = self.http(WORKS, body)
        self.assertTrue(self.http(WORKS, dict(body, group_mode='execution'))['duplicate'])
        actual = self.read_style(execution)['groups']
        self.assertEqual([sum(row['active'] for row in g['loras']) for g in actual], [0, 11])
        self.assertTrue(all(set(g) == {'stage', 'loras'} for g in actual))
        self.assertNotIn('version', actual[0]['loras'][0])
        editable = dict(body, group_mode='editable')
        saved = self.http(WORKS, editable)
        self.assertEqual(saved['warnings'], [])
        self.assertFalse(saved['duplicate'])
        self.assertTrue(self.http(WORKS, editable)['duplicate'])
        plugins.discover(refresh=True)
        style = self.read_style(saved)
        expected = []
        for key in ('k2', 'moss'):
            group = frozen[key]
            rows = [dict(name=row['name'], model_weight=row['strength'], clip_weight=row['clipStrength'],
                         active=row['active'], version=row['version']) for row in group['stack']]
            expected.append(dict(stage=key, active=group['active'], version=group['version'], loras=rows))
        self.assertEqual(style['groups'], expected)
        self.assertEqual(self.read_style(execution)['groups'], actual)
        self.media()
        preview = self.http(WORKS, dict(editable, output_index=0))
        self.assertTrue(preview['preview_ready'])
        self.assertEqual(self.read_style(preview), style)
        path = '/api/intake/recipes?view=recipe&scope=' + body['scope']
        for card in self.http(path)['items']:
            item = self.http(path + '&recipe_id=' + card['recipe_id'] + '&version=' + card['version'])['item']
            if item['source']['resource_id'] == preview['resource_id']:
                self.assertEqual(item['snapshot']['groups'], expected)
                self.assertEqual(item['source']['source'], 'text')
                break
        else:
            self.fail('Saved recipe missing from library')
        self.assertEqual(len(self.api.posts), 1)

    def test_extract_falls_back_per_group_after_mapping_change_or_missing_revision(self):
        body = self.extract_request()
        payload = dict(positive='old', scope=body['scope'], targets=body['targets'])
        source = plugins.call_capability('asset.contribute', payload, plugin='intake')['result']
        ref = work_index.reference(source)
        self.request['items'][0]['resource'] = ref
        groups = self.managers('ink', 'k2')
        groups['ink'].update(active=False, stage='moss')
        groups['k2'].update(stack=[], active=False)
        self.save_groups(groups)
        body.update(job_id=self.completed_managers(), group_mode='editable')
        self.assertTrue(self.http('/api/intake/assets', dict(ref, action='trash'))['changed'])
        self.assertTrue(any('原素材' in w for w in self.detail(body['job_id'])['warnings']))
        saved = self.http(WORKS, body)
        ink, empty = self.read_style(saved)['groups']
        self.assertEqual((ink['stage'], ink['active']), ('moss', False))
        self.assertEqual(empty, dict(stage='k2', active=False, version='archive-1', loras=[]))
        fields = registry.get('moss')['fields']
        moved = [dict(f, node='9') if f['key'] == 'ink' else f for f in fields]
        with patch.dict(registry.get('moss'), fields=moved):
            partial = self.http(WORKS, body)
        self.assertEqual(len(partial['warnings']), 1)
        self.assertIn('ink', partial['warnings'][0])
        fallback, other = self.read_style(partial)['groups']
        self.assertEqual(set(fallback), {'loras'})
        self.assertTrue(all(not row['active'] and 'version' not in row for row in fallback['loras']))
        self.assertEqual(other, empty)
        for revision in (2, 0):
            self.request.update(operation_id=f'stale{revision}', revision=revision)
            stale = self.http(WORKS, dict(body, job_id=self.completed_managers()))
            self.assertEqual([w.split()[0] for w in stale['warnings']], ['ink', 'k2'])
            self.assertTrue(all('仅保存' in w for w in stale['warnings']))
            self.assertEqual(self.read_style(stale)['groups'], [fallback, dict(stage='k2', loras=[])])

    def test_extract_preserves_verified_row_versions_when_enabled_switch_was_implicit(self):
        body = self.extract_request()
        groups = self.managers('k2')
        saved = self.save_groups(groups)
        del saved['content']['loraDrafts']['k2']['active']
        self.request['revision'] = self.http('/api/draft', saved)['revision']
        result = self.http(WORKS, dict(body, job_id=self.completed_managers(), group_mode='editable'))
        self.assertIn('缺少整组开关', result['warnings'][0])
        group, = self.read_style(result)['groups']
        self.assertNotIn('active', group)
        self.assertEqual(group['version'], 'archive-1')
        self.assertEqual([row['version'] for row in group['loras']], [f'row-{i}' for i in range(16)])

    def test_extract_rejects_private_metadata_and_mismatched_rows_without_losing_execution(self):
        body = self.extract_request()
        groups = self.managers('moss', 'k2')
        groups['moss']['stack'][0]['version'] = '/private/model'
        self.save_groups(groups)
        stack = self.request['items'][0]['params']['k2']
        stack[0], stack[4] = stack[4], stack[0]
        body.update(job_id=self.completed_managers())
        result = self.http(WORKS, dict(body, group_mode='editable'))
        self.assertEqual([w.split()[0] for w in result['warnings']], ['moss', 'k2'])
        self.assertNotIn('/private', json.dumps(result))
        self.assertEqual(work_index.reference(result), work_index.reference(self.http(WORKS, body)))

    def test_extract_and_find_from_gallery_and_versioned_library(self):
        os.environ.update(INTAKE_STATE=str(self.root / 'intake'), INTAKE_VAULT=str(self.root / 'vault'))
        self.install('intake')
        batch.accept(self.request)
        job = self.finish()
        output = dict(scope=work_index.output_scope(), relative='p1.png')
        found = self.http(WORKS, dict(action='list', output=output))
        self.assertEqual(found['items'][0]['job_id'], job)
        self.assertFalse(self.http(WORKS, dict(action='list', output=dict(output, scope='other')))['items'])
        scope = self.http('/api/intake/assets/scope')['scope']
        libraries = self.http('/api/intake/libraries')['defaults']
        body = dict(action='extract', targets=[libraries['prompt-json'], libraries['style-md']], scope=scope,
                    job_id=job, confirm=True)
        self.http(WORKS, dict(body, confirm=False), status=400, error='bad_param')
        self.http(WORKS, dict(body, group_mode='editable'), status=400, error='bad_param')
        self.http(WORKS, dict(body, output_index=2), status=400, error='bad_param')
        saved = self.http(WORKS, body)
        self.assertFalse(saved['duplicate'])
        self.assertTrue(self.http(WORKS, body)['duplicate'])
        ref = work_index.reference(saved)
        self.assertEqual(self.detail(job)['extracted'], [ref])
        self.assertEqual(self.http(WORKS, dict(action='list', resource=ref))['items'][0]['job_id'], job)
        source = plugins.call_capability('asset.source', ref, plugin='intake')['result']
        self.assertEqual(source['prompt']['positive'], 'sample')
        self.assertEqual(source['prompt']['sampler']['seed_text'], '101')
        self.media()
        preview = self.http(WORKS, dict(body, output_index=0))
        self.assertTrue(preview['preview_ready'])
        self.assertEqual(self.api.calls.count('/view'), 1)
        self.assertEqual(len(self.api.posts), 1)

    def test_legacy_mapping_requires_matching_saved_values(self):
        accepted = batch.accept(self.request)
        job = accepted['items'][0]['job_id']
        work = studio_works.read_work(job)
        with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
            db.execute('DELETE FROM work_inputs')
            db.execute('UPDATE snapshots SET graph=?, params=?',
                       (json.dumps(work['graph']), json.dumps(dict(seed=101, caption='stale'))))
        self.assertEqual(self.detail(job)['mode'], 'legacy')
        restored = self.http(WORKS, dict(action='restore', job_id=job))
        self.assertEqual(restored['patch']['params'], {'seed': '101'})

    def test_reseed_only_the_selected_sampler(self):
        graph = json.loads(self.graph.read_text())
        graph['1']['inputs']['noise_seed'] = 27
        self.graph.write_text(json.dumps(graph))
        path = self.graph.parent / 'moss.json'
        spec = json.loads(path.read_text())
        spec['fields'].append(dict(key='noise', node='1', input='noise_seed', type='seed'))
        path.write_text(json.dumps(spec))
        batch.accept(self.request)
        job = self.finish()
        self.assertEqual([f['key'] for f in self.detail(job)['seed_fields']], ['seed', 'noise'])
        body = dict(action='reseed', job_id=job, operation_id='new', target='local', confirm=True, seed='267')
        self.http(RELAY, body, status=400, error='bad_param')
        self.http(RELAY, dict(body, seed_field='caption'), status=400, error='bad_param')
        self.http(RELAY, dict(body, seed_field='noise'))
        self.finish('new')
        self.assertEqual(self.api.posts[-1][2]['1']['inputs'], dict(seed=101, noise_seed=267, text='sample'))

    def test_reseed_preserves_template_after_changes_and_lost_receipt(self):
        batch.accept(self.request)
        job = self.finish()
        self.graph.write_text('{}')
        original = self.detail(job)
        self.assertTrue(any('模板' in msg for msg in original['warnings']))
        self.graph.unlink()
        body = dict(action='reseed', job_id=job, operation_id='new', target='local', confirm=True, seed='204')
        self.http(RELAY, dict(body, seed='101'), status=400, error='bad_param')
        self.http(RELAY, dict(body, seed='18446744073709551616'), status=400, error='bad_param')
        self.configure(url=self.upstream().url)
        self.http(RELAY, body, status=409, error='target_changed')
        self.assertFalse(self.detail(job)['output_current'])
        self.configure()
        changed = self.http(RELAY, body)
        self.http(RELAY, dict(body, seed='205'), status=409, error='operation_conflict')
        self.api.drop.add(2)
        self.assertEqual(batch.dispatch('new')['status'], 'receipt_unknown')
        self.assertEqual(self.http(RELAY, body)['status'], 'receipt_unknown')
        self.assertEqual(batch.recover()[0]['status'], 'submitted')
        self.assertEqual(len(self.api.posts), 2)
        self.assertEqual(self.api.posts[-1][2]['1']['inputs'], {'seed': 204, 'text': 'sample'})
        item = self.detail(changed['items'][0]['job_id'])
        self.assertEqual(item['template_id'], original['template_id'])
        self.assertEqual(item['origin'], dict(job_id=job, action='reseed'))
        self.assertEqual(self.detail(job)['seeds'][0]['value'], '101')

    def media(self):
        original = ledger.Handler.do_GET

        def serve(handler):
            if handler.path.startswith('/view?filename='):
                handler.server.calls.append('/view')
                raw = picture(3)
                handler.send_response(200)
                handler.send_header('Content-Length', str(len(raw)))
                handler.send_header('Content-Type', 'image/png')
                handler.end_headers()
                handler.wfile.write(raw)
            elif handler.path == '/object_info/LoadImage':
                handler.reply({'LoadImage': {'input': {'required': {'image': [['uploaded.png']]}}}})
            else:
                original(handler)

        change = patch.object(ledger.Handler, 'do_GET', serve)
        change.start()
        self.addCleanup(change.stop)

    def branch(self):
        self.media()
        self.api.upload_receipt = {'name': 'uploaded.png', 'type': 'input', 'subfolder': ''}
        folder = self.graph.parent
        spec = json.loads((folder / 'moss.json').read_text())
        spec.update(id='next', api_file='next.api.json')
        spec['fields'].append(dict(key='base', node='2', type='image', input='image'))
        (folder / 'next.json').write_text(json.dumps(spec))
        graph = json.loads(self.graph.read_text())
        graph['2'] = dict(class_type='LoadImage', inputs={'image': ''})
        graph['1']['inputs']['base'] = ['2', 0]
        (folder / 'next.api.json').write_text(json.dumps(graph))
        batch.accept(self.request)
        job = self.finish()
        return dict(action='branch', job_id=job, operation_id='stage2', output_index=0, workflow='next',
                    slot='base', params={'caption': 'stage two'}, target='local', confirm=True, draft_id='main', revision=0)

    def test_relay_concurrent_branch_failure_retry_and_second_branch(self):
        body = self.branch()
        self.http(RELAY, dict(body, slot='seed'), status=400, error='bad_param')
        self.http(RELAY, dict(body, output_index=False), status=400, error='bad_param')
        self.assertFalse(self.api.uploads)
        with ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(lambda _: ledger.call_as_admin(studio_relay.execute, body), range(4)))
        self.assertEqual(len({r['batch_id'] for r in replies}), 1)
        self.assertEqual(len(self.api.uploads), 1)
        self.assertEqual(self.http(RELAY, body), replies[0])
        job = self.finish('stage2', 'error')
        self.assertEqual(self.api.posts[-1][2]['2']['inputs']['image'], 'uploaded.png')
        self.assertEqual(self.detail(job)['origin']['output_index'], 0)
        retry = dict(action='retry', job_id=job, operation_id='again', target='local', confirm=True)
        self.http(RELAY, dict(retry, job_id=body['job_id']), status=400, error='bad_param')
        self.http(RELAY, retry)
        self.http(RELAY, dict(retry, operation_id='extra'), status=409, error='operation_conflict')
        child = self.finish('again')
        self.assertEqual(self.api.posts[1][2], self.api.posts[2][2])
        self.assertEqual(self.detail(job)['children'][0]['job_id'], child)
        self.assertEqual(len(self.api.uploads), 1)
        self.http(RELAY, dict(body, operation_id='fork', job_id=child))
        self.assertEqual(len(self.api.uploads), 2)
        self.assertEqual(len(self.api.posts), 3)

    def test_upload_receipt_survives_rollback_and_unknown_upload_stops(self):
        body = self.branch()
        with patch.object(work_index, 'record', side_effect=sqlite3.OperationalError('interrupted')):
            self.assertCode('ledger_error', studio_relay.execute, body)
        self.assertCode('batch_not_found', batch.get, 'stage2')
        self.http(RELAY, dict(body, params={'seed': 2}), status=409, error='operation_conflict')
        resume = dict(action='resume', target='local', operation_id='stage2', confirm=True)
        self.http(RELAY, dict(resume, target='elsewhere'), status=400, error='bad_param')
        self.assertEqual(self.http(RELAY, resume), self.http(RELAY, body))
        self.assertEqual(self.http(RELAY, resume)['operation_id'], 'stage2')
        self.assertEqual(len(self.api.uploads), 1)
        self.api.upload_receipt = {}
        other = dict(body, operation_id='lost')
        for _ in range(2):
            self.http(RELAY, other, status=400, error='upload_unknown')
        self.http(RELAY, dict(resume, operation_id='lost'), status=400, error='upload_unknown')
        self.assertEqual(len(self.api.uploads), 2)
        self.assertCode('batch_not_found', batch.get, 'lost')
        self.assertEqual(len(self.api.posts), 1)


if __name__ == '__main__':
    unittest.main()
