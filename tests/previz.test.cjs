'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN = path.join(ROOT, 'plugins/previz');
const read = (p) => fs.readFileSync(path.join(PLUGIN, p), 'utf8');
const data = (n) => JSON.parse(read('data/' + n));
const golden = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/previz-golden.json'), 'utf8'));
const Engine = require(path.join(PLUGIN, 'static/engine.js'));

function catalog() {
  return {
    projections: data('projections.json').projections,
    poses: data('poses.json'),
    views: data('views.json'),
    scenes: { items: data('scenes.json').scenes },
    modules: data('modules.json').modules,
    render_modes: data('render_modes.json'),
    sample_spec: data('sample_spec.json'),
  };
}
function close(a, b, tol = 1e-7, p = '') {
  if (typeof a === 'number' && typeof b === 'number') {
    assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${p}: ${a} != ${b}`);
    return;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    assert.equal(a, b, p);
    return;
  }
  assert.equal(Array.isArray(a), Array.isArray(b), p + ' array');
  if (Array.isArray(a)) {
    assert.equal(a.length, b.length, p + ' length');
    a.forEach((v, i) => close(v, b[i], tol, `${p}[${i}]`));
    return;
  }
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), p + ' keys');
  Object.keys(a).forEach((k) => close(a[k], b[k], tol, p + '.' + k));
}
function fakeCanvas() {
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return () => ({ width: 24 });
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => ({ addColorStop() {} });
      return () => {};
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  return {
    width: 0, height: 0,
    getContext: () => ctx,
    toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
  };
}

async function previzPage({ search = '', local = true, embedded = true, hidden = false, getCatalog = catalog, refs = null } = {}) {
  const messages = [], renders = [], encoders = [], viewerCalls = [];
  const frames = new Map(), intervals = new Map(), requests = [], scripts = [];
  const size = {left:0, top:0, width:640, height:480};
  let nextId = 0;
  const location = { origin: 'http://localhost', search };
  const listeners = {};
  const created = [];
  function element(tag = 'div') {
    const events = {};
    const classes = new Set();
    const node = {
      ...fakeCanvas(), tag, id: '', className: '', title: '', src: '', textContent: '',
      style: {setProperty() {}}, dataset: {}, value: '', children: [], disabled: false,
      hidden: false, checked: false, isConnected: true, removed: false, open: false, attributes: {},
      classList: {
        add(...names) { names.forEach(name => classes.add(name)); },
        remove(...names) { names.forEach(name => classes.delete(name)); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name); else classes.delete(name);
          return on;
        },
        contains(name) { return classes.has(name); },
      },
      get firstChild() { return this.children[0] || null; },
      get lastChild() { return this.children[this.children.length - 1] || null; },
      get firstElementChild() {
        return this.children.find(child => child && typeof child === 'object') || null;
      },
      get lastElementChild() {
        return [...this.children].reverse().find(child => child && typeof child === 'object') || null;
      },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      append(...children) { for (const child of children) this.appendChild(child); },
      removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        if (child) child.parentNode = null;
      },
      replaceChildren(...children) { this.children = []; this.append(...children); },
      remove() {
        const parent = this.parentNode;
        if (parent) parent.removeChild(this);
        const disconnect = value => {
          if (!value || typeof value !== 'object') return;
          value.isConnected = false;
          for (const child of value.children || []) disconnect(child);
        };
        disconnect(this);
        this.removed = true;
      },
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose?.(); },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      removeAttribute(name) { delete this.attributes[name]; },
      querySelectorAll: () => [],
      scrollIntoView() {},
      focus(options) { this.focused = true; this.focusOptions = options; },
      getBoundingClientRect: () => size,
      addEventListener(name, listener) { (events[name] ??= []).push(listener); },
      fire(name, event = {}) {
        const detail = {target: this, currentTarget: this, preventDefault() { this.defaultPrevented = true; }, ...event};
        for (const listener of events[name] || []) listener(detail);
      },
      click(event = {}) {
        const detail = {target: this, currentTarget: this, preventDefault() { this.defaultPrevented = true; }, ...event};
        if (typeof this.onclick === 'function') this.onclick(detail);
        this.fire('click', detail);
      },
      toBlob(callback) { encoders.push(callback); }
    };
    return node;
  }
  const nodes = {};
  for (const [tag, id] of read('static/index.html').matchAll(/<[^>]+ id="([^"]+)"[^>]*>/g)) {
    nodes[id] = Object.assign(element(tag.slice(0, tag.indexOf(' ')) || 'div'), {
      id, hidden: tag.includes(' hidden'), checked: tag.includes(' checked'),
    });
  }
  nodes.exportResSelect.value = '1920x1080';
  nodes.exportModeSelect.value = 'depth';
  nodes.mainCanvas.parentElement = nodes.viewportContainer;
  const body = element('body');
  const document = {
    hidden, readyState: 'loading', body,
    createElement: tag => {
      const node = element(tag);
      created.push(node);
      return node;
    },
    getElementById: id => nodes[id] || created.find(node => node.id === id && !node.removed) || null,
    head: {appendChild(script) {
      scripts.push(script.src);
      if (script.src === 'projections.js') window.PrevizProjections = require(path.join(PLUGIN,'static/projections.js'));
      if (script.src === 'engine.js') window.PrevizEngine = renderer;
      script.onload();
    }},
    addEventListener(name, fn) { listeners[name] = [fn]; }, querySelectorAll: () => []
  };
  const frame = name => ({ postMessage(data, origin) {
    assert.equal(origin, location.origin);
    messages.push({ name, ...structuredClone(data) });
  } });
  const window = {
    parent: frame('parent'), top: frame('top'),
    setInterval(fn, ms) { intervals.set(++nextId, {fn, ms}); return nextId; },
    clearInterval(id) { intervals.delete(id); },
    addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
    BridgeSDK: {
      api: async url => {
        requests.push(url);
        if (url === '/api/me') return { role: 'admin', local_admin: local };
        if (refs && url === '/api/previz/v1/refs/galleries') return { galleries: refs.galleries || [] };
        if (refs && url.startsWith('/api/previz/v1/refs/groups')) return { items: refs.groups || [], total: (refs.groups || []).length };
        assert.equal(url, '/api/previz/v1/catalog');
        return getCatalog();
      },
      onUnauthorized(fn) { listeners.unauthorized = [fn]; }
    }
  };
  const renderer = { ...Engine, create(data, invalidate) {
    const engine = Engine.create(data, invalidate), render = engine.render;
    engine.render = (ctx, width, height, opts) => {
      renders.push({ width, height, yaw: engine.state.yaw, ...opts });
      return render(ctx, width, height, opts);
    };
    return engine;
  } };
  const tick = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach(fn => fn());
  };
  if (!embedded) window.parent = window;
  class TestImage {
    set src(value) {
      this._src = value;
      Promise.resolve().then(() => this.onload?.());
    }
    get src() { return this._src; }
  }
  const source = read('static/app.js').replace(
    "await import('/static/library-viewer.js')", 'await __loadViewer()');
  require('node:vm').runInNewContext(source, {
    document, window, location, URLSearchParams, structuredClone, crypto: require('node:crypto'), Blob,
    Image: TestImage,
    __loadViewer: async () => ({
      openViewer: async (items, index, trigger) => {
        viewerCalls.push({items, index, trigger});
        return true;
      },
    }),
    requestAnimationFrame(fn) { frames.set(++nextId,fn); return nextId; },
    cancelAnimationFrame(id) { frames.delete(id); }, setTimeout() {}, clearTimeout() {}
  });
  await listeners.DOMContentLoaded[0]();
  const key = fields => {
    const event = {
      defaultPrevented: false, isComposing: false, target: null,
      preventDefault() { this.defaultPrevented = true; },
      ...fields,
    };
    for (const fn of listeners.keydown || []) fn(event);
    return event;
  };
  const send = (data, source = window.parent, origin = location.origin) => {
    const event = { source, origin, data: { type: 'mimi.previz', version: 1, ...data } };
    for (const fn of listeners.message || []) fn(event);
  };
  const dispatch = (event,detail) => Promise.all(listeners[event].map(fn => fn({detail})));
  const policy = visible => dispatch('mimi:performance',{visible,mode:'priority',deferModelLoads:true,preview:false});
  return { window, nodes, created, messages, renders, send, encoders, viewerCalls,
    expire: () => listeners.unauthorized[0](), key, document, scripts, requests, policy, dispatch,
    tick, frames, intervals, size };
}

function compositionView() {
  const ids = new Map(), created = [], calls = [], objectUrls = [], revoked = [], images = [];
  let urlId = 0, sourcePixels = [], sourceError = null, canvasCount = 0;
  const node = (tag = 'div') => {
    const classes = new Set(), attributes = {}, events = {};
    return {
      tag, id: '', className: '', title: '', textContent: '',
      style: {setProperty(name, value) { this[name] = value; }},
      dataset: {}, children: [], parentNode: null, isConnected: true, hidden: false,
      disabled: false, checked: false, value: '', valueAsNumber: 0, files: [],
      focused: false, focusOptions: null,
      classList: {
        toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
        contains(name) { return classes.has(name); },
      },
      get firstElementChild() { return this.children[0] || null; },
      get lastElementChild() { return this.children.at(-1) || null; },
      append(...children) {
        for (const child of children) { this.children.push(child); child.parentNode = this; }
      },
      replaceChildren(...children) {
        this.children = [];
        this.append(...children);
      },
      setAttribute(name, value) { attributes[name] = String(value); },
      getAttribute(name) { return attributes[name] ?? null; },
      removeAttribute(name) { delete attributes[name]; },
      addEventListener(name, listener) { (events[name] ??= []).push(listener); },
      fire(name, event) { for (const listener of events[name] || []) listener(event); },
      scrollIntoView() {},
      focus(options) { this.focused = true; this.focusOptions = options; },
      click(event = {}) { return this.onclick?.(event); },
    };
  };
  const canvas = tag => {
    const item = node(tag);
    const context = {
      fillStyle: '', strokeStyle: '', lineWidth: 1,
      save() { calls.push({kind:item.kind, op:'save'}); },
      restore() { calls.push({kind:item.kind, op:'restore'}); },
      beginPath() { calls.push({kind:item.kind, op:'beginPath'}); },
      rect(x, y, w, h) { calls.push({kind:item.kind, op:'rect', x, y, w, h}); },
      clip() { calls.push({kind:item.kind, op:'clip'}); },
      fillRect(x, y, w, h) {
        calls.push({kind:item.kind, op:'fillRect', x, y, w, h, color:this.fillStyle});
      },
      strokeRect(x, y, w, h) {
        calls.push({kind:item.kind, op:'strokeRect', x, y, w, h,
          color:this.strokeStyle, width:this.lineWidth});
      },
      drawImage(...args) { calls.push({kind:item.kind, op:'drawImage', args}); },
      putImageData(data, x, y) { calls.push({kind:item.kind, op:'putImageData', data, x, y}); },
      getImageData() {
        if (sourceError) throw sourceError;
        return {width:item.width, height:item.height,
          data:new Uint8ClampedArray(sourcePixels)};
      },
    };
    item.getContext = () => context;
    item.getBoundingClientRect = () => ({left:0, top:0, width:item.width, height:item.height});
    return item;
  };
  const main = canvas('canvas');
  main.id = 'canvas'; main.kind = 'main';
  ids.set('canvas', main);
  const numeric = (id, initial) => {
    const item = node('input'); item.id = id; item._number = initial;
    Object.defineProperty(item, 'valueAsNumber', {
      get: () => item.value === '' ? item._number : Number(item.value),
      set: value => { item.value = String(value); item._number = value; },
    });
    ids.set(id, item); return item;
  };
  const threshold = numeric('threshold', 128);
  const split = numeric('split', 50);
  const modes = ['blocks', 'original', 'gray', 'binary'].map(mode => {
    const button = node('button'); button.dataset.mode = mode; return button;
  });
  for (const id of ['status', 'levels', 'boxes', 'layers', 'count', 'hide', 'tint',
    'name', 'detail', 'reset', 'compare', 'pick', 'file', 'remove', 'value', 'size']) {
    if (!ids.has(id)) ids.set(id, node('div'));
  }
  ids.get('split').value = '50';
  const document = {
    getElementById: id => ids.get(id) || null,
    createElement(tag) {
      const item = tag === 'canvas' ? canvas(tag) : node(tag);
      if (tag === 'canvas') item.kind = ++canvasCount === 1 ? 'source' : 'copy';
      created.push(item);
      return item;
    },
    querySelectorAll: selector => selector === '[data-mode]' ? modes : [],
  };
  function ImageMock() {
    const image = {naturalWidth:0, naturalHeight:0, src:'', removeAttribute() { this.src = ''; }};
    image.decode = () => new Promise((resolve, reject) => {
      image.resolve = resolve; image.reject = reject;
    });
    images.push(image);
    return image;
  }
  const URL = {
    createObjectURL(file) { const url = 'blob:composition-' + (++urlId); objectUrls.push({url, file}); return url; },
    revokeObjectURL(url) { revoked.push(url); },
  };
  const window = {};
  const source = read('static/composition/view.js').replace('export function show', 'function show');
  require('node:vm').runInNewContext(source, {
    document, window, URL, Image: ImageMock, console, Uint8ClampedArray, Math, Number, String, Array, Object,
  });
  return {
    show: window.show, main, ids, modes, created, calls, objectUrls, revoked, images,
    setPixels(pixels) { sourcePixels = pixels; },
    failPixelReads(error) { sourceError = error; },
    clearCalls() { calls.length = 0; },
    layerRows() { return ids.get('layers').children; },
  };
}

test('a hidden panel starts once and redraws only for edits, visible morphs or resume', async () => {
  const p = await previzPage({hidden:true});
  assert.deepEqual([p.scripts, p.requests, p.frames.size], [[], [], 0]);
  await p.policy(false);
  p.document.hidden = false;
  await p.dispatch('visibilitychange');
  assert.equal(p.window.Previz, undefined);
  await Promise.all([p.policy(true),p.policy(true)]);
  assert.deepEqual(p.scripts, ['projections.js','engine.js']);
  assert.deepEqual(p.requests, ['/api/me','/api/previz/v1/catalog']);
  assert.ok(p.nodes.compositionBtn);
  assert.equal(p.nodes.compositionBtn.disabled, false);
  assert.equal(p.created.some(node => node.tag === 'iframe'), false);
  const {engine} = p.window.Previz;
  const state = engine.state;
  p.tick();
  assert.equal(p.frames.size,0);
  assert.equal(p.renders.length,1);
  assert.equal(p.nodes.poseLibGrid.lastChild,null);
  p.nodes.openPoseLibBarBtn.click();
  assert.ok(p.nodes.poseLibGrid.lastChild);
  p.nodes.closePoseLibBtn.click();
  const canvas = p.nodes.mainCanvas;
  const yaw = state.yaw;
  canvas.fire('pointerdown',{button:2,clientX:240,clientY:210});
  canvas.fire('pointermove',{clientX:270,clientY:210});
  assert.notEqual(state.yaw,yaw);
  const moved = state.yaw;
  await p.policy(false);
  canvas.fire('pointermove',{clientX:330,clientY:210});
  assert.equal(state.yaw,moved);
  p.size.width = 801;
  p.window.devicePixelRatio = 2;
  await p.dispatch('resize');
  assert.equal(p.frames.size,0);
  await p.policy(true);
  p.tick();
  assert.equal(canvas.width,1602);
  assert.equal(p.renders.at(-1).yaw,moved);
  engine.setTool('brush');
  canvas.fire('pointerdown',{button:0,clientX:400,clientY:240});
  canvas.fire('pointermove',{clientX:430,clientY:250});
  canvas.fire('pointerup');
  assert.ok(state.sphereStrokes.length + state.strokes3D.length);
  p.nodes.morphPlayBtn.click();
  for (let i=0; i<5; i++) {
    p.tick();
    const weight = state.blendWeight;
    assert.equal(p.frames.size,1);
    await p.policy(false);
    assert.equal(p.frames.size,0);
    p.tick();
    assert.equal(state.blendWeight,weight);
    await p.policy(true);
    await p.policy(true);
  }
  p.nodes.morphPlayBtn.click();
  p.tick();
  assert.equal(p.frames.size,0);
  assert.equal(p.window.Previz.engine,engine);
  // Built-in composition needs no plugin lookup or extra request on visibility resumes.
  assert.deepEqual(p.requests, ['/api/me','/api/previz/v1/catalog']);
});

test('built-in composition opens on demand, renders one frozen MOSS snapshot and returns cleanly with Escape', async () => {
  const p = await previzPage();
  const {window, nodes, requests, created, renders} = p;
  const engine = window.Previz.engine;
  nodes.mode3DBtn.click();
  assert.equal(engine.state.canvasMode, '3d');
  const human = engine.state.sceneObjects.find(item => item.type === 'human');
  assert.ok(human);
  engine.state.selectedObjectId = human.id;
  engine.state.selectedObjectIds = [human.id];
  nodes.mirrorPoseChk.checked = true;
  nodes.mirrorPoseChk.fire('change', {target:nodes.mirrorPoseChk});
  nodes.pLLegPitch.value = '22';
  nodes.pLLegPitch.fire('input', {target:nodes.pLLegPitch});
  assert.equal(human.joints.lLegPitch, 22);
  assert.equal(human.joints.rLegPitch, 22, 'fine pose edits keep the existing mirror behaviour');
  engine.state.layout2dBoxes.push(
    {id:'layout_title', kind:'text_title', layer:'front', label:'标题', text:'Synthetic title',
      nx1:.1, ny1:.12, nx2:.58, ny2:.24},
    {id:'layout_collapsed', kind:'negative_space', layer:'behind', label:'边界退化框', text:'',
      nx1:.999, ny1:.2, nx2:1, ny2:.3},
  );
  engine.state.mossRes = '1024x1536';
  engine.state.cropRatio = 'moss';
  const before = JSON.stringify(engine.serializeProject('构图'));
  const undo = [engine.state.sceneUndoStack.length, engine.state.sceneRedoStack.length];
  const messageCount = p.messages.length;

  assert.equal(nodes.compositionBtn.disabled, false);
  assert.equal(created.filter(node => node.tag === 'iframe').length, 0);
  assert.deepEqual(requests, ['/api/me','/api/previz/v1/catalog']);

  nodes.compositionBtn.click();
  const panel = p.document.getElementById('compositionPanel');
  const frames = created.filter(node => node.tag === 'iframe');
  assert.equal(panel.open, true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].src, './composition/index.html');
  assert.equal(frames[0].parentNode, panel);
  assert.equal(panel.children[0].children[0].textContent, '← 返回三维');
  nodes.compositionBtn.click();
  assert.equal(created.filter(node => node.tag === 'iframe').length, 1, 'composition panel is a singleton');

  const frame = frames[0], shown = [], frameKeys = [];
  frame.contentWindow = {show(data) { shown.push(data); }};
  frame.contentDocument = {
    addEventListener(name, fn) { frameKeys.push({name, fn}); },
  };
  frame.fire('load');
  assert.equal(shown.length, 1);
  const snapshot = shown[0];
  assert.deepEqual([snapshot.image.width, snapshot.image.height, snapshot.layout.width, snapshot.layout.height],
    [1024, 1536, 1024, 1536]);
  assert.ok(renders.at(-1).isExport && renders.at(-1).renderMode === 'standard');
  assert.ok(snapshot.layout.items.some(item => item.sourceId === 'layout_title'
    && item.type === 'text' && item.name === '标题'));
  assert.ok(snapshot.layout.items.some(item => item.type === 'character'), '3D editing survives in the compiled snapshot');
  assert.ok(snapshot.layout.items.every(item => item.bbox[0] < item.bbox[2] && item.bbox[1] < item.bbox[3]));
  assert.equal(snapshot.layout.items.some(item => item.sourceId === 'layout_collapsed'), false);
  const back = panel.children[0].children[0];
  const pendingFrames = p.frames.size;
  assert.equal(typeof snapshot.returnedFromPicker, 'function');
  snapshot.returnedFromPicker();
  assert.equal(p.frames.size, pendingFrames + 1, 'picker completion schedules host focus for the next animation frame');
  assert.notEqual(back.focused, true, 'host focus waits until after the picker event returns');
  p.tick();
  assert.equal(back.focused, true, 'the host focuses its real return control after the picker closes');
  assert.equal(back.focusOptions.preventScroll, true);
  const info = panel.children[0].children[1].textContent;
  assert.match(info, /构成观察 · 1024 × 1536 · MOSS 画幅快照/);
  assert.match(info, /已跳过 1 个无面积编译框/);
  assert.match(info, /返回即清除试色和对照，不写回工程/);
  assert.equal(JSON.stringify(engine.serializeProject('构图')), before);
  assert.deepEqual([engine.state.sceneUndoStack.length, engine.state.sceneRedoStack.length], undo);
  assert.equal(p.messages.length, messageCount);
  assert.deepEqual(requests, ['/api/me','/api/previz/v1/catalog']);

  const parentKey = key => p.key({key, code:key});
  parentKey('ArrowLeft'); parentKey('ArrowRight'); parentKey('b'); parentKey('Escape');
  assert.equal(engine.state.tool, 'select');
  assert.equal(panel.open, true);
  assert.equal(frameKeys.length, 1);
  assert.equal(frameKeys[0].name, 'keydown');

  const frameKey = fields => {
    const event = {key:'', code:'', defaultPrevented:false, isComposing:false,
      preventDefault() { this.defaultPrevented = true; }, ...fields};
    frameKeys[0].fn(event);
    return event;
  };
  const arrows = [frameKey({key:'ArrowLeft', code:'ArrowLeft'}), frameKey({key:'ArrowRight', code:'ArrowRight'}),
    frameKey({key:'ArrowUp', code:'ArrowUp'}), frameKey({key:'ArrowDown', code:'ArrowDown'})];
  assert.ok(arrows.every(event => !event.defaultPrevented));
  assert.equal(panel.open, true);
  const composing = frameKey({key:'Escape', isComposing:true});
  assert.equal(composing.defaultPrevented, false);
  assert.equal(panel.open, true);
  const alreadyHandled = frameKey({key:'Escape', defaultPrevented:true});
  assert.equal(alreadyHandled.defaultPrevented, true);
  assert.equal(panel.open, true);
  const escape = frameKey({key:'Escape'});
  assert.equal(escape.defaultPrevented, true);
  assert.equal(panel.open, false);
  assert.equal(frame.isConnected, false);
  assert.equal(p.document.getElementById('compositionPanel'), null);

  parentKey('ArrowLeft'); parentKey('ArrowRight');
  assert.equal(engine.state.tool, 'select');
  parentKey('b');
  assert.equal(engine.state.tool, 'brush');
  assert.equal(engine.state.canvasMode, '3d');
  assert.equal(human.joints.lLegPitch, 22);
  assert.equal(human.joints.rLegPitch, 22);

  nodes.pvProjectModal.hidden = false;
  p.key({key:'Escape', target:{closest:selector => selector === '#shelfLightbox' ? {} : null}});
  assert.equal(nodes.pvProjectModal.hidden, false, 'viewer-owned focus never dismisses an unrelated modal');
  p.key({key:'Escape', defaultPrevented:true});
  assert.equal(nodes.pvProjectModal.hidden, false, 'already handled keys are left to the focused control');
  p.key({key:'Escape'});
  assert.equal(nodes.pvProjectModal.hidden, true);

  nodes.compositionBtn.click();
  const failedPanel = p.document.getElementById('compositionPanel');
  const failedFrame = p.created.filter(node => node.tag === 'iframe').at(-1);
  failedFrame.contentWindow = {show() { throw Error('synthetic load failure'); }};
  failedFrame.contentDocument = {addEventListener() {}};
  failedFrame.fire('load');
  assert.match(failedPanel.children[0].children[1].textContent, /加载失败，请返回三维后重试/);
  assert.equal(failedFrame.isConnected, false);
  assert.equal(failedPanel.open, true);
  failedPanel.children[0].children[0].click();
  assert.equal(p.document.getElementById('compositionPanel'), null);
});

test('composition view keeps blocks, tonal modes, boxes and local proof isolated', async () => {
  const h = compositionView();
  const {ids, modes, calls} = h;
  const layout = {
    width:4096, height:2048,
    items:[
      {name:'背景', type:'object', bbox:[0,0,3000,1800]},
      {name:'前景', type:'text', bbox:[1800,800,4096,2048]},
    ],
  };
  const frozen = JSON.stringify(layout), image = {width:4096, height:2048};
  h.show({image, layout});
  assert.equal(JSON.stringify(layout), frozen, 'observation never edits the frozen layout');
  assert.equal(image.width, 4096);
  assert.deepEqual([h.main.width, h.main.height], [2048, 1024]);
  assert.equal(h.main.style.aspectRatio, '4096 / 2048');
  assert.equal(ids.get('size').textContent, '4096 × 2048 px');
  assert.equal(ids.get('count').textContent, '2 / 2');
  assert.equal(ids.get('levels').hidden, true);
  assert.deepEqual(ids.get('layers').children.map(row => row.children[1].textContent), ['前景','背景']);

  h.clearCalls();
  ids.get('tint').value = '#010203'; ids.get('tint').oninput();
  assert.equal(ids.get('tint').value, '#010203');
  assert.ok(calls.some(call => call.kind === 'main' && call.op === 'fillRect' && call.color === '#010203'));
  assert.equal(ids.get('layers').children[0].children[0].style.backgroundColor, '#010203');
  ids.get('hide').checked = true; ids.get('hide').onchange();
  assert.equal(ids.get('count').textContent, '1 / 2');
  h.clearCalls(); ids.get('boxes').checked = true; ids.get('boxes').onchange();
  assert.equal(calls.filter(call => call.kind === 'main' && call.op === 'strokeRect').length, 2,
    'hidden selected layer is not outlined');
  assert.ok(calls.some(call => call.kind === 'main' && call.color === '#c4f3ff'));
  ids.get('reset').onclick();
  assert.equal(ids.get('count').textContent, '2 / 2');
  assert.equal(ids.get('hide').checked, false);
  assert.equal(ids.get('layers').children[0].children[0].style.backgroundColor, '#e7ad78');

  ids.get('layers').children[0].onclick();
  assert.equal(ids.get('name').textContent, '#2 · 前景');
  h.clearCalls();
  h.main.onclick({clientX:1250, clientY:650, altKey:true});
  assert.equal(ids.get('name').textContent, '#1 · 背景', 'Alt cycles through overlapping visible boxes');
  h.main.onclick({clientX:100, clientY:100, altKey:false});
  assert.equal(ids.get('name').textContent, '#1 · 背景');

  const originalButton = modes.find(button => button.dataset.mode === 'original');
  originalButton.onclick();
  assert.equal(ids.get('levels').hidden, true);
  assert.ok(calls.some(call => call.kind === 'main' && call.op === 'drawImage'));
  ids.get('hide').checked = true; ids.get('hide').onchange();
  ids.get('layers').children[0].onclick();
  assert.equal(ids.get('name').textContent, '#2 · 前景');
  assert.equal(ids.get('hide').checked, false);
  h.main.onclick({clientX:10, clientY:10});
  assert.equal(ids.get('name').textContent, '#2 · 前景', 'hidden boxes are not hit targets');

  ids.get('levels').hidden = true;
  const grayButton = modes.find(button => button.dataset.mode === 'gray');
  const binaryButton = modes.find(button => button.dataset.mode === 'binary');
  h.show({image:{width:2, height:2}, layout:{width:2, height:2, items:[]}});
  assert.equal(h.main.width, 2); assert.equal(h.main.height, 2);
  const pixels = [10,20,30,255, 212,255,255,255, 0,0,0,255, 255,255,255,255];
  h.setPixels(pixels);
  h.clearCalls(); grayButton.onclick();
  assert.equal(ids.get('levels').hidden, true);
  const grayscale = calls.find(call => call.op === 'putImageData').data.data;
  const luma = value => Math.floor((2126 * value[0] + 7152 * value[1] + 722 * value[2]) / 10000);
  assert.deepEqual(Array.from([0,1,2,3].map(i => grayscale[i * 4])),
    [luma(pixels), luma(pixels.slice(4)), luma(pixels.slice(8)), luma(pixels.slice(12))]);
  assert.ok([0,1,2,3].every(i => grayscale[i * 4] === grayscale[i * 4 + 1] && grayscale[i * 4] === grayscale[i * 4 + 2]));

  ids.get('levels').hidden = true;
  h.clearCalls(); binaryButton.onclick();
  assert.equal(ids.get('levels').hidden, false);
  ids.get('threshold').value = '200'; ids.get('threshold').valueAsNumber = 200;
  ids.get('threshold').oninput();
  const binary = calls.filter(call => call.op === 'putImageData').at(-1).data.data;
  assert.deepEqual([0,4,8,12].map(i => binary[i]), [0,255,0,255]);
  ids.get('threshold').value = '5'; ids.get('threshold').valueAsNumber = 5;
  ids.get('threshold').oninput();
  const bright = calls.filter(call => call.op === 'putImageData').at(-1).data.data;
  assert.deepEqual([0,4,8,12].map(i => bright[i]), [255,255,0,255]);

  h.failPixelReads(Object.assign(new Error('blocked'), {name:'SecurityError'}));
  h.show({image:{width:2, height:2}, layout:{width:2, height:2, items:[]}});
  h.clearCalls(); grayButton.onclick();
  assert.equal(ids.get('status').classList.contains('error'), true);
  assert.match(ids.get('status').textContent, /不允许读取/);
  assert.equal(ids.get('levels').hidden, true, 'failed tonal conversion leaves the prior mode active');
  assert.equal(grayButton.getAttribute('aria-pressed'), 'false');
  h.failPixelReads(null);

  assert.throws(() => h.show({image:{width:1, height:1}, layout:{width:0, height:1, items:[]}}), /无效/);
  assert.throws(() => h.show({image:{width:1, height:1}, layout:{width:4, height:4,
    items:[{name:'bad', bbox:[3,3,2,2]}]}}), /编译框无效/);
});

test('local proof import validates, disposes and never revives stale or cleared images', async () => {
  const h = compositionView();
  const {ids} = h;
  h.show({image:{width:100, height:50}, layout:{width:100, height:50, items:[]}});
  ids.get('pick').focused = false;
  assert.equal(typeof ids.get('file').oncancel, 'function');
  ids.get('file').oncancel();
  assert.equal(ids.get('pick').focused, true, 'canceling the file picker restores focus to the pick button');
  assert.equal(ids.get('pick').focusOptions.preventScroll, true);
  ids.get('pick').focused = false;
  const file = {type:'image/png', size:4096};
  ids.get('file').files = [file];
  const first = ids.get('file').onchange();
  assert.equal(ids.get('pick').focused, true, 'choosing a file restores focus to the pick button');
  assert.equal(ids.get('pick').focusOptions.preventScroll, true);
  assert.equal(ids.get('file').value, '');
  assert.equal(h.objectUrls.length, 1);
  assert.equal(h.objectUrls[0].file, file);
  assert.match(ids.get('status').textContent, /正在读取/);
  const firstImage = h.images[0];
  firstImage.naturalWidth = 200; firstImage.naturalHeight = 100;
  firstImage.resolve();
  await first;
  assert.equal(h.revoked[0], h.objectUrls[0].url);
  assert.equal(ids.get('compare').hidden, false);
  assert.equal(ids.get('split').value, '50');
  assert.equal(ids.get('boxes').checked, false);
  assert.ok(h.calls.some(call => call.kind === 'copy' && call.op === 'drawImage'));
  h.clearCalls();
  ids.get('split').value = '25'; ids.get('split').valueAsNumber = 25; ids.get('split').oninput();
  assert.ok(h.calls.some(call => call.kind === 'main' && call.op === 'clip'));
  assert.ok(h.calls.some(call => call.kind === 'main' && call.op === 'drawImage'));
  ids.get('name').textContent = '#1 · 目标';
  h.main.onclick({clientX:10, clientY:10, altKey:false});
  assert.equal(ids.get('name').textContent, '#1 · 目标', 'the proof-side hotspot does not select underneath');

  ids.get('file').files = [{type:'image/png', size:10}];
  const wrong = ids.get('file').onchange();
  const wrongImage = h.images.at(-1);
  wrongImage.naturalWidth = 100; wrongImage.naturalHeight = 100;
  wrongImage.resolve();
  await wrong;
  assert.match(ids.get('status').textContent, /比例与画幅不符/);
  assert.equal(ids.get('compare').hidden, false, 'a rejected aspect ratio preserves the previous proof');
  assert.equal(h.revoked.length, 2);

  ids.get('file').files = [{type:'image/gif', size:10}];
  await ids.get('file').onchange();
  assert.match(ids.get('status').textContent, /PNG、JPEG 或 WebP/);
  assert.equal(h.objectUrls.length, 2);
  ids.get('file').files = [{type:'image/png', size:64 * 1024 * 1024 + 1}];
  await ids.get('file').onchange();
  assert.match(ids.get('status').textContent, /64 MiB/);
  assert.equal(h.objectUrls.length, 2);

  ids.get('boxes').checked = true;
  ids.get('file').files = [{type:'image/webp', size:20}];
  const stale = ids.get('file').onchange();
  const staleImage = h.images.at(-1);
  ids.get('file').files = [{type:'image/jpeg', size:20}];
  const current = ids.get('file').onchange();
  const currentImage = h.images.at(-1);
  staleImage.naturalWidth = 200; staleImage.naturalHeight = 100; staleImage.resolve();
  await stale;
  assert.equal(h.revoked.length, 3);
  assert.equal(ids.get('compare').hidden, false);
  ids.get('remove').onclick();
  assert.equal(ids.get('compare').hidden, true);
  currentImage.naturalWidth = 200; currentImage.naturalHeight = 100; currentImage.resolve();
  await current;
  assert.equal(ids.get('compare').hidden, true, 'removing while a new proof decodes cannot restore that proof');
  assert.equal(h.revoked.length, 4);

  ids.get('boxes').checked = true; ids.get('threshold').value = '17'; ids.get('split').value = '11';
  h.show({image:{width:100, height:50}, layout:{width:100, height:50, items:[]}});
  assert.equal(ids.get('boxes').checked, false);
  assert.equal(ids.get('threshold').value, '128');
  assert.equal(ids.get('split').value, '50');
  assert.equal(ids.get('compare').hidden, true);
  assert.equal(modesPressed(h), 'original', 'a layout with no compiled boxes falls back to the original image');
});

test('composition view delegates picker completion to its host and clears the callback on the next show', async () => {
  const h = compositionView();
  const {ids} = h;
  let returned = 0;
  h.show({
    image:{width:100, height:50},
    layout:{width:100, height:50, items:[]},
    returnedFromPicker() { returned += 1; },
  });
  ids.get('file').oncancel();
  assert.equal(returned, 1, 'cancel delegates focus restoration to the host');
  assert.notEqual(ids.get('pick').focused, true, 'the host callback replaces the inner iframe focus attempt');

  ids.get('file').files = [];
  await ids.get('file').onchange();
  assert.equal(returned, 2, 'change delegates even when the user selected no file');
  assert.notEqual(ids.get('pick').focused, true);

  h.show({image:{width:100, height:50}, layout:{width:100, height:50, items:[]}});
  ids.get('file').oncancel();
  assert.equal(returned, 2, 'a new snapshot without a host callback does not reuse the previous callback');
  assert.equal(ids.get('pick').focused, true, 'standalone observation keeps the picker-button fallback');
  assert.equal(ids.get('pick').focusOptions.preventScroll, true);
});

test('picker return focuses the host control only while the composition stays open and visible', async () => {
  const p = await previzPage();
  const {nodes, created} = p;
  nodes.compositionBtn.click();
  const panel = p.document.getElementById('compositionPanel');
  const frame = created.filter(node => node.tag === 'iframe').at(-1);
  let snapshot;
  frame.contentWindow = {show(data) { snapshot = data; }};
  frame.contentDocument = {addEventListener() {}};
  frame.fire('load');
  const back = panel.children[0].children[0];
  assert.equal(typeof snapshot.returnedFromPicker, 'function');

  p.document.hidden = true;
  await p.dispatch('visibilitychange');
  snapshot.returnedFromPicker();
  p.tick();
  assert.notEqual(back.focused, true, 'hidden composition does not steal focus back');

  p.document.hidden = false;
  await p.dispatch('visibilitychange');
  snapshot.returnedFromPicker();
  p.tick();
  assert.equal(back.focused, true, 'visible composition resumes host focus');

  back.focused = false;
  snapshot.returnedFromPicker();
  p.document.hidden = true;
  p.tick();
  assert.notEqual(back.focused, true, 'visibility is checked again when the delayed frame runs');

  p.document.hidden = false;
  back.focused = false;
  snapshot.returnedFromPicker();
  panel.open = false;
  p.tick();
  assert.notEqual(back.focused, true, 'a closed dialog ignores a stale picker return');

  panel.open = true;
  frame.remove();
  snapshot.returnedFromPicker();
  p.tick();
  assert.notEqual(back.focused, true, 'a detached composition frame ignores a stale picker return');
});

function modesPressed(h) {
  return h.modes.find(button => button.getAttribute('aria-pressed') === 'true').dataset.mode;
}

test('standalone visibility and page cache resume retain the scene and engine API invalidation', async () => {
  const p = await previzPage({embedded:false});
  p.tick();
  p.document.hidden = true;
  await p.dispatch('visibilitychange');
  p.window.FRUSTUM_API.loadScene({yaw:31});
  await p.dispatch('pagehide');
  p.document.hidden = false;
  await p.dispatch('visibilitychange');
  assert.equal(p.frames.size,0);
  await p.dispatch('pageshow');
  p.tick();
  assert.equal(p.renders.at(-1).yaw,31);
  p.window.Previz.applyView({patch:{yaw:12}});
  assert.equal(p.frames.size,1);
  const width = p.size.width;
  p.size.width = 0;
  p.tick();
  assert.equal(p.frames.size,0);
  p.size.width = width;
  await p.dispatch('resize');
  p.tick();
  assert.equal(p.renders.at(-1).yaw,12);
  await p.dispatch('resize');
  assert.equal(p.frames.size,0);
});

test('catalog retry reuses scripts and does not duplicate bindings when an in-flight panel is parked', async () => {
  let finish, attempts = 0;
  const p = await previzPage({getCatalog() {
    attempts++;
    if (attempts !== 2) throw Error('offline');
    return new Promise(resolve => { finish = resolve; });
  }});
  assert.match(p.nodes.pvNotice.textContent, /offline/);
  p.nodes.pvNotice.lastChild.click();
  p.nodes.pvNotice.lastChild.click();
  assert.equal(attempts,2);
  await p.policy(false);
  finish(catalog());
  await new Promise(setImmediate);
  assert.equal(p.window.Previz,undefined);
  await p.policy(true);
  assert.equal(p.scripts.length,2);
  assert.equal(attempts,2);
  assert.equal(p.messages.length,1);
  const before = p.window.Previz.engine.state.sceneObjects.length;
  p.nodes.addBoxBtn.click();
  assert.equal(p.window.Previz.engine.state.sceneObjects.length,before+1);
});

test('only an authenticated creative page change dismisses the previous composition proof', async () => {
  const ticket = 'c'.repeat(32);
  const p = await previzPage({search:'?creative='+ticket});
  p.send({type:'scene.load', ticket, page:'one'});
  p.nodes.compositionBtn.click();
  const panel = p.document.getElementById('compositionPanel');
  assert.equal(panel.open, true);
  p.send({type:'scene.load', ticket:'wrong', page:'two'});
  p.send({type:'scene.load', ticket, page:'two'}, p.window.top);
  assert.equal(panel.open, true);
  assert.equal(p.document.getElementById('compositionPanel'), panel);
  p.send({type:'scene.load', ticket, page:'two'});
  assert.equal(panel.open, false);
  assert.equal(p.document.getElementById('compositionPanel'), null);
  assert.equal(p.messages.at(-1).type, 'scene.loaded');
  assert.equal(p.messages.at(-1).page, 'two');
});

test('creative autosave flushes dirty state on hide and only runs once after resume', async () => {
  const ticket = 'b'.repeat(32);
  const p = await previzPage({search:'?creative='+ticket});
  p.send({type:'scene.load',ticket,page:'one'});
  assert.equal(p.intervals.size,1);
  const messagesBeforeComposition = p.messages.length;
  p.nodes.compositionBtn.click();
  const panel = p.document.getElementById('compositionPanel');
  const frame = p.created.filter(node => node.tag === 'iframe').at(-1);
  frame.contentWindow = {show() {}};
  frame.contentDocument = {addEventListener() {}};
  frame.fire('load');
  panel.children[0].children[0].click();
  assert.equal(p.messages.length, messagesBeforeComposition, 'read-only composition does not dirty or save the workflow draft');
  p.window.Previz.engine.state.yaw += 15;
  await p.policy(false);
  assert.equal(p.intervals.size,0);
  assert.equal(p.messages.at(-1).type,'scene.save');
  p.send({type:'scene.capture',ticket,page:'one',width:512,height:768});
  assert.equal(p.messages.at(-1).type,'scene.layout');
  await p.policy(true);
  await p.policy(true);
  assert.equal(p.intervals.size,1);
  assert.equal(p.intervals.values().next().value.ms,1100);
});

test('embedded previz offers a frozen layout and renders only requested channels', async () => {
  const { window, nodes, messages, renders, send, encoders, policy, frames } = await previzPage();
  assert.deepEqual(messages, [{ name: 'parent', type: 'mimi.previz', version: 1, action: 'ready' }]);
  const enable = { action: 'availability', enabled: true };
  send(enable, window.top);
  send(enable, window.parent, 'https://other.invalid');
  send({ ...enable, version: 2 });
  assert.ok(nodes.sendWorkflowBtn.hidden);
  send(enable);
  assert.equal(nodes.sendWorkflowBtn.hidden, false);
  const state = window.Previz.engine.state, yaw = state.yaw;
  nodes.sendWorkflowBtn.click();
  nodes.sendImageBtn.click();
  assert.equal(messages.length, 2);
  const { id, scene, quick } = messages.at(-1);
  assert.equal(quick, false);
  assert.equal(scene.output, undefined);
  assert.deepEqual([scene.layout.width, scene.layout.height], [1024, 1536]);
  assert.ok(scene.camera && scene.layout.items[0].sourceId);
  state.yaw += 20;
  await policy(false);
  assert.equal(frames.size, 0);
  send({ action: 'render', id: 'old', mode: 'normal' });
  assert.equal(renders.length, 0);
  // Synthetic 1-bit black PNG at the default 1024 × 1536 canvas size.
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000400000006000100000000c0f90707000000d649444154789cedc101010000008220ffaf6e484001' +
    '0'.repeat(382) + '9d1b062d000176f24ac60000000049454e44ae426082', 'hex');
  for (const mode of ['standard', 'depth', 'lineart', 'normal', 'bbox']) {
    send({ action: 'render', id, mode });
    assert.equal(renders.at(-1).yaw, yaw);
    assert.equal(renders.at(-1).renderMode, mode === 'bbox' ? 'standard' : mode);
    assert.equal(renders.at(-1).bboxOverlay, mode === 'bbox');
    encoders.shift()(new Blob([png], { type: 'image/png' }));
    await new Promise(setImmediate);
    const result = messages.at(-1);
    assert.deepEqual([result.action, result.id, result.mode, result.blob.type], ['rendered', id, mode, 'image/png']);
    assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()), png);
  }
  send({ action: 'done', id, message: '完成', repeat: true });
  assert.equal(nodes.toast.textContent, '完成');
  assert.equal(nodes.repeatWorkflowBtn.hidden, false);
  nodes.repeatWorkflowBtn.click();
  assert.equal(messages.at(-1).quick, true);
  assert.notEqual(messages.at(-1).id, id);
});

test('creative routing keeps scene messages with parent and limits workflow access to local admins', async () => {
  for (const settings of [{ local: false }, { embedded: false }]) {
    const { messages, nodes, send } = await previzPage(settings);
    send({ action: 'availability', enabled: true });
    assert.equal(messages.length, 0);
    assert.ok(nodes.sendWorkflowBtn.hidden);
  }
  const ticket = 'a'.repeat(32);
  const invalid = await previzPage({ search: '?creative=' + ticket.toUpperCase() });
  assert.equal(invalid.messages[0].name, 'parent');
  const { window, nodes, messages, send, expire } = await previzPage({ search: '?creative=' + ticket });
  assert.deepEqual(messages[0], { type: 'scene.ready', name: 'parent', ticket });
  assert.deepEqual(messages[1], { type: 'mimi.previz', version: 1, action: 'ready', name: 'top' });
  const enable = { action: 'availability', enabled: true };
  send(enable);
  assert.ok(nodes.sendImageBtn.hidden);
  send(enable, window.top);
  assert.equal(nodes.sendImageBtn.hidden, false);
  nodes.sendImageBtn.click();
  const { id, scene, name } = messages.at(-1);
  assert.deepEqual([name, scene.output, scene.layout.width, scene.layout.height], ['top', 'depth', 1920, 1080]);
  send({ action: 'cancel', id, message: '取消' }, window.top);
  assert.equal(nodes.toast.textContent, '取消');
  nodes.sendLayoutBtn.click();
  assert.equal(messages.at(-1).scene.output, 'layout');
  assert.equal(messages.at(-1).scene.layout.width, 1024);
  send({ action: 'availability', enabled: false }, window.top);
  assert.ok(nodes.sendLayoutBtn.hidden);
  expire();
  send(enable, window.top);
  assert.ok(nodes.sendImageBtn.hidden);
});

test('workflow rejects invalid sizes and PNGs, drops cancelled renders and permits retry', async () => {
  const { window, nodes, messages, renders, send, encoders } = await previzPage();
  send({ action: 'availability', enabled: true });
  const state = window.Previz.engine.state;
  for (const res of ['4097x1024', '16x15']) {
    nodes.exportResSelect.value = res;
    nodes.sendImageBtn.click();
    assert.match(nodes.toast.textContent, /4096/);
    assert.equal(messages.length, 1);
  }
  state.cropRatio = '16:9';
  nodes.sendWorkflowBtn.click();
  const { id, scene } = messages.at(-1);
  assert.equal(scene.layout.width * 9, scene.layout.height * 16);
  assert.equal(scene.layout.height % 16, 0);
  send({ action: 'render', id, mode: 'unsupported' });
  await new Promise(setImmediate);
  assert.ok(messages.at(-1).error);
  assert.equal(renders.length, 0);
  const render = { action: 'render', id, mode: 'standard' };
  for (const blob of [null, new Blob(['a'], { type: 'image/jpeg' }), new Blob([new Uint8Array(8388609)], { type: 'image/png' })]) {
    send(render);
    send(render);
    assert.equal(encoders.length, 1);
    encoders.shift()(blob);
    await new Promise(setImmediate);
    assert.match(messages.at(-1).error, /PNG/);
  }
  const count = messages.length;
  send(render);
  send({ action: 'cancel', id });
  nodes.sendWorkflowBtn.click();
  encoders.shift()(null);
  await new Promise(setImmediate);
  assert.equal(messages.length, count + 1);
  assert.notEqual(messages.at(-1).id, id);
  const pending = messages.at(-1);
  assert.equal(nodes.releaseWorkflowBtn.hidden, false);
  state.yaw = 42;
  nodes.releaseWorkflowBtn.click();
  assert.equal(messages.at(-1).action, 'cancel');
  assert.equal(messages.at(-1).id, pending.id);
  assert.equal(nodes.releaseWorkflowBtn.hidden, true);
  assert.equal(nodes.sendWorkflowBtn.disabled, false);
  send({ action: 'done', id: pending.id, repeat: true });
  assert.equal(nodes.repeatWorkflowBtn.hidden, true);
  assert.equal(state.yaw, 42);
});

test('static CSP, scripts, DOM ids and safety gates', () => {
  const html = read('static/index.html');
  const headless = read('static/headless.html');
  const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'self'; object-src 'none'";
  assert.ok(html.includes('Content-Security-Policy" content="' + csp + '"'));
  assert.ok(headless.includes('Content-Security-Policy" content="' + csp + '"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(html), false);
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(headless), false);
  const srcs = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(srcs, ['/static/library-viewer.js', '/static/bridge-sdk.js', 'app.js']);
  assert.deepEqual([...headless.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]), ['projections.js', 'engine.js', 'headless.js']);
  assert.equal(/https?:\/\//.test(srcs.join(' ')), false);
  assert.equal(/(?:src|href)="https?:\/\//.test(html), false);
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  assert.equal(ids.size, [...html.matchAll(/\bid="([^"]+)"/g)].length, 'duplicate ids');
  for (const id of golden.ui_ids) assert.ok(ids.has(id), 'missing original id ' + id);
  for (const id of ['pvProjectModal', 'pvLibraryModal', 'pvRefsModal', 'pvPoseOpenRefsBtn', 'pvRefsRegister', 'pvRefsRemove', 'pvRefsGallery']) assert.ok(ids.has(id), id);
  for (const id of ['pvRefLightbox', 'pvRefImage', 'pvRefMeta', 'pvRefAngles', 'pvRefPrev', 'pvRefNext', 'pvRefSetBg', 'pvRefCopy']) assert.equal(ids.has(id), false, 'retired id ' + id);
  for (const file of ['static/app.js', 'static/headless.js']) {
    const src = read(file);
    assert.equal(/innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML/.test(src), false, file);
    assert.equal(/window\.open\s*\(/.test(src), false, file);
    assert.equal(/parent\.(?:document|state)/.test(src), false, file);
    assert.equal(/\beval\s*\(|new Function\b/.test(src), false, file);
    for (const line of src.split('\n')) assert.equal(/^return\b/.test(line), false, file);
  }
  const eng = read('static/projections.js') + read('static/engine.js');
  assert.equal(/innerHTML\s*=|window\.open\s*\(|parent\.(?:document|state)|\beval\s*\(|new Function\b/.test(eng), false);
  assert.equal((eng.match(/document\./g) || []).length, 1, 'only makeCanvas document.createElement');
  const app = read('static/app.js');
  assert.ok(app.includes('rel = \'noopener noreferrer\''));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/.test(app), false);
  for (const needle of ['applyRole', 'localOnly', 'onUnauthorized', 'refs.current = e.target.value', 'pvRefsGallery', 'pvProjectDelete' === '' ? '' : 'confirm(', 'refImgInput']) {
    assert.ok(app.includes(needle), 'app.js missing ' + needle);
  }
  assert.ok(app.includes("disable('loadProjectInput')"));
  assert.ok(app.includes("disable('pvProjectImport')"));
  assert.ok(app.includes("localOnly('pvRefsRegister', true)"));
  assert.ok(app.includes("localOnly('pvRefsRemove', true)"));
  assert.ok(app.includes("openViewer"));
  assert.ok(app.includes("设为 3D 参考底图"));
  assert.equal(app.includes("pvRefLightbox"), false);
  assert.ok(!app.includes("disable('saveProjectBtn')"));
  assert.ok(!app.includes("disable('pvProjectExport')"));
  assert.ok(!app.includes("disable('pvProjectSample')"));
  assert.ok(!app.includes("disable('refImgInput')"));
  assert.ok(!app.includes("disable('clearRefImgBtn')"));
  assert.ok(!app.includes("disable('refOpacitySlider')"));
  assert.ok(app.includes('if (role.admin) {') && app.includes("const del = h('button', 'btn tiny danger', '删除')"));
});

test('builtin data counts and full 21 view patches', () => {
  const cat = catalog();
  assert.equal(cat.projections.length, 27);
  assert.equal(cat.poses.legacy.length, 9);
  assert.equal(cat.poses.library.length, 32);
  assert.equal(cat.views.views.length, 21);
  assert.equal(cat.scenes.items.length, 5);
  const meta = golden.projection_meta;
  for (const m of meta) {
    const p = cat.projections.find((x) => x.id === m.id);
    assert.ok(p, m.id);
    for (const k of ['name', 'cat', 'defaultFov', 'maxFov']) assert.equal(p[k], m[k], m.id + '.' + k);
    assert.equal(!!p.isParallel, !!m.isParallel, m.id + '.isParallel');
    assert.ok(p.cue && p.cue.length > 3, m.id + '.cue');
  }
  const v = Object.fromEntries(cat.views.views.map((x) => [x.id, x]));
  assert.deepEqual(v.rooftop170.patch, { projA: 'stereographic', fov: 170, yaw: 22, pitch: -48, roll: -6, camMode: 'free', blendEnabled: false, freeCamPos: { x: -1.4, z: -3.2 }, freeCamHeightM: 2.6 });
  assert.equal(v.rooftop170.name, '170° 五点高空天台');
  assert.equal(v.pannini_wide.name, '帕尼尼大广角建筑低机位');
  assert.equal(v.pannini_wide.toast, '已切换：帕尼尼大广角低机位建筑仰拍');
  assert.deepEqual(v['1pt'].patch, { projA: 'rect_1pt', fov: 75, yaw: 0, pitch: 0, roll: 0, blendEnabled: false });
  assert.deepEqual(v['4pt'].patch, { projA: 'cyl_h', fov: 155, yaw: 20, pitch: 0, blendEnabled: false });
  assert.deepEqual(v.iso.patch, { projA: 'axon_iso', fov: 80, yaw: 45, pitch: -35, roll: 0, blendEnabled: false });
  assert.equal(v.front.toast, '已切换视角：正面');
  assert.equal(v.canyon89.patch.freeCamHeightM, 0.25);
  assert.equal(v.ortho8mm.toast, '已切换：8mm 正交球面纯黑圆框机位');
  // scene preset integrity
  const hs = cat.scenes.items.find((s) => s.id === 'human_scale');
  assert.equal(hs.snapAllGround, true);
  assert.equal(hs.objects.length, 4);
  assert.equal(hs.objects[0].joints.lArmPitch, undefined);
  assert.equal(hs.objects[0].joints.lArm, 0);
});

test('all 27 projections match original golden samples', () => {
  const eng = Engine.create(catalog());
  for (const m of golden.projection_meta) {
    const expected = golden.projection_results[m.id];
    golden.projection_dirs.forEach((d, i) => {
      const got = eng.sampleProjection(m.id, d[0], d[1], d[2]);
      const exp = expected[i];
      if (exp === null) assert.equal(got, null, `${m.id}[${i}]`);
      else {
        assert.ok(got, `${m.id}[${i}] null`);
        close(got.u, exp.u, 1e-9, `${m.id}[${i}].u`);
        close(got.v, exp.v, 1e-9, `${m.id}[${i}].v`);
      }
    });
  }
  eng.registerProjection({ id: 'my_custom_proj', name: '自定义', cat: '测试', defaultFov: 90, maxFov: 120, project: (x, y, z) => ({ u: x / z, v: y / z }) });
  assert.ok(eng.listProjections().some((p) => p.id === 'my_custom_proj'));
  assert.deepEqual(eng.sampleProjection('my_custom_proj', 1, 2, 4), { u: 0.25, v: 0.5 });
});

test('engine compile and compileLayout match original golden exactly', () => {
  const eng = Engine.create(catalog());
  for (const sc of golden.scenarios) {
    eng.loadScene(sc.spec);
    close(eng.compile(sc.width, sc.height), sc.compiled, 1e-9, sc.name + '.compile');
    close(eng.compileLayout(sc.width, sc.height), sc.layout, 1e-9, sc.name + '.layout');
    assert.equal('moss_draft_skeleton' in eng.compileLayout(sc.width, sc.height), false);
    assert.equal('topology_warnings' in eng.compileLayout(sc.width, sc.height), false);
    const full = eng.compile(sc.width, sc.height);
    assert.ok('moss_draft_skeleton' in full && Array.isArray(full.topology_warnings));
  }
  // lib_sit text preserved in skeleton, not layout_boxes
  const s2 = golden.scenarios.find((s) => s.name === 'lib_sit_dual_fisheye');
  eng.loadScene(s2.spec);
  const c = eng.compile(s2.width, s2.height);
  const l = eng.compileLayout(s2.width, s2.height);
  assert.equal('text' in l.layout_boxes[0], false);
  assert.ok(c.moss_draft_skeleton.items.some((it) => it.label === 'text' && it.text === 'Title'));
  const s1 = golden.scenarios.find((s) => s.name === 'sample_spec');
  eng.loadScene(s1.spec);
  const c1 = eng.compile(s1.width, s1.height);
  assert.ok(c1.spatial_relations.some((r) => r.subject === 'Prop_On_Crate' && r.relation === 'rests_on' && r.target === 'Foreground_Crate'));
  assert.ok(c1.objects.some((o) => o.kind === 'mannequin' && o.limb_anchors));
});

test('defaults, reset, scenes, poses, stacking and object ids', () => {
  const eng = Engine.create(catalog());
  assert.equal(eng.state.yaw, 18);
  assert.equal(eng.state.pitch, -12);
  assert.equal(eng.state.scenePreset, 'nine');
  assert.equal(eng.state.mossRes, '1024x1536');
  eng.state.customPoses = [{ id: 'custom_x', name: 'x' }];
  eng.state.colors.x = '#111111';
  eng.state.sceneUndoStack.push('[{"id":"keep"}]');
  eng.state.sceneRedoStack.push('[{"id":"keep2"}]');
  eng.applyColorTheme('blueprint');
  eng.resetState();
  assert.equal(eng.state.sceneUndoStack.length, 1);
  assert.equal(eng.state.sceneRedoStack.length, 1);
  assert.equal(eng.state.yaw, 0);
  assert.equal(eng.state.pitch, 0);
  assert.equal(eng.state.scenePreset, 'nine');
  assert.equal(eng.state.show.x, true);
  assert.equal(eng.state.show.y, true);
  assert.equal(eng.state.show.z, true);
  assert.equal(eng.state.customPoses.length, 1);
  assert.equal(eng.state.paperBg, '#0c192c');
  eng.loadScenePreset('human_scale');
  assert.equal(eng.state.sceneObjects.length, 4);
  assert.equal(eng.state.selectedObjectId, eng.state.sceneObjects[0].id);
  assert.equal(eng.state.sceneObjects[0].joints.lArm, 0);
  assert.equal(eng.state.sceneObjects[0].pose, 'stand');
  // mixed explicit ids
  eng.loadScene({ objects: [{ type: 'box', name: 'A' }, { type: 'box', name: 'B', id: 'obj_1' }] });
  const ids = eng.state.sceneObjects.map((o) => o.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes('obj_1'));
  eng.state.selectedObjectId = ids[0];
  const dup = eng.duplicateObject(ids[0]);
  assert.ok(!ids.includes(dup.id));
  // stackOn missing x/z and implicit snap
  eng.loadScene({ objects: [
    { type: 'box', name: 'Base', x: 1, y: -1, z: 2, sx: 1, sy: 1, sz: 1 },
    { type: 'box', name: 'Top', stackOn: 'Base', sx: .4, sy: .4, sz: .4 },
    { type: 'human', name: 'H', pose: 'stand', rotY: 0 }
  ] });
  const top = eng.state.sceneObjects.find((o) => o.name === 'Top');
  const base = eng.state.sceneObjects.find((o) => o.name === 'Base');
  assert.equal(top.x, base.x);
  assert.equal(top.z, base.z);
  assert.ok(Math.abs(top.y - (base.y + 0.5 + 0.2)) < 1e-6);
  const h = eng.state.sceneObjects.find((o) => o.name === 'H');
  assert.ok(h.y < 0, 'human implicit snapGround');
  // pose alias / lib names / SIT normalization
  eng.loadScene({ objects: [{ type: 'human', name: 'H2', pose: 'SIT' }, { type: 'human', name: 'H3', pose: 'hips' }] });
  assert.equal(eng.state.sceneObjects[0].pose, 'sit');
  assert.ok(eng.state.sceneObjects[1].joints.lArmSpread === 44);
  // lib_sit materialized hipDropOverride
  eng.loadScene({ objects: [{ type: 'human', name: 'S', pose: 'lib_sit' }] });
  assert.equal(eng.state.sceneObjects[0].pose, 'stand');
  assert.ok(eng.state.sceneObjects[0].hipDropOverride < 0);
  assert.equal(eng.state.sceneObjects[0].poseLabel, '标准端坐');
});

test('loadScene vs loadProject/serialize roundtrip and light aliases', () => {
  const eng = Engine.create(catalog());
  eng.loadScene({ projA: 'rect_1pt', yaw: 0, pitch: 0, roll: 0, light: { clockDeg: 10, elevation_deg: 44, colorTemp: 'amber_dusk' }, lightElevDeg: 20 });
  assert.equal(eng.state.lightElevDeg, 44);
  assert.equal(eng.state.lightColorTemp, 'amber_dusk');
  assert.equal(eng.state.yaw, 0);
  eng.applyColorTheme('blueprint');
  eng.state.show.thirds = true;
  eng.loadScenePreset('human_scale');
  eng.state.selectedObjectId = eng.state.sceneObjects[0].id;
  eng.state.sceneObjects[0].joints.headYaw = 33;
  eng.state.layout2dBoxes.push({ id: 'l1', kind: 'text_title', layer: 'front', label: 'T', nx1: .1, ny1: .1, nx2: .5, ny2: .2, text: 'hello' });
  eng.state.refOpacity = 0.55; eng.state.poseStudioOpen = true;
  eng.state.selectedObjectId = eng.state.sceneObjects[1].id;
  eng.state.selectedObjectIds = [eng.state.sceneObjects[1].id, eng.state.sceneObjects[2].id];
  const proj = eng.serializeProject('测试');
  assert.equal(proj.schema_version, 4);
  assert.equal(proj.name, '测试');
  const eng2 = Engine.create(catalog());
  eng2.loadProject(proj);
  assert.equal(eng2.state.sceneObjects.length, 4);
  assert.equal(eng2.state.sceneObjects[0].joints.headYaw, 33);
  assert.equal(eng2.state.show.thirds, true);
  assert.equal(eng2.state.layout2dBoxes[0].text, 'hello');
  const layout = eng2.compile(1024, 1536, { includeSources: true }).moss_draft_skeleton;
  assert.equal(layout.items.find(item => item.sourceId === 'l1')?.text, 'hello');
  assert.ok(layout.items.some(item => item.sourceId && item.number === 1));
  assert.ok(eng2.compile(1024, 1536).moss_draft_skeleton.items.every(item => !('sourceId' in item)));
  const legacy = Engine.create(catalog());
  const box = eng2.state.layout2dBoxes[0];
  legacy.loadScene({ objects: [{ type: 'box', id: 'same' }], layout2dBoxes: [
    { ...box, id: 'same' }, { ...box, id: undefined }, { ...box, id: 'l2d_1' }
  ] });
  const sources = () => legacy.compile(1024, 1536, { includeSources: true }).moss_draft_skeleton.items.map(item => item.sourceId);
  assert.deepEqual(sources(), ['same', 'l2d_2', 'l2d_3', 'l2d_1']);
  assert.equal(legacy.state.layout2dBoxes[1].id, undefined);
  assert.equal(eng2.state.refOpacity, 0.55);
  assert.equal(eng2.state.poseStudioOpen, true);
  assert.equal(eng2.state.selectedObjectId, eng.state.selectedObjectId);
  assert.deepEqual(eng2.state.selectedObjectIds, eng.state.selectedObjectIds);
  close(eng2.serializeScene(), eng.serializeScene(), 1e-9, 'roundtrip');
  // stackOn serialize uses public stackOn
  eng.loadScene({ objects: [{ type: 'box', name: 'B', x: 0, y: 0, z: 0 }, { type: 'box', name: 'T', stackOn: 'B' }] });
  const ser = eng.serializeScene();
  assert.equal(ser.objects[1].stackOn, 'B');
  assert.equal(eng.serializeScene().objects[0]._stackOn, undefined);
});

test('loadScene reset:false and 3D mode / view presets', () => {
  const eng = Engine.create(catalog());
  eng.loadScene({ yaw: 12, fov: 100 });
  eng.loadScene({ roll: 5, reset: false });
  assert.equal(eng.state.yaw, 12);
  assert.equal(eng.state.roll, 5);
  const cat = catalog();
  eng.loadScene({ projA: 'stereographic', fov: 150 });
  eng.setCanvasMode('3d');
  assert.equal(eng.state.projA, 'rect_3pt');
  assert.equal(eng.state.fov, 72);
  assert.equal(eng.state.yaw, 32);
  assert.equal(eng.state.pitch, -24);
  const v = cat.views.views.find((x) => x.id === 'rooftop170');
  eng.applyView({ patch: v.patch });
  assert.equal(eng.state.projA, 'stereographic');
  assert.equal(eng.state.pitch, -48);
  assert.equal(eng.state.camMode, 'free');
  assert.ok(Math.abs(eng.state.freeCamPos.y - (-1.45 + 2.6 / (1.70 / 2.12))) < 1e-6);
  assert.equal(eng.state.freeCamPos.x, -1.4);
  const v4 = cat.views.views.find((x) => x.id === '4pt');
  eng.state.roll = 17;
  eng.applyView({ patch: v4.patch });
  assert.equal(eng.state.roll, 17);
  // selectProjection side effects
  eng.selectProjection('rect_2pt');
  assert.equal(eng.state.yaw, 32);
  assert.equal(eng.state.pitch, 0);
  assert.equal(eng.state.roll, 0);
});

test('runtime API createFrustumApi / renderDataURL / runShot with fake canvas', () => {
  const eng = Engine.create(catalog());
  const api = Engine.createFrustumApi(eng, { makeCanvas: fakeCanvas });
  assert.equal(api.listProjections().length, 27);
  assert.equal(api.listPoses().legacy.length, 9);
  api.loadScene({ projA: 'rect_1pt', objects: [{ type: 'box', name: 'X', x: 0, y: 0, z: 1 }] });
  const comp = api.compile(640, 480);
  assert.ok(comp.moss_draft_skeleton);
  const layout = api.compileLayout(640, 480);
  assert.equal('moss_draft_skeleton' in layout, false);
  const url = api.renderDataURL({ width: 320, height: 240, renderMode: 'depth' });
  assert.ok(url.startsWith('data:image/png;base64,'));
  const shot = api.runShot({ projA: 'rect_1pt', objects: [{ type: 'box', name: 'X', x: 0, y: 0, z: 1 }] }, 640, 480, [{ renderMode: 'standard' }, { renderMode: 'depth' }]);
  assert.ok(shot.compiled && shot.renders.standard && shot.renders.depth);
  assert.ok(api.exportSVG({ width: 800, height: 600 }).includes('<svg'));
  assert.ok(api.buildAiCameraPrompt().includes('Camera & Perspective Reference'));
  const proj = api.serializeProject('x');
  api.loadProject(proj);
  assert.equal(api.getState().objectCount, 1);
  api.setCatalog(catalog());
  assert.ok(api.getCatalog().projections.length >= 27);
});

test('reference pose entry opens the unified viewer and preserves 3D reference and info actions', async () => {
  const groups = [
    {
      group_id: 'pose-a', name: '甲姿态', number: 'P-1', system: '合成体系', category: '站立',
      angles: [
        {angle: '正面', thumb_url: '/thumb/a-front.png', image_url: '/image/a-front.png', '检索': 'front'},
        {angle: '背面', thumb_url: '/thumb/a-back.png', image_url: '/image/a-back.png', '检索': 'back'},
      ],
    },
    {
      group_id: 'pose-b', name: '乙姿态', number: 'P-2', system: '合成体系', category: '行走',
      angles: [
        {angle: '侧面', thumb_url: '/thumb/b-side.png', image_url: '/image/b-side.png', '检索': 'side'},
      ],
    },
  ];
  const p = await previzPage({
    refs: {
      galleries: [{id: 'synthetic', title: '合成参考库', available: true, count: 3, groups: 2}],
      groups,
    },
  });
  p.nodes.pvRefsBtn.click();
  await new Promise(setImmediate);
  assert.equal(p.nodes.pvRefsModal.hidden, false);
  const card = p.nodes.pvRefsGrid.children[0];
  assert.ok(card);
  assert.equal(card.dataset.noPreview, '');
  const angleButtons = card.children[3].children;
  assert.equal(angleButtons.length, 2);
  angleButtons[1].fire('click', {stopPropagation() {}});
  await new Promise(setImmediate);
  assert.equal(p.viewerCalls.length, 1);
  const call = p.viewerCalls[0];
  assert.equal(call.trigger, angleButtons[1]);
  assert.equal(call.index, 1);
  assert.deepEqual(Array.from(call.items, item => item.title), ['甲姿态 · 正面', '甲姿态 · 背面', '乙姿态 · 侧面']);
  assert.deepEqual(Array.from(call.items, item => item.src), ['/image/a-front.png', '/image/a-back.png', '/image/b-side.png']);
  assert.equal(call.items[1].scene, 'plugin');
  assert.equal(call.items[1].thumb, '/thumb/a-back.png');

  const host = p.document.createElement('div');
  const buttons = [];
  const shown = [];
  const copies = [];
  let closed = 0;
  const node = (tag, cls, text) => {
    const item = p.document.createElement(tag);
    if (cls) item.className = cls;
    if (text != null) item.textContent = String(text);
    return item;
  };
  const button = (text, title, action) => {
    const item = p.document.createElement('button');
    item.textContent = text;
    item.title = title;
    item.onclick = action;
    buttons.push(item);
    return item;
  };
  call.items[1].actions(host, {
    show: index => shown.push(index),
    close: () => { closed++; },
    button,
    node,
    copy: text => copies.push(text),
    signal: new AbortController().signal,
  });
  const findButton = label => buttons.find(item => item.textContent === label);
  assert.ok(findButton('设为 3D 参考底图'));
  assert.ok(findButton('复制参考信息'));
  assert.equal(findButton('上一组').disabled, true);
  assert.equal(findButton('下一组').disabled, false);
  findButton('背面').onclick();
  findButton('下一组').onclick();
  assert.deepEqual(shown, [1, 2]);
  findButton('复制参考信息').onclick();
  assert.deepEqual(copies, ['P-1｜甲姿态｜背面｜合成体系｜站立']);

  p.nodes.refOpacitySlider.value = '0.55';
  findButton('设为 3D 参考底图').onclick();
  await new Promise(setImmediate);
  assert.equal(p.window.Previz.engine.state.refImg.src, '/image/a-back.png');
  assert.equal(p.window.Previz.engine.state.refOpacity, 0.55);
  assert.equal(closed, 1);
  assert.equal(p.nodes.pvRefsModal.hidden, true);
  assert.match(p.nodes.toast.textContent, /已设为 3D 参考底图/);
});
