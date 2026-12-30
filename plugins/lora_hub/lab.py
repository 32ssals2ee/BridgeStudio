"""Instance and model-root scoped annotations, with optional reproducible experiment plans."""
import json
import math
import re
from collections import Counter

from agentbridge import config, plugins, registry
from agentbridge.output import CliError
from .catalog import _fold, _relative, _text


def _check(valid):
    if not valid:
        raise CliError('bad_param', '请核对实验任务、配方和评价。')


def _recipe(rows):
    _check(isinstance(rows, list) and 1 <= len(rows) <= 128)
    values = []
    for row in rows:
        _check(isinstance(row, dict) and set(row) == {'name', 'strength', 'clipStrength'})
        weights = row['strength'], row['clipStrength']
        _check(all(type(x) in (int, float) and abs(x) <= 2**53-1 and math.isfinite(x) for x in weights))
        values.append((_relative(row['name']), *(float(x) or 0.0 for x in weights)))
    return json.dumps(sorted(name for name, *_ in values)), json.dumps(values)


def _save(db, scope, p):
    r, revision = p.get('record'), p.get('revision')
    _check(type(revision) is int and revision >= 0 and isinstance(r, dict) and
           set(r) - {'experiment'} == {'job', 'recipe', 'scene', 'effects', 'star', 'label', 'seed', 'workflow', 'summary'})
    job = _text(r['job'], 200)
    _check(re.fullmatch(r'[\w.-]+', job) and type(r['star']) is bool)
    _check(isinstance(r['effects'], list) and len(r['effects']) <= 12)
    for tag in r['effects']:
        _check(_text(tag, 40))
    _check(len(set(r['effects'])) == len(r['effects']))
    for key, limit in [('scene', 128), ('label', 512), ('workflow', 256), ('seed', 4096)]:
        _text(r[key], limit)
    _text(r['summary'], 4096, True)
    if 'experiment' in r:
        from agentbridge.services import studio_sweep
        if not hasattr(studio_sweep, 'plan_settings'):
            raise CliError('unavailable', '请同步升级 Bridge Studio 主程序后保存可复现实验。')
        exp = r['experiment']
        _check(isinstance(exp, dict) and set(exp) == {'plan', 'hashes', 'row'})
        hashes = exp['hashes']
        _check(isinstance(hashes, list) and 1 <= len(hashes) <= 12 and type(exp['row']) is int
               and 0 <= exp['row'] < len(hashes) and all(isinstance(h, str) and re.fullmatch('[a-f0-9]{64}', h) for h in hashes))
        registry.validate_workflow_value(exp)
        if len(studio_sweep._encode(exp)) > 128 * 1024 or plugins.safe_public(exp) != exp:
            raise CliError('bad_param', '实验计划限 128 KiB，文件请使用相对路径。可取消勾选后单独保存评价。')
        _check(studio_sweep.plan_settings(exp['plan'])[0] == r['workflow'] and 'axes' in exp['plan'])
    members, recipe = ('[]', '[]') if r['recipe'] == [] else _recipe(r['recipe'])
    body = json.dumps(r, ensure_ascii=False, sort_keys=True)
    db.execute('CREATE TABLE IF NOT EXISTS experiments(scope TEXT, job TEXT, revision INTEGER, '
               'members TEXT, recipe TEXT, body TEXT, PRIMARY KEY(scope,job))')
    old = db.execute('SELECT revision,body FROM experiments WHERE scope=? AND job=?', (scope, job)).fetchone()
    if old and old['body'] == body:
        return dict(revision=old['revision'])
    if (old['revision'] if old else 0) != revision:
        raise CliError('bad_param', '已在其他窗口保存，请刷新实测档案。')
    db.execute('INSERT OR REPLACE INTO experiments VALUES(?,?,?,?,?,?)',
               (scope, job, revision+1, members, recipe, body))
    return dict(revision=revision+1)


def _list(db, scope, p):
    members, recipe = _recipe(p['recipe']) if 'recipe' in p else ('', '')
    offset = p.get('offset', 0)
    counts, scenes = Counter(), Counter()
    items, total = [], 0
    if db and db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experiments'").fetchone():
        rows = db.execute('SELECT body,revision,recipe FROM experiments WHERE scope=? AND (?="" OR members=?) '
                          'AND instr(fold(body),?)>0 ORDER BY rowid DESC',
                          (scope, members, members, _fold(_text(p.get('q', ''), 512))))
        for row in rows:
            record = json.loads(row['body'])
            if p.get('favorite') and not record['star']:
                continue
            exact = recipe == row['recipe']
            if exact and record['scene'] and record['effects']:
                scenes[record['scene']] += 1
                counts.update((record['scene'], e) for e in record['effects'])
            if offset <= total < offset + 20:
                items.append(dict(record=record, revision=row['revision'], exact=exact))
            total += 1
    stats = [dict(scene=s, effect=e, count=c, total=scenes[s]) for (s,e), c in counts.most_common(100)]
    return dict(items=items, total=total, stats=stats)


def archive(catalog, action, p, check):
    cfg = config.load()
    instance = cfg['active_instance']
    scope = json.dumps([catalog._key, instance, cfg['comfy_url']])

    def current():
        check()
        now = config.load()
        if now['active_instance'] != instance or now['comfy_url'] != cfg['comfy_url']:
            raise CliError('stale', '实例已变化，请重新打开实验。')

    write = action == 'record'
    if write:
        _check(p.get('instance') == instance)
    with catalog._db(write=write, create=write, check=current) as db:
        result = _save(db, scope, p) if write else _list(db, scope, p)
    return dict(result, instance=instance)
