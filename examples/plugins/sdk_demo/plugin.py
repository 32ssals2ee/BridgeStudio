"""统计已经设置整理信息的工作流。"""
from agentbridge.sdk import Context


def setup(ctx: Context):
    def count(payload):
        reply = ctx.call_capability('workflow.meta', {}, plugin='workflow')
        return {'count': len(reply['result'])}

    ctx.register_capability('sdk_demo.count', count, kind='inventory', version=1)
    ctx.register_route('GET', '/api/sdk_demo/count', count)
