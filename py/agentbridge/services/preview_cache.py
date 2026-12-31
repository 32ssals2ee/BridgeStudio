"""Instance-local WebP cache. Only the owning plugin can verify a rebuild source."""
from __future__ import annotations

import os
import stat
import threading
import time
from contextlib import closing, contextmanager
from pathlib import Path

from agentbridge import pathsafe, sqlite_util
from agentbridge.output import CliError

BUDGET_BYTES = 256 * 1024 * 1024
DECODERS = threading.BoundedSemaphore(2)
_LOCKS = tuple(threading.Lock() for _ in range(64))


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


class PreviewCache:
    def __init__(self, path: Path, rebuildable):
        self.path = path
        self.rebuildable = rebuildable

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
            sqlite_util.ensure_schema(db, self.path, 'previews.v2', _schema)
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='previews'").fetchone():
                _migrate_gallery(db)
            yield db

    def get(self, key):
        with self._database() as db:
            row = db.execute('''SELECT id FROM preview_entries
                WHERE scope=? AND item=? AND version=? AND edge=?''', key).fetchone()
            if row:
                with sqlite_util.immediate_tx(db):
                    updated = db.execute('''UPDATE preview_entries SET used_ns=?,retry_ns=0
                        WHERE id=? AND scope=? AND item=? AND version=? AND edge=?''', (time.time_ns(), *row, *key))
                    if updated.rowcount:
                        return db.execute('SELECT data FROM preview_data WHERE id=?', row).fetchone()[0]

    def _trim(self, db, needed):
        # Limit automatic probes per miss. If no room can be made, decline the
        # insertion rather than discarding an offline copy. Manual cleanup scans all.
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
                before = _total(db)
                db.executemany('UPDATE preview_entries SET retry_ns=? WHERE id=? AND used_ns=?', protected)
                db.executemany('DELETE FROM preview_entries WHERE id=? AND used_ns=?', victims)
                removed += before - _total(db)
            if needed is not None:
                return removed
            cursor = rows[-1][:2]

    def fetch(self, key, create):
        with _LOCKS[hash((self.path, key)) % len(_LOCKS)]:
            hit = self.get(key)
            if hit is not None:
                return hit
            with DECODERS:
                blob = create()
            if len(blob) > BUDGET_BYTES:
                return blob
            with self._database() as db:
                needed = _total(db) + len(blob) - BUDGET_BYTES
                if needed > 0:
                    self._trim(db, needed)
                with sqlite_util.immediate_tx(db):
                    if _total(db) + len(blob) <= BUDGET_BYTES:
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
        return dict(entries=entries, bytes=size, database_bytes=disk, budget_bytes=BUDGET_BYTES)

    def clear(self):
        removed = 0
        if self.path.exists():
            with self._database() as db:
                removed = self._trim(db, None)
                if db.execute('PRAGMA freelist_count').fetchone()[0]:
                    db.execute('VACUUM')
        return dict(self.usage(), removed_bytes=removed)
