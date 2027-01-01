'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(require.resolve('../plugins/creative_studio/static/wardrobe.js'), 'utf8');
const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';

class FakeElement {
  constructor(tag, text = '') {
    this.tag = String(tag).toLowerCase();
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.attributes = {};
    this.className = '';
    this._classes = new Set();
    this._text = String(text);
    this.value = '';
    this.type = '';
    this.disabled = false;
    this.isConnected = true;
    this.classList = {
      add: (...names) => names.forEach(name => this._classes.add(name)),
      contains: name => this._classes.has(name),
    };
  }

  get textContent() {
    if (this.children.length) return this.children.map(textOf).join(' ');
    return this._text;
  }

  set textContent(value) {
    this.children = [];
    this._text = String(value);
  }

  _adopt(value) {
    if (value && typeof value === 'object') value.parent = this;
    return value;
  }

  append(...items) {
    for (const item of items) this.children.push(this._adopt(item));
  }

  prepend(...items) {
    const adopted = items.map(item => this._adopt(item));
    this.children.unshift(...adopted);
  }

  replaceChildren(...items) {
    this.children = [];
    this.append(...items);
  }

  replaceWith(item) {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) {
      this.parent.children.splice(index, 1, this._adopt(item));
      if (item) item.parent = this.parent;
    }
  }

  add(item) {
    this.append(item);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  querySelector(selector) {
    if (!selector.startsWith('.')) return null;
    const name = selector.slice(1);
    return walk(this).find(node => node.className.split(/\s+/).includes(name));
  }
}

function textOf(node) {
  if (node == null || node.tag === 'img') return '';
  return typeof node === 'string' ? node : node.textContent;
}

function walk(root) {
  return [root, ...(root.children || []).filter(item => typeof item !== 'string').flatMap(walk)];
}

function find(root, predicate) {
  return walk(root).find(predicate);
}

function findButton(root, label) {
  return find(root, node => node.tag === 'button' && textOf(node).trim() === label);
}

function selectByLabel(root, label) {
  const holder = find(root, node => node.tag === 'label' && node.children[0] === label);
  return holder?.children.find(child => child.tag === 'select');
}

function loadWardrobe(random = Math.random) {
  class FakeOption extends FakeElement {
    constructor(text, value) {
      super('option', text);
      this.value = value;
    }
  }
  const head = new FakeElement('head');
  const document = {
    head,
    createElement: tag => new FakeElement(tag),
    querySelector: selector => selector === 'link[data-wardrobe]'
      ? head.children.find(node => node.tag === 'link' && Object.hasOwn(node.dataset, 'wardrobe'))
      : null,
  };
  const math = Object.create(Math);
  math.random = random;
  const ctx = {
    document,
    Option: FakeOption,
    URLSearchParams,
    Math: math,
  };
  const body = SOURCE.replace(/^export\s+/gm, '');
  vm.runInNewContext(`${body}\nglobalThis.api={features,resolveLook,previewNode,mountWardrobe};`, ctx);
  return {ctx, document, api: ctx.api};
}

function loadEditor() {
  const loaded = loadWardrobe();
  const {ctx, document, api} = loaded;
  let identifier = 0;
  const el = (tag, cls = '', ...children) => {
    const node = document.createElement(tag);
    node.className = cls;
    for (const child of children.flat()) if (child != null && child !== false) node.append(child);
    return node;
  };
  const field = (value, placeholder, oninput = () => {}, type = 'text') => {
    const node = document.createElement(type === 'area' ? 'textarea' : 'input');
    node.value = value ?? '';
    node.placeholder = placeholder;
    node.oninput = () => oninput(node.value, node);
    return node;
  };
  const area = (value, placeholder, oninput) => field(value, placeholder, oninput, 'area');
  const select = (options, value, onchange = () => {}, label = '选择') => {
    const node = document.createElement('select');
    node.setAttribute('aria-label', label);
    for (const entry of options) {
      const [optionValue, title] = Array.isArray(entry) ? entry : [entry, entry];
      const option = document.createElement('option');
      option.value = optionValue;
      option.textContent = title;
      node.append(option);
    }
    node.value = value ?? '';
    node.onchange = () => onchange(node.value);
    return node;
  };
  const button = (title, action, cls = '') => {
    const node = el('button', cls, title);
    node.type = 'button';
    node.onclick = action;
    return node;
  };
  const bridge = {async request() { return {ticket: 'ticket', workflow: '合成工作流'}; }};
  Object.assign(ctx, {
    el,
    field,
    area,
    select,
    btn: button,
    row: (...children) => el('div', 'row', ...children),
    div: (...children) => el('div', '', ...children),
    tagsOf: value => [...new Set(value.split(/[,，、\n]/).map(item => item.trim()).filter(Boolean))],
    M: {id: () => `new-${++identifier}`},
    structuredClone,
    confirm: () => true,
    pick: () => {},
    previewImage: async () => MEDIA_PREVIEW,
    materialPicker: () => {},
    bridge,
    flush: async () => {},
    pageNegative: () => '',
    S: {rev: 1},
    dirty: false,
    saving: false,
    modal: {close() {}},
  });
  const editor = fs.readFileSync(
    require.resolve('../plugins/creative_studio/static/wardrobe-editor.js'), 'utf8')
    .replace(/^import .*$/m, 'const {features,mountWardrobe,previewNode,resolveLook}=api;')
    .replace(/^export\s+/gm, '');
  vm.runInContext(`${editor}\nglobalThis.editor={openWardrobe};`, ctx);
  return {...loaded, editor: ctx.editor, el, select, button};
}

function detailedActor() {
  return {
    id: 'oc-a',
    title: '角色甲',
    oc: true,
    category: '原创',
    traits: '固定特征',
    variants: {
      hair: ['可选发', '交叠发'],
      age: ['可选年龄'],
      accessories: ['可选饰'],
      other: ['可选其他'],
    },
    wardrobe: {
      sets: [{
        id: 'set-a',
        title: '套装甲',
        category: '礼服',
        tags: ['正式'],
        mode: 'append',
        positive: ' 套正 ',
        negative: '套负',
        hair: '套发',
        age: '套龄',
        previews: [{id: 'pv-set', ref: {scope: 'gallery', resource_id: 'set', version: '1'}}],
        views: [{
          id: 'view-a',
          title: '正面',
          mode: 'replace',
          positive: ' 视正 ',
          negative: '视负',
          previews: [{id: 'pv-view', ref: {scope: 'gallery', resource_id: 'view', version: '1'}}],
        }],
        styles: [{
          id: 'style-a',
          title: '变种甲',
          mode: 'append',
          positive: '变种正',
          negative: '变种负',
          accessories: '变种饰',
          expressionId: 'face-a',
          previews: [{id: 'pv-style', ref: {scope: 'gallery', resource_id: 'style', version: '1'}}],
          views: [{
            viewId: 'view-a',
            mode: 'append',
            positive: '交叠正',
            negative: '',
            hair: '交叠发',
            previews: [{id: 'pv-over', ref: {scope: 'gallery', resource_id: 'over', version: '1'}}],
          }],
        }],
      }],
    },
  };
}

function generatedSet(actorId, index, {title, category, tags} = {}) {
  const number = String(index).padStart(2, '0');
  const prefix = `${actorId}-${number}`;
  return {
    id: `set-${prefix}`,
    title: title || `套装 ${number}`,
    category: category || '日常',
    tags: tags || ['蓝'],
    legacy: `旧号-${number}`,
    mode: 'append',
    positive: `套装正词-${number}`,
    negative: `套装负词-${number}`,
    hair: `层发-${number}`,
    previews: [{id: `pv-set-${prefix}`, image: IMAGE}],
    views: [{
      id: `view-${prefix}`,
      title: '正面',
      mode: 'append',
      positive: `视角正词-${number}`,
      negative: `视角负词-${number}`,
      previews: [{id: `pv-view-${prefix}`, ref: {scope: 'gallery', resource_id: `view-${number}`, version: 'v1'}}],
    }],
    styles: [{
      id: `style-${prefix}`,
      title: `夜款 ${number}`,
      category: '变种',
      tags: ['夜'],
      mode: 'append',
      positive: `变种正词-${number}`,
      negative: `变种负词-${number}`,
      age: `年龄-${number}`,
      previews: [{id: `pv-style-${prefix}`, ref: {scope: 'gallery', resource_id: `style-${number}`, version: 'v1'}}],
      views: [{
        viewId: `view-${prefix}`,
        mode: 'append',
        positive: `交叠正词-${number}`,
        negative: `交叠负词-${number}`,
        accessories: `配饰-${number}`,
        previews: [{id: `pv-over-${prefix}`, image: IMAGE}],
      }],
    }],
  };
}

function uiActors() {
  const sets = Array.from({length: 26}, (_, index) => {
    if (index === 0) return generatedSet('oc-a', 1, {title: '赤霞礼服', category: '礼服', tags: ['红', '正式']});
    if (index === 1) return generatedSet('oc-a', 2, {title: '蓝星礼服', category: '礼服', tags: ['蓝', '正式']});
    return generatedSet('oc-a', index + 1);
  });
  const actor = (id, title, formIds, wardrobe) => ({
    id,
    title,
    oc: true,
    category: '合成',
    traits: `固定-${title}`,
    variants: {hair: ['默认发', '手选发']},
    formIds,
    wardrobe,
  });
  return [
    actor('oc-a', '角色甲', ['oc-b'], {
      sets,
      preset: {
        setId: 'set-oc-a-02',
        styleId: 'style-oc-a-02',
        viewId: 'view-oc-a-02',
        previewId: 'pv-style-oc-a-02',
        hair: '默认发',
      },
    }),
    actor('oc-b', '形态乙', ['oc-a'], {
      sets: [generatedSet('oc-b', 1, {title: '乙套装', category: '礼服', tags: ['红']})],
      preset: {setId: 'set-oc-b-01', styleId: 'style-oc-b-01'},
    }),
    actor('oc-c', '角色丙', ['oc-d'], {
      sets: [generatedSet('oc-c', 1, {title: '丙套装', category: '日常', tags: ['绿']})],
      preset: {setId: 'set-oc-c-01'},
    }),
    actor('oc-d', '形态丁', [], {
      sets: [generatedSet('oc-d', 1, {title: '丁套装', category: '日常', tags: ['紫']})],
    }),
    {
      id: 'nc-1',
      title: '非原创',
      oc: false,
      wardrobe: {sets: [generatedSet('nc-1', 1, {title: '不应出现', category: '礼服', tags: ['红']})]},
    },
  ];
}

test('resolveLook applies layer order, modes, independent appearance overrides and stable images', () => {
  const {api} = loadWardrobe();
  const actor = detailedActor();
  const expressions = [{id: 'face-a', title: '微笑', text: '微笑词'}];
  const result = api.resolveLook(actor, {
    setId: 'set-a',
    styleId: 'style-a',
    viewId: 'view-a',
    age: '可选年龄',
  }, expressions);

  assert.equal(result.outfit.id, 'set-a');
  assert.equal(result.style.id, 'style-a');
  assert.equal(result.view.id, 'view-a');
  assert.deepEqual([...result.missing], []);
  assert.deepEqual({...result.appearance}, {
    hair: '交叠发',
    age: '套龄',
    accessories: '变种饰',
    expressionId: 'face-a',
  });
  assert.deepEqual(Array.from(result.images, image => image.id), ['pv-over', 'pv-view', 'pv-style', 'pv-set']);
  assert.equal(result.positive, '角色甲, 固定特征, 交叠发, 可选年龄, 变种饰, 视正, 交叠正, 微笑词');
  assert.equal(result.negative, '视负');

  const inherited = structuredClone(actor);
  inherited.wardrobe.sets[0].styles[0].mode = 'inherit';
  inherited.wardrobe.sets[0].styles[0].positive = '不应采用';
  const withoutStylePrompt = api.resolveLook(inherited, {setId: 'set-a', styleId: 'style-a'}, expressions);
  assert.equal(withoutStylePrompt.appearance.accessories, '变种饰');
  assert.equal(withoutStylePrompt.positive, '角色甲, 固定特征, 套发, 套龄, 变种饰, 套正, 微笑词');
  assert.equal(withoutStylePrompt.negative, '套负');
});

test('resolveLook reports missing layers and feature overrides without leaking another OC', () => {
  const {api} = loadWardrobe();
  const actor = detailedActor();
  const missing = api.resolveLook(actor, {setId: 'missing', styleId: 'missing-style', viewId: 'missing-view'}, []);
  assert.deepEqual([...missing.missing], ['套装', '变种', '视角']);
  assert.equal(missing.positive, '角色甲, 固定特征');
  assert.equal(missing.negative, '');

  const unknownFeature = api.resolveLook(actor, {
    setId: 'set-a',
    styleId: 'style-a',
    viewId: 'view-a',
    hair: '不存在发',
    expressionId: 'missing-face',
  }, []);
  assert.deepEqual([...unknownFeature.missing], ['发型', '表情']);
  assert.match(unknownFeature.positive, /固定特征, 不存在发/);
  assert.doesNotMatch(unknownFeature.positive, /微笑词/);
  assert.throws(() => api.resolveLook({...actor, oc: false}, {setId: 'set-a'}), /原创角色/);
});

test('previewNode uses exact referenced or inline images and replaces a missing preview', () => {
  const {api, document} = loadWardrobe();
  const ref = api.previewNode({
    id: 'pv-ref',
    ref: {scope: 'a+b', resource_id: 'res 1', version: 'v/1'},
  }, '引用预览');
  assert.equal(ref.tag, 'img');
  assert.equal(ref.loading, 'lazy');
  assert.equal(ref.alt, '引用预览');
  assert.equal(ref.src,
    '/api/intake/assets/preview?scope=a%2Bb&resource_id=res+1&version=v%2F1');

  const inline = api.previewNode({id: 'pv-image', image: IMAGE}, '内联预览');
  assert.equal(inline.src, IMAGE);
  const invalid = api.previewNode({id: 'pv-bad', image: 'data:text/plain;base64,AA=='}, '无效预览');
  assert.equal(invalid.src, undefined);

  const stage = document.createElement('div');
  stage.append(ref);
  ref.onerror();
  assert.equal(stage.children.length, 1);
  assert.equal(stage.children[0].tag, 'span');
  assert.equal(stage.children[0].className, 'hint');
  assert.equal(textOf(stage.children[0]), '预览缺失 · 引用预览');
});

test('mountWardrobe isolates four OC cards, links forms, filters, pages and restores defaults', async () => {
  const {api, document} = loadWardrobe();
  const selections = [];
  const root = document.createElement('div');
  const actions = selection => {
    selections.push(selection);
    return [];
  };
  api.mountWardrobe(root, {
    characters: uiActors(),
    expressions: [{id: 'face-a', title: '微笑', text: '微笑词'}],
    actorId: 'oc-a',
    initial: {
      setId: 'set-oc-a-01',
      styleId: 'style-oc-a-01',
      viewId: 'view-oc-a-01',
      previewId: 'pv-set-oc-a-01',
      hair: '手选发',
    },
    actions,
  });

  assert.equal(root.classList.contains('wardrobe'), true);
  assert.equal(document.head.children.filter(node => node.tag === 'link').length, 1);
  const second = document.createElement('div');
  api.mountWardrobe(second, {characters: uiActors(), actions: () => []});
  assert.equal(document.head.children.filter(node => node.tag === 'link').length, 1);

  const actorSelect = selectByLabel(root, '原创角色');
  assert.deepEqual(actorSelect.children.map(option => option.value), ['oc-a', 'oc-b', 'oc-c', 'oc-d']);
  assert.doesNotMatch(actorSelect.children.map(textOf).join(' '), /非原创/);
  assert.equal(selections.at(-1).actor.id, 'oc-a');
  assert.equal(selections.at(-1).look.hair, '手选发');

  const catalog = root.children.find(node => node.className === 'lookGrid');
  assert.equal(catalog.children.length, 24);
  const moreButtons = find(root, node => node.tag === 'button' && textOf(node) === '加载更多');
  assert.ok(moreButtons);
  await moreButtons.onclick();
  assert.equal(catalog.children.length, 26);
  assert.equal(find(root, node => node.tag === 'button' && textOf(node) === '加载更多'), undefined);

  const query = find(root, node => node.tag === 'input' && node.type === 'search');
  query.value = '夜款 02';
  query.oninput();
  assert.equal(catalog.children.length, 1);
  assert.match(textOf(catalog.children[0]), /蓝星礼服/);
  assert.equal(selections.at(-1).look.setId, 'set-oc-a-02');
  assert.equal(selections.at(-1).look.styleId, 'style-oc-a-02');

  query.value = '';
  query.oninput();
  const tag = selectByLabel(root, '标签');
  tag.value = '红';
  tag.onchange();
  assert.equal(catalog.children.length, 1);
  assert.match(textOf(catalog.children[0]), /赤霞礼服/);
  assert.equal(selections.at(-1).look.setId, 'set-oc-a-01');
  assert.equal(selections.at(-1).look.styleId, undefined);

  const restore = findButton(root, '恢复默认展示');
  assert.ok(restore);
  restore.onclick();
  assert.equal(selections.at(-1).look.setId, 'set-oc-a-02');
  assert.equal(selections.at(-1).look.styleId, 'style-oc-a-02');
  assert.equal(selections.at(-1).look.hair, '默认发');

  const formB = findButton(root, '形态 · 形态乙');
  assert.ok(formB);
  formB.onclick();
  assert.equal(selections.at(-1).actor.id, 'oc-b');
  assert.equal(selections.at(-1).look.setId, 'set-oc-b-01');
  assert.equal(selections.at(-1).look.hair, undefined);

  const roles = selectByLabel(root, '原创角色');
  roles.value = 'oc-c';
  roles.onchange();
  assert.equal(selections.at(-1).actor.id, 'oc-c');
  assert.equal(selections.at(-1).look.setId, 'set-oc-c-01');
  assert.ok(findButton(root, '形态 · 形态丁'));
  assert.equal(findButton(root, '形态 · 形态乙'), undefined);
  assert.equal(actorSelect.children.length, 4);
});

test('mountWardrobe calls actions with the resolved snapshot, gates invalid choices and isolates async errors', async () => {
  const {api, document} = loadWardrobe();
  const invalidRoot = document.createElement('div');
  const invalidSelections = [];
  api.mountWardrobe(invalidRoot, {
    characters: uiActors(),
    actorId: 'oc-a',
    initial: {setId: 'missing-set', styleId: 'missing-style'},
    actions: selection => {
      invalidSelections.push(selection);
      return [
        {title: '应用', run: () => assert.fail('disabled action ran')},
        {title: '编辑', edit: true, run: () => assert.fail('disconnected action ran')},
      ];
    },
  });
  const invalid = invalidSelections.at(-1);
  assert.deepEqual([...invalid.missing], ['套装', '变种']);
  const apply = findButton(invalidRoot, '应用');
  const edit = findButton(invalidRoot, '编辑');
  assert.equal(apply.disabled, true);
  assert.equal(edit.disabled, false);
  await apply.onclick();
  invalidRoot.isConnected = false;
  await edit.onclick();

  const root = document.createElement('div');
  let runs = 0;
  const seen = [];
  api.mountWardrobe(root, {
    characters: uiActors(),
    actorId: 'oc-a',
    initial: {setId: 'set-oc-a-01', styleId: 'style-oc-a-01', viewId: 'view-oc-a-01'},
    actions: selection => {
      seen.push(selection);
      return [{
        title: '应用',
        primary: true,
        run: async () => {
          runs++;
          assert.equal(root.inert, true);
          throw Error('保存失败');
        },
      }];
    },
  });
  assert.equal(seen.at(-1).outfit.id, 'set-oc-a-01');
  assert.equal(seen.at(-1).style.id, 'style-oc-a-01');
  assert.equal(seen.at(-1).view.id, 'view-oc-a-01');
  const validApply = findButton(root, '应用');
  assert.equal(validApply.disabled, false);
  await validApply.onclick();
  assert.equal(runs, 1);
  assert.equal(root.inert, false);
  assert.match(textOf(find(root, node => node.className === 'lookError')), /保存失败/);
  await findButton(root, '应用').onclick();
  assert.equal(runs, 2);

  const empty = document.createElement('div');
  api.mountWardrobe(empty, {characters: [{id: 'nc', title: '非原创', oc: false}], actions: () => []});
  assert.match(textOf(empty), /原创角色（OC）/);
});

test('mountWardrobe starts from a saved default outfit and keeps its LoRA opt-in across restore', () => {
  const {api, document} = loadWardrobe();
  const link = {name: 'set/oc-default.safetensors', strength: 0.65, clipStrength: 0.15};
  const actors = uiActors();
  Object.assign(actors[0], {
    loraLinks: [link],
    defaultChoice: {
      look: {setId: 'set-oc-a-01', styleId: 'style-oc-a-01', viewId: 'view-oc-a-01'},
      includeLoras: true,
    },
  });
  const selections = [];
  const root = document.createElement('div');
  api.mountWardrobe(root, {characters: actors, actions: selection => {
    selections.push(selection);
    return [];
  }});
  let current = selections.at(-1);
  assert.equal(current.look.setId, 'set-oc-a-01');
  assert.equal(current.look.styleId, 'style-oc-a-01');
  assert.equal(current.look.viewId, 'view-oc-a-01');
  assert.deepEqual(JSON.parse(JSON.stringify(current.loraLinks)), [link]);
  assert.ok(findButton(root, '恢复默认搭配'));

  findButton(root, '恢复默认展示').onclick();
  current = selections.at(-1);
  assert.equal(current.look.setId, 'set-oc-a-02');
  assert.equal(current.look.styleId, 'style-oc-a-02');
  assert.ok(current.loraLinks, 'another page action does not silently drop LoRA links');
  findButton(root, '恢复默认搭配').onclick();
  current = selections.at(-1);
  assert.equal(current.look.setId, 'set-oc-a-01');
  assert.equal(current.look.styleId, 'style-oc-a-01');
  assert.deepEqual(JSON.parse(JSON.stringify(current.loraLinks)), [link]);

  const optedOut = uiActors();
  Object.assign(optedOut[0], {
    loraLinks: [link],
    defaultChoice: {look: {setId: 'set-oc-a-01', styleId: 'style-oc-a-01'}, includeLoras: false},
  });
  const second = [];
  const other = document.createElement('div');
  api.mountWardrobe(other, {characters: optedOut, actions: selection => {
    second.push(selection);
    return [];
  }});
  assert.equal(second.at(-1).look.setId, 'set-oc-a-01');
  assert.equal(second.at(-1).loraLinks, undefined, 'a saved opt-out is respected on first use');
});
