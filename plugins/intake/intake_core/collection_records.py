"""集合结果与冻结的数据集。只保存库内引用和确认值，关联仍由 collection_assets 控制。"""
import json
import re

from .assets import _normalized
from .contribution import _require
from .errors import CliError
from .inspect_media import _string


_SCHEMA = (
    '''CREATE TABLE IF NOT EXISTS dataset_versions (
        seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, dataset_id TEXT NOT NULL, revision INTEGER NOT NULL,
        digest TEXT NOT NULL, metadata TEXT NOT NULL, count INTEGER NOT NULL, UNIQUE(dataset_id,revision))''',
    '''CREATE TABLE IF NOT EXISTS dataset_members (
        dataset_seq INTEGER NOT NULL REFERENCES dataset_versions(seq), position INTEGER NOT NULL,
        asset_id INTEGER NOT NULL REFERENCES assets(id), resource_id TEXT NOT NULL, version TEXT NOT NULL,
        caption TEXT NOT NULL, PRIMARY KEY(dataset_seq,asset_id), UNIQUE(dataset_seq,position))''',
    '''CREATE TABLE IF NOT EXISTS collection_results (
        collection_id INTEGER PRIMARY KEY REFERENCES collections(id), operation_id TEXT NOT NULL UNIQUE,
        dataset_seq INTEGER NOT NULL REFERENCES dataset_versions(seq), name TEXT NOT NULL, version TEXT NOT NULL)''',
)


def _identifier(value):
    _require(isinstance(value, str) and re.fullmatch('[0-9a-f]{32}', value), '请提供有效的登记编号。')


def _validate(body):
    from agentbridge.services.lora import relative_lora

    fields = {'action', 'scope', 'collection', 'operation_id', 'result', 'dataset', 'items'}
    _require(body.keys() - {'instance', 'preserve_links'} == fields and type(body.get('preserve_links', False)) is bool,
             '请核对集合登记字段。')
    _identifier(body['operation_id'])
    _require(_string(body['collection'], 256), '请提供集合名称。')
    result, dataset = body['result'], body['dataset']
    _require(isinstance(result, dict) and result.keys() == {'name', 'version'}
             and re.fullmatch('[0-9a-f]{64}', _string(result['version'], 64)), '请提供完整的结果版本。')
    _require(isinstance(dataset, dict) and dataset.keys() == {'id', 'name', 'revision', 'config'}
             and _string(dataset['name'], 80) and type(dataset['revision']) is int and 0 < dataset['revision'] < 2**63,
             '请核对数据集名称和版本。')
    _identifier(dataset['id'])
    config = dataset['config']
    numbers = {'epochs', 'rank', 'resolution', 'learning_rate'}
    _require(isinstance(config, dict) and config.keys() == numbers | {'base', 'arch'}
             and re.fullmatch('[a-zA-Z0-9_-]+', _string(config['arch'], 64))
             and all(type(config[k]) in (float, int) and 0 < config[k] < 2**63 for k in numbers),
             '请核对数据集参数。')
    for name in (result['name'], config['base']):
        _require(relative_lora(name) and len(name) <= 1024, '模型名称必须是库内相对名称。')
    items = body['items']
    _require(isinstance(items, list) and 0 < len(items) <= 2000, '请提供 1 至 2000 张已确认的图片。')
    seen = set()
    for item in items:
        _require(isinstance(item, dict) and item.keys() == {'scope', 'resource_id', 'version', 'confirmed', 'caption'}
                 and item['confirmed'] is True and _string(item['caption'], 4096), '每张图片都需要已确认的标注。')
        if item['scope'] != body['scope']:
            raise CliError('not_found', '数据集包含其他索引的图片。')
        _require(_string(item['resource_id'], 128) and _string(item['version'], 128)
                 and item['resource_id'] not in seen, '图片引用不完整或重复。')
        seen.add(item['resource_id'])


def _members(index, db, body, seq, collection_id, new_version):
    for position, item in enumerate(body['items'], 1):
        key = index._resolve(db, item['resource_id'], item['version'])
        if not db.execute("SELECT 1 FROM variants WHERE asset_id=? AND role='original'", (key,)).fetchone():
            raise CliError('bad_param', '数据集需要带原件的资源。')
        if new_version:
            db.execute('INSERT INTO dataset_members VALUES(?,?,?,?,?,?)',
                       (seq, position, key, item['resource_id'], item['version'], item['caption']))
        if body.get('preserve_links'):
            if not db.execute('SELECT 1 FROM collection_assets WHERE collection_id=? AND asset_id=?',
                              (collection_id, key)).fetchone():
                continue
        else:
            index._require_live(db, key)
            db.execute('INSERT OR IGNORE INTO collection_assets VALUES(?,?)', (collection_id, key))
        index._touch(db, key)


def register(index, body):
    from agentbridge.services.storage import fingerprint

    _validate(body)
    dataset, items, result = body['dataset'], body['items'], body['result']
    collection = _normalized(body['collection'], fold=False)
    op = body['operation_id']
    digest = fingerprint([dataset, items])
    receipt = dict(scope=body['scope'], operation_id=op, collection=collection)
    with index._transaction(write=True) as db:
        for sql in _SCHEMA:
            db.execute(sql)
        previous = db.execute('''SELECT r.operation_id,c.name,d.digest,r.name,r.version FROM collection_results r
            JOIN collections c ON c.id=r.collection_id JOIN dataset_versions d ON d.seq=r.dataset_seq
            WHERE r.operation_id=? OR c.name=?''', (op, collection)).fetchone()
        if previous:
            if tuple(previous) != (op, collection, digest, result['name'], result['version']):
                raise CliError('asset_conflict', '操作编号或集合已登记其他结果。')
            # 可能只丢了提交回执。重复登记不能恢复用户后来解除的关联。
            return dict(receipt, changed=False)
        version = db.execute('SELECT seq,digest FROM dataset_versions WHERE dataset_id=? AND revision=?',
                             (dataset['id'], dataset['revision'])).fetchone()
        if version and version['digest'] != digest:
            raise CliError('asset_conflict', '同一数据集版本已有不同内容。')
        if version:
            seq = version['seq']
        else:
            seq = db.execute('''INSERT INTO dataset_versions(scope,dataset_id,revision,digest,metadata,count)
                VALUES(?,?,?,?,?,?)''', (body['scope'], dataset['id'], dataset['revision'], digest,
                                         json.dumps(dataset, ensure_ascii=False), len(items))).lastrowid
        db.execute('INSERT OR IGNORE INTO collections(name) VALUES(?)', (collection,))
        collection_id = db.execute('SELECT id FROM collections WHERE name=?', (collection,)).fetchone()[0]
        _members(index, db, body, seq, collection_id, new_version=version is None)
        db.execute('INSERT INTO collection_results VALUES(?,?,?,?,?)',
                   (collection_id, op, seq, result['name'], result['version']))
    return dict(receipt, changed=True)


def _available(db):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collection_results'").fetchone()


_SUMMARY = '''SELECT c.name AS collection,r.operation_id,r.name,r.version,d.metadata,d.count,
                     r.collection_id,r.dataset_seq,d.scope
              FROM collection_results r JOIN collections c ON c.id=r.collection_id
              JOIN dataset_versions d ON d.seq=r.dataset_seq'''


def _record(row):
    return dict(collection=row['collection'], operation_id=row['operation_id'], count=row['count'],
                result=dict(name=row['name'], version=row['version']), dataset=json.loads(row['metadata']))


def summary(index, scope, collection):
    with index._transaction() as db:
        if not _available(db):
            return None
        row = db.execute(_SUMMARY + ' WHERE c.name=? AND d.scope=?',
                         (_normalized(collection, fold=False), scope)).fetchone()
        return _record(row) if row else None


def for_asset(db, scope, item):
    if not _available(db):
        return []
    rows = db.execute('''SELECT record.*,m.position,m.caption FROM (''' + _SUMMARY + ''') record
        JOIN collection_assets a USING(collection_id)
        JOIN dataset_members m ON m.dataset_seq=record.dataset_seq AND m.asset_id=a.asset_id
        WHERE a.asset_id=? AND record.scope=? AND m.resource_id=? AND m.version=? ORDER BY record.collection_id DESC''',
        (item['id'], scope, item['resource_id'], item['version']))
    return [dict(_record(row), position=row['position'], caption=row['caption'], confirmed=True) for row in rows]
