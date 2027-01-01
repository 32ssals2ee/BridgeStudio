#!/usr/bin/env python
"""End-to-end automation flow checks using isolated temporary state and loopback HTTP."""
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
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT
sys.path[:0] = [str(REPO / "tests"), str(REPO / "py")]

import test_batch_ledger as ledger
from PIL import Image
from agentbridge import config, plugins, registry, sqlite_util
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from agentbridge.services import (
    batch,
    batch_flow,
    batch_ledger,
    batch_post,
    batch_steps,
    gallery,
    original_files,
    work_index,
)


CAP_PROVIDERS = {
    "batch.accept": "batch",
    "prompt.random": "prompt",
    "gallery.favorite": "gallery",
}


def png_bytes(width: int, height: int, *, mode: str = "RGB", color=(40, 80, 120, 180)) -> bytes:
    if mode == "RGBA":
        image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        for x in range(width):
            for y in range(height):
                image.putpixel((x, y), ((x * 35) % 255, (y * 45) % 255, (x + y) % 255, 64 + (x + y) * 9))
    else:
        image = Image.new(mode, (width, height), color[:3] if mode == "RGB" else color)
    output = io.BytesIO()
    image.save(output, "PNG")
    return output.getvalue()


def animated_gif_bytes() -> bytes:
    frames = [
        Image.new("RGB", (6, 5), (200, 20, 30)),
        Image.new("RGB", (6, 5), (20, 190, 60)),
    ]
    output = io.BytesIO()
    frames[0].save(output, "GIF", save_all=True, append_images=frames[1:], duration=80, loop=0)
    return output.getvalue()


def sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def resume_drain() -> int:
    root = Path(os.environ["AUTOMATION_TEST_ROOT"]).resolve()
    run_id = os.environ.get("AUTOMATION_TEST_RUN_ID", "run-restart")
    os.environ["AGENT_BRIDGE_HOME"] = str(root)
    os.environ["AGENT_BRIDGE_ROOT"] = str(root)
    config.ROOT = root
    config._data_root = root
    config._active_path = None
    config._cache = None
    registry._cache = None
    plugins._loaded = []

    def providers(name):
        provider = CAP_PROVIDERS.get(name)
        return [{"plugin": provider}] if provider == "batch" else []

    plugins.capability_providers = providers
    errors = []
    with plugins.request_context("admin", "127.0.0.1"):
        batch_flow.drain(lambda: False, lambda stage, exc: errors.append({
            "stage": stage,
            "code": getattr(exc, "code", type(exc).__name__),
        }))
        listed = batch_flow.execute({"action": "list"})
        with batch_ledger._ledger() as db:
            batch_count = db.execute("SELECT count(*) FROM batches").fetchone()[0]
            run_count = db.execute("SELECT count(*) FROM flow_runs").fetchone()[0]
    run = next((row for row in listed["runs"] if row["run_id"] == run_id), None)
    print(json.dumps({
        "errors": errors,
        "run": run,
        "batch_count": batch_count,
        "run_count": run_count,
    }, ensure_ascii=False, sort_keys=True))
    return 0 if not errors and run is not None else 1


if len(sys.argv) > 1 and sys.argv[1] == "--resume-drain":
    raise SystemExit(resume_drain())


class FlowAcceptance(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        use = self.stack.enter_context
        self.root = Path(use(tempfile.TemporaryDirectory(dir=REPO / "tests", prefix="flow-accept-")))
        use(patch.dict(os.environ, AGENT_BRIDGE_ROOT=str(self.root), AGENT_BRIDGE_HOME=str(self.root)))
        use(patch.object(config, "ROOT", self.root))
        use(patch.object(config, "_data_root", self.root))
        use(patch.object(config, "_active_path", None))
        use(patch.object(config, "_cache", None))
        use(patch.object(registry, "_cache", None))
        use(patch.object(plugins, "_loaded", []))
        use(plugins.request_context("admin", "127.0.0.1"))

        self.api = self.start_api()
        self.other = self.start_api()
        self.local_out = self.root / "out-local"
        self.other_out = self.root / "out-other"
        self.local_out.mkdir()
        self.other_out.mkdir()
        self.config_path = self.root / "config.json"
        self.config_path.write_text(json.dumps({
            "data_dir": str(self.root),
            "active_instance": "local",
            "local_auto_login": False,
            "queue_memory_enabled": False,
            "instances": [
                {"id": "local", "comfy_url": self.api.url, "output_dir": str(self.local_out)},
                {"id": "other", "comfy_url": self.other.url, "output_dir": str(self.other_out)},
            ],
        }), encoding="utf-8")
        config.load(self.config_path)

        workflows = self.root / "workflows"
        workflows.mkdir()
        spec = {
            "id": "moss",
            "api_file": "moss.api.json",
            "fields": [
                {"key": "seed", "type": "seed", "node": "1", "input": "seed"},
                {"key": "caption", "type": "text", "node": "1", "input": "text"},
            ],
            "defaults": {"caption": "sample"},
            "prompt_slot": "caption",
        }
        (workflows / "moss.json").write_text(json.dumps(spec), encoding="utf-8")
        (workflows / "moss.api.json").write_text(json.dumps({
            "1": {"class_type": "Draw", "inputs": {"seed": 1, "text": ""}},
        }), encoding="utf-8")

        self.available = set(CAP_PROVIDERS)
        self.cap_calls = []
        self.caption = "alpha beta gamma"
        use(patch.object(plugins, "capability_providers", side_effect=self._providers))
        use(patch.object(plugins, "call_capability", side_effect=self._call_capability))

        self.view_hook = None

        def read_output(client, filename, subfolder="", type_="output", *, max_bytes=16 * 1024 * 1024, timeout=None):
            root = self.other_out if client.base_url == self.other.url else self.local_out
            if self.view_hook:
                self.view_hook(client.base_url, filename, subfolder)
            path = root / subfolder / filename
            raw = path.read_bytes()
            if len(raw) > max_bytes:
                raise CliError("too_large", "fixture intentionally exceeds read bound")
            return raw, "image/png"

        use(patch.object(ComfyClient, "view_bytes", new=read_output))

    def start_api(self):
        api = ThreadingHTTPServer(("127.0.0.1", 0), ledger.Handler)
        api.url = "http://127.0.0.1:" + str(api.server_port)
        api.online = True
        api.directed = True
        api.confirm_cancel = True
        api.calls = []
        api.posts = []
        api.pending = []
        api.running = []
        api.history = {}
        api.replies = {}
        api.codes = {}
        api.drop = set()
        api.uploads = []
        api.upload_receipt = {}
        api.entered = threading.Event()
        api.release = threading.Event()
        api.release.set()
        thread = threading.Thread(target=api.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(api.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(api.shutdown)
        self.addCleanup(api.release.set)
        return api

    def _providers(self, name):
        if name in self.available and name in CAP_PROVIDERS:
            return [{"plugin": CAP_PROVIDERS[name]}]
        return []

    def _call_capability(self, name, payload=None, plugin=None):
        payload = {} if payload is None else payload
        expected = CAP_PROVIDERS.get(name)
        if name not in self.available or not expected or (plugin is not None and plugin != expected):
            raise CliError("capability_not_found", f"没有能力 {name}")
        self.cap_calls.append((name, plugin, json.loads(json.dumps(payload, ensure_ascii=False))))
        if name == "prompt.random":
            return {"plugin": "prompt", "name": name, "result": {"caption": self.caption}}
        if name == "gallery.favorite":
            result = gallery.set_favorite(
                payload["file"], payload["enabled"],
                target=payload.get("target"), scope=payload.get("output_scope"),
            )
            return {"plugin": "gallery", "name": name, "result": {"favorite": result["fav"]}}
        raise AssertionError(f"unexpected capability {name}")

    def save_flow(self, flow_id, steps, *, target="local", name=None):
        return batch_flow.execute({
            "action": "save", "flow_id": flow_id, "name": name or flow_id,
            "target": target, "steps": copy.deepcopy(steps),
        })

    def start_run(self, flow_id, run_id="run-main"):
        return batch_flow.execute({"action": "run", "flow_id": flow_id, "run_id": run_id})

    def state(self, run_id="run-main"):
        listed = batch_flow.execute({"action": "list"})
        return next(row for row in listed["runs"] if row["run_id"] == run_id)

    def drain(self):
        errors = []
        batch_flow.drain(lambda: False, lambda stage, exc: errors.append((
            stage, getattr(exc, "code", type(exc).__name__), str(exc),
        )))
        return errors

    def assert_code(self, code, fn, *args, **kwargs):
        with self.assertRaises(CliError) as found:
            fn(*args, **kwargs)
        self.assertEqual(found.exception.code, code, str(found.exception))
        return found.exception

    def switch_active(self, instance):
        raw = json.loads(self.config_path.read_text(encoding="utf-8"))
        raw["active_instance"] = instance
        self.config_path.write_text(json.dumps(raw), encoding="utf-8")
        config.reset_cache()
        config.load(self.config_path)

    def insert_work_record(self, job_id, scope):
        with batch_ledger._ledger() as db, sqlite_util.immediate_tx(db):
            db.execute(
                "INSERT OR REPLACE INTO work_records(job_id,parent_id,action,output_index,output_scope) "
                "VALUES(?,NULL,NULL,NULL,?)",
                (job_id, scope),
            )

    def finish_submitted(self, api, outputs):
        row = api.pending.pop(0)
        pid = row[1]
        api.history[pid] = {
            "prompt": row,
            "status": {"status_str": "success"},
            "outputs": {"1": {"images": outputs}},
        }
        with batch_ledger._ledger() as db:
            operation_id = db.execute(
                "SELECT operation_id FROM jobs WHERE prompt_id=?", (pid,),
            ).fetchone()[0]
        return batch_ledger.reconcile(operation_id)

    def wait_for_submission(self, api, count=1):
        deadline = time.monotonic() + 5
        while len(api.posts) < count and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(len(api.posts), count)
        return api.posts[count - 1]

    def submit_flow_child(self, flow_id="flow-main", run_id="run-main"):
        self.save_flow(flow_id, [{"kind": "generate", "workflow": "moss", "params": {"seed": 101}}])
        self.start_run(flow_id, run_id)
        self.drain()
        run = self.state(run_id)
        self.assertEqual(run["state"], "waiting")
        self.assertIn("operation_id", run)
        batch_ledger.recover()
        self.wait_for_submission(self.api)
        return run["operation_id"]

    def test_condition_below_minimum_skips_without_batch(self):
        self.caption = " Alpha , alpha，BETA\n beta "
        self.save_flow("flow-skip", [
            {"kind": "prompt", "pool": "p-main"},
            {"kind": "tags", "minimum": 3},
            {"kind": "generate", "workflow": "moss", "params": {"seed": 7}},
        ])
        self.start_run("flow-skip")
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["position"], 1)
        self.assertEqual(self.drain(), [])
        run = self.state()
        self.assertEqual((run["state"], run["position"]), ("skipped", 1))
        self.assertTrue(run["reason"].startswith("去重词数 2，"))
        self.assertEqual([call[0] for call in self.cap_calls], ["prompt.random"])
        self.assertEqual(batch_ledger.recent(50), [])
        self.assertEqual(self.api.posts, [])
        self.assertEqual(len(run["history"]), 1)
        self.assertEqual(
            (run["history"][0]["kind"], run["history"][0]["result"], run["history"][0]["operation_id"]),
            ("prompt", "p-main", None),
        )
        self.assertEqual(run["history"][0].get("replacements", []), [])

    def test_second_prompt_failure_retries_only_current_step(self):
        self.caption = " Alpha , alpha，BETA\n beta "
        self.save_flow("flow-retry", [
            {"kind": "prompt", "pool": "p-main"},
            {"kind": "prompt", "pool": "p-second"},
            {"kind": "tags", "minimum": 2},
            {"kind": "generate", "workflow": "moss", "params": {"seed": 11}},
        ])
        self.start_run("flow-retry")
        self.drain()
        self.assertEqual(self.state()["position"], 1)
        self.available.remove("prompt.random")
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "capability_not_found"))
        failed = self.state()
        self.assertEqual((failed["state"], failed["position"], failed["reason"]),
                         ("failed", 1, "capability_not_found"))
        self.assertEqual(sum(call[0] == "prompt.random" for call in self.cap_calls), 1)

        self.available.add("prompt.random")
        batch_flow.execute({
            "action": "retry", "run_id": "run-main", "version": failed["version"],
        })
        self.assertEqual(self.drain(), [])
        progressed = self.state()
        self.assertEqual((progressed["state"], progressed["position"]), ("ready", 2))
        self.assertEqual(sum(call[0] == "prompt.random" for call in self.cap_calls), 2)
        self.assertNotIn("wordstats.count", [call[0] for call in self.cap_calls])

        self.assertEqual(self.drain(), [])
        self.assertEqual((self.state()["state"], self.state()["position"]), ("ready", 3))
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["state"], "waiting")
        self.assertEqual(len(batch_ledger.recent(50)), 1)
        self.assertEqual(self.api.posts, [])

    def test_local_tag_condition_meets_threshold_after_normalization(self):
        self.caption = " Alpha , alpha，BETA\n beta "
        self.save_flow("flow-tags-pass", [
            {"kind": "prompt", "pool": "p-main"},
            {"kind": "tags", "minimum": 2},
            {"kind": "generate", "workflow": "moss", "params": {"seed": 12}},
        ])
        self.start_run("flow-tags-pass")
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["position"], 1)
        self.assertEqual(self.drain(), [])
        self.assertEqual((self.state()["state"], self.state()["position"]), ("ready", 2))
        self.assertEqual([call[0] for call in self.cap_calls], ["prompt.random"])

    def test_queue_busy_waits_and_target_switch_resumes_same_run(self):
        self.save_flow("flow-idle", [
            {"kind": "idle"},
            {"kind": "generate", "workflow": "moss", "params": {"seed": 13}},
        ])
        self.start_run("flow-idle")
        self.api.pending.append([99, "busy-job", {}, {}])
        self.assertEqual(self.drain(), [])
        waiting = self.state()
        self.assertEqual((waiting["state"], waiting["position"], waiting["reason"], waiting["version"]),
                         ("ready", 0, "queue_busy", 0))
        self.assertEqual(batch_ledger.recent(50), [])

        self.api.pending.clear()
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["position"], 1)
        self.switch_active("other")
        errors = self.drain()
        if errors:
            self.assertEqual(errors[0][0:2], ("flow", "target_changed"))
        switched = self.state()
        self.assertEqual((switched["state"], switched["position"], switched["reason"], switched["version"]),
                         ("ready", 1, "target_changed", 1))
        self.assertEqual(batch_ledger.recent(50), [])

        self.switch_active("local")
        self.assertEqual(self.drain(), [])
        resumed = self.state()
        self.assertEqual((resumed["state"], resumed["position"]), ("waiting", 1))
        self.assertEqual(len(batch_ledger.recent(50)), 1)
        self.assertEqual(len(self.api.posts), 0)

    def test_multi_output_postprocess_chain_and_alpha(self):
        self.save_flow("flow-post", [
            {"kind": "generate", "workflow": "moss", "params": {"seed": 21}},
            {"kind": "organize"},
            {"kind": "upscale"},
            {"kind": "favorite"},
        ])
        self.start_run("flow-post")
        self.assertEqual(self.drain(), [])
        batch_ledger.recover()
        self.wait_for_submission(self.api)

        first = png_bytes(6, 4, mode="RGBA")
        second = png_bytes(5, 3, mode="RGB", color=(60, 90, 120))
        sub = self.local_out / "generated"
        sub.mkdir()
        (sub / "first.png").write_bytes(first)
        (sub / "second.png").write_bytes(second)
        before = {"first": (sub / "first.png").stat().st_mtime_ns,
                  "second": (sub / "second.png").stat().st_mtime_ns}
        completed = self.finish_submitted(self.api, [
            {"filename": "first.png", "subfolder": "generated", "type": "output"},
            {"filename": "second.png", "subfolder": "generated", "type": "output"},
        ])
        self.assertTrue(completed["finished"])
        self.assertEqual(completed["status"], "completed")

        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["position"], 1)
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["position"], 2)
        folder = self.local_out / ("MIMI-" + hashlib.sha256(b"flow-post").hexdigest()[:12])
        organized = sorted(folder.glob("*.png"))
        self.assertEqual(len(organized), 2)
        self.assertEqual([path.read_bytes() for path in organized], [first, second])
        self.assertEqual([path.stat().st_mtime_ns for path in (
            sub / "first.png", sub / "second.png")], [before["first"], before["second"]])

        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["position"], 3)
        before_retry = sorted(folder.glob("*.png"))
        before_retry_mtimes = [path.stat().st_mtime_ns for path in before_retry]
        self.available.remove("gallery.favorite")
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "capability_not_found"))
        failed = self.state()
        self.assertEqual((failed["state"], failed["position"], failed["reason"]),
                         ("failed", 3, "capability_not_found"))
        self.assertEqual(len(list(folder.glob("*.png"))), 4)
        self.assertEqual([path.stat().st_mtime_ns for path in before_retry], before_retry_mtimes)
        self.available.add("gallery.favorite")
        batch_flow.execute({
            "action": "retry", "run_id": "run-main", "version": failed["version"],
        })
        self.assertEqual(self.drain(), [])
        run = self.state()
        self.assertEqual((run["state"], run["position"], len(run["history"])), ("completed", 4, 4))
        final = sorted(folder.glob("*.png"))
        self.assertEqual(len(final), 4)
        by_stem = {path.stem.rsplit("-", 1)[0]: path for path in final}
        self.assertEqual(len(by_stem), 2)
        upscaled = [path for path in final if path not in organized]
        dimensions = []
        modes = []
        for path in sorted(upscaled):
            with Image.open(path) as image:
                dimensions.append(image.size)
                modes.append(image.mode)
        self.assertEqual(dimensions, [(12, 8), (10, 6)])
        self.assertIn("RGBA", modes)
        self.assertEqual((sub / "first.png").read_bytes(), first)
        self.assertEqual((sub / "second.png").read_bytes(), second)

        favorite_calls = [call for call in self.cap_calls if call[0] == "gallery.favorite"]
        self.assertEqual(len(favorite_calls), 2)
        self.assertTrue(all(call[1] == "gallery" for call in favorite_calls))
        fav_file = config.state_dir(cfg=config.load()) / "fav.json"
        favorites = set(json.loads(fav_file.read_text(encoding="utf-8")))
        self.assertEqual(favorites, {str(path.resolve()) for path in upscaled})
        self.assertEqual(sum(call[0] == "prompt.random" for call in self.cap_calls), 0)

    def test_real_process_restart_and_concurrent_drain_do_not_duplicate(self):
        operation_id = self.submit_flow_child()
        self.assertEqual(len(self.api.posts), 1)
        batch_flow.execute({"action": "run", "flow_id": "flow-main", "run_id": "run-main"})
        self.assertEqual(len(batch_ledger.recent(50)), 1)

        def concurrent_drain(_):
            with plugins.request_context("admin", "127.0.0.1"):
                batch_flow.drain(lambda: False, lambda stage, exc: None)

        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(concurrent_drain, range(4)))
        self.assertEqual(len(self.api.posts), 1)
        self.assertEqual(len(batch_ledger.recent(50)), 1)
        self.assertEqual(self.state()["operation_id"], operation_id)

        env = os.environ.copy()
        env.update(AGENT_BRIDGE_HOME=str(self.root), AGENT_BRIDGE_ROOT=str(self.root),
                   TMP=str(self.root), TEMP=str(self.root), TMPDIR=str(self.root),
                   AUTOMATION_TEST_ROOT=str(self.root), AUTOMATION_TEST_RUN_ID="run-main")
        dependencies = [entry for entry in sys.path if entry and (
            (Path(entry) / "requests").is_dir() or (Path(entry) / "PIL").is_dir()
        )]
        if dependencies:
            previous = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = os.pathsep.join([*dependencies, *([previous] if previous else [])])
        result = subprocess.run(
            [sys.executable, "-B", "-X", "utf8", str(Path(__file__).resolve()), "--resume-drain"],
            cwd=str(REPO), env=env, capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        payload = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(payload["errors"], [])
        self.assertEqual(payload["run"]["state"], "waiting")
        self.assertEqual(payload["batch_count"], 1)
        self.assertEqual(payload["run_count"], 1)
        self.assertEqual(len(self.api.posts), 1)

        (self.local_out / "after-restart.png").write_bytes(png_bytes(4, 3))
        done = self.finish_submitted(self.api, [
            {"filename": "after-restart.png", "subfolder": "", "type": "output"},
        ])
        self.assertEqual(done["status"], "completed")
        self.assertEqual(self.drain(), [])
        final = self.state()
        self.assertEqual((final["state"], len(final["history"])), ("completed", 1))
        self.assertEqual(len(self.api.posts), 1)

    def test_lost_receipt_reconciles_once_without_resubmit(self):
        self.save_flow("flow-loss", [{"kind": "generate", "workflow": "moss", "params": {"seed": 31}}])
        self.start_run("flow-loss")
        self.assertEqual(self.drain(), [])
        self.api.drop.add(1)
        batch_ledger.recover()
        self.wait_for_submission(self.api)
        self.assertEqual(batch_ledger.recent(50)[0]["status"], "receipt_unknown")
        self.assertEqual(self.state()["state"], "waiting")

        self.drain()
        batch_ledger.recover()
        self.assertEqual(len(self.api.posts), 1)
        recovered = batch_ledger.recent(50)[0]
        self.assertEqual((recovered["status"], recovered["items"][0]["prompt_id"]),
                         ("submitted", self.api.posts[0][1]))
        self.drain()
        batch_ledger.recover()
        self.assertEqual(len(self.api.posts), 1)

        (self.local_out / "lost.png").write_bytes(png_bytes(4, 4))
        done = self.finish_submitted(self.api, [
            {"filename": "lost.png", "subfolder": "", "type": "output"},
        ])
        self.assertEqual(done["status"], "completed")
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["state"], "completed")
        self.assertEqual(len(self.api.posts), 1)

    def test_step_reuse_target_binding_and_frozen_template(self):
        base_steps = [{"kind": "generate", "workflow": "moss", "params": {"seed": 41}}]
        self.save_flow("flow-base", base_steps)
        self.save_flow("flow-copy", [{"source": "flow-base", "position": 0}], name="copy")
        listed = batch_flow.execute({"action": "list"})
        copied = next(flow for flow in listed["flows"] if flow["flow_id"] == "flow-copy")
        self.assertEqual(len(copied["steps"]), 1)
        self.assertEqual(copied["steps"][0]["kind"], "generate")
        self.assertEqual(copied["steps"][0]["workflow"], "moss")
        self.assertIsNone(copied["steps"][0].get("file_slot"))
        self.assertNotIn("params", copied["steps"][0])
        self.assertNotIn("template", copied["steps"][0])
        self.switch_active("other")
        self.assert_code("version_conflict", self.save_flow, "flow-wrong-target",
                         [{"source": "flow-base", "position": 0}], target="other")
        self.switch_active("local")

        (self.root / "workflows" / "moss.json").write_text(json.dumps({
            "id": "moss", "api_file": "moss.api.json",
            "fields": [
                {"key": "seed", "type": "seed", "node": "1", "input": "seed"},
                {"key": "caption", "type": "text", "node": "1", "input": "text"},
            ],
            "defaults": {"caption": "changed-after-save"},
            "prompt_slot": "caption",
        }), encoding="utf-8")
        registry._cache = None
        self.start_run("flow-copy")
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "stale_preview"))
        run = self.state()
        self.assertEqual((run["state"], run["reason"]), ("failed", "stale_preview"))
        self.assertEqual(batch_ledger.recent(50), [])

    def test_upscale_dimensions_alpha_idempotence_recovery_and_conflict(self):
        raw = png_bytes(6, 4, mode="RGBA")
        source = self.local_out / "source.png"
        source.write_bytes(raw)
        digest = sha256(raw)
        self.insert_work_record("job-up", work_index.output_scope(self.local_out))
        run = {
            "url": self.api.url, "flow_id": "flow-up", "run_id": "run-up",
            "position": 1, "version": 2, "target": "local",
        }
        step_id = "a" * 64

        def payload():
            return {"images": [{
                "job_id": "job-up", "index": 0, "file": "source.png",
                "sha256": digest, "size": len(raw),
            }]}

        with batch_ledger._ledger() as db:
            first_data = payload()
            batch_post.process(db, run, "upscale", first_data, step_id, lambda: None)
        first = first_data["images"]
        result_file = self.local_out / first[0]["file"]
        self.assertTrue(result_file.is_file())
        self.assertEqual(sha256(result_file.read_bytes()), first[0]["sha256"])
        with Image.open(result_file) as image:
            self.assertEqual((image.size, image.mode), ((12, 8), "RGBA"))
        self.assertEqual(source.read_bytes(), raw)
        self.assertEqual(first[0]["file"].count("/"), 1)

        with batch_ledger._ledger() as db:
            second_data = payload()
            batch_post.process(db, run, "upscale", second_data, step_id, lambda: None)
        second = second_data["images"]
        self.assertEqual(second, first)
        self.assertEqual(len(list(result_file.parent.glob("*.png"))), 1)

        result_file.unlink()
        stage = result_file.parent / f".{first[0]['sha256']}.{step_id}.part"
        stage.write_bytes(b"interrupted-leftover")
        with batch_ledger._ledger() as db:
            recovered_data = payload()
            batch_post.process(db, run, "upscale", recovered_data, step_id, lambda: None)
        self.assertEqual(recovered_data["images"], first)
        self.assertFalse(stage.exists())
        self.assertTrue(result_file.is_file())

        result_file.write_bytes(b"wrong-existing-output")
        with batch_ledger._ledger() as db:
            conflict_data = payload()
            self.assert_code("version_conflict", batch_post.process,
                             db, run, "upscale", conflict_data, step_id, lambda: None)

    def test_post_rejects_missing_remote_animated_oversized_and_wrong_scope(self):
        raw = png_bytes(5, 5)
        source = self.local_out / "plain.png"
        source.write_bytes(raw)
        digest = sha256(raw)
        self.insert_work_record("job-direct", work_index.output_scope(self.local_out))
        run = {
            "url": self.api.url, "flow_id": "flow-direct", "run_id": "run-direct",
            "position": 0, "version": 1, "target": "local",
        }
        step_id = "b" * 64
        with batch_ledger._ledger() as db:
            self.assert_code("image_missing", batch_post.process,
                             db, run, "organize", {"images": []}, step_id, lambda: None)
            remote = dict(run, url="http://192.0.2.10:8188")
            good = {"images": [{"job_id": "job-direct", "index": 0, "file": "plain.png",
                                "sha256": digest, "size": len(raw)}]}
            self.assert_code("not_local", batch_post.process,
                             db, remote, "organize", copy.deepcopy(good), step_id, lambda: None)

        gif = animated_gif_bytes()
        gif_path = self.local_out / "motion.gif"
        gif_path.write_bytes(gif)
        gif_digest = sha256(gif)
        self.insert_work_record("job-gif", work_index.output_scope(self.local_out))
        gif_run = dict(run, flow_id="flow-gif", run_id="run-gif")
        gif_data = {"images": [{"job_id": "job-gif", "index": 0, "file": "motion.gif",
                                "sha256": gif_digest, "size": len(gif)}]}
        with batch_ledger._ledger() as db:
            self.assert_code("too_large", batch_post.process,
                             db, gif_run, "upscale", gif_data, "c" * 64, lambda: None)

        huge = Image.new("1", (3000, 3000), 1)
        huge_raw = io.BytesIO()
        huge.save(huge_raw, "PNG")
        huge_bytes = huge_raw.getvalue()
        (self.local_out / "huge.png").write_bytes(huge_bytes)
        huge_digest = sha256(huge_bytes)
        self.insert_work_record("job-huge", work_index.output_scope(self.local_out))
        huge_run = dict(run, flow_id="flow-huge", run_id="run-huge")
        huge_data = {"images": [{"job_id": "job-huge", "index": 0, "file": "huge.png",
                                 "sha256": huge_digest, "size": len(huge_bytes)}]}
        with batch_ledger._ledger() as db:
            self.assert_code("too_large", batch_post.process,
                             db, huge_run, "upscale", huge_data, "d" * 64, lambda: None)

        self.insert_work_record("job-wrong-scope", "0" * 24)
        wrong = {"images": [{"job_id": "job-wrong-scope", "index": 0, "file": "plain.png",
                             "sha256": digest, "size": len(raw)}]}
        wrong_run = dict(run, flow_id="flow-wrong", run_id="run-wrong")
        with batch_ledger._ledger() as db:
            self.assert_code("version_conflict", batch_post.process,
                             db, wrong_run, "organize", wrong, "e" * 64, lambda: None)

        # Drifted bytes must be rejected before any derived result is published.
        source.write_bytes(png_bytes(5, 5, color=(250, 10, 10)))
        drifted = {"images": [{"job_id": "job-direct", "index": 0, "file": "plain.png",
                               "sha256": digest, "size": len(raw)}]}
        with batch_ledger._ledger() as db:
            self.assert_code("version_conflict", batch_post.process,
                             db, run, "organize", drifted, "f" * 64, lambda: None)

        # A moved/deleted named source must fail before any post-processing result is published.
        source.unlink()
        with batch_ledger._ledger() as db:
            self.assertRaises(FileNotFoundError, batch_post.process,
                              db, run, "organize",
                              {"images": [{"job_id": "job-direct", "index": 0, "file": "plain.png",
                                           "sha256": digest, "size": len(raw)}]},
                              "7" * 64, lambda: None)
        self.assertEqual(list(self.local_out.glob("MIMI-*")), [])

    def test_same_named_favorites_are_instance_isolated_and_target_bound(self):
        local_raw = png_bytes(4, 4, color=(10, 20, 30))
        other_raw = png_bytes(4, 4, color=(180, 90, 30))
        (self.local_out / "same.png").write_bytes(local_raw)
        (self.other_out / "same.png").write_bytes(other_raw)
        local_digest, other_digest = sha256(local_raw), sha256(other_raw)
        self.insert_work_record("job-local-fav", work_index.output_scope(self.local_out))
        self.insert_work_record("job-other-fav", work_index.output_scope(self.other_out))
        step_id = "9" * 64
        local_run = {
            "url": self.api.url, "flow_id": "flow-fav-local", "run_id": "run-fav-local",
            "position": 1, "version": 1, "target": "local",
        }
        other_run = {
            "url": self.other.url, "flow_id": "flow-fav-other", "run_id": "run-fav-other",
            "position": 1, "version": 1, "target": "other",
        }
        with batch_ledger._ledger() as db:
            local_result = batch_post.process(db, local_run, "favorite", {"images": [{
                "job_id": "job-local-fav", "index": 0, "file": "same.png",
                "sha256": local_digest, "size": len(local_raw),
            }]}, step_id, lambda: None)
        self.assertIn("1", local_result)
        local_fav = config.state_dir(cfg=config.load()) / "fav.json"
        self.assertEqual(json.loads(local_fav.read_text(encoding="utf-8")),
                         [str((self.local_out / "same.png").resolve())])

        self.switch_active("other")
        with batch_ledger._ledger() as db:
            other_result = batch_post.process(db, other_run, "favorite", {"images": [{
                "job_id": "job-other-fav", "index": 0, "file": "same.png",
                "sha256": other_digest, "size": len(other_raw),
            }]}, step_id, lambda: None)
        self.assertIn("1", other_result)
        other_fav = config.state_dir(cfg=config.load()) / "fav.json"
        self.assertEqual(json.loads(other_fav.read_text(encoding="utf-8")),
                         [str((self.other_out / "same.png").resolve())])
        self.assertNotEqual(local_fav, other_fav)
        local_set = set(json.loads(local_fav.read_text(encoding="utf-8")))
        other_set = set(json.loads(other_fav.read_text(encoding="utf-8")))
        self.assertTrue(local_set.isdisjoint(other_set))

        with batch_ledger._ledger() as db:
            error = self.assert_code("version_conflict", batch_post.process,
                                     db, local_run, "favorite", {"images": [{
                                         "job_id": "job-local-fav", "index": 0, "file": "same.png",
                                         "sha256": local_digest, "size": len(local_raw),
                                     }]}, step_id, lambda: None)
        self.assertIn("实例输出目录已变化", error.message)
        self.assertEqual(set(json.loads(other_fav.read_text(encoding="utf-8"))), other_set)

    def test_formal_image_condition_zero_one_two_and_temporary(self):
        generated = self.local_out / "generated"
        generated.mkdir()

        def run_case(index, outputs):
            flow_id, run_id = f"flow-count-{index}", f"run-count-{index}"
            self.save_flow(flow_id, [
                {"kind": "generate", "workflow": "moss", "params": {"seed": 40 + index}},
                {"kind": "images", "minimum": 2},
                {"kind": "organize"},
                {"kind": "upscale"},
                {"kind": "favorite"},
            ])
            self.start_run(flow_id, run_id)
            self.assertEqual(self.drain(), [])
            self.assertEqual(self.state(run_id)["state"], "waiting")
            batch_ledger.recover()
            self.assertEqual(len(self.api.posts), index + 1)
            done = self.finish_submitted(self.api, outputs)
            self.assertEqual(done["status"], "completed")
            return run_id

        temp = generated / "case0-temp.png"
        temp.write_bytes(png_bytes(4, 3))
        run0 = run_case(0, [
            {"filename": temp.name, "subfolder": "generated", "type": "temp"},
        ])
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.drain(), [])
        zero = self.state(run0)
        self.assertEqual((zero["state"], zero["position"]), ("skipped", 1))
        self.assertTrue(zero["reason"].startswith("正式图片数 0，"))
        self.assertEqual([item["kind"] for item in zero["history"]], ["generate"])

        one = generated / "case1-one.png"
        one.write_bytes(png_bytes(6, 4, mode="RGBA"))
        one_temp = generated / "case1-temp.png"
        one_temp.write_bytes(png_bytes(4, 3))
        run1 = run_case(1, [
            {"filename": one.name, "subfolder": "generated", "type": "output"},
            {"filename": one_temp.name, "subfolder": "generated", "type": "temp"},
        ])
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.drain(), [])
        below = self.state(run1)
        self.assertEqual((below["state"], below["position"]), ("skipped", 1))
        self.assertTrue(below["reason"].startswith("正式图片数 1，"))
        self.assertEqual([item["kind"] for item in below["history"]], ["generate"])
        self.assertEqual([call for call in self.cap_calls if call[0] == "gallery.favorite"], [])

        first = generated / "case2-a.png"
        second = generated / "case2-b.png"
        two_temp = generated / "case2-temp.png"
        first.write_bytes(png_bytes(6, 4, mode="RGBA"))
        second.write_bytes(png_bytes(5, 3, color=(70, 100, 130)))
        two_temp.write_bytes(png_bytes(4, 3))
        run2 = run_case(2, [
            {"filename": first.name, "subfolder": "generated", "type": "output"},
            {"filename": two_temp.name, "subfolder": "generated", "type": "temp"},
            {"filename": second.name, "subfolder": "generated", "type": "output"},
        ])
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.drain(), [])
        reached = self.state(run2)
        self.assertEqual((reached["state"], reached["position"]), ("ready", 2))
        self.assertEqual([item["kind"] for item in reached["history"]], ["generate", "images"])
        self.assertEqual(reached["history"][-1]["result"], "正式图片数 2")
        # The threshold passes, then the remaining post-processing chain completes.
        for _ in range(3):
            self.assertEqual(self.drain(), [])
        final = self.state(run2)
        self.assertEqual((final["state"], final["position"], len(final["history"])),
                         ("completed", 5, 5))
        self.assertEqual([item["kind"] for item in final["history"]],
                         ["generate", "images", "organize", "upscale", "favorite"])
        folder = self.local_out / ("MIMI-" + hashlib.sha256(b"flow-count-2").hexdigest()[:12])
        self.assertEqual(len(list(folder.glob("*.png"))), 4)
        favorites = [call for call in self.cap_calls if call[0] == "gallery.favorite"]
        self.assertEqual(len(favorites), 2)
        self.assertEqual(len(self.api.posts), 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
