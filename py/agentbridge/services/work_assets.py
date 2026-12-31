"""Read-only availability hints and confirmed work-to-library contribution."""
import base64
from pathlib import Path

from .. import models_ops, pathsafe, plugins
from ..comfy import ComfyClient
from ..output import CliError
from . import batch_ledger, work_index
from .studio_edits import LOADERS, require
from .workflow_fields import _ordered_nodes


def models(work):
    for _, node in _ordered_nodes(work['graph']):
        for port in LOADERS.get(node['class_type'], ()):
            value = node['inputs'].get(port)
            if isinstance(value, str) and value:
                yield port, value
        if node['class_type'] in ('LoraLoader', 'LoraLoaderModelOnly'):
            name = node['inputs'].get('lora_name')
            if isinstance(name, str) and name:
                yield 'lora_name', name
    for group in work['loraDrafts'].values():
        for row in group['stack']:
            if row['active']:
                yield 'lora_name', row['name']


def model_warnings(work):
    names = work['model_inputs']
    if not names:
        return []
    roots = models_ops.model_roots()
    folders = {'ckpt_name': ('checkpoints',), 'unet_name': ('unet', 'diffusion_models'),
               'vae_name': ('vae',), 'lora_name': ('loras',)}
    missing = []
    for port, name in names:
        relative = name.replace('\\', '/')
        if relative.startswith('/') or ':' in relative or '..' in relative.split('/'):
            missing.append('模型引用需要手动核对')
            continue
        candidates = (*folders.get(port, ('clip', 'text_encoders')), '')
        paths = (pathsafe.resolve_within(root['root'], Path(folder) / relative)
                 for root in roots if root['exists'] for folder in candidates)
        if not any(path and path.is_file() for path in paths):
            missing.append(f'本机模型目录未找到 {name}，请核对实例与模型版本')
    return list(dict.fromkeys(missing))


def source_warnings(work):
    refs = [*work['materials'], *work['references']]
    entries = work['draw'].get('items')
    if isinstance(entries, list):
        refs.extend(ref for item in entries if isinstance(item, dict)
                    and (ref := work_index.reference(item.get('resource'))))
    if not refs and not work['recipe']:
        return []
    if not any(p['plugin'] == 'intake' for p in plugins.capability_providers('asset.source')):
        return ['素材来源插件不可用，已保留生成时的参数和版本']
    unique = {tuple(ref.values()): ref for ref in refs}
    for ref in unique.values():
        try:
            source = plugins.call_capability('asset.source', ref, plugin='intake')['result']
        except CliError:
            return ['原素材或版本不可用，请核对来源库与插件']
        if work_index.reference(source) != ref:
            return ['素材版本已变化，请核对来源']
    return []


def output_image(work, index):
    require(work['status'] == 'completed' and type(index) is int and 0 <= index < len(work['outputs']),
            '请选择已完成阶段的正式产物')
    image = work['outputs'][index]
    require(image['kind'] == 'image' and image['type'] == 'output', '请选择正式图片输出')
    return image


def _content(work):
    spec, params = work['spec'], work['params']
    positive = params.get(spec.get('prompt_slot'), '')
    negative = params.get(spec.get('negative_slot') or 'negative', '')
    sampler = {k: params[k] for k in ('steps', 'cfg', 'sampler_name', 'scheduler', 'denoise') if k in params}
    if len(work['seeds']) == 1:
        sampler['seed_text'] = work['seeds'][0]['value']
    groups = []
    for key, group in work['loraDrafts'].items():
        rows = [dict(name=row['name'], model_weight=row['strength'], clip_weight=row['clipStrength'],
                     active=row['active']) for row in group['stack']]
        entry = dict(loras=rows)
        if key in ('moss', 'k2'):
            entry['stage'] = key
        groups.append(entry)
    model = next((name for key, name in work['model_inputs'] if key in ('unet_name', 'ckpt_name')), '')
    size = [params['width'], params['height']] if 'width' in params and 'height' in params else []
    data = dict(positive=positive, negative=negative, sampler=sampler, groups=groups, model=model, size=size)
    require(plugins.safe_public(data) == data, '含本机文件引用，请手动复核后入库')
    return data


def extract(work, body):
    require(body.keys() <= {'action', 'job_id', 'scope', 'targets', 'output_index', 'confirm'}
            and body.get('confirm') is True and work['status'] == 'completed', '请确认已完成的作品和目标库')
    targets = body.get('targets')
    require(isinstance(targets, list) and targets and all(isinstance(t, str) and t for t in targets),
            '请选择目标库')
    data = dict(_content(work), targets=targets, keep_original=False)
    if 'scope' in body:
        data['scope'] = body['scope']
    if 'output_index' in body:
        image = output_image(work, body['output_index'])
        url = batch_ledger._target(work['target'], work['url'])
        try:
            with ComfyClient(base_url=url) as client:
                raw, _ = client.view_bytes(image['filename'], image['subfolder'], max_bytes=8 << 20)
        except CliError as exc:
            raise CliError(exc.code, '无法读取原作品图片，请核对实例和文件或仅提取文字') from None
        data['image_b64'] = base64.b64encode(raw).decode('ascii')
        batch_ledger._target(work['target'], url)
    result = plugins.call_capability('asset.contribute', data, plugin='intake')['result']
    ref = work_index.reference(result)
    if not ref or ('scope' in data and data['scope'] != ref['scope']):
        raise CliError('invalid_receipt', '入库版本未确认，请到素材库核对')
    return dict(ref, duplicate=result['duplicate'], preview_ready=result['preview_ready'])
