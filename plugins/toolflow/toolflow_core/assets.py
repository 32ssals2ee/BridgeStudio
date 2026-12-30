"""本机资产清单与匹配：/models ∪ LoRA 扫描 ∪ 文件系统。"""

from __future__ import annotations

from pathlib import Path

from agentbridge import config, registry
from agentbridge.services.lora import LORA_EXTS, lora_stem

FOLDERS = {
    "checkpoint": ("checkpoints",),
    "unet": ("diffusion_models", "unet"),
    "vae": ("vae",),
    "clip": ("text_encoders", "clip"),
    "clip_vision": ("clip_vision",),
    "lora": ("loras",),
    "controlnet": ("controlnet",),
    "upscaler": ("upscale_models",),
}
EXTS = {".safetensors", ".ckpt", ".pt", ".pth", ".bin"}


def _norm(raw: str) -> str:
    return str(raw or "").replace("\\", "/").strip()


def lora_key(name: str) -> str:
    path = _norm(name)
    return path.rsplit('.', 1)[0] if path.lower().endswith(LORA_EXTS) else path


def relative_lora(path: str) -> bool:
    return (isinstance(path, str) and ':' not in path and path.isprintable()
            and all(part not in ('', '.', '..') for part in _norm(path).split('/')))


class LoraIndex:
    """Prefer a complete Manager path. Relocated files need a unique filename."""
    def __init__(self, files):
        self.files = list(dict.fromkeys(_norm(p) for p in files if relative_lora(p)))
        self.paths = {}
        self.names = {}
        for path in self.files:
            key = lora_key(path).lower()
            self.paths.setdefault(key, []).append(path)
            self.names.setdefault(key.rsplit('/', 1)[-1], []).append(path)

    def matches(self, name):
        if not relative_lora(name):
            return []
        path = _norm(name).lower()
        key = lora_key(path)
        if '/' in key:
            for prefix in ('', 'models/loras/', 'loras/'):
                if not key.startswith(prefix):
                    continue
                paths = self.paths.get(key[len(prefix):])
                if paths:
                    exact = [p for p in paths if p.lower() == path[len(prefix):]]
                    return exact or paths
        return self.names.get(key.rsplit('/', 1)[-1], [])


def remap_lora_tags(text: str, replacements: dict[str, str]) -> str:
    """Change only the model name in each matching tag. An empty replacement removes the tag."""
    by_key = {}
    for old, new in replacements.items():
        by_key.setdefault(lora_key(old).lower(), set()).add(new)

    def replace(match):
        name = match[1]
        if name in replacements:
            target = replacements[name]
        else:
            targets = by_key.get(lora_key(name).lower(), set())
            if len(targets) != 1:
                return match[0]
            target, = targets
        if not target:
            return ''
        start = match.start(1) - match.start()
        return match[0][:start] + target + match[0][start + len(name):]

    return registry._LORA_TAG.sub(replace, text)


def _candidates_fs() -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {k: [] for k in FOLDERS}
    base = config.path("comfy_dir")
    if not base:
        return out
    models = Path(base) / "models"
    for kind, folders in FOLDERS.items():
        for folder in folders:
            root = models / folder
            if not root.is_dir():
                continue
            for p in root.rglob("*"):
                if not p.is_file() or p.suffix.lower() not in EXTS:
                    continue
                rel = _norm(str(p.relative_to(root)))
                out[kind].append({"name": p.name, "rel": rel, "stem": p.stem, "source": "fs"})
    return out


def _candidates_comfy() -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {k: [] for k in FOLDERS}
    try:
        from agentbridge.comfy import ComfyClient

        c = ComfyClient(timeout=3)
        if not c.alive():
            return out
        folders = c.get("/models") or []
        if not isinstance(folders, list):
            return out
        available = {str(x) for x in folders}
        for kind, wanted in FOLDERS.items():
            for folder in wanted:
                if folder not in available:
                    continue
                try:
                    files = c.get(f"/models/{folder}") or []
                except Exception:
                    continue
                for raw in files if isinstance(files, list) else []:
                    name = _norm(str(raw))
                    out[kind].append({
                        "name": name.rsplit("/", 1)[-1],
                        "rel": name,
                        "stem": name.rsplit("/", 1)[-1].rsplit(".", 1)[0],
                        "source": "comfy",
                    })
    except Exception:
        pass
    return out


def _candidates_lora() -> list[dict]:
    try:
        from agentbridge.services.lora import scan_loras

        rows = []
        for item in scan_loras()[:5000]:
            rel = _norm(item.get("rel") or item.get("name") or "")
            rows.append({
                "name": item.get("name") or rel,
                "rel": rel,
                "stem": lora_stem(item.get("name") or rel),
                "source": "lora",
            })
        return rows
    except Exception:
        return []


def inventory() -> dict[str, list[dict]]:
    fs = _candidates_fs()
    comfy = _candidates_comfy()
    lora = _candidates_lora()
    out: dict[str, list[dict]] = {}
    for kind in FOLDERS:
        merged: dict[str, dict] = {}
        for row in fs.get(kind, []) + comfy.get(kind, []) + (lora if kind == "lora" else []):
            key = _norm(row.get("rel") or row.get("name")).casefold()
            if key and key not in merged:
                merged[key] = row
        out[kind] = list(merged.values())
    return out


def match(kind: str, value: str, inv: dict | None = None, *, loras: LoraIndex | None = None) -> dict:
    value = _norm(value)
    rows = (inv or inventory()).get(kind) or []
    if not value:
        return {"status": "missing", "local_name": "", "candidates": []}
    vbase = value.rsplit("/", 1)[-1]
    vstem = lora_stem(vbase) if kind == "lora" else vbase.rsplit(".", 1)[0]
    if kind == "lora":
        index = loras or LoraIndex(r["rel"] for r in rows)
        matches = index.matches(value)
    else:
        matches = ([r["rel"] for r in rows if _norm(r["rel"]).casefold() == value.casefold()]
                   or [r["rel"] for r in rows if _norm(r["name"]).casefold() == vbase.casefold()]
                   or [r["rel"] for r in rows if str(r["stem"]).casefold() == vstem.casefold()])
    if len(matches) == 1:
        local = str(matches[0]).replace("/", chr(92))
        exact = _norm(local) == value if kind == "lora" else _norm(local).casefold() == value.casefold()
        return {"status": "ok" if exact else "remapped", "local_name": local, "candidates": []}
    if matches:
        return {"status": "ambiguous", "local_name": "", "candidates": matches[:8]}
    fuzzy = [r for r in rows if vstem.casefold() in str(r["stem"]).casefold()
             or str(r["stem"]).casefold() in vstem.casefold()]
    return {"status": "missing", "local_name": "", "candidates": [r["rel"] for r in fuzzy[:8]]}


def resolve_analysis(analysis: dict) -> dict:
    inv = inventory()
    loras = LoraIndex(r["rel"] for r in inv.get("lora", []))
    for asset in analysis.get("assets") or []:
        m = match(str(asset.get("kind")), str(asset.get("value")), inv, loras=loras)
        asset.update(m)
    for stack in (analysis.get("lora") or {}).get("stacks") or []:
        for item in stack.get("items") or []:
            m = match("lora", str(item.get("name")), inv, loras=loras)
            item.update({
                "status": m["status"], "local_name": m["local_name"],
                "candidates": m["candidates"], "local": m["status"] in ("ok", "remapped"),
            })
    return analysis


def filter_missing_lora(analysis: dict) -> list[dict]:
    """返回应删除的 active missing 条目 [{stack,node,index,name}]；不改图。"""
    out = []
    for stack in (analysis.get("lora") or {}).get("stacks") or []:
        if stack.get("bypassed") or stack.get("format") == "power":
            continue
        for idx, item in enumerate(stack.get("items") or []):
            if item.get("active", True) and item.get("status") == "missing":
                out.append({"stack": stack.get("node"), "index": idx, "name": item.get("name")})
    return out
