"""后台调度沿用资源路由、实例绑定、扫描队列和索引消费进度。"""
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_resources
from agentbridge.services import storage
from intake_core import api, resources
from intake_core.errors import CliError
from test_intake_paths import picture


class CatalogScheduling(unittest.TestCase):
    post = test_resources.Resources.post

    def setUp(self):
        test_resources.Resources.setUp(self)
        host = api.InstancePaths(self.state, self.output, 'studio')
        self.addCleanup(api._HOST_PATHS.reset, api._HOST_PATHS.set(host))
        root = patch.object(storage.config, 'state_root', return_value=self.home)
        root.start()
        self.addCleanup(root.stop)
        self.binding = self.routes['GET', '/api/intake/assets/scope']()
        self.assertEqual(self.binding['instance'], host.instance_id)

    def budget(self, batch):
        current = storage.snapshot()
        storage.update(dict(current['budgets'], index_batch=batch), current['revision'])

    def test_budget_change_and_sync_backlog(self):
        self.budget(1)
        index = resources.open_index()
        for n in range(3):
            index.import_text(prompt={'positive': str(n)})
            (self.output / f'{n}.png').write_bytes(picture(n))
        first = self.post('scan', **self.binding, background=True, limit=200)
        self.assertEqual((first['processed'], first['sync']['processed']), (1, 1))
        self.assertFalse(first['done'] or first['sync']['done'] or first['full'] or first['offline'])
        self.budget(3)
        next_page = self.post('scan', **self.binding, background=True, limit=2)
        self.assertEqual((next_page['processed'], next_page['sync']['processed']), (2, 2))
        last = self.post('scan', **self.binding, background=True)
        self.assertTrue(last['done'])
        self.assertEqual((last['processed'], last['sync']['processed']), (1, 3))
        self.assertFalse(last['sync']['done'])
        self.assertTrue(self.post('sync', **self.binding)['done'])
        rebuild = self.post('rebuild', **self.binding)
        self.assertEqual(rebuild['processed'], 3)
        self.assertFalse(rebuild['done'])
        self.assertEqual(self.post('sync', **self.binding)['processed'], 3)
        end = self.post('sync', **self.binding)
        self.assertEqual(end['processed'], 1)
        self.assertTrue(end['done'])

    def test_reject_stale_instance_and_invalid_options_before_writes(self):
        self.budget(1)
        for action in ('scan', 'sync', 'rebuild'):
            for limit in (True, 0, 201, 1.5, '1'):
                with self.subTest(action=action, limit=limit), self.assertRaises(CliError) as caught:
                    self.post(action, **self.binding, limit=limit)
                self.assertEqual(caught.exception.code, 'bad_param')
            with self.assertRaises(CliError) as caught:
                self.post(action, **dict(self.binding, instance='other'))
            self.assertEqual(caught.exception.code, 'version_conflict')
        with self.assertRaises(CliError) as caught:
            self.post('scan', **self.binding, background=1)
        self.assertEqual(caught.exception.code, 'bad_param')
        with resources.open_index()._transaction() as db:
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name LIKE 'catalog_%'").fetchall())

    def test_background_cannot_consume_paused_full_even_when_offline(self):
        self.budget(1)
        (self.output / 'other.png').write_bytes(picture(15))
        first = self.post('scan', **self.binding, full=True)
        self.assertFalse(first['done'])
        disk = self.home / 'disconnected'
        self.output.rename(disk)
        for _ in range(2):
            with self.assertRaises(CliError) as caught:
                self.post('scan', **self.binding, background=True)
            self.assertEqual(caught.exception.code, 'version_conflict')
            if disk.exists():
                disk.rename(self.output)
        resumed = self.post('scan', scope=self.binding['scope'])
        self.assertTrue(resumed['full'] and resumed['done'])
        self.assertEqual(resumed['imported'], 1)
        self.assertFalse(self.post('scan', **self.binding, background=True)['full'])

    def test_concurrent_background_batches(self):
        self.budget(1)
        for n in range(3):
            (self.output / f'{n}.png').write_bytes(picture(n))
        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = [pool.submit(copy_context().run, self.post, 'scan', **self.binding, background=True)
                       for _ in range(4)]
            batches = [future.result() for future in futures]
        self.assertEqual([batch['imported'] for batch in batches], [1] * 4)
        self.assertEqual(sum(batch['done'] for batch in batches), 1)
        self.assertTrue(self.post('sync', **self.binding)['done'])


if __name__ == '__main__':
    unittest.main()
