"""Real loopback HTTP session checks for the streaming recent-gallery route."""
from __future__ import annotations

from contextlib import ExitStack
import http.client
import importlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
LOCAL = '127.0.0.1'


def serve(stack, server):
    thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
    thread.start()
    stack.callback(server.server_close)
    stack.callback(thread.join, 3)
    stack.callback(server.shutdown)


class RecentHTTP(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if 'agentbridge.config' in sys.modules or 'server' in sys.modules:
            raise RuntimeError('Run this suite in a fresh process, before host configuration is imported')
        stack = ExitStack()
        cls.addClassCleanup(stack.close)
        base = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=ROOT.parent, prefix='gallery-recent-http-')))
        cls.base = base
        app, home = base / 'app', base / 'home'
        cls.output = base / 'output'
        for directory in (app / 'plugins', home, cls.output, base / 'input'):
            directory.mkdir(parents=True, exist_ok=True)
        shutil.copytree(ROOT / 'plugins' / 'gallery', app / 'plugins' / 'gallery')
        stack.enter_context(patch.dict(os.environ))
        for key in tuple(os.environ):
            if (key.upper().startswith(('AGENT_BRIDGE_', 'INTAKE_', 'EXTRACTOR_', 'TAG_LIBRARY_',
                                        'PREVIZ_', 'COMFY'))
                    or key.upper().endswith('_PROXY')):
                del os.environ[key]
        for key in ('TMP', 'TEMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'):
            os.environ[key] = str(home)
        os.environ.update(AGENT_BRIDGE_ROOT=str(app), AGENT_BRIDGE_HOME=str(home), NO_PROXY='*')
        stack.enter_context(patch.object(tempfile, 'tempdir', str(home)))
        (home / 'config.json').write_text(json.dumps({
            'output_dir': str(cls.output), 'input_dir': str(base / 'input'),
            'comfy_url': 'http://127.0.0.1:8188', 'local_auto_login': False,
        }), encoding='utf-8')
        stack.enter_context(patch.object(sys, 'path', [str(ROOT / 'web'), str(ROOT / 'py'), *sys.path]))
        import server
        from agentbridge import config, plugins
        if config.ROOT != app or config.data_root() != home or config.CONFIG_PATH != home / 'config.json':
            raise RuntimeError('Unexpected host roots')
        cls.config = config
        cls.plugins = plugins
        cls.login_keys = {secrets.token_hex(24): role for role in ('admin', 'viewer')}

        class Handler(server.Handler):
            tokens = cls.login_keys

        class TrackedServer(server.BoundedThreadingHTTPServer):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self._active_handlers = 0
                self._idle = threading.Condition()

            def process_request_thread(self, request, client_address):
                with self._idle:
                    self._active_handlers += 1
                try:
                    super().process_request_thread(request, client_address)
                finally:
                    with self._idle:
                        self._active_handlers -= 1
                        if not self._active_handlers:
                            self._idle.notify_all()

            def wait_idle(self, timeout):
                deadline = time.monotonic() + timeout
                with self._idle:
                    while self._active_handlers:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            return False
                        self._idle.wait(remaining)
                return True

        cls.host = TrackedServer((LOCAL, 0), Handler)
        serve(stack, cls.host)
        cls.addClassCleanup(cls.host.wait_idle, 10)
        cls.origin = f'http://{LOCAL}:{cls.host.server_port}'
        allowed = {cls.host.server_address}
        original_connect = socket.socket.connect

        def local_only(sock, address):
            if address not in allowed:
                raise AssertionError('Connection outside this fixture')
            return original_connect(sock, address)

        stack.enter_context(patch.object(socket.socket, 'connect', local_only))
        installed = {ctx.plugin_id: ctx for ctx in plugins.discover()}
        if plugins.errors() or 'gallery' not in installed:
            raise RuntimeError(plugins.errors())
        cls.routes = {(method, path): handler for method, path, handler in plugins.all_routes()
                      if path.startswith('/api/gallery/')}
        cls.shelf = sys.modules[cls.routes['GET', '/api/gallery/list'].__module__]
        cls.folders = cls.shelf.folders
        cls.recent = importlib.import_module(cls.shelf.__package__ + '.recent')

    @classmethod
    def login(cls, role):
        key = next(token for token, actual in cls.login_keys.items() if actual == role)
        conn = http.client.HTTPConnection(*cls.host.server_address, timeout=5)
        try:
            conn.request('POST', '/login', urlencode({'token': key}),
                         {'Origin': cls.origin, 'Content-Type': 'application/x-www-form-urlencoded'})
            with conn.getresponse() as response:
                response.read()
                cookie = response.getheader('Set-Cookie', '').split(';', 1)[0]
                if response.status != 302 or '=' not in cookie or key in cookie:
                    raise AssertionError('Expected an isolated short-lived browser session')
                return cookie
        finally:
            conn.close()

    def setUp(self):
        for child in self.output.iterdir():
            if child.is_dir():
                shutil.rmtree(child)
            else:
                child.unlink()
        shutil.rmtree(self.base / 'home' / '.state', ignore_errors=True)
        base_time = 1_700_000_000
        for index in range(12):
            path = self.output / f'f{index:02}.png'
            Image.new('RGB', (24, 24), ('teal', 'orange', 'navy')[index % 3]).save(path)
            os.utime(path, (base_time + index, base_time + index))
        self.admin = self.login('admin')
        self.admin2 = self.login('admin')
        self.viewer = self.login('viewer')
        self.instance = self.config.load()['active_instance']

    def tearDown(self):
        self.assertTrue(self.host.wait_idle(8), 'request handler did not finish before cleanup')

    def headers(self, cookie, *, origin=True, content_type='application/json', extra=None):
        values = {'Cookie': cookie, 'Sec-Fetch-Site': 'same-origin'}
        if origin:
            values['Origin'] = self.origin
        if content_type is not None:
            values['Content-Type'] = content_type
        if extra:
            values.update(extra)
        return {key: value for key, value in values.items() if value is not None}

    def request_json(self, path, body=None, *, cookie=None, headers=None, method=None):
        conn = http.client.HTTPConnection(*self.host.server_address, timeout=8)
        try:
            method = method or ('GET' if body is None else 'POST')
            payload = None if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
            conn.request(method, path, payload, headers if headers is not None else self.headers(cookie))
            with conn.getresponse() as response:
                raw = response.read()
                status = response.status
                response_headers = dict(response.getheaders())
                data = json.loads(raw.decode('utf-8'))
                return status, response_headers, data
        finally:
            conn.close()

    def stream_request(self, body, cookie):
        conn = http.client.HTTPConnection(*self.host.server_address, timeout=10)
        payload = json.dumps(body, ensure_ascii=False).encode('utf-8')
        conn.request('POST', '/api/gallery/recent', payload, self.headers(cookie))
        response = conn.getresponse()
        return conn, response

    def stream_body(self, **changes):
        body = {'scope': '', 'kind': 'image', 'offset': '0', 'limit': '6',
                'index_batch': '64', 'instance': self.instance}
        body.update(changes)
        return body

    @staticmethod
    def decode_line(raw):
        if not raw:
            return None
        return json.loads(raw.decode('utf-8'))

    def read_remaining(self, response):
        raw = response.read()
        return [json.loads(line) for line in raw.splitlines() if line.strip()]

    def test_real_session_stream_is_incremental_safe_and_old_list_stays_compatible(self):
        status, headers, sources = self.request_json('/api/gallery/sources', cookie=self.admin)
        self.assertEqual(status, 200)
        self.assertIs(sources['ok'], True)
        self.assertEqual(sources['data']['recent_stream'], 1)
        self.assertEqual(sources['data']['instance'], self.instance)
        self.assertEqual(len(sources['data']['items']), 1)

        original_scan = self.folders._scan
        paused = threading.Event()
        release = threading.Event()

        def gated_scan(*args, **kwargs):
            source = original_scan(*args, **kwargs)
            first = next(source)
            yield first
            paused.set()
            if not release.wait(10):
                raise RuntimeError('HTTP scan gate timed out')
            yield from source

        self.addCleanup(release.set)
        with patch.object(self.folders, '_scan', side_effect=gated_scan):
            conn, response = self.stream_request(self.stream_body(), self.admin)
            try:
                first_line = response.readline()
                first = self.decode_line(first_line)
                self.assertTrue(paused.wait(5), 'server did not pause inside the full scan')
                self.assertFalse(release.is_set())
                self.assertEqual(response.status, 200)
                self.assertEqual(response.headers.get_content_type(), 'application/x-ndjson')
                cache = response.headers.get('Cache-Control', '')
                self.assertIn('private', cache)
                self.assertIn('no-store', cache)
                self.assertEqual(response.headers.get('Connection'), 'close')
                self.assertIsNone(response.headers.get('Content-Length'))
                self.assertEqual(response.headers.get('X-Content-Type-Options'), 'nosniff')
                self.assertEqual(response.headers.get('Referrer-Policy'), 'no-referrer')
                self.assertIsNotNone(first)
                self.assertIs(first['ok'], True)
                self.assertTrue(first['data'].get('items'), 'first item packet must precede the final page')
                self.assertNotIn('page', first['data'])
                self.assertNotIn(str(self.base), first_line.decode('utf-8'))
                release.set()
                packets = [first] + self.read_remaining(response)
            finally:
                release.set()
                response.close()
                conn.close()

        self.assertTrue(all(packet['ok'] is True for packet in packets))
        item_packets = [packet['data'] for packet in packets if packet['data'].get('items')]
        self.assertGreaterEqual(len(item_packets), 2)
        self.assertTrue(all(packet.get('medium') in ('ssd', 'hdd', 'unknown') for packet in item_packets))
        emitted = [(item['scope'], item['relative'], item['version'])
                   for packet in item_packets for item in packet['items']]
        self.assertGreaterEqual(len(emitted), 1)
        self.assertLessEqual(len(emitted), 12, 'streamed replacement budget is 2 * limit')
        self.assertEqual(len(emitted), len(set(emitted)))
        self.assertEqual(set(packets[-1]['data']), {'page'})
        page = packets[-1]['data']['page']
        self.assertEqual((page['count'], page['offset'], page['more']), (12, 0, True))
        self.assertEqual(len(page['items']), 6)
        self.assertEqual([item['relative'] for item in page['items']],
                         [f'f{index:02}.png' for index in range(11, 5, -1)])
        self.assertNotIn(str(self.base), json.dumps(packets, ensure_ascii=False))

        status, headers, listed = self.request_json('/api/gallery/list?kind=image', cookie=self.admin)
        self.assertEqual(status, 200)
        self.assertIn('application/json', headers.get('Content-Type', ''))
        self.assertEqual(listed['data']['count'], 12)
        self.assertEqual(len(listed['data']['items']), 12)
        self.assertTrue(listed['data']['items'][0]['thumb'].startswith('/api/gallery/thumb?'))

    def test_stream_rejects_non_session_callers_and_revocation_or_disconnect_release_capacity(self):
        body = self.stream_body()
        rejected = [
            self.headers(self.viewer),
            self.headers(self.admin, origin=False),
            self.headers(self.admin, extra={'Origin':'http://example.invalid'}),
            self.headers(self.admin, extra={'Sec-Fetch-Site':'cross-site'}),
            self.headers(self.admin, content_type='text/plain'),
        ]
        for headers in rejected:
            status, _, data = self.request_json('/api/gallery/recent', body, headers=headers)
            self.assertEqual(status, 403, data)
            self.assertIs(data['ok'], False)
        status, _, data = self.request_json('/api/gallery/recent?extra=1', body,
                                            headers=self.headers(self.admin))
        self.assertEqual(status, 403)
        raw_admin = next(key for key, role in self.login_keys.items() if role == 'admin')
        cookie_name = self.admin.partition('=')[0]
        static_cookie = cookie_name + '=' + raw_admin
        status, _, data = self.request_json('/api/gallery/recent', body,
                                            headers=self.headers(static_cookie))
        self.assertEqual(status, 403)
        self.assertNotIn(raw_admin, json.dumps(data))

        original_scan = self.folders._scan
        paused = threading.Event()
        release = threading.Event()

        def gated_scan(*args, **kwargs):
            source = original_scan(*args, **kwargs)
            first = next(source)
            yield first
            paused.set()
            if not release.wait(10):
                raise RuntimeError('HTTP scan gate timed out')
            yield from source

        self.addCleanup(release.set)
        with patch.object(self.folders, '_scan', side_effect=gated_scan):
            conn, response = self.stream_request(body, self.admin)
            self.assertTrue(self.decode_line(response.readline())['data'].get('items'))
            self.assertTrue(paused.wait(5))
            status, _, logout = self.request_json(
                '/api/logout', {}, cookie=self.admin,
                headers=self.headers(self.admin))
            self.assertEqual(status, 200)
            self.assertIs(logout['data']['logged_out'], True)
            release.set()
            tail = self.read_remaining(response)
            response.close()
            conn.close()
        self.assertTrue(tail)
        self.assertIs(tail[-1]['ok'], False)
        self.assertEqual(tail[-1]['error']['code'], 'unauthorized')
        self.assertFalse(any(packet.get('ok') and 'page' in packet.get('data', {}) for packet in tail))

        replacement = self.admin2
        status, headers, packets = self.consume_stream(self.stream_body(limit='4'), replacement)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), 'application/x-ndjson')
        self.assertEqual(packets[-1]['data']['page']['count'], 12)
        self.assertEqual(len(packets[-1]['data']['page']['items']), 4)

        disconnected_pause = threading.Event()
        disconnected_release = threading.Event()
        calls = [0]

        def second_gate(*args, **kwargs):
            source = original_scan(*args, **kwargs)
            first = next(source)
            yield first
            calls[0] += 1
            if calls[0] == 1:
                disconnected_pause.set()
                if not disconnected_release.wait(10):
                    raise RuntimeError('disconnect gate timed out')
            yield from source

        self.addCleanup(disconnected_release.set)
        shutil.rmtree(self.base / 'home' / '.state', ignore_errors=True)
        with patch.object(self.folders, '_scan', side_effect=second_gate):
            first_cookie = self.login('admin')
            conn, response = self.stream_request(body, first_cookie)
            first_line = self.decode_line(response.readline())
            self.assertTrue(first_line and first_line.get('ok'))
            self.assertTrue(disconnected_pause.wait(5))
            response.close()
            conn.close()
            disconnected_release.set()
            recovery = self.login('admin')
            deadline = time.monotonic() + 4
            packets = []
            while True:
                status, headers, packets = self.consume_stream(self.stream_body(limit='4'), recovery)
                busy = packets and packets[-1].get('ok') is False and \
                    packets[-1].get('error', {}).get('code') == 'busy'
                if not busy or time.monotonic() >= deadline:
                    break
                time.sleep(0.05)
            self.assertFalse(busy, 'closed client left the stream slot occupied')
            self.assertEqual(status, 200)
            self.assertEqual(headers.get_content_type(), 'application/x-ndjson')
            self.assertEqual(packets[-1]['data']['page']['count'], 12)

    def test_auto_snapshot_expiry_during_scan_returns_fresh_http_list(self):
        query = '/api/gallery/list?kind=image&index_batch=0&limit=50'
        status, _, initial = self.request_json(query, cookie=self.admin)
        self.assertEqual(status, 200)
        old_snapshot = initial['data']['snapshot']
        with self.folders._store() as (db, _):
            expires = db.execute('SELECT expires_ns FROM gallery_snapshots WHERE snapshot_id=?',
                                 (old_snapshot,)).fetchone()[0]
        clock = {
            'now': expires - self.folders._SNAPSHOT_TTL_NS + 1_000_000_000,
            'advanced': False,
        }
        if os.name == 'nt':
            original = self.folders._windows_signature

            def scan(*args, **kwargs):
                result = original(*args, **kwargs)
                if not clock['advanced']:
                    clock['advanced'] = True
                    clock['now'] = expires + 1
                return result
            method = '_windows_signature'
        else:
            original = self.folders._tree_entries

            def scan(*args, **kwargs):
                yield from original(*args, **kwargs)
                if not clock['advanced']:
                    clock['advanced'] = True
                    clock['now'] = expires + 1
            method = '_tree_entries'

        with patch.object(self.folders.time, 'time_ns', lambda: clock['now']), \
                patch.object(self.folders, method, scan):
            status, _, result = self.request_json(query, cookie=self.admin)
        self.assertTrue(clock['advanced'])
        self.assertEqual(status, 200, result)
        self.assertIs(result['ok'], True)
        self.assertNotEqual(result['data']['snapshot'], old_snapshot)
        self.assertEqual((result['data']['count'], len(result['data']['items'])), (12, 12))

    def consume_stream(self, body, cookie):
        conn, response = self.stream_request(body, cookie)
        try:
            packets = []
            while True:
                raw = response.readline()
                if not raw:
                    break
                packets.append(json.loads(raw.decode('utf-8')))
            return response.status, response.headers, packets
        finally:
            response.close()
            conn.close()


if __name__ == '__main__':
    unittest.main()
