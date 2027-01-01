const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname, '../web/static/shelf-library.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.events = {};
    this.controls = {};
    this.classList = {contains: () => true};
    this.isConnected = true;
    this.value = '';
    this.options = [];
  }
  addEventListener(k, fn) { this.events[k] = fn; }
  get firstElementChild() { return this.children[0]; }
  after(node) { this.next = node; }
  setAttribute(k, v) { this[k] = v; }
  append(...children) { this.children.push(...children); }
  insertBefore(child, before) { this.children.splice(this.children.indexOf(before),0,child); }
  replaceChildren(...children) { this.children = children; }
  querySelector(k) { return this.controls[k] ||= new Element(k); }
  showModal() { this.open = true; }
  close() { this.open = false; this.events.close?.(); }
  closest() { return null; }
  add(option) { this.options.push(option); this.value = option.value; }
  find(name) {
    if (this.textContent === name) return this;
    for (const child of this.children) {
      const found = child.find?.(name);
      if (found) return found;
    }
  }
}
function harness() {
  const window = new Element('window'), body = new Element('body');
  const tab = new Element('tab'), buttons = new Element('tools'), actions = new Element('actions');
  const lightbox = new Element('dialog');
  const nodes = {'#tab-gal':tab,'#shelfLibraryTools':buttons,'#shelfExtraActions':actions,'#shelfLightbox':lightbox,
    '#instanceSel':{value:'local'},main:body};
  const posts = [], messages = [], opened = [], gets = [];
  const fileInput = new Element('input');
  const record = {kind:'vault',scope:'lib-A',path:'images/one.png',size:140,mtime:7,name:'one.png'};
  const app = {record, locate:record, meta:{positive:'prompt',negative:'noise',sampler:{seed_text:'18446744073709551001',sampler:'euler'},size:[512,768]}};
  const context = {
    window, document:Object.assign(new Element('document'),{body,createElement:tag=>tag==='input' ? fileInput : new Element(tag)}), $:q=>nodes[q],
    AbortController, setTimeout, clearTimeout,
    toast:s=>messages.push(s), Image:class extends Element{constructor(){super('image');}},
    URL:{createObjectURL:()=> 'blob:test',revokeObjectURL:()=>{}},URLSearchParams,
    Option:class { constructor(name,value) {this.value=value;} },
    fileToBase64:async()=> 'fixture-base64',
    api:async (path, options)=>{
      if (options?.method === 'POST') return context.post(path, JSON.parse(options.body));
      gets.push(path);
      if (path==='/api/instances') return {active:app.instance || 'local'};
      if (path==='/api/plugins') return {local_admin:true,plugins:app.plugins || [{id:'gallery'},{id:'intake'}]};
      if (path.startsWith('/api/intake/assets?')) return app.assets?.(new URLSearchParams(path.split('?')[1]), options.signal) ??
        {scope:'index', items:[], counts:{total:0}, next_cursor:null};
      if (path.startsWith('/api/intake/gallery?')) return {total:1,items:[record]};
      if (path.startsWith('/api/intake/locate?')) return app.locate;
      if (path==='/api/intake/libraries') return {libraries:app.libraries || [{id:'target',type:'prompt-json',name:'库'}]};
      throw Error('unexpected '+path);
    },
    post:async (p,data)=>{
      posts.push([p,data]);
      if (p==='/api/intake/scan') return app.meta;
      if (p==='/api/intake/import') return {results:[{ok:true}]};
      throw Error('unexpected '+p);
    }
  };
  window.MediaShelf = {
    open(item, rows) {
      lightbox.showModal(); opened.push(item); app.rows = rows;
      if (!item.previewOnly) window.events['shelf:detail']({detail:item});
    },
    compareImages(rows) { lightbox.showModal(); app.pair = rows; }
  };
  window.BridgeAnnotations = {key:(...parts)=>JSON.stringify(parts.map(String)), mount:(slot, options)=>{app.note=options;}};
  window.ShelfGrid = ({grid, create, dispose, nearEnd}) => {
    app.nearEnd = nearEnd;
    let mounted = [];
    function clear() { grid.children.forEach((card,i) => dispose(card,mounted[i])); mounted = []; grid.replaceChildren(); }
    function append(rows) { mounted.push(...rows); grid.append(...rows.map(create)); }
    return {clear, append, anchor:()=>grid.scrollTop, set(rows, top=0) { clear(); grid.scrollTop=top; append(rows); }};
  };
  window.ShelfGrid.image = (img,url) => {img.src=url;};
  window.ShelfGrid.release = img => {img.released=true;};
  vm.runInNewContext(source,context);
  const dialog=body.children[0];
  function drop(files){tab.events.drop({dataTransfer:{files},preventDefault(){}});}
  const grid=dialog.querySelector('.library-grid'), picker=dialog.querySelector('select');
  const search=dialog.querySelector('input'), status=dialog.querySelector('[role=status]');
  const browse=()=>buttons.find('库内图片').onclick();
  return {dialog,tab,buttons,actions,opened,posts,gets,drop,app,messages,window,context,fileInput,
    lightbox,grid,picker,search,status,browse};
}

function clipboardHarness() {
  const h = harness();
  const {window, context} = h;
  context.document.defaultView = window;
  window.agentBridgePanels = {current:() => h.panel};
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../web/static/image-drop.js'), 'utf8'), context);
  h.paste = (files, options = {}) => {
    let claimed = false;
    const event = {target:h.tab, clipboardData:{files}, preventDefault() { claimed = true; }, ...options};
    window.events.paste?.(event);
    return claimed;
  };
  return h;
}

test('gallery paste accepts screenshots and copied files locally, inspecting only on click', async () => {
  const h = clipboardHarness();
  const shot = new File(['pixels'], 'image.png', {type:'image/png'});
  const item = {kind:'file', type:shot.type, getAsFile:() => shot};
  assert.ok(h.paste([], {clipboardData:{items:[item]}}));
  await tick();
  assert.equal(h.picker.value, 'temporary');
  assert.equal(h.grid.children.length, 1);
  assert.equal(h.posts.length, 0);
  const files = [new File(['jpeg'], 'photo.JPG'), new File(['text'], 'todo.txt')];
  assert.ok(h.paste(files, {clipboardData:{files, items:[item]}}));
  await tick();
  assert.equal(h.grid.children.length, 2);
  assert.equal(h.grid.firstElementChild.firstElementChild.title, 'photo.JPG');
  assert.equal(h.gets.length + h.posts.length + h.opened.length, 0);
  await h.grid.children[1].firstElementChild.onclick();
  assert.equal(h.opened[0].file, shot);
  assert.deepEqual(h.posts.map(([path]) => path), ['/api/intake/scan']);
  assert.equal(h.posts[0][1].temporary, true);
});

test('paste keeps the temporary size, format, preview and cumulative count limits', async () => {
  const h = clipboardHarness(), mib = 1024 * 1024;
  h.paste([{name:'large.webp', size:11*mib}, {name:'other.gif', type:'image/gif', size:15},
    {name:'empty.png', size:0}, {name:'huge.png', size:11*mib+1}]);
  assert.equal(h.grid.children.length, 1);
  assert.match(h.status.textContent, /8 MiB/);
  await h.grid.firstElementChild.firstElementChild.onclick();
  h.paste(Array.from({length:48}, (_, i) => ({name:i+'.png', size:12})));
  assert.equal(h.grid.children.length, 48);
  assert.match(h.status.textContent, /48/);
  assert.equal(h.posts.length, 0);
});

test('gallery paste respects editable focus, other panels, hidden views and non-image data', () => {
  const h = clipboardHarness(), doc = h.context.document, files = [{name:'a.png', size:10}];
  for (const target of [{tagName:'INPUT'}, {tagName:'SELECT'}, {tagName:'TEXTAREA'}, {isContentEditable:true}]) {
    assert.equal(h.paste(files, {target}), false);
    doc.activeElement = target;
    assert.equal(h.paste(files), false);
    doc.activeElement = null;
  }
  assert.equal(h.paste(files, {composedPath:() => [{isContentEditable:true}, h.tab]}), false);
  assert.equal(h.paste(files, {composedPath:() => [h.tab, {tagName:'DIALOG'}]}), false);
  assert.equal(h.paste(files, {defaultPrevented:true}), false);
  assert.equal(h.paste([], {clipboardData:{items:[{kind:'string', type:'text/plain'}]}}), false);
  assert.equal(h.paste([{name:'text.txt', type:'text/plain'}]), false);
  assert.equal(h.paste([], {clipboardData:{items:[{kind:'file', getAsFile:() => null}]}}), false);
  for (const [node, key] of [[doc,'hidden'], [doc.body,'hidden'], [h.lightbox,'open']]) {
    node[key] = true;
    assert.equal(h.paste(files), false);
    node[key] = false;
  }
  h.panel = 'creative_studio';
  assert.equal(h.paste(files), false);
  h.panel = '';
  h.tab.classList.contains = () => false;
  assert.equal(h.paste(files), false);
  assert.equal(h.dialog.open, undefined);
  assert.equal(h.posts.length, 0);
});

function manualDetail() {
  const h = harness();
  h.app.libraries = [{id:'styles',type:'style-md'},{id:'words',type:'prompt-json'}];
  const item = {kind:'image',scope:'local',relative:'a b/one.png',name:'one.png',version:'v1',size:3,positive:'auto'};
  const messages = [], reads = [];
  h.context.File = File;
  h.window.agentBridgePanels = {ready:()=>true,localAdmin:()=>true,list:()=>[{id:'intake'}]};
  h.context.sendToPanel = (...args) => messages.push(args);
  h.context.fetch = async (url, options) => {
    reads.push([url,options]);
    return {ok:true,blob:async()=>new Blob(['png'],{type:'image/png'})};
  };
  h.app.manual = {negative:''};
  h.window.MediaShelf.manualFor = row => row === item && h.app.manual;
  h.window.MediaShelf.close = () => h.lightbox.close();
  h.window.MediaShelf.open(item,[item]);
  return {...h,item,reads,sent:messages};
}

test('explicit transfer carries only checked overrides and a versioned File to the selected library',async()=>{
  for (const [id,target] of [['styles','style'],['words','prompt']]) {
    const h = manualDetail();
    await h.actions.find('选择入库目标').onclick();
    const box = h.actions.children.at(-1);
    box.children[0].value = id;
    assert.equal(h.reads.length,0);
    const send = h.actions.find('带补录去素材页确认');
    await Promise.all([send.onclick(),send.onclick(),h.actions.find('确认入库').onclick()]);
    assert.equal(h.reads.length,1);
    assert.equal(h.reads[0][0],'/api/gallery/file?scope=local&relative=a+b%2Fone.png&version=v1');
    assert.equal(h.sent.length,1);
    const [panel,ready,payload] = h.sent[0];
    assert.deepEqual([panel,ready,payload.type,payload.target,payload.library_id],['intake','dropzone','bridge.material',target,id]);
    assert.deepEqual({...payload.manual},{negative:''});
    assert.ok(payload.file instanceof File);
    assert.equal(payload.file.name,'one.png');
    assert.equal(await payload.file.text(),'png');
    assert.equal(h.posts.length,0);
    assert.equal(h.lightbox.open,false);
  }
});

test('manual transfer discards stale detail, overrides, library, instance and refused originals',async()=>{
  for (const change of ['detail','version','manual','library','instance','refused','empty']) {
    const h = manualDetail();
    await h.actions.find('选择入库目标').onclick();
    if (change === 'empty') h.app.manual = {};
    if (change === 'refused') h.context.fetch = async()=>({ok:false});
    const transfer = h.actions.find('带补录去素材页确认').onclick();
    if (change === 'detail') h.lightbox.close();
    if (change === 'version') h.item.version = 'v2';
    if (change === 'manual') h.app.manual.positive = 'updated';
    if (change === 'library') h.actions.children.at(-1).children[0].value = 'styles';
    if (change === 'instance') h.context.$('#instanceSel').value = 'another';
    await transfer;
    assert.equal(h.sent.length,0,change);
    assert.equal(h.posts.length,0);
    if (change === 'empty') assert.equal(h.reads.length,0);
  }
});

test('temporary drop scans only and sends bytes for import only after choosing a library and confirming',async()=>{
  const h=harness();
  h.app.meta.groups = [{loras:[{name:'Ink',weight:0.8}]}, {loras:[{name:'Brush',weight:0.5}]}];
  h.app.meta.missing_loras = ['Ink', 'Brush'];
  h.app.meta.original = {positive:'prompt <lora:A/Ink:.8>'};
  h.drop([{name:'temp.webp',size:100}]);await tick();
  assert.ok(h.actions.find('本地缺少 LoRA：Ink、Brush'));
  assert.equal(h.opened.length,1);
  const item=h.opened[0];
  assert.equal(item.auto.loras[1].name,'Brush');
  assert.equal(item.auto.original?.positive,h.app.meta.original.positive);
  assert.equal(item.external,true);assert.equal(item.source,'temporary');
  assert.equal(item.settings.seed,'18446744073709551001');
  assert.equal(item.settings.sampler_name,'euler');assert.equal(item.settings.height,768);
  assert.equal(h.posts.length,1);assert.equal(h.posts[0][0],'/api/intake/scan');
  assert.equal(h.posts[0][1].temporary,true);
  await h.actions.find('选择入库目标').onclick();
  assert.equal(h.posts.length,1);
  await h.actions.find('确认入库').onclick();
  assert.equal(h.posts[1][0],'/api/intake/import');assert.equal(h.posts[1][1].targets[0],'target');
  assert.equal(h.posts[1][1].data_b64,'fixture-base64');
});

test('direct import from the gallery shows missing LoRAs without a separate upload or scan',async()=>{
  const h=harness();
  h.context.fetch=async()=>({ok:true,blob:async()=>({})});
  h.context.post=async (path,body)=>{
    h.posts.push([path,body]);
    return {results:[{ok:true}], lora_checked:true, missing_loras:['Ink']};
  };
  h.window.MediaShelf.open({kind:'image',name:'generated.png',size:120,url:'/generated.png'});
  await h.actions.find('选择入库目标').onclick();
  await h.actions.find('确认入库').onclick();
  assert.deepEqual(h.posts.map(row=>row[0]),['/api/intake/import']);
  assert.ok(h.actions.find('本地缺少 LoRA：Ink'));
  assert.equal(h.messages.at(-1),'已导入所选库');
});

test('multi-drop is local only until clicked and rejects unsupported or oversized files',async()=>{
  const h=harness();
  h.drop([{name:'test.mov',size:1},{name:'huge.png',size:15*1024*1024}]);await tick();
  assert.equal(h.posts.length,0);assert.equal(h.messages.length,1);
  h.drop([{name:'a.png',size:100},{name:'b.jpg',size:100}]);await tick();
  assert.equal(h.posts.length,0);assert.equal(h.dialog.querySelector('.library-grid').children.length,2);
});

test('temporary shelf keeps 11 MiB images locally and only scans through 8 MiB', async () => {
  const h = harness();
  const mib = 1024 * 1024;
  const grid = h.dialog.querySelector('.library-grid');
  const status = h.dialog.querySelector('[role=status]');
  h.fileInput.files = [{name:'picked.jpg', size:11*mib}];
  h.fileInput.onchange();
  await tick();
  assert.equal(grid.children.length, 1);
  assert.equal(grid.children[0].firstElementChild.firstElementChild.src, 'blob:test');
  assert.match(status.textContent, /8 MiB/);
  await grid.children[0].firstElementChild.onclick();
  h.window.openGalleryFiles([{name:'global.png', size:8*mib+1}]);
  await tick();
  assert.match(status.textContent, /8 MiB/);
  h.drop([{name:'large.webp', size:9*mib}, {name:'tiny.png', size:50}]);
  await tick();
  assert.equal(grid.children.length, 4);
  assert.match(status.textContent, /8 MiB/);
  await grid.children[1].firstElementChild.onclick();
  assert.equal(h.posts.length, 0);
  assert.equal(h.opened.length, 0);
  h.drop([{name:'too-large.png', size:11*mib+1}]);
  assert.match(h.messages.at(-1), /11 MiB/);
  assert.equal(grid.children.length, 4);
  h.drop([{name:'valid.png', size:8*mib}]);
  await tick();
  assert.deepEqual(h.posts.map(([url]) => url), ['/api/intake/scan']);
  assert.equal(h.opened[0].name, 'valid.png');
});

test('a library with an identically named replacement cannot reuse an old preview',async()=>{
  const h=harness();
  await h.buttons.find('库内图片').onclick();await tick();
  const card=h.dialog.querySelector('.library-grid').children[0].firstElementChild;
  h.app.locate={...h.app.record,scope:'lib-B'};
  await card.onclick();
  assert.equal(h.posts.length,0);assert.equal(h.opened.length,0);
  assert.match(h.messages.at(-1),/变化/);
  h.app.locate=h.app.record;
  await card.onclick();assert.equal(h.opened[0].source,'vault');
  assert.equal(h.opened[0].relative,'images/one.png');
  assert.equal(h.posts[0][1].path,'images/one.png');
  assert.ok(h.gets.some(s=>s.includes('library=lib-A')));
});

test('tab suspension releases thumbnails but preserves filter, position and A until the context changes',async()=>{
  for (const reason of ['instance','plugin','closed']) {
    const h = harness();
    const visibility = hidden => {
      h.context.document.hidden = hidden;
      return h.context.document.events.visibilitychange();
    };
    await h.browse();
    h.picker.value = 'vault'; h.search.value = 'one'; h.picker.onchange();
    h.grid.scrollTop = 120;
    h.grid.firstElementChild.find('对比').onclick();
    const image = h.grid.firstElementChild.firstElementChild.firstElementChild;
    await visibility(true);
    assert.ok(image.released);
    assert.equal(h.grid.children.length,0);
    await visibility(false);
    assert.ok(h.dialog.open);
    assert.equal(h.picker.value,'vault'); assert.equal(h.search.value,'one');
    assert.equal(h.grid.scrollTop,120);
    assert.ok(h.grid.firstElementChild.find('取消 A'));
    await visibility(true);
    if (reason==='instance') h.app.instance = 'other';
    if (reason==='plugin') h.app.plugins = [{id:'gallery'}];
    if (reason==='closed') h.dialog.close();
    await visibility(false);
    assert.equal(h.dialog.open,false);
    assert.equal(h.grid.children.length,0);
  }
});

test('minimizing a temporary set revokes and recreates blob URLs without scanning',async()=>{
  const h = harness(), revoked = [];
  let serial = 0;
  h.context.URL.createObjectURL = () => 'blob:' + ++serial;
  h.context.URL.revokeObjectURL = url => revoked.push(url);
  h.drop([{name:'one.png',size:42},{name:'two.png',size:50}]);
  h.context.document.hidden = true;
  await h.context.document.events.visibilitychange();
  assert.deepEqual(revoked.sort(),['blob:1','blob:2']);
  h.context.document.hidden = false;
  await h.context.document.events.visibilitychange();
  assert.equal(h.grid.firstElementChild.firstElementChild.firstElementChild.src,'blob:3');
  assert.equal(h.posts.length,0);
});

test('a delayed scan cannot reopen the shelf after navigation',async()=>{
  const h=harness();
  let resolve;
  h.app.meta=new Promise(done=>{resolve=done;});
  h.drop([{name:'one.png',size:200}]);await tick();
  h.tab.classList.contains=()=>false;resolve({positive:'late'});await tick();
  assert.equal(h.opened.length,0);
});

test('a confirmation from an earlier detail cannot import after changing media',async()=>{
  const h=harness();
  h.drop([{name:'first.jpg',size:100}]);await tick();
  await h.actions.find('选择入库目标').onclick();
  const old=h.actions.find('确认入库');
  h.window.MediaShelf.open({...h.opened[0],name:'next.jpg'});
  await old.onclick();
  assert.deepEqual(h.posts.map(r=>r[0]),['/api/intake/scan']);
});

test('temporary reference uses the chosen visible slot and ignores a late upload after edits',async()=>{
  const h=harness(), slots=['image','image_2'].map(key=>({f:{key},input:{value:key}}));
  const filled=[], pages=[];
  let finish;
  Object.assign(h.context,{
    state:{},activeImageSlots:()=>slots,chooseImageSlot:async list=>list[1],
    imageSlotSnapshot:el=>{const value=el.value;return ()=>value===el.value;},
    imageThumbnail:async file=>'preview-'+file.name,
    fillImageSlot:(...args)=>filled.push(args),switchPage:page=>pages.push(page)
  });
  h.drop([{name:'ref.jpg',size:50}]);await tick();
  h.context.post=async path=>{
    assert.equal(path,'/api/upload');
    return new Promise(resolve=>{finish=resolve;});
  };
  const button=h.actions.find('用作参考图');
  let pending=button.onclick();await tick();
  slots[1].input.value='edited.png';
  finish({ref:'late.jpg'});await pending;
  assert.deepEqual(filled,[]);assert.deepEqual(pages,[]);
  pending=button.onclick();await tick();
  finish({ref:'fresh.jpg'});await pending;
  assert.deepEqual(filled,[[slots[1].input,'fresh.jpg','preview-ref.jpg']]);
  assert.deepEqual(pages,['gen']);
});

const indexed = {scope:'index+1', id:15, resource_id:'a/b', version:'v=1', kind:'image', slug:'Ink',
  preview_ready:false, has_original:true, last_status:'offline'};
const page = (items, next_cursor=null) => ({scope:indexed.scope, items, counts:{total:items.length}, next_cursor});
const detail = {...indexed, variants:[{role:'original',mime:'image/webp',size:123,width:320,height:240}],
  style:{model:'Moss', positive:'sky', sampler:{seed_text:'18446744073709551614'}}};
const queryOf = url => Object.fromEntries(new URL(url, 'http://localhost').searchParams);

test('quick actions use filtered rows even with duplicate names, and reset A on source change', async () => {
  const h = harness();
  const other = {...indexed, resource_id:'second', version:'v2'};
  h.app.assets = () => page([indexed,other]);
  await h.browse();
  const [a,b] = h.grid.children;
  a.firstElementChild.firstElementChild.src = 'blob:leased-thumbnail';
  await b.find('预览').onclick();
  assert.equal(h.app.rows.length,2);
  assert.equal(h.opened[0],h.app.rows[1]);
  assert.equal(queryOf(h.opened[0].preview).size,'640');
  assert.equal(queryOf(h.opened[0].url).resource_id,'second');
  assert.equal(h.gets.length,1);
  h.lightbox.close();
  a.find('对比').onclick();
  assert.equal(a.find('取消 A')['aria-pressed'],'true');
  b.find('对比 B').onclick();
  assert.equal(queryOf(h.app.pair[0].url).resource_id,indexed.resource_id);
  assert.equal(queryOf(h.app.pair[1].url).version,'v2');
  h.lightbox.close();
  a.find('对比').onclick();
  h.drop([{name:'a.jpg',size:1},{name:'b.jpg',size:2}]);
  assert.ok(h.grid.firstElementChild.find('对比'));
  await b.find('预览').onclick();
  assert.equal(h.opened.length,1);
  await h.grid.firstElementChild.find('预览').onclick();
  assert.equal(h.app.rows.length,2);
  assert.equal(h.posts.length,0);
});

test('quick paging validates a legacy source only on display and rejects a replaced file', async () => {
  const h = harness();
  await h.browse();
  await h.grid.firstElementChild.find('预览').onclick();
  assert.ok(h.gets.every(url => !url.includes('/locate')));
  h.app.locate = {...h.app.record,mtime:10};
  await assert.rejects(h.opened[0].checkSource(new AbortController().signal), /已变化/);
  assert.equal(h.posts.length,0);
});

test('indexed cards, metadata, and explicit original operations share one versioned reference', async () => {
  const h = harness();
  h.app.assets = q => q.has('view') ? page([indexed]) : detail;
  const fetched = [];
  h.context.fetch = async url => { fetched.push(url); return {ok:true, blob:async()=>({size:123})}; };
  await h.browse();
  assert.equal(h.gets.length, 1);
  assert.equal(queryOf(h.gets[0]).view, 'image');
  const card = h.grid.firstElementChild.firstElementChild, img = card.firstElementChild;
  assert.match(card.title, /离线/);
  const ref = {scope:indexed.scope, resource_id:indexed.resource_id, version:indexed.version};
  assert.ok(img.src.startsWith('/api/intake/assets/preview?'));
  assert.deepEqual(queryOf(img.src), {...ref, size:'320'});
  img.onerror();
  assert.equal(img.next.textContent, '预览不可用');
  assert.ok(!img.src.includes('original'));
  h.grid.scrollTop = 450;
  await card.onclick();
  assert.equal(img.released, true);
  assert.equal(h.grid.children.length, 0);
  const item = h.opened[0];
  assert.deepEqual(queryOf(h.gets[1]), ref);
  assert.ok(item.preview.startsWith('/api/intake/assets/preview?'));
  assert.deepEqual(queryOf(item.preview), {...ref, size:'640'});
  assert.ok(item.url.startsWith('/api/intake/assets/original?'));
  assert.deepEqual(queryOf(item.url), ref);
  assert.equal(item.settings.seed, detail.style.sampler.seed_text);
  assert.equal(item.settings.height, 240);
  assert.equal(item.auto.model, 'Moss');
  assert.equal(h.app.note.type, 'asset');
  assert.equal(h.app.note.id, JSON.stringify([indexed.scope, '15']));
  assert.ok(h.actions.find('原图离线'));
  await h.actions.find('选择入库目标').onclick();
  assert.deepEqual(fetched, []);
  assert.deepEqual(h.posts, []);
  await h.actions.find('确认入库').onclick();
  assert.deepEqual(fetched, [item.url]);
  assert.equal(h.posts[0][1].data_b64, 'fixture-base64');
  h.lightbox.close();
  assert.equal(h.grid.scrollTop, 450);
  assert.match(h.grid.firstElementChild.firstElementChild.title, /Ink/);
});

test('near-end and manual paging share a request, filtering aborts it and starts at the first cursor', async () => {
  const h = harness();
  const pending = [];
  h.app.assets = (params,signal) => {
    if (!params.has('cursor') && !params.has('filters')) return page([indexed], 'next+1');
    return new Promise(resolve => pending.push({params,signal,resolve}));
  };
  await h.browse();
  const more = h.dialog.querySelector('[data-bottom]').find('加载更多');
  h.app.nearEnd();
  await more.onclick();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].params.get('cursor'), 'next+1');
  assert.equal(pending[0].params.get('scope'), indexed.scope);
  const first = h.grid.firstElementChild;
  pending[0].resolve(page([{...indexed, resource_id:'other'}], 'next+2'));
  await tick();
  assert.equal(h.grid.firstElementChild, first);
  assert.equal(h.grid.children.length, 2);
  h.app.nearEnd();
  let delayed;
  h.context.setTimeout = fn => {delayed=fn;};
  h.search.value = ' 地图 & Sky ';
  h.search.oninput();
  assert.ok(pending[1].signal.aborted);
  assert.equal(first.firstElementChild.firstElementChild.released, true);
  delayed();
  const filter = pending[2].params;
  assert.deepEqual(JSON.parse(filter.get('filters')), {q:'地图 & Sky'});
  assert.equal(filter.get('scope'), indexed.scope);
  assert.equal(filter.has('cursor'), false);
  pending[2].resolve(page([]));
  pending[1].resolve(page([indexed]));
  await tick();
  assert.equal(h.grid.children.length, 0);
  assert.equal(more.hidden, true);
  assert.ok(!h.gets.some(path => path.includes('/gallery?')));
});

test('forbidden reads and stale versions fail closed, retry stays on the same resource page', async () => {
  const h = harness();
  h.app.assets = () => {throw Object.assign(Error('无权访问'), {status:403});};
  await h.browse();
  assert.match(h.status.textContent, /无权访问/);
  assert.equal(h.gets.length, 1);
  h.app.assets = () => page([{...indexed,scope:'elsewhere'}]);
  const retry = h.dialog.querySelector('[data-bottom]').find('重试');
  await retry.onclick();
  assert.equal(h.grid.children.length, 0);
  assert.match(h.status.textContent, /变化/);
  h.app.assets = q => q.has('view') ? page([indexed]) : {...detail,version:'new'};
  await retry.onclick();
  await h.grid.firstElementChild.firstElementChild.onclick();
  assert.equal(h.opened.length, 0);
  assert.match(h.status.textContent, /版本/);
  let finish, inspection;
  h.app.assets = (_,signal) => new Promise(resolve => {finish=resolve;inspection=signal;});
  const read = h.grid.firstElementChild.firstElementChild.onclick();
  h.dialog.querySelector('[data-close]').onclick();
  assert.ok(inspection.aborted);
  finish(detail);
  await read;
  assert.equal(h.opened.length, 0);
  assert.equal(h.grid.children.length, 0);
  assert.ok(h.gets.every(url => url.startsWith('/api/intake/assets?')));
});

test('an old host supports the original source picker and annotation links', async () => {
  const h = harness();
  h.app.assets = () => ({scope:'index', items:[indexed]});
  await h.browse();
  assert.equal(h.picker.value, 'all');
  assert.equal(h.grid.children.length, 1);
  h.picker.value='upload';
  h.picker.onchange();
  assert.equal(h.grid.children.length, 0);
  h.picker.value='vault';
  h.picker.onchange();
  assert.equal(h.grid.firstElementChild.firstElementChild.title, h.app.record.name);
  h.dialog.close();
  await h.window.openShelfNote({type:'vault', parts:[h.app.record.scope, h.app.record.path]});
  assert.equal(h.opened[0].source, 'vault');
  assert.equal(h.app.note.id, JSON.stringify([h.app.record.scope,h.app.record.path]));
  assert.equal(h.gets.filter(url=>url.startsWith('/api/intake/locate?')).length, 1);
  h.app.locate = {...h.app.record, kind:'upload'};
  await h.window.openShelfNote({type:'vault', parts:[h.app.record.scope, h.app.record.path]});
  assert.equal(h.opened.length, 1);
  assert.equal(h.posts.length, 1);
});

test('closing the detail aborts the original read before import', async () => {
  const h = harness();
  h.app.assets = q => q.has('view') ? page([indexed]) : detail;
  let signal, finish;
  h.context.fetch = (_,opts) => new Promise(resolve => {signal=opts.signal;finish=resolve;});
  await h.browse();
  await h.grid.firstElementChild.firstElementChild.onclick();
  await h.actions.find('选择入库目标').onclick();
  const sending = h.actions.find('确认入库').onclick();
  h.lightbox.close();
  assert.ok(signal.aborted);
  finish({ok:true, blob:async()=>({size:123})});
  await sending;
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.messages, []);
});

test('indexed command results open only the selected authorized versioned image', async () => {
  const h = harness();
  const tabs = [];
  h.window.agentBridgePanels = {
    localAdmin:() => true,
    list:() => [{id:'intake'}],
    openTab:tab => tabs.push(tab),
  };
  h.app.assets = () => detail;
  await h.window.openIndexedImage(indexed, indexed.scope);
  assert.equal(h.opened.length, 1);
  assert.equal(h.opened[0].source, 'asset');
  assert.equal(h.opened[0].name, '资源-15.webp');
  assert.deepEqual(queryOf(h.opened[0].url), {
    scope:indexed.scope, resource_id:indexed.resource_id, version:indexed.version,
  });
  assert.equal(tabs.length, 0);

  assert.throws(() => h.window.openIndexedImage({...indexed, scope:'other'}, indexed.scope), /变化/);
  h.window.agentBridgePanels.localAdmin = () => false;
  assert.equal(h.window.openIndexedImage(indexed, indexed.scope), undefined);
  assert.equal(h.opened.length, 1);
});
