#!/usr/bin/env python
"""Bounded file-watch acceptance checks using isolated temporary state and loopback HTTP."""
from __future__ import annotations

import copy
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time as real_time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT
sys.path[:0] = [str(REPO / "tests"), str(REPO / "py")]

import test_batch_ledger as ledger
from PIL import Image
from agentbridge import config, plugins, registry, sqlite_util
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from agentbridge.services import (
    automation_files,
    batch,
    batch_flow,
    batch_ledger,
    run_api,
    work_index,
)


CAP_PROVIDERS = {
    "batch.accept": "batch",
    "prompt.random": "prompt",
    "wordstats.count": "wordstats",
    "gallery.favorite": "gallery",
}


class FileHandler(ledger.Handler):
    def do_GET(self):
        api = self.server
        path = urlsplit(self.path).path
        if path.startswith("/object_info/"):
            cls = unquote(path.rsplit("/", 1)[1])
            api.calls.append(path)
            value = api.object_info.get(cls)
            self.reply({cls: copy.deepcopy(value)} if value else {})
            return
        super().do_GET()


def image_bytes(width=8, height=6, color=(30, 90, 150, 180), *, mode="RGBA"):
    im = Image.new(mode, (width, height), color)
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def resume_watch():
    """Fresh interpreter resumes a persisted watch/run without in-memory state."""
    root = Path(os.environ["AUTOMATION_TEST_ROOT"]).resolve()
    os.environ["AGENT_BRIDGE_HOME"] = str(root)
    os.environ["AGENT_BRIDGE_ROOT"] = str(root)
    config.ROOT = root
    config._data_root = root
    config._active_path = None
    config._cache = None
    registry._cache = None
    plugins._loaded = []
    plugins.capability_providers = lambda name: [{"plugin": "batch"}] if name == "batch.accept" else []
    errors = []

    def call_capability(name, payload=None, plugin=None):
        if name == "gallery.favorite":
            from agentbridge.services import gallery
            result = gallery.set_favorite(
                payload["file"], payload["enabled"],
                target=payload.get("target"), scope=payload.get("output_scope"),
            )
            return {"plugin": "gallery", "name": name, "result": {"favorite": result["fav"]}}
        raise CliError("capability_not_found", f"no provider for {name}")

    plugins.call_capability = call_capability
    with plugins.request_context("admin", "127.0.0.1"):
        batch_flow.drain(lambda: False, lambda stage, exc: errors.append({
            "stage": stage, "code": getattr(exc, "code", type(exc).__name__),
        }))
        listed = batch_flow.execute({"action": "list"})
        with batch_ledger._ledger() as db:
            run_count = db.execute("SELECT count(*) FROM flow_runs").fetchone()[0]
            batch_count = db.execute("SELECT count(*) FROM batches").fetchone()[0]
            ready = db.execute(
                "SELECT count(*) FROM automation_file_events WHERE state='ready'"
            ).fetchone()[0]
    print(json.dumps({
        "errors": errors,
        "runs": listed["runs"],
        "run_count": run_count,
        "batch_count": batch_count,
        "ready_events": ready,
    }, ensure_ascii=False, sort_keys=True))
    return 0 if not errors else 1


if len(sys.argv) > 1 and sys.argv[1] == "--resume-watch":
    raise SystemExit(resume_watch())


class FileTriggerAcceptance(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        use = self.stack.enter_context
        self.root = Path(use(tempfile.TemporaryDirectory(dir=REPO / "tests", prefix="flow-files-")))
        use(patch.dict(os.environ, AGENT_BRIDGE_ROOT=str(self.root), AGENT_BRIDGE_HOME=str(self.root)))
        use(patch.object(config, "ROOT", self.root))
        use(patch.object(config, "_data_root", self.root))
        use(patch.object(config, "_active_path", None))
        use(patch.object(config, "_cache", None))
        use(patch.object(registry, "_cache", None))
        use(patch.object(plugins, "_loaded", []))
        use(plugins.request_context("admin", "127.0.0.1"))

        self.local_in = self.root / "in-local"
        self.local_out = self.root / "out-local"
        self.other_in = self.root / "in-other"
        self.other_out = self.root / "out-other"
        self.watch_root = self.local_in / "incoming"
        for folder in (self.watch_root, self.local_out, self.other_in, self.other_out):
            folder.mkdir(parents=True)
        self.api = self.start_api()
        self.other_api = self.start_api()
        self.config_path = self.root / "config.json"
        self.config_path.write_text(json.dumps({
            "data_dir": str(self.root),
            "active_instance": "local",
            "local_auto_login": False,
            "queue_memory_enabled": False,
            "instances": [
                {
                    "id": "local", "comfy_url": self.api.url,
                    "input_dir": str(self.local_in), "output_dir": str(self.local_out),
                },
                {
                    "id": "other", "comfy_url": self.other_api.url,
                    "input_dir": str(self.other_in), "output_dir": str(self.other_out),
                },
            ],
        }), encoding="utf-8")
        config.load(self.config_path)

        workflows = self.root / "workflows"
        workflows.mkdir()
        (workflows / "fileflow.json").write_text(json.dumps({
            "id": "fileflow",
            "api_file": "fileflow.api.json",
            "fields": [
                {"key": "source_image", "type": "image", "node": "1", "input": "image"},
                {"key": "seed", "type": "seed", "node": "3", "input": "seed"},
            ],
        }), encoding="utf-8")
        (workflows / "fileflow.api.json").write_text(json.dumps({
            "1": {"class_type": "LoadImage", "inputs": {"image": "placeholder.png"}},
            "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}},
            "3": {"class_type": "Draw", "inputs": {"seed": 1, "text": "fixture"}},
        }), encoding="utf-8")
        (workflows / "filemodel.json").write_text(json.dumps({
            "id": "filemodel",
            "api_file": "filemodel.api.json",
            "fields": [
                {"key": "source_image", "type": "image", "node": "1", "input": "image"},
                {"key": "unet", "type": "text", "node": "3", "input": "unet_name"},
            ],
            "defaults": {"unet": "missing-model.safetensors"},
        }), encoding="utf-8")
        (workflows / "filemodel.api.json").write_text(json.dumps({
            "1": {"class_type": "LoadImage", "inputs": {"image": "placeholder.png"}},
            "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}},
            "3": {"class_type": "UNETLoader", "inputs": {"unet_name": "missing-model.safetensors"}},
        }), encoding="utf-8")

        self.available = set(CAP_PROVIDERS)
        self.cap_calls = []
        use(patch.object(plugins, "capability_providers", side_effect=self.providers))
        use(patch.object(plugins, "call_capability", side_effect=self.call_capability))
        use(patch.object(run_api, "_preflight", return_value=None))

        def view_bytes(client, filename, subfolder="", type_="output", *, max_bytes=16 << 20, timeout=None):
            root = self.other_out if client.base_url == self.other_api.url else self.local_out
            raw = (root / subfolder / filename).read_bytes()
            return raw, "image/png"

        use(patch.object(ComfyClient, "view_bytes", new=view_bytes))

        self.now = 1000.0
        self.fake_time = SimpleNamespace(time=lambda: self.now)
        use(patch.object(automation_files, "time", self.fake_time))

    def start_api(self):
        api = ThreadingHTTPServer(("127.0.0.1", 0), FileHandler)
        api.url = "http://127.0.0.1:" + str(api.server_port)
        api.online = api.directed = api.confirm_cancel = True
        api.calls, api.posts, api.pending, api.running = [], [], [], []
        api.history, api.replies, api.codes, api.drop = {}, {}, {}, set()
        api.uploads, api.upload_receipt = [], {}
        api.object_info = {
            "LoadImage": {"input": {"required": {"image": ["STRING", {}]}}},
            "SaveImage": {"input": {"required": {"images": ["IMAGE", {}]}}},
            "Draw": {"input": {"required": {
                "seed": ["INT", {"max": 999}], "text": ["STRING", {}],
            }}},
            "UNETLoader": {"input": {"required": {"unet_name": ["COMBO", {"options": []}]}}},
        }
        api.entered, api.release = threading.Event(), threading.Event()
        api.release.set()
        thread = threading.Thread(target=api.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(api.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(api.shutdown)
        self.addCleanup(api.release.set)
        return api

    def providers(self, name):
        if name in self.available and name in CAP_PROVIDERS:
            return [{"plugin": CAP_PROVIDERS[name]}]
        return []

    def call_capability(self, name, payload=None, plugin=None):
        payload = {} if payload is None else payload
        if name not in self.available or CAP_PROVIDERS.get(name) != plugin:
            raise CliError("capability_not_found", f"没有能力 {name}")
        self.cap_calls.append((name, plugin, copy.deepcopy(payload)))
        if name == "gallery.favorite":
            from agentbridge.services import gallery
            result = gallery.set_favorite(
                payload["file"], payload["enabled"],
                target=payload.get("target"), scope=payload.get("output_scope"),
            )
            return {"plugin": "gallery", "name": name, "result": {"favorite": result["fav"]}}
        raise AssertionError(f"unexpected capability {name}")

    def advance(self, seconds):
        self.now += seconds

    def save_file_flow(self, flow_id="flow-files", *, workflow="fileflow", postprocess=False, params=None):
        steps = [{
            "kind": "generate", "workflow": workflow, "file_slot": "source_image",
            "params": dict({"seed": 17} if workflow == "fileflow" else {}, **(params or {})),
        }]
        if postprocess:
            steps.extend([{"kind": "organize"}, {"kind": "upscale"}, {"kind": "favorite"}])
        batch_flow.execute({
            "action": "save", "flow_id": flow_id, "name": flow_id,
            "target": "local", "steps": steps,
        })
        return flow_id

    def enable_watch(self, flow_id="flow-files", root=None):
        return batch_flow.execute({
            "action": "watch", "flow_id": flow_id,
            "root": str(self.watch_root if root is None else root),
        })

    def make_due(self):
        with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
            db.execute("UPDATE flow_watch SET next_scan=0")

    def drain(self):
        errors = []
        batch_flow.drain(lambda: False, lambda stage, exc: errors.append((
            stage, getattr(exc, "code", type(exc).__name__), str(exc),
        )))
        return errors

    def scan_once(self):
        self.make_due()
        return self.drain()

    def runs(self):
        with batch_ledger._ledger() as db:
            return [dict(row) for row in db.execute(
                "SELECT * FROM flow_runs ORDER BY updated, rowid"
            )]

    def events(self):
        with batch_ledger._ledger() as db:
            return [dict(row) for row in db.execute(
                "SELECT * FROM automation_file_events ORDER BY stable_at, event_id"
            )]

    def counts(self):
        with batch_ledger._ledger() as db:
            return {
                "runs": db.execute("SELECT count(*) FROM flow_runs").fetchone()[0],
                "batches": db.execute("SELECT count(*) FROM batches").fetchone()[0],
                "ready": db.execute(
                    "SELECT count(*) FROM automation_file_events WHERE state='ready'"
                ).fetchone()[0],
                "consumed": db.execute(
                    "SELECT count(*) FROM automation_file_events WHERE state='consumed'"
                ).fetchone()[0],
            }

    def write(self, name, raw, *, mtime_ns=None):
        path = self.watch_root / name
        path.write_bytes(raw)
        if mtime_ns is not None:
            os.utime(path, ns=(mtime_ns, mtime_ns))
        return path

    def flow_list(self):
        return batch_flow.execute({"action": "list"})

    def table_count(self, table):
        with batch_ledger._ledger() as db:
            return db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]

    def finish_submitted(self, outputs):
        row = self.api.pending.pop(0)
        pid = row[1]
        self.api.history[pid] = {
            "prompt": row,
            "status": {"status_str": "success"},
            "outputs": {"1": {"images": outputs}},
        }
        with batch_ledger._ledger() as db:
            operation_id = db.execute(
                "SELECT operation_id FROM jobs WHERE prompt_id=?", (pid,)
            ).fetchone()[0]
        return batch_ledger.reconcile(operation_id)

    def spawn_resume_watch(self):
        env = os.environ.copy()
        env.update(AGENT_BRIDGE_HOME=str(self.root), AGENT_BRIDGE_ROOT=str(self.root),
                   TMP=str(self.root), TEMP=str(self.root), TMPDIR=str(self.root),
                   AUTOMATION_TEST_ROOT=str(self.root))
        dependencies = [entry for entry in sys.path if entry and (
            (Path(entry) / "requests").is_dir() or (Path(entry) / "PIL").is_dir()
        )]
        if dependencies:
            previous = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = os.pathsep.join([*dependencies, *([previous] if previous else [])])
        result = subprocess.run(
            [sys.executable, "-B", "-X", "utf8", str(Path(__file__).resolve()), "--resume-watch"],
            cwd=str(REPO), env=env, capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        return json.loads(result.stdout.strip().splitlines()[-1])

    def assert_code(self, code, fn, *args, **kwargs):
        with self.assertRaises(CliError) as found:
            fn(*args, **kwargs)
        self.assertEqual(found.exception.code, code, str(found.exception))
        return found.exception

    def test_baseline_stability_dedupe_and_frozen_content(self):
        old = image_bytes(color=(10, 20, 30, 255))
        self.write("old.png", old, mtime_ns=real_time.time_ns() - 20_000_000_000)
        self.save_file_flow()
        self.enable_watch()
        self.assertEqual(self.counts(), {"runs": 0, "batches": 0, "ready": 0, "consumed": 0})

        self.scan_once()
        self.advance(3)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 0, "baseline image must stay ignored")

        first = image_bytes(color=(40, 80, 120, 255))
        path = self.write("incoming.png", first, mtime_ns=real_time.time_ns())
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 0, "new file must enter observing state first")
        self.advance(1.0)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 0, "one second is below stability threshold")

        second = image_bytes(10, 7, color=(190, 70, 20, 200))
        path = self.write("incoming.png", second, mtime_ns=real_time.time_ns() + 1_000_000_000)
        self.advance(0.6)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 0, "rewrite must restart stability timer")
        self.advance(1.9)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 0, "1.9 seconds is still below threshold")
        self.advance(0.2)
        self.scan_once()
        self.assertEqual(self.counts(), {"runs": 1, "batches": 0, "ready": 0, "consumed": 1})
        run = self.runs()[0]
        event = json.loads(run["data"])["event"]
        self.assertEqual(event["sha256"], digest(second))

        errors = self.drain()
        self.assertEqual(errors, [])
        self.assertEqual(self.counts(), {"runs": 1, "batches": 1, "ready": 0, "consumed": 1})
        frozen = self.local_in / ("mimi-flow-" + digest(second) + ".png")
        self.assertTrue(frozen.is_file())
        self.assertEqual(frozen.read_bytes(), second)

        # Rewriting the exact same bytes changes filesystem identity but must not create a second run.
        self.write("incoming.png", second, mtime_ns=real_time.time_ns() + 2_000_000_000)
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 1)
        self.assertEqual(self.counts()["batches"], 1)

        # A different digest under the same name is a new version and must produce exactly one new run.
        third = image_bytes(9, 5, color=(20, 180, 90, 128))
        self.write("incoming.png", third, mtime_ns=real_time.time_ns() + 3_000_000_000)
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 2)
        self.assertEqual(self.counts()["batches"], 1)
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.counts()["batches"], 2)
        self.assertEqual(frozen.read_bytes(), second, "frozen first version must remain immutable")
        frozen_third = self.local_in / ("mimi-flow-" + digest(third) + ".png")
        self.assertEqual(frozen_third.read_bytes(), third)
        with batch_ledger._ledger() as db:
            job_id = db.execute("SELECT job_id FROM jobs ORDER BY rowid LIMIT 1").fetchone()[0]
            prepared = batch_ledger.work_input(db, job_id)
        self.assertEqual(prepared["graph"]["1"]["inputs"]["image"], frozen.name)

    def test_rejections_temp_names_hardlinks_and_pending_rename(self):
        self.save_file_flow()
        self.watch_root.mkdir(exist_ok=True)
        blocked_file = self.watch_root / "not-a-directory.txt"
        blocked_file.write_text("x", encoding="utf-8")
        state_dir = self.root / ".state"
        state_dir.mkdir(exist_ok=True)
        for bad_root in (
            self.local_in,
            self.local_out,
            self.other_in,
            state_dir,
            self.watch_root / "missing",
            blocked_file,
        ):
            self.assert_code("path_denied", self.enable_watch, root=bad_root)
        try:
            link = self.local_in / "linked-watch"
            os.symlink(self.watch_root, link, target_is_directory=True)
        except OSError:
            link = None
        if link is not None:
            self.assert_code("path_denied", self.enable_watch, root=link)

        batch_flow.execute({
            "action": "save", "flow_id": "flow-no-file", "name": "no-file",
            "target": "local",
            "steps": [{"kind": "generate", "workflow": "fileflow", "params": {"seed": 3}}],
        })
        self.assert_code("bad_param", self.enable_watch, "flow-no-file")

        self.enable_watch()
        self.assert_code("version_conflict", self.enable_watch)

        good = image_bytes(color=(90, 40, 180, 255))
        self.write("zero.png", b"")
        self.write("bad.png", b"not-a-valid-image")
        pending = self.write("pending.tmp.png", good)
        self.write("partial.png.part", good)
        self.write(".dot.png", good)
        self.write("mimi-flow-" + digest(good) + ".png", good)
        nested = self.watch_root / "nested"
        nested.mkdir()
        (nested / "child.png").write_bytes(good)
        outside = self.local_in / "hardlink-source.png"
        outside.write_bytes(good)
        hard = self.watch_root / "hard.png"
        try:
            os.link(outside, hard)
            hardlink_checked = True
        except OSError:
            hardlink_checked = False

        self.scan_once()
        self.advance(3.0)
        self.scan_once()
        self.assertEqual(self.counts(), {"runs": 0, "batches": 0, "ready": 0, "consumed": 0})
        self.assertEqual(self.table_count("automation_file_events"), 0)
        if hardlink_checked:
            self.assertGreaterEqual(hard.stat().st_nlink, 2)

        pending.rename(self.watch_root / "renamed.png")
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 1)

        self.write("zero.png", image_bytes(color=(140, 70, 20, 255)))
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 2)

        self.write("bad.png", image_bytes(7, 7, color=(20, 150, 210, 255)))
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 3)
        self.assertEqual(self.counts()["ready"], 0)
        self.assertEqual(self.counts()["consumed"], 3)
        # Hidden/temp/nested/hardlink names never became events.
        self.assertEqual(len(self.events()), 3)
        self.assertEqual({row["relative_path"] for row in self.events()},
                         {"renamed.png", "zero.png", "bad.png"})

    def test_max_eight_fairness_and_concurrent_scan(self):
        self.save_file_flow()
        self.enable_watch()
        for index in range(10):
            self.write(f"f{index}.png", image_bytes(6 + index, 5,
                                                    color=(index * 20, 60, 180, 255)))
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 0)
        self.advance(2.1)
        self.make_due()

        def worker(_):
            errors = []
            with plugins.request_context("admin", "127.0.0.1"):
                batch_flow.drain(lambda: False, lambda stage, exc: errors.append(
                    (stage, getattr(exc, "code", type(exc).__name__), str(exc))
                ))
            return errors

        with ThreadPoolExecutor(max_workers=4) as pool:
            thread_errors = list(pool.map(worker, range(4)))
        self.assertEqual(thread_errors, [[], [], [], []])
        self.assertEqual(self.counts(), {"runs": 8, "batches": 0, "ready": 0, "consumed": 8})

        self.advance(0.1)
        self.assertEqual(self.scan_once(), [])
        after_second_scan = self.counts()
        if after_second_scan["runs"] == 8:
            # The integrated build caps each flow at eight unfinished runs.
            self.assertEqual(after_second_scan,
                             {"runs": 8, "batches": 8, "ready": 0, "consumed": 8})
            flow = self.flow_list()["flows"][0]
            self.assertEqual(flow["reason"], "flow_backlog")
            for run in self.runs():
                self.assertEqual(run["state"], "waiting")
                batch_flow.execute({
                    "action": "cancel", "run_id": run["run_id"], "version": run["version"],
                })
            self.assertTrue(all(row["state"] == "cancelled" for row in self.runs()))
            self.assertEqual(self.scan_once(), [])
            self.assertEqual(self.counts(),
                             {"runs": 10, "batches": 8, "ready": 0, "consumed": 10})
        else:
            # Earlier commits allowed all ten runs to be opened at once.
            self.assertEqual(after_second_scan,
                             {"runs": 10, "batches": 8, "ready": 0, "consumed": 10})
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.counts()["batches"], 10)
        with batch_ledger._ledger() as db:
            distinct = db.execute("SELECT count(DISTINCT operation_id) FROM flow_runs").fetchone()[0]
            jobs = db.execute("SELECT count(*) FROM jobs").fetchone()[0]
        self.assertEqual((distinct, jobs), (10, 10))
        self.assertEqual(len(list(self.local_in.glob("mimi-flow-*.png"))), 10)

    def test_swap_between_scan_and_takeover_then_restart_resume(self):
        self.save_file_flow()
        self.enable_watch()
        first = image_bytes(color=(10, 120, 40, 255))
        second = image_bytes(11, 9, color=(220, 80, 10, 255))
        path = self.write("swap.png", first, mtime_ns=real_time.time_ns())
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts(), {"runs": 1, "batches": 0, "ready": 0, "consumed": 1})

        path.write_bytes(second)
        os.utime(path, ns=(real_time.time_ns() + 5_000_000_000,) * 2)
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "version_conflict"))
        failed = self.runs()[0]
        self.assertEqual((failed["state"], failed["reason"]), ("failed", "version_conflict"))
        self.assertEqual(self.counts()["batches"], 0)
        self.assertEqual(list(self.local_in.glob("mimi-flow-*.png")), [])

        self.advance(2.1)
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts()["runs"], 1, "changed signature must be observed before takeover")
        self.advance(2.1)
        self.make_due()
        resumed = self.spawn_resume_watch()
        self.assertEqual(resumed["errors"], [])
        self.assertEqual(resumed["run_count"], 2)
        self.assertEqual(resumed["batch_count"], 0)
        self.assertEqual(resumed["ready_events"], 0)
        latest = next(row for row in resumed["runs"] if row["run_id"] != failed["run_id"])
        self.assertEqual(latest["state"], "ready")

        self.assertEqual(self.drain(), [])
        self.assertEqual(self.counts()["batches"], 1)
        frozen = self.local_in / ("mimi-flow-" + digest(second) + ".png")
        self.assertEqual(frozen.read_bytes(), second)
        self.assertEqual(list(self.local_in.glob("mimi-flow-" + digest(first) + ".*")), [])

    def test_unwatch_cleanup_and_reenable_rebaseline(self):
        self.save_file_flow()
        self.enable_watch()
        first = image_bytes(color=(80, 30, 160, 255))
        self.write("first.png", first, mtime_ns=real_time.time_ns())
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 1)
        watch_id = self.flow_list()["flows"][0]["watch_id"]
        self.assertTrue(watch_id)

        batch_flow.execute({"action": "unwatch", "watch_id": watch_id})
        flow = self.flow_list()["flows"][0]
        self.assertIsNone(flow["watch_id"])
        self.assertEqual(self.table_count("flow_watch"), 0)
        self.assertEqual(self.table_count("automation_file_watches"), 0)
        self.assertEqual(self.table_count("automation_file_states"), 0)
        self.assertEqual(self.table_count("automation_file_events"), 0)
        self.assertEqual(len(self.runs()), 1, "existing run history remains after unwatch")

        self.assertEqual(self.drain(), [])
        self.assertEqual(self.counts()["batches"], 1)
        self.write("before-reopen.png", image_bytes(color=(30, 170, 70, 255)),
                   mtime_ns=real_time.time_ns() + 1_000_000_000)
        self.enable_watch()
        new_id = self.flow_list()["flows"][0]["watch_id"]
        self.assertTrue(new_id)
        self.assertNotEqual(new_id, watch_id)
        self.advance(3.0)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 1, "re-enable baseline must skip existing images")

        self.write("after-reopen.png", image_bytes(color=(200, 160, 20, 255)),
                   mtime_ns=real_time.time_ns() + 2_000_000_000)
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 2)
        self.assertEqual(self.counts()["consumed"], 1)
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.counts()["batches"], 2)

    def test_postprocess_frozen_copy_and_outputs_do_not_self_trigger(self):
        self.save_file_flow(postprocess=True)
        self.enable_watch()
        raw = image_bytes(6, 4, color=(55, 110, 165, 200))
        source = self.write("source.png", raw, mtime_ns=real_time.time_ns())
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.counts()["batches"], 1)
        frozen = self.local_in / ("mimi-flow-" + digest(raw) + ".png")
        self.assertEqual(frozen.read_bytes(), raw)

        batch_ledger.recover()
        self.assertEqual(len(self.api.posts), 1)
        generated_dir = self.local_out / "generated"
        generated_dir.mkdir()
        (generated_dir / "result.png").write_bytes(raw)
        with batch_ledger._ledger() as db:
            operation_id = db.execute(
                "SELECT operation_id FROM jobs WHERE status='submitted'"
            ).fetchone()[0]
        done = self.finish_submitted([
            {"filename": "result.png", "subfolder": "generated", "type": "output"},
        ])
        self.assertEqual(done["status"], "completed")

        for _ in range(4):
            self.assertEqual(self.drain(), [])
        final = self.flow_list()["runs"][0]
        self.assertEqual((final["state"], final["position"], len(final["history"])),
                         ("completed", 4, 4))
        folder = self.local_out / ("MIMI-" + hashlib.sha256(b"flow-files").hexdigest()[:12])
        derived = list(folder.glob("*.png"))
        self.assertEqual(len(derived), 2, (final["history"], [item.name for item in derived]))
        self.assertIn(raw, [path.read_bytes() for path in derived])
        self.assertEqual(source.read_bytes(), raw)

        # Input freeze staging copy is outside the watched subdirectory; even the reserved
        # mimi-flow-* name placed directly in the watched folder must remain ignored.
        ignored = self.write("mimi-flow-" + "f" * 64 + ".png", image_bytes(color=(9, 9, 9, 255)))
        self.advance(3.0)
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts()["runs"], 1)
        self.assertEqual(self.counts()["batches"], 1)
        self.assertEqual(self.counts()["consumed"], 1)
        self.assertEqual(self.events()[0]["state"], "consumed")
        self.assertTrue(ignored.is_file())

    def test_backlog_counts_confirm_runs_and_resumes_after_cancel(self):
        self.save_file_flow("flow-confirm-backlog", workflow="filemodel")
        self.enable_watch("flow-confirm-backlog")
        for index in range(8):
            self.write(f"confirm-{index}.png", image_bytes(6, 5, color=(index * 20, 80, 140, 255)))
        self.scan_once()
        self.advance(2.1)
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts(), {"runs": 8, "batches": 0, "ready": 0, "consumed": 8})
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.counts(), {"runs": 8, "batches": 0, "ready": 0, "consumed": 8})
        self.assertTrue(all(row["state"] == "confirm" for row in self.runs()))
        self.assertEqual(self.table_count("flow_proposals"), 8)

        self.write("confirm-8.png", image_bytes(6, 5, color=(210, 80, 20, 255)))
        self.advance(2.1)
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts()["runs"], 8)
        with batch_ledger._ledger() as db:
            reason = db.execute("SELECT reason FROM flow_watch").fetchone()[0]
        self.assertEqual(reason, "flow_backlog")

        first = self.runs()[0]
        batch_flow.execute({
            "action": "cancel", "run_id": first["run_id"], "version": first["version"],
        })
        self.assertEqual(self.table_count("flow_proposals"), 7)
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts()["runs"], 8, "new file is observed only after one slot frees")
        self.advance(2.1)
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts()["runs"], 9)
        self.assertEqual(self.counts()["consumed"], 9)
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.table_count("flow_proposals"), 8)

    def test_backlog_counts_failed_runs_until_cancelled(self):
        self.save_file_flow("flow-fail-backlog")
        self.enable_watch("flow-fail-backlog")
        for index in range(8):
            self.write(f"fail-{index}.png", image_bytes(6, 5, color=(140, 30 + index * 10, 90, 255)))
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 8)
        graph_path = self.root / "workflows" / "fileflow.api.json"
        changed = json.loads(graph_path.read_text(encoding="utf-8"))
        changed["3"]["inputs"]["text"] = "changed after flow save"
        graph_path.write_text(json.dumps(changed), encoding="utf-8")
        registry._cache = None
        errors = self.drain()
        self.assertEqual(len(errors), 8)
        self.assertTrue(all(error[0:2] == ("flow", "stale_preview") for error in errors))
        self.assertTrue(all(row["state"] == "failed" for row in self.runs()))

        self.write("fail-8.png", image_bytes(6, 5, color=(10, 200, 170, 255)))
        self.advance(2.1)
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts()["runs"], 8)
        with batch_ledger._ledger() as db:
            reason = db.execute("SELECT reason FROM flow_watch").fetchone()[0]
        self.assertEqual(reason, "flow_backlog")

        first = self.runs()[0]
        batch_flow.execute({
            "action": "cancel", "run_id": first["run_id"], "version": first["version"],
        })
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts()["runs"], 8)
        self.advance(2.1)
        self.assertEqual(self.scan_once(), [])
        self.assertEqual(self.counts()["runs"], 9)
        self.assertEqual(self.runs()[-1]["state"], "ready")

    def test_existing_frozen_copy_survives_source_rename(self):
        self.save_file_flow()
        self.enable_watch()
        raw = image_bytes(7, 5, color=(60, 120, 190, 255))
        source = self.write("copy-first.png", raw, mtime_ns=real_time.time_ns())
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 1)
        event = json.loads(self.runs()[0]["data"])["event"]
        frozen_name = automation_files.freeze("local", str(self.watch_root), event)
        frozen = self.local_in / frozen_name
        self.assertEqual(frozen.read_bytes(), raw)

        source.rename(self.watch_root / "rename-after-freeze.png")
        self.assertFalse(source.exists())
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.counts()["batches"], 1)
        self.assertEqual(self.runs()[0]["state"], "waiting")
        with batch_ledger._ledger() as db:
            job_id = db.execute("SELECT job_id FROM jobs").fetchone()[0]
            prepared = batch_ledger.work_input(db, job_id)
        self.assertEqual(prepared["graph"]["1"]["inputs"]["image"], frozen_name)
        self.assertEqual(frozen.read_bytes(), raw)

    def test_corrupt_frozen_copy_is_rejected_without_fallback(self):
        self.save_file_flow()
        self.enable_watch()
        raw = image_bytes(7, 5, color=(190, 70, 40, 255))
        source = self.write("corrupt-copy.png", raw, mtime_ns=real_time.time_ns())
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        event = json.loads(self.runs()[0]["data"])["event"]
        frozen = self.local_in / automation_files.freeze("local", str(self.watch_root), event)
        frozen.write_bytes(b"corrupted frozen object")
        self.assertTrue(source.exists())
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "version_conflict"))
        self.assertEqual((self.runs()[0]["state"], self.runs()[0]["reason"]),
                         ("failed", "version_conflict"))
        self.assertEqual(self.counts()["batches"], 0)
        self.assertEqual(frozen.read_bytes(), b"corrupted frozen object")

    def test_replaced_watch_directory_identity_is_blocked(self):
        self.save_file_flow()
        self.enable_watch()
        self.write("root-id.png", image_bytes(color=(40, 150, 90, 255)),
                   mtime_ns=real_time.time_ns())
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.runs()[0]["state"], "ready")
        moved = self.local_in / "incoming-old"
        self.watch_root.rename(moved)
        self.watch_root.mkdir()
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "version_conflict"))
        self.assertEqual((self.runs()[0]["state"], self.runs()[0]["reason"]),
                         ("failed", "version_conflict"))
        self.assertEqual(self.counts()["batches"], 0)
        scan_errors = self.scan_once()
        self.assertEqual(scan_errors[0][0:2], ("flow_watch", "version_conflict"))
        with batch_ledger._ledger() as db:
            reason = db.execute("SELECT reason FROM flow_watch").fetchone()[0]
        self.assertEqual(reason, "version_conflict")
        self.assertEqual(self.counts()["batches"], 0)

    def test_truncated_webp_backoff_and_repair(self):
        from PIL import features
        if not features.check("webp"):
            self.skipTest("Pillow build has no WebP codec")
        self.save_file_flow()
        self.enable_watch()
        broken = b"RIFF" + (64).to_bytes(4, "little") + b"WEBPVP8 " + b"\x00" * 8
        path = self.write("broken.webp", broken, mtime_ns=real_time.time_ns())
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 0)
        with batch_ledger._ledger() as db:
            first_retry = db.execute(
                "SELECT observed_at FROM automation_file_states WHERE relative_key='broken.webp'"
            ).fetchone()[0]
        self.assertAlmostEqual(first_retry, self.now + 28.0, places=3)

        self.advance(5.0)
        self.scan_once()
        with batch_ledger._ledger() as db:
            unchanged = db.execute(
                "SELECT observed_at FROM automation_file_states WHERE relative_key='broken.webp'"
            ).fetchone()[0]
        self.assertEqual(unchanged, first_retry)
        self.assertEqual(self.counts()["runs"], 0)

        self.advance(25.1)
        self.scan_once()
        with batch_ledger._ledger() as db:
            retried = db.execute(
                "SELECT observed_at FROM automation_file_states WHERE relative_key='broken.webp'"
            ).fetchone()[0]
        self.assertAlmostEqual(retried, self.now + 28.0, places=3)
        self.assertGreater(retried, first_retry)

        image = Image.new("RGB", (5, 4), (30, 120, 210))
        buffer = io.BytesIO()
        image.save(buffer, "WEBP")
        repaired = buffer.getvalue()
        path.write_bytes(repaired)
        os.utime(path, ns=(real_time.time_ns() + 9_000_000_000,) * 2)
        self.scan_once()
        self.advance(2.1)
        self.scan_once()
        self.assertEqual(self.counts()["runs"], 1)
        self.assertEqual(self.events()[0]["sha256"], digest(repaired))
        self.assertEqual(self.drain(), [])
        frozen = self.local_in / ("mimi-flow-" + digest(repaired) + ".webp")
        self.assertEqual(frozen.read_bytes(), repaired)


if __name__ == "__main__":
    unittest.main(verbosity=2)
