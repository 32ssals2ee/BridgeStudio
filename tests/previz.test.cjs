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
  function element() {
    const events = {};
    return {
      ...fakeCanvas(), style: {}, dataset: {}, value: '', children: [], isConnected: true,
      classList: { add() {}, remove() {}, toggle() {} },
      get firstChild() { return this.children[0] || null; },
      appendChild(child) { this.children.push(child); this.lastChild = child; child.parentNode = this; return child; },
      append(...children) { for (const child of children) this.appendChild(child); },
      removeChild(child) { const index = this.children.indexOf(child); if (index >= 0) this.children.splice(index, 1); },
      setAttribute() {}, querySelectorAll: () => [],
      getBoundingClientRect: () => size,
      addEventListener(name, listener) { (events[name] ??= []).push(listener); },
      fire(name, event) { for (const listener of events[name] || []) listener(event); },
      click() { this.fire('click'); },
      toBlob(callback) { encoders.push(callback); }
    };
  }
  const nodes = {};
  for (const [tag, id] of read('static/index.html').matchAll(/<[^>]+ id="([^"]+)"[^>]*>/g)) {
    nodes[id] = { ...element(), hidden: tag.includes(' hidden'), checked: tag.includes(' checked') };
  }
  nodes.exportResSelect.value = '1920x1080';
  nodes.exportModeSelect.value = 'depth';
  nodes.mainCanvas.parentElement = nodes.viewportContainer;
  const document = {
    hidden, readyState: 'loading', body: element(), createElement: element, getElementById: id => nodes[id],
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
        if (url === '/api/plugins') return { catalog: [] };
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
  const send = (data, source = window.parent, origin = location.origin) => {
    const event = { source, origin, data: { type: 'mimi.previz', version: 1, ...data } };
    for (const fn of listeners.message || []) fn(event);
  };
  const dispatch = (event,detail) => Promise.all(listeners[event].map(fn => fn({detail})));
  const policy = visible => dispatch('mimi:performance',{visible,mode:'priority',deferModelLoads:true,preview:false});
  return { window, nodes, messages, renders, send, encoders, viewerCalls, expire: () => listeners.unauthorized[0](),
    document, scripts, requests, policy, dispatch, tick, frames, intervals, size };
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
  assert.deepEqual(p.requests, ['/api/me','/api/previz/v1/catalog','/api/plugins']);
  assert.equal(p.nodes.compositionBtn, undefined);
  const {engine} = p.window.Previz;
  const state = engine.state;
  p.tick();
  assert.equal(p.frames.size,0);
  assert.equal(p.renders.length,1);
  assert.equal(p.nodes.poseLibGrid.lastChild,undefined);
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
  // One optional extension check per actual resume, never per animation frame.
  assert.deepEqual(p.requests, ['/api/me','/api/previz/v1/catalog', ...Array(7).fill('/api/plugins')]);
});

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
  let closed = 0;
  p.nodes.compositionPanel = { close() { closed++; } };
  p.send({type:'scene.load', ticket:'wrong', page:'two'});
  p.send({type:'scene.load', ticket, page:'two'}, p.window.top);
  assert.equal(closed, 0);
  p.send({type:'scene.load', ticket, page:'two'});
  assert.equal(closed, 1);
  assert.equal(p.messages.at(-1).type, 'scene.loaded');
  assert.equal(p.messages.at(-1).page, 'two');
});

test('creative autosave flushes dirty state on hide and only runs once after resume', async () => {
  const ticket = 'b'.repeat(32);
  const p = await previzPage({search:'?creative='+ticket});
  p.send({type:'scene.load',ticket,page:'one'});
  assert.equal(p.intervals.size,1);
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
