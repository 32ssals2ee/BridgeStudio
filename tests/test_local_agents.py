"""Exercise the normal assistant entry point with offline stand-ins for local CLIs."""
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT/'py'), str(ROOT)]
from agentbridge import local_agents as agents
from agentbridge.output import CliError
from plugins.creative_studio import assistant, plugin, workspace


FAKE = r"""
import json
from pathlib import Path
import sys
import time

argv = sys.argv[1:]
assert Path.cwd().name.startswith('bridge-agent-')
assert not any('question' in arg for arg in argv)

def emit(**obj):
    print(json.dumps(obj), flush=True)

def receive(method):
    packet = json.loads(sys.stdin.readline())
    assert packet['method'] == method
    return packet['params']

if argv == ['app-server', '--stdio']:
    init = receive('session/create')
    assert init['toolAllowlist'] == init['mcpServers'] == []
    assert Path(init['workspace']['workspacePath']) == Path.cwd()
    emit(id=1, result={'session':{'sessionId':'demo'}})
    assert receive('session/subscribe')['sessionId'] == 'demo'
    emit(id=2, result={'sessionId':'demo'})
    prompt = receive('session/send')['content']
    assert 'question' in prompt
    def event(kind, **payload):
        emit(method='session/event',params=dict(sessionId='demo', type=kind, payload=payload))
    event('part.delta', field='reasoning', delta='omit')
    event('part.delta', field='text', delta='first')
    emit(id=3, result={'sessionId':'demo','accepted':True})
    if 'permission' in prompt:
        event('permission.requested')
    event('turn.completed', response='first answer',toolCallCount=0)
    assert sys.stdin.read() == ''
    sys.exit(0)

prompt = sys.stdin.read()
if 'orphan' in prompt:
    import subprocess
    # The launcher exits first. Its child inherits the stdout pipe and sleeps.
    ready = Path(__file__).with_name('started')
    child = 'import time,sys; from pathlib import Path; Path(sys.argv[1]).touch(); time.sleep(6)'
    subprocess.Popen([sys.executable,'-I','-B','-c',child,str(ready)])
    sys.exit(0)
if 'timeout' in prompt:
    time.sleep(8)
if 'failure' in prompt:
    print(prompt,file=sys.stderr)
    emit(type='error', message=prompt)
    sys.exit(1)
if 'oversize' in prompt:
    print('z' * (2 * 1024 * 1024 + 2))
    sys.exit(0)
if 'malformed' in prompt:
    print('unexpected ' + prompt)
    sys.exit(0)
assert 'question' in prompt
if 'exec' in argv:
    assert '--ignore-user-config' in argv and 'read-only' in argv and 'features.shell_tool=false' in argv
    assert '--ephemeral' in argv and argv[-1] == '-'
    assert 'previous' in prompt and 'private-memory' not in prompt
    emit(type='item.completed', item={'type':'agent_message','phase':'commentary','text':'ignore'})
    emit(type='item.completed', item={'type':'agent_message','text':'first answer'})
    if 'truncated' not in prompt:
        emit(type='turn.completed')
elif 'headless' in argv:
    text = Path(argv[argv.index('--patch')+1]).read_text('utf-8')
    assert 'allow: []' in text and 'credentials' in text and 'question' not in text
    assert 'read-only' in argv and 'never' in argv
    emit(type='thinking',text='ignore')
    emit(type='text',text='first answer')
    emit(type='final',reason={'kind':'completed'},text='first answer')
elif '--input-format' in argv:
    assert 'strict' in argv[argv.index('--settings')+1]
    assert json.loads(prompt)['message']['content']
    emit(event='step_update',step_update={'step_type':'agent_response','text_delta':'first'})
    emit(event='result',result={'status':'SUCCESS','response':'first answer'})
else:
    assert '--safe-mode' in argv and argv[argv.index('--tools')+1] == ''
    emit(type='stream_event', event={'delta':{'type':'text_delta','text':'first'}})
    if 'pause' in prompt:
        time.sleep(8)
    emit(type='result',subtype='success',result='first answer')
"""


class DetectionTests(unittest.TestCase):
    def test_explicit_offline_install_and_desktop_entries(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            base = Path(tmp).resolve()
            os.environ['LOCALAPPDATA'] = str(base)
            node = base / ('node.exe' if os.name == 'nt' else 'node')
            zcode = base / 'Programs/ZCode/resources/glm/zcode.cjs'
            codex = base / 'OpenAI/Codex/bin/version/codex.exe'
            custom = base / 'other/zcode.cjs'
            dsh = base / 'dsh/lib/bin.js'
            for entry in (node,zcode,codex,custom,dsh):
                entry.parent.mkdir(parents=True, exist_ok=True)
                entry.touch(mode=0o700)
            with patch.object(agents,'_directories',return_value=[base]):
                self.assertEqual(agents._resolve('zcode'), [node,zcode])
                self.assertEqual(agents._resolve('codex'), [codex])
                os.environ['BRIDGE_AGENT_ZCODE'] = str(custom)
                self.assertEqual(agents._resolve('zcode'), [node,custom])
                os.environ['BRIDGE_AGENT_ZCODE'] = str(node)
                self.assertEqual(agents._resolve('zcode'), [])
                os.environ['BRIDGE_AGENT_DSH'] = str(dsh)
                self.assertEqual(agents._resolve('dsh'), [])
                manifest = dsh.parents[1] / 'package.json'
                manifest.write_text('{"name":"@deepseek-ai/dsh","version":"0.4.0-rc.2"}',encoding='utf-8')
                self.assertEqual(agents._resolve('dsh'), [node,dsh])


class LocalAgentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.fake = self.base / 'fake.py'
        self.fake.write_text(FAKE, encoding='utf-8')
        self.ai = assistant.Assistant(workspace.Store(self.base))
        self.addCleanup(self.ai.retire)
        resolve = patch.object(agents, '_resolve', return_value=[Path(sys.executable), self.fake])
        resolve.start()
        self.addCleanup(resolve.stop)
        process = agents.ProcessTree
        def launch(argv, **kwargs):
            self.assertFalse(kwargs['shell'])
            self.assertEqual(argv[:2], [sys.executable, str(self.fake)])
            return process([argv[0], '-I', '-B', '-X', 'utf8', *argv[1:]], **kwargs)
        process_mock = patch.object(agents, 'ProcessTree', side_effect=launch)
        self.spawn = process_mock.start()
        self.addCleanup(process_mock.stop)

    def bind(self, key):
        row = next(v for v in self.ai.agents()['agents'] if v['agent'] == key)
        data = self.ai.configure(dict(bind=key, stamp=row['stamp'], confirm=True, models_only=True))
        self.assertEqual(set(data), {'models'})
        model = data['models'][-1]
        self.assertEqual(set(model), {'id','model','agent'})
        return model['id']

    def start(self, model, text=''):
        return self.ai.start(dict(confirm=True, models=[model], prompt='question '+text,
                                  craft=False, workflow_chat=True,
                                  history=[dict(role='assistant', content='previous')]))

    def wait(self, job, partial=False):
        until = time.monotonic()+4
        while time.monotonic() < until:
            item = self.ai.poll(job)
            if item['status'] != 'running' or (partial and item['text']):
                return item
            time.sleep(.02)
        self.fail('simulated CLI did not finish')

    def test_access_requires_local_admin_browser(self):
        ctx = Mock()
        ctx.state_dir.return_value = self.base
        plugin.setup(ctx)
        routes = {call.args[1].split('/')[-1]:call.args[2] for call in ctx.register_route.call_args_list}
        for op in ('agents','configure','start','poll'):
            self.assertTrue(routes[op].local_browser_only and routes[op].no_store)
            for local,role,write in ((False,'admin',True),(True,'viewer',True),(True,'admin',False)):
                ctx.is_loopback.return_value = local
                ctx.current_role.return_value = role
                ctx.can_write.return_value = write
                with self.assertRaises(CliError) as rejected:
                    routes[op]({}, {})
                self.assertEqual(rejected.exception.code, 'forbidden')
        self.spawn.assert_not_called()

    def test_detection_confirmation_and_unbind(self):
        row = self.ai.agents()['agents'][0]
        for data in [dict(bind='codex'),dict(bind='other',confirm=True),
                     dict(bind='codex',stamp='stale',confirm=True),
                     dict(bind='codex',stamp=row['stamp'],confirm=True,path='cli')]:
            with self.assertRaises(CliError):
                self.ai.configure(data)
        mid = self.bind('codex')
        with self.assertRaises(CliError):
            self.bind('codex')
        with self.assertRaises(CliError):
            self.ai.start(dict(models=[mid],prompt='question'))
        self.assertEqual(assistant.Assistant(self.ai.store).settings()['models'][0]['id'], mid)
        self.fake.write_text('changed',encoding='utf-8')
        self.assertTrue(self.ai.agents()['agents'][0]['changed'])
        self.assertEqual(self.wait(self.start(mid))['status'], 'error')
        self.ai.configure(dict(remove=mid))
        with self.assertRaises(CliError):
            self.start(mid)
        self.spawn.assert_not_called()

    def test_selected_agents_get_stdin_only(self):
        self.ai.configure(dict(memory='private-memory',enabled=True))
        for key in agents.NAMES:
            with self.subTest(agent=key):
                response = self.wait(self.start(self.bind(key), '文字 | <sample> "tag"'))
                self.assertEqual(response['status'], 'done',response)
                self.assertEqual(response['text'],'first answer')
                self.assertEqual(response['thinking'],'')
                self.assertFalse(Path(self.spawn.call_args.kwargs['cwd']).exists())

    def test_incomplete_turn_errors_are_redacted(self):
        mid = self.bind('codex')
        for problem in ('failure','truncated','malformed','oversize'):
            with self.subTest(problem=problem):
                item = self.wait(self.start(mid,problem+' private-content'))
                self.assertEqual(item['status'],'error')
                self.assertNotIn('private-content', str(item))
                self.assertNotIn(str(self.base), str(item))
        item = self.wait(self.start(self.bind('zcode'),'permission'))
        self.assertEqual(item['status'],'error')

    def test_stop_and_unbind_during_stream(self):
        mid = self.bind('claude')
        for remove in (False,True):
            job = self.start(mid, 'pause')
            item = self.wait(job,partial=True)
            self.assertEqual((item['status'],item['text']),('running','first'))
            if remove:
                self.ai.configure(dict(remove=mid))
            else:
                self.ai.poll(dict(job,stop=True))
            self.assertEqual(self.wait(job)['status'],'stopped')

    def test_stop_and_timeout_after_launcher_exits_with_open_pipes(self):
        model = dict(agent='codex',stamp=self.ai.agents()['agents'][0]['stamp'])
        for stop in (True, False):
            with self.subTest(stop=stop):
                ready = self.base / 'started'
                ready.unlink(missing_ok=True)
                cancel = threading.Event()
                start = time.monotonic()
                deadline = start + (4 if stop else 1.25)
                stream = agents.stream(model, [dict(role='user',content='orphan')], cancel, deadline)
                if stop:
                    timer = threading.Timer(1, cancel.set)
                    timer.start()
                    self.assertEqual(list(stream), [])
                    timer.join()
                else:
                    with self.assertRaisesRegex(agents.AgentError,'超时'):
                        list(stream)
                self.assertTrue(ready.is_file(), 'child did not start')
                self.assertLess(time.monotonic()-start,3.5)
                self.assertFalse(Path(self.spawn.call_args.kwargs['cwd']).exists())

    def test_idle_timeout(self):
        model = dict(agent='codex',stamp=self.ai.agents()['agents'][0]['stamp'])
        directory = tempfile.TemporaryDirectory(prefix='bridge-agent-')
        cwd = Path(directory.name)
        cleanup = directory.cleanup
        self.addCleanup(cleanup)

        def release_after_first_cleanup():
            # Windows keeps a terminating helper's handles briefly after pipe EOF.
            directory.cleanup = cleanup
            with (cwd / 'closing').open('wb'):
                cleanup()

        directory.cleanup = release_after_first_cleanup
        with patch.object(tempfile, 'TemporaryDirectory', return_value=directory):
            with self.assertRaisesRegex(agents.AgentError,'超时'):
                list(agents.stream(model,[dict(role='user',content='timeout')],threading.Event(),time.monotonic()+.2))
        self.assertFalse(cwd.exists())

    def test_local_agent_cannot_be_implicit_fallback_or_receive_images(self):
        mid = self.bind('agy')
        api = self.ai.configure(dict(model='text',url='http://localhost:8123/v1'))['models'][-1]['id']
        for extra in [dict(image='any',models=[mid]),dict(models=[mid,api]),dict(models=[api,mid])]:
            with self.assertRaises(CliError):
                self.ai.start(dict(confirm=True,prompt='question',**extra))
        with patch.object(assistant,'stream',return_value=iter(['ok'])):
            self.assertEqual(self.wait(self.start(api))['text'], 'ok')
        self.spawn.assert_not_called()

    def test_mixed_model_settings_and_skill_estimate_respect_text_only_binding(self):
        mid = self.bind('codex')
        api = self.ai.configure(dict(model='api', url='http://localhost:8123/v1'))['models'][-1]['id']
        self.ai.configure(dict(memory='private-memory', enabled=True))
        result = self.ai.configure(dict(tune=api, context=32768, effort='high', models_only=True))
        self.assertEqual(set(result), {'models'})
        self.assertEqual(result['models'][1]['context'], 32768)
        self.assertEqual(result['models'][1]['effort'], 'high')
        with self.assertRaises(CliError):
            self.ai.configure(dict(tune=mid, effort='high'))
        self.ai.store.save_skills(dict(skill_version=0, global_skills=[dict(id='long', title='guide', text='x'*13176)]))
        req = dict(models=[mid], prompt='question', craft=False, skills=['global:long'], skill_version=1,
                   history=[dict(role='assistant', content='previous')])
        with self.assertRaises(CliError):
            self.ai.estimate(dict(req, image='attachment'))
        usage = self.ai.estimate(req)
        self.assertEqual(usage['cards'], 3)
        self.assertLess(usage['tokens'], 1000)
        self.spawn.assert_not_called()
        job = self.ai.start(dict(req, confirm=True))
        self.assertEqual(self.wait(job)['text'], 'first answer')
        self.spawn.assert_called_once()


if __name__ == '__main__':
    unittest.main()
