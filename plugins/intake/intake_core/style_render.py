"""画风 Markdown 格式和采样参数渲染。"""
from __future__ import annotations

import base64
import hashlib
import json
import math
import re
from .errors import CliError
from .lib_io import _fmt_w, _as_bool, _as_float
from .lib_md import _structure_text


STAGE_LABEL = {"moss": "MOSS 段", "krea": "Krea 段", "k2": "K2 段", "main": "主体段"}


def _one_line(value) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()

def _normalize_groups(raw) -> list[dict]:
    groups = []
    for group in raw or []:
        if not isinstance(group, dict):
            continue
        stage = _one_line(group.get('stage')).lower() or 'unknown'
        loras = []
        for item in group.get("loras") or []:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            model_w = _as_float(item.get("model_weight"), 1.0)
            clip_w = _as_float(item.get("clip_weight"), model_w)
            if not math.isfinite(model_w) or not math.isfinite(clip_w) or len(name.splitlines()) != 1:
                raise CliError('bad_param', 'LoRA 名称或权重无效。')
            row = dict(name=name, model_weight=model_w, clip_weight=clip_w,
                       active=_as_bool(item.get('active'), True))
            if isinstance(item.get('local'), bool):
                row['local'] = item['local']
            for key in ('version', 'origin'):
                if item.get(key) is not None:
                    row[key] = str(item[key])
            loras.append(row)
        normalized = dict(stage=stage, loras=loras)
        if group.get('active') is not None:
            normalized['active'] = _as_bool(group['active'])
        for key in ('version', 'unet'):
            if group.get(key) is not None:
                normalized[key] = str(group[key])
        groups.append(normalized)
    return groups


def _archive_data(groups, fields):
    # 本机文件存在性会变化，不属于配方。保留有依据的组边界、开关和版本。
    stack = [dict(group, loras=[{k: v for k, v in row.items() if k != 'local'}
                                for row in group['loras']]) for group in groups]
    data = {k: fields[k] for k in ('model_version', 'style_words', 'artist') if isinstance(fields.get(k), str)}
    return dict(data, groups=stack)


def _archive_line(data, structure):
    # 摘要绑定人可编辑的栈和逐行 CLIP 映射。改标题、置顶、备注或样图仍可用。
    lines = [line for line in structure.splitlines() if line.lstrip().startswith((
        '- **底模**', '## 启用', '## 未启用', '### ', '|', '- `', '<!-- intake-clip-map:', '- CLIP 权重差异'))]
    raw = json.dumps(data, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(',', ':')).encode()
    digest = hashlib.sha256(raw + b'\n' + '\n'.join(lines).encode()).hexdigest()
    return f'<!-- intake-stack-v1: {digest} {base64.b64encode(raw).decode()} -->'


def _read_archive(header, structure):
    markers = [line.strip() for line in structure.splitlines() if line.lstrip().startswith('<!-- intake-stack-')]
    if not markers:
        return {'archive_status': 'legacy'}
    if len(markers) != 1 or markers[0] not in header:
        return {'archive_status': 'conflict'}
    marker = markers[0]
    match = re.fullmatch(r'<!-- intake-stack-v1: [0-9a-f]{64} ([A-Za-z0-9+/=]+) -->', marker)
    if not match:
        return {'archive_status': 'conflict'}
    try:
        raw = json.loads(base64.b64decode(match[1], validate=True).decode())
        data = _archive_data(_normalize_groups(raw['groups']), raw)
        if marker == _archive_line(data, structure):
            data['archive_groups'] = data.pop('groups')
            return dict(archive_status='complete', **data)
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError, CliError):
        pass  # 不使用损坏、未知格式或与正文不符的隐藏分组。
    return {'archive_status': 'conflict'}

def _stage_label(stage: str) -> str:
    key = str(stage or "").strip().lower()
    if key in STAGE_LABEL:
        return STAGE_LABEL[key]
    if "moss" in key:
        return STAGE_LABEL["moss"]
    if "krea" in key or "k2" in key:
        return STAGE_LABEL["krea"]
    return f"{key} 段" if key else STAGE_LABEL["main"]

def _sampler_text(sampler: dict) -> str:
    parts = []
    steps = sampler.get("steps")
    if steps is not None:
        parts.append(f"steps {steps}")
    cfg = _as_float(sampler.get("cfg"))
    if cfg is not None and math.isfinite(cfg):
        parts.append(f"cfg {cfg:.1f}" if cfg == int(cfg) else f"cfg {cfg:g}")
    if sampler.get("sampler"):
        parts.append(str(sampler["sampler"]))
    if sampler.get("scheduler"):
        parts.append(str(sampler["scheduler"]))
    if sampler.get("seed") is not None:
        parts.append(f"seed {sampler['seed']}")
    return " / ".join(parts)

def _render_style_md(model: str, source: str, slug: str, date: str, positive: str,
                     negative: str, groups: list[dict], sampler: dict, image_rel: str,
                     title: str = "", trigger: str = "", note: str = "",
                     src_sha1: str = "", image_sha1: str = "", archive_fields=None) -> str:
    title_model = model or "未标注底模"
    head = _one_line(title) or f"{title_model} · {source or '未标注来源'} · {slug}（{date}）"
    lines = [f"# {head}", ""]
    if src_sha1:
        # 隐藏注释：sidecar 丢失/库目录移动后，仍能按源图精确判重；
        # image_sha1 用来确认样图没有被删除/覆盖。
        lines.append(f"<!-- intake-src-sha1: {src_sha1} -->")
    if image_sha1:
        lines.append(f"<!-- intake-image-sha1: {image_sha1} -->")
    lines.append(f"- **来源**：{_one_line(source)}")
    lines.append(f"- **底模**：{f'**{model}**' if model else ''}")
    lines.append(f"- **触发词**：{_one_line(trigger)}")
    lines.append("- **置顶**：否")
    lines.append("- **本地对照**：未检测")
    if image_rel:  # N9：没有样图（缺 Pillow / 写图失败）时整行省略，不写空值
        lines.append(f"- 示例图：{image_rel}")
    lines.append("")

    groups = _normalize_groups(groups)
    archive = _archive_data(groups, archive_fields or {})
    active_groups = [g for g in groups if g.get('active', True) and any(l["active"] for l in g["loras"])]
    if active_groups:
        lines.append("## 启用清单（分组）")
        lines.append("")
        last = len(active_groups) - 1
        for index, group in enumerate(active_groups):
            active = [l for l in group["loras"] if l["active"]]
            lines.append(f"### {_stage_label(group['stage'])}")
            lines.append("")
            if index == last:
                # 末段用 4 列表格（旧脚本 parse() 只认这种），权重单值
                lines.append("| # | LoRA | 权重 | 本地 |")
                lines.append("|---|---|---:|---|")
                for row, lora in enumerate(active, 1):
                    local = lora.get("local")
                    mark = "✅" if local is True else "❌" if local is False else "未检测"
                    lines.append(f"| {row} | `{lora['name']}` | {_fmt_w(lora['model_weight'])} | {mark} |")
            else:
                for lora in active:
                    lines.append(f"- `{lora['name']}` {_fmt_w(lora['model_weight'])}")
            lines.append("")

    inactive = [row for g in groups for row in g['loras'] if not g.get('active', True) or not row['active']]
    if inactive:
        lines.append("## 未启用（不计入复制串）")
        lines.append("")
        for lora in inactive:
            lines.append(f"- `{lora['name']}` {_fmt_w(lora['model_weight'])}")
        lines.append("")

    lines.append("## 正向提示词")
    lines.append("")
    lines.append("```")
    lines.append(positive)
    lines.append("```")
    lines.append("")
    lines.append("## 负向提示词")
    lines.append("")
    lines.append("```")
    lines.append(negative)
    lines.append("```")
    lines.append("")
    lines.append("## 备注")
    lines.append("")
    note_line = _one_line(note)
    if note_line:
        lines.append(f"- **备注**：{note_line}")
    # diff 行顺序必须与 md 目标行一致：先 active 表格，再未启用小节；
    # 否则同名同 model 的 active/inactive diff 会互相错配。
    ordered_loras = [row for g in active_groups for row in g['loras'] if row['active']] + inactive
    diffs = [
        f"`{lora['name']}` 模型 {_fmt_w(lora['model_weight'])} / CLIP {_fmt_w(lora['clip_weight'])}"
        for lora in ordered_loras
        if abs(lora["model_weight"] - lora["clip_weight"]) > 1e-9
    ]
    # 隐藏的逐行 CLIP 映射：同名同 model 的重复行/active-inactive 混排时，
    # 只靠可见 diff 无法知道哪一行对应哪个 CLIP；解析时按 md 行序一一对应。
    if ordered_loras:
        clip_map = ",".join(_fmt_w(lora["clip_weight"]) for lora in ordered_loras)
        lines.append(f"<!-- intake-clip-map: {clip_map} -->")
    lines.append("- CLIP 权重差异：" + ("；".join(diffs) if diffs else "无"))
    lines.append(f"- **采样**：{_sampler_text(sampler)}")
    lines.append("")
    lines.insert(2, _archive_line(archive, _structure_text('\n'.join(lines))))
    return "\n".join(lines)
