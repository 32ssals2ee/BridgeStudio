"""真实插件注册、进程、安装和回收，外部提交只到模拟客户端。"""
from concurrent.futures import ThreadPoolExecutor
import base64
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def package(manifest, code):
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w') as zf:
        zf.writestr('manifest.json', json.dumps(manifest))
        zf.writestr('plugin.py', code)
    return data.getvalue()


def ref(pid, name, version=1):
    return dict(provider=pid, capability=name, version=version)


class Isolation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global plugins, config, permissions, plugin_logs, plugin_packages, server, CliError
        stack = contextlib.ExitStack()
        cls.addClassCleanup(stack.close)
        stack.enter_context(patch.object(sys, 'path', [str(ROOT / 'tools'), *sys.path]))
        import source_release
        cls.app = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='bridge-host-')))
        files = source_release.collect()
        for rel, data in files.items():
            path = cls.app / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        stack.enter_context(patch.dict(os.environ))
        for key in list(os.environ):
            if key.startswith(('AGENT_BRIDGE_', 'COMFY', 'INTAKE_', 'EXTRACTOR_', 'PREVIZ_', 'TAG_LIBRARY_')):
                del os.environ[key]
        os.environ.update(AGENT_BRIDGE_ROOT=str(cls.app), AGENT_BRIDGE_HOME=str(cls.app / 'home'))
        sys.path[:0] = [str(cls.app / 'py'), str(cls.app / 'web')]
        stack.enter_context(patch.dict(sys.modules))
        for name in list(sys.modules):
            if name in ('server', 'agentbridge') or name.startswith(('agentbridge.', 'agentbridge_plugin_')):
                del sys.modules[name]
        from agentbridge import plugins, config, permissions, plugin_logs, plugin_packages
        from agentbridge.output import CliError
        import server
        cls.release_plugins = set(source_release.PLUGINS)
        cls.official = {name.split('/')[1] for name in files if name.startswith('plugins/')}

    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.home = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix='bridge-state-')))
        self.stack.enter_context(patch.dict(os.environ, AGENT_BRIDGE_HOME=str(self.home)))
        config.reset_cache()
        self.stack.enter_context(patch.object(config, 'CONFIG_PATH', self.home / 'config.json'))
        (self.home / 'config.json').write_text(json.dumps(dict(output_dir=str(self.home / 'output'),
                                                             disabled_plugins=['run'])), encoding='utf8')
        self.stack.enter_context(plugins.request_context('admin', '127.0.0.1'))
        self.stack.callback(self.clean)
        plugin_logs.reset()
        plugins.discover(refresh=True)
        self.assertEqual(plugins.errors(), [])

    def clean(self):
        for ctx in plugins.discover():
            plugins._retire(ctx)
        plugins._publish_loaded([])
        for folder in (self.app / 'plugins').iterdir():
            if folder.is_dir() and folder.name not in self.official:
                shutil.rmtree(folder)

    def write(self, pid, code=None, enabled=True, **fields):
        path = self.app / 'plugins' / pid
        path.mkdir(exist_ok=True)
        manifest = dict(id=pid, api=2, version='1.0.0', **fields)
        (path / 'manifest.json').write_text(json.dumps(manifest), encoding='utf8')
        if code is None:
            code = f"def setup(ctx): ctx.register_capability('{pid}.read', lambda: 1)"
        (path / 'plugin.py').write_text(code, encoding='utf8')
        if enabled:
            config.update(lambda cfg: cfg.__setitem__(
                'enabled_plugins', sorted(set(cfg.get('enabled_plugins') or ()) | {pid})
            ))
        return path

    def example(self, pid):
        shutil.copytree(self.app / 'examples/plugins' / pid, self.app / 'plugins' / pid)
        self.assertTrue(plugins.set_enabled(pid, True)['loaded'], plugins.errors())
        return next(c for c in plugins.discover() if c.plugin_id == pid)

    def catalog(self, pid):
        return next(c for c in plugins.snapshot()['catalog'] if c['id'] == pid)

    @contextlib.contextmanager
    def error(self, code):
        with self.assertRaises(CliError) as err:
            yield
        self.assertEqual(err.exception.code, code)

    def _restart_probe(self):
        probe = """
import json, sys
sys.path.insert(0, 'py')
from agentbridge import plugins
rows = {r['id']: r for r in plugins.catalog()}
loaded = sorted(c.plugin_id for c in plugins.discover())
print(json.dumps({'rows': rows, 'loaded': loaded}))
"""
        result = subprocess.run(
            [sys.executable, '-I', '-B', '-X', 'utf8', '-c', probe], cwd=self.app,
            env=os.environ.copy(), capture_output=True, text=True, encoding='utf8',
            timeout=20, check=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        return json.loads(result.stdout)

    def test_new_external_directory_stays_off_until_enabled_across_restart(self):
        pid = 'dormant'
        marker = self.home / 'setup-ran.txt'
        code = f"""
def setup(ctx):
    open({str(marker)!r}, 'w', encoding='utf8').write('ran')
    ctx.register_capability('dormant.read', lambda: 'ready')
    ctx.register_route('GET', '/api/dormant/state', lambda q: {{'ready': True}})
"""
        self.write(pid, code, enabled=False)
        plugins.discover(refresh=True)
        self.assertFalse(marker.exists())
        row = self.catalog(pid)
        self.assertEqual((row['status'], row['enabled'], row['loaded'], row['lifecycle']),
                         ('disabled', False, False, 'disabled'))
        self.assertFalse(plugins.capability_providers('dormant.read'))
        self.assertFalse(any(path == '/api/dormant/state' for _, path, _ in plugins.all_routes()))
        self.assertFalse(any(panel['plugin_id'] == pid for panel in plugins.panels()))
        self.assertEqual(plugins.errors(), [])

        self.assertTrue(plugins.set_enabled(pid, True)['loaded'])
        self.assertEqual(marker.read_text(encoding='utf8'), 'ran')
        self.assertIn(pid, config.load()['enabled_plugins'])
        restarted = self._restart_probe()
        self.assertIn(pid, restarted['loaded'])
        self.assertEqual(restarted['rows'][pid]['status'], 'loaded')
        self.assertEqual(plugins.call_capability('dormant.read', plugin=pid)['result'], 'ready')

        self.assertFalse(plugins.set_enabled(pid, False)['loaded'])
        restarted = self._restart_probe()
        self.assertNotIn(pid, restarted['loaded'])
        self.assertEqual(restarted['rows'][pid]['status'], 'disabled')
        self.assertTrue(plugins.set_enabled(pid, True)['loaded'])
        self.assertIn(pid, self._restart_probe()['loaded'])

    def test_legacy_receipt_without_default_state_keeps_installed_plugin_enabled(self):
        pid = 'legacy_pkg'
        manifest = dict(id=pid, version='1.0.0', api=2, permissions={'storage': True})
        code = "def setup(ctx): ctx.register_capability('legacy_pkg.read', lambda: 'old-receipt')"
        installed = plugin_packages.install_local(package(manifest, code), confirm=True)
        self.assertNotIn('loaded', installed)
        registry = plugin_packages.registry_snapshot()
        record = registry['packages'][pid]
        self.assertIs(record['default_enabled'], False)
        record.pop('default_enabled')
        plugin_packages._registry_save(registry)

        # A receipt written before opt-in default policy has no initial-state
        # field. Its previously installed plugin must remain enabled.
        plugins.discover(refresh=True)
        self.assertEqual(self.catalog(pid)['status'], 'loaded')
        self.assertEqual(plugins.call_capability('legacy_pkg.read', plugin=pid)['result'], 'old-receipt')
        restarted = self._restart_probe()
        self.assertIn(pid, restarted['loaded'])
        self.assertTrue(restarted['rows'][pid]['enabled'])

    def test_resource_load_is_read_only_local_admin_and_never_starts_worker(self):
        root = config.state_root()
        private = root / 'sample'
        manifest = {'execution': 'process', 'panel': {'resource_load': True}}
        worker = SimpleNamespace(closed=False, instance=root)
        context = SimpleNamespace(plugin_id='sample', manifest=manifest, _worker=worker,
                                  root=self.app / 'plugins' / 'sample')
        with patch.object(plugins, '_loaded', [context]):
            for role, remote in (('viewer', '127.0.0.1'), ('admin', '192.0.2.1')):
                with plugins.request_context(role, remote), self.error('forbidden'):
                    plugins.resource_load()
            self.assertTrue(plugins.resource_load(available_only=True))
            with patch('agentbridge.worker_panel.resource_load', return_value=True) as probe:
                self.assertEqual(plugins.resource_load(), {'instance': 'default', 'active': True})
            probe.assert_called_once_with(manifest, private)
            with patch('agentbridge.worker_panel.resource_load',
                       side_effect=AssertionError('status probe touched provider')), \
                    patch.object(worker, 'closed', True):
                self.assertFalse(plugins.resource_load(available_only=True))
                self.assertIsNone(plugins.resource_load())
            self.assertFalse(private.exists())
        with patch.object(plugins, '_loaded', []):
            self.assertFalse(plugins.resource_load(available_only=True))
            self.assertIsNone(plugins.resource_load())

    def test_host_owns_identity_and_entry_points(self):
        self.assertLessEqual(self.official, self.release_plugins)
        self.assertLessEqual(self.official, permissions.OFFICIAL_PLUGINS)
        optional = permissions.OFFICIAL_PLUGINS - self.official
        if optional:
            receipt = self.app / 'tools/optional-plugins.json'
            self.assertTrue(receipt.is_file())
            self.assertEqual(set(json.loads(receipt.read_text(encoding='utf-8'))), optional)
        for pid in permissions.CORE_PLUGINS:
            with self.subTest(pid=pid):
                self.assertEqual(self.catalog(pid)['group'], 'core')
                self.assertTrue(self.catalog(pid)['loaded'])
                with self.error('forbidden'):
                    server.api_plugins_disable({}, {'id': pid})
                with self.error('forbidden'):
                    server.api_plugins_uninstall({}, {'id': pid, 'confirm': True})
        self.assertEqual(self.catalog('env_manager')['group'], 'extension')
        code = "import os\ndef setup(ctx): ctx.register_capability('sample.pid', os.getpid)"
        for pid, fields in [('defaultmode', {}), ('claim', dict(execution='inprocess', trusted=True, group='core'))]:
            self.write(pid, code, **fields)
            self.assertTrue(plugins.set_enabled(pid, True)['loaded'])
            row = self.catalog(pid)
            self.assertFalse(row['permissions']['trusted'])
            self.assertEqual((row['execution'], row['group']), ('process', 'extension'))
            self.assertNotEqual(plugins.call_capability('sample.pid', plugin=pid)['result'], os.getpid())
            self.assertNotIn('agentbridge_plugin_' + pid, sys.modules)
        self.write('shadow', "def setup(ctx): ctx.register_capability('run.submit', lambda: 1)")
        self.assertFalse(plugins.set_enabled('shadow', True)['loaded'])
        self.assertEqual(self.catalog('shadow')['fault']['code'], 'permission_denied')
        self.assertEqual([c['plugin'] for c in plugins.capability_providers('run.submit')], ['run'])
        with patch.dict(os.environ, AGENT_BRIDGE_CORE_ONLY='1'):
            self.assertEqual({ctx.plugin_id for ctx in plugins.discover(refresh=True)}, permissions.CORE_PLUGINS)
            self.assertFalse(plugins.set_enabled('claim', True)['loaded'])

    def test_fault_matrix_and_core_continuity(self):
        from agentbridge.services import run_api
        good = self.example('sdk_demo')
        healthy_child = good._worker.idle[0]
        fault = self.example('fault_demo')
        self.assertEqual(plugins.call_capability('sdk_demo.count')['result'], {'count': 0})
        self.assertEqual(plugins.capability_providers('sdk_demo.count')[0]['version'], 1)
        route = next(fn for _, path, fn in plugins.all_routes() if path == '/api/fault_demo/run')
        self.assertTrue(route.local_browser_only)
        self.assertEqual(plugins.call_route(route, {}, {})['items'], [])
        with self.error('cancelled'):
            plugins.call_capability('fault_demo.run', {'mode': 'cancel'})
        self.assertEqual(fault.store.all(), {'last': 'ok'})
        for mode, code in [('exception', 'worker_failed'), ('timeout', 'worker_timeout'),
                           ('invalid', 'worker_protocol'), ('oversize', 'worker_limit'),
                           ('denied', 'permission_denied'), ('crash', 'worker_crashed')]:
            with self.subTest(mode=mode):
                child = fault._worker.idle[0]
                with self.error(code):
                    plugins.call_capability('fault_demo.run', {'mode': mode})
                self.assertIsNotNone(child.proc.poll())
                self.assertFalse(Path(child.temp.name).exists())
                self.assertFalse(fault._worker._children)
                self.assertEqual(fault.store.all(), {'last': 'ok'})
                row = self.catalog('fault_demo')
                self.assertEqual(row['status'], 'disabled')
                self.assertEqual(row['fault'], dict(code=code, stage='call'))
                self.assertEqual(plugins.capability_providers('fault_demo.run'), [])
                self.assertIsNone(plugins.route_owner('POST', '/api/fault_demo/run'))
                self.assertIn(code, plugin_logs.tail(plugin='fault_demo')[0]['message'])
                self.assertNotIn('synthetic-private-detail', str(plugins.errors()) + str(plugin_logs.tail()))
                with self.error('bad_param'):
                    plugins.reload_plugin('fault_demo')
                for _ in range(4):
                    with self.error('capability_not_found'):
                        plugins.call_capability('fault_demo.run')
                    with self.error('worker_disabled'):
                        plugins.call_route(route, {}, {})
                self.assertFalse(fault._worker._children)
                self.assertEqual(fault.store.all(), {'last': 'ok'})
                self.assertIs(good._worker.idle[0], healthy_child)
                self.assertEqual(plugins.call_capability('sdk_demo.count')['result'], {'count': 0})
                self.assertIn('libraries', plugins.call_capability('asset.libraries', plugin='intake')['result'])
                self.assertIn('items', plugins.call_capability('gallery.list', plugin='gallery')['result'])
                with patch.object(run_api, 'ComfyClient', autospec=True) as client:
                    upstream = client.return_value.submit
                    upstream.return_value = 'p1'
                    queued = plugins.call_capability('run.submit', {'workflow': 'moss'}, plugin='run')['result']
                    self.assertEqual(queued['prompt_id'], 'p1')
                    upstream.assert_called_once()
                    self.assertTrue(upstream.call_args.args[0])
                with plugins.request_context('viewer', '127.0.0.1'), self.error('forbidden'):
                    server.api_plugins_enable({}, {'id': 'fault_demo'})
                plugins.restart_worker('fault_demo')
                fault = next(c for c in plugins.discover() if c.plugin_id == 'fault_demo')
                self.assertTrue(plugins.set_enabled('fault_demo', True)['loaded'])
                self.assertEqual(len(plugins.capability_providers('fault_demo.run')), 1)
                self.assertEqual(plugins.call_capability('fault_demo.run')['result']['items'], [])
                self.assertEqual(fault.store.all(), {'last': 'ok'})

    def test_real_restart_corrupt_private_data_and_uninstall(self):
        fault = self.example('fault_demo')
        fault.store.path.write_text('{damaged', encoding='utf8')
        with self.error('worker_storage'):
            plugins.call_capability('fault_demo.run')
        probe = """
import json,sys
sys.path.insert(0,'py')
from agentbridge import plugins
print(json.dumps({r['id']:r['status'] for r in plugins.catalog()}))
"""
        result = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', '-c', probe], cwd=self.app,
                                timeout=20, check=True, capture_output=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        states = json.loads(result.stdout)
        self.assertEqual([states[p] for p in ('run', 'gallery', 'fault_demo')], ['loaded', 'loaded', 'disabled'])
        self.assertFalse(plugins.set_enabled('fault_demo', True)['loaded'])
        self.assertEqual(fault.store.path.read_text(), '{damaged')
        fault.store.path.write_text('{}', encoding='utf8')
        self.assertTrue(plugins.set_enabled('fault_demo', True)['loaded'])
        plugins.call_capability('fault_demo.run')
        with self.error('worker_crashed'):
            plugins.call_capability('fault_demo.run', {'mode': 'crash'})
        self.assertTrue(plugins.uninstall('fault_demo')['removed'])
        self.assertEqual(fault.store.all(), {'last': 'ok'})

    def test_dependencies_versions_cycles_and_provider_loss(self):
        provider = ref('zsource', 'zsource.read')
        self.write('consumer', requires=[provider])
        self.write('optional', optional=[provider])
        self.write('mismatch', requires=[dict(provider, version=2)])
        self.write('cyclea', requires=[ref('cycleb', 'cycleb.read')])
        self.write('cycleb', requires=[ref('cyclea', 'cyclea.read')])
        self.write('zsource')
        plugins.discover(refresh=True)
        self.assertEqual({e['dir'] for e in plugins.errors()}, {'cyclea', 'cycleb', 'mismatch'})
        self.assertEqual(plugins.call_capability('consumer.read')['result'], 1)
        self.assertTrue(self.catalog('optional')['dependencies'][0]['available'])
        self.write('zsource', requires=[ref('consumer', 'consumer.read')])
        self.assertTrue(plugins.reload_plugin('zsource')['fallback'])
        self.write('zsource')
        plugins.set_enabled('zsource', False)
        self.assertFalse(self.catalog('optional')['dependencies'][0]['available'])
        self.assertTrue(self.catalog('optional')['loaded'])
        self.assertFalse(self.catalog('consumer')['loaded'])
        self.assertFalse(plugins.set_enabled('consumer', True)['loaded'])
        plugins.set_enabled('zsource', True)
        self.assertTrue(plugins.set_enabled('consumer', True)['loaded'])

    def test_invalid_frames_and_failed_retry_keep_the_marker(self):
        ctx = self.example('fault_demo')
        child = ctx._worker.idle[0]
        # 在真实调用的读管道注入畸形回包，包含不可进入诊断的载荷。
        child.replies.put(b'{"id":2,"v":1,"result":"private-value","changes":{},"error":{}}\n')
        with self.error('worker_protocol'):
            plugins.call_capability('fault_demo.run')
        self.assertFalse(ctx.store.path.exists())
        self.assertNotIn('private-value', str(plugin_logs.tail()))
        with patch.object(plugin_logs, 'clear_fault', side_effect=OSError('full')), self.error('plugin_error'):
            plugins.set_enabled('fault_demo', True)
        self.assertFalse(plugins.capability_providers('fault_demo.run'))
        plugins.discover(refresh=True)
        self.assertEqual(self.catalog('fault_demo')['status'], 'disabled')
        plugins.restart_worker('fault_demo')
        ctx = next(c for c in plugins.discover() if c.plugin_id == 'fault_demo')
        ctx._worker.idle[0].replies.put(b'not json\n')
        with self.error('worker_protocol'):
            plugins.call_capability('fault_demo.run')

    def test_caught_facade_denial_and_private_store_limit(self):
        self.write('limited', """
from agentbridge.sdk import PluginError

def setup(ctx):
    def write(p):
        if p.get('big'):
            ctx.store.set('block', 'x' * 300000)
        else:
            try:
                ctx.facade.fs_write('../outside.txt', 'forbidden')
            except PluginError:
                return {'ignored': True}
    ctx.register_capability('limited.write', write)
""", permissions={'fs': ['write'], 'storage': True})
        plugins.set_enabled('limited', True)
        with self.error('permission_denied'):
            plugins.call_capability('limited.write')
        self.assertFalse((config.state_root() / 'plugin_data' / 'outside.txt').exists())
        plugins.restart_worker('limited')
        with self.error('worker_limit'):
            plugins.call_capability('limited.write', {'big': True})
        self.assertFalse((config.state_root() / 'plugins/limited.json').exists())

    def resource(self, text, **fields):
        data = dict(positive=text, targets=['default-prompts', 'default-styles'], slug='ink', tags=['sample'], **fields)
        saved = plugins.call_capability('asset.contribute', data, plugin='intake')['result']
        return {key: saved[key] for key in ('scope', 'resource_id', 'version')}

    def test_contract_resource_round_trip(self):
        from agentbridge.services import batch

        sample = json.loads((self.app / 'docs/contracts-v1.json').read_bytes())
        draw = sample['draw']['result']['items'][0]
        reference = draw['resource']
        self.assertEqual(sample['resource'], dict(reference, storage='managed'))
        self.assertTrue(all(isinstance(value, str) and value for value in reference.values()))
        handle = self.resource(draw['text'])
        requests = {case['name']: case['request'] for case in sample['cases'] if case['name'] in ('accept', 'retry')}
        for request in requests.values():
            request['target'] = config.active_instance()['id']
            item = request['items'][0]['draw']['items'][0]
            self.assertEqual(item['resource'], reference)
            # 仅替换样本已有的占位值，避免测试自行补齐缺失字段。
            item['resource'] = {key: handle[key] for key in item['resource']}
        accepted = batch.accept(requests['accept'])
        self.assertEqual(batch.accept(requests['retry']), accepted)
        batch.pause(accepted['operation_id'])

        probe = """
import json, sys
sys.path.insert(0, 'py')
from agentbridge import plugins
from agentbridge.services import batch
with plugins.request_context('admin', '127.0.0.1'):
    print(json.dumps(batch.get(sys.argv[1], include_inputs=True)['request']))
"""
        result = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', '-c', probe, accepted['operation_id']],
                                cwd=self.app, timeout=20, check=True, capture_output=True,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        restored = json.loads(result.stdout)
        self.assertEqual(restored, requests['accept'])
        selection = restored['items'][0]['draw']['items'][0]['resource']
        self.example('resource_demo')
        record = plugins.call_capability('resource_demo.read', selection, plugin='resource_demo')['result']
        self.assertEqual(selection, handle)
        self.assertEqual({key: record[key] for key in handle}, handle)
        self.assertEqual(record['style']['positive'], draw['text'])

    def test_sdk_selected_resource(self):
        handle = self.resource('sample', sampler={'seed_text': '18446744073709551615'},
                               groups=[{'loras': [{'name': 'ink', 'model_weight': 0.7}]}])
        source = plugins.call_capability('asset.source', handle, plugin='intake')['result']
        self.assertEqual(source['prompt']['positive'], 'sample')
        demo = self.example('resource_demo')
        child = demo._worker.idle[0]
        self.assertNotEqual(child.proc.pid, os.getpid())

        def read(selection):
            return plugins.call_capability('resource_demo.read', selection, plugin='resource_demo')['result']

        self.assertEqual(read(handle), {k: v for k, v in source.items() if k != 'id'})
        with self.error('asset_conflict'):
            read(dict(handle, version='stale'))
        with self.error('not_found'):
            read(dict(handle, scope='other'))
        with self.error('not_found'):
            read(dict(handle, resource_id='missing'))
        for invalid in ({}, dict(handle, version=''), dict(handle, scope=None), dict(handle, resource_id=1)):
            with self.error('bad_param'):
                read(invalid)
        for role, remote in [('viewer', '127.0.0.1'), ('admin', '203.0.113.1')]:
            with plugins.request_context(role, remote), self.error('forbidden'):
                read(handle)
        self.assertIs(demo._worker.idle[0], child)
        self.assertEqual(read(handle)['style']['slug'], 'ink')
        plugins.set_enabled('resource_demo', False)
        self.assertIsNotNone(child.proc.poll())
        self.assertEqual(plugins.call_capability('asset.source', handle, plugin='intake')['result'], source)

    def test_resource_callback_rejects_unselected_reads(self):
        selected = self.resource('selected')
        other = self.resource('other')
        code = """
def setup(ctx):
    def read(payload):
        return ctx.call_capability('asset.source', payload['requested'], plugin='intake')['result']
    ctx.register_capability('reader.read', read)
"""
        self.write('reader', code, requires=[ref('intake', 'asset.source')],
                   permissions={'capabilities': ['intake:asset.source']})
        for requested in (other, dict(selected, scope='changed'), dict(selected, version='changed'),
                          dict(id=1), dict(kind='prompt'), dict(selected, id=1), dict(selected, path='input.png')):
            with self.subTest(keys=list(requested)):
                self.assertTrue(plugins.set_enabled('reader', True)['loaded'])
                with self.error('permission_denied'):
                    plugins.call_capability('reader.read', dict(selected, requested=requested))
                self.assertEqual(self.catalog('reader')['status'], 'disabled')
        self.assertEqual(plugins.call_capability('asset.source', other, plugin='intake')['result']['prompt']['positive'],
                         'other')

    def test_resource_callback_rechecks_authority(self):
        handle = self.resource('selected')
        code = """
def setup(ctx):
    def read(payload):
        return ctx.call_capability('asset.source', payload, plugin='intake')['result']
    ctx.register_capability('reader.read', read)
"""
        self.write('ungranted', code, requires=[ref('intake', 'asset.source')])
        self.assertTrue(plugins.set_enabled('ungranted', True)['loaded'])
        with self.error('permission_denied'):
            plugins.call_capability('reader.read', handle)
        self.write('reader', code, requires=[ref('intake', 'asset.source')],
                   permissions={'capabilities': ['intake:asset.source']})
        for role, remote in [('viewer', '127.0.0.1'), ('admin', '203.0.113.1')]:
            self.assertTrue(plugins.set_enabled('reader', True)['loaded'])
            with plugins.request_context(role, remote), self.error('permission_denied'):
                plugins.call_capability('reader.read', handle)
            self.assertEqual(self.catalog('reader')['status'], 'disabled')

    def test_resource_callback_rechecks_instance_and_session(self):
        from agentbridge import instances
        handle = self.resource('sample')
        self.example('resource_demo')
        instances.add_instance({'id': 'other'})
        invoke = plugins.call_capability

        def switch_after_read(name, payload, plugin):
            reply = invoke(name, payload, plugin=plugin)
            instances.switch_instance('other')
            return reply

        with patch.object(plugins, 'call_capability', side_effect=switch_after_read), self.error('instance_changed'):
            invoke('resource_demo.read', handle)
        with self.error('instance_changed'):
            invoke('resource_demo.read', handle)
        instances.switch_instance('default')
        self.assertEqual(invoke('resource_demo.read', handle)['result']['prompt']['positive'], 'sample')
        with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: None), self.error('permission_denied'):
            invoke('resource_demo.read', handle)

    def test_resource_route_revocation_during_read(self):
        handle = self.resource('selected')
        code = """
def setup(ctx):
    def read(query, body):
        return ctx.call_capability('asset.source', body, plugin='intake')['result']
    read.browser_session_only = True
    ctx.register_route('POST', '/api/reader/read', read)
"""
        self.write('reader', code, requires=[ref('intake', 'asset.source')],
                   permissions={'capabilities': ['intake:asset.source']})
        self.assertTrue(plugins.set_enabled('reader', True)['loaded'])
        route = next(fn for _, path, fn in plugins.all_routes() if path == '/api/reader/read')
        invoke = plugins.call_capability
        session = 'active'

        def revoke_after_read(name, payload, plugin):
            nonlocal session
            reply = invoke(name, payload, plugin=plugin)
            session = None
            return reply

        with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: session):
            self.assertEqual(plugins.call_route(route, {}, handle)['prompt']['positive'], 'selected')
            with patch.object(plugins, 'call_capability', side_effect=revoke_after_read), self.error('permission_denied'):
                plugins.call_route(route, {}, handle)

    def test_resource_projection_before_worker(self):
        handle = self.resource('sample', model=str(self.home / 'model'))
        code = """
def setup(ctx):
    def read(payload):
        item = ctx.call_capability('asset.source', payload, plugin='intake')['result']
        return {'integer_id': 'id' in item, 'hidden': item['style']['model'] == '<hidden>',
                'extra': bool(item['prompt']['sampler'])}
    ctx.register_capability('reader.read', read)
"""
        self.write('reader', code, requires=[ref('intake', 'asset.source')],
                   permissions={'capabilities': ['intake:asset.source']})
        self.assertTrue(plugins.set_enabled('reader', True)['loaded'])
        invoke = plugins.call_capability
        reply = invoke('asset.source', handle, plugin='intake')
        reply['result']['prompt']['sampler'].update(storage_key='internal', model='private')
        with patch.object(plugins, 'call_capability', return_value=reply):
            self.assertEqual(invoke('reader.read', handle)['result'], dict(integer_id=False, hidden=True, extra=False))
            reply['result']['version'] = 'replaced'
            with self.error('asset_conflict'):
                invoke('reader.read', handle)

    def test_callback_rechecks_role_and_ignores_claimed_permissions(self):
        code = """
def setup(ctx):
    def read(payload):
        ctx.manifest['permissions']['capabilities'] = ['gallery:gallery.list']
        return ctx.call_capability('gallery.list', payload, plugin='gallery')
    ctx.register_capability('reader.read', read)
"""
        path = self.write('reader', code, permissions={}, requires=[ref('gallery', 'gallery.list')])
        plugins.set_enabled('reader', True)
        with self.error('permission_denied'):
            plugins.call_capability('reader.read')
        meta = json.loads((path / 'manifest.json').read_bytes())
        meta['permissions']['capabilities'] = ['gallery:gallery.list']
        (path / 'manifest.json').write_text(json.dumps(meta), encoding='utf8')
        plugins.restart_worker('reader')
        self.assertEqual(plugins.call_capability('reader.read')['result']['plugin'], 'gallery')
        with plugins.request_context('viewer', '127.0.0.1'), self.error('permission_denied'):
            plugins.call_capability('reader.read', {'role': 'admin'})
        self.assertEqual(self.catalog('reader')['status'], 'disabled')

    def test_fault_stops_concurrent_work_and_releases_temporary_files(self):
        code = """
import time
def setup(ctx):
    def run(p):
        if p.get('fail'):
            raise RuntimeError()
        (ctx.root / 'ready').touch()
        time.sleep(30)
    ctx.register_capability('pair.run', run)
"""
        folder = self.write('pair', code, worker={'max_concurrency': 2})
        plugins.set_enabled('pair', True)
        with ThreadPoolExecutor(1) as pool:
            pending = pool.submit(plugins.call_capability, 'pair.run')
            deadline = time.monotonic() + 5
            while not (folder / 'ready').exists() and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertTrue((folder / 'ready').exists())
            with self.error('worker_failed'):
                plugins.call_capability('pair.run', {'fail': True})
            with self.error('worker_crashed'):
                pending.result(timeout=3)
        self.assertEqual(self.catalog('pair')['fault']['code'], 'worker_failed')

    def manage(self, action='', **body):
        if action:
            response = server.API['POST', '/api/plugins/' + action]({}, body)
        else:
            response = server.API['GET', '/api/plugins']({})
        self.assertEqual(response[0], 200)
        return json.loads(response[-1])['data']

    def managed_row(self, pid):
        return next(row for row in self.manage()['catalog'] if row['id'] == pid)

    def test_official_tool_restore_upgrade_and_rollback(self):
        # 工具导入会插入自己的源码路径，避免影响后续宿主测试。
        with patch.object(sys, 'path', list(sys.path)):
            import plugin_package
            import source_release
        pid = 'console'
        prefix = 'plugins/console/'
        live = self.app / 'plugins/console'
        route = '/api/console/roots'
        original = {prefix + p.relative_to(live).as_posix(): p.read_bytes() for p in live.rglob('*') if p.is_file()}
        anchor = self.app / 'MANIFEST.json'
        self.addCleanup(anchor.unlink, missing_ok=True)

        def write_release(files):
            hashes = {name: hashlib.sha256(raw).hexdigest() for name, raw in files.items()}
            anchor.write_text(json.dumps(dict(profile='source', files=hashes)), encoding='utf8')

        def upload(files, upgrade=False):
            path = self.home / 'extension.zip'
            path.unlink(missing_ok=True)
            with patch.object(source_release, 'checked_source', return_value=('1.0.0', files)):
                plugin_package.build_plugin(pid, path)
            return self.manage('install-local', archive_base64=base64.b64encode(path.read_bytes()).decode(),
                               confirm=True, upgrade=upgrade)

        def restore_fixture():
            for name, raw in original.items():
                path = self.app / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(raw)

        self.addCleanup(restore_fixture)
        write_release(original)
        request = dict(id=pid, confirm=True)
        record = self.manage('uninstall', **request)
        self.assertTrue(self.managed_row(pid)['can_restore'])
        self.assertIsNone(plugins.route_owner('GET', route))
        archive = config.state_root() / 'plugins-removed' / record['archive']
        (archive / 'plugin.py').write_bytes(b'raise RuntimeError()')
        with self.error('bad_param'):
            self.manage('restore', **request)
        self.assertFalse(live.exists())
        changed = dict(original)
        changed[prefix + 'plugin.py'] += b'\n# another build'
        with self.error('forbidden'):
            upload(changed)
        self.assertFalse(upload(original)['loaded'])
        self.assertNotIn(pid, plugin_packages.registry_snapshot()['removed'])
        self.assertTrue(self.manage('enable', id=pid)['loaded'])
        self.assertEqual(plugins.route_owner('GET', route), pid)
        with self.error('already_exists'):
            upload(original)
        newer = dict(original)
        key = prefix + 'manifest.json'
        newer[key] = json.dumps(dict(json.loads(original[key]), version='2.0.0')).encode()
        broken = dict(newer)
        broken[prefix + 'plugin.py'] = b'def setup(ctx): raise RuntimeError()'
        write_release(broken)
        with self.error('plugin_error'):
            upload(broken, upgrade=True)
        self.assertEqual(self.managed_row(pid)['version'], '1.0.0')
        self.assertEqual(plugins.route_owner('GET', route), pid)
        write_release(newer)
        self.assertTrue(upload(newer, upgrade=True)['loaded'])
        self.assertEqual(self.managed_row(pid)['previous_version'], '1.0.0')
        self.assertEqual(self.manage('rollback', **request)['version'], '1.0.0')
        self.assertEqual(self.managed_row(pid)['previous_version'], '')
        self.manage('uninstall', **request)
        # A desktop upgrade can replace files even when the active data root is external.
        restore_fixture()
        (self.app / key).write_bytes(newer[key])
        plugins.discover(refresh=True)
        self.assertEqual(self.managed_row(pid)['status'], 'removed')
        self.assertNotIn(pid, {item['id'] for item in plugins.catalog()})
        with self.error('not_found'):
            plugins.settings_schema(pid)
        self.assertIsNone(plugins.route_owner('GET', route))
        with self.error('not_found'):
            self.manage('uninstall', **request)
        self.assertFalse(self.manage('restore', **request)['loaded'])
        self.assertTrue(self.manage('enable', id=pid)['loaded'])
        (self.app / key).write_bytes(newer[key])
        plugins.discover(refresh=True)
        self.assertEqual(self.managed_row(pid)['status'], 'loaded')
        self.assertEqual(plugin_packages.registry_snapshot()['packages'][pid]['version'], '2.0.0')
        (live / 'plugin.py').write_bytes(b'raise RuntimeError()')
        self.assertTrue(plugins.reload_plugin(pid)['fallback'])
        self.assertEqual(plugins.route_owner('GET', route), pid)

    def test_repository_draw_disclosure_and_manifest_check_before_activation(self):
        root = config.global_state_dir('plugin_repository')
        index = root / 'index.json'
        entries = []
        for pid in ('draw_pack', 'draw_pick', 'draw_outfits'):
            source = self.app / 'examples/plugins' / pid
            if pid == 'draw_pick':
                source = shutil.copytree(source, self.home / pid)
                meta = json.loads((source / 'manifest.json').read_bytes())
                meta['permissions'] = {'storage': True, 'fs': ['read'], 'http': ['https://example.invalid']}
                (source / 'manifest.json').write_text(json.dumps(meta), encoding='utf8')
            archive = root / (pid + '.zip')
            tool = [sys.executable, '-I', '-B', '-X', 'utf8', str(self.app / 'tools/draw_author.py')]
            packed = json.loads(subprocess.check_output([*tool, 'pack', source, archive], cwd=self.home))
            row = packed['repository']
            self.assertEqual(json.loads(subprocess.check_output([*tool, 'index', archive], cwd=self.home)), row)
            self.assertEqual(row['sha256'], hashlib.sha256(archive.read_bytes()).hexdigest())
            entries.append(row)

        def publish(rows):
            index.write_text(json.dumps(dict(version=1, packages=rows)), encoding='utf8')

        publish(entries)
        selected = entries[1]
        request = dict(id=selected['id'], version=selected['version'], sha256=selected['sha256'], confirm=True)
        for role, address in [('viewer', '127.0.0.1'), ('admin', 'example.invalid')]:
            with plugins.request_context(role, address):
                self.assertNotIn('repository', self.manage())
                with self.error('forbidden'):
                    self.manage('install-repository', **request)
        with patch.object(plugin_packages, '_extract_zip', side_effect=AssertionError('opened on listing')):
            rows = self.manage()['repository']
        self.assertEqual([row['draw'][0]['kind'] for row in rows], ['source', 'strategy', 'engine'])
        self.assertEqual(rows[1]['permissions']['permissions'], selected['permissions'])
        self.assertFalse(rows[1]['permissions']['trusted'])
        self.assertEqual(rows[0]['permissions']['permissions'], {})
        self.assertEqual((rows[0]['api'], rows[0]['sdk'], rows[0]['min_framework_version']), (2, 1, '0.33.1'))
        self.assertNotIn('data', rows[0]['draw'][0])
        self.assertNotIn('file', rows[0])
        for change in [dict(permissions={}), dict(min_framework_version='0.1.0'),
                       dict(draw=[dict(selected['draw'][0], kind='engine')])]:
            publish([dict(selected, **change)])
            with self.assertRaisesRegex(CliError, '不一致'):
                self.manage('install-repository', **request)
            self.assertFalse((self.app / 'plugins/draw_pick').exists())
        publish(entries)
        self.assertFalse(self.manage('install-repository', **request)['loaded'])
        self.assertTrue(self.manage('enable', id='draw_pick')['loaded'])
        self.assertEqual(plugins.draw_providers('strategy')[0]['provider'], 'draw_pick')
        self.assertEqual(self.managed_row('draw_pick')['permissions'], rows[1]['permissions'])

    def test_on_demand_settings_permission_and_upgrade(self):
        pid = 'tag_report'
        folder = self.app / 'examples/plugins' / pid
        manifest = json.loads((folder / 'manifest.json').read_bytes())
        code = (folder / 'plugin.py').read_text(encoding='utf8')
        meta = config.state_dir('workflows') / 'meta.json'
        rows = dict(first=dict(tags=['sky'], favorite=True), second=dict(tags=['sky']))
        meta.write_text(json.dumps(dict(version=1, workflows=rows)), encoding='utf8')

        def install(version, entry, upgrade=True):
            data = package(dict(manifest, version=version), entry)
            return self.manage('install-local', confirm=True, upgrade=upgrade,
                               archive_base64=base64.b64encode(data).decode())

        def report():
            return plugins.call_capability('tag_report.top', plugin=pid)['result']

        self.assertFalse(install('1.0.0', code, False)['loaded'])
        self.assertTrue(plugins.set_enabled(pid, True)['loaded'])
        plugins.discover(refresh=True)
        ctx = next(c for c in plugins.discover() if c.plugin_id == pid)
        info = plugins.capability_providers('tag_report.top')[0]
        self.assertTrue(info['admin_only'])
        self.assertEqual(info['scope'], 'local')
        self.assertFalse(self.managed_row(pid)['permissions']['trusted'])
        path = '/api/plugin-settings'
        settings = json.loads(server.API['GET', path]({'id': [pid]})[-1])['data']
        self.assertFalse(settings['values']['favorites_only'])
        body = dict(id=pid, values=dict(favorites_only=True))
        for role, remote in [('viewer', 'localhost'), ('admin', '203.0.113.1')]:
            with plugins.request_context(role, remote):
                with self.error('forbidden'):
                    report()
                with self.error('forbidden'):
                    server.API['POST', path]({}, body)
        with plugins.request_context('admin', 'localhost', browser_check=lambda: None), self.error('forbidden'):
            report()
        self.assertEqual(server.API['POST', path]({}, body)[0], 200)
        self.assertFalse(ctx._worker._children)
        self.assertEqual(report(), [dict(tag='sky', count=1)])
        self.assertNotEqual(ctx._worker.idle[0].proc.pid, os.getpid())
        self.assertNotIn('agentbridge_plugin_tag_report', sys.modules)
        with self.error('plugin_error'):
            install('2.0.0', code.replace('admin_only=True', 'admin_only=False'))
        self.assertEqual(report(), [dict(tag='sky', count=1)])
        self.assertTrue(install('2.0.0', code.replace("'count':", "'frequency':"))['upgraded'])
        self.assertFalse(ctx._worker._children)
        self.assertEqual(report(), [dict(tag='sky', frequency=1)])
        self.manage('rollback', id=pid, confirm=True)
        self.assertEqual(report(), [dict(tag='sky', count=1)])
        server.API['POST', path]({}, dict(id=pid, reset=True))
        self.assertEqual(report(), [dict(tag='sky', count=2)])
        current = next(c for c in plugins.discover() if c.plugin_id == pid)
        self.assertTrue(self.manage('uninstall', id=pid, confirm=True)['removed'])
        self.assertFalse(current._worker._children)
        self.assertFalse(plugins.capability_providers('tag_report.top'))
        self.assertEqual(plugins.call_capability('workflow.meta')['result'], rows)
        self.assertTrue(self.manage('restore', id=pid, confirm=True)['restored'])
        self.assertTrue(self.manage('enable', id=pid)['loaded'])
        self.assertEqual(report(), [dict(tag='sky', count=2)])

    def test_on_demand_fault_retry_and_missing_grant(self):
        pid = 'tag_report'
        folder = shutil.copytree(self.app / 'examples/plugins' / pid, self.app / 'plugins' / pid)
        path = folder / 'manifest.json'
        manifest = json.loads(path.read_bytes())
        manifest['permissions'] = {'storage': True}
        manifest['ui'] = {'status': [dict(id='stats', label='Stats', url='/plugin/tag_report')]}
        path.write_text(json.dumps(manifest), encoding='utf8')
        entry = folder / 'plugin.py'
        code = entry.read_text(encoding='utf8')
        entry.write_text(code + "\n    ctx.store.set('early', True)\n", encoding='utf8')
        self.assertTrue(plugins.set_enabled(pid, True)['loaded'])
        ctx = next(c for c in plugins.discover() if c.plugin_id == pid)
        self.assertIn(pid, {item['plugin_id'] for item in plugins.ui_slots()})
        self.assertFalse(ctx._worker._children)
        with self.error('worker_changed'):
            plugins.call_capability('tag_report.top')
        self.assertEqual(ctx.store.all(), {})
        self.assertEqual(self.catalog(pid)['fault']['stage'], 'start')
        self.assertNotIn(pid, {item['plugin_id'] for item in plugins.ui_slots()})
        plugins.discover(refresh=True)
        self.assertFalse(plugins.capability_providers('tag_report.top'))
        self.assertFalse(plugins.set_enabled(pid, True)['loaded'])
        self.assertIsNotNone(plugin_logs.read_fault(pid))
        entry.write_text(code, encoding='utf8')
        self.assertTrue(plugins.set_enabled(pid, True)['loaded'])
        self.assertIsNone(plugin_logs.read_fault(pid))
        with self.error('permission_denied'):
            plugins.call_capability('tag_report.top')
        self.assertEqual(self.catalog(pid)['fault'], dict(stage='call', code='permission_denied'))
        self.assertIsInstance(plugins.call_capability('workflow.meta')['result'], dict)

    def test_repository_install_identity_update_and_access(self):
        root = config.global_state_dir('plugin_repository')
        pid = 'sample'
        index = root / 'index.json'

        def publish(version, actual=pid):
            manifest = dict(id=actual, version=version, api=2, permissions={'storage': True})
            data = package(manifest, f"def setup(ctx): ctx.register_capability('sample.read', lambda: '{version}')")
            (root / 'sample.zip').write_bytes(data)
            selection = dict(id=pid, version=version, sha256=hashlib.sha256(data).hexdigest())
            row = dict(selection, api=2, file='sample.zip', official=True, trusted=True)
            index.write_text(json.dumps(dict(version=1, packages=[row])), encoding='utf8')
            return dict(selection, confirm=True)

        action = 'install-repository'
        for route in (action, 'restore'):
            path = '/api/plugins/' + route
            self.assertTrue(server.API['POST', path].local_browser_only)
            self.assertEqual(server.SMALL_BODY_POST[path], server.MAX_PLUGIN_MANAGE_BODY)
        wrong = publish('1.0.0', 'other')
        with self.error('bad_param'):
            self.manage(action, **wrong)
        self.assertFalse((self.app / 'plugins/other').exists())
        request = publish('1.0.0')
        for role, address in [('viewer', '127.0.0.1'), ('admin', 'example.invalid')]:
            with plugins.request_context(role, address):
                self.assertNotIn('repository', self.manage())
                with self.error('forbidden'):
                    self.manage(action, **request)
        with self.error('bad_param'):
            self.manage(action, **dict(request, confirm=1))
        self.assertFalse(self.manage(action, **request)['loaded'])
        self.assertTrue(self.manage('enable', id=pid)['loaded'])
        self.assertEqual(self.managed_row(pid)['source'], 'repository')
        self.assertEqual(self.managed_row(pid)['sha256'], request['sha256'])
        self.assertFalse(self.managed_row(pid)['official'])
        next_request = publish('2.0.0')
        self.assertTrue(self.manage()['repository'][0]['update'])
        with self.error('not_found'):
            self.manage(action, **request)
        self.assertTrue(self.manage(action, upgrade=True, **next_request)['upgraded'])
        with self.error('already_exists'):
            self.manage(action, upgrade=True, **next_request)
        self.assertEqual(plugins.call_capability('sample.read')['result'], '2.0.0')
        self.manage('rollback', id=pid, confirm=True)
        self.assertEqual(plugins.call_capability('sample.read')['result'], '1.0.0')
        self.manage('uninstall', id=pid, confirm=True)
        with self.error('not_found'):
            self.manage(action, upgrade=True, **next_request)
        self.assertEqual(self.managed_row(pid)['status'], 'removed')
        self.assertFalse(self.manage(action, **next_request)['loaded'])
        self.assertTrue(self.manage('enable', id=pid)['loaded'])
        index.write_bytes(b'{')
        self.assertTrue(self.manage()['repository_error'])
        self.assertTrue(self.managed_row(pid)['loaded'])

    def test_private_archive_rollback_and_restore(self):
        pid = 'demo'
        manifest = dict(id=pid, api=2, version='1.0.0', permissions={'storage': True}, data_version=2)
        code = "def setup(ctx): ctx.register_capability('demo.read', lambda: 3)"
        plugin_packages.install_local(package(manifest, code), confirm=True, activate=True)
        self.assertTrue(plugins.set_enabled(pid, True)['loaded'])
        state = config.state_root()
        saved = ['plugins/demo.json', 'plugin_settings/demo.json', 'plugin_data/demo/test.bin']
        shared = ['plugins/other.json', 'instances/second/plugins/demo.json', 'assets/item.bin']
        for name in saved + shared:
            path = state / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'{}')
        request = dict(id=pid, confirm=True)
        with self.error('bad_param'):
            self.manage('uninstall', archive_data=1, **request)
        self.write('dependent', requires=[ref(pid, 'demo.read')])
        self.assertTrue(plugins.set_enabled('dependent', True)['loaded'])
        with patch.object(plugin_packages, '_registry_save', side_effect=OSError('disk')), self.error('plugin_error'):
            self.manage('uninstall', archive_data=True, **request)
        self.assertEqual(plugins.call_capability('demo.read')['result'], 3)
        self.assertEqual(plugins.call_capability('dependent.read')['result'], 1)
        self.assertTrue(all((state / name).read_bytes() == b'{}' for name in saved + shared))
        self.manage('uninstall', **request)
        self.assertFalse(plugins.capability_providers('dependent.read'))
        self.assertTrue(all((state / name).is_file() for name in saved))
        with self.error('bad_param'):
            plugin_packages.install_local(package(dict(manifest, data_version=1), code), confirm=True)
        self.assertFalse(self.manage('restore', **request)['loaded'])
        with self.error('not_found'):
            self.manage('restore', **request)
        self.assertTrue(self.managed_row(pid)['permissions']['permissions']['storage'])
        self.manage('enable', id=pid)
        result = self.manage('uninstall', archive_data=True, **request)
        self.assertEqual(self.managed_row(pid)['data_archive'], result['data_archive'])
        destination = state / 'plugin-data-removed' / result['data_archive']
        self.assertTrue(all((destination / name).read_bytes() == b'{}' for name in saved))
        self.assertFalse(any((state / name).exists() for name in saved))
        self.assertTrue(all((state / name).read_bytes() == b'{}' for name in shared))
        self.assertTrue(self.manage('restore', **request)['restored'])
        self.assertFalse(any((state / name).exists() for name in saved))

    def test_install_rejects_invalid_contract_and_changed_backup(self):
        base = dict(id='third', api=2, version='1.0.0')
        code = "def setup(ctx): ctx.register_capability('third.read', lambda: 1)"
        for bad in (dict(id='console'), dict(id='run'), dict(group='core'), dict(sdk=9),
                    dict(worker={'timeout': 0}), dict(worker={'on_demand': True}),
                    dict(worker={'on_demand': 1}), dict(requires=[{}]), dict(permissions={'python': True}),
                    dict(permissions={'capabilities': ['run:run.submit']}), dict(min_framework_version='later')):
            with self.subTest(fields=bad), self.assertRaises(CliError):
                plugin_packages.install_local(package(dict(base, **bad), code), confirm=True)
        data = package(base, code)
        with self.error('bad_param'):
            plugin_packages.install_local(data, confirm=True, expected_sha256='0' * 64)
        digest = hashlib.sha256(data).hexdigest()
        first = plugin_packages.install_local(data, confirm=True, activate=True, expected_sha256=digest)
        self.assertEqual(first['sha256'], digest)
        self.assertTrue(plugins.set_enabled('third', True)['loaded'])
        with self.error('already_exists'):
            plugin_packages.install_local(data, confirm=True)
        second = plugin_packages.install_local(package(dict(base, version='2.0.0'), code.replace('1', '2')),
                                               confirm=True, upgrade=True, activate=True)
        (Path(second['backup']) / 'plugin.py').write_text(code + '\n', encoding='utf8')
        with self.error('bad_param'):
            plugin_packages.rollback_local('third', confirm=True, activate=True)
        self.assertEqual(plugins.call_capability('third.read')['result'], 2)
        newer = package(dict(base, version='3.0.0', data_version=2), code.replace('1', '3'))
        plugin_packages.install_local(newer, confirm=True, upgrade=True, activate=True)
        with self.assertRaisesRegex(CliError, '私有数据版本'):
            plugin_packages.rollback_local('third', confirm=True, activate=True)
        self.assertEqual(plugins.call_capability('third.read')['result'], 3)


if __name__ == '__main__':
    unittest.main()
