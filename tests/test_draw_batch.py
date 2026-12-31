"""Freeze actual draws through the batch, work history and relay routes."""
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_studio_works as history
from agentbridge import plugins
from agentbridge.services import batch, batch_ledger, draft


class DrawBatchTests(unittest.TestCase):
    upstream = history.WorkTests.upstream
    configure = history.WorkTests.configure
    http = history.WorkTests.http
    detail = history.WorkTests.detail
    install = history.WorkTests.install

    def setUp(self):
        history.WorkTests.setUp(self)
        sample = self.request['items'][0].pop('draw')
        entries = [dict(sample['items'][0], provider='extractor', position=i, text=f'ink {i}',
                        entry_id=f's{i}', resource=dict(history.RESOURCE, version=f'v{i}'),
                        recipe=dict(history.RECIPE, version=f'v{i}'), snapshot={'caption': f'ink {i}'})
                   for i in range(2)]
        self.draw = dict(sample, count=2, strategy_provider='extractor', items=entries)
        self.request['items'] = [dict(workflow='moss', params=dict(seed=101+i, caption=entry['text']))
                                 for i, entry in enumerate(entries)]

    def save(self):
        saved = self.http('/api/draft', dict(draft_id='d1', revision=0, format_version=1,
                          content=dict(workflow='moss', draw=self.draw)))
        self.request['revision'] = saved['revision']
        return saved

    def test_draft_rows_survive_revision_change_and_failure_replay(self):
        saved = self.save()
        first = self.http('/api/batches', self.request)
        self.http('/api/draft', dict(saved, content={'workflow': 'moss'}))
        with patch.object(draft, 'get', side_effect=AssertionError):
            self.assertEqual(self.http('/api/batches', self.request), first)
            for job, entry in zip(first['items'], self.draw['items'], strict=True):
                expected = dict(self.draw, items=[entry])
                self.assertEqual(self.detail(job['job_id'])['draw'], expected)
                for key in ('resource', 'recipe'):
                    page = self.http(history.WORKS, {'action': 'list', key: entry[key]})
                    self.assertEqual([row['job_id'] for row in page['items']], [job['job_id']])
            batch.dispatch('op1')
            row = self.api.pending.pop()
            self.api.history[row[1]] = history.ledger.history(row, 'error')
            self.assertEqual(batch.reconcile('op1')['items'][1]['status'], 'failed')
            retry = dict(action='retry', job_id=job['job_id'], operation_id='retry', target='local', confirm=True)
            child = self.http(history.RELAY, retry)['items'][0]
            self.assertEqual(self.detail(child['job_id'])['draw'], expected)
            batch.dispatch('retry')
            self.assertEqual(self.api.posts[-1][2], self.api.posts[1][2])

    def test_explicit_row_wins_and_single_draw_can_supply_a_batch(self):
        self.save()
        single = dict(self.draw, count=1, items=[dict(self.draw['items'][0], text='chosen')])
        self.request['items'][1]['draw'] = single
        jobs = self.http('/api/batches', self.request)['items']
        self.assertEqual(self.detail(jobs[1]['job_id'])['draw'], single)
        self.assertEqual(batch.get('op1', include_inputs=True)['request'], self.request)
        stale = dict(self.request, operation_id='stale', revision=3)
        self.assertEqual(self.detail(batch.accept(stale)['items'][0]['job_id'])['draw'], {})

    def test_gateway_supplies_result_without_reading_a_draft(self):
        for item in self.request['items']:
            item['draw'] = self.draw
        with plugins.request_context(None, None), batch.gateway_access('batch.accept'):
            with patch.object(draft, 'get', side_effect=AssertionError):
                jobs = batch.accept(self.request)['items']
        for job, entry in zip(jobs, self.draw['items'], strict=True):
            self.assertEqual(self.detail(job['job_id'])['draw'], dict(self.draw, items=[entry]))

    def test_reindex_uses_frozen_draft_and_presliced_explicit_fields(self):
        self.save()
        first, second = self.draw['items']
        extra = dict(second, field='outfit', entry_id='extra', text='linen')
        explicit = dict(self.draw, items=[second, extra])
        self.request['items'][1]['draw'] = explicit
        jobs = batch.accept(self.request)['items']
        self.assertEqual(self.detail(jobs[1]['job_id'])['draw'], explicit)
        with batch_ledger._ledger() as db:
            db.execute('DELETE FROM work_links')
            db.execute('DELETE FROM work_records')
        for job, entry in zip(jobs, (first, second), strict=True):
            page = self.http(history.WORKS, dict(action='list', resource=entry['resource']))
            self.assertEqual([row['job_id'] for row in page['items']], [job['job_id']])

    def test_reject_unresolved_or_incomplete_draw_before_handoff(self):
        contract = json.loads((history.ROOT / 'docs/contracts-v1.json').read_text('utf-8'))['draw']
        for invalid in (contract['request'], dict(self.draw, items=self.draw['items'][:1]),
                        dict(self.draw, items=self.draw['items'][1:] * 2),
                        dict(self.draw, items=[dict(self.draw['items'][1], resource=None)]),
                        dict(self.draw, items=[dict(self.draw['items'][1], position=True)])):
            self.request['items'][1]['draw'] = invalid
            self.http('/api/batches', self.request, status=400, error='bad_param')
        self.http('/api/batches?operation_id=op1', status=404, error='batch_not_found')
        self.assertFalse(self.api.calls)


if __name__ == '__main__':
    unittest.main()
