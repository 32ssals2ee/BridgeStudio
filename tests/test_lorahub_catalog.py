"""Offline catalog tests. Only generated LoRAs and a fresh temporary HOME are used."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import struct
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT / 'plugins')]
from agentbridge.output import CliError
from lora_hub import files
from lora_hub.catalog import Catalog, safe_path


def sample(n):
    head = json.dumps({
        'lora_unet_demo.lora_down.weight': {'dtype': 'F32', 'shape': [1, 2], 'data_offsets': [0, 8]},
        'lora_unet_demo.lora_up.weight': {'dtype': 'F32', 'shape': [2, 1], 'data_offsets': [8, 16]},
    }).encode()
    head += b' ' * (-len(head) % 8)
    return struct.pack('<Q', len(head)) + head + struct.pack('<ffff', 1, 2, 3, n)


class CatalogTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='hub-catalog-')
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        env = patch.dict(os.environ, {k: temp.name for k in ('AGENT_BRIDGE_HOME', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'TAG_LIBRARY_HOME')})
        env.start()
        self.addCleanup(env.stop)
        self.root, self.state = self.base / 'models', self.base / 'state'
        self.root.mkdir()
        self.cat = Catalog(self.state, self.root)
        self.data = sample(4)
        self.sha = hashlib.sha256(self.data).hexdigest()

    def put(self, rel, data=None):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(self.data if data is None else data)
        return path

    def test_lazy_and_paths(self):
        self.assertEqual(self.cat.list()['total'], 0)
        self.assertFalse(self.state.exists())
        self.assertEqual(safe_path(self.root, 'a/b'), self.root / 'a/b')
        for rel in ('', '/a', 'a//b', '../b', 'x/./a', 'a:b', 'x\\b', 'nul.txt', 'COM1.foo', 'a.', 'a ', 'x\0'):
            with self.subTest(rel=rel), self.assertRaises(CliError):
                safe_path(self.root, rel)

    def test_scan_resolve_move_replace(self):
        a = self.put('one/a.safetensors')
        b = self.put('two/a.safetensors', sample(5))
        c = self.put('three/c.safetensors')
        self.cat.scan(lambda: None)
        self.assertEqual(self.cat.list()['total'], 2)
        self.assertEqual(self.cat.list(duplicates=True, q='three')['total'], 1)
        self.assertEqual(self.cat.resolve('one\\a.safetensors')['id'], self.sha)
        with self.assertRaises(CliError) as err:
            self.cat.resolve('a')
        self.assertEqual(err.exception.code, 'ambiguous')
        self.cat.edit(self.sha, {'favorite': True, 'category': '墨', 'tags': [' Ink ', 'INK']})
        a.rename(self.root / 'renamed.safetensors')
        b.unlink()
        c.write_bytes(sample(6))
        self.cat.scan(lambda: None)
        row = self.cat.list(favorite=True, category='墨')['items'][0]
        self.assertEqual((row['rel'], row['tags']), ('renamed.safetensors', ['ink']))
        self.assertEqual(self.cat.list(missing=True)['total'], 1)
        self.assertNotEqual(self.cat.resolve('c')['id'], self.sha)
        self.assertEqual(Catalog(self.state, self.base / 'other').list()['total'], 0)

    def test_record_sources_and_concurrency(self):
        rel = 'installed.safetensors'
        self.put(rel)
        def install(_):
            return Catalog(self.state, self.root).record(rel, self.sha, len(self.data))['id']
        with ThreadPoolExecutor(max_workers=4) as pool:
            self.assertEqual(set(pool.map(install, range(8))), {self.sha})
        self.assertEqual(self.cat.list()['total'], 1)
        url = 'https://civitai.com/models/1?modelVersionId=2'
        self.cat.link(self.sha, dict(provider='manual', matched_by='manual', url=url))
        source = dict(provider='civitai', matched_by='sha256', model_id=1, version_id=2, url=url, tags=['source-tag'])
        for _ in range(2):
            row = self.cat.link(self.sha, source)
        self.assertEqual(len(row['sources']), 2)
        self.assertEqual(row['tags'], [])
        self.assertEqual(self.cat.list(q='source-tag')['total'], 1)
        with self.assertRaises(CliError):
            self.cat.link(self.sha, dict(source, provider='manual'))
        with closing(sqlite3.connect(self.cat.database)) as db:
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])
            db.execute('PRAGMA user_version=99')
        with self.assertRaises(CliError):
            self.cat.edit(self.sha, {'favorite': True})

    def test_current_falls_back_only_to_unchanged_duplicate(self):
        first = self.put('a.safetensors')
        second = self.put('b.safetensors')
        self.cat.scan(lambda: None)
        first.unlink()
        self.assertEqual(self.cat.current(self.sha)['rel'], second.name)
        second.write_bytes(sample(9))
        os.utime(second, (1000000000, 1000000000))
        with self.assertRaises(CliError) as err:
            self.cat.current(self.sha)
        self.assertEqual(err.exception.code, 'missing')

    def test_incremental_scan_reopens_original_index_and_tracks_sidecars(self):
        model = self.put('one/ink.v2.safetensors')
        self.put('two/ink.v2.safetensors', sample(8))
        self.cat.scan(lambda: None)
        self.cat.edit(self.sha, dict(favorite=True, category='Style', tags=['local'], note='private note'))
        # The original v1 schema ended at sources. Opening it must be read-only.
        with closing(sqlite3.connect(self.cat.database)) as db:
            db.execute('DROP TABLE sidecars')
        original = self.cat.database.read_bytes()
        cat = Catalog(self.state, self.root)
        with patch.object(cat, '_walk', side_effect=AssertionError('unexpected scan')):
            page = cat.list(favorite=True)
            self.assertEqual(page['items'][0]['note'], 'private note')
        self.assertEqual(cat.database.read_bytes(), original)
        meta = model.with_suffix('.metadata.json')
        meta.write_text(json.dumps(dict(model_name='Demo', base_model='test-base', tags=['wash'],
                                        notes='unused', file_path=str(model))), encoding='utf8')
        words = model.with_suffix('.civitai.info')
        words.write_text('{"trainedWords":["hot_key, wave"]}', encoding='utf8')
        with patch.object(files, 'inspect_file', side_effect=AssertionError('unexpected hash')), \
                patch.object(cat, '_put', side_effect=AssertionError('unexpected location write')):
            result = cat.scan(lambda: None)
            self.assertEqual((result['changed'], result['reused']), (True, 2))
            self.assertNotEqual(page['revision'], result['revision'])
            for query in ('hot_key', 'wash', 'test-base', 'demo'):
                page = Catalog(self.state, self.root).list(q=query)
                self.assertEqual((page['total'], page['revision']), (1, result['revision']))
            row = page['items'][0]
            self.assertEqual((row['words'], row['sidecar_tags']), (['hot_key', 'wave'], ['wash']))
            self.assertNotIn(str(self.root), str(row))
            self.assertNotIn('unused', str(row))
            with patch('agentbridge.services.lora._read_meta', side_effect=AssertionError('unchanged sidecar')):
                same = cat.scan(lambda: None)
                self.assertFalse(same['changed'])
                self.assertEqual(same['revision'], result['revision'])
            meta.write_text('{"model_name":"Replacement"}', encoding='utf8')
            words.unlink()
            with patch('agentbridge.services.lora._read_meta', side_effect=PermissionError), self.assertRaises(CliError):
                cat.scan(lambda: None)
            self.assertEqual(cat.list(q='wash')['total'], 1)
            self.assertTrue(cat.scan(lambda: None)['changed'])
            self.assertEqual(cat.list(q='wash')['total'], 0)
            row = cat.list(q='Replacement')['items'][0]
            self.assertNotIn('words', row)
            meta.unlink()
            self.assertTrue(cat.scan(lambda: None)['changed'])
            row = cat.get(self.sha)
            self.assertNotIn('model_name', row)
            self.assertEqual((row['favorite'], row['tags'], row['note']), (True, ['local'], 'private note'))

    def test_scan_only_writes_changed_models_and_fences_a_concurrent_install(self):
        self.put('a.safetensors')
        changed = self.put('b.safetensors', sample(5))
        self.cat.scan(lambda: None)
        changed.write_bytes(sample(9))
        os.utime(changed, (1000000000, 1000000000))
        with patch.object(files, 'inspect_file', wraps=files.inspect_file) as inspect, \
                patch.object(self.cat, '_put', wraps=self.cat._put) as put:
            result = self.cat.scan(lambda: None)
            self.assertEqual((result['reused'], inspect.call_count, put.call_count), (1, 1, 1))
            self.assertEqual(inspect.call_args.args[0], changed)
        walk = self.cat._walk

        def install_after_walk(check):
            yield from walk(check)
            new = self.put('c.safetensors')
            Catalog(self.state, self.root).record(new.name, self.sha, len(self.data))

        with patch.object(self.cat, '_walk', install_after_walk), self.assertRaises(CliError) as stale:
            self.cat.scan(lambda: None)
        self.assertEqual(stale.exception.code, 'stale')
        self.assertEqual(self.cat.get(self.sha)['locations'], ['a.safetensors', 'c.safetensors'])
        self.assertEqual(self.cat.scan(lambda: None)['reused'], 3)

    def test_failed_scan_preserves_snapshot(self):
        old = self.put('old.safetensors')
        self.cat.scan(lambda: None)
        old.unlink()
        self.put('new.safetensors', sample(8))
        def retired():
            raise CliError('stale', 'retired')
        with patch.object(self.cat, '_put', side_effect=lambda *_: retired()), self.assertRaises(CliError):
            self.cat.scan(lambda: None)
        with self.assertRaises(CliError):
            self.cat.scan(retired)
        self.assertEqual(self.cat.list()['items'][0]['rel'], 'old.safetensors')

    def test_preview(self):
        from PIL import Image
        path = self.put('item.safetensors')
        self.cat.record(path.name, self.sha, len(self.data))
        self.assertFalse(self.cat.preview(self.sha)['image'])
        with Image.new('RGB', (400, 200), 'blue') as im:
            im.save(path.with_suffix('.png'))
        self.assertEqual(self.cat.model_preview(path.name), self.cat.preview(self.sha))
        for bad in ('../item.safetensors', 'item.png'):
            with self.assertRaises(CliError):
                self.cat.model_preview(bad)
        prefix, encoded = self.cat.preview(self.sha)['image'].split(',')
        self.assertEqual(prefix, 'data:image/webp;base64')
        with Image.open(io.BytesIO(base64.b64decode(encoded))) as thumb:
            self.assertEqual(thumb.size, (160, 80))
        indexed = self.cat.scan(lambda: None)
        with Image.new('RGB', (100, 200), 'red') as im:
            im.save(path.with_suffix('.preview.jpg'))
        result = self.cat.scan(lambda: None)
        self.assertNotEqual(indexed['revision'], result['revision'])
        self.assertEqual(result['reused'], 1)
        self.assertNotEqual(self.cat.preview(self.sha)['image'], prefix + ',' + encoded)
        path.with_suffix('.preview.jpg').unlink()
        self.assertTrue(self.cat.scan(lambda: None)['changed'])
        self.assertEqual(self.cat.preview(self.sha)['image'], prefix + ',' + encoded)
        path.write_bytes(b'changed')
        self.assertFalse(self.cat.preview(self.sha)['image'])


if __name__ == '__main__':
    unittest.main()
