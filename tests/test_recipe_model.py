"""合成快照覆盖与作品信息隔离的精确配方、变种、旧记录和手工输入。"""
import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'plugins' / 'intake'))
from intake_core.errors import CliError
from intake_core.recipe_model import analyze, compare, encode


A = dict(name='A', version='1', active=True, model_weight=0.7, clip_weight=0.5)
B = dict(A, name='B')


def recipe(*members, **fields):
    data = dict(model='base', model_version='1', style_words='ink', workflow='demo', params={},
                groups=[dict(stage='moss', loras=list(members))] if members else [])
    return {**data, **fields}


class RecipeModelTests(unittest.TestCase):
    def test_group_versions_are_ordered_optional_and_independent_of_member_versions(self):
        first = dict(stage='k2', version='k2-1', loras=[A])
        empty = dict(stage='moss', active=False, version='ink-1', loras=[])
        source = recipe(groups=[first, empty])
        info = analyze(source, strict=True)
        self.assertTrue(info['exact'])
        self.assertEqual(info['group_versions'], ['k2-1', 'ink-1'])
        adjusted = recipe(groups=[dict(first, loras=[dict(A, clip_weight=-.375)]), empty])
        self.assertEqual(compare(source, adjusted)['relation'], 'weight')
        for groups in ([dict(first, version='k2-2'), empty], [first, dict(empty, version='ink-2')],
                       [dict(stage='k2', loras=[A]), empty]):
            other = recipe(groups=groups)
            changed = analyze(other, strict=True)
            self.assertTrue(changed['exact'])
            self.assertNotEqual(info['family'], changed['family'])
            result = compare(source, other, distinguish_stack=True)
            self.assertEqual(result['relation'], 'similar')
            self.assertIn('groups', result['diff']['changes'])
        for group in (dict(first, version='unknown'), dict(first, version=None), dict(first, version=' '),
                      dict(first, extra=True), dict(first, loras=[dict(A, version=None)])):
            self.assertIsNone(analyze(recipe(groups=[group]), strict=True)['exact'])
        for value in (True, [], 'x' * 1025):
            with self.assertRaises(CliError):
                analyze(recipe(groups=[dict(first, version=value)]), strict=True)

    def test_disabled_group_keeps_independent_row_switches_and_empty_groups(self):
        disabled = dict(stage='k2', active=False, loras=[A, A])
        source = recipe(groups=[disabled])
        original = analyze(source, strict=True)
        self.assertTrue(original['exact'])
        for variant in (dict(disabled, active=True), dict(disabled, loras=[dict(A, active=False), A])):
            other = recipe(groups=[variant])
            self.assertNotEqual(analyze(other)['family'], original['family'])
            self.assertNotEqual(compare(source, dict(other, artist='pen'), distinguish_stack=True)['relation'], 'stack')
        empty = dict(stage='moss', active=False, loras=[])
        self.assertNotEqual(analyze(recipe(groups=[empty, disabled]))['exact'],
                            analyze(recipe(groups=[dict(empty, active=True), disabled]))['exact'])
        with self.assertRaises(CliError):
            analyze(recipe(groups=[dict(disabled, active='no')]), strict=True)

    def test_identity_preserves_order_and_repeat_ignores_image_context(self):
        source = recipe(A, B, A)
        original = encode(source)
        identity = analyze(source, strict=True)
        self.assertRegex(identity['exact'], r'^[a-f0-9]{64}$')
        self.assertRegex(identity['family'], r'^[a-f0-9]{64}$')
        other = dict(source, seed=23, params={'cfg': 3}, workflow={'nodes': []}, positive='city',
                     negative='cloud', author='x', aliases=['other'], note='edit', source='demo', favorite=True)
        self.assertEqual(compare(source, other)['relation'], 'exact')
        for changed in (recipe(A, A, B), recipe(A, B), recipe(A, B, dict(A, version='2')),
                        recipe(A, B, dict(A, active=False)), dict(source, model='other'),
                        dict(source, model_version='2'), dict(source, style_words='other'),
                        dict(source, artist='painter'),
                        dict(source, groups=[dict(stage='k2', loras=[A, B, A])]),
                        dict(source, groups=[dict(stage='moss', loras=[A]), dict(stage='moss', loras=[B, A])])):
            with self.subTest(changed=changed):
                analyzed = analyze(changed, strict=True)
                self.assertNotEqual(identity['exact'], analyzed['exact'])
                self.assertNotEqual(identity['family'], analyzed['family'])
        self.assertTrue(compare(source, recipe(A, A, B))['diff']['reordered'])
        self.assertEqual(encode(source), original)

    def test_weights_use_both_channels_without_rounding(self):
        previous = recipe(A, A)
        current = recipe(A, dict(A, model_weight=0.700001, clip_weight=0.45))
        left, right = analyze(previous), analyze(current)
        self.assertNotEqual(left['exact'], right['exact'])
        self.assertEqual(left['family'], right['family'])
        result = compare(previous, current)
        self.assertEqual(result['relation'], 'weight')
        self.assertEqual(result['diff']['weights'], [dict(name='A', position=1, previous_position=1,
                                                         model_delta=0.000001, clip_delta=-0.05)])
        for key in ('model_weight', 'clip_weight'):
            changed = dict(A, **{key: math.nextafter(A[key], 1)})
            self.assertEqual(compare(recipe(A), recipe(changed))['relation'], 'weight')
        self.assertEqual(compare(recipe(dict(A, clip_weight=1)), recipe(dict(A, clip_weight=1.0)))['relation'], 'exact')
        encode(compare(recipe(dict(A, clip_weight=1e308)), recipe(dict(A, clip_weight=-1e308))))

    def test_stack_requires_full_ordered_identity_and_a_different_pairing(self):
        def relation(left, right):
            return compare(left, right, distinguish_stack=True)['relation']

        disabled = dict(A, active=False)
        original = recipe(A, B, disabled)
        for change in (dict(model='other'), dict(model_version='2'), dict(style_words='wash'), dict(artist='x')):
            self.assertEqual(relation(original, recipe(A, B, disabled, **change)), 'stack')
        self.assertEqual(relation(original, recipe(A, B, dict(disabled, model_weight=0.6))), 'weight')
        for other in (recipe(B, A, disabled), recipe(A, B), recipe(A, B, A), recipe(A, B, dict(disabled, version='2')),
                      recipe(groups=[dict(stage='k2', loras=[A, B, disabled])])):
            self.assertNotEqual(relation(original, dict(other, artist='x')), 'stack')
        split = recipe(groups=[dict(stage='s', loras=[A]), dict(stage='s', loras=[B, disabled])])
        moved = recipe(groups=[dict(stage='s', loras=[A, B]), dict(stage='s', loras=[disabled])], artist='x')
        self.assertNotEqual(relation(split, moved), 'stack')
        self.assertNotEqual(relation(recipe(), recipe(artist='x')), 'stack')
        for other in (recipe(A, B, dict(disabled, version=None)), recipe(A, B, disabled, model_version='unknown')):
            self.assertEqual(relation(original, dict(other, artist='x')), 'candidate')

    def test_member_differences_and_recommendations(self):
        previous = recipe(A)
        current = recipe(B, dict(A, model_weight=0.4))
        result = compare(previous, current)
        self.assertEqual(result['relation'], 'combination')
        self.assertEqual([row['name'] for row in result['diff']['added']], ['B'])
        self.assertEqual(result['diff']['weights'][0]['model_delta'], -0.3)
        self.assertEqual(compare(current, previous)['diff']['removed'], result['diff']['added'])
        self.assertEqual(compare(recipe(A, A), previous)['diff']['removed'][0]['position'], 1)
        near = compare(previous, recipe(dict(A, model_weight=0.71)))
        far = compare(previous, recipe(dict(A, model_weight=1.7)))
        self.assertGreater(near['score'], far['score'])
        for other in (recipe(A, B, B), recipe(A, model_version='2'), recipe(dict(A, active=False)),
                      recipe(A, style_words='wash'), recipe(dict(A, version='2'))):
            self.assertEqual(compare(previous, other)['relation'], 'similar')
        self.assertIsNone(compare(previous, recipe(B, style_words='wash'))['relation'])

    def test_text_only_and_unknown_data(self):
        words = recipe()
        self.assertTrue(analyze(words, strict=True)['exact'])
        self.assertIsNone(compare(words, recipe(style_words='wash'))['relation'])
        self.assertEqual(compare(words, recipe(style_words='wash, ink'))['relation'], 'similar')
        self.assertTrue(analyze(recipe(style_words='', artist='painter'), strict=True)['exact'])
        self.assertTrue(analyze(recipe(A, style_words=''), strict=True)['exact'])
        for missing in ('model', 'model_version', 'style_words', 'groups'):
            candidate = recipe(A)
            candidate.pop(missing)
            self.assertIsNone(analyze(candidate, strict=True)['exact'])
        for missing in A:
            member = A.copy()
            member.pop(missing)
            self.assertIsNone(analyze(recipe(member), strict=True)['family'])
        for source in (recipe(dict(A, version=None)), recipe(dict(A, version='UNKNOWN')),
                       recipe(A, model_version='未知'), recipe(A, new_field=1), recipe(dict(A, extra='s')),
                       recipe(groups=[dict(loras=[A])]), {'style_words': 'ink'}):
            self.assertIsNone(analyze(source, strict=True)['exact'])
            self.assertEqual(compare(source, recipe(A))['relation'], 'candidate')
        legacy = {'model': {'unet': 'base'}, 'loras': [{'name': 'A', 'strength': 0.7}]}
        self.assertEqual(analyze(legacy)['model'], 'base')
        self.assertIsNone(analyze(legacy)['family'])
        self.assertEqual(compare(legacy, recipe(A))['relation'], 'candidate')

    def test_reject_bad_input_keep_legacy_candidates(self):
        self.assertTrue(analyze(recipe(*([A] * 1000)), strict=True)['exact'])
        for data in (None, {}, {'positive': 'city'}, recipe(style_words=' '), recipe(None),
                     recipe(groups={}), recipe(groups=[{'loras': {}}]), recipe(model=1),
                     recipe(dict(A, active=1)), recipe(dict(A, version=[])), recipe(dict(A, clip_weight=True)),
                     recipe(dict(A, model_weight=math.nan)), recipe(dict(A, model_weight=math.inf)),
                     recipe(params=[]), recipe(workflow=1), recipe(*([A] * 1001))):
            with self.assertRaises(CliError):
                analyze(data, strict=True)
            self.assertIsNone(analyze(data)['exact'])


if __name__ == '__main__':
    unittest.main()
