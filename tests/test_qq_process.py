"""QQ optional package process isolation, media limits and management lifecycle."""
from __future__ import annotations

import base64
import binascii
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import hashlib
import hmac
import http.client
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import urllib.parse
import zipfile
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
GROUP = "12345678"
MAX_IMAGE = 8 * 1024 * 1024
PREFIXES = ("qqcollect", "qqinbox")


def api_graph(prompt="a cat"):
    return json.dumps({
        "1": {"class_type": "KSampler", "inputs": {"seed": 42, "steps": 20, "cfg": 7,
                                                    "positive": ["2", 0], "negative": ["3", 0]}},
        "2": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt}},
        "3": {"class_type": "CLIPTextEncode", "inputs": {"text": "lowres"}},
        "4": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}},
    })


def png_bytes(prompt="a cat", *, color=(10, 20, 30), exact_size=None):
    from PIL import Image, PngImagePlugin

    info = PngImagePlugin.PngInfo()
    info.add_text("prompt", api_graph(prompt))
    stream = io.BytesIO()
    Image.new("RGB", (32, 32), color).save(stream, "PNG", pnginfo=info)
    raw = stream.getvalue()
    if exact_size is None:
        return raw
    keyword = b"Pad\0"
    payload = exact_size - len(raw) - 12 - len(keyword)
    if payload < 0:
        raise ValueError("requested PNG size is smaller than metadata")
    chunk_body = keyword + b"x" * payload
    chunk = (struct.pack(">I", len(chunk_body)) + b"tEXt" + chunk_body
             + struct.pack(">I", zlib.crc32(b"tEXt" + chunk_body) & 0xFFFFFFFF))
    result = raw[:-12] + chunk + raw[-12:]
    if len(result) != exact_size:
        raise AssertionError("PNG size construction failed")
    return result


class MockQCE:
    def __init__(self, token):
        self.token = token
        self.messages = {}
        self.calls = []
        self._server = None
        self._thread = None

    def start(self):
        state = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _json(self, code, obj):
                raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                try:
                    self.wfile.write(raw)
                except OSError:
                    pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                if self.path == "/api/messages/fetch":
                    if self.headers.get("Authorization") != "Bearer " + state.token:
                        return self._json(401, {"error": "unauthorized"})
                    body = json.loads(raw.decode("utf-8") or "{}")
                    code = str((body.get("peer") or {}).get("peerUid") or "")
                    window = body.get("filter") or {}
                    start, end = int(window.get("startTime") or 0), int(window.get("endTime") or 0)
                    page, limit = int(body.get("page") or 1), int(body.get("limit") or 1000)
                    state.calls.append({"code": code, "start": start, "end": end, "page": page})
                    rows = sorted(
                        (item for item in state.messages.get(code, [])
                         if start <= int(item.get("msgTime") or 0) < end),
                        key=lambda item: int(item.get("msgTime") or 0),
                    )
                    total = len(rows)
                    pages = (total + limit - 1) // limit if total else 0
                    offset = (page - 1) * limit
                    self._json(200, {"data": {
                        "totalCount": total, "totalPages": pages,
                        "messages": rows[offset:offset + limit], "hasNext": page < pages,
                    }})
                    return
                if self.path == "/get_group_msg_history":
                    self._json(200, {"status": "ok", "data": {"messages": [
                        {"message": [{"type": "image", "data": {"url": "http://invalid/?rkey=RKEY"}}]}
                    ]}})
                    return
                self._json(404, {"error": "not found"})

        self._server = ThreadingHTTPServer((HOST, 0), Handler)
        self._server.daemon_threads = True
        self.base = "http://127.0.0.1:%d" % self._server.server_port
        self._thread = threading.Thread(target=self._server.serve_forever, args=(0.02,), daemon=True)
        self._thread.start()
        return self

    def stop(self):
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(3)


def wire(port, secret, path, data):
    raw = json.dumps(data).encode()
    stamp, nonce = str(int(time.time())), secrets.token_hex(16)
    message = f"request\n{path}\n{stamp}\n{nonce}\n".encode() + raw
    signature = hmac.new(bytes.fromhex(secret), message, hashlib.sha256).hexdigest()
    client = http.client.HTTPConnection(HOST, port, timeout=8)
    try:
        client.request("POST", path, raw, {
            "Content-Type": "application/json", "X-Studio-Time": stamp,
            "X-Studio-Nonce": nonce, "X-Studio-Signature": signature,
        })
        with client.getresponse() as response:
            if response.status != 200:
                raise AssertionError(f"{path}: HTTP {response.status}: {response.read()!r}")
            return json.loads(response.read())
    finally:
        client.close()


class QQProcessTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global app, config, plugins, permissions, plugin_packages, plugin_logs, server, run_api, CliError
        cls.stack = ExitStack()
        cls.addClassCleanup(cls.stack.close)
        artifacts = Path(cls.stack.enter_context(
            tempfile.TemporaryDirectory(prefix="qa-qq-process-artifacts-")))

        release_zip = artifacts / "source-release.zip"
        subprocess.run(
            [sys.executable, "-I", "-B", "-X", "utf8", str(ROOT / "tools/source_release.py"),
             "--out", str(release_zip)],
            cwd=ROOT, check=True, capture_output=True, timeout=180,
        )
        cls.package_bytes = {}
        for pid in PREFIXES:
            package = artifacts / f"{pid}.zip"
            subprocess.run(
                [sys.executable, "-I", "-B", "-X", "utf8", str(ROOT / "tools/plugin_package.py"),
                 "build", "--plugin", pid, "--out", str(package)],
                cwd=ROOT, check=True, capture_output=True, timeout=180,
            )
            cls.package_bytes[pid] = package.read_bytes()

        app = Path(cls.stack.enter_context(
            tempfile.TemporaryDirectory(prefix="qa-qq-process-app-")))
        with zipfile.ZipFile(release_zip) as archive:
            for info in archive.infolist():
                if info.is_dir():
                    continue
                name = info.filename
                if not name.startswith("agent-bridge/") or ".." in Path(name).parts:
                    raise AssertionError(f"unsafe release entry: {name}")
                relative = name[len("agent-bridge/"):]
                target = app / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.read(info))
        if (app / "plugins/qqcollect").exists() or (app / "plugins/qqinbox").exists():
            raise AssertionError("optional QQ packages remain in the source release")
        cls.stack.enter_context(patch.dict(os.environ))
        for key in list(os.environ):
            if key.upper().startswith((
                    "AGENT_BRIDGE_", "INTAKE_", "EXTRACTOR_", "TAG_LIBRARY_", "PREVIZ_", "COMFY")):
                del os.environ[key]
        bootstrap = app / "bootstrap-home"
        bootstrap.mkdir()
        (bootstrap / "config.json").write_text("{}", encoding="utf-8")
        os.environ.update(AGENT_BRIDGE_ROOT=str(app), AGENT_BRIDGE_HOME=str(bootstrap))
        cls.stack.enter_context(patch.object(sys, "path", [str(app / "py"), str(app / "web"), *sys.path]))
        cls.stack.enter_context(patch.dict(sys.modules))
        for name in list(sys.modules):
            if name == "agentbridge" or name.startswith(("agentbridge.", "agentbridge_plugin_")):
                del sys.modules[name]
        from agentbridge import config, permissions, plugin_logs, plugin_packages, plugins
        from agentbridge.output import CliError
        from agentbridge.services import run_api
        import server
        if config.ROOT != app:
            raise AssertionError("host root is not isolated")
        if not (app / "MANIFEST.json").is_file() or not (app / "tools/optional-plugins.json").is_file():
            raise AssertionError("source release lacks optional package inventory")

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.home = Path(self.stack.enter_context(
            tempfile.TemporaryDirectory(prefix="qa-qq-process-home-")))
        (self.home / "config.json").write_text("{}", encoding="utf-8")
        self.stack.enter_context(patch.dict(
            os.environ, AGENT_BRIDGE_HOME=str(self.home), AGENT_BRIDGE_ROOT=str(app)))
        self.stack.enter_context(patch.object(config, "CONFIG_PATH", self.home / "config.json"))
        config.reset_cache()
        plugin_logs.reset()
        self.retire_all()
        plugins._loaded = None
        plugins._capability_index = (None, {})
        plugins._errors = []
        self.stack.enter_context(plugins.request_context("admin", HOST))
        self.assertEqual(plugins.errors(), [])
        self.assertNotIn("qqcollect", {item["id"] for item in plugins.snapshot()["catalog"]})
        self.assertNotIn("qqinbox", {item["id"] for item in plugins.snapshot()["catalog"]})

    def tearDown(self):
        self.retire_all()
        for name in (*PREFIXES, "sdk_demo"):
            folder = app / "plugins" / name
            if folder.exists():
                resolved = folder.resolve()
                if not resolved.is_relative_to((app / "plugins").resolve()):
                    raise AssertionError("cleanup target escaped plugins")
                shutil.rmtree(folder)

    def retire_all(self):
        loaded = plugins._loaded or []
        for ctx in list(loaded):
            try:
                plugins._retire(ctx)
            except Exception:
                pass
        plugins._loaded = []
        plugins._capability_index = ([], {})

    @contextmanager
    def error(self, code):
        with self.assertRaises(CliError) as caught:
            yield
        self.assertEqual(caught.exception.code, code, caught.exception.message)

    def manage(self, action="", **body):
        if action:
            response = server.API["POST", "/api/plugins/" + action]({}, body)
        else:
            response = server.API["GET", "/api/plugins"]({})
        self.assertEqual(response[0], 200, response)
        return json.loads(response[-1])["data"]

    def install(self, *pids):
        for pid in pids:
            raw = self.package_bytes[pid]
            result = self.manage(
                "install-local",
                archive_base64=base64.b64encode(raw).decode("ascii"),
                confirm=True,
            )
            self.assertEqual((result["id"], result["installed"]), (pid, True))
        self.assertEqual(plugins.errors(), [])

    def managed(self, pid):
        return next(row for row in self.manage()["catalog"] if row["id"] == pid)

    def ctx(self, pid):
        return next(ctx for ctx in plugins.discover() if ctx.plugin_id == pid)

    def route(self, pid, method, name):
        path = f"/api/{pid}/{name}"
        return next(fn for owner_method, owner_path, fn in plugins.all_routes()
                    if owner_method == method and owner_path == path)

    def call(self, pid, method, name, body=None, query=None, *, role="admin", addr=HOST):
        handler = self.route(pid, method, name)
        with plugins.request_context(role, addr):
            return plugins.call_route(handler, query or {}, body if body is not None else {})

    def child(self, pid):
        ctx = self.ctx(pid)
        self.assertEqual(len(ctx._worker._children), 1)
        return next(iter(ctx._worker._children))

    def wait_for(self, predicate, timeout=8.0, message="condition"):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            last = predicate()
            if last:
                return last
            time.sleep(0.02)
        self.fail(f"{message} timed out: {last!r}")

    def static_view(self, path):
        handler = object.__new__(server.Handler)
        handler.path = path
        handler.headers = {}
        handler._role = lambda: "admin"
        handler._cookie_token_for = lambda: None
        sent = []
        handler._send = sent.append
        handler._serve_static(path)
        self.assertEqual(len(sent), 1)
        self.assertEqual(len(sent[0]), 3)
        return sent[0]

    def assert_generation_works(self):
        with patch.object(run_api, "ComfyClient", autospec=True) as client:
            client.return_value.submit.return_value = "prompt-ok"
            queued = plugins.call_capability("run.submit", {"workflow": "moss"}, plugin="run")["result"]
            self.assertEqual(queued["prompt_id"], "prompt-ok")
            client.return_value.submit.assert_called_once()

    def test_release_absent_lazy_panel_and_process_identity(self):
        snapshot = plugins.snapshot()
        self.assertFalse(any(pid in item["id"] for item in snapshot["catalog"] for pid in PREFIXES))
        self.assertFalse([panel for panel in snapshot["panels"] if panel["plugin_id"] in PREFIXES])
        self.assertFalse([row for row in plugins.all_routes() if row[1].startswith(("/api/qqcollect/", "/api/qqinbox/"))])
        self.assertIn("items", plugins.call_capability("gallery.list", {}, plugin="gallery")["result"])
        self.assert_generation_works()

        self.install(*PREFIXES)
        for pid in PREFIXES:
            ctx = self.ctx(pid)
            self.assertEqual(ctx._worker.idle, [])
            self.assertEqual(ctx._worker._children, set())
            self.assertEqual(self.managed(pid)["status"], "loaded")
            panels = [panel for panel in plugins.panels() if panel["plugin_id"] == pid]
            self.assertEqual(len(panels), 1)
            self.assertEqual(panels[0]["url"], f"/plugin/{pid}/")
            self.assertTrue(any(prefix == f"/plugin/{pid}" for prefix, _ in plugins.all_statics()))
            status, headers, payload = self.static_view(f"/plugin/{pid}/")
            self.assertEqual(status, 200)
            self.assertEqual(headers["Content-Type"], "text/html; charset=utf-8")
            self.assertIn("default-src 'none'", headers["Content-Security-Policy"])
            self.assertEqual(payload.path, app / "plugins" / pid / "static/index.html")
            self.assertEqual(self.ctx(pid)._worker._children, set())

        status = self.call("qqcollect", "GET", "status")
        self.assertEqual(status["job"]["state"], "idle")
        child = self.child("qqcollect")
        pid = child.proc.pid
        self.assertNotEqual(pid, os.getpid())
        self.assertIsNone(child.proc.poll())
        self.assertEqual(self.call("qqcollect", "GET", "status")["job"]["state"], "idle")
        self.assertEqual(self.child("qqcollect").proc.pid, pid)
        with ThreadPoolExecutor(max_workers=4) as pool:
            concurrent = list(pool.map(
                lambda _: self.call("qqcollect", "GET", "status")["job"]["state"], range(8)))
        self.assertEqual(concurrent, ["idle"] * 8)
        self.assertEqual(self.child("qqcollect").proc.pid, pid)

        self.assertFalse(self.call("qqinbox", "GET", "status")["running"])
        inbox_child = self.child("qqinbox")
        self.assertNotEqual(inbox_child.proc.pid, pid)
        self.assertIsNone(inbox_child.proc.poll())

        plugins.set_enabled("qqinbox", False)
        self.wait_for(lambda: inbox_child.proc.poll() is not None, message="qqinbox disable reap")
        self.assertFalse([row for row in plugins.all_routes() if row[1].startswith("/api/qqinbox/")])
        self.assertEqual(self.call("qqcollect", "GET", "status")["job"]["state"], "idle")
        self.assert_generation_works()
        self.assertTrue(plugins.set_enabled("qqinbox", True)["loaded"])
        self.assertFalse(self.call("qqinbox", "GET", "status")["running"])

        for plugin_id in PREFIXES:
            for method, path, handler in plugins.all_routes():
                if path.startswith(f"/api/{plugin_id}/"):
                    self.assertTrue(handler.local_browser_only, (method, path))
        for role, addr in (("viewer", HOST), ("admin", "192.0.2.1"), (None, HOST), ("admin", None)):
            with self.subTest(role=role, addr=addr), self.error("forbidden"):
                self.call("qqcollect", "GET", "status", role=role, addr=addr)

    def test_collector_simulated_cache_8mib_media_and_oversize(self):
        self.install("qqcollect")
        token = "qq-process-test-token"
        token_file = self.home / "qce-token.json"
        token_file.write_text(json.dumps({"accessToken": token}), encoding="utf-8")
        cache = self.home / "local-cache"
        cache.mkdir()
        qce = MockQCE(token).start()
        self.addCleanup(qce.stop)
        self.call("qqcollect", "POST", "config", {
            "qce_url": qce.base, "onebot_url": qce.base, "qce_token_file": str(token_file),
            "local_cache_dirs": [str(cache)], "groups": [{"code": GROUP, "name": "测试群"}],
            "auto_enabled": False, "collect_workflows": False,
        })

        def enqueue(name, raw, mid):
            path = cache / f"{name}.png"
            path.write_bytes(raw)
            md5 = hashlib.md5(raw).hexdigest()
            qce.messages[GROUP] = [{
                "msgId": mid, "msgTime": int(time.time() * 1000) - 5000,
                "sendNickName": "Alice", "senderUin": "10001", "elements": [{
                    "elementType": 2, "picElement": {
                        "md5HexStr": md5, "fileName": path.name, "fileSize": len(raw),
                        "picWidth": 1024, "picHeight": 1024, "picSubType": 0,
                        "sourcePath": str(path), "originImageUrl": f"/img/{name}.png",
                    },
                }],
            }]
            return md5

        def collect():
            self.call("qqcollect", "POST", "start", {"mode": "days", "days": 0.1, "group": GROUP})
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                job = self.call("qqcollect", "GET", "status")["job"]
                if job.get("state") in ("done", "error", "cancelled"):
                    return job
                time.sleep(0.05)
            self.fail("collector job did not finish")

        small = png_bytes("small cat", color=(11, 22, 33))
        md5 = enqueue("small", small, "small-1")
        job = collect()
        self.assertEqual(job["state"], "done", job)
        self.assertEqual((job["kept"], job["failed"]), (1, 0), job)
        item = self.call("qqcollect", "GET", "item", query={"md5": md5})
        self.assertEqual(item["md5"], md5)
        result = self.call("qqcollect", "GET", "media", query={"md5": md5, "kind": "original"})
        self.assertEqual(result[0], 200)
        self.assertEqual(result[1], {"Content-Type": "image/png", "Cache-Control": "private, no-store"})
        self.assertEqual(result[2], small)
        stored = self.home / ".state/qqcollect/images" / GROUP / f"{md5}.png"
        original = stored.read_bytes()
        stored.write_bytes(b"not an image")
        with self.error("bad_param"):
            self.call("qqcollect", "GET", "media", query={"md5": md5, "kind": "original"})
        self.assertIsNone(self.child("qqcollect").proc.poll())
        stored.write_bytes(original)

        real_call = plugins.call_capability
        captured = {}

        def submit(name, payload=None, *, plugin=None):
            if name == "run.submit":
                captured.update(name=name, plugin=plugin, payload=payload)
                return {"plugin": plugin, "name": name, "result": {
                    "prompt_id": "route-prompt", "workflow": payload["workflow"], "status": "queued",
                }}
            return real_call(name, payload, plugin=plugin)

        with patch.object(plugins, "call_capability", side_effect=submit):
            submitted = self.call("qqcollect", "POST", "run", {
                "md5": md5, "workflow": "moss", "positive": "from scoped route",
                "negative": "bad", "seed_mode": "keep",
            })
        self.assertEqual(submitted["prompt_id"], "route-prompt")
        self.assertEqual((captured["plugin"], captured["name"]), ("run", "run.submit"))
        self.assertEqual(captured["payload"]["workflow"], "moss")
        self.assertEqual(captured["payload"]["params"]["positive"], "from scoped route")

        exact = png_bytes("edge cat", color=(44, 55, 66), exact_size=MAX_IMAGE)
        edge_md5 = enqueue("edge", exact, "edge-1")
        job = collect()
        self.assertEqual(job["state"], "done", job)
        self.assertEqual((job["kept"], job["too_large"]), (1, 0), job)
        result = self.call("qqcollect", "GET", "media", query={"md5": edge_md5, "kind": "original"})
        self.assertEqual(result[0], 200)
        self.assertEqual(result[1]["Cache-Control"], "private, no-store")
        self.assertEqual(result[2], exact)

        too_big = png_bytes("too big", color=(77, 88, 99), exact_size=MAX_IMAGE + 1)
        enqueue("huge", too_big, "huge-1")
        job = collect()
        self.assertEqual(job["state"], "done", job)
        self.assertEqual((job["kept"], job["too_large"]), (0, 1), job)
        self.assertIsNone(self.child("qqcollect").proc.poll())
        self.assertEqual(self.call("qqcollect", "GET", "status")["counts"]["images"], 2)

        with self.error("bad_param"):
            self.call("qqcollect", "POST", "ingest/batch", {"md5s": [md5] * 41, "targets": ["x"],
                                                             "slug": "", "tags": [], "keep_original": False})
        self.assertEqual(self.call("qqcollect", "GET", "status")["counts"]["images"], 2)

    def test_inbox_receiver_background_and_8mib_large_post(self):
        self.install("qqinbox")
        secret = "0123456789abcdef" * 4
        with socket.socket() as probe:
            probe.bind((HOST, 0))
            port = probe.getsockname()[1]
        started = self.call("qqinbox", "POST", "start", {
            "groups": [GROUP], "secret": secret, "port": port,
        })
        self.assertTrue(started["running"])
        self.assertNotIn(secret, json.dumps(started))

        raw = png_bytes("receiver cat", color=(5, 6, 7))
        encoded = base64.b64encode(raw).decode("ascii")
        permit = wire(port, secret, "/v1/permit", {
            "group": GROUP, "challenge": secrets.token_hex(16),
        })
        run_id = permit["run"]
        event = {"group": GROUP, "run": run_id, "id": "1:0", "sender": "10001",
                 "image_b64": encoded}
        self.assertEqual(wire(port, secret, "/v1/event", event), {"accepted": True})
        self.assertEqual(wire(port, secret, "/v1/event", event), {"accepted": False})
        rows = self.wait_for(lambda: self.call("qqinbox", "GET", "items")["items"], message="inbox item")
        self.assertEqual(len(rows), 1)
        uid = rows[0]["id"]
        detail = self.call("qqinbox", "POST", "detail", {"id": uid})
        self.assertEqual(detail["meta"]["positive"], "receiver cat")
        self.assertTrue(detail["meta"]["preview_b64"])
        status = self.call("qqinbox", "GET", "status")
        self.assertEqual(status["pending"], 1)
        self.assertEqual(status["media_bytes"], len(raw))
        self.assertEqual(status["counts"]["duplicate"], 1)

        edge = png_bytes("inspect edge", color=(8, 9, 10), exact_size=MAX_IMAGE)
        edge_b64 = base64.b64encode(edge).decode("ascii")
        inspected = self.call("qqinbox", "POST", "inspect", {"image_b64": edge_b64})
        self.assertEqual(inspected["positive"], "inspect edge")
        self.assertLessEqual(len(edge_b64), 4 * ((MAX_IMAGE + 2) // 3))

        too_big = b"x" * (MAX_IMAGE + 1)
        with self.error("bad_param"):
            self.call("qqinbox", "POST", "inspect", {"image_b64": base64.b64encode(too_big).decode("ascii")})
        self.assertEqual(self.call("qqinbox", "GET", "status")["pending"], 1)
        child = self.child("qqinbox")
        self.assertIsNone(child.proc.poll())
        self.assertEqual(getattr(self.route("qqinbox", "POST", "approve"), "max_body", None), 24 * 1024 * 1024)

        real_call = plugins.call_capability
        captured = {}

        def contribute(name, payload=None, *, plugin=None):
            if name == "asset.contribute":
                captured["name"] = name
                captured["plugin"] = plugin
                captured["payload"] = payload
                return {"plugin": plugin, "name": name, "result": {
                    "id": 71, "duplicate": False, "has_original": True,
                    "preview_ready": True, "legacy_status": "disabled",
                }}
            return real_call(name, payload, plugin=plugin)

        with patch.object(plugins, "call_capability", side_effect=contribute):
            manual = self.call("qqinbox", "POST", "approve", {
                "confirm": True, "targets": ["prompts"], "positive": "manual large image",
                "media": "attachment", "keep_original": True, "image_b64": edge_b64,
            })
        self.assertEqual(manual["id"], 71)
        self.assertEqual(captured["plugin"], "intake")
        self.assertEqual(captured["name"], "asset.contribute")
        self.assertEqual(base64.b64decode(captured["payload"]["image_b64"]), edge)
        self.assertEqual(captured["payload"]["targets"], ["prompts"])
        self.assertEqual(self.call("qqinbox", "GET", "status")["pending"], 1)
        self.assertFalse(self.call("qqinbox", "POST", "stop", {})["running"])
        with socket.socket() as probe:
            probe.bind((HOST, port))

    def test_fault_timeout_recovery_and_neighbor_work(self):
        self.install("qqcollect", "qqinbox")
        shutil.copytree(app / "examples/plugins/sdk_demo", app / "plugins/sdk_demo")
        plugins.discover(refresh=True)
        self.assertEqual(plugins.errors(), [])
        self.assertEqual(plugins.call_capability("sdk_demo.count")["result"], {"count": 0})
        self.assertEqual(self.call("qqinbox", "GET", "status")["running"], False)
        self.assertEqual(self.call("qqcollect", "GET", "status")["job"]["state"], "idle")

        qqinbox_child = self.child("qqinbox")
        qqinbox_pid = qqinbox_child.proc.pid
        qqcollect_child = self.child("qqcollect")
        qqcollect_child.proc.kill()
        qqcollect_child.proc.wait(timeout=5)
        faulty = self.wait_for(
            lambda: (self.managed("qqcollect").get("fault") or {}).get("code") == "worker_crashed"
            and self.managed("qqcollect"),
            message="qqcollect worker_crashed marker")
        self.assertEqual(faulty["status"], "disabled")
        self.assertEqual(faulty["fault"], {"stage": "call", "code": "worker_crashed"})
        self.assertFalse([row for row in plugins.all_routes() if row[1].startswith("/api/qqcollect/")])

        self.assertEqual(self.child("qqinbox").proc.pid, qqinbox_pid)
        self.assertFalse(self.call("qqinbox", "GET", "status")["running"])
        self.assertEqual(plugins.call_capability("sdk_demo.count")["result"], {"count": 0})
        with patch.object(run_api, "ComfyClient", autospec=True) as client:
            client.return_value.submit.return_value = "prompt-ok"
            queued = plugins.call_capability("run.submit", {"workflow": "moss"}, plugin="run")["result"]
            self.assertEqual(queued["prompt_id"], "prompt-ok")
            client.return_value.submit.assert_called_once()

        restored = plugins.set_enabled("qqcollect", True)
        self.assertTrue(restored["loaded"])
        self.assertIsNone(self.managed("qqcollect").get("fault"))
        self.assertEqual(self.call("qqcollect", "GET", "status")["job"]["state"], "idle")
        self.assertNotEqual(self.child("qqcollect").proc.pid, qqcollect_child.proc.pid)

        inbox_ctx = self.ctx("qqinbox")
        inbox_ctx._worker.timeout = 0.2

        real_call = plugins.call_capability

        def slow_call(name, payload=None, *, plugin=None):
            if name == "asset.libraries":
                time.sleep(0.8)
                return {"plugin": plugin, "name": name, "result": {"libraries": []}}
            return real_call(name, payload, plugin=plugin)

        started = time.monotonic()
        with patch.object(plugins, "call_capability", side_effect=slow_call), self.error("worker_timeout"):
            self.call("qqinbox", "GET", "libraries")
        self.assertLess(time.monotonic() - started, 0.8)
        timed_out = self.wait_for(
            lambda: (self.managed("qqinbox").get("fault") or {}).get("code") == "worker_timeout"
            and self.managed("qqinbox"),
            message="qqinbox worker_timeout marker")
        self.assertEqual(timed_out["status"], "disabled")
        self.assertEqual(timed_out["fault"], {"stage": "call", "code": "worker_timeout"})
        self.assertEqual(self.call("qqcollect", "GET", "status")["job"]["state"], "idle")
        self.assertEqual(plugins.call_capability("sdk_demo.count")["result"], {"count": 0})

        self.assertTrue(plugins.set_enabled("qqinbox", True)["loaded"])
        self.assertFalse(self.call("qqinbox", "GET", "status")["running"])
        self.assertIsNone(self.managed("qqinbox").get("fault"))

    def test_legacy_data_auto_resume_uninstall_archive_and_reinstall(self):
        state = self.home / ".state"
        (state / "qqinbox").mkdir(parents=True)
        filters = {"blacklist": ["12345"], "starred": ["67890"]}
        (state / "qqinbox/filters.json").write_text(json.dumps(filters), encoding="utf-8")
        (state / "qqcollect").mkdir(parents=True)
        (state / "qqcollect/config.json").write_text(json.dumps({
            "blacklist": ["22222"], "starred": ["33333"], "auto_enabled": True,
            "auto_interval_minutes": 5,
        }), encoding="utf-8")

        self.install("qqinbox", "qqcollect")
        collect_ctx = self.ctx("qqcollect")
        self.wait_for(lambda: bool(collect_ctx._worker._children), message="auto resume worker")
        self.assertEqual(self.call("qqcollect", "GET", "status")["config"]["blacklist"], ["22222"])
        self.assertEqual(self.call("qqinbox", "GET", "status")["blacklist"], ["12345"])

        inbox_ctx = self.ctx("qqinbox")
        secret = "0123456789abcdef" * 4
        with socket.socket() as probe:
            probe.bind((HOST, 0))
            port = probe.getsockname()[1]
        self.assertTrue(self.call("qqinbox", "POST", "start", {
            "groups": [GROUP], "secret": secret, "port": port,
        })["running"])
        inbox_child = self.child("qqinbox")
        inbox_pid = inbox_child.proc.pid
        removed = self.manage("uninstall", id="qqinbox", confirm=True)
        self.assertTrue(removed["removed"])
        self.assertFalse(removed["data_archive"])
        self.assertIsNotNone(inbox_child.proc.poll())
        self.assertEqual(json.loads((state / "qqinbox/filters.json").read_text(encoding="utf-8")), filters)
        self.assertFalse((app / "plugins/qqinbox").exists())
        with socket.socket() as probe:
            probe.bind((HOST, port))
        self.assertFalse([row for row in plugins.all_routes() if row[1].startswith("/api/qqinbox/")])
        self.assertTrue(next(row for row in self.manage()["catalog"]
                             if row["id"] == "qqinbox")["can_restore"])

        restored = self.manage("restore", id="qqinbox", confirm=True)
        self.assertTrue(restored["restored"])
        if not restored.get("loaded"):
            self.assertTrue(self.manage("enable", id="qqinbox")["loaded"])
        self.assertEqual(self.call("qqinbox", "GET", "status")["blacklist"], ["12345"])
        self.assertNotEqual(self.child("qqinbox").proc.pid, inbox_pid)

        archived = self.manage("uninstall", id="qqinbox", confirm=True, archive_data=True)
        self.assertTrue(archived["removed"])
        self.assertTrue(archived["data_archive"])
        archive_root = state / "plugin-data-removed" / archived["data_archive"]
        self.assertEqual(json.loads((archive_root / "qqinbox/filters.json").read_text(encoding="utf-8")), filters)
        self.assertFalse((state / "qqinbox").exists())
        self.assertFalse((app / "plugins/qqinbox").exists())

        shutil.copytree(archive_root / "qqinbox", state / "qqinbox")
        self.install("qqinbox")
        if not self.managed("qqinbox")["loaded"]:
            self.assertTrue(self.manage("enable", id="qqinbox")["loaded"])
        self.assertEqual(self.call("qqinbox", "GET", "status")["blacklist"], ["12345"])

        collect_child = self.child("qqcollect")
        removed_collect = self.manage("uninstall", id="qqcollect", confirm=True)
        self.assertTrue(removed_collect["removed"])
        self.assertIsNotNone(collect_child.proc.poll())
        self.assertTrue((state / "qqcollect/config.json").is_file())
        self.assertTrue(self.manage("restore", id="qqcollect", confirm=True)["restored"])
        if not self.managed("qqcollect")["loaded"]:
            self.assertTrue(self.manage("enable", id="qqcollect")["loaded"])
        self.assertEqual(self.call("qqcollect", "GET", "status")["config"]["blacklist"], ["22222"])
        self.assertIsNone(self.managed("qqcollect").get("fault"))


if __name__ == "__main__":
    unittest.main()
