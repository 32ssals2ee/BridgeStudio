"""Offline tests for one-click workflow recipe generation from a style archive."""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "py"))
from agentbridge import config, plugins, registry  # noqa: E402
from agentbridge.output import CliError  # noqa: E402


def _load_service():
    path = ROOT / "plugins" / "style" / "service.py"
    spec = importlib.util.spec_from_file_location("style_service_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class StyleRecipeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        cfg = dict(config.DEFAULTS)
        cfg["default_workflow"] = "demo"
        (self.home / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        env = patch.dict(os.environ, {"AGENT_BRIDGE_HOME": str(self.home),
                                      "AGENT_BRIDGE_ROOT": str(ROOT), "TAG_LIBRARY_HOME": str(self.home)})
        env.start()
        self.addCleanup(env.stop)
        for ctx in (
            patch.object(config, "_data_root", None),
            patch.object(config, "_cache", None),
            patch.object(config, "_active_path", None),
            patch.object(config, "CONFIG_PATH", self.home / "config.json"),
        ):
            ctx.start()
            self.addCleanup(ctx.stop)
        self.service = _load_service()
        self.service._LOAD_CACHE.clear()
        self.addCleanup(self.service._LOAD_CACHE.clear)
        spec = {
            "id": "demo", "prompt_slot": "positive",
            "fields": [{"key": "positive"}, {"key": "negative"}, {"key": "steps"},
                       {"key": "cfg"}, {"key": "sampler_name"}],
        }
        patcher = patch.object(self.service.registry, "get", return_value=spec)
        patcher.start()
        self.addCleanup(patcher.stop)

    def register_style(self):
        ctx = plugins.PluginContext("style", ROOT / "plugins" / "style", {})
        self.service.register_routes(ctx)
        discover = patch.object(plugins, "discover", return_value=[ctx])
        discover.start()
        self.addCleanup(discover.stop)

    def test_snapshot_capability_is_local_admin_only_and_read_only(self):
        self.register_style()
        cap, = plugins.capability_providers("style.snapshots")
        self.assertEqual((cap["scope"], cap["admin_only"], cap["kind"]), ("local", True, "source"))
        for role, remote in (("viewer", "127.0.0.1"), ("admin", "192.0.2.1"), (None, None), ("admin", None)):
            with self.subTest(role=role, remote=remote), plugins.request_context(role, remote):
                with self.assertRaises(CliError) as err:
                    plugins.call_capability("style.snapshots", {}, plugin="style")
                self.assertEqual(err.exception.code, "forbidden")
        with plugins.request_context("admin", "::1"):
            with self.assertRaises(CliError) as err:
                plugins.call_capability("style.snapshots", {"path": "other"}, plugin="style")
            self.assertEqual(err.exception.code, "bad_param")
            result = plugins.call_capability("style.snapshots", {}, plugin="style")
        self.assertEqual(result["result"], {"instance_id": "default", "items": []})
        self.assertFalse((config.state_root() / "presets").exists())

    def test_snapshots_bind_instance_and_presets_to_one_config(self):
        self.register_style()
        self.service.define_style("first", "demo")
        first = config.load()
        second = dict(first, active_instance="second")
        with patch.object(config, "load", return_value=second):
            self.service.define_style("other", "demo")
        with plugins.request_context("admin", "127.0.0.1"), patch.object(config, "load", side_effect=[first, second]):
            for instance, name in (("default", "first"), ("second", "other")):
                result = plugins.call_capability("style.snapshots", {}, plugin="style")["result"]
                self.assertEqual(result["instance_id"], instance)
                self.assertEqual([row["name"] for row in result["items"]], [name])

    def test_snapshots_expand_inheritance_and_preserve_stack(self):
        self.register_style()
        stack = [
            {"name": "group/ink", "strength": 0.7000001, "clipStrength": 0, "active": True},
            {"name": "group/ink", "strength": 0.4, "clipStrength": 0.8, "active": False},
        ]
        self.service.define_style("base", "demo", stack=stack, params={"steps": 12, "positive": "ink"})
        self.service.define_style("child", extends="base", params={"steps": 20})
        path = self.service._path()
        before = path.read_bytes()
        with plugins.request_context("admin", "127.0.0.1"):
            rows = plugins.call_capability("style.snapshots", {}, plugin="style")["result"]["items"]
            child = next(row for row in rows if row["name"] == "child")
            self.assertEqual(child["workflow"], "demo")
            self.assertEqual(child["chain"], ["base", "child"])
            self.assertEqual(child["lora"], stack)
            self.assertEqual(child["params"], {"steps": 20, "positive": "ink"})
            text = plugins.call_capability("style.text", {"name": "child"}, plugin="style")
            self.assertEqual(text["result"], {"name": "child", "text": "ink"})
        self.assertNotIn("params", self.service.list_styles()[0])
        self.assertEqual(path.read_bytes(), before)

    def test_snapshot_errors_are_isolated_and_private(self):
        self.register_style()
        private = str(self.home / "private.safetensors")
        path = self.service._save({
            "valid": {"params": {"positive": "ink"}},
            "broken": {"extends": private},
            "bad": {"lora_add": {"a": "bad"}},
            "invalid": None,
            "local": {"lora": [{"name": private}]},
            "nested": {"params": {"inputs": [{"source": private}]}},
            "traversal": {"lora": [{"name": "../private.safetensors"}]},
            "embedded": {"params": {"positive": "source: " + private}},
            "title · " + private: {"workflow": "demo"},
            "bad_float": {"lora_add": {"a": "NaN"}},
            " ": {"workflow": "demo"},
        })
        with plugins.request_context("admin", "127.0.0.1"):
            rows = plugins.call_capability("style.snapshots", {}, plugin="style")["result"]["items"]
            self.assertNotIn("private.safetensors", json.dumps(rows))
            self.assertEqual(len(rows), 11)
            valid, = [row for row in rows if "error" not in row]
            self.assertEqual(valid["params"], {"positive": "ink"})
            for item in rows:
                if item is not valid:
                    self.assertEqual(item, {"name": item["name"], "error": "invalid_style"})
            path.write_text("{", encoding="utf-8")
            with self.assertRaises(CliError) as err:
                plugins.call_capability("style.snapshots", {}, plugin="style")
            self.assertEqual(err.exception.code, "bad_param")
            self.assertNotIn(str(self.home), str(vars(err.exception)))

    def test_recipe_from_archive_creates_recipe_and_preserves_weights(self):
        res = self.service.recipe_from_archive({
            "title": "纸纹画风", "file": "paper.md",
            "positive": "soft paper", "negative": "noise",
            "loras": [
                {"name": "ink.safetensors", "model_weight": 0.8, "clip_weight": 0.4, "active": True},
                {"name": "off.safetensors", "model_weight": 0.5, "clip_weight": 0.5, "active": False},
            ],
            "sampler": {"steps": 20, "cfg": 6.5, "sampler": "euler", "scheduler": "normal"},
        })
        self.assertEqual(res["name"], "纸纹画风")
        self.assertEqual(res["workflow"], "demo")
        self.assertEqual(res["lora_count"], 1)
        self.assertEqual(res["params"], ["cfg", "negative", "positive", "sampler_name", "steps"])
        self.service._LOAD_CACHE.clear()
        data = self.service._load()
        item = data["纸纹画风"]
        self.assertEqual(item["workflow"], "demo")
        self.assertEqual(item["lora"][0]["name"], "ink.safetensors")
        self.assertAlmostEqual(item["lora"][0]["clipStrength"], 0.4)
        self.assertEqual(item["lora"][1], dict(name="off.safetensors", strength=0.5, clipStrength=0.5, active=False))
        self.assertEqual(item["params"]["positive"], "soft paper")
        self.assertEqual(item["params"]["sampler_name"], "euler")
        second = self.service.recipe_from_archive({"title": "纸纹画风", "positive": "x"})
        self.assertEqual(second["name"], "纸纹画风 2")

    def test_recipe_requires_default_workflow_when_unspecified(self):
        with patch.object(self.service.config, "load", return_value={}):
            with self.assertRaises(CliError) as err:
                self.service.recipe_from_archive({"title": "x"})
        self.assertEqual(err.exception.code, "bad_param")

    def test_recipe_rejects_unknown_workflow(self):
        with patch.object(self.service.registry, "get", side_effect=CliError("not_found", "missing")):
            with self.assertRaises(CliError):
                self.service.recipe_from_archive({"title": "x", "workflow": "missing"})

    def test_recipe_rejects_invalid_payloads_and_read_only_sessions(self):
        for payload in (
            {"title": "x", "loras": "not-a-list"},
            {"title": "x", "loras": [{"name": "a", "strength": {"a": 1}}]},
            {"title": "x", "loras": [{"name": "a", "strength": float("nan")}]},
            {"title": "x", "loras": [{"name": "a"}] * 129},
            {"title": "x", "sampler": "bad"},
            {"title": "x", "sampler": {"steps": [1]}},
            {"title": "x", "sampler": {"sampler_name": "bad\nname"}},
            {"title": "x", "positive": {"nested": True}},
            {"title": "x", "workflow": 123},
        ):
            with self.subTest(payload=payload):
                with self.assertRaises(CliError) as err:
                    self.service.recipe_from_archive(payload)
                self.assertEqual(err.exception.code, "bad_param")
        with plugins.request_context("viewer", "127.0.0.1"):
            with self.assertRaises(CliError) as err:
                self.service.recipe_from_archive({"title": "x", "positive": "p"})
        self.assertEqual(err.exception.code, "forbidden")
        self.assertEqual(self.service._load(), {})


class RecipeTargetTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, AGENT_BRIDGE_HOME=str(self.root), AGENT_BRIDGE_ROOT=str(self.root)))
        for obj, key, value in (
            (config, "ROOT", self.root), (config, "_data_root", None), (config, "_cache", None),
            (config, "_active_path", None), (config, "CONFIG_PATH", self.root / "config.json"),
            (registry, "_cache", None), (registry, "_errors", []),
        ):
            self.enterContext(patch.object(obj, key, value))
        self.service = _load_service()
        self.workflows = self.root / "workflows"
        self.workflows.mkdir()
        self.path = self.workflows / "demo.json"
        self.graph = self.workflows / "demo.api.json"
        self.rows = [dict(name="A.safetensors", strength=0.63000001, clipStrength=0.4, active=True),
                     dict(name="A.safetensors", strength=0, clipStrength=0, active=False)]
        self.enterContext(plugins.request_context("admin", "127.0.0.1"))
        self.install("ink")
        self.service.recipe_from_archive(dict(title="Ink", workflow="demo", loras=self.rows,
                                              positive="ink", negative="dust"))

    def install(self, *keys):
        fields = [dict(key=key, node="1", input=key, type="textarea") for key in ("caption", "avoid")]
        graph = {"1": dict(class_type="Text", inputs=dict(caption="", avoid=""))}
        for number, key in enumerate(keys, 2):
            fields.append(dict(key=key, type="loras", node=str(number), input="loras", label="LoRA"))
            graph[str(number)] = dict(class_type="Lora Loader (LoraManager)", inputs=dict(loras={"__value__": []}, text=""))
        defaults = dict(seed=777, caption="pilot", lora_stack=["old:0.3"])
        spec = dict(id="demo", fields=fields, api_file=self.graph.name, defaults=defaults,
                    prompt_slot="caption", negative_slot="avoid")
        self.graph.write_text(json.dumps(graph), encoding="utf-8")
        self.path.write_text(json.dumps(spec), encoding="utf-8")
        registry.load_all(refresh=True)
        return spec

    def defaults(self):
        return json.loads(self.path.read_text(encoding="utf-8"))["defaults"]

    def test_real_default_graph_reopen_and_undo_keep_original_recipe(self):
        for key in ("ink", "lora_stack"):
            original = self.install(key)["defaults"]
            archive = self.service._path().read_bytes()
            graph = json.loads(self.graph.read_text(encoding="utf-8"))
            result = self.service._api_use({}, dict(name="Ink"))
            self.assertEqual(result["target"], key)
            self.assertEqual(self.defaults(), {**original, key: self.rows, "caption": "ink", "avoid": "dust"})
            spec = registry.get("demo")
            run = registry.apply_values(registry.load_graph(spec), spec, {})
            self.assertEqual(registry.dump_lora_specs(run["2"]["inputs"]["loras"]["__value__"]), self.rows)
            self.assertEqual(json.loads(self.graph.read_text(encoding="utf-8")), graph)
            self.assertFalse(self.service.apply_style("Ink")["changed"])
            reopened = _load_service()
            self.assertEqual(reopened.match_current("demo"), ["Ink"])
            history, = reopened._api_list({})["undo"]
            self.assertEqual(history["undo_id"], result["undo_id"])
            reopened._api_undo({}, history)
            self.assertEqual(self.defaults(), original)
            self.assertEqual(self.service._path().read_bytes(), archive)

    def test_ambiguous_manager_requires_choice_and_cli_roundtrips_one_side(self):
        original = self.install("lora_stack", "k2")["defaults"]
        s = self.service
        s.define_style("child", extends="Ink", params={"caption": "override"})
        plan = s._api_use({}, dict(name="child", dry_run=True))
        self.assertIsNone(plan["target"])
        self.assertEqual([m["key"] for m in plan["targets"]], ["lora_stack", "k2"])
        for target in (None, "", "1", "missing", "caption", []):
            with self.assertRaises(CliError):
                s.apply_style("child", target=target)
            with self.assertRaises(CliError):
                s.save_style("copy", "demo", target=target)
        self.assertFalse(s._undo_path().exists())
        self.assertEqual(self.defaults(), original)
        cli = argparse.ArgumentParser()
        s.register(cli.add_subparsers(), cli)
        for command in ("style use child --dry-run", "style use child --target k2",
                        "style save copy --wf demo --target k2 --keys caption", "style undo --wf demo"):
            args = cli.parse_args(command.split())
            with patch.object(s, "emit_ok"):
                self.assertEqual(args.handler(args), 0)
            self.assertEqual(self.defaults()["lora_stack"], original["lora_stack"])
        self.assertEqual(self.defaults(), original)
        self.assertEqual(s._load()["copy"]["lora"], self.rows)
        self.assertEqual(s._load()["copy"]["params"], {"caption": "override"})

    def test_old_param_key_and_absent_hidden_or_duplicate_targets(self):
        s = self.service
        s.define_style("old", "demo", params={"lora_stack": self.rows})
        self.assertEqual(s.apply_style("old")["target"], "ink")
        s.undo_style("demo")
        for change in ({"hidden": True}, {"node": "9"}, {"node": "2", "key": "other"}):
            spec = self.install("ink")
            if "key" in change:
                spec["fields"].append(dict(spec["fields"][-1], **change))
            else:
                spec["fields"][-1].update(change)
            self.path.write_text(json.dumps(spec), encoding="utf-8")
            with self.assertRaises(CliError):
                s.apply_style("Ink")
            self.assertEqual(self.defaults(), spec["defaults"])
        self.install()
        with self.assertRaises(CliError):
            s.apply_style("Ink")
        s.define_style("words", "demo", params={"caption": "words"})
        self.assertIsNone(s.apply_style("words")["target"])

    def test_stale_selection_instance_failure_and_retry(self):
        s = self.service
        plan = s.apply_style("Ink", dry_run=True)
        for payload in ({"instance_id": "other"}, {"dry_run": "false"}):
            with self.assertRaises(CliError):
                s._api_use({}, dict(name="Ink", **payload))
        s.define_style("Ink", params={"caption": "edited"})
        with self.assertRaises(CliError):
            s.apply_style("Ink", revision=plan["revision"])
        saved = s.apply_style("Ink")
        s.define_style("child", extends="Ink", params={"caption": "new"})
        with patch.object(registry, "update_spec_file", side_effect=OSError("interrupted")):
            with self.assertRaises(OSError):
                s.apply_style("child")
        self.assertEqual(self.defaults()["caption"], "edited")
        self.assertEqual(s._api_list({})["undo"][0]["undo_id"], saved["undo_id"])
        s.apply_style("child")
        with self.assertRaises(CliError):
            s.undo_style("demo", undo_id=saved["undo_id"])
        with self.assertRaises(CliError):
            s.undo_style("demo", instance="other")
        s.undo_style("demo")
        self.assertEqual(self.defaults()["caption"], "edited")

    def test_variant_targets_stale_mapping_and_interrupted_undo(self):
        s = self.service
        spec = self.install("moss", "k2")
        spec.update(variant_field="mode", default_variant="single",
                    api_variants={"single": self.graph.name, "dual": self.graph.name})
        spec["fields"][-1]["variants"] = ["dual"]
        spec["fields"].append(dict(key="mode", type="select", virtual=True, options=["single", "dual"]))
        self.path.write_text(json.dumps(spec), encoding="utf-8")
        plan = s.apply_style("Ink", dry_run=True)
        self.assertEqual(plan["target"], "moss")
        with self.assertRaises(CliError):
            s.apply_style("Ink", target="k2")
        spec["defaults"]["mode"] = "dual"
        self.path.write_text(json.dumps(spec), encoding="utf-8")
        with self.assertRaises(CliError):
            s.apply_style("Ink", target="moss", revision=plan["revision"])
        s.apply_style("Ink", target="k2")
        with patch.object(s, "_write_json_atomic", side_effect=OSError("interrupted")):
            with self.assertRaises(OSError):
                s.undo_style("demo")
        with patch.object(registry, "update_spec_file", side_effect=AssertionError("duplicate write")):
            s.undo_style("demo")
        self.assertEqual(self.defaults(), spec["defaults"])
        self.assertEqual(s._api_list({})["undo"], [])

    def test_read_only_and_switched_instance_cannot_overwrite_previous_selection(self):
        s = self.service
        original = self.defaults()
        plan = s.apply_style("Ink", dry_run=True)
        with plugins.request_context("viewer", "127.0.0.1"):
            for action in (s._api_use, s._api_undo, s._api_save):
                with self.assertRaises(CliError) as err:
                    action({}, dict(name="Ink", workflow="demo"))
                self.assertEqual(err.exception.code, "forbidden")
        other = dict(config.load(), active_instance="other")
        with patch.object(config, "load", return_value=other):
            s.define_style("Ink", "demo", stack="B:1")
            with self.assertRaises(CliError):
                s._api_use({}, dict(name="Ink", instance_id=plan["instance_id"]))
            with self.assertRaises(CliError):
                s.apply_style("Ink", revision=plan["revision"])
        self.assertEqual(self.defaults(), original)
        self.assertEqual(s._load()["Ink"]["lora"], self.rows)


if __name__ == "__main__":
    unittest.main()
