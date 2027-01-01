"""Immutable work inputs stored in the batch ledger. Replay never reads a live workflow."""
from __future__ import annotations

import hashlib
import json

from .. import plugins, registry
from ..output import CliError, E_BAD_PARAM
from . import draft, run_api, work_index, work_references


def encode(value):
    try:
        return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False).encode('utf-8')
    except (ValueError, TypeError, OverflowError, RecursionError):
        raise CliError(E_BAD_PARAM, '请提供有效的 JSON 输入') from None


def _mapping(spec, variant):
    spec_keys = ('id', 'prompt_slot', 'negative_slot', 'variant_field', 'lora_backend')
    field_keys = ('key', 'type', 'label', 'hidden', 'virtual', 'image_role', 'sampler_index', 'box_widget')
    result = {key: spec[key] for key in spec_keys if key in spec}
    if variant is not None:
        result['variant'] = variant
    result['fields'] = []
    for field in spec.get('fields') or []:
        if not registry.field_active(field, variant):
            continue
        node, name = registry.field_target(field, variant)
        mapped = {key: field[key] for key in field_keys if key in field}
        mapped.setdefault('type', 'text')
        result['fields'].append(dict(mapped, node=node, input=name))
    return plugins.safe_public(result)


def freeze_spec(prepared):
    """Project only the effective field targets before persisting a trusted adapter result."""
    if 'frozen_spec' in prepared:
        spec = prepared['frozen_spec']
        return _mapping(spec, spec.get('variant'))
    spec = prepared['spec']
    return _mapping(spec, registry.variant_id(spec, prepared['params']))


def template_digest(spec, params, graph):
    """Bind a series to its registered template before per-page values and hooks are applied."""
    mapping = _mapping(spec, registry.variant_id(spec, params))
    return hashlib.sha256(encode([mapping, spec.get('defaults') or {}, graph])).hexdigest()


def template_changed(work):
    """Compare the effective graph and field mapping. Standalone graphs have no registered base."""
    if work['mode'] != 'template':
        return None
    spec = registry.get(work['spec']['id'])
    variant = registry.variant_id(spec, work['params'])
    if _mapping(spec, variant) != work['spec']:
        return True
    graph = registry.load_graph(spec, work['params'])
    return hashlib.sha256(encode(graph)).hexdigest() != work['template_id']


def _draft_links(content):
    links = {}
    for key in ('materials', 'references'):
        if isinstance(content.get(key), list):
            links[key] = [ref for item in content[key] if (ref := work_index.reference(item))]
    if 'selected' in content:
        links['selected'] = content['selected']
    groups = content.get('loraDrafts')
    if isinstance(groups, dict):
        # Keep the private editor state, including independent switches and future source metadata.
        # Only the restore projection may send supported fields back to the workbench.
        links['loraDrafts'] = {key: group for key, group in groups.items()
                               if isinstance(group, dict) and isinstance(group.get('stack'), list)}
    return links


def capture_draft(request, prepared):
    if isinstance(prepared, dict) and 'frozen_draft' in prepared:
        content = prepared['frozen_draft']
        workflow = request['items'][0]['workflow']
    else:
        if not request.get('revision'):
            return {}
        saved = draft.get(request['draft_id'])
        if saved['revision'] != request['revision']:
            if request.get('bind_sources') is True:
                raise CliError('draft_conflict', '素材草稿已更新，请重新确认后再提交')
            return {}
        content = saved['content']
        workflow = content.get('workflow')
    items = request['items']
    positions = [i for i, item in enumerate(items) if item['workflow'] == workflow]
    if not positions:
        return {}
    links = _draft_links(content)
    if request.get('purpose') != 'preview':
        work_references.capture(links, content, request['target'],
                                frozen=isinstance(prepared, dict) and 'frozen_draft' in prepared)
    inherited = [i for i in positions if 'draw' not in items[i]]
    if inherited and content.get('draw') is not None:
        work_index.validate_draw(content['draw'], len(items), inherited)
        links['draw'] = content['draw']
    return {workflow: links}


def _delta(template, graph, fields, raw):
    # Compare the exact serialisation, including numeric types. Do not rerun graph hooks or LoRA expansion.
    candidate = template.copy()
    changes = {}
    for field in fields:
        node, name = field['node'], field['input']
        if field.get('virtual') or node not in graph or node not in template:
            continue
        values = graph[node]['inputs']
        if name not in values:
            continue
        if not isinstance(template[node], dict):
            return None
        original = template[node].get('inputs', {})
        if not isinstance(original, dict):
            return None
        if name in original and encode(original[name]) == encode(values[name]):
            continue
        if node not in changes:
            changes[node] = {}
            candidate[node] = dict(template[node], inputs=original.copy())
        changes[node][name] = values[name]
        candidate[node]['inputs'][name] = values[name]
    return changes if encode(candidate) == raw else None


class Snapshots:
    """Stage blobs outside the write transaction, keeping at most one copy per content hash."""

    def __init__(self):
        self.output_scope = work_index.output_scope()
        self.templates = {}
        self.objects = {}
        self.inputs = []
        self.rows = []
        self.executions = {}

    def _object(self, raw, digest):
        if digest not in self.objects:
            self.objects[digest] = raw.decode()

    def _template(self, db, result, spec, registered):
        if registered:
            key = spec['id'], spec.get('variant')
            if key not in self.templates:
                try:
                    base = registry.load_graph(result['spec'], result['params'])
                    raw = encode(base)
                except (CliError, OSError):
                    # The source can disappear between preparation and capture. Keep the final graph.
                    return None
                self.templates[key] = hashlib.sha256(raw).hexdigest(), raw, base
            return self.templates[key]
        template_id = result.get('frozen_template_id')
        if template_id:
            row = db.execute('SELECT body FROM work_objects WHERE object_id=?', (template_id,)).fetchone()
            if row:
                if hashlib.sha256(row[0].encode()).hexdigest() != template_id:
                    raise CliError('ledger_error', '无法核对原模板')
                return template_id, None, json.loads(row[0])
        return None

    def add(self, db, job_id, result, *, registered, referenced=False):
        graph = result['graph']
        raw = encode(graph)
        graph_hash = hashlib.sha256(raw).hexdigest()
        spec = freeze_spec(result)
        if referenced:
            self.executions[job_id] = work_references.execution(spec, result)
        mapping = encode(spec)
        spec_id = hashlib.sha256(mapping).hexdigest()
        self._object(mapping, spec_id)
        base = self._template(db, result, spec, registered)
        changes = _delta(base[2], graph, spec['fields'], raw) if base else None
        if changes is None:
            template_id = graph_hash
            self._object(raw, graph_hash)
            mode, changes = 'graph', {}
        else:
            template_id, body, _ = base
            if body is not None:
                self._object(body, template_id)
            mode = 'template'
        self.inputs.append((job_id, template_id, spec_id, mode))
        self.rows.append((job_id, encode(result['params']).decode(), encode(changes).decode()))
        return graph_hash

    def write(self, db, request, drafts):
        for digest, body in self.objects.items():
            added = db.execute('INSERT INTO work_objects VALUES(?,?) ON CONFLICT(object_id) DO NOTHING', (digest, body))
            if not added.rowcount and not db.execute('SELECT 1 FROM work_objects WHERE object_id=? AND body=?',
                                                     (digest, body)).fetchone():
                raise CliError('ledger_error', '已存储的作品快照内容不一致')
        db.executemany('INSERT INTO work_inputs VALUES(?,?,?,?)', self.inputs)
        db.executemany('INSERT INTO snapshots(job_id, params, graph) VALUES(?,?,?)', self.rows)
        for workflow, links in drafts.items():
            db.execute('INSERT INTO batch_drafts VALUES(?,?,?)',
                       (request['operation_id'], workflow, encode(links).decode()))
        for position, (job_id, _, _) in enumerate(self.rows):
            workflow = request['items'][position]['workflow']
            work_index.record(db, request, job_id, position, drafts.get(workflow, {}), scope=self.output_scope,
                              execution=self.executions.get(job_id))


def read(db, job_id):
    row = db.execute('''SELECT workflow, graph_hash, params, graph, mode, template_id, spec_id,
                               base.body AS base, fields.body AS mapping, content AS draft
                        FROM jobs JOIN snapshots USING(job_id)
                        LEFT JOIN work_inputs USING(job_id)
                        LEFT JOIN work_objects base ON base.object_id=template_id
                        LEFT JOIN work_objects fields ON fields.object_id=spec_id
                        LEFT JOIN batch_drafts USING(operation_id,workflow)
                        WHERE job_id=?''', (job_id,)).fetchone()
    if row is None:
        raise CliError('not_found', '找不到对应作品')
    try:
        graph = json.loads(row['graph'])
        spec = {'id': row['workflow'], 'fields': []}
        if row['mode']:
            if (hashlib.sha256(row['base'].encode()).hexdigest() != row['template_id']
                    or hashlib.sha256(row['mapping'].encode()).hexdigest() != row['spec_id']):
                raise ValueError('snapshot digest')
            spec = json.loads(row['mapping'])
            base = json.loads(row['base'])
            for node, values in graph.items():
                base[node].setdefault('inputs', {}).update(values)
            graph = base
        saved = json.loads(row['draft']) if row['draft'] else {}
        if saved.get('project') or saved.get('applied'):
            saved = work_references.read(db, job_id, saved)
        return dict(graph=run_api._checked_graph_snapshot(graph, row['graph_hash']),
                    params=json.loads(row['params']), spec=spec, graph_hash=row['graph_hash'],
                    template_id=row['template_id'] or row['graph_hash'], mode=row['mode'] or 'legacy',
                    draft=saved)
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError) as exc:
        raise CliError('ledger_error', '无法核对作品快照') from exc
