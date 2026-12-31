"""登记本机渲染的 PNG 原件，不创建提示词或画风记录。"""
import base64
import binascii
import hashlib
import struct

from . import inspect_media, metadata, resources
from .errors import CliError


def register(payload):
    if not isinstance(payload, dict) or set(payload) != {'scope', 'image_b64'}:
        raise CliError('bad_param', '请提供资源库范围和一张 PNG。')
    index = resources.open_index()
    resources._check_scope(index, payload)
    encoded = payload['image_b64']
    if not isinstance(encoded, str) or len(encoded) > 4 * ((inspect_media._MAX_BYTES + 2) // 3):
        raise CliError('bad_param', '图片超过 8 MiB。')
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise CliError('bad_param', 'PNG 编码无效。') from None
    if metadata.sniff_ext(raw) != 'png':
        raise CliError('bad_param', '请提供 PNG 图片。')
    with inspect_media._IMAGE_LOCK:
        try:
            checked = inspect_media.validate_image_bytes(raw)
        except (struct.error, ValueError, OverflowError):
            raise CliError('bad_param', 'PNG 文件结构无效。') from None
        size = metadata._image_size(checked)
        if not all(16 <= side <= 4096 for side in size):
            raise CliError('bad_param', '请提供边长 16 至 4096 像素的纯 PNG。')
        # Canvas may include colour and pixel-density chunks. Keep the exact bytes sent to ComfyUI.
        offset = 8
        while offset < len(raw):
            length, kind = struct.unpack_from('>I4s', raw, offset)
            if kind not in (b'IHDR', b'PLTE', b'tRNS', b'IDAT', b'IEND', b'pHYs', b'gAMA', b'cHRM', b'sRGB'):
                raise CliError('bad_param', '仅接受不含附加内容的画布 PNG。')
            offset += 12 + length
        try:
            preview = inspect_media._preview(checked, 'png', size)
        except (OSError, SyntaxError, ValueError):
            raise CliError('bad_param', '无法解码 PNG 图片。') from None
    saved = index.import_image(raw, preview=base64.b64decode(preview),
                               expected_version=hashlib.sha256(raw).hexdigest())
    return dict(scope=resources.index_scope(index.database), resource_id=saved['resource_id'],
                version=saved['version'])
