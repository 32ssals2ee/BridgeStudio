"""Shared first-party package format and verification against the installed release."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import stat

from . import API_VERSION, __version__
from .output import CliError

RECEIPT = 'PLUGIN_PACKAGE.json'
FORMAT = 'agent-bridge-plugin/1'
MIN_HOST = '0.9.0'
MAX_FILES = 512
MAX_BYTES = 32 << 20


class PackageError(ValueError):
    pass


def _require(condition, message):
    if not condition:
        raise PackageError(message)


def _unique(pairs):
    result = {}
    for key, value in pairs:
        _require(key not in result, f'duplicate JSON key: {key}')
        result[key] = value
    return result


def _json(raw):
    obj = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=_unique)
    _require(isinstance(obj, dict), 'expected a JSON object')
    return obj


def _encode(value):
    return (json.dumps(value, sort_keys=True, indent=2) + '\n').encode()


def _hashes(files):
    return {key: hashlib.sha256(data).hexdigest() for key, data in files.items()}


def _version(value):
    _require(isinstance(value, str) and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', value),
             f'invalid version: {value!r}')
    return tuple(map(int, value.split('.')))


def _check_paths(names):
    # Check the original names, before pathlib/ZipFile can normalize aliases.
    seen = {}
    for name in names:
        parts = name.split('/')
        for n, part in enumerate(parts, 1):
            _require(re.fullmatch('[a-zA-Z0-9_][a-zA-Z0-9_.-]*', part) and not part.endswith('.')
                     and not re.fullmatch('(?i:con|prn|aux|nul|com[0-9]|lpt[0-9])', part.split('.')[0])
                     and part.lower() not in (RECEIPT.lower(), '__pycache__'), f'invalid path: {name!r}')
            path = '/'.join(parts[:n])
            entry = (path, n == len(parts))
            _require(seen.setdefault(path.lower(), entry) == entry, f'path collision: {name}')


def describe(pid, files):
    _require(isinstance(pid, str) and re.fullmatch('[a-z0-9][a-z0-9_-]{0,40}', pid), 'invalid plugin id')
    _check_paths(files)
    _require('manifest.json' in files and 'plugin.py' in files, 'missing manifest.json or plugin.py')
    manifest = _json(files['manifest.json'])
    _require(manifest.get('id') == pid, 'plugin id mismatch')
    _require(manifest.get('entry', 'plugin.py') == 'plugin.py', 'invalid entry')
    version = manifest.get('version')
    _version(version)
    api = manifest.get('api', 1)
    _require(type(api) is int and api >= 1, 'invalid plugin API')
    minimum = max(MIN_HOST, manifest.get('min_framework_version', MIN_HOST), key=_version)
    return {'format': FORMAT, 'id': pid, 'version': version, 'api': api,
            'min_host': minimum, 'files': _hashes(files)}


def check_receipt(meta, receipt):
    _require(_encode(receipt) == _encode(meta), 'package metadata, file list or SHA-256 mismatch')


def _plain(path, *, directory=True, optional=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        if optional:
            return False
        raise
    valid = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    _require(valid and not getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
             f'not a plain {"directory" if directory else "file"}: {path}')
    return True


def _compatible(meta, host):
    version, api = host
    _require(_version(version) >= _version(meta['min_host']),
             f'host {version} too old; need {meta["min_host"]}')
    _require(api >= meta['api'], f'host API {api} too old; need {meta["api"]}')


def _tree(root):
    """Read only the selected directory; reject links before descending."""
    files = {}
    size = 0

    def visit(folder):
        nonlocal size
        _plain(folder)
        for child in folder.iterdir():
            name = child.relative_to(root).as_posix()
            if stat.S_ISDIR(child.lstat().st_mode):
                before = len(files)
                visit(child)
                _require(len(files) > before, f'unmanaged empty directory: {name}')
            else:
                _plain(child, directory=False)
                size += child.stat().st_size
                _require(size <= MAX_BYTES and len(files) < MAX_FILES, 'installed tree exceeds limits')
                files[name] = child.read_bytes()
    visit(root)
    return files


INVENTORY = 'tools/optional-plugins.json'


def _release_files(release_root: Path, pid: str) -> tuple[dict, bool]:
    try:
        anchor = release_root / 'MANIFEST.json'
        if _plain(anchor, directory=False, optional=True):
            files = _json(anchor.read_bytes()).get('files')
            _require(isinstance(files, dict), 'missing release inventory')
            prefix = f'plugins/{pid}/'
            bundled = {name[len(prefix):]: digest for name, digest in files.items() if name.startswith(prefix)}
            if bundled:
                return bundled, True
            _require(INVENTORY in files, 'missing plugin inventory')
            expected = files[INVENTORY]
            _require(isinstance(expected, str), 'invalid inventory digest')
        else:
            # A checkout can use its own reviewed inventory, never one supplied by a package or another root.
            _require(release_root == Path(__file__).resolve().parents[2], 'missing release manifest')
            expected = None
        path = release_root / INVENTORY
        _plain(path.parent)
        _plain(path, directory=False)
        _require(path.stat().st_size <= 1024 * 1024, 'oversized inventory')
        data = path.read_bytes()
        if expected is not None:
            _require(hashlib.sha256(data).hexdigest() == expected, 'inventory hash mismatch')
        entry = _json(data).get(pid)
        _require(isinstance(entry, dict) and entry, 'missing optional plugin')
        if 'files' not in entry:  # Previous release inventories contained only first-party hashes.
            return entry, True
        _require(isinstance(entry['files'], dict) and type(entry.get('official')) is bool, 'invalid inventory')
        return entry['files'], entry['official']
    except (OSError, ValueError, RecursionError) as exc:
        raise CliError('forbidden', '无法读取受信发行清单，请核对安装包') from exc


def _verify(root: Path, release_root: Path, pid: str | None, *, manifest=None) -> dict:
    try:
        files = _tree(root)
        raw = files.pop(RECEIPT, None)
        receipt = _json(raw) if raw is not None else None
        if pid is None:
            # An archive must wrap the entire payload. An installed tree is already flat.
            _require(receipt is not None, 'missing package receipt')
            pid = receipt.get('id')
            _require(all(name.startswith('files/') for name in files), 'unexpected package entry')
            files = {name[len('files/'):]: data for name, data in files.items()}
        meta = describe(pid, files)
        if manifest is not None:
            actual = _json(files['manifest.json'])
            _require(_encode(dict(actual, group='extension')) == _encode(dict(manifest, group='extension')),
                     'manifest changed during loading')
        if receipt is not None:
            check_receipt(meta, receipt)
        _compatible(meta, (__version__, API_VERSION))
    except (OSError, ValueError, RecursionError) as exc:
        raise CliError('bad_param', '官方插件文件、收据或兼容性校验失败') from exc
    hashes, official = _release_files(release_root, pid)
    if meta['files'] != hashes:
        raise CliError('forbidden', '官方插件文件列表或 SHA-256 与受信发行清单不符')
    return dict(meta, official=official)


def verify(staging: Path, release_root: Path, *, with_origin=False) -> dict:
    """Verify an extracted tool archive without changing its layout or loading code."""
    receipt = _verify(staging, release_root, None)
    if not with_origin:
        receipt.pop('official')
    return receipt


def verify_tree(directory: Path, pid: str, release_root: Path, *, manifest=None) -> dict:
    """Verify bundled files and any optional receipt left by the offline installer."""
    return _verify(directory, release_root, pid, manifest=manifest)
