const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {groupsOf, plan} = require('../plugins/toolflow/static/image-review.js');

const text = key => ({key, type:'textarea'});
const slot = key => ({key, type:'slot'});
const manager = key => ({key, type:'loras'});
const batch = {key:'batch', type:'int', input:'batch_size', min:1, max:8};

function workflowStyles() {
  const window = {addEventListener() {}, BridgeHelp:{button() { return {}; }},
    ToolflowLoras:{connect:() => ({preview:rows => ({rows}), editor:rows => [{rows}]})}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../plugins/toolflow/static/styles.js'),'utf8'),
    {window, structuredClone, URLSearchParams});
  function el(tag, cls, textContent) {
    return {tag, textContent, children:[], append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; }};
  }
  const line = (...nodes) => { const row = el('div'); row.append(...nodes); return row; };
  const controls = {}, archives = [];
  const $ = id => controls[id] ||= el(id);
  const state = {id:'example', current:{kind:'mimi', version:'workflow-1', revision:2, bindings:{},
    fields:[{...slot('MB'),bank:'MB',stage:'moss',label:'MOSS'}, {...slot('KB'),bank:'KB',stage:'k2',label:'K2'}],
    styles:['MB03','KB08','MB04'].map(id => ({id, name:id, bank:id.slice(0,2), count:16, active:12}))},
    draft:{}, defaults:{MB:'MB03', KB:'KB08'}};
  const rows = Array.from({length:16},(_,i) => ({name:'wash', strength:.5 + i*1e-8,
    clipStrength:i%2 ? 0 : -1e-12, active:i%4 !== 1, version:String(i)}));
  const sdk = {async api(url) {
    if (url.endsWith('/libraries')) return {libraries:[{id:'s', type:'style-md', enabled:true, name:'Styles'}]};
    if (url.endsWith('/scope')) return {scope:'scope'};
    const params = new URLSearchParams(url.split('?')[1]);
    if (params.get('version') !== 'v1') throw Error('资源版本冲突');
    return {style:archives[0], version:'v1'};
  }};
  let dialog;
  const helpers = {state, $, sdk, el, line, guard:fn => fn, notify() {}, wrapChoice() {},
    input:(value,title,type) => ({value,title,type}), button:(textContent,onclick) => ({textContent,onclick,isConnected:true}),
    select:(options,current,title) => ({options,value:String(current),title,selectedOptions:[{text:'Styles'}]}),
    dialog:(title,...nodes) => { dialog = line(...nodes); helpers.modal.open = true; }, fold:(title,node) => line(node), modal:{close() { this.open = false; }},
    value:key => state.draft[key] ?? state.defaults[key], edit:(k,v) => { state.draft[k] = v; },
    visible:() => true, render() {}, changed() {}, call:async (op,data) => ({rows:data.styles.map(() => rows)}),
    post:async (url,body) => { assert.equal(url,'intake/assets/style'); archives.push(structuredClone(body)); return {id:1}; }};
  const styles = window.ToolflowStyles.connect(helpers);
  styles.reset();
  function nodes(node = dialog) { return [node, ...(node.children || []).flatMap(nodes)]; }
  const find = title => nodes().find(n => n.textContent === title || n.title === title);
  const click = title => find(title).onclick();
  return {state, styles, archives, $, nodes, find, click, rows, helpers, window};
}

function workshop(h) {
  const {window,state,helpers,$}=h;
  let sent, incoming;
  window.parent={BridgeWorkshop:{workflow:{available:()=>true,restore(){},take:()=>incoming,
    send:(_,data)=>{sent=structuredClone(data);}}}};
  window.ToolflowImages=require('../plugins/toolflow/static/image-review.js');
  window.BridgeSDK=helpers.sdk;
  $('select').selectedOptions=[{text:'Example'}];
  $('select').options=[{text:'Example',value:state.id}];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../plugins/toolflow/static/creative.js'),'utf8'),
    {window,document:{},structuredClone,URLSearchParams});
  window.ToolflowCreative.connect({...helpers,styles:h.styles,code:textContent=>({textContent}),
    activeFields:()=>state.current.fields,recipeKeys:side=>state.current.fields.filter(f=>f.type==='slot' &&
      f.stage===(side==='m'?'moss':'k2')).map(f=>f.key)});
  return {async exportDraft(){
    $('creative').onclick();
    await h.click('送往创作中心');
    return sent;
  },receive(data,saved){
    incoming=structuredClone(data);
    window.ToolflowCreative.requested();
    return window.ToolflowCreative.loaded(saved);
  }};
}

test('workshop returns editable slots in source order and replaces just one side',async()=>{
  const h=workflowStyles(),link=workshop(h);
  h.state.defaults.mode='双采';
  await collectPair(h);
  await h.styles.importArchive({archive_status:'complete',archive_version:'v2',archive_groups:h.archives[0].groups});
  h.click('按组临时载入');
  const original=structuredClone(h.state.draftInfo);
  const data=await link.exportDraft();
  assert.deepEqual(data.groups.map(g=>g.stage),['k2','moss']);
  const group=data.groups[1];
  assert.equal(group.active,false);
  assert.deepEqual(group.rows,original.draft_MB.group.rows);
  const back={title:group.name,workflow:data.workflow,groups:[group],origin:data.origin};
  await link.receive(back);
  assert.equal(h.find('目标管理器 · 1').value,'MB');
  h.click('编辑第 1 组');
  h.nodes().find(node=>node.rows).rows[1].strength=0.125;
  h.click('更新分组');
  await h.click('仅本次应用');
  const edited=structuredClone(original);
  edited.draft_MB.group.rows[1].strength=0.125;
  assert.deepEqual(h.state.draftInfo.draft_MB.group,edited.draft_MB.group);
  assert.deepEqual(structuredClone(h.state.draftInfo.draft_KB),original.draft_KB);
  assert.ok(h.state.draftStyles.draft_MB.every(r=>!r.active));
  const next=workflowStyles();
  const saved=JSON.parse(JSON.stringify(h.window.ToolflowCreative.snapshot().draft));
  await workshop(next).receive({workflow:h.state.id,open:true},saved);
  assert.equal(next.state.draftInfo.draft_MB.group.rows[1].strength,0.125);
  next.$('undo-styles').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(next.state.draftInfo)),JSON.parse(JSON.stringify(original)));
  h.$('undo-styles').onclick();
  assert.deepEqual(structuredClone(h.state.draftInfo),original);
  h.state.current.revision++;
  await assert.rejects(async()=>link.receive(back),/变化/);
  assert.deepEqual(structuredClone(h.state.draftInfo),original);
});

test('workshop keeps separate layer slots and checks the original manager before import',async()=>{
  const h=workflowStyles(),link=workshop(h);
  h.state.defaults.mode='MOSS 单采';
  h.state.current.fields.push({...slot('445'),bank:'layer',stage:'moss',label:'Layer'});
  h.state.defaults['445']='MB03';
  const data=await link.exportDraft();
  assert.deepEqual(data.groups.map(group=>[group.manager,group.rows.length]),[['MB',16],['445',16]]);
  await link.receive(data);
  assert.equal(h.find('目标管理器 · 1').value,'MB');
  assert.equal(h.find('目标管理器 · 2').value,'445');
  h.state.draft.MB='MB04';
  assert.throws(()=>h.click('仅本次应用'),/变化/);
  await assert.rejects(link.receive(data),/变化/);
  assert.deepEqual(h.state.draft,{MB:'MB04'});
});

test('direct stack returns row flags from draft info instead of muted execution rows',async()=>{
  const h=workflowStyles(),link=workshop(h);
  h.state.current.kind='generic';
  const field={...manager('a'),label:'A'};
  h.state.current.fields=[field];
  h.styles.applyDraft(field,h.rows,'Pair',{active:false,stage:'unknown',rows:h.rows,order:3});
  const data=await link.exportDraft();
  assert.deepEqual(data.groups[0].rows,h.rows);
  assert.equal(data.groups[0].version,undefined);
  await link.receive(data);
  assert.equal(h.find('目标管理器 · 1').value,'a');
  await h.click('仅本次应用');
  assert.ok(h.state.draft.a.every(row=>!row.active));
  assert.equal(h.state.draftInfo.draft_a.group.order,3);
  await h.styles.editStyle(field,'');
  assert.equal(h.find('组开关 · 1').value,'off');
});

test('legacy items still enter the row editor and opening alone never imports them',async()=>{
  const h=workflowStyles(),link=workshop(h);
  const data={workflow:h.state.id,items:h.rows,title:'Rows'};
  await link.receive({...data,open:true});
  assert.equal(h.helpers.modal.open,undefined);
  await link.receive(data);
  h.find('目标管理器或空槽').value='KB08';
  await h.click('仅本次应用');
  assert.deepEqual(h.state.draft,{KB:'draft_KB'});
  assert.deepEqual(structuredClone(h.state.draftStyles.draft_KB),h.rows);
});

test('historical recipe fields are opt-in, grouped validation is atomic and undo includes text',async()=>{
  const h=workflowStyles(),link=workshop(h);
  h.state.current.fields.push(text('76.value'),{type:'int',key:'steps',label:'Steps'});
  h.state.defaults.mode='双采';
  h.state.draft['76.value']='original';
  const recipe={scope:'s',recipe_id:'one',version:'past',revision:7};
  const archive={archive_status:'complete',archive_version:'past',archive_groups:[{stage:'K2',active:false,
    loras:[{name:'ink',model_weight:.7,clip_weight:0,active:true,version:'a'},{name:'ink',active:false}]}]};
  const data={workflow:h.state.id,title:'same',recipe,archive,positive:'history',params:{steps:10}};
  const current={scope:recipe.scope,revision:7,item:{...recipe,version:'head'}};
  h.helpers.sdk.api=async url=>{
    assert.equal(new URL(url,'http://localhost').searchParams.get('version'),'past');
    return current;
  };
  await link.receive(data);
  const boxes=h.nodes().filter(n=>n.type==='checkbox');
  assert.equal(boxes.length,2);
  assert.ok(boxes.every(box=>!box.checked));
  boxes[0].checked=true;boxes[0].onchange();
  const target=h.find('目标管理器 · 1');
  assert.equal(target.value,'KB');target.value='MB';
  await assert.rejects(h.click('仅本次应用'),/版本/);
  current.item.version='past';
  await assert.rejects(h.click('仅本次应用'),/阶段/);
  let resume;
  const api=h.helpers.sdk.api;
  h.helpers.sdk.api=()=>new Promise(resolve=>{resume=resolve;});
  target.value='KB';
  const pending=h.click('仅本次应用');
  h.helpers.modal.close();resume(current);await pending;
  assert.deepEqual(h.state.draft,{'76.value':'original'});
  h.helpers.sdk.api=api;
  await link.receive(data);
  const prompt=h.nodes().find(n=>n.type==='checkbox');
  prompt.checked=true;prompt.onchange();
  await h.click('仅本次应用');
  assert.deepEqual(h.state.draft,{'76.value':'history',KB:'draft_KB'});
  const group=h.state.draftInfo.draft_KB.group;
  assert.deepEqual(group.source,recipe);
  assert.equal(group.version,undefined);assert.equal(group.rows[1].version,undefined);
  assert.equal(group.rows[0].version,'a');assert.equal(group.rows[0].clipStrength,0);
  assert.deepEqual(h.state.draftInfo['recipe/76.value'].source,recipe);
  h.$('undo-styles').onclick();
  assert.deepEqual(h.state.draft,{'76.value':'original'});
  assert.deepEqual(Object.keys(h.state.draftInfo),[]);
});

async function collectPair(h, indices = [1,2]) {
  h.$('collect').onclick();
  const boxes = h.nodes().filter(n => n.type === 'checkbox');
  for (const i of indices) { boxes[i].checked = true; boxes[i].onchange(); }
  await h.click('下一步 · 已选 2 组');
  h.find('画风名称').value = 'Pair';
  await h.click('保存到画风库');
}

test('manager collection preserves selection order, spare slots and independent row flags', async () => {
  const h = workflowStyles();
  await collectPair(h);
  const [first, second] = h.archives[0].groups;
  assert.deepEqual([first.stage, first.active, second.stage, second.active], ['k2',true,'moss',false]);
  assert.equal(second.version,'workflow-1');
  for (const group of [first,second]) assert.deepEqual(group.loras, h.rows.map(r => ({name:r.name,
    active:r.active, model_weight:r.strength, clip_weight:r.clipStrength, version:r.version})));
});

test('import by version, edit one side, save a variant, reopen and undo both targets', async () => {
  const h = workflowStyles();
  await collectPair(h);
  const original = structuredClone(h.archives[0]);
  const resource = {scope:'scope', id:1, resource_id:'pair', version:'v1'};
  await assert.rejects(h.styles.importArchive({...resource,version:'v0'}), /版本冲突/);
  await h.styles.importArchive(resource);
  assert.equal(h.find('目标管理器 · 1').value, 'KB');
  assert.equal(h.find('目标管理器 · 2').value, 'MB');
  h.click('编辑第 1 组');
  h.nodes().find(node => node.rows).rows[1].clipStrength = '-0.123456789';
  h.click('更新分组');
  h.click('按组临时载入');
  const {draftStyles, draftInfo} = h.state;
  assert.ok(draftStyles.draft_MB.every(r => !r.active));
  assert.equal(draftInfo.draft_MB.group.rows[0].active,true);
  assert.equal(draftInfo.draft_MB.group.source.version,'v1');
  assert.equal(draftInfo.draft_KB.group.order,0);
  await collectPair(h, [1,0]);
  const expected = structuredClone(original.groups);
  expected[0].loras[1].clip_weight = -0.123456789;
  assert.deepEqual(h.archives[1].groups,expected);
  assert.deepEqual(h.archives[0],original);
  h.$('undo-styles').onclick();
  assert.deepEqual(h.state.draft,{});
  assert.equal(Object.keys(draftStyles).length,0);
  const complete = {archive_status:'complete', archive_version:'v2', archive_groups:expected,
    groups:[original.groups[0]], inactive:[{name:'duplicate'}]};
  await h.styles.importArchive(complete);
  assert.equal(h.find('目标管理器 · 3'),undefined);
  h.find('目标管理器 · 2').value = 'skip';
  h.click('按组临时载入');
  assert.deepEqual(h.state.draft,{KB:'draft_KB'});
  assert.equal(draftStyles.draft_KB[1].clipStrength,-0.123456789);
  assert.deepEqual(complete.archive_groups,expected);
});

test('ambiguous groups and legacy inactive rows require review before any draft edit', async () => {
  const h = workflowStyles();
  await h.styles.importArchive({archive_status:'conflict', archive_version:'stale',
    archive_groups:[{stage:'moss', active:true,loras:[{name:'ignore'}]}],
    groups:[{stage:'k2',loras:[{name:'one'}]}], inactive:[{name:'two',model_weight:0}]});
  assert.ok(h.nodes().some(n => n.textContent?.includes('顺序待确认')));
  assert.equal(h.find('阶段 · 2').value,'unknown');
  assert.equal(h.find('目标管理器 · 2').value,'');
  assert.throws(() => h.click('按组临时载入'),/确认组开关/);
  const toggle = h.find('组开关 · 1');
  toggle.value = 'on';
  toggle.onchange();
  h.find('目标管理器 · 2').value = 'KB';
  assert.throws(() => h.click('按组临时载入'),/只能接收一组/);
  assert.deepEqual(h.state.draft,{});
});

test('a restored draft can enable a group without reactivating its disabled rows', async () => {
  const first = workflowStyles();
  await collectPair(first);
  await first.styles.importArchive({archive_status:'complete',archive_version:'archive-2',model_version:'base-v2',
    archive_groups:first.archives[0].groups});
  first.click('按组临时载入');
  const next = workflowStyles();
  for (const key of ['draft','draftInfo','draftStyles','picked']) {
    next.state[key] = JSON.parse(JSON.stringify(first.state[key]));
  }
  await next.styles.editStyle(next.state.current.fields[0], 'draft_MB');
  const enabled = next.find('组开关 · 1');
  assert.equal(enabled.value,'off');
  enabled.value = 'on';
  enabled.onchange();
  next.click('按组临时载入');
  assert.deepEqual(next.state.draftStyles.draft_MB.map(r => r.active),next.rows.map(r => r.active));
  await collectPair(next, [1,0]);
  assert.equal(next.archives[0].model_version,'base-v2');
  next.$('undo-styles').onclick();
  assert.deepEqual(next.state.draftStyles.draft_MB,structuredClone(first.state.draftStyles.draft_MB));
});

const mimi = {kind:'mimi', fields:[
  ...['76.value','293.value','26.text','454.text'].map(text), slot('MB'), slot('KB'),
  ...['on305','on467','on475','on474','use_layout','save302','compare'].map(key => ({key, type:'bool'})),
  {...batch, key:'22.batch_size'}
]};
function meta() {
  const groups = groupsOf({groups:[
    {stage:'moss', loras:[{name:'A', model_weight:0, clip_weight:-0.25}, {name:'B', active:false}]},
    {stage:'krea', loras:[{name:'C', model_weight:0.5}]}
  ]});
  return {groups, positive:'clouds <lora:A:0>', negative:'blur'};
}

test('one image replaces both MIMI stacks and disables additive prompt paths without mutating the source', () => {
  const data = meta();
  const {edits, stacks} = plan(mimi, mimi.fields, '双采', data, 'single');
  assert.equal(edits['76.value'], 'clouds');
  assert.equal(edits['293.value'], '');
  assert.equal(edits['26.text'], 'blur');
  assert.equal(edits['454.text'], 'blur');
  for (const key of ['on305','on467','on475','on474','use_layout','save302','compare']) assert.equal(edits[key], false);
  assert.deepEqual([edits.bus, edits.m, edits.k, edits['22.batch_size']], ['分侧','B','B',1]);
  assert.deepEqual(stacks.map(row => row.field.key), ['MB','KB']);
  assert.deepEqual(stacks[0].rows[0], {name:'A', strength:0, clipStrength:-0.25, active:true});
  assert.equal(stacks[0].rows[1].active, false);
  assert.equal(stacks[1].rows[0].clipStrength, 0.5);
  assert.deepEqual(data, meta());
  data.groups[1].target = 'skip';
  assert.equal(plan(mimi, mimi.fields, '双采', data, 'single').edits.k, '底模');
});

test('prompt only, style only, disabled groups and incompatible branches have separate outcomes', () => {
  const data = meta();
  data.groups.pop();
  const apply = (mode, action) => plan(mimi, mimi.fields, mode, data, action);
  const prompts = apply('双采', 'prompts');
  assert.equal(prompts.edits.bus, undefined);
  assert.deepEqual(prompts.stacks, []);
  const styles = apply('双采', 'styles');
  assert.equal(styles.edits['76.value'], undefined);
  assert.equal(styles.edits.m, 'B');
  assert.equal(styles.edits.k, '底模');
  assert.throws(() => apply('K2 单采','single'), /当前采样模式/);
  data.groups[0].target = 'k';
  assert.equal(apply('K2 单采','single').stacks[0].field.key, 'KB');
  data.groups[0].target = 'skip';
  assert.throws(() => apply('双采','styles'), /画风组/);
  data.groups = [];
  const clean = apply('双采', 'single');
  assert.deepEqual([clean.edits.m, clean.edits.k], ['底模','底模']);
});

test('generic control honors the prompt slot and active variant, replaces unused stacks and rejects unsafe mappings', () => {
  const fields = [text('custom'), text('positive'), text('negative'), manager('a'), manager('b'), batch];
  const current = {kind:'generic', prompt_slot:'custom', fields:[...fields, manager('inactive')]};
  const data = meta();
  data.groups.pop();
  const {edits, stacks} = plan(current, fields, null, data, 'single');
  assert.deepEqual({...edits}, {custom:'clouds', negative:'blur', batch:1});
  assert.deepEqual(stacks.map(item => item.field.key), ['a','b']);
  assert.deepEqual(stacks[1].rows, []);
  assert.throws(() => plan(current, fields.slice(0, 3), null, data, 'single'), /管理器/);
  assert.throws(() => plan(current, fields.slice(0, 4), null, meta(), 'single'), /组数/);
  assert.throws(() => plan(current, fields.slice(2), null, data, 'single'), /主提示词/);
  assert.throws(() => plan(current, [...fields, {...batch, min:2}], null, data, 'single'), /批量/);
});

test('explicit parameter matching preserves 64-bit seeds, selects the first pass, and respects input limits', () => {
  const fields = [
    {key:'first', type:'seed', input:'noise_seed'},
    {key:'first.action', type:'select', options:['fixed','randomize']},
    {key:'second', type:'seed', input:'seed'},
    {key:'cfg', type:'float', min:0, max:10, step:0.1},
    {key:'stepCount', type:'int', input:'steps', max:50},
    {key:'scheduler', type:'select', options:['karras']},
    {key:'sampler_name', type:'select', options:['euler']},
    {key:'width', type:'int', min:32, step:8},
    {key:'height', type:'int', min:32, step:8}
  ];
  const sampler = {seed_text:'18446744073709551615', seed:18446744073709551615, cfg:4.25, steps:60,
    sampler:'Euler', scheduler:'unsupported'};
  const {edits} = plan({fields}, fields, null, {size:[513,768], sampler}, 'parameters');
  assert.deepEqual({...edits}, {first:sampler.seed_text, 'first.action':'fixed', cfg:4.25, sampler_name:'euler', height:768});
  assert.throws(() => plan({fields}, fields, null, {sampler:{seed:sampler.seed}}, 'parameters'), /没有匹配/);
});

test('host routes actual image files from the shell or a same-origin panel, after specialized drops', () => {
  const events = [];
  const location = {origin:'https://studio.test'};
  let panel = '';
  function makeDoc(id) {
    const doc = {URL:location.origin + '/plugin/' + id + '/', documentElement:{dataset:{bridgePanel:id}},
      addEventListener() {}, querySelectorAll() { return []; }};
    doc.defaultView = {addEventListener(type, fn) { this[type] = fn; }};
    return doc;
  }
  const document = makeDoc('host'), window = document.defaultView;
  const nested = makeDoc('sample');
  nested.defaultView.top = window;
  const frame = {contentDocument:nested, dataset:{panelUrl:'/plugin/toolflow/'},
    contentWindow:{postMessage(data, origin) { events.push([data.type, data.files[0], origin]); }}};
  document.getElementById = id => id === 'panelFrame' ? frame : {classList:{contains:() => false}};
  window.agentBridgePanels = {current:() => panel, openTab(id) { events.push(id); return true; }};
  window.openGalleryFiles = files => events.push(files[0]);
  const code = fs.readFileSync(path.join(__dirname, '../web/static/image-drop.js'), 'utf8');
  const sendToPanel = (id, ready, message) => events.push([id,ready,message.target,message.file]);
  vm.runInNewContext(code, {document, window, location, URL, sendToPanel, toast:text => events.push(text)});
  window.StudioImageDrop.installPanel(frame);
  const file = {name:'test.png', type:'image/png'};
  const drop = {target:{}, preventDefault(){}, dataTransfer:{files:[file]}};
  window.drop({...drop, defaultPrevented:true});
  window.drop({...drop, dataTransfer:{files:[{name:'file.json'}]}});
  assert.equal(events.length, 0);
  window.drop(drop);
  panel = 'sample';
  nested.defaultView.drop(drop);
  assert.deepEqual(events, ['gal',file,'gal',file]);
  panel = 'toolflow';
  window.drop(drop);
  assert.match(events.at(-1), /加载中/);
  frame.contentDocument = makeDoc('toolflow');
  window.drop(drop);
  assert.deepEqual(events.at(-1), ['bridge.workflow.images', file, location.origin]);

  window.agentBridgePanels.localAdmin = () => true;
  window.agentBridgePanels.list = () => [{id:'intake'}, {id:'lora_hub'}];
  const model = {name:'ink.SAFETENSORS'};
  for (const view of [window, nested.defaultView]) {
    view.drop({...drop, dataTransfer:{files:[model]}});
    assert.deepEqual(events.at(-1), ['lora_hub','installDialog',undefined,model]);
  }
  window.drop({...drop, dataTransfer:{files:[model, file]}});
  assert.match(events.at(-1), /一个 LoRA/);
  window.importStudioWorkflow = json => events.push(json);
  const json = {name:'test.JSON'};
  nested.defaultView.drop({...drop, dataTransfer:{files:[json]}});
  assert.equal(events.at(-1), json);
  const buttons = new Map();
  document.body = {append() {}};
  document.createElement = () => ({setAttribute(){}, close(){}, showModal(){},
    append(node){ buttons.set(node.textContent,node); }});
  for (const [label,kind] of [['导入提示词库','prompt'], ['导入画风库','style']]) {
    window.drop(drop);
    assert.ok(buttons.has('导入图片内的工作流'));
    buttons.get(label).onclick();
    assert.deepEqual(events.at(-1), ['intake','dropzone',kind,file]);
  }
});
