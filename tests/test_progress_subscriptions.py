"""Exercise the queue progress routes with simulated upstream frames."""
import importlib.util
import json
from pathlib import Path
import sys
import threading
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'py'))
from agentbridge.services import progress

spec = importlib.util.spec_from_file_location('queue_progress', ROOT / 'plugins/queue/web_api.py')
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)
web = types.SimpleNamespace(first=lambda q, k: q.get(k, [''])[0],
                            ok=lambda data: (200, {}, data),
                            err=lambda code, message, status=400: (status, {}, code))
A = 'a' * 32
B = 'b' * 32
JPEG = b'\xff\xd8\xffsample'
FRAME = bytes.fromhex('0000000100000001') + JPEG


def event(pid):
    return {'type': 'progress', 'data': {'prompt_id': pid, 'value': 2, 'max': 5}}


def poll(seq, viewer=A, pid='one', preview='1', **extra):
    query = {'id': [pid], 'viewer': [viewer], 'seq': [str(seq)], 'preview': [preview]}
    query.update({key: [value] for key, value in extra.items()})
    status, _, data = api.api_progress(web, query)
    if status != 200:
        raise AssertionError(data)
    return data


class Subscriptions(unittest.TestCase):
    def setUp(self):
        progress.stop()
        self.addCleanup(progress.stop)
        mock = patch.object(progress, 'start', return_value=True)
        self.start = mock.start()
        self.addCleanup(mock.stop)

    def test_light_progress_and_release_skip_binary_processing(self):
        poll(1, preview='0')
        progress._handle(event('one'))
        meta = json.dumps({'prompt_id': 'one'}).encode()
        frame = bytes.fromhex('00000004') + len(meta).to_bytes(4, 'big') + meta + JPEG
        with patch.object(progress.json, 'loads', side_effect=AssertionError):
            progress._handle_binary(frame)
        self.assertEqual(poll(2, preview='0')['percent'], 40)
        poll(3)
        progress._handle_binary(frame)
        self.assertIsNotNone(poll(4)['preview'])
        self.start.reset_mock()
        poll(6, preview='0', release='1')
        poll(5)
        poll(6)
        self.start.assert_not_called()
        progress._handle_binary(frame)
        self.assertFalse(progress._previews)
        self.assertEqual(progress.snapshot('one')['percent'], 40)
        poll(7)
        progress._handle_binary(FRAME)
        self.assertEqual(progress.preview('one'), (JPEG, 'image/jpeg'))

    def test_switch_and_last_viewer_release(self):
        poll(1)
        poll(1, B)
        progress._handle(event('one'))
        progress._handle_binary(FRAME)
        poll(3, pid='two')
        poll(2, preview='0', release='1')
        self.assertIsNotNone(progress.preview('one'))
        progress._handle(event('two'))
        progress._handle_binary(FRAME)
        poll(2, B, preview='0')
        self.assertEqual(set(progress._previews), {'two'})
        self.assertIsNone(poll(3, B, pid='two', preview='0')['preview'])
        self.assertIsNotNone(progress.preview('two'))
        poll(4, pid='two', preview='0', release='1')
        self.assertFalse(progress._previews)

    def test_read_only_poll_never_registers_or_releases_a_viewer(self):
        query = {'id': ['one'], 'preview': ['0']}
        progress._handle(event('one'))
        status, _, data = api.api_progress(web, query)
        self.assertEqual((status, data['percent'], data['preview']), (200, 40, None))
        self.start.assert_called_once()
        self.assertFalse(progress._sequences)
        self.assertFalse(progress._leases)
        poll(1)
        progress._handle_binary(FRAME)
        self.assertIsNone(api.api_progress(web, query)[2]['preview'])
        self.assertEqual(progress.preview('one'), (JPEG, 'image/jpeg'))
        self.assertEqual(list(progress._sequences), [A])

    def test_expiry_and_legacy_polling(self):
        with patch.object(progress.time, 'monotonic', return_value=1) as clock:
            api.api_progress(web, {'id': ['one']})
            progress._handle(event('one'))
            progress._handle_binary(FRAME)
            self.assertEqual(api.api_progress_preview(web, {'id': ['one']})[0], 200)
            clock.return_value += progress.LEASE_SECONDS
            self.assertEqual(api.api_progress_preview(web, {'id': ['one']})[0], 404)
            poll(1)
            progress._handle_binary(FRAME)
            clock.return_value += progress.LEASE_SECONDS
            poll(1)
            self.assertFalse(progress._previews)
            self.assertFalse(progress._leases)
            self.assertEqual(poll(2)['percent'], 40)

    def test_reject_ambiguous_or_incomplete_leases(self):
        valid = {'id': ['one'], 'viewer': [A], 'seq': ['1'], 'preview': ['1']}
        for bad in ({'viewer': ['z' * 32]}, {'viewer': ['a']}, {'seq': ['0']}, {'seq': ['-1']},
                    {'seq': ['2', '3']}, {'preview': ['yes']}, {'release': ['1']}, {'id': ['../x']}):
            with self.subTest(bad=bad):
                self.assertEqual(api.api_progress(web, {**valid, **bad})[0], 400)
        for key in valid:
            incomplete = valid.copy()
            del incomplete[key]
            self.assertEqual(api.api_progress(web, incomplete)[0], 400)
        for key in (*valid, 'release'):
            for bad in (None, 1, [], [None], [0]):
                self.assertEqual(api.api_progress(web, {**valid, key: bad})[0], 400)
        self.start.assert_not_called()
        self.assertFalse(progress._leases)

    def test_sequences_bounded_without_evicting_active_page(self):
        with patch.object(progress, 'VIEWER_LIMIT', 2):
            poll(1)
            for index in range(10):
                poll(1, f'{index:032x}', preview='0')
            self.assertEqual(len(progress._sequences), 2)
            self.assertIn(A, progress._leases)


class InstanceChange(unittest.TestCase):
    def test_old_socket_returns_after_switch(self):
        entered = threading.Event()
        unblock = threading.Event()
        cfg = {'active_instance': 'first', 'comfy_url': 'http://example.invalid'}

        class Client:
            sock = object()

            def __init__(self):
                self.first = cfg['active_instance'] == 'first'

            def send_text(self, text):
                pass

            def recv(self, timeout):
                if self.first:
                    entered.set()
                    unblock.wait(3)
                    return json.dumps(event('one'))
                self.sock = None
                return None

            def close(self):
                self.sock = None

        progress.stop()
        with patch.object(progress.config, 'load', return_value=cfg), \
                patch.object(progress, 'connect', side_effect=lambda *a, **kw: Client()):
            try:
                poll(1)
                first = progress._thread
                self.assertTrue(entered.wait(2))
                progress._handle(event('one'))
                progress._handle_binary(FRAME)
                self.assertIsNotNone(progress.preview('one'))
                cfg['active_instance'] = 'second'
                released = poll(2, preview='0', release='1')
                self.assertEqual(released['state'], 'unknown')
                self.assertIsNone(progress._thread)
                self.assertEqual(poll(3)['state'], 'unknown')
                self.assertIsNone(progress.preview('one'))
                unblock.set()
                first.join(2)
                self.assertFalse(first.is_alive())
                self.assertEqual(progress.snapshot('one')['state'], 'unknown')
                poll(1, preview='0', release='1')
                self.assertIn(A, progress._leases)
            finally:
                unblock.set()
                progress.stop()


if __name__ == '__main__':
    unittest.main()
