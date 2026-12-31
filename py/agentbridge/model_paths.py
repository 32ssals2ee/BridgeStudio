"""Read the local path subset of ComfyUI's extra_model_paths.yaml, without loading code."""
from __future__ import annotations

import json
import os
import re
import stat
from pathlib import Path

from . import pathsafe

MAX_BYTES = 128 * 1024
MAX_ROOTS = 64


def local_dir(path: Path) -> bool:
    """Check components before resolving. A junction above the leaf also redirects reads."""
    try:
        if not path.is_absolute() or path.drive.startswith("\\\\") or path == path.parent:
            return False
        for part in (*reversed(path.parents), path):
            info = part.lstat()
            if pathsafe.is_reparse_info(info) or not stat.S_ISDIR(info.st_mode):
                return False
        return not pathsafe.is_sensitive_path(path)
    except (ValueError, OSError):
        return False


def _scalar(raw: str) -> str:
    text = raw.strip()
    if text.startswith('"'):
        text = json.loads(text)
    elif text.startswith("'"):
        if len(text) < 2 or not text.endswith("'"):
            raise ValueError
        text = text[1:-1].replace("''", "'")
    elif text.startswith(('!', '&', '*', '{', '[', '>', '|')):
        raise ValueError
    if not text or not text.isprintable() or len(text) > 1024:
        raise ValueError
    return text


def _group(lines):
    # Only two levels of mappings and scalar paths, literal blocks or lists.
    fields = {}
    indent = lines[0][0]
    block = None
    for depth, line in lines:
        if depth > indent or (depth == indent and line.startswith('- ')):
            if block is None:
                raise ValueError
            fields[block].append(_scalar(line.removeprefix('- ')))
            continue
        key, sep, value = line.partition(':')
        key = key.strip()
        if depth != indent or not sep or not re.fullmatch(r'[\w-]+', key) or key in fields:
            raise ValueError
        value = value.strip()
        block = None
        if value in ('', '|', '|-', '|+'):
            block = key
            fields[key] = []
        elif value.startswith('[') and value.endswith(']'):
            fields[key] = [_scalar(v) for v in value[1:-1].split(',') if v.strip()]
        else:
            fields[key] = _scalar(value).splitlines()
    return fields


def _groups(text):
    group = None
    lines = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith('#') or line in ('---', '...'):
            continue
        line = re.split(r'\s+#', line, maxsplit=1)[0].rstrip()
        depth = len(raw) - len(raw.lstrip(' '))
        if depth == 0:
            if lines:
                yield group, lines
            lines = []
            group = line[:-1].strip() if line.endswith(':') else None
        else:
            lines.append((depth, line))
    if lines or (not group and text.strip() and not text.lstrip().startswith('#')):
        yield group, lines


def _path(base, raw):
    value = os.path.expandvars(os.path.expanduser(raw))
    if value.startswith(('\\\\', '//')) or ':' in os.path.splitdrive(value)[1]:
        raise ValueError
    return Path(os.path.abspath(base / value))


def extra_roots(cfg: dict, warnings: list[str] | None = None) -> list[dict]:
    """Return typed read-only roots in config order. Never infer a writable override."""
    from .models_ops import canonical_category

    if not cfg.get('comfy_dir') or cfg.get('remote') or cfg.get('ssh'):
        return []
    if warnings is None:
        warnings = []
    try:
        base = _path(Path.cwd(), cfg['comfy_dir'])
        if not local_dir(base):
            return []
        file = base / 'extra_model_paths.yaml'
        info = file.lstat()
        if pathsafe.is_reparse_info(info) or not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            raise ValueError
        with file.open('rb') as stream:
            data = stream.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise ValueError
        text = data.decode('utf-8-sig')
    except FileNotFoundError:
        return []
    except (OSError, ValueError):
        warnings.append('无法读取 extra_model_paths.yaml，请检查文件类型、编码或大小。')
        return []

    roots = []
    seen = set()
    for group, lines in _groups(text):
        try:
            if not group or not lines or group.startswith(('!', '&', '*')):
                raise ValueError
            fields = _group(lines)
            parent, = fields.pop('base_path', ['.'])
            default, = fields.pop('is_default', ['false'])
            folder = _path(base, parent)
            for key, values in fields.items():
                category = canonical_category(key)
                if not category:
                    continue
                if not values:
                    warnings.append(f'{group} 的 {key} 没有填写路径。')
                for raw in values:
                    path = _path(folder, raw)
                    if path in seen:
                        continue
                    if len(seen) >= MAX_ROOTS:
                        warnings.append('外置模型目录过多，仅检查前 64 个。')
                        return roots
                    seen.add(path)
                    if not local_dir(path):
                        warnings.append(f'{group} 的 {key} 目录不可用：{path}')
                        continue
                    roots.append(dict(path=path, category=category, group=group,
                                      is_default=default.casefold() in ('true', 'yes', 'on', '1')))
        except (ValueError, OSError):
            warnings.append(f'extra_model_paths.yaml 中的 {group or "未命名"} 分组格式有误，请检查路径。')
    return roots
