"""真实插件注册、进程、安装和回收，外部提交只到模拟客户端。"""
from concurrent.futures import ThreadPoolExecutor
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
        for rel, data in source_release.collect().items():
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
        cls.official = set(source_release.PLUGINS)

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

    def write(self, pid, code=None, **fields):
        path = self.app / 'plugins' / pid
        path.mkdir(exist_ok=True)
        manifest = dict(id=pid, api=2, version='1.0.0', **fields)
        (path / 'manifest.json').write_text(json.dumps(manifest), encoding='utf8')
        if code is None:
            code = f"def setup(ctx): ctx.register_capability('{pid}.read', lambda: 1)"
        (path / 'plugin.py').write_text(code, encoding='utf8')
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

    def test_host_owns_identity_and_entry_points(self):
        self.assertEqual(self.official, permissions.OFFICIAL_PLUGINS)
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
                with self.error('worker_disabled'):
                    plugins.call_route(route, {}, {})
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

    def test_install_rejects_invalid_contract_and_changed_backup(self):
        base = dict(id='third', api=2, version='1.0.0')
        code = "def setup(ctx): ctx.register_capability('third.read', lambda: 1)"
        for bad in (dict(id='console'), dict(id='run'), dict(group='core'), dict(sdk=9),
                    dict(worker={'timeout': 0}), dict(requires=[{}]), dict(permissions={'python': True}),
                    dict(permissions={'capabilities': ['run:run.submit']}), dict(min_framework_version='later')):
            with self.subTest(fields=bad), self.assertRaises(CliError):
                plugin_packages.install_local(package(dict(base, **bad), code), confirm=True)
        data = package(base, code)
        with self.error('bad_param'):
            plugin_packages.install_local(data, confirm=True, expected_sha256='0' * 64)
        digest = hashlib.sha256(data).hexdigest()
        first = plugin_packages.install_local(data, confirm=True, activate=True, expected_sha256=digest)
        self.assertEqual(first['sha256'], digest)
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
