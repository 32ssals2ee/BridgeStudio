"""Read a completed image by its immutable ledger position and current instance."""
from importlib import import_module
import json
from urllib.parse import urlencode

from .. import plugins, sqlite_util
from ..comfy import ComfyClient
from ..output import CliError
from . import batch_ledger, run_api, work_assets, work_index, work_references
from .studio_edits import require


def _storage():
    try:
        return import_module('.original_storage', __package__)
    except ModuleNotFoundError as exc:
        if exc.name != __package__ + '.original_storage':
            raise
        return None


def originals(db, item, scope):
    if item['status'] != 'completed' or item['target'] != run_api.submission_target()[0]:
        return []
    result = []
    storage = _storage()
    for index, image in enumerate(item['outputs']):
        if image.get('type') != 'output' or image.get('kind') != 'image':
            continue
        job_id = item['job_id']
        work_id = f'{job_id}:{index}'
        entry = dict(work_id=work_id, output_index=index, filename=plugins.safe_public(image['filename']))
        if storage:
            saved = storage.lookup(db, job_id, index)
            if saved:
                query = urlencode(dict(work_id=work_id, sha256=saved['sha256']))
                entry['src'] = '/api/studio/originals/file?' + query
            else:
                entry['archive_pending'] = True
        elif scope and scope == work_index.output_scope():
            entry['src'] = '/api/studio/works/image?' + urlencode(dict(work_id=work_id))
        result.append(entry)
    return result


def _lookup(db, work_id):
    job_id, _, suffix = batch_ledger._identifier(work_id).rpartition(':')
    require(job_id and suffix.isascii() and suffix.isdecimal() and str(int(suffix)) == suffix)
    row = db.execute('''SELECT j.workflow,j.status,j.prompt_id,j.outputs,b.target,b.url,r.output_scope
                        FROM jobs j JOIN batches b USING(operation_id) LEFT JOIN work_records r USING(job_id)
                        WHERE j.job_id=? AND coalesce(json_extract(b.request,'$.purpose'),'')!='preview' ''',
                     (job_id,)).fetchone()
    if not row:
        raise CliError('not_found', '找不到对应的作品记录')
    batch_ledger._target(row['target'], row['url'])
    work = dict(row, job_id=job_id, outputs=json.loads(row['outputs'] or '[]'))
    return work, work_assets.output_image(work, int(suffix))


def metadata(body):
    require(body.keys() <= {'action', 'work_id', 'full'} and type(body.get('full', False)) is bool)
    work_id = body.get('work_id')
    with batch_ledger._ledger() as db, sqlite_util.read_tx(db):
        work, image = _lookup(db, work_id)
        job_id = work['job_id']
        result = dict(work_id=work_id, workflow=work['workflow'], sources=work_references.sources(db, job_id),
                      style=work_references.style(db, job_id, image.get('node')))
        if body.get('full'):
            saved = batch_ledger.work_input(db, job_id)
            result.update(params=saved['params'], graph=saved['graph'], graph_hash=saved['graph_hash'],
                          outputs=work['outputs'], prompt_id=work['prompt_id'])
    batch_ledger._target(work['target'], work['url'])
    return plugins.safe_public(result)


def image_response(query):
    """Compatibility for installations without the original archive service."""
    if not plugins.is_local_admin_context():
        raise CliError('forbidden', '仅限本机管理员查看作品原图')
    require(_storage() is None and set(query) == {'work_id'} and len(query['work_id']) == 1)
    with batch_ledger._ledger() as db, sqlite_util.read_tx(db):
        work, image = _lookup(db, query['work_id'][0])
        require(work['output_scope'] and work['output_scope'] == work_index.output_scope(), '原输出位置已变化')
        duplicate = db.execute('''SELECT 1 FROM jobs j JOIN work_records r USING(job_id), json_each(j.outputs) o
            WHERE r.output_scope=? AND j.status='completed' AND j.job_id!=?
            AND o.value->>'$.filename'=? AND o.value->>'$.subfolder'=? LIMIT 1''',
            (work['output_scope'], work['job_id'], image['filename'], image['subfolder'])).fetchone()
        require(not duplicate, '多份记录使用同一输出路径，无法确认原图')
    with ComfyClient(base_url=work['url']) as client:
        raw, mime = client.view_bytes(image['filename'], image['subfolder'], max_bytes=64 << 20)
    batch_ledger._target(work['target'], work['url'])
    require(mime in ('image/png', 'image/jpeg', 'image/webp', 'image/gif'), '不是可预览的原图')
    return 200, {'Content-Type': mime, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}, raw
