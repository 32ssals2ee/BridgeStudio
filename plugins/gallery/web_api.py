"""HTTP adapters for gallery; the host owns access checks and legacy URLs."""
from __future__ import annotations

import hashlib
import os
import mimetypes
from pathlib import Path
import urllib.parse

from agentbridge import config, pathsafe
from agentbridge.services import gallery


def _root_scope(root):
    return hashlib.sha256(os.path.normcase(str(root)).encode('utf-8', 'replace')).hexdigest()[:24]


def output_scope(root):
    return _root_scope(root.resolve())


def api_images(web, q):
    limit = web.integer(q, "limit", 24, 1, 200)
    offset = web.integer(q, "offset", 0, 0, 10**6)
    root = config.output_dir()
    scope = output_scope(root)
    rows = web.media_rows(root)
    favorites = gallery.load_fav() if rows else set()
    exact = web.first(q, 'file')
    query = web.first(q, 'q').strip().casefold()
    kind = web.first(q, 'kind')
    fav_only = web.first(q, 'fav') == '1'
    filter_kind = kind in ('image', 'video')
    if exact or query or filter_kind or fav_only:
        count, page = 0, []
        for row in rows:
            if exact and row['rel'] != exact:
                continue
            if query and query not in row['rel'].casefold():
                continue
            if filter_kind and (row['path'].suffix.lower() in web.video_ext) != (kind == 'video'):
                continue
            if fav_only and str(row['path']) not in favorites:
                continue
            if offset <= count < offset + limit:
                page.append(row)
            count += 1
    else:
        count, page = len(rows), rows[offset:offset + limit]
    items = []
    for row in page:
        p: Path = row["path"]
        items.append(
            {
                "name": p.name,
                "path": str(p),
                "kind": "video" if p.suffix.lower() in web.video_ext else "image",
                "mtime": int(row["mtime"]),
                "size": row["size"],
                "relative": row["rel"], "scope": scope, "favorite": str(p) in favorites,
                "url": "/api/image?path=" + urllib.parse.quote(row["rel"]),
            }
        )
    return web.ok({"count": count, "offset": offset, "limit": limit, "items": items, "root": str(root), "scope": scope})


def api_favorite(web, q, body):
    if 'scope' in body and body['scope'] != output_scope(config.output_dir()):
        return web.err('stale_root', '输出目录已更换，请刷新图库后重试。', status=409)
    result = gallery.set_favorite(str(body.get('file') or ''), body.get('enabled') is True)
    return web.ok({'favorite': result['fav']})


def api_image(web, q):
    rel = web.first(q, "path")
    if not rel:
        return web.err("bad_param", "缺少 path", status=404)
    root = config.output_dir()
    target = pathsafe.resolve_within(root, rel)
    if target is None or not target.is_file():
        return web.err("not_found", "文件不存在或不在输出目录内", status=404)
    if target.suffix.lower() not in web.media_ext:
        # 只放媒体文件：不给 .json/.md/.txt 之类借道（哪怕它们恰好在输出目录里）
        return web.err("not_found", "只允许读取图片 / 视频文件", status=404)
    mime = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
    return 200, {"Content-Type": mime, "Cache-Control": "max-age=60"}, web.file_payload(target, root)


HANDLERS = {
    'api_images': api_images,
    'api_favorite': api_favorite,
    'api_image': api_image,
}
