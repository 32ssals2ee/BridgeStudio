"""Run one Python test suite with a network guard in the test process."""
import runpy
from pathlib import Path
import sys


def local_only(event, args):
    if event in ('socket.connect', 'socket.bind'):
        addr = args[1]
        if isinstance(addr, tuple):
            host, port = addr[:2]
            if host not in ('127.0.0.1', '::1', 'localhost') or port in {8188, 8196}:
                raise PermissionError('Only isolated loopback services are allowed in tests')
    if event == 'socket.getaddrinfo' and args[0] not in ('localhost', '127.0.0.1', '::1', None):
        raise PermissionError('External name resolution is disabled in tests')


def run_plugin_tests(reverse):
    """Exercise module cleanup boundaries in one interpreter, with the same network guard."""
    import unittest
    root = Path(__file__).resolve().parents[1]
    tests = root / 'tests'
    sys.path[:0] = [str(tests), str(root / 'py')]
    loader = unittest.TestLoader()
    if reverse:
        names = sorted((p.stem for p in tests.glob('test_plugin*.py')), reverse=True)
        suite = loader.loadTestsFromNames(names)
    else:
        suite = loader.discover(str(tests), pattern='test_plugin*.py')
    result = unittest.TextTestRunner().run(suite)
    if result.skipped or not result.wasSuccessful() or not result.testsRun:
        raise SystemExit(1)


if __name__ == '__main__':
    sys.addaudithook(local_only)
    if sys.argv[1:] in (['--plugin-discovery'], ['--plugin-reverse']):
        run_plugin_tests(sys.argv[1] == '--plugin-reverse')
        raise SystemExit(0)
    sys.argv.pop(0)
    sys.argv[0] = str(Path(sys.argv[0]).resolve())
    runpy.run_path(sys.argv[0], run_name='__main__')
