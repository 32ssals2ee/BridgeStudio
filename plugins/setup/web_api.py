"""HTTP adapters for setup; the host owns access checks and legacy URLs."""
from __future__ import annotations

import os
import threading

from agentbridge import config, plugins, registry
from agentbridge.output import CliError


def api_setup_status(web, q):
    from agentbridge.services import setup as st

    cfg = config.load()
    lora = config.path('comfy_lora_dir', cfg=cfg)
    ready = bool(lora and lora.is_dir())
    local = plugins.is_local_admin_context()
    extra = {}
    if local:
        extra = dict(lora_dir=str(lora or ''), instance=cfg['active_instance'],
                     input_dir=str(config.path('input_dir', cfg=cfg) or ''),
                     output_dir=str(config.path('output_dir', cfg=cfg) or ''))
        if lora and not ready and not cfg.get('remote') and not cfg.get('ssh'):
            from agentbridge import models_ops
            ready = bool(models_ops.lora_roots(lora, models_ops.model_roots(cfg=cfg)))
    default_id = str(cfg.get("default_workflow") or "")
    builtin = [
        {"id": s["id"], "name": s.get("name"), "description": s.get("description", "")}
        for s in registry.load_all().values() if s.get("_source") == "builtin"
    ]
    return web.ok(
        {
            **extra,
            "needs_setup": st.needs_setup(cfg),
            "setup_done": bool(cfg.get("setup_done")),
            "comfy_dir": str(config.path("comfy_dir", cfg=cfg) or ""),
            "lora_state": "unset" if not lora else "ready" if ready else "missing",
            "comfy_up": web.probe()["up"],
            "workflows": len(registry.load_all()),
            "default_workflow": default_id,
            "builtin_workflows": sorted(builtin, key=lambda x: x["id"]),
            "invalid_workflows": registry.load_errors(),
            # 给 agent 看的：面板 / 向导里用户会看到什么、agent 该怎么接手配置
            "ai_hint": {
                "what": "用户可以在面板「设置 → 默认工作流」和首次向导第⑤步里挑默认工作流；"
                        "值存在 config.json 的 default_workflow，必须是一个已注册的 id。",
                "if_empty": "先导入自己的工作流，再从已注册列表选择默认项。",
                "how_to_choose": "核对工作流所需模型和节点，再执行 wf validate。",
                "how_to_customize": "自定义描述存入 workflows/custom/，同名 id 优先。",
            },
        }
    )


_folder_picker = threading.Lock()


def _pick_folder():
    """Use the Windows shell on the request thread, including in the embedded runtime."""
    if os.name != 'nt':
        raise CliError('unsupported', '当前系统请粘贴目录路径。')
    import ctypes as c
    from ctypes import wintypes as w

    class BrowseInfo(c.Structure):
        _fields_ = [('owner', w.HWND), ('root', c.c_void_p), ('display', w.LPWSTR),
                    ('title', w.LPCWSTR), ('flags', w.UINT), ('callback', c.c_void_p),
                    ('param', w.LPARAM), ('image', c.c_int)]

    ole = c.WinDLL('ole32')
    shell = c.WinDLL('shell32')
    shell.SHBrowseForFolderW.restype = c.c_void_p
    display = c.create_unicode_buffer(260)
    info = BrowseInfo(display=c.cast(display, w.LPWSTR), title='选择 ComfyUI 目录、便携包或上一级文件夹',
                      flags=0x51)
    if ole.CoInitialize(None) < 0:
        raise CliError('unavailable', '无法打开目录选择窗口，请粘贴路径。')
    try:
        item = shell.SHBrowseForFolderW(c.byref(info))
        if not item:
            return ''
        try:
            path = c.create_unicode_buffer(32768)
            if not shell.SHGetPathFromIDListEx(c.c_void_p(item), path, len(path), 0):
                raise CliError('bad_param', '请选择本机文件夹，或直接粘贴路径。')
            return path.value
        finally:
            ole.CoTaskMemFree.restype = None
            ole.CoTaskMemFree(c.c_void_p(item))
    finally:
        ole.CoUninitialize.restype = None
        ole.CoUninitialize()


def paths(q, body):
    from agentbridge.services import setup as st

    if not plugins.is_local_admin_context():
        raise CliError('forbidden', '请从本机管理员面板操作。')
    if body == {'action': 'discover'}:
        return st.discover_paths(startup=True)
    if body == {'action': 'pick'}:
        if not _folder_picker.acquire(blocking=False):
            raise CliError('busy', '已有目录选择窗口，请先完成选择。')
        try:
            return {'path': _pick_folder()}
        except (OSError, AttributeError) as exc:
            raise CliError('unavailable', '无法打开目录选择窗口，请粘贴路径。') from exc
        finally:
            _folder_picker.release()
    if isinstance(body, dict) and body.get('action') == 'fill' and set(body) == {'action', 'path', 'revision'}:
        return st.fill_discovered(body['path'], body['revision'])
    raise CliError('bad_param', '请检查路径操作。')


paths.local_browser_only = True
paths.no_store = True


def api_setup_scan(web, q):
    from agentbridge.services import setup as st

    if not plugins.is_local_admin_context():
        return web.err("forbidden", "首次设置扫描只允许本机管理员操作", status=403)
    try:
        result = st.scan_setup(web.first(q, 'comfy_dir'), refresh=web.first(q, 'refresh') == '1',
                               lora_dir='' if web.first(q, 'lora_auto') == '1' else web.first(q, 'lora_dir') or None)
    except st.ScanBusy as exc:
        return web.err('scan_busy', str(exc), status=503)
    except CliError as exc:
        return web.err(exc.code, exc.message, exc.hint)
    result['lora_loaders'] = web.upstream(st.detect_lora_loaders) if result.get('selected') else []
    return web.ok(result)


def api_setup_save(web, q, body):
    from agentbridge.services import setup as st

    if not plugins.is_local_admin_context():
        return web.err("forbidden", "首次设置保存只允许本机管理员操作", status=403)
    try:
        res = st.save_setup(body)
    except CliError as exc:
        return web.err(exc.code, exc.message, exc.hint)
    return web.ok(res)


def api_setup_import(web, q, body):
    """导入单个 UI 工作流文件：给“扫描列表里没有我这张”的场景兜底。"""
    from agentbridge.services import setup as st

    body = body if isinstance(body, dict) else {}
    text = body.get("text")
    if text is not None and text != "":
        if not plugins.is_loopback(plugins.current_remote()):
            return web.err("forbidden", "工作流上传导入只允许本机管理员操作", status=403)
        try:
            res = st.import_upload(
                text,
                filename=body.get("filename"),
                wf_id=str(body.get("id") or "").strip() or None,
                name=str(body.get("name") or "").strip() or None,
                lora_loader=str(body.get("lora_loader") or "").strip() or None,
                overwrite=bool(body.get("overwrite")),
            )
        except CliError as exc:
            return web.err(exc.code, exc.message, exc.hint)
        return web.ok(res)

    path = str(body.get("path") or "").strip()
    if not path:
        return web.err("bad_param", "缺少 path（工作流 .json 的完整路径）")
    if not path.lower().endswith(".json"):
        return web.err("bad_param", "需要 ComfyUI 的 .json 工作流文件")
    try:
        res = st.import_one(
            path,
            wf_id=str(body.get("id") or "").strip() or None,
            name=str(body.get("name") or "").strip() or None,
            lora_loader=str(body.get("lora_loader") or "").strip() or None,
            overwrite=bool(body.get("overwrite")),
            allow_external=plugins.is_loopback(plugins.current_remote()),
        )
    except CliError as exc:
        return web.err(exc.code, exc.message, exc.hint)
    return web.ok(res)


HANDLERS = {
    'api_setup_status': api_setup_status,
    'api_setup_scan': api_setup_scan,
    'api_setup_save': api_setup_save,
    'api_setup_import': api_setup_import,
}
