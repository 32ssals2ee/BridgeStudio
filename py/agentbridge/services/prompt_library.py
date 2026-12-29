"""本机实例的原生结构化词库、约束和配方。所有引用使用稳定键，正文不参与解析。"""
from __future__ import annotations

import hashlib
import json
import math
import random
import re

from .. import config, registry
from ..filelock import FileLock
from ..output import CliError, E_BAD_PARAM

VERSION = '2.0'
MAX_BYTES = 512 * 1024


def _check(ok, message='请检查原生词库格式'):
    if not ok:
        raise CliError(E_BAD_PARAM, message)


def _text(value, limit=48, *, optional=False):
    _check(isinstance(value, str) and len(value) <= limit and value.strip() == value
           and (value or optional) and not re.search(r'[\x00-\x1f<>\ud800-\udfff]', value),
           f'名称或正文需为不超过 {limit} 字的纯文本，请去除首尾空白、控制字符和尖括号')


def _weight(value, maximum):
    _check(type(value) in (int, float) and 0 <= value <= maximum,
           f'权重须在 0 到 {maximum} 之间')


def _rows(rows, keys, limit, *, minimum=1, keyed=True):
    _check(isinstance(rows, list) and minimum <= len(rows) <= limit,
           f'列表数量应在 {minimum} 到 {limit} 之间')
    seen = set()
    for row in rows:
        _check(isinstance(row, dict) and set(row) == set(keys.split()))
        if keyed:
            key = row['key']
            _check(isinstance(key, str) and re.fullmatch('[a-z][a-z0-9_]{0,47}', key)
                   and key not in seen and key not in ('constructor', 'prototype'),
                   '字段、选项或配方标识重复或无效')
            seen.add(key)
        yield row


def validate(book):
    _check(isinstance(book, dict) and set(book) == {'fields', 'rules', 'recipes'})
    choices = {}
    for f in _rows(book['fields'], 'key label group weight options', 16):
        _text(f['label'])
        _text(f['group'])
        _weight(f['weight'], 3)
        texts = set()
        choices[f['key']] = set()
        for o in _rows(f['options'], 'key label text weight', 256):
            _text(o['label'])
            _text(o['text'], 160)
            _weight(o['weight'], 100)
            _check(o['text'] not in texts, '同字段选项正文不能重复，以便精确锁定')
            choices[f['key']].add(o['key'])
            texts.add(o['text'])

    _check({'subject', 'coat'} <= choices.keys(), '请保留角色与服装字段')

    def exists(field, option):
        return (isinstance(field, str) and field in choices and isinstance(option, str)
                and (option == '' or option in choices[field]))

    for r in _rows(book['rules'], 'field option kind target value', 128, minimum=0, keyed=False):
        _check(r['kind'] in ('exclude', 'require') and r['field'] != r['target']
               and exists(r['field'], r['option']) and exists(r['target'], r['value']),
               '规则须引用两个不同的现有字段和有效选项')
    enabled = {f['key']: {o['key'] for o in f['options'] if o['weight']} for f in book['fields']}
    for recipe in _rows(book['recipes'], 'key label prefix suffix separator slots', 32, minimum=0):
        _text(recipe['label'])
        _text(recipe['prefix'], 160, optional=True)
        _text(recipe['suffix'], 160, optional=True)
        _check(recipe['separator'] in (', ', '\n', ' · ', ' '))
        for slot in _rows(recipe['slots'], 'key fixed', 16):
            _check(exists(slot['key'], slot['fixed']), '配方引用了不存在的字段或选项')
            _check(not slot['fixed'] or slot['fixed'] in enabled[slot['key']], '配方固定的选项已停用')
    _check(len(json.dumps(book, ensure_ascii=False).encode()) <= MAX_BYTES, '原生词库超过 512 KiB')


def _initial():
    from .prompt_native import FIELDS
    fields = []
    for key, label, group, values in FIELDS:
        options = [dict(key=f'o{i}', label=text, text=text, weight=1) for i, text in enumerate(values)]
        fields.append(dict(key=key, label=label, group=group, weight=1, options=options))
    rule = dict(field='place', option='o0', kind='exclude', target='weather', value='')
    recipe = dict(key='portrait', label='人物与穿搭', prefix='', suffix='', separator=', ',
                  slots=[dict(key=k, fixed='') for k in ('subject', 'coat', 'accessory', 'shot')])
    return dict(fields=fields, rules=[rule], recipes=[recipe])


def _read(path):
    if path.exists():
        _check(path.stat().st_size <= 2 * 1024 * 1024, '本机词库文件过大')
        book = json.loads(path.read_bytes())
    else:
        book = _initial()
    validate(book)
    raw = json.dumps([str(path.resolve()), book], sort_keys=True, ensure_ascii=False).encode()
    revision = hashlib.sha256(raw).hexdigest()
    return dict(book=book, revision=revision)


def library(body):
    _check(isinstance(body, dict) and (not body or set(body) == {'revision', 'book'}))
    try:
        path = config.state_dir('prompt') / 'native-library.json'
        if not body:
            return _read(path)
        validate(body['book'])
        with FileLock(path.with_suffix('.lock'), required=True):
            if _read(path)['revision'] != body['revision']:
                raise CliError('conflict', '词库已变更，请关闭编辑器并重新加载后再编辑')
            registry.atomic_write_json(path, body['book'])
            return _read(path)
    except (OSError, ValueError, RecursionError) as exc:
        raise CliError('library_unavailable', '本机原生词库读写失败，请检查文件及权限') from exc


def resolve(options):
    cache = options.get('_cache', {})
    if 'native' not in cache:
        cache['native'] = library({})
    current = cache['native']
    book, revision = current['book'], current['revision']
    if options.get('revision', revision) != revision:
        raise CliError('stale_preview', '词库已变更，请重新加载原生词库')
    recipe = next((r for r in book['recipes'] if r['key'] == options['recipe']), None)
    if options['recipe'] == '_all':
        recipe = dict(key='_all', label='全部字段', prefix='', suffix='', separator=', ',
                      slots=[dict(key=f['key'], fixed='') for f in book['fields']])
    _check(recipe, '请选择有效的原生配方')
    fields = {f['key']: f for f in book['fields']}
    ordered = {s['key']: fields[s['key']] for s in recipe['slots']}
    return book, revision, recipe, ordered


def _candidates(f, seed, weight, fixed, pinned):
    # 指数竞赛给出按相对权重抽取的不重复候选序列。每个字段使用独立随机流。
    rng = random.Random(f"{VERSION}:{seed}:{f['key']}")
    if pinned == '':
        return [] if fixed else ['']
    present = rng.random() < 0.8 * weight
    choices = [o for o in f['options'] if o['weight'] and (not fixed or fixed == o['key'])
               and (pinned is None or pinned == o['text'])]
    choices.sort(key=lambda o: -math.log1p(-rng.random()) / o['weight'])
    keys = [o['key'] for o in choices]
    if fixed or pinned is not None:
        return keys
    if not weight:
        return ['']
    if 0.8 * weight < 1:
        keys.insert(len(keys) if present else 0, '')
    return keys


def _solve(candidates, rules):
    """双向检查已确定的约束。缺席的配方字段视为空，有限回溯，冲突时不放宽锁定。"""
    state = {}
    by_key = {key: [] for key in candidates}
    for r in rules:
        if r['field'] in by_key:
            by_key[r['field']].append(r)
            if r['target'] in by_key:
                by_key[r['target']].append(r)

    def matches(value, wanted):
        return value == wanted if wanted else bool(value)

    def valid(r):
        if not matches(state.get(r['field']), r['option']):
            return True
        target = r['target']
        if target in candidates and target not in state:
            return True
        return matches(state.get(target), r['value']) == (r['kind'] == 'require')

    keys = sorted(candidates, key=lambda k: (len(candidates[k]) > 1, -len(by_key[k]), len(candidates[k])))
    budget = 8192

    def visit(index):
        nonlocal budget
        if index == len(keys):
            return any(state.values())
        key = keys[index]
        for value in candidates[key]:
            budget -= 1
            _check(budget >= 0, '规则组合过多，请简化依赖或固定部分选项')
            state[key] = value
            if all(valid(r) for r in by_key[key]) and visit(index + 1):
                return True
        state.pop(key, None)
        return False

    _check(visit(0), '没有可用组合，请检查配方、权重、锁定和依赖规则')
    return state


def draw(seed, options):
    from . import prompt_tuning
    book, revision, recipe, fields = resolve(options)
    cfg = config.load()
    target = ('native', VERSION, cfg.get('active_instance'), cfg['comfy_url'], revision, recipe['key'])
    labels = {k: f['label'] for k, f in fields.items()}
    groups = {k: f['group'] for k, f in fields.items()}
    _, pinned = prompt_tuning.prepare(target, labels, options, groups)
    weights = options.get('weights', {})
    fixed = {s['key']: s['fixed'] for s in recipe['slots']}
    picks = options.get('picks', {})
    _check(isinstance(picks, dict) and all(k in fields and k in ('subject', 'coat')
           and isinstance(v, str) and v and (not fixed[k] or v == fixed[k])
           and any(o['key'] == v and o['weight'] for o in fields[k]['options'])
           for k, v in picks.items()), '角色或服装与配方冲突，或选项已停用')
    fixed.update(picks)
    candidates = {k: _candidates(f, seed, f['weight'] * weights.get(k, 1), fixed[k], pinned.get(k))
                  for k, f in fields.items()}
    selected = _solve(candidates, book['rules'])
    state = {k: next((o['text'] for o in f['options'] if o['key'] == selected[k]), '')
             for k, f in fields.items()}
    text = recipe['separator'].join(filter(None, [recipe['prefix'], *state.values(), recipe['suffix']]))
    selection = dict(locked=pinned, weights=weights, fields=state, options=selected,
                     recipe=recipe['key'], revision=revision)
    data = dict(text=text, summary='原生配方 · ' + recipe['label'], version=VERSION, selection=selection)
    if options.get('tune'):
        data['tuning'] = prompt_tuning.capture(target, labels, state, groups)
    return data
