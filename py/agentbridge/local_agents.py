"""Text-only bridges to selected, locally installed agent CLIs.

Discovery never runs an executable or opens an agent's user profile. The browser
can confirm a detected installation, but cannot supply an argv, cwd or path.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time

from .process_tree import ProcessTree

NAMES = {'codex': 'Codex', 'dsh': 'DeepSeek DSH', 'zcode': 'ZCode',
         'agy': 'Antigravity', 'claude': 'Claude Code'}
_NODE_ENTRIES = {
    'codex': ('@openai/codex/bin/codex.js',),
    'dsh': ('@deepseek-ai/dsh/lib/bin.js',),
    'claude': ('@anthropic-ai/claude-code/bin/claude.exe', '@anthropic-ai/claude-code/cli.js'),
}
# DSH documents --patch as a per-invocation overlay. Restore only the agent's
# own login services, and give its native tool registry an empty allowlist.
_DSH_PATCH = """- id: credentials
  disabled: false
- id: authorization
  disabled: false
- id: deepseek-account
  disabled: false
- id: tool-registry-ptc
  disabled: true
- id: tool-registry-native
  disabled: false
  config:
    allow: []
- id: agent-instructions
  disabled: true
- id: session-log-deepseek
  disabled: true
"""
_LIMIT = 2 * 1024 * 1024
_INCOMPLETE = '本机 Agent 回复未完成，请检查客户端版本、登录和模型额度。'
_UNSUPPORTED = '本机 Agent 协议不兼容，请核对客户端版本。'


class AgentError(Exception):
    """Only fixed, user-safe messages leave the CLI boundary."""


def _directories():
    for raw in os.get_exec_path():
        folder = Path(raw.strip('"'))
        if folder.is_absolute() and folder != Path.cwd() and not str(folder).startswith('\\\\'):
            yield folder
    # Windows desktop launchers often inherit a smaller PATH than terminals.
    if os.name == 'nt':
        if os.environ.get('APPDATA'):
            yield Path(os.environ['APPDATA']) / 'npm'
        if os.environ.get('ProgramFiles'):
            yield Path(os.environ['ProgramFiles']) / 'nodejs'
    yield Path.home() / '.local' / 'bin'


def _entries(key, directories):
    # Custom installations can be selected only by the local service owner.
    override = os.environ.get('BRIDGE_AGENT_' + key.upper())
    if override:
        path = Path(override)
        allowed = {key + '.exe' if os.name == 'nt' else key}
        if key == 'dsh':
            allowed.add('bin.js')
        elif key == 'zcode':
            allowed.add('zcode.cjs')
        if path.name in allowed and not str(path).startswith('\\\\'):
            yield path
        return
    if key == 'zcode' and os.environ.get('LOCALAPPDATA'):
        yield Path(os.environ['LOCALAPPDATA']) / 'Programs/ZCode/resources/glm/zcode.cjs'
    for folder in directories:
        if key != 'dsh':
            # Never run .cmd/.bat or invoke an interpreter on a browser path.
            yield folder / (key + '.exe' if os.name == 'nt' else key)
        if os.name == 'nt':
            for entry in _NODE_ENTRIES.get(key, ()):
                yield folder / 'node_modules' / entry
        elif key == 'dsh':
            yield folder / 'dsh'
    if key == 'codex' and os.environ.get('LOCALAPPDATA'):
        base = Path(os.environ['LOCALAPPDATA']) / 'OpenAI/Codex/bin'
        yield from sorted(base.glob('*/codex.exe'), key=lambda p: p.stat().st_mtime_ns, reverse=True)
    if key == 'zcode':
        for folder in ('/Applications/ZCode.app/Contents/Resources', '/opt/ZCode/resources', '/usr/lib/zcode'):
            yield Path(folder) / 'glm/zcode.cjs'


def _dsh_supported(entry):
    # Older native registries ignore config.allow. Accept only an identifiable
    # official npm installation from the 0.4+ line with the documented overlay.
    if entry.name != 'bin.js' or entry.parent.name != 'lib':
        return False
    try:
        package = json.loads((entry.parents[1] / 'package.json').read_text('utf-8'))
        version = package['version'].split('.')
        return (package['name'] == '@deepseek-ai/dsh' and
                (int(version[0]), int(version[1])) >= (0, 4))
    except (OSError, ValueError, KeyError, AttributeError, TypeError, IndexError):
        return False


def _resolve(key):
    directories = tuple(dict.fromkeys(_directories()))
    node = 'node.exe' if os.name == 'nt' else 'node'
    for candidate in _entries(key, directories):
        if not candidate.is_absolute() or not candidate.is_file():
            continue
        path = candidate.resolve()
        if str(path).startswith('\\\\'):
            continue
        if key == 'dsh' and not _dsh_supported(path):
            continue
        if key == 'zcode' and path.suffix.lower() == '.exe' and (path.parent / 'resources/glm/zcode.cjs').is_file():
            continue  # Desktop Electron executable, not the CLI.
        if path.suffix in ('.js', '.cjs'):
            for folder in directories:
                runtime = folder / node
                if runtime.is_file() and os.access(runtime, os.X_OK):
                    return [runtime.resolve(), path]
        elif os.access(path, os.X_OK) and (os.name != 'nt' or path.suffix.lower() == '.exe'):
            return [path]
    return []


def _identity(argv):
    files = []
    for path in argv:
        stat = path.stat()
        files.append((str(path), stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns))
    return hashlib.sha256(json.dumps(files).encode()).hexdigest()


def discover():
    result = []
    for key, name in NAMES.items():
        try:
            argv = _resolve(key)
            stamp = _identity(argv) if argv else ''
        except (OSError, RuntimeError):
            argv, stamp = [], ''
        result.append(dict(agent=key, name=name, stamp=stamp, paths=list(map(str, argv))))
    return result


def _command(key, stamp, cwd):
    argv = _resolve(key)
    if not argv or _identity(argv) != stamp:
        raise AgentError('本机 Agent 安装位置或版本已变更，请重新检测并绑定。')
    if key == 'dsh':
        patch = cwd / 'text-only.yml'
        patch.write_text(_DSH_PATCH, encoding='utf-8')
        flags = ['--profile', 'headless', '--patch', str(patch), '--permission-mode', 'read-only',
                 '--approval-policy', 'never', '--json', '-']
    elif key == 'codex':
        flags = ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check',
                 '--sandbox', 'read-only', '--web-search', 'disabled', '--no-read-memories',
                 '--no-subagents', '-c', 'approval_policy="never"', '--json']
        for feature in ('shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'js_repl'):
            flags.extend(['-c', f'features.{feature}=false'])
        flags.append('-')
    elif key == 'claude':
        flags = ['--print', '--safe-mode', '--tools', '', '--permission-mode', 'dontAsk',
                 '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
                 '--verbose', '--output-format', 'stream-json', '--include-partial-messages']
    elif key == 'agy':
        flags = ['--no-server', '--disable-slash-commands', '--mode', 'default',
                 '--settings', '{"toolPermission":"strict","allowNonWorkspaceAccess":false}',
                 '--input-format', 'stream-json', '--output-format', 'stream-json']
    elif key == 'zcode':
        flags = ['app-server', '--stdio']
    else:
        raise AgentError(_UNSUPPORTED)
    return [*map(str, argv), *flags]


def _read(proc):
    total = 0
    while raw := proc.stdout.readline(_LIMIT + 1):
        total += len(raw)
        if total > _LIMIT:
            raise AgentError('本机 Agent 事件流过大，已停止。')
        if raw.strip():
            event = json.loads(raw)
            if not isinstance(event, dict):
                raise AgentError(_UNSUPPORTED)
            yield event


def _write(proc, data):
    if not isinstance(data, str):
        data = json.dumps(data, ensure_ascii=False)
    proc.stdin.write((data + '\n').encode('utf-8'))
    proc.stdin.flush()


def _zcode(proc, events, prompt, cwd):
    # ZCode app-server uses strict NDJSON envelopes, without a jsonrpc field.
    def request(number, method, **params):
        _write(proc, dict(id=number, method=method, params=params))
        for event in events:
            if 'error' in event or ('id' in event and 'method' in event):
                raise AgentError(_INCOMPLETE)
            if event.get('id') == number:
                return event['result']
        raise AgentError(_INCOMPLETE)

    created = request(1, 'session/create', workspace=dict(workspacePath=str(cwd), workspaceKey=cwd.name),
                      toolAllowlist=[], mcpServers=[], mode='plan', titleGenerationEnabled=False)
    session = created['session']['sessionId']
    request(2, 'session/subscribe', sessionId=session, deliveryKind='desktop-continuous')
    # Events may arrive before the acknowledgement for session/send.
    _write(proc, dict(id=3, method='session/send', params=dict(sessionId=session, content=prompt)))
    for event in events:
        if 'error' in event or ('id' in event and 'method' in event):
            raise AgentError(_INCOMPLETE)
        if event.get('method') != 'session/event':
            continue
        body = event['params']
        if body.get('sessionId') != session:
            continue
        kind = body['type']
        payload = body.get('payload', {})
        if kind in ('turn.failed', 'permission.requested', 'userInput.requested', 'tool.updated'):
            raise AgentError(_INCOMPLETE)
        if kind == 'part.delta' and payload.get('field') == 'text':
            yield payload['delta']
        if kind == 'turn.completed':
            if payload.get('toolCallCount'):
                raise AgentError(_INCOMPLETE)
            proc.stdin.close()
            return payload['response']
    raise AgentError(_INCOMPLETE)


def _reply(key, proc, prompt, cwd):
    events = _read(proc)
    if key == 'zcode':
        return (yield from _zcode(proc, events, prompt, cwd))
    if key == 'agy':
        _write(proc, dict(event='user', message=dict(content=prompt)))
    else:
        _write(proc, prompt)
    proc.stdin.close()
    answer = None
    completed = False
    for event in events:
        kind = event.get('type', event.get('event'))
        if kind in ('error', 'turn.failed', 'tool_call'):
            raise AgentError(_INCOMPLETE)
        if key == 'codex':
            if kind == 'item.completed':
                item = event['item']
                if item['type'] == 'agent_message' and item.get('phase') != 'commentary':
                    answer = item['text']
            if kind == 'turn.completed':
                completed = True
        elif key == 'dsh' and kind == 'final':
            completed = event['reason']['kind'] == 'completed'
            answer = event['text']
        elif key == 'claude':
            if kind == 'stream_event':
                delta = event['event'].get('delta', {})
                if delta.get('type') == 'text_delta':
                    yield delta['text']
            if kind == 'result':
                completed = event['subtype'] == 'success' and not event.get('is_error')
                answer = event.get('result')
        elif key == 'agy':
            if kind == 'step_update':
                step = event['step_update']
                if step['step_type'] == 'agent_response' and step.get('text_delta'):
                    yield step['text_delta']
            if kind == 'result':
                completed = event['result']['status'] == 'SUCCESS'
                answer = event['result']['response']
    if not completed:
        raise AgentError(_INCOMPLETE)
    return answer


def _run(argv, key, prompt, cwd, cancel, deadline):
    # An agent may block before reading stdin, mid-line, or during shutdown.
    # A watchdog handles all three without an unbounded pipe-reader queue.
    finished = threading.Event()
    with ProcessTree(argv, own_helpers=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                     stderr=subprocess.DEVNULL, cwd=cwd, shell=False) as proc:
        def watch():
            while not finished.wait(.1):
                if cancel.is_set() or time.monotonic() >= deadline:
                    proc.terminate()
                    return

        watcher = threading.Thread(target=watch, daemon=True)
        watcher.start()
        try:
            chunks = _reply(key, proc, prompt, cwd)
            emitted = ''
            while True:
                try:
                    chunk = next(chunks)
                except StopIteration as result:
                    answer = result.value
                    break
                if cancel.is_set():
                    return
                if not isinstance(chunk, str) or len(emitted) + len(chunk) > 60000:
                    raise AgentError('本机 Agent 回复过长，已停止。')
                emitted += chunk
                yield chunk
            if proc.wait() or time.monotonic() >= deadline or not isinstance(answer, str) or not answer.strip():
                raise AgentError(_INCOMPLETE)
            if not answer.startswith(emitted):
                raise AgentError('本机 Agent 最终回复与流式内容不一致，请重试。')
            if len(answer) > len(emitted):
                yield answer[len(emitted):]
        finally:
            finished.set()
            watcher.join()
            if proc.returncode is None:
                proc.terminate()


def _cleanup(directory):
    # After TerminateJobObject, Windows can report zero active job processes
    # while a child still holds its cwd open (ERROR_SHARING_VIOLATION).
    for attempt in range(6):
        try:
            directory.cleanup()
            return
        except OSError as exc:
            if getattr(exc, 'winerror', None) != 32 or attempt == 5:
                raise AgentError('本机 Agent 临时工作目录清理失败。') from exc
            time.sleep(.01 * 2**attempt)


def stream(model, messages, cancel, deadline):
    key = model['agent']
    if key not in NAMES or cancel.is_set():
        return
    # New isolated turn each time. Never resume or attach to personal sessions.
    prompt = ('请只用文字回答最后一条用户消息，遵循 system 的格式要求。不要调用工具或执行命令。\n'
              + json.dumps(messages, ensure_ascii=False))
    if len(prompt) > 240000:
        raise AgentError('会话过长，请新建对话或缩短上下文。')
    directory = None
    try:
        directory = tempfile.TemporaryDirectory(prefix='bridge-agent-')
        cwd = Path(directory.name).resolve()
        argv = _command(key, model['stamp'], cwd)
        if not cancel.is_set() and time.monotonic() < deadline:
            yield from _run(argv, key, prompt, cwd, cancel, deadline)
    except (KeyError, TypeError, ValueError, AttributeError, RecursionError):
        raise AgentError(_UNSUPPORTED) from None
    except (OSError, AgentError) as exc:
        if cancel.is_set():
            return
        if time.monotonic() >= deadline:
            raise AgentError('本机 Agent 请求超时，已停止。') from None
        if isinstance(exc, AgentError):
            raise
        raise AgentError('启动或连接本机 Agent 失败，请检查安装和登录状态。') from None
    finally:
        if directory is not None:
            _cleanup(directory)
