"""分类提示词片段的本机存储与检索。"""
from __future__ import annotations

import sqlite3
from threading import RLock
from contextlib import closing
from pathlib import Path

from agentbridge.output import CliError
from .intake_core import api

_CATEGORIES = ('光影', '服装', '表情', '构图')
_MAX_TEXT = 4096
_DB_LOCK = RLock()


def _db_path() -> Path:
    return api.state_dir() / 'prompt-fragments.sqlite3'


def _connect() -> sqlite3.Connection:
    path = _db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=15)
    db.row_factory = sqlite3.Row
    db.execute('''CREATE TABLE IF NOT EXISTS prompt_fragments (
        id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, category TEXT NOT NULL,
        text TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(scope, category, text))''')
    db.execute('CREATE INDEX IF NOT EXISTS prompt_fragments_scope_category ON prompt_fragments(scope, category, id DESC)')
    return db


def _scope() -> str:
    index = api.resources.open_index()
    return api.resources.index_scope(index.database)


def _text(value) -> str:
    if not isinstance(value, str):
        raise CliError('bad_param', '片段必须是文本。')
    if not value or not value.strip() or len(value) > _MAX_TEXT or '\x00' in value:
        raise CliError('bad_param', '片段不能为空，且不得超过 4096 个字符。')
    return value


def _category(value) -> str:
    if value not in _CATEGORIES:
        raise CliError('bad_param', '请选择光影、服装、表情或构图分类。')
    return value


def search(query):
    q = query.get('q', '') if isinstance(query, dict) else ''
    category = query.get('category', '') if isinstance(query, dict) else ''
    try:
        offset, limit = int(query.get('offset', 0)), int(query.get('limit', 24))
    except (TypeError, ValueError):
        raise CliError('bad_param', '分页参数无效。')
    if offset < 0 or not 1 <= limit <= 48:
        raise CliError('bad_param', '分页参数无效。')
    if category and category not in _CATEGORIES:
        raise CliError('bad_param', '分类无效。')
    if not isinstance(q, str) or len(q) > 256:
        raise CliError('bad_param', '搜索词无效。')
    scope = _scope()
    if 'scope' in query and query.get('scope') != scope:
        raise CliError('not_found', '提示词片段库已切换，请刷新。')
    where = ['scope=?']
    args = [scope]
    if category:
        where.append('category=?'); args.append(category)
    if q.strip():
        needle = q.strip().replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
        where.append("text LIKE ? ESCAPE '\\\'"); args.append('%' + needle + '%')
    clause = ' AND '.join(where)
    with closing(_connect()) as db:
        total = db.execute('SELECT COUNT(*) FROM prompt_fragments WHERE ' + clause, args).fetchone()[0]
        rows = db.execute('SELECT id, category, text, created_at FROM prompt_fragments WHERE ' + clause +
                          ' ORDER BY id DESC LIMIT ? OFFSET ?', args + [limit, offset]).fetchall()
    return {'items': [dict(row) for row in rows], 'total': total, 'scope': scope, 'categories': list(_CATEGORIES)}


def save(body):
    if not isinstance(body, dict):
        raise CliError('bad_param', '缺少片段数据。')
    scope = _scope()
    if body.get('scope') != scope:
        raise CliError('not_found', '提示词片段库已切换，请刷新。')
    category, text = _category(body.get('category')), _text(body.get('text'))
    with _DB_LOCK, closing(_connect()) as db:
        db.execute('BEGIN IMMEDIATE')
        row = db.execute('SELECT id, category, text, created_at FROM prompt_fragments WHERE scope=? AND category=? AND text=?',
                         (scope, category, text)).fetchone()
        created = False
        if row is None:
            try:
                db.execute('INSERT INTO prompt_fragments(scope, category, text) VALUES(?,?,?)', (scope, category, text))
                created = True
            except sqlite3.IntegrityError:
                created = False
            row = db.execute('SELECT id, category, text, created_at FROM prompt_fragments WHERE scope=? AND category=? AND text=?',
                             (scope, category, text)).fetchone()
        db.commit()
    return {'item': dict(row), 'created': created, 'scope': scope}


def register(ctx, local):
    ctx.register_route('GET', '/api/intake/prompts/fragments', local(lambda query: search(query)))
    ctx.register_route('POST', '/api/intake/prompts/fragments', local(lambda query, body: search(body)))
    ctx.register_route('POST', '/api/intake/prompts/fragments/save', local(lambda query, body: save(body)))
