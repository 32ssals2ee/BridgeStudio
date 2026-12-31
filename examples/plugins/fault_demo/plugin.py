"""仅在临时实例中手动触发。默认返回成功，供验证修复后重试。"""
import os
import time

from agentbridge.sdk import Context, PluginError


def setup(ctx: Context):
    def run(payload):
        mode = payload.get('mode', 'ok')
        ctx.store.set('last', mode)
        (ctx.temp_dir() / 'pending.txt').write_text('pending', encoding='utf8')
        if mode == 'exception':
            raise RuntimeError('synthetic-private-detail')
        if mode == 'timeout':
            time.sleep(5)
        if mode == 'crash':
            os._exit(23)
        if mode == 'invalid':
            return {'invalid': float('nan')}
        if mode == 'oversize':
            return 'x' * (1024 * 1024)
        if mode == 'denied':
            return ctx.call_capability('workflow.meta', {}, plugin='workflow')
        if mode == 'cancel':
            raise PluginError('cancelled', '用户取消')
        return {'pid': os.getpid(), 'items': []}

    ctx.register_capability('fault_demo.run', run, admin_only=True, scope='local')
    def route(query, body):
        return run(body)

    route.local_browser_only = True
    ctx.register_route('POST', '/api/fault_demo/run', route)
