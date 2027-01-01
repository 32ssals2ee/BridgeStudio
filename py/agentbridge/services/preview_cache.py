"""Instance-local WebP cache. Only the owning plugin can verify a rebuild source."""
from __future__ import annotations

import hashlib
import os
import sqlite3
import stat
import threading
import time
from concurrent.futures import Future, wait
from contextlib import closing, contextmanager
from pathlib import Path

from agentbridge import pathsafe, sqlite_util
from agentbridge.output import CliError

BUDGET_BYTES = 256 * 1024 * 1024
DECODERS = threading.BoundedSemaphore(2)
_PENDING_LOCK = threading.Lock()
_PENDING = {}
_TOUCH_LOCK = threading.Lock()
_TOUCHES = {}


def edge(value):
    if value not in ('320', '640'):
        raise CliError('bad_param', '预览尺寸仅支持 320 或 640。')
    return int(value)


def _schema(db):
    # Refuse an unrelated database (for example, a user-selected asset index).
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if tables - {'previews', 'preview_entries', 'preview_data', 'preview_total'}:
        raise CliError('path_denied', '预览缓存与其他数据库位置冲突。')
    # Keep access times separate so touching a hit never rewrites the WebP.
    db.execute('''CREATE TABLE IF NOT EXISTS preview_entries(
        id INTEGER PRIMARY KEY, scope TEXT, item TEXT, version TEXT, edge INTEGER,
        used_ns INTEGER NOT NULL, bytes INTEGER NOT NULL, retry_ns INTEGER DEFAULT 0,
        UNIQUE(scope, item, version, edge))''')
    db.execute('CREATE INDEX IF NOT EXISTS preview_lru ON preview_entries(used_ns)')
    db.execute('CREATE TABLE IF NOT EXISTS preview_data(id INTEGER PRIMARY KEY, data BLOB)')
    db.execute('CREATE TABLE IF NOT EXISTS preview_total AS SELECT 0 AS bytes')
    db.execute('''CREATE TRIGGER IF NOT EXISTS preview_add AFTER INSERT ON preview_entries BEGIN
        UPDATE preview_total SET bytes=bytes+NEW.bytes;
    END''')
    db.execute('''CREATE TRIGGER IF NOT EXISTS preview_remove AFTER DELETE ON preview_entries BEGIN
        UPDATE preview_total SET bytes=bytes-OLD.bytes;
        DELETE FROM preview_data WHERE id=OLD.id;
    END''')


def _gallery_schema(db):
    _schema(db)
    with sqlite_util.immediate_tx(db):
        if 'touch_until_ns' not in {row[1] for row in db.execute('PRAGMA table_info(preview_total)')}:
            db.execute('ALTER TABLE preview_total ADD COLUMN touch_until_ns INTEGER NOT NULL DEFAULT 0')


def _migrate_gallery(db):
    # v1 used (scope,relative) as the primary key and a fixed 420px edge.
    with sqlite_util.immediate_tx(db):
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='previews'").fetchone():
            db.execute('''INSERT INTO preview_entries(id,scope,item,version,edge,used_ns,bytes)
                SELECT rowid,scope,relative,version,420,created,length(data) FROM previews''')
            db.execute('INSERT INTO preview_data SELECT rowid,data FROM previews')
            db.execute('DROP TABLE previews')


def _total(db):
    return db.execute('SELECT bytes FROM preview_total').fetchone()[0]


class _PreviewRead:
    def __init__(self):
        self.result = Future()
        self.waiters = 0


class PreviewCache:
    def __init__(self, path: Path, rebuildable, *, category=None, check=None):
        self.path = path
        self.rebuildable = rebuildable
        self.category = category
        self.check = check

    @contextmanager
    def _decoder(self, check):
        if not self.check:
            with DECODERS:
                yield
            return
        while not DECODERS.acquire(timeout=0.05):
            check()
        try:
            check()
            yield
        finally:
            DECODERS.release()

    def _budget(self):
        if self.category is None:
            return BUDGET_BYTES
        from .storage import budgets
        return budgets()[self.category + '_bytes']

    @contextmanager
    def _database(self):
        for suffix in ('', '-journal', '-wal', '-shm'):
            try:
                info = os.lstat(str(self.path) + suffix)
            except FileNotFoundError:
                continue
            if (pathsafe.is_reparse_info(info) or not stat.S_ISREG(info.st_mode)
                    or info.st_nlink != 1 or not info.st_ino):
                raise CliError('path_denied', '预览缓存路径不可用。')
        with closing(sqlite_util.connect(self.path, create_parent=False)) as db:
            if self.category == 'gallery':
                sqlite_util.ensure_schema(db, self.path, 'previews.gallery.v3', _gallery_schema)
            else:
                sqlite_util.ensure_schema(db, self.path, 'previews.v2', _schema)
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='previews'").fetchone():
                _migrate_gallery(db)
            yield db

    def _flush_touches(self, db):
        # Pending timestamps are eviction hints only. Match the previous stamp
        # so a stale hint cannot touch a replaced or concurrently refreshed row.
        with _TOUCH_LOCK:
            updates = _TOUCHES.pop(self.path, {})
        if updates:
            db.executemany('''UPDATE preview_entries SET used_ns=?,retry_ns=0
                WHERE id=? AND used_ns=?''', ((stamp, *row) for row, stamp in updates.items()))

    def _protect_touches(self, db, *, automatic=False):
        # Cleanup plans are shared across connections. During review and the
        # confirmation window a hit must invalidate the plan immediately.
        if self.category != 'gallery':
            return
        from .storage import PLAN_SECONDS
        now = time.time_ns()
        until = now + (10 if automatic else PLAN_SECONDS + 1) * 1_000_000_000
        with sqlite_util.immediate_tx(db):
            minimum = now + 5_000_000_000 if automatic else until
            db.execute('UPDATE preview_total SET touch_until_ns=? WHERE touch_until_ns<?', (until, minimum))
            self._flush_touches(db)

    def get(self, key):
        with self._database() as db:
            if self.category == 'gallery':
                hit = db.execute('''SELECT e.id,e.used_ns,t.touch_until_ns,d.data
                    FROM preview_entries e JOIN preview_data d ON d.id=e.id CROSS JOIN preview_total t
                    WHERE scope=? AND item=? AND version=? AND edge=?''', key).fetchone()
                if not hit:
                    return None
                now = time.time_ns()
                if now >= hit[2]:
                    with _TOUCH_LOCK:
                        # Bound both the number of instances and the batch size.
                        if self.path not in _TOUCHES and len(_TOUCHES) >= 16:
                            del _TOUCHES[next(iter(_TOUCHES))]
                        touches = _TOUCHES.setdefault(self.path, {})
                        touches[hit[:2]] = now
                        flush = len(touches) >= 12
                    if flush:
                        with sqlite_util.immediate_tx(db):
                            self._flush_touches(db)
                    return hit[3]
            row = db.execute('''SELECT id FROM preview_entries
                WHERE scope=? AND item=? AND version=? AND edge=?''', key).fetchone()
            if row:
                with sqlite_util.immediate_tx(db):
                    updated = db.execute('''UPDATE preview_entries SET used_ns=?,retry_ns=0
                        WHERE id=? AND scope=? AND item=? AND version=? AND edge=?''', (time.time_ns(), *row, *key))
                    if updated.rowcount:
                        return db.execute('SELECT data FROM preview_data WHERE id=?', row).fetchone()[0]

    def _trim(self, db, needed, check=None):
        # Limit automatic probes per miss. If no room can be made, decline the
        # insertion rather than discarding an offline copy. Manual cleanup scans all.
        self._protect_touches(db, automatic=needed is not None)
        cutoff = time.time_ns()
        cursor = (0, 0)
        removed = 0
        while True:
            rows = db.execute('''SELECT used_ns,id,scope,item,version,bytes FROM preview_entries
                WHERE (used_ns,id)>(?,?) AND used_ns<=? AND (? OR retry_ns<=?)
                ORDER BY used_ns,id LIMIT 32''', (*cursor, cutoff, needed is None, cutoff)).fetchall()
            if not rows:
                return removed
            victims = []
            protected = []
            released = 0
            for used, ident, scope, item, version, size in rows:
                if check:
                    check()
                if self.rebuildable(scope, item, version):
                    victims.append((ident, used))
                    released += size
                    if needed is not None and released >= needed:
                        break
                else:
                    protected.append((cutoff + 60_000_000_000, ident, used))
            # Source I/O is outside the write transaction. A concurrent access
            # invalidates the candidate, even if another writer reused its rowid.
            with sqlite_util.immediate_tx(db):
                if check:
                    check()
                if self.category == 'gallery':
                    self._flush_touches(db)
                before = _total(db)
                db.executemany('UPDATE preview_entries SET retry_ns=? WHERE id=? AND used_ns=?', protected)
                db.executemany('DELETE FROM preview_entries WHERE id=? AND used_ns=?', victims)
                removed += before - _total(db)
            if needed is not None:
                return removed
            cursor = rows[-1][:2]

    def check_needed(self, key):
        if not self.check:
            return
        identity = (self.path, self.category, key)
        with _PENDING_LOCK:
            read = _PENDING.get(identity)
            if read and read.waiters:
                return
        try:
            self.check()
        except CliError as error:
            if error.code != 'unauthorized':
                raise
            # A new subscriber may have arrived during the socket probe. Only
            # retire an orphan. Subsequent requests can start a fresh read.
            with _PENDING_LOCK:
                if read and read.waiters:
                    return
                if read and _PENDING.get(identity) is read:
                    del _PENDING[identity]
            raise

    def fetch(self, key, create):
        # Only overlapping callers share bytes, including when storage is off.
        # Each request checks its own socket/session and source before returning.
        identity = (self.path, self.category, key)
        with _PENDING_LOCK:
            read = _PENDING.get(identity)
            owner = read is None
            if owner:
                _PENDING[identity] = read = _PreviewRead()
            else:
                read.waiters += 1
        if owner:
            try:
                blob = self._fetch(key, create, lambda: self.check_needed(key))
            except BaseException as error:
                read.result.set_exception(error)
                raise
            else:
                read.result.set_result(blob)
            finally:
                with _PENDING_LOCK:
                    if _PENDING.get(identity) is read:
                        del _PENDING[identity]
        else:
            try:
                if self.check:
                    while not wait([read.result], timeout=0.05).done:
                        self.check()
                blob = read.result.result()
            finally:
                with _PENDING_LOCK:
                    read.waiters -= 1
        if self.check:
            self.check()
        return blob

    def _fetch(self, key, create, check):
        check()
        hit = self.get(key)
        if hit is not None:
            return hit
        with self._decoder(check):
            blob = create()
        check()
        budget = self._budget()
        if len(blob) > budget:
            return blob
        with self._database() as db:
            needed = _total(db) + len(blob) - budget
            if needed > 0:
                self._trim(db, needed, check)
            with sqlite_util.immediate_tx(db):
                check()
                if self.category == 'gallery':
                    self._flush_touches(db)
                # Source checks during eviction may outlive a budget change.
                if _total(db) + len(blob) <= self._budget():
                    entry = db.execute('''INSERT INTO preview_entries(scope,item,version,edge,used_ns,bytes)
                        VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING''', (*key, time.time_ns(), len(blob)))
                    if entry.rowcount:
                        db.execute('INSERT INTO preview_data VALUES(?,?)', (entry.lastrowid, blob))
        return blob

    def usage(self):
        entries = size = disk = 0
        if self.path.exists():
            with self._database() as db, sqlite_util.read_tx(db):
                entries = db.execute('SELECT count(*) FROM preview_entries').fetchone()[0]
                size = _total(db)
            disk = self.path.stat().st_size
        return dict(entries=entries, bytes=size, database_bytes=disk, budget_bytes=self._budget())

    def _inventory(self, db):
        info = self.path.stat()
        digest = hashlib.sha256(repr((str(self.path), info.st_dev, info.st_ino)).encode())
        rows = db.execute('''SELECT id,used_ns,scope,item,version,edge,bytes
                             FROM preview_entries ORDER BY id''').fetchall()
        for row in rows:
            digest.update(repr(row).encode())
        return rows, digest.digest()

    def _review(self, db):
        rows, identity = self._inventory(db)
        digest = hashlib.sha256(identity)
        victims = []
        size = 0
        for ident, _, scope, item, version, _, length in rows:
            if self.rebuildable(scope, item, version):
                victims.append((ident,))
                digest.update(str(ident).encode() + b',')
                size += length
        plan = dict(entries=len(victims), bytes=size, protected_entries=len(rows) - len(victims),
                    revision=digest.hexdigest())
        return plan, victims, identity

    def cleanup_plan(self):
        if not self.path.exists():
            return dict(entries=0, bytes=0, protected_entries=0, revision='')
        with self._database() as db:
            self._protect_touches(db)
            plan = self._review(db)[0]
            self._protect_touches(db)
            return plan

    def clear_checked(self, revision, check_current):
        stale = CliError('version_conflict', '预览或原件已变化，请重新预览。')
        if not self.path.exists():
            raise stale
        with self._database() as db:
            self._protect_touches(db)
            # Re-probe original versions outside the SQLite writer lock. A touch,
            # eviction or row replacement during that work invalidates the plan.
            plan, victims, identity = self._review(db)
            if not victims or revision != plan['revision']:
                raise stale
            with sqlite_util.immediate_tx(db):
                check_current()
                if self._inventory(db)[1] != identity:
                    raise stale
                before = _total(db)
                db.executemany('DELETE FROM preview_entries WHERE id=?', victims)
                removed = before - _total(db)
                if removed != plan['bytes']:
                    raise stale
            try:
                db.execute('VACUUM')
            except sqlite3.OperationalError:
                # The deletion already committed. Keep its receipt if compaction
                # is blocked by another reader or insufficient scratch space.
                return dict(removed_bytes=removed, compaction_pending=True)
        return dict(removed_bytes=removed, compaction_pending=False)

    def clear(self):
        removed = 0
        if self.path.exists():
            with self._database() as db:
                removed = self._trim(db, None)
                if db.execute('PRAGMA freelist_count').fetchone()[0]:
                    db.execute('VACUUM')
        return dict(self.usage(), removed_bytes=removed)
