"""Per-page run receipts. A durable claim always precedes the host submission."""
import hashlib
import json
import time
from pathlib import Path

from agentbridge import MAX_PROMPT_CHARS, config, plugins, registry
from agentbridge.comfy import ComfyClient
from agentbridge.output import CliError
from agentbridge.services import batch_snapshot, run_api
from .workspace import encode, ident, require, text, find_page, positive, page_negative


def negative_target(spec, variant):
    key = spec.get('negative_slot') or 'negative'
    if not isinstance(key, str) or not key.strip() or key == spec.get('prompt_slot'):
        return None
    fields = [f for f in spec['fields'] if f['key'] == key]
    if len(fields) != 1:
        return None
    field = fields[0]
    if (field.get('hidden') or field.get('virtual') or not registry.field_active(field, variant)
            or field.get('type', 'text') not in ('text', 'textarea', 'string')):
        return None
    node, port = registry.field_target(field, variant)
    if not node or not port or any(
        other is not field and not other.get('virtual') and registry.field_active(other, variant)
        and registry.field_target(other, variant) == (node, port) for other in spec['fields']
    ):
        return None
    return [key, node, port]


def target_digest(target):
    return hashlib.sha256(batch_snapshot.encode(target)).hexdigest()


def plan_target(con, plan):
    row = con.execute('SELECT instance,target_hash,template_hash FROM plan_bindings WHERE plan=?',
                      (plan,)).fetchone()
    require(row, '旧计划缺少原实例和工作流版本，请核对已发页，重新选择未发页预览', 'conflict')
    target = run_api.submission_target()
    require(target_digest(target) == row[1], f'请切回原计算实例 {row[0]} 并核对地址', 'conflict')
    return target, row[2]


def job_plan(con, job):
    # Original page receipts predate the plan field. Retries have their own token.
    if 'plan' in job:
        return job['plan']
    row = con.execute('SELECT plan FROM plan_pages WHERE id=?', (job['id'],)).fetchone()
    return row[0] if row else None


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
        row = con.execute('''SELECT p.rev,p.workflow,p.mode,p.rowid,b.instance FROM plans p
                             LEFT JOIN plan_bindings b ON b.plan=p.id WHERE p.id=?''', (key,)).fetchone()
        require(row, '出图计划不存在', 'not_found')
        rows = con.execute('''SELECT p.id,p.page,p.title,
                                     CASE WHEN j.id IS NULL THEN 'unsent' ELSE json_extract(j.data,'$.status') END,
                                     json_extract(j.data,'$.prompt_id')
                              FROM plan_pages p LEFT JOIN jobs j ON j.id=p.id
                              WHERE p.plan=? ORDER BY p.position''', (key,))
        items = [dict(id=token, page=page, title=title, status=status or 'uncertain', prompt_id=pid)
                 for token, page, title, status, pid in rows]
        older = con.execute('SELECT id FROM plans WHERE rowid<? ORDER BY rowid DESC LIMIT 1', (row[3],)).fetchone()
        return dict(id=key, rev=row[0], workflow=row[1], mode=row[2], instance=row[4], items=items,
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
        # 旧计划直接存参数字典。新计划把预览落点一同冻结，避免混入工作流参数。
        target = p.get('negative_target')
        snapshot = [params, target] if target is not None else params
        models = p.get('models')
        if models is not None:
            snapshot = [params, target, models]
            require(len(encode(snapshot).encode()) <= 8 * 1024 * 1024, '选页的角色 LoRA 过多，请分批提交')
        if p.get('applied'):
            require(isinstance(p['applied'], list))
            snapshot = dict(snapshot=snapshot, applied=p['applied'])
            require(len(encode(snapshot).encode()) <= 8 * 1024 * 1024, '素材记录过多，请分批提交')
        items = p.get('items')
        require(isinstance(items, list) and 2 <= len(items) <= 500)
        require(all(isinstance(item, dict) for item in items))
        pairs = [(ident(item.get('id')), ident(item.get('page'))) for item in items]
        require(len({token for token, _ in pairs}) == len(items), '提交编号重复')
        with self.store.db() as con:
            existing = con.execute('SELECT rev,workflow,mode,params FROM plans WHERE id=?', (key,)).fetchone()
            if existing:
                summary = self._summary(con, key)
                require(existing[:3] == (p.get('rev'), workflow, mode) and json.loads(existing[3]) == snapshot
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
            destination = run_api.submission_target()
            registry.load_all(refresh=True)
            spec = registry.get(workflow)
            if target is not None:
                require(target == negative_target(spec, registry.variant_id(spec, params)),
                        '反向提示词映射已变化，请重新预览')
            graph = registry.load_graph(spec, params)
            if models is not None:
                from .character_loras import check_target, check_pages
                check_target(models, spec, params, graph)
                check_pages(models, pages)
            template = batch_snapshot.template_digest(spec, params, graph)
            con.execute('INSERT INTO plans VALUES(?,?,?,?,?,?)',
                        (key, rev, workflow, mode, encode(snapshot), encode(sorted(selected))))
            con.execute('INSERT INTO plan_bindings VALUES(?,?,?,?)',
                        (key, destination[0], target_digest(destination), template))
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
        snapshot = json.loads(params)
        if isinstance(snapshot, dict) and isinstance(snapshot.get('applied'), list) and 'snapshot' in snapshot:
            p = dict(p, applied=snapshot['applied'])
            snapshot = snapshot['snapshot']
        if isinstance(snapshot, list) and len(snapshot) == 3:
            params, target, models = snapshot
            rows = models['additions'][position]
            if rows:
                params[models['target'][0]] = models['stack'] + rows
            return dict(p, params=params, negative_target=target,
                        character_target={key: models[key] for key in ('scope', 'target')})
        if isinstance(snapshot, list):
            return dict(p, params=snapshot[0], negative_target=snapshot[1])
        return dict(p, params=snapshot)

    def submit(self, p):
        token = ident(p.get('id'))
        require(p.get('confirm') is True, '尚未确认出图')
        with self.store.db() as con:
            old = con.execute("SELECT data FROM jobs WHERE id=?", (token,)).fetchone()
            if old:
                return json.loads(old[0])
            p = self._planned_page(con, token, p)
            plan = p.get('plan')
            retry = p.get('retry')
            if retry:
                row = con.execute('SELECT data FROM jobs WHERE id=?', (ident(retry),)).fetchone()
                require(row, '未找到原任务')
                parent = json.loads(row[0])
                plan = job_plan(con, parent)
                require(parent['status'] in ('error','failed') and not parent.get('retry_id'), '该任务不能重复提交')
                parent['retry_id'] = token
                self.put(con, parent)
                p = parent
                rev, doc = self.store.read(con, parent['rev'])
            else:
                rev, doc = self.store.read(con)
            require(rev == p.get('rev'), '工程已变化，重新确认后再提交', 'conflict')
            binding = plan_target(con, plan) if plan else None
            models = p.get('models') if not plan and not retry else None
            character = p.get('character_target') if plan or retry else models
            s, page = find_page(doc, ident(p.get('page')))
            wf = text(p.get('workflow'), 256)
            if binding or character is not None:
                registry.load_all(refresh=True)
            spec = registry.get(wf)
            params = p.get('params')
            require(isinstance(params, dict) and len(encode(params).encode()) <= 8 * 1024 * 1024)
            params = params.copy()
            variant = registry.variant_id(spec, params)
            active = {f['key'] for f in spec['fields'] if not f.get('hidden') and registry.field_active(f, variant)}
            slot = spec.get('prompt_slot')
            require(slot in active, "当前工作流没有可写的正向提示词")
            value = text(p.get('layout') or p.get('prompt') or positive(s, page), MAX_PROMPT_CHARS)
            require(value.strip(), '提示词为空')
            if p.get('layout'):
                params.pop('__studio_words', None)
                require(isinstance(json.loads(value), dict) and not params.get('quality_prefix'),
                        '请先清空外部质量前缀，避免破坏布局 JSON')
            params[slot] = value
            target = negative_target(spec, variant)
            if p.get('negative_target') is not None:
                require(p['negative_target'] == target, '反向提示词映射已变化，请重新预览')
            negative = page_negative(page)
            if binding or negative.strip() or character is not None:
                graph = registry.load_graph(spec, params)
            if character is not None:
                from .character_loras import check_target, check_pages
                destination = run_api.submission_target()
                check_target(character, spec, params, graph)
                if models is not None:
                    check_pages(models, [page])
                    rows = models['additions'][0]
                    if rows:
                        require(params.get(models['target'][0]) == models['stack'] + rows,
                                '角色 LoRA 与预览不符，请重新核对')
                if not binding:
                    template = batch_snapshot.template_digest(spec, params, graph)
                    binding = (destination, p.get('character_template', template))
            if binding:
                require(batch_snapshot.template_digest(spec, params, graph) == binding[1],
                        '工作流模板或参数映射已变化，请恢复原工作流或重新预览', 'conflict')
            if negative.strip():
                require(target, '当前模式没有唯一可写的反向提示词字段，请核对工作流')
                key, node, port = target
                require(isinstance(graph.get(node, {}).get('inputs', {}).get(port), str),
                        '反向提示词输入已变化或已连线，请核对工作流')
                params[key] = negative
            # 不向当前模式传递隐藏的旧值，也不覆盖同名的正向字段。
            for key in ('negative', spec.get('negative_slot')):
                if key and key != slot and key not in active:
                    params.pop(key, None)
            job = dict(id=token, page=page['id'], title=page['title'], series=s['title'], rev=rev,
                       workflow=wf, params=params, negative_target=target,
                       text=value, prompt=p.get('prompt'), layout=p.get('layout'),
                       stamp=int(time.time()), status="uncertain", stage="submit", outputs=[])
            if plan:
                job['plan'] = plan
            if character is not None:
                # 重试可以跨工程修订。只用本次页稿的关联清单复核原实例，避免读取当前角色档案。
                names = dict.fromkeys(link['name'].replace(chr(92), '/') for section in page['sections']
                                      for link in section.get('characterUse', {}).get('loraLinks', []))
                job['character_target'] = dict(scope=character['scope'], target=character['target'],
                                               instance=binding[0][0], names=list(names))
                job['character_template'] = binding[1]
            from .work_sources import page_sources
            project = page_sources(doc, s, page, rev)
            if project or p.get('applied'):
                from . import page_ledger
                if p.get('applied'):
                    require(isinstance(p['applied'], list) and len(encode(p['applied']).encode()) <= 8 * 1024 * 1024)
                    job['applied'] = p['applied']
                page_ledger.bind(job, binding, p if retry else {})
            con.execute("INSERT INTO jobs VALUES(?,?,?,?)", (token,page['id'],job['stamp'],encode(job)))
        return self._send(job, binding, retry, project)

    def _send(self, job, binding, retry, project):
        payload = dict(workflow=job['workflow'], params=job['params'])
        if binding:
            payload.update(expected_target=binding[0], expected_template=binding[1])
        try:
            if 'ledger_operation' in job:
                from . import page_ledger
                return page_ledger.persist(self, job, page_ledger.submit(job, binding, project))
            reply = plugins.call_capability('run.submit', payload, plugin='run')
        except CliError as exc:
            if binding and exc.code == 'stale_preview':
                # The host refused before /prompt. Restore the unsent page or the parent's retry right.
                token = job['id']
                with self.store.db() as con:
                    con.execute('DELETE FROM jobs WHERE id=?', (token,))
                    if retry:
                        con.execute("""UPDATE jobs SET data=json_remove(data,'$.retry_id')
                                       WHERE id=? AND json_extract(data,'$.retry_id')=?""", (retry, token))
                raise CliError('conflict', exc.message) from exc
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
        if 'ledger_operation' in job:
            return page_ledger.persist(self, job, dict(status=job['status'], code=job['code']))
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
                job = json.loads(data)
                # 早期回执只有实际提交参数。工作流已移除时仍能查看标准键的记录。
                if 'negative_target' not in job:
                    try:
                        spec = registry.get(job['workflow'])
                    except CliError as exc:
                        if exc.code != 'workflow_not_found':
                            raise
                    else:
                        job['negative_slot'] = spec.get('negative_slot') or 'negative'
                items.append(job)
        return dict(items=items, next=None, plan=plan)

    def refresh(self, p):
        with self.store.db() as con:
            row = con.execute("SELECT data FROM jobs WHERE id=?", (ident(p.get('id')),)).fetchone()
            require(row, '任务不存在')
            job = json.loads(row[0])
            plan = job_plan(con, job)
            destination = plan_target(con, plan)[0] if plan else None
        if 'ledger_operation' in job:
            from . import page_ledger
            return page_ledger.refresh(self, job)
        pid = job.get('prompt_id')
        require(pid, '回执未知，请在任务中心核对')
        options = {'base_url': destination[1]} if destination else {}
        with ComfyClient(timeout=6, **options) as client:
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
            if plan:
                plan_target(con, plan)
            latest = json.loads(con.execute("SELECT data FROM jobs WHERE id=?", (job['id'],)).fetchone()[0])
            latest['last_checked_at'] = max(checked, latest.get('last_checked_at', 0))
            if latest['status'] == 'queued':
                latest.update(updates)
            self.put(con, latest)
        return latest
