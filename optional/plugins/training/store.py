"""Instance-local datasets and immutable training inputs. No model imports here."""
from contextlib import closing, contextmanager
import json
import os
import re
import sqlite3
import uuid

from agentbridge import config, pathsafe, plugins, sqlite_util
from agentbridge.output import CliError


DEFAULTS = dict(base='', arch='sd15', epochs=5, rank=16, learning_rate=.0001, resolution=512)
REF = ('scope', 'resource_id', 'version')


def require(ok, message='请检查输入字段。', code='bad_param'):
    if not ok:
        raise CliError(code, message)


def text(value, limit, *, empty=False):
    require(isinstance(value, str) and len(value) <= limit and (empty or value.strip())
            and not re.search(r'[\x00\ud800-\udfff]', value), f'请检查文字内容，长度上限为 {limit}。')
    return value


def identifier(value):
    require(isinstance(value, str) and re.fullmatch('[0-9a-f]{32}', value), '请检查记录编号。')
    return value


def reference(item):
    require(isinstance(item, dict))
    return {key: text(item.get(key), 128) for key in REF}


def key(item):
    return tuple(reference(item).values())


def clean_config(raw):
    require(isinstance(raw, dict) and raw.keys() <= DEFAULTS.keys())
    options = dict(DEFAULTS, **raw)
    base = text(options['base'], 512, empty=True)
    if base:
        require(base.lower().endswith('.safetensors') and not re.search(r'[\\:\x00-\x1f]', base)
                and all(part not in ('', '.', '..') for part in base.split('/')), '请从本实例选择底模。')
    require(options['arch'] in ('sd15', 'sdxl'), '请选择 SD 1.5 或 SDXL。')
    for name, low, high in [('epochs', 1, 100), ('rank', 1, 256), ('resolution', 256, 2048)]:
        require(type(options[name]) is int and low <= options[name] <= high, '训练参数超出范围。')
    rate = options['learning_rate']
    require(type(rate) in (float, int) and .000001 <= rate <= .1 and options['resolution'] % 64 == 0,
            '检查学习率和分辨率，分辨率应是 64 的倍数。')
    return options


def child(root, name):
    """Internal single components only. Never follow user-replaced links or junctions."""
    path = root / name
    require(path.parent == root and path.name == name and name not in ('.', '..'), '目录名称无效。')
    if os.path.lexists(path):
        info = path.lstat()
        require(not pathsafe.is_reparse_info(info) and (path.is_dir() or info.st_nlink == 1),
                '训练目录存在链接或文件已替换。', 'forbidden')
    return path


def local(method, path, query=None, body=None):
    # Preserve the local administrator and instance guards in the registered handlers.
    provider = path.split('/')[2]
    require(plugins.is_local_admin_context() and not plugins.browser_session_revoked(),
            '需要有效的本机管理员会话。', 'forbidden')
    if plugins.route_owner(method, path) == provider:
        for verb, url, fn in plugins.all_routes():
            if (method, path) == (verb, url):
                return plugins.call_route(fn, query or {}, body)
    raise CliError('unavailable', f'请启用 {provider} 插件后重试。')


def _schema(db):
    db.execute('''CREATE TABLE IF NOT EXISTS datasets(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL,
        count INTEGER NOT NULL, confirmed INTEGER NOT NULL, document TEXT NOT NULL)''')
    db.execute('''CREATE TABLE IF NOT EXISTS jobs(
        operation_id TEXT PRIMARY KEY, state TEXT NOT NULL, job TEXT NOT NULL, snapshot TEXT NOT NULL)''')
    db.execute('CREATE INDEX IF NOT EXISTS by_state ON jobs(state)')


def _dataset(db, dataset_id):
    row = db.execute('SELECT document FROM datasets WHERE id=?', (identifier(dataset_id),)).fetchone()
    require(row, '找不到此数据集，请核对实例。', 'not_found')
    return json.loads(row[0])


def _commit(db, dataset, revision):
    require(type(revision) is int and revision >= 0)
    dataset['revision'] = revision + 1
    items = dataset['items']
    values = (dataset['name'], dataset['revision'], len(items), sum(item['confirmed'] for item in items),
              json.dumps(dataset, ensure_ascii=False), dataset['id'])
    with sqlite_util.immediate_tx(db):
        if revision == 0:
            db.execute('INSERT INTO datasets(name,revision,count,confirmed,document,id) VALUES(?,?,?,?,?,?)', values)
        else:
            changed = db.execute('''UPDATE datasets SET name=?,revision=?,count=?,confirmed=?,document=?
                                    WHERE id=? AND revision=?''', (*values, revision))
            require(changed.rowcount, '数据集已更新，请重开后核对。', 'conflict')
    return dataset


def _summaries(db):
    return [dict(r) for r in db.execute('SELECT id,name,revision,count,confirmed FROM datasets ORDER BY rowid DESC')]


class Store:
    def __init__(self, cfg):
        self.instance = cfg['active_instance']
        self.root = child(config.state_root(cfg=cfg), 'training')
        self.path = child(self.root, 'studio.sqlite3')
        self.comfy = config.path('comfy_dir', cfg=cfg)
        self.loras = config.path('comfy_lora_dir', cfg=cfg)

    def current(self):
        cfg = config.load()
        require(cfg['active_instance'] == self.instance and config.state_root(cfg=cfg) == self.root.parent
                and config.path('comfy_dir', cfg=cfg) == self.comfy
                and config.path('comfy_lora_dir', cfg=cfg) == self.loras,
                '实例或模型目录已切换，请回原实例核对。', 'target_changed')
        child(self.root.parent, 'training')

    @contextmanager
    def db(self, *, readonly=False):
        child(self.root.parent, 'training')
        child(self.root, self.path.name)
        with closing(sqlite_util.connect(self.path, readonly=readonly)) as db:
            db.row_factory = sqlite3.Row
            if not readonly:
                sqlite_util.ensure_schema(db, self.path, 'training-v1', _schema)
            yield db

    def read(self, payload):
        with self.db() as db:
            return _dataset(db, payload.get('id'))

    def summaries(self):
        with self.db() as db:
            return _summaries(db)

    def catalog(self, payload):
        """Agent projection: one versioned item at a time, no images, file names or settings."""
        offset, limit = payload.get('offset', 0), payload.get('limit', 40)
        require(type(offset) is int and offset >= 0 and type(limit) is int and 1 <= limit <= 100)
        if not payload.get('id'):
            rows = []
            if self.path.is_file():
                with self.db(readonly=True) as db:
                    rows = _summaries(db)
            return dict(instance=self.instance, total=len(rows), items=[
                dict(id=r['id'], title=r['name'], version=r['revision'], count=r['count'])
                for r in rows[offset:offset+limit]])
        require(self.path.is_file(), '找不到此数据集，请核对实例。', 'not_found')
        with self.db(readonly=True) as db:
            dataset = _dataset(db, payload['id'])
        items = dataset['items']
        require(offset < len(items), '没有此位置的图片。', 'not_found')
        item = items[offset]
        return dict(instance=self.instance, id=dataset['id'], revision=dataset['revision'], total=len(items),
                    **reference(item), confirmed=item['confirmed'], caption=item['caption'])

    def save(self, payload):
        name = text(payload.get('name'), 80).strip()
        options = clean_config(payload.get('config', {}))
        revision = payload.get('revision')
        rows = payload.get('items')
        require(isinstance(rows, list) and len(rows) <= 2000, '每个数据集最多 2000 张。')
        if payload.get('id'):
            previous = self.read(payload)
            require(previous['revision'] == revision, '数据集已更新，请重新打开。', 'conflict')
            old = {key(row): row for row in previous['items']}
            dataset_id = previous['id']
        else:
            require(revision == 0 and payload.get('id', '') == '')
            old, dataset_id = {}, uuid.uuid4().hex
        items = {}
        for row in rows:
            identity = key(row)
            require(identity not in items, '同一版本的图片已在数据集中。')
            caption = text(row.get('caption', ''), 4096, empty=True)
            confirmed = row.get('confirmed', False)
            require(type(confirmed) is bool and (not confirmed or caption.strip()), '请填写标签再确认。')
            ref = reference(row)
            earlier = old.get(identity)
            if earlier is None:
                source = plugins.call_capability('asset.source', ref, plugin='intake')['result']
                require(key(source) == identity, '图片版本已变化。', 'asset_conflict')
                detail = local('GET', '/api/intake/assets', {k: [v] for k, v in ref.items()})
                require(detail.get('has_original'), '此资源只有预览，请选择带原图的图片。')
            items[identity] = dict(ref, caption=caption, confirmed=confirmed,
                                   suggestion=earlier['suggestion'] if earlier else '',
                                   provider=earlier['provider'] if earlier else '')
        self.current()
        with self.db() as db:
            return _commit(db, dict(id=dataset_id, name=name, config=options, items=list(items.values())), revision)

    def suggest(self, payload):
        dataset = self.read(payload)
        revision = payload.get('revision')
        require(dataset['revision'] == revision, '标注期间数据集已变化，请重新核对。', 'conflict')
        ref = key(payload.get('ref'))
        item = next((row for row in dataset['items'] if key(row) == ref), None)
        require(item, '图片或版本不属于当前数据集。', 'not_found')
        require(not item['confirmed'], '已确认的标注受保护。', 'conflict')
        item.update(suggestion=text(payload.get('suggestion'), 4096), provider=text(payload.get('provider'), 160))
        self.current()
        with self.db() as db:
            return _commit(db, dataset, revision)
