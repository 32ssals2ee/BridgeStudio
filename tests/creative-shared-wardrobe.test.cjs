'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(require.resolve('../plugins/creative_studio/static/wardrobe.js'), 'utf8');
const SHARED_SOURCE = fs.readFileSync(
  require.resolve('../plugins/creative_studio/static/shared-wardrobe.js'), 'utf8');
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
    this.hidden = false;
    this.inert = false;
    this.isConnected = true;
    this.classList = {
      add: (...names) => names.forEach(name => this._classes.add(name)),
      remove: (...names) => names.forEach(name => this._classes.delete(name)),
      contains: name => this._classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !this._classes.has(name) : Boolean(force);
        if (on) this._classes.add(name);
        else this._classes.delete(name);
        return on;
      },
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

  remove() {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }

  add(item) {
    this.append(item);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name];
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
  return [root, ...(root.children || []).filter(item => typeof item === 'object').flatMap(walk)];
}

function find(root, predicate) {
  return walk(root).find(predicate);
}

function optionValues(select) {
  return (select?.children || []).filter(node => node.tag === 'option').map(node => node.value);
}

function findRoleSelect(root, ids) {
  return walk(root).find(node => node.tag === 'select' && ids.every(id => optionValues(node).includes(id)));
}

function same(actual, expected) {
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
}

function loadWardrobe() {
  let identifier = 0;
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
  const ctx = {
    document,
    Option: FakeOption,
    URLSearchParams,
    Math: Object.create(Math),
    structuredClone,
    confirm: () => true,
    M: {id: () => `shared-${++identifier}`},
  };
  vm.createContext(ctx);
  const body = SOURCE.replace(/^export\s+/gm, '');
  vm.runInContext(`${body}\nglobalThis.api={features,resolveLook,previewNode,mountWardrobe};`, ctx);
  const shared = SHARED_SOURCE
    .replace(/^import .*$/m, '')
    .replace(/^export\s+/gm, '');
  vm.runInContext(`(()=>{const {features,resolveLook}=api;\n${shared}\n` +
    'globalThis.shared={copyOutfit,manageShared};})();', ctx);
  return {ctx, document, api: ctx.api, shared: ctx.shared};
}

function preview(identifier) {
  return {id: identifier, image: IMAGE};
}

function publicWardrobe() {
  return {
    sets: [{
      id: 'pub-set',
      title: '公共礼服',
      category: '礼服',
      tags: ['公共', '正式'],
      mode: 'replace',
      positive: '公共套装正词',
      negative: '公共负词',
      hair: '公共发',
      expressionId: 'face-base',
      previews: [preview('pv-pub-set')],
      views: [{
        id: 'pub-view',
        title: '正面',
        mode: 'append',
        positive: '公共视角正词',
        negative: '视角负词',
        previews: [preview('pv-pub-view')],
      }],
      styles: [{
        id: 'pub-style',
        title: '夜款',
        category: '晚宴',
        tags: ['夜'],
        mode: 'append',
        positive: '公共变种正词',
        negative: '变种负词',
        accessories: '公共饰',
        previews: [preview('pv-pub-style')],
        views: [{
          viewId: 'pub-view',
          mode: 'append',
          positive: '变种视角正词',
          negative: '变种视角负词',
          other: '变种其他',
          previews: [preview('pv-pub-override')],
        }],
      }],
    }],
  };
}

function savedCopy(identifier, title, positive) {
  return {
    id: `${identifier}-set`,
    title,
    category: '独立',
    tags: ['副本'],
    mode: 'append',
    positive,
    negative: `${title}负词`,
    previews: [preview(`pv-${identifier}-set`)],
    views: [{
      id: `${identifier}-view`,
      title: '正面',
      mode: 'append',
      positive: `${title}视角`,
      previews: [preview(`pv-${identifier}-view`)],
    }],
    styles: [{
      id: `${identifier}-style`,
      title: `${title}变种`,
      mode: 'append',
      positive: `${title}变种词`,
      previews: [preview(`pv-${identifier}-style`)],
      views: [{
        viewId: `${identifier}-view`,
        mode: 'append',
        positive: `${title}交叠词`,
        previews: [preview(`pv-${identifier}-override`)],
      }],
    }],
  };
}

function ordinaryActor(links = [], sets = []) {
  return {
    id: 'nc-1',
    title: '普通角色',
    oc: false,
    category: '访客',
    traits: '固定-普通',
    clothes: ['旧文字服装'],
    wardrobe: {sets: [{id: 'legacy-private', title: '普通旧专属'}]},
    sharedWardrobe: {sets, links},
  };
}

function originalActor(id, title, links = [], sets = []) {
  return {
    id,
    title,
    oc: true,
    category: '原创',
    traits: `固定-${title}`,
    wardrobe: {sets: [{id: `${id}-private`, title: `${title}专属私藏`}]},
    sharedWardrobe: {sets, links},
  };
}

test('resolveLook resolves linked public layers for ordinary and OC actors with shared scope', () => {
  const {api} = loadWardrobe();
  const shared = publicWardrobe();
  const before = structuredClone(shared);
  const expressions = [
    {id: 'face-base', title: '基础', text: '基础表情词'},
    {id: 'face-smile', title: '微笑', text: '微笑词'},
  ];
  const normal = ordinaryActor([{setId: 'pub-set'}]);
  const original = originalActor('oc-1', '原创甲', [{setId: 'pub-set'}]);
  const look = {scope: 'shared', setId: 'pub-set', styleId: 'pub-style', viewId: 'pub-view'};

  const normalResult = api.resolveLook(normal, look, expressions, shared);
  assert.equal(normalResult.outfit.id, 'pub-set');
  assert.equal(normalResult.style.id, 'pub-style');
  assert.equal(normalResult.view.id, 'pub-view');
  assert.deepEqual([...normalResult.missing], []);
  assert.equal(normalResult.positive,
    '普通角色, 固定-普通, 公共发, 公共饰, 变种其他, 公共套装正词, 公共变种正词, ' +
    '公共视角正词, 变种视角正词, 基础表情词');
  assert.equal(normalResult.negative, '公共负词, 变种负词, 视角负词, 变种视角负词');

  const originalResult = api.resolveLook(original, look, expressions, shared);
  assert.equal(originalResult.outfit.id, 'pub-set');
  assert.match(originalResult.positive, /^原创甲, 固定-原创甲, 公共发/);
  assert.doesNotMatch(originalResult.positive, /普通角色|固定-普通/);
  assert.deepEqual(shared, before);
});

test('resolveLook overlays each role public override after style and view synthesis', () => {
  const {api} = loadWardrobe();
  const shared = publicWardrobe();
  const expressions = [
    {id: 'face-base', title: '基础', text: '基础表情词'},
    {id: 'face-smile', title: '微笑', text: '微笑词'},
  ];
  const appendActor = ordinaryActor([{
    setId: 'pub-set',
    override: {
      mode: 'append',
      positive: '角色追加正',
      negative: '角色追加负',
      hair: '角色覆盖发',
      expressionId: 'face-smile',
    },
  }]);
  const replaceActor = {
    ...ordinaryActor(),
    id: 'nc-2',
    title: '普通角色二',
    traits: '固定-二',
    sharedWardrobe: {
      sets: [],
      links: [{
        setId: 'pub-set',
        override: {
          mode: 'replace',
          positive: '角色替换正',
          negative: '角色替换负',
          hair: '',
          age: '成年',
          accessories: '',
          expressionId: '',
        },
      }],
    },
  };
  const baseLook = {scope: 'shared', setId: 'pub-set', styleId: 'pub-style', viewId: 'pub-view'};

  const appended = api.resolveLook(appendActor, baseLook, expressions, shared);
  assert.equal(appended.positive,
    '普通角色, 固定-普通, 角色覆盖发, 公共饰, 变种其他, 公共套装正词, ' +
    '公共变种正词, 公共视角正词, 变种视角正词, 角色追加正, 微笑词');
  assert.equal(appended.negative, '公共负词, 变种负词, 视角负词, 变种视角负词, 角色追加负');
  assert.equal(appended.appearance.hair, '角色覆盖发');
  assert.equal(appended.appearance.expressionId, 'face-smile');

  const replaced = api.resolveLook(replaceActor, baseLook, expressions, shared);
  assert.equal(replaced.positive, '普通角色二, 固定-二, 成年, 变种其他, 角色替换正');
  assert.equal(replaced.negative, '角色替换负');
  assert.equal(replaced.appearance.hair, '');
  assert.equal(replaced.appearance.age, '成年');
  assert.equal(replaced.appearance.accessories, '');
  assert.equal(replaced.appearance.other, '变种其他');
  assert.equal(replaced.appearance.expressionId, '');

  const repeated = api.resolveLook(appendActor, baseLook, expressions, shared);
  assert.equal(repeated.positive, appended.positive);
  assert.equal(shared.sets[0].styles[0].views[0].other, '变种其他');
  assert.equal(shared.sets[0].previews[0].id, 'pv-pub-set');
});

test('resolveLook isolates independent copies and rejects foreign shared IDs for ordinary roles', () => {
  const {api} = loadWardrobe();
  const shared = publicWardrobe();
  const copy = savedCopy('nc-copy', '普通独立副本', '独立副本正词');
  const owner = ordinaryActor([], [copy]);
  const other = ordinaryActor([], []);
  other.id = 'nc-other';
  other.title = '普通角色乙';

  const result = api.resolveLook(owner, {
    scope: 'shared',
    setId: 'nc-copy-set',
    styleId: 'nc-copy-style',
    viewId: 'nc-copy-view',
  }, [], shared);
  assert.equal(result.outfit.id, 'nc-copy-set');
  assert.equal(result.style.id, 'nc-copy-style');
  assert.equal(result.view.id, 'nc-copy-view');
  assert.match(result.positive, /独立副本正词, 普通独立副本变种词/);
  assert.doesNotMatch(result.positive, /公共套装正词/);

  const foreign = api.resolveLook(other, {scope: 'shared', setId: 'nc-copy-set'}, [], shared);
  assert.ok(foreign.missing.includes('套装'));
  assert.doesNotMatch(foreign.positive, /独立副本正词/);

  const publicResult = api.resolveLook(other, {scope: 'shared', setId: 'pub-set'}, [], shared);
  assert.equal(publicResult.outfit.id, 'pub-set');
  assert.throws(
    () => api.resolveLook(owner, {setId: 'legacy-private'}, [], shared),
    /原创角色/,
  );
});

test('mountWardrobe exposes public and saved tabs to ordinary roles without leaking exclusive outfits', async () => {
  const {api, document} = loadWardrobe();
  const shared = publicWardrobe();
  shared.sets.push({
    id: 'pub-second',
    title: '公共备用',
    mode: 'append',
    positive: '公共备用正词',
    previews: [preview('pv-pub-second')],
  });
  const ncCopy = savedCopy('nc', '普通独立副本', '普通独立副本正词');
  const ocCopy = savedCopy('oc', '原创独立副本', '原创独立副本正词');
  const normal = ordinaryActor([{
    setId: 'pub-set',
    override: {mode: 'append', positive: '普通公共同步覆盖'},
  }], [ncCopy]);
  const original = originalActor('oc-1', '原创甲', [{setId: 'pub-set'}], [ocCopy]);
  original.wardrobe.sets[0].positive = '原创专属正词';

  const publicSelections = [];
  const publicRoot = document.createElement('div');
  api.mountWardrobe(publicRoot, {
    characters: [normal, original],
    sharedWardrobe: shared,
    actorId: 'nc-1',
    tab: 'public',
    actions: selection => {
      publicSelections.push(selection);
      return [];
    },
  });
  assert.match(publicSelections.at(-1).positive, /普通公共同步覆盖/);
  assert.equal(publicSelections.at(-1).actor.id, 'nc-1');
  assert.equal(publicSelections.at(-1).outfit.id, 'pub-set');
  assert.equal(publicSelections.at(-1).look.scope, 'shared');
  assert.match(publicRoot.textContent, /公共礼服/);
  assert.match(publicRoot.textContent, /公共备用/);
  for (const hidden of ['普通旧专属', '原创专属私藏', '普通独立副本', '原创独立副本']) {
    assert.doesNotMatch(publicRoot.textContent, new RegExp(hidden));
  }

  const actorSelect = findRoleSelect(publicRoot, ['nc-1', 'oc-1']);
  assert.ok(actorSelect, '公共库存在普通角色时，角色选择器应同时包含普通角色与 OC');
  actorSelect.value = 'oc-1';
  await actorSelect.onchange();
  assert.equal(publicSelections.at(-1).actor.id, 'oc-1');
  assert.equal(publicSelections.at(-1).look.scope, 'shared');
  assert.doesNotMatch(publicSelections.at(-1).positive, /普通公共同步覆盖/);

  const savedSelections = [];
  const savedRoot = document.createElement('div');
  api.mountWardrobe(savedRoot, {
    characters: [normal, original],
    sharedWardrobe: shared,
    actorId: 'nc-1',
    tab: 'saved',
    actions: selection => {
      savedSelections.push(selection);
      return [];
    },
  });
  assert.equal(savedSelections.at(-1).actor.id, 'nc-1');
  assert.equal(savedSelections.at(-1).outfit.id, 'nc-set');
  assert.equal(savedSelections.at(-1).look.scope, 'shared');
  assert.match(savedRoot.textContent, /普通独立副本/);
  assert.doesNotMatch(savedRoot.textContent, /公共礼服|原创独立副本|普通旧专属/);

  const ocSelections = [];
  const ocRoot = document.createElement('div');
  api.mountWardrobe(ocRoot, {
    characters: [normal, original],
    sharedWardrobe: shared,
    actorId: 'oc-1',
    tab: 'oc',
    actions: selection => {
      ocSelections.push(selection);
      return [];
    },
  });
  assert.equal(ocSelections.at(-1).actor.id, 'oc-1');
  assert.equal(ocSelections.at(-1).outfit.id, 'oc-1-private');
  assert.equal(ocSelections.at(-1).look.scope, undefined);
  assert.match(ocRoot.textContent, /原创甲专属私藏/);
  assert.doesNotMatch(ocRoot.textContent, /公共礼服|原创独立副本|普通独立副本/);

  const hiddenSelections = [];
  const hiddenRoot = document.createElement('div');
  api.mountWardrobe(hiddenRoot, {
    characters: [normal, original],
    sharedWardrobe: shared,
    actorId: 'nc-1',
    tab: 'oc',
    actions: selection => {
      hiddenSelections.push(selection);
      return [];
    },
  });
  assert.doesNotMatch(hiddenRoot.textContent, /普通旧专属/);
  assert.ok(hiddenSelections.every(selection =>
    selection.outfit?.id !== 'legacy-private' && selection.actor.id === 'nc-1'));
});

test('copyOutfit rekeys sets, variants, views and previews and remaps view references', () => {
  const {shared} = loadWardrobe();
  const source = publicWardrobe().sets[0];
  const original = structuredClone(source);
  const look = {
    scope: 'shared',
    setId: 'pub-set',
    styleId: 'pub-style',
    viewId: 'pub-view',
    previewId: 'pv-pub-override',
  };
  const first = shared.copyOutfit(source, look);
  const second = shared.copyOutfit(source, look);

  assert.deepEqual(source, original);
  const ids = outfit => {
    const found = [outfit.id];
    for (const view of outfit.views || []) found.push(view.id, ...(view.previews || []).map(item => item.id));
    for (const style of outfit.styles || []) {
      found.push(style.id, ...(style.previews || []).map(item => item.id));
      for (const row of style.views || []) found.push(...(row.previews || []).map(item => item.id));
    }
    return found;
  };
  const sourceIds = ids(source);
  const copiedIds = ids(first.outfit);
  assert.equal(new Set(copiedIds).size, copiedIds.length);
  assert.equal(copiedIds.some(id => sourceIds.includes(id)), false);
  assert.equal(first.outfit.styles[0].views[0].viewId, first.outfit.views[0].id);
  assert.equal(first.selection.setId, first.outfit.id);
  assert.equal(first.selection.styleId, first.outfit.styles[0].id);
  assert.equal(first.selection.viewId, first.outfit.views[0].id);
  assert.equal(first.selection.previewId, first.outfit.styles[0].views[0].previews[0].id);
  assert.equal(first.selection.scope, undefined);
  assert.equal(ids(second.outfit).some(id => copiedIds.includes(id)), false);
});

test('manageShared links, unlinks, copies and publishes without mutating the source actor', async () => {
  const {ctx, shared} = loadWardrobe();
  const publicSet = publicWardrobe().sets[0];
  const existingLink = {setId: 'other-public'};
  const copy = savedCopy('kept', '已有副本', '已有正词');
  const actor = ordinaryActor([existingLink], [copy]);
  const actorBefore = structuredClone(actor);
  const outfitBefore = structuredClone(publicSet);
  const look = {
    scope: 'shared',
    setId: publicSet.id,
    styleId: 'pub-style',
    viewId: 'pub-view',
    previewId: 'pv-pub-override',
  };
  const choice = {actor, outfit: publicSet, look};
  const saves = [];
  const created = [];
  const save = (...args) => {
    saves.push(args);
    return args;
  };
  const create = outfit => created.push(outfit);

  await shared.manageShared('link', choice, {save, create});
  assert.deepEqual(actor, actorBefore);
  same(saves.at(-1)[1].links, [
    existingLink,
    {setId: publicSet.id},
  ]);
  assert.equal(saves.at(-1)[0], actor);
  assert.equal(saves.at(-1)[4], 'link');
  same(saves.at(-1)[1].sets, [copy]);

  const linkedActor = {...actor, sharedWardrobe: {
    sets: [copy],
    links: [{setId: publicSet.id, override: {mode: 'append', positive: '局部'}}, existingLink],
  }};
  let allow = false;
  ctx.confirm = () => allow;
  const beforeUnlink = saves.length;
  await shared.manageShared('unlink', {...choice, actor: linkedActor}, {save, create});
  assert.equal(saves.length, beforeUnlink);
  allow = true;
  await shared.manageShared('unlink', {...choice, actor: linkedActor}, {save, create});
  same(saves.at(-1)[1].links, [existingLink]);
  same(linkedActor.sharedWardrobe.links, [
    {setId: publicSet.id, override: {mode: 'append', positive: '局部'}},
    existingLink,
  ]);

  await shared.manageShared('copy', {...choice, link: undefined}, {save, create});
  const copySave = saves.at(-1);
  assert.equal(copySave[2], '复制套装');
  assert.equal(copySave[4], 'saved');
  assert.equal(copySave[3].scope, 'shared');
  assert.notEqual(copySave[3].setId, publicSet.id);
  assert.equal(copySave[3].viewId, copySave[1].sets[1].views[0].id);
  assert.equal(copySave[1].sets[0], copy);
  assert.equal(copySave[1].sets[1].styles[0].views[0].viewId, copySave[1].sets[1].views[0].id);

  allow = false;
  await shared.manageShared('publish', choice, {save, create});
  assert.equal(created.length, 0);
  allow = true;
  await shared.manageShared('publish', choice, {save, create});
  assert.equal(created.length, 1);
  assert.notEqual(created[0].id, publicSet.id);
  assert.equal(created[0].positive, publicSet.positive);
  assert.equal(created[0].styles[0].views[0].viewId, created[0].views[0].id);
  assert.deepEqual(publicSet, outfitBefore);
  assert.deepEqual(actor, actorBefore);
});
