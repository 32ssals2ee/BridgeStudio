"""旧式源码文件维护工具，不是整包迁移器。换版和回退见 docs/upgrade.md。"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import ntpath
import os
import shutil
import stat
import tempfile
import time
import zipfile
from pathlib import Path, PureWindowsPath

HERE = Path(__file__).resolve().parent
SOURCE_DEFAULT = HERE.parent

# 受管目录：升级时可以覆盖，也可以按清单清理
MANAGED_DIRS = ("companions", "py", "web", "plugins", "tools", "docs", "bin", "skills")
# 根目录下由项目维护的文件
MANAGED_ROOT_FILES = {
    "README.md", "FOR_AI.md", "SECURITY.md", "THIRD_PARTY.md", "CHANGELOG.md", "LICENSE",
    "requirements.txt", "pyproject.toml", ".gitattributes", ".gitignore", "启动面板.cmd",
}
# 永不覆盖（精确路径）
PROTECTED_EXACT = {"config.json", "config.local.json"}
# 永不覆盖 / 删除的目录前缀
PROTECTED_PREFIXES = (".state/", ".git/", "node_modules/", "venv/", ".venv/")
# 永远不参与"清理"的路径
NEVER_PRUNE_PREFIXES = ("workflows/", "pools/", ".state/", "plugins/comfy_nodes/packages/")

MANIFEST = "MANIFEST.json"


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def is_protected(rel: str) -> bool:
    rel = rel.replace("\\", "/")
    if '/' not in rel and rel.endswith('.md') and rel not in MANAGED_ROOT_FILES:
        return True
    if rel in PROTECTED_EXACT or rel == MANIFEST:
        return True
    if any(rel.startswith(p) for p in PROTECTED_PREFIXES):
        return True
    if rel.startswith("py/agentbridge/services/") and "/presets/" in rel and rel.rsplit("/", 1)[-1].startswith("user_"):
        return True
    if rel.startswith("plugins/comfy_nodes/packages/") and "/files/presets/" in rel:
        name = rel.rsplit("/", 1)[-1]
        if name.startswith("user_") or "/user_thumbs/" in rel or "/_retired/" in rel:
            return True
    return False


def is_managed(rel: str) -> bool:
    rel = rel.replace("\\", "/")
    if rel.split("/", 1)[0] in MANAGED_DIRS:
        return True
    return rel in MANAGED_ROOT_FILES


def _reserved(name: str) -> bool:
    if hasattr(ntpath, 'isreserved'):
        return ntpath.isreserved(name)
    return PureWindowsPath(name).is_reserved()  # Python 3.10–3.12


def _check_rel(rel: str) -> None:
    if not isinstance(rel, str) or not rel or any(
        not name or name in ('.', '..') or name.endswith((' ', '.'))
        or any(c in name for c in '\\:<>"|?*') or any(ord(c) < 32 for c in name)
        or _reserved(name) for name in rel.split('/')
    ):
        raise ValueError(f'清单路径无效：{rel!r}')


def _inside(root: Path, rel: str) -> Path:
    _check_rel(rel)
    current = root
    for part in rel.split('/'):
        current = current / part
        try:
            st = current.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(st.st_mode) or getattr(st, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0):
            raise ValueError(f'不允许路径链接：{rel}')
    if not current.resolve().is_relative_to(root) or (current.exists() and not current.is_file()):
        raise ValueError(f'不是安装目录内的文件：{rel}')
    return current


def _unique(pairs):
    data = {}
    names = set()
    for key, value in pairs:
        if key.casefold() in names:
            raise ValueError('清单键名重复')
        names.add(key.casefold())
        data[key] = value
    return data


def load_manifest(root: Path) -> dict | None:
    p = _inside(root, MANIFEST)
    if not p.exists():
        return None
    if p.stat().st_size > 2 * 1024 * 1024:
        raise ValueError('清单过大')
    data = json.loads(p.read_bytes(), object_pairs_hook=_unique)
    if not isinstance(data, dict) or not isinstance(data.get('files'), dict):
        raise TypeError('安装清单格式无效')
    for rel in data['files']:
        _check_rel(rel)
    return data


def _source_policy():
    # 只信任维护工具随附的白名单；不加载升级包中的 Python 代码。
    import runpy
    return runpy.run_path(str(HERE / 'source_release.py'))


def _source_names() -> set[str]:
    return _source_policy()['source_names'](release=True)


def _unchanged_bundle(target, folder, files):
    root = target / folder
    entries = set()
    for name, digest in files.items():
        path = _inside(target, name)
        if not path.is_file() or path.stat().st_nlink != 1 or sha256(path) != digest:
            return False
        entries.add(path)
        entries.update(parent for parent in path.parents if parent.is_relative_to(root))
    # 逐层比对目录项，不遍历额外目录或跟随链接。
    return all(child in entries for parent in entries if parent.is_dir() for child in parent.iterdir())


def _former_bundles(target, old_manifest, new_manifest, preserved):
    """只归档与旧发行清单完全相符、已移出核心发行的原装目录。"""
    if not new_manifest or not old_manifest or old_manifest.get('profile') != 'source':
        return {}
    policy = _source_policy()
    if policy['INVENTORY'] not in new_manifest['files']:
        return {}
    known = policy['source_names']()
    # The API 1 tutorial previously included a nested worker sample.
    known.update('plugins/hello/' + name for name in (
        'README.md', 'manifest.json', 'plugin.py', 'wordstats/manifest.json', 'wordstats/plugin.py'))
    old = old_manifest['files']
    bundles = {}
    for pid in (*policy['OPTIONAL'], 'hello'):
        folder = 'plugins/' + pid
        files = {name: digest for name, digest in old.items() if name.startswith(folder + '/')}
        if (pid in preserved or folder + '/manifest.json' not in files
                or folder + '/plugin.py' not in files or not files.keys() <= known):
            continue
        if _unchanged_bundle(target, folder, files):
            bundles[folder] = files
    return bundles


def _core_plugins() -> set[str]:
    # 只读维护工具随附的宿主策略。导入宿主会初始化数据目录，破坏预览。
    policy = _inside(SOURCE_DEFAULT, 'py/agentbridge/permissions.py')
    for node in ast.parse(policy.read_bytes()).body:
        match node:
            case ast.Assign(targets=[ast.Name(id='CORE_PLUGINS')],
                            value=ast.Call(func=ast.Name(id='frozenset'), args=[items])):
                names = ast.literal_eval(items)
                if isinstance(names, tuple) and names and all(isinstance(name, str) for name in names):
                    return set(names)
    raise ValueError('无法核实宿主核心插件名单')


def _read_object(root: Path, rel: str) -> dict:
    path = _inside(root, rel)
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return {}
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError(f'{rel} 格式无效')
    return data


def _preserved_plugins(target: Path) -> set[str]:
    # 与 config.global_state_root 一致，按目标启动环境定位跨实例登记。
    def expand(raw: str, default: Path) -> Path:
        raw = raw.strip()
        return Path(os.path.expandvars(os.path.expanduser(raw))).resolve() if raw else default

    home = expand(os.environ.get('AGENT_BRIDGE_HOME', ''), target)
    base = expand(str(_read_object(home, 'config.json').get('data_dir') or ''), home)
    registry = _read_object(base, '.state/plugin_registry.json')
    removed = registry.get('removed', {})
    packages = registry.get('packages', {})
    for records in (removed, packages):
        if not isinstance(records, dict) or not all(isinstance(item, dict) for item in records.values()):
            raise ValueError('插件登记格式无效')
    preserved = set(removed) | {pid for pid, entry in packages.items() if entry.get('official') is True}
    return preserved - _core_plugins() if preserved else set()


def _verify_source(source: Path, allowed: set[str]) -> dict:
    manifest = load_manifest(source)
    if (not manifest or manifest.get('profile') != 'source' or not isinstance(manifest.get('version'), str)
            or not manifest['version'] or set(manifest['files']) != allowed):
        raise ValueError('只支持与本工具白名单匹配的完整源码包；整包请解压到新目录')
    for rel, digest in manifest['files'].items():
        if sha256(_inside(source, rel)) != digest:
            raise ValueError(f'源码摘要不符：{rel}')
    return manifest


def iter_zip_member(archive: zipfile.ZipFile, info: zipfile.ZipInfo, budget: int):
    """按实际解压字节计数。调用者须读到结尾，以校验声明大小和 CRC。"""
    if info.file_size > budget:
        raise ValueError('ZIP 成员超过大小上限')
    total = 0
    with archive.open(info, 'r') as src:
        while True:
            chunk = src.read(min(1 << 20, budget + 1 - total))
            if not chunk:
                break
            total += len(chunk)
            if total > budget or total > info.file_size:
                raise ValueError('ZIP 成员实际大小与声明不符或超过上限')
            yield chunk
    if total != info.file_size:
        raise ValueError('ZIP 成员实际大小与声明不符')


def materialize_source(args) -> tuple[Path, tempfile.TemporaryDirectory | None]:
    expected = str(getattr(args, "expect_sha256", "") or "").strip().lower()
    if not args.from_zip:
        if expected:
            raise ValueError("--expect-sha256 只适用于 --from-zip")
        source = Path(args.source).resolve(strict=True)
        if not getattr(args, "allow_unverified", False) and load_manifest(source) is None:
            raise ValueError("源码目录缺少 MANIFEST.json；请使用已验证的升级包 ZIP，或显式 --allow-unverified")
        return source, None
    if not expected and not getattr(args, "allow_unverified", False):
        raise ValueError("--from-zip 需要 --expect-sha256 核对发行包摘要，或显式 --allow-unverified")
    zp = Path(args.from_zip).resolve(strict=True)
    if expected and sha256(zp) != expected:
        raise ValueError("升级包 SHA-256 与 --expect-sha256 不一致")
    allowed = _source_names()
    prefix = 'agent-bridge/'
    names = {prefix + k for k in allowed | {MANIFEST}}
    tmp = tempfile.TemporaryDirectory(prefix='ab_upgrade_')
    root = Path(tmp.name).resolve()
    try:
        with zipfile.ZipFile(zp) as archive:
            infos = archive.infolist()
            if len(infos) != len(names) or set(archive.namelist()) != names:
                raise ValueError('ZIP 包缺少文件、有重复或包含未授权文件')
            remaining = 128 * 1024 * 1024
            for info in infos:
                if (info.orig_filename != info.filename or info.flag_bits & 1
                        or info.file_size > 32 * 1024 * 1024
                        or stat.S_IFMT(info.external_attr >> 16) not in (0, stat.S_IFREG)):
                    raise ValueError('ZIP 成员类型、名称或大小无效')
                data = b''.join(iter_zip_member(archive, info, min(32 * 1024 * 1024, remaining)))
                remaining -= len(data)
                dst = _inside(root, info.filename[len(prefix):])
                dst.parent.mkdir(parents=True, exist_ok=True)
                with dst.open('xb') as out:
                    out.write(data)
        _verify_source(root, allowed)
    except BaseException:
        tmp.cleanup()
        raise
    return root, tmp


def _atomic_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, raw = tempfile.mkstemp(dir=dst.parent)
    os.close(fd)
    tmp = Path(raw)
    try:
        shutil.copy2(src, tmp)
        os.replace(tmp, dst)
    finally:
        tmp.unlink(missing_ok=True)


def looks_like_install(target: Path) -> bool:
    return (target / 'py' / 'agentbridge').is_dir() and (target / 'web' / 'server.py').is_file()


def _looks_like_portable(target: Path) -> bool:
    # 便携清单可能缺失或已被旧工具覆盖。单个启动器或自备 Python 也可能出现在源码目录。
    markers = ('Bridge Studio.exe', '卸载 Bridge Studio.exe', 'runtime/python.exe', 'desktop/desktop_host.py')
    return sum((target / name).is_file() for name in markers) >= 2


def upgrade(source: Path, target: Path, *, dry_run: bool = False, backup: bool = True,
            prune: bool = True, force: bool = False) -> dict:
    source = source.resolve(strict=True)
    target = target.resolve(strict=True)
    if not looks_like_install(target) and not force:
        raise SystemExit(f'目标不像 agent-bridge 安装目录：{target}')
    old_manifest = load_manifest(target)
    if (old_manifest or {}).get('profile') == 'portable-win' or _looks_like_portable(target):
        raise ValueError('便携版请解压到新目录，不支持源码覆盖升级')
    allowed = _source_names()
    new_manifest = load_manifest(source)
    if new_manifest:
        new_manifest = _verify_source(source, allowed)

    # 先核验完整发行包，保留原始清单供后续装回校验；只缩小复制与清理范围。
    preserved = _preserved_plugins(target)
    archived = _former_bundles(target, old_manifest, new_manifest, preserved) if backup and prune else {}
    protected = {rel for rel in allowed if rel.startswith('plugins/') and rel.split('/', 2)[1] in preserved}

    added, updated, skipped, removed = [], [], [], []
    backup_rel = '.state/backup/upgrade_' + str(time.time_ns())
    # 所有路径（含备份路径）先完整检查，任意一项失败都不启动写入。
    for rel in sorted(allowed):
        src = _inside(source, rel)
        if not src.is_file() or is_protected(rel):
            continue
        if rel in protected:
            skipped.append(rel)
            continue
        dst = _inside(target, rel)
        if not dst.exists():
            added.append(rel)
        elif sha256(dst) == sha256(src):
            skipped.append(rel)
        else:
            updated.append(rel)

    if prune and not new_manifest and old_manifest and looks_like_install(source):
        for rel, digest in old_manifest['files'].items():
            if (rel not in allowed or rel in protected or not is_managed(rel) or is_protected(rel)
                    or rel.startswith(NEVER_PRUNE_PREFIXES) or _inside(source, rel).is_file()):
                continue
            path = _inside(target, rel)
            if path.is_file() and sha256(path) == digest:
                removed.append(rel)

    save = updated + removed
    if new_manifest and old_manifest and source != target:
        save.append(MANIFEST)
    if backup:
        for rel in save:
            _inside(target, backup_rel + '/' + rel)
        for rel in archived:
            _inside(target, backup_rel + '/' + rel + '/manifest.json')
    if not dry_run:
        if backup:
            for rel in save:
                _atomic_copy(_inside(target, rel), _inside(target, backup_rel + '/' + rel))
        done_added: list[str] = []
        done_updated: list[str] = []
        done_removed: list[str] = []
        moved = []
        try:
            for rel in added + updated:
                _atomic_copy(_inside(source, rel), _inside(target, rel))
                (done_added if rel in added else done_updated).append(rel)
            for rel in removed:
                path = _inside(target, rel)
                if sha256(path) == old_manifest['files'][rel]:
                    path.unlink()
                    done_removed.append(rel)
            for rel, files in archived.items():
                if not _unchanged_bundle(target, rel, files):
                    raise ValueError(f'原装扩展在升级过程中发生变化：{rel}')
                destination = _inside(target, backup_rel + '/' + rel + '/manifest.json').parent
                destination.parent.mkdir(parents=True, exist_ok=True)
                (target / rel).rename(destination)
                moved.append(rel)
            if new_manifest and source != target:
                _atomic_copy(_inside(source, MANIFEST), _inside(target, MANIFEST))
        except Exception as cause:
            failures = []
            for rel in reversed(moved):
                try:
                    (target / backup_rel / rel).rename(target / rel)
                except OSError:
                    failures.append(rel)
            for rel in reversed(done_added):
                try:
                    _inside(target, rel).unlink(missing_ok=True)
                except (OSError, ValueError):
                    failures.append(rel)
            for rel in reversed(done_updated + done_removed):
                if not backup:
                    failures.append(rel)
                    continue
                try:
                    _atomic_copy(_inside(target, backup_rel + '/' + rel), _inside(target, rel))
                except (OSError, ValueError):
                    failures.append(rel)
            if failures:
                location = str(target / backup_rel) if backup else '未启用备份'
                raise OSError(f'升级失败（{cause}），未恢复文件 {", ".join(failures)}；备份 {location}') from cause
            raise

    return {
        'dry_run': dry_run, 'source': str(source), 'target': str(target),
        'from_version': (old_manifest or {}).get('version'),
        'to_version': (new_manifest or {}).get('version'),
        'added': added, 'updated': updated, 'skipped': skipped, 'removed': removed,
        'archived_plugins': list(archived),
        'backup_dir': str(target / backup_rel) if backup and (save or archived) else '',
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="把新版 agent-bridge 覆盖到旧安装目录，保留用户数据")
    ap.add_argument("--target", default=os.environ.get("AGENT_BRIDGE_ROOT") or os.getcwd(),
                    help="旧安装目录（默认 AGENT_BRIDGE_ROOT 或当前目录）")
    ap.add_argument("--source", default=str(SOURCE_DEFAULT), help="新版目录（默认本脚本所在项目）")
    ap.add_argument("--from-zip", help="直接从新版 zip 升级")
    ap.add_argument("--dry-run", action="store_true", help="只报告，不动文件")
    ap.add_argument("--no-backup", action="store_true", help="不备份被覆盖的文件")
    ap.add_argument("--no-prune", action="store_true", help="不清理旧版遗留文件")
    ap.add_argument("--force", action="store_true", help="目标不像安装目录也继续")
    ap.add_argument("--expect-sha256", default="", help="要求 --from-zip 文件的 SHA-256 与此值一致")
    ap.add_argument("--allow-unverified", action="store_true", help="允许没有 MANIFEST.json 的本地 --source 目录")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    args = ap.parse_args()

    source, tmp = materialize_source(args)
    try:
        res = upgrade(
            source,
            Path(args.target).resolve(),
            dry_run=args.dry_run,
            backup=not args.no_backup,
            prune=not args.no_prune,
            force=args.force,
        )
    finally:
        if tmp is not None:
            tmp.cleanup()

    if args.json:
        print(json.dumps({"ok": True, "data": res, "error": None}, ensure_ascii=False, indent=2))
        return 0

    tag = "[dry-run] " if res["dry_run"] else ""
    print(f"{tag}升级 {res['from_version'] or '?'} → {res['to_version'] or '?'}")
    print(f"  目标：{res['target']}")
    print(f"  新增 {len(res['added'])} · 更新 {len(res['updated'])} · 跳过 {len(res['skipped'])} · 清理 {len(res['removed'])}")
    for key, label in (("added", "新增"), ("updated", "更新"), ("removed", "清理")):
        items = res[key]
        if items:
            print(f"  {label}（前 10 个）：" + ", ".join(items[:10]) + (" …" if len(items) > 10 else ""))
    if res["backup_dir"]:
        print(f"  备份：{res['backup_dir']}")
    if res['archived_plugins']:
        print('  原装扩展移入升级备份，按需安装同版独立包：' + '、'.join(res['archived_plugins']))
    if not res["dry_run"]:
        print("完成。如果面板/ComfyUI 正在跑，重启它们后生效。")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (TypeError, ValueError, OSError, zipfile.BadZipFile) as exc:
        raise SystemExit(f"升级检查失败：{exc}") from None
