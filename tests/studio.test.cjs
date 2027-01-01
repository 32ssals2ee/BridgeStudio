// Offline unit tests for the classic scripts; no browser or network required.
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const assert=require('node:assert/strict');
const test=require('node:test');
const src=f=>readFileSync(join(__dirname,'..',f),'utf8');
function harness(){
  const elements=new Map(), listeners={}, fields=[], messages=[];
  function el(id){
    if(!elements.has(id))elements.set(id,{id,hidden:false,value:'',style:{},dataset:{},classList:{toggle(){},contains(){return false;}},
      replaceChildren(){},append(){},click(){this.clicked=true;},addEventListener(){},setAttribute(){}});
    return elements.get(id);
  }
  const document={getElementById:el,querySelector:el,createElement:()=>el(Symbol()),
    querySelectorAll:selector=>selector==='[data-seed]'?fields.filter(f=>'seed' in f.dataset):fields};
  const state={wf:'demo',detail:{prompt_slot:'positive'},loraDirty:false};
  const context=vm.createContext({document,state,location:{origin:'https://example.invalid',search:''},URLSearchParams,URL,
    window:{addEventListener:(k,fn)=>listeners[k]=fn},parent:{postMessage:data=>messages.push(data)},
    AbortController,structuredClone,clearTimeout,toast(){},updateSubmit(){},refreshStatus(){},
    $:s=>el(s.slice(1)),renderLoraMini(){}});
  function run(text){return vm.runInContext(text,context);}
  function studio(){for(const f of ['workflow','desk','jobs'])run(src('web/static/'+f+'.js'));}
  return {context,el,fields,run,studio,listeners,messages};
}

test('style workflow chips escape both the label and data attribute', async () => {
  const h=harness(), calls=[];
  const chips=h.el('wfChips');
  chips.children=[];
  h.el('grid').children=[];
  h.el('syncParent').parentElement={};
  const page=h.context.window;
  page.parent=page;
  page.BridgeSDK={async api(path){
    calls.push(path);
    return {items:[],workflows:['a<b>&"']};
  }};
  h.run(src('plugins/style/static/style-page.js'));
  await new Promise(setImmediate);
  assert.deepEqual(calls,['/api/style/list']);
  assert.ok(chips.innerHTML.includes('data-wf="a&lt;b&gt;&amp;&quot;">a&lt;b&gt;&amp;&quot;</div>'));
  assert.ok(chips.innerHTML.includes('>全部</div>'));
});

function editHarness(panel='extractor'){
  const h=harness();h.studio();
  h.context.state.detail.fields=[{key:'positive',type:'textarea'},{key:'negative',type:'textarea'}];
  const frame=h.el('panelFrame'), host=h.el('panelHost'), origin=h.context.location.origin;
  const nav={panel,generation:1,now:0,clicks:0};
  h.context.crypto=webcrypto;
  h.context.Date={now:()=>nav.now};
  h.context.window.agentBridgePanels={current:()=>nav.panel,generation:()=>nav.generation};
  h.context.switchPage=tab=>{assert.equal(tab,'gen');nav.clicks++;};
  frame.dataset.panelUrl='/plugin/'+panel+'/';
  frame.contentDocument={URL:origin+frame.dataset.panelUrl};
  const source=frame.contentWindow={};
  h.el('positive').value='A';h.el('negative').value='old';
  const issue=()=>h.context.window.beginBridgeEdit(frame.contentDocument);
  const deliver=(ticket,override={})=>h.listeners.message({source,origin,
    data:{type:'bridge.edit',ticket,positive:'B',negative:'new',settings:{seed:'23'}},...override});
  return Object.assign(h,{frame,host,nav,issue,deliver});
}

test('working draft, matching fields, unavailable options and undo',()=>{
  const h=editHarness();
  const input=h.el('seed');input.dataset={k:'seed',seed:''};input.value='42';h.fields.push(input);
  const option=h.el('sampler');option.dataset={k:'sampler_name'};option.options=[{value:'ok'}];option.value='ok';h.fields.push(option);
  const event={source:{},origin:h.context.location.origin,data:{type:'bridge.edit',ticket:h.issue(),positive:'B',settings:{seed:'999999999999999999',sampler_name:'not-an-option'}}};
  h.listeners.message(event);assert.equal(h.el('positive').value,'A');
  event.source=h.frame.contentWindow;h.listeners.message(event);
  assert.equal(h.el('positive').value,'B');assert.equal(input.value,'999999999999999999');assert.equal(option.value,'ok');
  h.el('undoDraft').onclick();assert.equal(h.el('positive').value,'A');assert.equal(input.value,'42');
});

test('test center empty negative overrides defaults, older drafts and other transfers retain omission semantics',()=>{
  for(const panel of ['extractor','intake']){
    const h=editHarness(panel),ticket=h.issue();
    h.deliver(ticket,{data:{type:'bridge.edit',ticket,positive:'CENTER',negative:''}});
    const explicit=panel==='extractor';
    assert.equal(h.run('collectParams(true).negative'),explicit?'':'old');
    h.run('keepDraft()');
    h.el('undoDraft').onclick();
    assert.equal(h.run('collectParams(true).negative'),'old');
    h.run('restoreDraft(state.wf)');
    assert.equal(h.run('collectParams(true).negative'),explicit?'':'old');
    h.run("applyDraft({positive:'old',negative:'',fields:[]})");
    assert.equal(h.run('collectParams(true).negative'),undefined);
  }
});

test('test center uses the workflow negative slot and keeps an omitted positive prompt',()=>{
  const h=editHarness(),ticket=h.issue();
  h.el('negative').hidden=true;
  const custom=h.el('avoid');custom.dataset.k='avoid';custom.value='old';h.fields.push(custom);
  h.context.state.detail.negative_slot='avoid';
  h.context.state.detail.fields=[{key:'positive',type:'textarea'},{key:'avoid',type:'text'}];
  Object.assign(h.context.state.detail.fields[1],{node:'1',input:'exclude'});
  h.context.document.querySelectorAll=s=>s==='#params [data-k]'?[custom]:[];
  h.deliver(ticket,{data:{type:'bridge.edit',ticket,negative:''}});
  assert.deepEqual(structuredClone(h.run('collectParams(true)')),{positive:'A',avoid:''});
  h.el('undoDraft').onclick();
  assert.equal(h.run('collectParams(true).avoid'),'old');
});

test('gallery fills the active custom or standard negative field and undoes the whole edit',()=>{
  for(const key of ['avoid','negative']){
    const h=editHarness(),detail=h.context.state.detail;
    detail.prompt_slot='caption';
    detail.fields=[{key:'caption',type:'text',node:'1',input:'text'},
      {key,node:'1',input:'negative',type:'text'}];
    if(key==='avoid')detail.negative_slot=key;
    const target=h.el(key),seed=h.el('seed');
    seed.dataset.k='seed';seed.value='777';h.fields.push(seed);
    if(key==='avoid'){
      target.dataset.k=key;h.fields.push(target);
      h.el('negative').hidden=true;
    }
    target.value='previous';
    h.context.document.querySelectorAll=s=>s==='#params [data-k]'?h.fields:[];
    const params=()=>structuredClone(h.context.collectParams(true));
    const before=params();
    h.context.transferEdit({positive:'new words',negative:'new avoid',settings:{seed:'987'}});
    assert.deepEqual(params(),{caption:'new words',[key]:'new avoid',seed:'987'});
    assert.equal(h.nav.clicks,1);
    h.el('undoDraft').onclick();
    assert.deepEqual(params(),before);
    h.context.transferEdit({positive:'new words',negative:''});
    assert.deepEqual(params(),{...before,caption:'new words'});
    h.context.transferEdit({positive:'',negative:'only negative'});
    assert.deepEqual(params(),{...before,caption:'new words',[key]:'only negative'});
  }
});

test('gallery validates the live variant and negative control before changing any other field or undo',()=>{
  const h=editHarness(),detail=h.context.state.detail;
  const mode=h.el('mode'),avoid=h.el('avoid'),seed=h.el('seed');
  mode.dataset.k='mode';mode.value='dual';
  avoid.dataset.k='avoid';avoid.value='before';
  seed.dataset.k='seed';seed.value='777';
  const field={key:'avoid',type:'textarea',node:'1',input:'exclude',variants:['dual'],targets:{dual:{node:'2'}}};
  Object.assign(detail,{variant_field:'mode',negative_slot:'avoid'});
  detail.fields.push(field,{key:'mode',type:'select'});
  const controls=[avoid];
  h.context.document.querySelectorAll=s=>s==='#params [data-k]'?[mode,seed]:s==='#promptParts [data-k]'?controls:[];
  const send=()=>h.context.transferEdit({positive:'new',negative:'new avoid'});
  let notice;
  h.context.toast=text=>notice=text;
  function rejected(){
    notice='';send();
    assert.match(notice,/反向/);
    assert.equal(h.nav.clicks,0);
    assert.equal(h.el('positive').value,'A');
    assert.equal(h.el('negative').value,'old');
    assert.equal(avoid.value,'before');
    assert.equal(seed.value,'777');
    assert.equal(h.el('undoDraft').disabled,true);
  }
  mode.value='solo';rejected();mode.value='dual';
  avoid.hidden=true;rejected();avoid.hidden=false;
  avoid.closest=()=>({});rejected();avoid.closest=()=>null;
  avoid.disabled=true;rejected();avoid.disabled=false;
  avoid.dataset.fixed='1';rejected();delete avoid.dataset.fixed;
  controls.pop();rejected();controls.push(avoid);
  for(const change of [{hidden:true},{virtual:true},{type:'seed'},{input:''}]){
    const saved={...field};Object.assign(field,change);rejected();
    for(const key of Object.keys(change))field[key]=saved[key];
  }
  for(const duplicate of [{...field,key:'other'},{...field,input:'different'}]){
    detail.fields.push(duplicate);rejected();detail.fields.pop();
  }
  send();
  assert.equal(h.nav.clicks,1);
  assert.equal(h.context.collectParams().avoid,'new avoid');
  assert.equal(h.el('negative').value,'old');
});

test('hidden, switched, navigated and expired edit messages cannot change draft, undo or tab',()=>{
  const cases={
    hidden:h=>h.host.hidden=true,
    hiddenFrame:h=>h.frame.hidden=true,
    background:h=>h.context.document.hidden=true,
    closed:h=>{h.host.hidden=true;h.nav.panel='';h.nav.generation++;},
    switching:h=>{h.nav.panel='intake';h.frame.dataset.panelUrl='/plugin/intake/';},
    switched:h=>{h.nav.panel='extractor';h.frame.dataset.panelUrl='/plugin/extractor/';
      h.frame.contentDocument={URL:h.context.location.origin+h.frame.dataset.panelUrl};h.nav.generation++;},
    reopened:h=>{h.host.hidden=true;h.nav.panel='';h.nav.generation++;h.host.hidden=false;h.nav.panel='extractor';h.nav.generation++;},
    reload:h=>h.frame.contentDocument={URL:h.frame.contentDocument.URL},
    detached:h=>h.frame.contentDocument=null,
    wrongDocument:h=>h.frame.contentDocument.URL=h.context.location.origin+'/plugin/style/',
    wrongPath:h=>h.frame.dataset.panelUrl='/plugin/intake/',
    workflow:h=>h.context.state.wf='changed',
    reselected:h=>h.run('selection++'),
    detailReplaced:h=>h.context.state.detail={prompt_slot:'positive'},
    expired:h=>h.nav.now=30000
  };
  for(const [label,change] of Object.entries(cases)){
    const h=editHarness(),ticket=h.issue();assert.ok(ticket,label);
    const seed=h.el('seed');seed.dataset.k='seed';seed.value='42';h.fields.push(seed);
    change(h); h.deliver(ticket);
    assert.equal(h.el('positive').value,'A',label);assert.equal(h.el('negative').value,'old',label);
    assert.equal(seed.value,'42',label);assert.equal(h.el('undoDraft').disabled,true,label);
    assert.equal(h.nav.clicks,0,label);
  }
});

test('edit tickets require active sender and current document; wrong source, missing and stale replies are inert',()=>{
  for (const id of ['intake','extractor']) {
    const h=editHarness(id);
    h.host.hidden=true;assert.equal(h.issue(),null);h.host.hidden=false;
    assert.equal(h.context.window.beginBridgeEdit({URL:h.frame.contentDocument.URL}),null);
    const old=h.issue(),current=h.issue();assert.ok(current);assert.notEqual(old,current);
    h.deliver(undefined);h.deliver(old);h.deliver(current,{source:{}});
    h.deliver(current,{origin:'https://other.invalid'});
    assert.equal(h.nav.clicks,0);assert.equal(h.el('positive').value,'A');
    h.deliver(current);assert.equal(h.el('positive').value,'B');assert.equal(h.nav.clicks,1);
    h.el('undoDraft').onclick();h.deliver(current);
    assert.equal(h.el('positive').value,'A');assert.equal(h.nav.clicks,1);
  }
  assert.equal(editHarness('lora_hub').issue(),null);
});

test('retired viewer cannot request an edit ticket',()=>{
  const h=editHarness('viewer');assert.ok(!h.issue());
});

test('experiment panels hide main without dropping active parameters or including inactive variants',()=>{
  const h=harness();h.studio();
  for(const [key,value] of [['noise','18446744073709551615'],['other_variant','9']]){
    const input=h.el(key);
    input.value=value;input.dataset={k:key};
    input.closest=selector=>selector==='[hidden]'||key==='other_variant'?{}:null;
    h.fields.push(input);
  }
  const params=h.context.collectParams(true);
  assert.equal(params.noise,'18446744073709551615');
  assert.equal(params.other_variant,undefined);
});

test('generate hands the complete ordered batch to enqueue with decimal seed precision',async()=>{
  const h=harness();h.studio();h.el('positive').value='example';h.el('copies').value='3';h.el('seedPlan').value='step';
  const seed=h.el('seed');seed.dataset={k:'seed',seed:''};seed.value='9223372036854775807';h.fields.push(seed);
  const sent=[];
  h.context.enqueue=async(wf,batch)=>sent.push([wf,Array.from(batch,p=>p.seed)]);
  await h.context.generate();
  assert.deepEqual(sent,[['demo',['9223372036854775807','9223372036854775808','9223372036854775809']]]);
});

test('step changes only unlocked seeds in the selected variant',async()=>{
  const h=harness();h.studio();
  h.el('positive').value='sky';h.el('copies').value='2';h.el('seedPlan').value='step';
  for(const [k,value,fixed,hidden] of [['seed','0','0',false],['noise_seed','18446744073709551615','1',false],
    ['noise_seed_2','31','0',true]]){
    const el=h.el(k);
    el.dataset={k,seed:'',fixed};el.value=value;el.closest=()=>hidden?{}:null;
    h.fields.push(el);
  }
  let sent;
  h.context.enqueue=async(wf,batch)=>{sent=structuredClone(batch);};
  const model=h.el('model');
  Object.assign(model,{dataset:{k:'model'},value:'missing',getAttribute:()=>'主模型',
    selectedOptions:[{dataset:{missing:'1'}}]});
  h.fields.push(model);
  await h.context.generate();
  assert.equal(sent,undefined);
  model.value='available';model.selectedOptions=[{dataset:{}}];
  await h.context.generate();
  assert.deepEqual(sent.map(row=>row.model),['available','available']);
  assert.deepEqual(sent.map(row=>[row.seed,row.noise_seed,row.noise_seed_2]),[
    ['0','18446744073709551615',undefined],['1','18446744073709551615',undefined]]);
});

function imageHarness(){
  const h=harness();h.studio();h.context.Event=Event;
  h.context.document.querySelectorAll=s=>s.startsWith('#params')&&s.endsWith('[data-k]')?h.fields:[];
  h.context.state.detail={fields:[]};
  for(const [key,role,value,hidden] of [['a','image','a.png'],['b','image','b.png'],
    ['m','mask','mask.png'],['z','image','hidden.png',true]]){
    const f={key,type:'image',image_role:role,hidden:!!hidden};
    h.context.state.detail.fields.push(f);
    const el=h.el(key),img=h.el(key+'-img'),swap=h.el(key+'-swap');
    img.removeAttribute=()=>{img.src='';};img.getAttribute=()=>img.src;
    const row={querySelector:selector=>selector==='img'?img:swap};
    el.value=value;el.dataset={k:key,imageRole:role};el.isConnected=true;
    el.getAttribute=()=>key;
    el.closest=selector=>selector==='.imgpick'?row:hidden?{}:null;
    el.dispatchEvent=()=>h.context.refreshImageSlots();
    h.fields.push(el);
  }
  h.context.refreshImageSlots();
  return h;
}

test('image swap and undo restore references and thumbnails, leave masks and hidden slots alone',async()=>{
  const h=imageHarness(),a=h.el('a');
  assert.equal(h.el('m-swap').hidden,true);
  assert.equal(h.el('a-swap').hidden,false);
  h.context.fillImageSlot(a,'picked.png','data:image/png;base64,example');
  const values=()=>h.fields.map(e=>e.value);
  await h.context.swapImageSlot(a,'image');
  assert.deepEqual(values(),['b.png','picked.png','mask.png','hidden.png']);
  assert.equal(h.el('a-img').hidden,true);assert.equal(h.el('b-img').hidden,false);
  h.el('undoDraft').onclick();
  assert.deepEqual(values(),['picked.png','b.png','mask.png','hidden.png']);
  assert.equal(h.el('a-img').hidden,false);
  a.value='';
  assert.throws(()=>h.context.collectParams(),/请先选图/);
  assert.deepEqual({...h.context.collectParams(true, 'a')}, {b:'b.png', m:'mask.png'});
  assert.throws(()=>h.context.collectParams(true, 'b'), /请先选图/);
});

test('gallery uses the chosen visible slot and ignores stale responses',async()=>{
  const h=imageHarness();let done;
  h.context.chooseImageSlot=async slots=>{
    assert.deepEqual(Array.from(slots,s=>s.f.key),['a','b','m']);return slots[1];
  };
  h.context.switchPage=()=>{};
  h.context.studio=async()=>({ref:'gallery.png'});
  await h.context.useReference('output.png');
  assert.equal(h.el('a').value,'a.png');assert.equal(h.el('b').value,'gallery.png');
  assert.equal(h.el('b-img').src,'/api/image?path=output.png');
  h.context.studio=()=>new Promise(resolve=>{done=resolve;});
  const pending=h.context.useReference('another.png');
  await new Promise(setImmediate);
  h.run('selection++');
  done({ref:'stale.png'});await pending;
  assert.equal(h.el('b').value,'gallery.png');
});

test('invalid count does not submit',async()=>{
  const h=harness();h.studio();h.el('positive').value='example';h.el('copies').value='21';h.el('seedPlan').value='fixed';
  let calls=0;h.context.enqueue=()=>calls++;
  await h.context.generate();assert.equal(calls,0);
});

function accountSettingsHarness(origin='http://127.0.0.1:8196'){
  const h=harness(), calls=[], sent=[], opened=[];
  const card=h.el('civitaiAccountCard'), button=h.el('openCivitaiAccount'), frame=h.el('panelFrame');
  const html=src('web/static/index.html').split('<section id="tab-set">')[1].split('</section>')[0];
  assert.match(html,/<div [^>]*id="civitaiAccountCard"[^>]*hidden>/);
  assert.match(html,/Civitai 官方账号.*?<button [^>]*id="openCivitaiAccount"[^>]*hidden>/s);
  card.hidden=button.hidden=true;
  const doc=h.context.document, events=new EventTarget();
  Object.assign(h.el('panelHost').classList,{add(){},remove(){}});
  h.context.setTimeout=(...args)=>setTimeout(...args).unref();
  h.context.requestAnimationFrame=fn=>fn();
  doc.readyState='complete';doc.addEventListener=()=>{};
  doc.body={classList:{add(){},remove(){}}};
  const settingsTab=h.el('settingsTab');settingsTab.dataset.tab='set';
  settingsTab.removeAttribute=()=>{};h.el('tab-set').classList.add=()=>{};
  doc.querySelectorAll=sel=>sel==='nav button[data-tab]'?[settingsTab]:[];
  h.context.activateStudioTab=()=>{};
  doc.querySelector=sel=>sel==='nav'?{querySelectorAll:()=>[],appendChild(){},addEventListener(){}}:null;
  doc.createElementNS=doc.createElement=()=>({setAttribute(){},appendChild(){}});
  doc.createTextNode=()=>({});h.el('pluginBox').closest=()=>null;
  h.el('mobilePanels').appendChild=()=>{};
  frame.addEventListener=events.addEventListener.bind(events);
  frame.contentWindow={location:{replace(){}},postMessage:(message,target)=>sent.push([structuredClone(message),target])};
  h.context.location=new URL(origin);
  h.context.history={pushState:state=>opened.push(state.panel)};
  h.context.watchQueue=()=>{};
  h.context.api=path=>calls.push(path);
  let respond;
  h.context.fetch=path=>{calls.push(path);return new Promise(r=>{respond=r;});};
  for(const name of ['setup-paths','setup','settings','desk','panel'])h.run(src('web/static/'+name+'.js'));
  async function register(installed=true, permissions={local_admin:true}){
    const ids=installed?['viewer','civitai_hub']:['viewer'];
    const panels=ids.map(id=>({id,url:'/plugin/'+id+'/'}));
    respond({ok:true,json:async()=>({ok:true,data:{panels,...permissions}})});
    await new Promise(setImmediate);
  }
  function loaded(){
    frame.contentDocument={readyState:'complete',URL:origin+frame.dataset.panelUrl,
      querySelectorAll:()=>[{sheet:{}},{sheet:{}}],
      documentElement:{getBoundingClientRect(){},removeAttribute(){}},
      getElementById:id=>id==='openAccount'?{}:null};
    events.dispatchEvent(new Event('load'));
  }
  return Object.assign(h,{card,button,calls,sent,opened,register,loaded});
}

test('settings opens the Civitai account page on first load and cached reopen, sending only a locator',async()=>{
  const h=accountSettingsHarness();assert.ok(h.card.hidden);assert.ok(h.button.hidden);
  await h.register();assert.equal(h.card.hidden,false);assert.equal(h.button.hidden,false);
  assert.equal(h.opened.length,0);h.button.onclick();assert.equal(h.sent.length,0);
  h.loaded();h.context.window.agentBridgePanels.openTab('set',{history:'none'});
  assert.ok(h.el('panelHost').hidden);h.button.onclick();
  assert.deepEqual(h.opened,['civitai_hub','civitai_hub']);
  assert.deepEqual(h.sent,Array(2).fill([{type:'bridge.civitai.account'},h.context.location.origin]));
  assert.deepEqual(h.calls,['/api/plugins']);
});

test('account entry is inert for absent panels, remote hosts and missing or denied local admin rights',async()=>{
  const absent=accountSettingsHarness();await absent.register(false);assert.ok(absent.card.hidden);
  assert.ok(absent.button.hidden);assert.equal(absent.button.onclick,null);
  for(const [origin,rights] of [
    ['http://localhost',{}],['http://localhost',{can_reset_workers:true}],['http://localhost',{local_admin:false}],
    ['http://localhost',{local_admin:'true'}],['http://192.0.2.1'],
    ['https://localhost'],['http://localhost.example']
  ]){
    const h=accountSettingsHarness(origin);await h.register(true,rights);
    assert.equal(h.card.hidden,false);assert.ok(h.button.hidden,origin);assert.equal(h.button.onclick,null);
    assert.deepEqual(h.opened,[]);assert.deepEqual(h.sent,[]);assert.deepEqual(h.calls,['/api/plugins']);
  }
});

test('leaving the Civitai panel before its first load cancels account navigation',async()=>{
  const h=accountSettingsHarness('http://[::1]:8196');await h.register();
  h.button.onclick();assert.deepEqual(h.opened,['civitai_hub']);
  h.context.window.agentBridgePanels.open('viewer');h.loaded();assert.deepEqual(h.sent,[]);
});

function launchHarness(){
  const h=harness();
  h.context.document.addEventListener=()=>{};
  h.context.setTimeout=()=>0;
  h.run(src('web/static/status.js'));
  return h;
}
test('identical log batches preserve selection while filters, batch names and empty hints still update',async()=>{
  const h=harness(), view=h.el('comfyText'), run=h.el('logRun');
  const log={batches:['comfy-log-a.log'],name:'comfy-log-a.log',text:'ready\nERROR: missing file\n解析失败'};
  h.el('comfyLogs').querySelector=()=>{};
  h.context.document.addEventListener=()=>{};
  h.context.Option=class {};
  h.context.api=async()=>log;
  let writes=0, value='';
  Object.defineProperty(view,'value',{get:()=>value,set:text=>{value=text;writes++;}});
  h.run(src('web/static/status.js'));
  const refresh=h.el('comfyRefresh').onclick;
  await refresh();assert.equal(view.value,log.text);
  h.el('logErrors').checked=true;h.el('logErrors').onchange();
  assert.equal(view.value,'ERROR: missing file\n解析失败');
  h.el('logFind').value='error';h.el('logFind').oninput();
  assert.equal(view.value,'ERROR: missing file');
  h.el('logFollow').checked=true;view.scrollHeight=900;view.scrollTop=42;
  log.name='comfy-log-b.log';log.batches.push(log.name);
  await refresh();assert.equal(writes,3);assert.equal(view.scrollTop,42);assert.equal(run.value,log.name);
  log.text='';await refresh();assert.equal(view.value,'');assert.equal(view.scrollTop,900);
  assert.match(view.placeholder,/本批暂无输出/);
  log.name='';log.batches=[];await refresh();
  assert.equal(writes,4);assert.equal(run.value,'');assert.match(view.placeholder,/暂无捕获日志/);
});
test('local launch is explicit, single-flight and becomes an open link', async()=>{
  const h=launchHarness(), calls=[], opened=[];
  const state={local_launcher:true,comfy_url:'http://127.0.0.1:8188',comfy_up:false};
  h.context.window.open=(...args)=>opened.push(args);
  h.context.api=async (path,opts)=>{calls.push([path,opts]);return {starting:true,online:false};};
  h.context.renderLauncher(state);
  const button=h.el('comfyAction');assert.equal(button.textContent,'启动 ComfyUI');assert.equal(calls.length,0);
  await Promise.all([button.onclick(),h.el('comfyLaunch').onclick()]);
  assert.equal(button.disabled,true);assert.equal(calls.length,1);
  assert.equal(calls[0][0],'/api/status/launcher');assert.deepEqual(JSON.parse(calls[0][1].body),{action:'start'});
  h.context.renderLauncher({...state,comfy_up:true});await button.onclick();
  assert.equal(opened[0][0],state.comfy_url+'/');assert.equal(calls.length,1);
});
test('remote or read-only launch is hidden and errors restore button',async()=>{
  const h=launchHarness(), button=h.el('comfyAction');
  for(const d of [null,{local_launcher:false,comfy_url:'http://127.0.0.1:8188'},{local_launcher:true,comfy_url:'https://example.invalid'}]){
    h.context.renderLauncher(d);assert.equal(button.hidden,true);
  }
  h.context.renderLauncher({local_launcher:true,comfy_url:'http://localhost:8188'});
  h.context.api=async()=>{throw new Error('请先配置启动脚本');};await button.onclick();
  assert.equal(button.disabled,false);assert.match(h.el('comfyLaunchNote').textContent,/配置启动脚本/);
});

test('page reload recovers in-flight startup by GET, including failure recovery',async()=>{
  const h=launchHarness(), calls=[];
  h.context.renderLauncher({local_launcher:true,comfy_up:false,comfy_url:'http://127.0.0.1:8188'});
  h.context.api=async(path, options)=>{
    calls.push([path,options]);
    return {online:false,starting:calls.length===1,message:'模拟进度'};
  };
  await h.context.checkLaunchProgress();
  assert.equal(h.el('comfyAction').disabled,true);
  await h.el('comfyLaunch').onclick();
  await h.context.checkLaunchProgress();
  assert.equal(h.el('comfyAction').disabled,false);
  assert.deepEqual(calls,Array(2).fill(['/api/status/launcher',undefined]));
});

test('status polling binds plugin tasks to the ticket taken before its only request and clears on failure',async()=>{
  const h=launchHarness(), seen=[], paths=[];
  h.context.esc=String;
  h.el('instanceSel').value='local';
  let epoch=4, resolveRequest;
  const pluginStatus={
    ticket(){seen.push(['ticket',epoch]);return {epoch,instance:'local'};},
    tasks(rows,ticket,instance){seen.push(['tasks',rows,ticket,instance]);},
    sync(){epoch++;}
  };
  h.context.window.StudioUI={pluginStatus};
  const rows=[{plugin:'alpha',status:'running',progress:42,cancel_requested:false}];
  h.context.api=path=>{
    paths.push(path);
    seen.push(['api',epoch]);
    return new Promise(resolve=>{resolveRequest=resolve;});
  };
  const polling=h.context.refreshStatus();
  assert.deepEqual(seen,[['ticket',4],['api',4]]);
  // A catalog refresh while /api/status is in flight cannot let its old answer match the new epoch.
  pluginStatus.sync();
  resolveRequest({comfy_up:false,comfy_url:'http://127.0.0.1:8188',queue:{running:0,pending:0},
    instance:{id:'local'},plugin_tasks:rows,workflows:[],invalid_workflows:[]});
  await polling;
  assert.deepEqual(paths,['/api/status']);
  assert.equal(seen[2][0],'tasks');
  assert.deepEqual(JSON.parse(JSON.stringify(seen[2][1])),rows);
  assert.deepEqual({...seen[2][2]},{epoch:4,instance:'local'});
  assert.equal(seen[2][3],'local');

  seen.length=0;
  h.context.api=async path=>{paths.push(path);seen.push(['api']);throw Object.assign(new Error('offline'),{code:'offline'});};
  await h.context.refreshStatus();
  assert.equal(seen[0][0],'ticket');
  const cleared=seen.find(item=>item[0]==='tasks');
  assert.equal(cleared[1].length,0);
  assert.deepEqual({...cleared[2]},{epoch:5,instance:'local'});
  assert.equal(cleared[3],'local');
  assert.deepEqual(paths,['/api/status','/api/status']);
  assert.equal(paths.includes('/api/tasks'),false);
});

// Run the companion's actual state machine without requiring a ComfyUI process.
function inspectorHarness(base='http://127.0.0.1:8190'){
  const h=harness(), sent=[];
  let settings=JSON.stringify({base,token:'discard'});
  h.context.localStorage={getItem:()=>settings,setItem:(key,x)=>settings=x};
  h.context.setTimeout=()=>0;
  h.context.api={fetchApi:async(path,opts)=>{
    const data=JSON.parse(opts.body), answer=h.answer;sent.push(data);
    return {ok:true,json:async()=>({ok:true,data:await answer(data)})};
  }};
  h.context.app={graph:{_nodes:[]}};
  const file=src('companions/ComfyUI-Image-Meta-Inspector/web/image_meta_inspector.js');
  const part=file.slice(file.indexOf('const NODE_TYPE'),file.indexOf('// ---------------------------------------------------------------- bootstrap'));
  h.run(part.replace('import.meta.url',"'https://example.invalid/ui.js'").replace('    version: VERSION,',
    '    stateOf,doScan,submit,loadSettings,applyPush,studioAddress,version: VERSION,')+'\nglobalThis.imi=createRuntime();');
  const api=h.context.imi,node={widgets:[{name:'image',value:'a.png'}]};
  const scan=image=>({image,temporary:true,content_id:'b'.repeat(64),libraries:[{id:'prompt',default:true}]});
  return Object.assign(h,{api,node,sent,scan,settings:()=>JSON.parse(settings),st:api.stateOf(node)});
}

test('inspector retires the old address and keeps only a valid custom base',()=>{
  for(const [base,expected] of [['localhost:8190',''],['localhost:8741','http://localhost:8741'],['file:///bad','']]){
    const h=inspectorHarness(base);
    assert.equal(h.api.loadSettings().base,expected);
    assert.deepEqual(h.settings(),{base:expected});
  }
});

test('inspector ignores a late scan after switching image, including the same name',async()=>{
  const h=inspectorHarness();let release;
  h.answer=()=>new Promise(resolve=>{release=resolve;});
  const first=h.api.doScan(h.node);
  h.node.widgets[0].value='b.png';h.api.onWidgetChanged(h.node,'image',0);
  h.answer=({image})=>h.scan(image);await h.api.doScan(h.node);
  release(h.scan('a.png'));await first;
  assert.equal(h.st.scan.image,'b.png');
  h.api.onWidgetChanged(h.node,'image',0);
  await h.api.submit(h.node);assert.equal(h.st.scan,null);assert.equal(h.sent.length,2);
});

test('inspector requires selection and sends one explicit digest-bound confirmation',async()=>{
  const h=inspectorHarness();
  h.answer=({action,image})=>action==='scan'?h.scan(image):{
    ok:false,indexed:true,asset_id:31,preview_ready:true,tags_ready:true,tags:['sky','sea'],results:[{indexed:true,ok:false,legacy_status:'failed'}]};
  await h.api.doScan(h.node);assert.equal(h.sent.length,1);
  h.st.targets=[];await h.api.submit(h.node);assert.equal(h.sent.length,1);
  h.st.targets=['prompt'];h.st.tags='sky，sea, sky';
  await Promise.all([h.api.submit(h.node),h.api.submit(h.node)]);
  assert.equal(h.sent.length,2);
  assert.deepEqual(h.sent[1],{action:'import',image:'a.png',content_id:'b'.repeat(64),targets:['prompt'],tags:['sky','sea']});
  assert.equal(h.st.receipt.asset_id,31);assert.match(h.st.note,/已归库/);
  h.api.applyPush(h.node,{fields:{positive:'new'}});assert.equal(h.st.scan,null);
});

test('inspector never replaces unknown existing tags after a failed detail read',async()=>{
  const h=inspectorHarness();
  h.answer=({action,image})=>{
    if(action==='scan')return h.scan(image);
    if(action==='import')return {asset_id:42,indexed:true,tags_ready:false,results:[]};
    throw Error('offline');
  };
  await h.api.doScan(h.node);await h.api.submit(h.node);await h.api.submit(h.node);
  assert.deepEqual(h.sent.map(x=>x.action),['scan','import','asset']);
  assert.equal(h.st.receipt.tags_ready,false);
});

test('draft restores variant visibility and untouched variant defaults',()=>{
  const h=editHarness();
  const mk=key=>{const el=h.el('f_'+key);el.dataset={k:key,fkey:key};el.type='text';el.hidden=false;el.value='';el.querySelector=()=>el;h.fields.push(el);return el;};
  const mode=mk('run_mode'), seed=mk('seed'), moss=mk('moss_only'), dual=mk('dual_only');
  mode.value='dual';seed.value='10';moss.value='m';dual.value='d';
  h.context.state.detail={id:'demo',prompt_slot:'positive',variant_field:'run_mode',fields:[
    {key:'run_mode',type:'select',choices:[{value:'dual',label:'D'},{value:'moss',label:'M'}]},
    {key:'seed',type:'int',default:10,variant_defaults:{dual:10,moss:20}},
    {key:'moss_only',type:'text',variants:['moss'],default:'m'},
    {key:'dual_only',type:'text',variants:['dual'],default:'d'},
  ]};
  h.run("applyDraft({positive:'p',negative:'',fields:[['run_mode','moss']],stack:null,target:null,loraDrafts:null})");
  assert.equal(moss.hidden,false);assert.equal(dual.hidden,true);assert.equal(seed.value,'20');
  const p=h.run('collectParams()');
  assert.equal(p.run_mode,'moss');assert.equal(p.seed,'20');assert.equal(p.moss_only,'m');assert.equal(p.dual_only,undefined);
});

test('other batch jobs refresh without taking over the tracked result or reopening terminal jobs',async()=>{
  const h=harness();h.studio();
  h.run("state.job='active';for(const id of ['active','second','third'])sessionJobs.set(id,{id,status:'queued'})");
  const calls=[];
  h.context.api=async url=>{calls.push(url);return {status:'done'};};
  await Promise.all([h.context.refreshSessionJobs(),h.context.refreshSessionJobs()]);
  await h.context.refreshSessionJobs();
  assert.deepEqual(calls,['/api/job?id=second','/api/job?id=third']);
  assert.equal(h.context.state.job,'active');
  assert.equal(h.run("sessionJobs.get('second').status"),'done');
});
test('background job status ignores late updates after cancellation and pauses when hidden',async()=>{
  const h=harness();h.studio();
  h.run("sessionJobs.set('second',{id:'second',status:'queued'})");
  let done;
  h.context.api=()=>new Promise(resolve=>done=resolve);
  h.context.document.hidden=true;
  await h.context.refreshSessionJobs();assert.equal(done,undefined);
  h.context.document.hidden=false;
  const pending=h.context.refreshSessionJobs();
  h.run("sessionJobs.get('second').status='cancelled'");
  done({status:'running'});await pending;
  assert.equal(h.run("sessionJobs.get('second').status"),'cancelled');
});
test('missing model retains the intended filename in drafts and blocks submission until replaced',()=>{
  const h=harness();h.studio();
  h.context.Option=class{constructor(text,value){Object.assign(this,{text,value,dataset:{}});}};
  const field=h.el('unet');h.fields.push(field);
  Object.assign(field,{dataset:{lookup:'1',k:'unet'},options:[{value:'available',dataset:{}}],
    add(o){this.options.push(o);},getAttribute(){return '主模型';},
    onchange(){this.selectedOptions=this.options.filter(o=>o.value===this.value);}});
  h.context.setField(field,'missing');
  assert.equal(h.context.collectParams().unet,'missing');
  assert.throws(()=>h.context.collectParams(true),/主模型.*missing/);
  h.context.setField(field,'available');
  assert.equal(h.context.collectParams(true).unet,'available');
});
test('workflow list notification only comes from the current local toolflow panel',()=>{
  const h=editHarness('toolflow');
  const calls=[];h.context.loadWorkflows=async(...args)=>calls.push(args);
  const send=()=>h.listeners.message({source:h.frame.contentWindow,origin:h.context.location.origin,data:{type:'bridge.workflows.changed'}});
  send();h.nav.panel='viewer';send();h.nav.panel='toolflow';h.host.hidden=true;send();
  assert.deepEqual(calls,[[null,true]]);
});
