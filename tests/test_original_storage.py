"""Original-image storage acceptance tests on disposable synthetic data."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from io import BytesIO
import hashlib, importlib, json, os, sqlite3, sys, tempfile, threading, time, unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'tests'), str(ROOT / 'py')]
import test_batch_ledger as ledger
from agentbridge import config, plugins, registry
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from agentbridge.services import batch_ledger, preview_cache

API = '/api/studio/originals'
FILE = API + '/file'
LIBRARIES = {'character', 'wardrobe', 'style', 'material'}
LOCAL, REMOTE = '127.0.0.1', '192.0.2.44'
ALTERNATE_TEMP = 'MIMI_ORIGINAL_STORAGE_ALT_TEMP'


def png(n):
    out = BytesIO()
    Image.new('RGB', (8, 6), ((n * 47) % 256, (n * 89) % 256, (n * 23) % 256)).save(out, 'PNG')
    return out.getvalue()


class OriginalStorageTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        use = stack.enter_context
        temp = tempfile.TemporaryDirectory(prefix='original-storage-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        alternate = os.environ.get(ALTERNATE_TEMP, '')
        self.alternate = Path(alternate) if alternate and Path(alternate).is_dir() else None
        use(patch.dict(os.environ, {'AGENT_BRIDGE_HOME': str(self.root), 'AGENT_BRIDGE_ROOT': str(ROOT)}))
        use(patch.multiple(config, _data_root=self.root, _active_path=None, _cache=None))
        use(patch.object(registry, '_cache', None))
        use(patch.object(plugins, '_loaded', []))
        self.local_out, self.other_out = self.root / 'out-local', self.root / 'out-other'
        self.local_out.mkdir()
        self.other_out.mkdir()
        self.config = self.root / 'config.json'
        self.config.write_text(json.dumps({
            'data_dir': str(self.root), 'active_instance': 'local', 'queue_memory_enabled': False,
            'instances': [{'id': 'local', 'comfy_url': 'http://127.0.0.1:18188', 'output_dir': str(self.local_out)},
                          {'id': 'other', 'comfy_url': 'http://127.0.0.1:18189', 'output_dir': str(self.other_out)}],
        }), encoding='utf8')
        config.load(self.config)
        self.storage = importlib.reload(importlib.import_module('agentbridge.services.original_storage'))
        self.original_files = importlib.import_module('agentbridge.services.original_files')
        self.routes, self.downloads, self.serial = None, {}, 0
        self.view_hook = None

        def view(client, filename, subfolder='', type_='output', **_kwargs):
            raw = self.downloads.get((client.base_url, filename, subfolder, type_))
            if raw is None:
                raise CliError('comfy_not_found', '合成输出不存在')
            hook = self.view_hook
            if hook is not None:
                hook(client.base_url, filename, subfolder, type_)
            return raw, 'image/png'

        use(patch.object(ComfyClient, 'view_bytes', new=view))
        self.call(batch_ledger.recent, 0)
        self.ledger_path = config.global_state_root() / 'batches' / 'ledger.sqlite3'

    def call(self, function, *args, role='admin', remote=LOCAL, **kwargs):
        with plugins.request_context(role, remote):
            return function(*args, **kwargs)

    def assertCode(self, code, function, *args, **kwargs):
        with self.assertRaises(CliError) as found:
            function(*args, **kwargs)
        self.assertEqual(found.exception.code, code)

    def api(self, body, **context):
        return self.call(self.storage.execute, json.loads(json.dumps(body)), **context)

    def archive(self, job, index=0, libraries=(), **context):
        return self.call(self.storage.archive, job, index, tuple(libraries), **context)

    def summary(self):
        return self.api({'action': 'summary'})

    def reload(self, instance=None):
        config.reset_cache()
        if instance:
            raw = json.loads(self.config.read_text(encoding='utf8'))
            raw['active_instance'] = instance
            self.config.write_text(json.dumps(raw), encoding='utf8')
        config.load(self.config)

    def files(self, root):
        return sorted(path for path in Path(root).rglob('*') if path.is_file())

    def job(self, job_id, outputs=None, *, status='completed', record=True, purpose=None, target='local'):
        self.serial += 1
        outputs = outputs or [{}]
        instance = next(item for item in config.load()['instances'] if item['id'] == target)
        rows, data = [], []
        for index, value in enumerate(outputs):
            spec = dict(value)
            name, subfolder, kind, type_, raw = (
                spec.get('filename', f'{job_id}-{index}.png'), spec.get('subfolder', ''),
                spec.get('kind', 'image'), spec.get('type', 'output'),
                spec.get('data', png(self.serial * 10 + index)))
            path = Path(instance['output_dir']) / subfolder / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw)
            rows.append({'node': str(index + 1), 'kind': kind, 'filename': name, 'subfolder': subfolder, 'type': type_})
            data.append(raw)
            if kind == 'image':
                self.downloads[(instance['comfy_url'], name, subfolder, type_)] = raw
        request = {'target': target, 'purpose': purpose, 'items': [{'workflow': 'moss', 'params': {}}]}
        operation, prompt_id = 'op-' + job_id, 'p-' + job_id
        initial = 'submitted' if status == 'completed' and record else status
        stored = None if status == 'completed' and record else json.dumps(rows, ensure_ascii=False)
        graph = {'1': {'class_type': 'Draw', 'inputs': {'seed': self.serial}}}
        graph_hash = hashlib.sha256(json.dumps(graph, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        with closing(sqlite3.connect(self.ledger_path)) as db:
            db.execute('INSERT INTO batches VALUES(?,?,?,?,?,0,0,?,?)', (
                operation, 'b-' + job_id, target, instance['comfy_url'], time.time(),
                hashlib.sha256(operation.encode()).hexdigest(), json.dumps(request)))
            db.execute('INSERT INTO jobs(job_id,operation_id,position,workflow,status,prompt_id,graph_hash,outputs) '
                       "VALUES(?,?,0,'moss',?,?,?,?)", (job_id, operation, initial, prompt_id, graph_hash, stored))
            db.commit()
        if status == 'completed' and record:
            history = ledger.history([0, prompt_id, graph])
            images = [{'filename': row['filename'], 'subfolder': row['subfolder'], 'type': 'output'}
                      for row in rows if row['kind'] == 'image' and row['type'] == 'output']
            history['outputs'] = {'1': {'images': images}}
            with patch.object(ComfyClient, 'queue', return_value={'queue_running': [], 'queue_pending': []}), \
                 patch.object(ComfyClient, 'history_all', return_value={prompt_id: history}):
                self.call(batch_ledger.reconcile, operation)
        return {'job_id': job_id, 'operation_id': operation, 'outputs': rows, 'data': data, 'target': target}

    def locations(self, default, **overrides):
        return {'default': str(default), **{key: str(overrides.get(key) or '') for key in LIBRARIES}}

    def apply(self, locations, current, migrate=False):
        plan = self.api({'action': 'plan', 'revision': current['revision'], 'locations': locations, 'migrate': migrate})
        result = self.api({'action': 'apply', 'revision': current['revision'], 'locations': locations,
                           'migrate': migrate, 'plan': plan['plan'], 'confirm': True})
        return result, plan

    def configure(self, default, **overrides):
        return self.apply(self.locations(default, **overrides), self.summary())[0]

    def routes_file(self):
        if self.routes is None:
            context, entry = plugins._prepare(ROOT / 'plugins' / 'studio')
            plugins._setup_local(context, entry)
            self.addCleanup(plugins._drop_package, context._package)
            self.routes = dict(((method, path), handler) for method, path, handler in context._routes)
        return self.routes

    def post(self, body, **context):
        handler = self.routes_file().get(('POST', API))
        self.assertIsNotNone(handler, '缺少 POST 路由')
        result = self.call(plugins.call_route, handler, {}, body, **context)
        return json.loads(bytes(result[2])) if isinstance(result, tuple) else result

    def file(self, work_id, query=None, **context):
        handler = self.routes_file().get(('GET', FILE))
        self.assertIsNotNone(handler, '缺少 GET 路由')
        args = {'work_id': [work_id]} if query is None else query
        result = self.call(plugins.call_route, handler, args, **context)
        self.assertEqual(result[0], 200)
        return bytes(result[2])

    def test_summary_settings_permissions_and_instance_isolation(self):
        initial = self.summary()
        self.assertEqual((initial['instance'], initial['entries'], initial['bytes'], initial['pending']),
                         ('local', 0, 0, []))
        self.assertEqual(set(initial['locations']), {'default', *LIBRARIES})
        self.assertTrue(Path(initial['locations']['default']).is_dir())
        for role, remote in (('viewer', LOCAL), ('admin', REMOTE)):
            self.assertCode('forbidden', self.api, {'action': 'summary'}, role=role, remote=remote)
        self.reload('other')
        self.assertEqual(self.summary()['instance'], 'other')
        self.assertNotEqual(self.summary()['locations']['default'], initial['locations']['default'])
        self.reload('local')
        self.assertEqual(self.summary()['locations'], initial['locations'])
        default, character, wardrobe = self.root / 'default', self.root / 'character', self.root / 'wardrobe'
        for path in (default, character, wardrobe):
            path.mkdir()
        target = self.locations(default, character=character, wardrobe=wardrobe)
        bad_file = self.root / 'file'
        bad_file.write_text('x')
        invalid = [{key: value for key, value in target.items() if key != 'material'},
                   dict(target, default=''), dict(target, default='relative'), dict(target, default=str(bad_file)),
                   dict(target, default=str(self.root / 'missing')),
                   dict(target, default=str(config.state_root())),
                   dict(target, extra=str(default))]
        for locations in invalid:
            with self.assertRaises(CliError):
                self.api({'action': 'plan', 'revision': initial['revision'], 'locations': locations, 'migrate': False})
        plan = self.api({'action': 'plan', 'revision': initial['revision'], 'locations': target, 'migrate': False})
        body = {'action': 'apply', 'revision': initial['revision'], 'locations': target,
                'migrate': False, 'plan': plan['plan'], 'confirm': True}
        for wrong in (dict(body, confirm=False), dict(body, plan='bad'), dict(body, revision='stale')):
            with self.assertRaises(CliError):
                self.api(wrong)
        applied = self.api(body)
        self.assertEqual((Path(applied['locations']['character']), applied['locations']['style']), (character, ''))
        self.reload()
        self.assertEqual(self.summary()['locations'], applied['locations'])
        cleared = self.apply(self.locations(default), self.summary())[0]
        self.assertEqual([cleared['locations'][key] for key in LIBRARIES], [''] * 4)

    def test_archive_priority_outputs_guards_and_worker_drain(self):
        default, character, wardrobe = self.root / 'd', self.root / 'c', self.root / 'w'
        default.mkdir()
        character.mkdir()
        wardrobe.mkdir()
        self.configure(default, character=character, wardrobe=wardrobe)
        first_job = self.job('a')
        self.job('b')
        self.job('c')
        first = self.archive('a', 0)
        self.assertEqual((first['work_id'], first['library']), ('a:0', 'default'))
        self.assertEqual(first['sha256'], hashlib.sha256(first_job['data'][0]).hexdigest())
        again = self.archive('a', 0, ('character', 'style'))
        self.assertEqual((again['work_id'], again['library'], again['sha256']),
                         (first['work_id'], first['library'], first['sha256']))
        self.assertEqual(self.archive('b', 0, ('style', 'material'))['library'], 'style')
        picked = self.archive('c', 0, ('wardrobe', 'character'))
        self.assertEqual((picked['library'], self.archive('c', 0, ('character',))['work_id']), ('wardrobe', 'c:0'))
        self.job('bad-lib')
        self.assertCode('bad_param', self.archive, 'bad-lib', 0, ('unknown',))
        self.assertEqual(self.summary()['entries'], 3)
        multi = self.job('multi', [{'filename': 'first.png'}, {'filename': 'second.png', 'subfolder': 'nested'},
                                   {'filename': 't.png', 'type': 'temp'}])
        self.assertEqual((self.archive('multi', 0)['work_id'], self.archive('multi', 1)['work_id']), ('multi:0', 'multi:1'))
        for index in (-1, 2, 3, True, '0', None):
            self.assertCode('bad_param', self.archive, 'multi', index)
        self.job('failed-job', status='failed')
        self.job('preview', purpose='preview')
        self.job('video', [{'filename': 'v.mp4', 'kind': 'video'}], status='completed', record=False)
        for name in ('failed-job', 'preview', 'video', 'missing'):
            self.assertCode('not_found' if name == 'missing' else 'bad_param', self.archive, name, 0)
        self.job('bad-image', [{'filename': 'bad.png', 'data': b'not an image'}], status='completed', record=False)
        self.assertCode('bad_param', self.archive, 'bad-image', 0)
        for extra in ({'library': 'style'}, {'path': str(default)}):
            self.assertCode('bad_param', self.api, {'action': 'archive', 'job_id': 'multi', 'output_index': 0, **extra})
        self.assertEqual((self.file('multi:0'), self.file('multi:1')), (multi['data'][0], multi['data'][1]))
        self.job('legacy', [{'filename': 'legacy.png'}], status='completed', record=False)
        other = self.job('remote', [{'filename': 'remote.png'}], target='other')
        self.assertCode('target_changed', self.archive, 'remote', 0)
        self.assertEqual({(item['job_id'], item['output_index']) for item in self.summary()['pending']}, {('bad-lib', 0)})
        self.call(self.storage.drain, stopping=lambda: False)
        self.assertEqual((self.summary()['pending'], self.summary()['entries']), ([], 6))
        self.reload('other')
        self.assertEqual((self.summary()['pending'], self.summary()['entries']), ([], 1))
        self.assertEqual(self.file('remote:0'), other['data'][0])
        self.reload('local')
        background = self.job('worker-job', [{'filename': 'worker.png'}], target='other')
        other_config = config.load()
        other_config['active_instance'] = 'other'
        other_home = config.state_root(cfg=other_config) / 'originals'
        from agentbridge.services import batch_worker
        self.addCleanup(batch_worker.stop, 5)
        batch_worker.start()
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline and len(self.files(other_home)) < 2:
            time.sleep(0.1)
        batch_worker.stop(5)
        self.reload('other')
        self.assertEqual((self.summary()['pending'], self.summary()['entries']), ([], 2))
        self.assertEqual(self.file('worker-job:0'), background['data'][0])
        self.reload('local')
        self.assertEqual((self.summary()['pending'], self.summary()['entries']), ([], 6))
        self.assertEqual(self.archive('legacy', 0)['work_id'], 'legacy:0')
        crash = self.job('crash', [{'filename': 'crash.png'}])
        real = self.original_files.publish

        def interrupted(*args, **kwargs):
            real(*args, **kwargs)
            raise OSError('模拟发布后中断')

        with patch.object(self.original_files, 'publish', side_effect=interrupted):
            self.assertCode('storage_error', self.archive, 'crash', 0)
        self.downloads.clear()
        recovered = self.archive('crash', 0)
        self.assertEqual(self.file(recovered['work_id']), crash['data'][0])

    def test_unverified_same_upstream_path_is_rejected_without_archive(self):
        root = self.root / 'ambiguous'
        root.mkdir()
        self.configure(root)
        first_bytes = png(6101)
        second_bytes = png(6202)
        for prefix, record, folder in (
            ('legacy', False, 'legacy'),
            ('pending', True, 'pending'),
        ):
            first_job = prefix + '-first'
            second_job = prefix + '-second'
            self.job(
                first_job,
                [{'filename': 'same.png', 'subfolder': folder, 'data': first_bytes}],
                status='completed',
                record=record,
            )
            self.job(
                second_job,
                [{'filename': 'same.png', 'subfolder': folder, 'data': second_bytes}],
                status='completed',
                record=record,
            )
            self.assertCode('version_conflict', self.archive, first_job, 0)
            self.assertCode('version_conflict', self.archive, second_job, 0)
            self.assertEqual(self.summary()['entries'], 0)
            self.assertEqual(self.files(root), [])
        pending = {
            (item['job_id'], item['output_index'])
            for item in self.summary()['pending']
        }
        self.assertEqual(pending, {('pending-first', 0), ('pending-second', 0)})

    def test_archive_before_same_path_overwrite_keeps_distinct_originals(self):
        root = self.root / 'archived-first'
        root.mkdir()
        self.configure(root)
        first_bytes = png(7101)
        second_bytes = png(7202)
        self.job(
            'first',
            [{'filename': 'same.png', 'subfolder': 'shared', 'data': first_bytes}],
        )
        first = self.archive('first', 0)
        self.job(
            'second',
            [{'filename': 'same.png', 'subfolder': 'shared', 'data': second_bytes}],
        )
        second = self.archive('second', 0)
        self.assertEqual(
            (first['sha256'], second['sha256']),
            (hashlib.sha256(first_bytes).hexdigest(), hashlib.sha256(second_bytes).hexdigest()),
        )
        self.assertEqual(
            (self.file('first:0'), self.file('second:0')),
            (first_bytes, second_bytes),
        )

    def test_same_filename_in_other_folder_or_url_is_not_ambiguous(self):
        root = self.root / 'separate'
        root.mkdir()
        self.configure(root)
        left_bytes = png(7303)
        right_bytes = png(7404)
        local_bytes = png(7505)
        remote_bytes = png(7606)
        self.job(
            'left',
            [{'filename': 'same.png', 'subfolder': 'left', 'data': left_bytes}],
        )
        self.job(
            'right',
            [{'filename': 'same.png', 'subfolder': 'right', 'data': right_bytes}],
        )
        left = self.archive('left', 0)
        right = self.archive('right', 0)
        self.assertEqual(
            (self.file(left['work_id']), self.file(right['work_id'])),
            (left_bytes, right_bytes),
        )
        self.job(
            'url-local',
            [{'filename': 'same.png', 'subfolder': 'shared', 'data': local_bytes}],
        )
        self.job(
            'url-other',
            [{'filename': 'same.png', 'subfolder': 'shared', 'data': remote_bytes}],
            target='other',
        )
        self.call(self.storage.drain, stopping=lambda: False)
        self.assertEqual(self.summary()['entries'], 3)
        self.assertEqual(self.file('url-local:0'), local_bytes)
        self.reload('other')
        self.assertEqual(self.summary()['entries'], 1)
        self.assertEqual(self.file('url-other:0'), remote_bytes)
        self.reload('local')

    def test_download_race_with_new_unverified_completion_is_rejected(self):
        root = self.root / 'race'
        root.mkdir()
        self.configure(root)
        first_bytes = png(7707)
        second_bytes = png(7808)
        self.job(
            'first',
            [{'filename': 'same.png', 'subfolder': 'shared', 'data': first_bytes}],
        )
        started = threading.Event()
        release = threading.Event()

        def during_download(base_url, filename, subfolder, type_):
            if base_url.endswith(':18188') and filename == 'same.png':
                started.set()
                self.assertTrue(release.wait(15))

        self.view_hook = during_download
        with ThreadPoolExecutor(max_workers=1) as pool:
            archive = pool.submit(self.archive, 'first', 0)
            self.assertTrue(started.wait(10))
            self.job(
                'second',
                [{'filename': 'same.png', 'subfolder': 'shared', 'data': second_bytes}],
            )
            release.set()
            with self.assertRaises(CliError) as found:
                archive.result(20)
        self.assertEqual(found.exception.code, 'version_conflict')
        self.view_hook = None
        self.assertCode('version_conflict', self.archive, 'second', 0)
        self.assertEqual(self.summary()['entries'], 0)
        self.assertEqual(self.files(root), [])

    def test_migration_validation_failure_retry_reopen_and_cancel(self):
        source, target = self.root / 'ms', self.root / 'mt'
        source.mkdir()
        target.mkdir()
        self.configure(source)
        one = self.job('m1', [{'filename': 'm1.png'}])
        two = self.job('m2', [{'filename': 'm2.png'}])
        self.archive('m1', 0)
        self.archive('m2', 0)
        stored_one = next(path for path in self.files(source) if path.read_bytes() == one['data'][0])
        relative_one = stored_one.relative_to(source)
        current = self.summary()
        locations = self.locations(target)
        plan = self.api({'action': 'plan', 'revision': current['revision'], 'locations': locations, 'migrate': True})
        self.assertEqual((plan['entries'], plan['bytes']), (2, len(one['data'][0]) + len(two['data'][0])))
        corrupt = bytearray(one['data'][0])
        corrupt[len(corrupt) // 2] ^= 0x55
        stored_one.write_bytes(corrupt)
        body = {'action': 'apply', 'revision': current['revision'], 'locations': locations,
                'migrate': True, 'plan': plan['plan'], 'confirm': True}
        with self.assertRaises(CliError):
            self.api(body)
        failed = self.summary()
        self.assertEqual(failed['locations']['default'], str(source))
        self.assertIsInstance(failed['migration'], dict)
        self.assertEqual(self.file('m2:0'), two['data'][0])
        stored_one.write_bytes(one['data'][0])
        self.reload()
        reopened = self.summary()
        self.assertEqual((reopened['locations']['default'], isinstance(reopened['migration'], dict)), (str(source), True))
        later = self.job('later', [{'filename': 'later.png'}])
        self.archive('later', 0)
        self.assertCode('bad_param', self.api, {'action': 'retry', 'revision': reopened['revision'], 'confirm': False})
        retried = self.api({'action': 'retry', 'revision': reopened['revision'], 'confirm': True})
        self.assertEqual((retried['locations']['default'], retried['migration']), (str(target), None))
        self.assertEqual((self.file('m1:0'), self.file('m2:0')), (one['data'][0], two['data'][0]))
        self.assertEqual(self.file('later:0'), later['data'][0])
        moved, later_plan = self.apply(self.locations(target), retried, migrate=True)
        self.assertEqual((later_plan['entries'], moved['migration']), (1, None))
        self.assertEqual(self.file('later:0'), later['data'][0])
        third = self.root / 'mc'
        third.mkdir()
        conflict = third / relative_one
        conflict.parent.mkdir(parents=True)
        conflict.write_bytes(b'not-original')
        current = self.summary()
        self.assertCode('version_conflict', self.apply, self.locations(third), current, migrate=True)
        pending = self.summary()
        self.assertIsInstance(pending['migration'], dict)
        self.assertEqual(self.file('m1:0'), one['data'][0])
        cancelled = self.api({'action': 'cancel', 'revision': pending['revision'], 'confirm': True})
        self.assertEqual(cancelled['locations']['default'], str(target))
        self.assertCode('bad_param', self.api, {'action': 'retry', 'revision': cancelled['revision'], 'confirm': True})

    def test_volume_migration_and_concurrent_apply_preserve_source(self):
        parent = self.alternate or self.root
        external = tempfile.TemporaryDirectory(prefix='volume-', dir=parent)
        self.addCleanup(external.cleanup)
        target = Path(external.name) / '原图'
        target.mkdir()
        source = self.root / 'source'
        source.mkdir()
        if self.alternate is not None:
            self.assertNotEqual(os.stat(source).st_dev, os.stat(target).st_dev)
        self.configure(source)
        sample = self.job('move', [{'filename': 'move.png'}])
        self.archive('move', 0)
        old = self.files(source)
        migrated, _ = self.apply(self.locations(target), self.summary(), migrate=True)
        self.assertEqual((migrated['locations']['default'], migrated['migration']), (str(target), None))
        self.assertIn(sample['data'][0], [path.read_bytes() for path in self.files(target)])
        second_target = self.root / 'concurrent-target'
        second_target.mkdir()
        current = self.summary()
        locations = self.locations(second_target)
        plan = self.api({'action': 'plan', 'revision': current['revision'], 'locations': locations, 'migrate': True})
        body = {'action': 'apply', 'revision': current['revision'], 'locations': locations,
                'migrate': True, 'plan': plan['plan'], 'confirm': True}
        entered, release = threading.Event(), threading.Event()
        real = self.original_files.publish

        def publish(*args, **kwargs):
            entered.set()
            self.assertTrue(release.wait(15))
            return real(*args, **kwargs)

        with patch.object(self.original_files, 'publish', side_effect=publish):
            with ThreadPoolExecutor(2) as pool:
                first = pool.submit(self.api, body)
                self.assertTrue(entered.wait(10))
                self.assertEqual(self.file('move:0'), sample['data'][0])
                second = pool.submit(self.api, body)
                time.sleep(0.2)
                release.set()
                first_result = first.result(20)
                with self.assertRaises(CliError) as rejected:
                    second.result(20)
                self.assertIn(rejected.exception.code, ('busy', 'version_conflict'))
        self.assertTrue(first_result)
        final = self.summary()
        self.assertEqual((final['locations']['default'], final['migration'], final['entries']), (str(second_target), None, 1))
        self.assertEqual((self.file('move:0'), len(self.files(second_target))), (sample['data'][0], 1))
        self.assertTrue(all(path.is_file() for path in old))

    def test_routes_security_and_cache_protection(self):
        root = self.root / 'secure'
        root.mkdir()
        self.configure(root)
        sample = self.job('secure', [{'filename': 'secure.png'}])
        self.reload('other')
        self.assertEqual(self.summary()['entries'], 0)
        self.assertCode('target_changed', self.archive, 'secure', 0)
        self.reload('local')
        self.post({'action': 'archive', 'job_id': 'secure', 'output_index': 0})
        self.assertEqual(self.file('secure:0'), sample['data'][0])
        for query in ({}, {'work_id': ['secure:0', 'secure:0']}, {'work_id': ['../secure:0']},
                      {'work_id': ['missing:0']},
                      {'work_id': ['secure:0'], 'path': ['outside.png']}):
            with self.subTest(query=query), self.assertRaises(CliError):
                self.file('', query=query)
        with self.assertRaises(CliError):
            self.file('secure:0', role='viewer')
        with self.assertRaises(CliError):
            self.post({'action': 'summary'}, role='admin', remote=REMOTE)
        manual_sample = self.job('manual', [{'filename': 'manual.png'}], purpose='manual')
        self.post({'action': 'archive', 'job_id': 'manual', 'output_index': 0})
        formal, manual = self.root / 'formal.png', self.root / 'manual.png'
        formal_bytes, manual_bytes = png(901), png(902)
        formal.write_bytes(formal_bytes)
        manual.write_bytes(manual_bytes)
        cache = preview_cache.PreviewCache(self.root / 'cache.sqlite3', lambda *_args: True, category='gallery')
        cache.fetch(('g', 'formal', 'v1', 320), lambda: b'webp-cache')
        self.assertGreater(cache.clear()['removed_bytes'], 0)
        self.assertEqual((formal.read_bytes(), manual.read_bytes()), (formal_bytes, manual_bytes))
        self.assertEqual((self.file('secure:0'), self.file('manual:0')), (sample['data'][0], manual_sample['data'][0]))


if __name__ == '__main__':
    unittest.main()
