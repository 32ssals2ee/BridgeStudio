"""intake 入库域：扫描、上传、导入、采集与查看器启动（由 api 门面重导出）。"""
from __future__ import annotations

import base64
import binascii
import hashlib
import os
import socket
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from . import api as _api
from . import importer, libraries as libs, metadata, thumbs
from .api import (
    IMPORT_TARGETS, MAX_UPLOAD_BYTES, UPLOAD_EXTS, VIEWER_CREATE_NO_WINDOW,
    VIEWER_POLL_SECONDS, VIEWER_PORT, VIEWER_URL, VIEWER_WAIT_SECONDS,
    _as_path, _atomic_write_bytes, load_settings, registry_path, resolve_allowed_path,
    state_dir, truthy, vault_of, vault_or_none,
)
from .errors import CliError

_VIEWER_LOCK = threading.Lock()

_VIEWER_PROC = None

def parse_targets(raw, lib_ids=None) -> list[str]:
    """`prompt` / `style` / 注册表里的库 id（F3：未来新库按 id 直接导入）。"""
    if isinstance(raw, (list, tuple, set)):
        items = list(raw)
    else:
        items = str(raw or "").replace("，", ",").split(",")
    wanted: list[str] = []
    for item in items:
        name = str(item or "").strip().lower()
        if name and name not in wanted:
            wanted.append(name)
    allowed = set(IMPORT_TARGETS)
    allowed.update(str(item or "").strip().lower() for item in (lib_ids or []) if str(item or "").strip())
    invalid = [name for name in wanted if name not in allowed]
    if invalid:
        raise CliError(
            "bad_param",
            f"未知入库目标：{', '.join(invalid)}",
            hint="只支持 prompt / style，或注册表里的库 id（如 moss-719）。",
        )
    return wanted

def decode_b64(value) -> bytes:
    if not isinstance(value, str) or not value.strip():
        raise CliError("bad_param", "data_b64 为空。", hint="给 name + data_b64，或改用 path。")
    try:
        raw = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError, TypeError) as error:
        raise CliError("bad_param", f"data_b64 不是合法 base64：{error}", hint="base64 里不要带换行或空格。") from error
    if not raw:
        raise CliError("bad_param", "data_b64 解码结果为空。", hint="重新读取文件再编码。")
    if len(raw) > MAX_UPLOAD_BYTES:
        raise CliError("bad_param", "图片超过 11 MiB：请复制到图库目录后用路径方式。", hint="大图先放进 vault，再用 path 导入。")
    return raw

def _upload_ext(raw: bytes) -> str:
    kind = metadata.sniff_ext(raw)
    if kind not in UPLOAD_EXTS:
        raise CliError("bad_param", "图片格式不支持：只收 png / jpg / webp。", hint="按魔数判断：PNG / JPEG / WebP。")
    return kind

def store_upload(state: Path, raw: bytes) -> tuple[Path, str]:
    ext = _upload_ext(raw)
    digest = hashlib.sha1(raw).hexdigest()
    uploads = Path(state) / "uploads"
    uploads.mkdir(parents=True, exist_ok=True)
    dest = uploads / f"{digest}.{ext}"
    if not dest.is_file() or dest.stat().st_size != len(raw):
        _atomic_write_bytes(dest, raw)
    return dest, dest.name

def _port_open(port: int = VIEWER_PORT, host: str = "127.0.0.1", timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False

def _viewer_exe(exe) -> Path | None:
    path = _as_path(exe)
    if path is not None and path.is_file():
        return path
    return None

def viewer_status(exe) -> dict:
    if _port_open():
        return {"running": True, "url": VIEWER_URL}
    path = _viewer_exe(exe)
    if path is None:
        return {"running": False, "error": "viewer_not_found"}
    return {"running": False, "url": VIEWER_URL}

def _spawn_viewer(exe: Path) -> dict:
    global _VIEWER_PROC
    creationflags = VIEWER_CREATE_NO_WINDOW if os.name == "nt" else 0
    with _VIEWER_LOCK:
        if _port_open():
            return {"running": True, "url": VIEWER_URL}
        if _VIEWER_PROC is not None and _VIEWER_PROC.poll() is None:
            return {
                "running": False,
                "error": "viewer_starting",
                "spawned_pid": int(_VIEWER_PROC.pid),
                "message": "查看器正在启动，请稍候。",
            }
        try:
            proc = subprocess.Popen(
                [str(exe)],
                cwd=str(Path(exe).parent),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=creationflags,
            )
        except OSError as error:
            return {"running": False, "error": "viewer_failed", "message": str(error)}
        _VIEWER_PROC = proc
    deadline = time.time() + VIEWER_WAIT_SECONDS
    while time.time() < deadline:
        if _port_open():
            return {"running": True, "url": VIEWER_URL, "spawned_pid": int(proc.pid)}
        if proc.poll() is not None and not _port_open():
            break
        time.sleep(VIEWER_POLL_SECONDS)
    with _VIEWER_LOCK:
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=2)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if _VIEWER_PROC is proc:
            _VIEWER_PROC = None
    return {
        "running": False,
        "error": "viewer_failed",
        "spawned_pid": int(proc.pid),
        "message": f"{int(VIEWER_WAIT_SECONDS)} 秒内没有监听 {VIEWER_PORT}",
    }

def viewer_open(exe) -> dict:
    if _port_open():
        return {"running": True, "url": VIEWER_URL}
    path = _viewer_exe(exe)
    if path is None:
        return {"running": False, "error": "viewer_not_found"}
    return _spawn_viewer(path)

def _scan_meta(meta):
    sampler = meta.get("sampler") or {}
    if isinstance(sampler.get("seed"), int):
        # JSON 数字在浏览器中仅保留 53 位有效整数，保留原类型并另带文本。
        meta["sampler"] = dict(sampler, seed_text=str(sampler["seed"]))
    meta["thumb_url"] = ""
    return meta

def scan_source(src: Path, state: Path, token: str = "", upload: str = "") -> dict:
    from . import inspect_media
    clean = inspect_media.validate_image_file(src)
    meta = _scan_meta(inspect_media.parse_checked(clean))
    made = thumbs.make_thumb(src, Path(state))
    meta["thumb_url"] = thumbs.thumb_url(made.get("sha1", ""), token) if made.get("ok") else ""
    if upload:
        meta["upload"] = upload
    return meta

def scan(body: dict, token: str = "") -> dict:
    """HTTP /scan：`{path}` 或 `{name,data_b64}`；data_b64 优先。"""
    body = body if isinstance(body, dict) else {}
    state = state_dir()
    settings, _settings_file = load_settings(state)
    keyword = token or _api._DEFAULT_TOKEN

    upload_name = ""
    data_b64 = body.get("data_b64")
    raw_path = str(body.get("path") or "").strip()
    if data_b64 not in (None, ""):
        raw = decode_b64(data_b64)
        from . import inspect_media
        clean = inspect_media.validate_image_bytes(raw)
        if body.get('workflow_only') is True:
            fields = metadata.parse_png_text(clean) or {}
            for key in ('prompt', 'workflow'):
                graph = metadata._load_json(fields.get(key, ''))
                if isinstance(graph, dict) and (isinstance(graph.get('nodes'), list) or
                        any(isinstance(v, dict) and v.get('class_type') for v in graph.values())):
                    # 不在浏览器中往返 JSON 数字，保留 64 位种子。
                    return {'text': fields[key]}
            raise CliError('bad_param', '图片中没有可导入的 ComfyUI 工作流。')
        if body.get('temporary') is True:
            _upload_ext(raw)
            meta = _scan_meta(inspect_media.parse_checked(clean))
            meta['content_id'] = hashlib.sha256(raw).hexdigest()
            return meta
        src, upload_name = store_upload(state, raw)
    elif raw_path:
        src = resolve_allowed_path(raw_path, state, vault_or_none(None, settings))
    else:
        raise CliError("bad_param", "缺少 path / data_b64。", hint="路径方式给 path，拖拽上传给 name + data_b64。")
    return _api.scan_source(src, state, token=keyword, upload=upload_name)

def import_from(src: Path, targets: list[str], *, state: Path, vault: Path, registry: Path,
                settings: dict, slug: str = "", register_legacy: bool = False,
                cross_libs: list[dict] | None = None, allow_cross: bool = False, tags=None,
                external_root=None) -> dict:
    opts = {
        "vault": str(vault),
        "registry": str(registry),
        "state": str(state),
        "settings": settings,
        "slug": str(slug or ""),
        "register_legacy": bool(register_legacy),
        "cross_libs": list(cross_libs or []),
        "allow_cross": bool(allow_cross), "tags": tags or [], "external_root": external_root,
    }
    return importer.import_image(Path(src), list(targets or []), opts)

def import_images(body: dict) -> dict:
    """HTTP /import：`{path?, upload?, targets:[], slug?, register_legacy?}`。"""
    body = body if isinstance(body, dict) else {}
    state = state_dir()
    settings, _settings_file = load_settings(state)
    vault = vault_of(None, settings)
    registry = registry_path(state)
    libraries_list = libs.load_registry(registry, vault)
    targets = parse_targets(body.get("targets"), [lib.get("id") for lib in libraries_list])
    if not targets:
        raise CliError(
            "bad_param",
            "targets 至少要给一个：prompt / style / 库 id。",
            hint="示例：[\"prompt\",\"style\"] 或 [\"moss-719\"]。",
        )

    # HTTP 导入只认本机设置，不能由请求体临时打开 legacy 脚本执行。
    register_legacy = truthy(settings.get("register_legacy"))
    allow_duplicate = truthy(body.get("allow_duplicate"))
    allow_cross = allow_duplicate or not truthy(settings.get("cross_library_dedupe", True))
    storage = body.get('storage')
    if storage not in (None, 'managed', 'external'):
        raise CliError('bad_param', '请选择托管或外部引用。')

    def save(src, *, from_path=False):
        root = None
        if from_path and storage != 'managed':
            root = _api.resources.external_root(src, state, vault)
        if storage == 'external' and root is None:
            raise CliError('bad_param', '外部引用需要持久图片路径。')
        return _api.import_from(
            src, targets, state=state, vault=vault, registry=registry,
            settings=settings, slug=str(body.get("slug") or ""), register_legacy=register_legacy,
            cross_libs=libraries_list, allow_cross=allow_cross, tags=body.get("tags"), external_root=root,
        )

    if body.get('data_b64') is not None:
        raw = decode_b64(body['data_b64'])
        ext = _upload_ext(raw)
        # 请求各用独立目录，避免同图并发导入时互相清理。
        with tempfile.TemporaryDirectory(dir=state, prefix='ingest-') as folder:
            src = Path(folder) / (hashlib.sha256(raw).hexdigest() + '.' + ext)
            src.write_bytes(raw)
            return save(src)
    upload = str(body.get("upload") or "").strip()
    raw_path = str(body.get("path") or "").strip()
    if upload:
        return save(importer.resolve_source(None, upload, state))
    if raw_path:
        return save(resolve_allowed_path(raw_path, state, vault), from_path=True)
    raise CliError("bad_param", "缺少 path / upload / data_b64。")

def collect_styles(vault: Path, state: Path, token: str = "", registry=None,
                   *, with_thumbs: bool = True) -> list[dict]:
    state = Path(state)
    libraries_list = libs.load_registry(registry_path(state, registry), Path(vault))
    return libs.list_styles(Path(vault), libraries_list,
                            state=state if with_thumbs else None, token=token)

def viewer(body: dict) -> dict:
    """HTTP /viewer：`{action:"open"|"status"}`。"""
    body = body if isinstance(body, dict) else {}
    action = str(body.get("action") or "status").strip().lower()
    state = state_dir()
    settings, _settings_file = load_settings(state)
    exe = _as_path(settings.get("viewer_exe"))
    if action == "open":
        return viewer_open(exe)
    if action in ("status", ""):
        return viewer_status(exe)
    raise CliError("bad_param", f"未知 action：{action}", hint="只支持 open / status。")
