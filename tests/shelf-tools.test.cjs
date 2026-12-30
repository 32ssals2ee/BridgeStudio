const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const src = file => readFileSync(join(__dirname, '../web/static', file), 'utf8');
const html = src('index.html');

class Element {
  value = '';
  children = [];
  dataset = {};
  classList = {toggle(){}};
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; this.value = ''; }
  add(item) { if (!this.value) this.value = item.value; this.append(item); }
  showModal() { this.open = true; }
  close() { this.open = false; this.onclose(); }
}
function setup() {
  const ids = new Map([...html.matchAll(/id="([\w-]+)"/g)].map(m => [m[1], new Element()]));
  const ui = id => { assert.ok(ids.has(id), id); return ids.get(id); };
  const calls = [], closed = [], link = new Element();
  const window = {addEventListener(name, fn) { this[name] = fn; }, MediaShelf:{
    open:item => calls.push(item), copyCanvas:canvas => calls.push(canvas)}};
  const ctx = {window, document:{getElementById:ui, createElement:tag => tag === 'a' ? link : new Element()},
    Option:class { constructor(text, value) { this.value = String(value); } },
    createImageBitmap:async photo => ({...photo, close:() => closed.push(photo)}),
    imageThumbnail:async photo => 'data:image/png;base64,' + photo.alt,
    safeMediaURL:url => url, URL:{createObjectURL:blob => blob.type}, setTimeout(){}, clearTimeout(){}, structuredClone,
    requestAnimationFrame:() => 1, cancelAnimationFrame(){}};
  link.click = () => calls.push(link.download);
  ui('shelfLightboxStage').firstElementChild = {decode:async()=>{}, alt:'sky.png', width:400, height:200};
  ui('shelfSource').selectedOptions = [{textContent:'test'}];
  ui('shelfSource').value = 'local';
  ui('semanticPort').value = '8000';
  ui('semanticModel').value = 'test';
  for (const file of ['shelf-tools.js', 'studio-chain.js']) {
    assert.ok(html.includes('/static/' + file));
    vm.runInNewContext(src(file), ctx);
  }
  return {ctx, ui, calls, closed, link};
}

test('transparent layer drag uses actual image coordinates, clone and PNG copy keep originals', async () => {
  const {ctx, ui, calls, closed, link} = setup();
  const canvas = ui('stickerCanvas'), editor = ui('stickerDialog');
  const parts = [];
  canvas.getContext = () => ({clearRect(){ parts.length = 0; }, drawImage(){}, save(){}, restore(){},
    translate:(x,y)=>parts.push([x,y]), rotate:value=>parts.push(value), scale:value=>parts.push(value)});
  canvas.toBlob = (callback, type) => callback({type});
  canvas.getBoundingClientRect = () => ({width:200, height:100});
  canvas.setPointerCapture = () => {};
  ctx.window['shelf:detail']({detail:{kind:'image'}});
  assert.equal(ui('stickerOpen').hidden, false);
  await ui('stickerOpen').onclick();
  const file = {type:'image/png', width:50, height:50, name:'layer.png'};
  await editor.ondrop({preventDefault(){}, dataTransfer:{files:[file]}});
  assert.deepEqual(parts, [[200,100], 0, 1]);
  canvas.onpointerdown({button:0, pointerId:1, clientX:50, clientY:50});
  canvas.onpointermove({pointerId:1, clientX:40, clientY:70});
  canvas.onpointerup({pointerId:1});
  ui('stickerRotate').value = '90';
  ui('stickerScale').value = '50';
  ui('stickerScale').oninput();
  assert.deepEqual(parts, [[180,140], Math.PI / 2, 2]);
  ui('stickerClone').onclick();
  assert.deepEqual(parts.slice(3), [[196,148], Math.PI / 2, 2]);
  ui('stickerRemove').onclick();
  assert.equal(closed.length, 0);
  await ui('stickerCopy').onclick();
  ui('stickerExport').onclick();
  assert.deepEqual(calls, [canvas, 'BridgeStudio-sticker.png']);
  assert.equal(link.href, 'image/png');
  ui('stickerClose').onclick();
  assert.equal(canvas.width, 1);
  assert.equal(closed.length, 2);
});

test('semantic index pauses between batches, supports text and image queries and returns to detail', async () => {
  const {ctx, ui, calls} = setup();
  const bodies = [];
  const item = {name:'one.png', thumb:'/thumb', score:0.8};
  ctx.api = async (path, opts) => {
    assert.equal(path, '/api/gallery/semantic');
    const data = JSON.parse(opts.body);
    bodies.push(data);
    if (data.action === 'index') return {failed:[], more:bodies.length === 1, ready:4, total:6};
    return {items:[item], ready:6};
  };
  ui('semanticOpen').onclick();
  const batch = ui('semanticIndex').onclick();
  ui('semanticPause').onclick();
  await batch;
  assert.equal(bodies.length, 1);
  assert.match(ui('semanticStatus').textContent, /已暂停/);
  await ui('semanticIndex').onclick();
  ui('semanticQuery').value = '海浪';
  ui('semanticFilter').value = '风景';
  await ui('semanticSearch').onclick();
  assert.equal(bodies.at(-1).query, '海浪');
  ui('semanticResults').children[0].onclick();
  assert.deepEqual(calls, [item]);
  await ui('semanticSimilar').onclick();
  await ui('semanticSearch').onclick();
  assert.equal(bodies.at(-1).image, 'sky.png');
  assert.equal(bodies.at(-1).query, '');
  ui('semanticClear').onclick();
  assert.equal(ui('semanticQuery').disabled, false);
});

test('two snapshots preserve the independent prompt and never retry a missing receipt', async () => {
  const {ctx, ui, calls} = setup();
  const state = ctx.state = {wf:'a', detail:{prompt_slot:'positive'}};
  ctx.selection = 1;
  ctx.$ = selector => ui(selector.slice(1));
  ctx.toast = () => {};
  ctx.activeImageSlots = () => [{f:{key:'base'}}];
  ctx.collectParams = (validate, slot) => {
    assert.equal(slot, state.wf === 'a' ? null : 'base');
    return {positive:ui('positive').value};
  };
  ctx.studio = async (route, body) => {
    assert.equal(route, 'chain');
    calls.push(body.action);
    if (body.action === 'preview') return {first:'sky', second:'sky', firstSettings:[], secondSettings:[], node:5, ticket:'key'};
    if (body.action === 'submit') throw Error('timeout');
    return {state:'failed', message:'待核对'};
  };
  ui('positive').value = 'sky';
  ui('chainOpen').onclick();
  ui('chainCapture').onclick();
  state.wf = 'b'; ctx.selection++;
  ui('positive').value = 'draft';
  ui('chainOpen').onclick();
  for (const value of [true, false, true]) {
    ui('chainFollow').checked = value;
    ui('chainFollow').onchange();
    assert.ok(ui('chainPrompt').textContent.endsWith(value ? 'sky' : 'draft'));
    assert.equal(ui('positive').value, 'draft');
  }
  await ui('chainPreview').onclick();
  await Promise.all([ui('chainSubmit').onclick(), ui('chainSubmit').onclick()]);
  ui('chainClose').onclick();
  await ui('chainOpen').onclick();
  assert.deepEqual(calls, ['preview','submit','status']);
  assert.match(ui('chainStatus').textContent, /待核对/);
});
