"""Trusted adapter handoff, local summaries and deferred cancellation."""
from copy import deepcopy
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_batch_ledger as ledger
from agentbridge import plugins, registry
from agentbridge.services import batch, run_api


class PreparedTests(unittest.TestCase):
    setUp = ledger.LedgerTests.setUp
    upstream = ledger.LedgerTests.upstream
    configure = ledger.LedgerTests.configure
    plan = ledger.LedgerTests.plan
    assertCode = ledger.LedgerTests.assertCode

    def test_prepared_graph_is_frozen_once_and_reconciled(self):
        self.request['items'][0].update(params={'seed': -1}, scene={'view': 'side'})
        graph = {'7': {'class_type': 'Draw', 'inputs': {'seed': 42, 'text': 'side'}}}
        prepared = run_api.prepare_graph(registry.get('moss'), deepcopy(graph), {'seed': 42})
        with run_api.BatchClient(self.api.url) as client:
            run_api._preflight(prepared['graph'], client=client)
        self.graph.unlink()
        calls = self.api.calls.copy()
        with patch.object(plugins, 'run_hooks', wraps=plugins.run_hooks) as hooks:
            first = batch.accept_prepared(self.request, prepared)
            prepared['graph']['7']['inputs']['seed'] = 43
            prepared['params']['seed'] = 43
            self.assertEqual(batch.accept_prepared(self.request, prepared), first)
            self.assertEqual(first['progress'], {'total': 1, 'done': 0})
            self.assertEqual(self.api.calls, calls)
            details = batch.get('op1', include_inputs=True)
            self.assertEqual(details['request'], self.request)
            self.assertEqual(details['items'][0]['params'], {'seed': 42})
            changed = deepcopy(self.request)
            changed['items'][0]['scene']['view'] = 'front'
            self.assertCode('operation_conflict', batch.accept_prepared, changed, prepared)
            self.api.drop.add(1)
            lost = batch.dispatch('op1')
            self.assertEqual(lost['status'], 'receipt_unknown')
            self.assertEqual(batch.accept_prepared(self.request, prepared), lost)
            self.assertEqual(batch.recent(0), [lost])
            self.assertEqual(batch.recover()[0]['items'][0]['prompt_id'], 'p1')
            self.assertEqual(len(self.api.posts), 1)
            self.assertEqual(self.api.posts[0][2], graph)
            hooks.assert_not_called()

    def test_prepared_submission_permissions_and_instance_binding(self):
        prepared = run_api.prepare_submission('moss', {'seed': 101})
        with run_api.BatchClient(self.api.url) as client:
            run_api._preflight(prepared['graph'], client=client)
        with plugins.request_context('viewer', '127.0.0.1'):
            self.assertCode('forbidden', batch.accept_prepared, self.request, prepared)
            self.assertCode('forbidden', batch.recent)
        other = self.upstream()
        self.configure('other', other)
        self.assertCode('target_changed', batch.accept_prepared, self.request, prepared)
        self.configure()
        first = batch.accept_prepared(self.request, prepared)
        self.configure(url=other.url)
        self.assertEqual(batch.accept_prepared(self.request, prepared), first)
        self.assertEqual(batch.dispatch('op1')['blocked'], 'target_changed')
        self.assertEqual(other.calls, [])
        self.configure()
        self.assertEqual(batch.dispatch('op1')['status'], 'submitted')
        self.assertEqual(self.api.posts[0][2], prepared['graph'])

    def test_invalid_prepared_and_public_graph_injection(self):
        prepared = run_api.prepare_submission('moss', {'seed': 101})
        for field in ('graph', 'prepared'):
            self.assertCode('bad_param', batch.accept, dict(self.request, **{field: {}}))
            item = dict(self.request['items'][0], **{field: {}})
            self.assertCode('bad_param', batch.accept, dict(self.request, items=[item]))
        for invalid in (None, {}, dict(prepared, spec={'id': 'other'}), dict(prepared, params=[]),
                        dict(prepared, submitted=True), dict(prepared, params={'seed': float('nan')})):
            self.assertCode('bad_param', batch.accept_prepared, self.request, invalid)
        for graph in (None, [], {}, {'1': {}}, {'1': {'class_type': ' ', 'inputs': {}}}):
            self.assertCode('workflow_invalid', batch.accept_prepared, self.request, dict(prepared, graph=graph))
        self.assertCode('bad_param', batch.accept_prepared, dict(self.request, items=self.request['items'] * 2), prepared)
        bare = dict(operation_id='op1', target='local', items=self.request['items'])
        self.assertCode('bad_param', batch.accept_prepared, bare, prepared)
        self.assertEqual(batch.recent(), [])
        self.assertEqual(self.api.calls, [])

    def test_recent_includes_older_unfinished_and_counts_terminal_states(self):
        self.plan(1)
        paused = batch.pause('op1')
        batch.accept(dict(self.request, operation_id='op2'))
        oldest_finished = batch.cancel('op2', defer=True)
        self.request['operation_id'] = 'op3'
        self.plan(3)
        batch.dispatch('op3')
        self.api.history = {row[1]: ledger.history(row, status) for row, status in
                            zip(self.api.pending, ('success', 'error', 'cancelled'), strict=True)}
        self.api.pending.clear()
        finished = batch.reconcile('op3')
        self.assertEqual(finished['progress'], {'total': 3, 'done': 3})
        latest = batch.accept(dict(self.request, operation_id='op4'))
        self.assertEqual(batch.recent(), [latest, finished, oldest_finished, paused])
        self.assertEqual(batch.recent(2), [latest, finished, paused])
        self.assertEqual(batch.recent(0), [latest, paused])
        for limit in (True, -1, 101, '10'):
            self.assertCode('bad_param', batch.recent, limit)

    def test_deferred_cancel_registers_without_upstream_io(self):
        self.plan(2)
        batch.dispatch('op1', limit=1)
        calls = self.api.calls.copy()
        state = batch.cancel('op1', defer=True)
        self.assertEqual(state['status'], 'cancel_requested')
        self.assertEqual(state['progress'], {'total': 2, 'done': 1})
        self.assertEqual(batch.cancel('op1', defer=True), state)
        self.assertEqual(self.api.calls, calls)
        self.assertEqual(batch.recover()[0]['counts'], {'cancelled': 2})
        self.assertEqual(self.api.calls.count('/api/jobs/p1/cancel'), 1)
        self.assertEqual(len(self.api.posts), 1)
        self.assertEqual(batch.recent(0), [])


if __name__ == '__main__':
    unittest.main()
