"""Versioned character packs with embedded preview resources."""
import base64
import binascii
import copy
import hashlib
import re

from .workspace import encode, find_character, ident, require, text, uid, validate, validate_image


FORMAT = 'mimi-character-pack'
VERSION = 1
MAX_PACKAGE_BYTES = 12 * 1024 * 1024
MAX_ASSET_BYTES = 749000
MAX_ASSET_COUNT = 1024
MAX_MISSING = 1000

_TOP_KEYS = {'format', 'version', 'character', 'sharedWardrobe', 'expressions',
             'assets', 'missing', 'dependencies'}
_ASSET_KEYS = {'path', 'type', 'size', 'sha256', 'data'}
_MIME = {'png': 'image/png', 'webp': 'image/webp', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg'}
_EXT = {'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg'}
_DATA_URL = re.compile(r'data:(image/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)')
_ASSET_PATH = re.compile(r'previews/([0-9a-f]{64})\.(png|webp|jpg|jpeg)')
_BASE64 = re.compile(r'[A-Za-z0-9+/]+={0,2}')


def _fresh_id(used):
    for _ in range(1000):
        value = uid()
        if value not in used:
            used.add(value)
            return value
    raise RuntimeError('unable to allocate a fresh character identifier')


def _collect_ids(value, seen, order):
    if isinstance(value, dict):
        key = value.get('id')
        if isinstance(key, str):
            require(key not in seen, '角色包内有重复的项目编号')
            seen.add(key)
            order.append(key)
        for child in value.values():
            _collect_ids(child, seen, order)
    elif isinstance(value, list):
        for child in value:
            _collect_ids(child, seen, order)


def _all_ids(value):
    found = set()
    _walk_ids(value, found)
    return found


def _walk_ids(value, found):
    if isinstance(value, dict):
        key = value.get('id')
        if isinstance(key, str):
            found.add(key)
        for child in value.values():
            _walk_ids(child, found)
    elif isinstance(value, list):
        for child in value:
            _walk_ids(child, found)


def _expression_ids(value, found=None):
    result = set() if found is None else found
    if isinstance(value, dict):
        key = value.get('expressionId')
        if isinstance(key, str) and key:
            result.add(key)
        for child in value.values():
            _expression_ids(child, result)
    elif isinstance(value, list):
        for child in value:
            _expression_ids(child, result)
    return result


def _asset(raw, mime):
    require(0 < len(raw) <= MAX_ASSET_BYTES, '单张例图超过 749 KiB 上限')
    digest = hashlib.sha256(raw).hexdigest()
    path = 'previews/' + digest + '.' + _EXT[mime]
    return dict(path=path, type=mime, size=len(raw), sha256=digest,
                data=base64.b64encode(raw).decode('ascii'))


def _data_url_parts(value):
    match = _DATA_URL.fullmatch(value) if isinstance(value, str) else None
    require(match, '角色参考图须为 PNG、JPEG 或 WebP 内嵌图片')
    try:
        raw = base64.b64decode(match.group(2), validate=True)
    except (ValueError, binascii.Error):
        require(False, '角色参考图编码无效')
    return match.group(1), raw


def _preview_layers(value, path=()):
    if isinstance(value, dict):
        label = list(path)
        title = value.get('title')
        if isinstance(title, str) and title.strip():
            label.append(title.strip()[:120])
        if isinstance(value.get('previews'), list):
            yield value, ' · '.join(label) or '角色例图'
        for key, child in value.items():
            if key != 'previews':
                yield from _preview_layers(child, label)
    elif isinstance(value, list):
        for child in value:
            yield from _preview_layers(child, path)


def _add_missing(rows, kind, label, reason):
    label = str(label or '').strip()[:256] or '未命名资源'
    reason = str(reason or '').strip()[:256] or '资源不可用'
    if not any(row.get('kind') == kind and row.get('label') == label for row in rows):
        rows.append(dict(kind=kind, label=label, reason=reason))


def _embed_inline_previews(root, assets):
    for layer, label in list(_preview_layers(root)):
        for index, photo in enumerate(layer['previews']):
            require(isinstance(photo, dict), '角色例图格式无效')
            if isinstance(photo.get('image'), str):
                mime, raw = _data_url_parts(photo['image'])
                payload = _asset(raw, mime)
                assets[payload['path']] = payload
                updated = {key: value for key, value in photo.items() if key != 'image'}
                updated['asset'] = payload['path']
                layer['previews'][index] = updated
            elif 'ref' not in photo and 'workRef' not in photo:
                require(False, '角色例图缺少来源：' + label)


def _build_package(doc, actor):
    missing = []
    pack = dict(format=FORMAT, version=VERSION, character=copy.deepcopy(actor),
                sharedWardrobe=[], expressions=[], assets=[], missing=missing, dependencies={})

    links = actor.get('sharedWardrobe', {}).get('links', []) if isinstance(actor.get('sharedWardrobe'), dict) else []
    wanted = [link.get('setId') for link in links if isinstance(link, dict) and isinstance(link.get('setId'), str)]
    default = actor.get('defaultChoice', {}).get('look', {})
    if default.get('scope') == 'shared' and default['setId'] not in wanted:
        copies = actor.get('sharedWardrobe', {}).get('sets', [])
        if not any(item['id'] == default['setId'] for item in copies):
            wanted.append(default['setId'])
    public_sets = doc.get('sharedWardrobe', {}).get('sets', []) if isinstance(doc.get('sharedWardrobe'), dict) else []
    public_by_id = {item['id']: item for item in public_sets}
    for set_id in wanted:
        if set_id in public_by_id:
            pack['sharedWardrobe'].append(copy.deepcopy(public_by_id[set_id]))
        else:
            _add_missing(missing, 'publicWardrobe', set_id, '关联公共服装款不在当前库')

    expressions = doc.get('expressions', [])
    expression_by_id = {item['id']: item for item in expressions}
    referenced = _expression_ids(actor)
    for shared in pack['sharedWardrobe']:
        _expression_ids(shared, referenced)
    for expression_id in referenced:
        if expression_id in expression_by_id:
            pack['expressions'].append(copy.deepcopy(expression_by_id[expression_id]))
        else:
            _add_missing(missing, 'expression', expression_id, '关联表情不在当前库')

    forms = []
    for form_id in actor.get('formIds', []):
        target = find_character(doc, form_id)
        forms.append(dict(id=form_id, title=target.get('title', '') if target else '', available=bool(target)))
        if not target:
            _add_missing(missing, 'form', form_id, '关联形态不在当前角色库')
    pack['dependencies'] = dict(
        forms=forms,
        loras=copy.deepcopy(actor.get('loraLinks', [])),
        publicSets=[dict(id=item['id'], title=item['title']) for item in pack['sharedWardrobe']],
        expressions=[dict(id=item['id'], title=item['title']) for item in pack['expressions']],
    )
    require(len(missing) <= MAX_MISSING, '角色包缺失清单超过 1000 条上限')

    assets = {}
    _embed_inline_previews(pack['character'], assets)
    for shared in pack['sharedWardrobe']:
        _embed_inline_previews(shared, assets)
    require(len(assets) <= MAX_ASSET_COUNT, '角色包例图数量超过上限')
    pack['assets'] = [assets[path] for path in sorted(assets)]
    return pack


def export_package(store, payload):
    key = ident(payload.get('id'))
    with store.db() as con:
        head, doc = store.read(con)
        if 'rev' in payload:
            expected = payload['rev']
            require(type(expected) is int and expected == head,
                    '工程已由其他窗口更新，请重新导出角色包', 'conflict')
        actor = find_character(doc, key)
        require(actor, '角色不存在或已移除', 'not_found')
        return _build_package(doc, actor)


def _clean_missing(value):
    require(isinstance(value, list) and len(value) <= MAX_MISSING, '角色包缺失清单无效')
    rows = []
    for item in value:
        require(isinstance(item, dict) and set(item) <= {'kind', 'label', 'reason'},
                '角色包缺失清单格式无效')
        kind = text(item.get('kind', 'resource'), 32).strip()
        label = text(item.get('label', ''), 256).strip()
        reason = text(item.get('reason', ''), 256).strip()
        require(kind and label, '角色包缺失清单缺少资源说明')
        _add_missing(rows, kind, label, reason or '资源不可用')
    return rows


def _decode_assets(value):
    require(isinstance(value, list) and len(value) <= MAX_ASSET_COUNT, '角色包例图数量超过上限')
    result = {}
    for item in value:
        require(isinstance(item, dict) and set(item) == _ASSET_KEYS, '角色包例图资源格式无效')
        path = text(item['path'], 128)
        match = _ASSET_PATH.fullmatch(path)
        require(match, '角色包例图路径无效')
        digest, extension = match.groups()
        mime = _MIME[extension]
        require(item['type'] == mime and item['sha256'] == digest, '角色包例图类型或摘要无效')
        size = item['size']
        require(type(size) is int and 0 < size <= MAX_ASSET_BYTES, '角色包例图大小无效')
        encoded = text(item['data'], 1_100_000, '角色包例图数据无效')
        require(len(encoded) <= ((size + 2) // 3) * 4 and _BASE64.fullmatch(encoded),
                '角色包例图编码无效')
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            require(False, '角色包例图编码无效')
        require(len(raw) == size and hashlib.sha256(raw).hexdigest() == digest,
                '角色包例图校验失败')
        require(path not in result, '角色包例图路径重复')
        data_url = 'data:' + mime + ';base64,' + encoded
        validate_image(data_url)
        result[path] = data_url
    return result


def _materialize(value, assets, allow_asset=False):
    if isinstance(value, dict):
        if 'asset' in value:
            require(allow_asset, '角色包资源引用位置无效')
            require('image' not in value and 'ref' not in value and 'workRef' not in value,
                    '角色包例图来源不能重复')
            source = value.get('asset')
            require(isinstance(source, str) and source in assets, '角色包引用了不存在的例图')
            updated = {key: child for key, child in value.items() if key != 'asset'}
            updated['image'] = assets[source]
            return updated
        return {key: _materialize(child, assets, key == 'previews')
                for key, child in value.items()}
    if isinstance(value, list):
        return [_materialize(child, assets, allow_asset) for child in value]
    return value


def _strip_external_previews(value, missing, path=()):
    if isinstance(value, dict):
        label = list(path)
        title = value.get('title')
        if isinstance(title, str) and title.strip():
            label.append(title.strip()[:120])
        if isinstance(value.get('previews'), list):
            kept = []
            for index, photo in enumerate(value['previews']):
                if isinstance(photo, dict) and 'image' not in photo and (
                        'ref' in photo or 'workRef' in photo):
                    _add_missing(missing, 'preview',
                                 ' · '.join(label) + ' · 例图 ' + str(index + 1),
                                 '例图未嵌入角色包')
                    continue
                kept.append(photo)
            value['previews'] = kept
        for key, child in value.items():
            if key != 'previews':
                _strip_external_previews(child, missing, label)
    elif isinstance(value, list):
        for child in value:
            _strip_external_previews(child, missing, path)


def _preview_ids(value, found=None):
    result = set() if found is None else found
    if isinstance(value, dict):
        previews = value.get('previews')
        if isinstance(previews, list):
            result.update(item['id'] for item in previews
                          if isinstance(item, dict) and isinstance(item.get('id'), str))
        for key, child in value.items():
            if key != 'previews':
                _preview_ids(child, result)
    elif isinstance(value, list):
        for child in value:
            _preview_ids(child, result)
    return result


def _clear_missing_preset_preview(character, shared_sets):
    wardrobe = character.get('wardrobe')
    preset = wardrobe.get('preset') if isinstance(wardrobe, dict) else None
    if isinstance(preset, dict) and 'previewId' in preset:
        if preset['previewId'] not in _preview_ids(wardrobe):
            preset.pop('previewId', None)
    choice = character.get('defaultChoice')
    look = choice.get('look') if isinstance(choice, dict) else None
    if isinstance(look, dict) and isinstance(look.get('previewId'), str):
        source = [shared_sets, character.get('sharedWardrobe')] if look.get('scope') == 'shared' else wardrobe
        if look['previewId'] not in _preview_ids(source):
            look.pop('previewId')


def _package_expressions(value):
    require(isinstance(value, list) and len(value) <= 500, '角色包表情数量超过上限')
    result = []
    ids, names = set(), set()
    for item in value:
        require(isinstance(item, dict), '角色包表情格式无效')
        key = ident(item.get('id'))
        title = text(item.get('title'), 256).strip()
        require(title, '角色包表情名称不能为空')
        body = text(item.get('text'), message='表情提示词最多 32000 字')
        require(body.strip(), '角色包表情提示词不能为空')
        require(key not in ids and title.lower() not in names, '角色包表情编号或名称重复')
        ids.add(key)
        names.add(title.lower())
        result.append(dict(id=key, title=title, text=body))
    return result


def _unique_expression_title(base, used):
    candidate = base[:256]
    if candidate.lower() not in used:
        return candidate
    for number in range(1, 10000):
        suffix = '（导入' + ((' ' + str(number)) if number > 1 else '') + '）'
        candidate = base[:256 - len(suffix)] + suffix
        if candidate.lower() not in used:
            return candidate
    raise RuntimeError('unable to allocate an expression title')


def _remap(value, local, public, expressions):
    if isinstance(value, dict):
        result = {}
        for key, child in value.items():
            if key == 'id' and isinstance(child, str):
                result[key] = local.get(child, child)
            elif key in ('setId', 'styleId', 'viewId', 'previewId') and isinstance(child, str):
                result[key] = local.get(child, public.get(child, child))
            elif key == 'expressionId' and isinstance(child, str) and child:
                result[key] = expressions.get(child, child)
            else:
                result[key] = _remap(child, local, public, expressions)
        return result
    if isinstance(value, list):
        return [_remap(child, local, public, expressions) for child in value]
    return value


def _dedupe_missing(rows):
    result, seen = [], set()
    for row in rows:
        key = (row['kind'], row['label'])
        if key not in seen:
            seen.add(key)
            result.append(row)
    return result


def _prepare_import(doc, package):
    require(isinstance(package, dict) and set(package) <= _TOP_KEYS, '角色包包含未知字段')
    require(package.get('format') == FORMAT and type(package.get('version')) is int
            and package.get('version') == VERSION, '角色包版本不受支持')
    require(len(encode(package).encode()) <= MAX_PACKAGE_BYTES, '角色包超过 12 MiB 上限')
    require(isinstance(package.get('character'), dict), '角色包缺少角色资料')
    require(isinstance(package.get('sharedWardrobe', []), list), '角色包公共服装格式无效')
    require(isinstance(package.get('dependencies', {}), dict), '角色包关联信息格式无效')
    require(len(encode(package.get('dependencies', {})).encode()) <= 256 * 1024,
            '角色包关联信息过大')

    missing = _clean_missing(package.get('missing', []))
    warnings = []
    assets = _decode_assets(package.get('assets', []))
    character = _materialize(package['character'], assets)
    shared_sets = _materialize(package.get('sharedWardrobe', []), assets, allow_asset=False)
    require(len(shared_sets) <= 3000, '角色包公共服装款超过上限')
    expressions = _package_expressions(package.get('expressions', []))
    _strip_external_previews(character, missing)
    for item in shared_sets:
        _strip_external_previews(item, missing)
    _clear_missing_preset_preview(character, shared_sets)

    source_id = ident(character.get('id'))
    source_title = text(character.get('title'), 256).strip()
    require(source_title, '角色包缺少角色名称')
    raw_forms = character.get('formIds', [])
    require(isinstance(raw_forms, list) and len(raw_forms) < 3000, '请检查关联形态')
    seen_forms = set()
    for form_id in raw_forms:
        reference = ident(form_id)
        require(reference != source_id, '不能关联角色自身')
        require(reference not in seen_forms, '关联形态重复')
        seen_forms.add(reference)

    used = _all_ids(doc)
    package_ids = set()
    ordered_package_ids = []
    _collect_ids(character, package_ids, ordered_package_ids)
    for item in shared_sets:
        _collect_ids(item, package_ids, ordered_package_ids)
    for item in expressions:
        _collect_ids(item, package_ids, ordered_package_ids)

    destination_characters = {item['id']: item for item in doc.get('characters', [])}
    if 'formIds' in character:
        forms = []
        for form_id in character['formIds']:
            if form_id in destination_characters:
                forms.append(form_id)
            else:
                _add_missing(missing, 'form', str(form_id), '关联形态不在当前角色库')
        character['formIds'] = forms

    destination_expressions = doc.get('expressions', [])
    expression_map = {}
    added_expressions = []
    used_titles = {item['title'].strip().lower() for item in destination_expressions}
    for expression in expressions:
        same = next((item for item in destination_expressions
                     if item['title'].strip().lower() == expression['title'].lower()
                     and item['text'] == expression['text']), None)
        if same:
            expression_map[expression['id']] = same['id']
            continue
        title = _unique_expression_title(expression['title'], used_titles)
        if title != expression['title']:
            warnings.append(dict(kind='expression', label=expression['title'],
                                 reason='同名表情已存在，导入为「' + title + '」'))
        new_id = _fresh_id(used)
        updated = copy.deepcopy(expression)
        updated.update(id=new_id, title=title)
        added_expressions.append(updated)
        expression_map[expression['id']] = new_id
        used_titles.add(title.lower())

    actor_ids = set()
    actor_order = []
    _collect_ids(character, actor_ids, actor_order)
    actor_map = {old: _fresh_id(used) for old in actor_order}
    public_ids = set()
    public_order = []
    for item in shared_sets:
        _collect_ids(item, public_ids, public_order)
    public_map = {old: _fresh_id(used) for old in public_order}

    destination_public = {item['id'] for item in
                          (doc.get('sharedWardrobe', {}).get('sets', [])
                           if isinstance(doc.get('sharedWardrobe'), dict) else [])}
    if isinstance(character.get('sharedWardrobe'), dict) and isinstance(
            character['sharedWardrobe'].get('links'), list):
        links = []
        for link in character['sharedWardrobe']['links']:
            set_id = link.get('setId') if isinstance(link, dict) else None
            if isinstance(link, dict) and (set_id in public_map or set_id in destination_public):
                links.append(link)
            else:
                _add_missing(missing, 'publicWardrobe', str(set_id or '未指定'),
                             '关联公共服装款不在角色包或当前库')
        character['sharedWardrobe']['links'] = links

    referenced_expressions = _expression_ids(character)
    for item in shared_sets:
        _expression_ids(item, referenced_expressions)
    for expression_id in referenced_expressions:
        if expression_id not in expression_map and expression_id not in {
                item['id'] for item in destination_expressions}:
            _add_missing(missing, 'expression', expression_id, '关联表情不在角色包或当前库')

    new_character = _remap(character, actor_map, public_map, expression_map)
    new_character['id'] = actor_map[source_id]
    new_shared = [_remap(item, public_map, {}, expression_map) for item in shared_sets]
    new_expressions = added_expressions

    candidate = dict(doc)
    candidate['characters'] = [*doc.get('characters', []), new_character]
    if new_shared:
        current_library = doc.get('sharedWardrobe', {})
        if not isinstance(current_library, dict):
            current_library = {}
        candidate['sharedWardrobe'] = {
            **current_library,
            'sets': [*current_library.get('sets', []), *new_shared],
        }
    if new_expressions:
        candidate['expressions'] = [*doc.get('expressions', []), *new_expressions]
    validate(candidate, doc)

    missing = _dedupe_missing(missing)
    loras = new_character.get('loraLinks', [])
    if loras:
        warnings.append(dict(kind='lora', label=str(len(loras)) + ' 条关联 LoRA',
                             reason='导入保存关联引用，模型文件请在当前运行端核对'))
    report = dict(
        format=FORMAT,
        version=VERSION,
        source=dict(id=source_id, title=source_title),
        character=dict(title=new_character['title']),
        additions=dict(
            characters=1,
            privateSets=len((new_character.get('wardrobe') or {}).get('sets', []))
            if isinstance(new_character.get('wardrobe'), dict) else 0,
            sharedCopies=len((new_character.get('sharedWardrobe') or {}).get('sets', []))
            if isinstance(new_character.get('sharedWardrobe'), dict) else 0,
            publicSets=len(new_shared),
            expressions=len(new_expressions),
            previews=sum(len(layer.get('previews', [])) for layer, _ in _preview_layers(new_character))
            + sum(len(layer.get('previews', [])) for item in new_shared for layer, _ in _preview_layers(item)),
            loraLinks=len(loras),
        ),
        missing=missing,
        warnings=warnings,
    )
    return dict(doc=candidate, character=new_character, sharedWardrobe=new_shared,
                expressions=new_expressions, report=report)


def import_package(store, payload):
    require(set(payload) <= {'package', 'rev', 'confirm'}, '角色包导入参数无效')
    package = payload.get('package')
    expected = payload.get('rev')
    confirm = payload.get('confirm', False)
    require(type(expected) is int, '缺少当前工程版本')
    require(type(confirm) is bool, '请确认是否导入角色包')
    with store.db() as con:
        head, doc = store.read(con)
        require(expected == head, '工程已由其他窗口更新，请重新选择角色包', 'conflict')
        result = _prepare_import(doc, package)
        if not confirm:
            return dict(rev=head, report=result['report'])
        title = '导入角色包 · ' + result['character']['title']
        revision = store._insert(con, result['doc'], head, title[:128])
        return dict(rev=revision, character=result['character'],
                    sharedWardrobe=result['sharedWardrobe'],
                    expressions=result['expressions'], report=result['report'])
