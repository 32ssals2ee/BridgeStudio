"""统一抽取入口。宿主提供发现和隔离；这里负责组合、复现和实际选中项的快照。"""
from collections import defaultdict
from copy import deepcopy
import math
import random
import secrets

from .. import plugins, registry, worker
from ..output import CliError
from . import draft, prompt_sources
from .draw_selection import (Outcome, Pool, identifier, identity, incompatible, matches,
                             references, require, select)


_STRATEGIES = {'family': '画风族等概率', 'recipe': '配方等概率', 'weighted': '偏好加权'}
_ENGINES = {'native': '原生搭配', 'pool': '本地提示词池', 'library': '提示词库', 'wardrobe': '本机衣橱'}
_REQUEST = {'draft_id', 'revision', 'sources', 'strategy', 'engine', 'count', 'scope', 'filters', 'exclude',
            'locked', 'exclusive', 'unique', 'draw_seed', 'options', 'position'}
_ITEM = {'provider', 'source_id', 'source_version', 'entry_id', 'field', 'text', 'resource', 'weight',
         'tags', 'category', 'exclusive'}


def _builtin(kind, key, title, fields, supports):
    formats = {'strategy': ('candidates', 'selection'), 'source': ('query', 'candidates'),
               'engine': ('draft', 'selection')}
    source, output = formats[kind]
    return dict(provider='extractor', id=key, kind=kind, version='1.0', title=title, protocol=1,
                input=source, output=output, fields=[dict(key=f, type='text') for f in fields], supports=supports)


def _available(capability):
    return any(row['plugin'] == 'intake' for row in plugins.capability_providers(capability))


def providers():
    rows = []
    for key, title in _STRATEGIES.items():
        item = _builtin('strategy', key, title, [], ['draw', 'reroll', 'deterministic'])
        if key == 'weighted':
            item['options'] = [dict(id=name, label=label, type='number', default=value, min=0, max=1000)
                               for name, label, value in [('favorite_weight', '收藏系数', 3), ('usage_weight', '使用系数', 1)]]
        rows.append(item)
    for key, title in _ENGINES.items():
        if key == 'library' and not _available('prompt.library.search'):
            continue
        item = _builtin('engine', key, title, ['prompt'], ['draw', 'reroll'])
        item['options'] = sorted(prompt_sources.SOURCES[key][1] - {'tune', 'reroll'} if key != 'library'
                                 else {'lib', 'favorite', 'q'})
        rows.append(item)
    if _available('recipe.candidates'):
        rows.append(_builtin('source', 'recipes', '画风配方', ['style'], ['search', 'filters']))
    # 旧版宿主仍可使用内置抽取与已保存的结果。
    if hasattr(plugins, 'draw_providers'):
        rows.extend(plugins.draw_providers())
    return rows


def resolve(catalog, kind, ref):
    if isinstance(ref, str):
        ref = {'id': ref}
    require(isinstance(ref, dict) and 'id' in ref and all(map(identifier, ref.values()))
            and ref.keys() <= {'id', 'provider', 'version'}, '请指定抽取提供者、标识与版本。')
    rows = [item for item in catalog if item['kind'] == kind and item['id'] == ref['id']
            and ('provider' not in ref or item['provider'] == ref['provider'])]
    if not rows:
        raise CliError('capability_not_found', f"抽取组件 {ref['id']} 不可用，请重新选择。")
    if len(rows) != 1:
        raise CliError('capability_ambiguous', '存在同名抽取组件，请指定 provider。')
    item = rows[0]
    if ref.get('version', item['version']) != item['version']:
        raise CliError('draw_version_conflict', '抽取组件已更新，请重新预览。')
    return item


def _ref(item):
    return {k: item[k] for k in ('provider', 'id', 'version')}


def _call(item, data, warnings):
    result = plugins.call_draw(item['kind'], item['id'], data, provider=item['provider'], version=item['version'])
    status = result.get('status', 'ok')
    if status in ('conflict', 'cancelled'):
        raise Outcome(status, result.get('message') or ('抽取已取消。' if status == 'cancelled' else '筛选条件冲突。'))
    if 'draw_seed' in result and not 0 <= result['draw_seed'] <= prompt_sources.MAX_SEED:
        raise CliError('invalid_result', '组件返回的抽取种子超出范围。')
    warnings.extend(result.get('warnings', []))
    return result


def _recipes(**payload):
    return plugins.call_capability('recipe.candidates', payload, plugin='intake')['result']


def check_versions(components, result):
    catalog = providers()
    for component in components:
        resolve(catalog, component['kind'], _ref(component))
    recipes = {tuple(sorted(row['recipe'].items())) for row in result['items'] if 'recipe' in row}
    for ref in recipes:
        _recipes(recipe=dict(ref))


def _candidate(item, source):
    # 只有公开的候选字段能传给其他提供者；配方快照在选中后才读取。
    row = {k: v for k, v in item.items() if k in _ITEM}
    if source['provider'] == 'extractor' and source['id'] == 'recipes':
        row.update({k: item[k] for k in ('favorite', 'uses', 'recipe', 'family_id')})
    row.update(provider=source['provider'], source_id=source['id'], source_version=source['version'])
    return row


def _load_source(source, spec, request, pools, excluded, warnings):
    mapping = spec.get('mapping', {})
    fields = [f['key'] for f in source['fields']]
    require(isinstance(mapping, dict) and mapping.keys() <= set(fields) and all(map(identifier, mapping.values())),
            '请核对来源的字段映射。')
    scope = [key for key in fields if mapping.get(key, key) in pools]
    if not scope:
        return
    filters = spec.get('filters', {})
    require(isinstance(filters, dict))
    filters = {**request['filters'], **filters}

    sampled = 'sample' in source['supports']
    eligible = defaultdict(set)

    def consume(rows):
        for item in rows:
            if item['field'] not in scope:
                continue
            row = _candidate(item, source)
            if matches(row, excluded):
                continue
            row['field'] = mapping.get(row['field'], row['field'])
            pool = pools[row['field']]
            if pool.strategy == 'weighted' and row.get('weight') == 0:
                continue
            pool.add(row)
            if sampled and len(eligible[row['field']]) < 100:
                eligible[row['field']].add(row['entry_id'])

    if source['provider'] == 'extractor':
        _recipes(filters=filters, consume=consume)
        return
    query = dict(scope=scope, filters=filters, limit=100, cursor='', exclude=request['exclude'])
    if sampled:
        query['draw_seed'] = request['draw_seed']
    cursors = set()
    for _ in range(64):
        page = _call(source, query, warnings)
        if page.get('status') == 'empty' and page.get('message') and len(request['sources']) == 1:
            raise Outcome('empty', page['message'])
        consume(page['items'])
        cursor = page.get('next_cursor')
        if not cursor or (sampled and all(len(eligible[mapping.get(key, key)]) >= 100 for key in scope)):
            return
        if cursor in cursors:
            raise CliError('invalid_result', f"{source['provider']} 返回了重复的抽取游标。")
        cursors.add(cursor)
        query['cursor'] = cursor
    raise Outcome('conflict', '候选页过多，请缩小筛选范围或使用支持抽样的来源。')


def _strategy_round(strategy, payload, candidates, seed, warnings):
    data = dict(payload, draw_seed=seed, candidates=deepcopy(candidates))
    output = _call(strategy, data, warnings)
    selected = output['items']
    if not selected:
        raise Outcome('empty', output.get('message') or '策略未选出条目。')
    if len(selected) != 1:
        raise CliError('invalid_result', '策略返回的条目数量不符。')
    picked = {k: v for k, v in selected[0].items() if k != 'position'}
    if picked not in candidates:
        raise CliError('invalid_result', '策略返回了候选范围外的条目。')
    return picked, output.get('draw_seed', seed)


def _external_choice(strategy, request, sources, field, rows, seed, warnings):
    payload = dict(sources=sources, strategy=strategy['id'], scope=[field], count=1,
                   filters={}, exclude=[], locked=[], options=request['options'],
                   draft_id=request['draft_id'], revision=request['revision'])

    def choose(group, round_seed, parts=1):
        if parts == 1:
            try:
                return _strategy_round(strategy, payload, group, round_seed, warnings)
            except CliError as exc:
                # 字段大小不均、默认选项或私有数据仍可能超限。只拆宿主发送前的编码失败。
                if exc.code != 'bad_param' or not isinstance(exc.__context__, worker.FrameLimit) or len(group) <= 2:
                    raise
                parts = 2

        notice = '候选超过单帧上限，已由同一策略分组选取后复选，结果可能与一次选取不同。'
        if notice not in warnings:
            warnings.append(notice)
        # 子组使用独立的确定性种子，避免随机策略在各层反复选中相同的相对位置。
        rng = random.Random(round_seed)
        finalists = []
        start = 0
        for index in range(1, parts + 1):
            end = index * len(group) // parts
            try:
                picked, _ = choose(group[start:end], rng.randrange(prompt_sources.MAX_SEED + 1))
            except Outcome as exc:
                if exc.status != 'empty' or (not finalists and index == parts):
                    raise
            else:
                finalists.append(picked)
            start = end
        return choose(finalists, round_seed)

    # 逐条计入 UTF-8、JSON 转义与公开元数据，避免先拼出数倍于进程上限的请求。
    candidates = [{k: v for k, v in row.items() if k in _ITEM} for row in rows]
    try:
        size = sum(len(worker.encode(item)) for item in candidates)
    except worker.FrameLimit:
        raise CliError('bad_param', '单条策略候选超过进程消息上限。') from None
    picked, actual_seed = choose(candidates, seed, math.ceil(size / worker.MAX_FRAME))
    original = next(row for row in rows if identity(row) == identity(picked))
    return [dict(original, draw_seed=actual_seed)]


def _source_draw(request, strategy, sources, fields, fixed, positions, excluded, groups, warnings):
    seed, options = request['draw_seed'], request['options']
    unique = request['unique']
    builtin = strategy['provider'] == 'extractor'
    mode = strategy['id'] if builtin else None
    if builtin:
        require(options.keys() <= ({'favorite_weight', 'usage_weight'} if mode == 'weighted' else set())
                and all(type(v) in (int, float) and 0 <= v <= 1000 for v in options.values()), '请核对策略权重。')
    pools = {field: Pool((seed, field), mode, options) for field in fields}
    for source, spec in sources:
        _load_source(source, spec, request, pools, excluded, warnings)
    available = {key: pool.candidates() for key, pool in pools.items()}
    for key, rows in available.items():
        if not rows:
            raise Outcome('empty', f'{key} 没有符合条件的候选。')
    rng = random.Random(seed)
    used = defaultdict(set)
    for row in fixed:
        used[row['field']].add(identity(row))
    items = []
    effective = seed
    refs = [_ref(source) for source, _ in sources]

    def choose(field, rows):
        if builtin:
            return pools[field].ordered(rows, unique, rng)
        return _external_choice(strategy, request, refs, field, rows, effective, warnings)

    details = {}
    for position in positions:
        pinned = [row for row in fixed if row['position'] == position]
        chosen = select(available, pinned, fields, used, groups, unique, choose)
        for row in chosen[len(pinned):]:
            used[row['field']].add(identity(row))
            if mode == 'weighted' and not unique:
                pools[row['field']].advance(row, rng)
            item = dict(row, position=position)
            if 'recipe' in row:
                key = identity(row)
                if key not in details:
                    details[key] = _recipes(recipe=row['recipe'])['snapshot']
                item['snapshot'] = details[key]
            items.append(item)
        effective = (effective + 1) % (prompt_sources.MAX_SEED + 1)
    return items, items[0].get('draw_seed', seed) if len(items) == 1 else seed


def _engine_draw(request, engine, fields, positions, previous, legacy, warnings):
    seed = request['draw_seed']
    if engine['provider'] == 'extractor':
        require(fields == ['prompt'] and not request['filters'], '内置提示词引擎使用 prompt 字段，筛选参数请放在 options。')
        allowed = set(engine['options'])
        require(request['options'].keys() <= allowed, '请检查提示词来源选项。')
        try:
            return legacy(engine['id'], request, positions, previous), seed
        except CliError as exc:
            if exc.code == 'empty_source':
                raise Outcome('empty', exc.message) from None
            raise
    require(set(fields) <= {f['key'] for f in engine['fields']}, '引擎未声明所选字段。')
    require(len(fields) * len(positions) <= 100, '引擎一次最多返回 100 项，请减少字段或张数。')
    payload = {k: request[k] for k in ('draw_seed', 'draft_id', 'revision', 'filters', 'exclude', 'locked', 'options')}
    payload.update(engine=engine['id'], scope=fields, count=len(positions))
    if previous:
        payload['pinned'] = []
        for row in previous['items']:
            if row['position'] in positions and row['field'] not in fields:
                ref = {k: row[k] for k in ('provider', 'source_id', 'source_version', 'entry_id', 'field')}
                payload['pinned'].append(dict(ref, position=positions.index(row['position'])))
    output = _call(engine, payload, warnings)
    if not output['items']:
        raise Outcome('empty', output.get('message') or '引擎没有可用条目。')
    rows = []
    for raw in output['items']:
        pos = raw.get('position', 0)
        if type(pos) is not int or not 0 <= pos < len(positions) or raw['field'] not in fields:
            raise CliError('invalid_result', '引擎返回了范围外的字段或位置。')
        row = _candidate(raw, engine)
        rows.append(dict(row, position=positions[pos]))
    return rows, output.get('draw_seed', seed)


def _fields(raw):
    require(isinstance(raw, list) and len(raw) <= 32 and all(map(identifier, raw)) and len(set(raw)) == len(raw),
            '抽取字段必须明确且不可重复。')
    return raw


def _normalize(body):
    require(isinstance(body, dict) and not body.keys() - _REQUEST, '请核对抽取请求字段。')
    registry.validate_workflow_value(body)
    request = dict({'count': 1, 'unique': True, 'scope': [], 'filters': {}, 'locked': [], 'exclude': [],
                    'options': {}, 'exclusive': []}, **body)
    draft._identifier(request.get('draft_id'))
    require(type(request.get('revision')) is int and request['revision'] >= 0, '请提供草稿修订号。')
    require(type(request['count']) is int and 1 <= request['count'] <= 50 and type(request['unique']) is bool,
            '抽取数量须为 1 至 50，去重开关须为布尔值。')
    if request.get('draw_seed') is None:
        request['draw_seed'] = secrets.randbelow(prompt_sources.MAX_SEED + 1)
    require(type(request['draw_seed']) is int and 0 <= request['draw_seed'] <= prompt_sources.MAX_SEED,
            '抽取种子须为非负安全整数。')
    require(isinstance(request['filters'], dict) and isinstance(request['options'], dict))
    require(isinstance(request['exclusive'], list) and len(request['exclusive']) <= 100)
    _fields(request['scope'])
    _fields(request['locked'])
    return request


def _components(request):
    catalog = providers()
    if 'engine' in request:
        require(not request.get('sources') and 'strategy' not in request, '整套引擎单独使用。')
        return resolve(catalog, 'engine', request['engine']), []
    specs = request.get('sources')
    require(isinstance(specs, list) and 1 <= len(specs) <= 16, '请选择抽取来源。')
    sources = []
    seen = set()
    for spec in specs:
        require(isinstance(spec, dict) and spec.keys() <= {'provider', 'id', 'version', 'mapping', 'filters'})
        source = resolve(catalog, 'source', {k: v for k, v in spec.items() if k not in ('mapping', 'filters')})
        key = source['provider'], source['id']
        require(key not in seen, '请勿重复选择相同来源。')
        sources.append((source, spec))
        seen.add(key)
    strategy = request.get('strategy', {'provider': 'extractor', 'id': 'family'})
    return resolve(catalog, 'strategy', strategy), sources


def _plan(request, strategy, previous):
    count = request['count']
    scope = request['scope']
    if not scope and strategy['kind'] == 'engine':
        scope = [f['key'] for f in strategy['fields']]
    require(scope, '请选择要抽取的字段。')
    positions = list(range(count))
    if previous is None:
        require('position' not in request and not request['locked'], '请先预览再锁定或局部重抽。')
        return scope, positions, [], scope
    if 'reroll' not in strategy['supports']:
        raise Outcome('conflict', '此组件只支持整套抽取。')
    require(count == previous['count'], '局部重抽时请保留原数量。')
    original = list(dict.fromkeys(row['field'] for row in previous['items']))
    require(set(scope + request['locked']) <= set(original), '局部重抽字段超出原预览范围。')
    if 'position' in request:
        position = request['position']
        require(type(position) is int and position in positions, '重抽位置无效。')
        positions = [position]
    fields = [key for key in scope if key not in request['locked']]
    if not fields:
        raise Outcome('conflict', '所选字段均已锁定。')
    fixed = [row for row in previous['items'] if row['position'] not in positions or row['field'] not in fields]
    return fields, positions, fixed, original


def _validate_selection(items, fields, count, excluded, groups, unique):
    expected = {(pos, field) for pos in range(count) for field in fields}
    used = defaultdict(set)
    selected = defaultdict(list)
    for row in items:
        slot = row['position'], row['field']
        if slot not in expected or not row['text'].strip():
            raise CliError('invalid_result', '请核对抽取位置、字段及文本。')
        expected.remove(slot)
        if (matches(row, excluded) or (unique and identity(row) in used[row['field']])
                or any(incompatible(row, other, groups) for other in selected[row['position']])):
            raise Outcome('conflict', '选中项与排除、去重或互斥条件冲突。')
        used[row['field']].add(identity(row))
        selected[row['position']].append(row)
    if expected:
        raise Outcome('conflict', '引擎返回的可用数量不足。')


def preview(body, *, legacy, previous=None):
    request = _normalize(body)
    strategy, sources = _components(request)
    excluded = references(request['exclude'])
    groups = [references(group) for group in request['exclusive']]
    fields, positions, fixed, original = _plan(request, strategy, previous)
    warnings = []
    if sources:
        rows, seed = _source_draw(request, strategy, sources, fields, fixed, positions, excluded, groups, warnings)
    else:
        rows, seed = _engine_draw(request, strategy, fields, positions, previous, legacy, warnings)
    items = fixed + rows
    _validate_selection(items, original, request['count'], excluded, groups, request['unique'])
    items.sort(key=lambda row: (row['position'], original.index(row['field'])))
    result = dict(strategy=strategy['id'], strategy_provider=strategy['provider'], strategy_version=strategy['version'],
                  draw_seed=seed, count=request['count'], items=items, warnings=warnings)
    if not sources:
        result['engine'] = True
    components = [dict(_ref(strategy), kind=strategy['kind'])]
    components.extend(dict(_ref(source), kind='source') for source, _ in sources)
    return result, components
