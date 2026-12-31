"""Read-only data packs, indexed on demand in the provider worker."""
from __future__ import annotations

import csv
import hashlib
import json
import os
from pathlib import Path
import random
import re
import sqlite3
import stat
import threading
import weakref

from . import pathsafe, plugin_contract
from .output import CliError
from .permissions import ManifestError

META_FIELDS = frozenset({'entry_id', 'category', 'tags', 'weight'})
_LIMITS = {'.json': 8 << 20, '.csv': 64 << 20, '.txt': 64 << 20}
_MAX_ITEMS = 250_000
_PAGE_BYTES = 512 << 10


def validate_data(data):
    if not isinstance(data, dict) or set(data) != {'file', 'mapping'}:
        raise ManifestError('draw.data 需指定 file 和 mapping')
    name = data['file']
    if (not isinstance(name, str) or len(name) > 240 or re.search(r'[\x00-\x1f<>:"\\|?*]', name)
            or any(not part or part.endswith((' ', '.')) for part in name.split('/'))
            or Path(name).suffix.lower() not in _LIMITS):
        raise ManifestError('draw.data.file 应为包内 JSON、CSV 或 TXT 相对路径')
    mapping = data['mapping']
    if not isinstance(mapping, dict) or not 1 <= len(mapping.keys() - META_FIELDS) <= 32:
        raise ManifestError('draw.data.mapping 需映射 1 到 32 个正文字段')
    for key, column in mapping.items():
        if not isinstance(key, str) or not re.fullmatch(r'[a-z][a-z0-9_.:-]{0,63}', key):
            raise ManifestError('draw.data.mapping 字段标识不合法')
        if not isinstance(column, str) or not column.strip() or len(column) > 128:
            raise ManifestError('draw.data.mapping 需指定有效的列名')
        if name.lower().endswith('.txt') and column != 'text':
            raise ManifestError('TXT 仅支持 text 列')


def _checked_file(root: Path, data: dict):
    validate_data(data)
    path = root.absolute()
    try:
        for part in ['', *data['file'].split('/')]:
            path = path / part
            info = path.lstat()
            if pathsafe.is_reparse_info(info):
                raise ManifestError('数据文件路径不能包含链接')
    except OSError as exc:
        raise ManifestError('数据文件不存在或无法访问') from exc
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not pathsafe.is_within(root, path)
            or pathsafe.is_sensitive_path(path, allow_state=True)):
        raise ManifestError('数据文件必须是包内独立的普通文件')
    if info.st_size > _LIMITS[path.suffix.lower()]:
        raise ManifestError('数据文件超过大小限制')
    return path, _stamp(info)


def data_path(root: Path, data: dict) -> Path:
    return _checked_file(root, data)[0]


def _rows(stream, suffix, columns):
    if suffix == '.txt':
        for line in iter(lambda: stream.readline(8195), ''):
            yield {'text': line.rstrip('\r\n')}
    elif suffix == '.json':
        rows = plugin_contract.decode(stream.read())
        if not isinstance(rows, list):
            raise ValueError('JSON 数据应为对象数组')
        for row in rows:
            if not isinstance(row, dict) or not columns.issubset(row):
                raise ValueError('JSON 数据行缺少映射列')
            yield row
    else:
        reader = csv.DictReader(stream, strict=True)
        names = reader.fieldnames or []
        if len(set(names)) != len(names) or not columns.issubset(names):
            raise ValueError('CSV 表头含重复列或缺少映射列')
        for row in reader:
            if None in row or None in row.values():
                raise ValueError('CSV 行列数与表头不符')
            yield row


def _string(value, limit=128):
    if not isinstance(value, str) or len(value) > limit or '\0' in value:
        raise ValueError('数据字段应为长度受限的文本')
    return value


def _metadata(row, mapping, number):
    entry = row[mapping['entry_id']] if 'entry_id' in mapping else number
    entry = _string(str(entry) if type(entry) is int else entry).strip()
    if not entry:
        raise ValueError('entry_id 不能为空')
    category = _string(row[mapping['category']]).strip() if 'category' in mapping else ''
    tags = row[mapping['tags']] if 'tags' in mapping else []
    if isinstance(tags, str):
        tags = re.split('[,|]', tags)
    if not isinstance(tags, list) or len(tags) > 64:
        raise ValueError('tags 最多支持 64 个标签')
    stripped = (_string(tag).strip() for tag in tags)
    tags = list(dict.fromkeys(tag for tag in stripped if tag))
    weight = row[mapping['weight']] if 'weight' in mapping else 1
    if type(weight) not in (str, int, float):
        raise ValueError('weight 应为数字')
    weight = float(weight)
    if not 0 <= weight <= 1_000_000:
        raise ValueError('weight 超出范围')
    return entry, category, tags, weight


def _populate(db, stream, suffix, mapping):
    db.executescript('''
        -- 512 MiB ceiling even when many fields project the same input column.
        PRAGMA page_size=4096;
        PRAGMA max_page_count=131072;
        CREATE TABLE items (id INTEGER PRIMARY KEY, entry TEXT, field TEXT, body TEXT,
                            folded TEXT, category TEXT, tags TEXT, weight REAL, UNIQUE(entry, field));
        CREATE TABLE labels (tag TEXT, item INTEGER, PRIMARY KEY(tag, item)) WITHOUT ROWID;
    ''')
    fields = [(key, column) for key, column in mapping.items() if key not in META_FIELDS]
    count = 0
    for number, row in enumerate(_rows(stream, suffix, set(mapping.values())), 1):
        entry, category, tags, weight = _metadata(row, mapping, number)
        encoded = json.dumps(tags, ensure_ascii=False)
        for field, column in fields:
            body = _string(row[column], 8192)
            if not body.strip():
                continue
            count += 1
            if count > _MAX_ITEMS:
                raise ValueError('数据包候选过多')
            db.execute('INSERT INTO items VALUES (?,?,?,?,?,?,?,?)',
                       (count, entry, field, body, body.casefold(), category, encoded, weight))
            db.executemany('INSERT INTO labels VALUES (?,?)', ((tag, count) for tag in tags))
    db.execute('CREATE INDEX by_field ON items(field)')
    db.execute('CREATE INDEX by_category ON items(category)')
    return count


def _filters(payload):
    filters = payload.get('filters', {})
    clauses, args = [], []
    for key, column in [('scope', 'field IN'), ('exclude', 'entry NOT IN')]:
        values = payload.get(key, [])
        if values:
            clauses.append(f"{column} ({','.join('?' for _ in values)})")
            args.extend(values)
    if filters.get('category'):
        clauses.append('category = ?')
        args.append(filters['category'])
    for tag in filters.get('tags', []):
        clauses.append('id IN (SELECT item FROM labels WHERE tag = ?)')
        args.append(tag)
    query = payload.get('q', filters.get('q'))
    if query:
        clauses.append('instr(folded, ?)')
        args.append(query.casefold())
    return ' AND '.join(clauses) or '1', args


def _cursor(context, start, last):
    raw = json.dumps([context, start, last], sort_keys=True).encode()
    return f'{start}.{last}.{hashlib.sha256(raw).hexdigest()}'


def _resume(token, context, count):
    try:
        first, previous, _ = token.split('.')
        start, last = int(first), int(previous)
        if 1 <= start <= count and 1 <= last <= count and token == _cursor(context, start, last):
            return start, last
    except ValueError:
        raise CliError('bad_param', '游标格式错误') from None
    raise CliError('bad_param', '游标无效或数据及查询条件已改变，请重新查询')


def _origin(db, seed, count, where, args):
    if seed is None or not count:
        return 1
    rng = random.Random(seed)
    if not args:
        return rng.randrange(count) + 1
    matches = db.execute(f'SELECT count(*) FROM items WHERE {where}', args).fetchone()[0]
    if not matches:
        return 1
    return db.execute(f'SELECT id FROM items WHERE {where} ORDER BY id LIMIT 1 OFFSET ?',
                      [*args, rng.randrange(matches)]).fetchone()[0]


def _page(db, payload, context, count):
    limit = payload.get('limit', 32)
    if type(limit) is not int or not 1 <= limit <= 100:
        raise CliError('bad_param', 'limit 应为 1 到 100 的整数')
    where, args = _filters(payload)
    if payload.get('cursor'):
        start, last = _resume(payload['cursor'], context, count)
        ranges = [(last + 1, count), (1, start - 1)] if last >= start else [(last + 1, start - 1)]
    else:
        start = _origin(db, payload.get('draw_seed'), count, where, args)
        ranges = [(start, count), (1, start - 1)]
    items = []
    size = 1024  # Envelope and cursor.
    sql = f'''SELECT id, entry, field, body, category, tags, weight FROM items
              WHERE id BETWEEN ? AND ? AND {where} ORDER BY id LIMIT ?'''
    for low, high in ranges:
        if low > high:
            continue
        for position, entry, field, body, category, tags, weight in db.execute(
                sql, [low, high, *args, limit + 1 - len(items)]):
            item = dict(entry_id=entry, field=field, text=body,
                        tags=json.loads(tags), weight=weight)
            if category:
                item['category'] = category
            size += len(json.dumps(item, ensure_ascii=False).encode())
            if items and (len(items) == limit or size > _PAGE_BYTES):
                return dict(items=items, next_cursor=_cursor(context, start, last))
            items.append(item)
            last = position
    return dict(items=items, next_cursor='')


def _stamp(info):
    # Windows stat and fstat can report different ctime values for the same open file.
    changed = info.st_ctime_ns if os.name != 'nt' else None
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, changed, info.st_nlink


class DrawIndex:
    def __init__(self, root: Path, data: dict):
        validate_data(data)
        self.root = root
        self.data = dict(file=data['file'], mapping=data['mapping'].copy())
        self._lock = threading.RLock()
        self._db = None

    def close(self):
        with self._lock:
            if self._db is not None:
                self._cleanup()
                self._db = None

    def _build(self, path, stamp):
        self.close()
        db = sqlite3.connect('', check_same_thread=False)
        cleanup = weakref.finalize(self, db.close)
        try:
            with db, path.open(encoding='utf-8-sig', newline='') as stream:
                if _stamp(os.fstat(stream.fileno())) != stamp:
                    raise ValueError('数据文件已变更')
                count = _populate(db, stream, path.suffix.lower(), self.data['mapping'])
                if _checked_file(self.root, self.data)[1] != stamp:
                    raise ValueError('索引构建期间数据文件已变更')
            self._db, self._cleanup, self._stamp, self._count = db, cleanup, stamp, count
        except (csv.Error, sqlite3.IntegrityError, OverflowError) as exc:
            raise ValueError('数据格式错误或条目标识重复') from exc
        finally:
            if self._db is None:
                cleanup()

    def __call__(self, payload: dict):
        with self._lock:
            path, stamp = _checked_file(self.root, self.data)
            if self._db is None or stamp != self._stamp:
                self._build(path, stamp)
            query = {key: value for key, value in payload.items() if key not in ('cursor', 'limit')}
            context = [str(path), stamp, list(self.data['mapping'].items()), query]
            return _page(self._db, payload, context, self._count)
