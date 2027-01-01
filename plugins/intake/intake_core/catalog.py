"""资源查询投影。变更读取、受影响的成员替换和游标推进共用写事务。"""
import json
import math
import sqlite3
from contextlib import closing

from .assets import _CAPTION, _change_rows, _normalized
from .catalog_query import prepare, query
from .errors import CliError, HAS_FRAMEWORK
from .metadata import _as_float


_SCHEMA = (
    '''CREATE TABLE catalog_progress (
        id INTEGER PRIMARY KEY CHECK(id=1), after_seq INTEGER NOT NULL)''',
    'INSERT INTO catalog_progress VALUES(1,0)',
    '''CREATE TABLE catalog_items (
        asset_id INTEGER PRIMARY KEY REFERENCES assets(id), resource_id TEXT NOT NULL UNIQUE,
        version TEXT NOT NULL, created_at TEXT NOT NULL, kind TEXT NOT NULL, storage TEXT NOT NULL,
        last_status TEXT NOT NULL, model TEXT NOT NULL, source TEXT NOT NULL, lora_count INTEGER NOT NULL,
        has_style INTEGER NOT NULL, has_prompt INTEGER NOT NULL, caption TEXT NOT NULL, slug TEXT,
        preview_sha256 TEXT, change_seq INTEGER NOT NULL)''',
    'CREATE INDEX catalog_date ON catalog_items(created_at,resource_id)',
    'CREATE INDEX catalog_kind ON catalog_items(kind,created_at,resource_id)',
    'CREATE INDEX catalog_storage ON catalog_items(kind,storage)',
    'CREATE INDEX catalog_model ON catalog_items(model,created_at,resource_id)',
    'CREATE INDEX catalog_source ON catalog_items(source,created_at,resource_id)',
    'CREATE INDEX catalog_count ON catalog_items(lora_count,asset_id)',
    '''CREATE TABLE catalog_loras (
        asset_id INTEGER NOT NULL REFERENCES catalog_items(asset_id) ON DELETE CASCADE,
        position INTEGER NOT NULL, name TEXT NOT NULL, model_weight REAL NOT NULL, clip_weight REAL NOT NULL,
        active INTEGER NOT NULL, stage TEXT NOT NULL, PRIMARY KEY(asset_id, position)) WITHOUT ROWID''',
    'CREATE INDEX catalog_member_v2 ON catalog_loras(name,active,asset_id)',
)


def _checkpoint(db):
    # 旧成员投影只看行开关，复用原有的断点重建，不改资源和句柄。
    tables = db.execute("""SELECT count(*) FROM sqlite_master
        WHERE name IN ('catalog_progress','catalog_items','catalog_loras','catalog_member_v2')""").fetchone()[0]
    if tables == 4:
        return db.execute('SELECT max(after_seq) FROM catalog_progress').fetchone()[0]
    return None


def _latest(db):
    return db.execute('SELECT coalesce(max(change_seq),0) FROM assets').fetchone()[0]


def _weight(value, default):
    try:
        weight = _as_float(value, default)
    except OverflowError:
        return default
    return weight if math.isfinite(weight) else default


def _enabled(item):
    active = item.get('active', True)
    if isinstance(active, str):
        return active.strip().lower() not in ('false', '0', 'no', 'off', '')
    return bool(active)


def _members(data):
    # 早期记录把 loras 直接放在提示词下，使用 strength 表示权重。
    groups = data.get('groups') or [data]
    if not isinstance(groups, list):
        return
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get('loras'), list):
            continue
        enabled = _enabled(group)
        for member in group['loras']:
            name = _normalized(member.get('name')) if isinstance(member, dict) else ''
            if not name:
                continue
            model = _weight(member.get('model_weight', member.get('strength')), 1.0)
            clip = _weight(member.get('clip_weight'), model)
            yield name, model, clip, enabled and _enabled(member), str(group.get('stage') or '')


def _project(db, change):
    key = change['id']
    row = db.execute(f'''SELECT a.kind,a.created_at,v.sha256,s.slug,s.model,s.extra AS style,
        p.extra AS prompt,{_CAPTION} FROM assets a
        LEFT JOIN variants v ON v.asset_id=a.id AND v.role='preview'
        LEFT JOIN styles s ON s.asset_id=a.id LEFT JOIN prompts p ON p.asset_id=a.id
        WHERE a.id=?''', (key,)).fetchone()
    style = json.loads(row['style'] or '{}')
    prompt = json.loads(row['prompt'] or '{}')
    model = row['model'] or prompt.get('model')
    if isinstance(model, dict):
        model = model.get('unet')
    source = style.get('source') or prompt.get('source')
    # 同一次导入可同时写提示词和画风。以画风栈为准，避免把重复加载误计两遍。
    stack = style if 'groups' in style or 'loras' in style else prompt
    members = list(_members(stack))
    count = sum(active for _, _, _, active, _ in members)
    db.execute('''INSERT INTO catalog_items (
        asset_id,resource_id,version,created_at,kind,storage,last_status,model,source,lora_count,
        has_style,has_prompt,caption,slug,preview_sha256,change_seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
        (key, change['resource_id'], change['version'], row['created_at'], row['kind'], change['storage'],
         change['last_status'], _normalized(model), _normalized(source), count, row['style'] is not None,
         row['prompt'] is not None, row['caption'], row['slug'], row['sha256'], change['change_seq']))
    db.executemany('INSERT INTO catalog_loras VALUES(?,?,?,?,?,?,?)',
                   ((key, position, *member) for position, member in enumerate(members)))


def _consume(db, limit, rebuild=False):
    after = _checkpoint(db)
    latest = _latest(db)
    if rebuild or after is None or after > latest:
        # 只丢弃派生数据。扫描进度、集合、标签与其他消费者的归类记录均由各自的表持有。
        for table in ('catalog_loras', 'catalog_items', 'catalog_progress'):
            db.execute(f'DROP TABLE IF EXISTS {table}')
        for statement in _SCHEMA:
            db.execute(statement)
        after = 0
    changes = list(_change_rows(db, after, limit))
    for change in changes:
        db.execute('DELETE FROM catalog_items WHERE asset_id=?', (change['id'],))
        if change['deleted_at'] is None:
            _project(db, change)
        after = change['change_seq']
    if changes:
        db.execute('UPDATE catalog_progress SET after_seq=? WHERE id=1', (after,))
    return {'processed': len(changes), 'after': after, 'done': after == latest}


def sync(index, *, limit=200, rebuild=False):
    """后台每次推进一批。重建仅在第一批重置，后续用普通同步续跑。"""
    if type(limit) is not int or not 1 <= limit <= 200:
        raise CliError('bad_param', '同步数量需为 1 至 200 的整数。')
    with index._transaction(write=True) as db:
        return _consume(db, limit, rebuild)


def page(index, payload, scope):
    prepared = prepare(payload, scope)
    with index._transaction() as db:
        if _checkpoint(db) == _latest(db):
            return query(db, prepared, scope)
    # 冷库或通知积压按批提交。最终一批和查询同一快照，避免查到一半更新的关联。
    while True:
        with index._transaction(write=True) as db:
            if _consume(db, 200)['done']:
                return query(db, prepared, scope)


def quick_search(database, payload, scope):
    """Only read a published projection. Even a cold search must not initialize or migrate the index."""
    from . import assets, catalog_query

    if (payload.get('view') != 'image' or not isinstance(payload.get('filters'), dict)
            or set(payload['filters']) != {'q'} or payload.get('sort', 'newest') != 'newest'):
        raise CliError('bad_param', '请提供图片索引关键词。')
    prepared = prepare(payload, 'quick:' + scope)
    pending = '图片索引尚未就绪，请到图库 → 索引管理 → 增量扫描 / 续扫。'
    if not HAS_FRAMEWORK or not database.is_file():
        raise CliError('index_pending', pending)
    from agentbridge import sqlite_util

    try:
        with closing(sqlite_util.connect(database, readonly=True)) as db, sqlite_util.read_tx(db):
            db.row_factory = sqlite3.Row
            if (db.execute('PRAGMA application_id').fetchone()[0] != assets._APP_ID or
                    db.execute('PRAGMA user_version').fetchone()[0] != assets._VERSION):
                raise CliError('index_pending', pending)
            checkpoint = _checkpoint(db)
            if checkpoint is None or checkpoint != _latest(db):
                raise CliError('index_pending', pending)
            result = catalog_query.quick_page(db, prepared, scope, checkpoint)
            if not prepared.anchor and not result['scanned']:
                raise CliError('index_pending', '图片索引中暂无图片，请到图库 → 索引管理 → 增量扫描 / 续扫。')
            return result
    except sqlite3.Error:
        raise CliError('index_unavailable', '无法读取图片索引，请在图库的索引管理中核对。') from None
