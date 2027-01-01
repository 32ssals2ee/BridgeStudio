"""Independent technical acceptance for character history and portable packs."""

import base64
import copy
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT)]

from agentbridge.output import CliError
from plugins.creative_studio import character_packages as packs
from plugins.creative_studio import plugin as creative_plugin
from plugins.creative_studio import workspace as ws


def synthetic_image(marker='a'):
    raw = b'\x89PNG\r\n\x1a\n' + marker.encode('ascii')
    return 'data:image/png;base64,' + base64.b64encode(raw).decode('ascii')


def layer(identifier, title, **fields):
    item = {
        'id': identifier,
        'title': title,
        'category': '合成分类',
        'tags': [],
        'mode': 'append',
        'positive': '',
        'negative': '',
        'previews': [],
    }
    item.update(fields)
    return item


def outfit(identifier, title, *, expression_id=None, marker=None):
    marker = marker or identifier
    style = layer(
        identifier + '-style', title + '变种',
        positive='变种提示词-' + marker,
        expressionId=expression_id or '',
        previews=[{'id': identifier + '-style-preview',
                   'image': synthetic_image(marker + '-style')}],
    )
    return {
        **layer(
            identifier, title,
            positive='套装提示词-' + marker,
            negative='套装负词-' + marker,
            previews=[{'id': identifier + '-preview',
                       'image': synthetic_image(marker + '-set')}],
        ),
        'views': [
            layer(
                identifier + '-front', '正面',
                positive='视角提示词-' + marker,
                expressionId=expression_id or '',
                previews=[{'id': identifier + '-front-preview',
                           'image': synthetic_image(marker + '-front')}],
            ),
            layer(identifier + '-back', '背面'),
        ],
        'styles': [{
            **style,
            'views': [{
                'viewId': identifier + '-front',
                'mode': 'append',
                'positive': '变种视角提示词-' + marker,
                'negative': '',
                'previews': [{'id': identifier + '-style-view-preview',
                              'image': synthetic_image(marker + '-style-view')}],
            }],
        }],
    }


def detailed_actor():
    private = outfit('private-set', '专属礼服', marker='private')
    preset = {
        'setId': 'private-set',
        'styleId': 'private-set-style',
        'viewId': 'private-set-front',
        'previewId': 'private-set-style-view-preview',
        'hair': '默认发型',
    }
    copied = outfit('copy-set', '独立公共副本',
                    expression_id='expr-shared', marker='copy')
    actor = {
        'id': 'actor-a',
        'title': '合成原创甲',
        'oc': True,
        'category': '原创角色',
        'tags': ['标签甲', '标签乙'],
        'alias': '甲甲',
        'ip': '合成作品',
        'info': '仅用于隔离测试的角色简介',
        'traits': '固定银发与绿瞳',
        'clothes': ['旧文字服装甲'],
        'variants': {'hair': ['长直发', '盘发'], 'age': ['青年', '成年']},
        'image': synthetic_image('reference'),
        'lora': '合成备注',
        'loraLinks': [
            {'name': 'set/a.safetensors', 'strength': 0.7, 'clipStrength': 0.3},
        ],
        'formIds': ['form-b'],
        'wardrobe': {'sets': [private], 'preset': preset},
        'sharedWardrobe': {
            'sets': [copied],
            'links': [{
                'setId': 'pub-set',
                'override': {
                    'mode': 'append',
                    'positive': '局部覆盖正词',
                    'negative': '',
                    'hair': '覆盖发型',
                    'expressionId': 'expr-shared',
                },
            }],
        },
    }
    return actor


def form_actor(identifier='form-b', title='合成形态乙'):
    return {
        'id': identifier,
        'title': title,
        'oc': True,
        'category': '形态',
        'tags': [],
        'formIds': [],
        'traits': '形态固定特征',
        'clothes': [],
        'wardrobe': {'sets': []},
    }


def collect_ids(value):
    found = []
    if isinstance(value, dict):
        if isinstance(value.get('id'), str):
            found.append(value['id'])
        for child in value.values():
            found.extend(collect_ids(child))
    elif isinstance(value, list):
        for child in value:
            found.extend(collect_ids(child))
    return found


def collect_images(value):
    found = []
    if isinstance(value, dict):
        image = value.get('image')
        if isinstance(image, str) and image.startswith('data:image/'):
            found.append(image)
        for child in value.values():
            found.extend(collect_images(child))
    elif isinstance(value, list):
        for child in value:
            found.extend(collect_images(child))
    return found


def asset_for(raw, extension='png', mime='image/png', size=None, sha256=None):
    import hashlib
    digest = sha256 or hashlib.sha256(raw).hexdigest()
    return {
        'path': 'previews/' + digest + '.' + extension,
        'type': mime,
        'size': len(raw) if size is None else size,
        'sha256': digest,
        'data': base64.b64encode(raw).decode('ascii'),
    }


def minimal_pack():
    actor = {
        'id': 'pack-actor',
        'title': '角色包合成角色',
        'oc': True,
        'category': '合成',
        'tags': ['合成'],
        'formIds': [],
        'traits': '固定特征',
        'clothes': ['文字衣'],
        'wardrobe': {'sets': [outfit('pack-set', '合成套装', marker='pack')]},
    }
    return {
        'format': packs.FORMAT,
        'version': packs.VERSION,
        'character': actor,
        'sharedWardrobe': [],
        'expressions': [],
        'assets': [],
        'missing': [],
        'dependencies': {},
    }


class IsolatedStore(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.store = ws.Store(self.base / 'creative')
        self.state = self.store.state()

    def save_doc(self, doc, rev=None, label='合成保存'):
        current = self.store.state()['rev'] if rev is None else rev
        return self.store.save({'rev': current, 'doc': doc, 'label': label})['rev']

    def assert_cli_error(self, code, fn, *args):
        with self.assertRaises(CliError) as caught:
            fn(*args)
        self.assertEqual(caught.exception.code, code)
        return caught.exception

    def revision_count(self, store=None):
        store = store or self.store
        with store.db() as con:
            return con.execute('SELECT COUNT(*) FROM revisions').fetchone()[0]

    def raw_state(self, store=None):
        store = store or self.store
        with store.db() as con:
            head, doc = store.read(con)
            count = con.execute('SELECT COUNT(*) FROM revisions').fetchone()[0]
            return head, doc, count


class CharacterHistoryAcceptance(IsolatedStore):
    def create_history(self):
        doc = copy.deepcopy(self.state['doc'])
        doc['characters'] = [{
            'id': 'hero',
            'title': '阶段一',
            'oc': True,
            'category': '初始',
            'tags': ['甲'],
            'formIds': [],
            'traits': '固定特征',
            'clothes': ['旧衣'],
            'wardrobe': {'sets': [outfit('set-a', '套装甲', marker='history')]},
        }]
        revisions = [self.save_doc(doc, label='创建角色')]
        doc['characters'][0]['title'] = '阶段二'
        revisions.append(self.save_doc(doc, label='角色改名'))
        doc['characters'][0]['traits'] = '变化后的固定特征'
        doc['characters'][0]['wardrobe']['sets'][0]['positive'] = '更新提示词'
        revisions.append(self.save_doc(doc, label='更新特征与衣柜'))
        doc['series'][0]['notes'] = '无关页面变化'
        revisions.append(self.save_doc(doc, label='保存页面'))
        doc['characters'][0]['title'] = '当前阶段'
        doc['characters'][0]['image'] = synthetic_image('history-ref')
        revisions.append(self.save_doc(doc, label='当前角色阶段'))
        doc['characters'].append(form_actor('other', '另一个角色'))
        revisions.append(self.save_doc(doc, label='仅编辑另一角色'))
        doc['series'][0]['style'] = '无关风格变化'
        revisions.append(self.save_doc(doc, label='无关系列变化'))
        return revisions, doc

    def test_history_groups_only_character_stages_and_validates_limits(self):
        revisions, doc = self.create_history()
        history = self.store.character_history({
            'id': 'hero', 'rev': revisions[-1], 'limit': 60,
        })
        self.assertEqual(history['rev'], revisions[-1])
        self.assertEqual(history['id'], 'hero')
        self.assertEqual([item['rev'] for item in history['items']],
                         [revisions[4], revisions[2], revisions[1], revisions[0]])
        self.assertEqual([item['title'] for item in history['items']],
                         ['当前角色阶段', '更新特征与衣柜', '角色改名', '创建角色'])
        self.assertEqual([item['current'] for item in history['items']],
                         [True, False, False, False])
        self.assertEqual(history['items'][0]['name'], '当前阶段')
        self.assertIn('1 套专属服装', history['items'][0]['summary'])
        self.assertIn('4 张例图', history['items'][0]['summary'])
        self.assertEqual(history['items'][0]['parent'], revisions[3])
        self.assertEqual(history['items'][1]['parent'], revisions[1])

        limited = self.store.character_history({'id': 'hero', 'limit': 2})
        self.assertEqual([item['rev'] for item in limited['items']],
                         [revisions[4], revisions[2]])
        for bad_limit in (0, 101, '2', True, 2.0, None):
            self.assert_cli_error('bad_param', self.store.character_history,
                                  {'id': 'hero', 'limit': bad_limit})
        self.assert_cli_error('conflict', self.store.character_history,
                              {'id': 'hero', 'rev': revisions[-1] - 1})
        self.assert_cli_error('bad_param', self.store.character_history,
                              {'id': '../hero'})
        self.assert_cli_error('not_found', self.store.character_history,
                              {'id': 'missing'})

        del doc['characters'][0]
        self.save_doc(doc, label='删除角色')
        self.assert_cli_error('not_found', self.store.character_history,
                              {'id': 'hero'})

    def test_version_difference_hides_image_payloads_and_truncates_safely(self):
        doc = copy.deepcopy(self.state['doc'])
        doc['characters'] = [{
            'id': 'hero',
            'title': '版本角色',
            'oc': False,
            'category': '旧分类',
            'tags': ['旧'],
            'formIds': [],
            'traits': '固定特征',
            'clothes': ['旧衣'],
            'image': synthetic_image('old-ref'),
            'custom': {'image': synthetic_image('nested-old'), 'text': 'a'},
            'wardrobe': {'sets': [outfit('version-set', '旧套装', marker='old')]},
        }]
        old = self.save_doc(doc, label='旧版本')
        current = doc['characters'][0]
        current['title'] = '版本角色新版'
        current['tags'] = ['新一', '新二']
        current['traits'] = '固定特征更新'
        current['image'] = synthetic_image('new-ref')
        current['custom'] = {
            'image': synthetic_image('nested-new'),
            'text': '长' * 5000,
        }
        current['wardrobe']['sets'][0]['positive'] = '新套装提示词'
        head = self.save_doc(doc, label='新版本')
        result = self.store.character_version(
            {'id': 'hero', 'version': old, 'rev': head})
        self.assertEqual(result['rev'], head)
        self.assertEqual(result['version'], old)
        self.assertFalse(result['same'])
        by_field = {item['field']: item for item in result['changes']}
        self.assertEqual(set(by_field),
                         {'title', 'tags', 'traits', 'image', 'custom', 'wardrobe'})
        self.assertEqual(by_field['image']['before'], '已设置参考图')
        self.assertEqual(by_field['image']['after'], '已设置参考图')
        self.assertEqual(by_field['title']['before'], '版本角色')
        self.assertEqual(by_field['title']['after'], '版本角色新版')
        self.assertEqual(by_field['tags']['before'], '旧')
        self.assertEqual(by_field['tags']['after'], '新一\n新二')
        self.assertIn('[图片]', by_field['custom']['after'])
        self.assertNotIn('data:image', by_field['custom']['after'])
        self.assertLessEqual(len(by_field['custom']['after']), 4000)
        self.assertIn('...', by_field['custom']['after'])
        for change in result['changes']:
            self.assertNotIn('base64', str(change))

        unchanged = self.store.character_version(
            {'id': 'hero', 'version': head, 'rev': head})
        self.assertTrue(unchanged['same'])
        self.assertEqual(unchanged['changes'], [])
        self.assertEqual(unchanged['actor'], current)
        self.assert_cli_error('conflict', self.store.character_version,
                              {'id': 'hero', 'version': old, 'rev': old})
        self.assert_cli_error('not_found', self.store.character_version,
                              {'id': 'hero', 'version': 999})
        self.assert_cli_error('bad_param', self.store.character_version,
                              {'id': 'hero', 'version': 0})
        self.assert_cli_error('bad_param', self.store.character_version,
                              {'id': 'hero', 'version': True})

    def test_restore_replaces_only_one_actor_and_preserves_locked_content(self):
        doc = copy.deepcopy(self.state['doc'])
        locked = doc['series'][0]['pages'][0]['sections'][0]
        locked['locked'] = True
        locked['text'] = '锁定内容'
        old_actor = {
            'id': 'hero',
            'title': '可恢复版本',
            'oc': True,
            'category': '旧分类',
            'tags': ['旧'],
            'formIds': [],
            'traits': '旧特征',
            'clothes': ['旧衣'],
            'wardrobe': {'sets': [outfit('hero-set', '旧套装', marker='restore')]},
        }
        expected_old_actor = copy.deepcopy(old_actor)
        other = form_actor('other', '保持角色')
        doc['characters'] = [old_actor, other]
        old = self.save_doc(doc, label='旧角色')
        doc['characters'][0]['title'] = '当前版本'
        doc['characters'][0]['traits'] = '新特征'
        doc['characters'].append(form_actor('third', '第三角色'))
        doc['series'][0]['notes'] = '保持页面文本'
        before_restore = self.save_doc(doc, label='当前版本')
        other_before = copy.deepcopy(doc['characters'][1])
        third_before = copy.deepcopy(doc['characters'][2])
        series_before = copy.deepcopy(doc['series'])
        result = self.store.character_restore(
            {'id': 'hero', 'version': old, 'rev': before_restore, 'confirm': True})
        self.assertEqual(result['rev'], before_restore + 1)
        self.assertFalse(result['unchanged'])
        self.assertEqual(result['actor'], expected_old_actor)
        head, restored_doc, _ = self.raw_state()
        self.assertEqual(head, result['rev'])
        self.assertEqual(restored_doc['characters'][0], expected_old_actor)
        self.assertEqual(restored_doc['characters'][1], other_before)
        self.assertEqual(restored_doc['characters'][2], third_before)
        self.assertEqual(restored_doc['series'], series_before)
        with self.store.db() as con:
            row = con.execute('SELECT parent FROM revisions WHERE id=?',
                              (head,)).fetchone()
            old_row = con.execute('SELECT data FROM revisions WHERE id=?',
                                  (old,)).fetchone()
        self.assertEqual(row[0], before_restore)
        self.assertIsNotNone(old_row)
        same = self.store.character_restore(
            {'id': 'hero', 'version': old, 'rev': head, 'confirm': True})
        self.assertTrue(same['unchanged'])
        self.assertEqual(same['rev'], head)
        self.assertEqual(self.revision_count(), head)
        history = self.store.character_history({'id': 'hero', 'rev': head})
        self.assertTrue(history['items'][0]['current'])
        self.assertEqual(history['items'][0]['rev'], result['rev'])
        self.assertEqual(history['items'][0]['name'], '可恢复版本')
        self.assert_cli_error('bad_param', self.store.character_restore,
                              {'id': 'hero', 'version': old, 'rev': head})
        self.assert_cli_error('bad_param', self.store.character_restore,
                              {'id': 'hero', 'version': old, 'rev': head, 'confirm': 1})

    def test_restore_rejects_stale_missing_and_invalid_public_references(self):
        doc = copy.deepcopy(self.state['doc'])
        public = outfit('public-keep', '公共款', marker='keep')
        doc['sharedWardrobe'] = {'sets': [public]}
        doc['characters'] = [{
            'id': 'hero',
            'title': '关联公共款',
            'oc': True,
            'category': '旧',
            'tags': [],
            'formIds': [],
            'traits': '',
            'clothes': [],
            'sharedWardrobe': {'sets': [], 'links': [{'setId': 'public-keep'}]},
        }]
        old = self.save_doc(doc, label='带公共款')
        doc['characters'][0]['sharedWardrobe']['links'] = []
        doc['sharedWardrobe']['sets'] = []
        current = self.save_doc(doc, label='移除公共款')
        before = self.raw_state()
        self.assert_cli_error(
            'bad_param', self.store.character_restore,
            {'id': 'hero', 'version': old, 'rev': current, 'confirm': True})
        self.assertEqual(self.raw_state(), before)
        self.assert_cli_error(
            'conflict', self.store.character_restore,
            {'id': 'hero', 'version': old, 'rev': current - 1, 'confirm': True})
        self.assert_cli_error(
            'not_found', self.store.character_restore,
            {'id': 'hero', 'version': 999, 'rev': current, 'confirm': True})
        self.assert_cli_error(
            'not_found', self.store.character_restore,
            {'id': 'missing', 'version': old, 'rev': current, 'confirm': True})
        self.assertEqual(self.raw_state(), before)

    def test_two_concurrent_restores_allow_one_success_and_one_conflict(self):
        doc = copy.deepcopy(self.state['doc'])
        doc['characters'] = [{
            'id': 'hero',
            'title': '旧版本',
            'oc': True,
            'category': '旧',
            'tags': [],
            'formIds': [],
            'traits': '',
            'clothes': [],
            'wardrobe': {'sets': []},
        }]
        old = self.save_doc(doc, label='旧')
        doc['characters'][0]['title'] = '新版本'
        current = self.save_doc(doc, label='新')
        barrier = threading.Barrier(2)
        outcomes = []

        def worker():
            store = ws.Store(self.store.base)
            barrier.wait()
            try:
                value = store.character_restore({
                    'id': 'hero', 'version': old, 'rev': current, 'confirm': True,
                })
                outcomes.append(('ok', value))
            except CliError as error:
                outcomes.append(('error', error.code))

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(item[0] for item in outcomes), ['error', 'ok'])
        self.assertEqual([item[1] for item in outcomes if item[0] == 'error'],
                         ['conflict'])
        self.assertEqual(self.revision_count(), current + 1)


class CharacterPackageAcceptance(IsolatedStore):
    def detailed_store(self):
        doc = copy.deepcopy(self.state['doc'])
        actor = detailed_actor()
        doc['characters'] = [actor, form_actor()]
        doc['expressions'] = [
            {'id': 'expr-shared', 'title': '共享微笑', 'text': '合成微笑提示词'},
            {'id': 'expr-unused', 'title': '未引用表情', 'text': '不应随包导出'},
        ]
        doc['sharedWardrobe'] = {
            'sets': [outfit('pub-set', '公共礼服',
                            expression_id='expr-shared', marker='public')],
        }
        rev = self.save_doc(doc, label='角色包完整夹具')
        return actor, doc, rev

    def test_export_import_preserves_fields_relations_images_and_new_ids(self):
        actor, source_doc, rev = self.detailed_store()
        package = packs.export_package(
            self.store, {'id': actor['id'], 'rev': rev})
        self.assertEqual(package['format'], 'mimi-character-pack')
        self.assertEqual(package['version'], 1)
        self.assertEqual(set(package), {
            'format', 'version', 'character', 'sharedWardrobe', 'expressions',
            'assets', 'missing', 'dependencies',
        })
        self.assertEqual(len(package['sharedWardrobe']), 1)
        self.assertEqual(package['sharedWardrobe'][0]['id'], 'pub-set')
        self.assertEqual([item['id'] for item in package['expressions']],
                         ['expr-shared'])
        self.assertFalse(any(item['id'] == 'expr-unused'
                             for item in package['expressions']))
        self.assertGreaterEqual(len(package['assets']), 8)
        self.assertEqual(package['missing'], [])
        self.assertEqual(package['dependencies']['publicSets'],
                         [{'id': 'pub-set', 'title': '公共礼服'}])
        self.assertEqual(package['dependencies']['expressions'],
                         [{'id': 'expr-shared', 'title': '共享微笑'}])
        self.assertEqual(package['dependencies']['forms'],
                         [{'id': 'form-b', 'title': '合成形态乙', 'available': True}])
        self.assertEqual(package['dependencies']['loras'], actor['loraLinks'])
        self.assertTrue(all(set(item) == {'path', 'type', 'size', 'sha256', 'data'}
                            for item in package['assets']))
        self.assertTrue(any('asset' in photo
                            for photo in package['character']['wardrobe']['sets'][0]['previews']))
        self.assertEqual(package['character']['image'], actor['image'])

        before = self.raw_state()
        preview = packs.import_package(
            self.store, {'package': package, 'rev': rev, 'confirm': False})
        self.assertEqual(preview['rev'], rev)
        self.assertEqual(preview['report']['additions']['characters'], 1)
        self.assertEqual(preview['report']['additions']['privateSets'], 1)
        self.assertEqual(preview['report']['additions']['publicSets'], 1)
        self.assertEqual(preview['report']['additions']['sharedCopies'], 1)
        self.assertEqual(preview['report']['additions']['expressions'], 0)
        self.assertGreaterEqual(preview['report']['additions']['previews'], 8)
        self.assertEqual(self.raw_state(), before)
        imported = packs.import_package(
            self.store, {'package': package, 'rev': rev, 'confirm': True})
        self.assertEqual(imported['rev'], rev + 1)
        new_actor = imported['character']
        new_public = imported['sharedWardrobe'][0]
        self.assertEqual(imported['expressions'], [])
        self.assertNotEqual(new_actor['id'], actor['id'])
        self.assertNotEqual(new_public['id'], 'pub-set')
        self.assertEqual(new_actor['title'], actor['title'])
        self.assertEqual(new_actor['oc'], actor['oc'])
        self.assertEqual(new_actor['category'], actor['category'])
        self.assertEqual(new_actor['tags'], actor['tags'])
        self.assertEqual(new_actor['alias'], actor['alias'])
        self.assertEqual(new_actor['ip'], actor['ip'])
        self.assertEqual(new_actor['info'], actor['info'])
        self.assertEqual(new_actor['traits'], actor['traits'])
        self.assertEqual(new_actor['clothes'], actor['clothes'])
        self.assertEqual(new_actor['variants'], actor['variants'])
        self.assertEqual(new_actor['lora'], actor['lora'])
        self.assertEqual(new_actor['loraLinks'], actor['loraLinks'])
        self.assertEqual(new_actor['image'], actor['image'])
        self.assertEqual(new_actor['formIds'], ['form-b'])
        self.assertEqual(new_actor['sharedWardrobe']['links'][0]['setId'],
                         new_public['id'])
        self.assertEqual(new_actor['sharedWardrobe']['links'][0]['override']['expressionId'],
                         'expr-shared')
        self.assertEqual(new_public['styles'][0]['expressionId'], 'expr-shared')
        self.assertNotEqual(new_actor['wardrobe']['sets'][0]['id'], 'private-set')
        self.assertNotEqual(
            new_actor['wardrobe']['sets'][0]['views'][0]['id'],
            'private-set-front')
        self.assertNotEqual(
            new_actor['wardrobe']['sets'][0]['styles'][0]['id'],
            'private-set-style')
        self.assertNotEqual(
            new_actor['wardrobe']['sets'][0]['previews'][0]['id'],
            'private-set-preview')
        self.assertEqual(
            new_actor['wardrobe']['preset']['setId'],
            new_actor['wardrobe']['sets'][0]['id'])
        self.assertEqual(
            new_actor['wardrobe']['preset']['styleId'],
            new_actor['wardrobe']['sets'][0]['styles'][0]['id'])
        self.assertEqual(
            new_actor['wardrobe']['preset']['viewId'],
            new_actor['wardrobe']['sets'][0]['views'][0]['id'])
        self.assertEqual(
            new_actor['wardrobe']['preset']['previewId'],
            new_actor['wardrobe']['sets'][0]['styles'][0]['views'][0]['previews'][0]['id'])
        self.assertNotEqual(
            new_actor['sharedWardrobe']['sets'][0]['id'], 'copy-set')
        expected_images = collect_images(source_doc)
        actual_images = collect_images(imported)
        for image in expected_images:
            self.assertIn(image, actual_images)
        self.assertEqual(
            imported['report']['warnings'],
            [{'kind': 'lora', 'label': '1 条关联 LoRA',
              'reason': '导入保存关联引用，模型文件请在当前运行端核对'}])

        head, final_doc, count = self.raw_state()
        self.assertEqual(head, imported['rev'])
        self.assertEqual(count, rev + 1)
        self.assertEqual(final_doc['characters'][0], actor)
        self.assertEqual(final_doc['characters'][1], source_doc['characters'][1])
        self.assertEqual(final_doc['expressions'], source_doc['expressions'])
        self.assertEqual(final_doc['sharedWardrobe']['sets'][0],
                         source_doc['sharedWardrobe']['sets'][0])
        identifiers = collect_ids(final_doc)
        self.assertEqual(len(identifiers), len(set(identifiers)))

    def test_import_to_empty_store_adds_and_remaps_expressions(self):
        actor, _, rev = self.detailed_store()
        package = packs.export_package(
            self.store, {'id': actor['id'], 'rev': rev})
        other = ws.Store(self.base / 'other')
        state = other.state()
        state['doc']['characters'] = [form_actor()]
        other.save({'rev': state['rev'], 'doc': state['doc'], 'label': '目标形态'})
        rev = other.state()['rev']
        imported = packs.import_package(
            other, {'package': package, 'rev': rev, 'confirm': True})
        self.assertEqual(len(imported['expressions']), 1)
        expression = imported['expressions'][0]
        self.assertEqual(expression['title'], '共享微笑')
        self.assertEqual(expression['id'], imported['character']['sharedWardrobe']
                         ['links'][0]['override']['expressionId'])
        self.assertEqual(expression['id'],
                         imported['sharedWardrobe'][0]['styles'][0]['expressionId'])
        self.assertEqual(imported['character']['formIds'], ['form-b'])
        self.assertEqual(imported['report']['missing'], [])
        identifiers = collect_ids(other.state()['doc'])
        self.assertEqual(len(identifiers), len(set(identifiers)))

    def test_legacy_ordinary_archive_without_new_libraries_round_trips(self):
        doc = copy.deepcopy(self.state['doc'])
        legacy = {
            'id': 'legacy-role',
            'title': '旧档普通角色',
            'oc': False,
            'clothes': ['旧档文字服装'],
        }
        doc['characters'] = [legacy]
        rev = self.save_doc(doc, label='旧档角色')
        history = self.store.character_history({'id': legacy['id'], 'rev': rev})
        self.assertEqual(history['items'][0]['summary'],
                         '0 套专属服装 · 0 张例图 · 0 条关联 LoRA')
        package = packs.export_package(
            self.store, {'id': legacy['id'], 'rev': rev})
        self.assertEqual(package['character'], legacy)
        self.assertEqual(package['sharedWardrobe'], [])
        self.assertEqual(package['expressions'], [])
        self.assertEqual(package['missing'], [])
        imported = packs.import_package(
            self.store, {'package': package, 'rev': rev, 'confirm': True})
        self.assertEqual(imported['character'], {
            **legacy, 'id': imported['character']['id'],
        })
        self.assertNotIn('wardrobe', imported['character'])
        self.assertNotIn('expressions', self.store.state()['doc'])
        self.assertNotIn('sharedWardrobe', self.store.state()['doc'])

    def test_duplicate_imports_never_reuse_actor_or_nested_object_ids(self):
        actor, source_doc, rev = self.detailed_store()
        package = packs.export_package(
            self.store, {'id': actor['id'], 'rev': rev})
        first = packs.import_package(
            self.store, {'package': package, 'rev': rev, 'confirm': True})
        second = packs.import_package(
            self.store, {'package': package, 'rev': first['rev'], 'confirm': True})
        first_ids = set(collect_ids([first['character'], first['sharedWardrobe'],
                                     first['expressions']]))
        second_ids = set(collect_ids([second['character'], second['sharedWardrobe'],
                                      second['expressions']]))
        self.assertTrue(first_ids.isdisjoint(second_ids))
        original_ids = set(collect_ids(source_doc))
        self.assertTrue(first_ids.isdisjoint(original_ids))
        self.assertTrue(second_ids.isdisjoint(original_ids))
        self.assertNotEqual(first['character']['id'], second['character']['id'])
        self.assertNotEqual(first['sharedWardrobe'][0]['id'],
                            second['sharedWardrobe'][0]['id'])
        self.assertEqual(
            self.store.state()['doc']['characters'][0],
            source_doc['characters'][0])
        identifiers = collect_ids(self.store.state()['doc'])
        self.assertEqual(len(identifiers), len(set(identifiers)))

    def _external_pack(self):
        work_ref = {
            'id': 'source-work',
            'role': 'preview',
            'sha256': 'a' * 64,
        }
        shared = {
            **layer(
                'pack-public', '包内公共款',
                positive='公共提示词',
                expressionId='expr-two',
                previews=[{
                    'id': 'public-work-preview',
                    'workRef': {'work_id': 'w-public', 'role': 'preview',
                                'sha256': 'b' * 64},
                }],
            ),
            'views': [layer('pack-public-view', '正面')],
            'styles': [],
        }
        actor = {
            'id': 'source-actor',
            'title': '导入源角色',
            'oc': True,
            'category': '导入',
            'tags': ['导入'],
            'formIds': ['form-existing', 'ghost-form'],
            'traits': '固定',
            'clothes': [],
            'loraLinks': [
                {'name': 'set/import.safetensors', 'strength': 0.5,
                 'clipStrength': 0.2},
            ],
            'wardrobe': {
                'sets': [{
                    **layer(
                        'source-set', '源套装',
                        positive='源提示词', expressionId='expr-one',
                        previews=[{
                            'id': 'missing-work-preview', 'workRef': work_ref,
                        }],
                    ),
                    'views': [{
                        **layer('source-view', '正面',
                                expressionId='expr-two'),
                        'previews': [{
                            'id': 'missing-ref-preview',
                            'ref': {'scope': 'gallery',
                                    'resource_id': 'gone',
                                    'version': 'v1'},
                        }],
                    }],
                    'styles': [],
                }],
                'preset': {
                    'setId': 'source-set',
                    'previewId': 'missing-work-preview',
                    'expressionId': 'ghost-expression',
                },
            },
            'sharedWardrobe': {
                'sets': [],
                'links': [{
                    'setId': 'ghost-public',
                    'override': {'mode': 'append', 'positive': '覆盖',
                                 'expressionId': 'expr-two'},
                }],
            },
        }
        return {
            'format': packs.FORMAT,
            'version': packs.VERSION,
            'character': actor,
            'sharedWardrobe': [shared],
            'expressions': [
                {'id': 'expr-one', 'title': '同名同文', 'text': '相同文本'},
                {'id': 'expr-two', 'title': '同名异文', 'text': '包内文本'},
            ],
            'assets': [],
            'missing': [{'kind': 'lora', 'label': '旧记录', 'reason': '请核对'}],
            'dependencies': {'forms': [{'id': 'ghost-form'}]},
        }

    def test_preflight_merges_expressions_and_reports_missing_external_media(self):
        doc = copy.deepcopy(self.state['doc'])
        doc['characters'] = [form_actor('form-existing', '目标已有形态')]
        doc['expressions'] = [
            {'id': 'different-text', 'title': '同名异文', 'text': '目标文本'},
            {'id': 'same-expression', 'title': '同名同文', 'text': '相同文本'},
        ]
        rev = self.save_doc(doc, label='目标目标')
        package = self._external_pack()
        preview = packs.import_package(
            self.store, {'package': package, 'rev': rev, 'confirm': False})
        report = preview['report']
        self.assertEqual(report['additions']['publicSets'], 1)
        self.assertEqual(report['additions']['expressions'], 1)
        self.assertEqual(report['additions']['previews'], 0)
        missing_pairs = {(item['kind'], item['label']) for item in report['missing']}
        self.assertIn(('publicWardrobe', 'ghost-public'), missing_pairs)
        self.assertIn(('form', 'ghost-form'), missing_pairs)
        self.assertIn(('lora', '旧记录'), missing_pairs)
        self.assertTrue(any(kind == 'preview' for kind, _ in missing_pairs))
        self.assertTrue(any(kind == 'expression'
                            for kind, _ in missing_pairs))
        warnings = {(item['kind'], item['label'], item['reason'])
                    for item in report['warnings']}
        self.assertIn(
            ('expression', '同名异文', '同名表情已存在，导入为「同名异文（导入）」'),
            warnings)
        self.assertIn(
            ('lora', '1 条关联 LoRA',
             '导入保存关联引用，模型文件请在当前运行端核对'),
            warnings)
        self.assertEqual(self.raw_state(), (rev, doc, rev))
        imported = packs.import_package(
            self.store, {'package': package, 'rev': rev, 'confirm': True})
        new_actor = imported['character']
        self.assertEqual(new_actor['formIds'], ['form-existing'])
        self.assertEqual(new_actor['sharedWardrobe']['links'], [])
        self.assertNotIn('previewId', new_actor['wardrobe']['preset'])
        self.assertEqual(
            new_actor['wardrobe']['sets'][0]['views'][0]['expressionId'],
            imported['expressions'][0]['id'])
        self.assertEqual(
            new_actor['wardrobe']['sets'][0]['expressionId'], 'same-expression')
        self.assertEqual(imported['expressions'][0]['title'], '同名异文（导入）')
        self.assertEqual(collect_images(new_actor), [])
        self.assertEqual(
            new_actor['wardrobe']['sets'][0]['views'][0]['previews'], [])

    def test_invalid_packages_are_atomic_for_preflight_and_confirmation(self):
        package = minimal_pack()
        revisions = self.revision_count()
        doc = self.store.state()['doc']
        valid = packs.import_package(
            self.store, {'package': package, 'rev': revisions,
                         'confirm': False})
        self.assertEqual(valid['rev'], revisions)

        cases = []

        def case(name, mutate, confirm=False):
            item = copy.deepcopy(package)
            mutate(item)
            cases.append((name, item, confirm))

        case('unknown top-level', lambda p: p.update(extra=1))
        case('wrong format', lambda p: p.update(format='other'))
        case('wrong version', lambda p: p.update(version=2))
        case('boolean version', lambda p: p.update(version=True))
        case('missing character', lambda p: p.pop('character'))
        case('bad shared wardrobe', lambda p: p.update(sharedWardrobe={}))
        case('bad dependencies', lambda p: p.update(dependencies=[]))

        def duplicate_id(p):
            p['sharedWardrobe'] = [outfit('pack-set', '重复编号', marker='dup')]
        case('duplicate id', duplicate_id)
        case('duplicate id confirm', duplicate_id, confirm=True)

        def string_forms(p):
            p['character']['formIds'] = 'not-a-list'
        case('string forms', string_forms)
        case('string forms confirm', string_forms, confirm=True)

        def duplicate_forms(p):
            p['character']['formIds'] = ['form-b', 'form-b']
        case('duplicate forms', duplicate_forms)

        def bad_missing_shape(p):
            p['missing'] = [{'kind': 'preview', 'label': 'x', 'extra': 1}]
        case('bad missing shape', bad_missing_shape)

        for name, candidate, confirm in cases:
            with self.subTest(name=name):
                before = self.raw_state()
                error = self.assert_cli_error(
                    'bad_param', packs.import_package, self.store,
                    {'package': candidate, 'rev': revisions,
                     'confirm': confirm})
                self.assertEqual(self.raw_state(), before)
                self.assertTrue(str(error))
        self.assertEqual(self.store.state()['doc'], doc)

    def test_size_and_path_bounds_are_enforced_without_writes(self):
        package = minimal_pack()
        rev = self.store.state()['rev']
        raw = b'\x89PNG\r\n\x1a\n' + b'A' * (packs.MAX_ASSET_BYTES - 8)
        exact = asset_for(raw)
        at_limit = copy.deepcopy(package)
        at_limit['assets'] = [exact]
        accepted = packs.import_package(
            self.store, {'package': at_limit, 'rev': rev, 'confirm': False})
        self.assertEqual(accepted['rev'], rev)

        oversized_asset = copy.deepcopy(package)
        oversized_asset['assets'] = [asset_for(b'small', size=packs.MAX_ASSET_BYTES + 1)]
        self.assert_cli_error('bad_param', packs.import_package, self.store,
                              {'package': oversized_asset, 'rev': rev, 'confirm': False})

        too_many = copy.deepcopy(package)
        too_many['assets'] = [{} for _ in range(packs.MAX_ASSET_COUNT + 1)]
        self.assert_cli_error('bad_param', packs.import_package, self.store,
                              {'package': too_many, 'rev': rev, 'confirm': False})

        good = asset_for(b'valid-synthetic')
        mutations = []
        mutations.append(('empty path', lambda item: item.update(path='')))
        mutations.append(('dotdot path',
                          lambda item: item.update(path='previews/../bad.png')))
        mutations.append(('absolute path',
                          lambda item: item.update(path='/' + item['path'])))
        mutations.append(('backslash path',
                          lambda item: item.update(path=item['path'].replace('/', '\\'))))
        mutations.append(('wrong extension',
                          lambda item: item.update(path=item['path'][:-4] + '.gif')))
        mutations.append(('wrong digest',
                          lambda item: item.update(sha256='0' * 64)))
        mutations.append(('wrong size', lambda item: item.update(size=item['size'] + 1)))
        mutations.append(('wrong type', lambda item: item.update(type='image/jpeg')))
        mutations.append(('invalid base64', lambda item: item.update(data='***')))
        for name, mutate in mutations:
            with self.subTest(name=name):
                item = copy.deepcopy(good)
                mutate(item)
                candidate = copy.deepcopy(package)
                candidate['assets'] = [item]
                before = self.raw_state()
                self.assert_cli_error(
                    'bad_param', packs.import_package, self.store,
                    {'package': candidate, 'rev': rev, 'confirm': False})
                self.assertEqual(self.raw_state(), before)
                self.assertEqual(self.store.state()['rev'], rev)

        duplicate = copy.deepcopy(package)
        duplicate['assets'] = [copy.deepcopy(exact), copy.deepcopy(exact)]
        self.assert_cli_error('bad_param', packs.import_package, self.store,
                              {'package': duplicate, 'rev': rev, 'confirm': False})

        too_large = copy.deepcopy(package)
        too_large['dependencies'] = {
            'padding': 'x' * (packs.MAX_PACKAGE_BYTES + 1),
        }
        self.assert_cli_error('bad_param', packs.import_package, self.store,
                              {'package': too_large, 'rev': rev, 'confirm': False})

        over_project = copy.deepcopy(package)
        assets = []
        previews = []
        for index in range(9):
            raw = (b'\x89PNG\r\n\x1a\n' + ('slice-%d-' % index).encode('ascii') +
                   bytes([index]) * 2000)
            raw = raw + b'B' * (packs.MAX_ASSET_BYTES - len(raw))
            item = asset_for(raw)
            assets.append(item)
            previews.append({'id': 'large-preview-%d' % index,
                             'asset': item['path']})
        over_project['assets'] = assets
        over_project['character']['wardrobe']['sets'][0]['previews'] = previews
        error = self.assert_cli_error(
            'bad_param', packs.import_package, self.store,
            {'package': over_project, 'rev': rev, 'confirm': False})
        self.assertIn('8 MiB', str(error))

    def test_export_never_emits_more_than_the_missing_entry_limit(self):
        doc = copy.deepcopy(self.state['doc'])
        doc['characters'] = [{
            'id': 'many-missing-forms',
            'title': '多缺失资源角色',
            'oc': True,
            'category': '合成',
            'tags': [],
            'formIds': ['missing-form-%04d' % index for index in range(1001)],
            'traits': '',
            'clothes': [],
            'wardrobe': {'sets': []},
        }]
        rev = self.save_doc(doc, label='超出缺失上限的合法旧档')
        try:
            package = packs.export_package(
                self.store, {'id': 'many-missing-forms', 'rev': rev})
        except CliError as error:
            self.assertEqual(error.code, 'bad_param')
        else:
            self.assertLessEqual(len(package['missing']), packs.MAX_MISSING,
                                 '导出角色包超过 1000 条缺失项，自身导入会拒绝')

    def test_compact_package_exact_limit_is_accepted_and_over_limit_rejected(self):
        package = minimal_pack()
        rev = self.store.state()['rev']
        assets = []
        for index in range(12):
            raw = bytes([index + 1]) * packs.MAX_ASSET_BYTES
            assets.append(asset_for(raw))
        package['assets'] = assets
        used = len(ws.encode(package).encode())
        remaining = packs.MAX_PACKAGE_BYTES - used
        if remaining > 8000:
            raw_length = (remaining - 300) * 3 // 4
            raw = b'\x89PNG\r\n\x1a\n' + b'C' * (raw_length - 8)
            package['assets'].append(asset_for(raw))
            used = len(ws.encode(package).encode())
        slack = packs.MAX_PACKAGE_BYTES - used
        self.assertGreaterEqual(slack, 0)
        self.assertLessEqual(slack, 256 * 1024 - 64)
        package['dependencies'] = {'padding': ''}
        current = len(ws.encode(package).encode())
        package['dependencies']['padding'] = 'x' * (
            packs.MAX_PACKAGE_BYTES - current)
        self.assertEqual(len(ws.encode(package).encode()),
                         packs.MAX_PACKAGE_BYTES)
        accepted = packs.import_package(
            self.store, {'package': package, 'rev': rev, 'confirm': True})
        self.assertEqual(accepted['rev'], rev + 1)
        over = copy.deepcopy(package)
        over['dependencies']['extra'] = 'x'
        self.assertGreater(len(ws.encode(over).encode()),
                           packs.MAX_PACKAGE_BYTES)
        before = self.raw_state()
        self.assert_cli_error('bad_param', packs.import_package, self.store,
                              {'package': over, 'rev': rev + 1, 'confirm': False})
        self.assertEqual(self.raw_state(), before)

    def test_preflight_then_changed_head_conflicts_without_partial_write(self):
        package = minimal_pack()
        rev = self.store.state()['rev']
        preflight = packs.import_package(
            self.store, {'package': package, 'rev': rev, 'confirm': False})
        self.assertEqual(preflight['rev'], rev)
        doc = self.store.state()['doc']
        doc['series'][0]['notes'] = '并行编辑'
        new_rev = self.save_doc(doc, rev=rev, label='并行编辑')
        count = self.revision_count()
        self.assert_cli_error('conflict', packs.import_package, self.store,
                              {'package': package, 'rev': rev, 'confirm': True})
        self.assertEqual(self.raw_state()[0], new_rev)
        self.assertEqual(self.revision_count(), count)

    def test_concurrent_imports_commit_one_revision_and_one_conflict(self):
        package = minimal_pack()
        rev = self.store.state()['rev']
        barrier = threading.Barrier(2)
        results = []

        def worker():
            store = ws.Store(self.store.base)
            barrier.wait()
            try:
                results.append(('ok', packs.import_package(
                    store, {'package': package, 'rev': rev, 'confirm': True})))
            except CliError as error:
                results.append(('error', error.code))

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(item[0] for item in results), ['error', 'ok'])
        self.assertEqual([item[1] for item in results if item[0] == 'error'],
                         ['conflict'])
        self.assertEqual(self.revision_count(), rev + 1)
        self.assertEqual(len(self.store.state()['doc']['characters']), 1)

    def test_admin_routes_are_registered_and_enforce_local_admin_permission(self):
        class Context:
            def __init__(self, base):
                self.base = base
                self.routes = {}
                self.role = 'admin'
                self.loopback = True
                self.writable = True

            def state_dir(self, name):
                target = self.base / name
                target.mkdir(parents=True, exist_ok=True)
                return target

            def register_retire(self, fn):
                pass

            def register_static(self, *args):
                pass

            def register_panel(self, *args):
                pass

            def register_route(self, method, path, fn):
                self.routes[(method, path)] = fn

            def register_capability(self, *args, **kwargs):
                pass

            def is_loopback(self):
                return self.loopback

            def current_role(self):
                return self.role

            def can_write(self):
                return self.writable

        context = Context(self.base / 'route-state')
        creative_plugin.setup(context)
        names = ('character-history', 'character-version', 'character-restore',
                 'character-export', 'character-import')
        for name in names:
            route = context.routes[('POST', '/api/creative_studio/' + name)]
            self.assertTrue(route.local_browser_only)
            self.assertTrue(route.no_store)
        route = context.routes[('POST', '/api/creative_studio/character-history')]
        context.role = 'guest'
        self.assert_cli_error('forbidden', route,
                              {}, {'id': 'missing'})
        context.role = 'admin'
        context.writable = False
        self.assert_cli_error('forbidden', route,
                              {}, {'id': 'missing'})
        context.writable = True
        context.loopback = False
        self.assert_cli_error('forbidden', route,
                              {}, {'id': 'missing'})


if __name__ == '__main__':
    unittest.main()
