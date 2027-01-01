"""隔离状态根的只读仓库测试，不调用插件加载器。"""
from contextlib import ExitStack
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile


class RepositoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global repo, CliError
        root = Path(__file__).resolve().parents[1]
        stack = ExitStack()
        cls.addClassCleanup(stack.close)
        home = stack.enter_context(tempfile.TemporaryDirectory(prefix="plugin-import-"))
        stack.enter_context(patch.dict(os.environ, AGENT_BRIDGE_HOME=home))
        stack.enter_context(patch.object(sys, 'path', [str(root / 'py'), *sys.path]))
        stack.enter_context(patch.dict(sys.modules))
        from agentbridge import plugin_repository as repo
        from agentbridge.output import CliError

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="plugin-repository-")
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name) / ".state"
        location = patch.object(repo.config, "global_state_root", return_value=self.state)
        location.start()
        self.addCleanup(location.stop)
        self.root = self.state / "plugin_repository"
        self.index = self.root / "index.json"
        self.package = self.root / "sample.zip"
        manifest = dict(id="sample", version="1.10.0", api=2)
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr("manifest.json", json.dumps(manifest))
            archive.writestr("plugin.py", "raise AssertionError('should not run')")
        self.data = data.getvalue()
        self.digest = hashlib.sha256(self.data).hexdigest()
        self.row = dict(manifest, file=self.package.name, sha256=self.digest)
        self.selection = ("sample", "1.10.0", self.digest)

    def publish(self, *rows):
        self.root.mkdir(parents=True, exist_ok=True)
        self.index.write_text(json.dumps(dict(version=1, packages=rows)), encoding="utf-8")

    def test_catalog_and_untrusted_metadata(self):
        self.assertEqual(repo.listing([]), [])
        self.assertFalse(self.state.exists())
        self.publish(dict(self.row, sha256=self.digest.upper(), trusted=True, official=True, group="core"),
                     dict(self.row, id="console", official=False),
                     dict(self.row, version="1.8.0"), dict(self.row, version="1.9.0"))
        catalog = [dict(id="sample", version="1.9.0", status="disabled"),
                   dict(id="console", version="1.0.0", status="removed")]
        newer, removed, older, same = repo.listing(catalog)
        self.assertEqual(newer, dict(id="sample", version="1.10.0", sha256=self.digest, official=False,
                                     installed=True, update=True, compatible=True))
        self.assertTrue(removed["official"])
        self.assertFalse(removed["installed"] or removed["update"] or older["update"] or same["update"])
        self.assertFalse(repo.listing([])[0]["installed"])
        self.assertEqual(list(self.root.iterdir()), [self.index])

    def test_draw_index_is_optional_and_incompatible_rows_cannot_install(self):
        source = dict(kind='source', id='styles', version='1.0', protocol=1, supports=['search'])
        row = dict(self.row, sdk=1, min_framework_version='0.33.1', permissions={}, draw=[source])
        for change in [dict(sdk=2), dict(draw=[dict(source, protocol=2)]),
                       dict(min_framework_version='999.0.0'), dict(api=3)]:
            self.publish(dict(row, **change))
            entry, = repo.listing([])
            self.assertFalse(entry['compatible'])
            self.assertIn('draw', entry)
            with self.assertRaisesRegex(CliError, '不兼容'):
                repo.read_package(*self.selection)
        for change in [dict(permissions={'capabilities': ['run:run.submit']}), dict(draw=[source, source]),
                       dict(draw=[dict(source, kind='unknown')]), dict(sdk=True), dict(permissions=None)]:
            self.publish(dict(row, **change), dict(self.row, id='legacy'))
            bad, old = repo.listing([])
            self.assertTrue(old['compatible'])
            self.assertNotIn('draw', old)
            self.assertFalse(bad['compatible'])
            self.assertIn('metadata_error', bad)
            with self.assertRaisesRegex(CliError, '抽取声明'):
                repo.read_package(*self.selection)
        self.publish(row)
        self.package.write_bytes(self.data)
        with self.assertRaisesRegex(CliError, '清单没有 draw'):
            repo.read_package(*self.selection)

    def test_exact_selection_and_changed_archive(self):
        self.publish(self.row)
        with self.assertRaises(CliError):
            repo.read_package(*self.selection)
        self.package.write_bytes(self.data)
        for _ in range(2):
            self.assertEqual(repo.read_package(*self.selection), self.data)
        for selection in [("other", "1.10.0", self.digest), ("sample", "2.0.0", self.digest),
                          ("sample", "1.10.0", "0" * 64), ([], None, {})]:
            with self.subTest(selection=selection), self.assertRaises(CliError):
                repo.read_package(*selection)
        self.package.write_bytes(self.data + b"changed")
        with self.assertRaisesRegex(CliError, "SHA-256"):
            repo.read_package(*self.selection)
        self.package.write_bytes(self.data)
        self.publish(dict(self.row, sha256="0" * 64))
        with self.assertRaises(CliError):
            repo.read_package(*self.selection)

    def test_legacy_api_only_for_host_official_ids(self):
        self.publish(dict(self.row, id="console", api=1, official=False),
                     dict(self.row, api=1, official=True))
        legacy, community = repo.listing([])
        self.assertTrue(legacy["official"] and legacy["compatible"])
        self.assertFalse(community["official"] or community["compatible"])

    def test_incompatible_versions_are_visible_and_rejected(self):
        for mismatch in [dict(api=1), dict(api=3), dict(min_framework_version="999.0.0")]:
            self.publish(dict(self.row, **mismatch))
            self.assertFalse(repo.listing([])[0]["compatible"])
            with self.assertRaisesRegex(CliError, "不兼容"):
                repo.read_package(*self.selection)

    def test_invalid_or_ambiguous_index(self):
        self.publish(self.row, dict(self.row, sha256="0" * 64))
        with self.assertRaises(CliError):
            repo.listing([])
        for raw in [b'{}', b'\xff', b'{"version":true,"packages":[]}',
                    b'{"version":1,"packages":[],"packages":[]}', b'[' * 4096]:
            self.index.write_bytes(raw)
            with self.assertRaises(CliError):
                repo.listing([])
        for bad in [dict(id="studio"), dict(id="viewer"), dict(id="a.b"), dict(api=True), dict(version="1"),
                    dict(min_framework_version=None), dict(sha256="x" * 64), dict(file=[]), dict(id=[])]:
            self.publish(dict(self.row, **bad))
            with self.subTest(bad=bad), self.assertRaises(CliError):
                repo.read_package(*self.selection)
            with self.assertRaises(CliError):
                repo.listing([])

    def test_local_zip_filename_only(self):
        for name in ["../test.zip", "dir/a.zip", r"..\a.zip", "C:" + "/test.zip", "file:ads.zip", "nul.zip",
                     "https://example.invalid/archive.zip", "plugin.py", "x\x00.zip", "/a.zip"]:
            self.publish(dict(self.row, file=name))
            with self.subTest(name=name), self.assertRaises(CliError):
                repo.listing([])

    def test_file_limits_and_hard_links(self):
        self.publish(self.row)
        self.package.write_bytes(self.data)
        with patch.object(repo.plugin_packages, "MAX_ARCHIVE_BYTES", len(self.data) - 1), self.assertRaises(CliError):
            repo.read_package(*self.selection)
        with patch.object(repo, "_MAX_INDEX_BYTES", 16), self.assertRaises(CliError):
            repo.listing([])
        os.link(self.package, self.state / "other.zip")
        with self.assertRaises(CliError):
            repo.read_package(*self.selection)
        os.link(self.index, self.state / "other.json")
        with self.assertRaises(CliError):
            repo.listing([])

    def test_replaced_between_check_and_open(self):
        self.publish(self.row)
        self.package.write_bytes(self.data)
        duplicate = self.root / "next.zip"
        duplicate.write_bytes(self.data)
        original_open = Path.open

        def replace_then_open(path, *args, **kwargs):
            if path == self.package:
                duplicate.replace(path)
            return original_open(path, *args, **kwargs)

        with patch.object(Path, "open", replace_then_open), self.assertRaisesRegex(CliError, "已替换"):
            repo.read_package(*self.selection)

    def test_redirected_repository_directory(self):
        self.publish(self.row)
        outside = self.state.parent / "outside"
        self.root.rename(outside)
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(outside), str(self.root))
            self.addCleanup(self.root.rmdir)
        else:
            self.root.symlink_to(outside, target_is_directory=True)
            self.addCleanup(self.root.unlink)
        with self.assertRaises(CliError):
            repo.listing([])


if __name__ == "__main__":
    unittest.main()
