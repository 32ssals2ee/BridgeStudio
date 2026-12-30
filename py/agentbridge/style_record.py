"""Validate the recorder's tag-only output at the history / PNG boundary."""
from __future__ import annotations

import json
import re

from . import registry

_STAGES = ('moss', 'k2')
_WEIGHT = r'-?[0-9]{1,3}(?:[.][0-9]{1,64})?'
_TAG = re.compile(rf'<lora:([^:<>]{{1,256}}):({_WEIGHT})(?::({_WEIGHT}))?>')


def blocks(record):
    if (not isinstance(record, dict) or set(record) != {'v', *_STAGES}
            or type(record['v']) is not int or record['v'] != 1):
        return None
    result = {}
    for side in _STAGES:
        rows = record[side]
        if not isinstance(rows, list) or len(rows) > 128:
            return None
        style, ordered = [], []
        for row in rows:
            if (not isinstance(row, dict) or set(row) != {'tag', 'fixed'}
                    or type(row['fixed']) is not bool or not isinstance(row['tag'], str)):
                return None
            match = _TAG.fullmatch(row['tag'])
            if not match or any(abs(float(w)) > 100 for w in match.groups()[1:] if w):
                return None
            name = match[1]
            if (not name.isprintable() or name != name.strip() or '|' in name or chr(96) in name
                    or any(part in ('', '.', '..') for part in name.replace(chr(92), '/').split('/'))):
                return None
            ordered.append(row['tag'])
            if not row['fixed']:
                style.append(row['tag'])
        result[side] = ' '.join(style)
        if ordered != style:
            result[side + '_all'] = ' '.join(ordered)
    return result


def _unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError('duplicate field')
    return fields


def from_png(raw):
    if not isinstance(raw, str) or len(raw) > 1024 * 1024:
        return None
    try:
        return blocks(json.loads(raw, object_pairs_hook=_unique_fields))
    except (ValueError, RecursionError):
        return None


def groups(recipe):
    for side in _STAGES:
        stack = registry.parse_lora_specs(recipe[side])
        if stack:
            yield dict(stage=side, unet='', loras=[
                dict(name=row['name'], model_weight=float(row['strength']),
                     clip_weight=float(row['clipStrength']), active=True)
                for row in stack
            ])


def from_history(history, pid):
    """Bind each block to its own output node, never to the latest queue item."""
    status = history.get('status')
    if (not isinstance(status, dict) or status.get('status_str') not in ('success', 'completed')
            or status.get('completed') is False or history.get('prompt_id', pid) != pid):
        return {}
    messages = status.get('messages', [])
    if not isinstance(messages, (list, tuple)) or any(
            isinstance(row, (list, tuple)) and row and row[0] in ('execution_error', 'execution_interrupted')
            for row in messages):
        return {}
    envelope = history.get('prompt')
    if isinstance(envelope, (list, tuple)) and (len(envelope) < 2 or envelope[1] != pid):
        return {}
    records = []
    outputs = history.get('outputs')
    if not isinstance(outputs, dict):
        return {}
    for node_id, output in outputs.items():
        if not isinstance(output, dict) or 'bridge_style' not in output:
            continue
        if not re.fullmatch(r'[a-zA-Z0-9_.:-]{1,100}', str(node_id)):
            continue
        rows = output['bridge_style']
        if not isinstance(rows, list) or len(rows) != 1 or output.get('bridge_warning'):
            records.append(dict(node=str(node_id), unavailable=True))
            continue
        recipe = blocks(rows[0])
        if recipe is None:
            records.append(dict(node=str(node_id), unavailable=True))
        else:
            records.append(dict(node=str(node_id), **recipe))
    return {'style_records': records} if records else {}
