"""本机创作台 LoRA 权重对照。预览和回执只缓存摘要、权重与任务号。"""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json
import math
import secrets
import threading
import time

from .. import registry
from ..comfy import ComfyClient
from ..output import CliError
from . import run_api, workflow
from .studio_edits import require
from .workflow_fields import SAMPLERS, _ordered_nodes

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


def _settings(payload):
    require(isinstance(payload, dict) and set(payload) - {'mode'} == {'workflow', 'params', 'key', 'index', 'weights'},
            '请从创作台重新选择测试条目')
    wf, params, key = payload['workflow'], payload['params'], payload['key']
    index, weights = payload['index'], payload['weights']
    require(isinstance(wf, str) and wf and isinstance(params, dict) and isinstance(key, str), '请选择工作流和 LoRA')
    mode = payload.get('mode', 'model')
    require(mode in ('model', 'scan', 'linked', 'off'), '请选择对照模式')
    if mode == 'off':
        require(weights == [], '逐项关闭无需填写权重')
    else:
        require(isinstance(weights, list) and 2 <= len(weights) <= 8
                and all(type(x) in (int, float) and abs(x) <= 2**53-1 and math.isfinite(x) for x in weights)
                and (mode != 'model' or len(set(weights)) == len(weights)), '请输入 2 至 8 个不同的有限权重')
    stack = params.get(key)
    require(isinstance(stack, list) and 1 <= len(stack) <= 128 and type(index) is int and 0 <= index < len(stack),
            '请选择有效的 LoRA 槽位')
    for entry in stack:
        require(isinstance(entry, dict) and set(entry) == {'name', 'strength', 'clipStrength', 'active'}
                and isinstance(entry['name'], str) and 0 < len(entry['name']) <= 512
                and type(entry['active']) is bool and all(type(entry[k]) in (int, float)
                    for k in ('strength', 'clipStrength')), '请核对 LoRA 名称、启用状态和双权重')
    require(stack[index]['active'], '请先启用目标 LoRA')
    return wf, params, key, index, sorted(set(weights)), mode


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


def _plan(payload):
    wf, params, key, index, weights, mode = _settings(payload)
    stack = params[key]
    indices = [i for i, x in enumerate(stack) if x['active']] if mode == 'off' else [index]
    require(len(indices) <= 12, '逐项关闭每轮最多 12 个启用槽位')

    def build(i, weight, linked=False):
        values = deepcopy(params)
        values[key][i]['strength'] = weight
        if linked:
            values[key][i]['clipStrength'] = weight
        prepared = run_api.prepare_submission(wf, values, dry_run=True)
        field = registry.field_map(prepared['spec']).get(key)
        require(field and field['type'] == 'loras', 'LoRA 映射已变化，请重新选择工作流')
        return _encode(prepared['graph'])

    baseline = build(index, stack[index]['strength'])
    base = json.loads(baseline)
    seeds, images, live = _sources(base)
    require(len(baseline) * (len(weights) or len(indices)) <= _MAX_BYTES, '工作流较大，请减少测试数量')
    graphs, labels, slots = [], [], {}
    for i in indices:
        nid = _slot(base, live, stack[i], lambda w: json.loads(build(i, w)), mode == 'model')
        require(nid not in slots.values(), '多个槽位对应同一个节点')
        slots[i] = nid
        linked = mode in ('linked', 'off') and 'clip' in base[nid]['inputs']
        require(mode != 'linked' or linked, '当前节点仅连接模型，请选模型权重扫描')
        for weight in weights or [0]:
            expected = deepcopy(base)
            slot = expected[nid]['inputs']
            slot['strength_model'] = float(weight)
            if linked:
                slot['strength_clip'] = float(weight)
            if mode != 'model' and expected == base:
                continue
            raw = build(i, weight, linked)
            require(raw == _encode(expected), f'权重 {weight} 的最终图还有其他变化，已停止对照')
            graphs.append(raw)
            labels.append(f'L{i+1}' if mode == 'off' else weight)
    require(graphs, '全部档位与基准相同，请调整对照')
    nid = slots[index]
    summary = dict(workflow=wf, node=nid, name=stack[index]['name'], original=stack[index]['strength'],
                   clip=base[nid]['inputs'].get('strength_clip'), seeds=seeds, images=images, weights=labels)
    return summary, graphs


def _prune():
    now = time.monotonic()
    for ticket, record in list(_records.items()):
        if record['state'] != 'checking' and record['state'] != 'sending' and record['expires'] <= now:
            del _records[ticket]


def _preview(payload):
    target = run_api.submission_target()
    summary, graphs = _plan(payload)
    require(target == run_api.submission_target(), '实例已切换，请重新预览')
    ticket = secrets.token_urlsafe(24)
    with _lock:
        _prune()
        if len(_records) >= _MAX_RECORDS:
            oldest = next((k for k, r in _records.items() if r['state'] == 'preview'), None)
            require(oldest, '当前对照记录已满，请稍后再试')
            del _records[oldest]
        _records[ticket] = dict(state='preview', expires=time.monotonic()+_TTL, target=target,
                                request=_digest(payload), hashes=[hashlib.sha256(g).hexdigest() for g in graphs],
                                rows=[dict(weight=w, status='pending') for w in summary['weights']])
    return dict(summary, ticket=ticket, instance=target[0], submitted=False)


def _receipt(record):
    return dict(state=record['state'], rows=deepcopy(record['rows']), message=record.get('message', ''))


def _submit(record, payload):
    target = record['target']
    require(target == run_api.submission_target(), '实例已切换，请重新预览')
    _, graphs = _plan(payload)
    require([hashlib.sha256(g).hexdigest() for g in graphs] == record['hashes'],
            '工作流或参数已变化，请重新预览')
    # 预检与发送共用同一批不可变 JSON。这里不重复执行 before_run，不暂存本地文件。
    with ComfyClient(base_url=target[1]) as client:
        classes = sorted({n['class_type'] for n in json.loads(graphs[0]).values()})
        info = client.object_info_for(classes, refresh=True)
        for row, raw in zip(record['rows'], graphs):
            report = workflow.validate_graph(json.loads(raw), info)
            if not report['valid']:
                first = report['errors'][0]
                raise CliError('workflow_validation_failed',
                               f"权重 {row['weight']} 预检失败 · #{first['node']} {first['message']}，整批未提交")
        for row, raw in zip(record['rows'], graphs):
            if target != run_api.submission_target():
                with _lock:
                    record.update(state='stopped', message='实例已切换，剩余项未提交')
                return
            with _lock:
                record['state'] = 'sending'
                row['status'] = 'sending'
            try:
                pid = client.submit(json.loads(raw))
                if not pid:
                    raise ValueError('missing prompt id')
            except Exception:
                # 发送后断线不能证明未入队，留给任务中心核对，不重发。
                with _lock:
                    row['status'] = 'unknown'
                    record.update(state='stopped', message='回执不明，已停止。请到任务中心核对，勿重复提交')
                return
            with _lock:
                row.update(status='queued', prompt_id=pid)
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
            record.update(state='stopped', message='已停止，请核对各项回执')
        raise
    finally:
        with _lock:
            record['expires'] = time.monotonic()+_TTL
    with _lock:
        return _receipt(record)
