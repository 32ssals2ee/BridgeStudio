"""工作流适配、界面方案和画风预设。本地持久化与当前实例隔离。"""
from __future__ import annotations

import hashlib
import json
import secrets
import threading
import time
from pathlib import Path

from agentbridge import config, registry
from agentbridge.comfy import ComfyClient
from agentbridge.filelock import FileLock, atomic_write_json
from agentbridge.output import CliError
from agentbridge.services import lora, run_api
from . import assets, controls, mimi
from .controls import require

PROVIDERS = (mimi,)
_CACHE = {}
_GUARD = threading.Lock()
_SUBMISSIONS = {}


def _inventory(client):
    try:
        files = client.get('/models/loras')
    except CliError as exc:
        raise CliError(exc.code, '当前实例 LoRA 清单未核实，请检查连接后刷新') from exc
    require(isinstance(files, list) and files and all(map(assets.relative_lora, files)),
            '当前实例 LoRA 清单未核实，请确认扫描完成后刷新')
    return assets.LoraIndex(files)


def _catalog(client):
    """Only the target instance confirms availability. Local scans supply details."""
    try:
        index = _inventory(client)
    except CliError:
        index = None
    warning = ''
    try:
        scanned = lora.scan_loras(with_meta=True)
    except (OSError, CliError) as exc:
        if index is None:
            raise CliError('bad_param', 'LoRA 清单未核实，本机详情读取失败，请刷新重试') from exc
        warning = '本机 LoRA 详情读取失败，仅显示当前实例文件名'
        scanned = []
    keys = ('model_name', 'base_model', 'tags', 'trigger_words', 'preview', 'size', 'note', 'favorite')
    items = {}
    if index:
        for rel in index.files:
            items[rel] = dict(name=lora.lora_stem(rel), rel=rel, available=True)
    for entry in scanned:
        if not assets.relative_lora(entry.get('rel')):
            continue
        rel = entry['rel'].strip().replace('\\', '/')
        if index and rel not in items:
            candidates = index.paths.get(assets.lora_key(rel).lower(), [])
            if len(candidates) == 1 and (rel.lower() == candidates[0].lower() or rel == assets.lora_key(rel)):
                rel = candidates[0]
        item = items.setdefault(rel, dict(name=lora.lora_stem(rel), rel=rel))
        item.update({k: entry[k] for k in keys if entry.get(k)})
    return dict(items=list(items.values()), verified=index is not None, warning=warning)


def _resolve_rows(rows, index):
    result = dict(missing=[], ambiguous=[], unverified=[], remapped={})
    for i, row in enumerate(rows):
        if not row.get('active', True):
            continue
        if index is None:
            result['unverified'].append(i)
            continue
        name = row['name']
        matches = index.matches(name)
        if not matches:
            result['missing'].append(i)
        elif len(matches) > 1:
            result['ambiguous'].append(i)
        else:
            key = assets.lora_key(name)
            path = matches[0]
            # Keep unambiguous bare names and the Manager's optional extension.
            has_ext = name.strip().lower().endswith(lora.LORA_EXTS)
            target = path if has_ext else assets.lora_key(path)
            if key == lora.lora_stem(path) and '/' not in key:
                target = target.rsplit('/', 1)[-1]
            if name.replace('\\', '/') != target:
                result['remapped'][i] = target
    return result


def _check_managers(graph, client):
    available = None
    for key, node in graph.items():
        if node['class_type'] != controls.MANAGER:
            continue
        inputs = node['inputs']
        value = inputs.get('loras')
        if not isinstance(value, dict) or not value.get('__value__'):
            continue
        rows = registry.parse_lora_specs(value)
        if not any(row['active'] for row in rows):
            continue
        if available is None:
            available = _inventory(client)
        result = _resolve_rows(rows, available)
        for issue, label, action in [('missing', '缺少', '请替换或停用'), ('ambiguous', '同名', '请选择完整相对路径')]:
            failed = result[issue]
            if failed:
                indexes = '、'.join(str(i + 1) for i in failed[:15])
                raise CliError('bad_param', f'管理器 #{key} {label} {len(failed)} 条 LoRA（第 {indexes} 行），{action}')
        if result['remapped']:
            # MIMI builds nodes with rows shared by the cached source and saved styles.
            raw = value['__value__']
            resolved = list(raw) if isinstance(raw, list) and all(isinstance(r, dict) for r in raw) else list(rows)
            for i, name in result['remapped'].items():
                resolved[i] = dict(resolved[i], name=name)
            inputs['loras'] = dict(value, __value__=resolved)
            if isinstance(inputs.get('text'), str):
                names = {rows[i]['name']: name for i, name in result['remapped'].items()}
                inputs['text'] = assets.remap_lora_tags(inputs['text'], names)


def _digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, default=str).encode()).hexdigest()


def _source(spec):
    if spec.get('source_format') == 'api':
        return None
    path = Path(spec['_file']).with_name('_src_' + spec['id'] + '.ui.json')
    return path if path.is_file() and not path.is_symlink() else None


def _stamp(spec, src):
    paths = [Path(spec['_file']), registry.api_path(spec)]
    paths.extend(registry.api_path(spec, v) for v in registry.variants(spec))
    if src:
        paths.append(src)
    return [(str(p), p.stat().st_mtime_ns, p.stat().st_size) for p in paths]


def _load(spec, target, client, refresh=False):
    src = _source(spec)
    expected = spec.get('_toolflow', {}).get('source_fingerprint')
    if spec.get('source_format') == 'ui' and expected:
        require(src, '缺少源画布，请恢复源文件或重新导入')
    stamp = _stamp(spec, src)
    key = (target, spec['id'])
    with _GUARD:
        saved = _CACHE.get(key)
        if not refresh and saved and saved['stamp'] == stamp and saved['expires'] > time.monotonic():
            return saved
    ui = {}
    if src:
        require(src.stat().st_size <= 20 * 1024 * 1024, '源文件超过 20 MiB')
        try:
            ui = json.loads(src.read_text('utf-8-sig'))
        except ValueError as exc:
            raise CliError('bad_param', '源画布读取失败，请重新导入') from exc
        require(isinstance(ui, dict), '无效的源画布')
        from .importer import graph_fingerprint
        require(not expected or graph_fingerprint(ui) == expected, '源画布与导入版本不一致，请重新导入')
    provider = next((p for p in PROVIDERS if p.matches(ui)), None)
    if provider:
        try:
            plan = provider.describe(ui, client)
        except (KeyError, IndexError, StopIteration, TypeError, ValueError) as exc:
            raise CliError('bad_param', '源画布结构有变，请核对分支和节点版本') from exc
        version = _digest([target, spec, ui])
    else:
        plan = controls.generic(spec, client)
        version = _digest([target, spec, plan['graphs']])
    plan['available'] = None
    if plan['slots'] or any(f['type'] == 'loras' for f in plan['fields']):
        try:
            plan['available'] = _inventory(client)
        except CliError as exc:
            plan['notes'].append(f'未能核对 LoRA 清单（{exc.code}），预检时将重试。')
    require(_stamp(spec, src) == stamp, '工作流正在更改，请重新加载')
    plan.update(provider=provider, stamp=stamp, version=version, expires=time.monotonic()+60)
    with _GUARD:
        if len(_CACHE) >= 12:
            _CACHE.pop(next(iter(_CACHE)))
        _CACHE[key] = plan
    return plan


def check_layout(plan, layout):
    require(isinstance(layout, dict) and set(layout) == {'version', 'fields'} and type(layout['version']) is int
            and layout['version'] == 1,
            '方案必须包含 version 1 和 fields 数组')
    items = layout['fields']
    fields = plan['fields']
    require(isinstance(items, list) and len(items) <= len(fields), '字段数量不正确')
    seen = set()
    for item in items:
        require(isinstance(item, dict) and not set(item) - {'id', 'group', 'label', 'level', 'when'},
                '只允许 id、group、label、level、when')
        index = item.get('id')
        require(type(index) is int and 0 <= index < len(fields) and index not in seen, '未知或重复字段编号')
        seen.add(index)
        for key in ('group', 'label'):
            val = item.get(key, 'default')
            require(isinstance(val, str) and 0 < len(val) <= 60 and val.strip(), '分组和名称限 1–60 个字符')
        require(item.get('level', 'main') in ('main', 'more', 'hidden'), '显示级别应为 main、more 或 hidden')
        if 'when' in item:
            rule = item['when']
            require(isinstance(rule, dict) and set(rule) == {'id', 'is'}, 'when 需要 id 与 is')
            parent = rule['id']
            require(type(parent) is int and 0 <= parent < len(fields) and parent != index, '条件字段不存在或引用自身')
            field = fields[parent]
            count = 2 if field['type'] == 'bool' else len(field.get('options') or [])
            require(type(rule['is']) is int and 0 <= rule['is'] < count, '条件选项编号越界')
    dependencies = {i['id']: i['when']['id'] for i in items if 'when' in i}
    for idx in dependencies:
        path = set()
        while idx in dependencies:
            require(idx not in path, '显示条件存在循环')
            path.add(idx)
            idx = dependencies[idx]
    return layout


def brief(plan):
    # 仅读取白名单中的结构，节点编号重新编码，不传原始标题、选项内容、文本和默认值。
    labels = {}

    def number(vid, nid):
        return labels.setdefault((vid, str(nid)), len(labels))

    topology = []
    for row in plan['topology']:
        if len(row) == 4:
            vid, nid, cls, inputs = row
            links = {k: [number(vid, v[0]), v[1]] for k, v in inputs.items()}
        else:
            nid, cls, inputs = row
            vid = 0
            links = [number(vid, n) for n in inputs]
        topology.append([number(vid, nid), cls, links])
    candidates = []
    for idx, f in enumerate(plan['fields']):
        entry = dict(id=idx, type=f['type'], options=2 if f['type'] == 'bool' else len(f.get('options') or []),
                     level='hidden' if f.get('hidden') else 'more' if f.get('advanced') else 'main')
        if f.get('node'):
            variant = (f.get('variants') or [None])[0]
            vi = list(plan['graphs']).index(variant) if variant in plan.get('graphs', {}) else 0
            entry.update(node=number(vi, f['node']), input=f.get('input'), cls=f.get('cls'))
        if plan['kind'] == 'mimi':
            entry.update(label=f['label'], group=f['section'])
            if f['key'] in ('bus', 'mode', 'm', 'k', 'speed'):
                entry['choices'] = f['options']
        candidates.append(entry)
    return dict(kind=plan['kind'], fields=candidates, topology=topology)


def _library(plan, state):
    library = dict(plan['slots'])
    for key, preset in state['styles'].items():
        if preset is None:
            library.pop(key, None)
        else:
            library[key] = preset
    return library


def _draft_library(plan, state, drafts):
    library = _library(plan, state)
    slots = {'draft_' + f['key']: f for f in _fields(plan, state) if f['type'] == 'slot'}
    require(isinstance(drafts, dict) and drafts.keys() <= slots.keys(), '临时画风需要有效的目标管理器')
    for key, rows in drafts.items():
        original = library.get(slots[key]['default'], {})
        library[key] = dict(rows=controls.normalize_rows(rows), origin=original.get('origin', slots[key]['default']))
        if 'node' in original:
            library[key]['node'] = original['node']
    return library


def _styles(plan, state):
    items = []
    for key, item in _library(plan, state).items():
        rows = item['rows']
        result = _resolve_rows(rows, plan['available'])
        items.append(dict(id=key, name=item['name'], bank=item['bank'], count=len(rows),
                          origin=item.get('origin', key), missing=len(result['missing']),
                          ambiguous=len(result['ambiguous']), unverified=len(result['unverified']),
                          active=sum(1 for row in rows if row.get('active', True)), edited=key in state['styles']))
    defaults = {f['key']: f['default'] for f in _fields(plan, state) if f['type'] in ('slot', 'loras')}
    return dict(styles=items, revision=state['revision'], slot_defaults=defaults,
                bindings=state.get('bindings', {}), recover=[key for key in plan['slots'] if key in state['styles']])


def _fields(plan, state):
    library = _library(plan, state)
    fields = []
    for field in plan['fields']:
        key = state.get('bindings', {}).get(field['key'])
        if field['type'] == 'slot':
            selected = key or field['default']
            field = dict(field, default=selected if selected in library else '')
        elif field['type'] == 'loras' and key in library:
            field = dict(field, default=library[key]['rows'])
        fields.append(field)
    return fields


def _public(plan, state):
    fields = []
    for f in _fields(plan, state):
        item = {k: f[k] for k in ('key', 'label', 'section', 'type', 'default', 'advanced', 'hidden',
                'options', 'choices', 'hint', 'when', 'bank', 'input', 'min', 'max', 'step', 'variant_defaults',
                'dynamic_image', 'image_role') if k in f}
        if item['type'] == 'seed':
            item['default'] = str(item.get('default', -1))
            if 'variant_defaults' in item:
                item['variant_defaults'] = {k: str(v) for k, v in item['variant_defaults'].items()}
        fields.append(item)
    return dict(version=plan['version'], kind=plan['kind'], fields=fields, notes=plan['notes'],
                input_tools=plan.get('input_tools', []),
                prompt_slot=plan.get('prompt_slot'), layout=state['layout'],
                histories=len(state['history']), variant=plan.get('variant'),
                **_styles(plan, state))


def _save(plan, state, payload):
    op = payload['op']
    if op in ('save_layout', 'rollback'):
        if op == 'rollback':
            require(state['history'], '没有可回退方案')
            state['layout'] = state['history'].pop()
        else:
            layout = check_layout(plan, payload.get('layout'))
            if layout != state['layout']:
                state['history'] = [*state['history'][-9:], state['layout']]
                state['layout'] = layout
        return dict(layout=state['layout'], histories=len(state['history']))
    key = payload.get('style', '')
    require(isinstance(key, str), '画风编号错误')
    library = _library(plan, state)
    if op == 'restore':
        require(key in plan['slots'], '请选原始管理器')
        state['styles'].pop(key, None)
    elif op == 'delete':
        require(key in library, '画风已删除')
        if key in plan['slots']:
            state['styles'][key] = None
        else:
            del state['styles'][key]
    elif op == 'save_style':
        target = payload.get('target', '')
        require(isinstance(target, str) and (not target or any(
            f['key'] == target and f['type'] in ('slot', 'loras') for f in plan['fields'])), '请选择有效的目标管理器')
        require(not key or key in library, '保存前请重新选择画风')
        name = payload.get('name')
        require(isinstance(name, str) and 0 < len(name.strip()) <= 180, '请输入画风名称')
        rows = controls.normalize_rows(payload.get('rows'))
        source = key or payload.get('copy_from', '')
        require(isinstance(source, str) and (not source or source in library), '来源画风已删除')
        original = library.get(source, {})
        bank = original['bank'] if key else 'user'
        key = key or 'user_' + secrets.token_hex(10)
        state['styles'][key] = dict(name=name.strip(), rows=rows, bank=bank)
        if source:
            state['styles'][key]['origin'] = original.get('origin', source)
        if 'node' in original:
            state['styles'][key]['node'] = original['node']
        if target:
            state.setdefault('bindings', {})[target] = key
    else:
        raise CliError('bad_param', '未知操作')
    if op in ('delete', 'restore'):
        state['bindings'] = {k: v for k, v in state.get('bindings', {}).items() if v != key}
    return dict(style=key)


def _refresh_image_options(plan, edits, client):
    # Uploads can add an input while both the adapter and object_info still hold the old list.
    changed = [f for f in plan['fields'] if f.get('dynamic_image') and f['key'] in edits
               and edits[f['key']] not in f['options']]
    if not changed:
        return
    classes = sorted({f['cls'] for f in changed})
    info = client.object_info_for(classes, refresh=True)
    options = {cls: controls.literal(info, cls, 'image', None, '', '', '')['options'] for cls in classes}
    for f in changed:
        require(edits[f['key']] in options[f['cls']], f"{f['label']} 未在当前实例找到，请重新选择图片")
    with _GUARD:
        plan['fields'] = [dict(f, options=options[f['cls']]) if f.get('dynamic_image') and f['cls'] in options else f
                          for f in plan['fields']]


def _prepare_layouts(plan, variant, params):
    for group in plan.get('input_tools', []):
        if group['variant'] != variant:
            continue
        for layout in group['layouts']:
            key = layout['key']
            if key not in params:
                continue
            if layout['kind'] == 'moss':
                params[key] = mimi._layout_state(params[key], '')
            elif layout['kind'] == 'kj' and params[key].strip():
                try:
                    rows = json.loads(params[key])
                except ValueError as exc:
                    raise CliError('bad_param', 'KJ 布局 JSON 无法解析') from exc
                require(isinstance(rows, list) and all(isinstance(row, dict) for row in rows), 'KJ 布局需要对象数组')


def _execute(spec, plan, state, payload, target, client):
    edits = payload.get('edits', {})
    if isinstance(edits, dict):
        if plan.get('variant'):
            variant = registry.variant_id(spec, edits)
            inactive = {f['key'] for f in plan['fields'] if not registry.field_active(f, variant)}
            edits = {k: v for k, v in edits.items() if k not in inactive}
        _refresh_image_options(plan, edits, client)
    fields = _fields(plan, state)
    values = controls.values_for(fields, edits)
    submit = payload['op'] == 'submit'
    seeds = {}
    provider = plan['provider']
    if provider:
        library = _draft_library(plan, state, payload.get('draft_styles', {}))

        def compile_graph(params):
            graph, used = provider.build(plan, controls.values_for(fields, params), library)
            seeds.clear()
            seeds.update(used)
            registry.validate_workflow_value(graph)
            return graph

        params = {k: values[k] for k in edits}
        adapted = dict(id=spec['id'], fields=fields, defaults={})
        prepared = run_api.prepare_graph(adapted, compile_graph(params), params, rebuild=compile_graph)
    else:
        variant = registry.variant_id(spec, values)
        changed = edits.keys() | state.get('bindings', {}).keys()
        params = controls.variant_params(fields, values, changed, variant)
        _prepare_layouts(plan, variant, params)
        prepared = run_api.prepare_submission(spec['id'], params, dry_run=not submit, client=client,
                                              extra_fields=plan['extras'])
    graph = prepared['graph']
    if payload.get('single_image') is True:
        for node in graph.values():
            batch = node['inputs'].get('batch_size', 1)
            require(type(batch) is int and batch == 1, '无法确认批量为 1，请检查批量节点及连线')
    _check_managers(graph, client)
    run_api._preflight(graph, client=client)
    require(_stamp(spec, _source(spec)) == plan['stamp'], '工作流已被修改，请刷新')
    if submit:
        return _submit_once(prepared, payload, seeds, target, client)
    return dict(nodes=len(graph), seeds=seeds, graph=json.dumps(graph, ensure_ascii=False, indent=2))


def _submit_once(prepared, payload, seeds, target, client):
    request = payload.get('request_id')
    require(isinstance(request, str) and 1 <= len(request) <= 80, '缺少提交编号')
    token = (target, request)
    signature = _digest(payload)
    with _GUARD:
        now = time.monotonic()
        for key, (_, expires, _) in list(_SUBMISSIONS.items()):
            if expires < now:
                del _SUBMISSIONS[key]
        if token in _SUBMISSIONS:
            previous, _, result = _SUBMISSIONS[token]
            require(signature == previous, '请使用新的提交编号')
            require(result, '已请求提交，请先在任务中心核对进度')
            return result
        _SUBMISSIONS[token] = (signature, now + 600, None)
    result = run_api.submit_prepared(prepared, validate=False, client=client, expected_target=target)
    response = dict(prompt_id=result['prompt_id'], seeds=seeds)
    with _GUARD:
        _SUBMISSIONS[token] = (signature, now + 600, response)
    return response


def dispatch(payload):
    require(isinstance(payload, dict), '请求格式错误')
    op = payload.get('op')
    target = run_api.submission_target()
    client = ComfyClient(base_url=target[1])
    if op == 'loras':
        return _catalog(client)
    if op == 'list':
        items = [dict(id=key, name=s.get('name') or key, builtin=s.get('_source') == 'builtin')
                 for key, s in registry.load_all(refresh=True).items()]
        return dict(items=sorted(items, key=lambda item: item['builtin']))
    ident = payload.get('id')
    require(isinstance(ident, str) and registry.valid_id(ident), '请选择工作流')
    spec = registry.get(ident)
    plan = _load(spec, target, client, refresh=payload.get('refresh') is True)
    if op != 'open':
        require(payload.get('version') == plan['version'], '工作流或实例已变化，请重新加载')
    require(target == run_api.submission_target(), '实例已切换，请重新加载')
    folder = config.state_dir('toolflow/adapters')
    path = folder / (plan['version'] + '.json')
    with FileLock(path.with_suffix('.lock'), required=True):
        state = (json.loads(path.read_text('utf8')) if path.exists() else
                 dict(revision=0, styles={}, layout={'version': 1, 'fields': []}, history=[]))
        if op == 'open':
            return _public(plan, state)
        require(type(payload.get('revision')) is int and state['revision'] == payload['revision'], '另一窗口已保存更改，请刷新后重试')
        if op == 'brief':
            return brief(plan)
        if op == 'stacks':
            keys = payload.get('styles')
            library = _library(plan, state)
            require(isinstance(keys, list) and len(keys) <= 1000 and
                    all(isinstance(k, str) and k in library for k in keys), '画风不存在')
            rows = [library[key]['rows'] for key in keys]
            require(sum(map(len, rows)) <= 1000, '合并画风最多 1000 条 LoRA')
            return dict(rows=rows)
        if op == 'style':
            key = payload.get('style')
            library = _library(plan, state)
            require(isinstance(key, str) and key in library, '画风不存在')
            rows = library[key]['rows']
            return dict(rows=rows, name=library[key]['name'], **_resolve_rows(rows, plan['available']))
        if op == 'check':
            return dict(layout=check_layout(plan, payload.get('layout')))
        if op not in ('preview', 'submit'):
            changed = _save(plan, state, payload)
            state['revision'] += 1
            atomic_write_json(path, state, sync=True)
            return {**changed, **_styles(plan, state)}
    return _execute(spec, plan, state, payload, target, client)
