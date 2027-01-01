"""Anima 在线标签来源的独立插件验收：权限、外置进程、分块和离线夹具。"""
from __future__ import annotations

import base64
from contextlib import ExitStack
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

OPTIONAL = Path(__file__).resolve().parents[1]
REPO = OPTIONAL.parent
PLUGIN_DIR = OPTIONAL / "plugins" / "anima_tags"
sys.path[:0] = [str(REPO / "py"), str(REPO / "web")]

from agentbridge.sdk import PluginError  # noqa: E402


def load_plugin_module():
    spec = importlib.util.spec_from_file_location("anima_tags_under_test", PLUGIN_DIR / "plugin.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ANIMA = load_plugin_module()
MANIFEST = json.loads((PLUGIN_DIR / "manifest.json").read_text(encoding="utf-8"))


class FakeFacade:
    def __init__(self, declared, *, allowed=True):
        self._declared = list(declared)
        self.allowed = allowed

    def declared(self):
        return {"http": list(self._declared)}

    def has(self, name, mode=None):
        return self.allowed and name == "http"

    def deny(self, permission, message, *details):
        raise PluginError("permission_denied", message)


class FakeContext:
    def __init__(self, *, role="admin", loopback=True, writable=True, allowed=True):
        self.role, self.loopback, self.writable = role, loopback, writable
        self.facade = FakeFacade(MANIFEST["permissions"]["http"], allowed=allowed)

    def current_role(self):
        return self.role

    def is_loopback(self):
        return self.loopback

    def can_write(self):
        return self.writable


class FakeHTTPResponse:
    instances = []

    def __init__(self, url=None, *, status=200, location=None, body=b""):
        self.url = url
        self.status = status
        self.headers = {"Location": location} if location else {}
        self.body = body
        self.closed = False
        FakeHTTPResponse.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        self.closed = True


class FakeOpener:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def open(self, request, timeout=None):
        self.calls.append((request.full_url, request.get_header("Accept-encoding"), timeout))
        if not self.responses:
            raise AssertionError("unexpected HTTP request")
        return self.responses.pop(0)


class FakeTimer:
    instances = []

    def __init__(self, delay, function, args=(), kwargs=None):
        self.delay, self.function, self.args, self.kwargs = delay, function, args, kwargs or {}
        self.started = self.canceled = False
        self.daemon = False
        FakeTimer.instances.append(self)

    def start(self):
        self.started = True

    def cancel(self):
        self.canceled = True

    def fire(self):
        self.function(*self.args, **self.kwargs)


class AnimaTagsUnitTests(unittest.TestCase):
    def setUp(self):
        FakeTimer.instances.clear()
        FakeHTTPResponse.instances.clear()

    def test_manifest_pins_single_process_snapshot_provider_and_public_revision(self):
        self.assertEqual(MANIFEST["id"], "anima_tags")
        self.assertEqual(MANIFEST["version"], "1.1.0")
        self.assertEqual((MANIFEST["api"], MANIFEST["sdk"], MANIFEST["execution"]), (2, 1, "process"))
        self.assertEqual(MANIFEST["worker"]["on_demand"], True)
        self.assertEqual(MANIFEST["worker"]["max_concurrency"], 1)
        self.assertEqual(MANIFEST["provides"], {"tag_snapshot.read": 1})
        self.assertEqual(ANIMA.BLOCK, 512 * 1024)
        self.assertEqual(ANIMA.SIZE, 31_338_496)
        self.assertRegex(ANIMA.REVISION, r"^[0-9a-f]{40}$")
        self.assertEqual(ANIMA.URL, "https://huggingface.co/datasets/freedumb2000/"
                                    "anima-tagger-artifacts/resolve/" + ANIMA.REVISION + "/tags.sqlite")
        self.assertTrue(all(origin.startswith("https://") for origin in MANIFEST["permissions"]["http"]))
        self.assertIn("https://huggingface.co", MANIFEST["permissions"]["http"])
        self.assertIn("https://cas-bridge.xethub.hf.co", MANIFEST["permissions"]["http"])
        for code in (301, 302, 303, 307, 308):
            self.assertIs(getattr(ANIMA.ManualRedirect, "http_error_" + str(code)),
                          ANIMA.ManualRedirect.http_error_302)

    def test_checked_url_manual_redirects_and_local_proxy_stay_bounded(self):
        ctx = FakeContext()
        source = ANIMA.AnimaTags(ctx)
        for url in (
            ANIMA.URL,
            "https://cas-bridge.xethub.hf.co/path/to/blob",
            "https://eu.aws.cdn.hf.co/resource",
        ):
            self.assertEqual(source._checked_url(url), url)
        for url in (
            "https://other.example.org/tags.sqlite",
            "http://huggingface.co/tags.sqlite",
            "https://user@huggingface.co/f",
            "https://huggingface.co:444/f",
            "https://huggingface.co\\evil/tags.sqlite",
            "file:///tmp/tags.sqlite",
        ):
            with self.subTest(url=url), self.assertRaises(PluginError) as caught:
                source._checked_url(url)
            self.assertEqual(caught.exception.code, "bad_file")

        with self.assertRaises(PluginError) as caught:
            ANIMA.AnimaTags(FakeContext(role="viewer")).read({})
        self.assertEqual(caught.exception.code, "forbidden")
        payload = {"revision": ANIMA.REVISION, "transfer": "a" * 32, "offset": 0, "proxy_port": None}
        with self.assertRaises(PluginError) as caught:
            ANIMA.AnimaTags(FakeContext(loopback=False)).read(payload)
        self.assertEqual(caught.exception.code, "forbidden")
        ctx = FakeContext()
        ctx.facade = FakeFacade(["https://huggingface.co"])
        ctx.facade.allowed = False
        with self.assertRaises(PluginError) as caught:
            ANIMA.AnimaTags(ctx).read(payload)
        self.assertEqual(caught.exception.code, "permission_denied")

        redirect = FakeHTTPResponse("https://huggingface.co", status=302,
                                    location="https://unlisted.hf.co/file")
        opener = FakeOpener([redirect])
        captured = []

        def build(*handlers):
            captured.extend(handlers)
            return opener

        with patch.object(ANIMA, "build_opener", side_effect=build), \
                patch.object(ANIMA, "ProxyHandler", lambda mapping: ("proxy", mapping)):
            with self.assertRaises(PluginError) as caught:
                source._open(7890)
        self.assertEqual(caught.exception.code, "permission_denied")
        self.assertEqual(len(opener.calls), 1)
        self.assertEqual(opener.calls[0][0], ANIMA.URL)
        self.assertEqual(opener.calls[0][1], "identity")
        self.assertEqual(opener.calls[0][2], 25)
        self.assertIn(("proxy", {"https": "http://127.0.0.1:7890"}), captured)
        self.assertTrue(any(isinstance(handler, ANIMA.ManualRedirect) for handler in captured))
        self.assertTrue(redirect.closed)

        redirect = FakeHTTPResponse(status=302, location="https://cas-bridge.xethub.hf.co/snapshot")
        final = FakeHTTPResponse(status=200, body=b"snapshot")
        opener = FakeOpener([redirect, final])
        with patch.object(ANIMA, "build_opener", return_value=opener):
            opened = source._open(None)
        self.assertIs(opened, final)
        self.assertEqual([call[0] for call in opener.calls],
                         [ANIMA.URL, "https://cas-bridge.xethub.hf.co/snapshot"])
        self.assertTrue(redirect.closed)
        self.assertFalse(final.closed)

    def test_capability_stream_enforces_transfer_order_sizes_expiry_and_close(self):
        source = ANIMA.AnimaTags(FakeContext())
        valid = {"revision": ANIMA.REVISION, "transfer": "0123456789abcdef0123456789abcdef",
                 "offset": 0, "proxy_port": None}
        opened = []

        def fake_open(port):
            response = io.BytesIO(b"\xfb\xef\xff\xfb\xff\xbf\xff\xff\xfb\xef")
            response.port = port
            opened.append(response)
            return response

        for payload in (
            dict(valid, revision="bad"),
            dict(valid, transfer="A" * 32),
            dict(valid, transfer="a" * 31),
            dict(valid, offset=True),
            dict(valid, offset=-1),
            dict(valid, offset=10),
            dict(valid, proxy_port=True),
            dict(valid, proxy_port=0),
            dict(valid, proxy_port=65536),
            dict(valid, extra=True),
            {"revision": ANIMA.REVISION, "transfer": valid["transfer"], "close": True, "extra": 1},
        ):
            with self.subTest(payload=payload), self.assertRaises(PluginError) as caught:
                source.read(payload)
            self.assertEqual(caught.exception.code, "bad_param")
        self.assertEqual(opened, [])

        with patch.multiple(ANIMA, SIZE=10, BLOCK=4), \
                patch.object(source, "_open", side_effect=fake_open), \
                patch.object(ANIMA, "Timer", FakeTimer):
            first = source.read(valid)
            self.assertEqual(first["offset"], 0)
            self.assertEqual(first["eof"], False)
            self.assertEqual(base64.urlsafe_b64decode(first["block"]), b"\xfb\xef\xff\xfb")
            self.assertTrue(any(ch in first["block"] for ch in "-_"))
            timer = FakeTimer.instances[-1]
            self.assertEqual((timer.delay, timer.started, timer.daemon), (240, True, True))
            for bad in (
                dict(valid, offset=8),
                dict(valid, transfer="f" * 32, offset=4),
                dict(valid, proxy_port=9999, offset=4),
            ):
                with self.subTest(bad=bad), self.assertRaises(PluginError) as caught:
                    source.read(bad)
                self.assertEqual(caught.exception.code, "bad_param")
            second = source.read(dict(valid, offset=4))
            self.assertEqual((second["offset"], second["eof"]), (4, False))
            self.assertEqual(base64.urlsafe_b64decode(second["block"]), b"\xff\xbf\xff\xff")
            last = source.read(dict(valid, offset=8))
            self.assertEqual((last["offset"], last["eof"]), (8, True))
            self.assertEqual(base64.urlsafe_b64decode(last["block"]), b"\xfb\xef")
            self.assertTrue(opened[-1].closed)
            self.assertTrue(timer.canceled)

        source = ANIMA.AnimaTags(FakeContext())
        with patch.multiple(ANIMA, SIZE=10, BLOCK=4), \
                patch.object(source, "_open", side_effect=fake_open), \
                patch.object(ANIMA, "Timer", FakeTimer):
            source.read(valid)
            active = opened[-1]
            close_payload = {"revision": valid["revision"], "transfer": valid["transfer"], "close": True}
            with self.assertRaises(PluginError) as caught:
                source.read(dict(close_payload, offset=0))
            self.assertEqual(caught.exception.code, "bad_param")
            self.assertFalse(active.closed)
            self.assertEqual(source.read(close_payload), {"closed": True})
            self.assertTrue(active.closed)
            self.assertIsNone(source.response)
            self.assertIsNone(source.transfer)

        source = ANIMA.AnimaTags(FakeContext())
        with patch.multiple(ANIMA, SIZE=10, BLOCK=4), \
                patch.object(source, "_open", side_effect=fake_open), \
                patch.object(ANIMA, "Timer", FakeTimer):
            source.read(valid)
            active = opened[-1]
            FakeTimer.instances[-1].fire()
            self.assertTrue(active.closed)
            with self.assertRaises(PluginError) as caught:
                source.read(dict(valid, offset=4))
            self.assertEqual(caught.exception.code, "bad_param")

        source = ANIMA.AnimaTags(FakeContext())
        with patch.multiple(ANIMA, SIZE=10, BLOCK=4), \
                patch.object(source, "_open", side_effect=lambda port: io.BytesIO(b"abc")), \
                patch.object(ANIMA, "Timer", FakeTimer):
            with self.assertRaises(PluginError) as caught:
                source.read(valid)
        self.assertEqual(caught.exception.code, "bad_file")


class AnimaTagsWorkerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.stack = ExitStack()
        cls.temp = Path(cls.stack.enter_context(tempfile.TemporaryDirectory(prefix="anima-tags-test-")))
        cls.app = cls.temp / "app"
        shutil.copytree(PLUGIN_DIR, cls.app / "plugins" / "anima_tags",
                        ignore=shutil.ignore_patterns("__pycache__"))
        files = {
            path.relative_to(cls.app).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in (cls.app / "plugins").rglob("*") if path.is_file()
        }
        (cls.app / "MANIFEST.json").write_text(json.dumps({"files": files}), encoding="utf-8")
        state = cls.temp / "state"
        state.mkdir()
        cls.stack.enter_context(patch.dict(os.environ))
        for key in list(os.environ):
            if key.startswith("AGENT_BRIDGE_"):
                del os.environ[key]
        os.environ.update({
            "AGENT_BRIDGE_ROOT": str(cls.app),
            "AGENT_BRIDGE_HOME": str(state),
            "HOME": str(cls.temp),
            "USERPROFILE": str(cls.temp),
        })
        cls.stack.enter_context(patch.dict(sys.modules))
        for name in list(sys.modules):
            if name == "agentbridge" or name.startswith("agentbridge.") or name.startswith("agentbridge_plugin_"):
                del sys.modules[name]
        from agentbridge import plugins
        from agentbridge.output import CliError as WorkerCliError
        cls.plugins = plugins
        cls.WorkerCliError = WorkerCliError

    @classmethod
    def tearDownClass(cls):
        try:
            with cls.plugins.request_context("admin", "127.0.0.1"):
                for ctx in list(cls.plugins.discover()):
                    if ctx.plugin_id == "anima_tags":
                        try:
                            cls.plugins.set_enabled("anima_tags", False)
                        except Exception:
                            cls.plugins._retire(ctx)
                cls.plugins._publish_loaded([])
        finally:
            cls.stack.close()

    def test_disabled_provider_stays_idle_and_enabled_external_worker_validates_without_network(self):
        plugins = self.plugins
        with plugins.request_context("admin", "127.0.0.1"):
            plugins.discover(refresh=True)
            catalog = {item["id"]: item for item in plugins.catalog()}
            self.assertTrue(catalog["anima_tags"]["compatible"])
            self.assertTrue(catalog["anima_tags"]["optional"])
            self.assertEqual(catalog["anima_tags"]["status"], "disabled")
            self.assertEqual(plugins.capability_providers("tag_snapshot.read"), [])
            with self.assertRaises(self.WorkerCliError) as caught:
                plugins.call_capability("tag_snapshot.read", {}, plugin="anima_tags")
            self.assertEqual(caught.exception.code, "capability_not_found")

            enabled = plugins.set_enabled("anima_tags", True)
            self.assertTrue(enabled["loaded"])
            providers = plugins.capability_providers("tag_snapshot.read")
            self.assertEqual(len(providers), 1)
            self.assertEqual(
                (providers[0]["plugin"], providers[0]["version"], providers[0]["kind"],
                 providers[0]["scope"], providers[0]["admin_only"]),
                ("anima_tags", 1, "action", "local", True),
            )
            ctx = next(item for item in plugins.discover() if item.plugin_id == "anima_tags")
            worker = ctx._worker
            self.assertEqual((worker.active, len(worker.idle)), (0, 0))

            try:
                for role, remote in (("viewer", "127.0.0.1"), ("admin", "203.0.113.8")):
                    with self.subTest(role=role, remote=remote), plugins.request_context(role, remote), \
                            self.assertRaises(self.WorkerCliError) as caught:
                        plugins.call_capability("tag_snapshot.read", {}, plugin="anima_tags")
                    self.assertEqual(caught.exception.code, "forbidden")
                self.assertEqual((worker.active, len(worker.idle)), (0, 0))

                with plugins.request_context("admin", "127.0.0.1"):
                    with self.assertRaises(self.WorkerCliError) as caught:
                        plugins.call_capability(
                            "tag_snapshot.read",
                            {"revision": "wrong", "transfer": "0" * 32, "offset": 0, "proxy_port": None},
                            plugin="anima_tags",
                        )
                self.assertEqual(caught.exception.code, "bad_param")
                self.assertEqual((worker.active, len(worker.idle)), (0, 1))
            finally:
                with plugins.request_context("admin", "127.0.0.1"):
                    disabled = plugins.set_enabled("anima_tags", False)
            self.assertFalse(disabled["loaded"])
            self.assertEqual(plugins.capability_providers("tag_snapshot.read"), [])
            self.assertTrue(worker.closed)
            self.assertEqual((worker.active, len(worker.idle)), (0, 0))


if __name__ == "__main__":
    unittest.main()
