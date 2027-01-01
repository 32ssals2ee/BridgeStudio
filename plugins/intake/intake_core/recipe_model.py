"""画风身份只取明确的可复用字段。保留原始快照供作品恢复和人工确认。"""
from collections import Counter, defaultdict, deque
from decimal import Decimal
import hashlib
import json
import math
import re

from .assets import _normalized
from .contribution import _number, _require
from .errors import CliError
from .inspect_media import _string


_HEADER = ('model', 'model_version', 'style_words', 'artist')
_MEMBER = {'name', 'version', 'active', 'model_weight', 'clip_weight'}
# 未识别的新字段可能改变配方含义，保留快照并等用户确认。
_KNOWN = {*_HEADER, 'groups', 'title', 'slug', 'note', 'alias', 'aliases', 'author', 'tags',
          'favorite', 'pinned', 'source', 'derived_from', 'workflow', 'params', 'positive',
          'negative', 'seed', 'seed_text', 'sampler', 'size', 'character', 'clothing', 'scene',
          'time', 'created_at', 'trigger', 'clip', 'vae'}
_UNKNOWN = {'', '?', '-', 'unknown', 'n/a', 'none', 'null', '未知', '未识别'}


def encode(value):
    try:
        raw = json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
        raw.encode('utf8')
        return raw
    except (TypeError, ValueError, RecursionError):
        raise CliError('bad_param', '配方需要有效的 JSON 内容。') from None


def digest(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def _version(value):
    version = _string(value, 1024) if value is not None else ''
    return '' if version.casefold() in _UNKNOWN else version


def _weight(row, key):
    if key not in row:
        return None
    value = _number(row[key])
    # JSON 的 1 与 1.0 表示相同数值。保留其余浮点数和大整数的原始精度。
    return int(value) if isinstance(value, float) and value.is_integer() else value


def _stack(data):
    groups = data.get('groups', [])
    if 'groups' not in data and 'loras' in data:  # 旧提示词直接带 loras，缺阶段，只作候选。
        groups = [{'loras': data['loras']}]
    _require(isinstance(groups, list) and len(groups) <= 1000, 'LoRA 分组无效。')
    members = []
    stages = []
    known = 'groups' in data
    for index, group in enumerate(groups):
        _require(isinstance(group, dict) and isinstance(group.get('loras'), list), '需要 LoRA 分组和成员列表。')
        _require(len(members) + len(group['loras']) <= 1000, 'LoRA 总数不能超过 1000。')
        stage = _string(group.get('stage', ''), 256)
        stages.append(stage)
        enabled = group.get('active', True)
        _require(isinstance(enabled, bool), '分组开关必须为布尔值。')
        if stage.casefold() in _UNKNOWN or group.keys() - {'stage', 'loras', 'active', 'version'}:
            known = False
        for row in group['loras']:
            _require(isinstance(row, dict), 'LoRA 成员必须为对象。')
            name = _string(row.get('name', ''), 1024)
            version = _version(row.get('version'))
            _require('active' not in row or isinstance(row['active'], bool), 'LoRA 开关必须为布尔值。')
            if row.keys() != _MEMBER or name.casefold() in _UNKNOWN or not version:
                known = False
            member = dict(group=index, stage=stage, position=len(members), name=name, version=version,
                          active=enabled and row.get('active'), model_weight=_weight(row, 'model_weight'),
                          clip_weight=_weight(row, 'clip_weight'))
            if not enabled:
                member['row_active'] = row.get('active')
            members.append(member)
    return stages, members, known


def _stack_key(info, members):
    # 阶段包含空组，组号保留同名阶段间的边界。按加载顺序保留重复项和停用项。
    rows = [(row['group'], row['name'], row['version'], row.get('row_active', row['active'])) for row in members]
    key = (info['stages'], rows)
    if 'switches' in info:
        key = (*key, info['switches'])
    # 旧栈的身份保持稳定。新栈按组位置记录版本，包括空组和停用组。
    if 'group_versions' in info:
        key = (*key, info['group_versions'])
    return key


def _read(data, strict):
    _require(isinstance(data, dict), '配方快照必须为对象。')
    model = data.get('model', '')
    # 旧提示词含模型对象，只提取名称供查询和候选比较。
    if not strict and isinstance(model, dict):
        model = model.get('unet', '')
    model = _string(model, 1024)
    version = _version(data.get('model_version'))
    words = _string(data.get('style_words', ''))
    artist = _string(data.get('artist', ''))
    stages, members, known = _stack(data)
    content = words or artist or any(row['name'] for row in members)
    if strict:
        _require(content, '请填写画风词、画师或 LoRA 成员。')
    _require(isinstance(data.get('params', {}), dict), '配方参数必须为对象。')
    _require(isinstance(data.get('workflow', ''), (str, dict)), '工作流需要名称或快照。')
    header = dict(model=model, model_version=version, style_words=words, artist=artist)
    info = dict(header, stages=stages)
    groups = data.get('groups', [])
    switches = [group.get('active') for group in groups]
    if any(value is not None for value in switches):
        info['switches'] = switches
    if any('version' in group for group in groups):
        versions = [_version(group['version']) if 'version' in group else None for group in groups]
        info['group_versions'] = versions
        known = known and '' not in versions
    known = known and data.keys() <= _KNOWN
    exact = family = None
    if (content and known and isinstance(data.get('model'), str) and model.casefold() not in _UNKNOWN and version
            and 'style_words' in data):
        family = digest([header, *_stack_key(info, members)])
        exact = digest([family, [(row['model_weight'], row['clip_weight']) for row in members]])
    elif known and members and info.get('group_versions') and all(info['group_versions']):
        # 只允许有完整版本的栈单独预览，不补造底模或画风词，也不参与折叠。
        info['editable_groups'] = True
    return dict(info, exact=exact, family=family), members


def _profile(data, strict=False):
    try:
        return _read(data, strict)
    except CliError:
        if strict:
            raise
        # 早期记录可能只有未拆分的提示词、非标准权重或模型对象，保留可搜索的文本。
        data = data if isinstance(data, dict) else {}
        fields = {key: data[key] if isinstance(data.get(key), str) else '' for key in _HEADER}
        if isinstance(data.get('model'), dict):
            fields['model'] = _normalized(data['model'].get('unet'), fold=False)
        return dict(fields, exact=None, family=None, stages=[]), []


def analyze(snapshot, *, strict=False):
    """缺字段的旧记录可以查询，但不能凭补出的默认值合并。"""
    return _profile(snapshot, strict)[0]


def _member(row):
    return row['name'], row['version'], row['stage'], row['active'], row.get('row_active')


def _delta(old, new):
    if old is None or new is None:
        return None
    value = Decimal(str(new)) - Decimal(str(old))
    number = float(value)
    return number if math.isfinite(number) else str(value)


def _differences(before, after):
    # 相同成员按出现次序一一配对，插入成员不会令后面的权重差错位。
    positions = defaultdict(deque)
    for row in before:
        positions[_member(row)].append(row)
    added, weights, matched = [], [], []
    for row in after:
        queue = positions[_member(row)]
        if not queue:
            added.append(row)
            continue
        old = queue.popleft()
        matched.append(old['position'])
        if any(old[key] != row[key] for key in ('model_weight', 'clip_weight')):
            weights.append(dict(position=row['position'], previous_position=old['position'], name=row['name'],
                                model_delta=_delta(old['model_weight'], row['model_weight']),
                                clip_delta=_delta(old['clip_weight'], row['clip_weight'])))
    used = set(matched)
    removed = [row for row in before if row['position'] not in used]
    return dict(added=added, removed=removed, weights=weights, reordered=matched != sorted(matched))


def _terms(info):
    return {_normalized(word) for key in ('artist', 'style_words')
            for word in re.split(r'[,，\n]', info[key]) if word.strip()}


def compare(left, right, *, distinguish_stack=False):
    """比较方向为 left → right。评分仅供排序，不决定自动折叠。"""
    first, before = _profile(left)
    second, after = _profile(right)
    diff = _differences(before, after)
    diff['changes'] = [key for key in (*_HEADER, 'stages') if first[key] != second[key]]
    if any(first.get(key) != second.get(key) for key in ('switches', 'group_versions')):
        diff['changes'].append('groups')
    if first['exact'] and first['exact'] == second['exact']:
        return dict(relation='exact', score=1.0, diff=diff)

    names = [Counter(_normalized(row['name']) for row in rows if row['name']) for rows in (before, after)]
    common = sum((names[0] & names[1]).values())
    words, other = _terms(first), _terms(second)
    if not common and not words & other:
        return dict(relation=None, score=0.0, diff=diff)

    same_base = all(first[key] and first[key] == second[key] for key in ('model', 'model_version'))
    size = max(len(before), len(after), 1)
    paired = len(before) - len(diff['removed'])
    changed = len(diff['added']) + len(diff['removed'])
    word_overlap = len(words & other) / max(1, len(words | other))
    # 成员名、版本和作用、两路权重接近度、画风词、底模各占一份。
    closeness = paired - len(diff['weights'])
    for change in diff['weights']:
        model, clip = change['model_delta'], change['clip_delta']
        if model is not None and clip is not None:
            closeness += 1 / (1 + abs(float(model)) + abs(float(clip)))
    aligned = paired if not diff['reordered'] else 0
    score = (common + aligned + closeness) / size + word_overlap + int(same_base)
    if not first['exact'] or not second['exact']:
        relation = 'candidate'
    elif first['family'] == second['family']:
        relation = 'weight'
    elif distinguish_stack and before and _stack_key(first, before) == _stack_key(second, after):
        relation = 'stack'
    elif (same_base and first['style_words'] == second['style_words'] and first['artist'] == second['artist']
          and not diff['reordered'] and 1 <= changed <= 2 and paired * 2 >= size
          and (not diff['added'] or not diff['removed'])):
        relation = 'combination'
    else:
        relation = 'similar'
    return dict(relation=relation, score=score / 5, diff=diff)
