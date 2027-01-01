"""Offline microbenchmarks. Run via tests/offline.py, outside of release pass/fail counts."""
import json
import os
from pathlib import Path
from statistics import median
import sys
import tempfile
import timeit

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import source_release


def measure(fn, iterations):
    fn()
    samples = timeit.repeat(fn, number=iterations, repeat=7)
    return round(median(samples) * 1_000_000 / iterations, 3)


def main():
    with tempfile.TemporaryDirectory(prefix='bridge-bench-') as directory:
        app = Path(directory) / 'app'
        home = Path(directory) / 'home'
        home.mkdir()
        for name, content in source_release.collect().items():
            path = app / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        # Build an independent in-process probe in the disposable installation.
        probe = app / 'plugins' / 'bench_probe'
        probe.mkdir(parents=True)
        (probe / 'manifest.json').write_text(json.dumps({
            'id': 'bench_probe', 'name': 'Benchmark Probe', 'version': '1.0.0',
            'api': 1, 'entry': 'plugin.py',
        }), encoding='utf8')
        (probe / 'plugin.py').write_text(
            'def setup(ctx):\n'
            '    ctx.register_capability("bench.echo", lambda p: {"ok": True}, title="Echo")\n',
            encoding='utf8')
        for name in list(os.environ):
            if name.upper().startswith(('AGENT_BRIDGE_', 'COMFY', 'INTAKE_', 'EXTRACTOR_', 'TAG_LIBRARY_', 'PREVIZ_')):
                del os.environ[name]
        os.environ.update(AGENT_BRIDGE_HOME=str(home), AGENT_BRIDGE_ROOT=str(app))
        sys.path[:0] = [str(app / 'py'), str(app / 'web')]
        from agentbridge import permissions, plugins
        permissions.OFFICIAL_PLUGINS = permissions.OFFICIAL_PLUGINS | {'bench_probe'}
        loaded = plugins.discover()
        try:
            if plugins.errors() or not plugins.capability_providers('asset.source'):
                raise RuntimeError('Expected a full release installation')
            with plugins.request_context('admin', '127.0.0.1'):
                print(json.dumps({
                    'plugins': len(loaded), 'capabilities_including_probe': len(plugins.capabilities()),
                    'lookup_us': measure(lambda: plugins.capability_providers('asset.source'), 10000),
                    'missing_us': measure(lambda: plugins.capability_providers('bench.missing'), 10000),
                    'dispatch_us': measure(lambda: plugins.call_capability('bench.echo', {}, plugin='bench_probe'), 5000),
                    'catalog_us': measure(plugins.catalog, 15),
                }))
        finally:
            for ctx in loaded:
                plugins._retire(ctx)


if __name__ == '__main__':
    main()
