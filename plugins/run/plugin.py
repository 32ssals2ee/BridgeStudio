"""Delete this directory and the command disappears; the rest of the framework is unaffected."""

from agentbridge.services import run as svc


def setup(ctx):
    from .web_api import HANDLERS
    ctx.web_handlers = HANDLERS
    ctx.register_command(svc.register)
    add = ctx.register_capability
    from agentbridge.services import run_api

    def submit(payload=None):
        payload = payload or {}
        options = {}
        if 'expected_target' in payload:
            target = payload['expected_target']
            if not isinstance(target, (list, tuple)) or len(target) != 2:
                from agentbridge.output import CliError
                raise CliError('bad_param', '请核对提交目标')
            options['expected_target'] = tuple(target)
        if 'expected_template' in payload:
            options['expected_template'] = payload['expected_template']
        return run_api.submit(str(payload.get('workflow') or ''), payload.get('params') or {}, **options)

    add("run.submit", submit,
        title="提交工作流", kind="action", scope="local", admin_only=True)
