"""Local, versioned projects. Private preferences are never part of project history."""
import copy
import json
import math
import re
import secrets
import sqlite3
import time
import zlib
from contextlib import contextmanager
from itertools import groupby

from agentbridge import MAX_PROMPT_CHARS
from agentbridge.output import CliError


def require(ok, message="请检查工坊参数", code="bad_param"):
    if not ok:
        raise CliError(code, message)


def uid():
    return secrets.token_hex(10)


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


def text(value, limit=32000, message='请检查工坊参数'):
    require(isinstance(value, str) and len(value) <= limit and '\0' not in value, message)
    return value


def ident(value):
    require(isinstance(value, str) and re.fullmatch(r'[a-zA-Z0-9_-]{1,64}', value))
    return value


def blank():
    page = dict(id=uid(), title="第 1 页", negative="", boxes=[], panels=[], sections=[
        dict(id=uid(), title=label, text="", locked=False) for label in ("主体", "环境", "镜头与光影")])
    return dict(series=[dict(id=uid(), title="未命名系列", pages=[page], notes="", style="", chats=[])],
                characters=[], skills=[], version=1)


def pages(doc):
    for series in doc['series']:
        for page in series['pages']:
            yield series, page


def find_page(doc, key):
    for series, page in pages(doc):
        if page['id'] == key:
            return series, page
    raise CliError("not_found", "页面不存在")


def validate_skill(item):
    text(item.get('description', ''), 1000, '技能适用场景最多 1000 字')
    triggers = text(item.get('triggers', ''), 256, '技能关键词最多 256 字')
    require(item.get('mode', 'manual') in ('off', 'manual', 'auto'), '请选择技能启用方式')
    require(item.get('mode') != 'auto' or re.search(r'[^\s,，、]', triggers), '请填写自动使用的关键词')
    body = item.get('text')
    require(isinstance(body, str) and '\0' not in body, '技能正文须为纯文本')
    total = len(body.encode())
    require(total <= 256 * 1024, '技能正文超过 256 KiB，请拆分为参考文件')
    refs = item.get('refs', {})
    require(isinstance(refs, dict) and len(refs) <= 32, '技能最多包含 32 个参考文件')
    for name, content in refs.items():
        require(re.fullmatch(r'[^/\\:\x00-\x1f<>"|?*]{1,180}\.(md|txt|json)', name, re.I),
                '参考文件仅支持 references 目录下的 MD、TXT 或 JSON 文本')
        require(isinstance(content, str) and '\0' not in content, '技能参考文件须为纯文本')
        size = len(content.encode())
        require(size <= 128 * 1024, '单个技能参考文件超过 128 KiB')
        total += size
    require(total <= 1024 * 1024, '技能及参考文件合计超过 1 MiB')


VARIANT_KEYS = ('hair', 'age', 'accessories', 'other')


def validate_variants(variants):
    require(isinstance(variants, dict), '请检查角色可变特征')
    for key, options in variants.items():
        require(key in VARIANT_KEYS and isinstance(options, list) and len(options) <= 200,
                '每类可变特征最多 200 项')
        for option in options:
            value = text(option, message='单项特征最多 32000 字')
            require(value.strip() and '\n' not in value and '\r' not in value, '每行填写一项特征')
        require(len(set(options)) == len(options), '同类特征有重复项')


def validate_tags(item):
    text(item.get('category', ''), 256)
    tags = item.get('tags', [])
    require(isinstance(tags, list) and len(tags) <= 100, '每条记录最多 100 个标签')
    for tag in tags:
        require(text(tag, 256).strip(), '标签不能为空')
    require(len(set(tags)) == len(tags), '标签重复')


def validate_look(look):
    require(isinstance(look, dict), '请检查服装选择')
    ident(look.get('setId'))
    require('scope' not in look or look['scope'] == 'shared', '请检查服装来源')
    for key in ('styleId', 'viewId', 'previewId'):
        if key in look:
            ident(look[key])
    for key in VARIANT_KEYS:
        if key in look:
            text(look[key])
    if 'expressionId' in look and look['expressionId'] != '':
        ident(look['expressionId'])


def validate_layer(layer, group):
    require(layer.get('mode', 'append') in ('inherit', 'append', 'replace'), '请选择提示词合并方式')
    for key in ('positive', 'negative', *VARIANT_KEYS):
        text(layer.get(key, ''))
    if 'expressionId' in layer and layer['expressionId'] != '':
        ident(layer['expressionId'])
    previews = set()
    for image in group(layer, 'previews', 200, named=False, optional=True):
        previews.add(image['id'])
        require(len({'ref', 'image', 'workRef'}.intersection(image)) == 1, '每张预览需要唯一来源')
        if 'workRef' in image:
            continue  # Verified together against the local ledger after validating the document.
        elif 'ref' in image:
            ref = image['ref']
            require(isinstance(ref, dict) and set(ref) == {'scope', 'resource_id', 'version'}, '请重新选择索引图片')
            for value in ref.values():
                require(text(value, 256).strip(), '预览引用不完整')
        else:
            validate_image(image['image'])
    return previews


def validate_wardrobe(actor, group, public_ids):
    require(type(actor.get('oc', False)) is bool, '请选择角色类型')
    validate_tags(actor)
    forms = actor.get('formIds', [])
    require(isinstance(forms, list) and len(forms) < 3000, '请检查关联形态')
    for ref in forms:
        require(ident(ref) != actor['id'], '不能关联角色自身')
    require(len(forms) == len(set(forms)), '关联形态重复')
    closet = actor.get('wardrobe', {})
    require(isinstance(closet, dict), '请检查角色衣柜')
    preset = closet.get('preset')
    if preset is not None:
        validate_look(preset)
        require('scope' not in preset, '默认展示需要本角色的专属套装')
    validate_sets(closet, group, preset)
    if 'sharedWardrobe' in actor:
        validate_shared_wardrobe(actor['sharedWardrobe'], group, public_ids)


def validate_shared_wardrobe(closet, group, public_ids):
    require(isinstance(closet, dict), '请检查角色的公共搭配')
    validate_sets(closet, group)
    links = closet.get('links', [])
    require(isinstance(links, list) and len(links) <= 3000, '请检查公共款关联')
    linked = set()
    for link in links:
        require(isinstance(link, dict) and set(link) <= {'setId', 'override'}, '请检查公共款关联')
        key = ident(link.get('setId'))
        require(key in public_ids, '公共款不存在，请先解除关联再删除')
        require(key not in linked, '此角色已关联该公共款')
        linked.add(key)
        if 'override' in link:
            override = link['override']
            allowed = {'mode', 'positive', 'negative', 'expressionId', *VARIANT_KEYS}
            require(isinstance(override, dict) and set(override) <= allowed and set(override) - {'mode'},
                    '请选择要覆盖的服装词或外观')
            require(override.get('mode', 'append') in ('append', 'replace'), '请选择局部提示词合并方式')
            validate_layer(override, group)


def validate_sets(closet, group, preset=None):
    found = False
    for outfit in group(closet, 'sets', 3000, optional=True):
        require(outfit['title'].strip(), '请填写套装名称')
        validate_tags(outfit)
        text(outfit.get('legacy', ''), 256)
        images = validate_layer(outfit, group)
        views = {}
        for view in group(outfit, 'views', 200, optional=True):
            require(view['title'].strip(), '请填写视角名称')
            views[view['id']] = validate_layer(view, group)
        styles = {}
        for style in group(outfit, 'styles', 500, optional=True):
            require(style['title'].strip(), '请填写变种名称')
            text(style.get('legacy', ''), 256)
            validate_tags(style)
            cover = validate_layer(style, group)
            overrides = {}
            rows = style.get('views', [])
            require(isinstance(rows, list) and len(rows) <= len(views), '请检查变种视角')
            for row in rows:
                require(isinstance(row, dict))
                key = ident(row.get('viewId'))
                require(key in views and key not in overrides, '变种引用了无效或重复的视角')
                overrides[key] = validate_layer(row, group)
            styles[style['id']] = (cover, overrides)
        if preset and outfit['id'] == preset['setId']:
            found = True
            if 'styleId' in preset:
                require(preset['styleId'] in styles, '默认款式已移除')
                cover, overrides = styles[preset['styleId']]
                images.update(cover)
                images.update(overrides.get(preset.get('viewId'), ()))
            if 'viewId' in preset:
                require(preset['viewId'] in views, '默认视角已移除')
                images.update(views[preset['viewId']])
            require('previewId' not in preset or preset['previewId'] in images, '默认预览已移除')
    require(preset is None or found, '默认套装已移除')


def validate_image(image):
    require(isinstance(image, str) and len(image) < 1000000
            and re.fullmatch(r'data:image/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+', image),
            '请使用小于 100 万字符的 PNG、JPEG 或 WebP 预览')


def validate_character_loras(item):
    if 'loraLinks' not in item:
        return
    from agentbridge import models_ops
    from agentbridge.services.lora import LORA_EXTS, relative_lora

    links = item['loraLinks']
    require(isinstance(links, list) and len(links) <= 128, '每个角色最多关联 128 条 LoRA')
    seen = set()
    for link in links:
        require(isinstance(link, dict) and set(link) == {'name', 'strength', 'clipStrength'}, '请检查角色 LoRA')
        name = text(link['name'], 512)
        require(relative_lora(name) and name == name.strip() and name.lower().endswith(LORA_EXTS),
                '请从 LoRA 清单选择完整相对文件名')
        parts = models_ops._normalize_rel(name)
        require(all(not re.match(r'^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:[.]|$)', part, re.I)
                    for part in parts), 'LoRA 文件名无效')
        key = '/'.join(parts).lower()
        require(key not in seen, '请移除重复关联的 LoRA')
        seen.add(key)
        for field in ('strength', 'clipStrength'):
            value = link[field]
            require(type(value) in (int, float) and abs(value) < 2**53 and math.isfinite(value),
                    '请填写有效的模型和 CLIP 权重')


def validate_character_use(section):
    # 已插入的是正文快照。删除档案或表情后仍可读取、编辑和保存原稿。
    if 'expressionId' in section:
        ident(section['expressionId'])
        require('characterUse' not in section, '请检查段落的表情来源')
    if 'characterUse' in section:
        choice = section['characterUse']
        require(isinstance(choice, dict), '请检查段落的角色来源')
        ident(choice.get('id'))
        validate_character_loras(choice)
        if 'look' in choice:
            validate_look(choice['look'])
            text(choice.get('negative', ''), MAX_PROMPT_CHARS)
        if 'expressionId' in choice:
            ident(choice['expressionId'])
        for key in (*VARIANT_KEYS, 'clothes'):
            text(choice.get(key, ''))


def validate_default_choice(choice):
    require(isinstance(choice, dict) and type(choice.get('includeLoras')) is bool, '请检查角色默认搭配')
    if 'look' in choice:
        require(set(choice) == {'look', 'includeLoras'}, '请检查默认服装')
        validate_look(choice['look'])
        require(set(choice['look']) <= {'scope', 'setId', 'styleId', 'viewId', 'previewId', 'expressionId', *VARIANT_KEYS},
                '请检查默认服装选项')
    else:
        require(set(choice) <= {'includeLoras', 'expressionId', 'clothes', *VARIANT_KEYS}, '请检查默认特征')
        if 'expressionId' in choice:
            ident(choice['expressionId'])
        for key in (*VARIANT_KEYS, 'clothes'):
            text(choice.get(key, ''))


def validate_cast_templates(templates):
    titles = set()
    for template in templates:
        title = template['title'].strip().lower()
        require(title and title not in titles, '多人模板名称为空或重复')
        titles.add(title)
        rows = template.get('rows')
        require(isinstance(rows, list) and 2 <= len(rows) <= 50, '每个多人模板需要 2 至 50 个角色段落')
        actors = set()
        for row in rows:
            require(isinstance(row, dict) and set(row) == {'title', 'text', 'characterUse'}, '请检查模板角色段落')
            text(row['title'], 256)
            require(text(row['text'], MAX_PROMPT_CHARS).strip(), '模板角色正文不能为空')
            validate_character_use(row)
            actors.add(row['characterUse']['id'])
        require(len(actors) >= 2, '多人模板至少需要两个不同角色')
        text(page_negative({'sections': rows}), MAX_PROMPT_CHARS, '模板反向提示词总长度超限')


def validate(doc, old=None):
    require(isinstance(doc, dict) and doc.get('version') == 1)
    seen = set()
    formal = []

    def group(obj, name, maximum, minimum=0, *, named=True, optional=False):
        rows = obj.get(name, [] if optional else None)
        require(isinstance(rows, list) and minimum <= len(rows) <= maximum)
        for row in rows:
            require(isinstance(row, dict))
            key = ident(row.get("id"))
            require(key not in seen, "重复的项目编号")
            seen.add(key)
            if name == 'previews' and 'workRef' in row:
                formal.append(row['workRef'])
            if named:
                text(row.get("title"), 256)
        return rows

    if 'expressions' in doc:
        names = set()
        for item in group(doc, 'expressions', 500):
            name = item['title'].strip().lower()
            require(name and name not in names, '表情名称为空或重复')
            names.add(name)
            require(text(item.get('text'), message='表情提示词最多 32000 字').strip(), '请填写表情提示词')
    public_ids = set()
    if 'sharedWardrobe' in doc:
        shared = doc['sharedWardrobe']
        require(isinstance(shared, dict), '请检查公共服装库')
        validate_sets(shared, group)
        public_ids = {item['id'] for item in shared.get('sets', [])}
    for c in group(doc, "characters", 3000):
        for key in ('traits', 'alias', 'ip', 'info', 'lora'):
            text(c.get(key, ''))
        require(isinstance(c.get("clothes"), list))
        if 'variants' in c:
            validate_variants(c['variants'])
        validate_wardrobe(c, group, public_ids)
        validate_character_loras(c)
        if 'defaultChoice' in c:
            validate_default_choice(c['defaultChoice'])
        if 'image' in c:
            validate_image(c['image'])
        for line in c.get("clothes", []):
            text(line)
    validate_cast_templates(group(doc, 'castTemplates', 200, optional=True))
    for item in group(doc, "skills", 200):
        validate_skill(item)
    for series in group(doc, 'series', 300, 1):
        text(series.get('notes', ''))
        text(series.get('style', ''), MAX_PROMPT_CHARS)
        for chat in group(series, 'chats', 60):
            require(isinstance(chat.get('messages'), list))
            for line in chat['messages']:
                require(isinstance(line, dict) and line.get('role') in ('user', 'assistant'))
                text(line.get('content'), 65536)
        for page in group(series, 'pages', 500, 1):
            require(type(page.get('autoSpatial', False)) is bool)
            text(page.get("negative", ""), MAX_PROMPT_CHARS)
            require(isinstance(page.get('pending', []), list) and len(page.get('pending', [])) <= 500)
            for patch in page.get('pending', []):
                require(isinstance(patch, dict) and 'id' not in patch)
                ident(patch.get('section'))
                text(patch.get('title'), 256)
                text(patch.get('original'), MAX_PROMPT_CHARS)
                text(patch.get('text'), MAX_PROMPT_CHARS)
            if 'scene' in page:
                require(isinstance(page['scene'], dict) and isinstance(page['scene'].get('scene'), dict))
            for name in ("width", "height"):
                value = page.get(name, 1024)
                require(type(value) is int and 64 <= value <= 8192)
            for section in group(page, 'sections', 250, 1):
                text(section.get('text'), MAX_PROMPT_CHARS)
                validate_character_use(section)
                if 'fragment' in section:
                    ident(section['fragment'])
                require(type(section.get('locked')) is bool)
                text(section.get('translation', ''), MAX_PROMPT_CHARS)
            text(page_negative(page), MAX_PROMPT_CHARS, '本页反向提示词总长度超限')
            for name in ('boxes', 'panels'):
                for b in group(page, name, 250):
                    for dim in ('x', 'y', 'w', 'h'):
                        v = b.get(dim)
                        require(type(v) in (int, float) and 0 <= v <= 1)
                    require(b['w'] > 0 and b['h'] > 0 and b['x']+b['w'] <= 1.00001
                            and b['y']+b['h'] <= 1.00001)
                    text(b.get('text', ''))
                    for key in ('dialogue','character','shot','pose','shape','label'):
                        text(b.get(key, ''))
                    points=b.get('points', [])
                    require(isinstance(points,list) and len(points) <= 128)
                    for point in points:
                        require(isinstance(point,list) and len(point)==2 and all(
                            type(coord) in (int,float) and 0 <= coord <= 1 for coord in point))
    require(len(encode(doc).encode()) <= 8*1024*1024, "工程超过 8 MiB，请导出并清理历史对话")
    if formal:
        from agentbridge.services.preview_jobs import verify_references
        verify_references(formal)
    if old:
        current = {pg['id']: pg for _, pg in pages(doc)}
        for _, page in pages(old):
            for name in ('sections', 'boxes', 'panels'):
                items = {x['id']: x for x in current.get(page['id'], {}).get(name, [])}
                for item in page.get(name, []):
                    if item.get('locked'):
                        target = items.get(item['id'])
                        require(target and dict(target, locked=True) == item,
                                "有锁定的段落或图层，请先单独解锁并保存", "conflict")


def page_negative(page):
    # Each worn section owns its contribution. Moving or removing it never edits the user's negative.
    value = page.get('negative', '')
    parts = [s['characterUse'].get('negative', '') for s in page.get('sections', []) if s.get('characterUse', {}).get('look')]
    return '\n'.join(filter(None, [value, *parts]))


def positive(series, page):
    parts = [series.get('style', '').strip()]
    for _, sections in groupby(page['sections'], lambda s: s.get('fragment') or s['id']):
        parts.append(''.join(s['text'] for s in sections).strip())
    return '\n'.join(filter(None, parts))


CHARACTER_FIELDS = (
    ('title', '名称'),
    ('oc', '角色类型'),
    ('category', '分类'),
    ('tags', '标签'),
    ('alias', '别名'),
    ('ip', '所属作品'),
    ('info', '简介'),
    ('traits', '固定特征'),
    ('formIds', '关联形态'),
    ('clothes', '文字服装'),
    ('variants', '可变特征'),
    ('image', '参考图'),
    ('lora', 'LoRA 备注'),
    ('loraLinks', '关联 LoRA'),
    ('defaultChoice', '默认搭配'),
    ('wardrobe', '专属衣柜'),
    ('sharedWardrobe', '公共搭配'),
)


def find_character(doc, key):
    return next((actor for actor in doc.get('characters', []) if actor.get('id') == key), None)


def _count_previews(value):
    if isinstance(value, dict):
        total = len(value.get('previews', [])) if isinstance(value.get('previews'), list) else 0
        return total + sum(_count_previews(item) for item in value.values())
    if isinstance(value, list):
        return sum(_count_previews(item) for item in value)
    return 0


def _character_summary(actor):
    sets = len((actor.get('wardrobe') or {}).get('sets', [])) if isinstance(actor.get('wardrobe'), dict) else 0
    previews = _count_previews(actor.get('wardrobe', {})) + _count_previews(actor.get('sharedWardrobe', {}))
    loras = len(actor.get('loraLinks', [])) if isinstance(actor.get('loraLinks'), list) else 0
    return '%d 套专属服装 · %d 张例图 · %d 条关联 LoRA' % (sets, previews, loras)


def _diff_view(value):
    def clip(rendered):
        return rendered if len(rendered) <= 4000 else rendered[:3997] + '...'

    def clean(node):
        if isinstance(node, dict):
            return {key: ('[图片]' if key == 'image' and isinstance(item, str) else clean(item))
                    for key, item in node.items()}
        if isinstance(node, list):
            return [clean(item) for item in node]
        if isinstance(node, str) and len(node) > 1000:
            return node[:997] + '...'
        return node

    if value is None:
        return '未设置'
    if isinstance(value, bool):
        return '是' if value else '否'
    if isinstance(value, str):
        return clip(value or '未设置')
    if isinstance(value, list) and all(isinstance(item, str) for item in value):
        return clip('\n'.join(value) or '未设置')
    rendered = json.dumps(clean(value), ensure_ascii=False, indent=2)
    return clip(rendered)


def character_changes(before, after):
    labels = dict(CHARACTER_FIELDS)
    for key in dict.fromkeys([*before, *after]):
        if key == 'id' or key in labels:
            continue
        labels[key] = key
    ordered = [(key, label) for key, label in CHARACTER_FIELDS if key in before or key in after]
    ordered += [(key, labels[key]) for key in sorted(set(labels) - {key for key, _ in CHARACTER_FIELDS})]
    changes = []
    for key, label in ordered:
        old_present, new_present = key in before, key in after
        old_value, new_value = before.get(key), after.get(key)
        if old_present == new_present and encode(old_value) == encode(new_value):
            continue
        if key == 'image':
            old_view = '已设置参考图' if isinstance(old_value, str) and old_value else '未设置'
            new_view = '已设置参考图' if isinstance(new_value, str) and new_value else '未设置'
        else:
            old_view, new_view = _diff_view(old_value), _diff_view(new_value)
        changes.append(dict(field=key, label=label, before=old_view, after=new_view))
    return changes


class Store:
    def __init__(self, base):
        self.base = base
        self.file = base / 'creative.sqlite3'

    @contextmanager
    def db(self):
        self.base.mkdir(exist_ok=True, parents=True)
        con = sqlite3.connect(self.file, timeout=6)
        try:
            with con:
                con.executescript("""
                CREATE TABLE IF NOT EXISTS revisions(
                  id INTEGER PRIMARY KEY, parent INTEGER, stamp INTEGER, title TEXT, data BLOB);
                CREATE TABLE IF NOT EXISTS private(k TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE IF NOT EXISTS jobs(
                  id TEXT PRIMARY KEY, page TEXT, stamp INTEGER, data TEXT);
                CREATE TABLE IF NOT EXISTS plans(
                  id TEXT PRIMARY KEY, rev INTEGER, workflow TEXT, mode TEXT, params TEXT, selection TEXT);
                CREATE TABLE IF NOT EXISTS plan_bindings(
                  plan TEXT PRIMARY KEY, instance TEXT NOT NULL, target_hash TEXT NOT NULL, template_hash TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS plan_pages(
                  id TEXT PRIMARY KEY, plan TEXT, position INTEGER, page TEXT, title TEXT,
                  UNIQUE(plan,position), UNIQUE(plan,page));
                """)
                con.execute("BEGIN IMMEDIATE")
                if not con.execute("SELECT 1 FROM revisions LIMIT 1").fetchone():
                    self._insert(con, blank(), 0, '初始工程')
                yield con
        finally:
            con.close()

    @staticmethod
    def _insert(con, doc, parent, label):
        data = zlib.compress(encode(doc).encode(), 3)
        row = con.execute('INSERT INTO revisions(parent,stamp,title,data) VALUES(?,?,?,?)',
                          (parent, int(time.time()), label, data))
        con.execute("INSERT OR REPLACE INTO private VALUES('head',?)", (str(row.lastrowid),))
        return row.lastrowid

    @staticmethod
    def get(con, key, default=None):
        row = con.execute("SELECT value FROM private WHERE k=?", (key,)).fetchone()
        return json.loads(row[0]) if row else default

    @staticmethod
    def put(con, key, value):
        con.execute("INSERT OR REPLACE INTO private VALUES(?,?)", (key, encode(value)))

    def read(self, con, rev=None):
        key = self.get(con, 'head') if rev is None else rev
        require(type(key) is int)
        row = con.execute("SELECT data FROM revisions WHERE id=?", (key,)).fetchone()
        require(row, "找不到指定版本", "not_found")
        decoder = zlib.decompressobj()
        raw = decoder.decompress(row[0], 8*1024*1024+1)
        require(decoder.eof and len(raw) <= 8*1024*1024, '版本内容损坏')
        return key, json.loads(raw)

    def state(self, _=None):
        with self.db() as con:
            rev, doc = self.read(con)
            return dict(rev=rev, doc=doc, suggestions=self.get(con, 'inbox', []),
                        global_skills=self.get(con, 'skills', []), skill_version=self.get(con, 'skill_version', 0))

    def wardrobe(self, p):
        with self.db() as con:
            if 'rev' in p:
                require(type(p['rev']) is int and self.get(con, 'head') == p['rev'], '角色库已更新，请重新选衣', 'conflict')
                return dict(rev=p['rev'])
            rev, doc = self.read(con)
        fields = ('id', 'title', 'oc', 'category', 'tags', 'formIds', 'traits', 'variants',
                  'sharedWardrobe', 'wardrobe', 'clothes', 'lora', 'loraLinks', 'defaultChoice')
        shared = doc.get('sharedWardrobe', {})
        characters = []
        for actor in doc['characters']:
            if not (actor.get('oc') or shared.get('sets') or actor.get('sharedWardrobe', {}).get('sets')):
                continue
            projection = {key: actor[key] for key in fields if key in actor}
            if not actor.get('oc'):
                projection.pop('wardrobe', None)
                projection.pop('formIds', None)
            characters.append(projection)
        result = dict(rev=rev, characters=characters, expressions=doc.get('expressions', []))
        if shared.get('sets') or any(actor.get('sharedWardrobe', {}).get('sets') for actor in characters):
            result['sharedWardrobe'] = shared
        return result

    def save_skills(self, p):
        items = p.get('global_skills')
        require(isinstance(items, list) and len(items) <= 200, '全局技能最多 200 个')
        for item in items:
            require(isinstance(item, dict))
            ident(item.get('id'))
            validate_skill(item)
            require(text(item.get('title'), 256).strip() and item['text'].strip(), '请补全技能名称和内容')
        require(len({x['id'] for x in items}) == len(items), '技能编号重复')
        require(len(encode(items).encode()) <= 8*1024*1024, '全局技能超过 8 MiB')
        with self.db() as con:
            version = self.get(con, 'skill_version', 0)
            require(version == p.get('skill_version'), '全局技能已变化，请刷新后重试', 'conflict')
            self.put(con, 'skills', items)
            self.put(con, 'skill_version', version + 1)
            return dict(skill_version=version + 1)

    def history(self, payload):
        with self.db() as con:
            return dict(items=[dict(id=i, parent=p, stamp=t, title=s) for i,p,t,s in
                        con.execute('SELECT id,parent,stamp,title FROM revisions ORDER BY id DESC LIMIT 500')])

    def character_history(self, payload):
        key = ident(payload.get('id'))
        limit = payload.get('limit', 60)
        require(type(limit) is int and 1 <= limit <= 100, '请指定有效的版本数量')
        with self.db() as con:
            head, current = self.read(con)
            if 'rev' in payload:
                expected = payload['rev']
                require(type(expected) is int and expected == head,
                        '工程已由其他窗口更新，请重新打开角色版本', 'conflict')
            current_actor = find_character(current, key)
            require(current_actor, '角色不在当前版本', 'not_found')
            current_signature = encode(current_actor)
            entries = []
            seen_signatures = set()
            active_signature = None
            rows = con.execute(
                'SELECT id,parent,stamp,title FROM revisions ORDER BY id DESC LIMIT 500').fetchall()
            for revision, parent, stamp, label in rows:
                snapshot_rev, doc = self.read(con, revision)
                actor = find_character(doc, key)
                if actor is None:
                    active_signature = None
                    continue
                signature = encode(actor)
                if active_signature == signature:
                    entries[-1].update(rev=snapshot_rev, parent=parent, stamp=stamp,
                                       title=label, name=actor.get('title', ''))
                    continue
                if len(entries) >= limit:
                    break
                if signature in seen_signatures:
                    active_signature = None
                    continue
                seen_signatures.add(signature)
                active_signature = signature
                entries.append(dict(rev=snapshot_rev, parent=parent, stamp=stamp, title=label,
                                    name=actor.get('title', ''),
                                    current=not entries and signature == current_signature,
                                    summary=_character_summary(actor), _signature=signature))
            for entry in entries:
                entry.pop('_signature')
            return dict(rev=head, id=key, items=entries)

    def character_version(self, payload):
        key = ident(payload.get('id'))
        version = payload.get('version')
        require(type(version) is int and version > 0, '请选择角色版本')
        with self.db() as con:
            head, current = self.read(con)
            if 'rev' in payload:
                expected = payload['rev']
                require(type(expected) is int and expected == head,
                        '工程已由其他窗口更新，请重新打开角色版本', 'conflict')
            current_actor = find_character(current, key)
            require(current_actor, '角色不在当前版本', 'not_found')
            _, snapshot = self.read(con, version)
            actor = find_character(snapshot, key)
            require(actor, '该版本中找不到当前角色', 'not_found')
            return dict(rev=head, version=version, actor=actor,
                        changes=character_changes(actor, current_actor),
                        same=encode(actor) == encode(current_actor))

    def character_restore(self, payload):
        key = ident(payload.get('id'))
        version = payload.get('version')
        expected = payload.get('rev')
        require(type(version) is int and version > 0, '请选择角色版本')
        require(type(expected) is int, '缺少当前工程版本')
        require(payload.get('confirm') is True, '请确认恢复角色版本')
        with self.db() as con:
            head, current = self.read(con)
            require(expected == head, '工程已由其他窗口更新，请重新打开角色版本', 'conflict')
            current_actor = find_character(current, key)
            require(current_actor, '角色不在当前版本', 'not_found')
            _, snapshot = self.read(con, version)
            restored = find_character(snapshot, key)
            require(restored, '该版本中找不到当前角色', 'not_found')
            if encode(restored) == encode(current_actor):
                return dict(rev=head, actor=current_actor, unchanged=True)
            restored = copy.deepcopy(restored)
            characters = list(current['characters'])
            index = next(i for i, item in enumerate(characters) if item is current_actor)
            characters[index] = restored
            candidate = dict(current, characters=characters)
            validate(candidate, current)
            revision = self._insert(con, candidate, head, ('恢复角色版本 #%d' % version)[:128])
            return dict(rev=revision, actor=restored, unchanged=False)

    def save(self, p):
        with self.db() as con:
            rev, old = self.read(con)
            require(p.get('rev') == rev, '工程已由其他窗口更新，请先导出当前副本', 'conflict')
            if 'restore' in p:
                target, doc = self.read(con, p['restore'])
                self.put(con, 'head', target)
                return dict(rev=target, doc=doc)
            doc = p.get('doc')
            validate(doc, old)
            if old != doc:
                rev = self._insert(con, doc, rev, text(p.get('label', '编辑'), 128))
            return dict(rev=rev)

    def catalog(self, p):
        with self.db() as con:
            rev, doc = self.read(con)
            rows = [dict(id=pg['id'], title=pg['title'], category=s['title']) for s,pg in pages(doc)]
            offset = p.get('offset', 0)
            return dict(version=rev, count=len(rows), items=rows[offset:offset+p.get('limit', 30)])

    def page(self, p):
        with self.db() as con:
            rev, doc = self.read(con)
            s, pg = find_page(doc, ident(p['id']))
            return dict(version=rev, id=pg['id'], title=pg['title'], positive=positive(s, pg),
                        negative=page_negative(pg), items=[dict(id=x['id'], title=x['title'],
                        text=x['text'], enabled=not x['locked']) for x in pg['sections']])

    def suggest(self, p):
        with self.db() as con:
            rev, doc = self.read(con)
            _, pg = find_page(doc, ident(p.get('id')))
            target = next((x for x in pg['sections'] if x['id'] == p.get('section')), None)
            require(target and not target['locked'], "该段已锁定或不存在", 'conflict')
            require(target['text'] == p.get('original'), "原文已修改", 'conflict')
            items = self.get(con, 'inbox', [])
            require(len(items) < 60, "待审建议过多，请先处理")
            row = dict(id=uid(), page=pg['id'], section=target['id'], original=target['text'],
                       text=text(p.get('text'), MAX_PROMPT_CHARS), title=target['title'])
            self.put(con, 'inbox', items+[row])
            return dict(id=row['id'], version=rev, status='pending')

    def dismiss(self, p):
        with self.db() as con:
            items = [x for x in self.get(con, 'inbox', []) if x['id'] != p.get('id')]
            self.put(con, 'inbox', items)
            return dict(suggestions=items)
