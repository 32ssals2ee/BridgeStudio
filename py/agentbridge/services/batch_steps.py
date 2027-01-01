"""Whitelisted flow steps. Only registered workflows can enter the batch ledger."""
from __future__ import annotations

import hashlib

from .. import plugins, registry
from ..output import CliError
from . import batch, batch_flow, batch_ledger, batch_schedule, batch_snapshot, run_api
from .studio_edits import require


def _generation(step, prompt):
    workflow = batch_ledger._identifier(step.get('workflow'))
    params = step.get('params')
    require(isinstance(params, dict), '请从出图页读取工作流参数')
    spec = registry.get(workflow)
    if prompt:
        require(spec.get('prompt_slot'), '工作流没有正向提示词映射')
    graph = registry.load_graph(spec, params)
    template = batch_snapshot.template_digest(spec, params, graph)
    if step.get('template', template) != template:
        raise CliError('stale_preview', '原工作流已变化，请重新加入步骤')
    return dict(kind='generate', workflow=workflow, params=params, template=template)


def normalize(steps):
    result = []
    prompt = generated = False
    for step in steps:
        require(isinstance(step, dict), '请检查流程步骤')
        kind = step.get('kind')
        if kind == 'prompt':
            step = dict(kind=kind, pool=batch_ledger._identifier(step.get('pool')))
            prompt = True
        elif kind == 'tags':
            minimum = step.get('minimum')
            require(prompt and type(minimum) is int and 1 <= minimum <= 1000, '词频条件需要先抽词，数量为 1 至 1000')
            step = dict(kind=kind, minimum=minimum)
        elif kind == 'generate':
            step = _generation(step, prompt)
            generated = True
        elif kind == 'idle':
            step = dict(kind=kind)
        elif kind == 'favorite':
            require(generated, '请先加入生成步骤')
            step = dict(kind=kind)
        else:
            raise CliError('bad_param', '不支持该自动化步骤')
        result.append(step)
    require(generated, '至少加入一次工作流生成')
    return result


def _current(db, run, stopping):
    if stopping() or not db.execute("""SELECT 1 FROM flow_runs WHERE run_id=? AND version=? AND state='ready'""",
                                    (run['run_id'], run['version'])).fetchone():
        raise CliError('version_conflict', '流程已停止')
    batch_ledger._target(run['target'], run['url'])


def _generate(db, run, step, data, token, stopping):
    workflow = step['workflow']
    params = step['params'].copy()
    if 'caption' in data:
        slot = registry.get(workflow).get('prompt_slot')
        require(slot, '工作流没有正向提示词映射')
        params[slot] = data['caption']
    prepared = run_api.prepare_submission(workflow, params, dry_run=True, include_defaults=True,
                                          expected_template=step['template'])
    # Reusable runs reference instance inputs only. Never reinterpret a relative input as a local upload.
    for field in prepared['spec']['fields']:
        value = prepared['params'].get(field['key'])
        if field.get('type') == 'image' and value:
            require(registry.valid_input_ref(value), '请先上传工作流所用的图片')
    request = dict(operation_id='flow-' + token, target=run['target'], priority='normal',
                   draft_id=run['flow_id'], revision=0, items=[dict(workflow=workflow, params=params)])

    def accepted(connection, operation, url):
        if url != run['url']:
            raise CliError('target_changed', '执行实例已变更')
        _current(connection, run, stopping)
        batch_flow.update(connection, run, 'waiting', operation=operation)

    _current(db, run, stopping)
    batch.accept_prepared(request, prepared, on_accept=accepted)
    if db.execute('SELECT 1 FROM flow_runs WHERE run_id=? AND version=?',
                  (run['run_id'], run['version'])).fetchone():
        raise CliError('operation_conflict', '批次编号已被占用，请核对原任务')


def outputs(child, data):
    item = child['items'][0]
    data['images'] = [dict(job_id=item['job_id'], index=index,
                           file='/'.join(filter(None, [image['subfolder'], image['filename']])))
                      for index, image in enumerate(item['outputs'])
                      if image['kind'] == 'image' and image['type'] == 'output']
    return f"{len(data['images'])} 张正式图片"


def perform(db, run, step, data, stopping):
    kind = step['kind']
    token = hashlib.sha256(batch_snapshot.encode([run['run_id'], run['position'], run['attempt']])).hexdigest()
    if kind == 'idle':
        with run_api.BatchClient(base_url=run['url']) as client:
            return '队列空闲' if batch_schedule.idle(client) else False
    if kind == 'prompt':
        payload = dict(pool=step['pool'], seed=int(token[:12], 16))
        result = plugins.call_capability('prompt.random', payload, plugin='prompt')['result']
        caption = result.get('caption')
        require(isinstance(caption, str) and caption.strip(), '提示词插件没有返回有效正文')
        data['caption'] = caption
        return step['pool']
    if kind == 'tags':
        result = plugins.call_capability('wordstats.count', {'text': data['caption']}, plugin='wordstats')['result']
        count = result.get('unique')
        require(type(count) is int, '词频插件返回格式无效')
        if count < step['minimum']:
            batch_flow.update(db, run, 'skipped', reason=f"去重词数 {count}，未达到 {step['minimum']}")
            return None
        return f'{count} 个不同词条'
    if kind == 'generate':
        return _generate(db, run, step, data, token, stopping)
    if kind == 'favorite':
        if not data.get('images'):
            raise CliError('image_missing', '上一步没有正式图片')
        for image in data['images']:
            _current(db, run, stopping)
            result = plugins.call_capability('gallery.favorite', dict(file=image['file'], enabled=True),
                                             plugin='gallery')['result']
            require(result.get('favorite') is True, '图库未确认收藏')
        return f"已收藏 {len(data['images'])} 张"
    raise CliError('bad_param', '未知步骤')
