"""随机组合：索引资源或已冻结的本地预览。先预览，再由显式确认提交同一批。"""
from __future__ import annotations

from collections import deque
from copy import deepcopy
import hashlib
import json
import random
import re
import secrets
import threading
import time
from typing import NamedTuple

from agentbridge import plugins, registry
from agentbridge.output import CliError, E_COMFY_DOWN, E_VALIDATION
from agentbridge.services import prompt_sources, run_api, workflow as workflows

from . import mix_drafts

_LIMIT = 50
_MAX_DRAW_BYTES = 4 * 1024 * 1024
_MAX_BATCH_BYTES = 32 * 1024 * 1024
_TTL = 900
_LORA = re.compile(r'<lora:[^<>]+>', re.I)


class _Preview(NamedTuple):
    expires: float
    options: dict
    digest: str
    remote: str | None
    draws: list | None
    target: tuple[str, str]


def _source(**data):
    return plugins.call_capability('asset.source', data, plugin='intake')['result']


def _seed(options):
    value = options.get('seed')
    return str(secrets.randbits(32) if value in (None, '') else value)


def _scoped_source(scope=None, **data):
    if scope is not None:
        data['scope'] = scope
    result = _source(**data)
    actual = result.get('scope')
    if not isinstance(actual, str) or not actual or (scope is not None and actual != scope):
        raise CliError('stale_preview', '资源索引已变化或缺失，请刷新后重新预览。')
    return result


def _pool(options, role, scope=None):
    if role == 'style' and 'style_asset' in options:
        key, owner = options['style_asset'], options.get('style_scope')
        if type(key) is not int or key < 1 or not isinstance(owner, str) or not owner or (scope and owner != scope):
            raise CliError('bad_param', '请从当前索引重新选择画风。')
        return [key], owner
    source = _scoped_source(scope, kind=role, collection=options.get(role + '_library'),
                            tag=options.get(role + '_tag'))
    ids = source['ids']
    if not ids:
        label = '提示词' if role == 'prompt' else '画风'
        raise CliError('empty_source', f'{label}没有可抽取的资源，请检查目标库和标签。')
    return list(dict.fromkeys(ids)), source['scope']


def _count(options):
    raw = options.get('count', 1)
    if not isinstance(raw, (str, int)) or isinstance(raw, bool) or not re.fullmatch(r'[0-9]{1,2}', str(raw)):
        raise CliError('bad_param', f'张数应为 1–{_LIMIT}。')
    count = int(raw)
    if not 1 <= count <= _LIMIT:
        raise CliError('bad_param', f'张数应为 1–{_LIMIT}。')
    return count


def _draw(options, rng, total, label):
    count = _count(options)
    if options.get('unique', True):
        if count > total:
            raise CliError('bad_param', f'只有 {total} {label}，请减少张数或允许重复。')
        return rng.sample(range(total), count)
    return rng.choices(range(total), k=count)


def _random_style(payload):
    options = dict(payload)
    options.setdefault('style_library', payload.get('collection') or payload.get('library') or payload.get('library_id'))
    options.setdefault('style_tag', payload.get('tag'))
    seed = _seed(options)
    ids, scope = _pool(options, 'style')
    if 'exclude' in options:
        ids = [key for key in ids if key != options['exclude']]
        if not ids:
            raise CliError('empty_source', '当前画风库没有其他候选。')
    items, cache = [], {}
    for index in _draw(options, random.Random(seed), len(ids), '条画风'):
        key = ids[index]
        if key not in cache:
            data = _scoped_source(scope, id=key)
            if not data.get('style'):
                raise CliError('bad_param', '该条目没有画风。')
            cache[key] = dict(id=key, scope=scope, style_asset=key, style=data['style'],
                              collections=data.get('collections', []), tags=data.get('tags', []))
        items.append(cache[key])
    return dict(seed=seed, available=len(ids), items=items, **(items[0] if len(items) == 1 else {}))


_BASE = {'ckpt_name', 'checkpoint_name', 'unet_name', 'diffusion_model', 'model_name'}
_FOLDERS = {'ckpt_name': 'checkpoints', 'checkpoint_name': 'checkpoints', 'unet_name': 'diffusion_models',
            'diffusion_model': 'diffusion_models', 'lora_name': 'loras', 'vae_name': 'vae',
            'control_net_name': 'controlnet', 'clip_vision': 'clip_vision'}
_SUFFIX = re.compile(r'\.(safetensors|ckpt|pt|pth|bin|gguf|sft)$', re.I)


def _matches(name, choices):
    """只允许省略目录或已知后缀。指定的目录和后缀不能被同名文件顶替。"""
    raw = name.strip().replace('\\', '/').casefold()
    matches = []
    for choice in choices:
        if not isinstance(choice, str):
            continue
        key = choice.replace('\\', '/').casefold()
        if '/' not in raw:
            key = key.rsplit('/', 1)[-1]
        if key == raw or (not _SUFFIX.search(raw) and _SUFFIX.sub('', key) == raw):
            matches.append(choice)
    return list(dict.fromkeys(matches))


def _models(style):
    values = [style.get('model'), *(group.get('unet') for group in style.get('groups', []))]
    return list(dict.fromkeys(str(v).strip() for v in values if v and str(v).strip()))


def _base_field(spec):
    slot = spec.get('model_slot')
    candidates = [f for f in spec['fields'] if (f['key'] == slot if slot else f.get('input') in _BASE)]
    if len(candidates) > 1 or (slot and not candidates):
        raise CliError('bad_param', '请用 model_slot 明确工作流的主模型字段。')
    return candidates[0] if candidates else None


def _target_info(field, variant, backend):
    node, port = registry.field_target(field, variant)
    variants = field.get('targets')
    target = variants.get(variant) if variant and isinstance(variants, dict) else None
    stage = field.get('stage')
    if isinstance(target, dict):
        stage = target.get('stage', stage)
    kind = 'manager'
    if field.get('virtual'):
        kind = 'virtual'
    elif backend == 'chain' or port != 'loras':
        kind = 'chain'
    return dict(key=field['key'], label=field.get('label') or field['key'], stage=stage or 'unknown',
                node=node, input=port, kind=kind)


def _stage_match(source, target):
    stages = {'krea': 'k2', 'k2': 'k2', 'moss': 'moss'}
    left, right = (stages.get(str(value).strip().lower()) for value in (source, target))
    if left and right:
        return 'match' if left == right else 'conflict'
    return 'unknown'


def _fields(spec, prompt, style, seed, include_style_text=True, lora_slot=None, *, merge_negative=False,
            lora_plan=None):
    variant = registry.variant_id(spec, None)
    fields = {f['key']: f for f in spec.get('fields', []) if registry.field_active(f, variant)}
    slot = spec.get('prompt_slot')
    if slot not in fields:
        raise CliError('bad_param', '请选择已映射正向提示词的工作流。')
    text = _LORA.sub('', prompt['positive']).strip(' ,，\n')
    if not text:
        raise CliError('bad_param', '正向提示词去除 LoRA 标签后为空。')
    extra = _LORA.sub('', style.get('positive') or '').strip().strip(' ,，')
    if include_style_text and extra and extra.casefold() != text.casefold():
        text += ', ' + extra
    params = {slot: text}
    negative = style.get('negative') or prompt.get('negative')
    if merge_negative:
        negative = ', '.join(dict.fromkeys(filter(None, (prompt.get('negative'), style.get('negative')))))
    if negative or merge_negative:
        neg = spec.get('negative_slot') or 'negative'
        if neg in fields and neg != slot:
            params[neg] = negative
        elif negative:
            raise CliError('bad_param', '工作流没有对应的负向提示词字段。')
    groups = []
    for group in style.get('groups', []):
        stack = []
        groups.append(stack)
        for entry in group.get('loras', []):
            if group.get('active') is False or entry.get('active') is False:
                continue
            if not str(entry.get('name') or '').strip():
                raise CliError('bad_param', '画风中启用的 LoRA 缺少名称。')
            weight = entry.get('model_weight', 1.0)
            stack.append({'name': entry['name'], 'strength': weight,
                          'clipStrength': entry.get('clip_weight', weight)})
    if not include_style_text and not any(groups):
        raise CliError('bad_param', '当前画风没有 LoRA，请勾选合并画风文字。')
    stacks = [k for k, f in fields.items() if f.get('type') == 'loras']
    if lora_slot:
        if lora_slot not in stacks:
            raise CliError('bad_param', '所选 LoRA 栈不可用。')
        stacks = [lora_slot]
    if any(groups) and not stacks:
        raise CliError('bad_param', '画风含有 LoRA，但工作流未映射 LoRA 栈。')
    destinations = [None] * len(groups)
    if len(stacks) == 1:
        destinations = stacks * len(groups)
        params[stacks[0]] = [entry for group in groups for entry in group]
    elif any(groups):
        if (len(stacks) != len(groups) or spec.get('lora_backend') == 'chain' or
                any(registry.field_target(fields[key], variant)[1] != 'loras' for key in stacks)):
            raise CliError('bad_param', '画风分组和管理器无法一一对应，请指定要合并到的 LoRA 栈。')
        destinations = stacks
        params.update(zip(destinations, groups))
    if lora_plan is not None and (groups or len(stacks) == 1):
        # 只记录本次实际写入的栈。多目标且整批停用时保留工作流默认值。
        targets = {key: _target_info(fields[key], variant, spec.get('lora_backend'))
                   for key in stacks if key in params}
        lora_plan.update(targets=targets, groups=[])
        for group, rows, key in zip(style.get('groups', []), groups, destinations):
            stage = group.get('stage') or 'unknown'
            match = _stage_match(stage, targets[key]['stage']) if key else 'unknown'
            lora_plan['groups'].append(dict(stage=stage, active=group.get('active') is not False,
                                            count=len(rows), total=len(group.get('loras', [])),
                                            target=key, match=match))
    models = _models(style)
    field = _base_field(spec) if models else None
    if field:
        # 预览仅参考工作流自身的静态选项；确认时以上游实际输入为准。
        matches = _matches(models[0], field.get('options') or [])
        params[field['key']] = matches[0] if len(matches) == 1 else models[0]
    for key, field in fields.items():
        if key == 'seed' or field.get('type') == 'seed':
            params[key] = seed
    sampler = style.get('sampler') or {}
    for key in ('steps', 'cfg', 'sampler', 'scheduler'):
        target = 'sampler_name' if key == 'sampler' and 'sampler_name' in fields else key
        if target in fields and target not in params and sampler.get(key) not in ('', None):
            params[target] = sampler[key]
    return params


def _digest(obj):
    return hashlib.sha256(json.dumps(obj, ensure_ascii=False, sort_keys=True, allow_nan=False).encode()).hexdigest()


def _origin(data, options, role):
    asset = data[role]
    source = dict(library=options.get(role + '_library') or '', tag=options.get(role + '_tag') or '',
                  collections=data.get('collections', []), tags=data.get('tags', []), source=asset.get('source', ''))
    if role == 'style':
        source.update(slug=asset.get('slug', ''), models=_models(asset))
    return source


def _batch_size(job, used):
    used += len(json.dumps(job, ensure_ascii=False).encode())
    if used > _MAX_BATCH_BYTES:
        raise CliError('bad_param', '整批预览超过 32 MiB，请减少张数。')
    return used


def _prepare(workflow, params):
    return run_api.prepare_submission(workflow, params, dry_run=True, remote=plugins.current_remote())


def _body_key(item):
    return _LORA.sub('', item['text']).strip(' ,，\n')


def _library_rows(options, attempts):
    """复用提示词库和收藏。只请求抽中的页，同批按页取一次。"""
    def page(offset):
        query = dict(q=options.get('q', ''), lib=options.get('lib', ''), favorite=options.get('favorite', False),
                     offset=offset, limit=48)
        return plugins.call_capability('prompt.library.search', query, plugin='intake')['result']

    first = page(0)
    total = first['total']
    if not total:
        raise CliError('empty_source', '筛选范围内没有提示词。' + ' '.join(first['warnings']))
    rng = random.Random(options['seed'])
    indices = (rng.sample(range(total), min(total, attempts)) if options.get('unique', True)
               else rng.choices(range(total), k=attempts))
    wanted = set(indices)
    selected = {}
    for index in indices:
        if index not in selected:
            start = index // 48 * 48
            result = page(start) if start else first
            if result['scope'] != first['scope'] or result['total'] != total:
                raise CliError('stale_preview', '提示词库已变化，请重新抽取。')
            for i, row in enumerate(result['items'], start):
                if i in wanted:
                    selected[i] = row
        if index not in selected:
            raise CliError('stale_preview', '提示词库已变化，请重新抽取。')
        row = selected[index]
        yield dict(source='library', text=row['p'], negative=row['n'], seed=int(options['seed']),
                   summary=row['label'], selection=dict(type=row['type'], key=row['key']))


def _editor_rows(options, count):
    rows = options.pop('rows', None)
    if not isinstance(rows, list) or len(rows) not in (1, count):
        raise CliError('bad_param', '请提供一条正文或与张数相同的正文列表。')
    for row in rows:
        if (not isinstance(row, dict) or set(row) != {'positive', 'negative'} or
                any(not isinstance(v, str) or '\0' in v or len(v) > prompt_sources.MAX_PROMPT_CHARS
                    for v in row.values())):
            raise CliError('bad_param', '请检查正反向提示词格式和长度。')
    size = sum(len(value.encode()) for row in rows for value in row.values())
    if size * (count // len(rows)) > _MAX_DRAW_BYTES:
        raise CliError('bad_param', '预览正文过大，请减少张数。')
    if options.get('unique', True) and len({_body_key({'text': r['positive']}) for r in rows}) != count:
        raise CliError('bad_param', '正文重复。要固定正文换画风或采样种子，请关闭去重。')
    options['_frozen'] = True
    return [dict(source='editor', text=r['positive'], negative=r['negative'], seed=int(options['seed']),
                 summary='编辑稿') for r in (rows * count if len(rows) == 1 else rows)]


def _draw_prompts(options, exclude=()):
    """仅本机预览调用，确认时只读取服务端保存的结果。"""
    count = _count(options)
    source = options.get('source')
    allowed = {'library': {'q', 'lib', 'favorite'}, 'editor': {'rows'}}
    if not isinstance(source, str) or source not in prompt_sources.SOURCES and source not in allowed:
        raise CliError('bad_param', '请选择可用的提示词来源。')
    seed = options['seed']
    if not re.fullmatch(r'[0-9]{1,16}', seed) or int(seed) > prompt_sources.MAX_SEED:
        raise CliError('bad_param', '抽词种子应为 0 到 9007199254740991 的整数。')
    keys = ('character', 'characters', 'scene', 'directory_id', 'weights', 'locks', 'recipe', 'revision', 'picks',
            'pool', 'q', 'lib', 'favorite', 'rows')
    selectors = {k: options[k] for k in keys if k in options}
    if selectors.keys() - (allowed[source] if source in allowed else prompt_sources.SOURCES[source][1]):
        raise CliError('bad_param', '当前来源不支持这些选项。')
    if source == 'editor':
        return _editor_rows(options, count)
    directory_cache = {}
    draws, seen = [], set(exclude)
    remaining = _MAX_DRAW_BYTES
    # 限制重复抽取成本，特别是需要两次 HTTP 请求的衣橱。
    deadline = time.monotonic() + 25
    attempts = count + min(3 * count, 50)
    cards = _library_rows(options, attempts) if source == 'library' else None
    for attempt in range(attempts):
        if time.monotonic() > deadline:
            raise CliError('comfy_timeout', '预览时间过长，请减少张数后重试。')
        if cards is not None:
            item = next(cards, None)
            if item is None:
                break
        else:
            request = dict(source=source, seed=(int(seed) + attempt) % (prompt_sources.MAX_SEED + 1), **selectors)
            if selectors and source != 'pool':
                item = prompt_sources.preview(request, directory_cache=directory_cache)
            else:
                item = prompt_sources.preview(request)
        key = _body_key(item)
        if key in exclude or (options.get('unique', True) and key in seen):
            continue
        seen.add(key)
        remaining -= len(item['text'].encode()) + len(item.get('negative', '').encode())
        if remaining < 0:
            raise CliError('bad_param', '预览正文过大，请减少张数。')
        draws.append(item)
        if len(draws) == count:
            return draws
    raise CliError('empty_source', f'本次只抽到 {len(draws)} 条不同正文，请减少张数或允许重复。')


def _edit_draws(options, draws, action, indices):
    if (not isinstance(indices, list) or not indices or len(indices) > len(draws)
            or any(type(i) is not int or not 0 <= i < len(draws) for i in indices)
            or len(set(indices)) != len(indices)):
        raise CliError('bad_param', '请勾选有效且不重复的预览项。')
    selected = sorted(indices)
    if action in ('remove', 'keep'):
        rows = [d for i, d in enumerate(draws) if (i in selected) == (action == 'keep')]
        if not rows:
            raise CliError('bad_param', '请至少保留一项。')
        return rows
    if action == 'copy':
        if options.get('unique', True):
            raise CliError('bad_param', '当前要求正文不重复，请关闭去重并重新预览后再复制。')
        if len(draws) + len(selected) > _LIMIT:
            raise CliError('bad_param', '复制后不能超过 50 项。')
        for i in selected:
            draws.append(dict(draws[i], _sample=secrets.randbits(32), _locked=False))
        return draws
    if action in ('lock', 'unlock'):
        for i in selected:
            draws[i]['_locked'] = action == 'lock'
        return draws
    if any(draws[i]['_locked'] for i in selected):
        raise CliError('bad_param', '选中项已锁定，请先解锁。')
    if action == 'style':
        if options.get('no_style') or 'style_asset' in options:
            raise CliError('bad_param', '工作流默认画风不可重抽。')
        styles, _ = _pool(options, 'style')
        for i in selected:
            alternatives = [sid for sid in styles if sid != draws[i]['_style']]
            if not alternatives:
                raise CliError('empty_source', '当前画风库没有其他候选。')
            draws[i]['_style'] = secrets.choice(alternatives)
    elif action == 'prompt':
        if options.get('_frozen'):
            raise CliError('bad_param', '恢复的草稿不保存微调锁定凭据，请重新单抽后再生成新正文。')
        original = {_body_key(d) for d in draws}
        fresh = _draw_prompts(dict(options, count=len(selected), seed=str(secrets.randbits(32))), original)
        for i, item in zip(selected, fresh):
            draws[i] = dict(item, _sample=draws[i]['_sample'], _style=draws[i]['_style'], _locked=False)
    else:
        raise CliError('bad_param', '未知的编辑操作。')
    return draws


def _compose_draws(options, draws, prepared_jobs=None):
    workflow = options['workflow']
    spec = registry.get(workflow)
    rng = random.Random(options['seed'])
    styles, scope = ([], None) if options.get('no_style') else _pool(options, 'style')
    jobs, cache, seen = [], {}, set()
    used = 0
    for item in draws:
        if '_sample' not in item:
            item.update(_style=rng.choice(styles) if styles else None, _sample=rng.randrange(2**32), _locked=False)
        sid = item['_style']
        if sid is not None and sid not in styles:
            raise CliError('stale_preview', '原画风不再可用，请重新预览。')
        if sid is not None and sid not in cache:
            cache[sid] = _scoped_source(scope, id=sid)
        data = cache.get(sid, {'style': {}})
        if styles and not data.get('style'):
            raise CliError('bad_param', '该条目没有画风。')
        plan = {}
        params = _fields(spec, {'positive': item['text'], 'negative': item.get('negative')}, data['style'],
                         item['_sample'], not styles or options.get('include_style_text', True), options.get('lora_slot'),
                         merge_negative=item['source'] in ('library', 'editor'), lora_plan=plan if styles else None)
        if not styles:
            # 保留工作流原有栈，避免空画风覆盖默认 LoRA。
            for field in spec['fields']:
                if field.get('type') == 'loras':
                    params.pop(field['key'], None)
        prepared = _prepare(workflow, params)
        if prepared_jobs is not None:
            prepared_jobs.append(prepared)
        origin = dict(source=item['source'], seed=item['seed'], library=options.get('pool') or '',
                      summary=item['summary'], version=item.get('version'), real_level=item.get('real_level'),
                      selection=item.get('selection', {}))
        style = _origin(data, options, 'style') if styles else {'models': [], 'source': '工作流默认'}
        key = _body_key(item)
        jobs.append(dict(scope=scope, prompt_asset=None, style_asset=sid, sources=dict(prompt=origin, style=style),
                         locked=item['_locked'], duplicate=key in seen, sample_seed=item['_sample'],
                         positive=params[spec['prompt_slot']], params=params, graph_hash=_digest(prepared['graph'])))
        if plan:
            jobs[-1]['lora_plan'] = plan
        used = _batch_size(jobs[-1], used)
        seen.add(key)
    return dict(workflow=workflow, seed=options['seed'], jobs=jobs)


def _compose(options, prepared_jobs=None):
    workflow = str(options.get('workflow') or '').strip()
    if not workflow:
        raise CliError('bad_param', '请选择工作流。')
    spec = registry.get(workflow)
    rng = random.Random(options['seed'])
    prompts, scope = _pool(options, 'prompt')
    styles, _ = _pool(options, 'style', scope)
    total = len(prompts) * len(styles)
    choices = _draw(options, rng, total, '种组合')
    jobs, cache = [], {}
    used = 0
    for n in choices:
        p, s = divmod(n, len(styles))
        pid, sid = prompts[p], styles[s]
        for key in (pid, sid):
            if key not in cache:
                cache[key] = _scoped_source(scope, id=key)
        if not cache[sid].get('style'):
            raise CliError('bad_param', '该条目没有画风。')
        plan = {}
        params = _fields(spec, cache[pid]['prompt'], cache[sid]['style'], rng.randrange(2**32),
                         options.get('include_style_text', True), options.get('lora_slot'), lora_plan=plan)
        prepared = _prepare(workflow, params)
        if prepared_jobs is not None:
            prepared_jobs.append(prepared)
        sources = dict(prompt=_origin(cache[pid], options, 'prompt'), style=_origin(cache[sid], options, 'style'))
        jobs.append(dict(scope=scope, prompt_asset=pid, style_asset=sid, sources=sources, params=params,
                         positive=params[spec['prompt_slot']], graph_hash=_digest(prepared['graph'])))
        if plan:
            jobs[-1]['lora_plan'] = plan
        used = _batch_size(jobs[-1], used)
    return {'workflow': workflow, 'seed': options['seed'], 'jobs': jobs, 'combinations': total}


class _Inventory:
    """一批共用同一份节点定义。特殊栈没有下拉时查上游，不回退本机文件。"""

    def __init__(self, prepared, target):
        self.client = run_api.ComfyClient(base_url=target[1], timeout=10)
        if not self.client.alive():
            raise CliError(E_COMFY_DOWN, 'ComfyUI 离线，无法核验节点和模型清单。')
        nodes = [node for item in prepared for node in item['graph'].values() if isinstance(node, dict)]
        classes = {node['class_type'] for node in nodes if node.get('class_type')}
        if any('loras' in (node.get('inputs') or {}) for node in nodes):
            classes.add('LoraLoader')
        self.info = self.client.object_info_for(sorted(classes), refresh=True)
        self.folders = {}

    def declaration(self, cls, key):
        inputs = (self.info.get(cls) or {}).get('input') or {}
        return (inputs.get('required') or {}).get(key, (inputs.get('optional') or {}).get(key))

    def resolve(self, node, cls, key, name):
        where = f'节点 {node} {cls}.{key}'
        label = 'LoRA' if key in ('loras', 'lora_name') else '模型'
        decl = self.declaration(cls, key)
        if decl is None:
            raise CliError(E_VALIDATION, f'{where} 没有对应的{label}输入（{name}）。')
        _, choices, _ = workflows._input_spec(decl)
        if key == 'loras':
            # LoraManager.loras 是结构化 widget，不是文件名的下拉列表。
            _, choices, _ = workflows._input_spec(self.declaration('LoraLoader', 'lora_name'))
        if choices is None:
            folder = 'loras' if key == 'loras' else _FOLDERS.get(key)
            if key.startswith('clip_name'):
                folder = 'text_encoders'
            if folder and folder not in self.folders:
                try:
                    self.folders[folder] = self.client.get('/models/' + folder)
                except CliError as exc:
                    raise CliError(exc.code, f'{where} 无法读取上游{label}清单，未核验 {name}。') from exc
            choices = self.folders.get(folder)
        if not isinstance(choices, list) or not choices:
            raise CliError(E_VALIDATION, f'{where} 的上游{label}清单为空或不可用，未核验 {name}。')
        matches = _matches(name, choices)
        if not matches:
            raise CliError(E_VALIDATION, f'{where} 缺少{label}：{name}。')
        if len(matches) != 1:
            raise CliError(E_VALIDATION, f'{where} 有多个同名{label}：{name}，请指定完整相对文件名。')
        return matches[0]


def _preflight(inventory, job, prepared):
    spec, graph = prepared['spec'], prepared['graph']
    params = deepcopy(job['params'])
    models = job['sources']['style']['models']
    field = _base_field(spec) if models else None
    if field:
        nid, key = str(field['node']), field['input']
        cls = (graph.get(nid) or {}).get('class_type')
        params[field['key']] = inventory.resolve(nid, cls, key, models[0])

    # 原生 chain 可能已被本机索引改名；用原始请求在上游重新消歧，不能信本机同名文件。
    stack = [entry for f in spec['fields'] if f.get('type') == 'loras' for entry in params.get(f['key'], [])]
    for i, entry in enumerate(stack, 1):
        nid = f'ab_lora_1_{i}'
        if nid in graph:
            entry['name'] = inventory.resolve(nid, graph[nid]['class_type'], 'lora_name', entry['name'])
    if params != job['params']:
        prepared = _prepare(spec['id'], params)
        graph = prepared['graph']

    bases, applied = [], []
    for nid, node in graph.items():
        cls = node.get('class_type')
        for key, value in (node.get('inputs') or {}).items():
            if key == 'loras' and isinstance(value, (dict, list, str)):
                if isinstance(value, list) and len(value) == 2 and isinstance(value[1], int):
                    continue  # 连线，不是栈
                for entry in registry.parse_lora_specs(value):
                    if entry.get('active', True):
                        inventory.resolve(nid, cls, key, entry['name'])
                        applied.append(entry['name'])
                continue
            if not (key in _BASE or key in _FOLDERS or re.fullmatch(r'clip_name\d*', key)):
                continue
            if isinstance(value, list) and len(value) == 2 and isinstance(value[1], int):
                continue
            if not isinstance(value, str) or not value.strip():
                raise CliError(E_VALIDATION, f'节点 {nid} {cls}.{key} 缺少模型名称。')
            actual = inventory.resolve(nid, cls, key, value)
            if actual != value:
                raise CliError(E_VALIDATION, f'节点 {nid} {cls}.{key} 应使用上游完整名称 {actual}，当前为 {value}。')
            if key in _BASE:
                bases.append(value)
            elif key == 'lora_name':
                applied.append(value)
    for model in models:
        if len(_matches(model, bases)) != 1:
            raise CliError(E_VALIDATION, f'画风模型 {model} 未唯一映射到工作流，请核对主模型字段或固定底模。')
    for entry in stack:
        if entry['name'] not in applied:
            raise CliError(E_VALIDATION, f"LoRA {entry['name']} 未落到工作流，请检查栈映射和加载节点。")
    report = workflows.validate_graph(graph, inventory.info)
    if not report['valid']:
        first = report['errors'][0]
        raise CliError(E_VALIDATION, f"节点 {first['node']} {first['message']}", data=report)
    job.update(params=params, graph_hash=_digest(graph), workflow_models=bases)


def register(ctx):
    pending = {}
    guard = threading.Lock()
    history_guard = threading.Lock()
    writing = set()

    def preview(payload, *, generated=False):
        options = deepcopy(payload)
        options['seed'] = _seed(options)
        target = run_api.submission_target()
        draws = None
        if generated:
            allowed = {'workflow', 'source', 'pool', 'count', 'seed', 'style_library', 'style_tag',
                       'unique', 'include_style_text', 'no_style', 'character', 'characters', 'scene', 'directory_id',
                       'weights', 'locks', 'recipe', 'revision', 'picks', 'q', 'lib', 'favorite', 'rows',
                       'style_asset', 'style_scope', 'lora_slot'}
            if (options.keys() - allowed or
                    ('style_asset' in options) != ('style_scope' in options) or
                    (options.get('no_style') and ('style_asset' in options or options.get('lora_slot'))) or
                    any(type(options.get(k, False)) is not bool for k in ('unique', 'include_style_text', 'no_style', 'favorite')) or
                    any(not isinstance(options.get(k, ''), str) or len(options.get(k, '')) > 512
                        for k in ('pool', 'workflow', 'style_library', 'style_tag', 'lora_slot', 'style_scope', 'q', 'lib'))):
                raise CliError('bad_param', '请检查搭配参数。')
            workflow = options.get('workflow')
            if not isinstance(workflow, str) or not workflow.strip():
                raise CliError('bad_param', '请选择工作流。')
            registry.get(workflow)
            draws = _draw_prompts(options)
            if 'recipe' in options:
                options['revision'] = draws[0]['selection']['revision']
            result = _compose_draws(options, draws)
        else:
            result = _compose(options)
        return issue(options, draws, result, target)

    def issue(options, draws, result, target, previous=None):
        if target != run_api.submission_target():
            raise CliError('stale_preview', '当前实例已切换，请重新预览。')
        if draws is not None and len(json.dumps(draws, ensure_ascii=False).encode()) > _MAX_DRAW_BYTES:
            raise CliError('bad_param', '预览正文过大，请减少张数。')
        ticket = secrets.token_hex(16)
        digest = _digest(result)
        with guard:
            now = time.monotonic()
            for key in list(pending):
                if pending[key].expires <= now:
                    pending.pop(key)
            if previous is not None:
                old_id, old = previous
                if pending.get(old_id) is not old:
                    raise CliError('stale_preview', '预览已使用或过期，请重新预览。')
                pending.pop(old_id)
            if len(pending) >= 128:
                pending.pop(next(iter(pending)))
            if draws is not None:
                active = [k for k, v in pending.items() if v.draws is not None]
                if len(active) >= 16:
                    pending.pop(active[0])
            pending[ticket] = _Preview(now + _TTL, options, digest, plugins.current_remote(), draws, target)
        if draws is not None:
            result = dict(result, editing=dict(source=options['source'], unique=options.get('unique', True),
                                               no_style=options.get('no_style', False) or 'style_asset' in options,
                                               frozen=options.get('_frozen', False)))
        return dict(result, preview_id=ticket, submitted=False)

    def get_draw(ticket):
        with guard:
            saved = pending.get(ticket)
            if (not saved or saved.draws is None or saved.expires <= time.monotonic()
                    or saved.remote != plugins.current_remote()):
                raise CliError('stale_preview', '预览已使用或过期，请重新预览。')
        return saved

    def edit(payload, *, generated):
        if set(payload) != {'preview_id', 'action', 'indices'} or not isinstance(payload['preview_id'], str):
            raise CliError('bad_param', '仅接受预览凭据、操作和行号。')
        ticket = payload['preview_id']
        saved = get_draw(ticket)
        if payload['action'] == 'discard' and payload['indices'] == []:
            with guard:
                if pending.pop(ticket, None) is not saved:
                    raise CliError('stale_preview', '预览已使用或过期，请重新预览。')
            return dict(discarded=True)
        if saved.target != run_api.submission_target():
            raise CliError('stale_preview', '当前实例已切换，请重新预览。')
        # 不在锁内访问上游。旧票据仅在全部操作成功且未被其他请求消费时交换。
        options, draws = deepcopy(saved.options), deepcopy(saved.draws)
        before = _compose_draws(options, draws)
        if _digest(before) != saved.digest:
            raise CliError('stale_preview', '资源或工作流已变化，请重新预览。')
        draws = _edit_draws(options, draws, payload['action'], payload['indices'])
        options['count'] = len(draws)
        result = _compose_draws(options, draws)
        return issue(options, draws, result, saved.target, (ticket, saved))

    def drafts(payload, *, generated):
        action = payload.get('action')
        target = run_api.submission_target()
        path = ctx.state_dir('extractor') / 'mix-drafts.sqlite3'
        if action == 'list' and len(payload) == 1:
            return mix_drafts.store(path, target, action)
        if (action == 'save' and set(payload) == {'action', 'preview_id', 'indices'}
                and isinstance(payload['preview_id'], str) and isinstance(payload['indices'], list)):
            ticket = payload['preview_id']
            saved = get_draw(ticket)
            if saved.target != target:
                raise CliError('stale_preview', '当前实例已切换，请重新预览。')
            options, draws = deepcopy(saved.options), deepcopy(saved.draws)
            result = _compose_draws(options, draws)
            if _digest(result) != saved.digest:
                raise CliError('stale_preview', '资源或工作流已变化，请重新预览。')
            if payload['indices']:
                draws = _edit_draws(options, draws, 'keep', payload['indices'])
                options['count'] = len(draws)
                result['jobs'] = [j for i, j in enumerate(result['jobs']) if i in payload['indices']]
                # 保留原样本和画风，子集中的重复标记须按新顺序重算。
                seen = set()
                for item, job in zip(draws, result['jobs']):
                    job['duplicate'] = _body_key(item) in seen
                    seen.add(_body_key(item))
            if options.pop('locks', None):
                options['_frozen'] = True
            snapshot = dict(options=options, draws=draws, digest=_digest(result), plan_version=1,
                            texts=[job['positive'] for job in result['jobs']])
            if get_draw(ticket) is not saved or run_api.submission_target() != target:
                raise CliError('stale_preview', '预览已变化，请重试。')
            return mix_drafts.store(path, target, action, snapshot=snapshot)
        key = payload.get('id')
        if (action not in ('remove', 'restore', 'texts') or set(payload) != {'action', 'id'}
                or not isinstance(key, str) or not re.fullmatch('[a-f0-9]{32}', key)):
            raise CliError('bad_param', '请检查草稿操作及标识。')
        data = mix_drafts.store(path, target, action, key=key)
        if action == 'remove':
            return data
        if action == 'texts':
            return dict(texts=data['texts'])
        options, draws = data['options'], data['draws']
        result = _compose_draws(options, draws)
        checked = result
        if 'plan_version' not in data:
            # 旧草稿的摘要不含分组预览。仍核对原参数与图，再签发带实际目标的新票据。
            jobs = [job.copy() for job in result['jobs']]
            for job in jobs:
                job.pop('lora_plan', None)
            checked = dict(result, jobs=jobs)
        if _digest(checked) != data['digest']:
            raise CliError('stale_preview', '资源或工作流已变化，无法恢复原批次。仍可在创作中心读取正文。')
        return issue(options, draws, result, target)

    def history_path():
        return ctx.state_dir('extractor') / 'mix-history.jsonl'

    def save(row):
        # 单行追加；日志故障不能掩盖已入队的 prompt_id，也不能触发重投。
        try:
            with history_guard:
                # 逐项落盘，只在批次之间轮转；并发提交时等所有在写批次结束。
                rotate = not writing
                if row['status'] == 'queued' and row['position'] < row['total']:
                    writing.add(row['batch'])
                else:
                    writing.discard(row['batch'])
                path = history_path()
                line = (json.dumps(row, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8')
                if rotate and path.exists() and path.stat().st_size > 4 * 1024 * 1024:
                    path.replace(path.with_name(path.name + '.1'))
                with path.open('ab', buffering=0) as out:
                    if out.write(line) != len(line):
                        row['history_error'] = True
        except (OSError, ValueError, TypeError):
            row['history_error'] = True

    def history(query):
        if not ctx.can_write():
            raise CliError('forbidden', '随机批次含提示词和参数，仅管理员可查看。')
        def first(key, default):
            value = query.get(key, default)
            return value[0] if isinstance(value, list) and value else value
        try:
            limit = max(1, min(200, int(first('limit', 50))))
        except (TypeError, ValueError):
            raise CliError('bad_param', '历史条数应为整数。') from None
        batch = first('batch', '')
        rows = deque(maxlen=limit)
        try:
            path = history_path()
            with history_guard:
                for file in (path.with_name(path.name + '.1'), path):
                    if not file.exists():
                        continue
                    with file.open('rb') as stream:
                        for line in stream:
                            try:
                                row = json.loads(line)
                            except (UnicodeError, ValueError):
                                continue
                            if isinstance(row, dict) and row.get('batch') and (not batch or batch == row['batch']):
                                rows.append(row)
        except OSError as exc:
            raise CliError('history_unavailable', '批次历史暂时不可读。') from exc
        return {'items': list(reversed(rows))}

    def submit(payload, *, generated=False):
        if payload.get('confirm') is not True:
            raise CliError('bad_param', '请先预览并显式确认本批次。')
        ticket = str(payload.get('preview_id') or '')
        with guard:
            saved = pending.get(ticket)
            if not saved or saved.expires <= time.monotonic() or saved.remote != plugins.current_remote():
                raise CliError('stale_preview', '预览已使用或过期，请重新预览。')
            if (saved.draws is not None) != generated:
                raise CliError('stale_preview', '预览来源不同，请在原面板确认。')
            pending.pop(ticket)
        if saved.target != run_api.submission_target():
            raise CliError('stale_preview', '当前实例已切换，请重新预览。')
        prepared = []
        result = (_compose_draws(saved.options, saved.draws, prepared) if generated
                  else _compose(saved.options, prepared))
        if _digest(result) != saved.digest:
            raise CliError('stale_preview', '资源或工作流已变化，请重新预览。')
        jobs = result['jobs']
        total = len(jobs)

        def record(position, phase):
            return dict(jobs[position - 1], batch=ticket, position=position, total=total, phase=phase,
                        workflow=result['workflow'], seed=result['seed'], time=int(time.time()))

        pos = 1
        try:
            inventory = _Inventory(prepared, saved.target)
            for pos, job in enumerate(jobs, 1):
                _preflight(inventory, job, prepared[pos - 1])
        except Exception as exc:
            code = getattr(exc, 'code', E_VALIDATION)
            reason = exc.message if isinstance(exc, CliError) else '无法核验上游工作流与模型清单。'
            row = record(pos, 'preflight')
            row.update(status='failed', error=code, message=reason)
            save(row)
            message = f'第 {pos}/{total} 项预检失败，整批未提交：{reason}'
            if row.get('history_error'):
                message += '（历史写入失败）'
            raise CliError(code, message, data=dict(batch=ticket, position=pos, queued=0, total=total,
                                                   items=[row], report=getattr(exc, 'data', None))) from exc

        rows = []
        receipts = set()
        for pos, job in enumerate(jobs, 1):
            row = record(pos, 'submit')
            try:
                sent = run_api.submit(result['workflow'], job['params'], validate=True,
                                      remote=plugins.current_remote(), expected_target=saved.target,
                                      expected_graph_hash=job['graph_hash'], require_receipt=True)
                if sent['prompt_id'] in receipts:
                    raise CliError('receipt_unknown', '批内任务 ID 重复，请先到任务中心核对，勿重复提交。')
                receipts.add(sent['prompt_id'])
                row.update(status='queued', prompt_id=sent['prompt_id'])
            except Exception as exc:
                row.update(status='failed', error=getattr(exc, 'code', 'submit_failed'),
                           message=exc.message if isinstance(exc, CliError) else '提交失败，请检查上游。')
            rows.append(row)
            save(row)
            if row['status'] == 'failed':
                break
        return dict(batch=ticket, items=rows, queued=len(receipts), total=total)

    def route(fn):
        def handler(q, body):
            if not ctx.can_write():
                raise CliError('forbidden', '只读会话不能使用生成接口。')
            return fn(body or {})
        return handler

    def local_route(fn):
        def handler(q, body):
            if ctx.current_role() != 'admin' or not ctx.is_loopback() or not ctx.can_write():
                raise CliError('forbidden', '智能搭配仅限本机管理员。')
            if not isinstance(body, dict):
                raise CliError('bad_param', '请求格式错误。')
            return fn(body, generated=True)
        handler.local_browser_only = True
        handler.no_store = True
        return handler

    # 与既有离线 mix.preview 能力分离，避免远端和网关触发衣橱调用。
    for action, fn in [('draw-preview', preview), ('draw-edit', edit), ('draw-submit', submit),
                       ('draw-drafts', drafts)]:
        ctx.register_route('POST', '/api/extractor/v1/mix/' + action, local_route(fn))
    ctx.register_route('POST', '/api/extractor/v1/mix/style-preview',
                       local_route(lambda body, generated: _random_style(dict(body, count=1))))

    ctx.register_route('GET', '/api/extractor/v1/mix/sources',
                       lambda: plugins.call_capability('asset.libraries', {}, plugin='intake')['result'])
    ctx.register_route('GET', '/api/extractor/v1/mix/history', history)
    ctx.register_capability('style.random', _random_style, title='从统一索引抽取画风', kind='source',
                            description='按库和标签抽取结构化画风，不排队。单条可直接读取 style。',
                            payload={'style_library': '', 'style_tag': '', 'count': 1, 'unique': True, 'seed': ''},
                            result={'items': '画风及来源列表', 'seed': '抽取种子'},
                            admin_only=True, public=lambda result: result)
    for action, fn in [('preview', preview), ('submit', submit)]:
        ctx.register_route('POST', '/api/extractor/v1/mix/' + action, route(fn))
        ctx.register_capability('mix.' + action, fn, title='随机组合 · ' + action, admin_only=True,
                                public=lambda result: result)
