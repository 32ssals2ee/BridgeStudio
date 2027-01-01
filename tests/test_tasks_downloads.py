"""统一任务中心与模型下载队列（K-06 / K-05）。"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "py")]
TEMP = tempfile.TemporaryDirectory(dir=ROOT / "tests")
unittest.addModuleCleanup(TEMP.cleanup)
HOME = Path(TEMP.name)
for _key in list(os.environ):
    if _key.startswith(("AGENT_BRIDGE_",)):
        del os.environ[_key]
os.environ.update(AGENT_BRIDGE_HOME=str(HOME), AGENT_BRIDGE_ROOT=str(ROOT))
(HOME / "config.json").write_text("{}", encoding="utf-8")

from agentbridge import config, downloads, instances, plugins, tasks  # noqa: E402
from agentbridge.output import CliError  # noqa: E402


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        srv = self.server
        srv.requests.append({"path": self.path, "range": self.headers.get("Range")})
        if self.path.startswith("/missing") and not getattr(srv, "missing_ok", False):
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path.startswith("/slowheaders") and getattr(srv, "header_delay", 0):
            time.sleep(srv.header_delay)
        data = srv.payload
        if self.path in ("/short", "/partial", "/empty"):
            self.send_response(206 if self.path == "/partial" else 200)
            if self.path == "/partial":
                self.send_header("Content-Range", f"bytes 0-9/{len(data)}")
            length = {"/empty": 0, "/partial": 10, "/short": len(data)}[self.path]
            self.send_header("Content-Length", str(length))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data[:min(10, length)])
            self.close_connection = True
            return
        rng = self.headers.get("Range")
        start = 0
        if rng and rng.startswith("bytes="):
            try:
                start = int(rng[6:].split("-", 1)[0])
            except ValueError:
                start = 0
        if start >= len(data) and data:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{len(data)}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = data[start:]
        self.send_response(206 if start else 200)
        if start:
            self.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        step = 16 * 1024
        try:
            for i in range(0, len(body), step):
                self.wfile.write(body[i:i + step])
                self.wfile.flush()
                if srv.delay:
                    time.sleep(srv.delay)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass


class DownloadTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.server.daemon_threads = True
        cls.server.requests = []
        cls.server.payload = bytes((i * 37) % 256 for i in range(160 * 1024))
        cls.server.delay = 0
        cls.server.header_delay = 0
        cls.server.missing_ok = False
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        downloads.reset_for_tests()
        config.reset_cache()
        (HOME / "config.json").write_text("{}", encoding="utf-8")
        self.allowed = HOME / "models"
        self.allowed.mkdir(exist_ok=True)
        config.update(lambda c: c.__setitem__("download_dirs", [str(self.allowed)]))
        self.server.requests = []
        self.server.delay = 0
        self.server.header_delay = 0
        self.server.missing_ok = False
        self.server.payload = bytes((i * 37) % 256 for i in range(160 * 1024))

    def _url(self):
        return f"http://127.0.0.1:{self.port}/file"

    def test_short_empty_and_partial_responses_never_publish(self):
        for kind in ("short", "partial", "empty"):
            with self.subTest(kind=kind):
                name = f"{kind}.bin"
                job = downloads.enqueue(f"http://127.0.0.1:{self.port}/{kind}", self.allowed, name)
                result = downloads.wait(job["id"])
                self.assertEqual(result["status"], "failed", result)
                self.assertIn(result["error_code"], ("incomplete", "bad_range"))
                self.assertFalse((self.allowed / name).exists())

    def test_cancel_during_checksum_does_not_publish(self):
        expected = hashlib.sha256(self.server.payload).hexdigest()
        started = threading.Event()
        release = threading.Event()
        real = hashlib.sha256()

        class DelayedHash:
            def update(self, chunk):
                started.set()
                release.wait(5)
                real.update(chunk)

            def hexdigest(self):
                return real.hexdigest()

        with patch.object(downloads.hashlib, "sha256", return_value=DelayedHash()):
            job = downloads.enqueue(self._url(), self.allowed, "cancel-hash.bin", expected_sha256=expected)
            self.assertTrue(started.wait(5))
            worker = threading.Thread(target=downloads.cancel, args=(job["id"],))
            worker.start()
            try:
                self.assertEqual(downloads.wait(job["id"], 2)["status"], "cancelled")
            finally:
                release.set()
                worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(downloads.get_download(job["id"])["status"], "cancelled")
        self.assertFalse((self.allowed / "cancel-hash.bin").exists())
        self.assertFalse((self.allowed / "cancel-hash.bin.part").exists())

    def test_archive_waits_for_download_and_reused_id_starts_clean(self):
        spec = {"id": "archive", "name": "Archive", "comfy_url": "http://127.0.0.1:18189"}
        instances.add_instance(spec)
        instances.switch_instance("archive")
        self.server.header_delay = 0.5
        job = downloads.enqueue(f"http://127.0.0.1:{self.port}/slowheaders", self.allowed, "archive.bin")
        try:
            with self.assertRaises(CliError) as caught:
                instances.delete_instance("archive", confirm=True)
            self.assertEqual(caught.exception.code, "download_busy")
            self.assertEqual(downloads.wait(job["id"])["status"], "done")
            self.assertTrue(instances.delete_instance("archive", confirm=True)["archived_state"])
            instances.add_instance(spec)
            instances.switch_instance("archive")
            self.assertEqual(downloads.list_downloads(), [])
        finally:
            instances.switch_instance("default")

    def test_same_target_reserved_until_worker_finishes(self):
        self.server.header_delay = 0.35
        url = f"http://127.0.0.1:{self.port}/slowheaders"
        job = downloads.enqueue(url, self.allowed, "reserved.bin")
        try:
            with self.assertRaises(CliError) as ctx:
                downloads.enqueue(self._url(), self.allowed, "reserved.bin")
            self.assertEqual(ctx.exception.code, "download_busy")
        finally:
            downloads.wait(job["id"])

    def test_instance_switch_keeps_inflight_jobs_in_original_queue(self):
        self.server.header_delay = 0.4
        path = config.state_dir("downloads") / "jobs.json"
        instances.add_instance({"id": "second", "name": "Second", "comfy_url": "http://127.0.0.1:18188"})
        first = downloads.enqueue(f"http://127.0.0.1:{self.port}/slowheaders", self.allowed, "first.bin")
        instances.switch_instance("second")
        try:
            other = config.state_dir("downloads") / "jobs.json"
            second = downloads.enqueue(self._url(), self.allowed, "second.bin")
            self.assertEqual(downloads.wait(second["id"])["status"], "done")
            self.assertIsNone(downloads.get_download(first["id"]))
            self.assertEqual([j["id"] for j in downloads.list_downloads()], [second["id"]])
            with self.assertRaises(CliError):
                downloads.cancel(first["id"])
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline and not (self.allowed / "first.bin").exists():
                time.sleep(0.05)
            self.assertTrue((self.allowed / "first.bin").exists())
        finally:
            instances.switch_instance("default")
            downloads.wait(first["id"])
        self.assertIsNone(downloads.get_download(second["id"]))
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["jobs"][-1]["status"], "done")
        self.assertEqual([j["id"] for j in json.loads(other.read_text(encoding="utf-8"))["jobs"]], [second["id"]])

    def test_download_with_sha256_and_atomic_rename(self):
        payload = self.server.payload
        sha = hashlib.sha256(payload).hexdigest()
        job = downloads.enqueue(self._url(), self.allowed, "model.bin", expected_sha256=sha)
        done = downloads.wait(job["id"], 15)
        self.assertEqual(done["status"], "done", done)
        self.assertEqual((self.allowed / "model.bin").read_bytes(), payload)
        self.assertFalse((self.allowed / "model.bin.part").exists())
        self.assertEqual(done["checksum"], "ok")
        saved = json.loads((config.state_dir("downloads") / "jobs.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["jobs"][-1]["id"], job["id"])
        self.assertNotIn("headers", saved["jobs"][-1])

    def test_sha_mismatch_rejected_without_final_file(self):
        job = downloads.enqueue(self._url(), self.allowed, "bad.bin", expected_sha256="0" * 64)
        done = downloads.wait(job["id"], 15)
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done["error_code"], "sha_mismatch")
        self.assertFalse((self.allowed / "bad.bin").exists())
        self.assertFalse((self.allowed / "bad.bin.part").exists())

    def test_resume_range_and_pause_cancel(self):
        payload = self.server.payload
        sha = hashlib.sha256(payload).hexdigest()
        half = len(payload) // 2
        part = self.allowed / "resume.bin.part"
        part.write_bytes(payload[:half])
        job = downloads.enqueue(self._url(), self.allowed, "resume.bin", expected_sha256=sha)
        done = downloads.wait(job["id"], 15)
        self.assertEqual(done["status"], "done", done)
        self.assertTrue(any(r["range"] for r in self.server.requests))
        self.assertEqual((self.allowed / "resume.bin").read_bytes(), payload)

        # 暂停 → 继续 → 完成
        self.server.delay = 0.01
        slow = downloads.enqueue(self._url(), self.allowed, "slow.bin")
        time.sleep(0.08)
        paused = downloads.pause(slow["id"])
        self.assertIn(paused["status"], ("paused", "done"))
        time.sleep(0.1)
        self.assertNotEqual(downloads.get_download(slow["id"])["status"], "running")
        resumed = downloads.resume(slow["id"])
        self.assertIn(resumed["status"], ("queued", "running", "done"))
        done = downloads.wait(slow["id"], 15)
        self.assertEqual(done["status"], "done", done)

        # 取消清理 .part
        slow2 = downloads.enqueue(self._url(), self.allowed, "cancel.bin")
        time.sleep(0.08)
        downloads.cancel(slow2["id"])
        cancelled = downloads.wait(slow2["id"], 10)
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertFalse((self.allowed / "cancel.bin.part").exists())
        self.assertFalse((self.allowed / "cancel.bin").exists())

    def test_validation_rejects_bad_targets_and_names(self):
        with self.assertRaises(CliError) as ctx:
            downloads.enqueue(self._url(), HOME / "outside", "x.bin")
        self.assertEqual(ctx.exception.code, "forbidden")
        for name in ("../evil.bin", "sub/x.bin", ".hidden", "CON", "bad\x01name.bin", "x" * 200):
            with self.subTest(name=name), self.assertRaises(CliError):
                downloads.enqueue(self._url(), self.allowed, name)
        with self.assertRaises(CliError):
            downloads.enqueue(("http://" + "user" + ":" + "pw" + "@127.0.0.1:1/x"), self.allowed, "a.bin")
        with self.assertRaises(CliError):
            downloads.enqueue(self._url(), self.allowed, "a.bin", expected_sha256="xyz")
        with self.assertRaises(CliError):
            downloads.enqueue(self._url(), self.allowed, "a.bin", headers={"X-Bad": "1"})
        (self.allowed / "exist.bin").write_bytes(b"old")
        with self.assertRaises(CliError) as ctx:
            downloads.enqueue(self._url(), self.allowed, "exist.bin")
        self.assertEqual(ctx.exception.code, "file_exists")

    def test_http_error_and_retry(self):
        job = downloads.enqueue(f"http://127.0.0.1:{self.port}/missing", self.allowed, "err.bin")
        done = downloads.wait(job["id"], 10)
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done["error_code"], "http_404")
        self.assertIn("404", done["error"])
        self.assertFalse((self.allowed / "err.bin").exists())
        self.server.missing_ok = True
        retried = downloads.retry(job["id"])
        self.assertIn(retried["status"], ("queued", "running", "done"))
        done = downloads.wait(job["id"], 10)
        self.assertEqual(done["status"], "done", done)
        self.assertEqual((self.allowed / "err.bin").read_bytes(), self.server.payload)

    def test_pause_during_delayed_headers_then_resume(self):
        self.server.header_delay = 0.4
        slow = downloads.enqueue(f"http://127.0.0.1:{self.port}/slowheaders",
                                 self.allowed, "race.bin")
        time.sleep(0.12)
        paused = downloads.pause(slow["id"])
        self.assertEqual(paused["status"], "paused")
        # 等响应头到达后再确认状态没有被 _run 覆盖成 running
        time.sleep(0.45)
        self.assertEqual(downloads.get_download(slow["id"])["status"], "paused")
        resumed = downloads.resume(slow["id"])
        self.assertIn(resumed["status"], ("running", "queued", "done"))
        done = downloads.wait(slow["id"], 15)
        self.assertEqual(done["status"], "done", done)
        self.assertEqual((self.allowed / "race.bin").read_bytes(), self.server.payload)

    def test_url_credentials_redacted_at_rest_and_retry_refused(self):
        url = (f"http://127.0.0.1:{self.port}/missing?"
               "token=SUPERSECRET123&x-amz-signature=SIGSECRET456&x=1")
        job = downloads.enqueue(url, self.allowed, "secret.bin")
        self.assertNotIn("SUPERSECRET123", job["url"])
        self.assertNotIn("SIGSECRET456", job["url"])
        self.assertTrue(job["url_redacted"])
        done = downloads.wait(job["id"], 10)
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done["error_code"], "http_404")
        raw = (config.state_dir("downloads") / "jobs.json").read_text(encoding="utf-8")
        self.assertNotIn("SUPERSECRET123", raw)
        self.assertNotIn("SIGSECRET456", raw)
        # 模拟服务重启：从磁盘加载脱敏任务后不能拿脱敏地址重试
        downloads.reset_for_tests()
        rows = downloads.list_downloads()
        row = next(r for r in rows if r["id"] == job["id"])
        self.assertTrue(row["url_redacted"])
        self.assertNotIn("SUPERSECRET123", row["url"])
        with self.assertRaises(CliError) as ex:
            downloads.retry(job["id"])
        self.assertIn("已脱敏", ex.exception.message)
        self.assertIn("重新添加下载", ex.exception.message)


class TaskTests(unittest.TestCase):
    def setUp(self):
        tasks.clear_done()
        tasks.cancel_all()

    def test_task_progress_and_completion(self):
        def fn(handle):
            handle.update(detail="开始", progress=10)
            time.sleep(0.05)
            handle.update(detail="一半", progress=50)
            return {"answer": 42}

        row = tasks.start("测试任务", fn, subtitle="子标题")
        done = tasks.wait(row["id"], 5)
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["result"], {"answer": 42})
        self.assertEqual(done["progress"], 50)
        self.assertTrue(any(t["id"] == row["id"] for t in tasks.list_tasks(include_done=True)))
        self.assertFalse(any(t["id"] == row["id"] for t in tasks.list_tasks(include_done=False)))

    def test_completed_result_cannot_break_task_list(self):
        class Expired(dict):
            def items(self):
                raise RuntimeError("expired")

        original = {"nested": [1]}
        good = tasks.wait(tasks.start("正常", lambda h: original, meta={"tags": []})["id"])
        original["nested"].append(object())
        self.assertEqual(good["result"], {"nested": [1]})
        good["result"]["nested"].append(object())
        good["meta"]["tags"].append(object())
        self.assertEqual(tasks.get(good["id"])["result"], {"nested": [1]})
        self.assertEqual(tasks.get(good["id"])["meta"], {"tags": []})
        for result in (float("nan"), chr(0xdc80), Expired(x=1), object()):
            done = tasks.wait(tasks.start("已执行", lambda h: result)["id"])
            self.assertEqual(done["status"], "done")
            self.assertIsNone(done["result"])
            self.assertTrue(done["result_error"])
        json.dumps(tasks.list_tasks(), ensure_ascii=False, allow_nan=False).encode()

    def test_cancel_after_commit_keeps_returned_result(self):
        committed = threading.Event()
        release = threading.Event()

        def save(handle):
            committed.set()
            release.wait(3)
            return {"saved": True}

        tid = tasks.start("保存", save)["id"]
        self.assertTrue(committed.wait(2))
        tasks.cancel(tid)
        release.set()
        done = tasks.wait(tid)
        self.assertTrue(done["cancel_requested"])
        self.assertEqual((done["status"], done["result"]), ("done", {"saved": True}))

    def test_cancel_delivered_even_if_clock_and_callback_fail(self):
        class Broken(Exception):
            def __str__(self):
                raise SystemExit(1)

        ready = threading.Event()
        seen = []

        def run(handle):
            handle.on_cancel(lambda: sys.exit(1))
            handle.on_cancel(lambda: seen.append(True))
            ready.set()
            handle.wait(3)
            raise Broken()

        tid = tasks.start("任务", run)["id"]
        self.assertTrue(ready.wait(2))
        with patch.object(tasks, "time", wraps=time) as clock, patch.object(sys, "stderr") as stream:
            clock.time.side_effect = OSError()
            stream.write.side_effect = BrokenPipeError()
            tasks.cancel(tid)
            tasks.cancel(tid)
            row = tasks.wait(tid, 2)
        self.assertEqual(seen, [True])
        self.assertEqual((row["status"], row["error_type"]), ("failed", "Broken"))
        self.assertNotIn("正在取消", row["detail"])
        self.assertIsNotNone(row["finished_at"])

    def test_reload_cancels_one_owner_and_fires_each_callback_once(self):
        prior, current = object(), object()
        started = threading.Event()
        release = threading.Event()
        callbacks = []

        def old(handle):
            handle.on_cancel(lambda: callbacks.append("registered"))
            started.set()
            if handle.wait(3):
                handle.on_cancel(lambda: callbacks.append("late"))
            release.wait(3)

        first = tasks.start("旧版", old, plugin="same", owner=prior)
        second = tasks.start("新版", lambda h: release.wait(3), plugin="same", owner=current)
        try:
            self.assertTrue(started.wait(2))
            self.assertEqual(tasks.cancel_for_plugin("same", owner=prior), 1)
            self.assertTrue(tasks.cancel(first["id"])["cancel_requested"])
            self.assertFalse(tasks.get(second["id"])["cancel_requested"])
        finally:
            release.set()
        self.assertEqual(tasks.wait(first["id"], 3)["status"], "cancelled")
        self.assertEqual(tasks.wait(second["id"], 3)["status"], "done")
        self.assertCountEqual(callbacks, ["registered", "late"])

    def test_task_cancel_and_failure_and_plugin_cleanup(self):
        started = threading.Event()

        def looping(handle):
            handle.update(detail="循环")
            started.set()
            while True:
                handle.check_cancel()
                time.sleep(0.02)

        row = tasks.start("可取消任务", looping, plugin="demo")
        self.assertTrue(started.wait(2))
        tasks.cancel(row["id"])
        done = tasks.wait(row["id"], 5)
        self.assertEqual(done["status"], "cancelled")
        self.assertTrue(done["cancel_requested"])

        row2 = tasks.start("会失败", lambda h: (_ for _ in ()).throw(ValueError("boom")), plugin="demo2")
        done2 = tasks.wait(row2["id"], 5)
        self.assertEqual(done2["status"], "failed")
        self.assertEqual(done2["error_type"], "ValueError")
        self.assertIn("boom", done2["error"])

        def wait_forever(handle):
            while True:
                handle.check_cancel()
                time.sleep(0.02)

        r3 = tasks.start("插件任务", wait_forever, plugin="demo3")
        r4 = tasks.start("另一插件", wait_forever, plugin="other")
        time.sleep(0.05)
        self.assertEqual(tasks.cancel_for_plugin("demo3"), 1)
        self.assertEqual(tasks.wait(r3["id"], 5)["status"], "cancelled")
        self.assertEqual(tasks.get(r4["id"])["status"], "running")
        tasks.cancel(r4["id"])
        tasks.wait(r4["id"], 5)
        removed = tasks.clear_done()["removed"]
        self.assertGreaterEqual(removed, 4)

    def test_plugin_activity_projects_only_current_owner_instance_and_url(self):
        cfg = {"active_instance": "gpu-a", "comfy_url": "http://127.0.0.1:8188"}
        old_owner, current_owner = object(), object()
        release = threading.Event()
        old_started, new_started = threading.Event(), threading.Event()

        def old_task(handle):
            old_started.set()
            release.wait(5)

        def new_task(handle):
            handle.update(progress=37.6)
            new_started.set()
            release.wait(5)
            return {"private": "result"}

        with patch.object(config, "load", return_value=cfg):
            old = tasks.start("旧上下文", old_task, plugin="alpha", owner=old_owner)
            current = tasks.start("当前上下文", new_task, plugin="alpha", owner=current_owner,
                                  meta={"private": "metadata"})
        try:
            self.assertTrue(old_started.wait(2))
            self.assertTrue(new_started.wait(2))
            self.assertFalse(any(key.startswith("_") for key in tasks.get(current["id"])))
            # 投影不得走完整任务序列化，后者会解析 meta/result 并返回标题、详情等负载。
            with patch.object(tasks, "_public", side_effect=AssertionError("must not serialize")), \
                 patch.object(tasks, "list_tasks", side_effect=AssertionError("must not list")):
                rows = tasks.plugin_activity(cfg, {"alpha": current_owner})
                self.assertEqual(rows, [{
                    "plugin": "alpha", "status": "running",
                    "progress": 37.6, "cancel_requested": False,
                }])
                self.assertEqual(set(rows[0]), {"plugin", "status", "progress", "cancel_requested"})
                # 同一快照 owner 精确匹配；换成旧 owner 也不会连带显示新上下文任务。
                self.assertEqual(len(tasks.plugin_activity(cfg, {"alpha": old_owner})), 1)
                self.assertEqual(tasks.plugin_activity(cfg, {"alpha": old_owner})[0]["progress"], None)
                self.assertEqual(tasks.plugin_activity(cfg, {}), [])
                self.assertEqual(tasks.plugin_activity({**cfg, "active_instance": "gpu-b"},
                                                       {"alpha": current_owner}), [])
                self.assertEqual(tasks.plugin_activity({**cfg, "comfy_url": "http://127.0.0.1:9999"},
                                                       {"alpha": current_owner}), [])

            tasks.cancel(current["id"])
            with patch.object(tasks, "list_tasks", side_effect=AssertionError("must not list")):
                cancelling = tasks.plugin_activity(cfg, {"alpha": current_owner})
            self.assertTrue(cancelling[0]["cancel_requested"])
        finally:
            release.set()
        self.assertEqual(tasks.wait(old["id"], 3)["status"], "done")
        self.assertEqual(tasks.wait(current["id"], 3)["status"], "done")
        with patch.object(tasks, "_public", side_effect=AssertionError("must not serialize")):
            self.assertEqual(tasks.plugin_activity(cfg, {"alpha": current_owner}), [])

    def test_plugin_activity_includes_queued_and_caps_newest_32_without_legacy_records(self):
        cfg = {"active_instance": "gpu-a", "comfy_url": "http://127.0.0.1:8188"}
        owner = object()
        target = (cfg["active_instance"], cfg["comfy_url"])
        injected = {}
        with tasks._lock:
            for index in range(40):
                tid = f"light-test-{index:02d}"
                injected[tid] = {
                    "plugin": "many", "status": "queued" if index % 2 else "running",
                    "progress": float(index), "cancel_requested": index == 39,
                    "_owner": owner, "_target": target, "meta": "secret", "result": "secret",
                }
            injected["light-legacy"] = {
                "plugin": "many", "status": "running", "progress": 50,
                "cancel_requested": False, "_owner": owner,
            }
            injected["light-done"] = {
                "plugin": "many", "status": "done", "progress": 100,
                "cancel_requested": False, "_owner": owner, "_target": target,
            }
            tasks._tasks.update(injected)
        try:
            with patch.object(tasks, "_public", side_effect=AssertionError("must not serialize")), \
                 patch.object(tasks, "list_tasks", side_effect=AssertionError("must not list")):
                rows = tasks.plugin_activity(cfg, {"many": owner, "other": object()})
            self.assertEqual(len(rows), tasks.MAX_ACTIVE)
            self.assertEqual(rows[0]["plugin"], "many")
            self.assertEqual(rows[0]["progress"], 39.0)
            self.assertTrue(rows[0]["cancel_requested"])
            self.assertEqual(rows[-1]["progress"], 8.0)
            self.assertTrue(all(set(row) == {"plugin", "status", "progress", "cancel_requested"}
                                for row in rows))
            self.assertNotIn(40.0, [row["progress"] for row in rows])
            self.assertNotIn(50.0, [row["progress"] for row in rows])
        finally:
            with tasks._lock:
                for tid in injected:
                    tasks._tasks.pop(tid, None)

    def test_status_route_exposes_plugin_activity_only_to_local_admin(self):
        sys.path.insert(0, str(ROOT / "web"))
        import server
        from types import SimpleNamespace

        cfg = {"active_instance": "gpu-a", "comfy_url": "http://127.0.0.1:8188"}
        owner = SimpleNamespace(plugin_id="alpha")
        started, release = threading.Event(), threading.Event()

        def task(handle):
            handle.update(progress=61.2)
            started.set()
            release.wait(5)

        with patch.object(config, "load", return_value=cfg):
            row = tasks.start("状态灯任务", task, plugin="alpha", owner=owner,
                              meta={"secret": "do not serialize"})
        try:
            self.assertTrue(started.wait(2))
            with patch.object(config, "load", return_value=cfg), \
                 patch.object(server, "_comfy_probe", return_value={"up": False}), \
                 patch.object(plugins, "discover", return_value=[owner]):
                with plugins.request_context("admin", "127.0.0.1"):
                    status, _, raw = server.api_status({})
                self.assertEqual(status, 200)
                body = json.loads(raw)["data"]
                self.assertEqual(body["plugin_tasks"], [{
                    "plugin": "alpha", "status": "running",
                    "progress": 61.2, "cancel_requested": False,
                }])
                for role, address in (("viewer", "127.0.0.1"), ("admin", "192.0.2.10"),
                                      ("viewer", "192.0.2.10"), (None, None)):
                    with self.subTest(role=role, address=address), \
                         plugins.request_context(role, address):
                        with patch.object(tasks, "plugin_activity",
                                          side_effect=AssertionError("not authorized")):
                            status, _, raw = server.api_status({})
                        self.assertEqual(status, 200)
                        self.assertNotIn("plugin_tasks", json.loads(raw)["data"])
        finally:
            release.set()
        self.assertEqual(tasks.wait(row["id"], 3)["status"], "done")


if __name__ == "__main__":
    unittest.main()
