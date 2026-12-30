"""Follow image, latent and model links without scheduling any upstream nodes."""
from decimal import Decimal, InvalidOperation
import re

from comfy_execution.graph_utils import is_link

MANAGER = 'Lora Loader (LoraManager)'
TEXT_MANAGER = 'LoRA Text Loader (LoraManager)'
STRING_CONSTANTS = ('PrimitiveString', 'PrimitiveStringMultiline')
STAGES = ('moss', 'k2')
_NUMBER = r'[+-]?(?:[0-9]+(?:[.][0-9]*)?|[.][0-9]+)(?:[eE][+-]?[0-9]+)?'
_TAG = re.compile(rf'<lora:([^:<>]{{1,256}}):({_NUMBER})(?::({_NUMBER}))?>', re.I)
_MODEL_EXTENSION = re.compile(r'[.](safetensors|pt|bin|ckpt)$', re.I)


class Unresolved(ValueError):
    """Only static diagnostics may cross the node boundary."""


def number(value):
    try:
        weight = Decimal(str(value))
    except InvalidOperation:
        raise Unresolved('权重无效') from None
    if (not weight.is_finite() or weight.copy_abs() > 100
            or not -64 <= weight.as_tuple().exponent <= 64):
        raise Unresolved('权重超出范围')
    return format(weight, 'f')


def tag(name, model, clip=None):
    if (not isinstance(name, str) or not 1 <= len(name) <= 256 or name.strip() != name
            or not name.isprintable() or any(c in name for c in '<>:|`')
            or any(part in ('', '.', '..') for part in name.replace(chr(92), '/').split('/'))):
        raise Unresolved('LoRA 名称无效')
    suffix = '' if clip is None else ':' + number(clip)
    return f'<lora:{name}:{number(model)}{suffix}>'


def tags(text):
    if not isinstance(text, str) or len(text) > 65536:
        raise Unresolved('标签串无效或过长')
    result = []
    pos = 0
    for match in _TAG.finditer(text):
        if text[pos:match.start()].strip(' ,\t\r\n，'):
            raise Unresolved('只接受纯 LoRA 标签')
        result.append(tag(*match.groups()))
        pos = match.end()
    if text[pos:].strip():
        raise Unresolved('只接受纯 LoRA 标签')
    return result


def _restore_weight(block, index, strength, clip_strength):
    name, model, clip = _TAG.fullmatch(block[index]).groups()
    if clip is not None or float(model) != float(number(strength)):
        return
    diff = abs(float(model) - float(number(clip_strength)))
    if 0 < diff <= 0.001:
        block[index] = tag(name, model, clip_strength)


def _restore_clip(block, rows):
    # Manager suppresses differences <= .001. Match only the active widget suffix.
    # Any preceding entries come from the incoming stack.
    if isinstance(rows, dict):
        rows = rows.get('__value__')
    if not isinstance(rows, list):
        return
    active = [r for r in rows if isinstance(r, dict) and r.get('active')]
    if not active or len(active) > len(block):
        return
    for index, row in enumerate(active, -len(active)):
        name = _TAG.fullmatch(block[index])[1]
        original = str(row.get('name', '')).replace(chr(92), '/')
        if name.replace(chr(92), '/') not in (original, original.split('/')[-1]):
            continue
        if 'clipStrength' in row and 'strength' in row:
            _restore_weight(block, index, row['strength'], row['clipStrength'])


def _restore_text_clip(block, offset, syntax):
    # The Manager output is authoritative. Use a pure lora_syntax literal only to
    # recover tiny CLIP differences, after checking every name and model weight.
    try:
        supplied = tags(syntax)
    except Unresolved:
        # Mixed syntax can still load successfully. Keep the loader's own tags.
        return
    if len(supplied) != len(block) - offset:
        return
    rows = [_TAG.fullmatch(item).groups() for item in supplied]
    for index, (name, model, _) in enumerate(rows, offset):
        loaded = _TAG.fullmatch(block[index])
        if name != loaded[1] or float(model) != float(loaded[2]):
            return
    for index, (_, model, clip) in enumerate(rows, offset):
        if clip is not None:
            _restore_weight(block, index, model, clip)


def stage_hint(value):
    value = str(value).casefold()
    moss = 'moss' in value
    k2 = 'krea' in value or 'k2' in value
    if moss != k2:
        return 'moss' if moss else 'k2'
    return None


class Trace:
    def __init__(self, execution, node_id):
        self.execution = execution
        self.inputs = execution.dynprompt.get_node(node_id)['inputs']

    def read(self, link):
        if not is_link(link):
            return link
        cached = self.execution.output_cache.get_local(link[0])
        if cached is None or not cached.outputs or not 0 <= link[1] < len(cached.outputs):
            raise Unresolved('执行缓存不可用，请核对上游或切换缓存模式')
        values = cached.outputs[link[1]]
        if not isinstance(values, (list, tuple)) or len(values) != 1:
            raise Unresolved('多值分支无法逐图确认')
        return values[0]

    def walk(self, link, ports):
        seen = set()
        while is_link(link):
            node_id, slot = link
            if node_id in seen or len(seen) >= 2048:
                raise Unresolved('链路循环或过深')
            seen.add(node_id)
            node = self.execution.dynprompt.get_node(node_id)
            kind, inputs = node['class_type'], node['inputs']
            yield node_id, slot, node
            if kind == 'easy anythingIndexSwitch':
                index = self.read(inputs.get('index'))
                if type(index) is not int or not is_link(inputs.get(f'value{index}')):
                    raise Unresolved('开关索引无法确认')
                link = inputs[f'value{index}']
            elif kind == 'Any Switch (rgthree)':
                candidates = [v for key, v in inputs.items() if key.startswith('any_') and is_link(v)]
                if len(candidates) == 1:
                    link = candidates[0]
                else:
                    output = self.read(link)
                    matches = [v for v in candidates if self.read(v) is output and output is not None]
                    if len(matches) != 1:
                        raise Unresolved('互斥分支无法确认')
                    link = matches[0]
            elif 'switch' in kind.lower():
                raise Unresolved('开关类型未适配，无法确认选中分支')
            else:
                incoming = [inputs[k] for k in ports if is_link(inputs.get(k))]
                if len(incoming) > 1:
                    raise Unresolved('多条上游链路，请改用有序 STRING')
                link = incoming[0] if incoming else None

    def paths(self):
        # The sink sees the last sampler first. Replay earlier samplers first.
        paths = []
        ports = ('samples', 'latent_image', 'latent', 'image', 'images', 'pixels', 'anything', 'in')
        for _, _, node in self.walk(self.inputs['images'], ports):
            inputs = node['inputs']
            if 'latent_image' in inputs and ('model' in inputs or 'guider' in inputs):
                model = inputs.get('model', inputs.get('guider'))
                path = list(self.walk(model, ('model', 'anything', 'in')))
                if not path:
                    raise Unresolved('采样模型未连接')
                paths.append((node, path[::-1]))
        return paths[::-1]

    def stage(self, sampler, path):
        links = [[nid, slot] for nid, slot, _ in path]
        anchors = [side for side in STAGES if self.inputs.get(side + '_model') in links]
        if len(anchors) == 1:
            return anchors[0]
        if not anchors:
            hint = stage_hint((sampler.get('_meta') or {}).get('title', ''))
            if hint:
                return hint
            for _, _, node in path:
                for key in ('unet_name', 'ckpt_name'):
                    filename = node['inputs'].get(key)
                    if not isinstance(filename, str):
                        continue
                    hint = stage_hint(filename.replace(chr(92), '/').split('/')[-1])
                    if hint:
                        return hint
        raise Unresolved('阶段不明确，请连接 MOSS / K2 模型锚点')

    def loader(self, node_id, node):
        kind, inputs = node['class_type'], node['inputs']
        if kind in (MANAGER, TEXT_MANAGER):
            block = tags(self.read([node_id, 3]))
            # Manager consumes the incoming stack first. Only the weights are
            # needed here, never the paths carried in the stack's first column.
            stack = self.read(inputs.get('lora_stack'))
            if isinstance(stack, (list, tuple)) and len(stack) <= len(block):
                for index, row in enumerate(stack):
                    if isinstance(row, (list, tuple)) and len(row) == 3:
                        _restore_weight(block, index, row[1], row[2])
            if kind == MANAGER:
                _restore_clip(block, inputs.get('loras'))
            else:
                syntax = inputs.get('lora_syntax')
                if is_link(syntax):
                    source = self.execution.dynprompt.get_node(syntax[0])
                    if syntax[1] != 0 or source['class_type'] not in STRING_CONSTANTS:
                        return block
                    syntax = source['inputs'].get('value')
                if isinstance(syntax, str):
                    _restore_text_clip(block, len(stack) if isinstance(stack, (list, tuple)) else 0, syntax)
            return block
        if kind in ('LoraLoader', 'LoraLoaderModelOnly'):
            name = self.read(inputs['lora_name'])
            model = self.read(inputs['strength_model'])
            clip = 0 if kind == 'LoraLoaderModelOnly' else self.read(inputs.get('strength_clip'))
            if not model and not clip:
                return []
            if not isinstance(name, str):
                raise Unresolved('加载器没有提供文件名')
            stem = _MODEL_EXTENSION.sub('', name.replace(chr(92), '/'))
            return [tag(stem, model, clip)]
        if 'lora' in kind.lower() or 'lora_name' in inputs or 'loras' in inputs:
            raise Unresolved('存在未适配的加载器，请改用有序 STRING')
        return []

    def automatic(self):
        result = {side: [] for side in STAGES}
        recorded = set()
        paths = self.paths()
        if not paths:
            raise Unresolved('未找到采样链，请选择有序 STRING')
        for sampler, path in paths:
            side = self.stage(sampler, path)
            for nid, _, node in path:
                if (side, nid) not in recorded:
                    result[side].extend(self.loader(nid, node))
                    recorded.add((side, nid))
        return result

    def ordered_sources(self, link):
        # Inspect only known tag joins and selectors. Never schedule a string producer
        # or trust an arbitrary string left in the cache by another branch.
        pending = [link]
        visited = 0
        while pending:
            source = pending.pop()
            visited += 1
            if visited > 512:
                raise Unresolved('标签连接过多或存在循环')
            if not is_link(source):
                yield None, tags(source)
                continue
            nid, slot, node = list(self.walk(source, ()))[-1]
            kind, inputs = node['class_type'], node['inputs']
            if kind in (MANAGER, TEXT_MANAGER):
                if slot != 3:
                    raise Unresolved('请选择第 4 口 loaded_loras')
                yield nid, node
            elif slot != 0:
                raise Unresolved('请连接标签输出')
            elif kind in STRING_CONSTANTS:
                yield None, tags(inputs.get('value'))
            elif kind == 'StringConcatenate':
                pending.extend([inputs.get('string_b', ''), inputs.get('string_a', '')])
            elif kind == 'JoinStringMulti':
                count = inputs.get('inputcount')
                if type(count) is not int or not 1 <= count <= 128 or inputs.get('return_list'):
                    raise Unresolved('请使用固定数量的单串标签拼接')
                pending.extend(inputs.get(f'string_{i}', '') for i in range(count, 0, -1))
            else:
                raise Unresolved('请直连 loaded_loras 或纯标签 STRING 常量')

    def ordered(self, mode):
        paths = None
        result = {side: [] for side in STAGES}
        for side in STAGES:
            if mode != 'STRING' and mode != side.upper():
                continue
            selected = None
            anchor = self.inputs.get(side + '_model')
            if mode == 'STRING' and is_link(anchor):
                if paths is None:
                    paths = self.paths()
                if not paths:
                    raise Unresolved('无法确认模型锚点所在采样链')
                selected = set()
                for _, path in paths:
                    if any([nid, slot] == anchor for nid, slot, _ in path):
                        selected.update(nid for nid, _, _ in path)
                if not selected:
                    continue
            for port in PORTS[side]:
                link = self.inputs.get(port)
                if link is None:
                    continue
                for nid, source in self.ordered_sources(link):
                    if nid is None:
                        result[side].extend(source)
                        continue
                    if selected is None:
                        if paths is None:
                            paths = self.paths()
                        selected = {key for _, path in paths for key, _, _ in path}
                        if not selected:
                            raise Unresolved('无法确认加载器所在采样链')
                    if nid in selected:
                        result[side].extend(self.loader(nid, source))
        return result


PORTS = {side: [f'{side}_{i}' for i in range(1, 7)] for side in STAGES}


def _fixed_key(name):
    # Toolflow can resolve a Manager name to its filename on import.
    return _MODEL_EXTENSION.sub('', name.replace(chr(92), '/')).casefold()


def capture(execution, node_id, mode, fixed_names):
    trace = Trace(execution, node_id)
    blocks = trace.automatic() if mode == 'auto' else trace.ordered(mode)
    fixed = {_fixed_key(name.strip()) for name in fixed_names.splitlines() if name.strip()}
    recipe = {'v': 1}
    for side, block in blocks.items():
        if len(block) > 128:
            raise Unresolved('单段超过 128 项')
        recipe[side] = [{'tag': item, 'fixed': _fixed_key(item.split(':')[1]) in fixed} for item in block]
    return recipe
