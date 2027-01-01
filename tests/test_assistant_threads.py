"""Independent protocol and authorization checks for the floating assistant."""
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from unittest.mock import Mock, patch
import unittest
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT)]

from agentbridge import local_agents as agents
from agentbridge.output import CliError
from plugins.creative_studio import assistant, plugin, workspace


FAKE_CODEX = r"""
import json
import os
from pathlib import Path
import sys
import time

argv = sys.argv[1:]
scenario = json.loads(Path(os.environ['MIMI_CODEX_SCENARIO']).read_text('utf-8'))
log = Path(os.environ['MIMI_CODEX_LOG'])

def record(kind, data=None):
    with log.open('a', encoding='utf-8') as stream:
        stream.write(json.dumps({'kind': kind, 'argv': argv, 'cwd': str(Path.cwd()),
                                 'data': data}, ensure_ascii=False) + '\n')

def emit(value):
    if isinstance(value, str):
        print(value, flush=True)
    else:
        print(json.dumps(value), flush=True)

record('start')
if argv[:1] == ['app-server']:
    def receive():
        line = sys.stdin.readline()
        if not line:
            return None
        value = json.loads(line)
        record('stdin', value)
        return value

    request = receive()
    if scenario.get('list_timeout'):
        time.sleep(20)
        raise SystemExit(0)
    if scenario.get('initialize_error'):
        emit({'id': request['id'], 'error': {'code': -32000, 'message': 'private'}})
        raise SystemExit(0)
    emit({'id': request['id'], 'result': {'userAgent': 'fake-codex'}})
    initialized = receive()
    if initialized != {'method': 'initialized'}:
        raise SystemExit(9)
    probe = receive()
    if scenario.get('probe_ignored'):
        emit({'id': probe['id'], 'result': {'data': scenario.get('rows', [])[:1]}})
    elif scenario.get('probe_cursor'):
        emit({'id': probe['id'], 'result': {'data': [], 'nextCursor': 'ignored'}})
    elif scenario.get('probe_error'):
        emit({'id': probe['id'], 'error': {'code': -32601, 'message': 'old'}})
    else:
        emit({'id': probe['id'], 'result': {'data': []}})
    query = receive()
    if query is None:
        raise SystemExit(0)
    if scenario.get('query_error'):
        emit({'id': query['id'], 'error': {'code': -32000, 'message': 'private'}})
        raise SystemExit(0)
    result = {'data': scenario.get('rows', [])}
    if 'nextCursor' in scenario:
        result['nextCursor'] = scenario['nextCursor']
    emit({'id': query['id'], 'result': result})
    if scenario.get('hold'):
        time.sleep(20)
    raise SystemExit(0)

if argv[:1] == ['exec']:
    prompt = sys.stdin.read()
    record('prompt', prompt)
    for event in scenario.get('events', []):
        emit(event)
    raise SystemExit(int(scenario.get('exit', 0)))

raise SystemExit(8)
"""


class FakeCodex(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.fake = self.base / 'fake-codex.py'
        self.fake.write_text(FAKE_CODEX, encoding='utf-8')
        self.log = self.base / 'calls.jsonl'
        self.scenario = self.base / 'scenario.json'
        self.install = patch.object(
            agents, '_installation',
            side_effect=lambda key, stamp: [sys.executable, '-I', '-B', '-X', 'utf8', str(self.fake)])
        self.install.start()
        self.addCleanup(self.install.stop)
        self.model = dict(id='codex-1', agent='codex', stamp='installed-stamp', model='Codex')

    def configure(self, scenario):
        self.scenario.write_text(json.dumps(scenario, ensure_ascii=False), encoding='utf-8')
        environment = {'MIMI_CODEX_SCENARIO': str(self.scenario), 'MIMI_CODEX_LOG': str(self.log)}
        return patch.dict(os.environ, environment, clear=False)

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text('utf-8').splitlines()]

    def row(self, ident, *, name='会话', updated=10, status='idle', **extra):
        return dict(id=ident, name=name, updatedAt=updated, status=dict(type=status), **extra)

    def test_list_handshake_filters_metadata_and_forwards_cursor(self):
        allowed = str(uuid4())
        not_loaded = str(uuid4())
        rows = [
            self.row(allowed, name='  名称\n带  空白 ' + '长' * 140, updated=123),
            self.row(str(uuid4()), name='临时', ephemeral=True),
            self.row(str(uuid4()), name='子会话', parentThreadId=allowed),
            self.row(str(uuid4()), name='运行中', status='active'),
            self.row(not_loaded, name='', status='notLoaded', updated=456),
        ]
        scenario = dict(rows=rows, nextCursor='next-page')
        with self.configure(scenario):
            listed, more = agents.codex_threads(self.model, cursor='cursor-1')
        self.assertEqual(more, 'next-page')
        self.assertEqual([row['id'] for row in listed], [allowed, not_loaded])
        self.assertEqual(listed[0]['name'], ' '.join(rows[0]['name'].split())[:100])
        self.assertEqual((listed[1]['name'], listed[1]['updated']), ('未命名会话', 456))
        self.assertEqual(set(listed[0]), {'id', 'name', 'updated'})

        calls = self.calls()
        self.assertEqual([entry['kind'] for entry in calls], ['start', 'stdin', 'stdin', 'stdin', 'stdin'])
        self.assertEqual(calls[0]['argv'][:3], ['app-server', '--listen', 'stdio://'])
        self.assertIn('features.hooks=false', calls[0]['argv'])
        self.assertIn('features.plugins=false', calls[0]['argv'])
        self.assertIn('features.apps=false', calls[0]['argv'])
        stdin = [entry['data'] for entry in calls if entry['kind'] == 'stdin']
        self.assertEqual([item['method'] for item in stdin[:3]],
                         ['initialize', 'initialized', 'thread/list'])
        probe = stdin[2]['params']
        self.assertEqual(probe, dict(currentAccountOnly=True, includedThreadIds=[], limit=1))
        actual = stdin[3]['params']
        self.assertEqual(actual['currentAccountOnly'], True)
        self.assertEqual(actual['archived'], False)
        self.assertEqual(actual['limit'], 25)
        self.assertEqual(actual['sortKey'], 'updated_at')
        self.assertEqual(actual['cursor'], 'cursor-1')
        self.assertEqual(actual['sourceKinds'], ['cli', 'vscode', 'appServer', 'exec'])
        self.assertFalse(Path(calls[0]['cwd']).exists())

    def test_list_rejects_old_filter_bad_shapes_and_rechecks_selected_thread(self):
        ident = str(uuid4())
        problems = [
            (dict(probe_ignored=True, rows=[self.row(ident)]), '不兼容'),
            (dict(probe_cursor=True, rows=[self.row(ident)]), '不兼容'),
            (dict(probe_error=True, rows=[self.row(ident)]), '不兼容'),
            (dict(rows=[self.row(ident)] * 26), '不兼容'),
            (dict(rows=[self.row(ident)], nextCursor='c' * 2049), '不兼容'),
            (dict(rows=[self.row('not-a-uuid')]), '标识无效'),
        ]
        for scenario, message in problems:
            with self.subTest(scenario=scenario):
                self.log.unlink(missing_ok=True)
                with self.configure(scenario), self.assertRaisesRegex(agents.AgentError, message):
                    agents.codex_threads(self.model)
        self.assertFalse(any(call['kind'] == 'stdin' and
                             call['data'].get('params', {}).get('includedThreadIds')
                             for call in self.calls()))

        with self.configure(dict(rows=[self.row(ident)])):
            rows, more = agents.codex_threads(self.model, thread=ident)
        self.assertEqual(([row['id'] for row in rows], more), ([ident], None))
        query = [call for call in self.calls() if call['kind'] == 'stdin'][-1]['data']
        self.assertEqual(query['params']['includedThreadIds'], [ident])
        self.assertEqual(query['params']['limit'], 1)
        with self.assertRaisesRegex(agents.AgentError, '标识无效'):
            agents.codex_threads(self.model, thread='not-a-uuid')
        with self.configure(dict(rows=[self.row(str(uuid4()))])):
            with self.assertRaisesRegex(agents.AgentError, '不可用'):
                agents.codex_threads(self.model, thread=ident)

    def test_list_timeout_terminates_process_tree_and_removes_workdir(self):
        clock = [0]

        def monotonic():
            clock[0] += 2
            return clock[0]

        with self.configure(dict(list_timeout=True)), patch.object(agents.time, 'monotonic', side_effect=monotonic):
            before = time.time()
            with self.assertRaisesRegex(agents.AgentError, '超时'):
                agents.codex_threads(self.model)
            self.assertLess(time.time() - before, 3)
        self.assertFalse(Path(self.calls()[0]['cwd']).exists())

    def test_resume_uses_stdin_and_sanitizes_protocol_events(self):
        ident = str(uuid4())
        scenario = dict(
            rows=[self.row(ident)],
            events=[
                {'type': 'thread.started', 'thread_id': ident},
                {'type': 'turn.started'},
                {'type': 'item.completed',
                 'item': {'type': 'error', 'severity': 'warning', 'message': 'synthetic warning'}},
                {'type': 'item.completed',
                 'item': {'type': 'agent_message', 'phase': 'commentary', 'text': 'ignored'}},
                {'type': 'item.completed',
                 'item': {'type': 'agent_message', 'text': 'first final'}},
                {'type': 'turn.completed'},
            ],
        )
        model = dict(self.model, _codex_thread=ident)
        messages = [dict(role='user', content='synthetic private question')]
        with self.configure(scenario):
            output = ''.join(agents.stream(model, messages, threading.Event(), time.monotonic() + 5))
        self.assertEqual(output, 'first final')
        calls = self.calls()
        self.assertEqual([entry['argv'][0] for entry in calls if entry['kind'] == 'start'],
                         ['app-server', 'exec'])
        exec_call = [entry for entry in calls if entry['kind'] == 'start' and entry['argv'][0] == 'exec'][0]
        argv = exec_call['argv']
        for pair in (('--sandbox', 'read-only'), ('--web-search', 'disabled')):
            index = argv.index(pair[0])
            self.assertEqual(argv[index + 1], pair[1])
        self.assertIn('--ignore-user-config', argv)
        self.assertIn('--skip-git-repo-check', argv)
        self.assertIn('--json', argv)
        self.assertEqual(argv[-3:], ['resume', ident, '-'])
        for feature in ('shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'js_repl',
                        'multi_agent', 'multi_agent_v2', 'browser_use', 'computer_use',
                        'image_generation'):
            self.assertTrue(any(flag.endswith('.%s=false' % feature) for flag in argv), feature)
        self.assertNotIn('synthetic private question', ' '.join(argv))
        prompts = [entry['data'] for entry in calls if entry['kind'] == 'prompt']
        self.assertEqual(len(prompts), 1)
        self.assertIn('synthetic private question', prompts[0])
        self.assertFalse(Path(exec_call['cwd']).exists())

    def test_resume_rejects_wrong_thread_tools_truncation_and_malformed_streams(self):
        ident, other = str(uuid4()), str(uuid4())
        bad_events = [
            ([{'type': 'thread.started', 'thread_id': other}, {'type': 'turn.completed'}],
             '会话与选择不符', 0),
            ([{'type': 'thread.started', 'thread_id': ident},
              {'type': 'tool_call', 'name': 'shell'}], '未完成', 0),
            ([{'type': 'thread.started', 'thread_id': ident},
              {'type': 'item.completed', 'item': {'type': 'command_execution'}}], '之外的操作', 0),
            ([{'type': 'thread.started', 'thread_id': ident},
              {'type': 'unexpected.event'}], '不兼容', 0),
            ([{'type': 'thread.started', 'thread_id': ident},
              {'type': 'item.completed', 'item': {'type': 'agent_message', 'text': 'partial'}}],
             '未完成', 0),
            ([{'type': 'thread.started', 'thread_id': ident},
              {'type': 'turn.failed', 'message': 'synthetic secret'}], '未完成', 0),
            (['not-json synthetic secret'], '不兼容', 0),
        ]
        for events, message, code in bad_events:
            with self.subTest(message=message, events=events[:2]):
                self.log.unlink(missing_ok=True)
                scenario = dict(rows=[self.row(ident)], events=events, exit=code)
                model = dict(self.model, _codex_thread=ident)
                with self.configure(scenario), self.assertRaisesRegex(agents.AgentError, message) as caught:
                    list(agents.stream(model, [dict(role='user', content='hello')],
                                       threading.Event(), time.monotonic() + 5))
                self.assertNotIn('synthetic secret', str(caught.exception))
                self.assertNotIn(str(self.base), str(caught.exception))

    def test_assistant_rejects_oversized_agent_reply_without_echoing_content(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name)
        store = workspace.Store(base / 'instance')
        with store.db() as con:
            store.put(con, 'models', [dict(id='codex-1', agent='codex', stamp='stamp', model='Codex')])
        assistant_api = assistant.Assistant(store)
        self.addCleanup(assistant_api.retire)

        def oversized(model, messages, cancel, deadline):
            yield 'x' * 60001

        with patch.object(agents, 'stream', side_effect=oversized):
            job = assistant_api.start(dict(
                models=['codex-1'], prompt='synthetic', craft=False,
                workflow_chat=True, confirm=True))
            deadline = time.monotonic() + 3
            result = assistant_api.poll(dict(id=job['id']))
            while result['status'] == 'running' and time.monotonic() < deadline:
                time.sleep(.02)
                result = assistant_api.poll(dict(id=job['id']))
        self.assertEqual(result['status'], 'error')
        self.assertIn('过长', result['error'])
        self.assertNotIn('x' * 100, str(result))


class AssistantThreadAndSwitchTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.store = workspace.Store(self.base / 'instance')
        self.ai = assistant.Assistant(self.store)
        self.addCleanup(self.ai.retire)
        with self.store.db() as con:
            self.store.put(con, 'models', [
                dict(id='codex-1', agent='codex', stamp='stamp-a', model='Codex'),
                dict(id='api-1', model='demo', url='http://127.0.0.1:9/v1',
                     sealed='opaque-test-key'),
            ])

    def resume_request(self, ticket, **extra):
        value = dict(models=['codex-1'], prompt='synthetic', craft=False,
                     workflow_chat=True, resume=ticket, resume_confirm=True)
        value.update(extra)
        return value

    def test_thread_tickets_bind_model_stamp_limit_and_validate_resume_fields(self):
        ident = str(uuid4())
        with patch.object(agents, 'codex_threads', return_value=([dict(id=ident, name='A', updated=1)], 'cur')):
            listed = self.ai.codex_threads(dict(model='codex-1', confirm=True))
        self.assertEqual(listed['cursor'], 'cur')
        self.assertEqual(len(listed['threads']), 1)
        ticket = listed['threads'][0]['ticket']
        chain, _, _, _, _ = self.ai._prepare(self.resume_request(ticket))
        self.assertEqual(chain[0]['_codex_thread'], ident)

        bad = [
            dict(model='codex-1'),
            dict(model='codex-1', confirm=False),
            dict(model='codex-1', confirm=True, extra=True),
            dict(model='codex-1', confirm=True, cursor='x' * 2049),
        ]
        with patch.object(agents, 'codex_threads') as called:
            for payload in bad:
                with self.subTest(payload=payload), self.assertRaises(CliError):
                    self.ai.codex_threads(payload)
            called.assert_not_called()
        for payload in (
            self.resume_request(ticket, craft=True),
            self.resume_request(ticket, workflow_chat=False),
            self.resume_request(ticket, resume_confirm=False),
            self.resume_request(ticket, history=[]),
            self.resume_request(ticket, lookup=True),
            self.resume_request(ticket, confirm=True, extra=True),
        ):
            with self.subTest(payload=payload), self.assertRaises(CliError):
                self.ai._prepare(payload)
        with self.assertRaises(CliError):
            self.ai._prepare(self.resume_request('missing-ticket'))

        self.ai.configure(dict(remove='codex-1'))
        with self.assertRaises(CliError):
            self.ai._prepare(self.resume_request(ticket))

    def test_tickets_evict_at_500_and_cannot_cross_binding_changes(self):
        ident = str(uuid4())
        with patch.object(agents, 'codex_threads', return_value=([dict(id=ident, name='A', updated=1)], None)):
            first = self.ai.codex_threads(dict(model='codex-1', confirm=True))['threads'][0]['ticket']
            for _ in range(500):
                self.ai.codex_threads(dict(model='codex-1', confirm=True))
        self.assertEqual(len(self.ai.thread_choices), 500)
        with self.assertRaises(CliError):
            self.ai._prepare(self.resume_request(first))
        current = next(iter(self.ai.thread_choices))
        self.ai.configure(dict(remove='codex-1'))
        self.assertEqual(self.ai.thread_choices, {})
        with self.assertRaises(CliError):
            self.ai._prepare(self.resume_request(current))

    def test_same_thread_is_mutually_exclusive_until_stopped(self):
        ident = str(uuid4())
        with patch.object(agents, 'codex_threads', return_value=([dict(id=ident, name='A', updated=1)], None)):
            ticket = self.ai.codex_threads(dict(model='codex-1', confirm=True))['threads'][0]['ticket']
        entered = threading.Event()

        def blocked(model, messages, stop, deadline):
            entered.set()
            while not stop.is_set():
                time.sleep(.01)
            if False:
                yield ''

        with patch.object(agents, 'stream', side_effect=blocked):
            request = self.resume_request(ticket, confirm=True)
            first = self.ai.start(request)
            self.assertTrue(entered.wait(2))
            with self.assertRaises(CliError) as caught:
                self.ai.start(request)
            self.assertEqual(caught.exception.code, 'busy')
            self.ai.poll(dict(id=first['id'], stop=True))
            deadline = time.monotonic() + 3
            while self.ai.poll(dict(id=first['id']))['status'] == 'running' and time.monotonic() < deadline:
                time.sleep(.02)
            self.assertEqual(self.ai.poll(dict(id=first['id']))['status'], 'stopped')
            entered.clear()
            second = self.ai.start(request)
            self.assertTrue(entered.wait(2))
            self.ai.poll(dict(id=second['id'], stop=True))
            deadline = time.monotonic() + 3
            while self.ai.poll(dict(id=second['id']))['status'] == 'running' and time.monotonic() < deadline:
                time.sleep(.02)
            self.assertEqual(self.ai.poll(dict(id=second['id']))['status'], 'stopped')

    def test_internal_switch_persists_blocks_internal_only_and_cancels_internal_tasks(self):
        self.assertTrue(self.ai.internal({})['enabled'])
        internal_stop, agent_stop = threading.Event(), threading.Event()
        with self.ai.lock:
            self.ai.tasks = {
                'internal': dict(status='running', cancel=internal_stop, time=time.monotonic()),
                'agent': dict(status='running', cancel=agent_stop, time=time.monotonic(), binding='codex-1'),
                'done': dict(status='done', cancel=threading.Event(), time=time.monotonic()),
            }
        disabled = self.ai.internal(dict(enabled=False))
        self.assertEqual(disabled, {'enabled': False})
        self.assertTrue(internal_stop.is_set())
        self.assertFalse(agent_stop.is_set())
        self.assertEqual(assistant.Assistant(self.store).internal({}), {'enabled': False})
        for payload in (dict(enabled=0), dict(enabled=False, extra=1), dict(other=True)):
            with self.subTest(payload=payload), self.assertRaises(CliError):
                self.ai.internal(payload)
        internal = dict(models=['api-1'], prompt='hello', craft=False)
        with self.assertRaises(CliError) as caught:
            self.ai.estimate(internal)
        self.assertRegex(str(caught.exception), '内置 AI 已关闭')
        with self.assertRaises(CliError):
            self.ai.start(dict(internal, confirm=True))
        external = dict(models=['codex-1'], prompt='hello', craft=False)
        self.assertIn('tokens', self.ai.estimate(external))
        self.assertEqual(self.ai.internal(dict(enabled=True)), {'enabled': True})
        self.assertIn('tokens', self.ai.estimate(internal))

    def test_new_routes_require_local_writable_admin_and_never_store(self):
        context = Mock()
        context.state_dir.return_value = self.base / 'plugin'
        plugin.setup(context)
        routes = {call.args[1].split('/')[-1]: call.args[2]
                  for call in context.register_route.call_args_list}
        operations = ('agents', 'configure', 'settings', 'estimate', 'start', 'poll',
                      'internal', 'codex-threads')
        for operation in operations:
            route = routes[operation]
            self.assertTrue(route.local_browser_only)
            self.assertTrue(route.no_store)
        with patch.object(agents, 'codex_threads') as listed, patch.object(agents, 'stream') as streamed:
            for operation in operations:
                for local, role, write in ((False, 'admin', True), (True, 'viewer', True),
                                           (True, 'admin', False)):
                    context.is_loopback.return_value = local
                    context.current_role.return_value = role
                    context.can_write.return_value = write
                    with self.subTest(operation=operation, local=local, role=role, write=write):
                        with self.assertRaises(CliError) as caught:
                            routes[operation]({}, {})
                        self.assertEqual(caught.exception.code, 'forbidden')
            listed.assert_not_called()
            streamed.assert_not_called()


if __name__ == '__main__':
    unittest.main()
