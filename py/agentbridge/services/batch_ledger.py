"""后台批次服务。操作跨实例可查，执行与回执只属于接管时的实例。"""
from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Callable
from contextlib import closing, contextmanager, nullcontext
from contextvars import ContextVar
import hashlib
import json
import sqlite3
import time
import uuid

from .. import config, plugins, registry, remote, sqlite_util
from ..comfy import _MEDIA_KIND
from ..comfy_media import _safe_filename, _safe_subfolder
from ..filelock import FileLock
from ..output import CliError, E_BAD_PARAM, E_VALIDATION, E_WF_INVALID
from . import batch_completion, batch_schedule, batch_snapshot, preview_jobs, queue, run_api, work_index
from .batch_snapshot import encode as _encode

MAX_BATCH = 50
MAX_RECENT = 100
BATCH_NOT_FOUND = 'batch_not_found'
_FINAL = {'completed', 'cancelled', 'failed'}
_UNPREPARED = object()
_gateway = ContextVar('batch_gateway', default=None)


@contextmanager
def gateway_access(name):
    """标准流网关核准本次调用后，只开放对应能力和当前回环实例。"""
    if (name not in ('batch.accept', 'batch.get') or _gateway.get() is not None
            or plugins.current_role() is not None or plugins.current_remote() is not None):
        raise CliError('forbidden', '仅允许本机网关调用')
    target = run_api.submission_target()
    if not remote.url_loopback(target[1]):
        raise CliError('not_local', '网关仅支持本机实例')
    token = _gateway.set((name, target))
    try:
        yield
    finally:
        _gateway.reset(token)


def _check_gateway_target(target, url):
    scope = _gateway.get()
    if scope and scope[1] != (target, url):
        raise CliError('target_changed', '请核对并切回原计算实例')


def _schema(db):
    if db.execute('PRAGMA user_version').fetchone()[0] > 3:
        raise CliError('ledger_version', '请使用支持此批次账本的新版程序')
    db.executescript("""
        CREATE TABLE IF NOT EXISTS batches (
            operation_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL UNIQUE,
            target TEXT NOT NULL, url TEXT NOT NULL, created REAL NOT NULL,
            paused INTEGER NOT NULL DEFAULT 0, cancel_requested INTEGER NOT NULL DEFAULT 0,
            request_hash TEXT NOT NULL, request TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS jobs (
            job_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, position INTEGER NOT NULL,
            workflow TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'accepted', prompt_id TEXT,
            cancel_requested INTEGER NOT NULL DEFAULT 0, cancel_sent INTEGER NOT NULL DEFAULT 0,
            code TEXT, graph_hash TEXT NOT NULL, outputs TEXT,
            UNIQUE(operation_id, position)
        );
        CREATE TABLE IF NOT EXISTS snapshots (
            job_id TEXT PRIMARY KEY, params TEXT NOT NULL, graph TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS work_objects (
            object_id TEXT PRIMARY KEY, body TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS work_inputs (
            job_id TEXT PRIMARY KEY, template_id TEXT NOT NULL, spec_id TEXT NOT NULL,
            mode TEXT NOT NULL CHECK(mode IN ('graph','template'))
        );
        CREATE TABLE IF NOT EXISTS batch_drafts (
            operation_id TEXT PRIMARY KEY, workflow TEXT NOT NULL, content TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS relay_uploads (
            operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, prepared TEXT NOT NULL, ref TEXT
        );
        CREATE TABLE IF NOT EXISTS blocks (
            operation_id TEXT PRIMARY KEY, code TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS original_pending (
            instance TEXT NOT NULL, job_id TEXT NOT NULL, output_index INTEGER NOT NULL,
            sha256 TEXT, bytes INTEGER, error TEXT, PRIMARY KEY(job_id, output_index)
        );
        CREATE INDEX IF NOT EXISTS original_queue ON original_pending(instance, error);
        CREATE INDEX IF NOT EXISTS original_ready ON original_pending(error) WHERE error IS NULL;
        CREATE TABLE IF NOT EXISTS original_settings (
            instance TEXT PRIMARY KEY, locations TEXT NOT NULL, revision TEXT NOT NULL, migration TEXT
        );
        CREATE TABLE IF NOT EXISTS originals (
            instance TEXT NOT NULL, work_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, output_index INTEGER NOT NULL,
            library TEXT NOT NULL, root TEXT NOT NULL, root_id TEXT NOT NULL,
            sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, suffix TEXT NOT NULL,
            UNIQUE(job_id, output_index)
        );
        CREATE INDEX IF NOT EXISTS original_inventory ON originals(instance, library, root);
        CREATE INDEX IF NOT EXISTS batch_created ON batches(created);
        CREATE INDEX IF NOT EXISTS receipts ON jobs(prompt_id) WHERE prompt_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS unfinished ON jobs(operation_id)
            WHERE status NOT IN ('completed','cancelled','failed');
    """)
    _original_sources(db)
    work_index.schema(db)
    preview_jobs.schema(db)
    batch_schedule.schema(db)
    batch_completion.schema(db)
    from . import batch_flow
    batch_flow.schema(db)
    db.execute('PRAGMA user_version=3')


def _original_sources(db):
    # Index unresolved output coordinates once, including receipts written by older hosts.
    # A new completion and its coordinate become visible together, even during an archive read.
    with sqlite_util.immediate_tx(db):
        db.execute('''CREATE VIEW IF NOT EXISTS original_candidates AS
            SELECT j.job_id, item.key AS output_index, lower(rtrim(b.url, '/')) AS server,
                   lower(coalesce(json_extract(item.value,'$.subfolder'),'') || '/' ||
                         json_extract(item.value,'$.filename')) AS relative
            FROM jobs j JOIN batches b USING(operation_id), json_each(j.outputs) item
            WHERE j.status='completed' AND json_extract(item.value,'$.kind')='image'
              AND json_extract(item.value,'$.type')='output' AND json_extract(b.request,'$.purpose') IS NOT 'preview'
              AND NOT EXISTS (SELECT 1 FROM originals o WHERE o.job_id=j.job_id AND o.output_index=item.key)''')
        db.execute('CREATE TABLE IF NOT EXISTS original_sources AS SELECT * FROM original_candidates')
        db.execute('CREATE INDEX IF NOT EXISTS original_path ON original_sources(server,relative)')
        db.execute('CREATE UNIQUE INDEX IF NOT EXISTS original_item ON original_sources(job_id,output_index)')
        for name, event in (('original_insert', 'INSERT'), ('original_update', 'UPDATE OF status')):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {name} AFTER {event} ON jobs
                WHEN NEW.status='completed' AND NEW.outputs IS NOT NULL BEGIN
                    INSERT OR IGNORE INTO original_sources SELECT * FROM original_candidates WHERE job_id=NEW.job_id;
                END''')


@contextmanager
def _ledger(capability=None):
    scope = _gateway.get()
    if scope is not None:
        if (scope[0] != capability or plugins.current_role() is not None or plugins.current_remote() is not None):
            raise CliError('forbidden', '超出本次网关授权范围')
    elif not plugins.is_local_admin_context():
        raise CliError('forbidden', '批次服务仅限本机管理员')
    try:
        path = config.global_state_dir('batches') / 'ledger.sqlite3'
        with closing(sqlite_util.connect(path)) as db:
            sqlite_util.ensure_schema(db, path, 'batches-v3-schedule-previews-completion-flow', _schema)
            db.row_factory = sqlite3.Row
            yield db
    except (sqlite3.Error, OSError) as exc:
        raise CliError('ledger_error', '批次账本读写失败', '请按原操作 ID 查询接管状态') from exc


def _lock(operation_id, *, timeout):
    # 同一操作的准备、投递和重启核对互斥。进程退出后系统释放锁，暂停与查询无需等网络。
    key = hashlib.sha256(operation_id.encode()).hexdigest()
    return FileLock(config.global_state_dir('batches/locks') / (key + '.lock'), timeout=timeout, required=True)


def work_input(db, job_id):
    """仅供本机管理员在账本内查阅、恢复或接力。"""
    if _gateway.get() is not None or not plugins.is_local_admin_context():
        raise CliError('forbidden', '作品快照仅限本机管理员')
    return batch_snapshot.read(db, _identifier(job_id))


def _identifier(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 200 or value.strip() != value or not value.isprintable():
        raise CliError(E_BAD_PARAM, '批次标识无效')
    return value


def _target(target, url=None, *, active=True):
    cfg = config.load()
    instance = next((item for item in cfg['instances'] if item['id'] == target), None)
    if (not instance or (url is not None and instance['comfy_url'] != url)
            or (active and cfg['active_instance'] != target)):
        raise CliError('target_changed', '请核对并切回原计算实例')
    _check_gateway_target(target, instance['comfy_url'])
    remote.check_allowed(instance['comfy_url'], cfg, instance)
    return instance['comfy_url']


def _batch(db, operation_id):
    row = db.execute('''SELECT batch_id, operation_id, target, url, paused, cancel_requested, created, code AS blocked,
                               s.operation_id IS NOT NULL AS managed, COALESCE(s.priority,2) AS priority,
                               COALESCE(s.front_order,0) AS front_order, s.scheduled_at, s.due,
                               COALESCE(s.schedule_version,0) AS schedule_version
                        FROM batches LEFT JOIN blocks USING(operation_id)
                        LEFT JOIN batch_schedule s USING(operation_id)
                        WHERE operation_id=?''', (_identifier(operation_id),)).fetchone()
    if row is None:
        raise CliError(BATCH_NOT_FOUND, '找不到对应批次')
    _check_gateway_target(row['target'], row['url'])
    return row


def _summary(db, operation_id, include_inputs=False, *, ranks=None):
    with sqlite_util.read_tx(db):
        batch = _batch(db, operation_id)
        result = {k: batch[k] for k in ('operation_id', 'batch_id', 'target', 'created')}
        result.update(paused=bool(batch['paused']), cancel_requested=bool(batch['cancel_requested']))
        items = []
        for row in db.execute('''SELECT job_id, workflow, status, prompt_id, cancel_requested, code, outputs
                                 FROM jobs WHERE operation_id=? ORDER BY position''', (operation_id,)):
            item = dict(row)
            item['cancel_requested'] = bool(row['cancel_requested'])
            item['outputs'] = json.loads(row['outputs']) if row['outputs'] else []
            items.append(item)
        counts = Counter(item['status'] for item in items)
        result.update(batch_schedule.describe(db, batch, counts['accepted'], ranks))
        result['after_complete'] = batch_completion.describe(db, operation_id)
        if include_inputs:
            request = db.execute('SELECT request FROM batches WHERE operation_id=?', (operation_id,)).fetchone()
            result['request'] = json.loads(request[0])
            snapshots = db.execute('''SELECT params, graph_hash FROM jobs JOIN snapshots USING(job_id)
                                      WHERE operation_id=? ORDER BY position''', (operation_id,))
            for item, snapshot in zip(items, snapshots, strict=True):
                item.update(params=json.loads(snapshot['params']), graph_hash=snapshot['graph_hash'])
    progress = {'total': len(items), 'done': sum(counts[state] for state in _FINAL)}
    finished = progress['done'] == progress['total']
    if batch['blocked'] and not finished:
        result['blocked'] = batch['blocked']
    if counts['receipt_unknown']:
        status = 'receipt_unknown'
    elif not finished and result['cancel_requested']:
        status = 'cancel_requested'
    elif result['paused'] and counts['accepted']:
        status = 'paused'
    else:
        priority = ('submitting', 'running', 'submitted', 'accepted', 'failed', 'cancelled', 'completed')
        status = next(key for key in priority if counts[key])
    return dict(result, status=status, finished=finished, counts=dict(counts), progress=progress, items=items)


def get(operation_id: str, *, include_inputs: bool = False) -> dict:
    """纯本地查询。显式读取输入时附原请求、最终参数和执行图版本。"""
    with _ledger(None if include_inputs else 'batch.get') as db:
        return _summary(db, operation_id, include_inputs)


def recent(limit: int = 20) -> list[dict]:
    """最近 limit 个批次及全部未结束批次，同一读快照内去重。"""
    with _ledger() as db, sqlite_util.read_tx(db):
        if type(limit) is not int or not 0 <= limit <= MAX_RECENT:
            raise CliError(E_BAD_PARAM, f'最近批次数须为 0 至 {MAX_RECENT}')
        operations = db.execute('''WITH latest AS (
                                      SELECT operation_id FROM batches ORDER BY created DESC, rowid DESC LIMIT ?
                                  )
                                  SELECT operation_id FROM batches WHERE operation_id IN (
                                      SELECT operation_id FROM latest UNION SELECT operation_id FROM jobs
                                      WHERE status NOT IN ('completed','cancelled','failed')
                                  ) ORDER BY created DESC, rowid DESC''', (limit,))
        ranks = batch_schedule.positions(db)
        return [_summary(db, row[0], ranks=ranks) for row in operations]


def tray(paused=None):
    """托盘聚合只读状态列。批量控制及其摘要在同一事务中完成。"""
    transaction = sqlite_util.read_tx if paused is None else sqlite_util.immediate_tx
    with _ledger() as db, transaction(db):
        if paused is not None:
            db.execute('''UPDATE batches SET paused=? WHERE NOT cancel_requested AND operation_id IN (
                              SELECT operation_id FROM jobs WHERE status NOT IN ('completed','cancelled','failed')
                          )''', (paused,))
        row = db.execute('''SELECT COUNT(*) AS active, COALESCE(SUM(paused),0) AS paused,
                                   COALESCE(SUM(remaining),0) AS remaining, COALESCE(SUM(unknowns),0) AS receipt_unknown
                            FROM batches JOIN (
                                SELECT operation_id, COUNT(*) AS remaining, SUM(status='receipt_unknown') AS unknowns
                                FROM jobs WHERE status NOT IN ('completed','cancelled','failed') GROUP BY operation_id
                            ) USING(operation_id)''').fetchone()
        return dict(row)


def _check_prepared(prepared, workflow):
    if not isinstance(prepared, dict):
        raise CliError(E_BAD_PARAM, '请提供对应工作流的未提交预检结果')
    spec = prepared.get('frozen_spec', prepared.get('spec'))
    if (prepared.get('submitted') is not False or not isinstance(spec, dict) or spec.get('id') != workflow
            or not isinstance(prepared.get('params'), dict)):
        raise CliError(E_BAD_PARAM, '请提供对应工作流的未提交预检结果')
    graph = prepared.get('graph')
    if not isinstance(graph, dict) or not graph or any(
        not isinstance(node, dict) or not isinstance(node.get('class_type'), str)
        or not node['class_type'].strip() or not isinstance(node.get('inputs'), dict) for node in graph.values()
    ):
        raise CliError(E_WF_INVALID, '执行图无效')
    registry.validate_workflow_value(graph)
    registry.validate_workflow_value(prepared['params'])


def _freeze(db, request, url, prepared, drafts, *, preview):
    target = request['target']
    jobs, snapshots = [], batch_snapshot.Snapshots()
    if preview:
        preview_jobs.check_destination(request, url)
    with (run_api.BatchClient(base_url=url) if prepared is _UNPREPARED else nullcontext()) as client:
        for position, item in enumerate(request['items']):
            _target(target, url)
            result = prepared
            if prepared is _UNPREPARED:
                options = {'expected_template': request['template']} if preview else {}
                result = run_api.prepare_submission(item['workflow'], item['params'], client=client,
                                                    include_defaults=True, **options)
            _check_prepared(result, item['workflow'])
            job_id = uuid.uuid4().hex
            if preview:
                preview_jobs.tag_outputs(result, job_id)
            links = drafts.get(item['workflow'], {})
            referenced = any(links.get(key) or item.get(key) for key in (
                'project', 'applied', 'materials', 'references', 'selected', 'recipe', 'resource', 'draw'))
            graph_hash = snapshots.add(db, job_id, result, registered=prepared is _UNPREPARED,
                                       referenced=referenced and not preview)
            jobs.append((job_id, request['operation_id'], position, item['workflow'], graph_hash))
    _target(target, url)
    return jobs, snapshots


def _existing(db, operation_id, digest):
    row = db.execute('SELECT request_hash, target, url FROM batches WHERE operation_id=?', (operation_id,)).fetchone()
    if row is None:
        return None
    _check_gateway_target(row['target'], row['url'])
    if row[0] != digest:
        raise CliError('operation_conflict', '操作 ID 已用于其他输入', '请核对原批次')
    return _summary(db, operation_id)


def accept(request: dict) -> dict:
    """先按原始输入去重；整批图与抽取结果提交成功后才返回 accepted。"""
    return _accept(request, _UNPREPARED)


def accept_prepared(request: dict, prepared: dict | Callable[[sqlite3.Connection, str, str], dict],
                    *, on_accept=None) -> dict:
    """受信适配器传预检结果或锁内工厂 (db, url, digest)。幂等键只取原始输入。"""
    return _accept(request, prepared, on_accept=on_accept)


def _accept(request, prepared, *, preview=False, on_accept=None):
    with _ledger('batch.accept' if prepared is _UNPREPARED and not preview else None) as db:
        if not isinstance(request, dict):
            raise CliError(E_BAD_PARAM, '批次必须是 JSON 对象')
        if (request.get('purpose') == 'preview') != preview:
            raise CliError(E_BAD_PARAM, '请从素材库预览并确认补图')
        registry.validate_workflow_value(request)
        raw = _encode(request)
        request = json.loads(raw)
        operation_id = _identifier(request.get('operation_id'))
        digest = hashlib.sha256(raw).hexdigest()
        existing = _existing(db, operation_id, digest)
        if existing:
            return existing
        target = _identifier(request.get('target'))
        if not isinstance(request.get('items'), list) or not 1 <= len(request['items']) <= MAX_BATCH:
            raise CliError(E_BAD_PARAM, f'批次须包含 1 至 {MAX_BATCH} 项')
        if prepared is not _UNPREPARED and len(request['items']) != 1:
            raise CliError(E_BAD_PARAM, '预检结果只能接管单项任务')
        if prepared is not _UNPREPARED or 'draft_id' in request or 'revision' in request:
            _identifier(request.get('draft_id'))
            if type(request.get('revision')) is not int or request['revision'] < 0:
                raise CliError(E_BAD_PARAM, '草稿版本无效')
        for position, item in enumerate(request['items']):
            if (not isinstance(item, dict) or not isinstance(item.get('workflow'), str)
                    or not item['workflow'].strip() or not isinstance(item.get('params'), dict)
                    or not isinstance(item.get('draw', {}), dict)):
                raise CliError(E_BAD_PARAM, '请核对工作流、参数和抽取结果')
            if 'graph' in request or 'prepared' in request or 'graph' in item or 'prepared' in item:
                raise CliError(E_BAD_PARAM, '批次请求不能直接指定执行图或预检结果')
            if 'preview' in item and not preview:
                raise CliError(E_BAD_PARAM, '请从素材库确认补图目标')
            if 'origin' in item and (prepared is _UNPREPARED or not isinstance(item['origin'], dict)):
                raise CliError(E_BAD_PARAM, '作品来源只能由接力服务登记')
            if 'draw' in item and item.get('origin', {}).get('action') not in ('retry', 'reseed'):
                work_index.validate_draw(item['draw'], len(request['items']), [position])
        after_complete = (batch_completion.normalize(request['after_complete'])
                          if 'after_complete' in request else None)
        lock = _lock(operation_id, timeout=30)
        try:
            lock.acquire()
        except TimeoutError as exc:
            existing = _existing(db, operation_id, digest)
            if existing:
                return existing
            raise CliError('batch_busy', '批次正在接管，请按原操作 ID 查询') from exc
        try:
            existing = _existing(db, operation_id, digest)
            if existing:
                return existing
            factory = callable(prepared)
            pending = db.execute('SELECT request_hash FROM relay_uploads WHERE operation_id=?',
                                 (operation_id,)).fetchone()
            if pending and (not factory or pending[0] != digest):
                raise CliError('operation_conflict', '操作 ID 已用于其他输入', '请核对原批次')
            schedule = batch_schedule.plan(request, preview=preview)
            url = _target(target)
            if factory:
                prepared = prepared(db, url, digest)
            drafts = {} if _gateway.get() else batch_snapshot.capture_draft(request, prepared)
            jobs, snapshots = _freeze(db, request, url, prepared, drafts, preview=preview)
            with sqlite_util.immediate_tx(db):
                db.execute('''INSERT INTO batches(operation_id, batch_id, target, url, created, request_hash, request)
                              VALUES(?,?,?,?,?,?,?)''',
                           (operation_id, uuid.uuid4().hex, target, url, time.time(), digest, raw.decode()))
                batch_schedule.register(db, operation_id, schedule)
                if after_complete is not None:
                    batch_completion.register(db, operation_id, after_complete)
                db.executemany('''INSERT INTO jobs(job_id, operation_id, position, workflow, graph_hash)
                                  VALUES(?,?,?,?,?)''', jobs)
                snapshots.write(db, request, drafts)
                if preview:
                    preview_jobs.record(db, request, jobs)
                if on_accept:
                    on_accept(db, operation_id, url)
                if factory:
                    db.execute('DELETE FROM relay_uploads WHERE operation_id=?', (operation_id,))
            return _summary(db, operation_id)
        finally:
            lock.release()


def reschedule(payload):
    with _ledger() as db, sqlite_util.immediate_tx(db):
        batch = _batch(db, payload.get('operation_id'))
        _target(batch['target'], batch['url'])
        batch_schedule.change(db, batch, payload)
        return _summary(db, batch['operation_id'])


def configure_completion(payload):
    expected = {'operation_id', 'action', 'after_complete_version', 'notify', 'release_model'}
    version = payload.get('after_complete_version')
    if (set(payload) != expected or payload.get('action') != 'after_complete'
            or type(version) is not int or version < 0
            or type(payload.get('notify')) is not bool
            or type(payload.get('release_model')) is not bool):
        raise CliError(E_BAD_PARAM, '请核对完成后操作参数和版本')
    with _ledger() as db, sqlite_util.immediate_tx(db):
        batch = _batch(db, payload['operation_id'])
        _target(batch['target'], batch['url'])
        batch_completion.configure(db, batch, notify=payload['notify'],
                                   release_model=payload['release_model'], version=version)
        return _summary(db, batch['operation_id'])


def _set_paused(operation_id, paused):
    with _ledger() as db, sqlite_util.immediate_tx(db):
        db.execute('UPDATE batches SET paused=? WHERE operation_id=? AND NOT cancel_requested',
                   (paused, _identifier(operation_id)))
        return _summary(db, operation_id)


def pause(operation_id: str) -> dict:
    return _set_paused(operation_id, True)


def resume(operation_id: str) -> dict:
    return _set_paused(operation_id, False)


def request_cancel(db, operation_id, job_id=None):
    """与调用方的停止标记在同一写事务提交。"""
    _batch(db, operation_id)
    if job_id is None:
        db.execute('UPDATE batches SET cancel_requested=1, paused=0 WHERE operation_id=?', (operation_id,))
    elif not db.execute('SELECT 1 FROM jobs WHERE operation_id=? AND job_id=?',
                        (operation_id, _identifier(job_id))).fetchone():
        raise CliError('not_found', '找不到对应子任务')
    db.execute('''UPDATE jobs SET cancel_requested=1,
                  status=CASE WHEN status='accepted' THEN 'cancelled' ELSE status END
                  WHERE operation_id=? AND (? IS NULL OR job_id=?)
                  AND status NOT IN ('completed','failed','cancelled')''', (operation_id, job_id, job_id))


def cancel(operation_id: str, *, job_id: str | None = None, defer: bool = False) -> dict:
    """未发项立即取消。defer 时仅登记上游取消请求，交由后台核对。"""
    with _ledger() as db:
        with sqlite_util.immediate_tx(db):
            request_cancel(db, operation_id, job_id)
            if defer:
                return _summary(db, operation_id)
        return _process(db, operation_id, check=True, limit=0)


class _Stopped(Exception):
    """预检期间调度条件发生了变化。"""


def _claim(db, batch, job, stopping, client):
    if batch['managed'] and not batch_schedule.idle(client):
        raise _Stopped
    _target(batch['target'], batch['url'])
    with sqlite_util.immediate_tx(db):
        if stopping() or not batch_schedule.eligible(db, batch):
            raise _Stopped
        changed = db.execute('''UPDATE jobs SET status='submitting' WHERE job_id=? AND status='accepted'
                                AND NOT cancel_requested AND operation_id IN
                                (SELECT operation_id FROM batches WHERE operation_id=? AND NOT paused)''',
                             (job['job_id'], batch['operation_id']))
        if not changed.rowcount:
            raise _Stopped


def _record(db, batch, job, status, pid=None, *, code=None, outputs=None):
    with sqlite_util.immediate_tx(db):
        if pid and job['prompt_id'] is None:
            other = db.execute('''SELECT 1 FROM jobs JOIN batches USING(operation_id)
                                  WHERE prompt_id=? AND url=? AND job_id<>?''',
                               (pid, batch['url'], job['job_id'])).fetchone()
            if other:
                status, pid, code, outputs = 'receipt_unknown', None, 'duplicate_receipt', None
        changed = db.execute('''UPDATE jobs SET status=?, prompt_id=?, code=?, outputs=?
                                 WHERE job_id=? AND status NOT IN ('cancelled','failed','completed')''',
                             (status, pid, code, json.dumps(outputs) if outputs else None, job['job_id']))
        if changed.rowcount and status == 'completed' and outputs:
            # Commit the intent with the receipt. No file or network I/O under the ledger lock.
            db.execute('''INSERT INTO original_pending(instance,job_id,output_index)
                          SELECT ?, job_id, output_index FROM original_sources WHERE job_id=?''',
                       (batch['target'], job['job_id']))


def _dispatch(db, batch, client, limit, stopping):
    operation_id = batch['operation_id']
    target = (batch['target'], batch['url'])
    if not batch_schedule.eligible(db, batch):
        return
    if batch['managed']:
        if not batch_schedule.idle(client):
            return
        limit = 1
    for _ in range(limit):
        if stopping():
            break
        job = db.execute('''SELECT jobs.* FROM jobs JOIN batches USING(operation_id)
                            WHERE operation_id=? AND status='accepted' AND NOT paused
                            ORDER BY position LIMIT 1''', (operation_id,)).fetchone()
        if job is None:
            break
        _target(*target)
        prepared = work_input(db, job['job_id'])
        try:
            result = run_api.submit_prepared(
                prepared, validate=True, expected_target=target, client=client,
                expected_graph_hash=job['graph_hash'], receipt_job_id=job['job_id'],
                before_send=lambda: _claim(db, batch, job, stopping, client))
        except _Stopped:
            break
        except CliError as exc:
            if exc.code == 'receipt_unknown':
                _record(db, batch, job, 'receipt_unknown', code=exc.code)
            elif exc.code in (E_VALIDATION, 'prompt_rejected'):
                _record(db, batch, job, 'failed', code=exc.code)
            else:
                raise
        else:
            _record(db, batch, job, 'submitted', result['prompt_id'])


def _outputs(history):
    # 只保留上游文件引用。切实例后不能用当前 output_dir 解析旧实例的产物。
    nodes = history.get('outputs')
    if not isinstance(nodes, dict):
        return []
    outputs = []
    for node, fields in nodes.items():
        if not isinstance(fields, dict):
            continue
        for key, values in fields.items():
            if not isinstance(values, list):
                continue
            for value in values:
                if not isinstance(value, dict) or value.get('type', 'output') != 'output':
                    continue
                name = value.get('filename')
                folder = _safe_subfolder(value.get('subfolder'))
                if _safe_filename(name) and folder is not None:
                    outputs.append(dict(node=node, kind=_MEDIA_KIND.get(key, 'file'), filename=name,
                                        subfolder=folder, type='output'))
    return outputs


def _terminal(history):
    status = history.get('status')
    if not isinstance(status, dict):
        return None
    state = status.get('status_str')
    messages = status.get('messages', [])
    if not isinstance(messages, list):
        return None
    events = [entry[0] for entry in messages if isinstance(entry, list) and entry]
    if state == 'cancelled' or 'execution_interrupted' in events:
        return 'cancelled'
    if state in ('error', 'failed') or 'execution_error' in events:
        return 'failed'
    if state in ('success', 'completed') and status.get('completed', True) is True:
        return 'completed'
    return None


def _tag(row):
    if isinstance(row, list) and len(row) > 3 and isinstance(row[3], dict):
        return row[3].get('bridge_job_id')
    return None


def _matches(job, pid, row):
    if row is None:
        return pid == job['prompt_id']
    if not isinstance(row, list) or len(row) < 2 or row[1] != pid:
        return False
    if _tag(row) not in (None, job['job_id']):
        return False
    if not job['prompt_id'] and (_tag(row) != job['job_id'] or len(row) < 3):
        return False
    if len(row) < 3 or row[2] is None:
        return pid == job['prompt_id']
    return hashlib.sha256(_encode(row[2])).hexdigest() == job['graph_hash']


def _evidence(client, jobs, stopping):
    live = defaultdict(list)
    candidates = defaultdict(set)
    snapshot = client.queue()
    for key, status in (('queue_running', 'running'), ('queue_pending', 'submitted')):
        rows = snapshot.get(key) if isinstance(snapshot, dict) else None
        if not isinstance(rows, list):
            raise CliError('bad_queue', '队列快照不完整')
        for row in rows:
            if not isinstance(row, list) or len(row) < 2 or not queue._valid_id(row[1]):
                raise CliError('bad_queue', '队列条目无效')
            live[row[1]].append((status, row))
            if isinstance(_tag(row), str):
                candidates[_tag(row)].add(row[1])
    history = {}
    if stopping():
        return
    if any(job['prompt_id'] not in live for job in jobs):
        history = client.history_all(limit=MAX_BATCH * 2)
        if not isinstance(history, dict):
            raise CliError('bad_history', '历史快照无效')
        for pid, record in history.items():
            tag = _tag(record.get('prompt')) if isinstance(record, dict) else None
            if isinstance(tag, str):
                candidates[tag].add(pid)
    for job in jobs:
        if stopping():
            return
        # 图和种子都可能相同。丢失回执时必须有唯一的本次投递标记及一致的图。
        pid = job['prompt_id']
        if not pid:
            matches = candidates[job['job_id']]
            if len(matches) != 1:
                continue
            pid = next(iter(matches))
        if not queue._valid_id(pid):
            continue
        entries = live.get(pid, [])
        if len(entries) > 1 or (entries and not _matches(job, pid, entries[0][1])):
            continue
        record = history.get(pid)
        if pid not in history and not entries:
            data = client.get('/history/' + pid)
            if not isinstance(data, dict):
                raise CliError('bad_history', '历史记录无效')
            record = data.get(pid)
        if record is not None:
            if (not isinstance(record, dict) or record.get('prompt_id', pid) != pid
                    or not _matches(job, pid, record.get('prompt'))):
                continue
            terminal = _terminal(record)
            if terminal:
                yield job, pid, terminal, _outputs(record)
                continue
        if entries or record:
            status = entries[0][0] if entries else 'submitted'
            yield job, pid, status, []


def _cancel_upstream(db, batch, job, client, pid, status, stopping):
    _target(batch['target'], batch['url'], active=False)
    directed = client.has_jobs_api()
    if not directed and status != 'submitted':
        return
    if not directed and queue._lookup_queue(client, pid)[0] != 'pending':
        return
    _target(batch['target'], batch['url'], active=False)
    # 取消写请求本身也可能丢失回执。先占位，后续核对只读。
    with sqlite_util.immediate_tx(db):
        if stopping():
            return
        sent = db.execute('''UPDATE jobs SET cancel_sent=1 WHERE job_id=? AND prompt_id=?
                             AND cancel_requested AND NOT cancel_sent''', (job['job_id'], pid))
        if not sent.rowcount:
            return
    if directed:
        reply = client.post('/api/jobs/' + pid + '/cancel', {})
        confirmed = (isinstance(reply, dict) and reply.get('cancelled') is True
                     and reply.get('prompt_id', pid) == pid and not reply.get('error'))
    else:
        client.delete_queued([pid])
        confirmed = queue._lookup_queue(client, pid)[0] is None and client.get('/history/' + pid) == {}
    if confirmed:
        _record(db, batch, job, 'cancelled', pid)


def _reconcile(db, batch, client, jobs, stopping):
    for job, pid, status, outputs in _evidence(client, jobs, stopping):
        if status == 'submitted' and job['status'] == 'running':
            status = 'running'
        if status != job['status']:
            _record(db, batch, job, status, pid, outputs=outputs)
        if job['cancel_requested'] and not job['cancel_sent'] and status not in _FINAL:
            _cancel_upstream(db, batch, job, client, pid, status, stopping)


def _process(db, operation_id, *, check, limit, stopping=lambda: False):
    batch = _batch(db, operation_id)
    lock = _lock(operation_id, timeout=0)
    try:
        lock.acquire()
    except TimeoutError:
        return dict(_summary(db, operation_id), busy=True)
    try:
        blocked = _advance(db, batch, check, limit, stopping)
        if blocked != batch['blocked']:
            with sqlite_util.immediate_tx(db):
                if blocked:
                    db.execute('INSERT OR REPLACE INTO blocks VALUES(?,?)', (operation_id, blocked))
                else:
                    db.execute('DELETE FROM blocks WHERE operation_id=?', (operation_id,))
    finally:
        lock.release()
    return _summary(db, operation_id)


def _advance(db, batch, check, limit, stopping):
    operation_id = batch['operation_id']
    blocked = None
    try:
        with sqlite_util.immediate_tx(db):
            db.execute("""UPDATE jobs SET status='receipt_unknown', code='receipt_unknown'
                          WHERE operation_id=? AND status='submitting'""", (operation_id,))
        jobs = db.execute('''SELECT job_id, graph_hash, status, prompt_id, cancel_requested, cancel_sent FROM jobs
                             WHERE operation_id=? AND status NOT IN ('completed','cancelled','failed')
                             ORDER BY position''', (operation_id,)).fetchall()
        pending = [job for job in jobs if job['status'] != 'accepted'] if check else []
        send = (limit and not batch['paused'] and (batch['due'] is None or batch['due'] <= time.time())
                and any(job['status'] == 'accepted' for job in jobs))
        if pending or send:
            _target(batch['target'], batch['url'], active=not pending)
            with run_api.BatchClient(base_url=batch['url']) as client:
                if pending:
                    try:
                        _reconcile(db, batch, client, pending, stopping)
                    except (CliError, OSError) as exc:
                        # 历史不可用时仍可预检和投递其余从未发送的项。
                        blocked = exc.code if isinstance(exc, CliError) else 'comfy_io'
                if send:
                    _dispatch(db, batch, client, limit, stopping)
    except (CliError, OSError) as exc:
        blocked = exc.code if isinstance(exc, CliError) else 'comfy_io'
    return blocked


def dispatch(operation_id: str, *, limit: int = MAX_BATCH) -> dict:
    """后台单轮有序派发，最多处理 limit 个安全项。"""
    with _ledger() as db:
        if type(limit) is not int or not 1 <= limit <= MAX_BATCH:
            raise CliError(E_BAD_PARAM, '派发数量无效')
        return _process(db, operation_id, check=False, limit=limit)


def reconcile(operation_id: str) -> dict:
    """仅核对既有投递和处理已登记的取消请求。"""
    with _ledger() as db:
        return _process(db, operation_id, check=True, limit=0)


def recover(*, stopping=lambda: False, on_error=None, on_originals=None, on_flows=None) -> list[dict]:
    """先核对在途项，再按等待顺序派发。每次发送前在认领事务里复核。"""
    with _ledger() as db:
        ranks = None
        results = []
        for operation, waiting in batch_schedule.recovery_order(db):
            if stopping():
                break
            try:
                if waiting:
                    if ranks is None:
                        ranks = batch_schedule.positions(db)
                    results.append(_summary(db, operation, ranks=ranks))
                else:
                    results.append(_process(db, operation, check=True, limit=MAX_BATCH, stopping=stopping))
            except Exception as exc:
                if on_error is None:
                    raise
                on_error('recover', exc)
        if on_originals and not stopping():
            if db.execute('SELECT 1 FROM original_pending WHERE error IS NULL LIMIT 1').fetchone():
                on_originals()
        if not stopping():
            preview_jobs.collect(db, stopping, on_error)
        if not stopping():
            batch_completion.collect(db, stopping=stopping, on_error=on_error)
        if on_flows and not stopping():
            from . import batch_flow
            if batch_flow.pending(db):
                on_flows()
        return results
