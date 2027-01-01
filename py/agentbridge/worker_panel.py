"""受发行清单约束的单进程面板。宿主预登记入口，业务只在子进程执行。"""
from __future__ import annotations

import base64
import json
import re
import threading

from . import config, media_meta, plugin_contract, plugins, sdk
from .output import CliError

# 24 MiB HTTP 请求加协议元数据。普通进程仍使用 SDK 的 1 MiB / 8 次回调。
MAX_BODY = 24 * 1024 * 1024
MAX_FRAME = MAX_BODY + 1024 * 1024
MAX_CALLS = 96
MAX_IMAGE = 8 * 1024 * 1024
_MIME = {'png': 'image/png', 'jpg': 'image/jpeg', 'webp': 'image/webp'}


def routes(manifest):
    panel = manifest['panel']
    if (not manifest['worker'].get('on_demand') or manifest['worker'].get('max_concurrency', 1) != 1
            or set(panel) - {'title', 'icon', 'order', 'GET', 'POST', 'media', 'large_post', 'resume', 'calls', 'workflows'}):
        raise ValueError('面板需要单进程按需加载和固定路由')
    prefix = '/api/' + manifest['id'] + '/'
    rows = []
    for method in ('GET', 'POST'):
        names = panel.get(method)
        if not isinstance(names, list) or len(names) > 64:
            raise ValueError('面板路由清单无效')
        for name in names:
            if not isinstance(name, str) or not re.fullmatch(r'[a-z0-9_-]+(?:/[a-z0-9_-]+)*', name):
                raise ValueError('面板路由无效')
            rows.append([method, prefix + name, True, False])
    keys = {method + ' ' + path[len(prefix):] for method, path, *_ in rows}
    if not rows or len(keys) != len(rows):
        raise ValueError('面板路由重复或为空')
    if ('media' in panel and panel['media'] not in panel['GET']
            or 'large_post' in panel and panel['large_post'] not in panel['POST']):
        raise ValueError('媒体接口需要登记固定路由')
    if 'resume' in panel and not re.fullmatch('[a-z_]{1,64}', panel['resume']):
        raise ValueError('自动启动配置键无效')
    allowed = set(manifest['permissions']['capabilities'])
    if not set(panel.get('workflows', ())) <= keys or ('workflows' in panel and 'run:run.submit' not in allowed):
        raise ValueError('工作流字段需要声明出图能力和对应路由')
    for route, calls in panel['calls'].items():
        if route not in keys or not isinstance(calls, list) or not set(calls) <= allowed:
            raise ValueError('面板路由仅能调用已授权的能力')
        if route.startswith('GET ') and any(c not in ('intake:asset.libraries', 'extractor:prompt.libraries') for c in calls):
            raise ValueError('面板 GET 仅可列出资源库')
    return rows


def register(ctx):
    panel = ctx.manifest['panel']
    ctx.register_static('/plugin/' + ctx.plugin_id, 'static')
    ctx.register_panel(dict(id=ctx.plugin_id, title=panel['title'], icon=panel['icon'], order=panel['order']))


def should_resume(private, panel):
    if 'resume' not in panel:
        return False
    path = private / 'config.json'
    try:
        if path.resolve() != path or not path.is_file() or path.stat().st_size > 1024 * 1024:
            return False
        values = json.loads(path.read_text(encoding='utf-8-sig'))
        return isinstance(values, dict) and values.get(panel['resume']) is True
    except (OSError, ValueError, RecursionError):
        # 业务配置损坏时仍允许用户通过面板加载并修复。
        return False


def route_key(pid, target):
    method, path = target
    return method + ' ' + path.removeprefix('/api/' + pid + '/')


def _workflow_fields():
    from . import registry
    result = {}
    for key, spec in registry.load_all().items():
        try:
            variant = registry.variant_id(spec, None) if registry.variants(spec) else None
        except CliError:
            continue
        fields = [{'key': f.get('key'), 'type': f.get('type')} for f in spec.get('fields', ())
                  if isinstance(f, dict) and not f.get('virtual') and registry.field_active(f, variant)]
        result[key] = dict(name=spec.get('name'), prompt_slot=spec.get('prompt_slot'), fields=fields)
    return result


def snapshot(ctx, target=None):
    loaded = plugins.discover()
    providers = [r for r in ctx.manifest['optional'] if plugin_contract.available(r, loaded)]
    state = dict(providers=providers, web_port=config.get('web_port', 8196))
    if target and route_key(ctx.plugin_id, target) in ctx.manifest['panel'].get('workflows', ()):
        state.update(workflows=_workflow_fields(), default_workflow=config.get('default_workflow', ''))
    return state


def check_call(ctx, target, body, call):
    key = route_key(ctx.plugin_id, target)
    allowed = ctx.manifest['panel']['calls'].get(key, ())
    payload = call['payload']
    name = call['name']
    if not plugins.is_local_admin_context() or call['plugin'] + ':' + name not in allowed:
        raise CliError('permission_denied', '调用超出面板授权范围')
    if name == 'run.submit' and (set(payload) != {'workflow', 'params'} or payload['workflow'] != body.get('workflow')):
        raise CliError('permission_denied', '工作流与当前选择不一致')
    if name == 'asset.contribute':
        targets = body.get('targets')
        if (not isinstance(targets, list) or not targets or not all(isinstance(t, str) for t in targets)
                or payload.get('targets') not in (targets, list(dict.fromkeys(t.strip() for t in targets)))
                or payload.get('keep_original') != (body.get('keep_original') is True)
                or ctx.plugin_id == 'qqinbox' and body.get('confirm') is not True):
            raise CliError('permission_denied', '入库操作与当前选择不一致')
    if name == 'asset.source' and (set(payload) != {'scope', 'id'} or type(payload['id']) is not int):
        raise CliError('permission_denied', '需要候选资源编号')
    if name == 'annotations.update' and (payload.get('type') != ctx.plugin_id or set(payload) != {'type', 'id', 'favorite'}):
        raise CliError('permission_denied', '只能更新本插件的收藏')


def media_route(manifest, target):
    name = manifest['panel'].get('media')
    return name and target == ['GET', '/api/' + manifest['id'] + '/' + name]


def pack_image(result):
    status, headers, data = result
    mime = _MIME.get(media_meta.sniff_image(data))
    if status != 200 or not mime or mime != headers.get('Content-Type') or len(data) > MAX_IMAGE:
        raise CliError('bad_param', '图片无效或超过 8 MiB')
    return base64.b64encode(data).decode('ascii')


def unpack_image(value):
    if isinstance(value, str) and len(value) <= 4 * ((MAX_IMAGE + 2) // 3):
        try:
            raw = base64.b64decode(value, validate=True)
        except ValueError:
            raw = b''
        mime = _MIME.get(media_meta.sniff_image(raw))
        if mime and len(raw) <= MAX_IMAGE:
            return 200, {'Content-Type': mime, 'Cache-Control': 'private, no-store'}, raw
    raise CliError('worker_protocol', '面板媒体响应无效')


class PanelContext(sdk.Context):
    """后台线程只能复用已启用的纯内存检查器，所有宿主回调都绑定当前请求线程。"""

    def __init__(self, ctx):
        super().__init__(ctx)
        self.state_dir = ctx.state_dir
        self.register_retire = ctx._retire_callbacks.append
        self._owner = threading.get_ident()

    def update(self, state):
        self._providers = state['providers']
        self.web_port = state['web_port']
        self.workflows = state.get('workflows', {})
        self.default_workflow = state.get('default_workflow', '')

    def capability_providers(self, name):
        return [{'plugin': r['provider']} for r in self._providers if r['capability'] == name]

    def call_capability(self, name, payload=None, *, plugin):
        if plugin == 'intake' and name == 'asset.inspect':
            if not self.capability_providers(name) or 'intake:asset.inspect' not in self.facade.declared()['capabilities']:
                raise CliError('capability_not_found', '图片解析能力不可用')
            from intake_core.inspect_media import inspect_media
            return dict(plugin=plugin, name=name, result=inspect_media(payload))
        if threading.get_ident() != self._owner:
            self.facade.deny('capabilities', '后台线程不能调用宿主')
        return super().call_capability(name, payload, plugin=plugin)
