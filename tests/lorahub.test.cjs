'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {Script} = require('node:vm');
const base = join(__dirname, '..', 'plugins', 'lora_hub', 'static');
const L = require(join(base, 'logic.js'));
const id = 'a'.repeat(64), rel = '人物/A.safetensors';
const row = {id, rel, favorite: false, manager: {id}};
const origin = 'http://127.0.0.1:19001';
const tick = () => new Promise(setImmediate);

test('static entry, classic script and element references', () => {
  const html = readFileSync(join(base, 'index.html'), 'utf8');
  const script = readFileSync(join(base, 'app.js'), 'utf8');
  new Script(script);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [,key] of script.matchAll(/(?:\$|click)\('([^']+)'/g)) assert.ok(ids.includes(key), key);
  assert.ok(readFileSync(join(base, 'app.css'), 'utf8').includes('@media'));
  assert.doesNotMatch(script, /innerHTML|\/api\/run|parent\.document/);
});

test('local index, duplicate filters, SHA and relative path validation', () => {
  assert.equal(L.listQuery().mode, 'auto');
  assert.equal(L.listQuery({duplicates:true}).duplicates, true);
  assert.throws(() => L.listQuery({}, 0, 101));
  assert.equal(L.localItem(row).name, rel);
  for (const s of ['../x', 'NUL.bin', 'a//x', 'C' + ':/x', 'a./b', '/x', 'a\\b']) assert.equal(L.relative(s), false);
  assert.throws(() => L.localItem({...row, missing:true}));
  assert.throws(() => L.localItem({...row, id:'short'}));
});

test('native manager requires independent literal HTTP loopback and exact path', () => {
  const url = 'http://127.0.0.1:19002/loras';
  assert.equal(L.managerUrl(url, origin), url);
  for (const raw of [origin+'/loras', url+'?x', url+'#fragment', 'http://localhost:19002/loras', 'http://user@127.0.0.1:19002/loras','https://example.org/loras']) assert.equal(L.managerUrl(raw, origin), '');
  assert.equal(L.previewUrl('data:image/svg+xml;base64,AAA='), '');
  assert.equal(L.previewUrl('data:image/webp;base64,AAA='), 'data:image/webp;base64,AAA=');
});

test('HTTPS templates encode only a single query or path placeholder', () => {
  assert.equal(L.searchUrl('https://example.org/?q={q}', 'a &b'), 'https://example.org/?q=a%20%26b');
  for (const s of ['http://example.org/{q}', 'https://{q}.org/', 'https://' + 'u:p@example.org/{q}', 'https://example.org/#{q}', 'https://example.org/{q}/{q}']) assert.throws(() => L.searchUrl(s, 'x'));
});

test('manager actions bind snapshot, verified version and local favorite only', () => {
  const m = {snapshot:'snap', ready:true};
  assert.deepEqual(L.managerAction(m, 'favorite', row), {action:'favorite', snapshot:'snap', id, favorite:false, confirm:true});
  assert.throws(() => L.managerAction(m, 'relink', row));
  assert.throws(() => L.managerAction({...m,ready:false}, 'scan'));
  assert.equal(L.managerAction(m, 'relink', {...row,sources:[{provider:'civitai',model_id:1,version_id:2,matched_by:'sha256'}]}).id, id);
});

test('style groups preserve disabled entries, order and zero weights atomically', () => {
  const items = [{id,rel,model_weight:0,clip_weight:0,active:false},{id,rel,model_weight:0.8,clip_weight:0}];
  const rows = L.fromGroup({items});
  assert.deepEqual(JSON.parse(L.exportStack(rows)).items,rows);
  assert.deepEqual(L.stackPayload(rows)[0], {id,strength:0,clipStrength:0,active:false});
  assert.throws(() => L.fromGroup({items:[...items,{error:'missing'}]}));
  assert.throws(() => L.stackPayload([{...rows[0],strength:Infinity}]));
  assert.throws(() => L.resolveResult({items:[]},rows));
});

test('status GET, POST jobs, no replay after an unknown result', async () => {
  const requests = [], answers = [{configured:true},{job:'j'}, {state:'running'}, {state:'done',result:42}, {job:'k'}, {state:'error',error:{code:'stale',message:'expired'}}];
  const api = L.client(async (path, o) => {
    assert.equal(o.redirect,'error');
    requests.push([path.split('/').pop(),o.method]);
    return {ok:true, json:async () => ({ok:true,data:answers.shift()})};
  },{interval:0});
  await api.call('status');
  assert.equal(await api.run('scan'),42);
  await assert.rejects(api.run('manager'), {code:'stale'});
  assert.deepEqual(requests,[['status','GET'],['scan','POST'],['job','POST'],['job','POST'],['manager','POST'],['job','POST']]);
});

test('sequential 2 MiB chunks, bare base64, finish never installs', async () => {
  const file = new Blob([new Uint8Array(2*1024*1024+3)]);
  file.name = 'local.safetensors';
  const offsets = [];
  const api = {async call(route, body) {
    if (route==='begin') return {upload:'u'};
    assert.equal(route,'chunk');
    assert.equal(body.upload,'u');
    assert.doesNotMatch(body.data,/data:|,/);
    offsets.push([body.offset,Buffer.from(body.data,'base64').length]);
  }, async run(route, body) {
    assert.equal(route,'finish');
    assert.deepEqual(body,{upload:'u'});
    return {id, size:file.size, duplicate:true};
  }};
  const result = await L.stageFile(api, file, {controller:new AbortController()}, () => {});
  assert.equal(result.duplicate,true);
  assert.deepEqual(offsets,[[0,2097152],[2097152,3]]);
  assert.throws(() => L.validateFile({name:file.name,size:4*1024**3+1}));
});

function libraryPanel() {
  const elements = new Map(), calls = [], observers = [];
  function element() {
    return {
      value: '', checked: false, children: [], dataset: {}, listeners: {}, classList: {toggle() {}},
      setAttribute() {}, removeAttribute() {}, querySelectorAll() { return []; },
      addEventListener(name, handler) { this.listeners[name] = handler; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      get childNodes() { return this.children; },
    };
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const h = {get, calls, now: 1_000_000, revision: 'first'};
  const client = {
    async call(route, query) {
      calls.push([route, query]);
      if (route === 'status') return {configured: true, manager: {}};
      assert.equal(route, 'list');
      return {revision: h.revision, items: [{...row, name: h.revision}], total: 1};
    },
    run(route, body) {
      calls.push([route, body]);
      return new Promise((resolve, reject) => { h.finish = resolve; h.fail = reject; });
    }
  };
  const document = h.document = {...element(), body: element(), getElementById: get, createElement: element,
    createElementNS: element, querySelector() {}, hidden: false};
  const window = {...element(), fetch() {}, LoRAHubLogic: {...L, client: () => client},
    BridgeSDK: {createPoller(task) { h.poll = task; task(); return {stop() {}}; }}};
  window.parent = window;
  class Observer {
    constructor(callback) { this.callback = callback; }
    observe(target) { if (target === document.body) observers.push(this.callback); }
    unobserve() {}
  }
  new Script(readFileSync(join(base, 'app.js'), 'utf8')).runInNewContext({window, document, location: {origin},
    URL, Option: class {}, HTMLIFrameElement: class {}, IntersectionObserver: Observer, Date: class extends Date { static now() { return h.now; } },
    setTimeout() {}, clearTimeout() {}});
  h.visible = value => observers.forEach(fn => fn([{isIntersecting: value}]));
  h.visible(true);
  return h;
}

test('library serves the saved page first, keeps it through scans and skips unchanged revisions', async () => {
  const h = libraryPanel();
  await tick();
  assert.deepEqual(h.calls.map(([route]) => route), ['status', 'list', 'scan']);
  assert.equal(h.calls.at(-1)[1].background, true);
  const card = h.get('results').children[0];
  assert.equal(card.className, 'model');
  h.get('all').checked = true;
  await h.get('all').listeners.change();
  h.get('q').value = 'unsubmitted';
  h.finish({revision: h.revision, changed: false});
  await tick();
  assert.equal(h.get('results').children[0], card);
  h.now += 61_000;
  const pending = h.poll();
  await tick();
  assert.equal(h.calls.at(-1)[0], 'scan');
  assert.equal(h.get('results').children[0], card);
  h.revision = 'second';
  h.finish({revision: h.revision, changed: true});
  await pending;
  assert.notEqual(h.get('results').children[0], card);
  assert.equal(h.get('selected').textContent, '已选 1');
  assert.equal(h.calls.at(-1)[1].q, '');
  assert.equal(h.get('q').value, 'unsubmitted');
  h.visible(false);
  h.now += 61_000;
  await h.poll();
  assert.equal(h.calls.filter(([route]) => route === 'scan').length, 2);
});

test('library keeps cached models after a failed automatic scan and permits a manual refresh', async () => {
  const h = libraryPanel();
  await tick();
  const card = h.get('results').children[0];
  h.fail(new Error('目录不可读'));
  await tick();
  assert.equal(h.get('results').children[0], card);
  assert.match(h.get('indexStatus').textContent, /目录不可读/);
  const manual = h.get('scan').listeners.click();
  await tick();
  assert.equal(h.calls.at(-1)[0], 'scan');
  assert.equal(h.calls.at(-1)[1]?.background, undefined);
  h.finish({revision: h.revision, changed: false});
  await manual;
  assert.equal(h.get('scan').disabled, false);
  assert.doesNotMatch(h.get('indexStatus').textContent, /目录不可读/);
});

function host(timeout) {
  const sent = [], listeners = new Set();
  const parent = {postMessage(data, dest) { assert.equal(dest,origin); sent.push(data); }};
  const win = {parent, location:{origin}, addEventListener(k,fn){listeners.add(fn);},removeEventListener(k,fn){listeners.delete(fn);}};
  const emit = (data, overrides) => { for (const fn of listeners) fn({source:parent,origin,data,...overrides}); };
  const api = {async call(route, body) {
    assert.equal(route,'resolve');
    assert.deepEqual(body.items,L.stackPayload([L.localItem(row)]));
    return {items:[{...body.items[0],name:rel}]};
  }};
  const send = L.bridge(win,timeout);
  return {sent,listeners,emit,start:() => send(api,[L.localItem(row)],'append')};
}

test('resolve first, exact origin and parent, one-shot nonce, result cleanup', async () => {
  const h = host(1000), pending = h.start();
  assert.equal(h.sent.length,0);
  await tick();
  const ready = {type:'bridge.lora.ready',nonce:'test',workflow:'demo'};
  h.emit(ready,{source:{}}); h.emit(ready,{origin:'http://127.0.0.1:19002'});
  assert.deepEqual(h.sent,[{type:'bridge.lora.request'}]);
  h.emit(ready); h.emit(ready);
  assert.equal(h.sent.length,2);
  assert.deepEqual(h.sent[1],{type:'bridge.lora',nonce:'test',workflow:'demo',mode:'append',items:[{name:rel,strength:1,clipStrength:1,active:true}]});
  h.emit({type:'bridge.lora.result',ok:true});
  await pending;
  assert.equal(h.listeners.size,0);
});

test('timeout cancels late handoff without retry', async () => {
  const h = host(10);
  await assert.rejects(h.start(), {code:'timeout'});
  h.emit({type:'bridge.lora.ready',nonce:'late',workflow:'demo'});
  assert.equal(h.sent.length,1);
  assert.equal(h.listeners.size,0);
});
