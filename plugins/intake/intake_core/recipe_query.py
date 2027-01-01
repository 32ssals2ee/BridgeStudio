"""先对配方与资源的关联行筛选，再按三种稳定身份折叠和分页。"""
import json
import re

from . import catalog_query, recipe_model
from .assets import _normalized
from .catalog_query import _text
from .errors import CliError
from .recipe_model import digest


_KEYS = {'image': 'resource_id', 'recipe': 'recipe_id', 'family': 'family_id'}


def _family_rows(columns, starred, scan=''):
    return f'''
            SELECT {columns},coalesce(f.value,c.auto_family) AS family_id,
                coalesce(CAST(star.value AS INTEGER),c.pinned OR {starred}) AS favorite
            FROM recipe_cards c {scan}
            LEFT JOIN recipe_choices f ON f.kind='family' AND f.subject=c.recipe_id AND f.target=''
            LEFT JOIN recipe_choices star ON star.kind='recipe' AND star.subject=c.recipe_id AND star.target=''
    '''


_FAMILIES = _family_rows('c.recipe_id,c.seq', '''EXISTS (
    SELECT 1 FROM recipe_sources s JOIN recipe_stars USING(asset_id)
    JOIN assets a ON a.id=s.asset_id WHERE s.recipe_id=c.recipe_id AND s.live AND a.kind='text')''')


def prepare(db):
    # 临时表只在本次读快照中存在。先确定主配方，筛选不会把命中项误设为主。
    db.execute(f'''CREATE TEMP TABLE members AS
        WITH families AS ({_FAMILIES})
        SELECT f.*,first_value(recipe_id) OVER (PARTITION BY family_id
            ORDER BY (p.value=recipe_id) DESC,seq) AS main_id,
            coalesce(u.uses,0) AS uses,u.last_used FROM families f
            LEFT JOIN recipe_choices p ON p.kind='main' AND p.subject=f.family_id AND p.target=''
            LEFT JOIN recipe_usage u USING(recipe_id)''')
    db.execute('CREATE UNIQUE INDEX by_recipe ON members(recipe_id)')
    db.execute('CREATE INDEX by_family ON members(family_id)')


def _edges(db, scope, *, batch=None, tagged=False):
    # 借用已有例图时，集合、词和标签仍归登记记录，避免串入原图上的其他配方。
    pictures = 'catalog_items'
    restrict = ''
    borrowed = manual = ''
    if batch is not None:
        db.execute('''CREATE TEMP TABLE visual_images AS
                      SELECT asset_id,resource_id,version,kind,preview_sha256 FROM catalog_items
                      WHERE asset_id IN (SELECT value FROM json_each(?))''', (json.dumps(batch),))
        pictures = 'visual_images'
        restrict = 'AND asset_id IN (SELECT asset_id FROM visual_images)'
    if tagged:
        restrict = 'AND asset_id IN (SELECT asset_id FROM tagged)'
        borrowed = 'AND s.asset_id IN (SELECT asset_id FROM tagged)'
        manual = 'AND coalesce(s.asset_id,c.asset_id) IN (SELECT asset_id FROM tagged)'
    archive_images = 'tagged' if tagged else pictures
    # 标签已缩小关联集，让 SQLite 按命中行查资源主键，避免反向遍历全库。
    image_join = 'CROSS JOIN' if tagged else 'JOIN'
    db.execute(f'''CREATE TEMP TABLE edges AS
        WITH automatic AS (
            SELECT recipe_id,asset_id,version,NULL AS source_id FROM recipe_sources
                WHERE live AND asset_id IS NOT NULL {restrict}
            UNION ALL SELECT s.recipe_id,c.asset_id,s.version,NULL FROM recipe_sources s
                JOIN {archive_images} c ON c.version=s.digest AND c.kind='image' WHERE s.live AND s.asset_id IS NULL
            UNION ALL SELECT s.recipe_id,c.asset_id,s.version,s.asset_id FROM recipe_sources s
                JOIN recipe_versions v USING(recipe_id,version)
                JOIN {pictures} c ON c.resource_id=json_extract(v.source,'$.image.resource_id') AND c.version=s.digest
                WHERE s.live AND s.asset_id IS NOT NULL AND s.digest IS NOT NULL {borrowed}
                AND json_extract(v.source,'$.image.scope')=? AND (c.kind='image' OR c.preview_sha256 IS NOT NULL))
        SELECT a.* FROM automatic a {image_join} {pictures} c USING(asset_id)
            WHERE NOT EXISTS (SELECT 1 FROM recipe_choices x WHERE x.kind='link'
                AND x.subject=a.recipe_id AND x.target=c.resource_id)
        UNION SELECT x.subject,c.asset_id,x.value,s.asset_id FROM recipe_choices x
            JOIN {pictures} c ON c.resource_id=x.target JOIN recipe_cards f ON f.recipe_id=x.subject
            LEFT JOIN recipe_sources s ON s.recipe_id=x.subject AND s.version=x.value AND s.live AND s.digest IS NOT NULL
            WHERE x.kind='link' AND x.value<>'' {manual}''', (scope,))
    if tagged:
        return
    db.execute('CREATE INDEX by_member ON edges(recipe_id)')
    db.execute('CREATE INDEX by_image ON edges(asset_id)')


def _star(db, kind, key):
    row = db.execute("SELECT value FROM recipe_choices WHERE kind=? AND subject=? AND target=''", (kind, key)).fetchone()
    if row is None and kind == 'image':
        return bool(db.execute('''SELECT 1 FROM recipe_stars JOIN catalog_items USING(asset_id)
                                  WHERE resource_id=?''', (key,)).fetchone())
    return bool(row and row[0] == '1')


def _ref(scope, row):
    return dict(scope=scope, recipe_id=row['recipe_id'], version=row['version'])


def _image_ref(scope, row):
    return dict(scope=scope, resource_id=row['resource_id'], version=row['version'],
                preview_ready=bool(row['preview_sha256'] and row['preview_sha256'] != row['version']))


def _related(db, scope, key, snapshot, *, relation=None):
    """只展开有共同成员、词或明确派生/归组关系的候选版本。"""
    current = db.execute('SELECT * FROM members WHERE recipe_id=?', (key,)).fetchone()
    if not current:
        return []
    identity, stack = recipe_model._profile(snapshot)
    parent = snapshot.get('derived_from')
    parent_id = parent.get('recipe_id') if isinstance(parent, dict) else None
    names = [_normalized(row['name']) for row in stack]
    rows = db.execute('''SELECT r.recipe_id,r.version,r.title,r.derived_from,v.snapshot,f.family_id FROM recipe_cards r
        JOIN members f USING(recipe_id) JOIN recipe_versions v USING(recipe_id,version)
        WHERE r.recipe_id<>:key AND (r.seq IN (SELECT seq FROM recipe_loras WHERE name IN
            (SELECT value FROM json_each(:names))) OR f.family_id=:family OR r.derived_from=:key
            OR r.recipe_id=:parent OR r.seq IN (SELECT seq FROM recipe_terms WHERE term IN
                (SELECT value FROM json_each(:words))))
        AND NOT EXISTS (SELECT 1 FROM recipe_choices x WHERE x.kind='exclude'
            AND x.subject=min(:key,r.recipe_id) AND x.target=max(:key,r.recipe_id))''',
        dict(key=key, names=json.dumps(names), family=current['family_id'],
             words=json.dumps(sorted(recipe_model._terms(identity))),
             parent=parent_id if isinstance(parent_id, str) else None))
    matches = []
    for row in rows:
        result = recipe_model.compare(snapshot, json.loads(row['snapshot']), distinguish_stack=relation == 'stack')
        derived = row['derived_from'] == key or parent_id == row['recipe_id']
        if derived and (relation == 'derived' or not result['relation']):
            result['relation'] = 'derived'
        if not result['relation'] and row['family_id'] == current['family_id']:
            result['relation'] = 'manual'
        if result['relation'] and (not relation or relation == result['relation']):
            matches.append(dict(_ref(scope, row), title=row['title'], family_id=row['family_id'], derived=derived, **result))
    return sorted(matches, key=lambda r: (-r['score'], r['recipe_id']))


def _relations(db, scope, filters):
    relation = filters.pop('relation')
    if relation not in ('weight', 'stack', 'combination', 'similar', 'derived', 'candidate'):
        raise CliError('bad_param', '不支持的配方关系。')
    key = _text(filters.pop('relative_to', None))
    row = db.execute('''SELECT v.snapshot FROM recipe_cards r JOIN recipe_versions v USING(recipe_id,version)
                        WHERE recipe_id=?''', (key,)).fetchone()
    if not row:
        raise CliError('not_found', '参照配方不存在。')
    return [r['recipe_id'] for r in _related(db, scope, key, json.loads(row[0]), relation=relation)]


def _file_status(index, name):
    if index is None or name in recipe_model._UNKNOWN or '…' in name:
        return 'unknown'
    from agentbridge.services.lora import relative_lora

    if not relative_lora(name):
        return 'unknown'
    matches = index.matches(name)
    if not matches:
        return 'missing'
    return 'complete' if len(matches) == 1 else 'unknown'


def _file_filter(db, index, status):
    # 成员投影只保存有名称的项。候选需区分显式空栈与未记录或缺名的栈。
    unknown, missing = set(), set()
    for seq, raw in db.execute('''SELECT r.seq,v.snapshot FROM recipe_cards r
            JOIN recipe_versions v USING(recipe_id,version) WHERE r.exact IS NULL'''):
        snapshot = json.loads(raw)
        try:
            _, members, _ = recipe_model._stack(snapshot)
        except CliError:
            unknown.add(seq)
            continue
        if (('groups' not in snapshot and 'loras' not in snapshot)
                or any(not row['name'] and row['active'] is not False for row in members)):
            unknown.add(seq)

    # 只按不同的启用名称查本次索引，某项确定缺失优先于其他项待确认。
    checked = {}
    for seq, name in db.execute('SELECT seq,name FROM recipe_loras WHERE active'):
        if name not in checked:
            checked[name] = _file_status(index, name)
        if checked[name] == 'missing':
            missing.add(seq)
        elif checked[name] == 'unknown':
            unknown.add(seq)
    if status == 'complete':
        return 'r.seq IS NOT NULL AND r.seq NOT IN (SELECT value FROM json_each(?))', list(missing | unknown)
    keys = missing if status == 'missing' else unknown - missing
    return 'r.seq IN (SELECT value FROM json_each(?))', list(keys)


def _conditions(db, scope, view, filters, lora_index):
    if not isinstance(filters, dict):
        raise CliError('bad_param', 'filters 需要对象。')
    rest = filters.copy()
    clauses, args = [], []
    if 'lora_status' in rest:
        clause, keys = _file_filter(db, lora_index, rest.pop('lora_status'))
        clauses.append(clause)
        args.append(json.dumps(keys))
    # 用现有组合查询编译器处理顺序无关的集合筛选，成员严格限于当前配方。
    loras = {k: rest.pop(k) for k in list(rest) if k.startswith(('loras_', 'lora_'))}
    if loras:
        terms, values = catalog_query._conditions(loras, 'resource')
        clauses.append('''r.seq IN (WITH catalog_loras AS
            (SELECT seq AS asset_id,name,active,model_weight,clip_weight FROM recipe_loras)
            SELECT c.asset_id FROM (SELECT seq AS asset_id,lora_count FROM recipe_cards) c WHERE '''
                       + ' AND '.join(terms) + ')')
        args.extend(values)
    if 'relation' in rest:
        clauses.append('r.recipe_id IN (SELECT value FROM json_each(?))')
        args.append(json.dumps(_relations(db, scope, rest)))
    for name, field in [('recipe_id', 'r.recipe_id'), ('family_id', 'f.family_id'), ('resource_id', 'i.resource_id'),
                        ('used_since', 'f.last_used')]:
        if name in rest:
            clauses.append(field + ('>=?' if name == 'used_since' else '=?'))
            args.append(_text(rest.pop(name)))
    if 'artist' in rest:
        clauses.append('(instr(r.artist,?) OR instr(lower(r.style_words),?))')
        args.extend([_normalized(_text(rest.pop('artist')))] * 2)
    if 'model' in rest:
        clauses.append('lower(coalesce(r.model,c.model))=?')
        args.append(_normalized(_text(rest.pop('model'))))
    if 'source' in rest:
        clauses.append('''(c.source=? OR EXISTS (SELECT 1 FROM recipe_sources s JOIN recipe_versions v
            USING(recipe_id,version) WHERE s.recipe_id=r.recipe_id AND s.live
            AND (s.asset_id IS NULL OR s.asset_id=c.asset_id) AND
            ? IN (lower(json_extract(v.source,'$.type')),lower(json_extract(v.source,'$.source')))))''')
        args.extend([_normalized(_text(rest.pop('source')))] * 2)
    if 'collection' in rest:
        terms, values = catalog_query._conditions({'collection': rest.pop('collection')}, 'resource')
        clauses.append('(' + terms[0] + ''' OR EXISTS (SELECT 1 FROM recipe_sources s JOIN recipe_versions v
            USING(recipe_id,version) WHERE s.live AND s.recipe_id=r.recipe_id
            AND json_extract(v.source,'$.library_id')=?))''')
        args.extend(values * 2)
    if 'q' in rest:
        term = _text(rest.pop('q'))
        terms, values = catalog_query._conditions({'q': term}, 'resource')
        clauses.append('''(instr(r.search,?) OR EXISTS (SELECT 1 FROM recipe_sources s
            JOIN recipe_versions v USING(recipe_id,version) WHERE s.recipe_id=r.recipe_id AND s.live
            AND (s.asset_id IS NULL OR s.asset_id=c.asset_id) AND (instr(lower(v.title),lower(?))
            OR instr(lower(v.source),lower(?)) OR instr(lower(json_extract(v.snapshot,'$.positive',
                '$.negative','$.trigger')),lower(?)))) OR ''' + terms[0] + ')')
        args.extend([_normalized(term), term, term, term, *values])
    for name, term in [('min_images', 'coalesce(images.n,0)>=?'), ('max_images', 'coalesce(images.n,0)<=?'),
                       ('min_uses', 'f.uses>=?')]:
        if name in rest:
            value = rest.pop(name)
            if type(value) is not int or not 0 <= value < 1 << 63:
                raise CliError('bad_param', '示例与使用次数需要非负整数。')
            clauses.append(term)
            args.append(value)
    if view == 'image':
        favorite = '''coalesce((SELECT CAST(value AS INTEGER) FROM recipe_choices WHERE kind='image'
            AND subject=i.resource_id AND target=''),i.asset_id IN (SELECT asset_id FROM recipe_stars))'''
        if 'favorite' in rest:
            clauses.append("(i.kind='image' OR i.preview_sha256 IS NOT NULL)")
    elif view == 'family':
        favorite = "EXISTS(SELECT 1 FROM recipe_choices WHERE kind='family' AND subject=f.family_id AND value='1')"
    else:
        favorite = 'f.favorite'
    for name, term in [('main', 'f.main_id=f.recipe_id'), ('candidate', 'r.recipe_id IS NOT NULL AND r.exact IS NULL'),
                       ('favorite', favorite)]:
        if name in rest:
            value = rest.pop(name)
            if type(value) is not bool:
                raise CliError('bad_param', '主画风、候选和收藏筛选需要布尔值。')
            clauses.append(f'({term})=?')
            args.append(value)
    terms, values = catalog_query._conditions(rest, 'resource', media='i')
    return ' AND '.join(clauses + terms) or '1', args + values


def _match(db, scope, view, filters, lora_index=None):
    where, args = _conditions(db, scope, view, filters, lora_index)
    _edges(db, scope)
    db.execute(f'''CREATE TEMP TABLE matches AS
        WITH images AS (SELECT recipe_id,count(DISTINCT asset_id) AS n FROM edges JOIN catalog_items USING(asset_id)
            WHERE kind='image' OR preview_sha256 IS NOT NULL GROUP BY recipe_id)
        SELECT r.recipe_id,f.family_id,CASE WHEN i.kind='image' OR i.preview_sha256 IS NOT NULL
            THEN i.resource_id END AS resource_id,i.created_at AS image_date,r.created_at AS recipe_date,e.version
        FROM members f JOIN recipe_cards r USING(recipe_id)
        LEFT JOIN edges e ON e.recipe_id=r.recipe_id
        LEFT JOIN images ON images.recipe_id=r.recipe_id
        FULL JOIN catalog_items i ON i.asset_id=e.asset_id
        LEFT JOIN catalog_items c ON c.asset_id=coalesce(e.source_id,i.asset_id)
        WHERE (r.recipe_id IS NOT NULL OR i.kind='image' OR i.preview_sha256 IS NOT NULL) AND {where}''', args)
    for field in _KEYS.values():
        db.execute(f'CREATE INDEX matched_{field} ON matches({field})')


def _image(db, scope, key):
    row = db.execute('SELECT * FROM catalog_items WHERE resource_id=?', (key,)).fetchone()
    recipes = db.execute('''SELECT m.recipe_id,m.version,r.title,m.family_id FROM matches m
        JOIN recipe_versions r USING(recipe_id,version) WHERE m.resource_id=? ORDER BY r.seq''', (key,))
    return dict(_image_ref(scope, row), favorite=_star(db, 'image', key), storage=row['storage'],
                last_status=row['last_status'], caption=row['caption'], created_at=row['created_at'],
                recipes=[dict(_ref(scope, r), title=r['title'], family_id=r['family_id']) for r in recipes])


def _recipe(db, scope, key):
    row = db.execute('''SELECT r.*,f.family_id,f.main_id,f.uses,f.last_used,f.favorite
        FROM recipe_cards r JOIN members f USING(recipe_id) WHERE recipe_id=?''', (key,)).fetchone()
    cover = db.execute('''SELECT c.*,count(*) OVER () AS n FROM catalog_items c WHERE c.resource_id IN
        (SELECT resource_id FROM matches WHERE recipe_id=?) ORDER BY c.created_at DESC,c.resource_id LIMIT 1''',
        (key,)).fetchone()
    return dict(_ref(scope, row), family_id=row['family_id'], title=row['title'], model=row['model'],
                style_words=row['style_words'], artist=row['artist'], candidate=row['exact'] is None,
                main=row['main_id'] == key, favorite=bool(row['favorite']), source_count=row['source_count'],
                image_count=cover['n'] if cover else 0, cover=_image_ref(scope, cover) if cover else None,
                thumb_url=row['thumb_url'], uses=row['uses'], last_used=row['last_used'],
                created_at=row['created_at'], lora_count=row['lora_count'])


def _family(db, scope, key):
    row = db.execute('''SELECT count(DISTINCT recipe_id),count(DISTINCT resource_id)
                        FROM matches WHERE family_id=?''', (key,)).fetchone()
    first = db.execute('''SELECT f.recipe_id,r.recipe_id AS primary_id,r.version FROM members f
        JOIN recipe_cards r ON r.recipe_id=f.main_id WHERE f.family_id=? AND f.recipe_id IN
        (SELECT recipe_id FROM matches WHERE family_id=?) ORDER BY f.recipe_id=f.main_id DESC,f.seq LIMIT 1''',
        (key, key)).fetchone()
    main = dict(scope=scope, recipe_id=first['primary_id'], version=first['version'])
    return dict(scope=scope, family_id=key, favorite=_star(db, 'family', key), recipe_count=row[0],
                image_count=row[1], main=main, recipe=_recipe(db, scope, first['recipe_id']))


_ITEM = {'image': _image, 'recipe': _recipe, 'family': _family}


def _derived_text(db, scope, snapshot):
    # 另存时来源变成 manual。按确切版本回溯仍在库中的文字登记，不能只信快照里的 source。
    seen = set()
    parent = snapshot.get('derived_from')
    while isinstance(parent, dict) and parent.get('scope') == scope:
        key, version = parent.get('recipe_id'), parent.get('version')
        if not isinstance(key, str) or not isinstance(version, str) or (key, version) in seen:
            return False
        seen.add((key, version))
        row = db.execute('''SELECT v.source,v.snapshot FROM recipe_versions v JOIN recipe_sources s
                            USING(recipe_id,version) WHERE recipe_id=? AND version=? AND live LIMIT 1''',
                         (key, version)).fetchone()
        if not row:
            return False
        source = json.loads(row['source'])
        if source.get('source') != 'text':
            return False
        if source['type'] == 'asset':
            return True
        if source['type'] != 'manual':
            return False
        parent = json.loads(row['snapshot']).get('derived_from')
    return False


def _detail(db, scope, view, key, version):
    if view == 'recipe':
        row = db.execute('SELECT * FROM recipe_versions WHERE recipe_id=? AND version=?', (key, version)).fetchone()
        if not row:
            raise CliError('not_found', '配方版本不存在。')
        current = db.execute('SELECT version FROM recipe_cards WHERE recipe_id=?', (key,)).fetchone()
        snapshot = json.loads(row['snapshot'])
        info, stack = recipe_model._profile(snapshot)
        source = dict(json.loads(row['source']), scope=scope)
        if (info.get('editable_groups') and source['type'] == 'manual' and source.get('source') == 'text'
                and _derived_text(db, scope, snapshot)):
            source['editable_groups'] = True
        item = _recipe(db, scope, key) if current else _ref(scope, row)
        versions = db.execute('''SELECT recipe_id,version,title,created_at FROM recipe_versions
                                 WHERE recipe_id=? ORDER BY seq DESC''', (key,))
        images = db.execute('''SELECT DISTINCT c.*,e.version AS linked FROM edges e JOIN catalog_items c USING(asset_id)
            WHERE e.recipe_id=? AND (c.kind='image' OR c.preview_sha256 IS NOT NULL) ORDER BY c.asset_id''', (key,))
        sources = db.execute('''SELECT v.source,v.version,v.title,s.thumb_url FROM recipe_sources s
            JOIN recipe_versions v USING(recipe_id,version) WHERE recipe_id=? AND live ORDER BY seq''', (key,))
        return dict(item, version=version, current_version=current[0] if current else None,
                    title=row['title'], snapshot=snapshot, source=source,
                    model=info['model'], artist=info['artist'], style_words=info['style_words'],
                    lora_count=sum(m['active'] is not False for m in stack), candidate=info['exact'] is None,
                    versions=[dict(_ref(scope, v), title=v['title'], created_at=v['created_at']) for v in versions],
                    images=[dict(_image_ref(scope, r), recipe_version=r['linked']) for r in images],
                    sources=[dict(json.loads(s['source']), recipe_version=s['version'], title=s['title'],
                                  scope=scope, thumb_url=s['thumb_url']) for s in sources],
                    related=_related(db, scope, key, snapshot))
    if view == 'image':
        if not db.execute('''SELECT 1 FROM catalog_items WHERE resource_id=? AND version=? AND
                (kind='image' OR preview_sha256 IS NOT NULL)''', (key, version)).fetchone():
            raise CliError('not_found', '图片版本不可用。')
        return _image(db, scope, key)
    rows = db.execute('SELECT recipe_id FROM members WHERE family_id=? ORDER BY seq', (key,)).fetchall()
    if not rows:
        raise CliError('not_found', '画风族不存在。')
    family = _family(db, scope, key)
    main = family['main']
    base = db.execute('SELECT snapshot FROM recipe_versions WHERE recipe_id=? AND version=?',
                      (main['recipe_id'], main['version'])).fetchone()
    snapshot = json.loads(base[0])
    members = []
    for row in rows:
        item = _recipe(db, scope, row[0])
        data = db.execute('SELECT snapshot FROM recipe_versions WHERE recipe_id=? AND version=?',
                          (row[0], item['version'])).fetchone()
        members.append(dict(item, **recipe_model.compare(snapshot, json.loads(data[0]))))
    return dict(family, recipes=members)


# 与 style.snapshots 同样检查内嵌路径；归档标题的脱敏占位符不能当成抽取正文。
_PRIVATE_PATH = re.compile(r"""(?i)file:/|(?<![a-z])[a-z]:[\\/]|\\\\|(?:^|[\s="'：])/(?!\s)""")


def _candidate(scope, row):
    text = (row['style_words'] or row['artist'] or row['title']).strip()
    if _PRIVATE_PATH.search(text):
        raise CliError('private_path', '画风正文含有本机路径，无法抽取。')
    return dict(recipe=_ref(scope, row), entry_id=row['recipe_id'], field='style', text=text,
                family_id=row['family_id'], favorite=bool(row['favorite']), uses=row['uses'])


# artist 在卡片索引中已转成小写，回填时只取原文。常见的画风词配方无需读取版本正文。
_DRAW_FIELDS = '''r.recipe_id,r.version,r.title,r.style_words,r.created_at,
    CASE WHEN r.style_words='' AND r.artist<>'' THEN (
        SELECT json_extract(v.snapshot,'$.artist') FROM recipe_versions v
        WHERE v.recipe_id=r.recipe_id AND v.version=r.version) END AS artist'''


def current_candidate(db, scope, key, version):
    from agentbridge import plugins

    row = db.execute(f'''WITH families AS ({_FAMILIES} WHERE c.recipe_id=?)
        SELECT {_DRAW_FIELDS},f.family_id,f.favorite,coalesce(u.uses,0) AS uses,v.snapshot
        FROM recipe_cards r JOIN families f USING(recipe_id) JOIN recipe_versions v USING(recipe_id,version)
        LEFT JOIN recipe_usage u USING(recipe_id) WHERE r.recipe_id=? AND r.version=?''', (key, key, version)).fetchone()
    if not row:
        raise CliError('asset_conflict', '配方已移除或版本已变更。')
    snapshot = json.loads(row['snapshot'])
    if plugins.safe_public(snapshot) != snapshot or _private(snapshot):
        raise CliError('private_path', '配方含有本机路径，无法完整抽取。')
    return dict(_candidate(scope, row), snapshot=snapshot)


def _private(value):
    if isinstance(value, dict):
        return any(_private(key) or _private(item) for key, item in value.items())
    if isinstance(value, list):
        return any(_private(item) for item in value)
    return isinstance(value, str) and _PRIVATE_PATH.search(value) is not None


def _draw_query(db, scope, filters, lora_index, clauses):
    # 只有正向标签条件才能从关联资源出发。仅排除标签时，无例图配方也可能命中。
    tagged = (isinstance(filters, dict) and filters.keys() <= {'tags_all', 'tags_any', 'tags_none'}
              and ('tags_all' in filters or 'tags_any' in filters))
    if tagged:
        terms, args = catalog_query._conditions(filters, 'resource')
        db.execute('CREATE TEMP TABLE tagged(asset_id INTEGER PRIMARY KEY,version TEXT,kind TEXT)')
        db.execute(f'''INSERT INTO tagged SELECT c.asset_id,c.version,c.kind FROM catalog_items c
                       WHERE {' AND '.join(terms)}''', args)
        db.execute("CREATE INDEX tagged_version ON tagged(version) WHERE kind='image'")
        _edges(db, scope, tagged=True)
        clauses.append('r.recipe_id IN (SELECT recipe_id FROM edges)')
    elif filters != {}:
        prepare(db)
        _match(db, scope, 'recipe', filters, lora_index)
        clauses.append('r.recipe_id IN (SELECT recipe_id FROM matches)')
        return f'''SELECT {_DRAW_FIELDS},f.family_id,f.favorite,f.uses
                   FROM recipe_cards r JOIN members f USING(recipe_id)'''

    # 抽取无需主配方窗口。按已有收藏反查来源，避免逐卡查全部例图；全库读按表顺序取正文。
    starred = '''c.recipe_id IN (SELECT s.recipe_id FROM recipe_stars t
        CROSS JOIN recipe_sources s ON s.asset_id=t.asset_id CROSS JOIN assets a ON a.id=t.asset_id
        WHERE s.live AND a.kind='text')'''
    families = _family_rows('c.*', starred, '' if tagged else 'NOT INDEXED')
    return f'''WITH families AS ({families})
               SELECT {_DRAW_FIELDS},r.family_id,r.favorite,coalesce(u.uses,0) AS uses
               FROM families r LEFT JOIN recipe_usage u USING(recipe_id)'''


def candidates(db, scope, revision, params, inventory):
    consume = params.get('consume')
    limit = params.get('limit', 200 if consume is not None else 40)
    if type(limit) is not int or not 1 <= limit <= 200:
        raise CliError('bad_param', '每页 1 至 200 项。')
    filters = params.get('filters', {})
    fingerprint, lora_index = inventory or (None, None)
    context = digest([scope, 'recipe.candidates', filters, fingerprint])
    clauses, args = [], []
    if 'cursor' in params:
        high, date, key = catalog_query._resume(params['cursor'], context)
        if high != revision:
            raise CliError('asset_conflict', '画风库已更新，请从第一页重新查询。')
        clauses.append('(r.created_at,r.recipe_id) < (?,?)')
        args.extend((date, key))
    query = _draw_query(db, scope, filters, lora_index, clauses)
    where = ' AND '.join(clauses) or '1'
    rows = db.execute(f'''{query} WHERE {where} ORDER BY r.created_at DESC,r.recipe_id DESC LIMIT ?''',
                      [*args, -1 if consume is not None else limit + 1])
    if consume is not None:
        while batch := rows.fetchmany(limit):
            consume([_candidate(scope, row) for row in batch])
        return {}
    page = rows.fetchall()
    token = None
    if len(page) > limit:
        last = page[limit - 1]
        token = catalog_query._cursor(context, revision, last['created_at'], last['recipe_id'])
    return dict(items=[_candidate(scope, row) for row in page[:limit]], next_cursor=token)


def read(db, scope, revision, params, inventory=None):
    view = params.get('view', 'recipe')
    if view not in _KEYS:
        raise CliError('bad_param', '请选择 image、recipe 或 family 视图。')
    field = _KEYS[view]
    prepare(db)
    if field in params:
        expected = {'scope', 'view', field}
        if view != 'family':
            expected.add('version')
        if set(params) != expected:
            raise CliError('bad_param', '详情需要明确的范围、视图、对象与对应版本。')
        _match(db, scope, view, {})
        return {'item': _detail(db, scope, view, _text(params[field]), params.get('version'))}
    if params.keys() - {'scope', 'view', 'sort', 'limit', 'filters', 'cursor'}:
        raise CliError('bad_param', '不支持的画风查询参数。')
    sort = params.get('sort', 'newest')
    limit = params.get('limit', 40)
    if sort not in ('newest', 'oldest') or type(limit) is not int or not 1 <= limit <= 200:
        raise CliError('bad_param', '排序需为 newest 或 oldest，每页 1 至 200 项。')
    filters = params.get('filters', {})
    query = [scope, view, filters, sort]
    lora_index = None
    if inventory is not None:
        fingerprint, lora_index = inventory
        query.append(fingerprint)
    context = digest(query)
    direction, op = ('DESC', '<') if sort == 'newest' else ('ASC', '>')
    having, args = '', []
    if 'cursor' in params:
        high, date, key = catalog_query._resume(params['cursor'], context)
        if high != revision:
            raise CliError('asset_conflict', '画风库已更新，请从第一页重新查询。')
        having, args = f'HAVING (stamp,{field}) {op} (?,?)', [date, key]
    _match(db, scope, view, filters, lora_index)
    counts = db.execute('''SELECT count(DISTINCT resource_id) AS image,count(DISTINCT recipe_id) AS recipe,
                           count(DISTINCT family_id) AS family FROM matches''').fetchone()
    date = 'image_date' if view == 'image' else 'recipe_date'
    rows = db.execute(f'''SELECT {field},max({date}) AS stamp FROM matches WHERE {field} IS NOT NULL
        GROUP BY {field} {having} ORDER BY stamp {direction},{field} {direction} LIMIT ?''',
        [*args, limit + 1]).fetchall()
    items = [_ITEM[view](db, scope, row[0]) for row in rows[:limit]]
    token = None
    if len(rows) > limit:
        key, stamp = rows[limit - 1]
        token = catalog_query._cursor(context, revision, stamp, key)
    return dict(items=items, counts=dict(counts), next_cursor=token)
