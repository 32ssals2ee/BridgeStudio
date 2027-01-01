"""Stream a bounded first window while the normal gallery snapshot is reconciled."""
import os
import sqlite3
import time
from bisect import insort

from agentbridge import config, plugins
from agentbridge.output import CliError
from agentbridge.services import gallery
from . import folders, shelf


def _storage(sources):
    if os.name == 'nt':
        from .win_directory import seek_penalty
        penalties = {seek_penalty(src.root) for src in sources}
        if True in penalties:
            return 'hdd'
        if penalties == {False}:
            return 'ssd'
    return 'unknown'


def _recent_outputs(source):
    from agentbridge.services import batch_ledger, work_index
    if not (config.global_state_root() / 'batches' / 'ledger.sqlite3').is_file():
        return
    with batch_ledger._ledger() as db:
        names = work_index.recent_images(db, source.scope)
    for name in names:
        try:
            path = source.root / folders._relative(name)
            st = folders._walk(path, source=source)
        except (OSError, CliError):
            continue  # A receipt can outlive the original, or point at a removed directory.
        if folders._regular(st) and path.suffix.lower() in gallery.IMG_EXT:
            yield folders._row(source.scope, name, folders.version_for(st), st.st_size, st.st_mtime)


def _indexed(db, home, sources, scope, kind, offset):
    # Expiry governs snapshot operations. Even an expired ordering can give us a
    # bounded set of hints to validate, before cleanup and the next full scan.
    row = db.execute('''SELECT storage FROM gallery_snapshots s JOIN gallery_versions USING(snapshot_id)
        WHERE scope=? AND signature=? AND revision=? ORDER BY s.rowid DESC LIMIT 1''',
        (scope, folders._snapshot_signature(home, scope, sources), folders._revision(db))).fetchone()
    if not row:
        return
    for item in db.execute('''
        SELECT * FROM media_index WHERE snapshot_id=? AND kind!='json' AND (?='' OR kind=?)
        ORDER BY mtime DESC,scope,relative LIMIT 48 OFFSET ?''', (row[0], kind, kind, offset)):
        yield folders._snapshot_row(item)


def _order(row):
    return -row['mtime'], row['scope'], row['relative']


class _Window:
    def __init__(self, emit, home, sources, params, revision, retired):
        self.emit = emit
        self.home = home
        self.sources = sources
        self.revision = revision
        self.retired = retired
        self.scope = params['scope']
        self.kind = params['kind']
        self.offset = int(params['offset'])
        self.selected = [sources[self.scope]] if self.scope else list(sources.values())
        self.medium = _storage(self.selected)
        self.slow = self.medium != 'ssd' or int(params['index_batch']) <= 4
        self.chunk = 4 if self.slow else 12
        self.limit = min(48, int(params['limit']))
        self.published = {}
        self.receipts = {}
        self.sent = {}
        self.newest = []
        self.candidates = {}
        self.visited = 0
        self.next_update = time.monotonic() + 0.4

    def check(self):
        if not plugins.browser_session_tag():
            raise CliError('unauthorized', '登录已过期，请重新登录。')
        if self.retired():
            raise CliError('unavailable', '图库已停用，请刷新。')
        with folders._store() as (db, home):
            if (home != self.home or self.revision != folders._revision(db)
                    or self.sources != folders._snapshot_sources(db, home, self.scope)):
                raise CliError('stale', '图库来源已变化，请重新加载。')

    def seed(self, db):
        indexed = _indexed(db, self.home, self.sources, self.scope, self.kind, self.offset)
        outputs = iter(())
        if not self.offset and self.kind != 'video' and self.selected[0].default:
            try:
                outputs = _recent_outputs(self.selected[0])
                first = next(outputs, None)
                if first:
                    self.receipts[first['scope'], first['relative']] = first['version']
                    cached = next(indexed, None)
                    for row in sorted([first, cached] if cached else [first], key=_order):
                        self.offer(row)
            except CliError as exc:
                if exc.code not in ('ledger_error', 'ledger_version'):
                    raise
                self.emit(dict(warning='近期生成记录暂不可用，正在读取图库。'))
        for row in indexed:
            self.offer(row)
        for row in outputs:
            self.receipts[row['scope'], row['relative']] = row['version']
            self.offer(row)
        self.flush()

    def waiting(self):
        self.check()
        self.emit(dict(visited=self.visited))

    def tick(self):
        self.visited += 1
        if self.visited % (128 if self.slow else 512):
            return
        if time.monotonic() >= self.next_update:
            self.flush()
            self.check()
            self.emit(dict(visited=self.visited))
            self.next_update = time.monotonic() + 0.4
        if self.slow:
            time.sleep(0.002)

    def hint(self, scope, relative, version, size, modified):
        # Avoid constructing full rows for the unchanged tail of a Windows scan.
        stamp = modified // 1_000_000_000
        if self.offset or (len(self.newest) == self.limit and (-stamp, scope, relative) >= self.newest[-1]):
            return
        self.offer(folders._row(scope, relative, version, size, stamp))

    def offer(self, row):
        if self.offset and self.visited:
            return
        if row['kind'] == 'json' or self.kind and row['kind'] != self.kind:
            return
        key = (row['scope'], row['relative'])
        if key in self.published or key in self.candidates or len(self.published) >= self.limit * 2:
            return
        order = _order(row)
        if len(self.newest) == self.limit and order >= self.newest[-1]:
            return
        insort(self.newest, order)
        self.candidates[key] = row
        if len(self.newest) > self.limit:
            self.candidates.pop(self.newest.pop()[1:], None)
        if not self.sent or (len(self.sent) < self.limit and len(self.candidates) >= self.chunk):
            self.flush()

    def flush(self):
        if not self.candidates or len(self.published) >= self.limit * 2:
            return
        # At most one small replacement block per heartbeat, and at most one
        # window of replacements across the entire scan. Keep the old tail until
        # a replacement has actually passed the original-file checks.
        size = min(self.chunk, 2 * self.limit - len(self.published))
        batch = sorted(self.candidates.values(), key=_order)[:size]
        page = []
        with shelf.database(self.home) as db:
            favorites = gallery.load_fav() if self.selected[0].default else set()
            for row in batch:
                self.candidates.pop((row['scope'], row['relative']))
                try:
                    keys = shelf.identity(row)
                    source = self.sources[keys[0]]
                    _, path, _ = folders._source_file(source, *keys[1:])
                    shelf._readable(path, keys[2])
                except (OSError, CliError):
                    continue  # The authoritative listing will reconcile stale hints.
                auto, manual = shelf._preview_fields(row, shelf._cached(db, keys))
                favorite = str(path) in favorites if source.default else bool(db.execute(
                    'SELECT 1 FROM stars WHERE scope=? AND relative=?', keys[:2]).fetchone())
                page.append((row, source.default, favorite, auto, manual))
                self.published[keys[:2]] = row
            shelf._attach_ratings(db, (row for row, *_ in page))
        before = list(self.sent)
        combined = list(self.sent.values()) + [entry[0] for entry in page]
        ordered = sorted(combined, key=_order)[:self.limit]
        self.sent = {(item['scope'], item['relative']): item for item in ordered}
        self.newest = sorted(_order(item) for item in [*ordered, *self.candidates.values()])[:self.limit]
        if page:
            marks, enabled = shelf.annotations([shelf.note_key(row['scope'], row['relative']) for row, *_ in page])
            items = [shelf._decorate(row, default, fav, marks, auto, manual)
                     for row, default, fav, auto, manual in page]
            self.check()
            packet = dict(items=items, annotations=enabled, medium=self.medium)
            if list(self.sent)[:len(before)] != before:
                packet['order'] = list(self.sent)
            self.emit(packet)

    def retained(self, page):
        # A user may have opened or selected a provisional item now outside the
        # first page. Keep only those references still readable at this boundary.
        current = {shelf.identity(item) for item in page['items']}
        extra = [(row,) for row in self.published.values() if shelf.identity(row) not in current]
        return [shelf.identity(row) for row, in shelf._readable_page(extra, self.sources, False)]


def _stream(params, emit, retired):
    scope = params['scope']
    with folders._store() as (db, home):
        sources = folders._snapshot_sources(db, home, scope)
        window = _Window(emit, home, sources, params, folders._revision(db), retired)
        window.check()
        window.seed(db)
        quick = params.get('refresh') != '1'
        snapshot, verify_hint = folders._open_snapshot(db, home, scope, sources, quick=quick, progress=window)
        window.check()
    query = {k: v for k, v in params.items() if v}
    if window.slow:
        query['index_batch'] = str(min(4, int(params['index_batch'])))
    try:
        page = shelf.listing(dict(query, snapshot=snapshot), streaming=True, verify_hint=verify_hint)
    except CliError as exc:
        if exc.code != 'stale':
            raise
        window.check()
        with folders._store() as (db, home):
            snapshot, _ = folders._open_snapshot(db, home, scope, sources, quick=False, progress=window)
        page = shelf.listing(dict(query, snapshot=snapshot, index_batch='0'), streaming=True)
    if window.offset and page['count'] <= window.offset:
        page = shelf.listing(dict(query, snapshot=snapshot, offset='0', index_batch='0'), streaming=True)
    page['retained'] = window.retained(page)
    window.check()
    emit(dict(page=page))


def open_stream(body, streams, retired):
    shelf.require(set(body) <= {'scope', 'kind', 'offset', 'limit', 'index_batch', 'refresh', 'stacks', 'instance'})
    params = {k: shelf.text(v, 128) for k, v in body.items()}
    instance = params.pop('instance', '')
    shelf.require(instance and params.get('kind') in ('', 'image', 'video') and 'scope' in params)
    shelf.require(all(params.get(flag, '') in ('', '0', '1') for flag in ('refresh', 'stacks')))
    shelf.number(params.get('offset', ''), 0, 1000000)
    shelf.number(params.get('limit', ''), 1, 200)
    shelf.number(params.get('index_batch', ''), 0, 64)

    def produce(emit):
        if not streams.acquire(blocking=False):
            raise CliError('busy', '图库正在刷新，请稍后重试。')
        try:
            if instance != config.load()['active_instance']:
                raise CliError('stale_root', '实例已切换，请重新打开图库。')
            _stream(params, emit, retired)
        except (OSError, sqlite3.Error, UnicodeError):
            raise CliError('gallery_io', '目录或索引暂不可用，请检查文件与目录权限。') from None
        finally:
            streams.release()

    return produce
