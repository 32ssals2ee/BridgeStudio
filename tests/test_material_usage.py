"""Independent checks for on-demand material usage in work history."""
from contextlib import closing
from copy import deepcopy
import json
from pathlib import Path
import sqlite3
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tests'))
import test_batch_http as host
import test_batch_ledger as ledger
import test_manual_work_references as references
from agentbridge import config, plugins, sqlite_util
from agentbridge.services import batch_ledger, run_api

WORKS = '/api/studio/works'
MATERIAL = dict(scope='material', resource_id='asset-m1', version='sha256:111')
MATERIAL_V2 = dict(scope='material', resource_id='asset-m1', version='sha256:222')
RECIPE = dict(scope='style', recipe_id='recipe-1', version='recipe-r1')


class MaterialUsageTests(unittest.TestCase):
    upstream = ledger.LedgerTests.upstream
    configure = ledger.LedgerTests.configure
    http = host.BatchHTTPTests.http
    add_plugin = references.ManualWorkReferenceTests.add_plugin
    draft_batch = references.ManualWorkReferenceTests.draft_batch
    finish = references.ManualWorkReferenceTests.finish

    def setUp(self):
        references.ManualWorkReferenceTests.setUp(self)
        self.target, self.url = run_api.submission_target()
        self.ledger_path = config.global_state_root() / 'batches' / 'ledger.sqlite3'

    def usage(self, **http):
        return self.http(WORKS, dict(action='usage'), **http)

    def seed(self, operation, created, jobs, *, target=None, url=None):
        """Add raw persisted rows after the real schema is installed by the host."""
        with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
            db.execute(
                '''INSERT INTO batches(operation_id,batch_id,target,url,created,paused,
                       cancel_requested,request_hash,request) VALUES(?,?,?,?,?,0,0,?,?)''',
                (operation, 'batch-' + operation, target or self.target, url or self.url,
                 created, 'hash-' + operation, '{}'),
            )
            for position, job in enumerate(jobs):
                job_id = job.get('job_id', f'{operation}-j{position}')
                db.execute(
                    '''INSERT INTO jobs(job_id,operation_id,position,workflow,status,outputs,graph_hash)
                       VALUES(?,?,?,?,?,?,?)''',
                    (job_id, operation, position, job.get('workflow', 'moss'),
                     job.get('status', 'completed'), '[]', ''),
                )
                if 'source' in job:
                    body = job['source']
                    stored = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
                    db.execute('INSERT INTO work_sources VALUES(?,?)', (job_id, stored))
                for link in job.get('links', ()):
                    kind, scope, identity = link[:3]
                    version = link[3] if len(link) > 3 else 'v1'
                    db.execute('INSERT OR IGNORE INTO work_links VALUES(?,?,?,?,?)',
                               (job_id, kind, scope, identity, version))

    def keyed(self, result):
        return {(item['kind'], item['scope'], item['name']): item for item in result['items']}

    def ledger_state(self):
        with closing(sqlite3.connect(self.ledger_path)) as db:
            schema = db.execute('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').fetchall()
            rows = db.execute('SELECT * FROM work_links ORDER BY job_id,kind,scope,identity,version').fetchall()
        stat = self.ledger_path.stat()
        return schema, rows, stat.st_size, stat.st_mtime_ns

    def test_usage_requires_local_admin_rejects_extras_and_does_not_create_a_ledger(self):
        self.assertFalse(self.ledger_path.exists())
        for body in (
            dict(action='usage', limit=1),
            dict(action='usage', target=self.target),
            dict(action='usage', cursor=None),
        ):
            self.http(WORKS, body, status=400, error='bad_param')
        self.http(WORKS, dict(action='usage'), role='viewer', status=403, error='forbidden')
        self.host.peer = host.LAN
        try:
            self.http(WORKS, dict(action='usage'), status=403, error='forbidden')
        finally:
            self.host.peer = host.LOCAL
        self.assertEqual(self.usage(), dict(target=self.target, items=[], partial=False, jobs=0))
        self.assertFalse(self.ledger_path.exists())

    def test_real_work_records_only_active_executed_lora_and_dedupes_material_versions(self):
        requested = [dict(name='a.safetensors', strength=0.1, clipStrength=0.2, active=True)]
        actual = [
            dict(name='a.safetensors', strength=0.9, clipStrength=0.2, active=True),
            dict(name='off.safetensors', strength=0.5, clipStrength=0.1, active=False),
        ]
        spec_path = self.graph.parent / 'moss.json'
        spec = json.loads(spec_path.read_text(encoding='utf8'))
        spec['fields'].extend([
            dict(key='lora', type='loras', node='2', input='loras'),
            dict(key='base_model', type='text', node='3', input='ckpt_name'),
        ])
        spec_path.write_text(json.dumps(spec), encoding='utf8')
        graph = json.loads(self.graph.read_text(encoding='utf8'))
        graph['2'] = dict(
            class_type='Lora Loader (LoraManager)',
            inputs=dict(loras=dict(__value__=requested)),
        )
        graph['3'] = dict(class_type='CheckpointLoaderSimple', inputs=dict(ckpt_name='base.safetensors'))
        self.graph.write_text(json.dumps(graph), encoding='utf8')
        original_hooks = plugins.run_hooks

        def use_actual_stack(name, payload):
            if name != 'before_run':
                return original_hooks(name, payload)
            changed = deepcopy(payload['graph'])
            changed['2']['inputs']['loras'] = dict(__value__=deepcopy(actual))
            return dict(payload, graph=changed)

        info = {
            'Draw': {'input': {}},
            'Lora Loader (LoraManager)': {'input': {}},
            'CheckpointLoaderSimple': {'input': {}},
        }
        with patch.object(ledger.ComfyClient, 'object_info_for', return_value=info):
            with patch.object(plugins, 'run_hooks', side_effect=use_actual_stack):
                self.draft_batch(
                    'usage-real-lora',
                    dict(seed=61, caption='实际执行记录', lora=requested),
                    materials=[MATERIAL, MATERIAL_V2],
                    recipe=RECIPE,
                )
            job_id = self.finish('usage-real-lora')['items'][0]['job_id']

        before = self.ledger_state()
        result = self.usage()
        self.assertEqual(result['target'], self.target)
        self.assertEqual(result['jobs'], 1)
        self.assertIs(result['partial'], False)
        items = self.keyed(result)
        self.assertEqual(set(items), {('lora', '', 'a.safetensors'), ('resource', 'material', 'asset-m1')})
        for item in items.values():
            self.assertEqual(item['uses'], 1)
            self.assertEqual(len(item['jobs']), 1)
            self.assertEqual(item['jobs'][0]['job_id'], job_id)
            self.assertEqual(item['jobs'][0]['workflow'], 'moss')
            self.assertEqual(item['last_used'], item['jobs'][0]['created'])
        self.assertEqual(self.ledger_state(), before, 'usage must not alter schema, links or ledger bytes/mtime')

    def test_usage_includes_only_completed_jobs_for_current_target_and_url(self):
        self.seed('filter-ok-a', 100, [dict(
            job_id='ok-a', source={}, links=[('resource', 'material', 'current-asset', 'v1')])])
        for operation, created, status in (
            ('filter-failed', 101, 'failed'),
            ('filter-cancelled', 102, 'cancelled'),
            ('filter-running', 103, 'running'),
        ):
            self.seed(operation, created, [dict(
                status=status, source={}, links=[('resource', 'material', status + '-asset', 'v1')])])
        self.seed('filter-wrong-url', 104, [dict(source={}, links=[
            ('resource', 'material', 'wrong-url-asset', 'v1')])], url='http://127.0.0.1:65534')
        self.seed('filter-wrong-target', 105, [dict(source={}, links=[
            ('resource', 'material', 'wrong-target-asset', 'v1')])], target='other')
        self.seed('filter-ok-b', 106, [dict(
            job_id='ok-b', workflow='moss', source={},
            links=[('resource', 'material', 'current-asset', 'v2')])])
        self.seed('filter-ok-empty', 107, [dict(job_id='ok-empty', workflow='moss', source={})])

        result = self.usage()
        self.assertEqual(result['jobs'], 3)
        self.assertIs(result['partial'], False)
        self.assertEqual(set(self.keyed(result)), {('resource', 'material', 'current-asset')})
        item = self.keyed(result)[('resource', 'material', 'current-asset')]
        self.assertEqual(item['uses'], 2)
        self.assertEqual(item['last_used'], 106)
        self.assertEqual([job['job_id'] for job in item['jobs']], ['ok-b', 'ok-a'])
        self.assertEqual([job['created'] for job in item['jobs']], [106, 100])

    def test_recent_window_uses_only_the_newest_sixteen_batches(self):
        for index in range(17):
            self.seed(f'window-{index:02}', 1000 + index, [dict(
                job_id=f'window-job-{index:02}', source={},
                links=[('resource', 'material', 'window-asset', 'v1')])])
        result = self.usage()
        self.assertEqual(result['jobs'], 16)
        item = self.keyed(result)[('resource', 'material', 'window-asset')]
        self.assertEqual(item['uses'], 16)
        self.assertEqual(item['last_used'], 1016)
        self.assertEqual(
            [job['job_id'] for job in item['jobs']],
            ['window-job-16', 'window-job-15', 'window-job-14'],
        )
        self.assertEqual([job['created'] for job in item['jobs']], [1016, 1015, 1014])

    def test_sixty_four_job_cap_excludes_older_tail_but_keeps_full_use_count(self):
        older = [dict(job_id=f'older-{index:02}', source={},
                      links=[('resource', 'material', 'many-asset', 'old-v')])
                 for index in range(33)]
        older[-1]['links'].append(('resource', 'material', 'tail-excluded', 'v1'))
        newer = [dict(job_id=f'newer-{index:02}', source={},
                      links=[('resource', 'material', 'many-asset', 'new-v')])
                 for index in range(32)]
        self.seed('jobs-older', 1100, older)
        self.seed('jobs-newer', 1101, newer)
        result = self.usage()
        self.assertEqual(result['jobs'], 64)
        self.assertEqual(set(self.keyed(result)), {('resource', 'material', 'many-asset')})
        item = self.keyed(result)[('resource', 'material', 'many-asset')]
        self.assertEqual(item['uses'], 64)
        self.assertEqual(item['last_used'], 1101)
        self.assertEqual([job['job_id'] for job in item['jobs']], ['newer-00', 'newer-01', 'newer-02'])

    def test_item_keeps_total_uses_but_only_three_recent_job_details(self):
        for index in range(4):
            self.seed(f'detail-{index}', 1200 + index, [dict(
                job_id=f'detail-job-{index}', source={},
                links=[('resource', 'material', 'detail-asset', 'v1')])])
        result = self.usage()
        self.assertEqual(result['jobs'], 4)
        item = self.keyed(result)[('resource', 'material', 'detail-asset')]
        self.assertEqual(item['uses'], 4)
        self.assertEqual(item['last_used'], 1203)
        self.assertEqual(
            [(job['job_id'], job['created']) for job in item['jobs']],
            [('detail-job-3', 1203), ('detail-job-2', 1202), ('detail-job-1', 1201)],
        )

    def test_twelve_item_cap_is_per_kind_and_keeps_other_kinds(self):
        links = [
            ('character', 'creative', 'actor-a', 'rev1'),
            ('character', 'creative', 'actor-a', 'rev2'),
            ('wardrobe', 'actor-a', 'set-a', 'rev1'),
        ]
        links += [('resource', 'material', f'r{index:02}', 'v1') for index in range(13)]
        source = {
            'nodes': {
                '1': {'loras': [{'name': 'folder\\style.safetensors', 'active': True},
                                {'name': 'off.safetensors', 'active': False}]},
                '2': {'loras': [{'name': 'folder/style.safetensors', 'active': True}]},
            },
            'project': [{'source': {'actorId': 'actor-a', 'rev': 1, 'look': {'setId': 'set-a'}}}],
        }
        self.seed('cap-mixed', 1300, [dict(job_id='cap-job', source=source, links=links)])
        result = self.usage()
        self.assertIs(result['partial'], True)
        self.assertEqual(result['jobs'], 1)
        kinds = [item['kind'] for item in result['items']]
        self.assertEqual(kinds.count('lora'), 1)
        self.assertEqual(kinds.count('character'), 1)
        self.assertEqual(kinds.count('wardrobe'), 1)
        self.assertEqual(kinds.count('resource'), 12)
        items = self.keyed(result)
        self.assertIn(('lora', '', 'folder/style.safetensors'), items)
        self.assertNotIn(('lora', '', 'off.safetensors'), items)
        self.assertEqual(items[('character', 'creative', 'actor-a')]['uses'], 1)
        self.assertEqual(items[('wardrobe', 'actor-a', 'set-a')]['uses'], 1)
        for (kind, _, _), item in items.items():
            if kind == 'resource':
                self.assertEqual(item['uses'], 1)

    def test_shared_private_wardrobe_and_cross_version_sources_are_distinct_and_deduped(self):
        shared_private = {
            'nodes': {
                '1': {'loras': [{'name': 'style.safetensors', 'active': True},
                                {'name': 'style.safetensors', 'active': True}]},
                '2': {'loras': [{'name': 'style.safetensors', 'active': True}]},
            },
            'project': [
                {'source': {'actorId': 'actor-a', 'rev': 1,
                            'look': {'scope': 'shared', 'setId': 'set-shared'}}},
                {'source': {'actorId': 'actor-a', 'rev': 2, 'look': {'setId': 'set-shared'}}},
            ],
        }
        self.seed('mix-a', 1400, [dict(job_id='mix-a-job', source=shared_private, links=[
            ('character', 'creative', 'actor-a', 'rev1'),
            ('character', 'creative', 'actor-a', 'rev2'),
            ('wardrobe', 'actor-a', 'set-shared', 'rev1'),
            ('wardrobe', 'actor-a', 'set-shared', 'rev2'),
            ('resource', 'material', 'asset-x', 'v1'),
            ('resource', 'material', 'asset-x', 'v2'),
            ('recipe', 'style', 'not-a-material', 'v1'),
            ('extracted', 'material', 'receipt-only', 'v1'),
        ])])
        self.seed('mix-b', 1410, [dict(job_id='mix-b-job', source={
            'nodes': {'1': {'loras': [{'name': 'style.safetensors', 'active': True}]}},
            'project': [{'source': {'actorId': 'actor-b', 'rev': 3,
                                    'look': {'scope': 'shared', 'setId': 'set-shared'}}}],
        }, links=[
            ('character', 'creative', 'actor-a', 'rev3'),
            ('wardrobe', 'actor-b', 'set-shared', 'rev3'),
            ('resource', 'material', 'asset-x', 'v3'),
        ])])
        self.seed('mix-c', 1420, [dict(job_id='mix-c-job', source={
            'project': [{'source': {'actorId': 'actor-b', 'rev': 4, 'look': {'setId': 'set-shared'}}}],
        }, links=[('wardrobe', 'actor-b', 'set-shared', 'rev4')])])

        result = self.usage()
        self.assertIs(result['partial'], False)
        self.assertEqual(result['jobs'], 3)
        items = self.keyed(result)
        self.assertEqual(set(items), {
            ('lora', '', 'style.safetensors'),
            ('character', 'creative', 'actor-a'),
            ('wardrobe', '', 'set-shared'),
            ('wardrobe', 'actor-a', 'set-shared'),
            ('wardrobe', 'actor-b', 'set-shared'),
            ('resource', 'material', 'asset-x'),
        })
        self.assertEqual(items[('lora', '', 'style.safetensors')]['uses'], 2)
        self.assertEqual(items[('character', 'creative', 'actor-a')]['uses'], 2)
        self.assertEqual(items[('wardrobe', '', 'set-shared')]['uses'], 2)
        self.assertEqual(items[('wardrobe', 'actor-a', 'set-shared')]['uses'], 1)
        self.assertEqual(items[('wardrobe', 'actor-b', 'set-shared')]['uses'], 1)
        self.assertEqual(items[('resource', 'material', 'asset-x')]['uses'], 2)
        shared = items[('wardrobe', '', 'set-shared')]
        self.assertEqual([job['job_id'] for job in shared['jobs']], ['mix-b-job', 'mix-a-job'])
        self.assertEqual(shared['last_used'], 1410)

    def test_missing_source_row_with_links_is_partial_but_still_uses_links(self):
        self.seed('missing-source', 1500, [dict(
            job_id='missing-source-job', links=[('resource', 'material', 'link-only', 'v1')])])
        result = self.usage()
        self.assertEqual(result['jobs'], 1)
        self.assertIs(result['partial'], True)
        self.assertEqual(set(self.keyed(result)), {('resource', 'material', 'link-only')})
        self.assertEqual(self.keyed(result)[('resource', 'material', 'link-only')]['uses'], 1)

    def test_source_body_boundary_65536_is_parsed(self):
        body = {'nodes': {'1': {'loras': [{'name': 'boundary.safetensors', 'active': True}]}}}
        core = json.dumps(body, ensure_ascii=False, separators=(',', ':'))
        raw = core + ' ' * (65536 - len(core.encode('utf8')))
        self.assertEqual(len(raw.encode('utf8')), 65536)
        self.seed('size-ok', 1600, [dict(
            job_id='size-ok-job', source=raw,
            links=[('resource', 'material', 'boundary-link', 'v1')])])
        result = self.usage()
        self.assertIs(result['partial'], False)
        self.assertEqual(set(self.keyed(result)), {
            ('lora', '', 'boundary.safetensors'), ('resource', 'material', 'boundary-link')})

    def test_oversize_and_malformed_bodies_are_partial_and_still_count_links(self):
        body = {'nodes': {'1': {'loras': [{'name': 'too-big.safetensors', 'active': True}]}}}
        core = json.dumps(body, ensure_ascii=False, separators=(',', ':'))
        oversize = core + ' ' * (65537 - len(core.encode('utf8')))
        self.assertEqual(len(oversize.encode('utf8')), 65537)
        self.seed('size-big', 1700, [dict(
            job_id='size-big-job', source=oversize,
            links=[('resource', 'material', 'fallback-from-big', 'v1')])])
        self.seed('size-bad', 1701, [dict(
            job_id='size-bad-job', source='{not-json', links=[
                ('resource', 'material', 'fallback-from-bad', 'v1'),
            ])])
        self.seed('size-list', 1702, [dict(
            job_id='size-list-job', source='[]',
            links=[('resource', 'material', 'fallback-from-list', 'v1')])])
        result = self.usage()
        self.assertIs(result['partial'], True)
        self.assertEqual(result['jobs'], 3)
        self.assertFalse(any(item['kind'] == 'lora' for item in result['items']))
        items = self.keyed(result)
        self.assertEqual(set(items), {
            ('resource', 'material', 'fallback-from-big'),
            ('resource', 'material', 'fallback-from-bad'),
            ('resource', 'material', 'fallback-from-list'),
        })
        self.assertEqual(items[('resource', 'material', 'fallback-from-big')]['uses'], 1)
        self.assertEqual(items[('resource', 'material', 'fallback-from-bad')]['uses'], 1)
        self.assertEqual(items[('resource', 'material', 'fallback-from-list')]['uses'], 1)

    def test_same_identity_across_128_versions_is_one_material_without_truncation(self):
        links = [('resource', 'material', 'many-versions', f'v{index:03}') for index in range(128)]
        self.seed('links-128', 1800, [dict(job_id='links-128-job', source={}, links=links)])
        result = self.usage()
        self.assertIs(result['partial'], False)
        self.assertEqual(result['jobs'], 1)
        self.assertEqual(set(self.keyed(result)), {('resource', 'material', 'many-versions')})
        self.assertEqual(self.keyed(result)[('resource', 'material', 'many-versions')]['uses'], 1)

    def test_more_than_128_links_is_bounded_and_marks_partial(self):
        links = [('resource', 'material', 'many-versions', f'v{index:03}') for index in range(129)]
        self.seed('links-129', 1900, [dict(job_id='links-129-job', source={}, links=links)])
        result = self.usage()
        self.assertIs(result['partial'], True)
        self.assertEqual(result['jobs'], 1)
        self.assertEqual(set(self.keyed(result)), {('resource', 'material', 'many-versions')})
        self.assertEqual(self.keyed(result)[('resource', 'material', 'many-versions')]['uses'], 1)
        self.assertIsInstance(result['items'][0]['jobs'][0]['job_id'], str)

    def test_zero_byte_ledger_is_read_only_and_reports_partial(self):
        self.ledger_path.parent.mkdir(parents=True, exist_ok=True)
        self.ledger_path.write_bytes(b'')
        result = self.usage()
        self.assertEqual(result, dict(target=self.target, items=[], partial=True, jobs=0))
        self.assertEqual(self.ledger_path.read_bytes(), b'')
        names = {path.name for path in self.ledger_path.parent.iterdir()}
        self.assertEqual(names, {self.ledger_path.name})

    def test_legacy_ledger_without_work_sources_or_current_indexes_stays_unchanged(self):
        self.ledger_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.ledger_path)) as db:
            db.executescript('''
                CREATE TABLE batches(
                    operation_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL UNIQUE,
                    target TEXT NOT NULL, url TEXT NOT NULL, created REAL NOT NULL);
                CREATE TABLE jobs(
                    job_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, position INTEGER NOT NULL,
                    workflow TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'accepted', outputs TEXT);
                CREATE UNIQUE INDEX jobpos ON jobs(operation_id,position);
                CREATE INDEX batch_created ON batches(created);
                CREATE TABLE work_links(
                    job_id TEXT, kind TEXT, scope TEXT, identity TEXT, version TEXT,
                    PRIMARY KEY(job_id,kind,scope,identity,version)) WITHOUT ROWID;
            ''')
            db.execute('INSERT INTO batches VALUES(?,?,?,?,?)',
                       ('legacy-op', 'legacy-batch', self.target, self.url, 2000))
            db.execute('INSERT INTO jobs(job_id,operation_id,position,workflow,status,outputs) '
                       'VALUES(?,?,?,?,?,?)', ('legacy-job', 'legacy-op', 0, 'moss', 'completed', '[]'))
            db.execute('INSERT INTO work_links VALUES(?,?,?,?,?)',
                       ('legacy-job', 'resource', 'material', 'legacy-asset', 'v1'))
            db.commit()
            before = db.execute('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').fetchall()
        stat_before = self.ledger_path.stat()
        result = self.usage()
        self.assertIs(result['partial'], True)
        self.assertEqual(result['jobs'], 1)
        self.assertEqual(set(self.keyed(result)), {('resource', 'material', 'legacy-asset')})
        self.assertEqual(self.keyed(result)[('resource', 'material', 'legacy-asset')]['uses'], 1)
        with closing(sqlite3.connect(self.ledger_path)) as db:
            after = db.execute('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').fetchall()
        self.assertEqual(after, before)
        self.assertEqual(self.ledger_path.stat().st_size, stat_before.st_size)
        self.assertEqual(self.ledger_path.stat().st_mtime_ns, stat_before.st_mtime_ns)


if __name__ == '__main__':
    unittest.main()
