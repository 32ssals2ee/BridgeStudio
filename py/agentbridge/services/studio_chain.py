"""One-use previews of two independent studio jobs, linked by a confirmed output."""
import json
from pathlib import Path
import secrets
import tempfile
import threading
import time

from .. import config, registry, tasks
from ..comfy import ComfyClient
from ..output import CliError
from . import queue, run_api, workflow
from .studio_edits import require
from .studio_sweep import _digest, _encode
from .workflow_fields import _ordered_nodes

_lock = threading.Lock()
_records = {}
_PENDING = 'bridge-chain-pending.png'


def _stage(stage, *, slot=None, follow=None, include_prepared=False):
    require(isinstance(stage, dict) and stage.keys() == {'workflow', 'params'}
            and isinstance(stage['workflow'], str) and isinstance(stage['params'], dict))
    params = stage['params'].copy()
    if slot:
        params[slot] = _PENDING
    if follow is not None:
        positive = registry.get(stage['workflow']).get('prompt_slot')
        require(positive and follow, '联动需要两个工作流都映射正向提示词')
        params.pop('__studio_words', None)
        params[positive] = follow
    prepared = run_api.prepare_submission(stage['workflow'], params, dry_run=True, include_defaults=include_prepared)
    spec = prepared['spec']
    raw = _encode(prepared['graph'])
    require(len(raw) <= 16 << 20, '工作流超过 16 MiB')
    graph = json.loads(raw)
    variant = registry.variant_id(spec, params)
    fields = registry.field_map(spec)
    prompt = fields.get(spec.get('prompt_slot'))
    text = ''
    if prompt:
        node, port = registry.field_target(prompt, variant)
        text = graph.get(node, {}).get('inputs', {}).get(port)
        require(isinstance(text, str) and text.strip(), '请填写正向提示词')
    require(follow is None or text == follow, '最终正向提示词未同步，请检查映射与插件')
    live = dict(_ordered_nodes(graph))
    settings = []
    for key, entry in live.items():
        inputs = entry['inputs']
        if entry['class_type'] in ('LoadImage', 'LoadImageMask'):
            require(registry.valid_input_ref(inputs.get('image')), f'#{key} 请先上传图片或填写 input 引用')
            if inputs['image'] != _PENDING:
                settings.append(f"#{key} 图片 · {inputs['image']}")
        for seed in ('seed', 'noise_seed'):
            if type(inputs.get(seed)) in (str, int):
                settings.append(f'#{key} {seed} · {inputs[seed]}')
    image = None
    if slot:
        field = fields.get(slot)
        require(field and field['type'] == 'image' and not field.get('hidden')
                and registry.field_active(field, variant), '请选择当前模式的图片槽')
        image, port = registry.field_target(field, variant)
        target = live.get(image, {})
        require(target.get('class_type') in ('LoadImage', 'LoadImageMask') and port == 'image'
                and target['inputs'][port] == _PENDING, '图片槽未连到输出，或已被其他参数覆盖')
    if include_prepared:
        return dict(prepared, graph=graph), image
    return graph, text, image, settings


def _build(plan):
    require(isinstance(plan, dict) and plan.keys() == {'first', 'second', 'slot', 'follow'}
            and type(plan['follow']) is bool and isinstance(plan['slot'], str) and plan['slot'])
    first, prompt, _, first_settings = _stage(plan['first'])
    second, final, node, second_settings = _stage(plan['second'], slot=plan['slot'],
                                                   follow=prompt if plan['follow'] else None)
    return first, second, dict(node=node, first=prompt, second=final,
                               firstSettings=first_settings, secondSettings=second_settings)


def _check(graph, info, pending=None):
    for error in workflow.validate_graph(graph, info)['errors']:
        if error['node'] == pending and error.get('input') == 'image' and error['code'] == 'bad_option':
            continue  # Recheck this exact port after uploading the output.
        raise CliError('workflow_validation_failed', f"#{error['node']} {error['class_type']} · {error['code']}")


def _output(client, pid, handle):
    deadline = time.monotonic() + float(config.get('timeout_sec'))
    while time.monotonic() < deadline:
        handle.check_cancel()
        history, _ = queue._history(client, pid)
        if history:
            status = history.get('status') or {}
            stopped = any(entry and entry[0] in ('execution_error', 'execution_interrupted')
                          for entry in status.get('messages', []))
            require(not stopped and status.get('status_str') == 'success' and status.get('completed', True) is True,
                    '一采未成功，已停止')
            for item in client.extract_outputs(history, discover_files=False, include_preview=False):
                if item['kind'] == 'image' and item.get('type') == 'output':
                    return item
            raise CliError('image_missing', '一采没有正式图片输出')
        handle.wait(2)
    raise CliError('comfy_timeout', '等待一采超时')


def _transfer(client, image, handle=None, *, before_upload=None):
    suffix = Path(image['filename']).suffix.lower()
    require(suffix in ('.png', '.jpg', '.jpeg', '.webp'), '仅支持 PNG、JPEG 和 WebP')
    raw, _ = client.view_bytes(image['filename'], image['subfolder'], max_bytes=64 << 20)
    if handle is not None:
        handle.check_cancel()
    with tempfile.TemporaryDirectory(prefix='studio-chain-') as directory:
        copy = Path(directory) / ('chain-' + secrets.token_hex(12) + suffix)
        copy.write_bytes(raw)
        if before_upload:
            before_upload()
        uploaded = client.upload_image(copy, overwrite=False, require_receipt=True)
    require(uploaded['type'] == 'input' and registry.valid_input_ref(uploaded['ref']), '上传引用无效')
    return uploaded['ref']


def _run(handle, record, first, second, node):
    target = record['target']
    phase = '预检两份工作流'

    def send(graph, key):
        require(target == run_api.submission_target(), '实例已切换')
        handle.check_cancel()
        pid = client.submit(graph, require_receipt=True)
        queue._require_id(pid)
        require(pid != record.get('first'), '重复任务号')
        with _lock:
            record[key] = pid
        return pid

    try:
        with ComfyClient(base_url=target[1]) as client:
            handle.update(detail=phase)
            classes = sorted({n['class_type'] for g in (first, second) for n in g.values()})
            info = client.object_info_for(classes, refresh=True)
            _check(first, info)
            _check(second, info, node)
            del info
            phase = '发送一采，回执待核对'
            pid = send(first, 'first')
            del first
            phase = '等待一采正式输出'
            handle.update(detail=phase, progress=25)
            image = _output(client, pid, handle)
            phase = '传图及二采预检'
            handle.update(detail=phase, progress=70)
            handle.check_cancel()
            require(target == run_api.submission_target(), '实例已切换')
            second[node]['inputs']['image'] = _transfer(client, image, handle)
            handle.check_cancel()
            _check(second, client.object_info_for(sorted({n['class_type'] for n in second.values()}), refresh=True))
            phase = '发送二采，回执待核对'
            send(second, 'second')
            handle.update(detail='二采已入队', progress=100)
    except tasks.CancelledError:
        raise
    except Exception as exc:
        # Host tasks log failures. Keep arbitrary node values and raw HTTP errors private.
        reason = exc.code if isinstance(exc, CliError) else type(exc).__name__
        if reason == 'workflow_validation_failed':
            reason = exc.message
        message = f'{phase}时停止（{reason}），请在任务中心核对，勿重复提交'
        with _lock:
            record['message'] = message
        raise RuntimeError(message) from None


def _receipt(record):
    task = tasks.get(record['task']) if record.get('task') else None
    state = task['status'] if task else ('expired' if record.get('task') else 'preview')
    message = record.get('message') or (task and (task['error'] or task['detail'])) or ''
    if state == 'cancelled':
        message = '已停止后续步骤，请在任务中心核对已发送的任务'
    return dict(state=state, first=record.get('first'), second=record.get('second'), message=message)


def execute(ctx, body):
    action = body.get('action')
    if action in ('preview', 'submit'):
        target = run_api.submission_target()
        plan = body.get('plan')
        first, second, summary = _build(plan)
        require(target == run_api.submission_target(), '实例已切换，请重新预览')
        digest = _digest([plan, first, second, summary])
    with _lock:
        now = time.monotonic()
        for key, old in list(_records.items()):
            if old['expires'] < now and _receipt(old)['state'] not in ('running', 'queued'):
                del _records[key]
        if action == 'preview':
            require(len(_records) < 128, '串联预览已满，请稍后再试')
            ticket = secrets.token_urlsafe(24)
            _records[ticket] = dict(target=target, expires=now + 900, digest=digest)
            return dict(summary, ticket=ticket, instance=target[0], submitted=False)
        ticket = body.get('ticket')
        require(isinstance(ticket, str) and ticket in _records, '预览或回执已过期，请到任务中心核对')
        record = _records[ticket]
        if action == 'cancel':
            if record.get('task'):
                try:
                    tasks.cancel(record['task'])
                except KeyError:
                    pass  # Task history was cleared.
            else:
                del _records[ticket]
                return dict(state='cancelled')
        elif action == 'submit':
            require(body.get('confirm') is True and record['target'] == target and record['digest'] == digest,
                    '请核对工作流、实例和参数后重新预览')
            if 'task' not in record:
                job = ctx.run_task('工作流串联', lambda h: _run(h, record, first, second, summary['node']))
                record['task'] = job['id']
                record['expires'] = now + float(config.get('timeout_sec')) + 900
        else:
            require(action == 'status', '未知串联操作')
        return _receipt(record)
