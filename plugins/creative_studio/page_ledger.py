"""Translate a page receipt to a single, idempotent operation of the shared ledger."""
import json
import time
import uuid

from agentbridge import plugins
from agentbridge.output import CliError
from agentbridge.services import batch_ledger, batch_worker, run_api
from .jobs import target_digest
from .work_sources import page_sources
from .workspace import find_page, require


def bind(job, binding, parent):
    destination = binding[0] if binding else run_api.submission_target()
    digest = target_digest(destination)
    require(parent.get('ledger_target', digest) == digest, '请切回原计算实例再重试', 'conflict')
    job.update(ledger_operation='creative-' + uuid.uuid4().hex, ledger_target=digest)
    if binding:
        job['ledger_template'] = binding[1]


def _target(job):
    target = run_api.submission_target()
    require(job['ledger_target'] == target_digest(target), '请切回原计算实例核对结果', 'conflict')
    return target


def submit(job, binding, project):
    if not any(row['plugin'] == 'run' for row in plugins.capability_providers('run.submit')):
        raise CliError('capability_not_found', '出图核心不可用')
    target, address = _target(job)
    operation = job['ledger_operation']
    item = dict(workflow=job['workflow'], params=job['params'])
    request = dict(operation_id=operation, target=target, draft_id=operation, revision=job['rev'], items=[item])

    def prepare(db, url, digest):
        require(url == address, '计算实例已变化', 'stale_preview')
        with run_api.BatchClient(base_url=url) as client:
            result = run_api.prepare_submission(**item, client=client, include_defaults=True,
                                                expected_template=binding[1] if binding else None)
        page = dict(page=job['page'], rev=job['rev'], target=target)
        result['frozen_draft'] = dict(creativePage=page, project=project, applied=job.get('applied', []))
        return result

    try:
        batch_ledger.accept_prepared(request, prepare)
    except CliError as exc:
        if exc.code == 'stale_preview':
            raise
        # No prompt can have been posted before acceptance. Keep uncertain receipts recoverable.
        if exc.code not in ('batch_busy', 'operation_conflict'):
            return dict(status='failed', code=exc.code)
        raise
    try:
        return _updates(batch_ledger.dispatch(operation))
    finally:
        batch_worker.wake()


def _updates(batch):
    row = batch['items'][0]
    status = {'completed': 'done', 'cancelled': 'cancelled', 'failed': 'error',
              'submitted': 'queued', 'running': 'queued'}.get(row['status'], 'uncertain')
    update = dict(status=status, stage='receipt', job_id=row['job_id'])
    if row.get('prompt_id'):
        update['prompt_id'] = row['prompt_id']
    if row.get('code'):
        update['code'] = row['code']
    if status == 'done':
        update['work_ids'] = [f"{row['job_id']}:{i}" for i, image in enumerate(row['outputs'])
                              if image['type'] == 'output' and image['kind'] == 'image']
        update['outputs'] = ['/'.join(filter(None, (image['subfolder'], image['filename'])))
                             for image in row['outputs'] if image['type'] == 'output']
    return update


def persist(jobs, job, updates):
    with jobs.store.db() as con:
        latest = json.loads(con.execute('SELECT data FROM jobs WHERE id=?', (job['id'],)).fetchone()[0])
        if latest['status'] == 'uncertain' or (latest['status'] == 'queued' and updates['status'] != 'uncertain'):
            latest.pop('code', None)
            latest.update(updates, last_checked_at=int(time.time()))
            jobs.put(con, latest)
    return latest


def refresh(jobs, job):
    _target(job)
    if job['status'] not in ('queued', 'uncertain'):
        return job
    try:
        changes = _updates(batch_ledger.reconcile(job['ledger_operation']))
    except CliError as exc:
        if exc.code != 'batch_not_found' or job.get('prompt_id') or job.get('job_id'):
            raise
        # A crash can leave only the page claim. Reuse its exact operation ID under the ledger lock.
        with jobs.store.db() as con:
            rev, doc = jobs.store.read(con, job['rev'])
            series, page = find_page(doc, job['page'])
        binding = (_target(job), job['ledger_template']) if 'ledger_template' in job else None
        changes = submit(job, binding, page_sources(doc, series, page, rev))
    _target(job)
    return persist(jobs, job, changes)
