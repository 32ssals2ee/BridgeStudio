"""本机创作台参数对照。服务端只缓存摘要、回执和任务号。"""
from __future__ import annotations

from copy import deepcopy
import hashlib
from itertools import product
import json
import math
import secrets
import threading
import time

from .. import registry
from ..comfy import ComfyClient, list_options
from ..output import CliError
from . import lora, run_api, studio_edits, workflow
from .studio_edits import require
from .workflow_fields import SAMPLERS, _ordered_nodes, prompt_sources

_lock = threading.Lock()
_records = {}
_TTL = 900
_MAX_RECORDS = 128
_MAX_BYTES = 32 * 1024 * 1024


def _encode(value):
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False).encode()
    except (ValueError, TypeError, OverflowError, RecursionError):
        raise CliError('bad_param', '参数无法序列化，请检查权重与工作流') from None


def _digest(value):
    return hashlib.sha256(_encode(value)).hexdigest()


def _sources(graph):
    seeds, images = [], []
    live = dict(_ordered_nodes(graph))
    for nid, node in live.items():
        kind = node['class_type']
        inputs = node.get('inputs') or {}
        if kind in ('LoadImage', 'LoadImageMask'):
            require(registry.valid_input_ref(inputs.get('image')), f'#{nid} 请先选图或使用已上传的图片引用')
            images.append(dict(node=nid, ref=inputs['image']))
        if kind == 'SamplerCustomAdvanced':
            link = inputs.get('noise')
            require(isinstance(link, list) and len(link) == 2 and type(link[1]) is int and link[1] == 0
                    and live.get(str(link[0]), {}).get('class_type') == 'RandomNoise',
                    f'#{nid} 无法核实噪声来源，请使用直连的 RandomNoise')
        if (kind in SAMPLERS and kind != 'SamplerCustomAdvanced') or kind == 'RandomNoise':
            key = 'seed' if kind == 'KSampler' else 'noise_seed'
            seed = inputs.get(key)
            require(type(seed) is int and 0 <= seed < 2**64, f'#{nid}.{key} 需要固定的非负整数种子')
            seeds.append(dict(node=nid, input=key, value=str(seed)))
        elif any(k in inputs for k in ('seed', 'noise_seed')) or 'random' in kind.lower():
            raise CliError('bad_param', f'#{nid} 存在未识别的随机来源，无法进行单变量对照')
    require(seeds, '没有找到可核对的种子')
    return seeds, images, live


_WEIGHTS = ('strength', 'scan', 'linked')
_LORA = (*_WEIGHTS, 'off', 'file', 'combo')
_SAMPLING = ('steps', 'cfg', 'denoise', 'sampler_name', 'scheduler', 'start_at_step', 'end_at_step')


def _number(value):
    return type(value) in (int, float) and abs(value) < 2**53 and math.isfinite(value)


def plan_settings(payload):
    """Validate a desk plan or a saved experiment without opening workflows or querying ComfyUI."""
    require(isinstance(payload, dict) and isinstance(payload.get('workflow'), str)
            and payload['workflow'] and isinstance(payload.get('params'), dict), '请选择工作流和实验参数')
    params = payload['params']
    if set(payload) == {'workflow', 'params', 'axes'}:
        axes = payload['axes']
        require(isinstance(axes, list) and 1 <= len(axes) <= 2, '请选择 X 轴或 X/Y 双轴')
    else:
        # 已打开的旧版创作台以 mode=model 表示 LoRA 的 MODEL 权重。
        require(set(payload) - {'mode'} == {'workflow', 'params', 'key', 'index', 'weights'}, '请重新预览')
        mode = payload.get('mode', 'model')
        require(mode in ('model', 'scan', 'linked', 'off'), '请选择对照模式')
        axes = [dict(kind='strength' if mode == 'model' else mode, key=payload['key'],
                     index=payload['index'], values=payload['weights'])]
    normalized = []
    for axis in axes:
        require(isinstance(axis, dict) and isinstance(axis.get('key'), str), '请选择实验槽位')
        kind, key, values = axis.get('kind'), axis['key'], axis.get('values')
        require(kind in (*_LORA, *_SAMPLING, 'model', 'prompt', 'negative') and isinstance(values, list)
                and set(axis) == ({'kind', 'key', 'values', 'index'} if kind in _LORA else {'kind', 'key', 'values'}),
                '请选择可用的对照参数')
        if kind == 'off':
            require(not values, '逐项关闭无需填写权重')
        else:
            require(2 <= len(values) <= 8, '每轴需要 2 至 8 个候选')
        if kind in _WEIGHTS:
            require(all(map(_number, values)) and (kind != 'strength' or len(set(values)) == len(values)),
                    '请输入不同的有限权重')
            values = sorted(set(values))
        if kind in _LORA:
            index, stack = axis['index'], params.get(key)
            require(isinstance(stack, list) and 1 <= len(stack) <= 128 and type(index) is int
                    and 0 <= index < len(stack), '请选择有效的 LoRA 槽位')
            for row in stack:
                require(isinstance(row, dict) and set(row) == {'name', 'strength', 'clipStrength', 'active'}
                        and registry.valid_input_ref(row['name']) and len(row['name']) <= 512
                        and type(row['active']) is bool and _number(row['strength']) and _number(row['clipStrength']),
                        '请核对 LoRA 相对名称、启用状态和双权重')
            require(stack[index]['active'], '请先启用目标 LoRA')
            if kind == 'file':
                require(all(registry.valid_input_ref(v) and len(v) <= 512 and v.lower().endswith(lora.LORA_EXTS)
                            and '<' not in v and '>' not in v for v in values), '请使用完整的 LoRA 相对文件名')
            if kind in ('combo', 'off'):
                active = [i for i, row in enumerate(stack) if row['active']]
                require(len(active) <= 12, '逐项关闭和组合每轮最多 12 个启用槽位')
                if kind == 'off':
                    values = active
                else:
                    for group in values:
                        require(isinstance(group, list) and all(type(i) is int and i in active for i in group)
                                and len(set(group)) == len(group), '组合只可选取本组已启用的序号')
        elif kind in ('model', 'sampler_name', 'scheduler'):
            require(all(registry.valid_input_ref(v) and len(v) <= 1024 for v in values), '请核对选项或模型相对名')
        elif kind in ('prompt', 'negative'):
            require(all(isinstance(v, str) and v.strip() and chr(0) not in v for v in values), '请核对提示词候选')
        else:
            require(all(_number(v) and v >= 0 and (kind != 'denoise' or v <= 1) and
                        ('step' not in kind or type(v) is int) for v in values), '请核对采样数值和步数')
        normalized.append(dict(axis, values=values))
    return payload['workflow'], params, normalized


def _slot(base, live, entry, probe, unique):
    name = entry['name'].replace('\\', '/')
    candidates = [nid for nid, node in live.items()
                  if node['class_type'] in ('LoraLoader', 'LoraLoaderModelOnly')
                  and str(node['inputs'].get('lora_name')).replace('\\', '/') == name]
    # 同名槽位用一次仅改变模型权重的干跑定位，不依赖图的遍历顺序或临时节点名。
    if len(candidates) > 1 and not unique:
        weight = 0.0 if entry['strength'] else 1.0
        changed = probe(weight)
        candidates = [nid for nid in candidates if changed.get(nid) != base[nid]]
        if len(candidates) == 1:
            expected = deepcopy(base)
            expected[candidates[0]]['inputs']['strength_model'] = weight
            require(_encode(changed) == _encode(expected), '同名槽位出现其他变化')
    require(len(candidates) == 1, '请选择唯一可达的原生 LoRA，重复加载可改用扫描模式')
    nid = candidates[0]
    slot = base[nid]['inputs']
    require(slot.get('strength_model') == entry['strength']
            and ('clip' not in slot or slot.get('strength_clip') == entry['clipStrength']),
            '实际权重与所选条目不一致，请检查 LoRA 映射')
    return nid


def _resolve_lora(axis, params, spec, variant, base, live, build, legacy):
    key, kind, index = axis['key'], axis['kind'], axis['index']
    field = registry.field_map(spec).get(key)
    require(field and field['type'] == 'loras' and registry.field_active(field, variant)
            and not field.get('hidden'), 'LoRA 映射已变化，请重新选择工作流')
    stack = params[key]
    indices = [i for i, x in enumerate(stack) if x['active']] if kind in ('off', 'combo') else [index]
    nid, port = registry.field_target(field, variant)
    manager = port == 'loras' and not field.get('virtual') and spec.get('lora_backend') != 'chain'
    if manager:
        require(live.get(nid, {}).get('class_type') in registry.MANAGER_STACKS and
                base[nid]['inputs'].get(port) == registry.coerce(field, stack), '管理器与目标栈不匹配或未连接到输出')
        slots = dict.fromkeys(indices, nid)
    else:
        def probe(weight):
            values = deepcopy(params)
            values[key][i]['strength'] = weight
            return build(values)

        slots = {}
        for i in indices:
            slots[i] = _slot(base, live, stack[i], probe, legacy and kind == 'strength')
        require(len(set(slots.values())) == len(indices), '多个槽位对应同一个节点')
    clip = {i for i in indices if manager or 'clip' in base[slots[i]]['inputs']}
    require(kind != 'linked' or index in clip, '当前节点仅连接模型，请选模型权重扫描')
    if kind == 'off':
        axis['values'] = [i for i in indices if stack[i]['strength'] or (i in clip and stack[i]['clipStrength'])]
    if kind in ('scan', 'linked'):
        axis['values'] = [w for w in axis['values'] if w != stack[index]['strength'] or
                          (kind == 'linked' and w != stack[index]['clipStrength'])]
    return dict(axis, slots=slots, manager=manager, clip=clip, node=slots[index], input=port,
                original=stack[index]['strength'], originalClip=stack[index]['clipStrength'] if index in clip else None,
                name=stack[index]['name'])


def _resolve_field(axis, fields, variant, source, live):
    key, kind = axis['key'], axis['kind']
    field = fields.get(key)
    require(field and registry.field_active(field, variant) and not field.get('hidden') and not field.get('virtual'),
            '参数未映射到当前工作流与模式，请重新选择槽位')
    nid, port = registry.field_target(field, variant)
    node = live.get(nid, {})
    cls, original = node.get('class_type'), node.get('inputs', {}).get(port)
    raw = source.get(nid, {}).get('inputs', {}).get(port)
    require(raw is not None and not isinstance(raw, list) and type(original) in (str, float, int),
            f'#{nid}.{port} 已连线或未连接到输出，请选择可核对的直接输入')
    if kind == 'model':
        valid = port in ('ckpt_name', 'unet_name') and port in studio_edits.LOADERS.get(cls, ())
    elif kind in ('prompt', 'negative'):
        paths = prompt_sources(live, [])
        side, other = ('positive', 'negative') if kind == 'prompt' else ('negative', 'positive')
        valid = (nid, port) in paths[side] and (nid, port) not in paths[other]
    else:
        valid = port == kind and cls in (*SAMPLERS, 'BasicScheduler', 'CFGGuider', 'KSamplerSelect')
    require(valid, f'#{nid}.{port} 无法唯一核对该实验参数，请检查字段映射或共用的提示词')
    return dict(axis, node=nid, input=port, original=original, field=field)


def _change(axis, value, params, expected, spec, variant):
    key, kind, nid, port = (axis[k] for k in ('key', 'kind', 'node', 'input'))
    if kind not in _LORA:
        params[key] = value
        if key == spec.get('prompt_slot') and '__studio_words' in params:
            value = studio_edits.merge_words(spec, params)[key]
        expected[nid]['inputs'][port] = registry.coerce(axis['field'], value)
        return
    stack = params[key]
    for i, target in axis['slots'].items():
        entry = stack[i]
        if kind == 'file':
            entry['name'] = value
        elif kind in _WEIGHTS:
            entry['strength'] = value
            if kind == 'linked':
                entry['clipStrength'] = value
        elif (kind == 'off' and i == value) or (kind == 'combo' and i not in value):
            entry['strength'] = 0
            if i in axis['clip']:
                entry['clipStrength'] = 0
        if not axis['manager']:
            inputs = expected[target]['inputs']
            inputs['strength_model'] = float(entry['strength'])
            if i in axis['clip']:
                inputs['strength_clip'] = float(entry['clipStrength'])
            if kind == 'file':
                inputs['lora_name'] = value
    if axis['manager']:
        inputs = expected[nid]['inputs']
        entries = registry.parse_lora_specs(stack)
        inputs[port] = {'__value__': entries}
        if isinstance(inputs.get('text'), str) and not any(
                registry.field_target(f, variant) == (nid, 'text') for f in spec['fields']):
            inputs['text'] = registry._sync_lora_text(inputs['text'], entries)


@lora.batch_index()
def _plan(payload):
    wf, params, requests = plan_settings(payload)
    legacy = 'axes' not in payload
    prepared = run_api.prepare_submission(wf, deepcopy(params), dry_run=True)
    spec = prepared['spec']
    baseline = _encode(prepared['graph'])
    base = json.loads(baseline)
    seeds, images, live = _sources(base)
    variant = registry.variant_id(spec, params)
    fields = registry.field_map(spec)
    source = registry.load_graph(spec, params) if any(a['kind'] not in _LORA for a in requests) else {}
    for field in studio_edits.component_fields(spec, source, variant):
        fields.setdefault(field['key'], field)

    def build(values):
        return run_api.prepare_submission(wf, values, dry_run=True)['graph']

    axes = [_resolve_lora(a, params, spec, variant, base, live, build, legacy) if a['kind'] in _LORA
            else _resolve_field(a, fields, variant, source, live) for a in requests]
    if len(axes) == 2:
        x, y = axes
        if 'slots' in x and 'slots' in y:
            overlap = set(x['slots'].values()) & set(y['slots'].values())
            if x['manager'] and x['key'] == y['key']:
                overlap = set(x['slots']) & set(y['slots'])
            require(not overlap or (x['key'] == y['key'] and 'file' in (x['kind'], y['kind']) and
                                     (x['kind'] in _WEIGHTS or y['kind'] in _WEIGHTS)), '两轴不能覆盖同一 LoRA 参数')
        else:
            require((x['node'], x['input']) != (y['node'], y['input']), '两轴不能覆盖同一节点输入')
    count = math.prod(len(axis['values']) for axis in axes)
    require(count, '全部档位与基准相同，请调整对照')
    require(count <= 12, '每轮最多 12 个任务，请减少候选')
    require(len(baseline) * count <= _MAX_BYTES, '工作流较大，请减少测试数量')
    graphs, cells, hashes = [], [], set()
    # 先沿 X 轴，再换到下一行 Y。每格都从同一基准开始，独立核对预期改动与钩子后的最终图。
    for point in product(*(axis['values'] for axis in reversed(axes))):
        values = deepcopy(params)
        expected = deepcopy(base)
        for axis, value in zip(axes, reversed(point)):
            _change(axis, value, values, expected, spec, variant)
        actual = build(deepcopy(values))
        for axis in axes:
            if axis['kind'] == 'file' and not axis['manager']:
                nid = axis['node']
                name = actual.get(nid, {}).get('inputs', {}).get('lora_name')
                require(isinstance(name, str) and name.replace('\\', '/') ==
                        expected[nid]['inputs']['lora_name'].replace('\\', '/'), 'LoRA 相对路径未精确匹配')
                expected[nid]['inputs']['lora_name'] = name
        raw = _encode(actual)
        require(raw == _encode(expected), f'第 {len(cells)+1} 项最终图还有其他变化，已停止对照')
        require(sum(map(len, graphs)) + len(raw) <= _MAX_BYTES, '工作流较大，请减少测试数量')
        fingerprint = hashlib.sha256(raw).hexdigest()
        require(fingerprint not in hashes, '候选生成了相同的工作流，请去除重复档位')
        hashes.add(fingerprint)
        graphs.append(raw)
        cell = dict(changes={a['key']: values[a['key']] for a in axes}, hash=fingerprint)
        if '__studio_words' in params and any(a['key'] == spec['prompt_slot'] for a in axes):
            cell['mergedPrompt'] = studio_edits.merge_words(spec, values)[spec['prompt_slot']]
        cells.append(cell)
    public_axes = [{k: v for k, v in axis.items() if k not in ('manager', 'slots', 'field', 'clip')} for axis in axes]
    summary = dict(workflow=wf, seeds=seeds, images=images, axes=public_axes, cells=cells)
    if '__studio_words' in params and 'mergedPrompt' not in cells[0]:
        summary['mergedPrompt'] = studio_edits.merge_words(spec, params)[spec['prompt_slot']]
    if legacy:
        axis = axes[0]
        labels = [f'L{i+1}' for i in axis['values']] if axis['kind'] == 'off' else axis['values']
        summary.update(node=axis['node'], original=axis['original'], name=axis['name'], clip=axis['originalClip'], weights=labels)
    return summary, graphs


def _prune():
    now = time.monotonic()
    for ticket, record in list(_records.items()):
        if record['state'] != 'checking' and record['state'] != 'sending' and record['expires'] <= now:
            del _records[ticket]


def _preview(payload):
    target = run_api.submission_target()
    summary, _ = _plan(payload)
    require(target == run_api.submission_target(), '实例已切换，请重新预览')
    ticket = secrets.token_urlsafe(24)
    with _lock:
        _prune()
        if len(_records) >= _MAX_RECORDS:
            oldest = next((k for k, r in _records.items() if r['state'] == 'preview'), None)
            require(oldest, '当前对照记录已满，请稍后再试')
            del _records[oldest]
        rows = [dict(index=i, status='pending') for i in range(len(summary['cells']))]
        for row, weight in zip(rows, summary.get('weights', [])):
            row['weight'] = weight
        _records[ticket] = dict(state='preview', expires=time.monotonic()+_TTL, target=target,
                                request=_digest(payload), hashes=[cell['hash'] for cell in summary['cells']], rows=rows)
    return dict(summary, ticket=ticket, instance=target[0], submitted=False)


def _receipt(record):
    return dict(state=record['state'], rows=deepcopy(record['rows']), message=record.get('message', ''))


def _submit(record, payload):
    target = record['target']
    require(target == run_api.submission_target(), '实例已切换，请重新预览')
    summary, graphs = _plan(payload)
    require([cell['hash'] for cell in summary['cells']] == record['hashes'],
            '工作流或参数已变化，请重新预览')
    # 预检与发送共用同一批不可变 JSON。这里不重复执行 before_run，不暂存本地文件。
    with ComfyClient(base_url=target[1]) as client:
        first_graph = json.loads(graphs[0])
        classes = sorted({n['class_type'] for n in first_graph.values()})
        info = client.object_info_for(classes, refresh=True)
        for axis in summary['axes']:
            if axis['kind'] not in ('model', 'file', 'sampler_name', 'scheduler'):
                continue
            cls = first_graph[axis['node']]['class_type']
            if cls in registry.MANAGER_STACKS:
                continue  # The Manager exposes a widget, verified against /models/loras below.
            port = 'lora_name' if axis['kind'] == 'file' else axis['input']
            require(list_options(info, cls, port), f"#{axis['node']}.{port} 没有可核对的候选，整批未提交")
        inventory = None
        for row, raw in zip(record['rows'], graphs):
            graph = json.loads(raw)
            inventory = lora.check_managers(graph, client, inventory)
            report = workflow.validate_graph(graph, info)
            if not report['valid']:
                first = report['errors'][0]
                label = f"权重 {row['weight']}" if 'weight' in row else f"第 {row['index']+1} 项"
                raise CliError('workflow_validation_failed',
                               f"{label} 预检失败 · #{first['node']} {first['message']}，整批未提交")
        received = set()
        for row, raw in zip(record['rows'], graphs):
            with _lock:
                record['state'] = 'sending'
                row['status'] = 'sending'
            try:
                prepared = dict(graph=json.loads(raw), spec={'id': payload['workflow']}, params={})
                result = run_api.submit_prepared(prepared, validate=False, expected_target=target,
                                                 client=client, require_receipt=True)
                require(result['prompt_id'] not in received, '本批任务回执重复')
                received.add(result['prompt_id'])
            except (CliError, OSError) as exc:
                # 发送后断线不能证明未入队，留给任务中心核对，不重发。
                with _lock:
                    if isinstance(exc, CliError) and exc.code == 'stale_preview':
                        row['status'] = 'pending'
                        record.update(state='stopped', message='实例已切换，剩余项未提交')
                    else:
                        row['status'] = 'unknown'
                        record.update(state='stopped', message='回执不明，已停止。请到任务中心核对，勿重复提交')
                return
            with _lock:
                row.update(status='queued', prompt_id=result['prompt_id'])
        with _lock:
            record['state'] = 'queued'


def execute(body):
    action = body.get('action')
    if action == 'preview' and set(body) == {'action', 'plan'}:
        return _preview(body['plan'])
    ticket = body.get('ticket')
    require(isinstance(ticket, str), '请先预览')
    with _lock:
        _prune()
        record = _records.get(ticket)
        require(record, '预览或回执已过期，请核对任务中心')
        if action == 'status' and set(body) == {'action', 'ticket'}:
            return _receipt(record)
        require(action == 'submit' and set(body) == {'action', 'plan', 'ticket', 'confirm'}
                and body['confirm'] is True, '请确认本批对照')
        require(record['state'] == 'preview', '本次预览已使用，请核对回执')
        require(record['request'] == _digest(body['plan']), '参数已变化，请重新预览')
        record['state'] = 'checking'
    try:
        _submit(record, body['plan'])
    except Exception:
        with _lock:
            for row in record['rows']:
                if row['status'] == 'sending':
                    row['status'] = 'unknown'
            record.update(state='stopped', message='已停止，请核对各项回执')
        raise
    finally:
        with _lock:
            record['expires'] = time.monotonic()+_TTL
    with _lock:
        return _receipt(record)
