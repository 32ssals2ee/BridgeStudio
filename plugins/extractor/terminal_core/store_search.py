"""抽取器终端存储 · 查询域：筛选、分页、多库列表、正文读取与槽位渲染。"""
from __future__ import annotations

import json
import re

from .errors import E_BAD_PARAM, E_DATA_CORRUPT, E_ENTRY_NOT_FOUND, TerminalCoreError
from .normalize import entry_id, normalize_text, prepare_body
from .render import render_entry
from .store_core import DEFAULT_PAGE, _page_limit


def _lower_search_text(value: str) -> str:
    # 创作中心的本地筛选用 toLowerCase()，只在检索时转换大小写。
    return normalize_text(value).lower()


class StoreSearchMixin:
    def _filtered_entries(
        self, item: dict, favs: set[str], favorite=None, query=None, *, ignore_case: bool = False,
    ) -> list[dict]:
        rows = item["entries"]
        if favorite is not None:
            rows = [r for r in rows if (r["id"] in favs) == bool(favorite)]
        if not query:
            return rows
        search_text = _lower_search_text if ignore_case else normalize_text
        needle = search_text(str(query))
        if not needle:
            return rows
        lib = item["meta"]
        directory = self._library_dir(lib)
        matched_ids: set[str] = set()
        by_jsonl: dict[str, dict[int, list[dict]]] = {}
        by_volume: dict[str, dict[int, list[dict]]] = {}
        fallback: list[dict] = []
        for row in rows:
            loc = row.get("loc") or {}
            kind, file = loc.get("type"), str(loc.get("file") or "")
            try:
                index = int(loc.get("line") if kind == "jsonl" else loc.get("block"))
            except (TypeError, ValueError):
                index = -1
            if kind == "jsonl" and file and index >= 0:
                by_jsonl.setdefault(file, {}).setdefault(index, []).append(row)
            elif kind == "volume" and file and index >= 0:
                by_volume.setdefault(file, {}).setdefault(index, []).append(row)
            else:
                fallback.append(row)
        # JSONL：每个文件只顺序读一遍，不再对每条记录从第 0 行重开。
        for name, needed in by_jsonl.items():
            fp = directory / name
            try:
                found: dict[int, bool] = {}
                with open(fp, "r", encoding="utf-8-sig") as fh:
                    for lineno, line in enumerate(fh):
                        targets = needed.get(lineno)
                        if targets is None:
                            continue
                        if not line.strip():
                            found[lineno] = False
                            continue
                        obj = json.loads(line)
                        body = obj if isinstance(obj, str) else obj.get("text")
                        found[lineno] = (isinstance(body, str) and
                                         needle in search_text(prepare_body(body)))
                for index, group in needed.items():
                    hit = found.get(index)
                    if hit:
                        matched_ids.update(row["id"] for row in group)
                    elif hit is None:
                        fallback.extend(group)
            except (OSError, ValueError, IndexError, json.JSONDecodeError):
                fallback.extend(row for group in needed.values() for row in group)
        # 手动卷：每个文件只读一次并切块，按块号核对命中。
        for name, needed in by_volume.items():
            fp = directory / name
            try:
                blocks = re.split(r"\n[^\S\n]*\n", fp.read_text(encoding="utf-8-sig"))
                for index, group in needed.items():
                    if 0 <= index < len(blocks):
                        body = prepare_body(blocks[index])
                        if needle in search_text(body):
                            matched_ids.update(row["id"] for row in group)
                    # 越界块与旧实现一样跳过
            except (OSError, UnicodeDecodeError):
                fallback.extend(row for group in needed.values() for row in group)
        for row in fallback:
            try:
                body = self._read_body(item, row)
            except TerminalCoreError:
                continue
            if needle in search_text(body):
                matched_ids.add(row["id"])
        return [row for row in rows if row["id"] in matched_ids]

    def list_entries(
        self,
        library_id: str | None = None,
        *,
        cursor: int | str | None = None,
        limit: int | None = None,
        favorite: bool | None = None,
        previews: bool = False,
        query: str | None = None,
        ignore_case: bool = False,
    ) -> dict:
        return self._entries_page([library_id], cursor, limit, favorite, query, previews, ignore_case=ignore_case)

    def list_entries_multi(
        self,
        library_ids,
        *,
        cursor: int | str | None = None,
        limit: int | None = None,
        favorite: bool | None = None,
        previews: bool = False,
        query: str | None = None,
        ignore_case: bool = False,
    ) -> dict:
        """多个库按请求顺序合并分页；条目保留自己的 library_id/library_name。"""
        names = (str(raw or "").strip() for raw in library_ids or [])
        ids = list(dict.fromkeys(name for name in names if name))
        if not ids:
            raise TerminalCoreError(E_BAD_PARAM, "至少选一个库")
        return self._entries_page(ids, cursor, limit, favorite, query, previews, ignore_case=ignore_case)

    def _entries_page(
        self, library_ids, cursor, limit, favorite, query, previews=False, *, ignore_case: bool = False,
    ) -> dict:
        cache = self._ensure_index()
        favs = self._favorites_set()
        try:
            offset = max(0, int(cursor or 0))
        except (TypeError, ValueError):
            offset = 0
        if limit is None:
            limit = self.get_settings().get("page_size") or DEFAULT_PAGE
        limit = _page_limit(limit)
        total = 0
        libraries = []
        items = []
        for library_id in library_ids:
            lib = self._resolve_library(cache, library_id)
            name = str(lib.get("name") or lib["id"])
            rows = self._filtered_entries(
                cache["libraries"][lib["id"]], favs, favorite, query, ignore_case=ignore_case,
            )
            libraries.append({"id": lib["id"], "name": name, "total": len(rows)})
            # 各库只取当前页覆盖的区间，满页后继续计数。
            start = max(0, offset - total)
            remaining = limit - len(items)
            for row in rows[start : start + remaining]:
                items.append({
                    "id": row["id"],
                    "library_id": lib["id"],
                    "library_name": name,
                    "seq": row["seq"],
                    "length": row["length"],
                    "added_at": row["added_at"],
                    "favorite": row["id"] in favs,
                    **({"preview": row["preview"]} if previews else {}),
                })
            total += len(rows)
        return {
            "library_id": libraries[0]["id"],
            "library_ids": [lib["id"] for lib in libraries],
            "libraries": libraries,
            "total": total,
            "cursor": offset,
            "limit": limit,
            "next_cursor": offset + limit if offset + limit < total else None,
            "items": items,
        }

    def _read_body(self, item: dict, row: dict) -> str:
        lib = item["meta"]
        directory = self._library_dir(lib)
        loc = row.get("loc") or {}
        try:
            if loc.get("type") == "volume":
                fp = directory / str(loc.get("file"))
                raw = fp.read_text(encoding="utf-8-sig")
                blocks = re.split(r"\n[^\S\n]*\n", raw)
                idx = int(loc.get("block") or 0)
                if idx >= len(blocks):
                    raise IndexError(idx)
                return prepare_body(blocks[idx])
            if loc.get("type") == "jsonl":
                fp = directory / str(loc.get("file"))
                target = int(loc.get("line") or 0)
                with open(fp, "r", encoding="utf-8-sig") as fh:
                    for lineno, line in enumerate(fh):
                        if lineno != target:
                            continue
                        line = line.strip()
                        if not line:
                            break
                        obj = json.loads(line)
                        body = obj if isinstance(obj, str) else obj.get("text")
                        if isinstance(body, str):
                            return prepare_body(body)
                        break
        except (OSError, ValueError, IndexError, json.JSONDecodeError):
            pass
        # 文件被外部改动：指纹本会失效，这里再给一次机会
        self._invalidate()
        cache = self._ensure_index()
        fresh = cache["libraries"].get(lib["id"])
        if fresh and row["id"] in fresh["by_id"]:
            new_row = fresh["by_id"][row["id"]]
            if new_row is not row:
                return self._read_body(fresh, new_row)
        raise TerminalCoreError(E_ENTRY_NOT_FOUND, f"条目不存在：{row['id']}")

    def get_entry(self, library_id: str | None, entry_id_value: str) -> dict:
        if not entry_id_value:
            raise TerminalCoreError(E_BAD_PARAM, "缺少 entry id")
        cache = self._ensure_index()
        lib = self._resolve_library(cache, library_id)
        item = cache["libraries"][lib["id"]]
        row = item["by_id"].get(str(entry_id_value))
        if row is None:
            raise TerminalCoreError(E_ENTRY_NOT_FOUND, "条目不属于该库或不存在")
        body = self._read_body(item, row)
        # 完整性：正文重算 id 必须相等
        if entry_id(lib["id"], body) != row["id"]:
            raise TerminalCoreError(E_DATA_CORRUPT, "条目正文与索引不一致")
        return {
            "id": row["id"],
            "library_id": lib["id"],
            "seq": row["seq"],
            "length": row["length"],
            "added_at": row["added_at"],
            "text": body,
        }

    def render(self, library_id: str, entry_id_value: str, render: dict | None = None) -> dict:
        entry = self.get_entry(library_id, entry_id_value)
        render = render or {}
        if not isinstance(render, dict):
            raise TerminalCoreError(E_BAD_PARAM, "render 必须是对象")
        allowed = {"character", "slot_seed", "slot_profile"}
        unknown = sorted(set(render) - allowed)
        if unknown:
            raise TerminalCoreError(E_BAD_PARAM, f"render 不支持的字段：{', '.join(unknown)}")
        try:
            seed = int(render.get("slot_seed") or 0)
        except (TypeError, ValueError):
            raise TerminalCoreError(E_BAD_PARAM, "slot_seed 必须是整数")
        profile = str(render.get("slot_profile") or "default")
        slots = self.get_slots(library_id)
        text = render_entry(
            entry["text"],
            slots,
            character=str(render.get("character") or ""),
            slot_seed=seed,
            slot_profile=profile,
        )
        return {
            "entry": entry,
            "text": text,
            "aspect": None,
            "slot_profile": profile,
            "slot_seed": seed,
        }
