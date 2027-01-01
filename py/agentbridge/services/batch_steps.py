"""Whitelisted flow steps. Only registered workflows can enter the batch ledger."""
from __future__ import annotations

import hashlib
import json
import re

from .. import plugins, registry, sqlite_util
from ..output import CliError
from . import batch, batch_flow, batch_ledger, batch_schedule, batch_snapshot, run_api
from .studio_edits import require


def _generation(step, prompt):
    require(not set(step) - {'kind', 'workflow', 'params', 'file_slot', 'template'}, '生成步骤只接受注册工作流和参数')
    workflow = batch_ledger._identifier(step.get('workflow'))
    params = step.get('params')
    require(isinstance(params, dict), '请从出图页读取工作流参数')
    spec = registry.get(workflow)
    if prompt:
        require(spec.get('prompt_slot'), '工作流没有正向提示词映射')
    graph = registry.load_graph(spec, params)
    slot = step.get('file_slot')
    if slot is not None:
        from .workflow_fields import active_nodes
        slot = batch_ledger._identifier(slot)
        field = registry.field_map(spec).get(slot)
        variant = registry.variant_id(spec, params)
        require(field and field.get('type') == 'image' and not field.get('hidden')
                and registry.field_active(field, variant), '请检查当前模式的图片槽')
        node, port = registry.field_target(field, variant)
        require(node in active_nodes(graph) and port == 'image' and
                graph[node]['class_type'] in ('LoadImage', 'LoadImageMask'), '图片槽未连接到正式输出')
        params = {k: v for k, v in params.items() if k != slot}
    template = batch_snapshot.template_digest(spec, params, graph)
    if step.get('template', template) != template:
        raise CliError('stale_preview', '原工作流已变化，请重新加入步骤')
    return dict(kind='generate', workflow=workflow, params=params, template=template, file_slot=slot)


def normalize(steps):
    result = []
    prompt = generated = False
    for step in steps:
        require(isinstance(step, dict), '请检查流程步骤')
        kind = step.get('kind')
        if kind == 'prompt':
            step = dict(kind=kind, pool=batch_ledger._identifier(step.get('pool')))
            prompt = True
        elif kind in ('tags', 'images'):
            minimum = step.get('minimum')
            require(prompt if kind == 'tags' else generated, '词频条件需要先抽词，图片条件需要先生成')
            require(type(minimum) is int and 1 <= minimum <= 1000, '条件数量为 1 至 1000')
            step = dict(kind=kind, minimum=minimum)
        elif kind == 'generate':
            step = _generation(step, prompt)
            generated = True
        elif kind == 'idle':
            step = dict(kind=kind)
        elif kind in ('favorite', 'upscale', 'organize'):
            require(generated, '请先加入生成步骤')
            step = dict(kind=kind)
        else:
            raise CliError('bad_param', '不支持该自动化步骤')
        result.append(step)
    require(generated, '至少加入一次工作流生成')
    return result


def check_current(db, run, stopping):
    query = "SELECT 1 FROM flow_runs WHERE run_id=? AND version=? AND state='ready'"
    if stopping() or not db.execute(query, (run['run_id'], run['version'])).fetchone():
        raise CliError('version_conflict', '流程已停止')
    batch_ledger._target(run['target'], run['url'])


def _prepare(run, step, data):
    from . import lora
    workflow = step['workflow']
    params = step['params'].copy()
    image_slot = step.get('file_slot')
    if image_slot:
        from . import automation_files
        params[image_slot] = automation_files.freeze(run['target'], data['root'], data['event'])
    if 'caption' in data:
        slot = registry.get(workflow).get('prompt_slot')
        require(slot, '工作流没有正向提示词映射')
        params[slot] = data['caption']
    with lora.literal_names():
        prepared = run_api.prepare_submission(workflow, params, dry_run=True, include_defaults=True,
                                              expected_template=step['template'])
    if image_slot:
        spec = prepared['spec']
        field = registry.field_map(spec)[image_slot]
        node, port = registry.field_target(field, registry.variant_id(spec, params))
        require(prepared['params'].get(image_slot) == params[image_slot]
                and prepared['graph'].get(node, {}).get('inputs', {}).get(port) == params[image_slot],
                '监听图片槽被其他参数覆盖')
    # Reusable runs reference instance inputs only. Never reinterpret a relative input as a local upload.
    for field in prepared['spec']['fields']:
        value = prepared['params'].get(field['key'])
        if field.get('type') == 'image' and value:
            require(registry.valid_input_ref(value), '请先上传工作流所用的图片')
    return prepared


def _generate(db, run, step, data, token, stopping):
    from . import automation_resources
    bound = dict(instance_id=run['target'], url=run['url'])
    pending = db.execute('SELECT * FROM flow_proposals WHERE run_id=?', (run['run_id'],)).fetchone()
    if pending:
        # A human confirmed this exact frozen graph. Do not rerun hooks or redraw inputs.
        proposal = json.loads(pending['proposal'])
        choices = json.loads(pending['replacements'])
        prepared = automation_resources.confirm(json.loads(pending['prepared']), **bound,
                                                proposal_id=proposal['proposal_id'], replacements=choices,
                                                confirm=True)
        data['replacements'] = [dict(slot=item['slot_key'], original=item['name'],
                                     selected=choices[item['slot_key']]) for item in proposal['missing']]
    else:
        prepared = _prepare(run, step, data)
        proposal = automation_resources.prepare(prepared, **bound)
        if proposal:
            raw = batch_snapshot.encode(prepared).decode()
            with sqlite_util.immediate_tx(db):
                check_current(db, run, stopping)
                db.execute('INSERT INTO flow_proposals(run_id,proposal,prepared) VALUES(?,?,?)',
                           (run['run_id'], batch_snapshot.encode(proposal).decode(), raw))
                batch_flow.update(db, run, 'confirm')
            return
    _generation(step, 'caption' in data)
    if pending and step.get('file_slot'):
        from . import automation_files
        name = automation_files.freeze(run['target'], data['root'], data['event'])
        require(prepared['params'][step['file_slot']] == name, '监听图片已变化')
    item = dict(workflow=step['workflow'], params=prepared['params'])
    request = dict(operation_id='flow-' + token, target=run['target'], priority='normal',
                   draft_id=run['flow_id'], revision=0, items=[item])

    def accepted(connection, operation, url):
        if url != run['url']:
            raise CliError('target_changed', '执行实例已变更')
        check_current(connection, run, stopping)
        if pending:
            connection.execute('DELETE FROM flow_proposals WHERE run_id=?', (run['run_id'],))
        batch_flow.update(connection, run, 'waiting', operation=operation, data=data)

    check_current(db, run, stopping)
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
    if kind in ('tags', 'images'):
        if kind == 'tags':
            # Keep the original delimiter and normalization rules for saved flows.
            tags = (' '.join(part.casefold().split()) for part in re.split(r'[,，\r\n]+', data['caption']))
            count = len({tag for tag in tags if tag})
            label = '去重词数'
        else:
            count = len(data['images'])
            label = '正式图片数'
        if count < step['minimum']:
            batch_flow.update(db, run, 'skipped', reason=f"{label} {count}，未达到 {step['minimum']}")
            return None
        return f'{label} {count}'
    if kind == 'generate':
        return _generate(db, run, step, data, token, stopping)
    if kind in ('favorite', 'upscale', 'organize'):
        from . import batch_post
        # The same filenames survive partial publication, even on an explicit step retry.
        step_id = hashlib.sha256(batch_snapshot.encode([run['run_id'], run['position']])).hexdigest()
        return batch_post.process(db, run, kind, data, step_id, lambda: check_current(db, run, stopping))
    raise CliError('bad_param', '未知步骤')
