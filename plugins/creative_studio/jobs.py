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

    def submit(self, p):
        token = ident(p.get('id'))
        require(p.get('confirm') is True, '尚未确认出图')
        with self.store.db() as con:
            old = con.execute("SELECT data FROM jobs WHERE id=?", (token,)).fetchone()
            if old:
                return json.loads(old[0])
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
            for data, in con.execute("SELECT data FROM jobs ORDER BY rowid DESC LIMIT 101 OFFSET ?", (offset,)):
                remaining -= len(data.encode())
                if items and (remaining < 0 or len(items) == 100):
                    return dict(items=items, next=offset + len(items))
                items.append(json.loads(data))
        return dict(items=items, next=None)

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
