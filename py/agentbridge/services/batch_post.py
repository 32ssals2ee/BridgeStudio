"""Publish derived files atomically under the original instance's output directory."""
from __future__ import annotations

import hashlib
import io
from pathlib import Path

from .. import comfy_media, config, plugins, remote
from ..output import CliError
from . import original_files, original_storage, work_index


def _upscale(raw):
    from PIL import Image, ImageOps
    with Image.open(io.BytesIO(raw)) as source:
        if getattr(source, 'is_animated', False) or source.width * source.height > 8_000_000:
            raise CliError('too_large', '二倍放大仅支持 800 万像素以内的静态图片')
        with ImageOps.exif_transpose(source) as upright:
            size = upright.width * 2, upright.height * 2
            mode = 'RGBA' if upright.has_transparency_data else 'RGB'
            with upright.convert(mode) as pixels, pixels.resize(size, Image.Resampling.LANCZOS) as scaled:
                output = io.BytesIO()
                scaled.save(output, format='PNG')
                return output.getvalue()


def _publish(root, folder, image, step_id, raw, suffix, check):
    if not 0 < len(raw) <= original_files.MAX_BYTES:
        raise CliError('too_large', '后处理结果超过 64 MiB')
    directory = root / folder
    original_files._directory(root)
    directory.mkdir(exist_ok=True)
    original_files._directory(directory)
    stem = f"{image['job_id']}-{image['index']}-{step_id[:12]}"
    path = directory / (stem + suffix)
    digest = hashlib.sha256(raw).hexdigest()
    check()
    original_files.publish(io.BytesIO(raw), path, digest, len(raw), step_id)
    return dict(image, file=path.relative_to(root).as_posix(), sha256=digest, size=len(raw))


def process(db, run, kind, data, step_id, check):
    images = data.get('images')
    if not images:
        raise CliError('image_missing', '上一步没有正式图片')
    if not remote.url_loopback(run['url']):
        raise CliError('not_local', '请在本机输出目录整理图片')
    root = config.output_dir().absolute()
    scope = db.execute('SELECT output_scope FROM work_records WHERE job_id=?', (images[0]['job_id'],)).fetchone()
    if not scope or not scope[0] or work_index.output_scope(root) != scope[0]:
        raise CliError('version_conflict', '实例输出目录已变化')
    folder = 'MIMI-' + hashlib.sha256(run['flow_id'].encode()).hexdigest()[:12]
    results = []
    for image in images:
        check()
        if not comfy_media.check_components(root, image['file'])[0]:
            raise CliError('path_denied', '原图路径无效')
        suffix = Path(image['file']).suffix.lower()
        if 'sha256' in image:
            digest, size = image['sha256'], image['size']
            if kind != 'favorite':
                raw = original_files.verify(root / image['file'], digest, size, read=True)
        else:
            saved = original_storage.archive(image['job_id'], image['index'])
            digest, size = saved['sha256'], saved['bytes']
            if kind != 'favorite':
                query = dict(work_id=[saved['work_id']], sha256=[digest])
                raw = original_storage.file_response(query)[2]
        if kind == 'favorite':
            # A reused filename must never favorite another generation or another instance.
            original_files.verify(root / image['file'], digest, size)
            check()
            payload = dict(file=image['file'], enabled=True, target=run['target'], output_scope=scope[0])
            result = plugins.call_capability('gallery.favorite', payload, plugin='gallery')['result']
            if result.get('favorite') is not True:
                raise CliError('capability_failed', '图库未确认收藏')
        else:
            if kind == 'upscale':
                raw, suffix = _upscale(raw), '.png'
            results.append(_publish(root, folder, image, step_id, raw, suffix, check))
    if kind == 'favorite':
        return f'已收藏 {len(images)} 张'
    data['images'] = results
    return f'{folder} · {len(results)} 张'
