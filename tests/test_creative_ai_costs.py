import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'py'), str(ROOT)]

from agentbridge.output import CliError
from agentbridge.services import ai_cache
from agentbridge import local_agents
from plugins.creative_studio import assistant as ai
from plugins.creative_studio import workspace as ws


def sse(*events, done=True):
    body = b''.join(b'data: ' + json.dumps(event, ensure_ascii=False).encode() + b'\n\n'
                    for event in events)
    return body + (b'data: [DONE]\n\n' if done else b'')


def content_event(value, finish=False):
    return {'choices': [{'delta': {'content': value},
                         'finish_reason': 'stop' if finish else None}]}


def usage_event(usage):
    return {'choices': [], 'usage': usage}


def chat_response(content='ok', usage=None, status=200, raw=None, pause=None):
    if raw is not None:
        body = raw
    else:
        events = [content_event(content, finish=True)]
        if usage is not None:
            events.append(usage_event(usage))
        body = sse(*events)
    return dict(status=status, body=body, pause=pause)


class LocalProvider:
    """Loopback HTTP provider with a scripted SSE response queue."""

    def __init__(self):
        self.lock = threading.Lock()
        self.responses = []
        self.requests = []
        self.server = None
        self.thread = None

    def start(self):
        provider = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.0'

            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                raw = self.rfile.read(length) if length else b'{}'
                try:
                    body = json.loads(raw)
                except ValueError:
                    body = {}
                with provider.lock:
                    provider.requests.append(
                        dict(path=self.path, body=body, headers=dict(self.headers.items())))
                    response = (provider.responses.pop(0) if provider.responses else
                                dict(status=500, body=b'no scripted response'))
                self.send_response(response['status'])
                self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
                self.send_header('Connection', 'close')
                self.end_headers()
                pause = response.get('pause')
                if pause is not None:
                    pause['ready'].wait(5)
                data = response['body']
                if pause is None:
                    self.wfile.write(data)
                    self.wfile.flush()
                    return
                # Send an SSE content event plus comment padding in one readable block.
                first = (sse(content_event('partial'), done=False) + b': pad\n' * 100)
                self.wfile.write(first)
                self.wfile.flush()
                pause['sent'].set()
                pause['release'].wait(5)
                self.wfile.write(data)
                self.wfile.flush()

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={'poll_interval': 0.02}, daemon=True)
        self.thread.start()
        return f'http://127.0.0.1:{self.server.server_port}/v1'

    def queue(self, *responses):
        with self.lock:
            self.responses.extend(responses)

    def request_count(self):
        with self.lock:
            return len(self.requests)

    def close(self):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.thread.join(5)


class CreativeAssistantCosts(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.store = ws.Store(self.base / 'instance')
        self.assistant = ai.Assistant(self.store)
        self.provider = LocalProvider()
        self.url = self.provider.start()
        self.addCleanup(self.provider.close)

    def add_model(self, assistant=None, *, rates=None, effort='default', **fields):
        data = dict(url=self.url, model='local-model', **fields)
        if rates is not None:
            data.update(input_rate=rates[0], output_rate=rates[1])
        result = (assistant or self.assistant).configure(data)
        model_id = result['models'][-1]['id']
        if effort != 'default':
            result = (assistant or self.assistant).configure(dict(tune=model_id, effort=effort))
            self.assertEqual(result['models'][-1]['effort'], effort)
        return model_id

    def request(self, model_ids, prompt='hello', **extra):
        if isinstance(model_ids, str):
            model_ids = [model_ids]
        request = dict(models=model_ids, confirm=True, prompt=prompt, craft=False)
        request.update(extra)
        return request

    def wait(self, assistant, task_id, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            result = assistant.poll(dict(id=task_id))
            if result['status'] != 'running':
                return result
            time.sleep(0.01)
        self.fail(f'task {task_id} did not finish')

    def run_task(self, request, assistant=None):
        active = assistant or self.assistant
        task_id = active.start(request)['id']
        return self.wait(active, task_id)

    def ledger(self, store=None):
        with (store or self.store).db() as con:
            con.row_factory = sqlite3.Row
            return [dict(row) for row in con.execute(
                'SELECT * FROM ai_calls ORDER BY stamp, rowid')]

    def test_configuration_validation_legacy_fields_and_restart_persistence(self):
        legacy_models = [
            dict(id='legacy-api', model='legacy-model', url='http://127.0.0.1:4/v1',
                 sealed='opaque-legacy-sealed-blob', effort='high', context=16384,
                 template=True, legacy_marker='preserve-me'),
            dict(id='legacy-agent', agent='codex', stamp='legacy-agent-stamp',
                 model='Legacy Codex'),
        ]
        with self.store.db() as con:
            self.store.put(con, 'models', legacy_models)
            self.store.put(con, 'memory', 'legacy preference')
            self.store.put(con, 'enabled', True)
            self.store.put(con, 'memory_version', 7)
            before_tables = {row[0] for row in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertNotIn('ai_calls', before_tables)

        settings = self.assistant.settings()
        self.assertEqual(settings['memory'], 'legacy preference')
        self.assertTrue(settings['enabled'])
        self.assertEqual(settings['memory_version'], 7)
        self.assertEqual(settings['billing']['currency'], 'USD')
        self.assertEqual(settings['billing']['calls'], 0)
        self.assertIsNone(settings['billing']['budget'])
        legacy = next(item for item in settings['models'] if item['id'] == 'legacy-api')
        self.assertEqual((legacy['effort'], legacy['context'], legacy['template'],
                          legacy['keyed']), ('high', 16384, True, True))
        self.assertIsNone(legacy['input_rate'])
        self.assertIsNone(legacy['output_rate'])
        self.assertIn('legacy-agent', {item['id'] for item in settings['models']})
        with self.store.db() as con:
            tables = {row[0] for row in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertIn('ai_calls', tables)
            self.assertTrue(before_tables <= tables)
            self.assertEqual(self.store.get(con, 'models'), legacy_models)
            self.assertEqual(self.store.get(con, 'memory'), 'legacy preference')

        tuned = self.assistant.configure(dict(tune='legacy-api', input_rate=2.5, output_rate=8.5))
        saved = next(item for item in tuned['models'] if item['id'] == 'legacy-api')
        self.assertEqual((saved['input_rate'], saved['output_rate']), (2.5, 8.5))
        with self.store.db() as con:
            models = self.store.get(con, 'models')
            legacy_raw = next(item for item in models if item['id'] == 'legacy-api')
            for key, value in legacy_models[0].items():
                if key not in ('input_rate', 'output_rate'):
                    self.assertEqual(legacy_raw[key], value)
            self.assertEqual(next(item for item in models
                                  if item['id'] == 'legacy-agent'), legacy_models[1])

        for invalid in (-1, float('nan'), float('inf'), -float('inf'), 'not-a-number', True,
                        10 ** 10, 10 ** 13):
            with self.subTest(invalid_rate=invalid), self.assertRaises(CliError):
                self.assistant.configure(dict(tune='legacy-api', input_rate=invalid))
            with self.subTest(invalid_output_rate=invalid), self.assertRaises(CliError):
                self.assistant.configure(dict(tune='legacy-api', output_rate=invalid))
            with self.subTest(invalid_new_rate=invalid), self.assertRaises(CliError):
                self.assistant.configure(dict(url=self.url, model='bad', input_rate=invalid))
        with self.store.db() as con:
            self.assertEqual(len(self.store.get(con, 'models')), 2)
            kept = next(item for item in self.store.get(con, 'models')
                        if item['id'] == 'legacy-api')
            self.assertEqual((kept['input_rate'], kept['output_rate']), (2.5, 8.5))

        zero = self.assistant.configure(dict(url=self.url, model='zero-rate',
                                             input_rate=0, output_rate=0))
        zero_id = zero['models'][-1]['id']
        zero_item = zero['models'][-1]
        self.assertEqual((zero_item['input_rate'], zero_item['output_rate']), (0.0, 0.0))
        cleared = self.assistant.configure(dict(tune=zero_id, input_rate=None, output_rate=''))
        cleared_item = next(item for item in cleared['models'] if item['id'] == zero_id)
        self.assertIsNone(cleared_item['input_rate'])
        self.assertIsNone(cleared_item['output_rate'])

        restarted = ai.Assistant(self.store).settings()
        persisted = next(item for item in restarted['models'] if item['id'] == 'legacy-api')
        self.assertEqual((persisted['input_rate'], persisted['output_rate']), (2.5, 8.5))
        self.assertTrue(persisted['keyed'])
        serialized = json.dumps(restarted, ensure_ascii=False)
        self.assertNotIn('opaque-legacy-sealed-blob', serialized)
        self.assertNotIn('"sealed"', serialized)

        configured = self.assistant.configure(dict(billing=dict(currency='cny', budget=20)))
        self.assertEqual(configured['billing']['currency'], 'CNY')
        self.assertEqual(configured['billing']['budget'], 20)
        top_level = self.assistant.configure(dict(currency='eur', budget=0))
        self.assertEqual(top_level['billing']['currency'], 'EUR')
        self.assertEqual(top_level['billing']['budget'], 0)
        unlimited = self.assistant.configure(dict(billing=dict(currency='USD', budget=None)))
        self.assertIsNone(unlimited['billing']['budget'])
        for payload in (dict(billing=dict(currency='US')), dict(billing=dict(currency=123)),
                        dict(billing=dict(currency='USD1')),
                        dict(billing=dict(budget=-1)),
                        dict(billing=dict(budget=float('nan'))),
                        dict(billing=dict(budget=float('inf'))),
                        dict(billing=dict(budget=10 ** 13)),
                        dict(billing=dict(budget='20')),
                        dict(billing='USD')):
            with self.subTest(invalid_billing=payload), self.assertRaises(CliError):
                self.assistant.configure(payload)
        self.assertEqual(self.assistant.settings()['billing']['currency'], 'USD')

    def test_estimate_budget_warnings_unknowns_and_local_agent(self):
        model_id = self.add_model(rates=(1, None))
        unknown_rate_id = self.add_model()
        with self.store.db() as con:
            models = self.store.get(con, 'models')
            models.append(dict(id='local-agent', agent='codex', stamp='s', model='Codex'))
            self.store.put(con, 'models', models)

        request = self.request(model_id, prompt='rain')
        _, messages, _, _, _ = self.assistant._prepare(request)
        expected_tokens = sum(ai.tokens(item['content']) + 4 for item in messages)
        empty = self.assistant.settings()['billing']
        self.assertEqual((empty['budget'], empty['reached'], empty['warning']), (None, False, None))

        estimate = self.assistant.estimate(request)
        cost = estimate['cost']
        self.assertEqual(cost['currency'], 'USD')
        self.assertEqual(cost['input_tokens'], expected_tokens)
        self.assertEqual(cost['input_rate'], 1)
        self.assertIsNone(cost['output_rate'])
        self.assertEqual(cost['estimated'], round(expected_tokens / 1_000_000, 12))
        self.assertEqual(cost['status'], 'partial')
        self.assertTrue(cost['output_unknown'])
        self.assertIn('未配置输出费率', cost['unknown'])
        self.assertTrue(any('仅估算首轮输入' in item for item in cost['unknown']))
        self.assertIsNone(cost['budget']['budget'])
        self.assertFalse(cost['budget']['projected_reached'])
        self.assertIsNone(cost['budget']['projected_warning'])

        unknown_estimate = self.assistant.estimate(self.request(unknown_rate_id))
        self.assertEqual(unknown_estimate['cost']['status'], 'unknown')
        self.assertIsNone(unknown_estimate['cost']['estimated'])
        self.assertIn('未配置输入费率', unknown_estimate['cost']['unknown'])
        agent_estimate = self.assistant.estimate(self.request('local-agent'))
        self.assertIsNone(agent_estimate['cost']['estimated'])
        self.assertTrue(any('本机 Agent' in item for item in agent_estimate['cost']['unknown']))

        zero_budget = self.assistant.configure(dict(billing=dict(budget=0)))['billing']
        self.assertTrue(zero_budget['reached'])
        self.assertIn('已达或超过预算', zero_budget['warning'])
        self.assistant.configure(dict(billing=dict(budget=None)))

        self.provider.queue(chat_response('known', usage=dict(
            prompt_tokens=1_000_000, completion_tokens=0)))
        done = self.run_task(request)
        self.assertEqual(done['status'], 'done')
        billing = done['billing']
        self.assertEqual(billing['known_cost'], 1.0)
        self.assertEqual(billing['remaining'], None)
        self.assertFalse(billing['reached'])

        below = self.assistant.configure(dict(billing=dict(budget=2)))['billing']
        self.assertEqual((below['remaining'], below['over_budget'], below['reached']),
                         (1.0, 0.0, False))
        self.assertIsNone(below['warning'])
        reached = self.assistant.configure(dict(billing=dict(budget=1)))['billing']
        self.assertEqual((reached['remaining'], reached['over_budget'], reached['reached']),
                         (0.0, 0.0, True))
        self.assertIn('已达或超过预算', reached['warning'])
        exceeded = self.assistant.configure(dict(billing=dict(budget=0.25)))['billing']
        self.assertEqual((exceeded['remaining'], exceeded['over_budget'], exceeded['reached']),
                         (0.0, 0.75, True))

        self.assistant.configure(dict(tune=model_id, input_rate=1000, output_rate=None))
        projected_estimate = self.assistant.estimate(request)
        projected_cost = projected_estimate['cost']['estimated']
        self.assertGreater(projected_cost, 0)
        self.assistant.configure(dict(billing=dict(budget=1.0 + projected_cost)))

        self.provider.queue(chat_response('unknown', usage=None))
        unknown_done = self.run_task(self.request(unknown_rate_id))
        self.assertEqual(unknown_done['status'], 'done')
        self.assertEqual(unknown_done['calls'][0]['cost_source'], 'unknown')
        projected = self.assistant.estimate(request)['cost']['budget']
        self.assertEqual(projected['unknown_calls'], 1)
        self.assertIn('1 次调用费用未知', projected['unknown_note'])
        self.assertFalse(projected['reached'])
        self.assertIsNone(projected['warning'])
        self.assertTrue(projected['projected_reached'])
        self.assertIn('发送后将达预算', projected['projected_warning'])
        self.assertEqual(projected['budget'], round(1.0 + projected_cost, 12))

        reached_unknown = self.assistant.configure(dict(billing=dict(budget=1)))['billing']
        self.assertTrue(reached_unknown['reached'])
        self.assertIn('另有 1 次调用费用未知', reached_unknown['warning'])

    def test_usage_classification_provider_cost_and_currency_isolation(self):
        cases = [
            ('prompt-completion', dict(prompt_tokens=1000, completion_tokens=500),
             (2, 8), 'ok', 1000, 500, 1500, 'provider', 'estimated', 0.006, None, None),
            ('input-output', dict(input_tokens=2000, output_tokens=250),
             (2, 8), 'ok', 2000, 250, 2250, 'provider', 'estimated', 0.006, None, None),
            ('total-equal', dict(total_tokens=2000), (5, 5), 'ok', None, None, 2000,
             'provider', 'estimated', 0.01, None, None),
            ('total-unequal', dict(total_tokens=2000), (5, 8), 'ok', None, None, 2000,
             'provider', 'unknown', None, None, '缺少输入与输出用量拆分'),
        ]
        for (name, usage, rates, content, in_tokens, out_tokens, total_tokens,
             usage_source, cost_source, cost, provider_cost, reason) in cases:
            with self.subTest(case=name):
                store = ws.Store(self.base / name)
                assistant = ai.Assistant(store)
                model_id = self.add_model(assistant, rates=rates)
                self.provider.queue(chat_response(content, usage=usage))
                result = self.run_task(self.request(model_id, prompt='sample'), assistant)
                self.assertEqual(result['status'], 'done')
                self.assertEqual(len(result['calls']), 1)
                call = result['calls'][0]
                self.assertEqual((call['input_tokens'], call['output_tokens'],
                                  call['total_tokens']), (in_tokens, out_tokens, total_tokens))
                self.assertEqual((call['usage_source'], call['cost_source']),
                                 (usage_source, cost_source))
                self.assertEqual(call['unknown_reason'], reason)
                self.assertIsNone(call['provider_cost'])
                if cost is None:
                    self.assertIsNone(call['estimated_cost'])
                else:
                    self.assertAlmostEqual(call['estimated_cost'], cost)
                billing = result['billing']
                self.assertEqual((billing['calls'], billing['unknown_calls']),
                                 (1, 0 if cost is not None else 1))
                if cost is not None:
                    self.assertAlmostEqual(billing['known_cost'], cost)

        with self.subTest(case='provider-cost-same-currency'):
            store = ws.Store(self.base / 'provider-same')
            assistant = ai.Assistant(store)
            model_id = self.add_model(assistant, rates=(2, 8))
            usage = dict(prompt_tokens=1000, completion_tokens=500, cost=0.75)
            self.provider.queue(chat_response('paid', usage=usage))
            result = self.run_task(self.request(model_id), assistant)
            call = result['calls'][0]
            self.assertEqual((call['provider_cost'], call['provider_currency'],
                              call['cost_source']), (0.75, 'USD', 'provider'))
            self.assertAlmostEqual(call['estimated_cost'], 0.006)
            billing = result['billing']
            self.assertEqual((billing['provider_calls'], billing['estimated_calls'],
                              billing['unknown_calls']), (1, 0, 0))
            self.assertAlmostEqual(billing['provider_cost'], 0.75)
            self.assertEqual(billing['estimated_cost'], 0.0)
            self.assertAlmostEqual(billing['known_cost'], 0.75)

        with self.subTest(case='provider-foreign-currency-with-estimate'):
            store = ws.Store(self.base / 'provider-foreign-estimate')
            assistant = ai.Assistant(store)
            model_id = self.add_model(assistant, rates=(2, 8))
            usage = dict(prompt_tokens=1000, completion_tokens=500,
                         total_cost=0.75, cost_currency='eur')
            self.provider.queue(chat_response('paid', usage=usage))
            result = self.run_task(self.request(model_id), assistant)
            call = result['calls'][0]
            self.assertEqual((call['provider_currency'], call['cost_source']),
                             ('EUR', 'estimated'))
            self.assertIsNone(call['unknown_reason'])
            self.assertAlmostEqual(call['provider_cost'], 0.75)
            self.assertAlmostEqual(call['estimated_cost'], 0.006)
            self.assertAlmostEqual(result['billing']['known_cost'], 0.006)
            eur = assistant.configure(dict(billing=dict(currency='EUR')))['billing']
            self.assertAlmostEqual(eur['known_cost'], 0.75)
            self.assertEqual(eur['estimated_cost'], 0.0)
            self.assertEqual((eur['calls'], eur['provider_calls']), (1, 1))

        with self.subTest(case='provider-foreign-currency-unknown'):
            store = ws.Store(self.base / 'provider-foreign-unknown')
            assistant = ai.Assistant(store)
            model_id = self.add_model(assistant)
            usage = dict(prompt_tokens=1000, completion_tokens=500,
                         cost=0.75, currency='EUR')
            self.provider.queue(chat_response('paid', usage=usage))
            result = self.run_task(self.request(model_id), assistant)
            call = result['calls'][0]
            self.assertEqual((call['cost_source'], call['unknown_reason']),
                             ('unknown', '供应商费用币种与预算币种不同'))
            self.assertIsNone(call['estimated_cost'])
            self.assertEqual(result['billing']['unknown_calls'], 1)
            self.assertEqual(result['billing']['known_cost'], 0.0)
            eur = assistant.configure(dict(billing=dict(currency='EUR')))['billing']
            self.assertAlmostEqual(eur['known_cost'], 0.75)
            self.assertEqual(eur['unknown_calls'], 0)

        with self.subTest(case='no-usage-with-rates'):
            store = ws.Store(self.base / 'no-usage-rates')
            assistant = ai.Assistant(store)
            model_id = self.add_model(assistant, rates=(2, 8))
            request = self.request(model_id, prompt='sample')
            _, messages, _, _, _ = assistant._prepare(request)
            expected_input = sum(ai.tokens(item['content']) + 4 for item in messages)
            expected_output = ai.tokens('hello')
            expected_cost = round(expected_input * 2 / 1_000_000
                                  + expected_output * 8 / 1_000_000, 12)
            self.provider.queue(chat_response('hello', usage=None))
            result = self.run_task(request, assistant)
            call = result['calls'][0]
            self.assertEqual((call['usage_source'], call['cost_source']),
                             ('estimated', 'estimated'))
            self.assertEqual(call['input_tokens'], expected_input)
            self.assertEqual(call['output_tokens'], expected_output)
            self.assertEqual(call['total_tokens'], expected_input + expected_output)
            self.assertAlmostEqual(call['estimated_cost'], expected_cost)
            self.assertIsNone(call['provider_cost'])
            self.assertIsNone(call['unknown_reason'])

        with self.subTest(case='no-usage-without-rates'):
            store = ws.Store(self.base / 'no-usage-unknown')
            assistant = ai.Assistant(store)
            model_id = self.add_model(assistant)
            self.provider.queue(chat_response('unknown', usage=None))
            result = self.run_task(self.request(model_id), assistant)
            call = result['calls'][0]
            self.assertEqual((call['usage_source'], call['cost_source']),
                             ('estimated', 'unknown'))
            self.assertEqual(call['unknown_reason'], '未配置输入费率')
            self.assertIsNone(call['estimated_cost'])
            self.assertEqual(result['billing']['unknown_calls'], 1)
            self.assertEqual(result['billing']['known_cost'], 0.0)

        with self.subTest(case='mixed-provider-and-estimated-totals'):
            store = ws.Store(self.base / 'mixed-known')
            assistant = ai.Assistant(store)
            model_id = self.add_model(assistant, rates=(2, 8))
            self.provider.queue(
                chat_response('provider-paid', usage=dict(
                    prompt_tokens=1000, completion_tokens=500, cost=0.75)),
                chat_response('rate-estimated', usage=dict(
                    prompt_tokens=1000, completion_tokens=500)))
            first = self.run_task(self.request(model_id), assistant)
            second = self.run_task(self.request(model_id), assistant)
            self.assertEqual((first['status'], second['status']), ('done', 'done'))
            billing = second['billing']
            self.assertEqual((billing['calls'], billing['provider_calls'],
                              billing['estimated_calls'], billing['unknown_calls']),
                             (2, 1, 1, 0))
            self.assertAlmostEqual(billing['provider_cost'], 0.75)
            self.assertAlmostEqual(billing['estimated_cost'], 0.006)
            self.assertAlmostEqual(
                billing['known_cost'], billing['provider_cost'] + billing['estimated_cost'])

    def test_schema_retry_is_one_logical_call_and_plain_failure_is_not_retried(self):
        for status in (400, 422):
            for rejected in ('reasoning_effort', 'stream_options'):
                with self.subTest(status=status, rejected=rejected):
                    store = ws.Store(self.base / f'schema-{status}-{rejected}')
                    assistant = ai.Assistant(store)
                    model_id = self.add_model(assistant, rates=(2, 8), effort='high')
                    before = self.provider.request_count()
                    self.provider.queue(
                        dict(status=status,
                             body=f'unsupported parameter {rejected}'.encode()),
                        chat_response('recovered', usage=dict(
                            prompt_tokens=1000, completion_tokens=500)))
                    result = self.run_task(self.request(model_id), assistant)
                    self.assertEqual((result['status'], result['text'], result['model']),
                                     ('done', 'recovered', 'local-model'))
                    if rejected == 'reasoning_effort':
                        self.assertIn('当前接口拒绝思考参数', result['note'])
                    else:
                        self.assertEqual(result['note'], '')
                    self.assertEqual(len(result['calls']), 1)
                    self.assertEqual(result['calls'][0]['status'], 'done')
                    self.assertEqual(result['calls'][0]['id'], f"{result['id']}:1")
                    with self.provider.lock:
                        attempts = self.provider.requests[before:]
                    self.assertEqual(len(attempts), 2)
                    self.assertNotIn(rejected, attempts[1]['body'])
                    if rejected == 'reasoning_effort':
                        self.assertEqual(attempts[1]['body'].get('stream_options'),
                                         {'include_usage': True})
                    else:
                        self.assertEqual(attempts[1]['body'].get('reasoning_effort'), 'high')
                    self.assertEqual(len(self.ledger(store)), 1)

        for status in (400, 422):
            with self.subTest(case='plain-http-failure', status=status):
                store = ws.Store(self.base / f'plain-{status}')
                assistant = ai.Assistant(store)
                model_id = self.add_model(assistant, rates=(2, 8), effort='high')
                before = self.provider.request_count()
                self.provider.queue(dict(status=status, body=b'invalid private-value refused'))
                result = self.run_task(self.request(model_id), assistant)
                self.assertEqual(result['status'], 'error')
                self.assertNotIn('private-value', result['error'])
                self.assertEqual(self.provider.request_count() - before, 1)
                self.assertEqual(len(result['calls']), 1)
                call = result['calls'][0]
                self.assertEqual((call['status'], call['usage_source'], call['cost_source']),
                                 ('error', 'unknown', 'unknown'))
                self.assertEqual(call['unknown_reason'], '没有可用用量')
                self.assertEqual(result['cost']['unknown_calls'], 1)

    def test_fallback_and_partial_output(self):
        with self.subTest(case='fallback-after-no-output'):
            store = ws.Store(self.base / 'fallback')
            assistant = ai.Assistant(store)
            primary = self.add_model(assistant, rates=(2, 8))
            backup = self.add_model(assistant, rates=(2, 8))
            self.provider.queue(
                dict(status=400, body=b'capacity unavailable'),
                chat_response('backup-ok', usage=dict(
                    prompt_tokens=1000, completion_tokens=500)))
            result = self.run_task(self.request([primary, backup]), assistant)
            self.assertEqual((result['status'], result['text']), ('done', 'backup-ok'))
            self.assertEqual(len(result['calls']), 2)
            first, second = result['calls']
            self.assertEqual((first['fallback'], first['status'], first['cost_source']),
                             (False, 'error', 'unknown'))
            self.assertEqual((second['fallback'], second['status'], second['cost_source']),
                             (True, 'done', 'estimated'))
            billing = result['billing']
            self.assertEqual((billing['calls'], billing['estimated_calls'],
                              billing['unknown_calls']), (2, 1, 1))
            self.assertAlmostEqual(billing['known_cost'], 0.006)
            self.assertAlmostEqual(result['cost']['known_cost'], 0.006)

        with self.subTest(case='partial-output-does-not-fallback'):
            store = ws.Store(self.base / 'partial')
            assistant = ai.Assistant(store)
            primary = self.add_model(assistant, rates=(2, 8))
            backup = self.add_model(assistant, rates=(2, 8))
            before = self.provider.request_count()
            raw = sse(content_event('partial'), done=False)
            self.provider.queue(chat_response(raw=raw))
            result = self.run_task(self.request([primary, backup]), assistant)
            self.assertEqual(self.provider.request_count() - before, 1)
            self.assertEqual(result['status'], 'error')
            self.assertEqual(result['text'], 'partial')
            self.assertEqual(len(result['calls']), 1)
            call = result['calls'][0]
            self.assertEqual((call['fallback'], call['status'], call['usage_source'],
                              call['cost_source']), (False, 'error', 'estimated', 'estimated'))
            self.assertGreater(call['output_tokens'], 0)
            self.assertGreater(call['estimated_cost'], 0)

    def test_multi_round_lookup_and_reference_accounting(self):
        store = ws.Store(self.base / 'lookup-rounds')
        assistant = ai.Assistant(store)
        model_id = self.add_model(assistant, rates=(2, 8))
        state = store.state()
        page_id = state['doc']['series'][0]['pages'][0]['id']
        request = self.request(
            model_id, prompt='find clouds', lookup=True, rev=state['rev'],
            page=page_id, craft=False)
        self.provider.queue(
            chat_response('<search-tags>clouds</search-tags>', usage=dict(
                prompt_tokens=100, completion_tokens=20)),
            chat_response('answer', usage=dict(
                prompt_tokens=200, completion_tokens=30)))
        with patch.object(ai, 'lookup', return_value=dict(source='test-index', items=[])) as lookup:
            result = self.run_task(request, assistant)
            lookup.assert_called_once_with('', 'clouds', [])
        self.assertEqual((result['status'], result['text'], result['rounds']), ('done', 'answer', 2))
        self.assertEqual([call['turn'] for call in result['calls']], [1, 2])
        self.assertEqual([call['fallback'] for call in result['calls']], [False, False])
        self.assertEqual([call['usage_source'] for call in result['calls']], ['provider', 'provider'])
        expected = round((100 * 2 + 20 * 8 + 200 * 2 + 30 * 8) / 1_000_000, 12)
        self.assertAlmostEqual(result['cost']['known_cost'], expected)
        self.assertAlmostEqual(result['billing']['known_cost'], expected)
        self.assertEqual(result['cost']['calls'], 2)
        self.assertEqual(len(result['lookups']), 1)
        self.assertEqual(len(self.ledger(store)), 2)

        with self.subTest(case='reference-card-round'):
            ref_store = ws.Store(self.base / 'reference-rounds')
            ref_assistant = ai.Assistant(ref_store)
            ref_model = self.add_model(ref_assistant, rates=(2, 8))
            self.provider.queue(
                chat_response('<prompt-craft-ref>director-core.md</prompt-craft-ref>', usage=dict(
                    prompt_tokens=100, completion_tokens=10)),
                chat_response('refined', usage=dict(
                    prompt_tokens=200, completion_tokens=20)))
            ref_result = self.run_task(self.request(ref_model, prompt='polish', craft=True),
                                       ref_assistant)
            self.assertEqual((ref_result['status'], ref_result['text']),
                             ('done', 'refined'))
            self.assertEqual(ref_result['refs'], ['director-core.md'])
            self.assertEqual([call['turn'] for call in ref_result['calls']], [1, 2])
            self.assertEqual(len(self.ledger(ref_store)), 2)

    def test_analysis_cache_dedup_restart_and_no_sensitive_ledger_columns(self):
        store = ws.Store(self.base / 'cache-instance')
        cache_path = store.base.parent / 'ai-cache.sqlite3'
        storage = SimpleNamespace(ai_cache_path=lambda: cache_path,
                                  budgets=lambda: {'ai_bytes': 1024 * 1024})
        with patch.object(ai_cache, 'storage', storage):
            assistant = ai.Assistant(store)
            model_id = self.add_model(assistant, rates=(2, 8), key='mock-secret-key')
            request = dict(models=[model_id], confirm=True, craft=False,
                           prompt='中英文互译，保留原意\nprivate prompt body',
                           instruction='仅返回译文。\n写作预设 通用')
            self.provider.queue(
                chat_response('译文', usage=dict(prompt_tokens=100, completion_tokens=20)))
            first_id = assistant.start(request)['id']
            first = self.wait(assistant, first_id)
            self.assertEqual((first['status'], first['text']), ('done', '译文'))
            self.assertEqual(len(first['calls']), 1)

            second_id = assistant.start(request)['id']
            second = self.wait(assistant, second_id)
            self.assertEqual((second['status'], second['text']), ('done', '译文'))
            self.assertEqual(second['calls'], [])
            self.assertEqual(self.provider.request_count(), 1)
            self.assertEqual(len(self.ledger(store)), 1)

            for _ in range(5):
                repeated = assistant.poll(dict(id=first_id))
                self.assertEqual(len(repeated['calls']), 1)
            self.assertEqual(self.provider.request_count(), 1)
            self.assertEqual(len(self.ledger(store)), 1)

            self.provider.queue(
                chat_response('刷新译文', usage=dict(prompt_tokens=100, completion_tokens=20)))
            refreshed = self.run_task(dict(request, refresh=True), assistant)
            self.assertEqual((refreshed['status'], refreshed['text']), ('done', '刷新译文'))
            self.assertEqual(len(refreshed['calls']), 1)
            self.assertEqual(self.provider.request_count(), 2)
            self.assertEqual(len(self.ledger(store)), 2)

            restarted = ai.Assistant(store)
            billing = restarted.settings()['billing']
            self.assertEqual(billing['calls'], 2)
            self.assertEqual(billing['estimated_calls'], 2)
            self.assertAlmostEqual(billing['known_cost'], 0.00072)
            rows = self.ledger(store)
            self.assertEqual({row['id'] for row in rows},
                             {f'{first_id}:1', f'{refreshed["id"]}:1'})
            serialized = json.dumps(rows, ensure_ascii=False)
            self.assertIn('local-model', serialized)
            for private in ('mock-secret-key', 'private prompt body', '译文', '127.0.0.1'):
                self.assertNotIn(private, serialized)
            serialized_poll = json.dumps(refreshed, ensure_ascii=False)
            serialized_estimate = json.dumps(restarted.estimate(request), ensure_ascii=False)
            serialized_settings = json.dumps(restarted.settings(), ensure_ascii=False)
            for value in (serialized_poll, serialized_estimate, serialized_settings):
                self.assertNotIn('mock-secret-key', value)
                self.assertNotIn('"sealed"', value)
            for value in (serialized_poll, serialized_estimate):
                self.assertNotIn(self.url, value)

    def test_concurrent_tasks_are_neither_lost_nor_duplicated(self):
        store = ws.Store(self.base / 'concurrent')
        assistant = ai.Assistant(store)
        model_id = self.add_model(assistant, rates=(1, 1))
        for index in range(3):
            self.provider.queue(chat_response(f'ok-{index}', usage=dict(
                prompt_tokens=100, completion_tokens=10)))
        task_ids = [assistant.start(self.request(model_id, prompt=f'task-{index}'))['id']
                    for index in range(3)]
        results = [self.wait(assistant, task_id) for task_id in task_ids]
        self.assertEqual([result['status'] for result in results], ['done'] * 3)
        self.assertEqual([len(result['calls']) for result in results], [1, 1, 1])
        rows = self.ledger(store)
        self.assertEqual(len(rows), 3)
        self.assertEqual({row['id'] for row in rows},
                         {f'{task_id}:1' for task_id in task_ids})
        billing = assistant.settings()['billing']
        self.assertEqual((billing['calls'], billing['estimated_calls'],
                          billing['unknown_calls']), (3, 3, 0))
        self.assertAlmostEqual(billing['known_cost'], 0.00033)
        self.assertEqual(self.provider.request_count(), 3)

    def test_cancel_retry_and_save_failure_keep_reply_and_task_consistent(self):
        store = ws.Store(self.base / 'cancel')
        assistant = ai.Assistant(store)
        model_id = self.add_model(assistant, rates=(2, 8))
        pause = dict(ready=threading.Event(), sent=threading.Event(), release=threading.Event())
        pause['ready'].set()
        self.provider.queue(chat_response('finished-late', usage=dict(
            prompt_tokens=100, completion_tokens=20), pause=pause))
        task_id = assistant.start(self.request(model_id, prompt='cancel me'))['id']
        self.assertTrue(pause['sent'].wait(5), 'provider did not send the first chunk')
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            running = assistant.poll(dict(id=task_id))
            if 'partial' in running['text']:
                break
            self.assertEqual(running['status'], 'running')
            time.sleep(0.01)
        else:
            self.fail('partial output was not observed before cancellation')
        stopping = assistant.poll(dict(id=task_id, stop=True))
        self.assertEqual(stopping['status'], 'running')
        pause['release'].set()
        stopped = self.wait(assistant, task_id)
        self.assertEqual((stopped['status'], stopped['error']), ('stopped', '已停止'))
        self.assertEqual(len(stopped['calls']), 1)
        call = stopped['calls'][0]
        self.assertEqual((call['status'], call['usage_source'], call['cost_source']),
                         ('stopped', 'estimated', 'estimated'))
        self.assertGreater(call['output_tokens'], 0)
        self.assertGreater(call['estimated_cost'], 0)
        self.assertEqual(len(self.ledger(store)), 1)

        self.provider.queue(chat_response('retry-ok', usage=dict(
            prompt_tokens=100, completion_tokens=20)))
        retried = self.run_task(self.request(model_id, prompt='retry'), assistant)
        self.assertEqual((retried['status'], retried['text']), ('done', 'retry-ok'))
        self.assertEqual(retried['id'] == task_id, False)
        self.assertEqual(len(self.ledger(store)), 2)

        with self.subTest(case='ledger-write-failure'):
            fail_store = ws.Store(self.base / 'save-failure')
            fail_assistant = ai.Assistant(fail_store)
            fail_model = self.add_model(fail_assistant, rates=(2, 8))
            self.provider.queue(chat_response('reply-survives'))
            with patch.object(fail_assistant, '_record_invocation',
                              side_effect=sqlite3.OperationalError('disk full')):
                failed_save = self.run_task(self.request(fail_model), fail_assistant)
            self.assertEqual((failed_save['status'], failed_save['text']),
                             ('done', 'reply-survives'))
            self.assertIn('费用记录未能保存', failed_save['cost_error'])
            self.assertEqual(failed_save['calls'], [])
            self.assertEqual(failed_save['cost']['calls'], 0)
            self.assertEqual(len(self.ledger(fail_store)), 0)
            self.provider.queue(chat_response('next-saves'))
            next_task = self.run_task(self.request(fail_model), fail_assistant)
            self.assertEqual((next_task['status'], next_task['text']), ('done', 'next-saves'))
            self.assertEqual(len(self.ledger(fail_store)), 1)

    def test_local_agent_runtime_usage_is_marked_unknown(self):
        with self.store.db() as con:
            models = self.store.get(con, 'models', [])
            models.append(dict(id='agent-only', agent='codex', stamp='local-stamp',
                               model='Codex'))
            self.store.put(con, 'models', models)
        with patch.object(local_agents, 'stream', return_value=(item for item in ['agent-reply'])):
            result = self.run_task(self.request('agent-only', prompt='hello agent'))
        self.assertEqual((result['status'], result['text']), ('done', 'agent-reply'))
        self.assertEqual(len(result['calls']), 1)
        call = result['calls'][0]
        self.assertTrue(call['agent'])
        self.assertEqual((call['usage_source'], call['cost_source']),
                         ('estimated', 'unknown'))
        self.assertEqual(call['unknown_reason'], '未配置输入费率')
        self.assertIsNone(call['estimated_cost'])
        self.assertEqual(result['billing']['unknown_calls'], 1)
        self.assertEqual(result['billing']['known_cost'], 0.0)


if __name__ == '__main__':
    unittest.main()
