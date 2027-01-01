"""批量出图命令：把 services 里的注册函数接到 CLI。删掉目录就少一组命令。"""

from agentbridge.services import batch as svc


def setup(ctx):
    ctx.register_command(svc.register)

    def flow(query, body):
        from agentbridge.services import batch_flow
        return batch_flow.execute(body)

    flow.local_browser_only = True
    flow.recheck_admin = True
    flow.no_store = True
    ctx.register_route('POST', '/api/batch/flow', flow)
    add = ctx.register_capability

    add("batch.list", lambda p=None: {
        "items": svc.list_batches(int((p or {}).get("limit") or 20))
    }, title="批次列表", kind="inventory")
    add('batch.accept', svc.accept, title='接管后台批次', scope='local', admin_only=True)
    add('batch.get', svc.detail, title='查询后台批次', kind='inventory', scope='local', admin_only=True)
    add('batch.recent', svc.list_recent, title='最近与未结束批次', kind='inventory', scope='local', admin_only=True)
    add('batch.control', svc.control, title='暂停、恢复、取消、调序、定时或设置完成后操作', scope='local', admin_only=True)
