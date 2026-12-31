"""Only the built-in editor can register the local draft endpoint."""
from contextlib import ExitStack
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'py'))


def route(query, body):
    return {}


route.local_browser_only = True


class DraftAliasTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.dict(os.environ, AGENT_BRIDGE_ROOT=str(ROOT), AGENT_BRIDGE_HOME=str(home)))
        from agentbridge import config, plugins
        self.plugins = plugins
        stack.enter_context(patch.multiple(config, _data_root=home, CONFIG_PATH=home / 'config.json',
                                           _active_path=None, _cache=None))

    def test_local_studio_alias_only(self):
        plugins = self.plugins
        root = ROOT / 'plugins' / 'studio'
        studio = plugins.PluginContext('studio', root, {'id': 'studio'})
        for method in ('GET', 'POST'):
            studio.register_route(method, '/api/draft', route)
            with self.assertRaises(ValueError):
                studio.register_route(method, '/api/draft', route)
        with patch.object(plugins, 'discover', return_value=[studio]):
            self.assertEqual(plugins.route_owner('GET', '/api/draft'), 'studio')
            self.assertEqual(plugins.route_owner('POST', '/api/draft'), 'studio')

    def test_alias_cannot_be_claimed_by_namespace_or_manifest(self):
        plugins = self.plugins
        root = ROOT / 'plugins'
        for pid, directory, manifest in (
            ('draft', root / 'draft', {'id': 'draft'}),
            ('other', root / 'other', {'id': 'studio'}),
            ('studio', root / 'other', {'id': 'studio'}),
            ('studio', root / 'studio', {'id': 'studio', 'execution': 'process'}),
        ):
            ctx = plugins.PluginContext(pid, directory, manifest)
            for method in ('GET', 'POST'):
                with self.subTest(pid=pid, directory=directory.name, method=method), self.assertRaises(ValueError):
                    ctx.register_route(method, '/api/draft', route)
        ctx = plugins.PluginContext('studio', root / 'studio', {'id': 'studio'})
        for method, path, handler in (
            ('POST', '/api/draft', lambda: {}), ('PUT', '/api/draft', route),
            ('GET', '/api/draft/extra', route), ('GET', '/api/other', route),
        ):
            with self.assertRaises(ValueError):
                ctx.register_route(method, path, handler)
        with patch.object(plugins.permissions, 'is_trusted', return_value=False), self.assertRaises(ValueError):
            ctx.register_route('POST', '/api/draft', route)
        ctx.register_route('POST', '/api/studio/draft', lambda: {})


if __name__ == '__main__':
    unittest.main()
