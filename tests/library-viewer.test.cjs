'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const STATIC = path.join(ROOT, 'web', 'static');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const readStatic = name => fs.readFileSync(path.join(STATIC, name), 'utf8');
const turn = async (count = 2) => {
  for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve));
};
const plain = value => JSON.parse(JSON.stringify(value));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return {promise, resolve, reject};
}

class FakeText {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = String(text);
    this.parentElement = null;
  }
}

function camelName(name) {
  return name.replace(/^data-/, '').replace(/-([a-z])/g, (_, value) => value.toUpperCase());
}

function attributeValue(element, name) {
  if (Object.hasOwn(element.attributes, name)) return element.attributes[name];
  if (name.startsWith('data-')) {
    const key = camelName(name);
    if (Object.hasOwn(element.dataset, key)) return String(element.dataset[key]);
  }
  if (name === 'id') return element.id || null;
  if (name === 'class') return element.className || null;
  if (name === 'title') return element.title || null;
  if (name === 'role') return element.role ?? element.attributes.role ?? null;
  if (name === 'aria-hidden') return element.ariaHidden ?? element.attributes['aria-hidden'] ?? null;
  if (name === 'aria-current') return element.ariaCurrent ?? element.attributes['aria-current'] ?? null;
  if (name === 'draggable') return element.draggable == null ? null : String(element.draggable);
  return null;
}

function matchesSimple(element, selector) {
  if (!(element instanceof FakeElement)) return false;
  const text = selector.trim();
  if (!text || text.includes(':popover-open') || text.includes(':is(')) return false;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '#') {
      const match = /^[#]([A-Za-z0-9_-]+)/.exec(text.slice(index));
      if (!match || element.id !== match[1]) return false;
      index += match[0].length;
      continue;
    }
    if (char === '.') {
      const match = /^\.([A-Za-z0-9_-]+)/.exec(text.slice(index));
      if (!match || !element.classList.contains(match[1])) return false;
      index += match[0].length;
      continue;
    }
    if (char === '[') {
      const end = text.indexOf(']', index);
      if (end < 0) return false;
      const body = text.slice(index + 1, end).trim();
      const match = /^([A-Za-z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/.exec(body);
      if (!match) return false;
      const [, name, doubleQuoted, singleQuoted, bare] = match;
      const value = attributeValue(element, name);
      if (value == null) return false;
      const expected = doubleQuoted ?? singleQuoted ?? bare;
      if (expected !== undefined && String(value) !== expected.trim()) return false;
      if (expected === undefined && value === 'false') return false;
      index = end + 1;
      continue;
    }
    const tag = /^[A-Za-z][A-Za-z0-9_-]*/.exec(text.slice(index));
    if (!tag) return false;
    if (element.tagName !== tag[0].toUpperCase()) return false;
    index += tag[0].length;
  }
  return true;
}

function matchesSelector(element, selector) {
  return String(selector).split(',').some(part => matchesSimple(element, part));
}

function walkElements(root, output = []) {
  for (const child of root.children || []) {
    if (child instanceof FakeElement) {
      output.push(child);
      walkElements(child, output);
    }
  }
  return output;
}

class FakeElement {
  constructor(tag, ownerDocument = null) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.dataset = {};
    this.attributes = {};
    this._classes = new Set();
    this._listeners = new Map();
    this.id = '';
    this.value = '';
    this.text = '';
    this.title = '';
    this.type = '';
    this.alt = '';
    this.src = '';
    this.currentSrc = '';
    this.srcset = '';
    this.sizes = '';
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.checked = false;
    this.selected = false;
    this.draggable = false;
    this.isConnected = ownerDocument ? ownerDocument.isConnected !== false : true;
    this.tabIndex = -1;
    this.scrollTop = 0;
    this.clientWidth = 0;
    this.clientHeight = 0;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.onclick = null;
    this.onchange = null;
    this.oninput = null;
    this.onerror = null;
    this.onload = null;
    this.onclose = null;
    this.oncancel = null;
    this.ontoggle = null;
    this.style = {
      setProperty: (key, value) => { this.style[key] = String(value); },
      removeProperty: key => { delete this.style[key]; },
    };
    this.classList = {
      add: (...names) => names.forEach(name => this._classes.add(name)),
      remove: (...names) => names.forEach(name => this._classes.delete(name)),
      toggle: (name, force) => {
        const next = force === undefined ? !this._classes.has(name) : Boolean(force);
        if (next) this._classes.add(name);
        else this._classes.delete(name);
        return next;
      },
      contains: name => this._classes.has(name),
    };
  }

  get className() {
    return [...this._classes].join(' ');
  }

  set className(value) {
    this._classes = new Set(String(value || '').split(/\s+/).filter(Boolean));
  }

  get href() {
    return this._href ?? this.attributes.href ?? '';
  }

  set href(value) {
    this._href = String(value);
    this.attributes.href = String(value);
  }

  get textContent() {
    return this.children.map(child => typeof child === 'string' ? child : child.textContent).join('');
  }

  set textContent(value) {
    this.children = [];
    if (value !== '' && value != null) this.append(new FakeText(String(value)));
  }

  get firstElementChild() {
    return this.children.find(child => child instanceof FakeElement) || null;
  }

  get firstChild() {
    return this.children[0] || null;
  }

  get lastElementChild() {
    return [...this.children].reverse().find(child => child instanceof FakeElement) || null;
  }

  set innerHTML(value) {
    this.textContent = String(value || '').replace(/<[^>]*>/g, '');
  }

  get innerHTML() {
    return this.textContent;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
    else if (name === 'class') this.className = String(value);
    else if (name === 'title') this.title = String(value);
    else if (name === 'value') this.value = String(value);
    else if (name === 'type') this.type = String(value);
    else if (name === 'alt') this.alt = String(value);
    else if (name === 'src') this.src = String(value);
    else if (name === 'hidden') this.hidden = true;
    else if (name === 'disabled') this.disabled = true;
    else if (name === 'open') this.open = true;
    else if (name === 'aria-hidden' && value === 'true') this.ariaHidden = 'true';
    else if (name === 'aria-current') this.ariaCurrent = String(value);
    else if (name === 'role') this.role = String(value);
    else if (name === 'draggable') this.draggable = String(value) === 'true';
    else if (name.startsWith('data-')) this.dataset[camelName(name)] = String(value);
  }

  getAttribute(name) {
    const value = attributeValue(this, name);
    return value == null ? null : String(value);
  }

  removeAttribute(name) {
    delete this.attributes[name];
    if (name === 'src') this.src = '';
    else if (name === 'hidden') this.hidden = false;
    else if (name === 'disabled') this.disabled = false;
    else if (name === 'open') this.open = false;
    else if (name.startsWith('data-')) delete this.dataset[camelName(name)];
  }

  hasAttribute(name) {
    return this.getAttribute(name) != null;
  }

  append(...items) {
    for (const item of items) {
      if (item == null || item === false) continue;
      if (item instanceof FakeElement && item.tagName === '#FRAGMENT') {
        for (const child of [...item.children]) this.append(child);
        item.children = [];
        continue;
      }
      if (item instanceof FakeElement) {
        if (item.parentElement && item.parentElement !== this) {
          item.parentElement.children = item.parentElement.children.filter(child => child !== item);
        }
        item.parentElement = this;
        item.parentNode = this;
        item.isConnected = this.isConnected;
        this.children.push(item);
      } else if (item instanceof FakeText) {
        item.parentElement = this;
        this.children.push(item);
      } else {
        const text = new FakeText(String(item));
        text.parentElement = this;
        this.children.push(text);
      }
    }
    return this;
  }

  prepend(...items) {
    const current = [...this.children];
    this.children = [];
    this.append(...items, ...current);
    return this;
  }

  replaceChildren(...items) {
    for (const child of this.children) {
      if (child && typeof child === 'object') {
        child.parentElement = null;
        child.parentNode = null;
        child.isConnected = false;
      }
    }
    this.children = [];
    this.append(...items);
    return this;
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    }
    this.parentElement = null;
    this.parentNode = null;
    this.isConnected = false;
  }

  replaceWith(...items) {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    parent.children.splice(index, 1, ...items);
    for (const item of items) {
      if (item instanceof FakeElement) {
        item.parentElement = parent;
        item.parentNode = parent;
        item.isConnected = parent.isConnected;
      }
    }
  }

  contains(node) {
    for (let current = node; current; current = current.parentElement) {
      if (current === this) return true;
    }
    return false;
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    for (let current = this; current; current = current.parentElement) {
      if (matchesSelector(current, selector)) return current;
    }
    return null;
  }

  querySelectorAll(selector) {
    return walkElements(this).filter(node => matchesSelector(node, selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, listener, options) {
    const capture = options === true || Boolean(options?.capture);
    const once = typeof options === 'object' && Boolean(options?.once);
    const list = this._listeners.get(type) || [];
    if (!list.some(item => item.listener === listener && item.capture === capture)) {
      list.push({listener, capture, once});
      this._listeners.set(type, list);
    }
  }

  removeEventListener(type, listener, options) {
    const capture = options === true || Boolean(options?.capture);
    const list = this._listeners.get(type) || [];
    this._listeners.set(type, list.filter(item => !(item.listener === listener && item.capture === capture)));
  }

  dispatchEvent(event) {
    event.target ||= this;
    return dispatchEvent(this, event);
  }

  click() {
    if (this.disabled) return undefined;
    return dispatchEvent(this, {type: 'click', target: this});
  }

  showModal() {
    if (this.open) return;
    this.open = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
    return this.onopen?.();
  }

  close() {
    if (!this.open) return;
    this.open = false;
    const owner = this.ownerDocument;
    if (owner && owner.activeElement === this) owner.activeElement = owner.body;
    this.onclose?.();
    return this.dispatchEvent({type: 'close', target: this});
  }

  focus(options) {
    this.focused = true;
    this.focusOptions = options;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  select() {
    this.selected = true;
  }

  setSelectionRange() {}

  getBoundingClientRect() {
    if (this._rect) return this._rect;
    return {left: 0, top: 0, right: 120, bottom: 90, width: 120, height: 90};
  }

  getClientRects() {
    return this.hidden ? [] : [this.getBoundingClientRect()];
  }

  setPointerCapture() {}

  getAnimations() {
    return [];
  }

  cloneNode(deep = false) {
    const clone = new FakeElement(this.tagName, this.ownerDocument);
    clone.id = this.id;
    clone.className = this.className;
    clone.title = this.title;
    clone.type = this.type;
    clone.value = this.value;
    clone.src = this.src;
    clone.currentSrc = this.currentSrc;
    clone.alt = this.alt;
    clone.hidden = this.hidden;
    clone.disabled = this.disabled;
    clone.open = this.open;
    clone.dataset = {...this.dataset};
    clone.attributes = {...this.attributes};
    if (deep) {
      for (const child of this.children) {
        clone.append(child instanceof FakeElement ? child.cloneNode(true) : child);
      }
    }
    return clone;
  }
}

class FakeDocument {
  constructor() {
    this.ownerDocument = this;
    this._ids = new Map();
    this._listeners = new Map();
    this.defaultView = null;
    this.hidden = false;
    this.activeElement = null;
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.documentElement = new FakeElement('html', this);
    this.documentElement.clientWidth = 1440;
    this.documentElement.clientHeight = 900;
    this.readyState = 'complete';
    this.visibilityState = 'visible';
    this.location = new URL('https://studio.invalid/');
    this.activeElement = this.body;
  }

  getElementById(id) {
    return this._ids.get(id) || null;
  }

  register(id, tag = 'div', attrs = '') {
    const element = new FakeElement(tag, this);
    element.id = id;
    if (/\shidden\b/.test(attrs)) element.hidden = true;
    if (/\sdisabled\b/.test(attrs)) element.disabled = true;
    const pressed = /\saria-pressed="([^"]+)"/.exec(attrs);
    if (pressed) element.ariaPressed = pressed[1];
    for (const match of attrs.matchAll(/\s(data-[A-Za-z0-9_-]+)="([^"]*)"/g)) {
      element.dataset[camelName(match[1])] = match[2];
    }
    this._ids.set(id, element);
    return element;
  }

  createElement(tag) {
    return new FakeElement(tag, this);
  }

  createDocumentFragment() {
    return new FakeElement('#fragment', this);
  }

  createTextNode(text) {
    return new FakeText(text);
  }

  addEventListener(type, listener, options) {
    const capture = options === true || Boolean(options?.capture);
    const once = typeof options === 'object' && Boolean(options?.once);
    const list = this._listeners.get(type) || [];
    if (!list.some(item => item.listener === listener && item.capture === capture)) {
      list.push({listener, capture, once});
      this._listeners.set(type, list);
    }
  }

  removeEventListener(type, listener, options) {
    const capture = options === true || Boolean(options?.capture);
    const list = this._listeners.get(type) || [];
    this._listeners.set(type, list.filter(item => !(item.listener === listener && item.capture === capture)));
  }

  querySelectorAll(selector) {
    const roots = [this.head, this.body, ...this._ids.values()];
    const seen = new Set();
    const found = [];
    for (const root of roots) {
      for (const node of [...(matchesSelector(root, selector) ? [root] : []), ...walkElements(root)]) {
        if (!seen.has(node) && matchesSelector(node, selector)) {
          seen.add(node);
          found.push(node);
        }
      }
    }
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  importNode(source, deep = false) {
    const clone = source.cloneNode(deep);
    const register = node => {
      if (!(node instanceof FakeElement)) return;
      node.ownerDocument = this;
      if (node.id) this._ids.set(node.id, node);
      for (const child of node.children) register(child);
    };
    register(clone);
    return clone;
  }
}

function eventPath(target) {
  const path = [];
  for (let node = target; node; node = node.parentElement) path.push(node);
  const document = target.ownerDocument;
  if (document && path.at(-1) !== document) path.push(document);
  return path;
}

function dispatchEvent(target, event) {
  const document = target.ownerDocument || target;
  if (!event.target) event.target = target;
  if (!event.preventDefault) event.preventDefault = () => { event.defaultPrevented = true; };
  if (!event.stopPropagation) event.stopPropagation = () => { event.propagationStopped = true; };
  if (!event.stopImmediatePropagation) event.stopImmediatePropagation = () => {
    event.propagationStopped = true;
    event.immediateStopped = true;
  };
  if (!event.composedPath) event.composedPath = () => path.slice();
  const path = eventPath(target);
  const invoke = (node, capture) => {
    event.currentTarget = node;
    const list = (node === document ? node._listeners : node._listeners)?.get(event.type) || [];
    for (const item of [...list]) {
      if (item.capture !== capture) continue;
      if (item.once) node.removeEventListener(event.type, item.listener, capture);
      event.immediateStopped = false;
      item.listener.call(node, event);
      if (event.immediateStopped) break;
    }
  };
  let result;
  for (let i = path.length - 1; i >= 0 && !event.propagationStopped; i--) invoke(path[i], true);
  for (const node of path) {
    if (event.propagationStopped) break;
    event.currentTarget = node;
    const list = node._listeners?.get(event.type) || [];
    for (const item of list) {
      if (item.capture) continue;
      if (item.once) node.removeEventListener(event.type, item.listener, false);
      event.immediateStopped = false;
      const value = item.listener.call(node, event);
      if (value !== undefined) result = value;
      if (event.immediateStopped) break;
    }
    if (!event.immediateStopped && typeof node[`on${event.type}`] === 'function') {
      const value = node[`on${event.type}`].call(node, event);
      if (value !== undefined) result = value;
    }
  }
  if (event.type === 'click') target.clicked = true;
  return result;
}

function safeUrl(raw, location, options = {}) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(value)) {
    return options.allowData === false ? '' : value;
  }
  if (/^blob:/i.test(value)) return options.allowBlob === false ? '' : value;
  try {
    const url = new URL(value, location.href);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (url.origin !== location.origin) return '';
    return url.pathname + url.search + url.hash;
  } catch {
    return '';
  }
}

function baseWindow(document, initial = {}) {
  const storage = new Map();
  const log = {
    copies: [],
    sdk: [],
    mediaApi: [],
    dialogs: [],
    opened: [],
    windows: [],
  };
  const window = {
    document,
    location: document.location,
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
      clear: () => storage.clear(),
    },
    navigator: {
      clipboard: {
        writeText: async text => {
          log.copies.push(text);
        },
      },
      userAgent: 'view01-test',
    },
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    confirm: () => true,
    alert() {},
    toast() {},
    setTimeout,
    clearTimeout,
    setImmediate,
    queueMicrotask,
    requestAnimationFrame: callback => {
      callback(0);
      return 1;
    },
    cancelAnimationFrame() {},
    matchMedia: query => ({matches: false, media: query, addEventListener() {}, removeEventListener() {}}),
    addEventListener(type, listener, options) {
      const capture = options === true || Boolean(options?.capture);
      const once = typeof options === 'object' && Boolean(options?.once);
      const list = log.windows[type] || (log.windows[type] = []);
      if (!list.some(item => item.listener === listener && item.capture === capture)) {
        list.push({listener, capture, once});
      }
    },
    removeEventListener(type, listener, options) {
      const capture = options === true || Boolean(options?.capture);
      const list = log.windows[type] || [];
      log.windows[type] = list.filter(item => !(item.listener === listener && item.capture === capture));
    },
    dispatchEvent(event) {
      for (const item of [...(log.windows[event.type] || [])]) {
        if (item.once) window.removeEventListener(event.type, item.listener, item.capture);
        item.listener.call(window, event);
      }
    },
    getComputedStyle: () => ({filter: ''}),
    CustomEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    MutationObserver: class {
      constructor() {}
      observe() {}
      disconnect() {}
    },
  };
  window.window = window;
  window.self = window;
  window.parent = window;
  window.top = window;
  window.console = console;
  window.AbortController = AbortController;
  window.AbortSignal = AbortSignal;
  window.DOMException = DOMException;
  window.URL = URL;
  window.URLSearchParams = URLSearchParams;
  window.structuredClone = structuredClone;
  window.crypto = globalThis.crypto;
  window.Event = class {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  Object.assign(window, initial);
  document.defaultView = window;
  return {window, storage, log};
}

function loadViewerModule(context) {
  const source = readStatic('library-viewer.js')
    .replace(/^export\s+/gm, '');
  vm.runInContext(`${source}\nglobalThis.__libraryViewer={openViewer,openImage};`, context);
  return context.__libraryViewer;
}

function loadUiKit(window, document) {
  const context = window;
  const workbench = readStatic('workbench-grid.js');
  const studio = readStatic('studio-ui.js');
  vm.runInContext(workbench, context, {filename: 'uikit/workbench-grid.js'});
  vm.runInContext(studio, context, {filename: 'uikit/studio-ui.js'});
  return Boolean(window.StudioUI?.viewer);
}

async function mediaHarness({
  admin = true,
  uikit = false,
  standAlone = false,
  sdkHandler = null,
  apiHandler = null,
} = {}) {
  const document = new FakeDocument();
  const html = readStatic('index.html');
  const parsed = [...html.matchAll(/<(\w+)\b([^>]*?\bid="([^"]+)"[^>]*)>/g)];
  for (const [, tag, attrs, id] of parsed) document.register(id, tag, attrs);
  const base = baseWindow(document, {INTAKE_STANDALONE: standAlone});
  const window = base.window;
  const log = base.log;
  const controller = {sdkHandler, apiHandler};

  window.BridgeSDK = {
    safeUrl: (raw, options) => safeUrl(raw, window.location, options),
    api: async (url, options = {}) => {
      const body = options.body ? JSON.parse(String(options.body)) : null;
      log.sdk.push({url, options, body});
      if (controller.sdkHandler) return controller.sdkHandler(url, options, body);
      return {items: []};
    },
  };
  window.safeMediaURL = url => window.BridgeSDK.safeUrl(url, {allowData: true, allowBlob: true});
  window.agentBridgePanels = {
    localAdmin: () => admin,
    list: () => [],
    current: () => 'creative_studio',
    generation: () => 1,
    open() {},
  };
  window.api = async (url, options = {}) => {
    log.mediaApi.push({url, options});
    if (controller.apiHandler) return controller.apiHandler(url, options);
    return {items: [], count: 0, more: false};
  };
  window.$ = id => document.getElementById(String(id).replace(/^#/, ''));
  window.confirm = () => true;

  const context = vm.createContext(window);
  // The classic scripts receive `window` and `document` through their real globals.
  if (uikit) assert.equal(loadUiKit(window, document), true, 'UIKIT viewer module should load');
  for (const file of ['shelf-viewer.js', 'gallery.js', 'media-shelf.js']) {
    vm.runInContext(readStatic(file), context, {filename: file});
  }

  // Add the real wardrobe preview helper to the same document for the album click path.
  const wardrobeSource = read('plugins/creative_studio/static/wardrobe.js').replace(/^export\s+/gm, '');
  vm.runInContext(wardrobeSource, context, {filename: 'wardrobe.js'});

  const h = {
    ...base,
    document,
    context,
    window: context,
    controller,
    ShelfViewer: context.ShelfViewer,
    StudioImages: context.StudioImages,
    MediaShelf: context.MediaShelf,
    previewNode: context.previewNode,
    $: id => document.getElementById(id),
    stage: document.getElementById('shelfLightboxStage'),
    box: document.getElementById('shelfLightbox'),
    ids: document._ids,
    async settle() {
      await turn(3);
      if (context.__paint) {
        const paint = context.__paint;
        context.__paint = null;
        paint();
      }
      await turn(2);
    },
    trigger() {
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.isConnected = true;
      document.body.append(trigger);
      trigger.focus();
      return trigger;
    },
  };
  return h;
}

class FakeDOMParser {
  parseFromString(fragment) {
    const document = new FakeDocument();
    const box = new FakeElement('dialog', document);
    box.id = 'shelfLightbox';
    document._ids.set(box.id, box);
    for (const [, tag, attrs, id] of fragment.matchAll(/(\w+)\b([^>]*?\bid="([^"]+)"[^>]*)/g)) {
      if (id === 'shelfLightbox') continue;
      const element = new FakeElement(tag, document);
      element.id = id;
      const cls = /\bclass="([^"]*)"/.exec(attrs);
      if (cls) element.className = cls[1];
      if (/\shidden\b/.test(attrs)) element.hidden = true;
      if (/\sdisabled\b/.test(attrs)) element.disabled = true;
      for (const attr of attrs.matchAll(/\s(data-[A-Za-z0-9_-]+|aria-[A-Za-z0-9_-]+|role|type|value)="([^"]*)"/g)) {
        element.setAttribute(attr[1], attr[2]);
      }
      document._ids.set(id, element);
      box.append(element);
    }
    return {getElementById: id => document._ids.get(id) || null, document};
  }
}

async function standaloneHarness({admin = true, intakeStandalone = false, failFetch = false} = {}) {
  const document = new FakeDocument();
  document.location = new URL('https://studio.invalid/plugin/intake/');
  const base = baseWindow(document, {INTAKE_STANDALONE: intakeStandalone});
  const window = base.window;
  const imports = [];
  const fetched = [];
  let mediaShelfLoadedWithBox = false;
  window.DOMParser = FakeDOMParser;
  window.fetch = async url => {
    fetched.push(url);
    if (failFetch) return {ok: false, status: 503};
    return {ok: true, status: 200, text: async () => readStatic('index.html')};
  };
  window.BridgeSDK = {
    safeUrl: (raw, options) => safeUrl(raw, window.location, options),
    api: async url => {
      base.log.sdk.push({url});
      if (url === '/api/me') return {role: 'admin', local_admin: admin};
      throw Error('unexpected SDK path ' + url);
    },
    onUnauthorized: listener => {
      base.log.unauthorized = listener;
      return () => {};
    },
  };
  window.agentBridgePanels = undefined;
  const context = vm.createContext(window);
  const gallerySource = readStatic('gallery.js').replace(
    "await import('/static/library-viewer.js')", "await __importStatic('/static/library-viewer.js')");
  const loadScript = path => {
    imports.push(path);
    if (path === '/static/gallery.js') {
      vm.runInContext(gallerySource, context, {filename: path});
      return {};
    }
    if (path === '/static/shelf-keys.js') return {};
    if (path === '/static/workbench-grid.js' || path === '/static/studio-ui.js' ||
        path === '/static/shelf-viewer.js' || path === '/static/media-shelf.js') {
      if (path === '/static/media-shelf.js') mediaShelfLoadedWithBox = Boolean(document.getElementById('shelfLightbox'));
      vm.runInContext(readStatic(path.split('/').pop()), context, {filename: path});
      return {};
    }
    if (path === '/static/library-viewer.js') return context.__standaloneModule;
    throw Error('unexpected import ' + path);
  };
  context.__importStatic = async path => loadScript(path);
  const moduleSource = readStatic('library-viewer.js')
    .replace(/import\((['"])([^'"]+)\1\)/g, (_, quote, path) => `__importStatic(${quote}${path}${quote})`)
    .replace(/^export\s+/gm, '')
    + '\nglobalThis.__standaloneModule={openViewer,openImage,loadShelf};';
  vm.runInContext(moduleSource, context, {filename: 'library-viewer.js'});
  await turn(3);
  return {...base, document, context, window, imports, fetched, loadScript,
    module: context.__standaloneModule,
    mediaShelfLoadedWithBox: () => mediaShelfLoadedWithBox,
    links: () => walkElements(document.head).filter(node => node.tagName === 'LINK')};
}

function workRef(id, sha = `sha-${id}`) {
  return {work_id: id, role: 'formal_preview', sha256: sha};
}

function styleSnapshot(name = '历史画风甲') {
  return {
    name,
    models: [
      {stage: '阶段 1', name: '基础模型-A'},
      {stage: '阶段 2', name: '细化模型-B'},
    ],
    loras: [
      {stage: '阶段 1', name: '柔光.safetensors', strength: 0.72, clipStrength: 0.5, active: true},
      {stage: '阶段 2', name: '旧禁用样式.safetensors', strength: 0.35, clipStrength: 0.2, active: false},
    ],
    words: 'masterpiece, 1girl, <lora:ink:0.7>, 画师: 合成画师\n  保留  连续空格，\n[蓝发:红瞳] 😀',
  };
}

function clickableImage(document, {src = 'data:image/png;base64,iVBORw0KGgo=', scene = 'character'} = {}) {
  const container = document.createElement('div');
  container.dataset.viewerScene = scene;
  container.className = 'actorGrid';
  const image = document.createElement('img');
  image.alt = '合成角色图';
  image.src = src;
  image.currentSrc = src;
  image.dataset.name = '合成角色图';
  image.getBoundingClientRect = () => ({left: 0, top: 0, right: 120, bottom: 90, width: 120, height: 90});
  container.append(image);
  document.body.append(container);
  return {container, image};
}

test('[LV-01] real script order keeps the viewer module on demand', async () => {
  const html = readStatic('index.html');
  const order = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(match => match[1]);
  const shelf = order.indexOf('/static/shelf-viewer.js');
  const gallery = order.indexOf('/static/gallery.js');
  const shelfGrid = order.indexOf('/static/media-shelf.js');
  assert.ok(shelf > 0 && gallery > shelf && shelfGrid > gallery, JSON.stringify(order));
  assert.equal(order.includes('/static/library-viewer.js'), false);
  assert.equal(html.includes('/static/library-viewer.css'), true);

  const h = await mediaHarness();
  assert.equal(typeof h.ShelfViewer.adapt, 'function');
  assert.equal(typeof h.ShelfViewer.mount, 'function');
  assert.equal(typeof h.StudioImages.view, 'function');
  assert.equal(typeof h.StudioImages.fromImage, 'function');
  assert.equal(h.log.sdk.length, 0);
  assert.equal(h.log.mediaApi.length, 0);
  assert.equal(h.box.open, false);
});

test('[LV-02] source adapters preserve image, indexed ref, formal preview and permissions', async () => {
  const h = await mediaHarness();
  const adapter = h.ShelfViewer.adapt;

  const image = adapter({title: '旧 data 图', image: 'data:image/png;base64,AAAA'}, 0);
  assert.equal(image.url, 'data:image/png;base64,AAAA');
  assert.equal(image.previewOnly, true);
  assert.equal(image.capabilities.style, true);

  const ref = adapter({title: '旧索引图', ref: {scope: 'gallery', resource_id: 'r-1', version: 'v-1'}}, 1);
  assert.equal(ref.url, '/api/intake/assets/original?scope=gallery&resource_id=r-1&version=v-1');
  assert.equal(ref.preview, '/api/intake/assets/preview?scope=gallery&resource_id=r-1&version=v-1&size=640');
  assert.equal(typeof ref.readMetadata, 'function');
  assert.equal(ref.scene, 'material');

  const formal = adapter({title: '正式预览', scene: 'character', workRef: workRef('work-a')}, 2);
  assert.equal(formal.url, '/api/creative_studio/preview-file?work_id=work-a&role=formal_preview&sha256=sha-work-a');
  assert.equal(formal.thumb, formal.url + '&size=320');
  assert.equal(formal.scene, 'character');
  assert.equal(typeof formal.readMetadata, 'function');

  const masked = adapter({title: '不可见', src: '/media/x.png', masked: true}, 3);
  const denied = adapter({title: '无权', src: '/media/x.png', capabilities: {allowed: false}}, 4);
  const unsafe = adapter({title: '外链', src: 'https://evil.invalid/x.png'}, 5);
  assert.equal(masked, undefined);
  assert.equal(denied, undefined);
  assert.equal(unsafe, undefined);

  const restricted = adapter({
    title: '限制布局',
    src: '/media/x.png',
    capabilities: {sidebar: false, toolbar: false, thumbnails: false},
  }, 6);
  assert.equal(restricted.capabilities.sidebar, false);
  assert.equal(restricted.capabilities.toolbar, false);
  assert.equal(restricted.capabilities.thumbnails, false);
});

test('[LV-03] historical ref reader rejects changed versions and does not promote edited cards', async () => {
  const h = await mediaHarness({admin: true});
  const reader = h.ShelfViewer.assetReader({scope: 'gallery', resource_id: 'r-1', version: 'v-1'});
  const good = {
    scope: 'gallery', resource_id: 'r-1', version: 'v-1', kind: 'image',
    prompt: {
      source: 'comfyui',
      model_chain: ['基础模型-A', '细化模型-B'],
      groups: [{stage: '阶段 1', loras: [{name: '柔光', strength: 0.7, clipStrength: 0.4, active: false}]}],
      style_words: '原始画风词',
    },
  };
  h.controller.sdkHandler = async () => good;
  const first = await reader(false, new AbortController().signal);
  assert.deepEqual(plain(first.style.models), [
    {stage: '阶段 1', name: '基础模型-A'},
    {stage: '阶段 2', name: '细化模型-B'},
  ]);
  assert.deepEqual(plain(first.style.loras), [
    {name: '柔光', strength: 0.7, clipStrength: 0.4, active: false, stage: '阶段 1'},
  ]);
  assert.equal(first.style.words, '原始画风词');
  assert.equal(h.log.sdk[0].url, '/api/intake/assets?scope=gallery&resource_id=r-1&version=v-1');

  h.controller.sdkHandler = async () => ({...good, version: 'v-2'});
  await assert.rejects(() => reader(false, new AbortController().signal), /版本已变更/);

  h.controller.sdkHandler = async () => ({
    scope: 'gallery', resource_id: 'r-1', version: 'v-1', kind: 'image',
    style: {source: 'manual', style_words: '当前手工词', example_image: {scope: 'x'}},
  });
  const edited = await reader(false, new AbortController().signal);
  assert.deepEqual(plain(edited), {style: {}});

  const fullData = {scope: 'gallery', resource_id: 'r-1', version: 'v-1', kind: 'image', params: {seed: 7}};
  h.controller.sdkHandler = async () => fullData;
  assert.deepEqual(plain(await reader(true, new AbortController().signal)), fullData);
});

test('[LV-04] formal preview snapshot validates work identity and carries full flag', async () => {
  const h = await mediaHarness();
  const item = h.ShelfViewer.adapt({title: '快照', workRef: workRef('work-a')}, 0);
  const pending = deferred();
  h.controller.sdkHandler = async (url, options, body) => {
    pending.resolve({url, options, body});
    return {workRef: body.workRef, style: styleSnapshot()};
  };
  const signal = new AbortController().signal;
  const result = await item.readMetadata(false, signal);
  const call = await pending.promise;
  assert.equal(call.url, '/api/creative_studio/previews');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.signal, signal);
  assert.equal(call.body.action, 'metadata');
  assert.equal(call.body.full, false);
  assert.deepEqual(plain(call.body.workRef), workRef('work-a'));
  assert.equal(result.style.name, '历史画风甲');

  h.controller.sdkHandler = async (url, options, body) => ({
    workRef: {...body.workRef, sha256: 'different'}, style: styleSnapshot(),
  });
  await assert.rejects(() => item.readMetadata(true, new AbortController().signal), /版本不一致/);
});

test('[LV-05] real character portrait opens on demand and title still opens profile', async () => {
  const media = await mediaHarness({
    sdkHandler: async (url, options, body) => ({
      workRef: body.workRef,
      style: styleSnapshot(body.workRef.work_id === 'role-b' ? '角色乙历史画风' : '角色甲历史画风'),
    }),
  });
  const charDoc = new FakeDocument();
  charDoc.location = new URL('https://studio.invalid/plugin/creative_studio/');
  const missingId = {current: null};
  charDoc.getElementById = id => {
    if (id === 'characterBoardStyle' && missingId.current) return missingId.current;
    return charDoc._ids.get(id) || null;
  };
  const base = baseWindow(charDoc);
  const context = vm.createContext(base.window);
  media.StudioImages.install(charDoc);
  context.S = {
    doc: {
      characters: [
        {
          id: 'actor-a', title: '角色甲', oc: true, category: '合成', tags: ['测试'],
          image: 'data:image/png;base64,AAAA', traits: '银发', clothes: ['旧衣'],
        },
        {id: 'actor-b', title: '缺图角色', oc: false, category: '普通', traits: '黑发', clothes: []},
      ],
      expressions: [],
    },
    p: {sections: []},
    s: {pages: []},
    characterView: true,
  };
  context.M = {id: () => 'new-id'};
  context.render = () => {};
  context.revisions = () => {};
  context.modal = {open: false, close() { this.open = false; }};
  context.confirm = () => true;
  context.dialog = (caption, ...children) => {
    base.log.dialogs.push({caption, children});
    context.modal.open = true;
  };
  const make = (tag, cls = '', ...children) => {
    const node = charDoc.createElement(tag);
    node.className = cls;
    node.append(...children.filter(child => child != null));
    return node;
  };
  const button = (text, action, cls = '', aria = '') => {
    const node = make('button', cls, text);
    node.type = 'button';
    node.title = aria || text;
    node.setAttribute('aria-label', aria || text);
    node.onclick = event => action?.(event);
    return node;
  };
  context.el = make;
  context.div = (...children) => make('div', '', ...children);
  context.row = (...children) => make('div', 'row', ...children);
  context.btn = button;
  context.hint = text => make('span', 'hint', text);
  context.glyph = name => make('span', 'glyph', name);
  context.field = (value, placeholder, oninput, type = 'text') => {
    const node = make(type === 'area' ? 'textarea' : 'input', '');
    node.value = value ?? '';
    node.placeholder = placeholder;
    node.oninput = () => oninput?.(node.value, node);
    return node;
  };
  context.select = (options, value, onchange, label = '') => {
    const node = make('select', '');
    node.setAttribute('aria-label', label);
    for (const option of options) {
      const [optionValue, title] = Array.isArray(option) ? option : [option, option];
      const entry = make('option', '', title);
      entry.value = optionValue;
      node.append(entry);
    }
    node.value = value ?? '';
    node.onchange = () => onchange?.(node.value, node);
    return node;
  };
  context.__wardrobe = {resolveLook: () => ({images: []}), previewNode: () => make('img')};
  context.__loadViewer = async () => {
    context.__loads = (context.__loads || 0) + 1;
    return {openImage: (...args) => {
      context.__opened = context.__opened || [];
      context.__opened.push(args);
      return media.StudioImages.fromImage(...args);
    }};
  };
  let source = read('plugins/creative_studio/static/characters.js')
    .replace(/^export\s+function mountCharacters/m, 'function mountCharacters')
    .replace("await import('/static/library-viewer.js')", 'await __loadViewer()')
    .replace("import('./wardrobe.js')", 'Promise.resolve(__wardrobe)');
  vm.runInContext(source, context, {filename: 'characters.js'});
  const root = charDoc.createElement('section');
  root.id = 'characterBoard';
  charDoc.body.append(root);
  context.mountCharacters(root, true);
  const portraits = root.querySelectorAll('.actorPortrait');
  const actorOpen = root.querySelectorAll('.actorOpen');
  assert.equal(portraits.length, 2);
  assert.equal(actorOpen.length, 2);
  assert.equal(context.__loads || 0, 0);
  const actorCard = root.querySelectorAll('.actorCard').find(card => card.textContent.includes('角色甲'));
  const portrait = actorCard.querySelector('.actorPortrait');
  const portraitImage = portrait.querySelector('img');
  assert.equal(actorCard.querySelector('.actorOpen').textContent.includes('角色甲'), true);
  assert.equal(portrait.contains(portraitImage), true);
  const portraitResult = await portraitImage.click();
  assert.equal(context.__loads, 1);
  assert.equal(context.__opened.length, 1);
  assert.equal(context.__opened[0][0], portraitImage);
  assert.equal(base.log.dialogs.length, 0);
  assert.ok(portraitResult);
  assert.equal(media.box.open, true);
  assert.equal(media.$('shelfDetailName').textContent, '角色甲');
  media.$('shelfClose').click();
  assert.equal(portrait.focusOptions?.preventScroll, true);

  const roleA = workRef('role-a');
  const roleB = workRef('role-b');
  portraitImage.dataset.workRef = JSON.stringify(roleB);
  portraitImage.dataset.workRefs = JSON.stringify([roleA, roleB]);
  await portraitImage.click();
  await media.settle();
  assert.equal(media.box.open, true);
  assert.equal(context.__loads, 2);
  assert.equal(context.__opened.length, 2);
  assert.equal(media.$('shelfDetailName').textContent, '角色甲');
  assert.equal(media.$('shelfPosition').textContent, '2 / 2');
  assert.match(media.$('shelfModules').textContent, /角色乙历史画风/);
  media.$('shelfClose').click();
  assert.equal(portrait.focusOptions?.preventScroll, true);

  const profile = actorCard.querySelector('.actorOpen');
  profile.onclick({});
  assert.equal(base.log.dialogs.at(-1).caption, '角色甲');
  assert.equal(context.__opened.length, 2);

  const missingCard = root.querySelectorAll('.actorCard').find(card => card.textContent.includes('缺图角色'));
  const missingPortrait = missingCard.querySelector('.actorPortrait');
  assert.match(missingPortrait.textContent, /暂无预览/);
  missingPortrait.onclick({});
  assert.equal(base.log.dialogs.at(-1).caption, '缺图角色');
});

test('[LV-06] media shelf renders historical style, colored words and exact original copy', async () => {
  const h = await mediaHarness({
    uikit: false,
    sdkHandler: async (url, options, body) => {
      if (url !== '/api/creative_studio/previews') throw Error('unexpected ' + url);
      return {workRef: body.workRef, style: body.workRef.work_id === 'work-b' ? styleSnapshot('历史画风乙') : styleSnapshot()};
    },
  });
  const trigger = h.trigger();
  const items = [
    {title: '图甲', scene: 'character', workRef: workRef('work-a')},
    {title: '图乙', scene: 'character', workRef: workRef('work-b')},
  ];
  const opening = h.StudioImages.view(items, 0, trigger);
  assert.equal(await opening, true);
  await h.settle();
  assert.equal(h.box.open, true);
  assert.equal(h.$('shelfDetailName').textContent, '图甲');
  assert.equal(h.stage.firstElementChild.src, h.ShelfViewer.adapt(items[0], 0).url);
  const style = h.$('shelfModules').querySelector('[data-module="style"]');
  assert.ok(style);
  assert.match(style.textContent, /历史画风甲/);
  assert.match(style.textContent, /阶段 01|阶段 1/);
  assert.match(style.textContent, /基础模型-A/);
  assert.match(style.textContent, /细化模型-B/);
  assert.match(style.textContent, /柔光\.safetensors/);
  assert.match(style.textContent, /0\.72/);
  assert.match(style.textContent, /0\.35/);
  assert.match(style.textContent, /已停用/);
  assert.match(style.textContent, /保留  连续空格/);

  const words = style.querySelectorAll('.ms-style-words')[0];
  assert.ok(words);
  const colored = words.querySelectorAll('span.ms-token-lora');
  assert.ok(colored.length >= 1, 'lora syntax should be colored');
  assert.ok(words.querySelectorAll('span.ms-token-artist').length >= 1, 'artist syntax should be colored');
  const copy = [...style.querySelectorAll('button')].find(button => /复制.*原文/.test(button.title));
  assert.ok(copy);
  await copy.click();
  assert.equal(h.log.copies.at(-1), styleSnapshot().words);
  assert.equal(h.$('shelfDetailName').textContent, '图甲');
  assert.match(h.$('shelfDetailStatus').textContent, /已复制/);

  // The second image receives its own snapshot and never reuses the first one.
  await h.$('shelfNext').click();
  await h.settle();
  assert.equal(h.$('shelfDetailName').textContent, '图乙');
  const second = h.$('shelfModules').querySelector('[data-module="style"]');
  assert.match(second.textContent, /历史画风乙/);
  assert.doesNotMatch(second.textContent, /历史画风甲/);
  assert.deepEqual(h.log.mediaApi, [], 'previewOnly workRef must not call gallery APIs');
  assert.equal(h.log.sdk.filter(call => call.body?.action === 'metadata' && call.body.full).length, 0);

  // Close returns focus to the supplied trigger and leaves underlying state untouched.
  const filter = h.$('galQuery');
  const scroller = h.$('shelfResults');
  filter.value = '原筛选';
  scroller.scrollTop = 321;
  h.$('shelfClose').click();
  assert.equal(h.box.open, false);
  assert.equal(filter.value, '原筛选');
  assert.equal(scroller.scrollTop, 321);
  assert.equal(trigger.focusOptions?.preventScroll, true);
});

test('[LV-07] missing history fields are explicit and never borrow the previous image', async () => {
  const h = await mediaHarness({
    sdkHandler: async (url, options, body) => ({
      workRef: body.workRef,
      style: body.workRef.work_id === 'work-full' ? styleSnapshot() : {},
    }),
  });
  const items = [
    {title: '完整', scene: 'style', workRef: workRef('work-full')},
    {title: '缺项', scene: 'style', workRef: workRef('work-empty')},
  ];
  await h.StudioImages.view(items, 0, h.trigger());
  await h.settle();
  assert.match(h.$('shelfModules').textContent, /历史画风甲/);
  await h.$('shelfNext').click();
  await h.settle();
  const style = h.$('shelfModules').querySelector('[data-module="style"]');
  assert.ok(style);
  assert.match(style.textContent, /画风名称未记录/);
  assert.match(style.textContent, /未记录/);
  assert.doesNotMatch(style.textContent, /历史画风甲/);
});

test('[LV-08] full metadata is lazy, abortable on switch and close, and late responses cannot overwrite', async () => {
  const requests = [];
  const h = await mediaHarness({
    sdkHandler: async (url, options, body) => {
      if (body.full) {
        const pending = deferred();
        requests.push({kind: 'full', id: body.workRef.work_id, signal: options.signal, pending});
        return pending.promise;
      }
      return {workRef: body.workRef, style: styleSnapshot(body.workRef.work_id === 'work-b' ? '历史画风乙' : '历史画风甲')};
    },
  });
  const items = [
    {title: '图甲', scene: 'style', workRef: workRef('work-a')},
    {title: '图乙', scene: 'style', workRef: workRef('work-b')},
  ];
  await h.StudioImages.view(items, 0, h.trigger());
  await h.settle();
  assert.equal(h.log.sdk.some(call => call.body?.full === true), false);
  const metadata = h.$('shelfModules').querySelector('[data-module="metadata"]');
  assert.ok(metadata);
  assert.equal(metadata.open, false);
  metadata.open = true;
  metadata.ontoggle();
  await turn(1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'full');
  assert.equal(requests[0].signal.aborted, false);

  // Switch before the full response arrives; the old read must be aborted and unable to write.
  await h.$('shelfNext').click();
  await h.settle();
  assert.equal(requests[0].signal.aborted, true);
  requests[0].pending.resolve({
    params: {seed: 999},
    prompt_id: 'late-after-switch',
    graph: {node: 'stale'},
  });
  await turn(2);
  assert.doesNotMatch(h.$('shelfModules').textContent, /late-after-switch/);
  assert.match(h.$('shelfModules').textContent, /历史画风乙/);

  // Closing during a read aborts it and ignores a late resolution.
  const second = h.$('shelfModules').querySelector('[data-module="metadata"]');
  second.open = true;
  second.ontoggle();
  await turn(1);
  const last = requests.at(-1);
  assert.equal(last.id, 'work-b');
  h.$('shelfClose').click();
  assert.equal(last.signal.aborted, true);
  last.pending.resolve({params: {seed: 111}, prompt_id: 'late-after-close'});
  await turn(2);
  assert.equal(h.box.open, false);
  assert.equal(h.$('shelfModules').children.length, 0);
});

test('[LV-09] multi-image album from wardrobe preview keeps tile choice and prevents wrong image', async () => {
  const h = await mediaHarness({
    sdkHandler: async (url, options, body) => ({workRef: body.workRef, style: styleSnapshot()}),
  });
  const album = [
    {id: 'pv-1', image: 'data:image/png;base64,AAAA'},
    {id: 'pv-2', image: 'data:image/png;base64,BBBB'},
  ];
  const image = h.previewNode(album[1], '套装预览', album);
  assert.equal(image.studioAlbum.items, album);
  assert.equal(image.studioAlbum.index, 1);
  const tile = h.document.createElement('button');
  tile.className = 'lookTile';
  let tilesClicked = 0;
  tile.onclick = () => { tilesClicked++; };
  tile.append(image, h.document.createTextNode ? h.document.createTextNode('套装标题') : '套装标题');
  h.document.body.append(tile);
  image.currentSrc = image.src;
  image.getBoundingClientRect = () => ({left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100});
  image.click();
  await turn(2);
  assert.equal(tilesClicked, 0, 'clicking the preview image must not choose the tile');
  assert.equal(h.box.open, true);
  assert.equal(h.$('shelfDetailName').textContent, '套装预览');
  assert.equal(h.$('shelfPosition').textContent, '2 / 2');
  assert.equal(h.stage.firstElementChild.src, album[1].image);
});

test('[LV-10] previewOnly permission paths do not mutate or leak gallery operations', async () => {
  const h = await mediaHarness({
    admin: false,
    sdkHandler: async () => ({items: []}),
  });
  const workItems = [{title: '无权工作', scene: 'history', workRef: workRef('work-x')}];
  assert.equal(await h.StudioImages.view(workItems, 0, h.trigger()), false);
  assert.equal(h.box.open, false);
  assert.equal(h.log.sdk.length, 0);

  const external = h.ShelfViewer.adapt({title: '外部图', src: '/api/intake/assets/preview?scope=gallery&resource_id=r&version=1'}, 0);
  assert.ok(external);
  assert.equal(external.readMetadata, null);
  assert.equal(external.capabilities.plugins, false);
  const opened = await h.MediaShelf.open(external, [external], h.trigger());
  assert.equal(opened, true);
  await turn(1);
  assert.equal(h.$('shelfDetailRecycle').hidden, true);
  assert.equal(h.$('shelfEditFields').hidden, true);
  assert.equal(h.log.mediaApi.length, 0);
  h.$('shelfClose').click();
});

test('[LV-11] actual UIKIT layout settings drive the shared media shelf and live refresh', async () => {
  const fullRequests = [];
  const h = await mediaHarness({
    uikit: true,
    sdkHandler: async (url, options, body) => {
      if (body.full) {
        fullRequests.push(plain(body));
        return {
          workRef: body.workRef,
          params: {seed: 7},
          prompt_id: 'full-metadata-1',
          graph: {node: '1'},
          outputs: ['preview.png'],
          graph_hash: 'graph-hash',
        };
      }
      return {workRef: body.workRef, style: styleSnapshot()};
    },
  });
  const ui = h.context.StudioUI.viewer;
  const settings = {scene: 'gallery', modules: [], capabilities: {}};
  ui.update(settings, {
    sidebar: 'left', width: 420, toolbar: false, thumbnails: true,
    promptStyle: 'plain', openMode: 'actual',
  }, 'global');
  h.stage.clientWidth = 800;
  h.stage.clientHeight = 600;
  const trigger = h.trigger();
  const items = [
    {title: '甲图', scene: 'gallery', workRef: workRef('work-a')},
    {title: '乙图', scene: 'gallery', workRef: workRef('work-b')},
  ];
  assert.equal(await h.StudioImages.view(items, 0, trigger), true);
  await h.settle();
  assert.equal(h.box.open, true);
  assert.equal(h.box.classList.contains('ms-left'), true);
  assert.equal(h.box.classList.contains('ms-no-tools'), true);
  assert.equal(h.box.classList.contains('ms-plain'), true);
  assert.equal(h.box.style['--viewer-width'], '420px');
  assert.equal(h.$('shelfFilmstrip').hidden, false);
  assert.equal(h.$('shelfFilmstrip').children.length, 2);
  assert.equal(h.$('shelfCustomize').hidden, false);

  const photo = h.stage.firstElementChild;
  photo.naturalWidth = 1600;
  photo.naturalHeight = 1200;
  photo.onload?.();
  await h.settle();
  assert.match(photo.style.transform, /scale\(2\)/);

  const meta = h.$('shelfModules').querySelector('[data-module="metadata"]');
  assert.ok(meta);
  assert.equal(meta.open, false);
  assert.equal(fullRequests.length, 0);
  meta.open = true;
  meta.ontoggle();
  await h.settle();
  assert.equal(fullRequests.length, 1);
  assert.match(h.$('shelfModules').textContent, /full-metadata-1/);
  assert.match(h.$('shelfModules').textContent, /graph-hash/);
  assert.equal(h.$('shelfModules').querySelector('[data-module="metadata"]').open, true);

  let customized = null;
  ui.customize = options => { customized = options; };
  h.$('shelfCustomize').click();
  assert.ok(customized);
  assert.equal(customized.scene, 'gallery');
  assert.equal(customized.trigger, h.$('shelfCustomize'));
  assert.ok(customized.modules.some(module => module.id === 'style'));
  assert.equal(customized.capabilities.plugins, true);

  ui.update({scene: 'gallery', modules: [], capabilities: {}}, {
    sidebar: 'right', toolbar: true, promptStyle: 'color', openMode: 'fit',
  }, 'scene');
  await h.settle();
  assert.equal(h.box.open, true);
  assert.equal(h.box.classList.contains('ms-left'), false);
  assert.equal(h.box.classList.contains('ms-no-tools'), false);
  assert.equal(h.box.classList.contains('ms-plain'), false);
  assert.equal(h.box.style['--viewer-width'], '420px');

  h.$('shelfClose').click();
  assert.equal(h.box.open, false);
  const before = h.log.sdk.length;
  ui.update({scene: 'gallery', modules: [], capabilities: {}}, {sidebar: 'left'}, 'global');
  await h.settle();
  assert.equal(h.log.sdk.length, before);
  assert.equal(h.box.open, false);
});

test('[LV-12] UIKIT capability flags force sidebar and toolbar closed', async () => {
  const h = await mediaHarness({uikit: true});
  const item = {
    external: true,
    previewOnly: true,
    kind: 'image',
    source: 'preview',
    scene: 'gallery',
    name: '受限预览',
    relative: '受限预览',
    url: 'data:image/png;base64,AAAA',
    capabilities: {sidebar: false, toolbar: false, thumbnails: false, plugins: false},
  };
  assert.equal(await h.MediaShelf.open(item, [item], h.trigger()), true);
  await h.settle();
  assert.equal(h.box.classList.contains('ms-preview-only'), true);
  assert.equal(h.$('shelfModules').children.length, 0);
  assert.equal(h.box.classList.contains('ms-no-tools'), true);
  h.$('shelfClose').click();

  // A module-bearing preview must still honor an explicit sidebar=false.
  const direct = {
    external: true,
    previewOnly: true,
    kind: 'image',
    source: 'preview',
    scene: 'gallery',
    name: '历史受限',
    relative: '历史受限',
    url: '/media/restricted.png',
    readMetadata: async () => ({style: styleSnapshot()}),
    capabilities: {style: true, metadata: true, sidebar: false, toolbar: false, plugins: false},
  };
  assert.equal(await h.MediaShelf.open(direct, [direct], h.trigger()), true);
  await h.settle();
  assert.equal(h.box.classList.contains('ms-preview-only'), true);
  assert.equal(h.$('shelfModules').children.length, 0);
  assert.equal(h.box.classList.contains('ms-no-tools'), true);
});

test('[LV-13] registered modules load only when visible and allowed, then dispose on switch or close', async () => {
  const h = await mediaHarness({
    uikit: true,
    sdkHandler: async (url, options, body) => ({workRef: body.workRef, style: styleSnapshot()}),
  });
  const ui = h.context.StudioUI.viewer;
  const originalModules = ui.modules;
  let moduleLookups = 0;
  ui.modules = context => {
    moduleLookups++;
    return originalModules(context);
  };
  let loads = 0;
  let mounts = 0;
  let disposals = 0;
  let offLoads = 0;
  let deniedLoads = 0;
  const signals = [];
  const unregister = [
    ui.register({
      id: 'lv-probe',
      title: '探针模块',
      scenes: ['gallery', 'character', 'preview'],
      load({signal, scene}) {
        loads++;
        assert.equal(scene, 'gallery');
        return {
          mount(container, context) {
            mounts++;
            signals.push(context.signal);
            container.textContent = '探针已挂载';
            return () => { disposals++; };
          },
        };
      },
    }),
    ui.register({
      id: 'lv-off',
      title: '停用模块',
      scenes: ['gallery'],
      enabled: false,
      load() { offLoads++; return {mount() {}}; },
    }),
    ui.register({
      id: 'lv-denied',
      title: '无权模块',
      scenes: ['gallery'],
      allowed: () => false,
      load() { deniedLoads++; return {mount() {}}; },
    }),
  ];

  const first = await h.StudioImages.view([
    {title: '探针图', scene: 'gallery', workRef: workRef('probe-work')},
  ], 0, h.trigger());
  assert.equal(first, true);
  await h.settle();
  assert.equal(loads, 1);
  assert.equal(mounts, 1);
  assert.equal(offLoads, 0);
  assert.equal(deniedLoads, 0);
  assert.match(h.$('shelfModules').textContent, /探针已挂载/);
  assert.equal(signals[0].aborted, false);

  h.$('shelfClose').click();
  await turn(2);
  assert.equal(disposals, 1);
  assert.equal(signals[0].aborted, true);

  const lookups = moduleLookups;
  const second = await h.StudioImages.view([
    {title: '无插件图', scene: 'gallery', workRef: workRef('probe-work-2'), capabilities: {plugins: false}},
  ], 0, h.trigger());
  assert.equal(second, true);
  await h.settle();
  assert.equal(moduleLookups, lookups, 'disabled plugins must not be queried');
  assert.equal(loads, 1);
  assert.equal(h.$('shelfModules').querySelector('[data-module="lv-probe"]'), null);
  h.$('shelfClose').click();

  for (const unregisterOne of unregister) unregisterOne();
});

test('[LV-14] library-viewer entry delegates and old StudioImages.open stays reachable', async () => {
  const h = await mediaHarness();
  const calls = [];
  const originalView = h.StudioImages.view;
  const originalFromImage = h.StudioImages.fromImage;
  h.StudioImages.view = (items, index, trigger) => {
    calls.push({kind: 'view', items, index, trigger});
    return Promise.resolve('delegated-view');
  };
  h.StudioImages.fromImage = (image, trigger) => {
    calls.push({kind: 'image', image, trigger});
    return 'delegated-image';
  };
  const viewer = loadViewerModule(h.context);
  const trigger = h.trigger();
  const items = [{title: '委托'}];
  assert.equal(await viewer.openViewer(items, 1, trigger), 'delegated-view');
  assert.equal(viewer.openImage('synthetic-image', trigger), 'delegated-image');
  assert.equal(calls[0].kind, 'view');
  assert.equal(calls[0].items, items);
  assert.equal(calls[0].index, 1);
  assert.equal(calls[0].trigger, trigger);
  assert.equal(calls[1].kind, 'image');
  assert.equal(calls[1].image, 'synthetic-image');
  h.StudioImages.view = originalView;
  h.StudioImages.fromImage = originalFromImage;

  const legacyTrigger = h.trigger();
  const opened = h.StudioImages.open('/media/old-library.png', '旧图库');
  assert.equal(await opened, true);
  await h.settle();
  assert.equal(h.box.open, true);
  assert.equal(h.$('shelfDetailName').textContent, '旧图库');
  assert.equal(h.box.classList.contains('ms-preview-only'), true);
  assert.equal(h.log.sdk.length, 0);
  h.$('shelfClose').click();
  assert.equal(legacyTrigger.focusOptions?.preventScroll, true);
});

test('[LV-15] malformed workRef data fails safely and never opens an unrelated image', async () => {
  const h = await mediaHarness({
    sdkHandler: async (url, options, body) => ({workRef: body.workRef, style: styleSnapshot()}),
  });
  const {image} = clickableImage(h.document, {scene: 'gallery'});
  const trigger = h.trigger();
  image.dataset.workRef = '{broken';
  let thrown = null;
  let result;
  try {
    result = h.StudioImages.fromImage(image, trigger);
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown, null, 'malformed workRef must not throw');
  let clickThrown = null;
  try {
    image.click();
  } catch (error) {
    clickThrown = error;
  }
  assert.equal(clickThrown, null, 'malformed workRef click must not throw');
  if (result !== false) await result;
  if (h.box.open) {
    assert.equal(h.$('shelfDetailName').textContent, '合成角色图');
    h.$('shelfClose').click();
  }
  assert.equal(h.log.sdk.length, 0);

  image.dataset.workRef = JSON.stringify(workRef('missing'));
  image.dataset.workRefs = JSON.stringify([workRef('other')]);
  assert.equal(h.StudioImages.fromImage(image, trigger), false);
  assert.equal(h.box.open, false);
});

test('[LV-17] standalone intake ref metadata works while formal workRef stays admin-only', async () => {
  const h = await mediaHarness({
    admin: false,
    standAlone: true,
    sdkHandler: async (url, options, body) => ({
      scope: 'gallery', resource_id: 'r-standalone', version: 'v-1', kind: 'image',
      prompt: {source: 'comfyui', model: '独立模式模型', style_words: '独立模式原文'},
    }),
  });
  const adapted = h.ShelfViewer.adapt({
    title: '独立模式画风',
    ref: {scope: 'gallery', resource_id: 'r-standalone', version: 'v-1'},
  }, 0);
  assert.ok(adapted);
  assert.equal(typeof adapted.readMetadata, 'function');
  const metadata = await adapted.readMetadata(false, new AbortController().signal);
  assert.equal(metadata.style.words, '独立模式原文');
  assert.equal(metadata.style.models[0].name, '独立模式模型');
  assert.equal(h.log.mediaApi.length, 0);
  assert.equal(h.ShelfViewer.adapt({
    title: '非本机工作', workRef: workRef('work-local-only'),
  }, 0), undefined);
});

test('[LV-18] failed complete metadata keeps the image and offers a working retry', async () => {
  let fullCalls = 0;
  const h = await mediaHarness({
    sdkHandler: async (url, options, body) => {
      if (!body.full) return {workRef: body.workRef, style: styleSnapshot()};
      fullCalls++;
      if (fullCalls === 1) throw Error('快照读取失败');
      return {
        workRef: body.workRef,
        params: {seed: 9},
        prompt_id: 'full-retry-ok',
        graph_hash: 'retry-hash',
      };
    },
  });
  await h.StudioImages.view([
    {title: '重试图', scene: 'style', workRef: workRef('retry-work')},
  ], 0, h.trigger());
  await h.settle();
  const meta = h.$('shelfModules').querySelector('[data-module="metadata"]');
  meta.open = true;
  meta.ontoggle();
  await h.settle();
  assert.equal(fullCalls, 1);
  const failed = h.$('shelfModules').querySelector('[data-module="metadata"]');
  assert.match(failed.textContent, /快照读取失败/);
  const retry = [...failed.querySelectorAll('button')].find(button => button.textContent.trim() === '重试');
  assert.ok(retry);
  assert.equal(h.$('shelfDetailName').textContent, '重试图');
  assert.match(h.$('shelfModules').textContent, /历史画风甲/);
  await retry.click();
  await h.settle();
  assert.equal(fullCalls, 2);
  assert.match(h.$('shelfModules').textContent, /full-retry-ok/);
  assert.match(h.$('shelfModules').textContent, /retry-hash/);
  assert.equal(h.$('shelfDetailName').textContent, '重试图');
});

test('[LV-19] standalone plugin page reuses the shared shelf dialog on demand and loads in order', async () => {
  const h = await standaloneHarness();
  assert.deepEqual(h.fetched, []);
  assert.equal(h.imports[0], '/static/gallery.js');
  const opened = await h.window.StudioImages.open('/media/independent.png', '独立图');
  assert.equal(opened, true);
  await turn(2);
  const box = h.document.getElementById('shelfLightbox');
  assert.ok(box);
  assert.equal(box.open, true);
  assert.equal(box.dataset.standalone, 'true');
  assert.equal(h.document.body.contains(box), true);
  assert.equal(h.document.getElementById('shelfDetailName').textContent, '独立图');
  assert.equal(h.document.getElementById('shelfPosition').textContent, '1 / 1');
  assert.equal(h.document.getElementById('shelfLightboxStage').firstElementChild.src, '/media/independent.png');
  assert.equal(h.window.StudioImages.localAdmin, true);
  h.log.unauthorized?.();
  assert.equal(h.window.StudioImages.localAdmin, false);
  assert.deepEqual(h.fetched, ['/static/index.html']);
  assert.ok(h.imports.indexOf('/static/shelf-viewer.js') < h.imports.indexOf('/static/media-shelf.js'));
  assert.equal(h.imports.includes('/static/library-viewer.js'), true);
  assert.equal(h.mediaShelfLoadedWithBox(), true);
  assert.deepEqual(h.log.sdk.filter(call => call.url === '/api/me').length, 1);
  const hrefs = h.links().map(link => link.attributes.href);
  assert.ok(hrefs.includes('/static/theme.css'));
  assert.ok(hrefs.includes('/static/media-shelf.css'));
  assert.ok(hrefs.includes('/static/library-viewer.css'));
  assert.ok(hrefs.indexOf('/static/media-shelf.css') < hrefs.indexOf('/static/library-viewer.css'));
  assert.equal(typeof h.window.MediaShelf.open, 'function');

  h.document.getElementById('shelfClose').click();
  assert.equal(box.open, false);
  assert.equal(await h.window.StudioImages.open('/media/second.png', '第二图'), true);
  assert.equal(h.fetched.length, 1, 'reopening reuses the initialized shelf');
  assert.equal(h.document.getElementById('shelfDetailName').textContent, '第二图');
  h.document.getElementById('shelfClose').click();

  const denied = await standaloneHarness({admin: false});
  const trigger = denied.document.body;
  assert.equal(await denied.window.StudioImages.view([
    {title: '非本机预览', workRef: workRef('standalone-denied')},
  ], 0, trigger), false);
  assert.equal(denied.document.getElementById('shelfLightbox')?.open, false);

  const intakeOnly = await standaloneHarness({intakeStandalone: true});
  assert.equal(await intakeOnly.window.StudioImages.open('/media/intake.png', '独立入库'), true);
  assert.equal(intakeOnly.log.sdk.some(call => call.url === '/api/me'), false);
  intakeOnly.document.getElementById('shelfClose').click();

  const retry = await standaloneHarness({failFetch: true});
  await assert.rejects(() => retry.window.StudioImages.open('/media/retry.png', '重试'), /无法加载图片查看器/);
  assert.deepEqual(retry.fetched, ['/static/index.html']);
  retry.window.fetch = async url => {
    retry.fetched.push(url);
    return {ok: true, status: 200, text: async () => readStatic('index.html')};
  };
  assert.equal(await retry.window.StudioImages.open('/media/retry.png', '重试'), true);
  assert.equal(retry.fetched.length, 2);
  retry.document.getElementById('shelfClose').click();
});

test('[LV-20] every plugin page declares the shared viewer once and retired dialogs stay gone', () => {
  const pages = [
    'plugins/civitai_hub/static/index.html',
    'plugins/creative_studio/static/index.html',
    'plugins/extractor/static/index.html',
    'plugins/intake/static/index.html',
    'plugins/lora_hub/static/index.html',
    'plugins/previz/static/index.html',
    'plugins/qqcollect/static/index.html',
    'plugins/qqinbox/static/index.html',
    'plugins/tag_library/static/index.html',
    'plugins/toolflow/static/index.html',
    'plugins/training/static/index.html',
  ];
  for (const page of pages) {
    const html = read(page);
    const tags = html.match(/<script\b[^>]*\bsrc="\/static\/library-viewer\.js"[^>]*>/g) || [];
    assert.equal(tags.length, 1, page + ' must include one shared viewer module');
    assert.match(tags[0], /\btype="module"/, page + ' must load library-viewer as a module');
  }
  assert.doesNotMatch(read('plugins/previz/static/index.html'), /pvRefLightbox/);
  assert.doesNotMatch(read('plugins/training/static/index.html'), /\bid="viewer"/);
  const release = read('tools/source_release.py');
  for (const file of ['shelf-viewer.js', 'library-viewer.js', 'library-viewer.css', 'library-viewer.test.cjs']) {
    assert.ok(release.includes(file), file + ' must be registered in source_release.py');
  }
});

test('[LV-21] auto-installed plugin binder opens a generic image in the shared viewer', async () => {
  const h = await standaloneHarness();
  const image = h.document.createElement('img');
  image.src = '/media/generic.png';
  image.currentSrc = image.src;
  image.alt = '插件通用图';
  h.document.body.append(image);
  image.click();
  await turn(8);
  assert.equal(h.fetched.length, 1);
  const box = h.document.getElementById('shelfLightbox');
  assert.equal(box.open, true);
  assert.equal(h.document.getElementById('shelfDetailName').textContent, '插件通用图');
  assert.equal(h.document.getElementById('shelfLightboxStage').firstElementChild.src, '/media/generic.png');
  h.document.getElementById('shelfClose').click();
});

test('[LV-16] zoom, pan, fullscreen and independent sidebar scroll stay inside the viewer', async () => {
  const h = await mediaHarness({
    sdkHandler: async (url, options, body) => ({workRef: body.workRef, style: styleSnapshot()}),
  });
  h.stage.clientWidth = 800;
  h.stage.clientHeight = 600;
  const trigger = h.trigger();
  await h.StudioImages.view([
    {title: '缩放图', scene: 'character', workRef: workRef('zoom-work')},
  ], 0, trigger);
  await h.settle();
  const photo = h.stage.firstElementChild;
  photo.naturalWidth = 1600;
  photo.naturalHeight = 1200;
  photo.onload?.();
  await h.settle();
  h.$('shelfActual').click();
  await h.settle();
  assert.match(photo.style.transform, /scale\(2\)/);
  const side = h.$('shelfDetailScroll');
  side.scrollTop = 77;
  h.$('shelfZoomReset').click();
  h.$('shelfZoomIn').click();
  h.stage.setPointerCapture = () => {};
  const base = {pointerId: 3, button: 0, pointerType: 'mouse', clientX: 200, clientY: 150,
    target: photo, preventDefault() {}};
  h.stage.onpointerdown(base);
  h.stage.onpointermove({...base, clientX: 260, clientY: 190});
  h.stage.onpointerup(base);
  assert.equal(side.scrollTop, 77);
  h.$('shelfFullscreen').click();
  assert.equal(h.box.classList.contains('ms-full'), true);
  h.$('shelfFullscreen').click();
  assert.equal(h.box.classList.contains('ms-full'), false);
  h.$('shelfClose').click();
  assert.equal(h.box.open, false);
  assert.equal(trigger.focusOptions?.preventScroll, true);
});

test('viewer filmstrip uses the ShelfGrid queue and aborts old thumbnails on switch and close', async () => {
  async function until(predicate, message) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.fail(message);
  }
  const h = await mediaHarness({uikit:true});
  h.context.StudioUI.viewer.update(
    {scene:'gallery', modules:[], capabilities:{}},
    {thumbnails:true}, 'global',
  );
  const NativeURL = h.window.URL;
  let created = 0, live = 0;
  const revoked = [];
  class BlobURL extends NativeURL {}
  BlobURL.createObjectURL = () => { created++; live++; return `blob:viewer-${created}`; };
  BlobURL.revokeObjectURL = url => { live--; revoked.push(url); };
  h.window.URL = BlobURL;

  const requests = [];
  h.window.fetch = (url, {signal}) => new Promise((resolve, reject) => {
    let settled = false;
    const record = {url, signal, aborted:false};
    record.settled = () => settled;
    record.resolve = blob => {
      if (settled) return;
      settled = true;
      resolve({ok:true, blob:async () => blob});
    };
    requests.push(record);
    signal.addEventListener('abort', () => {
      record.aborted = true;
      if (!settled) {
        settled = true;
        reject(Object.assign(new Error('aborted'), {name:'AbortError'}));
      }
    }, {once:true});
  });
  const calls = [], originalImage = h.window.ShelfGrid.image;
  h.window.ShelfGrid.image = function (img, url, immediate, queue) {
    calls.push({img, url, immediate, queue});
    return originalImage.call(this, img, url, immediate, queue);
  };
  const items = ['one.png', 'two.png'].map((relative, index) => ({
    external:true, previewOnly:true, kind:'image', scope:'A', relative, version:'v1',
    name:relative, title:relative, thumb:`/api/gallery/thumb?scope=A&relative=${relative}&version=v1`,
    url:`/api/gallery/raw?scope=A&relative=${relative}&version=v1`, capabilities:{},
  }));
  const trigger = h.trigger();
  assert.equal(await h.MediaShelf.open(items[0], items, trigger), true);
  await until(() => requests.length === 2, 'main image and first filmstrip thumbnail did not start');

  assert.equal(calls[0].immediate, true, 'main image starts before queued strip thumbnails');
  assert.equal(calls[0].queue.position, undefined);
  const stripCalls = calls.slice(1).filter(call => call.queue?.strip);
  assert.equal(stripCalls.length, 2);
  assert.ok(stripCalls.every(call => call.queue.strip === true && call.queue.slots === 2));
  assert.equal(requests.length, 2, 'main image consumes one of the shared page slots');
  assert.match(requests[0].url, /size=640/);
  assert.ok(requests.slice(1).every(record => /size=320/.test(record.url)));
  assert.equal(h.$('shelfFilmstrip').hidden, false);
  requests[0].resolve({size:10});
  await until(() => requests.length === 3, 'second filmstrip thumbnail did not start after main completed');
  assert.ok(requests.slice(1).every(record => /size=320/.test(record.url)));

  await h.$('shelfNext').click();
  await until(() => requests.length === 5, 'next image and its first filmstrip thumbnail did not start');
  assert.equal(requests[0].settled(), true);
  assert.ok(requests.slice(1, 3).every(record => record.aborted),
    'switching image aborts previous filmstrip requests');
  assert.equal(live, 0, 'switching image releases the previous main-image object URL');
  assert.equal(requests.length, 5, 'new viewer starts main image and one strip slot');
  assert.match(requests[3].url, /size=640/);
  assert.ok(requests.slice(4).every(record => /size=320/.test(record.url)));
  assert.ok(requests.slice(3).every(record => !record.aborted && !record.settled()));
  requests[3].resolve({size:10});
  await until(() => requests.length === 6, 'second filmstrip thumbnail did not start for the next image');

  h.$('shelfClose').click();
  await until(() => requests.slice(4).every(record => record.aborted) && live === 0,
    'closing the viewer did not release the remaining thumbnails');
  assert.equal(requests[3].settled(), true);
  assert.ok(requests.slice(4).every(record => record.aborted),
    'closing viewer aborts final filmstrip requests');
  assert.equal(h.window.ShelfGrid.reading(), false);
  assert.equal(live, 0);
  assert.equal(revoked.length, 2, 'switching and closing each revoke their main-image URL');
});
