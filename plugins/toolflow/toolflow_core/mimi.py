"""MOSS / K2 双路画布，只编译当前分支与选中的管理器。"""
import json
import re
import secrets

from agentbridge import registry
from agentbridge.output import CliError
from .controls import MANAGER, control, literal, require
from .uiconvert import _manager_widgets

STAGES = {'m': ['双采', 'MOSS 单采'], 'k': ['双采', 'K2 单采']}
SIDES = {'m': 'MOSS', 'k': 'K2'}
BUSES = ['分侧', '只用 A', '只用 B', '全关']
SOURCES = ['A', 'B', '底模']
SPEEDS = ['关闭', '低', '中低', '中', '高']
SAVE_GATES = {54: 553, 302: 552, 559: 560, 567: 568}
FINAL_SAVES = {277: 54, 556: 559, 564: 567}
LAYERS = {439: 'MOSS 加速', 469: '清晰度', 423: '旧基础', 445: 'MOSS 光影',
          440: 'MOSS 基础', 441: 'K2 光影', 424: 'K2 基础'}
LABELS = dict(seed='种子', noise_seed='噪声种子', cfg='CFG', steps='步数', sampler_name='采样器',
              scheduler='调度器', denoise='降噪', start_at_step='起始步', end_at_step='结束步',
              batch_size='批量', aspect_ratio='比例', megapixels='百万像素', multiple='尺寸倍数',
              unet_name='扩散模型', weight_dtype='权重精度', clip_name='文本编码器', type='CLIP 类型',
              device='设备', vae_name='VAE', lut_file='LUT', gamma_correction='伽马校正',
              clip_values='裁剪数值', strength='强度', scale='倍率', scale_by='倍率', model_format='模型格式',
              half_precision='半精度', upscale_method='放大算法', shift='Shift', spectrum='Spectrum',
              compile='编译', flex_window='弹性窗口', uncond_skip_layers='无条件跳层', width='宽度', height='高度',
              start_percent='开始比例', end_percent='结束比例', double_layers='双流层', single_layers='单流层',
              warmup_steps='预热步数', detail_guard_steps='细节保护步数', tail_actual_steps='尾部实算步数',
              post_guard_horizon_cap='保护后预测上限', window_size='窗口大小', cache_device='缓存设备',
              error_tolerance='容许误差', debug='调试', warn_unverified_sampler='未验证采样器警告',
              add_noise='添加噪声', return_with_leftover_noise='保留剩余噪声')


def matches(ui):
    types = {n['id']: n['type'] for n in ui.get('nodes', [])}
    return (types.get(481) == types.get(479) == MANAGER and types.get(19) == 'ResolutionSelector'
            and types.get(618) == types.get(667) == 'easy anythingIndexSwitch')


def _library(ui):
    slots = {}
    selected = {bank: '' for bank in ('MA', 'MB', 'KA', 'KB')}
    for scope in [ui, *ui['definitions']['subgraphs']]:
        for node in scope['nodes']:
            if node['type'] != MANAGER:
                continue
            nid = node['id']
            if scope is ui and nid in LAYERS:
                bank, key, name = 'layer', str(nid), LAYERS[nid]
            else:
                cx, cy = [node['pos'][i] + node['size'][i] / 2 for i in range(2)]
                groups = []
                for group in scope['groups']:
                    x, y, w, h = group['bounding']
                    match = re.match(r'^([MK][AB]) *([0-9]+)(?: |$)', group['title'])
                    if match and x <= cx <= x + w and y <= cy <= y + h:
                        groups.append((match, group['title']))
                require(len(groups) == 1, f'无法唯一定位画风管理器 #{nid}')
                match, name = groups[0]
                bank = match[1]
                key = bank + match[2]
                if node.get('mode', 0) == 0:
                    require(not selected[bank], f'{bank} 启用了多个互斥画风，请核对画布')
                    selected[bank] = key
            require(key not in slots, f'重复的画风编号 {key}')
            widgets = _manager_widgets(node)
            if isinstance(widgets, dict):
                text, rows = widgets.get('text'), widgets.get('loras')
            else:
                require(isinstance(widgets, list) and len(widgets) in (2, 3), f'无法识别管理器 #{nid}')
                text, rows = widgets[-2:]
            require(isinstance(text, str) and isinstance(rows, list)
                    and all(isinstance(row, dict) and isinstance(row.get('name'), str) for row in rows),
                    f'无法识别管理器 #{nid}')
            slots[key] = dict(bank=bank, name=name, rows=rows, text=text, node=nid)
    return slots, selected


def _check_wiring(ui, nodes, dual, single, flux, shift, luts):
    links = {}
    for _, src, out, dst, port, *_ in ui['links']:
        links.setdefault(dst, []).append((port, src, out))

    def check(nid, cls, *expected):
        actual = [(src, out) for _, src, out in sorted(links.get(nid, []))]
        wanted = [item if isinstance(item, tuple) else (item, 0) for item in expected]
        require(nodes[nid]['type'] == cls and actual == wanted, f'节点 #{nid} 类型或接线已变化，请更新适配器')

    check(22, 'EmptyLatentImage', 19, (19, 1))
    check(77, 'VAEEncode', 83, 271)
    check(83, 'PreviewImage', 23)
    check(434, 'SesquiLatentUpscale', 77)
    check(435, 'LatentUpscaleBy', 434)
    check(shift, 'PrimitiveFloat')
    check(flux, 'ModelSamplingFlux', 667, shift, shift)
    check(276, 'KSamplerAdvanced', flux, 292, 474, 435)
    check(563, 'KSampler', 667, 292, 474, 22)
    check(450, 'SkipLayerGuidanceDiTSimple', 618)
    if 691 in nodes:
        check(691, 'SkipLayerGuidanceDiTSimple', 618)
    first, only = 450, 691 if 691 in nodes else 618
    if 720 in nodes:
        for nid in range(720, 728, 2):
            check(nid, 'SpectrumMOSSImageAdaptive', first)
            check(nid + 1, 'SpectrumMOSSImageAdaptive', only)
            first, only = nid, nid + 1
    sampler = 'KSampler' if 691 in nodes else 'MossSpectrumKSampler'
    check(dual, sampler, first, 291, 475, 22)
    check(single, sampler, only, 291, 475, 22)
    for dec, sample, vae in [(23, dual, 27), (556, single, 27), (277, 276, 271), (564, 563, 271)]:
        check(dec, 'VAEDecode', sample, vae)
        if dec != 23:
            check(luts[dec], 'ImageApplyLUT+', dec)
    for dest, flag, image in [(54, 549, luts[277]), (302, 550, 83),
                              (559, 547, luts[556]), (567, 548, luts[564])]:
        gate = SAVE_GATES[dest]
        check(dest, 'SaveImage', gate)
        check(gate, 'easy blocker', image, flag)
    for nid, src in [(439, 28), (469, 439), (423, 469)]:
        check(nid, MANAGER, src)
    check(481, MANAGER, 423, 29)
    check(479, MANAGER, 269, 270)
    for nid, src in [(445, 481), (440, 445), (441, 479), (424, 441)]:
        check(nid, MANAGER, src, (src, 1))
    check(290, 'JoinStringMulti', 293, 620, 76)
    check(473, 'JoinStringMulti', 293, 669, 76)


def _recorders(nodes, links, luts, notes):
    # Only the checked IMAGE paths survive branch compilation. The actual sampler
    # MODEL inputs provide the stage anchors after Manager slots have been rebuilt.
    sources = {dst: src for _, src, output, dst, port, *_ in links if output == port == 0}
    images = {23, 83, *FINAL_SAVES, *SAVE_GATES.values()}
    images.update(luts[dec] for dec in FINAL_SAVES)
    recorders = []
    for nid, node in nodes.items():
        if node['type'] != 'BridgeStudioStyleRecorder' or node.get('mode', 0) != 0:
            continue
        widgets = node.get('widgets_values')
        wired_options = any(i.get('link') is not None and i.get('name') not in ('images', 'moss_model', 'k2_model')
                            for i in node.get('inputs', []))
        if (sources.get(nid) not in images or wired_options or not isinstance(widgets, list) or len(widgets) < 4
                or widgets[0] != 'auto' or type(widgets[1]) is not bool
                or not all(isinstance(v, str) for v in widgets[2:4])):
            notes.append(f'画风记录 #{nid} 已跳过。MIMI 专属控制台只支持直接分接解码、调色或保存门的 auto 模式。'
                         '有序 STRING、自定义支路或外接控件请在 ComfyUI 原画布运行。')
            continue
        recorders.append((nid, sources[nid], dict(mode='auto', save_png=widgets[1],
                                                 filename_prefix=widgets[2], fixed_names=widgets[3])))
    return recorders


def describe(ui, client):
    nodes = {n['id']: n for n in ui['nodes']}
    require(len(ui['definitions']['subgraphs']) == 4, '画风库子图已变化，请核对画布')
    slots, selected = _library(ui)
    sources = {(l[3], l[4]): l[1] for l in ui['links']}
    luts = {dec: sources[SAVE_GATES[save], 0] for dec, save in FINAL_SAVES.items()}
    flux = sources[276, 0]
    shift = sources[flux, 1]
    dual, single = sources[23, 0], sources[556, 0]
    _check_wiring(ui, nodes, dual, single, flux, shift, luts)
    classes = {n['type'] for n in nodes.values() if any(i.get('widget') for i in n.get('inputs', []))}
    info = client.object_info_for(sorted(classes)) if client.alive() else {}
    fields = []

    def active(nid):
        return nodes[nid].get('mode', 0) == 0

    def choice(ids, names):
        selected = [nodes[n]['widgets_values'][0] for n in ids if active(n)]
        require(len(selected) == 1 and 0 <= selected[0] < len(names), '请为总控和每侧各启用一个选项')
        return names[selected[0]]

    def add(key, label, group, value, **kw):
        fields.append(control(key, label, group, value, **kw))

    def widgets(nid, group, when=None, *, label=None, advanced=True, skip=()):
        node = nodes[nid]
        start = len(fields)
        values = iter(node['widgets_values'])
        for item in node['inputs']:
            if not item.get('widget'):
                continue
            name = item['name']
            if name == 'preview':
                continue
            value = next(values)
            key = f'{nid}.{name}'
            if name in skip:
                continue
            f = literal(info, node['type'], name, value, key, label or LABELS.get(name, name), group,
                        when=when, node=str(nid), advanced=advanced)
            if node['type'] == 'PrimitiveStringMultiline':
                f['type'] = 'textarea'
            fields.append(f)
            if name in ('seed', 'noise_seed'):
                add(key + '.action', '种子策略', group, next(values), when=when, advanced=advanced,
                    options=['fixed', 'randomize', 'increment', 'decrement'])
        return fields[start:]

    require(sum(active(n) for n in (dual, single, 563)) == 1 and active(dual) == active(276),
            '双采和单采开关不一致，请核对画布')
    mode = '双采' if active(dual) else ('MOSS 单采' if active(single) else 'K2 单采')
    add('mode', '采样模式', '总控', mode, options=['双采', 'MOSS 单采', 'K2 单采'])
    add('bus', '画风总控', '总控', choice(range(671, 675), BUSES), options=BUSES)
    if 720 in nodes:
        speeds = [i for i in range(1, 5) if active(718 + i*2)]
        require(len(speeds) <= 1 and all(active(n) == active(n+1) for n in range(720, 728, 2)),
                'SP 档位冲突，请为两路采样选择同一档')
        speed = speeds[0] if speeds else 0
        add('speed', 'SP 档位', '总控', SPEEDS[speed], options=SPEEDS, when={'mode': STAGES['m']})
    for side, first in [('m', 575), ('k', 622)]:
        name = SIDES[side]
        add(side, name + ' 来源', '画风库', choice(range(first, first+3), SOURCES), options=SOURCES,
            when={'mode': STAGES[side], 'bus': ['分侧']})
        for bank in ('A', 'B'):
            key = side.upper() + bank
            add(key, name + ' · ' + bank, '画风库', selected[key], kind='slot', bank=key, stage=name.lower(),
                when={'mode': STAGES[side], side + '_source': [bank]})
    main_fields = widgets(76, '提示词', label='主提示词', advanced=False)
    resolution = widgets(19, '画面', advanced=False)
    widgets(22, '画面', advanced=False, skip=('width', 'height'))
    widgets(293, '提示词与触发词', label='质量前缀')
    for nid, title in [(305, '手动触发词'), (467, '清晰度触发词')]:
        when = {'mode': STAGES['m'], 'm_source': ['A']} if nid == 467 else {}
        add(f'on{nid}', title, '提示词与触发词', active(nid), advanced=True, when=when)
        widgets(nid, '提示词与触发词', {**when, f'on{nid}': [True]}, label=title)
    for side, base, neg, zero in [('m', 27, 26, 475), ('k', 269, 454, 474)]:
        name = SIDES[side]
        when = {'mode': STAGES[side]}
        add(f'on{zero}', name + ' 负向置零', '负向提示词', active(zero), when=when, advanced=True)
        widgets(neg, '负向提示词', {**when, f'on{zero}': [False]}, label=name + ' 负向')
        for nid in range(base, base+3):
            widgets(nid, name + ' 模型', when)
    for nid, title in LAYERS.items():
        side = 'k' if nid in (441, 424) else 'm'
        when = {'mode': STAGES[side], side + '_source': ['A']}
        add(f'on{nid}', title, 'A 库叠加', active(nid), advanced=True, when=when)
        add(str(nid), title, 'A 库叠加', str(nid), kind='slot', bank='layer', stage=SIDES[side].lower(), advanced=True,
            when={**when, f'on{nid}': [True]})
    for nid, name, branch in [(dual, 'MOSS 首采', '双采'), (276, 'K2 二采', '双采'),
                              (single, 'MOSS 单采', 'MOSS 单采'), (563, 'K2 单采', 'K2 单采')]:
        widgets(nid, name + '参数', {'mode': [branch]})
    for nid, branch in [(450, '双采'), (691, 'MOSS 单采')]:
        if nid in nodes:
            group = branch + ' · 跳层引导'
            add(f'on{nid}', '启用跳层引导', group, nodes[nid]['mode'] != 4, advanced=True, when={'mode': [branch]})
            widgets(nid, group, {'mode': [branch], f'on{nid}': [True]})
    if 720 in nodes:
        for nid in range(720, 728):
            speed = SPEEDS[(nid-720)//2+1]
            widgets(nid, 'Spectrum · ' + speed, {'speed': [speed], 'mode': ['MOSS 单采' if nid % 2 else '双采']})
    both = {'mode': ['双采']}
    widgets(shift, '二采偏移', both, label='Shift（同步上限与基准）')
    widgets(flux, '二采偏移', both, skip=('max_shift', 'base_shift'))
    for nid, label in [(434, 'Sesqui'), (435, '常规')]:
        add(f'on{nid}', label + ' 放大', '潜空间放大', active(nid), advanced=True, when=both)
        widgets(nid, '潜空间放大', {**both, f'on{nid}': [True]})
    for dec, branch in [(277, '双采'), (556, 'MOSS 单采'), (564, 'K2 单采')]:
        nid = luts[dec]
        add(f'on{nid}', '启用 LUT', '调色', nodes[nid]['mode'] != 4, advanced=True, when={'mode': [branch]})
        widgets(nid, '调色', {'mode': [branch], f'on{nid}': [True]})
    for gate, dest, branch, label in [(547, 559, 'MOSS 单采', 'MOSS'), (548, 567, 'K2 单采', 'K2'),
                                      (549, 54, '双采', '成片'), (550, 302, '双采', '首采')]:
        add(f'save{dest}', '保存' + label, '保存与对比', nodes[gate]['widgets_values'][0],
            advanced=True, when={'mode': [branch]})
        widgets(dest, '保存与对比', {'mode': [branch], f'save{dest}': [True]}, label=label + ' 文件名前缀')
    add('compare', '预览调色前的图像', '保存与对比', True, advanced=True)
    if nodes.get(428, {}).get('type') == 'MOSS_Layout_Editor':
        group = 'MOSS 构图'
        add('use_layout', '以布局替代 MOSS 主提示词和画幅', group, False,
            when={'mode': STAGES['m']})
        add('layout_json', '粘贴构图预演的 MOSS JSON，或填写原节点布局', group,
            (nodes[428].get('widgets_values') or [''])[0], kind='textarea', advanced=True,
            when={'mode': STAGES['m'], 'use_layout': [True]})
    notes = [n['widgets_values'][0] for n in nodes.values() if n['type'] == 'Note' and n.get('widgets_values')]
    recorders = _recorders(nodes, ui['links'], luts, notes)
    topology = [[n['id'], n['type'], [l[1] for l in ui['links'] if l[3] == n['id']]]
                for n in nodes.values() if n['type'] in classes]
    # These ports were verified by _check_wiring for this provider only.
    prompts = [dict(key=f['key'], node=f['node'], title=f['label']) for f in main_fields if f['input'] == 'value']
    ports = {f['input']: f['key'] for f in resolution}
    sizes = []
    if 'aspect_ratio' in ports and 'megapixels' in ports:
        sizes.append(dict(node=resolution[0]['node'], ratio=ports['aspect_ratio'], megapixels=ports['megapixels'],
                          multiple=ports.get('multiple')))
    layouts = []
    if any(f['key'] == 'layout_json' for f in fields):
        layouts.append(dict(kind='moss', key='layout_json', node='428'))
    tools = [dict(variant=None, images=[], layouts=layouts, prompts=prompts, sizes=sizes)]
    return dict(kind='mimi', fields=fields, slots=slots, notes=notes, topology=topology, input_tools=tools,
                nodes=nodes, luts=luts, shift=shift, flux=flux, dual=dual, single=single, recorders=recorders)


def source(values, side):
    bus = values['bus']
    return values[side] if bus == BUSES[0] else SOURCES[BUSES.index(bus) - 1]


def chain(values, side, library):
    bank = source(values, side)
    if bank == '底模':
        return []
    selected = side.upper() + bank
    if bank == 'B':
        return [selected]
    order = [439, 469, 423, 'MA', 445, 440] if side == 'm' else ['KA', 441, 424]
    key = values[selected]
    if library.get(key, {}).get('origin', key) != selected + '00':
        order.remove(selected)
        order.append(selected)
    return [str(n) for n in order if n == selected or values[f'on{n}']]


def _previz(data):
    """构图预演的复制按钮输出 canvas 和 yxyx 坐标，按景深从后往前转换。"""
    canvas = data.get('canvas')
    objects, boxes = data.get('objects'), data.get('layout_boxes', [])
    require(isinstance(canvas, dict) and isinstance(objects, list) and isinstance(boxes, list)
            and all(isinstance(obj, dict) for obj in objects + boxes), '无法读取构图预演内容')
    require(all(type(obj.get('depth_m', 0)) in (int, float) for obj in objects), '构图物体距离错误')
    ordered = [b for b in boxes if b.get('layer') == 'behind']
    ordered.extend(sorted(objects, key=lambda obj: obj.get('depth_m', 0), reverse=True))
    ordered.extend(b for b in boxes if b.get('layer') != 'behind')
    items = []
    for obj in ordered:
        box = obj.get('bbox_yxyx')
        require(isinstance(box, list) and len(box) == 4, '构图预演缺少边界框')
        y1, x1, y2, x2 = box
        label = 'character' if obj.get('kind') == 'mannequin' else 'object'
        item = dict(label=label, caption=obj.get('label'), bbox=[x1, y1, x2, y2])
        if obj.get('kind') in ('text_title', 'text_sub'):
            item.update(label='text', text=obj.get('text') or item['caption'])
        items.append(item)
    return dict(width=canvas.get('width'), height=canvas.get('height'), items=items)


def _layout_state(raw, fallback):
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise CliError('bad_param', f'构图 JSON 无法解析：{exc}') from exc
    require(isinstance(data, dict), '构图需要 JSON 对象')
    data = data.get('moss_draft_skeleton', data)
    if isinstance(data, dict) and 'canvas' in data:
        data = _previz(data)
    require(isinstance(data, dict) and data.get('bbox_coord_space', 'abs') == 'abs'
            and data.get('bbox_format', 'xyxy') == 'xyxy', '请使用绝对像素 xyxy 坐标')
    width, height = data.get('width'), data.get('height')
    require(all(type(v) is int and 0 < v <= 16384 and v % 16 == 0 for v in (width, height)),
            '构图宽高需要是 16 的正整数倍，最大 16384')
    require(type(data.get('version', 1)) is int and data.get('version', 1) == 1, '不支持的布局版本')
    require(type(data.get('strict_validation', True)) is bool, '布局校验开关需要布尔值')
    summary = data.get('summary')
    extra = data.get('summary_extra', {})
    if isinstance(summary, dict):
        require(isinstance(extra, dict), '构图扩展信息格式错误')
        extra = {**extra, **summary}
        summary = extra.pop('caption', '')
    summary = summary or fallback
    require(isinstance(summary, str) and summary.strip() and isinstance(extra, dict), '请填写构图描述或主提示词')
    items = data.get('items')
    require(isinstance(items, list) and items, '请至少添加一个布局元素')
    clean = []
    for i, item in enumerate(items, 1):
        require(isinstance(item, dict) and item.get('label') in ('character', 'object', 'text'),
                f'布局元素 {i} 类型错误')
        row = item.copy()
        row.pop('name', None)
        row.pop('depth_m', None)
        row['caption'] = item.get('caption') or item.get('name')
        require(isinstance(row['caption'], str) and row['caption'].strip(), f'请填写布局元素 {i} 描述')
        if row['label'] == 'text':
            require(isinstance(row.get('text'), str) and row['text'].strip(), f'请填写布局元素 {i} 文字')
        box = row.get('bbox')
        require(isinstance(box, list) and len(box) == 4 and all(type(v) in (int, float) for v in box)
                and 0 <= box[0] < box[2] <= width and 0 <= box[1] < box[3] <= height,
                f'布局元素 {i} 的 bbox 越界或为空')
        clean.append(row)
    return json.dumps({**data, 'version': 1, 'summary': summary, 'summary_extra': extra,
                       'items': clean, 'strict_validation': data.get('strict_validation', True)}, ensure_ascii=False)


def build(plan, values, library):
    graph = {}
    seeds = {}
    nodes = plan['nodes']
    widgets = {}
    for field in plan['fields']:
        if 'node' in field:
            widgets.setdefault(field['node'], {})[field['input']] = values[field['key']]

    def put(nid, cls=None, **inputs):
        key = str(nid)
        args = {**widgets.get(key, {}), **inputs}
        for name in ('seed', 'noise_seed'):
            if name not in args:
                continue
            field = key + '.' + name
            if values[field + '.action'] == 'randomize' or args[name] == -1:
                args[name] = secrets.randbits(50)
            require(0 <= args[name] < 2**64, '种子超出 64 位范围')
            seeds[field] = str(args[name])
        graph[key] = dict(class_type=cls or nodes[nid]['type'], inputs=args)
        return [key, 0]

    def join(nid, parts, delimiter):
        inputs = {f'string_{i}': value for i, value in enumerate(parts, 1)}
        return put(nid, 'JoinStringMulti', inputcount=max(2, len(parts)), delimiter=delimiter,
                   return_list=False, **inputs)

    def condition(side):
        is_m = side == 'm'
        model, clip = (put(28), put(29)) if is_m else (put(269), put(270))
        triggers = {}
        for key in chain(values, side, library):
            ident = values[key]
            if not ident:
                continue
            require(ident in library, '画风已删除，请重新选择')
            preset = library[ident]
            rows = preset['rows']
            manager = key if key.isdigit() else 'style_' + side
            model_only = key in ('439', '469', '423')
            inputs = {} if model_only else {'clip': clip}
            model = put(manager, MANAGER, model=model, loras={'__value__': rows},
                        text=preset.get('text', registry._loras_text(rows)), **inputs)
            if not model_only:
                clip = [manager, 1]
            order = int(key) if key.isdigit() else preset.get('node', manager)
            if not key.isdigit() and order in LAYERS:
                order = manager
            triggers[order] = [manager, 2]
        if is_m and source(values, side) == 'A' and values['on467']:
            triggers[467] = put(467)
        order = ([440, 445, 481, 490, 461, 482, 467, 460, 477, 368, 431, 439, 469, 423]
                 if is_m else [424, 441, 479])
        parts = [triggers[nid] for nid in dict.fromkeys([*order, *triggers]) if nid in triggers]
        prompt_parts = [put(293)]
        if parts:
            prompt_parts.append(join('trigger_' + side, parts, '') if len(parts) > 1 else parts[0])
        else:
            prompt_parts.append('')
        if values['on305']:
            prompt_parts.append(put(305))
        prompt_parts.append(layout if is_m and layout else put(76))
        join_id = 290 if is_m else 473
        positive = join(join_id, prompt_parts, nodes[join_id]['widgets_values'][1])
        pos = put(291 if is_m else 292, clip=clip, text=positive)
        neg = put(26 if is_m else 454, clip=clip)
        zero = 475 if is_m else 474
        if values[f'on{zero}']:
            neg = put(zero, conditioning=neg)
        return model, pos, neg

    anchors = {}

    def record(image, *sources):
        for nid, source_id, options in plan['recorders']:
            if source_id in sources:
                put(nid, images=image, **anchors, **options)

    def output(dec, image):
        save = FINAL_SAVES[dec]
        record(image, dec)
        lut = plan['luts'][dec]
        if values[f'on{lut}']:
            if values['compare']:
                put('before_lut', 'PreviewImage', images=image)
            image = put(lut, image=image)
        record(image, lut)
        if values[f'save{save}']:
            record(image, SAVE_GATES[save])
            put(save, images=image)
        else:
            put('result', 'PreviewImage', images=image)

    mode = values['mode']
    layout = None
    if values.get('use_layout') and mode in STAGES['m']:
        layout = put(428, layout_state=_layout_state(values['layout_json'], values['76.value']))
        latent = put(22, width=['428', 1], height=['428', 2])
    else:
        latent = put(22, width=put(19), height=['19', 1])
    dual = mode == '双采'
    if mode in STAGES['m']:
        model, pos, neg = condition('m')
        guide = 450 if dual else 691
        if values.get(f'on{guide}'):
            model = put(guide, model=model)
        speed = SPEEDS.index(values.get('speed', SPEEDS[0]))
        if speed:
            model = put(718 + speed*2 + int(not dual), model=model)
        sampler = plan['dual'] if dual else plan['single']
        anchors['moss_model'] = model
        samples = put(sampler, model=model, positive=pos, negative=neg, latent_image=latent)
        image = put(23 if dual else 556, samples=samples, vae=put(27))
        if not dual:
            output(556, image)
        else:
            record(image, 23, 83)
            if values['save302']:
                record(image, SAVE_GATES[302])
                put(302, images=image)
            else:
                put(83, images=image)
            latent = put(77, pixels=image, vae=put(271))
            if values['on434']:
                latent = put(434, latent=latent)
            if values['on435']:
                latent = put(435, samples=latent)
    if mode in STAGES['k']:
        model, pos, neg = condition('k')
        if dual:
            shift = put(plan['shift'])
            model = put(plan['flux'], model=model, max_shift=shift, base_shift=shift)
        anchors['k2_model'] = model
        samples = put(276 if dual else 563, model=model, positive=pos, negative=neg, latent_image=latent)
        dec = 277 if dual else 564
        output(dec, put(dec, samples=samples, vae=put(271)))
    return graph, seeds
