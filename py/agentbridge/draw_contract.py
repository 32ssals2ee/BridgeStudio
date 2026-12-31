"""抽取协议 1。宿主校验清单、投递前的查询和进程提交前的回包。"""
from __future__ import annotations

import re

from .output import CliError
from .permissions import ManifestError

TYPES = {'source': ('query', 'candidates'), 'strategy': ('candidates', 'selection'),
         'engine': ('draft', 'selection')}
_ID = re.compile('[a-z][a-z0-9_]{0,63}')
_FIELD = re.compile('[a-z][a-z0-9_.:-]{0,63}')
_VERSION = re.compile('[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}')
_ITEM_KEYS = {'provider', 'source_id', 'source_version', 'entry_id', 'field', 'text', 'weight',
              'category', 'tags', 'resource', 'exclusive', 'position'}


def _text(value, limit=128):
    return isinstance(value, str) and 0 < len(value) <= limit and bool(value.strip()) and '\0' not in value


def _strings(values, count, limit=128):
    return isinstance(values, list) and len(values) <= count and all(_text(v, limit) for v in values)


def name(kind, key):
    if not isinstance(kind, str) or kind not in TYPES or not isinstance(key, str) or not _ID.fullmatch(key):
        raise ManifestError('抽取类型或 ID 无效')
    return f'draw.{kind}.{key}'


def declaration_name(row):
    """清单与仓库共用的声明校验。仓库可以展示更高的协议版本。"""
    if not isinstance(row, dict):
        raise ManifestError('抽取声明需要对象')
    cap = name(row.get('kind'), row.get('id'))
    if (type(row.get('protocol')) is not int or row['protocol'] < 1
            or not isinstance(row.get('version'), str) or not _VERSION.fullmatch(row['version'])):
        raise ManifestError('抽取版本或协议无效')
    supports = row.get('supports')
    if (not _strings(supports, 32, 64) or len(set(supports)) != len(supports)
            or not all(_ID.fullmatch(key) for key in supports)):
        raise ManifestError('抽取 supports 无效')
    return cap


def data_only(manifest):
    rows = manifest.get('draw')
    return isinstance(rows, list) and bool(rows) and all(isinstance(r, dict) and 'data' in r for r in rows)


def _fields(fields):
    if not isinstance(fields, list) or not 1 <= len(fields) <= 32:
        raise ManifestError('抽取需要 1..32 个字段')
    keys = set()
    for field in fields:
        if (not isinstance(field, dict) or field.keys() - {'key', 'type', 'label'}
                or not isinstance(field.get('key'), str) or not _FIELD.fullmatch(field['key'])
                or field['key'] in keys or field.get('type') != 'text'
                or not _text(field.get('label', field['key']), 80)):
            raise ManifestError('抽取字段需要唯一的 key、text 类型和可选的 label')
        keys.add(field['key'])
    return keys


def validate(manifest):
    rows = manifest['draw']
    if (manifest.get('sdk') != 1 or manifest.get('execution') != 'process'
            or not isinstance(rows, list) or not 1 <= len(rows) <= 32):
        raise ManifestError('draw 需要 SDK 1、独立进程和 1..32 项声明')
    names = set()
    for row in rows:
        cap = declaration_name(row)
        if row.keys() - {'kind', 'id', 'version', 'protocol', 'input', 'output', 'fields', 'supports',
                         'title', 'data', 'options', 'provider'}:
            raise ManifestError('draw 声明字段无效')
        if (cap in names or manifest['provides'].get(cap) != 1 or row.get('provider', manifest['id']) != manifest['id']
                or row['protocol'] != 1 or not _text(row.get('title', row['id']), 60)
                or (row.get('input'), row.get('output')) != TYPES[row['kind']]):
            raise ManifestError('请核对 draw 提供者、标题、版本、输入输出和 provides 声明')
        names.add(cap)
        fields = _fields(row.get('fields'))
        if 'options' in row:
            from .plugin_settings import validate_schema
            if not isinstance(row['options'], list) or row['kind'] == 'source':
                raise ManifestError('options 仅用于策略和引擎的参数数组')
            validate_schema(row['options'])
        if 'data' in row:
            from .draw_index import META_FIELDS, validate_data
            validate_data(row['data'])
            if row['kind'] != 'source' or set(row['data']['mapping']) - META_FIELDS != fields:
                raise ManifestError('数据包需为 source 且映射的语义字段和 fields 一致')
    if any('data' in row for row in rows) and (
            not data_only(manifest) or set(manifest['provides']) != names or 'entry' in manifest
            or manifest['permissions'] or manifest['ui'] or manifest['requires'] or manifest['optional']):
        raise ManifestError('只读数据包仅提供映射来源，无脚本入口、权限、依赖和界面扩展')


def _excluded(row, values):
    if not isinstance(values, list) or len(values) > 500:
        raise CliError('bad_param', '排除项最多 500 个')
    result = []
    for value in values:
        if isinstance(value, dict):
            if not _text(value.get('source_id')) or not _text(value.get('entry_id')):
                raise CliError('bad_param', '排除项缺少来源或条目标识')
            if value['source_id'] != row['id'] or value.get('provider', row['provider']) != row['provider']:
                continue
            value = value['entry_id']
        if not _text(value):
            raise CliError('bad_param', '排除项需要条目标识')
        result.append(value)
    return result


def request(row, payload):
    """仅接受授权调用方提供的有界候选。来源只接收本次查询。"""
    scope = payload.get('scope', [])
    filters = payload.get('filters', {})
    if (not isinstance(filters, dict) or not _strings(scope, 32, 64)
            or not all(_FIELD.fullmatch(key) for key in scope)
            or type(payload.get('draw_seed', 0)) is not int):
        raise CliError('bad_param', '抽取范围、筛选或种子无效')
    if row['kind'] == 'source':
        limit = payload.get('limit', 32)
        cursor = payload.get('cursor', '')
        query = payload.get('q', filters.get('q', ''))
        if (type(limit) is not int or not 1 <= limit <= 100 or not isinstance(cursor, str) or len(cursor) > 2048
                or not isinstance(query, str) or len(query) > 512 or not _strings(filters.get('tags', []), 64)
                or not isinstance(filters.get('category', ''), str) or len(filters.get('category', '')) > 128):
            raise CliError('bad_param', '候选分页或查询条件无效')
        page = dict(limit=limit, cursor=cursor, q=query, filters=filters, scope=scope,
                    exclude=_excluded(row, payload.get('exclude', [])))
        if 'draw_seed' in payload and 'sample' in row['supports']:
            page['draw_seed'] = payload['draw_seed']
        return page
    if (type(payload.get('draw_seed')) is not int or type(payload.get('count', 1)) is not int
            or not 1 <= payload.get('count', 1) <= 100 or not isinstance(payload.get('options', {}), dict)):
        raise CliError('bad_param', '请提供抽取种子、合法数量和参数')
    if 'options' in row:
        from . import plugin_settings
        schema = plugin_settings.validate_schema(row['options'])
        options = {**plugin_settings.defaults_of(schema), **payload.get('options', {})}
        if options.keys() - {entry['id'] for entry in schema}:
            raise CliError('bad_param', '含未声明的抽取参数')
        for entry in schema:
            if entry['id'] in options:
                plugin_settings._validate_value(entry, options[entry['id']])
            elif entry.get('required'):
                raise CliError('bad_param', '缺少必填抽取参数')
        payload = dict(payload, options=options)
    if row['kind'] == 'strategy':
        candidates = payload.get('candidates')
        if (not isinstance(candidates, list) or len(candidates) > 100
                or any(not isinstance(item, dict) for item in candidates)):
            raise CliError('bad_param', '策略每次最多接收 100 条候选')
        projected = [{k: v for k, v in item.items() if k in _ITEM_KEYS and k != 'position'}
                     for item in candidates]
        if not all(_valid_item(item) for item in projected):
            raise CliError('bad_param', '策略候选缺少来源标识或字段无效')
        return dict(payload, candidates=projected)
    return payload


def _valid_item(item):
    if (not isinstance(item, dict) or item.keys() - _ITEM_KEYS or not _text(item.get('text'), 8192)
            or not all(_text(item.get(k)) for k in ('entry_id', 'field', 'source_id', 'source_version', 'provider'))
            or not _strings(item.get('tags', []), 64) or not _strings(item.get('exclusive', []), 64)
            or ('category' in item and not _text(item['category']))):
        return False
    weight = item.get('weight', 1)
    if type(weight) not in (int, float) or not 0 <= weight <= 1_000_000:
        return False
    if 'resource' in item:
        from .worker import _resource_selection
        if not isinstance(item['resource'], dict) or _resource_selection(item['resource']) != item['resource']:
            return False
    return True


def response(row, payload, result):
    """在提交进程私有变更前核对实际选择，来源身份由宿主绑定。"""
    if (not isinstance(result, dict) or result.keys() - {'items', 'next_cursor', 'warnings', 'status', 'message', 'draw_seed'}
            or not isinstance(result.get('items'), list) or not _strings(result.get('warnings', []), 32, 512)
            or ('message' in result and not _text(result['message'], 512))
            or result.get('status', 'ok') not in ('ok', 'empty', 'cancelled', 'conflict')
            or (result['items'] and result.get('status', 'ok') != 'ok')
            or type(result.get('draw_seed', 0)) is not int):
        raise ValueError('抽取结果无效')
    if row['kind'] == 'source':
        cursor = result.setdefault('next_cursor', '')
        if (len(result['items']) > payload['limit'] or not isinstance(cursor, str) or len(cursor) > 2048
                or (cursor and (not result['items'] or cursor == payload['cursor']))):
            raise ValueError('候选页无效')
    elif 'next_cursor' in result or len(result['items']) > 100:
        raise ValueError('选择数量超限')
    fields = {field['key'] for field in row['fields']}
    for item in result['items']:
        if not isinstance(item, dict):
            raise ValueError('抽取条目类型错误')
        if row['kind'] == 'strategy':
            if {k: v for k, v in item.items() if k != 'position'} not in payload['candidates']:
                raise ValueError('策略返回了未授权的条目')
        else:
            for key, value in (('provider', row['provider']), ('source_id', row['id']), ('source_version', row['version'])):
                if item.setdefault(key, value) != value:
                    raise ValueError('来源标识不一致')
            if item.get('field') not in fields:
                raise ValueError('来源字段未声明')
        position = item.get('position', 0)
        if not _valid_item(item) or type(position) is not int or not 0 <= position < payload.get('count', 1):
            raise ValueError('抽取条目无效')
    return result
