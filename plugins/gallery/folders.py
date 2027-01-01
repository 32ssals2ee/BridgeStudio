"""本机图库来源、文件代次和同盘回收。权限检查由路由负责。

移动前单独提交意图，随后持 SQLite 写锁复核、无覆盖移动、收尾。
中断时只按文件身份和 SHA-256 对账；无法确定的记录留待下次检查。
"""
from __future__ import annotations

import hashlib
import os
import re
import sqlite3
import stat
import sys
import threading
import time
import uuid
from contextlib import closing, contextmanager
from functools import wraps
from pathlib import Path
from typing import NamedTuple

from agentbridge import config, sqlite_util
from agentbridge.output import CliError
from agentbridge.services.gallery import MEDIA_EXT, VIDEO_EXT
from .web_api import _root_scope


MAX_JSON_BYTES = 16 * 1024 * 1024
_LOCK = threading.RLock()
# One scanner also bounds competing reads across drive letters on one HDD.
_SCAN_LOCK = threading.Lock()
_LEASE_MIN_FILES = 512
_MAX_DELTA = 2048
# Prevent another operation on the same generation from keeping the file
# open during a Windows rename. Unrelated files can still hash concurrently.
_MOVE_LOCKS = tuple(threading.Lock() for _ in range(64))
_PRIVATE = '.bridge-studio-trash'
_SNAPSHOT_TTL_NS = 120 * 1_000_000_000
_DEVICE = re.compile(r'(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])', re.I)
_INVALID = re.compile(r'[\x00-\x1f<>:"/\\|?*\ud800-\udfff]')
_ID = re.compile('[a-f0-9]{32}')
_SCHEMA = '''
CREATE TABLE IF NOT EXISTS sources(
  scope TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, identity TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS source_names(scope TEXT PRIMARY KEY, label TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS source_bins(
  source_key TEXT PRIMARY KEY, identity TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS trash(
  trash_id TEXT PRIMARY KEY, scope TEXT NOT NULL, root TEXT NOT NULL,
  identity TEXT NOT NULL, is_default INTEGER NOT NULL, relative TEXT NOT NULL,
  version TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL,
  sha256 TEXT NOT NULL, created_ns INTEGER NOT NULL,
  location TEXT NOT NULL DEFAULT 'state' CHECK(location IN ('state','source')), bin_identity TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('pending','active','restoring')));
CREATE INDEX IF NOT EXISTS trash_phase ON trash(phase,scope,created_ns);
CREATE TABLE IF NOT EXISTS gallery_state(
  key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO gallery_state(key,value) VALUES('revision','0');
CREATE TABLE IF NOT EXISTS gallery_snapshots(
  snapshot_id TEXT PRIMARY KEY, scope TEXT NOT NULL, signature TEXT NOT NULL,
  tree_signature TEXT NOT NULL DEFAULT '', output_signature TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0, created_ns INTEGER NOT NULL, expires_ns INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS media_index(
  snapshot_id TEXT NOT NULL, scope TEXT NOT NULL, relative TEXT NOT NULL,
  version TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, kind TEXT NOT NULL,
  PRIMARY KEY(snapshot_id,scope,relative));
CREATE INDEX IF NOT EXISTS media_index_order
  ON media_index(snapshot_id,mtime DESC,scope,relative);
CREATE INDEX IF NOT EXISTS gallery_snapshots_expiry ON gallery_snapshots(expires_ns);
CREATE TABLE IF NOT EXISTS gallery_totals(
  snapshot_id TEXT PRIMARY KEY, images INTEGER NOT NULL, videos INTEGER NOT NULL, sidecars INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gallery_versions(
  snapshot_id TEXT PRIMARY KEY, storage TEXT NOT NULL, generation INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS gallery_generations ON gallery_versions(storage,generation);
CREATE TABLE IF NOT EXISTS gallery_directories(
  storage TEXT NOT NULL, scope TEXT NOT NULL, relative TEXT NOT NULL, stamp TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(storage,scope,relative)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS gallery_history(
  storage TEXT NOT NULL, scope TEXT NOT NULL, relative TEXT NOT NULL, generation INTEGER NOT NULL,
  version TEXT, size INTEGER, mtime INTEGER, kind TEXT,
  PRIMARY KEY(storage,scope,relative,generation)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS gallery_history_generation ON gallery_history(storage,generation);
CREATE VIEW IF NOT EXISTS gallery_files AS
  SELECT v.snapshot_id,m.scope,m.relative,m.version,m.size,m.mtime,m.kind
    FROM gallery_versions v JOIN media_index m ON m.snapshot_id=v.storage
   WHERE NOT EXISTS (SELECT 1 FROM gallery_history h WHERE h.storage=v.storage AND h.scope=m.scope
                     AND h.relative=m.relative AND h.generation>v.generation)
  UNION ALL
  SELECT v.snapshot_id,h.scope,h.relative,h.version,h.size,h.mtime,h.kind
    FROM gallery_versions v JOIN gallery_history h ON h.storage=v.storage AND h.generation>v.generation
   WHERE h.version IS NOT NULL AND h.generation=(SELECT MIN(p.generation) FROM gallery_history p
     WHERE p.storage=h.storage AND p.scope=h.scope AND p.relative=h.relative AND p.generation>v.generation);
'''


class _Source(NamedTuple):
    scope: str
    root: Path
    identity: str
    default: bool = False


def version_for(stat_result: os.stat_result) -> str:
    """文件路径 lstat 与调用方打开后的 fstat 使用相同代次。"""
    s = stat_result
    return f'{s.st_dev}:{s.st_ino}:{s.st_size}:{s.st_mtime_ns}'


def _check(ok, code='path_denied', message='目录或文件路径不符合图库要求'):
    if not ok:
        raise CliError(code, message)


def _component(name):
    return (bool(name) and not _INVALID.search(name) and not name.endswith((' ', '.'))
            and not _DEVICE.fullmatch(name.partition('.')[0].rstrip()))


def _reserved(name):
    return name.casefold() == _PRIVATE


def _relative(raw, *, metadata=False):
    _check(isinstance(raw, str) and raw)
    _check(all(_component(part) and not _reserved(part) for part in raw.split('/')))
    suffix = Path(raw).suffix.lower()
    _check(suffix in MEDIA_EXT or (metadata and suffix == '.json'), 'bad_param', '仅支持图片和视频')
    return raw


def _local(raw):
    _check(isinstance(raw, str) and raw and raw == raw.strip() and '\0' not in raw)
    p = Path(raw)
    _check(p.is_absolute() and p.parent != p and not raw.startswith(('\\\\', '//')))
    _check(all(map(_component, p.parts[1:])))
    if os.name == 'nt':
        _check(re.fullmatch('[A-Za-z]:', p.drive))
        import ctypes
        _check(ctypes.windll.kernel32.GetDriveTypeW(p.anchor) in (2, 3, 6),
               'path_denied', '请选择本机磁盘目录')
    return p


def _walk(path, *, missing=False, source=None):
    """绝对路径逐层 lstat，先拒绝链接，再允许规范化或打开。"""
    node = Path(path.anchor)
    _check(path.is_absolute() and node != path)
    for part in path.parts[1:]:
        node /= part
        try:
            st = os.lstat(node)
        except FileNotFoundError:
            if missing:
                return None
            raise
        _check(not _linked(st), 'path_denied', '拒绝链接或重解析点')
        _check(node == path or stat.S_ISDIR(st.st_mode))
        if source is not None and node == source.root:
            _check(f'{st.st_dev}:{st.st_ino}' == source.identity, 'source_stale', '来源目录已更换')
    return st


def _linked(st):
    return stat.S_ISLNK(st.st_mode) or bool(getattr(st, 'st_file_attributes', 0) & 0x400)


def _directory(path):
    st = _walk(_local(str(path)))
    _check(stat.S_ISDIR(st.st_mode) and st.st_ino, 'source_unavailable', '目录身份不可用')
    # 文件 ID 可能超出 SQLite 有符号整数的范围。
    return f'{st.st_dev}:{st.st_ino}'


def _regular(st):
    return stat.S_ISREG(st.st_mode) and not _linked(st) and st.st_nlink == 1 and st.st_ino != 0


def _file(path, version, *, source=None):
    st = _walk(path, source=source)
    _check(_regular(st) and path.resolve(strict=True) == path)
    _check(version_for(st) == version, 'version_conflict', '文件已更换或修改，请刷新图库')
    return st


def _overlap(a, b):
    return a == b or a in b.parents or b in a.parents


def _protect(root, home):
    _check(not any(map(_reserved, root.parts)), 'path_denied', '回收目录及其子目录不能作为来源')
    protected = [Path(config.ROOT), home.parent, Path(sys.executable).parent]
    if os.name == 'nt':
        protected += [Path(os.environ[k]) for k in ('SystemRoot', 'WINDIR', 'ProgramFiles',
                      'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData') if os.environ.get(k)]
    else:
        protected += list(map(Path, ('/etc', '/boot', '/usr', '/dev', '/sys', '/proc', '/bin', '/sbin')))
    _check(not any(_overlap(root, p) for p in protected), 'path_denied', '与程序、系统或状态目录重叠')


def _extra_scope(root, identity):
    value = os.path.normcase(str(root)) + '\0' + identity
    return hashlib.sha256(value.encode('utf-8')).hexdigest()[:24]


def _default():
    root = Path(config.output_dir())
    try:
        # 配置函数可能已经 realpath，原始配置含联接点也须拒绝。
        cfg = config.load()
        raw = cfg.get('output_dir') or cfg.get('comfy_dir')
        if raw:
            original = Path(os.path.expandvars(os.path.expanduser(str(raw).strip())))
            if not cfg.get('output_dir'):
                original /= 'output'
            original = original.absolute()
            if str(original) != str(root):
                _walk(_local(str(original)), missing=True)
        # _validate walks the configured root before canonicalizing it.
        return _Source(_root_scope(root), root, '', True)
    except (CliError, OSError, ValueError, RuntimeError):
        # 禁用的来源仍可列出，不为取得展示标识而解析链接。
        return _Source(_root_scope(root), root, 'blocked', True)


def _catalog(db):
    return [_default(), *(_Source(r['scope'], Path(r['root']), r['identity'])
                           for r in db.execute('SELECT * FROM sources ORDER BY scope'))]


def _validate(src, catalog, home):
    _check(src.identity != 'blocked', 'path_denied', '默认输出路径不可用')
    _protect(src.root, home)
    identity = _directory(src.root)
    _check(src.root.resolve(strict=True) == src.root)
    _check(not src.identity or src.identity == identity, 'source_stale', '来源目录已更换')
    expected = _root_scope(src.root) if src.default else _extra_scope(src.root, identity)
    _check(src.scope == expected, 'source_stale', '来源标识已变化')
    for other in catalog:
        if other is src:
            continue
        _check(other.scope != src.scope and not _overlap(other.root, src.root)
               and other.identity != identity, 'source_overlap', '来源目录重复或互为父子目录')
    return src._replace(identity=identity)


def _lookup(catalog, scope):
    _check(isinstance(scope, str) and scope, 'bad_param', '缺少来源标识')
    src = next((s for s in catalog if s.scope == scope), None)
    _check(src, 'source_stale', '来源已切换或移除')
    return src


def _item(src, available):
    return dict(scope=src.scope, name='默认输出' if src.default else src.root.name,
                default=src.default, available=available)


def _row(scope, relative, version, size, mtime):
    path = Path(relative)
    return dict(scope=scope, relative=relative, version=version, name=path.name,
                kind='json' if path.suffix.lower() == '.json' else 'video' if path.suffix.lower() in VIDEO_EXT else 'image',
                size=size, mtime=int(mtime))


def _directory_digest(rows):
    rows.sort()
    return hashlib.sha256(repr(rows).encode('utf-8')).hexdigest()


def _tree_entries(src, *, strict, fingerprints, progress=None):
    """Use the same directory policy for snapshot creation and change detection."""
    stack = [src.root]
    while stack:
        directory = stack.pop()
        try:
            dst = _walk(directory, source=src)
            _check(stat.S_ISDIR(dst.st_mode), 'source_stale', '来源目录已变化')
            rel = directory.relative_to(src.root).as_posix() if directory != src.root else ''
            rows = []
            children = []
            with os.scandir(directory) as entries:
                for entry in entries:
                    if progress:
                        progress.tick()
                    if _reserved(entry.name) or not _component(entry.name):
                        continue
                    try:
                        stem, _, ext = entry.name.rpartition('.')
                        suffix = '.' + ext.lower() if stem else ''
                        if suffix not in MEDIA_EXT and suffix != '.json' and not entry.is_dir(follow_symlinks=False):
                            continue
                        # Windows DirEntry.stat() 可返回 dev/ino=0，不能生成打开代次。
                        st = os.lstat(entry.path)
                    except (FileNotFoundError, PermissionError):
                        # The output directory can be receiving files as we scan.
                        if strict and not progress:
                            raise
                        continue
                    except OSError:
                        if strict:
                            raise
                        continue
                    if _linked(st):
                        continue
                    if stat.S_ISDIR(st.st_mode):
                        if progress:
                            children.append((st.st_mtime_ns, Path(entry.path)))
                        else:
                            stack.append(Path(entry.path))
                    elif _regular(st) and (suffix in MEDIA_EXT or (suffix == '.json' and st.st_size <= MAX_JSON_BYTES)):
                        version = version_for(st)
                        if fingerprints is not None:
                            rows.append((entry.name, version))
                        yield rel, entry.name, version, st
            if progress:
                children.sort()
                stack.extend(path for _, path in children)
            if fingerprints is not None:
                # Bound the sort to this directory. The file ID detects replacements
                # preserving both size and timestamps when the view refreshes.
                fingerprints.append((src.scope, rel, version_for(dst), _directory_digest(rows)))
        except (OSError, CliError):
            if strict:
                raise


def _scan(src, *, strict=False, fingerprints=None, progress=None):
    for rel, name, version, st in _tree_entries(src, strict=strict, fingerprints=fingerprints, progress=progress):
        relative = rel + '/' + name if rel else name
        row = _row(src.scope, relative, version, st.st_size, st.st_mtime)
        if progress:
            progress.offer(row)
        yield row


def _home():
    home = _local(str(config.state_dir('gallery')))
    _directory(home)
    return home


def _schema(db):
    db.executescript(_SCHEMA)
    db.execute('''INSERT OR IGNORE INTO gallery_versions SELECT snapshot_id,snapshot_id,0
                  FROM gallery_snapshots''')
    # An older host can expire a shared snapshot without knowing about its totals.
    db.execute('DELETE FROM gallery_totals WHERE snapshot_id NOT IN (SELECT snapshot_id FROM gallery_snapshots)')
    # 原版均在 state 下。原位补列，不扫描、移动或重写历史实体。
    def columns(table):
        return {r['name'] for r in db.execute('PRAGMA table_info(' + table + ')')}

    if not {'location', 'bin_identity'} <= columns('trash'):
        with sqlite_util.immediate_tx(db):
            existing = columns('trash')  # 其他进程可能已完成升级。
            if 'location' not in existing:
                db.execute("ALTER TABLE trash ADD COLUMN location TEXT NOT NULL DEFAULT 'state' "
                           "CHECK(location IN ('state','source'))")
            if 'bin_identity' not in existing:
                db.execute('ALTER TABLE trash ADD COLUMN bin_identity TEXT')
    if 'revision' not in columns('gallery_snapshots'):
        with sqlite_util.immediate_tx(db):
            if 'revision' not in columns('gallery_snapshots'):
                db.execute("ALTER TABLE gallery_snapshots ADD COLUMN revision INTEGER NOT NULL DEFAULT 0")
    if not {'tree_signature', 'output_signature'} <= columns('gallery_snapshots'):
        with sqlite_util.immediate_tx(db):
            existing = columns('gallery_snapshots')
            if 'tree_signature' not in existing:
                db.execute("ALTER TABLE gallery_snapshots ADD COLUMN tree_signature TEXT NOT NULL DEFAULT ''")
            if 'output_signature' not in existing:
                db.execute("ALTER TABLE gallery_snapshots ADD COLUMN output_signature TEXT NOT NULL DEFAULT ''")


def _database_path(home, name):
    # _home has already walked every parent of these four siblings.
    path = home / name
    for suffix in ('', '-journal', '-wal', '-shm'):
        try:
            st = os.lstat(str(path) + suffix)
        except FileNotFoundError:
            continue
        _check(_regular(st))
    return path


@contextmanager
def _store():
    try:
        home = _home()
        index = _database_path(home, 'folders.sqlite3')
        with closing(sqlite_util.connect(index, timeout=15.0, create_parent=False)) as db:
            db.row_factory = sqlite3.Row
            sqlite_util.ensure_schema(db, index, 'gallery.folders.v3', _schema)
            if db.execute("SELECT 1 FROM trash WHERE phase!='active' LIMIT 1").fetchone():
                with _LOCK, sqlite_util.immediate_tx(db):
                    _reconcile(db, home)
            yield db, home
    except FileExistsError as exc:
        raise CliError('restore_conflict', '已有同名对象，未覆盖') from exc
    except FileNotFoundError as exc:
        raise CliError('not_found', '目录或媒体文件不存在') from exc
    except sqlite3.Error as exc:
        raise CliError('storage_error', '图库清单读写失败') from exc
    except (OSError, RuntimeError) as exc:
        raise CliError('io_error', '图库文件不可用或正被占用') from exc
    except (ValueError, OverflowError) as exc:
        raise CliError('bad_param', '无效的图库参数') from exc


def sources() -> list[dict]:
    result = []
    with _store() as (db, home):
        catalog = _catalog(db)
        for src in catalog:
            try:
                _validate(src, catalog, home)
            except (OSError, CliError):
                result.append(_item(src, False))
            else:
                result.append(_item(src, True))
        names = dict(db.execute('SELECT scope,label FROM source_names'))
        for item in result:
            item['name'] = names.get(item['scope'], item['name'])
    return result


def rename_source(scope, label):
    with _store() as (db, home), _LOCK, db:
        _lookup(_catalog(db), scope)
        db.execute('INSERT OR REPLACE INTO source_names VALUES (?,?)', (scope, label))


def add_source(path: str) -> dict:
    root = _local(path)
    with _store() as (db, home), _LOCK, db:
        db.execute('BEGIN IMMEDIATE')
        identity = _directory(root)
        root = root.resolve(strict=True)
        src = _Source(_extra_scope(root, identity), root, identity)
        _validate(src, _catalog(db), home)
        db.execute('INSERT INTO sources VALUES(?,?,?)', (src.scope, str(root), identity))
        _bump_revision(db)
        return _item(src, True)


def remove_source(scope: str) -> None:
    with _store() as (db, _), _LOCK, db:
        db.execute('BEGIN IMMEDIATE')
        src = _lookup(_catalog(db), scope)
        _check(not src.default, 'source_default', '不能移除默认输出目录')
        db.execute('DELETE FROM sources WHERE scope=?', (scope,))
        _bump_revision(db)


def _revision(db):
    return int(db.execute("SELECT value FROM gallery_state WHERE key='revision'").fetchone()['value'])


def _bump_revision(db):
    db.execute("UPDATE gallery_state SET value=CAST(value AS INTEGER)+1 WHERE key='revision'")


def _snapshot_sources(db, home, requested=''):
    # Registration membership is fenced by revision; check every registered
    # root so a replaced source cannot keep serving old pages.
    catalog = _catalog(db)
    sources = {}
    for src in catalog:
        try:
            sources[src.scope] = _validate(src, catalog, home)
        except (OSError, CliError):
            if src.scope == requested:
                raise CliError('stale_root', '目录不可用或已更换，请刷新图库。') from None
            raise
    _check(not requested or requested in sources, 'stale_root', '目录不可用或已更换，请刷新图库。')
    return sources


def _snapshot_signature(home, scope, sources):
    parts = [(src.scope, str(src.root), src.identity, src.default) for src in sources.values()]
    return hashlib.sha256(repr((scope, _directory(home), tuple(parts))).encode('utf-8')).hexdigest()


def _snapshot_tree_signature(fingerprints):
    return hashlib.sha256(repr(sorted(fingerprints)).encode('utf-8')).hexdigest()


def _snapshot_row(row):
    return dict(scope=row['scope'], relative=row['relative'], version=row['version'],
                name=Path(row['relative']).name, kind=row['kind'], size=row['size'],
                mtime=row['mtime'])


def _drop_expired(db, now):
    # Keep the latest ordering for each registered scope as a discovery hint.
    # Expiry invalidates a cursor, not the underlying index or an offline drive.
    expired = '''SELECT s.snapshot_id,v.storage FROM gallery_snapshots s
        JOIN gallery_versions v USING(snapshot_id) WHERE s.expires_ns<=? AND (
          EXISTS (SELECT 1 FROM gallery_snapshots n WHERE n.scope=s.scope AND n.rowid>s.rowid)
          OR (s.scope!='' AND s.scope NOT IN (SELECT scope FROM sources) AND s.scope!=?))'''
    args = (now, _default().scope)
    if not db.execute(expired + ' LIMIT 1', args).fetchone():
        return
    with sqlite_util.immediate_tx(db):
        removed = db.execute(expired, args).fetchall()
        for table in ('gallery_totals', 'gallery_versions', 'gallery_snapshots'):
            db.executemany(f'DELETE FROM {table} WHERE snapshot_id=?', ((item[0],) for item in removed))
        for storage in {item[1] for item in removed}:
            oldest = db.execute('SELECT MIN(generation) FROM gallery_versions WHERE storage=?', (storage,)).fetchone()[0]
            if oldest is None:
                db.execute('DELETE FROM media_index WHERE snapshot_id=?', (storage,))
                db.execute('DELETE FROM gallery_directories WHERE storage=?', (storage,))
                db.execute('DELETE FROM gallery_history WHERE storage=?', (storage,))
            else:
                db.execute('DELETE FROM gallery_history WHERE storage=? AND generation<=?', (storage, oldest))


def _save_directories(db, storage, fingerprints):
    db.executemany('INSERT OR REPLACE INTO gallery_directories VALUES(?,?,?,?,?)',
                   ((storage, *item) for item in fingerprints))


def _release_unpublished(scan):
    @wraps(scan)
    def guarded(*args, **kwargs):
        try:
            return scan(*args, **kwargs)
        finally:
            if os.name == 'nt':
                from .watch import index_watches
                index_watches.release_unpublished()
    return guarded


@_release_unpublished
def _build_snapshot(db, home, scope, sources=None, *, progress=None):
    _check(isinstance(scope, str), 'bad_param', '无效来源')
    revision = _revision(db)
    sources = sources or _snapshot_sources(db, home)
    selected = [_lookup(sources.values(), scope)] if scope else sources.values()
    # Validate the registration set and status directory before scanning. A failure
    # aborts the whole build; no source subset is ever published.
    signature = _snapshot_signature(home, scope, sources)
    owner = None
    if os.name == 'nt':
        from .watch import index_watches
        roots = {src.scope: src.root for src in selected}
        owner, _ = index_watches.begin(signature, roots)
    fingerprints = []
    # Stream into a connection-private SQLite table. Scanning does not hold the
    # catalog write lock; a failed scan cannot publish a partial snapshot.
    db.execute('DROP TABLE IF EXISTS temp.snapshot_stage')
    db.execute('''CREATE TEMP TABLE snapshot_stage AS
                  SELECT scope,relative,version,size,mtime,kind FROM media_index WHERE 0''')
    with db:
        db.execute('BEGIN')
        for src in selected:
            db.executemany('INSERT INTO snapshot_stage VALUES (:scope,:relative,:version,:size,:mtime,:kind)',
                           _scan(src, strict=True, fingerprints=fingerprints, progress=progress))
            _check(_directory(src.root) == src.identity, 'source_stale', '扫描期间目录已变化')
    if progress:
        progress.flush()
    totals = db.execute("""SELECT count(*) FILTER (WHERE kind='image'), count(*) FILTER (WHERE kind='video'),
                           count(*) FILTER (WHERE kind='json') FROM snapshot_stage""").fetchone()
    tree_signature = _snapshot_tree_signature(fingerprints)
    # A multi-source refresh must not treat edits in unrelated folders as output changes.
    output_signature = ''
    if not scope or sources[scope].default:
        output_signature = tree_signature if scope or len(sources) == 1 else _snapshot_tree_signature(
            row for row in fingerprints if sources[row[0]].default)
    snapshot_id = uuid.uuid4().hex
    with _LOCK, db:
        db.execute('BEGIN IMMEDIATE')
        # Recheck the registration revision and identities at the publish boundary.
        _check(_revision(db) == revision, 'stale', '图库已变化，请重新加载')
        _check(_snapshot_signature(home, scope, _snapshot_sources(db, home)) == signature,
               'stale', '图库来源或状态目录已变化，请重新加载')
        db.execute('''INSERT INTO media_index(snapshot_id,scope,relative,version,size,mtime,kind)
                      SELECT ?,scope,relative,version,size,mtime,kind FROM snapshot_stage''', (snapshot_id,))
        db.execute('INSERT INTO gallery_totals VALUES(?,?,?,?)', (snapshot_id, *totals))
        db.execute('INSERT INTO gallery_versions VALUES(?,?,0)', (snapshot_id, snapshot_id))
        _save_directories(db, snapshot_id, fingerprints)
        now = time.time_ns()
        db.execute('''INSERT INTO gallery_snapshots
                      (snapshot_id, scope, signature, tree_signature, output_signature, revision, created_ns, expires_ns)
                      VALUES(?,?,?,?,?,?,?,?)''',
                   (snapshot_id, scope, signature, tree_signature, output_signature, revision, now, now + _SNAPSHOT_TTL_NS))
    _drop_expired(db, now)
    if owner:
        paths = fingerprints if sum(totals) >= _LEASE_MIN_FILES else ()
        index_watches.finish(owner, snapshot_id, paths)
    return snapshot_id


def _check_snapshot(db, home, snapshot_id, scope, sources=None):
    _check(isinstance(snapshot_id, str) and _ID.fullmatch(snapshot_id), 'bad_param', '无效图库快照')
    row = db.execute('SELECT * FROM gallery_snapshots WHERE snapshot_id=?',
                     (snapshot_id,)).fetchone()
    _check(row, 'stale', '图库快照已失效，请重新加载')
    _check(row['expires_ns'] > time.time_ns(), 'stale', '图库快照已过期，请重新加载')
    _check(row['revision'] == _revision(db), 'stale', '图库已变化，请重新加载')
    _check(not scope or row['scope'] == scope, 'stale', '图库快照来源已变化，请重新加载')
    sources = sources or _snapshot_sources(db, home)
    _check(_snapshot_signature(home, row['scope'], sources) == row['signature'],
           'stale', '图库来源或状态目录已变化，请重新加载')
    return row['revision']


class SnapshotExpired(CliError):
    """An automatically chosen cursor expired while a page was being read."""


def _open_snapshot(db, home, scope, sources, *, quick, progress=None):
    # The same scope is resolved again only after the preceding writer publishes.
    # Reuse its leased generation and keep the stream cancellable while queued.
    while not _SCAN_LOCK.acquire(timeout=0.4):
        if progress:
            progress.waiting()
    try:
        snapshot = _latest(db, home, scope, sources, quick=quick, progress=progress)
        if snapshot:
            return snapshot, quick and os.name == 'nt'
        return _build_snapshot(db, home, scope, sources, progress=progress), False
    finally:
        _SCAN_LOCK.release()


@contextmanager
def shelf_index(snapshot_id, scope, *, min_ttl=0, quick=False):
    # Shelf reads join the cache with this catalog. Check the same revision and
    # source identities on both sides of the read, including an empty result.
    with _store() as (db, home):
        sources = _snapshot_sources(db, home, scope)
        automatic = not snapshot_id
        if automatic:
            revision = _revision(db)
            snapshot_id, _ = _open_snapshot(db, home, scope, sources, quick=quick)
        try:
            _check_snapshot(db, home, snapshot_id, scope, sources)
            if min_ttl and not _live_snapshot(db, snapshot_id, min_ttl):
                with _SCAN_LOCK:
                    snapshot_id = _build_snapshot(db, home, scope, sources)
            yield snapshot_id, home / 'folders.sqlite3', sources
            _check(home == config.state_dir('gallery'), 'stale', '图库状态目录已变化，请重新加载')
            _check_snapshot(db, home, snapshot_id, scope)
        except CliError as exc:
            if not automatic or exc.code != 'stale':
                raise
            # Expiry can also surface during metadata work, or another request
            # may already have dropped the expired row. Never cross a source change.
            if (home != config.state_dir('gallery') or _revision(db) != revision
                    or _snapshot_sources(db, home, scope) != sources or _live_snapshot(db, snapshot_id)):
                raise
            raise SnapshotExpired('stale', '图库快照已过期，请重新加载') from exc


@contextmanager
def snapshot_index(snapshot_id, scope):
    _check(snapshot_id, 'bad_param', '无效图库快照')
    with shelf_index(snapshot_id, scope) as (_, index, _):
        yield index


def _snapshot_page(db, home, snapshot_id, offset, limit, scope, kind='', relative=''):
    revision = _check_snapshot(db, home, snapshot_id, scope)
    clauses = ['snapshot_id=?']
    args = [snapshot_id]
    if kind:
        _check(kind in ('image', 'video'), 'bad_param', '无效媒体类型')
        clauses.append('kind=?')
        args.append(kind)
    if relative:
        clauses.append('relative=?')
        args.append(relative)
    where = ' AND '.join(clauses)
    query = ('SELECT * FROM gallery_files WHERE ' + where +
             ' ORDER BY mtime DESC,scope,relative LIMIT ? OFFSET ?')
    rows = [_snapshot_row(r) for r in db.execute(query, (*args, limit, offset))]
    count = db.execute('SELECT COUNT(*) FROM gallery_files WHERE ' + where, args).fetchone()[0]
    return rows, count, revision


def snapshot(scope: str = '') -> str:
    """Build and publish one complete, bounded-lifetime disk snapshot."""
    with _store() as (db, home), _SCAN_LOCK:
        return _build_snapshot(db, home, scope)


def _windows_signature(selected, progress=None, *, fingerprints=None, previous=None, dirty=None, delta=None):
    # Directory records include generation IDs but not link counts. They may only
    # confirm a previously validated tree, never publish new files or authorize IO.
    from .win_directory import entries
    if fingerprints is None:
        fingerprints = []
    children = {}
    if dirty is not None:
        for scope, rel in previous:
            if rel:
                children.setdefault((scope, rel.rpartition('/')[0]), []).append(rel)
    for src in selected:
        stack = [src.root]
        while stack:
            directory = stack.pop()
            dst = _walk(directory, source=src)
            _check(stat.S_ISDIR(dst.st_mode), 'source_stale', '来源目录已变化')
            rows = []
            rel = directory.relative_to(src.root).as_posix() if directory != src.root else ''
            key = src.scope, rel
            old = previous.get(key) if previous else None
            stamp = version_for(dst)
            if dirty is not None and key not in dirty and old and old[0] == stamp:
                fingerprints.append((*key, *old))
                stack.extend(src.root / child for child in children.get(key, ()))
                continue
            for name, attrs, inode, size, modified in entries(directory):
                if progress:
                    progress.tick()
                if attrs & stat.FILE_ATTRIBUTE_REPARSE_POINT or _reserved(name) or not _component(name):
                    continue
                if attrs & stat.FILE_ATTRIBUTE_DIRECTORY:
                    stack.append(directory / name)
                    continue
                stem, _, ext = name.rpartition('.')
                suffix = '.' + ext.lower() if stem else ''
                if suffix in MEDIA_EXT or (suffix == '.json' and size <= MAX_JSON_BYTES):
                    version = f'{dst.st_dev}:{inode}:{size}:{modified}'
                    rows.append((name, version))
                    if progress and suffix in MEDIA_EXT:
                        relative = rel + '/' + name if rel else name
                        progress.hint(src.scope, relative, version, size, modified)
            digest = _directory_digest(rows)
            if delta and previous and (not old or old[1] != digest):
                digest = delta.compare(src, rel, rows)
            fingerprints.append((*key, stamp, digest))
    return _snapshot_tree_signature(fingerprints)


class _DirectoryDelta:
    """Compare changed directories only. Keep at most one batch of exact differences."""
    def __init__(self, db, storage):
        self.db = db
        self.storage = storage
        self.changes = {}
        self.full = False

    def compare(self, src, rel, rows):
        if self.full:
            return ''
        prefix = rel + '/' if rel else ''
        # Binary path range first, then exclude nested children from this directory.
        current = dict(rows)
        before = self.db.execute('''SELECT relative,version FROM media_index WHERE snapshot_id=? AND scope=?
            AND relative>=? AND relative<? AND instr(substr(relative,?),'/')=0''',
            (self.storage, src.scope, prefix, rel + '0' if rel else chr(0x10ffff), len(prefix) + 1))
        for relative, version in before:
            name = relative[len(prefix):]
            if name not in current:
                self.changes[src.scope, relative] = None
            elif current[name] == version:
                del current[name]
            if len(self.changes) > _MAX_DELTA:
                self.full = True
                return ''
        if len(self.changes) + len(current) > _MAX_DELTA:
            self.full = True
            return ''
        # Windows records lack link counts. Verify every changed file before
        # indexing and derive the digest from the verified generation only.
        if not current:
            return _directory_digest(rows)
        verified = dict(rows)
        for name in current:
            relative = prefix + name
            st = _walk(src.root / relative, source=src, missing=True)
            row = None
            if st and _regular(st) and (not name.lower().endswith('.json') or st.st_size <= MAX_JSON_BYTES):
                verified[name] = version_for(st)
                row = _row(src.scope, relative, verified[name], st.st_size, st.st_mtime)
            else:
                del verified[name]
            self.changes[src.scope, relative] = row
        return _directory_digest(list(verified.items()))


def _apply_delta(db, row, changes, generation):
    # Save the before-image once per change. NULL marks a newly inserted path.
    # A pinned page reads the first before-image after its own generation.
    storage = row['storage']
    counts = dict(image=row['images'], video=row['videos'], json=row['sidecars'])
    for (scope, relative), new in changes.items():
        key = storage, scope, relative
        old = db.execute('''SELECT version,size,mtime,kind FROM media_index
                            WHERE snapshot_id=? AND scope=? AND relative=?''', key).fetchone()
        db.execute('INSERT INTO gallery_history VALUES(?,?,?,?,?,?,?,?)',
                   (*key, generation, *(old or (None,) * 4)))
        if old:
            counts[old['kind']] -= 1
        if new:
            counts[new['kind']] += 1
            db.execute('INSERT OR REPLACE INTO media_index VALUES(?,?,?,?,?,?,?)',
                       (*key, new['version'], new['size'], new['mtime'], new['kind']))
        else:
            db.execute('DELETE FROM media_index WHERE snapshot_id=? AND scope=? AND relative=?', key)
    return tuple(counts.values())


def _live_snapshot(db, snapshot_id, min_ttl=0):
    row = db.execute('SELECT expires_ns FROM gallery_snapshots WHERE snapshot_id=?', (snapshot_id,)).fetchone()
    return snapshot_id if row and row[0] > time.time_ns() + min_ttl * 1_000_000_000 else None


def _renew(db, home, scope, sources, row, fingerprints, changes, tree):
    storage = row['storage']
    generation = row['generation'] + 1
    snapshot = uuid.uuid4().hex
    output = _snapshot_tree_signature(item for item in fingerprints if sources[item[0]].default) if (
        not scope or sources[scope].default) else ''
    with _LOCK, sqlite_util.immediate_tx(db):
        _check(_revision(db) == row['revision'] and _home() == home and
               _snapshot_signature(home, scope, _snapshot_sources(db, home)) == row['signature'],
               'stale', '图库来源或状态目录已变化，请重新加载')
        latest = db.execute('SELECT snapshot_id FROM gallery_snapshots WHERE scope=? ORDER BY rowid DESC LIMIT 1',
                            (scope,)).fetchone()
        _check(latest and latest[0] == row['snapshot_id'], 'stale', '图库已变化，请重新加载')
        # Only a large import needs a separate physical index. Bound the amount
        # of history retained for active cursors during a sustained write burst.
        history = db.execute('SELECT count(*) FROM gallery_history WHERE storage=?', (storage,)).fetchone()[0]
        if history + len(changes) > 4 * _MAX_DELTA:
            return None
        totals = _apply_delta(db, row, changes, generation)
        db.execute('INSERT INTO gallery_versions VALUES(?,?,?)', (snapshot, storage, generation))
        db.execute('INSERT INTO gallery_totals VALUES(?,?,?,?)', (snapshot, *totals))
        db.execute('DELETE FROM gallery_directories WHERE storage=?', (storage,))
        _save_directories(db, storage, fingerprints)
        now = time.time_ns()
        db.execute('''INSERT INTO gallery_snapshots
            (snapshot_id,scope,signature,tree_signature,output_signature,revision,created_ns,expires_ns)
            VALUES(?,?,?,?,?,?,?,?)''',
            (snapshot, scope, row['signature'], tree, output, row['revision'], now, now + _SNAPSHOT_TTL_NS))
    _drop_expired(db, now)
    return snapshot


@_release_unpublished
def _quick_index(db, home, scope, sources, selected, row, progress):
    from .watch import index_watches
    storage = row['storage']
    previous = {(s, rel): (stamp, digest) for s, rel, stamp, digest in db.execute(
        'SELECT scope,relative,stamp,digest FROM gallery_directories WHERE storage=?', (storage,))}
    roots = {src.scope: src.root for src in selected}
    owner, dirty = index_watches.begin(row['snapshot_id'], roots)
    if dirty:
        # Short-name or ambiguous notifications cannot safely identify one
        # directory. Reconcile only affected roots, never open a reported path.
        uncertain = {s for s, rel in dirty if (s, rel) not in previous}
        if uncertain:
            dirty.update(key for key in previous if key[0] in uncertain)
    if dirty is not None and progress:
        # A completed job is a second invalidation source, even if the OS missed
        # its event. Reuse the already validated, bounded work-index seed.
        for (source, relative), version in progress.receipts.items():
            if not db.execute('''SELECT 1 FROM media_index WHERE snapshot_id=? AND scope=?
                                 AND relative=? AND version=?''', (storage, source, relative, version)).fetchone():
                directory = relative.rpartition('/')[0]
                while (source, directory) not in previous and directory:
                    directory = directory.rpartition('/')[0]
                dirty.add((source, directory))
    fingerprints = []
    delta = _DirectoryDelta(db, storage)
    tree = _windows_signature(selected, progress=progress, previous=previous, dirty=dirty,
                              fingerprints=fingerprints, delta=delta)
    paths = {(s, rel) for s, rel, _, _ in fingerprints}
    removed = previous.keys() - paths
    for s, rel in removed:
        delta.compare(sources[s], rel, [])
    if delta.full or (not previous and tree != row['tree_signature']):
        return None
    _check(_revision(db) == row['revision'], 'stale', '图库已变化，请重新加载')
    snapshot = _live_snapshot(db, row['snapshot_id'])
    if not snapshot or tree != row['tree_signature']:
        snapshot = _renew(db, home, scope, sources, row, fingerprints, delta.changes, tree)
    elif not previous:
        # Adopt a pre-upgrade index after one successful metadata traversal.
        with sqlite_util.immediate_tx(db):
            _save_directories(db, storage, fingerprints)
    if dirty is not None and paths != previous.keys():
        paths.clear()
    index_watches.finish(owner, snapshot, paths if snapshot else ())
    return snapshot


def _latest(db, home, scope, sources=None, *, quick=False, progress=None):
    now = time.time_ns()
    row = db.execute('''SELECT s.*,v.storage,v.generation,t.images,t.videos,t.sidecars
                        FROM gallery_snapshots s LEFT JOIN gallery_versions v USING(snapshot_id)
                        LEFT JOIN gallery_totals t USING(snapshot_id)
                        WHERE scope=? ORDER BY s.rowid DESC LIMIT 1''', (scope,)).fetchone()
    if not row or row['revision'] != _revision(db) or not row['tree_signature']:
        return None
    sources = sources or _snapshot_sources(db, home)
    if row['signature'] != _snapshot_signature(home, scope, sources):
        return None
    large = row['storage'] and row['images'] is not None and (
        row['images'] + row['videos'] + row['sidecars'] >= _LEASE_MIN_FILES)
    if row['expires_ns'] <= now and not (quick and os.name == 'nt' and large):
        return None
    # Validation may take longer than the remaining TTL. Check the live row
    # after either traversal, including concurrent cleanup by other requests.
    def validated():
        _check(row['revision'] == _revision(db), 'stale', '图库已变化，请重新加载')
        return _live_snapshot(db, row['snapshot_id'])

    selected = [_lookup(sources.values(), scope)] if scope else sources.values()
    if quick and os.name == 'nt':
        try:
            if large:
                return _quick_index(db, home, scope, sources, selected, row, progress)
            if row['tree_signature'] == _windows_signature(selected, progress=progress):
                return validated()
            if progress:
                return None  # The streaming caller will do the exact pass while staging rows.
        except OSError as exc:
            # A moved directory invalidates the candidate. Unsupported filesystems
            # fall through to the exact per-file check.
            if isinstance(exc, FileNotFoundError):
                return None
            if getattr(exc, 'winerror', None) not in (1, 50, 87):
                raise
    fingerprints = []
    try:
        for src in selected:
            for _ in _tree_entries(src, strict=True, fingerprints=fingerprints, progress=progress):
                pass  # Check generations without materializing rows or opening the media.
    except FileNotFoundError:
        return None
    if row['tree_signature'] == _snapshot_tree_signature(fingerprints):
        return validated()
    return None


def latest_snapshot(scope: str = '') -> str | None:
    """Return the newest snapshot matching the current sources and file tree."""
    _check(isinstance(scope, str), 'bad_param', '无效来源')
    with _store() as (db, home), _SCAN_LOCK:
        return _latest(db, home, scope)


def iter_page(snapshot_id: str, offset: int = 0, limit: int = 48, scope: str = '',
              kind: str = '', relative: str = ''):
    _check(isinstance(snapshot_id, str) and _ID.fullmatch(snapshot_id), 'bad_param', '无效图库快照')
    _check(isinstance(offset, int) and 0 <= offset <= 1000000, 'bad_param', '无效分页位置')
    _check(isinstance(limit, int) and 1 <= limit <= 200, 'bad_param', '无效分页大小')
    _check(isinstance(kind, str) and isinstance(relative, str), 'bad_param', '无效筛选')
    if relative:
        relative = _relative(relative)
    with _store() as (db, home):
        return _snapshot_page(db, home, snapshot_id, offset, limit, scope, kind, relative)[:2]


def rows(scope: str = '') -> list[dict]:
    _check(isinstance(scope, str), 'bad_param', '无效来源')
    result = []
    with _store() as (db, home):
        catalog = _catalog(db)
        for src in ([_lookup(catalog, scope)] if scope else catalog):
            try:
                checked = _validate(src, catalog, home)
                items = list(_scan(checked))
                _check(_directory(src.root) == checked.identity, 'source_stale', '扫描期间目录已变化')
            except (OSError, CliError):
                if scope:
                    raise
                continue
            result.extend(items)
    return sorted(result, key=lambda r: (-r['mtime'], r['scope'], r['relative']))


def _source_file(src, relative, version, *, metadata=False):
    _check(isinstance(version, str) and version, 'bad_param', '缺少文件代次')
    path = src.root / _relative(relative, metadata=metadata)
    return src, path, _file(path, version, source=src)


def _target(db, home, scope, relative, version, *, metadata=False):
    catalog = _catalog(db)
    src = _validate(_lookup(catalog, scope), catalog, home)
    return _source_file(src, relative, version, metadata=metadata)


def metadata_path(scope, relative, version):
    # JSON is never eligible for file serving, dragging or recycling.
    with _store() as (db, home):
        return _target(db, home, scope, relative, version, metadata=True)[1]


def resolve(scope: str, relative: str, version: str) -> Path:
    """返回刚校验的路径；跨越打开边界时调用方仍须比较 version_for(fstat)。"""
    with _store() as (db, home):
        return _target(db, home, scope, relative, version)[1]


def _digest(path, version):
    _file(path, version)
    sha = hashlib.sha256()
    with path.open('rb') as f:
        _check(version_for(os.fstat(f.fileno())) == version, 'version_conflict', '打开时文件已变化')
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            sha.update(chunk)
        st = os.fstat(f.fileno())
        _check(_regular(st) and version_for(st) == version, 'version_conflict', '读取时文件已变化')
    return sha.hexdigest()


def _hide(directory):
    # 点前缀在 Windows 不会自动隐藏；只设置本实例新建的目录。
    if os.name == 'nt':
        import ctypes
        attrs = _walk(directory).st_file_attributes | stat.FILE_ATTRIBUTE_HIDDEN
        _check(ctypes.windll.kernel32.SetFileAttributesW(str(directory), attrs),
               'storage_error', '无法隐藏来源回收目录')


def _bin_path(home, root, location, identity):
    # 只按白名单策略推导固定相对位置，绝不拿清单中的任意路径作移动目标。
    _check(location in ('state', 'source'), 'storage_error', '未知回收位置')
    folder = home / 'trash' if location == 'state' else root / _PRIVATE
    actual = _directory(folder)
    _check((location == 'state' and identity is None) or identity == actual,
           'source_stale', '回收目录身份已变化')
    if location == 'source' and os.name == 'nt':
        _check(_walk(folder).st_file_attributes & stat.FILE_ATTRIBUTE_HIDDEN,
               'storage_error', '来源回收目录已不再隐藏')
    return folder


def _reserve_bin(db, home, src, st):
    # 持清单写锁建目录。附加来源注销、再次登记或清空回收项不解除目录绑定。
    if st.st_dev == _walk(home).st_dev:
        folder = home / 'trash'
        if _walk(folder, missing=True) is None:
            folder.mkdir(mode=0o700)
        location, identity = 'state', _directory(folder)
    else:
        location = 'source'
        folder = src.root / _PRIVATE
        key = _extra_scope(src.root, src.identity)
        known = db.execute('SELECT identity FROM source_bins WHERE source_key=?', (key,)).fetchone()
        if known is None:
            _check(_walk(folder, missing=True) is None, 'restore_conflict', '来源已有未登记的同名目录或文件')
            folder.mkdir(mode=0o700)
            identity = _directory(folder)
            _hide(folder)
            db.execute('INSERT INTO source_bins VALUES(?,?)', (key, identity))
        else:
            identity = known['identity']
    _same_volume(st, _bin_path(home, src.root, location, identity))
    return location, identity


def _blob(home, r):
    trash_id = r['trash_id']
    _check(isinstance(trash_id, str) and _ID.fullmatch(trash_id), 'bad_param', '无效回收编号')
    folder = _bin_path(home, Path(r['root']), r['location'], r['bin_identity'])
    return folder / (trash_id + '.gallery-trash')


def _same_volume(st, directory):
    _check(st.st_dev == _walk(directory).st_dev, 'cross_device', '仅支持同盘回收和恢复')


def _move_no_replace(source, dest, version):
    _check(_walk(dest, missing=True) is None, 'restore_conflict', '已有同名对象，未覆盖')
    _same_volume(_file(source, version), dest.parent)
    if os.name == 'nt':
        # Windows os.rename 不设 MOVEFILE_REPLACE_EXISTING，冲突由文件系统裁定。
        os.rename(source, dest)
    elif sys.platform.startswith('linux'):
        # POSIX rename 会替换已有目标；不支持原子 NOREPLACE 时直接拒绝。
        import ctypes
        rename = getattr(ctypes.CDLL(None, use_errno=True), 'renameat2', None)
        _check(rename is not None, 'unsupported', '当前平台不支持无覆盖移动')
        if rename(-100, os.fsencode(source), -100, os.fsencode(dest), 1):
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
    else:
        raise CliError('unsupported', '当前平台不支持无覆盖移动')
    return _file(dest, version)


def _view(r):
    return dict(_row(r['scope'], r['relative'], r['version'], r['size'], r['mtime']),
                trash_id=r['trash_id'])


def _original(db, home, r):
    catalog = _catalog(db)
    src = next((s for s in catalog if s.scope == r['scope']), None)
    if src is None and not r['is_default']:
        # 仅注销的附加来源可通过清单恢复，不因此重新开放浏览。
        src = _Source(r['scope'], Path(r['root']), r['identity'])
    _check(src and src.default == bool(r['is_default']) and src.root == Path(r['root']),
           'source_stale', '请切回原输出目录后恢复')
    checked = _validate(src, catalog, home)
    _check(checked.identity == r['identity'], 'source_stale', '原目录已更换')
    return checked.root / _relative(r['relative'])


def _reconcile(db, home):
    # 只检查未完成意图；普通查询不重算整个回收站的哈希。
    changed = False
    for r in db.execute("SELECT * FROM trash WHERE phase!='active'").fetchall():
        try:
            if r['location'] == 'source':
                _original(db, home, r)  # 在访问来源内的实体前先验证原根目录。
            blob = _blob(home, r)
            if _walk(blob, missing=True) is not None:
                path, sql = blob, "UPDATE trash SET phase='active' WHERE trash_id=?"
            else:
                path, sql = _original(db, home, r), 'DELETE FROM trash WHERE trash_id=?'
            if _digest(path, r['version']) == r['sha256']:
                db.execute(sql, (r['trash_id'],))
                changed = True
        except (CliError, OSError):
            continue
    if changed:
        _bump_revision(db)


def _intent(db, trash_id, phase):
    # 预记独立提交后，另一进程可能已完成对账；持锁再认领，禁止无清单移动。
    db.execute('BEGIN IMMEDIATE')
    record = db.execute('SELECT * FROM trash WHERE trash_id=? AND phase=?', (trash_id, phase)).fetchone()
    _check(record, 'version_conflict', '回收项状态已变化，请重试')
    return record


def recycle(scope: str, relative: str, version: str) -> dict:
    with _MOVE_LOCKS[hash(str(version)) % len(_MOVE_LOCKS)], _store() as (db, home):
        src, path, st = _target(db, home, scope, relative, version)
        trash_id = uuid.uuid4().hex
        digest = _digest(path, version)
        with _LOCK, db:
            # 计算大文件哈希期间不占清单写锁。竞争失败者在预记前退出。
            db.execute('BEGIN IMMEDIATE')
            _check(_home() == home and src == _target(db, home, scope, relative, version)[0],
                   'source_stale', '来源或状态目录已变化')
            _check(not db.execute("""SELECT 1 FROM trash WHERE phase='pending' AND scope=?
                      AND relative=? AND version=?""", (scope, relative, version)).fetchone(),
                   'version_conflict', '此代文件正在回收')
            location, bin_id = _reserve_bin(db, home, src, st)
            db.execute("""INSERT INTO trash(trash_id,scope,root,identity,is_default,relative,
                          version,size,mtime,sha256,created_ns,phase,location,bin_identity)
                          VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)""",
                       (trash_id, scope, str(src.root), src.identity, src.default, relative,
                        version, st.st_size, int(st.st_mtime), digest, time.time_ns(), location, bin_id))
            db.commit()  # 移动前持久化；失败后可按文件身份和哈希对账。
            intent = _intent(db, trash_id, 'pending')
            _check(_home() == home and src == _target(db, home, scope, relative, version)[0],
                   'source_stale', '来源或状态目录已变化')
            _move_no_replace(path, _blob(home, intent), version)
            db.execute("UPDATE trash SET phase='active' WHERE trash_id=?", (trash_id,))
            _bump_revision(db)
        return dict(_row(scope, relative, version, st.st_size, st.st_mtime), trash_id=trash_id)


def trash(scope: str = '') -> list[dict]:
    _check(isinstance(scope, str), 'bad_param', '无效来源')
    with _store() as (db, _):
        return [_view(r) for r in db.execute("""SELECT * FROM trash WHERE phase='active'
                 AND (?='' OR scope=?) ORDER BY created_ns DESC,trash_id""", (scope, scope))]


def _parents(root, relative):
    parent = root
    for part in Path(relative).parts[:-1]:
        parent /= part
        if _walk(parent, missing=True) is None:
            parent.mkdir()
        _directory(parent)


def restore(trash_id: str, scope: str, relative: str, version: str) -> dict:
    with _MOVE_LOCKS[hash(str(version)) % len(_MOVE_LOCKS)], _store() as (db, home):
        _check(isinstance(trash_id, str) and _ID.fullmatch(trash_id), 'bad_param', '无效回收编号')
        r = db.execute("SELECT * FROM trash WHERE trash_id=? AND phase='active'", (trash_id,)).fetchone()
        _check(r, 'trash_not_found', '回收项不存在或已恢复')
        _check((scope, _relative(relative), version) == (r['scope'], r['relative'], r['version']),
               'version_conflict', '回收项来源、相对路径或代次不匹配')
        dest = _original(db, home, r)
        _check(_digest(_blob(home, r), version) == r['sha256'], 'trash_corrupt', '回收对象校验失败')
        with _LOCK, db:
            changed = db.execute("UPDATE trash SET phase='restoring' WHERE trash_id=? AND phase='active'",
                                 (trash_id,)).rowcount
            _check(changed == 1, 'version_conflict', '回收项已被其他操作处理')
            intent = _intent(db, trash_id, 'restoring')
            _check(_home() == home and _original(db, home, r) == dest, 'source_stale', '来源或状态目录已变化')
            _parents(Path(r['root']), relative)
            st = _move_no_replace(_blob(home, intent), dest, version)
            db.execute('DELETE FROM trash WHERE trash_id=?', (trash_id,))
            _bump_revision(db)
        return _row(scope, relative, version_for(st), st.st_size, st.st_mtime)
