"""Local lifecycle for the Windows companion. No HTTP management endpoint."""
from __future__ import annotations

import _thread
import _winapi as win
import ctypes as ct
from ctypes import wintypes as wt
import os
from pathlib import Path
import re
import sys
import mmap
import uuid
from contextlib import ExitStack
import threading


_kernel = ct.WinDLL('kernel32', use_last_error=True)
_security = ct.WinDLL('advapi32', use_last_error=True)
_kernel.LocalFree.argtypes = [wt.HLOCAL]
_kernel.LocalFree.restype = wt.HLOCAL
_kernel.DisconnectNamedPipe.argtypes = [wt.HANDLE]
_kernel.OpenEventW.argtypes = [wt.DWORD, wt.BOOL, wt.LPCWSTR]
_kernel.OpenEventW.restype = wt.HANDLE
_kernel.GetProcessTimes.argtypes = [wt.HANDLE] + [ct.POINTER(wt.FILETIME)] * 4
_security.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
    wt.LPCWSTR, wt.DWORD, ct.POINTER(wt.LPVOID), ct.POINTER(wt.DWORD)]
_security.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wt.BOOL


_kernel.GetNamedPipeClientProcessId.argtypes = [wt.HANDLE, ct.POINTER(wt.DWORD)]
_kernel.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ct.POINTER(wt.DWORD)]


class _Attributes(ct.Structure):
    _fields_ = [('length', wt.DWORD), ('descriptor', wt.LPVOID), ('inherit', wt.BOOL)]


def _created() -> int:
    times = [wt.FILETIME() for _ in range(4)]
    if not _kernel.GetProcessTimes(win.GetCurrentProcess(), *map(ct.byref, times)):
        raise ct.WinError(ct.get_last_error())
    return (times[0].dwHighDateTime << 32) | times[0].dwLowDateTime


def _pipe(name: str, sid: str) -> int:
    # The SID comes from the launcher on the private bootstrap stream, never from a peer.
    sd = wt.LPVOID()
    if not _security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            f'D:P(A;;GA;;;{sid})', 1, ct.byref(sd), None):
        raise ct.WinError(ct.get_last_error())
    try:
        attrs = _Attributes(ct.sizeof(_Attributes), sd, False)
        return win.CreateNamedPipe(
            '\\\\.\\pipe\\' + name,
            win.PIPE_ACCESS_DUPLEX | win.FILE_FLAG_FIRST_PIPE_INSTANCE | win.FILE_FLAG_OVERLAPPED,
            win.PIPE_TYPE_MESSAGE | win.PIPE_READMODE_MESSAGE | 0x8,  # PIPE_REJECT_REMOTE_CLIENTS
            1, 1024, 1024, 1000, ct.addressof(attrs))
    finally:
        _kernel.LocalFree(sd)


def _complete(io: win.Overlapped, done: int, timeout: int = 3000) -> None:
    # Idle connect sleeps indefinitely; only connected clients have deadlines.
    if win.WaitForMultipleObjects([io.event, done], False, timeout) != 0:
        io.cancel()
    _, err = io.GetOverlappedResult(True)
    if err:
        raise ct.WinError(err)


def _read(pipe: int, done: int) -> bytes:
    io, _ = win.ReadFile(pipe, 256, True)
    _complete(io, done)
    return io.getbuffer()


def _control(pipe: int, identity: str, background: threading.Event, done: int) -> None:
    # Keep the first instance open across clients so nobody can race a re-create.
    while win.WaitForSingleObject(done, 0) != 0:
        try:
            try:
                _complete(win.ConnectNamedPipe(pipe, overlapped=True), done, win.INFINITE)
            except OSError as exc:
                if exc.winerror != win.ERROR_PIPE_CONNECTED:
                    raise
            request = _read(pipe, done)
            if not re.fullmatch(rb'HELLO [0-9a-f]{32}', request):
                continue
            nonce = request[6:]
            mode = 'background' if background.is_set() else 'desktop'
            reply = b'STUDIO ' + nonce + identity.format(mode).encode('ascii') + b'\n'
            io, _ = win.WriteFile(pipe, reply, True)
            _complete(io, done)
            # Keep the pipe connected until the peer consumes the reply or disconnects.
            command = _read(pipe, done)
            if command == b'DETACH ' + nonce and background.wait(1.5):
                # Only the private bootstrap stream can commit this transition.
                io, _ = win.WriteFile(pipe, b'DETACHED ' + nonce, True)
                _complete(io, done)
                _read(pipe, done)
            elif command == b'STOP ' + nonce and mode == 'background':
                _thread.interrupt_main()
                return
        except OSError:
            # A timed out or abandoned client must not disable later requests.
            pass
        finally:
            _kernel.DisconnectNamedPipe(pipe)


def _desktop_client(pipe, root):
    # A same-user ACL alone isn't proof of the desktop caller. Check the OS peer
    # *after* it sends its request, while it is still connected.
    pid = wt.DWORD()
    if not _kernel.GetNamedPipeClientProcessId(pipe, ct.byref(pid)) or not pid.value:
        return False
    handle = win.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
    try:
        image = ct.create_unicode_buffer(32768)
        size = wt.DWORD(len(image))
        if not _kernel.QueryFullProcessImageNameW(handle, 0, image, ct.byref(size)):
            return False
        expected = root / 'Bridge Studio.exe'
        return expected.resolve(strict=True) == expected and Path(image.value).resolve(strict=True) == expected
    finally:
        win.CloseHandle(handle)


def _drag_request(pipe, root, done):
    match = re.fullmatch(rb'COPY ([0-9a-f]{64}) ([0-9a-f]{32}) ([0-9a-f]{64})', _read(pipe, done))
    if not match or not _desktop_client(pipe, root):
        return
    # Use the running module (same session and gallery as HTTP); never import a second server.
    server = sys.modules.get('agentbridge_web')
    if server is None:
        return
    paths, confirm = server._claim_gallery_ticket(*(part.decode('ascii') for part in match.groups()))
    payload = '\n'.join(paths).encode('utf-8')
    if len(payload) > 512 * 1024 or any('\n' in path or '\r' in path for path in paths):
        return
    io, _ = win.WriteFile(pipe, len(payload).to_bytes(4, 'little') + payload, True)
    _complete(io, done)
    if _read(pipe, done) != b'LOCKED' or not confirm():
        return
    io, _ = win.WriteFile(pipe, b'OK', True)
    _complete(io, done)
    _read(pipe, done)  # keep the response alive until consumed


def _drag_loop(pipe, root, done):
    # Dedicated channel: even a slow local file check must not block HELLO/STOP.
    while win.WaitForSingleObject(done, 0) != 0:
        try:
            try:
                _complete(win.ConnectNamedPipe(pipe, overlapped=True), done, win.INFINITE)
            except OSError as exc:
                if exc.winerror != win.ERROR_PIPE_CONNECTED:
                    raise
            _drag_request(pipe, root, done)
        except Exception:
            pass  # fail closed; don't send or log exception text or paths
        finally:
            _kernel.DisconnectNamedPipe(pipe)


def _drag_service(name, sid, root, done):
    try:
        pipe = _pipe(name + '-gallery-copy', sid)
    except OSError:
        return  # optional feature; never prevent standalone background startup
    try:
        _drag_loop(pipe, root, done)
    finally:
        win.CloseHandle(pipe)


def _silence(*fds: int) -> None:
    with open(os.devnull, 'r+b', buffering=0) as null:
        for fd in fds:
            os.dup2(null.fileno(), fd, inheritable=False)


def _watch(fd: int, background: threading.Event) -> None:
    # EOF before a verified bind rolls back *either* launch. After commit the
    # independent service has no dependency on the short-lived WinExe.
    try:
        if os.read(fd, 1) == b'!':
            # The launcher must receive EOF immediately after --start returns;
            # the independent server keeps no caller console or pipe handle.
            _silence(0, 1, 2)
            background.set()
            return
    except OSError:
        pass
    _thread.interrupt_main()


def _open_event(key):
    # _winapi.OpenEventW also returns None for access denied and wrong object types.
    event = _kernel.OpenEventW(0x0002, False, key)  # EVENT_MODIFY_STATE
    if not event and (error := ct.get_last_error()) != 2:  # ERROR_FILE_NOT_FOUND
        raise ct.WinError(error)
    return event


def _activate_window(name):
    """Use Desktop.cs RequestActivation's per-instance handshake. Never start a new process."""
    prefix = 'Local\\' + name
    try:
        with ExitStack() as stack:
            wake = _open_event(prefix + '-activate')
            if not wake:
                return False
            stack.callback(win.CloseHandle, wake)
            gate = win.CreateMutexW(0, False, prefix + '-activation-gate')
            stack.callback(win.CloseHandle, gate)
            if win.WaitForSingleObject(gate, 5000) not in (win.WAIT_OBJECT_0, win.WAIT_ABANDONED_0):
                return False
            stack.callback(win.ReleaseMutex, gate)
            nonce = uuid.uuid4()
            reply = win.CreateEventW(0, False, False, prefix + '-ready-' + nonce.hex)
            stack.callback(win.CloseHandle, reply)
            with mmap.mmap(-1, 16, tagname=prefix + '-request') as slot:
                slot[:] = nonce.bytes_le  # Guid.ToByteArray()
                win.SetEvent(wake)
                return win.WaitForSingleObject(reply, 5000) == win.WAIT_OBJECT_0
    except OSError:
        return False


def _open_panel(name, root):
    if _activate_window(name):
        return
    wake = _open_event('Local\\' + name + '-activate')
    if wake:
        win.CloseHandle(wake)
        raise TimeoutError('Desktop activation failed')
    exe = root / 'Bridge Studio.exe'
    if exe.resolve(strict=True) != exe:
        raise OSError('Unexpected desktop executable')
    os.startfile(exe, cwd=root)


def _request_exit(name):
    # Only a confirmed absent window permits the tray to offer standalone shutdown.
    prefix = 'Local\\' + name
    with ExitStack() as stack:
        wake = _open_event(prefix + '-activate')
        if not wake:
            return False
        stack.callback(win.CloseHandle, wake)
        request = _open_event(prefix + '-exit-request')
        if not request:
            raise OSError('Desktop confirmation unavailable')
        stack.callback(win.CloseHandle, request)
        win.SetEvent(request)
        return True


def run() -> int:
    if not sys.stdin or sys.stdin.isatty() or not sys.stdout:
        return 2
    hello = re.fullmatch(rb'([0-9a-f]{32}) (BridgeStudio-[0-9A-F]{64}) (S-1-[0-9-]+) (desktop|background)',
                         sys.stdin.buffer.readline(384).strip())
    if not hello:
        return 2
    nonce, name, sid, mode = (item.decode('ascii') for item in hello.groups())
    root = Path(__file__).resolve().parents[1]
    os.chdir(root)
    os.environ.update(AGENT_BRIDGE_ROOT=str(root), AGENT_BRIDGE_HOME=str(root))
    os.environ.pop('AGENT_BRIDGE_OPEN', None)
    sys.path.insert(0, str(root / 'py'))
    _silence(2)
    from agentbridge import __version__, config, tray
    from agentbridge.cli import main
    from agentbridge.desktop_renderer import cpu_only
    from agentbridge.services import web

    try:
        port = int(config.load().get('web_port', 8196))
        if not 1 <= port <= 65535:
            raise ValueError
    except (TypeError, ValueError, OSError):
        print('CONFIG_ERROR', flush=True)
        return 2
    # Import a legacy instance preference before the desktop can observe a ready port.
    try:
        cpu_only()
    except OSError as exc:
        from agentbridge.services import applog
        applog.write('warning', 'desktop', '无法迁移桌面渲染设置', error=type(exc).__name__)
    try:
        pipe = _pipe(name, sid)
    except OSError:
        print('PIPE_ERROR', flush=True)
        return 4
    identity = f' {__version__} {os.getpid()} {_created()} {port} {{}} {name}'
    print('STUDIO ' + nonce + identity.format(mode), flush=True)
    if sys.stdin.buffer.readline(12).strip() != b'START':
        win.CloseHandle(pipe)
        return 2
    _silence(1)
    background = threading.Event()
    if mode == 'background':
        background.set()  # --start declares its mode immediately. EOF still rolls back an uncommitted bind.
    os.environ['AGENT_BRIDGE_TRAY'] = '1'
    done = win.CreateEventW(0, True, False, None)
    control = threading.Thread(target=_control, args=(pipe, identity, background, done), daemon=True)
    drag = threading.Thread(target=_drag_service, args=(name, sid, root, done), daemon=True)
    drag.start()
    control.start()
    try:
        def open_panel():
            _open_panel(name, root)

        def request_exit():
            return _request_exit(name)

        web.activate_desktop = lambda: _activate_window(name)
        web.request_desktop_exit = request_exit
        tray.configure_desktop(open_panel, request_exit)
        threading.Thread(target=_watch, args=(sys.stdin.fileno(), background), daemon=True).start()
        return main(['web', '--host', '127.0.0.1', '--port', str(port)])
    finally:
        tray.configure_desktop(None, None)
        web.activate_desktop = None
        web.request_desktop_exit = None
        win.SetEvent(done)
        control.join()
        drag.join(timeout=1)
        if not drag.is_alive():
            win.CloseHandle(done)
            win.CloseHandle(pipe)
        # 拖拽线程仍存活时不要关闭它还在使用的管道/事件句柄；进程退出后由系统回收。


if __name__ == '__main__':
    try:
        raise SystemExit(run())
    except KeyboardInterrupt:
        raise SystemExit(0)
