"""从本次调用的资源句柄读取一条已选记录。"""
from agentbridge.sdk import Context, PluginError


def setup(ctx: Context):
    def read(payload):
        if set(payload) != {'scope', 'resource_id', 'version'}:
            raise PluginError('bad_param', '请提供完整的资源句柄')
        return ctx.call_capability('asset.source', payload, plugin='intake')['result']

    ctx.register_capability('resource_demo.read', read, kind='source', admin_only=True, scope='local')
