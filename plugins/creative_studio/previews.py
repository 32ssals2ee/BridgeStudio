"""Resolve only saved library entries. The same plan is rebuilt at confirmation."""
from agentbridge import plugins, registry, sqlite_util
from agentbridge.output import CliError
from agentbridge.services import batch_ledger, batch_snapshot, lora, preview_files, preview_jobs, run_api, work_index
from .jobs import negative_target
from .workspace import VARIANT_KEYS, ident, require, text


_LOOK = ('setId', 'styleId', 'viewId')
_MANAGE = ('pin', 'unpin', 'earlier', 'later', 'remove')


def _recipe(ref):
    require(isinstance(ref, dict) and work_index.reference(ref, 'recipe') == ref
            and all(len(v) <= 256 for v in ref.values()), '请选择带版本的画风配方')
    return ref


def _key(target, destination):
    require(isinstance(target, dict))
    kind = target.get('kind')
    if kind == 'style':
        require(set(target) == {'kind', 'recipe'})
        _recipe(target['recipe'])
    else:
        require(kind in ('character', 'wardrobe'), '仅支持角色、服装和画风配方')
        ident(target.get('actorId'))
        if kind == 'character':
            require(set(target) == {'kind', 'actorId'})
        else:
            require(set(target) == {'kind', 'actorId', 'look'})
            look = target['look']
            require(isinstance(look, dict) and look.keys() <= {*_LOOK, 'scope'} and 'setId' in look)
            for name in _LOOK:
                if name in look:
                    ident(look[name])
            require('scope' not in look or look['scope'] == 'shared')
    return preview_jobs.digest([destination, target])


def _words(*values):
    return ', '.join(value for value in values if value)


def _by_id(rows, key, name='id'):
    return next((row for row in rows if row.get(name) == key), None) if key else None


def _appearance(doc, actor, target):
    """Mirror resolveLook in wardrobe.js against the revision, never a browser-supplied prompt."""
    require(actor and actor.get('oc'), '自动补图请选择原创角色（OC）')
    closet = actor.get('wardrobe', {})
    preset = closet.get('preset', {})
    look = dict(target.get('look', preset))
    if look.get('setId') == preset.get('setId') and look.get('scope') == preset.get('scope'):
        look = {**preset, **look}
    else:
        for key in (*VARIANT_KEYS, 'expressionId'):
            if key in preset:
                look[key] = preset[key]
    look.pop('previewId', None)
    title = [actor['title']]
    layer, local = None, None
    positive = negative = ''
    appearance = {}
    if look:
        shared = look.get('scope') == 'shared'
        owner = actor.get('sharedWardrobe', {}) if shared else closet
        outfit = _by_id(owner.get('sets', []), look['setId'])
        if shared and not outfit:
            link = _by_id(owner.get('links', []), look['setId'], 'setId')
            require(link, '此角色尚未关联该公共服装')
            local = link.get('override')
            outfit = _by_id(doc.get('sharedWardrobe', {}).get('sets', []), look['setId'])
        require(outfit, '所选套装不属于该角色，请重新选择')
        style = _by_id(outfit.get('styles', []), look.get('styleId'))
        view = _by_id(outfit.get('views', []), look.get('viewId'))
        require((not look.get('styleId') or style) and (not look.get('viewId') or view), '变种或视角已移除')
        override = _by_id((style or {}).get('views', []), look.get('viewId'), 'viewId')
        for part in (outfit, style, view, override, local):
            if not part:
                continue
            if part.get('title'):
                title.append(part['title'])
            if part.get('previews'):
                layer = part
            mode = part.get('mode', 'append')
            if mode == 'replace':
                if part is not local or 'positive' in part:
                    positive = ''
                if part is not local or 'negative' in part:
                    negative = ''
            if mode != 'inherit':
                positive = _words(positive, part.get('positive', '').strip())
                negative = _words(negative, part.get('negative', '').strip())
            for key in (*VARIANT_KEYS, 'expressionId'):
                if key in part:
                    appearance[key] = part[key]
    appearance.update(look)
    face = _by_id(doc.get('expressions', []), appearance.get('expressionId'))
    require(not appearance.get('expressionId') or face, '默认表情已移除，请更新展示预设')
    traits = [appearance.get(key) for key in VARIANT_KEYS]
    positive = _words(actor['title'], actor.get('traits'), *traits, positive, (face or {}).get('text'))
    source = dict(target, look=look)
    if target['kind'] == 'character':
        title = title[:1]
    return ' · '.join(title), positive, negative, bool(layer or (target['kind'] == 'character' and actor.get('image'))), source


def _recipes(targets, selected):
    refs = [t['recipe'] for t in targets if t['kind'] == 'style']
    if selected is not None:
        require(not refs, '画风库补图请直接使用目标配方')
        refs.append(_recipe(selected))
    if not refs:
        return {}
    result = plugins.call_capability('recipe.candidates', {'preview_recipes': refs}, plugin='intake')['result']
    items = result['items']
    require([entry['recipe'] for entry in items] == refs, '配方版本已变化，请刷新', 'conflict')
    return {preview_jobs.digest(item['recipe']): item for item in items}


def _slot_stages(fields, graph, variant):
    declared = [field for field in fields if field.get('type') == 'loras']
    if declared:
        return [(field, field['key']) for field in declared]
    models = {str(registry.field_target(f, variant)[0]): f['key'].partition('_')[0]
              for f in fields if f['key'] in ('moss_unet', 'k2_unet')}
    slots = lora._studio_slots(graph)
    return [(field, preview_files.model_stage(graph, str(slot['model'][0]), models))
            for field, slot in zip(lora.studio_fields(graph, variant), slots, strict=True)]


def _map_groups(fields, graph, variant, data, params):
    groups = data.get('groups', [])
    require(not data.get('loras') or groups, '旧画风分组缺少阶段，请先在画风库确认')
    if not groups:
        return {}
    slots = _slot_stages(fields, graph, variant)
    mapped = {}
    for group in groups:
        stage = group.get('stage', '')
        matches = [f for f, name in slots if stage and stage in (f['key'], name)]
        if not matches and len(slots) == 1 and len(groups) == 1:
            field, name = slots[0]
            if name not in ('moss', 'k2', 'krea') or stage in ('', 'main', 'unknown'):
                matches = [field]
        require(len(matches) == 1 and matches[0]['key'] not in mapped,
                '画风分组与当前工作流无法唯一匹配，请核对阶段和采样模式')
        field = matches[0]
        rows = []
        for entry in group['loras']:
            require(all(entry.get(key) is not None for key in ('name', 'active', 'model_weight', 'clip_weight')),
                    '画风缺少 LoRA 开关或权重，请先核对配方')
            active = group.get('active', True) and entry['active']
            require(not (active and field.get('lora_model_only') and entry['clip_weight']),
                    '当前工作流无法使用此画风的 CLIP 权重')
            rows.append(dict(name=entry['name'], strength=entry['model_weight'],
                             clipStrength=entry['clip_weight'], active=active))
        key = field['key']
        mapped[key] = stage
        params[key] = registry.dump_lora_specs(registry.parse_lora_specs(rows))
    params.pop('__studio_words', None)
    return mapped


def _apply_style(entry, fields, graph, variant, params, positive, negative):
    data = entry['snapshot']
    words = _words(*dict.fromkeys(v for v in [data.get('style_words'), data.get('artist')] if v))
    if not words:
        words = data.get('trigger') or data.get('positive') or ''
    mapped = _map_groups(fields, graph, variant, data, params)
    require(words or mapped, '画风配方缺少可用的画风词与分组')
    if any(f['key'] == 'style_words' for f in fields):
        params['style_words'] = words
    elif words and not (positive == words or positive.endswith(', ' + words)):
        require(not positive.lstrip().startswith(('[', '{')), '结构化提示词需要独立的画风词字段')
        positive = _words(positive, words)
    model = data.get('model')
    if model and model.lower() not in ('unknown', '未知', '未识别', '?'):
        loaders = [f for f in fields if registry.field_target(f, variant)[1] in ('ckpt_name', 'unet_name')]
        if len(loaders) == 1:
            params[loaders[0]['key']] = model
        elif loaders:
            require(any(params.get(f['key']) == model for f in loaders), '多阶段底模无法唯一匹配，请先核对创作台')
    negative = _words(negative, data.get('negative'))
    style = dict(name=entry['title'], words=words, groups=data.get('groups', []), mapping=mapped,
                 originals={key: data[key] for key in ('style_words', 'artist', 'trigger', 'positive') if key in data},
                 model=model, model_version=data.get('model_version'))
    return positive, negative, style


class Previews:
    def __init__(self, store):
        self.store = store

    def execute(self, body):
        require(plugins.is_local_admin_context(), '仅限本机管理员操作', 'forbidden')
        action = body.get('action')
        if action == 'metadata':
            return preview_files.metadata(body.get('workRef'), body.get('full') is True)
        if action in _MANAGE:
            with batch_ledger._ledger() as db:
                return preview_jobs.manage(db, action, body.get('workRef'))
        if action == 'retry':
            require(body.get('confirm') is True, '请确认重试')
            return preview_jobs.retry(ident(body.get('job_id')), ident(body.get('operation_id')))
        require(action in ('plan', 'submit', 'list', 'covers'), '请选择补图操作')
        destination = run_api.submission_target()
        targets = body.get('targets', [])
        require(isinstance(targets, list) and len(targets) <= batch_ledger.MAX_BATCH, '每批最多选择 50 项')
        keys = [_key(target, destination) for target in targets]
        if action in ('list', 'covers'):
            with batch_ledger._ledger() as db, sqlite_util.read_tx(db):
                result = dict(albums=preview_jobs.albums(db, keys, covers=action == 'covers'))
                if action == 'list':
                    result['batches'] = preview_jobs.recent(db)
            return result
        require(keys and len(set(keys)) == len(keys), '请选择条目，每个目标限选一次')
        require(body.keys() <= {'action', 'workflow', 'params', 'targets', 'includeMissing', 'includeExisting',
                                'mode', 'recipe', 'rev', 'token', 'operation_id', 'confirm'}, '补图参数无效')
        if action == 'submit':
            operation = ident(body.get('operation_id'))
            require(body.get('confirm') is True, '请确认补图')
            fingerprint = preview_jobs.digest(body)
            previous = preview_jobs.existing(operation, fingerprint)
            if previous:
                return previous
        request, plan = self._plan(body, destination, targets, keys)
        if action == 'plan':
            return plan
        if body.get('token') != plan['token']:
            # A concurrent confirmation can make this very album busy during the recheck.
            previous = preview_jobs.existing(operation, fingerprint)
            if previous:
                return previous
            raise CliError('conflict', '工作流、预览或素材已变化，请重新预览')
        require(request['items'], '当前范围没有待补图条目')
        return preview_jobs.submit(dict(request, operation_id=operation, fingerprint=fingerprint))

    def _plan(self, body, destination, targets, keys):
        missing, existing = body.get('includeMissing', True), body.get('includeExisting', False)
        mode = body.get('mode', 'append')
        require(type(missing) is bool and type(existing) is bool and (missing or existing), '至少选择一种预览范围')
        require(mode in ('append', 'replace'), '请选择追加或替换自动预览')
        params = body.get('params')
        require(isinstance(params, dict) and len(batch_snapshot.encode(params)) <= 8 << 20, '请检查创作台参数')
        workflow = text(body.get('workflow'), 256)
        registry.load_all(refresh=True)
        spec = registry.get(workflow)
        variant = registry.variant_id(spec, params)
        fields = [f for f in spec['fields'] if not f.get('hidden') and registry.field_active(f, variant)]
        params = params.copy()
        for field in fields:
            if registry.field_target(field, variant)[1] == 'batch_size':
                params[field['key']] = 1
        slot = spec.get('prompt_slot')
        require(slot and any(f['key'] == slot and not f.get('virtual') for f in fields), '请选择有正向输入的工作流')
        graph = registry.load_graph(spec, params)
        template = batch_snapshot.template_digest(spec, params, graph)
        negative_field = negative_target(spec, variant)
        recipes = _recipes(targets, body.get('recipe'))
        doc, rev = None, None
        if any(t['kind'] != 'style' for t in targets):
            with self.store.db() as con:
                rev, doc = self.store.read(con)
            require(type(body.get('rev')) is int and body['rev'] == rev, '工程已变化，请重新打开补图', 'conflict')
        with batch_ledger._ledger() as db, sqlite_util.read_tx(db):
            albums = preview_jobs.albums(db, keys)
            versions = [preview_jobs.album_version(db, key) for key in keys]
        items, summaries, skipped = [], [], []
        for target, album, version in zip(targets, albums, versions, strict=True):
            recipe = target.get('recipe', body.get('recipe'))
            entry = recipes[preview_jobs.digest(recipe)] if recipe else None
            args = params.copy()
            if target['kind'] == 'style':
                title, manual, source = entry['title'], entry['hasPreview'], target.copy()
                positive, negative = args.get(slot, '').strip(), ''
            else:
                actor = _by_id(doc['characters'], target['actorId'])
                title, positive, negative, manual, source = _appearance(doc, actor, target)
                source['rev'] = rev
            has_preview = manual or bool(album['images'])
            if album['busy'] or not (existing if has_preview else missing):
                skipped.append(dict(title=title, reason='正在补图' if album['busy'] else '范围外'))
                continue
            style = dict(name='', words=args.get('style_words') or '')
            if entry:
                source['recipe'] = recipe
                positive, negative, style = _apply_style(entry, fields, graph, variant, args, positive, negative)
            require(positive.strip(), '请在创作台填写用于画风展示的正向正文')
            args[slot] = positive
            if negative:
                require(negative_field, '当前工作流缺少可用的反向提示词字段')
                key, node, port = negative_field
                require(isinstance(graph.get(node, {}).get('inputs', {}).get(port), str),
                        '反向提示词输入已变化或已连线，请核对工作流')
                args[key] = negative
            replace = [image['workRef']['work_id'] for image in album['images'] if not image['locked']]
            preview = dict(key=album['key'], title=title, source=source, style=style, mode=mode,
                           before=version, replace=replace if mode == 'replace' else [])
            item = dict(workflow=workflow, params=args, preview=preview)
            if recipe:
                item['recipe'] = recipe
            items.append(item)
            summaries.append(dict(key=album['key'], title=title, source=source, positive=positive,
                                  negative=args.get(negative_field[0], '') if negative_field else '',
                                  existing=has_preview, replacing=len(preview['replace']), style=style['name']))
        require(destination == run_api.submission_target(), '计算实例已变化，请重新预览', 'target_changed')
        request = dict(purpose='preview', target=destination[0], template=template, items=items,
                       destination=preview_jobs.digest(destination))
        require(len(batch_snapshot.encode(request)) <= 16 << 20, '本批内容过大，请减少条目')
        return request, dict(items=summaries, skipped=skipped, token=preview_jobs.digest(request),
                             target=destination[0], workflow=workflow)
