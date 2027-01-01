"""Optional local vLLM pooling endpoint. Only derived image vectors are indexed."""
from array import array
import base64
import heapq
import http.client
import io
import json
import math
import operator
import threading
import time

from agentbridge import sqlite_util
from agentbridge.output import CliError
from . import folders, shelf
from .shelf import require, text

_BUILD = threading.Lock()
_SCHEMA = '''CREATE TABLE IF NOT EXISTS image_vectors(
    space TEXT, scope TEXT, relative TEXT, version TEXT, vector BLOB NOT NULL,
    PRIMARY KEY(space,scope,relative))'''
_JOIN = ''' FROM catalog.gallery_files i LEFT JOIN image_vectors v
    ON v.space=:space AND v.scope=i.scope AND v.relative=i.relative AND v.version=i.version
    LEFT JOIN media m ON m.scope=i.scope AND m.relative=i.relative AND m.version=i.version
    WHERE i.snapshot_id=:snapshot AND i.kind='image' '''


def _embed(port, model, *, query='', image=None):
    payload = dict(model=model, encoding_format='float')
    if image:
        url = 'data:image/webp;base64,' + base64.b64encode(image).decode('ascii')
        payload['messages'] = [dict(role='user', content=[dict(type='image_url', image_url=dict(url=url))])]
    else:
        payload['input'] = query
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=20)
    try:
        connection.request('POST', '/v1/embeddings', json.dumps(payload), {'Content-Type':'application/json'})
        with connection.getresponse() as reply:
            require(reply.status == 200, f'本机向量服务返回 HTTP {reply.status}，请核对端口、模型及图文嵌入支持')
            raw = reply.read(524289)
            if len(raw) > 524288:
                raise ValueError
            data = json.loads(raw)['data']
            values = data[0]['embedding']
            if (len(data) != 1 or not isinstance(values, list) or not 2 <= len(values) <= 8192
                    or not all(type(x) in (int, float) for x in values)):
                raise ValueError
            length = math.hypot(*values)
            if not length or not math.isfinite(length):
                raise ValueError
            return array('f', (v / length for v in values))
    except (OSError, http.client.HTTPException):
        raise CliError('gallery_io', '无法连接本机向量服务，请核对端口及服务状态') from None
    except (KeyError, IndexError, TypeError, ValueError, OverflowError, RecursionError):
        raise CliError('bad_param', '向量服务返回无效，请核对多模态模型与协议') from None
    finally:
        connection.close()


def _reference(encoded):
    from PIL import Image
    try:
        raw = base64.b64decode(text(encoded, 1048576, empty=False), validate=True)
        with Image.open(io.BytesIO(raw), formats=['PNG']) as image:
            require(max(image.size) <= 420, '参考图缩略图过大')
            out = io.BytesIO()
            image.convert('RGBA').save(out, 'WEBP', quality=82)
            return out.getvalue()
    except (OSError, ValueError, Image.DecompressionBombError):
        raise CliError('bad_param', '请重新选择有效的参考图') from None


def _index(db, args, port, model, body):
    # Continue from the last visited file; a fresh pass skips previous generations via the join.
    args.update(scope='', relative='')
    if body.get('after'):
        require(body.get('snapshot'))
        args['scope'], args['relative'], _ = shelf.identity(body['after'])
    rows = db.execute('SELECT i.scope,i.relative,i.version,m.auto,m.parser,v.version IS NULL AS missing' + _JOIN + '''
        AND (i.scope,i.relative) > (:scope,:relative) AND (v.version IS NULL OR ''' + shelf._PENDING + ''')
        ORDER BY i.scope,i.relative LIMIT 5''', args).fetchall()
    deadline = time.monotonic() + 10
    failed = []
    after = None
    visited = added = 0
    for visited, row in enumerate(rows[:4], 1):
        key = row[:3]
        after = dict(zip(('scope','relative','version'), key))
        try:
            if row['parser'] != shelf.PARSER_VERSION or not row['auto']:
                auto = shelf._parse(folders.resolve(*key), key[2], row['auto'])
                if auto is not None:
                    shelf._cache_metadata(db, [(key, auto)], snapshot=args['snapshot'])
            if row['missing']:
                blob = shelf.thumbnail(after)[2]
                embedding = _embed(port, model, image=blob)
                folders.resolve(*key)
                with sqlite_util.immediate_tx(db):
                    shelf._check_index(db, args['snapshot'])
                    _check_size(db, args, embedding)
                    db.execute('INSERT OR REPLACE INTO image_vectors VALUES(?,?,?,?,?)',
                               (args['space'], *key, embedding.tobytes()))
                added += 1
        except CliError as exc:
            if exc.code != 'image_missing':
                raise
            failed.append(row['relative'])
        if time.monotonic() >= deadline:
            break
    # Count only at the boundaries, keeping continuation work proportional to the batch.
    more = visited < len(rows)
    result = dict(after=after, more=more, added=added, failed=failed, snapshot=args['snapshot'])
    if not more or not body.get('after') or args['snapshot'] != body.get('snapshot'):
        result['total'], result['ready'] = db.execute('SELECT count(*), count(v.version)' + _JOIN, args).fetchone()
    return result


def _check_size(db, args, vector):
    size = db.execute('SELECT length(vector) FROM image_vectors WHERE space=:space LIMIT 1', args).fetchone()
    require(not size or size[0] == len(vector) * vector.itemsize, '模型向量维度已变化，请换模型名或清除全部目录的旧向量')


def _search(db, args, port, model, body):
    query = text(body.get('query',''), 512).strip()
    keyword = text(body.get('filter',''), 256).strip().casefold()
    require(bool(query) != bool(body.get('image')), '请输入描述或选择一张参考图')
    image = _reference(body['image']) if body.get('image') else None
    if not db.execute('SELECT 1 FROM image_vectors WHERE space=:space LIMIT 1', args).fetchone():
        return dict(items=[], ready=0)
    vector = _embed(port, model, query=query, image=image)
    _check_size(db, args, vector)
    marks, _ = shelf.annotations() if keyword else ({}, False)
    sql = 'SELECT i.*,v.vector' + (',m.auto,m.manual' if keyword else '') + _JOIN + ' AND v.vector IS NOT NULL'
    best = []
    ready = 0
    for row in db.execute(sql, args):
        ready += 1
        if keyword:
            mark = marks.get(shelf.note_key(row['scope'], row['relative']), {})
            auto = shelf._json_object(row['auto'], {})
            manual = shelf._json_object(row['manual'], {})
            words = [*mark.get('tags', []), manual.get('positive', auto.get('positive', '')),
                     manual.get('negative', auto.get('negative', ''))]
            if not any(keyword in word.casefold() for word in words):
                continue
        embedding = memoryview(row['vector']).cast('f')
        require(len(vector) == len(embedding), '向量维度不一致，请清除并重建索引')
        score = sum(map(operator.mul, vector, embedding))
        if len(best) < 32 or score > best[0][0]:
            candidate = (score, ready, folders._snapshot_row(row))
            if len(best) < 32:
                heapq.heappush(best, candidate)
            else:
                heapq.heapreplace(best, candidate)
    shelf._attach_ratings(db, (row for _, _, row in best))
    items = []
    for score, _, row in sorted(best, reverse=True):
        item = shelf._decorate(row, False, False, marks, {}, {})
        items.append(dict(item, score=round(score, 4)))
    return dict(items=items, ready=ready)


def execute(body):
    scope = text(body.get('scope', ''), 128)
    port = body.get('port')
    model = text(body.get('model'), 180, empty=False).strip()
    require(type(port) is int and 1 <= port <= 65535 and model, '请输入本机端口和多模态模型名')
    action = body.get('action')
    snapshot = text(body.get('snapshot', ''), 32) if action == 'index' else ''
    with folders.shelf_index(snapshot, scope, min_ttl=40) as (key, index, _), shelf.database(index.parent) as db:
        shelf._ensure_schema(db, index.parent / 'shelf.sqlite3', 'gallery.semantic.v1', (_SCHEMA,))
        args = dict(space=f'{port}/{model}', snapshot=key, parser=shelf.PARSER_VERSION)
        db.execute('ATTACH DATABASE ? AS catalog', (str(index),))
        if action == 'search':
            return _search(db, args, port, model, body)
        require(action in ('index', 'clear'))
        require(_BUILD.acquire(blocking=False), '正在构建索引，请稍后继续')
        try:
            if action == 'clear':
                require(body.get('confirm') is True, '请确认清除向量索引')
                with sqlite_util.immediate_tx(db):
                    db.execute("DELETE FROM image_vectors WHERE space=:space AND (:scope='' OR scope=:scope)",
                               dict(args, scope=scope))
                return dict(cleared=True)
            return _index(db, args, port, model, body)
        finally:
            _BUILD.release()
