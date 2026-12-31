"""本机提示词库。沿用各来源的身份和收藏，例图只保存去元数据的预览。"""
from __future__ import annotations

import base64
import hashlib
import json
import secrets
from itertools import chain
from urllib.parse import urlencode

from agentbridge import plugins, registry
from agentbridge.output import CliError
from agentbridge.services import presets, run_api
from .intake_core import api, contribution, resources
from .intake_core.api_catalog import _prompt_image_url
from .intake_core.inspect_media import _string
from .intake_core.lib_dedupe import _prompt_key


def _key(*parts):
    return json.dumps(list(map(str, parts)), ensure_ascii=False, separators=(',', ':'))


def _optional(provider, capability, payload):
    try:
        return plugins.call_capability(capability, payload, plugin=provider)['result']
    except CliError as exc:
        if exc.code != 'capability_not_found':
            raise
        return None


def _favorites(kind):
    offset = 0
    keys = set()
    while True:
        page = _optional('annotations', 'annotations.query', dict(type=kind, favorite=True, offset=offset, limit=100))
        if not page or not page['items']:
            break
        keys.update(item['id'] for item in page['items'])
        offset += len(page['items'])
        if offset >= page['total']:
            break
    return keys


def _legacy(index, q, library, favorites, warnings):
    state = api.state_dir()
    settings, _ = api.load_settings(state)
    vault = api.vault_or_none(None, settings)
    load = api.libs.load_registry if vault else api.libs.load_registry_lenient
    for lib in load(api.registry_path(state), vault):
        if lib['type'] != 'prompt-json' or not lib.get('enabled', True) or (library and lib['id'] != library):
            continue
        try:
            entries = api.read_prompt_entries(lib, with_image_url=False)
        except CliError as exc:
            if exc.code != 'bad_json':
                raise
            warnings.append(f"{lib['name']} 的旧版 JSON 无法读取，请检查库文件。")
            continue
        # Keep explicitly bookmarked legacy records addressable even after indexing.
        archived = index.archived_prompt_keys(lib['id']) if entries and favorites is None else set()
        for entry in entries:
            if archived and _prompt_key(entry['p']) in archived:
                continue
            if not entry['p'] or q and q not in (entry['p'] + '\n' + entry['n']).casefold():
                continue
            key = _key(lib['id'], api.prompt_key(entry))
            if favorites is None or key in favorites:
                yield dict(type='prompt', key=key, label=entry['n'] or lib['name'], p=entry['p'], n='',
                           image=entry.get('image'), library=lib)


def _saved_presets(q):
    stars = _favorites('preset')
    if not stars:
        return
    for name, item in presets.export_presets('prompt')['presets'].items():
        key = _key(item.get('workflow') or '', name)
        p, n = item.get('positive') or '', item.get('negative') or ''
        if key in stars and p and (not q or q in ' '.join((name, p, n)).casefold()):
            yield dict(type='preset', key=key, label=name, p=p, n=n)


def _page(payload, index, offset, limit):
    scope = resources.index_scope(index.database)
    q = _string(payload.get('q', ''), 256)
    library = _string(payload.get('lib', ''), 256)
    starred = payload.get('favorite') is True
    ids = None
    if starred:
        ids = [int(key) for owner, key in map(json.loads, _favorites('asset'))
               if owner == scope and key.isascii() and key.isdigit() and len(key) <= 19]
    rows, total = index.prompt_page(q, library, ids, offset, limit)
    for row in rows:
        row.update(type='asset', key=_key(scope, row['id']), label='资源 #' + str(row['id']))
        image = row.pop('example_image')
        if row.pop('preview'):
            row['image_url'] = '/api/intake/assets/preview?' + urlencode(dict(id=row['id'], scope=scope))
        elif image:
            ref = json.loads(image)
            if ref['scope'] == scope:
                row['image_url'] = '/api/intake/assets/preview?' + urlencode(dict(ref, size=320))
    if not library:
        # The extractor owns its favorites. Read just the slice intersecting this page.
        source = _optional('extractor', 'prompt.favorites', dict(q=q, offset=max(0, offset-total),
                                                                 limit=max(1, limit-len(rows))))
        if source:
            for item in source['items'][:limit-len(rows)]:
                rows.append(dict(type='extractor', key=_key(item['library_id'], item['id']),
                                 label=item['library_name'], p=item['text'], n=''))
            total += source['total']
    warnings = []
    other = _legacy(index, q.casefold(), library, _favorites('prompt') if starred else None, warnings)
    for item in chain(other, () if library else _saved_presets(q.casefold())):
        if offset <= total < offset + limit:
            if item['type'] == 'prompt':
                item['image_url'] = _prompt_image_url(item.pop('library'), item.pop('image'))
            rows.append(item)
        total += 1
    return dict(items=rows, total=total, scope=scope, warnings=warnings)


def search(payload):
    offset = resources._number(payload.get('offset', 0))
    limit = resources._number(payload.get('limit', 24))
    if offset < 0 or not 1 <= limit <= 48:
        raise CliError('bad_param', '分页参数无效。')
    return _page(payload, resources.open_index(), offset, limit)


def draw(payload):
    index = resources.open_index()
    first = _page(payload, index, 0, 1)
    if not first['total']:
        raise CliError('not_found', '筛选范围内没有提示词。' + ' '.join(first['warnings']))
    offset = secrets.randbelow(first['total'])
    result = _page(payload, index, offset, 1) if offset else first
    if not result['items']:
        raise CliError('stale', '词库已变化，请重新抽取。')
    return result


def _ref(item):
    kind = item.get('type')
    if kind not in ('asset', 'prompt', 'preset', 'extractor'):
        raise CliError('bad_param', '未知提示词来源。')
    return hashlib.sha256(_key(kind, _string(item.get('key'), 2048)).encode()).hexdigest()


def cards(query, body):
    result = draw(body) if body.get('random') is True else search(body)
    index = resources.open_index()
    resources._check_scope(index, result)
    examples = index.prompt_examples([_ref(item) for item in result['items']])
    for row in result['items']:
        preview = examples.get(_ref(row))
        if preview:
            row['image_url'] = 'data:image/webp;base64,' + base64.b64encode(preview).decode('ascii')
    return result


def example(query, body):
    index = resources.open_index()
    resources._check_scope(index, {'scope': body.get('scope')})
    ref = _ref(body)
    try:
        parts = json.loads(body['key'])
    except (ValueError, RecursionError):
        parts = None
    if (not isinstance(parts, list) or len(parts) != 2 or not all(isinstance(x, str) for x in parts)
            or not parts[1] or _key(*parts) != body['key']):
        raise CliError('bad_param', '请重新选择提示词。')
    if body['type'] == 'asset':
        resources._check_scope(index, {'scope': parts[0]})
        if not resources.read_item(index, parts[1]).get('prompt'):
            raise CliError('not_found', '资源中没有提示词。')
    _, thumb, _ = contribution._media(body.get('image_b64'), False)
    index.set_prompt_example(ref, thumb)
    return {'preview': base64.b64encode(thumb).decode('ascii')}


def rerun(payload):
    workflow = _string(payload.get('workflow'), 128)
    positive = _string(payload.get('p'))
    negative = _string(payload.get('n', ''))
    if not positive or not workflow or payload.get('confirm') is not True:
        raise CliError('bad_param', '请选择工作流并确认重跑提示词。')
    target = run_api.submission_target()
    spec = registry.get(workflow)
    fields = {f['key'] for f in spec['fields']}
    slot = spec.get('prompt_slot')
    neg = spec.get('negative_slot') or 'negative'
    if slot not in fields or negative and (neg not in fields or neg == slot):
        raise CliError('bad_param', '工作流缺少对应的提示词字段，请更换工作流。')
    params = {slot: positive}
    if neg in fields and neg != slot:
        params[neg] = negative
    result = run_api.submit(workflow, params, validate=True, expected_target=target, require_receipt=True)
    return dict(prompt_id=result['prompt_id'], workflow=workflow)


def register(ctx, local, scoped):
    routes = {'cards': cards, 'example': example,
              'save': lambda query, body: contribution.contribute(body, manual=True),
              'rerun': lambda query, body: rerun(body)}
    for name, fn in routes.items():
        ctx.register_route('POST', '/api/intake/prompts/' + name, local(fn))
    for name, title, fn in [('search', '检索提示词库', search), ('random', '随机抽取提示词', draw),
                            ('rerun', '按工作流重跑提示词', rerun)]:
        ctx.register_capability('prompt.library.' + name, scoped(fn), title=title, scope='local', admin_only=True,
                                kind='action' if name == 'rerun' else 'source', public=lambda data: data)
