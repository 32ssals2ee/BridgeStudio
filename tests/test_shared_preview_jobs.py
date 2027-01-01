"""Shared preview jobs against a loopback ComfyUI double.

Only synthetic actors, wardrobes, recipes, temporary directories and loopback upstream.
No real data, running services, desktop or external network.
"""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from copy import deepcopy
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, unquote, urlsplit

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT)]

from agentbridge import config, plugins, registry, sqlite_util
from agentbridge.output import CliError
from agentbridge.services import batch, batch_ledger, preview_files
from plugins.creative_studio import workspace as ws

DATA_URL = 'data:image/png;base64,iVBORw0KGgo='
ADMIN = ('admin', '127.0.0.1')

NODE_INFO = {
    'CheckpointLoaderSimple': {
        'input': {'required': {'ckpt_name': [['synthetic_base.safetensors']]}},
        'output': ['MODEL', 'CLIP', 'VAE'],
        'output_node': False,
    },
    'LoraLoader': {
        'input': {
            'required': {
                'model': ['MODEL'],
                'clip': ['CLIP'],
                'lora_name': [['ink_style.safetensors', 'paper_grain.safetensors']],
                'strength_model': ['FLOAT', {'default': 1.0, 'min': -10.0, 'max': 10.0}],
                'strength_clip': ['FLOAT', {'default': 1.0, 'min': -10.0, 'max': 10.0}],
            }
        },
        'output': ['MODEL', 'CLIP'],
        'output_node': False,
    },
    'Draw': {
        'input': {
            'required': {
                'seed': ['INT', {'default': 1, 'min': 0, 'max': 2**32}],
                'text': ['STRING'],
                'negative': ['STRING'],
            }
        },
        'output': ['IMAGE'],
        'output_node': False,
    },
    'SaveImage': {
        'input': {
            'required': {'images': ['IMAGE']},
            'optional': {'filename_prefix': ['STRING']},
        },
        'output': ['IMAGE'],
        'output_node': True,
    },
}

# Pure-text synthetic style snapshot (no groups): the workflow template below carries
# its own real CheckpointLoaderSimple/LoraLoader nodes, so no group mapping is implied.
STYLE_SNAPSHOT = {
    'model': 'synthetic_base.safetensors',
    'model_version': 'v1',
    'style_words': 'ink wash, soft brush',
    'artist': '',
    'negative': 'blurry, watermark',
    'workflow': 'pv',
    'params': {'seed': 7},
}

GROUP_SNAPSHOT = dict(STYLE_SNAPSHOT, groups=[{
    'stage': 'base', 'active': True,
    'loras': [
        {'name': 'ink_style.safetensors', 'version': '1.0', 'active': True,
         'model_weight': 0.8, 'clip_weight': 0.6},
        {'name': 'paper_grain.safetensors', 'version': '1.0', 'active': False,
         'model_weight': 0.4, 'clip_weight': 0.4},
    ],
}])


def make_png(color=(30, 120, 120), size=(96, 96)) -> bytes:
    buffer = io.BytesIO()
    Image.new('RGB', size, color).save(buffer, 'PNG')
    return buffer.getvalue()


class UpstreamHandler(BaseHTTPRequestHandler):
    """Loopback ComfyUI double for the real batch/ComfyClient chain."""

    def log_message(self, *args):
        pass

    def _reply(self, data, status=200, content_type='application/json'):
        raw = data if isinstance(data, bytes) else json.dumps(data).encode('utf8')
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        try:
            self.wfile.write(raw)
        except OSError:
            pass

    def do_GET(self):
        api = self.server
        parts = urlsplit(self.path)
        path, query = parts.path, parse_qs(parts.query)
        with api.lock:
            api.get_calls.append(path)
        hook = getattr(api, 'on_get', None)
        if hook is not None:
            hook(path)
        if path == '/system_stats':
            return self._reply({}, 200 if api.online else 503)
        if path == '/object_info':
            return self._reply(api.object_info)
        if path.startswith('/object_info/'):
            cls = unquote(path.split('/', 2)[2])
            entry = api.object_info.get(cls)
            return self._reply({cls: entry} if entry else {})
        if path == '/queue':
            with api.lock:
                snapshot = {'queue_running': [list(r) for r in api.running],
                            'queue_pending': [list(r) for r in api.pending]}
            return self._reply(snapshot)
        if path == '/history':
            with api.lock:
                records = dict(api.history)
            return self._reply(records)
        if path.startswith('/history/'):
            pid = unquote(path.split('/')[-1])
            with api.lock:
                record = api.history.get(pid)
            return self._reply({pid: record} if record else {})
        if path == '/view':
            name = query.get('filename', [''])[0]
            with api.lock:
                blob = api.files.get(name)
            if blob is None:
                return self._reply({'error': 'not found'}, 404)
            return self._reply(blob, 200, api.file_types.get(name, 'image/png'))
        if path == '/api/jobs':
            return self._reply({}, 404)
        return self._reply({}, 404)

    def do_POST(self):
        api = self.server
        path = urlsplit(self.path).path
        raw = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        if path == '/queue':
            body = json.loads(raw or b'{}')
            ids = set(body.get('delete') or [])
            with api.lock:
                api.pending[:] = [r for r in api.pending if r[1] not in ids]
                api.running[:] = [r for r in api.running if r[1] not in ids]
            return self._reply({})
        if path == '/upload/image':
            with api.lock:
                api.uploads.append(raw)
            return self._reply(api.upload_reply)
        if path == '/prompt':
            body = json.loads(raw)
            with api.lock:
                api.prompt_calls.append(body)
                index = len(api.prompt_calls)
                pid = 'p' + str(index)
                mode = api.prompt_modes.pop(0) if api.prompt_modes else 'ok'
                graph = body.get('prompt')
                extra = body.get('extra_data') if isinstance(body.get('extra_data'), dict) else {}
                row = [index, pid, graph, extra]
                api.rows[pid] = row
                if mode == 'reject':
                    return self._reply({'error': {'type': 'prompt_rejected', 'message': 'bad'},
                                        'node_errors': {}}, 400)
                api.pending.append(row)
            if mode == 'drop':
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                return
            if mode == '500':
                return self._reply({'error': 'server error'}, 500)
            return self._reply({'prompt_id': pid})
        return self._reply({}, 404)


class Upstream:
    def __init__(self, testcase):
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), UpstreamHandler)
        self.httpd.daemon_threads = True
        self.url = 'http://127.0.0.1:' + str(self.httpd.server_port)
        api = self.httpd
        api.lock = threading.RLock()
        api.online = True
        api.object_info = deepcopy(NODE_INFO)
        api.prompt_calls, api.prompt_modes = [], []
        api.rows, api.pending, api.running, api.history = {}, [], [], {}
        api.outputs, api.files, api.file_types = {}, {}, {}
        api.get_calls = []
        api.on_get = None
        api.uploads, api.upload_reply = [], {'name': 'x.png', 'subfolder': '', 'type': 'input'}
        self.api = api
        self.thread = threading.Thread(target=api.serve_forever, args=(0.01,), daemon=True)
        self.thread.start()
        testcase.addCleanup(self.thread.join)
        testcase.addCleanup(api.server_close)
        testcase.addCleanup(api.shutdown)

    @property
    def lock(self):
        return self.api.lock

    @property
    def get_calls(self):
        return self.api.get_calls

    @property
    def prompt_calls(self):
        return self.api.prompt_calls

    @property
    def files(self):
        return self.api.files

    @property
    def rows(self):
        return self.api.rows

    @property
    def pending(self):
        return self.api.pending

    @property
    def running(self):
        return self.api.running

    @property
    def history(self):
        return self.api.history

    def _output_name(self, row):
        """Emulate ComfyUI SaveImage: a prefix 'dir/base' writes dir/base_00001_.png."""
        graph = row[2]
        prefix = 'bridge_tmp'
        if isinstance(graph, dict):
            for node in graph.values():
                if isinstance(node, dict) and node.get('class_type') == 'SaveImage':
                    prefix = str((node.get('inputs') or {}).get('filename_prefix') or prefix)
                    break
        if '/' in prefix:
            subfolder, base = prefix.rsplit('/', 1)
            return '%s_00001_.png' % base, subfolder
        return '%s_00001_.png' % prefix, ''

    def complete(self, pid, status='success', filename=None, subfolder=None, color=(30, 120, 120),
                 blob=None, write_disk=True):
        api = self.api
        with api.lock:
            row = api.rows[pid]
            api.pending[:] = [r for r in api.pending if r[1] != pid]
            api.running[:] = [r for r in api.running if r[1] != pid]
            if filename is None:
                filename, subfolder = self._output_name(row)
            if subfolder is None:
                subfolder = ''
            if blob is None:
                blob = make_png(color)
            api.files[filename] = blob
            api.file_types[filename] = 'image/png'
            if write_disk:
                folder = Path(config.output_dir())
                target = folder / subfolder / filename if subfolder else folder / filename
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(blob)
            api.outputs[pid] = dict(filename=filename, subfolder=subfolder, blob=blob)
            if status == 'success':
                record = {
                    'prompt': row,
                    'prompt_id': pid,
                    'status': {'status_str': 'success', 'completed': True,
                               'messages': [['execution_start', {}], ['execution_success', {}]]},
                    'outputs': {'4': {'images': [{'filename': filename, 'subfolder': subfolder,
                                                  'type': 'output'}]}},
                }
            else:
                record = {
                    'prompt': row,
                    'prompt_id': pid,
                    'status': {'status_str': status, 'completed': True,
                               'messages': [['execution_error', {}]]},
                    'outputs': {},
                }
            api.history[pid] = record
            return blob

    def make_busy(self, pid='foreign-busy-1', running=True):
        row = [900, pid, {'1': {'class_type': 'Draw',
                                'inputs': {'seed': 0, 'text': 'x', 'negative': ''}}}, {}]
        with self.api.lock:
            (self.api.running if running else self.api.pending).append(row)
        return pid

    def complete_multi(self, pid, entries):
        """Finish a multi-output job: entries = [(save_node_id, png_blob), ...] in output order."""
        api = self.api
        with api.lock:
            row = api.rows[pid]
            api.pending[:] = [r for r in api.pending if r[1] != pid]
            api.running[:] = [r for r in api.running if r[1] != pid]
            job_id = str((row[3] or {}).get('bridge_job_id') or '')
            outputs, produced = {}, []
            folder = Path(config.output_dir()) / 'MimiPreview'
            folder.mkdir(parents=True, exist_ok=True)
            for number, (node_id, blob) in enumerate(entries, 1):
                name = '%s_%05d_.png' % (job_id, number)
                (folder / name).write_bytes(blob)
                api.files[name] = blob
                api.file_types[name] = 'image/png'
                outputs.setdefault(str(node_id), {'images': []})['images'].append(
                    {'filename': name, 'subfolder': 'MimiPreview', 'type': 'output'})
                produced.append(dict(filename=name, subfolder='MimiPreview', node=str(node_id)))
            api.history[pid] = {
                'prompt': row, 'prompt_id': pid,
                'status': {'status_str': 'success', 'completed': True,
                           'messages': [['execution_success', {}]]},
                'outputs': outputs,
            }
            api.outputs[pid] = produced
            return produced


def layer(identifier, title, positive='', negative='', previews=None, **extra):
    row = {
        'id': identifier, 'title': title, 'category': '合成分类', 'tags': [], 'mode': 'append',
        'positive': positive, 'negative': negative, 'previews': list(previews or []),
    }
    row.update(extra)
    return row


def manual_preview(identifier):
    return {'id': identifier, 'image': DATA_URL}


def make_actor(identifier, title, *, oc=True, traits='', sets=None, preset=None, image=None, clothes=None):
    actor = {
        'id': identifier, 'title': title, 'oc': oc, 'category': '合成分类', 'tags': [title],
        'formIds': [], 'traits': traits, 'clothes': list(clothes or []),
        'wardrobe': {'sets': list(sets or [])},
    }
    if preset is not None:
        actor['wardrobe']['preset'] = preset
    if image is not None:
        actor['image'] = image
    return actor


def synthetic_doc():
    """Four OCs + one ordinary role; only baseline-valid fields are saved."""
    set_a1 = dict(layer('set-a1', '星夜礼服', positive='starry gown', negative='crown'),
                  views=[layer('view-a1', '正面', positive='front view')],
                  styles=[dict(layer('style-a1', '原版', positive='midnight blue'), views=[])])
    set_a2 = dict(layer('set-a2', '日常套装', positive='casual knit'),
                  views=[layer('view-a2', '侧面', positive='side view',
                               previews=[manual_preview('pv-manual-a2')])],
                  styles=[])
    oc_a = make_actor('oc-a', '阿尔法', traits='silver hair', sets=[set_a1, set_a2],
                      preset={'setId': 'set-a1', 'styleId': 'style-a1', 'viewId': 'view-a1'})
    set_b1 = dict(layer('set-b1', '红裙', positive='red dress'),
                  views=[layer('view-b1', '背面', positive='back view')], styles=[])
    oc_b = make_actor('oc-b', '贝塔', traits='black hair', sets=[set_b1],
                      preset={'setId': 'set-b1', 'viewId': 'view-b1'})
    set_c1 = dict(layer('set-c1', '白衬衫', positive='white shirt'),
                  views=[layer('view-c1', '正面', positive='front view')], styles=[])
    oc_c = make_actor('oc-c', '伽马', traits='brown eyes', sets=[set_c1],
                      preset={'setId': 'set-c1', 'viewId': 'view-c1'}, image=DATA_URL)
    set_d1 = dict(layer('set-d1', '斗篷', positive='green cloak'),
                  views=[layer('view-d1', '正面', positive='front view')], styles=[])
    oc_d = make_actor('oc-d', '德尔塔', traits='blonde hair', sets=[set_d1], preset=None)
    npc = make_actor('npc-1', '路人', oc=False, traits='plain', clothes=['旧文字衣'], sets=[])
    return {
        'series': [{
            'id': 'series-1', 'title': '合成系列', 'notes': '', 'style': '', 'chats': [],
            'pages': [{
                'id': 'page-1', 'title': '第 1 页', 'negative': '', 'boxes': [], 'panels': [],
                'sections': [{'id': 'sec-1', 'title': '主体', 'text': '', 'locked': False}],
            }],
        }],
        'characters': [oc_a, oc_b, oc_c, oc_d, npc],
        'skills': [],
        'version': 1,
    }


def plan_targets():
    return [
        {'kind': 'wardrobe', 'actorId': 'oc-a',
         'look': {'setId': 'set-a1', 'styleId': 'style-a1', 'viewId': 'view-a1'}},
        {'kind': 'wardrobe', 'actorId': 'oc-a', 'look': {'setId': 'set-a2', 'viewId': 'view-a2'}},
        {'kind': 'wardrobe', 'actorId': 'oc-b', 'look': {'setId': 'set-b1', 'viewId': 'view-b1'}},
        {'kind': 'wardrobe', 'actorId': 'oc-d', 'look': {'setId': 'set-d1', 'viewId': 'view-d1'}},
        {'kind': 'character', 'actorId': 'oc-c'},
    ]


LOOK_A = {'kind': 'wardrobe', 'actorId': 'oc-a',
          'look': {'setId': 'set-a1', 'styleId': 'style-a1', 'viewId': 'view-a1'}}
LOOK_B = {'kind': 'wardrobe', 'actorId': 'oc-b', 'look': {'setId': 'set-b1', 'viewId': 'view-b1'}}
LOOK_D = {'kind': 'wardrobe', 'actorId': 'oc-d', 'look': {'setId': 'set-d1', 'viewId': 'view-d1'}}


class PreviewCase(unittest.TestCase):
    """Isolated config, project store, synthetic workflow and loopback ComfyUI double."""

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.stack = stack
        self.tmp = stack.enter_context(tempfile.TemporaryDirectory(prefix='preview-'))
        self.root = Path(self.tmp)
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(('AGENT_BRIDGE_', 'INTAKE_', 'COMFY', 'EXTRACTOR_', 'TAG_LIBRARY_'))}
        env.update(AGENT_BRIDGE_ROOT=str(self.root), AGENT_BRIDGE_HOME=str(self.root))
        stack.enter_context(patch.dict(os.environ, env, clear=True))
        stack.enter_context(patch.multiple(config, ROOT=self.root, _data_root=self.root,
                                           _active_path=None, _cache=None))
        stack.enter_context(patch.object(registry, '_cache', None))
        stack.enter_context(patch.object(plugins, '_loaded', []))
        stack.enter_context(plugins.request_context(*ADMIN))
        self.api = Upstream(self)
        self.configure()
        self.write_workflow()
        self.store = ws.Store(Path(config.state_dir('creative_studio')))
        state = self.store.state()
        self.doc = synthetic_doc()
        self.rev = self.store.save({'rev': state['rev'], 'doc': self.doc, 'label': '合成预览夹具'})['rev']

    def configure(self, active='local', extra=None):
        instances = [{'id': 'local', 'comfy_url': self.api.url}]
        if extra is not None:
            instances.append({'id': 'other', 'comfy_url': extra})
        path = self.root / 'config.json'
        path.write_text(json.dumps({
            'active_instance': active, 'instances': instances, 'queue_memory_enabled': False,
            'output_dir': str(self.root / 'output'),
        }), encoding='utf8')
        config.load(path)

    def write_workflow(self):
        folder = self.root / 'workflows'
        folder.mkdir(exist_ok=True)
        fields = [
            {'key': 'seed', 'type': 'seed', 'node': '3', 'input': 'seed'},
            {'key': 'positive', 'type': 'text', 'node': '3', 'input': 'text'},
            {'key': 'negative', 'type': 'text', 'node': '3', 'input': 'negative'},
        ]
        spec = dict(id='pv', api_file='pv.api.json', fields=fields,
                    defaults={'seed': 1, 'positive': '', 'negative': ''},
                    prompt_slot='positive', negative_slot='negative')
        (folder / 'pv.json').write_text(json.dumps(spec), encoding='utf8')
        graph = {
            '1': {'class_type': 'CheckpointLoaderSimple',
                  'inputs': {'ckpt_name': 'synthetic_base.safetensors'}},
            '2': {'class_type': 'LoraLoader',
                  'inputs': {'model': ['1', 0], 'clip': ['1', 1], 'lora_name': 'ink_style.safetensors',
                             'strength_model': 0.8, 'strength_clip': 0.6}},
            '3': {'class_type': 'Draw', 'inputs': {'seed': 1, 'text': '', 'negative': ''}},
            '4': {'class_type': 'SaveImage', 'inputs': {'images': ['3', 0], 'filename_prefix': 'bridge_tmp'}},
        }
        (folder / 'pv.api.json').write_text(json.dumps(graph), encoding='utf8')

    def previews(self):
        from plugins.creative_studio.previews import Previews
        return Previews(self.store)

    def body(self, targets, **extra):
        payload = {'rev': self.rev, 'workflow': 'pv', 'params': {'seed': 7}, 'targets': list(targets)}
        payload.update(extra)
        return payload

    def call(self, body, *, service=None):
        return (service or self.previews()).execute(body)

    def plan(self, targets, **extra):
        return self.call(dict(self.body(targets), action='plan', **extra))

    def submit(self, targets, *, token, operation_id, service=None, **extra):
        payload = dict(self.body(targets), action='submit', token=token,
                       operation_id=operation_id, confirm=True)
        payload.update(extra)
        return self.call(payload, service=service)

    def drive(self, operation_id, *, max_rounds=60):
        """Run the real batch chain synchronously; at most one preview in flight per address."""
        api = self.api
        sent = set()
        for _ in range(max_rounds):
            batch_ledger.recover()
            with api.lock:
                live = [row[1] for row in api.pending + api.running if row[1] not in sent]
            if len(live) > 1:
                self.fail('more than one preview job in flight at the same address: %r' % live)
            for pid in live:
                sent.add(pid)
                api.complete(pid)
            summary = batch_ledger.get(operation_id)
            if summary['finished'] and not live:
                batch_ledger.recover()
                return batch_ledger.get(operation_id)
        self.fail('preview batch did not finish: %r' % batch_ledger.get(operation_id))

    def listed(self, targets):
        return self.call({'action': 'list', 'targets': list(targets)})

    def album(self, targets, index):
        result = self.listed(targets)
        return result['albums'][index]

    def run_preview(self, targets, operation_id, **extra):
        plan = self.plan(targets, **extra)
        self.assertTrue(plan['items'], 'no planned preview items: %r' % plan)
        self.submit(targets, token=plan['token'], operation_id=operation_id, **extra)
        return plan, self.drive(operation_id)

    def delete_formal(self, sha):
        root = Path(config.global_state_root()) / 'batches' / 'formal-previews'
        return root / sha[:2] / (sha + '.webp')

    # ---------------------------------------------------------------- planning

    def test_plan_default_only_missing_and_dry_run_has_no_side_effects(self):
        targets = plan_targets()
        before = self.store.state()
        before_batches = batch_ledger.recent(100)
        calls_before = list(self.api.get_calls)
        plan = self.plan(targets, includeMissing=True, includeExisting=False, mode='append')
        after_state = self.store.state()
        self.assertEqual(after_state['rev'], before['rev'])
        self.assertEqual(after_state['doc'], before['doc'])
        self.assertEqual(batch_ledger.recent(100), before_batches)
        self.assertEqual(self.api.prompt_calls, [])
        self.assertEqual(self.api.get_calls, calls_before)
        self.assertTrue(plan['token'])
        items = plan['items']
        # oc-a style look, oc-b look and oc-d look are missing.
        # oc-a manual look and oc-c actor image already exist and stay out by default.
        self.assertEqual(len(items), 3, items)
        self.assertTrue(all(item['existing'] is False for item in items), items)
        keys = [item['key'] for item in items]
        self.assertEqual(len(set(keys)), len(keys))
        for item in items:
            self.assertTrue(item['title'])
            self.assertTrue(item['positive'].strip())
            self.assertIsInstance(item['negative'], str)
        joined = '\n'.join(item['positive'] for item in items)
        self.assertIn('starry gown', joined)
        self.assertIn('red dress', joined)
        self.assertIn('green cloak', joined)
        for excluded in ('casual knit', 'white shirt'):
            self.assertNotIn(excluded, joined)
        beta = '\n'.join(item['positive'] for item in items if '贝塔' in item['positive'])
        self.assertNotIn('阿尔法', beta)
        self.assertEqual({item['title'] for item in plan['skipped']}, {'阿尔法 · 日常套装 · 侧面', '伽马'})

    def test_plan_scope_switches_and_rejects_empty_scope(self):
        targets = plan_targets()
        missing = self.plan(targets)
        only_missing = self.plan(targets, includeMissing=True, includeExisting=False)
        self.assertEqual([i['key'] for i in missing['items']], [i['key'] for i in only_missing['items']])
        existing = self.plan(targets, includeMissing=False, includeExisting=True)
        self.assertEqual(len(existing['items']), 2, existing['items'])
        self.assertTrue(all(item['existing'] is True for item in existing['items']))
        joined = '\n'.join(item['positive'] for item in existing['items'])
        self.assertIn('casual knit', joined)
        both = self.plan(targets, includeMissing=True, includeExisting=True)
        self.assertEqual(len(both['items']), 5, both['items'])
        self.assertEqual({item['key'] for item in both['items']},
                         {item['key'] for item in missing['items']} | {item['key'] for item in existing['items']})
        with self.assertRaises(CliError) as caught:
            self.plan(targets, includeMissing=False, includeExisting=False)
        self.assertEqual(caught.exception.code, 'bad_param')
        with self.assertRaises(CliError):
            self.plan(targets, mode='rewrite')
        # Duplicate targets and empty target lists are rejected.
        with self.assertRaises(CliError):
            self.plan([LOOK_A, LOOK_A])
        with self.assertRaises(CliError):
            self.plan([])

    def test_prompt_uses_each_actor_appearance_and_default_preset(self):
        targets = [LOOK_A, LOOK_B, {'kind': 'character', 'actorId': 'oc-a'}]
        plan = self.plan(targets, includeMissing=True, includeExisting=True)
        self.assertEqual(len(plan['items']), 3, plan['items'])
        a_look, b_look, a_actor = plan['items']
        for needle in ('阿尔法', 'silver hair', 'starry gown', 'midnight blue', 'front view'):
            self.assertIn(needle, a_look['positive'])
        self.assertIn('crown', a_look['negative'])
        for needle in ('贝塔', 'black hair', 'red dress', 'back view'):
            self.assertIn(needle, b_look['positive'])
        self.assertNotIn('阿尔法', b_look['positive'])
        self.assertNotIn('starry gown', b_look['positive'])
        self.assertNotIn('crown', b_look['negative'])
        for needle in ('阿尔法', 'silver hair', 'starry gown', 'midnight blue', 'front view'):
            self.assertIn(needle, a_actor['positive'])
        self.assertEqual(len({item['key'] for item in plan['items']}), 3)
        self.assertEqual(a_look['source']['actorId'], 'oc-a')
        self.assertEqual(a_look['source']['rev'], self.rev)
        self.assertEqual(a_look['source']['look']['viewId'], 'view-a1')

    def test_other_role_and_unsupported_targets_are_rejected(self):
        cases = [
            {'kind': 'wardrobe', 'actorId': 'npc-1', 'look': {'setId': 'set-x'}},
            {'kind': 'lora', 'id': 'lora-1'},
            {'kind': 'model', 'id': 'base-1'},
            {'kind': 'action', 'id': 'pose-1'},
            {'kind': 'character', 'actorId': 'oc-a', 'extra': True},
            {'kind': 'style', 'recipe': {'scope': 'library1', 'recipe_id': 'r1'}},
            {'kind': 'wardrobe', 'actorId': 'oc-a', 'look': {'setId': 'set-a1', 'scope': 'private'}},
            {'kind': 'wardrobe', 'actorId': 'oc-a', 'look': {'styleId': 'style-a1'}},
        ]
        for target in cases:
            with self.subTest(target=target):
                with self.assertRaises(CliError):
                    self.plan([target], includeMissing=True, includeExisting=True)

    # ------------------------------------------------------------ real chain

    def test_submit_runs_real_chain_projects_formal_preview_and_reclaims_temp(self):
        targets = [LOOK_A, LOOK_B]
        before = self.store.state()
        plan = self.plan(targets)
        items = plan['items']
        self.assertEqual(len(items), 2)
        operation_id = 'pv-submit-chain'
        summary = self.submit(targets, token=plan['token'], operation_id=operation_id)
        self.assertEqual(summary['operation_id'], operation_id)
        self.assertEqual(len(summary['items']), 2)
        detail = batch_ledger.get(operation_id, include_inputs=True)
        self.assertEqual(detail['request'].get('purpose'), 'preview')
        self.assertEqual(detail['request'].get('target'), 'local')
        self.assertTrue(all(item['workflow'] == 'pv' for item in detail['request']['items']))
        self.assertTrue(all(item['preview']['key'] for item in detail['request']['items']))
        self.assertEqual(self.api.prompt_calls, [])
        final = self.drive(operation_id)
        self.assertTrue(final['finished'])
        self.assertEqual(final['counts'].get('completed'), 2)
        self.assertEqual(len(self.api.prompt_calls), 2)
        by_job = {item['job_id']: item for item in final['items']}
        self.assertEqual(set(by_job), {item['job_id'] for item in summary['items']})
        listed = self.listed(targets)
        self.assertEqual(len(listed['batches']), 1)
        batch_view = listed['batches'][0]
        self.assertEqual(batch_view['operation_id'], operation_id)
        for item in batch_view['items']:
            self.assertEqual(item['preview_status'], 'done')
            self.assertIsNone(item['preview_error'])
            self.assertEqual(item['cleanup'], 'done')
            self.assertTrue(item['title'])
            self.assertTrue(item['key'])
        self.assertEqual(len(listed['albums']), 2)
        self.assertEqual([a['key'] for a in listed['albums']], [i['key'] for i in items])
        output_root = Path(config.output_dir())
        used = set()
        for album, item in zip(listed['albums'], items):
            self.assertEqual(album['busy'], False)
            self.assertEqual(len(album['images']), 1, album)
            image = album['images'][0]
            self.assertEqual(set(image), {'workRef', 'locked', 'width', 'height'})
            self.assertIs(image['locked'], False)
            self.assertEqual((image['width'], image['height']), (96, 96))
            work = image['workRef']
            self.assertEqual(set(work), {'work_id', 'role', 'sha256'})
            self.assertEqual(work['role'], 'formal_preview')
            job_id, index = work['work_id'].rsplit(':', 1)
            self.assertIn(job_id, by_job)
            self.assertEqual(index, '0')
            # Frozen prompt text and the task tag actually reached /prompt.
            row = next(r for r in self.api.rows.values() if r[3].get('bridge_job_id') == job_id)
            graph = row[2]
            self.assertEqual(graph['3']['inputs']['text'], item['positive'])
            self.assertEqual(graph['3']['inputs']['negative'], item['negative'])
            self.assertEqual(graph['4']['class_type'], 'SaveImage')
            self.assertEqual(graph['4']['inputs']['filename_prefix'], 'MimiPreview/' + job_id)
            # Formal preview is an immutable WebP outside the reclaimable cache.
            formal = self.delete_formal(work['sha256'])
            self.assertTrue(formal.is_file(), formal)
            raw = formal.read_bytes()
            self.assertEqual(hashlib.sha256(raw).hexdigest(), work['sha256'])
            with Image.open(io.BytesIO(raw)) as picture:
                self.assertEqual(picture.size, (96, 96))
                self.assertEqual(picture.format, 'WEBP')
            # The task-owned temporary upstream output was reclaimed after archiving.
            produced = self.api.api.outputs[row[1]]
            self.assertEqual(produced['filename'], job_id + '_00001_.png')
            self.assertEqual(produced['subfolder'], 'MimiPreview')
            temporary = output_root / produced['subfolder'] / produced['filename']
            self.assertFalse(temporary.exists(), temporary)
            used.add(work['work_id'])
        self.assertEqual(len(used), 2)
        # The saved project is never rewritten by background preview generation.
        after = self.store.state()
        self.assertEqual(after['rev'], before['rev'])
        self.assertEqual(after['doc'], before['doc'])
        # Covers return only the first image of each album for the same targets.
        covers = self.call({'action': 'covers', 'targets': targets})
        self.assertEqual([a['key'] for a in covers['albums']], [i['key'] for i in items])
        for album in covers['albums']:
            self.assertEqual(len(album['images']), 1, album)
            self.assertIn('workRef', album['images'][0])

    def test_g5auto42_preview_collection_and_completion_release_coexist_in_one_recover(self):
        from agentbridge.comfy import ComfyClient

        targets = [LOOK_A]
        plan = self.plan(targets)
        preview_summary = self.submit(
            targets, token=plan['token'], operation_id='pv-coexist',
        )
        self.assertEqual(preview_summary['operation_id'], 'pv-coexist')
        batch_ledger.recover()
        with self.api.lock:
            self.assertEqual([row[1] for row in self.api.pending], ['p1'])
        self.assertEqual(len(self.api.prompt_calls), 1)
        self.assertEqual(
            self.api.rows['p1'][3]['bridge_job_id'],
            preview_summary['items'][0]['job_id'],
        )
        normal = batch_ledger.accept({
            'operation_id': 'completion-coexist', 'target': 'local',
            'items': [{'workflow': 'pv', 'params': {'seed': 8}}],
            'after_complete': {'notify': True, 'release_model': True},
        })
        self.assertEqual(normal['after_complete']['state'], 'pending')
        with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
            changed = db.execute(
                "UPDATE jobs SET status='completed' WHERE operation_id='completion-coexist'",
            ).rowcount
        self.assertEqual(changed, 1)
        self.api.complete('p1')

        free_calls = []

        def capture_release(_client):
            free_calls.append({'unload_models': True, 'free_memory': True})

        with patch.object(ComfyClient, 'free_memory', capture_release):
            batch_ledger.recover()
        preview_final = batch_ledger.get('pv-coexist')
        self.assertTrue(preview_final['finished'])
        self.assertEqual(preview_final['counts'], {'completed': 1})
        album = self.album(targets, 0)
        self.assertEqual(len(album['images']), 1)
        self.assertIs(album['busy'], False)
        self.assertEqual(
            self.listed(targets)['batches'][0]['items'][0]['cleanup'], 'done',
        )
        completion = batch_ledger.get('completion-coexist')['after_complete']
        self.assertEqual(completion['notify_state'], 'done')
        self.assertEqual(completion['release_state'], 'done')
        self.assertEqual(completion['state'], 'done')
        self.assertEqual(free_calls, [{'unload_models': True, 'free_memory': True}])

    def test_submit_is_idempotent_and_rejects_conflicting_reuse(self):
        targets = [LOOK_B]
        plan = self.plan(targets)
        operation_id = 'pv-idempotent'
        with ThreadPoolExecutor(4) as pool:
            def start(_):
                with plugins.request_context(*ADMIN):
                    return self.submit(targets, token=plan['token'], operation_id=operation_id)
            results = list(pool.map(start, range(4)))
        # Identical concurrent confirmations all observe the same accepted batch.
        self.assertTrue(all(isinstance(r, dict) for r in results), results)
        self.assertEqual({r['operation_id'] for r in results}, {operation_id})
        self.assertEqual({tuple(i['job_id'] for i in r['items']) for r in results},
                         {tuple(i['job_id'] for i in results[0]['items'])})
        self.assertEqual(len(batch_ledger.recent(100)), 1)
        # Once accepted, repeating the identical confirmation returns the same batch.
        replay = self.submit(targets, token=plan['token'], operation_id=operation_id)
        self.assertEqual(replay['items'][0]['job_id'], results[0]['items'][0]['job_id'])
        with self.assertRaises(CliError) as caught:
            self.submit(targets, token=plan['token'], operation_id=operation_id, params={'seed': 99})
        self.assertEqual(caught.exception.code, 'operation_conflict')
        # Re-confirming with the same token but changed params is stale input.
        with self.assertRaises(CliError) as caught:
            self.submit(targets, token=plan['token'], operation_id='pv-other-op', params={'seed': 8})
        self.assertEqual(caught.exception.code, 'conflict')
        with self.assertRaises(CliError) as caught:
            self.call(dict(self.body(targets), action='submit', token=plan['token'],
                           operation_id='pv-no-confirm'))
        self.assertEqual(caught.exception.code, 'bad_param')

    def test_stale_revision_and_album_version_are_rejected(self):
        targets = [LOOK_B]
        plan = self.plan(targets)
        # A saved project change invalidates the old revision.
        state = self.store.state()
        state['doc']['series'][0]['title'] = '改进'
        new_rev = self.store.save({'rev': state['rev'], 'doc': state['doc'], 'label': '改进'})['rev']
        self.assertNotEqual(new_rev, self.rev)
        with self.assertRaises(CliError) as caught:
            self.submit(targets, token=plan['token'], operation_id='pv-stale-rev')
        self.assertEqual(caught.exception.code, 'conflict')
        self.assertEqual(self.api.prompt_calls, [])
        # Old plan token becomes stale after another preview changes the album.
        self.rev = new_rev
        fresh = self.plan(targets)
        self.run_preview(targets, 'pv-first-album-change')
        with self.assertRaises(CliError) as caught:
            self.submit(targets, token=fresh['token'], operation_id='pv-stale-album')
        self.assertEqual(caught.exception.code, 'conflict')
        self.assertEqual(len(self.api.prompt_calls), 1)

    def test_busy_album_is_skipped_while_generating(self):
        targets = [LOOK_B]
        plan = self.plan(targets)
        self.submit(targets, token=plan['token'], operation_id='pv-busy-album')
        again = self.plan(targets, includeMissing=True, includeExisting=True)
        self.assertEqual(again['items'], [])
        self.assertEqual([row['reason'] for row in again['skipped']], ['正在补图'])

    # --------------------------------------------------- pause/cancel/resume

    def test_pause_resume_and_cancel_waiting_item(self):
        targets = [LOOK_A, LOOK_B]
        plan = self.plan(targets)
        operation = 'pv-pause-resume'
        summary = self.submit(targets, token=plan['token'], operation_id=operation)
        batch.control({'action': 'pause', 'operation_id': operation})
        batch_ledger.recover()
        self.assertEqual(self.api.prompt_calls, [])
        paused = batch_ledger.get(operation)
        self.assertTrue(paused['paused'])
        self.assertEqual(paused['items'][0]['status'], 'accepted')
        batch.control({'action': 'resume', 'operation_id': operation})
        batch_ledger.recover()
        self.assertEqual(len(self.api.prompt_calls), 1)
        self.api.complete('p1')
        second_job = summary['items'][1]['job_id']
        cancelled = batch.control({'action': 'cancel', 'operation_id': operation, 'job_id': second_job})
        self.assertEqual(cancelled['items'][1]['status'], 'cancelled')
        final = self.drive(operation)
        self.assertTrue(final['finished'])
        self.assertEqual(final['counts'].get('completed'), 1)
        self.assertEqual(final['counts'].get('cancelled'), 1)
        self.assertEqual(len(self.api.prompt_calls), 1)
        listed = self.listed(targets)
        self.assertEqual(len(listed['albums'][0]['images']), 1)
        self.assertEqual(listed['albums'][1]['images'], [])
        states = {item['job_id']: item['preview_status']
                  for batch_view in listed['batches'] for item in batch_view['items']}
        self.assertEqual(states, {summary['items'][0]['job_id']: 'done', second_job: 'cancelled'})

    # --------------------------------------------------------- upstream gate

    def test_upstream_must_be_idle_and_only_one_preview_in_flight(self):
        busy = self.api.make_busy('foreign-busy-1', running=True)
        plan_a = self.plan([LOOK_A])
        summary = self.submit([LOOK_A], token=plan_a['token'], operation_id='pv-gate-a')
        batch_ledger.recover()
        self.assertEqual(self.api.prompt_calls, [], 'preview dispatched while upstream had a running job')
        self.assertEqual(batch_ledger.get('pv-gate-a')['items'][0]['status'], 'accepted')
        with self.api.lock:
            self.api.running[:] = [r for r in self.api.running if r[1] != busy]
        plan_d = self.plan([LOOK_D])
        self.submit([LOOK_D], token=plan_d['token'], operation_id='pv-gate-d')
        batch_ledger.recover()
        self.assertEqual(len(self.api.prompt_calls), 1)
        self.assertEqual([r[1] for r in self.api.pending], ['p1'])
        # While p1 is still submitted/queued, no second preview may be dispatched anywhere.
        batch_ledger.recover()
        self.assertEqual(len(self.api.prompt_calls), 1, 'second preview dispatched while one was in flight')
        self.assertEqual(batch_ledger.get('pv-gate-d')['items'][0]['status'], 'accepted')
        self.api.complete('p1')
        batch_ledger.recover()
        self.assertEqual(len(self.api.prompt_calls), 2)
        final_a = self.drive('pv-gate-a')
        final_d = self.drive('pv-gate-d')
        self.assertTrue(final_a['finished'] and final_d['finished'])
        self.assertEqual(len(self.listed([LOOK_A])['albums'][0]['images']), 1)
        self.assertEqual(len(self.listed([LOOK_D])['albums'][0]['images']), 1)
        self.assertEqual(len(self.api.prompt_calls), 2)

    # ---------------------------------------------------------- failure paths

    def test_rejected_submit_creates_failed_item_and_retry_generates_once(self):
        targets = [LOOK_B]
        plan = self.plan(targets)
        operation = 'pv-reject-1'
        summary = self.submit(targets, token=plan['token'], operation_id=operation)
        job_id = summary['items'][0]['job_id']
        self.api.api.prompt_modes.append('reject')
        batch_ledger.recover()
        self.assertEqual(len(self.api.prompt_calls), 1)
        failed = batch_ledger.get(operation)
        self.assertEqual(failed['items'][0]['status'], 'failed')
        self.assertEqual(failed['items'][0]['code'], 'prompt_rejected')
        self.assertEqual(self.listed(targets)['albums'][0]['images'], [])
        retry_body = {'action': 'retry', 'job_id': job_id, 'operation_id': 'pv-reject-retry', 'confirm': True}
        retried = self.call(retry_body)
        self.assertEqual(retried['operation_id'], 'pv-reject-retry')
        self.assertEqual(len(retried['items']), 1)
        self.assertNotEqual(retried['items'][0]['job_id'], job_id)
        again = self.call(retry_body)
        self.assertEqual(again['items'][0]['job_id'], retried['items'][0]['job_id'])
        final = self.drive('pv-reject-retry')
        self.assertTrue(final['finished'])
        self.assertEqual(len(self.api.prompt_calls), 2)
        listed = self.listed(targets)
        self.assertEqual(len(listed['albums'][0]['images']), 1)
        work_id = listed['albums'][0]['images'][0]['workRef']['work_id']
        self.assertEqual(work_id, retried['items'][0]['job_id'] + ':0')
        states = {item['job_id']: item['preview_status']
                  for batch_view in listed['batches'] for item in batch_view['items']}
        self.assertEqual(states[job_id], 'failed')
        self.assertEqual(states[retried['items'][0]['job_id']], 'done')
        # In one query the failed parent is marked as retried and its child is not.
        flags = {item['job_id']: item['retried']
                 for batch_view in listed['batches'] for item in batch_view['items']}
        self.assertIs(flags[job_id], True)
        self.assertIs(flags[retried['items'][0]['job_id']], False)
        # The same retry operation stays idempotent after its child has completed.
        after = self.call(retry_body)
        self.assertEqual(after['items'][0]['job_id'], retried['items'][0]['job_id'])
        with self.assertRaises(CliError) as caught:
            self.call({'action': 'retry', 'job_id': job_id, 'operation_id': 'pv-reject-retry-2',
                       'confirm': True})
        self.assertIn(caught.exception.code, ('conflict', 'operation_conflict'))

    def test_receipt_unknown_is_adopted_by_reconciliation_without_resubmit(self):
        targets = [LOOK_B]
        plan = self.plan(targets)
        operation = 'pv-receipt-unknown'
        summary = self.submit(targets, token=plan['token'], operation_id=operation)
        job_id = summary['items'][0]['job_id']
        self.api.api.prompt_modes.append('drop')
        batch_ledger.recover()
        self.assertEqual(len(self.api.prompt_calls), 1)
        unknown = batch_ledger.get(operation)
        self.assertEqual(unknown['items'][0]['status'], 'receipt_unknown')
        self.assertIsNone(unknown['items'][0]['prompt_id'])
        # The upstream actually queued p1 with the task tag; reconciliation adopts it.
        batch_ledger.recover()
        adopted = batch_ledger.get(operation)
        self.assertEqual(adopted['items'][0]['status'], 'submitted')
        self.assertEqual(adopted['items'][0]['prompt_id'], 'p1')
        self.assertEqual(len(self.api.prompt_calls), 1)
        self.api.complete('p1')
        final = self.drive(operation)
        self.assertTrue(final['finished'])
        self.assertEqual(len(self.api.prompt_calls), 1, 'receipt_unknown triggered a duplicate generation')
        listed = self.listed(targets)
        self.assertEqual(len(listed['albums'][0]['images']), 1)
        self.assertEqual(listed['albums'][0]['images'][0]['workRef']['work_id'], job_id + ':0')

    # ---------------------------------------------------- pin/order/remove

    def test_append_pin_unpin_order_remove_and_covers(self):
        targets = [LOOK_B]
        self.run_preview(targets, 'pv-manage-1')
        first = self.listed(targets)['albums'][0]['images'][0]['workRef']
        self.run_preview(targets, 'pv-manage-2', includeExisting=True, includeMissing=False, mode='append')
        album = self.listed(targets)['albums'][0]
        self.assertEqual(len(album['images']), 2)
        first_id = album['images'][0]['workRef']['work_id']
        second_id = album['images'][1]['workRef']['work_id']
        self.assertEqual(first_id, first['work_id'])
        self.assertNotEqual(first_id, second_id)
        second = {'work_id': second_id, 'role': 'formal_preview', 'sha256': album['images'][1]['workRef']['sha256']}
        first = album['images'][0]['workRef']
        # Pin second as cover: locked, moved to front, and projected by covers.
        pinned = self.call({'action': 'pin', 'workRef': second})
        self.assertEqual([i['workRef']['work_id'] for i in pinned['images']], [second_id, first_id])
        self.assertEqual([i['locked'] for i in pinned['images']], [True, False])
        covered = self.call({'action': 'covers', 'targets': targets})['albums'][0]['images']
        self.assertEqual([i['workRef']['work_id'] for i in covered], [second_id])
        # While the locked cover sits first, other images cannot cross or move it.
        for action in ('earlier', 'later'):
            with self.assertRaises(CliError) as caught:
                self.call({'action': action, 'workRef': first})
            self.assertEqual(caught.exception.code, 'conflict')
        # Route-level targets and payload checks for management.
        with self.assertRaises(CliError):
            self.call({'action': 'pin', 'workRef': dict(second, sha256='0' * 64)})
        with self.assertRaises(CliError):
            self.call({'action': 'pin', 'workRef': dict(second, role='other')})
        unpinned = self.call({'action': 'unpin', 'workRef': second})
        self.assertEqual([i['locked'] for i in unpinned['images']], [False, False])
        moved = self.call({'action': 'earlier', 'workRef': first})
        self.assertEqual([i['workRef']['work_id'] for i in moved['images']], [first_id, second_id])
        moved = self.call({'action': 'later', 'workRef': first})
        self.assertEqual([i['workRef']['work_id'] for i in moved['images']], [second_id, first_id])
        # Locked images cannot be removed until unlocked.
        self.call({'action': 'pin', 'workRef': first})
        with self.assertRaises(CliError) as caught:
            self.call({'action': 'remove', 'workRef': first})
        self.assertEqual(caught.exception.code, 'conflict')
        self.call({'action': 'unpin', 'workRef': first})
        removed = self.call({'action': 'remove', 'workRef': first})
        self.assertEqual([i['workRef']['work_id'] for i in removed['images']], [second_id])
        # Removing one preview never deletes the immutable formal file of the work.
        self.assertTrue(self.delete_formal(first['sha256']).is_file())
        self.assertTrue(self.delete_formal(second['sha256']).is_file())
        gone = self.call({'action': 'remove', 'workRef': second})
        self.assertEqual(gone['images'], [])
        self.assertEqual(self.call({'action': 'covers', 'targets': targets})['albums'][0]['images'], [])
        listed = self.listed(targets)
        self.assertEqual(listed['albums'][0]['images'], [])
        # Management requires a valid local admin context.
        with plugins.request_context('viewer', '127.0.0.1'):
            with self.assertRaises(CliError) as caught:
                self.call({'action': 'pin', 'workRef': second})
            self.assertEqual(caught.exception.code, 'forbidden')

    def test_append_keeps_and_replace_only_drops_unlocked_auto_images(self):
        targets = [LOOK_B]
        self.run_preview(targets, 'pv-replace-1')
        old = self.listed(targets)['albums'][0]['images'][0]['workRef']
        # Lock the existing image as cover; replace must not drop or replace it.
        self.call({'action': 'pin', 'workRef': old})
        plan = self.plan(targets, includeExisting=True, includeMissing=False, mode='replace')
        self.assertEqual(plan['items'][0]['replacing'], 0)
        self.submit(targets, token=plan['token'], operation_id='pv-replace-locked',
                    includeExisting=True, includeMissing=False, mode='replace')
        self.drive('pv-replace-locked')
        album = self.listed(targets)['albums'][0]
        self.assertEqual(len(album['images']), 2)
        self.assertEqual(album['images'][0]['workRef'], old)
        self.assertIs(album['images'][0]['locked'], True)
        self.assertIs(album['images'][1]['locked'], False)
        # An unlocked automatic preview is replaced by the new generation.
        targets_d = [LOOK_D]
        self.run_preview(targets_d, 'pv-replace-2a')
        old_d = self.listed(targets_d)['albums'][0]['images'][0]['workRef']
        plan_d = self.plan(targets_d, includeExisting=True, includeMissing=False, mode='replace')
        self.assertEqual(plan_d['items'][0]['replacing'], 1)
        self.submit(targets_d, token=plan_d['token'], operation_id='pv-replace-2b',
                    includeExisting=True, includeMissing=False, mode='replace')
        self.drive('pv-replace-2b')
        album_d = self.listed(targets_d)['albums'][0]
        self.assertEqual(len(album_d['images']), 1)
        self.assertNotEqual(album_d['images'][0]['workRef']['work_id'], old_d['work_id'])
        self.assertTrue(self.delete_formal(old_d['sha256']).is_file())
        # Appending with includeExisting keeps both.
        self.run_preview(targets_d, 'pv-replace-2c', includeExisting=True, includeMissing=False, mode='append')
        self.assertEqual(len(self.listed(targets_d)['albums'][0]['images']), 2)

    # ------------------------------------------------------ style reuse/metadata

    def style_provider(self, items_by_version):
        """Test double matching the intake recipe.candidates preview payload."""
        real = plugins.call_capability
        seen = []

        def call(name, payload=None, plugin=None):
            if name == 'recipe.candidates' and plugin == 'intake':
                payload = payload or {}
                self.assertEqual(payload.keys(), {'preview_recipes'})
                seen.append(list(payload['preview_recipes']))
                rows = []
                for ref in payload['preview_recipes']:
                    row = items_by_version.get((ref.get('recipe_id'), ref.get('version')))
                    if row is None:
                        raise CliError('asset_conflict', '配方已移除或版本已变更。')
                    rows.append(dict(row, recipe=ref))
                return {'plugin': 'intake', 'name': name, 'result': {'items': rows}}
            return real(name, payload, plugin=plugin)

        return call, seen

    def style_params(self):
        return {'seed': 7, 'positive': 'sample illustration'}

    def test_style_target_metadata_survives_cleanup_and_full_read(self):
        ref = {'scope': 'library1', 'recipe_id': 'r-ink', 'version': 'v1'}
        provider, seen = self.style_provider({('r-ink', 'v1'): {
            'snapshot': STYLE_SNAPSHOT, 'title': '水墨画风', 'hasPreview': False,
        }})
        targets = [{'kind': 'style', 'recipe': ref}]
        params = self.style_params()
        with patch.object(plugins, 'call_capability', side_effect=provider):
            plan = self.plan(targets, includeMissing=True, includeExisting=False, mode='append', params=params)
        self.assertEqual(len(plan['items']), 1, plan['items'])
        item = plan['items'][0]
        self.assertIs(item['existing'], False)
        self.assertEqual(item['title'], '水墨画风')
        self.assertIn('sample illustration', item['positive'])
        self.assertIn('ink wash, soft brush', item['positive'])
        self.assertIn('blurry, watermark', item['negative'])
        self.assertTrue(any(ref in call for call in seen))
        # hasPreview True marks the style record existing and outside the default scope.
        provider_seen, _ = self.style_provider({('r-ink', 'v1'): {
            'snapshot': STYLE_SNAPSHOT, 'title': '水墨画风', 'hasPreview': True,
        }})
        with patch.object(plugins, 'call_capability', side_effect=provider_seen):
            default = self.plan(targets, params=params)
            existing = self.plan(targets, includeMissing=False, includeExisting=True, params=params)
        self.assertEqual(default['items'], [])
        self.assertEqual(len(existing['items']), 1)
        self.assertIs(existing['items'][0]['existing'], True)
        # Style only needs the version revision when no project entries are involved.
        # Confirm through the real batch chain.
        operation = 'pv-style-chain'
        with patch.object(plugins, 'call_capability', side_effect=provider):
            self.submit(targets, token=plan['token'], operation_id=operation, params=params)
            batch_ledger.recover()
            self.assertEqual([r[1] for r in self.api.pending], ['p1'])
            self.api.complete('p1', blob=make_png(size=(480, 360)))
            final = self.drive(operation)
        self.assertTrue(final['finished'])
        listed = self.listed(targets)
        self.assertEqual([a['key'] for a in listed['albums']], [item['key']])
        self.assertEqual(listed['albums'][0]['images'][0]['workRef']['role'], 'formal_preview')
        work = listed['albums'][0]['images'][0]['workRef']
        detail = batch_ledger.get(operation, include_inputs=True)
        job = detail['items'][0]
        row = self.api.rows['p1']
        self.assertIn('ink wash, soft brush', row[2]['3']['inputs']['text'])
        self.assertEqual(row[2]['3']['inputs']['negative'], 'blurry, watermark')
        # Clean the upstream temporary output and take upstream offline.
        produced = self.api.api.outputs['p1']
        expected_file = produced['filename']
        with self.api.lock:
            self.api.files.pop(expected_file, None)
            self.api.api.online = False
        self.assertEqual(self.api.api.online, False)
        meta = self.call({'action': 'metadata', 'workRef': work, 'full': False})
        self.assertEqual(meta['workRef'], work)
        self.assertEqual(meta['workflow'], 'pv')
        style = meta['style']
        self.assertEqual(style['name'], '水墨画风')
        self.assertEqual(style['words'], 'ink wash, soft brush')
        self.assertTrue(all(set(row) == {'stage', 'name'} for row in style['models']))
        self.assertEqual([row['name'] for row in style['models']], ['synthetic_base.safetensors'])
        self.assertTrue(all(set(row) == {'stage', 'name', 'strength', 'clipStrength', 'active'}
                            for row in style['loras']))
        loras = {row['name']: row for row in style['loras']}
        self.assertEqual(set(loras), {'ink_style.safetensors'})
        self.assertEqual(float(loras['ink_style.safetensors']['strength']), 0.8)
        self.assertEqual(float(loras['ink_style.safetensors']['clipStrength']), 0.6)
        self.assertIs(loras['ink_style.safetensors']['active'], True)
        self.assertNotIn('graph', meta)
        self.assertNotIn('params', meta)
        full = self.call({'action': 'metadata', 'workRef': work, 'full': True})
        self.assertEqual(full['style'], style)
        self.assertEqual(full['workRef'], work)
        for key in ('params', 'graph', 'outputs', 'prompt_id', 'graph_hash'):
            self.assertIn(key, full)
        self.assertIsInstance(full['graph'], dict)
        self.assertEqual(full['prompt_id'], job['prompt_id'])
        self.assertTrue(full['graph_hash'])
        self.assertEqual(full['outputs'], job['outputs'])
        self.assertEqual(full['recipe'], ref)
        self.assertEqual(full['params']['positive'], item['positive'])
        self.assertEqual(full['params']['negative'], item['negative'])
        self.assertEqual(full['graph']['3']['inputs']['text'], item['positive'])
        self.assertEqual(full.get('styleSnapshot', {}).get('name'), '水墨画风')
        again = self.call({'action': 'metadata', 'workRef': work, 'full': False})
        self.assertEqual(again['style'], style)
        # The formal preview is served without upstream access, after cleanup.
        status, headers, raw = preview_files.file({
            'work_id': [work['work_id']], 'role': ['formal_preview'], 'sha256': [work['sha256']]})
        self.assertEqual(status, 200)
        self.assertEqual(headers['Content-Type'], 'image/webp')
        self.assertEqual(hashlib.sha256(raw).hexdigest(), work['sha256'])
        with Image.open(io.BytesIO(raw)) as picture:
            self.assertEqual(picture.size, (480, 360))
            self.assertEqual(picture.format, 'WEBP')
        status, headers, thumb = preview_files.file({
            'work_id': [work['work_id']], 'role': ['formal_preview'], 'sha256': [work['sha256']],
            'size': ['320'], 't': ['1']})
        self.assertEqual(status, 200)
        self.assertEqual(headers['Content-Type'], 'image/webp')
        with Image.open(io.BytesIO(thumb)) as picture:
            self.assertLessEqual(max(picture.size), 320)
            self.assertEqual(picture.size, (320, 240))
            self.assertEqual(picture.format, 'WEBP')
        self.assertNotEqual(thumb, raw)
        # Mismatched digest is not found; invalid size and incomplete query are rejected.
        with self.assertRaises(CliError) as caught:
            preview_files.file({'work_id': [work['work_id']], 'role': ['formal_preview'],
                                'sha256': ['0' * 64]})
        self.assertEqual(caught.exception.code, 'not_found')
        with self.assertRaises(CliError) as caught:
            preview_files.file({'work_id': [work['work_id']], 'role': ['formal_preview'],
                                'sha256': [work['sha256']], 'size': ['999']})
        self.assertEqual(caught.exception.code, 'bad_param')
        with self.assertRaises(CliError) as caught:
            preview_files.file({'work_id': work['work_id'], 'role': ['formal_preview'],
                                'sha256': [work['sha256']]})
        self.assertEqual(caught.exception.code, 'bad_param')
        for context in (('viewer', '127.0.0.1'), ('admin', '192.0.2.1')):
            with plugins.request_context(*context):
                with self.assertRaises(CliError) as caught:
                    preview_files.file({'work_id': [work['work_id']], 'role': ['formal_preview'],
                                        'sha256': [work['sha256']]})
                self.assertEqual(caught.exception.code, 'forbidden')

    def test_style_provider_contract_mismatch_is_reported(self):
        ref = {'scope': 'library1', 'recipe_id': 'r-ink', 'version': 'v1'}
        provider, _ = self.style_provider({})
        with patch.object(plugins, 'call_capability', side_effect=provider):
            with self.assertRaises(CliError) as caught:
                self.plan([{'kind': 'style', 'recipe': ref}], params=self.style_params())
        self.assertEqual(caught.exception.code, 'asset_conflict')
        # Style plan without display text is rejected instead of fabricating a prompt.
        ref_ok = {'scope': 'library1', 'recipe_id': 'r-ink', 'version': 'v1'}
        provider_ok, _ = self.style_provider({('r-ink', 'v1'): {
            'snapshot': STYLE_SNAPSHOT, 'title': '水墨画风', 'hasPreview': False}})
        with patch.object(plugins, 'call_capability', side_effect=provider_ok):
            plan = self.plan([{'kind': 'style', 'recipe': ref_ok}], params={'seed': 7})
        self.assertEqual(len(plan['items']), 1)
        self.assertEqual(plan['items'][0]['positive'], 'ink wash, soft brush')

    def add_manager_workflow(self):
        """Second workflow with a real LoraManager node mapped as a loras field."""
        folder = self.root / 'workflows'
        kind = 'Lora Loader (LoraManager)'
        fields = [
            {'key': 'seed', 'type': 'seed', 'node': '3', 'input': 'seed'},
            {'key': 'positive', 'type': 'text', 'node': '3', 'input': 'text'},
            {'key': 'negative', 'type': 'text', 'node': '3', 'input': 'negative'},
            {'key': 'base', 'type': 'loras', 'node': '2', 'input': 'loras'},
        ]
        spec = dict(id='pv-mgr', api_file='pv-mgr.api.json', fields=fields,
                    defaults={'seed': 1, 'positive': '', 'negative': ''},
                    prompt_slot='positive', negative_slot='negative')
        (folder / 'pv-mgr.json').write_text(json.dumps(spec), encoding='utf8')
        graph = {
            '1': {'class_type': 'CheckpointLoaderSimple',
                  'inputs': {'ckpt_name': 'synthetic_base.safetensors'}},
            '2': {'class_type': kind,
                  'inputs': {'model': ['1', 0], 'clip': ['1', 1], 'text': 'fixed words',
                             'loras': {'__value__': []}}},
            '3': {'class_type': 'Draw', 'inputs': {'seed': 1, 'text': '', 'negative': ''}},
            '4': {'class_type': 'SaveImage', 'inputs': {'images': ['3', 0], 'filename_prefix': 'bridge_tmp'}},
        }
        (folder / 'pv-mgr.api.json').write_text(json.dumps(graph), encoding='utf8')
        self.api.api.object_info[kind] = {
            'input': {'required': {'model': ['MODEL'], 'clip': ['CLIP'], 'text': ['STRING']},
                      'optional': {'loras': ['STRING']}},
            'output': ['MODEL', 'CLIP'], 'output_node': False,
        }

    def test_style_groups_map_to_real_manager_field_and_metadata(self):
        self.add_manager_workflow()
        ref = {'scope': 'library1', 'recipe_id': 'r-group', 'version': 'v2'}
        provider, _ = self.style_provider({('r-group', 'v2'): {
            'snapshot': GROUP_SNAPSHOT, 'title': '分组画风', 'hasPreview': False}})
        targets = [{'kind': 'style', 'recipe': ref}]
        params = self.style_params()
        with patch.object(plugins, 'call_capability', side_effect=provider):
            plan = self.plan(targets, params=params, workflow='pv-mgr')
            self.assertEqual(len(plan['items']), 1, plan['items'])
            self.assertEqual(plan['items'][0]['title'], '分组画风')
            self.assertIn('ink wash, soft brush', plan['items'][0]['positive'])
            self.submit(targets, token=plan['token'], operation_id='pv-mgr-chain',
                        params=params, workflow='pv-mgr')
            final = self.drive('pv-mgr-chain')
        self.assertTrue(final['finished'])
        row = self.api.rows['p1']
        loras_input = row[2]['2']['inputs']['loras']
        self.assertEqual(set(loras_input), {'__value__'})
        mapped = loras_input['__value__']
        self.assertEqual([item['name'] for item in mapped],
                         ['ink_style.safetensors', 'paper_grain.safetensors'])
        # LoraManager serialises stack weights as decimal strings in the graph.
        self.assertEqual(float(mapped[0]['strength']), 0.8)
        self.assertEqual(float(mapped[0]['clipStrength']), 0.6)
        self.assertIs(mapped[0]['active'], True)
        self.assertIs(mapped[1]['active'], False)
        listed = self.listed(targets)
        work = listed['albums'][0]['images'][0]['workRef']
        meta = self.call({'action': 'metadata', 'workRef': work, 'full': False})
        style = meta['style']
        self.assertEqual(style['name'], '分组画风')
        self.assertEqual(style['words'], 'ink wash, soft brush')
        self.assertTrue(all(set(row) == {'stage', 'name', 'strength', 'clipStrength', 'active'}
                            for row in style['loras']))
        loras = {row['name']: row for row in style['loras']}
        self.assertEqual(loras['ink_style.safetensors']['strength'], 0.8)
        self.assertEqual(loras['ink_style.safetensors']['clipStrength'], 0.6)
        self.assertIsInstance(loras['ink_style.safetensors']['strength'], float)
        self.assertIsInstance(loras['ink_style.safetensors']['clipStrength'], float)
        self.assertIs(loras['ink_style.safetensors']['active'], True)
        self.assertIs(loras['paper_grain.safetensors']['active'], False)
        self.assertEqual(loras['paper_grain.safetensors']['strength'], 0.4)
        self.assertEqual(loras['paper_grain.safetensors']['clipStrength'], 0.4)
        # The declared group key is kept as the stage name in the stored metadata.
        self.assertEqual(loras['ink_style.safetensors']['stage'], 'base')
        self.assertEqual(loras['paper_grain.safetensors']['stage'], 'base')

    def test_style_groups_without_unique_slot_mapping_are_rejected(self):
        self.add_manager_workflow()
        ref = {'scope': 'library1', 'recipe_id': 'r-two-stage', 'version': 'v1'}
        snap = dict(GROUP_SNAPSHOT, groups=[
            GROUP_SNAPSHOT['groups'][0],
            {'stage': 'detail', 'active': True, 'loras': [
                {'name': 'paper_grain.safetensors', 'version': '1.0', 'active': True,
                 'model_weight': 0.3, 'clip_weight': 0.3}]},
        ])
        provider, _ = self.style_provider({('r-two-stage', 'v1'): {
            'snapshot': snap, 'title': '多阶段画风', 'hasPreview': False}})
        with patch.object(plugins, 'call_capability', side_effect=provider):
            with self.assertRaises(CliError) as caught:
                self.plan([{'kind': 'style', 'recipe': ref}], params=self.style_params(), workflow='pv-mgr')
        self.assertIn('画风分组与当前工作流无法唯一匹配', str(caught.exception))
        self.assertEqual(self.api.prompt_calls, [])

    # ------------------------------------------------- wardrobe layouts/shares

    def resave(self, mutate):
        state = self.store.state()
        doc = state['doc']
        mutate(doc)
        self.rev = self.store.save({'rev': state['rev'], 'doc': doc, 'label': '合成改版'})['rev']
        return doc

    def test_shared_wardrobe_link_override_and_independent_copy_are_resolved(self):
        def mutate(doc):
            doc['sharedWardrobe'] = {'sets': [dict(
                layer('set-pub', '公共礼服', positive='public gown', negative='public neg'),
                views=[layer('view-pub', '正面', positive='public front')], styles=[])]}
            actors = {row['id']: row for row in doc['characters']}
            actors['oc-a']['sharedWardrobe'] = {'links': [{
                'setId': 'set-pub',
                'override': {'mode': 'append', 'positive': 'actor a badge', 'negative': ''},
            }]}
            actors['oc-d']['sharedWardrobe'] = {'sets': [dict(
                layer('set-pub-copy', '公共礼服副本', positive='copied gown words'),
                views=[layer('view-pub-copy', '正面', positive='copied front')], styles=[])]}
        self.resave(mutate)
        targets = [
            {'kind': 'wardrobe', 'actorId': 'oc-a',
             'look': {'setId': 'set-pub', 'viewId': 'view-pub', 'scope': 'shared'}},
            {'kind': 'wardrobe', 'actorId': 'oc-d',
             'look': {'setId': 'set-pub-copy', 'viewId': 'view-pub-copy', 'scope': 'shared'}},
        ]
        plan = self.plan(targets)
        self.assertEqual(len(plan['items']), 2, plan['items'])
        linked, copied = plan['items']
        for needle in ('阿尔法', 'public gown', 'public front', 'actor a badge'):
            self.assertIn(needle, linked['positive'])
        self.assertIn('public neg', linked['negative'])
        self.assertNotIn('copied gown words', linked['positive'])
        self.assertEqual(linked['source']['look']['scope'], 'shared')
        for needle in ('德尔塔', 'copied gown words', 'copied front'):
            self.assertIn(needle, copied['positive'])
        self.assertNotIn('public gown', copied['positive'])
        self.assertNotIn('actor a badge', copied['positive'])
        # A shared target the actor has not linked is rejected, not guessed from another actor.
        with self.assertRaises(CliError) as caught:
            self.plan([{'kind': 'wardrobe', 'actorId': 'oc-b',
                        'look': {'setId': 'set-pub', 'viewId': 'view-pub', 'scope': 'shared'}}])
        self.assertIn('尚未关联该公共服装', str(caught.exception))

    def test_preset_expression_variants_and_layer_modes_reach_prompt(self):
        def mutate(doc):
            doc['expressions'] = [{'id': 'face-smile', 'title': '微笑', 'text': 'gentle smile'}]
            actors = {row['id']: row for row in doc['characters']}
            set_b1 = actors['oc-b']['wardrobe']['sets'][0]
            set_b1['mode'] = 'replace'
            set_b1['negative'] = 'old negative'
            set_b1['views'][0]['mode'] = 'inherit'
            set_b1['views'][0]['positive'] = 'ignored view words'
            actors['oc-b']['wardrobe']['preset'] = {
                'setId': 'set-b1', 'viewId': 'view-b1', 'expressionId': 'face-smile', 'hair': 'long hair'}
        self.resave(mutate)
        plan = self.plan([LOOK_B, {'kind': 'character', 'actorId': 'oc-b'}])
        self.assertEqual(len(plan['items']), 2, plan['items'])
        look_item, actor_item = plan['items']
        for item in (look_item, actor_item):
            for needle in ('贝塔', 'red dress', 'long hair', 'gentle smile'):
                self.assertIn(needle, item['positive'])
            self.assertNotIn('ignored view words', item['positive'])
            self.assertEqual(item['negative'], 'old negative')

    # ------------------------------------------------- cancel/retry/recollect

    def test_cancel_submitted_item_and_retry_cancelled(self):
        targets = [LOOK_D]
        plan = self.plan(targets)
        operation = 'pv-cancel-submitted'
        summary = self.submit(targets, token=plan['token'], operation_id=operation)
        job_id = summary['items'][0]['job_id']
        batch_ledger.recover()
        self.assertEqual([r[1] for r in self.api.pending], ['p1'])
        cancelled = batch_ledger.cancel(operation, job_id=job_id)
        self.assertEqual(cancelled['items'][0]['status'], 'cancelled')
        self.assertEqual(cancelled['items'][0]['prompt_id'], 'p1')
        self.assertEqual(self.api.pending, [])
        self.assertEqual(len(self.api.prompt_calls), 1)
        listed = self.listed(targets)
        self.assertEqual(listed['albums'][0]['images'], [])
        self.assertEqual(listed['batches'][0]['items'][0]['preview_status'], 'cancelled')
        retry = {'action': 'retry', 'job_id': job_id, 'operation_id': 'pv-cancel-retry', 'confirm': True}
        retried = self.call(retry)
        self.assertEqual(retried['operation_id'], 'pv-cancel-retry')
        self.assertNotEqual(retried['items'][0]['job_id'], job_id)
        final = self.drive('pv-cancel-retry')
        self.assertTrue(final['finished'])
        self.assertEqual(len(self.api.prompt_calls), 2)
        album = self.listed(targets)['albums'][0]
        self.assertEqual(len(album['images']), 1)
        self.assertEqual(album['images'][0]['workRef']['work_id'], retried['items'][0]['job_id'] + ':0')

    def test_collection_failure_is_retried_without_regenerating(self):
        targets = [LOOK_D]
        plan = self.plan(targets)
        operation = 'pv-collect-fail'
        summary = self.submit(targets, token=plan['token'], operation_id=operation)
        job_id = summary['items'][0]['job_id']
        batch_ledger.recover()
        self.assertEqual([r[1] for r in self.api.pending], ['p1'])
        blob = self.api.complete('p1')
        produced = self.api.api.outputs['p1']
        with self.api.lock:
            saved = self.api.files.pop(produced['filename'])
        self.assertEqual(saved, blob)
        batch_ledger.recover()
        failed = self.listed(targets)
        self.assertEqual(failed['albums'][0]['images'], [])
        item = failed['batches'][0]['items'][0]
        self.assertEqual(item['status'], 'completed')
        self.assertEqual(item['preview_status'], 'error')
        self.assertEqual(item['preview_error'], 'comfy_http_error')
        self.assertEqual(len(self.api.prompt_calls), 1)
        # The upstream output becomes readable again; retry only re-collects it.
        with self.api.lock:
            self.api.files[produced['filename']] = saved
        recollected = self.call({'action': 'retry', 'job_id': job_id,
                                 'operation_id': 'pv-collect-recollect', 'confirm': True})
        self.assertEqual(recollected['operation_id'], operation)
        # Repeating the same retry request is idempotent while the work is pending collection.
        again = self.call({'action': 'retry', 'job_id': job_id,
                           'operation_id': 'pv-collect-recollect', 'confirm': True})
        self.assertEqual(again['operation_id'], operation)
        batch_ledger.recover()
        self.assertEqual(len(self.api.prompt_calls), 1, 'collection retry regenerated the image')
        listed = self.listed(targets)
        self.assertEqual(len(listed['albums'][0]['images']), 1)
        item = listed['batches'][0]['items'][0]
        self.assertEqual(item['preview_status'], 'done')
        self.assertIsNone(item['preview_error'])
        self.assertEqual(item['cleanup'], 'done')
        self.assertEqual(listed['albums'][0]['images'][0]['workRef']['work_id'], job_id + ':0')
        self.assertFalse((Path(config.output_dir()) / produced['subfolder'] / produced['filename']).exists())
        # After collection finishes, the same retry ID still queries the collected result.
        queried = self.call({'action': 'retry', 'job_id': job_id,
                             'operation_id': 'pv-collect-recollect', 'confirm': True})
        self.assertEqual(queried['operation_id'], operation)
        self.assertEqual(queried['counts'].get('completed'), 1)
        # The same retry operation ID cannot be reused for another job.
        with self.assertRaises(CliError) as caught:
            self.call({'action': 'retry', 'job_id': 'f' * 32,
                       'operation_id': 'pv-collect-recollect', 'confirm': True})
        self.assertEqual(caught.exception.code, 'operation_conflict')

    def test_preflight_race_and_forged_entries_are_rejected(self):
        # A negative prompt mapped to a wired input must be refused before submission.
        folder = self.root / 'workflows'
        spec = json.loads((folder / 'pv.json').read_text('utf8'))
        spec['id'] = 'pv-badneg'
        spec['api_file'] = 'pv-badneg.api.json'
        (folder / 'pv-badneg.json').write_text(json.dumps(spec), encoding='utf8')
        graph = json.loads((folder / 'pv.api.json').read_text('utf8'))
        graph['3']['inputs']['negative'] = ['1', 0]
        (folder / 'pv-badneg.api.json').write_text(json.dumps(graph), encoding='utf8')
        with self.assertRaises(CliError) as caught:
            self.plan([LOOK_A], workflow='pv-badneg')
        self.assertIn('反向提示词输入已变化或已连线', str(caught.exception))
        self.assertEqual(self.api.prompt_calls, [])
        # A target with no negative text does not need the negative slot.
        plan = self.plan([LOOK_B], workflow='pv-badneg')
        self.assertEqual(len(plan['items']), 1)
        # A plain batch cannot smuggle the preview purpose or preview items in.
        with self.assertRaises(CliError) as caught:
            batch_ledger.accept({'operation_id': 'pv-forged-1', 'target': 'local', 'purpose': 'preview',
                                 'items': [{'workflow': 'pv', 'params': {'seed': 1}}]})
        self.assertEqual(caught.exception.code, 'bad_param')
        with self.assertRaises(CliError) as caught:
            batch_ledger.accept({'operation_id': 'pv-forged-2', 'target': 'local',
                                 'items': [{'workflow': 'pv', 'params': {'seed': 1},
                                            'preview': {'key': 'x'}}]})
        self.assertEqual(caught.exception.code, 'bad_param')

    def test_upstream_becoming_busy_during_preflight_aborts_before_claim(self):
        targets = [LOOK_B]
        plan = self.plan(targets)
        operation = 'pv-preflight-race'
        summary = self.submit(targets, token=plan['token'], operation_id=operation)
        job_id = summary['items'][0]['job_id']
        triggered = []

        def sneak(path):
            if path == '/system_stats' and not triggered:
                triggered.append(path)
                self.api.make_busy('sneaky-foreign', running=True)

        self.api.api.on_get = sneak
        batch_ledger.recover()
        self.assertTrue(triggered, 'preflight did not check the upstream')
        self.assertEqual(self.api.prompt_calls, [])
        held = batch_ledger.get(operation)
        self.assertEqual(held['items'][0]['status'], 'accepted')
        self.assertIsNone(held['items'][0]['prompt_id'])
        self.assertEqual(self.listed(targets)['albums'][0]['images'], [])
        # Once the upstream is idle again the same accepted job is dispatched once.
        self.api.api.on_get = None
        with self.api.lock:
            self.api.api.running[:] = [r for r in self.api.running if r[1] != 'sneaky-foreign']
        batch_ledger.recover()
        self.assertEqual(len(self.api.prompt_calls), 1)
        self.assertEqual(batch_ledger.get(operation)['items'][0]['status'], 'submitted')
        final = self.drive(operation)
        self.assertTrue(final['finished'])
        self.assertEqual(len(self.api.prompt_calls), 1)
        listed = self.listed(targets)
        self.assertEqual(len(listed['albums'][0]['images']), 1)
        self.assertEqual(listed['albums'][0]['images'][0]['workRef']['work_id'], job_id + ':0')

    # ------------------------------------------------------------ HTTP entry

    def test_creative_studio_plugin_registers_guarded_preview_routes(self):
        ctx, entry = plugins._prepare(ROOT / 'plugins' / 'creative_studio')
        plugins._setup_local(ctx, entry)
        self.addCleanup(plugins._drop_package, ctx._package)
        with patch.object(plugins, 'discover', return_value=[ctx]):
            routes = {(method, path): handler for method, path, handler in plugins.all_routes()}
            previews_route = routes.get(('POST', '/api/creative_studio/previews'))
            file_route = routes.get(('GET', '/api/creative_studio/preview-file'))
            self.assertIsNotNone(previews_route)
            self.assertIsNotNone(file_route)
            plan = plugins.call_route(previews_route, {}, dict(self.body([LOOK_B]), action='plan'))
            self.assertEqual(len(plan['items']), 1)
            self.run_preview([LOOK_D], 'pv-route-run')
            work = self.listed([LOOK_D])['albums'][0]['images'][0]['workRef']
            query = {'work_id': [work['work_id']], 'role': ['formal_preview'], 'sha256': [work['sha256']]}
            status, headers, raw = plugins.call_route(file_route, query)
            self.assertEqual(status, 200)
            self.assertEqual(headers['Content-Type'], 'image/webp')
            self.assertEqual(hashlib.sha256(raw).hexdigest(), work['sha256'])
            with plugins.request_context('viewer', '127.0.0.1'):
                with self.assertRaises(CliError) as caught:
                    plugins.call_route(previews_route, {}, {'action': 'list', 'targets': [LOOK_B]})
                self.assertEqual(caught.exception.code, 'forbidden')
                with self.assertRaises(CliError) as caught:
                    plugins.call_route(file_route, query)
                self.assertEqual(caught.exception.code, 'forbidden')

    # -------------------------------------------- real intake recipe provider

    def test_real_intake_recipe_candidates_integration(self):
        """Exercise the real intake capability, not only a test double."""
        tests_dir = str(ROOT / 'tests')
        if tests_dir not in sys.path:
            sys.path.insert(0, tests_dir)
        import test_recipes
        from intake_core import resources as intake_resources
        lib = test_recipes.Recipes()
        self.addCleanup(lib.doCleanups)
        lib.setUp()
        lib.page()
        snapshot = {
            'model': 'synthetic_base.safetensors', 'model_version': 'v1',
            'style_words': 'ink wash, soft brush', 'negative': 'blurry, watermark',
            'workflow': 'pv', 'params': {'seed': 7},
        }
        ref = lib.create('水墨画风', snapshot)
        provider = plugins.PluginContext('intake', ROOT / 'plugins' / 'intake', {})
        intake_resources.routes(provider)
        with patch.object(plugins, 'discover', return_value=[provider]):
            got = plugins.call_capability('recipe.candidates', {'preview_recipes': [ref]}, plugin='intake')
            rows = got['result']['items']
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]['recipe'], ref)
            self.assertEqual(rows[0]['title'], '水墨画风')
            self.assertEqual(rows[0]['snapshot']['style_words'], 'ink wash, soft brush')
            self.assertIs(rows[0]['hasPreview'], False)
            targets = [{'kind': 'style', 'recipe': ref}]
            params = self.style_params()
            plan = self.plan(targets, params=params)
            self.assertEqual(len(plan['items']), 1, plan['items'])
            self.assertEqual(plan['items'][0]['title'], '水墨画风')
            self.assertIn('ink wash, soft brush', plan['items'][0]['positive'])
            self.assertIn('blurry, watermark', plan['items'][0]['negative'])
            # A linked preview image marks the recipe existing through same-transaction edges.
            image = lib.image(3)
            lib.page()  # importing an asset advances the library revision
            lib.post('link', recipe=ref, image=image)
            rows = plugins.call_capability('recipe.candidates', {'preview_recipes': [ref]}, plugin='intake')[
                'result']['items']
            self.assertIs(rows[0]['hasPreview'], True)
            self.assertEqual(self.plan(targets, params=params)['items'], [])
            existing = self.plan(targets, params=params, includeMissing=False, includeExisting=True)
            self.assertEqual(len(existing['items']), 1)
            self.assertIs(existing['items'][0]['existing'], True)
            # A missing recipe version is reported instead of silently dropped.
            gone = dict(ref, version='missing-version')
            with self.assertRaises(CliError) as caught:
                self.plan([{'kind': 'style', 'recipe': gone}], params=params)
            self.assertEqual(caught.exception.code, 'asset_conflict')

    # ------------------------------------------- light metadata & staged graph

    def add_two_stage_workflow(self):
        """A MOSS -> K2 graph: two sampler branches, two SaveImage outputs, virtual groups."""
        folder = self.root / 'workflows'
        lora_names = self.api.api.object_info['LoraLoader']['input']['required']['lora_name'][0]
        lora_names.extend(['moss_lora.safetensors', 'k2_lora.safetensors'])
        self.api.api.object_info.update({
            'UNETLoader': {
                'input': {'required': {'unet_name': [['moss_base.safetensors', 'k2_base.safetensors']],
                                       'weight_dtype': [['default']]}},
                'output': ['MODEL'], 'output_node': False},
            'CLIPLoader': {
                'input': {'required': {'clip_name': [['synthetic_clip.safetensors']]}},
                'output': ['CLIP'], 'output_node': False},
            'CLIPTextEncode': {
                'input': {'required': {'clip': ['CLIP'], 'text': ['STRING']}},
                'output': ['CONDITIONING'], 'output_node': False},
            'KSampler': {
                'input': {'required': {
                    'model': ['MODEL'], 'seed': ['INT', {'default': 1, 'min': 0, 'max': 2**32}],
                    'steps': ['INT', {'default': 20, 'min': 1, 'max': 200}],
                    'cfg': ['FLOAT', {'default': 7.0, 'min': 0.0, 'max': 100.0}],
                    'sampler_name': [['euler']], 'scheduler': [['normal']],
                    'positive': ['CONDITIONING'], 'negative': ['CONDITIONING'], 'latent_image': ['LATENT']}},
                'output': ['LATENT'], 'output_node': False},
            'EmptyLatentImage': {
                'input': {'required': {
                    'width': ['INT', {'default': 512, 'min': 16, 'max': 8192}],
                    'height': ['INT', {'default': 512, 'min': 16, 'max': 8192}],
                    'batch_size': ['INT', {'default': 1, 'min': 1, 'max': 64}]}},
                'output': ['LATENT'], 'output_node': False},
            'PromptText': {
                'input': {'required': {'positive': ['STRING'], 'negative': ['STRING']}},
                'output': [], 'output_node': False},
        })
        fields = [
            {'key': 'positive', 'type': 'text', 'node': '10', 'input': 'positive'},
            {'key': 'negative', 'type': 'text', 'node': '10', 'input': 'negative'},
            {'key': 'seed', 'type': 'seed', 'node': '11', 'input': 'seed'},
            {'key': 'moss_unet', 'type': 'text', 'node': '21', 'input': 'unet_name'},
            {'key': 'k2_unet', 'type': 'text', 'node': '31', 'input': 'unet_name'},
            {'key': 'batch_size', 'type': 'int', 'node': '50', 'input': 'batch_size'},
        ]
        spec = dict(id='pv-two', api_file='pv-two.api.json', fields=fields,
                    defaults={'positive': '', 'negative': '', 'seed': 1,
                              'moss_unet': 'moss_base.safetensors', 'k2_unet': 'k2_base.safetensors',
                              'batch_size': 1},
                    prompt_slot='positive', negative_slot='negative')
        (folder / 'pv-two.json').write_text(json.dumps(spec), encoding='utf8')
        graph = {
            '10': {'class_type': 'PromptText', 'inputs': {'positive': '', 'negative': ''}},
            '11': {'class_type': 'KSampler',
                   'inputs': {'model': ['21', 0], 'seed': 1, 'steps': 20, 'cfg': 7.0,
                              'sampler_name': 'euler', 'scheduler': 'normal',
                              'positive': ['40', 0], 'negative': ['40', 1], 'latent_image': ['50', 0]}},
            '12': {'class_type': 'KSampler',
                   'inputs': {'model': ['31', 0], 'seed': 1, 'steps': 10, 'cfg': 5.0,
                              'sampler_name': 'euler', 'scheduler': 'normal',
                              'positive': ['42', 0], 'negative': ['42', 1], 'latent_image': ['11', 0]}},
            '14': {'class_type': 'SaveImage', 'inputs': {'images': ['11', 0], 'filename_prefix': 'bridge_tmp'}},
            '15': {'class_type': 'SaveImage', 'inputs': {'images': ['12', 0], 'filename_prefix': 'bridge_tmp'}},
            '21': {'class_type': 'UNETLoader', '_meta': {'title': 'MOSS/基础底模'},
                   'inputs': {'unet_name': 'moss_base.safetensors', 'weight_dtype': 'default'}},
            '31': {'class_type': 'UNETLoader', '_meta': {'title': 'K2/精修底模'},
                   'inputs': {'unet_name': 'k2_base.safetensors', 'weight_dtype': 'default'}},
            '40': {'class_type': 'CLIPTextEncode', 'inputs': {'clip': ['60', 0], 'text': 'moss text'}},
            '42': {'class_type': 'CLIPTextEncode', 'inputs': {'clip': ['61', 0], 'text': 'k2 text'}},
            '50': {'class_type': 'EmptyLatentImage', 'inputs': {'width': 512, 'height': 512, 'batch_size': 1}},
            '60': {'class_type': 'CLIPLoader', 'inputs': {'clip_name': 'synthetic_clip.safetensors'}},
            '61': {'class_type': 'CLIPLoader', 'inputs': {'clip_name': 'synthetic_clip.safetensors'}},
        }
        (folder / 'pv-two.api.json').write_text(json.dumps(graph), encoding='utf8')

    def test_two_stage_virtual_group_mapping_multi_output_metadata_and_shallow_read(self):
        self.add_two_stage_workflow()
        ref = {'scope': 'library1', 'recipe_id': 'r-stages', 'version': 'v3'}
        snapshot = dict(STYLE_SNAPSHOT, model='unknown', model_version='', groups=[
            {'stage': 'moss', 'active': True, 'loras': [
                {'name': 'moss_lora.safetensors', 'version': '1', 'active': True,
                 'model_weight': 0.7, 'clip_weight': 0.5}]},
            {'stage': 'k2', 'active': True, 'loras': [
                {'name': 'k2_lora.safetensors', 'version': '1', 'active': True,
                 'model_weight': 0.35, 'clip_weight': 0.25}]},
        ])
        provider, _ = self.style_provider({('r-stages', 'v3'): {
            'snapshot': snapshot, 'title': '两段画风', 'hasPreview': False}})
        targets = [{'kind': 'style', 'recipe': ref}]
        params = {'seed': 9, 'positive': 'stage study', 'batch_size': 4}
        with patch.object(plugins, 'call_capability', side_effect=provider):
            plan = self.plan(targets, params=params, workflow='pv-two')
            self.assertEqual(len(plan['items']), 1, plan['items'])
            operation = 'pv-two-stage-chain'
            self.submit(targets, token=plan['token'], operation_id=operation,
                        params=params, workflow='pv-two')
        batch_ledger.recover()
        self.assertEqual([r[1] for r in self.api.pending], ['p1'])
        row = self.api.rows['p1']
        graph = row[2]
        # batch_size is forced to one for preview jobs.
        self.assertEqual(graph['50']['inputs']['batch_size'], 1)
        # Two virtual studio group slots were inserted: MOSS on branch one, K2 on branch two.
        self.assertIn('bs_lora_0_0', graph)
        self.assertIn('bs_lora_1_0', graph)
        self.assertEqual(graph['bs_lora_0_0']['inputs']['lora_name'], 'moss_lora.safetensors')
        self.assertEqual(graph['bs_lora_0_0']['inputs']['strength_model'], 0.7)
        self.assertEqual(graph['bs_lora_0_0']['inputs']['strength_clip'], 0.5)
        self.assertEqual(graph['bs_lora_1_0']['inputs']['lora_name'], 'k2_lora.safetensors')
        self.assertEqual(graph['bs_lora_1_0']['inputs']['strength_model'], 0.35)
        self.assertEqual(graph['11']['inputs']['model'], ['bs_lora_0_0', 0])
        self.assertEqual(graph['12']['inputs']['model'], ['bs_lora_1_0', 0])
        self.assertEqual(graph['40']['inputs']['clip'], ['bs_lora_0_0', 1])
        self.assertEqual(graph['42']['inputs']['clip'], ['bs_lora_1_0', 1])
        # Two SaveImage outputs produce two immutable works for the same job, 0-based indices.
        self.api.complete_multi('p1', [
            ('14', make_png(color=(200, 60, 60), size=(64, 64))),
            ('15', make_png(color=(60, 60, 200), size=(80, 48))),
        ])
        batch_ledger.recover()
        final = batch_ledger.get(operation)
        self.assertTrue(final['finished'])
        self.assertEqual(final['counts'].get('completed'), 1)
        job_id = final['items'][0]['job_id']
        self.assertEqual(len(final['items'][0]['outputs']), 2)
        listed = self.listed(targets)
        images = listed['albums'][0]['images']
        self.assertEqual([image['workRef']['work_id'] for image in images],
                         [job_id + ':0', job_id + ':1'])
        self.assertEqual([(image['width'], image['height']) for image in images], [(64, 64), (80, 48)])
        work0, work1 = images[0]['workRef'], images[1]['workRef']
        # Light metadata reads the stored per-work snapshot and never opens the work record.
        with patch.object(preview_files.studio_works, 'read_work',
                          side_effect=AssertionError('light metadata must not read the work record')):
            meta0 = self.call({'action': 'metadata', 'workRef': work0, 'full': False})
            meta1 = self.call({'action': 'metadata', 'workRef': work1, 'full': False})
        self.assertEqual(meta0['style']['name'], '两段画风')
        # First output depends only on the MOSS branch.
        self.assertEqual(meta0['style']['models'], [{'stage': 'moss', 'name': 'moss_base.safetensors'}])
        self.assertEqual([(r['stage'], r['name'], r['strength'], r['clipStrength'], r['active'])
                          for r in meta0['style']['loras']],
                         [('moss', 'moss_lora.safetensors', 0.7, 0.5, True)])
        # Final output depends on MOSS and K2; each carries its own stage label.
        # Order of stage traversal is not fixed; compare by stage identity.
        models1 = [(r['stage'], r['name']) for r in meta1['style']['models']]
        self.assertEqual(len(models1), 2)
        self.assertEqual(set(models1), {('moss', 'moss_base.safetensors'), ('k2', 'k2_base.safetensors')})
        loras1 = {r['stage']: (r['name'], r['strength'], r['clipStrength'], r['active'])
                  for r in meta1['style']['loras']}
        self.assertEqual(loras1, {
            'moss': ('moss_lora.safetensors', 0.7, 0.5, True),
            'k2': ('k2_lora.safetensors', 0.35, 0.25, True),
        })
        for row in meta0['style']['loras'] + meta1['style']['loras']:
            self.assertIsInstance(row['strength'], float)
            self.assertIsInstance(row['clipStrength'], float)
        # Full read still exposes the complete frozen execution graph and parameters on demand.
        full0 = self.call({'action': 'metadata', 'workRef': work0, 'full': True})
        self.assertEqual(full0['params']['batch_size'], 1)
        self.assertEqual(full0['graph']['11']['inputs']['model'], ['bs_lora_0_0', 0])
        self.assertEqual(full0['outputs'], final['items'][0]['outputs'])
        # Both temporary outputs were reclaimed; both immutable formal previews remain.
        for work in (work0, work1):
            self.assertTrue(self.delete_formal(work['sha256']).is_file())
        for produced in self.api.api.outputs['p1']:
            path = Path(config.output_dir()) / produced['subfolder'] / produced['filename']
            self.assertFalse(path.exists(), path)

    # --------------------------------------------------- saved workRef checks

    def test_saved_preview_workref_is_verified_against_ledger(self):
        self.run_preview([LOOK_B], 'pv-workref-run')
        work = self.listed([LOOK_B])['albums'][0]['images'][0]['workRef']
        # Remove the album reference so only the saved project can mark the target as existing.
        self.call({'action': 'remove', 'workRef': work})
        self.assertEqual(self.listed([LOOK_B])['albums'][0]['images'], [])
        state = self.store.state()
        doc = state['doc']
        actors = {row['id']: row for row in doc['characters']}
        actors['oc-b']['wardrobe']['sets'][0]['views'][0]['previews'] = [
            {'id': 'pv-workref-saved', 'workRef': work}]
        saved = self.store.save({'rev': state['rev'], 'doc': doc, 'label': '保存正式预览引用'})
        self.assertGreater(saved['rev'], state['rev'])
        reopened = ws.Store(self.store.base).state()
        actors = {row['id']: row for row in reopened['doc']['characters']}
        self.assertEqual(actors['oc-b']['wardrobe']['sets'][0]['views'][0]['previews'],
                         [{'id': 'pv-workref-saved', 'workRef': work}])
        self.rev = reopened['rev']
        # The saved workRef marks the look as existing even without an album image.
        default = self.plan([LOOK_B])
        self.assertEqual(default['items'], [])
        existing = self.plan([LOOK_B], includeMissing=False, includeExisting=True)
        self.assertEqual(len(existing['items']), 1)
        self.assertIs(existing['items'][0]['existing'], True)
        # Unknown digest, mismatched sha and malformed references are rejected without saving.
        before = self.store.state()
        fake = {'work_id': '0' * 32 + ':0', 'role': 'formal_preview', 'sha256': '0' * 64}
        bad_sha = dict(work, sha256='0' * 64)
        bad_role = dict(work, role='original')
        bad_format = dict(work, work_id='short:0')
        for index, ref in enumerate((fake, bad_sha, bad_role, bad_format)):
            variant = json.loads(json.dumps(doc))
            actor = next(row for row in variant['characters'] if row['id'] == 'oc-b')
            actor['wardrobe']['sets'][0]['views'][0]['previews'] = [
                {'id': 'pv-bad-%d' % index, 'workRef': ref}]
            with self.assertRaises(CliError):
                self.store.save({'rev': before['rev'], 'doc': variant, 'label': '坏引用'})
            self.assertEqual(self.store.state()['rev'], before['rev'])
            self.assertEqual(self.store.state()['doc'], before['doc'])

    def test_character_package_round_trips_a_real_shared_preview_through_routes(self):
        self.run_preview([LOOK_B], 'pv-role-package')
        work = self.listed([LOOK_B])['albums'][0]['images'][0]['workRef']
        state = self.store.state()
        doc = deepcopy(state['doc'])
        actor = next(row for row in doc['characters'] if row['id'] == 'oc-b')
        actor['wardrobe']['sets'][0]['views'][0]['previews'] = [
            {'id': 'pv-role-package', 'workRef': work},
        ]
        saved = self.store.save({
            'rev': state['rev'], 'doc': doc, 'label': '保存角色包共享预览',
        })
        self.rev = saved['rev']

        ctx, entry = plugins._prepare(ROOT / 'plugins' / 'creative_studio')
        plugins._setup_local(ctx, entry)
        self.addCleanup(plugins._drop_package, ctx._package)
        with patch.object(plugins, 'discover', return_value=[ctx]):
            routes = {(method, path): handler for method, path, handler in plugins.all_routes()}
            export_route = routes[('POST', '/api/creative_studio/character-export')]
            import_route = routes[('POST', '/api/creative_studio/character-import')]
            file_route = routes[('GET', '/api/creative_studio/preview-file')]
            package = plugins.call_route(
                export_route, {}, {'id': 'oc-b', 'rev': self.rev})
            photo = (package['character']['wardrobe']['sets'][0]['views'][0]
                     ['previews'][0])
            self.assertEqual(photo['workRef'], work)
            self.assertEqual(package['assets'], [])

            query = {'work_id': [work['work_id']],
                     'role': ['formal_preview'], 'sha256': [work['sha256']]}
            status, headers, raw = plugins.call_route(file_route, query)
            self.assertEqual(status, 200)
            self.assertEqual(headers['Content-Type'], 'image/webp')
            self.assertEqual(hashlib.sha256(raw).hexdigest(), work['sha256'])

            digest = hashlib.sha256(raw).hexdigest()
            asset_path = 'previews/' + digest + '.webp'
            photo.pop('workRef')
            photo['asset'] = asset_path
            package['assets'] = [{
                'path': asset_path, 'type': 'image/webp', 'size': len(raw),
                'sha256': digest,
                'data': base64.b64encode(raw).decode('ascii'),
            }]
            preflight = plugins.call_route(
                import_route, {}, {'package': package, 'rev': self.rev, 'confirm': False})
            self.assertEqual(preflight['rev'], self.rev)
            self.assertEqual(preflight['report']['missing'], [])
            imported = plugins.call_route(
                import_route, {}, {'package': package, 'rev': self.rev, 'confirm': True})

        self.assertEqual(imported['rev'], self.rev + 1)
        self.assertNotEqual(imported['character']['id'], 'oc-b')
        copied = (imported['character']['wardrobe']['sets'][0]['views'][0]
                  ['previews'][0])
        self.assertNotIn('workRef', copied)
        self.assertEqual(copied['image'],
                         'data:image/webp;base64,' + base64.b64encode(raw).decode('ascii'))
        original = next(row for row in self.store.state()['doc']['characters']
                        if row['id'] == 'oc-b')
        self.assertEqual(original['wardrobe']['sets'][0]['views'][0]['previews'][0]['workRef'],
                         work)

    # ---------------------------------------------------------- permissions

    def test_preview_actions_require_local_admin(self):
        service = self.previews()
        targets = [LOOK_B]
        for context in (('viewer', '127.0.0.1'), ('admin', '192.0.2.1'), (None, None)):
            with plugins.request_context(*context):
                for body in ({'action': 'list', 'targets': targets},
                             {'action': 'plan'}, {'action': 'metadata', 'workRef': {}},
                             {'action': 'pin', 'workRef': {}}):
                    with self.subTest(context=context, action=body['action']):
                        with self.assertRaises(CliError) as caught:
                            service.execute(body)
                        self.assertEqual(caught.exception.code, 'forbidden')


if __name__ == '__main__':
    unittest.main()
