"""隔离 SQLite 库，按真实入库流程核对资源筛选、计数与游标。"""
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_assets import AssetIndex, png
from intake_core import catalog, catalog_query
from intake_core.errors import CliError


class CatalogQueryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.index = AssetIndex(self.root / 'index.db', self.root / 'objects')

    def page(self, **payload):
        return catalog.page(self.index, payload, 'test-scope')

    def quick(self, q, *, limit=24, cursor=None, scope='test-scope', checkpoint=None):
        payload = {'view': 'image', 'filters': {'q': q}, 'limit': limit}
        if cursor is not None:
            payload['cursor'] = cursor
        prepared = catalog_query.prepare(payload, 'quick:' + scope)
        with closing(sqlite3.connect(self.index.database)) as db:
            db.row_factory = sqlite3.Row
            high = db.execute('SELECT max(after_seq) FROM catalog_progress').fetchone()[0] if checkpoint is None else checkpoint
            return catalog_query.quick_page(db, prepared, scope, high)

    def ordered_rows(self, count, *, style=None):
        rows = [self.index.import_image(
            png(2, 2, i), **({'style': style(i)} if style else {}),
        ) for i in range(count)]
        with self.index._transaction(write=True) as db:
            for i, row in enumerate(rows):
                row['resource_id'] = f'{i + 1:032x}'
                db.execute('UPDATE assets SET created_at=?,resource_id=? WHERE id=?',
                           (f'2026-01-01 00:00:{i:02d}', row['resource_id'], row['id']))
        self.page()
        return rows

    def assert_matches(self, expected, **filters):
        page = self.page(filters=filters)
        self.assertCountEqual([item['id'] for item in page['items']], [row['id'] for row in expected])
        self.assertEqual(page['counts']['total'], len(expected))
        self.assertIsNone(page['next_cursor'])

    def test_resource_projection_and_counts_before_limit(self):
        self.assertEqual(self.page()['counts'], dict(total=0, images=0, texts=0, managed=0, external=0))
        image = self.index.import_image(png(5, 4), preview=png(2, 2), tags=['A'])
        text = self.index.import_text(prompt={'positive': 'paper'}, tags=['a'])
        volume = self.root / 'disk'
        volume.mkdir()
        file = volume / 'external.png'
        file.write_bytes(png(6, 2))
        external = self.index.import_image(file, external_root=volume, tags=['a'])
        self.index.import_image(png(7, 2))
        volume.rename(self.root / 'offline')
        self.index.check(external['id'])
        args = dict(view='resource', filters={'tags_all': ['a']})
        counts = dict(total=3, images=2, texts=1, managed=2, external=1)
        self.assertEqual(self.page(limit=1, **args)['counts'], counts)
        page = self.page(**args)
        self.assertEqual(page['counts'], counts)
        self.assertEqual(page['scope'], 'test-scope')
        by_id = {item['id']: item for item in page['items']}
        for saved in (image, external, text):
            item = by_id[saved['id']]
            for key in ('resource_id', 'version', 'storage'):
                self.assertEqual(item[key], saved[key])
            self.assertEqual(item['scope'], page['scope'])
            self.assertEqual(item['has_original'], saved != text)
            self.assertEqual(item['preview_ready'], saved == image)
            self.assertNotIn(str(self.root), repr(item))
            self.assertFalse({'external_path', 'storage_key', 'external_root'} & item.keys())
        self.assert_matches([external], storage='external', status='offline')
        self.assert_matches([image], tags_any=['a'], status='available', storage='managed')

    def test_query_membership_and_literal_text(self):
        first = self.index.import_image(png(2, 1), tags=[' Art ', 'blue', 'É'], collections=['One', 'Two'],
                                        style={'slug': 'grid', 'model': 'BaSé', 'source': 'ComfyUI',
                                               'positive': 'x' * 200 + 'Deep', 'negative': 'a%_b'})
        second = self.index.import_image(png(2, 2), tags=['art', 'red'], collections=['One'])
        third = self.index.import_image(png(2, 3), tags=['Blue'], prompt={'negative': 'ink'})
        self.assert_matches([first], tags_all=['ART', 'art', ' Blue '], tags_any=['red', 'e\u0301'],
                            tags_none=['green'], collection='One', model='base\u0301', source=' comfyui ')
        self.assert_matches([second], tags_any=['red', 'BLUE'], tags_none=['blue'])
        self.assert_matches([], tags_all=['missing', 'art'])
        self.assert_matches([], collection='one')
        self.assert_matches([third], q='ink')
        for term in ('deep', '%_', 'Grid', 'BASÉ', 'comfy'):
            with self.subTest(q=term):
                self.assert_matches([first], q=term)
        self.index.replace_tags(first['id'], ['new'])
        self.assert_matches([third], tags_all=['blue'])
        self.index.collection(second['id'], 'One', attach=False)
        self.assert_matches([first], collection='One')

    def test_active_member_sets_multiplicities_and_matching_weights(self):
        members = [{'name': 'Mix', 'model_weight': 0.3, 'clip_weight': 0.8},
                   {'name': 'mix', 'model_weight': 0.8, 'clip_weight': -0.3},
                   {'name': 'Ink'}, {'name': 'Off', 'active': False}]
        first = self.index.import_image(png(2, 1), style={'groups': [{'stage': 'base', 'loras': members}]})
        second = self.index.import_image(png(2, 2), prompt={'loras': [{'name': 'Mix', 'strength': 0.4}]})
        third = self.index.import_image(png(2, 3))
        self.assert_matches([first], loras_all=['mix', 'INK', 'mix'], loras_none=['Off'], lora_count=3)
        self.assert_matches([second], loras_any=['MIX', 'off'], loras_none=['ink'])
        self.assert_matches([], loras_any=['off'])
        self.assert_matches([first], loras_exact=['ink', 'Mix', ' mix '])
        self.assert_matches([], loras_exact=['mix', 'ink', 'ink'])
        self.assert_matches([third], loras_exact=[])
        self.assert_matches([first], q='mix', lora_weight=dict(name='mix', model_min=0.8, clip_max=-0.3))
        self.assert_matches([], lora_weight=dict(name='mix', model_min=0.8, clip_min=0.8))
        self.assert_matches([second], lora_weight=dict(name='Mix', model_max=0.4, clip_min=0.4, clip_max=0.4))

    def test_maximum_exact_combination(self):
        names = [f'member-{n}' for n in range(128)]
        saved = self.index.import_image(png(2, 1), prompt={'loras': [{'name': name} for name in names]})
        self.assert_matches([saved], loras_exact=names[::-1])

    def test_stable_same_second_pagination_across_insertions(self):
        def add(number, second, key):
            saved = self.index.import_image(png(2, 2, number), tags=['a', 'b'])
            with self.index._transaction(write=True) as db:
                db.execute('UPDATE assets SET created_at=?,resource_id=? WHERE id=?',
                           (f'2026-01-01 00:00:{second:02}', f'{key:032x}', saved['id']))
            return saved['id']

        ordered = [add(1, 0, 90), add(2, 1, 10), add(3, 1, 20), add(4, 1, 30), add(5, 2, 1)]
        pages = {sort: self.page(sort=sort, filters={'tags_all': ['B', 'a']}, limit=2)
                 for sort in ('newest', 'oldest')}
        add(6, 1, 15)
        add(7, 1, 25)
        for sort, page in pages.items():
            with self.subTest(sort=sort):
                seen = [item['id'] for item in page['items']]
                self.assertEqual(len(seen), 2)
                for _ in range(3):
                    self.assertTrue(page['next_cursor'])
                    page = self.page(sort=sort, cursor=page['next_cursor'], limit=1,
                                     filters={'tags_all': ['a', 'b']})
                    self.assertEqual(page['counts']['total'], 5)
                    seen.extend(item['id'] for item in page['items'])
                self.assertIsNone(page['next_cursor'])
                self.assertEqual(seen, ordered if sort == 'oldest' else ordered[::-1])
        self.assertEqual(self.page(limit=200)['counts']['total'], 7)

    def test_cursor_binding_and_deleted_boundary(self):
        for i in range(3):
            self.index.import_image(png(2, 2, i), tags=['a'])
        page = self.page(limit=1)
        token = page['next_cursor']
        for changes in ({'sort': 'oldest'}, {'view': 'resource'}, {'filters': {'tags_any': ['a']}},
                        {'cursor': token + '!'}):
            with self.subTest(changes=changes), self.assertRaises(CliError):
                self.page(**dict({'cursor': token}, **changes))
        with self.assertRaises(CliError):
            catalog.page(self.index, {'cursor': token}, 'another-scope')
        self.index.soft_delete(page['items'][0]['id'])
        self.assertEqual(self.page(cursor=token), self.page())

    def test_bad_inputs(self):
        self.index.import_text(prompt={'positive': 'pending'})
        invalid = [{'view': 'recipe'}, {'view': 'family'}, {'sort': 'id'}, {'offset': 0}, {'filters': []},
                   {'limit': 0}, {'limit': True}, {'limit': 201}, {'limit': '40'}, {'cursor': []},
                   {'cursor': ''}, {'cursor': 'broken'}, {'cursor': '0' * 513}]
        invalid.extend({'filters': value} for value in (
            {'unknown': 0}, {'tags_any': 'tag'}, {'tags_all': ['']}, {'tags_none': []}, {'loras_all': [1]},
            {'loras_exact': ['a'] * 129}, {'source': {}}, {'collection': 0}, {'model': '\ud800'},
            {'q': ' '}, {'status': 'gone'}, {'storage': []}, {'lora_count': True}, {'lora_count': -1},
            {'lora_weight': {'name': 'm'}}, {'lora_weight': {'model_min': 0}},
            {'lora_weight': {'name': 'm', 'clip_min': 0, 'clip_max': -1}},
            {'lora_weight': {'name': 'm', 'clip_max': float('inf')}}))
        for request in invalid:
            with self.subTest(request=request), self.assertRaises(CliError) as error:
                self.page(**request)
            self.assertEqual(error.exception.code, 'bad_param')
        with self.index._transaction() as db:
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='catalog_items'").fetchone())

    def test_quick_page_caps_results_and_requires_manual_cursor_for_older_matches(self):
        rows = self.ordered_rows(
            18, style=lambda i: {'positive': 'needle' if i >= 3 else 'other', 'source': 'test'},
        )
        first = self.quick('needle', limit=160)
        self.assertEqual((len(first['items']), first['scanned']), (12, 12))
        self.assertTrue(first['next_cursor'])
        self.assertEqual(len({item['resource_id'] for item in first['items']}), 12)
        for item in first['items']:
            self.assertEqual(set(item), {'scope', 'resource_id', 'version', 'kind',
                                         'slug', 'caption', 'last_status'})
            self.assertEqual((item['scope'], item['kind']), ('test-scope', 'image'))

        second = self.quick('needle', limit=160, cursor=first['next_cursor'])
        self.assertEqual((len(second['items']), second['scanned'], second['next_cursor']), (3, 6, None))
        seen = {item['resource_id'] for item in first['items'] + second['items']}
        self.assertEqual(seen, {row['resource_id'] for row in rows[3:]})

        with self.assertRaises(CliError) as changed:
            catalog_query.prepare(
                {'view': 'image', 'filters': {'q': 'other'}, 'limit': 160, 'cursor': first['next_cursor']},
                'quick:test-scope',
            )
        self.assertEqual(changed.exception.code, 'bad_param')
        with self.assertRaises(CliError) as foreign:
            catalog_query.prepare(
                {'view': 'image', 'filters': {'q': 'needle'}, 'limit': 160, 'cursor': first['next_cursor']},
                'quick:another-scope',
            )
        self.assertEqual(foreign.exception.code, 'bad_param')

        self.index.import_image(png(2, 2, 99), style={'positive': 'needle', 'source': 'test'})
        self.page()
        with self.assertRaises(CliError) as stale:
            self.quick('needle', limit=160, cursor=first['next_cursor'])
        self.assertEqual(stale.exception.code, 'version_conflict')

    def test_quick_page_scans_bounded_window_without_matches_then_continues_on_next_page(self):
        self.ordered_rows(30)
        first = self.quick('no-such-needle', limit=24)
        self.assertEqual((first['indexed_only'], first['scope'], first['items'], first['scanned']),
                         (True, 'test-scope', [], 24))
        self.assertTrue(first['next_cursor'])
        second = self.quick('no-such-needle', limit=24, cursor=first['next_cursor'])
        self.assertEqual((second['items'], second['scanned'], second['next_cursor']), ([], 6, None))
        for payload in (
            {'view': 'resource', 'filters': {'q': 'needle'}, 'limit': 24},
            {'view': 'image', 'filters': {'q': 'needle', 'status': 'available'}, 'limit': 24},
            {'view': 'image', 'filters': {'q': 'needle'}, 'limit': 24, 'sort': 'oldest'},
        ):
            with self.subTest(payload=payload), self.assertRaises(CliError) as bad:
                catalog.quick_search(self.index.database, payload, 'test-scope')
            self.assertEqual(bad.exception.code, 'bad_param')

    def test_quick_search_rejects_initialized_empty_or_text_only_projection(self):
        self.page()
        for limit in (24, 160):
            with self.subTest(limit=limit), self.assertRaises(CliError) as error:
                catalog.quick_search(
                    self.index.database,
                    {'view': 'image', 'filters': {'q': 'needle'}, 'limit': limit},
                    'test-scope',
                )
            self.assertEqual(error.exception.code, 'index_pending')
            if catalog.HAS_FRAMEWORK:
                self.assertIn('暂无图片', error.exception.message)
            self.assertIn('增量扫描', error.exception.message)

        self.index.import_text(prompt={'positive': 'needle', 'source': 'test'})
        self.page()
        with self.assertRaises(CliError) as error:
            catalog.quick_search(
                self.index.database,
                {'view': 'image', 'filters': {'q': 'needle'}, 'limit': 160},
                'test-scope',
            )
        self.assertEqual(error.exception.code, 'index_pending')
        if catalog.HAS_FRAMEWORK:
            self.assertIn('暂无图片', error.exception.message)

    def test_quick_page_matches_external_leaf_filename_casefold_without_parent_or_denied(self):
        volume = self.root / 'external-volume'
        parent = volume / 'OnlyParentMarker'
        parent.mkdir(parents=True)
        named = parent / 'g5roll_scroll_067_Cobalt_HALO.PNG'
        named.write_bytes(png(4, 4, 71))
        plain = parent / 'plain.png'
        plain.write_bytes(png(4, 4, 72))
        external = self.index.import_image(
            named, external_root=volume,
            style={'slug': 'stored-slug', 'source': 'probe'},
        )
        self.index.import_image(
            plain, external_root=volume,
            style={'slug': 'plain-slug', 'source': 'probe'},
        )
        self.page()

        first = self.quick('cobalt_halo', limit=24)
        self.assertEqual((first['scanned'], len(first['items'])), (2, 1))
        item = first['items'][0]
        self.assertEqual(set(item), {'scope', 'resource_id', 'version', 'kind',
                                     'slug', 'caption', 'last_status'})
        self.assertEqual(
            (item['resource_id'], item['version'], item['kind'], item['slug'],
             item['caption'], item['last_status']),
            (external['resource_id'], external['version'], 'image', named.name, '', 'available'),
        )
        self.assertEqual(self.quick('067')['items'][0]['resource_id'], external['resource_id'])
        self.assertEqual(self.quick('onlyparentmarker')['items'], [])
        self.assertEqual(self.quick('stored-slug')['items'][0]['slug'], 'stored-slug')

        with self.index._transaction(write=True) as db:
            self.index._touch(db, external['id'], 'denied')
        self.page()
        denied = self.quick('cobalt_halo', limit=24)
        self.assertEqual((denied['scanned'], denied['items']), (2, []))
        self.assertEqual(self.quick('stored-slug')['items'][0]['slug'], 'stored-slug')

    def test_quick_page_external_filename_join_uses_dedupe_primary_key(self):
        volume = self.root / 'indexed-volume'
        volume.mkdir()
        image = volume / 'target-067.png'
        image.write_bytes(png(4, 4, 73))
        self.index.import_image(image, external_root=volume)
        self.page()

        class Trace:
            def __init__(self, db):
                self.db = db
                self.calls = []

            def execute(self, sql, params=()):
                self.calls.append((sql, params))
                return self.db.execute(sql, params)

        prepared = catalog_query.prepare(
            {'view': 'image', 'filters': {'q': 'target-067'}, 'limit': 24},
            'quick:test-scope',
        )
        with closing(sqlite3.connect(self.index.database)) as db:
            db.row_factory = sqlite3.Row
            trace = Trace(db)
            checkpoint = db.execute('SELECT after_seq FROM catalog_progress').fetchone()[0]
            result = catalog_query.quick_page(trace, prepared, 'test-scope', checkpoint)
            sql, params = next(call for call in trace.calls if 'SELECT c.resource_id' in call[0])
            plan = [row['detail'] for row in db.execute('EXPLAIN QUERY PLAN ' + sql, params)]
        self.assertEqual(len(result['items']), 1)
        self.assertTrue(any('SEARCH d USING' in line and 'sqlite_autoindex_dedupe_1' in line
                            and 'sha256=?' in line for line in plan), plan)
        self.assertFalse(any(line.startswith('SCAN d') for line in plan), plan)


if __name__ == '__main__':
    unittest.main()
