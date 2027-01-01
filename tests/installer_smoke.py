"""Exercise compiled setup/removal plans in disposable roots with private shortcuts and an isolated registry hive."""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import uuid
import zipfile


# Invoke the same code as the confirmation buttons. No test switches in shipped binaries.
CALL = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class Hive {
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    public static extern int RegLoadAppKeyW(string name, out IntPtr handle, uint access, uint options, uint reserved);
    [DllImport("advapi32.dll")]
    public static extern int RegOverridePredefKey(IntPtr key, IntPtr handle);
}
"@
$privateKey=[IntPtr]::Zero
$code=[Hive]::RegLoadAppKeyW((Join-Path $env:TMP 'private.hiv'),[ref]$privateKey,0xf003f,0,0)
if($code){ throw "hive load $code" }
$code=[Hive]::RegOverridePredefKey([IntPtr](-2147483647),$privateKey)
if($code){ throw "hive override $code" }
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($env:TEST_BINARY))
$reg = $assembly.GetType('BridgeRemoval.Registration', $true)
$shortcut = $reg.GetField('Shortcut','NonPublic,Static')
if ([IO.Path]::GetFileName($shortcut.GetValue($null)) -cne 'MIMI Studio.lnk') { throw 'Shortcut identity' }
$shortcut.SetValue($null,$env:TEST_LINK)
if ($env:TEST_OP -eq 'location') {
    $reg.GetMethod('DefaultFolder',[Reflection.BindingFlags]'NonPublic,Static').Invoke($null,@($env:TMP))
    exit 0
}
$flags = [Reflection.BindingFlags]'NonPublic,Instance'
if ($env:TEST_OP -in 'preview','portable') {
    $type = $assembly.GetType('BridgeRemoval.Removal', $true)
    $argsForEntry = New-Object 'object[]' 2
    $argsForEntry[0] = $env:TEST_BINARY
    $argsForEntry[1] = [string[]]@('--dry-run')
    if ($env:TEST_OP -eq 'portable') { $argsForEntry[1] = [string[]]@('--apply','invalid') }
    exit $type.GetMethod('Installed',[Reflection.BindingFlags]'NonPublic,Static').Invoke($null,$argsForEntry)
} elseif ($env:TEST_OP -ne 'remove') {
    $type = $assembly.GetType('BridgeRemoval.SetupPlan', $true)
    $plan = [Activator]::CreateInstance($type,$true)
    $script:step = 0
    $report = [Action[string]] {
        param($message)
        [Console]::WriteLine($message)
        $script:step++
        if ($script:step -eq 3 -and $env:TEST_OP -eq 'registration') {
            $reg.GetField('Key','NonPublic,Static').SetValue($null,('x' * 300))
        }
        if ($script:step -eq 3 -and $env:TEST_OP -eq 'collision') {
            [IO.File]::WriteAllText((Join-Path $env:TEST_ROOT 'Bridge Studio.exe'), 'user')
        }
    }
    $type.GetMethod('Install',$flags).Invoke($plan,@($env:TEST_ROOT,$report,($env:TEST_OP -eq 'convert')))
} else {
    $type = $assembly.GetType('BridgeRemoval.RemovalPlan', $true)
    $plan = $type.GetConstructors($flags)[0].Invoke(@($env:TEST_BINARY))
    try {
        $type.GetMethod('Scan',$flags).Invoke($plan,@($false,$true))
        $type.GetMethod('Uninstall',$flags).Invoke($plan,@())
    } finally { $plan.Dispose() }
}
"""
REMOVE = '卸载 Bridge Studio.exe'
META = 'MANIFEST.json'
REGISTRY = '.state/plugin_registry.json'


def removed_record(plugin):
    return dict(version='1.0.0', archive=plugin + '-20261231-173503', official=True, restorable=True,
                tree_sha256='a' * 64, data_version=1)


def sha(data):
    return hashlib.sha256(data).hexdigest()


class SetupTests(unittest.TestCase):
    def setUp(self):
        import winreg
        self.reg = winreg
        temp = tempfile.TemporaryDirectory(dir=SCRATCH)
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.root = self.work / '工作台 01'
        self.link = self.work / 'MIMI Studio.lnk'
        uninstall = r'Software\Microsoft\Windows\CurrentVersion\Uninstall'
        self.key = uninstall + r'\LeafOwO.MIMIStudio'
        self.legacy_key = uninstall + r'\LeafOwO.BridgeStudio'
        # Share only this disposable hive with the child plans, never the real Apps keys.
        self.hive = ctypes.c_void_p()
        adv = ctypes.WinDLL('advapi32')
        self.assertEqual(adv.RegLoadAppKeyW(str(self.work / 'private.hiv'), ctypes.byref(self.hive),
                                            winreg.KEY_ALL_ACCESS, 0, 0), 0)
        self.addCleanup(adv.RegCloseKey, self.hive)
        winreg.CreateKeyEx(self.hive.value, uninstall).Close()

    def start(self, action='install'):
        binary = self.root / REMOVE if action in ('remove', 'preview', 'portable') else SETUP
        env = dict(os.environ, TEST_BINARY=str(binary), TEST_ROOT=str(self.root), TEST_OP=action,
                   TEST_LINK=str(self.link), TMP=str(self.work), TEMP=str(self.work))
        shell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
        return subprocess.Popen([shell, '-NoProfile', '-NonInteractive', '-Command', CALL],
                                cwd=self.work, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def apply(self, action='install', error=False):
        with self.start(action) as proc:
            out = proc.communicate(timeout=120)[0].decode('utf8', 'replace')
            self.assertEqual(proc.returncode != 0, error, out[:900])
            if action == 'install' and not error and not self.link.is_file():
                self.fail('Missing Start menu shortcut: ' + out[:900])
            return out

    def seeded(self):
        keep = {}
        for name in ('config.json', '.state/a.db', '.state/desktop/WebView2/profile', 'pools/user.txt',
                     'workflows/个人.json', 'plugins/gallery/notes', 'plugins/user/plugin.py', '素材/图.png'):
            path = self.root / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(os.urandom(30))
            keep[path] = path.read_bytes(), path.stat().st_ino
        return keep

    def retained(self, keep):
        for path, before in keep.items():
            self.assertEqual((path.read_bytes(), path.stat().st_ino), before, path.name)

    def installed(self, removed_plugins=()):
        manifest = (self.root / META).read_bytes()
        self.assertEqual(manifest, CURRENT)
        files = json.loads(manifest)['files']
        for pid in removed_plugins:
            self.assertIn(f'plugins/{pid}/plugin.py', files)
            self.assertFalse((self.root / 'plugins' / pid).exists())
        for name, digest in files.items():
            if any(name.startswith(f'plugins/{pid}/') for pid in removed_plugins):
                continue
            self.assertEqual(sha((self.root / name).read_bytes()), digest, name)
        with self.reg.OpenKey(self.hive.value, self.key) as key:
            for field, expected in (('InstallLocation', str(self.root)), ('DisplayName', 'MIMI Studio'),
                                    ('BridgeOwner', 'LeafOwO.MIMIStudio/1'),
                                    ('DisplayIcon', '"' + str(self.root / 'Bridge Studio.exe') + '",0'),
                                    ('UninstallString', '"' + str(self.root / REMOVE) + '" --installed'),
                                    ('DisplayVersion', json.loads(CURRENT)['version']),
                                    ('ManifestSHA256', sha(CURRENT)),
                                    ('ShortcutSHA256', sha(self.link.read_bytes()))):
                self.assertEqual(self.reg.QueryValueEx(key, field)[0], expected)

    def archive_plugin(self, plugin, keep):
        # Model the host's completed uninstall and retained archive.
        record = removed_record(plugin)
        archive = self.root / '.state/plugins-removed' / record['archive']
        archive.parent.mkdir(parents=True, exist_ok=True)
        (self.root / 'plugins' / plugin).rename(archive)
        registry = self.root / REGISTRY
        registry.write_text(json.dumps(dict(packages={}, removed={plugin: record})), encoding='utf-8')
        config = self.root / 'config.json'
        config.write_bytes(b'{}')
        for path in (config, registry, *archive.rglob('*')):
            if path.is_file():
                keep[path] = path.read_bytes(), path.stat().st_ino

    def test_optional_plugin_repair(self):
        self.apply()
        keep = self.seeded()
        self.archive_plugin('console', keep)
        self.apply()
        self.installed(removed_plugins=('console',))
        self.apply('remove')
        self.retained(keep)
        self.assertFalse((self.root / 'Bridge Studio.exe').exists())

        # A restored package is no longer removed. Reinstallation must repair it.
        registry = self.root / REGISTRY
        del keep[registry]
        console = self.root / 'plugins/console'
        archive = self.root / '.state/plugins-removed' / removed_record('console')['archive']
        shutil.copytree(archive, console)
        (console / 'plugin.py').unlink()
        package = dict(version='1.0.0', previous=[], official=True, data_version=1, tree_sha256='a' * 64)
        packages = {'console': package}
        registry.write_text(json.dumps(dict(packages=packages, removed={})), encoding='utf-8')
        self.apply()
        self.installed()
        self.retained(keep)

    def test_optional_plugin_invalid_state(self):
        self.apply()
        console = self.root / 'plugins/console'
        registry = self.root / REGISTRY
        registry.parent.mkdir(exist_ok=True)
        # A removal record cannot authorize replacement of local edits.
        removed = {'console': removed_record('console')}
        valid = json.dumps(dict(packages={}, removed=removed))
        registry.write_text(valid, encoding='utf-8')
        changed = console / 'plugin.py'
        changed.write_bytes(b'local changes')
        self.apply(error=True)
        self.assertEqual(changed.read_bytes(), b'local changes')

        external = self.work / 'external'
        other = external / REGISTRY
        other.parent.mkdir(parents=True)
        other.write_text(valid, encoding='utf-8')
        packages = {'console': dict(version='1.0.0', previous=[])}
        invalid = {'console': dict(removed['console'], archive='bad')}
        bad_version = {'console': dict(removed['console'], data_version=True)}
        bad_digest = {'console': dict(removed['console'], tree_sha256='')}
        for reason, data in (
                ('damaged', valid[:-1]),
                ('duplicate', '{"removed": {}, ' + valid[1:]),
                ('invalid version', json.dumps(dict(packages={}, removed=bad_version))),
                ('invalid digest', json.dumps(dict(packages={}, removed=bad_digest))),
                ('invalid archive', json.dumps(dict(packages={}, removed=invalid))),
                ('conflicting', json.dumps(dict(packages=packages, removed=removed))),
                ('external', valid)):
            with self.subTest(reason=reason):
                console.rename(self.work / ('missing-' + reason))
                registry.write_text(data, encoding='utf-8')
                if reason == 'external':
                    (self.root / 'config.json').write_text(json.dumps(dict(data_dir=str(external))), encoding='utf-8')
                self.apply()
                self.installed()
                self.assertEqual(registry.read_text(encoding='utf-8'), data)
        self.assertEqual(other.read_text(encoding='utf-8'), valid)

        # A same-volume hard link must not import state from another installation.
        (self.root / 'config.json').unlink()
        registry.unlink()
        registry.hardlink_to(other)
        console.rename(self.work / 'missing-linked')
        self.assertIn('无法核实', self.apply())
        self.installed()
        self.assertEqual(other.read_text(encoding='utf-8'), valid)

    def test_optional_plugin_retry(self):
        self.apply()
        self.archive_plugin('console', {})
        registry = self.root / REGISTRY
        record = dict(removed_record('console'), official=False, restorable=False, version='')
        other = dict(version='1.0.0', previous=[dict(version='0.9.0', backup='saved')])
        data = dict(packages={'example': other}, removed={'console': record})
        registry.write_text(json.dumps(data), encoding='utf-8-sig')
        (self.root / 'config.json').write_text(json.dumps(dict(data_dir=str(self.root))), encoding='utf-8')
        lock = registry.with_suffix('.lock')
        with lock.open('a+b'):
            self.apply(error=True)
        self.installed(removed_plugins=('console',))

        # Activation can stop after moving the old manifest but before publishing its replacement.
        marker = self.root / '.bridge-setup.pending'
        (self.root / META).rename(marker)
        self.assertIn('登记未完成', self.apply('registration', error=True))
        self.assertFalse((self.root / 'plugins/console').exists())
        self.assertEqual(marker.read_bytes(), CURRENT)
        self.apply()
        self.installed(removed_plugins=('console',))
        self.assertFalse(marker.exists())

    def test_side_by_side(self):
        legacy = self.work / 'Programs/Bridge Studio'
        legacy.mkdir(parents=True)
        external = self.work / 'data'
        external.mkdir()
        with self.reg.CreateKeyEx(self.hive.value, self.legacy_key) as key:
            self.reg.SetValueEx(key, 'BridgeOwner', 0, self.reg.REG_SZ, 'LeafOwO.BridgeStudio/1')
            self.reg.SetValueEx(key, 'InstallLocation', 0, self.reg.REG_SZ, str(legacy))
            self.reg.SetValueEx(key, 'ManifestSHA256', 0, self.reg.REG_SZ, sha(CURRENT))
        self.root = legacy
        keep = self.seeded()
        for path in (legacy / META, legacy / 'Bridge Studio.exe', self.work / 'Bridge Studio.lnk',
                     external / 'Bridge Studio.exe'):
            path.write_bytes(CURRENT if path.name == META else b'other product')
            keep[path] = path.read_bytes(), path.stat().st_ino
        self.assertIn('重叠', self.apply('convert', error=True))
        self.root = legacy / 'nested'
        self.assertIn('重叠', self.apply(error=True))
        self.assertFalse(self.root.exists())
        self.assertEqual(self.apply('location').strip(), str(self.work / 'Programs/MIMI Studio'))
        self.root = self.work / 'custom'
        self.apply('collision', error=True)
        self.retained(keep)
        (self.root / 'Bridge Studio.exe').unlink()
        self.apply()
        self.installed()
        self.assertEqual(self.apply('location').strip(), str(self.root))
        self.assertFalse((self.root / 'config.json').exists())
        self.assertFalse((self.root / '.state/desktop/WebView2').exists())
        with self.reg.OpenKey(self.hive.value, self.key, 0, self.reg.KEY_WRITE) as key:
            self.reg.SetValueEx(key, 'BridgeOwner', 0, self.reg.REG_SZ, 'LeafOwO.BridgeStudio/1')
            self.apply(error=True)
            self.apply('remove', error=True)
            self.reg.SetValueEx(key, 'BridgeOwner', 0, self.reg.REG_SZ, 'LeafOwO.MIMIStudio/1')
        self.installed()
        cfg = self.root / 'config.json'
        cfg.write_text(json.dumps(dict(active_instance='custom', data_dir=str(external))), encoding='utf-8')
        keep[cfg] = cfg.read_bytes(), cfg.stat().st_ino
        (self.root / 'py/main.py').unlink()
        self.apply()
        self.installed()
        self.assertIn('MIMI Studio', self.apply('preview'))
        self.apply('remove')
        self.retained(keep)
        self.assertFalse(self.link.exists())
        with self.reg.OpenKey(self.hive.value, self.legacy_key) as key:
            self.assertEqual(self.reg.QueryValueEx(key, 'InstallLocation')[0], str(legacy))
            self.assertEqual(self.reg.QueryValueEx(key, 'ManifestSHA256')[0], sha(CURRENT))
        with self.assertRaises(FileNotFoundError):
            self.reg.OpenKey(self.hive.value, self.key)

    def test_install_repair_uninstall_reinstall(self):
        self.apply()
        self.installed()
        keep = self.seeded()
        (self.root / 'py/main.py').unlink()
        (self.root / 'plugins/console/plugin.py').unlink()
        self.apply()
        self.installed()
        self.apply('remove')
        self.retained(keep)
        self.assertFalse(self.link.exists())
        with self.assertRaises(FileNotFoundError):
            self.reg.OpenKey(self.hive.value, self.key)
        for name in json.loads(CURRENT)['files']:
            self.assertEqual((self.root / name).exists(), name == REMOVE)
        self.apply()
        self.installed()
        self.retained(keep)
        # A syntactically valid removal can never opt a core plugin out of repair.
        (self.root / 'config.json').write_bytes(b'{}')
        (self.root / REGISTRY).write_text(json.dumps(dict(packages={}, removed={'gallery': removed_record('gallery')})),
                                          encoding='utf-8')
        (self.root / 'plugins/gallery/plugin.py').unlink()
        self.apply()
        self.installed()

    def test_modified_and_busy(self):
        self.apply()
        keep = self.seeded()
        with (self.root / 'README.md').open('rb'):
            self.apply(error=True)
        self.installed()
        changed = self.root / 'plugins/gallery/plugin.py'
        changed.write_bytes(b'local changes')
        self.apply(error=True)
        self.assertTrue((self.root / 'Bridge Studio.exe').exists())
        self.link.write_bytes(b'changed by user')
        self.apply('remove')
        self.assertEqual(changed.read_bytes(), b'local changes')
        self.assertEqual(self.link.read_bytes(), b'changed by user')
        self.retained(keep)

    def test_installed_preview_and_preflight(self):
        self.apply()
        keep = self.seeded()
        preview = self.apply('preview')
        self.assertIn('COUNT=', preview)
        self.assertNotIn('TICKET=', preview)
        self.assertNotIn('.bridge-undo-', preview)
        self.assertIn('--dry-run', self.apply('portable', error=True))
        with self.link.open('rb'):
            self.apply('remove', error=True)
        self.installed()
        for target in (self.link, self.root / 'web/server.py'):
            target.chmod(0o444)
            try:
                self.apply('remove', error=True)
                self.installed()
            finally:
                target.chmod(0o666)
        self.apply('remove')
        self.retained(keep)
        self.assertFalse(self.link.exists())

    def test_unknown_root_manifest_and_downgrade(self):
        keep = self.seeded()
        self.apply(error=True)
        self.retained(keep)
        self.root = self.work / 'new'
        self.apply()
        manifest = self.root / META
        meta = json.loads(CURRENT)
        meta['files']['config.json'] = sha(b'private')
        config = self.root / 'config.json'
        config.write_bytes(b'private')
        manifest.write_text(json.dumps(meta))
        self.apply(error=True)
        self.assertEqual(config.read_bytes(), b'private')
        meta['version'] = '999.0.0'
        manifest.write_text(json.dumps(meta))
        with self.reg.OpenKey(self.hive.value, self.key, 0, self.reg.KEY_WRITE) as key:
            self.reg.SetValueEx(key, 'ManifestSHA256', 0, self.reg.REG_SZ, sha(manifest.read_bytes()))
        self.apply(error=True)
        self.assertEqual(config.read_bytes(), b'private')

    def test_rollback_on_late_collision(self):
        self.apply('collision', error=True)
        target = self.root / 'Bridge Studio.exe'
        self.assertEqual(target.read_bytes(), b'user')
        self.assertFalse((self.root / META).exists())
        self.assertFalse((self.root / 'py/main.py').exists())
        self.assertFalse(self.link.exists())
        target.unlink()
        self.apply()
        self.installed()

    def test_interrupted_activation(self):
        # A previously validated payload is the only one permitted to resume.
        self.root.mkdir()
        marker = self.root / '.bridge-setup.pending'
        marker.write_bytes(CURRENT[:60])
        self.assertIn('标记损坏', self.apply(error=True))
        self.assertEqual(marker.read_bytes(), CURRENT[:60])
        marker.write_bytes(CURRENT)
        keep = self.seeded()
        self.apply()
        self.installed()
        self.retained(keep)
        self.assertFalse(marker.exists())

    def test_registration_retry_and_readonly_cleanup(self):
        self.root.mkdir()
        partial = self.root / f'.bridge-setup-{uuid.uuid4().hex}.tmp'
        partial.write_bytes(CURRENT[:60])
        marker = self.root / '.bridge-setup.pending'
        self.assertIn('登记未完成', self.apply('registration', error=True))
        self.assertEqual(partial.read_bytes(), CURRENT[:60])
        self.assertFalse(any(p.is_dir() for p in self.root.glob('.bridge-setup-*')))
        self.assertEqual((self.root / META).read_bytes(), CURRENT)
        self.assertEqual(marker.read_bytes(), CURRENT)
        self.apply()
        self.installed()
        self.assertFalse(marker.exists())
        launcher = self.root / 'Bridge Studio.exe'
        launcher.chmod(0o444)
        self.assertIn('暂存文件', self.apply())
        self.installed()
        leftovers = list(self.root.glob('.bridge-setup-*/old-*'))
        self.assertEqual(len(leftovers), 1)
        self.assertEqual(leftovers[0].read_bytes(), launcher.read_bytes())
        leftovers[0].chmod(0o666)

    def test_released_portables(self):
        for archive in PREVIOUS:
            with self.subTest(package=archive.name):
                with zipfile.ZipFile(archive) as z:
                    previous = z.read('BridgeStudio/' + META)
                    self.assertIn(sha(previous), PINS.values())
                    # Copy only the pinned list, ignoring any other archive entries.
                    self.root = self.work / json.loads(previous)['version']
                    self.root.mkdir()
                    (self.root / META).write_bytes(previous)
                    old = json.loads(previous)['files']
                    for name, digest in old.items():
                        target = self.root / name
                        target.parent.mkdir(parents=True, exist_ok=True)
                        data = z.read('BridgeStudio/' + name)
                        self.assertEqual(sha(data), digest)
                        target.write_bytes(data)
                keep = self.seeded()
                removed = 'plugins/hello/plugin.py' in old
                if removed:
                    self.archive_plugin('hello', keep)
                collision = self.root / 'companions/desktop/Setup.cs'
                collision.parent.mkdir(parents=True, exist_ok=True)
                self.assertIn('确认转换', self.apply(error=True))
                original = collision.read_bytes() if collision.exists() else None
                collision.write_bytes(b'local')
                self.apply('convert', error=True)
                self.assertEqual(collision.read_bytes(), b'local')
                self.assertEqual((self.root / META).read_bytes(), previous)
                if original is None:
                    collision.unlink()
                else:
                    collision.write_bytes(original)
                self.apply('convert')
                self.installed()
                for name in old.keys() - json.loads(CURRENT)['files'].keys():
                    self.assertFalse((self.root / name).exists())
                self.retained(keep)
                self.apply('remove')
                self.retained(keep)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('setup', type=Path)
    parser.add_argument('portable_zip', type=Path)
    parser.add_argument('scratch', type=Path)
    parser.add_argument('previous', nargs='+', type=Path)
    args = parser.parse_args()
    SETUP, SCRATCH, PREVIOUS = args.setup.resolve(), args.scratch.resolve(), args.previous
    if os.name != 'nt' or any(SCRATCH.iterdir()):
        raise SystemExit('Use Windows and an empty scratch folder.')
    PINS = json.loads((Path(__file__).resolve().parents[1] / 'companions/desktop/portable-manifests.json').read_bytes())
    subprocess.run([SETUP, '--verify'], timeout=90, check=True)
    if SETUP.read_bytes().count(args.portable_zip.read_bytes()) != 1:
        raise ValueError('Wrong portable ZIP')
    with zipfile.ZipFile(args.portable_zip) as z:
        CURRENT = z.read('BridgeStudio/' + META)
    unittest.main(argv=['installer_smoke'], verbosity=2)
