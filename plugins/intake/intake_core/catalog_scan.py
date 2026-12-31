"""按实例和目录续扫图片。队列只存待处理位置，来源、正本及变更仍由 AssetIndex 管理。"""
from __future__ import annotations

import hashlib
import os
import stat
import struct
import zlib
from itertools import islice
from pathlib import Path

from . import api, inspect_media, resources
from .errors import CliError
from .lib_io import _lib_lock


_SCHEMA = (
    '''CREATE TABLE IF NOT EXISTS catalog_scan_jobs (
        target TEXT PRIMARY KEY, full INTEGER NOT NULL, offline INTEGER NOT NULL,
        generation INTEGER NOT NULL, checking INTEGER NOT NULL)''',
    '''CREATE TABLE IF NOT EXISTS catalog_scan_queue (
        target TEXT NOT NULL, kind TEXT NOT NULL, entry TEXT NOT NULL,
        PRIMARY KEY(target,kind,entry)) WITHOUT ROWID''',
    '''CREATE TABLE IF NOT EXISTS catalog_scan_files (
        target TEXT NOT NULL, path TEXT NOT NULL, stamp TEXT NOT NULL,
        asset_id INTEGER NOT NULL REFERENCES assets(id), generation INTEGER NOT NULL,
        PRIMARY KEY(target,path)) WITHOUT ROWID''',
    'CREATE INDEX IF NOT EXISTS catalog_scan_owner ON catalog_scan_files(target,asset_id,generation)',
    'CREATE INDEX IF NOT EXISTS catalog_scan_root ON dedupe(external_root) WHERE external_root IS NOT NULL',
)


def _target(state, settings, body):
    kind = body.get('root', 'output')
    if kind == 'output' and 'library' not in body:
        paths = api._HOST_PATHS.get()
        output = paths.output if paths else api._OUTPUT_DIR
        if output is None:
            raise CliError('not_found', '当前实例没有配置输出目录。')
        root = Path(output).absolute()
        return root, root
    library = body.get('library')
    if kind != 'library' or not isinstance(library, str) or not library or len(library) > 256:
        raise CliError('bad_param', '请选择当前实例的输出目录或已启用的画风库。')
    vault = api.vault_or_none(None, settings)
    loader = api.libs.load_registry if vault else api.libs.load_registry_lenient
    try:
        libraries = loader(api.registry_path(state), vault)
    except CliError as error:
        raise CliError(error.code, '无法读取画风库登记信息。') from None
    for item in libraries:
        if item.get('id') == library and item.get('type') == 'style-md' and item.get('enabled') is not False:
            root = Path(item['path'])
            return root, root / 'images'
    raise CliError('not_found', '当前实例没有启用此画风库。')


def _allowed(path, folder, excluded):
    if not path.is_relative_to(folder) or any(path.is_relative_to(base) for base in excluded):
        return False
    if any(part.startswith('.') or part.casefold() in ('tmp', 'temp', 'uploads')
           for part in path.relative_to(folder).parts):
        return False
    try:
        return path.resolve() == path
    except (OSError, RuntimeError):
        # Python 3.10–3.12 解析成环链接会抛 RuntimeError。
        return False


def _regular(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
        raise CliError('path_denied', '只允许读取普通文件。')
    return info


def _begin(index, target, full, offline, folder, background):
    with index._transaction(write=True) as db:
        for statement in _SCHEMA:
            db.execute(statement)
        job = db.execute('SELECT * FROM catalog_scan_jobs WHERE target=?', (target,)).fetchone()
        if job and job['full'] and background and not full:
            raise CliError('version_conflict', '此目录有未完成的全量核对，请手动继续。')
        if job and job['offline'] == offline and (job['full'] or not full):
            return job
        # 重新连接时丢弃中断的离线核对队列，保留最近的文件指纹和全部资源记录。
        db.execute('DELETE FROM catalog_scan_queue WHERE target=?', (target,))
        db.execute('INSERT OR REPLACE INTO catalog_scan_jobs VALUES(?,?,?,random(),0)', (target, full, offline))
        if not offline:
            db.execute("INSERT INTO catalog_scan_queue VALUES(?,'dir',?)", (target, str(folder)))
        return db.execute('SELECT * FROM catalog_scan_jobs WHERE target=?', (target,)).fetchone()


def _children(directory, folder, excluded, target):
    if not _allowed(directory, folder, excluded):
        raise CliError('path_denied', '扫描目录已经变更。')
    with os.scandir(directory) as entries:
        for entry in entries:
            path = Path(entry.path)
            if entry.is_symlink() or entry.name.startswith('.') or path in excluded:
                continue
            if entry.is_dir(follow_symlinks=False):
                if _allowed(path, folder, excluded):
                    yield target, 'dir', str(path)
            elif path.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp') and entry.is_file(follow_symlinks=False):
                yield target, 'file', str(path)


def _expand(index, target, folder, excluded, result):
    # 枚举放在写事务外。目录最后出队，中断后重扫可安全补齐已入队的部分。
    with index._transaction() as db:
        row = db.execute("SELECT entry FROM catalog_scan_queue WHERE target=? AND kind='dir' LIMIT 1",
                         (target,)).fetchone()
    if not row:
        return False
    entries = _children(Path(row[0]), folder, excluded, target)
    try:
        while chunk := list(islice(entries, 256)):
            with index._transaction(write=True) as db:
                db.executemany('INSERT OR IGNORE INTO catalog_scan_queue VALUES(?,?,?)', chunk)
    except OSError:
        _error(result, 'directory_unavailable')
    except CliError as error:
        _error(result, error.code)
    finally:
        entries.close()
    with index._transaction(write=True) as db:
        db.execute("DELETE FROM catalog_scan_queue WHERE target=? AND kind='dir' AND entry=?", (target, row[0]))
    return True


def _read(index, path, root):
    raw = inspect_media.read_image_file(path)
    try:
        checked = inspect_media.validate_image_bytes(raw)
        parsed = inspect_media.parse_checked(checked)
        return index.import_image(path, external_root=root, expected_version=hashlib.sha256(raw).hexdigest(),
                                  preview=resources._preview_bytes(checked),
                                  prompt=resources.prompt_data(parsed) if parsed['ok'] else None)
    except (struct.error, ValueError, zlib.error, OverflowError):
        raise CliError('invalid_image', '无法解析图片或保存其参数。') from None


def _visit(index, row, root, folder, excluded, job, result):
    path = Path(row['entry'])
    if not _allowed(path, folder, excluded):
        raise CliError('path_denied', '图片位置已变更。')
    info = _regular(path)
    stamp = f'{info.st_size}:{info.st_mtime_ns}:{info.st_ino}'
    if not job['full'] and stamp == row['stamp']:
        key = row['asset_id']
        result['unchanged'] += 1
    else:
        saved = _read(index, path, root)
        key = saved['id']
        result['duplicates' if saved['duplicate'] else 'imported'] += 1
    return job['target'], row['entry'], stamp, key, job['generation']


def _error(result, code):
    errors = result['errors']
    errors[code] = errors.get(code, 0) + 1
    result['skipped'] += 1


def _files(index, job, root, folder, excluded, limit, result):
    target = job['target']
    with index._transaction() as db:
        rows = db.execute('''SELECT q.entry,f.stamp,f.asset_id FROM catalog_scan_queue q
            LEFT JOIN catalog_scan_files f ON f.target=q.target AND f.path=q.entry
            WHERE q.target=? AND q.kind='file' ORDER BY q.entry LIMIT ?''', (target, limit)).fetchall()
    seen = []
    for row in rows:
        try:
            seen.append(_visit(index, row, root, folder, excluded, job, result))
        except CliError as error:
            _error(result, error.code)
        except OSError:
            _error(result, 'image_unavailable')
    if rows:
        # 资源先提交。断电后重复导入仍按内容去重，进度与指纹一起提交，绝不跳过未完成项。
        with index._transaction(write=True) as db:
            db.executemany('INSERT OR REPLACE INTO catalog_scan_files VALUES(?,?,?,?,?)', seen)
            db.executemany("DELETE FROM catalog_scan_queue WHERE target=? AND kind='file' AND entry=?",
                           ((target, row['entry']) for row in rows))
    result['processed'] += len(rows)


def _ready(index, job, root, folder):
    target = job['target']
    with index._transaction(write=True) as db:
        if db.execute('SELECT 1 FROM catalog_scan_queue WHERE target=? LIMIT 1', (target,)).fetchone():
            return False
        prefix = str(folder).rstrip(os.sep) + os.sep
        # 先收齐这一轮的副本，再核对原位置。修改过的同名文件保留为另一版本。
        db.execute('''INSERT INTO catalog_scan_queue
            SELECT ?, 'check', a.id FROM dedupe d JOIN variants v ON v.sha256=d.sha256
            JOIN assets a ON a.id=v.asset_id
            LEFT JOIN catalog_scan_files f ON f.target=? AND f.path=d.external_path AND f.generation=?
            WHERE d.external_root=? AND v.role='original' AND a.deleted_at IS NULL
                AND substr(d.external_path,1,length(?))=?
                AND (f.path IS NULL OR (f.asset_id=a.id AND a.last_status!='available')
                     OR (f.asset_id!=a.id AND (a.last_status!='modified' OR EXISTS(
                          SELECT 1 FROM catalog_scan_files WHERE target=? AND asset_id=a.id AND generation=?))))''',
                   (target, target, job['generation'], str(root), prefix, prefix, target, job['generation']))
        db.execute('UPDATE catalog_scan_jobs SET checking=1 WHERE target=?', (target,))
        return True


def _check(index, job, key, root, folder, excluded, result):
    obj = index.image_variant(key, 'original')
    if not obj or obj['external_root'] != str(root):
        return
    location = Path(obj['external_path'])
    if not _allowed(location, folder, excluded):
        raise CliError('path_denied', '原位置已不在本次扫描范围。')
    if job['offline']:
        # 未挂载的画风库可能暂时不在允许读取的根列表里。此处只标记状态，不尝试读盘。
        with index._transaction(write=True) as db:
            row = db.execute('SELECT change_seq FROM assets WHERE id=?', (key,)).fetchone()
            if row[0] == obj['change_seq'] and obj['last_status'] != 'offline':
                index._touch(db, key, 'offline')
        return
    if location.exists():
        _regular(location)
    status = index.check(key)['status']
    if status not in ('missing', 'modified'):
        return
    with index._transaction() as db:
        other = db.execute('''SELECT path FROM catalog_scan_files
            WHERE target=? AND asset_id=? AND generation=? AND path!=? LIMIT 1''',
                           (job['target'], key, job['generation'], str(location))).fetchone()
    if other:
        candidate = Path(other[0])
        if not _allowed(candidate, folder, excluded):
            raise CliError('path_denied', '候选文件位置已变更。')
        _regular(candidate)
        # relocate 再核实当前文件内容与原版本完全一致才更新位置。
        if index.relocate(key, candidate, root, expected_path=location)['changed']:
            result['relocated'] += 1


def _verify(index, job, root, folder, excluded, limit, result):
    target = job['target']
    with index._transaction() as db:
        rows = db.execute("SELECT entry FROM catalog_scan_queue WHERE target=? AND kind='check' LIMIT ?",
                          (target, limit + 1)).fetchall()
    for row in rows[:limit]:
        try:
            _check(index, job, int(row[0]), root, folder, excluded, result)
        except CliError as error:
            _error(result, error.code)
        except OSError:
            _error(result, 'image_unavailable')
        result['checked'] += 1
    done = len(rows) <= limit
    with index._transaction(write=True) as db:
        db.executemany("DELETE FROM catalog_scan_queue WHERE target=? AND kind='check' AND entry=?",
                       ((target, row[0]) for row in rows[:limit]))
        if done:
            db.execute('DELETE FROM catalog_scan_jobs WHERE target=?', (target,))
            if not job['offline']:
                db.execute('DELETE FROM catalog_scan_files WHERE target=? AND generation!=?',
                           (target, job['generation']))
    result['done'] = done


def scan(index, state, settings, body):
    limit = body.get('limit', 40)
    full = body.get('full', False)
    background = body.get('background', False)
    if (set(body) - {'action', 'scope', 'instance', 'root', 'library', 'limit', 'full', 'background'}
            or type(full) is not bool or type(background) is not bool
            or type(limit) is not int or not 1 <= limit <= 200):
        raise CliError('bad_param', '请指定扫描目标、布尔值 full 和 background 以及 1 至 200 的整数批量。')
    root, folder = _target(state, settings, body)
    paths = resources.paths(state, settings)
    excluded = (paths['original_image_dir'], paths['preview_dir'], index.database, state / 'uploads', state / 'thumbs')
    if not root.is_absolute() or not _allowed(folder, folder, excluded):
        raise CliError('path_denied', '此目录不能用于扫描。')
    offline = not root.is_dir()
    if not offline and root not in index.external_roots():
        raise CliError('path_denied', '扫描目录不在当前实例的授权范围。')
    target = resources.index_scope(root) + ':' + resources.index_scope(folder)
    with _lib_lock(index.database.with_name(index.database.name + '.scan')):
        job = _begin(index, target, full, offline, folder, background)
        result = dict(scope=body['scope'], full=bool(job['full']), offline=offline, done=False, errors={},
                      processed=0, imported=0, unchanged=0, duplicates=0, relocated=0, skipped=0, checked=0)
        if not job['checking']:
            for expanded in range(limit + 1):
                _files(index, job, root, folder, excluded, limit - result['processed'], result)
                if result['processed'] == limit or expanded == limit:
                    break
                if not _expand(index, target, folder, excluded, result):
                    break
            if not _ready(index, job, root, folder):
                return result
        _verify(index, job, root, folder, excluded, limit - result['processed'], result)
        return result
