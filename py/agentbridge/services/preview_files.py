"""Immutable formal WebP previews. Only generated, verified temporary outputs are eligible for cleanup."""
from __future__ import annotations

import hashlib
import io
import json
import math
import os
import re
import tempfile
from pathlib import Path

from .. import config, pathsafe, plugins, registry, remote, sqlite_util
from ..comfy import ComfyClient
from ..comfy_media import check_components
from ..output import CliError
from . import batch_ledger, preview_cache, preview_jobs, run_api, studio_works, work_assets
from .workflow_fields import _branches, _ordered_nodes

_MAX_BYTES = 32 << 20


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def _path(digest):
    if not re.fullmatch('[a-f0-9]{64}', digest):
        raise CliError('invalid_image', '预览摘要无效')
    root = config.global_state_root()
    relative = 'batches/formal-previews/' + digest[:2] + '/' + digest + '.webp'
    if not check_components(root, relative)[0]:
        raise CliError('path_denied', '正式预览目录不可用')
    return root / relative


def _read(digest):
    path = pathsafe.safe_local_file(_path(digest), max_bytes=_MAX_BYTES, allow_state=True)
    if not path:
        raise CliError('not_found', '预览文件缺失或不可读')
    data = path.read_bytes()
    if _hash(data) != digest:
        raise CliError('invalid_image', '预览文件已变化')
    return data


def _save(image):
    buffer = io.BytesIO()
    image.save(buffer, 'WEBP', quality=90, method=4, exact=True)
    data = buffer.getvalue()
    digest = _hash(data)
    path = _path(digest)
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        file = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
        temporary = Path(file.name)
        try:
            with file:
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
            if _hash(temporary.read_bytes()) != digest:
                raise CliError('invalid_image', '预览写入校验失败')
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)
    _read(digest)
    return digest


def _encode(raw):
    try:
        from PIL import Image, ImageOps
    except ImportError as exc:
        raise CliError('decoder_unavailable', '请安装 Pillow 后重试归集') from exc
    try:
        with preview_cache.DECODERS, Image.open(io.BytesIO(raw), formats=('PNG', 'JPEG', 'WEBP')) as source:
            if source.width * source.height > 40_000_000:
                raise CliError('invalid_image', '输出图片过大')
            source.thumbnail((1440, 1440), Image.Resampling.LANCZOS)
            image = ImageOps.exif_transpose(source).convert('RGBA')
            image.info.clear()
            width, height = image.size
            full = _save(image)
            image.thumbnail((320, 320), Image.Resampling.LANCZOS)
            return full, _save(image), width, height, _hash(raw)
    except (ValueError, SyntaxError, Image.DecompressionBombError, OSError) as exc:
        raise CliError('preview_io', '无法生成正式预览，请核对图片和磁盘后重试归集') from exc


def _attach(db, work, images):
    source = work['item']['preview']
    key = source['key']
    snapshots = {}
    for index, _ in images:
        output = work['outputs'][index]['node']
        if output not in snapshots:
            summary = dict(style=_style(work, output), source=source['source'], workflow=work['workflow'])
            snapshots[output] = json.dumps(summary, ensure_ascii=False, allow_nan=False)
    with sqlite_util.immediate_tx(db):
        state = db.execute('SELECT state FROM preview_items WHERE job_id=?', (work['job_id'],)).fetchone()
        if not state or state[0] != 'collect':
            return
        # Only remove the automatic images shown at confirmation. A lock made while waiting wins.
        if source['mode'] == 'replace':
            db.execute('''UPDATE preview_images SET position=NULL WHERE album=? AND NOT locked
                          AND work_id IN (SELECT value FROM json_each(?))''', (key, json.dumps(source['replace'])))
        start = db.execute('SELECT coalesce(max(position)+1,0) FROM preview_images WHERE album=?', (key,)).fetchone()[0]
        for offset, (index, fields) in enumerate(images):
            work_id = work['job_id'] + ':' + str(index)
            full, thumb, width, height, original = fields
            db.execute('''INSERT INTO preview_images(work_id,job_id,album,sha256,thumb,position,width,height,original_hash)
                          VALUES(?,?,?,?,?,?,?,?,?)''',
                       (work_id, work['job_id'], key, full, thumb, start + offset, width, height, original))
            db.execute('INSERT INTO preview_metadata VALUES(?,?)', (work_id, snapshots[work['outputs'][index]['node']]))
        db.execute("UPDATE preview_items SET state='done',cleanup='pending',error=NULL WHERE job_id=?", (work['job_id'],))


def publish(db, job_id):
    work = studio_works.read_work(job_id)
    url = batch_ledger._target(work['target'], work['url'])
    results = []
    with ComfyClient(base_url=url) as client:
        for index, entry in enumerate(work['outputs']):
            if entry['kind'] != 'image':
                continue
            image = work_assets.output_image(work, index)
            raw, _ = client.view_bytes(image['filename'], image['subfolder'], max_bytes=_MAX_BYTES)
            results.append((index, _encode(raw)))
    if not results:
        raise CliError('missing_output', '没有可归集的正式图片')
    batch_ledger._target(work['target'], url)
    _attach(db, work, results)


def _remove_owned(work, index, digest):
    entry = work_assets.output_image(work, index)
    name = entry['filename']
    job = work['job_id']
    node = work['graph'].get(entry['node'], {})
    if (node.get('class_type') != 'SaveImage' or node['inputs'].get('filename_prefix') != 'MimiPreview/' + job
            or entry['subfolder'] != 'MimiPreview' or not re.fullmatch(job + r'_[0-9]+_?\.png', name)):
        return False
    root = config.output_dir()
    relative = 'MimiPreview/' + name
    ok, exists = check_components(root, relative)
    if not ok or pathsafe.is_reparse_info(root.lstat()):
        return False
    if not exists:
        return True
    path = pathsafe.safe_local_file(root / relative, max_bytes=_MAX_BYTES)
    if not path or path != (root / relative).absolute():
        return False
    before = path.stat()
    if before.st_nlink != 1 or _hash(path.read_bytes()) != digest:
        return False
    after = path.lstat()
    if ((after.st_dev, after.st_ino, after.st_mtime_ns, after.st_size) !=
            (before.st_dev, before.st_ino, before.st_mtime_ns, before.st_size) or not check_components(root, relative)[0]):
        return False
    path.unlink()
    return True


def cleanup(db, job_id):
    work = studio_works.read_work(job_id)
    retained = True
    if (remote.url_loopback(work['url']) and work['output_current'] and
            run_api.submission_target() == (work['target'], work['url'])):
        rows = db.execute('SELECT work_id,sha256,thumb,original_hash FROM preview_images WHERE job_id=?',
                          (job_id,)).fetchall()
        retained = not rows
        for work_id, sha, thumb, original in rows:
            _read(sha)
            if thumb != sha:
                _read(thumb)
            index = int(work_id.split(':')[1])
            if not _remove_owned(work, index, original):
                retained = True
    db.execute('UPDATE preview_items SET cleanup=? WHERE job_id=?', ('retained' if retained else 'done', job_id))


def file(query):
    if not plugins.is_local_admin_context():
        raise CliError('forbidden', '仅限本机管理员查看正式预览')
    if any(not isinstance(value, list) or len(value) != 1 for value in query.values()):
        raise CliError('bad_param', '请指定一张正式预览')
    ref = {key: value[0] for key, value in query.items() if key != 't'}
    size = ref.pop('size', None)
    if size not in (None, '320'):
        raise CliError('bad_param', '预览尺寸无效')
    with batch_ledger._ledger() as db:
        row = preview_jobs.image_row(db, ref)
        data = _read(row['thumb' if size else 'sha256'])
    return 200, {'Content-Type': 'image/webp', 'Cache-Control': 'private, no-store',
                 'X-Content-Type-Options': 'nosniff'}, data


file.local_browser_only = True
file.no_store = True


def _output_nodes(graph, output):
    # An intermediate save can precede the second sampler in the same graph.
    seen, stack = set(), [output]
    while stack:
        key = stack.pop()
        if key in seen or key not in graph:
            continue
        seen.add(key)
        stack.extend(str(v[0]) for v in _branches(graph[key])
                     if isinstance(v, list) and len(v) == 2 and type(v[1]) is int)
    return seen


def model_stage(graph, node_id, stages):
    seen = set()
    while node_id in graph and node_id not in seen:
        seen.add(node_id)
        if node_id in stages:
            return stages[node_id]
        node = graph[node_id]
        meta = node.get('_meta')
        title = meta.get('title', '') if isinstance(meta, dict) else ''
        stage = title.partition('/')[0].strip().lower() if isinstance(title, str) else ''
        if stage in ('moss', 'k2', 'krea', 'main'):
            return stage
        ref = node['inputs'].get('model')
        if not isinstance(ref, list) or len(ref) != 2:
            break
        node_id = str(ref[0])
    return ''


def _manager_rows(raw):
    if isinstance(raw, dict):
        raw = raw.get('__value__')
    if isinstance(raw, str):
        try:
            return registry.parse_lora_specs(raw)
        except CliError:
            # Preserve an unrecognised representation in the full execution graph only.
            return []
    return [row for row in raw if isinstance(row, dict)] if isinstance(raw, list) else []


def _weight(value):
    if type(value) not in (int, float, str):
        return None
    try:
        number = float(value)
    except (ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def _style(work, output):
    style = work['item']['preview']['style']
    graph = work['graph']
    stages = {}
    for field in work['spec']['fields']:
        declared = style.get('mapping', {}).get(field['key'])
        stage = declared or field['key'].partition('_')[0]
        if (declared and declared != 'unknown') or stage in ('moss', 'k2', 'krea', 'main'):
            stages[str(field['node'])] = stage
    connected = _output_nodes(graph, output)
    loaders = [key for key, node in graph.items() if {'unet_name', 'ckpt_name'} & node['inputs'].keys()]
    scoped = any(key in connected for key in loaders) or len(work['outputs']) > 1
    models, loras = [], []
    nodes = _ordered_nodes(graph) if scoped else graph.items()
    for node_id, node in nodes:
        if scoped and node_id not in connected:
            continue
        inputs = node['inputs']
        if not {'unet_name', 'ckpt_name', 'lora_name', 'loras'} & inputs.keys():
            continue
        stage = model_stage(graph, node_id, stages)
        for field in ('unet_name', 'ckpt_name'):
            if isinstance(inputs.get(field), str):
                models.append(dict(stage=stage, name=inputs[field]))
        if node['class_type'] in ('LoraLoader', 'LoraLoaderModelOnly'):
            name = inputs.get('lora_name')
            loras.append(dict(stage=stage, name=name if isinstance(name, str) else '',
                              strength=_weight(inputs.get('strength_model')),
                              clipStrength=_weight(inputs.get('strength_clip')), active=True))
        for row in _manager_rows(inputs.get('loras')):
            loras.append(dict(stage=stage, name=row.get('name'), strength=_weight(row.get('strength')),
                              clipStrength=_weight(row.get('clipStrength')), active=row.get('active')))
    words = work['params'].get('style_words', style['words'])
    return dict(name=style['name'], words=words if isinstance(words, str) else '', models=models, loras=loras)


def metadata(ref, full):
    with batch_ledger._ledger() as db:
        row = preview_jobs.image_row(db, ref)
        summary = db.execute('SELECT snapshot FROM preview_metadata WHERE work_id=?', (ref['work_id'],)).fetchone()
    if not summary:
        raise CliError('not_found', '该图缺少生成快照')
    result = dict(json.loads(summary[0]), workRef=ref, width=row['width'], height=row['height'])
    if full:
        work = studio_works.read_work(row['job_id'])
        result.update({k: work[k] for k in ('params', 'graph', 'outputs', 'prompt_id', 'graph_hash', 'recipe')})
        result['styleSnapshot'] = work['item']['preview']['style']
    return studio_works._public(plugins.safe_public(result))
