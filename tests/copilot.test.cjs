'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

const root = join(__dirname, '..');
const source = name => readFileSync(join(root, 'web', 'static', name), 'utf8');
const preferencesSource = source('copilot-preferences.js');
const contextSource = source('copilot-context.js');
const copilotSource = source('copilot.js');
const gridSource = source('workbench-grid.js');

let moduleSerial = 0;
const asModule = code => import('data:text/javascript;base64,' +
  Buffer.from(code + '\n// instance ' + (++moduleSerial)).toString('base64'));
const plain = value => JSON.parse(JSON.stringify(value));
const settle = async (count = 4) => {
  for (let index = 0; index < count; index++) await new Promise(resolve => setImmediate(resolve));
};

class MemoryStorage {
  constructor(initial = {}) { this.rows = new Map(Object.entries(initial)); }
  getItem(key) { return this.rows.has(key) ? this.rows.get(key) : null; }
  setItem(key, value) { this.rows.set(key, String(value)); }
  removeItem(key) { this.rows.delete(key); }
}

class RefusingStorage {
  getItem() { throw new DOMException('blocked', 'QuotaExceededError'); }
  setItem() { throw new DOMException('blocked', 'QuotaExceededError'); }
  removeItem() { throw new DOMException('blocked', 'QuotaExceededError'); }
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.textContent = '';
    this.type = '';
    this.checked = false;
    this.className = '';
    this.title = '';
    this.hidden = false;
    this.disabled = false;
    this.dataset = {};
  }
  append(...items) {
    for (const item of items) {
      if (item && typeof item === 'object') {
        if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(child => child !== item);
        item.parentNode = this;
      }
      this.children.push(item);
    }
  }
  replaceChildren(...items) {
    for (const child of this.children) if (child && child.parentNode === this) child.parentNode = null;
    this.children = [];
    this.append(...items);
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
  setAttribute(name, value) { this[name] = String(value); }
}

const fakeDocument = {
  createElement: tag => new FakeNode(tag),
};

function descendants(node) {
  return [node, ...(node.children || []).flatMap(child =>
    child && typeof child === 'object' ? descendants(child) : [])];
}

function textOf(node) {
  if (typeof node === 'string') return node;
  return (node.textContent || '') + (node.children || []).map(textOf).join('');
}

function findButton(host, label) {
  return descendants(host).find(node => node.tagName === 'BUTTON' && textOf(node).trim() === label);
}

function gridWindow(storage) {
  const listeners = new Map();
  const windowObject = {
    localStorage: storage,
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(callback);
    },
  };
  vm.runInNewContext(gridSource, {window: windowObject, console}, {filename: 'workbench-grid.js'});
  return {windowObject, listeners};
}

async function loadPreferences(windowObject, tag) {
  globalThis.window = windowObject;
  globalThis.document = fakeDocument;
  return asModule(preferencesSource + '\n// ' + tag);
}

const preferenceKey = id => JSON.stringify(['mimi', 'assistant-preferences', 1, id]);
const storedPreferences = (storage, id) => JSON.parse(storage.getItem(preferenceKey(id)));

async function enablePreferences(prefs, host, id) {
  const detach = prefs.settings(host, id, () => {});
  const toggle = descendants(host).find(node => node.tagName === 'INPUT' && node.type === 'checkbox');
  assert.ok(toggle);
  toggle.checked = true;
  toggle.onchange();
  return detach;
}

test('assistant preferences start opt-in, rank by frequency and recency, and cap at 24', async () => {
  const storage = new MemoryStorage();
  const prefs = await loadPreferences(gridWindow(storage).windowObject, 'rank');
  assert.deepEqual(prefs.preferences('instance-a'), []);
  prefs.learn('instance-a', [['画风', '未开启不记录']]);
  assert.equal(storage.getItem(preferenceKey('instance-a')), null);

  const host = new FakeNode('div');
  const detach = await enablePreferences(prefs, host, 'instance-a');
  assert.equal(storedPreferences(storage, 'instance-a').enabled, true);
  const realNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    prefs.learn('instance-a', [['画风', 'A'], ['画幅', '1024 × 1024'],
      ['采样器', 'euler'], ['步数', '20'], ['批量', '1 张']]);
    now = 2000;
    prefs.learn('instance-a', [['画风', 'A'], ['采样器', 'dpmpp']]);
    now = 3000;
    prefs.learn('instance-a', [['画风', 'B'], ['画幅', '1024 × 1024'], ['采样器', 'dpmpp']]);
    now = 4000;
    prefs.learn('instance-a', [['画风', 'C'], ['步数', '20']]);
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual(prefs.preferences('instance-a'), [
    '画风 · A', '画幅 · 1024 × 1024', '采样器 · dpmpp', '步数 · 20', '批量 · 1 张']);
  assert.deepEqual(prefs.preferences('instance-b'), []);
  assert.equal(storage.getItem(preferenceKey('instance-b')), null);

  for (let index = 0; index < 30; index++) {
    prefs.learn('instance-a', [['画风', '值' + index]]);
  }
  const capped = storedPreferences(storage, 'instance-a').rows;
  assert.equal(capped.length, 24);
  assert.ok(capped.some(row => row.kind === '画风' && row.value === 'A' && row.count === 2));
  detach();
});

test('assistant preferences support correction, deletion, clear confirmation and restart', async () => {
  const storage = new MemoryStorage();
  const firstWindow = gridWindow(storage);
  const prefs = await loadPreferences(firstWindow.windowObject, 'edit-1');
  const host = new FakeNode('div');
  const detach = await enablePreferences(prefs, host, 'instance-a');
  const realNow = Date.now;
  let now = 10;
  Date.now = () => now;
  try {
    prefs.learn('instance-a', [['画风', 'A'], ['画风', 'A'], ['画风', 'B']]);
    now = 20;
    prefs.learn('instance-a', [['画风', 'A'], ['画风', 'B']]);
  } finally {
    Date.now = realNow;
  }

  const rowA = () => descendants(host).find(node => node.tagName === 'DIV' &&
    node.className === 'copilot-row' && textOf(node).includes('画风 · A（3 次）'));
  assert.ok(rowA());
  globalThis.prompt = () => '修正后的画风 A';
  findButton(rowA(), '纠正').onclick();
  assert.equal(storedPreferences(storage, 'instance-a').rows
    .find(row => row.value === 'A').label, '修正后的画风 A');
  assert.ok(prefs.preferences('instance-a').includes('画风 · 修正后的画风 A'));
  prefs.learn('instance-a', [['画风', 'A']]);
  const corrected = storedPreferences(storage, 'instance-a').rows.filter(row => row.value === 'A');
  assert.equal(corrected.length, 1);
  assert.equal(corrected[0].label, '修正后的画风 A');
  assert.equal(corrected[0].count, 4);

  const toasts = [];
  globalThis.toast = message => toasts.push(message);
  globalThis.prompt = () => 'x'.repeat(101);
  const currentRowA = () => descendants(host).find(node => node.tagName === 'DIV' &&
    node.className === 'copilot-row' && textOf(node).includes('画风 · 修正后的画风 A'));
  assert.ok(currentRowA());
  findButton(currentRowA(), '纠正').onclick();
  assert.equal(toasts.length, 1);
  assert.equal(storedPreferences(storage, 'instance-a').rows.find(row => row.value === 'A').label,
    '修正后的画风 A');

  const rowB = () => descendants(host).find(node => node.tagName === 'DIV' &&
    node.className === 'copilot-row' && textOf(node).includes('画风 · B（2 次）'));
  findButton(rowB(), '删除').onclick();
  assert.equal(storedPreferences(storage, 'instance-a').rows.some(row => row.value === 'B'), false);

  globalThis.confirm = () => false;
  findButton(host, '清空学习记录').onclick();
  assert.ok(storedPreferences(storage, 'instance-a').rows.length > 0);
  globalThis.confirm = () => true;
  findButton(host, '清空学习记录').onclick();
  assert.deepEqual(storedPreferences(storage, 'instance-a').rows, []);
  assert.equal(storedPreferences(storage, 'instance-a').enabled, true);

  prefs.learn('instance-a', [['采样器', 'euler']]);
  const toggle = descendants(host).find(node => node.tagName === 'INPUT' && node.type === 'checkbox');
  toggle.checked = false;
  toggle.onchange();
  assert.deepEqual(prefs.preferences('instance-a'), []);
  const frozen = storedPreferences(storage, 'instance-a');
  prefs.learn('instance-a', [['画风', '关闭后不记']]);
  assert.deepEqual(storedPreferences(storage, 'instance-a'), frozen);

  const restartedGrid = gridWindow(storage);
  const restarted = await loadPreferences(restartedGrid.windowObject, 'edit-restart');
  assert.equal(restarted.preferences('instance-a')[0], undefined);
  const restartedHost = new FakeNode('div');
  restarted.settings(restartedHost, 'instance-a', () => {});
  const restartedToggle = descendants(restartedHost)
    .find(node => node.tagName === 'INPUT' && node.type === 'checkbox');
  assert.equal(restartedToggle.checked, false);
  restartedToggle.checked = true;
  restartedToggle.onchange();
  assert.ok(restarted.preferences('instance-a').includes('采样器 · euler'));
  detach();
});

test('assistant preferences report damaged storage, unavailable storage and cross-window conflicts', async () => {
  const damagedStorage = new MemoryStorage({[preferenceKey('bad')]: '{broken'});
  const damagedGrid = gridWindow(damagedStorage);
  const damaged = await loadPreferences(damagedGrid.windowObject, 'damaged');
  const damagedHost = new FakeNode('div');
  damaged.settings(damagedHost, 'bad', () => {});
  assert.match(textOf(damagedHost), /偏好记录损坏/);
  const damagedToggle = descendants(damagedHost).find(node => node.type === 'checkbox');
  damagedToggle.checked = true;
  damagedToggle.onchange();
  assert.equal(storedPreferences(damagedStorage, 'bad').enabled, true);
  assert.doesNotMatch(textOf(damagedHost), /偏好记录损坏/);

  const refusedGrid = gridWindow(new RefusingStorage());
  const refused = await loadPreferences(refusedGrid.windowObject, 'refused');
  const refusedHost = new FakeNode('div');
  refused.settings(refusedHost, 'temporary', () => {});
  assert.match(textOf(refusedHost), /偏好仅本次有效/);
  const refusedToggle = descendants(refusedHost).find(node => node.type === 'checkbox');
  refusedToggle.checked = true;
  refusedToggle.onchange();
  refused.learn('temporary', [['画风', '仅内存']]);
  assert.deepEqual(refused.preferences('temporary'), ['画风 · 仅内存']);
  assert.match(textOf(refusedHost), /偏好仅本次有效/);

  const shared = new MemoryStorage({
    [preferenceKey('shared')]: JSON.stringify({enabled: true, rows: []}),
  });
  const first = gridWindow(shared), second = gridWindow(shared);
  const firstPrefs = await loadPreferences(first.windowObject, 'window-a');
  const secondPrefs = await loadPreferences(second.windowObject, 'window-b');
  globalThis.window = first.windowObject;
  firstPrefs.preferences('shared');
  globalThis.window = second.windowObject;
  secondPrefs.preferences('shared');
  const secondHost = new FakeNode('div');
  let redraws = 0;
  secondPrefs.settings(secondHost, 'shared', () => { redraws++; });

  globalThis.window = first.windowObject;
  firstPrefs.learn('shared', [['画风', '窗口 A']]);
  globalThis.window = second.windowObject;
  secondPrefs.learn('shared', [['画风', '窗口 B']]);
  assert.ok(redraws > 0);
  assert.match(textOf(secondHost), /偏好已在其他窗口更新/);
  assert.deepEqual(storedPreferences(shared, 'shared').rows.map(row => row.value), ['窗口 A']);
});

function contextEnvironment() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {value: '', textContent: '', hidden: false});
    return elements.get(id);
  };
  globalThis.document = {getElementById: element};
  globalThis.location = {origin: 'http://studio.invalid'};
  globalThis.window = {
    agentBridgePanels: {
      current: () => '',
      localAdmin: () => true,
      generation: () => 1,
      openTab: () => {},
    },
    MediaShelf: {},
    MimiDraft: undefined,
    BridgeSDK: {api: async () => ({active: 'instance-a'})},
  };
  globalThis.state = {detail: null, wf: '', sending: false, loading: false};
  globalThis.currentVariant = () => 'v1';
  globalThis.mappedPrompts = value => ({positive: value.positive});
  globalThis.confirm = () => true;
  return {elements, element};
}

test('copilot context reads only the active authorized page and builds bounded suggestions', async () => {
  const {element} = contextEnvironment();
  const context = await asModule(contextSource, 'context-pages');
  element('instanceSel').value = 'instance-a';
  globalThis.window.MediaShelf.assistantSelection = () => [
    {scope: 'A', relative: 'a.png', version: 'v1', name: 'A', positive: 'first'},
  ];
  const gallery = context.reference({route: 'gal', label: '本地图库'});
  assert.deepEqual(gallery, {
    facts: {页面: '本地图库', 选图: [{名称: 'A', 版本: 'v1', 正向词: 'first'}]},
    refs: [{scope: 'A', relative: 'a.png', version: 'v1', name: 'A', positive: 'first'}],
    instance: 'instance-a',
  });

  element('flowTitle').textContent = '工作流 A';
  element('positive').value = '主体';
  globalThis.fieldFor = key => key === 'style_words' ? {value: '柔光'} : {value: ''};
  globalThis.state.detail = {id: 'flow-a'};
  assert.deepEqual(context.reference({route: 'gen', label: '创作台'}).facts, {
    页面: '创作台', 工作流: '工作流 A', 正向词: '主体', 画风词: '柔光',
  });
  globalThis.state.detail = null;
  assert.deepEqual(context.reference({route: 'gen', label: '创作台'}).facts, {页面: '创作台'});

  const frame = element('panelFrame');
  frame.hidden = false; frame.dataset = {panelUrl: '/plugin/intake/'};
  element('panelHost').hidden = false;
  const doc = {
    URL: 'http://studio.invalid/plugin/intake/',
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getElementById() { return null; },
  };
  frame.contentDocument = doc;
  globalThis.window.agentBridgePanels.current = () => 'intake';
  const prompt = {textContent: '提示词'.repeat(3000)};
  doc.querySelector = selector => selector === '#prompt-reader[open] #prompt-detail pre' ? prompt : null;
  assert.deepEqual(context.reference({route: 'prompts', label: '提示词库'}).facts, {
    页面: '提示词库', 提示词: prompt.textContent.slice(0, 4000),
  });

  const heading = {textContent: '水彩画风', dataset: {styleWords: 'watercolor soft'}, getClientRects: () => [{}]};
  const detail = {
    inert: false,
    querySelector(selector) {
      if (selector === 'h2[data-style-words]') return heading;
      if (selector === 'select[aria-label="配方版本"]') return {value: '版本 3'};
      return null;
    },
  };
  const opened = Array.from({length: 8}, (_, index) => ({
    textContent: '档案' + index,
    getClientRects: () => index < 7 ? [{}] : [],
  }));
  doc.getElementById = id => id === 'recipe-detail' ? detail : null;
  doc.querySelectorAll = () => opened;
  assert.deepEqual(context.reference({route: 'intake', label: '画风库'}).facts, {
    页面: '画风库', 画风: '水彩画风', 版本: '版本 3', 画风词: 'watercolor soft',
    展开的档案: opened.slice(0, 6).map(node => node.textContent),
  });
  doc.URL = 'http://other.invalid/plugin/intake/';
  assert.deepEqual(context.reference({route: 'intake', label: '画风库'}).facts, {页面: '画风库'});

  const otherWindow = contextEnvironment();
  otherWindow.element('instanceSel').value = 'instance-a';
  const f2 = otherWindow.element('panelFrame');
  f2.hidden = false; f2.dataset = {panelUrl: '/plugin/creative_studio/'};
  otherWindow.element('panelHost').hidden = false;
  globalThis.window.agentBridgePanels.current = () => 'creative_studio';
  f2.contentDocument = {URL: 'http://studio.invalid/plugin/creative_studio/',
    querySelector: () => ({title: '查看图片 · 米米'})};
  assert.equal(context.reference({route: 'characters', label: '角色库'}).facts.角色, '米米');
  f2.contentDocument.querySelector = () => ({textContent: ' 当前页 '});
  assert.equal(context.reference({route: 'creative_studio', label: '创作中心'}).facts.当前页, ' 当前页 ');
  f2.dataset.panelUrl = '/plugin/toolflow/';
  f2.contentDocument.URL = 'http://studio.invalid/plugin/toolflow/';
  globalThis.window.agentBridgePanels.current = () => 'toolflow';
  f2.contentDocument.getElementById = () => ({selectedOptions: [{textContent: '工作流 B'}]});
  assert.equal(context.reference({route: 'toolflow', label: '工作流工具台'}).facts.工作流, '工作流 B');

  assert.match(context.suggestion('gal', {}, {}), /搜索词/);
  assert.match(context.suggestion('gal', {选图: [{}, {}]}, {}), /比较所选图片/);
  assert.match(context.suggestion('gen', {工作流: 'w', 正向词: 'p'}, {active: true}), /当前正在生成/);
  assert.match(context.suggestion('gen', {工作流: 'w'}, {error: 'failed'}), /上次任务出现异常/);
  assert.match(context.suggestion('queue', {}, {active: true}), /进度/);
  assert.match(context.suggestion('intake', {画风: '水彩'}, {}), /推荐场景/);
  assert.match(context.suggestion('characters', {角色: '米米'}, {}), /三个表情/);
});

test('reference resolution pins details, rejects drift and instance changes during latency', async () => {
  const {element} = contextEnvironment();
  const context = await asModule(contextSource, 'context-resolve');
  element('instanceSel').value = 'instance-a';
  let details = [{名称: 'A', 版本: 'v1', 正向词: 'alpha'}];
  globalThis.window.MediaShelf.assistantDetails = async () => details;
  const original = {
    facts: {页面: '本地图库'}, refs: [{scope: 'A', relative: 'a.png', version: 'v1'}],
    instance: 'instance-a', resolved: false,
  };
  const first = await context.resolveReference(original);
  assert.equal(first.resolved, true);
  assert.deepEqual(first.facts.选图, details);
  details = [{名称: 'A', 版本: 'v1', 正向词: 'changed'}];
  await assert.rejects(context.resolveReference(first), /参考图提示词已变化/);

  element('instanceSel').value = 'instance-b';
  await assert.rejects(context.resolveReference({...first, resolved: false, instance: 'instance-a'}),
    /参考所属实例已变化/);
  element('instanceSel').value = 'instance-a';
  let release;
  globalThis.window.MediaShelf.assistantDetails = () => new Promise(resolve => { release = resolve; });
  const pending = context.resolveReference({...original, resolved: false});
  element('instanceSel').value = 'instance-b';
  release([{名称: 'A', 版本: 'v1', 正向词: 'late'}]);
  await assert.rejects(pending, /实例已切换/);
  element('instanceSel').value = 'instance-a';
  const noRefs = await context.resolveReference({
    facts: {页面: '创作台', 工作流: 'w'}, refs: [], instance: 'instance-a',
  });
  assert.deepEqual(noRefs.facts, {页面: '创作台', 工作流: 'w'});
  assert.equal(noRefs.resolved, true);
});

test('draft target and reply application recheck snapshot, permissions, instance and confirmation', async () => {
  const {element} = contextEnvironment();
  const context = await asModule(contextSource, 'context-apply');
  element('instanceSel').value = 'instance-a';
  const checks = [], applies = [], verifies = [];
  const preview = {
    draft_id: 'draft-1', revision: 4, content: {workflow: 'flow-a', params: {positive: 'old'}},
  };
  const draft = {
    snapshot: () => preview,
    checkPreview: value => {
      checks.push(value);
      if (globalThis.state.sending) throw Error('创作草稿有变化，请核对后重试');
    },
    verifyPreview: async value => verifies.push(value),
    apply: (patch, value) => applies.push({patch, value}),
  };
  globalThis.window.MimiDraft = draft;
  globalThis.state = {detail: {id: 'flow-a', prompt_slot: 'positive'}, wf: 'flow-a',
    sending: false, loading: false};
  globalThis.currentVariant = () => 'variant-1';
  const target = context.draftTarget();
  assert.deepEqual(target, {draft, preview, slot: 'positive', instance: 'instance-a',
    workflow: 'flow-a', variant: 'variant-1'});
  globalThis.state.sending = true;
  assert.equal(context.draftTarget(), null);
  globalThis.state.sending = false;
  globalThis.state.detail = {id: 'flow-b', prompt_slot: 'positive'};
  assert.equal(context.draftTarget(), null);
  globalThis.state.detail = {id: 'flow-a', prompt_slot: 'positive'};
  const mismatch = window.MimiDraft;
  mismatch.snapshot = () => ({...preview, content: {workflow: 'other'}});
  assert.throws(() => context.draftTarget(), /不匹配/);
  mismatch.snapshot = () => preview;
  globalThis.state.detail = {id: 'flow-a', prompt_slot: 'positive'};

  let confirmText = '';
  globalThis.confirm = value => { confirmText = value; return true; };
  let apiCall = 0;
  globalThis.window.BridgeSDK.api = async path => {
    apiCall++;
    assert.equal(path, '/api/instances');
    return {active: 'instance-a'};
  };
  const mapped = [];
  globalThis.mappedPrompts = value => { mapped.push(value); return {positive: value.positive}; };
  const facts = {页面: '创作台', 画风: '水彩', 版本: '2', 角色: '', 工作流: 'flow-a',
    选图: [{名称: '图A', 版本: 'v1'}]};
  const active = () => true;
  assert.equal(await context.applyReply(target, 'new prompt', facts, active), true);
  assert.match(confirmText, /水彩 · 2 · 工作流|水彩 · 2/);
  assert.match(confirmText, /图A · v1/);
  assert.match(confirmText, /draft-1 · 修订 4/);
  assert.deepEqual(mapped, [{positive: 'new prompt', positiveSlot: 'positive'}]);
  assert.deepEqual(applies, [{patch: {params: {positive: 'new prompt'}}, value: preview}]);
  assert.equal(verifies.length, 1);
  assert.ok(checks.length >= 3);
  assert.equal(apiCall, 1);

  applies.length = 0; apiCall = 0;
  globalThis.confirm = () => false;
  assert.equal(await context.applyReply(target, 'cancel', facts, active), false);
  assert.equal(apiCall, 0);
  assert.equal(applies.length, 0);

  globalThis.confirm = () => { globalThis.state.sending = true; return true; };
  await assert.rejects(context.applyReply(target, 'race', facts, active), /草稿有变化/);
  globalThis.state.sending = false;
  assert.equal(applies.length, 0);

  globalThis.confirm = () => true;
  globalThis.window.BridgeSDK.api = async () => ({active: 'other-instance'});
  await assert.rejects(context.applyReply(target, 'wrong', facts, active), /后台实例已变化/);
  globalThis.window.BridgeSDK.api = async () => {
    globalThis.currentVariant = () => 'variant-2';
    return {active: 'instance-a'};
  };
  await assert.rejects(context.applyReply(target, 'variant', facts, active), /已切换/);
  globalThis.currentVariant = () => 'variant-1';
  globalThis.window.BridgeSDK.api = async () => ({active: 'instance-a'});

  draft.verifyPreview = async () => { throw Error('草稿已被其他窗口更新'); };
  await assert.rejects(context.applyReply(target, 'stale', facts, active), /其他窗口更新/);
  assert.equal(applies.length, 0);
  draft.verifyPreview = async value => verifies.push(value);
  globalThis.window.agentBridgePanels.localAdmin = () => false;
  await assert.rejects(context.applyReply(target, 'forbidden', facts, active), /已切换/);
  globalThis.window.agentBridgePanels.localAdmin = () => true;
  await assert.rejects(context.applyReply(target, 'forbidden', facts, () => false), /已切换/);
  assert.equal(applies.length, 0);
});

function copilotHarness() {
  const nodes = new Map();
  const observers = [];
  const events = new Map();
  const actions = {mounts: [], toggles: [], activates: [], contexts: [], learn: [], toasts: []};
  let local = true;
  class Node {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null;
      this.textContent = ''; this.hidden = false; this.disabled = false; this.open = false;
      this.attributes = {}; this.msView = null; this.focused = false;
    }
    append(child) {
      if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(item => item !== child);
      child.parentNode = this; this.children.push(child);
    }
    querySelector(selector) { return selector === '.ms-view' ? this.msView : null; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    focus() { this.focused = true; }
  }
  const body = new Node('body');
  const galleryToolbar = new Node('div'); galleryToolbar.className = 'ms-line ms-heading';
  const shelf = new Node('dialog'); shelf.msView = new Node('div');
  const instance = new Node('select'); instance.value = 'instance-a';
  for (const [id, value] of [['shelfLightbox', shelf], ['instanceSel', instance]]) nodes.set(id, value);
  const doc = {
    body, activeElement: body,
    getElementById: id => nodes.get(id) || null,
    querySelector: selector => selector === '#tab-gal .ms-heading' ? galleryToolbar : null,
    createElement: tag => new Node(tag),
  };
  const windowObject = {
    agentBridgePanels: {localAdmin: () => local},
    addEventListener(type, fn) {
      if (!events.has(type)) events.set(type, []);
      events.get(type).push(fn);
    },
  };
  class Observer {
    constructor(fn) { this.fn = fn; observers.push(this); }
    observe() {}
  }
  let panel;
  const sandbox = {
    window: windowObject, document: doc, MutationObserver: Observer,
    toast: message => actions.toasts.push(message),
    loadPanel: async () => ({
      mount(launcher) {
        actions.mounts.push(launcher);
        panel = {
          box: new Node('aside'),
          activate: (page, task) => actions.activates.push({page, task}),
          toggle: (page, task) => actions.toggles.push({page, task}),
          contextChanged: (...args) => actions.contexts.push(args),
        };
        launcher.parentNode.append(panel.box);
        return panel;
      },
    }),
    loadPreferences: async () => ({learn: (...args) => actions.learn.push(args)}),
  };
  const rewritten = copilotSource
    .replace("import('/static/copilot-panel.js')", 'loadPanel()')
    .replace("import('/static/copilot-preferences.js')", 'loadPreferences()');
  vm.runInNewContext(rewritten, sandbox, {filename: 'copilot.js'});
  return {
    Node, body, galleryToolbar, shelf, instance, doc, windowObject, observers, events, actions,
    setLocal: value => { local = value; },
    dispatch: (type, event) => { for (const fn of events.get(type) || []) fn(event); },
    get panel() { return panel; },
  };
}

test('copilot launcher follows authorized pages and the gallery modal top layer', async () => {
  const h = copilotHarness();
  const api = h.windowObject.StudioCopilot;
  api.activate('gal', '本地图库', false);
  assert.equal(h.galleryToolbar.children.length, 0);
  assert.equal(h.body.children.length, 0);
  api.activate('gal', '本地图库', true);
  assert.equal(h.galleryToolbar.children.length, 1);
  assert.equal(h.body.children.length, 0);
  const launcher = h.galleryToolbar.children[0];
  assert.equal(launcher.textContent, 'AI 助手');
  assert.equal(launcher.hidden, false);
  await launcher.onclick();
  assert.equal(h.actions.mounts.length, 1);
  assert.equal(launcher.disabled, false);
  assert.equal(h.actions.toggles.length, 1);
  assert.equal(h.actions.toggles[0].page.route, 'gal');
  assert.equal(launcher.parentNode, h.galleryToolbar);
  assert.equal(h.panel.box.parentNode, h.body);
  assert.equal(h.actions.contexts.length, 1, 'opening the panel positions it after mounting');

  h.shelf.open = true;
  for (const observer of h.observers) observer.fn();
  assert.equal(launcher.parentNode, h.shelf.msView);
  assert.equal(h.panel.box.parentNode, h.shelf.msView);
  h.actions.contexts.length = 0;
  api.contextChanged('gen');
  assert.equal(h.actions.contexts.length, 0);
  api.contextChanged('gal');
  assert.equal(h.actions.contexts.length, 1);

  h.dispatch('mimi:taskstatus', {detail: {active: true}});
  assert.deepEqual(plain(h.actions.contexts.at(-1)), [{active: true}]);
  api.activate('gen', '创作台', true);
  assert.equal(h.actions.activates.at(-1).page.route, 'gen');
  assert.equal(launcher.parentNode, h.body);
  assert.equal(h.panel.box.parentNode, h.body);
  assert.equal(h.actions.mounts.length, 1);
  h.shelf.open = false;
  api.activate('gal', '本地图库', true);
  assert.equal(launcher.parentNode, h.galleryToolbar, 'returning to gallery restores the inline toolbar launcher');
  assert.equal(h.panel.box.parentNode, h.body, 'the assistant panel stays outside the gallery toolbar');

  h.shelf.open = true;
  for (const observer of h.observers) observer.fn();
  h.shelf.open = false;
  for (const observer of h.observers) observer.fn();
  assert.equal(launcher.parentNode, h.galleryToolbar);
  assert.equal(h.panel.box.parentNode, h.body);

  h.setLocal(false);
  h.dispatch('bridge:unauthorized', {});
  assert.equal(launcher.hidden, true);
  assert.equal(h.actions.activates.at(-1).page, null);
  await launcher.onclick();
  assert.equal(h.actions.mounts.length, 1);
  assert.equal(h.actions.toggles.length, 1);
});

test('copilot learn hooks are bounded to the active authorized instance', async () => {
  const h = copilotHarness();
  const api = h.windowObject.StudioCopilot;
  api.activate('gen', '创作台', true);
  const launcher = h.body.children[0];
  await launcher.onclick();
  api.style('  水彩画风  ');
  await settle();
  assert.deepEqual(plain(h.actions.learn[0]), ['instance-a', [['画风', '水彩画风']]]);
  const before = h.actions.learn.length;
  api.style('   ');
  api.batch('instance-b', [{params: {width: 1024, height: 768, steps: 20, sampler_name: 'euler'}}]);
  await settle();
  assert.equal(h.actions.learn.length, before);

  api.batch('instance-a', [
    {params: {width: '1024', height: 768, steps: '24', sampler_name: 'euler'}},
    {params: {}}, {params: {}},
  ]);
  await settle();
  assert.deepEqual(plain(h.actions.learn.at(-1)), ['instance-a', [
    ['批量', '3 张'], ['画幅', '1024 × 768'], ['步数', '24'], ['采样器', 'euler']]]);
  api.batch('instance-a', [{params: {width: 0, height: 1.5, steps: -2, sampler_name: 'dpmpp'}}]);
  await settle();
  assert.deepEqual(plain(h.actions.learn.at(-1)),
    ['instance-a', [['批量', '1 张'], ['采样器', 'dpmpp']]]);

  h.setLocal(false);
  const count = h.actions.learn.length;
  api.style('无权记录');
  api.batch('instance-a', [{params: {width: 1024, height: 1024}}]);
  await settle();
  assert.equal(h.actions.learn.length, count);
  h.dispatch('bridge:unauthorized', {});
  const original = h.shelf.msView.children.length;
  assert.equal(original, 0);
});
