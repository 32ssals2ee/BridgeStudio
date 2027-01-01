"""Synthetic persistence and validation tests for OC wardrobes."""

import copy
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT)]

from agentbridge.output import CliError
from plugins.creative_studio import workspace as ws
from plugins.creative_studio import plugin as creative_plugin
from plugins.creative_studio import character_packages as packages


IMAGE = 'data:image/png;base64,iVBORw0KGgo='


def preview_ref(identifier, resource='res'):
    return {'id': identifier, 'ref': {'scope': 'gallery', 'resource_id': resource, 'version': 'v1'}}


def preview_image(identifier):
    return {'id': identifier, 'image': IMAGE}


def layer(identifier, title, **fields):
    item = {
        'id': identifier,
        'title': title,
        'category': '合成分类',
        'tags': [],
        'mode': 'append',
        'positive': '',
        'negative': '',
    }
    item.update(fields)
    return item


def simple_actor(identifier, marker, *, oc=True):
    return {
        'id': identifier,
        'title': f'角色 {marker}',
        'oc': oc,
        'category': '合成分类',
        'tags': [marker],
        'formIds': [],
        'traits': f'固定特征-{marker}',
        'clothes': [f'旧文字衣-{marker}'],
        'wardrobe': {
            'sets': [{
                **layer(f'set-{identifier}', f'套装 {marker}',
                        positive=f'套装正词-{marker}', negative=f'套装负词-{marker}',
                        previews=[preview_ref(f'pv-{identifier}')]),
                'views': [layer(f'view-{identifier}', '正面')],
                'styles': [],
            }],
        },
    }


class CreativeWardrobeWorkspace(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = ws.Store(Path(tmp.name))
        state = self.store.state()
        self.rev = state['rev']
        self.doc = state['doc']
        self.page = self.doc['series'][0]['pages'][0]

    def save(self, doc, rev=None, label='合成衣柜编辑'):
        return self.store.save({'rev': self.rev if rev is None else rev,
                                'doc': doc, 'label': label})['rev']

    def assert_rejected(self, doc, rev=None):
        before = self.store.state()
        with self.assertRaises(CliError):
            self.save(doc, rev)
        after = self.store.state()
        self.assertEqual(after['rev'], before['rev'])
        self.assertEqual(after['doc'], before['doc'])

    def detailed_oc(self):
        actor = {
            'id': 'oc-a',
            'title': '角色甲',
            'oc': True,
            'category': '原创',
            'tags': ['主角', '礼服'],
            'formIds': ['oc-b'],
            'traits': '固定发色与瞳色',
            'clothes': ['旧文字 · 红裙'],
            'variants': {'hair': ['长直发', '盘发']},
            'wardrobe': {
                'sets': [{
                    **layer('set-a', '仙裙',
                            category='礼服',
                            tags=['晚宴', '正式'],
                            mode='inherit',
                            positive='套装正词',
                            negative='套装负词',
                            hair='套装发型',
                            previews=[preview_image('pv-set-a')]),
                    'views': [
                        layer('view-front-a', '正面',
                              mode='replace',
                              positive='正面视角正词',
                              tags=['棚拍'],
                              previews=[preview_ref('pv-view-a', 'res-view')]),
                        layer('view-back-a', '背面'),
                    ],
                    'styles': [{
                        **layer('style-night-a', '夜礼服',
                                category='变种',
                                tags=['夜场'],
                                mode='append',
                                positive='变种正词',
                                age='成年',
                                accessories='耳坠',
                                other='薄纱',
                                previews=[preview_ref('pv-style-a', 'res-style')]),
                        'views': [{
                            'viewId': 'view-front-a',
                            'mode': 'inherit',
                            'positive': '变种正面正词',
                            'negative': '变种正面负词',
                            'hair': '变种发型',
                            'previews': [preview_image('pv-style-front-a')],
                        }],
                    }],
                }],
                'preset': {
                    'setId': 'set-a',
                    'styleId': 'style-night-a',
                    'viewId': 'view-front-a',
                    'previewId': 'pv-style-front-a',
                    'hair': '默认发型',
                    'age': '默认年龄',
                    'accessories': '',
                    'other': '',
                    'expressionId': 'face-smile',
                },
            },
        }
        return actor

    def test_oc_projection_nested_roundtrip_and_revision_guard(self):
        actors = [self.detailed_oc(), simple_actor('oc-b', '乙'),
                  simple_actor('oc-c', '丙'), simple_actor('oc-d', '丁')]
        hidden = simple_actor('nc-1', '非原创', oc=False)
        hidden.pop('wardrobe')
        self.doc['characters'] = [*actors, hidden]
        self.doc['expressions'] = [{'id': 'face-smile', 'title': '微笑', 'text': 'smile'}]
        self.rev = self.save(self.doc, label='四卡衣柜')

        reopened = ws.Store(self.store.base)
        state = reopened.state()
        self.assertEqual(state['doc']['characters'], [*actors, hidden])
        self.assertEqual(state['doc']['characters'][0]['wardrobe'], actors[0]['wardrobe'])

        result = reopened.wardrobe({})
        self.assertEqual(result['rev'], self.rev)
        self.assertEqual([c['id'] for c in result['characters']], ['oc-a', 'oc-b', 'oc-c', 'oc-d'])
        self.assertNotIn('nc-1', [c['id'] for c in result['characters']])
        self.assertEqual(result['characters'][0]['wardrobe'], actors[0]['wardrobe'])
        self.assertEqual(result['characters'][0]['clothes'], ['旧文字 · 红裙'])
        self.assertEqual(result['expressions'], state['doc']['expressions'])
        self.assertEqual(reopened.wardrobe({'rev': self.rev}), {'rev': self.rev})

        self.doc['characters'][1]['title'] = '角色乙改名'
        newer = self.save(self.doc)
        self.assertGreater(newer, self.rev)
        with self.assertRaises(CliError) as caught:
            reopened.wardrobe({'rev': self.rev})
        self.assertEqual(caught.exception.code, 'conflict')
        self.assertEqual(reopened.wardrobe({})['rev'], newer)

    def test_legacy_character_is_preserved_without_new_default_fields(self):
        legacy = {
            'id': 'legacy-oc',
            'title': '旧版角色',
            'oc': True,
            'traits': '旧固定特征',
            'clothes': ['旧白裙', '旧外套'],
            'lora': '旧备注',
        }
        self.doc['characters'] = [legacy]
        self.rev = self.save(self.doc)
        reopened = ws.Store(self.store.base)
        self.assertEqual(reopened.state()['doc']['characters'], [legacy])
        projected = reopened.wardrobe({})['characters']
        self.assertEqual(projected[0]['id'], 'legacy-oc')
        self.assertEqual(projected[0]['clothes'], ['旧白裙', '旧外套'])
        self.assertNotIn('wardrobe', projected[0])

    def test_layers_accept_all_modes_and_preserve_independent_overrides(self):
        actor = self.detailed_oc()
        outfit = actor['wardrobe']['sets'][0]
        style = outfit['styles'][0]
        override = style['views'][0]
        self.assertEqual((outfit['mode'], style['mode'], override['mode']), ('inherit', 'append', 'inherit'))
        outfit['views'][0]['mode'] = 'replace'
        self.doc['characters'] = [actor]
        self.rev = self.save(self.doc)

        reopened = ws.Store(self.store.base).state()['doc']['characters'][0]
        self.assertEqual(reopened['wardrobe'], actor['wardrobe'])
        self.assertEqual(reopened['wardrobe']['sets'][0]['styles'][0]['views'][0]['hair'], '变种发型')
        self.assertEqual(reopened['wardrobe']['sets'][0]['views'][0]['mode'], 'replace')

        bad = copy.deepcopy(self.doc)
        bad['characters'][0]['wardrobe']['sets'][0]['styles'][0]['views'][0]['mode'] = 'merge'
        self.assert_rejected(bad, self.rev)

    def test_preset_and_look_references_stay_inside_their_owner(self):
        first = self.detailed_oc()
        second = simple_actor('oc-b', '乙')
        self.doc['characters'] = [first, second]
        self.rev = self.save(self.doc)

        invalid_presets = [
            {'setId': 'missing-set'},
            {'setId': 'set-a', 'styleId': 'missing-style'},
            {'setId': 'set-a', 'viewId': 'missing-view'},
            {'setId': 'set-a', 'previewId': 'missing-preview'},
            {'setId': 'set-oc-b'},
        ]
        for preset in invalid_presets:
            with self.subTest(preset=preset):
                bad = copy.deepcopy(self.doc)
                bad['characters'][0]['wardrobe']['preset'] = preset
                self.assert_rejected(bad, self.rev)

        bad = copy.deepcopy(self.doc)
        bad['characters'][0]['wardrobe']['preset'] = {
            'setId': 'set-a', 'styleId': 'style-night-a', 'previewId': 'pv-view-a'}
        self.assert_rejected(bad, self.rev)

    def test_previews_require_exactly_one_valid_source(self):
        self.doc['characters'] = [self.detailed_oc()]
        self.rev = self.save(self.doc)
        bad_previews = [
            {'id': 'pv-bad-both', 'ref': {'scope': 'gallery', 'resource_id': 'r', 'version': 'v'}, 'image': IMAGE},
            {'id': 'pv-bad-none'},
            {'id': 'pv-bad-ref-missing', 'ref': {'scope': 'gallery', 'resource_id': 'r'}},
            {'id': 'pv-bad-ref-extra', 'ref': {'scope': 'gallery', 'resource_id': 'r', 'version': 'v', 'path': 'x'}},
            {'id': 'pv-bad-ref-empty', 'ref': {'scope': '', 'resource_id': 'r', 'version': 'v'}},
            {'id': 'pv-bad-image', 'image': 'data:text/plain;base64,AAAA'},
        ]
        for preview in bad_previews:
            with self.subTest(preview=preview['id']):
                bad = copy.deepcopy(self.doc)
                bad['characters'][0]['wardrobe']['sets'][0]['previews'].append(preview)
                self.assert_rejected(bad, self.rev)

    def test_project_wide_ids_and_view_overrides_reject_duplicates_or_unknown(self):
        self.doc['characters'] = [self.detailed_oc(), simple_actor('oc-b', '乙')]
        self.rev = self.save(self.doc)

        duplicate_preview = copy.deepcopy(self.doc)
        duplicate_preview['characters'][1]['wardrobe']['sets'][0]['previews'][0]['id'] = 'pv-set-a'
        self.assert_rejected(duplicate_preview, self.rev)

        duplicate_character_id = copy.deepcopy(self.doc)
        duplicate_character_id['characters'][1]['wardrobe']['sets'][0]['id'] = 'oc-a'
        self.assert_rejected(duplicate_character_id, self.rev)

        duplicate_view = copy.deepcopy(self.doc)
        duplicate_view['characters'][0]['wardrobe']['sets'][0]['styles'][0]['views'].append({
            'viewId': 'view-front-a', 'mode': 'append'})
        self.assert_rejected(duplicate_view, self.rev)

        unknown_view = copy.deepcopy(self.doc)
        unknown_view['characters'][0]['wardrobe']['sets'][0]['styles'][0]['views'][0]['viewId'] = 'view-missing'
        self.assert_rejected(unknown_view, self.rev)

    def test_look_fields_validate_before_replacing_head(self):
        actor = self.detailed_oc()
        self.doc['characters'] = [actor]
        self.rev = self.save(self.doc)

        bad_looks = [
            {},
            {'setId': 'bad id'},
            {'setId': 'set-a', 'styleId': 7},
            {'setId': 'set-a', 'hair': 7},
            {'setId': 'set-a', 'expressionId': 'bad id'},
        ]
        for look in bad_looks:
            with self.subTest(look=look):
                bad = copy.deepcopy(self.doc)
                self.page = bad['series'][0]['pages'][0]
                self.page['sections'][0]['characterUse'] = {
                    'id': 'oc-a', 'look': look, 'negative': '合成负词'}
                self.assert_rejected(bad, self.rev)

        empty_expression = copy.deepcopy(self.doc)
        section = empty_expression['series'][0]['pages'][0]['sections'][0]
        section['characterUse'] = {
            'id': 'oc-a',
            'look': {'setId': 'set-a', 'expressionId': ''},
            'negative': '',
        }
        self.save(empty_expression, self.rev)

    def test_page_negative_combines_manual_and_look_contributions_in_order(self):
        actor = self.detailed_oc()
        self.doc['characters'] = [actor]
        self.page['negative'] = '手写负词'
        self.page['sections'][0].update({
            'text': '已穿戴正文',
            'characterUse': {
                'id': 'oc-a',
                'look': {'setId': 'set-a', 'styleId': 'style-night-a', 'viewId': 'view-front-a'},
                'negative': '',
            },
        })
        self.page['sections'][1]['characterUse'] = {
            'id': 'oc-a',
            'look': {'setId': 'set-a', 'viewId': 'view-back-a'},
            'negative': '角色负词一',
        }
        self.page['sections'][2]['characterUse'] = {
            'id': 'oc-a',
            'look': {'setId': 'set-a'},
            'negative': '角色负词二',
        }
        self.assertEqual(ws.page_negative(self.page), '手写负词\n角色负词一\n角色负词二')
        self.rev = self.save(self.doc)
        self.assertEqual(self.store.page({'id': self.page['id']})['negative'],
                         '手写负词\n角色负词一\n角色负词二')

        self.page['negative'] = ''
        self.assertEqual(ws.page_negative(self.page), '角色负词一\n角色负词二')
        self.assertEqual(self.page['negative'], '')

    def test_locked_section_rejects_look_change_and_history_restores_exact_revision(self):
        actor = self.detailed_oc()
        self.doc['characters'] = [actor]
        original_text = self.page['sections'][0]['text']
        before_lock = self.save(self.doc, label='衣柜初稿')
        self.rev = before_lock

        self.page['sections'][0].update({
            'text': '锁定正文',
            'locked': True,
            'characterUse': {
                'id': 'oc-a',
                'look': {'setId': 'set-a'},
                'negative': '锁定负词',
            },
        })
        locked = self.save(self.doc, label='锁定穿着')
        locked_doc = copy.deepcopy(self.doc)

        attempted = copy.deepcopy(self.doc)
        attempted['series'][0]['pages'][0]['sections'][0]['text'] = '不应写入'
        attempted['series'][0]['pages'][0]['sections'][0]['characterUse']['look']['viewId'] = 'view-back-a'
        self.assert_rejected(attempted, locked)

        restored = self.store.save({'rev': locked, 'restore': before_lock})
        self.assertEqual(restored['rev'], before_lock)
        old_doc = ws.Store(self.store.base).state()['doc']
        self.assertEqual(old_doc['series'][0]['pages'][0]['sections'][0]['text'], original_text)
        self.assertFalse(old_doc['series'][0]['pages'][0]['sections'][0]['locked'])

        back = self.store.save({'rev': before_lock, 'restore': locked})
        self.assertEqual(back['rev'], locked)
        self.assertEqual(back['doc'], locked_doc)

    def test_legacy_negative_and_absent_wardrobe_fields_stay_compatible(self):
        legacy = {
            'id': 'legacy-visible',
            'title': '旧版可见角色',
            'oc': True,
            'clothes': ['旧文字服装'],
        }
        self.doc['characters'] = [legacy]
        self.page['negative'] = '旧手写反向'
        self.page['sections'][0]['translation'] = '旧翻译保留'
        self.rev = self.save(self.doc)
        reopened = ws.Store(self.store.base).state()
        self.assertEqual(reopened['doc'], self.doc)
        self.assertEqual(ws.page_negative(reopened['doc']['series'][0]['pages'][0]), '旧手写反向')

    def test_wardrobe_route_requires_local_admin_and_returns_projected_revision(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name) / 'creative'

        class Context:
            local = True
            role = 'admin'
            write = True
            routes = {}

            def state_dir(self, name):
                if name != 'creative_studio':
                    raise AssertionError(name)
                return base

            def register_retire(self, callback):
                self.retire = callback

            def register_static(self, prefix, folder):
                self.static = (prefix, folder)

            def register_panel(self, panel):
                self.panel = panel

            def register_route(self, method, path, handler):
                self.routes[(method, path)] = handler

            def register_capability(self, *args, **kwargs):
                pass

            def is_loopback(self):
                return self.local

            def current_role(self):
                return self.role

            def can_write(self):
                return self.write

        ctx = Context()
        creative_plugin.setup(ctx)
        route = ctx.routes[('POST', '/api/creative_studio/wardrobe')]
        self.assertTrue(getattr(route, 'local_browser_only', False))
        self.assertTrue(getattr(route, 'no_store', False))

        store = ws.Store(base)
        state = store.state()
        state['doc']['characters'] = [
            simple_actor('oc-route', '路由'), simple_actor('nc-route', '隐藏', oc=False)]
        rev = store.save({'rev': state['rev'], 'doc': state['doc'], 'label': '路由合成衣柜'})['rev']
        result = route({}, {})
        self.assertEqual(result['rev'], rev)
        self.assertEqual([c['id'] for c in result['characters']], ['oc-route'])
        self.assertEqual(route({}, {'rev': rev}), {'rev': rev})

        for local, role, write in ((False, 'admin', True), (True, 'viewer', True), (True, 'admin', False)):
            with self.subTest(local=local, role=role, write=write):
                ctx.local, ctx.role, ctx.write = local, role, write
                with self.assertRaises(CliError) as caught:
                    route({}, {})
                self.assertEqual(caught.exception.code, 'forbidden')
        ctx.local, ctx.role, ctx.write = True, 'admin', True

        state['doc']['characters'][0]['title'] = '角色改名'
        newer = store.save({'rev': rev, 'doc': state['doc'], 'label': '路由更新'})['rev']
        with self.assertRaises(CliError) as caught:
            route({}, {'rev': rev})
        self.assertEqual(caught.exception.code, 'conflict')
        self.assertEqual(route({}, {'rev': newer}), {'rev': newer})

    def test_default_choices_validate_text_outfits_and_reject_bad_shapes_atomically(self):
        text_actor = simple_actor('text-a', '甲')
        text_actor['defaultChoice'] = {
            'hair': '短发', 'clothes': '旧文字衣-甲', 'expressionId': 'face-text', 'includeLoras': False,
        }
        outfit_actor = self.detailed_oc()
        outfit_actor['defaultChoice'] = {
            'look': {'setId': 'set-a', 'styleId': 'style-night-a', 'viewId': 'view-front-a',
                     'previewId': 'pv-set-a', 'hair': '盘发'},
            'includeLoras': True,
        }
        self.doc['characters'] = [text_actor, outfit_actor]
        self.rev = self.save(self.doc)
        reopened = ws.Store(self.store.base).state()['doc']['characters']
        self.assertEqual(reopened[0]['defaultChoice'], text_actor['defaultChoice'])
        self.assertEqual(reopened[1]['defaultChoice'], outfit_actor['defaultChoice'])

        invalid = [
            {},
            {'includeLoras': 1},
            {'includeLoras': True, 'look': {'setId': 'set-a'}, 'hair': 'conflict'},
            {'includeLoras': True, 'look': {'setId': 'set-a', 'positive': 'not allowed'}},
            {'includeLoras': True, 'look': {'setId': ''}},
            {'includeLoras': True, 'expressionId': 'bad id!'},
            {'includeLoras': True, 'clothes': 3},
            {'includeLoras': True, 'unknown': 'shape'},
        ]
        for choice in invalid:
            with self.subTest(choice=choice):
                bad = copy.deepcopy(self.doc)
                bad['characters'][0]['defaultChoice'] = choice
                self.assert_rejected(bad, self.rev)

    def test_cast_templates_validate_order_weights_boundaries_and_duplicate_titles(self):
        self.doc['characters'] = [simple_actor('actor-a', '甲'), simple_actor('actor-b', '乙')]
        self.doc = copy.deepcopy(self.doc)
        template = {
            'id': 'cast-one', 'title': '双人同场',
            'rows': [
                {'title': '角色 · 甲', 'text': '甲正文',
                 'characterUse': {'id': 'actor-a', 'hair': '盘发',
                                  'loraLinks': [{'name': 'sub/a.safetensors', 'strength': 0.75,
                                                 'clipStrength': -0.25}]}},
                {'title': '角色 · 乙', 'text': '乙正文',
                 'characterUse': {'id': 'actor-b', 'negative': '乙随装反向', 'clothes': '斗篷',
                                  'loraLinks': [{'name': 'sub/b.safetensors', 'strength': 1.1,
                                                 'clipStrength': 0.4}]}},
            ],
        }
        self.doc['castTemplates'] = [template]
        self.rev = self.save(self.doc)
        reopened = ws.Store(self.store.base).state()['doc']['castTemplates']
        self.assertEqual(reopened, [template])
        self.assertEqual([row['characterUse']['id'] for row in reopened[0]['rows']], ['actor-a', 'actor-b'])
        self.assertEqual(reopened[0]['rows'][0]['characterUse']['loraLinks'][0]['clipStrength'], -0.25)
        self.assertEqual(reopened[0]['rows'][1]['characterUse']['negative'], '乙随装反向')

        invalid = []
        duplicate = copy.deepcopy(template)
        duplicate['id'] = 'cast-two'
        duplicate['title'] = ' 双人同场 '
        invalid.append(('duplicate-title', [template, duplicate]))
        one_actor = copy.deepcopy(template)
        one_actor['id'] = 'cast-two'
        one_actor['title'] = '同一角色'
        one_actor['rows'][1]['characterUse']['id'] = 'actor-a'
        invalid.append(('one-actor', [one_actor]))
        too_few = copy.deepcopy(template)
        too_few['id'] = 'cast-two'
        too_few['title'] = '单人'
        too_few['rows'] = too_few['rows'][:1]
        invalid.append(('one-row', [too_few]))
        blank_text = copy.deepcopy(template)
        blank_text['id'] = 'cast-two'
        blank_text['title'] = '空正文'
        blank_text['rows'][0]['text'] = '   '
        invalid.append(('blank-text', [blank_text]))
        extra = copy.deepcopy(template)
        extra['id'] = 'cast-two'
        extra['title'] = '额外字段'
        extra['rows'][0]['unexpected'] = True
        invalid.append(('extra-field', [extra]))
        many = copy.deepcopy(template)
        many['id'] = 'cast-two'
        many['title'] = '超长列表'
        many['rows'] = [copy.deepcopy(template['rows'][index % 2]) for index in range(51)]
        for index, row in enumerate(many['rows']):
            row['text'] = f'正文 {index}'
            row['characterUse']['id'] = 'actor-a' if index % 2 == 0 else 'actor-b'
        invalid.append(('too-many-rows', [many]))
        negative = copy.deepcopy(template)
        negative['id'] = 'cast-two'
        negative['title'] = '反向超长'
        negative['rows'][0]['characterUse'].update(
            look={'setId': 'set-a', 'styleId': 'style-night-a'}, negative='反' * ws.MAX_PROMPT_CHARS)
        negative['rows'][1]['characterUse']['look'] = {'setId': 'set-a'}
        invalid.append(('negative-overflow', [negative]))
        for label, templates in invalid:
            with self.subTest(case=label):
                bad = copy.deepcopy(self.doc)
                bad['castTemplates'] = templates
                self.assert_rejected(bad, self.rev)

    def test_character_package_exports_default_outfit_and_remaps_default_references(self):
        public = {
            **layer('pub-set', '公共礼服', positive='公共正词', negative='公共负词',
                    previews=[preview_image('pv-pub-set')]),
            'views': [layer('pub-view', '正面', previews=[preview_image('pv-pub-view')])],
            'styles': [{**layer('pub-style', '夜款', previews=[preview_image('pv-pub-style')]), 'views': []}],
        }
        actor = simple_actor('take-a', '甲', oc=False)
        actor['defaultChoice'] = {
            'look': {'scope': 'shared', 'setId': 'pub-set', 'styleId': 'pub-style',
                     'viewId': 'pub-view', 'previewId': 'pv-pub-view', 'expressionId': 'face-a'},
            'includeLoras': True,
        }
        expression = {'id': 'face-a', 'title': '微笑', 'text': 'gentle smile'}
        self.doc['sharedWardrobe'] = {'sets': [public]}
        self.doc['characters'] = [actor]
        self.doc['expressions'] = [expression]
        self.rev = self.save(self.doc)
        pack = packages.export_package(self.store, {'id': 'take-a'})
        self.assertEqual([item['id'] for item in pack['sharedWardrobe']], ['pub-set'],
                         'a default shared outfit is exported even without an explicit link or copy')
        self.assertEqual([item['id'] for item in pack['expressions']], ['face-a'])
        self.assertEqual(pack['character']['defaultChoice']['look']['setId'], 'pub-set')

        destination = copy.deepcopy(self.doc)
        destination['characters'] = []
        destination['sharedWardrobe'] = {'sets': []}
        destination['expressions'] = []
        prepared = packages._prepare_import(destination, copy.deepcopy(pack))
        new_actor = prepared['character']
        new_public, = prepared['sharedWardrobe']
        new_expression, = prepared['expressions']
        look = new_actor['defaultChoice']['look']
        self.assertNotEqual(new_public['id'], 'pub-set')
        self.assertNotEqual(new_expression['id'], 'face-a')
        self.assertEqual(look['setId'], new_public['id'])
        self.assertEqual(look['styleId'], new_public['styles'][0]['id'])
        self.assertEqual(look['viewId'], new_public['views'][0]['id'])
        self.assertEqual(look['previewId'], new_public['views'][0]['previews'][0]['id'])
        self.assertEqual(look['expressionId'], new_expression['id'])
        self.assertEqual(new_actor['defaultChoice']['includeLoras'], True)

        broken = copy.deepcopy(pack)
        broken['character']['defaultChoice']['look']['previewId'] = 'missing-preview'
        cleaned = packages._prepare_import(copy.deepcopy(destination), broken)
        self.assertNotIn('previewId', cleaned['character']['defaultChoice']['look'])
        self.assertEqual(cleaned['character']['defaultChoice']['includeLoras'], True)


if __name__ == '__main__':
    unittest.main()
