"""按选定例图分批比较。仅缓存视觉特征，关联、排除和权限每次都读当前库。"""
import io
import json
from pathlib import Path
import threading

from agentbridge import plugins
from agentbridge.services import ai_cache, preview_cache, storage

from . import api, asset_previews, catalog, catalog_query, recipe_query, recipe_store, resources, thumbs
from .errors import CliError
from .recipe_model import digest


_METHOD = 'intake.visual.rgb-layout.v1'
_worker = threading.BoundedSemaphore(1)


def _features(raw):
    """排序后的通道分位值比较配色，空间网格保留明暗方向和局部色块。"""
    image = thumbs.pillow_image()
    from PIL import ImageOps
    try:
        with image.open(io.BytesIO(raw), formats=['PNG', 'JPEG', 'WEBP']) as source:
            if max(source.size) > 640:
                raise CliError('thumb_failed', '预览尺寸超出范围。')
            rgba = ImageOps.exif_transpose(source).convert('RGBA')
            frame = image.new('RGB', rgba.size, 'white')
            frame.paste(rgba, mask=rgba.getchannel('A'))
            grid = frame.resize((8, 8), image.Resampling.BOX)
            palette = [v for channel in grid.split() for v in sorted(channel.tobytes())[2::4]]
            return [palette, list(grid.convert('L').tobytes()), list(grid.resize((4, 4)).tobytes())]
    except (OSError, ValueError, KeyError, image.DecompressionBombError) as exc:
        raise CliError('thumb_failed', '例图预览无法解码。') from exc


def _distance(first, second):
    return sum(abs(a - b) for a, b in zip(first, second)) / len(first)


def _compare(first, second):
    palette, light, blocks = (_distance(a, b) for a, b in zip(first, second))
    color = max(0, 100 - palette * .8)
    layout = max(0, 100 - light * .7 - blocks * .35)
    score = round(.55 * color + .45 * layout, 1)
    color, layout = round(color), round(layout)
    return dict(score=score, color=color, layout=layout,
                suggested=score >= 82 and color >= 75 and layout >= 70)


def _sources(index, state, settings):
    # 通用文件授权也覆盖仍登记的停用库。视觉检索还需遵守画风库开关，含跨批次与缓存命中。
    libraries, _ = api._library_items(state, settings=settings, brief=False)
    styles = [lib for lib in libraries if lib.get('type') == 'style-md' and lib.get('id')]
    active = {lib['id']: str(lib['path']) for lib in styles if lib['enabled']}
    disabled = {Path(lib['path']) for lib in styles if not lib['enabled'] and lib.get('path')}
    roots = set(resources._roots(state, api.vault_or_none(None, settings))) - disabled
    index.external_roots = lambda: roots
    return active, digest([active, sorted(map(str, roots))])


def _check_access(index, row):
    if row['last_status'] == 'denied':
        raise CliError('path_denied', '例图来源已停用或无权访问。')
    if row['external_path']:
        index._external_path(row['external_path'], row['external_root'])


def _vector(index, state, scope, row):
    _check_access(index, row)
    ref = recipe_query._image_ref(scope, row)
    key = [scope, row['resource_id'], row['version'], row['preview_sha256']]

    def compute():
        if ref['preview_ready']:
            obj = index.image_variant(row['asset_id'], 'preview')
            if not obj or obj['sha256'] != row['preview_sha256'] or obj['version'] != row['version']:
                raise CliError('asset_conflict', '例图预览已变化，请重新检索。')
            if obj['size'] > 4 * 1024 * 1024 or max(obj['width'], obj['height']) > 640:
                raise CliError('thumb_failed', '独立预览过大。')
            try:
                raw = index.read_image(obj)
            except CliError as exc:
                if exc.code != 'not_found':
                    raise
                cache = asset_previews._cache(index, scope)
                identity = (scope, str(row['asset_id']), row['version'])
                raw = cache.get((*identity, 320)) or cache.get((*identity, 640))
                if not raw:
                    raise
        else:
            # 历史导入可能共用原件。沿用分级预览的缓存、解码限流和离线回退。
            raw = asset_previews.preview(dict(scope=scope, resource_id=row['resource_id'],
                                              version=row['version'], size='320'))[2]
        with preview_cache.DECODERS:
            return _features(raw)

    vector = ai_cache.fetch(state, _METHOD, key, compute, cancelled=plugins.browser_session_revoked)
    if vector is None:
        raise CliError('forbidden', '会话已结束。')
    return vector


_SELECT = '''SELECT c.*, d.external_path, d.external_root FROM catalog_items c
             LEFT JOIN dedupe d ON d.sha256=c.version'''


def _batch(db, scope, params, limit, sources):
    revision = recipe_store.revision(db)
    key = catalog_query._text(params.get('resource_id'))
    version = catalog_query._text(params.get('version'))
    anchor = db.execute(_SELECT + ' WHERE c.resource_id=?', (key,)).fetchone()
    if not anchor or anchor['version'] != version:
        raise CliError('asset_conflict', '例图已移除或版本已变化，请重新选择。')
    if anchor['kind'] != 'image' and not anchor['preview_sha256']:
        raise CliError('not_found', '这份资料没有可比较的例图。')
    context = digest([_METHOD, scope, key, version, sources])
    after = ''
    if 'cursor' in params:
        high, _, after = catalog_query._resume(params['cursor'], context)
        if high != revision:
            raise CliError('asset_conflict', '画风库已变化，请重新检索。')
    rows = db.execute(_SELECT + ''' WHERE c.resource_id>? AND c.resource_id<>?
        AND (c.kind='image' OR c.preview_sha256 IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM recipe_choices x WHERE x.kind='visual'
            AND x.subject=min(c.resource_id,?) AND x.target=max(c.resource_id,?))
        ORDER BY c.resource_id LIMIT ?''', (after, key, key, key, limit + 1)).fetchall()
    # 没有独立微型预览的旧记录，每批最多为两个候选请求分级预览。
    fallback = 0
    for i, row in enumerate(rows[:limit]):
        if row['preview_sha256'] in (None, row['version']):
            fallback += 1
            if fallback > 2:
                limit = i
                break
    token = None
    if len(rows) > limit:
        token = catalog_query._cursor(context, revision, '', rows[limit - 1]['resource_id'])
    return revision, anchor, rows[:limit], token


def _links(db, scope, anchor, rows, active):
    recipe_query._edges(db, scope, batch=[anchor['asset_id'], *(r['asset_id'] for r in rows)])
    links = {row['asset_id']: [] for row in rows}
    excluded = set()
    for row in db.execute('''SELECT DISTINCT e.asset_id,e.recipe_id,e.version,v.title,r.version AS current_version,
            v.seq IS NULL AS missing,r.lora_count,json_extract(v.source,'$.library_id') AS library_id,
            CASE WHEN r.version<>e.version THEN v.snapshot END AS historical,
            coalesce(f.value,r.auto_family) AS family_id,
            EXISTS(SELECT 1 FROM edges a JOIN recipe_choices x ON x.kind='exclude'
                AND x.subject=min(a.recipe_id,e.recipe_id) AND x.target=max(a.recipe_id,e.recipe_id)
                WHERE a.asset_id=?) AS excluded
        FROM edges e JOIN recipe_cards r USING(recipe_id) LEFT JOIN recipe_versions v
            ON v.recipe_id=e.recipe_id AND v.version=e.version
        LEFT JOIN recipe_choices f ON f.kind='family' AND f.subject=e.recipe_id AND f.target=''
        WHERE e.asset_id<>? ORDER BY v.seq''', (anchor['asset_id'], anchor['asset_id'])):
        if row['library_id'] and row['library_id'] not in active:
            continue
        if row['excluded']:
            excluded.add(row['asset_id'])
        else:
            count = row['lora_count']
            if row['historical']:
                count = sum(member[3] for member in catalog._members(json.loads(row['historical'])))
            links[row['asset_id']].append(dict(recipe_query._ref(scope, row), title=row['title'],
                                               missing=bool(row['missing']), lora_count=count,
                                               family_id=row['family_id'], current_version=row['current_version']))
    return links, excluded


def _search(index, state, settings, scope, params):
    limit = min(params.get('limit', 24), 24, storage.budgets()['index_batch'])
    active, sources = _sources(index, state, settings)
    with recipe_store.ready(index, state, settings) as db:
        revision, anchor, rows, cursor = _batch(db, scope, params, limit, sources)
        links, excluded = _links(db, scope, anchor, rows, active)

    # 特征计算和缓存写入都在资源库读事务外，避免阻塞入库和人工调整。
    try:
        base = _vector(index, state, scope, anchor)
    except CliError as exc:
        if exc.code in ('not_found', 'thumb_failed'):
            raise CliError(exc.code, '选定例图没有可用预览，请检查原图或重新载入。') from exc
        raise
    items = []
    skipped = 0
    for row in rows:
        if plugins.browser_session_revoked():
            raise CliError('forbidden', '会话已结束。')
        try:
            vector = _vector(index, state, scope, row)
        except CliError as exc:
            if exc.code not in ('not_found', 'thumb_failed', 'path_denied'):
                raise
            skipped += 1
            continue
        metric = _compare(base, vector)
        if metric['score'] < 60:
            continue
        recipes = links[row['asset_id']]
        if all(link['missing'] for link in recipes):
            metric['suggested'] = False
        items.append(dict(recipe_query._image_ref(scope, row), **metric, recipes=recipes,
                          excluded=row['asset_id'] in excluded, caption=row['caption'] or row['slug'],
                          last_status=row['last_status']))

    latest = asset_previews._check_library(index)
    if _sources(index, state, latest)[1] != sources:
        raise CliError('asset_conflict', '检索期间例图来源已变化，请重新检索。')
    _check_access(index, anchor)
    visible = {item['resource_id'] for item in items}
    for row in rows:
        if row['resource_id'] in visible:
            _check_access(index, row)
    with recipe_store.ready(index, state, latest) as db:
        if revision != recipe_store.revision(db):
            raise CliError('asset_conflict', '检索期间画风库已变化，请重新检索。')
    if plugins.browser_session_revoked():
        raise CliError('forbidden', '会话已结束。')
    items.sort(key=lambda x: (-x['score'], x['resource_id']))
    return dict(scope=scope, revision=revision, image=recipe_query._image_ref(scope, anchor),
                items=items, checked=len(rows), skipped=skipped, next_cursor=cursor)


def search(index, state, settings, scope, params):
    if 'scope' not in params or params.keys() - {'view', 'scope', 'resource_id', 'version', 'limit', 'cursor'}:
        raise CliError('bad_param', '请指定当前库和完整例图版本。')
    if params.get('limit', 24) > 200:
        raise CliError('bad_param', '每批数量需为 1 至 200 的整数。')
    if not _worker.acquire(blocking=False):
        raise CliError('busy', '另一批例图正在比较，请稍后继续。')
    try:
        return _search(index, state, settings, scope, params)
    except ImportError as exc:
        raise CliError('unavailable', '当前环境无法解码例图，仍可按配方整理。') from exc
    finally:
        _worker.release()
