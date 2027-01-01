// Offline tests for settings plugin management UI and panel.js refresh API.
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = join(__dirname, '..');
const read = name => readFileSync(join(root, 'web/static', name), 'utf8');

class El {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.dataset = {};
    this.className = '';
    this._text = '';
    this.value = '';
    this.disabled = false;
    this.checked = false;
    this.hidden = false;
    this.open = false;
    this.style = {};
    this.onclick = null;
    this.oninput = null;
    this.onchange = null;
    this.isConnected = true;
    this.listeners = {};
    this.classList = {
      _set: new Set(),
      add: c => this.classList._set.add(c),
      remove: c => this.classList._set.delete(c),
      toggle: (c, on) => { if (on === undefined) { if (this.classList._set.has(c)) this.classList._set.delete(c); else this.classList._set.add(c); } else if (on) this.classList._set.add(c); else this.classList._set.delete(c); },
      contains: c => this.classList._set.has(c),
    };
  }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this._text = String(v == null ? '' : v); this.children = []; }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  append(...items) { items.forEach(c => this.appendChild(c)); }
  querySelectorAll(sel) {
    if (sel === 'button[data-panel]') return this.children.filter(c => c.dataset && c.dataset.panel);
    return [];
  }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); this.removed = true; }
  replaceChildren(...items) { this.children = []; items.forEach(c => this.appendChild(c)); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  dispatchEvent(type, ev = {}) { (this.listeners[type] || []).forEach(fn => fn(Object.assign({preventDefault(){}, stopPropagation(){}}, ev))); }
  showModal() { this.showModalCalls = (this.showModalCalls || 0) + 1; this.open = true; }
  close() { this.open = false; this.dispatchEvent('close'); }
  focus() { this.focused = true; }
  click() { if (typeof this.onclick === 'function') this.onclick({currentTarget: this, target: this, preventDefault(){}, stopPropagation(){}}); if (this.type === 'submit' && this.form && this.form.onsubmit) this.form.onsubmit({preventDefault(){}}); }
}

function pluginItem(overrides = {}) {
  return Object.assign({
    id: 'alpha', name: 'Alpha', version: '1.0.0', summary: 'Alpha 简介',
    description: 'Alpha 完整简介', author: 'qa', homepage: '', group: 'extension',
    api: 2, min_framework_version: '0.21.0', execution: 'inprocess',
    status: 'loaded', enabled: true, loaded: true, fallback: false, close_failed: false,
    error: '', commands: 1, routes: 2, capabilities: 3, hooks: 0, panels: [], worker: null,
  }, overrides);
}

function manageHarness({withStudio = false} = {}) {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new El(id));
    return elements.get(id);
  };
  const state = { catalog: [], localAdmin: true, calls: [], confirmations: [], toasts: [], panelsRefreshed: 0, loadExtrasCalls: 0, opened: [], confirmResult: true };
  const windowListeners = new Map();
  const storage = new Map();
  const lights = () => {
    const out = [];
    const visit = node => {
      if (node?.dataset?.pluginLight) out.push(node);
      for (const child of node?.children || []) visit(child);
    };
    for (const node of elements.values()) visit(node);
    return out;
  };
  const upload = new El();
  upload.append(get('pluginPackageFile'), get('pluginPackageInstall'));
  const context = {
    console, Promise, JSON, Array, Object, String, Number,
    document: {
      readyState: 'complete',
      hidden: false,
      getElementById: get,
      createElement: tag => new El('', tag),
      addEventListener() {},
      querySelectorAll: selector => selector === '.sui-light[data-plugin-light]' ? lights() : [],
    },
    location: {protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:8196'},
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    addEventListener(type, fn) { (windowListeners.get(type) || windowListeners.set(type, []).get(type)).push(fn); },
    removeEventListener(type, fn) { windowListeners.set(type, (windowListeners.get(type) || []).filter(item => item !== fn)); },
    toast: msg => state.toasts.push(String(msg)),
    loadExtras: async snapshot => { state.loadExtrasCalls += 1; state.extras = snapshot; },
    confirm: msg => { state.confirmations.push(String(msg)); return state.confirmResult !== false; },
    api: async (path, opts = {}) => {
      state.calls.push({path, opts, body: opts.body ? JSON.parse(opts.body) : null});
      if (state.handler) return state.handler(path, opts);
      return state.response;
    },
  };
  context.window = context;
  context.window.agentBridgePanels = {
    refresh: async snapshot => { state.panelsRefreshed += 1; state.panels = snapshot; return true; },
    ready: () => true,
    list: () => [],
    open: () => true,
    localAdmin: () => state.localAdmin,
  };
  context.window.BridgeSDK = {safeOpen: (url, opts) => { state.opened.push({url, opts}); return {}; },
    isAuthLost: () => false};
  context.window.open = (url, target, features) => { state.opened.push({url, target, features}); return {}; };
  vm.createContext(context);
  if (withStudio) {
    vm.runInContext(read('workbench-grid.js'), context);
    vm.runInContext(read('studio-ui.js'), context);
  }
  vm.runInContext(read('plugin-manage.js'), context);
  return {
    context, get, state,
    mgr: context.window.agentBridgePluginManage,
    setResponse(data) { state.handler = (path, opts) => opts.method === 'POST' ? data : state.response; },
    setHandler(fn) { state.handler = fn; },
    setCatalog(catalog, localAdmin = true) {
      state.response = {catalog, local_admin: localAdmin};
      state.handler = null;
    },
  };
}

function usePluginData(h, catalog, settings = []) {
  const get = value => typeof value === 'function' ? value() : value;
  h.setHandler(path => {
    if (path === '/api/plugins') {
      const snapshot = get(catalog);
      return {catalog:snapshot, local_admin:true, panels:[], resource_load:false};
    }
    if (path.startsWith('/api/plugins/logs')) return {items:[]};
    if (path === '/api/plugins/diagnostics') return {missing_core:[], packages:{}};
    if (path === '/api/plugin-settings') return {plugins:get(settings)};
    return {};
  });
}

function allButtons(node) {
  let out = [];
  if (node.tagName === 'BUTTON') out.push(node);
  for (const child of node.children) out = out.concat(allButtons(child));
  return out;
}

function allByClass(node, name) {
  let out = [];
  if (String(node.className || '').split(/\s+/).includes(name)) out.push(node);
  for (const child of node.children) out = out.concat(allByClass(child, name));
  return out;
}

function rowFor(root, id) {
  return root.children.find(el => el.dataset && el.dataset.pluginId === id);
}

function buttonFor(row, text) {
  return allButtons(row).find(b => b.textContent === text);
}

test('settings plugin management structure and read-only rendering', async () => {
  const html = read('index.html');
  for (const token of ['id="pluginManageCard"', 'id="pluginManageRefresh"', 'id="pluginManageFilter"', 'id="pluginManageBox"', 'id="pluginDetailDialog"', 'src="/static/plugin-manage.js"']) {
    assert.ok(html.includes(token), token);
  }
  assert.ok(html.indexOf('/static/plugin-manage.js') > html.indexOf('/static/settings.js'));
  assert.ok(html.indexOf('/static/plugin-manage.js') < html.indexOf('/static/desk.js'));
  const h = manageHarness();
  h.setCatalog([
    pluginItem({id: 'core', name: 'Core', group: 'core', summary: '核心简介'}),
    pluginItem({id: 'off', name: 'Off', status: 'disabled', enabled: false, loaded: false}),
    pluginItem({id: 'bad', name: 'Bad', status: 'error', enabled: true, loaded: false, error: '加载失败'}),
  ], false);
  await h.mgr.load();
  const box = h.get('pluginManageBox');
  assert.ok(box.textContent.includes('核心底座模块（1）'));
  assert.ok(box.textContent.includes('扩展工作台（2）'));
  assert.ok(h.get('pluginManageHint').textContent.includes('当前会话只读'));
  const off = rowFor(box, 'off');
  assert.ok(buttonFor(off, '启用').disabled);
  assert.ok(buttonFor(off, '卸载').disabled);
  assert.equal(buttonFor(off, '查看').disabled, false);
  const bad = rowFor(box, 'bad');
  assert.ok(bad.textContent.includes('加载失败'));
  assert.ok(!bad.textContent.includes('已加载'));
  assert.ok(buttonFor(bad, '重试'));
});

test('plugin management actions send exact bodies, toast variants and refresh panels', async () => {
  const h = manageHarness();
  const core = pluginItem({id: 'core', name: 'Core', group: 'core', core: true});
  const fallback = pluginItem({id: 'fb', name: 'Fallback', fallback: true, error: '旧版错误'});
  const off = pluginItem({id: 'off', name: 'Off', status: 'disabled', enabled: false, loaded: false});
  h.setCatalog([core, fallback, off, pluginItem()], true);
  await h.mgr.load();
  const box = h.get('pluginManageBox');
  const coreRow = rowFor(box, 'core');
  assert.equal(buttonFor(coreRow, '关闭'), undefined);
  assert.equal(buttonFor(coreRow, '卸载'), undefined);
  h.setResponse({id: 'alpha', enabled: false, loaded: false});
  buttonFor(rowFor(box, 'alpha'), '关闭').click();
  await new Promise(r => setTimeout(r, 0));
  assert.match(h.state.confirmations.at(-1), /关闭「Alpha」/);
  assert.match(h.state.confirmations.at(-1), /立即停止加载/);
  const disableCall = h.state.calls.find(c => c.path === '/api/plugins/disable');
  assert.deepEqual(disableCall.body, {id: 'alpha'});
  assert.equal(h.state.panelsRefreshed, 1);
  assert.equal(h.state.loadExtrasCalls, 1);
  // uninstall warnings
  await h.mgr.load();
  h.setResponse({id: 'off', removed: true, archive: 'off-1', warnings: ['leftover_staging']});
  const offRow = rowFor(h.get('pluginManageBox'), 'off');
  buttonFor(offRow, '卸载').click();
  await new Promise(r => setTimeout(r, 0));
  const uninstallCall = h.state.calls.filter(c => c.path === '/api/plugins/uninstall').at(-1);
  assert.deepEqual(uninstallCall.body, {id: 'off', confirm: true});
  assert.match(h.state.confirmations.at(-1), /plugins-removed/);
  assert.match(h.state.confirmations.at(-1), /保持关闭/);
  assert.ok(h.state.toasts.some(t => t.includes('临时目录')));
  // fallback retry failure toast
  await h.mgr.load();
  buttonFor(box, '已安装（4）').click();
  const fbRow = rowFor(h.get('pluginManageBox'), 'fb');
  assert.ok(buttonFor(fbRow, '重试加载'));
  h.setResponse({id: 'fb', enabled: true, loaded: true, fallback: true});
  buttonFor(fbRow, '重试加载').click();
  await new Promise(r => setTimeout(r, 0));
  assert.ok(h.state.toasts.some(t => t.includes('仍在使用旧版本')));
  // enable failed toast
  await h.mgr.load();
  const offRow2 = rowFor(h.get('pluginManageBox'), 'off');
  h.setResponse({id: 'off', enabled: true, loaded: false});
  buttonFor(offRow2, '启用').click();
  await new Promise(r => setTimeout(r, 0));
  assert.ok(h.state.toasts.some(t => t.includes('加载失败')));
});

test('removed packages can be restored but stay disabled, with separate explicit data archival', async () => {
  const h = manageHarness();
  const box = h.get('pluginManageBox');
  const active = pluginItem({source: 'official', compatible: true});
  const removed = {...active, status: 'removed', loaded: false, can_restore: true,
    data_archive: 'alpha-1', archive: 'alpha-1', sha256: 'a'.repeat(64)};
  const snapshot = {catalog: [active], local_admin: true, panels: [], plugins: []};
  h.setHandler(path => path === '/api/plugins' ? snapshot : {id: 'alpha', removed: true});
  await h.mgr.load();
  buttonFor(rowFor(box, 'alpha'), '查看').click();
  const body = h.get('pluginDetailBody');
  assert.match(body.textContent, /来源官方/);
  const archive = buttonFor(body, '卸载并归档私有数据');
  h.state.confirmResult = false;
  archive.click();
  assert.match(h.state.confirmations.at(-1), /当前实例.*私有数据/);
  assert.ok(!h.state.calls.some(c => c.body));
  h.state.confirmResult = true;
  snapshot.catalog = [removed, {...removed, id: 'missing', can_restore: false}];
  archive.click();
  await new Promise(setImmediate);
  assert.deepEqual(h.state.calls.find(c => c.body).body, {id:'alpha', confirm:true, archive_data:true});
  assert.equal(h.get('pluginDetailDialog').open, false);
  assert.match(h.get('pluginManageHint').textContent, /加载失败 0/);
  buttonFor(box, '已卸载（2）').click();
  const row = rowFor(box, 'alpha');
  assert.deepEqual(allButtons(row).map(b => b.textContent), ['查看', '装回']);
  assert.equal(buttonFor(rowFor(box, 'missing'), '装回'), undefined);
  buttonFor(row, '查看').click();
  assert.ok(body.textContent.includes('plugin-data-removed/alpha-1'));
  assert.ok(body.textContent.includes(removed.sha256));
  h.get('pluginDetailDialog').close();
  snapshot.catalog = [{...active, status:'disabled', loaded:false}];
  h.setHandler(path => path === '/api/plugins' ? snapshot : {id:'alpha', loaded:false});
  buttonFor(row, '装回').click();
  await new Promise(setImmediate);
  assert.match(h.state.confirmations.at(-1), /启用/);
  const restore = h.state.calls.filter(c => c.body).at(-1);
  assert.equal(restore.path, '/api/plugins/restore');
  assert.deepEqual(restore.body, {id:'alpha', confirm:true});
  assert.ok(buttonFor(rowFor(box, 'alpha'), '启用'));
});

test('repository binds install and upgrade to version and digest and recovers from rejected updates', async () => {
  const h = manageHarness();
  const box = h.get('pluginManageBox');
  const pkg = {id:'tool', version:'2.1', compatible:true, installed:false, official:false, update:false, sha256:'b'.repeat(64)};
  const snapshot = {catalog:[], local_admin:true, repository:[pkg, {...pkg, id:'bad', compatible:false}]};
  h.setHandler(path => path === '/api/plugins' ? snapshot : {id:'tool', version:pkg.version, loaded:true});
  await h.mgr.load();
  buttonFor(box, '插件仓库（2）').click();
  assert.match(rowFor(box, 'bad').textContent, /不兼容/);
  assert.match(rowFor(box, 'tool').textContent, /社区扩展/);
  assert.match(rowFor(box, 'bad').textContent, /社区扩展/);
  assert.equal(buttonFor(rowFor(box, 'bad'), '安装'), undefined);
  const install = buttonFor(rowFor(box, 'tool'), '安装');
  h.state.confirmResult = false;
  install.click();
  assert.match(h.state.confirmations.at(-1), /tool.*2[.]1/);
  assert.ok(h.state.confirmations.at(-1).includes(pkg.sha256));
  assert.ok(!h.state.calls.some(c => c.body));
  h.state.confirmResult = true;
  snapshot.catalog = [pluginItem({id:'tool', source:'repository', version:pkg.version})];
  snapshot.repository = [
    {...pkg, installed:true, version:'1.0'},
    {...pkg, installed:true, update:true, version:'3.0', sha256:'a'.repeat(64)},
    {...pkg, installed:true, update:true, compatible:false, version:'4.0'}
  ];
  install.click();
  install.click();
  await new Promise(setImmediate);
  const posts = h.state.calls.filter(c => c.body);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/api/plugins/install-repository');
  assert.deepEqual(posts[0].body, {id:'tool', version:'2.1', sha256:pkg.sha256, upgrade:false, confirm:true});
  buttonFor(box, '插件仓库（3）').click();
  assert.match(box.textContent, /已安装 v2[.]1/);
  assert.equal(allButtons(box).filter(button => button.textContent === '更新').length, 1);
  buttonFor(box, '可用更新（1）').click();
  h.setHandler(path => {
    if (path === '/api/plugins') return snapshot;
    throw new Error('摘要不匹配');
  });
  buttonFor(rowFor(box, 'tool'), '更新').click();
  await new Promise(setImmediate);
  assert.deepEqual(h.state.calls.filter(c => c.body).at(-1).body,
    {id:'tool', version:'3.0', sha256:'a'.repeat(64), upgrade:true, confirm:true});
  assert.ok(h.state.toasts.includes('摘要不匹配'));
  assert.equal(buttonFor(rowFor(box, 'tool'), '更新').disabled, false);
  snapshot.repository_error = '索引读取失败';
  snapshot.local_admin = false;
  await h.mgr.load();
  assert.match(box.textContent, /索引读取失败/);
  assert.equal(buttonFor(rowFor(box, 'tool'), '更新').disabled, true);
});

test('draw packages disclose compatibility and permissions before install or update', async () => {
  const h = manageHarness();
  const box = h.get('pluginManageBox');
  const entries = ['draw_pack', 'draw_pick', 'draw_outfits'].map((id, index) => {
    const manifest = JSON.parse(readFileSync(join(root, 'examples/plugins', id, 'manifest.json'), 'utf8'));
    const {version, api, sdk, min_framework_version, draw} = manifest;
    const official = index === 0 ? true : index === 1 ? false : undefined;
    return {id, version, api, sdk, min_framework_version, draw, official, compatible:true, sha256:'c'.repeat(64),
      permissions:{declared:true, trusted:false, permissions:{}}};
  });
  const strategy = entries[1];
  strategy.update = strategy.installed = true;
  strategy.permissions.permissions = {storage:true, fs:['read'], http:['https://example.invalid'],
    capabilities:['intake:asset.source']};
  entries[2].compatible = false;
  entries[2].sdk = 2;
  entries.push({id:'bad', version:'1.0.0', compatible:false, metadata_error:'抽取声明或权限无效'});
  h.setHandler(() => ({catalog:[], local_admin:true, repository:entries}));
  await h.mgr.load();
  buttonFor(box, '插件仓库（4）').click();
  const source = rowFor(box, 'draw_pack');
  assert.match(source.textContent, /官方扩展 ID/);
  assert.match(rowFor(box, 'draw_pick').textContent, /社区扩展/);
  assert.match(rowFor(box, 'draw_outfits').textContent, /来源未记录/);
  assert.match(source.textContent, /抽取来源 styles v1.0.*协议 1.*搜索/);
  assert.match(source.textContent, /所需权限 · 无特权/);
  assert.match(rowFor(box, 'bad').textContent, /抽取声明或权限无效/);
  const engine = rowFor(box, 'draw_outfits');
  assert.match(engine.textContent, /不兼容.*抽取引擎 outfits.*SDK 2/);
  assert.equal(buttonFor(engine, '安装'), undefined);
  h.state.confirmResult = false;
  buttonFor(source, '安装').click();
  assert.match(h.state.confirmations.at(-1), /抽取来源 styles/);
  buttonFor(box, '可用更新（1）').click();
  const update = rowFor(box, 'draw_pick');
  buttonFor(update, '更新').click();
  for (const text of [update.textContent, h.state.confirmations.at(-1)]) {
    assert.match(text, /抽取策略 weighted.*局部重抽/);
    assert.ok(text.includes('宿主 ≥ 0.33.1 · API 2 · SDK 1'));
    for (const grant of ['文件读取', '插件私有存储', 'https://example.invalid', 'intake:asset.source']) {
      assert.ok(text.includes(grant));
    }
  }
  assert.ok(!h.state.calls.some(call => call.body));
});

test('missing core diagnostics distinguish absent files from a retryable failure and ignore stale results', async () => {
  const h = manageHarness();
  const box = h.get('pluginManageBox');
  const run = pluginItem({id:'run', name:'出图', group:'core', official:true});
  let catalog = [];
  let resolveOld;
  let missing = ['run'];
  h.setHandler(path => {
    if (path === '/api/plugins') return {catalog, local_admin:true};
    if (path === '/api/plugins/diagnostics') return Promise.resolve(missing).then(ids => ({missing_core:ids, packages:{}}));
    return {};
  });
  await h.mgr.load();
  await new Promise(setImmediate);
  buttonFor(box, '诊断（1）').click();
  assert.match(box.textContent, /run.*修复主程序/);
  assert.doesNotMatch(box.textContent, /当前没有插件异常|启用|卸载（1）/);
  assert.equal(buttonFor(box, '重试'), undefined);
  catalog = [{...run, status:'error', loaded:false, error:'入口文件不存在'}];
  await h.mgr.load();
  await new Promise(setImmediate);
  const row = rowFor(box, 'run');
  assert.ok(buttonFor(row, '重试'));
  assert.match(row.textContent, /入口文件不存在/);
  assert.ok(buttonFor(box, '诊断（1）'));
  assert.equal(buttonFor(row, '卸载'), undefined);
  missing = new Promise(resolve => { resolveOld = resolve; });
  catalog = [];
  await h.mgr.load();
  await new Promise(setImmediate);
  catalog = [run];
  missing = [];
  await h.mgr.load();
  await new Promise(setImmediate);
  resolveOld(['run']);
  await new Promise(setImmediate);
  assert.ok(buttonFor(box, '诊断（0）'));
  buttonFor(box, '已安装（1）').click();
  buttonFor(rowFor(box, 'run'), '查看').click();
  assert.match(h.get('pluginDetailBody').textContent, /核心.*旧版.*关闭.*卸载/);
  h.get('pluginDetailDialog').close();
  h.setHandler(path => path === '/api/plugins' ? {catalog, local_admin:true} : {id:'run', loaded:true, fallback:true});
  buttonFor(rowFor(box, 'run'), '重载').click();
  await new Promise(setImmediate);
  assert.match(h.state.toasts.at(-1), /重载失败.*仍在使用旧版本/);
});

test('diagnostic errors stay visible and only third-party API 1 needs migration', async () => {
  const h = manageHarness();
  const box = h.get('pluginManageBox');
  h.setHandler(path => {
    if (path === '/api/plugins') return {catalog:[], local_admin:true};
    if (path === '/api/plugins/diagnostics') throw Error('offline');
    return {};
  });
  await h.mgr.load();
  await new Promise(setImmediate);
  buttonFor(box, '诊断（0）').click();
  assert.match(box.textContent, /读取诊断失败/);
  assert.doesNotMatch(box.textContent, /当前没有插件异常/);
  h.setCatalog([pluginItem({api:1, official:false, compatible:false}),
    pluginItem({id:'legacy_official', api:1, official:true, compatible:true})], false);
  await h.mgr.load();
  assert.equal(h.get('pluginDiagHint').textContent, '');
  buttonFor(rowFor(box, 'alpha'), '查看').click();
  assert.match(h.get('pluginDetailBody').textContent, /备份.*API 2 独立进程/);
  h.get('pluginDetailDialog').close();
  buttonFor(box, '已安装（2）').click();
  buttonFor(rowFor(box, 'legacy_official'), '查看').click();
  assert.doesNotMatch(h.get('pluginDetailBody').textContent, /旧插件迁移/);
});

test('diagnostics shows fault codes, granted capabilities and rollback target', async () => {
  const h = manageHarness();
  const box = h.get('pluginManageBox');
  const item = pluginItem({status:'disabled', loaded:false, previous_version:'0.9', source:'local',
    fault:{stage:'handle', code:'worker_failed'}, error:'进程异常',
    permissions:{declared:true, permissions:{capabilities:['intake:asset.source']}}});
  h.setCatalog([item, pluginItem({id:'other'})]);
  await h.mgr.load();
  buttonFor(box, '诊断（1）').click();
  assert.equal(rowFor(box, 'other'), undefined);
  const row = rowFor(box, 'alpha');
  assert.ok(buttonFor(row, '重试'));
  buttonFor(row, '查看').click();
  const body = h.get('pluginDetailBody');
  assert.match(body.textContent, /handle.*worker_failed/);
  assert.match(body.textContent, /intake:asset.source/);
  h.get('pluginDetailDialog').close();
  buttonFor(row, '回滚').click();
  await new Promise(setImmediate);
  assert.match(h.state.confirmations.at(-1), /0[.]9/);
  assert.deepEqual(h.state.calls.find(c => c.path === '/api/plugins/rollback').body, {id:'alpha', confirm:true});
  h.setHandler(path => path === '/api/plugins' ? {catalog:[pluginItem()], local_admin:true} : {loaded:true});
  buttonFor(rowFor(box, 'alpha'), '重试').click();
  await new Promise(setImmediate);
  assert.deepEqual(h.state.calls.find(c => c.path === '/api/plugins/enable').body, {id:'alpha'});
  assert.ok(buttonFor(rowFor(box, 'alpha'), '关闭'));
});

test('local upload explicitly opts into upgrade, unlocks after failed reads and respects read-only mode', async () => {
  const h = manageHarness();
  const input = h.get('pluginPackageFile');
  const install = h.get('pluginPackageInstall');
  const upgrade = buttonFor(input.parentNode, '升级本地插件');
  input.files = [{name:'tool.zip'}];
  h.setCatalog([], false);
  await h.mgr.load();
  assert.ok(install.disabled && upgrade.disabled && input.disabled);
  h.context.fileToBase64 = async () => { throw new Error('读取文件失败'); };
  upgrade.click();
  assert.equal(h.state.confirmations.length, 0);
  h.setCatalog([]);
  await h.mgr.load();
  upgrade.click();
  await new Promise(setImmediate);
  assert.ok(h.state.toasts.includes('读取文件失败'));
  assert.equal(upgrade.disabled, false);
  h.context.fileToBase64 = async file => file.name === 'tool.zip' ? 'YWJj' : '';
  h.setHandler(path => path === '/api/plugins' ? {catalog:[], local_admin:true} : {id:'tool', version:'2.0'});
  upgrade.click();
  install.click();
  await new Promise(setImmediate);
  assert.match(h.state.confirmations.at(-1), /升级.*tool[.]zip/);
  const uploads = () => h.state.calls.filter(c => c.path === '/api/plugins/install-local');
  assert.equal(uploads().length, 1);
  assert.deepEqual(uploads()[0].body, {archive_base64:'YWJj', confirm:true, upgrade:true});
  install.click();
  await new Promise(setImmediate);
  assert.deepEqual(uploads()[1].body, {archive_base64:'YWJj', confirm:true});
});

test('plugin details and both destructive prompts explain the affected operations', async () => {
  const h = manageHarness();
  const studio = {plugin: 'creative_studio', name: '创作台', operation: '出图'};
  const impacts = [studio, {...studio, capability: 'run.submit'}, {...studio, operation: '重试'},
    ...Array.from({length: 10}, (_, i) => ({plugin: 'tool' + i, operation: '批处理'}))];
  const dependencies = [{provider: 'run', capability: 'run.submit', operation: '出图', available: false},
    {provider: 'previz', operation: '构图', available: true}];
  h.setCatalog([pluginItem({id: 'run', impacts}), pluginItem({id: 'creative_studio', dependencies})]);
  await h.mgr.load();
  const box = h.get('pluginManageBox');
  const run = rowFor(box, 'run');
  h.state.confirmResult = false;
  const before = h.state.calls.length;
  for (const action of ['关闭', '卸载']) {
    buttonFor(run, action).click();
    const message = h.state.confirmations.at(-1);
    assert.match(message, /创作台 \(creative_studio\) · 出图、重试/);
    assert.match(message, /另有 1 个插件/);
    assert.doesNotMatch(message, /tool9/);
  }
  assert.equal(h.state.calls.length, before);
  buttonFor(run, '查看').click();
  const body = h.get('pluginDetailBody');
  assert.match(body.textContent, /停用影响.*tool9/);
  h.get('pluginDetailDialog').close();
  buttonFor(rowFor(box, 'creative_studio'), '查看').click();
  assert.match(body.textContent, /缺少依赖出图 · run \/ run.submit/);
  assert.match(body.textContent, /功能依赖构图 · previz/);
});

test('one catalog refresh supplies both panels and status after a mutation', async () => {
  const h = manageHarness();
  h.setCatalog([pluginItem()]);
  assert.equal(await h.mgr.load(), true);
  const fresh = {catalog: [], plugins: [], panels: [], local_admin: true};
  h.setHandler(path => path === '/api/plugins' ? fresh : {id: 'alpha', enabled: false});
  h.state.calls.length = 0;
  buttonFor(rowFor(h.get('pluginManageBox'), 'alpha'), '关闭').click();
  await new Promise(setImmediate);
  assert.deepEqual(h.state.calls.map(x => x.path), ['/api/plugins/disable', '/api/plugins']);
  assert.equal(h.state.panels, fresh);
  assert.equal(h.state.extras, fresh);
  assert.equal(await h.mgr.reloadCatalog(), true);
  assert.equal(h.state.calls.length, 3);
});

test('plugin management detail dialog, focus, filter, errors and busy lock', async () => {
  const h = manageHarness();
  const alpha = pluginItem({id: 'alpha', name: 'Alpha', description: '', summary: '', homepage: 'https://example.com/a'});
  h.setCatalog([alpha], true);
  await h.mgr.load();
  const box = h.get('pluginManageBox');
  const view = buttonFor(rowFor(box, 'alpha'), '查看');
  assert.equal(view.getAttribute('aria-label'), '查看 Alpha');
  view.click();
  const dialog = h.get('pluginDetailDialog');
  assert.equal(dialog.showModalCalls, 1);
  assert.equal(h.get('pluginDetailTitle').textContent, 'Alpha');
  assert.ok(h.get('pluginDetailBody').textContent.includes('（无简介）'));
  assert.ok(h.get('pluginDetailBody').textContent.includes('https://example.com/a') === false);
  dialog.dispatchEvent('cancel', {});
  assert.equal(dialog.open, false);
  assert.equal(view.focused, true);
  view.isConnected = false;
  view.click();
  dialog.close();
  // filter
  const filter = h.get('pluginManageFilter');
  filter.value = 'zzz';
  filter.oninput();
  assert.ok(box.textContent.includes('没有匹配的插件。'));
  filter.value = '';
  filter.oninput();
  // load error retains rows
  h.setHandler(() => Promise.reject(new Error('offline')));
  await h.mgr.load();
  assert.ok(h.get('pluginManageBox').textContent.includes('读取插件信息失败'));
  assert.ok(rowFor(h.get('pluginManageBox'), 'alpha'));
  assert.ok(h.get('pluginManageBox').textContent.includes('列表可能过期'));
  assert.ok(buttonFor(rowFor(box, 'alpha'), '卸载').disabled);
  // busy prevents double click and disables buttons during POST
  h.setCatalog([alpha, pluginItem({id: 'b', name: 'B'})], true);
  await h.mgr.load();
  let resolvePost;
  h.setHandler((path) => {
    if (path === '/api/plugins/disable') return new Promise(r => { resolvePost = r; });
    return Promise.resolve({catalog: [alpha], local_admin: true});
  });
  const closeBtn = buttonFor(rowFor(h.get('pluginManageBox'), 'alpha'), '关闭');
  closeBtn.click();
  await new Promise(r => setTimeout(r, 0));
  const postCalls = h.state.calls.filter(c => c.path === '/api/plugins/disable').length;
  assert.equal(postCalls, 1);
  const writeLabels = new Set(['关闭', '启用', '卸载', '重试', '重试关闭', '重试加载']);
  const btns = allButtons(h.get('pluginManageBox'));
  assert.ok(btns.filter(b => writeLabels.has(b.textContent)).every(b => b.disabled));
  assert.ok(btns.filter(b => b.textContent === '查看').every(b => !b.disabled));
  const stoppingRow = rowFor(h.get('pluginManageBox'), 'alpha');
  assert.equal(allByClass(stoppingRow, 'pm-badge')[0].textContent, '停止中');
  assert.deepEqual(allButtons(stoppingRow).map(b => b.textContent), ['查看']);
  closeBtn.click();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(h.state.calls.filter(c => c.path === '/api/plugins/disable').length, 1);
  assert.equal(h.get('pluginManageRefresh').disabled, true);
  resolvePost({id: 'alpha', enabled: false, loaded: false});
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
  assert.equal(h.get('pluginManageRefresh').disabled, false);
});

test('plugin management handles close_failed, library links, cancel confirm and dialog fallback', async () => {
  const h = manageHarness();
  const cf = pluginItem({id: 'cf', name: 'CF', close_failed: true, error: '停止插件失败，请重试关闭或重启服务'});
  const dis = pluginItem({id: 'dis', name: 'Dis', status: 'disabled', enabled: false, loaded: false, homepage: 'https://example.com/dis'});
  h.setCatalog([cf, dis], true);
  await h.mgr.load();
  let box = h.get('pluginManageBox');
  const retryClose = buttonFor(rowFor(box, 'cf'), '重试关闭');
  assert.ok(retryClose);
  h.setResponse({id: 'cf', enabled: false, loaded: false});
  retryClose.click();
  await new Promise(r => setTimeout(r, 0));
  assert.ok(h.state.confirmations.at(-1).includes('立即停止加载'));
  assert.equal(h.state.calls.filter(c => c.path === '/api/plugins/disable').length, 1);
  // library link while read-only is still enabled and opens with safeOpen allowExternal
  await h.mgr.load();
  h.state.localAdmin = false;
  h.mgr.render();
  box = h.get('pluginManageBox');
  const disRow = rowFor(box, 'dis');
  const lib = buttonFor(disRow, '插件库');
  assert.equal(lib.disabled, false);
  lib.click();
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.opened.at(-1))), {url: 'https://example.com/dis', opts: {allowExternal: true}});
  // cancel confirmation sends nothing
  h.state.localAdmin = true;
  h.mgr.render();
  box = h.get('pluginManageBox');
  const before = h.state.calls.filter(c => c.path === '/api/plugins/uninstall').length;
  h.state.confirmResult = false;
  buttonFor(rowFor(box, 'dis'), '卸载').click();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(h.state.calls.filter(c => c.path === '/api/plugins/uninstall').length, before);
  // dialog without showModal/close falls back to open attribute and closes via removeAttribute
  const plain = manageHarness();
  plain.setCatalog([pluginItem({id: 'x', name: 'X', homepage: 'https://example.com/x'})], true);
  await plain.mgr.load();
  const dialog = plain.get('pluginDetailDialog');
  dialog.showModal = undefined;
  dialog.close = undefined;
  const view = buttonFor(rowFor(plain.get('pluginManageBox'), 'x'), '查看');
  view.click();
  assert.equal(dialog.attrs.open, '');
  view.click();
  assert.equal(dialog.showModalCalls || 0, 0);
  plain.get('pluginDetailClose').click();
  assert.equal(dialog.attrs.open, undefined);
  assert.equal(view.focused, true);
});

function panelHarness(fetchResponses, opts = {}) {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new El(id));
    return elements.get(id);
  };
  const nav = get('nav');
  const main = get('main');
  const tabGen = new El('tab-gen', 'section');
  tabGen.dataset.tab = 'gen';
  tabGen.classList.add('active');
  const tabBtn = new El('tab-btn', 'button');
  tabBtn.dataset.tab = 'gen';
  tabBtn.classList.add('active');
  const panelHost = get('panelHost');
  const panelFrame = get('panelFrame');
  panelFrame.contentWindow = {location: {replace() {}}};
  const mobile = get('mobilePanels');
  const group = get('panelGroup');
  const settingsCalls = [];
  const winListeners = {};
  const responses = fetchResponses.slice();
  let currentFetch = responses.shift();
  const context = {
    console, Promise, JSON, URL, URLSearchParams, Array, Object, String, Number,
    setTimeout: (...args)=>setTimeout(...args).unref(), clearTimeout,
    location: {href: 'http://127.0.0.1:8196/?tab=gen' + (opts.hash || ''), origin: 'http://127.0.0.1:8196', search: '?tab=gen', hash: opts.hash || ''},
    history: {state: null, pushState() {}, replaceState() {}},
    fetch: () => typeof currentFetch === 'function' ? currentFetch() : Promise.resolve(currentFetch),
    watchQueue() {},
    activateStudioTab() {},
    renderPanelSettings: (panels, localAdmin) => settingsCalls.push({panels, localAdmin}),
    document: {
      readyState: 'complete',
      getElementById: get,
      querySelector(sel) {
        if (sel === 'nav') return nav;
        if (sel === 'main') return main;
        if (sel === 'nav button[data-tab].active') return tabBtn;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'nav button[data-tab]') return [tabBtn];
        if (sel === 'nav button') return [tabBtn];
        if (sel === 'section') return [tabGen];
        if (sel === 'nav button[data-panel]') return nav.children.filter(c => c.dataset && c.dataset.panel);
        if (sel === '#mobilePanels button') return mobile.children;
        if (sel === '#mobilePanels') return mobile.children;
        return [];
      },
      createElement(tag) { return new El('', tag); },
      createElementNS(ns, tag) { return new El('', tag); },
      createTextNode(text) { const n = new El('', '#text'); n.textContent = text; return n; },
      addEventListener() {},
      body: {classList: {add() {}, remove() {}}},
    },
    Element: El,
  };
  context.window = context;
  context.window.addEventListener = (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); };
  context.window.BridgeTheme = {applyFrame() {}};
  vm.createContext(context);
  vm.runInContext(read('panel.js'), context);
  const setFetch = fn => { currentFetch = fn; };
  const dispatchWindow = (type, event = {}) => (winListeners[type] || []).forEach(fn => fn(event));
  return {context, get, nav, main, panelHost, panelFrame, mobile, group, settingsCalls, winListeners, dispatchWindow, setFetch};
}

test('panel.js exposes refresh/ready and refresh keeps old list on failure and clears empty panels', async () => {
  const h = panelHarness([
    {ok: true, json: async () => ({ok: true, data: {panels: [{id: 'alpha', title: 'Alpha', url: '/plugin/alpha/'}], local_admin: true}})},
  ]);
  await new Promise(r => setTimeout(r, 0));
  const api = h.context.window.agentBridgePanels;
  assert.equal(typeof api.refresh, 'function');
  assert.equal(typeof api.ready, 'function');
  assert.equal(api.ready(), true);
  assert.equal(api.list().length, 1);
  assert.equal(api.open('missing'), false);
  assert.equal(h.settingsCalls.at(-1).localAdmin, true);
  // failure keeps list
  h.setFetch({ok: false, json: async () => ({})});
  assert.equal(await api.refresh(), false);
  assert.equal(api.list().length, 1);
  // invalid payload keeps list
  h.setFetch({ok: true, json: async () => ({ok: false, error: {message: 'x'}})});
  assert.equal(await api.refresh(), false);
  assert.equal(api.list().length, 1);
  // empty panels succeeds, removes old status entry and hides panelGroup
  const oldEntry = h.get('panelEntryBox');
  const card = h.get('card');
  h.get('pluginBox').appendChild(card);
  card.appendChild(oldEntry);
  h.setFetch({ok: true, json: async () => ({ok: true, data: {panels: [], local_admin: false}})});
  assert.equal(await api.refresh(), true);
  assert.equal(api.list().length, 0);
  assert.equal(h.get('panelEntryBox'), oldEntry);
  assert.equal(oldEntry.removed, true);
  assert.equal(h.get('panelGroup').hidden, true);
  assert.equal(h.settingsCalls.at(-1).localAdmin, false);
});

test('a catalog snapshot keeps panel validation and wins over a delayed fetch', async () => {
  let resolveBoot, fetches = 0;
  const h = panelHarness([() => {
    fetches++;
    return new Promise(done => { resolveBoot = done; });
  }]);
  const api = h.context.agentBridgePanels;
  const item = {id: 'alpha', title: 'Alpha', url: '/plugin/alpha/'};
  const panels = [item, item, {id: 'other', url: '/plugin/alpha/'}];
  assert.equal(await api.refresh({panels, local_admin: false}), true);
  resolveBoot({ok: true, json: async () => ({panels: [], local_admin: true})});
  await new Promise(setImmediate);
  assert.equal(fetches, 1);
  assert.deepEqual(Array.from(api.list(), p => p.id), ['alpha']);
  assert.equal(h.settingsCalls.at(-1).localAdmin, false);
  h.setFetch({ok: true, json: async () => ({panels: [], local_admin: true})});
  assert.equal(await api.refresh({panels: 'broken'}), true);
  assert.equal(h.settingsCalls.at(-1).localAdmin, true);
  assert.equal(api.list().length, 0);
});

test('panel.js rejects bad payloads, parents plugins fallback, prefers empty panels, and handles deep link/current removal', async () => {
  for (const response of [
    Promise.reject(new Error('offline')),
    {ok: true, json: async () => ({ok: false, error: {message: 'x'}})},
    {ok: true, json: async () => []},
    {ok: true, json: async () => ({ok: true, data: {plugins: 'bad'}})},
  ]) {
    const h = panelHarness([response]);
    await new Promise(r => setTimeout(r, 0));
    const api = h.context.window.agentBridgePanels;
    assert.equal(api.ready(), false);
    assert.equal(api.list().length, 0);
  }
  const onlyPlugins = panelHarness([{ok: true, json: async () => ({
    plugins: [{panels: [{id: 'beta', title: 'Beta', url: '/plugin/beta/'}]}], local_admin: false,
  })}]);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(onlyPlugins.context.window.agentBridgePanels.ready(), true);
  assert.deepEqual(Array.from(onlyPlugins.context.window.agentBridgePanels.list().map(p => p.id)), ['beta']);
  const emptyWins = panelHarness([{ok: true, json: async () => ({
    panels: [], plugins: [{panels: [{id: 'beta', title: 'Beta', url: '/plugin/beta/'}]}],
  })}]);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(emptyWins.context.window.agentBridgePanels.list().length, 0);
  const deep = panelHarness([{ok: true, json: async () => ({ok: true, data: {
    panels: [{id: 'alpha', title: 'Alpha', url: '/plugin/alpha/'}], local_admin: true,
  }})}], {hash: '#panel=alpha'});
  await new Promise(r => setTimeout(r, 0));
  const api = deep.context.window.agentBridgePanels;
  assert.equal(api.current(), 'alpha');
  assert.equal(deep.panelHost.hidden, false);
  deep.setFetch({ok: true, json: async () => ({ok: true, data: {panels: [], local_admin: true}})});
  assert.equal(await api.refresh(), true);
  assert.equal(api.current(), '');
  assert.equal(deep.panelHost.hidden, true);
  // status card button has contextual accessible name and old element without remove() is cleaned via parentNode
  const card = deep.get('card');
  const legacy = {parentNode: card}; card.children = [legacy];
  card.removeChild = function (node) { this.children = this.children.filter(x => x !== node); node.removed = true; };
  deep.context.document.getElementById = id => id === 'panelEntryBox' ? legacy : deep.get(id);
  deep.setFetch({ok: true, json: async () => ({ok: true, data: {panels: [{id: 'alpha', title: 'Alpha', url: '/plugin/alpha/'}]}})});
  await api.refresh();
  assert.ok(deep.nav.children.some(c => c.attrs && c.attrs['data-panel'] === 'alpha'));
  assert.equal(legacy.removed, true);
  deep.setFetch({ok: true, json: async () => ({ok: true, data: {panels: []}})});
  await api.refresh();
  assert.equal(legacy.removed, true);
});

test('navigation keeps edited local panels mounted and evicts removed plugins', async () => {
  const panels = ['one','two'].map(id => ({id, title:id, url:'/plugin/' + id + '/'}));
  const h = panelHarness([{ok:true, json:async () => ({panels, local_admin:true})}]);
  await new Promise(setImmediate);
  const api = h.context.agentBridgePanels, first = h.panelFrame;
  h.context.requestAnimationFrame = fn => fn();
  h.context.queueMicrotask = queueMicrotask;
  first.cloneNode = () => {
    const frame = new El('', 'iframe');
    frame.contentWindow = {location:{replace(){}}};
    return frame;
  };
  function loaded(frame, id) {
    const doc = new El();
    doc.URL = h.context.location.origin + '/plugin/' + id + '/';
    doc.documentElement = {getBoundingClientRect(){}, removeAttribute(){}};
    doc.querySelectorAll = () => [{sheet:{}}, {sheet:{}}];
    frame.contentDocument = doc;
    frame.dispatchEvent('load');
    return new Promise(setImmediate);
  }
  api.open('one');
  await loaded(first, 'one');
  first.contentDocument.dispatchEvent('input');
  const draft = first.contentDocument;
  api.openTab('gen');
  api.open('two');
  assert.equal(first.hidden, true);
  const second = h.panelHost.children.at(-1);
  await loaded(second, 'two');
  api.open('one');
  assert.equal(first.hidden, false);
  assert.equal(first.contentDocument, draft);
  assert.equal(second.removed, true);
  api.open('two');
  await api.refresh({panels:panels.slice(1), local_admin:true});
  assert.equal(first.removed, true);
  const active = h.panelHost.children.at(-1);
  await api.refresh({panels, local_admin:false});
  assert.equal(active.dataset.panelUrl, undefined);
  assert.equal(api.current(), '');
});

test('panel only reveals a current, styled document and recovers after stylesheet failure', async () => {
  const panels=['one','two'].map(id=>({id,title:id,url:'/plugin/'+id+'/'}));
  const h=panelHarness([{ok:true,json:async()=>({panels})}]);
  await new Promise(setImmediate);
  const api=h.context.agentBridgePanels, frame=h.panelFrame, host=h.panelHost;
  const paint=[];
  h.context.requestAnimationFrame=fn=>paint.push(fn);
  function load(id) {
    const links=[new El('brand'),new El('panel')];
    frame.contentDocument={
      URL:h.context.location.origin+'/plugin/'+id+'/',
      querySelectorAll:()=>links,documentElement:{getBoundingClientRect(){},removeAttribute(){}}
    };
    frame.dispatchEvent('load');
    return links;
  }
  const busy=()=>host.getAttribute('aria-busy');
  api.open('one');
  const old=load('one');
  old[0].dispatchEvent('load');
  await new Promise(setImmediate);
  assert.equal(busy(),'true'); assert.equal(paint.length,0);
  api.open('two');
  const fresh=load('two');
  old[1].dispatchEvent('load');
  await new Promise(setImmediate);
  assert.equal(paint.length,0);
  fresh[0].dispatchEvent('load');fresh[1].dispatchEvent('load');
  await new Promise(setImmediate);
  paint.shift()();assert.equal(busy(),'true');
  paint.shift()();assert.equal(busy(),'false');
  api.openTab('gen');api.open('two');
  assert.equal(busy(),'false');
  api.open('one');
  load('one')[0].dispatchEvent('error');
  await new Promise(setImmediate);
  assert.equal(host.classList.contains('panel-failed'),true);
  h.get('panelRetry').click();
  assert.equal(busy(),'true');
  assert.equal(host.classList.contains('panel-failed'),false);
});

test('panel discovery uses catalog availability, generic metadata and local-admin authorization', async () => {
  const h = panelHarness([{ok:true, json:async()=>({ok:true, data:{panels:[], local_admin:false, resource_load:false}})}]);
  await new Promise(setImmediate);
  const api = h.context.agentBridgePanels;
  const directories = [], resources = [];
  h.context.BridgeDirectory = (panels, active, admin) => {
    directories.push(JSON.parse(JSON.stringify({panels,active,admin})));
  };
  h.context.MediaShelf = {resourceLoad: value => resources.push(value)};
  const loaded = (id, extra = {}) => ({
    id, name:id + ' plugin', summary:id + ' summary', status:'loaded',
    enabled:true, loaded:true, compatible:true, lifecycle:'loaded', ...extra,
  });
  const catalog = [
    loaded('alpha', {optional:true, official:false, lifecycle:'running'}),
    {...loaded('proc'), execution:'process', lifecycle:undefined, optional:true, official:true},
    loaded('off', {status:'disabled', enabled:false, loaded:false}),
    loaded('fault', {fault:{stage:'init', code:'boom'}}),
    loaded('worker', {worker:{disabled:true}}),
    loaded('stale', {status:'disabled'}),
    loaded('version', {compatible:false}),
    loaded('stopping', {lifecycle:'stopping'}),
    loaded('hiddenitem', {hidden:true}),
    loaded('removed', {status:'removed'}),
    loaded('panelhidden'),
  ];
  const panels = [
    {id:'alpha', title:'Alpha', url:'/plugin/alpha/', order:5, keywords:'铸造'},
    {id:'alpha', title:'Duplicate Alpha', url:'/plugin/alpha/', order:0},
    {id:'alpha.extra', plugin_id:'alpha', title:'Alpha Extra', url:'/plugin/alpha.extra/', order:1, local_admin_only:true},
    {id:'proc', title:'Process', url:'/plugin/proc/', order:3},
    {id:'manual', title:'Manual', url:'/plugin/manual/', order:2, local_admin_only:true, keywords:'诊断'},
    {id:'invalidflag', title:'String Flag', url:'/plugin/invalidflag/', order:4, local_admin_only:'true'},
    {id:'foreign', plugin_id:'alpha', title:'Foreign', url:'/plugin/foreign/', order:6},
    {id:'panelhidden', hidden:true, title:'Hidden Panel', url:'/plugin/panelhidden/'},
    ...catalog.filter(item => ['off','fault','worker','stale','version','stopping','hiddenitem','removed'].includes(item.id))
      .map(item => ({id:item.id, title:item.id, url:'/plugin/' + item.id + '/'})),
  ];
  const snapshot = {catalog, panels, local_admin:false, resource_load:true};
  assert.equal(await api.refresh(snapshot), true);
  let current = directories.at(-1);
  assert.equal(current.admin, false);
  assert.deepEqual(current.panels.map(item => item.id), ['invalidflag','alpha']);
  assert.equal(resources.at(-1), false);

  snapshot.local_admin = true;
  assert.equal(await api.refresh(snapshot), true);
  current = directories.at(-1);
  assert.equal(current.admin, true);
  assert.deepEqual(current.panels.map(item => item.id), ['alpha.extra','manual','proc','invalidflag','alpha']);
  const byId = id => current.panels.find(item => item.id === id);
  assert.deepEqual(
    [byId('alpha').optional, byId('alpha').official, byId('alpha').local_admin_only, byId('alpha').keywords],
    [true, false, false, 'alpha plugin alpha summary 铸造']);
  assert.deepEqual([byId('alpha.extra').optional, byId('alpha.extra').official, byId('alpha.extra').local_admin_only],
    [true, false, true]);
  assert.deepEqual([byId('proc').optional, byId('proc').official, byId('proc').local_admin_only], [true, true, true]);
  assert.deepEqual([byId('manual').optional, byId('manual').official, byId('manual').local_admin_only],
    [false, undefined, true]);
  assert.equal(byId('invalidflag').local_admin_only, false);
  assert.equal(resources.at(-1), true);

  snapshot.resource_load = 'true';
  assert.equal(await api.refresh(snapshot), true);
  assert.equal(resources.at(-1), false);
  snapshot.resource_load = 1;
  assert.equal(await api.refresh(snapshot), true);
  assert.equal(resources.at(-1), false);
  snapshot.resource_load = true;
  assert.equal(await api.refresh(snapshot), true);
  assert.equal(resources.at(-1), true);
});

test('panel catalog snapshots attach owners, expose only loaded headless services and sync status lights', async () => {
  const h = panelHarness([{ok:true, json:async()=>({ok:true, data:{panels:[], plugins:[], catalog:[], local_admin:true}})}]);
  await new Promise(setImmediate);
  const api = h.context.agentBridgePanels;
  const directories = [], synced = [];
  h.context.BridgeDirectory = (panels, active, admin, services) => {
    directories.push(JSON.parse(JSON.stringify({panels, active, admin, services})));
  };
  h.context.StudioUI = {pluginStatus:{sync:catalog => synced.push(JSON.parse(JSON.stringify(catalog)))}};
  const loaded = (id, extra = {}) => ({
    id, name:id + ' plugin', summary:id + ' summary', status:'loaded',
    enabled:true, loaded:true, compatible:true, lifecycle:'running', panels:[], ...extra,
  });
  const catalog = [
    loaded('alpha', {panels:[{id:'alpha'}, {id:'alpha.extra'}]}),
    loaded('proc', {execution:'process', panels:[{id:'proc'}]}),
    loaded('private', {local_admin_only:true, panels:[{id:'private'}]}),
    loaded('beta_svc'),
    loaded('private_svc', {local_admin_only:true}),
    loaded('stopping_svc', {lifecycle:'stopping'}),
    loaded('fault_svc', {fault:{stage:'init', code:'boom'}}),
    loaded('disabled_svc', {status:'disabled', enabled:false, loaded:false}),
    loaded('removed_svc', {status:'removed', loaded:false}),
  ];
  const panels = [
    {id:'alpha', title:'Alpha', url:'/plugin/alpha/', order:4},
    {id:'alpha.extra', plugin_id:'alpha', title:'Alpha Extra', url:'/plugin/alpha.extra/', order:1},
    {id:'alpha', title:'Duplicate Alpha', url:'/plugin/alpha/', order:0},
    {id:'proc', title:'Proc', url:'/plugin/proc/', order:2},
    {id:'private', title:'Private', url:'/plugin/private/', order:3},
  ];
  const snapshot = {panels, plugins:[], catalog, local_admin:true, resource_load:false};
  assert.equal(await api.refresh(snapshot), true);
  let current = directories.at(-1);
  assert.equal(current.admin, true);
  assert.deepEqual(current.panels.map(item => item.id), ['alpha.extra', 'proc', 'private', 'alpha']);
  const owner = id => current.panels.find(item => item.id === id).plugin_id;
  assert.equal(owner('alpha'), 'alpha');
  assert.equal(owner('alpha.extra'), 'alpha');
  assert.equal(owner('proc'), 'proc');
  assert.equal(owner('private'), 'private');
  assert.deepEqual(current.services, [{id:'beta_svc', title:'beta_svc plugin'}, {id:'private_svc', title:'private_svc plugin'}]);
  assert.deepEqual(synced.at(-1), catalog);

  snapshot.local_admin = false;
  assert.equal(await api.refresh(snapshot), true);
  current = directories.at(-1);
  assert.equal(current.admin, false);
  assert.deepEqual(current.panels.map(item => item.id), ['alpha.extra', 'alpha']);
  assert.deepEqual(current.services, [{id:'beta_svc', title:'beta_svc plugin'}]);
  assert.deepEqual(synced.at(-1), catalog, 'status lights receive the unfiltered catalog before role-based rendering');
});

test('catalog snapshots drive the boolean MediaShelf switch and late boot responses cannot overwrite them', async () => {
  let resolveBoot;
  const boot = new Promise(resolve => { resolveBoot = resolve; });
  const h = panelHarness([() => boot]);
  const api = h.context.agentBridgePanels;
  const resources = [];
  h.context.MediaShelf = {resourceLoad:value => resources.push(value)};
  assert.equal(await api.refresh({panels:[], local_admin:true, resource_load:true}), true);
  assert.deepEqual(resources, [true]);
  assert.equal(await api.refresh({panels:[], local_admin:true, resource_load:'true'}), true);
  assert.deepEqual(resources, [true,false]);
  assert.equal(await api.refresh({panels:[], local_admin:false, resource_load:true}), true);
  assert.deepEqual(resources, [true,false,false]);
  assert.equal(await api.refresh({panels:[], local_admin:true, resource_load:1}), true);
  assert.deepEqual(resources, [true,false,false,false]);
  resolveBoot({ok:true, json:async()=>({ok:true, data:{panels:[], local_admin:true, resource_load:true}})});
  await new Promise(setImmediate);
  assert.deepEqual(resources, [true,false,false,false]);
  h.setFetch({ok:false, json:async()=>({})});
  assert.equal(await api.refresh(), false);
  assert.deepEqual(resources, [true,false,false,false]);
  h.setFetch({ok:true, json:async()=>({ok:true, data:{panels:[], local_admin:true, resource_load:true}})});
  assert.equal(await api.refresh(), true);
  assert.deepEqual(resources, [true,false,false,false,true]);
});

test('authorized current panel messages request a host resource-load refresh and reject stale senders', async () => {
  const origin = 'http://127.0.0.1:8196';
  const panels = [{id:'alpha', title:'Alpha', url:'/plugin/alpha/'}];
  const h = panelHarness([{ok:true, json:async()=>({ok:true, data:{panels, local_admin:true, resource_load:true}})}]);
  await new Promise(setImmediate);
  const api = h.context.agentBridgePanels;
  let refreshes = 0;
  h.context.MediaShelf = {refreshResourceLoad:() => { refreshes += 1; }};
  h.context.requestAnimationFrame = fn => { fn(); return 1; };
  h.context.queueMicrotask = queueMicrotask;
  h.panelFrame.cloneNode = () => {
    const frame = new El('panelFrame', 'iframe');
    frame.contentWindow = {location:{replace(){}}};
    return frame;
  };
  h.get('instanceSel').value = 'local';
  assert.equal(api.open('alpha'), true);
  const frame = h.panelFrame;
  const panelDocument = new El('', 'document');
  panelDocument.URL = origin + '/plugin/alpha/';
  frame.contentDocument = panelDocument;
  const send = (overrides = {}) => h.dispatchWindow('message', {
    origin: overrides.origin === undefined ? origin : overrides.origin,
    source: overrides.source === undefined ? frame.contentWindow : overrides.source,
    data: overrides.data === undefined ? {
      type:'mimi:resourceload', detail:{instance:'local', active:true},
    } : overrides.data,
  });
  send();
  send({data:{type:'mimi:resourceload', detail:{instance:'local', active:false}}});
  assert.equal(refreshes, 2);
  for (const event of [
    {origin:'http://127.0.0.1:9999'},
    {source:{}},
    {data:{type:'other', detail:{instance:'local', active:true}}},
    {data:{type:'mimi:resourceload', detail:{instance:'other', active:true}}},
    {data:{type:'mimi:resourceload', detail:{instance:'local', active:'true'}}},
    {data:{type:'mimi:resourceload', detail:{instance:'local'}}},
  ]) send(event);
  assert.equal(refreshes, 2);
  panelDocument.URL = origin + '/plugin/other/';
  send();
  assert.equal(refreshes, 2);
  panelDocument.URL = origin + '/plugin/alpha/';
  assert.equal(await api.refresh({panels, local_admin:true, resource_load:true}), true);
  send();
  assert.equal(refreshes, 3);
  assert.equal(await api.refresh({panels:[], local_admin:false, resource_load:false}), true);
  send();
  assert.equal(refreshes, 3);
});

test('plugin management maps shared lifecycle states, worker activity and reason codes consistently', async () => {
  const cases = [
    {name:'running metadata is idle-ready', item:{lifecycle:'running'}, label:'已加载',
      actions:['查看','重载','关闭','卸载'], attention:false},
    {name:'active worker runs', item:{lifecycle:'running', worker:{active:2}}, label:'运行中',
      actions:['查看','重载','关闭','卸载'], attention:false},
    {name:'loaded with active worker', item:{lifecycle:'loaded', worker:{active:1}}, label:'运行中',
      actions:['查看','重载','关闭','卸载'], attention:false},
    {name:'loaded without activity', item:{lifecycle:'loaded'}, label:'已加载',
      actions:['查看','重载','关闭','卸载'], attention:false},
    {name:'disabled', item:{status:'disabled', enabled:false, loaded:false, lifecycle:'disabled'}, label:'已禁用',
      actions:['查看','启用','卸载'], attention:false},
    {name:'stopping', item:{lifecycle:'stopping'}, label:'停止中',
      actions:['查看'], attention:false},
    {name:'removed', item:{status:'removed', enabled:false, loaded:false, lifecycle:'removed', can_restore:true},
      label:'已卸载', actions:['查看','装回'], attention:false},
    {name:'faulted', item:{status:'disabled', enabled:false, loaded:false, lifecycle:'faulted'}, label:'故障',
      actions:['查看','重试','卸载'], attention:true},
    {name:'worker reason', item:{status:'disabled', enabled:false, loaded:false, reason:'worker', worker:{disabled:true}},
      label:'已隔离', actions:['查看','重试','卸载'], attention:true, text:'插件进程异常'},
    {name:'version reason', item:{status:'disabled', enabled:false, loaded:false, reason:'version', compatible:false},
      label:'不兼容', actions:['查看','卸载'], attention:true, text:'兼容的版本'},
    {name:'manifest reason', item:{status:'disabled', enabled:false, loaded:false, reason:'manifest'},
      label:'包被拒', actions:['查看','卸载'], attention:true, text:'核对插件包'},
    {name:'dependency reason', item:{status:'disabled', enabled:false, loaded:false, reason:'dependency'},
      label:'依赖阻塞', actions:['查看','重试','卸载'], attention:true, text:'请先恢复必需依赖'},
    {name:'service reason', item:{status:'disabled', enabled:false, loaded:false, reason:'service'},
      label:'等待服务', actions:['查看','重试','卸载'], attention:true, text:'服务尚未就绪'},
    {name:'waiting lifecycle', item:{status:'disabled', enabled:false, loaded:false, lifecycle:'waiting'},
      label:'等待服务', actions:['查看','重试','卸载'], attention:true},
    {name:'blocked lifecycle', item:{status:'disabled', enabled:false, loaded:false, lifecycle:'blocked'},
      label:'依赖阻塞', actions:['查看','重试','卸载'], attention:true},
    {name:'rejected lifecycle', item:{status:'disabled', enabled:false, loaded:false, lifecycle:'rejected'},
      label:'包被拒', actions:['查看','卸载'], attention:true},
    {name:'incompatible lifecycle', item:{status:'disabled', enabled:false, loaded:false, lifecycle:'incompatible'},
      label:'不兼容', actions:['查看','卸载'], attention:true},
    {name:'fallback', item:{fallback:true, error:'旧版本已接管'}, label:'旧版运行中（重载失败）',
      actions:['查看','重试加载','卸载'], attention:true, text:'旧版本已接管'},
    {name:'close failed', item:{close_failed:true, error:'停止失败'}, label:'停止失败',
      actions:['查看','重试关闭','卸载'], attention:true, text:'停止失败'},
    {name:'loaded declarative settings', item:{lifecycle:'loaded', settings_count:2}, label:'已加载',
      actions:['查看','设置','重载','关闭','卸载'], attention:false},
    {name:'disabled hides settings', item:{status:'disabled', loaded:false, enabled:false, lifecycle:'disabled', settings_count:2},
      label:'已禁用', actions:['查看','启用','卸载'], attention:false},
  ];
  const h = manageHarness();
  for (const entry of cases) {
    usePluginData(h, [pluginItem({id:'alpha', name:'Alpha', ...entry.item})]);
    assert.equal(await h.mgr.load(), true, entry.name);
    await new Promise(setImmediate);
    const box = h.get('pluginManageBox');
    const view = entry.item.status === 'removed' ? '已卸载（1）' : '已安装（1）';
    assert.ok(buttonFor(box, view), entry.name);
    buttonFor(box, view).click();
    const row = rowFor(box, 'alpha');
    assert.ok(row, entry.name);
    assert.equal(allByClass(row, 'pm-badge')[0].textContent, entry.label, entry.name);
    assert.deepEqual(allButtons(row).map(button => button.textContent), entry.actions, entry.name);
    assert.equal(allByClass(row, 'plugin-manage-error').length > 0, entry.attention, entry.name);
    if (entry.text) assert.ok(row.textContent.includes(entry.text), entry.name);
  }
});

test('plugin status and reasons are searchable, and dependency attention distinguishes optional services', async () => {
  const optional = pluginItem({
    id:'optional', name:'Optional', lifecycle:'loaded',
    dependencies:[{provider:'svc', capability:'ui', version:'1', available:false, required:false}],
  });
  const required = pluginItem({
    id:'required', name:'Required', lifecycle:'waiting',
    dependencies:[{provider:'core', capability:'db', available:false, required:true}],
  });
  const h = manageHarness();
  usePluginData(h, [optional, required]);
  assert.equal(await h.mgr.load(), true);
  await new Promise(setImmediate);
  const box = h.get('pluginManageBox');
  const optionalRow = rowFor(box, 'optional');
  const requiredRow = rowFor(box, 'required');
  assert.match(optionalRow.textContent, /可选服务不可用 · svc \/ ui \/ 1/);
  assert.equal(allByClass(optionalRow, 'plugin-manage-error').length, 0);
  assert.match(requiredRow.textContent, /缺少必需服务 · core \/ db/);
  assert.ok(allByClass(requiredRow, 'plugin-manage-error').length > 0);
  assert.equal(h.get('pluginManageHint').textContent, '已加载 1 · 已禁用 0 · 加载失败 1');
  assert.ok(buttonFor(box, '诊断（1）'));

  const filter = h.get('pluginManageFilter');
  filter.value = '等待服务';
  filter.oninput();
  assert.equal(rowFor(box, 'optional'), undefined);
  assert.ok(rowFor(box, 'required'));
  filter.value = '可选服务不可用';
  filter.oninput();
  assert.ok(rowFor(box, 'optional'));
  assert.equal(rowFor(box, 'required'), undefined);
  filter.value = '';
  filter.oninput();
  buttonFor(box, '诊断（1）').click();
  assert.equal(rowFor(box, 'optional'), undefined);
  assert.ok(rowFor(box, 'required'));
});

test('loaded declarative settings button focuses the matching authorized settings entry', async () => {
  const h = manageHarness();
  const settings = [{
    id:'alpha', name:'Alpha', values:{enabled:true, note:'初始'},
    schema:[
      {id:'enabled', label:'启用', type:'boolean'},
      {id:'note', label:'备注', type:'text'},
    ],
  }];
  usePluginData(h, [pluginItem({id:'alpha', name:'Alpha', status:'loaded', loaded:true, settings_count:2})], settings);
  assert.equal(await h.mgr.load(), true);
  await new Promise(setImmediate);
  const box = h.get('pluginManageBox');
  const entry = h.get('pluginSettingsBox').children.find(row => row.dataset.pluginId === 'alpha');
  assert.ok(entry);
  assert.equal(entry.focused, undefined);
  buttonFor(rowFor(box, 'alpha'), '设置').click();
  await new Promise(setImmediate);
  assert.equal(entry.focused, true);
  assert.equal(h.state.toasts.some(text => text.includes('设置暂不可用')), false);
});

test('plugin management renders shared status lights in rows and detail, including transient stop and recovery', async () => {
  const h = manageHarness({withStudio:true});
  const ready = pluginItem({id:'alpha', name:'Alpha', lifecycle:'loaded'});
  const busy = pluginItem({id:'busy', name:'Busy', lifecycle:'running', worker:{active:2}});
  const off = pluginItem({id:'off', name:'Off', status:'disabled', enabled:false, loaded:false, lifecycle:'disabled'});
  h.setCatalog([ready, busy, off], true);
  assert.equal(await h.mgr.load(), true);
  const box = h.get('pluginManageBox');
  const lightFor = id => allByClass(rowFor(box, id), 'sui-light')[0];
  for (const [id, text, tone] of [['alpha','已加载','ready'],['busy','运行中','active'],['off','已禁用','off']]) {
    const light = lightFor(id);
    assert.ok(light, id);
    assert.equal(light.textContent, text, id);
    assert.equal(light.title, text, id);
    assert.equal(light.dataset.pluginId, undefined);
    assert.equal(light.dataset.pluginLight, id);
    assert.equal(light.dataset.tone, tone, id);
    assert.equal(light.attrs.role, 'status', id);
    assert.equal(light.attrs['aria-label'], text, id);
  }
  assert.equal(allByClass(box, 'pm-badge').length, 0, 'canonical status span replaces the old badge');

  buttonFor(rowFor(box, 'busy'), '查看').click();
  const detailLight = allByClass(h.get('pluginDetailBody'), 'sui-light')[0];
  assert.equal(detailLight.dataset.pluginLight, 'busy');
  assert.equal(detailLight.textContent, '运行中');
  assert.equal(detailLight.title, '运行中');
  h.get('pluginDetailDialog').close();

  const fresh = {...ready};
  let rejectDisable;
  h.setHandler(path => {
    if (path === '/api/plugins/disable') {
      return new Promise((_, reject) => { rejectDisable = reject; });
    }
    if (path === '/api/plugins') return Promise.resolve({catalog:[fresh, busy, off], local_admin:true, panels:[]});
    if (path === '/api/plugin-settings') return Promise.resolve({plugins:[]});
    return Promise.resolve({});
  });
  buttonFor(rowFor(box, 'alpha'), '关闭').click();
  await new Promise(setImmediate);
  assert.equal(rejectDisable instanceof Function, true);
  assert.equal(lightFor('alpha').textContent, '停止中');
  assert.equal(lightFor('alpha').dataset.tone, 'wait');
  assert.equal(lightFor('alpha').attrs['aria-label'], '停止中');
  rejectDisable(new Error('模拟断线'));
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(lightFor('alpha').textContent, '已加载');
  assert.equal(lightFor('alpha').dataset.tone, 'ready');
  assert.ok(h.state.calls.some(call => call.path === '/api/plugins/disable'));
  assert.equal(h.state.calls.some(call => call.path.includes('/api/tasks')), false);
  assert.equal(h.context.window.StudioUI.pluginStatus.ticket().epoch > 0, true);
});
