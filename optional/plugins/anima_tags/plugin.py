"""按需向本机管理员提供指定版本的公开标签快照。"""
import base64
import re
from threading import Lock, Timer
from urllib.parse import urljoin
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from agentbridge import permissions
from agentbridge.sdk import PluginError

REVISION = "3819f8341e6675df3b0034bcdab37b0de9f6c56e"
URL = f"https://huggingface.co/datasets/freedumb2000/anima-tagger-artifacts/resolve/{REVISION}/tags.sqlite"
SIZE = 31_338_496
BLOCK = 512 * 1024


class ManualRedirect(HTTPRedirectHandler):
    # The caller checks every hop against the exact list of permitted origins.
    def http_error_302(self, req, fp, code, msg, headers):
        return fp

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


class AnimaTags:
    def __init__(self, ctx):
        self.ctx = ctx
        self.lock = Lock()
        self.response = None
        self.transfer = None
        self.timer = None

    def _checked_url(self, url):
        origin = permissions.url_origin(url, max_length=16384)
        if (not origin or "\\" in url or not origin.startswith("https://")
                or not (origin == "https://huggingface.co" or origin.endswith((".huggingface.co", ".hf.co")))):
            raise PluginError("bad_file", "词库下载地址异常，已中止")
        if origin not in self.ctx.facade.declared().get("http", ()):
            self.ctx.facade.deny("http", "词库下载来源未获授权", origin)
        return url

    def _open(self, port):
        proxy = ProxyHandler({"https": f"http://127.0.0.1:{port}"}) if port else ProxyHandler()
        opener = build_opener(proxy, ManualRedirect())
        url = URL
        for _ in range(6):
            request = Request(self._checked_url(url), headers={"Accept-Encoding": "identity"})
            response = opener.open(request, timeout=25)
            if response.status == 200:
                return response
            with response:
                target = response.headers.get("Location")
                if response.status not in (301, 302, 303, 307, 308) or not target:
                    raise PluginError("bad_file", "无法读取指定版本的在线词库")
                url = urljoin(url, target)
        raise PluginError("bad_file", "词库下载跳转次数过多")

    def _close(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None
        self.transfer = None
        if self.response:
            self.response.close()
            self.response = None

    def _expire(self, response):
        with self.lock:
            if response is self.response:
                self._close()

    def read(self, payload):
        if self.ctx.current_role() != "admin" or not self.ctx.is_loopback() or not self.ctx.can_write():
            raise PluginError("forbidden", "仅本机管理员可下载词库")
        permissions.require_permission(self.ctx.facade, "http")
        transfer = payload.get("transfer")
        if (payload.get("revision") != REVISION or not isinstance(transfer, str)
                or not re.fullmatch("[0-9a-f]{32}", transfer)):
            raise PluginError("bad_param", "词库版本或下载编号无效")
        with self.lock:
            if payload.get("close") is True and set(payload) == {"revision", "transfer", "close"}:
                if self.transfer == transfer:
                    self._close()
                return {"closed": True}
            port, offset = payload.get("proxy_port"), payload.get("offset")
            if (set(payload) - {"revision", "transfer", "offset", "proxy_port"}
                    or type(offset) is not int or not 0 <= offset < SIZE
                    or (port is not None and (type(port) is not int or not 1 <= port <= 65535))):
                raise PluginError("bad_param", "词库下载位置或本机 HTTP 代理端口无效")
            if offset and (self.transfer != transfer or self.offset != offset or self.port != port):
                raise PluginError("bad_param", "下载已过期或数据块顺序无效，请重试")
            try:
                if offset == 0:
                    self._close()
                    self.response = self._open(port)
                    self.transfer, self.port = transfer, port
                    # Release a stream even if the requesting browser disappears.
                    self.timer = Timer(240, self._expire, (self.response,))
                    self.timer.daemon = True
                    self.timer.start()
                length = min(BLOCK, SIZE - offset)
                block = self.response.read(length)
                self.offset = offset + len(block)
                eof = self.offset == SIZE
                if len(block) != length or (eof and self.response.read(1)):
                    raise PluginError("bad_file", "词库文件大小与指定版本不符")
                if eof:
                    self._close()
                return {"offset": offset, "block": base64.urlsafe_b64encode(block).decode("ascii"), "eof": eof}
            except PluginError:
                self._close()
                raise
            except Exception:
                self._close()
                raise PluginError("bad_file", "读取失败，请检查网络或本机 HTTP 代理端口") from None


def setup(ctx):
    ctx.register_capability("tag_snapshot.read", AnimaTags(ctx).read, kind="action", scope="local", admin_only=True)
