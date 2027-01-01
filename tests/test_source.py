"""Offline source-profile tests. Run in a separate process."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / part) for part in ('py', 'web', 'tools')]
TEMP = tempfile.TemporaryDirectory(dir=ROOT / 'tests')
unittest.addModuleCleanup(TEMP.cleanup)
HOME = Path(TEMP.name)
for key in list(os.environ):
    if key.startswith(('AGENT_BRIDGE_', 'INTAKE_', 'EXTRACTOR_', 'TAG_LIBRARY_', 'PREVIZ_')):
        del os.environ[key]
os.environ.update(AGENT_BRIDGE_HOME=str(HOME), AGENT_BRIDGE_ROOT=str(ROOT),
                  EXTRACTOR_HOME=str(HOME / 'extractor'), INTAKE_STATE=str(HOME), INTAKE_VAULT=str(HOME))
(HOME / 'config.json').write_text('{}')
from agentbridge import permissions, plugins
from agentbridge.output import CliError
import server
import upgrade


class PluginUpgradeTests(unittest.TestCase):
    HELLO_FILES = {
        'plugins/hello/README.md': b'# legacy hello\n',
        'plugins/hello/manifest.json': b'{"id":"hello","version":"1.0.0","api":1}\n',
        'plugins/hello/plugin.py': b'def setup(ctx):\n    ctx.register_route("GET", "/api/hello", lambda q: {})\n',
        'plugins/hello/wordstats/manifest.json': b'{"id":"wordstats","version":"1.0.0","api":2}\n',
        'plugins/hello/wordstats/plugin.py': b'def setup(ctx):\n    pass\n',
    }

    def _legacy_source_fixture(self, base, *, include_inventory=True):
        source, target = base / 'new-source', base / 'old-source'
        new_files = {'README.md': b'new source\n'}
        if include_inventory:
            new_files['tools/optional-plugins.json'] = (ROOT / 'tools/optional-plugins.json').read_bytes()
        for rel, data in new_files.items():
            path = source / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        allowed = set(new_files)
        manifest = {'profile': 'source', 'version': '0.33.1',
                    'files': {rel: upgrade.sha256(source / rel) for rel in allowed}}
        (source / upgrade.MANIFEST).write_text(json.dumps(manifest), encoding='utf-8')
        old_files = dict(self.HELLO_FILES)
        old_files['README.md'] = b'old source\n'
        for rel, data in old_files.items():
            path = target / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        old_manifest = {'profile': 'source', 'version': '0.33.0',
                        'files': {rel: upgrade.sha256(target / rel) for rel in old_files}}
        (target / upgrade.MANIFEST).write_text(json.dumps(old_manifest), encoding='utf-8')
        (target / 'config.json').write_text('{"active_instance":"local"}', encoding='utf-8')
        (target / '.state').mkdir(exist_ok=True)
        (target / '.state/user.txt').write_bytes(b'private')
        return source, target, allowed

    @staticmethod
    def _tree(root, *, backup=False):
        return {path.relative_to(root).as_posix(): path.read_bytes()
                for path in root.rglob('*') if path.is_file()
                and (backup or path.relative_to(root).parts[:2] != ('.state', 'backup'))}

    def test_verified_overlay_preserves_plugin_choices(self):
        source, target = HOME / 'bundle', HOME / 'install'
        removed = 'plugins/previz/previz_core/store.py'
        managed = 'plugins/console/plugin.py'
        core = 'plugins/intake/plugin.py'
        disabled = 'plugins/civitai_hub/plugin.py'
        files = {}
        for name in (removed, managed, core, disabled):
            path = source / name
            path.parent.mkdir(parents=True)
            path.write_bytes(b'bundled')
            files[name] = upgrade.sha256(path)
        manifest = json.dumps({'profile': 'source', 'version': '1.0', 'files': files}).encode()
        (source / upgrade.MANIFEST).write_bytes(manifest)
        (target / managed).parent.mkdir(parents=True)
        (target / managed).write_bytes(b'independent')
        (target / 'config.json').write_text(json.dumps({'disabled_plugins': ['civitai_hub']}))
        registry = target / '.state/plugin_registry.json'
        registry.parent.mkdir()
        record = {'version': '1.0.0', 'archive': 'previz-old'}
        registry.write_text(json.dumps({'removed': {'previz': record, 'intake': record},
                                        'packages': {'console': {'official': True, 'version': '2.0.0', 'previous': []}}}))
        before = registry.read_bytes()
        with patch.dict(os.environ, AGENT_BRIDGE_HOME=''), patch.object(upgrade, '_source_names', return_value=set(files)):
            (source / removed).write_bytes(b'corrupt')
            with self.assertRaisesRegex(ValueError, '摘要'):
                upgrade.upgrade(source, target, force=True)
            self.assertFalse((target / core).exists())
            (source / removed).write_bytes(b'bundled')
            plan = upgrade.upgrade(source, target, force=True, dry_run=True)
            self.assertEqual(plan['added'], sorted([core, disabled]))
            self.assertEqual(plan['skipped'], sorted([removed, managed]))
            self.assertFalse((target / core).exists())
            upgrade.upgrade(source, target, force=True)
            self.assertEqual(upgrade.upgrade(source, target, force=True)['added'], [])
        self.assertFalse((target / 'plugins/previz').exists())
        self.assertEqual((target / core).read_bytes(), b'bundled')
        self.assertEqual((target / managed).read_bytes(), b'independent')
        self.assertEqual(registry.read_bytes(), before)
        self.assertEqual((target / upgrade.MANIFEST).read_bytes(), manifest)
        self.assertEqual(json.loads((target / 'config.json').read_text())['disabled_plugins'],
                         ['civitai_hub'])

    def test_custom_state_preserved_during_cleanup(self):
        source, target = HOME / 'maintenance', HOME / 'original'
        for root in (source, target):
            (root / 'py/agentbridge').mkdir(parents=True)
            (root / 'web').mkdir()
            (root / 'web/server.py').write_bytes(b'server')
        home, data = HOME / 'custom-home', HOME / 'custom-data'
        home.mkdir()
        (home / 'config.json').write_text(json.dumps({'data_dir': str(data)}))
        registry = data / '.state/plugin_registry.json'
        registry.parent.mkdir(parents=True)
        asset = registry.parent / 'saved.txt'
        asset.write_bytes(b'kept')
        live = 'plugins/console/plugin.py'
        (target / live).parent.mkdir(parents=True)
        (target / live).write_bytes(b'managed')
        (target / upgrade.MANIFEST).write_text(json.dumps({'files': {live: upgrade.sha256(target / live)}}))
        new = source / 'plugins/previz/plugin.py'
        new.parent.mkdir(parents=True)
        new.write_bytes(b'new')
        with patch.dict(os.environ, AGENT_BRIDGE_HOME=str(home)):
            registry.write_text('{"removed": []}')
            with self.assertRaises(ValueError):
                upgrade.upgrade(source, target)
            self.assertFalse((target / 'plugins/previz').exists())
            registry.write_text(json.dumps({'removed': {'previz': {'version': '1.0.0', 'archive': 'previz-old'}},
                                            'packages': {'console': {'official': True, 'version': '2.0.0', 'previous': []}}}))
            self.assertEqual(upgrade.upgrade(source, target)['removed'], [])
        self.assertEqual((target / live).read_bytes(), b'managed')
        self.assertFalse((target / 'plugins/previz').exists())
        self.assertEqual(asset.read_bytes(), b'kept')

    def test_source_upgrade_dry_run_and_exact_legacy_hello_archive(self):
        with tempfile.TemporaryDirectory(dir=HOME) as temp:
            source, target, allowed = self._legacy_source_fixture(Path(temp))
            before = self._tree(target)
            with patch.dict(os.environ, AGENT_BRIDGE_HOME=''), \
                    patch.object(upgrade, '_source_names', return_value=allowed):
                plan = upgrade.upgrade(source, target, force=True, dry_run=True)
                self.assertEqual(self._tree(target), before)
                self.assertEqual(plan['archived_plugins'], ['plugins/hello'])
                self.assertEqual((plan['from_version'], plan['to_version']), ('0.33.0', '0.33.1'))
                self.assertEqual(plan['updated'], ['README.md'])
                self.assertEqual(plan['added'], ['tools/optional-plugins.json'])
                backup = Path(plan['backup_dir'])
                self.assertTrue(backup.is_relative_to(target / '.state/backup'))
                self.assertFalse(backup.exists())

                result = upgrade.upgrade(source, target, force=True)
            self.assertEqual(result['archived_plugins'], ['plugins/hello'])
            backup = Path(result['backup_dir'])
            self.assertFalse((target / 'plugins/hello').exists())
            self.assertEqual(
                {path.relative_to(backup / 'plugins/hello').as_posix(): path.read_bytes()
                 for path in (backup / 'plugins/hello').rglob('*') if path.is_file()},
                {rel.removeprefix('plugins/hello/'): data for rel, data in self.HELLO_FILES.items()},
            )
            self.assertEqual((target / 'README.md').read_bytes(), b'new source\n')
            self.assertEqual((target / upgrade.MANIFEST).read_bytes(),
                             (source / upgrade.MANIFEST).read_bytes())
            self.assertEqual((target / 'config.json').read_bytes(), b'{"active_instance":"local"}')
            self.assertEqual((target / '.state/user.txt').read_bytes(), b'private')

    def test_source_upgrade_keeps_modified_extra_or_preserved_hello_and_requires_inventory_marker(self):
        for mode in ('modified', 'extra', 'preserved', 'no-inventory', 'unprofiled'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory(dir=HOME) as temp:
                source, target, allowed = self._legacy_source_fixture(
                    Path(temp), include_inventory=mode != 'no-inventory')
                if mode == 'modified':
                    (target / 'plugins/hello/plugin.py').write_bytes(b'local edit')
                elif mode == 'extra':
                    (target / 'plugins/hello/notes.txt').write_bytes(b'extra')
                elif mode == 'preserved':
                    registry = target / '.state/plugin_registry.json'
                    registry.write_text(json.dumps({
                        'packages': {'hello': {'official': True, 'version': '1.0.0', 'previous': []}},
                        'removed': {},
                    }), encoding='utf-8')
                elif mode == 'unprofiled':
                    old = json.loads((target / upgrade.MANIFEST).read_bytes())
                    old.pop('profile', None)
                    (target / upgrade.MANIFEST).write_text(json.dumps(old), encoding='utf-8')
                with patch.dict(os.environ, AGENT_BRIDGE_HOME=''), \
                        patch.object(upgrade, '_source_names', return_value=allowed):
                    plan = upgrade.upgrade(source, target, force=True, dry_run=True)
                    self.assertEqual(plan['archived_plugins'], [])
                    self.assertTrue((target / 'plugins/hello').is_dir())
                    result = upgrade.upgrade(source, target, force=True)
                self.assertEqual(result['archived_plugins'], [])
                self.assertTrue((target / 'plugins/hello/plugin.py').is_file())
                if mode == 'modified':
                    self.assertEqual((target / 'plugins/hello/plugin.py').read_bytes(), b'local edit')
                if mode == 'extra':
                    self.assertEqual((target / 'plugins/hello/notes.txt').read_bytes(), b'extra')
                self.assertEqual((target / 'config.json').read_bytes(), b'{"active_instance":"local"}')

    def test_source_upgrade_failure_restores_moved_hello_and_updated_files(self):
        with tempfile.TemporaryDirectory(dir=HOME) as temp:
            source, target, allowed = self._legacy_source_fixture(Path(temp))
            before = self._tree(target)
            real_copy = upgrade._atomic_copy

            def fail_manifest(src, dst):
                if Path(src) == source / upgrade.MANIFEST and Path(dst) == target / upgrade.MANIFEST:
                    raise OSError('simulated manifest publish failure')
                return real_copy(src, dst)

            with patch.dict(os.environ, AGENT_BRIDGE_HOME=''), \
                    patch.object(upgrade, '_source_names', return_value=allowed), \
                    patch.object(upgrade, '_atomic_copy', side_effect=fail_manifest):
                with self.assertRaises(OSError):
                    upgrade.upgrade(source, target, force=True)
            self.assertEqual(self._tree(target), before)
            self.assertTrue((target / 'plugins/hello').is_dir())
            self.assertEqual((target / 'README.md').read_bytes(), b'old source\n')
            self.assertFalse((target / 'tools/optional-plugins.json').exists())

            with patch.dict(os.environ, AGENT_BRIDGE_HOME=''), \
                    patch.object(upgrade, '_source_names', return_value=allowed):
                retried = upgrade.upgrade(source, target, force=True)
            self.assertEqual(retried['archived_plugins'], ['plugins/hello'])
            self.assertFalse((target / 'plugins/hello').exists())


class SourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.contexts = plugins.discover()

    def test_load(self):
        self.assertFalse(plugins.errors())
        self.assertTrue({'intake', 'extractor', 'style'} <= {c.plugin_id for c in self.contexts})

    def test_release_omits_repository_only_examples_and_identity(self):
        import source_release
        names = source_release.source_names(release=True)
        for prefix in ('plugins/hello/', 'examples/plugins/hello/', 'examples/plugins/wordstats/'):
            self.assertFalse(any(name.startswith(prefix) for name in names), prefix)
        self.assertNotIn('hello', source_release.PLUGINS)
        self.assertFalse(permissions.is_trusted('hello'))
        self.assertNotIn('hello', permissions.OFFICIAL_PLUGINS)
        self.assertNotIn('hello', permissions.CORE_PLUGINS)
        self.assertNotIn('hello', {ctx.plugin_id for ctx in self.contexts})
        self.assertNotIn('wordstats', {ctx.plugin_id for ctx in self.contexts})

    def test_signatures(self):
        async def pair(q, body):
            return q, body
        self.assertEqual(plugins.call_route(lambda: 0, {}), 0)
        self.assertEqual(plugins.call_route(lambda q: q, {'n': 1}), {'n': 1})
        self.assertEqual(plugins.call_route(pair, {}, {'n': 1}), ({}, {'n': 1}))

    def test_providers(self):
        self.assertEqual([x['plugin'] for x in plugins.capability_providers('prompt.list')], ['extractor', 'intake'])
        with self.assertRaises(CliError) as err:
            plugins.call_capability('prompt.list')
        self.assertEqual(err.exception.code, 'capability_ambiguous')

    def test_role(self):
        with plugins.request_context('viewer', 'localhost'):
            with self.assertRaises(CliError) as err:
                plugins.call_capability('style.save', {}, plugin='intake')
        self.assertEqual(err.exception.code, 'forbidden')

    def test_monitor(self):
        with patch.object(server, '_comfy_counts', return_value={'running': 1}), patch.object(server, '_comfy_current', return_value=None) as current:
            with plugins.request_context('viewer'):
                self.assertEqual(server.api_monitor({}), server.ok(dict(running=1, pending=0, current=None, latest=[])))
                current.assert_not_called()
            with plugins.request_context('admin'):
                server.api_monitor({})
                current.assert_called_once()
                current.return_value = {'state': 'running'}
                with patch.object(server, '_media_rows', return_value=[]) as scan:
                    response = server.api_monitor({'preview': ['0']})
                    self.assertEqual(json.loads(response[2])['data']['current'], current.return_value)
                    scan.assert_not_called()
                    server.api_monitor({})
                    scan.assert_called_once()

    def test_directories(self):
        folder = HOME / 'one'
        folder.mkdir()
        rows = [{'id':'a', 'type':'prompt-json', 'path':'one/items.json'},
                {'id':'b', 'type':'style-md', 'path':'one'},
                {'id':'c', 'type':'style-md', 'path':'.', 'enabled':False}]
        reg = HOME / 'library-registry.json'
        for data in (rows, {'libraries':rows}):
            reg.write_text(json.dumps(data))
            self.assertEqual(plugins.run_hooks('library.scan_dirs', []), [str(folder)])

    def test_node_package_boundaries(self):
        from agentbridge.services import nodes
        root = HOME / 'custom_nodes'
        root.mkdir()
        package = HOME / 'sample-package'
        (package / 'files').mkdir(parents=True)
        (package / 'files' / 'README').write_text('demo')
        meta = {'id': 'sample', 'source_dir': 'sample'}
        with patch.object(nodes, 'get_package', return_value=(package, meta)):
            with patch.object(nodes.shutil, 'rmtree') as remove:
                for name in ('', '.', '..', 'nested/name', 'path\\name', str(HOME), 'name.', 'nul', 'item:other'):
                    meta['source_dir'] = name
                    with self.subTest(name=name):
                        with self.assertRaises(CliError):
                            nodes.uninstall('sample', target=str(root))
                        with self.assertRaises(CliError):
                            nodes.install('sample', force=True, target=str(root))
                remove.assert_not_called()
            meta['source_dir'] = 'sample'
            nodes.install('sample', target=str(root))
            marker = root / 'sample' / nodes.MARKER
            original = marker.read_bytes()
            marker.write_text(json.dumps({'package': 'different'}))
            with self.assertRaises(CliError):
                nodes.uninstall('sample', target=str(root))
            with self.assertRaises(CliError):
                nodes.install('sample', force=True, target=str(root))
            self.assertTrue(marker.exists())
            marker.write_bytes(original)
            self.assertTrue(nodes.install('sample', force=True, target=str(root))['overwritten'])
            nodes.uninstall('sample', target=str(root))
            self.assertFalse(marker.parent.exists())

    def test_interrupted_upgrade_reports_incomplete_restore(self):
        original = upgrade._atomic_copy
        for mode in ('restore', 'locked', 'no-backup'):
            src, dst = HOME / ('src-' + mode), HOME / ('dst-' + mode)
            for root, value in [(src, 'new'), (dst, 'old')]:
                root.mkdir()
                for name in ('README.md', 'pyproject.toml'):
                    (root / name).write_text(value)

            def interrupted(source, target):
                if target == dst / 'pyproject.toml':
                    raise OSError('interrupted')
                if mode == 'locked' and target == dst / 'README.md' and source.parent != src:
                    raise PermissionError('in use')
                original(source, target)

            with patch.object(upgrade, '_atomic_copy', interrupted), self.assertRaises(OSError) as caught:
                upgrade.upgrade(src, dst, force=True, backup=mode != 'no-backup')
            self.assertEqual((dst / 'README.md').read_text(), 'old' if mode == 'restore' else 'new')
            if mode != 'restore':
                self.assertIn('README.md', str(caught.exception))
                self.assertIn('未启用备份' if mode == 'no-backup' else 'upgrade_', str(caught.exception))

    def test_upgrade(self):
        source, target = HOME / 'new', HOME / 'old'
        source.mkdir()
        (target / 'plugins').mkdir(parents=True)
        old = target / 'plugins' / 'extra.py'
        old.write_text('old')
        (target / 'MANIFEST.json').write_text(json.dumps({'files': {'plugins/extra.py': 'old'}}))
        (target / 'config.json').write_text('{}')
        (source / 'config.json').write_text('not for install')
        (source / 'README.md').write_text('new')
        upgrade.upgrade(source, target, force=True)
        self.assertEqual(old.read_text(), 'old')
        self.assertEqual((target / 'config.json').read_text(), '{}')
        self.assertEqual((target / 'README.md').read_text(), 'new')

    @patch.object(upgrade, '_source_names', return_value={'README.md'})
    def test_upgrade_distinguishes_portable_layout_from_unmanifested_source(self, _names):
        source = HOME / 'upgrade-bundle'
        source.mkdir()
        (source / 'README.md').write_bytes(b'replacement\n')
        manifest = {'version': '0.33.1', 'profile': 'source',
                    'files': {'README.md': upgrade.sha256(source / 'README.md')}}
        (source / upgrade.MANIFEST).write_bytes(json.dumps(manifest).encode())
        portable_files = ('Bridge Studio.exe', '卸载 Bridge Studio.exe', 'runtime/python.exe',
                          'runtime/python314.dll', 'desktop/desktop_host.py', 'desktop/WebView2Loader.dll')

        def make_target(name, files):
            target = HOME / name
            (target / 'py/agentbridge').mkdir(parents=True)
            (target / 'web').mkdir()
            (target / 'web/server.py').write_bytes(b'old server\n')
            (target / 'README.md').write_bytes(b'original\n')
            (target / 'config.json').write_bytes(b'{"web_port":8197}')
            (target / '.state').mkdir()
            (target / '.state/user.txt').write_bytes(b'keep\n')
            (target / '启动面板.cmd').write_bytes(b'launcher script')
            for relative in files:
                path = target / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b'marker')
            return target

        def snapshot(root):
            return {path.relative_to(root).as_posix(): path.read_bytes() if path.is_file() else None
                    for path in root.rglob('*')}

        modes = (('dry-run', {'dry_run': True}), ('normal', {}), ('force', {'force': True}))
        for state in ('missing', 'no-profile', 'overwritten', 'partial'):
            files = ('runtime/python.exe', 'desktop/desktop_host.py') if state == 'partial' else portable_files
            target = make_target(f'portable-{state}', files)
            if state == 'no-profile':
                (target / upgrade.MANIFEST).write_bytes(b'{"files": {}, "runtime": "3.14.7"}')
            elif state == 'overwritten':
                (target / upgrade.MANIFEST).write_bytes((source / upgrade.MANIFEST).read_bytes())
            before = snapshot(target)
            for mode, options in modes:
                with self.subTest(layout='portable', manifest=state, mode=mode):
                    with self.assertRaisesRegex(ValueError, '便携版'):
                        upgrade.upgrade(source, target, **options)
                    self.assertEqual(snapshot(target), before)

        for index, files in enumerate(((), ('runtime/python.exe',), ('Bridge Studio.exe',))):
            for mode, options in modes:
                target = make_target(f'source-missing-manifest-{index}-{mode}', files)
                before = snapshot(target)
                with self.subTest(layout='source', files=files, mode=mode):
                    result = upgrade.upgrade(source, target, **options)
                    self.assertEqual(result['dry_run'], mode == 'dry-run')
                    if mode == 'dry-run':
                        self.assertEqual(snapshot(target), before)
                    else:
                        self.assertEqual((target / 'README.md').read_bytes(), b'replacement\n')
                        self.assertEqual((target / 'config.json').read_bytes(), b'{"web_port":8197}')
                        self.assertEqual((target / '.state/user.txt').read_bytes(), b'keep\n')

    def test_upgrade_validates_all_paths_before_mutation(self):
        source, target = HOME / 'next', HOME / 'current'
        source.mkdir()
        target.mkdir()
        (source / 'README.md').write_text('replacement')
        (target / 'README.md').write_text('original')
        for name in ('py/../other', 'tools//item', 'web\\item', str(HOME), 'web/file:extra'):
            with self.subTest(name=name):
                (target / 'MANIFEST.json').write_text(json.dumps({'files': {name: 'invalid'}}))
                with self.assertRaises(ValueError):
                    upgrade.upgrade(source, target, force=True)
                self.assertEqual((target / 'README.md').read_text(), 'original')
                self.assertFalse((target / '.state').exists())

    def test_upgrade_source_archive(self):
        import hashlib
        from types import SimpleNamespace
        from zipfile import ZipFile

        target = HOME / 'overlay'
        target.mkdir()
        (target / 'README.md').write_text('original')
        (target / 'config.json').write_text('{}')
        (target / 'MANIFEST.json').write_text(json.dumps({'files': {'web/server.py': 'old'}}))
        path = HOME / 'release.zip'
        args = SimpleNamespace(from_zip=str(path))
        manifest = {'profile': 'source', 'version': '1.0', 'files': {'README.md': hashlib.sha256(b'new').hexdigest()}}
        for case in ('missing', 'extra', 'bad-digest', 'valid'):
            with ZipFile(path, 'w') as out:
                out.writestr('agent-bridge/README.md', b'wrong' if case == 'bad-digest' else b'new')
                if case != 'missing':
                    out.writestr('agent-bridge/MANIFEST.json', json.dumps(manifest))
                if case == 'extra':
                    out.writestr('agent-bridge/config.json', b'{}')
            args.expect_sha256 = upgrade.sha256(path)
            with self.subTest(case=case), patch.object(upgrade, '_source_names', return_value={'README.md'}):
                if case != 'valid':
                    with self.assertRaises(ValueError):
                        upgrade.materialize_source(args)
                    continue
                source, tmp = upgrade.materialize_source(args)
                with tmp:
                    upgrade.upgrade(source, target, dry_run=True, force=True)
                    self.assertEqual((target / 'README.md').read_text(), 'original')
                    result = upgrade.upgrade(source, target, force=True)
                    self.assertEqual((target / 'README.md').read_text(), 'new')
                    self.assertEqual((Path(result['backup_dir']) / 'README.md').read_text(), 'original')
                    self.assertEqual((target / 'config.json').read_text(), '{}')
                    self.assertEqual(result['removed'], [])

    def test_cleanup_only_with_matching_digest(self):
        source, target = HOME / 'source-check', HOME / 'target-check'
        for root in (source, target):
            (root / 'py/agentbridge').mkdir(parents=True)
            (root / 'web').mkdir()
            (root / 'web/server.py').write_text('unchanged')
        for name in ('README.md', 'CHANGELOG.md', 'web/extra.py'):
            (target / name).write_text('kept')
        digest = upgrade.sha256(target / 'README.md')
        manifest = {'files': {'README.md': digest, 'CHANGELOG.md': '0' * 64, 'web/extra.py': digest}}
        (target / 'MANIFEST.json').write_text(json.dumps(manifest))
        self.assertEqual(upgrade.upgrade(source, target)['removed'], ['README.md'])
        self.assertFalse((target / 'README.md').exists())
        self.assertEqual((target / 'CHANGELOG.md').read_text(), 'kept')
        self.assertEqual((target / 'web/extra.py').read_text(), 'kept')
        manifest['profile'] = 'portable-win'
        (target / 'MANIFEST.json').write_text(json.dumps(manifest))
        with self.assertRaises(ValueError):
            upgrade.upgrade(source, target, force=True)

    def test_atomic_user_json(self):
        from agentbridge import config
        from agentbridge.services import batch, prompt
        base_cfg = config.load()
        with patch.object(config, 'load', return_value={**base_cfg, '_root': str(HOME)}):
            paths = [prompt._save_pool_registry({'item': {}}), batch.save_batch({'id': 'sample'}),
                     batch._used_path('demo')]
            batch.save_used('demo', ['id'])
            before = [p.read_bytes() for p in paths]
            with patch.object(os, 'replace', side_effect=OSError('write interrupted')):
                with self.assertRaises(OSError):
                    prompt._save_pool_registry({})
                with self.assertRaises(OSError):
                    batch.save_batch({'id': 'sample', 'count': 2})
                with self.assertRaises(OSError):
                    batch.save_used('demo', [])
            self.assertEqual([p.read_bytes() for p in paths], before)
            for p in paths:
                self.assertEqual(list(p.parent.glob(p.name + '.*.tmp')), [])

    def test_portable_command_and_default_port(self):
        from agentbridge import config
        doc = (ROOT / 'docs/quickstart.md').read_bytes().replace(b'\r\n', b'\n')
        self.assertNotIn(b'\r', doc)
        self.assertIn(rb'.\runtime\python.exe -I -B -X utf8 py/main.py --version', doc.splitlines())
        text = (ROOT / 'tools/harden_firewall.ps1').read_text(encoding='utf-8-sig')
        self.assertIn('$Port = ' + str(config.DEFAULTS['web_port']) + ' }', text)


if __name__ == '__main__':
    unittest.main()
