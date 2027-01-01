'use strict';

// Lightweight synthetic context for the shared preference API. No desktop or network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const STATIC = path.join(ROOT, 'web', 'static');
const KEY = 'bridge.ui.viewer';
const MODULES = [
  {id: 'style', title: '画风'},
  {id: 'metadata', title: '元数据'},
  {id: 'details', title: '详情'},
  {id: 'actions', title: '操作'}
];
const read = name => fs.readFileSync(path.join(STATIC, name), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const notice = browser => {
  const value = browser.api.notice?.() ?? browser.api.viewer.notice?.();
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
};
const error = name => Object.assign(new Error(name), {name});

class Emitter {
  constructor() {
    this.listeners = new Map();
  }
  addEventListener(type, listener, options) {
    const list = this.listeners.get(type) || [];
    if (!list.some(item => item.listener === listener)) list.push({listener, once: Boolean(options?.once)});
    this.listeners.set(type, list);
  }
  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item.listener !== listener));
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    if (!event.currentTarget) event.currentTarget = this;
    for (const item of [...(this.listeners.get(event.type) || [])]) {
      if (item.once) this.removeEventListener(event.type, item.listener);
      item.listener.call(this, event);
    }
    if (typeof this['on' + event.type] === 'function') this['on' + event.type](event);
    return !event.defaultPrevented;
  }
}

function stubNode(tag = 'div') {
  const node = new Emitter();
  const classes = new Set();
  Object.assign(node, {
    tagName: tag.toUpperCase(),
    children: [],
    dataset: {},
    hidden: false,
    disabled: false,
    open: false,
    value: '',
    style: {setProperty(name, value) { this[name] = value; }, removeProperty(name) { delete this[name]; }},
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, force) => {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains: name => classes.has(name)
    },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    addEventListener: Emitter.prototype.addEventListener,
    removeEventListener: Emitter.prototype.removeEventListener,
    dispatchEvent: Emitter.prototype.dispatchEvent,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    focus() {},
    click() {},
    showModal() { this.open = true; },
    close() { this.open = false; },
    getBoundingClientRect: () => ({top: 0, left: 0, width: 800, height: 600})
  });
  return node;
}

function stubDocument() {
  const ids = new Map();
  const document = new Emitter();
  Object.assign(document, {
    readyState: 'complete',
    visibilityState: 'visible',
    hidden: false,
    documentElement: stubNode('html'),
    head: stubNode('head'),
    body: stubNode('body'),
    createElement: stubNode,
    createTextNode: text => ({textContent: String(text)}),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById(id) {
      if (!ids.has(id)) ids.set(id, stubNode());
      return ids.get(id);
    }
  });
  document.activeElement = document.body;
  return document;
}

function createBackend(initial = {}) {
  const map = new Map(Object.entries(initial));
  const counts = {get: 0, set: 0};
  function storage() {
    const faults = {get: null, set: null};
    return {
      faults,
      getItem(key) {
        counts.get++;
        if (faults.get) throw error(faults.get);
        return map.has(key) ? map.get(key) : null;
      },
      setItem(key, value) {
        counts.set++;
        if (faults.set) throw error(faults.set);
        map.set(key, String(value));
      },
      removeItem(key) {
        if (faults.set) throw error(faults.set);
        map.delete(key);
      },
      clear() { map.clear(); }
    };
  }
  return {map, counts, storage};
}

function browser({backend = createBackend(), store = null, seed = null} = {}) {
  const localStorage = store === false ? null : store || backend.storage();
  if (seed) backend.map.set(KEY, JSON.stringify(seed));
  const document = stubDocument();
  const window = new Emitter();
  Object.assign(window, {
    document,
    localStorage,
    location: {href: 'http://127.0.0.1/', origin: 'http://127.0.0.1'},
    navigator: {userAgent: 'studio-ui-test'},
    innerWidth: 1440,
    innerHeight: 900,
    confirm: () => true,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    requestAnimationFrame: callback => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: handle => clearTimeout(handle),
    matchMedia: query => ({matches: false, media: query, addEventListener() {}})
  });
  window.window = window;
  window.self = window;
  document.defaultView = window;
  const context = vm.createContext({
    window,
    document,
    localStorage,
    location: window.location,
    navigator: window.navigator,
    console: {log() {}, info() {}, debug() {}, warn() {}, error() {}},
    Event: class {constructor(type, init = {}) { this.type = type; this.defaultPrevented = false; Object.assign(this, init); }},
    CustomEvent: class {constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.defaultPrevented = false; }},
    AbortController,
    AbortSignal,
    DOMException,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    structuredClone,
    crypto: globalThis.crypto
  });
  for (const file of ['workbench-grid.js', 'studio-ui.js']) {
    vm.runInContext(read(file), context, {filename: file});
  }
  return {
    backend,
    window,
    document,
    localStorage,
    get api() { return window.StudioUI; },
    storageEvent(raw) {
      window.dispatchEvent({type: 'storage', key: KEY, oldValue: null, newValue: raw, storageArea: localStorage});
    }
  };
}

test('assets, load order, lazy settings module and release whitelist are present', () => {
  for (const file of ['studio-ui.js', 'studio-ui-panel.js', 'studio-ui.css']) {
    assert.ok(fs.existsSync(path.join(STATIC, file)), file + ' missing');
    assert.ok(read(file).trim().length > 200, file + ' empty');
  }
  const html = fs.readFileSync(path.join(STATIC, 'index.html'), 'utf8');
  assert.ok(html.indexOf('/static/studio-ui.css') > 0, 'stylesheet not wired');
  assert.ok(html.indexOf('/static/studio-ui.js') > html.indexOf('/static/workbench-grid.js'), 'script order');
  assert.doesNotMatch(html, /<script[^>]+studio-ui-panel\.js/, 'panel must stay on demand');
  const release = fs.readFileSync(path.join(ROOT, 'tools', 'source_release.py'), 'utf8');
  for (const file of ['studio-ui.js', 'studio-ui-panel.js', 'studio-ui.css', 'studio-ui.test.cjs']) {
    assert.ok(release.includes(file), file + ' must be whitelisted');
  }
});

test('resolve is complete, synchronous, non-writing and filters unavailable modules', () => {
  const page = browser();
  const {viewer} = page.api;
  for (const name of ['resolve', 'customize', 'close', 'subscribe', 'modules', 'update', 'register',
    'reset', 'savePreset', 'applyPreset', 'removePreset', 'presetNames']) {
    assert.equal(typeof viewer[name], 'function', 'viewer.' + name);
  }
  assert.ok(typeof page.api.notice === 'function' || typeof viewer.notice === 'function',
    'preference notices must be readable through the public API');
  const modules = [
    {id: 'style', title: '画风'}, {id: 'off', title: '停用', enabled: false},
    {id: 'denied', title: '无权', allowed: false}, {id: 'details', title: '详情'},
    {id: 'actions', title: '操作'}
  ];
  const before = page.backend.counts.set;
  const result = viewer.resolve({
    scene: 'gallery',
    modules,
    defaults: {
      order: ['details'], hidden: ['actions'], collapsed: ['style'],
      sidebar: 'left', width: 432, toolbar: false, thumbnails: false,
      promptStyle: 'plain', openMode: 'actual', wheel: 'page'
    }
  });
  assert.deepEqual(Array.from(result.order), ['details', 'style', 'actions']);
  assert.deepEqual(Array.from(result.hidden), ['actions']);
  assert.deepEqual(Array.from(result.collapsed), ['style']);
  assert.deepEqual(
    [result.sidebar, result.width, result.toolbar, result.thumbnails, result.promptStyle, result.openMode, result.wheel],
    ['left', 432, false, false, 'plain', 'actual', 'page']
  );
  assert.equal(page.backend.counts.set, before, 'resolve writes storage');
  const plain = viewer.resolve({scene: 'preview', modules: []});
  assert.ok(['right', 'left', 'hidden'].includes(plain.sidebar));
  assert.ok(Number.isInteger(plain.width) && plain.width >= 240 && plain.width <= 640);
  assert.ok(['color', 'plain'].includes(plain.promptStyle));
  assert.ok(['fit', 'actual', 'fullscreen'].includes(plain.openMode));
  assert.ok(['zoom', 'page', 'scroll'].includes(plain.wheel));
});

test('global inheritance, scene overrides, scoped reset, width bounds and capabilities compose', () => {
  const page = browser();
  const {viewer} = page.api;
  const gallery = {scene: 'gallery', modules: MODULES};
  const character = {scene: 'character', modules: MODULES};
  viewer.update(gallery, {width: 480, toolbar: false, hidden: ['details']}, 'global');
  viewer.update(gallery, {width: 100, sidebar: 'left', collapsed: ['style']}, 'scene');
  let value = viewer.resolve(gallery);
  assert.deepEqual([value.width, value.sidebar, value.toolbar], [240, 'left', false]);
  assert.deepEqual(Array.from(value.hidden), ['details']);
  assert.deepEqual(Array.from(value.collapsed), ['style']);
  assert.equal(viewer.resolve(character).width, 480);
  assert.deepEqual(Array.from(viewer.resolve(character).collapsed), []);

  viewer.update(gallery, {width: 9999, toolbar: true, wheel: 'page'}, 'global');
  assert.equal(viewer.resolve(character).width, 640);
  value = viewer.resolve(gallery);
  assert.deepEqual([value.width, value.toolbar, value.wheel], [240, true, 'page']);
  viewer.update(gallery, {width: 568}, 'scene');
  const restricted = viewer.resolve({
    scene: 'gallery', modules: MODULES,
    capabilities: {sidebar: false, toolbar: false, thumbnails: false}
  });
  assert.deepEqual([restricted.sidebar, restricted.toolbar, restricted.thumbnails], ['hidden', false, false]);
  assert.equal(viewer.resolve({...gallery, capabilities: {masked: true}}).sidebar, 'hidden');
  assert.equal(viewer.resolve({...gallery, capabilities: {allowed: false}}).sidebar, 'hidden');

  viewer.reset(gallery);
  value = viewer.resolve(gallery);
  assert.deepEqual([value.width, value.sidebar, value.toolbar], [640, 'right', true]);
  assert.deepEqual(Array.from(value.collapsed), []);
  viewer.update(gallery, {promptStyle: 'plain', width: 612}, 'scene');
  viewer.reset(gallery, 'global');
  value = viewer.resolve(gallery);
  assert.deepEqual([value.width, value.promptStyle, value.toolbar, value.wheel], [612, 'plain', true, 'zoom']);
});

test('v1 migrates to v2, restart restores preferences, and workbench data stays byte-identical', () => {
  const wbKey = 'bridge.workbench.v1/grid';
  const wbRaw = JSON.stringify({version: 1, hidden: ['output'], views: {12: [{id: 'prompt', x: 0, w: 12, height: 120}]},
    presets: [{name: '工作区', hidden: [], views: {12: [{id: 'prompt', x: 0, w: 12, height: 100}]}}]});
  const legacy = JSON.stringify({
    version: 1, order: ['details', 'style', 'metadata', 'ghost'], hidden: ['metadata'],
    collapsed: ['style'], sidebar: 'left', width: 456, toolbar: false, thumbnails: false,
    promptStyle: 'plain', openMode: 'actual', wheel: 'scroll'
  });
  const backend = createBackend({[KEY]: legacy, [wbKey]: wbRaw});
  backend.map.set(wbKey, wbRaw);
  const first = browser({backend});
  assert.equal(typeof first.window.WorkbenchGrid?.layoutStore, 'function');
  const opts = {scene: 'history', modules: MODULES};
  const migrated = first.api.viewer.resolve(opts);
  assert.deepEqual(Array.from(migrated.order), ['details', 'style', 'metadata', 'actions']);
  assert.deepEqual(Array.from(migrated.hidden), ['metadata']);
  assert.deepEqual(Array.from(migrated.collapsed), ['style']);
  assert.deepEqual([migrated.sidebar, migrated.width, migrated.toolbar, migrated.thumbnails],
    ['left', 456, false, false]);
  first.api.viewer.update(opts, {width: 512, collapsed: ['details']}, 'scene');
  first.api.viewer.update(opts, {toolbar: true}, 'global');
  const stored = JSON.parse(backend.map.get(KEY));
  assert.equal(stored.version, 2);
  assert.equal(stored.global.toolbar, true);
  assert.equal(stored.scenes.history.width, 512);
  assert.ok(Array.isArray(stored.presets));
  assert.equal(backend.map.get(wbKey), wbRaw);
  const restarted = browser({backend}).api.viewer.resolve(opts);
  assert.deepEqual([restarted.width, restarted.toolbar, restarted.sidebar], [512, true, 'left']);
  assert.deepEqual(Array.from(restarted.collapsed), ['details']);
  assert.equal(backend.map.get(wbKey), wbRaw);
});

test('malformed settings are salvaged, normalized and replaced by valid v2 on next save', () => {
  const backend = createBackend({
    [KEY]: JSON.stringify({
      version: 2,
      global: {
        order: '__proto__', hidden: ['style', 'style', 'ghost', null, 9], collapsed: {bad: true},
        sidebar: 'middle', width: 'wide', toolbar: 'yes', thumbnails: 0,
        promptStyle: 'rainbow', openMode: 'explode', wheel: 'spin'
      },
      scenes: {gallery: {width: -1000, sidebar: 'left'}},
      presets: [null, {}, {name: 'bad'}]
    })
  });
  const page = browser({backend});
  const value = page.api.viewer.resolve({
    scene: 'gallery', modules: MODULES,
    defaults: {sidebar: 'right', width: 360, toolbar: true, thumbnails: true,
      promptStyle: 'color', openMode: 'fit', wheel: 'zoom'}
  });
  assert.deepEqual(Array.from(value.order), ['style', 'metadata', 'details', 'actions']);
  assert.deepEqual(Array.from(value.hidden), ['style']);
  assert.deepEqual(Array.from(value.collapsed), []);
  assert.equal(value.sidebar, 'left');
  assert.ok(value.width >= 240 && value.width <= 640);
  assert.ok(['color', 'plain'].includes(value.promptStyle));
  assert.ok(['fit', 'actual', 'fullscreen'].includes(value.openMode));
  assert.ok(['zoom', 'page', 'scroll'].includes(value.wheel));
  backend.map.set(KEY, '{bad');
  const broken = browser({backend});
  assert.equal(broken.api.viewer.resolve({scene: 'gallery', modules: MODULES}).width, 360);
  broken.api.viewer.update({scene: 'gallery', modules: MODULES}, {width: 380});
  assert.equal(JSON.parse(backend.map.get(KEY)).version, 2);
});

test('named presets snapshot effective settings, apply by scope, persist and remain immutable', () => {
  const backend = createBackend();
  const page = browser({backend});
  const {viewer} = page.api;
  const gallery = {scene: 'gallery', modules: MODULES};
  const character = {scene: 'character', modules: MODULES};
  viewer.update(gallery, {width: 500, toolbar: false}, 'global');
  viewer.update(gallery, {width: 576, sidebar: 'left', hidden: ['details'], collapsed: ['style']});
  viewer.savePreset(gallery, '  粉黛  排版  ', 'scene');
  assert.deepEqual(Array.from(viewer.presetNames()), ['粉黛  排版']);
  viewer.update(gallery, {width: 610, sidebar: 'right', toolbar: true});
  viewer.applyPreset(character, '粉黛  排版', 'scene');
  let applied = viewer.resolve(character);
  assert.deepEqual([applied.width, applied.sidebar, applied.toolbar], [576, 'left', false]);
  assert.deepEqual(Array.from(applied.hidden), ['details']);
  assert.deepEqual(Array.from(applied.collapsed), ['style']);
  viewer.applyPreset(gallery, '粉黛  排版', 'global');
  applied = viewer.resolve({scene: 'preview', modules: MODULES});
  assert.deepEqual([applied.width, applied.sidebar], [576, 'left']);
  viewer.savePreset(gallery, '   ', 'scene');
  viewer.applyPreset(gallery, '不存在', 'scene');
  assert.match(notice(page), /预设|不存在|无效/);
  assert.deepEqual(Array.from(viewer.presetNames()), ['粉黛  排版']);
  viewer.savePreset(gallery, '__proto__', 'scene');
  assert.ok(Array.from(viewer.presetNames()).includes('__proto__'));
  viewer.removePreset('粉黛  排版');
  assert.deepEqual(Array.from(viewer.presetNames()), ['__proto__']);
  assert.deepEqual(Array.from(browser({backend}).api.viewer.presetNames()), ['__proto__']);
  assert.equal(Object.prototype.polluted, undefined);

  const cross = browser();
  let pluginLoads = 0;
  const unregister = cross.api.viewer.register({
    id: 'plugin.extra', title: '额外插件', scenes: ['gallery', 'style'],
    load() { pluginLoads++; return {mount() { return () => {}; }}; }
  });
  const source = {scene: 'style', modules: MODULES};
  const target = {
    scene: 'gallery',
    modules: [...MODULES, {id: 'plugin.extra', title: '额外插件', plugin: true}]
  };
  cross.api.viewer.update(source, {width: 524}, 'scene');
  cross.api.viewer.savePreset(source, '跨场景', 'scene');
  cross.api.viewer.update(target, {hidden: ['plugin.extra'], collapsed: ['plugin.extra']}, 'scene');
  cross.api.viewer.applyPreset(target, '跨场景', 'scene');
  const appliedToPluginScene = cross.api.viewer.resolve(target);
  assert.equal(appliedToPluginScene.width, 524);
  assert.ok(Array.from(appliedToPluginScene.hidden).includes('plugin.extra'),
    'a preset from another scene must retain an unmentioned plugin hidden state');
  assert.ok(Array.from(appliedToPluginScene.collapsed).includes('plugin.extra'),
    'a preset from another scene must retain an unmentioned plugin collapsed state');
  assert.equal(pluginLoads, 0, 'applying a preset must not load an unmentioned hidden plugin');
  unregister();
});

test('storage denial, quota failure and missing storage stay usable, warn, recover and preserve presets', () => {
  const seed = {
    version: 2, global: {width: 420}, scenes: {},
    presets: [{name: '原有预设', width: 390, toolbar: true}]
  };
  const backend = createBackend({[KEY]: JSON.stringify(seed)});
  const denied = backend.storage();
  denied.faults.get = 'SecurityError';
  denied.faults.set = 'SecurityError';
  const page = browser({backend, store: denied});
  const opts = {scene: 'gallery', modules: MODULES};
  assert.ok(page.api.viewer.resolve(opts).width >= 240);
  assert.match(notice(page), /本次|不可用|无法|存储/);
  page.api.viewer.update(opts, {width: 510, toolbar: false}, 'global');
  page.api.viewer.update(opts, {sidebar: 'left'}, 'scene');
  assert.deepEqual([page.api.viewer.resolve(opts).width, page.api.viewer.resolve(opts).sidebar], [510, 'left']);
  denied.faults.get = null;
  denied.faults.set = null;
  page.api.viewer.update(opts, {wheel: 'page'}, 'scene');
  let stored = JSON.parse(backend.map.get(KEY));
  assert.equal(stored.global.width, 510);
  assert.equal(stored.scenes.gallery.sidebar, 'left');
  assert.ok(stored.presets.some(item => item.name === '原有预设'));

  const quotaBackend = createBackend({[KEY]: JSON.stringify(seed)});
  const quotaStore = quotaBackend.storage();
  quotaStore.faults.set = 'QuotaExceededError';
  const quota = browser({backend: quotaBackend, store: quotaStore});
  quota.api.viewer.update(opts, {width: 450}, 'global');
  assert.equal(quota.api.viewer.resolve(opts).width, 450);
  assert.equal(JSON.parse(quotaBackend.map.get(KEY)).global.width, 420, 'failed write corrupted storage');
  assert.match(notice(quota), /本次|失败|无法|存储|额度/);
  quotaStore.faults.set = null;
  quota.api.viewer.update(opts, {openMode: 'fullscreen'}, 'scene');
  stored = JSON.parse(quotaBackend.map.get(KEY));
  assert.deepEqual([stored.global.width, stored.scenes.gallery.openMode], [450, 'fullscreen']);
  assert.ok(stored.presets.some(item => item.name === '原有预设'));

  const memory = browser({backend: createBackend(), store: false});
  memory.api.viewer.update(opts, {width: 444}, 'global');
  assert.equal(memory.api.viewer.resolve(opts).width, 444);
  assert.match(notice(memory), /本次|不可用|无法|存储/);
});

test('concurrent fields merge, late events do not roll back local state, and conflicts protect persisted data', async () => {
  const backend = createBackend();
  const a = browser({backend});
  const b = browser({backend});
  const c = browser({backend});
  const opts = {scene: 'gallery', modules: MODULES};
  let calls = 0;
  const off = b.api.viewer.subscribe(() => calls++);
  a.api.viewer.update(opts, {width: 450}, 'global');
  const staleA = backend.map.get(KEY);
  b.api.viewer.update(opts, {sidebar: 'left'}, 'scene');
  assert.deepEqual([b.api.viewer.resolve(opts).width, b.api.viewer.resolve(opts).sidebar], [450, 'left']);
  b.storageEvent(staleA);
  assert.deepEqual([b.api.viewer.resolve(opts).width, b.api.viewer.resolve(opts).sidebar], [450, 'left']);
  assert.ok(calls >= 1);
  off();
  const frozen = calls;
  a.api.viewer.update(opts, {thumbnails: false}, 'global');
  b.storageEvent(backend.map.get(KEY));
  assert.equal(calls, frozen);

  c.api.viewer.update(opts, {width: 470}, 'global');
  const protectedValue = JSON.parse(backend.map.get(KEY));
  assert.equal(protectedValue.global.width, 450, 'stale same-field write must keep the persisted value');
  assert.equal(protectedValue.scenes.gallery.sidebar, 'left');
  assert.match(notice(c), /其他窗口|冲突|覆盖|同步|刷新/);

  const moduleBackend = createBackend();
  const firstWindow = browser({backend: moduleBackend});
  const secondWindow = browser({backend: moduleBackend});
  const thirdWindow = browser({backend: moduleBackend});
  firstWindow.api.viewer.update(opts, {hidden: ['style']});
  secondWindow.api.viewer.update(opts, {collapsed: ['details']});
  thirdWindow.api.viewer.update(opts, {hidden: ['metadata']});
  const mergedModules = JSON.parse(moduleBackend.map.get(KEY)).scenes.gallery;
  assert.equal(mergedModules.hidden.style, true);
  assert.equal(mergedModules.hidden.metadata, true);
  assert.equal(mergedModules.collapsed.details, true);

  const subscriber = browser();
  subscriber.api.viewer.subscribe(() => { throw new Error('subscriber'); });
  let healthy = 0;
  subscriber.api.viewer.subscribe(() => healthy++);
  assert.doesNotThrow(() => subscriber.api.viewer.update(opts, {width: 410}));
  assert.equal(healthy, 1);
  subscriber.api.viewer.savePreset(opts, '不重载', 'scene');
  assert.equal(healthy, 1, 'saving a preset must refresh the panel only');
  subscriber.api.viewer.removePreset('不重载');
  assert.equal(healthy, 1, 'removing a preset must refresh the panel only');
  subscriber.api.viewer.update(opts, {width: 430}, 'global');
  assert.equal(healthy, 1, 'a global edit masked by a scene override has no effective change');
});

test('plugins stay lazy, honor filters, clean up exactly once and cancel pending loads', async () => {
  const page = browser();
  const {viewer} = page.api;
  const container = page.document.createElement('div');
  let loads = 0;
  let mounts = 0;
  let cleanups = 0;
  let allowed = 0;
  const unregister = viewer.register({
    id: 'plugin.sync', title: '同步插件', scenes: ['gallery'],
    allowed(context) {
      allowed++;
      return context.capabilities?.admin !== false;
    },
    load(args) {
      loads++;
      assert.equal(args.scene, 'gallery');
      assert.equal(typeof args.signal.addEventListener, 'function');
      return {mount(target, context) {
        mounts++;
        assert.equal(target, container);
        assert.equal(context.scene, 'gallery');
        return () => cleanups++;
      }};
    }
  });
  assert.equal(loads, 0);
  const list = viewer.modules({scene: 'gallery', capabilities: {admin: true}});
  assert.deepEqual(Array.from(list.map(item => item.id)), ['plugin.sync']);
  assert.equal(loads, 0);
  assert.equal(viewer.modules({scene: 'character', capabilities: {admin: true}}).length, 0);
  assert.equal(viewer.modules({scene: 'gallery', capabilities: {admin: false}}).length, 0);
  const allowedBeforeDisabled = allowed;
  for (const capabilities of [{masked: true, admin: true}, {allowed: false, admin: true}, {plugins: false, admin: true}]) {
    assert.equal(viewer.modules({scene: 'gallery', capabilities}).length, 0);
  }
  assert.equal(allowed, allowedBeforeDisabled, 'masked or disabled contexts must not invoke authorization');
  const controller = new AbortController();
  const dispose = list[0].mount(container, {scene: 'gallery', capabilities: {admin: true}, signal: controller.signal});
  assert.equal(typeof dispose, 'function');
  assert.equal(loads, 1);
  assert.equal(mounts, 1);
  dispose();
  dispose();
  assert.equal(cleanups, 1);

  let abortCleanup = 0;
  viewer.register({
    id: 'plugin.abort', title: '中止清理', scenes: ['gallery'],
    load() { return {mount() { return () => abortCleanup++; }}; }
  });
  const abortDescriptor = viewer.modules({scene: 'gallery', capabilities: {admin: true}})
    .find(item => item.id === 'plugin.abort');
  const abortController = new AbortController();
  const abortDispose = abortDescriptor.mount(container, {
    scene: 'gallery', capabilities: {admin: true}, signal: abortController.signal
  });
  abortController.abort();
  abortDispose();
  assert.equal(abortCleanup, 1);

  let lateMount = 0;
  viewer.register({
    id: 'plugin.async', title: '异步插件', scenes: ['gallery'],
    load({signal}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({mount() { lateMount++; return () => {}; }}), 5);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(error('AbortError'));
        }, {once: true});
      });
    }
  });
  const pending = viewer.modules({scene: 'gallery', capabilities: {admin: true}})
    .find(item => item.id === 'plugin.async');
  const cancel = pending.mount(container, {scene: 'gallery', capabilities: {admin: true}});
  assert.equal(typeof cancel, 'function');
  cancel();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(lateMount, 0);
  unregister();
  unregister();
  assert.equal(viewer.modules({scene: 'gallery', capabilities: {admin: true}})
    .some(item => item.id === 'plugin.sync'), false);
});

test('plugin authorization, load, mount and cleanup faults are isolated and sanitized', async () => {
  const page = browser();
  const {viewer} = page.api;
  const container = page.document.createElement('div');
  viewer.register({id: 'bad.auth', title: '授权异常', scenes: ['gallery'],
    allowed() { throw new Error('auth failure'); }, load() { return {mount() {}}; }});
  viewer.register({id: 'bad.sync', title: '同步失败', scenes: ['gallery'],
    load() { throw new Error('secret path'); }});
  viewer.register({id: 'bad.async', title: '异步失败', scenes: ['gallery'],
    load() { return Promise.reject(new Error('secret async')); }});
  viewer.register({id: 'bad.mount', title: '挂载失败', scenes: ['gallery'],
    load() { return {mount() { throw new Error('mount'); }}; }});
  viewer.register({id: 'bad.cleanup', title: '卸载失败', scenes: ['gallery'],
    load() { return {mount() { return () => { throw new Error('cleanup'); }; }}; }});
  let healthyCleanup = 0;
  viewer.register({id: 'good', title: '正常', scenes: ['gallery'],
    load() { return {mount() { return () => healthyCleanup++; }}; }});
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const list = viewer.modules({scene: 'gallery', capabilities: {admin: true}});
    assert.equal(list.some(item => item.id === 'bad.auth'), false);
    for (const id of ['bad.sync', 'bad.async', 'bad.mount', 'bad.cleanup']) {
      const descriptor = list.find(item => item.id === id);
      assert.doesNotThrow(() => {
        const dispose = descriptor.mount(container, {scene: 'gallery', capabilities: {admin: true}});
        if (id === 'bad.cleanup') assert.doesNotThrow(() => dispose());
      });
    }
    await flush();
    await flush();
    assert.equal(unhandled.length, 0);
    const dispose = list.find(item => item.id === 'good')
      .mount(container, {scene: 'gallery', capabilities: {admin: true}});
    dispose();
    assert.equal(healthyCleanup, 1);
    assert.match(notice(page), /插件|加载|挂载|卸载|失败|异常/);
    assert.doesNotMatch(notice(page), /secret path|secret async/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

function statusPage() {
  const page = browser();
  let admin = true, authLost = false;
  page.window.agentBridgePanels = {localAdmin: () => admin};
  page.window.BridgeSDK = {isAuthLost: () => authLost};
  const selector = page.document.getElementById('instanceSel');
  selector.id = 'instanceSel';
  selector.value = 'local';
  const lights = [];
  page.document.querySelectorAll = query =>
    query === '.sui-light[data-plugin-light]' ? lights : [];
  const status = page.window.StudioUI.pluginStatus;
  return {
    page, status, lights, selector,
    setAdmin(value) { admin = value; },
    setAuthLost(value) { authLost = value; },
    create(id, options) {
      const light = status.create(id, options);
      lights.push(light);
      return light;
    }
  };
}

test('plugin status lights map lifecycle, readiness, faults and compact geometry to text and tone', () => {
  const h = statusPage(), cases = [
    ['ready', {lifecycle:'running',worker:{active:0}}, '已加载', 'ready'],
    ['ready-loaded', {lifecycle:'loaded'}, '已加载', 'ready'],
    ['active', {lifecycle:'running',worker:{active:2}}, '运行中', 'active'],
    ['active-loaded', {lifecycle:'loaded',worker:{active:1}}, '运行中', 'active'],
    ['stopping', {lifecycle:'stopping'}, '停止中', 'wait'],
    ['removed', {status:'removed'}, '已卸载', 'off'],
    ['close-failed', {close_failed:true}, '停止失败', 'error'],
    ['fallback', {fallback:true}, '旧版运行中（重载失败）', 'error'],
    ['quarantined', {fault:true}, '已隔离', 'error'],
    ['worker-disabled', {worker:{disabled:true}}, '已隔离', 'error'],
    ['reason-worker', {reason:'worker'}, '已隔离', 'error'],
    ['incompatible', {compatible:false}, '不兼容', 'error'],
    ['reason-version', {reason:'version'}, '不兼容', 'error'],
    ['rejected', {reason:'manifest'}, '包被拒', 'error'],
    ['blocked', {reason:'dependency'}, '依赖阻塞', 'wait'],
    ['waiting', {reason:'service'}, '等待服务', 'wait'],
    ['off-lifecycle', {lifecycle:'disabled'}, '已禁用', 'off'],
    ['off-enabled', {enabled:false}, '已禁用', 'off'],
    ['faulted', {status:'error'}, '故障', 'error'],
    ['not-loaded', {loaded:false}, '故障', 'error'],
    ['unknown', {}, '状态未知', 'off']
  ];
  h.status.sync(cases.map(([id, item]) => ({id, ...item})));
  for (const [id, , label, tone] of cases) {
    const light = h.create(id);
    assert.equal(light.textContent, label, id);
    assert.equal(light.title, label, id);
    assert.equal(light['aria-label'], label, id);
    assert.equal(light.role, 'status', id);
    assert.equal(light.dataset.tone, tone, id);
    assert.equal(light.className, 'sui-light', id);
  }
  const compact = h.create('ready', {compact:true});
  assert.equal(compact.className, 'sui-light sui-light-compact');
  assert.equal(compact.dataset.pluginLight, 'ready');
  assert.equal(compact.textContent, '已加载');
  // Invalid catalog identifiers are ignored rather than becoming map keys.
  h.status.sync([{id:'__proto__', lifecycle:'loaded'}, {id:'bad id', lifecycle:'loaded'}, null]);
  assert.equal(h.create('__proto__').textContent, '状态未知');
  assert.match(read('studio-ui.js'), /function pluginLights\(\)/);
  const section = read('studio-ui.js').split('function pluginLights()')[1];
  assert.doesNotMatch(section, /setInterval|setTimeout|fetch\(|await api|\/api\/tasks|platform-ui/);
});

test('plugin status aggregates active task rows, honors cancellation, progress bounds and the 32-row window', () => {
  const h = statusPage(), catalog = [
    {id:'run', lifecycle:'loaded'}, {id:'wait', lifecycle:'running'},
    {id:'bad', lifecycle:'loaded'}, {id:'dark', lifecycle:'disabled'}
  ];
  h.status.sync(catalog);
  const run = h.create('run'), wait = h.create('wait');
  const bad = h.create('bad'), dark = h.create('dark'), absent = h.create('missing');
  const ticket = h.status.ticket();
  assert.deepEqual({...ticket}, {epoch:1, instance:'local'});
  h.status.tasks([
    {plugin:'run', status:'running', progress:37.6, cancel_requested:false},
    {plugin:'wait', status:'queued', progress:null, cancel_requested:false},
    {plugin:'dark', status:'running', progress:50, cancel_requested:false},
    {plugin:'run', status:'running', progress:99, cancel_requested:false},
    {plugin:'bad', status:'done', progress:50, cancel_requested:false},
    {plugin:'bad', status:'running', progress:-1, cancel_requested:false},
    null, {plugin:'__proto__', status:'running', progress:10}
  ], ticket, 'local');
  assert.equal(run.textContent, '运行中 38% ×2');
  assert.equal(run.title, '运行中 38% ×2');
  assert.equal(run.dataset.tone, 'active');
  assert.equal(wait.textContent, '排队中');
  assert.equal(wait.dataset.tone, 'wait');
  assert.equal(bad.textContent, '运行中');
  assert.equal(bad.dataset.tone, 'active');
  assert.equal(dark.textContent, '已禁用');
  assert.equal(absent.textContent, '状态未知');

  // Cancel-requested work stays visible as cancelling and rounds display only.
  h.status.tasks([{plugin:'run', status:'running', progress:55.5, cancel_requested:true}],
    ticket, 'local');
  assert.equal(run.textContent, '取消中 56%');
  assert.equal(run.dataset.tone, 'wait');
  h.status.tasks('not-an-array', ticket, 'local');
  assert.equal(run.textContent, '已加载');
  assert.equal(wait.textContent, '已加载');

  const tick = h.status.ticket();
  h.status.tasks(Array.from({length:33}, (_, index) => ({
    plugin:'wait', status:'running', progress:10, cancel_requested:false, index
  })), tick, 'local');
  assert.equal(wait.textContent, '运行中 10% ×32');
  assert.equal(run.textContent, '已加载');
});

test('plugin task tickets reject stale epochs and clear on instance, visibility, authorization or instance loss', () => {
  const h = statusPage(), catalog = [{id:'run', lifecycle:'loaded'}];
  const light = h.create('run');
  const running = [{plugin:'run', status:'running', progress:10, cancel_requested:false}];
  const reset = rows => {
    h.status.sync(catalog);
    const ticket = h.status.ticket();
    if (rows) h.status.tasks(rows, ticket, 'local');
    return ticket;
  };
  let ticket = reset(running);
  assert.equal(light.textContent, '运行中 10%');
  // A catalog poll increments the epoch, but does not itself wipe a still-valid task.
  h.status.sync(catalog);
  const newer = h.status.ticket();
  assert.ok(newer.epoch > ticket.epoch);
  h.status.tasks([{plugin:'run', status:'running', progress:88, cancel_requested:false}], ticket, 'local');
  assert.equal(light.textContent, '运行中 10%');

  ticket = h.status.ticket();
  h.status.tasks(running, ticket, 'other');
  assert.equal(light.textContent, '已加载');
  assert.ok(h.status.ticket().epoch > ticket.epoch);

  ticket = reset(running);
  h.selector.value = 'remote';
  h.page.document.dispatchEvent({type:'change', target:h.selector});
  assert.equal(light.textContent, '已加载');
  assert.ok(h.status.ticket().epoch > ticket.epoch);
  h.selector.value = 'local';

  ticket = reset(running);
  h.page.document.hidden = true;
  h.status.tasks([], ticket, 'local');
  assert.equal(light.textContent, '已加载');
  h.page.document.hidden = false;

  ticket = reset(running);
  h.page.document.hidden = true;
  h.page.document.dispatchEvent({type:'visibilitychange'});
  assert.equal(light.textContent, '已加载');
  assert.ok(h.status.ticket().epoch > ticket.epoch);
  h.page.document.hidden = false;

  ticket = reset(running);
  h.setAuthLost(true);
  h.status.tasks([], ticket, 'local');
  assert.equal(light.textContent, '已加载');
  h.setAuthLost(false);

  ticket = reset(running);
  h.setAdmin(false);
  h.status.tasks([], ticket, 'local');
  assert.equal(light.textContent, '已加载');
  h.setAdmin(true);
  h.status.sync(catalog);
  h.setAdmin(false);
  h.status.sync(catalog);
  assert.equal(light.textContent, '已加载');
  h.setAdmin(true);

  ticket = reset(running);
  h.page.window.dispatchEvent({type:'bridge:unauthorized'});
  assert.equal(light.textContent, '状态未知');
  assert.equal(light.dataset.tone, 'off');
  h.status.tasks(running, ticket, 'local');
  assert.equal(light.textContent, '状态未知');
  assert.equal(h.status.ticket().epoch > ticket.epoch, true);
});
