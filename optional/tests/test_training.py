"""Real host, SQL stores, library, gateway and LoRA installation; synthetic backend only."""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, ExitStack
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import secrets
import shutil
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import uuid
import venv

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / name) for name in ('py', 'web', 'tools', 'tests')]
from test_intake_paths import picture


def model():
    fields = {f'lora_unet_x.lora_{k}.weight': dict(dtype='F32', shape=[1, 1], data_offsets=[n, n+4])
              for k, n in [('down', 0), ('up', 4)]}
    header = json.dumps(fields).encode()
    header += b' ' * (-len(header) % 8)
    return struct.pack('<Q', len(header)) + header + struct.pack('<ff', .2, .4)


class Training(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global plugins, permissions, config, tasks, CliError, server, plugin_packages, source_release
        stack = ExitStack()
        cls.addClassCleanup(stack.close)
        cls.app = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='training-app-')))
        stack.enter_context(patch.dict(os.environ))
        for key in list(os.environ):
            if key.startswith(('AGENT_BRIDGE_', 'INTAKE_', 'COMFY_')):
                del os.environ[key]
        os.environ.update(AGENT_BRIDGE_HOME=str(cls.app), AGENT_BRIDGE_ROOT=str(cls.app))
        stack.enter_context(patch.dict(sys.modules))
        for name in list(sys.modules):
            if name in ('server', 'agentbridge') or name.startswith(('agentbridge.', 'agentbridge_plugin_')):
                del sys.modules[name]
        import source_release
        from agentbridge import config, permissions, plugins, tasks, plugin_packages
        from agentbridge.output import CliError
        files = {}
        for pid in ('intake', 'training', 'agent_gateway', 'lora_hub'):
            directory = cls.app / 'plugins' / pid
            source = ROOT / ('optional/plugins' if pid == 'training' else 'plugins') / pid
            shutil.copytree(source, directory, ignore=shutil.ignore_patterns('__pycache__'))
            for file in directory.rglob('*'):
                if file.is_file():
                    files[file.relative_to(cls.app).as_posix()] = hashlib.sha256(file.read_bytes()).hexdigest()
        inventory = (ROOT / 'tools/optional-plugins.json').read_bytes()
        (cls.app / 'tools').mkdir()
        (cls.app / 'tools/optional-plugins.json').write_bytes(inventory)
        files['tools/optional-plugins.json'] = hashlib.sha256(inventory).hexdigest()
        (cls.app / 'MANIFEST.json').write_text(json.dumps(dict(files=files)), encoding='utf8')
        import server
        cls.admin, cls.viewer = secrets.token_hex(), secrets.token_hex()
        handler = type('Local', (server.Handler,), dict(tokens={cls.admin:'admin', cls.viewer:'viewer'}))
        cls.http = server.BoundedThreadingHTTPServer(('127.0.0.1', 0), handler)
        cls.addClassCleanup(cls.http.server_close)
        threading.Thread(target=cls.http.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.http.shutdown)

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.home = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix='training-state-')))
        self.stack.enter_context(patch.dict(os.environ, AGENT_BRIDGE_HOME=str(self.home)))
        config.reset_cache()
        self.stack.enter_context(patch.object(config, 'CONFIG_PATH', self.home / 'config.json'))
        self.comfy = self.home / 'comfy'
        base = self.comfy / 'models/checkpoints/base.safetensors'
        base.parent.mkdir(parents=True)
        base.write_bytes(b'synthetic')
        config.CONFIG_PATH.write_text(json.dumps(dict(
            comfy_dir=str(self.comfy), lora_manager=False, enabled_plugins=['training'],
        )), encoding='utf8')
        self.stack.enter_context(plugins.request_context('admin', '127.0.0.1'))
        self.ctx = {c.plugin_id:c for c in plugins.discover(refresh=True)}
        self.assertIn('training', self.ctx, plugins.errors())
        self.assertEqual(self.ctx['training'].root, self.app / 'plugins/training')
        self.root = self.home / '.state/training'
        self.stack.callback(self.stop)

    def stop(self):
        tasks.cancel_for_plugin('training')
        for task in tasks.list_tasks(plugin='training', include_done=False):
            tasks.wait(task['id'], 8)
        for ctx in list(plugins.discover()):
            self.assertEqual(plugins._retire_context(ctx), '')
        plugins._publish_loaded([])

    def post(self, action, **body):
        if action not in ('state', 'status', 'usage'):
            body.setdefault('instance', 'default')
        fn = next(f for _, path, f in plugins.all_routes() if path == '/api/training/' + action)
        self.assertTrue(fn.local_browser_only)
        return plugins.call_route(fn, {}, body)

    def http_post(self, action, body, *, viewer=False, origin=True):
        port = self.http.server_port
        http = HTTPConnection('127.0.0.1', port, timeout=8)
        try:
            headers = {'Authorization':'Bearer ' + (self.viewer if viewer else self.admin),
                       'Content-Type':'application/json'}
            if origin:
                headers['Origin'] = 'http://127.0.0.1:' + str(port)
            http.request('POST', '/api/training/' + action, json.dumps(body), headers)
            response = http.getresponse()
            return response.status, json.loads(response.read())
        finally:
            http.close()

    def image(self, n=3):
        raw = base64.b64encode(picture(n)).decode()
        data = plugins.call_capability('asset.contribute', dict(positive='sample', targets=['default-prompts'],
                                      keep_original=True, image_b64=raw), plugin='intake')['result']
        return {k:data[k] for k in ('scope', 'resource_id', 'version')}

    def assets(self, **query):
        route = next(fn for method, path, fn in plugins.all_routes()
                     if method == 'GET' and path == '/api/intake/assets')
        return plugins.call_route(route, {k: [v] for k, v in query.items()})

    def dataset(self, confirmed=True):
        return self.post('save', revision=0, name='临时集合', config=dict(base='base.safetensors'),
                         items=[dict(self.image(), confirmed=confirmed, caption='sky')])

    def simulated(self, behavior='success'):
        scripts = self.root / 'runtime/sd-scripts'
        scripts.mkdir(parents=True, exist_ok=True)
        venv.EnvBuilder(with_pip=False).create(self.root / 'runtime/venv')
        self.launch_log = self.home / 'launch.log'
        script = scripts / 'train_network.py'
        script.write_text('''from pathlib import Path
import os, sys, time
with Path(__LAUNCH_LOG__).open('a', encoding='utf8') as stream:
    stream.write('run\\n')
assert os.environ['HF_HUB_OFFLINE'] == '1'
assert '--train_data_dir' in sys.argv and '--network_module' in sys.argv
assert Path('input/1_mimi/0.txt').read_text() == 'sky'
assert Path('input/1_mimi/0.png').read_bytes().startswith(b'\\x89PNG')
Path('cache/test.bin').write_bytes(b'cache')
''' + {'success':f"Path('result.safetensors').write_bytes({model()!r})",
       'fail':'raise SystemExit(3)', 'missing':'pass', 'wait':'time.sleep(15)'}[behavior], encoding='utf8')
        script.write_text(script.read_text(encoding='utf8').replace('__LAUNCH_LOG__', repr(str(self.launch_log))), encoding='utf8')
        self.ctx['training'].settings.set({'enabled':True})
        self.post('state')

    def launch_count(self):
        path = self.home / 'launch.log'
        return len(path.read_text(encoding='utf8').splitlines()) if path.is_file() else 0

    def submit(self, dataset):
        return dict(id=dataset['id'], revision=dataset['revision'], operation_id=uuid.uuid4().hex, confirm=True)

    def wait(self, op, wanted):
        for _ in range(180):
            job = next(j for j in self.post('state')['jobs'] if j['operation_id'] == op)
            if job['state'] in wanted:
                return job
            time.sleep(.06)
        self.fail(str(job))

    def test_manifest_http_and_core_only(self):
        self.assertEqual(permissions.OFFICIAL_PLUGINS, set(source_release.PLUGINS))
        self.assertNotIn('training', permissions.CORE_PLUGINS | permissions.TRUSTED_BUILTINS)
        self.assertEqual(
            self.ctx['training'].permissions,
            permissions.validate_permissions(
                self.ctx['training'].manifest['permissions'], 'training', panel=True,
            ),
        )
        self.assertIn('training', [p['id'] for p in plugins.panels()])
        self.assertNotIn('agentbridge_plugin_training.backend', sys.modules)
        self.assertFalse(self.root.exists())
        self.assertEqual(self.http_post('status', {}, viewer=True)[0], 403)
        self.assertEqual(self.http_post('status', {}, origin=False)[0], 403)
        self.assertEqual(self.http_post('status', {})[1]['data'], {'instance':'default', 'active':False})
        self.assertFalse((self.root / 'studio.sqlite3').exists())
        self.assertEqual(plugins.call_capability('training.usage', plugin='training')['result']['bytes'], 0)
        self.assertEqual(plugins.call_capability('training.catalog', plugin='training')['result']['total'], 0)
        self.assertFalse((self.root / 'studio.sqlite3').exists())
        with plugins.request_context('admin', '203.0.113.1'), self.assertRaises(CliError):
            plugins.call_capability('training.catalog', plugin='training')
        with patch.dict(os.environ, AGENT_BRIDGE_CORE_ONLY='1'):
            plugins.discover(refresh=True)
            self.assertFalse(plugins.capability_providers('training.status'))
            self.assertTrue(plugins.capability_providers('asset.source'))

    def test_http_manual_approval_and_gateway(self):
        import agentbridge_plugin_agent_gateway as gateway
        ref = self.image()
        body = dict(name='标签', items=[dict(ref, caption='手动', confirmed=False)], revision=0, instance='default')
        status, result = self.http_post('save', body)
        self.assertEqual(status, 200, result)
        dataset = result['data']
        payload = dict(ref, instance='default', id=dataset['id'], revision=1, suggestion='cloud')
        req = dict(id=1, name='training.suggest', provider='training', payload=payload)
        with plugins.request_context(None, None):
            catalog = gateway.dispatch(dict(provider='training', name='training.catalog'))['result']
            self.assertEqual(catalog['items'][0]['id'], dataset['id'])
            item = gateway.dispatch(dict(provider='training', name='training.catalog', payload=dict(id=dataset['id'])))['result']
            self.assertEqual(item['version'], ref['version'])
            self.assertNotIn('config', item)
            with self.assertRaisesRegex(gateway.Failure, 'confirmation_required'):
                gateway.dispatch(req)
            with self.assertRaisesRegex(gateway.Failure, 'capability_not_exposed'):
                gateway.dispatch(dict(req, name='training.start', confirm=True))
            reply = gateway.dispatch(dict(req, confirm=True))['result']
            self.assertEqual(reply['status'], 'pending')
        updated = self.post('read', id=dataset['id'])
        self.assertEqual(updated['items'][0]['caption'], '手动')
        self.assertEqual(updated['items'][0]['suggestion'], 'cloud')
        updated['items'][0]['confirmed'] = True
        saved = self.post('save', **updated)
        with self.assertRaises(CliError):
            self.post('suggest', id=saved['id'], revision=saved['revision'], ref=ref, provider='new', suggestion='late')
        with self.assertRaises(CliError):
            self.post('save', **updated)
        self.assertEqual(self.post('read', id=saved['id']), saved)

    def test_long_lived_agent_observes_external_instance_switch(self):
        from agentbridge import instances
        import agentbridge_plugin_agent_gateway as gateway
        dataset = self.dataset(confirmed=False)
        instances.add_instance(dict(id='second'))
        # A separate workbench process switched instances while the gateway stayed open.
        cfg = json.loads(config.CONFIG_PATH.read_text(encoding='utf8'))
        cfg['active_instance'] = 'second'
        config.CONFIG_PATH.write_text(json.dumps(cfg), encoding='utf8')
        config.reset_cache()
        with plugins.request_context(None, None):
            ref = {k:dataset['items'][0][k] for k in ('scope', 'resource_id', 'version')}
            payload = dict(ref, instance='default', id=dataset['id'], revision=1, suggestion='cloud')
            with self.assertRaises(CliError) as stale:
                gateway.dispatch(dict(provider='training', name='training.suggest', payload=payload, confirm=True))
            self.assertEqual(stale.exception.code, 'instance_changed')
            with self.assertRaises(CliError) as changed:
                gateway.dispatch(dict(provider='training', name='training.catalog'))
            self.assertEqual(changed.exception.code, 'instance_changed')
        instances.switch_instance('default')
        self.assertEqual(self.post('read', id=dataset['id']), dataset)

    def test_versions_instance_removal_and_missing_backend(self):
        dataset = self.dataset()
        self.assertFalse(self.post('state')['backend']['available'])
        with self.assertRaisesRegex(CliError, '尚未启用'):
            self.post('start', **self.submit(dataset))
        self.assertEqual(self.post('state')['jobs'], [])
        self.assertFalse((self.root / 'runtime').exists())
        ref = self.image()
        for changed in [dict(scope='other'), dict(version='stale')]:
            with self.assertRaises(CliError):
                self.post('save', revision=0, name='other', items=[dict(ref, **changed)])
        with self.assertRaises(CliError):
            self.post('save', **dict(dataset, config=dict(base='../outside.safetensors')))
        with self.assertRaises(CliError):
            self.post('read', id=dataset['id'], instance='other')
        self.assertEqual(self.post('save', **dict(dataset, items=[]))['items'], [])
        self.assertEqual(plugins.call_capability('asset.source', ref, plugin='intake')['result']['version'], ref['version'])

    def test_start_register_retry_snapshot_and_clean(self):
        dataset = self.dataset()
        self.simulated()
        submit = self.submit(dataset)
        op = submit['operation_id']
        with self.assertRaises(CliError):
            self.post('start', **dict(submit, confirm=1))
        def run(_):
            with plugins.request_context('admin', '127.0.0.1'):
                return self.post('start', **submit)['operation_id']
        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(list(pool.map(run, range(2))), [op, op])
        job = self.wait(op, ['completed', 'failed', 'receipt_unknown'])
        self.assertEqual(job['state'], 'completed', job)
        self.assertEqual(job['sha256'], hashlib.sha256(model()).hexdigest())
        self.assertFalse(self.post('status')['active'])
        self.post('save', **dict(dataset, items=[]))
        self.assertEqual(self.post('snapshot', operation_id=op), dataset)
        self.assertEqual(self.post('start', **submit)['state'], 'completed')
        with self.assertRaises(CliError):
            self.post('start', **dict(submit, revision=2))
        folder = self.root / 'jobs' / op
        output = folder / 'result.safetensors'
        output.write_bytes(b'bad result')
        with self.assertRaises(CliError):
            self.post('register', operation_id=op, confirm=True)
        output.write_bytes(model())
        registered = self.post('register', operation_id=op, confirm=True)
        self.assertEqual(self.post('register', operation_id=op, confirm=True), registered)
        actual = self.comfy / 'models/loras' / registered['registered']
        self.assertEqual(actual.read_bytes(), model())
        found = plugins.call_capability('asset.list', dict(collection=registered['collection']), plugin='intake')['result']
        self.assertEqual(found['items'][0]['version'], dataset['items'][0]['version'])
        frozen = self.assets(collection=registered['collection'])['registration']
        self.assertEqual(frozen['dataset'], {k: v for k, v in dataset.items() if k != 'items'})
        self.assertEqual(frozen['result'], dict(name=registered['registered'], version=job['sha256']))
        before = self.post('usage')
        self.assertGreater(before['reclaimable'], 0)
        (folder / 'cache/test.bin').write_bytes(b'stale')
        with self.assertRaises(CliError):
            self.post('clear', revision=before['revision'], confirm=True)
        revision = self.post('usage')['revision']
        self.assertEqual(self.post('clear', revision=revision, confirm=True)['bytes'], 0)
        self.assertEqual(self.post('snapshot', operation_id=op), dataset)
        self.assertEqual(output.read_bytes(), model())
        self.assertEqual(actual.read_bytes(), model())

    def test_result_survives_lost_receipt_disable_and_uninstall(self):
        first, second = self.image(), self.image(4)
        dataset = self.post('save', revision=0, name='study', config=dict(base='base.safetensors'),
                            items=[dict(first, confirmed=True, caption='sky'), dict(second, confirmed=True, caption='云')])
        self.simulated()
        op = self.post('start', **self.submit(dataset))['operation_id']
        self.wait(op, ['completed'])
        from agentbridge import worker_panel
        real_call = worker_panel.call_provider
        imports = []
        interrupt = [True]

        def lose_receipt(ctx, call):
            if call['name'] == 'lorahub.import':
                imports.append(call['payload'].get('operation_id'))
            result = real_call(ctx, call)
            if call['name'] == 'asset.collection' and interrupt[0]:
                interrupt[0] = False
                raise CliError('unavailable', 'receipt lost')
            return result

        with patch.object(worker_panel, 'call_provider', side_effect=lose_receipt), self.assertRaises(CliError):
            self.post('register', operation_id=op, confirm=True)
        record, = self.assets(**first)['registrations']
        self.assertEqual(record['caption'], 'sky')
        route = next(fn for method, path, fn in plugins.all_routes()
                     if method == 'POST' and path == '/api/intake/assets')
        plugins.call_route(route, {}, dict(first, action='detach', collection=record['collection']))
        with patch.object(worker_panel, 'call_provider', side_effect=lose_receipt):
            job = self.post('register', operation_id=op, confirm=True)
        self.assertEqual(imports, [op], 'retrying registration reuses the installed LoRA')
        self.assertTrue(job['recorded'])
        self.assertNotIn('registrations', self.assets(**first))
        plugins.set_enabled('training', False)
        self.assertFalse(plugins.capability_providers('training.status'))
        saved = self.assets(**second)
        self.assertEqual(saved['registrations'], [dict(record, caption='云', position=2)])
        self.assertTrue(plugins.uninstall('training', archive_data=False)['removed'])
        self.addCleanup(self.restore_training)
        plugins.discover(refresh=True)
        self.assertFalse(plugins.capability_providers('training.status'))
        self.assertEqual(self.assets(**second), saved)
        summary = self.assets(collection=job['collection'])['registration']
        self.assertEqual(summary['result'], dict(name=job['registered'], version=job['sha256']))
        self.assertEqual(summary['dataset']['id'], dataset['id'])
        self.assertEqual(summary['count'], 2)
        for field in ('_installed', 'provider', 'suggestion', str(self.home)):
            self.assertNotIn(field, str(saved['registrations']))

    def restore_training(self):
        plugin_packages.restore_local('training', confirm=True)
        plugins.set_enabled('training', True)

    def test_legacy_registration_only_supplements_existing_links(self):
        first, second = self.image(), self.image(8)
        dataset = self.post('save', revision=0, name='legacy', config=dict(base='base.safetensors'),
                            items=[dict(first, confirmed=True, caption='sky'), dict(second, confirmed=True, caption='雨')])
        self.simulated()
        op = self.post('start', **self.submit(dataset))['operation_id']
        self.wait(op, ['completed'])
        from agentbridge import worker_panel
        real_call = worker_panel.call_provider

        def interrupt(ctx, call):
            if call['name'] == 'asset.collection':
                raise CliError('unavailable', 'interrupted')
            return real_call(ctx, call)

        with patch.object(worker_panel, 'call_provider', side_effect=interrupt), self.assertRaises(CliError):
            self.post('register', operation_id=op, confirm=True)
        # Stop the idle worker, then fabricate an older receipt state and manual link changes.
        self.assertTrue(plugins.reload_plugin('training')['loaded'])
        import sqlite3
        with closing(sqlite3.connect(self.root / 'studio.sqlite3')) as db:
            job = json.loads(db.execute('SELECT job FROM jobs WHERE operation_id=?', (op,)).fetchone()[0])
            self.assertIn('_installed', job)
            job.update(registered=job['_installed'], collection='legacy', reason='')
            db.execute('UPDATE jobs SET job=? WHERE operation_id=?', (json.dumps(job), op))
            db.commit()
        route = next(fn for method, path, fn in plugins.all_routes()
                     if method == 'POST' and path == '/api/intake/assets')
        for ref in (first, second):
            plugins.call_route(route, {}, dict(ref, action='attach', collection='legacy'))
        plugins.call_route(route, {}, dict(first, action='detach', collection='legacy'))
        imports = []

        def counted(ctx, call):
            if call['name'] == 'lorahub.import':
                imports.append(call['payload'].get('operation_id'))
            return real_call(ctx, call)

        with patch.object(worker_panel, 'call_provider', side_effect=counted):
            self.assertTrue(self.post('register', operation_id=op, confirm=True)['recorded'])
        self.assertEqual(imports, [], 'an older installed receipt is reused without a duplicate install')
        page = self.assets(collection='legacy')
        self.assertEqual(page['registration']['count'], 2)
        self.assertEqual([row['resource_id'] for row in page['items']], [second['resource_id']])
        self.assertNotIn('registrations', self.assets(**first))
        self.assertEqual(self.assets(**second)['registrations'][0]['caption'], '雨')

    def test_cancel_and_reconcile(self):
        dataset = self.dataset()
        self.simulated('wait')
        job = self.post('start', **self.submit(dataset))
        op = job['operation_id']
        self.wait(op, ['running'])
        self.assertTrue(self.post('status')['active'])
        self.assertEqual(self.post('usage')['reclaimable'], 0)
        with self.assertRaises(CliError):
            self.post('start', **self.submit(dataset))
        self.assertTrue(self.post('cancel', operation_id=op, confirm=True)['cancel_requested'])
        self.wait(op, ['cancelled'])
        self.assertFalse(self.post('status')['active'])
        self.assertEqual(self.post('cancel', operation_id=op, confirm=True)['state'], 'cancelled')

    def test_reload_cancels_owned_process_and_keeps_snapshot(self):
        dataset = self.dataset()
        self.simulated('wait')
        op = self.post('start', **self.submit(dataset))['operation_id']
        self.wait(op, ['running'])
        self.assertTrue(plugins.reload_plugin('training')['loaded'])
        self.wait(op, ['cancelled'])
        self.assertFalse(self.post('status')['active'])
        self.assertEqual(self.post('snapshot', operation_id=op), dataset)

    def test_failure_unknown_and_reopen(self):
        dataset = self.dataset()
        self.simulated('fail')
        submit = self.submit(dataset)
        op = self.post('start', **submit)['operation_id']
        self.wait(op, ['failed'])
        self.assertEqual(self.launch_count(), 1)
        # Stop the idle worker and fabricate a lost-receipt record to exercise manual resolution.
        self.assertTrue(plugins.reload_plugin('training')['loaded'])
        import sqlite3
        with closing(sqlite3.connect(self.root / 'studio.sqlite3')) as db:
            job = json.loads(db.execute('SELECT job FROM jobs WHERE operation_id=?', (op,)).fetchone()[0])
            job.update(state='receipt_unknown', reason='尚无有效回执。')
            db.execute('UPDATE jobs SET state=?,job=? WHERE operation_id=?',
                       ('receipt_unknown', json.dumps(job), op))
            db.commit()
        (self.root / 'jobs' / op / 'receipt.json').unlink()
        self.assertFalse(self.post('status')['active'])
        self.assertEqual(self.post('start', **submit)['state'], 'receipt_unknown')
        self.assertEqual(self.launch_count(), 1, 'an uncertain receipt must never relaunch automatically')
        self.assertEqual(self.post('state')['jobs'][0]['state'], 'receipt_unknown')
        self.assertEqual(self.post('resolve', operation_id=op, confirm=True)['state'], 'failed')

    def test_offline_original_fails_before_backend_and_keeps_annotations(self):
        output = self.comfy / 'output'
        output.mkdir()
        image = output / 'sample.png'
        image.write_bytes(picture(6))
        route = next(fn for method, path, fn in plugins.all_routes()
                     if method == 'POST' and path == '/api/intake/assets')
        ref = plugins.call_route(route, {}, dict(action='external', path=image.name))
        dataset = self.post('save', revision=0, name='离线', config=dict(base='base.safetensors'),
                            items=[dict(ref, confirmed=True, caption='sky')])
        self.simulated()
        image.rename(output / 'moved.png')
        job = self.post('start', **self.submit(dataset))
        self.wait(job['operation_id'], ['failed'])
        self.assertEqual(self.launch_count(), 0, 'offline input must fail before launching the trainer')
        self.assertEqual(self.post('read', id=dataset['id']), dataset)
        self.assertEqual((output / 'moved.png').read_bytes(), picture(6))

    def test_instance_change_and_recovered_heartbeat(self):
        from agentbridge import instances
        dataset = self.dataset()
        self.simulated('wait')
        op = self.post('start', **self.submit(dataset))['operation_id']
        self.wait(op, ['running'])
        folder = self.root / 'jobs' / op
        config_data = json.loads((folder / 'config.json').read_text(encoding='utf8'))
        receipt = folder / 'receipt.json'
        running = json.loads(receipt.read_text(encoding='utf8'))
        receipt.write_text(json.dumps(dict(running, instance='other')), encoding='utf8')
        self.assertFalse(self.post('status')['active'])
        receipt.write_text(json.dumps(running), encoding='utf8')
        self.assertTrue(self.post('status')['active'])
        with self.assertRaises(CliError):
            self.post('resolve', operation_id=op, confirm=True)
        instances.add_instance(dict(id='second'))
        instances.switch_instance('second')
        with self.assertRaises(CliError) as stale:
            self.post('status')
        self.assertEqual(stale.exception.code, 'instance_changed')
        with self.assertRaises(CliError) as mismatch:
            self.post('cancel', operation_id=op, confirm=True)
        self.assertEqual(mismatch.exception.code, 'instance_changed')
        self.assertFalse((folder / 'cancel').exists())
        instances.switch_instance('default')
        self.assertTrue(self.post('status')['active'])
        os.utime(receipt, (time.time() - 100, time.time() - 100))
        self.assertFalse(self.post('status')['active'])
        self.assertEqual(self.post('state')['jobs'][0]['state'], 'receipt_unknown')
        receipt.write_text(json.dumps(dict(running, state='cancelled')), encoding='utf8')
        self.assertEqual(self.post('state')['jobs'][0]['state'], 'cancelled')

    def test_cleanup_rejects_unowned_content_and_hardlinks(self):
        dataset = self.dataset()
        self.simulated('missing')
        op = self.post('start', **self.submit(dataset))['operation_id']
        self.wait(op, ['failed'])
        folder = self.root / 'jobs' / op
        before = self.post('usage')
        marker = folder / 'config.json'
        data = marker.read_bytes()
        marker.write_bytes(b'{}')
        with self.assertRaises(CliError) as conflict:
            self.post('clear', revision=before['revision'], confirm=True)
        self.assertEqual(conflict.exception.code, 'conflict')
        marker.write_bytes(data)
        original = self.home / 'sample.png'
        original.write_bytes(picture(9))
        os.link(original, folder / 'cache/other.png')
        with self.assertRaises(CliError) as conflict:
            self.post('clear', revision=before['revision'], confirm=True)
        self.assertEqual(conflict.exception.code, 'conflict')
        self.assertEqual(original.read_bytes(), picture(9))
        self.assertTrue((folder / 'input/1_mimi/0.png').exists())

    def test_uninstall_verified_restore_retains_annotations(self):
        dataset = self.dataset()
        self.assertTrue(plugins.uninstall('training', archive_data=False)['removed'])
        self.assertFalse(plugins.capability_providers('training.status'))
        self.assertTrue(plugins.capability_providers('asset.source'))
        self.restore_training()
        self.assertEqual(self.post('read', id=dataset['id']), dataset)


if __name__ == '__main__':
    unittest.main()
