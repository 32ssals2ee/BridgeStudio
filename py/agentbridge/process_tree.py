"""Subprocess whose helpers are stopped with their parent."""
import os
from pathlib import Path
import signal
import subprocess
import sys


if os.name == 'nt':
    import ctypes
    from ctypes import wintypes

    _kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    _kernel.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
    _kernel.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    _kernel.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    _kernel.CloseHandle.argtypes = (wintypes.HANDLE,)


def _windows_launcher():
    # This one-byte gate lets the parent assign the job before the CLI can fork.
    # os.read is unbuffered, so the complete prompt stays in the CLI's stdin.
    if os.read(0, 1) != b'1':
        return 1
    return subprocess.call(sys.argv[1:], stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr,
                           creationflags=subprocess.CREATE_NO_WINDOW)


class ProcessTree(subprocess.Popen):
    def __init__(self, argv, *, own_helpers=False, **kwargs):
        self._job = None
        self._own_helpers = own_helpers
        if os.name == 'nt' and own_helpers:
            if kwargs.get('stdin') != subprocess.PIPE:
                raise ValueError('An owned process tree needs piped input')
            argv = [sys.executable, '-I', '-B', '-X', 'utf8', str(Path(__file__).resolve()), *argv]
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        else:
            kwargs["start_new_session"] = True
        super().__init__(argv, **kwargs)
        if os.name == 'nt' and own_helpers:
            try:
                self._job = _kernel.CreateJobObjectW(None, None)
                if not self._job or not _kernel.AssignProcessToJobObject(self._job, int(self._handle)):
                    raise ctypes.WinError(ctypes.get_last_error())
                self.stdin.write(b'1')
                self.stdin.flush()
            except OSError:
                super().terminate()
                self.__exit__(*sys.exc_info())
                raise

    def __exit__(self, *exc):
        try:
            if self._job:
                self.terminate()
        finally:
            if self._job:
                _kernel.CloseHandle(self._job)
                self._job = None
            super().__exit__(*exc)

    def terminate(self):
        # Child processes inherit both pipes. Killing only the parent leaves communicate() waiting for EOF.
        if self._job:
            if not _kernel.TerminateJobObject(self._job, 1):
                raise ctypes.WinError(ctypes.get_last_error())
            return
        if not self._own_helpers and self.poll() is not None:
            return
        if os.name == "nt":
            taskkill = Path(os.environ["SystemRoot"]) / "System32" / "taskkill.exe"
            try:
                subprocess.run([str(taskkill), "/T", "/F", "/PID", str(self.pid)], timeout=2,
                               creationflags=subprocess.CREATE_NO_WINDOW, capture_output=True)
            except (OSError, subprocess.TimeoutExpired):
                return super().terminate()
            if self.poll() is None:
                super().terminate()
        else:
            try:
                os.killpg(self.pid, signal.SIGKILL)
            except ProcessLookupError:
                self.poll()


if __name__ == '__main__' and os.name == 'nt':
    raise SystemExit(_windows_launcher())
