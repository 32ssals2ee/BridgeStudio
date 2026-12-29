"""图库交互增强（K-16）：参数差异表与批量移动/复制/重命名。

移动限已登记的图库来源，按文件代次执行，不覆盖同名文件。所有路由沿用本机管理员校验。
"""

from __future__ import annotations

import os
import shutil
import tempfile
from pathlib import Path

from agentbridge import pathsafe
from agentbridge.output import CliError

from . import folders, shelf

_MAX_ITEMS = 100


def _require(ok, message: str = "参数不合法"):
    if not ok:
        raise CliError("bad_param", message)


def _ref(value) -> dict:
    _require(isinstance(value, dict), "需要作品引用对象")
    allowed = {"scope", "relative", "version"}
    if set(value) - allowed - {"trash_id"}:
        raise CliError("bad_param", "作品引用包含未知字段")
    if value.get("trash_id") is not None:
        raise CliError("bad_param", "回收站中的作品不支持该操作")
    for key in ("scope", "relative", "version"):
        if not isinstance(value.get(key), str) or not value.get(key):
            raise CliError("bad_param", f"缺少作品字段：{key}")
    return {k: value[k] for k in ("scope", "relative", "version")}


def _flatten(detail: dict) -> dict[str, tuple[str, str]]:
    """把 detail 的已解析字段摊平成 {key: (label, display)}。"""
    out: dict[str, tuple[str, str]] = {}
    auto = detail.get("auto") if isinstance(detail.get("auto"), dict) else {}
    manual = detail.get("manual") if isinstance(detail.get("manual"), dict) else {}

    def put(key, label, value):
        if value is None:
            return
        if isinstance(value, (dict, list)):
            if not value:
                return
            text = str(value)
        else:
            text = str(value)
        if not text.strip():
            return
        out[key] = (label, text)

    if detail.get("source") or auto.get("source"):
        put("source", "来源", detail.get("source") or auto.get("source"))
    put("positive", "正向提示词", detail.get("positive") or manual.get("positive") or auto.get("positive"))
    put("negative", "反向提示词", detail.get("negative") or manual.get("negative") or auto.get("negative"))
    put("workflow_name", "工作流", auto.get("workflow_name"))
    put("workflow_match", "工作流匹配", auto.get("workflow_match"))
    put("model", "模型", auto.get("model_chain") or auto.get("model"))
    loras = auto.get("loras")
    if isinstance(loras, list) and loras:
        parts = []
        for item in loras:
            if isinstance(item, dict):
                name = str(item.get("name") or "")
                mw = item.get("model_weight")
                cw = item.get("clip_weight")
                parts.append(f"{name}@{mw}" + (f"/{cw}" if cw is not None and cw != mw else ""))
            else:
                parts.append(str(item))
        put("loras", "LoRA", parts)
    settings = auto.get("settings") if isinstance(auto.get("settings"), dict) else {}
    for key in sorted(settings):
        value = settings[key]
        if isinstance(value, (dict, list)):
            if not value:
                continue
            text = str(value)
        else:
            text = str(value)
        if not text.strip():
            continue
        out[f"settings.{key}"] = (f"设置 · {key}", text)
    return out


def diff_items(a, b) -> dict:
    ra, rb = _ref(a), _ref(b)
    try:
        da = shelf.detail({**ra})
        db = shelf.detail({**rb})
    except CliError:
        raise
    fa, fb = _flatten(da), _flatten(db)
    keys = list(dict.fromkeys([*fa.keys(), *fb.keys()]))
    fields = []
    changed = 0
    for key in keys:
        label = (fa.get(key) or fb.get(key))[0]
        va = fa.get(key, ("", ""))[1]
        vb = fb.get(key, ("", ""))[1]
        diff = va != vb
        if diff:
            changed += 1
        fields.append({"key": key, "label": label, "a": va, "b": vb, "changed": diff})
    return {
        "a": {"scope": ra["scope"], "relative": ra["relative"], "name": ra["relative"].rsplit("/", 1)[-1],
              "parsed": bool(da.get("source") or da.get("auto"))},
        "b": {"scope": rb["scope"], "relative": rb["relative"], "name": rb["relative"].rsplit("/", 1)[-1],
              "parsed": bool(db.get("source") or db.get("auto"))},
        "fields": fields,
        "changed": changed,
        "identical": changed == 0,
    }


def _target_rel(raw) -> str:
    if raw in (None, ""):
        return ""
    if not isinstance(raw, str) or len(raw) > 200 or "\\" in raw or raw.startswith("/"):
        raise CliError("bad_param", "目标子目录不合法")
    parts = raw.strip("/").split("/")
    if not parts or any(not folders._component(part) for part in parts):
        raise CliError("bad_param", "目标子目录含非法字符")
    if any(folders._reserved(part) for part in parts):
        raise CliError("bad_param", "目标子目录不可用")
    return "/".join(parts)


def destinations(body):
    _require(isinstance(body, dict) and set(body) == {"scope", "folder"})
    with folders._store() as (db, home):
        catalog = folders._catalog(db)
        source = folders._validate(folders._lookup(catalog, body["scope"]), catalog, home)
        directory = source.root / _target_rel(body["folder"])
        folders._directory(directory)
        with os.scandir(directory) as entries:
            names = [e.name for e in entries if folders._component(e.name) and not folders._reserved(e.name)
                     and e.is_dir(follow_symlinks=False) and not folders._linked(os.lstat(e.path))]
    return {"folders": sorted(names, key=str.casefold)}


def _move_media(path, version, dest):
    if folders._walk(dest, missing=True) is not None:
        raise CliError("file_exists", "目标目录已有同名文件")
    st = folders._file(path, version)
    if st.st_dev == folders._walk(dest.parent).st_dev:
        folders._move_no_replace(path, dest, version)
        return
    _move_across_volumes(path, version, dest, st)


def _move_across_volumes(path, version, dest, st):
    # Stage on the destination volume. Never expose a partial image under its final name.
    temp = None
    try:
        with path.open("rb") as source:
            _require(folders.version_for(os.fstat(source.fileno())) == version, "源文件已改变")
            with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as output:
                temp = Path(output.name)
                shutil.copyfileobj(source, output, 1024 * 1024)
                output.flush()
                os.fsync(output.fileno())
        os.utime(temp, ns=(st.st_atime_ns, st.st_mtime_ns))
        copied = folders.version_for(os.lstat(temp))
        if folders._digest(path, version) != folders._digest(temp, copied):
            raise CliError("io_error", "副本校验失败，已保留原文件")
        folders._move_no_replace(temp, dest, copied)
        temp = None
        folders._file(path, version)
        path.unlink()
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def _move_files(body):
    target = _target_rel(body.get("target_rel"))
    target_scope = body.get("target_scope")
    common = {"action", "target_rel", "target_scope", "confirm"}
    if "target_scope" in body:
        _require(isinstance(target_scope, str) and target_scope)
    whole = "folder" in body
    if whole:
        _require(set(body) == common | {"scope", "folder", "snapshot", "count"})
        scope = body["scope"]
        folder = _target_rel(body["folder"])
        _require(isinstance(scope, str) and scope and isinstance(body["folder"], str))
        prefix = folder + "/" if folder else ""
        # A folder move uses the confirmed snapshot, independent of filters and loaded pages.
        with folders._store() as (db, home):
            folders._check_snapshot(db, home, body["snapshot"], scope)
            refs = db.execute(
                "SELECT scope,relative,version FROM media_index WHERE snapshot_id=? AND scope=? "
                "AND kind IN ('image','video') AND substr(relative,1,?)=? ORDER BY relative",
                (body["snapshot"], scope, len(prefix), prefix)).fetchall()
        _require(refs and type(body["count"]) is int and len(refs) == body["count"], "目录内容已变化，请刷新后重试")
        if folder:
            target = "/".join(filter(None, (target, folder.rsplit("/", 1)[-1])))
        if scope == target_scope:
            _require(target and (not folder or Path(target) != Path(folder) and Path(folder) not in Path(target).parents),
                     "请选择其他目录，不能移入自身或子目录")
    else:
        _require(not set(body) - common - {"items"})
        items = body.get("items")
        _require(isinstance(items, list) and 1 <= len(items) <= _MAX_ITEMS, "一次请选择 1 到 100 个作品")
        refs = [_ref(item) for item in items]

    results, success = [], 0
    with folders._store() as (db, home):
        for ref in refs:
            relative, version = ref["relative"], ref["version"]
            receipt = {"scope": ref["scope"], "relative": relative}
            try:
                with folders._MOVE_LOCKS[hash(version) % len(folders._MOVE_LOCKS)]:
                    src, path, _ = folders._target(db, home, ref["scope"], relative, version)
                    dst = src
                    if target_scope and target_scope != src.scope:
                        catalog = folders._catalog(db)
                        dst = folders._validate(folders._lookup(catalog, target_scope), catalog, home)
                    tail = relative[len(prefix):] if whole else path.name
                    to = folders._relative("/".join(filter(None, (target, tail))))
                    if whole and src.scope == dst.scope and not folder and Path(target) in Path(relative).parents:
                        raise CliError("already_there", "文件已在目标目录内")
                    folders._parents(dst.root, to)
                    _move_media(path, version, dst.root / to)
                receipt.update(ok=True, to=to, target_scope=dst.scope)
                success += 1
            except CliError as exc:
                receipt.update(ok=False, code=exc.code, error=exc.message)
            except OSError as exc:
                receipt.update(ok=False, code="io_error", error=f"移动失败，请核对两处文件：{type(exc).__name__}")
            if not whole or not receipt["ok"] and len(results) < _MAX_ITEMS:
                results.append(receipt)
        if success:
            with db:
                folders._bump_revision(db)
    return {"results": results, "success": success, "failed": len(refs) - success}


def batch_files(body) -> dict:
    if not isinstance(body, dict):
        raise CliError("bad_param", "请求体必须是对象")
    if body.get("confirm") is not True:
        raise CliError("bad_param", "批量文件操作需要 confirm: true")
    action = body.get("action")
    if action == "move":
        return _move_files(body)
    if action not in ("copy", "rename"):
        raise CliError("bad_param", "只支持 move / copy / rename")
    allowed = {"action", "items", "target_rel", "new_name", "confirm"}
    if set(body) - allowed:
        raise CliError("bad_param", "请求包含未知字段")
    items = body.get("items")
    if not isinstance(items, list) or not 1 <= len(items) <= _MAX_ITEMS:
        raise CliError("bad_param", f"一次请选择 1 到 {_MAX_ITEMS} 个作品")
    refs = [_ref(item) for item in items]
    results = []
    if action == "rename":
        if len(refs) != 1:
            raise CliError("bad_param", "重命名一次只能处理一个文件")
        new_name = body.get("new_name")
        if not isinstance(new_name, str) or not new_name or len(new_name) > 160:
            raise CliError("bad_param", "缺少合法的 new_name")
        if "/" in new_name or "\\" in new_name or not folders._component(new_name):
            raise CliError("bad_param", "新文件名不合法")
        ref = refs[0]
        old_suffix = Path(ref["relative"]).suffix.lower()
        if Path(new_name).suffix.lower() != old_suffix:
            raise CliError("bad_param", "重命名请保持文件扩展名不变")
        with folders._store() as (db, home):
            src, path, st = folders._target(db, home, ref["scope"], ref["relative"], ref["version"])
            root = Path(src.root)
            dest = path.with_name(new_name)
            if not pathsafe.is_within(root, dest):
                raise CliError("path_denied", "重命名目标不在来源目录内")
            if dest.exists():
                results.append({"ok": False, "scope": ref["scope"], "relative": ref["relative"],
                                "code": "file_exists", "error": "目标文件名已存在"})
            else:
                try:
                    os.replace(path, dest)
                    results.append({"ok": True, "scope": ref["scope"], "relative": ref["relative"],
                                    "to": dest.relative_to(root).as_posix()})
                except OSError as exc:
                    results.append({"ok": False, "scope": ref["scope"], "relative": ref["relative"],
                                    "code": "io_error", "error": f"重命名失败：{type(exc).__name__}"})
        ok = sum(1 for r in results if r["ok"])
        return {"results": results, "success": ok, "failed": len(results) - ok}
    target_rel = _target_rel(body.get("target_rel"))
    for ref in refs:
        try:
            with folders._store() as (db, home):
                src, path, st = folders._target(db, home, ref["scope"], ref["relative"], ref["version"])
                root = Path(src.root)
                target_dir = root / target_rel if target_rel else root
                if not pathsafe.is_within(root, target_dir):
                    raise CliError("path_denied", "目标目录不在来源目录内")
                if target_dir.exists() and not target_dir.is_dir():
                    raise CliError("bad_param", "目标路径不是目录")
                target_dir.mkdir(parents=True, exist_ok=True)
                if not pathsafe.is_within(root, target_dir):
                    raise CliError("path_denied", "目标目录不在来源目录内")
                dest = target_dir / path.name
                if dest.exists():
                    results.append({"ok": False, "scope": ref["scope"], "relative": ref["relative"],
                                    "code": "file_exists", "error": "目标目录已有同名文件"})
                    continue
                try:
                    shutil.copy2(str(path), str(dest))
                    results.append({"ok": True, "scope": ref["scope"], "relative": ref["relative"],
                                    "to": dest.relative_to(root).as_posix()})
                except OSError as exc:
                    results.append({"ok": False, "scope": ref["scope"], "relative": ref["relative"],
                                    "code": "io_error", "error": f"文件操作失败：{type(exc).__name__}"})
        except CliError as exc:
            results.append({"ok": False, "scope": ref["scope"], "relative": ref["relative"],
                            "code": exc.code, "error": exc.message})
        except OSError as exc:
            results.append({"ok": False, "scope": ref["scope"], "relative": ref["relative"],
                            "code": "io_error", "error": f"目录不可用：{type(exc).__name__}"})
    ok = sum(1 for r in results if r["ok"])
    return {"results": results, "success": ok, "failed": len(results) - ok}


def register(ctx):
    def mount(method, name, fn):
        def call(query, body=None):
            if ctx.current_role() != "admin" or not ctx.current_remote() or not ctx.is_loopback():
                raise CliError("forbidden", "请使用本机管理员面板。")
            data = body if method == "POST" else query
            try:
                return fn(data)
            except CliError:
                raise
            except (OSError, ValueError):
                raise CliError("gallery_io", "目录或索引暂不可用，请检查文件与目录权限。") from None
        call.local_browser_only = True
        ctx.register_route(method, "/api/gallery/" + name, call)

    def _diff(body):
        if not isinstance(body, dict) or set(body) != {"a", "b"}:
            raise CliError("bad_param", "需要 a 与 b 两个作品引用")
        return diff_items(body["a"], body["b"])

    mount("POST", "diff", _diff)
    mount("POST", "destinations", destinations)
    mount("POST", "files", batch_files)
