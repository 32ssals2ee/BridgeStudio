"""画风版本与来源是用户资料。卡片和栈成员可由资料重建。"""
from contextlib import contextmanager
import json

from . import catalog, recipe_archives, recipe_model, resources
from .assets import _change_rows, _normalized, _record
from .errors import CliError
from .recipe_model import digest, encode


_SCHEMA = (
    'CREATE TABLE recipe_progress (revision INTEGER NOT NULL, after_seq INTEGER NOT NULL)',
    'INSERT INTO recipe_progress VALUES(1,0)',
    '''CREATE TABLE recipe_versions (
        seq INTEGER PRIMARY KEY, recipe_id TEXT NOT NULL, version TEXT NOT NULL,
        title TEXT NOT NULL, snapshot TEXT NOT NULL, source TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(recipe_id,version))''',
    '''CREATE TABLE recipe_sources (
        origin TEXT PRIMARY KEY, recipe_id TEXT NOT NULL, version TEXT NOT NULL,
        asset_id INTEGER REFERENCES assets(id), digest TEXT, live INTEGER NOT NULL,
        favorite INTEGER NOT NULL, thumb_url TEXT NOT NULL,
        FOREIGN KEY(recipe_id,version) REFERENCES recipe_versions(recipe_id,version))''',
    'CREATE INDEX recipe_origins ON recipe_sources(recipe_id,live)',
    'CREATE INDEX recipe_asset ON recipe_sources(asset_id)',
    '''CREATE TABLE recipe_choices (
        kind TEXT NOT NULL, subject TEXT NOT NULL, target TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(kind,subject,target)) WITHOUT ROWID''',
    'CREATE TABLE recipe_undo (seq INTEGER PRIMARY KEY, edits TEXT NOT NULL)',
    'CREATE TABLE recipe_usage (recipe_id TEXT PRIMARY KEY, uses INTEGER NOT NULL, last_used TEXT NOT NULL)',
    'CREATE TABLE recipe_stars (asset_id INTEGER PRIMARY KEY REFERENCES assets(id))',
)
_INDEX = (
    '''CREATE TABLE recipe_cards (
        seq INTEGER PRIMARY KEY, recipe_id TEXT UNIQUE NOT NULL, version TEXT NOT NULL,
        exact TEXT UNIQUE, auto_family TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL,
        model TEXT NOT NULL, style_words TEXT NOT NULL, artist TEXT NOT NULL, derived_from TEXT,
        lora_count INTEGER NOT NULL, source_count INTEGER NOT NULL, pinned INTEGER NOT NULL,
        thumb_url TEXT NOT NULL, search TEXT NOT NULL)''',
    'CREATE INDEX recipe_family_v2 ON recipe_cards(auto_family,seq)',
    '''CREATE TABLE recipe_loras (
        seq INTEGER NOT NULL REFERENCES recipe_cards(seq) ON DELETE CASCADE,
        position INTEGER NOT NULL, name TEXT NOT NULL, model_weight REAL NOT NULL,
        clip_weight REAL NOT NULL, active INTEGER NOT NULL, stage TEXT NOT NULL,
        PRIMARY KEY(seq,position)) WITHOUT ROWID''',
    'CREATE INDEX recipe_member_v2 ON recipe_loras(name,active,seq)',
    '''CREATE TABLE recipe_terms (
        seq INTEGER NOT NULL REFERENCES recipe_cards(seq) ON DELETE CASCADE,
        term TEXT NOT NULL, PRIMARY KEY(seq,term)) WITHOUT ROWID''',
    'CREATE INDEX recipe_term ON recipe_terms(term,seq)',
)


def _project(db, recipe_id):
    head = db.execute('''SELECT v.* FROM recipe_sources s JOIN recipe_versions v USING(recipe_id,version)
        WHERE s.recipe_id=? AND s.live ORDER BY s.origin LIKE 'edit:%' DESC,v.seq LIMIT 1''', (recipe_id,)).fetchone()
    db.execute('DELETE FROM recipe_cards WHERE recipe_id=?', (recipe_id,))
    if not head:
        return
    count, pinned, thumb = db.execute('''SELECT count(*),max(favorite),max(thumb_url) FROM recipe_sources
                                         WHERE recipe_id=? AND live''', (recipe_id,)).fetchone()
    snapshot = json.loads(head['snapshot'])
    identity = recipe_model.analyze(snapshot)
    family = identity['family'] or digest(['single', recipe_id])
    # 旧版把显式组开关、组版本当未知字段。已有的独立版本在重建时不可强行合并。
    exact = identity['exact']
    if exact and ('switches' in identity or 'group_versions' in identity) and db.execute(
            'SELECT 1 FROM recipe_cards WHERE exact=?', (exact,)).fetchone():
        exact = None
    parent = snapshot.get('derived_from')
    parent_id = parent.get('recipe_id') if isinstance(parent, dict) else None
    members = list(catalog._members(snapshot))
    first = db.execute('SELECT seq,created_at FROM recipe_versions WHERE recipe_id=? ORDER BY seq LIMIT 1',
                       (recipe_id,)).fetchone()
    search = [identity['model'], identity['style_words'], identity['artist']]
    search.extend(name for name, *_ in members)
    db.execute('''INSERT INTO recipe_cards VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
               (first['seq'], recipe_id, head['version'], exact, family, head['title'],
                first['created_at'], identity['model'], identity['style_words'], _normalized(snapshot.get('artist')),
                parent_id if isinstance(parent_id, str) else None, sum(m[3] for m in members),
                count, pinned, thumb, _normalized('\n'.join(search))))
    db.executemany('INSERT INTO recipe_loras VALUES(?,?,?,?,?,?,?)',
                   ((first['seq'], n, *row) for n, row in enumerate(members)))
    db.executemany('INSERT INTO recipe_terms VALUES(?,?)',
                   ((first['seq'], term) for term in recipe_model._terms(identity)))


def save(db, origin, snapshot, title, source, *, recipe_id=None, asset_id=None, image_hash=None,
         favorite=False, thumb_url=''):
    """同配方可有多个来源版本。原图始终指向当时的版本，编辑只替换当前头。"""
    previous = db.execute('SELECT * FROM recipe_sources WHERE origin=?', (origin,)).fetchone()
    version = digest([snapshot, title, source])
    if (previous and previous['version'] == version and previous['live']
            and previous['favorite'] == bool(favorite) and previous['thumb_url'] == thumb_url
            and previous['digest'] == image_hash):
        return previous['recipe_id'], version
    exact = recipe_model.analyze(snapshot)['exact']
    match = db.execute('SELECT recipe_id FROM recipe_cards WHERE exact=?', (exact,)).fetchone()
    if recipe_id and match and match[0] != recipe_id:
        raise CliError('asset_conflict', '目标配方已存在，请选用已有版本。')
    if not recipe_id:
        if match:
            recipe_id = match[0]
        elif previous:
            recipe_id = previous['recipe_id']
        else:
            recipe_id = digest(['recipe', origin])
    db.execute('''INSERT INTO recipe_versions(recipe_id,version,title,snapshot,source,created_at)
                  VALUES(?,?,?,?,?,coalesce((SELECT created_at FROM assets WHERE id=?),CURRENT_TIMESTAMP))
                  ON CONFLICT(recipe_id,version) DO NOTHING''',
               (recipe_id, version, title, encode(snapshot), encode(source), asset_id))
    db.execute('''INSERT OR REPLACE INTO recipe_sources VALUES(?,?,?,?,?,1,?,?)''',
               (origin, recipe_id, version, asset_id, image_hash, bool(favorite), thumb_url))
    if previous and previous['recipe_id'] != recipe_id:
        _project(db, previous['recipe_id'])
    if match and not previous and not origin.startswith('edit:'):
        # 同配方连续导入大量例图时，已有的精确栈和主版本可以直接沿用。
        db.execute('''UPDATE recipe_cards SET source_count=source_count+1,pinned=max(pinned,?),
                      thumb_url=max(thumb_url,?) WHERE recipe_id=?''', (bool(favorite), thumb_url, recipe_id))
    else:
        _project(db, recipe_id)
    return recipe_id, version


def _asset(db, change):
    key = change['id']
    origin = 'asset:' + change['resource_id']
    if change['deleted_at'] is not None:
        row = db.execute('UPDATE recipe_sources SET live=0 WHERE origin=? RETURNING recipe_id', (origin,)).fetchone()
        if row:
            _project(db, row[0])
        return
    style = _record(db, key, 'style')
    prompt = _record(db, key, 'prompt')
    if style is None and not (prompt and (prompt.get('groups') or prompt.get('loras') or prompt.get('style_words'))):
        return
    data = {**(prompt or {}), **(style or {})}
    source = {'type': 'asset', 'resource_id': change['resource_id'], 'version': change['version'],
              'source': data.get('source', '')}
    # 例图只属于这份来源版本，不参与画风身份比较。
    image = data.get('example_image')
    if isinstance(image, dict) and image.keys() == {'scope', 'resource_id', 'version'}:
        source['image'] = data.pop('example_image')
    source.update({k: data[k] for k in ('author', 'alias', 'aliases', 'note', 'favorite') if k in data})
    title = data.get('slug') or data.get('title') or data.get('style_words') or data.get('positive') or '画风'
    save(db, origin, data, str(title)[:256], source, asset_id=key, image_hash=source.get('image', {}).get('version'),
         favorite=data.get('favorite') or data.get('pinned'))


def archives(index, state, settings):
    scope = resources.index_scope(index.database)
    return recipe_archives.collect(state, settings), recipe_archives.asset_favorites(scope)


def _archives(db, batch):
    entries, stars = batch
    for item in entries:
        save(db, 'archive:' + item['key'], item['snapshot'], item['title'], item['source'],
             image_hash=item['asset_sha256'] or None, favorite=item['favorite'], thumb_url=item['thumb_url'])
    if stars is not None:
        ids = encode(sorted(stars))
        db.execute('DELETE FROM recipe_stars WHERE asset_id NOT IN (SELECT value FROM json_each(?))', (ids,))
        db.execute('''INSERT OR IGNORE INTO recipe_stars SELECT id FROM assets
                      WHERE id IN (SELECT value FROM json_each(?))''', (ids,))


def _rebuild(db):
    for table in ('recipe_loras', 'recipe_terms', 'recipe_cards'):
        db.execute(f'DROP TABLE IF EXISTS {table}')
    for sql in _INDEX:
        db.execute(sql)
    for row in db.execute('SELECT DISTINCT recipe_id FROM recipe_sources WHERE live'):
        _project(db, row[0])


def revision(db):
    return db.execute('SELECT revision FROM recipe_progress').fetchone()[0]


def advance(db):
    return db.execute('UPDATE recipe_progress SET revision=revision+1 RETURNING revision').fetchone()[0]


def refresh(db, entries, rebuild):
    if rebuild:
        _rebuild(db)
    _archives(db, entries)


def _status(db):
    tables = db.execute("""SELECT name FROM sqlite_master WHERE name IN
                        ('recipe_progress','recipe_cards','recipe_loras','recipe_terms',
                         'recipe_member_v2','recipe_family_v2')""").fetchall()
    if not tables:
        return None, False
    return db.execute('SELECT after_seq FROM recipe_progress').fetchone()[0], len(tables) == 6


@contextmanager
def ready(index, state, settings, *, write=False):
    """冷库每批独立提交。两套投影均追上资产变更后才在同一快照内查询或编辑。"""
    while True:
        with index._transaction(write=write) as db:
            after, indexed = _status(db)
            if indexed and after == catalog._latest(db) == catalog._checkpoint(db):
                yield db
                return
        entries = archives(index, state, settings) if after is None else None
        with index._transaction(write=True) as db:
            after, indexed = _status(db)
            if after is None:
                for sql in (*_SCHEMA, *_INDEX):
                    db.execute(sql)
                _archives(db, entries)
                after = 0
            elif not indexed:
                _rebuild(db)
                advance(db)
            catalog._consume(db, 200)
            changes = list(_change_rows(db, after, 200))
            for change in changes:
                _asset(db, change)
            if changes:
                db.execute('UPDATE recipe_progress SET after_seq=?, revision=revision+1', (changes[-1]['change_seq'],))
