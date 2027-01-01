'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

const root = join(__dirname, '..');
const read = name => readFileSync(join(root, 'web', 'static', name), 'utf8');
const contextSource = read('copilot-context.js');
const preferencesSource = read('copilot-preferences.js');
const panelSource = read('copilot-panel.js');
const gridSource = read('workbench-grid.js');

let serial = 0;
const dataUrl = code => 'data:text/javascript;base64,' +
  Buffer.from(code + '\n// panel-instance ' + (++serial)).toString('base64');
const settle = async (rounds = 8) => {
  for (let index = 0; index < rounds; index++) await new Promise(resolve => setImmediate(resolve));
};

class MemoryStorage {
  constructor(initial = {}) { this.rows = new Map(Object.entries(initial)); }
  getItem(key) { return this.rows.has(key) ? this.rows.get(key) : null; }
  setItem(key, value) { this.rows.set(key, String(value)); }
  removeItem(key) { this.rows.delete(key); }
}

class Element {
  constructor(tag, key) {
    this.tagName = String(tag).toUpperCase();
    this.key = key;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.listeners = new Map();
    this.value = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.title = '';
    this.inert = false;
    this.focused = false;
    this.selectedOptions = [];
    this.type = '';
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
    this.children = [];
    this.value = '';
    this.append(...items);
  }
  add(option) {
    this.children.push(option);
    if (this.children.length === 1) this.value = option.value;
  }
  after(sibling) {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    this.parentNode.children.splice(index + 1, 0, sibling);
    sibling.parentNode = this.parentNode;
  }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(callback);
  }
  removeEventListener(type, callback) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(fn => fn !== callback));
  }
  setAttribute(name, value) { this[name] = String(value); }
  getAttribute(name) { return Object.hasOwn(this, name) ? this[name] : null; }
  dispatchEvent(event) {
    if (typeof this['on' + event.type] === 'function') this['on' + event.type](event);
    for (const listener of this.listeners.get(event.type) || []) listener(event);
    return true;
  }
  focus() { this.focused = true; }
  click() { return !this.disabled && typeof this.onclick === 'function' ? this.onclick({}) : undefined; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    if (selector === '[data-key]') return Object.values(this.keys || {});
    return [];
  }
  close() { this.open = false; }
}

class Option {
  constructor(text = '', value = '') {
    this.textContent = text;
    this.text = text;
    this.value = value;
  }
}

function gridFor(storage) {
  const listeners = new Map();
  const windowObject = {
    localStorage: storage,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  vm.runInNewContext(gridSource, {window: windowObject, console}, {filename: 'workbench-grid.js'});
  return windowObject.WorkbenchGrid;
}

async function panelHarness(options = {}) {
  const storage = options.storage || new MemoryStorage(options.initialStorage || {});
  const documentEvents = new Map();
  const windowEvents = new Map();
  const observers = [];
  const elements = new Map();
  const make = (tag, key) => new Element(tag, key);

  const body = make('body');
  const launcher = make('button');
  body.append(launcher);
  const shelf = make('dialog', 'shelfLightbox');
  shelf.open = false;
  shelf.closeCalls = 0;
  shelf.close = function close() { this.closeCalls++; this.open = false; };
  const instance = make('select', 'instanceSel');
  instance.value = 'instance-a';
  const flowTitle = make('strong', 'flowTitle');
  const positive = make('textarea', 'positive');
  positive.value = options.positive ?? '';
  const galQuery = make('input', 'galQuery');
  const panelFrame = make('iframe', 'panelFrame');
  panelFrame.hidden = true;
  const panelHost = make('div', 'panelHost');
  panelHost.hidden = false;
  for (const [id, element] of [
    ['shelfLightbox', shelf], ['instanceSel', instance], ['flowTitle', flowTitle],
    ['positive', positive], ['galQuery', galQuery], ['panelFrame', panelFrame],
    ['panelHost', panelHost],
  ]) elements.set(id, element);

  function makeBox() {
    const box = make('aside');
    box.hidden = true;
    const tags = {
      model: 'select', threads: 'select', internal: 'input', question: 'textarea',
      answer: 'textarea', settings: 'details', review: 'details', sent: 'details',
      scope: 'pre', history: 'pre', sentScope: 'pre',
    };
    const keys = ['title', 'close', 'model', 'refresh', 'connection', 'carry', 'codex',
      'list', 'more', 'disconnect', 'threads', 'threadStatus', 'settings', 'internal',
      'bindings', 'preferences', 'storage', 'review', 'summary', 'scope', 'pin', 'clear',
      'history', 'suggest', 'question', 'send', 'stop', 'retry', 'status', 'sent',
      'sentScope', 'answer', 'apply', 'search'];
    box.keys = {};
    for (const key of keys) {
      const node = make(tags[key] || 'button', key);
      node.dataset.key = key;
      if (key === 'internal') node.type = 'checkbox';
      box.keys[key] = node;
      box.children.push(node);
      node.parentNode = box;
    }
    box.keys.sent.hidden = true;
    box.keys.answer.hidden = true;
    box.keys.carry.hidden = true;
    box.keys.codex.hidden = true;
    box.keys.more.hidden = true;
    box.keys.disconnect.hidden = true;
    box.keys.threads.hidden = true;
    box.keys.stop.hidden = true;
    box.keys.retry.hidden = true;
    box.keys.apply.hidden = true;
    box.keys.search.hidden = true;
    return box;
  }

  const h = {
    body, launcher, shelf, instance, flowTitle, positive, galQuery, panelFrame, panelHost,
    storage, elements, observers, context: {},
    models: [
      {id: 'codex1', agent: 'codex', model: 'Codex'},
      {id: 'api1', model: 'demo', url: 'http://127.0.0.1:9/v1'},
      {id: 'api2', model: 'demo-two', url: 'http://127.0.0.1:9/v1'},
    ],
    internalEnabled: options.internal ?? true,
    instanceValue: 'instance-a',
    localAdmin: true,
    generation: 1,
    confirmResult: true,
    confirmCalls: [],
    apiCalls: [],
    toasts: [],
    openedTabs: [],
    bindingPanel: null,
    boxes: [],
    routes: {},
    jobs: 0,
    async api(url, request = {}) {
      const path = String(url).split('?')[0];
      const operation = path.split('/').filter(Boolean).at(-1);
      let body = {};
      if (request.body) body = JSON.parse(request.body);
      h.apiCalls.push({path, operation, body, request});
      if (path === '/api/instances') return {active: h.instanceValue};
      if (h.routes[operation]) return h.routes[operation](body, request);
      if (operation === 'settings') return {models: h.models};
      if (operation === 'internal') {
        if ('enabled' in body) h.internalEnabled = body.enabled;
        return {enabled: h.internalEnabled};
      }
      if (operation === 'estimate') {
        return {tokens: 321, cards: 0, skills: 0, cost: {
          estimated: 0.01, currency: 'CNY',
          budget: {warning: '预算提醒', projected_warning: '预计提醒'},
        }};
      }
      if (operation === 'start') return {id: 'job-' + (++h.jobs)};
      if (operation === 'poll') {
        return {id: body.id, status: 'done', text: 'reply text', model: 'demo',
          rounds: 1, thinking: '', lookups: [], refs: [], note: '', error: '',
          cost_error: '', calls: [], cost: {}, billing: {}};
      }
      if (operation === 'codex-threads') return {threads: [], cursor: null};
      throw Error('unexpected API ' + path);
    },
  };

  const doc = {
    body, hidden: false, activeElement: body,
    getElementById(id) {
      if (id === 'copilotTemplate') return {content: {firstElementChild: {cloneNode: () => {
        const box = makeBox();
        h.boxes.push(box);
        return box;
      }}}};
      return elements.get(id) || null;
    },
    createElement: tag => make(tag),
    addEventListener(type, fn) {
      if (!documentEvents.has(type)) documentEvents.set(type, []);
      documentEvents.get(type).push(fn);
    },
  };
  class Observer {
    constructor(fn) { this.fn = fn; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
  }

  const win = {
    document: doc,
    localStorage: storage,
    MediaShelf: options.MediaShelf || {
      assistantSelection: () => [],
      assistantDetails: async () => [],
      close: () => shelf.close(),
    },
    agentBridgePanels: {
      localAdmin: () => h.localAdmin,
      generation: () => h.generation,
      current: () => options.currentPlugin || '',
      openTab: tab => h.openedTabs.push(tab),
    },
    BridgeSDK: {api: (url, request) => h.api(url, request)},
    BridgeAgentBindings: {
      panel(call, onModels, onPending) {
        h.bindingPanel = {call, onModels, onPending};
        h.bindingPanelNode = make('div');
        return h.bindingPanelNode;
      },
      label: row => row.model,
      destination: model => '测试目的地 · ' + model.model,
    },
    addEventListener(type, fn) {
      if (!windowEvents.has(type)) windowEvents.set(type, []);
      windowEvents.get(type).push(fn);
    },
  };
  vm.runInNewContext(gridSource, {window: win, console}, {filename: 'workbench-grid.js'});
  if (options.beforeWindow) options.beforeWindow(win, h);
  h.window = win;
  h.documentEvents = documentEvents;
  h.windowEvents = windowEvents;

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.localStorage = storage;
  globalThis.location = {origin: 'http://studio.invalid'};
  globalThis.MutationObserver = Observer;
  globalThis.Option = Option;
  globalThis.confirm = message => {
    h.confirmCalls.push(message);
    return h.confirmResult;
  };
  globalThis.prompt = options.prompt || (() => null);
  globalThis.toast = message => h.toasts.push(message);
  globalThis.state = options.state || {detail: null, wf: '', sending: false, loading: false};
  globalThis.currentVariant = options.currentVariant || (() => '');
  globalThis.mappedPrompts = options.mappedPrompts || (value => ({positive: value.positive}));
  globalThis.fieldFor = options.fieldFor || (() => null);
  const contextUrl = dataUrl(contextSource + '\n// panel-context');
  const preferencesUrl = dataUrl(preferencesSource + '\n// panel-preferences');
  const panelCode = panelSource
    .replace("'./copilot-context.js'", JSON.stringify(contextUrl))
    .replace("'./copilot-preferences.js'", JSON.stringify(preferencesUrl));
  const module = await import(dataUrl(panelCode + '\n// panel'));
  const panel = module.mount(launcher);
  h.panel = panel;
  h.box = panel.box;
  h.ui = panel.box.keys;
  h.dispatchDocument = (type, event = {}) => {
    for (const fn of documentEvents.get(type) || []) fn(event);
  };
  h.dispatchWindow = (type, event = {}) => {
    for (const fn of windowEvents.get(type) || []) fn(event);
  };
  return h;
}

async function openPanel(h, route = 'gal', label = '本地图库') {
  h.panel.toggle({route, label}, {});
  await settle();
}

async function selectModel(h, id) {
  h.ui.model.value = id;
  h.ui.model.onchange();
  await settle(2);
}

async function ask(h, question) {
  h.ui.question.value = question;
  h.ui.question.oninput();
  await h.ui.send.onclick();
  await settle(10);
}

test('panel loads models, isolates page state, clears on assistant switch and carries only same-model chat', async () => {
  const h = await panelHarness();
  await openPanel(h);
  assert.equal(h.box.hidden, false);
  assert.deepEqual(h.apiCalls.map(call => call.operation).sort(), ['internal', 'settings']);
  assert.deepEqual(h.ui.model.children.map(option => option.value), ['', 'codex1', 'api1', 'api2']);
  assert.equal(h.ui.connection.textContent, '可在助手设置中绑定本机 Agent');

  await selectModel(h, 'api1');
  const savedKey = JSON.stringify(['mimi', 'assistant', 1, 'instance-a', 'gal']);
  assert.equal(h.storage.getItem(savedKey), 'api1');
  await ask(h, '图库问题');
  assert.match(h.ui.history.textContent, /我 · 图库问题/);
  assert.match(h.ui.history.textContent, /助手 · reply text/);
  assert.equal(h.ui.answer.hidden, false);
  assert.equal(h.ui.sent.hidden, false);
  assert.match(h.ui.sentScope.textContent, /图库问题/);

  h.ui.question.value = '图库未发送';
  h.ui.question.oninput();
  h.panel.activate({route: 'gen', label: '创作台'}, {});
  await settle(2);
  assert.equal(h.ui.model.value, '');
  assert.equal(h.ui.history.textContent, '');
  assert.equal(h.ui.question.value, '');
  assert.equal(h.ui.answer.hidden, true);
  h.ui.question.value = '创作台未发送';
  h.ui.question.oninput();

  h.panel.activate({route: 'gal', label: '本地图库'}, {});
  await settle(2);
  assert.equal(h.ui.model.value, 'api1');
  assert.equal(h.ui.question.value, '图库未发送');
  assert.match(h.ui.history.textContent, /图库问题/);

  h.panel.activate({route: 'gen', label: '创作台'}, {});
  await settle(2);
  await selectModel(h, 'api1');
  assert.equal(h.ui.carry.hidden, false);
  assert.match(h.ui.carry.textContent, /本地图库/);
  h.confirmResult = false;
  h.ui.carry.onclick();
  assert.equal(h.ui.history.textContent, '');
  h.confirmResult = true;
  h.ui.carry.onclick();
  assert.match(h.ui.history.textContent, /图库问题/);
  assert.equal(h.ui.review.open, true);

  h.panel.activate({route: 'gal', label: '本地图库'}, {});
  await settle(2);
  h.instance.value = 'instance-b';
  h.instance.dispatchEvent({type: 'change'});
  await settle(3);
  assert.equal(h.ui.model.value, '');
  assert.equal(h.ui.history.textContent, '');
  assert.equal(h.ui.question.value, '');
  h.instance.value = 'instance-a';
  h.instance.dispatchEvent({type: 'change'});
  await settle(3);
  assert.equal(h.ui.model.value, 'api1');
  assert.equal(h.ui.question.value, '图库未发送');
  assert.match(h.ui.history.textContent, /图库问题/);
  await selectModel(h, 'api2');
  assert.equal(h.ui.history.textContent, '');
  assert.equal(h.ui.answer.hidden, true);
  assert.equal(h.ui.apply.hidden, true);

  const restarted = await panelHarness({storage: h.storage});
  await openPanel(restarted);
  assert.equal(restarted.ui.model.value, 'api2');
  assert.equal(restarted.ui.history.textContent, '');
  assert.equal(restarted.ui.question.value, '');
  assert.equal(restarted.ui.answer.hidden, true);
});

test('panel pin remains across pages, rechecks gallery details, and cancels or reroutes in-flight sends', async () => {
  let selected = [{scope: 'A', relative: 'a.png', version: 'v1'}];
  let details = [{名称: '图A', 版本: 'v1', 正向词: 'alpha'}];
  const shelf = {
    assistantSelection: () => selected,
    assistantDetails: async () => details,
    close() {},
  };
  const h = await panelHarness({MediaShelf: shelf});
  await openPanel(h);
  await selectModel(h, 'api1');
  await h.ui.pin.onclick();
  assert.match(h.ui.summary.textContent, /已锁定 · 本地图库/);
  assert.match(h.ui.scope.textContent, /图A/);

  h.panel.activate({route: 'gen', label: '创作台'}, {});
  await settle(2);
  assert.match(h.ui.summary.textContent, /已锁定 · 本地图库/);
  details = [{名称: '图A', 版本: 'v1', 正向词: 'changed'}];
  await selectModel(h, 'api1');
  h.ui.question.value = '锁定参考已变化';
  h.ui.question.oninput();
  await h.ui.send.onclick();
  assert.match(h.ui.status.textContent, /参考图提示词已变化/);
  assert.equal(h.apiCalls.some(call => call.operation === 'estimate' && call.body.prompt.includes('锁定参考已变化')), false);

  details = [{名称: '图A', 版本: 'v1', 正向词: 'alpha'}];
  h.panel.activate({route: 'gal', label: '本地图库'}, {});
  await settle(2);
  h.ui.pin.onclick();
  assert.equal(h.ui.summary.textContent, '跟随当前页 · 参考与对话');

  h.panel.activate({route: 'gen', label: '创作台'}, {});
  await settle(2);
  await selectModel(h, 'api1');
  let finishEstimate;
  h.routes.estimate = () => new Promise(resolve => { finishEstimate = resolve; });
  h.ui.question.value = '切页中的问题';
  h.ui.question.oninput();
  const pending = h.ui.send.onclick();
  await settle();
  h.panel.activate({route: 'gal', label: '本地图库'}, {});
  await settle(2);
  finishEstimate({tokens: 10, cost: {currency: 'CNY', estimated: 0}});
  await pending;
  await settle();
  assert.equal(h.apiCalls.some(call => call.operation === 'start'), false);
  h.panel.activate({route: 'gen', label: '创作台'}, {});
  await settle(2);
  assert.match(h.ui.status.textContent, /页面.*已变化/);

  delete h.routes.estimate;
  h.confirmResult = false;
  h.ui.question.value = '取消发送';
  h.ui.question.oninput();
  const before = h.apiCalls.length;
  await h.ui.send.onclick();
  assert.equal(h.ui.status.textContent, '已取消发送');
  assert.equal(h.apiCalls.slice(before).some(call => call.operation === 'start'), false);
});

test('late replies stay on their page and hidden panels stop scheduling polls until resumed', async () => {
  const h = await panelHarness();
  await openPanel(h);
  await selectModel(h, 'api1');
  let finishPoll;
  h.routes.poll = body => new Promise(resolve => { finishPoll = () => resolve(
    {id: body.id, status: 'done', text: '回到图库', model: 'demo', rounds: 1,
      thinking: '', lookups: [], refs: [], note: '', error: '', cost_error: '',
      calls: [], cost: {}, billing: {}}); });
  h.ui.question.value = '延迟回复';
  h.ui.question.oninput();
  await h.ui.send.onclick();
  await settle();
  h.panel.activate({route: 'gen', label: '创作台'}, {});
  await settle(2);
  finishPoll();
  await settle(10);
  assert.equal(h.ui.answer.hidden, true);
  assert.equal(h.ui.history.textContent, '');
  h.panel.activate({route: 'gal', label: '本地图库'}, {});
  await settle(2);
  assert.equal(h.ui.answer.value, '回到图库');
  assert.match(h.ui.history.textContent, /延迟回复/);

  const live = await panelHarness();
  await openPanel(live);
  await selectModel(live, 'api1');
  let timer = null;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = callback => { timer = callback; return 1; };
  try {
    let pollCount = 0;
    live.routes.poll = body => {
      pollCount++;
      return {id: body.id, status: pollCount === 1 ? 'running' : 'done',
        text: '恢复后的回复', model: 'demo', rounds: 1, thinking: '', lookups: [], refs: [],
        note: '', error: '', cost_error: '', calls: [], cost: {}, billing: {}};
    };
    live.ui.question.value = '隐藏轮询';
    live.ui.question.oninput();
    await live.ui.send.onclick();
    await settle();
    assert.equal(pollCount, 1);
    assert.ok(timer);
    live.documentHidden = true;
    globalThis.document.hidden = true;
    timer();
    await settle();
    assert.equal(pollCount, 1);
    globalThis.document.hidden = false;
    live.dispatchDocument('visibilitychange', {});
    await settle(10);
    assert.equal(pollCount, 2);
    assert.equal(live.ui.answer.value, '恢复后的回复');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.document.hidden = false;
  }
});

test('panel retries a lost poll, sends only one start per confirmation, and stops an active turn', async () => {
  const h = await panelHarness();
  await openPanel(h);
  await selectModel(h, 'api1');
  let pollAttempts = 0;
  h.routes.poll = () => {
    pollAttempts++;
    if (pollAttempts === 1) return Promise.reject(new Error('network interrupted'));
    return {id: 'job-1', status: 'done', text: '重查成功', model: 'demo', rounds: 1,
      thinking: '', lookups: [], refs: [], note: '', error: '', cost_error: '',
      calls: [], cost: {}, billing: {}};
  };
  h.ui.question.value = '网络中断';
  h.ui.question.oninput();
  await h.ui.send.onclick();
  await settle(10);
  assert.equal(h.ui.status.textContent, 'network interrupted');
  assert.equal(h.ui.retry.hidden, false);
  assert.equal(h.ui.stop.hidden, false);
  assert.equal(h.apiCalls.filter(call => call.operation === 'start').length, 1);
  await h.ui.retry.onclick();
  await settle(10);
  assert.equal(h.ui.answer.value, '重查成功');
  assert.equal(h.ui.retry.hidden, true);
  assert.equal(h.ui.stop.hidden, true);
  assert.equal(h.apiCalls.filter(call => call.operation === 'start').length, 1);

  let releaseStart;
  h.routes.estimate = () => Promise.resolve({tokens: 10, cost: {currency: 'CNY', estimated: 0}});
  h.routes.start = body => new Promise(resolve => { releaseStart = () => resolve({id: 'job-single'}); });
  h.routes.poll = body => ({id: body.id, status: 'done', text: '一次', model: 'demo', rounds: 1,
    thinking: '', lookups: [], refs: [], note: '', error: '', cost_error: '',
    calls: [], cost: {}, billing: {}});
  h.ui.question.value = '只发一次';
  h.ui.question.oninput();
  const firstClick = h.ui.send.onclick();
  const secondClick = h.ui.send.onclick();
  await settle();
  releaseStart();
  await Promise.all([firstClick, secondClick]);
  await settle(10);
  assert.equal(h.apiCalls.filter(call => call.operation === 'start').length, 2);

  delete h.routes.start;
  delete h.routes.estimate;

  const realSetTimeout = globalThis.setTimeout;
  let timer = null;
  globalThis.setTimeout = callback => { timer = callback; return 1; };
  try {
    let stopRequested = false;
    h.routes.poll = body => {
      if (body.stop) { stopRequested = true; return {id: body.id, status: 'running'}; }
      if (stopRequested) return {id: body.id, status: 'stopped', error: '已停止'};
      return {id: body.id, status: 'running'};
    };
    h.ui.question.value = '需要停止';
    h.ui.question.oninput();
    await h.ui.send.onclick();
    await settle();
    assert.ok(timer);
    const running = h.apiCalls.filter(call => call.operation === 'poll' && !call.body.stop).at(-1);
    await h.ui.stop.onclick();
    assert.deepEqual(h.apiCalls.filter(call => call.operation === 'poll' && call.body.stop).at(-1).body,
      {id: running.body.id, stop: true});
    timer();
    await settle(10);
    assert.equal(h.ui.status.textContent, '已停止');
    assert.equal(h.ui.stop.hidden, true);
    assert.equal(h.ui.retry.hidden, true);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('panel lists, paginates and explicitly resumes one Codex thread, then disconnects cleanly', async () => {
  const h = await panelHarness();
  await openPanel(h);
  await selectModel(h, 'codex1');
  assert.equal(h.ui.codex.hidden, false);
  const first = {id: '11111111-1111-4111-8111-111111111111', name: '会话 A', updated: 100, ticket: 'ticket-a'};
  const second = {id: '22222222-2222-4222-8222-222222222222', name: '会话 B', updated: 200, ticket: 'ticket-b'};
  h.routes['codex-threads'] = body => body.cursor
    ? {threads: [second], cursor: null}
    : {threads: [first], cursor: 'page-2'};

  h.confirmResult = false;
  await h.ui.list.onclick();
  assert.equal(h.apiCalls.some(call => call.operation === 'codex-threads'), false);
  h.confirmResult = true;
  await h.ui.list.onclick();
  assert.match(h.confirmCalls.at(-1), /列出当前账号的会话/);
  assert.equal(h.ui.threads.hidden, false);
  assert.deepEqual(h.ui.threads.children.map(option => option.value), ['', 'ticket-a']);
  assert.equal(h.ui.more.hidden, false);
  assert.match(h.ui.threadStatus.textContent, /已读取列表/);
  await h.ui.more.onclick();
  assert.deepEqual(h.apiCalls.filter(call => call.operation === 'codex-threads').at(-1).body,
    {model: 'codex1', confirm: true, cursor: 'page-2'});
  assert.deepEqual(h.ui.threads.children.map(option => option.value), ['', 'ticket-b']);

  h.confirmResult = false;
  h.ui.threads.value = 'ticket-b';
  h.ui.threads.onchange();
  assert.equal(h.ui.disconnect.hidden, true);
  assert.match(h.confirmCalls.at(-1), /本页续接 Codex 会话/);
  h.confirmResult = true;
  h.ui.threads.value = 'ticket-b';
  h.ui.threads.onchange();
  assert.equal(h.ui.disconnect.hidden, false);
  assert.match(h.ui.connection.textContent, /已选 Codex 会话 · 会话 B/);
  assert.match(h.ui.connection.textContent, new RegExp(second.id.slice(-8)));

  h.ui.question.value = '继续会话';
  h.ui.question.oninput();
  h.apiCalls.length = 0;
  h.confirmCalls.length = 0;
  await h.ui.send.onclick();
  await settle(10);
  const estimate = h.apiCalls.find(call => call.operation === 'estimate');
  const start = h.apiCalls.find(call => call.operation === 'start');
  assert.equal(estimate.body.craft, false);
  assert.equal(estimate.body.workflow_chat, true);
  assert.equal(estimate.body.resume, 'ticket-b');
  assert.equal(estimate.body.resume_confirm, true);
  assert.equal('history' in estimate.body, false);
  assert.deepEqual(start.body, {...estimate.body, confirm: true});
  assert.match(h.confirmCalls[0], /追加到 Codex 会话 会话 B/);
  assert.match(h.confirmCalls[0], /原有历史用量另计/);
  assert.match(h.ui.threadStatus.textContent, /上次续接成功/);

  h.ui.disconnect.onclick();
  assert.equal(h.ui.disconnect.hidden, true);
  assert.equal(h.ui.history.textContent, '');
  assert.equal(h.ui.answer.hidden, true);
  assert.match(h.ui.connection.textContent, /已绑定 · 每次独立文字请求/);
});

test('panel internal switch persists, search validates and dispatches, and confirmed reply fills only the fixed draft slot', async () => {
  const draft = {
    calls: [],
    preview: {draft_id: 'draft-1', revision: 2, content: {workflow: 'flow-1', params: {positive: '旧值'}}},
    snapshot() { return this.preview; },
    checkPreview(value) { if (value !== this.preview) throw Error('stale'); },
    async verifyPreview(value) { this.calls.push(['verify', value]); },
    apply(patch, value) { this.calls.push(['apply', patch, value]); },
  };
  const h = await panelHarness({
    state: {detail: {id: 'flow-1', prompt_slot: 'positive'}, wf: 'flow-1', sending: false, loading: false},
    positive: '旧值',
    beforeWindow: windowObject => { windowObject.MimiDraft = draft; },
    mappedPrompts: value => ({positive: value.positive}),
  });
  await openPanel(h);
  await selectModel(h, 'api1');
  h.ui.internal.checked = false;
  h.ui.internal.onchange();
  await settle();
  assert.equal(h.internalEnabled, false);
  assert.equal(h.apiCalls.some(call => call.operation === 'internal' && call.body.enabled === false), true);
  assert.equal(h.ui.internal.checked, false);
  h.ui.internal.checked = true;
  h.ui.internal.onchange();
  await settle();
  assert.equal(h.internalEnabled, true);

  let inputEvents = 0;
  h.galQuery.addEventListener('input', () => { inputEvents++; });
  h.ui.question.value = '图库检索';
  h.ui.question.oninput();
  await h.ui.send.onclick();
  await settle(10);
  assert.equal(h.ui.search.hidden, false);
  h.shelf.open = true;
  h.ui.answer.value = '第一行\n第二行';
  h.ui.answer.oninput();
  h.ui.search.onclick();
  assert.match(h.ui.status.textContent, /单行关键词/);
  assert.equal(h.galQuery.value, '');
  h.ui.answer.value = 'x'.repeat(257);
  h.ui.answer.oninput();
  h.ui.search.onclick();
  assert.match(h.ui.status.textContent, /单行关键词/);
  h.ui.answer.value = '双人构图';
  h.ui.answer.oninput();
  h.ui.search.onclick();
  assert.equal(h.shelf.closeCalls, 1);
  assert.equal(h.galQuery.value, '双人构图');
  assert.equal(h.galQuery.focused, true);
  assert.equal(inputEvents, 1);

  h.panel.activate({route: 'gen', label: '创作台'}, {});
  await settle(2);
  await selectModel(h, 'api1');
  h.confirmCalls.length = 0;
  h.routes.poll = body => ({id: body.id, status: 'done', text: '新的正向词', model: 'demo',
    rounds: 1, thinking: '', lookups: [], refs: [], note: '', error: '', cost_error: '',
    calls: [], cost: {}, billing: {}});
  h.ui.question.value = '优化正向词';
  h.ui.question.oninput();
  await h.ui.send.onclick();
  await settle(10);
  assert.match(h.confirmCalls[0], /可回填 · instance-a · flow-1 · draft-1 · 修订 2/);
  assert.equal(h.ui.apply.hidden, false);
  h.confirmResult = true;
  await h.ui.apply.onclick();
  assert.equal(h.ui.apply.hidden, true);
  assert.equal(h.ui.status.textContent, '已送入创作台，可撤销');
  assert.deepEqual(h.openedTabs, ['gen']);
  assert.deepEqual(draft.calls, [
    ['verify', draft.preview],
    ['apply', {params: {positive: '新的正向词'}}, draft.preview],
  ]);
  assert.match(h.ui.answer.value, /新的正向词/);
  assert.match(h.toasts.at(-1), /已送入创作台/);
});

test('panel attaches learned preferences to prompts and aborts when they change during estimation', async () => {
  const key = JSON.stringify(['mimi', 'assistant-preferences', 1, 'instance-a']);
  const initial = JSON.stringify({enabled: true, rows: [
    {kind: '画风', value: '水彩', label: '水彩修正', count: 2, used: 10},
  ]});
  const h = await panelHarness({initialStorage: {[key]: initial}});
  await openPanel(h);
  await selectModel(h, 'api1');
  assert.match(h.ui.scope.textContent, /水彩修正/);

  let finish;
  h.routes.estimate = () => new Promise(resolve => { finish = resolve; });
  h.ui.question.value = '偏好竞争';
  h.ui.question.oninput();
  const pending = h.ui.send.onclick();
  await settle();
  assert.equal(h.apiCalls.filter(call => call.operation === 'estimate').length, 1);
  assert.match(h.apiCalls.find(call => call.operation === 'estimate').body.prompt, /水彩修正/);
  const changed = JSON.stringify({enabled: true, rows: [
    {kind: '画风', value: '水墨', label: '水墨修正', count: 3, used: 20},
  ]});
  h.storage.setItem(key, changed);
  h.dispatchWindow('storage', {key, storageArea: h.storage});
  await settle(3);
  assert.match(h.ui.scope.textContent, /水墨修正/);
  finish({tokens: 100, cost: {currency: 'CNY', estimated: 0.01}});
  await pending;
  await settle();
  assert.match(h.ui.status.textContent, /偏好.*已变化/);
  assert.equal(h.apiCalls.some(call => call.operation === 'start'), false);

  delete h.routes.estimate;
  await h.ui.send.onclick();
  await settle(10);
  const start = h.apiCalls.find(call => call.operation === 'start');
  assert.ok(start);
  assert.match(start.body.prompt, /水墨修正/);
  assert.doesNotMatch(start.body.prompt, /水彩修正/);
});

test('panel keyboard path closes on Escape and sends once on Ctrl+Enter', async () => {
  const h = await panelHarness();
  await openPanel(h);
  await selectModel(h, 'api1');
  h.ui.question.value = '键盘发送';
  h.ui.question.oninput();
  const prevented = [];
  h.box.onkeydown({
    target: h.ui.question, key: 'Enter', ctrlKey: true, isComposing: false, repeat: false,
    stopPropagation() {}, preventDefault() { prevented.push('send'); },
  });
  await settle(10);
  assert.equal(h.apiCalls.some(call => call.operation === 'start'), true);
  assert.deepEqual(prevented, ['send']);
  h.box.onkeydown({
    target: h.ui.question, key: 'Escape', ctrlKey: false, isComposing: false,
    stopPropagation() {}, preventDefault() { prevented.push('close'); },
  });
  assert.equal(h.box.hidden, true);
  assert.equal(h.launcher.focused, true);
  assert.deepEqual(prevented, ['send', 'close']);
});
