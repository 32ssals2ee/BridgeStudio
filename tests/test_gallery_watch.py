"""目录通知只给调度器版本信号，资源变化交给真实的后台扫描核对。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from contextvars import copy_context
from importlib import import_module
import os
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import Mock, patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_previews
from agentbridge import plugins
from agentbridge.output import CliError


class GalleryWatch(unittest.TestCase):
    get = test_previews.Previews.get
    post = test_previews.Previews.post

    def setUp(self):
        test_previews.Previews.setUp(self)
        self.handler = self.routes['POST', '/api/gallery/watch']
        self.module = import_module(self.shelf.__package__ + '.watch')
        self.ctx = plugins.discover()[0]
        self.addCleanup(self.retire)
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(plugins.request_context('admin', '127.0.0.1', browser_check=lambda: 'page'))

    def retire(self):
        for callback in self.ctx._retire_callbacks:
            callback()

    def poll(self, action='check', **fields):
        body = dict(action=action, instance='default', client='a' * 32)
        body.update(fields)
        return plugins.call_route(self.handler, {}, body)

    def scan(self):
        return self.post('scan', scope=self.scope, instance='default', background=True, root='output')

    def test_local_session_only_and_independent_release(self):
        self.assertTrue(self.handler.browser_session_only and self.handler.no_store)
        for role, remote, tag in [('user', '127.0.0.1', 'user'), ('admin', '192.0.2.1', 'other'),
                                  ('admin', '127.0.0.1', None)]:
            with plugins.request_context(role, remote, browser_check=lambda: tag), self.assertRaises(CliError):
                self.poll()
        for body in [dict(path='other'), dict(client=''), dict(action='start'), dict(instance='other')]:
            with self.assertRaises(CliError):
                self.poll(**body)
        first = self.poll()
        self.assertEqual(set(first), {'offline', 'native', 'revision'})
        with plugins.request_context('admin', '127.0.0.1', browser_check=lambda: 'other'):
            self.assertNotEqual(first, self.poll())
            self.poll('release')
        self.assertEqual(first, self.poll())
        self.poll('release')
        self.poll('release')
        self.assertNotEqual(first, self.poll())

    def test_fallback_idle_periodic_offline_and_reconnect(self):
        with patch.object(self.module, '_subscribe', return_value=None):
            first = self.poll()
            self.assertFalse(first['native'])
            with patch('os.scandir', side_effect=AssertionError('unexpected traversal')):
                for _ in range(12):
                    self.assertEqual(first, self.poll())
            with patch.object(self.module.time, 'monotonic', return_value=time.monotonic() + 301):
                self.assertNotEqual(first, self.poll())
            parked = self.output.rename(self.base / 'parked')
            offline = self.poll()
            self.assertTrue(offline['offline'])
            self.assertTrue(self.scan()['offline'])
            self.assertEqual(offline, self.poll())
            parked.rename(self.output)
            self.assertFalse(self.poll()['offline'])
            self.assertFalse(self.scan()['offline'])

    def test_expiry_and_retirement_close_handles(self):
        handle = Mock()
        handle.changed.return_value = False
        manager = self.module.OutputWatches()
        with patch.object(self.module, 'OutputWatches', return_value=manager), \
                patch.object(self.module, '_subscribe', return_value=handle):
            self.poll()
            manager.timer.cancel()
            with (patch.object(self.module.threading, 'current_thread', return_value=manager.timer),
                  patch.object(self.module.time, 'monotonic', return_value=time.monotonic() + 61)):
                manager._expire()
            handle.close.assert_called_once()
            self.assertIsNone(manager.timer)
            self.poll()
            self.retire()
            self.assertEqual(handle.close.call_count, 2)
            self.assertIsNone(manager.timer)
            self.assertIsNone(manager.owner)
            with self.assertRaises(CliError):
                self.poll()

    def test_native_audit_and_revocation_during_validation(self):
        handle = Mock()
        handle.changed.return_value = False
        with patch.object(self.module, '_subscribe', return_value=handle):
            first = self.poll()
            self.assertTrue(first['native'])
            with patch.object(self.module.time, 'monotonic', return_value=time.monotonic() + 21601):
                self.assertNotEqual(first, self.poll())
            with plugins.request_context('admin', '127.0.0.1', browser_check=Mock(side_effect=['page', None])):
                with self.assertRaises(CliError):
                    self.poll()
            handle.close.assert_called_once()

    @unittest.skipUnless(os.name == 'nt', 'Windows directory notifications')
    def test_external_writes_move_and_delete_in_subdirectory(self):
        def request():
            # The HTTP worker that opened or rearmed the notification may already be gone.
            with ThreadPoolExecutor(max_workers=1) as pool:
                return pool.submit(copy_context().run, self.poll).result()

        folder = self.output / 'nested'
        folder.mkdir()
        current = request()
        self.assertTrue(current['native'])
        self.assertEqual(current, request())

        def update():
            nonlocal current
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                page = request()
                if page != current:
                    current = page
                    return self.scan()
                time.sleep(.01)
            self.fail('missing change notification')

        original = folder / 'first.png'
        Image.new('RGB', (20, 20), 'green').save(original)
        self.assertEqual(update()['imported'], 1)
        Image.new('RGB', (40, 40), 'red').save(original)
        self.assertEqual(update()['imported'], 1)
        moved = original.rename(folder / 'last.png')
        self.assertEqual(update()['relocated'], 1)
        moved.unlink()
        self.assertGreater(update()['checked'], 0)
        self.assertEqual(request(), request())
        parked = self.output.rename(self.base / 'detached')
        self.assertTrue(request()['offline'])
        parked.rename(self.output)
        self.assertTrue(request()['native'])


if __name__ == '__main__':
    unittest.main()
