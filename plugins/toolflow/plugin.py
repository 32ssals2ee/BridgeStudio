"""toolflow：工作流工具台（面板 + CLI + 能力）。

纯插件实现；核心只提供能力总线与 workflow_store。
"""

from __future__ import annotations

from .toolflow_core import api, bridge

PLUGIN_ID = "toolflow"


def _register_command(sub, root):
    from .toolflow_core import cli
    return cli.register(sub, root)


def setup(ctx) -> None:
    ctx.register_panel(
        {"id": "toolflow", "title": "工作流", "icon": "⌘", "order": 15}
    )
    ctx.register_static("/plugin/toolflow", "static")
    for method, path, handler in api.routes(ctx):
        ctx.register_route(method, path, handler)
    ctx.register_command(_register_command)
    bridge.register_capabilities(ctx)
