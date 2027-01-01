"""受发行清单约束的单进程面板。宿主预登记入口，业务只在子进程执行。"""
from __future__ import annotations

import base64
from contextvars import ContextVar
import errno
import json
import os
import re
import stat
import sys
import threading
from pathlib import Path

from . import config, media_meta, pathsafe, plugin_contract, plugins, sdk
from .filelock import FileLock
from .output import CliError

# 24 MiB HTTP 请求加协议元数据。普通进程仍使用 SDK 的 1 MiB / 8 次回调。
MAX_BODY = 24 * 1024 * 1024
MAX_FRAME = MAX_BODY + 1024 * 1024
MAX_CALLS = 96
MAX_IMAGE = 8 * 1024 * 1024
_MIME = {'png': 'image/png', 'jpg': 'image/jpeg', 'webp': 'image/webp'}
_CALLER = ContextVar('panel_caller', default=None)
_LOAD_LOCK = 'resource-load.lock'


def init_dependencies(ctx, host_root):
    if 'intake:asset.inspect' in ctx.facade.declared().get('capabilities', ()):
        intake = host_root / 'plugins' / 'intake'
        if intake.is_dir() and intake.resolve() == intake:
            sys.path.append(str(intake))


def supports_resource_load(manifest):
    return manifest['panel'].get('resource_load') is True


def resource_load(manifest, private):
    """An OS lease vanishes with its process. Never create files or start a worker here."""
    if not supports_resource_load(manifest):
        return False
    path = private / _LOAD_LOCK
    try:
        info = path.lstat()
        if path.resolve() != path or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            return False
        with path.open('rb') as stream:
            if not os.path.samestat(info, os.fstat(stream.fileno())):
                return False
            try:
                if os.name == 'nt':
                    import msvcrt
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBRLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(stream, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except OSError as exc:
                return exc.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK)
    except OSError:
        return False
    return False


def call_provider(ctx, call):
    token = _CALLER.set((ctx, call['plugin'], call['name']))
    try:
        return plugins.call_capability(call['name'], call['payload'], plugin=call['plugin'])
    finally:
        _CALLER.reset(token)


def operation_dir(provider, capability, instance, operation_id):
    """Bind a transfer to the active, reviewed caller and its existing private job."""
    caller = _CALLER.get()
    if (not caller or caller[1:] != (provider, capability) or not plugins.is_local_admin_context()
            or plugins.browser_session_revoked() or not isinstance(operation_id, str)
            or not re.fullmatch('[0-9a-f]{32}', operation_id)):
        raise CliError('permission_denied', '需要已授权的本机面板任务')
    ctx = caller[0]
    cfg = config.load()
    root = config.state_root(cfg=cfg)
    path = root / ctx.plugin_id / 'jobs' / operation_id
    if (ctx not in plugins.discover() or not ctx._worker or ctx._worker.closed
            or ctx._worker.instance != root or cfg['active_instance'] != instance
            or not ctx.facade.has('fs', 'read') or not ctx.facade.has('fs', 'write')
            or not path.is_dir() or path.resolve() != path):
        raise CliError('target_changed', '插件、任务或实例已变化')
    return path


def routes(manifest):
    panel = manifest['panel']
    if (not manifest['worker'].get('on_demand') or manifest['worker'].get('max_concurrency', 1) != 1
            or set(panel) - {'title', 'icon', 'order', 'GET', 'POST', 'media', 'large_post', 'resume', 'calls',
                             'workflows', 'resource_load', 'agent', 'storage', 'models'}):
        raise ValueError('面板需要单进程按需加载和固定路由')
    for key in ('resource_load', 'models'):
        if key in panel and type(panel[key]) is not bool:
            raise ValueError('面板选项需要布尔值')
    agent = panel.get('agent', {})
    if (not isinstance(agent, dict) or not agent.keys() <= manifest['provides'].keys()
            or not set(agent.values()) <= {'catalog', 'suggest'}):
        raise ValueError('面板 Agent 能力未登记')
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
    if 'storage' in panel:
        service = panel['storage']
        if (not isinstance(service, dict) or set(service) != {'label', 'usage', 'status', 'clear'}
                or not isinstance(service['label'], str) or not 1 <= len(service['label']) <= 64
                or service['usage'] not in manifest['provides'] or service['status'] not in manifest['provides']
                or service['clear'] not in panel['POST']):
            raise ValueError('面板清理服务未登记')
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
    if isinstance(target, str):
        return target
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
    cfg = config.load()
    state = dict(providers=providers, web_port=cfg.get('web_port', 8196), instance=cfg['active_instance'])
    if ctx.manifest['panel'].get('models'):
        state['models'] = {key: str(config.path(key, cfg=cfg) or '') for key in ('comfy_dir', 'comfy_lora_dir')}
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
                or key == 'POST approve' and body.get('confirm') is not True):
            raise CliError('permission_denied', '入库操作与当前选择不一致')
    if name == 'asset.source' and (set(payload) != {'scope', 'id'} or type(payload['id']) is not int):
        raise CliError('permission_denied', '需要候选资源编号')
    if name == 'annotations.update' and (payload.get('type') != ctx.plugin_id or set(payload) != {'type', 'id', 'favorite'}):
        raise CliError('permission_denied', '只能更新本插件的收藏')
    if name in ('asset.export', 'asset.collection', 'lorahub.import'):
        if (body.get('confirm') is not True or payload.get('operation_id') != body.get('operation_id')
                or payload.get('instance') != body.get('instance') or payload.get('instance') != config.get('active_instance')):
            raise CliError('permission_denied', '任务与确认范围不一致')
    if name == 'asset.references':
        fields = ('scope', 'resource_id', 'version')
        selected = body.get('items')
        refs = payload.get('items')
        if (not isinstance(selected, list) or not isinstance(refs, list) or len(selected) > 2000
                or not all(isinstance(row, dict) and all(isinstance(row.get(k), str) for k in fields)
                           for row in selected + refs)):
            raise CliError('bad_param', '请提供完整的版本引用')
        allowed_refs = {tuple(row[k] for k in fields) for row in selected}
        if any(tuple(row[k] for k in fields) not in allowed_refs for row in refs):
            raise CliError('permission_denied', '引用超出当前选择')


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
        self.run_task = ctx.run_task
        self.register_retire = ctx._retire_callbacks.append
        self._owner = threading.get_ident()

    def update(self, state):
        self._providers = state['providers']
        self.instance = state['instance']
        self.models = {k: Path(v) if v else None for k, v in state.get('models', {}).items()}
        self.web_port = state['web_port']
        self.workflows = state.get('workflows', {})
        self.default_workflow = state.get('default_workflow', '')

    def capability_providers(self, name):
        return [{'plugin': r['provider']} for r in self._providers if r['capability'] == name]

    def resource_lease(self):
        path = self.state_dir() / _LOAD_LOCK
        if not supports_resource_load(self.manifest) or path.resolve() != path:
            raise CliError('permission_denied', '插件未获准发布负载')
        if os.path.lexists(path):
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or pathsafe.is_reparse_info(info) or info.st_nlink != 1:
                raise CliError('permission_denied', '负载标记无效')
        return FileLock(path, timeout=0, required=True)

    def call_capability(self, name, payload=None, *, plugin):
        if plugin == 'intake' and name == 'asset.inspect':
            if not self.capability_providers(name) or 'intake:asset.inspect' not in self.facade.declared()['capabilities']:
                raise CliError('capability_not_found', '图片解析能力不可用')
            from intake_core.inspect_media import inspect_media
            return dict(plugin=plugin, name=name, result=inspect_media(payload))
        if threading.get_ident() != self._owner:
            self.facade.deny('capabilities', '后台线程不能调用宿主')
        return super().call_capability(name, payload, plugin=plugin)
