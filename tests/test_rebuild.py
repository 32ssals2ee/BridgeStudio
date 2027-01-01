"""Isolated release-profile integration checks. No live ComfyUI, old home or user images."""
import base64
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
import zlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import source_release


def picture(n=1):
    def chunk(key, body):
        return struct.pack('>I', len(body)) + key + body + struct.pack('>I', zlib.crc32(key + body))
    params = (f'orchard {n}, <lora:Ink{n}:0.75:0.5>\nNegative prompt: dust {n}\n'
              f'Steps: 12, Sampler: Euler, CFG scale: 6, Seed: {n}, Size: 480x320, Model: Sample')
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>2I5B', 480, 320, 8, 2, 0, 0, 0)) +
            chunk(b'tEXt', b'parameters\0' + params.encode()) +
            chunk(b'IDAT', zlib.compress((b'\0' + bytes([n, 12, 40]) * 480) * 320)) + chunk(b'IEND', b''))


class Rebuild(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(prefix='bridge-rebuild-')
        cls.addClassCleanup(tmp.cleanup)
        cls.base = Path(tmp.name)
        cls.app = cls.base / 'app'
        for path, content in source_release.collect().items():
            target = cls.app / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        for key in list(os.environ):
            if key.startswith(('INTAKE_', 'EXTRACTOR_', 'TAG_LIBRARY_', 'PREVIZ_', 'AGENT_BRIDGE_')):
                del os.environ[key]
        os.environ.update(AGENT_BRIDGE_ROOT=str(cls.app), AGENT_BRIDGE_HOME=str(cls.app))
        sys.path[:0] = [str(cls.app / 'py'), str(cls.app / 'web')]
        from agentbridge import plugins
        cls.plugins = plugins

    def setUp(self):
        home = tempfile.TemporaryDirectory(dir=self.base)
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.state = self.home / '.state' / 'intake'
        from agentbridge import config
        os.environ['AGENT_BRIDGE_HOME'] = str(self.home)
        # Keep framework resolution inside the synthetic home, even with cached config.
        override = patch.object(config, 'data_root', return_value=self.home)
        override.start()
        self.addCleanup(override.stop)
        ctx = self.plugins.request_context('admin', '127.0.0.1')
        ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)
        self.plugins.discover(refresh=True)
        self.assertEqual(self.plugins.errors(), [])
        self.routes = {(m, p): h for m, p, h in self.plugins.all_routes()}
        lora_scan = patch('agentbridge.services.lora.scan_loras', return_value=[])
        self.scan_loras = lora_scan.start()
        self.addCleanup(lora_scan.stop)

    def call(self, path, body=None, **query):
        handler = self.routes['GET' if body is None else 'POST', '/api/' + path]
        return self.plugins.call_route(handler, {k: [str(v)] for k, v in query.items()}, body or {})

    def scan(self, n=1):
        return self.call('intake/scan', {'name': 'image.png', 'data_b64': base64.b64encode(picture(n)).decode()})

    def save(self, n=1, **opts):
        return self.call('intake/import', {'upload': self.scan(n)['upload'], 'targets': ['prompt', 'style'], **opts})

    def test_version_is_read_only(self):
        dest = self.base / 'untouched'
        subprocess.run([sys.executable, '-I', '-B', str(self.app / 'py/main.py'), '--version'],
                       env=dict(os.environ, AGENT_BRIDGE_HOME=str(dest)), check=True, capture_output=True)
        self.assertFalse(dest.exists())

    def test_conflict(self):
        ctx = self.plugins.PluginContext('demo', self.app / 'plugins' / 'demo', {'api': 2})
        with self.assertRaises(ValueError):
            ctx.register_route('POST', '/api/intake/import', lambda: None)
        ctx.register_route('GET', '/api/demo/items', lambda: [])
        with self.assertRaises(ValueError):
            ctx.register_route('GET', '/api/demo/items', lambda: [])

    def test_first_run_and_legacy(self):
        self.assertFalse(any(p.is_dir() for p in self.base.iterdir() if p not in (self.app, self.home)))
        result = self.save()
        self.assertEqual([row['ok'] for row in result['results']], [True, True])
        path = self.state / 'libraries/prompts/prompts.json'
        self.assertIn('orchard 1', json.loads(path.read_text(encoding='utf-8-sig'))[0]['p'])
        imported = self.call('extractor/v1/import', {'path': str(path), 'dry_run': False})
        self.assertEqual(imported['added'], 1)

    def test_extractor_and_workflow_text_boundary(self):
        from agentbridge import registry
        from agentbridge.output import CliError
        from agentbridge_plugin_extractor.terminal_core import TerminalStore, TerminalCoreError

        store = TerminalStore(self.home / 'long-text')
        text = '🌟' * 999_999 + '尾'
        saved = store.save(text)
        self.assertEqual(store.get_entry(saved['library_id'], saved['id'])['text'], text)
        library = store.import_entries([text])['library_id']
        key = store.list_entries(library)['items'][0]['id']
        self.assertEqual(store.render(library, key)['text'], text)
        spec = dict(id='long-text', fields=[dict(key='positive', node='1', input='text', type='text')],
                    defaults={'positive': text})
        graph = {'1': dict(class_type='CLIPTextEncode', inputs=dict(text=text))}
        registry.register(spec, graph=graph)
        over = dict(spec, defaults={'positive': text + '尾'})
        with self.assertRaises(CliError):
            registry.register(over, overwrite=True, graph=graph)
        with self.assertRaises(CliError):
            registry.apply_values(graph, over, {})
        with self.assertRaises(CliError):
            registry.validate_param_shape(over, {})
        graph['1']['inputs']['text'] += '尾'
        with self.assertRaises(CliError):
            registry.register(spec, overwrite=True, graph=graph)
        loaded = registry.get(spec['id'])
        self.assertEqual(loaded['defaults']['positive'], text)
        self.assertEqual(registry.load_graph(loaded)['1']['inputs']['text'], text)
        registry.validate_param_shape(spec, dict(positive=text))
        with self.assertRaises(CliError):
            registry.validate_param_shape(spec, dict(positive=text + '尾'))
        with self.assertRaises(TerminalCoreError):
            store.save(text + '尾')
        template = store.save('[CHARACTER]' * 2)
        with self.assertRaises(TerminalCoreError):
            store.render(template['library_id'], template['id'], dict(character=text))

    def test_extractor_page_crosses_libraries_and_keeps_filtered_counts(self):
        from agentbridge_plugin_extractor.terminal_core import TerminalStore

        store = TerminalStore(self.home / 'books')
        store.save('needle manual')
        manual = store.list_entries()['library_id']
        first = store.import_entries(['needle first', 'needle next', 'other'])['library_id']
        last = store.import_entries(['needle last'])['library_id']
        chosen = store.list_entries(first)['items'][1]['id']
        store.set_favorite(first, chosen, True)
        ids = [first, manual, first, last]
        page = store.list_entries_multi(ids, query='needle', cursor='1', limit=2)
        self.assertEqual(page['library_ids'], [first, manual, last])
        self.assertEqual([lib['total'] for lib in page['libraries']], [2, 1, 1])
        self.assertEqual((page['total'], page['next_cursor']), (4, 3))
        self.assertEqual([row['library_id'] for row in page['items']], [first, manual])
        self.assertEqual([row['id'] for row in store.list_entries_multi(ids, favorite=True)['items']], [chosen])
        self.assertEqual(store.list_entries_multi(ids, cursor=5)['items'], [])

    def test_extractor_case_insensitive_query_is_optional_and_page_stable(self):
        from agentbridge_plugin_extractor.terminal_core import TerminalStore

        store = TerminalStore(self.home / 'case-search')
        first = store.import_entries([
            'MiXeD nEeDlE first',
            'NEEDLE second',
            'unmatched row',
        ])['library_id']
        second = store.import_entries(['nEeDlE third'])['library_id']
        libraries = [first, second]
        exact = store.list_entries_multi(libraries, query='needle', limit=2)
        explicit_exact = store.list_entries_multi(
            libraries, query='needle', limit=2, ignore_case=False
        )
        self.assertEqual((exact['total'], exact['items']), (0, []))
        self.assertEqual((explicit_exact['total'], explicit_exact['items']), (0, []))
        page_one = store.list_entries_multi(
            libraries, query='needle', cursor=None, limit=2, ignore_case=True
        )
        page_two = store.list_entries_multi(
            libraries, query='needle', cursor='2', limit=2, ignore_case=True
        )
        self.assertEqual((page_one['total'], page_one['next_cursor']), (3, 2))
        self.assertEqual((page_two['total'], page_two['next_cursor']), (3, None))
        self.assertEqual([lib['total'] for lib in page_one['libraries']], [2, 1])
        keys = [row['id'] for page in (page_one, page_two) for row in page['items']]
        self.assertEqual((len(keys), len(set(keys))), (3, 3))
        manual = store.save('Manual MiXeD nEeDlE')['library_id']
        self.assertEqual(
            store.list_entries(manual, query='needle', ignore_case=False)['total'], 0
        )
        self.assertEqual(
            store.list_entries(manual, query='needle', ignore_case=True)['total'], 1
        )

    def test_extractor_rejects_corrupt_slots_before_appending(self):
        from agentbridge_plugin_extractor.terminal_core import TerminalCoreError, TerminalStore

        root = self.home / 'books'
        store = TerminalStore(root)
        slots = {'color': ['blue']}
        library = store.import_entries(['first'], slots=slots)['library_id']
        path = root / 'libraries' / 'imported' / library / 'slots.json'
        payload = dict(payload=['second'], library_id=library, slots=slots)
        for original in (b'{"profiles":{"default":{"color":"red"}}}', b'null'):
            path.write_bytes(original)
            for dry_run in (True, False):
                with self.subTest(original=original, dry_run=dry_run):
                    with self.assertRaises(TerminalCoreError) as error:
                        store.import_payload(**payload, dry_run=dry_run)
                    self.assertEqual(error.exception.code, 'DATA_CORRUPT')
                    self.assertEqual(path.read_bytes(), original)
                    self.assertEqual(TerminalStore(root).list_entries(library)['total'], 1)

        path.write_bytes(b'{"color":["red"]}')
        self.assertEqual(store.import_payload(**payload)['added'], 1)
        self.assertEqual(store.get_slots(library)['profiles']['default'], slots)

    def test_offline_status_on_http_error(self):
        import agentbridge_plugin_extractor as extractor
        with patch.object(extractor, '_comfy_cache', {}), patch.object(extractor.ComfyClient, 'probe', return_value=None):
            self.assertFalse(extractor._comfy_up())

    def test_prompt_library_legacy_names_and_mirrors(self):
        self.save(targets=['prompt'])
        legacy = self.state / 'libraries/prompts/prompts.json'
        entries = json.loads(legacy.read_text(encoding='utf-8-sig'))
        entries.append(dict(i='2', n='Example name', p='a second entry'))
        legacy.write_text(json.dumps(entries), encoding='utf-8')
        page = self.call('intake/prompts/cards', {'lib': 'default-prompts'})
        self.assertEqual(page['total'], 2)
        item = page['items'][1]
        self.assertEqual((item['label'], item['n']), ('Example name', ''))
        self.call('annotations/update', dict(type='prompt', id=item['key'], favorite=True))
        self.assertEqual(self.call('intake/prompts/cards', {'favorite': True})['items'], [item])
        legacy.write_text('[', encoding='utf-8')
        page = self.call('intake/prompts/cards', {})
        self.assertEqual(page['total'], 1)
        self.assertTrue(page['warnings'])

    def test_prompt_library_embedded_workflow_keeps_seed_and_rejects_plain_image(self):
        from io import BytesIO
        from PIL import Image, PngImagePlugin
        from agentbridge.output import CliError
        graph = '{"1":{"class_type":"KSampler","inputs":{"seed":18446744073709551615}}}'
        info = PngImagePlugin.PngInfo()
        info.add_text('prompt', graph)
        buf = BytesIO()
        Image.new('RGB', (8, 8)).save(buf, format='PNG', pnginfo=info)
        body = dict(workflow_only=True, data_b64=base64.b64encode(buf.getvalue()).decode())
        self.assertEqual(self.call('intake/scan', body), dict(text=graph))
        with self.assertRaises(CliError):
            self.call('intake/scan', dict(body, data_b64=base64.b64encode(picture()).decode()))

    def test_manual_style_and_prompt_share_one_plain_image_after_reopen(self):
        from agentbridge.output import CliError
        from io import BytesIO
        from PIL import Image
        from urllib.parse import parse_qs, urlsplit

        buf = BytesIO()
        Image.new('RGB', (240, 180), 'peachpuff').save(buf, format='PNG')
        scope = self.call('intake/assets/scope')['scope']
        self.assertEqual(self.call('intake/recipes', scope=scope)['counts']['recipe'], 0)
        groups = [dict(stage='k2', active=False, loras=[
            dict(name='Ink', active=True, model_weight=.7500001, clip_weight=0),
            dict(name='Ink', active=False, model_weight=-.4, clip_weight=.1)])]
        payload = dict(scope=scope, targets=['default-prompts', 'default-styles'], slug='桃花',
                       positive='garden, <lora:Ink:0.75>', negative='fog', style_words='paper wash',
                       groups=groups, image_b64=base64.b64encode(buf.getvalue()).decode(), keep_original=False)
        with self.plugins.request_context('viewer', '127.0.0.1'), self.assertRaises(CliError):
            self.call('intake/prompts/save', payload)
        first = self.call('intake/prompts/save', payload)
        self.assertTrue(first['preview_ready'])
        self.assertFalse(first['has_original'])
        image = {k: first[k] for k in ('scope', 'resource_id', 'version')}
        self.assertEqual(self.call('intake/prompts/save', payload), dict(first, duplicate=True))
        before = self.call('intake/assets', **image)
        self.assertEqual(before['style']['source'], 'text')
        self.assertEqual(before['style']['groups'], groups)
        self.assertEqual(before['style']['style_words'], payload['style_words'])
        self.assertEqual(before['collections'], sorted(payload['targets']))
        self.assertEqual([v['role'] for v in before['variants']], ['preview'])
        with self.assertRaises(CliError):
            self.call('intake/assets/original', **image)

        # 为同一例图另存一种搭配，保留原卡和原配方。
        linked = dict(scope=scope, targets=payload['targets'], image=image, slug='另一版',
                      positive='peach branch', negative='dark ink', style_words='blue chalk')
        second = self.call('intake/prompts/save', linked)
        self.assertNotEqual(first['resource_id'], second['resource_id'])
        self.assertEqual(self.call('intake/assets', **image), before)
        self.plugins.discover(refresh=True)
        self.routes = {(m, p): h for m, p, h in self.plugins.all_routes()}
        self.assertEqual(self.call('intake/prompts/save', linked), dict(second, duplicate=True))
        for body in (payload, linked):
            card, = self.call('intake/prompts/cards', dict(lib='default-prompts', q=body['positive']))['items']
            self.assertEqual((card['p'], card['n']), (body['positive'], body['negative']))
            url = urlsplit(card['image_url'])
            response = self.plugins.call_route(self.routes['GET', url.path], parse_qs(url.query), {})
            self.assertEqual(response[2][8:12], b'WEBP')
            filters = json.dumps(dict(collection='default-styles', q=body['style_words']))
            page = self.call('intake/recipes', scope=scope, filters=filters)
            row, = page['items']
            self.assertEqual((row['candidate'], row['lora_count'], row['image_count']), (True, 0, 1))
            self.assertEqual(row['cover']['resource_id'], image['resource_id'])
            detail = self.call('intake/recipes', scope=scope, view='recipe', recipe_id=row['recipe_id'],
                               version=row['version'])['item']
            for key in ('positive', 'negative', 'style_words'):
                self.assertEqual(detail['snapshot'][key], body[key])
            self.assertNotIn('model_version', detail['snapshot'])
            if body is linked:
                self.assertEqual(detail['source']['image'], image)
        self.call('intake/recipes', dict(action='rebuild', scope=scope, revision=page['revision']))
        pictured = self.call('intake/recipes', view='image', **image)['item']
        self.assertCountEqual([r['title'] for r in pictured['recipes']], ['桃花', '另一版'])

    def test_manual_style_accepts_only_style_words_or_disabled_groups(self):
        from agentbridge.output import CliError
        scope = self.call('intake/assets/scope')['scope']
        style = dict(scope=scope, targets=['default-styles'])
        groups = [dict(active=False, loras=[dict(name='Ink', active=True)])]
        for extra in ({}, dict(groups=[dict(loras=[])]), dict(negative='fog'), dict(style_words=', <lora:x:1>'),
                      dict(targets=['default-prompts'], style_words='ink', positive='mountains'),
                      dict(targets=['default-prompts', 'default-styles'], style_words='ink', positive='<lora:x:1>')):
            with self.subTest(extra=extra), self.assertRaises(CliError):
                self.call('intake/prompts/save', dict(style, **extra))
        for extra in (dict(style_words='watercolor'), dict(groups=groups)):
            item = self.call('intake/prompts/save', dict(style, **extra))
            data = self.call('intake/assets', scope=scope, id=item['id'])
            self.assertIsNone(data['prompt'])
            self.assertEqual(data['style']['positive'], '')
        named, = self.call('intake/assets', view='resource', scope=scope,
                           filters=json.dumps(dict(q='watercolor')))['items']
        self.assertEqual(named['caption'], 'watercolor')
        self.assertEqual(self.call('intake/prompts/cards', {})['total'], 0)

    def test_prompt_library_combines_stars_and_keeps_example_separate(self):
        from agentbridge.output import CliError
        self.call('intake/settings', {'legacy_write': False})
        saved = self.save()['asset']
        body = dict(targets=['default-prompts'], positive='garden', negative='fog')
        key = self.call('intake/prompts/save', body)['id']
        self.assertTrue(self.call('intake/prompts/save', body)['duplicate'])
        page = self.call('intake/prompts/cards', {})
        self.assertEqual([item['id'] for item in page['items']], [key, saved['id']])
        row = page['items'][0]
        self.call('annotations/update', dict(type='asset', id=row['key'], favorite=True))
        self.assertEqual(Path(self.call('extractor/v1/data_root')['data_root']), self.home / '.state/extractor/library')
        store = self.plugins.call_capability
        lib = store('prompt.libraries', {}, plugin='extractor')['result']['libraries'][0]['id']
        store('prompt.save', dict(text='garden path', library_id=lib), plugin='extractor')
        entry = store('prompt.list', dict(library=lib), plugin='extractor')['result']['items'][0]
        self.call('extractor/v1/favorite', dict(library_id=lib, entry_id=entry['id'], on=True))
        query = dict(q='garden', favorite=True, limit=1, offset=1)
        found = store('prompt.library.search', query, plugin='intake')['result']
        self.assertEqual((found['total'], found['items'][0]['p']), (2, 'garden path'))
        draw = store('prompt.library.random', dict(q='fog', favorite=True), plugin='intake')['result']
        self.assertEqual(draw['items'][0]['p'], 'garden')
        sample = dict(type='asset', key=row['key'], scope=page['scope'], image_b64=base64.b64encode(picture(2)).decode())
        self.call('intake/prompts/example', sample)
        self.assertTrue(self.call('intake/prompts/cards', {})['items'][0]['image_url'].startswith('data:image/webp;'))
        with self.assertRaises(CliError):
            self.call('intake/prompts/example', dict(sample, scope='other'))
        with self.plugins.request_context('viewer', '127.0.0.1'), self.assertRaises(CliError):
            self.call('intake/prompts/cards', {})

    def test_prompt_fragments_save_search_persist_and_remain_isolated(self):
        from agentbridge.output import CliError

        scope = self.call('intake/assets/scope')['scope']
        rows = [
            ('光影', '  RIM Light 暖橙侧光\n保留换行  '),
            ('服装', '银白外套，肩部细链'),
            ('表情', '微微皱眉、冷笑'),
            ('构图', '三分法构图，前景留白'),
        ]
        saved = []
        for category, text in rows:
            result = self.call('intake/prompts/fragments/save',
                               dict(scope=scope, category=category, text=text))
            self.assertTrue(result['created'])
            self.assertEqual(result['item']['category'], category)
            self.assertEqual(result['item']['text'], text)
            self.assertTrue(result['item']['id'])
            saved.append(result)
        duplicate = self.call('intake/prompts/fragments/save',
                              dict(scope=scope, category='光影', text=rows[0][1]))
        self.assertFalse(duplicate['created'])
        self.assertEqual(duplicate['item'], saved[0]['item'])

        page = self.call('intake/prompts/fragments', dict(scope=scope))
        self.assertEqual(page['scope'], scope)
        self.assertEqual(page['total'], len(rows))
        self.assertEqual({item['id'] for item in page['items']},
                         {row['item']['id'] for row in saved})
        light = self.call('intake/prompts/fragments',
                          dict(scope=scope, category='光影'))
        self.assertEqual([item['text'] for item in light['items']], [rows[0][1]])
        self.assertEqual(light['total'], 1)
        lower = self.call('intake/prompts/fragments', dict(scope=scope, q='rim light'))
        self.assertEqual([item['id'] for item in lower['items']], [saved[0]['item']['id']])
        combined = self.call('intake/prompts/fragments',
                             dict(scope=scope, category='表情', q='冷笑'))
        self.assertEqual([item['text'] for item in combined['items']], [rows[2][1]])
        none = self.call('intake/prompts/fragments', dict(scope=scope, q='不存在的片段'))
        self.assertEqual((none['total'], none['items']), (0, []))

        first = self.call('intake/prompts/fragments', dict(scope=scope, limit=2))
        second = self.call('intake/prompts/fragments',
                           dict(scope=scope, offset=2, limit=2))
        self.assertEqual((first['total'], second['total']), (4, 4))
        ids = [item['id'] for item in first['items'] + second['items']]
        self.assertEqual(sorted(ids), sorted(row['item']['id'] for row in saved))

        self.plugins.discover(refresh=True)
        self.routes = {(m, p): h for m, p, h in self.plugins.all_routes()}
        reopened = self.call('intake/prompts/fragments', dict(scope=scope, category='构图'))
        self.assertEqual([item['text'] for item in reopened['items']], [rows[3][1]])

        self.assertEqual(self.call('intake/prompts/cards', {})['total'], 0)
        card = self.call('intake/prompts/save',
                         dict(scope=scope, targets=['default-prompts'], positive='完整提示词整卡'))
        self.assertTrue(card['id'])
        self.assertEqual(self.call('intake/prompts/cards', {})['total'], 1)
        self.assertEqual(self.call('intake/prompts/cards', {'q': 'RIM Light'})['total'], 0)
        self.assertEqual(self.call('intake/prompts/fragments',
                                   dict(scope=scope, q='完整提示词整卡'))['total'], 0)

        with self.plugins.request_context('viewer', '127.0.0.1'), self.assertRaises(CliError):
            self.call('intake/prompts/fragments/save',
                      dict(scope=scope, category='光影', text='只读不可写'))
        with self.plugins.request_context('viewer', '127.0.0.1'), self.assertRaises(CliError):
            self.call('intake/prompts/fragments', dict(scope=scope))

    def test_prompt_fragments_validate_inputs_and_boundaries(self):
        from agentbridge.output import CliError

        scope = self.call('intake/assets/scope')['scope']
        good = dict(scope=scope, category='光影', text='边缘光')
        for payload in (
            dict(category='光影', text='缺少范围'),
            dict(good, scope=''),
            dict(good, scope='other-scope'),
            dict(good, category=''),
            dict(good, category='画风'),
            dict(good, text=''),
            dict(good, text=' \r\n\t '),
            dict(good, text='前\0后'),
            dict(good, text='字' * 4097),
            dict(good, text=12),
        ):
            with self.subTest(payload=payload), self.assertRaises(CliError):
                self.call('intake/prompts/fragments/save', payload)
        self.assertEqual(self.call('intake/prompts/fragments', dict(scope=scope))['total'], 0)

        maximum = '字' * 4096
        result = self.call('intake/prompts/fragments/save',
                           dict(scope=scope, category='构图', text=maximum))
        self.assertTrue(result['created'])
        self.assertEqual(result['item']['text'], maximum)
        self.assertEqual(self.call('intake/prompts/fragments', dict(scope=scope, q='%'))['total'], 0)
        self.assertEqual(self.call('intake/prompts/fragments', dict(scope=scope, q='_'))['total'], 0)
        for query in (
            dict(scope=scope, category='画风'),
            dict(scope=scope, offset=-1),
            dict(scope=scope, limit=0),
            dict(scope=scope, limit=49),
        ):
            with self.subTest(query=query), self.assertRaises(CliError):
                self.call('intake/prompts/fragments', query)

    def test_prompt_fragments_concurrent_save_is_idempotent(self):
        scope = self.call('intake/assets/scope')['scope']
        payload = dict(scope=scope, category='服装', text='并发保存只产生一条')

        def save(_):
            with self.plugins.request_context('admin', '127.0.0.1'):
                return self.call('intake/prompts/fragments/save', payload)

        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(save, range(12)))
        self.assertEqual(sum(bool(result['created']) for result in results), 1)
        self.assertEqual(len({result['item']['id'] for result in results}), 1)
        page = self.call('intake/prompts/fragments', dict(scope=scope, category='服装'))
        self.assertEqual((page['total'], len(page['items'])), (1, 1))

    def test_ephemeral_scan_and_direct_import(self):
        body = {'data_b64': base64.b64encode(picture(7)).decode(), 'temporary': True}
        before = set(self.state.rglob('*'))
        info = self.call('intake/scan', body)
        self.assertTrue(info['ok'])
        self.assertNotIn('upload', info)
        self.assertFalse(info['lora_checked'])
        self.assertNotIn('missing_loras', info)
        self.assertEqual(info['sampler']['seed_text'], '7')
        self.assertEqual(set(self.state.rglob('*')), before)
        for kind in ('prompt', 'style'):
            data = self.call('intake/import', dict(body, targets=[kind]))
            self.assertEqual(data['asset']['sha256'], info['content_id'])
            self.assertTrue(data['results'][0]['ok'])
        self.assertFalse(list(self.state.glob('ingest-*')))
        self.assertFalse(list((self.state / 'uploads').iterdir()))
        self.assertEqual(len(list(self.state.rglob('*.png'))), 1)
        self.assertEqual(len(self.call('intake/assets')['items']), 1)

    def test_scan_checks_only_active_loras_using_the_framework_inventory(self):
        self.scan_loras.return_value = [{'rel': 'style/INK7.safetensors'}]
        with patch('agentbridge.services.models.inventory') as models:
            meta = self.call('intake/scan', {'data_b64': base64.b64encode(picture(7)).decode(), 'temporary': True})
            self.assertTrue(meta['lora_checked'])
            self.assertEqual(meta['missing_loras'], [])
            missing = self.scan(8)
            self.assertEqual(missing['missing_loras'], ['Ink8'])
            self.assertIn('本地缺少 LoRA：Ink8', missing['warnings'])
            self.assertTrue(missing['ok'])
            direct = self.call('intake/import', {'data_b64': base64.b64encode(picture(9)).decode(),
                                                 'targets': ['prompt']})
            self.assertTrue(direct['results'][0]['ok'])
            self.assertEqual(direct['missing_loras'], ['Ink9'])
            self.assertNotIn('lora_references', direct)
            self.scan_loras.assert_called_once_with(with_meta=False, source='auto')
            models.assert_not_called()

    def test_intake_routes_and_capabilities_share_each_loaded_package(self):
        import agentbridge_plugin_intake as first
        self.assertIs(first.api, first.capabilities.core)
        self.assertIs(first.libraries, first.capabilities.libs)
        self.assertTrue(self.plugins.reload_plugin('intake')['loaded'])
        import agentbridge_plugin_intake as second
        self.assertIsNot(second.api, first.api)
        self.assertIs(second.api, second.capabilities.core)
        self.assertIsNot(second.libraries, first.libraries)
        self.assertIs(second.libraries, second.capabilities.libs)
        with self.assertRaises(self.plugins.CliError) as denied:
            self.plugins.set_enabled('intake', False)
        self.assertEqual(denied.exception.code, 'forbidden')
        policy = self.plugins.permissions
        with patch.object(policy, 'CORE_PLUGINS', policy.CORE_PLUGINS - {'intake'}):
            self.addCleanup(self.plugins.set_enabled, 'intake', True)
            self.plugins.set_enabled('intake', False)
        self.assertNotIn('agentbridge_plugin_intake.intake_core.api', sys.modules)
        self.assertFalse(any(path.startswith('/api/intake/') for _, path, _ in self.plugins.all_routes()))

    def test_intake_switch_keeps_running_import_and_external_library_in_original_instance(self):
        from agentbridge import config, instances
        from agentbridge_plugin_intake.intake_core import api

        local_config = patch.multiple(config, _active_path=self.home / 'config.json', _cache=None)
        local_config.start()
        self.addCleanup(local_config.stop)
        first, second = self.home / 'first-output', self.home / 'second-output'
        for folder, seed in ((first, 41), (second, 42)):
            folder.mkdir()
            (folder / 'frame.png').write_bytes(picture(seed))
        instances.update_instance('default', {'output_dir': str(first)})
        instances.add_instance({'id': 'second', 'output_dir': str(second)})
        external = self.home / 'external'
        self.call('intake/settings', {'prompt_library_dir': str(external)})
        self.scan_loras.return_value = ['Ink41.safetensors']
        self.assertEqual(self.call('intake/scan', {'path': 'frame.png'})['missing_loras'], [])
        entered, release = threading.Event(), threading.Event()
        load_settings = api.load_settings

        def pause_first(state, *args, **kwargs):
            settings = load_settings(state, *args, **kwargs)
            if state == self.state and not entered.is_set():
                entered.set()
                self.assertTrue(release.wait(30))
            return settings

        def save_frame():
            with self.plugins.request_context('admin', '127.0.0.1'):
                return self.call('intake/import', {'path': 'frame.png', 'targets': ['prompt']})

        with patch.object(api, 'load_settings', pause_first), ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(save_frame)
            try:
                self.assertTrue(entered.wait(15))
                instances.switch_instance('second')
                self.scan_loras.return_value = ['Ink42.safetensors']
                self.assertEqual(save_frame()['missing_loras'], [])
                with self.assertRaises(api.CliError):
                    self.call('intake/scan', {'path': str(first / 'frame.png')})
            finally:
                release.set()
            result = pending.result()
            self.assertTrue(result['results'][0]['ok'])
            self.assertFalse(result['lora_checked'])
        self.assertEqual(self.scan_loras.call_count, 2)
        self.assertEqual(self.call('intake/prompts')['items'][0]['p'].split(',')[0], 'orchard 42')
        instances.switch_instance('default')
        self.assertEqual(self.call('intake/settings')['effective']['prompt_library_dir'], str(external))
        self.assertEqual(self.call('intake/prompts')['items'][0]['p'].split(',')[0], 'orchard 41')

    def test_lora_warnings_are_unique_across_sampling_stages(self):
        self.scan_loras.return_value = ['Brush.pt']
        meta = {'ok': True, 'warnings': ['prior'], 'groups': [
            {'loras': [{'name': 'Ink'}, {'name': 'Paper', 'active': False}]},
            {'loras': [{'name': 'art/INK.safetensors'}, {'name': 'brush'}]},
        ]}
        with patch('agentbridge_plugin_intake.intake_core.api.scan', return_value=meta):
            result = self.call('intake/scan', {})
        self.assertEqual(result['missing_loras'], ['Ink'])
        self.assertEqual(result['warnings'], ['prior', '本地缺少 LoRA：Ink'])

    def test_scan_skips_disabled_loras_and_unknown_inventory(self):
        rows = [{'name': 'off', 'active': False}]
        meta = {'ok': True, 'groups': [{'loras': rows}], 'warnings': []}
        with patch('agentbridge_plugin_intake.intake_core.api.scan', return_value=meta):
            self.call('intake/scan', {})
            self.scan_loras.assert_not_called()
            rows.append({'name': 'active'})
            self.scan_loras.side_effect = OSError('unavailable')
            with patch.object(self.plugins.PluginContext, 'log') as log:
                result = self.call('intake/scan', {})
            self.assertIn('OSError', log.call_args.args[0])
            self.assertFalse(result['lora_checked'])
            self.assertNotIn('missing_loras', result)
            self.assertEqual(result['warnings'], [])

    def test_cached_upload_thumbnail(self):
        from agentbridge_plugin_intake.intake_core import thumbs
        info = self.scan(12)
        self.assertTrue(info['upload'])
        try:
            thumbs.pillow_image()
        except ImportError:
            self.assertFalse(info['thumb_url'])
            return
        from urllib.parse import parse_qs, urlsplit
        link = urlsplit(info['thumb_url'])
        self.assertEqual(link.path, '/api/intake/thumb')
        digest = parse_qs(link.query)['h'][0]
        self.assertRegex(digest, '^[0-9a-f]{40}$')
        self.assertEqual(self.call('intake/thumb', h=digest)[2][8:12], b'WEBP')

    def test_style_uses_indexed_preview(self):
        from agentbridge_plugin_intake.intake_core.errors import CliError
        saved = self.call('intake/import', {'data_b64': base64.b64encode(picture(14)).decode(),
                                            'targets': ['style'], 'slug': 'studio-test'})['asset']
        item, = self.call('intake/styles')['items']
        digest = saved['sha256']
        self.assertFalse(list(self.state.rglob('*.jpg')))
        self.assertFalse(list((self.state / 'thumbs').rglob('*.webp')))
        self.assertEqual(item['thumb_url'], '/api/intake/thumb?h=' + digest)
        if saved['preview_ready']:
            self.assertEqual(self.call('intake/thumb', h=digest)[2],
                             self.call('intake/assets/preview', id=saved['id'])[2])
        self.call('intake/assets', {'action': 'trash', 'id': saved['id']})
        with self.assertRaises(CliError):
            self.call('intake/thumb', h=digest)
        self.call('intake/settings', {'asset_root': 'second-index'})
        self.save(15)
        with self.assertRaises(CliError):
            self.call('intake/thumb', h=digest)

    def test_index_lifecycle(self):
        dest = self.home / 'custom'
        self.call('intake/settings', {'asset_root': str(dest), 'legacy_write': False,
                                     'preview_dir': str(self.home / 'mini')})
        self.assertTrue(self.scan()['ok'])
        self.assertFalse(list(dest.rglob('*.sqlite3')))
        a = self.save(tags=['Ink'], targets=['prompt'])['asset']
        self.assertFalse(self.call('intake/assets', id=a['id'])['style'])
        b = self.save(tags=['sky'], targets=['style'])['asset']
        self.assertEqual(a['id'], b['id'])
        self.assertTrue(b['duplicate'])
        self.assertEqual(len(list((dest / 'originals').rglob('*.png'))), 1)
        self.assertFalse(list(self.state.rglob('*.jpg')))
        self.assertTrue((dest / 'index/assets.sqlite3').exists())
        hit = self.call('intake/assets', tag='ink', q='orchard')['items'][0]
        self.assertEqual(hit['id'], a['id'])
        self.assertEqual(self.call('intake/assets/facets')['tags'], ['ink', 'sky'])
        self.assertTrue(self.call('intake/assets/lookup', sha256=a['sha256'])['items'])
        data = self.call('intake/assets', id=a['id'])
        self.assertNotIn('storage_key', str(data))
        self.assertEqual(data['style']['groups'][0]['loras'][0]['clip_weight'], 0.5)
        from agentbridge_plugin_intake.intake_core import thumbs
        try:
            image = thumbs.pillow_image()
        except ImportError:
            self.assertFalse(hit['preview_ready'])
        else:
            import io
            code, headers, raw = self.call('intake/assets/preview', id=a['id'])
            self.assertEqual(code, 200)
            with image.open(io.BytesIO(raw)) as thumb:
                self.assertEqual(thumb.size, (160, 107))
            self.assertEqual(len(list((self.home / 'mini').rglob('*.webp'))), 1)
        self.call('intake/assets', {'action': 'trash', 'id': a['id']})
        self.assertEqual(self.call('intake/assets')['items'], [])
        self.assertEqual(len(self.call('intake/assets', trash='1')['items']), 1)
        self.call('intake/assets', {'action': 'restore', 'id': a['id']})
        self.assertEqual(len(self.call('intake/assets')['items']), 1)
        from agentbridge.output import CliError
        with self.assertRaises(CliError):
            self.call('intake/settings', {'original_image_dir': str(dest / 'move')})

    def test_same_node_lora_sync_respects_explicit_text(self):
        from agentbridge import registry
        graph = {'1': {'class_type': 'Combined', 'inputs': {'text': 'initial'}}}
        text = {'key': 'prompt', 'node': '1', 'input': 'text', 'type': 'text'}
        stack = {'key': 'stack', 'node': '1', 'input': 'loras', 'type': 'loras'}
        spec = {'id': 'combined', 'fields': [text, stack]}
        params = {'prompt': 'orchard', 'stack': [{'name': 'Ink', 'strength': 0.75, 'clipStrength': 0}]}
        for values in (params, dict(reversed(list(params.items())))):
            result = registry.apply_values(graph, spec, values)['1']['inputs']
            self.assertEqual(result['text'], 'orchard')
            self.assertEqual(float(result['loras']['__value__'][0]['clipStrength']), 0)
        spec['fields'] = [stack]
        result = registry.apply_values(graph, spec, {'stack': params['stack']})
        self.assertIn('<lora:Ink:', result['1']['inputs']['text'])

    def test_random_mix(self):
        from agentbridge import registry
        from agentbridge.output import CliError
        from agentbridge.services import run_api
        self.call('intake/settings', {'legacy_write': False})
        self.assertEqual(len(self.call('extractor/v1/mix/sources')['libraries']), 2)
        self.save(1, tags=['garden'])
        self.save(2, tags=['garden'])
        spec = {'id': 'mock', 'prompt_slot': 'text', 'fields': [
            {'key': key, 'type': kind, 'node': '1', 'input': key if key != 'stack' else 'loras'}
            for key, kind in [('text', 'text'), ('negative', 'text'), ('stack', 'loras'), ('seed', 'seed'), ('steps', 'int')]]}
        from agentbridge_plugin_extractor.mix import _fields
        for word in ('水彩', '油画'):
            pair = _fields(spec, {'positive': 'flower'}, {'positive': word}, 1)
            self.assertEqual(pair['text'], 'flower, ' + word)
        self.assertEqual(_fields(spec, {'positive': 'sky'}, {'positive': 'sky'}, 1)['text'], 'sky')
        options = {'workflow': 'mock', 'count': 4, 'unique': True, 'prompt_tag': 'garden', 'seed': '42'}
        preview = 'extractor/v1/mix/preview'
        send = 'extractor/v1/mix/submit'
        graph = {'1': {'class_type': 'Example', 'inputs': {}},
                 '2': {'class_type': 'CheckpointLoaderSimple', 'inputs': {'ckpt_name': 'Sample.safetensors'}}}
        info = {'Example': {'input': {'required': {'loras': ['LORA_STACK']}}},
                'LoraLoader': {'input': {'required': {'lora_name': [['Ink1.safetensors', 'Ink2.safetensors']]}}},
                'CheckpointLoaderSimple': {'input': {'required': {'ckpt_name': [['Sample.safetensors']]}}}}
        with patch.object(registry, 'get', return_value=spec), patch.object(registry, 'load_graph', return_value=graph), \
                patch.object(run_api, 'ComfyClient') as client, patch.object(run_api, 'submit') as submit:
            client.return_value.alive.return_value = True
            client.return_value.object_info_for.return_value = info
            batch = self.call(preview, options)
            self.assertEqual(batch['jobs'], self.call(preview, options)['jobs'])
            self.assertEqual(len({(j['prompt_asset'], j['style_asset']) for j in batch['jobs']}), 4)
            for j in batch['jobs']:
                params = j['params']
                self.assertNotIn('<lora:', params['text'])
                self.assertEqual(params['negative'], 'dust ' + str(j['style_asset']))
                self.assertEqual(params['stack'][0]['strength'], 0.75)
                self.assertEqual(params['stack'][0]['clipStrength'], 0.5)
                self.assertEqual(params['steps'], 12)
            with self.assertRaises(CliError):
                self.call(preview, dict(options, count=5))
            ticket = {'preview_id': batch['preview_id']}
            with self.assertRaises(CliError):
                self.call(send, ticket)
            submit.assert_not_called()
            submit.side_effect = [{'prompt_id': 'one'}, CliError('comfy_down', 'offline')]
            sent = self.call(send, dict(ticket, confirm=True))
            self.assertEqual(sent['queued'], 1)
            self.assertEqual(sent['items'][1]['error'], 'comfy_down')
            self.assertEqual(submit.call_count, 2)
            self.assertTrue(submit.call_args.kwargs['validate'])
            with self.assertRaises(CliError):
                self.call(send, dict(ticket, confirm=True))
            spec['fields'] = [f for f in spec['fields'] if f['key'] != 'stack']
            with self.assertRaisesRegex(CliError, 'LoRA'):
                self.call(preview, options)


if __name__ == '__main__':
    unittest.main()
