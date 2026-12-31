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
