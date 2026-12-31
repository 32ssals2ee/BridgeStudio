"""本地插件包安装与版本回滚（K-21）。

只接受本机管理员上传的 zip，严格安全解包（拒绝路径遍历、符号链接/特殊文件、
重复名、越界/超限/加密条目），校验 manifest 后安装到 plugins/<id>/；
已有非本工具托管的插件（预装/内置）一律拒绝覆盖。旧版本归档到
`.state/plugin_backups/<id>/`，可按记录回滚。
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import stat
import time
import uuid
import zipfile
from contextlib import contextmanager
from pathlib import Path

from . import __version__, config, permissions, plugin_settings
from .filelock import FileLock, atomic_write_json
from .output import CliError

MAX_ARCHIVE_BYTES = 8 * 1024 * 1024
MAX_TOTAL_BYTES = 64 * 1024 * 1024
MAX_FILES = 2000
MAX_PATH_LEN = 240
_RESERVED = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$", re.I)
_BAD_CHARS = re.compile(r'[\x00-\x1f<>:"|?*]')


def _bad(msg: str, hint: str = "") -> CliError:
    return CliError("bad_param", msg, hint=hint)


def _state_root() -> Path:
    # 插件注册表/备份/暂存属于全局插件根，不随当前实例切换（K-21）。
    return config.global_state_dir()


def _registry_path() -> Path:
    return _state_root() / "plugin_registry.json"


@contextmanager
def _registry_lock():
    try:
        lock = FileLock(_state_root() / "plugin_registry.lock", timeout=3, required=True)
        lock.acquire()
    except OSError as exc:
        raise CliError("plugin_error", f"无法锁定插件登记表：{type(exc).__name__}") from exc
    try:
        yield
    finally:
        lock.release()


def _registry_load() -> dict:
    path = _registry_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return {"packages": {}}
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise CliError("plugin_error", f"插件登记表不可读：{type(exc).__name__}") from None
    if not isinstance(data, dict) or not isinstance(data.get("packages"), dict):
        raise CliError("plugin_error", "插件登记表格式无效")
    return data


def _package_record(registry, pid):
    if pid not in registry["packages"]:
        return None
    record = registry["packages"][pid]
    if (not isinstance(record, dict) or not isinstance(record.get("version"), str)
            or not record["version"] or not isinstance(record.get("previous"), list)):
        raise CliError("plugin_error", "插件登记记录格式无效")
    for item in record["previous"]:
        if (not isinstance(item, dict) or not isinstance(item.get("version"), str)
                or not isinstance(item.get("backup"), str) or not item["backup"].strip()):
            raise CliError("plugin_error", "插件登记历史格式无效")
    return record


def _registry_save(data: dict) -> None:
    atomic_write_json(_registry_path(), data)


def _plugins_root() -> Path:
    return Path(config.load()["_root"]) / "plugins"


def _hidden_swap(target: Path, label: str) -> Path:
    return target.with_name(f".{target.name}.{label}-{uuid.uuid4().hex[:8]}")


def _publish_tree(source: Path, target: Path, registry: dict, warnings: list) -> None:
    # 先在目标卷完成复制；登记提交前，旧目录始终可用同卷改名恢复。
    staged = _hidden_swap(target, "staging")
    old = _hidden_swap(target, "previous") if target.exists() else None
    moved = published = False
    try:
        shutil.copytree(source, staged, symlinks=False)
        if old is not None:
            os.replace(target, old)
            moved = True
        os.replace(staged, target)
        published = True
        _registry_save(registry)
    except BaseException as primary:
        try:
            if published:
                os.replace(target, staged)
            if moved:
                os.replace(old, target)
            if staged.exists():
                shutil.rmtree(staged)
        except OSError as recovery:
            raise CliError("plugin_error", f"插件换代失败（{type(primary).__name__}），"
                           f"恢复或清理失败：{type(recovery).__name__}") from primary
        raise
    if moved:
        try:
            shutil.rmtree(old)
        except OSError as exc:
            warnings.append(f"旧版本交换目录清理失败：{type(exc).__name__}")


def _validate_entry(info: zipfile.ZipInfo, names_seen: set[str]) -> str:
    name = info.filename
    if not isinstance(name, str) or not name or "\x00" in name:
        raise _bad("压缩包包含非法文件名")
    if "\\" in name:
        raise _bad(f"压缩包条目路径含反斜杠：{name[:80]}")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name) or name.startswith("//"):
        raise _bad(f"压缩包条目为绝对路径：{name[:80]}")
    encrypted = bool(info.flag_bits & 0x1)
    if encrypted:
        raise _bad("不支持加密的压缩包条目")
    mode = (info.external_attr >> 16) & 0xFFFF
    file_type = stat.S_IFMT(mode) if mode else 0
    if file_type in (stat.S_IFLNK, stat.S_IFCHR, stat.S_IFBLK, stat.S_IFIFO, stat.S_IFSOCK):
        raise _bad(f"压缩包包含链接或特殊文件：{name[:80]}")
    is_dir = name.endswith("/")
    normalized = name.rstrip("/") if is_dir else name
    if is_dir and file_type not in (0, stat.S_IFDIR):
        raise _bad(f"目录条目类型不合法：{name[:80]}")
    if not is_dir and file_type not in (0, stat.S_IFREG):
        raise _bad(f"条目不是普通文件：{name[:80]}")
    if not normalized:
        raise _bad(f"压缩包条目路径不合法：{name[:80]}")
    parts = normalized.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            raise _bad(f"压缩包条目路径越界：{name[:80]}")
        if _BAD_CHARS.search(part) or part.endswith((" ", ".")):
            raise _bad(f"压缩包条目含非法字符：{name[:80]}")
        if _RESERVED.match(part):
            raise _bad(f"压缩包条目使用系统保留名：{name[:80]}")
    if len(normalized) > MAX_PATH_LEN:
        raise _bad("压缩包条目路径过长")
    key = normalized.casefold()
    if key in names_seen:
        raise _bad(f"压缩包包含重复条目：{name[:80]}")
    names_seen.add(key)
    if not is_dir and info.file_size > MAX_TOTAL_BYTES:
        raise _bad(f"条目过大：{name[:80]}")
    return normalized


def _extract_zip(data: bytes, staging: Path) -> tuple[str, list[str]]:
    names_seen: set[str] = set()
    skipped = []
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, OSError):
        raise _bad("不是有效的 zip 压缩包") from None
    with zf:
        infos = zf.infolist()
        if not infos:
            raise _bad("压缩包为空")
        if len(infos) > MAX_FILES:
            raise _bad(f"压缩包文件数超过上限 {MAX_FILES}")
        total = sum(max(0, i.file_size) for i in infos)
        if total > MAX_TOTAL_BYTES:
            raise _bad(f"压缩包解压后超过上限 {MAX_TOTAL_BYTES // (1024 * 1024)} MB")
        entries = []
        for info in infos:
            normalized = _validate_entry(info, names_seen)
            entries.append((info, normalized))
        names = {n for _, n in entries}
        # 支持 zip 内多一层顶级目录（且只有一层）
        prefix = ""
        if "manifest.json" not in names:
            tops = {n.split("/", 1)[0] for n in names}
            if len(tops) == 1:
                top = next(iter(tops))
                if f"{top}/manifest.json" in names:
                    prefix = top + "/"
            if not prefix:
                raise _bad("压缩包根目录缺少 manifest.json")
        written = 0
        actual_total = 0
        staging_real = os.path.realpath(str(staging))
        for info, normalized in entries:
            src_name = info.filename
            rel = src_name[len(prefix):] if prefix and src_name.startswith(prefix) else src_name
            if not rel:
                continue
            if src_name.endswith("/"):
                dest = Path(staging_real, rel)
                if not _within(staging_real, dest):
                    raise _bad("压缩包条目越界")
                dest.mkdir(parents=True, exist_ok=True)
                continue
            dest = Path(staging_real, rel)
            if not _within(staging_real, dest) or dest.is_symlink():
                raise _bad("压缩包条目越界")
            dest.parent.mkdir(parents=True, exist_ok=True)
            parent_real = os.path.realpath(str(dest.parent))
            if not _within(staging_real, parent_real):
                raise _bad("压缩包条目父目录越界")
            with zf.open(info) as src, open(dest, "wb") as dst:
                while True:
                    chunk = src.read(64 * 1024)
                    if not chunk:
                        break
                    actual_total += len(chunk)
                    if actual_total > MAX_TOTAL_BYTES:
                        raise _bad("压缩包实际解压大小超限")
                    dst.write(chunk)
            written += 1
            if rel.endswith(".py"):
                try:
                    compile(dest.read_bytes().decode("utf-8-sig"), rel, "exec")
                except (SyntaxError, UnicodeDecodeError) as exc:
                    skipped.append(f"{rel}: {type(exc).__name__}")
        if skipped:
            raise _bad("插件包内 Python 文件语法错误：" + "; ".join(skipped[:3]))
        if not (staging_real and (Path(staging_real) / "manifest.json").is_file()):
            raise _bad("压缩包缺少 manifest.json")
    return prefix, [n for _, n in entries]


def _within(root: str, target: Path) -> bool:
    try:
        real = os.path.realpath(str(target))
        return real == root or real.startswith(root + os.sep)
    except (OSError, ValueError):
        return False


def _validate_package_manifest(staging: Path) -> dict:
    manifest_path = staging / "manifest.json"
    if manifest_path.is_symlink() or not manifest_path.is_file() or manifest_path.stat().st_size > 64 * 1024:
        raise _bad("manifest.json 不可用")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except Exception:
        raise _bad("manifest.json 不是合法 JSON") from None
    if not isinstance(manifest, dict):
        raise _bad("manifest.json 必须是对象")
    pid = manifest.get("id")
    if not isinstance(pid, str) or not re.match(r"^[a-z0-9][a-z0-9_-]{0,40}\Z", pid):
        raise _bad("manifest.id 不合法（小写字母/数字/下划线/连字符）")
    if manifest_path.parent.name != staging.name:
        pass
    version = manifest.get("version")
    if not isinstance(version, str) or not re.match(r"^\d+\.\d+\.\d+([.-][0-9A-Za-z.-]+)?$", version):
        raise _bad("manifest.version 必须是 major.minor.patch 形式")
    api = manifest.get("api")
    if type(api) is not int or not 1 <= api <= 2:
        raise _bad("manifest.api 必须是 1 或 2")
    minver = manifest.get("min_framework_version")
    if minver is not None:
        if not isinstance(minver, str):
            raise _bad("min_framework_version 必须是字符串")
        from .plugins import _version_tuple
        if _version_tuple(minver) > _version_tuple(__version__):
            raise _bad(f"插件要求框架 >= {minver}，当前 {__version__}")
    mode = manifest.get("execution", "inprocess")
    if mode not in ("inprocess", "process"):
        raise _bad("manifest.execution 只能是 inprocess 或 process")
    entry = manifest.get("entry") or "plugin.py"
    if not isinstance(entry, str) or not entry or entry.startswith(("/", "\\")) or ".." in entry:
        raise _bad("manifest.entry 不合法")
    entry_path = staging / entry
    if entry_path.is_symlink() or not entry_path.is_file() or not _within(os.path.realpath(str(staging)), entry_path):
        raise _bad(f"入口文件不存在：{entry}")
    # 清单扩展字段按宿主规则校验（失败即拒绝安装）
    try:
        permissions.validate_permissions(manifest.get("permissions"))
        plugin_settings.validate_schema(manifest.get("settings"))
    except (permissions.ManifestError, plugin_settings.SettingsSchemaError) as exc:
        raise _bad(f"插件清单校验失败：{exc}") from None
    return manifest


def _install_local_unlocked(data: bytes, *, confirm: bool = False, upgrade: bool = False) -> dict:
    if confirm is not True:
        raise _bad("安装本地插件包需要 confirm: true")
    if not isinstance(data, (bytes, bytearray)):
        raise _bad("缺少压缩包数据")
    if not data or len(data) > MAX_ARCHIVE_BYTES:
        raise _bad(f"压缩包大小必须在 1 字节到 {MAX_ARCHIVE_BYTES // (1024 * 1024)} MB 之间")
    staging_root = _state_root() / "plugin-staging"
    staging_root.mkdir(parents=True, exist_ok=True)
    staging = staging_root / uuid.uuid4().hex[:12]
    staging.mkdir(parents=True, exist_ok=False)
    try:
        _prefix, names = _extract_zip(bytes(data), staging)
        manifest = _validate_package_manifest(staging)
        pid = manifest["id"]
        # viewer 已并入工作台，旧 id 仍保留，门面不再授予它内置权限。
        if pid == "viewer" or permissions.is_trusted(pid):
            raise CliError("forbidden",
                           f"插件 {pid} 是内置插件 id，不能通过本地包安装或替换。",
                           hint="内置插件即使已卸载也保留原 id，请使用新的插件 id。")
        target = _plugins_root() / pid
        registry = _registry_load()
        managed = _package_record(registry, pid)
        warnings = []
        if manifest.get("permissions") is None:
            warnings.append("未声明 permissions：门面能力按最严格处理（高风险能力会被拒绝）")
        if target.exists():
            if not managed:
                raise CliError("forbidden",
                               f"插件 {pid} 是预装/内置插件或不受本工具托管，拒绝覆盖。",
                               hint="第三方插件请使用新的插件 id。")
            if not upgrade:
                raise CliError("already_exists", f"插件 {pid} 已安装。",
                               hint="升级本地插件包请带 upgrade: true。")
        if not _within(os.path.realpath(str(_plugins_root())), target):
            raise _bad("插件目录越界")
        backup_rel = ""
        version_old = None
        if target.exists():
            version_old = str(managed.get("version") or "")
            backups = _state_root() / "plugin_backups" / pid
            backups.mkdir(parents=True, exist_ok=True)
            bname = f"{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}-{version_old or 'unknown'}-{uuid.uuid4().hex[:4]}"
            bdir = backups / bname
            from .plugins import _check_tree_no_links
            _check_tree_no_links(target)
            shutil.copytree(target, bdir, symlinks=False)
            backup_rel = str(bdir)
        previous = list(managed["previous"]) if managed else []
        if backup_rel:
            previous.append({"version": version_old or "", "backup": backup_rel,
                             "archived_at": time.time()})
        generation = uuid.uuid4().hex
        registry["packages"][pid] = {
            "generation": generation,
            "version": manifest["version"],
            "installed_at": time.time(),
            "previous": previous[-3:],
        }
        _publish_tree(staging, target, registry, warnings)
        return {"id": pid, "version": manifest["version"], "installed": True, "generation": generation,
                "_prior_record": managed,
                "upgraded": bool(backup_rel), "backup": backup_rel, "files": len(names),
                "warnings": warnings}
    except CliError:
        raise
    except OSError as exc:
        raise CliError("plugin_error", f"安装失败：{type(exc).__name__}") from exc
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)


def install_local(data: bytes, *, confirm: bool = False, upgrade: bool = False) -> dict:
    with _registry_lock():
        return _install_local_unlocked(data, confirm=confirm, upgrade=upgrade)


def _check_generation(record, expected):
    if expected is not None and (not isinstance(record, dict) or record.get("generation") != expected):
        raise CliError("plugin_error", "插件登记已变更，拒绝撤销其他安装")


def _rollback_local_unlocked(plugin_id: str, *, confirm: bool, expected: str | None, prior_record) -> dict:
    if confirm is not True:
        raise _bad("回滚插件需要 confirm: true")
    if not isinstance(plugin_id, str) or not re.match(r"^[a-z0-9][a-z0-9_-]{0,40}\Z", plugin_id):
        raise _bad("插件 ID 不合法")
    registry = _registry_load()
    record = _package_record(registry, plugin_id)
    _check_generation(record, expected)
    if not isinstance(record, dict) or not record.get("previous"):
        raise CliError("not_found", f"插件 {plugin_id} 没有可回滚的历史版本")
    prev = record["previous"][-1]
    backup = Path(str(prev.get("backup") or ""))
    state_root = _state_root().resolve()
    try:
        backup_real = Path(os.path.realpath(str(backup)))
    except (OSError, ValueError):
        raise CliError("not_found", "历史版本备份目录不存在")
    if not backup_real.is_dir() or not (backup_real == state_root or state_root in backup_real.parents):
        raise CliError("not_found", "历史版本备份目录不存在或不在状态目录内")
    target = _plugins_root() / plugin_id
    if not target.exists():
        raise CliError("not_found", f"当前插件目录不存在：{plugin_id}")
    from .plugins import _check_tree_no_links
    if not _within(os.path.realpath(str(_plugins_root())), target):
        raise _bad("插件目录越界")
    _check_tree_no_links(target)
    _check_tree_no_links(backup_real)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    current_backup = _state_root() / "plugin_backups" / plugin_id / f"{stamp}-rollback-{uuid.uuid4().hex[:4]}"
    current_backup.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(target, current_backup, symlinks=False)
    previous = list(record.get("previous") or [])
    previous.pop()
    record["version"] = str(prev.get("version") or "")
    record["previous"] = previous
    record["generation"] = uuid.uuid4().hex
    record["rolled_back_at"] = time.time()
    # 失败升级的补偿应精确还原原登记，不能丢掉发布时被三条上限挤出的历史。
    if expected is not None and prior_record is not None:
        record = prior_record
    registry["packages"][plugin_id] = record
    warnings = []
    _publish_tree(backup_real, target, registry, warnings)
    return {"id": plugin_id, "version": record["version"], "rolled_back": True,
            "backup": str(current_backup), "warnings": warnings}


def rollback_local(plugin_id: str, *, confirm: bool = False, expected: str | None = None, prior_record=None) -> dict:
    with _registry_lock():
        return _rollback_local_unlocked(plugin_id, confirm=confirm, expected=expected, prior_record=prior_record)


def registry_snapshot() -> dict:
    # 原子替换保证读者只看到完整版本；只读诊断不创建锁文件。
    return {"packages": _registry_load()["packages"]}


def discard_install(plugin_id: str, *, expected: str | None = None) -> dict:
    """撤销刚装入但加载失败的新插件：隔离目录后再提交登记。"""
    with _registry_lock():
        registry = _registry_load()
        record = _package_record(registry, plugin_id)
        _check_generation(record, expected)
        if not isinstance(record, dict):
            return {"id": plugin_id, "discarded": False}
        if record.get("previous"):
            return {"id": plugin_id, "discarded": False, "reason": "has_previous"}
        target = _plugins_root() / plugin_id
        quarantine = _hidden_swap(target, "discarding")
        if target.is_dir():
            os.replace(target, quarantine)
        next_registry = dict(registry)
        next_registry["packages"] = dict(registry["packages"])
        next_registry["packages"].pop(plugin_id, None)
        try:
            _registry_save(next_registry)
        except BaseException:
            if quarantine.exists() and not target.exists():
                os.replace(quarantine, target)
            raise
        warnings = []
        if quarantine.exists():
            try:
                shutil.rmtree(quarantine)
            except OSError as exc:
                warnings.append(f"撤销目录清理失败：{type(exc).__name__}")
        result = {"id": plugin_id, "discarded": True}
        if warnings:
            result["warnings"] = warnings
        return result
