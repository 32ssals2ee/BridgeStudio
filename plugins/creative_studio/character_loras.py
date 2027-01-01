"""只向本机角色编辑器提供当前实例可用的相对文件名。"""
from collections import Counter
import hashlib

from agentbridge import config, models_ops, registry, remote
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from agentbridge.services import lora, batch_snapshot
from .workspace import require, text, validate_character_loras


def scope(cfg):
    keys = ('active_instance', 'comfy_url', 'comfy_dir', 'comfy_lora_dir', 'download_dirs', 'extra_model_dirs',
            'shared_model_dirs', 'remote', 'ssh')
    return hashlib.sha256(batch_snapshot.encode([cfg.get(key) for key in keys])).hexdigest()


def inventory(cfg):
    # 远程和隧道实例不能借用本机的同名文件。在线清单以运行端为准。
    local = remote.url_loopback(cfg['comfy_url']) and not cfg.get('remote') and not cfg.get('ssh')
    roots = models_ops.lora_roots(config.path('comfy_lora_dir', cfg=cfg), models_ops.model_roots(cfg=cfg)) if local else []
    try:
        with ComfyClient(base_url=cfg['comfy_url'], timeout=3) as client:
            files = client.get('/models/loras')
    except CliError as error:
        if error.code not in ('comfy_down', 'comfy_timeout', 'comfy_http_error'):
            raise
        require(roots, '当前实例的 LoRA 清单不可用，请检查连接或模型目录后重试', 'unavailable')
        files = None
    if files is not None:
        require(isinstance(files, list) and all(lora.relative_lora(name) for name in files),
                '当前实例的 LoRA 清单无效，请刷新后重试', 'unavailable')
    # 同一选择器可由多个物理目录提供，ComfyUI 可能已经对名称去重。
    disk = [path.relative_to(root).as_posix() for root, path, _ in lora.local_files(roots)]
    paths = lora.LoraIndex(files if files is not None else disk)
    copies = Counter(name.lower() for name in disk)
    return paths, copies, 'local' if files is None else 'comfy', not local


def catalog(payload):
    cfg = config.load()
    instance, token = cfg['active_instance'], scope(cfg)
    require(payload.get('instance') == instance and payload.get('scope', token) == token,
            '实例或模型目录已切换，请重新选择 LoRA', 'conflict')
    names = payload.get('names', [])
    require(isinstance(names, list) and len(names) <= 1000 and
            all(lora.relative_lora(name) and len(name) <= 512 for name in names), '请检查 LoRA 名称')
    query = text(payload.get('query', ''), 512).strip().lower().replace(chr(92), '/')
    offset = payload.get('offset', 0)
    require(type(offset) is int and offset >= 0, '请检查 LoRA 页码')
    paths, copies, source, is_remote = inventory(cfg)
    require(scope(config.load()) == token, '实例或模型目录已切换，请刷新后重试', 'conflict')

    def status(name):
        normalized = name.replace(chr(92), '/')
        matches = paths.matches(normalized, allow_relocated=False)
        if len(matches) > 1 or copies[normalized.lower()] > 1:
            return 'ambiguous'
        # 保存的是完整文件名。禁止自动换目录、换扩展名或替换大小写不同的远端文件。
        return 'available' if matches == [normalized] else 'missing'

    items, count = [], 0
    if 'query' in payload:
        for name in sorted(paths.files, key=str.lower):
            if len(name) > 512 or not name.lower().endswith(lora.LORA_EXTS) or query not in name.lower():
                continue
            if offset <= count < offset + 40:
                items.append(dict(name=name, status=status(name)))
            count += 1
    return dict(instance=instance, scope=token, source=source, remote=is_remote, count=count, items=items,
                states=[status(name) for name in names])


def check_target(models, spec, params, graph):
    require(isinstance(models, dict) and models.get('scope') == scope(config.load()),
            '实例或模型目录已变化，请重新预览角色', 'conflict')
    target = models.get('target')
    require(isinstance(target, list) and len(target) == 3 and all(isinstance(x, str) for x in target))
    key, node, port = target
    variant = registry.variant_id(spec, params)
    if key.startswith(lora.STUDIO_PREFIX):
        fields = lora.studio_fields(graph, variant)
    else:
        fields = [f for f in spec['fields'] if registry.field_active(f, variant)]
    choices = [f for f in fields if f['key'] == key or registry.field_target(f, variant) == (node, port)]
    require(len(choices) == 1 and choices[0]['key'] == key and choices[0].get('type') == 'loras'
            and not choices[0].get('hidden') and not choices[0].get('lora_model_only')
            and registry.field_target(choices[0], variant) == (node, port),
            '角色 LoRA 的工作流映射已变化，请重新预览', 'conflict')
    if not choices[0].get('virtual'):
        error = registry._lora_draft_error(graph, spec, dict(choices[0], node=node, input=port))
        require(not error, error)
        require(port != 'lora_name' or 'clip' in graph[node]['inputs'], '此 LoRA 组仅支持模型权重')


def check_pages(models, pages):
    additions, stack = models.get('additions'), models.get('stack')
    require(isinstance(additions, list) and len(additions) == len(pages) and isinstance(stack, list)
            and len(stack) <= 128, '请重新核对角色 LoRA 和页序')
    for page, rows in zip(pages, additions):
        require(isinstance(rows, list) and len(stack) + len(rows) <= 128, '每组最多 128 条 LoRA')
        selected = [item for section in page['sections'] for item in section.get('characterUse', {}).get('loraLinks', [])]
        links = []
        for row in rows:
            require(isinstance(row, dict) and row.get('active') is True, '请核对角色 LoRA 行')
            links.append({k: v for k, v in row.items() if k != 'active'})
        validate_character_loras({'loraLinks': links})
        available = [dict(item, name=item['name'].replace(chr(92), '/')) for item in selected]
        require(all(item in available for item in links), '本页的角色 LoRA 已变化，请重新预览', 'conflict')
