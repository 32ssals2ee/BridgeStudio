"""Isolated persistence and validation acceptance for shared wardrobes."""

import copy
import tempfile
import unittest
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT)]

from agentbridge.output import CliError
from plugins.creative_studio import plugin as creative_plugin
from plugins.creative_studio import workspace as ws


IMAGE = 'data:image/png;base64,iVBORw0KGgo='


def preview_image(identifier):
    return {'id': identifier, 'image': IMAGE}


def preview_ref(identifier, resource='asset'):
    return {
        'id': identifier,
        'ref': {'scope': 'gallery', 'resource_id': resource, 'version': 'v1'},
    }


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


def outfit(prefix, title, positive, *, preview_id=None):
    return {
        **layer(
            f'{prefix}-set',
            title,
            positive=f'{positive}套装',
            negative=f'{positive}负词',
            previews=[preview_image(preview_id or f'{prefix}-pv-set')],
        ),
        'views': [
            layer(
                f'{prefix}-view',
                '正面',
                positive=f'{positive}视角',
                previews=[preview_ref(f'{prefix}-pv-view', f'{prefix}-view-res')],
            ),
            layer(f'{prefix}-back', '背面'),
        ],
        'styles': [{
            **layer(
                f'{prefix}-style',
                f'{title}变种',
                category='变种分类',
                tags=['合成变种'],
                positive=f'{positive}变种',
                negative=f'{positive}变种负词',
                hair='变种发型',
                previews=[preview_ref(f'{prefix}-pv-style', f'{prefix}-style-res')],
            ),
            'views': [{
                'viewId': f'{prefix}-view',
                'mode': 'append',
                'positive': f'{positive}交叠',
                'negative': f'{positive}交叠负词',
                'other': '交叠其他',
                'previews': [preview_image(f'{prefix}-pv-overlay')],
            }],
        }],
    }


def actor(identifier, title, *, oc=True, wardrobe=None, shared_sets=None, links=None):
    item = {
        'id': identifier,
        'title': title,
        'oc': oc,
        'category': '合成角色',
        'tags': ['合成'],
        'formIds': [],
        'traits': f'固定-{title}',
        'clothes': [f'旧文字衣-{title}'],
        'variants': {'hair': ['可选发型'], 'accessories': ['可选饰品']},
    }
    if wardrobe is not None:
        item['wardrobe'] = wardrobe
    if shared_sets is not None or links is not None:
        item['sharedWardrobe'] = {}
        if shared_sets is not None:
            item['sharedWardrobe']['sets'] = shared_sets
        if links is not None:
            item['sharedWardrobe']['links'] = links
    return item


class CreativeSharedWardrobe(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = ws.Store(Path(tmp.name) / 'creative')
        state = self.store.state()
        self.rev = state['rev']
        self.doc = state['doc']

    def save(self, doc, rev=None, label='共享衣柜合成验收'):
        result = self.store.save({
            'rev': self.rev if rev is None else rev,
            'doc': doc,
            'label': label,
        })
        return result['rev']

    def assert_rejected(self, doc, rev=None):
        before = self.store.state()
        with self.assertRaises(CliError):
            self.save(doc, rev)
        after = self.store.state()
        self.assertEqual(after['rev'], before['rev'])
        self.assertEqual(after['doc'], before['doc'])

    def valid_shared_document(self):
        public = outfit('pub', '公共礼服', '公共')
        private = outfit('oc', '原创专属', '专属')
        copied = outfit('copy', '独立副本', '副本')
        original = actor('oc-a', '原创甲', wardrobe={'sets': [private]},
                         shared_sets=[], links=[{'setId': 'pub-set'}])
        normal = actor(
            'nc-1',
            '普通乙',
            oc=False,
            wardrobe={'sets': [outfit('legacy', '普通旧衣柜', '旧档')]},
            shared_sets=[copied],
            links=[{
                'setId': 'pub-set',
                'override': {
                    'mode': 'append',
                    'positive': '普通角色追加',
                    'negative': '',
                    'hair': '覆盖发型',
                    'age': '成年',
                    'accessories': '',
                    'other': '覆盖其他',
                    'expressionId': '',
                },
            }],
        )
        self.doc['characters'] = [original, normal]
        self.doc['expressions'] = [{'id': 'face-smile', 'title': '微笑', 'text': '微笑词'}]
        self.doc['sharedWardrobe'] = {'sets': [public]}
        return self.doc

    def test_projection_switches_for_public_library_and_hides_old_ordinary_wardrobe(self):
        private_oc = outfit('oc', '原创专属', '专属')
        private_normal = outfit('nc-old', '普通旧专属', '旧档')
        original = actor('oc-a', '原创甲', wardrobe={'sets': [private_oc]})
        normal = actor('nc-1', '普通乙', oc=False,
                       wardrobe={'sets': [private_normal]})
        self.doc['characters'] = [original, normal]
        self.rev = self.save(self.doc)

        reopened = ws.Store(self.store.base)
        legacy = reopened.wardrobe({})
        self.assertEqual(legacy['rev'], self.rev)
        self.assertEqual([item['id'] for item in legacy['characters']], ['oc-a'])
        self.assertEqual(legacy['characters'][0]['wardrobe'], original['wardrobe'])
        self.assertEqual(reopened.state()['doc']['characters'][1]['wardrobe'],
                         normal['wardrobe'])

        self.doc['sharedWardrobe'] = {'sets': []}
        self.rev = self.save(self.doc)
        empty_public = ws.Store(self.store.base).wardrobe({})
        self.assertEqual([item['id'] for item in empty_public['characters']], ['oc-a'])

        public = outfit('pub', '公共礼服', '公共')
        copied = outfit('copy', '普通独立副本', '副本')
        override = {
            'mode': 'replace',
            'positive': '普通替换',
            'negative': '',
            'hair': '',
            'accessories': '角色饰品',
            'expressionId': 'face-smile',
        }
        normal['sharedWardrobe'] = {
            'sets': [copied],
            'links': [{'setId': 'pub-set', 'override': override}],
        }
        original['sharedWardrobe'] = {'sets': [], 'links': [{'setId': 'pub-set'}]}
        self.doc['sharedWardrobe'] = {'sets': [public]}
        self.rev = self.save(self.doc)

        reopened = ws.Store(self.store.base)
        state = reopened.state()
        self.assertEqual(state['doc'], self.doc)
        self.assertEqual(state['doc']['characters'][1]['wardrobe'], normal['wardrobe'])

        projected = reopened.wardrobe({})
        self.assertEqual([item['id'] for item in projected['characters']],
                         ['oc-a', 'nc-1'])
        by_id = {item['id']: item for item in projected['characters']}
        self.assertEqual(by_id['oc-a']['wardrobe'], original['wardrobe'])
        self.assertNotIn('wardrobe', by_id['nc-1'])
        self.assertEqual(by_id['nc-1']['sharedWardrobe'], normal['sharedWardrobe'])
        self.assertEqual(by_id['nc-1']['clothes'], normal['clothes'])
        self.assertEqual(projected.get('sharedWardrobe', {}).get('sets'), [public])

        self.assertEqual(reopened.wardrobe({'rev': self.rev}), {'rev': self.rev})
        with self.assertRaises(CliError) as caught:
            reopened.wardrobe({'rev': self.rev - 1})
        self.assertEqual(caught.exception.code, 'conflict')

    def test_legacy_oc_project_and_public_creation_without_any_characters(self):
        legacy_oc = actor('legacy-oc', '旧版原创', wardrobe={
            'sets': [outfit('legacy-private', '旧版专属', '旧版')],
            'preset': {'setId': 'legacy-private-set', 'viewId': 'legacy-private-view'},
        })
        legacy_oc.pop('sharedWardrobe', None)
        self.doc['characters'] = [legacy_oc]
        self.rev = self.save(self.doc)
        reopened = ws.Store(self.store.base)
        legacy = reopened.wardrobe({})
        self.assertEqual([item['id'] for item in legacy['characters']], ['legacy-oc'])
        self.assertEqual(legacy['characters'][0]['wardrobe'], legacy_oc['wardrobe'])
        self.assertNotIn('sharedWardrobe', legacy)
        self.assertEqual(legacy['characters'][0]['clothes'], legacy_oc['clothes'])

        public = outfit('solo', '空角色公共款', '公共')
        self.doc['characters'] = []
        self.doc['sharedWardrobe'] = {'sets': [public]}
        self.rev = self.save(self.doc)
        empty = ws.Store(self.store.base)
        self.assertEqual(empty.state()['doc']['characters'], [])
        self.assertEqual(empty.state()['doc']['sharedWardrobe']['sets'], [public])
        projected = empty.wardrobe({})
        self.assertEqual(projected['characters'], [])
        self.assertEqual(projected.get('sharedWardrobe', {}).get('sets'), [public])

    def test_links_and_overrides_reject_duplicates_foreign_refs_and_bad_shapes(self):
        self.valid_shared_document()
        self.rev = self.save(self.doc)

        mutations = []

        def mutation(name, change):
            mutations.append((name, change))

        mutation('links-not-list', lambda doc: doc['characters'][1]['sharedWardrobe'].update(links={}))
        mutation('link-not-object', lambda doc: doc['characters'][1]['sharedWardrobe']['links'].append('pub-set'))
        mutation('duplicate-link', lambda doc: doc['characters'][1]['sharedWardrobe']['links'].append({
            'setId': 'pub-set',
        }))
        mutation('unknown-public-link', lambda doc: doc['characters'][1]['sharedWardrobe']['links'].append({
            'setId': 'pub-missing',
        }))
        mutation('link-to-own-copy', lambda doc: doc['characters'][1]['sharedWardrobe']['links'].append({
            'setId': 'copy-set',
        }))
        mutation('link-to-private', lambda doc: doc['characters'][1]['sharedWardrobe']['links'].append({
            'setId': 'legacy-set',
        }))
        mutation('override-not-object', lambda doc: doc['characters'][1]['sharedWardrobe']['links'][0].update(
            override=[]))
        mutation('override-bad-mode', lambda doc: doc['characters'][1]['sharedWardrobe']['links'][0]['override'].update(
            mode='merge'))
        mutation('override-positive-not-text',
                 lambda doc: doc['characters'][1]['sharedWardrobe']['links'][0]['override'].update(positive=7))
        mutation('override-hair-not-text',
                 lambda doc: doc['characters'][1]['sharedWardrobe']['links'][0]['override'].update(hair=['发']))
        mutation('override-expression-bad-id',
                 lambda doc: doc['characters'][1]['sharedWardrobe']['links'][0]['override'].update(
                     expressionId='bad id'))
        mutation('shared-wardrobe-not-object',
                 lambda doc: doc['characters'][1].update(sharedWardrobe=[]))
        mutation('shared-sets-not-list',
                 lambda doc: doc['characters'][1]['sharedWardrobe'].update(sets={}))
        mutation('page-look-bad-scope',
                 lambda doc: doc['series'][0]['pages'][0]['sections'][0].update(characterUse={
                     'id': 'nc-1',
                     'look': {'scope': 'global', 'setId': 'pub-set'},
                     'negative': '',
                 }))

        for name, change in mutations:
            with self.subTest(name=name):
                bad = copy.deepcopy(self.doc)
                change(bad)
                self.assert_rejected(bad, self.rev)

        valid = copy.deepcopy(self.doc)
        valid['characters'][1]['sharedWardrobe']['links'][0]['override']['expressionId'] = 'face-smile'
        valid['series'][0]['pages'][0]['sections'][0]['characterUse'] = {
            'id': 'nc-1',
            'look': {'scope': 'shared', 'setId': 'pub-set', 'viewId': 'pub-view'},
            'negative': '共享负词快照',
        }
        newer = self.save(valid)
        self.assertGreater(newer, self.rev)

    def test_all_hierarchical_ids_are_unique_across_exclusive_public_and_copies(self):
        self.valid_shared_document()
        self.rev = self.save(self.doc)

        mutations = [
            ('public-set-collides-private',
             lambda doc: doc['sharedWardrobe']['sets'][0].update(id='oc-set')),
            ('public-style-collides-private-view',
             lambda doc: doc['sharedWardrobe']['sets'][0]['styles'][0].update(id='oc-view')),
            ('public-preview-collides-private-preview',
             lambda doc: doc['sharedWardrobe']['sets'][0]['previews'][0].update(id='oc-pv-set')),
            ('copy-set-collides-public-set',
             lambda doc: doc['characters'][1]['sharedWardrobe']['sets'][0].update(id='pub-set')),
            ('copy-style-collides-private-set',
             lambda doc: doc['characters'][1]['sharedWardrobe']['sets'][0]['styles'][0].update(id='oc-set')),
            ('copy-preview-collides-public-style',
             lambda doc: doc['characters'][1]['sharedWardrobe']['sets'][0]['previews'][0].update(
                 id='pub-style')),
            ('duplicate-public-set-in-library',
             lambda doc: doc['sharedWardrobe']['sets'].append(copy.deepcopy(doc['sharedWardrobe']['sets'][0]))),
        ]
        for name, change in mutations:
            with self.subTest(name=name):
                bad = copy.deepcopy(self.doc)
                change(bad)
                self.assert_rejected(bad, self.rev)

    def test_public_and_independent_bad_layers_use_the_same_validation(self):
        self.valid_shared_document()
        self.rev = self.save(self.doc)

        mutations = [
            ('public-root-not-object',
             lambda doc: doc.update(sharedWardrobe=[])),
            ('public-sets-not-list',
             lambda doc: doc['sharedWardrobe'].update(sets={})),
            ('public-set-missing-title',
             lambda doc: doc['sharedWardrobe']['sets'][0].pop('title')),
            ('public-invalid-mode',
             lambda doc: doc['sharedWardrobe']['sets'][0].update(mode='merge')),
            ('public-duplicate-tags',
             lambda doc: doc['sharedWardrobe']['sets'][0].update(tags=['同', '同'])),
            ('public-overlay-unknown-view',
             lambda doc: doc['sharedWardrobe']['sets'][0]['styles'][0]['views'][0].update(viewId='missing')),
            ('public-preview-both-sources',
             lambda doc: doc['sharedWardrobe']['sets'][0]['previews'][0].update(
                 ref={'scope': 'gallery', 'resource_id': 'both', 'version': 'v1'})),
            ('public-preview-bad-image',
             lambda doc: doc['sharedWardrobe']['sets'][0]['previews'][0].update(image='data:text/plain;base64,AA==')),
            ('public-duplicate-preview-id',
             lambda doc: doc['sharedWardrobe']['sets'][0]['styles'][0]['previews'].append(
                 copy.deepcopy(doc['sharedWardrobe']['sets'][0]['styles'][0]['previews'][0]))),
            ('copy-duplicate-view-overrides',
             lambda doc: doc['characters'][1]['sharedWardrobe']['sets'][0]['styles'][0]['views'].append({
                 'viewId': 'copy-view',
                 'mode': 'append',
             })),
            ('copy-missing-style-title',
             lambda doc: doc['characters'][1]['sharedWardrobe']['sets'][0]['styles'][0].pop('title')),
        ]
        for name, change in mutations:
            with self.subTest(name=name):
                bad = copy.deepcopy(self.doc)
                change(bad)
                self.assert_rejected(bad, self.rev)

    def test_linked_public_delete_requires_unlink_but_page_snapshot_survives(self):
        self.valid_shared_document()
        section = self.doc['series'][0]['pages'][0]['sections'][0]
        section.update(
            text='已穿戴公共服装的文字快照',
            characterUse={
                'id': 'nc-1',
                'look': {'scope': 'shared', 'setId': 'pub-set'},
                'negative': '快照负词',
            },
        )
        self.rev = self.save(self.doc)

        delete_while_linked = copy.deepcopy(self.doc)
        delete_while_linked['sharedWardrobe']['sets'] = []
        self.assert_rejected(delete_while_linked, self.rev)

        rename_while_linked = copy.deepcopy(self.doc)
        rename_while_linked['sharedWardrobe']['sets'][0]['id'] = 'pub-renamed'
        self.assert_rejected(rename_while_linked, self.rev)

        unlinked = copy.deepcopy(self.doc)
        for character in unlinked['characters']:
            if 'sharedWardrobe' in character:
                character['sharedWardrobe']['links'] = []
        self.rev = self.save(unlinked)
        removed = copy.deepcopy(unlinked)
        removed['sharedWardrobe']['sets'] = []
        self.rev = self.save(removed)

        reopened = ws.Store(self.store.base).state()
        reopened_section = reopened['doc']['series'][0]['pages'][0]['sections'][0]
        self.assertEqual(reopened_section['text'], '已穿戴公共服装的文字快照')
        self.assertEqual(reopened_section['characterUse']['look']['scope'], 'shared')
        self.assertEqual(reopened_section['characterUse']['look']['setId'], 'pub-set')
        self.assertEqual(reopened_section['characterUse']['negative'], '快照负词')

    def test_source_updates_do_not_modify_independent_copies_or_other_overrides(self):
        self.valid_shared_document()
        second = actor(
            'nc-2',
            '普通丙',
            oc=False,
            shared_sets=[outfit('copy-two', '另一独立副本', '副本二')],
            links=[{
                'setId': 'pub-set',
                'override': {'mode': 'replace', 'positive': '丙专属覆盖', 'hair': ''},
            }],
        )
        self.doc['characters'].append(second)
        self.rev = self.save(self.doc)

        reopened = ws.Store(self.store.base).state()['doc']
        self.assertEqual(reopened, self.doc)
        self.assertEqual(reopened['characters'][1]['sharedWardrobe']['sets'][0]['id'], 'copy-set')
        self.assertEqual(reopened['characters'][1]['sharedWardrobe']['sets'][0]['styles'][0]['views'][0]['viewId'],
                         'copy-view')
        self.assertNotEqual(reopened['characters'][1]['sharedWardrobe']['sets'][0]['id'],
                            reopened['sharedWardrobe']['sets'][0]['id'])

        updated_public = copy.deepcopy(reopened)
        updated_public['sharedWardrobe']['sets'][0]['positive'] = '公共源更新后正词'
        updated_public['sharedWardrobe']['sets'][0]['views'][0]['title'] = '更新正面'
        self.rev = self.save(updated_public)
        after_source_update = ws.Store(self.store.base).state()['doc']
        self.assertEqual(after_source_update['characters'][1]['sharedWardrobe']['sets'][0]['positive'],
                         '副本套装')
        self.assertEqual(after_source_update['characters'][1]['sharedWardrobe']['sets'][0]['views'][0]['title'],
                         '正面')
        self.assertEqual(after_source_update['characters'][1]['sharedWardrobe']['links'][0]['override']['positive'],
                         '普通角色追加')
        self.assertEqual(after_source_update['characters'][2]['sharedWardrobe']['links'][0]['override']['positive'],
                         '丙专属覆盖')

        updated_copy = copy.deepcopy(after_source_update)
        updated_copy['characters'][1]['sharedWardrobe']['sets'][0]['positive'] = '副本单独更新'
        self.rev = self.save(updated_copy)
        after_copy_update = ws.Store(self.store.base).state()['doc']
        self.assertEqual(after_copy_update['sharedWardrobe']['sets'][0]['positive'], '公共源更新后正词')
        self.assertEqual(after_copy_update['characters'][2]['sharedWardrobe']['sets'][0]['positive'], '副本二套装')

    def test_independent_copy_survives_public_source_delete_and_keeps_projection(self):
        self.valid_shared_document()
        self.doc['sharedWardrobe']['sets'] = []
        for character in self.doc['characters']:
            if 'sharedWardrobe' in character:
                character['sharedWardrobe']['links'] = []
        self.rev = self.save(self.doc)

        reopened = ws.Store(self.store.base)
        state = reopened.state()
        self.assertEqual(state['doc']['sharedWardrobe']['sets'], [])
        self.assertEqual(state['doc']['characters'][1]['sharedWardrobe']['sets'][0]['id'],
                         'copy-set')
        projected = reopened.wardrobe({})
        self.assertEqual([item['id'] for item in projected['characters']], ['oc-a', 'nc-1'])
        normal = projected['characters'][1]
        self.assertNotIn('wardrobe', normal)
        self.assertEqual(normal['sharedWardrobe']['sets'][0]['id'], 'copy-set')
        self.assertIn('sharedWardrobe', projected)

    def test_wardrobe_route_uses_public_projection_and_preserves_revision_guard(self):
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
        doc = state['doc']
        doc['sharedWardrobe'] = {'sets': [outfit('pub', '公共礼服', '公共')]}
        doc['characters'] = [
            actor('oc-route', '原创路由', wardrobe={'sets': [outfit('oc', '专属路由', '专属')]}),
            actor('nc-route', '普通路由', oc=False,
                  wardrobe={'sets': [outfit('old', '旧普通私藏', '旧档')]},
                  shared_sets=[], links=[{'setId': 'pub-set'}]),
        ]
        rev = store.save({'rev': state['rev'], 'doc': doc, 'label': '路由公共投影'})['rev']
        result = route({}, {})
        self.assertEqual(result['rev'], rev)
        self.assertEqual([item['id'] for item in result['characters']], ['oc-route', 'nc-route'])
        self.assertNotIn('wardrobe', result['characters'][1])
        self.assertEqual(result['characters'][1]['sharedWardrobe']['links'][0]['setId'], 'pub-set')
        self.assertEqual(result.get('sharedWardrobe', {}).get('sets'), doc['sharedWardrobe']['sets'])
        self.assertEqual(route({}, {'rev': rev}), {'rev': rev})

        for local, role, write in ((False, 'admin', True), (True, 'viewer', True), (True, 'admin', False)):
            with self.subTest(local=local, role=role, write=write):
                ctx.local, ctx.role, ctx.write = local, role, write
                with self.assertRaises(CliError) as caught:
                    route({}, {})
                self.assertEqual(caught.exception.code, 'forbidden')

        ctx.local, ctx.role, ctx.write = True, 'admin', True
        newer_doc = copy.deepcopy(doc)
        newer_doc['characters'][1]['title'] = '普通路由改名'
        newer = store.save({'rev': rev, 'doc': newer_doc, 'label': '路由更新'})['rev']
        with self.assertRaises(CliError) as caught:
            route({}, {'rev': rev})
        self.assertEqual(caught.exception.code, 'conflict')
        self.assertEqual(route({}, {'rev': newer}), {'rev': newer})


if __name__ == '__main__':
    unittest.main()
