"""Independent acceptance coverage for batch after-complete actions."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from copy import deepcopy
import json
import math
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tests'))
import test_batch_ledger as ledger
from agentbridge import plugins, sqlite_util
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from agentbridge.services import batch, batch_completion, run_api, status


DEFAULT_COMPLETION = {
    'notify': False,
    'release_model': False,
    'version': 0,
    'state': 'off',
    'notify_state': 'off',
    'release_state': 'off',
    'reason': None,
    'notified_at': None,
    'released_at': None,
}
OMIT = object()


class CompletionAcceptanceTests(unittest.TestCase):
    setUp = ledger.LedgerTests.setUp
    upstream = ledger.LedgerTests.upstream
    configure = ledger.LedgerTests.configure
    assertCode = ledger.LedgerTests.assertCode

    def request_for(self, operation_id='op1', count=1, after_complete=OMIT, target='local'):
        request = deepcopy(self.request)
        request['operation_id'] = operation_id
        request['target'] = target
        request['items'] = [
            {'workflow': 'moss', 'params': {'seed': 100 + position}}
            for position in range(count)
        ]
        if after_complete is not OMIT:
            request['after_complete'] = after_complete
        else:
            request.pop('after_complete', None)
        return request

    def accept(self, operation_id='op1', count=1, after_complete=OMIT, target='local', *, prepared=None):
        request = self.request_for(operation_id, count, after_complete, target)
        if prepared is None:
            return batch.accept(request)
        return batch.accept_prepared(request, prepared)

    def completion(self, operation_id='op1'):
        return batch.get(operation_id)['after_complete']

    def set_statuses(self, operation_id, *statuses):
        with closing(sqlite_util.connect(self.path)) as db:
            rows = db.execute(
                'SELECT job_id FROM jobs WHERE operation_id=? ORDER BY position',
                (operation_id,),
            ).fetchall()
            self.assertEqual(len(rows), len(statuses))
            with sqlite_util.immediate_tx(db):
                for row, state in zip(rows, statuses, strict=True):
                    db.execute('UPDATE jobs SET status=? WHERE job_id=?', (state, row[0]))

    def completion_rows(self, operation_id=None):
        with closing(sqlite_util.connect(self.path)) as db:
            if operation_id is None:
                return db.execute('SELECT * FROM batch_completion').fetchall()
            return db.execute(
                'SELECT * FROM batch_completion WHERE operation_id=?',
                (operation_id,),
            ).fetchall()

    def write_instances(self, active, instances):
        path = self.root / 'config.json'
        path.write_text(
            json.dumps({'active_instance': active, 'instances': instances,
                        'queue_memory_enabled': False}),
            encoding='utf-8',
        )
        ledger.config.load(path)

    def test_missing_and_explicit_false_requests_have_no_side_effects(self):
        ops = [
            (self.request_for('legacy', 1), 'legacy'),
            (self.request_for('explicit-off', 1,
                              {'notify': False, 'release_model': False}), 'explicit-off'),
            (self.request_for('empty-object', 1, {}), 'empty-object'),
        ]
        for request, operation_id in ops:
            accepted = batch.accept(request)
            self.assertEqual(accepted['after_complete'], DEFAULT_COMPLETION)
            batch.dispatch(operation_id)
            row = self.api.pending.pop()
            self.api.history[row[1]] = ledger.history(row)
            batch.recover()
            self.assertEqual(self.completion(operation_id), DEFAULT_COMPLETION)
        self.assertEqual(self.completion_rows(), [])
        self.assertEqual(self.api.frees, [])
        self.assertEqual(self.api.calls.count('/free'), 0)

    def test_old_ledger_without_completion_table_upgrades_when_opened(self):
        accepted = self.accept('old-ledger')
        self.assertEqual(accepted['after_complete'], DEFAULT_COMPLETION)
        with closing(sqlite_util.connect(self.path)) as db:
            db.execute('DROP TABLE batch_completion')
            self.assertIsNone(db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='batch_completion'"
            ).fetchone())
        sqlite_util.forget_schema(self.path)
        reopened = batch.get('old-ledger')
        self.assertEqual(reopened['after_complete'], DEFAULT_COMPLETION)
        with closing(sqlite_util.connect(self.path)) as db:
            names = {
                row[0] for row in db.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'",
                )
            }
            self.assertTrue({'batch_schedule', 'batch_completion', 'preview_items',
                             'preview_images', 'preview_metadata'}.issubset(names))
            row = db.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='batch_completion'"
            ).fetchone()
            self.assertIsNotNone(row)
            self.assertEqual(db.execute('PRAGMA user_version').fetchone()[0], 3)
        self.assertEqual(self.api.frees, [])

    def test_request_validation_and_immutable_idempotency_hash(self):
        bad_values = [
            None, [], 'yes', 1,
            {'notify': True, 'unknown': False},
            {'notify': 1}, {'release_model': 'true'}, {'notify': None},
            {'notify': True, 'release_model': 0},
        ]
        for value in bad_values:
            with self.subTest(value=value):
                self.assertCode(
                    'bad_param',
                    batch.accept,
                    self.request_for('bad-input', 1, value),
                )
        self.assertCode('batch_not_found', batch.get, 'bad-input')
        self.assertEqual(self.completion_rows(), [])

        partial = self.accept('op1', 1, {'notify': True})
        self.assertEqual(partial['after_complete']['notify'], True)
        self.assertEqual(partial['after_complete']['release_model'], False)
        self.assertEqual(partial['after_complete']['version'], 0)
        self.assertCode(
            'operation_conflict',
            batch.accept,
            self.request_for('op1', 1, {'notify': False, 'release_model': True}),
        )
        self.assertEqual(self.completion('op1')['notify'], True)
        self.assertEqual(self.completion('op1')['version'], 0)

    def test_control_shape_versioning_and_concurrent_compare_and_swap(self):
        self.accept('op1')
        base = {
            'operation_id': 'op1', 'action': 'after_complete',
            'after_complete_version': 0, 'notify': True, 'release_model': False,
        }
        bad = [
            {k: v for k, v in base.items() if k != 'notify'},
            dict(base, extra=True),
            dict(base, after_complete_version=True),
            dict(base, after_complete_version=-1),
            dict(base, notify=1),
            dict(base, release_model='false'),
            dict(base, action='other'),
        ]
        for payload in bad:
            with self.subTest(payload=payload):
                self.assertCode('bad_param', batch.control, payload)
        self.assertCode('version_conflict', batch.control, dict(base, after_complete_version=1))

        first = batch.control(base)
        self.assertEqual(first['after_complete']['version'], 1)
        self.assertEqual(first['after_complete']['notify_state'], 'pending')
        self.assertEqual(first['after_complete']['release_state'], 'off')
        stale = dict(base, notify=False, release_model=True)
        self.assertCode('version_conflict', batch.control, stale)
        self.assertEqual(self.completion('op1')['notify'], True)

        current = dict(base, after_complete_version=1, notify=False, release_model=True)
        second = batch.control(current)
        self.assertEqual(second['after_complete']['version'], 2)
        self.assertEqual(second['after_complete']['notify_state'], 'off')
        self.assertEqual(second['after_complete']['release_state'], 'pending')

        def update(value):
            payload = dict(base, after_complete_version=2, notify=value, release_model=value)
            try:
                return ('ok', batch.control(payload)['after_complete'])
            except CliError as exc:
                return ('error', exc.code)

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(ledger.call_as_admin, [update] * 2, [True, False]))
        self.assertEqual(sorted(kind for kind, _ in outcomes), ['error', 'ok'])
        winner = next(value for kind, value in outcomes if kind == 'ok')
        self.assertEqual(winner['version'], 3)
        self.assertEqual(self.completion('op1'), winner)

    def test_control_rejects_finished_and_cancelling_batches(self):
        self.accept('finished')
        self.set_statuses('finished', 'completed')
        self.assertCode(
            'version_conflict', batch.control,
            {'operation_id': 'finished', 'action': 'after_complete',
             'after_complete_version': 0, 'notify': True, 'release_model': True},
        )

        self.accept('cancelled', 2)
        batch.cancel('cancelled', defer=True)
        self.assertCode(
            'version_conflict', batch.control,
            {'operation_id': 'cancelled', 'action': 'after_complete',
             'after_complete_version': 0, 'notify': True, 'release_model': True},
        )

        self.accept('cancelling', 2)
        self.api.release.clear()
        with ThreadPoolExecutor(max_workers=1) as pool:
            def dispatch_once():
                with ledger.admin():
                    return batch.dispatch('cancelling', limit=1)

            work = pool.submit(dispatch_once)
            try:
                self.assertTrue(self.api.entered.wait(4))
                in_flight = batch.cancel('cancelling', defer=True)
                self.assertEqual(in_flight['counts'], {'submitting': 1, 'cancelled': 1})
                self.assertCode(
                    'version_conflict', batch.control,
                    {'operation_id': 'cancelling', 'action': 'after_complete',
                     'after_complete_version': 0, 'notify': True, 'release_model': True},
                )
            finally:
                self.api.release.set()
            self.assertEqual(work.result()['status'], 'cancel_requested')

    def test_full_success_notifies_and_releases_exactly_once(self):
        accepted = self.accept(
            'op1', 1, {'notify': True, 'release_model': True},
        )
        self.assertEqual(accepted['after_complete']['state'], 'pending')
        batch.dispatch('op1')
        row = self.api.pending.pop()
        self.api.history[row[1]] = ledger.history(row)
        batch.recover()

        done = self.completion('op1')
        self.assertEqual(done['notify_state'], 'done')
        self.assertEqual(done['release_state'], 'done')
        self.assertEqual(done['state'], 'done')
        self.assertIsNone(done['reason'])
        self.assertTrue(math.isfinite(done['notified_at']))
        self.assertTrue(math.isfinite(done['released_at']))
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])
        self.assertEqual(self.api.calls.count('/free'), 1)

        for _ in range(2):
            batch.recover()
            self.assertEqual(self.completion('op1'), done)
        child = subprocess.run(
            [sys.executable, '-I', '-B', '-X', 'utf8', 'tests/offline.py',
             str(Path(__file__).resolve()), '--recover-only'],
            cwd=ROOT,
            timeout=15,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        self.assertEqual(child.returncode, 0)
        self.assertEqual(self.completion('op1'), done)
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])
        with closing(sqlite_util.connect(self.path)) as db:
            stored = db.execute(
                'SELECT notify_state, release_state, notified_at, released_at '
                'FROM batch_completion WHERE operation_id=?',
                ('op1',),
            ).fetchone()
        self.assertEqual(stored, ('done', 'done', done['notified_at'], done['released_at']))

    def test_unfinished_batch_stays_pending_until_all_jobs_terminal(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        self.api.online = False
        batch.recover()
        waiting = self.completion('op1')
        self.assertEqual(waiting['notify_state'], 'pending')
        self.assertEqual(waiting['release_state'], 'pending')
        self.assertEqual(waiting['reason'], None)
        self.assertEqual(self.api.frees, [])

        self.api.online = True
        self.set_statuses('op1', 'completed')
        batch.recover()
        done = self.completion('op1')
        self.assertEqual(done['notify_state'], 'done')
        self.assertEqual(done['release_state'], 'done')
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])

    def test_queue_running_then_pending_waits_then_releases_once(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        self.set_statuses('op1', 'completed')

        self.api.running[:] = [['1', 'other-running']]
        batch.recover()
        running = self.completion('op1')
        self.assertEqual(running['notify_state'], 'done')
        self.assertEqual(running['release_state'], 'pending')
        self.assertEqual(running['reason'], 'queue_busy')
        self.assertEqual(self.api.frees, [])

        self.api.running.clear()
        self.api.pending[:] = [['2', 'other-pending']]
        batch.recover()
        pending = self.completion('op1')
        self.assertEqual(pending['release_state'], 'pending')
        self.assertEqual(pending['reason'], 'queue_busy')
        self.assertEqual(self.api.frees, [])

        self.api.pending.clear()
        batch.recover()
        done = self.completion('op1')
        self.assertEqual(done['release_state'], 'done')
        self.assertIsNone(done['reason'])
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])
        batch.recover()
        self.assertEqual(len(self.api.frees), 1)

    def test_offline_queue_stays_pending_and_recovers_when_online(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        self.set_statuses('op1', 'completed')
        self.api.offline = True
        batch.recover()
        offline = self.completion('op1')
        self.assertEqual(offline['notify_state'], 'done')
        self.assertEqual(offline['release_state'], 'pending')
        self.assertEqual(offline['reason'], 'comfy_down')
        self.assertEqual(self.api.frees, [])

        self.api.offline = False
        batch.recover()
        online = self.completion('op1')
        self.assertEqual(online['release_state'], 'done')
        self.assertIsNone(online['reason'])
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])

    def test_malformed_queue_waits_with_bad_queue_then_releases(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        self.set_statuses('op1', 'completed')
        self.api.queue_payload = {'queue_running': [], 'queue_pending': 'invalid'}
        batch.recover()
        waiting = self.completion('op1')
        self.assertEqual(waiting['release_state'], 'pending')
        self.assertEqual(waiting['reason'], 'bad_queue')
        self.assertEqual(self.api.frees, [])

        self.api.queue_payload = None
        batch.recover()
        done = self.completion('op1')
        self.assertEqual(done['release_state'], 'done')
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])

    def test_release_target_stays_original_after_switching_active_instance(self):
        other = self.upstream()
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        batch.dispatch('op1')
        row = self.api.pending.pop()
        self.api.history[row[1]] = ledger.history(row)
        completed = batch.reconcile('op1')
        self.assertEqual(completed['counts'], {'completed': 1})

        other.running[:] = [['1', 'busy-on-new-active']]
        self.write_instances('other', [
            {'id': 'local', 'comfy_url': self.api.url},
            {'id': 'other', 'comfy_url': other.url, 'remote': False},
        ])
        batch.recover()
        done = self.completion('op1')
        self.assertEqual(done['release_state'], 'done')
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])
        self.assertEqual(other.frees, [])

    def test_deleted_or_changed_original_instance_blocks_without_release(self):
        other = self.upstream()
        self.configure('other', other)
        self.accept('deleted-target', 1, {'notify': True, 'release_model': True}, target='other')
        self.configure('local', other)
        self.accept('changed-url', 1, {'notify': True, 'release_model': True}, target='local')
        self.set_statuses('deleted-target', 'completed')
        self.set_statuses('changed-url', 'completed')

        self.write_instances('local', [{'id': 'local', 'comfy_url': other.url}])
        batch.recover()
        for operation_id in ('deleted-target', 'changed-url'):
            state = self.completion(operation_id)
            self.assertEqual(state['notify_state'], 'done')
            self.assertEqual(state['release_state'], 'blocked')
            self.assertEqual(state['reason'], 'target_changed')
        self.assertEqual(self.api.frees, [])
        self.assertEqual(other.frees, [])

    def test_original_instance_permission_cannot_be_bypassed_or_overblocked(self):
        remote_url = 'http://gpu.example.invalid:8188'
        other_url = 'http://other.example.invalid:8188'
        prepared = run_api.prepare_submission('moss', {'seed': 101})
        self.write_instances('remote', [
            {'id': 'remote', 'comfy_url': remote_url, 'remote': True},
            {'id': 'other', 'comfy_url': other_url, 'remote': True},
        ])
        accepted = self.accept(
            'remote-op', 1, {'notify': True, 'release_model': True},
            target='remote', prepared=prepared,
        )
        self.assertEqual(accepted['status'], 'accepted')
        self.set_statuses('remote-op', 'completed')

        self.write_instances('other', [
            {'id': 'remote', 'comfy_url': remote_url, 'remote': False},
            {'id': 'other', 'comfy_url': other_url, 'remote': True},
        ])
        with self.assertRaises(CliError) as blocked:
            ComfyClient(base_url=remote_url)
        self.assertEqual(blocked.exception.code, 'remote_not_allowed')
        batch.recover()
        state = self.completion('remote-op')
        self.assertEqual(state['notify_state'], 'done')
        self.assertEqual(state['release_state'], 'blocked')
        self.assertEqual(state['reason'], 'remote_not_allowed')

        self.write_instances('other', [
            {'id': 'remote', 'comfy_url': remote_url, 'remote': True},
            {'id': 'other', 'comfy_url': other_url, 'remote': False},
        ])
        with ComfyClient(base_url=remote_url) as client:
            self.assertEqual(client.base_url, remote_url)

    def test_cancel_failure_and_mixed_terminal_states_never_release(self):
        for operation_id, statuses in (
            ('failed', ('completed', 'failed')),
            ('cancelled-job', ('completed', 'cancelled')),
        ):
            self.accept(operation_id, 2, {'notify': True, 'release_model': True})
            self.set_statuses(operation_id, *statuses)
        self.accept('cancel-requested', 1, {'notify': True, 'release_model': True})
        self.set_statuses('cancel-requested', 'completed')
        with closing(sqlite_util.connect(self.path)) as db:
            db.execute(
                'UPDATE batches SET cancel_requested=1 WHERE operation_id=?',
                ('cancel-requested',),
            )
        self.accept('whole-cancel', 2, {'notify': True, 'release_model': True})
        batch.cancel('whole-cancel', defer=True)
        batch.recover()

        expected = {
            'failed': 'failed',
            'cancelled-job': 'cancelled',
            'cancel-requested': 'cancelled',
            'whole-cancel': 'cancelled',
        }
        for operation_id, reason in expected.items():
            with self.subTest(operation_id=operation_id):
                state = self.completion(operation_id)
                self.assertEqual(state['notify_state'], 'done')
                self.assertEqual(state['release_state'], 'skipped')
                self.assertEqual(state['reason'], reason)
                self.assertIsNone(state['released_at'])
        self.assertEqual(self.api.frees, [])
        batch.recover()
        self.assertEqual(self.api.frees, [])

    def test_release_http_failure_is_terminal_and_not_replayed(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        self.set_statuses('op1', 'completed')
        self.api.free_status = 500
        batch.recover()
        failed = self.completion('op1')
        self.assertEqual(failed['notify_state'], 'done')
        self.assertEqual(failed['release_state'], 'failed')
        self.assertEqual(failed['state'], 'error')
        self.assertEqual(failed['reason'], 'comfy_http_error')
        self.assertIsNone(failed['released_at'])
        self.assertEqual(len(self.api.frees), 1)

        self.api.free_status = 200
        batch.recover()
        self.assertEqual(self.completion('op1'), failed)
        self.assertEqual(len(self.api.frees), 1)

    def test_receipt_unknown_stays_pending_without_release(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        self.set_statuses('op1', 'receipt_unknown')
        batch.recover()
        state = self.completion('op1')
        self.assertEqual(state['notify_state'], 'pending')
        self.assertEqual(state['release_state'], 'pending')
        self.assertIsNone(state['reason'])
        self.assertEqual(self.api.frees, [])

    def test_four_unfinished_pending_do_not_starve_terminal_release(self):
        waiting = [f'wait-{index}' for index in range(5)]
        for operation_id in waiting:
            self.accept(operation_id, 1, {'notify': True, 'release_model': True})
            batch.pause(operation_id)
        self.accept('ready', 1, {'notify': True, 'release_model': True})
        self.set_statuses('ready', 'completed')

        batch.recover()
        for operation_id in waiting:
            state = self.completion(operation_id)
            self.assertEqual(state['notify_state'], 'pending')
            self.assertEqual(state['release_state'], 'pending')
            self.assertIsNone(state['reason'])
        ready = self.completion('ready')
        self.assertEqual(ready['notify_state'], 'done')
        self.assertEqual(ready['release_state'], 'done')
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])

    def test_nonlocal_or_gateway_context_cannot_configure_or_execute_release(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        before = self.completion_rows('op1')
        payload = {
            'operation_id': 'op1', 'action': 'after_complete',
            'after_complete_version': 0, 'notify': False, 'release_model': False,
        }
        for role, address in (
            ('viewer', '127.0.0.1'),
            ('admin', '192.0.2.1'),
            (None, None),
            ('admin', None),
        ):
            with self.subTest(role=role, address=address), plugins.request_context(role, address):
                self.assertCode('forbidden', batch.control, payload)
                self.assertCode('forbidden', batch.recover)
        with plugins.request_context(None):
            with batch.gateway_access('batch.get'):
                self.assertCode('forbidden', batch.control, payload)
                self.assertCode('forbidden', batch.recover)
        self.assertEqual(self.completion_rows('op1'), before)

        self.set_statuses('op1', 'completed')
        with closing(sqlite_util.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            with plugins.request_context('viewer', '127.0.0.1'):
                batch_completion.collect(db)
        state = self.completion('op1')
        self.assertEqual(state['release_state'], 'blocked')
        self.assertEqual(state['reason'], 'forbidden')
        self.assertEqual(self.api.frees, [])

    def test_interrupted_sending_is_not_retried_after_process_restart(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        self.set_statuses('op1', 'completed')
        child = subprocess.run(
            [sys.executable, '-I', '-B', '-X', 'utf8', 'tests/offline.py',
             str(Path(__file__).resolve()), '--crash-release'],
            cwd=ROOT,
            timeout=20,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        self.assertEqual(child.returncode, 23)
        self.assertEqual(self.api.frees, [{'unload_models': True, 'free_memory': True}])
        sending = self.completion('op1')
        self.assertEqual(sending['notify_state'], 'done')
        self.assertEqual(sending['release_state'], 'sending')
        self.assertEqual(sending['state'], 'pending')
        self.assertIsNone(sending['released_at'])

        for _ in range(2):
            batch.recover()
            self.assertEqual(self.completion('op1'), sending)
        self.assertEqual(len(self.api.frees), 1)
        self.assertEqual(self.api.calls.count('/free'), 1)

    def test_concurrent_recover_sends_free_at_most_once(self):
        self.accept('op1', 1, {'notify': True, 'release_model': True})
        self.set_statuses('op1', 'completed')
        self.api.free_entered = threading.Event()
        self.api.free_gate = threading.Event()
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(ledger.call_as_admin, batch.recover)
            try:
                self.assertTrue(self.api.free_entered.wait(4))
                second = pool.submit(ledger.call_as_admin, batch.recover)
                second.result(timeout=4)
            finally:
                self.api.free_gate.set()
            first.result(timeout=4)
        self.api.free_gate = None
        self.assertEqual(len(self.api.frees), 1)
        done = self.completion('op1')
        self.assertEqual(done['release_state'], 'done')
        self.assertEqual(done['notify_state'], 'done')


if __name__ == '__main__':
    if sys.argv[1:] == ['--crash-release']:
        original = status.release_models

        def send_then_exit(client):
            original(client)
            os._exit(23)

        with patch.object(status, 'release_models', send_then_exit), plugins.request_context('admin', '127.0.0.1'):
            batch.recover()
        raise SystemExit(1)
    if sys.argv[1:] == ['--recover-only']:
        with plugins.request_context('admin', '127.0.0.1'):
            batch.recover()
        raise SystemExit(0)
    unittest.main()
