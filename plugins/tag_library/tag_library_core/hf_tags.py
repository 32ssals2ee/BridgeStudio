"""On-demand, pinned Anima tag snapshot. Only public tag names, category and counts are used."""
from __future__ import annotations

import base64
import binascii
import contextlib
import contextvars
import hashlib
import secrets
import sqlite3
import tempfile
import time
from pathlib import Path

from agentbridge import plugins, sqlite_util
from agentbridge.output import CliError

from . import db, importers
from .errors import TagLibraryError

REVISION = "3819f8341e6675df3b0034bcdab37b0de9f6c56e"
SIZE = 31_338_496
SHA256 = "4ec8f9a7e70956b00d892a8105bf421a519d9b86e8fb17ce333010b69dedebd4"
TOTAL = 273_009
CHUNK = 128 * 1024
META = "anima_hf_revision"
SNAPSHOT = "tag_snapshot.read"
MAX_BLOCK = 512 * 1024  # Base64 and metadata must fit in a 1 MiB worker frame.


def online_source(ctx):
    if not plugins.is_local_admin_context() or not ctx.can_write() or plugins.browser_session_revoked():
        return None
    matches = [cap["plugin"] for cap in plugins.capability_providers(SNAPSHOT)
               if cap["version"] == 1 and cap["kind"] == "action" and cap["scope"] == "local" and cap["admin_only"]]
    if len(matches) != 1:
        return None
    return next((owner for owner in plugins.discover()
                 if owner.plugin_id == matches[0] and owner.manifest.get("sdk") == 1
                 and owner.manifest.get("execution") == "process"
                 and owner.manifest.get("worker", {}).get("on_demand") is True
                 and owner.facade.has("http")), None)


def _download(ctx, owner, port, check):
    transfer = {"revision": REVISION, "transfer": secrets.token_hex(16)}
    offset = 0
    finished = False
    try:
        while offset < SIZE:
            check()
            request = dict(transfer, offset=offset, proxy_port=port)
            result = plugins.call_capability(SNAPSHOT, request, plugin=owner.plugin_id)["result"]
            check()
            if (not isinstance(result, dict) or type(result.get("offset")) is not int or result["offset"] != offset
                    or type(result.get("eof")) is not bool or not isinstance(result.get("block"), str)
                    or len(result["block"]) > 4 * ((MAX_BLOCK + 2) // 3)):
                raise TagLibraryError("bad_file", "词库数据块格式无效")
            try:
                block = base64.b64decode(result["block"], altchars=b"-_", validate=True)
            except (ValueError, binascii.Error):
                raise TagLibraryError("bad_file", "词库数据块编码无效") from None
            if not min(CHUNK, SIZE - offset) <= len(block) <= min(MAX_BLOCK, SIZE - offset):
                raise TagLibraryError("bad_file", "词库数据块长度无效")
            offset += len(block)
            if result["eof"] != (offset == SIZE):
                raise TagLibraryError("bad_file", "词库文件大小与指定版本不符")
            finished = result["eof"]
            yield block
    finally:
        # A cancelled request may release only its own transfer on the original, still authorized worker.
        if not finished and online_source(ctx) is owner:
            with contextlib.suppress(CliError):
                plugins.call_capability(SNAPSHOT, dict(transfer, close=True), plugin=owner.plugin_id)


def _verified_copy(path, chunks, progress, check):
    digest = hashlib.sha256()
    size = 0
    limit = time.monotonic() + 240
    with path.open("xb") as target:
        for block in chunks:
            check()
            if time.monotonic() > limit:
                raise TagLibraryError("bad_file", "词库下载超时，请重试", 504)
            size += len(block)
            if size > SIZE:
                raise TagLibraryError("bad_file", "文件超过预期大小")
            digest.update(block)
            target.write(block)
            progress("downloading", size, SIZE)
    if size != SIZE or digest.hexdigest() != SHA256:
        raise TagLibraryError("bad_file", "词库文件校验失败，请重新获取指定版本")


def _merge(conn, path, progress, check):
    with contextlib.closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as src:
        src.execute("PRAGMA trusted_schema=OFF")
        added = processed = 0
        # An unfinished SELECT retains the file on Windows even after Connection.close().
        with contextlib.closing(src.cursor()) as rows, sqlite_util.immediate_tx(conn):
            rows.execute("SELECT name, category, post_count FROM tags ORDER BY id")
            next_id = importers.next_synthetic_id(conn)
            while batch := rows.fetchmany(2500):
                check()
                before = conn.total_changes
                conn.executemany(
                    "INSERT INTO tags(id,name,category,post_count) SELECT ?,?,?,? "
                    "WHERE NOT EXISTS (SELECT 1 FROM tags WHERE name=? COLLATE NOCASE)",
                    ((next_id + i, name, category, count, name)
                     for i, (name, category, count) in enumerate(batch)))
                added += conn.total_changes - before
                processed += len(batch)
                next_id += len(batch)
                progress("writing", processed, TOTAL)
            if processed != TOTAL:
                raise TagLibraryError("bad_file", "词库条数与选定版本不符")
            check()
            if added:
                progress("indexing", 0, 1)
                conn.execute("DELETE FROM tag_library_ranking_cache")
                db.rebuild_fts(conn)
                db.write_metadata(conn, "next_synthetic_tag_id", importers.next_synthetic_id(conn))
                db.touch_indexed(conn)
                db.bump_data_revision(conn)
            db.write_metadata(conn, META, REVISION)
            check()
        return {"target": "hf_tags", "new_tags": added, "processed": processed}


def start(svc, body):
    if set(body) - {"proxy_port", "path"}:
        raise TagLibraryError("bad_param", "不支持自定义下载地址或覆盖模式")
    port = body.get("proxy_port")
    if port is not None and (type(port) is not int or not 1 <= port <= 65535):
        raise TagLibraryError("bad_param", "请填写有效的本机 HTTP 代理端口")
    source = svc._validate_import_path(body["path"]) if "path" in body else None
    online = None
    if source is None:
        online = online_source(svc.ctx)
        if online is None:
            raise TagLibraryError("source_unavailable", "请启用一个兼容的在线标签来源，或选择离线文件", 503)
    svc._prepare()

    def runner(job):
        def progress(*args):
            svc._job_progress(job, *args)

        def check():
            if job["cancel"].is_set() or (online is not None and online_source(svc.ctx) is not online):
                raise importers.CancelledError()

        check()
        with tempfile.TemporaryDirectory(prefix="anima-") as temp:
            path = Path(temp) / "tags.sqlite"
            progress("downloading", 0, SIZE)
            try:
                if source:
                    with source.open("rb") as data:
                        _verified_copy(path, iter(lambda: data.read(CHUNK), b""), progress, check)
                else:
                    with contextlib.closing(_download(svc.ctx, online, port, check)) as chunks:
                        _verified_copy(path, chunks, progress, check)
            except (TagLibraryError, importers.CancelledError):
                raise
            except CliError as exc:
                check()
                raise TagLibraryError(exc.code, exc.message, 502) from None
            except Exception:
                check()
                raise TagLibraryError("bad_file", "读取失败，请检查文件、网络或本机 HTTP 代理端口", 502) from None
            check()
            with contextlib.closing(db.connect(svc.db_path)) as conn:
                return _merge(conn, path, progress, check)

    if online is not None:
        # Preserve the caller's local role and live revocation check across the job thread boundary.
        request = contextvars.copy_context()
        return svc.start_job("hf_tags", lambda job: request.run(runner, job), SIZE)
    return svc.start_job("hf_tags", runner, SIZE)
