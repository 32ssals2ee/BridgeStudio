"""Run the studio route, host task and ComfyClient against a disposable loopback server."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
from pathlib import Path
import runpy
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'py'))
from agentbridge import config, plugin_logs, plugins, registry, tasks
from agentbridge.output import CliError
from agentbridge.services import queue_memory, studio_chain as chain


class ChainTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        image = io.BytesIO()
        Image.new('RGB', (8, 8), 'teal').save(image, 'PNG')
        self.png = image.getvalue()
        self.graphs = []
        self.uploaded = None
        self.missing = ''
        self.polled = threading.Event()
        self.history = dict(status=dict(status_str='success', completed=True),
                            outputs={'out': dict(images=[dict(filename='preview.png', type='temp'),
                                                         dict(filename='one.png', type='output')])})
        app = self

        class Comfy(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, data):
                self.send_response(200)
                self.send_header('Content-Type', 'image/png' if isinstance(data, bytes) else 'application/json')
                self.end_headers()
                self.wfile.write(data if isinstance(data, bytes) else json.dumps(data).encode())

            def do_GET(self):
                if self.path.startswith('/object_info/'):
                    kind = self.path.split('/')[-1]
                    names = ['style.png'] + (['inputs/renamed.png'] if app.uploaded else [])
                    fields = dict(required=dict(image=[names])) if kind == 'LoadImage' else {}
                    self.reply({kind: dict(input=fields)})
                elif self.path == '/history/one':
                    app.polled.set()
                    self.reply(dict(one=app.history))
                elif self.path.startswith('/view?filename=one.png'):
                    self.reply(app.png)
                else:
                    self.send_error(404)

            def do_POST(self):
                data = self.rfile.read(int(self.headers['Content-Length']))
                if self.path == '/prompt':
                    app.graphs.append(json.loads(data)['prompt'])
                    pid = 'one' if len(app.graphs) == 1 else 'two'
                    self.reply({} if app.missing == pid else dict(prompt_id=pid))
                elif self.path == '/upload/image':
                    app.uploaded = data
                    self.reply({} if app.missing == 'upload' else dict(type='input', subfolder='inputs', name='renamed.png'))
                else:
                    self.send_error(404)

        server = HTTPServer(('127.0.0.1', 0), Comfy)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, args=(.02,), daemon=True).start()
        self.addCleanup(server.shutdown)
        cfg = dict(comfy_url=f'http://127.0.0.1:{server.server_port}', active_instance='local', timeout_sec=10)
        text = dict(key='positive', type='text', node='text', input='text')
        fields = [dict(key=k, type='image', node=k, input='image') for k in ['style', 'base']]
        specs = {k: dict(id=k, prompt_slot='positive', fields=[text] + (fields if k == 'b' else [])) for k in 'ab'}
        self.first = dict(text=dict(class_type='CLIPTextEncode', inputs=dict(text='default')),
                          out=dict(class_type='SaveImage', inputs=dict(images=['text', 0])))
        self.second = deepcopy(self.first)
        for key in ['base', 'style']:
            self.second[key] = dict(class_type='LoadImage', inputs=dict(image=''))
            self.second['out']['inputs'][key] = [key, 0]
        self.plan = dict(first=dict(workflow='a', params={'positive':'first', '__studio_words':['sun']}),
                         second=dict(workflow='b', params=dict(positive='draft', style='style.png')),
                         slot='base', follow=True)
        for change in (patch.object(chain, '_records', {}), patch.object(plugin_logs, 'log'),
                       patch.object(config, 'load', return_value=cfg), patch.object(config, 'output_dir', return_value=Path(root.name)),
                       patch.object(plugins, 'run_hooks', return_value=None), patch.object(queue_memory, 'record_submission'),
                       patch.object(registry, 'get', side_effect=specs.__getitem__),
                       patch.object(registry, 'load_graph', side_effect=lambda s, p: deepcopy(self.first if s['id']=='a' else self.second))):
            change.start()
            self.addCleanup(change.stop)
        self.ctx = Mock()
        self.ctx.current_role.return_value = 'admin'
        self.ctx.run_task.side_effect = tasks.start
        runpy.run_path(str(ROOT / 'plugins/studio/plugin.py'))['setup'](self.ctx)
        self.route, = [call.args[2] for call in self.ctx.register_route.call_args_list if call.args[1] == '/api/studio/chain']

    def preview(self):
        result = self.route({}, dict(action='preview', plan=self.plan))
        self.ticket = result['ticket']
        return result

    def submit(self, confirm=True):
        return self.route({}, dict(action='submit', ticket=self.ticket, plan=self.plan, confirm=confirm))

    def wait(self, expected):
        task = tasks.wait(chain._records[self.ticket]['task'], 6)
        self.assertEqual(task['status'], expected, task)
        return self.route({}, dict(action='status', ticket=self.ticket))

    def test_one_shot_transfer_and_draft(self):
        self.assertEqual(self.preview()['second'], 'first, sun')
        self.assertFalse(self.graphs)
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(self.submit, [True, True]))
        self.assertEqual(self.wait('done')['second'], 'two')
        self.assertEqual(self.submit()['state'], 'done')
        self.assertEqual(len(self.graphs), 2)
        self.assertIn(self.png, self.uploaded)
        self.assertEqual(self.graphs[1]['base']['inputs']['image'], 'inputs/renamed.png')
        self.assertEqual(self.graphs[1]['style']['inputs']['image'], 'style.png')
        self.assertEqual(self.graphs[1]['text']['inputs']['text'], 'first, sun')
        self.plan['follow'] = False
        self.assertEqual(self.preview()['second'], 'draft')

    def test_instance_guards_preflight_and_slot(self):
        self.assertTrue(self.route.local_browser_only and self.route.no_store)
        self.ctx.is_loopback.return_value = False
        with self.assertRaises(CliError):
            self.preview()
        self.ctx.is_loopback.return_value = True
        self.preview()
        with self.assertRaises(CliError):
            self.submit(False)
        self.plan['slot'] = 'positive'
        with self.assertRaises(CliError):
            self.preview()
        self.plan['slot'] = 'base'
        self.plan['second']['params']['style'] = 'missing.png'
        with self.assertRaises(CliError):
            self.submit()
        self.preview()
        self.submit()
        self.wait('failed')
        self.assertFalse(self.graphs)

    def test_incomplete_receipts_are_never_replayed(self):
        for self.missing in ('one', 'upload', 'two'):
            self.graphs.clear()
            self.preview()
            self.submit()
            self.wait('failed')
            self.assertEqual(self.submit()['state'], 'failed')
            self.assertEqual(len(self.graphs), 2 if self.missing == 'two' else 1)

    def test_cancel_or_interruption_prevents_transfer(self):
        self.history['status']['messages'] = [['execution_interrupted', {}]]
        self.preview()
        self.submit()
        self.wait('failed')
        self.assertEqual(len(self.graphs), 1)
        self.graphs.clear()
        self.history.clear()
        self.polled.clear()
        self.preview()
        self.submit()
        self.assertTrue(self.polled.wait(3))
        self.route({}, dict(action='cancel', ticket=self.ticket))
        self.wait('cancelled')
        self.assertEqual(self.submit()['state'], 'cancelled')
        self.assertEqual(len(self.graphs), 1)
        self.assertIsNone(self.uploaded)


if __name__ == '__main__':
    unittest.main()
