"""小型本地搭配来源。词条和约束独立于外部节点，不读取用户素材。"""
from __future__ import annotations

import random

from .. import config
from ..output import CliError, E_BAD_PARAM
from . import prompt_library, prompt_tuning

VERSION = '1.0'
# 字段键、显示名、段落、候选词。字段随机流独立，其他字段的权重不影响已选值。
FIELDS = (
    ('subject', '主角', '人物', ('a botanist', 'a lighthouse keeper', 'a cartographer', 'a traveler')),
    ('pose', '动作', '人物', ('reading a notebook', 'sketching', 'looking into the distance', 'walking')),
    ('coat', '服装', '穿搭', ('a linen shirt', 'a navy coat', 'a green jacket', 'a wool sweater')),
    ('accessory', '配饰', '穿搭', ('a canvas bag', 'a silk scarf', 'round glasses', 'a brass brooch')),
    ('place', '地点', '环境', ('a quiet library', 'a seaside path', 'a mountain lake', 'an old town square')),
    ('weather', '天气', '环境', ('soft mist', 'clear sky', 'light rain', 'overcast sky')),
    ('time', '时间', '环境', ('at sunrise', 'at noon', 'at dusk', 'at midnight')),
    ('shot', '景别', '镜头', ('wide shot', 'medium shot', 'close-up portrait', 'full body shot')),
    ('light', '光线', '镜头', ('soft rim light', 'diffused light', 'warm lantern light', 'cool ambient light')),
)
LABELS = {key: label for key, label, _, _ in FIELDS}
GROUPS = {key: group for key, _, group, _ in FIELDS}
INDOORS = 'a quiet library'


def draw(seed, options):
    if 'tune' in options and options['tune'] is not True:
        raise CliError(E_BAD_PARAM, '微调开关无效')
    if 'recipe' in options:
        return prompt_library.draw(seed, options)
    if 'revision' in options or 'picks' in options:
        raise CliError(E_BAD_PARAM, '请指定原生配方')
    cfg = config.load()
    target = ('native', VERSION, cfg.get('active_instance'), cfg['comfy_url'])
    _, pinned = prompt_tuning.prepare(target, LABELS, options, GROUPS)
    weights = options.get('weights', {})
    state, notes = {}, []
    for key, label, _, choices in FIELDS:
        if key in pinned:
            value = pinned[key]
        else:
            rng = random.Random(f'{VERSION}:{seed}:{key}')
            weight = weights.get(key, 1)
            # 1× 默认出现概率 80%，0× 关闭，1.5× 以上必选。
            value = rng.choice(choices) if rng.random() < 0.8 * weight else ''
            if key == 'place' and value == INDOORS and pinned.get('weather'):
                value = rng.choice(choices[1:])
                notes.append('保留天气，改选室外地点')
            if key == 'weather' and state['place'] == INDOORS and value:
                value = ''
                notes.append('室内地点省略天气')
        state[key] = value
    text = ', '.join(v for v in state.values() if v)
    if not text:
        raise CliError(E_BAD_PARAM, '本次没有抽到内容，请调整权重或种子')
    data = dict(text=text, summary=' · '.join(['原生搭配', *notes]), version=VERSION,
                selection=dict(locked=pinned, weights=weights, fields=state))
    if options.get('tune'):
        data['tuning'] = prompt_tuning.capture(target, LABELS, state, GROUPS)
    return data
