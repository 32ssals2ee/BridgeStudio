"""Local safetensors evidence for style conflict and base-model advice."""
from __future__ import annotations

import json
import os
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path[:0] = [str(HERE), str(ROOT / "py"), str(ROOT / "plugins" / "intake")]

import test_resources  # noqa: E402
from agentbridge import config, models_ops, plugins  # noqa: E402
from intake_core import api  # noqa: E402
from intake_core.errors import CliError  # noqa: E402


def safetensors_bytes(metadata=None, payload=b"data"):
    header = {"tensor": {"dtype": "F32", "shape": [0], "data_offsets": [0, 0]}}
    if metadata is not None:
        header["__metadata__"] = metadata
    raw = json.dumps(header, ensure_ascii=False).encode("utf-8")
    return len(raw).to_bytes(8, "little") + raw + payload


@contextmanager
def directory_link(src, dst):
    # Windows 下使用真实 NTFS 联接点，不依赖开发者模式；退出时必须成对移除。
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(str(src), str(dst))
    else:
        Path(dst).symlink_to(src, target_is_directory=True)
    try:
        yield Path(dst)
    finally:
        if os.name == "nt":
            Path(dst).rmdir()
        else:
            Path(dst).unlink()


class StyleAdvice(unittest.TestCase):
    """Uses Resources.setUp as a fixture only; no unrelated Resources test methods run."""

    def setUp(self):
        test_resources.Resources.setUp(self)
        self.addCleanup(config.reset_cache)
        self.config_path = self.home / "config.json"
        self.comfy_a = self.home / "comfy-a"
        self.comfy_b = self.home / "comfy-b"
        self.custom_loras = self.home / "custom-loras"
        self.downloads = self.home / "downloads"
        self.shared_yaml = self.home / "shared-models"
        for root in (self.comfy_a, self.comfy_b, self.custom_loras, self.downloads, self.shared_yaml):
            root.mkdir(parents=True, exist_ok=True)
        self.configure("default")

    def configure(self, active="default", *, lora_dir=None, downloads=None, shared_model_dirs=None):
        def instance(instance_id, name, url, comfy, lora):
            row = {
                "id": instance_id,
                "name": name,
                "comfy_url": url,
                "comfy_dir": str(comfy),
            }
            if lora is not None:
                row["comfy_lora_dir"] = str(lora)
            return row

        payload = {
            "active_instance": active,
            "instances": [
                instance("default", "Default", "http://127.0.0.1:8188", self.comfy_a, lora_dir),
                instance("second", "Second", "http://127.0.0.1:8189", self.comfy_b, None),
            ],
        }
        if downloads:
            payload["download_dirs"] = [str(downloads)]
        if shared_model_dirs is not None:
            payload["shared_model_dirs"] = [str(path) for path in shared_model_dirs]
        self.config_path.write_text(json.dumps(payload), encoding="utf-8")
        config.reset_cache()
        config.load(self.config_path)

    def put_bytes(self, path, content):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path

    def put_model(self, comfy, category, relative, metadata):
        return self.put_bytes(Path(comfy) / "models" / category / relative, safetensors_bytes(metadata))

    def advise(self, body):
        route = self.routes[("POST", "/api/intake/style-advice")]
        return plugins.call_route(route, {}, body)

    def assert_bad_param(self, body):
        with self.assertRaises(CliError) as caught:
            self.advise(body)
        self.assertEqual(caught.exception.code, "bad_param")

    def test_headers_resolve_across_allowed_model_and_lora_roots(self):
        self.configure("default", lora_dir=self.custom_loras, downloads=self.downloads)
        self.put_model(self.comfy_a, "checkpoints", "base.safetensors",
                       {"modelspec.architecture": "SDXL"})
        self.put_model(self.comfy_a, "diffusion_models", "nested/fifteen.safetensors",
                       {"modelspec.architecture": "SD 1.5"})
        self.put_model(self.comfy_a, "unet", "flux.safetensors",
                       {"modelspec.base_model": "Flux.1"})
        self.put_model(self.comfy_a, "checkpoints", "legacy.safetensors",
                       {"base_model": "sdxl_base_v1-0"})
        self.put_model(self.comfy_a, "checkpoints", "versioned.safetensors",
                       {"ss_base_model_version": "sd15"})
        self.put_bytes(self.downloads / "checkpoints" / "downloaded.safetensors",
                       safetensors_bytes({"modelspec.architecture": "SDXL"}))
        self.put_model(self.comfy_a, "loras", "nested/ink.safetensors",
                       {"modelspec.base_model": "SDXL"})
        self.put_model(self.comfy_a, "loras", "legacy.safetensors",
                       {"base_model": "SD 1.5"})
        self.put_bytes(self.custom_loras / "extra.safetensors",
                       safetensors_bytes({"ss_base_model_version": "sdxl_base_v1-0"}))

        result = self.advise({
            "models": ["base", "nested/fifteen.safetensors", "flux.safetensors", "legacy",
                       "versioned", "downloaded.safetensors", "SDXL", "missing.safetensors"],
            "loras": ["nested/ink", "legacy", "extra", "missing.safetensors"],
        })

        self.assertEqual(result, {
            "models": [
                {"name": "base", "family": "SDXL", "source": "header"},
                {"name": "nested/fifteen.safetensors", "family": "SD 1.5", "source": "header"},
                {"name": "flux.safetensors", "family": "Flux.1", "source": "header"},
                {"name": "legacy", "family": "SDXL", "source": "header"},
                {"name": "versioned", "family": "SD 1.5", "source": "header"},
                {"name": "downloaded.safetensors", "family": "SDXL", "source": "header"},
                {"name": "SDXL", "family": "SDXL", "source": "label"},
                {"name": "missing.safetensors", "family": "", "source": "unknown"},
            ],
            "loras": [
                {"name": "nested/ink", "family": "SDXL", "source": "header"},
                {"name": "legacy", "family": "SD 1.5", "source": "header"},
                {"name": "extra", "family": "SDXL", "source": "header"},
                {"name": "missing.safetensors", "family": "", "source": "unknown"},
            ],
        })
        self.assertEqual(set(result), {"models", "loras"})
        for row in result["models"] + result["loras"]:
            self.assertEqual(set(row), {"name", "family", "source"})
        self.assertNotIn(str(self.home), json.dumps(result, ensure_ascii=False))
        self.assertNotIn(str(self.home).replace("\\", "/"), json.dumps(result, ensure_ascii=False))

    def test_missing_header_fragments_corrupt_or_non_safetensors_stay_unknown(self):
        root = self.comfy_a / "models"
        self.put_bytes(root / "checkpoints" / "looks-like-sdxl.safetensors",
                       safetensors_bytes({"modelspec.title": "no architecture"}))
        self.put_bytes(root / "checkpoints" / "SDXL.safetensors", safetensors_bytes(None))
        self.put_bytes(root / "checkpoints" / "my-sd-1.5-style.safetensors", safetensors_bytes({}))
        self.put_bytes(root / "unet" / "flux-no-header.safetensors", safetensors_bytes(None))
        self.put_bytes(root / "checkpoints" / "unknown-arch.safetensors",
                       safetensors_bytes({"modelspec.architecture": "SomethingCustom"}))
        self.put_bytes(root / "checkpoints" / "corrupt.safetensors",
                       (4).to_bytes(8, "little") + b"{bad")
        self.put_bytes(root / "checkpoints" / "truncated.safetensors", b"\x01\x00")
        self.put_bytes(root / "checkpoints" / "oversized.safetensors",
                       (2 * 1024 * 1024).to_bytes(8, "little") + b"{}")
        bad_utf8 = b"\xff\xfe"
        self.put_bytes(root / "checkpoints" / "nonutf8.safetensors",
                       len(bad_utf8).to_bytes(8, "little") + bad_utf8)
        self.put_bytes(root / "checkpoints" / "plain.bin", safetensors_bytes({"modelspec.architecture": "SDXL"}))
        self.put_bytes(root / "checkpoints" / "plain.ckpt", safetensors_bytes({"modelspec.architecture": "SDXL"}))
        self.put_bytes(root / "checkpoints" / "archive.pt", safetensors_bytes({"modelspec.architecture": "SDXL"}))

        result = self.advise({
            "models": ["looks-like-sdxl.safetensors", "SDXL.safetensors", "SDXL",
                       "my-sd-1.5-style.safetensors", "flux-no-header.safetensors",
                       "unknown-arch.safetensors", "corrupt.safetensors", "corrupt",
                       "truncated.safetensors", "oversized.safetensors", "nonutf8.safetensors",
                       "plain.bin", "plain.ckpt", "archive.pt", "Illustrious-SDXL-v1",
                       "not-found.safetensors"],
            # LoRA names are never architecture declarations, even when they look exact.
            "loras": ["SDXL", "Flux.1", "my-sdxl-lora", "missing.safetensors"],
        })

        rows = result["models"] + result["loras"]
        self.assertTrue(all(row["family"] == "" and row["source"] == "unknown" for row in rows), result)

    def test_exact_architecture_labels_only_for_missing_base_model_files(self):
        result = self.advise({
            "models": ["SDXL", "sd 1.5", "flux.1", "stable-diffusion-xl-v1-base",
                       "sdxl_base_v1-0", "Illustrious-SDXL-v1", "not-a-model"],
            "loras": ["SDXL", "Flux.1", "sd15", "Illustrious-SDXL-v1"],
        })
        self.assertEqual(
            [(row["family"], row["source"]) for row in result["models"]],
            [("SDXL", "label"), ("SD 1.5", "label"), ("Flux.1", "label"), ("SDXL", "label"),
             ("SDXL", "label"), ("", "unknown"), ("", "unknown")],
        )
        self.assertEqual(
            [(row["family"], row["source"]) for row in result["loras"]],
            [("", "unknown"), ("", "unknown"), ("", "unknown"), ("", "unknown")],
        )

    def test_file_header_wins_over_label_and_metadata_key_priority(self):
        self.put_model(self.comfy_a, "checkpoints", "SDXL.safetensors",
                       {"modelspec.base_model": "Flux.1"})
        self.put_model(self.comfy_a, "checkpoints", "plain-name.safetensors",
                       {"modelspec.architecture": "SD 1.5", "modelspec.base_model": "SDXL"})
        self.put_model(self.comfy_a, "checkpoints", "both.safetensors",
                       {"modelspec.base_model": "SD 1.5", "modelspec.architecture": "SDXL"})

        result = self.advise({
            "models": ["SDXL", "plain-name", "plain-name.safetensors", "both"],
            "loras": [],
        })
        self.assertEqual(
            [(row["name"], row["family"], row["source"]) for row in result["models"]],
            [("SDXL", "Flux.1", "header"),
             ("plain-name", "SDXL", "header"),
             ("plain-name.safetensors", "SDXL", "header"),
             ("both", "SD 1.5", "header")],
        )

    def test_same_name_candidates_in_same_or_different_roots_are_ambiguous(self):
        self.configure("default", lora_dir=self.custom_loras)
        self.put_model(self.comfy_a, "checkpoints", "same.safetensors",
                       {"modelspec.architecture": "SDXL"})
        self.put_model(self.comfy_a, "diffusion_models", "same.safetensors",
                       {"modelspec.architecture": "SD 1.5"})
        self.put_model(self.comfy_a, "checkpoints", "nest/dup.safetensors",
                       {"modelspec.architecture": "SDXL"})
        self.put_model(self.comfy_a, "unet", "nest/dup.safetensors",
                       {"modelspec.architecture": "SDXL"})
        self.put_model(self.comfy_a, "checkpoints", "nest/only.safetensors",
                       {"modelspec.architecture": "Flux.1"})
        self.put_bytes(self.comfy_a / "models" / "checkpoints" / "dual.safetensors",
                       safetensors_bytes({"modelspec.architecture": "SDXL"}))
        self.put_bytes(self.comfy_a / "models" / "checkpoints" / "dual.ckpt",
                       safetensors_bytes({"modelspec.architecture": "SD 1.5"}))
        self.put_model(self.comfy_a, "loras", "pair.safetensors",
                       {"modelspec.architecture": "SDXL"})
        self.put_bytes(self.custom_loras / "pair.safetensors",
                       safetensors_bytes({"modelspec.architecture": "SDXL"}))

        result = self.advise({
            "models": ["same.safetensors", "same", "nest/dup.safetensors", "nest/only.safetensors",
                       "dual", "dual.safetensors"],
            "loras": ["pair", "pair.safetensors", "nest/only"],
        })
        self.assertEqual(
            [(row["name"], row["family"], row["source"]) for row in result["models"]],
            [("same.safetensors", "", "ambiguous"), ("same", "", "ambiguous"),
             ("nest/dup.safetensors", "", "ambiguous"), ("nest/only.safetensors", "Flux.1", "header"),
             ("dual", "", "ambiguous"), ("dual.safetensors", "SDXL", "header")],
        )
        self.assertEqual(
            [(row["name"], row["family"], row["source"]) for row in result["loras"]],
            [("pair", "", "ambiguous"), ("pair.safetensors", "", "ambiguous"),
             ("nest/only", "", "unknown")],
        )

    def test_active_instance_switch_never_reuses_previous_results(self):
        self.put_model(self.comfy_a, "checkpoints", "base.safetensors",
                       {"modelspec.architecture": "SDXL"})
        self.put_model(self.comfy_b, "checkpoints", "base.safetensors",
                       {"modelspec.architecture": "SD 1.5"})

        first = self.advise({"models": ["base.safetensors"], "loras": []})
        again = self.advise({"models": ["base.safetensors"], "loras": []})
        self.assertEqual(first["models"], [{"name": "base.safetensors", "family": "SDXL", "source": "header"}])
        self.assertEqual(again, first)

        self.configure("second")
        second = self.advise({"models": ["base.safetensors"], "loras": []})
        self.assertEqual(second["models"],
                         [{"name": "base.safetensors", "family": "SD 1.5", "source": "header"}])
        self.assertNotIn(str(self.home), json.dumps(second, ensure_ascii=False))

        stale = api.InstancePaths(self.state, self.output, "default")
        token = api._HOST_PATHS.set(stale)
        try:
            with self.assertRaises(CliError) as caught:
                self.advise({"models": ["base.safetensors"], "loras": []})
            self.assertEqual(caught.exception.code, "asset_conflict")
        finally:
            api._HOST_PATHS.reset(token)

        matching = api.InstancePaths(self.state, self.output, "second")
        token = api._HOST_PATHS.set(matching)
        try:
            self.assertEqual(self.advise({"models": ["base.safetensors"], "loras": []}), second)
        finally:
            api._HOST_PATHS.reset(token)

    def test_instance_switch_during_metadata_read_returns_asset_conflict(self):
        self.put_model(self.comfy_a, "checkpoints", "base.safetensors",
                       {"modelspec.architecture": "SDXL"})
        real_parse = models_ops.parse_safetensors_metadata
        switched = []

        def parse_then_switch(path):
            value = real_parse(path)
            if not switched:
                switched.append(True)
                self.configure("second")
            return value

        with patch.object(models_ops, "parse_safetensors_metadata", side_effect=parse_then_switch):
            with self.assertRaises(CliError) as caught:
                self.advise({"models": ["base.safetensors"], "loras": []})
        self.assertEqual(caught.exception.code, "asset_conflict")
        self.assertTrue(switched)

    def test_outside_files_and_escape_links_are_not_read(self):
        outside = self.home / "outside"
        self.put_bytes(outside / "secret.safetensors",
                       safetensors_bytes({"modelspec.architecture": "Flux.1"}))
        self.put_model(self.comfy_a, "checkpoints", "base.safetensors",
                       {"modelspec.architecture": "SDXL"})
        result = self.advise({"models": ["secret.safetensors", "base.safetensors"], "loras": []})
        self.assertEqual(
            [(row["family"], row["source"]) for row in result["models"]],
            [("", "unknown"), ("SDXL", "header")],
        )

        self.put_bytes(outside / "linked.safetensors",
                       safetensors_bytes({"modelspec.architecture": "Flux.1"}))
        link = self.comfy_a / "models" / "checkpoints" / "linked"
        with directory_link(outside, link):
            via_link = self.advise({"models": ["linked/secret.safetensors", "linked/linked.safetensors"],
                                    "loras": []})
            self.assertEqual(
                [(row["family"], row["source"]) for row in via_link["models"]],
                [("", "unknown"), ("", "unknown")],
            )
            self.assertNotIn(str(outside), json.dumps(via_link, ensure_ascii=False))

    def test_extra_model_paths_yaml_is_an_allowed_root(self):
        shared = self.shared_yaml
        self.put_bytes(shared / "ckpts" / "yaml-base.safetensors",
                       safetensors_bytes({"modelspec.architecture": "SDXL"}))
        self.put_bytes(shared / "lora" / "yaml-lora.safetensors",
                       safetensors_bytes({"modelspec.base_model": "Flux.1"}))
        yaml_text = "\n".join([
            "shared-models:",
            '  base_path: "' + str(shared).replace("\\", "/") + '"',
            "  checkpoints: ckpts",
            "  loras: lora",
            "",
        ])
        (self.comfy_a / "extra_model_paths.yaml").write_text(yaml_text, encoding="utf-8")

        result = self.advise({"models": ["yaml-base.safetensors", "yaml-lora.safetensors"],
                              "loras": ["yaml-lora.safetensors", "yaml-base.safetensors"]})
        self.assertEqual(
            [(row["name"], row["family"], row["source"]) for row in result["models"]],
            [("yaml-base.safetensors", "SDXL", "header"),
             ("yaml-lora.safetensors", "", "unknown")],
        )
        self.assertEqual(
            [(row["name"], row["family"], row["source"]) for row in result["loras"]],
            [("yaml-lora.safetensors", "Flux.1", "header"),
             ("yaml-base.safetensors", "", "unknown")],
        )

    def test_order_duplicates_repeats_empty_lists_and_fresh_reads(self):
        self.put_model(self.comfy_a, "checkpoints", "ink.safetensors",
                       {"modelspec.architecture": "SDXL"})
        self.put_model(self.comfy_a, "checkpoints", "ink2.safetensors",
                       {"modelspec.architecture": "SD 1.5"})

        self.assertEqual(self.advise({"models": [], "loras": []}), {"models": [], "loras": []})
        self.assertEqual(self.advise({"models": ["ink"], "loras": []}),
                         {"models": [{"name": "ink", "family": "SDXL", "source": "header"}], "loras": []})

        body = {"models": ["ink2", "missing", "ink2", "ink"], "loras": ["ink", "ink", "missing"]}
        first = self.advise(body)
        second = self.advise(body)
        self.assertEqual(first, second)
        self.assertEqual(
            [(row["name"], row["family"], row["source"]) for row in first["models"]],
            [("ink2", "SD 1.5", "header"), ("missing", "", "unknown"),
             ("ink2", "SD 1.5", "header"), ("ink", "SDXL", "header")],
        )
        self.assertEqual(
            [(row["name"], row["family"], row["source"]) for row in first["loras"]],
            [("ink", "", "unknown"), ("ink", "", "unknown"), ("missing", "", "unknown")],
        )

        self.put_model(self.comfy_a, "checkpoints", "ink.safetensors",
                       {"modelspec.architecture": "SD 1.5"})
        updated = self.advise({"models": ["ink"], "loras": []})
        self.assertEqual(updated["models"][0]["family"], "SD 1.5")

    def test_extensionless_base_model_names_detect_other_format_candidates(self):
        checkpoints = self.comfy_a / "models" / "checkpoints"
        for stem, extension in (("alt-gguf", ".gguf"), ("alt-onnx", ".onnx"),
                                ("alt-pth", ".pth"), ("alt-pt2", ".pt2")):
            self.put_bytes(checkpoints / (stem + ".safetensors"),
                           safetensors_bytes({"modelspec.architecture": "SDXL"}))
            self.put_bytes(checkpoints / (stem + extension), b"not-a-safetensors-file")
        self.put_model(self.comfy_a, "loras", "lora-alt.safetensors",
                       {"modelspec.architecture": "Flux.1"})
        self.put_bytes(self.comfy_a / "models" / "loras" / "lora-alt.bin", b"not-safetensors")

        stems = ["alt-gguf", "alt-onnx", "alt-pth", "alt-pt2"]
        result = self.advise({
            "models": stems + [stem + ".safetensors" for stem in stems] + ["alt-gguf.gguf"],
            "loras": ["lora-alt", "lora-alt.safetensors", "lora-alt.bin"],
        })
        self.assertEqual(
            [(row["family"], row["source"]) for row in result["models"][:4]],
            [("", "ambiguous")] * 4,
        )
        self.assertEqual(
            [(row["family"], row["source"]) for row in result["models"][4:8]],
            [("SDXL", "header")] * 4,
        )
        self.assertEqual((result["models"][8]["family"], result["models"][8]["source"]),
                         ("", "unknown"))
        self.assertEqual(
            [(row["family"], row["source"]) for row in result["loras"]],
            [("", "ambiguous"), ("Flux.1", "header"), ("", "unknown")],
        )

    def test_switching_lora_directory_mid_request_returns_asset_conflict(self):
        lora_a = self.home / "loras-a"
        lora_b = self.home / "loras-b"
        lora_a.mkdir()
        lora_b.mkdir()
        self.put_bytes(lora_a / "ink.safetensors", safetensors_bytes({"modelspec.architecture": "SDXL"}))
        self.put_bytes(lora_b / "ink.safetensors", safetensors_bytes({"modelspec.architecture": "SD 1.5"}))
        self.configure("default", lora_dir=lora_a)
        real_parse = models_ops.parse_safetensors_metadata
        switched = []

        def parse_then_switch(path):
            value = real_parse(path)
            if not switched:
                switched.append(True)
                self.configure("default", lora_dir=lora_b)
            return value

        with patch.object(models_ops, "parse_safetensors_metadata", side_effect=parse_then_switch):
            with self.assertRaises(CliError) as caught:
                self.advise({"models": [], "loras": ["ink"]})
        self.assertEqual(caught.exception.code, "asset_conflict")
        self.assertTrue(switched)

    def test_switching_shared_model_directory_mid_request_returns_asset_conflict(self):
        self.put_model(self.comfy_a, "checkpoints", "ink.safetensors",
                       {"modelspec.architecture": "SDXL"})
        shared = self.home / "shared-switch"
        shared.mkdir()
        self.configure("default")
        real_parse = models_ops.parse_safetensors_metadata
        switched = []

        def parse_then_switch(path):
            value = real_parse(path)
            if not switched:
                switched.append(True)
                self.configure("default", shared_model_dirs=[shared])
            return value

        with patch.object(models_ops, "parse_safetensors_metadata", side_effect=parse_then_switch):
            with self.assertRaises(CliError) as caught:
                self.advise({"models": ["ink"], "loras": []})
        self.assertEqual(caught.exception.code, "asset_conflict")
        self.assertTrue(switched)

    def test_request_contract_bounds_and_local_admin_only(self):
        self.assertEqual(self.advise({"models": [], "loras": []}), {"models": [], "loras": []})
        drive = "C" + ":"
        for body in (
            None, [], "x", 0, True,
            {}, {"models": [], "loras": [], "extra": []},
            {"models": "x", "loras": []}, {"models": [], "loras": None},
            {"models": {}, "loras": []}, {"models": [], "loras": [1]},
            {"models": [None], "loras": []}, {"models": [""], "loras": []},
            {"models": ["   "], "loras": []}, {"models": ["a\x00b"], "loras": []},
            {"models": ["a\nb"], "loras": []},
            {"models": ["x" * 1025], "loras": []},
            {"models": ["../escape.safetensors"], "loras": []},
            {"models": ["nested/../escape.safetensors"], "loras": []},
            {"models": ["..\\escape.safetensors"], "loras": []},
            {"models": ["/absolute.safetensors"], "loras": []},
            {"models": ["\\absolute.safetensors"], "loras": []},
            {"models": [drive + "/absolute.safetensors"], "loras": []},
            {"models": [drive + "\\absolute.safetensors"], "loras": []},
            {"models": ["dir/file:stream.safetensors"], "loras": []},
            {"models": ["bad|name.safetensors"], "loras": []},
            {"models": ["trailing-dot."], "loras": []},
            {"models": ["trailing-space "], "loras": []},
            {"models": ["ok"] * 1001, "loras": []},
            {"models": [], "loras": ["ok"] * 1001},
        ):
            with self.subTest(body=repr(body)[:120]):
                self.assert_bad_param(body)

        names = [f"missing-{index}.safetensors" for index in range(1000)]
        rows = self.advise({"models": names, "loras": []})
        self.assertEqual(len(rows["models"]), 1000)
        self.assertEqual([row["name"] for row in rows["models"]], names)
        self.assertTrue(all(row["family"] == "" and row["source"] == "unknown" for row in rows["models"]))

        route = self.routes[("POST", "/api/intake/style-advice")]
        self.assertTrue(getattr(route, "local_browser_only", False))
        with plugins.request_context(None, None), self.assertRaises(CliError) as anon:
            plugins.call_route(route, {}, {"models": [], "loras": []})
        self.assertEqual(anon.exception.code, "forbidden")
        with plugins.request_context("viewer", "127.0.0.1"), self.assertRaises(CliError) as viewer:
            plugins.call_route(route, {}, {"models": [], "loras": []})
        self.assertEqual(viewer.exception.code, "forbidden")
        with plugins.request_context("admin", "203.0.113.8"), self.assertRaises(CliError) as remote:
            plugins.call_route(route, {}, {"models": [], "loras": []})
        self.assertEqual(remote.exception.code, "forbidden")
        with plugins.request_context("admin", "::1"):
            self.assertEqual(plugins.call_route(route, {}, {"models": [], "loras": []}),
                             {"models": [], "loras": []})


if __name__ == "__main__":
    unittest.main()
