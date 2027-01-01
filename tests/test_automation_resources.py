#!/usr/bin/env python
"""Model-resource confirmation acceptance checks using isolated temporary state."""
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
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT
sys.path[:0] = [str(REPO / "tests"), str(REPO / "py")]

import test_batch_ledger as ledger
from PIL import Image
from agentbridge import config, plugins, registry
from agentbridge.output import CliError
from agentbridge.services import batch_flow, batch_ledger


def seed_png(color=(25, 90, 160)):
    output = io.BytesIO()
    Image.new("RGB", (7, 5), color).save(output, "PNG")
    return output.getvalue()


class ResourceHandler(ledger.Handler):
    def do_GET(self):
        api = self.server
        path = urlsplit(self.path).path
        if path == "/models/loras":
            api.calls.append(path)
            if api.models_fail:
                self.reply({"error": "offline"}, 503)
            else:
                self.reply(api.lora_inventory)
            return
        if path.startswith("/object_info/"):
            cls = unquote(path.rsplit("/", 1)[1])
            api.calls.append(path)
            if api.info_fail:
                self.reply({"error": "offline"}, 503)
                return
            value = api.object_info.get(cls)
            self.reply({cls: copy.deepcopy(value)} if value else {})
            return
        super().do_GET()


def resume_flow():
    root = Path(os.environ["AUTOMATION_TEST_ROOT"]).resolve()
    run_id = os.environ.get("AUTOMATION_TEST_RUN_ID", "run-main")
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
    with plugins.request_context("admin", "127.0.0.1"):
        batch_flow.drain(lambda: False, lambda stage, exc: errors.append({
            "stage": stage, "code": getattr(exc, "code", type(exc).__name__),
        }))
        listed = batch_flow.execute({"action": "list"})
        with batch_ledger._ledger() as db:
            batches = db.execute("SELECT count(*) FROM batches").fetchone()[0]
            proposals = db.execute("SELECT count(*) FROM flow_proposals").fetchone()[0]
    run = next((row for row in listed["runs"] if row["run_id"] == run_id), None)
    print(json.dumps({
        "errors": errors, "run": run, "batches": batches, "proposals": proposals,
    }, ensure_ascii=False, sort_keys=True))
    return 0 if not errors else 1


if len(sys.argv) > 1 and sys.argv[1] == "--resume-flow":
    raise SystemExit(resume_flow())


class ResourceConfirmationAcceptance(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        use = self.stack.enter_context
        self.root = Path(use(tempfile.TemporaryDirectory(dir=REPO / "tests", prefix="flow-resources-")))
        use(patch.dict(os.environ, AGENT_BRIDGE_ROOT=str(self.root), AGENT_BRIDGE_HOME=str(self.root)))
        use(patch.object(config, "ROOT", self.root))
        use(patch.object(config, "_data_root", self.root))
        use(patch.object(config, "_active_path", None))
        use(patch.object(config, "_cache", None))
        use(patch.object(registry, "_cache", None))
        use(patch.object(plugins, "_loaded", []))
        use(plugins.request_context("admin", "127.0.0.1"))
        self.local_out = self.root / "out-local"
        self.other_out = self.root / "out-other"
        self.local_out.mkdir()
        self.other_out.mkdir()
        self.api = self.start_api()
        self.other_api = self.start_api()
        self.config_path = self.root / "config.json"
        self.config_path.write_text(json.dumps({
            "data_dir": str(self.root),
            "active_instance": "local",
            "local_auto_login": False,
            "queue_memory_enabled": False,
            "instances": [
                {"id": "local", "comfy_url": self.api.url, "output_dir": str(self.local_out)},
                {"id": "other", "comfy_url": self.other_api.url, "output_dir": str(self.other_out)},
            ],
        }), encoding="utf-8")
        config.load(self.config_path)

        use(patch.object(plugins, "capability_providers",
                         side_effect=lambda name: [{"plugin": "batch"}] if name == "batch.accept" else []))
        self.workflow_dir = self.root / "workflows"
        self.workflow_dir.mkdir()
        self.write_workflows()

    def start_api(self):
        api = ThreadingHTTPServer(("127.0.0.1", 0), ResourceHandler)
        api.url = "http://127.0.0.1:" + str(api.server_port)
        api.online = api.directed = api.confirm_cancel = True
        api.calls, api.posts, api.pending, api.running = [], [], [], []
        api.history, api.replies, api.codes, api.drop = {}, {}, {}, set()
        api.uploads, api.upload_receipt = [], {}
        api.entered, api.release = threading.Event(), threading.Event()
        api.release.set()
        api.info_fail = False
        api.models_fail = False
        api.lora_inventory = []
        api.object_info = {
            "UNETLoader": {"input": {"required": {"unet_name": ["COMBO", {"options": []}]}}},
            "CLIPLoader": {"input": {"required": {"clip_name": ["COMBO", {"options": []}]}}},
            "VAELoader": {"input": {"required": {"vae_name": ["COMBO", {"options": []}]}}},
            "LoraLoader": {"input": {"required": {
                "model": ["MODEL", {}], "clip": ["CLIP", {}],
                "lora_name": ["COMBO", {"options": []}],
                "strength_model": ["FLOAT", {}], "strength_clip": ["FLOAT", {}],
            }}},
            "Lora Loader (LoraManager)": {"input": {
                "required": {"loras": ["STRING", {}]},
                "optional": {"model": ["MODEL", {}], "clip": ["CLIP", {}], "text": ["STRING", {}]},
            }},
            "Draw": {"input": {"required": {
                "seed": ["INT", {"max": 999}], "text": ["STRING", {}],
            }}},
            "SaveImage": {"input": {"required": {"images": ["IMAGE", {}]}}},
            "LoadImage": {"input": {"required": {"image": ["COMBO", {"options": ["valid.png"]}]}}},
        }
        thread = threading.Thread(target=api.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(api.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(api.shutdown)
        self.addCleanup(api.release.set)
        return api

    def write_workflows(self):
        native_spec = {
            "id": "native-models", "api_file": "native-models.api.json",
            "fields": [
                {"key": "unet", "type": "text", "node": "1", "input": "unet_name"},
                {"key": "clip", "type": "text", "node": "2", "input": "clip_name"},
                {"key": "vae", "type": "text", "node": "3", "input": "vae_name"},
                {"key": "caption", "type": "text", "node": "4", "input": "text"},
                {"key": "seed", "type": "seed", "node": "4", "input": "seed"},
            ],
            "defaults": {
                "unet": "missing/unet-main.safetensors",
                "clip": "missing/clip-main.safetensors",
                "vae": "keep/vae-main.safetensors",
                "caption": "preserve prompt",
                "seed": 123,
            },
        }
        native_graph = {
            "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "missing/unet-main.safetensors"}},
            "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "missing/clip-main.safetensors"}},
            "3": {"class_type": "VAELoader", "inputs": {"vae_name": "keep/vae-main.safetensors"}},
            "4": {"class_type": "Draw", "inputs": {"seed": 123, "text": "preserve prompt"}},
        }
        (self.workflow_dir / "native-models.json").write_text(json.dumps(native_spec), encoding="utf-8")
        (self.workflow_dir / "native-models.api.json").write_text(json.dumps(native_graph), encoding="utf-8")

        manager_spec = {"id": "mixed-loras", "api_file": "mixed-loras.api.json", "fields": []}
        manager_graph = {
            "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "missing/mixed-unet.safetensors"}},
            "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "keep/clip.safetensors"}},
            "3": {"class_type": "LoraLoader", "inputs": {
                "model": ["1", 0], "clip": ["2", 0],
                "lora_name": "missing/native-lora.safetensors",
                "strength_model": 0.7, "strength_clip": 0.3,
            }},
            "4": {"class_type": "Lora Loader (LoraManager)", "inputs": {
                "model": ["3", 0], "clip": ["2", 0],
                "loras": [
                    {"name": "dup_lora.safetensors", "strength": 0.8, "clipStrength": 0.8, "active": True},
                    {"name": "disabled_missing.safetensors", "strength": 0.25, "clipStrength": 0.25, "active": False},
                ],
                "text": "keep <lora:dup_lora.safetensors:0.8> tail",
            }},
            "5": {"class_type": "Draw", "inputs": {"seed": 42, "text": "other prompt"}},
        }
        (self.workflow_dir / "mixed-loras.json").write_text(json.dumps(manager_spec), encoding="utf-8")
        (self.workflow_dir / "mixed-loras.api.json").write_text(json.dumps(manager_graph), encoding="utf-8")

        bad_image_spec = {"id": "bad-image", "api_file": "bad-image.api.json", "fields": []}
        bad_image_graph = {
            "1": {"class_type": "LoadImage", "inputs": {"image": "missing.png"}},
            "2": {"class_type": "UNETLoader", "inputs": {"unet_name": "missing/unet.safetensors"}},
            "3": {"class_type": "Draw", "inputs": {"seed": 7, "text": "prompt"}},
        }
        (self.workflow_dir / "bad-image.json").write_text(json.dumps(bad_image_spec), encoding="utf-8")
        (self.workflow_dir / "bad-image.api.json").write_text(json.dumps(bad_image_graph), encoding="utf-8")

    def set_options(self, api, cls, port, options):
        api.object_info[cls]["input"]["required"][port][1]["options"] = list(options)

    def configure_native(self, api=None, *, unet=(), clip=("missing/clip-main.safetensors",),
                         vae=("keep/vae-main.safetensors",)):
        api = api or self.api
        self.set_options(api, "UNETLoader", "unet_name", unet)
        self.set_options(api, "CLIPLoader", "clip_name", clip)
        self.set_options(api, "VAELoader", "vae_name", vae)

    def save_flow(self, flow_id, workflow="native-models", params=None, target="local"):
        batch_flow.execute({
            "action": "save", "flow_id": flow_id, "name": flow_id, "target": target,
            "steps": [{"kind": "generate", "workflow": workflow, "params": dict(params or {})}],
        })

    def start(self, flow_id, run_id="run-main"):
        batch_flow.execute({"action": "run", "flow_id": flow_id, "run_id": run_id})

    def state(self, run_id="run-main"):
        listed = batch_flow.execute({"action": "list"})
        return next(row for row in listed["runs"] if row["run_id"] == run_id)

    def drain(self):
        errors = []
        batch_flow.drain(lambda: False, lambda stage, exc: errors.append((
            stage, getattr(exc, "code", type(exc).__name__), str(exc),
        )))
        return errors

    def confirm(self, state, proposal_id, replacements, *, version=None, **extra):
        return batch_flow.execute(dict({
            "action": "confirm", "run_id": state["run_id"],
            "version": state["version"] if version is None else version,
            "proposal_id": proposal_id, "confirm": True, "replacements": replacements,
        }, **extra))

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

    def counts(self):
        with batch_ledger._ledger() as db:
            return {
                "runs": db.execute("SELECT count(*) FROM flow_runs").fetchone()[0],
                "batches": db.execute("SELECT count(*) FROM batches").fetchone()[0],
                "proposals": db.execute("SELECT count(*) FROM flow_proposals").fetchone()[0],
            }

    def spawn_resume(self, run_id="run-main"):
        env = os.environ.copy()
        env.update(AGENT_BRIDGE_HOME=str(self.root), AGENT_BRIDGE_ROOT=str(self.root),
                   TMP=str(self.root), TEMP=str(self.root), TMPDIR=str(self.root),
                   AUTOMATION_TEST_ROOT=str(self.root), AUTOMATION_TEST_RUN_ID=run_id)
        dependencies = [entry for entry in sys.path if entry and (
            (Path(entry) / "requests").is_dir() or (Path(entry) / "PIL").is_dir()
        )]
        if dependencies:
            previous = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = os.pathsep.join([*dependencies, *([previous] if previous else [])])
        result = subprocess.run(
            [sys.executable, "-B", "-X", "utf8", str(Path(__file__).resolve()), "--resume-flow"],
            cwd=str(REPO), env=env, capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        return json.loads(result.stdout.strip().splitlines()[-1])

    def test_multi_native_confirm_restart_submit_and_history(self):
        self.configure_native(
            unet=("unet-main.safetensors", "moved/unet-main-v2.safetensors"),
            clip=("clip/text-encoder-fp16.safetensors", "unrelated.safetensors"),
        )
        self.save_flow("flow-models", params={"caption": "flow keeps this"})
        with batch_ledger._ledger() as db:
            original_steps = db.execute("SELECT steps FROM flows WHERE flow_id='flow-models'").fetchone()[0]
        self.start("flow-models")
        errors = self.drain()
        self.assertEqual(errors, [])
        waiting = self.state()
        self.assertEqual((waiting["state"], waiting["position"]), ("confirm", 0))
        proposal = waiting["proposal"]
        slots = {item["slot_key"]: item for item in proposal["missing"]}
        self.assertEqual(set(slots), {"1:unet_name", "2:clip_name"})
        self.assertIn("moved/unet-main-v2.safetensors", slots["1:unet_name"]["candidates"])
        self.assertIn("clip/text-encoder-fp16.safetensors", slots["2:clip_name"]["candidates"])
        self.assertEqual(self.counts(), {"runs": 1, "batches": 0, "proposals": 1})
        self.assertEqual(self.api.posts, [])

        choices = {
            "1:unet_name": "moved/unet-main-v2.safetensors",
            "2:clip_name": "clip/text-encoder-fp16.safetensors",
        }
        pid = proposal["proposal_id"]
        self.assert_code("version_conflict", self.confirm, waiting, pid, choices,
                         version=waiting["version"] - 1)
        self.assert_code("version_conflict", self.confirm, waiting, "0" * 64, choices)
        self.assert_code("version_conflict", self.confirm, waiting, pid, choices, confirm=False)
        self.assert_code("bad_param", self.confirm, waiting, pid, {"1:unet_name": choices["1:unet_name"]})
        self.assert_code("bad_param", self.confirm, waiting, pid, dict(choices, extra="x"))
        self.assert_code("bad_param", self.confirm, waiting, pid,
                         {"1:unet_name": "not-listed.safetensors", "2:clip_name": choices["2:clip_name"]})
        self.assertEqual(self.state()["state"], "confirm")
        self.assertEqual(self.api.posts, [])

        before_restart = self.spawn_resume()
        self.assertEqual(before_restart["errors"], [])
        self.assertEqual(before_restart["run"]["state"], "confirm")
        self.assertEqual((before_restart["batches"], before_restart["proposals"]), (0, 1))

        def confirm_once(_):
            try:
                with plugins.request_context("admin", "127.0.0.1"):
                    self.confirm(waiting, pid, choices)
                return "accepted"
            except CliError as exc:
                return exc.code

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(confirm_once, range(2)))
        self.assertEqual(sorted(outcomes), ["accepted", "version_conflict"])
        confirmed = self.state()
        self.assertEqual((confirmed["state"], confirmed["position"]), ("ready", 0))
        self.assertEqual(self.counts()["batches"], 0)
        self.assertEqual(self.api.posts, [])

        self.switch_active("other")
        self.drain()
        switched = self.state()
        self.assertEqual((switched["state"], switched["reason"]), ("ready", "target_changed"))
        self.assertEqual(self.counts()["batches"], 0)
        self.assertEqual(self.api.posts, [])
        self.switch_active("local")

        resumed = self.spawn_resume()
        self.assertEqual(resumed["errors"], [])
        self.assertEqual(resumed["run"]["state"], "waiting")
        self.assertEqual((resumed["batches"], resumed["proposals"]), (1, 0))
        self.assertEqual(self.api.posts, [])
        with batch_ledger._ledger() as db:
            job_id = db.execute("SELECT job_id FROM jobs").fetchone()[0]
            prepared = batch_ledger.work_input(db, job_id)
            current_steps = db.execute("SELECT steps FROM flows WHERE flow_id='flow-models'").fetchone()[0]
        self.assertEqual(current_steps, original_steps)
        graph, params = prepared["graph"], prepared["params"]
        self.assertEqual(graph["1"]["inputs"]["unet_name"], choices["1:unet_name"])
        self.assertEqual(graph["2"]["inputs"]["clip_name"], choices["2:clip_name"])
        self.assertEqual(graph["3"]["inputs"]["vae_name"], "keep/vae-main.safetensors")
        self.assertEqual(graph["4"]["inputs"]["text"], "flow keeps this")
        self.assertEqual(params["unet"], choices["1:unet_name"])
        self.assertEqual(params["clip"], choices["2:clip_name"])
        self.assertEqual(params["vae"], "keep/vae-main.safetensors")
        self.assertEqual(params["caption"], "flow keeps this")
        self.assertEqual(params["seed"], 123)

        batch_ledger.recover()
        self.assertEqual(len(self.api.posts), 1)
        posted = self.api.posts[0][2]
        self.assertEqual(posted["1"]["inputs"]["unet_name"], choices["1:unet_name"])
        self.assertEqual(posted["2"]["inputs"]["clip_name"], choices["2:clip_name"])
        self.assertEqual(posted["4"]["inputs"]["text"], "flow keeps this")

        output = self.local_out / "result.png"
        output.write_bytes(seed_png())
        row = self.api.pending.pop(0)
        self.api.history[row[1]] = {
            "prompt": row, "status": {"status_str": "success"},
            "outputs": {"1": {"images": [{"filename": "result.png", "subfolder": "", "type": "output"}]}},
        }
        with batch_ledger._ledger() as db:
            operation = db.execute("SELECT operation_id FROM jobs WHERE prompt_id=?", (row[1],)).fetchone()[0]
        batch_ledger.reconcile(operation)
        self.assertEqual(self.drain(), [])
        finished = self.state()
        self.assertEqual((finished["state"], finished["position"]), ("completed", 1))
        replacement = finished["history"][0]["replacements"]
        self.assertEqual(replacement, [
            {"slot": "1:unet_name", "original": "missing/unet-main.safetensors",
             "selected": choices["1:unet_name"]},
            {"slot": "2:clip_name", "original": "missing/clip-main.safetensors",
             "selected": choices["2:clip_name"]},
        ])
        self.assertEqual(len(self.api.posts), 1)

    def test_recheck_restored_model_and_disappeared_candidate(self):
        self.configure_native(unet=("candidate-a.safetensors",))
        self.save_flow("flow-restore")
        self.start("flow-restore", "run-restore")
        self.assertEqual(self.drain(), [])
        first = self.state("run-restore")
        self.assertEqual(first["state"], "confirm")
        self.assertIn("candidate-a.safetensors", first["proposal"]["missing"][0]["candidates"])

        self.configure_native(unet=("missing/unet-main.safetensors", "candidate-a.safetensors"))
        batch_flow.execute({
            "action": "recheck", "run_id": "run-restore", "version": first["version"],
        })
        self.assertEqual(self.state("run-restore")["state"], "ready")
        self.assertEqual(self.counts()["proposals"], 0)
        self.assertEqual(self.drain(), [])
        restored = self.state("run-restore")
        self.assertEqual((restored["state"], restored["position"]), ("waiting", 0))
        self.assertEqual(self.api.posts, [])
        with batch_ledger._ledger() as db:
            prepared = batch_ledger.work_input(
                db, db.execute("SELECT job_id FROM jobs").fetchone()[0]
            )
        self.assertEqual(prepared["graph"]["1"]["inputs"]["unet_name"], "missing/unet-main.safetensors")

        self.configure_native(unet=("candidate-b.safetensors",))
        self.save_flow("flow-vanish")
        self.start("flow-vanish", "run-vanish")
        self.assertEqual(self.drain(), [])
        second = self.state("run-vanish")
        self.assertEqual(second["state"], "confirm")
        self.assertIn("candidate-b.safetensors", second["proposal"]["missing"][0]["candidates"])

        self.configure_native(unet=("candidate-c.safetensors",))
        self.confirm(second, second["proposal"]["proposal_id"],
                     {"1:unet_name": "candidate-b.safetensors"})
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "version_conflict"))
        vanished = self.state("run-vanish")
        self.assertEqual((vanished["state"], vanished["reason"]), ("failed", "version_conflict"))
        self.assertEqual(self.counts()["batches"], 1, "only restored run may have a batch")
        self.assertEqual(self.api.posts, [])

        batch_flow.execute({
            "action": "retry", "run_id": "run-vanish", "version": vanished["version"],
        })
        self.assertEqual(self.drain(), [])
        reproposed = self.state("run-vanish")
        self.assertEqual(reproposed["state"], "confirm")
        candidates = reproposed["proposal"]["missing"][0]["candidates"]
        self.assertIn("candidate-c.safetensors", candidates)
        self.assertNotIn("candidate-b.safetensors", candidates)
        self.confirm(reproposed, reproposed["proposal"]["proposal_id"],
                     {"1:unet_name": "candidate-c.safetensors"})
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state("run-vanish")["state"], "waiting")
        self.assertEqual(self.counts()["batches"], 2)
        self.assertEqual(self.api.posts, [])

    def test_empty_candidates_cancel_and_non_resource_validation_block(self):
        self.configure_native(unet=())
        self.save_flow("flow-empty")
        self.start("flow-empty", "run-empty")
        self.assertEqual(self.drain(), [])
        empty = self.state("run-empty")
        self.assertEqual(empty["state"], "confirm")
        self.assertEqual(empty["proposal"]["missing"][0]["candidates"], [])
        self.assert_code("bad_param", self.confirm, empty, empty["proposal"]["proposal_id"],
                         {"1:unet_name": "impossible.safetensors"})
        self.assertEqual(self.state("run-empty")["state"], "confirm")
        batch_flow.execute({
            "action": "cancel", "run_id": "run-empty", "version": empty["version"],
        })
        self.assertEqual(self.state("run-empty")["state"], "cancelled")
        self.assertEqual(self.counts()["proposals"], 0)
        self.assertEqual(self.api.posts, [])

        self.configure_native(unet=("candidate.safetensors",))
        self.save_flow("flow-invalid", params={"seed": 5000})
        self.start("flow-invalid", "run-invalid")
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "workflow_validation_failed"))
        invalid = self.state("run-invalid")
        self.assertEqual((invalid["state"], invalid["reason"]),
                         ("failed", "workflow_validation_failed"))
        self.assertEqual(self.counts()["proposals"], 0)
        self.assertEqual(self.counts()["batches"], 0)
        self.assertEqual(self.api.posts, [])

    def test_manager_ambiguity_disabled_rows_and_native_lora_preserved(self):
        self.configure_native(
            unet=("replacement-unet.safetensors",),
            clip=("keep/clip.safetensors",),
            vae=("keep/vae-main.safetensors",),
        )
        self.set_options(self.api, "LoraLoader", "lora_name", ["moved/new_lora.safetensors"])
        self.api.lora_inventory = [
            "setA/dup_lora.safetensors",
            "setB/dup_lora.safetensors",
        ]
        self.save_flow("flow-mixed", workflow="mixed-loras")
        with batch_ledger._ledger() as db:
            original_steps = db.execute("SELECT steps FROM flows WHERE flow_id='flow-mixed'").fetchone()[0]
        self.start("flow-mixed")
        self.assertEqual(self.drain(), [])
        state = self.state()
        self.assertEqual(state["state"], "confirm")
        slots = {item["slot_key"]: item for item in state["proposal"]["missing"]}
        self.assertEqual(set(slots), {"1:unet_name", "3:lora_name", "4:loras:0"})
        self.assertEqual(set(slots["4:loras:0"]["candidates"]),
                         {"setA/dup_lora.safetensors", "setB/dup_lora.safetensors"})
        choices = {
            "1:unet_name": "replacement-unet.safetensors",
            "3:lora_name": "moved/new_lora.safetensors",
            "4:loras:0": "setA/dup_lora.safetensors",
        }
        self.confirm(state, state["proposal"]["proposal_id"], choices)
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.state()["state"], "waiting")
        with batch_ledger._ledger() as db:
            job_id = db.execute("SELECT job_id FROM jobs").fetchone()[0]
            prepared = batch_ledger.work_input(db, job_id)
            current_steps = db.execute("SELECT steps FROM flows WHERE flow_id='flow-mixed'").fetchone()[0]
        self.assertEqual(current_steps, original_steps)
        graph = prepared["graph"]
        self.assertEqual(graph["1"]["inputs"]["unet_name"], "replacement-unet.safetensors")
        native = graph["3"]["inputs"]
        self.assertEqual(native["lora_name"], "moved/new_lora.safetensors")
        self.assertEqual((native["strength_model"], native["strength_clip"]), (0.7, 0.3))
        manager = graph["4"]["inputs"]
        rows = manager["loras"]["__value__"]
        self.assertEqual(rows[0]["name"], "setA/dup_lora.safetensors")
        self.assertEqual((rows[0]["strength"], rows[0]["clipStrength"], rows[0]["active"]),
                         (0.8, 0.8, True))
        self.assertEqual(rows[1]["name"], "disabled_missing.safetensors")
        self.assertEqual((rows[1]["strength"], rows[1]["active"]), (0.25, False))
        self.assertEqual(manager["text"], "keep <lora:setA/dup_lora.safetensors:0.8> tail")
        self.assertEqual(graph["5"]["inputs"]["text"], "other prompt")
        self.assertEqual(manager["model"], ["3", 0])
        self.assertEqual(prepared["params"], {})
        self.assertEqual(self.api.posts, [])

    def test_template_change_after_proposal_blocks_without_delivery(self):
        self.configure_native(unet=("candidate-a.safetensors",))
        self.save_flow("flow-template")
        self.start("flow-template")
        self.assertEqual(self.drain(), [])
        state = self.state()
        self.assertEqual(state["state"], "confirm")
        self.assertEqual([item["slot_key"] for item in state["proposal"]["missing"]], ["1:unet_name"])
        choices = {"1:unet_name": "candidate-a.safetensors"}
        self.confirm(state, state["proposal"]["proposal_id"], choices)
        path = self.workflow_dir / "native-models.api.json"
        changed = json.loads(path.read_text(encoding="utf-8"))
        changed["4"]["inputs"]["text"] = "template changed after proposal"
        path.write_text(json.dumps(changed), encoding="utf-8")
        registry._cache = None
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "stale_preview"))
        failed = self.state()
        self.assertEqual((failed["state"], failed["reason"]), ("failed", "stale_preview"))
        self.assertEqual(self.counts()["batches"], 0)
        self.assertEqual(self.api.posts, [])

    def test_bad_image_and_disconnect_block_without_proposal_or_delivery(self):
        self.configure_native(unet=("candidate-a.safetensors",))
        self.save_flow("flow-bad-image", workflow="bad-image")
        self.start("flow-bad-image", "run-bad-image")
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "workflow_validation_failed"))
        bad_image = self.state("run-bad-image")
        self.assertEqual((bad_image["state"], bad_image["reason"]),
                         ("failed", "workflow_validation_failed"))
        self.assertEqual(self.counts()["proposals"], 0)
        self.assertEqual(self.api.posts, [])

        self.configure_native(unet=("candidate-b.safetensors",))
        self.api.info_fail = True
        self.save_flow("flow-offline")
        self.start("flow-offline", "run-offline")
        errors = self.drain()
        self.assertEqual(errors[0][0:2], ("flow", "workflow_validation_failed"))
        offline = self.state("run-offline")
        self.assertEqual((offline["state"], offline["reason"]),
                         ("failed", "workflow_validation_failed"))
        self.assertEqual(self.counts()["proposals"], 0)
        self.assertEqual(self.counts()["batches"], 0)
        self.assertEqual(self.api.posts, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
