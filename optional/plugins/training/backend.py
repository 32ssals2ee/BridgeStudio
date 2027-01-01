"""Pinned, offline sd-scripts launch and reconciliation against supervisor receipts."""
from __future__ import annotations

from contextvars import copy_context
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import time

from agentbridge import pathsafe, permissions, process_tree, sqlite_util, tasks
from agentbridge.filelock import FileLock, atomic_write_json
from agentbridge.output import CliError
from agentbridge.services.storage import fingerprint
from .store import child, identifier, reference, require, _dataset


SCRIPTS = {'sd15': 'train_network.py', 'sdxl': 'sdxl_train_network.py'}
ACTIVE = ('preparing', 'submitting', 'running')
FINAL = ('completed', 'failed', 'cancelled')
PENDING = "state IN ('preparing','submitting','running','receipt_unknown')"


def _stamp(path):
    info = path.stat()
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def _models(root):
    if not root.is_dir():
        return {}
    result = {}
    for directory, folders, files in os.walk(root):
        base = Path(directory)
        folders[:] = [name for name in folders if not pathsafe.is_reparse_info((base/name).lstat())]
        for name in files:
            path = base / name
            if path.suffix.lower() == '.safetensors' and pathsafe.safe_local_file(path):
                result[path.relative_to(root).as_posix()] = path
    return result


def _environment(ctx, store):
    enabled = ctx.settings.get('enabled') is True
    try:
        return _inspect_environment(store, enabled)
    except (OSError, CliError):
        store.current()
        info = dict(enabled=enabled, available=False, bases=[], arches=list(SCRIPTS),
                    reason='训练环境或模型目录不可用，请检查链接与访问权限。')
        return info, None, {}, {}


def _inspect_environment(store, enabled):
    runtime = child(store.root, 'runtime')
    scripts = child(runtime, 'sd-scripts')
    venv = child(runtime, 'venv')
    if os.name == 'nt':
        executable = child(child(venv, 'Scripts'), 'python.exe')
    else:
        executable = child(venv, 'bin') / 'python'  # POSIX venv normally symlinks the interpreter.
    models = {}
    if enabled and store.comfy:
        models = _models(child(child(store.comfy, 'models'), 'checkpoints'))
    available = {arch: child(scripts, file) for arch, file in SCRIPTS.items() if (scripts / file).is_file()}
    reason = ''
    if not enabled:
        reason = '本机训练尚未启用。'
    elif not executable.is_file() or not available:
        reason = '缺少本实例 training/runtime 下的 venv 或 sd-scripts 训练脚本。'
    elif not models:
        reason = '请检查当前实例 models/checkpoints 下的 safetensors 底模。'
    store.current()
    info = dict(enabled=enabled, available=not reason, reason=reason, bases=sorted(models), arches=list(SCRIPTS))
    return info, executable, available, models


def _target(ctx, store, options):
    permissions.require_permission(ctx.facade, 'python')
    info, executable, scripts, bases = _environment(ctx, store)
    require(info['available'], info['reason'], 'unavailable')
    require(options['base'] in bases, '底模已变更或缺失，请重新选择。', 'not_found')
    require(options['arch'] in scripts, '缺少对应架构的 sd-scripts 脚本。', 'unavailable')
    return executable, scripts[options['arch']], bases[options['base']]


def _target_identity(paths):
    return fingerprint([(str(path.resolve()), _stamp(path)) for path in paths])


def _folder(store, op):
    return child(child(store.root, 'jobs'), identifier(op))


def _load(db, op):
    row = db.execute('SELECT job FROM jobs WHERE operation_id=?', (identifier(op),)).fetchone()
    require(row, '请核对当前实例和训练编号。', 'not_found')
    return json.loads(row[0])


def _update(db, job):
    db.execute('UPDATE jobs SET state=?,job=? WHERE operation_id=?',
               (job['state'], json.dumps(job), job['operation_id']))


def _public(job):
    return {k: v for k, v in job.items() if not k.startswith('_')}


def _reconcile(store, job):
    """Read only. A lost process or a stale heartbeat never implies success or cancellation."""
    if job['state'] in FINAL:
        return job
    folder = _folder(store, job['operation_id'])
    receipt = child(folder, 'receipt.json')
    job['cancel_requested'] |= child(folder, 'cancel').is_file()
    try:
        info = receipt.stat()
        if info.st_size > 4096:
            raise ValueError
        data = json.loads(receipt.read_text(encoding='utf8'))
        if (not isinstance(data, dict) or data.get('nonce') != job['_nonce']
                or data.get('instance') != store.instance or data.get('operation_id') != job['operation_id']):
            raise ValueError
        state = data.get('state')
        if state == 'running' and -5 <= time.time() - info.st_mtime <= 30:
            return dict(job, state=state, reason='')
        if state in FINAL:
            sha = data.get('sha256')
            if state == 'completed' and not (isinstance(sha, str) and re.fullmatch('[a-f0-9]{64}', sha)):
                raise ValueError
            return dict(job, state=state, sha256=sha if state == 'completed' else '',
                        reason='训练未完成，请核对环境、分词器、底模和显存。' if state == 'failed' else '')
    except FileNotFoundError:
        if job['state'] == 'preparing':
            task = tasks.get(job.get('_task'))
            if task and task['status'] in ('queued', 'running'):
                return job
            if task and task['status'] == 'cancelled':
                return dict(job, state='cancelled', cancel_requested=True)
            if task and task['status'] == 'failed':
                return dict(job, state='failed', reason='准备失败，请核对运行环境和实例目录权限。')
        if job['state'] in ('preparing', 'submitting') and time.time() - job['_updated'] < 30:
            return job
    except (ValueError, RecursionError):
        return dict(job, state='receipt_unknown', reason='训练回执与任务不符，请核对原进程。')
    return dict(job, state='receipt_unknown', reason='尚无有效回执，请核对原进程，避免重复启动。')


def status(store):
    active = False
    if store.path.is_file():
        with store.db(readonly=True) as db:
            rows = db.execute('SELECT job FROM jobs WHERE ' + PENDING)
            active = any(_reconcile(store, json.loads(row[0]))['state'] in ACTIVE for row in rows)
    return dict(instance=store.instance, active=active)


def state(ctx, store):
    sets = store.summaries()
    with store.db() as db, sqlite_util.immediate_tx(db):
        jobs = []
        for row in db.execute('SELECT job FROM jobs ORDER BY rowid DESC').fetchall():
            job = json.loads(row[0])
            latest = _reconcile(store, job.copy())
            if latest != job:
                _update(db, latest)
            jobs.append(_public(latest))
    return dict(instance=store.instance, sets=sets, backend=_environment(ctx, store)[0], jobs=jobs,
                active=any(j['state'] in ACTIVE for j in jobs))


def snapshot(store, op):
    with store.db() as db:
        row = db.execute('SELECT snapshot FROM jobs WHERE operation_id=?', (identifier(op),)).fetchone()
        require(row, '找不到训练快照。', 'not_found')
        return json.loads(row[0])


def _export(store, job, dataset):
    op = job['operation_id']
    folder = _folder(store, op)
    folder.mkdir(parents=True)
    atomic_write_json(folder / 'config.json', dict(operation_id=op, instance=store.instance,
                      nonce=job['_nonce'], config=dataset['config']), sync=True)
    result = store.call('intake', 'asset.export', operation_id=op, instance=store.instance,
                        items=[reference(item) for item in dataset['items']])
    require(result.get('operation_id') == op and result.get('count') == len(dataset['items']),
            '素材导出任务与当前数据集不一致。', 'conflict')


def _prepare(store, job, dataset, handle):
    op = job['operation_id']
    folder = _folder(store, op)
    handle.on_cancel(lambda: child(folder, 'cancel').touch())
    receipt = child(folder, 'export.json')
    deadline = time.monotonic() + 3600
    while not receipt.is_file():
        handle.check_cancel()
        require(time.monotonic() < deadline, '等待素材导出超时。', 'timeout')
        time.sleep(.25)
    child(folder, 'export.json')
    require(receipt.stat().st_size <= 1024)
    try:
        result = json.loads(receipt.read_bytes())
    except (ValueError, RecursionError):
        raise CliError('conflict', '素材导出回执无效。') from None
    require(result == dict(operation_id=op, ok=True, count=len(dataset['items'])), '原图导出未完成。', 'conflict')
    source = child(folder, 'input')
    inputs = child(source, '1_mimi')
    inputs.mkdir()
    for position, item in enumerate(dataset['items']):
        handle.check_cancel()
        image = next((path for ext in ('png', 'jpg', 'webp')
                      if (path := child(source, f'{position}.{ext}')).is_file()), None)
        require(image is not None, '原图已变化。', 'asset_conflict')
        image.rename(inputs / image.name)
        with (inputs / f'{position}.txt').open('x', encoding='utf8', newline='') as stream:
            stream.write(item['caption'])
    return folder


def _launch(ctx, folder, target):
    executable, script, checkpoint = target
    env = {k: os.environ[k] for k in ('PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LD_LIBRARY_PATH',
                                      'CUDA_PATH', 'CUDA_HOME', 'CUDA_VISIBLE_DEVICES', 'LANG', 'LC_ALL') if k in os.environ}
    env['MIMI_PROCESS_TREE'] = str(Path(process_tree.__file__).resolve())
    return subprocess.Popen([str(executable), '-I', '-B', '-X', 'utf8', str(child(ctx.root, 'runner.py')),
                             str(script), str(checkpoint)], cwd=folder, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, shell=False,
                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))


def _monitor(ctx, store, op, handle):
    with store.db() as db:
        job = _load(db, op)
    dataset = snapshot(store, op)
    launched = False
    try:
        folder = _prepare(store, job, dataset, handle)
        target = _target(ctx, store, dataset['config'])
        require(job['_target'] == _target_identity(target), '环境或底模已变化，请重新核对。', 'conflict')
        with store.db() as db, sqlite_util.immediate_tx(db):
            job = _load(db, op)
            handle.check_cancel()
            if job['cancel_requested'] or job['state'] != 'preparing':
                raise tasks.CancelledError()
            job.update(state='submitting', _updated=time.time())
            _update(db, job)
        handle.check_cancel()
        store.current()
        handle.update(detail='本机训练中')
        proc = _launch(ctx, folder, target)
        launched = True
        proc.wait()
    except (OSError, CliError, tasks.CancelledError, subprocess.SubprocessError) as error:
        if not launched:
            with store.db() as db, sqlite_util.immediate_tx(db):
                job = _load(db, op)
                if isinstance(error, tasks.CancelledError):
                    job.update(state='cancelled', cancel_requested=True)
                else:
                    job.update(state='failed', reason='原图、训练环境或底模不可用，请核对后重新启动。')
                _update(db, job)
        if isinstance(error, tasks.CancelledError):
            raise
        raise CliError('unavailable', '未能完成训练，请在炼制面板核对。') from None
    with store.db() as db, sqlite_util.immediate_tx(db):
        job = _reconcile(store, _load(db, op))
        if job['state'] not in FINAL:
            job.update(state='receipt_unknown', reason='进程退出，缺少可靠终态回执。')
        _update(db, job)
    if job['state'] == 'cancelled':
        raise tasks.CancelledError()
    require(job['state'] == 'completed', job['reason'], 'unavailable')
    return dict(operation_id=op, sha256=job['sha256'])


def start(ctx, store, payload):
    op = identifier(payload.get('operation_id'))
    dataset_id = identifier(payload.get('id'))
    revision = payload.get('revision')
    require(type(revision) is int and revision > 0)
    with store.db() as db, sqlite_util.immediate_tx(db):
        exists = db.execute('SELECT job FROM jobs WHERE operation_id=?', (op,)).fetchone()
        if exists:
            job = json.loads(exists[0])
            require((job['dataset_id'], job['revision']) == (dataset_id, revision),
                    '操作编号已用于其他输入。', 'operation_conflict')
            return _public(_reconcile(store, job))
        for row in db.execute('SELECT job FROM jobs WHERE ' + PENDING).fetchall():
            previous = _reconcile(store, json.loads(row[0]))
            require(previous['state'] in FINAL, '本实例有在途训练或待核对回执。', 'busy')
            _update(db, previous)
        dataset = _dataset(db, dataset_id)
        require(dataset['revision'] == revision, '数据集已变化，请重新核对。', 'conflict')
        require(dataset['items'] and all(r['confirmed'] for r in dataset['items']), '请先核对并确认每张图片的标注。')
        target = _target(ctx, store, dataset['config'])
        require(not os.path.lexists(_folder(store, op)), '操作编号对应目录已存在，请核对记录。', 'operation_conflict')
        now = time.time()
        job = dict(operation_id=op, instance=store.instance, dataset_id=dataset_id, name=dataset['name'],
                   revision=revision, created=now, state='preparing', reason='', sha256='', registered='',
                   collection='', cancel_requested=False, _nonce=secrets.token_hex(16), _updated=now,
                   _target=_target_identity(target), _digest=fingerprint(dataset))
        db.execute('INSERT INTO jobs VALUES(?,?,?,?)', (op, job['state'], json.dumps(job), json.dumps(dataset)))
    context = copy_context()
    try:
        _export(store, job, dataset)

        def run(handle):
            with ctx.resource_lease():
                return context.run(_monitor, ctx, store, op, handle)

        task = ctx.run_task('LoRA 本机训练', run, meta=dict(instance=store.instance, operation_id=op))
    except (RuntimeError, OSError, CliError):
        with store.db() as db, sqlite_util.immediate_tx(db):
            job.update(state='failed', reason='原图导出或任务启动失败，请核对素材库和运行环境。')
            _update(db, job)
        raise
    with store.db() as db, sqlite_util.immediate_tx(db):
        job = _load(db, op)
        if task and task['status'] != 'failed':
            job['_task'] = task['id']
        elif job['state'] == 'preparing':
            job.update(state='failed', reason='后台任务无法启动，请稍后重试。')
        _update(db, job)
    return _public(job)


def control(store, op, *, resolve=False):
    with store.db() as db, sqlite_util.immediate_tx(db):
        job = _reconcile(store, _load(db, op))
        if job['state'] in FINAL:
            return _public(job)
        if resolve:
            require(job['state'] == 'receipt_unknown', '回执仍在更新，无法标记停止。', 'conflict')
            job.update(state='failed', reason='用户已核对本机训练进程停止。')
        job['cancel_requested'] = True
        folder = _folder(store, op)
        if folder.is_dir():
            child(folder, 'cancel').touch()
        _update(db, job)
    if job.get('_task'):
        try:
            tasks.cancel(job['_task'])
        except KeyError:
            # The in-memory task expires on restart. The supervisor still observes the cancel file.
            return _public(job)
    return _public(job)


def _install(store, job):
    receipt = store.call('lora_hub', 'lorahub.import', instance=store.instance,
                         operation_id=job['operation_id'], version=job['sha256'])
    require(receipt.get('id') == job['sha256'], '登记结果不一致，请在 LoRA 中心复查。', 'conflict')
    return receipt['rel']


def register(store, op):
    # Persist installation before submitting the complete frozen collection in one transaction.
    folder = _folder(store, op)
    require(folder.is_dir(), '找不到训练结果。', 'not_found')
    with FileLock(child(folder, 'register.lock'), timeout=.2, required=True):
        with store.db() as db:
            job = _reconcile(store, _load(db, op))
        require(job['state'] == 'completed', '训练尚未完成，请核对回执。', 'conflict')
        if job.get('recorded'):
            return _public(job)
        dataset = snapshot(store, op)
        require(fingerprint(dataset) == job['_digest'], '训练快照与回执不符。', 'conflict')
        if not job.get('_installed'):
            job['_installed'] = _install(store, job)
            job['reason'] = '已安装，素材关联待完成。请核对原素材库后继续登记。'
            with store.db() as db, sqlite_util.immediate_tx(db):
                _update(db, job)
        else:
            from agentbridge.models_ops import sha256_file
            installed = pathsafe.resolve_within(store.loras, job['_installed']) if store.loras else None
            require(installed and pathsafe.safe_local_file(installed) and sha256_file(installed) == job['sha256'],
                    '已安装模型的位置或内容已变化，请核对原实例和 LoRA 目录。', 'conflict')
        collection = job['collection'] or f"炼制 · {job['name']} · v{job['revision']} · {op}"
        items = [dict(reference(row), confirmed=row['confirmed'], caption=row['caption']) for row in dataset['items']]
        store.current()
        receipt = store.call('intake', 'asset.collection',
            instance=store.instance, scope=items[0]['scope'], operation_id=op,
            collection=collection,
            result=dict(name=job['_installed'], version=job['sha256']), preserve_links=bool(job['registered']),
            dataset={k: dataset[k] for k in ('id', 'revision', 'name', 'config')}, items=items)
        require(receipt.get('operation_id') == op and receipt.get('scope') == items[0]['scope'],
                '请核对素材库登记回执。', 'conflict')
        job.update(registered=job['_installed'], collection=receipt['collection'], recorded=True, reason='')
        with store.db() as db, sqlite_util.immediate_tx(db):
            _update(db, job)
        return _public(job)


def _temporary(folder):
    if not folder.is_dir():
        return
    for entry in sorted(folder.iterdir()):
        path = child(folder, entry.name)
        if path.is_dir():
            yield from _temporary(path)
        elif stat.S_ISREG(path.lstat().st_mode):
            yield path


def _plan(store):
    files = []
    if store.path.is_file():
        with store.db(readonly=True) as db:
            rows = db.execute('SELECT job FROM jobs ORDER BY rowid').fetchall()
        for row in rows:
            job = json.loads(row[0])
            folder = _folder(store, job['operation_id'])
            marker = child(folder, 'config.json')
            if not marker.is_file():
                continue
            require(marker.stat().st_size <= 16384, '任务配置异常，无法核对缓存。', 'conflict')
            try:
                owner = json.loads(marker.read_text(encoding='utf8'))
            except (ValueError, RecursionError):
                raise CliError('conflict', '任务配置损坏，无法核对缓存。') from None
            require(isinstance(owner, dict) and owner.get('operation_id') == job['operation_id']
                    and owner.get('instance') == store.instance and owner.get('nonce') == job['_nonce'],
                    '缓存目录与训练记录不一致。', 'conflict')
            for area in ('input', 'cache'):
                for path in _temporary(child(folder, area)):
                    files.append((path, _stamp(path), job['state'] in FINAL))
    revision = fingerprint([store.instance, [(str(p), stamp, ready) for p, stamp, ready in files]])
    return dict(bytes=sum(s[2] for _, s, _ in files), entries=len(files), revision=revision,
                reclaimable=sum(s[2] for _, s, ready in files if ready)), files


def usage(store):
    return _plan(store)[0]


def clear(store, revision):
    with FileLock(child(store.root, 'cleanup.lock'), required=True):
        plan, files = _plan(store)
        require(revision == plan['revision'], '缓存已变化，请重新查看占用。', 'conflict')
        store.current()
        for path, stamp, ready in files:
            if ready:
                require(pathsafe.resolve_within(store.root, path) == path and _stamp(path) == stamp,
                        '缓存已替换，请重新查看占用。', 'conflict')
                path.unlink()
        return usage(store)
