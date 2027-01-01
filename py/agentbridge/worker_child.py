"""由 worker.py 以独立解释器启动。导入插件、setup、调用、投影均在这里发生。"""
from __future__ import annotations

import os
from pathlib import Path
import sys
import tempfile

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agentbridge import permissions, plugins, sdk
from agentbridge.output import CliError
from agentbridge.worker import MAX_FRAME, FrameLimit, capability_metadata, decode, encode


class PendingStore:
    """只传本插件快照。只有宿主验证过的成功回复才会合并变更。"""

    def __init__(self, ctx):
        self.ctx = ctx
        self.changes = {}
        self.values = {}

    def all(self):
        if not self.ctx.facade.has('storage'):
            self.ctx.facade.deny('storage', '未授权私有存储')
        return {**self.values, **self.changes}

    def get(self, key, default=None):
        return self.all().get(key, default)

    def update(self, values):
        current = self.all()
        self.changes.update(values)
        return {**current, **self.changes}

    def set(self, key, value):
        self.update({key: value})


class Settings:
    def get(self, key, default=None):
        return self.values.get(key, default)

    def get_all(self):
        return dict(self.values)


def _begin(ctx, request):
    ctx.store.values = request['store']
    ctx.store.changes = {}
    ctx.settings.values = request['settings']
    if ctx.plugin_id in permissions.OFFICIAL_PANELS:
        ctx._sdk.update(request['panel'])


def load(init):
    root = Path(init['root'])
    plugins._in_worker = True
    private = root / 'deps'
    mapped = False
    if 'draw' in init['manifest']:
        from agentbridge.draw_contract import data_only
        mapped = data_only(init['manifest'])
    if not mapped and private.is_dir():
        if not private.resolve().is_relative_to(root):
            raise ValueError('deps 不能指向插件目录外')
        sys.path.insert(0, str(private))
    perms = permissions.validate_permissions(init['manifest'].get('permissions'), root.name)
    ctx = plugins.PluginContext(root.name, root, init['manifest'], permissions_decl=perms)
    ctx._private_root = Path(init['private'])
    ctx.store = PendingStore(ctx)
    ctx.settings = Settings()
    if root.name in permissions.OFFICIAL_PANELS:
        from agentbridge.worker_panel import PanelContext
        ctx._sdk = PanelContext(ctx)
        os.environ['USERPROFILE' if os.name == 'nt' else 'HOME'] = init['home']
        # 只复用内置的无状态解析器，私有数据、接收器与第三方依赖留在面板进程。
        intake = Path(init['host_root']) / 'plugins' / 'intake'
        if intake.is_dir() and intake.resolve() == intake:
            sys.path.append(str(intake))
    else:
        ctx._sdk = sdk.Context(ctx)
    _begin(ctx, init)
    if mapped:
        # 数据清单只加载随宿主发行的读取器，包内入口和依赖不进入解释器。
        from agentbridge.draw_index import DrawIndex
        for row in ctx.manifest['draw']:
            ctx._sdk.register_draw('source', row['id'], DrawIndex(root, row['data']))
    else:
        plugins._setup_local(ctx, Path(init['entry']))
    if not (ctx._capabilities or ctx._routes):
        raise ValueError('process 插件没有注册能力或路由')
    caps = capability_metadata(ctx)
    routes = {(method, path): fn for method, path, fn in ctx._routes}
    metadata = [[method, path, bool(getattr(fn, 'local_browser_only', False)),
                 bool(getattr(fn, 'browser_session_only', False))] for (method, path), fn in routes.items()]
    return ctx, routes, dict(capabilities=caps, routes=metadata)


def dispatch(ctx, routes, request):
    target = request['target']
    with plugins.request_context(request['role'], request['remote']):
        if isinstance(target, list):
            return plugins.call_route(routes[tuple(target)], request['payload'], request['body'])
        cap = next(c for c in ctx._capabilities if c['name'] == target)
        value = plugins._invoke(cap['handler'], request['payload'])
        return cap['public'](value) if cap['public'] else value


def handle(ctx, routes, request, reader, writer):
    tag = {'v': request['v'], 'id': request['id']}
    limit = ctx._frame_limit

    def call_host(plugin, name, payload):
        writer.write(encode(dict(tag, call=dict(plugin=plugin, name=name, payload=payload)), limit))
        writer.flush()
        reply = decode(reader.readline(limit + 1))
        if 'error' in reply:
            raise CliError(reply['error'], '宿主能力暂不可用')
        return reply['result']

    try:
        _begin(ctx, request)
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as scratch:
            ctx._sdk._temp = Path(scratch)
            ctx._sdk._request = call_host
            result = dispatch(ctx, routes, request)
            if ctx.plugin_id in permissions.OFFICIAL_PANELS:
                from agentbridge import worker_panel
                if worker_panel.media_route(ctx.manifest, request['target']):
                    result = worker_panel.pack_image(result)
        if ctx._permission_denied:
            return encode(dict(tag, failure='permission_denied'))
        try:
            return encode(dict(tag, result=result, changes=ctx.store.changes), limit)
        except FrameLimit:
            raise
        except (TypeError, ValueError, OverflowError, RecursionError):
            return encode(dict(tag, failure='worker_protocol'))
    except CliError as exc:
        if ctx._permission_denied:
            return encode(dict(tag, failure='permission_denied'))
        return encode(dict(tag, error=dict(code=exc.code, message=exc.message, hint=exc.hint)))
    finally:
        ctx._sdk._request = ctx._sdk._temp = None


def main():
    # 复制原始管道后移走 fd 0/1，print、原生库日志和 input 不会占用协议通道。
    reader = os.fdopen(os.dup(0), 'rb')
    writer = os.fdopen(os.dup(1), 'wb')
    with open(os.devnull, 'rb') as empty:
        os.dup2(empty.fileno(), 0)
    os.dup2(2, 1)
    with reader, writer:
        init = decode(reader.readline(MAX_FRAME + 1))
        tag = {'v': init['v'], 'id': init['id']}
        try:
            ctx, routes, schema = load(init)
            if ctx._permission_denied:
                raise permissions.PluginPermissionDenied('初始化越权')
            ready = encode(dict(tag, result=schema, changes=ctx.store.changes))
        except permissions.PluginPermissionDenied:
            writer.write(encode(dict(tag, failure='permission_denied')))
            return
        except Exception:
            writer.write(encode(dict(tag, failure='worker_init')))
            return
        writer.write(ready)
        writer.flush()
        ctx._frame_limit = MAX_FRAME
        if ctx.plugin_id in permissions.OFFICIAL_PANELS:
            from agentbridge import worker_panel
            ctx._frame_limit = worker_panel.MAX_FRAME
        try:
            for line in iter(lambda: reader.readline(ctx._frame_limit + 1), b''):
                request = decode(line)
                try:
                    frame = handle(ctx, routes, request, reader, writer)
                except FrameLimit:
                    frame = encode(dict(v=request['v'], id=request['id'], failure='worker_limit'))
                except Exception:
                    frame = encode(dict(v=request['v'], id=request['id'], failure='worker_failed'))
                writer.write(frame)
                writer.flush()
                del request, line, frame
        finally:
            if ctx.plugin_id in permissions.OFFICIAL_PANELS:
                plugins._retire(ctx)


if __name__ == '__main__':
    main()
