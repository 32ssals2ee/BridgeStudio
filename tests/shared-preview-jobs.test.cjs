'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {setImmediate: settle} = require('node:timers/promises');

const COMBO_DIR = process.env.PV01_COMBO_SIM || '';
function sourceText(relative) {
  const direct = require.resolve('../' + relative);
  const simulated = COMBO_DIR && path.join(COMBO_DIR, path.basename(relative) + '.merged');
  return fs.readFileSync(simulated && fs.existsSync(simulated) ? simulated : direct, 'utf8');
}
const SOURCE = fs.readFileSync(require.resolve(
  '../plugins/creative_studio/static/preview-jobs.js'), 'utf8');
const WARDROBE_EDITOR = sourceText('plugins/creative_studio/static/wardrobe-editor.js');
const WARDROBE_EDITOR_OPTIONS = (() => {
  const match = WARDROBE_EDITOR.match(/export function openWardrobe\([^,]+,\{([^}]*)\}[^)]*\)/);
  return new Set((match?.[1] || '').split(',').map(part => part.trim().split('=')[0].trim()).filter(Boolean));
})();
const SHARED_WARDROBE_BASE =
  /export function resolveLook\(actor,look,expressions=\[\],sharedWardrobe\)/.test(
    sourceText('plugins/creative_studio/static/wardrobe.js')) &&
  ['doc', 'page', 'actor', 'target', 'initial', 'tab', 'current'].every(name => WARDROBE_EDITOR_OPTIONS.has(name)) &&
  /\bdoc\.sharedWardrobe\b/.test(WARDROBE_EDITOR);
const SHA = 'a'.repeat(64);

class FakeElement {
  constructor(tag = '', text = '') {
    this.tag = String(tag).toLowerCase();
    this.children = [];
    this.parent = null;
    this.attributes = {};
    this.dataset = {};
    this.className = '';
    this._classes = new Set();
    this._text = String(text);
    this.isConnected = true;
    this.open = false;
    this.checked = false;
    this.disabled = false;
    this.value = '';
    this.type = '';
    this.classList = {
      add: (...names) => names.forEach(name => this._classes.add(name)),
      contains: name => this._classes.has(name),
      toggle: (name, force) => {
        const active = force === undefined ? !this._classes.has(name) : !!force;
        if (active) this._classes.add(name);
        else this._classes.delete(name);
        return active;
      },
    };
  }

  get textContent() {
    if (this.children.length) return this.children.map(textOf).join(' ');
    return this._text;
  }

  set textContent(value) {
    for (const child of this.children) {
      if (child && typeof child === 'object') child.parent = null;
    }
    this.children = [];
    this._text = String(value);
  }

  get firstChild() {
    return this.children[0] || null;
  }

  _adopt(item) {
    if (item && typeof item === 'object') item.parent = this;
    return item;
  }

  append(...items) {
    for (const item of items) this.children.push(this._adopt(item));
    if (this.tag === 'select' && items.length && !this.value) {
      const option = items.find(item => item?.tag === 'option');
      if (option) this.value = option.value;
    }
  }

  prepend(...items) {
    const adopted = items.map(item => this._adopt(item));
    this.children.unshift(...adopted);
  }

  replaceChildren(...items) {
    for (const child of this.children) {
      if (child && typeof child === 'object') {
        child.parent = null;
        child.disconnect();
      }
    }
    this.children = [];
    this.append(...items);
  }

  removeChild(item) {
    const index = this.children.indexOf(item);
    if (index < 0) return item;
    this.children.splice(index, 1);
    if (item && typeof item === 'object') item.parent = null;
    return item;
  }

  replaceWith(item) {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index < 0) return;
    this.parent.children.splice(index, 1, this.parent._adopt(item));
    this.isConnected = false;
  }

  remove() {
    if (this.parent) this.parent.removeChild(this);
    this.disconnect();
  }

  disconnect() {
    this.isConnected = false;
    for (const child of this.children) {
      if (child && typeof child === 'object') child.disconnect();
    }
  }

  add(item) {
    this.append(item);
  }

  appendChild(item) {
    this.append(item);
    return item;
  }

  before() {}

  after() {}

  closest() {
    return null;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'open') this.open = true;
  }

  removeAttribute(name) {
    delete this.attributes[name];
    if (name === 'open') this.open = false;
  }

  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
    this.onclose?.();
  }

  getClientRects() {
    return this.open && this.isConnected ? [{}] : [];
  }

  addEventListener(name, fn) {
    this[`on${name}`] = fn;
  }

  focus() {
    this.focused = true;
  }

  scrollIntoView() {
    this.scrolledIntoView = true;
  }

  querySelector(selector) {
    return queryAll(this, selector)[0] || null;
  }

  querySelectorAll(selector) {
    return queryAll(this, selector);
  }
}

function textOf(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  return node.textContent;
}

function walk(root) {
  return [root, ...(root.children || []).filter(child => typeof child !== 'string').flatMap(walk)];
}

function matches(node, selector) {
  if (selector === 'img') return node.tag === 'img';
  if (selector === 'input') return node.tag === 'input';
  if (selector === 'details[open]') return node.tag === 'details' && node.open;
  if (selector.startsWith('.')) {
    return classNames(node).includes(selector.slice(1));
  }
  return node.tag === selector.toLowerCase();
}

function classNames(node) {
  return [...new Set([...String(node.className || '').split(/\s+/).filter(Boolean),
    ...(node._classes || [])])];
}

function queryAll(root, selector) {
  return walk(root).slice(1).filter(node => matches(node, selector));
}

class FakeOption extends FakeElement {
  constructor(text, value) {
    super('option', text);
    this.value = value;
  }
}

function fakeDocument() {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const document = {
    head,
    body,
    hidden: false,
    createElement: tag => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: id => [head, body].flatMap(walk)
      .find(node => node.id === id) || null,
  };
  return {document, head, body};
}

function find(root, predicate) {
  return walk(root).find(node => typeof node !== 'string' && predicate(node));
}

function findButton(root, label) {
  const found = find(root, node => node.tag === 'button' &&
    textOf(node).replace(/\s+/g, ' ').trim() === label);
  assert.ok(found, '缺少按钮：' + label);
  return found;
}

function maybeButton(root, label) {
  return find(root, node => node.tag === 'button' &&
    textOf(node).replace(/\s+/g, ' ').trim() === label);
}

function choice(root, label) {
  const holder = find(root, node => node.tag === 'label' &&
    classNames(node).includes('pvChoice') && textOf(node).includes(label));
  assert.ok(holder, '缺少复选项：' + label);
  return holder.children.find(child => child?.tag === 'input');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return {promise, resolve, reject};
}

function loadModule(options = {}) {
  const {document, head, body} = options.document
    ? {document: options.document, head: options.document.head, body: options.document.body}
    : fakeDocument();
  const calls = [];
  const timers = [];
  let timerId = 0;
  let uuid = 0;
  const api = options.api || (async (path, request) => {
    calls.push({path, body: JSON.parse(request.body)});
    throw Error('unexpected API call');
  });
  const ctx = {
    document,
    Option: FakeOption,
    URLSearchParams,
    console,
    structuredClone,
    crypto: {randomUUID: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}`},
    confirm: () => true,
    setTimeout: (fn, delay) => {
      timers.push({id: ++timerId, fn, delay, cleared: false});
      return timerId;
    },
    clearTimeout: id => {
      const timer = timers.find(item => item.id === id);
      if (timer) timer.cleared = true;
    },
    BridgeSDK: {api},
    window: {},
  };
  if (options.loadViewer) ctx.__loadViewer = options.loadViewer;
  ctx.window = ctx;
  ctx.parent = ctx;
  ctx.globalThis = ctx;
  const commands = [];
  assert.match(SOURCE, /await import\('\/static\/library-viewer\.js'\)/);
  const instrumented = SOURCE
    .replace("await import('/static/library-viewer.js')", 'await __loadViewer()')
    .replace(/^export\s+/gm, '') +
    '\nglobalThis.__preview={fillCovers,wardrobeTarget,actorEntries,openPreviews,openActors,fileURL,showImage};';
  vm.createContext(ctx);
  if (!options.loadViewer) {
    vm.runInContext("globalThis.__loadViewer=async()=>{throw new TypeError('viewer unavailable')}", ctx);
  }
  vm.runInContext(instrumented, ctx, {filename: 'preview-jobs.js'});
  return {
    api: ctx.__preview,
    ctx,
    document,
    head,
    body,
    calls,
    timers,
    commands,
    setTimer(fn) {
      fn();
    },
  };
}

function target(kind, id) {
  return kind === 'character'
    ? {kind, actorId: id}
    : {kind:'style', recipe:{scope:'local', recipe_id:id, version:'v1'}};
}

function workRef(id, index = 0) {
  return {
    work_id: '00000000000000000000000000000001:' + index,
    role: 'formal_preview',
    sha256: SHA,
  };
}

const plain = value => JSON.parse(JSON.stringify(value));

test('wardrobe targets whitelist stable identity and shared scope without mutating the look', () => {
  const loaded = loadModule();
  const look = {setId:'set-a', styleId:'style-a', viewId:'view-a', scope:'shared',
    hair:'银发', expressionId:'smile', previewId:'ignored'};
  const before = structuredClone(look);
  assert.deepEqual(plain(loaded.api.wardrobeTarget({id:'oc-a'}, look)), {
    kind:'wardrobe', actorId:'oc-a',
    look:{setId:'set-a', styleId:'style-a', viewId:'view-a', scope:'shared'},
  });
  assert.deepEqual(look, before);
  assert.deepEqual(plain(loaded.api.wardrobeTarget({id:'oc-b'}, {setId:'raw'})), {
    kind:'wardrobe', actorId:'oc-b', look:{setId:'raw'},
  });
});

test('actor entries enumerate only OC private, copied and linked shared wardrobes', () => {
  const loaded = loadModule();
  const actors = [
    {
      id:'oc-a', title:'角色甲', oc:true,
      wardrobe:{sets:[{
        id:'private-set', title:'专属',
        styles:[{id:'private-style', title:'礼服', views:[{viewId:'side'}]}, {id:'other-style', title:'便装'}],
        views:[{id:'front', title:'正面'}, {id:'side', title:'侧面'}],
      }]},
      sharedWardrobe:{
        sets:[{id:'copy-set', title:'独立公共副本', styles:[{id:'copy-style', title:'变种'}], views:[]}],
        links:[{setId:'linked-set', override:{positive:'局部覆盖'}}, {setId:'missing'}],
      },
    },
    {id:'normal', title:'普通角色', oc:false, wardrobe:{sets:[{id:'ignored'}]}},
  ];
  const shared = {sets:[{
    id:'linked-set', title:'公共关联',
    styles:[{id:'linked-style', title:'星礼服', views:[{viewId:'rear'}]}],
    views:[{id:'rear', title:'背面'}],
  }]};
  const input = structuredClone({actors, shared});
  const entries = loaded.api.actorEntries(actors, shared);
  assert.deepEqual(JSON.parse(JSON.stringify({actors, shared})), input);

  assert.equal(entries.some(entry => entry.target.actorId === 'normal'), false);
  assert.deepEqual(plain(entries.map(entry => entry.target)), [
    {kind:'character', actorId:'oc-a'},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'private-set'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'private-set', styleId:'private-style'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'private-set', styleId:'other-style'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'private-set', viewId:'front'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'private-set', viewId:'side'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'private-set', styleId:'private-style', viewId:'side'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'copy-set', scope:'shared'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'copy-set', styleId:'copy-style', scope:'shared'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'linked-set', scope:'shared'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'linked-set', styleId:'linked-style', scope:'shared'}},
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'linked-set', viewId:'rear', scope:'shared'}},
    {kind:'wardrobe', actorId:'oc-a',
      look:{setId:'linked-set', styleId:'linked-style', viewId:'rear', scope:'shared'}},
  ]);
  assert.equal(entries[0].title, '角色甲');
  assert.equal(entries.at(-1).title, '角色甲 · 公共关联 · 星礼服 · 背面');
});

test('fillCovers fetches connected covers in bounded pages and writes exact work references', async () => {
  const requests = [];
  const loaded = loadModule({api: async (path, request) => {
    const body = JSON.parse(request.body);
    requests.push({path, body});
    return {albums: body.targets.map((row, index) => ({
      key: 'album-' + row.actorId,
      busy: false,
      images: [{workRef:workRef(row.actorId, index), locked:false}],
      workRefs: [workRef(row.actorId, index), workRef(row.actorId, index + 50)],
    }))};
  }});
  const entries = Array.from({length:51}, (_, index) => {
    const root = new FakeElement('div');
    root.replaceChildren('placeholder');
    return {root, title:'角色 ' + index, target:{kind:'character', actorId:'actor-' + index}};
  });
  await loaded.api.fillCovers(entries);
  assert.deepEqual(requests.map(item => item.body.targets.length), [50, 1]);
  assert.equal(requests.every(item => item.path === '/api/creative_studio/previews'), true);
  assert.equal(requests.every(item => item.body.action === 'covers'), true);

  const first = requests[0].body.targets[0];
  const image = entries[0].root.children[0];
  assert.equal(image.tag, 'img');
  assert.equal(image.parent, entries[0].root);
  assert.deepEqual(JSON.parse(image.dataset.workRef), workRef('actor-0', 0));
  assert.deepEqual(JSON.parse(image.dataset.workRefs),
    [workRef('actor-0', 0), workRef('actor-0', 50)]);
  assert.equal(image.dataset.viewerScene, 'character');
  assert.equal(image.src,
    '/api/creative_studio/preview-file?work_id=00000000000000000000000000000001%3A0&role=formal_preview&' +
    'sha256=' + SHA + '&size=320');
  assert.equal(image.dataset.studioOriginal,
    '/api/creative_studio/preview-file?work_id=00000000000000000000000000000001%3A0&role=formal_preview&sha256=' +
    SHA);
  assert.equal(first.actorId, 'actor-0');
  image.onerror();
  assert.equal(entries[0].root.children[0].tag, 'span');
  assert.equal(textOf(entries[0].root.children[0]), '预览不可用 · 角色 0');
});

test('fillCovers preserves manual placeholders unless an explicit locked cover exists', async () => {
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    return {albums: body.targets.map(row => {
      if (row.actorId === 'empty') return {key:row.actorId, busy:false, images:[]};
      return {key:row.actorId, busy:false,
        images:[{workRef:workRef(row.actorId), locked:row.actorId === 'manual-locked'}]};
    })};
  }});
  const plain = new FakeElement('div');
  plain.replaceChildren('placeholder');
  const manual = new FakeElement('div');
  const manualImg = new FakeElement('img');
  manual.replaceChildren(manualImg);
  const locked = new FakeElement('div');
  const lockedOld = new FakeElement('img');
  locked.replaceChildren(lockedOld);
  const empty = new FakeElement('div');
  empty.replaceChildren('keep');
  const insert = new FakeElement('div');
  const old = new FakeElement('img');
  const label = new FakeElement('span', 'name');
  insert.replaceChildren(old, label);
  const prepend = new FakeElement('div');
  const keep = new FakeElement('span', 'initial');
  prepend.replaceChildren(keep);
  const late = new FakeElement('div');
  late.replaceChildren('stale');
  late.isConnected = false;

  await loaded.api.fillCovers([
    {root:plain,title:'普通',target:target('character', 'plain')},
    {root:manual,title:'手工',manual:true,target:target('character', 'manual')},
    {root:locked,title:'锁定',manual:true,target:target('character', 'manual-locked')},
    {root:empty,title:'空',target:target('character', 'empty')},
    {root:insert,title:'替换输入',insert:true,target:target('character', 'insert')},
    {root:prepend,title:'前置输入',insert:true,target:target('character', 'prepend')},
    {root:late,title:'迟到',target:target('character', 'late')},
  ]);

  assert.equal(plain.children.length, 1);
  assert.equal(plain.children[0].tag, 'img');
  assert.equal(manual.children[0], manualImg);
  assert.equal(locked.children[0].tag, 'img');
  assert.notEqual(locked.children[0], lockedOld);
  assert.equal(empty.children[0], 'keep');
  assert.equal(insert.children[1], label);
  assert.notEqual(insert.children[0], old);
  assert.equal(prepend.children.length, 2);
  assert.equal(prepend.children[0].tag, 'img');
  assert.equal(prepend.children[1], keep);
  assert.deepEqual(late.children, ['stale']);
});

test('fillCovers ignores a cover that arrives after its wardrobe detail stage was replaced', async () => {
  const response = deferred();
  const loaded = loadModule({api: async () => await response.promise});
  const root = new FakeElement('div');
  root.replaceChildren('old stage');
  const pending = loaded.api.fillCovers([
    {root, title:'套装甲', target:target('character', 'oc-a'), insert:true},
  ]);
  await settle();
  root.disconnect();
  response.resolve({albums:[{
    key:'album-a', images:[{workRef:workRef('late-cover'), locked:false}], workRefs:[workRef('late-cover')],
  }]});
  await pending;
  assert.deepEqual(root.children, ['old stage']);
});

test('image clicks build viewer items from the album and ignore a closed trigger', async () => {
  const calls = [];
  const loaded = loadModule({loadViewer: async () => ({
    openViewer: async (items, index, trigger) => calls.push({items, index, trigger}),
  })});
  const trigger = new FakeElement('button');
  const images = [
    {workRef:workRef('one', 0), locked:true, width:100, height:100},
    {workRef:workRef('two', 1), locked:false, width:200, height:100},
  ];
  const entry = {title:'套装 · 正面', target:{kind:'wardrobe', actorId:'oc-a', look:{setId:'set-a'}}};
  await loaded.api.showImage(images, 1, entry, trigger);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].index, 1);
  assert.equal(calls[0].trigger, trigger);
  assert.deepEqual(plain(calls[0].items), [
    {title:'套装 · 正面', workRef:workRef('one', 0), scene:'wardrobe'},
    {title:'套装 · 正面', workRef:workRef('two', 1), scene:'wardrobe'},
  ]);

  const pending = deferred();
  const late = loadModule({loadViewer: async () => await pending.promise});
  const staleTrigger = new FakeElement('button');
  const opening = late.api.showImage(images, 0, entry, staleTrigger);
  await new Promise(resolve => setImmediate(resolve));
  staleTrigger.isConnected = false;
  let opened = 0;
  pending.resolve({openViewer: async () => {opened++;}});
  await opening;
  assert.equal(opened, 0);
});

test('image clicks use the parent StudioImages fallback only when the viewer module is unavailable', async () => {
  const opened = [];
  const loaded = loadModule();
  loaded.ctx.parent.StudioImages = {
    open: (url, title) => opened.push({url, title}),
  };
  const trigger = new FakeElement('button');
  await loaded.api.showImage(
    [{workRef:workRef('fallback', 0)}], 0,
    {title:'套装甲', target:{kind:'wardrobe', actorId:'oc-a'}}, trigger);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url,
    '/api/creative_studio/preview-file?work_id=00000000000000000000000000000001%3A0' +
    '&role=formal_preview&sha256=' + SHA);
  assert.equal(opened[0].title, '套装甲');

  const failed = loadModule({loadViewer: async () => {throw Error('syntax broke');}});
  failed.ctx.parent.StudioImages = {open: () => assert.fail('non-TypeError must not fall back')};
  await assert.rejects(
    failed.api.showImage([{workRef:workRef('broken', 0)}], 0,
      {title:'甲', target:{kind:'wardrobe', actorId:'oc-a'}}, new FakeElement('button')),
    /syntax broke/,
  );
});

test('preview dialog defaults to missing only and rejects an empty range before inspection', async () => {
  let inspected = 0;
  let listRequests = 0;
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    if (body.action === 'list') {
      listRequests++;
      return {albums:body.targets.map((row, index) => ({
        key:'album-' + index, images:[], busy:false,
      })), batches:[]};
    }
    throw Error('unexpected ' + body.action);
  }});
  const entries = [{title:'角色甲', target:target('character', 'oc-a')}];
  const dialog = loaded.api.openPreviews(entries, async () => {
    inspected++;
    return {workflow:'wf', params:{steps:20}};
  });
  await settle();
  assert.equal(listRequests, 1);
  assert.equal(choice(dialog, '缺图').checked, true);
  assert.equal(choice(dialog, '已有图').checked, false);
  assert.equal(find(dialog, node => node.tag === 'select').value, 'append');
  assert.match(textOf(find(dialog, node => classNames(node).includes('pvNote'))), /已选 1 \/ 1 项/);

  choice(dialog, '缺图').checked = false;
  choice(dialog, '缺图').onchange();
  await findButton(dialog, '预览计划').onclick();
  assert.equal(inspected, 0);
  assert.equal(find(dialog, node => classNames(node).includes('pvError')).textContent,
    '请至少选择一种预览范围');
  dialog.close();
});

test('plan and confirmed submit keep one body and operation id, then refresh changed covers', async () => {
  const requests = [];
  const albums = [
    {key:'album-a', images:[], busy:false},
    {key:'album-b', images:[], busy:false},
  ];
  const loaded = loadModule({api: async (path, request) => {
    const body = JSON.parse(request.body);
    requests.push({path, body});
    if (body.action === 'list') return {albums, batches:[]};
    if (body.action === 'plan') return {
      target:'instance-a', workflow:'wf-a', token:'plan-token', skipped:[{reason:'范围外'}],
      items:[
        {key:'album-a', title:'角色甲', style:'水墨', existing:false,
          replacing:0, positive:'人物\n画风词', negative:'低质'},
        {key:'album-b', title:'角色乙', style:'', existing:false,
          replacing:0, positive:'第二正向'},
      ],
    };
    if (body.action === 'submit') return {operation_id:body.operation_id};
    throw Error('unexpected ' + body.action);
  }});
  let inspected = 0;
  let closed = 0;
  const inspectedValue = {workflow:'wf-a', params:{steps:28, seed:'-1'}, rev:7};
  const entry = {title:'角色甲', target:target('character', 'oc-a')};
  const second = {title:'角色乙', target:target('character', 'oc-b')};
  const dialog = loaded.api.openPreviews([entry, second], async () => {
    inspected++;
    return structuredClone(inspectedValue);
  }, () => closed++);
  await settle();

  await findButton(dialog, '预览计划').onclick();
  await settle();
  assert.equal(inspected, 1);
  const plan = requests.find(item => item.body.action === 'plan');
  assert.deepEqual(plan.body, {
    workflow:'wf-a', params:{steps:28, seed:'-1'}, rev:7,
    includeMissing:true, includeExisting:false, mode:'append',
    targets:[entry.target, second.target], action:'plan',
  });
  assert.match(textOf(find(dialog, node => classNames(node).includes('pvReview'))), /角色甲/);
  assert.match(textOf(find(dialog, node => classNames(node).includes('pvReview'))), /跳过 1 项/);
  assert.ok(maybeButton(dialog, '试跑首项'));
  assert.ok(maybeButton(dialog, '确认补图 2 项'));

  await findButton(dialog, '确认补图 2 项').onclick();
  await settle();
  assert.equal(inspected, 2);
  const submit = requests.find(item => item.body.action === 'submit');
  assert.equal(submit.body.token, 'plan-token');
  assert.equal(submit.body.confirm, true);
  assert.equal(submit.body.operation_id, '00000000-0000-4000-8000-000000000001');
  assert.deepEqual(submit.body.targets, [entry.target, second.target]);
  assert.deepEqual(submit.body.params, inspectedValue.params);
  assert.equal(requests.filter(item => item.body.action === 'list').length, 2);
  dialog.close();
  assert.equal(closed, 1);
});

test('a stale workbench snapshot blocks submission and changed mode clears the old plan', async () => {
  const requests = [];
  let workbench = {workflow:'wf', params:{steps:8}, rev:1};
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    requests.push(body);
    if (body.action === 'list') return {
      albums:body.targets.map((row, index) => ({key:'album-' + index, images:[], busy:false})), batches:[],
    };
    return {target:'inst', workflow:'wf', token:'t',
      items:[{key:'album-0', title:'甲', positive:'正向'},
        {key:'album-1', title:'乙', positive:'正向'}], skipped:[]};
  }});
  const dialog = loaded.api.openPreviews(
    [{title:'甲', target:target('character', 'oc-a')},
      {title:'乙', target:target('character', 'oc-b')}],
    async () => structuredClone(workbench),
  );
  await settle();
  await findButton(dialog, '预览计划').onclick();
  assert.ok(maybeButton(dialog, '确认补图 2 项'));
  const mode = find(dialog, node => node.tag === 'select');
  mode.value = 'replace';
  mode.onchange();
  assert.equal(maybeButton(dialog, '确认补图 2 项'), undefined);
  assert.equal(textOf(find(dialog, node => classNames(node).includes('pvReview'))), '');

  await findButton(dialog, '预览计划').onclick();
  workbench = {workflow:'wf', params:{steps:10}, rev:1};
  await findButton(dialog, '确认补图 2 项').onclick();
  assert.equal(requests.some(body => body.action === 'submit'), false);
  assert.match(find(dialog, node => classNames(node).includes('pvError')).textContent,
    /创作台已变化，请重新预览计划/);
  dialog.close();
});

test('trial narrows a multi-item plan to its first album and rejects a changed first item', async () => {
  const requests = [];
  let planCount = 0;
  let changed = false;
  const rowA = {key:'album-a', title:'甲', positive:'甲正向', style:'', existing:false};
  const rowB = {key:'album-b', title:'乙', positive:'乙正向', style:'', existing:false};
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    requests.push(body);
    if (body.action === 'list') return {
      albums:[{key:'album-a', images:[], busy:false}, {key:'album-b', images:[], busy:false}], batches:[],
    };
    if (body.action === 'plan') {
      planCount++;
      if (planCount === 1) return {target:'inst', workflow:'wf', token:'full',
        items:[rowA,rowB], skipped:[]};
      return {target:'inst', workflow:'wf', token:'trial',
        items:[changed ? {...rowA, positive:'已变化'} : rowA], skipped:[]};
    }
    return {operation_id:body.operation_id};
  }});
  const entries = [
    {title:'甲', target:target('character', 'oc-a')},
    {title:'乙', target:target('character', 'oc-b')},
  ];
  const dialog = loaded.api.openPreviews(entries, async () => ({
    workflow:'wf', params:{steps:20}, rev:2,
  }));
  await settle();
  await findButton(dialog, '预览计划').onclick();
  await findButton(dialog, '试跑首项').onclick();
  const trial = requests.filter(body => body.action === 'plan').at(-1);
  assert.deepEqual(trial.targets, [entries[0].target]);
  const submit = requests.find(body => body.action === 'submit');
  assert.equal(submit.token, 'trial');
  assert.deepEqual(submit.targets, [entries[0].target]);
  dialog.close();

  requests.length = 0;
  planCount = 0;
  changed = true;
  const second = loaded.api.openPreviews(entries, async () => ({
    workflow:'wf', params:{steps:20}, rev:2,
  }));
  await settle();
  await findButton(second, '预览计划').onclick();
  await findButton(second, '试跑首项').onclick();
  assert.equal(requests.some(body => body.action === 'submit'), false);
  assert.match(find(second, node => classNames(node).includes('pvError')).textContent,
    /首项发生变化，请重新预览计划/);
  second.close();
});

test('double confirmation is ignored while one submit is in flight', async () => {
  const pending = deferred();
  const requests = [];
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    requests.push(body);
    if (body.action === 'list') return {
      albums:[{key:'album-a', images:[], busy:false}, {key:'album-b', images:[], busy:false}], batches:[],
    };
    if (body.action === 'plan') return {
      target:'inst', workflow:'wf', token:'t',
      items:[{key:'album-a', title:'甲', positive:'正向'}, {key:'album-b', title:'乙', positive:'正向'}],
      skipped:[],
    };
    return pending.promise;
  }});
  const dialog = loaded.api.openPreviews(
    [{title:'甲', target:target('character', 'oc-a')},
      {title:'乙', target:target('character', 'oc-b')}],
    async () => ({workflow:'wf', params:{}, rev:1}),
  );
  await settle();
  await findButton(dialog, '预览计划').onclick();
  const confirm = findButton(dialog, '确认补图 2 项');
  const first = confirm.onclick();
  await settle();
  assert.equal(requests.filter(body => body.action === 'submit').length, 1);
  const second = confirm.onclick();
  assert.equal(requests.filter(body => body.action === 'submit').length, 1);
  assert.equal(textOf(find(dialog, node => classNames(node).includes('pvContent'))).length > 0, true);
  pending.resolve({operation_id:'ok'});
  await Promise.all([first, second]);
  await settle();
  dialog.close();
});

test('page controls select only the current page and never mix targets', async () => {
  const requested = [];
  const entries = Array.from({length:51}, (_, index) => ({
    title:'角色 ' + index,
    target:target('character', 'oc-' + index),
  }));
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    requested.push(body.targets);
    return {albums:body.targets.map((row, index) => ({
      key:'album-' + row.actorId, images:[], busy:false,
    })), batches:[]};
  }});
  const dialog = loaded.api.openPreviews(entries, async () => ({
    workflow:'wf', params:{}, rev:1,
  }));
  await settle();
  assert.equal(requested[0].length, 50);
  assert.deepEqual(requested[0], entries.slice(0, 50).map(entry => entry.target));
  assert.equal(findButton(dialog, '上一页').disabled, true);
  assert.equal(findButton(dialog, '下一页').disabled, false);
  const notes = walk(dialog).filter(node => classNames(node).includes('pvNote')).map(textOf).join(' | ');
  assert.match(notes, /已选 50 \/ 50 项/);

  await findButton(dialog, '全选 / 清空').onclick();
  assert.equal(findButton(dialog, '预览计划').disabled, true);
  await findButton(dialog, '全选 / 清空').onclick();
  assert.equal(findButton(dialog, '预览计划').disabled, false);
  await findButton(dialog, '下一页').onclick();
  await settle();
  assert.equal(requested.at(-1).length, 1);
  assert.deepEqual(requested.at(-1), [entries[50].target]);
  assert.equal(findButton(dialog, '上一页').disabled, false);
  assert.equal(findButton(dialog, '下一页').disabled, true);
  dialog.close();
});

test('late list replies cannot overwrite a newer page', async () => {
  let list = 0;
  const first = deferred();
  const second = deferred();
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    if (body.action !== 'list') throw Error('unexpected');
    list++;
    return list === 1 ? first.promise : second.promise;
  }});
  const dialog = loaded.api.openPreviews(
    [{title:'甲', target:target('character', 'oc-a')}],
    async () => ({workflow:'wf', params:{}, rev:1}),
  );
  await settle();
  const refresh = findButton(dialog, '刷新进度');
  const newer = refresh.onclick();
  second.resolve({
    albums:[{key:'album-a', images:[{workRef:workRef('new'), locked:false}], busy:false}],
    batches:[],
  });
  await newer;
  await settle();
  first.resolve({
    albums:[{key:'album-a', images:[{workRef:workRef('old'), locked:false}], busy:false}],
    batches:[],
  });
  await settle();
  const image = find(dialog, node => node.tag === 'img');
  assert.deepEqual(JSON.parse(image.dataset.workRef), workRef('new'));
  assert.equal(find(dialog, node => classNames(node).includes('pvError')).textContent, '');
  dialog.close();
});

test('closing while a list is pending drops the reply and reuses one stylesheet on reopen', async () => {
  const pending = [];
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    const wait = deferred();
    pending.push(wait);
    await wait.promise;
    return {
      albums:body.targets.map(() => ({key:'album-a', images:[], busy:false})),
      batches:[],
    };
  }});
  let closed = 0;
  const first = loaded.api.openPreviews(
    [{title:'甲', target:target('character', 'oc-a')}],
    async () => ({workflow:'wf', params:{}, rev:1}),
    () => closed++,
  );
  await settle();
  assert.equal(pending.length, 1);
  first.close();
  assert.equal(first.isConnected, false);
  pending[0].resolve();
  await settle();
  assert.equal(closed, 0);
  assert.equal(loaded.document.getElementById('pvStyles') !== null, true);

  const second = loaded.api.openPreviews(
    [{title:'甲', target:target('character', 'oc-a')}],
    async () => ({workflow:'wf', params:{}, rev:1}),
  );
  await settle();
  pending[1].resolve();
  await settle();
  assert.equal(queryAll(loaded.head, 'link').filter(node => node.id === 'pvStyles').length, 1);
  assert.equal(second.open, true);
  second.close();
});

test('frontend requests and media URLs use the host withToken wrapper when present', async () => {
  const seen = [];
  let paused = false;
  const loaded = loadModule({api: async (path, request) => {
    seen.push(path);
    const body = JSON.parse(request.body);
    if (body.action === 'covers') return {albums:[{
      key:'album-a', images:[{workRef:workRef('a'), locked:false}], workRefs:[workRef('a')],
    }]};
    if (body.action === 'list') return {
      albums:[{key:'album-a', images:[], busy:false}],
      batches:[{operation_id:'op', created:1, finished:false, paused, cancel_requested:false,
        items:[{job_id:'job', preview_status:'running', title:'角色甲'}]}],
    };
    if (body.action === 'pause') {
      paused = true;
      return {ok:true};
    }
    throw Error('unexpected ' + body.action);
  }});
  loaded.ctx.withToken = path => '/token?target=' + encodeURIComponent(path);
  const root = new FakeElement('div');
  root.replaceChildren('placeholder');
  await loaded.api.fillCovers([{root, title:'角色甲', target:target('character', 'oc-a')}]);
  assert.equal(seen[0].startsWith('/token?target='), true);
  assert.equal(decodeURIComponent(seen[0].split('target=')[1]),
    '/api/creative_studio/previews');
  const image = root.children[0];
  assert.equal(image.src.startsWith('/token?target='), true);
  assert.equal(decodeURIComponent(image.src.split('target=')[1]),
    '/api/creative_studio/preview-file?' +
    'work_id=00000000000000000000000000000001%3A0&role=formal_preview&sha256=' + SHA + '&size=320');
  assert.equal(image.dataset.studioOriginal.startsWith('/token?target='), true);

  const dialog = loaded.api.openPreviews(
    [{title:'角色甲', target:target('character', 'oc-a')}],
    async () => ({workflow:'wf', params:{}, rev:1}),
  );
  await settle();
  assert.equal(decodeURIComponent(seen.at(-1).split('target=')[1]),
    '/api/creative_studio/previews');
  await findButton(dialog, '暂停').onclick();
  const control = seen.find(path => decodeURIComponent(path).includes('/api/batches/control'));
  assert.ok(control);
  assert.equal(control.startsWith('/token?target='), true);
  dialog.close();
});

test('polling follows running batches, stops when paused, resumes after control, and skips hidden loads', async () => {
  let paused = false;
  let listCalls = 0;
  const loaded = loadModule({api: async (path, request) => {
    const body = JSON.parse(request.body);
    if (body.action === 'list') {
      listCalls++;
      return {
        albums:[{key:'album-a', images:[], busy:false}],
        batches:[{operation_id:'op', created:1, finished:false, paused,
          cancel_requested:false,
          items:[{job_id:'job', preview_status:'running', title:'角色甲'}]}],
      };
    }
    if (body.action === 'pause' || body.action === 'resume') {
      assert.equal(path, '/api/batches/control');
      paused = body.action === 'pause';
      return {ok:true};
    }
    throw Error('unexpected ' + body.action);
  }});
  const active = () => loaded.timers.filter(item => !item.cleared);
  const dialog = loaded.api.openPreviews(
    [{title:'角色甲', target:target('character', 'oc-a')}],
    async () => ({workflow:'wf', params:{}, rev:1}),
  );
  await settle();
  assert.equal(listCalls, 1);
  assert.equal(active().length, 1);
  assert.equal(active()[0].delay, 3000);

  loaded.document.hidden = true;
  await active()[0].fn();
  await settle();
  assert.equal(listCalls, 1);
  assert.equal(active().length, 1);

  loaded.document.hidden = false;
  await active()[0].fn();
  await settle();
  assert.equal(listCalls, 2);
  assert.equal(active().length, 1);

  await findButton(dialog, '暂停').onclick();
  assert.equal(listCalls, 3);
  assert.equal(active().length, 0);
  await findButton(dialog, '继续补图').onclick();
  assert.equal(listCalls, 4);
  assert.equal(active().length, 1);
  dialog.close();
  assert.equal(active().length, 0);
});

test('cover locking, order, remove and retry preserve confirmation and exact requests', async () => {
  const requests = [];
  let confirmed = false;
  const covers = [
    {workRef:workRef('locked', 0), locked:true},
    {workRef:workRef('middle', 1), locked:false},
    {workRef:workRef('last', 2), locked:false},
  ];
  const batches = [{
    operation_id:'op-old', created:1700000000, finished:false, paused:false, cancel_requested:false,
    items:[
      {job_id:'job-ok', preview_status:'done', title:'已保存', cleanup:'retained'},
      {job_id:'job-fail', preview_status:'failed', title:'失败', code:'comfy_error'},
      {job_id:'job-error', preview_status:'error', title:'保存失败'},
      {job_id:'job-collect', preview_status:'collect', title:'保存中'},
    ],
  }];
  const loaded = loadModule({api: async (path, request) => {
    const body = JSON.parse(request.body);
    requests.push({path, body});
    if (body.action === 'list') return {
      albums:[{key:'album-a', images:covers, busy:false}], batches,
    };
    if (body.action === 'covers') return {albums:[{key:'album-a', images:covers, busy:false}]};
    if (['pin','unpin','earlier','later','remove'].includes(body.action)) return {ok:true};
    if (body.action === 'pause' || body.action === 'resume' || body.action === 'cancel') return {ok:true};
    if (body.action === 'retry') return {ok:true};
    throw Error('unexpected ' + body.action);
  }});
  loaded.ctx.confirm = message => {
    assert.match(message, /移除|取消本批/);
    return confirmed;
  };
  const dialog = loaded.api.openPreviews(
    [{title:'甲', target:target('character', 'oc-a')}],
    async () => ({workflow:'wf', params:{}, rev:1}),
  );
  await settle();

  const tiles = walk(dialog).filter(node => classNames(node).includes('pvTile'));
  assert.equal(tiles.length, 3);
  assert.equal(maybeButton(tiles[0], '解锁封面').disabled, false);
  assert.equal(maybeButton(tiles[0], '前移').disabled, true);
  assert.equal(maybeButton(tiles[0], '后移').disabled, true);
  assert.equal(maybeButton(tiles[0], '移除').disabled, true);
  assert.equal(maybeButton(tiles[1], '锁为封面').disabled, false);
  assert.equal(maybeButton(tiles[1], '前移').disabled, true);
  assert.equal(maybeButton(tiles[1], '后移').disabled, false);
  assert.equal(maybeButton(tiles[1], '移除').disabled, false);

  await maybeButton(tiles[1], '锁为封面').onclick();
  const pin = requests.find(item => item.body.action === 'pin');
  assert.deepEqual(pin, {
    path:'/api/creative_studio/previews',
    body:{action:'pin', workRef:workRef('middle', 1)},
  });
  assert.equal(requests.filter(item => item.body.action === 'list').length, 2);

  confirmed = false;
  await maybeButton(tiles[1], '移除').onclick();
  assert.equal(requests.some(item => item.body.action === 'remove'), false);
  confirmed = true;
  await maybeButton(tiles[1], '移除').onclick();
  assert.deepEqual(requests.filter(item => item.body.action === 'remove').at(-1).body,
    {action:'remove', workRef:workRef('middle', 1)});

  await findButton(dialog, '暂停').onclick();
  const pause = requests.find(item => item.body.action === 'pause');
  assert.deepEqual(pause.body, {action:'pause', operation_id:'op-old'});
  assert.equal(pause.path, '/api/batches/control');
  confirmed = false;
  await findButton(dialog, '取消本批').onclick();
  assert.equal(requests.filter(item => item.body.action === 'cancel').length, 0);
  confirmed = true;
  await findButton(dialog, '取消本批').onclick();
  assert.deepEqual(requests.filter(item => item.body.action === 'cancel').at(-1),
    {path:'/api/batches/control', body:{action:'cancel', operation_id:'op-old'}});

  await findButton(dialog, '重试').onclick();
  await findButton(dialog, '重试保存').onclick();
  const retries = requests.filter(item => item.body.action === 'retry');
  assert.equal(retries.length, 2);
  assert.equal(retries[0].body.job_id, 'job-fail');
  assert.equal(retries[0].body.confirm, true);
  assert.match(retries[0].body.operation_id, /^00000000-0000-4000-8000-/);
  assert.equal(retries[1].body.job_id, 'job-error');
  assert.notEqual(retries[0].body.operation_id, retries[1].body.operation_id);
  assert.match(textOf(dialog), /原输出已保留/);
  dialog.close();
});

test('style picker is limited to non-style libraries and inspects the real parent draft', async () => {
  const requests = [];
  const loaded = loadModule({api: async (path, request) => {
    if (path.startsWith('/api/intake/recipes?')) {
      requests.push({path, body:null});
      return {items:[{title:'水墨', scope:'S', recipe_id:'R', version:'v3'}]};
    }
    const body = JSON.parse(request.body);
    requests.push({path, body});
    if (body.action === 'list') return {albums:[{key:'a', images:[], busy:false}], batches:[]};
    if (body.action === 'plan') return {target:'inst', workflow:'wf', token:'t', items:[], skipped:[]};
    throw Error('unexpected');
  }});
  loaded.ctx.parent.agentBridgePanels = {list:() => [{id:'intake'}]};
  const dialog = loaded.api.openPreviews(
    [{title:'甲', target:target('character', 'oc-a')}],
    async () => ({workflow:'wf', params:{steps:12}, rev:3}),
  );
  await settle();
  const picker = find(dialog, node => node.getAttribute('aria-label') === '补图画风');
  assert.ok(picker);
  const lookup = find(dialog, node => node.tag === 'input' && node.type === 'search');
  lookup.value = '水墨';
  await findButton(dialog, '查找画风').onclick();
  const lookupRequest = requests.find(item => item.path.startsWith('/api/intake/recipes?'));
  assert.ok(lookupRequest.path.includes('view=recipe'));
  assert.ok(decodeURIComponent(lookupRequest.path).includes('"q":"水墨"'));
  assert.equal(picker.children.length, 2);
  assert.equal(picker.children[1].textContent, '水墨');
  picker.value = picker.children[1].value;
  picker.onchange();
  await findButton(dialog, '预览计划').onclick();
  const plan = requests.find(item => item.body?.action === 'plan');
  assert.deepEqual(plan.body.recipe, {scope:'S', recipe_id:'R', version:'v3'});

  const styleOnly = loaded.api.openPreviews(
    [{title:'画风', target:target('style', 'recipe-a')}],
    async () => ({workflow:'wf', params:{}, rev:1}),
  );
  await settle();
  assert.equal(find(styleOnly, node => node.getAttribute('aria-label') === '补图画风'), undefined);
  styleOnly.close();
  dialog.close();
});

test('openActors inspects creative.inspect and resists a project change during inspection', async () => {
  const requests = [];
  let rejectInspect = false;
  let redraws = 0;
  let covers = [];
  const loaded = loadModule({api: async (_path, request) => {
    const body = JSON.parse(request.body);
    requests.push(body);
    if (body.action === 'list') return {albums:body.targets.map(() => ({images:covers, busy:false})), batches:[]};
    if (body.action === 'plan') return {target:'inst', workflow:'wf-real', token:'t', items:[], skipped:[]};
    throw Error('unexpected');
  }});
  Object.assign(loaded.ctx, {
    flush: async () => {},
    S: {rev:4, doc:{sharedWardrobe:{sets:[]}}, characterView:true},
    dirty: false,
    saving: false,
    conflict: false,
    drawCharacterBoard: () => redraws++,
    bridge: {request: async (name, payload) => {
      assert.equal(name, 'creative.inspect');
      assert.deepEqual(plain(payload), {});
      if (rejectInspect) loaded.ctx.dirty = true;
      return {workflow:'wf-real', params:{steps:31, sampler:'euler'}};
    }},
  });
  const actor = {id:'oc-a', title:'甲', oc:true};
  const dialog = await loaded.api.openActors([actor]);
  await settle();
  await findButton(dialog, '预览计划').onclick();
  const plan = requests.find(body => body.action === 'plan');
  assert.equal(plan.workflow, 'wf-real');
  assert.deepEqual(plan.params, {steps:31, sampler:'euler'});
  assert.equal(plan.rev, 4);
  covers = [{workRef:workRef('cover'), locked:false}];
  await findButton(dialog, '刷新进度').onclick();
  await settle();
  dialog.close();
  assert.equal(redraws, 1);

  rejectInspect = true;
  const second = await loaded.api.openActors([actor]);
  await settle();
  await findButton(second, '预览计划').onclick();
  assert.equal(requests.filter(body => body.action === 'plan').length, 1);
  assert.match(find(second, node => classNames(node).includes('pvError')).textContent,
    /工程已变化，请重新打开补图/);
  second.close();

  loaded.ctx.dirty = false;
  rejectInspect = false;
  covers = [];
  let refreshed = 0;
  const third = await loaded.api.openActors([actor], undefined, () => refreshed++);
  await settle();
  covers = [{workRef:workRef('cover-2'), locked:false}];
  await findButton(third, '刷新进度').onclick();
  third.close();
  assert.equal(refreshed, 1);
  assert.equal(redraws, 1);
});

function wardrobeFixture() {
  const {document, head, body} = fakeDocument();
  const source = sourceText('plugins/creative_studio/static/wardrobe.js');
  assert.match(source, /import\('\.\/preview-jobs\.js'\)/);
  const transformed = source.replace(/^export\s+/gm, '')
    .replaceAll("import('./preview-jobs.js')", '__previewJobs()');
  let previewResult = null;
  const ctx = {
    document,
    Option: FakeOption,
    URLSearchParams,
    Math,
    BridgeSDK: {api: async () => ({})},
    __previewJobs: async () => previewResult,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(transformed + '\nglobalThis.__wardrobe={previewNode,mountWardrobe,resolveLook};', ctx, {
    filename:'wardrobe.js',
  });
  return {ctx, document, head, body, api:ctx.__wardrobe,
    setPreview(module) {
      previewResult = module;
    }};
}

test('wardrobe preview nodes accept formal work references while retaining legacy previews', () => {
  const fixture = wardrobeFixture();
  const ref = {work_id:'00000000000000000000000000000001:0', role:'formal_preview', sha256:SHA};
  const node = fixture.api.previewNode({workRef:ref}, '套装');
  assert.equal(node.tag, 'img');
  assert.deepEqual(JSON.parse(node.dataset.workRef), ref);
  assert.equal(node.src,
    '/api/creative_studio/preview-file?work_id=00000000000000000000000000000001%3A0' +
    '&role=formal_preview&sha256=' + SHA);
  fixture.ctx.withToken = value => '/token?target=' + encodeURIComponent(value);
  const wrapped = fixture.api.previewNode({workRef:ref}, '套装');
  assert.equal(wrapped.src, '/token?target=' + encodeURIComponent(
    '/api/creative_studio/preview-file?work_id=00000000000000000000000000000001%3A0' +
    '&role=formal_preview&sha256=' + SHA));
  delete fixture.ctx.withToken;
  const holder = new FakeElement('div');
  holder.replaceChildren(node);
  node.onerror();
  assert.equal(holder.children[0].tag, 'span');
  assert.match(textOf(holder.children[0]), /预览缺失 · 套装/);

  const legacy = fixture.api.previewNode(
    {ref:{scope:'a+b', resource_id:'res 1', version:'v/1'}}, '旧预览');
  assert.equal(legacy.src,
    '/api/intake/assets/preview?scope=a%2Bb&resource_id=res+1&version=v%2F1');
  assert.equal(legacy.dataset.workRef, undefined);
});

test('wardrobe catalog and selected outfit detail request automatic large covers', async () => {
  const fixture = wardrobeFixture();
  const preview = loadModule();
  const filled = [];
  fixture.setPreview({
    fillCovers: async entries => filled.push(...entries),
    wardrobeTarget: preview.api.wardrobeTarget,
  });
  const actor = {
    id:'oc-a', title:'甲', oc:true,
    wardrobe:{
      preset:{setId:'set-a', styleId:'style-a', viewId:'view-a'},
      sets:[{
        id:'set-a', title:'套装甲',
        styles:[
          {id:'style-a', title:'变种甲', positive:'甲'},
          {id:'style-b', title:'变种乙', positive:'乙'},
        ],
        views:[{id:'view-a', title:'正面'}],
      }],
    },
  };
  const root = new FakeElement('div');
  fixture.api.mountWardrobe(root, {
    characters:[actor], actorId:'oc-a', expressions:[],
    actions: () => [],
  });
  await settle();
  assert.equal(filled.length, 2, JSON.stringify(filled.map(entry => ({
    title:entry.title, large:entry.large, cls:entry.root.className,
  }))));
  const catalog = filled.find(entry => !entry.large);
  const detail = filled.find(entry => entry.large);
  assert.ok(catalog);
  assert.ok(detail);
  assert.equal(catalog.title, '套装甲');
  assert.equal(catalog.insert, true);
  assert.equal(catalog.manual, false);
  assert.deepEqual(plain(catalog.target),
    {kind:'wardrobe', actorId:'oc-a', look:{setId:'set-a'}});
  assert.equal(classNames(catalog.root).includes('lookTile'), true);
  assert.equal(detail.title, '套装甲 · 变种甲 · 正面');
  assert.equal(detail.insert, true);
  assert.equal(detail.manual, false);
  assert.deepEqual(plain(detail.target),
    {kind:'wardrobe', actorId:'oc-a',
      look:{setId:'set-a', styleId:'style-a', viewId:'view-a'}});
  assert.equal(classNames(detail.root).includes('lookStage'), true);

  const changed = find(root, node => classNames(node).includes('lookTile') &&
    textOf(node).trim() === '变种乙');
  assert.ok(changed);
  changed.onclick();
  await settle();
  assert.equal(filled.length, 3);
  assert.equal(filled[2].large, true);
  assert.deepEqual(plain(filled[2].target), {
    kind:'wardrobe', actorId:'oc-a',
    look:{setId:'set-a', styleId:'style-b', viewId:'view-a'},
  });
  assert.equal(filled[1].root.isConnected, false);

  filled.length = 0;
  const manual = structuredClone(actor);
  manual.wardrobe.sets[0].previews = [{
    id:'manual-preview', image:'data:image/png;base64,iVBORw0KGgo=',
  }];
  const manualRoot = new FakeElement('div');
  fixture.api.mountWardrobe(manualRoot, {
    characters:[manual], actorId:'oc-a', expressions:[],
    actions:() => [],
  });
  await settle();
  const manualDetail = filled.find(entry => entry.large);
  assert.ok(manualDetail);
  assert.equal(manualDetail.manual, true);
});

test('shared wardrobe covers follow links and independent copies but ignore unlinked public sets and ordinary actors',
  {skip: SHARED_WARDROBE_BASE ? false : '需要 #149 公共衣柜基线；设置 PV01_COMBO_SIM 运行隔离组合'}, async () => {
    const fixture = wardrobeFixture();
    const preview = loadModule();
    const filled = [];
    fixture.setPreview({
      fillCovers: async entries => filled.push(...entries),
      wardrobeTarget: preview.api.wardrobeTarget,
    });
    const sharedWardrobe = {sets:[
      {id:'linked-set', title:'关联公共', styles:[], views:[]},
      {id:'free-set', title:'未关联公共', styles:[], views:[]},
    ]};
    const actor = {
      id:'oc-a', title:'甲', oc:true,
      wardrobe:{sets:[{id:'private-set', title:'专属', styles:[], views:[]}]},
      sharedWardrobe:{
        sets:[{id:'copy-set', title:'独立副本', styles:[], views:[]}],
        links:[{setId:'linked-set', override:{positive:'局部覆盖'}}],
      },
    };
    const mount = (tab, who = actor) => {
      filled.length = 0;
      const root = new FakeElement('div');
      fixture.api.mountWardrobe(root, {
        characters:[who], actorId:who.id, expressions:[], actions:() => [], sharedWardrobe, tab,
      });
      return root;
    };

    mount('public');
    await settle();
    assert.equal(filled.length, 2);
    assert.equal(filled.every(entry => entry.target.look.setId === 'linked-set'), true);
    assert.equal(filled.every(entry => entry.target.look.scope === 'shared'), true);
    assert.equal(filled.some(entry => entry.target.look.setId === 'free-set'), false);

    mount('saved');
    await settle();
    assert.equal(filled.length, 2);
    assert.equal(filled.every(entry => entry.target.look.setId === 'copy-set'), true);
    assert.equal(filled.every(entry => entry.target.look.scope === 'shared'), true);

    const unlinked = {
      ...actor,
      sharedWardrobe:{sets:[], links:[]},
    };
    mount('public', unlinked);
    await settle();
    assert.equal(filled.length, 0);

    const ordinary = {
      ...actor, id:'normal', title:'普通乙', oc:false,
      wardrobe:{sets:[]},
      sharedWardrobe:{sets:[], links:[{setId:'linked-set'}]},
    };
    mount('public', ordinary);
    await settle();
    assert.equal(filled.length, 0);
  });

function charactersFixture(jobs) {
  const {document, head, body} = fakeDocument();
  const source = sourceText('plugins/creative_studio/static/characters.js');
  assert.equal(source.match(/import\('\.\/preview-jobs\.js'\)/g).length, 3);
  const transformed = source.replaceAll("import('./preview-jobs.js')", '__previewJobs()')
    .replace(/^export\s+function mountCharacters/m, 'function mountCharacters') +
    '\nglobalThis.__characters={viewProfile,mountBoard,mountCharacters,loadPortraits};';

  function el(tag, cls = '', ...children) {
    const node = new FakeElement(tag);
    node.className = cls || '';
    for (const child of children.flat()) {
      if (child != null && child !== false) node.append(child);
    }
    return node;
  }
  function btn(title, action, cls = '', aria = '') {
    const node = el('button', cls, title);
    node.type = 'button';
    node.onclick = action;
    if (aria) node.setAttribute('aria-label', aria);
    return node;
  }
  function hint(text) {
    return el('div', 'hint', text);
  }
  function field(value, placeholder, oninput, type = 'text') {
    const node = el('input');
    node.type = type;
    node.value = value || '';
    node.placeholder = placeholder;
    node.oninput = () => oninput(node.value, node);
    return node;
  }
  function select(options, value, onchange, label = '') {
    const node = el('select');
    if (label) node.setAttribute('aria-label', label);
    for (const entry of options) {
      const [optionValue, title] = Array.isArray(entry) ? entry : [entry, entry];
      const option = new FakeOption(title, optionValue);
      node.append(option);
    }
    node.value = value ?? '';
    node.onchange = () => onchange(node.value);
    return node;
  }
  const state = {rev:1, doc:{characters:[], expressions:[]}, p:{sections:[]}};
  const dialogs = [];
  const ctx = {
    document,
    window:{BridgeSDK:{api:async () => ({})}},
    S:state,
    structuredClone,
    URLSearchParams,
    __previewJobs: async () => jobs,
    el, btn, hint, field, select,
    row: (...children) => el('div', 'row', ...children),
    glyph: () => el('svg', 'glyph'),
    revisions: () => {},
    dialog: (title, content, actions) => {
      dialogs.push({title, content, actions});
      return {open:true, close(){this.open = false;}};
    },
  };
  ctx.window.parent = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(transformed, ctx, {filename:'characters.js'});
  return {ctx, document, state, dialogs, api:ctx.__characters,
    setJobs(next) {jobs = next; ctx.__previewJobs = async () => jobs;}};
}

test('character library exposes preview jobs only for OC entries and refreshes covers on close', async () => {
  const filled = [];
  const opened = [];
  const jobs = {
    fillCovers: async entries => filled.push(...entries),
    openActors: async (...args) => opened.push(args),
  };
  const fixture = charactersFixture(jobs);
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const oc = {id:'oc-a', title:'原创甲', oc:true, image, category:'原创', tags:['主角']};
  const normal = {id:'normal', title:'普通乙', oc:false, image, category:'角色'};

  fixture.api.viewProfile(oc);
  await settle();
  const profile = fixture.dialogs.at(-1);
  assert.ok(profile.content);
  assert.ok(filled.some(entry => entry.target.actorId === 'oc-a' &&
    entry.target.kind === 'character' && entry.manual === true));
  const manage = maybeButton(profile.content, '补图与预览管理');
  assert.ok(manage);
  await manage.onclick();
  assert.equal(opened.at(-1)[0][0], oc);

  filled.length = 0;
  opened.length = 0;
  fixture.api.viewProfile(normal);
  await settle();
  const normalProfile = fixture.dialogs.at(-1);
  assert.equal(maybeButton(normalProfile.content, '补图与预览管理'), undefined);
  assert.equal(filled.length, 0);
  assert.equal(opened.length, 0);

  const doc = {characters:[oc, normal], expressions:[]};
  fixture.state.doc = doc;
  fixture.state.p = {sections:[]};
  const board = new FakeElement('div');
  fixture.api.mountBoard(board, doc, fixture.state.p);
  await settle();
  assert.equal(filled.length, 1);
  assert.equal(filled[0].target.actorId, 'oc-a');
  assert.equal(filled[0].manual, true);
  const batch = findButton(board, '批量补图');
  assert.equal(batch.disabled, false);
  findButton(board, '普通角色').onclick();
  assert.equal(batch.disabled, true);
  findButton(board, '原创角色（OC）').onclick();
  assert.equal(batch.disabled, false);
  findButton(board, '全部角色').onclick();
  assert.equal(batch.disabled, false);
  await batch.onclick();
  assert.equal(opened.length, 1);
  assert.deepEqual(plain(opened[0][0].map(actor => actor.id)), ['oc-a', 'normal']);
});

function recipeBrowserFixture() {
  const {document, head, body} = fakeDocument();
  const nodes = new Map();
  document.getElementById = id => {
    if (nodes.has(id)) return nodes.get(id);
    const node = new FakeElement(id);
    node.id = id;
    body.append(node);
    nodes.set(id, node);
    return node;
  };
  const byId = id => document.getElementById(id);
  const views = byId('recipe-views');
  const tabs = ['image', 'recipe', 'family'].map(view => {
    const tab = new FakeElement('button');
    tab.dataset.view = view;
    return tab;
  });
  views.querySelectorAll = () => tabs;
  byId('recipe-filter').querySelector = () => new FakeElement('summary');
  const recipe = {
    scope:'S', recipe_id:'R', version:'v2', current_version:'v2', title:'水墨',
    favorite:false, versions:[], images:[], sources:[], related:[],
    cover:null, thumb_url:'', model:'底模', style_words:'水墨词',
    lora_count:1, image_count:0, source_count:1, candidate:false,
  };
  const result = {scope:'S', revision:3, counts:{recipe:1, family:1, image:1}};
  const requests = [];
  const drafts = [];
  const errors = [];
  const fills = [];
  const opened = [];
  let beginDocs = [];
  let previewInfo = {workflow:'wf-parent', params:{steps:17, sampler:'euler'}};
  const jobs = {
    fillCovers: async entries => fills.push(...entries),
    openPreviews: (entries, inspect, onClose) => {
      opened.push({entries, inspect, onClose});
      return {open:true};
    },
  };
  const api = (path, options) => {
    if (path.startsWith('/api/intake/recipes')) {
      const query = Object.fromEntries(new URL(path, 'https://example.test').searchParams);
      requests.push(query);
      if (query.recipe_id) return {...result, item:recipe, related:[], versions:[], images:[]};
      return {...result, items:[recipe], next_cursor:null};
    }
    throw Error('unexpected api ' + path);
  };
  const context = vm.createContext({
    AbortController, AbortSignal, URLSearchParams,
    addEventListener() {},
    document, sessionStorage:{getItem:() => null, removeItem() {}},
    RecipeFilters:{mount() {return {restore() {}, summary() {}};}},
    RecipeDraft:{mount(node, item) {drafts.push(item);}, works() {}},
    RecipeVariants:{mount() {}, diffText() {}},
    api,
    toast: (message, kind) => {if (kind === 'err') errors.push(message);},
    __previewJobs: async () => jobs,
  });
  context.window = context;
  context.parent = context;
  context.agentBridgePanels = {
    localAdmin:() => true,
    list:() => [{id:'creative_studio'}],
    openTab() {},
    generation:() => 1,
  };
  context.beginRecipeDraft = doc => {
    beginDocs.push(doc);
    return {
      previewParams: () => {
        assert.equal(doc, document);
        return structuredClone(previewInfo);
      },
    };
  };
  for (const name of ['app-core', 'app-styles', 'app-manage', 'recipe-browser']) {
    let source = fs.readFileSync(require.resolve(
      '../plugins/intake/static/' + name + '.js'), 'utf8');
    if (name === 'recipe-browser') {
      assert.equal(source.match(/import\('\/plugin\/creative_studio\/preview-jobs\.js'\)/g).length, 2);
      source = source.replaceAll("import('/plugin/creative_studio/preview-jobs.js')", '__previewJobs()');
    }
    vm.runInContext(source, context, {filename:name + '.js'});
  }
  context.api = api;
  context.toast = (message, kind) => {if (kind === 'err') errors.push(message);};
  context.RecipeBrowser.init();
  return {
    context, document, views, tabs, recipe, requests, drafts, errors, fills, opened,
    beginDocs, grid:byId('recipe-grid'), contextBar:byId('recipe-context'),
    reload: () => context.RecipeBrowser.reload(),
    setPreviewInfo(value) {previewInfo = value;},
  };
}

test('recipe browser loads covers and bridges inspect through beginRecipeDraft on the parent page', async () => {
  const fixture = recipeBrowserFixture();
  await fixture.reload();
  await settle();
  assert.equal(fixture.errors.length, 0, fixture.errors.join(' | '));
  assert.equal(fixture.fills.length, 1,
    'requests=' + fixture.requests.length + ' errors=' + fixture.errors.join(' | '));
  assert.equal(fixture.fills[0].title, '水墨');
  assert.equal(fixture.fills[0].manual, false);
  assert.deepEqual(plain(fixture.fills[0].target),
    {kind:'style', recipe:{scope:'S', recipe_id:'R', version:'v2'}});
  assert.equal(classNames(fixture.fills[0].root).includes('recipe-cover'), true);

  const pageButton = findButton(fixture.contextBar, '本页补图');
  await pageButton.onclick();
  assert.equal(fixture.opened.length, 1);
  assert.equal(fixture.opened[0].entries.length, 1);
  assert.deepEqual(plain(fixture.opened[0].entries[0]), {
    title:'水墨', target:{kind:'style', recipe:{scope:'S', recipe_id:'R', version:'v2'}},
  });
  assert.deepEqual(plain(await fixture.opened[0].inspect()), {
    workflow:'wf-parent', params:{steps:17, sampler:'euler'},
  });
  assert.equal(fixture.beginDocs.length, 1);
  assert.equal(fixture.beginDocs[0], fixture.document);

  await fixture.grid.children[0].onclick();
  await settle();
  assert.equal(fixture.drafts.length, 1);
  const detail = find(fixture.document.body, node => node.id === 'recipe-detail');
  const detailButton = maybeButton(detail, '补图与预览管理');
  assert.ok(detailButton);
  fixture.setPreviewInfo({workflow:'wf-parent-2', params:{steps:23}, rev:9});
  await detailButton.onclick();
  assert.equal(fixture.opened.length, 2);
  assert.deepEqual(plain(await fixture.opened[1].inspect()),
    {workflow:'wf-parent-2', params:{steps:23}, rev:9});
  assert.equal(fixture.errors.length, 0);
});

test('wardrobe editor sends the exact selected look through preview-jobs for an OC outfit', async () => {
  const preview = loadModule().api;
  const source = sourceText('plugins/creative_studio/static/wardrobe-editor.js');
  assert.match(source, /import\('\.\/preview-jobs\.js'\)/);
  const transformed = source
    .replace(/^import .*$/m, 'const {features,mountWardrobe,previewNode,resolveLook}=__wardrobe;')
    .replaceAll("import('./preview-jobs.js')", '__previewJobs()')
    .replace(/^export\s+/gm, '');
  let captured = null;
  let currentCalls = 0;
  const opened = [];
  const jobs = {
    wardrobeTarget: preview.wardrobeTarget,
    openActors: async (...args) => {opened.push(args); return {open:true};},
  };
  const ctx = {
    __wardrobe:{
      features:{},
      previewNode(){},
      resolveLook(){return {outfit:null};},
      mountWardrobe(root, options) {
        captured = options;
        options.actions({
          actor:options.characters[0],
          outfit:{id:'set-a', title:'套装'},
          style:{id:'style-a', title:'变种'},
          view:null,
          look:{setId:'set-a', styleId:'style-a'},
          positive:'正向', negative:'',
        });
      },
    },
    __previewJobs: async () => jobs,
    structuredClone,
  };
  vm.createContext(ctx);
  vm.runInContext(transformed + '\nglobalThis.__editor={openWardrobe};', ctx, {filename:'wardrobe-editor.js'});
  const actor = {id:'oc-a', title:'原创甲', oc:true, wardrobe:{sets:[]}};
  const doc = {characters:[actor], expressions:[]};
  ctx.__editor.openWardrobe(new FakeElement('div'), {
    doc, page:{sections:[]}, actor, target:null, initial:null,
    current(){currentCalls++;}, save(){}, insertSection(){}, tagsOf:()=>[],
  });
  assert.ok(captured);
  const control = captured.actions({
    actor, outfit:{id:'set-a',title:'套装'}, style:{id:'style-a',title:'变种'}, view:null,
    look:{setId:'set-a',styleId:'style-a'}, positive:'正向', negative:'',
  }).find(item => item.title === '补图与预览管理');
  assert.ok(control);
  await control.run();
  assert.equal(currentCalls, 2);
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0][0], actor);
  assert.deepEqual(plain(opened[0][1]), {
    target:{kind:'wardrobe',actorId:'oc-a',look:{setId:'set-a',styleId:'style-a'}},
    title:'原创甲 · 套装 · 变种',
  });

  const normal = {...actor, id:'normal', oc:false};
  const normalControls = captured.actions({
    actor:normal, outfit:{id:'set-a',title:'套装'}, style:null, view:null,
    look:{setId:'set-a'}, positive:'', negative:'',
  });
  assert.equal(normalControls.some(item => item.title === '补图与预览管理'), false);
});

test('shared wardrobe editor gates management by owned tab/link and refreshes the same tab',
  {skip: SHARED_WARDROBE_BASE ? false : '需要 #149 公共衣柜基线；设置 PV01_COMBO_SIM 运行隔离组合'}, async () => {
    const preview = loadModule().api;
    const source = sourceText('plugins/creative_studio/static/wardrobe-editor.js');
    const transformed = source
      .replace(/^import .*$/m, 'const {features,mountWardrobe,previewNode,resolveLook}=__wardrobe;')
      .replaceAll("import('./preview-jobs.js')", '__previewJobs()')
      .replace(/^export\s+/gm, '');
    const mountCalls = [];
    const opened = [];
    const jobs = {
      wardrobeTarget: preview.wardrobeTarget,
      openActors: async (...args) => {opened.push(args); return {open:true};},
    };
    const ctx = {
      __wardrobe:{
        features:{hair:'发型'},
        previewNode(){},
        resolveLook(){return {missing:[], positive:'', negative:''};},
        mountWardrobe(root, options) {mountCalls.push(options);},
      },
      __previewJobs: async () => jobs,
      structuredClone,
    };
    vm.createContext(ctx);
    vm.runInContext(transformed + '\nglobalThis.__editor={openWardrobe};', ctx, {filename:'wardrobe-editor.js'});
    const actor = {
      id:'oc-a', title:'原创甲', oc:true,
      wardrobe:{sets:[{id:'private-set', title:'专属'}]},
      sharedWardrobe:{
        sets:[{id:'copy-set', title:'独立副本'}],
        links:[{setId:'linked-set'}],
      },
    };
    const doc = {
      characters:[actor],
      expressions:[],
      sharedWardrobe:{sets:[
        {id:'linked-set', title:'公共关联'},
        {id:'free-set', title:'未关联公共'},
      ]},
    };
    let currentCalls = 0;
    function controlsFor(who, tab, outfit, look, link) {
      const root = new FakeElement('div');
      const before = mountCalls.length;
      ctx.__editor.openWardrobe(root, {
        doc, page:{sections:[]}, actor:who, target:null, initial:null, tab,
        current(){currentCalls++;}, save(){}, insertSection(){}, tagsOf:()=>[],
      });
      assert.equal(mountCalls.length, before + 1);
      return {
        root,
        controls: mountCalls.at(-1).actions({
          actor:who, outfit, style:{id:'style-a', title:'变种'}, view:null,
          look, positive:'正向', negative:'', tab, link,
        }),
      };
    }

    const linkedLook = {scope:'shared', setId:'linked-set'};
    const linked = controlsFor(actor, 'public', {id:'linked-set', title:'公共关联'},
      linkedLook, {setId:'linked-set'});
    const manage = linked.controls.find(item => item.title === '补图与预览管理');
    assert.ok(manage);
    await manage.run();
    assert.equal(opened.length, 1);
    assert.deepEqual(plain(opened[0][1]), {
      target:{kind:'wardrobe', actorId:'oc-a', look:{setId:'linked-set', scope:'shared'}},
      title:'原创甲 · 公共关联 · 变种',
    });
    await opened[0][2]();
    assert.equal(mountCalls.at(-1).tab, 'public');
    assert.deepEqual(plain(mountCalls.at(-1).initial), linkedLook);

    const free = controlsFor(actor, 'public', {id:'free-set', title:'未关联公共'},
      {scope:'shared', setId:'free-set'}, undefined);
    assert.equal(free.controls.some(item => item.title === '补图与预览管理'), false);

    const copyLook = {scope:'shared', setId:'copy-set'};
    const saved = controlsFor(actor, 'saved', {id:'copy-set', title:'独立副本'}, copyLook, undefined);
    const savedManage = saved.controls.find(item => item.title === '补图与预览管理');
    assert.ok(savedManage);
    await savedManage.run();
    await opened.at(-1)[2]();
    assert.equal(mountCalls.at(-1).tab, 'saved');
    assert.deepEqual(plain(mountCalls.at(-1).initial), copyLook);

    const ordinary = {...actor, id:'normal', title:'普通乙', oc:false};
    const publicForOrdinary = controlsFor(ordinary, 'public', {id:'linked-set', title:'公共关联'},
      linkedLook, {setId:'linked-set'});
    assert.equal(publicForOrdinary.controls.some(item => item.title === '补图与预览管理'), false);

    const noOutfit = controlsFor(actor, 'oc', null, {setId:'private-set'}, undefined);
    assert.equal(noOutfit.controls.some(item => item.title === '补图与预览管理'), false);
  });

function recipeDraftParentFixture() {
  const nodes = new Map();
  const get = key => {
    if (!nodes.has(key)) nodes.set(key, new FakeElement(key));
    return nodes.get(key);
  };
  const origin = 'http://localhost';
  const frameDocument = {URL:origin + '/plugin/intake/'};
  get('#panelFrame').contentDocument = frameDocument;
  get('#panelFrame').dataset.panelUrl = '/plugin/intake/';
  const fields = [
    {key:'text', type:'textarea'},
    {key:'negative', type:'textarea'},
    {key:'seed', type:'seed'},
    {key:'steps', type:'int'},
    {key:'moss', type:'loras', node:'moss', input:'loras'},
    {key:'k2', type:'loras', node:'k2', input:'loras'},
  ];
  const content = {
    workflow:'demo',
    params:{text:'my character', negative:'current', seed:'77', steps:'10'},
    __studio_groups:{moss:{stack:[]}, k2:{stack:[]}},
    selected:{material:'ref'},
    fixed:[],
    seedPlan:'fixed',
    materials:[],
  };
  const draft = {draft_id:'main', revision:7, content};
  const previews = new WeakSet();
  let collected = {text:'my character', negative:'current', seed:'77', steps:'10',
    moss:[{name:'a', active:true}], __studio_words:['ink']};
  const service = {
    snapshot() {
      const copy = structuredClone(draft);
      previews.add(copy);
      return copy;
    },
    apply() {},
  };
  const stub = () => {};
  const host = vm.createContext({
    $: get,
    location:{origin},
    structuredClone,
    URL,
    URLSearchParams,
    clearTimeout:stub,
    setTimeout:stub,
    document:{addEventListener:stub, querySelectorAll:() => [], querySelector:() => null},
    addEventListener:stub,
    state:{wf:'demo', detail:{id:'demo', prompt_slot:'text', negative_slot:'negative', fields}},
    BridgeHelp:{button:stub},
    toast:stub,
    refreshStatus:stub,
    loadPresets:stub,
    checkSetup:stub,
    openSetup:stub,
    generate:stub,
    searchLora:stub,
    searchLoraToAdd:stub,
    agentBridgePanels:{
      ready:() => true,
      localAdmin:() => true,
      current:() => 'intake',
      generation:() => 1,
      openTab:() => true,
    },
    MimiDraft:service,
    LoRASweep:{open:async () => {}},
  });
  host.window = host;
  for (const name of ['workflow', 'desk']) {
    vm.runInContext(fs.readFileSync(require.resolve('../web/static/' + name + '.js'), 'utf8'), host);
  }
  Object.assign(host, {
    MimiDraft:service,
    loadWorkflows:async () => {},
    collectParams:() => structuredClone(collected),
  });
  vm.runInContext(fs.readFileSync(require.resolve('../web/static/app.js'), 'utf8'), host);
  return {host, frameDocument, setCollected(value) {collected = value;}};
}

test('beginRecipeDraft previewParams returns the live mapped workflow parameters and invalidates stale panels', () => {
  const fixture = recipeDraftParentFixture();
  const ticket = fixture.host.beginRecipeDraft(fixture.frameDocument);
  assert.equal(typeof ticket.previewParams, 'function');
  const first = ticket.previewParams();
  assert.deepEqual(plain(first), {
    workflow:'demo',
    params:{text:'my character', negative:'current', seed:'77', steps:'10',
      moss:[{name:'a', active:true}], __studio_words:['ink']},
  });
  first.params.steps = 99;
  fixture.setCollected({text:'my character', steps:14, k2:[{name:'b', active:false}]});
  assert.deepEqual(plain(ticket.previewParams()), {
    workflow:'demo', params:{text:'my character', steps:14, k2:[{name:'b', active:false}]},
  });
  fixture.host.state.detail = {...fixture.host.state.detail, id:'other'};
  assert.throws(() => ticket.previewParams(), /画风面板、工作流或实例已变化/);
});
