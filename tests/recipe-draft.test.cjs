'use strict';
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const read = path => readFileSync(join(__dirname,'..',path),'utf8');
const seed = '18446744073709551615';
const member = (name, weight=.7) => ({name, active:true, model_weight:weight, clip_weight:.5, version:'1'});
const group = (stage, ...loras) => ({stage,loras});
function recipe(fields={}, version='v1') {
  return {scope:'S',recipe_id:'R',title:'画风',version,current_version:'v2',candidate:false,
    snapshot:{model:'base',model_version:'1',workflow:'demo',style_words:'ink',groups:[],
      params:{text:'original character, dawn',seed,negative:'clear',steps:20}, ...fields}};
}
const image = {scope:'S',resource_id:'I',version:'H',recipes:[{scope:'S',recipe_id:'R',version:'v1'}]};
const slot = key => ({key,type:'loras',node:key,input:'loras'});
const stub = () => {};
class Element {
  constructor(tag, className, text) {
    Object.assign(this,{tag,className,textContent:text || '',hidden:false,value:'',dataset:{},children:[],isConnected:true});
  }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) {
    for (const child of this.children) child.isConnected=false;
    this.children=nodes;
  }
  setAttribute(k,v) { this[k]=v; }
  before() {}
  after() {}
  focus() {}
  showModal() { this.open=true; }
  close(value) { this.returnValue=value; this.open=false; this.onclose(); }
  remove() { this.isConnected=false; }
  closest() { return null; }
  addEventListener(type, fn) { (this.listeners ||= {})[type] ||= []; this.listeners[type].push(fn); }
  all() { return [this,...this.children.flatMap(child=>child.all())]; }
}
function page(source=recipe(),options={}) {
  const nodes = new Map(), calls=[], notices=[], reads=[], sweeps=[], writes=[], adviceCalls=[];
  const $ = key => {
    if(!nodes.has(key)) nodes.set(key,new Element(key));
    return nodes.get(key);
  };
  const origin='http://localhost', doc={URL:origin+'/plugin/intake/'};
  $('#panelFrame').contentDocument=doc;
  $('#panelFrame').dataset.panelUrl='/plugin/intake/';
  const fields=options.fields || [{key:'text',type:'textarea'},{key:'negative',type:'textarea'},{key:'seed',type:'seed'},
    {key:'steps',type:'int'},slot('moss'),slot('k2')];
  const content={workflow:'demo',params:{text:'my character',negative:'current',seed:'77',steps:'10'},
    loraDrafts:{moss:{stack:[]},k2:{stack:[]}},selected:{material:'ref'},fixed:[],seedPlan:'fixed',materials:[]};
  if(options.params) Object.assign(content.params,options.params);
  const draft={draft_id:'main',revision:7,content};
  const previews=new WeakSet();
  const host = vm.createContext({$,location:{origin},structuredClone,URL,URLSearchParams,clearTimeout:stub,setTimeout:stub,
    document:{addEventListener:stub,querySelectorAll:()=>[],querySelector:()=>null},addEventListener:stub,
    state:{wf:'demo',detail:{id:'demo',prompt_slot:'text',fields,...(options.detail||{})}},BridgeHelp:{button:stub},toast:text=>notices.push(text),
    refreshStatus:stub,loadPresets:stub,checkSetup:stub,openSetup:stub,generate:stub,searchLora:stub,searchLoraToAdd:stub,
    agentBridgePanels:{ready:()=>true,localAdmin:()=>true,current:()=>'intake',generation:()=>1,
      openTab:tab=>{calls.push(tab);return true;}},
    MimiDraft:{snapshot(){const copy=structuredClone(draft);previews.add(copy);return copy;},
      apply(patch,preview){
        assert.ok(previews.delete(preview));
        assert.deepEqual(preview,draft);
        writes.push(structuredClone(patch));
        return structuredClone(draft);
      }},
    LoRASweep:{open:async data=>sweeps.push(structuredClone(data))}
  });
  host.window=host;
  const service=host.MimiDraft;
  for(const name of ['workflow','desk']) vm.runInContext(read('web/static/'+name+'.js'),host);
  Object.assign(host,{MimiDraft:service,loadWorkflows:async()=>{},collectParams:()=>({...content.params})});
  vm.runInContext(read('web/static/app.js'),host);
  const root = new Element('section');
  const intake = vm.createContext({document:doc,parent:host,URLSearchParams,structuredClone,MODE:'embedded',IS_STANDALONE:false,
    el:(...args)=>new Element(...args),toast:text=>notices.push(text),errText:e=>e.message,
    api:async (path,request={})=>{
      if(path==='/api/intake/style-advice'){
        adviceCalls.push({path,method:request.method,body:structuredClone(request.body)});
        if(!options.advice) throw Error('StyleAdvice 模块未加载');
        return options.advice(request.body,request);
      }
      const params=Object.fromEntries(new URL(path,origin).searchParams);
      reads.push(params);
      if(params.view==='image') return {item:structuredClone(options.image)};
      const item=[source,options.compare].find(r=>r && r.recipe_id===params.recipe_id && r.version===params.version);
      assert.ok(item);
      return {item:structuredClone(item)};
    }});
  intake.window=intake;
  if(options.advice) vm.runInContext(read('plugins/intake/static/style-advice.js'),intake);
  vm.runInContext(read('plugins/intake/static/recipe-draft.js'),intake);
  intake.RecipeDraft.mount(root,source,options);
  const find = name => root.all().find(el=>el.tag==='button' && el.textContent===name);
  const click = name => {
    const button=find(name);
    assert.ok(button,name+' · '+root.all().map(el=>el.textContent).join(' '));
    assert.ok(!button.disabled,name);
    return button.onclick();
  };
  return {host,intake,doc,root,click,find,content,fields,reads,sweeps,writes,calls,notices,adviceCalls};
}

function archivePage(check={lora_checked:true},options={}) {
  const h=page(recipe(),options);
  h.doc.body=h.root;
  h.host.activateLoraField=key=>{h.active=key;};
  const adviceApi=h.intake.api;
  Object.assign(h.intake, {
    LOGIC:require('../plugins/intake/static/logic.js'),styleCheckBusy:false,styleCheckState:{},
    api:async (path,request={})=>{
      if(path==='/api/intake/style-advice') return adviceApi(path,request);
      if(options.api) return options.api(path,request,h);
      h.reads.push(path);
      return typeof check==='function'?check(path,request,h):check;
    },
  });
  vm.runInContext(read('plugins/intake/static/app-gen.js'),h.intake);
  return h;
}

function genPage(slots, groups, options={}) {
  const item={file:'ink.md',archive_status:'complete',archive_version:'v1',archive_groups:groups,
    positive:'scene',negative:'mist',...(options.item||{})};
  const check={items:[item],lora_checked:true,...(options.check||{})};
  const h=archivePage(check,options);
  const c=h.intake, nodes=new Map();
  const byId=id=>{
    if(!nodes.has(id)) nodes.set(id,new Element('div'));
    return nodes.get(id);
  };
  const detail={id:'demo',prompt_slot:'caption',negative_slot:'avoid',fields:[
    {key:'caption',type:'text',default:'old'}, {key:'avoid',type:'textarea',default:'before'},
    {key:'seed',type:'seed',default:seed}, ...(options.leadingFields||[]), ...slots
  ]};
  if(options.model_slot) detail.model_slot=options.model_slot;
  Object.assign(c,{MODE:'frame',BridgeHelp:{field:stub},byId,clear:node=>node.replaceChildren(),
    genState:{detail,loaded:true,pollSeq:0},genForm:byId('gen-form'),genWorkflow:{value:detail.id},
    genStatus:byId('status'),genRun:{},genResultBody:byId('result'),genResultStatus:{},
    selectTab:stub,showProgress:stub,pollGen:stub,setStatus:(node,text,kind)=>Object.assign(node,{text,kind})});
  h.doc.createElement=tag=>new Element(tag);
  byId('panel-gen').classList={contains:()=>true};
  c.renderGenForm(detail);
  const entry=key=>c.genState.fields.find(e=>e.key===key);
  for(const row of c.genState.fields) if(row.type==='loras') row.control.value='previous:0.123';
  const style=c.LOGIC.archiveStyle(item);
  return {...h,c,item,entry,byId,load:()=>c.styleToGen(style)};
}

test('direct intake applies actual prompt and stack keys, submits edits and undoes only affected fields',async()=>{
  const ink={...member('ink',.625),clip_weight:0};
  const {c,entry,load}=genPage([slot('ink')],[group('unknown',ink,{...member('off'),active:false},ink)]);
  await load();
  assert.match(c.genStatus.text,/画风已载入.*ink/);
  assert.equal(entry('caption').control.value,'scene');
  assert.equal(entry('avoid').control.value,'mist');
  const control=entry('ink').control;
  assert.equal(control.value,'<lora:ink:0.625:0>\n# <lora:off:0.7:0.5>\n<lora:ink:0.625:0>');
  assert.deepEqual([...c.collectGenParams().ink],['<lora:ink:0.625:0>','<lora:ink:0.625:0>']);
  control.value=control.value.replace('# <lora:off:0.7','<lora:off:0.3');
  entry('caption').control.value='edit';
  let post;
  c.api=async(path,{body})=>{assert.equal(path,'/api/run'); post=structuredClone(body); return {prompt_id:'p1'};};
  await c.runGen();
  assert.deepEqual(post,{workflow:'demo',params:{seed,caption:'edit',avoid:'mist',
    ink:['<lora:ink:0.625:0>','<lora:off:0.3:0.5>','<lora:ink:0.625:0>']}});
  entry('seed').control.value='17';
  c.confirm=()=>false;
  c.undoGenStyle();
  assert.equal(entry('caption').control.value,'edit');
  c.confirm=()=>true;
  c.undoGenStyle();
  assert.deepEqual(structuredClone(c.collectGenParams()),{seed:17,caption:'old',avoid:'before',ink:'previous:0.123'});
});

test('direct intake requires distinct explicit targets even for matching stages and keeps group switches',async()=>{
  const pair=[group('moss',member('first')),{...group('k2',member('second')),active:false}];
  const h=genPage([slot('moss'),slot('k2')],pair);
  const loading=h.load();
  await new Promise(resolve=>setImmediate(resolve));
  const selects=h.root.all().filter(e=>e.tag==='select');
  assert.deepEqual(selects.map(e=>e.value),['','']);
  await h.click('确认应用');
  selects[0].value=selects[1].value='k2';
  await h.click('确认应用');
  assert.equal(h.entry('caption').control.value,'old');
  assert.equal(h.entry('k2').control.value,'previous:0.123');
  selects[1].value='moss';
  await h.click('确认应用');
  await loading;
  assert.equal(h.c.collectGenParams().k2,'<lora:first:0.7:0.5>');
  assert.deepEqual([...h.c.collectGenParams().moss],[]);
  h.entry('moss').enabled.checked=true;
  assert.equal(h.c.collectGenParams().moss,'<lora:second:0.7:0.5>');
  h.entry('moss').control.value='';
  assert.deepEqual([...h.c.collectGenParams().moss],[]);
});

test('direct intake rejects unavailable and duplicate targets, changed forms and stale sources atomically',async()=>{
  const groups=[group('moss',member('ink'))];
  for(const slots of [[],[{...slot('ink'),hidden:true}],[{...slot('ink'),lora_model_only:true}],
      [{...slot('ink'),lora_draft_error:'linked'}],[slot('ink'),{...slot('other'),node:'ink'}]]) {
    const h=genPage(slots,groups);
    await h.load();
    assert.match(h.c.genStatus.text,/目标/);
    assert.equal(h.entry('caption').control.value,'old');
    assert.equal(h.c.genState.undoStyle,null);
  }
  for(const stale of [true,false]) {
    const h=genPage([slot('ink')],groups);
    const loading=h.load();
    if(stale) h.item.archive_version='v2';
    else h.entry('caption').control.value='edited';
    await loading;
    assert.match(h.c.genStatus.text,/变化/);
    assert.equal(h.entry('caption').control.value,stale?'old':'edited');
    assert.equal(h.entry('ink').control.value,'previous:0.123');
  }
});

test('direct intake cancels a stage choice and rejects a changed branch before generation',async()=>{
  const h=genPage([{...slot('left'),targets:{solo:{node:'new'}}},slot('right')],[group('left',member('ink'))]);
  const loading=h.load();
  await new Promise(resolve=>setImmediate(resolve));
  await h.click('取消');
  await loading;
  assert.match(h.c.genStatus.text,/取消/);
  assert.equal(h.entry('left').control.value,'previous:0.123');
  const mode={key:'mode',type:'select',choices:[{value:'dual'},{value:'solo'}],default:'dual'};
  const detail=h.c.genState.detail;
  detail.variant_field='mode';
  detail.fields.push(mode);
  detail.fields.find(f=>f.key==='right').variants=['dual'];
  h.c.renderGenForm(detail);
  const pending=h.load();
  await new Promise(resolve=>setImmediate(resolve));
  const dialog=h.root.children.at(-1);
  dialog.all().find(e=>e.tag==='select').value='left';
  await dialog.all().find(e=>e.textContent==='确认应用').onclick();
  await pending;
  assert.equal(h.c.collectGenParams().left,'<lora:ink:0.7:0.5>');
  h.entry('mode').control.value='solo';
  await h.c.runGen();
  assert.match(h.c.genStatus.text,/目标已变化/);
});

test('embedded archive previews the chosen stage, skips unrelated missing files and confirms once',async()=>{
  const h=archivePage({lora_checked:true,has_missing:true,missing_loras:[{name:'other'}]});
  const ink={name:'ink',model_weight:-.700001,clip_weight:0};
  const item={file:'A.md',path:'styles/A.md',groups:[group('moss',ink,{...ink,clip_weight:1e-7}),
    group('k2',member('other'))]};
  const [choice]=h.intake.LOGIC.stageChoices(item);
  const loading=h.intake.styleToGen(choice);
  await h.intake.styleToGen(choice);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(h.reads,['/api/intake/style-check?file=A.md&path=styles%2FA.md']);
  assert.equal(h.writes.length,0);
  const confirm=h.find('确认应用');
  confirm.onclick();
  confirm.onclick();
  await loading;
  assert.equal(h.active,'moss');
  assert.deepEqual(h.calls,['gen']);
  assert.deepEqual(h.writes,[{params:{},loraDrafts:{moss:{stack:[
    {name:'ink',active:true,strength:-.700001,clipStrength:0},
    {name:'ink',active:true,strength:-.700001,clipStrength:1e-7},
  ]}}}]);
});

test('archive keeps a declined prompt, preserves JSON verbatim and rejects stale panels',async()=>{
  const item={file:'B.md',positive:'{"lines":[1, 2]}',negative:'rain',sampler:{seed:25},groups:[]};
  for(const action of ['取消','过期','应用']) {
    const h=archivePage();
    const loading=h.intake.styleToGen(item);
    await new Promise(resolve=>setImmediate(resolve));
    const prompts=h.root.all().filter(el=>el.type==='checkbox');
    assert.equal(prompts.length,2);
    prompts[1].checked=false;
    if(action==='过期') h.host.agentBridgePanels.generation=()=>2;
    h.click(action==='取消'?'取消':'确认应用');
    await loading;
    assert.deepEqual(h.writes,action==='应用'?[{params:{text:item.positive}}]:[]);
    if(action==='过期') assert.match(h.notices.at(-1),/重新预览/);
  }
});

test('complete archive keeps source order and switches independent of each row, even for one side',async()=>{
  const rows=Array.from({length:16},(_,i)=>({...member('same',i/16),version:'v'+i,active:i%4!==0,clip_weight:i/32}));
  const item={file:'pair.md',library_id:'old',archive_status:'complete',archive_version:'digest',
    groups:[],inactive:[member('legacy')],archive_groups:[group('k2',...rows),{...group('moss',...rows),active:false}]};
  const original=structuredClone(item);
  for(const single of [true,false]) {
    const h=archivePage({items:[item],lora_checked:true});
    h.host.MimiDraft.loraGroups=1;
    const source=h.intake.LOGIC.archiveStyle(item);
    const loading=h.intake.styleToGen(single?h.intake.LOGIC.stageChoices(source)[1]:source);
    await new Promise(resolve=>setImmediate(resolve));
    assert.match(h.root.all().map(el=>el.textContent).join(' '),/整组停用/);
    await h.click('确认应用');
    await loading;
    const stack=rows.map(row=>({name:row.name,active:row.active,version:row.version,
      strength:row.model_weight,clipStrength:row.clip_weight}));
    const groups=h.writes[0].loraDrafts;
    assert.deepEqual(groups.moss,{active:false,version:'digest',stage:'moss',order:1,stack});
    assert.deepEqual(groups.k2,single?undefined:{version:'digest',stage:'k2',order:0,stack});
    assert.equal(h.active,single?'moss':'k2');
  }
  assert.deepEqual(item,original);
});

test('archives require an explicit uncertain mapping and reject stale or unrepresentable sources',async()=>{
  const item={file:'A.md',archive_status:'conflict',archive_version:'before',groups:[group('unknown',member('A'))],
    archive_groups:[group('moss',member('hidden'))]};
  const h=archivePage({items:[{...item,archive_version:'after'}]});
  const loading=h.intake.styleToGen(h.intake.LOGIC.archiveStyle(item));
  await new Promise(resolve=>setImmediate(resolve));
  const select=h.root.all().find(el=>el.tag==='select');
  assert.equal(select.value,'');
  await h.click('确认应用');
  assert.equal(h.writes.length,0);
  select.value='k2';
  await h.click('确认应用');
  await loading;
  assert.match(h.notices.at(-1),/档案已变化/);
  await h.intake.styleToGen({file:'B.md',groups:[{...group('moss',member('A')),active:false}]});
  assert.match(h.notices.at(-1),/无法保留整组停用/);
  assert.equal(h.writes.length,0);
});

test('a historical image uses its linked version, previews current text and applies only style once',async()=>{
  let used=0;
  const h=page(recipe(),{image,onApplied:()=>{used++;}});
  await h.click('应用画风');
  assert.match(h.root.all().map(el=>el.textContent).join(' '),/my character/);
  assert.equal(h.writes.length,0);
  const confirm=h.find('确认应用');
  await Promise.all([confirm.onclick(),confirm.onclick()]);
  assert.equal(used,1);
  assert.deepEqual(h.calls,['gen']);
  assert.equal(h.writes.length,1);
  assert.deepEqual(h.writes[0],{params:{text:'my character, ink'},selected:{material:'ref',scope:'S',
    recipe_id:'R',version:'v1'},materials:[{scope:'S',resource_id:'I',version:'H'}]});
  assert.ok(h.reads.some(row=>row.recipe_id==='R'&&row.version==='v1'&&row.scope==='S'));
});

function manualRecipe(groups=[]) {
  const source={type:'asset',source:'text',scope:'S',resource_id:'T',version:'text-v1',
    image:{scope:'S',resource_id:'I',version:'H'}};
  return {...recipe(),candidate:true,source,sources:[{...source,recipe_version:'v1'}],
    images:[{...source.image,recipe_version:'v1'}],
    snapshot:{source:'text',positive:'boat',negative:'',style_words:'ink',groups}};
}

test('manual style keeps the current subject and binds the actual referenced image, including from recipe view',async()=>{
  const h=page(manualRecipe());
  h.intake.api=async path=>({item:path.includes('view=image') ? image : manualRecipe()});
  assert.equal(h.find('恢复整份草稿'),undefined);
  await h.click('应用画风');
  await h.click('确认应用');
  assert.deepEqual(h.writes[0].params,{text:'my character, ink'});
  assert.deepEqual(h.writes[0].materials,[{scope:'S',resource_id:'I',version:'H'}]);
});

test('manual preview needs explicit mapping, preserves group state and permits an explicit empty negative',async()=>{
  const row={name:'Ink',active:true,model_weight:.777001,clip_weight:0};
  const source=manualRecipe([{active:false,loras:[row,{...row,active:false}]},group('k2',member('B'))]);
  const h=page(source,{image});
  h.host.MimiDraft.loraGroups=1;
  h.host.activateLoraField=key=>{h.active=key;};
  h.content.params.negative='';
  await h.click('使用手补内容');
  const selects=h.root.all().filter(el=>el.tag==='select');
  assert.equal(selects[0].value,'');
  await h.click('确认应用');
  assert.equal(h.writes.length,0);
  selects[0].value='moss';
  selects[1].value='';
  selects[1].selectedIndex=selects[1].children.length-1;
  const negative=h.root.all().find(el=>el.tag==='label' && el.children[1]?.textContent.includes('清空当前内容'));
  assert.equal(negative.children[0].checked,false);
  negative.children[0].checked=true;
  await h.click('确认应用');
  assert.deepEqual(h.writes[0].params,{text:'boat, ink',negative:''});
  assert.equal(h.active,'moss');
  assert.deepEqual(h.writes[0].loraDrafts,{moss:{active:false,order:0,version:'v1',stack:[
    {name:'Ink',strength:.777001,clipStrength:0,active:true},
    {name:'Ink',strength:.777001,clipStrength:0,active:false}]}});
});

test('reopening an editable work copy preserves group versions and re-enables only the original MOSS rows',async()=>{
  const rows = Array.from({length:16},(_,i)=>({...member('same',i/16),clip_weight:-i/32,active:i%3!==1,version:'v'+i}));
  const groups = [{...group('k2',...rows),active:true,version:'edited-2'},
    {...group('moss',...rows),active:false,version:'archive-1'}];
  const source = manualRecipe(groups);
  delete source.snapshot.style_words;
  delete source.source.image;
  source.images = [];
  const h = page(source);
  h.host.MimiDraft.loraGroups = 1;
  h.host.activateLoraField = stub;
  await h.click('应用画风');
  await h.click('确认应用');
  const {moss,k2} = h.writes[0].loraDrafts;
  const stack = rows.map(row=>({name:row.name,strength:row.model_weight,clipStrength:row.clip_weight,
    active:row.active,version:row.version}));
  assert.deepEqual(k2,{stack,active:true,stage:'k2',version:'edited-2',order:0});
  assert.deepEqual(moss,{stack,active:false,stage:'moss',version:'archive-1',order:1});
  assert.equal(h.writes[0].selected.version,source.version);
  const original = structuredClone(k2);
  assert.equal(h.host.loraParams(moss).filter(row=>row.active).length,0);
  moss.active = true;
  assert.equal(h.host.loraParams(moss).filter(row=>row.active).length,11);
  assert.deepEqual(k2,original);
  assert.equal(h.host.loraParams(k2).filter(row=>row.active).length,11);
});

test('verified text variants map only the edited stack and recheck the source before applying',async()=>{
  const row={...member('Ink'),clip_weight:-.375,version:'k2-v12'};
  const groups=[{...group('k2',row),active:true,version:'k2-v1'}];
  const source={type:'manual',source:'text',scope:'S'};
  const variant={...recipe({},'edited'),candidate:true,source:{...source,editable_groups:true},
    sources:[{...source,recipe_version:'edited'}],images:[],
    snapshot:{source:'text',positive:'original',groups,derived_from:{scope:'S',recipe_id:'base',version:'old'}}};
  const h=page(variant);
  h.host.MimiDraft.loraGroups=1;
  h.host.activateLoraField=stub;
  assert.equal(h.find('恢复整份草稿'),undefined);
  assert.equal(h.find('使用手补内容'),undefined);
  await h.click('应用画风');
  await h.click('确认应用');
  assert.equal(h.writes[0].selected.version,'edited');
  assert.deepEqual(h.writes[0].params,{});
  assert.deepEqual(h.writes[0].loraDrafts.k2,{stage:'k2',order:0,active:true,version:'k2-v1',
    stack:[{name:'Ink',strength:.7,clipStrength:-.375,active:true,version:'k2-v12'}]});
  const stale=page(variant);
  stale.host.MimiDraft.loraGroups=1;
  await stale.click('应用画风');
  stale.intake.api=async()=>({item:{...variant,source}});
  await stale.click('确认应用');
  assert.match(stale.notices.at(-1),/来源已变化/);
  assert.equal(stale.writes.length,0);
  for(const old of [{...variant,source},{...variant,sources:[]},
    {...variant,sources:[{...source,recipe_version:'other'}]}]){
    const blocked=page(old);
    await blocked.click('应用画风');
    assert.equal(blocked.find('确认应用'),undefined);
  }
});

test('empty managers retain their position and clear a stack only after explicit mapping',async()=>{
  for (const clear of [false,true]) {
    const source = manualRecipe([{...group('moss'),active:false,version:'empty'},group('k2',member('B'))]);
    const h = page(source,{image});
    h.host.MimiDraft.loraGroups = 1;
    h.host.activateLoraField = stub;
    await h.click('应用画风');
    const select = h.root.all().find(el=>el.tag==='select');
    assert.equal(select.children[select.selectedIndex].textContent,'跳过此组');
    if (clear) {
      select.selectedIndex = 1;
      select.value = 'moss';
    } else select.value = '';
    await h.click('确认应用');
    const groups = h.writes[0].loraDrafts;
    assert.deepEqual(groups.moss,clear ? {stage:'moss',active:false,version:'empty',order:0,stack:[]} : undefined);
    assert.equal(groups.k2.order,1);
  }
});

test('removed manual sources or stale example links never reach the workbench',async()=>{
  for (const removed of ['sources','link']) {
    const source=manualRecipe(), options={image};
    const h=page(source,options);
    await h.click('使用手补内容');
    if (removed==='sources') source.sources=[];
    else options.image={...image,recipes:[]};
    await h.click('确认应用');
    assert.equal(h.writes.length,0);
    assert.match(h.notices.at(-1),/来源|关联/);
  }
});

test('cross-group recall preserves duplicates, precision, disabled entries and explicit clears',async()=>{
  const source=recipe({groups:[group('moss',member('A',.700001),{...member('A'),active:false}),group('k2')]});
  const h=page(source);
  h.content.selected=null;
  await h.click('应用画风');
  const selects=h.root.all().filter(el=>el.tag==='select');
  selects[1].value='moss';
  await h.click('确认应用');
  assert.match(h.notices.at(-1),/不同的目标组/);
  assert.equal(h.writes.length,0);
  selects[1].value='k2';
  await h.click('确认应用');
  assert.deepEqual(h.writes,[{params:{text:'my character, ink'},selected:{scope:'S',recipe_id:'R',version:'v1'},
    loraDrafts:{moss:{stack:[{name:'A',active:true,strength:.700001,clipStrength:.5},
      {name:'A',active:false,strength:.7,clipStrength:.5}]},k2:{stack:[]}}}]);
});

test('versioned recipe carries independent group metadata to apply and uses execution rows for comparison',async()=>{
  const muted={...group('k2',member('B')),active:false};
  const source=recipe({groups:[muted,group('moss',member('A'))]});
  const compare=recipe({groups:[muted,group('moss',member('A',.9))]},'v2');
  const h=page(source,{compare});
  h.host.MimiDraft.loraGroups=1;
  h.host.MimiDraft.loraParams=group=>group.stack.map(({version,...row})=>({...row,active:group.active!==false && row.active}));
  await h.click('应用画风');
  await h.click('确认应用');
  assert.deepEqual(h.writes[0].loraDrafts.k2,{stage:'k2',order:0,version:'v1',active:false,
    stack:[{name:'B',active:true,strength:.7,clipStrength:.5,version:'1'}]});
  await h.click('对照生成');
  await h.click('打开对照实验');
  assert.deepEqual(h.sweeps[0].params.k2,[{name:'B',active:false,strength:.7,clipStrength:.5}]);
});

test('full restore maps the original prompt and exact seed, rejecting locked or mismatched workflows',async()=>{
  const h=page();
  h.content.fixed=['seed'];
  await h.click('恢复整份草稿');
  assert.match(h.notices.at(-1),/固定项/);
  h.content.fixed=[];
  await h.click('恢复整份草稿');
  await h.click('确认恢复');
  assert.deepEqual(h.writes.map(p=>p.params),[{text:'original character, dawn',seed,negative:'clear',steps:20}]);
  const other=page(recipe({workflow:'other'}));
  await other.click('恢复整份草稿');
  assert.match(other.notices.at(-1),/原工作流/);
  assert.equal(other.find('确认恢复'),undefined);
});

test('using a recipe preserves the previously selected resource under its own version',async()=>{
  const h=page();
  const prior={scope:'assets',resource_id:'art',version:'V'};
  h.content.selected=prior;
  await h.click('应用画风');
  await h.click('确认应用');
  assert.deepEqual(h.writes[0].materials,[prior]);
  assert.deepEqual(h.writes[0].selected,{scope:'S',recipe_id:'R',version:'v1'});
});

test('stale panel, changed image link and missing versions never reach apply',async()=>{
  const h=page();
  await h.click('应用画风');
  h.host.agentBridgePanels.generation=()=>2;
  await h.click('确认应用');
  assert.equal(h.writes.length,0);
  assert.match(h.notices.at(-1),/重新预览/);
  const options={image};
  const changed=page(recipe(),options);
  await changed.click('应用画风');
  options.image={...image,recipes:[]};
  await changed.click('确认应用');
  assert.equal(changed.writes.length,0);
  assert.match(changed.notices.at(-1),/关联/);
  const unknown=page(recipe({model_version:''}));
  await unknown.click('应用画风');
  assert.match(unknown.notices.at(-1),/版本待确认/);
  assert.equal(unknown.find('确认应用'),undefined);
});

test('a single weight change and a member change open separate test axes without editing the draft',async()=>{
  const source=recipe({groups:[group('moss',member('A'))]});
  for(const [target,axis,values] of [[group('moss',member('A',.700001)),'strength',[.7,.700001]],
    [group('moss',member('A'),member('B')),'combo',['1','1+2']]]){
    const h=page(source,{compare:recipe({groups:[target]},'v2')});
    await h.click('对照生成');
    await h.click('打开对照实验');
    assert.equal(h.writes.length,0);
    const [sweep]=h.sweeps;
    assert.equal(sweep.slot,'moss');
    assert.equal(sweep.axis,axis);
    assert.deepEqual(sweep.values,values);
    assert.equal(sweep.params.seed,'77');
    assert.equal(sweep.params.text,'my character, ink');
  }
});

test('related works are queried by exact version and only a confirmed work applies its patch',async()=>{
  const h=page();
  const requests=[];
  const patch={params:{text:'original',seed},selected:{job_id:'J2'},references:[{scope:'S',resource_id:'I',version:'H'}]};
  h.intake.api=async(path,{body})=>{
    assert.equal(path,'/api/studio/works');
    requests.push(structuredClone(body));
    if(body.action==='list') return {items:[{job_id:'J1'},{job_id:'J2'}]};
    return {workflow:'demo',patch,warnings:['素材离线']};
  };
  const ref={scope:'S',recipe_id:'R',version:'v1'};
  h.intake.RecipeDraft.works(h.root,{recipe:ref});
  await h.click('从关联作品恢复');
  await h.click('J2');
  assert.deepEqual(requests,[{action:'list',recipe:ref},{action:'restore',job_id:'J2'}]);
  assert.equal(h.writes.length,0);
  assert.ok(h.root.all().some(node=>node.textContent==='素材离线'));
  await h.click('确认恢复作品');
  assert.deepEqual(h.writes,[patch]);
});

/* ---------------- 画风诊断：真实入口验收 ---------------- */

const settle=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){
  let resolve,reject;
  const promise=new Promise((res,rej)=>{resolve=res;reject=rej;});
  return {promise,resolve,reject};
}
const weightRow=(name,model,clip,options={})=>{
  const {active=true,version='v1'}=typeof options==='string'?{version:options}:options;
  return {name,active,model_weight:model,clip_weight:clip,version};
};
function adviceCatalogResponse(body,catalog={}){
  const fill=(names,table)=>names.map(name=>{
    const entry=table[name];
    return entry?{name,family:entry.family || '',source:entry.source || 'unknown'}
      :{name,family:'',source:'unknown'};
  });
  return {models:fill(body.models,catalog.models || {}),loras:fill(body.loras,catalog.loras || {})};
}
function adviceBox(container){
  return container.all().find(node=>node.tag==='section' &&
    String(node.className || '').split(/\s+/).includes('style-advice'));
}
function adviceView(box){
  assert.ok(box,'缺少 .style-advice');
  const view={title:'',text:box.all().map(node=>node.textContent).filter(Boolean).join(' '),headings:[],sections:{}};
  for(const child of box.children){
    if(child.tag==='strong') view.title=child.textContent;
    if(child.tag==='details'){
      const summary=child.children.find(node=>node.tag==='summary');
      const list=child.children.find(node=>node.tag==='ul');
      const heading=summary?summary.textContent:'';
      const key=heading.split(' · ')[0];
      view.headings.push(key);
      view.sections[key]=(list?list.children:[]).filter(node=>node.tag==='li').map(node=>node.textContent);
    }
  }
  return view;
}
function dispatchChange(select){
  for(const fn of (select.listeners && select.listeners.change) || []) fn({type:'change',target:select});
}
function disconnect(node){
  for(const item of node.all()) item.isConnected=false;
}

test('style advice script order and direct-open advice container exist in the real page',async()=>{
  const html=read('plugins/intake/static/index.html');
  const scripts=['/plugin/intake/app-core.js','/plugin/intake/style-advice.js',
    '/plugin/intake/recipe-draft.js','/plugin/intake/app-gen.js']
    .map(src=>html.indexOf('src="'+src+'"'));
  assert.ok(scripts.every(index=>index>=0),html.match(/<script[^>]+intake[^>]+>/g).join('\n'));
  assert.ok(scripts[0]<scripts[1] && scripts[1]<scripts[2] && scripts[2]<scripts[3],
    'style-advice.js 必须在 recipe-draft.js 之前、app-core.js 之后加载');
  assert.ok(html.includes('<script src="/plugin/intake/style-advice.js" defer></script>'));
  assert.ok(html.includes('<div id="gen-style-advice"></div>'));
  assert.ok(read('plugins/intake/static/recipe-browser.css').includes('.style-advice'));
});

test('direct open single complete group applies once and fills gen-style-advice asynchronously',async()=>{
  const rows=[
    weightRow('ink',-0.25,0),
    weightRow('ink',1.75,2.5),
    weightRow('off-row',9,9,{active:false,version:'v9'}),
    weightRow('brush',0.8,0.4),
  ];
  const baseField={key:'base',type:'select',input:'ckpt_name',label:'底模',default:'target-arch',
    options:['target-arch','other-arch']};
  const pending=deferred(),requested=[];
  const h=genPage([slot('ink')],[group('k2',...rows)],{
    leadingFields:[baseField],model_slot:'base',item:{model:'origin-arch',model_version:'1'},
    check:{model_checked:true,has_missing:false},
    advice:body=>{requested.push(structuredClone(body));return pending.promise;},
  });

  const loading=h.load();
  await loading; // 元数据请求仍挂起，但一键载入已经完成
  assert.equal(h.doc.body.all().some(node=>node.tag==='dialog'),false,'唯一完整组不应再弹确认框');
  assert.equal(h.entry('caption').control.value,'scene');
  assert.equal(h.entry('avoid').control.value,'mist');
  assert.equal(h.entry('ink').control.value,
    '<lora:ink:-0.25:0>\n<lora:ink:1.75:2.5>\n# <lora:off-row:9:9>\n<lora:brush:0.8:0.4>');
  assert.equal(h.c.genState.undoStyle.length,3);
  assert.equal(h.adviceCalls.length,1);
  assert.deepEqual(requested,[{models:['origin-arch','target-arch'],loras:['ink','brush']}]);
  assert.equal(h.adviceCalls[0].method,'POST');

  const container=h.byId('gen-style-advice');
  const box=adviceBox(container);
  assert.ok(box,'直开提示应挂在 gen-style-advice');
  let view=adviceView(box);
  assert.equal(view.title,'载入时的画风检查');
  assert.deepEqual(view.headings,['重复 LoRA','潜在冲突','异常权重']);
  assert.ok(view.text.includes('正在核对底模和 LoRA 架构…'));
  assert.deepEqual(view.sections['重复 LoRA'],['第 1 组 k2 · ink · 第 1 行、第 2 行 重复启用']);
  assert.deepEqual(view.sections['异常权重'],
    ['第 1 组 k2 第 2 行 · ink · 模型 1.75 / CLIP 2.5，超出创作台滑杆范围 −2 到 2']);
  assert.equal(box.isConnected,true);

  pending.resolve(adviceCatalogResponse(requested[0],{
    models:{'origin-arch':{family:'SD 1.5',source:'header'},'target-arch':{family:'SDXL',source:'header'}},
    loras:{ink:{family:'SDXL',source:'header'},brush:{family:'SD 1.5',source:'header'}},
  }));
  await settle();
  view=adviceView(box);
  assert.ok(view.text.includes('当前底模 · target-arch（SDXL，文件头）'));
  assert.deepEqual(view.headings,['重复 LoRA','潜在冲突','异常权重','已知不兼容']);
  assert.deepEqual(view.sections['潜在冲突'],
    ['第 1 组 k2 · ink · 模型 权重方向相反，第 2 行 1.75 与第 1 行 -0.25 可能抵消']);
  assert.deepEqual(view.sections['已知不兼容'],[
    '第 1 组 k2 · 画风记录 origin-arch（SD 1.5，文件头） 与目标底模 target-arch（SDXL，文件头） 的架构不同',
    '第 1 组 k2 第 4 行 · LoRA brush（SD 1.5，文件头） 与目标底模 target-arch（SDXL，文件头） 的架构不同',
  ]);
});

test('direct open multi-group preview shows advice, keeps every row and moves it after confirm',async()=>{
  const groups=[
    {...group('k2',weightRow('ink',-0.5,0),weightRow('ink',0.6,2.5,{version:'v2'}),
      weightRow('off',9,9,{active:false})),active:true,version:'archive-k2'},
    {...group('moss',weightRow('moss-a',1.2,-0.8),weightRow('moss-a',0.4,0.4,{version:'v2'})),
      active:false,version:'archive-moss'},
  ];
  const h=genPage([slot('moss'),slot('k2')],groups,{
    advice:async body=>adviceCatalogResponse(body,{loras:{ink:{family:'SDXL',source:'header'}}}),
  });
  const loading=h.load();
  await settle();
  const dialog=h.root.all().find(node=>node.tag==='dialog');
  assert.ok(dialog,'多组档案应进入预览确认');
  const box=adviceBox(dialog);
  assert.ok(box,'预览中应包含 .style-advice');
  const view=adviceView(box);
  assert.equal(view.title,'画风检查');
  assert.deepEqual(view.sections['重复 LoRA'],['第 1 组 k2 · ink · 第 1 行、第 2 行 重复启用']);
  assert.deepEqual(view.sections['潜在冲突'],[
    '第 1 组 k2 · ink · 同名版本不同，第 1 行 v1、第 2 行 v2',
    '第 1 组 k2 · ink · 模型 权重方向相反，第 2 行 0.6 与第 1 行 -0.5 可能抵消',
  ]);
  assert.deepEqual(view.sections['异常权重'],
    ['第 1 组 k2 第 2 行 · ink · 模型 0.6 / CLIP 2.5，超出创作台滑杆范围 −2 到 2']);
  assert.equal(view.sections['已知不兼容'],undefined);
  assert.ok(view.text.includes('工作流未提供可识别的底模字段。'));
  assert.equal(h.c.genState.undoStyle,null);
  assert.equal(h.entry('moss').control.value,'previous:0.123');

  const selects=dialog.all().filter(node=>node.tag==='select');
  assert.equal(selects.length,2);
  selects[0].value='k2';
  selects[1].value='moss';
  const confirm=dialog.all().find(node=>node.tag==='button' && node.textContent==='确认应用');
  await confirm.onclick();
  await loading;
  assert.equal(h.entry('k2').enabled.checked,true);
  assert.equal(h.entry('k2').control.value,'<lora:ink:-0.5:0>\n<lora:ink:0.6:2.5>\n# <lora:off:9:9>');
  assert.equal(h.entry('moss').enabled.checked,false,'整组停用必须保持');
  assert.equal(h.entry('moss').control.value,'<lora:moss-a:1.2:-0.8>\n<lora:moss-a:0.4:0.4>');
  assert.equal(h.c.genState.undoStyle.length,4);
  assert.match(h.c.genStatus.text,/画风已载入/);
  assert.equal(dialog.isConnected,false);
  const moved=adviceBox(h.byId('gen-style-advice'));
  assert.ok(moved,'确认后提示应移入直开提示容器');
  assert.equal(moved,box);
  assert.deepEqual(adviceView(moved).sections['重复 LoRA'],['第 1 组 k2 · ink · 第 1 行、第 2 行 重复启用']);
});

test('cancelled direct-open preview writes nothing and late metadata does not revive it',async()=>{
  const groups=[{...group('k2',weightRow('ink',-0.5,0),weightRow('ink',0.6,0.2,{version:'v2'})),active:true}];
  const pending=deferred();
  const h=genPage([slot('moss'),slot('k2')],groups,{advice:()=>pending.promise});
  const loading=h.load();
  await settle();
  const dialog=h.root.all().find(node=>node.tag==='dialog');
  assert.ok(dialog);
  const box=adviceBox(dialog);
  assert.ok(box);
  const pendingChildren=box.children.length;
  const cancel=dialog.all().find(node=>node.tag==='button' && node.textContent==='取消');
  cancel.onclick();
  await loading;
  assert.equal(h.c.genState.undoStyle,null);
  assert.equal(h.entry('k2').control.value,'previous:0.123');
  assert.equal(h.entry('moss').control.value,'previous:0.123');
  assert.match(h.c.genStatus.text,/已取消/);

  disconnect(dialog); // 真实 DOM 中关闭并移除 dialog 后，后代 isConnected 为 false
  pending.resolve(adviceCatalogResponse({models:[],loras:['ink']},{loras:{ink:{family:'SDXL',source:'header'}}}));
  await settle();
  assert.equal(box.children.length,pendingChildren,'过期的元数据结果不应在已关闭预览中重新渲染');
  assert.ok(adviceView(box).text.includes('正在核对底模和 LoRA 架构…'));
  assert.equal(adviceBox(h.byId('gen-style-advice')),undefined);
  assert.equal(h.c.genState.undoStyle,null);
});

test('unified recipe preview separates diagnostics and applying keeps every group, row and dual weight',async()=>{
  const k2=[weightRow('ink',0.5,0.2,'v1'),weightRow('ink',0.8,0.3,'v2'),
    weightRow('brush',-0.5,2.5,'v1'),weightRow('zero',0,0,'v1'),
    weightRow('ghost',1,1,'v1'),weightRow('fan-sdxl',1,1,'v1'),
    weightRow('off',-3,-3,{active:false,version:'v9'})];
  const moss=[weightRow('ink',0.4,0.3,'v1'),weightRow('moss-only',1,1,'v1'),
    weightRow('off-moss',-2.5,2.5,{active:false,version:'v9'})];
  const source=recipe({model:'next-arch',groups:[
    {...group('k2',...k2),unet:'origin-arch',active:true,version:'v1'},
    {...group('moss',...moss),active:true,version:'v2'},
  ]});
  const fields=[{key:'text',type:'textarea'},{key:'negative',type:'textarea'},{key:'seed',type:'seed'},
    {key:'steps',type:'int'},{key:'base',type:'select',input:'ckpt_name',label:'底模'},
    slot('moss'),slot('k2')];
  const catalog={
    models:{'next-arch':{family:'SDXL',source:'header'},
      'current-arch':{family:'SD 1.5',source:'header'},
      'origin-arch':{family:'SD 1.5',source:'header'}},
    loras:{ink:{family:'SDXL',source:'header'},brush:{family:'SD 1.5',source:'header'},
      zero:{family:'SDXL',source:'header'},'moss-only':{family:'SDXL',source:'header'},
      'fan-sdxl':{family:'',source:'ambiguous'}},
  };
  const h=page(source,{fields,params:{base:'current-arch'},
    advice:async body=>adviceCatalogResponse(body,catalog)});
  h.host.MimiDraft.loraGroups=1;
  await h.click('应用画风');
  await settle();
  assert.equal(h.writes.length,0);
  assert.equal(h.adviceCalls.length,1);
  assert.deepEqual(h.adviceCalls[0].body,{
    models:['next-arch','current-arch','origin-arch'],
    loras:['ink','brush','zero','ghost','fan-sdxl','moss-only'],
  });

  const view=adviceView(adviceBox(h.root));
  assert.equal(view.title,'画风检查');
  assert.ok(view.text.includes('当前底模 · current-arch（SD 1.5，文件头） → 应用后 next-arch（SDXL，文件头）'));
  assert.deepEqual(view.headings,['重复 LoRA','潜在冲突','异常权重','已知不兼容','信息不足']);
  assert.deepEqual(view.sections['重复 LoRA'],['第 1 组 k2 · ink · 第 1 行、第 2 行 重复启用']);
  assert.deepEqual(view.sections['潜在冲突'],['第 1 组 k2 · ink · 同名版本不同，第 1 行 v1、第 2 行 v2']);
  assert.deepEqual(view.sections['异常权重'],[
    '第 1 组 k2 第 3 行 · brush · 模型 -0.5 / CLIP 2.5，超出创作台滑杆范围 −2 到 2',
    '第 1 组 k2 第 4 行 · zero · 模型 0 / CLIP 0，两路均为 0，启用后也没有权重',
  ]);
  assert.deepEqual(view.sections['已知不兼容'],[
    '第 1 组 k2 · 画风记录 origin-arch（SD 1.5，文件头） 与目标底模 next-arch（SDXL，文件头） 的架构不同',
    '第 1 组 k2 第 3 行 · LoRA brush（SD 1.5，文件头） 与目标底模 next-arch（SDXL，文件头） 的架构不同',
  ]);
  assert.deepEqual(view.sections['信息不足'],[
    '第 1 组 k2 · 以下 LoRA 缺少唯一的架构依据：第 5 行 ghost、第 6 行 fan-sdxl（同名文件）',
    '第 2 组 moss · 画风未记录原底模。',
  ]);
  assert.equal(view.text.includes('启用的 LoRA 与目标底模声明的架构一致。'),false);

  const stack=rows=>rows.map(row=>({name:row.name,active:row.active,strength:row.model_weight,
    clipStrength:row.clip_weight,version:row.version}));
  await h.click('确认应用');
  assert.equal(h.writes.length,1);
  assert.deepEqual(h.writes[0].params,{base:'next-arch',text:'my character, ink'});
  assert.deepEqual(h.writes[0].loraDrafts,{
    k2:{stack:stack(k2),active:true,stage:'k2',version:'v1',order:0},
    moss:{stack:stack(moss),active:true,stage:'moss',version:'v2',order:1},
  });
  assert.equal(view.text.includes('启用的 LoRA 与目标底模声明的架构一致。'),false);
});

test('disabled groups and rows stay out of diagnostics while the applied recipe keeps them verbatim',async()=>{
  const source=recipe({model:'next-arch',groups:[
    {...group('k2',weightRow('ink',0.5,0.5,'v1'),weightRow('ink',-0.5,-0.5,{version:'v9',active:false})),
      unet:'next-arch',active:true,version:'v1'},
    {...group('moss',weightRow('bad',3,-3,'v1'),weightRow('bad',-3,3,'v2')),
      unet:'origin-arch',active:false,version:'v2'},
  ]});
  const fields=[{key:'text',type:'textarea'},{key:'negative',type:'textarea'},{key:'seed',type:'seed'},
    {key:'steps',type:'int'},{key:'base',type:'select',input:'ckpt_name',label:'底模'},
    slot('moss'),slot('k2')];
  const h=page(source,{fields,params:{base:'current-arch'},advice:async body=>adviceCatalogResponse(body,{
    models:{'next-arch':{family:'SDXL',source:'header'},'current-arch':{family:'SD 1.5',source:'header'}},
    loras:{ink:{family:'SDXL',source:'header'}},
  })});
  h.host.MimiDraft.loraGroups=1;
  await h.click('应用画风');
  await settle();
  assert.deepEqual(h.adviceCalls[0].body,{models:['next-arch','current-arch'],loras:['ink']});
  const view=adviceView(adviceBox(h.root));
  assert.deepEqual(view.headings,[]);
  assert.deepEqual(view.sections,{});
  assert.ok(view.text.includes('启用的 LoRA 与目标底模声明的架构一致。'));

  await h.click('确认应用');
  const expectedK2=[
    {name:'ink',active:true,strength:0.5,clipStrength:0.5,version:'v1'},
    {name:'ink',active:false,strength:-0.5,clipStrength:-0.5,version:'v9'},
  ];
  const expectedMoss=[
    {name:'bad',active:true,strength:3,clipStrength:-3,version:'v1'},
    {name:'bad',active:true,strength:-3,clipStrength:3,version:'v2'},
  ];
  assert.deepEqual(h.writes[0].loraDrafts,{
    k2:{stack:expectedK2,active:true,stage:'k2',version:'v1',order:0},
    moss:{stack:expectedMoss,active:false,stage:'moss',version:'v2',order:1},
  });
});

test('manual preview excludes a skipped group from diagnostics and from the applied patch',async()=>{
  const groups=[
    {...group('k2',weightRow('dup',-0.5,0.1,'v1'),weightRow('dup',0.9,0.2,'v2')),active:true},
    {...group('moss',weightRow('moss-ink',0.5,0.5,'v1')),active:true},
  ];
  const h=page(manualRecipe(groups),{image,
    advice:async body=>adviceCatalogResponse(body,{loras:{
      dup:{family:'SDXL',source:'header'},'moss-ink':{family:'SDXL',source:'header'}}})});
  h.host.MimiDraft.loraGroups=1;
  await h.click('使用手补内容');
  await settle();
  let view=adviceView(adviceBox(h.root));
  assert.deepEqual(view.sections['重复 LoRA'],['第 1 组 k2 · dup · 第 1 行、第 2 行 重复启用']);
  assert.deepEqual(view.sections['潜在冲突'],[
    '第 1 组 k2 · dup · 同名版本不同，第 1 行 v1、第 2 行 v2',
    '第 1 组 k2 · dup · 模型 权重方向相反，第 2 行 0.9 与第 1 行 -0.5 可能抵消',
  ]);

  const selects=h.root.all().filter(node=>node.tag==='select');
  assert.equal(selects.length,2);
  selects[0].selectedIndex=selects[0].children.length-1; // 跳过 k2
  dispatchChange(selects[0]);
  view=adviceView(adviceBox(h.root));
  assert.equal(view.sections['重复 LoRA'],undefined);
  assert.equal(view.sections['潜在冲突'],undefined);
  assert.equal(view.sections['异常权重'],undefined);
  assert.equal(view.text.includes('dup'),false,'跳过的组不应出现在诊断里');

  await h.click('确认应用');
  assert.equal(h.writes.length,1);
  assert.deepEqual(Object.keys(h.writes[0].loraDrafts),['moss']);
  assert.deepEqual(h.writes[0].loraDrafts.moss,{
    stack:[{name:'moss-ink',active:true,strength:0.5,clipStrength:0.5,version:'v1'}],
    active:true,stage:'moss',version:'v1',order:1,
  });
});

test('style advice falls back to information-insufficient without blocking loading',async()=>{
  const base={groups:[group('k2',member('ink',0.8))]};
  const missing=page(recipe(base));
  await missing.click('应用画风');
  assert.ok(missing.root.all().some(node=>node.textContent==='画风检查信息不足，请核对底模和 LoRA。'));
  assert.equal(adviceBox(missing.root),undefined);
  await missing.click('确认应用');
  assert.equal(missing.writes.length,1);
  assert.equal(missing.writes[0].loraDrafts.k2.stack[0].name,'ink');

  const modes={
    rejected:()=>Promise.reject(new Error('metadata offline')),
    throws:()=>{throw new Error('metadata offline');},
    malformed:async()=>({models:[],loras:'bad'}),
    empty:async()=>null,
  };
  for(const [name,advice] of Object.entries(modes)){
    const h=page(recipe(base),{advice});
    await h.click('应用画风');
    await settle();
    const view=adviceView(adviceBox(h.root));
    assert.deepEqual(view.headings,['信息不足'],name);
    assert.deepEqual(view.sections['信息不足'],[
      '本机模型资料暂时不可用，请重新预览。',
      '工作流未提供可识别的底模字段。',
      '第 1 组 k2 · 画风记录 base，无法确认原底模架构',
      '第 1 组 k2 · 以下 LoRA 缺少唯一的架构依据：第 1 行 ink',
    ],name);
    assert.equal(h.writes.length,0,name);
    await h.click('确认应用');
    assert.equal(h.writes.length,1,name);
    assert.equal(h.writes[0].loraDrafts.k2.stack[0].name,'ink',name);
  }
});

test('multi-base advice re-renders its target comparison when a group select changes',async()=>{
  const calls=[];
  const ctx=vm.createContext({
    el:(...args)=>new Element(...args),
    api:async (path,request)=>{
      calls.push(structuredClone(request.body));
      return adviceCatalogResponse(request.body,{
        models:{'model-a':{family:'SDXL',source:'header'},'model-b':{family:'SD 1.5',source:'header'},
          'base-a':{family:'SDXL',source:'header'},'base-b':{family:'SD 1.5',source:'header'}},
        loras:{ink:{family:'SDXL',source:'header'}},
      });
    },
  });
  ctx.window=ctx;
  vm.runInContext(read('plugins/intake/static/style-advice.js'),ctx);
  const container=new Element('div');
  const selectK2=new Element('select'); selectK2.value='k2';
  const selectMoss=new Element('select'); selectMoss.value='moss';
  const draft={params:{k2_unet:'model-a',moss_unet:'model-b'},groups:[{key:'k2'},{key:'moss'}],fields:[]};
  const bases=[{key:'k2_unet'},{key:'moss_unet'}];
  const bindings=[
    {group:{stage:'k2',active:true,unet:'base-a',
      loras:[{name:'ink',active:true,model_weight:0.8,clip_weight:0.2,version:'v1'}]},order:0,select:selectK2,skipped:()=>false},
    {group:{stage:'moss',active:true,unet:'base-b',
      loras:[{name:'ink',active:true,model_weight:0.8,clip_weight:0.2,version:'v1'}]},order:1,select:selectMoss,skipped:()=>false},
  ];
  const data={model:'model-a',groups:[{stage:'k2',unet:'base-a'},{stage:'moss',unet:'base-b'}]};
  ctx.StyleAdvice.mount(container,data,draft,{},bindings,bases,'画风检查');
  await settle();
  const box=adviceBox(container);
  let view=adviceView(box);
  assert.deepEqual(view.headings,['已知不兼容']);
  assert.deepEqual(view.sections['已知不兼容'],[
    '第 2 组 moss 第 1 行 · LoRA ink（SDXL，文件头） 与目标底模 model-b（SD 1.5，文件头） 的架构不同',
  ]);
  assert.ok(view.text.includes('当前底模 · k2_unet · model-a（SDXL，文件头）'));
  assert.ok(view.text.includes('当前底模 · moss_unet · model-b（SD 1.5，文件头）'));
  assert.equal(selectK2.listeners.change.length,1);

  selectK2.value='moss';
  dispatchChange(selectK2);
  view=adviceView(box);
  assert.deepEqual(view.headings,['已知不兼容']);
  assert.deepEqual(view.sections['已知不兼容'],[
    '第 1 组 k2 · 画风记录 base-a（SDXL，文件头） 与目标底模 model-b（SD 1.5，文件头） 的架构不同',
    '第 1 组 k2 第 1 行 · LoRA ink（SDXL，文件头） 与目标底模 model-b（SD 1.5，文件头） 的架构不同',
    '第 2 组 moss 第 1 行 · LoRA ink（SDXL，文件头） 与目标底模 model-b（SD 1.5，文件头） 的架构不同',
  ]);

  selectK2.value='';
  dispatchChange(selectK2);
  view=adviceView(box);
  assert.deepEqual(view.headings,['已知不兼容','信息不足']);
  assert.deepEqual(view.sections['信息不足'],['第 1 组 k2 · 多个底模，无法确认目标组对应的底模。']);
});

test('style with only style words still reports a recorded base-model mismatch',async()=>{
  const baseField={key:'base',type:'select',input:'ckpt_name',label:'底模',default:'target-arch',
    options:['target-arch','other-arch']};
  const h=genPage([slot('ink')],[],{
    leadingFields:[baseField],model_slot:'base',
    item:{model:'origin-arch',model_version:'1',style_words:'soft wash'},
    check:{model_checked:true,has_missing:false},
    advice:async body=>adviceCatalogResponse(body,{
      models:{'origin-arch':{family:'SD 1.5',source:'header'},'target-arch':{family:'SDXL',source:'header'}},
    }),
  });
  const loading=h.load();
  await settle();
  const dialog=h.root.all().find(node=>node.tag==='dialog');
  assert.ok(dialog,'纯画风词仍需预览确认');
  assert.deepEqual(h.adviceCalls[0].body,{models:['origin-arch','target-arch'],loras:[]});
  const view=adviceView(adviceBox(dialog));
  assert.ok(view.text.includes('当前底模 · target-arch（SDXL，文件头）'));
  assert.deepEqual(view.headings,['已知不兼容']);
  assert.deepEqual(view.sections['已知不兼容'],[
    '画风 · 画风记录 origin-arch（SD 1.5，文件头） 与目标底模 target-arch（SDXL，文件头） 的架构不同',
  ]);
  const confirm=dialog.all().find(node=>node.tag==='button' && node.textContent==='确认应用');
  await confirm.onclick();
  await loading;
  assert.equal(h.entry('caption').control.value,'scene, soft wash');
  assert.equal(h.entry('avoid').control.value,'mist');
  assert.equal(h.c.genState.undoStyle.length,2);
});

test('multi-base workflow applies only to the designated main slot and rejects an ambiguous main slot',async()=>{
  const source=recipe({model:'model-a',groups:[
    {...group('k2',member('ink')),unet:'model-a',active:true,version:'v1'},
  ]});
  const fields=[{key:'text',type:'textarea'},{key:'negative',type:'textarea'},{key:'seed',type:'seed'},
    {key:'steps',type:'int'},{key:'k2_unet',type:'select',input:'ckpt_name',label:'K2 底模'},
    {key:'moss_unet',type:'select',input:'unet_name',label:'MOSS 底模'},slot('moss'),slot('k2')];
  const catalog={models:{'model-a':{family:'SDXL',source:'header'},
    'old-k2':{family:'SD 1.5',source:'header'},'model-b':{family:'SD 1.5',source:'header'}},
  loras:{ink:{family:'SDXL',source:'header'}}};
  const h=page(source,{fields,params:{k2_unet:'old-k2',moss_unet:'model-b'},detail:{model_slot:'k2_unet'},
    advice:async body=>adviceCatalogResponse(body,catalog)});
  h.host.MimiDraft.loraGroups=1;
  await h.click('应用画风');
  await settle();
  const view=adviceView(adviceBox(h.root));
  assert.deepEqual(view.headings,[]);
  assert.ok(view.text.includes('当前底模 · k2_unet · old-k2（SD 1.5，文件头） → 应用后 model-a（SDXL，文件头）'));
  assert.ok(view.text.includes('当前底模 · moss_unet · model-b（SD 1.5，文件头）'));
  await h.click('确认应用');
  assert.equal(h.writes.length,1);
  assert.deepEqual(h.writes[0].params,{k2_unet:'model-a',text:'my character, ink'});
  assert.equal(Object.hasOwn(h.writes[0].params,'moss_unet'),false);

  const ambiguous=page(source,{fields,params:{k2_unet:'old-k2',moss_unet:'model-b'},
    advice:async body=>adviceCatalogResponse(body,catalog)});
  await ambiguous.click('应用画风');
  await settle();
  assert.equal(ambiguous.writes.length,0);
  assert.equal(ambiguous.adviceCalls.length,0);
  assert.ok(ambiguous.root.all().some(node=>String(node.textContent).includes('当前工作流有多个底模')));
});

test('archive subgroup without its own base record stays in information-insufficient',async()=>{
  const baseField={key:'base',type:'select',input:'ckpt_name',label:'底模',default:'target-arch',
    options:['target-arch']};
  const groups=[
    {...group('k2',weightRow('ink',0.5,0.5)),active:true,unet:'origin-arch'},
    {...group('moss',weightRow('moss-row',0.5,0.5)),active:true},
  ];
  const h=genPage([slot('moss'),slot('k2')],groups,{
    leadingFields:[baseField],model_slot:'base',item:{model:'origin-arch',model_version:'1'},
    check:{model_checked:true,has_missing:false},
    advice:async body=>adviceCatalogResponse(body,{
      models:{'origin-arch':{family:'SD 1.5',source:'header'},'target-arch':{family:'SDXL',source:'header'}},
      loras:{ink:{family:'SDXL',source:'header'},'moss-row':{family:'SDXL',source:'header'}},
    }),
  });
  const loading=h.load();
  await settle();
  const dialog=h.root.all().find(node=>node.tag==='dialog');
  assert.ok(dialog);
  const view=adviceView(adviceBox(dialog));
  assert.deepEqual(view.headings,['已知不兼容','信息不足']);
  assert.deepEqual(view.sections['已知不兼容'],[
    '第 1 组 k2 · 画风记录 origin-arch（SD 1.5，文件头） 与目标底模 target-arch（SDXL，文件头） 的架构不同',
  ]);
  assert.deepEqual(view.sections['信息不足'],['第 2 组 moss · 画风未记录原底模。']);
  dialog.all().find(node=>node.tag==='button' && node.textContent==='取消').onclick();
  await loading;
  assert.equal(h.c.genState.undoStyle,null);
});

test('malformed metadata rows degrade to information-insufficient without blocking loading',async()=>{
  const model={name:'next-arch',family:'SDXL',source:'header'};
  const lora={name:'ink',family:'SDXL',source:'header'};
  const payloads=[
    {models:[{...model,source:'bogus'}],loras:[lora]},
    {models:[model],loras:[null]},
    {models:[{...model,name:'other'}],loras:[lora]},
    {models:[{...model,family:''}],loras:[lora]},
    {models:[model],loras:[{...lora,source:'unknown'}]},
    {models:[model],loras:[lora,{...lora,name:'extra'}]},
    {models:model,loras:[lora]},
    {models:[model],loras:{name:'ink'}},
    {models:[model]},
  ];
  for(const payload of payloads){
    const h=page(recipe({model:'next-arch',groups:[group('k2',member('ink'))]}),{
      advice:async()=>payload,
    });
    await h.click('应用画风');
    await settle();
    const view=adviceView(adviceBox(h.root));
    assert.deepEqual(view.headings,['信息不足'],JSON.stringify(payload));
    assert.equal(view.sections['信息不足'][0],'本机模型资料暂时不可用，请重新预览。');
    assert.equal(h.writes.length,0);
    await h.click('确认应用');
    assert.equal(h.writes.length,1);
    assert.equal(h.writes[0].loraDrafts.k2.stack[0].name,'ink');
  }
});
