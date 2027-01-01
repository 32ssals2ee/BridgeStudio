"""Local storage management. Only each cache's owner may select and delete rows."""
from __future__ import annotations

from collections import defaultdict
import importlib
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import time
import weakref

from agentbridge import config, pathsafe, plugins
from agentbridge.output import CliError
from agentbridge.services import storage
from . import folders, shelf

_CACHES = {'gallery': '成品缩略图', 'assets': '素材缩略图', 'ai': 'AI 缓存'}
_LOCATIONS = {'asset_index': '素材索引', 'original_image_dir': '托管原图', 'preview_dir': '微型预览'}
_FIELDS = {
    'budgets': {'budgets'}, 'duplicates': set(), 'plan': {'category'},
    'clear': {'category', 'confirm', 'plan'}, 'location_plan': {'locations'},
    'location_apply': {'locations', 'confirm', 'plan'},
}


def _intake(fn):
    # Resolve the active plugin on each request, never load a disabled copy.
    ctx = next((c for c in plugins.discover() if c.plugin_id == 'intake'), None)
    if ctx is None or ctx.root != config.ROOT / 'plugins' / 'intake':
        raise CliError('not_found', '本机素材库未启用。')
    package = sys.modules.get(getattr(ctx, '_package', ''))
    if not package or not hasattr(package, '_in_instance'):
        raise CliError('not_found', '素材库服务暂不可用。')
    module = importlib.import_module(package.__name__ + '.intake_core.asset_previews')
    return package._in_instance(fn)(module)


def _ai():
    try:
        return importlib.import_module('agentbridge.services.ai_cache')
    except ModuleNotFoundError as exc:
        if exc.name != 'agentbridge.services.ai_cache':
            raise
        raise CliError('not_found', '尚未接入 AI 缓存统计。') from exc


def _cache(key, fn):
    if key == 'gallery':
        return fn(shelf._previews(folders._home()))
    if key == 'assets':
        return _intake(lambda module: fn(module.storage_cache()))
    if key == 'ai':
        return fn(_ai())
    raise CliError('bad_param', '请选择已登记的缓存。')


def _cache_usage(key, budgets):
    def inspect(owner):
        usage = owner.usage()
        return dict(key=key, label=_CACHES[key], bytes=usage['bytes'], entries=usage['entries'],
                    database_bytes=usage['database_bytes'], budget_bytes=budgets[key + '_bytes'],
                    can_clean=bool(usage['entries'] and hasattr(owner, 'cleanup_plan') and
                                   hasattr(owner, 'clear_checked')))
    try:
        return _cache(key, inspect)
    except (CliError, OSError, sqlite3.Error):
        return dict(key=key, label=_CACHES[key], bytes=None, entries=None, database_bytes=None,
                    budget_bytes=budgets[key + '_bytes'], can_clean=False)


def _storage_providers():
    for ctx in plugins.discover():
        if getattr(ctx._worker, 'panel', False) and not ctx._worker.closed:
            service = ctx.manifest['panel'].get('storage')
            if service:
                yield ctx, service


def _provider_usage(ctx, service):
    usage = plugins.call_capability(service['usage'], {}, plugin=ctx.plugin_id)['result']
    if (not isinstance(usage, dict) or not isinstance(usage.get('revision'), str) or not usage['revision']
            or any(type(usage.get(k)) is not int or usage[k] < 0 for k in ('bytes', 'entries', 'reclaimable'))
            or usage['reclaimable'] > usage['bytes']):
        raise CliError('unavailable', '插件临时文件统计不完整。')
    return usage


def _provider_target(ctx, service, instance):
    path = f"/api/{ctx.plugin_id}/{service['clear']}"
    if plugins.route_owner('POST', path) != ctx.plugin_id or ctx not in plugins.discover():
        raise CliError('not_found', '插件清理服务未启用。')
    if plugins.browser_session_revoked() or not ctx.can_write():
        raise CliError('forbidden', '请重新登录本机管理员。')
    if not ctx.facade.has('fs', 'write'):
        raise CliError('permission_denied', '插件无清理权限。')
    state = plugins.call_capability(service['status'], {}, plugin=ctx.plugin_id)['result']
    if not isinstance(state, dict) or state.get('instance') != instance:
        raise CliError('version_conflict', '无法核对插件实例，请刷新。')
    if state.get('active') is not False:
        raise CliError('busy', '请等待任务结束后刷新。')
    for method, url, handler in plugins.all_routes():
        if method == 'POST' and url == path and getattr(handler, 'local_browser_only', False):
            return handler
    raise CliError('not_found', '插件清理服务暂不可用。')


def _provider_row(ctx, service, instance):
    row = dict(key=ctx.plugin_id, provider=True, label=service['label'], bytes=None, entries=None, can_clean=False)
    try:
        usage = _provider_usage(ctx, service)
    except CliError:
        return dict(row, note='无权读取或统计暂不可用。')
    row.update(bytes=usage['bytes'], entries=usage['entries'], reclaimable=usage['reclaimable'],
               note='输入副本与运行缓存。')
    if usage['reclaimable']:
        try:
            _provider_target(ctx, service, instance)
        except CliError as exc:
            row['note'] = '请等待任务结束后刷新。' if exc.code == 'busy' else '无清理权限或服务暂不可用。'
        else:
            row['can_clean'] = True
    return row


def _provider_cleanup(ctx, service, body):
    binding = (ctx.plugin_id, body['revision'])
    if body['action'] == 'plan':
        instance = storage.snapshot()['instance']
        usage = _provider_usage(ctx, service)
        handler = _provider_target(ctx, service, instance)
        storage.require_current(body['revision'])
        size = usage['reclaimable']
        expected = (weakref.ref(handler), instance, usage['revision'], size)
        return dict(bytes=size, expires_in=storage.PLAN_SECONDS,
                    plan=storage.issue_plan(binding, expected) if size else None)
    provider, instance, revision, size = storage.consume_plan(body, binding)
    handler = _provider_target(ctx, service, instance)
    if handler is not provider():
        raise CliError('version_conflict', '插件已重新加载，请重新预览。')
    storage.require_current(body['revision'])
    plugins.call_route(handler, {}, dict(instance=instance, revision=revision, confirm=True))
    return dict(removed_bytes=size)


def _footprint(roots, *, recursive=False):
    # Count only regular files. Never descend into linked plugin directories.
    paths = []
    count = total = 0
    partial = False
    for root in roots:
        try:
            if root.resolve() == root:
                paths.append(root)
            else:
                partial = True
        except (OSError, RuntimeError):
            partial = True
    while paths:
        path = paths.pop()
        try:
            info = path.lstat()
            if pathsafe.is_reparse_info(info):
                partial = True
            elif recursive and stat.S_ISDIR(info.st_mode):
                paths.extend(path.iterdir())
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                total += info.st_size
                count += 1
            else:
                partial = True
        except FileNotFoundError:
            continue
        except OSError:
            partial = True
    return dict(bytes=total, entries=count, partial=partial)


def _databases(root, locations):
    files = {root / 'gallery' / name for name in ('shelf.sqlite3', 'folders.sqlite3', 'reroll.sqlite3')}
    files.add(root / 'annotations' / 'annotations.sqlite3')
    shared = config.global_state_root()
    files.update([shared / 'studio' / 'creation.sqlite3', shared / 'batches' / 'ledger.sqlite3'])
    if locations:
        files.add(Path(locations['asset_index']))
    return _footprint(Path(str(path) + suffix) for path in files for suffix in ('', '-wal', '-shm', '-journal'))


def _trash(days, assets):
    cutoff = time.time_ns() - days * 86400 * 10**9
    totals = dict(assets or dict(entries=0, bytes=0, due=0), partial=assets is None)
    with folders._store() as (db, home):
        for row in db.execute("SELECT * FROM trash WHERE phase='active'"):
            totals['entries'] += 1
            totals['bytes'] += row['size']
            totals['due'] += row['created_ns'] <= cutoff
            try:
                folders._file(folders._blob(home, row), row['version'])
            except (OSError, CliError):
                totals['partial'] = True
    return totals


def _drives(paths, required=None):
    drives = {}
    for key, raw in paths.items():
        path = Path(raw)
        device = path.anchor
        try:
            while not path.exists() and path.parent != path:
                path = path.parent
            device = path.stat().st_dev
            usage = shutil.disk_usage(path if path.is_dir() else path.parent)
        except OSError:
            usage = None
        if device not in drives:
            drives[device] = dict(label=path.anchor, total=usage.total if usage else None,
                                  free=usage.free if usage else None)
        drive = drives[device]
        drive['label'] += ' · ' + _LOCATIONS.get(key, '实例数据')
        if required is not None:
            drive['required'] = drive.get('required', 0) + required[key]
    return list(drives.values())


def overview(query):
    shelf.require(not set(query) - {'t'})
    snapshot = storage.snapshot()
    budgets = snapshot['budgets']
    root = config.state_root()
    days = budgets['trash_days']
    try:
        assets = _intake(lambda module: module.storage_info(days))
    except (OSError, sqlite3.Error, CliError) as exc:
        if isinstance(exc, CliError) and exc.code == 'version_conflict':
            raise
        assets = {}
    locations = assets.get('locations')
    unknown = dict(bytes=None, entries=None, partial=True, note='素材库未启用或索引不可用。')
    rows = [dict(key=key, label=label, **assets.get('categories', {}).get(key, unknown))
            for key, label in [('external', '外部引用'), ('managed', '托管原件'), ('examples', '独立例图')]]
    media = dict(key='media', label='图库来源', entries=0, bytes=0, partial=False,
                 note='已登记目录中的媒体，仅关联，可能与素材外部引用重叠。')
    for source, row in _gallery_files():
        if source is None:
            media['partial'] = True
        else:
            media['entries'] += 1
            media['bytes'] += row['size']
    rows.append(media)
    databases = _databases(root, locations)
    if not locations or assets.get('trash') is None:
        databases['partial'] = True
    rows.append(dict(key='index', label='数据库与索引', **databases,
                     note='图库、标注、当前素材库和共享创作、批次库，含日志文件。预览数据库另列。'))
    caches = [_cache_usage(key, budgets) for key in _CACHES]
    for cache in caches:
        rows.append(dict(key=cache['key'], label=cache['label'], entries=cache['entries'],
                         bytes=cache['database_bytes'], partial=cache['bytes'] is None,
                         note='数据库占用，按类预览可释放量。' if cache['bytes'] is not None else '服务未接入或暂不可用。'))
    private = _footprint([root / name for name in ('plugin_data', 'plugin_settings', 'plugins', 'plugin-data-removed')],
                         recursive=True)
    rows.append(dict(key='plugins', label='插件数据', **private, note='包括插件私有目录、设置及卸载存档。'))
    rows.extend(_provider_row(ctx, service, snapshot['instance']) for ctx, service in _storage_providers())
    trash = _trash(days, assets.get('trash'))
    due = trash.pop('due')
    rows.append(dict(key='trash', label='回收站', **trash, note='图库回收与素材软删除，可能与原件统计重叠。'))
    storage.require_current(snapshot['revision'])
    return dict(snapshot, locations=locations, categories=rows, caches=caches,
                drives=_drives(dict(state=root, **(locations or {}))), trash_due=due if not trash['partial'] else None)


def _gallery_files():
    with folders._store() as (db, home):
        revision = folders._revision(db)
        catalog = folders._catalog(db)
        for source in catalog:
            try:
                checked = folders._validate(source, catalog, home)
                for row in folders._scan(checked, strict=True):
                    if row['kind'] != 'json':
                        yield checked, row
            except (CliError, OSError):
                yield None, None
        if folders._revision(db) != revision:
            raise CliError('version_conflict', '统计期间图库来源已变化，请刷新。')


def _gallery_items():
    for source, row in _gallery_files():
        if source is None:
            yield None, 0, '', None
            continue
        try:
            path = folders._source_file(source, row['relative'], row['version'])[1]
            digest = folders._digest(path, row['version'])
        except (CliError, OSError):
            yield None, 0, '', None
        else:
            yield digest, row['size'], source.root.name + '/' + row['relative'], path


def _duplicates(revision):
    groups = defaultdict(list)
    seen = set()
    skipped = 0

    def collect(items):
        nonlocal skipped
        for digest, size, name, path in items:
            if not digest:
                skipped += 1
            elif path not in seen:
                seen.add(path)
                groups[digest, size].append(name)

    collect(_gallery_items())
    try:
        _intake(lambda module: collect(module.duplicate_items()))
    except CliError as exc:
        if exc.code != 'not_found':
            raise
        skipped += 1
    storage.require_current(revision)
    matches = [dict(digest=digest, bytes=size, items=names[:100])
               for (digest, size), names in groups.items() if len(names) > 1]
    return dict(scanned=len(seen), skipped=skipped, groups=matches[:100],
                truncated=len(matches) > 100 or any(len(names) > 100 for names in groups.values()))


def _locations(module, body):
    target = body['locations']
    info = module.storage_info()
    check = module.location_check(target)
    applying = body['action'] == 'location_apply'
    if not check['can_apply']:
        if applying:
            raise CliError('version_conflict', '目标位置已变化，请重新预览。')
        return dict(check, drives=[])
    categories = info['categories']
    sizes = dict(asset_index=_footprint([Path(info['locations']['asset_index'])])['bytes'],
                 original_image_dir=categories['managed']['bytes'], preview_dir=categories['examples']['bytes'])
    required = {key: (sizes[key] or 0) if Path(target[key]) != Path(old) else 0
                for key, old in info['locations'].items()}
    drives = _drives(target, required)
    binding = ('locations', body['revision'], storage.fingerprint(target))
    expected = (info['revision'], check['identity'])
    storage.require_current(body['revision'])
    if applying:
        if storage.consume_plan(body, binding) != expected:
            raise CliError('version_conflict', '来源或目标已变化，请重新预览。')
        return module.location_apply(target, info['revision'], check['identity'])
    notes = check['notes'] + ['预计容量按复制当前库到新位置估算，切换本身仅初始化目录和索引。']
    if any(item['partial'] for item in categories.values()):
        notes.append('存在离线或未核实的记录，容量估算可能不完整。')
    if any(d['free'] is None or d['required'] > d['free'] for d in drives):
        notes.append('目标磁盘可用容量不足或未知，请在复制前复核。')
    return dict(can_apply=True, drives=drives, notes=notes, plan=storage.issue_plan(binding, expected))


def _cleanup(owner, body):
    category = body['category']
    if not hasattr(owner, 'cleanup_plan') or not hasattr(owner, 'clear_checked'):
        raise CliError('not_found', '此缓存暂不支持安全清理。')
    binding = (category, body['revision'])
    if body['action'] == 'plan':
        plan = owner.cleanup_plan()
        storage.require_current(body['revision'])
        token = storage.issue_plan(binding, plan['revision']) if plan['entries'] else None
        return dict(entries=plan['entries'], bytes=plan['bytes'], protected_entries=plan.get('protected_entries'),
                    plan=token, expires_in=storage.PLAN_SECONDS)
    expected = storage.consume_plan(body, binding)
    storage.require_current(body['revision'])
    if category == 'ai':
        return owner.clear_checked(expected)
    return owner.clear_checked(expected, lambda: storage.require_current(body['revision']))


def execute(body):
    action = body.get('action')
    shelf.require(isinstance(action, str) and action in _FIELDS and set(body) == {'action', 'revision'} | _FIELDS[action])
    revision = body['revision']
    storage.require_current(revision)
    if action == 'budgets':
        return storage.update(body['budgets'], revision)
    if action == 'duplicates':
        return _duplicates(revision)
    if action in ('location_plan', 'location_apply'):
        return _intake(lambda module: _locations(module, body))
    for ctx, service in _storage_providers():
        if body['category'] == ctx.plugin_id:
            return _provider_cleanup(ctx, service, body)
    return _cache(body['category'], lambda owner: _cleanup(owner, body))
