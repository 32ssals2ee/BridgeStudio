"""Local work history. Summary queries never fetch graphs or the original batch payload."""
from collections import Counter
from contextlib import closing
import json
import sqlite3

from .. import config, plugins, registry, sqlite_util
from ..output import CliError
from . import batch_ledger, batch_snapshot, run_api, work_assets, work_index, work_originals, work_references
from .studio_edits import _text, require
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
    related = body.get('action') == 'related'
    if not related:
        require(body.keys() <= {'action', 'cursor', 'limit', 'operation_id', 'q', 'resource', 'recipe', 'output'})
    limit = body.get('limit', 30)
    require(type(limit) is int and 1 <= limit <= 100, '每页可查询 1 至 100 件作品')
    where, args = [], {}
    if related:
        args['target'], args['url'] = run_api.submission_target()
        where.extend([work_references.filter_sql(body, args), 'b.target=:target AND b.url=:url',
                      "j.status='completed'", """EXISTS (SELECT 1 FROM json_each(j.outputs)
                      WHERE value->>'$.kind'='image' AND value->>'$.type'='output')"""])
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
        if related or kind not in body:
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
    items = []
    for row in rows[:limit]:
        item = plugins.safe_public(_summary(row))
        if related:
            item['originals'] = work_originals.originals(db, item, row['output_scope'])
        items.append(item)
    if related:
        batch_ledger._target(args['target'], args['url'])
    return dict(items=items, next_cursor=rows[limit-1]['job_id'] if len(rows) > limit else None)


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
            # A manager stores its final stack on the node. Native chains and virtual
            # groups instead have the effective parameters frozen before dispatch.
            manager = field['input'] == 'loras' and not field.get('virtual') and spec.get('lora_backend') != 'chain'
            stack = value if manager else params.get(key)
            if stack is None:
                if key in params or key in work['draft'].get('loraDrafts', {}):
                    work['warnings'].append(f'{key} 缺少可核对的 LoRA 执行栈，已跳过该组')
                continue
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
        work['sources'] = work_references.sources(db, job_id)
        work['originals'] = []
        if request.get('purpose') != 'preview' and (work['target'], url) == run_api.submission_target():
            work['originals'] = work_originals.originals(db, work, row['output_scope'])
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
    elif work['mode'] == 'graph' and work['loraDrafts']:
        warnings.append('动态执行图仅保留当时的图和参数，请核对当前工作流版本和 LoRA 分组')
    try:
        batch_ledger._target(work['target'], work['url'])
    except CliError:
        work['output_current'] = False
        warnings.append('请切回原实例后再检查模型或使用产物')
    else:
        warnings.extend(work_assets.model_warnings(work))
    warnings.extend(work_assets.source_warnings(work))
    return warnings


def _source_label(value):
    return _text(value, 512) and bool(value.strip())


def _editable_group(group, actual):
    """Match the workbench's loraParams projection, including disabled and duplicate rows in order."""
    metadata = {key: group[key] for key in ('active', 'stage', 'order', 'version') if key in group}
    enabled = group.get('active', True)
    order = group.get('order', 0)
    rows = group['stack']
    if (type(enabled) is not bool or type(order) is not int or not 0 <= order < 2**53
            or any(not _source_label(group[k]) for k in ('stage', 'version') if k in group)
            or len(rows) != len(actual)):
        return None
    stack = []
    for row, executed in zip(rows, actual):
        if (not isinstance(row, dict) or type(row.get('active')) is not bool
                or (enabled and row['active']) != executed['active'] or row.get('name') != executed['name']
                or any(type(row.get(k)) not in (int, float) or row[k] != executed[k]
                       for k in ('strength', 'clipStrength'))):
            return None
        entry = dict(executed, active=row['active'])
        if 'version' in row:
            if not _source_label(row['version']):
                return None
            entry['version'] = row['version']
        stack.append(entry)
    return dict(metadata, stack=stack)


def _matches_target(group, key, port):
    if 'target' not in group:
        return True
    try:
        return json.loads(group['target']) == [key, *port]
    except (TypeError, ValueError, RecursionError):
        return False


def _group_targets(fields, variant=None):
    keys = Counter(f['key'] for f in fields)
    groups = [f for f in fields if f.get('type') == 'loras']
    ports = Counter(registry.field_target(f, variant) for f in groups)
    targets = {}
    for field in groups:
        key = field['key']
        port = registry.field_target(field, variant)
        label = field.get('label') if field.get('virtual') else None
        if keys[key] != 1 or ports[port] != 1 or field.get('hidden') or (field.get('virtual') and not label):
            targets[key] = None
        else:
            targets[key] = (port, label)
    return targets


def _current_groups(work, fields):
    """A virtual slot number alone cannot identify a loader after a workflow edit."""
    try:
        spec = registry.get(work['workflow'])
        variant = registry.variant_id(spec, work['params'])
        if variant != work['spec'].get('variant'):
            return {}
        current = [f for f in spec.get('fields', []) if registry.field_active(f, variant)]
        if any(f.get('virtual') and f['type'] == 'loras' for f in fields):
            from . import lora
            graph = registry.load_graph(spec, work['params'])
            if all(isinstance(node, dict) and isinstance(node.get('inputs'), dict) for node in graph.values()):
                current.extend(lora.studio_fields(graph, variant))
    except (CliError, OSError):
        work['warnings'].append('无法核对当前 LoRA 分组，请确认工作流版本')
        return {}
    return _group_targets(current, variant)


def _checked_groups(work):
    """Yield the restore projection and any reason it cannot serve as an editable copy."""
    if not work['loraDrafts']:
        return
    saved = work['draft'].get('loraDrafts', {})
    recipe = work_index.reference(work['draft'].get('selected'), 'recipe')
    fields = work['spec']['fields']
    original = _group_targets(fields)
    current = _current_groups(work, fields)
    for key, actual in work['loraDrafts'].items():
        if original[key] is None:
            yield key, None, 'LoRA 原始映射不明确'
            continue
        port, label = original[key]
        # Older prepared graphs can have named fields supplied only by their adapter.
        adapter_only = work['mode'] == 'graph' and key not in current and key not in saved and label is None
        if not adapter_only and current.get(key) != original[key]:
            yield key, None, 'LoRA 映射已变化或无法确认'
            continue
        group = saved.get(key)
        if group is None:
            reason = '缺少对应草稿修订'
        elif recipe and recipe != work['recipe']:
            reason = '配方来源或版本与草稿不同'
        elif not _matches_target(group, key, port):
            reason = '草稿与执行图的落点不同'
        else:
            editable = _editable_group(group, actual['stack'])
            if editable is not None:
                yield key, editable, ''
                continue
            reason = '草稿记录不完整或与执行栈不符'
        yield key, actual, reason


def _restore_groups(work):
    restored = {}
    for key, group, reason in _checked_groups(work):
        if group is None:
            work['warnings'].append(f'{key} 的 {reason}，已跳过该组')
            continue
        if reason:
            work['warnings'].append(f'{key} {reason}，仅回填 LoRA 执行栈')
        elif 'active' not in group:
            work['warnings'].append(f'{key} 缺少 LoRA 整组开关记录，请核对各行状态')
        restored[key] = group
    return restored


def _restore(work):
    fields = work['spec']['fields']
    editable = {f['key'] for f in fields if not f.get('hidden') and f['type'] != 'loras'}
    params = {k: v for k, v in work['params'].items() if k in editable and type(v) in (str, int, float, bool)}
    patch = dict(params=params, materials=work['materials'], references=work['references'],
                 selected=work_index.reference(work['recipe'], 'recipe') or work['selected'])
    groups = _restore_groups(work)
    for key in ('wardrobe', 'character', 'creativePage', 'applied'):
        if key in work['draft']:
            patch[key] = work['draft'][key]
    if groups:
        patch['loraDrafts'] = groups
    require(params or groups, '原记录缺少可回填的工作流字段')
    require(plugins.safe_public(patch) == patch, '含本机文件引用，请手动选择素材')
    return dict(workflow=work['workflow'], patch=patch, warnings=work['warnings'])


def _public(value):
    if isinstance(value, list):
        return [_public(v) for v in value]
    if isinstance(value, dict):
        return {k: _public(v) for k, v in value.items()}
    return str(value) if type(value) is int and abs(value) >= 2**53 else value


def _usage():
    target, url = run_api.submission_target()
    path = config.global_state_root() / 'batches' / 'ledger.sqlite3'
    result = dict(target=target, items=[], partial=False, jobs=0)
    try:
        # Do not run schema upgrades, legacy reindexing or original discovery for a usage summary.
        if path.is_file():
            with closing(sqlite_util.connect(path, readonly=True)) as db, sqlite_util.read_tx(db):
                work_references.recent_usage(db, target, url, result)
    except (sqlite3.Error, OSError) as exc:
        raise CliError('ledger_error', '无法读取近期素材使用记录') from exc
    batch_ledger._target(target, url)
    return plugins.safe_public(result)


def execute(body):
    if not plugins.is_local_admin_context():
        raise CliError('forbidden', '仅限本机管理员查看作品记录')
    action = body.get('action')
    if action == 'usage':
        require(body.keys() == {'action'}, '素材使用记录仅支持当前实例的近期任务')
        return _usage()
    if action == 'metadata':
        return _public(work_originals.metadata(body))
    if action in ('list', 'related'):
        with batch_ledger._ledger() as db:
            if 'resource' in body or 'recipe' in body:
                work_index.index_legacy(db)
            with sqlite_util.read_tx(db):
                return _list(db, body)
    require(action in ('detail', 'restore', 'extract'), '请选择作品操作')
    work = read_work(body.get('job_id'))
    if action == 'extract':
        result = work_assets.extract(work, body, _checked_groups(work))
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
    result = _public(plugins.safe_public({k: work[k] for k in (*keys, 'sources') if k in work}))
    result['originals'] = work['originals']
    return result
