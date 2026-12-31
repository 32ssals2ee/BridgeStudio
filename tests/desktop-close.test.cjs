const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const desktop = join(__dirname, '..', 'companions', 'desktop');
const source = readFileSync(join(desktop, 'Desktop.cs'), 'utf8');
const origin = 'http://127.0.0.1:49123';
const tick = () => new Promise(resolve => setImmediate(resolve));

function page(options = {}) {
  const sent = [], calls = [];
  const window = {
    chrome: {webview: {postMessage: message => sent.push(message)}},
    location: {origin, pathname: '/', ...options.location},
    MimiDraft: {async save() { calls.push('save'); return {draft_id:'main', revision:3}; }},
    MimiJobs: {async beforeClose() { calls.push('jobs'); return {accepted:true, active:false}; }},
  };
  window.window = window;
  window.top = options.frame ? {} : window;
  const run = () => {
    const code = readFileSync(join(desktop, 'before-close.js'), 'utf8');
    vm.runInNewContext(code + "('" + origin + "', 'challenge')", window);
  };
  return {window, sent, calls, run};
}

// Run the document-created script with the same origin, per-window proof and navigation ID.
function pointerGate(options = {}) {
  const p = page(options);
  const listeners = {};
  const messages = [];
  class Element {
    constructor(selector) { this.selector = selector; }
    closest(selector) { return this.selector === selector ? this : null; }
  }
  p.window.Element = Element;
  p.window.addEventListener = (type, handler, capture) => {
    if (type === 'click') assert.equal(capture, true);
    listeners[type] = handler;
  };
  p.window.chrome.webview.addEventListener = (type, handler) => messages.push(handler);
  const script = source.split('string PointerGate()')[1].split('return @"')[1].split('";')[0]
    .replaceAll('" + service.Origin.GetLeftPart(UriPartial.Authority) + @"', origin)
    .replaceAll('" + pointerGuard + @"', 'proof');
  vm.runInNewContext(script, p.window);
  function ready(doc) {
    for (const listener of messages) listener({data:'shelf-ready ' + doc});
  }
  function click(selector, trusted = true, caption) {
    const target = new Element(selector);
    target.dataset = {caption};
    let prevented = false, stopped = false;
    listeners.click?.({target, isTrusted:trusted, preventDefault() { prevented = true; },
      stopImmediatePropagation() { stopped = true; }});
    return prevented && stopped;
  }
  return {sent:p.sent, ready, click};
}

test('explicit background is restricted to trusted main-page clicks after navigation', () => {
  const selector = 'button#studioBackground';
  const doc = 'b'.repeat(32);
  for (const options of [{frame:true}, {location:{origin:origin+'0'}}, {location:{pathname:'/plugin/'}}]) {
    const p = pointerGate(options);
    p.ready(doc);
    assert.equal(p.click(selector), false);
    assert.deepEqual(p.sent, []);
  }
  const p = pointerGate({location:{pathname:'/index.html'}});
  assert.equal(p.click(selector), false);
  p.ready(doc);
  assert.equal(p.click(selector, false), true);
  p.click('#studioWindow button[data-caption]', true, 'background');
  assert.deepEqual(p.sent, []);
  assert.equal(p.click(selector), true);
  assert.equal(p.click('#studioExit'), true);
  p.click('#studioWindow button[data-caption]', true, 'close');
  assert.deepEqual(p.sent, ['window-background', 'window-exit', 'window-close'].map(x => x + ' proof ' + doc));
});

test('a close uses the service tray and waits for the main document before release', () => {
  assert.equal(source.includes('new NotifyIcon'), false);
  assert.match(source, /await ConfirmPage/);
  assert.match(source, /service.Detach/);
  assert.match(source, /service.Exit/);
});

test('only the local top-level panel can acknowledge a close', async () => {
  for (const options of [{frame:true}, {location:{origin:origin+'0'}},
      {location:{pathname:'/plugin/studio/'}}, {location:{pathname:'/login'}}]) {
    const p = page(options);
    p.run();
    await tick();
    assert.deepEqual(p.calls, []);
    assert.deepEqual(p.sent, []);
  }
});

test('save and handoff run in order, including an accepted unknown receipt', async () => {
  for (const active of [false, true]) {
    const p = page({location:{pathname:'/index.html'}});
    let saved, accepted;
    p.window.MimiDraft.save = () => new Promise(resolve => { saved = resolve; });
    p.window.MimiJobs.beforeClose = () => new Promise(resolve => { accepted = resolve; });
    p.run();
    assert.equal(accepted, undefined);
    saved({draft_id:'main', revision:2});
    await tick();
    assert.deepEqual(p.sent, []);
    accepted({accepted:true, active, status:'receipt_unknown'});
    await tick();
    assert.deepEqual(p.sent, ['close-result challenge ' + (active ? 'active' : 'idle')]);
  }
});

test('unavailable APIs, rejected saves, invalid answers and unconfirmed handoffs fail closed', async () => {
  for (const change of [
    w => { delete w.MimiDraft; }, w => { delete w.MimiJobs; },
    w => { w.MimiDraft.save = async () => { throw Error('conflict'); }; },
    w => { w.MimiDraft.save = async () => ({draft_id:'',revision:1}); },
    w => { w.MimiDraft.save = async () => ({draft_id:'main',revision:-1}); },
    w => { w.MimiJobs.beforeClose = async () => { throw Error('lost'); }; },
    w => { w.MimiJobs.beforeClose = async () => ({accepted:false,active:true}); },
    w => { w.MimiJobs.beforeClose = async () => ({accepted:true}); },
  ]) {
    const p = page();
    change(p.window);
    p.run();
    await tick();
    assert.deepEqual(p.sent, ['close-result challenge failed']);
    assert.equal(p.calls.includes('jobs'), false);
  }
});

function panelPage(active = false) {
  const p = page();
  const noop = () => {};
  const dialogs = [];
  const element = () => ({dataset:{},setAttribute:noop,removeAttribute:noop,appendChild:noop,children:[],
    append(...items){this.children.push(...items);},remove:noop,
    showModal(){this.open=true;dialogs.push(this);},close(){this.open=false;this.onclose?.();},
    classList:{add:noop,remove:noop}});
  function frame() {
    const node = {...element(),cloneNode:frame,addEventListener(name,fn){this[name]=fn;}};
    node.contentWindow = {location:{replace(path) {
      node.contentDocument = {URL:origin+path,querySelectorAll:()=>[{sheet:true},{sheet:true}],
        documentElement:{getBoundingClientRect:noop,removeAttribute:noop}};
    }}};
    return node;
  }
  const nodes = {panelHost:element(),panelFrame:frame()};
  Object.assign(p.window, {addEventListener:noop,history:{pushState:noop},URL,URLSearchParams,
    watchQueue:noop,clearTimeout,setTimeout:(fn,ms)=>setTimeout(fn,ms).unref(),requestAnimationFrame:fn=>fn(),
    document:{readyState:'loading',body:element(),createElement:element,addEventListener:noop,getElementById:id=>nodes[id],
      querySelector:()=>null,querySelectorAll:()=>[]}});
  p.window.MimiJobs.beforeClose = async () => ({accepted:true,active});
  vm.runInNewContext(readFileSync(join(__dirname,'../web/static/panel.js'),'utf8'),p.window);
  const panels = p.window.agentBridgePanels;
  const refresh = (...ids) => panels.refresh({local_admin:true,panels:ids.map(id=>({id,url:'/plugin/'+id+'/'}))});
  async function close(expected) {
    p.run();await tick();
    assert.deepEqual(p.sent.splice(0),['close-result challenge '+expected]);
  }
  return {...p,panels,refresh,close,dialogs,frame:nodes.panelFrame};
}

test('desktop waits for the current or parked creative document and preserves the job decision', async () => {
  const p = panelPage(true);
  const {panels,close,frame:creative} = p;
  await p.refresh('creative_studio','extractor');
  await close('active');
  panels.open('creative_studio');creative.load();await tick();
  await close('failed');
  let release;
  creative.contentWindow.beforeCreativeClose = () => new Promise(resolve=>{release=resolve;});
  p.run();await tick();
  assert.deepEqual(p.sent,[]);
  release(true);await tick();
  assert.deepEqual(p.sent.splice(0),['close-result challenge active']);
  panels.open('extractor');
  assert.equal(creative.hidden,true);
  creative.contentWindow.beforeCreativeClose = async () => {throw Error('conflict');};
  await close('failed');
  creative.contentWindow.beforeCreativeClose = async () => true;
  await close('active');
  creative.contentWindow.beforeCreativeClose = async () => {
    creative.contentWindow.location.replace('/plugin/creative_studio/');
    return true;
  };
  await close('failed');
});

test('reloading away from toolflow keeps old and stamped receipts until checked', async () => {
  const markers = new Map([['toolflow.adapter','solo'],['toolflow.receipt.empty',''],['other.receipt.plain','ignored']]);
  const storage = {get length(){return markers.size;},key:i=>[...markers.keys()][i],getItem:key=>markers.get(key)};
  const p = panelPage();
  p.window.sessionStorage = storage;
  await p.refresh('extractor');
  await p.close('idle');
  await p.refresh('toolflow','extractor');
  p.panels.open('extractor');p.frame.load();await tick();
  await p.close('idle');
  markers.set('toolflow.receipt.plain','old-request');
  const stamped = JSON.stringify({id:'new-request',stamp:'draft'});
  markers.set('toolflow.receipt.solo',stamped);
  await p.close('failed');
  await p.close('failed');
  assert.equal(p.dialogs.length,1);
  assert.equal(p.panels.current(),'extractor');
  assert.equal(markers.get('toolflow.receipt.plain'),'old-request');
  assert.equal(markers.get('toolflow.receipt.solo'),stamped);
  const back = p.dialogs[0].children.find(child=>child.textContent?.includes('返回核对'));
  back.onclick();
  assert.equal(p.panels.current(),'toolflow');
  assert.equal(p.dialogs[0].open,false);

  const next = panelPage();
  next.window.sessionStorage = storage;
  markers.delete('toolflow.receipt.solo');
  await next.close('failed');
  next.dialogs[0].close();
  await next.refresh('extractor');
  await next.close('failed');
  assert.match(next.dialogs.at(-1).children[0].textContent,/工具台不可用.*诊断/);
  next.dialogs.at(-1).close();
  markers.delete('toolflow.receipt.plain');
  await next.close('idle');
});

test('a receipt appearing while the creative draft saves still prevents desktop release', async () => {
  const p = panelPage();
  await p.refresh('creative_studio','toolflow');
  p.panels.open('creative_studio');
  p.frame.load();await tick();
  let pending = false;
  p.window.sessionStorage = {get length(){return pending ? 1 : 0;},
    key:()=>'toolflow.receipt.plain',getItem:()=>'original'};
  p.frame.contentWindow.beforeCreativeClose = async () => {pending=true;return true;};
  await p.close('failed');
  assert.equal(p.dialogs.length,1);
  assert.equal(p.panels.current(),'creative_studio');
  p.dialogs[0].children.at(-1).onclick();
  assert.equal(p.dialogs[0].open,false);
  assert.equal(pending,true);
  assert.equal(p.panels.current(),'creative_studio');
});
