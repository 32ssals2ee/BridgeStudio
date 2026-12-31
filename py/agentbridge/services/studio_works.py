"""Local work history. Summary queries never fetch graphs or the original batch payload."""
import json

from .. import plugins, registry, sqlite_util
from ..output import CliError
from . import batch_ledger, batch_snapshot, work_assets, work_index
from .studio_edits import require
from .workflow_fields import _ordered_nodes


_SUMMARY = '''SELECT j.job_id, j.operation_id, j.position, j.workflow, j.status, j.prompt_id,
                     j.code, j.outputs, b.target, b.created, r.parent_id, r.action, r.output_index, r.output_scope
              FROM batches b JOIN jobs j USING(operation_id) LEFT JOIN work_records r USING(job_id)'''
_ORDER = ' ORDER BY b.created DESC, j.operation_id DESC, j.position ASC'


def _summary(row):
    result = dict(row)
    result.pop('output_scope')
    result['outputs'] = json.loads(row['outputs']) if row['outputs'] else []
    parent, action, index = (result.pop(k) for k in ('parent_id', 'action', 'output_index'))
    if parent:
        result['origin'] = dict(job_id=parent, action=action)
        if index is not None:
            result['origin']['output_index'] = index
    return result


def _list(db, body):
    require(body.keys() <= {'action', 'cursor', 'limit', 'operation_id', 'q', 'resource', 'recipe', 'output'})
    limit = body.get('limit', 30)
    require(type(limit) is int and 1 <= limit <= 100, '每页可查询 1 至 100 件作品')
    where, args = [], {}
    if 'operation_id' in body:
        where.append('j.operation_id=:operation')
        args['operation'] = batch_ledger._identifier(body['operation_id'])
    query = body.get('q', '')
    require(isinstance(query, str) and len(query) <= 200)
    if query.strip():
        where.append('''(instr(lower(j.workflow),lower(:q)) OR instr(j.operation_id,:q) OR instr(j.job_id,:q)
                         OR instr(j.prompt_id,:q) OR EXISTS (SELECT 1 FROM json_each(j.outputs)
                            WHERE instr(lower(json_extract(value,'$.filename')),lower(:q))))''')
        args['q'] = query.strip()
    for kind in ('resource', 'recipe'):
        if kind not in body:
            continue
        ref = work_index.reference(body[kind], kind)
        require(ref and ref == body[kind], '请提供完整的来源标识和版本')
        kinds = "'recipe'" if kind == 'recipe' else "'resource','extracted'"
        where.append(f'''j.job_id IN (SELECT job_id FROM work_links WHERE kind IN ({kinds})
                         AND scope=:{kind}_scope AND identity=:{kind}_id AND version=:{kind}_version)''')
        args.update({kind + '_scope': ref['scope'], kind + '_id': ref[kind + '_id'],
                     kind + '_version': ref['version']})
    if 'output' in body:
        output = body['output']
        require(isinstance(output, dict) and output.keys() == {'scope', 'relative'}
                and all(isinstance(v, str) and v for v in output.values()))
        where.append('''r.output_scope=:scope AND EXISTS (
            SELECT 1 FROM json_each(j.outputs) WHERE :relative =
            ltrim(json_extract(value,'$.subfolder') || '/' || json_extract(value,'$.filename'), '/'))''')
        args.update(output)
    if body.get('cursor') is not None:
        key = batch_ledger._identifier(body['cursor'])
        cursor = db.execute('''SELECT created, operation_id, position FROM jobs JOIN batches USING(operation_id)
                               WHERE job_id=?''', (key,)).fetchone()
        require(cursor, '分页位置已失效，请刷新')
        where.append('(b.created,j.operation_id,-j.position) < (:created,:operation_id,-:position)')
        args.update(dict(cursor))
    sql = _SUMMARY + (' WHERE ' + ' AND '.join(where) if where else '') + _ORDER + ' LIMIT :limit'
    rows = db.execute(sql, dict(args, limit=limit + 1)).fetchall()
    return dict(items=[_summary(row) for row in rows[:limit]],
                next_cursor=rows[limit-1]['job_id'] if len(rows) > limit else None)


def _legacy_spec(work):
    """Use a current mapping for old entries only when the saved input and graph agree."""
    try:
        spec = registry.get(work['workflow'])
        mapping = batch_snapshot.freeze_spec(dict(spec=spec, params=work['params']))
    except (CliError, OSError):
        return work['spec']
    fields = []
    for field in mapping['fields']:
        saved = work['params'].get(field['key'])
        inputs = work['graph'].get(field['node'], {}).get('inputs', {})
        actual = inputs.get(field['input'])
        if saved is not None and type(actual) in (int, str, float, bool) and str(actual) == str(saved):
            fields.append(field)
    return dict(mapping, fields=fields)


def _actual(work):
    graph, params, spec = work['graph'], work['params'], work['spec']
    groups = {}
    for field in spec['fields']:
        key = field['key']
        inputs = graph.get(str(field.get('node')), {}).get('inputs', {})
        value = inputs.get(field.get('input'))
        if field.get('type') == 'loras':
            stack = params.get(key)
            if field.get('input') == 'loras' and isinstance(value, (dict, list)):
                stack = value
            if stack is None:
                stack = (work['draft'].get('loraDrafts') or {}).get(key, {}).get('stack')
            if stack is not None:
                try:
                    params[key] = registry.dump_lora_specs(registry.parse_lora_specs(stack))
                except CliError:
                    work['warnings'].append(f'{key} 的 LoRA 记录无法回填，请手动核对')
                    continue
                if not field.get('hidden'):
                    groups[key] = dict(stack=params[key])
        elif not field.get('virtual') and type(value) in (int, str, float, bool):
            params[key] = str(value) if field.get('type') == 'seed' else value
    work['loraDrafts'] = groups
    work['seeds'] = [dict(node=node, key=key, value=str(entry['inputs'][key]))
                     for node, entry in _ordered_nodes(graph) for key in ('seed', 'noise_seed')
                     if type(entry['inputs'].get(key)) in (int, str)]
    ports = {(s['node'], s['key']) for s in work['seeds']}
    work['seed_fields'] = [dict(key=f['key'], label=f.get('label') or f['key'], node=f['node'], input=f['input'])
                           for f in spec['fields'] if f['type'] == 'seed' and not f.get('hidden')
                           and not f.get('virtual') and (f['node'], f['input']) in ports]
    work['model_inputs'] = list(dict.fromkeys(work_assets.models(work)))
    work['models'] = list(dict.fromkeys(name for _, name in work['model_inputs']))


def read_work(job_id):
    """Trusted input for relay and extraction. Only explicit projections may leave the service."""
    with batch_ledger._ledger() as db, sqlite_util.read_tx(db):
        row = db.execute(_SUMMARY + ' WHERE j.job_id=?', (batch_ledger._identifier(job_id),)).fetchone()
        if row is None:
            raise CliError('not_found', '找不到对应的作品记录')
        work = _summary(row)
        work['output_current'] = bool(row['output_scope'] and row['output_scope'] == work_index.output_scope())
        url, raw = db.execute('SELECT url, request FROM batches WHERE operation_id=?', (row['operation_id'],)).fetchone()
        request = json.loads(raw)
        item = request['items'][row['position']]
        work.update(batch_ledger.work_input(db, job_id))
        work['children'] = [_summary(child) for child in db.execute(_SUMMARY + ' WHERE r.parent_id=?' + _ORDER,
                                                                   (job_id,))]
        work['extracted'] = [dict(link) for link in db.execute('''SELECT scope, identity AS resource_id, version
            FROM work_links WHERE job_id=? AND kind='extracted' ''', (job_id,))]
    draft = work.get('draft') or {}
    if 'draw' in item or 'draw' in draft:
        item['draw'] = work_index.draw_for(item, draft, row['position'])
        draft.pop('draw', None)
    work.update(item=item, url=url, draft=draft, draft_id=request.get('draft_id'), revision=request.get('revision'),
                draw=item.get('draw', {}), selected=item.get('selected', draft.get('selected')), warnings=[])
    work['recipe'] = item.get('recipe') or work_index.reference(work['selected'], 'recipe')
    for key in ('materials', 'references'):
        values = item.get(key, draft.get(key))
        work[key] = [ref for v in values if (ref := work_index.reference(v))] if isinstance(values, list) else []
    resource = work_index.reference(item.get('resource'))
    if resource and resource not in work['materials']:
        work['materials'].append(resource)
    if work['mode'] == 'legacy':
        work['spec'] = _legacy_spec(work)
    _actual(work)
    return work


def _warnings(work):
    warnings = work['warnings']
    try:
        if registry.get_wf_file(work['workflow']) is None:
            warnings.append('原工作流不可用，请恢复后再回填')
        elif batch_snapshot.template_changed(work):
            warnings.append('当前工作流模板或映射已有变化，请核对回填字段。原执行记录已保留')
    except (CliError, OSError):
        warnings.append('原工作流或模板不可用，请恢复后再回填')
    if work['mode'] == 'legacy':
        warnings.append('旧记录缺少当时的字段映射，已保留原图及提交参数')
    try:
        batch_ledger._target(work['target'], work['url'])
    except CliError:
        work['output_current'] = False
        warnings.append('请切回原实例后再检查模型或使用产物')
    else:
        warnings.extend(work_assets.model_warnings(work))
    warnings.extend(work_assets.source_warnings(work))
    return warnings


def _restore(work):
    fields = work['spec']['fields']
    editable = {f['key'] for f in fields if not f.get('hidden') and f['type'] != 'loras'}
    params = {k: v for k, v in work['params'].items() if k in editable and type(v) in (str, int, float, bool)}
    patch = dict(params=params, materials=work['materials'], references=work['references'],
                 selected=work_index.reference(work['recipe'], 'recipe') or work['selected'])
    if work['loraDrafts']:
        patch['loraDrafts'] = work['loraDrafts']
    require(params or work['loraDrafts'], '原记录缺少可回填的工作流字段')
    require(plugins.safe_public(patch) == patch, '含本机文件引用，请手动选择素材')
    return dict(workflow=work['workflow'], patch=patch, warnings=work['warnings'])


def _public(value):
    if isinstance(value, list):
        return [_public(v) for v in value]
    if isinstance(value, dict):
        return {k: _public(v) for k, v in value.items()}
    return str(value) if type(value) is int and abs(value) >= 2**53 else value


def execute(body):
    if not plugins.is_local_admin_context():
        raise CliError('forbidden', '仅限本机管理员查看作品记录')
    action = body.get('action')
    if action == 'list':
        with batch_ledger._ledger() as db:
            if 'resource' in body or 'recipe' in body:
                work_index.index_legacy(db)
            with sqlite_util.read_tx(db):
                return plugins.safe_public(_list(db, body))
    require(action in ('detail', 'restore', 'extract'), '请选择作品操作')
    work = read_work(body.get('job_id'))
    if action == 'extract':
        result = work_assets.extract(work, body)
        with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
            work_index.link(db, work['job_id'], 'extracted', result)
        return result
    require(body.keys() == {'action', 'job_id'})
    _warnings(work)
    if action == 'restore':
        return _public(_restore(work))
    keys = ('job_id', 'operation_id', 'position', 'workflow', 'status', 'prompt_id', 'code', 'outputs', 'target',
            'created', 'origin', 'children', 'output_current', 'params', 'seeds', 'draw', 'recipe', 'materials', 'references',
            'selected', 'loraDrafts', 'models', 'extracted', 'seed_fields', 'warnings', 'mode', 'template_id', 'graph_hash')
    return _public(plugins.safe_public({k: work[k] for k in keys if k in work}))
