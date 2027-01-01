"""Offline batch handoff and restart against a synthetic loopback ComfyUI."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'py'))
from agentbridge import config, plugins, registry, sqlite_util
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from agentbridge.services import batch, run_api

CASES = {case['name']: case for case in json.loads((ROOT / 'docs/contracts-v1.json').read_text('utf-8'))['cases']}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, data, status=200):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        api = self.server
        path = urlsplit(self.path).path
        api.calls.append(path)
        if path == '/queue' and getattr(api, 'offline', False):
            self.close_connection = True
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            return
        if path == '/system_stats':
            self.reply({}, 200 if api.online else 503)
        elif path == '/object_info/Draw':
            self.reply({'Draw': {'input': {'required': {'seed': ['INT', {'max': 999}], 'text': ['STRING']}}}})
        elif path == '/queue':
            queue_payload = getattr(api, 'queue_payload', None)
            self.reply(queue_payload if queue_payload is not None
                       else {'queue_running': api.running, 'queue_pending': api.pending})
        elif path == '/history':
            self.reply(api.history)
        elif path.startswith('/history/'):
            pid = path.split('/')[-1]
            self.reply({pid: api.history[pid]} if pid in api.history else {})
        elif path == '/api/jobs':
            self.reply({'jobs': []}, 200 if api.directed else 404)
        else:
            self.reply({}, 404)

    def do_POST(self):
        api = self.server
        raw = self.rfile.read(int(self.headers['Content-Length']))
        api.calls.append(self.path)
        if self.path == '/upload/image':
            api.uploads.append(raw)
            self.reply(api.upload_receipt)
            return
        body = json.loads(raw)
        if self.path == '/free':
            frees = getattr(api, 'frees', None)
            if frees is not None:
                frees.append(body)
            entered = getattr(api, 'free_entered', None)
            if entered is not None:
                entered.set()
            gate = getattr(api, 'free_gate', None)
            if gate is not None:
                gate.wait(5)
            self.reply({}, getattr(api, 'free_status', 200))
        elif self.path == '/queue':
            api.pending[:] = [row for row in api.pending if row[1] not in body['delete']]
            self.reply({})
        elif self.path.startswith('/api/jobs/') and self.path.endswith('/cancel'):
            self.reply({'cancelled': api.confirm_cancel})
        elif self.path == '/prompt':
            index = len(api.posts) + 1
            pid = 'p' + str(index)
            row = [index, pid, body['prompt'], body.get('extra_data', {})]
            api.posts.append(row)
            api.pending.append(row)
            api.entered.set()
            api.release.wait(5)
            if index in api.drop:
                self.connection.shutdown(socket.SHUT_RDWR)
            else:
                self.reply(api.replies.get(index, {'prompt_id': pid}), api.codes.get(index, 200))
        else:
            self.reply({}, 404)


def admin():
    return plugins.request_context('admin', '127.0.0.1')


def call_as_admin(fn, *args):
    with admin():
        return fn(*args)


def history(row, status='success'):
    return {'prompt': row, 'status': {'status_str': status},
            'outputs': {'1': {'images': [{'filename': row[1] + '.png', 'type': 'output'}]}}}


class LedgerTests(unittest.TestCase):
    def upstream(self):
        api = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        api.url = 'http://127.0.0.1:' + str(api.server_port)
        api.online, api.directed, api.confirm_cancel = True, True, True
        api.calls, api.posts, api.pending, api.running = [], [], [], []
        api.history, api.replies, api.codes, api.drop = {}, {}, {}, set()
        api.uploads, api.upload_receipt = [], {}
        api.entered, api.release = threading.Event(), threading.Event()
        api.release.set()
        api.frees, api.offline = [], False
        api.free_gate, api.free_entered = None, None
        api.free_status, api.queue_payload = 200, None
        thread = threading.Thread(target=api.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(api.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(api.shutdown)
        self.addCleanup(api.release.set)
        return api

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        use = stack.enter_context
        self.root = Path(use(tempfile.TemporaryDirectory(dir=ROOT / 'tests')))
        use(patch.dict(os.environ, AGENT_BRIDGE_ROOT=str(self.root), AGENT_BRIDGE_HOME=str(self.root)))
        use(patch.object(config, 'ROOT', self.root))
        use(patch.object(config, '_data_root', self.root))
        use(patch.object(config, '_active_path', None))
        use(patch.object(config, '_cache', None))
        use(patch.object(registry, '_cache', None))
        use(patch.object(plugins, '_loaded', []))
        use(admin())
        self.api = self.upstream()
        self.configure()
        folder = self.root / 'workflows'
        folder.mkdir()
        fields = [{'key': 'seed', 'type': 'seed', 'node': '1', 'input': 'seed'},
                  {'key': 'caption', 'type': 'text', 'node': '1', 'input': 'text'}]
        spec = dict(id='moss', api_file='moss.api.json', fields=fields, defaults={'caption': 'sample'},
                    prompt_slot='caption')
        (folder / 'moss.json').write_text(json.dumps(spec))
        self.graph = folder / 'moss.api.json'
        self.graph.write_text(json.dumps({'1': {'class_type': 'Draw', 'inputs': {'seed': 1, 'text': ''}}}))
        self.request = deepcopy(CASES['accept']['request'])
        self.path = self.root / '.state' / 'batches' / 'ledger.sqlite3'

    def configure(self, active='local', other=None, url=None):
        instances = [{'id': 'local', 'comfy_url': url or self.api.url}]
        if other:
            instances.append({'id': 'other', 'comfy_url': other.url})
        path = self.root / 'config.json'
        path.write_text(json.dumps(dict(active_instance=active, instances=instances, queue_memory_enabled=False)))
        config.load(path)

    def plan(self, size):
        self.request['items'] = [dict(workflow='moss', params={'seed': n}) for n in range(1, size + 1)]
        return batch.accept(self.request)

    def assertCode(self, code, fn, *args):
        with self.assertRaises(CliError) as error:
            fn(*args)
        self.assertEqual(error.exception.code, code)
        return error.exception

    def test_contract_retry_conflict_and_frozen_inputs(self):
        with patch.object(plugins, 'run_hooks', wraps=plugins.run_hooks) as hooks:
            first = batch.accept(self.request)
            self.assertEqual(first['status'], CASES['accept']['response']['data']['status'])
            self.assertEqual(self.api.calls, [])
            self.graph.unlink()
            self.request['items'][0]['draw']['items'][0]['text'] = 'edited'
            self.assertCode('operation_conflict', batch.accept, self.request)
            retry = dict(reversed(list(CASES['retry']['request'].items())))
            self.assertEqual(first, batch.accept(retry))
            error = self.assertCode('operation_conflict', batch.accept, CASES['conflict']['request'])
            self.assertEqual(run_api.http_status(error.code), 409)
            self.assertEqual(dict(code=error.code, message=error.message, hint=error.hint),
                             CASES['conflict']['response']['error'])
            details = batch.get('op1', include_inputs=True)
            self.assertEqual(details['request'], retry)
            self.assertEqual(details['items'][0]['params'], {'caption': 'sample', 'seed': 101})
            self.assertNotIn('request', first)
            self.assertNotIn('graph', first['items'][0])
            sent = batch.dispatch('op1')
            self.assertEqual(sent, batch.accept(retry))
            self.assertEqual(self.api.posts[0][2]['1']['inputs'], {'seed': 101, 'text': 'sample'})
            self.assertEqual(hooks.call_count, 1)

    def test_simultaneous_accept_conflicts_and_dispatch(self):
        def register(request):
            try:
                return call_as_admin(batch.accept, request)['batch_id']
            except CliError as error:
                return error.code

        conflict = dict(self.request, revision=4)
        with ThreadPoolExecutor(max_workers=8) as pool, patch.object(plugins, 'run_hooks', wraps=plugins.run_hooks) as hooks:
            ids = list(pool.map(register, [self.request, conflict] * 4))
            self.assertEqual(len(set(ids)), 2)
            self.assertEqual(ids.count('operation_conflict'), 4)
            self.assertEqual(hooks.call_count, 1)
            list(pool.map(lambda _: call_as_admin(batch.dispatch, 'op1'), range(8)))
        self.assertEqual(len(self.api.posts), 1)
        self.assertEqual(batch.get('op1')['items'][0]['prompt_id'], 'p1')

    def test_twenty_third_lost_switch_pause_and_recovery(self):
        self.api.drop.add(3)
        initial = self.plan(20)
        first = batch.dispatch('op1', limit=3)
        self.assertEqual(first['counts'], {'submitted': 2, 'receipt_unknown': 1, 'accepted': 17})
        self.assertFalse(first['finished'])
        lost = self.api.pending.pop()
        self.assertEqual(lost[3]['bridge_job_id'], initial['items'][2]['job_id'])
        other = self.upstream()
        other.pending.append(lost)
        self.configure('other', other)
        self.assertEqual(batch.accept(self.request), first)
        self.assertEqual(batch.recover()[0]['blocked'], 'target_changed')
        self.assertEqual(other.calls, [])
        self.assertEqual(len(self.api.posts), 3)
        self.assertEqual(batch.get('op1')['status'], 'receipt_unknown')
        self.api.pending.append(lost)
        self.assertEqual(batch.reconcile('op1')['items'][2]['prompt_id'], 'p3')
        self.assertEqual(batch.pause('op1')['status'], 'paused')
        self.configure()
        self.graph.unlink()
        self.assertTrue(batch.recover()[0]['paused'])
        self.assertEqual(len(self.api.posts), 3)
        batch.resume('op1')
        self.assertEqual(batch.recover()[0]['counts'], {'submitted': 20})
        self.assertEqual([row[2]['1']['inputs']['seed'] for row in self.api.posts], list(range(1, 21)))
        self.api.running.append(self.api.pending.pop(2))
        self.assertEqual(batch.reconcile('op1')['items'][2]['status'], 'running')
        self.api.history = {row[1]: history(row) for row in self.api.posts}
        self.api.pending.clear()
        self.api.running.clear()
        final, = batch.recover()
        self.assertTrue(final['finished'])
        self.assertEqual(final['counts'], {'completed': 20})
        self.assertEqual([item['outputs'][0]['filename'] for item in final['items']],
                         [f'p{i}.png' for i in range(1, 21)])
        self.assertEqual(batch.recover(), [])
        self.assertEqual(len(self.api.posts), 20)

    def test_crash_between_post_and_receipt_commit(self):
        self.plan(2)
        child = subprocess.run([sys.executable, '-B', '-X', 'utf8', 'tests/offline.py',
                                'tests/test_batch_ledger.py', '--crash'], cwd=ROOT, timeout=15,
                               creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        self.assertEqual(child.returncode, 23)
        self.assertEqual(batch.get('op1')['items'][0]['status'], 'submitting')
        lost = self.api.pending.pop()
        recovered, = batch.recover()
        self.assertEqual(recovered['counts'], {'receipt_unknown': 1, 'submitted': 1})
        for _ in range(2):
            self.assertEqual(batch.recover()[0]['items'][0]['status'], 'receipt_unknown')
        self.api.history['p1'] = history(lost)
        self.assertEqual(batch.recover()[0]['items'][0]['status'], 'completed')
        self.assertEqual(len(self.api.posts), 2)

    def test_inflight_pause_and_recover_do_not_steal_the_claim(self):
        self.plan(3)
        self.api.release.clear()
        with ThreadPoolExecutor(max_workers=1) as pool:
            worker = pool.submit(call_as_admin, batch.dispatch, 'op1')
            try:
                self.assertTrue(self.api.entered.wait(4))
                self.assertEqual(batch.pause('op1')['counts'], {'submitting': 1, 'accepted': 2})
                self.assertTrue(batch.recover()[0]['busy'])
                self.assertEqual(batch.get('op1')['items'][0]['status'], 'submitting')
            finally:
                self.api.release.set()
            self.assertEqual(worker.result()['counts'], {'submitted': 1, 'accepted': 2})
        self.assertEqual(len(self.api.posts), 1)
        batch.resume('op1')
        self.assertEqual(batch.dispatch('op1')['counts'], {'submitted': 3})

    def test_only_unambiguous_original_evidence_recovers_lost_receipt(self):
        self.api.drop.add(1)
        self.plan(1)
        unknown = batch.dispatch('op1')
        self.assertEqual(unknown['status'], CASES['lost_receipt']['response']['data']['status'])
        row = self.api.pending.pop()
        unrelated = deepcopy(row)
        unrelated[3] = {}
        altered = deepcopy(row)
        altered[2]['1']['inputs']['seed'] += 1
        duplicate = deepcopy(row)
        duplicate[1] = 'another'
        for rows in ([], [unrelated], [altered], [row, duplicate], [row, row]):
            self.api.pending[:] = rows
            self.assertEqual(batch.recover()[0]['status'], 'receipt_unknown')
        self.api.pending.clear()
        self.api.history['wrong'] = history(row)
        self.assertEqual(batch.reconcile('op1')['status'], 'receipt_unknown')
        self.api.history.clear()
        self.api.pending.append(row)
        restored = batch.reconcile('op1')
        self.assertEqual(restored['status'], CASES['reconnect']['response']['data']['status'])
        self.assertEqual(restored['items'][0]['prompt_id'], 'p1')
        self.assertEqual(len(self.api.posts), 1)

    def test_preflight_offline_rejected_and_unreliable_receipts(self):
        self.request['items'] = [dict(workflow='moss', params={'seed': n}) for n in (1000, 1, 2, 3, 4)]
        self.api.replies = {1: {'prompt_id': 'x/y'}, 2: {'prompt_id': 'p2', 'error': {'message': 'private'}},
                            3: {'prompt_id': 'p3', 'node_errors': {'1': 'private'}}, 4: {'prompt_id': 4}}
        batch.accept(self.request)
        self.api.online = False
        self.assertEqual(batch.dispatch('op1')['blocked'], 'comfy_down')
        self.assertEqual(batch.get('op1')['counts'], {'accepted': 5})
        self.api.online = True
        result = batch.dispatch('op1')
        self.assertEqual(result['counts'], {'failed': 1, 'receipt_unknown': 4})
        self.assertNotIn('private', str(result))
        self.assertEqual(len(self.api.posts), 4)
        self.api.pending.clear()
        self.assertEqual(batch.recover()[0]['counts'], result['counts'])
        self.assertEqual(len(self.api.posts), 4)

    def test_ambiguous_duplicate_id_cannot_cancel_a_different_job(self):
        plan = self.plan(2)
        self.api.replies[2] = {'prompt_id': 'p1'}
        self.assertEqual(batch.dispatch('op1')['counts'], {'submitted': 1, 'receipt_unknown': 1})
        second = self.api.pending.pop()
        second[1] = 'p1'
        self.api.pending[:] = [second]
        state = batch.cancel('op1', job_id=plan['items'][1]['job_id'])
        self.assertEqual(state['items'][1]['status'], 'receipt_unknown')
        self.assertNotIn('/api/jobs/p1/cancel', self.api.calls)

    def test_unavailable_history_does_not_replay_or_block_other_items(self):
        self.plan(3)
        self.api.drop.add(1)
        batch.dispatch('op1', limit=1)
        self.api.pending.clear()
        self.api.history = ['invalid']
        result, = batch.recover()
        self.assertEqual(result['blocked'], 'bad_history')
        self.assertEqual(result['counts'], {'receipt_unknown': 1, 'submitted': 2})
        self.assertEqual(len(self.api.posts), 3)

    def test_claim_write_fails_before_network_post(self):
        self.plan(1)
        db = sqlite_util.connect(self.path)
        try:
            db.execute("""CREATE TRIGGER reject_claim BEFORE UPDATE ON jobs WHEN NEW.status='submitting'
                          BEGIN SELECT RAISE(ABORT, 'fixture'); END""")
            self.assertCode('ledger_error', batch.dispatch, 'op1')
            self.assertEqual(self.api.posts, [])
            self.assertEqual(batch.get('op1')['status'], 'accepted')
            db.execute('DROP TRIGGER reject_claim')
        finally:
            db.close()
        self.assertEqual(batch.recover()[0]['status'], 'submitted')
        self.assertEqual(len(self.api.posts), 1)

    def test_history_needs_explicit_consistent_final_state(self):
        self.plan(4)
        batch.dispatch('op1')
        first, second, third, fourth = self.api.pending
        self.api.pending.clear()
        self.api.history = {'p1': history(first, 'error'), 'p2': history(second, 'cancelled'),
                            'p3': history(third), 'p4': history(first)}
        self.api.history['p3']['status']['completed'] = False
        self.assertEqual(batch.reconcile('op1')['counts'], {'failed': 1, 'cancelled': 1, 'submitted': 2})
        self.api.history['p3'] = history(third)
        self.api.history['p4'] = history(fourth, 'error')
        self.api.history['p4']['status']['messages'] = [['execution_interrupted', {}]]
        self.assertEqual(batch.reconcile('op1')['counts'], {'failed': 1, 'cancelled': 2, 'completed': 1})

    def test_rejection_requires_http_and_unambiguous_error(self):
        self.plan(4)
        self.api.codes = {1: 400, 2: 422, 3: 503}
        self.api.replies = {1: {'error': {'type': 'invalid_prompt'}},
                            2: {'error': 'uncertain', 'prompt_id': 'p2'}, 3: {'error': 'unavailable'}}
        result = batch.dispatch('op1')
        self.assertEqual([item['status'] for item in result['items']],
                         ['failed', 'receipt_unknown', 'receipt_unknown', 'submitted'])
        self.assertEqual(result['items'][0]['code'], 'prompt_rejected')
        self.assertEqual(len(self.api.posts), 4)

    def test_uploaded_input_is_frozen_once_without_overwrite(self):
        spec = registry.get('moss')
        spec['fields'].append({'key': 'photo', 'node': '1', 'input': 'image', 'type': 'image'})
        sample = self.root / 'sample.png'
        sample.write_bytes(b'fixture')
        self.request['items'][0]['params']['photo'] = str(sample)
        self.assertCode('upload_failed', batch.accept, self.request)
        self.assertCode('batch_not_found', batch.get, 'op1')
        self.api.upload_receipt = {'name': 'sample-2.png', 'type': 'input', 'subfolder': 'refs'}
        first = batch.accept(self.request)
        sample.unlink()
        self.assertEqual(first, batch.accept(self.request))
        self.assertEqual(len(self.api.uploads), 2)
        self.assertIn(b'name="overwrite"\r\n\r\nfalse', self.api.uploads[1])
        batch.recover()
        self.assertEqual(self.api.posts[0][2]['1']['inputs']['image'], 'refs/sample-2.png')

    def test_cancel_inflight_then_refused_and_completed(self):
        self.plan(2)
        self.api.release.clear()
        self.api.confirm_cancel = False
        with ThreadPoolExecutor(max_workers=1) as pool:
            worker = pool.submit(call_as_admin, batch.dispatch, 'op1')
            try:
                self.assertTrue(self.api.entered.wait(4))
                self.assertEqual(batch.cancel('op1')['status'], 'cancel_requested')
            finally:
                self.api.release.set()
            self.assertEqual(worker.result()['counts'], {'submitted': 1, 'cancelled': 1})
        self.assertTrue(batch.reconcile('op1')['items'][0]['cancel_requested'])
        self.assertEqual(batch.cancel('op1')['status'], 'cancel_requested')
        self.assertEqual(self.api.calls.count('/api/jobs/p1/cancel'), 1)
        self.api.history['p1'] = history(self.api.pending.pop())
        self.assertEqual(batch.recover()[0]['counts'], {'completed': 1, 'cancelled': 1})
        self.assertEqual(len(self.api.posts), 1)

    def test_cancel_unknown_waits_for_id_and_never_interrupts_other_jobs(self):
        self.api.drop.add(1)
        plan = self.plan(2)
        batch.dispatch('op1')
        row = self.api.pending.pop(0)
        state = batch.cancel('op1', job_id=plan['items'][0]['job_id'])
        self.assertEqual(state['status'], 'receipt_unknown')
        self.assertTrue(state['items'][0]['cancel_requested'])
        self.assertFalse(state['items'][1]['cancel_requested'])
        self.api.running.append(row)
        self.assertEqual(batch.recover()[0]['counts'], {'cancelled': 1, 'submitted': 1})
        self.assertIn('/api/jobs/p1/cancel', self.api.calls)
        self.assertNotIn('/api/jobs/p2/cancel', self.api.calls)
        self.assertNotIn('/interrupt', self.api.calls)

    def test_legacy_pending_only_cancel(self):
        self.api.directed = False
        self.plan(2)
        batch.dispatch('op1')
        self.api.running.append(self.api.pending.pop())
        outcome = batch.cancel('op1')
        self.assertEqual(outcome['counts'], {'running': 1, 'cancelled': 1})
        self.assertTrue(outcome['cancel_requested'])
        self.assertNotIn('/interrupt', self.api.calls)
        self.assertEqual(self.api.pending, [])

    def test_permissions_instance_rebinding_and_remote_off(self):
        for role, addr in (('viewer', '127.0.0.1'), ('admin', '192.0.2.1'), (None, None), ('admin', None)):
            with plugins.request_context(role, addr):
                self.assertCode('forbidden', batch.accept, self.request)
                self.assertCode('forbidden', batch.get, 'op1')
                self.assertCode('forbidden', batch.recover)
        self.assertFalse(self.path.exists())
        self.assertCode('target_changed', batch.accept, dict(self.request, target='unregistered'))
        self.configure(url='https://example.invalid')
        self.assertCode('remote_not_allowed', batch.accept, self.request)
        self.configure()
        self.plan(2)
        batch.dispatch('op1', limit=1)
        other = self.upstream()
        self.configure(url=other.url)
        self.assertEqual(batch.recover()[0]['blocked'], 'target_changed')
        self.assertEqual(other.calls, [])
        self.assertEqual(batch.get('op1')['counts'], {'submitted': 1, 'accepted': 1})

    def test_bad_tail_or_disk_failure_leaves_no_partial_batch(self):
        for request in (dict(self.request, items=[]), dict(self.request, revision=True),
                        dict(self.request, items=self.request['items'] * 51), dict(self.request, revision=float('nan')),
                        dict(self.request, items=self.request['items'] + [dict(workflow='moss', params={'seed': -2})])):
            self.assertCode('bad_param', batch.accept, request)
        self.assertCode('batch_not_found', batch.get, 'op1')
        db = sqlite_util.connect(self.path)
        try:
            db.execute("""CREATE TRIGGER reject_tail BEFORE INSERT ON jobs WHEN NEW.position=1
                          BEGIN SELECT RAISE(ABORT, 'fixture'); END""")
            self.assertCode('ledger_error', self.plan, 2)
            for table in ('batches', 'jobs', 'snapshots'):
                self.assertEqual(db.execute('SELECT count(*) FROM ' + table).fetchone()[0], 0)
            db.execute('DROP TRIGGER reject_tail')
        finally:
            db.close()
        self.assertEqual(batch.accept(self.request)['counts'], {'accepted': 2})
        self.assertEqual(self.api.calls, [])

    def test_legacy_json_and_single_submission(self):
        old = batch.build_jobs('moss', 'sample', 1, {'seed': 3}, picks=[dict(scene={}, caption='demo', hash='h')])
        batch.submit(old)
        self.assertEqual(batch.load_batch(old['id'])['jobs'][0]['prompt_id'], 'p1')
        self.plan(1)
        self.assertEqual([record['id'] for record in batch.list_batches()], [old['id']])
        result = run_api.submit('moss', {'seed': 9}, require_receipt=True)
        self.assertEqual(result['params'], {'seed': 9})
        self.assertEqual(result['prompt_id'], 'p2')
        self.assertNotIn('bridge_job_id', self.api.posts[1][3])


if __name__ == '__main__':
    if sys.argv[1:] == ['--crash']:
        post = ComfyClient.post

        def crash_after_send(client, path, payload):
            post(client, path, payload)
            os._exit(23)

        with admin(), patch.object(ComfyClient, 'post', crash_after_send):
            batch.dispatch('op1')
        raise SystemExit(1)
    unittest.main()
