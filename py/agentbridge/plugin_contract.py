"""静态插件合同。安装、发现及逐个启用共用，不导入插件。"""
from __future__ import annotations

import json
import math
import re
from graphlib import CycleError, TopologicalSorter

from . import API_VERSION, __version__, permissions
from .permissions import ManifestError

PLUGIN_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,40}\Z")
CAP_NAME = re.compile(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}\Z")
VERSION = re.compile(r"[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(?:[.-][0-9A-Za-z.-]+)?")


def _number(value):
    result = float(value)
    if not math.isfinite(result):
        raise ValueError('非有限数值')
    return result


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('JSON 字段重复')
    return obj


def decode(text):
    return json.loads(text, parse_constant=_number, parse_float=_number, object_pairs_hook=_unique)


def _version(value):
    return type(value) is int and 1 <= value <= 65535


def _capability(value):
    return isinstance(value, str) and len(value) <= 128 and CAP_NAME.fullmatch(value)


def compatible(manifest):
    """Apply the same compatibility gates to inactive metadata and activation."""
    api = manifest.get('api', 1)
    if not _version(api) or api > API_VERSION:
        return False
    if manifest.get('id') not in permissions.OFFICIAL_PLUGINS and api != API_VERSION:
        return False
    if manifest.get('execution') == 'process' and api != API_VERSION:
        return False
    if 'sdk' in manifest and (type(manifest['sdk']) is not int or manifest['sdk'] != 1):
        return False
    minimum = manifest.get('min_framework_version')
    if minimum is not None:
        if not isinstance(minimum, str) or not VERSION.fullmatch(minimum):
            return False
        if tuple(map(int, minimum.split('-')[0].split('.')[:3])) > tuple(map(int, __version__.split('.')[:3])):
            return False
    return True


def validate(manifest, perms):
    pid = manifest["id"]
    if pid == "viewer":
        raise ManifestError("清单使用保留 ID")
    official = pid in permissions.OFFICIAL_PLUGINS
    if permissions.is_process_panel(manifest):
        if (manifest.get('execution') != 'process' or manifest.get('sdk') != 1
                or manifest.get('api') != 2
                or not isinstance(manifest.get('panel'), dict)):
            raise ManifestError('进程面板需要 API 2、SDK 1 和固定路由')
    elif 'panel' in manifest:
        raise ManifestError('面板声明不符合受审进程面板契约')
    if not official and manifest.get("api") != 2:
        raise ManifestError("第三方插件需要 API 版本 2")
    for key in ("version", "min_framework_version"):
        if not official and key in manifest and (not isinstance(manifest[key], str) or not VERSION.fullmatch(manifest[key])):
            raise ManifestError(f"清单 {key} 需要三段版本号")
    denied = {'python', 'git', 'shell', 'system', 'metrics', 'gallery'}
    if permissions.is_process_panel(manifest):
        denied.remove('python')  # Activation independently verifies the complete reviewed package.
    if not official and any((perms or {}).get(key) for key in denied):
        raise ManifestError("清单 permissions 申请了进程插件未开放的权限")
    if "data_version" in manifest and not _version(manifest['data_version']):
        raise ManifestError("清单 data_version 必须为正整数")
    if "sdk" in manifest:
        required = {"author", "version", "min_framework_version", "requires", "optional", "provides",
                    "permissions", "ui", "data_version", "health", "cleanup"}
        if type(manifest["sdk"]) is not int or manifest["sdk"] != 1:
            raise ManifestError("清单 sdk 版本不兼容")
        if (required - manifest.keys() or not isinstance(manifest.get("author"), str)
                or not manifest["author"].strip()
                or perms is None or not isinstance(manifest["ui"], dict)):
            raise ManifestError("清单 SDK 1 字段缺失或类型错误")
    provides = manifest.get("provides", {})
    if not isinstance(provides, dict) or len(provides) > 128 or any(
            not _capability(name) or not _version(version) for name, version in provides.items()):
        raise ManifestError("清单 provides 需要能力名与正整数版本的映射")
    for key in ("health", "cleanup"):
        value = manifest.get(key)
        if value is not None and (not _capability(value) or value not in provides):
            raise ManifestError(f"清单 {key} 必须引用已声明能力或为 null")
    identities = set()
    for key in ("requires", "optional"):
        refs = manifest.get(key, [])
        if not isinstance(refs, list) or len(refs) > 64:
            raise ManifestError(f"清单 {key} 必须是最多 64 项的数组")
        for ref in refs:
            if (not isinstance(ref, dict) or set(ref) != {"provider", "capability", "version"}
                    or not isinstance(ref["provider"], str) or not PLUGIN_ID.fullmatch(ref["provider"])
                    or ref["provider"] == pid or not _capability(ref["capability"]) or not _version(ref["version"])):
                raise ManifestError(f"清单 {key} 需要提供者、能力名及版本")
            identity = ref["provider"] + ":" + ref["capability"]
            if identity in identities:
                raise ManifestError("清单依赖重复或版本冲突")
            identities.add(identity)
    if set((perms or {}).get("capabilities", ())) - identities:
        raise ManifestError("清单 permissions.capabilities 需要声明相应依赖")
    if 'draw' in manifest:
        from . import draw_contract
        draw_contract.validate(manifest)


def order(candidates):
    """按强依赖拓扑排序，同层优先内置。循环和缺项在激活前检查。"""
    pending = {p.name: (p, m) for p, m in candidates}
    while pending:
        ready = []
        for pid, (_, manifest) in pending.items():
            refs = manifest.get("requires")
            if not isinstance(refs, list) or not any(
                    isinstance(ref, dict) and isinstance(ref.get("provider"), str)
                    and ref["provider"] in pending for ref in refs):
                ready.append(pid)
        if not ready:
            yield from pending.values()
            return
        for pid in sorted(ready, key=lambda name: name not in permissions.OFFICIAL_PLUGINS):
            yield pending.pop(pid)


def available(ref, loaded):
    return any(ctx.plugin_id == ref["provider"] and any(
        cap["name"] == ref["capability"] and cap["version"] == ref["version"] for cap in ctx._capabilities
    ) for ctx in loaded)


def missing(manifest, loaded):
    return any(not available(ref, loaded) for ref in manifest.get("requires", ()))


def creates_cycle(manifest, loaded):
    """热更新时旧提供者仍在，按候选替换后的图检查环。"""
    if not manifest.get('requires'):
        return False
    manifests = {ctx.plugin_id: ctx.manifest for ctx in loaded}
    manifests[manifest['id']] = manifest
    graph = {pid: [ref['provider'] for ref in meta.get('requires', ())] for pid, meta in manifests.items()}
    try:
        TopologicalSorter(graph).prepare()
    except CycleError:
        return True
    return False
