"""BridgeShare PNG codec. Public-key-material AES-GCM, not secrecy or authorship.

Keep the standalone Inspector copy byte-identical (checked by release tests).
No workflow execution, external lookups, credentials or local file references.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import struct
import zlib

VERSION = '0.3.1'
JSON_FORMAT = b'BS04'
FORMAT = b'BS03'
# Intentionally public interoperability material. Never put a personal key here.
# Allocate a new 8-byte identifier on rotation; retain old entries for reading.
WRITE_KEY = b'BSKEY001'
REPOSITORY_KEYS = {
    WRITE_KEY: bytes.fromhex('bab984ffe55db9e1f941c8ac8924dbfe50d2fe6c391f3494c396b83eb0f6bfa9'),
}
MAX_FILE = 8 * 1024 * 1024
MAX_BODY = 16 * 1024 * 1024
MAX_PACKED = 8 * 1024 * 1024
MAX_PIXELS = 16_000_000
MAX_EXPORT_CHARS = 1_000_000
PNG = b'\x89PNG\r\n\x1a\n'
CHUNK = b'brSg'
PUBLIC = 'Positive Prompt'
_JSON_PREFIX = b'Prompt' + bytes(5)
_PREFIX = PUBLIC.encode() + b'\0\0\0\0\0'


def is_json_prompt(text):
    if not isinstance(text, str) or not text.lstrip().startswith(('{', '[')):
        return False
    try:
        return isinstance(json.loads(text, parse_constant=lambda _: _check(False)), (dict, list))
    except (ValueError, RecursionError):
        return False


def _check(ok):
    if not ok:
        raise ValueError('BridgeShare: invalid or unsupported PNG/recipe')


def _chunks(raw):
    _check(raw.startswith(PNG) and len(raw) <= MAX_FILE)
    pos = len(PNG)
    for index in range(8192):
        _check(pos + 12 <= len(raw))
        size, kind = struct.unpack_from('>I4s', raw, pos)
        end = pos + 8 + size
        _check(end + 4 <= len(raw) and (index == 0) == (kind == b'IHDR'))
        _check(zlib.crc32(memoryview(raw)[pos+4:end]) == int.from_bytes(raw[end:end+4], 'big'))
        yield kind, raw[pos+8:end], raw[pos:end+4]
        pos = end + 4
        if kind == b'IEND':
            _check(size == 0 and pos == len(raw))
            return
    raise ValueError('BridgeShare: too many chunks')


def _chunk(kind, value):
    return struct.pack('>I', len(value)) + kind + value + struct.pack('>I', zlib.crc32(kind + value))


def _inflate(data):
    stream = zlib.decompressobj()
    result = stream.decompress(data, MAX_BODY + 1)
    _check(len(result) <= MAX_BODY and stream.eof and not stream.unused_data)
    return result


def _unique(pairs):
    obj = dict(pairs)
    _check(len(obj) == len(pairs))
    return obj


def _json(data):
    return json.loads(data.decode('utf-8'), object_pairs_hook=_unique,
                      parse_constant=lambda _: _check(False))


def _dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


def _validate(obj):
    _check(isinstance(obj, dict) and set(obj) == {'prompt', 'workflow', 'pixels'})
    graph, workflow = obj['prompt'], obj['workflow']
    _check(isinstance(graph, dict) and 0 < len(graph) <= 2048)
    for node in graph.values():
        _check(isinstance(node, dict) and isinstance(node.get('class_type'), str))
        inputs = node.get('inputs', {})
        _check(isinstance(inputs, dict) and len(inputs) <= 512)
    if workflow is not None:
        _check(isinstance(workflow, dict) and isinstance(workflow.get('nodes'), list))
        _check(len(workflow['nodes']) <= 2048 and all(isinstance(n, dict) for n in workflow['nodes']))
    _check(len(_dump(obj).encode()) <= MAX_BODY)


# Catch common accidental disclosures. This cannot replace the author's review.
_PRIVATE_KEY = re.compile(r'(?i)api[_ -]?key|password|passwd|authorization|cookie|secret|access[_ -]?token|private[_ -]?key|^token$')
_PRIVATE_TEXT = re.compile(
    r'(?i)(?:[a-z]:[\\/]|\\\\[^\\\s]+\\|file://|/(?:users|home|root|mnt|tmp|var|etc)/|'
    r'\b(?:https?|wss?|ftp)://|\bbearer\s+\S+|\b(?:sk-|ghp_|hf_)[\w-]{16,}|'
    r'(?:api[_ -]?key|password|token|secret)\s*[=:]\s*\S+|BEGIN [A-Z ]*PRIVATE KEY)')


def _review(value, layers=0):
    if isinstance(value, dict):
        for key, item in value.items():
            if _PRIVATE_KEY.search(key) and item:
                raise ValueError('BridgeShare: sensitive field; review source')
            _review(key, layers)
            _review(item, layers)
    elif isinstance(value, list):
        for item in value:
            _review(item, layers)
    elif isinstance(value, str):
        if _PRIVATE_TEXT.search(value):
            raise ValueError('BridgeShare: possible private path, URL or credential')
        # Widgets can serialize configuration as JSON inside a string. Inspect it
        # without rewriting the original prompt or interpreting ordinary [tags].
        text = value.strip()
        if len(text) >= 2 and text[0] in '{["' and text[-1] in '}]"':
            try:
                nested = json.loads(text, object_pairs_hook=_unique)
            except json.JSONDecodeError:
                return
            if layers >= 8:
                raise ValueError('BridgeShare: nested JSON too deep; review source')
            _review(nested, layers + 1)


def _image(raw, shared):
    # Never pass untrusted compressed text, profiles or EXIF to the pixel decoder.
    image = bytearray(PNG)
    fields = {}
    packed = None
    json_field = False
    seen = ended = False
    idat_count = 0
    for kind, value, block in _chunks(raw):
        if seen and kind != b'IDAT':
            ended = True
        if kind == b'IHDR':
            _check(len(value) == 13)
            w, h, depth, color = struct.unpack_from('>IIBB', value)
            _check(0 < w*h <= MAX_PIXELS and depth == 8 and color in (2, 6))
            image.extend(block)
        elif kind == b'IDAT':
            idat_count += 1
            _check(not ended and idat_count + 4 <= 8192)
            _check(not shared or (packed is not None and PUBLIC in fields))
            seen = True
            image.extend(block)
        elif kind == b'IEND':
            _check(seen)
            image.extend(block)
        elif kind == CHUNK:
            _check(shared and packed is None and 36 < len(value) <= MAX_PACKED)
            packed = value
        elif kind in (b'iTXt', b'tEXt', b'zTXt'):
            key, sep, text = value.partition(b'\0')
            if shared:
                json_field = value.startswith(_JSON_PREFIX)
                prefix = _JSON_PREFIX if json_field else _PREFIX
                _check(kind == b'iTXt' and value.startswith(prefix) and PUBLIC not in fields)
                fields[PUBLIC] = value[len(prefix):].decode('utf-8')
            elif key in (b'prompt', b'workflow'):
                name = key.decode('ascii')
                _check(sep and name not in fields)
                if kind == b'iTXt':
                    _check(text[:2] in (b'\0\0', b'\1\0'))
                    flag = text[0]
                    _, _, text = text[2:].split(b'\0', 2)
                    if flag:
                        text = _inflate(text)
                elif kind == b'zTXt':
                    _check(text.startswith(b'\0'))
                    text = _inflate(text[1:])
                _check(len(text) <= MAX_BODY)
                try:
                    fields[name] = _json(text)
                except UnicodeDecodeError:
                    _check(kind != b'iTXt')
                    fields[name] = _json(text.decode('latin-1').encode('utf-8'))
        else:
            # Refuse animation, transparency keys, color profiles and EXIF rotation.
            _check(not shared and kind[:1].islower() and kind not in
                   (b'acTL', b'fcTL', b'fdAT', b'tRNS', b'iCCP', b'eXIf',
                    b'gAMA', b'cHRM', b'sRGB', b'cICP', b'mDCV', b'cLLI'))
    if shared:
        _check(packed and (packed[:4] == JSON_FORMAT) == json_field)
    from PIL import Image
    with Image.open(io.BytesIO(image)) as im:
        _check(im.mode in ('RGB', 'RGBA'))
        pixels = hashlib.sha256(im.tobytes()).hexdigest()
    return image, fields, packed, pixels


def _crypt(data, header, ihdr, positive, *, decrypt=False):
    # Authenticate the exact public text and image header before decompression.
    key = REPOSITORY_KEYS.get(header[4:12])
    _check(len(header) == 24 and key is not None)
    try:
        from cryptography.exceptions import InvalidTag
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError as exc:
        raise ValueError('BridgeShare BS03 requires cryptography') from exc
    cipher = AESGCM(key)
    operation = cipher.decrypt if decrypt else cipher.encrypt
    try:
        return operation(header[12:], data, header + ihdr + positive.encode('utf-8'))
    except InvalidTag as exc:
        raise ValueError('BridgeShare: invalid encrypted recipe') from exc


def _read(raw):
    if not raw.startswith(PNG) or CHUNK not in raw:
        return None
    # A literal marker inside ordinary compressed image data isn't a chunk.
    if not any(kind == CHUNK for kind, _, _ in _chunks(raw)):
        return None
    _, tags, packed, pixels = _image(raw, True)
    positive = tags.get(PUBLIC)
    _check(positive and len(positive.encode()) <= MAX_BODY and '\0' not in positive)
    version = packed[:4]
    if version in (FORMAT, JSON_FORMAT):
        _check(len(packed) > 40)
        body = _inflate(_crypt(packed[24:], packed[:24], raw[16:29], positive, decrypt=True))
    else:
        _check(version in (b'BS01', b'BS02'))
        body = _inflate(packed[36:])
        _check(hashlib.sha256(body).digest() == packed[4:36])
    obj = _json(body)
    _check(isinstance(obj, dict))
    if version in (b'BS02', FORMAT, JSON_FORMAT):
        if version == JSON_FORMAT:
            _check(is_json_prompt(positive))
        _check(obj.pop('prompt_text' if version == JSON_FORMAT else 'positive', None) == positive)
        _check(obj.pop('ihdr', None) == raw[16:29].hex())
    _validate(obj)
    if version == b'BS01':
        # The original pilot stored only the graph's positive encoder text.
        _check(any(node['class_type'] == 'CLIPTextEncode'
                   and node.get('inputs', {}).get('text') == positive
                   for node in obj['prompt'].values()))
    _check(obj['pixels'] == pixels)
    return obj, positive, version.decode('ascii')


def _checked(fn, *args):
    try:
        return fn(*args)
    except (OSError, RecursionError, OverflowError, zlib.error, struct.error, UnicodeError) as exc:
        raise ValueError('BridgeShare: malformed data') from exc


def decode(raw: bytes) -> dict | None:
    """Return verified recipe fields, None for unrelated images, ValueError on damage."""
    result = _checked(_read, raw)
    return result[0] if result else None


def version(raw: bytes) -> str | None:
    """Only report a version for a fully verified file."""
    result = _checked(_read, raw)
    return result[2] if result else None


def as_tags(raw: bytes, tags: dict, *, include_version: bool = False) -> dict:
    result = _checked(_read, raw)
    if not result:
        return tags
    obj, positive, verified_version = result
    # Canonical internal aliases for existing intake clients, not PNG wire labels.
    result = {'prompt': _dump(obj['prompt']), PUBLIC: positive}
    if include_version:
        result['bridge_share_version'] = verified_version
    if obj['workflow'] is not None:
        result['workflow'] = _dump(obj['workflow'])
    return result


def _encode(raw, positive):
    _check(isinstance(positive, str) and positive.strip() and '\0' not in positive)
    if len(positive) > MAX_EXPORT_CHARS:
        raise ValueError(f'BridgeShare: 提示词超过 {MAX_EXPORT_CHARS:,} 字符。')
    image, tags, _, pixels = _image(raw, False)
    obj = dict(prompt=tags.get('prompt'), workflow=tags.get('workflow'), pixels=pixels)
    _validate(obj)
    structured = is_json_prompt(positive)
    obj['prompt_text' if structured else 'positive'] = positive
    obj['ihdr'] = raw[16:29].hex()
    _review(obj)
    body = _dump(obj).encode()
    _check(len(body) <= MAX_BODY)
    header = (JSON_FORMAT if structured else FORMAT) + WRITE_KEY + os.urandom(12)
    packed = header + _crypt(zlib.compress(body, 9), header, raw[16:29], positive)
    _check(len(packed) <= MAX_PACKED)
    prefix = _JSON_PREFIX if structured else _PREFIX
    image[33:33] = _chunk(b'iTXt', prefix + positive.encode()) + _chunk(CHUNK, packed)
    _check(len(image) <= MAX_FILE)
    return bytes(image)


def encode(raw: bytes, positive: str) -> bytes:
    """Create a separate community PNG; source bytes are never changed."""
    return _checked(_encode, raw, positive)
