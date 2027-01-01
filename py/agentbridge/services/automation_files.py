"""按需扫描实例输入图片，并以批次账本事件防止重复投递。"""
from __future__ import annotations

import bisect
import hashlib
import io
import os
from pathlib import Path
import re
import stat
import time

from .. import config, pathsafe, registry, sqlite_util
from ..output import CliError, E_BAD_PARAM
from . import batch_ledger, original_files

MAX_EVENTS = 8
SETTLE_SECONDS = 2.0
INVALID_RETRY_SECONDS = 30.0
_SUFFIXES = frozenset({'.png', '.jpg', '.jpeg', '.webp'})
_SHA256 = re.compile(r'[0-9a-f]{64}\Z')


def schema(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS automation_file_watches (
            instance TEXT NOT NULL, watch_id TEXT NOT NULL, root TEXT NOT NULL, root_signature TEXT NOT NULL,
            baseline_complete INTEGER NOT NULL DEFAULT 0, cursor TEXT NOT NULL DEFAULT '',
            PRIMARY KEY(instance, watch_id));
        CREATE TABLE IF NOT EXISTS automation_file_states (
            instance TEXT NOT NULL, watch_id TEXT NOT NULL, relative_key TEXT NOT NULL,
            signature TEXT NOT NULL, observed_at REAL NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('baseline','observing','stable')),
            PRIMARY KEY(instance, watch_id, relative_key));
        CREATE TABLE IF NOT EXISTS automation_file_events (
            event_id TEXT PRIMARY KEY, instance TEXT NOT NULL, watch_id TEXT NOT NULL,
            relative_key TEXT NOT NULL, relative_path TEXT NOT NULL, absolute_path TEXT NOT NULL,
            signature TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
            stable_at REAL NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('ready','consumed','superseded')));
        CREATE INDEX IF NOT EXISTS automation_file_events_ready
            ON automation_file_events(state, instance, watch_id, stable_at, event_id);
        CREATE TRIGGER IF NOT EXISTS flow_watch_cleanup AFTER DELETE ON flow_watch BEGIN
            DELETE FROM automation_file_states WHERE watch_id=OLD.watch_id;
            DELETE FROM automation_file_events WHERE watch_id=OLD.watch_id;
            DELETE FROM automation_file_watches WHERE watch_id=OLD.watch_id;
        END;''')


def _key(path):
    return os.path.normcase(os.path.abspath(os.path.realpath(os.fspath(path))))


def _same(left, right):
    return _key(left) == _key(right)


def _within(parent, child):
    try:
        return os.path.commonpath([_key(parent), _key(child)]) == _key(parent)
    except ValueError:
        return False


def _validated_root(instance, raw):
    if not isinstance(raw, (str, os.PathLike)):
        raise CliError('path_denied', '请选择实例输入目录中的独立图片文件夹。')
    try:
        text = os.fspath(raw)
        path = Path(text)
        if (not path.is_absolute() or '\x00' in text or text.startswith(('\\\\', '//'))
                or (os.name == 'nt' and ':' in text[2:])):
            raise ValueError
        root = path.resolve(strict=True)
        info = root.lstat()
    except (OSError, RuntimeError, TypeError, ValueError) as exc:
        raise CliError('path_denied', '请选择实例输入目录中的独立图片文件夹。') from exc
    if (os.path.normcase(os.path.abspath(text)) != os.path.normcase(str(root))
            or not stat.S_ISDIR(info.st_mode) or pathsafe.is_reparse_info(info)):
        raise CliError('path_denied', '监听目录不能是链接、联接或非普通文件夹')
    cfg = config.load()
    selected = next((item for item in cfg.get('instances', []) if item.get('id') == instance), None)
    input_dir = config.path('input_dir', cfg=selected) if selected is not None else None
    if input_dir is None:
        raise CliError('instance_not_found' if selected is None else 'path_denied',
                       '找不到对应计算实例或输入目录')
    input_dir = Path(os.path.realpath(input_dir))
    outputs = [config.path('output_dir', cfg=item) for item in cfg.get('instances', [])]
    protected = [Path(os.path.realpath(item or Path.cwd() / 'output')) for item in outputs]
    # Other instances may use a child folder as their input root.
    for item in cfg['instances']:
        folder = config.path('input_dir', cfg=item)
        if folder and _within(root, folder):
            raise CliError('path_denied', '监听目录不能包含实例输入根目录')
    protected.append(Path(os.path.realpath(config.global_state_root(cfg=cfg))))
    if (_same(root, input_dir) or not _within(input_dir, root)
            or any(_within(root, item) or _within(item, root) for item in protected)):
        raise CliError('path_denied', '监听目录须是 input 下独立子目录且不得与输出或状态目录重叠')
    return root, info, input_dir


def _allowed(name):
    if not registry.valid_input_ref(name) or name.lower().startswith(('.', '~$', 'mimi-flow-')):
        return False
    path = Path(name)
    return path.suffix.lower() in _SUFFIXES and not path.stem.lower().endswith(('.tmp', '.temp', '.part'))


def _entry(root, item):
    if not _allowed(item.name):
        return None
    path, key = root / item.name, os.path.normcase(item.name)
    try:
        info = path.lstat() if os.name == 'nt' else item.stat(follow_symlinks=False)
    except (OSError, RuntimeError, TypeError, ValueError):
        return key, None
    if not stat.S_ISREG(info.st_mode) or pathsafe.is_reparse_info(info):
        return key, None
    signature = '\0'.join(map(str, (info.st_dev, info.st_ino, info.st_size,
                                    info.st_mtime_ns, info.st_ctime_ns)))
    return key, {'path': path, 'name': item.name, 'key': key, 'signature': signature,
                 'size': int(info.st_size), 'nlink': int(info.st_nlink)}


def _eligible(entry):
    return (entry is not None and entry['nlink'] == 1
            and 0 < entry['size'] <= original_files.MAX_BYTES)


def _image_digest(path, name, size):
    with original_files.reader(path, size) as stream:
        raw = stream.read(size + 1)
    if len(raw) != size:
        raise CliError('version_conflict', '图片在读取期间已变化。')
    if name.lower().endswith('.webp') and int.from_bytes(raw[4:8], 'little') + 8 != size:
        raise CliError('bad_param', 'WebP 图片长度与声明不符。')
    return original_files.inspect_image(raw, name)


def _watch(db, instance, watch_id):
    return db.execute('''SELECT root, root_signature, baseline_complete, cursor
                         FROM automation_file_watches WHERE instance=? AND watch_id=?''',
                      (instance, watch_id)).fetchone()


def _states(db, instance, watch_id):
    return {row['relative_key']: row for row in db.execute(
        '''SELECT relative_key, signature, observed_at, state
               FROM automation_file_states WHERE instance=? AND watch_id=?''',
        (instance, watch_id))}


def _put_state(db, instance, watch_id, key, signature, now, state):
    db.execute('''INSERT INTO automation_file_states
                  (instance, watch_id, relative_key, signature, observed_at, state)
                  VALUES(?,?,?,?,?,?)
                  ON CONFLICT(instance, watch_id, relative_key) DO UPDATE SET
                    signature=excluded.signature, observed_at=excluded.observed_at,
                    state=excluded.state''',
               (instance, watch_id, key, signature, now, state))


def _supersede(db, instance, watch_id, key):
    db.execute('''UPDATE automation_file_events SET state='superseded'
                  WHERE instance=? AND watch_id=? AND relative_key=? AND state='ready' ''',
               (instance, watch_id, key))


def _drop_state(db, instance, watch_id, key):
    db.execute('DELETE FROM automation_file_states WHERE instance=? AND watch_id=? AND relative_key=?',
               (instance, watch_id, key))
    _supersede(db, instance, watch_id, key)


def _publish(db, instance, watch_id, entry, digest, now):
    material = '\0'.join((instance, watch_id, entry['key'], digest))
    event_id = 'file-' + hashlib.sha256(material.encode('utf-8')).hexdigest()
    db.execute('''INSERT INTO automation_file_events
                  (event_id, instance, watch_id, relative_key, relative_path, absolute_path,
                   signature, size, sha256, stable_at, state)
                  VALUES(?,?,?,?,?,?,?,?,?,?,'ready')
                  ON CONFLICT(event_id) DO UPDATE SET
                    state='ready', stable_at=excluded.stable_at, absolute_path=excluded.absolute_path,
                    relative_path=excluded.relative_path, signature=excluded.signature
                  WHERE automation_file_events.state='superseded' ''',
               (event_id, instance, watch_id, entry['key'], entry['name'], str(entry['path']),
                entry['signature'], entry['size'], digest, now))


def _ready(db, instance, watch_id):
    rows = db.execute('''SELECT event_id, instance, watch_id, absolute_path, relative_path,
                               signature, size, sha256, stable_at
                        FROM automation_file_events
                        WHERE state='ready' AND instance=? AND watch_id=?
                        ORDER BY stable_at, event_id LIMIT ?''',
                 (instance, watch_id, MAX_EVENTS))
    result = []
    for row in rows:
        device, inode, _size, mtime_ns, ctime_ns = map(int, row['signature'].split('\0'))
        result.append({
            'event_id': row['event_id'], 'instance': row['instance'],
            'watch_id': row['watch_id'], 'absolute_path': row['absolute_path'],
            'relative_path': row['relative_path'], 'device': device, 'inode': inode,
            'size': int(row['size']), 'mtime_ns': mtime_ns, 'ctime_ns': ctime_ns,
            'sha256': row['sha256'], 'stable_at': row['stable_at'],
        })
    return result


def scan(db, *, instance, watch_id, root, enable=None):
    """首次建立基线；此后单轮最多校验八个候选，并按游标公平轮转。"""
    root, root_info, _ = _validated_root(instance, root)
    now, root_text = time.time(), str(root)
    root_signature = f'{root_info.st_dev}\0{root_info.st_ino}'
    with sqlite_util.read_tx(db):
        watch, states = _watch(db, instance, watch_id), {}
        if watch is not None:
            states = _states(db, instance, watch_id)
    if watch is not None and (not _same(watch['root'], root_text)
                              or watch['root_signature'] != root_signature):
        raise CliError('version_conflict', '监听目录绑定已变化，请重新创建监听')
    if enable is None and (watch is None or not watch['baseline_complete']):
        raise CliError('baseline_required', '请先完成监听目录的首次基线扫描')

    cursor = watch['cursor'] if watch is not None and watch['baseline_complete'] else ''
    current, slot = {}, []
    try:
        with os.scandir(root) as iterator:
            for item in iterator:
                parsed = _entry(root, item)
                if parsed is None:
                    continue
                key, entry = parsed
                if len(current) >= 10000:
                    raise CliError('too_many_files', '监听目录最多支持一万张图片')
                current[key] = entry
                if not watch or not watch['baseline_complete'] or not _eligible(entry):
                    continue
                previous = states.get(key)
                if (previous is not None and previous['state'] == 'observing'
                        and previous['signature'] == entry['signature']
                        and now - float(previous['observed_at']) >= SETTLE_SECONDS):
                    rank = (0 if key > cursor else 1, key)
                    bisect.insort(slot, (rank, entry))
                    if len(slot) > MAX_EVENTS:
                        slot.pop()
    except OSError as exc:
        raise CliError('path_denied', '无法读取监听目录') from exc

    chosen = [entry for _, entry in slot]
    digests, failed = {}, set()
    for entry in chosen:
        try:
            digests[entry['key']] = _image_digest(entry['path'], entry['name'], entry['size'])
        except (CliError, OSError):
            failed.add(entry['key'])

    with sqlite_util.immediate_tx(db):
        fresh = _watch(db, instance, watch_id)
        if fresh is None:
            if enable is None:
                return {'events': []}  # Disabled during this scan.
            enable()
            db.execute('''INSERT INTO automation_file_watches
                          (instance, watch_id, root, root_signature, baseline_complete, cursor)
                          VALUES(?,?,?,?,0,'')''',
                       (instance, watch_id, root_text, root_signature))
            baseline = True
        else:
            if not _same(fresh['root'], root_text) or fresh['root_signature'] != root_signature:
                raise CliError('version_conflict', '监听目录绑定已变化，请重新创建监听')
            baseline = not bool(fresh['baseline_complete'])
        if baseline:
            for entry in current.values():
                if _eligible(entry):
                    _put_state(db, instance, watch_id, entry['key'], entry['signature'], now, 'baseline')
            db.execute('UPDATE automation_file_watches SET baseline_complete=1 '
                       'WHERE instance=? AND watch_id=?', (instance, watch_id))
        else:
            stored = _states(db, instance, watch_id)
            for key, entry in current.items():
                previous = stored.get(key)
                if not _eligible(entry):
                    if previous is not None:
                        _drop_state(db, instance, watch_id, key)
                        stored.pop(key)
                elif previous is None or previous['signature'] != entry['signature']:
                    _put_state(db, instance, watch_id, key, entry['signature'], now, 'observing')
                    if previous is not None:
                        _supersede(db, instance, watch_id, key)
                    stored[key] = {'relative_key': key, 'signature': entry['signature'],
                                   'observed_at': now, 'state': 'observing'}
            for key in set(stored) - set(current):
                _drop_state(db, instance, watch_id, key)
                stored.pop(key)
            for entry in chosen:
                row = stored.get(entry['key'])
                if (row is None or row['state'] != 'observing'
                        or row['signature'] != entry['signature']
                        or now - float(row['observed_at']) < SETTLE_SECONDS):
                    continue
                if entry['key'] in digests:
                    digest = digests[entry['key']]
                    db.execute("UPDATE automation_file_states SET state='stable' "
                               'WHERE instance=? AND watch_id=? AND relative_key=?',
                               (instance, watch_id, entry['key']))
                    _publish(db, instance, watch_id, entry, digest, now)
                elif entry['key'] in failed:
                    db.execute('UPDATE automation_file_states SET observed_at=? '
                               'WHERE instance=? AND watch_id=? AND relative_key=?',
                               (now + INVALID_RETRY_SECONDS - SETTLE_SECONDS, instance, watch_id, entry['key']))
            if chosen and fresh is not None and fresh['cursor'] == cursor:
                db.execute('UPDATE automation_file_watches SET cursor=? '
                           'WHERE instance=? AND watch_id=?',
                           (chosen[-1]['key'], instance, watch_id))
    events = _ready(db, instance, watch_id)
    for event in events:
        event['root_signature'] = root_signature
    return {'events': events}


def acknowledge(db, event_ids):
    """确认已接管的事件；未确认事件在后续扫描中继续返回。"""
    if not isinstance(event_ids, (list, tuple, set, frozenset)) or len(event_ids) > 64:
        raise CliError(E_BAD_PARAM, '请提供需要确认的文件事件')
    clean = [batch_ledger._identifier(value) for value in event_ids]
    count = 0
    with sqlite_util.immediate_tx(db):
        for event_id in clean:
            cursor = db.execute("UPDATE automation_file_events SET state='consumed' "
                                "WHERE event_id=? AND state='ready'", (event_id,))
            count += max(cursor.rowcount, 0)
    return {'acknowledged': count}


def _check_event(instance, root, event):
    """在读取前复核事件与原输入目录、文件身份的绑定。"""
    if not isinstance(event, dict) or event.get('instance') != instance:
        raise CliError('version_conflict', '文件事件不属于当前计算实例')
    safe_root, root_info, input_dir = _validated_root(instance, root)
    if 'root_signature' in event and event['root_signature'] != f'{root_info.st_dev}\0{root_info.st_ino}':
        raise CliError('version_conflict', '监听目录已变化，请重新创建监听')
    name = event.get('relative_path')
    if (not isinstance(name, str) or not _allowed(name) or Path(name).name != name
            or '/' in name or '\\' in name or '\x00' in name):
        raise CliError('path_denied', '文件事件路径无效')
    path = safe_root / name
    if not isinstance(event.get('absolute_path'), str) or not _same(path, event['absolute_path']):
        raise CliError('version_conflict', '文件事件不属于当前监听目录')
    fields = ('device', 'inode', 'size', 'mtime_ns', 'ctime_ns')
    values = [event.get(field) for field in fields]
    if any(type(value) is not int for value in values):
        raise CliError(E_BAD_PARAM, '文件事件内容无效')
    device, inode, size, mtime_ns, ctime_ns = values
    digest = event.get('sha256')
    if (not 0 < size <= original_files.MAX_BYTES or not isinstance(digest, str)
            or not _SHA256.fullmatch(digest)):
        raise CliError(E_BAD_PARAM, '文件事件内容无效')
    original_files._directory(input_dir)
    destination = input_dir / ('mimi-flow-' + digest + path.suffix.lower())
    if destination.exists():
        original_files.verify(destination, digest, size)
        return None, destination
    safe_path = pathsafe.resolve_within(safe_root, path)
    if safe_path is None or not _same(safe_path, path):
        raise CliError('path_denied', '文件事件路径无效')
    try:
        info = path.lstat()
    except OSError as exc:
        raise CliError('version_conflict', '文件事件已变化，请重新等待写入稳定') from exc
    signature = '\0'.join(map(str, (info.st_dev, info.st_ino, info.st_size,
                                    info.st_mtime_ns, info.st_ctime_ns)))
    expected = '\0'.join(map(str, (device, inode, size, mtime_ns, ctime_ns)))
    if (not stat.S_ISREG(info.st_mode) or pathsafe.is_reparse_info(info)
            or info.st_nlink != 1 or signature != expected):
        raise CliError('version_conflict', '文件事件已变化，请重新等待写入稳定')
    if not _within(input_dir, path):
        raise CliError('version_conflict', '图片事件已变化，请重新等待写入稳定')
    return path, destination


def freeze(instance, root, event):
    """Give queued jobs immutable content even if the watched name gets overwritten."""
    source, destination = _check_event(instance, root, event)
    if source is not None:
        digest = event['sha256']
        raw = original_files.verify(source, digest, event['size'], read=True)
        original_files.publish(io.BytesIO(raw), destination, digest, len(raw), event['event_id'])
    return destination.name
