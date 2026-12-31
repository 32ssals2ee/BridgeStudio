"""按请求提供固定的公开标签快照字节流。素材中心负责校验并合并。"""
from threading import Event
from urllib.parse import urljoin

from agentbridge import permissions, plugins
from agentbridge.output import CliError

REVISION = "3819f8341e6675df3b0034bcdab37b0de9f6c56e"
URL = f"https://huggingface.co/datasets/freedumb2000/anima-tagger-artifacts/resolve/{REVISION}/tags.sqlite"


class AnimaTags:
    def __init__(self, ctx):
        self.facade = ctx.facade
        self.retired = Event()

    def available(self, revision):
        return (not self.retired.is_set() and revision == REVISION
                and self.facade.has("http") and "https://huggingface.co" in self.facade.declared().get("http", ()))

    def _checked_url(self, url):
        # 已签名的 CDN 链接可能较长。每跳都按精确来源核对，不把查询串写入日志。
        origin = permissions.url_origin(url, max_length=16384)
        if (not origin or "\\" in url or not origin.startswith("https://")
                or not (origin == "https://huggingface.co" or origin.endswith((".huggingface.co", ".hf.co")))):
            raise CliError("bad_file", "词库下载地址异常，已中止")
        if origin not in self.facade.declared().get("http", ()):
            self.facade.deny("http", "词库下载来源未获授权", origin)
        return url

    def open(self, revision, port):
        # 在请求线程授权；后台线程只接收指定版本的流。
        if not plugins.is_local_admin_context() or not plugins.can_write() or plugins.browser_session_revoked():
            raise CliError("forbidden", "仅本机管理员可下载词库")
        if port is not None and (type(port) is not int or not 1 <= port <= 65535):
            raise CliError("bad_param", "请填写有效的本机 HTTP 代理端口")
        permissions.require_permission(self.facade, "http")
        if not self.available(revision):
            raise CliError("source_unavailable", "当前版本的在线标签来源不可用")
        return self._stream(port)

    def _stream(self, port):
        import requests
        url = URL
        with requests.Session() as session:
            # 禁用自动凭据，保留已有的本机和系统代理选择。
            session.trust_env = False
            if port:
                session.proxies = {"https": f"http://127.0.0.1:{port}"}
            else:
                session.proxies = requests.utils.get_environ_proxies(url)
            for _ in range(6):
                if not self.available(REVISION):
                    raise CliError("source_unavailable", "在线标签来源已停用")
                with session.get(self._checked_url(url), stream=True, timeout=(12, 25), allow_redirects=False,
                                 headers={"Accept-Encoding": "identity"}) as response:
                    if response.is_redirect:
                        url = urljoin(url, response.headers["Location"])
                        continue
                    if response.status_code != 200:
                        raise CliError("bad_file", f"Hugging Face 下载失败（HTTP {response.status_code}）")
                    yield from response.iter_content(128 * 1024)
                    return
        raise CliError("bad_file", "词库下载跳转次数过多")


def setup(ctx):
    source = AnimaTags(ctx)
    ctx.register_retire(source.retired.set)
    ctx.provide_service("anima_tags.snapshot.v1", source)
