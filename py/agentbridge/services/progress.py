"""采样进度与实时预览：后台连 ComfyUI 的 `/ws`，记步数并缓存最新预览帧。

浏览器端不方便直接连 ComfyUI 的 WS（还要过认证），所以让服务端连一次，
面板轮询 `/api/progress?id=<prompt_id>&preview=0` 只取进度。工作台带 viewer 和
递增 seq 按页订阅，最后一页退订或租约到期时释放对应帧。旧请求按任务短租。
只依赖标准库：`ws.py` 是自带的最小 WebSocket 客户端。
"""

from __future__ import annotations

from collections import OrderedDict
import itertools
import json
import threading
import time
from urllib.parse import quote

from .. import comfy, config
from ..ws import connect

_lock = threading.RLock()
_state: dict[str, dict] = {}
_thread: threading.Thread | None = None
_stop = threading.Event()
_last_error = ""
_IDLE_SECONDS = 60.0
_last_request = 0.0
_client_id: str | None = None
_source: tuple | None = None
_active_pid: str | None = None

# 容量上限（2026-11 性能修复）：WS 长时间运行会持续收到新的 prompt_id，
# 以前只靠 `snapshot()` 里顺手清 10 分钟旧记录——没人查的 prompt 永远不清理，
# 20,000 个事件后 `_state` 会无界增长。现在 _set/status 都会轻量清理，
# 后台循环每 60s 再兜底一次；超过硬上限按 updated 淘汰最旧的。
STATE_TTL = 600.0          # 10 分钟没更新就丢
STATE_LIMIT = 5000         # 硬上限
STATE_PRUNE_SLACK = 256    # 超过上限 256 条才排序淘汰，避免每条事件都 O(n log n)
CLEANUP_INTERVAL = 60.0
_last_cleanup = 0.0

MAX_FRAME_BYTES = 8 * 1024 * 1024
MAX_PREVIEW_BYTES = 2 * 1024 * 1024
PREVIEW_TTL = 120.0
PREVIEW_LIMIT = 32
PREVIEW_TOTAL_BYTES = 16 * 1024 * 1024

_previews: dict[str, dict] = {}
_preview_rev = itertools.count(1)


# A lease covers missed polls. Retain sequence numbers after release to reject
# delayed renewals even when the page has already switched to another task.
LEASE_SECONDS = 8.0
VIEWER_LIMIT = 1024
_leases: dict[str, tuple[str, float]] = {}
_sequences: OrderedDict[str, int] = OrderedDict()


def _drop_unwatched_locked() -> None:
    watched = {pid for pid, _ in _leases.values()}
    for pid in _previews.keys() - watched:
        del _previews[pid]


def _expire_locked() -> None:
    if not _leases:
        return
    now = time.monotonic()
    expired = [key for key, (_, until) in _leases.items() if until <= now]
    if expired:
        for key in expired:
            del _leases[key]
        _drop_unwatched_locked()


def subscribe(pid: str, viewer: str, seq: int, preview: bool = True) -> bool:
    """Move a page's lease or release it while retaining its sequence."""
    with _lock:
        _expire_locked()
        if seq <= _sequences.get(viewer, 0):
            return False
        if viewer not in _sequences and len(_sequences) >= VIEWER_LIMIT:
            inactive = next((key for key in _sequences if key not in _leases), None)
            if inactive is None:
                return False
            del _sequences[inactive]
        _sequences[viewer] = seq
        _sequences.move_to_end(viewer)
        previous = _leases.pop(viewer, None)
        if preview:
            _leases[viewer] = (pid, time.monotonic() + LEASE_SECONDS)
        if previous and (not preview or previous[0] != pid):
            _drop_unwatched_locked()
        return True


def poll(pid: str, viewer: str, seq: int, preview: bool, release: bool) -> dict:
    """Serialize watcher startup, subscription changes and the returned snapshot."""
    with _lock:
        if not viewer and not preview:
            start()
            return _poll_result_locked(pid, False)
        if not viewer:  # Original id-only polling has no page identity.
            viewer = 'legacy:' + pid
            seq = _sequences.get(viewer, 0) + 1
        current = seq > _sequences.get(viewer, 0)
        if current and not release:
            preview = start() and preview
        else:
            _check_source_locked()
            preview = False
        accepted = current and subscribe(pid, viewer, seq, preview)
        return _poll_result_locked(pid, accepted and preview)


def _poll_result_locked(pid: str, preview: bool) -> dict:
    result = snapshot(pid, touch=False)
    if not preview:
        result['preview'] = None
    return {'prompt_id': pid, **result, 'watcher': _status_locked()}


def _prune_previews_locked(now: float) -> None:
    """调用方须持有 `_lock`：清理过期预览并压回条数/总字节上限。"""
    for key in [k for k, v in _previews.items() if now - v.get("ts", 0) > PREVIEW_TTL]:
        _previews.pop(key, None)
    while len(_previews) > PREVIEW_LIMIT:
        oldest = min(_previews.items(), key=lambda kv: kv[1].get("ts", 0))[0]
        _previews.pop(oldest, None)
    total = sum(len(v.get("data") or b"") for v in _previews.values())
    while total > PREVIEW_TOTAL_BYTES and _previews:
        oldest_key, oldest = min(_previews.items(), key=lambda kv: kv[1].get("ts", 0))
        total -= len(oldest.get("data") or b"")
        _previews.pop(oldest_key, None)


def _cleanup_locked(now: float | None = None) -> None:
    """调用方必须已持有 `_lock`。"""
    global _last_cleanup
    _expire_locked()
    now = time.time() if now is None else now
    if now - _last_cleanup >= CLEANUP_INTERVAL:
        for key in [k for k, v in _state.items() if now - v.get("updated", 0) > STATE_TTL]:
            _state.pop(key, None)
        _last_cleanup = now
    overflow = len(_state) - STATE_LIMIT
    if overflow > 0:
        oldest = sorted(_state.items(), key=lambda kv: kv[1].get("updated", 0))[:overflow]
        for key, _item in oldest:
            _state.pop(key, None)
    _prune_previews_locked(now)


def _set(pid: str, **fields) -> None:
    with _lock:
        item = _state.setdefault(pid, {"value": 0, "max": 0, "node": None, "state": "queued", "updated": time.time()})
        item.update(fields)
        item["updated"] = time.time()
        if len(_state) > STATE_LIMIT + STATE_PRUNE_SLACK:
            _cleanup_locked()


def _store_preview(pid: str, mime: str, data: bytes | memoryview, node: str | None) -> None:
    if not pid or not data or len(data) > MAX_PREVIEW_BYTES:
        return
    now = time.time()
    with _lock:
        _expire_locked()
        if not any(target == pid for target, _ in _leases.values()):
            return
        _previews[pid] = {
            "mime": mime,
            "data": bytes(data),
            "rev": next(_preview_rev),
            "node": node,
            "ts": now,
        }
        _prune_previews_locked(now)


def _handle(msg: dict) -> None:
    global _active_pid
    if not isinstance(msg, dict):
        return
    mtype = str(msg.get("type") or "")
    data = msg.get("data") if isinstance(msg.get("data"), dict) else {}
    pid = str(data.get("prompt_id") or msg.get("prompt_id") or "")

    if pid and mtype in ("progress", "progress_state", "execution_start"):
        with _lock:
            _active_pid = pid

    if mtype == "progress" and pid:
        _set(
            pid,
            value=int(data.get("value") or 0),
            max=int(data.get("max") or 0),
            node=data.get("node"),
            state="running",
        )
        return

    if mtype == "progress_state" and pid:
        nodes = data.get("nodes") or {}
        if isinstance(nodes, dict) and nodes:
            total = 0
            done = 0
            running_node = None
            for nid, info in nodes.items():
                if not isinstance(info, dict):
                    continue
                mx = int(info.get("max") or 0)
                val = int(info.get("value") or 0)
                total += mx
                done += min(val, mx) if mx else val
                if info.get("state") == "running":
                    running_node = nid
            if total:
                _set(pid, value=done, max=total, node=running_node, state="running")
        return

    if mtype == "execution_start" and pid:
        _set(pid, state="running")
    elif mtype == "execution_success" and pid:
        with _lock:
            item = _state.setdefault(pid, {"value": 0, "max": 0, "node": None, "updated": time.time()})
            item["state"] = "done"
            item["value"] = item.get("max") or item.get("value") or 0
            item["updated"] = time.time()
            if _active_pid == pid:
                _active_pid = None
            if len(_state) > STATE_LIMIT + STATE_PRUNE_SLACK:
                _cleanup_locked()
    elif mtype == "execution_error" and pid:
        _set(pid, state="error")
        with _lock:
            if _active_pid == pid:
                _active_pid = None
    elif mtype == "execution_interrupted" and pid:
        _set(pid, state="interrupted")
        with _lock:
            if _active_pid == pid:
                _active_pid = None


def _handle_binary(raw: object) -> None:
    """解析 ComfyUI WS 预览帧：event 1（旧式）与 event 4（带元数据）。"""
    if not isinstance(raw, (bytes, bytearray)):
        return
    with _lock:
        _expire_locked()
        if not _leases:
            return
    payload = memoryview(raw)
    if len(payload) < 8 or len(payload) > MAX_FRAME_BYTES:
        return
    event = int.from_bytes(payload[:4], "big")
    if event == 1:
        type_num = int.from_bytes(payload[4:8], "big")
        data = payload[8:]
        if type_num == 1:
            mime, magic = "image/jpeg", data[:3] == b"\xff\xd8\xff"
        elif type_num == 2:
            mime, magic = "image/png", data[:8] == b"\x89PNG\r\n\x1a\n"
        else:
            return
        if not data or len(data) > MAX_PREVIEW_BYTES or not magic:
            return
        with _lock:
            pid = _active_pid
        if not pid:
            return
        _store_preview(pid, mime, data, None)
        return
    if event == 4:
        meta_len = int.from_bytes(payload[4:8], "big")
        if meta_len <= 0 or meta_len > 64 * 1024 or 8 + meta_len >= len(payload):
            return
        try:
            meta = json.loads(bytes(payload[8:8 + meta_len]).decode("utf-8"))
        except (ValueError, RecursionError):
            return
        if not isinstance(meta, dict):
            return
        declared = meta.get("image_type")
        if declared is not None:
            if not isinstance(declared, str) or declared.strip().lower() not in ("image/jpeg", "image/png"):
                return
        data = payload[8 + meta_len:]
        if not data or len(data) > MAX_PREVIEW_BYTES:
            return
        mime = None
        if data[:3] == b"\xff\xd8\xff":
            mime = "image/jpeg"
        elif data[:8] == b"\x89PNG\r\n\x1a\n":
            mime = "image/png"
        if mime is None:
            return
        pid = meta.get("prompt_id")
        if not isinstance(pid, str) or not pid.strip():
            with _lock:
                pid = _active_pid
        if not isinstance(pid, str) or not pid.strip():
            return
        node = meta.get("node_id")
        _store_preview(pid.strip(), mime, data, node if isinstance(node, str) else None)
        return


def _needed() -> bool:
    # 与 start 共用锁，在决定退役时同时放开线程槽，避免丢掉临界时刻的新请求。
    global _thread
    with _lock:
        if _thread is not threading.current_thread():
            return False
        if _stop.is_set() or time.monotonic() - _last_request >= _IDLE_SECONDS:
            _thread = None
            _leases.clear()
            _previews.clear()
            return False
        return True


def _loop(url: str, stop_event: threading.Event) -> None:
    global _last_error
    backoff = 2.0
    while _needed():
        client = None
        try:
            client = connect(url, timeout=5.0, max_frame_bytes=MAX_FRAME_BYTES)
            backoff = 2.0
            with _lock:
                if not _needed():
                    break
                _last_error = ""
            try:
                client.send_text(json.dumps({
                    "type": "feature_flags",
                    "data": {"supports_preview_metadata": True},
                }))
            except Exception:
                pass
            while _needed():
                raw = client.recv(1.0)
                if raw is None and client.sock is None:
                    break
                with _lock:
                    # A retired socket may return after a new instance starts.
                    if not _needed():
                        break
                    if isinstance(raw, bytes):
                        _handle_binary(raw)
                    elif raw is not None:
                        try:
                            msg = json.loads(raw)
                        except (ValueError, RecursionError):
                            msg = None
                        if isinstance(msg, dict):
                            _handle(msg)
                    _cleanup_locked()
                del raw
        except Exception as exc:  # watcher boundary, reported through status()
            with _lock:
                if _thread is threading.current_thread():
                    _last_error = f"{type(exc).__name__}: {exc}"
        finally:
            if client is not None:
                client.close()
        if not _needed():
            break
        retry_at = time.monotonic() + backoff
        while _needed():
            with _lock:
                _expire_locked()
                remaining = retry_at - time.monotonic()
                delay = min(remaining, 1.0 if _leases else backoff,
                            _IDLE_SECONDS - (time.monotonic() - _last_request))
            if delay <= 0 or stop_event.wait(delay):
                break
        backoff = min(30.0, backoff * 2)


def _source_key(cfg: dict) -> tuple:
    base = str(cfg.get("comfy_url") or "http://127.0.0.1:8188").rstrip("/")
    return cfg.get("active_instance"), base, comfy.bridge_client_id()


def _check_source_locked() -> None:
    if _source is not None:
        cfg = config.load()
        if not cfg.get("progress_enabled", True) or _source != _source_key(cfg):
            _reset_locked()


def start() -> bool:
    """启动后台监听（幂等）。返回是否已在运行。"""
    global _thread, _last_request, _client_id, _active_pid, _source, _stop
    with _lock:
        cfg = config.load()
        if not cfg.get("progress_enabled", True):
            _reset_locked()
            return False
        _last_request = time.monotonic()
        source = _source_key(cfg)
        _, base, cid = source
        if _source is not None and _source != source:
            _reset_locked()
        _source = source
        if _thread is not None and _thread.is_alive() and not _stop.is_set():
            return True
        from urllib.parse import urlsplit, urlunsplit

        parts = urlsplit(base)
        if parts.scheme not in ("http", "https") or not parts.netloc or parts.query or parts.fragment:
            return False
        ws_scheme = "wss" if parts.scheme == "https" else "ws"
        ws_url = urlunsplit((ws_scheme, parts.netloc, (parts.path.rstrip("/") or "") + "/ws",
                             "clientId=" + quote(cid, safe=""), ""))
        _client_id = cid
        _active_pid = None
        _stop = threading.Event()
        _thread = threading.Thread(target=_loop, args=(ws_url, _stop), name="ab-progress", daemon=True)
        _thread.start()
        return True


def _reset_locked() -> None:
    global _thread, _client_id, _active_pid, _source, _last_error
    _source = None
    _last_error = ""
    _leases.clear()
    _state.clear()
    _previews.clear()
    _thread = None
    _client_id = None
    _active_pid = None
    _stop.set()


def stop() -> None:
    with _lock:
        _reset_locked()
        _sequences.clear()


def snapshot(pid: str, *, touch: bool = True) -> dict:
    """取某个 prompt 的进度；顺手清理 10 分钟没更新的记录并压回硬上限。"""
    global _last_request
    now = time.time()
    with _lock:
        if touch:
            _last_request = time.monotonic()
        _cleanup_locked(now)
        pid_text = str(pid)
        preview = None
        pv = _previews.get(pid_text)
        if pv:
            preview = {"rev": pv["rev"], "node": pv["node"]}
        item = _state.get(pid_text)
        if not item:
            return {"value": 0, "max": 0, "percent": 0, "state": "unknown", "node": None, "preview": preview}
        value, maximum = int(item.get("value") or 0), int(item.get("max") or 0)
        return {
            "value": value,
            "max": maximum,
            "percent": round(value * 100 / maximum, 1) if maximum else 0,
            "state": item.get("state") or "unknown",
            "node": item.get("node"),
            "preview": preview,
        }


def preview(pid: str) -> tuple[bytes, str] | None:
    """取某个 prompt 最新实时预览帧 (bytes, mime)；过期/不存在返回 None。"""
    now = time.time()
    with _lock:
        _expire_locked()
        _check_source_locked()
        item = _previews.get(str(pid))
        if not item:
            return None
        if now - item.get("ts", 0) > PREVIEW_TTL:
            _previews.pop(str(pid), None)
            return None
        item["ts"] = now
        return item.get("data") or b"", item.get("mime") or "image/jpeg"


def status() -> dict:
    with _lock:
        _cleanup_locked()
        return _status_locked()


def _status_locked() -> dict:
    alive = bool(_thread and _thread.is_alive())
    return {"running": alive, "tracked": len(_state), "last_error": _last_error}
