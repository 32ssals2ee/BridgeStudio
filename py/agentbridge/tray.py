"""Windows notification-area icon for a headless/background Studio server.

The desktop host registers window activation and exit callbacks before startup.
Standalone web servers open the panel in the default browser.
Standard library + Win32 via ctypes only; no new dependencies.
"""
from __future__ import annotations

import os
import sys
import tempfile
import threading
import time
import webbrowser
from contextlib import suppress
from pathlib import Path

IS_WINDOWS = sys.platform == "win32"

WM_CLOSE = 0x0010
WM_DESTROY = 0x0002
WM_TIMER = 0x0113
WM_NULL = 0x0000
RETRY_TIMER_ID = 1
WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
WM_CONTEXTMENU = 0x007B
WM_APP = 0x8000
WM_TRAY = WM_APP + 1
NIN_SELECT = 0x0400
NIN_KEYSELECT = 0x0401

NIM_ADD = 0x0000
NIM_MODIFY = 0x0001
NIM_DELETE = 0x0002
NIF_MESSAGE = 0x0001
NIF_ICON = 0x0002

MF_STRING = 0x0000
MF_GRAYED = 0x0001
MF_CHECKED = 0x0008
MF_POPUP = 0x0010
MF_SEPARATOR = 0x0800
TPM_RIGHTBUTTON = 0x0002
TPM_BOTTOMALIGN = 0x0020
TPM_NONOTIFY = 0x0080
TPM_RETURNCMD = 0x0100
IDI_APPLICATION = 32512
MB_YESNO = 0x0004
MB_ICONERROR = 0x0010
MB_ICONWARNING = 0x0030
MB_ICONINFORMATION = 0x0040
MB_DEFBUTTON2 = 0x0100
MB_SETFOREGROUND = 0x10000
IDYES = 6

ID_OPEN_PANEL = 1
ID_OPEN_FOLDER = 2
ID_EXIT = 3
ID_SUMMARY = 4
ID_PAUSE = 5
ID_RESUME = 6

_BATCH_COMMANDS = {
    ID_SUMMARY: "查看任务进度",
    ID_PAUSE: "暂停后续派发",
    ID_RESUME: "恢复派发",
}
_CLOSE_COMMANDS = {
    10: ("ask", "恢复询问（默认）"),
    11: ("tray", "挂起到托盘"),
    12: ("background", "释放界面，进入纯后台"),
    13: ("exit", "完全退出"),
    14: ("smart", "智能判断（有任务时进入纯后台，空闲时退出）"),
}
_desktop_callbacks = (None, None)

_PRODUCT = "MIMI Studio"
_MENU_OPEN = f"打开 {_PRODUCT} 面板"
_MENU_FOLDER = "打开程序所在目录"
_MENU_EXIT = "退出后台服务"


def configure_desktop(open_panel, request_exit) -> None:
    """Bind the host's window callbacks before web.server creates its single icon."""
    global _desktop_callbacks
    _desktop_callbacks = (open_panel, request_exit)


def _save_preference(path: Path, choice: str) -> None:
    # The desktop also writes this file. Readers must see one complete ASCII value.
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix="close-action.", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(choice.encode("ascii"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    except BaseException:
        with suppress(OSError):
            os.unlink(tmp)
        raise


def _batch_progress(command: int) -> str:
    from agentbridge.services import batch

    if command == ID_PAUSE:
        counts = batch.tray_pause()
    elif command == ID_RESUME:
        counts = batch.tray_resume()
    else:
        counts = batch.tray_summary()
    return (f"未结束批次 {counts['active']:d}，其中暂停 {counts['paused']:d}。\n"
            f"剩余 {counts['remaining']:d} 项，回执待核对 {counts['receipt_unknown']:d} 项。")


def supported() -> bool:
    return IS_WINDOWS


def wanted(flag: bool = False, environ: dict | None = None) -> bool:
    env = os.environ if environ is None else environ
    return bool(flag) or str(env.get("AGENT_BRIDGE_TRAY", "")).strip() == "1"


def panel_url(host: str | None, port: int) -> str:
    """Browser URL that reaches a panel bound to host/port from this machine."""
    raw = str(host or "").strip().lower()
    if raw in ("", "0.0.0.0", "::", "localhost", "127.0.0.1"):
        raw = "127.0.0.1"
    elif raw == "::1":
        raw = "[::1]"
    elif ":" in raw and not raw.startswith("["):
        raw = "[" + raw + "]"
    return f"http://{raw}:{int(port)}/"


def _load_windows_api():
    import ctypes
    from ctypes import wintypes

    LRESULT = ctypes.c_ssize_t
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    shell32 = ctypes.WinDLL("shell32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

    class GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    class NOTIFYICONDATAW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("hWnd", wintypes.HWND),
            ("uID", wintypes.UINT),
            ("uFlags", wintypes.UINT),
            ("uCallbackMessage", wintypes.UINT),
            ("hIcon", wintypes.HICON),
            ("szTip", wintypes.WCHAR * 128),
            ("dwState", wintypes.DWORD),
            ("dwStateMask", wintypes.DWORD),
            ("szInfo", wintypes.WCHAR * 256),
            ("uTimeout", wintypes.UINT),
            ("szInfoTitle", wintypes.WCHAR * 64),
            ("dwInfoFlags", wintypes.DWORD),
            ("guidItem", GUID),
            ("hBalloonIcon", wintypes.HICON),
        ]

    user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.DefWindowProcW.restype = LRESULT
    user32.RegisterClassW.argtypes = [ctypes.c_void_p]
    user32.RegisterClassW.restype = wintypes.ATOM
    user32.UnregisterClassW.argtypes = [wintypes.LPCWSTR, wintypes.HINSTANCE]
    user32.UnregisterClassW.restype = wintypes.BOOL
    user32.CreateWindowExW.argtypes = [
        wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
        wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, ctypes.c_void_p,
    ]
    user32.CreateWindowExW.restype = wintypes.HWND
    user32.DestroyWindow.argtypes = [wintypes.HWND]
    user32.DestroyWindow.restype = wintypes.BOOL
    user32.GetMessageW.argtypes = [ctypes.c_void_p, wintypes.HWND, wintypes.UINT, wintypes.UINT]
    user32.GetMessageW.restype = wintypes.BOOL
    user32.TranslateMessage.argtypes = [ctypes.c_void_p]
    user32.TranslateMessage.restype = wintypes.BOOL
    user32.DispatchMessageW.argtypes = [ctypes.c_void_p]
    user32.DispatchMessageW.restype = LRESULT
    user32.PostQuitMessage.argtypes = [ctypes.c_int]
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.PostMessageW.restype = wintypes.BOOL
    user32.SetTimer.argtypes = [wintypes.HWND, ctypes.c_size_t, wintypes.UINT, ctypes.c_void_p]
    user32.SetTimer.restype = ctypes.c_size_t
    user32.KillTimer.argtypes = [wintypes.HWND, ctypes.c_size_t]
    user32.KillTimer.restype = wintypes.BOOL
    user32.LoadIconW.argtypes = [wintypes.HINSTANCE, ctypes.c_void_p]
    user32.LoadIconW.restype = wintypes.HICON
    user32.DestroyIcon.argtypes = [wintypes.HICON]
    user32.DestroyIcon.restype = wintypes.BOOL
    user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
    user32.GetCursorPos.restype = wintypes.BOOL
    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.SetForegroundWindow.restype = wintypes.BOOL
    user32.CreatePopupMenu.argtypes = []
    user32.CreatePopupMenu.restype = wintypes.HMENU
    user32.AppendMenuW.argtypes = [wintypes.HMENU, wintypes.UINT, ctypes.c_size_t, wintypes.LPCWSTR]
    user32.AppendMenuW.restype = wintypes.BOOL
    user32.SetMenuDefaultItem.argtypes = [wintypes.HMENU, wintypes.UINT, wintypes.UINT]
    user32.SetMenuDefaultItem.restype = wintypes.BOOL
    user32.TrackPopupMenu.argtypes = [
        wintypes.HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int,
        ctypes.c_int, wintypes.HWND, ctypes.c_void_p,
    ]
    user32.TrackPopupMenu.restype = ctypes.c_int
    user32.DestroyMenu.argtypes = [wintypes.HMENU]
    user32.DestroyMenu.restype = wintypes.BOOL
    user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
    user32.RegisterWindowMessageW.restype = wintypes.UINT
    user32.MessageBoxW.argtypes = [wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT]
    user32.MessageBoxW.restype = ctypes.c_int

    shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
    shell32.Shell_NotifyIconW.restype = wintypes.BOOL
    shell32.ExtractIconExW.argtypes = [
        wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(wintypes.HICON),
        ctypes.POINTER(wintypes.HICON), wintypes.UINT,
    ]
    shell32.ExtractIconExW.restype = wintypes.UINT

    kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
    kernel32.GetModuleHandleW.restype = wintypes.HANDLE

    return {
        "ctypes": ctypes, "wintypes": wintypes, "user32": user32, "shell32": shell32,
        "kernel32": kernel32, "WNDPROC": WNDPROC, "NOTIFYICONDATAW": NOTIFYICONDATAW,
    }


class TrayIcon:
    """Notification-area icon backed by a small hidden Win32 window and message loop."""

    MENU_OPEN = _MENU_OPEN
    MENU_FOLDER = _MENU_FOLDER
    MENU_EXIT = _MENU_EXIT

    def __init__(self, url: str, *, title: str = _PRODUCT,
                 root_dir: str | Path | None = None,
                 on_exit=None, opener=None):
        self.url = str(url)
        # Older web hosts pass the previous default explicitly.
        self.title = _PRODUCT if title == "Bridge Studio" else str(title)
        self.root_dir = Path(root_dir) if root_dir else None
        self.on_exit = on_exit
        self._desktop_open, self._desktop_exit = _desktop_callbacks
        self._preference = None
        if self._desktop_open and self.root_dir:
            self._preference = self.root_dir / ".state" / "desktop" / "close-action"
        self._worker: threading.Thread | None = None
        self._exiting = False
        self._opener = opener or self._default_open
        self._ready = threading.Event()
        self._thread: threading.Thread | None = None
        self._api = None
        self._wndproc_cb = None
        self._class_name = ""
        self._hwnd = None
        self._hicon = None
        self._owned_icon = False
        self._hinst = None
        self._taskbar_created = 0
        self._icon_added = False
        self._last_open = -10.0
        self._last_menu = -10.0
        self._stopping = False
        self.ok = False
        self.error = ""

    def start(self, timeout: float = 3.0) -> bool:
        if not supported() or self._thread is not None:
            return self.ok
        self._thread = threading.Thread(target=self._run, name="bridge-tray", daemon=True)
        self._thread.start()
        if not self._ready.wait(timeout):
            self.stop(0.5)
            return False
        return self.ok

    def stop(self, timeout: float = 2.0) -> None:
        self._stopping = True
        hwnd = self._hwnd
        api = self._api
        if hwnd and api is not None:
            try:
                api["user32"].PostMessageW(hwnd, WM_CLOSE, 0, 0)
            except Exception:
                pass
        thread = self._thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout)

    @staticmethod
    def _default_open(target: str) -> None:
        if os.name == "nt":
            os.startfile(target)  # type: ignore[attr-defined]
        elif not webbrowser.open(target):
            raise OSError("browser unavailable")

    def open_panel(self) -> None:
        if self._desktop_open is not None:
            self._desktop_open()
        else:
            self._opener(self.url)

    def open_folder(self) -> None:
        if self.root_dir is not None:
            self._opener(str(self.root_dir))

    def _message(self, text: str, flags: int) -> int:
        if self._stopping or not self._hwnd:
            return 0
        result = self._api["user32"].MessageBoxW(self._hwnd, text, self.title, flags | MB_SETFOREGROUND)
        if not result:
            self.error = "MessageBoxW failed"
        return result

    def request_exit(self) -> None:
        if self.on_exit is None or self._exiting:
            return
        if self._desktop_exit is not None:
            # Only an explicit "no window" lets the tray confirm shutdown itself.
            if self._desktop_exit() is not False:
                return
            try:
                progress = _batch_progress(ID_SUMMARY)
            except Exception as exc:
                self.error = f"读取任务进度失败（{type(exc).__name__}）"
                progress = "无法核实任务进度，可能仍有未完成任务。"
            prompt = (f"{progress}\n\n退出会停止后续派发，不会取消已提交的上游任务。"
                      "\n确定退出后台服务吗？")
            if self._message(prompt, MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2) != IDYES:
                return
            # A window may have reopened while the confirmation was displayed.
            if self._stopping or self._desktop_exit() is not False:
                return
        self.on_exit()
        self._exiting = True

    def _run_command(self, label, action) -> None:
        try:
            action()
        except Exception as exc:
            # Host callbacks may contain private paths or upstream errors.
            self.error = f"{label}失败（{type(exc).__name__}）。请重试。"
            self._message(self.error, MB_ICONERROR)

    def _notify(self, icon_id: int) -> bool:
        api = self._api
        if not api or not self._hwnd:
            return False
        nid_class = api["NOTIFYICONDATAW"]
        shell32 = api["shell32"]
        nid = nid_class()
        nid.cbSize = api["ctypes"].sizeof(nid_class)
        nid.hWnd = self._hwnd
        nid.uID = icon_id
        nid.uFlags = NIF_MESSAGE | NIF_ICON
        nid.uCallbackMessage = WM_TRAY
        nid.hIcon = self._hicon
        ok = bool(shell32.Shell_NotifyIconW(NIM_ADD if not self._icon_added else NIM_MODIFY,
                                            api["ctypes"].byref(nid)))
        if not ok:
            self._icon_added = False
            return False
        self._icon_added = True
        return True

    def _remove_icon(self) -> None:
        api = self._api
        if not (api and self._hwnd and self._icon_added):
            return
        try:
            nid = api["NOTIFYICONDATAW"]()
            nid.cbSize = api["ctypes"].sizeof(api["NOTIFYICONDATAW"])
            nid.hWnd = self._hwnd
            nid.uID = 1
            api["shell32"].Shell_NotifyIconW(NIM_DELETE, api["ctypes"].byref(nid))
        except Exception:
            pass
        self._icon_added = False

    def _add_preferences(self, user32, menu) -> None:
        submenu = user32.CreatePopupMenu()
        if not submenu:
            self.error = "无法创建关窗设置菜单"
            return
        label = "关闭主窗口时"
        try:
            with self._preference.open("rb") as stream:
                selected = stream.read(32).decode("ascii").strip()
        except FileNotFoundError:
            selected = "ask"
        except (OSError, UnicodeError) as exc:
            self.error = f"读取关窗设置失败（{type(exc).__name__}）"
            selected = None
        if selected not in {value for value, _ in _CLOSE_COMMANDS.values()}:
            label += "（设置不可用，请重新选择）"
        if not user32.AppendMenuW(menu, MF_POPUP, submenu, label):
            user32.DestroyMenu(submenu)
            self.error = "无法添加关窗设置菜单"
            return
        # DestroyMenu on the parent releases the attached submenu too.
        for command, (value, text) in _CLOSE_COMMANDS.items():
            flags = MF_CHECKED if selected == value else MF_STRING
            user32.AppendMenuW(submenu, flags, command, text)

    def _busy(self) -> bool:
        return self._exiting or (self._worker is not None and self._worker.is_alive())

    def _show_menu(self) -> None:
        api = self._api
        if not api or not self._hwnd:
            return
        now = time.monotonic()
        if now - self._last_menu < 0.3:
            return
        self._last_menu = now
        user32 = api["user32"]
        menu = user32.CreatePopupMenu()
        if not menu:
            return
        try:
            if self._desktop_open and self._busy():
                user32.AppendMenuW(menu, MF_GRAYED, 0, "正在处理托盘操作…")
            else:
                self._add_commands(user32, menu)
            point = api["wintypes"].POINT()
            user32.GetCursorPos(api["ctypes"].byref(point))
            user32.SetForegroundWindow(self._hwnd)
            # Dispatch only an actual menu selection, never an unsolicited WM_COMMAND.
            flags = TPM_RIGHTBUTTON | TPM_BOTTOMALIGN | TPM_NONOTIFY | TPM_RETURNCMD
            command = user32.TrackPopupMenu(menu, flags, point.x, point.y, 0, self._hwnd, None)
            user32.PostMessageW(self._hwnd, WM_NULL, 0, 0)
        finally:
            user32.DestroyMenu(menu)
        if command:
            self._handle_command(command)

    def _add_commands(self, user32, menu) -> None:
        user32.AppendMenuW(menu, MF_STRING, ID_OPEN_PANEL, self.MENU_OPEN)
        if self.root_dir is not None:
            user32.AppendMenuW(menu, MF_STRING, ID_OPEN_FOLDER, self.MENU_FOLDER)
        if self._desktop_open:
            user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
            for command, label in _BATCH_COMMANDS.items():
                user32.AppendMenuW(menu, MF_STRING, command, label)
            if self._preference:
                user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
                self._add_preferences(user32, menu)
        if self.on_exit is not None:
            user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
            user32.AppendMenuW(menu, MF_STRING, ID_EXIT, self.MENU_EXIT)
        user32.SetMenuDefaultItem(menu, ID_OPEN_PANEL, 0)

    def _handle_command(self, command: int) -> bool:
        if self._stopping or (self._desktop_open and self._busy()):
            return False
        if command == ID_OPEN_PANEL:
            now = time.monotonic()
            if now - self._last_open < 0.8:
                return True
            self._last_open = now
            label, action = self.MENU_OPEN, self.open_panel
        elif command == ID_OPEN_FOLDER:
            label, action = self.MENU_FOLDER, self.open_folder
        elif command == ID_EXIT:
            label, action = self.MENU_EXIT, self.request_exit
        elif self._desktop_open and command in _BATCH_COMMANDS:
            label = _BATCH_COMMANDS[command]

            def action():
                self._message(f"{label}\n\n{_batch_progress(command)}", MB_ICONINFORMATION)
        elif self._preference and command in _CLOSE_COMMANDS:
            label = "保存关窗设置"

            def action():
                _save_preference(self._preference, _CLOSE_COMMANDS[command][0])
        else:
            return False
        # Only the hidden window thread dispatches commands. Keep it responsive
        # while storage, desktop activation, confirmation or shutdown is pending.
        self._worker = threading.Thread(target=self._run_command, args=(label, action),
                                        name="bridge-tray-command", daemon=True)
        self._worker.start()
        return True

    def _wndproc(self, hwnd, message, wparam, lparam):
        api = self._api
        try:
            if message == WM_TRAY:
                event = int(lparam) & 0xFFFF
                if event in (WM_LBUTTONUP, WM_LBUTTONDBLCLK, NIN_SELECT, NIN_KEYSELECT):
                    self._handle_command(ID_OPEN_PANEL)
                elif event in (WM_RBUTTONUP, WM_CONTEXTMENU):
                    self._show_menu()
                return 0
            if message == WM_CLOSE:
                self._remove_icon()
                if hwnd:
                    api["user32"].DestroyWindow(hwnd)
                return 0
            elif message == WM_DESTROY:
                api["user32"].PostQuitMessage(0)
                return 0
            elif message == WM_TIMER:
                if wparam == RETRY_TIMER_ID and not self._icon_added:
                    if self._notify(1):
                        api["user32"].KillTimer(hwnd, RETRY_TIMER_ID)
                return 0
            elif self._taskbar_created and message == self._taskbar_created:
                self._icon_added = False
                if not self._notify(1):
                    api["user32"].SetTimer(hwnd, RETRY_TIMER_ID, 5000, None)
                return 0
        except Exception as exc:
            self.error = f"托盘消息处理失败（{type(exc).__name__}）"
        return api["user32"].DefWindowProcW(hwnd, message, wparam, lparam)

    def _run(self) -> None:
        api = None
        try:
            api = _load_windows_api()
            self._api = api
            ctypes = api["ctypes"]
            wintypes = api["wintypes"]
            user32 = api["user32"]
            shell32 = api["shell32"]
            hinst = api["kernel32"].GetModuleHandleW(None)
            self._hinst = hinst
            self._class_name = f"BridgeStudioTray_{os.getpid()}_{int(time.time() * 1000)}"

            class WNDCLASSW(ctypes.Structure):
                _fields_ = [
                    ("style", wintypes.UINT),
                    ("lpfnWndProc", api["WNDPROC"]),
                    ("cbClsExtra", ctypes.c_int),
                    ("cbWndExtra", ctypes.c_int),
                    ("hInstance", wintypes.HINSTANCE),
                    ("hIcon", wintypes.HICON),
                    ("hCursor", wintypes.HANDLE),
                    ("hbrBackground", wintypes.HANDLE),
                    ("lpszMenuName", wintypes.LPCWSTR),
                    ("lpszClassName", wintypes.LPCWSTR),
                ]

            self._wndproc_cb = api["WNDPROC"](self._wndproc)
            wc = WNDCLASSW()
            wc.lpfnWndProc = self._wndproc_cb
            wc.hInstance = hinst
            wc.lpszClassName = self._class_name
            if not user32.RegisterClassW(ctypes.byref(wc)):
                return
            hwnd = user32.CreateWindowExW(0, self._class_name, self.title, 0,
                                          0, 0, 0, 0, None, None, hinst, None)
            if not hwnd:
                return
            self._hwnd = hwnd

            exe = (self.root_dir / "Bridge Studio.exe") if self.root_dir else None
            if exe is not None and exe.is_file():
                small = wintypes.HICON()
                try:
                    extracted = shell32.ExtractIconExW(str(exe), 0, None, ctypes.byref(small), 1)
                except Exception:
                    extracted = 0
                if extracted and small.value:
                    self._hicon = small.value
                    self._owned_icon = True
            if not self._hicon:
                self._hicon = user32.LoadIconW(None, ctypes.c_void_p(IDI_APPLICATION))
            self._taskbar_created = int(user32.RegisterWindowMessageW("TaskbarCreated") or 0)
            if not self._notify(1):
                self.error = "Shell_NotifyIconW(NIM_ADD) failed"
                user32.SetTimer(hwnd, RETRY_TIMER_ID, 5000, None)
            else:
                self.error = ""
            self.ok = True
            self._ready.set()

            msg = wintypes.MSG()
            while not self._stopping:
                ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if ret <= 0:
                    break
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        except Exception as exc:
            self.ok = False
            self.error = f"{type(exc).__name__}: {exc}"
        finally:
            try:
                if api is not None:
                    self._remove_icon()
                    if self._hwnd:
                        api["user32"].DestroyWindow(self._hwnd)
                    if self._owned_icon and self._hicon:
                        try:
                            api["user32"].DestroyIcon(self._hicon)
                        except Exception:
                            pass
                    if self._class_name and self._hinst:
                        api["user32"].UnregisterClassW(self._class_name, self._hinst)
            except Exception:
                pass
            self._hwnd = None
            self._hicon = None
            self._ready.set()
