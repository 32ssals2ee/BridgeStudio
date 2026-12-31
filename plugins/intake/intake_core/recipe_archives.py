"""从已启用库和本机授权的可选插件读取旧配方，保留原始档案。"""
import hashlib
import json
import re
from pathlib import Path

from . import api, lib_styles, metadata, thumbs
from .api_export import _read_limited
from .errors import CliError, HAS_FRAMEWORK, resolve_within
from .importer import _resolve_image


def _label(value):
    # 旧来源可能是原图绝对路径，也可能嵌在自动生成的标题中。
    return re.sub(r'(?i)(?:file:|\b[a-z]:[\\/]|\\\\|(?<!\S)/)[^·\r\n]*', '…', value)


def _sample(relative, sha1, root, roots):
    # 只在有旧摘要可核对时才允许从别的已启用库补图。
    ref = Path(relative)
    if not ref.anchor and '..' not in ref.parts and '\0' not in relative and ref.suffix.lower()[1:] in api.IMAGE_TYPES:
        path = _resolve_image(root, relative, roots if sha1 else [])
        if path and path.stat().st_nlink == 1:
            raw = _read_limited(path)
            actual = hashlib.sha1(raw).hexdigest()
            if (not sha1 or actual == sha1) and (metadata.sniff_ext(raw) or raw.startswith((b'GIF8', b'BM'))):
                lib_styles._remember_style_image(actual, path)
                return hashlib.sha256(raw).hexdigest(), actual
    return '', sha1


def _image(state, info, index_entry, root, roots):
    linked = info['asset_sha256']
    if linked:
        return linked, '/api/intake/thumb?h=' + linked, {}
    relative, sha1 = info['image'], info['image_sha1']
    if not relative and isinstance(index_entry, dict):
        relative = str(index_entry.get('image') or '')
        sha1 = str(index_entry.get('sha1') or '').lower()
    if not relative and not sha1:
        return '', '', {}
    if not re.fullmatch('[0-9a-f]{40}', sha1):
        sha1 = ''
    try:
        digest, sha1 = _sample(relative, sha1, root, roots)
        if digest:
            return digest, thumbs.thumb_url(sha1, ''), {'image_sha1': sha1}
    except (CliError, OSError):
        # 外盘断开、原图超限或已更换时，仍保留档案和已有的独立缩略图。
        digest = ''
    url = thumbs.thumb_url(sha1, '') if sha1 and thumbs.thumb_path(state, sha1).is_file() else ''
    return digest, url, {'image_sha1': sha1, 'image_status': 'unavailable'}


def _archive(info, library, name, digest, url, image):
    title = _label(info['title'])
    aliases = [title]
    if info['alias']:
        aliases.append(_label(info['alias']))
    source = dict(type='intake-style', library_id=library['id'], file=name,
                  library_name=_label(library.get('name') or library['id']),
                  source=_label(info['source']), aliases=aliases, author=_label(info['author']),
                  note=_label(info['note']), pinned=info['pinned'], src_sha1=info['src_sha1'],
                  asset_sha256=digest, **image)
    # 旧未启用节已经丢失组位置，绝不按同名行或关联图推断。完整档案独立于兼容视图。
    groups = info.get('archive_groups')
    if groups is None:
        groups = list(info['groups'])
        if info['inactive']:
            groups.append(dict(stage='unknown', loras=info['inactive']))
    if info['archive_status'] != 'legacy':
        source.update(archive_status=info['archive_status'], archive_version=info['archive_version'])
    stack = []
    for group in groups:
        rows = [dict(row) for row in group['loras']]
        entry = dict(group, loras=rows)
        for fields in (entry, *rows):
            for key, value in fields.items():
                if isinstance(value, str):
                    fields[key] = _label(value)
        stack.append(entry)
    sampler = dict(info['sampler'])
    if info['seed_text']:
        sampler['seed_text'] = info['seed_text']
    snapshot = dict(model=_label(info['model']), groups=stack, sampler=sampler, trigger=info['trigger'],
                    positive=info['positive'], negative=info['negative'])
    for field in ('model_version', 'style_words', 'artist'):
        if field in info:
            snapshot[field] = _label(info[field])
    key = json.dumps([library['id'], name], ensure_ascii=False, separators=(',', ':'))
    return dict(key=key, title=title, snapshot=snapshot, source=source, favorite=info['pinned'],
                asset_sha256=digest, thumb_url=url)


def _workflow(item):
    params = item['params']
    rows = [dict(name=row['name'], active=row['active'], model_weight=row['strength'],
                 clip_weight=row['clipStrength']) for row in item['lora']]
    snapshot = dict(item, model=params.get('model', ''), positive=params.get('positive', ''),
                    negative=params.get('negative', ''), groups=[dict(stage='unknown', loras=rows)] if rows else [])
    source = dict(type='style', name=item['name'], workflow=item['workflow'], chain=item['chain'])
    key = json.dumps([item['name']], ensure_ascii=False, separators=(',', ':'))
    return dict(key=key, title=item['name'], snapshot=snapshot, source=source, favorite=False,
                asset_sha256='', thumb_url='')


def _local_admin():
    if not HAS_FRAMEWORK or api.standalone_mode() or '.' not in __package__:
        return False
    from agentbridge import plugins

    return plugins.is_local_admin_context()


def asset_favorites(scope) -> set[int] | None:
    """缺少标记插件时保留上次同步的收藏。只接收当前范围内的有效旧资源 ID。"""
    if not _local_admin():
        return None
    from agentbridge import plugins
    from ..prompt_cards import _favorites

    if not any(p['plugin'] == 'annotations' for p in plugins.capability_providers('annotations.query')):
        return None
    found = set()
    for key in _favorites('asset'):
        try:
            parts = json.loads(key)
        except (ValueError, TypeError, RecursionError):
            continue
        if (isinstance(parts, list) and len(parts) == 2 and parts[0] == scope and isinstance(parts[1], str)
                and re.fullmatch('[1-9][0-9]{0,18}', parts[1]) and int(parts[1]) < 2**63):
            found.add(int(parts[1]))
    return found


def _optional_sources(entries):
    if not _local_admin():
        return
    from ..prompt_cards import _optional

    styles = _optional('style', 'style.snapshots', {})
    if styles:
        paths = api._HOST_PATHS.get()
        if paths and styles.get('instance_id') != paths.instance_id:
            raise CliError('asset_conflict', '当前工作流实例已切换，请刷新后同步。')
        entries.extend(_workflow(item) for item in styles['items'] if 'error' not in item)
    for start in range(0, len(entries), 100):
        batch = {entry['key']: entry for entry in entries[start:start + 100] if len(entry['key']) <= 2048}
        keys = [dict(type=row['source']['type'], id=key) for key, row in batch.items()]
        result = _optional('annotations', 'annotations.query', {'keys': keys})
        if result is None:
            break
        for note in result['items']:
            entry = batch[note['id']]
            entry['favorite'] |= note['favorite']
            entry['source']['annotation'] = {k: note[k] for k in ('note', 'tags', 'color') if k in note}


def collect(state, settings):
    """仅首次建索引和显式同步时调用，一次扫描读取各库中的 Markdown。"""
    state = Path(state)
    vault = api.vault_or_none(None, settings)
    loader = api.libs.load_registry if vault else api.libs.load_registry_lenient
    try:
        registry = loader(api.registry_path(state), vault)
    except CliError as error:
        raise CliError(error.code, '无法读取画风库登记信息。') from None
    libraries = [lib for lib in registry if lib.get('type') == 'style-md' and lib.get('id')
                 and lib.get('enabled') is not False and (vault or lib.get('external'))]
    roots = [Path(lib['path']).resolve() for lib in libraries]
    fallback = lib_styles.load_style_index(state)
    entries = []
    for lib, root in zip(libraries, roots):
        for path in sorted(root.glob('*.md')):
            if path.name in lib_styles.SKIP_MD or resolve_within(root, path) != path or not path.is_file():
                continue
            try:
                if path.stat().st_nlink != 1:
                    continue
                info = lib_styles._cached_md_info(path)
            except OSError:
                raise CliError('not_found', '读取旧画风档案失败，请检查库是否在线。') from None
            image = _image(state, info, fallback.get(path.name), root, roots)
            entries.append(_archive(info, lib, path.name, *image))
    _optional_sources(entries)
    return entries
