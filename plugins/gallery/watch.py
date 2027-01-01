"""Short-lived notification handles for the current local output directory only."""
import os
import re
import secrets
import threading
import time

from agentbridge import config, plugins
from agentbridge.output import CliError
from . import folders


class _WindowsChanges:
    def __init__(self, root, *, recursive=True):
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        first = kernel.FindFirstChangeNotificationW
        first.argtypes = (wintypes.LPCWSTR, wintypes.BOOL, wintypes.DWORD)
        first.restype = wintypes.HANDLE
        self.wait = kernel.WaitForSingleObject
        self.wait.argtypes = (wintypes.HANDLE, wintypes.DWORD)
        self.wait.restype = wintypes.DWORD
        self.rearm = kernel.FindNextChangeNotification
        self.rearm.argtypes = (wintypes.HANDLE,)
        self.release = kernel.FindCloseChangeNotification
        self.release.argtypes = (wintypes.HANDLE,)
        # Names (files and directories), size and last write, including descendants.
        self.handle = first(str(root), recursive, 0x01 | 0x02 | 0x04 | 0x08 | 0x10 | 0x100)
        if self.handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())

    def changed(self):
        # Rearming can immediately surface more changes from the same burst.
        # Bound the drain so a continuous writer cannot hold up another client.
        for count in range(8):
            status = self.wait(self.handle, 0)
            if status == 258:  # WAIT_TIMEOUT
                return count > 0
            if status != 0 or not self.rearm(self.handle):
                raise OSError('目录通知中断')
        return True

    def close(self):
        self.release(self.handle)


def _subscribe(root):
    if os.name == 'nt':
        try:
            return _WindowsChanges(root)
        except (AttributeError, OSError):
            pass
    return None


class IndexWatches:
    """One bounded, demand-driven directory lease shared by all list clients."""
    def __init__(self):
        self.lock = threading.Lock()
        self.owner = self.timer = self.key = None
        self.handles = {}
        self.deadline = 0
        self.retired = False

    def _close(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None
        for handle in self.handles.values():
            handle.close()
        self.handles.clear()
        if self.owner:
            self.owner.shutdown(wait=False)
            self.owner = None
        self.key = None

    def _expire(self):
        with self.lock:
            if self.timer is threading.current_thread():
                self._close()

    def release_unpublished(self):
        # Scans are serialized by folders._SCAN_LOCK. A key is assigned only
        # when finish has installed a complete, quiet watch set.
        with self.lock:
            if self.key is None:
                self._close()

    def retire(self):
        with self.lock:
            self.retired = True
            self._close()

    def _open(self, paths, recursive):
        for key, path in paths.items():
            self.handles[key] = _WindowsChanges(path, recursive=recursive)

    def begin(self, key, roots):
        # Arm a recursive barrier before enumerating. A write between the read
        # and installation of the per-directory watches must invalidate the lease.
        from concurrent.futures import ThreadPoolExecutor
        with self.lock:
            if self.retired or len(roots) > 256:
                return None, None
            dirty = None
            if self.key == key and time.monotonic() < self.deadline:
                try:
                    dirty = self.owner.submit(self._changes).result()
                except (OSError, AttributeError):
                    self._close()
            if dirty is None:
                self._close()
                self.owner = ThreadPoolExecutor(max_workers=1, thread_name_prefix='gallery-index-watch')
                try:
                    self.owner.submit(self._open, roots, True).result()
                except (OSError, AttributeError):
                    self._close()
                    return None, None
                self.deadline = time.monotonic() + 120
            self.key = None  # An interrupted scan cannot reuse consumed events.
            if self.timer:
                self.timer.cancel()
            self.timer = threading.Timer(60, self._expire)
            self.timer.daemon = True
            self.timer.start()
            return self.owner, dirty

    def _changes(self):
        return {key for key, handle in self.handles.items() if handle.changed()}

    def finish(self, owner, key, paths, *, install):
        with self.lock:
            if owner is None or self.owner is not owner:
                return
            if not paths or len(paths) > 256:
                self._close()
                return
            try:
                if install:
                    owner.submit(self._open, paths, False).result()
                if owner.submit(self._changes).result():
                    self._close()
                    return
                if install:
                    for root in self.handles.keys() - paths.keys():
                        self.handles.pop(root).close()
                self.key = key
            except (OSError, AttributeError):
                self._close()


index_watches = IndexWatches()


class _Watch:
    def __init__(self):
        self.expires = 0
        self.source = self.stamp = self.notification = None
        self.reconcile = 0
        self.revision = None

    def close(self):
        if self.notification:
            self.notification.close()
            self.notification = None

    def check(self, source, stamp, now):
        changed = not self.revision or self.stamp != stamp or self.source != source
        if source and now >= self.reconcile:
            changed = True
        if self.source != source:
            self.close()
        if self.notification:
            try:
                changed = self.notification.changed() or changed
            except OSError:
                self.close()
                changed = True
        if changed:
            if source and not self.notification:
                self.notification = _subscribe(source.root)
            self.source, self.stamp = source, stamp
            self.revision = secrets.token_hex(16)
            self.reconcile = now + (6 * 3600 if self.notification else 300)
        self.expires = now + 60
        return dict(revision=self.revision, offline=source is None, native=bool(self.notification))


class OutputWatches:
    def __init__(self):
        self.lock = threading.Lock()
        self.clients = {}
        self.timer = None
        self.owner = None
        self.retired = False

    def _drop(self, key):
        client = self.clients.pop(key, None)
        if client:
            client.close()
        if self.timer and not self.clients:
            self.timer.cancel()
            self.timer = None
        if self.owner and not self.clients:
            self.owner.shutdown(wait=False)
            self.owner = None

    def _expire(self):
        with self.lock:
            if self.timer is not threading.current_thread():
                return
            self.timer = None
            now = time.monotonic()
            for key, watch in list(self.clients.items()):
                if watch.expires <= now:
                    self._drop(key)
            self._arm()

    def _arm(self):
        if self.clients and not self.timer:
            delay = min(client.expires for client in self.clients.values()) - time.monotonic()
            self.timer = threading.Timer(delay, self._expire)
            self.timer.daemon = True
            self.timer.start()

    def retire(self):
        with self.lock:
            self.retired = True
            for key in list(self.clients):
                self._drop(key)

    def execute(self, body):
        tag = plugins.browser_session_tag()
        if not tag:
            raise CliError('forbidden', '请使用本机管理员面板。')
        client = body.get('client')
        instance = body.get('instance')
        if (set(body) != {'action', 'client', 'instance'} or body['action'] not in ('check', 'release')
                or not isinstance(client, str) or not re.fullmatch('[0-9a-f]{32}', client)
                or not isinstance(instance, str) or not instance):
            raise CliError('bad_param', '请检查目录通知参数。')
        key = (tag, instance, client)
        with self.lock:
            if body['action'] == 'release':
                self._drop(key)
                return dict(released=True)
            cfg = config.load()
            if self.retired or instance != cfg['active_instance']:
                self._drop(key)
                raise CliError('version_conflict', '实例已切换，请刷新后重试。')
            if key not in self.clients and len(self.clients) >= 16:
                raise CliError('busy', '目录监听已满，请稍后重试。')
            try:
                source = folders._default()
                source = folders._validate(source, [source], config.state_root(cfg=cfg) / 'gallery')
                stamp = folders.version_for(folders._walk(source.root, source=source))
            except (FileNotFoundError, NotADirectoryError):
                source = stamp = None
            except (CliError, OSError):
                self._drop(key)
                raise
            if instance != config.load()['active_instance'] or tag != plugins.browser_session_tag():
                self._drop(key)
                raise CliError('version_conflict', '实例或登录状态已变化，请刷新后重试。')
            if key not in self.clients:
                self.clients[key] = _Watch()
            check = self.clients[key].check
            if os.name == 'nt':
                # Windows cancels outstanding notifications when the issuing HTTP
                # thread exits. Open and rearm on one thread for the entire lease.
                if not self.owner:
                    from concurrent.futures import ThreadPoolExecutor
                    self.owner = ThreadPoolExecutor(max_workers=1, thread_name_prefix='gallery-watch')
                result = self.owner.submit(check, source, stamp, time.monotonic()).result()
            else:
                result = check(source, stamp, time.monotonic())
            self._arm()
            return result
