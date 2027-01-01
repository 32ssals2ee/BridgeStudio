"""Independent backend checks for per-item batch priority and scheduled starts."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'tests'), str(ROOT / 'py')]
import test_batch_http as http
import test_batch_ledger as ledger
from agentbridge import sqlite_util
from agentbridge.output import CliError
from agentbridge.services import batch, batch_ledger, batch_schedule, batch_worker, run_api

LOCAL = '127.0.0.1'
BATCHES = '/api/batches'
CONTROL = BATCHES + '/control'
_MISSING = object()


class ScheduleHandler(ledger.Handler):
    def do_GET(self):
        delay = getattr(self.server, 'queue_delay', 0)
        if delay and urlsplit(self.path).path == '/queue':
            time.sleep(delay)
        super().do_GET()


def iso_at(epoch, offset_minutes=None, *, millis=False):
    value = epoch + (0.250 if millis else 0.0)
    precision = 'milliseconds' if millis else 'seconds'
    if offset_minutes is None:
        stamp = datetime.fromtimestamp(value, timezone.utc).isoformat(timespec=precision)
        return stamp[:-6] + 'Z'
    zone = timezone(timedelta(minutes=offset_minutes))
    return datetime.fromtimestamp(value, zone).isoformat(timespec=precision)


def iso_in(seconds, offset_minutes=None, *, millis=False):
    return iso_at(math.ceil(time.time()) + seconds, offset_minutes, millis=millis)


class _ScheduleClock:
    def __init__(self, epoch):
        self.epoch = epoch

    def time(self):
        return self.epoch


@contextmanager
def schedule_clock(epoch):
    clock = _ScheduleClock(epoch)
    with patch.object(batch_schedule, 'time', clock), patch.object(batch_ledger, 'time', clock):
        yield clock


def request_for(operation_id, *, seeds=(101,), priority=_MISSING,
                scheduled_at=_MISSING, purpose=_MISSING, target='local'):
    request = {
        'operation_id': operation_id,
        'target': target,
        'items': [{'workflow': 'moss', 'params': {'seed': seed}} for seed in seeds],
    }
    if priority is not _MISSING:
        request['priority'] = priority
    if scheduled_at is not _MISSING:
        request['scheduled_at'] = scheduled_at
    if purpose is not _MISSING:
        request['purpose'] = purpose
    return request


class ScheduleBase(unittest.TestCase):
    configure = ledger.LedgerTests.configure
    assertCode = ledger.LedgerTests.assertCode

    def upstream(self):
        api = ThreadingHTTPServer((LOCAL, 0), ScheduleHandler)
        api.url = 'http://127.0.0.1:' + str(api.server_port)
        api.online, api.directed, api.confirm_cancel = True, True, True
        api.calls, api.posts, api.pending, api.running = [], [], [], []
        api.history, api.replies, api.codes, api.drop = {}, {}, {}, set()
        api.uploads, api.upload_receipt = [], {}
        api.entered, api.release = threading.Event(), threading.Event()
        api.release.set()
        api.queue_delay = 0
        thread = threading.Thread(target=api.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(api.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(api.shutdown)
        self.addCleanup(api.release.set)
        return api

    def setUp(self):
        ledger.LedgerTests.setUp(self)

    def accept(self, operation_id, **options):
        return batch.accept(request_for(operation_id, **options))

    def accept_preview(self, operation_id, seeds):
        from agentbridge.services import batch_schedule
        legacy = request_for(operation_id, seeds=seeds)
        batch.accept(legacy)
        preview = dict(legacy, purpose='preview')
        with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
            schedule = batch_schedule.plan(preview, preview=True)
            batch_schedule.register(db, operation_id, schedule)
        return batch.get(operation_id)

    def control(self, operation_id, action, version, **fields):
        return batch.control(dict(fields, operation_id=operation_id,
                                  action=action, schedule_version=version))

    def assertControlCode(self, code, *args, **kwargs):
        self.assertCode(code, lambda: self.control(*args, **kwargs))

    def summary(self, operation_id):
        return batch.get(operation_id)

    def posted_seeds(self, api=None):
        source = api or self.api
        return [row[2]['1']['inputs']['seed'] for row in source.posts]

    def finish_first(self, api=None):
        source = api or self.api
        row = source.pending.pop(0)
        if row in source.running:
            source.running.remove(row)
        source.history[row[1]] = ledger.history(row)
        return row

    def finish_all(self, api=None):
        source = api or self.api
        while source.pending:
            self.finish_first(source)
        while source.running:
            row = source.running.pop(0)
            source.history[row[1]] = ledger.history(row)


class ScheduleLedgerTests(ScheduleBase):
    def test_priority_front_positions_and_dispatch_order(self):
        self.accept('high-first', seeds=(21,), priority='high')
        self.accept('low', seeds=(22,), priority='low')
        self.accept('normal-one', seeds=(23,), priority='normal')
        self.accept('normal-two', seeds=(24,), priority='normal')
        positions = {name: self.summary(name)['queue_position']
                     for name in ('high-first', 'low', 'normal-one', 'normal-two')}
        self.assertEqual(positions, {'high-first': 1, 'normal-one': 2,
                                     'normal-two': 3, 'low': 4})

        promoted = self.control('normal-one', 'priority', 0, priority='front')
        self.assertEqual((promoted['priority'], promoted['schedule_version'],
                          promoted['queue_position']), ('front', 1, 1))
        self.control('low', 'priority', 0, priority='front')
        self.assertEqual([
            self.summary(name)['queue_position']
            for name in ('low', 'normal-one', 'high-first', 'normal-two')
        ], [1, 2, 3, 4])
        self.control('normal-two', 'priority', 0, priority='high')
        self.assertEqual(self.summary('high-first')['queue_position'], 3)
        self.assertEqual(self.summary('normal-two')['queue_position'], 4)

        accepted_front = self.accept('front-new', seeds=(25,), priority='front')
        self.assertEqual((accepted_front['priority'],
                          accepted_front['queue_position']), ('front', 1))
        expected = [25, 22, 23, 21, 24]
        for count in range(1, len(expected) + 1):
            batch.recover()
            self.assertEqual(self.posted_seeds(), expected[:count])
            if count < len(expected):
                self.finish_first()
        self.finish_first()
        batch.recover()
        for name in ('high-first', 'low', 'normal-one', 'normal-two', 'front-new'):
            self.assertTrue(self.summary(name)['finished'])

    def test_schedule_absolute_time_gate_and_clear(self):
        due = math.ceil(time.time()) + 1
        stamps = [iso_at(due), iso_at(due, 480), iso_at(due, -300)]
        with schedule_clock(due - 1) as clock:
            for index, stamp in enumerate(stamps):
                state = self.accept(f'due-{index}', seeds=(31 + index,),
                                    priority='high', scheduled_at=stamp)
                self.assertEqual((state['priority'], state['scheduled_at'],
                                  state['schedule_version'], state['queue_position']),
                                 ('high', stamp, 0, None))

            ready = self.accept('ready', seeds=(30,), priority='normal')
            self.assertEqual(ready['queue_position'], 1)
            batch.recover()
            self.assertEqual(self.posted_seeds(), [30])
            self.finish_first()

            clock.epoch = due
            self.assertEqual([self.summary(f'due-{index}')['queue_position']
                              for index in range(3)], [1, 2, 3])
            expected = [30, 31, 32, 33]
            for count in range(2, len(expected) + 1):
                batch.recover()
                self.assertEqual(self.posted_seeds(), expected[:count])
                if count < len(expected):
                    self.finish_first()
            self.finish_first()
            batch.recover()

            future = iso_at(due + 3600, 480, millis=True)
            later = self.accept('later', seeds=(34,), priority='normal', scheduled_at=future)
            self.assertEqual(later['scheduled_at'], future)
            self.assertIsNone(later['queue_position'])
            boosted = self.control('later', 'priority', 0, priority='front')
            self.assertEqual((boosted['priority'], boosted['scheduled_at'],
                              boosted['schedule_version'], boosted['queue_position']),
                             ('front', future, 1, None))
            batch.recover()
            self.assertEqual(self.posted_seeds(), expected)
            cleared = self.control('later', 'schedule', 1, scheduled_at=None)
            self.assertEqual((cleared['scheduled_at'], cleared['schedule_version'],
                              cleared['queue_position']), (None, 2, 1))
            batch.recover()
            self.assertEqual(self.posted_seeds(), expected + [34])

    def test_legacy_compatibility_mixed_priority_and_adjustment(self):
        batch.accept(request_for('legacy', seeds=(41, 42)))
        self.accept('high', seeds=(43,), priority='high')
        self.accept('low', seeds=(44,), priority='low')
        batch.recover()
        self.assertEqual(self.posted_seeds(), [43])
        self.finish_first()
        batch.recover()
        self.assertEqual(self.posted_seeds(), [43, 41, 42])
        self.finish_all()
        batch.recover()
        self.assertEqual(self.posted_seeds(), [43, 41, 42, 44])

        batch.accept(request_for('adjusted', seeds=(45, 46, 47)))
        adjusted = self.control('adjusted', 'priority', 0, priority='high')
        self.assertEqual((adjusted['priority'], adjusted['schedule_version']), ('high', 1))
        self.finish_first()
        batch.recover()
        self.assertEqual(self.posted_seeds(), [43, 41, 42, 44, 45])
        state = self.summary('adjusted')
        self.assertEqual([item['status'] for item in state['items']],
                         ['submitted', 'accepted', 'accepted'])
        batch.recover()
        self.assertEqual(self.posted_seeds(), [43, 41, 42, 44, 45])

    def test_issued_item_control_guard_and_cancel(self):
        self.accept('mixed', seeds=(61, 62), priority='normal')
        batch.recover()
        self.assertEqual(self.posted_seeds(), [61])
        prompt_id = self.api.pending[0][1]
        scheduled = self.control('mixed', 'schedule', 0, scheduled_at=iso_in(3600, 480))
        self.assertEqual(scheduled['items'][0]['status'], 'submitted')
        self.assertEqual(scheduled['items'][0]['prompt_id'], prompt_id)
        self.assertEqual(scheduled['items'][1]['status'], 'accepted')
        self.assertIsNone(scheduled['queue_position'])

        self.accept('separate', seeds=(63,), priority='high')
        self.finish_first()
        batch.recover()
        self.assertEqual(self.posted_seeds(), [61, 63])
        self.assertControlCode('version_conflict',
                               'separate', 'priority', 0, priority='low')
        self.finish_first()
        batch.recover()
        cleared = self.control('mixed', 'schedule', 1, scheduled_at=None)
        self.assertEqual((cleared['schedule_version'], cleared['queue_position']), (2, 1))
        batch.recover()
        self.assertEqual(self.posted_seeds(), [61, 63, 62])
        self.finish_first()
        batch.recover()

        accepted = self.accept('cancel-all', seeds=(64, 65), priority='front')
        cancelled = batch.cancel('cancel-all', defer=True)
        self.assertEqual(cancelled['counts'], {'cancelled': accepted['counts']['accepted']})
        self.assertTrue(cancelled['finished'])
        self.assertIsNone(cancelled['queue_position'])
        self.assertControlCode('version_conflict',
                               'cancel-all', 'priority', 0, priority='high')

    def test_inflight_cancel_keeps_claim_and_cancels_remainder(self):
        self.accept('inflight', seeds=(70, 71), priority='high')
        self.api.release.clear()
        with ThreadPoolExecutor(max_workers=1) as pool:
            worker = pool.submit(ledger.call_as_admin, batch.dispatch, 'inflight')
            try:
                self.assertTrue(self.api.entered.wait(5))
                state = batch.cancel('inflight', defer=True)
                self.assertEqual((state['status'], state['counts']),
                                 ('cancel_requested', {'submitting': 1, 'cancelled': 1}))
            finally:
                self.api.release.set()
            final = worker.result()
        self.assertEqual(final['counts'], {'submitted': 1, 'cancelled': 1})
        self.finish_first()
        batch.recover()
        reconciled = self.summary('inflight')
        self.assertEqual(reconciled['counts'], {'completed': 1, 'cancelled': 1})
        self.assertTrue(reconciled['finished'])
        self.assertEqual(len(self.api.posts), 1)

    def test_preflight_reschedule_and_cancel_abort_claim(self):
        original_preflight = run_api._preflight
        self.accept('preflight-reschedule', seeds=(310,), priority='normal')
        future = iso_in(3600, 480)
        changed = []

        def reschedule_during_preflight(graph, **kwargs):
            original_preflight(graph, **kwargs)
            if not changed:
                changed.append(True)
                with ledger.admin():
                    self.control('preflight-reschedule', 'schedule', 0,
                                 scheduled_at=future)

        with patch.object(run_api, '_preflight', side_effect=reschedule_during_preflight):
            batch.recover()
        self.assertTrue(changed)
        self.assertEqual(self.api.posts, [])
        state = self.summary('preflight-reschedule')
        self.assertEqual((state['scheduled_at'], state['schedule_version'],
                          state['queue_position'], state['items'][0]['status']),
                         (future, 1, None, 'accepted'))
        self.control('preflight-reschedule', 'schedule', 1, scheduled_at=None)
        batch.recover()
        self.assertEqual(self.posted_seeds(), [310])
        self.finish_first()
        batch.recover()

        self.accept('preflight-cancel', seeds=(311,), priority='high')
        cancelled = []

        def cancel_during_preflight(graph, **kwargs):
            original_preflight(graph, **kwargs)
            if not cancelled:
                cancelled.append(True)
                with ledger.admin():
                    batch.cancel('preflight-cancel', defer=True)

        with patch.object(run_api, '_preflight', side_effect=cancel_during_preflight):
            batch.recover()
        self.assertTrue(cancelled)
        self.assertEqual(self.posted_seeds(), [310])
        state = self.summary('preflight-cancel')
        self.assertEqual(state['counts'], {'cancelled': 1})
        self.assertTrue(state['finished'])

    def test_freeze_crossing_due_still_accepts_as_ready(self):
        due = math.ceil(time.time()) + 1
        stamp = iso_at(due, 480)
        original_prepare = run_api.prepare_submission
        crossed = []

        def slow_prepare(*args, **kwargs):
            prepared = original_prepare(*args, **kwargs)
            clock.epoch = due + 0.15
            crossed.append(True)
            return prepared

        with schedule_clock(due - 1) as clock:
            with patch.object(run_api, 'prepare_submission', side_effect=slow_prepare):
                accepted = batch.accept(request_for('freeze-due', seeds=(340,),
                                                    priority='high', scheduled_at=stamp))
            self.assertTrue(crossed)
            self.assertEqual((accepted['scheduled_at'], accepted['schedule_version'],
                              accepted['queue_position']),
                             (stamp, 0, 1))
            batch.recover()
            self.assertEqual(self.posted_seeds(), [340])

    def test_busy_upstream_skips_preflight(self):
        self.accept('busy-preflight', seeds=(350,), priority='high')
        self.api.running.append(
            [0, 'external', {'1': {'class_type': 'Draw', 'inputs': {}}}, {}]
        )
        self.api.online = False
        batch.recover()
        self.assertEqual(self.api.posts, [])
        state = self.summary('busy-preflight')
        self.assertNotIn('blocked', state)
        self.assertIn('/queue', self.api.calls)
        self.assertNotIn('/system_stats', self.api.calls)
        self.assertNotIn('/object_info/Draw', self.api.calls)

    def test_recover_refreshes_second_batch_position(self):
        self.accept('first-slot', seeds=(360,), priority='high')
        self.accept('second-slot', seeds=(361,), priority='normal')
        results = batch.recover()
        by_operation = {item['operation_id']: item for item in results}
        self.assertIsNone(by_operation['first-slot']['queue_position'])
        self.assertEqual(by_operation['second-slot']['queue_position'], 1)
        self.assertEqual(self.summary('second-slot')['queue_position'], 1)
        self.assertEqual(self.posted_seeds(), [360])

    def test_lost_receipt_reconciles_without_resubmit(self):
        self.accept('lost-receipt', seeds=(330, 331), priority='high')
        batch.recover()
        self.assertEqual(self.posted_seeds(), [330])
        self.finish_first()
        self.api.drop.add(2)
        lost = batch.recover()
        self.assertEqual(self.posted_seeds(), [330, 331])
        self.assertEqual(lost[0]['items'][1]['status'], 'receipt_unknown')
        for _ in range(2):
            batch.recover()
            self.assertEqual(self.posted_seeds(), [330, 331])
        recovered = self.summary('lost-receipt')
        self.assertEqual(recovered['items'][1]['status'], 'submitted')
        self.assertEqual(recovered['items'][1]['prompt_id'], 'p2')
        self.finish_first()
        batch.recover()
        self.assertTrue(self.summary('lost-receipt')['finished'])
        self.assertEqual(len(self.api.posts), 2)

    def test_external_queue_serializes_one_item_until_completion(self):
        self.accept('waiting-high', seeds=(81, 82), priority='high')
        self.accept('waiting-normal', seeds=(83,), priority='normal')
        external = [0, 'external-job', {'1': {'class_type': 'Draw', 'inputs': {}}}, {}]
        self.api.running.append(external)
        batch.recover()
        self.assertEqual(self.api.posts, [])
        self.api.running.clear()
        self.api.pending.append(external)
        batch.recover()
        self.assertEqual(self.api.posts, [])
        self.api.pending.clear()

        batch.recover()
        self.assertEqual(self.posted_seeds(), [81])
        row = self.api.pending.pop(0)
        self.api.running.append(row)
        batch.recover()
        batch.recover()
        self.assertEqual(self.posted_seeds(), [81])
        self.assertEqual(self.summary('waiting-high')['items'][0]['status'], 'running')

        self.api.running.clear()
        self.api.history[row[1]] = ledger.history(row)
        batch.recover()
        self.assertEqual(self.posted_seeds(), [81, 82])
        batch.recover()
        self.assertEqual(self.posted_seeds(), [81, 82])
        self.finish_first()
        batch.recover()
        self.assertEqual(self.posted_seeds(), [81, 82, 83])
        self.finish_first()
        batch.recover()
        self.assertTrue(self.summary('waiting-high')['finished'])
        self.assertTrue(self.summary('waiting-normal')['finished'])

    def test_missing_legacy_prompt_does_not_block_managed_queue(self):
        batch.accept(request_for('legacy-missing', seeds=(371,)))
        batch.recover()
        self.assertEqual(self.posted_seeds(), [371])
        old = self.summary('legacy-missing')
        self.assertEqual(old['items'][0]['prompt_id'], 'p1')
        self.assertEqual(old['items'][0]['status'], 'submitted')

        self.api.pending.clear()
        self.api.running.clear()
        self.api.history.clear()
        self.accept('managed-next', seeds=(372,), priority='normal')
        batch.recover()
        self.assertEqual(self.posted_seeds(), [371, 372])
        old_after = self.summary('legacy-missing')
        self.assertEqual(old_after['items'][0]['prompt_id'], 'p1')
        self.assertIn(old_after['items'][0]['status'],
                      ('submitted', 'running', 'receipt_unknown'))
        self.assertFalse(old_after['finished'])
        self.assertEqual(self.summary('managed-next')['items'][0]['status'], 'submitted')

    def test_concurrent_claims_and_dispatches_submit_once(self):
        for index in range(4):
            self.accept(f'op-{index}', seeds=(100 + index,), priority='normal')
        self.api.queue_delay = 0.15
        barrier = threading.Barrier(8)

        def recover_once(_):
            with ledger.admin():
                barrier.wait(timeout=5)
                return batch.recover()

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(recover_once, range(8)))
        self.assertEqual(len(results), 8)
        self.assertEqual(len(self.api.posts), 1)
        states = [(name, self.summary(name)['items'][0]['status'])
                  for name in (f'op-{index}' for index in range(4))]
        self.assertEqual([status for _, status in states].count('submitted'), 1)
        submitted = next(name for name, status in states if status == 'submitted')
        for name, status in states:
            if status == 'accepted':
                batch.cancel(name, defer=True)
        self.finish_first()
        batch.recover()
        self.assertTrue(self.summary(submitted)['finished'])

        self.api.posts.clear()
        self.api.history.clear()
        self.api.pending.clear()
        self.api.running.clear()
        for index in range(4):
            self.accept(f'dispatch-{index}', seeds=(110 + index,), priority='normal')
        barrier = threading.Barrier(4)

        def dispatch_once(index):
            with ledger.admin():
                barrier.wait(timeout=5)
                return batch.dispatch(f'dispatch-{index}')

        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(dispatch_once, range(4)))
        self.assertTrue(all(isinstance(result, dict) for result in results))
        self.assertEqual(len(self.api.posts), 1)

    def test_concurrent_priority_and_schedule_share_version_cas(self):
        self.accept('control-race', seeds=(120,), priority='normal')
        future = iso_in(3600, 480)
        payloads = [
            {'operation_id': 'control-race', 'action': 'priority', 'priority': 'front',
             'schedule_version': 0},
            {'operation_id': 'control-race', 'action': 'priority', 'priority': 'high',
             'schedule_version': 0},
            {'operation_id': 'control-race', 'action': 'priority', 'priority': 'low',
             'schedule_version': 0},
            {'operation_id': 'control-race', 'action': 'schedule',
             'scheduled_at': future, 'schedule_version': 0},
        ] * 2
        barrier = threading.Barrier(len(payloads))

        def apply_control(payload):
            with ledger.admin():
                barrier.wait(timeout=5)
                try:
                    return batch.control(payload)
                except CliError as exc:
                    return exc.code

        with ThreadPoolExecutor(max_workers=len(payloads)) as pool:
            results = list(pool.map(apply_control, payloads))
        successes = [result for result in results if isinstance(result, dict)]
        self.assertEqual(len(successes), 1)
        self.assertEqual(results.count('version_conflict'), len(payloads) - 1)
        current = self.summary('control-race')
        self.assertEqual(current['schedule_version'], 1)
        if current['scheduled_at'] is None:
            self.assertIn(current['priority'], ('front', 'high', 'low'))
        else:
            self.assertEqual(current['scheduled_at'], future)

    def test_preview_is_last_and_claim_rechecks_when_ordinary_arrives(self):
        preview = self.accept_preview('preview', (90,))
        self.assertEqual((preview['priority'], preview['schedule_version']), ('preview', 0))
        self.assertControlCode('bad_param',
                               'preview', 'priority', 0, priority='front')
        self.assertControlCode('bad_param',
                               'preview', 'schedule', 0, scheduled_at=iso_in(3600))
        self.assertEqual(self.summary('preview')['priority'], 'preview')

        self.accept('low', seeds=(91,), priority='low')
        self.accept('normal', seeds=(92,), priority='normal')
        self.accept('high', seeds=(93,), priority='high')
        self.accept('paused-normal', seeds=(94,), priority='normal')
        self.assertEqual([
            self.summary(name)['queue_position']
            for name in ('high', 'normal', 'low', 'paused-normal', 'preview')
        ], [1, 2, 4, 3, 5])
        batch.pause('paused-normal')
        self.assertIsNone(self.summary('paused-normal')['queue_position'])

        expected = [93, 92, 91]
        for count, seed in enumerate(expected, 1):
            batch.recover()
            self.assertEqual(self.posted_seeds(), expected[:count])
            if count < len(expected):
                self.finish_first()
        self.finish_first()
        self.assertEqual(self.posted_seeds(), expected)

        original_preflight = run_api._preflight
        injected = []

        def racing_preflight(graph, **kwargs):
            original_preflight(graph, **kwargs)
            if not injected:
                injected.append(True)
                with ledger.admin():
                    batch.accept(request_for('ordinary-race', seeds=(95,), priority='low'))

        with patch.object(run_api, '_preflight', side_effect=racing_preflight):
            batch.recover()
        if self.posted_seeds()[-1] != 95:
            batch.recover()
        self.assertEqual(self.posted_seeds(), expected + [95])
        self.assertEqual(self.summary('preview')['items'][0]['status'], 'accepted')
        self.finish_first()
        batch.recover()
        self.assertEqual(self.posted_seeds(), expected + [95, 90])
        self.assertEqual(self.summary('paused-normal')['items'][0]['status'], 'accepted')

    def test_instance_binding_and_per_target_queue_positions(self):
        self.accept('local-batch', seeds=(160,), priority='high')
        other = self.upstream()
        self.configure('other', other)
        self.accept('other-batch', seeds=(161,), priority='high', target='other')
        self.assertEqual(self.summary('local-batch')['queue_position'], 1)
        self.assertEqual(self.summary('other-batch')['queue_position'], 1)
        self.assertControlCode('target_changed',
                               'local-batch', 'priority', 0, priority='front')
        self.assertEqual(self.summary('local-batch')['schedule_version'], 0)

        changed = self.control('other-batch', 'priority', 0, priority='front')
        self.assertEqual(changed['schedule_version'], 1)
        batch.recover()
        self.assertEqual(self.posted_seeds(other), [161])
        self.assertEqual(self.api.posts, [])
        self.configure('local', other)
        batch.recover()
        self.assertEqual(self.posted_seeds(), [160])

        self.finish_all()
        self.finish_all(other)
        self.accept('bound', seeds=(162,), priority='normal')
        self.configure('local', other, url=other.url)
        self.assertControlCode('target_changed',
                               'bound', 'priority', 0, priority='high')
        batch.recover()
        self.assertEqual(len(self.api.posts) + len(other.posts), 2)
        self.assertEqual(self.summary('bound')['schedule_version'], 0)

    def test_existing_v2_ledger_migrates_and_dispatches_legacy_rows(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        raw_request = batch_ledger._encode(request_for('old-ledger', seeds=(170, 171)))
        db = sqlite3.connect(self.path)
        try:
            db.executescript("""
                CREATE TABLE batches (operation_id TEXT PRIMARY KEY, batch_id TEXT UNIQUE NOT NULL,
                    target TEXT NOT NULL, url TEXT NOT NULL, created REAL NOT NULL,
                    paused INTEGER NOT NULL DEFAULT 0, cancel_requested INTEGER NOT NULL DEFAULT 0,
                    request_hash TEXT NOT NULL, request TEXT NOT NULL);
                CREATE TABLE jobs (job_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL,
                    position INTEGER NOT NULL, workflow TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'accepted', prompt_id TEXT,
                    cancel_requested INTEGER NOT NULL DEFAULT 0, cancel_sent INTEGER NOT NULL DEFAULT 0,
                    code TEXT, graph_hash TEXT NOT NULL, outputs TEXT,
                    UNIQUE(operation_id, position));
                CREATE TABLE snapshots (job_id TEXT PRIMARY KEY, params TEXT, graph TEXT);
                PRAGMA user_version=2;
            """)
            db.execute('INSERT INTO batches VALUES(?,?,?,?,?,?,?,?,?)',
                       ('old-ledger', 'old-batch', 'local', self.api.url, 1.0, 0, 0,
                        hashlib.sha256(raw_request).hexdigest(), raw_request.decode()))
            for position, seed in enumerate((170, 171)):
                job_id = f'old-job-{position}'
                graph = batch_ledger._encode({
                    '1': {'class_type': 'Draw', 'inputs': {'seed': seed, 'text': 'legacy'}}
                })
                db.execute('INSERT INTO jobs(job_id,operation_id,position,workflow,graph_hash) '
                           'VALUES(?,?,?,?,?)',
                           (job_id, 'old-ledger', position, 'moss',
                            hashlib.sha256(graph).hexdigest()))
                db.execute('INSERT INTO snapshots VALUES(?,?,?)',
                           (job_id, json.dumps({'seed': seed}), graph.decode()))
            db.commit()
        finally:
            db.close()
        sqlite_util.forget_schema(self.path)

        migrated = self.summary('old-ledger')
        self.assertEqual((migrated['priority'], migrated['scheduled_at'],
                          migrated['schedule_version'], migrated['queue_position']),
                         ('normal', None, 0, 1))
        batch.recover()
        self.assertEqual(self.posted_seeds(), [170, 171])

    def test_restart_after_due_runs_only_due_high_task(self):
        due = math.ceil(time.time()) + 1
        due_stamp = iso_at(due, 480)
        later = iso_at(due + 3600, -300, millis=True)
        with schedule_clock(due - 1) as clock:
            self.accept('normal', seeds=(180,), priority='normal')
            due_payload = request_for('scheduled-due', seeds=(181,),
                                      priority='high', scheduled_at=due_stamp)
            accepted_due = batch.accept(due_payload)
            self.accept('scheduled-later', seeds=(182,), priority='high', scheduled_at=later)
            self.api.running.append(
                [0, 'external', {'1': {'class_type': 'Draw', 'inputs': {}}}, {}]
            )
            batch.recover()
            self.assertEqual(self.api.posts, [])

            clock.epoch = due
            self.api.running.clear()
            retried = batch.accept(due_payload)
            self.assertEqual((retried['batch_id'], retried['scheduled_at'],
                              retried['schedule_version'], retried['queue_position'],
                              retried['counts']),
                             (accepted_due['batch_id'], due_stamp, 0, 1, {'accepted': 1}))
            command = [sys.executable, '-B', '-X', 'utf8', 'tests/offline.py',
                       'tests/test_batch_schedule.py', '--resume-once', str(due)]
            child = subprocess.run(
                command, cwd=ROOT, capture_output=True, timeout=25,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            self.assertEqual(child.returncode, 0, child.stdout + child.stderr)
            self.assertEqual(self.posted_seeds(), [181])
            self.assertEqual(self.summary('scheduled-due')['scheduled_at'], due_stamp)
            self.assertEqual(self.summary('scheduled-later')['items'][0]['status'], 'accepted')
            self.assertIsNone(self.summary('scheduled-later')['queue_position'])

            self.finish_first()
            batch.recover()
            self.assertEqual(self.posted_seeds(), [181, 180])
            self.finish_first()
            batch.recover()
            self.assertEqual(self.posted_seeds(), [181, 180])
            cleared = self.control('scheduled-later', 'schedule', 0, scheduled_at=None)
            self.assertEqual((cleared['schedule_version'], cleared['queue_position']), (1, 1))
            batch.recover()
            self.assertEqual(self.posted_seeds(), [181, 180, 182])


class ScheduleHTTPTests(ScheduleBase):
    http = http.BatchHTTPTests.http

    def setUp(self):
        http.BatchHTTPTests.setUp(self)

    def test_http_contract_validation_permissions_and_versions(self):
        payload = request_for('http-high', seeds=(201,), priority='high')
        high = self.http(BATCHES, payload)
        self.assertEqual((high['priority'], high['scheduled_at'], high['schedule_version'],
                          high['queue_position'], high['status']),
                         ('high', None, 0, 1, 'accepted'))
        self.assertEqual(self.http(BATCHES, payload), high)
        self.http(BATCHES, dict(payload, priority='low'),
                  status=409, error='operation_conflict')

        future = iso_in(3600, 480, millis=True)
        scheduled = self.http(
            BATCHES, request_for('http-scheduled', seeds=(202,), scheduled_at=future)
        )
        self.assertEqual((scheduled['priority'], scheduled['scheduled_at'],
                          scheduled['schedule_version'], scheduled['queue_position']),
                         ('normal', future, 0, None))

        for index, bad_priority in enumerate(('preview', 'urgent', '', 1, True)):
            self.http(BATCHES, request_for(f'bad-priority-{index}', priority=bad_priority),
                      status=400, error='bad_param')
        for index, bad_date in enumerate((
                '2099-01-02T00:00:00', '2099-01-02', '2099-01-02T00:00:00+0800',
                '2000-01-01T00:00:00Z', '', 123)):
            self.http(BATCHES, request_for(f'bad-date-{index}', scheduled_at=bad_date),
                      status=400, error='bad_param')
        with self.assertRaises(CliError) as error:
            batch.get('bad-date-0')
        self.assertEqual(error.exception.code, 'batch_not_found')

        invalid_controls = [
            {'operation_id': 'http-scheduled', 'action': 'priority', 'priority': 'high'},
            {'operation_id': 'http-scheduled', 'action': 'priority', 'priority': 'urgent',
             'schedule_version': 0},
            {'operation_id': 'http-scheduled', 'action': 'schedule',
             'scheduled_at': '2099-01-02T00:00:00', 'schedule_version': 0},
            {'operation_id': 'http-scheduled', 'action': 'priority', 'priority': 'front',
             'schedule_version': 0, 'job_id': 'extra'},
        ]
        for control_payload in invalid_controls:
            self.http(CONTROL, control_payload, status=400, error='bad_param')
        self.http(CONTROL, {
            'operation_id': 'missing', 'action': 'priority',
            'priority': 'high', 'schedule_version': 0,
        }, status=404, error='batch_not_found')

        change = {'operation_id': 'http-scheduled', 'action': 'priority',
                  'priority': 'front', 'schedule_version': 0}
        self.http(CONTROL, change, origin=False, status=403, error='forbidden')
        self.http(CONTROL, dict(change, schedule_version='0'), status=400, error='bad_param')
        raised = self.http(CONTROL, change)
        self.assertEqual((raised['priority'], raised['schedule_version'],
                          raised['scheduled_at'], raised['queue_position']),
                         ('front', 1, future, None))
        self.http(CONTROL, change, status=409, error='version_conflict')
        moved = self.http(CONTROL, {
            'operation_id': 'http-scheduled', 'action': 'schedule',
            'scheduled_at': future, 'schedule_version': 1,
        })
        self.assertEqual((moved['scheduled_at'], moved['schedule_version'],
                          moved['queue_position']), (future, 2, None))
        cleared = self.http(CONTROL, {
            'operation_id': 'http-scheduled', 'action': 'schedule',
            'scheduled_at': None, 'schedule_version': 2,
        })
        self.assertEqual((cleared['scheduled_at'], cleared['schedule_version'],
                          cleared['queue_position']), (None, 3, 1))

        self.accept_preview('http-preview', (203,))
        self.http(CONTROL, {
            'operation_id': 'http-preview', 'action': 'priority',
            'priority': 'front', 'schedule_version': 0,
        }, status=400, error='bad_param')
        self.assertEqual(batch.get('http-preview')['schedule_version'], 0)
        self.http(BATCHES, request_for('http-public-preview', seeds=(204,),
                                      purpose='preview'),
                  status=400, error='bad_param')

    def test_real_http_worker_order_restart_and_scheduled_resume(self):
        interval = patch.object(batch_worker, '_INTERVAL', 0.05)
        interval.start()
        self.addCleanup(interval.stop)
        self.addCleanup(batch_worker.stop)
        self.addCleanup(self.api.release.set)

        def wait_for(check):
            deadline = time.monotonic() + 8
            while not check():
                if time.monotonic() >= deadline:
                    self.fail(f'Worker stalled: {batch.tray_summary()}')
                time.sleep(0.01)

        self.http(BATCHES, request_for('worker-low', seeds=(231,), priority='low'))
        self.http(BATCHES, request_for('worker-normal', seeds=(232,), priority='normal'))
        self.http(BATCHES, request_for('worker-high', seeds=(233,), priority='high'))
        future = iso_in(3600, 480)
        self.http(BATCHES, request_for('worker-future', seeds=(234,),
                                     priority='high', scheduled_at=future))
        self.accept_preview('worker-preview', (230,))

        batch_worker.start()
        wait_for(lambda: len(self.api.posts) == 1)
        self.assertEqual(self.posted_seeds(), [233])
        batch_worker.stop()
        self.finish_first()

        batch_worker.start()
        lead = [233]
        for expected_seed in (232, 231, 230):
            wait_for(lambda: len(self.api.posts) == len(lead) + 1)
            lead.append(expected_seed)
            self.assertEqual(self.posted_seeds(), lead)
            self.finish_first()
        self.assertEqual(self.summary('worker-future')['items'][0]['status'], 'accepted')
        self.assertIsNone(self.summary('worker-future')['queue_position'])

        cleared = self.http(CONTROL, {
            'operation_id': 'worker-future', 'action': 'schedule',
            'scheduled_at': None, 'schedule_version': 0,
        })
        self.assertEqual((cleared['schedule_version'], cleared['scheduled_at']), (1, None))
        wait_for(lambda: len(self.api.posts) == 5)
        self.assertEqual(self.posted_seeds(), lead + [234])
        self.assertEqual(len(self.api.posts), 5)


def resume_once():
    with ledger.admin():
        batch.recover()


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--resume-once':
        with schedule_clock(float(sys.argv[2])):
            resume_once()
        raise SystemExit(0)
    unittest.main()
