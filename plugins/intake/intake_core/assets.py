"""独立资源索引。调用方指定新库、对象根和已获准读取的图片，不查找旧库或配置。

原图以完整 SHA-256 标识；无原图时按审核内容和可选预览去重。不同角色可以共用同一份文件。
重复导入补全关联，不覆盖已有提示词、画风和独立预览，也不自动恢复已删除项。
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import unicodedata
from contextlib import closing, contextmanager, nullcontext
from dataclasses import dataclass
from pathlib import Path

from . import metadata
from .errors import CliError
from .lib_io import _lib_lock
from .resource_schema import install_v2

_APP_ID = int.from_bytes(b'ABAS', 'big')
_VERSION = 2
_STORAGE = "CASE WHEN d.external_path IS NULL THEN 'managed' ELSE 'external' END AS storage"
_CAPTION = """substr(coalesce(nullif(p.positive,''),nullif(s.positive,''),
    nullif(json_extract(s.extra,'$.style_words'),''),nullif(p.negative,''),
    nullif(s.negative,''),json_extract(coalesce(s.extra,p.extra),'$.groups[0].loras[0].name'),''),
    1,180) AS caption"""
_MIME = {'png': 'image/png', 'jpg': 'image/jpeg', 'webp': 'image/webp'}
_SCHEMA = (
    """CREATE TABLE assets (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'image',
        canonical_role TEXT NOT NULL DEFAULT 'original' CHECK(canonical_role='original'),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT)""",
    # 文件属性只存一次；相同的预览也能在多个资源间共享。
    """CREATE TABLE dedupe (
        sha256 TEXT PRIMARY KEY NOT NULL CHECK(length(sha256)=64),
        size INTEGER NOT NULL CHECK(size>0), storage_key TEXT NOT NULL UNIQUE,
        mime TEXT NOT NULL, width INTEGER NOT NULL CHECK(width>0),
        height INTEGER NOT NULL CHECK(height>0))""",
    """CREATE TABLE variants (
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        role TEXT NOT NULL CHECK(role IN ('original','preview','derived')),
        sha256 TEXT NOT NULL REFERENCES dedupe(sha256),
        PRIMARY KEY(asset_id,role,sha256))""",
    "CREATE UNIQUE INDEX one_role ON variants(asset_id,role) WHERE role!='derived'",
    "CREATE UNIQUE INDEX one_original ON variants(sha256) WHERE role='original'",
    'CREATE INDEX by_digest ON variants(sha256)',
    'CREATE TABLE collections (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)',
    """CREATE TABLE collection_assets (
        collection_id INTEGER NOT NULL REFERENCES collections(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id), PRIMARY KEY(collection_id,asset_id))""",
    'CREATE INDEX by_asset ON collection_assets(asset_id)',
    'CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)',
    """CREATE TABLE asset_tags (
        asset_id INTEGER NOT NULL REFERENCES assets(id), tag_id INTEGER NOT NULL REFERENCES tags(id),
        PRIMARY KEY(asset_id,tag_id))""",
    'CREATE INDEX by_tag ON asset_tags(tag_id)',
    """CREATE TABLE prompts (
        asset_id INTEGER PRIMARY KEY REFERENCES assets(id), positive TEXT NOT NULL,
        negative TEXT NOT NULL, extra TEXT NOT NULL)""",
    """CREATE TABLE styles (
        asset_id INTEGER PRIMARY KEY REFERENCES assets(id), slug TEXT NOT NULL, model TEXT NOT NULL,
        positive TEXT NOT NULL, negative TEXT NOT NULL, extra TEXT NOT NULL)""",
    """CREATE TABLE node_deliveries (
        id INTEGER PRIMARY KEY, asset_id INTEGER NOT NULL REFERENCES assets(id),
        target TEXT NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(asset_id,target,request_id))""",
)


def _normalized(value, *, fold=True):
    name = unicodedata.normalize('NFC', value.strip()) if isinstance(value, str) else ''
    return name.casefold() if fold else name


def _names(values, *, tags=False):
    if isinstance(values, (str, bytes)):
        raise CliError('bad_param', '集合和标签需要名称列表。')
    for value in values:
        name = _normalized(value, fold=tags)
        if not name:
            raise CliError('bad_param', '名称不能为空。')
        yield name


def _fields(data, keys):
    if not isinstance(data, dict):
        raise CliError('bad_param', '提示词和画风必须是对象。')
    extra = data.copy()
    fields = [extra.pop(key, '') for key in keys]
    if not all(isinstance(v, str) for v in fields):
        raise CliError('bad_param', '提示词、画风名和模型名必须是文本。')
    return (*fields, json.dumps(extra, ensure_ascii=False, allow_nan=False))


@dataclass(frozen=True)
class _Object:
    source: Path | bytes
    sha256: str
    size: int
    ext: str
    width: int
    height: int

    @property
    def key(self):
        return f'{self.sha256[:2]}/{self.sha256}.{self.ext}'


def _stage(source: Path | bytes, temp: Path | None) -> _Object:
    """散列、头尾和尺寸均取自同一次读取。不可变字节在确认需要发布时才落盘。"""
    digest = hashlib.sha256()
    if isinstance(source, bytes):
        temp = None
    if temp is not None:
        temp.parent.mkdir(exist_ok=True)
    stream = io.BytesIO(source) if isinstance(source, bytes) else Path(source).open('rb')
    header = end = b''
    with stream as src, (temp.open('xb') if temp else nullcontext()) as dst:
        size = 0
        for block in iter(lambda: src.read(1 << 20), b''):
            if not header:
                header = block
            end = (end + block[-12:])[-12:]
            digest.update(block)
            size += len(block)
            if dst:
                dst.write(block)
        if dst:
            dst.flush()
            os.fsync(dst.fileno())
    ext = metadata.sniff_ext(header)
    width, height = metadata._image_size(header)
    complete = ((ext == 'png' and end == b'\0\0\0\0IEND\xaeB`\x82') or
                (ext == 'jpg' and end.endswith(b'\xff\xd9')) or
                (ext == 'webp' and int.from_bytes(header[4:8], 'little') + 8 == size))
    if not complete or not width or not height:
        raise CliError('invalid_image', '图片格式、尺寸或文件结尾无效。')
    return _Object(temp or source, digest.hexdigest(), size, ext, width, height)


def _verify(path: Path, size: int, sha256: str):
    digest = hashlib.sha256()
    if path.is_file() and path.stat().st_size == size:
        with path.open('rb') as src:
            for block in iter(lambda: src.read(1 << 20), b''):
                digest.update(block)
        if digest.hexdigest() == sha256:
            return
    raise CliError('asset_conflict', '已存在的对象与完整文件散列不符。')


def _describe(item, original, preview):
    # 旧表的 CHECK 只允许 original。读模型以实际变体为准，不改旧表和历史记录。
    item['has_original'] = original is not None
    item['preview_ready'] = preview is not None and preview != original
    item['canonical_role'] = 'original' if original else ('preview' if preview else None)
    return item


def _change_rows(db, after, limit):
    """共用变更流，允许同库消费者在同一事务中读取快照和推进游标。"""
    return db.execute(f'''SELECT a.id,a.resource_id,a.version,{_STORAGE},a.change_seq,
        a.last_status,a.deleted_at FROM assets a LEFT JOIN dedupe d ON d.sha256=a.version
        WHERE change_seq>? ORDER BY change_seq LIMIT ?''', (after, limit))


def _record(db, asset_id, role):
    row = db.execute(f'SELECT * FROM {role}s WHERE asset_id=?', (asset_id,)).fetchone()
    if not row:
        return None
    fields = dict(row)
    del fields['asset_id']
    return {**json.loads(fields.pop('extra')), **fields}


def _object_root(directory: Path) -> Path:
    path = Path(directory).resolve()
    # 分片目录、摘要及扩展名最多再占 73 个 UTF-16 单元。
    if (os.name == 'nt' and re.fullmatch(r'[A-Za-z]:', path.drive)
            and len(str(path).encode('utf-16-le', 'surrogatepass')) // 2 + 73 >= 260):
        return Path('\\\\?\\' + str(path))
    return path


class AssetIndex:
    """每次操作独立连接；同一索引的并发导入由 SQLite 写事务串行提交。"""

    def __init__(self, database: Path, object_root: Path, *, preview_root=None, external_roots=None):
        if not str(database or '').strip() or not str(object_root or '').strip():
            raise CliError('bad_param', '必须指定索引和对象根。')
        self.database = Path(database).resolve()
        self.root = _object_root(object_root)
        self.preview_root = _object_root(preview_root) if preview_root else self.root
        self.external_roots = external_roots
        self.database.parent.mkdir(parents=True, exist_ok=True)
        with self._transaction() as db:
            app = db.execute('PRAGMA application_id').fetchone()[0]
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if (app, version) != (_APP_ID, _VERSION):
                # 仅初始化/迁移需要写锁。获得锁后再确认是否已由另一进程升级。
                db.rollback()
                db.execute('BEGIN IMMEDIATE')
                app = db.execute('PRAGMA application_id').fetchone()[0]
                version = db.execute('PRAGMA user_version').fetchone()[0]
            if not app and not version and not db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
                for sql in _SCHEMA:
                    db.execute(sql)
                db.execute(f'PRAGMA application_id={_APP_ID}')
                install_v2(db)
            elif (app, version) == (_APP_ID, 1):
                install_v2(db, self.database)
            elif (app, version) != (_APP_ID, _VERSION):
                raise CliError('wrong_index', '不是受支持的资源索引，未执行迁移。')
            self.root.mkdir(parents=True, exist_ok=True)
            self.preview_root.mkdir(parents=True, exist_ok=True)

    @contextmanager
    def _transaction(self, *, write=False, created=None):
        with closing(sqlite3.connect(self.database, timeout=15, isolation_level=None)) as db:
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
            try:
                yield db
                db.commit()
            except BaseException as error:
                # 仅在仍持有写锁时撤销本轮发布。若 SQLite 已自动回滚，保留可复用对象，
                # 避免误删其他导入刚复用的文件；暂存目录由外层上下文负责清理。
                if db.in_transaction:
                    try:
                        for path in created or ():
                            path.unlink(missing_ok=True)
                    except OSError as cleanup:
                        raise error from cleanup
                    finally:
                        db.rollback()
                raise

    def object_path(self, key):
        base = self.preview_root if key.startswith('preview:') else self.root
        key = key.removeprefix('preview:')
        if not re.fullmatch(r'[a-f0-9]{2}/[a-f0-9]{64}\.(png|webp|jpg)', key):
            raise CliError('asset_conflict', '存储键无效。')
        path = base / key
        if path.resolve() != path:
            raise CliError('asset_conflict', '对象路径不能经过链接。')
        return path

    def _external_path(self, path, root):
        path, root = Path(path), Path(root)
        if (not root.is_absolute() or not path.is_relative_to(root)
                or (self.external_roots is not None and root not in self.external_roots())
                or path.resolve() != path):
            raise CliError('path_denied', '外部文件位置未获当前实例授权。')
        return path

    @contextmanager
    def _staging(self):
        # 同一索引的文件发布串行，散列与跨卷复制均在 SQLite 写事务外。
        # 暂存名按索引隔离；崩溃后下一次写入可安全清理，不碰其他库或外部原图。
        token = hashlib.sha256(os.fsencode(os.path.normcase(self.database))).hexdigest()[:24]
        folders = {root: root / ('.import-' + token) for root in (self.root, self.preview_root)}

        def clean():
            for folder in folders.values():
                if not folder.exists():
                    continue
                if folder.resolve() != folder:
                    raise CliError('asset_conflict', '暂存目录不能经过链接。')
                for file in folder.iterdir():
                    if re.fullmatch(r'original|preview|[0-9]+|[0-9a-f]{64}', file.name):
                        file.unlink()
                folder.rmdir()

        with _lib_lock(self.database):
            clean()
            try:
                yield folders
            except BaseException as error:
                try:
                    clean()
                except (OSError, CliError) as cleanup:
                    raise error from cleanup
                raise
            else:
                clean()

    def _prepare(self, obj, folders, *, preview=False, external_root=None):
        with self._transaction() as db:
            row = db.execute('SELECT * FROM dedupe WHERE sha256=?', (obj.sha256,)).fetchone()
        key = 'preview:' + obj.key if preview and self.preview_root != self.root else obj.key
        if row:
            key = row['storage_key']
            if row['size'] != obj.size or key.removeprefix('preview:') != obj.key:
                raise CliError('asset_conflict', '对象大小或存储键与索引不符。')
        staged = None
        if external_root is None:
            dest = self.object_path(key)
            if dest.exists():
                _verify(dest, obj.size, obj.sha256)
            else:
                dest.parent.mkdir(exist_ok=True)
                folder = folders[dest.parent.parent]
                folder.mkdir(exist_ok=True)
                if isinstance(obj.source, bytes):
                    staged = folder / obj.sha256
                    with staged.open('xb') as out:
                        out.write(obj.source)
                        out.flush()
                        os.fsync(out.fileno())
                elif obj.source.parent == folder:
                    staged = obj.source
                else:
                    staged = folder / obj.sha256
                    shutil.copyfile(obj.source, staged)
                    _verify(staged, obj.size, obj.sha256)
        return obj, key, row, staged, external_root

    def _publish(self, db, prepared, created):
        obj, key, row, staged, external_root = prepared
        if staged:
            # 原子发布。若上次进程中断留下同名对象，_prepare 已校验并复用。
            dest = self.object_path(key)
            try:
                if os.name == 'nt':
                    os.rename(staged, dest)
                else:
                    os.link(staged, dest)
            except FileExistsError:
                raise CliError('asset_conflict', '对象在发布期间发生变化，请重试。') from None
            if not row or row['external_path']:
                created.append(dest)
        if not row:
            location = (str(obj.source), str(external_root)) if external_root else (None, None)
            db.execute('''INSERT INTO dedupe(sha256,size,storage_key,mime,width,height,external_path,external_root)
                          VALUES(?,?,?,?,?,?,?,?)''',
                       (obj.sha256, obj.size, key, _MIME[obj.ext], obj.width, obj.height, *location))
        elif external_root is None and row['external_path']:
            db.execute('UPDATE dedupe SET external_path=NULL,external_root=NULL WHERE sha256=?', (obj.sha256,))
            # 同一摘要也可能作为其他资源的独立预览或派生图进入托管。
            owner = db.execute("SELECT asset_id FROM variants WHERE sha256=? AND role='original'",
                               (obj.sha256,)).fetchone()
            if owner:
                self._touch(db, owner[0], 'available')

    @staticmethod
    def _touch(db, asset_id, status=None):
        # 每个资源只保留最后一个位置，消费者按游标重读最新状态（含回收站）。
        db.execute('''UPDATE assets SET change_seq=(SELECT coalesce(max(change_seq),0)+1 FROM assets),
                      last_status=coalesce(?,last_status) WHERE id=?''', (status, asset_id))

    @staticmethod
    def _identity(db, asset_id):
        return dict(db.execute(f'''SELECT a.id,a.resource_id,a.version,{_STORAGE} FROM assets a
            LEFT JOIN dedupe d ON d.sha256=a.version WHERE a.id=?''', (asset_id,)).fetchone())

    @staticmethod
    def _require_live(db, asset_id):
        if not db.execute('SELECT 1 FROM assets WHERE id=? AND deleted_at IS NULL', (asset_id,)).fetchone():
            raise CliError('not_found', '资源不存在或已移入回收站。')

    def _require_example(self, db, image):
        if not isinstance(image, dict):
            raise CliError('bad_param', '请提供例图引用。')
        key = self._resolve(db, image.get('resource_id'), image.get('version'))
        self._require_live(db, key)
        if not db.execute("SELECT 1 FROM variants WHERE asset_id=? AND role IN ('original','preview')",
                          (key,)).fetchone():
            raise CliError('not_found', '该资源没有图片。')

    def import_text(self, *, prompt=None, style=None, preview: bytes | None = None,
                    collections=(), tags=()) -> dict:
        """无原图的审核结果。集合、标签不参与身份，相同提交可增补关联。"""
        if prompt is None and style is None:
            raise CliError('bad_param', '请选择提示词或画风。')
        if preview is not None and not isinstance(preview, bytes):
            raise CliError('invalid_image', '预览必须是已检查的图片字节。')
        with (self._staging() if preview is not None else nullcontext()) as folders:
            thumb = _stage(preview, folders[self.preview_root] / 'preview') if folders else None
            if thumb and (thumb.ext != 'webp' or max(thumb.width, thumb.height) > 160):
                raise CliError('invalid_image', '仅支持最长边 160px 的 WebP 预览。')
            publication = self._prepare(thumb, folders, preview=True) if thumb else None
            identity = json.dumps([prompt, style, thumb.sha256 if thumb else None],
                                  sort_keys=True, ensure_ascii=False, allow_nan=False)
            digest = hashlib.sha256(identity.encode('utf-8')).hexdigest()
            created = []
            with self._transaction(write=True, created=created) as db:
                # 在同一写事务内复核所选例图，重试也不能绑定已回收或换版的资源。
                record = style if style is not None else prompt
                if isinstance(record, dict) and 'example_image' in record:
                    self._require_example(db, record['example_image'])
                db.execute("""CREATE TABLE IF NOT EXISTS text_dedupe (
                    sha256 TEXT PRIMARY KEY NOT NULL, asset_id INTEGER NOT NULL UNIQUE REFERENCES assets(id))""")
                row = db.execute('SELECT a.id,a.deleted_at FROM text_dedupe t JOIN assets a ON a.id=t.asset_id '
                                 'WHERE t.sha256=?', (digest,)).fetchone()
                if row and row['deleted_at'] is not None:
                    raise CliError('asset_deleted', '该资源已在回收站，请先恢复。', data={'id': row['id']})
                if row:
                    asset_id = row['id']
                else:
                    asset_id = db.execute("""INSERT INTO assets(kind,resource_id,version)
                                           VALUES('text',lower(hex(randomblob(16))),?)""", (digest,)).lastrowid
                    db.execute('INSERT INTO text_dedupe VALUES(?,?)', (digest, asset_id))
                self._attach(db, asset_id, collections, tags, prompt, style)
                if thumb:
                    self._publish(db, publication, created)
                    if not row:
                        db.execute("INSERT INTO variants VALUES(?,'preview',?)", (asset_id, thumb.sha256))
                if db.total_changes:
                    self._touch(db, asset_id)
                return dict(self._identity(db, asset_id), duplicate=row is not None)

    def import_image(self, original: Path | bytes, *, preview: Path | bytes | None = None, derived=(),
                     collections=(), tags=(), prompt=None, style=None, check_edit=None,
                     external_root=None, expected_version=None) -> dict:
        """可传已生成的预览；缺省共用原图，之后首次提供独立预览时升级。"""
        with self._staging() as folders:
            folder = folders[self.root]
            if external_root is None:
                source = _stage(original, folder / 'original')
            else:
                try:
                    source = _stage(self._external_path(original, external_root), None)
                except OSError:
                    raise CliError('not_found', '登记时外部原图不可用。') from None
            if expected_version is not None and expected_version != source.sha256:
                raise CliError('asset_conflict', '原图已变化，请重新检查。')
            thumb = source if preview is None else _stage(preview, folders[self.preview_root] / 'preview')
            extras = [_stage(path, folder / str(n)) for n, path in enumerate(derived)]
            objects = {obj.sha256: obj for obj in extras}
            if thumb.sha256 != source.sha256:
                objects[thumb.sha256] = thumb
            objects[source.sha256] = source
            publications = {sha: self._prepare(obj, folders, preview=obj is thumb and obj is not source,
                                                external_root=external_root if obj is source else None)
                            for sha, obj in objects.items()}
            created = []
            with self._transaction(write=True, created=created) as db:
                row = db.execute("""SELECT a.id,a.deleted_at,a.last_status,p.sha256 FROM assets a
                    JOIN variants v ON v.asset_id=a.id AND v.role='original'
                    JOIN variants p ON p.asset_id=a.id AND p.role='preview' WHERE v.sha256=?""",
                                 (source.sha256,)).fetchone()
                if row and row['deleted_at'] is not None:
                    raise CliError('asset_deleted', '该资源已在回收站，请先恢复。', data={'id': row['id']})
                asset_id = row['id'] if row else db.execute('''INSERT INTO assets(resource_id,version)
                    VALUES(lower(hex(randomblob(16))),?)''', (source.sha256,)).lastrowid
                # 复核与关联必须同持写锁；旧图片导入不传检查器，仍只补缺。
                if row and check_edit:
                    for role, incoming in (('prompt', prompt), ('style', style)):
                        if incoming is not None:
                            current = _record(db, asset_id, role)
                            if current is not None:
                                check_edit(current, incoming)
                self._attach(db, asset_id, collections, tags, prompt, style)
                needed = {source.sha256, *(obj.sha256 for obj in extras)}
                if not row or row['sha256'] == source.sha256:
                    needed.add(thumb.sha256)
                for sha in needed:
                    self._publish(db, publications[sha], created)
                if not row:
                    db.executemany('INSERT INTO variants VALUES(?,?,?)',
                                   [(asset_id, 'original', source.sha256), (asset_id, 'preview', thumb.sha256)])
                elif row['sha256'] == source.sha256 and thumb.sha256 != source.sha256:
                    db.execute("UPDATE variants SET sha256=? WHERE asset_id=? AND role='preview'",
                               (thumb.sha256, asset_id))
                db.executemany("INSERT INTO variants VALUES(?,'derived',?) ON CONFLICT DO NOTHING",
                               [(asset_id, obj.sha256) for obj in extras])
                if row and row['last_status'] != 'available' and external_root is None:
                    self._touch(db, asset_id, 'available')
                elif db.total_changes:
                    self._touch(db, asset_id)
                return dict(self._identity(db, asset_id), sha256=source.sha256, duplicate=row is not None)

    @staticmethod
    def _attach(db, asset_id, collections, tags, prompt, style):
        for name in _names(collections):
            db.execute('INSERT INTO collections(name) VALUES(?) ON CONFLICT DO NOTHING', (name,))
            db.execute('INSERT OR IGNORE INTO collection_assets SELECT id,? FROM collections WHERE name=?',
                       (asset_id, name))
        for name in _names(tags, tags=True):
            db.execute('INSERT INTO tags(name) VALUES(?) ON CONFLICT DO NOTHING', (name,))
            db.execute('INSERT OR IGNORE INTO asset_tags SELECT ?,id FROM tags WHERE name=?', (asset_id, name))
        if prompt is not None:
            db.execute('INSERT INTO prompts VALUES(?,?,?,?) ON CONFLICT(asset_id) DO NOTHING',
                       (asset_id, *_fields(prompt, ('positive', 'negative'))))
        if style is not None:
            db.execute('INSERT INTO styles VALUES(?,?,?,?,?,?) ON CONFLICT(asset_id) DO NOTHING',
                       (asset_id, *_fields(style, ('slug', 'model', 'positive', 'negative'))))

    def get(self, asset_id: int, *, include_deleted=False, record_scope=None) -> dict | None:
        with self._transaction() as db:
            row = db.execute(f'''SELECT a.*,{_STORAGE} FROM assets a LEFT JOIN dedupe d ON d.sha256=a.version
                                WHERE a.id=?''', (asset_id,)).fetchone()
            if not row or (row['deleted_at'] and not include_deleted):
                return None
            item = dict(row)
            item['variants'] = [dict(r) for r in db.execute('''SELECT v.role,d.sha256,d.size,d.storage_key,
                d.mime,d.width,d.height FROM variants v
                JOIN dedupe d USING(sha256) WHERE v.asset_id=? ORDER BY v.role,d.sha256''', (asset_id,))]
            item['collections'] = [r[0] for r in db.execute('''SELECT c.name FROM collections c
                JOIN collection_assets m ON m.collection_id=c.id WHERE m.asset_id=? ORDER BY c.name''', (asset_id,))]
            item['tags'] = [r[0] for r in db.execute('''SELECT t.name FROM tags t
                JOIN asset_tags m ON m.tag_id=t.id WHERE m.asset_id=? ORDER BY t.name''', (asset_id,))]
            for key in ('prompt', 'style'):
                item[key] = _record(db, asset_id, key)
            if record_scope and item['collections']:
                from . import collection_records
                records = collection_records.for_asset(db, record_scope, item)
                if records:
                    item['registrations'] = records
            roles = {v['role']: v['sha256'] for v in item['variants']}
            return _describe(item, roles.get('original'), roles.get('preview'))

    def prompt_page(self, query, collection, ids, offset, limit):
        clauses = ["a.deleted_at IS NULL", "trim(p.positive) <> ''"]
        values = []
        if query:
            clauses.append('''(instr(lower(p.positive), lower(?)) OR instr(lower(p.negative), lower(?))
                OR EXISTS (SELECT 1 FROM asset_tags m JOIN tags t ON t.id=m.tag_id
                           WHERE m.asset_id=a.id AND instr(lower(t.name), lower(?))))''')
            values.extend([query] * 3)
        if collection:
            clauses.append('''a.id IN (SELECT m.asset_id FROM collection_assets m
                            JOIN collections c ON c.id=m.collection_id WHERE c.name=?)''')
            values.append(collection)
        if ids is not None:
            clauses.append('a.id IN (SELECT value FROM json_each(?))')
            values.append(json.dumps(ids))
        source = ' FROM assets a JOIN prompts p ON a.id=p.asset_id WHERE ' + ' AND '.join(clauses)
        with self._transaction() as db:
            total = db.execute('SELECT count(*)' + source, values).fetchone()[0]
            columns = '''SELECT a.id, p.positive AS p, p.negative AS n,
                (SELECT json_object('scope',json_extract(p.extra,'$.example_image.scope'),
                                    'resource_id',i.resource_id,'version',i.version) FROM assets i
                 WHERE i.resource_id=json_extract(p.extra,'$.example_image.resource_id')
                 AND i.version=json_extract(p.extra,'$.example_image.version') AND i.deleted_at IS NULL) AS example_image,
                EXISTS(SELECT 1 FROM variants v WHERE v.asset_id=a.id AND v.role='preview') AS preview'''
            rows = db.execute(columns + source + ' ORDER BY a.id DESC LIMIT ? OFFSET ?', [*values, limit, offset])
            return [dict(row) for row in rows], total

    def archived_prompt_keys(self, collection):
        # Compatibility JSON exports contain only a display name and normalized positive text.
        from .lib_dedupe import _prompt_key
        with self._transaction() as db:
            rows = db.execute("""SELECT p.positive FROM prompts p
                        JOIN collection_assets m ON m.asset_id=p.asset_id
                        JOIN collections c ON c.id=m.collection_id WHERE c.name=?""", (collection,))
            return {_prompt_key(row[0]) for row in rows}

    def prompt_examples(self, keys):
        if not keys:
            return {}
        with self._transaction() as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='prompt_examples'").fetchone():
                return {}
            return dict(db.execute('SELECT ref, webp FROM prompt_examples WHERE ref IN (SELECT value FROM json_each(?))',
                                   (json.dumps(keys),)))

    def set_prompt_example(self, ref, webp):
        # Independent of the original and its generated thumbnail, including for legacy text-only cards.
        with self._transaction(write=True) as db:
            db.execute('CREATE TABLE IF NOT EXISTS prompt_examples(ref TEXT PRIMARY KEY, webp BLOB NOT NULL)')
            db.execute('INSERT INTO prompt_examples VALUES(?,?) ON CONFLICT(ref) DO UPDATE SET webp=excluded.webp',
                       (ref, webp))

    def search(self, q='', *, collection=None, tag=None, include_deleted=False, deleted_only=False,
               styles_only=False, limit=50, offset=0) -> list[dict]:
        """返回摘要，检索文本按字面匹配，不将 % 和 _ 解释为通配符。"""
        clauses = ['a.deleted_at IS NOT NULL' if deleted_only else ('1' if include_deleted else 'a.deleted_at IS NULL')]
        args = []
        if styles_only:
            clauses.append('s.asset_id IS NOT NULL')
        if collection is not None:
            clauses.append('''a.id IN (SELECT m.asset_id FROM collection_assets m
                           JOIN collections c ON c.id=m.collection_id WHERE c.name=?)''')
            args.extend(_names([collection]))
        if tag is not None:
            clauses.append('''a.id IN (SELECT m.asset_id FROM asset_tags m
                           JOIN tags t ON t.id=m.tag_id WHERE t.name=?)''')
            args.extend(_names([tag], tags=True))
        if q:
            fields = ('p.positive', 'p.negative', 's.slug', 's.model', 's.positive', 's.negative')
            matches = [f'instr(lower({f}),lower(?))>0' for f in fields]
            # 提示词的底模及纯 LoRA 画风都在 extra 中，只搜值，不匹配 JSON 键名。
            for role in ('p', 's'):
                matches.append(f"""EXISTS (SELECT 1 FROM json_tree({role}.extra)
                    WHERE key IN ('model','name','unet','style_words') AND instr(lower(atom),lower(?))>0)""")
            clauses.append('(' + ' OR '.join(matches) + ')')
            args.extend([q] * len(matches))
        args.extend((max(1, min(int(limit), 200)), max(0, int(offset))))
        with self._transaction() as db:
            rows = db.execute(f'''SELECT a.*,{_STORAGE},o.sha256,v.sha256 AS preview_sha256,
                {_CAPTION},s.slug,
                p.asset_id IS NOT NULL AS has_prompt,s.asset_id IS NOT NULL AS has_style
                FROM assets a LEFT JOIN variants o ON o.asset_id=a.id AND o.role='original'
                LEFT JOIN dedupe d ON d.sha256=o.sha256
                LEFT JOIN variants v ON v.asset_id=a.id AND v.role='preview'
                LEFT JOIN prompts p ON p.asset_id=a.id LEFT JOIN styles s ON s.asset_id=a.id
                WHERE {' AND '.join(clauses)} ORDER BY a.id DESC LIMIT ? OFFSET ?''', args)
            return [_describe(dict(r), r['sha256'], r['preview_sha256']) for r in rows]

    def lookup(self, sha256: str, *, include_deleted=False) -> list[dict]:
        if not re.fullmatch('[a-fA-F0-9]{64}', sha256):
            raise CliError('bad_param', '去重查询需要完整 SHA-256。')
        with self._transaction() as db:
            return [dict(r) for r in db.execute(f'''SELECT v.asset_id,v.role,a.deleted_at,
                a.resource_id,a.version,{_STORAGE}
                FROM variants v JOIN assets a ON a.id=v.asset_id
                LEFT JOIN dedupe d ON d.sha256=a.version
                WHERE v.sha256=? AND (? OR a.deleted_at IS NULL) ORDER BY v.asset_id,v.role''',
                                               (sha256.lower(), bool(include_deleted)))]

    def candidates(self, kind, collection=None, tag=None):
        table = {'prompt': 'prompts', 'style': 'styles'}[kind]
        sql = f'SELECT a.id FROM assets a JOIN {table} d ON d.asset_id=a.id WHERE a.deleted_at IS NULL'
        args = []
        if collection:
            sql += ' AND a.id IN (SELECT asset_id FROM collection_assets m JOIN collections c ON c.id=m.collection_id WHERE c.name=?)'
            args.extend(_names([collection]))
        if tag:
            sql += ' AND a.id IN (SELECT asset_id FROM asset_tags m JOIN tags t ON t.id=m.tag_id WHERE t.name=?)'
            args.extend(_names([tag], tags=True))
        with self._transaction() as db:
            return [r[0] for r in db.execute(sql + ' ORDER BY a.id', args)]

    def image_variant(self, asset_id, role):
        """只读需要的对象，不为每张缩略图反序列化两份元数据。"""
        with self._transaction() as db:
            row = db.execute("""SELECT d.*, o.sha256 AS original_sha256,a.version,a.change_seq,a.last_status FROM assets a
                LEFT JOIN variants o ON o.asset_id=a.id AND o.role='original'
                JOIN variants v ON v.asset_id=a.id AND v.role=?
                JOIN dedupe d ON d.sha256=v.sha256
                WHERE a.id=? AND a.deleted_at IS NULL""", (role, asset_id)).fetchone()
            if row and row['original_sha256'] and row['version'] != row['original_sha256']:
                raise CliError('asset_conflict', '原图版本与索引不符。')
            return dict(row) if row else None

    def read_image(self, obj):
        sha = obj['sha256']
        ext = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}.get(obj['mime'])
        if not ext or obj['storage_key'].removeprefix('preview:') != f'{sha[:2]}/{sha}.{ext}':
            raise CliError('asset_conflict', '对象格式或存储键与索引不符。')
        try:
            path = (self._external_path(obj['external_path'], obj['external_root']) if obj['external_path']
                    else self.object_path(obj['storage_key']))
            with path.open('rb') as source:
                data = source.read(obj['size'] + 1)
        except OSError:
            raise CliError('not_found', '资源文件不可用，请检查当前位置。') from None
        if len(data) != obj['size'] or hashlib.sha256(data).hexdigest() != sha:
            raise CliError('asset_conflict', '对象内容与索引不符。')
        return data

    def resolve(self, resource_id, version):
        with self._transaction() as db:
            return self._resolve(db, resource_id, version)

    @staticmethod
    def _resolve(db, resource_id, version):
        if not isinstance(resource_id, str) or not resource_id or not isinstance(version, str) or not version:
            raise CliError('bad_param', '请提供资源 ID 和内容版本。')
        row = db.execute('SELECT id,version FROM assets WHERE resource_id=?', (resource_id,)).fetchone()
        if not row:
            raise CliError('not_found', '当前索引中没有此资源。')
        if version != row['version']:
            raise CliError('asset_conflict', '资源内容版本不匹配。')
        return row['id']

    def changes(self, after=0, limit=100):
        if after < 0 or not 1 <= limit <= 200:
            raise CliError('bad_param', '变更游标或分页大小无效。')
        with self._transaction() as db:
            items = [dict(row) for row in _change_rows(db, after, limit)]
        return {'items': items, 'next_cursor': items[-1]['change_seq'] if items else after}

    def collection(self, asset_id, name, *, attach):
        name, = _names([name])
        if len(name) > 256:
            raise CliError('bad_param', '集合名称过长。')
        with self._transaction(write=True) as db:
            self._require_live(db, asset_id)
            if attach:
                self._attach(db, asset_id, [name], (), None, None)
            else:
                db.execute('''DELETE FROM collection_assets WHERE asset_id=?
                           AND collection_id=(SELECT id FROM collections WHERE name=?)''', (asset_id, name))
            changed = bool(db.total_changes)
            if changed:
                self._touch(db, asset_id)
            return dict(self._identity(db, asset_id), changed=changed)

    def _original(self, asset_id):
        obj = self.image_variant(asset_id, 'original')
        if not obj:
            raise CliError('not_found', '无可用的原图记录。')
        return obj

    def check(self, asset_id, *, candidate=None):
        obj = self._original(asset_id)
        try:
            self.read_image(obj)
            status = 'available'
        except CliError as error:
            if error.code == 'asset_conflict':
                status = 'modified'
            elif error.code == 'path_denied':
                status = 'denied'
            elif error.code == 'not_found':
                status = 'offline' if obj['external_root'] and not Path(obj['external_root']).is_dir() else 'missing'
            else:
                raise
        if candidate and obj['external_path'] and status in ('missing', 'offline', 'modified'):
            self._verify_location(obj, *candidate)
            status = 'moved'
        with self._transaction(write=True) as db:
            # 文件 I/O 期间可能已重新定位或转托管，旧检测结果不得覆盖新位置。
            current = db.execute('SELECT change_seq FROM assets WHERE id=?', (asset_id,)).fetchone()
            if current[0] != obj['change_seq']:
                raise CliError('asset_conflict', '检测期间资源已更新，请重试。')
            if status != obj['last_status']:
                self._touch(db, asset_id, status)
            return dict(self._identity(db, asset_id), status=status)

    def _verify_location(self, obj, path, root):
        path = self._external_path(path, root)
        try:
            _verify(path, obj['size'], obj['sha256'])
        except OSError:
            raise CliError('not_found', '外部原图不可用。') from None

    def relocate(self, asset_id, path, root, *, expected_path=None):
        with _lib_lock(self.database):
            obj = self._original(asset_id)
            if expected_path is not None and obj['external_path'] != str(expected_path):
                raise CliError('asset_conflict', '原位置已更新，请重新核对。')
            if not obj['external_path']:
                raise CliError('bad_param', '仅外部原图可重新定位。')
            self._verify_location(obj, path, root)
            with self._transaction(write=True) as db:
                self._require_live(db, asset_id)
                changed = db.execute('''UPDATE dedupe SET external_path=?,external_root=? WHERE sha256=?
                    AND (external_path!=? OR external_root!=?)''',
                    (str(path), str(root), obj['sha256'], str(path), str(root))).rowcount
                if changed or obj['last_status'] != 'available':
                    self._touch(db, asset_id, 'available')
                return dict(self._identity(db, asset_id), changed=bool(changed))

    def manage(self, asset_id):
        with self._staging() as folders:
            obj = self._original(asset_id)
            data = self.read_image(obj)
            if not obj['external_path']:
                with self._transaction() as db:
                    return dict(self._identity(db, asset_id), changed=False)
            source = _stage(data, folders[self.root] / 'original')
            prepared = self._prepare(source, folders)
            created = []
            with self._transaction(write=True, created=created) as db:
                self._require_live(db, asset_id)
                self._publish(db, prepared, created)
                return dict(self._identity(db, asset_id), changed=True)

    def replace_tags(self, asset_id, tags):
        names = sorted(set(_names(tags, tags=True)))
        with self._transaction(write=True) as db:
            self._require_live(db, asset_id)
            old = [r[0] for r in db.execute('''SELECT t.name FROM tags t JOIN asset_tags m ON m.tag_id=t.id
                WHERE m.asset_id=? ORDER BY t.name''', (asset_id,))]
            if old != names:
                db.execute('DELETE FROM asset_tags WHERE asset_id=?', (asset_id,))
                self._attach(db, asset_id, (), names, None, None)
                db.executemany('DELETE FROM tags WHERE name=? AND NOT EXISTS '
                               '(SELECT 1 FROM asset_tags WHERE tag_id=tags.id)', [(name,) for name in old])
                self._touch(db, asset_id)
        return {'id': asset_id, 'changed': old != names, 'tags': names}

    def facets(self):
        with self._transaction() as db:
            return {table: [r[0] for r in db.execute(f'SELECT name FROM {table} ORDER BY name')]
                    for table in ('collections', 'tags')}

    def soft_delete(self, asset_id: int) -> bool:
        with self._transaction(write=True) as db:
            changed = db.execute('UPDATE assets SET deleted_at=CURRENT_TIMESTAMP WHERE id=? AND deleted_at IS NULL',
                                 (asset_id,)).rowcount
            if changed:
                self._touch(db, asset_id)
            return bool(changed)

    def restore(self, asset_id: int) -> bool:
        with self._transaction(write=True) as db:
            changed = db.execute('UPDATE assets SET deleted_at=NULL WHERE id=? AND deleted_at IS NOT NULL',
                                 (asset_id,)).rowcount
            if changed:
                self._touch(db, asset_id)
            return bool(changed)
