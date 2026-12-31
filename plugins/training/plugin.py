"""Official optional workbench. Discovery creates no database and starts no process."""
from agentbridge import config, permissions, plugins
from agentbridge.output import CliError


ROUTES = ('state', 'read', 'save', 'suggest', 'start', 'cancel', 'resolve', 'snapshot', 'register', 'usage', 'clear', 'status')


def setup(ctx):
    from threading import Event
    retired = Event()
    ctx.register_retire(retired.set)
    ctx.register_static('/plugin/training', 'static')
    ctx.register_panel(dict(id='training', title='LoRA 炼制与打标', icon='◈', order=26))

    def dispatch(action, payload):
        import sqlite3
        from .store import Store, reference, require
        from . import backend

        require(not retired.is_set(), '插件已停用，请刷新。', 'unavailable')
        require(isinstance(payload, dict))
        permissions.require_permission(ctx.facade, 'storage')
        permissions.require_permission(ctx.facade, 'fs', 'read')
        if action not in ('usage', 'status', 'catalog'):
            permissions.require_permission(ctx.facade, 'fs', 'write')
        try:
            # A long-lived local Agent can outlive an instance switch in the workbench.
            if action in ('catalog', 'agent_suggest') and plugins.current_role() is None:
                config.reset_cache()
            store = Store(config.load())
            if action not in ('catalog', 'state', 'status', 'usage'):
                require(payload.get('instance') == store.instance, '实例已变化，请重新打开。', 'target_changed')
            if action in ('start', 'cancel', 'resolve', 'register', 'clear'):
                require(payload.get('confirm') is True, '请先核对并明确确认。', 'confirmation_required')
            if action == 'agent_suggest':
                data = store.suggest(dict(payload, ref=reference(payload), provider='Agent'))
                return dict(id=data['id'], revision=data['revision'], status='pending')
            if action in ('catalog', 'read', 'save', 'suggest'):
                return getattr(store, action)(payload)
            if action == 'state':
                return backend.state(ctx, store)
            if action == 'status':
                return backend.status(store)
            if action == 'usage':
                return backend.usage(store)
            if action == 'clear':
                return backend.clear(store, payload.get('revision'))
            if action == 'start':
                require(payload.keys() == {'instance', 'operation_id', 'id', 'revision', 'confirm'},
                        '启动仅接受已保存的数据集版本。')
                return backend.start(ctx, store, payload)
            op = payload.get('operation_id')
            if action == 'snapshot':
                return backend.snapshot(store, op)
            if action == 'register':
                return backend.register(store, op)
            if action in ('cancel', 'resolve'):
                return backend.control(store, op, resolve=action == 'resolve')
            raise CliError('bad_param', '未知训练操作。')
        except (OSError, sqlite3.Error) as error:
            raise CliError('unavailable', f'炼制操作 {action} 未完成，请核对存储与在途任务。') from error

    def route(action):
        def handle(query, body):
            if (not plugins.is_local_admin_context() or not ctx.can_write() or plugins.browser_session_revoked()
                    or set(query) - {'t'}):
                raise CliError('forbidden', '仅允许本机管理员通过工作台操作。')
            return dispatch(action, body)
        handle.local_browser_only = True
        handle.no_store = True
        return handle

    for name in ROUTES:
        ctx.register_route('POST', '/api/training/' + name, route(name))

    for name, action, title in [('catalog', 'catalog', '读取训练集目录或指定图片的标注'),
                                ('suggest', 'agent_suggest', '提交待人工复核的训练标签建议'),
                                ('status', 'status', '查询本实例训练是否活跃'),
                                ('usage', 'usage', '查看训练临时文件占用')]:
        ctx.register_capability('training.' + name, lambda payload, op=action: dispatch(op, payload),
                                kind='sink' if name == 'suggest' else 'inventory',
                                title=title, scope='local', admin_only=True)
