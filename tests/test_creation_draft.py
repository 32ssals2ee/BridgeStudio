"""Creation drafts through the real studio plugin and a disposable HTTP host."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
import http.client
import json
import os
from pathlib import Path
import runpy
import secrets
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / name) for name in ('web', 'py')]
MAIN = dict(draft_id='main', revision=0, format_version=1, content={})


class CreationDraft(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.dict(os.environ, AGENT_BRIDGE_ROOT=str(ROOT), AGENT_BRIDGE_HOME=str(home)))
        (home / 'config.json').write_text('{"local_auto_login":false}', encoding='utf8')
        from agentbridge import config
        stack.enter_context(patch.multiple(config, _data_root=home, CONFIG_PATH=home / 'config.json',
                                           _active_path=None, _cache=None))
        self.path = home / '.state/studio/creation.sqlite3'
        self.host = stack.enter_context(ExitStack())
        self.open_host()

    def open_host(self):
        from agentbridge import plugins
        import server

        directory = ROOT / 'plugins/studio'
        manifest = json.loads((directory / 'manifest.json').read_text(encoding='utf8'))
        ctx = plugins.PluginContext('studio', directory, manifest)
        runpy.run_path(str(directory / 'plugin.py'))['setup'](ctx)
        self.host.enter_context(patch.object(plugins, 'discover', return_value=[ctx]))
        self.key = secrets.token_hex(24)
        self.viewer = secrets.token_hex(24)
        handler = type('Browser', (server.Handler,), {'tokens': {self.key: 'admin', self.viewer: 'viewer'}})
        host = server.BoundedThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.host.callback(host.server_close)
        self.address = host.server_address
        self.origin = 'http://%s:%s' % self.address
        thread = threading.Thread(target=host.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.host.callback(thread.join, 3)
        self.host.callback(host.shutdown)

    def request(self, body=None, *, query='?draft_id=main', **extra):
        headers = {'Authorization': 'Bearer ' + self.key, 'Origin': self.origin,
                   'Content-Type': 'application/json', **extra}
        with closing(http.client.HTTPConnection(*self.address, timeout=12)) as conn:
            if body is None:
                conn.request('GET', '/api/draft' + query, headers=headers)
            else:
                conn.request('POST', '/api/draft', json.dumps(body), headers)
            with conn.getresponse() as response:
                raw = response.read()
                if response.status == 200:
                    self.assertIn('no-store', response.getheader('Cache-Control', ''))
                self.assertEqual(response.getheader('Content-Type', '').split(';')[0], 'application/json',
                                 (response.status, raw[:120]))
                return response.status, json.loads(raw)

    def ok(self, *args, **kwargs):
        status, result = self.request(*args, **kwargs)
        self.assertEqual(status, 200, result)
        self.assertTrue(result['ok'])
        self.assertIsNone(result['error'])
        return result['data']

    def rejected(self, expected, code, *args, **kwargs):
        status, result = self.request(*args, **kwargs)
        self.assertEqual(status, expected, result)
        self.assertFalse(result['ok'])
        self.assertIsNone(result['data'])
        self.assertEqual(result['error']['code'], code)

    def test_round_trip_and_reopen(self):
        from agentbridge import sqlite_util

        self.assertEqual(self.ok(), MAIN)
        content = dict(workflow='missing', params={'seed': 2**64 - 1}, selected='r1',
                       materials=[{'resource_id': 'r1', 'version': 'v2'}], references=['r2'],
                       extension={'uninstalled': [False, '未加载', None]})
        document = dict(MAIN, content=content, extra={'provider': 'future'})
        saved = self.ok(document)
        self.assertEqual(saved, dict(document, revision=1))
        other = self.ok(dict(MAIN, draft_id='other', content={'params': {'seed': str(2**64 - 1)}}))
        self.host.close()
        sqlite_util.forget_schema(self.path)
        self.open_host()
        self.assertEqual(self.ok(), saved)
        self.rejected(409, 'draft_conflict', document)
        self.assertEqual(self.ok(), saved)
        changed = dict(MAIN, revision=1, content=dict(content, selected=None))
        self.assertEqual(self.ok(changed), dict(changed, revision=2, extra=document['extra']))
        self.assertEqual(self.ok(dict(MAIN, revision=2))['content'], {})
        self.assertEqual(self.ok(query='?draft_id=other'), other)

    def test_concurrent_revision_has_one_winner(self):
        barrier = threading.Barrier(4, timeout=5)

        def save(number):
            barrier.wait()
            return self.request(dict(MAIN, content={'selected': number}))

        with ThreadPoolExecutor(max_workers=4) as pool:
            responses = list(pool.map(save, range(4)))
        self.assertCountEqual([s for s, _ in responses], [200, 409, 409, 409])
        for index, (status, result) in enumerate(responses):
            if status == 200:
                self.assertEqual(result['data'], dict(MAIN, revision=1, content={'selected': index}))
                self.assertEqual(self.ok(), result['data'])
            else:
                self.assertEqual(result['error']['code'], 'draft_conflict')

    def test_bad_input_does_not_create_revision(self):
        for query in ('', '?draft_id=main&draft_id=other', '?draft_id=%20'):
            self.rejected(400, 'bad_param', query=query)
        for change in (dict(draft_id=''), dict(draft_id=' main'), dict(draft_id='a' * 201),
                       dict(revision=True), dict(revision=-1), dict(revision=0.0), dict(content=[]),
                       dict(format_version=True), dict(content={'invalid': chr(0xd800)})):
            self.rejected(400, 'bad_param', dict(MAIN, **change))
        for key in MAIN:
            self.rejected(400, 'bad_param', {k: v for k, v in MAIN.items() if k != key})
        self.rejected(409, 'draft_format_unsupported', dict(MAIN, format_version=2))
        self.assertEqual(self.ok(), MAIN)

    def test_future_or_corrupted_original_cannot_be_overwritten(self):
        saved = self.ok(MAIN)
        with closing(sqlite3.connect(self.path, isolation_level=None)) as db:
            for original, status, code in (
                (json.dumps(dict(saved, format_version=2)), 409, 'draft_format_unsupported'),
                (json.dumps(dict(saved, draft_id='another')), 500, 'draft_load_failed'),
                (json.dumps(dict(saved, revision=0)), 500, 'draft_load_failed'),
                (json.dumps(dict(saved, content={'broken': chr(0xd800)})), 500, 'draft_load_failed'),
                ('{"format_version":2,' + json.dumps(saved)[1:], 500, 'draft_load_failed'),
                ('{', 500, 'draft_load_failed'),
            ):
                db.execute('UPDATE drafts SET document=?', (original,))
                self.rejected(status, code)
                self.rejected(status, code, saved)
                self.assertEqual(db.execute('SELECT document FROM drafts').fetchone()[0], original)

    def test_interrupted_save_rolls_back_and_retry_succeeds(self):
        example = json.loads((ROOT / 'docs/contracts-v1.json').read_text(encoding='utf8'))
        case = next(row for row in example['cases'] if row['name'] == 'save_failed')
        document = case['request']
        for revision in range(document['revision']):
            self.ok(dict(document, revision=revision))
        with closing(sqlite3.connect(self.path, isolation_level=None)) as db:
            db.execute("""CREATE TRIGGER interrupt AFTER UPDATE ON drafts BEGIN
                          SELECT RAISE(ABORT, 'private diagnostic'); END""")
            self.assertEqual(self.request(document), (case['status'], case['response']))
            self.assertEqual(self.ok(query='?draft_id=d1'), document)
            db.execute('DROP TRIGGER interrupt')
        self.assertEqual(self.ok(document), dict(document, revision=4))

    def test_http_and_service_require_local_admin(self):
        from agentbridge import plugins
        from agentbridge.output import CliError
        from agentbridge.services import draft

        for headers in ({'Authorization': 'Bearer ' + self.viewer}, {'Origin': 'https://example.invalid'},
                        {'X-Forwarded-For': '127.0.0.1'}):
            for body in (None, MAIN):
                self.rejected(403, 'forbidden', body, **headers)
        for role, remote in (('admin', '192.0.2.1'), ('viewer', '127.0.0.1'), (None, None)):
            with plugins.request_context(role, remote):
                for fn, value in ((draft.get, 'main'), (draft.save, MAIN)):
                    with self.assertRaises(CliError) as caught:
                        fn(value)
                    self.assertEqual(caught.exception.code, 'forbidden')
        self.assertFalse(self.path.exists())


if __name__ == '__main__':
    unittest.main()
