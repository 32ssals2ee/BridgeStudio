"""One verified original per completed work, shared by its versioned library references."""
from __future__ import annotations

from contextlib import contextmanager
from importlib import import_module
import io
import json
from pathlib import Path
import secrets
import shutil
from typing import NamedTuple

from .. import comfy_media, config, plugins, sqlite_util
from ..comfy import ComfyClient
from ..filelock import FileLock
from ..output import CliError
from . import batch_ledger, original_files, storage, work_assets, work_index
from .studio_edits import require

_LIBRARIES = ('character', 'wardrobe', 'style', 'material')
_PUBLIC = ('work_id', 'job_id', 'output_index', 'library', 'sha256', 'bytes')


class _Context(NamedTuple):
    instance: str
    home: Path
    url: str
    background: bool


def _current(background_instance=None):
    if not plugins.is_local_admin_context():
        raise CliError('forbidden', '仅限本机管理员管理原图。')
    cfg = config.load()
    if background_instance is None:
        url = cfg['comfy_url']
    else:
        # Use a private config copy. The UI can switch instances while an older job completes.
        url = batch_ledger._target(background_instance, active=False)
        cfg['active_instance'] = background_instance
    return _Context(cfg['active_instance'], config.state_root(cfg=cfg) / 'originals', url,
                    background_instance is not None)


def _check(context):
    if context != _current(context.instance if context.background else None):
        raise CliError('target_changed', '实例或地址已切换，请刷新。')


@contextmanager
def _access(context, *, writing=False, timeout=15):
    with batch_ledger._ledger() as db:
        try:
            _check(context)
            if writing:
                # No SQLite write transaction is held across file copies or upstream I/O.
                with FileLock(context.home.parent / 'originals.lock', required=True, timeout=timeout):
                    _check(context)
                    yield db
            else:
                yield db
        except TimeoutError as exc:
            raise CliError('busy', '原图正在写入或迁移，请稍后再试。') from exc
        except FileNotFoundError as exc:
            raise CliError('not_found', '找不到原图或归档位置，请检查磁盘是否在线。') from exc
        except OSError as exc:
            raise CliError('storage_error', '原图读写失败，请检查磁盘空间和目录权限。') from exc


def _settings(db, context):
    instance, home = context.instance, context.home
    row = db.execute('SELECT * FROM original_settings WHERE instance=?', (instance,)).fetchone()
    if row:
        locations, identities = json.loads(row['locations'])
        migration = json.loads(row['migration']) if row['migration'] else None
    else:
        home.parent.mkdir(parents=True, exist_ok=True)
        locations = dict.fromkeys(_LIBRARIES, '')
        locations['default'] = str(home)
        identities = {str(home): original_files.destination(str(home), home)}
        migration = None
    revision = storage.fingerprint([instance, str(home), context.url, row['revision'] if row else None])
    return dict(instance=instance, revision=revision, locations=locations, migration=migration), identities


def _save(db, context, locations, identities, migration=None):
    _check(context)
    db.execute('''INSERT OR REPLACE INTO original_settings(instance,locations,revision,migration)
                  VALUES(?,?,?,?)''', (context.instance, json.dumps([locations, identities]), secrets.token_hex(16),
                                       json.dumps(migration) if migration else None))


def _summary(db, context):
    with sqlite_util.read_tx(db):
        settings, _ = _settings(db, context)
        instance = context.instance
        entries, size = db.execute('SELECT count(*),coalesce(sum(bytes),0) FROM originals WHERE instance=?',
                                   (instance,)).fetchone()
        pending = db.execute('''SELECT job_id,output_index,error FROM original_pending WHERE instance=?
                                ORDER BY error IS NULL, rowid LIMIT 20''', (instance,)).fetchall()
    migration = settings['migration']
    if migration:
        settings['migration'] = {key: migration[key] for key in ('entries', 'bytes', 'locations')}
    _check(context)
    return dict(settings, entries=entries, bytes=size, pending=[dict(row) for row in pending],
                builtin=str(context.home))


def _record(db, instance, work_id):
    return db.execute('SELECT * FROM originals WHERE instance=? AND work_id=?', (instance, work_id)).fetchone()


def _public(row):
    return {key: row[key] for key in _PUBLIC}


def lookup(db, job_id, output_index):
    """Project metadata for history and reverse lookups without touching image files."""
    row = _record(db, _current().instance, f'{job_id}:{output_index}')
    return _public(row) if row else None


def _path(row):
    return original_files.object_path(row['root'], row['root_id'], row['sha256'], row['suffix'])


def file_response(query):
    context = _current()
    require(set(query) <= {'work_id', 'sha256'} and 'work_id' in query and all(
        isinstance(values, list) and len(values) == 1 and isinstance(values[0], str) and values[0]
        for values in query.values()), '请指定一个作品编号。')
    with _access(context) as db:
        row = _record(db, context.instance, query['work_id'][0])
        if not row:
            raise CliError('not_found', '作品尚未归档，请在作品历史中重试。')
        if 'sha256' in query and row['sha256'] != query['sha256'][0]:
            raise CliError('version_conflict', '作品版本已变化，请刷新。')
    try:
        data = original_files.verify(_path(row), row['sha256'], row['bytes'], read=True)
    except FileNotFoundError as exc:
        raise CliError('not_found', '归档原图缺失，请核对磁盘和文件。') from exc
    except OSError as exc:
        raise CliError('storage_error', '无法读取归档原图，请核对存储位置。') from exc
    _check(context)
    headers = {'Content-Type': comfy_media._MIME_BY_EXT[row['suffix']],
               'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}
    return 200, headers, data


def _libraries(db, job_id):
    try:
        references = import_module('.work_references', __package__)
    except ModuleNotFoundError as exc:
        if exc.name != __package__ + '.work_references':
            raise
        kinds = {row[0] for row in db.execute('SELECT kind FROM work_links WHERE job_id=?', (job_id,))}
        return [library for kind, library in [('recipe', 'style'), ('resource', 'material')] if kind in kinds]
    return references.libraries(db, job_id)


def _output(db, context, job_id, index):
    row = db.execute('''SELECT target,url,status,outputs,json_extract(request,'$.purpose') purpose
                        FROM jobs JOIN batches USING(operation_id) WHERE job_id=?''', (job_id,)).fetchone()
    if not row:
        raise CliError('not_found', '找不到作品记录。')
    require(row['purpose'] != 'preview', '自动补图由预览库管理。')
    image = work_assets.output_image(dict(status=row['status'], outputs=json.loads(row['outputs'] or '[]')), index)
    if row['target'] != context.instance or row['url'] != context.url:
        raise CliError('target_changed', '请核对并切回原计算实例。')
    batch_ledger._target(row['target'], row['url'], active=not context.background)
    return image


def _unique_source(db, job_id, index):
    # A shared filename is not a version. Do not infer ownership from submission order.
    matches = db.execute('''SELECT r.output_scope FROM original_sources requested
        JOIN original_sources candidate USING(server,relative)
        LEFT JOIN work_records r ON r.job_id=requested.job_id
        WHERE requested.job_id=? AND requested.output_index=? LIMIT 2''', (job_id, index)).fetchall()
    if len(matches) != 1:
        raise CliError('version_conflict', '多张待归档作品共用同一输出路径，无法确认原图归属。',
                       '请核对上游输出，并为后续作品使用独立文件名。')
    return matches[0]['output_scope']


def _check_output_root(context, scope):
    if scope:
        instance = next((item for item in config.load()['instances'] if item['id'] == context.instance), None)
        if not instance:
            raise CliError('target_changed', '原计算实例已移除。')
        root = config.path('output_dir', cfg=instance) or Path.cwd() / 'output'
        if work_index.output_scope(root) != scope:
            raise CliError('version_conflict', '生成时的输出目录已变化，请先核对原位置。')


def _publish(db, context, job_id, index, image, root, identity, suffix):
    pending = db.execute('''SELECT sha256,bytes FROM original_pending
                            WHERE job_id=? AND output_index=? AND sha256 IS NOT NULL''',
                         (job_id, index)).fetchone()
    if pending:
        # A crash between publication and the ledger commit needs no live ComfyUI server.
        target = original_files.object_path(root, identity, pending['sha256'], suffix, create=True)
        if target.exists():
            return pending['sha256'], pending['bytes']
    else:
        scope = _unique_source(db, job_id, index)
        _check_output_root(context, scope)
    with ComfyClient(base_url=context.url) as client:
        raw, _ = client.view_bytes(image['filename'], image['subfolder'], max_bytes=original_files.MAX_BYTES)
    digest = original_files.inspect_image(raw, image['filename'])
    _check(context)
    if not pending:
        _check_output_root(context, scope)
    # Pin the first complete bytes before writing. Retries must not accept a later generation
    # that reused the same upstream filename.
    with sqlite_util.immediate_tx(db):
        if not pending:
            _unique_source(db, job_id, index)
        pinned = db.execute('''INSERT INTO original_pending(instance,job_id,output_index,sha256,bytes)
            VALUES(?,?,?,?,?) ON CONFLICT(job_id,output_index) DO UPDATE SET sha256=excluded.sha256,bytes=excluded.bytes
            WHERE sha256 IS NULL OR sha256=excluded.sha256''', (context.instance, job_id, index, digest, len(raw)))
        if not pinned.rowcount:
            raise CliError('version_conflict', '上游同名图片已变化，请核对原作品。')
    target = original_files.object_path(root, identity, digest, suffix, create=True)
    token = storage.fingerprint([context.instance, job_id, index])[:24]
    original_files.publish(io.BytesIO(raw), target, digest, len(raw), token)
    return digest, len(raw)


def _archive(db, context, job_id, index, libraries):
    work_id = f'{job_id}:{index}'
    instance = context.instance
    saved = _record(db, instance, work_id)
    if saved:
        original_files.verify(_path(saved), saved['sha256'], saved['bytes'])
        _check(context)
        return _public(saved)
    image = _output(db, context, job_id, index)
    settings, identities = _settings(db, context)
    libraries = libraries or _libraries(db, job_id)
    locations = settings['locations']
    library = next((key for key in libraries if locations[key]), libraries[0] if libraries else 'default')
    root = locations[library] or locations['default']
    identity = identities[root]
    suffix = Path(image['filename']).suffix.lower()
    digest, size = _publish(db, context, job_id, index, image, root, identity, suffix)
    record = dict(instance=instance, work_id=work_id, job_id=job_id, output_index=index, library=library,
                  root=root, root_id=identity, sha256=digest, bytes=size, suffix=suffix)
    original_files.verify(_path(record), digest, size)
    with sqlite_util.immediate_tx(db):
        _check(context)
        db.execute('''INSERT INTO originals VALUES(:instance,:work_id,:job_id,:output_index,:library,
                      :root,:root_id,:sha256,:bytes,:suffix)''', record)
        db.execute('DELETE FROM original_pending WHERE job_id=? AND output_index=?', (job_id, index))
        db.execute('DELETE FROM original_sources WHERE job_id=? AND output_index=?', (job_id, index))
    return _public(record)


def archive(job_id, output_index, libraries=()):
    context = _current()
    batch_ledger._identifier(job_id)
    require(type(output_index) is int and 0 <= output_index < 2**31, '图片序号无效。')
    require(isinstance(libraries, (tuple, list)) and all(key in _LIBRARIES for key in libraries), '原图库无效。')
    with _access(context, writing=True) as db:
        return _archive(db, context, job_id, output_index, libraries)


def drain(*, stopping=lambda: False):
    """Failed items stay visible for explicit retries. Never re-submit a generation job."""
    with batch_ledger._ledger() as queue:
        rows = queue.execute('''SELECT instance,job_id,output_index FROM original_pending
                                WHERE error IS NULL ORDER BY rowid LIMIT 32''').fetchall()
        busy = set()
        for instance, job_id, index in rows:
            if stopping():
                break
            if instance in busy:
                continue
            try:
                context = _current(instance)
                with _access(context, writing=True, timeout=0) as db:
                    _archive(db, context, job_id, index, ())
            except CliError as exc:
                if exc.code == 'busy':
                    busy.add(instance)
                    continue
                queue.execute('UPDATE original_pending SET error=? WHERE job_id=? AND output_index=?',
                              (exc.code, job_id, index))


def _destinations(locations, home):
    require(isinstance(locations, dict) and locations.keys() == {'default', *_LIBRARIES}
            and all(isinstance(value, str) for value in locations.values()) and locations['default'],
            '请设置默认原图目录，其他库留空即可继承。')
    roots = set(locations.values()) - {''}
    return {root: original_files.destination(root, home) for root in roots}


def _plan(db, context, locations, migrate):
    identities = _destinations(locations, context.home)
    groups = db.execute('''SELECT library,root,root_id,count(*),sum(bytes),max(rowid) FROM originals
                           WHERE instance=? GROUP BY library,root,root_id ORDER BY library,root,root_id''',
                        (context.instance,)).fetchall() if migrate else []
    drives = {}
    entries = size = 0
    for library, old, old_id, count, length, _ in groups:
        root = locations[library] or locations['default']
        if Path(old) == Path(root):
            if identities[root] != old_id:
                raise CliError('version_conflict', '已有原图的目录已更换，请接回原磁盘。')
            continue
        device = Path(root).stat().st_dev
        if device not in drives:
            drives[device] = dict(root=root, free=shutil.disk_usage(root).free, required=0)
        drives[device]['required'] += length
        entries += count
        size += length
    if any(item['free'] < item['required'] for item in drives.values()):
        raise CliError('no_space', '目标磁盘剩余空间不足，请腾出空间后重试。')
    # New jobs may still finish between a failed migration and its retry. Only switch
    # the records covered by the confirmed inventory, even after a process restart.
    cutoff = max((group[-1] for group in groups), default=0)
    return dict(locations=locations, identities=identities, entries=entries, bytes=size, cutoff=cutoff,
                inventory=storage.fingerprint([list(row) for row in groups])), list(drives.values())


def _moves(db, instance, plan):
    locations = plan['locations']
    for library, override in locations.items():
        root = override or locations['default']
        rows = db.execute('''SELECT * FROM originals WHERE instance=? AND library=? AND root<>? AND rowid<=?''',
                          (instance, library, root, plan['cutoff']))
        for row in rows:
            if Path(row['root']) != Path(root):
                yield row, root


def _migrate(db, context, plan):
    # Writers share an instance lock. Reads continue to resolve the old roots up to the final commit.
    locations, identities = plan['locations'], plan['identities']
    instance = context.instance
    if _destinations(locations, context.home) != identities:
        raise CliError('version_conflict', '目标目录已更换，请接回原磁盘或取消迁移。')
    for row, root in _moves(db, instance, plan):
        _check(context)
        digest, size = row['sha256'], row['bytes']
        target = original_files.object_path(root, identities[root], digest, row['suffix'], create=True)
        with original_files.reader(_path(row), size) as stream:
            if target.exists():
                # A previous attempt may have published this object before the process exited.
                original_files.verify(_path(row), digest, size)
            original_files.publish(stream, target, digest, size, plan['token'])
    for row, root in _moves(db, instance, plan):
        target = original_files.object_path(root, identities[root], row['sha256'], row['suffix'])
        original_files.verify(target, row['sha256'], row['bytes'])
    with sqlite_util.immediate_tx(db):
        for library, override in locations.items():
            root = override or locations['default']
            db.execute('''UPDATE originals SET root=?,root_id=? WHERE instance=? AND library=?
                          AND root<>? AND rowid<=?''', (root, identities[root], instance, library, root, plan['cutoff']))
        _save(db, context, locations, identities)


def _change(db, context, body):
    current, previous = _settings(db, context)
    if current['revision'] != body['revision']:
        raise CliError('version_conflict', '原图位置或实例已更改，请刷新。')
    action = body['action']
    pending = current['migration']
    if action in ('retry', 'cancel'):
        require(body['confirm'] is True and pending, '请先确认待处理的迁移。')
        if action == 'retry':
            _migrate(db, context, pending)
        else:
            with sqlite_util.immediate_tx(db):
                _save(db, context, current['locations'], previous)
        return _summary(db, context)
    if pending:
        raise CliError('busy', '请先继续或取消未完成的迁移。')
    require(type(body['migrate']) is bool, '请选择是否迁移已存原图。')
    plan, drives = _plan(db, context, body['locations'], body['migrate'])
    binding = ('originals', current['revision'], body['migrate'])
    expected = storage.fingerprint(plan)
    _check(context)
    if action == 'plan':
        return dict(entries=plan['entries'], bytes=plan['bytes'], drives=drives,
                    plan=storage.issue_plan(binding, expected))
    if storage.consume_plan(body, binding) != expected:
        raise CliError('version_conflict', '原图清单或目标已变化，请重新预览。')
    if plan['entries']:
        plan['token'] = secrets.token_hex(12)
        with sqlite_util.immediate_tx(db):
            _save(db, context, current['locations'], previous, plan)
        _migrate(db, context, plan)
    else:
        with sqlite_util.immediate_tx(db):
            _save(db, context, plan['locations'], plan['identities'])
    return _summary(db, context)


_FIELDS = {
    'summary': set(), 'archive': {'job_id', 'output_index'},
    'plan': {'locations', 'revision', 'migrate'}, 'apply': {'locations', 'revision', 'migrate', 'plan', 'confirm'},
    'retry': {'revision', 'confirm'}, 'cancel': {'revision', 'confirm'},
}


def execute(body):
    context = _current()
    action = body.get('action') if isinstance(body, dict) else None
    require(isinstance(action, str) and action in _FIELDS and set(body) == {'action'} | _FIELDS[action],
            '原图操作或参数无效。')
    if action == 'archive':
        return archive(body['job_id'], body['output_index'])
    if action == 'summary':
        with _access(context) as db:
            return _summary(db, context)
    with _access(context, writing=True, timeout=0) as db:
        return _change(db, context, body)
