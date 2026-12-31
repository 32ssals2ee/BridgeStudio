"""Instance-local cache for explicitly selected, reproducible analysis results."""
from __future__ import annotations

from contextlib import closing, contextmanager
import hashlib
from importlib import import_module
import json
import logging
import os
import sqlite3
import stat
import threading
import time
from weakref import WeakValueDictionary

from agentbridge import pathsafe, sqlite_util
from agentbridge.output import CliError

try:
    storage = import_module('.storage', __package__)
except ModuleNotFoundError as exc:
    if exc.name != __package__ + '.storage':
        raise
    storage = None

_log = logging.getLogger(__name__)
_errors = (OSError, sqlite3.Error, CliError, ValueError, RecursionError)
_locks = WeakValueDictionary()
_guard = threading.Lock()
_APP_ID = 0x41494331


def _encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
                      allow_nan=False).encode('utf-8')


def _location():
    if storage is None:
        raise CliError('unavailable', '空间管理服务尚未就绪。')
    path = storage.ai_cache_path()
    budget = storage.budgets()['ai_bytes']
    if path != storage.ai_cache_path():
        raise CliError('version_conflict', '实例已切换。')
    return path, budget


def _schema(db):
    with sqlite_util.immediate_tx(db):
        app = db.execute('PRAGMA application_id').fetchone()[0]
        if app == _APP_ID:
            return
        if app or db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
            raise CliError('path_denied', 'AI 缓存位置与其他数据库冲突。')
        db.execute(f'PRAGMA application_id={_APP_ID}')
        db.execute('''CREATE TABLE inventory AS SELECT 0 AS bytes, 0 AS entries,
                      randomblob(16) AS revision, randomblob(16) AS epoch''')
        db.execute('''CREATE TABLE results(key BLOB PRIMARY KEY, used INTEGER NOT NULL,
                      size INTEGER NOT NULL, checksum BLOB NOT NULL, value BLOB NOT NULL)''')
        db.execute('CREATE INDEX lru ON results(used)')
        db.execute('''CREATE TRIGGER added AFTER INSERT ON results BEGIN
                      UPDATE inventory SET bytes=bytes+NEW.size, entries=entries+1, revision=randomblob(16);
                      END''')
        db.execute('''CREATE TRIGGER removed AFTER DELETE ON results BEGIN
                      UPDATE inventory SET bytes=bytes-OLD.size, entries=entries-1, revision=randomblob(16);
                      END''')


@contextmanager
def _database(path):
    for suffix in ('', '-journal', '-wal', '-shm'):
        try:
            info = os.lstat(str(path) + suffix)
        except FileNotFoundError:
            continue
        if (pathsafe.is_reparse_info(info) or not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1 or not info.st_ino):
            raise CliError('path_denied', 'AI 缓存路径不可用。')
    with closing(sqlite_util.connect(path, create_parent=False)) as db:
        sqlite_util.ensure_schema(db, path, 'ai.results.v1', _schema)
        if db.execute('PRAGMA application_id').fetchone()[0] != _APP_ID:
            raise CliError('path_denied', 'AI 缓存位置与其他数据库冲突。')
        yield db


def _trim(db, limit):
    excess = db.execute('SELECT bytes FROM inventory').fetchone()[0] - limit
    while excess > 0:
        rows = db.execute('SELECT rowid,size FROM results ORDER BY used,rowid LIMIT 128').fetchall()
        if not rows:
            raise sqlite3.DatabaseError('Inconsistent cache inventory')
        victims = []
        for rowid, size in rows:
            victims.append((rowid,))
            excess -= size
            if excess <= 0:
                break
        db.executemany('DELETE FROM results WHERE rowid=?', victims)


def _lookup(path, key, refresh):
    with _database(path) as db, sqlite_util.immediate_tx(db):
        current, budget = _location()
        if current != path:
            return None, None
        _trim(db, budget)
        if not budget:
            return None, None
        epoch = db.execute('SELECT epoch FROM inventory').fetchone()[0]
        if not refresh:
            row = db.execute('SELECT value,checksum FROM results WHERE key=?', (key,)).fetchone()
            if row:
                raw, checksum = row
                if isinstance(raw, bytes) and hashlib.sha256(key + raw).digest() == checksum:
                    db.execute('UPDATE results SET used=? WHERE key=?', (time.time_ns(), key))
                    db.execute('UPDATE inventory SET revision=randomblob(16)')
                    return epoch, json.loads(raw)
                db.execute('DELETE FROM results WHERE key=?', (key,))
        return epoch, None


def _save(path, key, epoch, result, refresh, cancelled):
    raw = _encode(result)
    checksum = hashlib.sha256(key + raw).digest()
    size = len(key) + len(checksum) + len(raw)
    with _database(path) as db, sqlite_util.immediate_tx(db):
        current, budget = _location()
        if current != path or db.execute('SELECT epoch FROM inventory').fetchone()[0] != epoch:
            return
        if cancelled and cancelled():
            return
        if refresh:
            db.execute('DELETE FROM results WHERE key=?', (key,))
        elif db.execute('SELECT 1 FROM results WHERE key=?', (key,)).fetchone():
            return
        _trim(db, budget - size if size <= budget else budget)
        if size <= budget:
            db.execute('INSERT INTO results VALUES(?,?,?,?,?)', (key, time.time_ns(), size, checksum, raw))


def fetch(directory, operation, inputs, compute, *, refresh=False, cancelled=None):
    """Call after authorization. Only successful JSON projections enter the database."""
    if storage is None:
        return compute()
    try:
        path = storage.ai_cache_path()
        enabled = directory.parent == path.parent and (path.exists() or storage.budgets()['ai_bytes'] > 0)
        key = hashlib.sha256(_encode([str(directory), operation, inputs])).digest()
    except _errors as exc:
        _log.warning('AI cache setup: %s', type(exc).__name__)
        enabled = False
    if not enabled:
        return compute()
    # Coalesce identical requests in this host. Never hold a DB transaction during inference.
    with _guard:
        lock = _locks.setdefault(key, threading.Lock())
    while not lock.acquire(timeout=0.1):
        if cancelled and cancelled():
            return None
    try:
        if cancelled and cancelled():
            return None
        try:
            epoch, hit = _lookup(path, key, refresh)
        except _errors as exc:
            _log.warning('AI cache lookup: %s', type(exc).__name__)
            epoch = hit = None
        if hit is not None:
            return hit
        if cancelled and cancelled():
            return None
        result = compute()
        if result is not None and epoch is not None:
            try:
                _save(path, key, epoch, result, refresh, cancelled)
            except _errors as exc:
                _log.warning('AI cache write: %s', type(exc).__name__)
        return result
    finally:
        lock.release()


def _plan(db, path, budget):
    entries, size, stamp = db.execute('SELECT entries,bytes,revision FROM inventory').fetchone()
    revision = hashlib.sha256(_encode([str(path), budget, stamp.hex()])).hexdigest()
    return dict(entries=entries, bytes=size, revision=revision)


def _snapshot(path, budget):
    if not path.exists():
        return dict(entries=0, bytes=0, revision='')
    with _database(path) as db:
        return _plan(db, path, budget)


def cleanup_plan():
    return _snapshot(*_location())


def usage():
    path, budget = _location()
    plan = _snapshot(path, budget)
    disk = path.stat().st_size if path.exists() else 0
    return dict(entries=plan['entries'], bytes=plan['bytes'], database_bytes=disk, budget_bytes=budget)


def clear_checked(revision):
    path, budget = _location()
    stale = CliError('version_conflict', 'AI 缓存已变化，请重新预览。')
    if not path.exists():
        raise stale
    with _database(path) as db:
        with sqlite_util.immediate_tx(db):
            plan = _plan(db, path, budget)
            if not plan['entries'] or plan['revision'] != revision or _location() != (path, budget):
                raise stale
            db.execute('DELETE FROM results')
            db.execute('UPDATE inventory SET epoch=randomblob(16)')
        try:
            db.execute('VACUUM')
        except sqlite3.OperationalError:
            return dict(removed_bytes=plan['bytes'], compaction_pending=True)
    return dict(removed_bytes=plan['bytes'], compaction_pending=False)
