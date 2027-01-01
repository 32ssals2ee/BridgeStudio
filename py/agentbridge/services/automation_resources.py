"""Bound model-resource proposals and explicitly confirmed one-off substitutions."""
from __future__ import annotations

import copy
import hashlib
import heapq
import hmac
import re

from .. import registry
from ..output import CliError, E_BAD_PARAM, E_VALIDATION
from . import batch_ledger, batch_snapshot, lora, run_api, studio_edits, workflow

_HEX_ID = re.compile(r"[0-9a-f]{64}\Z")
_PORTS = {
    **studio_edits.LOADERS,
    "LoraLoader": ("lora_name",), "LoraLoaderModelOnly": ("lora_name",),
    "ControlNetLoader": ("control_net_name",), "DiffControlNetLoader": ("control_net_name",),
    "UpscaleModelLoader": ("model_name",),
}


def _info(url, graph):
    classes = {node['class_type'] for node in graph.values()}
    refresh = classes.intersection(_PORTS.keys() | {'LoadImage', 'LoadImageMask'})
    with run_api.BatchClient(base_url=url) as client:
        info = client.object_info_for(sorted(refresh), refresh=True)
        info.update(client.object_info_for(sorted(classes - refresh)))
        inventory = None
        for node in graph.values():
            if node['class_type'] not in registry.MANAGER_STACKS:
                continue
            value = node['inputs'].get('loras')
            if not isinstance(value, dict) or not value.get('__value__'):
                continue
            if any(row['active'] for row in registry.parse_lora_specs(value)):
                inventory = lora.manager_inventory(client, allow_empty=True)
                break
    return info, inventory


def _options(info, class_type, port):
    declaration = (info.get(class_type) or {}).get("input") or {}
    raw = (declaration.get("required") or {}).get(port)
    if raw is None:
        raw = (declaration.get("optional") or {}).get(port)
    if raw is None:
        return None
    kind, options, _constraints = workflow._input_spec(raw)
    return options if kind == "COMBO" else None


def _candidates(name, options):
    # Stay within this exact loader port. Prefer a moved file, then shared name tokens.
    def parts(value):
        return value.replace('\\', '/').casefold().rsplit('/', 1)[-1].rsplit('.', 1)[0]

    stem = parts(name)
    words = set(re.findall(r'[^\W_]+', stem))

    def score(option):
        other = parts(option)
        common = len(words.intersection(re.findall(r'[^\W_]+', other)))
        return other == stem, common, other.startswith(stem[:4])

    available = [option for option in options if isinstance(option, str) and option.strip() == option and option]
    ranked = heapq.nlargest(8, available, key=score)
    return list(dict.fromkeys(ranked + workflow._suggest(name, available)))[:10]


def _scan(graph, info, inventory):
    report = workflow.validate_graph(graph, info)
    found = {}
    for node_id, node in graph.items():
        class_type = node.get("class_type")
        if class_type in registry.MANAGER_STACKS and inventory is not None:
            value = node['inputs'].get('loras')
            if not isinstance(value, dict) or not value.get('__value__'):
                continue
            rows = registry.parse_lora_specs(value)
            issues = lora.resolve_manager_rows(rows, inventory)
            for index in [*issues['missing'], *issues['ambiguous'], *issues['remapped']]:
                name = rows[index]['name']
                slot = f'{node_id}:loras:{index}'
                found[slot] = dict(slot_key=slot, node=node_id, class_type=class_type,
                                   input='loras', index=index, name=name,
                                   candidates=_candidates(name, inventory.files))
        for port in _PORTS.get(class_type, ()):
            value = node["inputs"].get(port)
            if not isinstance(value, str):
                continue
            options = _options(info, class_type, port)
            if options is None or value in options:
                continue
            slot = f"{node_id}:{port}"
            found[slot] = {"slot_key": slot, "node": str(node_id), "class_type": class_type,
                           "input": port, "name": value,
                           "candidates": _candidates(value, options)}
    missing = [found[key] for key in sorted(found)]
    blockers = [error for error in report.get("errors") or []
                if error.get("code") != "bad_option"
                or f"{error.get('node')}:{error.get('input')}" not in found]
    return report, missing, blockers


def _proposal_id(spec, params, graph, instance_id, url, missing):
    facts = [[item["slot_key"], item["name"]] for item in missing]
    payload = (1, instance_id, url, spec, params, graph, facts)
    return hashlib.sha256(batch_snapshot.encode(payload)).hexdigest()


def _inspect(prepared, instance_id, url):
    spec = prepared.get('spec') if isinstance(prepared, dict) else None
    workflow_id = spec.get("id") if isinstance(spec, dict) else None
    batch_ledger._check_prepared(prepared, workflow_id)
    if not isinstance(workflow_id, str) or not workflow_id.strip():
        raise CliError(E_BAD_PARAM, "工作流准备结果缺少有效的工作流 id")
    params, graph = prepared["params"], prepared["graph"]
    bound_url = batch_ledger._target(instance_id, url)
    info, inventory = _info(bound_url, graph)
    report, missing, blockers = _scan(graph, info, inventory)
    if blockers:
        error = blockers[0]
        message = f"工作流存在无法用模型资源替换处理的错误：{error.get('message') or error.get('code')}"
        raise CliError(E_VALIDATION, message, data=report)
    return spec, params, graph, bound_url, info, inventory, missing


def prepare(prepared: dict, *, instance_id: str, url: str):
    spec, params, graph, bound_url, _, _, missing = _inspect(prepared, instance_id, url)
    if not missing:
        return None
    return {"proposal_id": _proposal_id(spec, params, graph, instance_id, bound_url, missing),
            "missing": missing}


def _sync_native(field, variant, params, slots):
    key = field['key']
    rows = registry.parse_lora_specs(params[key])
    # Studio keeps original row indexes. Registered chains number active entries from one.
    if field.get('virtual'):
        prefix = lora.STUDIO_PREFIX + (variant + '_' if variant else '')
        if not key.startswith(prefix):
            return
        group = re.escape(key[len(prefix):])
        pattern = re.compile(rf'bs_lora_{group}_([0-9]+)_*')
        indexed = dict(enumerate(rows))
    else:
        pattern = re.compile(r'ab_lora_[0-9]+_([0-9]+)')
        indexed = dict(enumerate((row for row in rows if row['active']), 1))
    selected = {}
    for (node, port), (old, new) in slots.items():
        match = pattern.fullmatch(node) if port == 'lora_name' else None
        if not match:
            continue
        index = int(match[1])
        row = indexed.get(index)
        if not row or not row['active'] or row['name'].replace('\\', '/') != old.replace('\\', '/'):
            continue
        if selected.setdefault(index, new) != new:
            raise CliError(E_BAD_PARAM, '同一个 LoRA 栈重复使用时，请为同一行选择相同资源')
    if selected:
        for index, new in selected.items():
            indexed[index]['name'] = new
        params[key] = registry.dump_lora_specs(rows)


def _sync_params(spec, params, graph, changes):
    variant = registry.variant_id(spec, params)
    slots = {(node, port): (old, new) for node, port, old, new in changes}
    for field in spec.get("fields") or []:
        if not registry.field_active(field, variant):
            continue
        node, port = registry.field_target(field, variant)
        if (field.get('type') == 'loras' and field['key'] in params
                and (field.get('virtual') or spec.get('lora_backend') == 'chain' or port != 'loras')):
            _sync_native(field, variant, params, slots)
            continue
        selected = slots.get((node, port))
        if selected is None:
            continue
        if field.get('type') == 'loras':
            params[field['key']] = graph[node]['inputs']['loras']['__value__']
        else:
            params[field['key']] = selected[1]


def _replace_manager(inputs, index, replacement):
    value = inputs['loras']
    rows = value['__value__']
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        rows = value['__value__'] = registry.parse_lora_specs(value)
    old = rows[index]['name']
    rows[index]['name'] = replacement
    text = inputs.get('text')
    if isinstance(text, str):
        offset = sum(bool(row.get('active', True)) for row in rows[:index])
        for position, match in enumerate(registry._LORA_TAG.finditer(text)):
            if position == offset and match[1].strip() == old:
                inputs['text'] = text[:match.start(1)] + replacement + text[match.end(1):]
                break


def confirm(prepared: dict, *, instance_id: str, url: str, proposal_id: str,
            replacements: dict, confirm: bool = False) -> dict:
    if confirm is not True:
        raise CliError(E_BAD_PARAM, "请先明确确认模型资源替换")
    if not isinstance(proposal_id, str) or not _HEX_ID.fullmatch(proposal_id):
        raise CliError(E_BAD_PARAM, "模型资源替换申请无效")
    if not isinstance(replacements, dict) or not replacements:
        raise CliError(E_BAD_PARAM, "请选择要替换的模型资源")
    spec, params, graph, bound_url, info, inventory, missing = _inspect(prepared, instance_id, url)
    if not missing:
        raise CliError("version_conflict", "原缺失资源已可用或替换申请已失效，请重新预检")
    expected = _proposal_id(spec, params, graph, instance_id, bound_url, missing)
    if not hmac.compare_digest(proposal_id, expected):
        raise CliError("stale_preview", "资源清单或工作流已变化，请重新获取候选")
    if set(replacements) != {item["slot_key"] for item in missing}:
        raise CliError(E_BAD_PARAM, "请只替换本次提案中的全部缺失模型资源")

    updated = copy.deepcopy(prepared)
    changes = []
    for item in missing:
        replacement = replacements[item["slot_key"]]
        if not isinstance(replacement, str) or not replacement or replacement != replacement.strip():
            raise CliError(E_BAD_PARAM, "替换模型名称无效")
        options = inventory.files if 'index' in item else _options(info, item['class_type'], item['input'])
        if options is None or replacement not in options:
            raise CliError("version_conflict", f"替换项 {replacement} 已不在当前实例的可用清单中")
        inputs = updated['graph'][item['node']]['inputs']
        if 'index' in item:
            _replace_manager(inputs, item['index'], replacement)
        else:
            inputs[item['input']] = replacement
        changes.append((item["node"], item["input"], item["name"], replacement))
    if inventory is not None:
        lora.check_managers(updated['graph'], None, available=inventory)
    _sync_params(spec, updated['params'], updated['graph'], changes)
    final = workflow.validate_graph(updated["graph"], info)
    if final.get("valid") is not True:
        first = (final.get("errors") or [{}])[0]
        message = f"替换后预检仍未通过：{first.get('message') or '请重新检查工作流'}"
        raise CliError("version_conflict", message, data=final)
    return updated
