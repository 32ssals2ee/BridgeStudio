"""Reusable local flows. Each child batch and its waiting cursor commit together."""
from __future__ import annotations

import json
import time
import uuid

from .. import config, plugins, registry, remote, sqlite_util
from ..filelock import FileLock
from ..output import CliError
from . import batch_ledger, batch_worker
from .batch_snapshot import encode


def schema(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS flows (
            flow_id TEXT PRIMARY KEY, name TEXT NOT NULL, target TEXT NOT NULL, url TEXT NOT NULL,
            steps TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS flow_runs (
            run_id TEXT PRIMARY KEY, flow_id TEXT NOT NULL REFERENCES flows(flow_id),
            position INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0,
            version INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'ready',
            data TEXT NOT NULL, operation_id TEXT, reason TEXT, updated REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS flow_ready ON flow_runs(updated) WHERE state IN ('ready','waiting');
        CREATE INDEX IF NOT EXISTS flow_recent ON flow_runs(updated);
        CREATE INDEX IF NOT EXISTS flow_outstanding ON flow_runs(flow_id)
            WHERE state NOT IN ('completed','cancelled','skipped');
        CREATE TABLE IF NOT EXISTS flow_watch (
            flow_id TEXT PRIMARY KEY REFERENCES flows(flow_id), watch_id TEXT UNIQUE NOT NULL,
            root TEXT NOT NULL, reason TEXT, next_scan REAL NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS flow_scan ON flow_watch(next_scan);
        CREATE TABLE IF NOT EXISTS flow_proposals (
            run_id TEXT PRIMARY KEY REFERENCES flow_runs(run_id),
            proposal TEXT NOT NULL, prepared TEXT NOT NULL, replacements TEXT
        );
    ''')


def pending(db):
    if db.execute("SELECT 1 FROM flow_runs WHERE state IN ('ready','waiting') LIMIT 1").fetchone():
        return True
    return db.execute('SELECT 1 FROM flow_watch WHERE next_scan<=? LIMIT 1', (time.time(),)).fetchone()


def _flow(db, flow_id):
    flow = db.execute('SELECT * FROM flows WHERE flow_id=?', (batch_ledger._identifier(flow_id),)).fetchone()
    if not flow or flow['archived']:
        raise CliError('not_found', '流程已移除，请刷新')
    return flow


def _describe(db):
    flows = []
    for row in db.execute('''SELECT f.*, w.watch_id, w.root, w.reason FROM flows f
                             LEFT JOIN flow_watch w USING(flow_id) WHERE NOT archived ORDER BY f.rowid DESC'''):
        steps = json.loads(row['steps'])
        flows.append(dict(flow_id=row['flow_id'], name=row['name'], target=row['target'],
                          watch_id=row['watch_id'], root=row['root'], reason=row['reason'],
                          steps=[{k: v for k, v in step.items() if k not in ('params', 'template')} for step in steps]))
    runs = []
    rows = db.execute('''WITH visible AS (
        SELECT run_id FROM (SELECT run_id FROM flow_runs ORDER BY updated DESC LIMIT 20)
        UNION SELECT run_id FROM flow_runs WHERE state NOT IN ('completed','cancelled','skipped'))
        SELECT r.*, f.name, f.target, json_extract(f.steps, '$[' || r.position || '].kind') AS kind,
               json_array_length(f.steps) AS total, p.proposal
        FROM visible JOIN flow_runs r USING(run_id) JOIN flows f USING(flow_id)
        LEFT JOIN flow_proposals p USING(run_id) ORDER BY r.updated DESC''')
    for row in rows:
        data = json.loads(row['data'])
        run = {k: row[k] for k in ('run_id', 'name', 'target', 'position', 'kind', 'state', 'total',
                                  'version', 'operation_id', 'reason')}
        run.update(history=data.get('history', []), file=data.get('event', {}).get('relative_path'),
                   replacements=data.get('replacements', []))
        if row['state'] == 'confirm':
            run['proposal'] = json.loads(row['proposal'])
        runs.append(run)
    return dict(flows=flows, runs=runs)


def _save(db, body):
    from . import batch_steps
    flow_id = batch_ledger._identifier(body.get('flow_id'))
    name = batch_ledger._identifier(body.get('name'))
    target = batch_ledger._identifier(body.get('target'))
    url = batch_ledger._target(target)
    steps = body.get('steps')
    if not isinstance(steps, list) or not 1 <= len(steps) <= 24:
        raise CliError('bad_param', '每个流程可组合 1 至 24 步')
    for index, step in enumerate(steps):
        if not isinstance(step, dict) or 'source' not in step:
            continue
        source = _flow(db, step['source'])
        saved = json.loads(source['steps'])
        position = step.get('position')
        if (type(position) is not int or not 0 <= position < len(saved)
                or (target, url) != (source['target'], source['url'])):
            raise CliError('version_conflict', '请在原实例复用步骤')
        steps[index] = saved[position]
    steps = batch_steps.normalize(steps)
    raw = encode(steps).decode()
    with sqlite_util.immediate_tx(db):
        if plugins.browser_session_revoked():
            raise CliError('forbidden', '管理员身份已变化')
        batch_ledger._target(target, url)
        db.execute('INSERT OR IGNORE INTO flows(flow_id,name,target,url,steps) VALUES(?,?,?,?,?)',
                   (flow_id, name, target, url, raw))
        existing = _flow(db, flow_id)
        if (existing['name'], existing['target'], existing['url'], existing['steps']) != (name, target, url, raw):
            raise CliError('operation_conflict', '流程编号已用于其他步骤')


def start(db, flow, run_id, data):
    run_id = batch_ledger._identifier(run_id)
    old = db.execute('SELECT flow_id FROM flow_runs WHERE run_id=?', (run_id,)).fetchone()
    if old:
        if old['flow_id'] != flow['flow_id']:
            raise CliError('operation_conflict', '运行编号已用于其他流程')
        return
    batch_ledger._target(flow['target'], flow['url'])
    if 'event' not in data and (run_id.startswith('file-') or _uses_file(flow)):
        raise CliError('bad_param', '文件流程请启用文件夹监听')
    db.execute('INSERT INTO flow_runs(run_id,flow_id,data,updated) VALUES(?,?,?,?)',
               (run_id, flow['flow_id'], encode(data).decode(), time.time()))


def _uses_file(flow):
    return any(step.get('file_slot') for step in json.loads(flow['steps']))


def _watch(db, body):
    from . import automation_files
    flow = _flow(db, body.get('flow_id'))
    if not _uses_file(flow) or not remote.url_loopback(flow['url']):
        raise CliError('bad_param', '请选择带监听图片槽的本机工作流')
    batch_ledger._target(flow['target'], flow['url'])
    watch_id = uuid.uuid4().hex
    root = body.get('root')

    def enable():
        _flow(db, flow['flow_id'])
        batch_ledger._target(flow['target'], flow['url'])
        if plugins.browser_session_revoked():
            raise CliError('forbidden', '管理员身份已变化')
        if not db.execute('INSERT OR IGNORE INTO flow_watch(flow_id,watch_id,root) VALUES(?,?,?)',
                          (flow['flow_id'], watch_id, root)).rowcount:
            raise CliError('version_conflict', '该流程已启用监听，请刷新')

    # The baseline and its enabled flag are one transaction, including concurrent activation.
    automation_files.schema(db)
    automation_files.scan(db, instance=flow['target'], watch_id=watch_id, root=root, enable=enable)


def _scan(db, stopping, on_error):
    watches = db.execute('''SELECT f.*, w.watch_id, w.root FROM flow_watch w JOIN flows f USING(flow_id)
                            WHERE next_scan<=? ORDER BY next_scan LIMIT 4''', (time.time(),)).fetchall()
    if not watches:
        return
    from . import automation_files
    for flow in watches:
        if stopping():
            return
        watch_id = flow['watch_id']
        reason = None
        try:
            batch_ledger._target(flow['target'], flow['url'])
            count = db.execute('''SELECT COUNT(*) FROM flow_runs WHERE flow_id=?
                                  AND state NOT IN ('completed','cancelled','skipped')''',
                               (flow['flow_id'],)).fetchone()[0]
            capacity = automation_files.MAX_EVENTS - count
            events = []
            if capacity > 0:
                result = automation_files.scan(db, instance=flow['target'], watch_id=watch_id, root=flow['root'])
                events = result['events'][:capacity]
            else:
                reason = 'flow_backlog'
            if events and not stopping():
                with sqlite_util.immediate_tx(db):
                    if not db.execute('SELECT 1 FROM flow_watch WHERE watch_id=?', (watch_id,)).fetchone():
                        continue
                    for event in events:
                        start(db, flow, event['event_id'], dict(root=flow['root'], event=event))
                    automation_files.acknowledge(db, [event['event_id'] for event in events])
        except Exception as exc:
            reason = exc.code if isinstance(exc, CliError) else type(exc).__name__
            if reason != 'target_changed':
                on_error('flow_watch', exc)
        db.execute('UPDATE flow_watch SET next_scan=?, reason=? WHERE watch_id=?',
                   (time.time() + (10 if reason else 2), reason, watch_id))


def update(db, run, state, *, data=None, operation=None, reason=None, advance=False, retry=False):
    # An HTTP cancellation racing an in-flight preparation always wins over its late result.
    changed = db.execute('''UPDATE flow_runs SET state=?, position=position+?, attempt=?, version=version+1,
                            data=COALESCE(?,data), operation_id=?, reason=?, updated=?
                            WHERE run_id=? AND version=?''',
                         (state, int(advance), 0 if advance else run['attempt'] + int(retry),
                          encode(data).decode() if data is not None else None, operation, reason, time.time(),
                          run['run_id'], run['version']))
    if not changed.rowcount:
        raise CliError('version_conflict', '运行进度已变化，请刷新后核对')


def _confirm(db, run, body):
    record = db.execute('SELECT proposal FROM flow_proposals WHERE run_id=?', (run['run_id'],)).fetchone()
    proposal = json.loads(record['proposal'])
    if body.get('confirm') is not True or body.get('proposal_id') != proposal['proposal_id']:
        raise CliError('version_conflict', '请重新核对并明确确认本次替换')
    choices = body.get('replacements')
    slots = {item['slot_key']: item['candidates'] for item in proposal['missing']}
    if (not isinstance(choices, dict) or choices.keys() != slots.keys()
            or any(value not in slots[key] for key, value in choices.items())):
        raise CliError('bad_param', '请逐项选择本次建议的资源')
    flow = db.execute('SELECT target,url FROM flows WHERE flow_id=?', (run['flow_id'],)).fetchone()
    batch_ledger._target(flow['target'], flow['url'])
    db.execute('UPDATE flow_proposals SET replacements=? WHERE run_id=?', (encode(choices).decode(), run['run_id']))
    update(db, run, 'ready')


def _control(db, body):
    run_id = batch_ledger._identifier(body.get('run_id'))
    run = db.execute('SELECT * FROM flow_runs WHERE run_id=?', (run_id,)).fetchone()
    if not run or type(body.get('version')) is not int or body['version'] != run['version']:
        raise CliError('version_conflict', '运行记录已变化，请刷新')
    if body['action'] == 'cancel' and run['state'] not in ('completed', 'cancelled', 'skipped'):
        if run['state'] == 'waiting':
            batch_ledger.request_cancel(db, run['operation_id'])
        db.execute('DELETE FROM flow_proposals WHERE run_id=?', (run_id,))
        update(db, run, 'cancelled', operation=run['operation_id'])
    elif body['action'] == 'confirm' and run['state'] == 'confirm':
        _confirm(db, run, body)
    elif body['action'] == 'recheck' and run['state'] == 'confirm':
        db.execute('DELETE FROM flow_proposals WHERE run_id=?', (run_id,))
        update(db, run, 'ready')
    elif body['action'] == 'retry' and run['state'] == 'failed':
        db.execute('DELETE FROM flow_proposals WHERE run_id=?', (run_id,))
        data = json.loads(run['data'])
        if run['operation_id']:
            data.setdefault('history', []).append(dict(kind='generate', result='失败',
                                                       operation_id=run['operation_id'],
                                                       replacements=data.pop('replacements', [])))
        update(db, run, 'ready', retry=True, data=data)
    else:
        raise CliError('bad_param', '请核对流程状态与操作')


def execute(body):
    if not plugins.is_local_admin_context() or plugins.browser_session_revoked():
        raise CliError('forbidden', '请从本机管理员面板管理自动化')
    if not isinstance(body, dict) or not isinstance(body.get('action'), str):
        raise CliError('bad_param', '请提供流程操作')
    registry.validate_workflow_value(body)
    action = body.get('action')
    with batch_ledger._ledger() as db:
        if action == 'list':
            with sqlite_util.read_tx(db):
                return _describe(db)
        if action == 'pools':
            return plugins.call_capability('prompt.pools', {}, plugin='prompt')['result']
        if action == 'lookup':
            row = db.execute('SELECT flow_id FROM flow_runs WHERE run_id=?',
                             (batch_ledger._identifier(body.get('run_id')),)).fetchone()
            return {'flow_id': row[0] if row else None}
        if action == 'save':
            _save(db, body)
        elif action == 'watch':
            _watch(db, body)
        else:
            with sqlite_util.immediate_tx(db):
                if plugins.browser_session_revoked():
                    raise CliError('forbidden', '管理员身份已变化')
                if action == 'run':
                    start(db, _flow(db, body.get('flow_id')), body.get('run_id'), {})
                elif action == 'archive':
                    flow = _flow(db, body.get('flow_id'))
                    db.execute('DELETE FROM flow_watch WHERE flow_id=?', (flow['flow_id'],))
                    db.execute('UPDATE flows SET archived=1 WHERE flow_id=?', (flow['flow_id'],))
                elif action == 'unwatch':
                    if not db.execute('DELETE FROM flow_watch WHERE watch_id=?',
                                      (batch_ledger._identifier(body.get('watch_id')),)).rowcount:
                        raise CliError('version_conflict', '监听已变化，请刷新')
                else:
                    _control(db, body)
    batch_worker.wake()
    return {'accepted': True}


def _step(db, run, stopping):
    from . import batch_steps
    steps = json.loads(run['steps'])
    step = steps[run['position']]
    data = json.loads(run['data'])
    if run['state'] == 'waiting':
        child = batch_ledger._summary(db, run['operation_id'])
        if child['cancel_requested'] or any(item['cancel_requested'] for item in child['items']):
            update(db, run, 'cancelled', operation=run['operation_id'])
            return
        if not child['finished']:
            _wait(db, run, child.get('blocked') or child['status'])
            return
        if child['status'] != 'completed':
            update(db, run, 'cancelled' if child['status'] == 'cancelled' else 'failed',
                   reason=child['items'][0]['code'] or child['status'], operation=run['operation_id'])
            return
        result = batch_steps.outputs(child, data)
    else:
        batch_steps.check_current(db, run, stopping)
        if not any(p['plugin'] == 'batch' for p in plugins.capability_providers('batch.accept')):
            raise CliError('capability_not_found', '批次插件已停用')
        result = batch_steps.perform(db, run, step, data, stopping)
        if result is None:
            return
        if result is False:
            _wait(db, run, 'queue_busy')
            return
    data.setdefault('history', []).append(dict(kind=step['kind'], result=result, operation_id=run['operation_id'],
                                               replacements=data.pop('replacements', [])))
    state = 'completed' if run['position'] + 1 == len(steps) else 'ready'
    update(db, run, state, data=data, advance=True)


def _wait(db, run, reason):
    # Keep the version stable while polling a condition, so visible cancel buttons stay valid.
    db.execute('UPDATE flow_runs SET reason=?, updated=? WHERE run_id=? AND version=?',
               (reason, time.time(), run['run_id'], run['version']))


def drain(stopping, on_error):
    # A retiring worker can still be finishing a network call. Serialize across host restarts.
    lock = FileLock(config.global_state_dir('batches') / 'flows.lock', timeout=0, required=True)
    try:
        lock.acquire()
    except TimeoutError:
        return
    try:
        with batch_ledger._ledger() as db:
            rows = db.execute('''SELECT r.*, f.target, f.url, f.steps FROM flow_runs r JOIN flows f USING(flow_id)
                                 WHERE state IN ('ready','waiting') ORDER BY updated LIMIT 16''').fetchall()
            for run in rows:
                if stopping():
                    return
                try:
                    _step(db, run, stopping)
                except Exception as exc:
                    if stopping():
                        return
                    code = exc.code if isinstance(exc, CliError) else type(exc).__name__
                    if code == 'target_changed':
                        _wait(db, run, code)
                        continue
                    if run['state'] == 'waiting':
                        _wait(db, run, code)
                    else:
                        db.execute("""UPDATE flow_runs SET state='failed', reason=?, version=version+1, updated=?
                                      WHERE run_id=? AND version=?""", (code, time.time(), run['run_id'], run['version']))
                    on_error('flow', exc)
            if not stopping() and any(p['plugin'] == 'batch' for p in plugins.capability_providers('batch.accept')):
                _scan(db, stopping, on_error)
    finally:
        lock.release()
