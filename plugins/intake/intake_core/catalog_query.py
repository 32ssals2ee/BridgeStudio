"""资源投影上的组合筛选和同一读快照内的键集分页。"""
import base64
from collections import Counter
from dataclasses import dataclass
import hashlib
import json
import math
import ntpath
import sys

from .assets import _describe, _names, _normalized
from .errors import CliError


_MEMBERS = {
    'tags': ('asset_tags m JOIN tags t ON t.id=m.tag_id', 't.name'),
    'loras': ('catalog_loras m', 'm.name'),
}
_CHOICES = {
    'status': ('available', 'missing', 'offline', 'modified', 'moved', 'denied'),
    'storage': ('managed', 'external'),
}


def _text(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 2048 or '\0' in value:
        raise CliError('bad_param', '筛选值需为非空文本，最多 2048 字。')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise CliError('bad_param', '筛选文本编码无效。') from None
    return value


def _members(values, *, exact=False):
    if not isinstance(values, list) or len(values) > 128 or (not values and not exact):
        raise CliError('bad_param', '名称筛选需要列表，最多 128 项，只有精确组合允许空列表。')
    names = [_normalized(_text(value)) for value in values]
    return sorted(names if exact else set(names))


def _weight_filter(weight, args):
    bounds = {'model_min': 'model_weight>=?', 'model_max': 'model_weight<=?',
              'clip_min': 'clip_weight>=?', 'clip_max': 'clip_weight<=?'}
    if (not isinstance(weight, dict) or weight.keys() - bounds.keys() - {'name'}
            or not weight.keys() & bounds.keys()):
        raise CliError('bad_param', '权重筛选需指定 LoRA 名称和模型或 CLIP 权重范围。')
    args.append(_normalized(_text(weight.get('name'))))
    terms = ['name=?', 'active=1']
    for key, comparison in bounds.items():
        if key in weight:
            value = weight[key]
            if type(value) not in (float, int) or not -sys.float_info.max <= value <= sys.float_info.max:
                raise CliError('bad_param', '权重边界需为有限数值。')
            terms.append(comparison)
            args.append(float(value))
    for field in ('model', 'clip'):
        if weight.get(field + '_min', -math.inf) > weight.get(field + '_max', math.inf):
            raise CliError('bad_param', '权重下限不能高于上限。')
    return f"c.asset_id IN (SELECT asset_id FROM catalog_loras WHERE {' AND '.join(terms)})"


def _combinations(filters, clauses, args):
    for group, (table, column) in _MEMBERS.items():
        for mode in ('all', 'any', 'none'):
            key = f'{group}_{mode}'
            if key not in filters:
                continue
            names = _members(filters.pop(key))
            select = f'SELECT m.asset_id FROM {table} WHERE {column} IN (SELECT value FROM json_each(?))'
            args.append(json.dumps(names))
            if group == 'loras':
                select += ' AND m.active=1'
            if mode == 'all' and len(names) > 1:
                select += f' GROUP BY m.asset_id HAVING count(DISTINCT {column})=?'
                args.append(len(names))
            operator = 'NOT IN' if mode == 'none' else 'IN'
            clauses.append(f'c.asset_id {operator} ({select})')
    if 'loras_exact' in filters:
        # 总数和各名称的出现次数均相同。保留重复加载，不依赖输入顺序。
        names = _members(filters.pop('loras_exact'), exact=True)
        clauses.append('c.lora_count=?')
        args.append(len(names))
        for name, count in Counter(names).items():
            clauses.append('''c.asset_id IN (SELECT asset_id FROM catalog_loras
                           WHERE name=? AND active=1 GROUP BY asset_id HAVING count(*)=?)''')
            args.extend((name, count))


def _conditions(filters, view, *, media='c'):
    if not isinstance(filters, dict):
        raise CliError('bad_param', 'filters 需要对象。')
    remaining = filters.copy()
    clauses = ["c.kind='image'"] if view == 'image' else []
    args = []
    for key, options in _CHOICES.items():
        if key in remaining:
            value = remaining.pop(key)
            if value not in options:
                raise CliError('bad_param', '资源状态或存储方式无效。')
            clauses.append(f'{media}.last_status=?' if key == 'status' else f'{media}.storage=?')
            args.append(value)
    for key in ('model', 'source'):
        if key in remaining:
            clauses.append(f'c.{key}=?')
            args.append(_normalized(_text(remaining.pop(key))))
    if 'collection' in remaining:
        clauses.append('''c.asset_id IN (SELECT m.asset_id FROM collection_assets m
                       JOIN collections k ON k.id=m.collection_id WHERE k.name=?)''')
        args.extend(_names([_text(remaining.pop('collection'))]))
    _combinations(remaining, clauses, args)
    if 'lora_count' in remaining:
        count = remaining.pop('lora_count')
        if type(count) is not int or not 0 <= count < 1 << 63:
            raise CliError('bad_param', 'LoRA 数量需为非负整数。')
        clauses.append('c.lora_count=?')
        args.append(count)
    if 'lora_weight' in remaining:
        clauses.append(_weight_filter(remaining.pop('lora_weight'), args))
    if 'q' in remaining:
        term = _text(remaining.pop('q')).strip()
        matches = ['instr(lower(c.slug),lower(?))', 'instr(c.model,?)', 'instr(c.source,?)',
                   'EXISTS (SELECT 1 FROM catalog_loras WHERE asset_id=c.asset_id AND instr(name,?))']
        args.append(term)
        args.extend([_normalized(term)] * 3)
        for table in ('prompts', 'styles'):
            matches.append(f'''EXISTS (SELECT 1 FROM {table} WHERE asset_id=c.asset_id
                            AND (instr(lower(positive),lower(?)) OR instr(lower(negative),lower(?))))''')
            args.extend((term, term))
        matches.append('''EXISTS (SELECT 1 FROM styles WHERE asset_id=c.asset_id
                          AND instr(lower(json_extract(extra,'$.style_words')),lower(?)))''')
        args.append(term)
        clauses.append('(' + ' OR '.join(matches) + ')')
    if remaining:
        raise CliError('bad_param', '存在不支持的资源筛选条件。')
    return clauses, args


def _cursor(context, high, date, resource_id):
    anchor = [high, date, resource_id]
    checksum = hashlib.sha256(json.dumps([context, anchor]).encode()).hexdigest()
    raw = json.dumps([*anchor, checksum]).encode()
    return base64.urlsafe_b64encode(raw).decode('ascii')


def _resume(token, context):
    try:
        if not isinstance(token, str) or len(token) > 512:
            raise ValueError
        high, date, resource_id, _ = json.loads(base64.urlsafe_b64decode(token))
        if (type(high) is not int or not 0 < high < 1 << 63
                or not isinstance(date, str) or not isinstance(resource_id, str)
                or token != _cursor(context, high, date, resource_id)):
            raise ValueError
        return high, date, resource_id
    except (ValueError, TypeError):
        raise CliError('bad_param', '游标无效或查询条件已改变，请从第一页重新查询。') from None


@dataclass(frozen=True)
class _Prepared:
    clauses: tuple
    args: tuple
    sort: str
    limit: int
    context: str
    anchor: tuple | None
    term: str


def prepare(payload, scope):
    """在启动冷库同步前拒绝无效筛选与不匹配的游标。"""
    if not isinstance(payload, dict) or payload.keys() - {'view', 'sort', 'filters', 'cursor', 'limit', 'scope'}:
        raise CliError('bad_param', '不支持的资源列表参数。')
    view = payload.get('view', 'image')
    sort = payload.get('sort', 'newest')
    limit = payload.get('limit', 40)
    if view not in ('image', 'resource'):
        raise CliError('bad_param', '当前仅支持 image 图片视图和 resource 资源视图。')
    if sort not in ('newest', 'oldest') or type(limit) is not int or not 1 <= limit <= 200:
        raise CliError('bad_param', '排序需为 newest 或 oldest，每页 1 至 200 项。')
    filters = payload.get('filters', {})
    clauses, args = _conditions(filters, view)
    context = hashlib.sha256(json.dumps([scope, view, sort, clauses, args]).encode()).hexdigest()
    anchor = _resume(payload['cursor'], context) if 'cursor' in payload else None
    return _Prepared(tuple(clauses), tuple(args), sort, limit, context, anchor, _normalized(filters.get('q')))


def quick_page(db, prepared, scope, checkpoint):
    """Use the image/date index to bound the rows examined, including when nothing matches."""
    where = "c.kind='image'"
    args = list(prepared.args)
    if prepared.anchor:
        revision, date, resource_id = prepared.anchor
        if revision != checkpoint:
            raise CliError('version_conflict', '索引已变化，请重新搜索。')
        where += ' AND (c.created_at,c.resource_id) < (?,?)'
        args.extend((date, resource_id))
    window = prepared.limit
    predicate = ' AND '.join(prepared.clauses)
    # Older projections already identify the original by digest. Match only its leaf name, never the directory.
    rows = db.execute(f'''SELECT c.resource_id, c.version, c.created_at, c.slug, c.caption, c.last_status,
        d.external_path, ({predicate}) AS matched FROM catalog_items c INDEXED BY catalog_kind
        LEFT JOIN dedupe d ON d.sha256=CASE WHEN c.storage='external' AND c.last_status!='denied' THEN c.version END
        WHERE {where}
        ORDER BY c.created_at DESC, c.resource_id DESC LIMIT ?''', (*args, window + 1))
    items = []
    scanned = 0
    token = None
    for row in rows:
        if scanned == window or len(items) == 12:
            token = _cursor(prepared.context, checkpoint, last['created_at'], last['resource_id'])
            break
        last = row
        scanned += 1
        filename = ntpath.basename(row['external_path'] or '')
        by_name = filename and prepared.term and prepared.term in _normalized(filename)
        if by_name or row['matched']:
            items.append(dict(scope=scope, resource_id=row['resource_id'], version=row['version'], kind='image',
                              slug=filename if by_name else row['slug'], caption=row['caption'],
                              last_status=row['last_status']))
    return dict(indexed_only=True, scope=scope, items=items, scanned=scanned, next_cursor=token)


def query(db, prepared, scope):
    # 新导入可能与边界同秒，且随机资源 ID 会落在边界任意一侧。
    if prepared.anchor:
        high, date, resource_id = prepared.anchor
    else:
        high = db.execute('SELECT coalesce(max(id),0) FROM assets').fetchone()[0]
    where = ' AND '.join((*prepared.clauses, 'c.asset_id<=?'))
    args = [*prepared.args, high]
    counts = db.execute(f'''SELECT count(*) AS total, count(*) FILTER (WHERE kind='image') AS images,
        count(*) FILTER (WHERE kind='text') AS texts, count(*) FILTER (WHERE storage='managed') AS managed,
        count(*) FILTER (WHERE storage='external') AS external FROM catalog_items c WHERE {where}''', args).fetchone()
    limit = prepared.limit
    direction, comparison = ('DESC', '<') if prepared.sort == 'newest' else ('ASC', '>')
    if prepared.anchor:
        where += f' AND (c.created_at,c.resource_id) {comparison} (?,?)'
        args.extend((date, resource_id))
    rows = db.execute(f'''SELECT asset_id AS id,resource_id,version,storage,kind,created_at,caption,slug,
        last_status,has_style,has_prompt,model,source,lora_count,change_seq,preview_sha256,
        CASE WHEN kind='image' THEN version END AS sha256 FROM catalog_items c WHERE {where}
        ORDER BY c.created_at {direction},c.resource_id {direction} LIMIT ?''', (*args, limit + 1)).fetchall()
    items = [_describe(dict(row, scope=scope), row['sha256'], row['preview_sha256']) for row in rows[:limit]]
    token = None
    if len(rows) > limit:
        token = _cursor(prepared.context, high, items[-1]['created_at'], items[-1]['resource_id'])
    return {'scope': scope, 'items': items, 'counts': dict(counts), 'next_cursor': token}
