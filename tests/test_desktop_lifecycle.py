"""Desktop contracts and opt-in WinExe tests; never open a window or use a live install.

Default: the two static contracts only. Set all three variables
BRIDGE_DESKTOP_{SDK,RUNTIME,TEST_ROOT} to an approved SDK, an isolated
portable runtime tree and a scratch directory. Run with the build Python (-I -B).
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import random
import runpy
import shutil
import socket
import struct
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'companions' / 'desktop'
BUILD = runpy.run_path(str(SOURCE / 'build.py'))
EXE = 'Bridge Studio.exe'
INPUT_KEYS = ('BRIDGE_DESKTOP_SDK', 'BRIDGE_DESKTOP_RUNTIME', 'BRIDGE_DESKTOP_TEST_ROOT')


def desktop_inputs():
    """Resolve relative paths before the runner changes the child working directory."""
    if not any(key in os.environ for key in INPUT_KEYS):
        return {}
    missing = [key for key in INPUT_KEYS if not os.environ.get(key, '').strip()]
    if missing:
        raise ValueError('Incomplete Windows desktop test inputs: ' + ', '.join(missing))
    if os.name != 'nt':
        raise ValueError('Full desktop lifecycle tests require Windows')
    paths = {key: Path(os.environ[key]).resolve() for key in INPUT_KEYS}
    for key, path in paths.items():
        if not path.is_dir():
            raise ValueError(key + ' must point to an existing directory')
    runtime = paths['BRIDGE_DESKTOP_RUNTIME']
    if not (runtime / 'python.exe').is_file():
        raise ValueError('BRIDGE_DESKTOP_RUNTIME must contain python.exe')
    if paths['BRIDGE_DESKTOP_TEST_ROOT'].is_relative_to(runtime):
        raise ValueError('BRIDGE_DESKTOP_TEST_ROOT must be outside the copied runtime')
    return {key: str(path) for key, path in paths.items()}


def load_tests(loader, tests, pattern):
    # Exclude opt-in cases at collection time, not by accepting skipped tests.
    if desktop_inputs():
        return tests
    return loader.loadTestsFromTestCase(DesktopContract)


class DesktopContract(unittest.TestCase):
    def test_payload(self):
        self.assertEqual(set(BUILD['PAYLOAD']), {EXE, EXE + '.config', 'desktop/desktop_host.py',
                         'desktop/LICENSE.txt', 'desktop/NOTICE.txt', 'desktop/WebView2Loader.dll',
                         'desktop/Microsoft.Web.WebView2.Core.dll', 'desktop/Microsoft.Web.WebView2.WinForms.dll'})

    def test_window_contract(self):
        src = (SOURCE / 'Desktop.cs').read_text(encoding='utf-8')
        for fragment in ('RegisterWaitForSingleObject', 'wake.Set()', 'TrySuspendAsync()', '.Resume()',
                         '".state", "desktop", "WebView2"', 'service.OwnsPort', 'AreHostObjectsAllowed = false',
                         'IsWebMessageEnabled = false', 'AreDevToolsEnabled = false', 'AutoScaleMode.Dpi'):
            self.assertIn(fragment, src)
        for fragment in ('api/webui/desktop', 'target.IsLoopback', 'target.Port == studioPort',
                         'request.AllowAutoRedirect = false', 'options.ProfileName = "ComfyUI-"',
                         'SameComfyOrigin(e.Uri, target)', 'id != nativeRequest', 'BackToStudio(true)'):
            self.assertIn(fragment, src)
        native = src[src.index('async void OpenNative()'):src.index('async void NewWindow(')]
        self.assertIn('IsWebMessageEnabled = false', native)
        self.assertIn('AreHostObjectsAllowed = false', native)
        self.assertNotIn('WebMessageReceived +=', native)
        self.assertNotIn('Forms.Timer', src)
        self.assertIn('if (!first) return RequestActivation(name, wake)', src)
        self.assertIn('reply.WaitOne(5000) ? 0 : 1', src)
        self.assertIn('if (await main.BringBackAsync()) reply.Set()', src)
        self.assertIn('WindowState == FormWindowState.Minimized || IsIconic(Handle)', src)
        self.assertIn('screen.WorkingArea.IntersectsWith(bounds)', src)
        self.assertIn('IsWindowVisible(Handle)', src)
        self.assertIn('GetWindowRect(Handle', src)
        self.assertIn('IsRestoredOnScreen()', src)
        self.assertNotIn('Application.DoEvents()', src)
        self.assertRegex(src, r'await Task\.Delay\(280, closing\.Token\);\s+return IsRestoredOnScreen\(\);')
        self.assertIn('Guid.NewGuid()', src)
        self.assertIn('PerMonitorV2', (SOURCE / 'app.config').read_text(encoding='utf-8'))


# Exercise the actual LocalService class in a process with no UI or WebView references.
# A private stdin marker lets tests close the simulated form, or exit without Dispose.
HARNESS = '''using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using BridgeDesktop;
class Session {
    static void Check(bool condition) {
        if (!condition) throw new InvalidOperationException("Close contract failed");
    }

    static async Task CheckClose(string path) {
        Check(ClosePreference.Read(path) == "ask");
        Check(ClosePreference.Read(path, CloseIntent.Background) == "background");
        Check(!File.Exists(path));
        foreach (string value in ClosePreference.Choices) {
            ClosePreference.Remember(path, value);
            Check(ClosePreference.Read(path) == value);
            Check(ClosePreference.Read(path, CloseIntent.Background) == "background");
            Check(ClosePreference.Read(path, CloseIntent.Exit) == "exit");
            Check(File.ReadAllText(path) == value);
            ClosePreference.Remember(path, "tray");
            Check(ClosePreference.Read(path) == value);
            File.WriteAllText(path, "ask");
        }
        File.WriteAllText(path, "unknown");
        Check(ClosePreference.Read(path) == "ask");
        Check(ClosePreference.Resolve("smart", true) == "background");
        Check(ClosePreference.Resolve("smart", false) == "exit");
        Check(ClosePreference.Resolve("tray", true) == "tray");

        const string url = "http://127.0.0.1:49123/";
        var request = new CloseRequest("doc", url);
        string prefix = "close-result " + request.Challenge + " ";
        var result = request.WaitAsync(Task.CompletedTask, 2000);
        request.Reply("other", url, prefix + "idle");
        request.Reply("doc", url + "plugin/", prefix + "idle");
        request.Reply("doc", url, "close-result wrong idle");
        Check(!result.IsCompleted);
        request.Reply("doc", url, prefix + "active");
        request.Reply("doc", url, prefix + "idle");
        Check(await result);

        var denied = new CloseRequest("doc", url);
        denied.Reply("doc", url, "close-result " + denied.Challenge + " failed");
        try { await denied.WaitAsync(Task.CompletedTask, 2000); Check(false); }
        catch (OperationCanceledException) { }
        var expired = new CloseRequest("doc", url);
        try { await expired.WaitAsync(Task.CompletedTask, 10); Check(false); }
        catch (TimeoutException) { }
        var retry = new CloseRequest("doc", url);
        retry.Reply("doc", url, "close-result " + expired.Challenge + " active");
        retry.Reply("doc", url, "close-result " + retry.Challenge + " idle");
        Check(!await retry.WaitAsync(Task.CompletedTask, 2000));
    }

    static int Main(string[] args) {
        if (args.Length == 1) {
            CheckClose(args[0]).GetAwaiter().GetResult();
            return 0;
        }
        SynchronizationContext.SetSynchronizationContext(new SynchronizationContext());
        using (var local = new LocalService()) {
            local.Stopped += delegate { Console.WriteLine("exited"); };
            local.Start(CancellationToken.None).GetAwaiter().GetResult();
            Console.WriteLine(local.OwnsPort ? "ready" : "failed");
            string action = Console.ReadLine();
            if (action == "crash") Environment.Exit(0);
            if (action == "detach-retry") {
                try { local.Detach(); return 1; } catch (System.IO.IOException) { }
                if (!local.OwnsPort) return 1;
                local.Detach();
            }
            if (action == "detach" || action == "detach-crash") {
                local.Detach();
                if (action == "detach-crash") Environment.Exit(0);
                local.Detach();
                if (!local.OwnsPort) return 1;
            }
            if (action == "exit") {
                local.Exit();
                if (!local.CleanExit) return 1;
            }
            if (action == "stale") {
                try { local.Detach(); return 1; } catch (Conflict) { }
                try { local.Exit(); return 1; } catch (Conflict) { }
            }
        }
        return 0;
    }
}'''


def reserve():
    s = socket.socket()
    for port in random.sample(range(31000, 49000), 50):
        try:
            s.bind(('127.0.0.1', port))
            return s
        except OSError:
            continue
    s.close()
    raise RuntimeError('No dedicated loopback test port')


class DesktopLifecycle(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        inputs = desktop_inputs()
        if not inputs:
            raise ValueError('DesktopLifecycle requires all three BRIDGE_DESKTOP_* inputs')
        sdk, runtime, scratch = (Path(inputs[key]) for key in INPUT_KEYS)
        tmp = tempfile.TemporaryDirectory(dir=scratch, prefix='WinExe 测试 ')
        cls.addClassCleanup(tmp.cleanup)
        work = Path(tmp.name)
        cls.root = work / 'Studio 副本'
        cls.root.mkdir()
        cls.env = {k: v for k, v in os.environ.items() if not k.upper().startswith(
            ('AGENT_BRIDGE_', 'INTAKE_', 'EXTRACTOR_', 'TAG_LIBRARY_', 'PREVIZ_', 'COMFY', 'BRIDGE_DESKTOP_'))}
        cls.env.update(HOME=str(work), USERPROFILE=str(work), TEMP=str(work), TMP=str(work))
        cls.build = work / 'desktop-build'
        BUILD['build'](sdk, cls.build)
        shutil.copytree(runtime, cls.root / 'runtime')
        BUILD['install'](cls.build, cls.root)
        # Copy code only; use the real web entry, no upstream plugins or user data.
        for f in [*(ROOT / 'py/agentbridge').rglob('*.py'), ROOT / 'web/server.py',
                  ROOT / 'plugins/web/plugin.py', ROOT / 'plugins/web/manifest.json']:
            dest = cls.root / f.relative_to(ROOT)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(f, dest)
        # The isolated Python host runs outside offline.py's network guard.
        # Stub external update checks and the actual notification-area window.
        (cls.root / 'py/agentbridge/services/update.py').write_text('def start_check(): return {}\n')
        # Inject a single lost acknowledgement after the host has committed the transfer.
        with (cls.root / 'py/agentbridge/__init__.py').open('a', encoding='utf-8') as package:
            package.write('''
import _winapi
from pathlib import Path
_write = _winapi.WriteFile
def write_reply(handle, data, *args):
    marker = Path('drop-ack')
    if data.startswith(b'DETACHED ') and marker.exists():
        marker.unlink()
        raise BrokenPipeError()
    return _write(handle, data, *args)
_winapi.WriteFile = write_reply
''')
        with (cls.root / 'py/agentbridge/tray.py').open('a', encoding='utf-8') as tray:
            tray.write('''
def record_icon(self):
    from agentbridge.services import web
    wired = (callable(self._desktop_open) and callable(self._desktop_exit)
             and self._desktop_exit is web.request_desktop_exit)
    with (self.root_dir / 'icons.txt').open('a', encoding='ascii') as out:
        print(os.getpid(), wired, file=out)
    return True
TrayIcon.start = record_icon
''')
        (work / 'Session.cs').write_text(HARNESS, encoding='utf-8')
        cls.session = cls.root / 'Session.exe'
        csc = Path(os.environ['WINDIR']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
        subprocess.run([csc, '/nologo', '/platform:x64', '/codepage:65001', '/out:' + str(cls.session),
                        work / 'Session.cs', SOURCE / 'Service.cs', SOURCE / 'CloseRequest.cs'],
                       check=True, cwd=work, env=cls.env)

    def setUp(self):
        with reserve() as s:
            self.configure(s.getsockname()[1])
        self.addCleanup(self.command, '--stop', expected=(0, 3))

    def configure(self, port):
        self.port = port
        cfg = dict(web_port=port, web_host='127.0.0.1', comfy_url='http://127.0.0.1:1',
                   local_auto_login=False, output_dir=str(self.root / 'out'))
        (self.root / 'config.json').write_text(json.dumps(cfg), encoding='utf-8')

    def command(self, *args, expected=(0,), root=None):
        self.assertTrue(args)  # No GUI invocation, including on a failed assertion.
        result = subprocess.run([(root or self.root) / EXE, *args], cwd=self.root.parent, env=self.env,
                                capture_output=True, stdin=subprocess.DEVNULL, timeout=60)
        self.assertIn(result.returncode, expected, (args, result.stdout, result.stderr[:100]))
        self.assertEqual(result.stderr, b'')
        return result.stdout.decode('ascii').strip()

    def test_install_contract(self):
        manifest = json.loads((self.build / 'desktop-manifest.json').read_bytes())
        self.assertEqual(set(manifest), set(BUILD['PAYLOAD']))
        for path, digest in manifest.items():
            self.assertEqual(hashlib.sha256((self.root / path).read_bytes()).hexdigest(), digest)
        pe = (self.root / EXE).read_bytes()
        self.assertIn((SOURCE / 'before-close.js').read_bytes(), pe)
        self.assertIn('MIMI Studio Desktop'.encode('utf-16le'), pe)
        subprocess.run([self.session, self.root.parent / 'prefs/close-action'], cwd=self.root.parent,
                       env=self.env, timeout=10, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(struct.unpack_from('<H', pe, struct.unpack_from('<I', pe, 60)[0] + 92)[0], 2)
        with self.assertRaises(FileExistsError):
            BUILD['install'](self.build, self.root)

    def test_commands_and_concurrent_start(self):
        # An old non-default instance could save the switch where WebView2 never looked.
        path = self.root / 'config.json'
        cfg = json.loads(path.read_bytes())
        cfg.update(instances=[dict(id='other')], active_instance='other')
        path.write_text(json.dumps(cfg), encoding='utf-8')
        legacy = self.root / '.state/instances/other/desktop/cpu-only'
        legacy.parent.mkdir(parents=True, exist_ok=True)
        legacy.touch()
        self.addCleanup(legacy.unlink, missing_ok=True)
        native = self.root / '.state/desktop/cpu-only'
        self.addCleanup(native.unlink, missing_ok=True)
        self.assertFalse(native.exists())
        self.assertEqual(self.command('--status', expected=(3,)), 'stopped')
        self.command('--unknown', expected=(2,))
        self.command('--start', '--stop', expected=(2,))
        with ThreadPoolExecutor(max_workers=6) as pool:
            starts = list(pool.map(self.command, ['--start'] * 6))
        self.assertEqual(len(set(starts)), 1)
        self.assertTrue(native.is_file())
        self.assertRegex(starts[0], rf'^background pid=\d+ port={self.port}$')
        self.assertEqual(self.command('--status'), starts[0])
        with socket.create_connection(('127.0.0.1', self.port), 3) as client:
            client.sendall(f'GET / HTTP/1.0\r\nHost: 127.0.0.1:{self.port}\r\n\r\n'.encode('ascii'))
            self.assertTrue(client.recv(128).startswith(b'HTTP/'))
        self.assertFalse((self.root / '.state/desktop/WebView2').exists())
        with ThreadPoolExecutor(max_workers=3) as pool:
            self.assertEqual(sorted(pool.map(self.stop_code, range(3))), [0, 3, 3])
        self.command('--status', expected=(3,))

    def stop_code(self, _):
        return subprocess.run([self.root / EXE, '--stop'], cwd=self.root.parent, env=self.env,
                              capture_output=True, stdin=subprocess.DEVNULL, timeout=30).returncode

    def test_conflict_and_bad_config(self):
        self.configure(65536)
        self.command('--start', expected=(1,))
        with reserve() as other:
            self.configure(other.getsockname()[1])
            other.listen()
            self.command('--start', expected=(4,))
            self.command('--stop', expected=(3,))
            self.assertTrue(other.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN))

    def test_wrong_host_version(self):
        version = self.root / 'py/agentbridge/__init__.py'
        original = version.read_bytes()
        try:
            version.write_bytes(original + b'\n__version__ = "0.12.0"\n')
            self.command('--start', expected=(4,))
            self.command('--status', expected=(3,))
        finally:
            version.write_bytes(original)

    def instance_name(self):
        sid = subprocess.check_output([str(Path(os.environ['SystemRoot']) / 'System32' / 'whoami.exe'),
                                       '/user', '/fo', 'csv', '/nh']).strip().rsplit(b',', 1)[1].strip(b'"')
        key = hashlib.sha256((str(self.root) + '\\').upper().encode('utf-8') + b'|' + sid).hexdigest().upper()
        return 'BridgeStudio-' + key

    def test_abandoned_client(self):
        import _winapi as win
        identity = self.command('--start')
        pipe = '\\\\.\\pipe\\' + self.instance_name()
        win.WaitNamedPipe(pipe, 3000)
        handle = win.CreateFile(pipe, 0xc0000000, 0, 0, 3, 0, 0)
        try:
            win.WriteFile(handle, b'HELLO ' + b'0' * 32)
            self.assertTrue(win.ReadFile(handle, 512)[0].startswith(b'STUDIO '))
            # A stale challenge must not stop even a background-owned service.
            win.WriteFile(handle, b'STOP ' + b'1' * 32)
        finally:
            win.CloseHandle(handle)
        self.assertEqual(self.command('--status'), identity)
        win.WaitNamedPipe(pipe, 3000)
        win.CloseHandle(win.CreateFile(pipe, 0xc0000000, 0, 0, 3, 0, 0))
        self.assertEqual(self.command('--status'), identity)

    def test_distinct_copy_without_webview(self):
        other = self.root.parent / 'headless'
        other.mkdir()
        for name in ('runtime', 'py', 'plugins', 'web'):
            shutil.copytree(self.root / name, other / name)
        (other / 'desktop').mkdir()
        for name in (EXE, EXE + '.config', 'desktop/desktop_host.py', 'config.json'):
            shutil.copyfile(self.root / name, other / name)
        self.addCleanup(self.command, '--stop', root=other, expected=(0, 3))
        identity = self.command('--start', root=other)
        self.command('--status', expected=(3,))
        self.command('--start', expected=(4,))
        self.command('--stop', expected=(3,))
        self.assertEqual(self.command('--status', root=other), identity)
        # The same command and protocol must address separate copies on separate ports.
        with reserve() as second:
            self.configure(second.getsockname()[1])
        external = self.root.parent / 'external'
        cfg = json.loads((self.root / 'config.json').read_bytes())
        cfg.update(active_instance='local', instances=[dict(id='local')], data_dir=str(external))
        (self.root / 'config.json').write_text(json.dumps(cfg), encoding='utf-8')
        legacy_config = (other / 'config.json').read_bytes()
        profile = other / '.state/desktop/WebView2/profile'
        profile.parent.mkdir(parents=True, exist_ok=True)
        profile.write_bytes(b'legacy')
        with self.subTest('distinct roots'):
            self.assertNotEqual(self.command('--start'), identity)
            self.assertEqual(self.command('--status', root=other), identity)
            self.assertEqual((other / 'config.json').read_bytes(), legacy_config)
            self.assertEqual(profile.read_bytes(), b'legacy')
            self.assertFalse((self.root / '.state/desktop/WebView2').exists())
            self.assertTrue((external / '.state/instances/local').is_dir())
            self.assertFalse((other / '.state/instances/local').exists())
            self.command('--stop')
            self.assertEqual(self.command('--status', root=other), identity)
        self.command('--stop', root=other)

    def session_line(self, process, timeout):
        import _winapi as win
        import msvcrt
        handle = msvcrt.get_osfhandle(process.stdout.fileno())
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and process.poll() is None:
            if win.PeekNamedPipe(handle, 128)[0].endswith(b'\n'):
                return process.stdout.readline().strip()
            time.sleep(0.05)
        self.fail('Session did not report its lifecycle event in time')

    def session_case(self, attached=False, action='close', stop=False):
        if attached:
            identity = self.command('--start')
        with subprocess.Popen([self.session], cwd=self.root.parent, env=self.env, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW) as p:
            try:
                self.assertEqual(self.session_line(p, 55), b'ready')
                if attached:
                    self.assertEqual(self.command('--status'), identity)
                    if stop:
                        self.command('--stop')
                        self.assertEqual(self.session_line(p, 55), b'exited')
                        if action == 'stale':
                            identity = self.command('--start')
                else:
                    identity = self.command('--status')
                    self.assertRegex(identity, rf'^desktop pid=\d+ port={self.port}$')
                    self.command('--start', expected=(4,))
                    self.command('--stop', expected=(4,))
            finally:
                _, errors = p.communicate((action + '\n').encode('ascii'), timeout=15)
            self.assertEqual(p.returncode, 0, errors[:120])
        if action.startswith('detach'):
            identity = identity.replace('desktop', 'background')
            self.assertEqual(self.command('--status'), identity)
        elif action == 'stale' or (attached and not stop and action != 'exit'):
            self.assertEqual(self.command('--status'), identity)
        else:
            if action == 'crash':
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline:
                    if self.command('--status', expected=(0, 1, 3, 4)) == 'stopped':
                        break
                    time.sleep(0.1)
            self.command('--status', expected=(3,))
        return identity

    def test_owned(self):
        self.session_case()
        self.session_case(action='exit')

    def test_owner_crash(self):
        self.session_case(action='crash')
        self.session_case(action='detach-crash')
        self.command('--stop')
        marker = self.root / 'drop-ack'
        marker.touch()
        self.addCleanup(marker.unlink, missing_ok=True)
        self.session_case(action='detach-retry')
        self.assertFalse(marker.exists())

    def test_attach_and_close(self):
        self.session_case(attached=True)
        self.command('--stop')
        icons = self.root / 'icons.txt'
        icons.unlink(missing_ok=True)
        identity = self.session_case(action='detach')
        self.assertEqual(self.session_case(attached=True, action='detach'), identity)
        self.check_window_events(identity)
        pid = identity.split()[1].split('=')[1]
        self.assertEqual(icons.read_text(encoding='ascii').splitlines(), [pid + ' True'])
        self.assertFalse((self.root / '.state/desktop/WebView2').exists())

    def check_window_events(self, identity):
        import _winapi as win
        host = runpy.run_path(str(SOURCE / 'desktop_host.py'))
        name = self.instance_name()
        wake = 'Local\\' + name + '-activate'
        self.assertFalse(host['_request_exit'](name))
        with patch('os.startfile') as launch:
            self.assertFalse(host['_activate_window'](name))
            launch.assert_not_called()
            host['_open_panel'](name, self.root)
            launch.assert_called_once_with(self.root / EXE, cwd=self.root)
        wrong_type = win.CreateMutexW(0, False, wake)
        try:
            with self.assertRaises(OSError):
                host['_request_exit'](name)
            self.command('--stop', expected=(4,))
        finally:
            win.CloseHandle(wrong_type)
        activate = win.CreateEventW(0, False, False, wake)
        try:
            with self.assertRaises(OSError):
                host['_request_exit'](name)
            self.command('--stop', expected=(4,))
            request = win.CreateEventW(0, False, False, 'Local\\' + name + '-exit-request')
            try:
                self.assertTrue(host['_request_exit'](name))
                self.assertEqual(win.WaitForSingleObject(request, 100), win.WAIT_OBJECT_0)
                self.assertEqual(self.command('--status'), identity)
                self.assertEqual(self.session_case(attached=True, action='exit'), identity)
            finally:
                win.CloseHandle(request)
        finally:
            win.CloseHandle(activate)

    def test_exit_notification(self):
        self.session_case(attached=True, stop=True)
        self.session_case(attached=True, stop=True, action='stale')


if __name__ == '__main__':
    unittest.main()
