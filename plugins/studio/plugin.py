"""Web 与 AI 入口。POST 复用管理角色检查，不允许调用任意能力名。"""
import json

from agentbridge.services import studio, studio_edits, studio_sweep
from agentbridge.output import CliError


def _route(handler):
    def handle(query, body):
        return handler(body)
    return handle


def _creation_route(method):
    def handle(query, body):
        from agentbridge.services import draft
        try:
            if method == 'POST':
                return draft.save(body)
            ids = query.get('draft_id', [])
            if len(ids) != 1:
                raise CliError('bad_param', '请指定一个草稿标识', '请检查 draft_id')
            return draft.get(ids[0])
        except CliError as exc:
            status = {'draft_conflict': 409, 'draft_format_unsupported': 409,
                      'draft_save_failed': 500, 'draft_load_failed': 500}.get(exc.code)
            if status is None:
                raise
            error = dict(code=exc.code, message=exc.message, hint=exc.hint)
            headers = {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store'}
            return status, headers, json.dumps(dict(ok=False, data=None, error=error), ensure_ascii=False).encode()

    handle.local_browser_only = True
    handle.no_store = True
    return handle


def setup(ctx):
    ctx.register_command(studio.register)
    for method in ('GET', 'POST'):
        ctx.register_route(method, '/api/draft', _creation_route(method))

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

    def works(body):
        from agentbridge.services import studio_works
        return studio_works.execute(body)

    def relay(body):
        from agentbridge.services import studio_relay
        return studio_relay.execute(body)

    ctx.register_route('POST', '/api/studio/works', private(works))

    def work_image(query, body):
        from agentbridge.services import work_originals
        return work_originals.image_response(query)

    work_image.local_browser_only = True
    work_image.no_store = True
    ctx.register_route('GET', '/api/studio/works/image', work_image)
    ctx.register_route('POST', '/api/studio/relay', private(relay))

    def originals(body):
        from agentbridge.services import original_storage
        return original_storage.execute(body)

    def original_file(query, body):
        from agentbridge.services import original_storage
        return original_storage.file_response(query)

    original_file.local_browser_only = True
    ctx.register_route('POST', '/api/studio/originals', private(originals))
    ctx.register_route('GET', '/api/studio/originals/file', original_file)
    for name, (handler, title) in studio.OPERATIONS.items():
        ctx.register_route('POST', '/api/studio/' + name, _route(handler))
        if name not in ('queue', 'cancel'):
            ctx.register_capability('studio.' + name, handler, title=title, admin_only=True,
                                    kind='action' if name == 'reference' else 'inventory')
