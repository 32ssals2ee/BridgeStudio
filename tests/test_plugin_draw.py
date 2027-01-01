"""从作者目录、API 2 安装和实际进程能力验证抽取扩展。"""
import contextlib
import copy
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / 'examples/plugins'


def manifest(folder):
    return json.loads((folder / 'manifest.json').read_bytes())


def save(folder, meta):
    (folder / 'manifest.json').write_text(json.dumps(meta), encoding='utf8')


class DrawHost(unittest.TestCase):
    def setUp(self):
        global plugins, packages, CliError
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.base = self.root / 'plugins'
        self.base.mkdir()
        stack.enter_context(patch.dict(os.environ, AGENT_BRIDGE_ROOT=str(self.root),
                                      AGENT_BRIDGE_HOME=str(self.root / 'state')))
        stack.enter_context(patch.object(sys, 'path', [str(ROOT / 'py'), *sys.path]))
        stack.enter_context(patch.dict(sys.modules))
        for name in list(sys.modules):
            if name == 'agentbridge' or name.startswith('agentbridge.'):
                del sys.modules[name]
        from agentbridge import plugins, plugin_packages as packages
        from agentbridge.output import CliError
        stack.callback(self.retire)

    def retire(self):
        for ctx in plugins.discover():
            plugins._retire(ctx)
        plugins._publish_loaded([])

    @contextlib.contextmanager
    def error(self, code):
        with self.assertRaises(CliError) as raised:
            yield
        self.assertEqual(raised.exception.code, code)

    def tool(self, *args):
        proc = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', str(ROOT / 'tools/draw_author.py'), *args],
                              cwd=self.root, capture_output=True, encoding='utf8', timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def add(self, pid, alias=None):
        folder = shutil.copytree(EXAMPLES / pid, self.base / (alias or pid))
        if alias:
            save(folder, dict(manifest(folder), id=alias))
        return folder

    def enable(self, pid):
        result = plugins.set_enabled(pid, True)
        self.assertTrue(result['loaded'], plugins.errors())

    def test_two_sources_scope_paging_and_lifecycle(self):
        first = self.add('draw_pack')
        second = self.add('draw_pack', 'other_pack')
        meta = manifest(second)
        meta['draw'][0]['data'] = dict(file='looks.json', mapping={'entry_id': 'sku', 'style': 'tint'})
        save(second, meta)
        (second / 'looks.json').write_text('[{"sku":"s42","tint":"other"}]', encoding='utf8')
        (second / 'plugin.py').write_text('raise RuntimeError()', encoding='utf8')
        original = (first / 'styles.csv').read_bytes()
        self.enable('draw_pack')
        self.enable('other_pack')
        rows = plugins.draw_providers('source')
        self.assertEqual([row['provider'] for row in rows], ['draw_pack', 'other_pack'])
        workers = {ctx.plugin_id: ctx._worker for ctx in plugins.discover()}
        self.assertFalse(any(w._children for w in workers.values()))
        self.assertNotIn('data', rows[0])
        rows[0]['fields'].clear()
        self.assertTrue(plugins.draw_providers()[0]['fields'])
        with self.error('capability_ambiguous'):
            plugins.call_draw('source', 'styles', {})
        with self.error('draw_version_conflict'):
            plugins.call_draw('source', 'styles', {}, provider='other_pack', version='2.0')
        self.assertFalse(any(w._children for w in workers.values()))
        query = dict(limit=1, scope=['style'], filters={'category': '冷色'})
        first_page = plugins.call_draw('source', 'styles', query, provider='draw_pack')
        second_page = plugins.call_draw('source', 'styles', dict(query, cursor=first_page['next_cursor']),
                                        provider='draw_pack')
        self.assertEqual([p['items'][0]['entry_id'] for p in (first_page, second_page)], ['s42', 's43'])
        self.assertEqual(second_page['next_cursor'], '')
        self.assertEqual(len(workers['draw_pack'].idle), 1)
        self.assertFalse(workers['other_pack']._children)
        with self.error('bad_param'):
            plugins.call_draw('source', 'styles', dict(query, q='other', cursor=first_page['next_cursor']),
                              provider='draw_pack')
        self.assertEqual((first / 'styles.csv').read_bytes(), original)
        excluded = [dict(provider='draw_pack', source_id='styles', entry_id='s42')]
        for _ in range(2):
            plugins.set_enabled('draw_pack', False)
        other = plugins.call_draw('source', 'styles', {'exclude': excluded})['items'][0]
        self.assertEqual((other['provider'], other['entry_id'], other['text']), ('other_pack', 's42', 'other'))
        plugins.set_enabled('draw_pack', True)
        self.assertEqual(len(plugins.draw_providers()), 2)

    def test_sdk_business_results_denial_and_stable_selection(self):
        self.add('draw_pack')
        self.add('draw_pick')
        self.add('draw_outfits')
        for pid in ('draw_pack', 'draw_pick', 'draw_outfits'):
            self.enable(pid)
        request = json.loads((ROOT / 'docs/contracts-v1.json').read_bytes())['draw']['request']
        page = plugins.call_draw('source', 'styles', request, version='1.0')
        request['candidates'] = page['items']
        selected = plugins.call_draw('strategy', 'weighted', request)
        self.assertIn(selected['items'][0], page['items'])
        self.assertEqual(plugins.call_draw('strategy', 'weighted', request), selected)
        empty = plugins.call_draw('strategy', 'weighted', dict(request, candidates=[]))
        self.assertEqual(empty['status'], 'empty')
        outfits = next(c for c in plugins.discover() if c.plugin_id == 'draw_outfits')
        self.assertFalse(outfits._worker._children)
        engine = plugins.call_draw('engine', 'outfits', dict(draw_seed=15, count=4))
        self.assertEqual(engine['status'], 'conflict')
        self.assertEqual(len(plugins.draw_providers()), 3)
        for role, address in [('viewer', 'localhost'), ('admin', '203.0.113.1'), (None, 'localhost')]:
            with plugins.request_context(role, address):
                with self.error('forbidden'):
                    plugins.draw_providers()
                with self.error('forbidden'):
                    plugins.call_capability('draw.source.styles', {})
        for invalid in [0, True, 101]:
            with self.error('bad_param'):
                plugins.call_capability('draw.source.styles', {'limit': invalid})
        with self.error('bad_param'):
            plugins.call_draw('strategy', 'weighted', dict(request, candidates=request['candidates'] * 34))
        with self.error('bad_param'):
            plugins.call_draw('strategy', 'weighted', dict(request, options={'uniform': 'false'}))
        with plugins.request_context('admin', 'localhost', browser_check=lambda: None), self.error('forbidden'):
            plugins.call_draw('source', 'styles', {})
        self.assertEqual(len(plugins.draw_providers()), 3)

    def strategy_frames(self):
        from agentbridge import worker

        frames = []
        encode = worker.encode

        def observe(message):
            frame = encode(message)
            if message.get('target') == 'draw.strategy.weighted' and 'v' in message:
                frames.append((len(frame), message['payload']['candidates']))
            return frame

        self.enterContext(patch.object(worker, 'encode', observe))
        return frames

    def test_long_strategy_candidates_across_sources(self):
        from agentbridge.services import draw

        self.add('draw_pick')
        self.enable('draw_pick')
        sources = []
        expected = {}
        for provider, width in [('draw_pack', 4096), ('other_pack', 8192)]:
            folder = self.add('draw_pack', provider)
            sources.append(dict(provider=provider, id='styles', version='1.0'))
            lines = ['code,palette,group,labels,chance']
            for i in range(50):
                text = '文' * (width - 3) + f'{i:02d}末'
                expected[provider, str(i)] = text
                weight = int(provider == 'other_pack' and i == 49)
                lines.append(f'{i},{text},,,{weight}')
            (folder / 'styles.csv').write_text('\n'.join(lines), encoding='utf8')
            self.enable(provider)

        body = dict(draft_id='main', revision=0, draw_seed=15, scope=['style'], sources=sources,
                    strategy=dict(provider='draw_pick', id='weighted', version='1.0'))
        frames = self.strategy_frames()
        result, components = draw.preview(body, legacy=None)
        seen = {(row['provider'], row['entry_id']): row['text'] for _, group in frames for row in group}
        self.assertEqual(seen, expected)
        self.assertEqual(draw.preview(body, legacy=None), (result, components))
        item, = result['items']
        self.assertEqual((item['provider'], item['entry_id'], item['text']),
                         ('other_pack', '49', expected['other_pack', '49']))
        self.assertEqual((result['draw_seed'], item['draw_seed']), (15, 15))
        self.assertEqual((result['strategy_version'], item['source_version']), ('1.0', '1.0'))
        self.assertTrue(result['warnings'])

    def test_strategy_frame_boundary_includes_worker_envelope(self):
        from agentbridge import worker
        from agentbridge.services import draw

        self.add('draw_pick')
        self.enable('draw_pick')
        folder = self.add('draw_pack')
        text = '文' * 3000
        lines = ['code,palette,group,labels,chance'] + [f'{i},{text},,,1' for i in range(100)]
        (folder / 'styles.csv').write_text('\n'.join(lines), encoding='utf8')
        self.enable('draw_pack')
        body = dict(draft_id='main', revision=0, draw_seed=15, scope=['style'], sources=[dict(id='styles')],
                    strategy=dict(provider='draw_pick', id='weighted'))
        frames = self.strategy_frames()
        original = draw.preview(body, legacy=None)
        (limit, candidates), = frames
        self.assertEqual(len(candidates), 100)
        with patch.object(worker, 'MAX_FRAME', limit):
            self.assertEqual(draw.preview(body, legacy=None), original)
            self.assertEqual(frames, [(limit, candidates)] * 2)
        frames.clear()
        with patch.object(worker, 'MAX_FRAME', limit - 1):
            result, _ = draw.preview(body, legacy=None)
        self.assertGreater(len(frames), 1)
        self.assertTrue(all(size < limit for size, _ in frames))
        self.assertEqual(result['items'][0]['text'], text)

    def test_custom_source_rejects_invalid_reply_before_commit_and_recovers(self):
        folder = self.add('draw_pack')
        meta = manifest(folder)
        del meta['draw'][0]['data']
        meta['permissions'] = {'storage': True}
        save(folder, meta)
        (folder / 'plugin.py').write_text('''
from agentbridge.sdk import Context

def setup(ctx: Context):
    def search(query):
        if query['q'] == 'stop':
            return {'items': [], 'status': 'cancelled'}
        ctx.store.set('last', query['q'])
        row = dict(entry_id='s1', field='style', text='one')
        if query['q'] == 'broken':
            row['resource'] = {'resource_id': 'incomplete'}
        return {'items': [row]}
    ctx.register_draw('source', 'styles', search)
''', encoding='utf8')
        self.add('draw_outfits')
        self.enable('draw_pack')
        self.enable('draw_outfits')

        def search(q):
            return plugins.call_draw('source', 'styles', {'q': q})
        self.assertEqual(search('stop')['status'], 'cancelled')
        self.assertEqual(search('ok')['items'][0]['source_version'], '1.0')
        with self.error('worker_protocol'):
            search('broken')
        self.assertFalse(plugins.draw_providers('source'))
        self.assertTrue(plugins.call_draw('engine', 'outfits', dict(draw_seed=15))['items'])
        plugins.discover(refresh=True)
        with self.error('capability_not_found'):
            search('ok')
        self.assertTrue(plugins.set_enabled('draw_pack', True)['loaded'])
        ctx = next(c for c in plugins.discover() if c.plugin_id == 'draw_pack')
        self.assertEqual(ctx.store.get('last'), 'ok')
        self.assertTrue(search('ok')['items'])

    def test_manifest_and_strategy_cannot_claim_unselected_entries(self):
        folder = self.add('draw_pick')
        meta = manifest(folder)
        for change in [dict(provider='another'), dict(protocol=True), dict(output='candidates'),
                       dict(fields=[]), dict(id='other'), dict(kind='invalid')]:
            invalid = copy.deepcopy(meta)
            invalid['draw'][0].update(change)
            with self.assertRaises(ValueError):
                plugins._prepare(folder, invalid)
        (folder / 'plugin.py').write_text('''
def setup(ctx):
    def pick(request):
        return {'items': [dict(request['candidates'][0], text='changed')]}
    ctx.register_draw('strategy', 'weighted', pick)
''', encoding='utf8')
        self.add('draw_pack')
        self.enable('draw_pick')
        self.enable('draw_pack')
        items = plugins.call_draw('source', 'styles', {})['items']
        with self.error('worker_protocol'):
            plugins.call_draw('strategy', 'weighted', dict(draw_seed=15, candidates=items))
        self.assertFalse(plugins.draw_providers('strategy'))
        self.assertTrue(plugins.draw_providers('source'))

    def test_author_tool_install_upgrade_rollback_uninstall_and_restore(self):
        pack = EXAMPLES / 'draw_pack'
        self.assertEqual(self.tool('check', pack)['id'], 'draw_pack')
        self.assertEqual(len(self.tool('preview', pack, '--limit', '2')['items']), 2)
        args = ('try', pack, '--seed', '15', '--strategy', EXAMPLES / 'draw_pick')
        self.assertEqual(self.tool(*args), self.tool(*args))
        self.assertEqual(self.tool('try', EXAMPLES / 'draw_outfits')['items'][0]['field'], 'outfit')
        archive = self.root / 'demo.zip'
        local = self.root / '配色.zip'
        self.assertIn('repository_error', self.tool('pack', pack, local))
        self.assertTrue(local.is_file())
        self.tool('pack', pack, archive)
        data = archive.read_bytes()
        installed = packages.install_local(data, confirm=True, activate=True)
        self.assertFalse(installed['loaded'])
        self.assertFalse(plugins.draw_providers())
        self.assertTrue(plugins.set_enabled('draw_pack', True)['loaded'])
        self.assertEqual(plugins.draw_providers()[0]['version'], '1.0')
        with self.assertRaises(CliError):
            packages.install_local(data, confirm=True, activate=True)
        newer = shutil.copytree(pack, self.root / 'draw_pack')
        meta = manifest(newer)
        meta['draw'][0]['version'] = '2.0'
        save(newer, dict(meta, version='2.0.0'))
        upgrade = self.root / 'update.zip'
        self.tool('pack', newer, upgrade)
        with patch.object(packages, '_registry_save', side_effect=OSError('disk')), self.error('plugin_error'):
            packages.install_local(upgrade.read_bytes(), confirm=True, activate=True, upgrade=True)
        self.assertTrue(plugins.call_draw('source', 'styles', {}, version='1.0')['items'])
        packages.install_local(upgrade.read_bytes(), confirm=True, activate=True, upgrade=True)
        self.assertEqual(plugins.draw_providers()[0]['version'], '2.0')
        packages.rollback_local('draw_pack', confirm=True, activate=True)
        frozen = plugins.call_draw('source', 'styles', {}, version='1.0')
        plugins.uninstall('draw_pack')
        self.assertFalse(plugins.draw_providers())
        with self.error('capability_not_found'):
            plugins.call_draw('source', 'styles', {})
        packages.restore_local('draw_pack', confirm=True)
        plugins.set_enabled('draw_pack', True)
        self.assertEqual(plugins.call_draw('source', 'styles', {}), frozen)


if __name__ == '__main__':
    unittest.main()
