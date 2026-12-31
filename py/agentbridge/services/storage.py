"""Per-instance budgets shared by previews, AI result caches and index workers."""
from __future__ import annotations

import hashlib
import json
import secrets
import stat
import threading
import time

from agentbridge import config, pathsafe
from agentbridge.filelock import FileLock, atomic_write_json
from agentbridge.output import CliError

MIB = 1024 ** 2
DEFAULTS = dict(gallery_bytes=256 * MIB, assets_bytes=256 * MIB, ai_bytes=256 * MIB,
                index_batch=40, trash_days=30)
PLAN_SECONDS = 120
_plans = {}
_lock = threading.Lock()


def ai_cache_path():
    return config.state_root() / 'ai-cache.sqlite3'


def _validate(values):
    if not isinstance(values, dict) or values.keys() != DEFAULTS.keys():
        raise CliError('bad_param', '请提供完整的空间预算。')
    for key, value in values.items():
        if key.endswith('_bytes'):
            valid = type(value) is int and 0 <= value <= 65536 * MIB and value % MIB == 0
        else:
            valid = type(value) is int and 1 <= value <= (200 if key == 'index_batch' else 3650)
        if not valid:
            raise CliError('bad_param', '空间预算或复核期限超出范围。')
    return values


def _check_file(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if pathsafe.is_reparse_info(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise CliError('path_denied', '预算文件路径不可用。')


def _read(root):
    path = root / 'storage-budgets.json'
    _check_file(path)
    try:
        data = json.loads(path.read_text('utf-8'))
        if not isinstance(data, dict) or not isinstance(data.get('revision'), str):
            raise ValueError
        return _validate(data.get('budgets')), data['revision']
    except FileNotFoundError:
        return DEFAULTS.copy(), ''
    except (OSError, ValueError, CliError) as exc:
        raise CliError('storage_error', '读取空间预算失败，请检查实例中的预算文件。') from exc


def budgets():
    return _read(config.state_root())[0]


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def snapshot():
    cfg = config.load()
    root = config.state_root(cfg=cfg)
    values, generation = _read(root)
    stamp = [cfg['active_instance'], str(root), str(config.path('output_dir', cfg=cfg)), values, generation]
    return dict(instance=cfg['active_instance'], budgets=values, revision=fingerprint(stamp))


def require_current(revision):
    if snapshot()['revision'] != revision:
        raise CliError('version_conflict', '实例或预算已更改，请刷新。')


def update(values, revision):
    _validate(values)
    root = config.state_root()
    lock = root / 'storage-budgets.lock'
    _check_file(lock)
    with FileLock(lock, required=True):
        require_current(revision)
        if config.state_root() != root:
            raise CliError('version_conflict', '实例已切换。')
        atomic_write_json(root / 'storage-budgets.json',
                          dict(revision=secrets.token_hex(16), budgets=values), sync=True)
    return dict(budgets=values)


def issue_plan(binding, expected):
    # Process-local, short-lived and one-use. A restart requires a new preview.
    token = secrets.token_hex(24)
    with _lock:
        now = time.monotonic()
        while _plans:
            oldest = next(iter(_plans))
            if len(_plans) < 128 and _plans[oldest][0] > now:
                break
            del _plans[oldest]
        _plans[token] = (now + PLAN_SECONDS, binding, expected)
    return token


def consume_plan(body, binding):
    if body.get('confirm') is not True or not isinstance(body.get('plan'), str):
        raise CliError('bad_param', '请先预览并明确确认。')
    with _lock:
        record = _plans.pop(body['plan'], None)
    if not record or record[0] <= time.monotonic() or record[1] != binding:
        raise CliError('version_conflict', '计划已失效，请重新预览。')
    return record[2]
