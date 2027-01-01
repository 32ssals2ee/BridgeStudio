"""Stopped-host integration tests. No discovery, live installation or user HOME."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import warnings
import zipfile

ROOT = Path(__file__).resolve().parents[1]
with patch.object(sys, 'path', [str(ROOT / 'tools'), *sys.path]):
    import plugin_package as pkg
    import source_release as release
    from agentbridge import plugin_receipt
    from agentbridge.output import CliError


def write(root, name, data):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def snapshot(root):
    return {p.relative_to(root).as_posix(): p.read_bytes() if p.is_file() else None
            for p in root.rglob('*')}


def payload(files, pid):
    prefix = f'plugins/{pid}/'
    return {k[len(prefix):]: v for k, v in files.items() if k.startswith(prefix)}


class PluginPackageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.version, cls.source = release.checked_source()
        cls.base = ROOT / 'tasks/audit-v090'
        if cls.base.resolve() != cls.base:
            raise RuntimeError('test directory must be local')
        cls.base.mkdir(parents=True, exist_ok=True)

    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=self.base, prefix='pkg-')
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.host = self.work / '临时 安装'
        self.live = self.host / 'plugins/gallery'
        for name in ('py/agentbridge/__init__.py', 'py/agentbridge/plugins.py'):
            write(self.host, name, self.source[name])
        for name in ('config.json', '.state/plugins/gallery.json', '.state/other.bin',
                     'pools/custom', 'workflows/own.json', 'MANIFEST.json', 'plugins/other/custom.py'):
            write(self.host, name, ('local ' + name).encode())
        self.baseline = snapshot(self.host)
        self.current = payload(self.source, 'gallery')
        self.manifest = json.loads(self.current['manifest.json'])
        self.version_now = self.manifest['version']
        self.new = self.package('current')

    def package(self, label, *, omit=(), **fields):
        # Use reviewed bytes, varying only the release metadata/file set in memory.
        selected = dict(self.source)
        if fields:
            selected['plugins/gallery/manifest.json'] = json.dumps(dict(self.manifest, **fields)).encode()
        for name in omit:
            del selected['plugins/gallery/' + name]
        out = self.work / (label + '.zip')
        with patch.object(release, 'checked_source', return_value=(self.version, selected)):
            pkg.build_plugin('gallery', out)
        return out

    def seed(self, pid='gallery'):
        for name, data in payload(self.source, pid).items():
            write(self.host / 'plugins' / pid, name, data)

    def untouched(self):
        tree = snapshot(self.host)
        self.assertEqual(self.baseline, {k: v for k, v in tree.items()
                         if not k.startswith(('plugins/gallery', 'plugins/.pkg-gallery.', 'plugins/.repair-gallery.'))})

    def reject(self, operation, error=ValueError):
        before = snapshot(self.host)
        with self.assertRaises(error):
            operation()
        self.assertEqual(before, snapshot(self.host))

    def cli(self, *args, code=0):
        env = {k: v for k, v in os.environ.items() if not k.startswith(('AGENT_BRIDGE_', 'EXTRACTOR_', 'TAG_LIBRARY_', 'PREVIZ_', 'INTAKE_'))}
        env.update(AGENT_BRIDGE_HOME=str(self.work / 'unused'), AGENT_BRIDGE_ROOT=str(self.host),
                   HOME=str(self.work), TMP=str(self.work), TEMP=str(self.work), TMPDIR=str(self.work))
        proc = subprocess.run([sys.executable, '-X', 'utf8', '-I', '-B', str(self.script), *map(str, args)],
                              cwd=self.work, env=env, capture_output=True, timeout=90)
        self.assertEqual(proc.returncode, code, (proc.stdout, proc.stderr))
        self.assertFalse((self.work / 'unused').exists())
        return json.loads(proc.stderr if code else proc.stdout)

    def test_isolated_cli_with_copied_source(self):
        source = self.work / 'src'
        for name, data in self.source.items():
            write(source, name, data)
        self.script = write(source, 'tools/plugin_package.py', Path(pkg.__file__).read_bytes())
        write(source, 'plugins/gallery/ignored.txt', b'local')
        out = self.work / 'cli.zip'
        build = ('build', '--plugin', 'gallery', '--out', out)
        expected = self.cli(*build, '--dry-run')
        self.assertFalse(out.exists())
        self.assertEqual(self.cli(*build)['sha256'], expected['sha256'])
        self.assertEqual(out.read_bytes(), self.new.read_bytes())
        self.assertFalse(self.cli(*build, code=2)['ok'])
        self.assertEqual(out.read_bytes(), self.new.read_bytes())
        target = ('--target', self.host)
        meta = self.cli('verify', '--package', out, *target)
        self.assertEqual(set(meta['files']), set(self.current))
        install = ('install', '--package', out, *target)
        self.assertEqual(self.cli(*install, '--dry-run')['action'], 'install')
        self.assertEqual(self.baseline, snapshot(self.host))
        self.assertEqual(self.cli(*install)['action'], 'install')
        self.assertEqual(self.cli('verify', '--plugin', 'gallery', *target), meta)
        self.assertEqual(self.cli(*install)['action'], 'reinstall')
        self.assertFalse(self.cli('upgrade', '--package', out, *target, code=2)['ok'])
        self.untouched()

    def stage_tool_package(self, pid='console', **overrides):
        source = dict(self.source)
        if overrides:
            key = f'plugins/{pid}/manifest.json'
            source[key] = json.dumps(dict(json.loads(source[key]), **overrides)).encode()
        out = self.work / f'{pid}.zip'
        staging = self.work / f'staging-{pid}'
        with patch.object(release, 'checked_source', return_value=(self.version, source)):
            pkg.build_plugin(pid, out)
        with zipfile.ZipFile(out) as archive:
            for name in archive.namelist():
                write(staging, name, archive.read(name))
        hashes = {f'plugins/{pid}/{name}': hashlib.sha256(raw).hexdigest()
                  for name, raw in payload(source, pid).items()}
        hashes[f'plugins/{pid}_extra/plugin.py'] = '0' * 64
        write(self.host, 'MANIFEST.json', json.dumps({'files': hashes}).encode())
        return staging

    def test_host_verifies_tool_package_and_installed_tree(self):
        staging = self.stage_tool_package()
        receipt = (staging / pkg.RECEIPT).read_bytes()
        self.assertEqual(plugin_receipt.verify(staging, self.host), json.loads(receipt))
        folder = staging / 'files'
        plugin_receipt.verify_tree(folder, 'console', self.host)
        write(folder, pkg.RECEIPT, receipt)
        plugin_receipt.verify_tree(folder, 'console', self.host)
        with self.assertRaises(CliError):
            plugin_receipt.verify_tree(folder, 'civitai_hub', self.host)
        write(folder, pkg.RECEIPT, b'{}')
        with self.assertRaises(CliError):
            plugin_receipt.verify_tree(folder, 'console', self.host)
        (folder / pkg.RECEIPT).unlink()
        write(folder, '__pycache__/plugin.pyc', b'cache')
        with self.assertRaises(CliError):
            plugin_receipt.verify_tree(folder, 'console', self.host)

    def test_host_requires_trusted_exact_inventory(self):
        staging = self.stage_tool_package('console')
        anchor = self.host / 'MANIFEST.json'
        files = json.loads(anchor.read_bytes())['files']
        anchor.unlink()
        with self.assertRaises(CliError) as error:
            plugin_receipt.verify(staging, self.host)
        self.assertEqual(error.exception.code, 'forbidden')
        missing = dict(files)
        del missing['plugins/console/static/app.js']
        extra = {**files, 'plugins/console/other.py': '0' * 64}
        for inventory in ({}, missing, extra):
            anchor.write_text(json.dumps({'files': inventory}), encoding='utf-8')
            with self.assertRaises(CliError) as error:
                plugin_receipt.verify(staging, self.host)
            self.assertEqual(error.exception.code, 'forbidden')
        anchor.write_text(json.dumps({'files': files}), encoding='utf-8')
        # A self-consistent package and receipt cannot replace the release hashes.
        path = staging / pkg.RECEIPT
        receipt = json.loads(path.read_bytes())
        modified = b'print(1)'
        write(staging, 'files/plugin.py', modified)
        receipt['files']['plugin.py'] = hashlib.sha256(modified).hexdigest()
        path.write_text(json.dumps(receipt), encoding='utf-8')
        with self.assertRaises(CliError) as error:
            plugin_receipt.verify(staging, self.host)
        self.assertEqual(error.exception.code, 'forbidden')
        with self.assertRaises(CliError):
            plugin_receipt.verify_tree(staging / 'files', 'console', self.host)

    def test_host_rejects_extra_content_and_malformed_receipts(self):
        staging = self.stage_tool_package()
        extra = write(staging, 'manifest.json', b'{}')
        with self.assertRaises(CliError):
            plugin_receipt.verify(staging, self.host)
        extra.unlink()
        path = staging / pkg.RECEIPT
        receipt = json.loads(path.read_bytes())
        path.unlink()
        with self.assertRaises(CliError):
            plugin_receipt.verify(staging, self.host)
        for update in ({'id': []}, {'api': True}, {'min_host': '0.1.0'}, {'unknown': 1}):
            path.write_text(json.dumps(dict(receipt, **update)), encoding='utf-8')
            with self.assertRaises(CliError):
                plugin_receipt.verify(staging, self.host)

    def test_host_rejects_incompatible_official_packages(self):
        for pid, overrides in [('console', {'api': 3}), ('civitai_hub', {'min_framework_version': '99.0.0'})]:
            staging = self.stage_tool_package(pid, **overrides)
            with self.assertRaises(CliError) as error:
                plugin_receipt.verify(staging, self.host)
            self.assertEqual(error.exception.code, 'bad_param')

    def test_all_project_plugins_and_nested_files(self):
        optional = set(json.loads(self.source.get('tools/optional-plugins.json', b'{}')))
        absent = set()
        with patch.object(release, 'checked_source', return_value=(self.version, self.source)):
            for pid in release.PLUGINS:
                with self.subTest(plugin=pid):
                    if f'plugins/{pid}/manifest.json' not in self.source:
                        absent.add(pid)
                        continue
                    expected = payload(self.source, pid)
                    self.assertEqual(set(expected), pkg._bundled_files(pid))
                    package = self.work / f'project-{pid}.zip'
                    result = pkg.build_plugin(pid, package)
                    self.assertEqual(result['sha256'], hashlib.sha256(package.read_bytes()).hexdigest())
                    self.seed(pid)
                    self.assertEqual(pkg.install_package(package, self.host)['action'], 'reinstall')
                    meta = pkg.verify_installed(pid, self.host)
                    self.assertEqual(meta['files'], {k: hashlib.sha256(v).hexdigest() for k, v in expected.items()})
                    for name, original in expected.items():
                        self.assertEqual((self.host / 'plugins' / pid / name).read_bytes(), original)
            with self.assertRaises(ValueError):
                pkg.build_plugin('not_a_release_plugin', self.work / 'bad.zip')
        self.assertLessEqual(absent, optional)

    def test_repository_publishes_index_and_complete_packages_atomically(self):
        source = self.work / 'repository-source'
        expected = {}
        inventory = {}
        for index, pid in enumerate(('alpha', 'beta', 'gamma', 'delta')):
            files = {
                'manifest.json': json.dumps(dict(
                    id=pid, version=f'1.{index}.0', api=2, min_framework_version='1.2.3',
                )).encode(),
                'plugin.py': f'NAME = {pid!r}\n'.encode(),
                'static/app.js': b'export default 1;\n',
            }
            expected[pid] = files
            inventory[pid] = dict(
                official=index < 3,
                files={name: hashlib.sha256(data).hexdigest() for name, data in files.items()},
            )
            for name, data in files.items():
                write(source, f'optional/plugins/{pid}/{name}', data)
        selected = {release.INVENTORY: json.dumps(inventory).encode()}
        out = self.work / 'repository'
        with patch.object(release, 'OPTIONAL', inventory), \
                patch.object(pkg, 'ROOT', source), \
                patch.object(release, 'checked_source', return_value=(self.version, selected)):
            result = pkg.build_repository(out)
            before = snapshot(out)
            with self.assertRaises(ValueError):
                pkg.build_repository(out)
            self.assertEqual(before, snapshot(out))

            self.assertEqual(Path(result['path']), out)
            self.assertEqual({path.name for path in out.iterdir()},
                             {'index.json'} | {pid + '.zip' for pid in inventory})
            index = json.loads((out / 'index.json').read_bytes())
            self.assertEqual(set(index), {'version', 'packages'})
            self.assertEqual(index['version'], 1)
            self.assertEqual([row['id'] for row in index['packages']], list(inventory))
            for row in index['packages']:
                with self.subTest(plugin=row['id']):
                    pid = row['id']
                    self.assertEqual(set(row), {'id', 'version', 'file', 'sha256', 'api',
                                                 'min_framework_version'})
                    self.assertEqual(row['file'], pid + '.zip')
                    package = out / row['file']
                    self.assertEqual(row['sha256'], hashlib.sha256(package.read_bytes()).hexdigest())
                    meta, tree = pkg._archive(package)
                    self.assertEqual((meta['id'], meta['version'], meta['api'], meta['min_host']),
                                     (pid, row['version'], row['api'], row['min_framework_version']))
                    receipt = json.loads(tree.pop(pkg.RECEIPT))
                    self.assertEqual(tree, expected[pid])
                    self.assertEqual(receipt['files'], inventory[pid]['files'])

            failed = self.work / 'repository-failed'
            real_build = pkg.build_plugin

            def interrupt(pid, path, **kwargs):
                if pid == 'gamma':
                    raise OSError('simulated disk full')
                return real_build(pid, path, **kwargs)

            with patch.object(pkg, 'build_plugin', side_effect=interrupt):
                with self.assertRaises(OSError):
                    pkg.build_repository(failed)
            self.assertFalse(failed.exists())
            self.assertEqual([path.name for path in self.work.iterdir() if path.name.startswith('.repository-')], [])

    def test_upgrade_dry_run_and_rollback(self):
        self.assertIn('web_api.py', self.current)
        old = self.package('old', version='0.1.0', omit=('web_api.py',))
        self.reject(lambda: pkg.install_package(self.new, self.host, upgrade=True))
        pkg.install_package(old, self.host)
        original = snapshot(self.live)
        before = snapshot(self.host)
        plan = pkg.install_package(self.new, self.host, dry_run=True, upgrade=True)
        self.assertEqual((plan['action'], plan['from_version'], plan['to_version']),
                         ('upgrade', '0.1.0', self.version_now))
        self.assertEqual(before, snapshot(self.host))
        result = pkg.install_package(self.new, self.host, upgrade=True)
        self.assertEqual(snapshot(Path(result['backup']) / 'old'), original)
        self.assertEqual((self.live / 'web_api.py').read_bytes(), self.current['web_api.py'])
        self.reject(lambda: pkg.install_package(old, self.host))
        self.reject(lambda: pkg.rollback_plugin('gallery', self.host, to_version='0.0.1'))
        before = snapshot(self.host)
        self.assertEqual(pkg.rollback_plugin('gallery', self.host, dry_run=True)['to_version'], '0.1.0')
        self.assertEqual(before, snapshot(self.host))
        pkg.rollback_plugin('gallery', self.host)
        self.assertEqual(snapshot(self.live), original)
        pkg.rollback_plugin('gallery', self.host, to_version=self.version_now)
        self.assertEqual(pkg.verify_installed('gallery', self.host)['version'], self.version_now)
        self.untouched()

    def test_reinstall_repairs_only_own_files(self):
        pkg.install_package(self.new, self.host)
        original = snapshot(self.live)
        (self.live / 'web_api.py').unlink()
        write(self.live, 'plugin.py', b'broken')
        self.reject(lambda: pkg.verify_installed('gallery', self.host))
        repair = pkg.install_package(self.new, self.host)
        self.assertTrue(repair['repair'])
        self.assertEqual((Path(repair['backup']) / 'old/plugin.py').read_bytes(), b'broken')
        self.assertEqual(snapshot(self.live), original)
        self.reject(lambda: pkg.rollback_plugin('gallery', self.host))
        self.untouched()

    def test_extra_files_bundled_and_receipted(self):
        self.seed()
        extra = write(self.live, 'local.txt', b'private')
        for dry in (True, False):
            self.reject(lambda: pkg.install_package(self.new, self.host, dry_run=dry))
        extra.unlink()
        bundled = snapshot(self.live)
        pkg.install_package(self.new, self.host)
        extra = write(self.live, 'user/prefs.json', b'private')
        self.reject(lambda: pkg.install_package(self.new, self.host))
        self.reject(lambda: pkg.rollback_plugin('gallery', self.host))
        self.reject(lambda: pkg.verify_installed('gallery', self.host))
        extra.unlink()
        self.reject(lambda: pkg.install_package(self.new, self.host))  # even an empty custom directory
        extra.parent.rmdir()
        pkg.rollback_plugin('gallery', self.host)
        self.assertEqual(bundled, snapshot(self.live))
        self.untouched()

    def test_incompatible_host_api_and_manifest(self):
        # These plugins require the host's planner, Manager inventory or submission/receipt API.
        for pid in ('studio', 'toolflow', 'lora_hub', 'image', 'intake', 'extractor'):
            with self.subTest(plugin=pid):
                meta = pkg._describe(pid, payload(self.source, pid))
                with self.assertRaisesRegex(ValueError, 'too old'):
                    pkg._compatible(meta, ('0.32.0', 2))
                pkg._compatible(meta, (self.version, 2))
        pkg.install_package(self.new, self.host)
        version, _ = release.checked_source()
        major, minor, patch = map(int, version.split('.'))
        future = f'{major}.{minor}.{patch + 1}'
        exact = self.package('exact', min_framework_version=version)
        self.assertTrue(pkg.install_package(exact, self.host, dry_run=True)['dry_run'])
        for name, fields in [('api', dict(api=3)), ('min', dict(min_framework_version=future))]:
            path = self.package(name, **fields)
            for dry in (True, False):
                self.reject(lambda: pkg.install_package(path, self.host, dry_run=dry))
        write(self.host, 'py/agentbridge/plugins.py', b'API_VERSION = 0\n')
        self.reject(lambda: pkg.install_package(self.new, self.host))
        write(self.host, 'py/agentbridge/plugins.py', b'API_VERSION = 2\nraise RuntimeError()\n')
        write(self.host, 'py/agentbridge/__init__.py', b'__version__ = "0.8.9"\nAPI_VERSION = 2\n')
        self.reject(lambda: pkg.install_package(self.new, self.host))
        current_init = self.source['py/agentbridge/__init__.py']
        write(self.host, 'py/agentbridge/__init__.py', current_init)
        self.assertTrue(pkg.install_package(self.new, self.host, dry_run=True)['dry_run'])

    def test_corrupt_extra_alias_and_link_members(self):
        pkg.install_package(self.new, self.host)
        with zipfile.ZipFile(self.new) as source:
            original = {k: source.read(k) for k in source.namelist()}
        link = zipfile.ZipInfo('files/link.py')
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        for i, name in enumerate(('hash', 'missing', 'extra', 'listed', 'metadata', 'duplicate', 'link',
                                  '../other', 'a/../b', 'a//b', 'c:stream', 'PLUGIN.py', 'NUL.txt', '\\escape')):
            with self.subTest(case=name):
                items = original.copy()
                if name == 'hash':
                    items['files/plugin.py'] += b'\n'
                elif name == 'missing':
                    del items['files/web_api.py']
                elif name in ('extra', 'listed'):
                    items['files/custom.txt'] = b'local'
                    if name == 'listed':
                        receipt = json.loads(items[pkg.RECEIPT])
                        receipt['files']['custom.txt'] = hashlib.sha256(b'local').hexdigest()
                        items[pkg.RECEIPT] = json.dumps(receipt).encode()
                elif name == 'metadata':
                    receipt = json.loads(items[pkg.RECEIPT])
                    receipt['min_host'] = '0.1.0'
                    items[pkg.RECEIPT] = json.dumps(receipt).encode()
                elif name == 'link':
                    items[link] = b'plugin.py'
                elif name != 'duplicate':
                    items['files/' + name] = b'bad'
                path = self.work / f'bad-{i}.zip'
                with zipfile.ZipFile(path, 'x') as archive:
                    for key, data in items.items():
                        archive.writestr(key, data)
                    if name == 'duplicate':
                        with warnings.catch_warnings():
                            warnings.simplefilter('ignore', UserWarning)
                            archive.writestr('files/plugin.py', items['files/plugin.py'])
                self.reject(lambda: pkg.install_package(path, self.host))
        truncated = write(self.work, 'truncated.zip', self.new.read_bytes()[:40])
        self.reject(lambda: pkg.install_package(truncated, self.host), zipfile.BadZipFile)

    def test_backup_corruption_and_rollback_compatibility(self):
        api2 = self.package('v1', version='0.1.0', api=2)
        pkg.install_package(api2, self.host)
        backup = Path(pkg.install_package(self.new, self.host)['backup'])
        write(self.host, 'py/agentbridge/plugins.py', b'API_VERSION = 1\n')
        self.reject(lambda: pkg.rollback_plugin('gallery', self.host))
        write(self.host, 'py/agentbridge/plugins.py', self.source['py/agentbridge/plugins.py'])
        write(backup, 'old/web_api.py', b'broken')
        self.reject(lambda: pkg.rollback_plugin('gallery', self.host, dry_run=True))
        self.reject(lambda: pkg.rollback_plugin('gallery', self.host))
        self.untouched()

    def test_failed_stage_and_directory_switch(self):
        old = self.package('old', version='0.1.0')
        pkg.install_package(old, self.host)
        real_open = Path.open
        written = []

        def fail_write(path, mode='r', *args, **kwargs):
            if mode == 'xb' and 'new' in path.parts:
                if written:
                    raise OSError('simulated disk full')
                written.append(path)
            return real_open(path, mode, *args, **kwargs)

        with patch.object(Path, 'open', fail_write):
            self.reject(lambda: pkg.install_package(self.new, self.host), OSError)
        self.assertEqual(len(written), 1)
        replace = os.replace

        def fail_publish(src, dest):
            if Path(src).name == 'new' and Path(dest) == self.live:
                self.assertFalse(self.live.exists())
                raise PermissionError('simulated locked directory')
            return replace(src, dest)

        with patch.object(os, 'replace', fail_publish):
            self.reject(lambda: pkg.install_package(self.new, self.host), PermissionError)
        pkg.install_package(self.new, self.host)
        with patch.object(os, 'replace', fail_publish):
            self.reject(lambda: pkg.rollback_plugin('gallery', self.host), PermissionError)
        self.assertEqual(pkg.verify_installed('gallery', self.host)['version'], self.version_now)
        self.untouched()

    def test_fresh_host_no_plugins_failed_publish(self):
        self.host = self.work / 'empty'
        for name in ('py/agentbridge/__init__.py', 'py/agentbridge/plugins.py'):
            write(self.host, name, self.source[name])
        pkg.install_package(self.new, self.host, dry_run=True)
        self.assertFalse((self.host / 'plugins').exists())
        with patch.object(os, 'replace', side_effect=PermissionError('locked')):
            self.reject(lambda: pkg.install_package(self.new, self.host), PermissionError)
        self.assertFalse((self.host / 'plugins').exists())


if __name__ == '__main__':
    unittest.main()
