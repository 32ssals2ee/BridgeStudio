"""Size-selected previews. Independent examples remain owned by the asset index."""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import sqlite3
import stat
from contextlib import closing, contextmanager
from pathlib import Path

from . import api, assets, inspect_media, resources, thumbs
from .errors import CliError, HAS_FRAMEWORK

if HAS_FRAMEWORK:
    from agentbridge import config, pathsafe, sqlite_util
    from agentbridge.services import preview_cache


def _encode(raw, edge):
    image = thumbs.pillow_image()
    from PIL import ImageOps
    with io.BytesIO() as output:
        try:
            with image.open(io.BytesIO(raw)) as source:
                if source.width * source.height > inspect_media._MAX_PIXELS:
                    raise CliError('thumb_failed', '图片过大，请查看微型预览。')
                source.thumbnail((edge, edge), image.Resampling.LANCZOS)
                frame = thumbs._fit_mode(ImageOps.exif_transpose(source))
                frame.save(output, 'WEBP', quality=thumbs.WEBP_QUALITY, method=thumbs.WEBP_METHOD)
        except (OSError, ValueError, KeyError, image.DecompressionBombError) as error:
            raise CliError('thumb_failed', '无法生成分级预览。') from error
        return output.getvalue()


def _cache(index, scope):
    state = api.state_dir().resolve()

    def check_current():
        if api.state_dir().resolve() != state:
            raise CliError('version_conflict', '素材实例已切换，请刷新。')
        settings = _check_library(index)
        index.external_roots = lambda: resources._roots(state, api.vault_or_none(None, settings))

    def rebuildable(cached_scope, item, version):
        if cached_scope != scope:
            return False
        check_current()
        if not index.database.is_file():
            return False
        try:
            obj = index.image_variant(int(item), 'original')
            if (not obj or obj['version'] != version or obj['size'] > inspect_media._MAX_BYTES
                    or obj['width'] * obj['height'] > inspect_media._MAX_PIXELS):
                return False
            index.read_image(obj)
            check_current()
            if obj['external_path']:
                index._external_path(obj['external_path'], obj['external_root'])
        except CliError as error:
            if error.code not in ('asset_conflict', 'path_denied', 'not_found'):
                raise
            return False
        return True

    path = state / 'asset-previews.sqlite3'
    return preview_cache.PreviewCache(path, rebuildable, category='assets')


def storage_cache():
    state = api.state_dir()
    index = _ReadIndex(state, _settings(state))
    _check_library(index)
    return _cache(index, resources.index_scope(index.database))


def preview_usage():
    """Call through the intake plugin's _in_instance wrapper, as for asset routes."""
    return storage_cache().usage()


def clear_previews():
    """Use _in_instance to include the current output directory in authorized roots."""
    return storage_cache().clear()


def _check_instance():
    host = api._HOST_PATHS.get()
    if host:
        current = config.load()
        output = config.path('output_dir', cfg=current) or Path.cwd() / 'output'
        if current['active_instance'] != host.instance_id or output != host.output:
            raise CliError('not_found', '实例已切换，请刷新。')


def _check_library(index):
    _check_instance()
    state = api.state_dir()
    settings, _ = api.load_settings(state)
    paths = resources.paths(state, settings)
    if (paths['asset_index'] != index.database or assets._object_root(paths['original_image_dir']) != index.root
            or assets._object_root(paths['preview_dir']) != index.preview_root):
        raise CliError('not_found', '资源索引已切换，请刷新。')
    return settings


def _validate(index, key, params, version):
    # Access may be revoked or the row replaced while waiting for a decoder.
    settings = _check_library(index)
    if resources._key(index, params) != key:
        raise CliError('asset_conflict', '资源编号与引用不一致。')
    obj = index.image_variant(key, 'original')
    if not obj or obj['version'] != version:
        raise CliError('not_found', '资源已变更或已移入回收站。')
    if obj['external_path']:
        state = api.state_dir()
        # open_index captures settings once. Refresh them before checking a hit.
        index.external_roots = lambda: resources._roots(state, api.vault_or_none(None, settings))
        index._external_path(obj['external_path'], obj['external_root'])


def _alternate(cache, identity, edge):
    if cache is None:
        return None
    other = 640 if edge == 320 else 320
    blob = cache.get((*identity, other))
    if not blob or edge == 640:
        return blob
    try:
        with preview_cache.DECODERS:
            return _encode(blob, edge)
    except ImportError:
        return None  # Without a decoder only the independent micro preview fits.


def preview(query):
    params = resources._params(query)
    size = params.pop('size')
    if (size not in ('320', '640') or not params.get('scope')
            or set(params) - {'scope', 'id', 'resource_id', 'version', 't'}
            or 'id' in params and not re.fullmatch(r'[1-9][0-9]{0,18}', params['id'])):
        raise CliError('bad_param', '请提供当前库的资源引用及 320 或 640 预览尺寸。')
    index = resources.open_index()
    resources._check_scope(index, params)
    key = resources._key(index, params)
    obj = index.image_variant(key, 'original')
    if not obj:  # Text-only examples may have just one permanent preview.
        result = resources._image(params, 'preview', index=index)
        _check_library(index)
        return result
    edge = int(size)
    version = obj['version']
    if params.get('version', version) != version:
        raise CliError('asset_conflict', '资源内容版本不匹配。')

    def create():
        if obj['size'] > inspect_media._MAX_BYTES:
            raise CliError('thumb_failed', '原图过大，请查看微型预览。')
        blob = _encode(index.read_image(obj), edge)
        _validate(index, key, params, version)
        return blob

    cache = _cache(index, params['scope']) if HAS_FRAMEWORK else None
    identity = (params['scope'], str(key), version)
    try:
        blob = cache.fetch((*identity, edge), create) if cache else create()
    except (ImportError, CliError) as error:
        if isinstance(error, CliError) and error.code not in ('not_found', 'thumb_failed'):
            raise
        _validate(index, key, params, version)
        blob = _alternate(cache, identity, edge)
        if not blob:
            result = resources._image(params, 'preview', index=index, expected=version)
            _validate(index, key, params, version)
            return result
    _validate(index, key, params, version)
    return 200, {'Content-Type': 'image/webp', 'Cache-Control': 'private, no-store',
                 'X-Content-Type-Options': 'nosniff'}, blob


_LOCATIONS = ('asset_index', 'original_image_dir', 'preview_dir')
_OBJECTS = """SELECT d.*, a.version, a.deleted_at, o.asset_id,
    EXISTS(SELECT 1 FROM variants v WHERE v.sha256=d.sha256 AND v.role='preview') AS example
    FROM dedupe d LEFT JOIN variants o ON o.sha256=d.sha256 AND o.role='original'
    LEFT JOIN assets a ON a.id=o.asset_id"""


class _ReadIndex(assets.AssetIndex):
    """Use AssetIndex's path checks without creating or upgrading a library during inspection."""
    def __init__(self, state, settings):
        paths = resources.paths(state, settings)
        self.database = paths['asset_index']
        self.root = assets._object_root(paths['original_image_dir'])
        self.preview_root = assets._object_root(paths['preview_dir'])
        roots = resources._roots(state, api.vault_or_none(None, settings))
        self.external_roots = lambda: roots

    @contextmanager
    def _transaction(self):
        with closing(sqlite_util.connect(self.database, readonly=True)) as db, sqlite_util.read_tx(db):
            db.row_factory = sqlite3.Row
            if (db.execute('PRAGMA application_id').fetchone()[0] != assets._APP_ID or
                    db.execute('PRAGMA user_version').fetchone()[0] != assets._VERSION):
                raise CliError('wrong_index', '请选择当前版本的素材索引。')
            yield db

    def checked_path(self, row, *, verify):
        sha = row['sha256']
        if row['asset_id'] is not None and row['version'] != sha:
            raise CliError('asset_conflict', '原图版本与索引不符。')
        if row['external_path']:
            path = self._external_path(row['external_path'], row['external_root'])
        else:
            path = self.object_path(row['storage_key'])
            if path.stem != sha or path.parent.name != sha[:2]:
                raise CliError('asset_conflict', '存储键与内容版本不符。')
        info = path.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_size != row['size']:
            raise CliError('asset_conflict', '对象大小与索引不符。')
        if verify:
            assets._verify(path, row['size'], sha)
            if _stamp(path) != (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns):
                raise CliError('asset_conflict', '校验期间文件已变化。')
        return path


def _settings(state):
    # load_settings permits a fallback to defaults. Never write those over corrupt settings.
    settings, file = api.load_settings(state)
    if not settings and file.exists():
        try:
            if json.loads(file.read_text(encoding='utf-8-sig')) != {}:
                raise ValueError
        except (OSError, ValueError):
            raise CliError('bad_param', '素材设置不可读，请先恢复设置文件。') from None
    return settings


def _stamp(path):
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def _snapshot():
    _check_instance()
    state = api.state_dir().resolve()
    settings = _settings(state)
    paths = resources.paths(state, settings)
    locations = {key: str(paths[key]) for key in _LOCATIONS}
    database = paths['asset_index']
    version = [str(state), locations, settings, _stamp(api.settings_path(state)),
               _stamp(database), _stamp(Path(str(database) + '-wal'))]
    if database.is_file():
        with _ReadIndex(state, settings)._transaction() as db:
            version.append(db.execute('SELECT max(change_seq) FROM assets').fetchone()[0])
    revision = hashlib.sha256(json.dumps(version, sort_keys=True).encode()).hexdigest()
    return dict(state=str(state), locations=locations, revision=revision)


def storage_info(trash_days=30):
    result = _snapshot()
    categories = {
        'external': '外部原件仅关联，按索引大小统计。',
        'managed': '托管原件及派生文件按索引大小统计，含回收站。',
        'examples': '独立例图按索引大小统计，内嵌例图计入数据库。',
    }
    counts = {key: dict(bytes=0, entries=0, partial=False, note=note) for key, note in categories.items()}
    result['categories'] = counts
    result['trash'] = dict(entries=0, bytes=0, due=0)
    state = api.state_dir()
    settings = _settings(state)
    index = _ReadIndex(state, settings)
    if index.database.is_file():
        with index._transaction() as db:
            result['trash'] = dict(db.execute('''SELECT count(*) AS entries, coalesce(sum(d.size),0) AS bytes,
                count(*) FILTER (WHERE deleted_at<=datetime('now',?)) AS due
                FROM assets a LEFT JOIN variants v ON v.asset_id=a.id AND v.role='original'
                LEFT JOIN dedupe d ON d.sha256=v.sha256 WHERE deleted_at IS NOT NULL''',
                (f'-{trash_days} days',)).fetchone())
            for row in db.execute(_OBJECTS):
                key = 'managed'
                if row['external_path']:
                    key = 'external'
                elif row['asset_id'] is None and row['example']:
                    key = 'examples'
                item = counts[key]
                item['entries'] += 1
                item['bytes'] += row['size']
                try:
                    index.checked_path(row, verify=False)
                except (OSError, CliError):
                    item['partial'] = True
    elif index.database.exists() or settings.get('asset_index') or settings.get('asset_root'):
        for item in counts.values():
            item.update(partial=True, entries=None, bytes=None, note='素材索引缺失或离线。')
        result['trash'] = None
        return result
    for item in counts.values():
        if item['partial']:
            item['note'] += '含缺失、离线、权限受限或版本不符的记录。'
    if _snapshot()['revision'] != result['revision']:
        raise CliError('version_conflict', '统计期间素材库已变更，请刷新。')
    return result


def duplicate_items():
    """Iterate inside _in_instance. A missing identity indicates a skipped original."""
    _check_instance()
    state = api.state_dir()
    index = _ReadIndex(state, _settings(state))
    if not index.database.is_file():
        return
    with index._transaction() as db:
        for row in db.execute(_OBJECTS + ' WHERE o.asset_id IS NOT NULL AND a.deleted_at IS NULL'):
            try:
                path = index.checked_path(row, verify=True)
            except (OSError, CliError):
                yield None, 0, '', None
            else:
                yield row['sha256'], row['size'], path.name, path
    _check_library(index)


def _validate_locations(state, settings, locations):
    if not isinstance(locations, dict) or set(locations) != set(_LOCATIONS):
        raise CliError('bad_param', '请同时指定素材索引、原图和例图位置。')
    for value in locations.values():
        if not isinstance(value, str) or not Path(value.strip()).is_absolute() or pathsafe._reject_ads(value):
            raise CliError('bad_param', '素材位置必须是非空绝对路径。')
    updated = {**settings, **locations}
    paths = resources.paths(state, updated)
    previous = resources.paths(state, settings)
    for key in _LOCATIONS:
        path = paths[key]
        if path != Path(locations[key].strip()):
            raise CliError('path_denied', '请直接填写目标的真实路径。')
        in_library = path.is_relative_to(state) or path == previous[key]
        if (pathsafe.is_sensitive_path(path, allow_state=in_library) or state.is_relative_to(path)
                or path == state / 'asset-previews.sqlite3'):
            raise CliError('path_denied', '素材位置与受保护的文件或目录冲突。')
        if any(path.is_relative_to(paths[other]) for other in _LOCATIONS if other != key):
            raise CliError('bad_param', '素材索引、原图和例图路径不能重叠。')
        folder = path.parent if key == 'asset_index' else path
        while not folder.exists() and folder.parent != folder:
            folder = folder.parent
        if not folder.is_dir() or not os.access(folder, os.W_OK):
            raise CliError('path_denied', '目标位置离线或目录不可写。')
    database = paths['asset_index']
    if database.exists():
        if not database.is_file() or database.stat().st_nlink != 1:
            raise CliError('bad_param', '素材索引应为独立的数据库文件。')
        index = _ReadIndex(state, updated)
        with index._transaction() as db:
            if database == previous['asset_index']:
                changed = any(paths[key] != previous[key] for key in ('original_image_dir', 'preview_dir'))
                if changed and db.execute('SELECT 1 FROM assets LIMIT 1').fetchone():
                    raise CliError('asset_move_required', '此索引已有资源，请先迁移或指定新索引切换库。')
            else:
                if (db.execute('PRAGMA quick_check').fetchone()[0] != 'ok' or
                        db.execute('PRAGMA foreign_key_check').fetchone()):
                    raise CliError('wrong_index', '目标素材索引完整性检查失败。')
                for row in db.execute(_OBJECTS + ' WHERE d.external_path IS NULL'):
                    index.checked_path(row, verify=True)
    resources.check_move(state, settings, updated)
    return {key: str(paths[key]) for key in _LOCATIONS}


def location_check(locations):
    state = api.state_dir().resolve()
    try:
        paths = _validate_locations(state, _settings(state), locations)
        database = Path(paths['asset_index'])
        identity = [_stamp(database), _stamp(Path(str(database) + '-wal'))]
    except CliError as error:
        return dict(can_apply=False, notes=[error.message])
    except (OSError, ValueError, sqlite3.Error):
        return dict(can_apply=False, notes=['请核对目标索引、托管文件和目录权限。'])
    return dict(can_apply=True, notes=['仅切换素材位置，原库及文件保留在原处。'], identity=identity)


def location_apply(locations, revision, expected=None):
    from .lib_io import _lib_lock
    state = api.state_dir().resolve()
    with _lib_lock(api.settings_path(state)):
        if _snapshot()['revision'] != revision:
            raise CliError('version_conflict', '素材库已变更，请重新检查位置。')
        try:
            patch = _validate_locations(state, _settings(state), locations)
        except (OSError, ValueError, sqlite3.Error):
            raise CliError('bad_param', '请核对目标索引、托管文件和目录权限。') from None
        # Validate/create the destination first. If the atomic settings write fails,
        # a retry can open that same index, and the old settings still work.
        current = resources.paths(state, _settings(state))['asset_index']
        target = Path(patch['asset_index'])
        if expected is not None and expected != [_stamp(target), _stamp(Path(str(target) + '-wal'))]:
            raise CliError('version_conflict', '目标素材库已变更，请重新预览。')
        if Path(patch['asset_index']) != current:
            resources.open_index(state, patch)
        if _snapshot()['revision'] != revision:
            raise CliError('version_conflict', '素材库已变更，请重新检查位置。')
        api.update_settings(patch, state)
        return _snapshot()
