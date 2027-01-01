"""本地插件包安装与版本回滚（K-21）。

处理本机管理员确认的 ZIP 和本地归档，严格安全解包（拒绝路径遍历、符号链接/特殊文件、
重复名、越界/超限/加密条目），校验 manifest 后安装到 plugins/<id>/；
发行扩展需独立校验受信安装清单，核心与未托管的社区目录禁止覆盖。旧版本归档到
`.state/plugin_backups/<id>/`，可按记录回滚。
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import stat
import tempfile
import time
import zipfile
import zlib
from contextlib import ExitStack, contextmanager
from pathlib import Path

from . import __version__, config, pathsafe, permissions, plugin_contract, plugin_logs
from . import plugin_settings, plugins
from .filelock import FileLock, atomic_write_json
from .output import CliError
from .plugin_catalog import _metadata

MAX_ARCHIVE_BYTES = 8 * 1024 * 1024
MAX_TOTAL_BYTES = 64 * 1024 * 1024
MAX_FILES = 2000
MAX_PATH_LEN = 240
_RESERVED = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$", re.I)
_BAD_CHARS = re.compile(r'[\x00-\x1f<>:"|?*]')
_VERSION = plugin_contract.VERSION


def _bad(msg: str, hint: str = "") -> CliError:
    return CliError("bad_param", msg, hint=hint)


def _registry_save(data: dict) -> None:
    atomic_write_json(plugins._registry_path(), data)


def registry_snapshot() -> dict:
    return plugins.registry_snapshot()


def _digest(directory):
    contents = json.dumps(plugins._tree_digest(directory), separators=(',', ':')).encode()
    return hashlib.sha256(contents).hexdigest()


def _verify_digest(directory, record):
    # 旧登记只有版本和历史记录。下一次版本切换会补齐目录摘要。
    if 'tree_sha256' in record and _digest(directory) != record['tree_sha256']:
        raise _bad('插件目录与登记摘要不一致')


def _bundled_record(directory, previous):
    from . import plugin_receipt
    plugin_receipt.verify_tree(directory, directory.name, directory.parent.parent)
    manifest = _validate_package_manifest(directory, official_id=directory.name)
    return dict(version=manifest['version'], data_version=manifest.get('data_version', 1), previous=previous,
                official=True, source='bundled', tree_sha256=_digest(directory), installed_at=time.time())


def verify_official(directory, registry):
    pid = directory.name
    if pid in registry['removed']:
        raise _bad('扩展已卸载，请从插件管理装回')
    record = registry['packages'].get(pid)
    if not record:
        return
    if record.get('official') is not True or not record.get('tree_sha256'):
        raise _bad('本地包登记与发行插件 ID 冲突')
    if _digest(directory) == record['tree_sha256']:
        return
    # 桌面升级可能已替换原装文件。只接纳与当前受信发行清单完全吻合的目录。
    with _registry_change() as current:
        if current['packages'].get(pid) != record:
            raise _bad('插件登记已变化，请刷新')
        updated = _bundled_record(directory, record['previous'])
        if updated['data_version'] < record.get('data_version', 1):
            raise _bad('发行扩展不支持现有私有数据版本')
        current['packages'][pid] = updated
        _registry_save(current)
        registry['packages'][pid] = updated


def verify_installed(directory, registry=None):
    if registry is None:
        registry = plugins._registry_load()
    if directory.name in registry['removed']:
        raise _bad('扩展已卸载，请从插件管理装回')
    record = registry['packages'].get(directory.name)
    if record:
        _verify_digest(directory, record)
    return bool(record)


def _validate_entry(info: zipfile.ZipInfo, names_seen: set[str]) -> str:
    name = info.filename
    if not isinstance(name, str) or not name or info.orig_filename != name or "\x00" in name:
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
    if any(part.casefold() == '__pycache__' for part in parts) or name.lower().endswith(('.pyc', '.pyo')):
        raise _bad('插件包不能包含 Python 字节码缓存')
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


def _extract_zip(data: bytes, staging: Path) -> tuple[int, bool]:
    names_seen: set[str] = set()
    skipped = []
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, OSError, UnicodeDecodeError, NotImplementedError):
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
        names = {_validate_entry(info, names_seen) for info in infos}
        # 支持 zip 内多一层顶级目录（且只有一层）
        prefix = ""
        wrapped = 'PLUGIN_PACKAGE.json' in names and 'manifest.json' not in names
        if not wrapped and "manifest.json" not in names:
            tops = {n.split("/", 1)[0] for n in names}
            if len(tops) == 1:
                top = next(iter(tops))
                if f"{top}/manifest.json" in names:
                    prefix = top + "/"
            if not prefix:
                raise _bad("压缩包根目录缺少 manifest.json")
        actual_total = 0
        staging_real = os.path.realpath(str(staging))
        for info in infos:
            src_name = info.filename
            rel = src_name[len(prefix):] if prefix and src_name.startswith(prefix) else src_name
            if not rel:
                continue
            dest = Path(staging_real, rel)
            if not pathsafe.is_within(staging_real, dest) or dest.is_symlink():
                raise _bad("压缩包条目越界")
            if info.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            if not pathsafe.is_within(staging_real, dest.parent):
                raise _bad("压缩包条目父目录越界")
            with zf.open(info) as src, open(dest, "wb") as dst:
                while chunk := src.read(64 * 1024):
                    actual_total += len(chunk)
                    if actual_total > MAX_TOTAL_BYTES:
                        raise _bad("压缩包实际解压大小超限")
                    dst.write(chunk)
            if rel.endswith(".py"):
                try:
                    compile(dest.read_bytes().decode("utf-8-sig"), rel, "exec")
                except (SyntaxError, UnicodeDecodeError) as exc:
                    skipped.append(f"{rel}: {type(exc).__name__}")
        if skipped:
            raise _bad("插件包内 Python 文件语法错误：" + "; ".join(skipped[:3]))
        if not wrapped and not (staging / 'manifest.json').is_file():
            raise _bad("压缩包缺少 manifest.json")
    return len(infos), wrapped


def verify_panel(directory, manifest):
    from . import plugin_receipt
    return plugin_receipt.verify_tree(directory, manifest['id'], plugins.plugins_root().parent, manifest=manifest)


def _validate_package_manifest(staging: Path, *, official_id=None) -> dict:
    try:
        manifest = plugins._manifest_info(staging)
    except ValueError as exc:
        raise _bad(str(exc)) from exc
    pid = manifest.get("id")
    if not isinstance(pid, str) or not plugins._PLUGIN_ID.fullmatch(pid):
        raise _bad("manifest.id 不合法（小写字母/数字/下划线/连字符）")
    if pid in permissions.CORE_PLUGINS or pid == 'viewer' or _RESERVED.fullmatch(pid):
        raise CliError('forbidden', '核心或保留 ID 禁止安装或替换')
    if pid in permissions.OFFICIAL_PLUGINS and official_id != pid:
        raise CliError('forbidden', '保留 ID 不能通过本地包安装或替换')
    if official_id and pid != official_id:
        raise CliError('forbidden', '发行收据与官方扩展 ID 不匹配')
    if manifest.get('group') == 'core' or any(manifest.get(key) for key in ('core', 'official', 'trusted')):
        raise _bad('插件包不能自行声明核心或官方身份')
    version = manifest.get("version")
    if not isinstance(version, str) or not _VERSION.fullmatch(version):
        raise _bad("manifest.version 必须是 major.minor.patch 形式")
    api = manifest.get('api', 1)
    if type(api) is not int or (api != plugins.API_VERSION and not (official_id and api == 1)):
        raise _bad('插件 API 不兼容。第三方插件包需要 API 2 和独立进程入口。请向作者获取适配版，迁移步骤见手册「插件开发」。')
    minver = manifest.get("min_framework_version")
    if minver is not None:
        if not isinstance(minver, str) or not _VERSION.fullmatch(minver):
            raise _bad("min_framework_version 需要三段版本号")
        if plugins._version_tuple(minver) > plugins._version_tuple(__version__):
            raise _bad(f"插件要求框架 >= {minver}，当前 {__version__}")
    mode = manifest.get("execution", "inprocess")
    if mode not in ("inprocess", "process"):
        raise _bad("manifest.execution 只能是 inprocess 或 process")
    entry = manifest.get("entry", "plugin.py")
    if not isinstance(entry, str) or not entry.endswith('.py') or Path(entry).anchor or ".." in entry:
        raise _bad("manifest.entry 不合法")
    entry_path = staging / entry
    if entry_path.is_symlink() or not entry_path.is_file() or not pathsafe.is_within(staging, entry_path):
        raise _bad(f"入口文件不存在：{entry}")
    # 清单扩展字段按宿主规则校验（失败即拒绝安装）
    try:
        from . import worker
        panel = permissions.is_process_panel(manifest)
        if panel:
            verify_panel(staging, manifest)
        elif official_id and pid not in permissions.OFFICIAL_PLUGINS:
            from . import plugin_receipt
            plugin_receipt.verify_tree(staging, pid, plugins.plugins_root().parent, manifest=manifest)
        perms = permissions.validate_permissions(manifest.get("permissions"), pid, panel=panel)
        plugin_contract.validate(manifest, perms)
        worker.options(manifest)
        plugin_settings.validate_schema(manifest.get("settings"))
        plugins._validate_manifest_ui(manifest, pid)
    except ValueError:
        raise _bad('插件清单校验失败，请检查权限、依赖、设置和 worker 参数') from None
    return manifest


def install_local(data: bytes, *, confirm: bool = False, upgrade: bool = False, activate: bool = False,
                  expected_sha256: str | None = None, selection=None) -> dict:
    if confirm is not True:
        raise _bad("安装本地插件包需要 confirm: true")
    if type(upgrade) is not bool:
        raise _bad('upgrade 必须是布尔值')
    if not isinstance(data, (bytes, bytearray)):
        raise _bad("缺少压缩包数据")
    if not data or len(data) > MAX_ARCHIVE_BYTES:
        raise _bad(f"压缩包大小必须在 1 字节到 {MAX_ARCHIVE_BYTES // (1024 * 1024)} MB 之间")
    data = bytes(data)
    if expected_sha256 is not None and hashlib.sha256(data).hexdigest() != expected_sha256:
        raise _bad('插件包 SHA-256 与预期不一致')
    return _change(activate, data=data, upgrade=upgrade, selection=selection)


def rollback_local(plugin_id: str, *, confirm: bool = False, activate: bool = False) -> dict:
    if confirm is not True:
        raise _bad("回滚插件需要 confirm: true")
    if not isinstance(plugin_id, str) or not plugins._PLUGIN_ID.fullmatch(plugin_id):
        raise _bad("插件 ID 不合法")
    return _change(activate, pid=plugin_id)


@contextmanager
def _registry_change():
    try:
        with FileLock(plugins._registry_path().with_suffix(".lock"), timeout=3, required=True):
            yield plugins._registry_load()
    except (OSError, zipfile.BadZipFile, zlib.error, NotImplementedError, EOFError) as exc:
        raise CliError("plugin_error", f"插件包处理失败：{type(exc).__name__}") from exc


def _change(activate, **request):
    with plugins.request_context(None, None), plugins._management(scan=activate), _registry_change() as registry:
        return _stage_package(registry, activate, **request)


def restore_local(pid, *, confirm=False):
    if confirm is not True or not isinstance(pid, str) or not plugins._PLUGIN_ID.fullmatch(pid):
        raise _bad('装回需要合法 ID 和 confirm: true')
    return _change(True, pid=pid, restore=True)


def _safe_folder(folder):
    if os.path.lexists(folder) and not plugins._path_safe_dir(folder):
        raise _bad('归档目录不安全')
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _private_archive(state, pid, name, undo, locks, *, panel=False):
    sources = [('plugins', pid + '.json'), ('plugin_settings', pid + '.json'), ('plugin_data', pid)]
    if panel:
        sources.append(('', pid))  # 兼容迁移前的实例私有目录。
    destination = _safe_folder(state / 'plugin-data-removed') / name
    destination.mkdir()
    undo.callback(destination.rmdir)
    for category, filename in sources:
        parent = state / category
        if not os.path.lexists(parent):
            continue
        if not plugins._path_safe_dir(parent):
            raise _bad('插件私有目录不安全')
        if category == 'plugins':
            locks.enter_context(FileLock(parent / (filename + '.lock'), timeout=3, required=True))
        path = parent / filename
        if not os.path.lexists(path):
            continue
        info = path.lstat()
        if pathsafe.is_reparse_info(info):
            raise _bad('插件私有资料不能为链接')
        if category in ('plugin_data', ''):
            if not stat.S_ISDIR(info.st_mode):
                raise _bad('插件私有数据目录类型错误')
            plugins._check_tree_no_links(path)
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise _bad('插件设置文件类型错误')
        saved = destination / path.relative_to(state)
        if category:
            saved.parent.mkdir()
            undo.callback(saved.parent.rmdir)
        os.replace(path, saved)
        undo.callback(os.replace, saved, path)
    return name


def _removal_record(directory, pid, record, warnings):
    official = pid in permissions.OFFICIAL_PLUGINS
    digest = _digest(directory)
    entry = dict(removed_at=time.time(),
                 source=record.get('source', 'bundled' if official else 'local'),
                 sha256=record.get('sha256'), tree_sha256=digest,
                 data_version=record.get('data_version', 1), version=record.get('version', ''),
                 restorable=False, official=False)
    try:
        if official and not (record.get('official') is True and record.get('tree_sha256') == digest):
            from . import plugin_receipt
            plugin_receipt.verify_tree(directory, pid, directory.parent.parent)
        elif record.get('tree_sha256') and digest != record['tree_sha256']:
            raise _bad('插件目录摘要变化')
        manifest = _validate_package_manifest(directory, official_id=pid if official else None)
        if manifest['id'] != pid:
            raise _bad('插件清单 ID 不一致')
        entry.update(restorable=True, official=official, reviewed_official=record.get('reviewed_official') is True,
                     panel=permissions.is_process_panel(manifest), version=manifest['version'],
                     data_version=manifest.get('data_version', 1))
    except CliError:
        # 损坏或来源不明的插件仍可卸载，不能把这次归档变成受信安装源。
        warnings.append('归档未通过校验，装回时请提供有效安装包')
    return entry


def archive_removed(registry, directory, had_manifest, archive_data):
    pid = directory.name
    cfg = config.load()
    root = config.global_state_root(cfg=cfg)
    state = config.state_root(cfg=cfg)
    if state.resolve() != root.resolve() / state.relative_to(root):
        raise _bad('实例归档目录不安全')
    folder = _safe_folder(state / 'plugins-removed')
    warnings = []
    record = _removal_record(directory, pid, registry['packages'].get(pid, {}), warnings)
    record['instance'] = cfg['active_instance']
    name = plugins._unique_name(folder, pid + time.strftime('-%Y%m%d-%H%M%S', time.gmtime()))
    with plugin_settings._lock, ExitStack() as locks, ExitStack() as undo:
        if archive_data:
            record['data_archive'] = _private_archive(state, pid, name, undo, locks, panel=record.get('panel', False))
        archive, notes = plugins._move_plugin_directory(directory, folder, name, had_manifest)
        record['archive'] = archive
        try:
            registry['packages'].pop(pid, None)
            registry['removed'][pid] = record
            _registry_save(registry)
        except BaseException as primary:
            try:
                plugins._move_plugin_directory(folder / archive, directory.parent, pid, had_manifest)
            except (OSError, CliError, plugins._MoveFailure):
                raise plugins._MoveFailure('登记失败且归档无法还原', archive=archive, keep_disabled=True) from primary
            raise
        undo.pop_all()
    return dict(id=pid, removed=True, archive=archive, data_archive=record.get('data_archive'),
                warnings=warnings + notes)


def _archived_code(row):
    instance = row.get('instance', 'default')
    if not isinstance(instance, str) or not config._INSTANCE_ID.fullmatch(instance):
        raise _bad('归档实例不合法')
    root = config.global_state_root()
    folder = config.state_root(cfg=dict(config.load(), active_instance=instance)) / 'plugins-removed'
    archive = folder / row['archive']
    if archive.resolve() != root.resolve() / archive.relative_to(root) or not plugins._path_safe_dir(archive):
        raise CliError('not_found', '卸载归档不可用')
    return archive


def management_catalog(catalog):
    """只为管理页补充来源、回滚版本和归档入口。"""
    registry = registry_snapshot()
    removed = registry['removed'].keys() - permissions.CORE_PLUGINS
    catalog[:] = [item for item in catalog if item['id'] not in removed]
    for item in catalog:
        pid = item['id']
        record = registry['packages'].get(pid, {})
        previous = record.get('previous', [])
        minimum = item['min_framework_version']
        api_ok = 1 <= item['api'] <= plugins.API_VERSION if item['official'] else item['api'] == plugins.API_VERSION
        compatible = api_ok and (not minimum or bool(_VERSION.fullmatch(minimum)) and
                                 plugins._version_tuple(minimum) <= plugins._version_tuple(__version__))
        # An active process panel reports its own verified snapshot, which takes
        # precedence over a receipt for an earlier installation of the same ID.
        reviewed = record.get('reviewed_official')
        if (type(reviewed) is bool and record.get('tree_sha256') and pid not in permissions.OFFICIAL_PLUGINS
                and not (item.get('loaded') and item.get('panels'))):
            item.update(official=reviewed, optional=True)
        item.update(core=pid in permissions.CORE_PLUGINS, compatible=item.get('compatible', compatible), sha256=record.get('sha256'),
                    previous_version=previous[-1]['version'] if previous else '',
                    source=record.get('source', 'bundled' if item['official'] else 'local'))
    for pid in sorted(removed):
        row = registry['removed'][pid]
        item = dict(id=pid, name=pid, version=row.get('version', ''), group='extension',
                    status='removed', enabled=False, loaded=False, can_restore=False,
                    lifecycle='removed', reason='removed', degraded=False, optional=True,
                    source=row.get('source', 'local'), official=row.get('official') is True or row.get('reviewed_official') is True,
                    archive=row['archive'], data_archive=row.get('data_archive'), sha256=row.get('sha256'))
        if row.get('restorable'):
            try:
                archive = _archived_code(row)
                manifest = plugins._manifest_info(archive)
                if manifest.get('id') != pid or manifest.get('version') != row['version']:
                    raise _bad('归档清单与登记不符')
                item.update(_metadata(pid, manifest), can_restore=True)
            except (OSError, ValueError, CliError):
                item['error'] = '卸载归档不可用，请重新安装'
        catalog.append(item)


def adopt_restored(directory):
    pid = directory.name
    with _registry_change() as registry:
        row = registry['removed'].pop(pid, None)
        if row is None:
            return
        plugins._check_tree_no_links(directory)
        if not row.get('tree_sha256') or _digest(directory) != row['tree_sha256']:
            raise _bad('手工移回的目录与卸载归档不匹配')
        if row.get('restorable'):
            official = pid in permissions.OFFICIAL_PLUGINS
            reviewed = row.get('reviewed_official') is True or row.get('official') is True and not official
            if reviewed:
                from . import plugin_receipt
                reviewed = plugin_receipt.verify_tree(directory, pid, plugins.plugins_root().parent)['official']
            if official and row.get('official') is not True:
                raise _bad('归档身份与当前发行版冲突')
            registry['packages'][pid] = dict(version=row['version'], previous=[], source=row.get('source', 'local'),
                                             official=official, reviewed_official=reviewed, tree_sha256=row['tree_sha256'],
                                             data_version=row.get('data_version', 1), sha256=row.get('sha256'))
        elif pid in permissions.OFFICIAL_PLUGINS:
            record = _bundled_record(directory, [])
            if record['data_version'] < row.get('data_version', 1):
                raise _bad('发行扩展不支持现有私有数据版本')
            registry['packages'][pid] = record
        _registry_save(registry)


def _copy_backup(source, destination, row):
    plugins._check_tree_no_links(source)
    shutil.copytree(source, destination, dirs_exist_ok=True)
    _verify_digest(destination, row)


def _stage_package(registry, activate, *, data=None, upgrade=False, pid=None, restore=False, selection=None):
    state, root = plugins._plugins_root_state()
    if state != 'ok':
        raise CliError('plugin_error', '插件根目录不可用')
    warnings = []
    incoming = Path(tempfile.mkdtemp(prefix='.install-', dir=root))
    official_id = None
    try:
        if data is not None:
            count, wrapped = _extract_zip(data, incoming)
            result = dict(installed=True, files=count, sha256=hashlib.sha256(data).hexdigest(),
                          source='repository' if selection else 'local')
            if wrapped:
                from . import plugin_receipt
                receipt = plugin_receipt.verify(incoming, root.parent, with_origin=True)
                official_id = receipt['id']
                result['reviewed_official'] = receipt['official'] and official_id not in permissions.OFFICIAL_PLUGINS
                if not selection and receipt['official']:
                    result['source'] = 'official'
                # 只发布校验过的载荷，外层收据不会成为插件文件。
                (incoming / plugin_receipt.RECEIPT).unlink()
                for entry in list((incoming / 'files').iterdir()):
                    os.replace(entry, incoming / entry.name)
                (incoming / 'files').rmdir()
        else:
            if restore:
                row = registry['removed'].get(pid)
                if not row or not row.get('restorable'):
                    raise CliError('not_found', '没有可验证的卸载归档')
                source = _archived_code(row)
                result = dict(restored=True, installed=True)
            else:
                history = registry['packages'].get(pid, {}).get('previous')
                if not history:
                    raise CliError('not_found', f'插件 {pid} 没有可回滚的历史版本')
                row = history[-1]
                source = Path(row['backup'])
                folder = config.global_state_root() / 'plugin_backups' / pid
                if source.resolve().parent != folder or not plugins._path_safe_dir(source):
                    raise CliError('not_found', '历史版本备份目录不可用')
                result = dict(rolled_back=True)
            if (row.get('official') is True or row.get('reviewed_official') is True) and row.get('tree_sha256'):
                official_id = pid
            result['source'] = row.get('source', 'local')
            _copy_backup(source, incoming, row)
            if official_id and pid not in permissions.OFFICIAL_PLUGINS:
                from . import plugin_receipt
                result['reviewed_official'] = plugin_receipt.verify_tree(incoming, pid, root.parent)['official']
            selection = (pid, row['version'])
        manifest = _validate_package_manifest(incoming, official_id=official_id)
        if selection is not None and (manifest['id'], manifest['version']) != selection:
            raise _bad('清单 ID 或版本与所选记录不一致')
        if not official_id and manifest.get('permissions') is None:
            warnings.append('未声明 permissions：门面能力按最严格处理（高风险能力会被拒绝）')
        result.update(id=manifest['id'], version=manifest['version'], warnings=warnings)
        _switch(registry, incoming, manifest, result, upgrade, activate)
        return result
    finally:
        if not plugins._remove_tree(incoming):
            warnings.append('leftover_staging')


def _switch(registry, incoming, manifest, result, upgrade, activate):
    pid = manifest["id"]
    target = incoming.parent / pid
    packages = registry["packages"]
    record = packages.get(pid)
    rollback = result.get("rolled_back", False)
    exists = os.path.lexists(target)
    data_version = manifest.get('data_version', 1)
    removed = registry['removed'].get(pid)
    official = pid in permissions.OFFICIAL_PLUGINS
    if upgrade and result['source'] == 'repository' and (removed or not exists):
        raise CliError('not_found', '插件已卸载或目录不可用，请刷新仓库')
    if exists:
        plugins._plugin_dir_path(pid)
        plugins._check_tree_no_links(target)
        if official and not record:
            record = _bundled_record(target, [])
        if record and not official and record.get('official') is True and record.get('tree_sha256'):
            # Former bundled versions remain replaceable only through a verified receipt.
            if 'reviewed_official' not in result:
                raise _bad('请使用经发行清单核验的插件包升级旧扩展')
            _verify_digest(target, record)
            record = dict(record, official=False, reviewed_official=True)
        if not record or official != (record.get('official') is True):
            raise CliError("forbidden", f"插件 {pid} 不受本工具托管，拒绝覆盖。")
        if not rollback and not upgrade and not (removed and official):
            raise CliError("already_exists", f"插件 {pid} 已安装。", hint="升级本地插件包请带 upgrade: true。")
        if not rollback and not removed:
            if result.get('sha256') and result['sha256'] == record.get('sha256'):
                raise CliError('already_exists', '此插件包已安装')
            if (result['source'] == 'repository' and
                    plugins._version_tuple(manifest['version']) <= plugins._version_tuple(record['version'])):
                raise CliError('already_exists', '已安装相同或更高版本，请刷新仓库')
        if not rollback or official:
            _verify_digest(target, record)
    elif rollback:
        raise CliError("not_found", f"当前插件目录不存在：{pid}")
    if data_version < max((record or {}).get('data_version', 1), (removed or {}).get('data_version', 1)):
        raise _bad('目标插件不支持现有私有数据版本，请先核对数据备份和迁移方案')

    old = None
    if activate:
        old = next((ctx for ctx in plugins.discover() if ctx.plugin_id == pid), None)
    default_enabled = not removed and plugins._enabled_by_default(pid, registry)
    enabled = activate and default_enabled and not plugin_logs.read_fault(pid)
    previous = record["previous"] if exists else []
    backup = swap = None
    now = time.time()
    if exists:
        folder = _safe_folder(_safe_folder(config.global_state_root() / 'plugin_backups') / pid)
        name = time.strftime("%Y%m%d-%H%M%S", time.gmtime(now)) + "-" + incoming.name.removeprefix(".install-")
        backup = folder / plugins._unique_name(folder, name)
        swap = backup if plugins._same_volume(target, folder) else target.with_name(".previous-" + name)
        if not rollback:
            previous = [*previous, {"version": record["version"], "backup": str(backup), "archived_at": now,
                                    "tree_sha256": _digest(target), "official": official,
                                    "reviewed_official": record.get('reviewed_official', False),
                                    "source": record.get('source', 'local'), "sha256": record.get('sha256')}]
    result["backup"] = str(backup) if backup else ""
    if rollback:
        new = dict(record, version=manifest["version"], previous=previous[:-1], rolled_back_at=now)
    else:
        result["upgraded"] = exists and removed is None
        new = dict(version=manifest["version"], installed_at=now, previous=previous[-3:])
    new['tree_sha256'] = _digest(incoming)
    new['default_enabled'] = bool(default_enabled)
    new['reviewed_official'] = result.get('reviewed_official', False)
    new.update(data_version=data_version, official=official, source=result['source'], sha256=result.get('sha256'))
    if rollback:
        new['sha256'] = previous[-1].get('sha256')
    elif result.get('restored'):
        new['sha256'] = removed.get('sha256')

    # 在正式位置试载。登记写入及候选准备成功后才替换活动上下文。
    moved_old = moved_new = saved = False
    candidate = None
    try:
        if exists:
            if swap != backup:
                shutil.copytree(target, backup)
                if plugins._tree_digest(target) != plugins._tree_digest(backup):
                    raise CliError("plugin_error", "跨卷备份校验失败")
            os.replace(target, swap)
            moved_old = True
            plugins._relocate_package(old, swap)
        os.replace(incoming, target)
        moved_new = True
        if enabled:
            candidate, error = plugins._activate_context(target, manifest=manifest, publish=False, installing=True)
            if candidate is None:
                raise CliError("plugin_error", "插件加载失败：" + plugins._public_error(error["error"]))
        remaining = dict(registry['removed'])
        remaining.pop(pid, None)
        _registry_save(dict(registry, packages={**packages, pid: new}, removed=remaining))
        saved = True
        if candidate is not None and candidate._worker is not None:
            candidate._worker.commit(candidate._worker.setup_changes)
        if old is not None:
            plugins._retire_before_change(old, candidate)
        if activate and (candidate is not None or old is not None):
            plugins._publish_change(pid, candidate)
    except BaseException as primary:
        cleanup_error = ""
        if candidate is not None and plugins._retire_context(candidate):
            cleanup_error = "，候选插件退役失败，已加入重试队列"
        try:
            if moved_new:
                os.replace(target, incoming)
            if moved_old:
                os.replace(swap, target)
                plugins._relocate_package(old, target)
            if saved:
                _registry_save(registry)
        except OSError as recovery:
            raise CliError("plugin_error", f"版本切换失败且还原失败：{type(recovery).__name__}，请核对备份和登记。" + cleanup_error) from primary
        if swap != backup and not plugins._remove_tree(backup):
            cleanup_error += "，临时备份清理失败"
        if isinstance(primary, (CliError, OSError)):
            reason = primary.message if isinstance(primary, CliError) else type(primary).__name__
            raise CliError("plugin_error", f"已撤销插件切换：{reason}{cleanup_error}") from primary
        raise
    if swap != backup and not plugins._remove_tree(swap):
        result["warnings"].append("leftover_staging")
    if activate:
        result['loaded'] = enabled
        if rollback:
            result['load'] = dict(id=pid, enabled=True, loaded=True, fallback=False) if enabled else {}
