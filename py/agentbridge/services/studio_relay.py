"""Create one durable successor from a frozen job, never from a browser-supplied graph."""
import json
import re

from .. import plugins, registry, sqlite_util
from ..comfy import ComfyClient
from ..output import CliError
from . import batch, batch_ledger, batch_snapshot, studio_chain, studio_works, work_assets
from .studio_edits import require


_COMMON = {'action', 'job_id', 'operation_id', 'target', 'confirm'}
_BRANCH = {'output_index', 'workflow', 'params', 'slot', 'draft_id', 'revision'}
_SOURCES = {'draw', 'resource', 'recipe', 'materials', 'references', 'selected'}


def _replay(work, origin):
    graph = work['graph']
    params = work['params']
    if origin['action'] == 'reseed':
        seed = origin['seed']
        require(isinstance(seed, str) and re.fullmatch('[0-9]{1,20}', seed) and int(seed) < 1 << 64,
                '请填写 64 位无符号十进制种子')
        fields = work['seed_fields']
        if 'seed_field' in origin:
            fields = [f for f in fields if f['key'] == origin['seed_field']]
        require(len(fields) == 1, '请选择要修改的种子，或恢复草稿逐项修改')
        field = fields[0]
        value = registry.coerce(dict(field, type='seed'), seed)
        inputs = graph[field['node']]['inputs']
        require(str(inputs[field['input']]) != str(value), '请填写与原作不同的种子')
        inputs[field['input']] = value
        params[field['key']] = value
    result = dict(frozen_spec=work['spec'], frozen_draft=work['draft'], graph=graph, params=params, submitted=False)
    if work['mode'] == 'template':
        result['frozen_template_id'] = work['template_id']
    return result


def _branch(db, work, request, digest):
    operation = request['operation_id']
    item = request['items'][0]
    origin = item['origin']
    image = work_assets.output_image(work, origin['output_index'])
    pending = db.execute('SELECT prepared, ref FROM relay_uploads WHERE operation_id=?', (operation,)).fetchone()
    if pending:
        if not pending['ref']:
            raise CliError('upload_unknown', '上传回执未确认，请核对原实例的输入，已停止重复上传')
        staged = json.loads(pending['prepared'])
        ref = pending['ref']
    else:
        stage = dict(workflow=item['workflow'], params=item['params'])
        prepared, node = studio_chain._stage(stage, slot=origin['slot'], include_prepared=True)
        prepared['frozen_spec'] = batch_snapshot.freeze_spec(prepared)
        del prepared['spec']
        links = batch_snapshot.capture_draft(request, prepared)
        prepared['frozen_draft'] = links.get(item['workflow'], {})
        staged = dict(prepared=prepared, node=node, request=request)
        raw = batch_snapshot.encode(staged).decode()

        def mark_upload():
            # Leave an uncertain receipt on process death. Never hold a write lock across network I/O.
            batch_ledger._target(work['target'], work['url'])
            with sqlite_util.immediate_tx(db):
                db.execute('INSERT INTO relay_uploads(operation_id, request_hash, prepared) VALUES(?,?,?)',
                           (operation, digest, raw))

        graph = prepared['graph']
        classes = sorted({entry['class_type'] for entry in graph.values()})
        try:
            with ComfyClient(base_url=work['url']) as client:
                studio_chain._check(graph, client.object_info_for(classes, refresh=True), node)
                ref = studio_chain._transfer(client, image, before_upload=mark_upload)
        except CliError as exc:
            if db.execute('SELECT 1 FROM relay_uploads WHERE operation_id=?', (operation,)).fetchone():
                raise CliError('upload_unknown', '上传回执未确认，请先核对原实例的输入') from None
            raise CliError(exc.code, '接力预检或读取正式图片失败，请核对实例、模型和图片') from None
        with sqlite_util.immediate_tx(db):
            db.execute('UPDATE relay_uploads SET ref=? WHERE operation_id=?', (ref, operation))
        # Use the exact pre-upload graph, including hook changes.
        staged = json.loads(raw)
    result = staged['prepared']
    result['graph'][staged['node']]['inputs']['image'] = ref
    result['params'][origin['slot']] = ref
    return result


def _accept(request, work):
    origin = request['items'][0]['origin']

    def prepare(db, url, digest):
        if url != work['url']:
            raise CliError('target_changed', '请核对原计算实例地址')
        if origin['action'] == 'branch':
            return _branch(db, work, request, digest)
        return _replay(work, origin)

    return batch.accept_prepared(request, prepare)


def _resume(body):
    """Finish a confirmed upload if the host stopped before the batch transaction committed."""
    require(body.keys() == {'action', 'operation_id', 'target', 'confirm'} and body['confirm'] is True)
    operation = batch_ledger._identifier(body['operation_id'])
    with batch_ledger._ledger() as db:
        pending = db.execute('SELECT prepared, ref FROM relay_uploads WHERE operation_id=?', (operation,)).fetchone()
        if not pending and db.execute('''SELECT 1 FROM work_records JOIN jobs USING(job_id)
                                         JOIN batches USING(operation_id)
                                         WHERE operation_id=? AND action='branch' AND target=?''',
                                      (operation, batch_ledger._identifier(body['target']))).fetchone():
            return batch_ledger._summary(db, operation)
    if not pending:
        raise CliError('batch_not_found', '没有可续接的上传记录，请重新核对接管')
    if not pending['ref']:
        raise CliError('upload_unknown', '原上传回执未确认，请核对原实例输入，已停止重复上传')
    request = json.loads(pending['prepared'])['request']
    require(request['target'] == body['target'] and request['operation_id'] == operation, '接力目标不匹配')
    return _accept(request, studio_works.read_work(request['items'][0]['origin']['job_id']))


def execute(body):
    if not plugins.is_local_admin_context():
        raise CliError('forbidden', '仅限本机管理员接力')
    action = body.get('action')
    if action == 'resume':
        return _resume(body)
    require(action in ('retry', 'reseed', 'branch') and body.get('confirm') is True, '请确认当前阶段和目标实例')
    work = studio_works.read_work(body.get('job_id'))
    require(body.get('target') == work['target'], '请使用原计算实例')
    origin = dict(job_id=work['job_id'], action=action)
    request = dict(operation_id=body.get('operation_id'), target=work['target'])
    if action == 'branch':
        require(_COMMON | _BRANCH <= body.keys() <= _COMMON | _BRANCH | _SOURCES | {'bind_sources'}
                and isinstance(body['slot'], str) and body['slot'], '请核对后续工作流、草稿和图片槽')
        origin.update(output_index=body['output_index'], slot=body['slot'])
        item = {k: body[k] for k in _SOURCES if k in body}
        item.update(workflow=body['workflow'], params=body['params'], origin=origin)
        request.update(draft_id=body['draft_id'], revision=body['revision'])
        if body.get('bind_sources') is True:
            request['bind_sources'] = True
    else:
        if action == 'retry':
            require(body.keys() == _COMMON)
            require(work['status'] == 'failed', '仅可重试已确认失败的阶段')
        else:
            require(_COMMON | {'seed'} <= body.keys() <= _COMMON | {'seed', 'seed_field'})
            require(work['status'] == 'completed', '请选择已完成的作品换种')
            origin['seed'] = body['seed']
            if 'seed_field' in body:
                origin['seed_field'] = body['seed_field']
        item = {k: work['item'][k] for k in _SOURCES if k in work['item']}
        item.update(workflow=work['workflow'], params=work['item']['params'], origin=origin)
        request.update(draft_id=work['draft_id'] or work['job_id'], revision=work['revision'] or 0)
    request['items'] = [item]
    return _accept(request, work)
