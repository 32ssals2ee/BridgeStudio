"""Local analysis routes, synthetic models and disposable instance storage only."""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, ExitStack
import io
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT / 'tests')]
from agentbridge import config, plugins, sqlite_util
from agentbridge.output import CliError
from agentbridge.services import ai_cache
from test_annotations import loopback, SECRET


def image(color='red', size=(32, 32)):
    output = io.BytesIO()
    Image.new('RGBA', size, color).save(output, 'PNG')
    return 'data:image/png;base64,' + base64.b64encode(output.getvalue()).decode()


class Analysis(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        base = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.stack.enter_context(patch.multiple(config, _data_root=base, _active_path=base/'config.json', _cache=None))
        if ai_cache.storage is None:
            storage = SimpleNamespace(ai_cache_path=lambda: config.state_root()/'ai-cache.sqlite3',
                                      budgets=lambda: dict(ai_bytes=256 * 1024**2))
            self.stack.enter_context(patch.object(ai_cache, 'storage', storage))
        self.path = ai_cache.storage.ai_cache_path()
        self.routes = {}
        self.contexts = []
        for name in ('annotations', 'creative_studio'):
            ctx, entry = plugins._prepare(ROOT/'plugins'/name)
            plugins._setup_local(ctx, entry)
            self.stack.callback(plugins._drop_package, ctx._package)
            self.routes.update({path: fn for method, path, fn in ctx._routes if method == 'POST'})
            self.contexts.append(ctx)
        self.stack.enter_context(patch.object(plugins, 'discover', return_value=self.contexts))
        self.stack.enter_context(plugins.request_context('admin', '127.0.0.1'))
        self.translator = sys.modules[self.contexts[0]._package + '.translate']
        self.vision = sys.modules[ctx._package + '.vision']
        self.assistant = sys.modules[ctx._package + '.assistant']
        self.item = dict(type='asset', id='["library","1"]')
        self.settings = dict(base_url='http://127.0.0.1/v1', model='fixture', target='zh')

    def notes(self, action, **body):
        return plugins.call_route(self.routes['/api/annotations/' + action], {}, body)

    def studio(self, action, **body):
        return plugins.call_route(self.routes['/api/creative_studio/' + action], {}, body)

    def test_manual_creation_without_ai_configuration_or_inference_runtime(self):
        with patch.dict(sys.modules, numpy=None, onnxruntime=None), patch.object(ai_cache, 'fetch') as fetch:
            self.assertEqual(self.studio('settings')['models'], [])
            self.assertEqual(self.studio('models')['items'], [])
            self.assertEqual(self.studio('inspect', image=image())['metadata'], {})
            with self.assertRaises(CliError):
                self.studio('inspect', image=image(), model='missing')
            with self.assertRaises(CliError):
                self.notes('translate', **self.item, text='sample')
            self.notes('update', **self.item, note='manual', tags=['approved'])
            state = self.studio('state')
            state['doc']['series'][0]['pages'][0]['sections'][0]['text'] = 'manual draft'
            self.studio('save', rev=state['rev'], doc=state['doc'])
            self.assertEqual(self.studio('state')['doc'], state['doc'])
            self.assertEqual(self.notes('query', keys=[self.item])['items'][0]['tags'], ['approved'])
            self.assertIsNone(self.vision._session)
            fetch.assert_not_called()
            self.assertFalse(self.path.exists())

    def test_translation_scope_permissions_versions_and_retained_notes(self):
        with loopback() as (url, calls):
            config1 = self.notes('settings', **dict(self.settings, base_url=url, key=SECRET))
            request = dict(self.item, text='synthetic selection', revision=config1['revision'])
            self.notes('translate', **request)
            self.notes('update', **self.item, note='manual', tags=['approved'])
            copy = self.notes('translate', **dict(request, id='["library","2"]'))
            self.assertEqual(copy['translation'], '合成译文')
            self.assertEqual(len(calls), 1)
            with plugins.request_context('viewer', '127.0.0.1'), self.assertRaises(CliError):
                self.notes('translate', **request)
            with plugins.request_context(None, None):
                plugins.call_capability('annotations.translate', request)
            self.notes('translate', **dict(request, id='["other","1"]'))
            self.notes('translate', **dict(request, text='edited'))
            self.notes('translate', **request, version='v2')
            with patch.object(self.translator, 'TRANSLATE_PROMPT', 'new template'):
                self.notes('translate', **request)
            self.assertEqual(len(calls), 6)
            self.notes('settings', **dict(self.settings, base_url=url, target='en'))
            with self.assertRaises(CliError):
                self.notes('translate', **request)
            request.pop('revision')
            self.notes('translate', **request)
            self.notes('settings', **dict(self.settings, base_url=url, target='en', model='v2'))
            self.notes('translate', **request)
            self.assertEqual(len(calls), 8)
        raw = self.path.read_bytes()
        for private in (SECRET, request['text'], url, 'manual', 'approved'):
            self.assertNotIn(private.encode(), raw)
        plan = ai_cache.cleanup_plan()
        self.assertEqual(ai_cache.clear_checked(plan['revision'])['removed_bytes'], plan['bytes'])
        self.assertEqual(ai_cache.usage()['entries'], 0)
        row, = self.notes('query', keys=[self.item])['items']
        self.assertEqual((row['note'], row['tags'], row['translation']), ('manual', ['approved'], '合成译文'))

    def test_concurrent_translation_and_late_settings_change(self):
        self.notes('settings', **self.settings)
        request = dict(self.item, text='sample')

        def translate(_):
            with plugins.request_context('admin', '127.0.0.1'):
                return self.notes('translate', **request)['translation']

        with patch.object(self.translator, 'complete', return_value='one') as service:
            with ThreadPoolExecutor(6) as pool:
                self.assertEqual(list(pool.map(translate, range(10))), ['one'] * 10)
            service.assert_called_once()
            service.return_value = 'two'
            self.notes('translate', **request, refresh=True)
            self.assertEqual(translate(None), 'two')
            service.side_effect = CliError('timeout', 'timeout')
            with self.assertRaises(CliError):
                self.notes('translate', **request, refresh=True)
            self.assertEqual(translate(None), 'two')
            def change_settings(*args):
                self.notes('settings', **self.settings)
                return 'late'

            service.side_effect = change_settings
            with self.assertRaises(CliError):
                self.notes('translate', **request, refresh=True)
        self.assertEqual(self.notes('query', keys=[self.item])['items'][0]['translation'], 'two')

    def test_wd14_content_model_device_and_profile(self):
        directory = config.state_dir('creative_studio/models/demo')
        model = directory/'model.onnx'
        model.write_bytes(b'v1')
        tags = directory/'selected_tags.csv'
        tags.write_text('name,category\nfirst,0\nactor,4\n')
        runner = Mock()
        runner.get_inputs.return_value = [SimpleNamespace(name='x', type='tensor(float)', shape=[1, 32, 32, 3])]
        runner.get_providers.return_value = [self.vision._CPU]
        runner.run.return_value = [[[.8, .4]]]
        ort = SimpleNamespace(InferenceSession=Mock(return_value=runner), __version__='1',
                              get_available_providers=runner.get_providers)
        np = SimpleNamespace(asarray=MagicMock(), ascontiguousarray=Mock(), float32=float, __version__='1')
        self.stack.enter_context(patch.dict(sys.modules, numpy=np, onnxruntime=ort))
        self.stack.enter_context(patch.object(self.vision.threading, 'Timer'))
        body = dict(image=image(), model='demo', device='cpu')
        first = self.studio('inspect', **body)
        first['items'].clear()
        self.assertEqual(self.studio('inspect', **body)['items'][0]['name'], 'first')
        self.assertEqual(runner.run.call_count, 1)
        for change in [dict(image=image('blue')), dict(image=image(size=(36, 40))), dict(device='auto'),
                       dict(resource=dict(scope='s', resource_id='r', version='v1')), dict(refresh=True)]:
            self.studio('inspect', **dict(body, **change))
        (directory/'profile.json').write_text('{"channels":"RGB"}')
        self.studio('inspect', **body)
        tags.write_text('name,category\nsecond,0\nactor,4\n')
        self.assertEqual(self.studio('inspect', **body)['items'][0]['name'], 'second')
        replacement = directory/'new.onnx'
        replacement.write_bytes(b'v2')
        stamp = model.stat().st_mtime_ns
        os.utime(replacement, ns=(stamp, stamp))
        replacement.replace(model)
        self.studio('inspect', **body)
        self.assertEqual(ort.InferenceSession.call_count, 2)
        self.assertEqual(runner.run.call_count, 9)
        runner.run.return_value = [[[float('nan'), .1]]]
        with self.assertRaises(CliError):
            self.studio('inspect', **body, refresh=True)
        self.assertEqual(self.studio('inspect', **body)['items'][0]['score'], .8)
        model.unlink()
        with self.assertRaises(CliError):
            self.studio('inspect', **body)

    def wait_task(self, task):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            result = self.studio('poll', **task)
            if result['status'] != 'running':
                return result
            time.sleep(.01)
        self.fail('analysis task did not finish')

    def visual_request(self):
        config1 = self.studio('configure', url='http://localhost:9000/v1', model='synthetic')
        return dict(models=[config1['models'][0]['id']], confirm=True, image=image(), prompt='反推画面\n{}',
                    instruction='描述图中主体、风格、镜头和光影，输出可直接用于绘图的提示词。\n写作预设 通用')

    def test_visual_analysis_and_only_explicit_translation(self):
        request = self.visual_request()
        with patch.object(self.assistant, 'stream', return_value=[('thinking', 'hidden'), 'result']) as upstream:
            def run(**fields):
                result = self.wait_task(self.studio('start', **dict(request, **fields)))
                self.assertEqual((result['status'], result['text']), ('done', 'result'))

            run()
            run()
            upstream.assert_called_once()
            with self.assertRaises(CliError):
                run(confirm=False)
            run(refresh=True)
            run(image=image('blue'))
            run(history=[dict(role='user', content='context')])
            run(instruction=request['instruction'] + '2')
            run(version='v2')
            self.studio('configure', tune=request['models'][0], effort='low')
            run()
            for _ in range(2):
                run(instruction='chat')
                run(image=None, prompt='中英文互译，保留原意\ntext', instruction='仅返回译文。\n写作预设 通用')
            self.assertEqual(upstream.call_count, 10)
        self.assertNotIn(b'hidden', self.path.read_bytes())
        self.assertNotIn(request['image'].encode(), self.path.read_bytes())

    def test_interrupted_and_cancelled_stream(self):
        request = self.visual_request()
        entered = threading.Event()

        def interrupted(*_):
            yield 'partial'
            raise OSError('offline')

        def paused(model, messages, stop):
            entered.set()
            stop.wait(3)
            yield 'cancelled'

        with patch.object(self.assistant, 'stream', interrupted):
            self.assertEqual(self.wait_task(self.studio('start', **request))['status'], 'error')
        with patch.object(self.assistant, 'stream', paused):
            task = self.studio('start', **request)
            self.assertTrue(entered.wait(2))
            self.studio('poll', **task, stop=True)
            self.assertEqual(self.wait_task(task)['status'], 'stopped')
        self.assertEqual(ai_cache.usage()['entries'], 0)
        with patch.object(self.assistant, 'stream', return_value=['recovered']):
            self.assertEqual(self.wait_task(self.studio('start', **request))['text'], 'recovered')

    def fetch(self, key, compute, **kwargs):
        return ai_cache.fetch(config.state_dir('creative_studio'), 'sample', key, compute, **kwargs)

    def test_budget_lru_reopen_and_instance_switch(self):
        self.fetch('a', lambda: '1')
        limit = ai_cache.usage()['bytes'] * 2
        with patch.object(ai_cache.storage, 'budgets', return_value=dict(ai_bytes=limit)):
            self.fetch('b', lambda: '2')
            sqlite_util.forget_schema(self.path)
            self.assertEqual(self.fetch('a', self.fail), '1')
            self.fetch('c', lambda: '3')
            self.assertEqual(self.fetch('a', self.fail), '1')
            self.assertEqual(self.fetch('b', lambda: '4'), '4')
            self.fetch('huge', lambda: 'x' * 2048)
            self.assertEqual(ai_cache.usage()['bytes'], limit)
        with patch.object(config, 'load', return_value=dict(active_instance='other')):
            self.assertEqual(self.fetch('b', lambda: 'other'), 'other')
        self.assertEqual(self.fetch('b', self.fail), '4')
        with patch.object(ai_cache.storage, 'budgets', return_value=dict(ai_bytes=0)):
            self.assertEqual(self.fetch('b', lambda: 'new'), 'new')
            self.assertEqual(ai_cache.usage()['entries'], 0)

    def test_checked_cleanup_and_inflight_write(self):
        self.fetch('a', lambda: 'first')
        old = ai_cache.cleanup_plan()
        self.fetch('a', self.fail)
        with self.assertRaises(CliError) as stale:
            ai_cache.clear_checked(old['revision'])
        self.assertEqual(stale.exception.code, 'version_conflict')

        def during():
            revision = ai_cache.cleanup_plan()['revision']
            ai_cache.clear_checked(revision)
            with self.assertRaises(CliError):
                ai_cache.clear_checked(revision)
            return 'late'

        self.assertEqual(self.fetch('b', during), 'late')
        self.assertEqual(ai_cache.usage()['entries'], 0)

    def test_waiter_can_stop_and_clear_failure_is_atomic(self):
        entered = threading.Event()
        release = threading.Event()
        stop = threading.Event()

        def generate():
            entered.set()
            self.assertTrue(release.wait(4))
            return 'ready'

        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(self.fetch, 'key', generate)
            try:
                self.assertTrue(entered.wait(2))
                waiter = pool.submit(self.fetch, 'key', self.fail, cancelled=stop.is_set)
                stop.set()
                self.assertIsNone(waiter.result(timeout=2))
            finally:
                release.set()
            self.assertEqual(first.result(), 'ready')
        self.fetch('other', lambda: 'second')
        plan = ai_cache.cleanup_plan()
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('''CREATE TRIGGER fail BEFORE DELETE ON results WHEN OLD.rowid=2
                          BEGIN SELECT RAISE(ABORT,'interrupted'); END''')
            with self.assertRaises(sqlite3.IntegrityError):
                ai_cache.clear_checked(plan['revision'])
            self.assertEqual(ai_cache.cleanup_plan(), plan)
            db.execute('DROP TRIGGER fail')
        self.assertEqual(ai_cache.clear_checked(plan['revision'])['removed_bytes'], plan['bytes'])

    def test_foreign_database_refused_and_budget_failure_does_not_retry_model(self):
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('CREATE TABLE notes(text)')
        with self.assertRaises(CliError):
            ai_cache.cleanup_plan()
        with self.assertLogs(ai_cache.__name__, 'WARNING'):
            self.assertEqual(self.fetch('a', lambda: 'ok'), 'ok')
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT name FROM sqlite_master').fetchall(), [('notes',)])
        self.path.unlink()
        with patch.object(ai_cache.storage, 'budgets', side_effect=OSError('offline')):
            service = Mock(side_effect=OSError('upstream'))
            with self.assertLogs(ai_cache.__name__, 'WARNING'), self.assertRaisesRegex(OSError, 'upstream'):
                self.fetch('b', service)
            service.assert_called_once()

    def test_cache_write_rollback_corruption_and_fallback(self):
        self.fetch('a', lambda: 'original')
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("CREATE TRIGGER fail BEFORE INSERT ON results BEGIN SELECT RAISE(ABORT,'stop'); END")
            with self.assertLogs(ai_cache.__name__, 'WARNING'):
                self.assertEqual(self.fetch('a', lambda: 'new', refresh=True), 'new')
            self.assertEqual(self.fetch('a', self.fail), 'original')
            db.execute('DROP TRIGGER fail')
            db.execute("UPDATE results SET value=x'00'")
            db.commit()
        self.assertEqual(self.fetch('a', lambda: 'repaired'), 'repaired')
        self.path.write_bytes(b'not a database')
        with self.assertLogs(ai_cache.__name__, 'WARNING'):
            self.assertEqual(self.fetch('a', lambda: 'available'), 'available')
        self.assertEqual(self.path.read_bytes(), b'not a database')


if __name__ == '__main__':
    unittest.main()
