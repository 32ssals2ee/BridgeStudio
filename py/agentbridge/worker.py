"""API 2 进程插件：一个插件一组常驻子进程，每个子进程同时只处理一条 JSON 请求。"""
from __future__ import annotations

import atexit
import contextvars
from functools import partial
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

from . import config, permissions, plugin_contract, plugin_logs, plugins
from .output import CliError
from .process_tree import ProcessTree

MAX_FRAME = 1024 * 1024
MAX_STORE = MAX_FRAME // 4
PROTOCOL = 1
MAX_CALLS = 8
_RESOURCE_KEYS = frozenset(('scope', 'resource_id', 'version'))
_RESOURCE_TOKEN = re.compile(r'[a-zA-Z0-9_.-]{1,128}')
_RESOURCE_FIELDS = {
    'record': ('positive', 'negative', 'model', 'slug', 'source', 'size', 'sampler', 'groups', 'clip', 'vae'),
    'sampler': ('seed', 'seed_text', 'steps', 'cfg', 'sampler', 'sampler_name', 'scheduler', 'denoise'),
    'groups': ('stage', 'unet', 'loras'),
    'loras': ('name', 'model_weight', 'clip_weight', 'active'),
}
FAILURES = {
    'worker_init': '插件进程初始化失败', 'worker_timeout': '插件进程超时',
    'worker_failed': '插件执行失败', 'worker_protocol': '插件响应格式错误',
    'worker_limit': '插件超过消息或调用上限', 'worker_start': '插件进程启动失败',
    'worker_crashed': '插件进程退出或通道中断', 'worker_changed': '插件注册信息已变化',
    'permission_denied': '插件越权调用', 'worker_storage': '插件私有数据读写失败',
}

_pending_workers_lock = threading.Lock()
_pending_workers: list["Worker"] = []


def track_pending(worker: "Worker") -> None:
    """记住关闭失败的 Worker，供后续管理操作重试回收子进程。"""
    with _pending_workers_lock:
        if worker not in _pending_workers:
            _pending_workers.append(worker)


def _untrack_pending(worker: "Worker") -> None:
    with _pending_workers_lock:
        if worker in _pending_workers:
            _pending_workers.remove(worker)


def retry_pending() -> int:
    """重试关闭 pending Worker；返回仍残留的 Worker 数。"""
    with _pending_workers_lock:
        candidates = list(_pending_workers)
    remaining = 0
    for worker in candidates:
        try:
            worker.close()
        except BaseException as exc:
            print(f"[worker] 重试关闭失败：{type(exc).__name__}", file=sys.stderr)
        with worker.lock:
            still = bool(worker._children)
        if still:
            remaining += 1
        else:
            _untrack_pending(worker)
    return remaining


def encode(value, limit=None) -> bytes:
    if limit is None:
        limit = MAX_FRAME
    frame = (json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')) + '\n').encode()
    if len(frame) > limit:
        raise FrameLimit('worker JSON 超过帧上限')
    return frame


class FrameLimit(ValueError):
    pass


def decode(line):
    return plugin_contract.decode(line.decode('utf-8'))


def options(manifest):
    opts = manifest.get('worker', {})
    if not isinstance(opts, dict) or opts.keys() - {
            'startup_timeout', 'timeout', 'max_concurrency', 'max_failures', 'on_demand'}:
        raise ValueError('worker 配置无效或含未知字段')

    on_demand = opts.get('on_demand', False)
    if type(on_demand) is not bool:
        raise ValueError('worker.on_demand 必须为布尔值')
    panel = permissions.is_process_panel(manifest)
    if panel:
        from . import worker_panel
        worker_panel.routes(manifest)
    if on_demand and (manifest.get('sdk') != 1 or manifest.get('execution', 'process') != 'process'
                      or not (manifest.get('provides') or panel)):
        raise ValueError('worker.on_demand 需要 SDK 1 进程插件声明固定能力')

    def option(key, default, low, high):
        value = opts.get(key, default)
        types = (int,) if type(default) is int else (int, float)
        if type(value) not in types or not low <= value <= high:
            raise ValueError(f'worker.{key} 需要 {low}..{high} 范围内的数值')
        return value

    # API 2 旧清单仍可携带该字段。第三方故障统一首次停用。
    option('max_failures', 3, 1, 100)
    return (option('startup_timeout', 5.0, 0.05, 60), option('timeout', 30.0, 0.05, 3600),
            option('max_concurrency', 1, 1, 16))


_read_slots = threading.BoundedSemaphore(16)


def _host_call(callback, call, deadline):
    """沿用来源会话，限制等待及慢回调占用的线程数。"""
    if time.monotonic() >= deadline:
        raise queue.Empty
    if not _read_slots.acquire(blocking=False):
        return {'error': 'worker_busy'}
    result = queue.SimpleQueue()
    context = contextvars.copy_context()

    def run():
        try:
            result.put(context.run(callback, call))
        except Exception as exc:
            result.put(exc)
        finally:
            _read_slots.release()

    try:
        threading.Thread(target=run, daemon=True).start()
    except RuntimeError:
        _read_slots.release()
        return {'error': 'worker_busy'}
    answer = result.get(timeout=max(0, deadline - time.monotonic()))
    if isinstance(answer, Exception):
        raise answer
    return answer


class _Child:
    """管道只由 I/O 线程持有。超时覆盖写和读，不依赖子进程配合退出。"""

    def __init__(self, *, panel=False, resource_load=False):
        self.panel = None
        self.close_timeout = 2.0 if resource_load else 0.4
        if panel:
            from . import worker_panel
            self.panel = worker_panel
        self.requests = queue.SimpleQueue()
        self.replies = queue.SimpleQueue()
        self.serial = 0
        self.stopped = False
        self.temp = tempfile.TemporaryDirectory(prefix='bridge-worker-')
        env = {k: v for k, v in os.environ.items() if k.upper() in ('SYSTEMROOT', 'WINDIR', 'PATH', 'LANG')}
        env.update(TEMP=self.temp.name, TMP=self.temp.name, TMPDIR=self.temp.name, AGENT_BRIDGE_HOME=self.temp.name)
        try:
            self.proc = ProcessTree(
                [sys.executable, '-I', '-B', '-X', 'utf8', str(Path(__file__).resolve().with_name('worker_child.py'))],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                cwd=self.temp.name, env=env, own_helpers=True,
            )
        except BaseException:
            self.temp.cleanup()
            raise
        self.thread = threading.Thread(target=self._pump, daemon=True)
        try:
            self.thread.start()
        except BaseException:
            self.proc.terminate()
            self.proc.__exit__(*sys.exc_info())
            self.temp.cleanup()
            raise

    def _pump(self):
        try:
            with self.proc.stdin as writer, self.proc.stdout as reader:
                for frame in iter(self.requests.get, None):
                    writer.write(frame)
                    writer.flush()
                    limit = self.panel.MAX_FRAME if self.panel else MAX_FRAME
                    line = reader.readline(limit + 1)
                    if not line:
                        break
                    self.replies.put(line)
                    del frame, line  # 空闲时释放上一次图片及请求正文。
        except OSError:
            # EOF 和管道错误统一由等待方报告 worker_crashed。
            return
        finally:
            self.replies.put(None)

    def exchange(self, request, timeout, *, starting=False, callback=None):
        self.serial += 1
        tag = {'v': PROTOCOL, 'id': self.serial}
        deadline = time.monotonic() + timeout
        limit = self.panel.MAX_FRAME if self.panel else MAX_FRAME
        calls = self.panel.MAX_CALLS if self.panel else MAX_CALLS
        pack = partial(encode, limit=limit) if self.panel else encode
        frame = pack({**tag, **request})
        for count in range(calls + 1):
            self.requests.put(frame)
            try:
                line = self.replies.get(timeout=max(0, deadline - time.monotonic()))
                if line is None:
                    raise CliError('worker_crashed', FAILURES['worker_crashed'])
                if len(line) > limit:
                    raise CliError('worker_limit', FAILURES['worker_limit'])
                reply = decode(line)
                pack(reply)  # 拒绝转义孤代理字符等无法通过宿主 UTF-8 输出的值。
                if not line.endswith(b'\n') or not isinstance(reply, dict):
                    raise ValueError('frame')
                for key, value in tag.items():
                    actual = reply.pop(key, None)
                    if type(actual) is not int or actual != value:
                        raise ValueError('tag')
                if set(reply) == {'failure'}:
                    code = reply['failure']
                    if not isinstance(code, str) or code not in FAILURES:
                        raise ValueError('failure')
                    raise CliError(code, FAILURES[code])
                if set(reply) == {'result', 'changes'} and isinstance(reply['changes'], dict):
                    return reply
                if not starting and set(reply) == {'error'}:
                    err = reply['error']
                    if (not isinstance(err, dict) or set(err) != {'code', 'message', 'hint'}
                            or not all(isinstance(s, str) for s in err.values())
                            or not re.fullmatch('[a-z][a-z0-9_]{0,63}', err['code'])
                            or err['code'] in FAILURES):
                        raise ValueError('error')
                    if err['code'] in ('permission_denied', 'forbidden'):
                        raise CliError('permission_denied', FAILURES['permission_denied'])
                    return reply
                if starting or set(reply) != {'call'} or not callback:
                    raise ValueError('reply')
                if count == calls:
                    break
                answer = _host_call(callback, reply['call'], deadline)
                frame = pack({**tag, **answer})
            except queue.Empty:
                phase = '初始化' if starting else '调用'
                raise CliError('worker_timeout', f'插件进程{phase}超时') from None
            except FrameLimit:
                raise CliError('worker_limit', FAILURES['worker_limit']) from None
            except (TypeError, ValueError, RecursionError, OverflowError):
                raise CliError('worker_protocol', FAILURES['worker_protocol']) from None
        raise CliError('worker_limit', FAILURES['worker_limit'])

    def close(self):
        """进程树停止后释放管道和临时目录。失败仍由 pending 队列接管。"""
        self.requests.put(None)
        if not self.stopped:
            if self.panel:
                # 空闲面板读到 EOF 后先执行退役回调。阻塞中的请求仍由进程树兜底。
                try:
                    self.proc.wait(timeout=self.close_timeout)
                except subprocess.TimeoutExpired:
                    pass
            for attempt in range(3):
                try:
                    self.proc.terminate()  # 主进程提前退出时也要结束继承管道的辅助进程。
                    self.proc.wait(timeout=2)
                    break
                except (OSError, subprocess.TimeoutExpired):
                    if attempt == 2:
                        raise
            self.thread.join(timeout=1)
            if self.thread.is_alive():
                raise RuntimeError('插件进程读线程未退出')
            self.proc.__exit__(None, None, None)
            self.stopped = True
        # Windows Job 的派生进程在启动器退出后还可能短暂持有工作目录。
        for attempt in range(6):
            try:
                self.temp.cleanup()
                break
            except PermissionError:
                if os.name != 'nt' or attempt == 5:
                    raise
                time.sleep(0.01 * (attempt + 1))


def _resource_selection(data):
    """从当前请求复制一份选择，避免并发调用共享或改写授权。"""
    if not isinstance(data, dict):
        return None
    handle = {key: data.get(key) for key in _RESOURCE_KEYS}
    if all(isinstance(value, str) and _RESOURCE_TOKEN.fullmatch(value) for value in handle.values()):
        return handle
    return None


def _resource_fields(value, field):
    if isinstance(value, dict):
        return {key: _resource_fields(value[key], key) for key in _RESOURCE_FIELDS.get(field, ()) if key in value}
    if isinstance(value, list):
        return [_resource_fields(entry, field) for entry in value]
    return value


def _resource_result(item, selection):
    # intake 支持旧整数编号和候选查询。进程只获得指定版本的公开字段。
    if not isinstance(item, dict) or any(item.get(k) != v for k, v in selection.items()):
        raise CliError('asset_conflict', '资源引用已变化，请重新选择')
    result = dict(selection)
    for key in ('storage', 'collections', 'tags', 'preview_ready'):
        result[key] = item[key]
    for key in ('prompt', 'style'):
        result[key] = _resource_fields(item[key], 'record')
    return plugins.safe_public(result)


def capability_metadata(ctx):
    """宿主预登记与进程握手共用同一套 JSON 字段。"""
    rows = []
    for cap in ctx._capabilities:
        row = {k: v for k, v in cap.items() if k not in ('handler', 'public')}
        row['path_keys'] = list(cap['path_keys'])
        rows.append(row)
    return rows


def _same_registration(expected, actual):
    # provides 是映射，不能依赖清单键顺序。JSON 区分 true、1 和 1.0。
    if not isinstance(actual, dict) or actual.keys() != expected.keys() or not isinstance(actual['routes'], list):
        return False
    caps = actual['capabilities']
    if not isinstance(caps, list) or len(caps) != len(expected['capabilities']):
        return False

    def canonical(rows):
        return sorted(json.dumps(row, sort_keys=True) for row in rows)

    return (canonical(caps) == canonical(expected['capabilities'])
            and canonical(actual['routes']) == canonical(expected['routes']))


def _declared_schema(ctx, call):
    manifest = ctx.manifest
    on_demand = manifest.get('worker', {}).get('on_demand', False)
    if ctx._draw:
        from .draw_contract import data_only
        on_demand = on_demand or data_only(manifest)
    if not on_demand:
        return None

    # 只构造公开登记信息，不执行插件。仍交给 attach 校验保留名、权限和版本。
    from . import sdk
    api = sdk.Context(ctx)
    for name, version in manifest['provides'].items():
        handler = partial(call, name)
        if name in ctx._draw:
            row = ctx._draw[name]
            api.register_draw(row['kind'], row['id'], handler)
        else:
            api.register_capability(name, handler, version=version, scope='local', admin_only=True)
    routes = []
    if permissions.is_process_panel(manifest):
        from . import worker_panel
        routes = worker_panel.routes(manifest)
    return dict(capabilities=capability_metadata(ctx), routes=routes)


class Worker:
    def __init__(self, ctx, entry):
        self.ctx = ctx
        self.startup, self.timeout, self.limit = options(ctx.manifest)
        self.instance = config.state_root()
        self.panel = permissions.is_process_panel(ctx.manifest)
        relative = Path(ctx.plugin_id) if self.panel else Path('plugin_data') / ctx.plugin_id
        private = self.instance / relative
        if private.resolve() != self.instance.resolve() / relative:
            raise CliError('permission_denied', FAILURES['permission_denied'])
        if self.panel:
            self.serial = threading.Lock()
            self.pending = threading.BoundedSemaphore(32)
        self.source = None
        self.setup_changes = {}
        self.lock = threading.Lock()
        self.idle = []
        self._children = set()  # 包含正在握手、处理请求和空闲的所有进程
        self._inflight = set()
        self._closing = {}  # child -> (threading.Event, {"error": BaseException|None})
        self._starting = 0
        self.active = self.failures = 0
        self.closed = False
        self.schema = _declared_schema(ctx, self.call)
        self.on_demand = self.schema is not None
        atexit.register(self.close)
        try:
            root = ctx.root.resolve()
            if ctx._managed or self.panel:
                # 安装器交换正式目录期间，旧进程及新并发槽的延迟导入必须指向同一代。
                self.source = tempfile.TemporaryDirectory(prefix='bridge-code-')
                snapshot = Path(self.source.name) / ctx.plugin_id
                plugins._check_tree_no_links(root)
                shutil.copytree(root, snapshot)
                if self.panel:
                    from . import plugin_packages
                    receipt = plugin_packages.verify_panel(snapshot, ctx.manifest)
                    self.reviewed_official = receipt['official']
                entry = snapshot / entry.relative_to(ctx.root)
                root = snapshot
            manifest = {k: v for k, v in ctx.manifest.items() if k != 'uses'}
            self.init = dict(root=str(root), entry=str(entry.resolve()), manifest=manifest, private=str(private))
            if self.panel:
                self.init.update(home=str(Path.home()), host_root=str(config.ROOT))
            if self.on_demand:
                return
            child = self._start()
        except BaseException:
            with self.lock:
                children = list(self._children)
            if children:
                try:
                    self._dispose(children)
                except BaseException:
                    pass
            with self.lock:
                still = bool(self._children)
                if not still:
                    self.idle.clear()
            if still:
                track_pending(self)
            else:
                if self.source:
                    self.source.cleanup()
                try:
                    atexit.unregister(self.close)
                except Exception:
                    pass
            raise
        with self.lock:
            closed = self.closed
            if not closed:
                self.idle.append(child)
        if closed:
            self._dispose([child])

    def _maybe_unregister_atexit(self):
        unregister = False
        with self.lock:
            if self.closed and not self._children and self.active == 0 and self._starting == 0:
                self.idle.clear()
                if self.source:
                    self.source.cleanup()
                    self.source = None
                unregister = True
        if unregister:
            _untrack_pending(self)
            try:
                atexit.unregister(self.close)
            except Exception:
                pass

    def _state(self, target=None):
        if config.state_root() != self.instance:
            raise CliError('instance_changed', '实例已切换，请重新加载插件')
        values = self.ctx.settings.get_all() if self.ctx.settings_schema else {}
        store = {}
        if (self.ctx.permissions or {}).get('storage'):
            store, corrupt = self.ctx.store._read_state(limit=MAX_STORE)
            if corrupt:
                raise CliError('worker_storage', FAILURES['worker_storage'])
        state = dict(store=store, settings=values)
        if self.panel:
            from . import worker_panel
            state['panel'] = worker_panel.snapshot(self.ctx, target)
        return state

    def commit(self, changes):
        if not changes:
            return
        if not (self.ctx.permissions or {}).get('storage') or not plugins.can_write():
            raise CliError('permission_denied', FAILURES['permission_denied'])
        try:
            self.ctx.store.update(changes, limit=MAX_STORE)
        except (OSError, RuntimeError, ValueError, RecursionError):
            raise CliError('worker_storage', FAILURES['worker_storage']) from None

    def _callback(self, call, *, selection=None, target=None, body=None):
        if (not isinstance(call, dict) or set(call) != {'plugin', 'name', 'payload'}
                or not isinstance(call['plugin'], str) or not isinstance(call['name'], str)
                or not isinstance(call['payload'], dict)):
            raise CliError('worker_protocol', FAILURES['worker_protocol'])
        pid, name = call['plugin'], call['name']
        allowed = (self.ctx.permissions or {}).get('capabilities', ())
        if self.panel:
            from . import worker_panel
            worker_panel.check_call(self.ctx, target, body, call)
        if pid + ':' + name not in allowed or (not self.panel and (pid, name) not in permissions.SDK_CAPABILITIES):
            raise CliError('permission_denied', FAILURES['permission_denied'])
        manifest = self.ctx.manifest
        deps = [*manifest.get('requires', ()), *manifest.get('optional', ())]
        loaded = plugins.discover()
        if self.on_demand and plugins.browser_session_revoked():
            if self.panel:
                return {'error': 'session_expired'}
            raise CliError('permission_denied', FAILURES['permission_denied'])
        if self.closed or self.ctx not in loaded or config.state_root() != self.instance:
            return {'error': 'instance_changed'}
        if not any(r['provider'] == pid and r['capability'] == name and plugin_contract.available(r, loaded)
                   for r in deps):
            return {'error': 'capability_not_found'}
        try:
            if self.panel:
                return {'result': worker_panel.call_provider(self.ctx, call)}
            if (pid, name) == ('intake', 'asset.source'):
                return {'result': self._read_resource(call['payload'], selection)}
            return {'result': plugins.call_capability(name, call['payload'], plugin=pid)}
        except CliError as exc:
            if exc.code in ('forbidden', 'permission_denied'):
                raise CliError('permission_denied', FAILURES['permission_denied']) from None
            return {'error': exc.code}

    def _read_resource(self, payload, selection):
        if (not plugins.can_write() or not plugins.is_loopback(plugins.current_remote())
                or plugins.browser_session_revoked() or payload.keys() - _RESOURCE_KEYS):
            raise CliError('permission_denied', FAILURES['permission_denied'])
        if _resource_selection(payload) is None:
            raise CliError('bad_param', '请提供完整的资源句柄')
        if payload != selection:
            raise CliError('permission_denied', FAILURES['permission_denied'])
        reply = plugins.call_capability('asset.source', payload, plugin='intake')
        result = _resource_result(reply['result'], selection)
        self._check_context()
        return {'plugin': 'intake', 'name': 'asset.source', 'result': result}

    def _check_context(self, *, request_boundary=False):
        if plugins.browser_session_revoked():
            if request_boundary:
                raise CliError('forbidden', '会话已失效')
            raise CliError('permission_denied', FAILURES['permission_denied'])
        if self.closed or config.state_root() != self.instance or self.ctx not in plugins.discover():
            raise CliError('instance_changed', '实例已切换，请重新加载插件')

    def probe(self):
        """安装、重载和故障恢复先验证 setup，成功后释放试运行进程。"""
        child = self._start(probe=True)
        error = self._dispose([child])
        if error is not None:
            raise error

    def resume(self):
        """只在发布新一代后恢复用户已开启的后台任务，发现线程不等待握手。"""
        from . import worker_panel
        panel = self.ctx.manifest['panel']
        if panel.get('resume') and worker_panel.should_resume(Path(self.init['private']), panel):
            try:
                threading.Thread(target=self._resume, daemon=True).start()
            except RuntimeError:
                self._fault('worker_start', 'start')

    def _resume(self):
        with self.serial:
            with self.lock:
                if self.closed or self.idle:
                    return
            try:
                child = self._start()
            except CliError as exc:
                if exc.code in FAILURES:
                    self._fault(exc.code, 'start')
                return
            except Exception:
                self._fault('worker_start', 'start')
                return
            with self.lock:
                if not self.closed:
                    self.idle.append(child)

    def _watch(self, child):
        child.proc.wait()
        with self.lock:
            if self.closed or child in self._closing or child not in self._children:
                return
            if child in self._inflight:
                return  # exchange owns this failure and synchronously withdraws the registration.
        self._fault('worker_crashed', 'call')

    def _start(self, *, probe=False):
        with self.lock:
            if self.closed:
                raise CliError('worker_disabled', '插件进程已停用')
            self._starting += 1
        try:
            try:
                # A reviewed background provider may have to cancel a task and
                # persist its final receipt before the process tree is reclaimed.
                resource_load = self.panel and self.ctx.manifest['panel'].get('resource_load') is True
                child = _Child(panel=self.panel, resource_load=resource_load)
            except (OSError, RuntimeError) as exc:
                raise CliError('worker_start', '插件进程启动失败') from exc
            with self.lock:
                self._children.add(child)
                closed = self.closed
            try:
                if closed:
                    raise CliError('worker_disabled', '插件已卸载')
                init = {**self.init, **self._state()}
                if self.panel:
                    private = self.instance / self.ctx.plugin_id
                    if private.resolve() != self.instance.resolve() / self.ctx.plugin_id:
                        raise CliError('permission_denied', FAILURES['permission_denied'])
                    if probe:
                        init['private'] = str(Path(child.temp.name) / 'probe')
                reply = child.exchange(init, self.startup, starting=True)
                schema = reply['result']
                if self.schema is None:
                    self.setup_changes = reply['changes']
                    self.schema = schema
                elif self.on_demand:
                    if reply['changes'] or not _same_registration(self.schema, schema):
                        raise CliError('worker_changed', FAILURES['worker_changed'])
                elif self.schema != schema:
                    raise CliError('worker_changed', '插件注册信息已变化，请重新发现插件')
                if not probe:
                    threading.Thread(target=self._watch, args=(child,), daemon=True).start()
                return child
            except BaseException:
                if self._dispose([child]) is not None:
                    track_pending(self)
                raise
        finally:
            with self.lock:
                self._starting -= 1
            self._maybe_unregister_atexit()

    def _dispose(self, children):
        """并发安全的子进程回收；成功才移出 _children，失败保留可重试。"""
        first_error: Exception | None = None
        first_base: BaseException | None = None
        for child in list(children):
            owner = False
            with self.lock:
                if child not in self._children:
                    continue
                entry = self._closing.get(child)
                if entry is None:
                    event = threading.Event()
                    box: dict = {'error': None}
                    self._closing[child] = (event, box)
                    owner = True
                else:
                    event, box = entry
            if not owner:
                if not event.wait(timeout=15):
                    err: BaseException | None = RuntimeError('worker close 等待超时')
                else:
                    err = box.get('error')
                if isinstance(err, BaseException) and not isinstance(err, Exception):
                    err = RuntimeError(f'worker close interrupted: {type(err).__name__}')
                if isinstance(err, Exception) and first_error is None:
                    first_error = err
                continue
            err = None
            base_exc = None
            try:
                child.close()
            except BaseException as exc:  # noqa: BLE001
                err = exc
                if not isinstance(exc, Exception):
                    base_exc = exc
            finally:
                with self.lock:
                    self._closing.pop(child, None)
                    if err is None:
                        self._children.discard(child)
                        self.idle = [c for c in self.idle if c is not child]
                    box['error'] = err
                event.set()
                self._maybe_unregister_atexit()
            if isinstance(err, Exception) and first_error is None:
                first_error = err
            if base_exc is not None and first_base is None:
                first_base = base_exc
        if first_base is not None:
            raise first_base
        return first_error

    def status(self):
        with self.lock:
            return dict(active=self.active, max_concurrency=self.limit, failures=self.failures,
                        disabled=self.closed)

    def _fault(self, code, stage):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            self.failures += 1
        plugins._worker_fault(self.ctx, code, stage)

    def call(self, target, payload, body=None):
        if not self.panel:
            return self._call(target, payload, body)
        local_agent = (isinstance(target, str) and plugins.current_role() is None
                       and plugins.current_remote() is None
                       and target in self.ctx.manifest['panel'].get('agent', {}))
        if not (local_agent or plugins.is_local_admin_context()) or plugins.browser_session_revoked():
            raise CliError('forbidden', '进程面板仅限本机管理员使用')
        if isinstance(payload, dict):
            payload = {k: v for k, v in payload.items() if k != 't'}
        if not self.pending.acquire(blocking=False):
            raise CliError('worker_busy', '插件请求队列已满')
        try:
            if not self.serial.acquire(timeout=self.timeout):
                raise CliError('worker_busy', '插件正忙，请稍后重试')
            try:
                return self._call(target, payload, body)
            finally:
                self.serial.release()
        finally:
            self.pending.release()

    def _call(self, target, payload, body):
        draw = self.ctx._draw.get(target) if isinstance(target, str) else None
        if draw:
            from . import draw_contract
            plugins._require_draw_access()
            payload = draw_contract.request(draw, payload)
        if draw or self.on_demand:
            self._check_context(request_boundary=True)
        request = dict(target=target, payload=payload, body=body,
                       role=plugins.current_role(), remote=plugins.current_remote())
        try:
            limit = MAX_FRAME
            if self.panel:
                from . import worker_panel
                limit = worker_panel.MAX_FRAME
                encode(request, limit)
            else:
                encode(request)
        except (TypeError, ValueError, RecursionError, OverflowError):
            raise CliError('bad_param', f'插件请求必须是 {limit // (1024 * 1024)} MiB 以内的 JSON') from None
        with self.lock:
            if self.closed:
                raise CliError('worker_disabled', '插件进程已停用，请重试启用')
            if self.active >= self.limit:
                raise CliError('worker_busy', '插件并发已满，请稍后重试')
            self.active += 1
            child = self.idle.pop() if self.idle else None
            if child is not None:
                self._inflight.add(child)

        stage = 'start' if child is None else 'call'
        try:
            if child is None:
                child = self._start()
                with self.lock:
                    self._inflight.add(child)
                if self.on_demand:
                    self._check_context(request_boundary=True)
            stage = 'call'
            request.update(self._state(target))
            selection = None
            if 'intake:asset.source' in (self.ctx.permissions or {}).get('capabilities', ()):
                selection = _resource_selection(body if isinstance(target, list) else payload)
            callback = partial(self._callback, selection=selection, target=target, body=body)
            reply = child.exchange(request, self.timeout, callback=callback)
            if self.panel and 'result' in reply and worker_panel.media_route(self.ctx.manifest, target):
                reply['result'] = worker_panel.unpack_image(reply['result'])
            if draw and 'result' in reply:
                try:
                    reply['result'] = draw_contract.response(draw, payload, reply['result'])
                except (TypeError, ValueError):
                    raise CliError('worker_protocol', FAILURES['worker_protocol']) from None
            if self.panel or ((selection or draw or self.on_demand) and 'result' in reply):
                self._check_context(request_boundary=self.on_demand)
            with self.lock:
                if self.closed:
                    raise CliError('worker_disabled', '插件进程已停用')
                if 'result' in reply:
                    self.commit(reply['changes'])
        except CliError as exc:
            if exc.code in FAILURES:
                self._fault(exc.code, stage)
            raise
        except FrameLimit:
            raise CliError('bad_param', f'请求与插件私有数据合计超过 {limit // (1024 * 1024)} MiB') from None
        except Exception:
            self._fault('worker_failed', stage)
            raise CliError('worker_failed', FAILURES['worker_failed']) from None
        finally:
            exited = False
            with self.lock:
                self.active -= 1
                self._inflight.discard(child)
                if not self.closed and child is not None:
                    # The watcher defers to exchange while a reply is in flight.
                    exited = child.proc.poll() is not None
                    if not exited:
                        self.idle.append(child)
            if exited:
                self._fault('worker_crashed', 'call')
            self._maybe_unregister_atexit()
        if 'error' in reply:
            err = reply['error']
            message = plugins._public_error(plugin_logs._redact(err['message'], 300))
            hint = plugins._scrub_paths(plugin_logs._redact(err['hint'], 300))
            raise CliError(err['code'], message, hint)
        return reply['result']

    def restart(self):
        with self.lock:
            if self.active or self.closed:
                raise CliError('worker_busy', '插件正忙或已卸载')
            old_failures = self.failures
            old, self.idle = self.idle, []
        err = self._dispose(old)
        if err is not None:
            with self.lock:
                self.failures = old_failures
                still = bool(self._children)
            if still:
                track_pending(self)
            raise CliError('worker_close_failed', '插件进程关闭失败')
        with self.lock:
            self.failures = 0
        self._maybe_unregister_atexit()
        if self.panel:
            self.resume()

    def close(self):
        with self.lock:
            self.closed = True
            old = list(self._children)
        err = self._dispose(old)
        if err is not None:
            with self.lock:
                still = bool(self._children)
            if still:
                track_pending(self)
        self._maybe_unregister_atexit()
        if err is not None:
            raise err


def attach(ctx, entry, loaded, *, probe=False):
    ctx._draw = {}
    for row in ctx.manifest.get('draw', ()):
        from .draw_contract import name
        descriptor = {k: v for k, v in row.items() if k != 'data'}
        ctx._draw[name(row['kind'], row['id'])] = dict(descriptor, provider=ctx.plugin_id)
    worker = Worker(ctx, entry)
    ctx._worker = worker
    try:
        schema = worker.schema
        if (not isinstance(schema, dict) or set(schema) != {'capabilities', 'routes'}
                or not all(isinstance(rows, list) and len(rows) <= 128 for rows in schema.values())):
            raise CliError('worker_protocol', FAILURES['worker_protocol'])
        protected = {c['name'] for owner in loaded if owner.plugin_id in permissions.OFFICIAL_PLUGINS
                     for c in owner._capabilities}
        for cap in schema['capabilities']:
            if (not isinstance(cap, dict) or set(cap) != {'name', 'title', 'kind', 'scope', 'admin_only', 'version',
                                                        'path_keys', 'description', 'payload', 'result'}
                    or type(cap['admin_only']) is not bool or not isinstance(cap['path_keys'], list)):
                raise CliError('worker_protocol', FAILURES['worker_protocol'])
            if cap['name'] in protected or cap['name'].split('.')[0] in permissions.CORE_PLUGINS:
                raise CliError('permission_denied', FAILURES['permission_denied'])
            if cap['name'] in ctx._draw and (cap['scope'] != 'local' or not cap['admin_only']):
                raise CliError('permission_denied', FAILURES['permission_denied'])
            if not worker.on_demand:
                ctx.register_capability(handler=partial(worker.call, cap['name']), **cap)
        actual = {cap['name']: cap['version'] for cap in ctx._capabilities}
        if 'provides' in ctx.manifest and actual != ctx.manifest['provides']:
            raise CliError('worker_changed', FAILURES['worker_changed'])
        if worker.panel:
            from . import worker_panel
            worker_panel.register(ctx)
        if worker.on_demand and probe:
            worker.probe()
        for route in schema['routes']:
            if (not isinstance(route, list) or len(route) != 4 or not isinstance(route[1], str)
                    or any(type(flag) is not bool for flag in route[2:])):
                raise CliError('worker_protocol', FAILURES['worker_protocol'])
            method, path, local, browser = route
            handler = partial(worker.call, [method, path])
            handler.local_browser_only = local
            handler.browser_session_only = browser
            handler.recheck_admin = worker.panel
            if (worker.panel and method == 'POST'
                    and path == f"/api/{ctx.plugin_id}/" + ctx.manifest['panel'].get('large_post', '')):
                handler.max_body = worker_panel.MAX_BODY
            ctx.register_route(method, path, handler)
    except BaseException:
        try:
            worker.close()
        except BaseException as exc:  # noqa: BLE001
            print(f'[plugin:{ctx.plugin_id}] 关闭失败进程出错：{type(exc).__name__}', file=sys.stderr)
        with worker.lock:
            still = bool(worker._children)
        if still:
            track_pending(worker)
        raise
