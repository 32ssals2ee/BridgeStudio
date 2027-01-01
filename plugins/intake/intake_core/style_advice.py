"""按画风预览中的相对名核对本机模型架构。只返回可解释的架构标识。"""
from pathlib import Path
import re

from agentbridge import config, model_paths, models_ops, pathsafe
from agentbridge.services.lora import LORA_EXTS

from . import api
from .errors import CliError


# 只接受完整的模型系列声明。文件名、目录、画风标题和采样阶段都不是架构证据。
_LABELS = {
    'SD 1.5': ('sd15', 'sdv15', 'stablediffusion15', 'stablediffusionv15', 'stablediffusionv1'),
    'SD 2': ('sd2', 'sd20', 'sd21', 'sdv2', 'sdv20', 'sdv21', 'stablediffusionv2', 'stablediffusionv21'),
    'SDXL': ('sdxl', 'sdxl10', 'sdxlbase10', 'sdxlbasev10', 'stablediffusionxl', 'stablediffusionxlv1base'),
    'SD 3.5': ('sd35', 'stablediffusion35'),
    'Flux.1': ('flux1', 'flux1dev', 'flux1schnell', 'flux1krea', 'fluxdev', 'fluxschnell', 'fluxkrea'),
    'Flux.2': ('flux2', 'flux2dev'),
    'MOSS Image': ('mossimage', 'mossimg'),
    'Krea 2': ('krea2', 'krea2turbo'),
    'Qwen Image': ('qwenimage', 'qwenimg'),
    'Z-Image': ('zimage', 'zimageturbo'),
    'Anima': ('anima',),
}
_FAMILY = {alias: family for family, aliases in _LABELS.items() for alias in aliases}
_BASE_TYPES = {'checkpoints', 'diffusion_models'}


def _family(value):
    key = re.sub(r'[ ._-]', '', value.strip().casefold())
    return _FAMILY.get(key, '')


def _model_dirs(roots):
    paths = []
    for row in roots:
        root = Path(row['root'])
        category = row.get('category')
        if not category and row['kind'] == 'extra':
            category = models_ops.canonical_category(root.name)
        if category in _BASE_TYPES:
            paths.append(root)
        elif not category and row['kind'] != 'lora':
            paths.extend(root / name for name in ('checkpoints', 'unet', 'diffusion_models'))
        paths.extend(Path(p) for p, kind in row.get('categories', {}).items() if kind in _BASE_TYPES)
    return [p for p in dict.fromkeys(paths) if model_paths.local_dir(p)]


def _identify(name, roots, *, model):
    result = dict(name=name, family='', source='unknown')
    # 省略扩展名时也检查同名的其他格式，避免静默选中某一份文件。
    suffix = Path(name).suffix.lower()
    if suffix in models_ops.ALLOWED_EXTENSIONS:
        candidates = [name]
    else:
        extensions = models_ops.ALLOWED_EXTENSIONS if model else LORA_EXTS
        candidates = [name + ext for ext in extensions]
    found = set()
    for root in roots:
        for rel in candidates:
            try:
                path = models_ops._safe_child_path(root, rel, must_exist=True)
            except CliError as error:
                if error.code == 'not_found':
                    continue
                return result
            if pathsafe.safe_local_file(path):
                found.add(path)
            if len(found) > 1:
                return dict(result, source='ambiguous')
    if not found:
        family = _family(name) if model else ''
        return dict(result, family=family, source='label') if family else result
    path, = found
    if path.suffix.lower() != '.safetensors':
        return result
    try:
        meta = models_ops.parse_safetensors_metadata(path)
    except (RecursionError, OverflowError):
        return result
    label = meta.get('base_model', '').casefold().removesuffix('/lora')
    family = _family(label)
    return dict(result, family=family, source='header') if family else result


def post(query, body):
    if not isinstance(body, dict) or set(body) != {'models', 'loras'}:
        raise CliError('bad_param', '请提供底模和 LoRA 名称列表。')
    for names in body.values():
        if not isinstance(names, list) or len(names) > 1000:
            raise CliError('bad_param', '每类最多核对 1000 个名称。')
        for name in names:
            models_ops._normalize_rel(name)

    cfg = config.load()
    instance = api._HOST_PATHS.get()
    if instance and instance.instance_id != cfg['active_instance']:
        raise CliError('asset_conflict', '实例已切换，请重新预览画风。')
    roots = models_ops.model_roots(cfg=cfg)
    directories = {
        'models': _model_dirs(roots),
        'loras': models_ops.lora_roots(config.path('comfy_lora_dir', cfg=cfg), roots),
    }
    result = {}
    for kind, names in body.items():
        # 只在一次请求内复用读取结果，保留返回次序和重复项。
        rows = {name: _identify(name, directories[kind], model=kind == 'models') for name in dict.fromkeys(names)}
        result[kind] = [rows[name] for name in names]
    latest = config.load()
    scope = ('active_instance', 'comfy_dir', 'comfy_lora_dir', 'download_dirs', 'extra_model_dirs', 'shared_model_dirs')
    if any(latest.get(key) != cfg.get(key) for key in scope):
        raise CliError('asset_conflict', '实例或模型目录已切换，请重新预览画风。')
    return result
