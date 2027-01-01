const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(require.resolve('../plugins/training/static/index.html'), 'utf8');
const script = fs.readFileSync(require.resolve('../plugins/training/static/app.js'), 'utf8');
const sdk = fs.readFileSync(require.resolve('../../web/static/bridge-sdk.js'), 'utf8');
const bindings = fs.readFileSync(require.resolve('../../web/static/agent-bindings.js'), 'utf8');
const ref = {scope:'lib', resource_id:'r1', version:'v1'};
const config = {base:'base.safetensors', arch:'sd15', epochs:5, rank:16, learning_rate:0.0001, resolution:512};

class Node {
  constructor(tag, text = '', value = '') {
    this.tag = tag;
    this.textContent = text;
    this.value = value;
    this.children = [];
  }
  showModal() { this.open = true; }
  addEventListener() {}
  add(option) { this.append(option); }
  appendChild(node) { this.append(node); return node; }
  get firstChild() { return this.children[0]; }
  removeChild(node) { this.children.splice(this.children.indexOf(node), 1); }
  scrollIntoView() {}
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) {
    this.children = nodes;
    if (this.tag === 'select') this.value = nodes[0]?.value || '';
  }
  setAttribute(name, value) { this[name] = value; }
  getContext() { return {drawImage() {}}; }
  toDataURL(type) { return 'data:' + type + ';base64,AA=='; }
  find(text) {
    if (this.textContent === text) return this;
    for (const node of this.children) {
      const found = node.find?.(text);
      if (found) return found;
    }
  }
}
async function panel(extra = {}) {
  const nodes = {}, calls = [], events = [], listeners = {}, prompts = [], viewerCalls = [];
  for (const match of html.matchAll(/<(\w+) [^>]*id="(\w+)"[^>]*>/g)) {
    const node = nodes[match[2]] = new Node(match[1]);
    for (const field of match[0].matchAll(/(value|min|max|step)="([^"]+)"/g)) node[field[1]] = field[2];
  }
  const data = {id:'d', revision:1, name:'<sample>', config,
    items:[{...ref, caption:'人工草稿', confirmed:false}, {...ref, version:'v2', confirmed:true, caption:'保留'}]};
  const state = {instance:'demo', sets:[{id:'d', name:data.name, revision:1, confirmed:1, count:2}],
    backend:{enabled:true, available:true, bases:[config.base], arches:['sd15']}, active:false, jobs:[], ...extra};
  const api = {
    state:() => state, status:() => state, read:() => data,
    models:() => ({items:['wd']}), settings:() => ({models:[{id:'m', model:'vision', url:'https://example.invalid'}]}),
    inspect:() => ({has_transparency:true, items:[{name:'white_background', score:0.9},
      {name:'character', character:true, score:0.8}, {name:'tag', score:0.36}]}),
    suggest:body => {
      data.revision++;
      data.items.find(item => item.version === body.ref.version).suggestion = body.suggestion;
      return data;
    },
    save:body => ({...body, id:'d', revision:body.revision + 1})
  };
  const host = {location:{origin:'http://localhost'}, CustomEvent:class {
    constructor(type, {detail}) { this.type = type; this.detail = detail; }
  }, dispatchEvent:event => events.push(event),
  postMessage:(message, targetOrigin) => events.push({...message, targetOrigin})};
  const context = {
    location:host.location, URL, URLSearchParams, AbortController, crypto:require('node:crypto').webcrypto,
    window:{parent:host, addEventListener:(type, fn) => { listeners[type] = fn; }},
    document:{getElementById:id => nodes[id], createElement:tag => new Node(tag)},
    Option:class extends Node { constructor(text, value) { super('option', text, value); } },
    BridgeSDK:{api:async (path, options = {}) => {
      const op = path.split('?')[0].split('/').pop();
      const body = options.body && JSON.parse(options.body);
      calls.push({path, op, body, timeout:options.timeout});
      return structuredClone(await api[op](body));
    }},
    confirm:message => { prompts.push(message); return true; },
    fetch:async path => { calls.push({path, op:'original'}); return {ok:true, blob:() => ({})}; },
    createImageBitmap:() => ({width:100, height:100, close() {}}), setTimeout:fn => setImmediate(fn)
  };
  const timers = {
    setTimeout(fn, delay) { context.tick = fn; context.delay = delay; return 1; },
    clearTimeout() { context.stopped = true; }
  };
  vm.runInNewContext(sdk, timers);
  context.BridgeSDK.createPoller = timers.BridgeSDK.createPoller;
  vm.runInNewContext(bindings, context);
  context.BridgeAgentBindings = context.window.BridgeAgentBindings;
  context.__loadViewer = async () => ({
    openViewer: async (items, index, trigger) => {
      viewerCalls.push({items, index, trigger});
      return true;
    },
  });
  vm.runInNewContext(
    script.replace("await import('/static/library-viewer.js')", 'await __loadViewer()'),
    context);
  await new Promise(resolve => setImmediate(resolve));
  return {nodes, calls, events, listeners, context, prompts, state, api, data, viewerCalls};
}

test('authoritative state publishes to the same-origin host and stops on panel exit', async () => {
  const {events, context, listeners, calls} = await panel({active:true});
  assert.equal(events[0].type, 'mimi:resourceload');
  assert.equal(events[0].targetOrigin, 'http://localhost');
  assert.deepEqual({...events[0].detail}, {instance:'demo', active:true});
  listeners.pagehide();
  assert.equal(context.stopped, true);
  assert.ok(events.every(event => event.detail.active));
  assert.deepEqual(calls.map(r => r.op), ['state', 'status']);
});

test('running panel checks lightweight status and reads the ledger on completion', async () => {
  const {calls, context, events, state} = await panel({active:true, jobs:[{state:'running'}]});
  assert.equal(context.delay, 4000);
  assert.deepEqual(calls.map(r => r.op), ['state', 'status']);
  state.active = false;
  state.jobs[0].state = 'completed';
  await context.tick();
  assert.deepEqual(calls.map(r => r.op), ['state', 'status', 'status', 'state']);
  assert.equal(events.at(-1).detail.active, false);
  assert.equal(context.stopped, true);
});

test('selected collection stays bound across indexed and direct search', async () => {
  const {nodes, calls, api} = await panel();
  api.facets = () => ({collections:['示例集']});
  api.assets = () => ({scope:'lib', items:[]});
  await nodes.collections.onclick();
  nodes.collection.value = '示例集';
  await nodes.collection.onchange();
  const params = calls.filter(row => row.op === 'assets').map(row => new URLSearchParams(row.path.split('?')[1]));
  assert.equal(JSON.parse(params[0].get('filters')).collection, '示例集');
  assert.equal(params[1].get('collection'), '示例集');
});

test('indexed search, manual editing, stale version refusal and explicit start', async () => {
  const {nodes, calls, api, context} = await panel();
  api.assets = () => ({items:[{...ref, kind:'image'}], next_cursor:'next', scope:'lib'});
  nodes.query.value = 'sky';
  await nodes.search.onclick();
  await nodes.more.onclick();
  assert.match(calls.at(-1).path, /cursor=next/);
  await nodes.library.find('加入').onclick();
  nodes.name.value = 'set';
  nodes.base.value = config.base;
  const body = nodes.items.children[0].children[1];
  const caption = body.children[1];
  caption.value = 'sky';
  caption.oninput();
  const check = body.children.at(-1).children[0].children[0];
  check.checked = true;
  check.onchange();
  api.save = () => { throw Error('版本冲突'); };
  await nodes.save.onclick();
  assert.equal(nodes.notice.textContent, '版本冲突');
  assert.equal(caption.value, 'sky');
  api.save = body => ({...body, id:'d', revision:1});
  await nodes.save.onclick();
  assert.deepEqual(calls.at(-2).body.items, [{...ref, caption:'sky', confirmed:true}]);
  api.start = () => ({});
  context.confirm = () => false;
  await nodes.start.onclick();
  assert.equal(calls.some(r => r.op === 'start'), false);
  context.confirm = () => true;
  await Promise.all([nodes.start.onclick(), nodes.start.onclick()]);
  const starts = calls.filter(r => r.op === 'start');
  assert.equal(starts.length, 1);
  assert.match(starts[0].body.operation_id, /^[a-f0-9]{32}$/);
  assert.equal(starts[0].body.instance, 'demo');
});

test('local suggestions filter transparent backgrounds and preserve manual captions and exact versions', async () => {
  const {nodes, calls, data, prompts} = await panel();
  await nodes.open.onclick();
  await nodes.models.onclick();
  nodes.skipBackground.checked = true;
  await nodes.suggest.onclick();
  assert.match(prompts[0], /WD14.*wd/);
  assert.match(calls.find(r => r.op === 'original').path, /scope=lib&resource_id=r1&version=v1/);
  assert.match(calls.find(r => r.op === 'inspect').body.image, /^data:image\/png/);
  const suggestions = calls.filter(r => r.op === 'suggest');
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].body.suggestion, 'tag');
  assert.deepEqual(suggestions[0].body.ref, ref);
  assert.equal(data.items[0].caption, '人工草稿');
  await nodes.open.onclick();
  await nodes.suggest.onclick();
  assert.equal(calls.filter(r => r.op === 'inspect').length, 1);
});

test('remote analysis needs explicit scope confirmation and checkpoints before interruption', async () => {
  const {nodes, calls, api, data, context, prompts} = await panel();
  data.items[1].confirmed = false;
  await nodes.open.onclick();
  await nodes.models.onclick();
  nodes.model.value = '1';
  nodes.context.value = '统一称呼';
  context.confirm = () => false;
  await nodes.suggest.onclick();
  assert.equal(calls.some(r => r.op === 'original'), false);
  context.confirm = text => { prompts.push(text); return true; };
  let index = 0;
  api.start = () => ({id:++index});
  api.poll = body => body.id === 1 ? {status:'done', text:'cloud'} : {status:'error', error:'中断'};
  await nodes.suggest.onclick();
  assert.match(prompts[0], /vision.*example.invalid[\s\S]*2 张[\s\S]*统一称呼/);
  assert.deepEqual(calls.filter(r => r.op === 'start').map(r => r.body.prompt), ['统一称呼', '统一称呼']);
  assert.equal(data.items[0].suggestion, 'cloud');
  assert.equal(data.items[1].suggestion, undefined);
  assert.match(nodes.notice.textContent, /已保存 1.*中断/);
  api.poll = () => ({status:'done', text:'sky'});
  await nodes.suggest.onclick();
  assert.deepEqual(calls.filter(r => r.op === 'suggest').map(r => r.body.revision), [1, 2]);
});

test('job recovery, cancellation, installation and versioned cache cleanup', async () => {
  const jobs = ['receipt_unknown','running','completed'].map((state, index) => ({state,
    operation_id:String(index), revision:1, created:1, name:'set', sha256:'abc'}));
  const {nodes, api, calls} = await panel({jobs});
  for (const [op, title] of [['resolve','核对进程'], ['cancel','取消训练'], ['register','核对并安装']]) {
    api[op] = () => ({});
    await nodes.jobs.find(title).onclick();
    assert.equal(calls.at(-2).op, op);
    assert.equal(calls.at(-2).body.confirm, true);
    assert.equal(calls.at(-1).op, 'state');
  }
  assert.equal(calls.at(-2).timeout, 240000);
  api.usage = () => ({entries:2, bytes:20, reclaimable:10, revision:'v'});
  api.clear = () => ({entries:1, bytes:10, reclaimable:0, revision:'w'});
  await nodes.usage.onclick();
  await nodes.clear.onclick();
  assert.deepEqual(calls.at(-1).body, {instance:'demo', revision:'v', confirm:true});
  assert.equal(nodes.clear.disabled, true);
});

test('unsynced index falls back to original-bearing library rows, retaining the version', async () => {
  const {nodes, calls, api, viewerCalls} = await panel();
  let page = 0;
  api.assets = () => ({scope:'lib', items:page++ ? [{...ref, has_original:true}, {has_original:false}] : []});
  await nodes.search.onclick();
  assert.equal(nodes.direct.checked, true);
  assert.match(calls.at(-1).path, /offset=0/);
  assert.equal(nodes.library.children.length, 1);
  await nodes.library.find('加入').onclick();
  const preview = nodes.items.children[0].children[0];
  await preview.onclick();
  assert.equal(viewerCalls.length, 1);
  assert.equal(viewerCalls[0].index, 0);
  assert.equal(viewerCalls[0].trigger, preview);
  const opened = Array.from(viewerCalls[0].items);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].title, 'lib · r1 · v1');
  assert.equal(opened[0].scene, 'material');
  assert.match(opened[0].src, /original.*version=v1/);
  assert.match(preview.children[0].src, /version=v1&size=320/);
  assert.equal(nodes.viewer, undefined);
});

test('training page loads the shared viewer on demand and keeps frozen result versions', () => {
  assert.match(html, /<script type="module" src="\/static\/library-viewer\.js"><\/script>/);
  assert.doesNotMatch(html, /id="viewer"/);
  assert.match(script, /openViewer\(\[\{title:label\(item\),src,scene:'material'\}\],0,preview\)/);
  assert.equal(script.includes('关闭原图'), false);
  assert.match(html, /id="snapshot"/);
});

test('snapshot is independent of the editing form and displays the installed collection', async () => {
  const {nodes, calls, api, data, state} = await panel({jobs:[{operation_id:'job', name:'set', revision:1,
    created:1, state:'completed', registered:'output.safetensors', collection:'source set'}]});
  api.snapshot = () => data;
  nodes.name.value = '未保存';
  await nodes.jobs.find('查看快照').onclick();
  assert.deepEqual(calls.at(-1).body, {operation_id:'job', instance:'demo'});
  assert.ok(nodes.jobs.find('素材集合 · source set'));
  assert.ok(nodes.snapshot.find('人工草稿'));
  assert.ok(nodes.snapshot.find('lib · r1 · v2'));
  assert.equal(nodes.name.value, '未保存');
  api.register = () => { state.jobs[0].recorded = true; return state.jobs[0]; };
  await nodes.jobs.find('补登记到素材库').onclick();
  assert.deepEqual(calls.at(-2).body, {operation_id:'job', instance:'demo', confirm:true});
  assert.equal(nodes.jobs.find('补登记到素材库'), undefined);
});

test('resource collection and picture show frozen results without the training panel', async () => {
  const nodes = new Map();
  const viewerCalls = [];
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id, new Node('div'));
    return nodes.get(id);
  }
  const context = vm.createContext({URL, URLSearchParams,
    location:{pathname:'/plugin/intake/', origin:'http://localhost', href:'http://localhost/plugin/intake/'},
    addEventListener() {},
    BridgeSDK:{safeUrl:url => /^https?:/.test(String(url)) ? '' : String(url)},
    __loadViewer:async () => ({openViewer:async (items, index, trigger) => {
      viewerCalls.push({items, index, trigger});
      return true;
    }}),
    document:{body:new Node('body'), createElement:tag => new Node(tag), getElementById:byId, querySelectorAll:() => []},
    Option:class extends Node { constructor(label, value) { super('option', label, value); } }});
  context.window = context.parent = context;
  for (const name of ['logic', 'app-core', 'app-styles', 'app-ingest', 'app-manage']) {
    const file = require.resolve('../../plugins/intake/static/' + name + '.js');
    let source = fs.readFileSync(file, 'utf8');
    if (name === 'app-core') source = source.replace(
      "await import('/static/library-viewer.js')", 'await __loadViewer()');
    vm.runInContext(source, context, {filename:file});
  }
  const registration = {operation_id:'op', count:2, collection:'sample', dataset:{id:'d', name:'study', revision:3, config},
    result:{name:'trained.safetensors', version:'a'.repeat(64)}};
  const asset = {...ref, id:4, tags:['manual'], collections:['sample'], has_original:true, preview_ready:true,
    variants:[{role:'original'}, {role:'preview'}],
    registrations:[{...registration, caption:'<night>', position:1, confirmed:true}]};
  context.api = async path => {
    assert.ok(path.startsWith('/api/intake/assets'));
    if (path.endsWith('/facets')) return {collections:['sample']};
    if (path.includes('id=4')) return asset;
    return {items:[asset], registration:path.includes('collection=sample') ? registration : null};
  };
  byId('asset-collection').value = 'sample';
  await context.loadAssets();
  assert.ok(byId('asset-registration').find('炼制结果 · study · v3 · 训练时 2 张'));
  assert.ok(byId('asset-list').firstChild, byId('asset-status').textContent);
  await byId('asset-list').firstChild.onclick();
  const body = byId('asset-body');
  assert.ok(body.find('用此例图另存补录'), byId('asset-feedback').textContent);
  for (const label of ['炼制结果 · study · v3 · 第 1 / 2 张', '<night>', 'manual', 'trained.safetensors', 'a'.repeat(64)]) {
    assert.ok(body.find(label), label + ' ' + byId('asset-feedback').textContent);
  }
  const originalView = body.find('查看原图');
  assert.ok(originalView);
  await originalView.onclick();
  assert.equal(viewerCalls.length, 1);
  const openedAsset = Array.from(viewerCalls[0].items);
  assert.equal(viewerCalls[0].index, 0);
  assert.equal(viewerCalls[0].trigger, originalView);
  assert.equal(openedAsset[0].title, '资源 #4 原图');
  assert.equal(openedAsset[0].scene, 'material');
  assert.equal(openedAsset[0].src, '/api/intake/assets/original?scope=lib&resource_id=r1&version=v1');
  await context.openPreview('/api/gallery/thumb?scope=lib&relative=a.png&size=640', '图库图', 'gallery', originalView);
  await context.openPreview('/api/progress/image?id=one', '任务图', 'task', originalView);
  assert.deepEqual(Array.from(viewerCalls.slice(1), call => call.items[0].scene), ['gallery', 'task']);
  assert.deepEqual(Array.from(viewerCalls.slice(1), call => call.trigger), [originalView, originalView]);
  const beforeInvalid = viewerCalls.length;
  await context.openPreview('https://outside.invalid/image.png', '外链', 'material', originalView);
  assert.equal(viewerCalls.length, beforeInvalid);
  byId('asset-collection').value = '';
  await context.loadAssets();
  assert.equal(byId('asset-registration').children.length, 0);
});

test('changed instance and cancelled remote runs never store a suggestion', async () => {
  const {nodes, calls, api, state} = await panel();
  await nodes.open.onclick();
  await nodes.models.onclick();
  nodes.model.value = '1';
  state.instance = 'other';
  await nodes.suggest.onclick();
  assert.equal(calls.some(r => r.op === 'original'), false);
  state.instance = 'demo';
  api.start = () => ({id:'run'});
  api.poll = () => {
    nodes.stop.onclick();
    return {status:'running'};
  };
  await nodes.suggest.onclick();
  assert.equal(calls.filter(r => r.op === 'poll').at(-1).body.stop, true);
  assert.equal(calls.some(r => r.op === 'suggest'), false);
});

test('a lost start response reuses the submission id until the task is observed', async () => {
  const {nodes, calls, data, api} = await panel();
  data.items[0].confirmed = true;
  api.start = () => { throw Error('请求超时'); };
  await nodes.open.onclick();
  await nodes.start.onclick();
  await nodes.start.onclick();
  const attempts = calls.filter(r => r.op === 'start');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].body, attempts[1].body);
});
