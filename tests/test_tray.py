"""Windows tray helper and background-server integration (no real tray icon needed)."""
from __future__ import annotations

import os
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "py"), str(ROOT / "web"), str(ROOT / "tools")]

from agentbridge import services, tray  # noqa: E402


class TrayUnitTests(unittest.TestCase):
    def test_panel_url_uses_loopback_for_wildcard_hosts(self):
        self.assertEqual(tray.panel_url(None, 8196), "http://127.0.0.1:8196/")
        self.assertEqual(tray.panel_url("127.0.0.1", 8196), "http://127.0.0.1:8196/")
        self.assertEqual(tray.panel_url("localhost", 9000), "http://127.0.0.1:9000/")
        self.assertEqual(tray.panel_url("0.0.0.0", 8196), "http://127.0.0.1:8196/")
        self.assertEqual(tray.panel_url("::", 8196), "http://127.0.0.1:8196/")
        self.assertEqual(tray.panel_url("::1", 8196), "http://[::1]:8196/")
        self.assertEqual(tray.panel_url("203.0.113.20", 8197), "http://203.0.113.20:8197/")
        self.assertEqual(tray.panel_url("fe80::1", 8197), "http://[fe80::1]:8197/")

    def test_wanted_reads_flag_or_environment(self):
        self.assertFalse(tray.wanted(False, {}))
        self.assertTrue(tray.wanted(True, {}))
        self.assertTrue(tray.wanted(False, {"AGENT_BRIDGE_TRAY": "1"}))
        self.assertTrue(tray.wanted(False, {"AGENT_BRIDGE_TRAY": " 1 "}))
        self.assertFalse(tray.wanted(False, {"AGENT_BRIDGE_TRAY": "0"}))
        self.assertFalse(tray.wanted(False, {"AGENT_BRIDGE_TRAY": ""}))

    def test_unsupported_platform_and_command_routing(self):
        with patch.object(tray, "IS_WINDOWS", False):
            self.assertFalse(tray.supported())
            icon = tray.TrayIcon("http://127.0.0.1:8196/")
            self.assertFalse(icon.start())
            icon.stop()

        calls, opened, exited = [], threading.Event(), threading.Event()
        icon = tray.TrayIcon(
            "http://127.0.0.1:8196/", root_dir=ROOT,
            opener=lambda target: (calls.append(target), opened.set()),
            on_exit=lambda: (calls.append("exit"), exited.set()),
        )
        self.assertEqual(icon.MENU_OPEN, "打开 MIMI Studio 面板")
        self.assertEqual(icon.title, "MIMI Studio")
        self.assertEqual(tray.TrayIcon(icon.url, title="Bridge Studio").title, icon.title)
        self.assertEqual(tray.TrayIcon(icon.url, title="自定义").title, "自定义")
        self.assertIn("退出后台服务", icon.MENU_EXIT)
        self.assertFalse(icon._handle_command(999))
        self.assertFalse(icon._handle_command(tray.ID_PAUSE))
        self.assertTrue(icon._handle_command(tray.ID_OPEN_PANEL))
        self.assertTrue(opened.wait(2))
        opened.clear()
        self.assertTrue(icon._handle_command(tray.ID_OPEN_FOLDER))
        self.assertTrue(opened.wait(2))
        self.assertTrue(icon._handle_command(tray.ID_EXIT))
        self.assertTrue(exited.wait(2))
        self.assertEqual(calls[:2], ["http://127.0.0.1:8196/", str(ROOT)])
        self.assertIn("exit", calls)

    def test_windows_struct_layout_loads(self):
        if not tray.IS_WINDOWS:
            return
        api = tray._load_windows_api()
        nid = api["NOTIFYICONDATAW"]()
        self.assertEqual(nid.uID, 0)
        self.assertGreaterEqual(api["ctypes"].sizeof(api["NOTIFYICONDATAW"]), 900)

    def test_retry_and_explorer_restart_are_silent(self):
        class FakeNid:
            pass

        class FakeShell:
            def __init__(self):
                self.ops = []

            def Shell_NotifyIconW(self, op, _ptr):
                self.ops.append(op)
                self.flags = getattr(self, "flags", []) + [_ptr.uFlags]
                self.last = vars(_ptr)
                return self.ops[0] != tray.NIM_ADD or len(self.ops) > 1

        shell = FakeShell()
        icon = tray.TrayIcon("http://127.0.0.1:8196/")
        icon._api = {"NOTIFYICONDATAW": FakeNid, "shell32": shell,
                     "ctypes": types.SimpleNamespace(sizeof=lambda _cls: 1, byref=lambda x: x)}
        icon._hwnd = 1
        self.assertFalse(icon._notify(1))
        self.assertFalse(icon._icon_added)
        self.assertTrue(icon._notify(1))
        self.assertTrue(icon._notify(1))
        icon._icon_added = False  # Explorer restarted
        self.assertTrue(icon._notify(1))
        self.assertEqual(shell.ops, [tray.NIM_ADD, tray.NIM_ADD, tray.NIM_MODIFY, tray.NIM_ADD])
        self.assertEqual(shell.flags, [tray.NIF_MESSAGE | tray.NIF_ICON] * 4)
        for key in ('szInfo', 'szInfoTitle', 'szTip'):
            self.assertNotIn(key, shell.last)

    def test_background_host_and_launcher_request_tray(self):
        host_src = (ROOT / "companions" / "desktop" / "desktop_host.py").read_text(encoding="utf-8")
        flags = [line for line in host_src.splitlines() if "AGENT_BRIDGE_TRAY" in line]
        self.assertEqual(flags, ["    os.environ['AGENT_BRIDGE_TRAY'] = '1'"])
        self.assertIn("tray.configure_desktop(", host_src)
        import launch
        with tempfile.TemporaryDirectory() as tmp:
            log_dir = Path(tmp)
            with patch.object(launch.config, "state_dir", return_value=log_dir), \
                 patch.object(launch.subprocess, "Popen") as popen:
                log_path = launch.start_server(8197)
            self.assertTrue(log_path.is_file())
            args, kwargs = popen.call_args
            self.assertIn("web", args[0])
            self.assertEqual(args[0][args[0].index("--port") + 1], "8197")
            self.assertEqual(kwargs["env"]["AGENT_BRIDGE_TRAY"], "1")
            self.assertTrue(kwargs["creationflags"])


class TrayDesktopTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.preference = self.root / ".state" / "desktop" / "close-action"
        self.activate = Mock()
        self.exit_window = Mock(return_value=False)
        self.shutdown = Mock()
        self.browser = Mock()
        tray.configure_desktop(self.activate, self.exit_window)
        self.addCleanup(tray.configure_desktop, None, None)
        self.icon = tray.TrayIcon("http://127.0.0.1:48123/", root_dir=self.root,
                                  on_exit=self.shutdown, opener=self.browser)
        self.user32 = Mock()
        self.user32.CreatePopupMenu.side_effect = [100, 101] * 10
        self.user32.TrackPopupMenu.return_value = 0
        self.user32.MessageBoxW.return_value = 7  # IDNO
        self.icon._hwnd = 1
        self.icon._api = {
            "user32": self.user32,
            "ctypes": types.SimpleNamespace(byref=lambda obj: obj),
            "wintypes": types.SimpleNamespace(POINT=lambda: types.SimpleNamespace(x=10, y=10)),
        }
        self.batch = Mock()
        counts = dict(active=3, paused=1, remaining=17, receipt_unknown=2)
        self.batch.tray_summary.return_value = counts
        self.batch.tray_pause.return_value = dict(counts, paused=3)
        self.batch.tray_resume.return_value = dict(counts, paused=0)
        service = patch.object(services, "batch", self.batch, create=True)
        service.start()
        self.addCleanup(service.stop)

    def _finish(self):
        self.icon._worker.join(2)
        self.assertFalse(self.icon._worker.is_alive())

    def _command(self, command):
        self.assertTrue(self.icon._handle_command(command))
        self._finish()

    def _menu(self, command=0):
        self.icon._last_menu = -10
        self.user32.AppendMenuW.reset_mock()
        self.user32.TrackPopupMenu.return_value = command
        self.icon._wndproc(1, tray.WM_TRAY, 1, tray.WM_RBUTTONUP)
        return [call.args for call in self.user32.AppendMenuW.call_args_list]

    def test_host_activation_and_fresh_progress_only_on_selection(self):
        self.icon._wndproc(1, tray.WM_TRAY, 1, tray.WM_LBUTTONUP)
        self._finish()
        self.activate.assert_called_once_with()
        self.browser.assert_not_called()
        menu = self._menu()
        self.assertIn((100, tray.MF_STRING, tray.ID_SUMMARY, "查看任务进度"), menu)
        self.assertIn((100, tray.MF_STRING, tray.ID_PAUSE, "暂停后续派发"), menu)
        self.assertIn((100, tray.MF_STRING, tray.ID_RESUME, "恢复派发"), menu)
        self.icon._wndproc(1, 0x0111, tray.ID_PAUSE, 0)  # unsolicited WM_COMMAND
        self.assertFalse(self.batch.method_calls)
        self._menu(tray.ID_SUMMARY)
        self._finish()
        text = self.user32.MessageBoxW.call_args.args[1]
        for expected in ("未结束批次 3", "暂停 1", "剩余 17", "回执待核对 2"):
            self.assertIn(expected, text)
        self._command(tray.ID_PAUSE)
        self.assertIn("暂停 3", self.user32.MessageBoxW.call_args.args[1])
        self._command(tray.ID_RESUME)
        self.assertIn("暂停 0", self.user32.MessageBoxW.call_args.args[1])
        self.batch.tray_summary.assert_called_once_with()
        self.batch.tray_pause.assert_called_once_with()
        self.batch.tray_resume.assert_called_once_with()

    def test_pending_action_rejects_duplicates_and_recovers_after_error(self):
        started, release = threading.Event(), threading.Event()

        def pause():
            started.set()
            release.wait(2)
            raise OSError("private batch details")

        self.batch.tray_pause.side_effect = pause
        try:
            self.assertTrue(self.icon._handle_command(tray.ID_PAUSE))
            self.assertTrue(started.wait(1))
            self.assertFalse(self.icon._handle_command(tray.ID_PAUSE))
            self.assertFalse(self.icon._handle_command(tray.ID_EXIT))
            self.assertEqual(self._menu()[0][1], tray.MF_GRAYED)
        finally:
            release.set()
            self._finish()
        self.batch.tray_pause.assert_called_once_with()
        text = self.user32.MessageBoxW.call_args.args[1]
        self.assertIn("暂停后续派发失败", text)
        self.assertNotIn("private", text)
        self._command(tray.ID_SUMMARY)
        self.batch.tray_summary.assert_called_once_with()

    def test_close_actions_round_trip_atomic_replace_and_reset(self):
        menu = self._menu()
        self.assertIn((100, tray.MF_POPUP, 101, "关闭主窗口时"), menu)
        self.assertFalse(self.preference.exists())
        choices = {value: command for command, (value, _) in tray._CLOSE_COMMANDS.items()}
        self.assertEqual([row[2] for row in menu if row[1] == tray.MF_CHECKED], [choices["ask"]])
        for choice in ("tray", "background", "exit", "smart", "ask"):
            self._command(choices[choice])
            self.assertEqual(self.preference.read_bytes(), choice.encode("ascii"))
            checked = [row[2] for row in self._menu() if row[1] == tray.MF_CHECKED]
            self.assertEqual(checked, [choices[choice]])
        with patch.object(os, "replace", side_effect=PermissionError("private path")):
            self._command(choices["exit"])
        self.assertEqual(self.preference.read_bytes(), b"ask")
        self.assertEqual(list(self.preference.parent.iterdir()), [self.preference])
        self.assertIn("保存关窗设置失败", self.user32.MessageBoxW.call_args.args[1])
        self.assertNotIn("private", self.icon.error)
        self.preference.write_bytes(b"\xff")
        self.assertFalse(any(row[1] == tray.MF_CHECKED for row in self._menu()))
        self._command(choices["ask"])
        self.assertEqual(self.preference.read_bytes(), b"ask")
        self.shutdown.assert_not_called()

    def test_exit_defers_to_window_and_retains_service_on_host_failure(self):
        self.exit_window.side_effect = [True, OSError("private pipe")]
        self._command(tray.ID_EXIT)
        self.user32.MessageBoxW.assert_not_called()
        self._command(tray.ID_EXIT)
        self.assertIn("退出后台服务失败", self.user32.MessageBoxW.call_args.args[1])
        self.assertNotIn("private", self.icon.error)
        self.batch.tray_summary.assert_not_called()
        self.shutdown.assert_not_called()

    def test_exit_cancel_and_window_reopened_during_confirmation(self):
        self._command(tray.ID_EXIT)
        self.exit_window.assert_called_once_with()
        _, text, _, flags = self.user32.MessageBoxW.call_args.args
        for expected in ("剩余 17", "回执待核对 2", "停止后续派发", "不会取消已提交的上游任务"):
            self.assertIn(expected, text)
        self.assertTrue(flags & tray.MB_DEFBUTTON2)
        self.user32.MessageBoxW.return_value = tray.IDYES
        self.exit_window.side_effect = [False, True]
        self._command(tray.ID_EXIT)
        self.assertEqual(self.exit_window.call_count, 3)
        self.shutdown.assert_not_called()

    def test_no_window_exit_requires_confirmation_and_serializes_repeated_clicks(self):
        repeated = []

        def confirm(*_):
            repeated.append(self.icon._handle_command(tray.ID_EXIT))
            repeated.append(self.icon._handle_command(tray.ID_OPEN_PANEL))
            return tray.IDYES

        self.user32.MessageBoxW.side_effect = confirm
        self._command(tray.ID_EXIT)
        self.assertEqual(repeated, [False, False])
        self.assertEqual(self.exit_window.call_count, 2)
        self.assertEqual(self.user32.MessageBoxW.call_count, 1)
        self.shutdown.assert_called_once_with()
        self.activate.assert_not_called()

    def test_explicit_exit_with_unavailable_progress_still_requires_recheck(self):
        self.batch.tray_summary.side_effect = OSError("private database")
        self.user32.MessageBoxW.side_effect = [0, tray.IDYES]
        self._command(tray.ID_EXIT)
        self.shutdown.assert_not_called()
        self._command(tray.ID_EXIT)
        text = self.user32.MessageBoxW.call_args.args[1]
        self.assertIn("无法核实任务进度", text)
        self.assertIn("停止后续派发", text)
        self.assertNotIn("private", text)
        self.assertEqual(self.exit_window.call_count, 3)
        self.shutdown.assert_called_once_with()
        self.assertFalse(self.icon._handle_command(tray.ID_EXIT))


class TrayServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import server
        cls.server = server

    def _run(self, *, tray_flag, env_value):
        server = self.server
        created = []

        class FakeServer:
            server_address = ("127.0.0.1", 48123)

            def __init__(self):
                self.shutdown_called = False

            def serve_forever(self):
                raise KeyboardInterrupt

            def shutdown(self):
                self.shutdown_called = True

        fake_http = FakeServer()

        class FakeTray:
            def __init__(self, url, **kwargs):
                self.url, self.kwargs, self.stopped = url, kwargs, False
                created.append(self)

            def start(self):
                return True

            def stop(self):
                self.stopped = True

        env = {"AGENT_BRIDGE_TRAY": env_value or "", "AGENT_BRIDGE_OPEN": ""}
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, env):
            with patch.object(server.config, "load",
                              return_value={"_root": str(ROOT), "local_auto_login": True}), \
                 patch.object(server.config, "_data_root", Path(tmp)), \
                 patch.object(server.config, "ensure_migrated"), \
                 patch.object(server.queue_memory, "start"), \
                 patch.object(server.plugins, "discover", return_value=[]), \
                 patch.object(server.plugins, "all_routes", return_value=[]), \
                 patch.object(server, "ensure_auth", return_value={"fixture": "admin"}), \
                 patch.object(server, "BoundedThreadingHTTPServer", return_value=fake_http), \
                 patch.object(server, "lan_ip", return_value="127.0.0.1"), \
                 patch.object(server.update, "start_check"), \
                 patch.object(server.tray_mod, "supported", return_value=True), \
                 patch.object(server.tray_mod, "TrayIcon", FakeTray):
                rc = server.main(tray=tray_flag)
        return rc, created, fake_http

    def test_background_flag_creates_and_stops_tray(self):
        rc, created, fake_http = self._run(tray_flag=True, env_value=None)
        self.assertEqual(rc, 0)
        self.assertEqual(len(created), 1)
        icon = created[0]
        self.assertEqual(icon.url, "http://127.0.0.1:48123/")
        self.assertEqual(icon.kwargs["root_dir"], ROOT)
        self.assertNotIn("tooltip", icon.kwargs)
        self.assertTrue(callable(icon.kwargs["on_exit"]))
        icon.kwargs["on_exit"]()
        self.assertTrue(fake_http.shutdown_called)
        self.assertTrue(icon.stopped)

    def test_environment_flag_creates_tray(self):
        rc, created, _ = self._run(tray_flag=False, env_value="1")
        self.assertEqual(rc, 0)
        self.assertEqual(len(created), 1)

    def test_tray_is_absent_when_not_requested(self):
        for env in (None, "0"):
            with self.subTest(env=env):
                rc, created, _ = self._run(tray_flag=False, env_value=env)
                self.assertEqual(rc, 0)
                self.assertEqual(created, [])


if __name__ == "__main__":
    unittest.main()
