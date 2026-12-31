"""Size-selected previews. Independent examples remain owned by the asset index."""
from __future__ import annotations

import io
import re
from pathlib import Path

from . import api, inspect_media, resources, thumbs
from .errors import CliError, HAS_FRAMEWORK

if HAS_FRAMEWORK:
    from agentbridge import config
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
    def rebuildable(cached_scope, item, version):
        if cached_scope != scope:
            return False
        try:
            obj = index.image_variant(int(item), 'original')
            if (not obj or obj['version'] != version or obj['size'] > inspect_media._MAX_BYTES
                    or obj['width'] * obj['height'] > inspect_media._MAX_PIXELS):
                return False
            index.read_image(obj)
        except CliError as error:
            if error.code not in ('asset_conflict', 'path_denied', 'not_found'):
                raise
            return False
        return True

    path = api.state_dir().resolve() / 'asset-previews.sqlite3'
    return preview_cache.PreviewCache(path, rebuildable)


def preview_usage():
    """Call through the intake plugin's _in_instance wrapper, as for asset routes."""
    index = resources.open_index()
    return _cache(index, resources.index_scope(index.database)).usage()


def clear_previews():
    """Use _in_instance to include the current output directory in authorized roots."""
    index = resources.open_index()
    return _cache(index, resources.index_scope(index.database)).clear()


def _check_library(index):
    host = api._HOST_PATHS.get()
    if host:
        current = config.load()
        output = config.path('output_dir', cfg=current) or Path.cwd() / 'output'
        if current['active_instance'] != host.instance_id or output != host.output:
            raise CliError('not_found', '实例已切换，请刷新。')
    state = api.state_dir()
    settings, _ = api.load_settings(state)
    paths = resources.paths(state, settings)
    if (paths['asset_index'] != index.database or paths['original_image_dir'] != index.root
            or paths['preview_dir'] != index.preview_root):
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
