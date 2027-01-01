"""统一资源读写与本机复核能力。临时上传、兼容导出由调用方负责。"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
from pathlib import Path

from . import thumbs
from .errors import CliError

_CATALOG_PARAMS = {'view', 'filters', 'sort', 'cursor'}


def paths(state, settings):
    def location(key, default):
        raw = str(settings.get(key) or '').strip()
        return (Path(state) / raw if raw else default).resolve()

    root = location('asset_root', Path(state))
    return {'asset_root': root, 'asset_index': location('asset_index', root / 'index' / 'assets.sqlite3'),
            'original_image_dir': location('original_image_dir', root / 'originals'),
            'preview_dir': location('preview_dir', root / 'previews')}


def _roots(state, vault):
    from . import api
    return [p.resolve() for p in api.allowed_roots(state, vault) if p != state / 'uploads']


def external_root(path, state, vault):
    if path.is_relative_to((state / 'uploads').resolve()):
        return None
    matches = [root for root in _roots(state, vault) if path.is_relative_to(root)]
    if not matches:
        raise CliError('path_denied', '外部文件位置已不在当前实例的获准目录。')
    return max(matches, key=lambda root: len(root.parts))


def open_index(state=None, settings=None):
    from . import api
    from .assets import AssetIndex

    state = api.state_dir(state)
    if settings is None:
        settings, _ = api.load_settings(state)
    dirs = paths(state, settings)
    return AssetIndex(dirs['asset_index'], dirs['original_image_dir'], preview_root=dirs['preview_dir'],
                      external_roots=lambda: _roots(state, api.vault_or_none(None, settings)))


def check_move(state, previous, updated):
    old, new = paths(state, previous), paths(state, updated)
    if new['asset_index'].suffix.lower() not in ('.sqlite', '.sqlite3', '.db') or new['asset_index'].is_dir():
        raise CliError('bad_param', '索引应为 .sqlite3、.sqlite 或 .db 文件。')
    if old['asset_index'] == new['asset_index'] and old['asset_index'].is_file():
        if any(old[k] != new[k] for k in ('preview_dir', 'original_image_dir')):
            if open_index(state, previous).search(include_deleted=True, limit=1):
                raise CliError('asset_move_required', '此索引已有资源。请先迁移文件，或同时指定新索引以切换空库。')


def _validate_tags(tags):
    if not isinstance(tags, list) or len(tags) > 64 or any(not isinstance(t, str) or len(t) > 80 for t in tags):
        raise CliError('bad_param', '最多 64 个标签，单个不超过 80 字。')


def _preview_bytes(raw):
    try:
        image = thumbs.pillow_image()
    except ImportError:
        return None
    preview = io.BytesIO()
    try:
        with image.open(io.BytesIO(raw)) as source:
            source.thumbnail((160, 160), image.Resampling.LANCZOS)
            thumbs._fit_mode(source).save(preview, 'WEBP', quality=75, method=4)
    except (OSError, ValueError, KeyError, image.DecompressionBombError) as error:
        raise CliError('thumb_failed', '无法生成 WebP 预览，未保存本次资源。') from error
    return preview.getvalue()


def prompt_data(meta):
    model = meta.get('model') or {}
    data = dict(positive=str(meta.get('positive') or ''), negative=str(meta.get('negative') or ''),
                sampler=meta.get('sampler') or {}, source=str(meta.get('source') or ''),
                model=str(model.get('unet') or ''), groups=meta.get('groups') or [],
                size=meta.get('size') or [], clip=str(model.get('clip') or ''), vae=str(model.get('vae') or ''))
    if data['sampler'].get('seed') is not None:
        data['sampler'] = dict(data['sampler'], seed_text=str(data['sampler']['seed']))
    if 'bridge_style' in meta:
        # 记录器另存含固定节点的原始加载串，不能由可复用画风组反推。
        data['bridge_style'] = meta['bridge_style']
    return data


def archive(src, raw, state, settings, meta, libraries, slug, tags, external_root):
    _validate_tags(tags)
    types = {lib['type'] for lib in libraries}
    data = prompt_data(meta)
    index = open_index(state, settings)
    row = index.import_image(src if external_root else raw, preview=_preview_bytes(raw), tags=tags,
                             external_root=external_root,
                             expected_version=hashlib.sha256(raw).hexdigest() if external_root else None,
                             collections=[lib['id'] for lib in libraries],
                             prompt=data if 'prompt-json' in types else None,
                             style=dict(data, slug=slug) if 'style-md' in types else None)
    item = index.get(row['id'], include_deleted=True)
    original = next(v for v in item['variants'] if v['role'] == 'original')
    row['scope'] = index_scope(index.database)
    row['preview_ready'] = any(v['role'] == 'preview' and v['sha256'] != row['sha256'] for v in item['variants'])
    result = {'ok': True, 'skipped': row['duplicate']}
    if row['storage'] == 'managed':
        result['path'] = str(index.object_path(original['storage_key']))
    return row, result


def _number(value):
    try:
        n = int(value)
        if not -(1 << 63) <= n < 1 << 63:
            raise ValueError
        return n
    except (TypeError, ValueError, OverflowError):
        raise CliError('bad_param', '资源 ID 或分页参数无效。') from None


def read_item(index, key, deleted=False, *, record_scope=None):
    item = index.get(_number(key), include_deleted=deleted, record_scope=record_scope)
    if not item:
        raise CliError('not_found', '资源不存在或已移入回收站。')
    return item


def public(item):
    from .assets import _describe

    data = dict(item)
    for key in ('prompt', 'style'):
        fields = data.get(key)
        sampler = (fields or {}).get('sampler') or {}
        if isinstance(sampler.get('seed'), int):
            data[key] = dict(fields, sampler=dict(sampler, seed_text=str(sampler['seed'])))
        elif sampler.get('seed') is None and sampler.get('seed_text') == 'None':
            data[key] = dict(fields, sampler=dict(sampler, seed_text=None))
    data['variants'] = [{k: v for k, v in x.items() if k != 'storage_key'} for x in item['variants']]
    roles = {x['role']: x['sha256'] for x in data['variants']}
    return _describe(data, roles.get('original'), roles.get('preview'))


def index_scope(path):
    return hashlib.sha256(os.path.normcase(str(Path(path).resolve())).encode('utf-8')).hexdigest()[:24]


def locate(query, ctx):
    """Exact read-only lookup before pagination; never use request strings as paths."""
    from . import api
    if not ctx.can_write():
        raise CliError('forbidden', '请使用管理员账号。')
    kind, library, key = (api._query_value(query, field) for field in ('type', 'library', 'key'))
    if not key or not library or len(key) > 2048 or len(library) > 256:
        raise CliError('bad_param', '定位键不完整。')
    if kind in ('vault', 'upload'):
        rows = api.gallery(limit=2, locate=(kind, library, key))['items']
    elif kind in ('prompt', 'intake-style'):
        state = api.state_dir()
        settings, _ = api.load_settings(state)
        vault = api.vault_of(None, settings)
        if kind == 'prompt':
            registry = api.libs.load_registry(api.registry_path(state), vault)
            lib = api.pick_prompt_lib(registry, library)
            rows = [dict(item, library_id=library, annotation_key=key)
                    for item in (api.read_prompt_entries(lib) if lib else []) if api.prompt_key(item) == key][:1]
        else:
            rows = [item for item in api.collect_styles(vault, state, with_thumbs=False)
                    if item['library_id'] == library and item['file'] == key]
    else:
        raise CliError('bad_param', '不支持此来源。')
    if len(rows) != 1:
        raise CliError('not_found', '来源已移动、不可用或无法唯一定位。')
    return rows[0]


def list_items(payload, *, records=False):
    from .api import truthy
    if not isinstance(payload, dict):
        raise CliError('bad_param', '资源查询需要参数对象。')
    index = open_index()
    _check_scope(index, payload)
    scope = index_scope(index.database)
    if _CATALOG_PARAMS.intersection(payload):
        from . import catalog
        return catalog.page(index, payload, scope)
    trash = truthy(payload.get('trash'))
    rows = index.search(str(payload.get('q') or ''), collection=payload.get('collection') or None,
                        tag=payload.get('tag') or None, deleted_only=trash, styles_only=payload.get('kind') == 'style',
                        limit=_number(payload.get('limit', 40)), offset=_number(payload.get('offset', 0)))
    page = {'scope': scope, 'items': [dict(row, scope=scope) for row in rows]}
    if records and payload.get('collection'):
        from . import collection_records
        record = collection_records.summary(index, scope, payload['collection'])
        if record:
            page['registration'] = record
    return page


def source(payload):
    """跨插件消费仅按 ID 取选中记录，不传递磁盘路径或文件内容。"""
    index = open_index()
    _check_scope(index, payload)
    scope = index_scope(index.database)
    if payload.get('id') is not None or 'resource_id' in payload or 'version' in payload:
        item = read_item(index, _key(index, payload))
        fields = ('id', 'resource_id', 'version', 'storage', 'prompt', 'style', 'collections', 'tags', 'preview_ready')
        return dict(scope=scope, **{k: item[k] for k in fields})
    kind = str(payload.get('kind') or '')
    if kind not in ('prompt', 'style'):
        raise CliError('bad_param', '请选择提示词或画风。')
    return {'scope': scope, 'ids': index.candidates(kind, payload.get('collection'), payload.get('tag'))}


def _check_scope(index, request, *, query=False):
    # Legacy callers without a scope explicitly address the current index.
    # A supplied scope must match the very object used for the operation.
    if 'scope' not in request:
        return
    scope = request['scope']
    if query and isinstance(scope, (list, tuple)) and len(scope) == 1:
        scope = scope[0]
    if not isinstance(scope, str) or scope != index_scope(index.database):
        raise CliError('not_found', '资源索引已切换，请切回原索引或刷新。')


def _params(query):
    from .api import _query_value
    if any(isinstance(v, (tuple, list)) and len(v) != 1 for v in query.values()):
        raise CliError('bad_param', '每个参数只能提供一次。')
    return {k: _query_value(query, k) for k in query}


def _key(index, request, *, require_reference=False):
    if require_reference or 'resource_id' in request or 'version' in request:
        key = index.resolve(request.get('resource_id'), request.get('version'))
        if 'id' in request and _number(request['id']) != key:
            raise CliError('asset_conflict', '资源编号与引用不一致。')
        return key
    return _number(request.get('id'))


def _page_params(p):
    p.pop('t', None)  # 认证由宿主处理，游标只绑定查询条件。
    if 'filters' in p:
        try:
            p['filters'] = json.loads(p['filters'])
        except (ValueError, RecursionError):
            raise CliError('bad_param', '筛选条件需要有效的 JSON 对象。') from None
    if 'limit' in p:
        if not re.fullmatch(r'[1-9][0-9]{0,2}', p['limit']):
            raise CliError('bad_param', '每页数量需为 1 至 200 的整数。')
        p['limit'] = int(p['limit'])
    return p


def get(query, *, records=False):
    from .api import truthy
    p = _params(query)
    if 'indexed_only' in p:
        from . import api, catalog, asset_previews
        if p.pop('indexed_only') != '1':
            raise CliError('bad_param', '只读索引模式无效。')
        state = api.state_dir()
        settings = asset_previews._settings(state)
        database = paths(state, settings)['asset_index']
        scope = index_scope(database)
        if p.get('scope', scope) != scope:
            raise CliError('not_found', '资源索引已切换，请重新搜索。')
        result = catalog.quick_search(database, _page_params(p), scope)
        asset_previews._check_instance()
        return result
    if _CATALOG_PARAMS.intersection(p):
        _page_params(p)
        return list_items(p)
    if not p.get('id') and 'resource_id' not in p and 'version' not in p:
        return list_items(p, records=records)
    index = open_index()
    scope = index_scope(index.database)
    _check_scope(index, query, query=True)
    item = read_item(index, _key(index, p), truthy(p.get('trash')), record_scope=scope if records else None)
    return dict(public(item), scope=scope)


def _image(query, role, *, index=None, expected=None):
    params = _params(query)
    if (set(query) - {'id', 't', 'scope', 'resource_id', 'version'}
            or 'id' in params and not re.fullmatch(r'[1-9][0-9]{0,18}', params['id'])):
        raise CliError('bad_param', '请指定资源编号或版本引用。')
    index = index or open_index()
    _check_scope(index, query, query=True)
    obj = index.image_variant(_key(index, params), role)
    if not obj or (expected and obj['original_sha256'] != expected):
        raise CliError('not_found', '资源不存在或已移入回收站。')
    if role == 'preview' and (obj['sha256'] == obj['original_sha256'] or max(obj['width'], obj['height']) > 160):
        raise CliError('not_found', '无独立微型预览，请安装 Pillow 后重新导入。')
    return 200, {'Content-Type': obj['mime'], 'Cache-Control': 'private, no-store',
                 'X-Content-Type-Options': 'nosniff'}, index.read_image(obj)


def style_preview(digest):
    index = open_index()
    for row in index.lookup(digest):
        if row['role'] == 'original':
            return _image({'id': [str(row['asset_id'])]}, 'preview', index=index, expected=digest)
    raise CliError('not_found', '画风样图不在当前资源库或已回收。')


def preview(query):
    if 'size' in query:
        from . import asset_previews
        return asset_previews.preview(query)
    return _image(query, 'preview')


def original(query):
    return _image(query, 'original')


def _selected_images(payload):
    from . import api
    from agentbridge import plugins

    host = api._HOST_PATHS.get()
    rows = payload.get('items')
    if (not host or host.instance_id != payload.get('instance') or not plugins.is_local_admin_context()
            or plugins.browser_session_revoked() or not isinstance(rows, list) or not 1 <= len(rows) <= 2000):
        raise CliError('bad_param', '请核对实例、会话和图片引用。')
    index = open_index()
    scope = index_scope(index.database)
    with index._transaction() as db:
        for row in rows:
            if (not isinstance(row, dict) or set(row) != {'scope', 'resource_id', 'version'}
                    or row['scope'] != scope):
                raise CliError('asset_conflict', '请重新选择当前索引中的图片。')
            asset_id = index._resolve(db, row['resource_id'], row['version'])
            if not db.execute('''SELECT 1 FROM assets a JOIN variants v ON v.asset_id=a.id
                                 WHERE a.id=? AND a.deleted_at IS NULL AND v.role='original'
                                 AND v.sha256=a.version''', (asset_id,)).fetchone():
                raise CliError('not_found', '此资源缺少对应版本的原图。')
    return dict(count=len(rows))


def _export_images(ctx, payload):
    from contextvars import copy_context
    from agentbridge import tasks, worker_panel
    from agentbridge.filelock import atomic_write_json

    if set(payload) != {'instance', 'operation_id', 'items'}:
        raise CliError('bad_param', '导出仅接受已确认的引用和任务编号。')
    _selected_images(payload)
    rows = payload['items']
    instance, operation = payload['instance'], payload['operation_id']
    binding = ('intake', 'asset.export', instance, operation)
    job = worker_panel.operation_dir(*binding)
    output = job / 'input'
    output.mkdir()
    context = copy_context()

    def export(handle):
        success = False
        try:
            index = open_index()
            for position, row in enumerate(rows):
                handle.check_cancel()
                if (worker_panel.operation_dir(*binding) != job or output.resolve() != output
                        or (job / 'cancel').exists()):
                    raise tasks.CancelledError()
                query = {k: [value] for k, value in row.items()}
                _, headers, data = _image(query, 'original', index=index, expected=row['version'])
                ext = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}[headers['Content-Type']]
                if worker_panel.operation_dir(*binding) != job or output.resolve() != output:
                    raise CliError('target_changed', '任务目录已变化。')
                with (output / f'{position}.{ext}').open('xb') as stream:
                    stream.write(data)
                del data
                handle.update(detail=f'已核对原图 {position + 1}/{len(rows)}')
            success = True
        finally:
            if job.resolve() == job and job.is_dir():
                atomic_write_json(job / 'export.json', dict(operation_id=operation, ok=success, count=len(rows)))

    task = ctx.run_task('按引用导出原图', lambda handle: context.run(export, handle),
                        meta=dict(instance=instance, operation_id=operation))
    if task['status'] == 'failed':
        raise CliError('unavailable', '原图导出任务启动失败。')
    return dict(operation_id=operation, count=len(rows))


def _record_collection(payload):
    from agentbridge import worker_panel
    worker_panel.operation_dir('intake', 'asset.collection', payload.get('instance'), payload.get('operation_id'))
    return _local_change({}, dict(payload, action='register_collection'))


def _location(raw, state, settings):
    from . import api
    if not isinstance(raw, str) or not raw.strip() or '\0' in raw:
        raise CliError('bad_param', '请提供外部图片路径。')
    vault = api.vault_or_none(None, settings)
    try:
        path = api.resolve_allowed_path(raw, state, vault)
    except CliError as error:
        raise CliError(error.code, '外部图片不可用或不在获准目录。') from None
    root = external_root(path, state, vault)
    if root is None:
        raise CliError('path_denied', '外部引用需要持久图片路径。')
    return path, root


def change(body):
    from . import api, inspect_media
    if not isinstance(body, dict) or not isinstance(body.get('action'), str):
        raise CliError('bad_param', '请选择资源操作。')
    state = api.state_dir()
    settings, _ = api.load_settings(state)
    index = open_index(state, settings)
    _check_scope(index, body)
    action = body['action']
    if action == 'external':
        if set(body) - {'action', 'scope', 'path', 'collections', 'tags'}:
            raise CliError('bad_param', '登记外部图片仅接受路径、集合和标签。')
        path, root = _location(body.get('path'), state, settings)
        tags, collections = body.get('tags', []), body.get('collections', [])
        _validate_tags(tags)
        if (not isinstance(collections, list) or len(collections) > 64 or
                any(not isinstance(c, str) or len(c) > 256 for c in collections)):
            raise CliError('bad_param', '集合列表无效。')
        raw = inspect_media.read_image_file(path)
        inspect_media.validate_image_bytes(raw)
        result = index.import_image(path, external_root=root, tags=tags, collections=collections,
                                    preview=_preview_bytes(raw),
                                    expected_version=hashlib.sha256(raw).hexdigest())
        return dict(result, scope=index_scope(index.database))
    key = _key(index, body, require_reference=action not in ('tags', 'trash', 'restore'))
    if action in ('attach', 'detach'):
        return index.collection(key, body.get('collection'), attach=action == 'attach')
    if action == 'status':
        candidate = _location(body['path'], state, settings) if 'path' in body else None
        return index.check(key, candidate=candidate)
    if action == 'relocate':
        return index.relocate(key, *_location(body.get('path'), state, settings))
    if action == 'manage':
        return index.manage(key)
    if action == 'tags':
        _validate_tags(body.get('tags'))
        return index.replace_tags(key, body['tags'])
    which = {'trash': index.soft_delete, 'restore': index.restore}.get(action)
    if not which:
        raise CliError('bad_param', '未知资源操作。')
    read_item(index, key, True)
    return {'id': key, 'changed': which(key)}


def _local_scope():
    from . import api
    host = api._HOST_PATHS.get()
    return dict(scope=index_scope(open_index().database), instance=host.instance_id if host else None)


def _local_change(query, body):
    """目录扫描、索引维护和集合登记仅在宿主本机管理员路由提供。"""
    action = body.get('action') if isinstance(body, dict) else None
    if action not in ('scan', 'sync', 'rebuild', 'register_collection'):
        return change(body)
    if set(query) - {'t'} or 'scope' not in body:
        raise CliError('bad_param', '请在请求体中指定当前资源索引范围。')
    from agentbridge.services import storage
    from . import api, catalog
    host = api._HOST_PATHS.get()
    if 'instance' in body and (not host or body['instance'] != host.instance_id):
        raise CliError('version_conflict', '实例已切换，请刷新后重试。')
    limit = body.get('limit', 40 if action == 'scan' else 200)
    if type(limit) is not int or not 1 <= limit <= 200:
        raise CliError('bad_param', '请指定 1 至 200 的整数批量。')
    state = api.state_dir()
    settings, _ = api.load_settings(state)
    index = open_index(state, settings)
    _check_scope(index, body)
    if action == 'register_collection':
        from . import collection_records
        return collection_records.register(index, body)
    limit = min(limit, storage.budgets()['index_batch'])
    if action == 'scan':
        from . import catalog_scan
        result = catalog_scan.scan(index, state, settings, dict(body, limit=limit))
        return dict(result, sync=catalog.sync(index, limit=limit))
    if set(body) - {'action', 'scope', 'instance', 'limit'}:
        raise CliError('bad_param', '同步索引仅接受实例、范围和处理数量。')
    result = catalog.sync(index, limit=limit, rebuild=action == 'rebuild')
    return dict(result, scope=body['scope'])


def changes(query):
    params = _params(query)
    index = open_index()
    _check_scope(index, params)
    after = _number(params.get('after', 0))
    if after and 'scope' not in params:
        raise CliError('bad_param', '继续读取变更需要原索引范围。')
    page = index.changes(after, _number(params.get('limit', 100)))
    return dict(page, scope=index_scope(index.database))


def _inspect(payload):
    from .inspect_media import inspect_media
    return inspect_media(payload)


def _contribute(payload):
    from .contribution import contribute
    return contribute(payload)


def save_workflow_style(query, body):
    from .contribution import contribute
    if not isinstance(body, dict) or not body.get('scope'):
        raise CliError('bad_param', '请先选择画风库。')
    return contribute({k: v for k, v in body.items() if k != 'scope'}, workflow_scope=body['scope'])


def _local_admin_route(fn):
    import functools

    @functools.wraps(fn)
    def wrapped(*args, **kwargs):
        try:
            from agentbridge import plugins as _bridge_plugins
        except ImportError:
            raise CliError('forbidden', '仅本机管理员可访问画风档案库。') from None
        role = _bridge_plugins.current_role()
        if role != 'admin' or not _bridge_plugins.is_loopback(_bridge_plugins.current_remote()):
            raise CliError('forbidden', '仅本机管理员可访问画风档案库。')
        return fn(*args, **kwargs)

    wrapped.local_browser_only = True
    return wrapped


def _style_advice(query, body):
    from . import style_advice
    return style_advice.post(query, body)


def routes(ctx, *, local_route=_local_admin_route, scoped=lambda fn: fn):
    from . import recipes

    def list_assets(query):
        return get(query, records=True)

    list_assets.indexed_lookup = True
    ctx.register_route('GET', '/api/intake/recipes', local_route(recipes.get))
    ctx.register_route('POST', '/api/intake/recipes', local_route(recipes.post))
    ctx.register_route('POST', '/api/intake/style-advice', local_route(_style_advice))
    ctx.register_route('GET', '/api/intake/locate', local_route(lambda q: locate(q, ctx)))
    ctx.register_route('GET', '/api/intake/assets/scope', local_route(_local_scope))
    ctx.register_route('GET', '/api/intake/assets', local_route(list_assets))
    ctx.register_route('GET', '/api/intake/assets/preview', local_route(preview))
    ctx.register_route('GET', '/api/intake/assets/original', local_route(original))
    ctx.register_route('GET', '/api/intake/assets/facets', local_route(lambda: open_index().facets()))
    ctx.register_route('GET', '/api/intake/assets/lookup', local_route(lookup))
    ctx.register_route('GET', '/api/intake/assets/changes', local_route(changes))
    ctx.register_route('POST', '/api/intake/assets', local_route(_local_change))
    ctx.register_route('POST', '/api/intake/assets/style', local_route(save_workflow_style))
    from . import api
    ctx.register_capability('asset.libraries', scoped(lambda p: {'libraries': api.library_options()}),
                            kind='source', title='资源来源库', admin_only=True)
    ctx.register_capability('asset.source', scoped(source), kind='source', title='统一库抽取数据', admin_only=True,
                            public=lambda result: result)
    ctx.register_capability('asset.list', scoped(list_items), kind='source', title='检索资源', admin_only=True)
    ctx.register_capability('asset.references', scoped(_selected_images), kind='source', title='校验原图引用',
                            scope='local', admin_only=True)
    ctx.register_capability('asset.export', scoped(lambda p: _export_images(ctx, p)), kind='sink',
                            title='导出已选择的原图', scope='local', admin_only=True)
    ctx.register_capability('asset.collection', scoped(_record_collection), kind='sink',
                            title='登记已确认的素材集合', scope='local', admin_only=True)
    ctx.register_capability('recipe.candidates', scoped(recipes.candidates), kind='source', title='抽取当前画风配方',
                            scope='local', admin_only=True)
    ctx.register_capability('asset.inspect', scoped(_inspect), kind='source', title='检查待审素材',
                            scope='local', admin_only=True, public=lambda result: result)
    ctx.register_capability('asset.contribute', scoped(_contribute), kind='sink', title='复核后写入统一资源库',
                            scope='local', admin_only=True, public=lambda result: result)
    from .register_png import register
    ctx.register_capability('asset.register_png', scoped(register), kind='sink', title='登记本机 PNG 原件',
                            scope='local', admin_only=True, public=lambda result: result)


def lookup(query):
    from .api import _query_value
    index = open_index()
    _check_scope(index, query, query=True)
    return {'items': index.lookup(_query_value(query, 'sha256'))}
