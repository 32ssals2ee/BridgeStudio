"""Independent checks for frozen manual references and related works."""
from copy import deepcopy
from contextlib import closing
import json
from pathlib import Path
import shutil
import sqlite3
import sys
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tests'))
import test_batch_http as host
import test_batch_ledger as ledger
from agentbridge import plugins, registry, sqlite_util
from agentbridge.output import CliError
from agentbridge.services import batch, batch_ledger, batch_snapshot, preview_jobs, work_index, work_references

BATCHES = '/api/batches'
WORKS = '/api/studio/works'
CREATIVE = '/api/creative_studio/'

MATERIAL = dict(scope='material', resource_id='asset-m1', version='sha256:111')
MATERIAL_V2 = dict(scope='material', resource_id='asset-m1', version='sha256:222')
STYLE_REF = dict(scope='style', resource_id='style-s1', version='sha256:333')
RECIPE = dict(scope='style', recipe_id='recipe-1', version='recipe-r1')
LOOK = dict(setId='set-a', styleId='style-a', viewId='view-a', previewId='pv-a')
IMAGE = 'data:image/png;base64,iVBORw0KGgo='


def nested_pair(value, key, expected):
    if isinstance(value, dict):
        if value.get(key) == expected:
            return True
        return any(nested_pair(item, key, expected) for item in value.values())
    if isinstance(value, list):
        return any(nested_pair(item, key, expected) for item in value)
    return False


class ManualWorkReferenceTests(unittest.TestCase):
    upstream = ledger.LedgerTests.upstream
    configure = ledger.LedgerTests.configure
    http = host.BatchHTTPTests.http

    def setUp(self):
        host.BatchHTTPTests.setUp(self)
        self.add_plugin('studio')

    def add_plugin(self, name):
        target = self.root / 'plugins' / name
        if not target.exists():
            shutil.copytree(ROOT / 'plugins' / name, target)
            self.assertIn(name, [ctx.plugin_id for ctx in plugins.discover(refresh=True)], plugins.errors())

    def draft_batch(
        self,
        operation_id,
        params,
        *,
        materials=None,
        references=None,
        recipe=None,
        wardrobe=None,
        applied=None,
        character=None,
        item=None,
        preview=False,
        target=None,
        bind_sources=None,
    ):
        content = dict(workflow='moss')
        if materials is not None:
            content['materials'] = materials
        if references is not None:
            content['references'] = references
        if recipe is not None:
            content['selected'] = recipe
        if wardrobe is not None:
            content['wardrobe'] = wardrobe
        if applied is not None:
            content['applied'] = applied
        if character is not None:
            content['character'] = character
        saved = self.http(
            '/api/draft',
            dict(
                draft_id='draft-' + operation_id,
                format_version=1,
                revision=0,
                content=content,
            ),
        )
        request = deepcopy(self.request)
        request.update(
            operation_id=operation_id,
            target=target or 'local',
            draft_id=saved['draft_id'],
            revision=saved['revision'],
            items=[dict(workflow='moss', params=params, **(item or {}))],
        )
        if bind_sources is not None:
            request['bind_sources'] = bind_sources
        if preview:
            request['purpose'] = 'preview'
            self.http(BATCHES, request, status=400, error='bad_param')
            spec = registry.get('moss')
            request['template'] = batch_snapshot.template_digest(spec, params, registry.load_graph(spec, params))
            request['destination'] = preview_jobs.digest([request['target'], self.api.url])
            key = preview_jobs.digest([request['destination'], MATERIAL])
            with batch_ledger._ledger() as db:
                before = preview_jobs.album_version(db, key)
            request['items'][0]['preview'] = dict(key=key, before=before, title='自动补图')
            return preview_jobs.submit(request)
        return self.http(BATCHES, request)

    def finish(self, operation_id='op1', *, status='success', outputs=None, upstream=None):
        upstream = upstream or self.api
        dispatched = batch.dispatch(operation_id)
        self.assertEqual(dispatched['status'], 'submitted', dispatched)
        row = upstream.pending.pop()
        record = ledger.history(row, status)
        if outputs is not None:
            record['outputs'] = outputs
        upstream.history[row[1]] = record
        return batch.reconcile(operation_id)

    def raw_get(self, path, *, role='admin'):
        session = host.server._new_session(role)
        self.addCleanup(host.server._revoke_session, session)
        headers = {
            'Cookie': 'ab_token=' + session,
            'Origin': f'http://{host.LOCAL}:{self.host.server_port}',
            'Connection': 'close',
        }
        with host.closing(host.HTTPConnection(*self.host.server_address, timeout=5)) as connection:
            connection.request('GET', path, headers=headers)
            with connection.getresponse() as response:
                return response.status, response.getheader('Content-Type'), response.read()

    def make_document(
        self,
        state,
        *,
        style_id='style-a',
        style_positive='金色镶边',
    ):
        doc = deepcopy(state['doc'])
        doc['characters'] = [
            dict(
                id='oc-a',
                title='角色甲',
                oc=True,
                tags=[],
                formIds=[],
                traits='银发',
                clothes=[],
                wardrobe=dict(
                    sets=[
                        dict(
                            id='set-a',
                            title='套装甲',
                            tags=[],
                            mode='append',
                            positive='红色外套',
                            previews=[dict(id='pv-a', image=IMAGE)],
                            styles=[
                                dict(
                                    id='style-a',
                                    title='变种甲',
                                    tags=[],
                                    mode='append',
                                    positive='金色镶边',
                                ),
                                dict(
                                    id='style-b',
                                    title='变种乙',
                                    tags=[],
                                    mode='append',
                                    positive=style_positive,
                                ),
                            ],
                            views=[
                                dict(
                                    id='view-a',
                                    title='正面',
                                    mode='append',
                                    positive='正面视角',
                                )
                            ],
                        )
                    ]
                ),
            )
        ]
        template = deepcopy(doc['series'][0]['pages'][0])

        def page(key, title, used):
            item = deepcopy(template)
            item.update(id=key, title=title, boxes=[], panels=[])
            for index, section in enumerate(item['sections']):
                section['id'] = f'section-{key}-{index}'
            if used:
                chosen_style = style_positive if style_id == 'style-b' else '金色镶边'
                prompt = ', '.join(
                    part for part in ('角色甲', '银发', '红色外套', chosen_style, '正面视角') if part
                )
                item['sections'][0].update(
                    text=prompt,
                    characterUse=dict(
                        id='oc-a',
                        look=dict(
                            setId='set-a',
                            styleId=style_id,
                            viewId='view-a',
                            previewId='pv-a',
                        ),
                        negative='',
                    ),
                )
            else:
                item['sections'][0]['text'] = '无角色来源页面'
            return item

        first = page('page-a', '第一页', True)
        second = page('page-b', '第二页', False)
        doc['series'][0]['pages'] = [first, second]
        return doc, first, second

    def prompt_for(self, *, style='金色镶边'):
        return ', '.join(part for part in ('角色甲', '银发', '红色外套', style, '正面视角') if part)

    def submit_page(self, plan_id, token, page_id, rev, *, status='success'):
        submitted = self.http(
            CREATIVE + 'submit',
            dict(
                id=token,
                plan=plan_id,
                page=page_id,
                workflow='moss',
                rev=rev,
                confirm=True,
            ),
        )
        self.assertEqual(submitted['status'], 'queued', submitted)
        row = next(row for row in self.api.pending if row[1] == submitted['prompt_id'])
        self.api.pending.remove(row)
        self.api.history[row[1]] = ledger.history(row, status)
        return self.http(CREATIVE + 'refresh', dict(id=token))

    def test_existing_material_version_list_stays_frozen(self):
        self.draft_batch(
            'baseline-freeze',
            dict(seed=101, caption='版本冻结'),
            materials=[MATERIAL],
            references=[STYLE_REF],
            recipe=RECIPE,
        )
        result = self.finish('baseline-freeze')
        job_id = result['items'][0]['job_id']
        self.assertEqual(
            [item['job_id'] for item in self.http(WORKS, dict(action='list', resource=MATERIAL))['items']],
            [job_id],
        )
        self.assertEqual(
            [item['job_id'] for item in self.http(WORKS, dict(action='list', recipe=RECIPE))['items']],
            [job_id],
        )
        current = self.http('/api/draft?draft_id=draft-baseline-freeze')
        self.http(
            '/api/draft',
            dict(
                draft_id='draft-baseline-freeze',
                format_version=1,
                revision=current['revision'],
                content=dict(workflow='moss', materials=[MATERIAL_V2]),
            ),
        )
        self.assertEqual(
            [item['job_id'] for item in self.http(WORKS, dict(action='list', resource=MATERIAL))['items']],
            [job_id],
        )
        self.assertEqual(self.http(WORKS, dict(action='list', resource=MATERIAL_V2))['items'], [])

    def test_unreferenced_batch_remains_compatible(self):
        accepted = self.draft_batch('no-refs', dict(seed=7, caption='无引用'))
        job_id = accepted['items'][0]['job_id']
        dispatched = batch.dispatch('no-refs')
        self.assertEqual(dispatched['status'], 'submitted')
        row = self.api.pending.pop()
        self.api.history[row[1]] = ledger.history(row)
        first = batch.reconcile('no-refs')
        self.assertEqual(first['items'][0]['status'], 'completed')
        second = batch.reconcile('no-refs')
        self.assertEqual(second, first)
        listed = self.http(WORKS, dict(action='list', operation_id='no-refs'))
        self.assertEqual([item['job_id'] for item in listed['items']], [job_id])
        detail = self.http(WORKS, dict(action='detail', job_id=job_id))
        self.assertEqual(detail['status'], 'completed')

    def test_old_ledger_without_work_sources_table_remains_usable(self):
        self.draft_batch(
            'old-ledger',
            dict(seed=131, caption='旧档兼容'),
            materials=[MATERIAL],
        )
        job_id = self.finish('old-ledger')['items'][0]['job_id']
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('DROP TABLE work_sources')
            db.commit()
        sqlite_util.forget_schema(self.path)

        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertEqual([item['job_id'] for item in related['items']], [job_id])
        detail = self.http(WORKS, dict(action='detail', job_id=job_id))
        self.assertEqual(detail['originals'][0]['work_id'], f'{job_id}:0')
        metadata = self.http(
            WORKS,
            dict(action='metadata', work_id=f'{job_id}:0', full=False),
        )
        self.assertEqual(metadata['work_id'], f'{job_id}:0')
        self.assertEqual(metadata['style'], {
            'name': '',
            'words': '',
            'models': [],
            'loras': [],
        })
        with closing(sqlite3.connect(self.path)) as db:
            names = {
                row[0] for row in db.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                )
            }
            self.assertIn('work_sources', names)

    def test_material_recipe_related_identity_metadata_and_pagination(self):
        self.draft_batch(
            'related-material-a',
            dict(seed=11, caption='第一张'),
            materials=[MATERIAL],
            references=[STYLE_REF],
            recipe=RECIPE,
            item=dict(resource=MATERIAL),
        )
        first = self.finish('related-material-a')['items'][0]['job_id']
        time.sleep(0.01)
        self.draft_batch(
            'related-material-b',
            dict(seed=12, caption='第二张'),
            materials=[MATERIAL],
            recipe=RECIPE,
        )
        second = self.finish('related-material-b')['items'][0]['job_id']

        for query in (
            dict(action='related', resource=MATERIAL, limit=1),
            dict(action='related', recipe=RECIPE, limit=1),
        ):
            page = self.http(WORKS, query)
            self.assertEqual(len(page['items']), 1)
            self.assertIsNotNone(page['next_cursor'])
            following = self.http(WORKS, dict(query, cursor=page['next_cursor']))
            self.assertEqual(len(following['items']), 1)
            self.assertIsNone(following['next_cursor'])
            self.assertCountEqual(
                [
                    page['items'][0]['job_id'],
                    following['items'][0]['job_id'],
                ],
                [first, second],
            )
            for item in (page['items'][0], following['items'][0]):
                self.assertEqual(len(item['originals']), 1)
                original = item['originals'][0]
                self.assertEqual(original['work_id'], f"{item['job_id']}:0")
                self.assertEqual(original['output_index'], 0)
                self.assertTrue(original['filename'].endswith('.png'))
                self.assertIs(original.get('archive_pending'), True)
                self.assertNotIn('src', original)

        detail = self.http(WORKS, dict(action='detail', job_id=first))
        self.assertIn('sources', detail)
        self.assertIn('originals', detail)
        self.assertEqual(detail['originals'][0]['work_id'], f'{first}:0')

        metadata = self.http(WORKS, dict(action='metadata', work_id=f'{first}:0', full=False))
        self.assertEqual(metadata['work_id'], f'{first}:0')
        self.assertIn('sources', metadata)
        self.assertIn('style', metadata)
        self.assertEqual(metadata['workflow'], 'moss')
        full = self.http(WORKS, dict(action='metadata', work_id=f'{first}:0', full=True))
        self.assertEqual(full['work_id'], f'{first}:0')
        self.assertIn('params', full)
        self.assertIn('graph', full)
        self.assertIn('outputs', full)
        self.assertIn('prompt_id', full)
        self.assertIn('graph_hash', full)
        self.assertTrue(nested_pair(full['sources'], 'resource_id', 'asset-m1'))

    def test_wardrobe_prompt_history_and_related_filters(self):
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc, first_page, _ = self.make_document(state)
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        prompt = self.prompt_for()
        self.draft_batch(
            'wardrobe-work',
            dict(seed=21, caption=prompt),
            wardrobe=dict(actorId='oc-a', rev=saved['rev'], look=LOOK),
        )
        job_id = self.finish('wardrobe-work')['items'][0]['job_id']

        related = self.http(
            WORKS,
            dict(
                action='related',
                wardrobe=dict(
                    actorId='oc-a',
                    rev=saved['rev'],
                    look=LOOK,
                ),
            ),
        )
        self.assertEqual([item['job_id'] for item in related['items']], [job_id])
        by_character = self.http(
            WORKS,
            dict(action='related', character=dict(actorId='oc-a', rev=saved['rev'])),
        )
        self.assertEqual([item['job_id'] for item in by_character['items']], [job_id])
        detail = self.http(WORKS, dict(action='detail', job_id=job_id))
        self.assertTrue(nested_pair(detail['sources'], 'actorId', 'oc-a'))
        self.assertTrue(nested_pair(detail['sources'], 'setId', 'set-a'))
        self.assertTrue(nested_pair(detail['sources'], 'styleId', 'style-a'))
        self.assertTrue(nested_pair(detail['sources'], 'viewId', 'view-a'))

        revised_doc, _, _ = self.make_document(
            state,
            style_id='style-b',
            style_positive='银色镶边',
        )
        revised = self.http(CREATIVE + 'save', dict(rev=saved['rev'], doc=revised_doc))
        revised_prompt = self.prompt_for(style='银色镶边')
        revised_look = dict(LOOK, styleId='style-b')
        self.draft_batch(
            'wardrobe-revised',
            dict(seed=22, caption=revised_prompt),
            wardrobe=dict(actorId='oc-a', rev=revised['rev'], look=revised_look),
        )
        revised_job = self.finish('wardrobe-revised')['items'][0]['job_id']

        old_related = self.http(
            WORKS,
            dict(action='related', wardrobe=dict(actorId='oc-a', rev=saved['rev'], look=LOOK)),
        )
        self.assertEqual([item['job_id'] for item in old_related['items']], [job_id])
        new_related = self.http(
            WORKS,
            dict(action='related', wardrobe=dict(actorId='oc-a', rev=revised['rev'], look=revised_look)),
        )
        self.assertEqual([item['job_id'] for item in new_related['items']], [revised_job])
        old_meta = self.http(WORKS, dict(action='metadata', work_id=f'{job_id}:0', full=False))
        self.assertTrue(nested_pair(old_meta['sources'], 'styleId', 'style-a'))
        self.assertFalse(nested_pair(old_meta['sources'], 'styleId', 'style-b'))

    def test_page_submission_freezes_sources_and_keeps_unreferenced_page(self):
        self.add_plugin('run')
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc, first_page, second_page = self.make_document(state)
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        items = [
            dict(id='page-a-token', page=first_page['id']),
            dict(id='page-b-token', page=second_page['id']),
        ]
        plan = dict(
            id='manual-plan',
            workflow='moss',
            mode='写词',
            rev=saved['rev'],
            confirm=True,
            items=items,
            params={},
        )
        self.http(CREATIVE + 'prepare', plan)
        done = self.submit_page('manual-plan', 'page-a-token', first_page['id'], saved['rev'])
        self.assertEqual(done['status'], 'done')

        related = self.http(
            WORKS,
            dict(action='related', wardrobe=dict(actorId='oc-a', rev=saved['rev'], look=LOOK)),
        )
        self.assertEqual(len(related['items']), 1)
        original = related['items'][0]['originals'][0]
        self.assertEqual(original['output_index'], 0)
        self.assertTrue(original['filename'].endswith('.png'))

        metadata = self.http(WORKS, dict(action='metadata', work_id=original['work_id'], full=False))
        self.assertEqual(metadata['work_id'], original['work_id'])
        self.assertTrue(nested_pair(metadata['sources'], 'actorId', 'oc-a'))
        self.assertTrue(nested_pair(metadata['sources'], 'rev', saved['rev']))
        self.assertTrue(nested_pair(metadata['sources'], 'setId', 'set-a'))

        plain = self.submit_page('manual-plan', 'page-b-token', second_page['id'], saved['rev'])
        self.assertEqual(plain['status'], 'done')
        after_plain = self.http(
            WORKS,
            dict(action='related', wardrobe=dict(actorId='oc-a', rev=saved['rev'], look=LOOK)),
        )
        self.assertEqual(len(after_plain['items']), 1)

    def test_multi_output_zero_based_identity_and_preview_exclusion(self):
        self.draft_batch(
            'multi-output',
            dict(seed=31, caption='多图'),
            materials=[MATERIAL],
        )
        dispatched = batch.dispatch('multi-output')
        self.assertEqual(dispatched['status'], 'submitted')
        row = self.api.pending.pop()
        self.api.history[row[1]] = {
            'prompt': row,
            'status': {'status_str': 'success'},
            'outputs': {
                '1': {
                    'images': [
                        dict(filename='first.png', subfolder='batch', type='output'),
                        dict(filename='preview.png', subfolder='batch', type='temp'),
                        dict(filename='second.png', subfolder='batch', type='output'),
                    ]
                }
            },
        }
        batch.reconcile('multi-output')
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        item = next(entry for entry in related['items'] if entry['operation_id'] == 'multi-output')
        self.assertEqual([original['work_id'] for original in item['originals']], [
            f"{item['job_id']}:0",
            f"{item['job_id']}:1",
        ])
        self.assertEqual([original['output_index'] for original in item['originals']], [0, 1])
        self.assertEqual([original['filename'] for original in item['originals']], ['first.png', 'second.png'])

        batch.reconcile('multi-output')
        repeated = self.http(WORKS, dict(action='related', resource=MATERIAL))
        repeated_item = next(entry for entry in repeated['items'] if entry['operation_id'] == 'multi-output')
        self.assertEqual(repeated_item['originals'], item['originals'])

        self.draft_batch(
            'preview-purpose',
            dict(seed=32, caption='自动补图'),
            materials=[MATERIAL],
            preview=True,
        )
        preview_result = self.finish('preview-purpose')
        preview_job = preview_result['items'][0]['job_id']
        after_preview = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertNotIn(preview_job, [entry['job_id'] for entry in after_preview['items']])
        with batch_ledger._ledger() as db:
            self.assertEqual(work_references.libraries(db, preview_job), [])
        self.http(
            WORKS,
            dict(action='metadata', work_id=f'{preview_job}:0', full=False),
            status=404,
            error='not_found',
        )

    def test_related_ignores_completed_non_image_outputs(self):
        self.draft_batch(
            'video-only',
            dict(seed=141, caption='仅视频'),
            materials=[MATERIAL],
        )
        job_id = self.finish(
            'video-only',
            outputs={'1': {'gifs': [
                dict(filename='clip.gif', subfolder='', type='output'),
            ]}},
        )['items'][0]['job_id']
        self.assertEqual(
            self.http(WORKS, dict(action='related', resource=MATERIAL))['items'],
            [],
        )
        detail = self.http(WORKS, dict(action='detail', job_id=job_id))
        self.assertEqual(detail['outputs'][0]['kind'], 'video')
        self.assertEqual(detail['originals'], [])
        self.http(
            WORKS,
            dict(action='metadata', work_id=f'{job_id}:0', full=False),
            status=400,
            error='bad_param',
        )

    def test_failed_work_is_not_related_until_a_successful_attempt(self):
        self.draft_batch(
            'failed-work',
            dict(seed=41, caption='失败'),
            materials=[MATERIAL],
        )
        failed = self.finish('failed-work', status='error')
        failed_job = failed['items'][0]['job_id']
        self.assertEqual(failed['items'][0]['status'], 'failed')
        self.assertEqual(self.http(WORKS, dict(action='related', resource=MATERIAL))['items'], [])

        self.draft_batch(
            'retry-work',
            dict(seed=41, caption='失败'),
            materials=[MATERIAL],
        )
        succeeded = self.finish('retry-work')
        self.assertEqual(succeeded['items'][0]['status'], 'completed')
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertEqual([item['job_id'] for item in related['items']], [succeeded['items'][0]['job_id']])
        self.assertNotEqual(related['items'][0]['job_id'], failed_job)

    def test_applied_fields_follow_actual_prompt_and_token_boundaries(self):
        entry = dict(
            target='local',
            resource=MATERIAL,
            recipe=RECIPE,
            fields=dict(caption='蓝调'),
            groups={},
            name='蓝调配方',
            words='蓝调',
        )
        self.draft_batch(
            'applied-match',
            dict(seed=51, caption='风景, 蓝调, 柔光'),
            applied=[entry],
        )
        matched = self.finish('applied-match')['items'][0]['job_id']
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertEqual([item['job_id'] for item in related['items']], [matched])
        metadata = self.http(
            WORKS,
            dict(action='metadata', work_id=f'{matched}:0', full=False),
        )
        self.assertEqual(metadata['style']['name'], '蓝调配方')
        self.assertIn('蓝调', metadata['style']['words'])
        with batch_ledger._ledger() as db:
            self.assertEqual(work_references.libraries(db, matched), ['style', 'material'])

        self.draft_batch(
            'applied-not-boundary',
            dict(seed=52, caption='风景, 蓝调长, 柔光'),
            applied=[entry],
        )
        not_boundary = self.finish('applied-not-boundary')['items'][0]['job_id']
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertEqual([item['job_id'] for item in related['items']], [matched])
        self.assertNotIn(not_boundary, [item['job_id'] for item in related['items']])

        original_hooks = plugins.run_hooks

        def actual_prompt(value):
            def hook(name, payload):
                if name != 'before_run':
                    return original_hooks(name, payload)
                graph = deepcopy(payload['graph'])
                graph['1']['inputs']['text'] = value
                return dict(payload, graph=graph)
            return hook

        with patch.object(plugins, 'run_hooks', side_effect=actual_prompt('风景, 蓝调, 柔光')):
            self.draft_batch(
                'applied-hook-match',
                dict(seed=53, caption='请求值尚未包含画风词'),
                applied=[entry],
            )
        actual_match = self.finish('applied-hook-match')['items'][0]['job_id']
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertCountEqual(
            [item['job_id'] for item in related['items']],
            [matched, actual_match],
        )

        with patch.object(plugins, 'run_hooks', side_effect=actual_prompt('被钩子改写的其他正文')):
            self.draft_batch(
                'applied-hook-miss',
                dict(seed=54, caption='风景, 蓝调, 柔光'),
                applied=[entry],
            )
        hook_miss = self.finish('applied-hook-miss')['items'][0]['job_id']
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertCountEqual(
            [item['job_id'] for item in related['items']],
            [matched, actual_match],
        )
        self.assertNotIn(hook_miss, [item['job_id'] for item in related['items']])

    def test_applied_fields_match_layout_summary_caption(self):
        layout = json.dumps(dict(summary=dict(caption='布局蓝调'), panels=[]), ensure_ascii=False)
        self.draft_batch(
            'applied-layout',
            dict(seed=55, caption=layout),
            applied=[dict(
                target='local',
                resource=MATERIAL,
                fields=dict(caption='布局蓝调'),
                groups={},
            )],
        )
        job_id = self.finish('applied-layout')['items'][0]['job_id']
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertEqual([item['job_id'] for item in related['items']], [job_id])

    def test_applied_lora_matches_partial_actual_stack_and_exposes_executed_style(self):
        requested = [dict(name='a.safetensors', strength=0.1, clipStrength=0.2, active=True)]
        actual = [
            dict(name='a.safetensors', strength=0.9, clipStrength=0.2, active=True),
            dict(name='b.safetensors', strength=0.5, clipStrength=0.1, active=False),
        ]
        applied = [dict(
            target='local',
            resource=MATERIAL,
            fields={},
            groups={'lora': [
                dict(name='a.safetensors', strength=0.9, clipStrength=0.2, active=True),
                dict(name='c.safetensors', strength=0.4, clipStrength=0.1, active=True),
            ]},
        )]
        spec_path = self.graph.parent / 'moss.json'
        spec = json.loads(spec_path.read_text())
        spec['fields'].extend([
            dict(key='lora', type='loras', node='2', input='loras'),
            dict(key='base_model', type='text', node='3', input='ckpt_name'),
        ])
        spec_path.write_text(json.dumps(spec))
        graph = json.loads(self.graph.read_text())
        graph['2'] = dict(
            class_type='Lora Loader (LoraManager)',
            inputs=dict(loras=dict(__value__=requested)),
        )
        graph['3'] = dict(
            class_type='CheckpointLoaderSimple',
            inputs=dict(ckpt_name='base.safetensors'),
        )
        self.graph.write_text(json.dumps(graph))
        original_hooks = plugins.run_hooks

        def use_stack(rows):
            def hook(name, payload):
                if name != 'before_run':
                    return original_hooks(name, payload)
                changed = deepcopy(payload['graph'])
                changed['2']['inputs']['loras'] = dict(__value__=deepcopy(rows))
                return dict(payload, graph=changed)
            return hook

        info = {
            'Draw': {'input': {}},
            'Lora Loader (LoraManager)': {'input': {}},
            'CheckpointLoaderSimple': {'input': {}},
        }
        with patch.object(ledger.ComfyClient, 'object_info_for', return_value=info):
            with patch.object(plugins, 'run_hooks', side_effect=use_stack(actual)):
                self.draft_batch(
                    'applied-lora-match',
                    dict(seed=61, caption='分组匹配', lora=requested),
                    applied=applied,
                )
            matched = self.finish('applied-lora-match')['items'][0]['job_id']
            related = self.http(WORKS, dict(action='related', resource=MATERIAL))
            self.assertEqual([item['job_id'] for item in related['items']], [matched])
            metadata = self.http(
                WORKS,
                dict(action='metadata', work_id=f'{matched}:0', full=False),
            )
            self.assertTrue(any(
                row.get('name') == 'a.safetensors' and row.get('strength') == 0.9
                for row in metadata['style']['loras']
            ))
            self.assertTrue(any(
                row.get('name') == 'base.safetensors'
                for row in metadata['style']['models']
            ))

            wrong = [dict(
                target='local',
                resource=MATERIAL,
                fields={},
                groups={'lora': [
                    dict(name='a.safetensors', strength=0.7, clipStrength=0.2, active=True),
                ]},
            )]
            with patch.object(plugins, 'run_hooks', side_effect=use_stack(actual)):
                self.draft_batch(
                    'applied-lora-miss',
                    dict(seed=62, caption='分组不匹配', lora=requested),
                    applied=wrong,
                )
            missed = self.finish('applied-lora-miss')['items'][0]['job_id']
            related = self.http(WORKS, dict(action='related', resource=MATERIAL))
            self.assertEqual([item['job_id'] for item in related['items']], [matched])
            self.assertNotIn(missed, [item['job_id'] for item in related['items']])

    def test_character_choice_uses_saved_project_revision_and_actual_prompt(self):
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc = deepcopy(state['doc'])
        doc['characters'] = [dict(
            id='plain-a',
            title='普通角色',
            oc=False,
            tags=[],
            formIds=[],
            traits='短发',
            clothes=['红色外套', '蓝色外套'],
            wardrobe={},
        )]
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        source = dict(
            actorId='plain-a',
            rev=saved['rev'],
            choice=dict(clothes='红色外套'),
            target='local',
        )
        self.draft_batch(
            'character-ok',
            dict(seed=71, caption='普通角色, 短发, 红色外套'),
            character=source,
        )
        matched = self.finish('character-ok')['items'][0]['job_id']
        related = self.http(
            WORKS,
            dict(action='related', character=dict(actorId='plain-a', rev=saved['rev'])),
        )
        self.assertEqual([item['job_id'] for item in related['items']], [matched])
        historical = self.http(
            WORKS,
            dict(action='related', character=dict(actorId='plain-a')),
        )
        self.assertEqual([item['job_id'] for item in historical['items']], [matched])
        metadata = self.http(WORKS, dict(action='metadata', work_id=f'{matched}:0', full=False))
        self.assertTrue(nested_pair(metadata['sources'], 'actorId', 'plain-a'))
        self.assertTrue(nested_pair(metadata['sources'], 'rev', saved['rev']))

        self.draft_batch(
            'character-prompt-miss',
            dict(seed=72, caption='与角色选择无关的正文'),
            character=source,
        )
        self.finish('character-prompt-miss')
        self.draft_batch(
            'character-choice-miss',
            dict(seed=73, caption='普通角色, 短发, 紫色外套'),
            character=dict(source, choice=dict(clothes='紫色外套')),
        )
        self.finish('character-choice-miss')
        self.draft_batch(
            'character-target-miss',
            dict(seed=74, caption='普通角色, 短发, 红色外套'),
            character=dict(source, target='other'),
        )
        self.finish('character-target-miss')
        related = self.http(
            WORKS,
            dict(action='related', character=dict(actorId='plain-a', rev=saved['rev'])),
        )
        self.assertEqual([item['job_id'] for item in related['items']], [matched])

    def test_shared_wardrobe_scope_and_style_view_filters(self):
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc = deepcopy(state['doc'])
        shared_look = dict(
            scope='shared',
            setId='shared-set',
            styleId='shared-style',
            viewId='shared-view',
            previewId='shared-preview',
        )
        doc['sharedWardrobe'] = dict(sets=[dict(
            id='shared-set',
            title='共享套',
            tags=[],
            mode='append',
            positive='白色长裙',
            previews=[dict(id='shared-preview', image=IMAGE)],
            styles=[dict(
                id='shared-style',
                title='变体',
                tags=[],
                mode='append',
                positive='银色花纹',
            )],
            views=[dict(
                id='shared-view',
                title='背面',
                mode='append',
                positive='背面',
            )],
        )])
        doc['characters'] = [dict(
            id='oc-s',
            title='共享角色',
            oc=True,
            tags=[],
            formIds=[],
            traits='长发',
            clothes=[],
            wardrobe=dict(sets=[]),
            sharedWardrobe=dict(
                sets=[],
                links=[dict(
                    setId='shared-set',
                    override=dict(mode='append', positive='角色局部'),
                )],
            ),
        )]
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        prompt = '共享角色, 长发, 白色长裙, 银色花纹, 背面, 角色局部'
        wardrobe = dict(actorId='oc-s', rev=saved['rev'], look=shared_look)
        self.draft_batch(
            'shared-wardrobe',
            dict(seed=75, caption=prompt),
            wardrobe=wardrobe,
        )
        job_id = self.finish('shared-wardrobe')['items'][0]['job_id']

        matched = self.http(
            WORKS,
            dict(action='related', wardrobe=wardrobe),
        )
        self.assertEqual([item['job_id'] for item in matched['items']], [job_id])
        private_look = {
            key: value
            for key, value in wardrobe['look'].items()
            if key != 'scope'
        }
        not_shared = self.http(
            WORKS,
            dict(
                action='related',
                wardrobe=dict(actorId='oc-s', rev=saved['rev'], look=private_look),
            ),
        )
        self.assertEqual(not_shared['items'], [])
        wrong_view = self.http(
            WORKS,
            dict(
                action='related',
                wardrobe=dict(
                    actorId='oc-s',
                    rev=saved['rev'],
                    look=dict(shared_look, viewId='other-view'),
                ),
            ),
        )
        self.assertEqual(wrong_view['items'], [])
        self.assertEqual(
            self.http(
                WORKS,
                dict(
                    action='related',
                    wardrobe=dict(
                        actorId='oc-s',
                        look=dict(scope='shared', setId='shared-set'),
                    ),
                ),
            )['items'][0]['job_id'],
            job_id,
        )
        metadata = self.http(
            WORKS,
            dict(action='metadata', work_id=f'{job_id}:0', full=False),
        )
        self.assertTrue(nested_pair(metadata['sources'], 'scope', 'shared'))
        self.assertTrue(nested_pair(metadata['sources'], 'styleId', 'shared-style'))

    def test_stale_applied_target_removes_only_managed_triples(self):
        unmanaged = dict(scope='material', resource_id='unmanaged', version='v1')
        stale = dict(
            target='other',
            resource=MATERIAL,
            recipe=RECIPE,
            fields=dict(caption='旧实例内容'),
            groups={},
        )
        accepted = self.draft_batch(
            'legacy-with-stale-applied',
            dict(seed=81, caption='当前实例正文'),
            materials=[MATERIAL, unmanaged],
            recipe=RECIPE,
            applied=[stale],
        )
        job_id = accepted['items'][0]['job_id']
        self.finish('legacy-with-stale-applied')
        by_managed = self.http(WORKS, dict(action='related', resource=MATERIAL))
        by_recipe = self.http(WORKS, dict(action='related', recipe=RECIPE))
        by_unmanaged = self.http(WORKS, dict(action='related', resource=unmanaged))
        self.assertNotIn(job_id, [item['job_id'] for item in by_managed['items']])
        self.assertNotIn(job_id, [item['job_id'] for item in by_recipe['items']])
        self.assertIn(job_id, [item['job_id'] for item in by_unmanaged['items']])

    def test_page_jobs_keep_distinct_character_sources_across_pages(self):
        self.add_plugin('run')
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc, first_page, second_page = self.make_document(state)
        doc['characters'].append(dict(
            id='oc-b',
            title='角色乙',
            oc=True,
            tags=[],
            formIds=[],
            traits='黑发',
            clothes=[],
            wardrobe=dict(sets=[dict(
                id='set-b',
                title='套装乙',
                tags=[],
                mode='append',
                positive='蓝色斗篷',
                previews=[dict(id='pv-b', image=IMAGE)],
                styles=[dict(
                    id='style-b1',
                    title='变种丙',
                    tags=[],
                    mode='append',
                    positive='银色边饰',
                )],
                views=[dict(
                    id='view-b1',
                    title='侧面',
                    mode='append',
                    positive='侧面',
                )],
            )]),
        ))
        second_page['sections'][0].update(
            text='角色乙, 黑发, 蓝色斗篷, 银色边饰, 侧面',
            characterUse=dict(
                id='oc-b',
                look=dict(
                    setId='set-b',
                    styleId='style-b1',
                    viewId='view-b1',
                    previewId='pv-b',
                ),
                negative='',
            ),
        )
        page_recipe = dict(
            scope='style',
            recipe_id='page-recipe-a',
            version='recipe-page-r1',
            title='页画风',
            words='画风词',
        )
        first_page['sections'].append(dict(
            id='section-page-a-recipe',
            title='页画风',
            text='画风词',
            locked=False,
            recipe=page_recipe,
        ))
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        items = [
            dict(id='cross-page-a', page=first_page['id']),
            dict(id='cross-page-b', page=second_page['id']),
        ]
        self.http(
            CREATIVE + 'prepare',
            dict(
                id='cross-page-plan',
                workflow='moss',
                mode='写词',
                rev=saved['rev'],
                confirm=True,
                items=items,
                params={},
            ),
        )
        done_a = self.submit_page(
            'cross-page-plan',
            'cross-page-a',
            first_page['id'],
            saved['rev'],
        )
        self.assertEqual(done_a['status'], 'done')
        done_b = self.submit_page(
            'cross-page-plan',
            'cross-page-b',
            second_page['id'],
            saved['rev'],
        )
        self.assertEqual(done_b['status'], 'done')
        self.assertNotEqual(done_a['job_id'], done_b['job_id'])

        look_a = dict(actorId='oc-a', rev=saved['rev'], look=LOOK)
        look_b = dict(
            actorId='oc-b',
            rev=saved['rev'],
            look=dict(setId='set-b', styleId='style-b1', viewId='view-b1', previewId='pv-b'),
        )
        related_a = self.http(WORKS, dict(action='related', wardrobe=look_a))
        related_b = self.http(WORKS, dict(action='related', wardrobe=look_b))
        self.assertEqual([item['job_id'] for item in related_a['items']], [done_a['job_id']])
        self.assertEqual([item['job_id'] for item in related_b['items']], [done_b['job_id']])
        related_recipe = self.http(
            WORKS,
            dict(
                action='related',
                recipe=dict(
                    scope='style',
                    recipe_id='page-recipe-a',
                    version='recipe-page-r1',
                ),
            ),
        )
        self.assertEqual([item['job_id'] for item in related_recipe['items']], [done_a['job_id']])
        metadata_a = self.http(
            WORKS,
            dict(action='metadata', work_id=related_a['items'][0]['originals'][0]['work_id'], full=False),
        )
        metadata_b = self.http(
            WORKS,
            dict(action='metadata', work_id=related_b['items'][0]['originals'][0]['work_id'], full=False),
        )
        self.assertTrue(nested_pair(metadata_a['sources'], 'styleId', 'style-a'))
        self.assertTrue(nested_pair(metadata_b['sources'], 'styleId', 'style-b1'))
        restore_a = self.http(WORKS, dict(action='restore', job_id=done_a['job_id']))
        restore_b = self.http(WORKS, dict(action='restore', job_id=done_b['job_id']))
        self.assertEqual(restore_a['patch']['creativePage'], {
            'page': first_page['id'],
            'rev': saved['rev'],
            'target': 'local',
        })
        self.assertEqual(restore_b['patch']['creativePage'], {
            'page': second_page['id'],
            'rev': saved['rev'],
            'target': 'local',
        })
        none = self.http(
            WORKS,
            dict(
                action='related',
                wardrobe=dict(
                    actorId='oc-a',
                    rev=saved['rev'],
                    look=dict(setId='set-b', styleId='style-b1', viewId='view-b1'),
                ),
            ),
        )
        self.assertEqual(none['items'], [])

    @patch('agentbridge.services.work_originals._storage', return_value=None)
    def test_metadata_is_lazy_and_fallback_image_matches_original(self, _storage):
        accepted = self.draft_batch(
            'metadata-image',
            dict(seed=91, caption='只按需读取原图'),
            materials=[MATERIAL],
        )
        job_id = accepted['items'][0]['job_id']
        self.finish('metadata-image')
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertEqual([item['job_id'] for item in related['items']], [job_id])
        original = related['items'][0]['originals'][0]
        work_id = f'{job_id}:0'
        self.assertEqual(original['work_id'], work_id)
        self.assertTrue(original.get('src'))

        with patch.object(batch_ledger, 'work_input', wraps=batch_ledger.work_input) as read_input:
            lazy = self.http(WORKS, dict(action='metadata', work_id=work_id, full=False))
            read_input.assert_not_called()
            full = self.http(WORKS, dict(action='metadata', work_id=work_id, full=True))
            read_input.assert_called_once()
        self.assertEqual(lazy['work_id'], work_id)
        self.assertNotIn('params', lazy)
        self.assertNotIn('graph', lazy)
        self.assertEqual(full['params']['caption'], '只按需读取原图')
        self.assertIn('1', full['graph'])

        image = b'\x89PNG\r\n\x1a\nmanual-original'
        original_get = ledger.Handler.do_GET

        def serve_image(handler):
            if handler.path.startswith('/view?'):
                handler.server.calls.append('/view')
                handler.send_response(200)
                handler.send_header('Content-Length', str(len(image)))
                handler.send_header('Content-Type', 'image/png')
                handler.end_headers()
                handler.wfile.write(image)
            else:
                original_get(handler)

        with patch.object(ledger.Handler, 'do_GET', serve_image):
            status, content_type, first = self.raw_get(original['src'])
            self.assertEqual(status, 200)
            self.assertEqual(content_type, 'image/png')
            self.assertEqual(first, image)
            status, content_type, second = self.raw_get(original['src'])
            self.assertEqual((status, content_type, second), (200, 'image/png', image))
        self.assertGreaterEqual(self.api.calls.count('/view'), 2)

        status, _, _ = self.raw_get(original['src'], role='viewer')
        self.assertEqual(status, 403)
        self.http(
            WORKS,
            dict(action='metadata', work_id=f'{job_id}:1', full=False),
            status=400,
            error='bad_param',
        )

    def test_work_source_write_failure_rolls_back_and_same_request_retries(self):
        saved = self.http(
            '/api/draft',
            dict(
                draft_id='rollback-ref',
                format_version=1,
                revision=0,
                content=dict(
                    workflow='moss',
                    applied=[dict(
                        target='local',
                        resource=MATERIAL,
                        recipe=RECIPE,
                        fields=dict(caption='回滚'),
                        groups={},
                    )],
                ),
            ),
        )
        request = deepcopy(self.request)
        request.update(
            operation_id='rollback-ref',
            target='local',
            draft_id=saved['draft_id'],
            revision=saved['revision'],
            items=[dict(workflow='moss', params=dict(seed=101, caption='回滚'))],
        )
        original_link = work_index.link

        def fail_recipe(db, job_id, kind, value):
            if kind == 'recipe':
                raise sqlite3.OperationalError('simulated disk full')
            return original_link(db, job_id, kind, value)

        with patch.object(work_index, 'link', side_effect=fail_recipe):
            self.http(BATCHES, request, status=500, error='ledger_error')
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(
                db.execute('SELECT count(*) FROM batches WHERE operation_id=?', ('rollback-ref',)).fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute(
                    '''SELECT count(*) FROM batches b LEFT JOIN jobs j USING(operation_id)
                       WHERE b.operation_id=?''',
                    ('rollback-ref',),
                ).fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute(
                    '''SELECT count(*) FROM work_sources s LEFT JOIN jobs j USING(job_id)
                       WHERE j.job_id IS NULL'''
                ).fetchone()[0],
                0,
            )

        accepted = self.http(BATCHES, request)
        job_id = accepted['items'][0]['job_id']
        self.finish('rollback-ref')
        related = self.http(WORKS, dict(action='related', recipe=RECIPE))
        self.assertEqual([item['job_id'] for item in related['items']], [job_id])

    def test_retry_reuses_frozen_sources_without_duplicating_failed_work(self):
        self.draft_batch(
            'failed-source',
            dict(seed=101, caption='蓝调'),
            applied=[dict(
                target='local',
                resource=MATERIAL,
                recipe=RECIPE,
                fields=dict(caption='蓝调'),
                groups={},
                name='蓝调配方',
                words='蓝调',
            )],
        )
        failed = self.finish('failed-source', status='error')['items'][0]['job_id']
        self.assertEqual(self.http(WORKS, dict(action='related', recipe=RECIPE))['items'], [])
        retry = self.http(
            WORKS.replace('/works', '/relay'),
            dict(
                action='retry',
                job_id=failed,
                operation_id='retry-source',
                target='local',
                confirm=True,
            ),
        )
        self.assertEqual(retry['items'][0]['status'], 'accepted')
        retried = self.finish('retry-source')['items'][0]['job_id']
        related = self.http(WORKS, dict(action='related', recipe=RECIPE))
        self.assertEqual([item['job_id'] for item in related['items']], [retried])
        metadata = self.http(WORKS, dict(action='metadata', work_id=f'{retried}:0', full=False))
        self.assertEqual(metadata['style']['name'], '蓝调配方')
        detail = self.http(WORKS, dict(action='detail', job_id=retried))
        self.assertEqual(detail['origin'], {'job_id': failed, 'action': 'retry'})

    def test_bind_sources_rejects_stale_draft_revision(self):
        saved = self.http(
            '/api/draft',
            dict(
                draft_id='stale-source',
                format_version=1,
                revision=0,
                content=dict(workflow='moss', materials=[MATERIAL]),
            ),
        )
        request = deepcopy(self.request)
        request.update(
            operation_id='stale-source',
            target='local',
            draft_id=saved['draft_id'],
            revision=saved['revision'] + 1,
            bind_sources=True,
            items=[dict(workflow='moss', params=dict(seed=101, caption='草稿已更新'))],
        )
        self.http(BATCHES, request, status=409, error='draft_conflict')
        request.pop('bind_sources')
        accepted = self.http(BATCHES, request)
        self.finish('stale-source')
        self.assertEqual(accepted['status'], 'accepted')
        self.assertEqual(self.http(WORKS, dict(action='related', resource=MATERIAL))['items'], [])

    def test_page_ledger_uncertain_accept_failure_can_be_recovered(self):
        self.add_plugin('run')
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc, first_page, second_page = self.make_document(state)
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        self.http(
            CREATIVE + 'prepare',
            dict(
                id='recover-plan',
                workflow='moss',
                mode='写词',
                rev=saved['rev'],
                confirm=True,
                items=[
                    dict(id='recover-page', page=first_page['id']),
                    dict(id='unused-page', page=second_page['id']),
                ],
                params={},
            ),
        )
        body = dict(
            id='recover-page',
            plan='recover-plan',
            page=first_page['id'],
            workflow='moss',
            rev=saved['rev'],
            confirm=True,
        )
        with patch.object(
            batch_ledger,
            'accept_prepared',
            side_effect=CliError('batch_busy', '测试接管忙'),
        ):
            uncertain = self.http(CREATIVE + 'submit', body)
        self.assertEqual(uncertain['status'], 'uncertain')
        self.assertIn('ledger_operation', uncertain)
        self.assertNotIn('prompt_id', uncertain)

        refreshed = self.http(CREATIVE + 'refresh', dict(id='recover-page'))
        self.assertIn(refreshed['status'], ('queued', 'done', 'failed', 'error'))

    def test_applied_material_and_recipe_versions_stay_frozen_after_replacement(self):
        second_material = dict(MATERIAL_V2)
        second_recipe = dict(scope='style', recipe_id='recipe-1', version='recipe-r2')
        self.draft_batch(
            'replacement-old',
            dict(seed=101, caption='第一版'),
            applied=[dict(
                target='local',
                resource=MATERIAL,
                recipe=RECIPE,
                fields=dict(caption='第一版'),
                groups={},
                name='第一版配方',
                words='第一版',
            )],
        )
        old_job = self.finish('replacement-old')['items'][0]['job_id']
        self.draft_batch(
            'replacement-new',
            dict(seed=102, caption='第二版'),
            applied=[dict(
                target='local',
                resource=second_material,
                recipe=second_recipe,
                fields=dict(caption='第二版'),
                groups={},
                name='第二版配方',
                words='第二版',
            )],
        )
        new_job = self.finish('replacement-new')['items'][0]['job_id']

        self.assertEqual(
            [item['job_id'] for item in self.http(
                WORKS, dict(action='related', resource=MATERIAL)
            )['items']],
            [old_job],
        )
        self.assertEqual(
            [item['job_id'] for item in self.http(
                WORKS, dict(action='related', resource=second_material)
            )['items']],
            [new_job],
        )
        self.assertEqual(
            [item['job_id'] for item in self.http(
                WORKS, dict(action='related', recipe=RECIPE)
            )['items']],
            [old_job],
        )
        self.assertEqual(
            [item['job_id'] for item in self.http(
                WORKS, dict(action='related', recipe=second_recipe)
            )['items']],
            [new_job],
        )
        old_metadata = self.http(WORKS, dict(action='metadata', work_id=f'{old_job}:0', full=False))
        new_metadata = self.http(WORKS, dict(action='metadata', work_id=f'{new_job}:0', full=False))
        self.assertEqual(old_metadata['style']['name'], '第一版配方')
        self.assertIn('第一版', old_metadata['style']['words'])
        self.assertEqual(new_metadata['style']['name'], '第二版配方')
        self.assertIn('第二版', new_metadata['style']['words'])
        restored = self.http(WORKS, dict(action='restore', job_id=old_job))
        self.assertEqual(restored['patch']['applied'][0]['resource'], MATERIAL)
        self.assertEqual(restored['patch']['applied'][0]['recipe'], RECIPE)
        self.assertIn(MATERIAL, restored['patch']['materials'])
        self.assertEqual(restored['patch']['selected'], RECIPE)

    def test_instance_switch_does_not_reuse_project_or_related_history(self):
        other = self.upstream()
        self.configure(active='local', other=other)
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc, _, _ = self.make_document(state)
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        prompt = self.prompt_for()

        wardrobe = dict(actorId='oc-a', rev=saved['rev'], look=LOOK)
        draft = self.http(
            '/api/draft',
            dict(
                draft_id='wrong-target',
                format_version=1,
                revision=0,
                content=dict(workflow='moss', wardrobe=wardrobe),
            ),
        )
        request = deepcopy(self.request)
        request.update(
            operation_id='wrong-target',
            target='other',
            draft_id=draft['draft_id'],
            revision=draft['revision'],
            items=[dict(workflow='moss', params=dict(seed=101, caption=prompt))],
        )
        self.http(BATCHES, request, status=409, error='target_changed')

        self.draft_batch(
            'local-only',
            dict(seed=102, caption='本地实例作品'),
            materials=[MATERIAL],
        )
        local_job = self.finish('local-only')['items'][0]['job_id']
        self.assertEqual(
            [item['job_id'] for item in self.http(
                WORKS, dict(action='related', resource=MATERIAL)
            )['items']],
            [local_job],
        )

        self.configure(active='other', other=other)
        self.draft_batch(
            'other-wardrobe',
            dict(seed=103, caption=prompt),
            wardrobe=wardrobe,
            target='other',
        )
        other_job = self.finish('other-wardrobe', upstream=other)['items'][0]['job_id']
        self.assertNotEqual(other_job, local_job)
        self.assertEqual(
            self.http(
                WORKS,
                dict(action='related', wardrobe=wardrobe),
            )['items'],
            [],
        )
        self.assertEqual(
            self.http(WORKS, dict(action='related', resource=MATERIAL))['items'],
            [],
        )
        detail = self.http(WORKS, dict(action='detail', job_id=local_job))
        self.assertFalse(detail['output_current'])
        self.assertEqual(detail['originals'], [])

    def test_applied_input_ref_matches_the_uploaded_image_slot(self):
        spec_path = self.graph.parent / 'moss.json'
        spec = json.loads(spec_path.read_text())
        spec['fields'].append(dict(
            key='reference',
            type='image',
            node='1',
            input='image',
            image_role='input',
        ))
        spec_path.write_text(json.dumps(spec))
        graph = json.loads(self.graph.read_text())
        graph['1']['inputs']['image'] = ''
        self.graph.write_text(json.dumps(graph))
        info = {'Draw': {'input': {
            'required': {'seed': ['INT', {'max': 999}], 'text': ['STRING']},
            'optional': {'image': ['STRING']},
        }}}

        def finish_input(operation_id, actual_ref, applied_ref):
            with patch.object(ledger.ComfyClient, 'object_info_for', return_value=info):
                self.draft_batch(
                    operation_id,
                    dict(seed=111, caption='有参考图', reference=actual_ref),
                    applied=[dict(
                        target='local',
                        resource=MATERIAL,
                        input=applied_ref,
                    )],
                )
                return self.finish(operation_id)['items'][0]['job_id']

        matched = finish_input('input-match', 'uploaded-one.png', 'uploaded-one.png')
        missed = finish_input('input-miss', 'uploaded-one.png', 'uploaded-two.png')
        self.assertNotEqual(matched, missed)
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        self.assertEqual([item['job_id'] for item in related['items']], [matched])

    def test_all_libraries_related_to_the_same_work_and_original(self):
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc, _, _ = self.make_document(state)
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        prompt = self.prompt_for()
        caption = f'{prompt}, 蓝调'
        wardrobe = dict(actorId='oc-a', rev=saved['rev'], look=LOOK)
        self.draft_batch(
            'all-libraries',
            dict(seed=121, caption=caption),
            wardrobe=wardrobe,
            applied=[dict(
                target='local',
                resource=MATERIAL,
                recipe=RECIPE,
                fields=dict(caption='蓝调'),
                groups={},
                name='全库配方',
                words='蓝调',
            )],
        )
        job_id = self.finish('all-libraries')['items'][0]['job_id']
        queries = [
            dict(action='related', resource=MATERIAL),
            dict(action='related', recipe=RECIPE),
            dict(action='related', character=dict(actorId='oc-a', rev=saved['rev'])),
            dict(
                action='related',
                wardrobe=dict(actorId='oc-a', rev=saved['rev'], look=LOOK),
            ),
        ]
        originals = []
        for query in queries:
            result = self.http(WORKS, query)
            self.assertEqual([item['job_id'] for item in result['items']], [job_id])
            self.assertEqual(len(result['items'][0]['originals']), 1)
            originals.append(result['items'][0]['originals'][0])
        self.assertTrue(all(original == originals[0] for original in originals))
        work_id = originals[0]['work_id']
        self.assertEqual(work_id, f'{job_id}:0')
        with batch_ledger._ledger() as db:
            self.assertEqual(
                work_references.libraries(db, job_id),
                ['character', 'wardrobe', 'style', 'material'],
            )
        metadata = self.http(WORKS, dict(action='metadata', work_id=work_id, full=False))
        self.assertTrue(nested_pair(metadata['sources'], 'actorId', 'oc-a'))
        self.assertTrue(nested_pair(metadata['sources'], 'resource_id', 'asset-m1'))
        self.assertTrue(nested_pair(metadata['sources'], 'recipe_id', 'recipe-1'))
        self.assertEqual(metadata['style']['name'], '全库配方')

    def test_mixed_project_keys_store_only_the_resolved_source(self):
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc, _, _ = self.make_document(state)
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        wardrobe = dict(actorId='oc-a', rev=saved['rev'], look=LOOK)
        stale_character = dict(
            actorId='oc-a',
            rev=saved['rev'],
            choice=dict(clothes='另一实例选择'),
            target='other',
        )
        self.draft_batch(
            'mixed-project',
            dict(seed=123, caption=self.prompt_for()),
            wardrobe=wardrobe,
            character=stale_character,
        )
        job_id = self.finish('mixed-project')['items'][0]['job_id']
        restored = self.http(WORKS, dict(action='restore', job_id=job_id))
        self.assertIn('wardrobe', restored['patch'])
        self.assertNotIn('character', restored['patch'])

    def test_page_applied_only_retains_creative_page_snapshot(self):
        self.add_plugin('run')
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc = deepcopy(state['doc'])
        template = deepcopy(doc['series'][0]['pages'][0])

        def page(key, title):
            item = deepcopy(template)
            item.update(id=key, title=title, boxes=[], panels=[])
            for index, section in enumerate(item['sections']):
                section['id'] = f'section-{key}-{index}'
            item['sections'][0]['text'] = '蓝调, 画风'
            return item

        first = page('applied-page-a', '第一页')
        second = page('applied-page-b', '第二页')
        doc['series'][0]['pages'] = [first, second]
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        self.http(
            CREATIVE + 'prepare',
            dict(
                id='applied-page-plan',
                workflow='moss',
                mode='写词',
                rev=saved['rev'],
                confirm=True,
                items=[
                    dict(id='applied-page-token', page=first['id']),
                    dict(id='unused-page-token', page=second['id']),
                ],
                params={},
                applied=[dict(
                    target='local',
                    resource=MATERIAL,
                    recipe=RECIPE,
                    fields=dict(caption='蓝调'),
                    groups={},
                )],
            ),
        )
        done = self.submit_page(
            'applied-page-plan',
            'applied-page-token',
            first['id'],
            saved['rev'],
        )
        self.assertEqual(done['status'], 'done')
        related = self.http(WORKS, dict(action='related', recipe=RECIPE))
        self.assertEqual([item['job_id'] for item in related['items']], [done['job_id']])
        restored = self.http(WORKS, dict(action='restore', job_id=done['job_id']))
        self.assertEqual(restored['patch']['creativePage'], {
            'page': first['id'],
            'rev': saved['rev'],
            'target': 'local',
        })

    def test_page_retry_reuses_project_snapshot_and_new_ledger_operation(self):
        self.add_plugin('run')
        self.add_plugin('creative_studio')
        state = self.http(CREATIVE + 'state', {})
        doc, first_page, second_page = self.make_document(state)
        saved = self.http(CREATIVE + 'save', dict(rev=state['rev'], doc=doc))
        self.http(
            CREATIVE + 'prepare',
            dict(
                id='page-retry-plan',
                workflow='moss',
                mode='写词',
                rev=saved['rev'],
                confirm=True,
                items=[
                    dict(id='page-retry-first', page=first_page['id']),
                    dict(id='page-retry-second', page=second_page['id']),
                ],
                params={},
            ),
        )
        failed = self.submit_page(
            'page-retry-plan',
            'page-retry-first',
            first_page['id'],
            saved['rev'],
            status='error',
        )
        self.assertEqual(failed['status'], 'error')
        self.assertIn('ledger_operation', failed)

        retry = self.http(
            CREATIVE + 'submit',
            dict(id='page-retry-second-token', retry='page-retry-first', confirm=True),
        )
        self.assertEqual(retry['status'], 'queued')
        self.assertNotEqual(retry['ledger_operation'], failed['ledger_operation'])
        row = next(row for row in self.api.pending if row[1] == retry['prompt_id'])
        self.api.pending.remove(row)
        self.api.history[row[1]] = ledger.history(row)
        done = self.http(CREATIVE + 'refresh', dict(id='page-retry-second-token'))
        self.assertEqual(done['status'], 'done')

        related = self.http(
            WORKS,
            dict(
                action='related',
                wardrobe=dict(actorId='oc-a', rev=saved['rev'], look=LOOK),
            ),
        )
        self.assertEqual([item['job_id'] for item in related['items']], [done['job_id']])
        metadata = self.http(
            WORKS,
            dict(action='metadata', work_id=done['work_ids'][0], full=False),
        )
        self.assertTrue(nested_pair(metadata['sources'], 'styleId', 'style-a'))

    def test_metadata_selects_stage_for_each_formal_output(self):
        spec_path = self.graph.parent / 'moss.json'
        spec = json.loads(spec_path.read_text())
        spec['fields'].extend([
            dict(key='moss', type='loras', node='2', input='loras'),
            dict(key='base_a', type='text', node='3', input='ckpt_name'),
            dict(key='k2', type='loras', node='7', input='loras'),
            dict(key='base_b', type='text', node='6', input='ckpt_name'),
        ])
        spec_path.write_text(json.dumps(spec))
        graph = json.loads(self.graph.read_text())
        graph.update({
            '2': dict(
                class_type='Lora Loader (LoraManager)',
                inputs=dict(
                    loras=dict(__value__=[dict(
                        name='a.safetensors', strength=0.7, clipStrength=0.2, active=True,
                    )]),
                    model=['3', 0],
                    clip=['3', 1],
                ),
            ),
            '3': dict(
                class_type='CheckpointLoaderSimple',
                inputs=dict(ckpt_name='a-base.safetensors'),
            ),
            '4': dict(
                class_type='SaveImage',
                inputs=dict(images=['2', 0], filename_prefix='stage-a'),
            ),
            '6': dict(
                class_type='CheckpointLoaderSimple',
                inputs=dict(ckpt_name='b-base.safetensors'),
            ),
            '7': dict(
                class_type='Lora Loader (LoraManager)',
                inputs=dict(
                    loras=dict(__value__=[dict(
                        name='b.safetensors', strength=0.4, clipStrength=0.1, active=True,
                    )]),
                    model=['6', 0],
                    clip=['6', 1],
                ),
            ),
            '8': dict(
                class_type='SaveImage',
                inputs=dict(images=['7', 0], filename_prefix='stage-b'),
            ),
        })
        self.graph.write_text(json.dumps(graph))
        info = {
            'Draw': {'input': {}},
            'Lora Loader (LoraManager)': {'input': {}},
            'CheckpointLoaderSimple': {'input': {}},
            'SaveImage': {'input': {}},
        }
        with patch.object(ledger.ComfyClient, 'object_info_for', return_value=info):
            self.draft_batch(
                'multi-stage',
                dict(seed=161, caption='双阶段'),
                materials=[MATERIAL],
            )
            job_id = self.finish(
                'multi-stage',
                outputs={
                    '4': {'images': [
                        dict(filename='stage-a.png', subfolder='', type='output'),
                    ]},
                    '8': {'images': [
                        dict(filename='stage-b.png', subfolder='', type='output'),
                    ]},
                },
            )['items'][0]['job_id']
        related = self.http(WORKS, dict(action='related', resource=MATERIAL))
        originals = related['items'][0]['originals']
        self.assertEqual(
            [(item['work_id'], item['filename']) for item in originals],
            [(f'{job_id}:0', 'stage-a.png'), (f'{job_id}:1', 'stage-b.png')],
        )
        first = self.http(
            WORKS,
            dict(action='metadata', work_id=f'{job_id}:0', full=False),
        )['style']
        second = self.http(
            WORKS,
            dict(action='metadata', work_id=f'{job_id}:1', full=False),
        )['style']
        self.assertEqual(
            [model['name'] for model in first['models']],
            ['a-base.safetensors'],
        )
        self.assertEqual(
            [lora['name'] for lora in first['loras']],
            ['a.safetensors'],
        )
        self.assertEqual(
            [model['name'] for model in second['models']],
            ['b-base.safetensors'],
        )
        self.assertEqual(
            [lora['name'] for lora in second['loras']],
            ['b.safetensors'],
        )

    def test_related_and_metadata_require_admin(self):
        for body in (
            dict(action='related', resource=MATERIAL),
            dict(action='metadata', work_id='missing:0', full=False),
        ):
            self.http(WORKS, body, role='viewer', status=403, error='forbidden')
        for body in (
            dict(action='related'),
            dict(action='related', resource=dict(scope='material', resource_id='x')),
            dict(action='related', resource=MATERIAL, recipe=RECIPE),
            dict(action='related', wardrobe=dict(actorId='oc-a')),
            dict(action='related', character=dict(actorId='oc-a', rev=0)),
            dict(action='metadata', work_id='missing:0', full='yes'),
        ):
            self.http(WORKS, body, status=400, error='bad_param')


if __name__ == '__main__':
    unittest.main()
