"""Web 与 AI 入口。POST 复用管理角色检查，不允许调用任意能力名。"""
from agentbridge.services import studio, studio_edits, studio_sweep
from agentbridge.output import CliError


def _route(handler):
    def handle(query, body):
        return handler(body)
    return handle


def setup(ctx):
    ctx.register_command(studio.register)

    def private(fn):
        def handle(query, body):
            if not ctx.is_loopback() or ctx.current_role() != 'admin' or not ctx.can_write():
                raise CliError('forbidden', '仅限本机管理员操作')
            if not isinstance(body, dict):
                raise CliError('bad_param', '请检查请求格式')
            return fn(body)
        handle.local_browser_only = True
        handle.no_store = True
        return handle

    def session(body):
        from agentbridge.services import studio_session
        return studio_session.manage(body)

    ctx.register_route('POST', '/api/studio/session', private(session))
    ctx.register_route('POST', '/api/studio/draft', private(lambda p: studio_edits.draft(ctx.state_dir('studio'), p)))
    ctx.register_route('POST', '/api/studio/components', private(studio_edits.components))
    ctx.register_route('POST', '/api/studio/triggers', private(studio_edits.lookup_triggers))
    ctx.register_route('POST', '/api/studio/sweep', private(studio_sweep.execute))

    def chain(body):
        from agentbridge.services import studio_chain
        return studio_chain.execute(ctx, body)

    ctx.register_route('POST', '/api/studio/chain', private(chain))
    for name, (handler, title) in studio.OPERATIONS.items():
        ctx.register_route('POST', '/api/studio/' + name, _route(handler))
        if name not in ('queue', 'cancel'):
            ctx.register_capability('studio.' + name, handler, title=title, admin_only=True,
                                    kind='action' if name == 'reference' else 'inventory')
