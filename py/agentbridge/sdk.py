"""API 2 进程插件公开接口。宿主提供 Context，插件只需定义 setup(ctx)。"""
from __future__ import annotations

from pathlib import Path

from .output import CliError as PluginError

__all__ = ["Context", "PluginError"]


class Context:
    """同步 JSON 接口。调用时角色、提供者和授权均由宿主决定。"""

    def __init__(self, ctx):
        self.plugin_id = ctx.plugin_id
        self.root = ctx.root
        self.manifest = ctx.manifest
        self.register_capability = ctx.register_capability
        self.register_route = ctx.register_route
        self.current_role = ctx.current_role
        self.current_remote = ctx.current_remote
        self.can_write = ctx.can_write
        self.is_loopback = ctx.is_loopback
        self.facade = ctx.facade
        self.store = ctx.store
        self.settings = ctx.settings
        self._request = None
        self._temp = None

    def call_capability(self, name: str, payload: dict | None = None, *, plugin: str) -> dict:
        if self._request is None:
            self.facade.deny("capabilities", "仅能在请求内调用宿主能力")
        return self._request(plugin, name, {} if payload is None else payload)

    def temp_dir(self) -> Path:
        """仅本次调用可用；正常返回和故障回收都会清理。"""
        if self._temp is None:
            raise PluginError("bad_param", "当前没有活动请求")
        return self._temp
