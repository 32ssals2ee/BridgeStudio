"""本机管理员画风库。所有写操作校验库、修订号及目标版本。"""
import json
from pathlib import Path

from . import api, recipe_model, recipe_query, recipe_store, resources
from .catalog_query import _text
from .errors import CliError
from .recipe_model import digest, encode


_FIELDS = {
    'create': {'title', 'snapshot'}, 'update': {'recipe', 'title', 'snapshot'},
    'link': {'recipe', 'image'}, 'unlink': {'recipe', 'image'},
    'split': {'recipe'}, 'main': {'recipe'}, 'use': {'recipe'},
    'merge': {'recipe', 'target'}, 'exclude': {'recipe', 'target'},
    'exclude_visual': {'image', 'target'},
    'favorite': {'recipe', 'image', 'family_id', 'value'},
    'undo': set(), 'sync': set(), 'rebuild': set(),
}


def _open(request):
    state = api.state_dir()
    settings, _ = api.load_settings(state)
    index = resources.open_index(state, settings)
    resources._check_scope(index, request)
    return index, state, settings


def _lora_inventory():
    """一次请求只读一次本机文件清单。游标仅保存与实例、目录、相对文件名绑定的摘要。"""
    paths = api._HOST_PATHS.get()
    if paths is None:
        return None, None
    from agentbridge import config
    from agentbridge.services import lora

    cfg = config.load()
    instance = paths.instance_id
    root = config.path('comfy_lora_dir', cfg=cfg)
    if cfg['active_instance'] != instance:
        raise CliError('asset_conflict', '工作流实例已切换，请刷新。')
    index = None
    try:
        if root and root.is_dir():
            rows = lora.scan_loras(with_meta=False, source='fs')
            if not rows:
                # rglob 可能跳过无列举权限的目录。只有仍可读的空清单才能证明文件缺失。
                next(root.iterdir(), None)
            if root.is_dir() and all(Path(row['path']) == root / row['rel'].replace('\\', '/') for row in rows):
                index = lora.LoraIndex(row['rel'] for row in rows)
    except (CliError, OSError):
        # 目录离线或扫描中途文件消失，整份清单均无法确认。
        index = None
    latest = config.load()
    if latest['active_instance'] != instance or config.path('comfy_lora_dir', cfg=latest) != root:
        raise CliError('asset_conflict', '工作流实例或 LoRA 目录已切换，请刷新。')
    return digest([instance, str(root), index.files if index else None]), index


def _inventory(filters):
    if isinstance(filters, dict) and 'lora_status' in filters:
        if filters['lora_status'] not in ('complete', 'missing', 'unknown'):
            raise CliError('bad_param', 'LoRA 文件状态需为 complete、missing 或 unknown。')
        return _lora_inventory()


def get(query):
    params = resources._page_params(resources._params(query))
    index, state, settings = _open(params)
    scope = resources.index_scope(index.database)
    if params.get('view') == 'visual':
        from . import visual_neighbors
        return visual_neighbors.search(index, state, settings, scope, params)
    inventory = _inventory(params.get('filters'))
    with recipe_store.ready(index, state, settings) as db:
        revision = recipe_store.revision(db)
        return dict(recipe_query.read(db, scope, revision, params, inventory), scope=scope, revision=revision)


def candidates(payload):
    """本机抽取可在同一读事务分批消费。只为选中项取当前版本的完整快照。"""
    if set(payload) == {'preview_recipes'}:
        refs = payload['preview_recipes']
        if not isinstance(refs, list) or not 1 <= len(refs) <= 50 or not isinstance(refs[0], dict):
            raise CliError('bad_param', '每批请选择 1 至 50 张画风配方。')
        index, state, settings = _open(refs[0])
        scope = resources.index_scope(index.database)
        items = []
        with recipe_store.ready(index, state, settings) as db:
            recipe_query._edges(db, scope)
            for ref in refs:
                key, version = _reference(ref, scope, 'recipe_id')
                item = recipe_query.current_candidate(db, scope, key, version)
                title, thumb = db.execute('SELECT title,thumb_url FROM recipe_cards WHERE recipe_id=?',
                                          (key,)).fetchone()
                picture = db.execute('''SELECT 1 FROM edges e JOIN catalog_items c USING(asset_id)
                                        WHERE e.recipe_id=? AND e.version=?
                                        AND (c.kind='image' OR c.preview_sha256 IS NOT NULL) LIMIT 1''',
                                     (key, version)).fetchone()
                items.append(dict(item, title=title, hasPreview=bool(thumb or picture)))
        return {'items': items}
    if set(payload) == {'recipe'} and isinstance(payload['recipe'], dict):
        ref = payload['recipe']
        index, state, settings = _open(ref)
        scope = resources.index_scope(index.database)
        key, version = _reference(ref, scope, 'recipe_id')
        with recipe_store.ready(index, state, settings) as db:
            return recipe_query.current_candidate(db, scope, key, version)
    if payload.keys() - {'scope', 'filters', 'limit', 'cursor', 'consume'}:
        raise CliError('bad_param', '不支持的配方抽取参数。')
    if 'consume' in payload and (not callable(payload['consume']) or 'cursor' in payload):
        raise CliError('bad_param', '分批读取需要本机回调，不能指定分页游标。')
    index, state, settings = _open(payload)
    scope = resources.index_scope(index.database)
    inventory = _inventory(payload.get('filters'))
    with recipe_store.ready(index, state, settings) as db:
        revision = recipe_store.revision(db)
        page = recipe_query.candidates(db, scope, revision, payload, inventory)
        return dict(page, scope=scope, revision=revision)


def _reference(ref, scope, field):
    if not isinstance(ref, dict) or set(ref) != {'scope', field, 'version'} or ref['scope'] != scope:
        raise CliError('bad_param', '需要当前库内的完整版本引用。')
    return _text(ref[field]), _text(ref['version'])


def _member(db, scope, ref):
    key, version = _reference(ref, scope, 'recipe_id')
    row = db.execute('''SELECT f.*,r.version,r.title FROM members f JOIN recipe_cards r USING(recipe_id)
                        WHERE f.recipe_id=? AND r.version=?''', (key, version)).fetchone()
    if not row:
        raise CliError('asset_conflict', '配方已移除或版本已变更。')
    return row


def _image(db, scope, ref):
    key, version = _reference(ref, scope, 'resource_id')
    row = db.execute('''SELECT asset_id FROM catalog_items WHERE resource_id=? AND version=?
                        AND (kind='image' OR preview_sha256 IS NOT NULL)''', (key, version)).fetchone()
    if not row:
        raise CliError('asset_conflict', '例图已移除或内容版本不匹配。')
    return key


def _save(db, body):
    snapshot = body.get('snapshot')
    recipe_model.analyze(snapshot, strict=True)
    scope = body['scope']
    if 'derived_from' in snapshot:
        key, version = _reference(snapshot['derived_from'], scope, 'recipe_id')
        if not db.execute('SELECT 1 FROM recipe_versions WHERE recipe_id=? AND version=?', (key, version)).fetchone():
            raise CliError('not_found', '未找到派生来源版本。')
    if body['action'] == 'update':
        current = _member(db, scope, body.get('recipe'))
        recipe_id = current['recipe_id']
        title = _text(body.get('title', current['title']))
        origin = 'edit:' + recipe_id
    else:
        recipe_id = None
        title = _text(body.get('title'))
        origin = 'manual:' + digest([title, snapshot])
    source = {'type': 'manual', 'source': snapshot.get('source', 'manual')}
    source.update({k: snapshot[k] for k in ('author', 'alias', 'aliases', 'note', 'favorite') if k in snapshot})
    key, version = recipe_store.save(db, origin, snapshot, title, source, recipe_id=recipe_id,
                                     favorite=snapshot.get('favorite') is True)
    return {'recipe': dict(scope=scope, recipe_id=key, version=version)}


def _favorite(db, body):
    fields = body.keys() & {'recipe', 'image', 'family_id'}
    if len(fields) != 1 or type(body.get('value')) is not bool:
        raise CliError('bad_param', '请选择一个收藏对象和布尔收藏状态。')
    field = fields.pop()
    if field == 'recipe':
        key = _member(db, body['scope'], body[field])['recipe_id']
    elif field == 'image':
        key = _image(db, body['scope'], body[field])
    else:
        key = _text(body[field])
        if not db.execute('SELECT 1 FROM members WHERE family_id=?', (key,)).fetchone():
            raise CliError('not_found', '画风族不存在。')
    return [(field.removesuffix('_id'), key, '', str(int(body['value'])))]


def _edits(db, body):
    action, scope = body['action'], body['scope']
    if action == 'favorite':
        return _favorite(db, body)
    if action == 'exclude_visual':
        first, second = sorted(_image(db, scope, body.get(field)) for field in ('image', 'target'))
        if first == second:
            raise CliError('bad_param', '请选择两张不同的例图。')
        return [('visual', first, second, '1')]
    if action in ('link', 'unlink'):
        key, version = _reference(body.get('recipe'), scope, 'recipe_id')
        image = _image(db, scope, body.get('image'))
        # 折叠后每个来源仍可按实际快照关联。人工更新后只允许新头，旧关联可单独解除。
        allowed = db.execute('''SELECT 1 FROM recipe_cards r WHERE recipe_id=? AND (version=? OR
            (NOT EXISTS(SELECT 1 FROM recipe_sources WHERE origin='edit:'||r.recipe_id) AND EXISTS(
                SELECT 1 FROM recipe_sources s WHERE s.recipe_id=r.recipe_id AND s.version=? AND s.live)))''',
            (key, version, version)).fetchone()
        if not allowed and action == 'unlink':
            recipe_query._edges(db, scope)
            allowed = db.execute('''SELECT 1 FROM edges e JOIN catalog_items c USING(asset_id)
                WHERE e.recipe_id=? AND e.version=? AND c.resource_id=?''', (key, version, image)).fetchone()
        if not allowed:
            raise CliError('asset_conflict', '关联的配方版本已过期。')
        return [('link', key, image, version if action == 'link' else '')]
    current = _member(db, scope, body.get('recipe'))
    key, family = current['recipe_id'], current['family_id']
    if action == 'main':
        return [('main', family, '', key)]
    if action == 'split':
        return [('family', key, '', digest(['split', key, body['revision']]))]
    target = _member(db, scope, body.get('target'))
    other = target['recipe_id']
    if key == other:
        raise CliError('bad_param', '请指定两个不同的配方。')
    if action == 'exclude':
        return [('exclude', min(key, other), max(key, other), '1')]
    if family == target['family_id']:
        return []
    moves = [('family', row[0], '', target['family_id']) for row in
             db.execute('SELECT recipe_id FROM members WHERE family_id=?', (family,))]
    moves.append(('main', target['family_id'], '', target['main_id']))
    return moves


def _manual(db, body):
    undo = body['action'] == 'undo'
    if undo:
        last = db.execute('SELECT * FROM recipe_undo ORDER BY seq DESC LIMIT 1').fetchone()
        if not last:
            raise CliError('not_found', '没有可撤销的人工调整。')
        edits = json.loads(last['edits'])
        db.execute('DELETE FROM recipe_undo WHERE seq=?', (last['seq'],))
    else:
        edits = _edits(db, body)
    inverse = []
    for kind, subject, target, value in edits:
        key = (kind, subject, target)
        before = db.execute('SELECT value FROM recipe_choices WHERE kind=? AND subject=? AND target=?', key).fetchone()
        old = before[0] if before else None
        if value == old:
            continue
        inverse.append((*key, old))
        if value is None:
            db.execute('DELETE FROM recipe_choices WHERE kind=? AND subject=? AND target=?', key)
        else:
            db.execute('INSERT OR REPLACE INTO recipe_choices VALUES(?,?,?,?)', (*key, value))
    if inverse and not undo:
        db.execute('INSERT INTO recipe_undo(edits) VALUES(?)', (encode(inverse),))
    return {'changed': bool(inverse)}


def post(query, body):
    if set(query) - {'t'} or not isinstance(body, dict) or not isinstance(body.get('action'), str):
        raise CliError('bad_param', '请在请求体中指定画风操作。')
    action = body['action']
    if (action not in _FIELDS or body.keys() - {'action', 'scope', 'revision'} - _FIELDS[action]
            or not body.get('scope') or type(body.get('revision')) is not int):
        raise CliError('bad_param', '请检查操作字段、当前索引范围及修订号。')
    index, state, settings = _open(body)
    entries = recipe_store.archives(index, state, settings) if action in ('sync', 'rebuild') else None
    with recipe_store.ready(index, state, settings, write=True) as db:
        if recipe_store.revision(db) != body['revision']:
            raise CliError('asset_conflict', '画风库已变更，请刷新后再操作。')
        if action not in ('sync', 'rebuild', 'undo', 'create', 'exclude_visual'):
            recipe_query.prepare(db)
        before = db.total_changes
        if action in ('create', 'update'):
            result = _save(db, body)
        elif action == 'use':
            member = _member(db, body['scope'], body.get('recipe'))
            db.execute('''INSERT INTO recipe_usage VALUES(?,1,CURRENT_TIMESTAMP)
                ON CONFLICT(recipe_id) DO UPDATE SET uses=uses+1,last_used=CURRENT_TIMESTAMP''', (member['recipe_id'],))
            result = {}
        elif entries is not None:
            recipe_store.refresh(db, entries, action == 'rebuild')
            result = {'processed': len(entries[0])}
        else:
            result = _manual(db, body)
        revision = recipe_store.advance(db) if db.total_changes != before else body['revision']
        return dict(result, scope=body['scope'], revision=revision)
