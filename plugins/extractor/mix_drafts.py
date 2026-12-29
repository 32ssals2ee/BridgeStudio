"""仅保存用户明确选定的生成预览。与历史日志、短期票据和队列分开存储。"""
from contextlib import closing
import hashlib
import json
import secrets
import sqlite3
import time

from agentbridge.output import CliError


def _encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()


def _checksum(raw):
    return hashlib.sha256(raw).hexdigest()


def store(path, target, action, *, key=None, snapshot=None):
    owner = _checksum(_encode(target))
    try:
        with closing(sqlite3.connect(path, timeout=3)) as db, db:
            db.execute('''CREATE TABLE IF NOT EXISTS drafts (
                id TEXT PRIMARY KEY, owner TEXT, created INTEGER, workflow TEXT, source TEXT,
                count INTEGER, payload BLOB, checksum TEXT)''')
            if action == 'save':
                raw = _encode(snapshot)
                if len(raw) > 3 * 1024 * 1024:
                    raise CliError('bad_param', '草稿超过 3 MiB，请减少张数')
                db.execute('BEGIN IMMEDIATE')
                if db.execute('SELECT COUNT(*) FROM drafts WHERE owner=?', (owner,)).fetchone()[0] >= 32:
                    raise CliError('bad_param', '已有 32 份批次草稿，请先删除不再需要的草稿')
                key = secrets.token_hex(16)
                opts = snapshot['options']
                db.execute('INSERT INTO drafts VALUES (?,?,?,?,?,?,?,?)',
                           (key, owner, int(time.time()), opts['workflow'], opts['source'],
                            len(snapshot['draws']), raw, _checksum(raw)))
                return dict(id=key)
            if action == 'list':
                rows = db.execute('''SELECT id,created,workflow,source,count FROM drafts WHERE owner=?
                                     ORDER BY created DESC, rowid DESC LIMIT 32''', (owner,))
                return dict(items=[dict(zip(('id', 'created', 'workflow', 'source', 'count'), row)) for row in rows])
            if action == 'remove':
                result = db.execute('DELETE FROM drafts WHERE id=? AND owner=?', (key, owner))
                if result.rowcount:
                    return dict(removed=True)
            else:
                row = db.execute('SELECT payload,checksum FROM drafts WHERE id=? AND owner=?', (key, owner)).fetchone()
                if row:
                    raw, checksum = row
                    if not isinstance(raw, bytes) or _checksum(raw) != checksum:
                        raise CliError('stale_preview', '草稿校验失败，请重新预览')
                    return json.loads(raw)
            raise CliError('not_found', '草稿已移除或当前实例不匹配')
    except (OSError, sqlite3.Error, ValueError, RecursionError) as exc:
        raise CliError('draft_unavailable', '批次草稿读写失败，请检查本机存储') from exc
