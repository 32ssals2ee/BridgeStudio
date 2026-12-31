"""Disposable worker indexes over synthetic, read-only draw packs."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

with patch.object(sys, 'path', [str(Path(__file__).resolve().parents[1] / 'py'), *sys.path]):
    from agentbridge import draw_index as draw
    from agentbridge.output import CliError
    from agentbridge.permissions import ManifestError


class DrawIndexTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def source(self, name, content, **mapping):
        path = self.root / name
        path.write_text(content, encoding='utf-8-sig')
        index = draw.DrawIndex(self.root, dict(file=name, mapping=mapping))
        self.addCleanup(index.close)
        return index

    def collect(self, index, **query):
        cursor = ''
        items = []
        for _ in range(128):
            page = index(dict(query, cursor=cursor))
            items.extend(page['items'])
            cursor = page['next_cursor']
            if not cursor:
                return items
            self.assertTrue(page['items'])
        self.fail('pagination did not terminate')

    def test_csv_projection_and_filters(self):
        index = self.source('a.csv', 'key,look,costume,group,tags,w\n'
                            's42,"Straße, 10%",robe,夏,red|blue|red,0.5\n'
                            's43,other,,夏,red,0\n', entry_id='key', style='look',
                            category='group', tags='tags', weight='w', **{'custom:outfit': 'costume'})
        self.assertEqual(self.collect(index, filters=dict(category='夏', tags=['red', 'blue'], q='STRASSE')),
                         [dict(entry_id='s42', field='style', text='Straße, 10%', category='夏',
                               tags=['red', 'blue'], weight=0.5)])
        self.assertEqual([item['text'] for item in self.collect(index, limit=1)], ['Straße, 10%', 'robe', 'other'])
        self.assertEqual(self.collect(index, exclude=['s42'], scope=['custom:outfit']), [])
        self.assertEqual(self.collect(index, q="%' OR 1=1"), [])
        self.assertEqual(len(self.collect(index, q='%')), 1)

    def test_json_seeded_rotation_and_cross_worker_resume(self):
        rows = [dict(key=n, name=f'item {n}', tags=['even'] if n % 2 == 0 else []) for n in range(20)]
        index = self.source('a.json', json.dumps(rows), entry_id='key', style='name', tags='tags')
        for query in [{}, dict(filters={'tags': ['even']}, exclude=['2'])]:
            expected = self.collect(index, **query)
            rotated = self.collect(index, draw_seed=0, limit=2, **query)
            start = expected.index(rotated[0])
            self.assertGreater(start, 0)
            self.assertEqual(rotated, expected[start:] + expected[:start])
            self.assertEqual(rotated, self.collect(index, draw_seed=0, limit=7, **query))
        cursor = index(dict(limit=1, draw_seed=0))['next_cursor']
        index.close()
        self.assertEqual(len(index(dict(cursor=cursor, draw_seed=0))['items']), 19)
        for bad in [dict(cursor=cursor, draw_seed=1), dict(cursor='invalid'), dict(limit=101), dict(limit=0)]:
            with self.assertRaises(CliError) as caught:
                index(bad)
            self.assertEqual(caught.exception.code, 'bad_param')

    def test_lazy_concurrent_build_invalidation_and_recovery(self):
        with patch.object(draw, '_populate', wraps=draw._populate) as populate:
            index = self.source('a.txt', 'one\n\n三\n', style='text')
            populate.assert_not_called()
            with ThreadPoolExecutor(max_workers=4) as pool:
                pages = list(pool.map(index, [dict(limit=1)] * 8))
            self.assertEqual(pages, [pages[0]] * 8)
            populate.assert_called_once()
            self.assertEqual([i['entry_id'] for i in self.collect(index)], ['1', '3'])
            self.assertEqual(list(self.root.iterdir()), [self.root / 'a.txt'])
            path = self.root / 'a.txt'
            path.write_bytes(b'a\n\xff')
            with self.assertRaises(ValueError):
                index({})
            path.write_text('replacement', encoding='utf8')
            with self.assertRaises(CliError):
                index(dict(cursor=pages[0]['next_cursor']))
            self.assertEqual(index({})['items'][0]['text'], 'replacement')

    def test_page_budget(self):
        index = self.source('a.txt', ('文' * 8192 + '\n') * 100, style='text')
        page = index(dict(limit=100))
        self.assertLess(len(page['items']), 100)
        self.assertLess(len(json.dumps(page, ensure_ascii=False).encode()), 512 << 10)
        self.assertEqual(len(self.collect(index, limit=100)), 100)

    def test_invalid_manifest_and_files(self):
        for name in ['../x.txt', '/x.txt', 'a/../x.txt', 'x.txt:ads.txt', 'a\\x.txt', 'x.zip', 'a//x.txt']:
            with self.assertRaises(ManifestError):
                draw.validate_data(dict(file=name, mapping=dict(style='text')))
        for mapping in [{}, {'weight': 'w'}, {'Bad': 'text'}, {'style': 1}, {'style': 'other'}]:
            with self.assertRaises(ManifestError):
                draw.validate_data(dict(file='x.txt', mapping=mapping))
        data = dict(file='x.txt', mapping=dict(style='text'))
        with self.assertRaises(ManifestError):
            draw.data_path(self.root, data)
        target = self.root / 'target.txt'
        target.write_bytes(b'ok')
        os.link(target, self.root / 'x.txt')
        with self.assertRaises(ManifestError):
            draw.data_path(self.root, data)
        (self.root / 'x.txt').unlink()
        data['file'] = 'target.txt'
        with patch.dict(draw._LIMITS, {'.txt': 1}):
            with self.assertRaises(ManifestError):
                draw.data_path(self.root, data)
        with patch.object(draw.pathsafe, 'is_reparse_info', return_value=True):
            with self.assertRaises(ManifestError):
                draw.data_path(self.root, data)

    def test_index_limits_and_interrupted_build(self):
        index = self.source('a.txt', 'a\nb', style='text')
        with patch.object(draw, '_MAX_ITEMS', 1), self.assertRaises(ValueError):
            index({})
        with patch.object(draw, '_populate', side_effect=InterruptedError), self.assertRaises(InterruptedError):
            index({})
        self.assertEqual(len(self.collect(index)), 2)
        (self.root / 'a.txt').write_bytes(b'a' * 8193)
        with self.assertRaises(ValueError):
            index({})

    def test_bad_data_rejected_before_first_page(self):
        for content in ['{}', '[{}]', '[{"n":1,"w":0}]', '[{"n":"text","w":-1}]', '[{"n":"a","n":"b","w":1}]',
                        '[{"n":"ok","w":1},{"n":"ok","w":2}]']:
            index = self.source('a.json', content, entry_id='n', style='n', weight='w')
            with self.assertRaises(ValueError):
                index(dict(limit=1))
        for content in ['x,x\na,b', 'x,y\na', 'x\na,b', 'x\n"broken']:
            index = self.source('b.csv', content, style='x')
            with self.assertRaises(ValueError):
                index({})


if __name__ == '__main__':
    unittest.main()
