"""Web lifecycle, exclusive ownership and interrupted handoff on loopback."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, ExitStack
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tests'))
import test_batch_http as http
import test_batch_ledger as ledger
from agentbridge import plugins
from agentbridge.filelock import FileLock
from agentbridge.output import CliError
from agentbridge.services import batch, batch_ledger, batch_worker, run_api
import server


class WorkerTests(unittest.TestCase):
    upstream = ledger.LedgerTests.upstream
    configure = ledger.LedgerTests.configure
    plan = ledger.LedgerTests.plan
    assertCode = ledger.LedgerTests.assertCode
    http = http.BatchHTTPTests.http

    def setUp(self):
        ledger.LedgerTests.setUp(self)
        interval = patch.object(batch_worker, '_INTERVAL', 0.06)
        interval.start()
        self.addCleanup(interval.stop)
        self.addCleanup(batch_worker.stop)
        self.addCleanup(self.api.release.set)

    def wait_for(self, check):
        end = time.monotonic() + 6
        while not check():
            if time.monotonic() >= end:
                self.fail(f'Worker stalled: {batch.tray_summary()}')
            time.sleep(0.01)

    @contextmanager
    def web(self):
        with ExitStack() as stack:
            use = stack.enter_context
            self.host = use(server.BoundedThreadingHTTPServer((http.LOCAL, 0), server.Handler))
            use(patch.dict(os.environ, AGENT_BRIDGE_OPEN='', AGENT_BRIDGE_TRAY=''))
            use(patch.object(server, 'BoundedThreadingHTTPServer', return_value=self.host))
            use(patch.object(server, 'ensure_auth', return_value={'fixture': 'admin'}))
            use(patch.object(server, 'lan_ip', return_value=http.LOCAL))
            use(patch.object(server.update, 'start_check'))
            use(patch.object(server.queue_memory, 'start'))
            use(patch.object(server.config, 'ensure_migrated'))
            pool = use(ThreadPoolExecutor(max_workers=1))
            main = pool.submit(server.main, host=http.LOCAL, port=0)
            self.wait_for(lambda: main.done() or batch_worker._worker is not None)
            if main.done():
                self.fail(f'Host exited before serving: {main.result()}')
            try:
                yield
            finally:
                self.host.shutdown()
                self.assertEqual(main.result(timeout=5), 0)
                self.assertIsNone(batch_worker._worker)

    def test_real_web_reopens_twenty_with_lost_receipt(self):
        self.api.drop.add(3)
        self.request['items'] = [dict(workflow='moss', params={'seed': n}) for n in range(1, 21)]
        with self.web():
            self.assertEqual(self.api.calls, [])
            accepted = self.http(http.BATCHES, self.request)
            self.wait_for(lambda: batch.get('op1')['counts'] == {'submitted': 20})
            self.assertEqual(self.http(http.DETAIL)['items'][2]['prompt_id'], 'p3')
        self.assertEqual([row[2]['1']['inputs']['seed'] for row in self.api.posts], list(range(1, 21)))
        self.api.history = {row[1]: ledger.history(row) for row in self.api.pending}
        self.api.pending.clear()
        self.graph.unlink()
        with self.web():
            self.wait_for(lambda: batch.get('op1')['finished'])
            current = self.http(http.BATCHES, self.request)
            self.assertEqual(current['batch_id'], accepted['batch_id'])
            self.assertEqual(current['progress'], {'total': 20, 'done': 20})
            self.assertEqual(current['counts'], {'completed': 20})
        self.assertEqual(len(self.api.posts), 20)

    def test_second_process_waits_for_owner_and_recovers_after_exit(self):
        self.plan(2)
        batch.pause('op1')
        cmd = [sys.executable, '-B', '-X', 'utf8', 'tests/offline.py', 'tests/test_batch_worker.py', '--owner']
        with subprocess.Popen(cmd, cwd=ROOT, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)) as owner:
            try:
                self.wait_for(lambda: (self.root / 'owned').exists() or owner.poll() is not None)
                self.assertIsNone(owner.poll())
                with patch.object(batch_ledger, 'recover', wraps=batch_ledger.recover) as scan:
                    batch_worker.start()
                    batch_worker.start()
                    self.assertFalse(self.api.entered.wait(0.2))
                    scan.assert_not_called()
            finally:
                owner.kill()
                owner.wait(timeout=5)
        batch.resume('op1')
        self.wait_for(lambda: batch.get('op1')['counts'] == {'submitted': 2})
        self.assertEqual(len(self.api.posts), 2)

    def test_stop_during_preflight_keeps_item_accepted(self):
        self.plan(1)
        entered, release = threading.Event(), threading.Event()
        preflight = run_api._preflight

        def blocked(*args, **kwargs):
            preflight(*args, **kwargs)
            entered.set()
            release.wait(5)

        with patch.object(run_api, '_preflight', blocked):
            batch_worker.start()
            worker = batch_worker._worker
            try:
                self.assertTrue(entered.wait(4))
                batch_worker.stop(timeout=0)
            finally:
                release.set()
                worker.join(5)
        self.assertEqual(self.api.posts, [])
        self.assertEqual(batch.get('op1')['counts'], {'accepted': 1})
        batch_worker.start()
        self.wait_for(lambda: batch.get('op1')['status'] == 'submitted')
        self.assertEqual(len(self.api.posts), 1)

    def test_slow_post_restart_keeps_owner_until_receipt(self):
        self.plan(3)
        self.api.release.clear()
        batch_worker.start()
        self.assertTrue(self.api.entered.wait(4))
        batch_worker.stop(timeout=0)
        batch_worker.start()
        with self.assertRaises(TimeoutError):
            with FileLock(self.path.parent / 'worker.lock', timeout=0, required=True):
                self.fail('The original worker released ownership during POST')
        self.assertEqual(batch.tray_pause()['paused'], 1)
        self.api.release.set()
        self.wait_for(lambda: batch.get('op1')['counts'] == {'submitted': 1, 'accepted': 2})
        self.assertEqual(len(self.api.posts), 1)
        self.assertEqual(batch.tray_resume()['paused'], 0)
        self.wait_for(lambda: batch.get('op1')['counts'] == {'submitted': 3})
        self.assertEqual(len(self.api.posts), 3)

    def test_switch_and_offline_block_then_recover_original(self):
        other = self.upstream()
        self.plan(1)
        self.configure('other', other)
        batch_worker.start()
        self.wait_for(lambda: batch.get('op1').get('blocked') == 'target_changed')
        self.api.online = False
        self.configure()
        self.wait_for(lambda: batch.get('op1').get('blocked') == 'comfy_down')
        self.assertEqual(self.api.posts, [])
        self.api.online = True
        self.wait_for(lambda: batch.get('op1')['status'] == 'submitted' and 'blocked' not in batch.get('op1'))
        self.assertEqual(other.calls, [])
        self.assertEqual(len(self.api.posts), 1)

    def test_cancel_during_post_only_targets_confirmed_receipt(self):
        self.api.release.clear()
        self.plan(2)
        batch_worker.start()
        self.assertTrue(self.api.entered.wait(4))
        result = batch.control(dict(action='cancel', operation_id='op1'))
        self.assertEqual(result['counts'], {'submitting': 1, 'cancelled': 1})
        self.assertEqual(result['status'], 'cancel_requested')
        self.api.release.set()
        self.wait_for(lambda: batch.get('op1')['finished'])
        self.assertEqual(batch.get('op1')['counts'], {'cancelled': 2})
        self.assertEqual(self.api.calls.count('/api/jobs/p1/cancel'), 1)
        self.assertEqual(len(self.api.posts), 1)

    def test_tray_counts_and_gateway_scope(self):
        self.plan(2)
        self.api.drop.add(1)
        batch.dispatch('op1', limit=1)
        batch.accept(dict(self.request, operation_id='op2'))
        summary = dict(active=2, paused=0, remaining=4, receipt_unknown=1)
        with plugins.request_context(None):
            self.assertEqual(batch.tray_summary(), summary)
            self.assertEqual(batch.tray_pause(), dict(summary, paused=2))
            with batch.gateway_access('batch.get'):
                self.assertTrue(batch.get('op1')['paused'])
                self.assertCode('forbidden', batch.accept, self.request)
                self.assertCode('forbidden', batch.tray_resume)
                self.assertCode('forbidden', batch.recent)
                with self.assertRaises(CliError):
                    batch.get('op1', include_inputs=True)
            self.assertCode('forbidden', batch.get, 'op1')
            self.assertEqual(batch.tray_resume(), summary)
        for role, remote in [('viewer', http.LOCAL), ('admin', http.LAN), (None, http.LAN)]:
            with plugins.request_context(role, remote):
                for fn in (batch.tray_pause, batch.tray_resume, batch.tray_summary):
                    self.assertCode('forbidden', fn)
                with self.assertRaises(CliError), batch.gateway_access('batch.get'):
                    self.fail('Web roles cannot enter a gateway scope')
        batch.cancel('op2', defer=True)
        self.assertEqual(batch.tray_summary(), dict(summary, active=1, remaining=2))

    def test_isolates_failed_operation_and_redacts_logs(self):
        self.plan(1)
        batch.accept(dict(self.request, operation_id='op2'))
        process = batch_ledger._process

        def isolated(db, operation_id, **kwargs):
            if operation_id == 'op1':
                raise ValueError('private-canary')
            return process(db, operation_id, **kwargs)

        with patch.object(batch_ledger, '_process', isolated), self.assertLogs(batch_worker.__name__) as logs:
            batch_worker.start()
            self.wait_for(lambda: batch.get('op2')['status'] == 'submitted')
            batch_worker.stop()
        self.assertIn('recover: ValueError', logs.output[0])
        self.assertNotIn('private-canary', str(logs.output))
        self.assertEqual(batch.get('op1')['status'], 'accepted')


if __name__ == '__main__':
    if sys.argv[1:] == ['--owner']:
        scan = batch_ledger.recover

        def owned(**kwargs):
            result = scan(**kwargs)
            (ledger.config.ROOT / 'owned').touch()
            return result

        with patch.object(batch_ledger, 'recover', owned):
            batch_worker.start()
            batch_worker._worker.join(15)
        raise SystemExit(1)
    unittest.main()
