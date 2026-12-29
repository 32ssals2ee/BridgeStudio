"""模型枚举。

两种口径：

1. **节点口径**（默认）：从 `/object_info` 的节点下拉里取，回答的是「这个节点的
   这个槽位能填什么」。七个常用类别够日常出图用。
2. **目录口径**（`--all` / `--folder`）：从 `/models` + `/models/<folder>` 取，
   回答的是「磁盘上到底有哪些模型」。节点下拉看不到的目录（model_patches、
   upscale_models、controlnet、SEEDVR2…）只有这里能查。
"""

from __future__ import annotations

from urllib.parse import quote

from ..comfy import ComfyClient, list_options as _options
from ..output import CliError, E_COMFY_HTTP, E_NOT_FOUND, emit_ok

SOURCES = {
    "checkpoints": ("CheckpointLoaderSimple", "ckpt_name"),
    "unets": ("UNETLoader", "unet_name"),
    "loras": ("LoraLoader", "lora_name"),
    "vaes": ("VAELoader", "vae_name"),
    "clips": ("CLIPLoader", "clip_name"),
    "samplers": ("KSampler", "sampler_name"),
    "schedulers": ("KSampler", "scheduler"),
}

# 和具体节点无关、但很常用的目录：`models --all` 里高亮显示
HOT_FOLDERS = (
    "checkpoints",
    "diffusion_models",
    "unet",
    "loras",
    "vae",
    "text_encoders",
    "clip",
    "model_patches",
    "upscale_models",
    "controlnet",
    "clip_vision",
    "seedvr2",
)


def register(sub, root):
    p = sub.add_parser("models", help="列出底模 / LoRA / VAE / 采样器；--all 列全部模型目录")
    p.add_argument("--only", choices=sorted(SOURCES), help="只看某个常用类别（节点下拉口径）")
    p.add_argument("--all", action="store_true", help="按 ComfyUI 的模型目录列全部文件")
    p.add_argument("--folder", help="只看一个模型目录，例如 model_patches")
    p.add_argument("--grep", help="按名字过滤")
    p.set_defaults(handler=run_models)


def _filter(items: list[str], grep: str | None) -> list[str]:
    if not grep:
        return items
    g = grep.lower()
    return [x for x in items if g in str(x).lower()]


def node_options(fetch_info, only: str | None = None, grep: str | None = None) -> dict:
    """CLI 和 Web 共用节点选择，采样器和调度器只需读取一次 KSampler。"""
    selected = {name: pair for name, pair in SOURCES.items() if not only or name == only}
    nodes = list(dict.fromkeys(node for node, _ in selected.values()))
    info = fetch_info(nodes) if nodes else {}
    return {name: _filter(_options(info, node, field), grep)
            for name, (node, field) in selected.items()}


def run_models(args) -> int:
    c = ComfyClient()
    if args.all or args.folder:
        return _run_folders(c, args)

    out = node_options(c.object_info_for, args.only, args.grep)
    human_lines = []
    for k, v in out.items():
        human_lines.append(f"{k}（{len(v)}）:")
        for item in v[:40]:
            human_lines.append(f"  {item}")
        if len(v) > 40:
            human_lines.append(f"... 还有 {len(v)-40} 个")
    emit_ok(out, human="\n".join(human_lines), as_json=not args.human)
    return 0


def _folder_names(c: ComfyClient) -> list[str]:
    data = c.get("/models") or []
    return [str(x) for x in data] if isinstance(data, list) else []


def _folder_files(c: ComfyClient, folder: str) -> list[str]:
    try:
        data = c.get(f"/models/{quote(folder, safe='')}") or []
    except CliError:
        return []
    return [str(x) for x in data] if isinstance(data, list) else []


def _online_folders(c: ComfyClient, names: list[str], grep: str | None = None) -> list[dict]:
    folders = []
    for name in names:
        files = _filter(_folder_files(c, name), grep)
        folders.append({"name": name, "count": len(files), "files": files})
    return folders


def _run_folders(c: ComfyClient, args) -> int:
    try:
        names = _folder_names(c)
    except CliError:
        raise CliError(
            E_COMFY_HTTP,
            "这个 ComfyUI 没有 `/models` 模型目录接口",
            hint="老版本 ComfyUI 没有；改用默认的 `comfyctl models`（节点口径）。",
        )
    if not names:
        raise CliError(
            E_COMFY_HTTP,
            "ComfyUI 没返回任何模型目录",
            hint="可能是模型目录没配；用默认的 `comfyctl models` 按节点口径查。",
        )

    if args.folder:
        if args.folder not in names:
            # 容错：允许大小写不同 / 传了别名（diffusion_models vs unet）
            low = {n.lower(): n for n in names}
            hit = low.get(args.folder.lower())
            if not hit:
                raise CliError(
                    E_NOT_FOUND,
                    f"没有模型目录 {args.folder}",
                    hint="现有目录：" + ", ".join(names),
                )
            args.folder = hit
        names = [args.folder]

    folders = _online_folders(c, names, args.grep)
    folders.sort(key=lambda x: (x["name"] not in HOT_FOLDERS, -x["count"], x["name"]))
    total = sum(f["count"] for f in folders)
    out = {"count": total, "folders": folders}

    human_lines = [f"共 {total} 个文件，{len(folders)} 个目录"]
    for f in folders:
        if not f["count"] and not args.folder:
            continue
        human_lines.append(f"{f['name']}（{f['count']}）:")
        for item in f["files"][:25]:
            human_lines.append(f"  {item}")
        if f["count"] > 25:
            human_lines.append(f"... 还有 {f['count']-25} 个")
    emit_ok(out, human="\n".join(human_lines), as_json=not args.human)
    return 0


def inventory(folder: str | None = None) -> dict:
    """能力用的模型清单：在线 /models，离线扫 comfy_dir/models；不返回绝对路径。"""
    from pathlib import Path

    from .. import config

    try:
        c = ComfyClient(timeout=3)
        names = _folder_names(c) if c.alive() else []
        if folder:
            names = [name for name in names if name == folder]
        folders = _online_folders(c, names)
    except (CliError, OSError, ValueError):
        folders = []
    source = "comfy" if folders else "fs"
    if not folders:
        base = config.path("comfy_dir")
        root = Path(base) / "models" if base else None
        if root and root.is_dir():
            for d in sorted(root.iterdir()):
                if (folder and d.name != folder) or not d.is_dir():
                    continue
                files = [p.name for p in d.rglob("*") if p.is_file()]
                folders.append({"name": d.name, "count": len(files), "files": files})
    return {"source": source, "folders": folders,
            "count": sum(f["count"] for f in folders)}
