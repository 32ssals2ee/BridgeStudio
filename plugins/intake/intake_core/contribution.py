"""经复核的统一索引写入。不接受路径，不写上传区、旧库或导入历史。"""
from __future__ import annotations

import base64
import math
import re

from . import api, resources
from .errors import CliError
from .inspect_media import _string

_KEYS = {'positive', 'negative', 'groups', 'model', 'model_version', 'sampler', 'size', 'slug', 'tags',
         'targets', 'style_words', 'image', 'image_b64', 'keep_original', 'scope', 'editable_groups'}
_ROW = {'name', 'version', 'origin', 'model_weight', 'clip_weight', 'active'}
_SAMPLER = {'steps', 'cfg', 'sampler', 'sampler_name', 'scheduler', 'denoise', 'seed', 'seed_text'}
_LORA = re.compile(r'<lora:[^<>]+>', re.I)


def _require(valid, message):
    if not valid:
        raise CliError('bad_param', message)


def _number(value):
    _require(type(value) in (float, int) and abs(value) <= 1.7976931348623157e308
             and math.isfinite(value), '权重和采样参数必须是有限数值。')
    return value


def _groups(groups, workflow):
    limit = 1000 if workflow else 128
    _require(isinstance(groups, list) and len(groups) <= limit, 'LoRA 分组无效。')
    result = []
    count = 0
    for group in groups:
        _require(isinstance(group, dict) and group.keys() <= {'loras', 'stage', 'active', 'version', 'unet'}
                 and isinstance(group.get('loras'), list), '每个分组需要 LoRA 列表。')
        _require(isinstance(group.get('active', True), bool), '分组开关必须为布尔值。')
        if 'stage' in group:
            _require(group['stage'] in ('moss', 'k2', 'main', 'krea', 'unknown'), '画风阶段无效。')
        count += len(group['loras'])
        _require(count <= limit, f'LoRA 数量不能超过 {limit}。')
        rows = []
        for row in group['loras']:
            _require(isinstance(row, dict) and row.keys() <= _ROW, 'LoRA 字段无效。')
            name = _string(row.get('name'), 1024 if workflow else 256)
            active = row.get('active', True)
            _require(name and isinstance(active, bool), '请填写 LoRA 名称并检查启用状态。')
            model = _number(row.get('model_weight', 1))
            clip = _number(row.get('clip_weight', model))
            member = dict(name=name, model_weight=float(model), clip_weight=float(clip), active=active)
            for key in ('version', 'origin'):
                if key in row:
                    member[key] = _string(row[key], 1024)
            rows.append(member)
        # 空管理器也占一组，移除会改变后续组的位置。
        entry = dict(group, loras=rows)
        for key in ('version', 'unet'):
            if key in group:
                entry[key] = _string(group[key], 1024)
        result.append(entry)
    return result


def _sampler(raw):
    _require(isinstance(raw, dict) and raw.keys() <= _SAMPLER, '采样参数无效。')
    result = {}
    for key in ('sampler', 'sampler_name', 'scheduler'):
        if raw.get(key) is not None:
            value = _string(raw[key], 256)
            if value:
                result[key] = value
    for key in ('steps', 'cfg', 'denoise'):
        if raw.get(key) is not None:
            value = _number(raw[key])
            if key == 'steps':
                _require(type(value) is int and value > 0, '采样步数必须为正整数。')
            result[key] = value
    # 浏览器 JSON 数值可能已舍入，显式十进制串是精确值的来源。
    seed = raw.get('seed_text')
    if seed in (None, ''):
        seed = raw.get('seed')
    if seed not in (None, ''):
        _require((type(seed) is int and -(1 << 63) <= seed < 1 << 64) or
                 (isinstance(seed, str) and re.fullmatch(r'-?[0-9]{1,20}', seed)), '种子必须为十进制整数。')
        seed = int(seed)
        _require(-(1 << 63) <= seed < 1 << 64, '种子超出 64 位范围。')
        result.update(seed=seed, seed_text=str(seed))
    return result


def _content(payload, workflow=False):
    size = payload.get('size', [])
    _require(isinstance(size, list) and (not size or len(size) == 2 and
             all(type(v) is int and 0 <= v <= 65535 for v in size) and bool(size[0]) == bool(size[1])),
             '尺寸需要有效的宽、高。')
    data = dict(positive=_string(payload.get('positive', '')),
                negative=_string(payload.get('negative', '')),
                groups=_groups(payload.get('groups', []), workflow), model=_string(payload.get('model', ''), 256),
                sampler=_sampler(payload.get('sampler', {})), size=size if size != [0, 0] else [])
    if 'model_version' in payload:
        data['model_version'] = _string(payload['model_version'], 1024)
    if 'style_words' in payload:
        data['style_words'] = _string(payload['style_words'])
    return data


def _has_text(value):
    return bool(re.search(r'[^\s,，]', _LORA.sub('', value)))


def _check_edit(current, incoming):
    """旧导入会多出 CLIP、VAE、阶段等派生字段，只核对本次可编辑的部分。"""
    try:
        groups = []
        for old, new in zip(current.get('groups', []), incoming['groups'], strict=True):
            group = {key: old[key] for key in ('active', 'version') if key in old}
            for key in ('stage', 'unet'):
                if key in old and key in new:
                    group[key] = old[key]
            rows = []
            for row, incoming_row in zip(old['loras'], new['loras'], strict=True):
                member = {k: row[k] for k in _ROW if k in row}
                if 'origin' not in incoming_row:
                    member.pop('origin', None)
                rows.append(member)
            group['loras'] = rows
            groups.append(group)
        previous = _content(dict(current, groups=groups))
        if (previous == {k: v for k, v in incoming.items() if k not in ('slug', 'source')}
                and ('slug' not in incoming or current.get('slug') == incoming['slug'])):
            return
    except (CliError, KeyError, TypeError, ValueError):
        pass  # 不可比的旧记录同样不能当成保存成功。
    raise CliError('asset_conflict', '同一原图已有不同的提示词或画风，未保存本次编辑。请取消保留原图，另存为文字或仅带预览的资源。')


def _media(encoded, keep):
    # 只有受信任的本机检查器能够授权持久化原始字节，绝不读取调用方的元数据标志。
    from .inspect_media import inspect_media
    checked = inspect_media({'image_b64': encoded})
    preview = checked.get('preview_b64')
    _require(isinstance(preview, str) and 0 < len(preview) <= 512 * 1024, '未生成有效的微型预览。')
    try:
        thumb = base64.b64decode(preview, validate=True)
        original = (base64.b64decode(encoded, validate=True)
                    if keep and checked.get('has_metadata') is True else None)
    except ValueError:
        raise CliError('invalid_image', '图片编码无效。') from None
    return original, thumb, checked.get('source') if checked.get('has_metadata') else 'text'


def contribute(payload, *, workflow_scope=None, manual=False):
    """只保存最终复核字段；图片检查结果不能覆盖用户编辑。"""
    _require(isinstance(payload, dict) and payload.keys() <= _KEYS, '只接受复核字段、图片数据和目标库 ID。')
    keep = payload.get('keep_original', False)
    _require(isinstance(keep, bool), '保留原图必须是布尔值。')
    workflow = workflow_scope is not None
    if workflow:
        _require(not keep, '工作流画风仅保存图片预览。')
    data = _content(payload, workflow)
    editable = payload.get('editable_groups', False)
    _require(isinstance(editable, bool) and (not editable or (data['groups'] and not keep and not workflow)),
             '可编辑配方需要 LoRA 分组，图片仅作预览。')
    slug = _string(payload.get('slug', ''), 256)
    tags = payload.get('tags', [])
    resources._validate_tags(tags)
    tags = [_string(tag, 80) for tag in tags]
    _require(all(tags), '标签不能为空。')
    targets = payload.get('targets')
    _require(isinstance(targets, list) and 0 < len(targets) <= 64, '请选择已启用的目标库。')
    targets = list(dict.fromkeys(_string(key, 256) for key in targets))
    original = preview = None
    data['source'] = 'text'
    if 'image' in payload:
        image = payload['image']
        _require(not keep and 'image_b64' not in payload, '已有例图引用不能同时上传或留存原件。')
        _require(isinstance(image, dict) and image.keys() == {'scope', 'resource_id', 'version'},
                 '请选择带完整版本引用的例图。')
        data['example_image'] = {key: _string(value, 256) for key, value in image.items()}
        _require(data['example_image'] == image, '例图引用无效。')
    if 'image_b64' in payload:
        original, preview, image_source = _media(payload['image_b64'], keep)
        # 可编辑副本来自作品的冻结字段。图片只提供缩略图，不能把配方改成图片解析结果。
        if not editable:
            data['source'] = image_source

    # 图片检查之后重取当前注册表，不接受旧的候选快照、默认别名或自定义目录。
    state = api.state_dir()
    settings, _ = api.load_settings(state)
    libraries = api.library_options(state=state, settings=settings)
    enabled = {lib['id']: lib['type'] for lib in libraries if lib.get('enabled') is True
               and lib['id'] and lib['type'] in ('prompt-json', 'style-md')}
    _require(all(key in enabled for key in targets), '目标库不存在或已停用，请刷新后重新选择。')
    kinds = {enabled[key] for key in targets}
    # 与 extractor/mix.py 的 _fields 保持一致。只检查可抽取内容，不改原文和幂等摘要。
    positive = _has_text(data['positive'])
    if 'prompt-json' in kinds:
        _require(positive, '提示词库需要去除 LoRA 标签后仍有正文的正向提示词。纯 LoRA 请只选画风库。')
    words = data.get('style_words', '')
    _require(not words or 'style-md' in kinds, '填写画风词后请选择画风库。')
    if workflow:
        _require(kinds == {'style-md'} and slug and any(group['loras'] for group in data['groups']),
                 '请填写画风名称、添加 LoRA 并选择画风库。')
    elif 'style-md' in kinds and not (positive or _has_text(words)):
        if editable or manual or 'style_words' in data:
            _require(any(g['loras'] for g in data['groups']), '画风库需要画风词、正向正文或 LoRA。')
        else:
            _require(any(row['active'] for g in data['groups'] if g.get('active', True) for row in g['loras']),
                     '画风库需要画风词、正向正文或至少一个已启用的 LoRA。')
    style = dict(data, slug=slug) if 'style-md' in kinds else None
    data.pop('style_words', None)
    fields = dict(collections=targets, tags=tags, preview=preview,
                  prompt=data if 'prompt-json' in kinds else None, style=style)
    index = resources.open_index(state, settings)
    resources._check_scope(index, payload)
    if 'example_image' in data:
        resources._check_scope(index, data['example_image'])
    if workflow:
        resources._check_scope(index, {'scope': workflow_scope})
    if original is not None:
        saved = index.import_image(original, check_edit=_check_edit, **fields)
    else:
        saved = index.import_text(**fields)
    item = index.get(saved['id'], include_deleted=True)
    return dict(id=saved['id'], scope=resources.index_scope(index.database),
                resource_id=saved['resource_id'], version=saved['version'], storage=saved['storage'],
                duplicate=saved['duplicate'], preview_ready=item['preview_ready'],
                has_original=item['has_original'], legacy_status='disabled')
