"""Version and lineage lookups in the batch transaction, independent of optional plugins."""
import hashlib
import json
import os

from .. import config, sqlite_util
from ..output import CliError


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
    ''')


def output_scope():
    # Same resolved output root identity as gallery.web_api.output_scope, even without Gallery.
    try:
        root = os.path.normcase(str(config.output_dir().resolve()))
    except (OSError, RuntimeError):
        return None
    return hashlib.sha256(root.encode('utf-8', 'replace')).hexdigest()[:24]


def reference(value, kind='resource'):
    keys = ('scope', kind + '_id', 'version')
    if isinstance(value, dict) and all(isinstance(value.get(k), str) and value[k].strip() for k in keys):
        return {key: value[key] for key in keys}
    return None


def link(db, job_id, kind, value):
    ref = reference(value, 'recipe' if kind == 'recipe' else 'resource')
    if ref:
        db.execute('INSERT OR IGNORE INTO work_links VALUES(?,?,?,?,?)', (job_id, kind, *ref.values()))


def record(db, request, job_id, position, draft, *, scope=None, legacy=False):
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
    selected = item.get('selected', draft.get('selected'))
    link(db, job_id, 'recipe', item.get('recipe') or selected)
    link(db, job_id, 'resource', item.get('resource'))
    for key in ('materials', 'references'):
        refs = item.get(key, draft.get(key))
        if isinstance(refs, list):
            for value in refs:
                link(db, job_id, 'resource', value)
    entries = item.get('draw', {}).get('items')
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
            raw, = db.execute('SELECT request FROM batches WHERE operation_id=?', (operation_id,)).fetchone()
            request = json.loads(raw)
            with sqlite_util.immediate_tx(db):
                for job_id, position in db.execute('SELECT job_id, position FROM jobs WHERE operation_id=?',
                                                   (operation_id,)):
                    record(db, request, job_id, position, None, legacy=True)
