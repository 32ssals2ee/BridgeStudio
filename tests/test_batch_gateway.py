"""Exercise the dedicated Agent transport against a temporary batch ledger."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tests'))
from test_agent_gateway import fixture, request


class BatchGatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix='batch-agent-')
        cls.addClassCleanup(temp.cleanup)
        cls.app = Path(temp.name) / 'Studio'
        fixture(cls.app)
        for pattern in ('plugins/batch/*.py', 'plugins/batch/manifest.json',
                        'py/agentbridge/services/batch*.py', 'py/agentbridge/services/prompt.py',
                        'py/agentbridge/services/preview_jobs.py', 'py/agentbridge/services/preview_files.py',
                        'py/agentbridge/services/work_index.py', 'py/agentbridge/services/work_references.py',
                        'py/agentbridge/services/draft.py'):
            for source in ROOT.glob(pattern):
                target = cls.app / source.relative_to(ROOT)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)
        cls.command = [sys.executable, '-I', '-B', '-X', 'utf8', 'plugins/agent_gateway/plugin.py']
        flows = cls.app / 'workflows'
        flows.mkdir()
        fields = [dict(key='seed', type='seed', node='1', input='seed'),
                  dict(key='caption', type='text', node='1', input='text')]
        spec = dict(id='moss', api_file='moss.api.json', fields=fields, prompt_slot='caption')
        graph = {'1': dict(class_type='Draw', inputs=dict(seed=1, text=''))}
        (flows / 'moss.json').write_text(json.dumps(spec), 'utf-8')
        (flows / 'moss.api.json').write_text(json.dumps(graph), 'utf-8')

    def configure(self, active='local', url='http://127.0.0.1:1'):
        instances = [dict(id='local', comfy_url=url), dict(id='other', comfy_url='http://127.0.0.1:2')]
        (self.app / 'config.json').write_text(json.dumps(dict(active_instance=active, instances=instances)), 'utf-8')

    def setUp(self):
        self.configure()
        cases = json.loads((ROOT / 'docs/contracts-v1.json').read_text('utf-8'))['cases']
        payload = next(case['request'] for case in cases if case['name'] == 'accept')
        payload['operation_id'] = self._testMethodName
        payload['items'][0]['params']['caption'] = 'internal-canary'
        self.submit = request('batch', 'batch.accept', payload, confirm=True)
        self.query = request('batch', 'batch.get', dict(operation_id=payload['operation_id']))

    def call(self, *rows, rc=0):
        data = b''.join(json.dumps(row).encode() + b'\n' for row in rows)
        proc = subprocess.run([*self.command, '--jsonl'], cwd=self.app, input=data, capture_output=True, timeout=15)
        self.assertEqual(proc.returncode, rc, proc.stdout[:300])
        self.assertEqual(proc.stderr, b'')
        self.assertNotIn(b'internal-canary', proc.stdout)
        self.assertEqual(len(proc.stdout.splitlines()), len(rows))
        return [json.loads(line) for line in proc.stdout.splitlines()]

    def test_accept_retry_reopen_and_conflict(self):
        payload = self.submit['payload']
        payload['items'] *= 20
        first, retry = self.call(self.submit, self.submit)
        original = first['data']['result']
        self.assertEqual(set(original), {'operation_id', 'batch_id', 'target', 'status', 'paused', 'finished',
                                         'cancel_requested', 'counts', 'items', 'progress'})
        self.assertEqual(original['operation_id'], payload['operation_id'])
        self.assertEqual(original['target'], 'local')
        self.assertEqual(original['status'], 'accepted')
        self.assertEqual(original['counts'], {'accepted': 20})
        self.assertEqual(original['progress'], {'total': 20, 'done': 0})
        self.assertEqual(len({item['job_id'] for item in original['items']}), 20)
        for item in original['items']:
            self.assertEqual(set(item), {'job_id', 'status', 'prompt_id', 'cancel_requested'})
        self.assertEqual(original, retry['data']['result'])
        payload['revision'] += 1
        conflict, reopened = self.call(self.submit, self.query, rc=1)
        self.assertEqual(conflict['error']['code'], 'operation_conflict')
        self.assertEqual(original, reopened['data']['result'])

    def test_exact_policy_confirmation_and_no_graph(self):
        listing, legacy = self.call(dict(id=1, op='list'), request('batch', 'batch.list'))
        self.assertEqual(legacy['data']['result'], {'items': []})
        exposed = {row['name']: row for row in listing['data']['capabilities']
                   if row['provider'] == 'batch' and row['exposed']}
        self.assertEqual(set(exposed), {'batch.accept', 'batch.get', 'batch.list'})
        for name in ('batch.accept', 'batch.get'):
            self.assertTrue(exposed[name]['admin_only'])
            self.assertEqual(exposed[name]['scope'], 'local')
            self.assertEqual(exposed[name]['confirm_required'], name == 'batch.accept')
        payload = self.submit['payload']
        rows = self.call(dict(self.submit, confirm=1), dict(self.submit, provider='foreign'),
                         request('batch', 'batch.control', confirm=True),
                         dict(self.submit, payload=dict(payload, revision=True)),
                         dict(self.submit, payload=dict(payload, items=[dict(payload['items'][0], graph={})])),
                         dict(self.submit, payload=dict(payload, target='other')),
                         dict(self.query, payload=dict(self.query['payload'], include_inputs=True)),
                         self.query, rc=1)
        self.assertEqual([row['error']['code'] for row in rows], [
            'confirmation_required', 'capability_not_exposed', 'capability_not_exposed', 'bad_param',
            'bad_param', 'target_changed', 'bad_param', 'batch_not_found'])

    def test_jsonl_rechecks_target_on_every_call(self):
        with subprocess.Popen([*self.command, '--jsonl'], cwd=self.app, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
            def exchange(row):
                child.stdin.write(json.dumps(row).encode() + b'\n')
                child.stdin.flush()
                return json.loads(child.stdout.readline())

            timer = threading.Timer(15, child.kill)
            timer.start()
            try:
                accepted = exchange(self.submit)
                self.assertTrue(accepted['ok'], accepted)
                self.configure(active='other')
                self.assertEqual(exchange(self.submit)['error']['code'], 'target_changed')
                self.assertEqual(exchange(self.query)['error']['code'], 'target_changed')
                self.configure(url='http://127.0.0.1:2')
                self.assertEqual(exchange(self.submit)['error']['code'], 'target_changed')
                self.assertEqual(exchange(self.query)['error']['code'], 'target_changed')
                self.configure(url='http://example.invalid')
                self.assertEqual(exchange(self.submit)['error']['code'], 'not_local')
                self.assertEqual(exchange(self.query)['error']['code'], 'not_local')
                self.configure()
                self.assertEqual(exchange(self.query)['data']['result'], accepted['data']['result'])
            finally:
                child.stdin.close()
                child.wait(timeout=10)
                timer.cancel()

    def test_gateway_cannot_configure_completion_actions(self):
        accepted, = self.call(self.submit)
        payload = dict(self.submit, payload=dict(
            self.submit['payload'],
            after_complete={'notify': True, 'release_model': True},
        ))
        rejected, = self.call(payload, rc=1)
        self.assertEqual(rejected['error']['code'], 'bad_param')
        existing, = self.call(self.query)
        self.assertEqual(existing['data']['result'], accepted['data']['result'])
        self.assertNotIn('after_complete', existing['data']['result'])


if __name__ == '__main__':
    unittest.main()
