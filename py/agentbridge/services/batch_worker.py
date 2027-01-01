"""Web 宿主持有派发权，其他进程只需把接管和控制写入共享账本。"""
from __future__ import annotations

import logging
import threading

from .. import config, plugins
from ..filelock import FileLock
from ..output import CliError
from . import batch_ledger

_INTERVAL = 3.0
_guard = threading.Lock()
_worker = None


def _report(stage, error):
    reason = error.code if isinstance(error, CliError) else type(error).__name__
    logging.getLogger(__name__).error('[batch] %s: %s', stage, reason)


class _Worker(threading.Thread):
    def __init__(self):
        super().__init__(name='batch-worker', daemon=True)
        self.stopping = threading.Event()
        self.ready = threading.Event()
        self.archiver = None
        self.flow_runner = None

    def _flows(self):
        with plugins.request_context('admin', '127.0.0.1'):
            try:
                from . import batch_flow
                batch_flow.drain(self.stopping.is_set, _report)
            except Exception as exc:
                _report('automation', exc)

    def _start_flows(self):
        if not self.flow_runner or not self.flow_runner.is_alive():
            self.flow_runner = threading.Thread(target=self._flows, name='batch-flow', daemon=True)
            self.flow_runner.start()

    def _archive(self):
        with plugins.request_context('admin', '127.0.0.1'):
            try:
                from . import original_storage
                original_storage.drain(stopping=self.stopping.is_set)
            except Exception as exc:
                _report('originals', exc)

    def _start_archive(self):
        # A slow output drive must not delay new dispatches or cancellation.
        if not self.archiver or not self.archiver.is_alive():
            archiver = threading.Thread(target=self._archive, name='work-originals', daemon=True)
            archiver.start()
            self.archiver = archiver

    def run(self):
        with plugins.request_context('admin', '127.0.0.1'):
            while not self.stopping.is_set():
                self.ready.clear()
                try:
                    root = config.global_state_root() / 'batches'
                    if (root / 'ledger.sqlite3').is_file():
                        self._serve(root)
                except Exception as exc:
                    _report('ownership', exc)
                if not self.stopping.is_set():
                    self.ready.wait(_INTERVAL)

    def _serve(self, root):
        lock = FileLock(root / 'worker.lock', timeout=0, required=True)
        try:
            lock.acquire()
        except TimeoutError:
            return  # 另一宿主已接管，定期检查它是否退出。
        try:
            while not self.stopping.is_set() and root == config.global_state_root() / 'batches':
                self.ready.clear()
                try:
                    batch_ledger.recover(stopping=self.stopping.is_set, on_error=_report,
                                         on_originals=self._start_archive, on_flows=self._start_flows)
                except Exception as exc:
                    _report('scan', exc)
                if not self.stopping.is_set():
                    self.ready.wait(_INTERVAL)
        finally:
            lock.release()


def start():
    global _worker
    with _guard:
        if _worker is None or not _worker.is_alive():
            _worker = _Worker()
            _worker.start()


def wake():
    with _guard:
        if _worker is not None:
            _worker.ready.set()


def stop(timeout: float = 2.0):
    global _worker
    with _guard:
        worker, _worker = _worker, None
        if worker is None:
            return
        worker.stopping.set()
        worker.ready.set()
    # 慢请求可继续登记回执。文件锁由实际持有者退出时释放，重启也不会抢先派发。
    worker.join(timeout)
    if worker.archiver:
        worker.archiver.join(timeout)
    if worker.flow_runner:
        worker.flow_runner.join(timeout)
