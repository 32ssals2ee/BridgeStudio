"""HTTP adapters for models; the host owns access checks and legacy URLs."""
from __future__ import annotations

from agentbridge.comfy import ComfyClient


def api_models(web, q):
    from agentbridge.services.models import node_options

    def fetch_info(nodes):
        return web.upstream(lambda: ComfyClient(timeout=web.timeout).object_info_for(nodes))

    return web.ok(node_options(fetch_info, web.first(q, "only"), web.first(q, "grep")))


HANDLERS = {
    'api_models': api_models,
}
