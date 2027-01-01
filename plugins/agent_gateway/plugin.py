"""Bridge Studio Agent v1. The dedicated launcher never dispatches the general CLI."""
from __future__ import annotations

import json
import math
import os
from contextlib import nullcontext
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
if __name__ == '__main__':
    # Keep the wire separate even from prints during provider discovery and shutdown.
    wire = os.fdopen(os.dup(sys.stdout.fileno()), 'wb')
    with open(os.devnull, 'wb') as sink:
        os.dup2(sink.fileno(), sys.stdout.fileno())
        os.dup2(sink.fileno(), sys.stderr.fileno())
    os.chdir(ROOT)
    for var in list(os.environ):
        if var.upper().startswith(('AGENT_BRIDGE_', 'INTAKE_', 'EXTRACTOR_', 'TAG_LIBRARY_', 'PREVIZ_', 'COMFY_', 'ANIMA_MOSS_',
                                   'PYTHON')) or var.upper() in {
                'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'PRESET_DIR', 'USER_DIR', 'NETRC',
                'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE'}:
            del os.environ[var]
    os.environ.update(AGENT_BRIDGE_HOME=str(ROOT), AGENT_BRIDGE_ROOT=str(ROOT), NO_PROXY='*', NETRC=os.devnull)
    sys.path.insert(0, str(ROOT / 'py'))

from agentbridge import plugins
from agentbridge.output import CliError

MAX_INPUT = 256 * 1024
MAX_OUTPUT = 128 * 1024
MAX_BATCH = 32
MAX_LINES = 4096
MAX_TEXT = 32768
MAX_DEPTH = 10
MAX_ITEMS = 256
MAX_NODES = 4096

# Each key is a reviewed (provider, capability) pair. Required inputs end in '!'.
# Mode, allowed inputs, top-level output fields. No registration can grant access.
NOTES = 'type id favorite color tags note translation digest target updated'
PAGE = 'items total offset limit more count next_cursor cursor libraries library_id library_ids include_text'
JOB = 'prompt_id status workflow submitted nodes'
BATCH_SUMMARY = 'operation_id batch_id target status paused finished cancel_requested counts items progress'
BATCH_CALLS = {('batch', 'batch.accept'), ('batch', 'batch.get')}
DRAW_INPUT = 'draft_id! revision! sources strategy engine draw_seed count filters exclude locked scope unique exclusive options'
DRAW_FIELDS = set('''provider id kind version protocol title input output fields key type label supports options
    default min max step required integer value
    strategy strategy_provider strategy_version engine draw_seed count items warnings source_id source_version
    entry_id field text negative position resource resource_id recipe recipe_id scope family_id'''.split())
PANEL_POLICY = {
    'catalog': ('read', 'id offset limit', 'instance items total id revision scope resource_id version confirmed caption'),
    'suggest': ('write', 'instance! id! revision! scope! resource_id! version! suggestion!', 'id revision status'),
}
POLICY = {
    ('creative_studio', 'creative.catalog'): ('read', 'limit offset', 'version count items'),
    ('creative_studio', 'creative.page'): ('read', 'id!', 'version id title positive negative items'),
    ('creative_studio', 'creative.suggest'): ('write', 'id! section! original text!', 'id version status'),
    ('meta', 'system.plugins'): ('read', '', 'plugins'),
    ('status', 'system.status'): ('read', 'full', 'comfy_up output_dir_exists device vram vram_used_gb vram_total_gb vram_free_gb comfy_version queue current_prompt_id counts workflows workflow_count'),
    ('studio', 'studio.overview'): ('read', '', 'default workflows panels plugins invalid_workflows plugin_errors'),
    ('studio', 'studio.schema'): ('read', 'workflow!', 'workflow prompt_slot fields'),
    ('studio', 'studio.check'): ('read', 'workflow! params', 'workflow submitted ok errors warnings valid'),
    ('studio', 'studio.history'): ('read', 'limit', 'items'),
    ('studio', 'studio.reference'): ('write', 'file!', 'ref'),
    ('toolflow', 'workflow.catalog'): ('read', '', 'default workflows'),
    ('toolflow', 'workflow.get'): ('read', 'id!', 'id name prompt_slot source source_format field_keys fields has_defaults'),
    ('toolflow', 'workflow.analysis'): ('read', 'id!', 'status source_format node_count prompt_count prompt_length prompt_sha256 lora_stack_count lora_items lora_bypassed asset_count asset_missing lora_stacks assets'),
    ('toolflow', 'workflow.prompt.get'): ('read', 'id!', 'prompt_slot composed_length composed_sha256 positive negative others bypassed_sources'),
    ('toolflow', 'workflow.lora.get'): ('read', 'id!', 'workflow stacks'),
    ('toolflow', 'workflow.validate'): ('read', 'id! params', 'workflow submitted ok valid errors warnings'),
    ('toolflow', 'workflow.prompt.set'): ('write', 'id! text! slot node', 'workflow id updated node slot length'),
    ('toolflow', 'workflow.lora.set'): ('write', 'id! node! items!', 'workflow id updated node count'),
    ('toolflow', 'workflow.run'): ('submit', 'id! params validate', JOB),
    ('run', 'run.submit'): ('submit', 'workflow! params', JOB),
    ('queue', 'queue.status'): ('read', '', 'running pending pending_count'),
    ('queue', 'queue.detail'): ('read', 'prompt_id!', 'prompt_id status source summary limited missing'),
    ('queue', 'queue.cancel_pending'): ('cancel', 'prompt_id!', 'prompt_id cancelled state phase'),
    ('batch', 'batch.list'): ('read', 'limit', 'items'),
    ('batch', 'batch.accept'): ('submit', 'operation_id! target! draft_id revision items!', BATCH_SUMMARY),
    ('batch', 'batch.get'): ('read', 'operation_id!', BATCH_SUMMARY),
    ('gallery', 'image.latest'): ('read', 'limit', 'items'),
    ('gallery', 'gallery.list'): ('read', 'limit offset query favorite', 'scope items more offset'),
    ('gallery', 'gallery.favorite'): ('write', 'file! enabled!', 'favorite'),
    ('style', 'style.text'): ('read', 'name!', 'name text'),
    ('annotations', 'annotations.query'): ('read', 'keys limit offset type color favorite marked translated tag q', 'items total offset'),
    ('annotations', 'annotations.update'): ('write', 'type! id! favorite color tags note clear_translation', NOTES),
    ('annotations', 'annotations.translate'): ('outbound', 'type! id! text!', NOTES),
    ('intake', 'prompt.list'): ('read', 'lib q limit offset include_text', PAGE),
    ('intake', 'style.list'): ('read', 'q limit include_text', PAGE),
    ('intake', 'style.libraries'): ('read', '', 'items libraries'),
    ('intake', 'style.save'): ('write', 'library_id slug title model positive negative loras trigger note', 'ok title skipped duplicate duplicate_library'),
    ('intake', 'asset.list'): ('read', 'q collection tag trash limit offset', PAGE),
    ('intake', 'asset.libraries'): ('read', '', 'libraries'),
    ('extractor', 'prompt.libraries'): ('read', '', 'libraries'),
    ('extractor', 'prompt.list'): ('read', 'library cursor limit q', PAGE),
    ('extractor', 'prompt.get'): ('read', 'library_id entry_id! include_text', 'id library_id length sha256 text'),
    ('extractor', 'prompt.save'): ('write', 'library_id text!', 'id entry_id library_id length added duplicate saved ok'),
    ('extractor', 'style.random'): ('read', 'style_library style_tag count unique seed', 'seed available items style collections tags asset_id'),
    ('extractor', 'draw.providers'): ('read', '', 'providers'),
    ('extractor', 'draw.preview'): ('read', DRAW_INPUT, 'status draft_id revision result message'),
    ('prompt', 'prompt.pools'): ('read', '', 'count pools'),
    ('prompt', 'prompt.random'): ('read', 'pool! character seed id', 'pool pool_label total id name cast tags caption'),
    ('lora', 'lora.inventory'): ('read', '', 'count items'),
    ('lora', 'lora.stacks.get'): ('read', 'workflow!', 'workflow source count items stacks'),
    ('lora', 'lora.stacks.set'): ('write', 'workflow! items!', 'workflow source count updated'),
    ('lora_hub', 'lorahub.list'): ('read', 'q category favorite duplicates missing offset limit', PAGE),
    ('lora_hub', 'lorahub.resolve'): ('read', 'items!', 'items submitted'),
    ('models', 'model.inventory'): ('read', 'folder', 'source folders count'),
    ('preset', 'preset.list'): ('read', 'kind workflow', 'presets'),
    ('preset', 'preset.apply'): ('write', 'kind name! workflow', 'kind name workflow'),
}
COMFY = {'system.status', 'studio.history', 'studio.reference', 'studio.check', 'workflow.run',
         'workflow.validate', 'run.submit', 'queue.status', 'queue.detail', 'queue.cancel_pending',
         'model.inventory', 'lora.inventory', 'lora.stacks.set'}
# Re-allow only known public child fields. No raw parameters, graph, raw metadata,
# settings, paths, credentials, upstream URLs, messages or exception details.
CHILDREN = set((NOTES + ' ' + PAGE + ' ' + JOB + '''
    name title api version execution label enabled default source source_format fields prompt_slot
    required min max step options field key input code node node_id class_type stage format active
    strength clip_strength clipStrength clip model model_weight clip_weight local loras all_loras
    groups trigger positive negative sources role p i n length sha256 text seq added_at tags
    library_name library collection collections style asset_id builtin filename subfolder relative
    kind size mtime w h fav outputs running pending checkpoints unets created done failed pool
    parameters models seeds unassigned values text_g text_l clip_l t5xxl prompt string
    ckpt_name checkpoint unet_name model_name diffusion_model clip_name clip_name1 clip_name2
    clip_name3 clip_name4 vae_name steps cfg cfg_scale sampler_name scheduler denoise width height
    batch_size guidance start_at_step end_at_step add_noise return_with_leftover_noise shift fps
    scale_by lora_name strength_model strength_clip seed noise_seed variation_seed category
    duplicate duplicates missing available files folder names rel mode weight
    strengthTwo on lora local_name bypassed
''').split())
SENSITIVE = re.compile(
    r'(?i)(?:\b(?:authorization|cookie|bearer|basic\s+[a-z0-9+/]{12,}|sk-[\w-]{6,}|gh[pousr]_\w{8,}|'
    r'eyJ[\w-]+\.[\w-]+\.[\w-]+)|(?:api[ _-]?key|access[ _-]?key|token|password|passwd|secret|private[ _-]?key)'
    r'["\x27]?\s*[:=]\s*["\x27]?\S|-----BEGIN [A-Z ]*PRIVATE KEY|(?:https?|file|data|ftp|wss?)\s*:|'
    r'[a-z]:[\\/]|\\\\|(?:^|[\s\x22\x27=])/(?!\s)|(?:^|[\\/])\.\.(?:[\\/]|$))')
BAD_KEY = re.compile(r'(?i)(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|private[_-]?key|credential)')
IDENT = re.compile(r'[\w.:-]{1,64}')
ERRORS = {
    'bad_param': '检查 id、字段类型、长度和必填输入。', 'invalid_json': '请使用无重复键的 UTF-8 JSON。',
    'input_too_large': '缩小输入或拆分批次。', 'output_too_large': '缩小查询；写操作可能已生效，先查询再决定。',
    'confirmation_required': '仅在用户明确同意本项后将顶层 confirm 设为 true。',
    'capability_not_exposed': '此 provider 与能力组合未开放。', 'capability_not_found': '本实例未注册此能力。',
    'capability_ambiguous': '存在同名抽取组件，请指定提供者。',
    'draw_version_conflict': '抽取组件已变化，请重新选择并预览。',
    'forbidden': '当前权限或作用域不允许此操作。', 'not_local': '仅允许当前实例的本机上游。',
    'usage_error': '仅支持无参数、--help、--list、--jsonl、--session。', 'duplicate_id': '批内 id 必须唯一。',
    'capability_failed': '调用未正常完成；写操作请先核对结果，勿自动重试。',
    'gateway_unavailable': '网关或宿主不可用。', 'invalid_result': '结果不可安全编码，请先核对执行状态。',
    'operation_conflict': '操作 ID 已用于其他输入，请按原 ID 查询。',
    'target_changed': '请核对原实例及其上游地址。',
    'batch_not_found': '请核对操作 ID 和批次接管状态。',
    'batch_busy': '正在接管，请稍后按原操作 ID 查询。',
}
PROVIDER_CODES = set('bad_param forbidden not_found workflow_not_found workflow_invalid path_denied image_missing comfy_down comfy_timeout comfy_http_error unavailable unsupported busy timeout conflict stale_root annotation_error workflow_validation_failed validation_failed not_pending uncertain'.split())


class Failure(Exception):
    pass


def require(condition, code='bad_param'):
    if not condition:
        raise Failure(code)


def identifier(value):
    if type(value) is int and abs(value) <= 2**53 - 1:
        return value
    if isinstance(value, str) and IDENT.fullmatch(value) and not SENSITIVE.search(value):
        return value
    return None


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')


def error(ident, code):
    hint = ERRORS.get(code, '检查提供方的可用状态与输入；不要自动重试写操作。')
    return encode(dict(id=ident, ok=False, data=None, error=dict(code=code, message=hint, hint=hint)))


def check_tree(value, depth=0, budget=None):
    if budget is None:
        budget = [MAX_NODES]
    budget[0] -= 1
    require(depth <= MAX_DEPTH and budget[0] >= 0)
    if type(value) is dict:
        require(len(value) <= 128)
        for key, item in value.items():
            require(0 < len(key) <= 128 and not BAD_KEY.search(key) and key.isprintable())
            check_tree(item, depth + 1, budget)
    elif type(value) is list:
        require(len(value) <= MAX_ITEMS)
        for item in value:
            check_tree(item, depth + 1, budget)
    elif type(value) is str:
        require(len(value) <= MAX_TEXT and '\0' not in value and not SENSITIVE.search(value))
        value.encode('utf-8')
    elif type(value) is float:
        require(math.isfinite(value))
    elif type(value) is int:
        require(value.bit_length() <= 128)


# Only queue.detail's text rows may expose literal graph inputs. Other capabilities
# keep their original projection; in particular, value is not a global child key.
_PROMPT_FIELDS = frozenset('text text_g text_l clip_l t5xxl prompt string value input conditioning conditioning_1 conditioning_2 conditioning_from conditioning_to conditioning_a conditioning_b'.split()) | {
    f'string_{i}' for i in range(1, 33)
}
_PROMPT_ROWS = {('summary', group, 'values'): _PROMPT_FIELDS | {group, group + '_prompt'}
                for group in ('positive', 'negative', 'unassigned')}


def project(value, allowed, depth=0, budget=None, *, detail_path=None, children=CHILDREN):
    if budget is None:
        budget = [MAX_OUTPUT, 16384]
    budget[1] -= 1
    require(depth <= 16 and budget[1] >= 0, 'output_too_large')
    if isinstance(value, dict):
        require(len(value) <= 512, 'output_too_large')
        text_fields = _PROMPT_ROWS.get(detail_path)
        if text_fields is not None:
            return {k: project(v, (), depth + 1, budget) for k, v in value.items()
                    if k in text_fields and isinstance(v, str)}
        return {k: project(v, children, depth + 1, budget, children=children,
                           detail_path=None if detail_path is None else (*detail_path, k))
                for k, v in value.items() if k in allowed}
    if isinstance(value, (tuple, list)):
        require(len(value) <= 2048, 'output_too_large')
        return [project(v, allowed, depth + 1, budget, detail_path=detail_path, children=children) for v in value]
    if isinstance(value, str):
        budget[0] -= len(value)
        require(len(value) <= MAX_TEXT and budget[0] >= 0, 'output_too_large')
        return '[redacted]' if SENSITIVE.search(value) or '\0' in value else value
    require(value is None or type(value) in (bool, int, float), 'invalid_result')
    return value


def project_batch(result, allowed):
    # These rows have a narrower schema than the general child field list.
    budget = [MAX_OUTPUT, 16384]

    def scalars(row, fields):
        require(type(row) is dict, 'invalid_result')
        require(all(row[k] is None or type(row[k]) in (str, int, bool) for k in fields & row.keys()), 'invalid_result')
        return project(row, fields, budget=budget)

    summary = scalars(result, allowed - {'items', 'counts', 'progress'})
    states = {'accepted', 'submitting', 'submitted', 'running', 'completed', 'failed', 'cancelled', 'receipt_unknown'}
    summary['counts'] = scalars(result.get('counts'), states)
    summary['progress'] = scalars(result.get('progress'), {'total', 'done'})
    items = result.get('items')
    require(type(items) is list and len(items) <= MAX_ITEMS, 'invalid_result')
    fields = {'job_id', 'status', 'prompt_id', 'cancel_requested'}
    summary['items'] = [scalars(item, fields) for item in items]
    return summary


def _panel_policies():
    return {(ctx.plugin_id, name): PANEL_POLICY[contract]
            for ctx in plugins.discover() if getattr(ctx._worker, 'panel', False)
            for name, contract in ctx.manifest['panel'].get('agent', {}).items()}


def describe():
    providers = sorted(ctx.plugin_id for ctx in plugins.discover() if not SENSITIVE.search(ctx.plugin_id))
    policies = {**_panel_policies(), **POLICY}
    rows = []
    for cap in plugins.capabilities():
        provider, name = cap['plugin'], cap['name']
        if SENSITIVE.search(provider) or SENSITIVE.search(name):
            continue
        policy = policies.get((provider, name))
        mode, fields, _ = policy or ('blocked', '', '')
        rows.append(dict(provider=provider, name=name, exposed=bool(policy), access=mode,
                         confirm_required=bool(policy and mode != 'read'), admin_only=cap['admin_only'],
                         scope=cap['scope'], inputs=fields.split()))
    return dict(providers=providers, capabilities=rows)


def help_data():
    return dict(version=1, modes=['--help', '--list', '--jsonl', '--session', 'stdin: object or array'],
                operations=['help', 'list', 'call'], encoding='UTF-8',
                session=dict(mode='--session', operations=['status', 'submit', 'image'], required=['id', 'op', 'key'],
                             rules='从面板签发授权。首轮提交基准，后续每轮仅改一个授权字段。取图 ready 后再继续。'),
                limits=dict(input_bytes=MAX_INPUT, response_bytes=MAX_OUTPUT, batch=MAX_BATCH,
                            lines=MAX_LINES, id_chars=64, text_chars=MAX_TEXT, depth=MAX_DEPTH,
                            array=MAX_ITEMS, nodes=MAX_NODES),
                example=dict(id='works', op='call', provider='gallery', name='gallery.list', payload={'limit': 8}),
                rules='! 表示必填；仅 exposed=true 可提交，仍受提供方权限限制。非 read 逐项 confirm=true；outbound 会外发所选文字。',
                docs='docs/agent-gateway.md')


def validate(payload, fields):
    require(type(payload) is dict)
    allowed = {f.rstrip('!') for f in fields.split()}
    require(payload.keys() <= allowed)
    for field in fields.split():
        if field.endswith('!'):
            require(field[:-1] in payload)
    check_tree(payload)
    for key, value in payload.items():
        if fields == DRAW_INPUT and key != 'count':
            # 嵌套的来源、策略、引用和字段按统一抽取服务的结构校验。
            continue
        if key in ('limit', 'offset', 'count'):
            low, high = {'limit': (1, 100), 'offset': (0, 1000000), 'count': (1, 32)}[key]
            require(type(value) is int and low <= value <= high)
        elif key in ('favorite', 'enabled', 'include_text', 'clear_translation', 'marked', 'translated',
                     'full', 'unique', 'trash', 'validate', 'missing', 'duplicates'):
            require(type(value) is bool)
        elif key == 'params':
            require(type(value) is dict)
        elif key == 'revision':
            require(type(value) is int and value >= 0)
        elif key in ('tags', 'keys', 'items', 'loras'):
            require(type(value) is list and len(value) <= 100)
        elif key in ('seed', 'cursor', 'id', 'node') and type(value) is int:
            continue
        else:
            require(type(value) is str and (key + '!' not in fields.split() or value.strip()))
    if 'file' in payload:
        file = payload['file'].replace('\\', '/')
        require(':' not in file and all(p not in ('', '.', '..') for p in file.split('/')))
    if 'prompt_id' in payload:
        require(re.fullmatch('[A-Za-z0-9_-]{1,200}', payload['prompt_id']))
    if 'folder' in payload:
        require(re.fullmatch('[A-Za-z0-9_-]{1,80}', payload['folder']))


def local_upstream():
    from agentbridge import config
    try:
        url = urlsplit(config.get('comfy_url') or '')
        if (url.scheme in ('http', 'https') and url.hostname in ('127.0.0.1', 'localhost', '::1')
                and url.username is None and url.password is None and url.path in ('', '/')
                and not url.query and not url.fragment and url.port != 0):
            return url.hostname, url.port or (443 if url.scheme == 'https' else 80)
    except (TypeError, ValueError):
        pass
    return None


# Only installed in the dedicated process. Check destinations again at the
# socket boundary: the host HTTP client can follow redirects. No Web host hooks.
_destination = None


def network_guard(event, args):
    if event not in ('socket.getaddrinfo', 'socket.connect', 'socket.bind', 'socket.sendto'):
        return
    if event in ('socket.getaddrinfo', 'socket.connect'):
        if _destination == 'translation':
            if event == 'socket.getaddrinfo':
                return
            import ipaddress

            address = args[1] if len(args) > 1 else args[0]
            if isinstance(address, tuple) and len(address) >= 2:
                try:
                    ip = ipaddress.ip_address(str(address[0]).split('%', 1)[0])
                    if getattr(ip, 'ipv4_mapped', None) is not None:
                        ip = ip.ipv4_mapped
                    if ip.is_global or ip.is_loopback:
                        return
                except ValueError:
                    pass
            raise PermissionError('translation_destination')
        address = args if event == 'socket.getaddrinfo' else args[1]
        if _destination and isinstance(address, tuple) and len(address) >= 2:
            host, port = _destination
            hosts = ('localhost', '127.0.0.1', '::1') if host == 'localhost' else (host,)
            if address[0] in hosts and address[1] == port:
                return
    raise PermissionError('not_local')


def dispatch(req):
    op = req.get('op', 'call')
    if op in ('help', 'list'):
        require(req.keys() <= {'id', 'op'})
        return describe() if op == 'list' else help_data()
    require(op == 'call' and req.keys() <= {'id', 'op', 'provider', 'name', 'payload', 'confirm'})
    provider, name = req.get('provider'), req.get('name')
    require(type(provider) is str and type(name) is str and provider and name)
    policy = POLICY.get((provider, name)) or _panel_policies().get((provider, name))
    require(policy, 'capability_not_exposed')
    require(any(p['plugin'] == provider for p in plugins.capability_providers(name)), 'capability_not_found')
    mode, fields, outputs = policy
    if mode != 'read':
        require(plugins.can_write(), 'forbidden')
        require(req.get('confirm') is True, 'confirmation_required')
    require(type(req.get('confirm', False)) is bool)
    payload = req.get('payload', {})
    validate(payload, fields)
    destination = None
    access = nullcontext()
    batch_call = (provider, name) in BATCH_CALLS
    draw_call = provider == 'extractor' and name in ('draw.providers', 'draw.preview')
    if draw_call and __name__ == '__main__':
        from agentbridge import config
        config.reset_cache()
    if batch_call:
        require(__name__ == '__main__', 'forbidden')
        from agentbridge import config
        from agentbridge.services import batch

        config.reset_cache()  # The same JSONL process can outlive an instance switch.
        upstream = local_upstream()
        require(upstream, 'not_local')
        if name == 'batch.accept':
            require(payload['target'] == config.get('active_instance'), 'target_changed')
            require(('draft_id' in payload) == ('revision' in payload))
            for item in payload['items']:
                require(type(item) is dict and item.keys() <= {'workflow', 'params', 'draw'})
            destination = upstream
        access = batch.gateway_access(name)
    engine = payload.get('engine')
    wardrobe = engine == 'wardrobe' or (isinstance(engine, dict) and engine.get('id') == 'wardrobe'
                                        and engine.get('provider', 'extractor') == 'extractor')
    if name in COMFY or (draw_call and wardrobe):
        destination = local_upstream()
        require(destination, 'not_local')
    if name == 'annotations.translate':
        require(len(payload['text']) <= 6000)
        destination = 'translation'
    if name == 'lorahub.list':
        payload = dict(payload, mode='local')
    # Do not synthesize a Web role, bypass provider guards, or retry on another provider.
    global _destination
    _destination = destination
    try:
        with access:
            result = plugins.call_capability(name, payload, plugin=provider)
    except CliError as exc:
        if draw_call and exc.code in ('capability_ambiguous', 'capability_not_found', 'draw_version_conflict'):
            raise Failure(exc.code) from exc
        if batch_call and exc.code in ('operation_conflict', 'batch_not_found', 'batch_busy', 'target_changed', 'not_local'):
            raise Failure(exc.code) from exc
        raise
    finally:
        _destination = None
    require(result['plugin'] == provider and result['name'] == name, 'invalid_result')
    require(isinstance(result['result'], (dict, list)), 'invalid_result')
    if batch_call:
        return dict(provider=provider, name=name, result=project_batch(result['result'], set(outputs.split())))
    if draw_call:
        return dict(provider=provider, name=name, result=project(result['result'], set(outputs.split()),
                                                                 children=DRAW_FIELDS))
    path = () if (provider, name) == ('queue', 'queue.detail') else None
    return dict(provider=provider, name=name,
                result=project(result['result'], set(outputs.split()), detail_path=path))


def session_dispatch(req):
    from agentbridge import config
    from agentbridge.services import studio_session

    global _destination
    check_tree(req)
    config.reset_cache()  # JSONL 进程可能跨越多次实例切换。
    require(plugins.can_write(), 'forbidden')
    require(any(p['plugin'] == 'studio' for p in plugins.capability_providers('studio.schema')), 'forbidden')
    _destination = local_upstream()
    try:
        require(_destination, 'not_local')
        data = studio_session.external(req)
        if 'fields' in data:
            data['fields'] = project(data['fields'], {'key', 'label', 'value', 'min', 'max', 'choices'})
        return data
    finally:
        _destination = None


def respond(item, seen=None, *, session=False):
    ident = identifier(item.get('id')) if isinstance(item, dict) else None
    try:
        require(ident is not None)
        if seen is not None:
            require(ident not in seen, 'duplicate_id')
            seen.add(ident)
        data = session_dispatch(item) if session else dispatch(item)
        out = encode(dict(id=ident, ok=True, data=data, error=None))
        require(len(out) <= MAX_OUTPUT, 'output_too_large')
        return out, 0
    except Failure as exc:
        code = exc.args[0]
    except CliError as exc:
        code = exc.code if type(exc.code) is str and exc.code in PROVIDER_CODES else 'capability_failed'
    except (Exception, SystemExit):
        code = 'capability_failed'
    return error(ident, code), 1


def object_pairs(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), 'invalid_json')
    return obj


def frame(raw, jsonl=False, *, session=False):
    if len(raw) > MAX_INPUT:
        return error(None, 'input_too_large'), 1
    try:
        obj = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=object_pairs,
                         parse_constant=lambda _: require(False, 'invalid_json'))
    except (Failure, ValueError, RecursionError):
        return error(None, 'invalid_json'), 1
    if isinstance(obj, list) and not jsonl:
        if not 1 <= len(obj) <= MAX_BATCH:
            return error(None, 'input_too_large' if obj else 'bad_param'), 1
        seen = set()
        rows = [respond(item, seen) for item in obj]
        out = b'[' + b','.join(row for row, _ in rows) + b']'
        if len(out) > MAX_OUTPUT:
            return error(None, 'output_too_large'), 1
        return out, max(rc for _, rc in rows)
    return respond(obj, session=session)


def serve(args, src, dst):
    def send(pair):
        data, status = pair
        dst.write(data + b'\n')
        dst.flush()
        return status

    if args in (['--help'], ['--list']):
        return send(respond(dict(id='cli', op=args[0][2:])))
    if not args:
        raw = src.read(MAX_INPUT + 1)
        return send(frame(raw)) if raw else 0
    if args not in (['--jsonl'], ['--session']):
        return send((error(None, 'usage_error'), 2))
    status = 0
    for _ in range(MAX_LINES):
        line = src.readline(MAX_INPUT + 3)
        if not line:
            break
        if len(line) > MAX_INPUT and not line.endswith(b'\n'):
            while line and not line.endswith(b'\n'):
                line = src.readline(MAX_INPUT + 3)
            pair = error(None, 'input_too_large'), 1
        else:
            pair = frame(line.removesuffix(b'\n').removesuffix(b'\r'), jsonl=True, session=args == ['--session'])
        status = max(status, send(pair))
    return status


def setup(ctx):
    # General CLI discovery only. It accepts --config and is not the isolated transport.
    def register(sub, root):
        parser = sub.add_parser('agent_gateway', help='Agent JSON / JSONL: bin/agent.cmd --help')
        parser.set_defaults(handler=lambda args: serve(['--help'], None, sys.stdout.buffer))
    ctx.register_command(register)


if __name__ == '__main__':
    try:
        sys.addaudithook(network_guard)
        args = sys.argv[1:]
        if args in ([], ['--jsonl'], ['--list'], ['--session']):
            require(any(ctx.plugin_id == 'agent_gateway' and ctx.root.resolve() == Path(__file__).resolve().parent
                        for ctx in plugins.discover()), 'gateway_unavailable')
        exit_code = serve(args, sys.stdin.buffer, wire)
    except BrokenPipeError:
        exit_code = 1
    except (Exception, SystemExit):
        wire.write(error(None, 'gateway_unavailable') + b'\n')
        exit_code = 1
    finally:
        wire.close()
    raise SystemExit(exit_code)
