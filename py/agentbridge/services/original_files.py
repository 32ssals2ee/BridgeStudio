"""Immutable, content-addressed originals. Only staging files are disposable."""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import io
import logging
import os
from pathlib import Path
import re
import shutil
import stat
import sys

from .. import comfy_media, config, pathsafe
from ..output import CliError

MAX_BYTES = 64 << 20  # Same input budget as studio_chain._transfer.
_FOLDER = 'Bridge Originals'
_INVALID = re.compile(r'[\x00-\x1f<>:"/\\|?*\ud800-\udfff]')
_DEVICE = re.compile(r'(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])', re.I)


def _deny():
    raise CliError('path_denied', '请选择安全的本地文件夹。', '请避开链接、程序、系统、状态、生成和回收目录。')


def _directory(path):
    if (not path.is_absolute() or path == path.parent or str(path).startswith(('\\\\', '//'))
            or not comfy_media.check_components(path.anchor, '/'.join(path.parts[1:]))[0]):
        _deny()
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or pathsafe.is_reparse_info(info) or not info.st_ino
            or path.resolve(strict=True) != path):
        _deny()
    return f'{info.st_dev}:{info.st_ino}'


def destination(raw, home):
    """Bind the user's directory choice to its filesystem identity, including on removable media."""
    if not isinstance(raw, str) or not raw or len(raw) > 4096 or raw != raw.strip():
        _deny()
    path = Path(raw)
    if any(_INVALID.search(part) or part.endswith((' ', '.')) or _DEVICE.fullmatch(part.split('.')[0].rstrip())
           or part.casefold() in ('.bridge-studio-trash', '$recycle.bin', _FOLDER.casefold())
           for part in path.parts[1:]):
        _deny()
    if path == home:
        # The one fixed instance-owned location allowed inside the state directory.
        _directory(home.parent)
        home.mkdir(exist_ok=True)
    else:
        protected = [config.ROOT, config.global_state_root(), Path(sys.executable).parent]
        for instance in config.load()['instances']:
            for key in ('comfy_dir', 'output_dir', 'input_dir'):
                location = config.path(key, cfg=instance)
                if location:
                    protected.append(location)
        if os.name == 'nt':
            protected.extend(Path(os.environ[key]) for key in ('SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)',
                                                                'ProgramData') if os.environ.get(key))
        else:
            protected.extend(map(Path, ('/etc', '/boot', '/usr', '/dev', '/sys', '/proc', '/bin', '/sbin')))
        if any(p == path or p in path.parents or path in p.parents for p in protected):
            _deny()
    identity = _directory(path)
    if pathsafe.is_sensitive_path(path, allow_state=path == home) or not os.access(path, os.W_OK):
        _deny()
    managed = path / _FOLDER
    if managed.exists():
        _directory(managed)
        if not os.access(managed, os.W_OK):
            _deny()
    return identity


def object_path(root, identity, digest, suffix, *, create=False):
    path = Path(root)
    if not re.fullmatch('[a-f0-9]{64}', digest) or suffix not in comfy_media._MEDIA_EXT_IMAGE:
        _deny()
    if _directory(path) != identity:
        raise CliError('version_conflict', '原图目录已更换，请核对磁盘和位置。')
    parent = path / _FOLDER
    if create:
        parent.mkdir(exist_ok=True)
    _directory(parent)
    bucket = parent / digest[:2]
    if create:
        bucket.mkdir(exist_ok=True)
    _directory(bucket)
    result = bucket / (digest + suffix)
    if pathsafe.resolve_within(path, result) != result:
        _deny()
    return result


def _regular(info):
    if not stat.S_ISREG(info.st_mode) or pathsafe.is_reparse_info(info) or info.st_nlink != 1:
        _deny()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


@contextmanager
def reader(path, size):
    before = _regular(path.lstat())
    if not 0 < size <= MAX_BYTES or before[2] != size:
        raise CliError('version_conflict', '原图大小已变化，请核对文件。')
    with path.open('rb') as stream:
        if _regular(os.fstat(stream.fileno())) != before:
            raise CliError('version_conflict', '原图在读取前已更换。')
        yield stream
        if _regular(os.fstat(stream.fileno())) != before or _regular(path.lstat()) != before:
            raise CliError('version_conflict', '原图在读取期间已变化。')


def verify(path, digest, size, *, read=False):
    with reader(path, size) as stream:
        hasher = hashlib.sha256()
        if read:
            data = stream.read(size + 1)
            hasher.update(data)
        else:
            for block in iter(lambda: stream.read(1 << 20), b''):
                hasher.update(block)
        if hasher.hexdigest() != digest:
            raise CliError('version_conflict', '原图校验失败，文件内容不一致。')
    if read:
        return data


def inspect_image(raw, filename):
    from PIL import Image

    if not 0 < len(raw) <= MAX_BYTES:
        raise CliError('too_large', '原图为空或超过 64 MiB。')
    try:
        mime = comfy_media._media_mime_for(filename, raw, 'image/*')
        with Image.open(io.BytesIO(raw), formats=('PNG', 'JPEG', 'WEBP', 'GIF', 'BMP')) as image:
            if Image.MIME.get(image.format) != mime:
                raise CliError('bad_param', '原图内容与文件格式不符。')
            image.verify()
        if mime == 'image/jpeg' and not raw.rstrip().endswith(b'\xff\xd9'):
            raise CliError('bad_param', '原图不完整，请重新读取。')
        if mime == 'image/png' and not raw.endswith(b'\x00\x00\x00\x00IEND\xaeB`\x82'):
            raise CliError('bad_param', '原图不完整，请重新读取。')
    except (CliError, OSError, SyntaxError, ValueError, Image.DecompressionBombError) as exc:
        raise CliError('bad_param', '原图不完整或格式无效。') from exc
    return hashlib.sha256(raw).hexdigest()


def publish(source, target, digest, size, token):
    """Copy, flush and verify before publishing. Never replace an existing object."""
    if target.exists():
        verify(target, digest, size)
        return
    # The token belongs to a durable archive/migration intent, protected by its file lock.
    stage = target.with_name(f'.{digest}.{token}.part')
    if stage.exists():
        _regular(stage.lstat())
        stage.unlink()
    try:
        with stage.open('xb') as output:
            shutil.copyfileobj(source, output, length=1 << 20)
            output.flush()
            os.fsync(output.fileno())
        verify(stage, digest, size)
        _directory(target.parent)
        try:
            if os.name == 'nt':
                os.rename(stage, target)
            else:
                os.link(stage, target)
                stage.unlink()
        except FileExistsError:
            verify(target, digest, size)
        if os.name != 'nt':
            directory = os.open(target.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        try:
            stage.unlink(missing_ok=True)
        except OSError as exc:
            logging.getLogger(__name__).warning('原图暂存清理失败 (%s)', exc.errno)
