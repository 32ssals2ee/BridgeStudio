// 命令面板与新增前端入口的离线检查（K-19 / 前端接线）。
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = join(__dirname, '..');

function loadPalette(doc) {
  const context = {console};
  context.document = doc;
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(join(root, 'web/static/command-palette.js'), 'utf8'), context);
  return context;
}

test('command palette filters commands by label, group and id', () => {
  const ctx = loadPalette();
  const api = ctx.BridgeCommandPalette;
  assert.ok(api && typeof api.filterCommands === 'function');
  const commands = [
    {id: 'nav-gal', group: '导航', label: '打开图库'},
    {id: 'nav-queue', group: '导航', label: '打开任务中心'},
    {id: 'refresh-panel', group: '工具', label: '刷新当前面板'},
  ];
  assert.equal(api.filterCommands(commands, '').length, 3);
  assert.deepEqual(api.filterCommands(commands, '图库').map(c => c.id), ['nav-gal']);
  assert.deepEqual(api.filterCommands(commands, '任务 中心').map(c => c.id), ['nav-queue']);
  assert.deepEqual(api.filterCommands(commands, 'nav-queue').map(c => c.id), ['nav-queue']);
  assert.deepEqual(api.filterCommands(commands, '没有这个').map(c => c.id), []);
});

test('command palette static commands cover navigation and tools', () => {
  const ctx = loadPalette();
  ctx.document = {
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
  };
  const list = ctx.BridgeCommandPalette.staticCommands();
  assert.ok(list.length >= 7);
  for (const id of ['nav-gen', 'nav-queue', 'nav-gal', 'open-settings', 'open-machine', 'refresh-panel']) {
    assert.ok(list.some(c => c.id === id), id);
  }
});

test('command palette returns focus on dismiss and routes Enter and clicks once after reopening', () => {
  const tabs = [];
  const node = tagName => ({
    tagName, style:{}, children:[], value:'',
    setAttribute() {}, addEventListener(type, handler) { this[type] = handler; },
    append(...items) { this.children.push(...items); },
    replaceChildren() { this.children = []; },
    focus() { doc.activeElement = this; },
  });
  const origin = node('button');
  const doc = Object.assign(node('document'), {
    body:node('body'), activeElement:origin, createElement:node, querySelectorAll:()=>[],
    querySelector:selector=>selector === '[data-tab="gal"]' ? {click:()=>tabs.push('gal')} : null,
  });
  loadPalette(doc);
  const shortcut = () => doc.keydown({ctrlKey:true, key:'k', target:doc.activeElement, preventDefault() {}});
  shortcut();
  const [overlay] = doc.body.children;
  const [input, list] = overlay.children[0].children;
  for (const action of ['Escape', 'Enter', 'click', 'toggle']) {
    assert.equal(doc.activeElement, input);
    assert.equal(input.value, '');
    input.value = '打开图库';
    input.input();
    if (action === 'click') list.children[0].onclick();
    else if (action === 'toggle') shortcut();
    else input.keydown({key:action, preventDefault() {}});
    assert.equal(overlay.style.display, 'none');
    assert.equal(doc.activeElement, origin);
    if (action !== 'toggle') shortcut();
  }
  assert.deepEqual(tabs, ['gal', 'gal']);
  assert.equal(doc.body.children.length, 1);
});

test('index wires new host scripts, styles and UI containers', () => {
  const html = readFileSync(join(root, 'web/static/index.html'), 'utf8');
  for (const token of [
    'id="instanceSel"', 'id="titlebarSlots"', 'id="backgroundTasks"', 'id="downloadQueue"',
    'id="pluginSettingsBox"', 'id="pluginLogBox"', 'id="pluginPackageFile"', 'id="shelfCompareDiff"',
    'id="shelfBatchMove"', 'id="shelfBatchCopy"', 'id="shelfBatchRename"', 'id="machineGpuSelect"',
    'id="updateRelease"', 'id="updateDownload"', 'id="envHealthCard"', 'id="gitMirrorCard"',
    '/static/command-palette.js', '/static/platform-ui.js', '/static/kano-extras.js',
    '/static/command-palette.css', '/static/platform-extra.css',
  ]) {
    assert.ok(html.includes(token), token);
  }
  assert.ok(html.indexOf('/static/command-palette.js') > html.indexOf('/static/core.js'));
  assert.ok(html.indexOf('/static/platform-ui.js') > html.indexOf('/static/core.js'));
});

test('command palette open-comfy resolves panel buttons by data-panel or data-panel-id', () => {
  let clicked = 0;
  const seen = [];
  const fakeDoc = {
    querySelector(sel) {
      seen.push(sel);
      if (sel.indexOf('[data-panel="webui"]') >= 0) return {click() { clicked += 1; }};
      return null;
    },
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const ctx = loadPalette(fakeDoc);
  const cmd = ctx.BridgeCommandPalette.staticCommands().find(c => c.id === 'open-comfy');
  assert.ok(cmd);
  cmd.run();
  assert.equal(clicked, 1);
  assert.ok(seen.some(sel => sel.indexOf('[data-panel="webui"]') >= 0));
});

test('kano extras exposes workflow cover, order, trash and filter controls', () => {
  const text = readFileSync(join(root, 'web/static/kano-extras.js'), 'utf8');
  for (const token of ['wfCoverEdit', 'wfOrderEdit', 'wfTrash', 'wfFavFilter', 'wfTagFilter',
    '/api/workflow/meta', '/api/workflow/trash', 'changes: { cover:', 'changes: { order:']) {
    assert.ok(text.includes(token), token);
  }
  assert.ok(!/\binnerHTML\s*=/.test(text));
});

test('workflow chooser honors saved and edited order while retaining host ties, selection and filters', async () => {
  const elements = new Map();
  function element() {
    return {
      dataset: {}, value: '', title: '', addEventListener() {}, setAttribute() {},
      getAttribute() { return this.dataset.id; },
      querySelector() { return this.star; },
      appendChild(child) {
        if (child.id) elements.set(child.id, child);
        else this.star = child;
      }
    };
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  let chips = ['default', 'b', 'c', 'd', 'e'].map(id => ({...element(), dataset: {id}, textContent: id}));
  const ids = () => chips.filter(c => !c.hidden).map(c => c.dataset.id);
  get('wfChips').replaceChildren = (...items) => { chips = items; };
  const document = {getElementById: get, createElement: element, querySelector: () => null, querySelectorAll: () => chips};
  const window = {state: {wf: 'd'}, prompt: () => '0'};
  const meta = {b: {order: 3, favorite: true}, c: {order: 3}, d: {favorite: true}};
  const fetch = async (url, opts) => {
    if (opts.body) {
      const {workflow, changes} = JSON.parse(opts.body);
      Object.assign(meta[workflow], changes);
      return {ok: true, json: async () => ({data: {meta: meta[workflow]}})};
    }
    return {ok: true, json: async () => ({data: {meta}})};
  };
  vm.runInNewContext(readFileSync(join(root, 'web/static/kano-extras.js'), 'utf8'), {window, document, fetch});
  await settleUi();
  assert.deepEqual(ids(), ['b', 'c', 'default', 'd', 'e']);
  get('wfFavFilter').onclick();
  assert.deepEqual(ids(), ['b', 'd']);
  await get('wfOrderEdit').onclick();
  assert.deepEqual(ids(), ['d', 'b']);
  assert.equal(window.state.wf, 'd');
  get('wfFavFilter').onclick();
  window.prompt = () => '3';
  await get('wfOrderEdit').onclick();
  assert.deepEqual(ids(), ['b', 'c', 'd', 'default', 'e']);
});

test('WebUI waits for readiness, opens only the host action and loads the selected log', async () => {
  const nodes = {}, pending = [], opened = [], logs = [];
  const element = () => ({value: '', append() {}, replaceChildren() {}});
  const node = id => nodes[id] ||= element();
  const document = {getElementById: node, createElement: element, addEventListener() {}};
  const window = {top: {bridgeNativeComfy: true}, open: url => opened.push(url)};
  let status = {up: false, loopback: true, url: 'http://127.0.0.1:8188', instance: {id: 'a', name: 'A'}};
  const fetch = async (path, opts) => {
    let data = status;
    if (path.endsWith('/log')) {
      const name = opts.body ? JSON.parse(opts.body).name : 'new';
      logs.push(name);
      data = {name, batches: ['new', 'old'], text: 'batch:' + name};
    }
    return {ok: true, json: async () => ({data})};
  };
  vm.runInNewContext(readFileSync(join(root, 'plugins/webui/static/app.js'), 'utf8'), {
    document, window, fetch, URL, clearTimeout() {}, setTimeout(fn) { pending.push(fn); }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node('open').disabled, true);
  assert.equal(pending.length, 1);
  status = {...status, up: true};
  await pending.shift()();
  assert.equal(node('open').disabled, false);
  assert.equal(node('native').hidden, false);
  node('native').onclick();
  assert.deepEqual(opened, ['/plugin/webui/#desktop']);
  node('logName').value = 'old';
  await node('logName').onchange();
  assert.deepEqual(logs, ['new', 'old']);
  assert.equal(node('logText').textContent, 'batch:old');
  status = {...status, up: false, loopback: false, error_code: 'remote_not_allowed'};
  await node('retry').onclick();
  assert.equal(node('native').hidden, true);
  assert.equal(node('open').disabled, true);
  assert.equal(pending.length, 0);
});

test('ComfyUI toolbar never opens a cached instance URL or requires the native host', async () => {
  let button, panel, target;
  const header = {insertBefore(el) { button = el; }};
  const window = {agentBridgePanels: {open(id) { panel = id; return true; }}, open(url) { target = url; }};
  const document = {getElementById() {}, querySelector() { return header; }, createElement() { return {}; }};
  const fetch = async () => ({ok: true, json: async () => ({data: {url: 'http://127.0.0.1:8188', loopback: true}})});
  vm.runInNewContext(readFileSync(join(root, 'web/static/kano-extras.js'), 'utf8'), {window, document, fetch});
  await new Promise(resolve => setImmediate(resolve));
  button.onclick();
  assert.equal(panel, 'webui');
  assert.equal(target, undefined);
  window.bridgeNativeComfy = true;
  button.onclick();
  assert.equal(target, '/plugin/webui/#desktop');
});

test('platform-ui health card asks for the ComfyUI network probe', () => {
  const text = readFileSync(join(root, 'web/static/platform-ui.js'), 'utf8');
  assert.ok(text.includes('/api/env_manager/health?include_network=1'));
});

test('new classic scripts are guarded IIFEs and avoid inline handlers', () => {
  for (const name of ['platform-ui.js', 'command-palette.js', 'kano-extras.js']) {
    const text = readFileSync(join(root, 'web/static', name), 'utf8');
    assert.match(text, /\(function\s*\(/, name);
    assert.ok(!/\binnerHTML\s*=/.test(text), name + ' must not use innerHTML');
    assert.ok(!/\bparent\.(document|state)\b/.test(text), name + ' must not touch parent state');
  }
});

function maintenancePage(plugin, respond) {
  const elements = new Map();
  function element() {
    return {
      children: [], handlers: {}, classList: {toggle() {}}, value: '', textContent: '',
      get firstChild() { return this.children[0]; },
      addEventListener(name, fn) { this.handlers[name] = fn; },
      appendChild(child) { this.children.push(child); return child; },
      removeChild(child) { this.children.splice(this.children.indexOf(child), 1); },
      scrollIntoView() {},
      find(text) { return this.textContent.includes(text) ? this : this.children.map(c => c.find(text)).find(Boolean); },
    };
  }
  const html = readFileSync(join(root, 'plugins', plugin, 'static/index.html'), 'utf8');
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) elements.set(id, element());
  const get = id => elements.get(id);
  const document = {getElementById: get, createElement: element, createTextNode: element};
  const context = {
    document, addEventListener() {}, confirm: () => true, setTimeout() {}, clearTimeout() {},
    setInterval() {}, clearInterval() {},
    async fetch(url, opts) {
      const data = await respond(url, opts.body && JSON.parse(opts.body));
      return {ok: true, json: async () => ({ok: true, data})};
    },
  };
  context.window = context;
  vm.runInNewContext(readFileSync(join(root, 'plugins', plugin, 'static/app.js'), 'utf8'), context);
  return {get, context};
}

const settleUi = () => new Promise(resolve => setImmediate(resolve));

test('node update cancellation releases the UI and allows another check', async () => {
  let task, poll, checks = 0, cancels = 0;
  const {get, context} = maintenancePage('node_manager', (url, body) => {
    if (url.endsWith('/updates')) {
      task = {id: String(++checks), status: 'running', cancellable: true, meta: {action: 'check_updates'}};
      return task;
    }
    if (url === '/api/tasks') {
      assert.deepEqual(body, {action: 'cancel', id: task.id});
      cancels++;
      task.cancel_requested = true;
      return task;
    }
    if (url.startsWith('/api/tasks?')) {
      assert.equal(new URL(url, 'http://localhost').searchParams.get('id'), task.id);
      return {tasks: [task]};
    }
    return {};
  });
  context.AbortSignal = AbortSignal;
  context.setTimeout = fn => { poll = fn; return 1; };
  await settleUi();
  const check = get('updatesBtn'), cancel = get('taskCancel');
  for (let i = 1; i <= 2; i++) {
    await Promise.all([check.handlers.click(), check.handlers.click()]);
    assert.equal(checks, i);
    assert.equal(cancel.hidden, false);
    await Promise.all([cancel.handlers.click(), cancel.handlers.click()]);
    await settleUi();
    assert.equal(cancels, i);
    assert.equal(cancel.hidden, true);
    assert.equal(get('taskStatus').textContent, '正在取消');
    task.status = 'cancelled';
    await poll();
    assert.equal(get('taskStatus').textContent, '已取消');
    assert.equal(check.disabled, false);
  }
});

test('workflow to exact source, explicit install confirmation and fresh recheck', async () => {
  const calls = [];
  const {get} = maintenancePage('node_manager', (url, body) => {
    if (!body) return {};
    calls.push({url, body});
    const items = calls.length === 1 ? [{class_name: 'My Node', repo: 'https://github.com/example/node'}] : [];
    return {items, checked: 2};
  });
  const graph = {nodes: [
    {id: 1, type: 'My Node', widgets_values: ['private']}, {id: 2, type: 'Note'},
    {id: 3, type: 'Skip', mode: 4}, {id: 4, type: 'sub'}, {id: 5, type: 'Other'},
  ], definitions: {subgraphs: [{id: 'sub', nodes: [{id: 9, type: 'My Node'}]}]}};
  await get('workflowFile').handlers.change({target: {files: [{text: async () => JSON.stringify(graph)}]}});
  assert.deepEqual(calls, [{url: '/api/node_manager/missing/check', body: {class_names: ['My Node', 'Other']}}]);
  assert.ok(get('missingResult').find('#1、#4/9'));
  get('installConfirm').checked = true;
  get('missingResult').find('填入安装表单').handlers.click();
  assert.equal(get('repoUrl').value, 'https://github.com/example/node');
  assert.equal(get('installConfirm').checked, false);
  get('checkBtn').handlers.click();
  await settleUi();
  assert.deepEqual(calls[0], calls[1]);
  assert.ok(get('missingResult').find('未注册 0 类'));
});

test('superseded workflow and offline response cannot replace a new diagnosis', async () => {
  let resolveFirst;
  const calls = [];
  const {get} = maintenancePage('node_manager', (url, body) => {
    if (!body) return {};
    calls.push(body);
    if (url.endsWith('/check')) throw new Error('offline');
    return {items: []};
  });
  const load = text => get('workflowFile').handlers.change({target: {files: [{text}]}});
  const old = load(() => new Promise(resolve => { resolveFirst = resolve; }));
  await load(async () => JSON.stringify({prompt: {42: {class_type: 'New Node', inputs: {text: 'private'}}}}));
  resolveFirst('{"1":{"class_type":"Old"}}');
  await old;
  assert.equal(get('missingInput').value, 'New Node');
  assert.match(get('notice').textContent, /未完成复检/);
  assert.equal(get('missingResult').hidden, true);
  get('missingInput').handlers.input();
  get('mapBtn').handlers.click();
  await settleUi();
  assert.deepEqual(calls, [{class_names: ['New Node']}, {class_names: ['New Node']}]);
});

test('partial restore identifies safety snapshot and confirms packages-only retry', async () => {
  const calls = [];
  const {get, context} = maintenancePage('env_manager', (url, body) => {
    if (body) calls.push({url, body});
    if (!url.startsWith('/api/tasks?')) return {};
    return {tasks: [{status: 'done', meta: {action: 'restore_snapshot'}, result: {
      scope: 'all', partial: true, snapshot_id: 'original', safety_snapshot: {id: 'before123'},
      comfy: {message: 'unchanged'}, packages: {message: 'failed'}, warnings: [],
      nodes: {checked_out: [], moved: [], missing: [], failed: []}, retry_scopes: ['packages'],
    }}]};
  });
  await settleUi();
  const list = get('tasksList');
  assert.ok(list.find('安全快照：before123'));
  assert.ok(list.find('部分完成'));
  assert.equal(list.find('重试核心'), undefined);
  const click = list.find('重试Python 依赖').handlers.click;
  context.confirm = () => false;
  click();
  assert.deepEqual(calls, []);
  context.confirm = () => true;
  click();
  await settleUi();
  assert.deepEqual(calls, [{url: '/api/env_manager/snapshots/restore', body: {confirm: true, id: 'original', scope: 'packages'}}]);
});

test('environment tasks share one slow poll and keep new jobs during completion', async () => {
  const requests = [];
  const inspect = Promise.withResolvers();
  let submissions = 0;
  let checks = 0;
  let tick;
  const {get, context} = maintenancePage('env_manager', (url, body) => {
    if (body) return {id: ++submissions};
    if (!submissions) return {};
    if (url.startsWith('/api/tasks?')) {
      const request = Promise.withResolvers();
      requests.push(request);
      return request.promise;
    }
    if (url.startsWith('/api/env_manager/inspect') && ++checks === 1) return inspect.promise;
    return {};
  });
  await settleUi();
  context.setInterval = fn => { tick = fn; return 1; };
  context.clearInterval = () => { tick = null; };
  get('pkgConfirm').checked = true;
  const submit = get('installMissingBtn').handlers.click;
  await submit();
  tick();
  await submit();
  assert.equal(requests.length, 1);
  requests[0].resolve({tasks: [{id: 1, status: 'done'}, {id: 2, status: 'done'}]});
  await settleUi();
  await submit();
  tick();
  assert.equal(requests.length, 1);
  inspect.resolve({});
  await settleUi();
  tick();
  requests[1].reject(new Error('temporary failure'));
  await settleUi();
  tick();
  requests[2].resolve({tasks: [{id: 3, status: 'done'}]});
  await settleUi();
  assert.equal(tick, null);
  assert.equal(checks, 2);
  assert.equal(requests.length, 3);
});

test('dependency form keeps comma constraints and extras intact', async () => {
  const requests = [];
  const {get} = maintenancePage('env_manager', (url, body) => {
    if (body) requests.push(body);
    return {};
  });
  await settleUi();
  get('pkgConfirm').checked = true;
  get('pkgInput').value = 'alpha>=2,<3\nbeta[x,y]==1.0,other';
  await get('pkgForm').handlers.submit({preventDefault() {}});
  assert.deepEqual(requests[0].packages, ['alpha>=2,<3', 'beta[x,y]==1.0', 'other']);
});
