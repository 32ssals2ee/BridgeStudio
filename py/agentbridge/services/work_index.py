"""Version and lineage lookups in the batch transaction, independent of optional plugins."""
import hashlib
import json
import os

from .. import config, sqlite_util
from ..output import CliError, E_BAD_PARAM


def schema(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS work_records (
            job_id TEXT PRIMARY KEY, parent_id TEXT, action TEXT, output_index INTEGER, output_scope TEXT
        );
        CREATE INDEX IF NOT EXISTS work_parent ON work_records(parent_id) WHERE parent_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS work_links (
            job_id TEXT, kind TEXT, scope TEXT, identity TEXT, version TEXT,
            PRIMARY KEY(job_id, kind, scope, identity, version)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS work_versions ON work_links(scope, identity, version, kind);
        CREATE TABLE IF NOT EXISTS work_sources (job_id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
    ''')


def output_scope(root=None):
    # Same resolved output root identity as gallery.web_api.output_scope, even without Gallery.
    try:
        root = os.path.normcase(str((root or config.output_dir()).resolve()))
    except (OSError, RuntimeError):
        return None
    return hashlib.sha256(root.encode('utf-8', 'replace')).hexdigest()[:24]


_IMAGE_PATH = "ltrim(json_extract(o.value,'$.subfolder') || '/' || json_extract(o.value,'$.filename'), '/')"
_OUTPUT_IMAGE = "json_extract(o.value,'$.type')='output' AND json_extract(o.value,'$.kind')='image'"


def recent_images(db, scope):
    """Recent receipts are discovery hints only. The gallery must resolve each file anew."""
    return [row[0] for row in db.execute(f'''
        WITH recent AS (SELECT operation_id FROM batches ORDER BY created DESC LIMIT 8),
        receipts AS (SELECT j.job_id, j.status, j.outputs FROM recent b CROSS JOIN jobs j USING(operation_id)
                     LIMIT 256)
        SELECT {_IMAGE_PATH} FROM receipts j
        CROSS JOIN work_records r USING(job_id), json_each(j.outputs) o
        WHERE r.output_scope=? AND j.status='completed' AND {_OUTPUT_IMAGE}
        LIMIT 48''', (scope,))]


def _index_images(db):
    # Install on first use. Older hosts can still complete jobs in the same ledger.
    exists = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_images'"
    if db.execute(exists).fetchone():
        return
    with sqlite_util.immediate_tx(db):
        if db.execute(exists).fetchone():
            return
        db.execute('''CREATE TABLE work_images (
            relative TEXT NOT NULL, job_id TEXT NOT NULL,
            PRIMARY KEY(relative, job_id)) WITHOUT ROWID''')
        db.execute(f'''INSERT OR IGNORE INTO work_images
            SELECT {_IMAGE_PATH}, j.job_id FROM jobs j, json_each(j.outputs) o
            WHERE j.status='completed' AND j.outputs IS NOT NULL AND {_OUTPUT_IMAGE}''')
        for name, event in (('created', 'INSERT'), ('completed', 'UPDATE OF outputs, status')):
            db.execute(f'''CREATE TRIGGER work_images_{name} AFTER {event} ON jobs
                WHEN NEW.status='completed' AND NEW.outputs IS NOT NULL BEGIN
                    INSERT OR IGNORE INTO work_images SELECT {_IMAGE_PATH}, NEW.job_id
                    FROM json_each(NEW.outputs) o WHERE {_OUTPUT_IMAGE};
                END''')
        for name, event in (('removed', 'DELETE'), ('replaced', 'UPDATE OF outputs, status')):
            db.execute(f'''CREATE TRIGGER work_images_{name} BEFORE {event} ON jobs
                WHEN OLD.status='completed' AND OLD.outputs IS NOT NULL BEGIN
                    DELETE FROM work_images WHERE job_id=OLD.job_id AND relative IN
                    (SELECT {_IMAGE_PATH} FROM json_each(OLD.outputs) o WHERE {_OUTPUT_IMAGE});
                END''')


def image_batches(db, scope, relatives):
    """Probe only the page's paths, omitting paths reused across batches."""
    _index_images(db)
    rows = db.execute('''
        SELECT i.relative, min(b.batch_id) FROM work_images i
        CROSS JOIN work_records r USING(job_id) CROSS JOIN jobs j USING(job_id)
        CROSS JOIN batches b USING(operation_id)
        WHERE i.relative IN (SELECT value FROM json_each(?)) AND r.output_scope=? AND j.status='completed'
        GROUP BY i.relative HAVING min(b.batch_id)=max(b.batch_id)
        ''', (json.dumps(relatives, ensure_ascii=False), scope))
    return dict(rows)


def reference(value, kind='resource'):
    keys = ('scope', kind + '_id', 'version')
    if isinstance(value, dict) and all(isinstance(value.get(k), str) and value[k].strip() for k in keys):
        return {key: value[key] for key in keys}
    return None


def link(db, job_id, kind, value):
    ref = reference(value, 'recipe' if kind == 'recipe' else 'resource')
    if ref:
        db.execute('INSERT OR IGNORE INTO work_links VALUES(?,?,?,?,?)', (job_id, kind, *ref.values()))


def validate_draw(draw, size, positions):
    if draw == {}:
        return
    if not isinstance(draw, dict):
        raise CliError(E_BAD_PARAM, '请提供已完成的抽取结果')
    entries = draw.get('items')
    seed = draw.get('draw_seed')
    versioned = 'count' in draw or 'strategy_provider' in draw
    count = draw.get('count') if versioned else 1
    keys = ('strategy', 'strategy_version', 'strategy_provider') if versioned else ('strategy', 'strategy_version')
    if ('sources' in draw or 'engine' in draw and draw['engine'] is not True
            or not all(isinstance(draw.get(k), str) and draw[k].strip() for k in keys)
            or type(seed) is not int or not 0 <= seed < 2**53
            or type(count) is not int or count not in (1, size)
            or not isinstance(entries, list) or not entries):
        raise CliError(E_BAD_PARAM, '请提供与批次匹配的实际抽取结果')
    keys = ('source_id', 'source_version', 'entry_id', 'field')
    if versioned:
        keys += ('provider',)
    present = set()
    slots = set()
    for entry in entries:
        if (not isinstance(entry, dict) or not isinstance(entry.get('text'), str) or not entry['text'].strip()
                or not all(isinstance(entry.get(k), str) and entry[k].strip() for k in keys)):
            raise CliError(E_BAD_PARAM, '抽取条目缺少来源、版本或正文')
        index = entry.get('position', None if versioned else 0)
        if type(index) is not int or not 0 <= index < count:
            raise CliError(E_BAD_PARAM, '抽取条目序号无效')
        slot = index, entry['field']
        if versioned and slot in slots:
            raise CliError(E_BAD_PARAM, '同一批次项的抽取字段重复')
        slots.add(slot)
        present.add(index)
        for kind in ('recipe', 'resource'):
            if kind in entry and (entry[kind] is None or reference(entry[kind], kind) != entry[kind]):
                raise CliError(E_BAD_PARAM, '抽取条目引用缺少来源、标识或版本')
    if count > 1 and not present.issuperset(positions):
        raise CliError(E_BAD_PARAM, '缺少本项对应的抽取结果')


def draw_for(item, draft, position):
    """Preserve the original position on replay, including a retry of a nonzero row."""
    draw = item.get('draw', draft.get('draw', {}))
    origin = item.get('origin')
    if isinstance(origin, dict) and origin.get('action') in ('retry', 'reseed'):
        return draw
    if 'strategy_provider' not in draw or 'count' not in draw or not isinstance(draw.get('items'), list):
        return draw
    index = 0 if draw['count'] == 1 else position
    entries = [e for e in draw['items'] if isinstance(e, dict) and e.get('position') == index]
    return dict(draw, items=entries)


def record(db, request, job_id, position, draft, *, scope=None, legacy=False, execution=None):
    item = request['items'][position]
    origin = {} if legacy else item.get('origin', {})
    if origin.get('action') == 'retry':
        child = db.execute('''SELECT job_id FROM work_records JOIN jobs USING(job_id)
                              WHERE parent_id=? AND action='retry' AND status!='cancelled' ''',
                           (origin['job_id'],)).fetchone()
        if child:
            raise CliError('operation_conflict', '该阶段已重试，请打开后续记录核对结果')
    db.execute('INSERT OR IGNORE INTO work_records VALUES(?,?,?,?,?)',
               (job_id, origin.get('job_id'), origin.get('action'), origin.get('output_index'), scope))
    draft = draft or {}
    if request.get('purpose') == 'preview':
        return
    if execution is not None:
        from . import work_references
        draft = work_references.record(db, job_id, draft, execution)
    elif legacy and (draft.get('applied') or draft.get('project')):
        from . import work_references
        draft = work_references.read(db, job_id, draft.copy())
        work_references.index(db, job_id, draft)
    selected = item.get('selected', draft.get('selected'))
    link(db, job_id, 'recipe', item.get('recipe') or selected)
    link(db, job_id, 'resource', item.get('resource'))
    for key in ('materials', 'references'):
        refs = item.get(key, draft.get(key))
        if isinstance(refs, list):
            for value in refs:
                link(db, job_id, 'resource', value)
    entries = draw_for(item, draft, position).get('items')
    if isinstance(entries, list):
        for entry in entries:
            if isinstance(entry, dict):
                link(db, job_id, 'resource', entry.get('resource'))
                link(db, job_id, 'recipe', entry.get('recipe'))


def index_legacy(db):
    """Recover references on the first version search. Never trust old client-supplied origins."""
    if db.execute('SELECT (SELECT count(*) FROM jobs) = (SELECT count(*) FROM work_records)').fetchone()[0]:
        return
    missing = '''SELECT DISTINCT operation_id FROM jobs LEFT JOIN work_records USING(job_id)
                 WHERE work_records.job_id IS NULL LIMIT 32'''
    while operations := db.execute(missing).fetchall():
        for (operation_id,) in operations:
            raw, workflow, content = db.execute('''SELECT request, workflow, content FROM batches
                LEFT JOIN batch_drafts USING(operation_id) WHERE operation_id=?''', (operation_id,)).fetchone()
            request = json.loads(raw)
            draft = json.loads(content) if content else {}
            with sqlite_util.immediate_tx(db):
                for job_id, position in db.execute('SELECT job_id, position FROM jobs WHERE operation_id=?',
                                                   (operation_id,)):
                    links = draft if request['items'][position]['workflow'] == workflow else {}
                    record(db, request, job_id, position, links, legacy=True)
