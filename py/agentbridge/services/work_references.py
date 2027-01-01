"""Bind manual library choices to the final execution, before the ledger commits."""
import json
import re

from .. import node_catalog, plugins, registry
from ..output import CliError
from . import work_index
from .studio_edits import require
from .workflow_fields import _branches, _ordered_nodes


_PROJECT_KEYS = ('wardrobe', 'character', 'creativePage')


def _project(content, target, frozen):
    for key in _PROJECT_KEYS:
        ref = content.get(key)
        if not isinstance(ref, dict) or ref.get('target', target) != target:
            continue
        if frozen:
            return key, content.get('project', [])
        try:
            rows = plugins.call_capability('creative.work_sources', ref, plugin='creative_studio')['result']
            return key, rows
        except CliError as exc:
            if exc.code not in ('not_found', 'bad_param', 'capability_not_found', 'target_changed'):
                raise
            # Old drafts remain runnable after removal of the project or the plugin.
            return None, []
    return None, []


def capture(links, content, target, *, frozen):
    """Read the revision once per batch, outside the ledger write lock. Replays need no plugin."""
    key, project = _project(content, target, frozen)
    if project:
        links['project'] = project
        links[key] = content[key]
    applied = content.get('applied')
    if isinstance(applied, list):
        rows = []
        for row in applied:
            if not isinstance(row, dict):
                continue
            keys = ('target', 'recipe', 'resource', 'fields', 'groups', 'input', 'name', 'words')
            if row.get('target') != target:
                # Remove stale legacy projections without attributing a choice from another instance.
                keys = ('recipe', 'resource')
            rows.append({key: row[key] for key in keys if key in row})
        if rows:
            links['applied'] = rows
            if key == 'creativePage':
                links[key] = content[key]


def _stack(value):
    try:
        return registry.dump_lora_specs(registry.parse_lora_specs(value))
    except (CliError, TypeError, ValueError, OverflowError):
        return []


def _stage(graph, node, fields):
    seen = set()
    while node in graph and node not in seen:
        seen.add(node)
        if node in fields:
            return fields[node]
        model = graph[node]['inputs'].get('model')
        if not isinstance(model, list) or len(model) != 2:
            break
        node = str(model[0])
    return ''


def _stages(graph, spec, values, ordered):
    """Keep node identities to select just the upstream stages of each saved output."""
    fields = {}
    for field in spec['fields']:
        if field['type'] == 'loras' or field['input'] in ('ckpt_name', 'unet_name'):
            prefix = field['key'].partition('_')[0]
            stage = prefix if prefix in ('moss', 'k2', 'krea', 'main') else field.get('label') or field['key']
            fields[str(field['node'])] = stage
    rows = {}
    for node, entry in ordered:
        inputs = entry['inputs']
        cls = entry.get('class_type')
        if not {'ckpt_name', 'unet_name', 'loras', 'lora_name'} & inputs.keys():
            continue
        stage = _stage(graph, node, fields)
        for key in ('ckpt_name', 'unet_name'):
            name = inputs.get(key)
            if isinstance(name, str) and name:
                rows.setdefault(node, {}).setdefault('models', []).append(dict(stage=stage, name=name))
        if 'loras' in inputs:
            rows.setdefault(node, {})['loras'] = [dict(row, stage=stage) for row in _stack(inputs['loras'])]
        elif cls in ('LoraLoader', 'LoraLoaderModelOnly') and isinstance(inputs.get('lora_name'), str):
            rows[node] = dict(loras=[dict(stage=stage, name=inputs['lora_name'], active=True,
                                          strength=inputs.get('strength_model'), clipStrength=inputs.get('strength_clip'))])
    for field in spec['fields']:
        node = str(field['node'])
        if field['type'] == 'loras' and node in graph and node not in rows and not field.get('virtual'):
            stack = _stack(values.get(field['key']))
            if stack and spec.get('lora_backend') != 'chain':
                rows[node] = dict(loras=[dict(row, stage=field.get('label') or field['key']) for row in stack])
    if not rows:
        return {}
    stages = {}
    for root, entry in graph.items():
        if not node_catalog.is_output_node(entry['class_type']):
            continue
        pending, seen = [root], set()
        while pending:
            key = pending.pop()
            if key in seen:
                continue
            seen.add(key)
            for link in _branches(graph[key]):
                if isinstance(link, list) and len(link) == 2 and type(link[1]) is int and str(link[0]) in graph:
                    pending.append(str(link[0]))
        stages[root] = [key for key in rows if key in seen]
    return dict(nodes=rows, stages=stages)


def execution(spec, result):
    """Use final mapped inputs, including before_run changes, not the requested parameters."""
    values, images = {}, []
    ordered = _ordered_nodes(result['graph'])
    active = {node for node, _ in ordered}
    for field in spec['fields']:
        if field.get('hidden') or (not field.get('virtual') and str(field['node']) not in active):
            continue
        key = field['key']
        inputs = result['graph'].get(str(field['node']), {}).get('inputs', {})
        value = inputs.get(field['input'])
        if field.get('type') == 'loras':
            if field.get('virtual') or field['input'] != 'loras' or spec.get('lora_backend') == 'chain':
                value = result['params'].get(key)
        elif field.get('virtual'):
            continue
        elif field.get('type') == 'image':
            images.append(value)
        values[key] = value
    prompt = spec.get('prompt_slot')
    caption = values.get(prompt)
    if isinstance(caption, str) and caption.lstrip().startswith('{'):
        try:
            layout = json.loads(caption)
        except (ValueError, RecursionError):
            layout = {}
        if isinstance(layout.get('summary'), dict) and isinstance(layout['summary'].get('caption'), str):
            values[prompt] = layout['summary']['caption']
    return dict(values=values, images=images, stages=_stages(result['graph'], spec, values, ordered),
                prompt=prompt, negative=spec.get('negative_slot') or 'negative')


def _contains(text, fragment):
    if not isinstance(fragment, str) or not fragment.strip() or not isinstance(text, str):
        return False
    fragment = fragment.strip()
    return fragment == text.strip() or bool(re.search(r'(?:^|[,，\n])\s*' + re.escape(fragment)
                                                      + r'\s*(?=$|[,，\n])', text))


def _stack_matches(actual, expected):
    if not isinstance(expected, list) or not expected:
        return False
    rows = _stack(actual)
    return any(row['active'] and row in rows for row in _stack(expected))


def _effective(row, execution):
    values = execution['values']
    if row.get('input'):
        return row['input'] in execution['images']
    fields = row.get('fields', {})
    groups = row.get('groups', {})
    if not isinstance(fields, dict) or not isinstance(groups, dict):
        return False
    for key, expected in fields.items():
        if key not in values or expected in (None, ''):
            continue
        if key == execution['prompt'] and _contains(values[key], expected):
            return True
        if values[key] == expected or (type(values[key]) in (float, int) and str(values[key]) == expected):
            return True
    return any(_stack_matches(values.get(key), stack) for key, stack in groups.items())


def _applied(draft, execution):
    # Only the editor's own references are managed here. Older explicit lists remain valid.
    applied = draft.get('applied', [])
    managed = [ref for row in applied if (ref := work_index.reference(row.get('resource')))]
    materials = [v for v in draft.get('materials', []) if v not in managed]
    references = [v for v in draft.get('references', []) if v not in managed]
    recipes = [ref for row in applied if (ref := work_index.reference(row.get('recipe'), 'recipe'))]
    if work_index.reference(draft.get('selected'), 'recipe') in recipes:
        draft.pop('selected', None)
    current = []
    for row in applied:
        if not _effective(row, execution):
            continue
        resource = work_index.reference(row.get('resource'))
        recipe = work_index.reference(row.get('recipe'), 'recipe')
        if not resource and not recipe:
            continue
        if recipe:
            draft['selected'] = recipe
        dest = references if row.get('input') else materials
        if resource and resource not in dest:
            dest.append(resource)
        current.append(row)
    draft.update(applied=current, materials=materials, references=references)


def _verified(draft, execution):
    effective = draft.copy()
    if 'applied' in draft:
        _applied(effective, execution)
    if 'project' in draft:
        values = execution['values']
        positive, negative = values.get(execution['prompt']), values.get(execution['negative'])
        rows = [row for row in draft['project'] if _contains(positive, row['positive'])
                and (not row.get('negative') or _contains(negative, row['negative']))]
        effective['project'] = rows
        if not rows:
            for key in _PROJECT_KEYS:
                if key != 'creativePage' or not effective.get('applied'):
                    effective.pop(key, None)
    elif not effective.get('applied'):
        effective.pop('creativePage', None)
    return effective


def record(db, job_id, draft, execution):
    effective = _verified(draft, execution)
    body = dict(execution['stages'])
    if 'project' in draft or 'applied' in draft:
        keys = (*_PROJECT_KEYS, 'project', 'applied', 'materials', 'references', 'selected')
        body.update({key: effective[key] for key in keys if key in effective})
    names, words = [], []
    for row in [*effective.get('project', []), *effective.get('applied', [])]:
        if not work_index.reference(row.get('recipe') or row.get('source'), 'recipe'):
            continue
        name = row.get('name')
        if isinstance(name, str) and name and name not in names:
            names.append(name)
        word = row.get('words', row.get('positive'))
        if isinstance(word, str) and word and word not in words and any(
                _contains(execution['values'].get(key), word) for key in (execution['prompt'], 'style_words')):
            words.append(word)
    if names or words:
        body['style'] = dict(name='、'.join(names), words=', '.join(words))
    if body:
        db.execute('INSERT INTO work_sources VALUES(?,?)', (job_id, json.dumps(body, ensure_ascii=False)))
    index(db, job_id, effective)
    return effective


def index(db, job_id, effective):
    for row in effective.get('project', []):
        source = row['source']
        if 'actorId' in source:
            actor = source['actorId']
            db.execute('INSERT OR IGNORE INTO work_links VALUES(?,?,?,?,?)',
                       (job_id, 'character', 'creative', actor, str(source['rev'])))
            look = source.get('look')
            if look:
                db.execute('INSERT OR IGNORE INTO work_links VALUES(?,?,?,?,?)',
                           (job_id, 'wardrobe', actor, look['setId'], str(source['rev'])))
        else:
            work_index.link(db, job_id, 'recipe', source)
    for row in effective.get('applied', []):
        work_index.link(db, job_id, 'recipe', row.get('recipe'))


def style(db, job_id, node):
    row = db.execute('SELECT body FROM work_sources WHERE job_id=?', (job_id,)).fetchone()
    body = json.loads(row[0]) if row else {}
    nodes = body.get('nodes', {})
    keys = body.get('stages', {}).get(str(node), nodes)
    result = dict(name='', words='', models=[], loras=[])
    result.update(body.get('style', {}))
    for key in keys:
        for kind in ('models', 'loras'):
            result[kind].extend(nodes[key].get(kind, []))
    return result


def read(db, job_id, draft):
    row = db.execute('SELECT body FROM work_sources WHERE job_id=?', (job_id,)).fetchone()
    if not row:
        raise CliError('ledger_error', '作品来源快照缺失')
    for key in (*_PROJECT_KEYS, 'selected'):
        draft.pop(key, None)
    body = json.loads(row[0])
    for key in (*_PROJECT_KEYS, 'project', 'applied', 'materials', 'references', 'selected'):
        if key in body:
            draft[key] = body[key]
    return draft


def libraries(db, job_id):
    kinds = {row[0] for row in db.execute('SELECT kind FROM work_links WHERE job_id=?', (job_id,))}
    names = {'character': 'character', 'wardrobe': 'wardrobe', 'recipe': 'style', 'resource': 'material'}
    return [name for key, name in names.items() if key in kinds]


def _used_materials(body, links):
    # Count a model only once per completed job, even across multiple sampling stages.
    materials = set()
    for node in body.get('nodes', {}).values():
        for row in node.get('loras', []):
            name = row.get('name')
            if row.get('active') is True and isinstance(name, str) and name.strip():
                materials.add(('lora', '', name.strip().replace('\\', '/')))
    # A shared set and a personal set may have the same ID. Only the frozen look records the distinction.
    outfits = {}
    for row in body.get('project', []):
        source = row.get('source', {})
        look = source.get('look') or {}
        if look.get('setId'):
            actor = source.get('actorId')
            owner = '' if look.get('scope') == 'shared' else actor
            outfits.setdefault((actor, look['setId']), set()).add(owner)
    for kind, scope, name in links:
        if kind == 'wardrobe':
            for owner in outfits.get((scope, name), [scope]):
                materials.add((kind, owner, name))
        else:
            materials.add((kind, scope, name))
    return materials


def recent_usage(db, target, url, result):
    """Read a bounded slice of the existing source ledger, without opening any asset files."""
    schema = {name for name, in db.execute('SELECT name FROM sqlite_master')}
    if not {'batch_created', 'jobs', 'work_links'} <= schema:
        result['partial'] = True
        return
    # Older ledgers can still provide links even when the execution summaries are absent.
    source = 'NULL'
    if 'work_sources' in schema:
        source = '''(SELECT CASE WHEN length(CAST(body AS BLOB)) <= 65536 THEN body ELSE '' END
                     FROM work_sources WHERE job_id=r.job_id)'''
    else:
        result['partial'] = True
    rows = db.execute(f'''
        WITH recent AS (
            SELECT operation_id, target, url, created FROM batches INDEXED BY batch_created
            ORDER BY created DESC, rowid DESC LIMIT 16
        ), receipts AS MATERIALIZED (
            SELECT j.job_id, j.workflow, b.created, j.position, b.operation_id
            FROM recent b CROSS JOIN jobs j USING(operation_id)
            WHERE b.target=? AND b.url=? AND j.status='completed'
            ORDER BY b.created DESC, b.operation_id DESC, j.position LIMIT 64
        )
        SELECT r.job_id, r.workflow, r.created, {source},
            (SELECT json_group_array(json_array(kind,scope,identity)) FROM (
                SELECT kind,substr(scope,1,513) AS scope,substr(identity,1,513) AS identity
                FROM work_links WHERE job_id=r.job_id
                    AND kind IN ('resource','character','wardrobe') LIMIT 129))
        FROM receipts r ORDER BY r.created DESC, r.operation_id DESC, r.position''', (target, url))
    groups = {kind: {} for kind in ('lora', 'character', 'wardrobe', 'resource')}
    for job_id, workflow, created, raw, references in rows:
        result['jobs'] += 1
        links = json.loads(references)
        if raw == '' or (raw is None and links) or len(links) > 128:
            result['partial'] = True
        try:
            materials = _used_materials(json.loads(raw or '{}'), links[:128])
        except (ValueError, TypeError, AttributeError, RecursionError):
            result['partial'] = True
            materials = _used_materials({}, links[:128])
        for kind, scope, name in sorted(materials):
            by_key = groups[kind]
            key = (scope, name)
            if key not in by_key:
                if len(by_key) == 12 or len(name) > 512 or len(scope) > 512 or plugins.safe_public(key) != key:
                    result['partial'] = True
                    continue
                by_key[key] = dict(kind=kind, scope=scope, name=name, uses=0, last_used=created, jobs=[])
            item = by_key[key]
            item['uses'] += 1
            if len(item['jobs']) < 3:
                item['jobs'].append(dict(job_id=job_id, workflow=workflow, created=created))
    for by_key in groups.values():
        result['items'].extend(by_key.values())


def sources(db, job_id):
    refs = []
    for kind, scope, key, version in db.execute('''SELECT kind,scope,identity,version FROM work_links
            WHERE job_id=? AND kind IN ('resource','recipe')''', (job_id,)):
        refs.append({'scope': scope, kind + '_id': key, 'version': version})
    row = db.execute('SELECT body FROM work_sources WHERE job_id=?', (job_id,)).fetchone()
    if row:
        for item in json.loads(row[0]).get('project', []):
            if item['source'] not in refs:
                refs.append(item['source'])
    return refs


def filter_sql(body, args):
    kinds = {'resource', 'recipe', 'character', 'wardrobe'} & body.keys()
    require(len(kinds) == 1 and body.keys() <= kinds | {'action', 'limit', 'cursor'}, '请选择一项作品来源')
    kind = kinds.pop()
    ref = body[kind]
    require(isinstance(ref, dict))
    if kind in ('resource', 'recipe'):
        require(work_index.reference(ref, kind) == ref, '请提供完整的来源标识和版本')
        scope, key, version = ref['scope'], ref[kind + '_id'], ref['version']
    else:
        actor = ref.get('actorId')
        require(isinstance(actor, str) and actor and ref.keys() <= {'actorId', 'rev', 'look'})
        version = ref.get('rev')
        require(version is None or type(version) is int and version > 0)
        scope, key = 'creative', actor
        if kind == 'wardrobe':
            look = ref.get('look')
            require(isinstance(look, dict) and isinstance(look.get('setId'), str) and look['setId'])
            scope, key = actor, look['setId']
            require(look.get('scope') in (None, 'shared'))
            args['shared'] = look.get('scope') == 'shared'
            for name in ('styleId', 'viewId'):
                require(name not in look or isinstance(look[name], str) and look[name])
                args[name] = look.get(name)
    args.update(kind=kind, scope=scope, identity=key)
    query = 'SELECT job_id FROM work_links WHERE scope=:scope AND identity=:identity AND kind=:kind'
    if version is not None:
        query += ' AND version=:version'
        args['version'] = str(version)
    if kind == 'wardrobe':
        query += """ AND EXISTS (SELECT 1 FROM work_sources s, json_each(s.body,'$.project') p
            WHERE s.job_id=work_links.job_id AND p.value->>'$.source.actorId'=:scope
            AND p.value->>'$.source.look.setId'=:identity
            AND coalesce(p.value->>'$.source.look.scope'='shared',0)=:shared
            AND (:styleId IS NULL OR p.value->>'$.source.look.styleId'=:styleId)
            AND (:viewId IS NULL OR p.value->>'$.source.look.viewId'=:viewId))"""
    return 'j.job_id IN (' + query + ')'
