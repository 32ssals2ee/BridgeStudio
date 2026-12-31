"""本机离线仓库。索引只提供候选，包内容与可信来源由安装器独立验证。"""
from __future__ import annotations

import hashlib
import os
import re
import stat
import tempfile
import zipfile
from pathlib import Path

from . import __version__, config, pathsafe, permissions, plugin_contract, plugin_packages, plugins
from .output import CliError

_MAX_INDEX_BYTES = 1024 * 1024
_MAX_PACKAGES = 1024
_ZIP_NAME = re.compile(r"[a-z0-9_][a-z0-9_.-]{0,195}\.zip", re.ASCII | re.I)
_SHA256 = re.compile(r"[0-9a-fA-F]{64}")


def _read(path: Path, limit: int, *, optional=False) -> bytes | None:
    try:
        folders = {}
        for folder in (path.parent.parent, path.parent):
            info = folder.lstat()
            if pathsafe.is_reparse_info(info) or not stat.S_ISDIR(info.st_mode):
                raise CliError("forbidden", "插件仓库目录不安全")
            folders[folder] = info
        info = path.lstat()
        if pathsafe.is_reparse_info(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise CliError("forbidden", "插件仓库只接受无链接的普通文件")
        if not 0 < info.st_size <= limit:
            raise CliError("bad_param", "插件仓库文件为空或超过大小限制")
        with path.open("rb") as stream:
            # 打开前目录或文件可能被并发替换，在读取内容前复核同一对象。
            if any(not os.path.samestat(before, folder.lstat()) for folder, before in folders.items()):
                raise CliError("plugin_error", "插件仓库目录已替换，请刷新")
            opened = os.fstat(stream.fileno())
            if not os.path.samestat(info, opened) or opened.st_nlink != 1:
                raise CliError("plugin_error", "插件仓库文件已替换，请刷新")
            data = stream.read(info.st_size + 1)
        if len(data) != info.st_size:
            raise CliError("plugin_error", "插件仓库文件大小已变，请刷新")
        return data
    except FileNotFoundError:
        if optional:
            return None
        raise CliError("not_found", "插件仓库中缺少指定包") from None
    except OSError as exc:
        raise CliError("plugin_error", "插件仓库读取失败") from exc


def _valid_version(value) -> bool:
    return isinstance(value, str) and len(value) <= 64 and bool(plugin_contract.VERSION.fullmatch(value))


def valid_filename(filename) -> bool:
    return (isinstance(filename, str) and bool(_ZIP_NAME.fullmatch(filename))
            and not plugin_packages._RESERVED.fullmatch(filename))


def _draw_metadata(row):
    """索引和实际清单共用的公开投影，不含文件映射、设置值或代码。"""
    from . import draw_contract
    rows = row['draw']
    sdk = row.get('sdk')
    if (not isinstance(rows, list) or not 1 <= len(rows) <= 32 or type(sdk) is not int or sdk < 1
            or 'min_framework_version' not in row or not isinstance(row.get('permissions'), dict)):
        raise ValueError('抽取索引缺少版本或权限')
    entries = {}
    for item in rows:
        name = draw_contract.declaration_name(item)
        if name in entries or item.get('provider', row['id']) != row['id']:
            raise ValueError('抽取能力重复或提供者不符')
        entries[name] = dict(kind=item['kind'], id=item['id'], version=item['version'],
                             protocol=item['protocol'], supports=sorted(item['supports']))
    return dict(api=row['api'], min_framework_version=row['min_framework_version'], sdk=sdk,
                permissions=permissions.validate_permissions(row['permissions']),
                draw=[entries[key] for key in sorted(entries)])


def draw_package(data: bytes) -> dict:
    """从已选择的 ZIP 提取实际声明。只走安装器的静态检查。"""
    if not 0 < len(data) <= plugin_packages.MAX_ARCHIVE_BYTES:
        raise CliError('bad_param', '抽取包为空或超过大小限制')
    with tempfile.TemporaryDirectory(prefix='draw-package-') as temp:
        folder = Path(temp)
        try:
            _, wrapped = plugin_packages._extract_zip(data, folder)
        except zipfile.BadZipFile as exc:
            raise CliError('bad_param', '抽取包 ZIP 损坏') from exc
        if wrapped:
            raise CliError('bad_param', '抽取索引需要第三方插件 ZIP')
        manifest = plugin_packages._validate_package_manifest(folder)
    if 'draw' not in manifest:
        raise CliError('bad_param', '索引声明了抽取扩展，但插件清单没有 draw')
    return dict(id=manifest['id'], version=manifest['version'], **_draw_metadata(manifest))


def draw_entry(filename: str, data: bytes) -> dict:
    row = dict(file=filename, sha256=hashlib.sha256(data).hexdigest(), **draw_package(data))
    _entry(row)
    return row


def _entry(row) -> dict:
    if not isinstance(row, dict):
        raise CliError("bad_param", "插件索引条目需要对象")
    pid, version, digest = row.get("id"), row.get("version"), row.get("sha256")
    filename, api = row.get("file"), row.get("api")
    minimum = row.get("min_framework_version", "0.0.0")
    if not isinstance(pid, str) or not plugin_contract.PLUGIN_ID.fullmatch(pid):
        raise CliError("bad_param", "插件索引 ID 不合法")
    if pid in permissions.CORE_PLUGINS or pid == "viewer" or plugin_packages._RESERVED.fullmatch(pid):
        raise CliError("forbidden", "插件仓库不能分发核心或保留 ID")
    if not _valid_version(version) or not _valid_version(minimum) or type(api) is not int or api < 1:
        raise CliError("bad_param", "插件索引版本或 API 不合法")
    if not isinstance(digest, str) or not _SHA256.fullmatch(digest):
        raise CliError("bad_param", "插件索引 SHA-256 不合法")
    if not valid_filename(filename):
        raise CliError("bad_param", "插件索引只接受同目录 ZIP 文件名")
    official = pid in permissions.OFFICIAL_PLUGINS
    api_ok = api <= plugins.API_VERSION if official else api == plugins.API_VERSION
    compatible = api_ok and plugins._version_tuple(minimum) <= plugins._version_tuple(__version__)
    entry = dict(id=pid, version=version, sha256=digest.lower(), file=filename, compatible=compatible,
                 official=official)
    if 'draw' in row:
        try:
            metadata = _draw_metadata(row)
        except ValueError:
            entry.update(compatible=False, metadata_error='抽取声明或权限无效，请用作者工具重新生成索引')
        else:
            entry.update(metadata)
            entry['compatible'] = (compatible and not official and metadata['sdk'] == 1
                                   and all(item['protocol'] == 1 for item in metadata['draw']))
    return entry


def _index(root: Path) -> list[dict]:
    data = _read(root / "index.json", _MAX_INDEX_BYTES, optional=True)
    if data is None:
        return []
    try:
        doc = plugin_contract.decode(data.decode("utf-8-sig"))
    except (ValueError, RecursionError) as exc:
        raise CliError("bad_param", "插件索引 JSON 无效") from exc
    if not isinstance(doc, dict) or type(doc.get("version")) is not int or doc["version"] != 1:
        raise CliError("bad_param", "插件索引格式版本不支持")
    rows = doc.get("packages")
    if not isinstance(rows, list) or len(rows) > _MAX_PACKAGES:
        raise CliError("bad_param", "插件索引 packages 列表无效或过长")
    entries = [_entry(row) for row in rows]
    if len({(row["id"], row["version"]) for row in entries}) != len(entries):
        raise CliError("bad_param", "插件索引同一 ID 的版本重复")
    return entries


def listing(catalog) -> list[dict]:
    installed = {row["id"]: row.get("version") for row in catalog if row.get("status") != "removed"}
    entries = _index(config.global_state_root() / "plugin_repository")
    for row in entries:
        del row["file"]
        if 'draw' in row:
            row['permissions'] = permissions.summary(row['permissions'], trusted=False)
        current = installed.get(row["id"])
        row["installed"] = row["id"] in installed
        row["update"] = (_valid_version(current)
                         and plugins._version_tuple(row["version"]) > plugins._version_tuple(current))
    return entries


def read_package(pid, version, sha256) -> bytes:
    root = config.global_state_root() / "plugin_repository"
    for row in _index(root):
        if (row["id"], row["version"], row["sha256"]) != (pid, version, sha256):
            continue
        if row.get('metadata_error'):
            raise CliError('bad_param', row['metadata_error'])
        if not row["compatible"]:
            raise CliError("bad_param", "插件版本与当前宿主不兼容")
        data = _read(root / row["file"], plugin_packages.MAX_ARCHIVE_BYTES)
        if hashlib.sha256(data).hexdigest() != sha256:
            raise CliError("bad_param", "插件包 SHA-256 与索引不一致")
        if 'draw' in row:
            actual = draw_package(data)
            if any(row[key] != value for key, value in actual.items()):
                raise CliError('bad_param', '索引与包内清单的抽取能力、版本或权限不一致，请重新生成索引并刷新')
        return data
    raise CliError("not_found", "插件索引中没有匹配的 ID、版本和摘要，请刷新")
