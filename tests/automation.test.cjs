'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const html = read('web/static/index.html');
const jobsSource = read('web/static/jobs.js');
const automationSource = read('web/static/automation.js');

class FakeOption {
  constructor(text = '', value = '') {
    this.tagName = 'OPTION';
    this.textContent = String(text);
    this.value = String(value);
  }
}

class Element {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.title = '';
    this.type = '';
    this.value = '';
    this.text = '';
    this.hidden = false;
    this.disabled = false;
    this.inert = false;
    this.open = false;
    this.selectedIndex = -1;
  }

  get textContent() {
    return this.text + this.children.map(child => child.textContent ?? '').join('');
  }

  set textContent(value) {
    this.children = [];
    this.text = value == null ? '' : String(value);
  }

  append(...items) {
    for (const item of items) if (item != null && item !== false) this.children.push(item);
  }

  replaceChildren(...items) {
    this.children = items.filter(item => item != null && item !== false);
    this.text = '';
    if (this.tagName === 'SELECT') this.value = this.children[0]?.value ?? '';
  }
}

function harness({
  admin = true,
  open = true,
  flows = [],
  runs = [],
  pools = [],
  storage: initialStorage = {},
  onPost: customPost = null,
} = {}) {
  const elements = new Map();
  const posts = [];
  const storage = new Map(Object.entries(initialStorage));
  const state = {detail: null, wf: '', loading: false, admin, authLost: false};
  const collectCalls = [];
  let uuid = 0;

  const el = key => {
    const id = String(key).replace(/^#/, '');
    if (!elements.has(key)) {
      const element = new Element(id.startsWith('flow') || id === 'automation' ? 'div' : 'span');
      if (key === '#automation') {
        element.hidden = true;
        element.open = open;
      }
      if (key === '#flowKind' || key === '#savedFlows') element.tagName = 'SELECT';
      if (key === '#instanceSel') element.value = 'local';
      elements.set(key, element);
      elements.set(id, element);
    }
    return elements.get(key);
  };

  const data = {flows, runs};
  let listCalls = 0;
  const context = vm.createContext({
    state,
    $: el,
    Option: FakeOption,
    document: {createElement: tag => new Element(tag)},
    structuredClone,
    confirm: () => true,
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    crypto: {
      randomUUID() {
        uuid++;
        return `00000000-0000-4000-8000-${String(uuid).padStart(12, '0')}`;
      },
    },
    currentVariant: detail => detail?.variant_field
      ? String(el('#variant')?.value || detail.fields.find(field => field.key === detail.variant_field)?.default || '')
      : '',
    fieldVisibleInVariant: (field, variant) => !field?.variants?.length || field.variants.includes(variant),
    collectParams: (strict, slot) => {
      collectCalls.push({strict, slot});
      return {image: 'placeholder'};
    },
  });
  context.window = context;
  context.agentBridgePanels = {
    localAdmin: () => state.admin,
  };
  context.BridgeSDK = {isAuthLost: () => state.authLost};

  const taskElement = (tag, cls = '', text) => {
    const node = new Element(tag);
    node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  context.taskElement = taskElement;
  context.taskButton = (text, cls, click) => {
    const button = taskElement('button', cls, text);
    button.type = 'button';
    button.onclick = click;
    return button;
  };

  const post = async (url, body) => {
    posts.push({url, body: JSON.parse(JSON.stringify(body))});
    if (customPost) {
      const result = await customPost(url, body, harness);
      if (result !== undefined) return result;
    }
    if (body.action === 'list') return structuredClone(data);
    if (body.action === 'pools') return {pools: structuredClone(pools)};
    if (body.action === 'lookup') return {flow_id: null};
    if (body.action === 'save') return {accepted: true};
    if (body.action === 'run') return {accepted: true};
    return {accepted: true};
  };
  context.post = post;

  vm.runInContext(automationSource, context, {filename: 'automation.js'});
  return {
    context,
    state,
    el,
    storage,
    posts,
    data,
    collectCalls,
    automation: context.window.MimiAutomation,
    listCalls: () => listCalls,
    taskElement,
  };
}

const flush = async (turns = 12) => {
  for (let index = 0; index < turns; index++) {
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
  }
};

async function waitFor(condition, label, timeout = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (condition()) return;
    await flush(1);
  }
  throw new Error('waitFor timeout: ' + label);
}

test('main entry exposes one automation panel and loads jobs before automation before gallery', () => {
  for (const id of [
    'automation', 'flowNotice', 'flowRuns', 'savedFlows', 'runFlow', 'copyFlow',
    'removeFlow', 'flowSummary', 'flowWatch', 'flowRoot', 'toggleWatch', 'watchState',
    'flowEditor', 'flowName', 'flowSteps', 'flowKind', 'flowImageSlot', 'flowPool',
    'flowThreshold', 'flowMinimum', 'flowUnit', 'addStep', 'saveFlow',
  ]) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `markup must expose ${id} once`);
  }
  assert.match(html, /<details class="card generation-batches" id="automation" hidden>/);
  const jobs = html.indexOf('<script src="/static/jobs.js" defer></script>');
  const automation = html.indexOf('<script src="/static/automation.js" defer></script>');
  const gallery = html.indexOf('<script src="/static/gallery.js" defer></script>');
  assert.ok(jobs >= 0 && automation > jobs && gallery > automation, 'classic script order');
  assert.match(jobsSource, /if\(typeof window !== 'undefined' && window\.MimiAutomation\) reads\.push\(window\.MimiAutomation\.refresh\);/);
  assert.match(automationSource, /return \{refresh\};/);
  assert.match(read('tools/source_release.py'), /GROUPS\['web\/static'\] \+= ' automation\.js'/);
  assert.match(read('tools/source_release.py'), /GROUPS\['tests'\] \+= ' automation\.test\.cjs'/);
});

test('automation panel is local-admin gated, lazy until opened, and uses the plugin route', async () => {
  const h = harness({admin: false, open: false});
  await h.automation.refresh();
  assert.equal(h.el('#automation').hidden, true);
  assert.equal(h.posts.length, 0);

  h.state.admin = true;
  await h.automation.refresh();
  assert.equal(h.el('#automation').hidden, false);
  assert.equal(h.posts.length, 0, 'closed details stays lazy');

  h.el('#automation').open = true;
  h.data.flows = [{
    flow_id: 'flow-1',
    name: '夜行流程',
    target: 'local',
    steps: [{kind: 'generate', workflow: 'moss', file_slot: 'input_image'}],
  }];
  await h.automation.refresh();
  assert.deepEqual(h.posts.at(-1), {url: '/api/batch/flow', body: {action: 'list'}});
  assert.equal(h.el('#savedFlows').children[0].textContent, '夜行流程 · local');
  assert.equal(h.el('#savedFlows').children[0].value, 'flow-1');
  assert.equal(h.el('#runFlow').hidden, true);
  assert.equal(h.el('#flowWatch').hidden, false);
  assert.match(h.el('#flowSummary').textContent, /生成 · moss · 监听 → input_image/);

  h.state.authLost = true;
  await h.automation.refresh();
  assert.equal(h.el('#automation').hidden, true);
  assert.equal(h.posts.length, 1, 'auth loss suppresses refresh');
});

test('failed run diagnostics expose the file, static-image and workflow preflight guidance', async () => {
  const cases = [
    ['too_large', '请检查文件大小，二倍放大仅支持 800 万像素以内的静态图片'],
    ['FileNotFoundError', '找不到文件，请检查原文件和目录是否仍在原位置'],
    ['workflow_validation_failed', '工作流预检未通过，请检查原实例连接和工作流节点'],
    ['flow_backlog', '已有 8 项待处理，完成或停止后自动继续监听'],
  ];
  const runs = cases.map(([reason], index) => ({
    run_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    name: `诊断 ${index + 1}`,
    target: 'local',
    position: 0,
    total: 1,
    kind: 'images',
    state: 'failed',
    reason,
    history: [],
    replacements: index === 0 ? [{slot: 'unet', original: 'a.safetensors', selected: 'b.safetensors'}] : [],
    version: 1,
  }));
  const h = harness({runs});
  await h.automation.refresh();
  const text = h.el('#flowRuns').textContent;
  for (const [reason, guidance] of cases) assert.ok(text.includes(guidance), `${reason}: ${guidance}`);
  assert.match(text, /检查正式图片数/);
  assert.match(text, /unet · a\.safetensors → b\.safetensors/);
});

test('flow builder exposes image-count conditions, filters image slots, and saves ordered steps', async () => {
  let saved = null;
  const h = harness({
    pools: [{id: 'pool-1', label: '池一', count: 2}],
    onPost: async (url, body) => {
      if (body.action === 'list') return {flows: saved ? [saved] : [], runs: []};
      if (body.action === 'save') {
        saved = {
          flow_id: body.flow_id,
          name: body.name,
          target: body.target,
          steps: body.steps.map(step => ({...step, params: undefined})),
        };
        return {accepted: true};
      }
      return undefined;
    },
  });
  h.state.wf = 'moss';
  h.state.detail = {
    variant_field: 'mode',
    fields: [
      {key: 'mode', type: 'select', default: 'a'},
      {key: 'image', type: 'image', label: '输入图', variants: ['a']},
      {key: 'only_b', type: 'image', label: '仅 B', variants: ['b']},
      {key: 'hidden_image', type: 'image', label: '隐藏图', hidden: true},
    ],
  };
  h.el('#variant').value = 'a';
  await h.automation.refresh();

  h.el('#flowKind').value = 'generate';
  await h.el('#flowKind').onchange();
  assert.equal(h.el('#flowImageSlot').hidden, false);
  assert.deepEqual(h.el('#flowImageSlot').children.map(option => option.textContent), [
    '使用出图页图片',
    '文件触发 → 输入图',
  ]);
  h.el('#flowImageSlot').value = 'image';
  h.el('#addStep').onclick();
  assert.match(h.el('#flowSteps').textContent, /生成 · moss · 监听 → image/);

  h.el('#flowKind').value = 'images';
  await h.el('#flowKind').onchange();
  assert.equal(h.el('#flowThreshold').hidden, false);
  assert.equal(h.el('#flowUnit').textContent, '张正式图片');
  h.el('#flowMinimum').value = '3';
  h.el('#addStep').onclick();
  assert.match(h.el('#flowSteps').textContent, /至少 3 张正式图片/);

  h.el('#flowKind').value = 'tags';
  await h.el('#flowKind').onchange();
  assert.equal(h.el('#flowUnit').textContent, '个不同词条');

  h.el('#flowName').value = '组合流程';
  h.el('#flowName').oninput();
  h.el('#saveFlow').onclick();
  await waitFor(() => {
    const save = h.posts.findIndex(call => call.body.action === 'save');
    return saved !== null && save >= 0 &&
      h.posts.slice(save + 1).some(call => call.body.action === 'list') &&
      h.el('#savedFlows').children.length === 1;
  }, 'save flow refresh');
  const request = h.posts.find(call => call.body.action === 'save').body;
  assert.equal(request.name, '组合流程');
  assert.equal(request.target, 'local');
  assert.match(request.flow_id, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(request.steps, [
    {kind: 'generate', workflow: 'moss', file_slot: 'image', params: {image: 'placeholder'}},
    {kind: 'images', minimum: 3},
  ]);
  assert.match(h.el('#savedFlows').children[0].textContent, /组合流程 · local/);
});

test('run receipts preserve an unknown ID, recover by lookup once, and never double-submit', async () => {
  let lookup = {flow_id: null};
  const runBodies = [];
  let failFirst = true;
  const h = harness({
    flows: [{
      flow_id: 'flow-1',
      name: '回执流程',
      target: 'local',
      steps: [{kind: 'generate', workflow: 'moss'}],
    }],
    onPost: async (url, body) => {
      if (body.action === 'list') return h.data;
      if (body.action === 'lookup') return structuredClone(lookup);
      if (body.action === 'run') {
        runBodies.push(body);
        if (failFirst) {
          failFirst = false;
          throw new Error('网络断开');
        }
        return {accepted: true};
      }
      return undefined;
    },
  });
  await h.automation.refresh();
  h.el('#runFlow').onclick({detail: 2});
  await flush();
  assert.equal(runBodies.length, 0, 'double click is ignored');

  h.el('#runFlow').onclick({detail: 1});
  await waitFor(() => h.el('#flowNotice').textContent.includes('运行待核对 ·'), 'pending receipt notice');
  assert.equal(runBodies.length, 1);
  assert.equal(h.storage.has('mimi.pendingFlow'), true);
  const id = runBodies[0].run_id;
  assert.ok(h.el('#flowNotice').children.some(button => button.textContent === '按原编号重试'));
  assert.ok(h.el('#flowNotice').children.some(button => button.textContent === '结束核对'));

  const retry = h.el('#flowNotice').children.find(button => button.textContent === '按原编号重试');
  await retry.onclick();
  await flush();
  assert.equal(runBodies.length, 2);
  assert.equal(runBodies[1].run_id, id);
  assert.equal(h.storage.has('mimi.pendingFlow'), false);

  h.storage.set('mimi.pendingFlow', JSON.stringify({action: 'run', flow_id: 'flow-1', run_id: id}));
  lookup = {flow_id: 'flow-1'};
  await h.automation.refresh();
  assert.equal(h.el('#flowNotice').textContent, '已核对运行记录 · ' + id);
  assert.equal(h.storage.has('mimi.pendingFlow'), false);

  h.storage.set('mimi.pendingFlow', '{broken');
  const runsBefore = runBodies.length;
  h.el('#runFlow').onclick({detail: 1});
  assert.match(h.el('#flowNotice').textContent, /无法保存运行编号 · 本机运行编号损坏/);
  assert.equal(runBodies.length, runsBefore, 'corrupt receipt blocks submission');
});
