"""A single expiring local grant shared by the desk and the restricted JSONL process."""
import base64
import io
import json
import secrets
import time
from contextlib import contextmanager

from .. import config, plugins, registry
from ..comfy import ComfyClient
from ..filelock import FileLock, atomic_write_json
from ..output import CliError
from . import queue, run_api
from .studio_edits import LOADERS, require
from .studio_sweep import _digest, _encode, _sources
from .workflow_fields import SAMPLERS, TEXT_ENCODERS, prompt_sources


@contextmanager
def _locked():
    path = config.global_state_dir('studio') / 'session.json'
    with FileLock(path.with_suffix('.lock'), required=True):
        state = json.loads(path.read_text('utf-8')) if path.exists() else {}
        if state and state['expires'] <= time.time():
            path.unlink()
            state = {}
        yield state, path


def _version(wf, params):
    registry.load_all(refresh=True)
    spec = registry.get(wf)
    return _digest([spec, registry.load_graph(spec, params)])


def _check(s):
    require(list(run_api.submission_target()) == s['target'], '实例已切换，请重新授权')
    require(_version(s['workflow'], s['params']) == s['version'], '工作流已变化，请重新授权')
    require(any(p['plugin'] == 'run' for p in plugins.capability_providers('run.submit')), '请先启用出图插件')


def _plan(body):
    wf, params = body.get('workflow'), body.get('params')
    require(isinstance(wf, str) and isinstance(params, dict), '请先选择工作流')
    target = list(run_api.submission_target())
    run_api._reroll_target(target[1])
    version = _version(wf, params)
    if 'positive' in body or 'negative' in body:
        spec = registry.get(wf)
        params = params.copy()
        positive = spec.get('prompt_slot')
        negative = spec.get('negative_slot') or 'negative'
        fields = registry.field_map(spec)
        variant = registry.variant_id(spec, params)
        for side, key in [('positive', positive), ('negative', negative)]:
            if side not in body:
                continue
            value = body[side]
            require(isinstance(value, str), '请核对测试中心的提示词')
            if side == 'positive':
                require(value.strip() or params.get('__studio_words'), '请先填写画面描述')
            field = fields.get(key)
            if (not field or positive == negative or field.get('hidden') or field.get('virtual')
                    or not registry.field_active(field, variant)
                    or field.get('type', 'text') not in ('text', 'textarea', 'string')):
                require(side == 'negative' and not value, '请检查工作流的正向和负向提示词映射')
                continue
            params[key] = value
    raw = _encode(run_api.prepare_submission(wf, params, dry_run=True)['graph'])
    require(len(raw) <= 4 * 1024 * 1024, '工作流过大')
    graph = json.loads(raw)
    seeds, images, live = _sources(graph)
    prompts = prompt_sources(live, [])
    shared = prompts['positive'].keys() & prompts['negative'].keys()
    fields, models = [], []
    for nid, node in live.items():
        kind, inputs = node['class_type'], node['inputs']
        for name in (*LOADERS.get(kind, ()), 'lora_name'):
            if isinstance(inputs.get(name), str):
                models.append(f"#{nid} {inputs[name]}")
        limits = {}
        if kind in SAMPLERS or kind in ('BasicScheduler', 'CFGGuider'):
            limits = {'steps': (1, 100), 'cfg': (0, 30), 'denoise': (0, 1)}
        elif kind in ('LoraLoader', 'LoraLoaderModelOnly'):
            limits = {'strength_model': (-2, 2), 'strength_clip': (-2, 2)}
            model = inputs.get('lora_name')
            if registry.valid_input_ref(model):
                fields.append(dict(key=f'{nid}.lora_name', node=nid, name='lora_name', value=model,
                                   label=f'#{nid} LoRA 文件', choices=[model]))
        for name, value in inputs.items():
            field = dict(key=f'{nid}.{name}', node=nid, name=name, value=value)
            if name in limits and type(value) in (float, int):
                fields.append(dict(field, label=f'#{nid} {name}', min=limits[name][0], max=limits[name][1]))
            elif kind in TEXT_ENCODERS and isinstance(value, str) and len(value) <= 12000 and (nid, name) not in shared:
                for side, label in [('positive', '正向'), ('negative', '反向')]:
                    if (nid, name) in prompts[side]:
                        fields.append(dict(field, label=f'#{nid} {label} {name}'))
                        break
    plan = dict(workflow=wf, target=target, version=version, seeds=seeds, images=images, models=models,
                fields=fields, fingerprint=_digest([target, version, graph]))
    return plan, graph, params


def _summary(s):
    return {k: v for k, v in s.items() if k not in ('secret', 'graph', 'params')}


def _authorize(s, req, external):
    if external:
        valid = s and s['external'] and secrets.compare_digest(s['secret'], _digest(req.get('key')))
    else:
        valid = s and s['session'] == req.get('session') and (
            not s['external'] or req.get('op') in ('image', 'pause'))
    if not valid:
        raise CliError('forbidden', '会话已撤销、替换或过期，请刷新')
    if external and s['paused'] and req.get('op') == 'image':
        raise CliError('forbidden', '会话已暂停')


def _change(fields, change):
    require(isinstance(change, dict) and set(change) == {'key', 'value'}, '每轮只可更改一项')
    field = next((f for f in fields if f['key'] == change['key']), None)
    require(field, '参数超出本次授权范围')
    value = change['value']
    if 'choices' in field:
        require(value in field['choices'], '请选择本次授权的 LoRA 文件')
    elif 'min' in field:
        require(type(value) in (float, int) and field['min'] <= value <= field['max']
                and (field['name'] != 'steps' or type(value) is int), '请核对数值范围与步数')
    else:
        require(isinstance(value, str) and len(value) <= 12000 and '\0' not in value, '提示词限 12000 字符')
    require(value != field['value'], '新值与上一轮相同')
    field['value'] = value
    require(len(_encode(fields)) <= 48000, '调整后的参数过长')


def _submit(s, req, external):
    index = req.get('round')
    rows = s['rows']
    require(type(index) is int and index == len(rows) + 1 and index <= s['limit'], '请核对回执和剩余额度')
    require(not s['paused'] and (not rows or rows[-1]['status'] == 'done'), '请先恢复或核对上一轮结果')
    if rows:
        _change(s['fields'], req.get('change') if external else rows[-1]['next'])
    else:
        require('change' not in req, '首轮使用已确认的基准')
    graph = s['graph']
    for field in s['fields']:
        graph[field['node']]['inputs'][field['name']] = field['value']

    def reserve():
        # Persist before POST. An interrupted send can only be reconciled, never replayed.
        with _locked() as (current, path):
            _authorize(current, req, external)
            require(not current['paused'] and len(current['rows']) == index - 1, '本轮状态已变化')
            if external:
                config.reset_cache()
            _check(current)
            current['fields'] = s['fields']
            current['rows'].append(dict(status='unknown', values={f['key']: f['value'] for f in s['fields']}))
            atomic_write_json(path, current, sync=True)

    receipt = run_api.submit_reroll(graph, reserve, bound_url=s['target'][1])
    with _locked() as (current, path):
        _authorize(current, req, external)
        rows = current['rows']
        if receipt.get('prompt_id') and any(row.get('prompt_id') == receipt['prompt_id'] for row in rows[:-1]):
            receipt = dict(status='unknown', message='任务号与前一轮重复，请到任务中心核对')
        rows[index - 1].update(receipt)
        atomic_write_json(path, current, sync=True)
    return receipt


def _image(s, req, external):
    from PIL import Image
    index = req.get('round')
    require(type(index) is int and 1 <= index <= len(s['rows']), '请核对轮次')
    row = s['rows'][index - 1]
    require('prompt_id' in row, '回执不明，请到任务中心核对')
    with ComfyClient(base_url=s['target'][1]) as client:
        hist, _ = queue._history(client, row['prompt_id'])
        if not hist:
            return dict(status='pending')
        status = hist.get('status') or {}
        require(isinstance(status, dict), '任务状态异常')
        interrupted = any(isinstance(item, list) and item and item[0] in ('execution_error', 'execution_interrupted')
                          for item in status.get('messages') or [])
        require(not interrupted and client.history_status(hist)[0] == 'success' and status.get('completed', True) is True
                and status.get('status_str', 'success') == 'success', '出图失败或中断，请到任务中心核对')
        outputs = client.extract_outputs(hist, discover_files=False, include_preview=False)
        image = next((item for item in outputs if item['kind'] == 'image' and item['type'] == 'output'), None)
        require(image, '任务没有可用的正式输出图')
        raw, _ = client.view_bytes(image['filename'], image['subfolder'])
    buf = io.BytesIO()
    try:
        with Image.open(io.BytesIO(raw), formats=('PNG', 'JPEG', 'WEBP')) as im:
            require(im.width * im.height <= 40000000, '图片尺寸超限')
            im.thumbnail((320, 320))
            im.convert('RGB').save(buf, 'JPEG', quality=78)
    except (OSError, Image.DecompressionBombError) as exc:
        raise CliError('bad_image', '本轮输出无法生成缩略图，请核对格式、尺寸和文件完整性') from exc
    with _locked() as (current, path):
        _authorize(current, req, external)
        saved = current['rows'][index - 1]
        if saved['status'] == 'queued':
            saved.update(status='done' if current['external'] else 'rating')
            if current['external'] and index == current['limit']:
                current['finished'] = True
            atomic_write_json(path, current)
    return dict(status='ready', jpeg=base64.b64encode(buf.getvalue()).decode('ascii'))


def _rate(s, req):
    rows = s['rows']
    require(rows and type(req.get('round')) is int and req['round'] == len(rows)
            and not s['paused'] and rows[-1]['status'] == 'rating',
            '评分轮次已变化')
    score, note = req.get('score'), req.get('note')
    require(type(score) in (int, float) and 0 <= score <= 100 and isinstance(note, str) and len(note) <= 500,
            '请使用 0 至 100 的分数和简短评价')
    rows[-1].update(status='done', score=score, note=note)
    best = max(range(len(rows)), key=lambda i: rows[i]['score'])
    s['best'] = best + 1
    if score >= s['goal'] or len(rows) >= s['limit'] or len(rows) - s['best'] >= 3:
        s['finished'] = True
    else:
        _change([dict(f) for f in s['fields']], req.get('next'))
        rows[-1]['next'] = req['next']


def _act(req, external):
    op = req.get('op')
    with _locked() as (s, path):
        _authorize(s, req, external)
        if not external and op == 'pause':
            require(type(req.get('paused')) is bool)
            s['paused'] = req['paused']
            atomic_write_json(path, s)
            return _summary(s)
        if not external and op == 'rate':
            _rate(s, req)
            atomic_write_json(path, s)
            return _summary(s)
    if op == 'status':
        return dict(fields=s['fields'], limit=s['limit'], paused=s['paused'], finished=s.get('finished', False),
                    rows=[{k: row[k] for k in ('prompt_id', 'status') if k in row} for row in s['rows']])
    require(not s.get('finished') or op == 'image', '本次迭代已结束')
    require(list(run_api.submission_target()) == s['target'], '实例已切换，请重新授权')
    if op == 'image':
        return _image(s, req, external)
    require(op == 'submit', '不支持该操作')
    _check(s)
    return _submit(s, req, external)


def external(req):
    require(req.get('op') in ('status', 'submit', 'image') and
            req.keys() <= {'id', 'op', 'key', 'round', 'change'}, '仅支持本次授权的会话操作')
    return _act(req, True)


def manage(body):
    op = body.get('op')
    if op in ('current', 'revoke'):
        with _locked() as (s, path):
            if op == 'revoke':
                require(s and s['session'] == body.get('session'), '会话已变化，请刷新')
                path.unlink()
                return {}
            return _summary(s)
    if op not in ('preview', 'grant'):
        return _act(body, False)
    plan, graph, params = _plan(body)
    if op == 'preview':
        return plan
    require(body.get('confirm') is True and body.get('fingerprint') == plan['fingerprint'], '请重新预览草稿')
    limit, keys, goal = body.get('limit'), body.get('keys'), body.get('goal', 90)
    require(type(limit) is int and 1 <= limit <= 12 and type(goal) is int and 1 <= goal <= 100, '请核对轮数和目标分数')
    require(isinstance(keys, list) and 1 <= len(keys) <= 8 and all(isinstance(k, str) for k in keys), '请选择 1 至 8 项')
    fields = [f for f in plan['fields'] if f['key'] in keys]
    choices = body.get('choices', {})
    require(isinstance(choices, dict) and choices.keys() == {f['key'] for f in fields if 'choices' in f},
            '请逐项填写允许切换的 LoRA 文件')
    for field in fields:
        if 'choices' not in field:
            continue
        names = choices[field['key']]
        require(isinstance(names, list) and 1 <= len(names) <= 12 and all(
            registry.valid_input_ref(name) and name.lower().endswith(('.safetensors', '.ckpt', '.pt'))
            for name in names), '请填写 1 至 12 个 LoRA 文件的相对名称')
        field['choices'] = list(dict.fromkeys([field['value'], *names]))
        require(len(field['choices']) > 1, '请提供不同于当前文件的候选 LoRA')
    require(len(fields) == len(set(keys)) == len(keys) and len(_encode(fields)) <= 48000, '所选参数重复、失效或过长')
    external = body.get('external') is True
    key = secrets.token_hex(24) if external else ''
    s = dict(plan, session=secrets.token_hex(12), graph=graph, params=params, fields=fields,
             goal=goal, limit=limit, rows=[], paused=False, external=external, secret=_digest(key),
             expires=int(time.time()) + 3600)
    _check(s)
    with _locked() as (current, path):
        require(current.get('session') == body.get('previous'), '当前授权已变化，请刷新')
        atomic_write_json(path, s, sync=True)
    return dict(_summary(s), key=key)
