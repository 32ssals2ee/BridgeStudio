"""Local media shelf. Source files are never edited to store user metadata."""
from __future__ import annotations

import io
import re
import json
import os
import sqlite3
import threading
import time
from collections import Counter
from contextlib import closing, contextmanager
from datetime import date
from functools import lru_cache
from itertools import islice
from pathlib import Path
from urllib.parse import urlencode

from agentbridge import MAX_PROMPT_CHARS, config, pathsafe, plugins, sqlite_util
from agentbridge.output import CliError
from agentbridge.services import gallery, preview_cache
from . import folders, metadata
from .web_api import output_scope

PARSER_VERSION = 12

def _json_object(raw, fallback):
    if not raw:
        return fallback
    try:
        value = json.loads(raw)
    except (TypeError, ValueError, UnicodeError):
        return fallback
    return value if isinstance(value, dict) else fallback


_WRITE = threading.RLock()
_INDEX = threading.Lock()


def require(ok, message='请检查图库参数。'):
    if not ok:
        raise CliError('bad_param', message)


def text(value, limit, *, empty=True):
    require(isinstance(value, str) and len(value) <= limit and '\0' not in value and (empty or value),
            f'文字无效或超过 {limit:,} 字符。')
    try:
        value.encode('utf-8')
    except UnicodeError:
        raise CliError('bad_param', '文本包含无效字符。') from None
    return value


def params(query):
    result = {}
    for k, values in query.items():
        if isinstance(values, (tuple, list)):
            require(len(values) == 1)
            values = values[0]
        result[k] = text(values, 2048)
    return result


def number(value, low, high):
    require(value.isascii() and value.isdecimal() and len(value) < 10)
    n = int(value)
    require(low <= n <= high)
    return n


def identity(row):
    require(isinstance(row, dict))
    return tuple(text(row.get(k), limit, empty=False) for k, limit in
                 (('scope', 128), ('relative', 1800), ('version', 256)))


def note_key(scope, relative):
    return json.dumps([scope, relative], ensure_ascii=False, separators=(',', ':'))


def notes_call(name, data):
    return plugins.call_capability('annotations.' + name, data, plugin='annotations')['result']


def annotations(query=None):
    """Fetch sparse marks rather than doing a lookup for every file on disk."""
    marks = {}
    offset = 0
    keys = query if isinstance(query, list) else [query]
    try:
        while True:
            request = {'type': 'gallery', 'offset': offset, 'limit': 100}
            if query is not None:
                request = {'keys': [{'type': 'gallery', 'id': k} for k in keys[offset:offset + 100]]}
            response = notes_call('query', request)
            for item in response['items']:
                marks[item['id']] = item
            if query is not None:
                offset += len(request['keys'])
                if offset >= len(keys):
                    return marks, True
            else:
                offset += len(response['items'])
                if offset >= response['total'] or not response['items']:
                    return marks, True
    except CliError as exc:
        if exc.code != 'capability_not_found':
            raise
        return {}, False


_SHELF_SCHEMA = (
    '''CREATE TABLE IF NOT EXISTS tones (
        scope TEXT, relative TEXT, version TEXT, tone TEXT NOT NULL,
        PRIMARY KEY(scope, relative))''',
    '''CREATE TABLE IF NOT EXISTS media (
        scope TEXT, relative TEXT, version TEXT, parser INTEGER, auto TEXT,
        manual TEXT, PRIMARY KEY(scope, relative, version))''',
    '''CREATE TABLE IF NOT EXISTS stars (
        scope TEXT, relative TEXT, PRIMARY KEY(scope, relative))''',
    '''CREATE TABLE IF NOT EXISTS ratings (
        scope TEXT, relative TEXT, version TEXT, score INTEGER NOT NULL CHECK(score BETWEEN 1 AND 5),
        PRIMARY KEY(scope, relative, version)) WITHOUT ROWID''',
)


def _ensure_schema(db, path, key, statements):
    sqlite_util.ensure_schema(
        db, path, key,
        lambda conn: [conn.execute(sql) for sql in statements],
    )


@contextmanager
def database(home=None):
    path = folders._database_path(home or folders._home(), 'shelf.sqlite3')
    with closing(sqlite_util.connect(path, timeout=10.0, create_parent=False)) as db:
        db.row_factory = sqlite3.Row
        _ensure_schema(db, path, 'gallery.shelf.v3', _SHELF_SCHEMA)
        yield db


def _cached(db, keys):
    return db.execute('SELECT * FROM media WHERE scope=? AND relative=? AND version=?', keys).fetchone()


def _attach_ratings(db, rows):
    # Drive the join from the visible page (at most 200 keys), including
    # provisional streaming blocks. Never walk the full ratings table here.
    items = {(row['scope'], row['relative'], row['version']): row for row in rows if row['kind'] != 'json'}
    if not items:
        return
    values = ','.join(['(?,?,?)'] * len(items))
    sql = f'''WITH page(scope,relative,version) AS (VALUES {values})
              SELECT p.scope,p.relative,p.version,coalesce(r.score,0)
              FROM page p LEFT JOIN ratings r USING(scope,relative,version)'''
    for row in db.execute(sql, [value for key in items for value in key]):
        items[row[:3]]['rating'] = row[3]


def _family(auto):
    model = str(auto.get('model') or '').lower()
    if auto.get('source') == 'novelai' or re.search(r'(?:^|[^a-z])(?:novelai|nai)(?![a-z])', model):
        version = re.search(r'(?:novelai|nai|stable diffusion)[ ._-]*(?:diffusion[ ._-]*)?v?(4[._-]5|5)(?!\d)', model)
        if version:
            return 'NAI 5' if version[1] == '5' else 'NAI 4.5'
        return 'NAI'
    hits = set()
    if re.search(r'(?:^|[^a-z])moss(?![a-z])', model):
        hits.add('MOSS')
    if re.search(r'(?:^|[^a-z])anima(?![a-z])', model):
        hits.add('Anima')
    if re.search(r'(?:^|[^a-z])(?:krea[ _.-]*2redmix(?=[0-9.]|$)|(?:krea[ _.-]*2|k2)(?![a-z0-9]))', model):
        hits.add('K2')
    return next(iter(hits)) if len(hits) == 1 else ''


def _families(auto):
    names = [_family({'model': name}) for name in auto.get('model_chain', [])]
    return list(dict.fromkeys(filter(None, names + [_family(auto)])))


def _json_metadata(path, verify):
    with path.open('rb') as fh:
        verify(os.fstat(fh.fileno()))
        raw = fh.read(folders.MAX_JSON_BYTES + 1)
        verify(os.fstat(fh.fileno()))
    if len(raw) > folders.MAX_JSON_BYTES:
        return {}
    obj = json.loads(raw.decode('utf-8-sig'))
    if not isinstance(obj, dict):
        return {}
    result = metadata._parse({'parameters': obj}, False)
    if result:
        return result
    if isinstance(obj.get('nodes'), list) and any(isinstance(n, dict) and 'type' in n for n in obj['nodes']):
        return dict(source='comfyui')
    if isinstance(obj.get('positive'), str) and ('negative' in obj or 'settings' in obj):
        settings = obj.get('settings')
        return metadata._result('json', obj['positive'], obj.get('negative'),
                                metadata._settings(settings if isinstance(settings, dict) else {}),
                                metadata._basename(obj.get('model')))
    return {}


def _parse(path, version, previous):
    def check_handle(st):
        if not folders._regular(st) or folders.version_for(st) != version:
            raise CliError('version_conflict', '读取期间文件已被替换，请刷新。')

    try:
        auto = (metadata.split_gallery_loras(_json_metadata(path, check_handle)) if path.suffix.lower() == '.json'
                else metadata.inspect_media(path, verify=check_handle))
    except metadata.PromptTooLong as exc:
        auto = dict(metadata._result(), warning=str(exc))
    except OSError:
        # Leave this version pending. Retry on the next deliberate refresh, not in a loop.
        folders._file(path, version)
        return None
    except (ValueError, UnicodeError, RecursionError):
        # Cache damaged and unsupported media too. The fallback below preserves older values.
        auto = {'positive': '', 'negative': '', 'settings': {}, 'source': ''}
    folders._file(path, version)
    if not auto.get('source') and not auto.get('warning') and previous:
        return metadata.split_gallery_loras(_json_object(previous, {}))
    return auto


def _check_index(db, snapshot):
    # Reusing the checked roots must not let the batch outlive their registration.
    active = db.execute('''SELECT 1 FROM catalog.gallery_snapshots s
        JOIN catalog.gallery_state g ON g.key='revision' AND s.revision=CAST(g.value AS INTEGER)
        WHERE s.snapshot_id=? AND s.expires_ns>?''', (snapshot, time.time_ns())).fetchone()
    if not active:
        raise CliError('stale', '图库已变化，请重新加载')


def _cache_metadata(db, parsed, *, snapshot=None, tones=()):
    if not parsed and not tones:
        return
    records = ((*key, PARSER_VERSION, json.dumps(auto, ensure_ascii=False)) for key, auto in parsed)
    with sqlite_util.immediate_tx(db):
        if snapshot:
            _check_index(db, snapshot)
        db.executemany('''INSERT INTO media(scope,relative,version,parser,auto) VALUES (?,?,?,?,?)
            ON CONFLICT(scope,relative,version) DO UPDATE SET parser=excluded.parser,auto=excluded.auto''',
            records)
        if tones:
            db.executemany('INSERT OR REPLACE INTO tones(scope,relative,version,tone) VALUES (?,?,?,?)', tones)


@lru_cache(maxsize=512)
def _local_identity(path, version):
    folders._file(path, version)
    with path.open('rb') as fh:
        if folders.version_for(os.fstat(fh.fileno())) != version:
            raise OSError('workflow changed')
        raw = fh.read(folders.MAX_JSON_BYTES + 1)
    if len(raw) > folders.MAX_JSON_BYTES:
        return ''
    try:
        graph = json.loads(raw.decode('utf-8-sig'))
    except (ValueError, RecursionError):
        return ''
    return metadata.workflow_identity(graph) if isinstance(graph, dict) else ''


def _resolve_workflows(rows):
    """Resolve display names only for the local shelf. Never derive paths from media tags."""
    pending = [(row, row.pop('workflow_identity', None)) for row in rows]
    if not any(key for _, key in pending):
        return
    base = config.path('comfy_dir')
    if not base:
        return
    root = base / 'user' / 'default' / 'workflows'
    names = {}
    remaining, budget = 1024, 64 * 1024 * 1024
    try:
        folders._directory(root)
        stack = [root]
        while stack:
            folder = stack.pop()
            with os.scandir(folder) as entries:
                for entry in entries:
                    remaining -= 1
                    if remaining < 0:
                        return
                    path = folder / entry.name
                    st = os.lstat(path)
                    if folders._linked(st) or entry.name.startswith('.'):
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(path)
                    elif (path.suffix.lower() == '.json' and folders._regular(st)
                          and st.st_size <= folders.MAX_JSON_BYTES and not pathsafe.is_sensitive_path(path)):
                        budget -= st.st_size
                        if budget < 0:
                            return
                        key = _local_identity(path, folders.version_for(st))
                        title = metadata._text(path.stem, 160)
                        if key:
                            names[key] = title if key not in names and title.isprintable() else ''
    except (OSError, CliError, ValueError, RecursionError):
        return
    for row, key in pending:
        if isinstance(key, str) and names.get(key):
            row['workflow_match'] = names[key]


def _sources():
    return {entry['scope']: entry for entry in folders.sources()}


def _filter_tags(value):
    tags = {text(t.strip(), 40).casefold() for t in re.split('[,，]', text(value, 656)) if t.strip()}
    require(len(tags) <= 16, '最多筛选 16 个标签。')
    return tags


def _mark_filter(q, excluded):
    color = q.get('color', '')
    require(color in ('', 'red', 'orange', 'green', 'blue', 'purple'))
    mode = q.get('match', 'all')
    require(mode in ('any', 'all'))
    marked = q.get('marked') == '1'
    tagged = q.get('tagged') == '1'
    noted = q.get('noted') == '1'
    tags = _filter_tags(q.get('tag', ''))
    if not (marked or tagged or noted or color or tags or excluded):
        return None

    def matches(note):
        labels = note.get('tags', ())
        if marked and not (note.get('color') or labels or note.get('note')):
            return False
        if (color and note.get('color') != color) or (noted and not note.get('note')):
            return False
        actual = {t.casefold() for t in labels}
        if excluded.intersection(actual):
            return False
        if not tags:
            return bool(labels) or not tagged
        return bool(tags & actual) if mode == 'any' else tags <= actual

    return matches


def _blank_prompt(value):
    return not str(value or '').strip()


def _metadata_state(auto, manual, pending):
    positive = manual.get('positive', auto.get('positive'))
    return dict(metadata_pending=pending, missing_positive=not pending and _blank_prompt(positive))


def _preview_fields(item, cached):
    auto = _json_object(cached['auto'], {}) if cached else {}
    manual = _json_object(cached['manual'], {}) if cached else {}
    pending = not cached or cached['parser'] != PARSER_VERSION or not cached['auto']
    item.update(_metadata_state(auto, manual, pending))
    for fields in (auto, manual):
        for key in ('positive', 'negative'):
            if key in fields:
                fields[key] = fields[key][:320]
    return auto, manual


def _decorate(row, default, favorite, marks, auto, manual, *, full=False):
    keys = identity(row)
    scope, rel, version = keys
    key = note_key(scope, rel)
    note = marks.get(key, {})
    query = urlencode(dict(scope=scope, relative=rel, version=version))
    data = {k: row[k] for k in ('scope', 'relative', 'version', 'kind', 'name', 'mtime', 'size')}
    if 'rating' in row:
        data['rating'] = row['rating']
    if 'metadata_pending' in row:
        data.update(metadata_pending=row['metadata_pending'], missing_positive=row['missing_positive'])
    data.update(default=default, favorite=favorite, tags=note.get('tags', []), annotation=note,
                url='/api/gallery/file?' + query, source=auto.get('source', ''),
                positive=manual.get('positive', auto.get('positive', '')),
                negative=manual.get('negative', auto.get('negative', '')))
    data['family'] = _family(auto)
    data['families'] = _families(auto)
    if auto.get('source') == 'comfyui':
        data['workflow_name'] = auto.get('workflow_name', '')
        data['workflow_match'] = auto.get('workflow_match', '')
        data['model'] = auto.get('model', '')
    if row['kind'] == 'json':
        data['url'] = ''
    if row['kind'] == 'image':
        data['thumb'] = '/api/gallery/thumb?' + query
    if full:
        data.update(auto=auto, manual=manual, settings=auto.get('settings', {}))
    if full or manual:
        # The list already carries abbreviated effective values. Preserve their provenance too.
        data['manual_fields'] = [name for name in ('positive', 'negative') if name in manual]
    return data


# Cache identity includes the file generation. A manual-only row is not parsed.
_PENDING = "(m.parser IS NOT :parser OR m.auto IS NULL OR m.auto = '')"
_TONE_PENDING = f"({_PENDING} OR NULLIF(t.tone, '') IS NULL)"
_HAS_SOURCE = "coalesce(json_extract(CASE WHEN json_valid(m.auto) THEN m.auto END,'$.source'),'')<>''"
_SORTS = {
    'recent': ' ORDER BY i.mtime DESC, i.scope, i.relative',
    'oldest': ' ORDER BY i.mtime, i.scope, i.relative',
    'large': ' ORDER BY i.size DESC, i.scope, i.relative',
    'small': ' ORDER BY i.size, i.scope, i.relative',
    'name': ' ORDER BY filename(i.relative) COLLATE NOCASE, i.scope, i.relative',
    'reverse': ' ORDER BY filename(i.relative) COLLATE NOCASE DESC, i.scope, i.relative',
    'folder': ' ORDER BY i.scope, i.relative COLLATE NOCASE, i.relative',
}
_PAGE = ' LIMIT :limit OFFSET :offset'
_CATALOG = 'FROM catalog.media_index i'
_MEDIA = _CATALOG + ' LEFT JOIN media m USING(scope,relative,version)'
_PARSED = 'FROM media m CROSS JOIN catalog.media_index i USING(scope,relative,version)'
_RATED = ('FROM ratings r CROSS JOIN catalog.media_index i USING(scope,relative,version) '
          'LEFT JOIN media m USING(scope,relative,version)')


def _page_source(db, candidates, args):
    # Choose inside the same read transaction as the query. Current cursors
    # keep the ordered index and sparse lookup plans. Only pinned older pages
    # need the bounded before-images from the history view.
    version = db.execute('''SELECT v.storage, EXISTS(
        SELECT 1 FROM catalog.gallery_history h WHERE h.storage=v.storage AND h.generation>v.generation)
        FROM catalog.gallery_versions v WHERE v.snapshot_id=:snapshot''', args).fetchone()
    if not version:
        raise CliError('stale', '图库快照已过期，请刷新。')
    if version[1]:
        args['storage'] = args['snapshot']
        return candidates.replace('catalog.media_index', 'catalog.gallery_files')
    # Joining the version view inside CROSS JOIN makes SQLite scan all files
    # before probing sparse metadata. Bind the physical key for this read only.
    args['storage'] = version[0]
    return candidates


def _enrich(db, candidates, args, sources):
    batch = args['index_batch']
    if not batch or not _INDEX.acquire(blocking=False):
        return
    try:
        # Prioritize a requested later page, then spend the remaining budget
        # outside the viewport. Never retain a catalog cursor across filesystem IO.
        pending = _TONE_PENDING if args['tone'] else _PENDING
        tone = 't.tone' if args['tone'] else 'NULL'
        keys = f'SELECT i.scope, i.relative, i.version, m.auto, {_PENDING} AS parse, {tone} AS tone '
        wanted = {}
        order = _SORTS[args['sort']]
        with sqlite_util.read_tx(db):
            candidates = _page_source(db, candidates, args)
            if args['offset'] and not args['term'] and not args['tone']:
                page = f'SELECT * FROM ({keys + candidates + order + _PAGE}) WHERE parse LIMIT :index_batch'
                wanted = {row[:3]: row for row in db.execute(page, args)}
            if len(wanted) < batch:
                sql = keys + candidates + ' AND ' + pending + order + ' LIMIT :index_batch'
                wanted.update((row[:3], row) for row in db.execute(sql, args))
        deadline = time.monotonic() + 0.65
        parsed, tones = [], []
        for key, row in islice(wanted.items(), batch):
            if time.monotonic() >= deadline:
                break
            _check_index(db, args['snapshot'])
            try:
                scope, relative, version = key
                _, path, _ = folders._source_file(sources[scope], relative, version, metadata=True)
                if row['parse']:
                    auto = _parse(path, version, row['auto'])
                    if auto is not None:
                        parsed.append((key, auto))
                if args['tone'] and not row['tone']:
                    tones.append((*key, _image_tone(path, version)))
            except (CliError, OSError, ValueError, UnicodeError):
                # The join still counts this generation as pending. Never substitute
                # a different generation or discard an unrelated page on IO failure.
                continue
        _cache_metadata(db, parsed, snapshot=args['snapshot'], tones=tones)
    finally:
        _INDEX.release()


def _sparse_counts(db, where, args, condition):
    # In a newly indexed library only a few files have metadata. Probe those
    # versions by the snapshot primary key instead of joining every pending file.
    totals = db.execute('SELECT images,videos,sidecars FROM catalog.gallery_totals WHERE snapshot_id=:snapshot',
                        args).fetchone()
    if totals:
        media = {'image': totals[0], 'video': totals[1], '': totals[0] + totals[1]}[args['kind']]
        total = media if args['kind'] else media + totals[2]
        if args.get('rating') == '0':
            # Unrated media excludes sidecars. Subtract only scores belonging
            # to the same snapshot and file generation, never all past ratings.
            rated = db.execute('''SELECT COUNT(*) FROM ratings r CROSS JOIN catalog.media_index i
                USING(scope,relative,version) WHERE i.snapshot_id=:storage AND i.kind!='json'
                AND (:kind='' OR i.kind=:kind)''',
                args).fetchone()[0]
            total = media = media - rated
    else:  # Snapshots from an older host have no precomputed kind counts.
        total, media = db.execute("SELECT COUNT(*), COUNT(CASE WHEN i.kind!='json' THEN 1 END) "
                                  + _CATALOG + where, args).fetchone()
    parsed, matches, cached_media = db.execute(
        f'SELECT COUNT(CASE WHEN NOT {_PENDING} THEN 1 END), '
        f'COUNT(CASE WHEN {condition or "1"} THEN 1 END), '
        "COUNT(CASE WHEN i.kind!='json' THEN 1 END) " + _PARSED + where, args).fetchone()
    # Without a cache row, a non-JSON file matches only the default and pending views.
    if args['missing'] in ('', 'pending'):
        matches += media - cached_media
    return matches, total - parsed


def _read_page(db, candidates, args, star, marks, family, meta_only):
    # The total includes only visible rows. Pending includes candidates whose
    # metadata (and thus search match) isn't yet known, even outside the page.
    visible = []
    if args['tone']:
        visible.append('t.tone=:tone')
    if args.get('lora') or args.get('members'):
        def has_lora(raw):
            names = [metadata._basename(item.get('name')).casefold() for item in _json_object(raw, {}).get('loras', [])
                     if isinstance(item, dict)]
            return sorted(names) == args['members'] if args['members'] else args['lora'] in names
        db.create_function('has_lora', 1, has_lora)
        visible.append('has_lora(m.auto)')
    if family:
        def matches(raw):
            names = _families(_json_object(raw, {}))
            return family in names or family == 'NAI' and any(x.startswith('NAI ') for x in names)
        db.create_function('family_matches', 1, matches)
        visible.append('family_matches(m.auto)')
    if meta_only:
        visible.extend(('NOT ' + _PENDING, _HAS_SOURCE))
    elif args['kind'] not in ('image', 'video'):
        visible.append("(i.kind!='json' OR " + _HAS_SOURCE + ")")
    if args['missing'] == 'pending':
        visible.append(_PENDING)
    elif args['missing']:
        visible.append('NOT ' + _PENDING)
        if args['missing'] == 'unrecognized':
            visible.append('NOT (' + _HAS_SOURCE + ')')
        else:
            # Only null inherits. Check the complete value before truncating the page preview.
            db.create_function('blank_prompt', 1, _blank_prompt)
            visible.append("""blank_prompt(coalesce(
                json_extract(CASE WHEN json_valid(m.manual) THEN m.manual END, '$.positive'),
                json_extract(CASE WHEN json_valid(m.auto) THEN m.auto END, '$.positive')))""")
    term = args['term']
    condition = ' AND '.join(visible)
    total = 'COUNT(*)' if term or not condition else f'COUNT(CASE WHEN {condition} THEN 1 END)'
    missing = _TONE_PENDING if args['tone'] else _PENDING
    if (args['simple'] and candidates.startswith(_MEDIA)
            and not db.execute('SELECT 1 FROM media LIMIT 1 OFFSET 4096').fetchone()):
        where = candidates[len(_MEDIA):]
        count, pending = _sparse_counts(db, where, args, condition)
        if not count or args['offset'] >= count:
            return [], count, pending
        if args['missing'] in ('positive', 'unrecognized'):
            candidates = _PARSED + where
    else:
        count, pending = db.execute(f'SELECT {total}, COUNT(CASE WHEN {missing} THEN 1 END) ' +
                                    candidates, args).fetchone()
    if condition:
        candidates += ' AND ' + condition
    sql = (f'SELECT i.*, m.auto, m.manual, m.parser, {star} AS favorite '
           + candidates + _SORTS[args['sort']])
    if term:
        count = 0
    else:
        sql += _PAGE
    page = []
    for row in db.execute(sql, args):
        if term:
            auto = _json_object(row['auto'], {})
            manual = _json_object(row['manual'], {})
            note = marks.get(note_key(row['scope'], row['relative']), {}) if marks else {}
            if not any(term in value.casefold() for value in (
                    row['relative'], note.get('note', ''), *note.get('tags', ()),
                    auto.get('positive', ''), auto.get('negative', ''),
                    *(item['name'] for item in auto.get('loras', [])),
                    manual.get('positive', ''), manual.get('negative', ''))):
                continue
            count += 1
            if not args['offset'] < count <= args['offset'] + args['limit']:
                continue
        item = folders._snapshot_row(row)
        auto, manual = _preview_fields(item, row)
        page.append((item, bool(row['favorite']), auto, manual))
    _attach_ratings(db, (item for item, *_ in page))
    return page, count, pending


def calendar(q):
    scope, kind = q.get('scope', ''), q.get('kind', 'image')
    require(kind in ('image', 'video'))
    # Group the complete source without parsing media or returning paths and prompts.
    hours = {}
    today = date.today().isoformat()
    with (folders.shelf_index(q.get('snapshot', ''), scope) as (snapshot_id, index, _),
          closing(sqlite_util.connect(index, readonly=True)) as db):
        for stamp, count in db.execute("""
                SELECT strftime('%Y-%m-%d %H', mtime, 'unixepoch', 'localtime'), COUNT(*)
                FROM gallery_files WHERE snapshot_id=? AND kind=? GROUP BY 1
                """, (snapshot_id, kind)):
            if stamp and stamp[:10] <= today:
                day = stamp[:10]
                if day not in hours:
                    hours[day] = [0] * 24
                hours[day][int(stamp[11:])] = count
    return dict(hours=hours, today=today, snapshot=snapshot_id)


def _date_filter(q):
    start, end = q.get('date_from', ''), q.get('date_to', '')
    if not start and not end:
        return None
    try:
        first, last = date.fromisoformat(start), date.fromisoformat(end)
    except ValueError:
        raise CliError('bad_param', '请提供有效的起止日期（年-月-日）。') from None
    require(first.isoformat() == start and last.isoformat() == end and first <= last <= date.today(),
            '请按先后顺序选择起止日期，最晚可选今天。')
    return start, end


def _attach_batches(items, scope):
    images = [item for item in items if item['scope'] == scope and item['kind'] == 'image']
    if not images:
        return
    from agentbridge.services import batch_ledger, work_index
    with batch_ledger._ledger() as db:
        batches = work_index.image_batches(db, scope, [item['relative'] for item in images])
    for item in images:
        batch_id = batches.get(item['relative'])
        if batch_id:
            item['batch_id'] = batch_id


def _replacement_readable(source, row):
    # A fixed cursor may retain a reference only when the replacement at that
    # same path is itself eligible for this gallery and readable right now.
    try:
        path = source.root / folders._relative(row['relative'], metadata=True)
        current = folders._walk(path, source=source)
        version = folders.version_for(current)
        folders._file(path, version, source=source)
        _readable(path, version)
        return version != row['version']
    except (CliError, OSError):
        return False


def _readable_page(page, sources, quick, replacements=None):
    # An immutable ordering is not permission to return cached prompts. Leave
    # holes in that ordering so a bad file cannot hide or repeat the next page.
    available = []
    for entry in page:
        row = entry[0]
        try:
            _, path, _ = folders._source_file(sources[row['scope']], row['relative'], row['version'], metadata=True)
            _readable(path, row['version'])
        except PermissionError:
            continue
        except (CliError, OSError) as exc:
            if isinstance(exc, CliError) and exc.code == 'source_stale':
                raise
            if quick:
                # Windows directory records omit link counts. Retry via an exact scan.
                return None
            if (replacements is not None and isinstance(exc, CliError) and exc.code == 'version_conflict'
                    and _replacement_readable(sources[row['scope']], row)):
                # Fixed pages retain their old identity, never its cached content.
                position = len(available) + len(replacements)
                replacements.append((position, dict(scope=row['scope'], relative=row['relative'],
                                                    version=row['version'], unavailable=True)))
            continue
        available.append(entry)
    return available


def listing(q, *, streaming=False, verify_hint=False):
    try:
        return _list_page(q, streaming=streaming, verify_hint=verify_hint)
    except folders.SnapshotExpired:
        # Reopen the catalog once. Parsing on the first attempt may already
        # have committed, so the retry must not consume a second index budget.
        return _list_page(dict(q, index_batch='0'), streaming=streaming, verify_hint=verify_hint)


def _list_page(q, *, streaming, verify_hint):
    from agentbridge.services import storage
    batch = min(number(q.get('index_batch', '64'), 0, 64), storage.budgets()['index_batch'])
    scope = q.get('scope', '')
    kind = q.get('kind', '')
    require(kind in ('', 'image', 'video', 'json'))
    image_pool = q.get('image_pool') == '1'
    folder = text(q.get('folder', ''), 2048)
    dates = _date_filter(q)
    family = q.get('family', '')
    tone = q.get('tone', '')
    require(tone in ('', 'gray', 'black', 'white', *_HUES))
    require(family in ('', 'NAI', 'NAI 4.5', 'NAI 5', 'Anima', 'MOSS', 'K2'))
    meta_only = q.get('meta') == '1'
    missing = q.get('missing', '')
    require(missing in ('', 'pending', 'unrecognized', 'positive'))
    rating = q.get('rating', '')
    require(rating in ('', '0', '1', '2', '3', '4', '5'))
    limit = number(q.get('limit', '48'), 1, 200)
    offset = number(q.get('offset', '0'), 0, 1000000)
    # Do not consume the pending view or move matches across a page boundary.
    if missing and (missing == 'pending' or offset) and 'index_batch' not in q:
        batch = 0
    term = text(q.get('q', ''), 256).strip().casefold()
    if rating and 'index_batch' not in q and not (term or family or meta_only or tone or missing
                                                   or q.get('lora') or 'members' in q):
        batch = 0
    excluded = _filter_tags(q.get('exclude_tag', ''))
    tag = _mark_filter(q, excluded)
    sort = q.get('sort', 'recent')
    require(sort in _SORTS)
    exact = q.get('file', '')
    require(isinstance(exact, str))
    favorite_only = q.get('fav') == '1'
    supplied_snapshot = q.get('snapshot', '')
    members = []
    if 'members' in q:
        try:
            names = json.loads(q['members'])
        except (ValueError, RecursionError):
            raise CliError('bad_param', '组合成员无效。') from None
        require(kind == 'image' and not q.get('lora') and isinstance(names, list) and 1 <= len(names) <= 32)
        members = sorted(text(name, 512, empty=False).casefold() for name in names)
    quick = os.name == 'nt' and not supplied_snapshot and q.get('refresh') != '1'
    with (folders.shelf_index(supplied_snapshot, scope, quick=quick) as (snapshot_id, index, sources),
          database(index.parent) as db):
        read_marks = bool(term or tag)
        marks, enabled = annotations() if read_marks else ({}, False)
        if excluded and not enabled:
            tag = _mark_filter(q, set())
        default = next(src for src in sources.values() if src.default)
        favorites = gallery.load_fav() if not scope or scope == default.scope else set()
        args = dict(snapshot=snapshot_id, scope=scope, kind=kind, tone=tone, file=exact, parser=PARSER_VERSION,
                    offset=offset, limit=limit, index_batch=batch, term=term, missing=missing, default_scope=default.scope,
                    lora=text(q.get('lora', ''), 512).casefold(), members=members)
        db.execute('ATTACH DATABASE ? AS catalog', (str(index),))
        db.create_function('output_star', 1, lambda rel: bool(favorites) and str(default.root / rel) in favorites)
        star = '''CASE WHEN i.scope=:default_scope THEN output_star(i.relative)
                  ELSE EXISTS(SELECT 1 FROM stars s WHERE s.scope=i.scope AND s.relative=i.relative) END'''
        # Drive rated searches from the sparse user selections. Unrated is the
        # complement and uses the ordered catalog with exact version probes.
        candidates = _RATED if rating and rating != '0' else _MEDIA
        if tone:
            candidates += ' LEFT JOIN tones t USING(scope,relative,version)'
        candidates += ' WHERE i.snapshot_id=:storage'
        if rating == '0':
            args['rating'] = rating
            candidates += """ AND i.kind!='json' AND NOT EXISTS (SELECT 1 FROM ratings r
                WHERE r.scope=i.scope AND r.relative=i.relative AND r.version=i.version)"""
        elif rating:
            candidates += " AND i.kind!='json' AND r.score>=:rating"
            args['rating'] = int(rating)
        if tone:
            candidates += " AND i.kind='image'"
        if dates:
            args['date_from'], args['date_to'] = dates
            # Match the calendar's local civil days, including daylight saving changes.
            candidates += " AND date(i.mtime, 'unixepoch', 'localtime') BETWEEN :date_from AND :date_to"
        children = []
        folder_media_count = 0
        if 'folder' in q and not exact and scope:
            args['prefix'] = folder + '/' if folder else ''
            candidates += ' AND substr(i.relative,1,length(:prefix))=:prefix'
            tail = 'substr(i.relative,length(:prefix)+1)'
            if not image_pool:
                # Direct files group under the empty child and count towards a folder move.
                sub = f"substr({tail},1,instr({tail},'/')-1)"
                children_query = (
                    f"SELECT {sub} AS child, COUNT(*), SUM(kind IN ('image','video')) "
                    "FROM catalog.gallery_files i WHERE snapshot_id=:snapshot AND scope=:scope "
                    "AND substr(relative,1,length(:prefix))=:prefix GROUP BY child ORDER BY child COLLATE NOCASE")
                for child, count, media_count in db.execute(children_query, args):
                    folder_media_count += media_count
                    if child:
                        children.append(dict(name=child, count=count))
            if not (dates or term or tag or favorite_only or family or meta_only or kind or tone or missing or rating):
                candidates += f" AND instr({tail},'/')=0"
        if kind:
            candidates += ' AND i.kind=:kind'
        # Narrow the existing folder scope only after deciding direct vs recursive.
        if image_pool:
            candidates += " AND i.kind='image'"
        if exact:
            candidates += ' AND i.relative=:file'
        if favorite_only:
            candidates += ' AND ' + star
        if tag:
            db.create_function('marked', 2, lambda src, rel: tag(marks.get(note_key(src, rel), {})))
            candidates += ' AND marked(i.scope,i.relative)'
        args['sort'] = sort
        args['simple'] = kind != 'json' and not (
            tone or dates or 'prefix' in args or image_pool or exact or favorite_only or tag or term or
            args['lora'] or members or family or meta_only or rating not in ('', '0'))
        if sort in ('name', 'reverse'):
            db.create_function('filename', 1, lambda rel: rel.rsplit('/', 1)[-1])

        # Sampling must not change the matches between counting and picking.
        if not image_pool:
            _enrich(db, candidates, args, sources)
        with sqlite_util.read_tx(db):
            candidates = _page_source(db, candidates, args)
            page, count, pending = _read_page(db, candidates, args, star, marks, family, meta_only)
            stamp = db.execute('SELECT output_signature FROM catalog.gallery_snapshots WHERE snapshot_id=?',
                               (snapshot_id,)).fetchone()
            if not stamp:
                raise CliError('stale', '图库快照已过期，请刷新。')
        next_offset = offset + len(page)
        replacements = [] if supplied_snapshot and not streaming and not image_pool else None
        page = _readable_page(page, sources, quick or verify_hint, replacements)
        if page is not None and not read_marks:
            marks, enabled = annotations([note_key(row['scope'], row['relative']) for row, *_ in page])
    if page is None:
        if verify_hint:
            raise CliError('stale', '文件已变化，请刷新图库。')
        return _list_page(dict(q, refresh='1', index_batch='0'), streaming=streaming, verify_hint=False)
    _resolve_workflows(auto for _, _, auto, _ in page)
    items = [_decorate(row, sources[row['scope']].default, fav, marks, auto, manual)
             for row, fav, auto, manual in page]
    if members:
        for item, (_, _, auto, _) in zip(items, page):
            item['loras'] = [dict(row, name=metadata._basename(row['name'])) for row in auto['loras']]
    result = dict(items=items, count=count, offset=offset, more=next_offset < count,
                  pending=pending, annotations=enabled, snapshot=snapshot_id, folders=children,
                  folder_media_count=folder_media_count, output_revision=stamp[0])
    if next_offset != offset + len(items):
        result.update(next_offset=next_offset, unavailable=next_offset - offset - len(items))
    if q.get('stacks') == '1' and not image_pool:
        try:
            _attach_batches(items, default.scope)
        except CliError as exc:
            if exc.code not in ('ledger_error', 'ledger_version'):
                raise
            result['stack_warning'] = '批次账本暂不可用，本页图片单独显示。'
    if replacements:
        for position, reference in replacements:
            items.insert(position, reference)
    return result


def detail(q):
    keys = identity(q)
    with folders._store() as (catalog, home):
        source, path, st = folders._target(catalog, home, *keys, metadata=True)
        _readable(path, keys[2])
        row = folders._row(*keys, st.st_size, st.st_mtime)
        with database(home) as db:
            cached = _cached(db, keys)
            _attach_ratings(db, [row])
            previous = cached['auto'] if cached else None
            auto = None
            pending = not previous or cached['parser'] != PARSER_VERSION
            if pending:
                auto = _parse(path, keys[2], previous)
                if auto is not None:
                    _cache_metadata(db, [(keys, auto)])
                    pending = False
            if auto is None:
                auto = _json_object(previous, {})
            manual = _json_object(cached['manual'], {}) if cached else {}
            if source.default:
                fav = str(path) in gallery.load_fav()
            else:
                fav = bool(db.execute('SELECT 1 FROM stars WHERE scope=? AND relative=?', keys[:2]).fetchone())
        marks, enabled = annotations(note_key(*keys[:2]))
        if config.state_dir('gallery') != home or folders._target(catalog, home, *keys, metadata=True)[0] != source:
            raise CliError('stale_root', '目录已切换。')
    row.update(_metadata_state(auto, manual, pending))
    _resolve_workflows([auto])
    return dict(_decorate(row, source.default, fav, marks, auto, manual, full=True), annotations=enabled)


def _prompt_updates(body, *, inherit=False):
    updates = {name: body[name] for name in ('positive', 'negative') if name in body}
    require(updates, '请提供要补录的提示词。')
    for value in updates.values():
        if value is not None or not inherit:
            text(value, MAX_PROMPT_CHARS)
    return updates


def _save_manual(keys, updates):
    with database() as db, sqlite_util.immediate_tx(db):
        cached = _cached(db, keys)
        manual = _json_object(cached['manual'], {}) if cached and cached['manual'] else {}
        for name, value in updates.items():
            if value is None:
                manual.pop(name, None)
            else:
                manual[name] = value
        folders.resolve(*keys)
        db.execute('''INSERT INTO media(scope,relative,version,manual) VALUES(?,?,?,?)
            ON CONFLICT(scope,relative,version) DO UPDATE SET manual=excluded.manual''',
            (*keys, json.dumps(manual, ensure_ascii=False)))


def edit(body):
    with _WRITE:
        _save_manual(identity(body), _prompt_updates(body, inherit=True))
    return detail(body)


def change_source(body):
    with _WRITE:
        if body.get('action') == 'add':
            added = folders.add_source(text(body.get('path'), 4096, empty=False))
            return {'scope': added['scope'], 'items': folders.sources()}
        elif body.get('action') == 'rename':
            folders.rename_source(text(body.get('scope'), 128, empty=False), text(body.get('label'), 80, empty=False))
            return {'scope': body['scope'], 'items': folders.sources()}
        elif body.get('action') == 'remove':
            folders.remove_source(text(body.get('scope'), 128, empty=False))
        else:
            raise CliError('bad_param', '请选择添加或移除目录。')
    return {'items': folders.sources()}


def _rate_batch(items, instance, rating):
    # A single write transaction per selection, with per-file access checks
    # before taking the shelf writer. Never read pixels to record a score.
    results, valid = [], []
    with _WRITE, folders._store() as (catalog, home):
        sources = folders._catalog(catalog)
        checked = {}
        for item in items:
            try:
                keys = identity(item)
                require(set(item) == {'scope', 'relative', 'version'}, '请选择原版本的图库作品。')
                scope, relative, version = keys
                if scope not in checked:
                    checked[scope] = folders._validate(folders._lookup(sources, scope), sources, home)
                _, path, _ = folders._source_file(checked[scope], relative, version)
                _readable(path, version)
            except CliError as exc:
                results.append(dict(ok=False, code=exc.code, error=exc.message))
            except OSError:
                results.append(dict(ok=False, code='io_error', error='文件不可用，请刷新并检查目录权限。'))
            else:
                valid.append(keys)
                results.append(dict(ok=True, rating=rating))
        if valid:
            with database(home) as db, sqlite_util.immediate_tx(db):
                if rating:
                    db.executemany('INSERT OR REPLACE INTO ratings VALUES(?,?,?,?)',
                                   ((*keys, rating) for keys in valid))
                else:
                    db.executemany('DELETE FROM ratings WHERE scope=? AND relative=? AND version=?', valid)
                if folders._catalog(catalog) != sources:
                    raise CliError('source_stale', '来源目录已变化，请刷新图库。')
                cfg = config.load()
                if cfg['active_instance'] != instance or config.state_root(cfg=cfg) / 'gallery' != home:
                    raise CliError('stale_root', '实例已切换，请刷新图库。')
    return dict(results=results, success=len(valid), failed=len(items) - len(valid))


def _change_one(action, body, item):
    keys = identity(item)
    if action == 'restore':
        home = folders._home()
        new = folders.restore(text(item.get('trash_id'), 128, empty=False), *keys)
        if new['version'] != keys[2]:
            with database(home) as db, sqlite_util.immediate_tx(db):
                db.execute('''INSERT OR IGNORE INTO media(scope,relative,version,manual)
                              SELECT scope,relative,?,manual FROM media WHERE scope=? AND relative=? AND version=?''',
                           (new['version'], *keys))
                db.execute('''INSERT OR IGNORE INTO ratings(scope,relative,version,score)
                              SELECT scope,relative,?,score FROM ratings WHERE scope=? AND relative=? AND version=?''',
                           (new['version'], *keys))
        return {}
    if action == 'recycle':
        return {'trash_id': folders.recycle(*keys)['trash_id']}
    if action == 'prompts':
        require(set(item) == {'scope', 'relative', 'version'}, '请选择原版本的图库作品。')
        _save_manual(keys, body)
        return {}
    path = folders.resolve(*keys)
    if action == 'favorite':
        enabled = body.get('enabled')
        require(type(enabled) is bool)
        source = _sources().get(keys[0])
        require(source, '目录已移除，请刷新。')
        if source['default']:
            if keys[0] != output_scope(config.output_dir()):
                raise CliError('stale_root', '输出目录已更换。')
            # Reuse the CLI's single writer rather than maintaining a second default favorite set.
            folders.resolve(*keys)
            gallery.set_favorite(str(path), enabled)
        else:
            with database() as db:
                folders.resolve(*keys)
                db.execute('INSERT OR IGNORE INTO stars VALUES (?,?)' if enabled else
                           'DELETE FROM stars WHERE scope=? AND relative=?', keys[:2])
        return {'favorite': enabled}
    tags = body.get('tags')
    require(isinstance(tags, list) and len(tags) <= 16)
    tags = list(dict.fromkeys(text(t, 40, empty=False).strip() for t in tags))
    require(all(tags))
    mode = body.get('mode', 'add')
    require(mode in ('add', 'remove', 'set'))
    ident = note_key(*keys[:2])
    marks, enabled = annotations(ident)
    require(enabled, '请先启用收藏与标记插件。')
    current = marks.get(ident, {}).get('tags', [])
    if mode == 'add':
        tags = list(dict.fromkeys(current + tags))
    if mode == 'remove':
        tags = [item for item in current if item not in tags]
    folders.resolve(*keys)
    result = notes_call('update', dict(type='gallery', id=ident, tags=tags))
    return {'tags': result['tags']}


def batch(body):
    action, items = body.get('action'), body.get('items')
    require(action in ('favorite', 'recycle', 'restore', 'tags', 'prompts', 'rate'))
    require(isinstance(items, list) and 1 <= len(items) <= 100, '一次请选择 1 到 100 个文件。')
    if action == 'prompts':
        require(set(body) <= {'action', 'items', 'positive', 'negative'})
        body = _prompt_updates(body)
    if action == 'rate':
        require(set(body) == {'action', 'items', 'rating', 'instance'})
        require(type(body['rating']) is int and 0 <= body['rating'] <= 5, '评分必须为 1 到 5 分，0 表示清除。')
        require(isinstance(body['instance'], str) and body['instance'])
        if config.load()['active_instance'] != body['instance']:
            raise CliError('stale_root', '实例已切换，请刷新图库。')
        return _rate_batch(items, body['instance'], body['rating'])
    results = []
    for item in items:
        try:
            with _WRITE:
                results.append(dict(ok=True, **_change_one(action, body, item)))
        except CliError as exc:
            results.append(dict(ok=False, code=exc.code, error=exc.message))
        except (OSError, sqlite3.Error, UnicodeError):
            results.append(dict(ok=False, code='io_error', error='文件或索引不可用，请刷新并检查目录权限。'))
    count = sum(r['ok'] for r in results)
    return dict(results=results, success=count, failed=len(results) - count)


def _small_image(path, version, edge, *, optional=False):
    from PIL import Image, ImageOps
    with path.open('rb') as fh:
        require(folders.version_for(os.fstat(fh.fileno())) == version, '文件已更新，请刷新。')
        try:
            with Image.open(fh) as im:
                if im.width * im.height > 48000000:
                    if optional:
                        return None
                    raise CliError('bad_param', '图片过大，请查看原图。')
                im.thumbnail((edge, edge))
                return ImageOps.exif_transpose(im).convert('RGBA')
        except (OSError, Image.DecompressionBombError, ValueError) as exc:
            if isinstance(exc, PermissionError) or isinstance(exc, OSError) and exc.errno is not None:
                raise
            if optional:
                return None
            raise CliError('image_missing', '无法解码这张图片。') from None


_HUES = {'red': 15, 'orange': 45, 'yellow': 70, 'green': 165, 'cyan': 195,
         'blue': 255, 'purple': 295, 'pink': 345}


def _image_tone(path, version):
    # Only a tone query decodes pixels. Bucket by coverage so complementary colors don't average to gray.
    import colorsys
    with preview_cache.DECODERS:
        sample = _small_image(path, version, 32, optional=True)
    folders._file(path, version)
    counts = Counter()
    pixels = sample.getcolors(1024) if sample is not None else ()
    for count, (red, green, blue, alpha) in pixels:
        if not alpha:
            continue
        hue, saturation, brightness = colorsys.rgb_to_hsv(red, green, blue)
        if brightness < 40:
            tone = 'black'
        elif saturation < .15:
            tone = 'white' if brightness >= 222 else 'gray'
        else:
            tone = next((name for name, end in _HUES.items() if hue * 360 < end), 'red')
        counts[tone] += count * alpha
    return counts.most_common(1)[0][0] if counts else 'none'


def _make_webp(path, version, edge, check):
    from PIL import WebPImagePlugin  # noqa: F401
    out = io.BytesIO()
    try:
        with _small_image(path, version, edge) as image:
            check()
            image.save(out, format='WEBP', quality=82)
    except (OSError, ValueError):
        raise CliError('image_missing', '无法生成这张图片的缩略图。') from None
    return out.getvalue()


def _readable(path, version):
    # Opening without reading pixels rechecks read access even on a disk cache hit.
    with path.open('rb') as stream:
        st = os.fstat(stream.fileno())
        if not folders._regular(st) or folders.version_for(st) != version:
            raise CliError('version_conflict', '文件已变化，请刷新图库。')


def _previews(home, *, check=None):
    def rebuildable(scope, relative, version):
        try:
            path = folders.resolve(scope, relative, version)
            _readable(path, version)
        except OSError:
            return False  # A locked or unreadable original cannot regenerate a preview.
        except CliError as exc:
            if exc.code not in ('not_found', 'version_conflict', 'source_stale', 'source_unavailable',
                                'source_overlap', 'path_denied', 'io_error'):
                raise
            return False
        return path.suffix.lower() in gallery.IMG_EXT and config.state_dir('gallery') == home

    return preview_cache.PreviewCache(home / 'previews.sqlite3', rebuildable, category='gallery', check=check)


def preview_usage():
    return _previews(folders._home()).usage()


def clear_previews():
    return _previews(folders._home()).clear()


def lora_info(body):
    """Resolve one lightbox stack in one scan. Never guess between same-name files."""
    from agentbridge.services import lora

    names = body.get('names')
    require(isinstance(names, list) and 1 <= len(names) <= 256)
    require(all(isinstance(name, str) and 0 < len(name) <= 512 for name in names))
    items = {entry['rel'].replace('\\', '/'): entry for entry in lora.scan_loras()
             if lora.relative_lora(entry.get('rel'))}
    index = lora.LoraIndex(items)
    result = []
    for name in names:
        matches = index.matches(name, allow_relocated=False)
        if len(matches) != 1:
            result.append({'warning': '存在同名模型' if matches else '本机未找到'})
            continue
        rel = matches[0]
        entry = items[rel]
        if not entry.get('model_name') and entry.get('path'):
            entry['model_name'] = lora._read_meta(Path(entry['path']), suffixes=('.metadata.json',))['model_name']
        result.append(dict(rel=rel, name=entry['name'], preview=entry.get('preview'),
                           model_name=entry.get('model_name')))
    return {'items': result}


def _check_thumbnail_request():
    if plugins.browser_session_revoked():
        raise CliError('unauthorized', '预览请求已结束或登录已失效。')


def thumbnail_check(body):
    # Reuse only compressed previews already held by this page. Each item must
    # still pass the same source, version and read checks as a fresh GET.
    items = body.get('items')
    require(isinstance(items, list) and 1 <= len(items) <= 8)
    keys = [identity(item) for item in items]
    require(all(Path(relative).suffix.lower() in gallery.IMG_EXT for _, relative, _ in keys))
    readable = []
    _check_thumbnail_request()
    with folders._store() as (db, home):
        revision = folders._revision(db)
        catalog = folders._catalog(db)
        sources = {}
        for scope, relative, version in keys:
            _check_thumbnail_request()
            try:
                if scope not in sources:
                    sources[scope] = folders._validate(folders._lookup(catalog, scope), catalog, home)
                _, path, _ = folders._source_file(sources[scope], relative, version)
                _readable(path, version)
            except (CliError, OSError):
                readable.append(False)
            else:
                readable.append(True)
        if (folders._revision(db) != revision or folders._catalog(db) != catalog or
                config.state_dir('gallery') != home):
            raise CliError('stale_root', '目录已切换。')
    _check_thumbnail_request()
    return dict(readable=readable)


def thumbnail(q):
    _check_thumbnail_request()
    keys = identity(q)
    edge = preview_cache.edge(q['size']) if 'size' in q else 420
    home = folders._home()
    require(Path(keys[1]).suffix.lower() in gallery.IMG_EXT)
    cache = _previews(home, check=_check_thumbnail_request)
    key = (*keys, edge)

    def check():
        cache.check_needed(key)

    def create():
        path = folders.resolve(*keys)
        check()
        blob = _make_webp(path, keys[2], edge, check)
        check()
        folders._file(path, keys[2])
        if folders._home() != home:
            raise CliError('stale_root', '目录已切换。')
        return blob

    blob = cache.fetch(key, create)
    # Recheck even a hit after any wait for concurrent decoders or cleanup.
    _check_thumbnail_request()
    _readable(folders.resolve(*keys), keys[2])
    if config.state_dir('gallery') != home:
        raise CliError('stale_root', '目录已切换。')
    _check_thumbnail_request()
    return 200, {'Content-Type': 'image/webp', 'Cache-Control': 'private, no-cache'}, blob


def register(ctx):
    from . import sharing
    ctx.gallery_resolve = sharing.resolve
    ctx.gallery_version = folders.version_for
    from . import reroll
    reroll.register(ctx)

    def mount(method, name, fn):
        def call(query, body=None):
            if ctx.current_role() != 'admin' or not ctx.current_remote() or not ctx.is_loopback():
                raise CliError('forbidden', '请使用本机管理员面板。')
            data = params(query) if method == 'GET' else body
            require(isinstance(data, dict))
            try:
                return fn(data)
            except (OSError, sqlite3.Error, UnicodeError):
                raise CliError('gallery_io', '目录或索引暂不可用，请检查文件与目录权限。') from None
        call.local_browser_only = True
        if name in ('storage', 'watch'):
            call.no_store = True
        if name in ('watch', 'recent', 'thumb-check'):
            call.browser_session_only = True
        if name in ('thumb', 'thumb-check'):
            call.cancel_on_disconnect = True
            call.recheck_admin = name == 'thumb'
        if name == 'recent':
            call.stream_json = True
        ctx.register_route(method, '/api/gallery/' + name, call)

    def trash(q):
        rows = folders.trash(q.get('scope', ''))
        return {'items': rows, 'count': len(rows)}

    def semantic(body):
        from .semantic import execute
        return execute(body)

    def usage(query):
        from .storage import overview
        return overview(query)

    def manage(body):
        from .storage import execute
        return execute(body)

    watches = None
    watch_lock = threading.Lock()
    retired = False

    def stop_watches():
        nonlocal retired
        from .watch import index_watches
        index_watches.retire()
        with watch_lock:
            retired = True
            if watches:
                watches.retire()

    ctx.register_retire(stop_watches)

    streams = ctx.shared_limiter(2)

    def recent(body):
        from .recent import open_stream
        return open_stream(body, streams, lambda: retired)

    def watch(body):
        nonlocal watches
        with watch_lock:
            if retired:
                raise CliError('unavailable', '图库已停用，请刷新。')
            if watches is None:
                from .watch import OutputWatches
                watches = OutputWatches()
        return watches.execute(body)

    ctx.register_static('/plugin/gallery')
    ctx.register_panel(dict(id='gallery', title='空间管理', order=90))
    mount('GET', 'storage', usage)
    mount('POST', 'storage', manage)
    mount('POST', 'watch', watch)

    mount('POST', 'semantic', semantic)
    mount('GET', 'copies', sharing.listing)
    mount('POST', 'copies', sharing.write)
    mount('GET', 'sources', lambda q: {'items': folders.sources(), 'recent_stream': 1,
                                       'instance': config.load()['active_instance']})
    mount('POST', 'recent', recent)
    mount('GET', 'list', listing)
    mount('GET', 'calendar', calendar)
    mount('GET', 'detail', detail)
    mount('POST', 'lora-info', lora_info)
    mount('GET', 'thumb', thumbnail)
    mount('POST', 'thumb-check', thumbnail_check)
    mount('GET', 'trash', trash)
    mount('POST', 'source', change_source)
    mount('POST', 'edit', edit)
    mount('POST', 'batch', batch)
