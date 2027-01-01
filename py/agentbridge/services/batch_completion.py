"""批次结束后的通知标记与模型释放。只处理已终结批次，不改写投递结果。"""
from __future__ import annotations

import time

from .. import plugins, sqlite_util
from ..output import CliError, E_BAD_PARAM


_ACTIONS = ('notify', 'release_model')


def schema(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS batch_completion (
            operation_id TEXT PRIMARY KEY,
            notify INTEGER NOT NULL DEFAULT 0,
            release_model INTEGER NOT NULL DEFAULT 0,
            version INTEGER NOT NULL DEFAULT 0,
            notify_state TEXT NOT NULL DEFAULT 'off',
            release_state TEXT NOT NULL DEFAULT 'off',
            reason TEXT,
            notified_at REAL,
            released_at REAL,
            updated_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS batch_completion_waiting
            ON batch_completion(operation_id)
            WHERE notify_state='pending' OR release_state='pending';
    ''')


def normalize(value):
    if not isinstance(value, dict) or set(value) - set(_ACTIONS):
        raise CliError(E_BAD_PARAM, '完成后操作只支持通知和释放模型')
    result = {name: value.get(name, False) for name in _ACTIONS}
    if any(type(result[name]) is not bool for name in _ACTIONS):
        raise CliError(E_BAD_PARAM, '完成后操作必须明确开启或关闭')
    return result


def register(db, operation_id, config):
    notify, release_model = (config[name] for name in _ACTIONS)
    if not notify and not release_model:
        return
    now = time.time()
    db.execute('''INSERT INTO batch_completion
                  (operation_id, notify, release_model, version, notify_state, release_state, updated_at)
                  VALUES(?,?,?,0,?,?,?)''',
               (operation_id, int(notify), int(release_model),
                'pending' if notify else 'off', 'pending' if release_model else 'off', now))


def _default():
    return {
        'notify': False, 'release_model': False, 'version': 0, 'state': 'off',
        'notify_state': 'off', 'release_state': 'off', 'reason': None,
        'notified_at': None, 'released_at': None,
    }


def _state(notify, release_model, notify_state, release_state):
    enabled = ([notify_state] if notify else []) + ([release_state] if release_model else [])
    if not enabled:
        return 'off'
    if any(state in ('pending', 'sending') for state in enabled):
        return 'pending'
    if any(state in ('blocked', 'failed') for state in enabled):
        return 'error'
    if all(state == 'done' for state in enabled):
        return 'done'
    if any(state == 'done' for state in enabled):
        return 'partial'
    return 'skipped'


def describe(db, operation_id):
    row = db.execute('''SELECT notify, release_model, version, notify_state, release_state, reason,
                               notified_at, released_at
                        FROM batch_completion WHERE operation_id=?''', (operation_id,)).fetchone()
    if row is None:
        return _default()
    notify, release_model = bool(row['notify']), bool(row['release_model'])
    return {
        'notify': notify,
        'release_model': release_model,
        'version': row['version'],
        'state': _state(notify, release_model, row['notify_state'], row['release_state']),
        'notify_state': row['notify_state'],
        'release_state': row['release_state'],
        'reason': row['reason'],
        'notified_at': row['notified_at'],
        'released_at': row['released_at'],
    }


def configure(db, batch, *, notify, release_model, version):
    operation_id = batch['operation_id']
    current = db.execute('SELECT version FROM batch_completion WHERE operation_id=?',
                         (operation_id,)).fetchone()
    current_version = current['version'] if current else 0
    editable = db.execute('''SELECT 1 FROM jobs WHERE operation_id=?
                             AND status NOT IN ('completed','cancelled','failed') LIMIT 1''',
                          (operation_id,)).fetchone()
    if version != current_version or batch['cancel_requested'] or not editable:
        raise CliError('version_conflict', '批次已完成操作已变化，请刷新后重试')
    now = time.time()
    db.execute('''INSERT INTO batch_completion
                  (operation_id, notify, release_model, version, notify_state, release_state,
                   reason, notified_at, released_at, updated_at)
                  VALUES(?,?,?,?,?,?,NULL,NULL,NULL,?)
                  ON CONFLICT(operation_id) DO UPDATE SET
                    notify=excluded.notify, release_model=excluded.release_model,
                    version=excluded.version, notify_state=excluded.notify_state,
                    release_state=excluded.release_state, reason=NULL,
                    notified_at=NULL, released_at=NULL, updated_at=excluded.updated_at''',
               (operation_id, int(notify), int(release_model), version + 1,
                'pending' if notify else 'off', 'pending' if release_model else 'off', now))


def _progress(db, operation_id):
    return db.execute('''SELECT b.target, b.url, b.cancel_requested,
                                COUNT(j.job_id) AS total,
                                SUM(CASE WHEN j.status='completed' THEN 1 ELSE 0 END) AS completed,
                                SUM(CASE WHEN j.status='failed' THEN 1 ELSE 0 END) AS failed,
                                SUM(CASE WHEN j.status='cancelled' THEN 1 ELSE 0 END) AS cancelled,
                                SUM(CASE WHEN j.status NOT IN ('completed','cancelled','failed')
                                         THEN 1 ELSE 0 END) AS remaining
                         FROM batches b JOIN jobs j USING(operation_id)
                         WHERE b.operation_id=? GROUP BY b.operation_id''',
                          (operation_id,)).fetchone()


def _skip_reason(progress):
    if progress['remaining']:
        return None
    if progress['cancel_requested'] or progress['cancelled']:
        return 'cancelled'
    if progress['failed']:
        return 'failed'
    if progress['completed'] != progress['total']:
        return 'incomplete'
    return None


def _finish_terminal(db, stopping):
    operations = [row[0] for row in db.execute(
        '''SELECT operation_id FROM batch_completion
           WHERE notify_state='pending' OR release_state='pending' ''')]
    for operation_id in operations:
        if stopping():
            break
        with sqlite_util.immediate_tx(db):
            current = db.execute('''SELECT notify_state, release_state, reason, notified_at, released_at
                                    FROM batch_completion WHERE operation_id=?''', (operation_id,)).fetchone()
            if current is None or (current['notify_state'] != 'pending'
                                   and current['release_state'] != 'pending'):
                continue
            progress = _progress(db, operation_id)
            if progress is None or progress['remaining']:
                continue
            notify_state, notified_at = current['notify_state'], current['notified_at']
            release_state, reason = current['release_state'], current['reason']
            now = time.time()
            changed = False
            if notify_state == 'pending':
                notify_state, notified_at = 'done', now
                changed = True
            if release_state == 'pending':
                skipped = _skip_reason(progress)
                if skipped:
                    release_state, reason = 'skipped', skipped
                    changed = True
            if not changed:
                continue
            db.execute('''UPDATE batch_completion
                          SET notify_state=?, release_state=?, reason=?, notified_at=?,
                              released_at=?, updated_at=?
                          WHERE operation_id=?''',
                       (notify_state, release_state, reason, notified_at,
                        current['released_at'], now, operation_id))


def _note_pending(db, operation_id, reason):
    db.execute('''UPDATE batch_completion SET reason=?, updated_at=?
                  WHERE operation_id=? AND release_state='pending'
                    AND COALESCE(reason,'')<>?''',
               (reason, time.time(), operation_id, reason or ''))


def _finish_release(db, operation_id, state, reason, *, released_at=None):
    db.execute('''UPDATE batch_completion
                  SET release_state=?, reason=?, released_at=COALESCE(?,released_at), updated_at=?
                  WHERE operation_id=? AND release_state IN ('pending','sending')''',
               (state, reason, released_at, time.time(), operation_id))


def _attempt_release(db, operation_id, stopping, on_error):
    from ..comfy import ComfyClient
    from . import batch_ledger, batch_schedule, status

    lock = batch_ledger._lock(operation_id, timeout=0)
    try:
        lock.acquire()
    except TimeoutError:
        return
    try:
        row = db.execute('''SELECT b.target, b.url FROM batch_completion c
                            JOIN batches b USING(operation_id)
                            WHERE c.operation_id=? AND c.release_state='pending' ''',
                         (operation_id,)).fetchone()
        if row is None:
            return
        progress = _progress(db, operation_id)
        if progress is None or progress['remaining']:
            return
        skipped = _skip_reason(progress)
        if skipped:
            with sqlite_util.immediate_tx(db):
                _finish_release(db, operation_id, 'skipped', skipped)
            return
        # 配置与执行都只针对接管时冻结的原实例；切走当前实例不阻止释放，权限仍按原地址复核。
        try:
            url = batch_ledger._target(row['target'], row['url'], active=False)
        except CliError as exc:
            with sqlite_util.immediate_tx(db):
                _finish_release(db, operation_id, 'blocked', exc.code)
            return
        if stopping():
            return
        try:
            client = ComfyClient(base_url=url)
        except CliError as exc:
            with sqlite_util.immediate_tx(db):
                _finish_release(db, operation_id, 'failed', exc.code)
            if on_error:
                on_error('batch_completion', exc)
            return
        with client:
            if not plugins.is_local_admin_context():
                with sqlite_util.immediate_tx(db):
                    _finish_release(db, operation_id, 'blocked', 'forbidden')
                return
            try:
                idle = batch_schedule.idle(client)
            except CliError as exc:
                _note_pending(db, operation_id, exc.code)
                return
            except OSError:
                _note_pending(db, operation_id, 'comfy_io')
                return
            if not idle:
                _note_pending(db, operation_id, 'queue_busy')
                return
            if stopping():
                return
            # 先写入至多一次的执行占位，再发网络请求。进程中断后保留“待核对”，不自动重发。
            with sqlite_util.immediate_tx(db):
                current = _progress(db, operation_id)
                if current is None or current['remaining']:
                    return
                skipped = _skip_reason(current)
                if skipped:
                    _finish_release(db, operation_id, 'skipped', skipped)
                    return
                changed = db.execute('''UPDATE batch_completion
                                        SET release_state='sending', reason=NULL, updated_at=?
                                        WHERE operation_id=? AND release_state='pending' ''',
                                     (time.time(), operation_id))
                if not changed.rowcount:
                    return
            try:
                status.release_models(client)
            except (CliError, OSError) as exc:
                reason = exc.code if isinstance(exc, CliError) else 'comfy_io'
                with sqlite_util.immediate_tx(db):
                    _finish_release(db, operation_id, 'failed', reason)
                if on_error:
                    on_error('batch_completion', exc)
                return
            with sqlite_util.immediate_tx(db):
                _finish_release(db, operation_id, 'done', None, released_at=time.time())
    finally:
        lock.release()


def collect(db, stopping=lambda: False, on_error=None):
    """由现有批次 worker 调用：终结通知，并在全部成功且队列空闲时至多释放一次模型。"""
    _finish_terminal(db, stopping)
    if stopping():
        return
    pending = [row[0] for row in db.execute(
        '''SELECT c.operation_id FROM batch_completion c JOIN batches b USING(operation_id)
           WHERE c.release_state='pending' AND NOT EXISTS (
               SELECT 1 FROM jobs j WHERE j.operation_id=c.operation_id
               AND j.status NOT IN ('completed','cancelled','failed')
           ) ORDER BY b.created, b.rowid LIMIT 4''')]
    for operation_id in pending:
        if stopping():
            break
        try:
            _attempt_release(db, operation_id, stopping, on_error)
        except Exception as exc:
            if on_error is None:
                raise
            on_error('batch_completion', exc)
