"""Per-page run receipts. A durable claim always precedes the host submission."""
import json
import time
from pathlib import Path

from agentbridge import MAX_PROMPT_CHARS, config, plugins, registry
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from .workspace import encode, ident, require, text, find_page, positive


class Jobs:
    def __init__(self, store):
        self.store = store

    @staticmethod
    def put(con, job):
        con.execute("UPDATE jobs SET data=? WHERE id=?", (encode(job), job['id']))

    @staticmethod
    def _latest(con):
        row = con.execute('SELECT id FROM plans ORDER BY rowid DESC LIMIT 1').fetchone()
        return row[0] if row else None

    @staticmethod
    def _summary(con, key):
        if key is None:
            return None
        row = con.execute('SELECT rev,workflow,mode,rowid FROM plans WHERE id=?', (key,)).fetchone()
        require(row, '出图计划不存在', 'not_found')
        rows = con.execute('''SELECT p.id,p.page,p.title,
                                     CASE WHEN j.id IS NULL THEN 'unsent' ELSE json_extract(j.data,'$.status') END,
                                     json_extract(j.data,'$.prompt_id')
                              FROM plan_pages p LEFT JOIN jobs j ON j.id=p.id
                              WHERE p.plan=? ORDER BY p.position''', (key,))
        items = [dict(id=token, page=page, title=title, status=status or 'uncertain', prompt_id=pid)
                 for token, page, title, status, pid in rows]
        older = con.execute('SELECT id FROM plans WHERE rowid<? ORDER BY rowid DESC LIMIT 1', (row[3],)).fetchone()
        return dict(id=key, rev=row[0], workflow=row[1], mode=row[2], items=items,
                    older=older[0] if older else None)

    def plan(self, p):
        with self.store.db() as con:
            latest = self._latest(con)
            key = ident(p['id']) if 'id' in p else latest
            if 'pages' in p:
                require(isinstance(p['pages'], list) and 2 <= len(p['pages']) <= 500)
                selection = encode(sorted(ident(page) for page in p['pages']))
                row = con.execute('SELECT id FROM plans WHERE selection=? ORDER BY rowid DESC LIMIT 1',
                                  (selection,)).fetchone()
                key = row[0] if row else None
            return dict(plan=self._summary(con, key), latest=latest)

    def prepare(self, p):
        """Commit the whole ordered selection before any page can reach run.submit."""
        key = ident(p.get('id'))
        require(p.get('confirm') is True, '尚未确认出图')
        workflow = text(p.get('workflow'), 256)
        require(workflow.strip() and type(p.get('rev')) is int)
        mode = p.get('mode')
        require(mode in ('写词', '区域', '分镜', '构图', '反推'))
        params = p.get('params')
        require(isinstance(params, dict) and len(encode(params).encode()) <= 8 * 1024 * 1024)
        items = p.get('items')
        require(isinstance(items, list) and 2 <= len(items) <= 500)
        require(all(isinstance(item, dict) for item in items))
        pairs = [(ident(item.get('id')), ident(item.get('page'))) for item in items]
        require(len({token for token, _ in pairs}) == len(items), '提交编号重复')
        with self.store.db() as con:
            existing = con.execute('SELECT rev,workflow,mode,params FROM plans WHERE id=?', (key,)).fetchone()
            if existing:
                summary = self._summary(con, key)
                require(existing[:3] == (p.get('rev'), workflow, mode) and json.loads(existing[3]) == params
                        and pairs == [(item['id'], item['page']) for item in summary['items']],
                        '计划编号已被使用，请核对出图记录', 'conflict')
                return summary
            require(self._latest(con) == p.get('previous'), '出图计划已变化，请先核对出图记录', 'conflict')
            rev, doc = self.store.read(con)
            require(rev == p.get('rev'), '工程已变化，请重新预览', 'conflict')
            series, _ = find_page(doc, pairs[0][1])
            selected = {page for _, page in pairs}
            pages = [page for page in series['pages'] if page['id'] in selected]
            require([page['id'] for page in pages] == [page for _, page in pairs], '请按同一系列的页序提交')
            con.execute('INSERT INTO plans VALUES(?,?,?,?,?,?)',
                        (key, rev, workflow, mode, encode(params), encode(sorted(selected))))
            for position, ((token, page), entry) in enumerate(zip(pairs, pages)):
                used = con.execute('SELECT id FROM jobs WHERE id=? UNION ALL SELECT id FROM plan_pages WHERE id=?',
                                   (token, token)).fetchone()
                require(not used, '提交编号已被使用', 'conflict')
                con.execute('INSERT INTO plan_pages VALUES(?,?,?,?,?)', (token, key, position, page, entry['title']))
            return self._summary(con, key)

    @staticmethod
    def _planned_page(con, token, p):
        row = con.execute('''SELECT plan,position,page FROM plan_pages WHERE id=?''', (token,)).fetchone()
        if not row and 'plan' not in p:
            return p
        require(row and row[0] == p.get('plan') and row[2] == p.get('page') and not p.get('retry'),
                '页面与出图计划不匹配', 'conflict')
        group, position, _ = row
        if position:
            previous = con.execute('''SELECT json_extract(j.data,'$.status') FROM plan_pages p
                                      JOIN jobs j ON j.id=p.id WHERE p.plan=? AND p.position=?''',
                                   (group, position - 1)).fetchone()
            require(previous and previous[0] and previous[0] != 'uncertain', '请先核对上一页的出图记录', 'conflict')
        rev, workflow, mode, params = con.execute('SELECT rev,workflow,mode,params FROM plans WHERE id=?',
                                                  (group,)).fetchone()
        require(p.get('rev') == rev and p.get('workflow') == workflow, '出图计划已变化，请核对', 'conflict')
        require(bool(p.get('layout')) == (mode == '区域') and bool(p.get('prompt')) == (mode == '分镜'),
                '出图模式与计划不匹配')
        return dict(p, params=json.loads(params))

    def submit(self, p):
        token = ident(p.get('id'))
        require(p.get('confirm') is True, '尚未确认出图')
        with self.store.db() as con:
            old = con.execute("SELECT data FROM jobs WHERE id=?", (token,)).fetchone()
            if old:
                return json.loads(old[0])
            p = self._planned_page(con, token, p)
            if p.get('retry'):
                row = con.execute('SELECT data FROM jobs WHERE id=?', (ident(p['retry']),)).fetchone()
                require(row, '未找到原任务')
                parent = json.loads(row[0])
                require(parent['status'] in ('error','failed') and not parent.get('retry_id'), '该任务不能重复提交')
                parent['retry_id'] = token
                self.put(con, parent)
                p = parent
                rev, doc = self.store.read(con, parent['rev'])
            else:
                rev, doc = self.store.read(con)
            require(rev == p.get('rev'), '工程已变化，重新确认后再提交', 'conflict')
            s, page = find_page(doc, ident(p.get('page')))
            wf = text(p.get('workflow'), 256)
            spec = registry.get(wf)
            params = p.get('params')
            require(isinstance(params, dict) and len(encode(params).encode()) <= 8 * 1024 * 1024)
            active = {f['key'] for f in spec['fields'] if not f.get('hidden') and
                      registry.field_active(f, registry.variant_id(spec, params))}
            slot = spec.get('prompt_slot')
            require(slot in active, "当前工作流没有可写的正向提示词")
            value = text(p.get('layout') or p.get('prompt') or positive(s, page), MAX_PROMPT_CHARS)
            require(value.strip(), '提示词为空')
            if p.get('layout'):
                params.pop('__studio_words', None)
                require(isinstance(json.loads(value), dict) and not params.get('quality_prefix'),
                        '请先清空外部质量前缀，避免破坏布局 JSON')
            params[slot] = value
            if 'negative' in active and page.get('negative'):
                params['negative'] = page['negative']
            if 'negative' not in active:
                params.pop('negative', None)
            job = dict(id=token, page=page['id'], title=page['title'], series=s['title'], rev=rev,
                       workflow=wf, params=params, text=value, prompt=p.get('prompt'), layout=p.get('layout'),
                       stamp=int(time.time()), status="uncertain", stage="submit", outputs=[])
            con.execute("INSERT INTO jobs VALUES(?,?,?,?)", (token,page['id'],job['stamp'],encode(job)))
        try:
            reply = plugins.call_capability('run.submit', dict(workflow=wf, params=params), plugin='run')
        except CliError as exc:
            if exc.code in ('bad_param','workflow_invalid','workflow_not_found','capability_not_found',
                            'forbidden','workflow_validation_failed','validation_failed'):
                job.update(status='failed', code=exc.code)
            elif exc.code in ('comfy_timeout', 'comfy_down', 'comfy_http_error', 'capability_failed'):
                job['code'] = exc.code
            else:
                job['code'] = 'submit_unknown'
        except TimeoutError:
            job['code'] = 'comfy_timeout'
        except Exception:
            job['code'] = 'submit_unknown'
        else:
            # A malformed receipt is not a rejected request. Never offer a retry for it.
            job['stage'] = 'receipt'
            result = reply.get('result') if isinstance(reply, dict) else None
            try:
                pid = ident(result.get('prompt_id') if isinstance(result, dict) else None)
            except CliError:
                job['code'] = 'invalid_receipt'
            else:
                job.update(prompt_id=pid, status='queued')
        with self.store.db() as con:
            self.put(con, job)
        return job

    def list(self, p):
        offset = max(0, int(p.get('offset', 0)))
        items, remaining = [], 8 * 1024 * 1024
        with self.store.db() as con:
            plan = self._summary(con, self._latest(con)) if not offset else None
            for data, in con.execute("SELECT data FROM jobs ORDER BY rowid DESC LIMIT 101 OFFSET ?", (offset,)):
                remaining -= len(data.encode())
                if items and (remaining < 0 or len(items) == 100):
                    return dict(items=items, next=offset + len(items), plan=plan)
                items.append(json.loads(data))
        return dict(items=items, next=None, plan=plan)

    def refresh(self, p):
        with self.store.db() as con:
            row = con.execute("SELECT data FROM jobs WHERE id=?", (ident(p.get('id')),)).fetchone()
            require(row, '任务不存在')
            job = json.loads(row[0])
        pid = job.get('prompt_id')
        require(pid, '回执未知，请在任务中心核对')
        with ComfyClient(timeout=6) as client:
            record = client.history(pid)
            checked = int(time.time())
            raw = (record.get('status') or {}).get('status_str')
            updates = {}
            if raw in ('success', 'completed'):
                outputs = []
                for item in client.extract_outputs(record, discover_files=False, include_preview=False):
                    if not item.get('path'):
                        continue
                    try:
                        outputs.append(Path(item['path']).resolve().relative_to(
                            config.output_dir().resolve()).as_posix())
                    except ValueError:
                        continue
                updates = dict(status='done', outputs=outputs)
            elif raw in ('error', 'cancelled'):
                updates['status'] = 'cancelled' if raw == 'cancelled' else client.history_status(record)[0]
        # A different refresh or manual retry may have committed while history was in flight.
        with self.store.db() as con:
            latest = json.loads(con.execute("SELECT data FROM jobs WHERE id=?", (job['id'],)).fetchone()[0])
            latest['last_checked_at'] = max(checked, latest.get('last_checked_at', 0))
            if latest['status'] == 'queued':
                latest.update(updates)
            self.put(con, latest)
        return latest
