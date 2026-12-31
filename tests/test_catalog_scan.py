"""合成文件、临时实例与真实资源路由的增量扫描回归。"""
from concurrent.futures import ThreadPoolExecutor
import io
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import test_resources
from agentbridge import plugins
from intake_core import api, assets, inspect_media, resources
from intake_core.errors import CliError
from test_intake_paths import picture


class CatalogScan(unittest.TestCase):
    setUp = test_resources.Resources.setUp
    post = test_resources.Resources.post
    get = test_resources.Resources.get

    def scan(self, **fields):
        result = self.post('scan', scope=self.get()['scope'], **fields)
        self.assertLessEqual(result['processed'] + result['checked'], fields.get('limit', 40))
        self.assertNotIn(str(self.home), str(result))
        self.assertNotIn(self.frame.name, str(result))
        return result

    def finish(self, **fields):
        pages = []
        for _ in range(20):
            pages.append(self.scan(**fields))
            if pages[-1]['done']:
                return pages
        self.fail('未完成扫描')

    def test_new_only(self):
        with patch.object(inspect_media, 'read_image_file', wraps=inspect_media.read_image_file) as read:
            self.assertEqual(self.scan()['imported'], 1)
            self.assertEqual(self.scan()['unchanged'], 1)
            (self.output / 'new.png').write_bytes(picture(8))
            self.assertEqual(self.scan()['imported'], 1)
            self.assertEqual(read.call_count, 2)
        row = self.get(id=self.get()['items'][0]['id'])
        self.assertEqual(row['storage'], 'external')
        self.assertTrue(row['preview_ready'])
        self.assertEqual(row['prompt']['model'], 'sample')
        self.assertEqual(row['prompt']['groups'][0]['loras'][0]['name'], 'ink')
        self.assertEqual(row['prompt']['sampler']['seed_text'], '18446744073709551615')
        self.assertFalse(list((self.state / 'originals').rglob('*.png')))

    def test_library_errors_and_unrecognized_image(self):
        from PIL import Image
        directory = self.state / 'libraries/styles/images'
        Image.new('RGB', (8, 8), 'red').save(directory / 'plain.jpg')
        (directory / 'bad.png').write_bytes(picture(5)[:-12])
        (directory.parent / 'private.png').write_bytes(picture(1))
        (self.state / 'uploads/not-persistent.png').write_bytes(picture(2))
        result = self.scan(root='library', library='default-styles')
        self.assertEqual((result['processed'], result['imported'], result['skipped']), (2, 1, 1))
        self.assertEqual(sum(result['errors'].values()), 1)
        item, = self.get()['items']
        self.assertEqual(item['storage'], 'external')
        self.assertFalse(item['has_prompt'])
        with Image.open(io.BytesIO(self.get('/original', id=item['id'])[2])) as image:
            self.assertEqual(image.size, (8, 8))

    def test_reject_paths_wrong_scope_and_private_directories(self):
        for options in (dict(root=str(self.home)), dict(root='library', library='default-prompts'),
                        dict(root='library', library='../external'), dict(path=str(self.home)),
                        dict(library='default-styles'), dict(limit=0), dict(limit=201), dict(limit=True),
                        dict(limit=1.5), dict(full='false')):
            with self.subTest(options=options), self.assertRaises(CliError):
                self.scan(**options)
        with self.assertRaises(CliError):
            self.post('scan')
        with self.assertRaises(CliError):
            self.post('scan', scope='wrong')
        for role, addr in [('admin', '203.0.113.5'), ('viewer', '127.0.0.1')]:
            with plugins.request_context(role, addr), self.assertRaises(CliError):
                self.post('scan', scope='wrong')
        for name in ('uploads', 'thumbs', 'previews', 'originals', 'tmp', 'temp', '.import-x'):
            directory = self.state / name
            directory.mkdir(exist_ok=True)
            (directory / 'sample.png').write_bytes(picture(2))
        with patch.object(api, '_OUTPUT_DIR', self.state):
            self.assertEqual(self.scan()['processed'], 0)
        with patch.object(api, '_OUTPUT_DIR', self.state / 'uploads'), self.assertRaises(CliError):
            self.scan()
        self.assertFalse(self.get()['items'])

    def test_resume_after_failure_and_full_scan(self):
        child = self.output / 'sub'
        child.mkdir()
        for n in range(3):
            (child / f'{n}.png').write_bytes(picture(n))
        self.assertFalse(self.scan(limit=1)['done'])
        with patch.object(inspect_media, 'parse_checked', side_effect=RuntimeError('interrupted')):
            with self.assertRaises(RuntimeError):
                self.finish(limit=1)
        self.finish(limit=1)
        self.assertEqual(len(self.get()['items']), 4)
        before = self.get('/changes')['next_cursor']
        pages = self.finish(limit=1, full=True)
        self.assertTrue(all(page['full'] for page in pages))
        self.assertEqual(sum(page['duplicates'] for page in pages), 4)
        self.assertEqual(before, self.get('/changes')['next_cursor'])

    def test_offline_reconnect_modify_move_and_delete(self):
        self.scan()
        row, = self.get()['items']
        key = row['id']
        preview = self.get('/preview', id=key)[2]
        disk = self.home / 'unplugged'
        self.output.rename(disk)
        self.assertTrue(self.scan()['offline'])
        self.assertEqual(self.get(id=key)['last_status'], 'offline')
        self.assertEqual(self.get('/preview', id=key)[2], preview)
        disk.rename(self.output)
        self.assertFalse(self.scan()['offline'])
        self.assertEqual(self.get(id=key)['last_status'], 'available')
        self.frame.write_bytes(picture(10))
        pages = self.finish(limit=1)
        self.assertEqual(sum(page['imported'] for page in pages), 1)
        self.assertEqual(self.get(id=key)['last_status'], 'modified')
        moved = self.output / 'relocated.png'
        moved.write_bytes(picture(9))
        self.assertEqual(self.scan()['relocated'], 1)
        self.assertEqual(self.get('/original', id=key)[2], picture(9))
        self.assertEqual(self.get(id=key)['resource_id'], row['resource_id'])
        moved.unlink()
        self.scan()
        self.assertEqual(self.get(id=key)['last_status'], 'missing')
        self.assertEqual(len(self.get()['items']), 2)

    def test_duplicates_preserve_edits_and_trash(self):
        index = resources.open_index()
        saved = index.import_image(self.frame, external_root=self.output, tags=['keep'],
                                   collections=['set'], prompt=dict(positive='edited'))
        key = saved['id']
        copy = self.output / 'copy.png'
        copy.write_bytes(self.frame.read_bytes())
        self.assertEqual(self.scan()['duplicates'], 2)
        self.frame.unlink()
        self.assertEqual(self.scan()['relocated'], 1)
        row = self.get(id=key)
        self.assertEqual(row['tags'], ['keep'])
        self.assertEqual(row['collections'], ['set'])
        self.assertEqual(row['prompt']['positive'], 'edited')
        self.post('trash', id=key)
        self.assertEqual(self.scan(full=True)['errors'], {'asset_deleted': 1})
        self.assertFalse(self.get()['items'])
        self.assertEqual(self.get(trash=1)['items'][0]['id'], key)

    def test_duplicate_moved_during_reconciliation(self):
        self.scan()
        row, = self.get()['items']
        moved = self.output / 'moved.png'
        self.frame.rename(moved)
        self.assertFalse(self.scan(limit=1)['done'])
        moved.write_bytes(picture(8))
        self.assertEqual(self.scan(limit=1)['errors'], {'asset_conflict': 1})
        self.assertEqual(self.get(id=row['id'])['last_status'], 'missing')
        moved.write_bytes(picture(9))
        other = self.output / 'manual.png'
        other.write_bytes(picture(9))
        relocate = assets.AssetIndex.relocate

        def concurrent(index, key, path, root, **options):
            relocate(index, key, other, root)
            return relocate(index, key, path, root, **options)

        with patch.object(assets.AssetIndex, 'relocate', concurrent):
            self.assertEqual(self.scan()['errors'], {'asset_conflict': 1})
        obj = resources.open_index().image_variant(row['id'], 'original')
        self.assertEqual(Path(obj['external_path']), other)

    def test_reject_link_after_enqueue(self):
        private = self.home / 'outside.png'
        private.write_bytes(picture(7))
        candidate = self.output / 'queued.png'
        candidate.write_bytes(picture(8))
        self.assertFalse(self.scan(limit=1)['done'])
        candidate.unlink()
        try:
            candidate.symlink_to(private)
        except OSError:
            os.link(private, candidate)
        with patch.object(inspect_media, 'read_image_file', side_effect=AssertionError('link read')):
            self.assertEqual(self.scan(limit=1)['errors'], {'path_denied': 1})
        self.assertEqual(len(self.get()['items']), 1)

    def test_library_disconnect_preserves_external_status_and_scope(self):
        library = self.state / 'libraries/styles'
        other = library / 'unrelated.png'
        other.write_bytes(picture(2))
        resources.open_index().import_image(other, external_root=library)
        (library / 'images/frame.png').write_bytes(picture(3))
        target = dict(root='library', library='default-styles')
        self.assertEqual(self.scan(**target)['checked'], 0)
        disk = self.home / 'removed'
        library.rename(disk)
        self.assertTrue(self.scan(**target)['offline'])
        self.assertEqual([item['last_status'] for item in self.get()['items']], ['offline', 'available'])
        disk.rename(library)
        self.assertFalse(self.scan(**target)['offline'])
        self.assertEqual([item['last_status'] for item in self.get()['items']], ['available', 'available'])

    def test_same_root_concurrency(self):
        for n in range(3):
            (self.output / f'{n}.png').write_bytes(picture(n))
        scope = self.get()['scope']

        def submit(_):
            with plugins.request_context('admin', '127.0.0.1'):
                return self.post('scan', scope=scope, limit=1)

        with ThreadPoolExecutor(max_workers=4) as pool:
            pages = list(pool.map(submit, range(4)))
        self.assertEqual(sum(page['imported'] for page in pages), 4)
        self.assertEqual(sum(page['done'] for page in pages), 1)
        self.assertEqual(len(self.get()['items']), 4)


if __name__ == '__main__':
    unittest.main()
