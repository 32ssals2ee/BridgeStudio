"""Low priority generation in the batch ledger. A completed image can be collected again without resubmission."""
from __future__ import annotations

import hashlib
import json
import re

from .. import sqlite_util
from ..output import CliError
from . import batch_snapshot, run_api


def schema(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS preview_items(
            job_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, album TEXT NOT NULL,
            title TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', error TEXT, cleanup TEXT
        );
        CREATE INDEX IF NOT EXISTS preview_album ON preview_items(album);
        CREATE INDEX IF NOT EXISTS preview_operation ON preview_items(operation_id);
        CREATE INDEX IF NOT EXISTS preview_collect ON preview_items(state) WHERE state='collect';
        CREATE INDEX IF NOT EXISTS preview_cleanup ON preview_items(cleanup) WHERE cleanup='pending';
        CREATE TRIGGER IF NOT EXISTS preview_completed AFTER UPDATE OF status ON jobs
        WHEN NEW.status='completed' BEGIN
            UPDATE preview_items SET state='collect' WHERE job_id=NEW.job_id AND state='queued';
        END;
        CREATE TABLE IF NOT EXISTS preview_images(
            work_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, album TEXT NOT NULL,
            sha256 TEXT NOT NULL, thumb TEXT NOT NULL, position INTEGER, locked INTEGER NOT NULL DEFAULT 0,
            width INTEGER NOT NULL, height INTEGER NOT NULL, original_hash TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS preview_order ON preview_images(album,position);
        CREATE INDEX IF NOT EXISTS preview_job ON preview_images(job_id);
        CREATE UNIQUE INDEX IF NOT EXISTS preview_cover ON preview_images(album) WHERE locked=1;
        CREATE TABLE IF NOT EXISTS preview_metadata(
            work_id TEXT PRIMARY KEY, snapshot TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS preview_retries(
            operation_id TEXT PRIMARY KEY, job_id TEXT NOT NULL
        ) WITHOUT ROWID;
    ''')


def digest(value):
    return hashlib.sha256(batch_snapshot.encode(value)).hexdigest()


def check_destination(request, url):
    if request['destination'] != digest([request['target'], url]):
        raise CliError('target_changed', '计算实例或地址已变化，请重新预览')


def tag_outputs(result, job_id):
    # The generated prefix is never taken from the browser. Only these local files can be reclaimed.
    for node in result['graph'].values():
        if node['class_type'] == 'SaveImage':
            node['inputs']['filename_prefix'] = 'MimiPreview/' + job_id


def in_flight(db, url):
    return db.execute('''SELECT 1 FROM jobs JOIN batches USING(operation_id) WHERE url=?
                         AND status IN ('submitting','submitted','running','receipt_unknown') LIMIT 1''',
                      (url,)).fetchone() is not None


def idle(db, url, client):
    if in_flight(db, url):
        return False
    queue = client.queue()
    if not isinstance(queue, dict) or not all(isinstance(queue.get(k), list) for k in ('queue_pending','queue_running')):
        raise CliError('bad_queue', '无法核对上游空闲状态')
    return not (queue['queue_pending'] or queue['queue_running'])


def _active(db, album):
    return db.execute('''SELECT 1 FROM preview_items p JOIN jobs j USING(job_id) WHERE album=?
                         AND (j.status NOT IN ('completed','cancelled','failed') OR p.state='collect') LIMIT 1''',
                      (album,)).fetchone() is not None


def record(db, request, jobs):
    if db.execute('SELECT 1 FROM preview_retries WHERE operation_id=?', (request['operation_id'],)).fetchone():
        raise CliError('operation_conflict', '该操作编号已用于其他重试')
    for job, item in zip(jobs, request['items'], strict=True):
        preview = item['preview']
        album = preview['key']
        if _active(db, album):
            raise CliError('conflict', '该条目已有补图任务，请先核对进度')
        if not item.get('origin') and preview['before'] != album_version(db, album):
            raise CliError('conflict', '预览图已变化，请重新确认')
        db.execute('INSERT INTO preview_items(job_id,operation_id,album,title) VALUES(?,?,?,?)',
                   (job[0], job[1], album, preview['title']))


def _ref(row):
    return dict(work_id=row['work_id'], role='formal_preview', sha256=row['sha256'])


def validate_ref(ref):
    if (not isinstance(ref, dict) or set(ref) != {'work_id', 'role', 'sha256'}
            or ref['role'] != 'formal_preview' or not isinstance(ref['work_id'], str)
            or not re.fullmatch(r'[a-f0-9]{32}:(?:0|[1-9][0-9]{0,8})', ref['work_id'])
            or not isinstance(ref['sha256'], str) or not re.fullmatch(r'[a-f0-9]{64}', ref['sha256'])):
        raise CliError('bad_param', '正式预览引用无效')


def image_row(db, ref, destination=None):
    validate_ref(ref)
    row = db.execute('''SELECT i.* FROM preview_images i JOIN jobs USING(job_id) JOIN batches USING(operation_id)
                        WHERE work_id=? AND sha256=? AND target=? AND url=?''',
                     (ref['work_id'], ref['sha256'], *(destination or run_api.submission_target()))).fetchone()
    if not row:
        raise CliError('not_found', '正式预览不可用，请核对当前实例和版本')
    return row


def verify_references(refs):
    from . import batch_ledger
    destination = run_api.submission_target()
    with batch_ledger._ledger() as db, sqlite_util.read_tx(db):
        for ref in refs:
            image_row(db, ref, destination)


def album_version(db, key):
    rows = db.execute('''SELECT work_id,locked FROM preview_images WHERE album=? AND position IS NOT NULL
                         ORDER BY position''', (key,))
    return digest([tuple(row) for row in rows])


def albums(db, keys, *, covers=False):
    images = {key: [] for key in keys}
    references = {key: [] for key in keys}
    rows = db.execute('''SELECT album,work_id,sha256,locked,width,height FROM preview_images
                         WHERE album IN (SELECT value FROM json_each(?)) AND position IS NOT NULL
                         ORDER BY album,position''', (json.dumps(keys),))
    for row in rows:
        group = images[row['album']]
        if covers:
            references[row['album']].append(_ref(row))
        if not covers or not group:
            group.append(dict(workRef=_ref(row), locked=bool(row['locked']), width=row['width'], height=row['height']))
    if covers:
        return [dict(key=key, images=images[key], workRefs=references[key]) for key in keys]
    return [dict(key=key, images=images[key], busy=_active(db, key)) for key in keys]


def _reorder(db, key, ids):
    db.executemany('UPDATE preview_images SET position=? WHERE album=? AND work_id=?',
                   ((i, key, work_id) for i, work_id in enumerate(ids)))


def manage(db, action, ref):
    with sqlite_util.immediate_tx(db):
        image = image_row(db, ref)
        key, work = image['album'], image['work_id']
        if image['position'] is None:
            raise CliError('conflict', '预览已移除，请刷新')
        rows = db.execute('''SELECT work_id,locked FROM preview_images WHERE album=? AND position IS NOT NULL
                             ORDER BY position''', (key,)).fetchall()
        ids = [row[0] for row in rows]
        if action == 'pin':
            db.execute('UPDATE preview_images SET locked=0 WHERE album=? AND locked=1', (key,))
            db.execute('UPDATE preview_images SET locked=1 WHERE work_id=?', (work,))
            ids.remove(work)
            ids.insert(0, work)
        elif action == 'unpin':
            db.execute('UPDATE preview_images SET locked=0 WHERE work_id=?', (work,))
        elif image['locked']:
            raise CliError('conflict', '请先解锁封面')
        elif action == 'remove':
            # An older project revision can still reference the immutable image.
            db.execute('UPDATE preview_images SET position=NULL WHERE work_id=?', (work,))
            ids.remove(work)
        else:
            old = ids.index(work)
            new = old + (-1 if action == 'earlier' else 1)
            if not rows[0]['locked'] <= new < len(ids):
                raise CliError('conflict', '无法移动到该位置')
            ids[old], ids[new] = ids[new], ids[old]
        _reorder(db, key, ids)
        return albums(db, [key])[0]


def recent(db):
    from . import batch_ledger
    operations = db.execute('''WITH history AS (
        SELECT b.operation_id,b.created,MAX(j.status NOT IN ('failed','cancelled','completed') OR
            p.state IN ('collect','error')) AS active
        FROM preview_items p JOIN jobs j ON j.job_id=p.job_id JOIN batches b ON b.operation_id=p.operation_id
        WHERE b.target=? AND b.url=? GROUP BY b.operation_id)
        SELECT operation_id FROM history WHERE active OR operation_id IN
            (SELECT operation_id FROM history ORDER BY created DESC LIMIT 20) ORDER BY created DESC''',
                            run_api.submission_target()).fetchall()
    result = []
    for operation, in operations:
        summary = batch_ledger._summary(db, operation)
        rows = {r['job_id']: r for r in db.execute('''SELECT p.*, EXISTS (
                    SELECT 1 FROM work_records w JOIN jobs j USING(job_id)
                    WHERE w.parent_id=p.job_id AND w.action='retry' AND j.status!='cancelled') AS retried
                    FROM preview_items p WHERE p.operation_id=?''', (operation,))}
        for item in summary['items']:
            row = rows[item['job_id']]
            state = row['state'] if item['status'] == 'completed' else item['status']
            item.update(preview_status=state, preview_error=row['error'], cleanup=row['cleanup'],
                        title=row['title'], key=row['album'], retried=bool(row['retried']))
        result.append(summary)
    return result


def existing(operation, fingerprint):
    from . import batch_ledger
    with batch_ledger._ledger() as db:
        saved = db.execute('''SELECT r.job_id,p.operation_id,b.target,b.url FROM preview_retries r
                              JOIN preview_items p USING(job_id) JOIN batches b ON b.operation_id=p.operation_id
                              WHERE r.operation_id=?''', (operation,)).fetchone()
        if saved:
            if (digest(['retry', saved['job_id']]) != fingerprint
                    or (saved['target'], saved['url']) != run_api.submission_target()):
                raise CliError('operation_conflict', '该操作编号已用于其他重试')
            return batch_ledger._summary(db, saved['operation_id'])
        row = db.execute('SELECT request,target,url FROM batches WHERE operation_id=?', (operation,)).fetchone()
        if not row:
            return None
        request = json.loads(row['request'])
        if (request.get('purpose') != 'preview' or request.get('fingerprint') != fingerprint
                or (row['target'], row['url']) != run_api.submission_target()):
            raise CliError('operation_conflict', '操作编号已用于其他输入，请核对补图记录')
        return batch_ledger._summary(db, operation)


def submit(request):
    from . import batch_ledger, batch_worker
    result = batch_ledger._accept(request, batch_ledger._UNPREPARED, preview=True)
    batch_worker.wake()
    return result


def retry(job_id, operation):
    from . import batch_ledger, batch_worker, studio_relay, studio_works
    fingerprint = digest(['retry', job_id])
    prior = existing(operation, fingerprint)
    if prior:
        return prior
    with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
        row = db.execute('''SELECT p.state,j.status,p.operation_id FROM preview_items p JOIN jobs j USING(job_id)
                            JOIN batches b ON b.operation_id=p.operation_id WHERE p.job_id=? AND b.target=? AND b.url=?''',
                         (job_id, *run_api.submission_target())).fetchone()
        if not row:
            raise CliError('not_found', '找不到当前实例的补图记录')
        if row['status'] == 'completed' and row['state'] in ('collect', 'error'):
            if db.execute('SELECT 1 FROM batches WHERE operation_id=?', (operation,)).fetchone():
                raise CliError('operation_conflict', '该操作编号已用于其他批次')
            changed = db.execute('INSERT OR IGNORE INTO preview_retries VALUES(?,?)', (operation, job_id))
            if not changed.rowcount:
                previous = db.execute('SELECT job_id FROM preview_retries WHERE operation_id=?', (operation,)).fetchone()
                if previous[0] != job_id:
                    raise CliError('operation_conflict', '该操作编号已用于其他重试')
                return batch_ledger._summary(db, row['operation_id'])
            db.execute("UPDATE preview_items SET state='collect',error=NULL WHERE job_id=?", (job_id,))
            batch_worker.wake()
            return batch_ledger._summary(db, row['operation_id'])
        if row['status'] not in ('failed', 'cancelled'):
            raise CliError('conflict', '只能重试已确认失败或取消的补图，请先核对回执')
    work = studio_works.read_work(job_id)
    origin = dict(action='retry', job_id=job_id)
    item = dict(work['item'], origin=origin)
    request = dict(operation_id=operation, purpose='preview', target=work['target'], draft_id=job_id, revision=0,
                   items=[item], fingerprint=fingerprint, destination=digest([work['target'], work['url']]))
    result = batch_ledger._accept(request, studio_relay._replay(work, origin), preview=True)
    batch_worker.wake()
    return result


def collect(db, stopping, on_error):
    from . import batch_ledger
    if not db.execute("SELECT 1 FROM preview_items WHERE state='collect' OR cleanup='pending' LIMIT 1").fetchone():
        return
    target = run_api.submission_target()
    pending = db.execute('''SELECT p.job_id,p.operation_id FROM preview_items p JOIN batches b USING(operation_id)
                            WHERE state='collect' AND b.target=? AND b.url=? ORDER BY p.rowid LIMIT 4''',
                         target).fetchall()
    for job_id, operation in pending:
        if stopping():
            break
        lock = batch_ledger._lock(operation, timeout=0)
        try:
            lock.acquire()
        except TimeoutError:
            continue  # Another worker owns this receipt.
        try:
            from . import preview_files
            preview_files.publish(db, job_id)
        except (CliError, OSError) as exc:
            reason = exc.code if isinstance(exc, CliError) else 'preview_io'
            db.execute("UPDATE preview_items SET state='error',error=? WHERE job_id=? AND state='collect'",
                       (reason, job_id))
            if on_error:
                on_error('preview', exc)
        finally:
            lock.release()
    cleanup = db.execute('''SELECT job_id FROM preview_items JOIN batches USING(operation_id)
                            WHERE cleanup='pending' AND target=? AND url=? LIMIT 4''',
                         target).fetchall()
    for job_id, in cleanup:
        if stopping():
            break
        try:
            from . import preview_files
            preview_files.cleanup(db, job_id)
        except (CliError, OSError) as exc:
            db.execute("UPDATE preview_items SET cleanup='retained' WHERE job_id=?", (job_id,))
            if on_error:
                on_error('preview_cleanup', exc)
