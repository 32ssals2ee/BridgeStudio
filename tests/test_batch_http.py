"""Exercise the real HTTP host and AI plugin bus against one isolated batch ledger."""
from contextlib import closing
from copy import deepcopy
from http.client import HTTPConnection, HTTPResponse
from http.server import HTTPServer
import json
from pathlib import Path
from select import select
import shutil
import sys
import threading
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'tests'), str(ROOT / 'web')]
import test_batch_ledger as ledger
import server
from agentbridge import plugins, sqlite_util
from agentbridge.services import batch, web

LOCAL = '127.0.0.1'
LAN = 'fd00::42'
BATCHES = '/api/batches'
DETAIL = BATCHES + '?operation_id=op1'
CONTROL = BATCHES + '/control'
FLOW = '/api/batch/flow'
EXIT = '/api/service/exit'
EXIT_REQUEST = {'confirm': 'exit-bridge-studio'}


class Handler(server.Handler):
    def handle(self):
        self.client_address = (self.server.peer, self.client_address[1])
        super().handle()


def capability(name, payload):
    return plugins.call_capability('batch.' + name, payload, plugin='batch')['result']


class BatchHTTPTests(unittest.TestCase):
    upstream = ledger.LedgerTests.upstream
    configure = ledger.LedgerTests.configure
    assertCode = ledger.LedgerTests.assertCode

    def setUp(self):
        ledger.LedgerTests.setUp(self)
        shutil.copytree(ROOT / 'plugins' / 'batch', self.root / 'plugins' / 'batch')
        loaded = plugins.discover(refresh=True)
        self.assertEqual([ctx.plugin_id for ctx in loaded], ['batch'], plugins.errors())
        self.host = HTTPServer((LOCAL, 0), Handler)
        self.host.peer = LOCAL
        thread = threading.Thread(target=self.host.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(self.host.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.host.shutdown)

    def http(self, path, body=None, *, role='admin', origin=True, status=200, error=None, message=None):
        session = server._new_session(role)
        self.addCleanup(server._revoke_session, session)
        headers = {'Cookie': 'ab_token=' + session, 'Connection': 'close'}
        if origin:
            headers['Origin'] = f'http://{LOCAL}:{self.host.server_port}'
        method = 'GET'
        if body is not None:
            method = 'POST'
            headers['Content-Type'] = 'application/json'
            body = json.dumps(body).encode()
        with closing(HTTPConnection(*self.host.server_address, timeout=5)) as connection:
            connection.request(method, path, body, headers)
            if method == 'POST' and path in (BATCHES, '/api/draft'):
                # Even a rejected handoff can initialize the ledger. Allow one SQLite
                # busy interval before the first byte, without resending a possible write.
                first_byte_timeout = connection.timeout + sqlite_util.BUSY_TIMEOUT_MS / 1000
                readable, _, _ = select([connection.sock], [], [], first_byte_timeout)
                if not readable:
                    raise TimeoutError(f'{method} {path}: no response within {first_byte_timeout:g}s')
            with connection.getresponse() as response:
                raw = response.read()
                self.assertEqual(response.status, status, (method, path, raw[:300]))
                if path.startswith('/api/batch') and status == 200:
                    self.assertIn('no-store', response.getheader('Cache-Control', ''))
                result = json.loads(raw)
        self.assertIs(result['ok'], error is None)
        if error:
            self.assertIsNone(result['data'])
            self.assertEqual(result['error']['code'], error)
            if message:
                self.assertEqual(result['error']['message'], message)
        else:
            self.assertIsNone(result['error'])
        return result['data']

    def test_exit_hands_off_only_after_permission_checks(self):
        callback = Mock(return_value=True)
        with patch.object(web, 'request_desktop_exit', callback, create=True), patch.object(self.host, 'shutdown') as stop:
            self.http(EXIT, EXIT_REQUEST, role='viewer', status=403, error='forbidden')
            self.http(EXIT, EXIT_REQUEST, origin=False, status=403, error='forbidden')
            self.http(EXIT, {}, status=403, error='forbidden')
            self.host.peer = LAN
            self.http(EXIT, EXIT_REQUEST, status=403, error='forbidden')
            self.host.peer = LOCAL
            callback.assert_not_called()
            self.http(EXIT, EXIT_REQUEST, status=409, error='desktop_confirmation_required',
                      message='请在主窗口确认退出')
            callback.assert_called_once_with()
            callback.side_effect = RuntimeError('private-canary')
            self.http(EXIT, EXIT_REQUEST, status=503, error='desktop_confirmation_failed')
            self.assertEqual(self.http(BATCHES), {'batches': []})
            stop.assert_not_called()

    def test_exit_stops_standalone_host(self):
        for callback in (None, lambda: False):
            stopped = threading.Event()
            with patch.object(web, 'request_desktop_exit', callback, create=True), \
                 patch.object(self.host, 'shutdown', stopped.set):
                self.assertEqual(self.http(EXIT, EXIT_REQUEST), {'stopping': True})
                self.assertTrue(stopped.wait(2))

    def test_control_never_treats_invalid_job_as_whole_batch(self):
        self.request['items'] *= 2
        accepted = self.http(BATCHES, self.request)
        command = dict(operation_id='op1', action='cancel')
        for job_id in (None, '', False, '  '):
            self.http(CONTROL, dict(command, job_id=job_id), status=400, error='bad_param')
        job_id = accepted['items'][0]['job_id']
        self.http(CONTROL, dict(command, action='pause', job_id=job_id), status=400, error='bad_param')
        result = self.http(CONTROL, dict(command, job_id=job_id))
        self.assertEqual(result['counts'], {'cancelled': 1, 'accepted': 1})
        self.assertFalse(result['cancel_requested'])

    def test_handoff_first_byte_timeout_is_reported_without_resending(self):
        wait_for_read = select
        receipts = []

        def lose_reply(readers, writers, errors, timeout):
            # Observe the real commit, then simulate a client that missed its reply.
            client, = readers
            self.assertEqual(timeout, client.gettimeout() + sqlite_util.BUSY_TIMEOUT_MS / 1000)
            self.assertTrue(wait_for_read(readers, writers, errors, timeout)[0])
            with HTTPResponse(client) as response:
                response.begin()
                self.assertEqual(response.status, 200)
                receipts.append(json.loads(response.read())['data'])
            return [], [], []

        with patch(__name__ + '.select', side_effect=lose_reply):
            with self.assertRaisesRegex(TimeoutError, 'POST /api/batches'):
                self.http(BATCHES, self.request)
            self.assertEqual(receipts, [self.http(DETAIL)])
        self.assertEqual(self.api.calls, [])

    def test_reopen_after_third_receipt_lost_and_finish_twenty_once(self):
        self.api.drop.add(3)
        self.request['items'] = [dict(workflow='moss', params={'seed': n}) for n in range(1, 21)]
        first = self.http(BATCHES, self.request)
        self.assertEqual(first['status'], 'accepted')
        self.assertEqual(first['counts'], {'accepted': 20})
        self.assertEqual(self.api.posts, [])
        self.assertEqual(self.http(BATCHES, self.request), first)
        self.http(BATCHES, dict(self.request, revision=4), status=409, error='operation_conflict')

        # Drive each background turn explicitly. The third POST reached the queue,
        # but its row is temporarily invisible when a new browser session opens.
        batch.dispatch('op1', limit=3)
        lost = self.api.pending.pop()
        self.assertEqual(lost[3]['bridge_job_id'], first['items'][2]['job_id'])
        reopened = self.http(DETAIL)
        self.assertEqual(reopened['batch_id'], first['batch_id'])
        self.assertEqual(reopened['counts'], {'submitted': 2, 'receipt_unknown': 1, 'accepted': 17})
        self.assertIsNone(reopened['items'][2]['prompt_id'])
        self.assertFalse(reopened['finished'])
        self.assertEqual(reopened['progress'], {'total': 20, 'done': 0})
        self.assertEqual(self.http(BATCHES)['batches'], [reopened])
        self.assertEqual(self.http(BATCHES, self.request), reopened)
        paused = self.http(CONTROL, {'operation_id': 'op1', 'action': 'pause'})
        self.assertTrue(paused['paused'])
        self.assertEqual(paused['progress'], reopened['progress'])
        batch.recover()
        self.assertEqual(self.http(DETAIL), paused)
        self.assertEqual(len(self.api.posts), 3)
        resumed = self.http(CONTROL, {'operation_id': 'op1', 'action': 'resume'})
        self.assertFalse(resumed['paused'])
        batch.recover()
        self.assertEqual(self.http(DETAIL)['counts'], {'submitted': 19, 'receipt_unknown': 1})
        self.api.history['p3'] = ledger.history(lost)
        batch.reconcile('op1')
        reconciled = self.http(DETAIL)
        self.assertEqual(reconciled['items'][2]['prompt_id'], 'p3')
        self.assertEqual(reconciled['progress'], {'total': 20, 'done': 1})
        self.api.history.update({row[1]: ledger.history(row) for row in self.api.pending})
        self.api.pending.clear()
        batch.reconcile('op1')
        final = self.http(DETAIL)
        self.assertTrue(final['finished'])
        self.assertEqual(final['progress'], {'total': 20, 'done': 20})
        self.assertEqual(self.http(BATCHES)['batches'], [final])
        self.assertEqual([row[2]['1']['inputs']['seed'] for row in self.api.posts], list(range(1, 21)))

    def test_ai_capabilities_share_http_ledger(self):
        accepted = capability('accept', self.request)
        self.assertEqual(accepted['status'], 'accepted')
        self.assertEqual(self.http(BATCHES, self.request), accepted)
        self.assertNotIn('request', accepted)
        self.assertNotIn('graph', accepted['items'][0])
        self.assertNotIn('params', accepted['items'][0])
        for query in ('?operation_id=', '?operation_id=op1&operation_id=op2', '?operation_id=op1&include_inputs=1'):
            self.http(BATCHES + query, status=400, error='bad_param')
        self.assertCode('bad_param', capability, 'get', {'operation_id': 'op1', 'include_inputs': True})
        paused = capability('control', {'operation_id': 'op1', 'action': 'pause'})
        self.assertTrue(paused['paused'])
        self.assertEqual(self.http(DETAIL), paused)
        self.assertEqual(capability('recent', {})['batches'], [paused])
        self.http(CONTROL, {'operation_id': 'op1', 'action': 'invalid'}, status=400, error='bad_param')
        cancelled = self.http(CONTROL, {'operation_id': 'op1', 'action': 'cancel'})
        self.assertEqual(cancelled['counts'], {'cancelled': 1})
        self.assertEqual(cancelled['progress'], {'total': 1, 'done': 1})
        self.assertEqual(capability('get', {'operation_id': 'op1'}), cancelled)
        self.assertEqual(capability('accept', self.request), cancelled)
        self.assertCode('operation_conflict', capability, 'accept', dict(self.request, revision=4))
        self.assertEqual(self.api.posts, [])

    def test_after_complete_control_over_http_uses_version_and_local_admin_gate(self):
        request = dict(self.request, after_complete={'notify': True, 'release_model': False})
        accepted = self.http(BATCHES, request)
        self.assertEqual(accepted['after_complete'], {
            'notify': True, 'release_model': False, 'version': 0, 'state': 'pending',
            'notify_state': 'pending', 'release_state': 'off', 'reason': None,
            'notified_at': None, 'released_at': None,
        })
        control = {
            'operation_id': 'op1', 'action': 'after_complete',
            'after_complete_version': 0, 'notify': False, 'release_model': True,
        }
        updated = self.http(CONTROL, control)
        self.assertEqual(updated['after_complete']['version'], 1)
        self.assertEqual(updated['after_complete']['notify_state'], 'off')
        self.assertEqual(updated['after_complete']['release_state'], 'pending')
        self.http(CONTROL, control, status=409, error='version_conflict')
        self.assertEqual(self.http(DETAIL)['after_complete'], updated['after_complete'])

        self.host.peer = LAN
        self.http(CONTROL, dict(control, after_complete_version=1),
                  status=403, error='forbidden')
        self.host.peer = LOCAL
        self.http(CONTROL, dict(control, after_complete_version=1),
                  origin=False, status=403, error='forbidden')
        self.assertEqual(self.http(DETAIL)['after_complete']['version'], 1)

    def test_raw_graph_rejected_without_creating_batch(self):
        graph = {'1': {'class_type': 'Draw', 'inputs': {'seed': 72, 'text': 'sample'}}}
        item_graph = deepcopy(self.request)
        item_graph['items'][0]['graph'] = graph
        for request in (item_graph, dict(self.request, graph=graph)):
            self.http(BATCHES, request, status=400, error='bad_param')
            self.assertCode('bad_param', capability, 'accept', request)
        self.http(DETAIL, status=404, error='batch_not_found')
        self.assertEqual(self.api.posts, [])

    def test_only_local_admin_can_use_http_and_ai_and_writes_require_origin(self):
        self.assertTrue(server.ip_allowed(LAN))
        pause = {'operation_id': 'op1', 'action': 'pause'}
        routes = [('accept', BATCHES, self.request), ('recent', BATCHES, None),
                  ('get', DETAIL, None), ('control', CONTROL, pause)]
        for role, peer in [('viewer', LOCAL), ('admin', LAN)]:
            self.host.peer = peer
            with plugins.request_context(role, peer):
                for name, path, payload in routes:
                    with self.subTest(role=role, route=name):
                        self.http(path, payload, role=role, status=403, error='forbidden')
                        params = {'operation_id': 'op1'} if name == 'get' else payload or {}
                        self.assertCode('forbidden', capability, name, params)
        self.host.peer = LOCAL
        self.http(BATCHES, self.request, origin=False, status=403, error='forbidden')
        self.assertEqual(self.http(BATCHES)['batches'], [])
        self.http(BATCHES, self.request)
        self.http(CONTROL, pause, origin=False, status=403, error='forbidden')
        self.assertFalse(self.http(DETAIL)['paused'])
        self.assertEqual(self.api.posts, [])

    def test_automation_flow_registers_real_plugin_route_and_static_entry(self):
        self.assertEqual(plugins.route_owner('POST', FLOW), 'batch')
        routes = [(method, path, handler) for method, path, handler in plugins.all_routes()
                  if path == FLOW]
        self.assertEqual(len(routes), 1)
        method, path, handler = routes[0]
        self.assertEqual((method, path), ('POST', FLOW))
        self.assertIs(handler.local_browser_only, True)
        self.assertIs(handler.recheck_admin, True)
        self.assertIs(handler.no_store, True)

        self.assertEqual(self.http(FLOW, {'action': 'list'}), {'flows': [], 'runs': []})
        self.http(FLOW, {'action': 'list'}, role='viewer', status=403, error='forbidden')
        self.http(FLOW, {'action': 'list'}, origin=False, status=403, error='forbidden')
        self.http(FLOW, {}, status=400, error='bad_param')
        self.host.peer = LAN
        try:
            self.http(FLOW, {'action': 'list'}, status=403, error='forbidden')
        finally:
            self.host.peer = LOCAL

        session = server._new_session('admin')
        self.addCleanup(server._revoke_session, session)
        with closing(HTTPConnection(*self.host.server_address, timeout=5)) as connection:
            connection.request('GET', '/static/automation.js', headers={
                'Cookie': server._cookie_header(session).split(';', 1)[0],
                'Connection': 'close',
            })
            with connection.getresponse() as response:
                body = response.read()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader('Content-Type'), 'text/javascript; charset=utf-8')
        self.assertIn(b'window.MimiAutomation', body)


if __name__ == '__main__':
    unittest.main()
