const test = require('node:test');
const assert = require('node:assert/strict');
const {decode,encode,resize} = require('../plugins/toolflow/static/layout.js');
const {review} = require('../plugins/toolflow/static/creative.js');
const {assignmentOrder,uploadRows} = require('../plugins/toolflow/static/references.js');

function receiptFixture() {
  const nodes = {}, sent = [], storage = new Map();
  const noop = () => {};
  const element = () => ({dataset:{}, classList:{add:noop}, selectedOptions:[], append:noop,
    replaceWith:noop, addEventListener:noop, setAttribute:noop, replaceChildren:noop});
  const document = {createElement:element, getElementById:id => nodes[id] ||= element()};
  const sessionStorage = {getItem:key => storage.get(key), setItem:(k,v) => storage.set(k,v),
    removeItem:key => storage.delete(key)};
  const fixture = {version:'v1', revision:1, bindings:{}, layout:{fields:[]}, notes:[], fields:[
    {key:'1.seed',type:'seed',default:'4321'}, {key:'1.seed.action',type:'text',default:'increment'}
  ]};
  async function api(path, {body}) {
    const request = JSON.parse(body);
    if (request.op === 'list') return {items:[{id:'mock'}]};
    if (request.op === 'open') return {...fixture};
    sent.push(request);
    if (sent.length === 1) throw Error('connection lost');
    return {prompt_id:'task', seeds:{'1.seed':request.edits?.['1.seed'] || '4321'}};
  }
  let controls, renders = 0;
  const window = {BridgeSDK:{api, createPoller:() => ({stop:noop})}, BridgeHelp:{field:noop},
    ToolflowChat:{connect:noop}, ToolflowCreative:{connect:noop, snapshot:noop, loaded:noop},
    ToolflowStyles:{connect:() => ({refresh:noop, reset:noop, receive:noop})},
    ToolflowImages:{connect:api => { controls = api; }}, ToolflowReferences:{connect:() => ({update:noop})},
    WorkbenchGrid:{mount:() => { renders++; return {destroy:noop}; }}};
  const source = require('node:fs').readFileSync(require.resolve('../plugins/toolflow/static/adapter.js'), 'utf8');
  require('node:vm').runInNewContext(source, {window, document, Option:function(){}, sessionStorage,
    localStorage:sessionStorage, crypto:require('node:crypto').webcrypto, TextEncoder, btoa});
  const load = () => { window.ToolflowAdapter.activate(true); return controls.state.pending; };
  return {controls, load, sent, fixture, renders:() => renders, submit:() => nodes['ac-submit'].onclick()};
}

test('a recovered receipt advances seeds once, redraws and supplies the next submission', async () => {
  const h = receiptFixture();
  await h.load();
  await h.submit();
  await h.load();
  const before = h.renders();
  await Promise.all([h.submit(), h.submit()]);
  assert.equal(h.controls.value('1.seed'), '4322');
  assert.equal(h.renders(), before + 1);
  await h.submit();
  assert.deepEqual(h.sent.map(r => r.op), ['submit','receipt','submit']);
  assert.equal(h.sent[1].request_id, h.sent[0].request_id);
  assert.equal(h.sent[2].edits['1.seed'], '4322');
  assert.equal(h.controls.value('1.seed'), '4323');
});

test('late receipts preserve changed seeds, actions and workflow versions', async () => {
  for (const change of ['seed','action','version']) {
    const h = receiptFixture();
    await h.load();
    await h.submit();
    if (change === 'seed') h.controls.edit('1.seed','9000');
    if (change === 'action') h.controls.edit('1.seed.action','decrement');
    if (change === 'version') { h.fixture.version = 'v2'; await h.load(); }
    await h.submit();
    assert.equal(h.controls.value('1.seed'), change === 'seed' ? '9000' : '4321');
    assert.equal(h.controls.state.pendingReceipt, null);
  }
});

test('multi-select wraps from the requested image before assigning masks', () => {
  const targets = ['a','b','c','m'].map(key => ({key, role:key === 'm' ? 'mask' : 'image'}));
  const order = start => assignmentOrder(targets,start).map(t => t.key).join('');
  assert.equal(order('c'),'cabm');
  assert.equal(order('m'),'mabc');
  assert.equal(order(),'abcm');
});

test('retry reuses only successful uploads and ignores results after cancellation', async () => {
  const rows = ['a','b','c'].map(name => ({file:{name}}));
  const sent = [];
  let live = true;
  const post = async (path,{filename}) => {
    assert.equal(path,'upload');
    sent.push(filename);
    if (sent.length === 2) throw Error('offline');
    if (filename === 'c') live = false;
    return {ref:filename + '.png'};
  };
  const upload = () => uploadRows(rows,()=>live,async f=>f.name,post,()=>{});
  await assert.rejects(upload(),/offline/);
  await upload();
  assert.deepEqual(sent,['a','b','b','c']);
  assert.deepEqual(rows.map(row=>row.ref),['a.png','b.png',undefined]);
});

const moss = {kind:'moss',key:'raw'};
const kj = {kind:'kj',key:'raw',width:'w',height:'h',prompt:'body'};
const core = {...kj,kind:'core',characters:'people'};
const read = (rows,params={}) => key => ({raw:JSON.stringify(rows),w:1000,h:500,...params})[key];

test('absolute editor scales non-square canvases and keeps caption, dialogue and extensions', () => {
  const state = {width:1024,height:512,summary:{caption:'scene',canvas:'single'},extra:9,
    items:[{id:'a',label:'text',caption:'sign',text:'hi',tags:['one'],bbox:[128,128,384,256]}]};
  const model = decode(moss,read({moss_draft_skeleton:state,other:1}));
  resize(model,512,1024);
  assert.deepEqual(JSON.parse(encode(moss,model).raw),{other:1,moss_draft_skeleton:{version:1,...state,
    width:512,height:1024,items:[{...state.items[0],bbox:[64,256,192,512]}]}});
  assert.deepEqual(state.items[0].bbox,[128,128,384,256]);
});

test('KJ fractions round-trip alongside non-spatial items and independent prompt', () => {
  const rows = [{nobbox:true,desc:'keep'},{type:'obj',x:.1,y:.2,w:.2,h:.4,desc:'box',tags:'one'},
    {nobbox:true,desc:'end'}];
  const model = decode(kj,read(rows,{body:'scene'}));
  assert.deepEqual(model.boxes[0],{index:1,x:100,y:100,w:200,h:200,label:'object',caption:'box',text:''});
  model.boxes[0].x = 400;
  resize(model,500,1000);
  const edits = encode(kj,model);
  assert.deepEqual(JSON.parse(edits.raw),[rows[0],{...rows[1],x:.4},rows[2]]);
  assert.equal(edits.body,undefined);
  model.boxes.length = 0;
  assert.deepEqual(JSON.parse(encode(kj,model).raw),[rows[0],rows[2]]);
});

test('core pixel dimensions and one-based character positions follow deletion', () => {
  const row = {x:100,y:100,width:200,height:100,metadata:{type:'obj',desc:'keep',palette:['#abcdff']}};
  const model = decode(core,read([row,{...row,x:500}],{people:'2'}));
  model.boxes.shift();
  resize(model,2000,250);
  const edits = encode(core,model);
  assert.equal(edits.people,'1');
  assert.deepEqual(JSON.parse(edits.raw),[{...row,x:1000,y:50,width:400,height:50}]);
  assert.equal(edits.w,2000);
  assert.equal(edits.h,250);
});

test('empty canvas supports first region and malformed layouts stay untouched', () => {
  const model = decode(moss,()=>'');
  assert.throws(()=>encode(moss,model),/至少/);
  model.boxes.push({label:'object',caption:'box',x:0,y:0,w:100,h:120});
  assert.deepEqual(JSON.parse(encode(moss,model).raw).items[0].bbox,[0,0,100,120]);
  assert.throws(()=>decode(moss,()=>'{'),/解析/);
  assert.throws(()=>decode(moss,read({bbox_format:'yxyx',items:[]})),/xyxy/);
  assert.throws(()=>decode(kj,read([{x:.9,y:0,w:.2,h:.2}])),/越界/);
  assert.throws(()=>decode(core,read([],{w:0})),/画布/);
});

test('creative center regions use centered yxyx and fit the target grid after explicit selection', () => {
  const fields = [{key:'raw',type:'textarea'}];
  const current = {kind:'generic',fields,input_tools:[{variant:null,layouts:[{...core,node:'3'}]}]};
  const layout = {width:1024,height:512,items:[{label:'character',caption:'one',bbox:[-128,-256,128,256]}]};
  const {changes} = review(current,fields,read([]),{layout});
  assert.equal(changes[0].checked,false);
  const edits = changes[0].edits;
  assert.deepEqual(JSON.parse(edits.raw),[{x:250,y:125,width:500,height:250,metadata:{type:'obj',desc:'one'}}]);
  assert.equal(edits.people,'1');
});

const mapping = require('../plugins/toolflow/static/previz-mapping.js');
const scene = {width:1024,height:512,summary:{caption:'city'},items:[
  {label:'text',caption:'title',text:'DAWN',bbox:[256,64,768,192]}
]};

test('previz follows the selected ControlNet model and reserves preprocessed inputs for reference images', () => {
  const control = (key,name,extra) => ({key,label:'控制图 ' + key,role:'image',controls:[{name,...extra}]});
  const images = [control('first','depth'),control('second','normal',{key:'model'}),control('lines','line_art'),
    control('source','depth',{preprocessor:'DepthAnythingPreprocessor'}),control('hidden','depth'),
    control('pose','openpose'),{key:'mask',role:'mask'},control('normal','normal_map'),
    {key:'reference',label:'参考图 1',role:'image'},
    {...control('mixed','depth'),controls:[{name:'depth'},{name:'normal'}]}];
  const fields = images.filter(s => s.key !== 'hidden').map(s => ({key:s.key,type:'image'}));
  const route = model => mapping.destinations({},fields,{images},read([],{model}));
  const targets = route('depth_v3');
  const keys = slots => slots.map(slot => slot.key);
  assert.deepEqual(keys(targets.depth),['first','second']);
  assert.deepEqual(keys(targets.lineart),['lines']);
  assert.deepEqual(keys(targets.normal),['normal']);
  assert.deepEqual(keys(targets.standard),['source','reference']);
  assert.match(targets.standard[0].label,/预处理/);
  assert.deepEqual(keys(targets.bbox),['reference']);
  assert.deepEqual(keys(route('normal_v2').normal),['second','normal']);
});

test('generic images and unrecognized controls require explicit confirmation on every offered channel', () => {
  const images = [{key:'generic',label:'图片 1 · #6'},
    {key:'unknown',label:'控制图 1',controls:[{name:'unknown'}],hint:'old depth model'}];
  const fields = images.map(({key}) => ({key,type:'image'}));
  const targets = mapping.destinations({},fields,{images},read([]));
  for (const name of Object.keys(mapping.channels)) {
    assert.deepEqual(targets[name].map(t => t.key),['standard','bbox'].includes(name) ? ['generic'] : ['generic','unknown']);
    assert.ok(targets[name].every(t => t.manual === true));
  }
});

test('MIMI discovers prompt and size keys from active tools and suppresses layout in K2', () => {
  const fields = [{key:'main',type:'textarea'},{key:'other',type:'string'},{key:'use_layout',type:'bool'},
    {key:'ratio',type:'text'},{key:'mp',type:'float'}];
  const tools = {variant:null,prompts:[{key:'other'},{key:'hidden'},{key:'main',node:'17',title:'scene'}],
    layouts:[{...moss,node:'42'}],sizes:[{ratio:'ratio',megapixels:'mp'},{width:'w',height:'h'}]};
  const current = {kind:'mimi',prompt_slot:'main'};
  const targets = mapping.destinations(current,fields,tools,read([],{mode:'双采'}));
  assert.deepEqual(targets.camera.map(t => t.key),['main','other']);
  assert.equal(targets.camera[0].label,'#17 · scene');
  assert.deepEqual(targets.sizes,[tools.sizes[0]]);
  assert.equal(targets.layout[0].key,'raw');
  assert.deepEqual(mapping.destinations(current,fields,tools,read([],{mode:'K2 单采'})).layout,[]);
  for (const variant of ['dual','k2','moss']) {
    const generic = {variant:'branch',prompt_slot:'main'};
    const out = mapping.destinations(generic,fields,tools,read([],{branch:variant}),'mimi_moss_k2_native');
    assert.deepEqual(out.layout.map(t => t.key),variant === 'moss' ? ['main'] : []);
  }
});

test('MOSS layout preserves the current canvas by default while its BBox prompt uses centered yxyx', () => {
  const value = read({width:512,height:1024,items:[]},{w:512,h:1024});
  const spec = {kind:'prompt',key:'positive'};
  const raw = mapping.layoutEdits(spec,value,scene,false,{width:'w',height:'h'});
  const prompt = JSON.parse(raw.positive);
  assert.equal(prompt.bbox_coord_space,'abs_centralized');
  assert.deepEqual(prompt.items[0].bbox,[-384,-128,-128,128]);
  assert.equal(prompt.items[0].text,'DAWN');
  assert.deepEqual(JSON.parse(mapping.layoutEdits(moss,value,scene).raw).items[0].bbox,[128,128,384,384]);
  assert.deepEqual(JSON.parse(mapping.layoutEdits(moss,value,scene,true).raw).items,scene.items);
  assert.throws(() => mapping.layoutEdits(spec,read([],{quality_prefix:'prefix'}),scene,true),/质量前缀/);
  assert.throws(() => mapping.spatialPrompt(scene,1,1),/区域过小/);
});

test('KJ and core adapt to their own canvas, retain text and reject upstream sizing', () => {
  const value = read([]);
  const normalized = mapping.layoutEdits(kj,value,scene);
  assert.deepEqual(JSON.parse(normalized.raw),[{type:'text',desc:'title',text:'DAWN',x:.25,y:.125,w:.5,h:.25}]);
  assert.equal(normalized.body,'city');
  const pixel = mapping.layoutEdits(core,value,scene);
  assert.deepEqual(JSON.parse(pixel.raw),[{x:250,y:62.5,width:500,height:125,metadata:{type:'text',desc:'title',text:'DAWN'}}]);
  assert.throws(() => mapping.layoutEdits(core,value,scene,true),/上游/);
  const synced = mapping.layoutEdits({...core,edit_size:true},value,scene,true);
  assert.deepEqual([synced.w,synced.h],[1024,512]);
  const fields = ['raw','w','h'].map(key => ({key}));
  const tools = {layouts:[{...kj,mode:'mode',linked_import:true}]};
  assert.deepEqual(mapping.destinations({},fields,tools,read([],{mode:'always'})).layout,[]);
});

test('resolution changes validate both sides and match ResolutionSelector ratios, MP and ties to even', () => {
  const size = {width:'w',height:'h'};
  const fields = new Map([['w',{type:'int',max:1536}],['h',{type:'int',max:1024}]]);
  assert.deepEqual(mapping.sizeEdits(size,fields,1024,512),{w:1024,h:512});
  assert.throws(() => mapping.sizeEdits(size,fields,1024,2048),/画幅/);
  const selector = {ratio:'ratio',megapixels:'mp',multiple:'step'};
  const choices = new Map([['ratio',{input:'aspect_ratio',options:['21:9 (Ultrawide)','2:3 (Portrait Photo)']}],
    ['mp',{type:'float',min:0.1,max:16}]]);
  assert.deepEqual(mapping.sizeEdits(selector,choices,1024,1536),{ratio:'2:3 (Portrait Photo)',mp:1.5});
  assert.equal(mapping.sizeEdits(selector,choices,1344,576).ratio,'21:9 (Ultrawide)');
  assert.throws(() => mapping.sizeEdits(selector,choices,1024,1024),/画幅/);
  const value = read({width:512,height:512,items:[]},{ratio:'2:3 (Portrait Photo)',mp:1.5,step:16});
  assert.deepEqual(mapping.outputSize(selector,value,{width:1032,height:1048},true),{width:1024,height:1056});
  const edits = mapping.layoutEdits(moss,value,scene,false,selector,true);
  assert.equal(edits.use_layout,true);
  const enabled = JSON.parse(edits.raw);
  assert.deepEqual([enabled.width,enabled.height],[1024,1536]);
});

test('a camera change replaces only the generated line and keeps object descriptions', () => {
  const prefix = '[Camera & Perspective Reference] Projection: ';
  const base = 'city\nobject: sign with text DAWN';
  const first = mapping.withCamera(base,prefix + 'first');
  const second = mapping.withCamera(first,prefix + 'second');
  assert.equal(second,base + '\n' + prefix + 'second');
  assert.equal(mapping.withCamera(second,prefix + 'second'),second);
  assert.equal(mapping.promptText(JSON.stringify(scene)),'city');
  assert.equal(mapping.promptText('{freeform'),'{freeform');
});

function sceneConsole(database = {draft_id:'toolflow.v1',format_version:1,revision:0,content:{}}) {
  const origin = 'https://studio.invalid';
  let receive, failUpload, lost, duringUpload, receipt;
  const calls = [], uploads = [], renders = [], replies = [], buttons = {}, fields = {}, controls = {};
  const noop = () => {};
  const element = () => ({isConnected:true, append:noop, setAttribute:noop, classList:{contains:()=>false},
    click:noop, replaceChildren:noop, selectedOptions:[],hasAttribute:()=>false, getAttribute:()=>null});
  const $ = id => controls[id] ||= element();
  const modal = {addEventListener(type,fn) { this.closed = fn; },close() { this.open=false; this.closed?.(); }};
  const host = {postMessage(data,to) {
    assert.equal(to,origin);
    replies.push(data);
    if (data.action === 'render') {
      renders.push(data.mode);
      queueMicrotask(()=>emit('rendered',{id:data.id,mode:data.mode,blob:new Blob([data.mode],{type:'image/png'})}));
    }
  }};
  const emit = (action,fields={},source=host) => receive({source,origin,data:{type:'mimi.previz',version:1,action,...fields}});
  const sdk = {async api(url) {
    if (url.startsWith('/api/draft?')) return structuredClone(database);
    if (url === '/api/intake/assets/scope') return {scope:'library'};
    if (url.startsWith('/api/batches?') && receipt) return receipt;
    throw Object.assign(Error('not found'),{code:'batch_not_found'});
  }};
  async function call(op,data) {
    calls.push(op);
    if (op === 'scene_save') {
      if (data.document.revision !== database.revision) throw Object.assign(Error('conflict'),{code:'draft_conflict',status:409});
      Object.assign(database,structuredClone(data.document),{revision:database.revision+1});
      return structuredClone(database);
    }
    if (op === 'scene_submit') {
      if (lost) throw Error('disconnected');
      return batch(data.operation_id);
    }
    assert.equal(op,'scene_upload');
    uploads.push(data.mode);
    duringUpload?.();
    if (failUpload === uploads.length) throw Error('upload failed');
    return {ref:data.mode+'.png',resource:{scope:data.scope,resource_id:data.mode,version:'v'}};
  }
  const batch = operation_id => ({operation_id,batch_id:'b1',target:'local',items:[{workflow:'sample',job_id:'job'}]});
  const state = {id:'sample',current:{version:'v1',revision:0,target:'local',variant:'branch'},
    draft:{},draftStyles:{},draftInfo:{},picked:{}};
  const images = ['first','second','lines'].map(key=>({key,label:key,controls:[{name:key==='lines'?'lineart':'depth'}]}));
  const window = {ToolflowImages:{read:blob=>blob.text()},ToolflowPrevizMapping:mapping,
    addEventListener:(type,fn)=>{receive=fn;}};
  const context = require('node:vm').createContext({window,document:{querySelector:element,getElementById:$},
    parent:host,location:{origin},Blob,URL,URLSearchParams,setTimeout,clearTimeout,crypto:require('node:crypto').webcrypto});
  for (const script of ['scene-draft','previz']) {
    const src = require('node:fs').readFileSync(require.resolve('../plugins/toolflow/static/'+script+'.js'),'utf8');
    require('node:vm').runInContext(src,context);
  }
  const bridge = window.ToolflowPreviz.connect({state,$,sdk,call,tools:()=>({images}),modal,
    activeFields:()=>images.map(({key})=>({key,type:'image'})),el:element,line:element,
    button:(label,fn)=>{buttons[label]=fn;return element();},input:(value)=>({...element(),value}),
    select:(items,value,title)=>fields[title]={...element(),value},guard:fn=>fn,dialog:()=>{modal.open=true;},
    notify:noop,render:noop,updateBusy:noop,value:key=>state.draft[key] ?? (key==='branch'?'a':'')});
  bridge.start();
  const stored = bridge.draft.restore(structuredClone(database));
  if (stored) Object.assign(state.draft,stored.edits);
  const data = {id:require('node:crypto').randomUUID(),scene:{camera:'camera',layout:{...scene,items:[],
    bbox_format:'xyxy',bbox_coord_space:'abs'}}};
  emit('availability',{enabled:true,active:true});
  async function offer() {
    await emit('offer',data);
    const select = fields['深度图目标'];
    select.value = 'second';
    select.onchange();
  }
  return {offer,emit,data,modal,controls,buttons,state,uploads,renders,database,calls,replies,draft:bridge.draft,
    interrupt:n=>{failUpload=n;},editDuring:fn=>{duringUpload=fn;},disconnect:()=>{lost=true;},
    resolve:id=>{receipt=batch(id);}};
}

test('direct send renders selected channels, retries only the failed upload and undoes one saved revision', async () => {
  const h = sceneConsole();
  await h.emit('offer',h.data,{});
  assert.ok(!h.modal.open);
  await h.offer();
  assert.deepEqual(h.renders,[]);
  h.interrupt(2);
  await assert.rejects(h.buttons['仅填入'](),/upload failed/);
  assert.equal(h.database.revision,0);
  assert.deepEqual(h.state.draft,{});
  await h.buttons['仅填入']();
  assert.deepEqual(h.renders,['depth','lineart']);
  assert.deepEqual(h.uploads,['depth','lineart','lineart']);
  assert.equal(h.database.revision,1);
  assert.deepEqual(h.database.content.edits,{second:'depth.png',lines:'lineart.png'});
  assert.equal(h.database.content.scene.files[0].resource.resource_id,'depth');
  const restored = sceneConsole(h.database);
  restored.state.draft.lines = 'other';
  await assert.rejects(restored.draft.undo(),/分支或构图字段/);
  restored.state.draft.lines = 'lineart.png';
  await restored.draft.undo();
  assert.equal(h.database.revision,2);
  assert.deepEqual(h.database.content.edits,{});
});

test('one-click reuse requires the previous confirmed choices and an unchanged console', async () => {
  const h = sceneConsole();
  await h.offer();
  await h.buttons['仅填入']();
  const quick = () => h.emit('offer',{...h.data,id:require('node:crypto').randomUUID(),quick:true});
  await quick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.calls.filter(op=>op==='scene_submit').length,1);
  assert.equal(h.database.content.scene.routes.depth,'second');
  h.state.draft.branch = 'other';
  await quick();
  assert.ok(h.modal.open);
  assert.equal(h.calls.filter(op=>op==='scene_submit').length,1);
});

test('late uploads cannot replace a changed branch, instance, version or draft', async () => {
  for (const change of ['branch','target','version','edit','conflict']) {
    const h = sceneConsole();
    await h.offer();
    h.editDuring(()=>{
      if (change === 'conflict') h.database.revision=1;
      else if (change === 'branch' || change === 'edit') h.state.draft[change]='new';
      else h.state.current[change]='new';
    });
    await assert.rejects(h.buttons['仅填入'](),/已变化|conflict/);
    assert.equal(h.state.draft.second,undefined);
    assert.deepEqual(h.database.content,{});
  }
});

test('a lost handoff survives close and reopen and reconciles without a second submission', async () => {
  const h = sceneConsole();
  await h.offer();
  h.disconnect();
  await assert.rejects(h.buttons['发送并生图'](),/接管待核对/);
  const id = h.database.content.pending;
  assert.ok(id);
  await assert.rejects(h.draft.beforeClose(),/not found/);
  const reopened = sceneConsole(h.database);
  reopened.resolve(id);
  await reopened.draft.beforeClose();
  assert.equal(h.database.content.pending,null);
  assert.equal(h.database.content.last.operation_id,id);
  assert.ok(!reopened.calls.includes('scene_submit'));
  assert.ok(reopened.replies.some(r=>r.action==='accepted'));
});

test('after source removal saved references remain usable and double clicks take over once', async () => {
  const h = sceneConsole();
  await h.offer();
  await h.buttons['仅填入']();
  const reopened = sceneConsole(h.database);
  reopened.emit('availability',{enabled:false,active:true});
  assert.equal(reopened.controls.layout.hidden,true);
  await reopened.emit('offer',reopened.data);
  assert.ok(!reopened.modal.open);
  const first = reopened.draft.generate();
  await assert.rejects(reopened.draft.generate(),/正忙/);
  await first;
  assert.equal(reopened.calls.filter(op=>op==='scene_submit').length,1);
  assert.equal(h.database.content.scene.files.length,2);
  const id = h.database.content.last.operation_id;
  await reopened.draft.generate();
  assert.notEqual(h.database.content.last.operation_id,id);
});

test('panel broker pins the live source, flushes parked toolflow on close and revokes disabled sources', async () => {
  const origin = 'https://studio.invalid', noop = () => {};
  const events = {}, nodes = {}, windows = {};
  const element = () => ({dataset:{},setAttribute:noop,removeAttribute:noop,remove:noop,
    classList:{add:noop,remove:noop},appendChild:noop});
  function frame() {
    const node = {...element(),cloneNode:frame,addEventListener:(name,fn)=>{node[name]=fn;}};
    const location = {origin,replace(pathname) {
      this.pathname = pathname;
      windows[pathname] = node;
      node.contentDocument = {URL:origin+pathname,querySelectorAll:()=>[{sheet:true},{sheet:true}],
        documentElement:{getBoundingClientRect:noop,removeAttribute:noop}};
    }};
    const received = [];
    node.contentWindow = {location,received,postMessage(data,to) { assert.equal(to,origin); received.push(data); }};
    return node;
  }
  nodes.panelHost = element();
  nodes.panelFrame = frame();
  let closed = 0, refreshed = 0;
  const window = {addEventListener:(name,fn)=>{events[name]=fn;},
    BridgeSDK:{api:async ()=>({capabilities:[{plugin:'previz',name:'previz.scene.validate'}]})},
    MimiJobs:{restore:async()=>{refreshed++;},beforeClose:async()=>{closed++; return {accepted:true,active:true};}}};
  const document = {readyState:'loading',body:element(),addEventListener:noop,getElementById:id=>nodes[id],
    querySelector:()=>null,querySelectorAll:()=>[]};
  const src = require('node:fs').readFileSync(require.resolve('../web/static/panel.js'),'utf8');
  require('node:vm').runInNewContext(src,{document,window,location:{origin,search:'',hash:''},URL,URLSearchParams,
    crypto:require('node:crypto').webcrypto,history:{pushState:noop},watchQueue:noop,
    requestAnimationFrame:fn=>fn(),queueMicrotask,clearTimeout,setTimeout:(fn,ms)=>setTimeout(fn,ms).unref()});
  const panels = window.agentBridgePanels;
  const refresh = (...ids) => panels.refresh({local_admin:true,panels:ids.map(id=>({id,url:'/plugin/'+id+'/'}))});
  await refresh('toolflow','previz','creative_studio');
  const message = (source,action,fields={})=>events.message({origin,source,data:{type:'mimi.previz',version:1,action,...fields}});
  async function ready(id) {
    const node = windows['/plugin/'+id+'/'];
    node.load();
    message(node.contentWindow,'ready');
    await new Promise(resolve=>setImmediate(resolve));
    return node.contentWindow;
  }
  panels.open('previz');
  const source = await ready('previz');
  assert.equal(source.received.at(-1).enabled,true);
  const id = require('node:crypto').randomUUID();
  message({...source},'offer',{id});
  assert.equal(panels.current(),'previz');
  message(source,'offer',{id});
  assert.equal(panels.current(),'toolflow');
  const tool = await ready('toolflow');
  assert.equal(tool.received.filter(m=>m.action==='offer').length,1);
  message(tool,'render',{id,mode:'depth'});
  assert.equal(source.received.at(-1).action,'render');
  message(source,'rendered',{id:'expired'});
  assert.equal(tool.received.filter(m=>m.action==='rendered').length,0);
  message(source,'rendered',{id,mode:'depth'});
  assert.equal(tool.received.at(-1).action,'rendered');
  message(tool,'accepted');
  assert.equal(refreshed,1);
  message(tool,'done',{id});
  panels.open('previz');
  const closing = window.MimiJobs.beforeClose();
  const save = tool.received.at(-1);
  assert.equal(save.action,'save');
  message(source,'saved',{id:save.id,ok:true});
  assert.equal(closed,0);
  message(tool,'saved',{id:save.id,ok:true});
  assert.equal((await closing).active,true);
  assert.equal(closed,1);
  panels.open('creative_studio');
  const creative = await ready('creative_studio');
  const nested = {parent:creative,location:{origin,pathname:'/plugin/previz/',search:'?creative='+'a'.repeat(32)},
    postMessage:noop};
  message(nested,'ready');
  message(nested,'offer',{id});
  assert.equal(panels.current(),'toolflow');
  assert.equal(tool.received.filter(m=>m.action==='offer').length,2);
  message(nested,'cancel',{id});
  panels.open('toolflow');
  await refresh('toolflow');
  assert.equal(tool.received.at(-1).enabled,false);
  const rejected = window.MimiJobs.beforeClose();
  message(tool,'saved',{id:tool.received.at(-1).id,ok:false,message:'conflict'});
  await assert.rejects(rejected,/conflict/);
  assert.equal(closed,1);
});
