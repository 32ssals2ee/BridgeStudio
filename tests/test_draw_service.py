"""统一抽取的浏览器、CLI、AI 和可替换宿主接口。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from http.server import HTTPServer
import importlib.util
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import test_recipes
from agentbridge import cli, config, plugins
from agentbridge.output import CliError
from agentbridge.services import draft, draw, prompt_library, prompt_sources, work_index
from intake_core import resources
from test_intake_paths import picture
from test_recipes import stack

PATH = '/api/extractor/v1/draw/'
ROOT = HERE.parent
BASE = dict(draft_id='d1', revision=0, draw_seed=15)


def ticket(response):
    return {k: response[k] for k in ('ticket', 'draft_id', 'revision')}


def row(key, field='style', **extra):
    return dict(entry_id=key, field=field, text=key, **extra)


class DrawService(unittest.TestCase):
    def setUp(self):
        self.lib = test_recipes.Recipes()
        self.addCleanup(self.lib.doCleanups)
        self.lib.setUp()
        home = self.lib.home
        self.enterContext(patch.multiple(config, _data_root=home, _active_path=home / 'config.json', _cache=None))
        intake = plugins.PluginContext('intake', ROOT / 'plugins/intake', {})
        resources.routes(intake)
        ctx, entry = plugins._prepare(ROOT / 'plugins/extractor')
        plugins._setup_local(ctx, entry)
        self.addCleanup(plugins._drop_package, ctx._package)
        self.entry = sys.modules[ctx._package]
        self.active = [ctx, intake]
        self.enterContext(patch.object(plugins, 'discover', return_value=self.active))
        self.routes = {p.removeprefix(PATH): h for _, p, h in plugins.all_routes() if p.startswith(PATH)}
        self.contract = json.loads((ROOT / 'docs/contracts-v1.json').read_text('utf8'))['draw']
        self.enterContext(plugins.request_context('admin', '127.0.0.1', browser_check=lambda: 'one'))

    def host(self, *providers):
        self.enterContext(patch.object(plugins, 'draw_providers', return_value=list(providers), create=True))
        return self.enterContext(patch.object(plugins, 'call_draw', create=True))

    def preview(self, **body):
        return plugins.call_route(self.routes['preview'], {}, dict(BASE, **body))

    def apply(self, response):
        return plugins.call_route(self.routes['apply'], {}, ticket(response))

    def test_http_cookie_apply_once(self):
        import server
        http = HTTPServer(('127.0.0.1', 0), server.Handler)
        thread = threading.Thread(target=http.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(http.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(http.shutdown)
        session = server._new_session('admin')
        self.addCleanup(server._revoke_session, session)
        headers = {'Origin': 'http://127.0.0.1:' + str(http.server_port), 'Content-Type': 'application/json',
                   'Cookie': server._cookie_header(session).split(';')[0]}

        def request(action, body=None, denied=False):
            with closing(HTTPConnection(*http.server_address, timeout=5)) as client:
                client.request('GET' if body is None else 'POST', PATH + action,
                               None if body is None else json.dumps(body), headers)
                response = client.getresponse()
                raw = response.read()
                if denied:
                    self.assertGreaterEqual(response.status, 400)
                    return
                self.assertEqual(response.status, 200, raw[:256])
                return json.loads(raw)['data']

        self.assertIn('native', [r['id'] for r in request('providers')['providers']])
        result = request('preview', dict(BASE, engine='native'))
        self.assertEqual(draft.get('d1')['revision'], 0)
        self.assertEqual(request('apply', ticket(result)), result)
        request('apply', ticket(result), denied=True)
        del headers['Cookie']
        headers['Authorization'] = 'Bearer ' + session
        request('preview', dict(BASE, engine='native'), denied=True)

    def test_cli_capability_and_gateway(self):
        spec = importlib.util.spec_from_file_location('gateway', ROOT / 'plugins/agent_gateway/plugin.py')
        gateway = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gateway)
        with plugins.request_context(None, None), patch.object(prompt_sources.prompt, 'random_scene',
                return_value=dict(name='local', caption='sample')):
            body = dict(BASE, engine='pool', options=dict(pool='demo'))
            expected = plugins.call_capability('draw.preview', body, plugin='extractor')['result']
            self.assertNotIn('ticket', expected)
            parser = cli.build_parser()
            args = parser.parse_args(['extractor', 'draw', 'preview', '--request', json.dumps(body)])
            with patch.object(self.entry, 'emit_ok') as emit:
                self.assertEqual(args.handler(args), 0)
                self.assertEqual(emit.call_args.args[0], expected)
            reply = gateway.dispatch(dict(name='draw.preview', provider='extractor', payload=body))['result']
            self.assertEqual(reply['result']['items'][0]['text'], 'sample')
            work_index.validate_draw(reply['result'], 1, [0])
            self.assertNotIn('selection', reply['result']['items'][0])
            with self.assertRaises(gateway.Failure):
                gateway.dispatch(dict(name='draw.apply', provider='extractor', payload=body))
            with patch.object(gateway, 'local_upstream', return_value=None), self.assertRaises(gateway.Failure) as denied:
                gateway.dispatch(dict(name='draw.preview', provider='extractor', payload=dict(BASE, engine='wardrobe')))
            self.assertEqual(denied.exception.args, ('not_local',))

    def test_native_recipe_revision_is_reused_for_reroll(self):
        body = dict(engine='native', options=dict(recipe='portrait'))
        result = self.preview(**body)
        doc = prompt_library.library({})
        doc['book']['fields'][0]['weight'] = 0
        prompt_library.library(doc)
        with self.assertRaises(CliError) as stale:
            self.preview(**body, previous=result['ticket'])
        self.assertEqual(stale.exception.code, 'stale_preview')
        self.assertEqual(self.apply(result), result)

    def test_recipe_projection_and_version_check(self):
        self.lib.index.import_image(picture(1), style=stack())
        self.lib.page()
        second = self.lib.create('variant', stack(0.9))
        self.lib.create('other', stack(0.7, 'B'))
        body = dict(sources=[dict(id='recipes')], scope=['style'], count=3)
        for strategy in ('family', 'recipe', 'weighted'):
            a = self.preview(**body, strategy=strategy)['result']
            self.assertEqual(self.preview(**body, strategy=strategy)['result'], a)
            self.assertEqual(len({item['entry_id'] for item in a['items']}), 3)
            work_index.validate_draw(a, 3, range(3))
        self.lib.index.import_image(picture(2), style=stack())
        self.assertEqual(self.preview(**body, strategy='weighted')['result'], a)
        filtered = dict(body, count=1, filters=dict(lora_weight=dict(name='A', model_min=0.8)))
        preview = self.preview(**filtered)
        item, = preview['result']['items']
        self.assertEqual(item['recipe'], second)
        self.assertEqual(item['snapshot'], stack(0.9))
        self.lib.page()
        self.lib.post('update', recipe=second, snapshot=stack(0.95))
        with self.assertRaises(CliError) as changed:
            self.apply(preview)
        self.assertEqual(changed.exception.code, 'asset_conflict')

    def test_large_recipe_pool_preserves_seeded_order_across_batches(self):
        # 3175dd87 的固定结果。每族成员散落在三轮，跨越多次候选池收缩。
        expected = {'family': ['123', '444', '8', '419', '276', '425'],
                    'recipe': ['221', '378', '781', '613', '142', '148'],
                    'weighted': ['355', '160', '465', '424', '890', '730']}

        def recipes(**payload):
            if 'recipe' in payload:
                return dict(snapshot={})
            for start in range(0, 900, 100):
                batch = []
                for i in range(start, start + 100):
                    ref = dict(scope='test', recipe_id=str(i), version='1')
                    batch.append(row(str(i), family_id=str(i % 300), favorite=i % 5 == 0, uses=i % 7, recipe=ref))
                payload['consume'](batch)

        with patch.object(draw, '_recipes', recipes):
            for mode, order in expected.items():
                result = self.preview(sources=[dict(id='recipes')], strategy=mode, scope=['style'], count=6)
                self.assertEqual([item['entry_id'] for item in result['result']['items']], order)

    def test_contract_ambiguity_paging_and_custom_strategy(self):
        source, strategy, _ = self.contract['providers']
        call = self.host(source, strategy, dict(source, provider='other'))
        body = self.contract['request']
        with self.assertRaises(CliError) as ambiguous:
            self.preview(**body)
        self.assertEqual(ambiguous.exception.code, 'capability_ambiguous')
        body['sources'][0].update(provider='example', filters={'category': 'ink'})
        body['strategy'] = dict(provider='example', id='weighted', version='1.0')
        sample, = self.contract['result']['items']

        def reply(kind, name, payload, *, provider, version):
            self.assertEqual((provider, version), ('example', '1.0'))
            if kind == 'source':
                self.assertEqual(payload['filters'], dict(category='ink'))
                if not payload['cursor']:
                    return dict(items=[row('excluded')], next_cursor='opaque')
                self.assertEqual(payload['cursor'], 'opaque')
                return dict(items=[sample])
            self.assertNotIn('category', str(payload['sources']))
            self.assertEqual(payload['candidates'], [dict(sample, provider='example')])
            return dict(items=payload['candidates'], warnings=['custom'])

        body['exclude'] = ['excluded']
        call.side_effect = reply
        actual = self.preview(**body)['result']
        self.assertEqual(actual['items'], [dict(sample, provider='example', position=0, draw_seed=15)])
        self.assertEqual(actual['warnings'], ['custom'])
        call.side_effect = [dict(items=[sample]), dict(items=[dict(sample, provider='example', text='forged')])]
        with self.assertRaises(CliError) as invalid:
            self.preview(**body)
        self.assertEqual(invalid.exception.code, 'invalid_result')

    def test_strategy_groups_keep_failures_and_freeze_only_final_pick(self):
        source, strategy, _ = self.contract['providers']
        call = self.host(source, strategy)
        body = dict(sources=[dict(id='styles')], scope=['style'], strategy=dict(provider='example', id='weighted'))
        page = dict(items=[dict(row(str(i)), text='文' * 8192) for i in range(50)])
        for status in ('cancelled', 'conflict', 'empty'):
            with self.subTest(status=status):
                stop = dict(items=[], status=status, message='stop')
                call.side_effect = [page, stop, stop] if status == 'empty' else [page, stop]
                self.assertEqual(self.preview(**body), dict(status=status, message='stop'))

        error = CliError('bad_param', '插件请求必须是 1 MiB 以内的 JSON')
        call.side_effect = [page, error]
        with self.assertRaises(CliError) as failed:
            self.preview(**body)
        self.assertIs(failed.exception, error)

        seeds = []

        def reply(kind, name, payload, *, provider, version):
            if kind == 'source':
                return page
            seeds.append(payload['draw_seed'])
            self.assertEqual((provider, version), ('example', '1.0'))
            self.assertTrue(all('draw_seed' not in r for r in payload['candidates']))
            return dict(items=payload['candidates'][-1:], draw_seed=payload['draw_seed'] + 1)

        call.side_effect = reply
        preview = self.preview(**body)
        self.assertEqual(len(set(seeds)), len(seeds))
        self.assertEqual(seeds[-1], 15)
        self.assertEqual(preview['result']['draw_seed'], 16)
        item, = preview['result']['items']
        self.assertEqual((item['draw_seed'], item['text']), (16, '文' * 8192))
        call.side_effect = AssertionError('应用时不能重新抽取')
        strategy['version'] = '2.0'
        with self.assertRaises(CliError) as changed:
            self.apply(preview)
        self.assertEqual(changed.exception.code, 'draw_version_conflict')
        strategy['version'] = '1.0'
        self.assertEqual(self.apply(preview), preview)

    def test_mapping_exclusions_uniqueness_and_partial_reroll(self):
        source = self.contract['providers'][0]
        other = dict(source, provider='other', fields=[dict(key='look', type='text')])
        call = self.host(source, other)
        body = dict(sources=[dict(id='styles', provider='example'),
                             dict(id='styles', provider='other', mapping={'look': 'outfit'})],
                    count=2, scope=['style', 'outfit'], exclude=[dict(source_id='styles', entry_id='x')])

        def reply(kind, name, payload, *, provider, version):
            if provider == 'example':
                return dict(items=[row('a'), row('b'), row('x')])
            self.assertEqual(payload['scope'], ['look'])
            return dict(items=[row(k, 'look') for k in ('a', 'b', 'c')])

        call.side_effect = reply
        first = self.preview(**body)
        original = first['result']['items']
        self.assertEqual({original[0]['entry_id'], original[2]['entry_id']}, {'a', 'b'})
        for key in ('style', 'outfit'):
            self.assertEqual(len({r['entry_id'] for r in original if r['field'] == key}), 2)
        body['exclude'].append(dict(provider='other', source_id='styles', entry_id=original[1]['entry_id']))
        reroll = self.preview(**body, previous=first['ticket'], locked=['style'], position=0)
        changed = reroll['result']['items']
        self.assertEqual(original[:1] + original[2:], changed[:1] + changed[2:])
        self.assertNotEqual(changed[1], original[1])
        with self.assertRaises(CliError):
            self.apply(first)
        self.assertEqual(self.apply(reroll), reroll)

    def test_mutual_exclusion_conflict_empty_and_cancel(self):
        source = dict(self.contract['providers'][0], fields=[dict(key=k, type='text') for k in ('style', 'role')])
        call = self.host(source)
        body = dict(sources=[dict(id='styles')], scope=['style', 'role'])
        call.return_value = dict(items=[row('a', exclusive=['winter']), row('b'), row('c', 'role', exclusive=['winter'])])
        self.assertEqual([i['entry_id'] for i in self.preview(**body)['result']['items']], ['b', 'c'])
        self.assertEqual(self.preview(**body, exclusive=[['b', 'c']])['status'], 'conflict')
        self.assertEqual(self.preview(**body, count=2)['status'], 'conflict')
        self.assertEqual(self.preview(**body, count=2, unique=False)['status'], 'ok')
        call.return_value = dict(items=[])
        self.assertEqual(self.preview(**body)['status'], 'empty')
        call.return_value = dict(items=[], status='empty', message='empty catalog')
        self.assertEqual(self.preview(**body), dict(status='empty', message='empty catalog'))
        call.return_value = dict(items=[], status='cancelled', message='stop')
        self.assertEqual(self.preview(**body), dict(status='cancelled', message='stop'))

    def test_engine_support_and_removed_provider(self):
        engine = self.contract['providers'][2]
        call = self.host(engine)
        call.return_value = dict(items=[row('chosen')], draw_seed=39)
        preview = self.preview(engine='outfits')
        self.assertEqual(preview['result']['draw_seed'], 39)
        self.assertEqual(self.preview(engine='outfits', previous=preview['ticket'])['status'], 'conflict')
        engine['version'] = '2.0'
        with self.assertRaises(CliError) as stale:
            self.apply(preview)
        self.assertEqual(stale.exception.code, 'draw_version_conflict')
        plugins.draw_providers.return_value.clear()
        with self.assertRaises(CliError) as removed:
            self.apply(preview)
        self.assertEqual(removed.exception.code, 'capability_not_found')

    def test_sampling_pages_declared_fields_and_stable_order(self):
        source = dict(self.contract['providers'][0], supports=['sample'],
                      fields=[dict(key=k, type='text') for k in ('style', 'role')])
        call = self.host(source)
        body = dict(sources=[dict(id='styles')], scope=['style', 'role'], count=3, strategy='weighted')
        styles = [row(str(i), weight=1) for i in range(50, 150)]
        roles = [row(str(i), 'role') for i in range(100)]
        results = []
        for page in (styles, list(reversed(styles))):
            call.side_effect = [dict(items=[row('0', weight=0)], next_cursor='more'),
                                dict(items=page, next_cursor='roles'), dict(items=roles, next_cursor='last')]
            result = self.preview(**body)['result']
            self.assertTrue(all(int(i['entry_id']) >= 50 for i in result['items'] if i['field'] == 'style'))
            results.append(result)
        self.assertEqual(*results)
        self.assertEqual(call.call_count, 6)
        self.assertTrue(all(c.args[2]['draw_seed'] == 15 for c in call.call_args_list))

    def test_preference_weight_and_replacement(self):
        self.lib.page()
        favorite = self.lib.create('favorite', stack())
        other = self.lib.create('other', stack(0.95))
        self.lib.post('favorite', recipe=favorite, value=True)
        body = dict(sources=[dict(id='recipes')], scope=['style'], strategy='weighted', unique=False,
                    count=20, options=dict(favorite_weight=0))
        result = self.preview(**body)['result']
        self.assertEqual([i['recipe'] for i in result['items']], [other] * 20)
        body['options']['favorite_weight'] = 1000
        result = self.preview(**body)['result']
        self.assertGreater(sum(i['recipe'] == favorite for i in result['items']), 15)
        self.assertEqual(result, self.preview(**body)['result'])

    def test_engine_partial_is_scoped_and_keeps_pinned_references(self):
        engine = dict(self.contract['providers'][2], supports=['draw', 'reroll'],
                      fields=[dict(key=k, type='text') for k in ('style', 'role')])
        call = self.host(engine)
        call.return_value = dict(items=[row('s'), row('a', 'role')])
        first = self.preview(engine='outfits')
        call.return_value = dict(items=[row('new')])
        next_preview = self.preview(engine='outfits', previous=first['ticket'], locked=['role'])
        payload = call.call_args.args[2]
        self.assertEqual(payload['scope'], ['style'])
        self.assertEqual(payload['pinned'][0]['entry_id'], 'a')
        self.assertNotIn('text', payload['pinned'][0])
        self.assertEqual(next_preview['result']['items'][1], first['result']['items'][1])

    def test_bounds_revoked_context_and_wrong_target(self):
        for args in [dict(count=True), dict(draw_seed=-1), dict(count=51), dict(locked=['prompt']),
                     dict(position=1), dict(seed=15), dict(exclude=[{}])]:
            with self.subTest(args=args), self.assertRaises(CliError):
                self.preview(engine='native', **args)
        with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: None), self.assertRaises(CliError):
            plugins.call_capability('draw.preview', dict(BASE, engine='native'), plugin='extractor')
        result = self.preview(engine='native')
        with patch.object(self.entry.run_api, 'submission_target', return_value=('other', 'other')):
            with self.assertRaises(CliError) as stale:
                self.apply(result)
            self.assertEqual(stale.exception.code, 'stale_preview')
        with patch.object(self.entry.mix, '_MAX_DRAW_BYTES', 10), self.assertRaises(CliError):
            plugins.call_capability('draw.preview', dict(BASE, engine='native'), plugin='extractor')
        self.assertEqual(self.apply(result), result)

    def test_revocation_draft_revision_and_immutable_preview(self):
        result = self.preview(engine='native')
        original = result['result']['items'][0]['text']
        result['result']['items'][0]['text'] = 'forged'
        for role, address, tag in [('admin', '127.0.0.1', 'other'), ('admin', '127.0.0.1', None),
                                   ('viewer', '127.0.0.1', 'one'), ('admin', '192.0.2.1', 'one')]:
            with plugins.request_context(role, address, browser_check=lambda: tag), self.assertRaises(CliError):
                self.apply(result)
        self.assertEqual(self.apply(result)['result']['items'][0]['text'], original)
        preview = self.preview(engine='native')
        draft.save(draft.get('d1'))
        with self.assertRaises(CliError) as conflict:
            self.apply(preview)
        self.assertEqual(conflict.exception.code, 'draft_conflict')

    def test_late_response_cannot_overwrite_newer_preview(self):
        entered, resume = threading.Event(), threading.Event()
        original = draw.preview

        def blocked(*args, **kwargs):
            entered.set()
            self.assertTrue(resume.wait(5))
            return original(*args, **kwargs)

        def earlier():
            with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: 'one'):
                return self.preview(engine='native')

        with ThreadPoolExecutor(1) as pool:
            with patch.object(draw, 'preview', blocked):
                slow = pool.submit(earlier)
                self.assertTrue(entered.wait(5))
            try:
                current = self.preview(engine='native', draw_seed=39)
            finally:
                resume.set()
            with self.assertRaises(CliError) as stale:
                slow.result()
            self.assertEqual(stale.exception.code, 'stale_preview')
            self.assertEqual(self.apply(current), current)


if __name__ == '__main__':
    unittest.main()
