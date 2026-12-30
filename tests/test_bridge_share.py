"""Offline, synthetic BridgeShare fixtures. No private images or accounts."""
import hashlib
import io
import json
from pathlib import Path
import sys
import unittest
import zlib

from PIL import Image, PngImagePlugin

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'py'))
from agentbridge import bridge_share as bs

TEXT = '雨の庭 · daisies 🌼'
GRAPH = {'1': {'class_type': 'CLIPTextEncode', 'inputs': {'text': TEXT}},
         '2': {'class_type': 'LoraLoader', 'inputs': {'lora_name': 'test.safetensors',
                                                       'strength_model': 0.4, 'strength_clip': 0.2}}}
UI = {'nodes': [{'id': 1, 'type': 'CLIPTextEncode'}], 'links': []}


def original(mode='RGB', graph=GRAPH, workflow=UI):
    info = PngImagePlugin.PngInfo()
    info.add_text('prompt', json.dumps(graph), zip=True)
    if workflow is not None:
        info.add_itxt('workflow', json.dumps(workflow))
    info.add_text('Comment', 'unrelated information')
    out = io.BytesIO()
    Image.new(mode, (12, 10), 'blue').save(out, format='PNG', pnginfo=info)
    return out.getvalue()


def replace(raw, kind, transform):
    return bs.PNG + b''.join(transform(value) if k == kind else block
                              for k, value, block in bs._chunks(raw))


class CommunityPNG(unittest.TestCase):
    def test_copies_match(self):
        standalone = ROOT / 'companions' / 'ComfyUI-Image-Meta-Inspector' / 'bridge_share.py'
        self.assertEqual(Path(bs.__file__).read_text('utf8'), standalone.read_text('utf8'))

    def test_json_neutral_wire_label_and_integrity(self):
        for text in ('{"summary":{"caption":"花  园"},"items":[],"negative":"fog"}',
                     '[{"bbox":[0,0,3,4],"caption":"rose"}]'):
            out = bs.encode(original(), text)
            with Image.open(io.BytesIO(out)) as img:
                self.assertEqual(img.info, {'Prompt': text})
            self.assertEqual(bs.version(out), 'BS04')
            self.assertEqual(bs.decode(out)['prompt'], GRAPH)
            with self.assertRaises(ValueError):
                bs.decode(replace(out, b'iTXt', lambda _: bs._chunk(b'iTXt', bs._PREFIX + text.encode())))
        self.assertEqual(bs.version(bs.encode(original(), '[soft light]')), 'BS03')

    def test_review_serialized_widget_settings_and_public_json(self):
        config = json.dumps([{'settings': json.dumps({'api_key': 'synthetic'})}])
        for text in (config, json.dumps(config), r'{"pass\u0077ord":"synthetic"}',
                     '{"token":"synthetic","token":""}'):
            with self.subTest(text=text):
                for data, public in ((original(workflow=dict(UI, extra=text)), TEXT),
                                     (original(graph={'1': {'class_type': 'Widget', 'inputs': {'data': text}}}), TEXT),
                                     (original(), text)):
                    with self.assertRaises(ValueError):
                        bs.encode(data, public)
        safe = json.dumps({'caption': '[soft light]', 'api_key': '', 'items': []})
        raw = bs.encode(original(workflow=dict(UI, extra=safe)), safe)
        self.assertEqual(bs.decode(raw)['workflow']['extra'], safe)
        self.assertEqual(bs.as_tags(raw, {})['Positive Prompt'], safe)
        for _ in range(9):
            safe = json.dumps(safe)
        with self.assertRaises(ValueError):
            bs.encode(original(workflow=dict(UI, extra=safe)), TEXT)

    def test_roundtrip_and_public_fields(self):
        for mode in ('RGB', 'RGBA'):
            for workflow in (None, UI):
                src = original(mode, workflow=workflow)
                out = bs.encode(src, TEXT)
                with Image.open(io.BytesIO(src)) as a, Image.open(io.BytesIO(out)) as b:
                    self.assertEqual((a.mode, a.size, a.tobytes()), (b.mode, b.size, b.tobytes()))
                    self.assertEqual(b.info, {'Positive Prompt': TEXT})
                data = bs.decode(out)
                self.assertEqual(data['prompt'], GRAPH)
                self.assertEqual(data['workflow'], workflow)
                tags = bs.as_tags(out, {'parameters': 'bogus'})
                self.assertNotIn('parameters', tags)
                self.assertEqual(json.loads(tags['prompt']), GRAPH)
                self.assertEqual('workflow' in tags, workflow is not None)
                self.assertEqual(tags['Positive Prompt'], TEXT)
                with self.assertRaises(ValueError):
                    bs.encode(out, TEXT)

    def test_export_limits_and_source_text(self):
        src = original()
        for kind in (b'tEXt', b'zTXt'):
            graph = {'1': {'class_type': 'CLIPTextEncode', 'inputs': {'text': 'café'}}}
            text = json.dumps(graph, ensure_ascii=False).encode('latin-1')
            payload = text if kind == b'tEXt' else b'\0' + zlib.compress(text)
            raw = replace(src, b'zTXt', lambda _: bs._chunk(kind, b'prompt\0' + payload))
            self.assertEqual(bs.decode(bs.encode(raw, 'café'))['prompt'], graph)
        text = '花' * 999_999 + '🌟'
        self.assertEqual(bs.as_tags(bs.encode(src, text), {})[bs.PUBLIC], text)
        with self.assertRaises(ValueError):
            bs.encode(src, '花' * 1_000_001)
        with self.assertRaises(ValueError):
            bs.encode(src[:33] + bs._chunk(b'gAMA', (60000).to_bytes(4, 'big')) + src[33:], TEXT)
        out = bs.encode(src, TEXT)
        block = next(b for k, _, b in bs._chunks(out) if k == bs.CHUNK)
        stripped = replace(out, bs.CHUNK, lambda _: b'')
        with self.assertRaises(ValueError):
            bs.decode(stripped[:-12] + block + stripped[-12:])

    def test_bs03_interoperability_and_rotation(self):
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        src = original()
        first, second = bs.encode(src, TEXT), bs.encode(src, TEXT)
        self.assertIsNone(bs.version(src))
        self.assertEqual(bs.version(first), 'BS03')
        def envelope(raw):
            return next(v for k, v, _ in bs._chunks(raw) if k == bs.CHUNK)
        payload = envelope(first)
        self.assertEqual(payload[:12], b'BS03BSKEY001')
        self.assertNotEqual(payload[12:24], envelope(second)[12:24])
        key = bs.REPOSITORY_KEYS[b'BSKEY001']
        aad = payload[:24] + first[16:29] + TEXT.encode()
        body = zlib.decompress(AESGCM(key).decrypt(payload[12:24], payload[24:], aad))
        self.assertEqual(json.loads(body)['prompt'], GRAPH)
        legacy = b'BS02' + hashlib.sha256(body).digest() + zlib.compress(body)
        old = replace(first, bs.CHUNK, lambda _: bs._chunk(bs.CHUNK, legacy))
        self.assertEqual(bs.version(old), 'BS02')
        self.assertEqual(bs.decode(old), bs.decode(first))
        for offset in (4, 12, 24, len(payload) - 1):
            changed = bytearray(payload)
            changed[offset] ^= 1
            with self.assertRaises(ValueError):
                bs.version(replace(first, bs.CHUNK, lambda _: bs._chunk(bs.CHUNK, bytes(changed))))

    def test_legacy_rgb(self):
        img = Image.new('RGB', (12, 10), 'blue')
        data = json.dumps(dict(pixels=hashlib.sha256(img.tobytes()).hexdigest(),
                               prompt=GRAPH, workflow=UI)).encode()
        meta = PngImagePlugin.PngInfo()
        meta.add_itxt('Positive Prompt', TEXT)
        meta.add(b'brSg', b'BS01' + hashlib.sha256(data).digest() + zlib.compress(data))
        f = io.BytesIO()
        img.save(f, format='PNG', pnginfo=meta)
        self.assertEqual(bs.decode(f.getvalue())['prompt'], GRAPH)

    def test_unrelated_images_are_untouched(self):
        tags = {'foo': 'brSg'}
        for raw in (b'GIF89a', original(), original(workflow={'nodes': [], 'title': 'brSg'})):
            self.assertIsNone(bs.decode(raw))
            self.assertIs(bs.as_tags(raw, tags), tags)

    def test_bad_envelopes(self):
        raw = bs.encode(original(), TEXT)
        for change in (lambda b: b'BS99' + b[4:], lambda b: b[:-1], lambda b: b + b'junk',
                       lambda b: b[:4] + bytes(32) + b[36:],
                       lambda b: b[:36] + zlib.compress(bytes(bs.MAX_BODY + 1))):
            with self.assertRaises(ValueError):
                bs.decode(replace(raw, bs.CHUNK, lambda b: bs._chunk(bs.CHUNK, change(b))))
        for altered in (raw[:-3], raw + b'extra',
                        replace(raw, bs.CHUNK, lambda b: bs._chunk(bs.CHUNK, b) * 2),
                        replace(raw, b'iTXt', lambda b: bs._chunk(b'iTXt', b + b'!')),
                        replace(raw, b'IDAT', lambda b: bs._chunk(b'IDAT', zlib.compress(bytes(370))))):
            with self.assertRaises(ValueError):
                bs.decode(altered)

    def test_reject_private_content(self):
        for item in ({'apiKey': 'dummy'}, {'note': 'https://example.org'},
                     {'path': 'X:' + chr(92) + 'local'}, {'hidden': ['Bearer dummy']}):
            with self.assertRaises(ValueError):
                bs.encode(original(workflow={**UI, 'extra': item}), TEXT)

    def test_invalid_sources(self):
        for raw in (original('P'), original(graph={}), original(workflow={'nodes': 'bad'}),
                    original(graph={'1': {'class_type': 'Text', 'inputs': [1]}})):
            with self.assertRaises(ValueError):
                bs.encode(raw, TEXT)
        for text in ('', '  ', 'bad\x00text'):
            with self.assertRaises(ValueError):
                bs.encode(original(), text)


if __name__ == '__main__':
    unittest.main()
