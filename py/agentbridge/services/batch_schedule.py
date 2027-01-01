"""批次账本内的等待顺序。只调度尚未认领的项，不撤回上游任务。"""
from __future__ import annotations

from datetime import datetime
import re
import time

from ..output import CliError, E_BAD_PARAM


_PRIORITIES = ('preview', 'low', 'normal', 'high', 'front')
_TIME = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]{1,3})?'
                   r'(?:Z|[+-](?:0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)')


def schema(db):
    # 无调度记录的旧批次默认普通优先级，保留原整批派发契约。
    db.executescript('''
        CREATE TABLE IF NOT EXISTS batch_schedule (
            operation_id TEXT PRIMARY KEY, priority INTEGER NOT NULL, front_order INTEGER NOT NULL,
            scheduled_at TEXT, due REAL, schedule_version INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS batch_front ON batch_schedule(front_order);
        CREATE INDEX IF NOT EXISTS batch_waiting ON jobs(operation_id) WHERE status='accepted';
        CREATE INDEX IF NOT EXISTS batch_sending ON jobs(operation_id)
            WHERE status IN ('submitting','submitted','running','receipt_unknown');
    ''')
    if db.execute('PRAGMA user_version').fetchone()[0] < 3:
        # 旧预览账本还没有调度记录，升级后仍须排在普通创作后面。
        db.execute('''INSERT OR IGNORE INTO batch_schedule(operation_id, priority, front_order, schedule_version)
                      SELECT DISTINCT operation_id, 0, 0, 0 FROM preview_items''')


def _due(value):
    if not isinstance(value, str) or not _TIME.fullmatch(value) or value.endswith('-00:00'):
        raise CliError(E_BAD_PARAM, '请提供带时区的完整开始时间')
    try:
        stamp = datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
    except (ValueError, OverflowError, OSError) as exc:
        raise CliError(E_BAD_PARAM, '定时开始时间无效') from exc
    if stamp <= time.time():
        raise CliError(E_BAD_PARAM, '请设置未来的开始时间')
    return stamp


def _priority(value):
    if value not in _PRIORITIES[1:]:
        raise CliError(E_BAD_PARAM, '请选择插队、高、普通或低优先级')
    return _PRIORITIES.index(value)


def _front_order(db, priority):
    if priority != _PRIORITIES.index('front'):
        return 0
    return db.execute('SELECT COALESCE(MAX(front_order),0)+1 FROM batch_schedule').fetchone()[0]


def plan(request, *, preview):
    # 仅在冻结前验证未来时刻。上传图片期间到时的任务落账后即可派发。
    if not preview and 'priority' not in request and 'scheduled_at' not in request:
        return None
    priority = 0 if preview else _priority(request.get('priority', 'normal'))
    due = _due(request['scheduled_at']) if 'scheduled_at' in request else None
    return priority, request.get('scheduled_at'), due


def register(db, operation, schedule):
    if schedule is None:
        return
    priority, start, due = schedule
    db.execute('''INSERT INTO batch_schedule(operation_id, priority, front_order, scheduled_at, due, schedule_version)
                  VALUES(?,?,?,?,?,0)''', (operation, priority, _front_order(db, priority), start, due))


def change(db, batch, payload):
    field = 'priority' if payload['action'] == 'priority' else 'scheduled_at'
    version = payload.get('schedule_version')
    if (set(payload) != {'operation_id', 'action', 'schedule_version', field}
            or type(version) is not int or version < 0):
        raise CliError(E_BAD_PARAM, '请核对批次调度参数和版本')
    operation = batch['operation_id']
    if batch['priority'] == 0:
        raise CliError(E_BAD_PARAM, '补图在普通创作之后自动派发')
    if (version != batch['schedule_version'] or batch['cancel_requested'] or not db.execute(
            "SELECT 1 FROM jobs WHERE operation_id=? AND status='accepted' LIMIT 1", (operation,)).fetchone()):
        raise CliError('version_conflict', '批次已变化或没有待派发任务，请刷新后重试')
    priority, order = batch['priority'], batch['front_order']
    start, due = batch['scheduled_at'], batch['due']
    if field == 'priority':
        priority = _priority(payload[field])
        order = _front_order(db, priority)
    else:
        start = payload[field]
        due = None if start is None else _due(start)
    db.execute('''INSERT OR REPLACE INTO batch_schedule
                  (operation_id, priority, front_order, scheduled_at, due, schedule_version)
                  VALUES(?,?,?,?,?,?)''', (operation, priority, order, start, due, version + 1))


# 列表和发送前认领共享同一排序。旧记录按原接管时间及 rowid 稳定排序。
_WAITING = '''FROM batches b LEFT JOIN batch_schedule s USING(operation_id)
              WHERE b.operation_id IN (SELECT operation_id FROM jobs WHERE status='accepted')
              AND NOT b.paused AND NOT b.cancel_requested AND (s.due IS NULL OR s.due<=?)'''
_ORDER = 'COALESCE(s.priority,2) DESC, COALESCE(s.front_order,0) DESC, b.created, b.rowid'
_RANKS = f'''SELECT b.operation_id, ROW_NUMBER() OVER (PARTITION BY b.target,b.url ORDER BY {_ORDER}) AS rank
             {_WAITING}'''


def positions(db):
    return dict(db.execute(_RANKS, (time.time(),)))


def recovery_order(db):
    # 在途项必须核对。旧批按原方式推进，新调度仅尝试各实例队首，最后读取其余摘要。
    return db.execute(f'''WITH ranks AS ({_RANKS}), active AS (
                              SELECT operation_id, MAX(status!='accepted') AS pending FROM jobs
                              WHERE status NOT IN ('completed','cancelled','failed') GROUP BY operation_id
                          )
                          SELECT b.operation_id,
                                 s.operation_id IS NOT NULL AND NOT pending AND rank IS NOT 1 AS waiting
                          FROM active JOIN batches b USING(operation_id)
                          LEFT JOIN batch_schedule s USING(operation_id) LEFT JOIN ranks USING(operation_id)
                          ORDER BY waiting, pending DESC, rank IS NULL, rank, b.created, b.rowid''',
                      (time.time(),)).fetchall()


def describe(db, batch, waiting, ranks):
    position = None
    if waiting and not batch['paused']:
        if ranks is None:
            ranks = positions(db)
        position = ranks.get(batch['operation_id'])
    return dict(priority=_PRIORITIES[batch['priority']], scheduled_at=batch['scheduled_at'],
                schedule_version=batch['schedule_version'], queue_position=position)


def eligible(db, batch):
    """预检前快速检查，认领事务内再查一次，防止改期、插队或另一批先占位。"""
    # 原整批接口也要给调度队首让行，但另一旧批次的故障不能阻断它的单独派发。
    head = db.execute(f'''SELECT b.operation_id, s.schedule_version {_WAITING}
                          AND b.target=? AND b.url=? AND (? OR s.operation_id IS NOT NULL OR b.operation_id=?)
                          ORDER BY {_ORDER} LIMIT 1''',
                      (time.time(), batch['target'], batch['url'], batch['managed'], batch['operation_id'])).fetchone()
    if not head or head[0] != batch['operation_id'] or (head[1] or 0) != batch['schedule_version']:
        return False
    # 旧调用方可连续提交。开启调度后，正在认领或已有调度记录的任务须让行。
    # 旧批次回执待核时仍可派发普通创作，补图须等所有在途项核清。
    busy = db.execute('''SELECT 1 FROM jobs j JOIN batches b USING(operation_id)
                         LEFT JOIN batch_schedule s USING(operation_id)
                         WHERE j.status IN ('submitting','submitted','running','receipt_unknown') AND b.url=?
                         AND (? OR j.status='submitting' OR s.operation_id IS NOT NULL) LIMIT 1''',
                      (batch['url'], batch['priority'] == 0)).fetchone()
    return busy is None


def idle(client):
    snapshot = client.queue()
    if not isinstance(snapshot, dict) or not all(isinstance(snapshot.get(k), list)
                                                for k in ('queue_running', 'queue_pending')):
        raise CliError('bad_queue', '无法核对上游空闲状态')
    return not snapshot['queue_running'] and not snapshot['queue_pending']
