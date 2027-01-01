"""Exercise immutable work inputs through real batch handoff and dispatch."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_batch_ledger as ledger
from agentbridge import plugins, registry, sqlite_util
from agentbridge.services import batch, batch_ledger, batch_snapshot, draft, run_api


class SnapshotTests(unittest.TestCase):
    setUp = ledger.LedgerTests.setUp
    upstream = ledger.LedgerTests.upstream
    configure = ledger.LedgerTests.configure
    plan = ledger.LedgerTests.plan
    assertCode = ledger.LedgerTests.assertCode

    def read(self, result, position=0):
        with batch_ledger._ledger() as db:
            return batch_ledger.work_input(db, result['items'][position]['job_id'])

    def test_template_deltas_reopen_and_reuse_under_concurrent_writes(self):
        graph = json.loads(self.graph.read_text())
        graph['1']['_meta'] = {'title': 'x' * 50000}
        self.graph.write_text(json.dumps(graph))
        seeds = (1, '18446744073709551615')
        self.request['items'] = [dict(workflow='moss', params={'seed': s}) for s in seeds]
        with ThreadPoolExecutor(max_workers=3) as pool:
            results = list(pool.map(lambda i: ledger.call_as_admin(
                batch.accept, dict(self.request, operation_id=f'op{i}')), range(3)))
        with batch_ledger._ledger() as db:
            self.assertEqual(db.execute('SELECT count(DISTINCT template_id) FROM work_inputs').fetchone()[0], 1)
            self.assertEqual(db.execute('SELECT count(*) FROM work_objects WHERE length(body)>50000').fetchone()[0], 1)
            self.assertLess(db.execute('SELECT max(length(graph)) FROM snapshots').fetchone()[0], 500)
        first = self.read(results[0])
        self.assertFalse(batch_snapshot.template_changed(first))
        self.assertEqual(first['mode'], 'template')
        self.assertNotIn('_file', first['spec'])
        self.assertNotIn('api_file', first['spec'])
        self.assertNotIn('defaults', first['spec'])
        graph['1']['inputs']['text'] = 'replacement'
        self.graph.write_text(json.dumps(graph))
        self.assertTrue(batch_snapshot.template_changed(first))
        newer = self.read(batch.accept(dict(self.request, operation_id='new')))
        self.assertNotEqual(first['template_id'], newer['template_id'])
        self.graph.unlink()
        second = self.read(results[0], 1)
        self.assertEqual(second['graph']['1']['inputs']['seed'], int(seeds[1]))
        self.assertEqual(second['params']['seed'], seeds[1])
        # The fake upstream caps seeds at 999. The exact large value must still fail its preflight.
        self.assertEqual(batch.dispatch('op0')['counts'], {'submitted': 1, 'failed': 1})
        self.assertEqual(self.api.posts[0][2], first['graph'])

    def test_plan_template_digest_pins_variant_mapping_defaults_and_base_graph(self):
        spec = deepcopy(registry.get('moss'))
        graph = registry.load_graph(spec, {})
        digest = batch_snapshot.template_digest(spec, {}, graph)
        self.assertEqual(digest, batch_snapshot.template_digest(
            spec, {'seed': 999, 'caption': 'per-page'}, graph))
        self.assertNotEqual(digest, batch_snapshot.template_digest(
            dict(spec, defaults={**(spec.get('defaults') or {}), 'seed': 2}), {}, graph))
        mapped = deepcopy(spec)
        mapped['fields'][0]['node'] = '9'
        self.assertNotEqual(digest, batch_snapshot.template_digest(mapped, {}, graph))
        changed = deepcopy(graph)
        changed['1']['inputs']['text'] = 'after'
        self.assertNotEqual(digest, batch_snapshot.template_digest(spec, {}, changed))
        variant = dict(deepcopy(spec), api_variants={'main': 'moss.api.json', 'side': 'moss.api.json'},
                       variant_field='angle',
                       fields=[dict(key='angle', type='select', virtual=True)])
        self.assertNotEqual(batch_snapshot.template_digest(variant, {}, graph),
                            batch_snapshot.template_digest(variant, {'angle': 'side'}, graph))

    def test_dynamic_graph_deduplicates_without_rerunning_hooks(self):
        graph = {'7': {'class_type': 'Draw', 'inputs': {'seed': 42, 'text': 'side'}}}
        with patch.object(plugins, 'run_hooks', return_value={'graph': graph}) as hooks:
            first = self.plan(2)
            self.assertEqual(hooks.call_count, 2)
        prepared = run_api.prepare_graph(registry.get('moss'), graph, {'seed': 42})
        self.graph.unlink()
        self.request['items'] = self.request['items'][:1]
        second = batch.accept_prepared(dict(self.request, operation_id='prepared'), prepared)
        expected = self.read(first)
        self.assertEqual(expected['mode'], 'graph')
        self.assertEqual(expected['template_id'], expected['graph_hash'])
        self.assertEqual(self.read(second)['template_id'], expected['template_id'])
        self.assertEqual(self.read(first, 1)['graph'], graph)
        self.assertEqual(batch.dispatch('op1')['counts'], {'submitted': 2})
        self.assertEqual(self.api.posts[0][2], graph)

    def test_variant_mapping_and_internal_reseed_without_registered_graph(self):
        spec = registry.get('moss')
        spec.update(api_variants={'side': 'moss.api.json'}, variant_field='angle', negative_slot='other')
        spec['fields'][0].update(node='8', label='Noise', targets={'side': {'node': '1'}})
        spec['fields'].extend([dict(key='angle', type='select', virtual=True),
                               dict(key='inactive', variants=['front'], type='text')])
        self.request['items'][0]['params']['angle'] = 'side'
        original = self.read(batch.accept(self.request))
        self.assertEqual(original['spec']['variant'], 'side')
        self.assertEqual(original['spec']['negative_slot'], 'other')
        self.assertEqual(original['spec']['fields'][0], dict(key='seed', label='Noise', type='seed',
                                                            node='1', input='seed'))
        self.assertNotIn('inactive', registry.field_map(original['spec']))
        self.graph.unlink()
        prepared = dict(frozen_spec=original['spec'], frozen_template_id=original['template_id'],
                        graph=deepcopy(original['graph']), params={'seed': 2}, submitted=False)
        prepared['graph']['1']['inputs']['seed'] = 2
        newer = self.read(batch.accept_prepared(dict(self.request, operation_id='reseed'), prepared))
        self.assertEqual(newer['template_id'], original['template_id'])
        self.assertEqual(newer['spec'], original['spec'])
        self.assertEqual(newer['graph']['1']['inputs']['seed'], 2)
        self.assertEqual(original['graph']['1']['inputs']['seed'], 101)

    def test_draft_links_only_for_exact_revision_and_workflow(self):
        ref = dict(scope='library', resource_id='r1', version='v2')
        entry = dict(name='moss', active=False, strength=0.123456789, clipStrength=0)
        groups = {'look': {'stack': [entry, entry]},
                  'side': dict(stack=[dict(entry, active=True, version='r1')], active=False,
                               stage='moss', order=0, version='archive-1', future={'origin': 'a'})}
        content = dict(workflow='moss', materials=[dict(ref, location='omit')], references=[],
                       selected={'recipe_id': 'look', 'version': 'v2', 'scope': 'library'},
                       loraDrafts=groups, params={'seed': 88}, extension='omit')
        document = draft.save(dict(draft_id='d1', revision=0, format_version=1, content=content))
        self.request['revision'] = document['revision']
        first = batch.accept(self.request)
        draft.save(dict(document, content=dict(content, workflow='elsewhere')))
        for rev in (1, 2):
            other = batch.accept(dict(self.request, operation_id=f'mismatch{rev}', revision=rev))
            self.assertEqual(self.read(other)['draft'], {})
        self.assertEqual(batch.accept(self.request), first)
        original = self.read(first)
        self.assertEqual(original['draft'], dict(materials=[ref], references=[], loraDrafts=groups,
                                                 selected=content['selected']))
        with batch_ledger._ledger() as db:
            row = db.execute("SELECT identity,version FROM work_links WHERE job_id=? AND kind='resource' "
                             "AND scope='library'", (first['items'][0]['job_id'],)).fetchone()
            self.assertEqual(tuple(row), ('r1', 'v2'))
        prepared = run_api.prepare_submission('moss', {'seed': 1})
        prepared['frozen_draft'] = original['draft']
        copied = batch.accept_prepared(dict(self.request, operation_id='retry'), prepared)
        self.assertEqual(self.read(copied)['draft'], original['draft'])

    def test_gateway_cannot_capture_or_read_drafts(self):
        with batch_ledger._ledger() as db, plugins.request_context(None, None), batch.gateway_access('batch.accept'):
            with patch.object(draft, 'get') as read:
                result = batch.accept(self.request)
                read.assert_not_called()
            self.assertCode('forbidden', batch_ledger.work_input, db, result['items'][0]['job_id'])
        self.assertEqual(self.read(result)['draft'], {})

    def test_v1_full_graph_recovers_without_template(self):
        graph = {'1': {'class_type': 'Draw', 'inputs': {'seed': 55, 'text': 'legacy'}}}
        raw = batch_ledger._encode(graph)
        request = batch_ledger._encode(self.request)
        with batch_ledger._ledger() as db:
            db.executescript('''DROP TABLE work_inputs; DROP TABLE work_objects;
                                DROP TABLE batch_drafts; PRAGMA user_version=1;''')
            db.execute('INSERT INTO batches VALUES(?,?,?,?,?,?,?,?,?)',
                       ('op1', 'b1', 'local', self.api.url, 0, 0, 0, hashlib.sha256(request).hexdigest(), request.decode()))
            db.execute('INSERT INTO jobs(job_id, operation_id, position, workflow, graph_hash) VALUES(?,?,?,?,?)',
                       ('j1', 'op1', 0, 'moss', hashlib.sha256(raw).hexdigest()))
            db.execute('INSERT INTO snapshots VALUES(?,?,?)', ('j1', '{"seed":55}', raw.decode()))
        sqlite_util.forget_schema(self.path)
        self.graph.unlink()
        work = self.read(batch.accept(self.request))
        self.assertEqual(work['mode'], 'legacy')
        self.assertEqual(work['graph'], graph)
        self.assertEqual(work['params'], {'seed': 55})
        self.assertEqual(work['spec'], {'id': 'moss', 'fields': []})
        self.assertEqual(batch.recover()[0]['status'], 'submitted')
        self.assertEqual(self.api.posts[0][2], graph)

    def test_damaged_template_never_sends(self):
        self.plan(1)
        with batch_ledger._ledger() as db:
            db.execute("UPDATE work_objects SET body='{}' WHERE object_id IN (SELECT template_id FROM work_inputs)")
        self.assertEqual(batch.dispatch('op1')['blocked'], 'ledger_error')
        self.assertCode('ledger_error', batch.accept, dict(self.request, operation_id='blocked'))
        self.assertCode('batch_not_found', batch.get, 'blocked')
        self.assertEqual(self.api.posts, [])

    def test_values_equal_in_python_are_distinct_in_snapshot(self):
        graph = json.loads(self.graph.read_text())
        graph['1']['inputs']['seed'] = 1.0
        self.graph.write_text(json.dumps(graph))
        first = self.read(self.plan(1))
        self.assertIs(type(first['graph']['1']['inputs']['seed']), int)
        with batch_ledger._ledger() as db:
            db.execute("UPDATE snapshots SET graph='{}'")
        self.assertEqual(batch.dispatch('op1')['blocked'], 'stale_preview')
        self.assertEqual(self.api.posts, [])

    def test_failed_write_preserves_pending_upload_and_retry_is_idempotent(self):
        calls = []

        def prepare(db, url, digest):
            calls.append(url)
            self.assertFalse(db.in_transaction)
            db.execute("INSERT OR IGNORE INTO relay_uploads VALUES('op1',?,'{}','ref')", (digest,))
            return run_api.prepare_submission('moss', {'seed': 88})

        with batch_ledger._ledger() as db:
            db.execute("""CREATE TRIGGER reject_index BEFORE INSERT ON work_records
                          BEGIN SELECT RAISE(ABORT, 'full'); END""")
            self.assertCode('ledger_error', batch.accept_prepared, self.request, prepare)
            for table in ('batches', 'jobs', 'snapshots', 'work_inputs', 'work_objects', 'work_links'):
                self.assertEqual(db.execute('SELECT count(*) FROM ' + table).fetchone()[0], 0)
            self.assertCode('operation_conflict', batch.accept, self.request)
            self.assertCode('operation_conflict', batch.accept_prepared, dict(self.request, revision=4), prepare)
            db.execute('DROP TRIGGER reject_index')
            accepted = batch.accept_prepared(self.request, prepare)
            self.assertEqual(batch.accept_prepared(self.request, prepare), accepted)
            self.assertEqual(calls, [self.api.url, self.api.url])
            self.assertEqual(db.execute('SELECT count(*) FROM relay_uploads').fetchone()[0], 0)

    def test_public_origin_is_rejected(self):
        self.request['items'][0]['origin'] = {'job_id': 'spoof'}
        self.assertCode('bad_param', batch.accept, self.request)
        self.assertEqual(batch.recent(), [])


if __name__ == '__main__':
    unittest.main()
