"""本机创作草稿。内容是各工作流的完整快照，读取不依赖当前实例或素材来源。"""
from contextlib import closing, contextmanager
import json
import sqlite3

from .. import config, plugins, registry, sqlite_util
from ..output import CliError, E_BAD_PARAM, E_TOO_LARGE
from . import run_api

FORMAT_VERSION = 1


def _authorize():
    if not plugins.is_local_admin_context() or not plugins.can_write():
        raise CliError('forbidden', '创作草稿仅限本机管理员使用')


def _identifier(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 200 or value.strip() != value or not value.isprintable():
        raise CliError(E_BAD_PARAM, '草稿标识无效', '请检查 draft_id')
    return value


def _check(document, *, min_revision=0):
    if not isinstance(document, dict):
        raise CliError(E_BAD_PARAM, '请提供草稿对象')
    version = document.get('format_version')
    if type(version) is not int or version < 1:
        raise CliError(E_BAD_PARAM, '草稿格式版本无效')
    if version != FORMAT_VERSION:
        raise CliError('draft_format_unsupported', '草稿格式版本过新', '请升级后再打开，原草稿已保留')
    revision = document.get('revision')
    if type(revision) is not int or revision < min_revision or not isinstance(document.get('content'), dict):
        raise CliError(E_BAD_PARAM, '请检查草稿修订号与内容')
    registry.validate_workflow_value(document)


def _schema(db):
    db.execute('CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, document TEXT NOT NULL)')


@contextmanager
def _store(*, write):
    try:
        path = config.global_state_dir('studio') / 'creation.sqlite3'
        with closing(sqlite_util.connect(path)) as db:
            sqlite_util.ensure_schema(db, path, 'creation-v1', _schema)
            with sqlite_util.immediate_tx(db) if write else sqlite_util.read_tx(db):
                yield db
    except (sqlite3.Error, OSError) as exc:
        if write:
            raise CliError('draft_save_failed', '草稿保存失败', '请保留窗口并重试') from exc
        raise CliError('draft_load_failed', '草稿读取失败', '请检查存储并重试') from exc


def _current(db, draft_id):
    row = db.execute('SELECT document FROM drafts WHERE id=?', (draft_id,)).fetchone()
    if row is None:
        return dict(draft_id=draft_id, revision=0, format_version=FORMAT_VERSION, content={})
    try:
        raw = row[0]
        document = json.loads(raw, object_pairs_hook=run_api._unique_object)
        _check(document, min_revision=1)
        if document.get('draft_id') != draft_id:
            raise ValueError('draft_id')
        # SQLite 文本本身是 UTF-8，但 JSON 转义仍可能解出不能发送给浏览器的孤立代理码位。
        if r'\u' in raw:
            json.dumps(document, ensure_ascii=False).encode('utf8')
        return document
    except (CliError, ValueError, TypeError, RecursionError) as exc:
        if isinstance(exc, CliError) and exc.code == 'draft_format_unsupported':
            raise
        raise CliError('draft_load_failed', '无法读取现有草稿', '原草稿已保留，请检查存储或备份') from exc


def get(draft_id: str) -> dict:
    _authorize()
    draft_id = _identifier(draft_id)
    with _store(write=False) as db:
        return _current(db, draft_id)


def save(document: dict) -> dict:
    _authorize()
    _check(document)
    draft_id = _identifier(document.get('draft_id'))
    with _store(write=True) as db:
        current = _current(db, draft_id)
        if current['revision'] != document['revision']:
            raise CliError('draft_conflict', '草稿已在其他窗口更新', '请保留当前编辑并核对最新草稿')
        # 保留旧客户端不认识的顶层扩展。content 由所属编辑器整体替换，可显式清空。
        saved = {**current, **document, 'revision': current['revision'] + 1}
        try:
            raw = json.dumps(saved, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
            size = len(raw.encode('utf8'))
        except (ValueError, TypeError, RecursionError):
            raise CliError(E_BAD_PARAM, '草稿必须是有效的 JSON 数据') from None
        if size > 16 * 1024 * 1024:
            raise CliError(E_TOO_LARGE, '草稿超过 16 MiB', '请缩小草稿后重试')
        db.execute('''INSERT INTO drafts (id, document) VALUES (?, ?)
                      ON CONFLICT(id) DO UPDATE SET document=excluded.document''', (draft_id, raw))
        return saved
