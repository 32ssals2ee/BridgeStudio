const test=require('node:test'),assert=require('node:assert/strict');
const m=require('../plugins/creative_studio/static/model.js');
const {directory}=require('../web/static/workspaces.js');
test('console and workshop exchange only with the active local frame and restore a draft once on its own workflow',()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  let panel='toolflow',admin=true,gen=1;
  const frame={};
  function open(id){
    window.BridgeWorkshop?.workflow.beforeOpen(id);
    panel=id;gen++;
    frame.contentDocument={location:{pathname:'/plugin/'+id+'/'}};
    frame.contentWindow={};
    return true;
  }
  const window={addEventListener(){},agentBridgePanels:{open,current:()=>panel,generation:()=>gen,
    localAdmin:()=>admin,list:()=>[{id:'toolflow'},{id:'creative_studio'}]}};
  open(panel);
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/static/creative-bridge.js'),'utf8'),
    {window,document:{getElementById:()=>frame},structuredClone});
  const link=window.BridgeWorkshop.workflow;
  const first=frame.contentDocument;
  admin=false;
  assert.equal(link.available(first),false);
  admin=true;
  const draft={edits:{steps:4}};
  frame.contentWindow.ToolflowCreative={snapshot:()=>({workflow:'a',draft})};
  link.send(first,{workflow:'a',positive:'sample'});
  draft.edits.steps=7;
  assert.equal(panel,'creative_studio');
  assert.throws(()=>link.send(first,{workflow:'b'}));
  const creative=frame.contentDocument;
  assert.equal(link.take(first),null);
  assert.equal(link.take(creative).positive,'sample');
  assert.equal(link.take(creative),null);
  link.send(creative,{workflow:'b',positive:'other'});
  assert.equal(link.take(frame.contentDocument).workflow,'b');
  assert.equal(link.restore(frame.contentDocument,'b'),null);
  assert.equal(link.restore(frame.contentDocument,'a').edits.steps,4);
  assert.equal(link.restore(frame.contentDocument,'a'),null);
  frame.contentWindow.ToolflowCreative={snapshot:()=>({workflow:'c',draft})};
  open('creative_studio');
  assert.equal(link.cursor(frame.contentDocument).workflow,'c');
  assert.equal(link.take(frame.contentDocument),null);
  open('toolflow');
  assert.equal(link.restore(frame.contentDocument,'c').edits.steps,7);
  link.send(frame.contentDocument,{workflow:'a',positive:'late'});
  open('other');open('creative_studio');
  assert.equal(link.take(frame.contentDocument),null);
});
test('workshop review uses the visible prompt slot and compatible parameters only',()=>{
  const {review}=require('../plugins/toolflow/static/creative.js');
  const fields=[{key:'body',type:'textarea'},{key:'negative',type:'textarea'},
    {key:'seed',type:'seed'},{key:'steps',type:'int',min:1,max:50},{key:'cfg',type:'float'},
    {key:'ref',type:'image'},{key:'path',type:'text'},{key:'batch',type:'int'}];
  const current={kind:'generic',prompt_slot:'body',fields};
  const data={positive:'cloud',negative:'',params:{seed:'18446744073709551615',steps:72,cfg:0,ref:'raw',path:'out',batch:500}};
  const result=review(current,fields,()=>'',data);
  assert.deepEqual(Object.assign({},...result.changes.map(x=>x.edits)),{body:'cloud',seed:data.params.seed,cfg:0});
  assert.equal(result.changes.filter(x=>x.checked).length,1);
  assert.deepEqual(review(current,fields.slice(1),()=>'',{positive:'other'}).changes,[]);
});
test('workshop MOSS region centers convert to xyxy and respect the current sampling branch',()=>{
  const {review}=require('../plugins/toolflow/static/creative.js');
  const fields=['76.value','26.text','454.text','layout_json','use_layout','on475','on474'].map(key=>({key,type:'textarea'}));
  const current={kind:'mimi',fields};
  const s=m.series('example'),p=s.pages[0];p.boxes=[{...m.rect(.25,.25,.5,.5),text:'center'}];
  p.sections[0].text='sky';
  const data={positive:'sky',negative:'rain',layout:m.layout(s,p)};
  const testMode=mode=>Object.assign({},...review(current,fields,k=>k==='mode'?mode:false,data).changes.map(x=>x.edits));
  const both=testMode('双采');
  assert.deepEqual(JSON.parse(both.layout_json).items[0].bbox,[256,384,768,1152]);
  const {changes}=review(current,fields,k=>k==='mode'?'双采':false,data);
  const region=changes.find(item=>item.edits.layout_json);
  assert.equal(JSON.parse(region.edits.layout_json).summary.caption,'sky');
  changes.find(item=>item.edits['76.value']).checked=false;
  assert.equal(JSON.parse(region.edits.layout_json).summary.caption,'');
  assert.equal(both.use_layout,true);
  assert.equal(both['26.text'],'rain');assert.equal(both.on475,false);
  assert.equal(both['454.text'],'rain');assert.equal(both.on474,false);
  const k2=testMode('K2 单采');
  assert.equal(k2['76.value'],'sky');assert.equal(k2['26.text'],undefined);
  assert.equal(k2.layout_json,undefined);assert.equal(k2.use_layout,undefined);
});
test('draft import appends selected sections or independent pages without changing locked content',()=>{
  const s=m.series('demo'),doc={series:[s]},pg=s.pages[0];
  pg.sections[0].text='original';pg.sections[0].locked=true;
  const rows=[{position:1,text:'line one'},{position:3,text:'line three'}];
  assert.equal(m.importPrompts(doc,s,pg,rows,false),pg);
  assert.deepEqual(pg.sections.slice(-2).map(x=>x.text),['line one','line three']);
  const destination=m.importPrompts(doc,s,pg,rows,true);
  assert.equal(destination,s.pages[1]);assert.equal(s.pages.length,3);
  assert.equal(m.positive(s,s.pages[2]),'line three');
  assert.notEqual(destination.sections[0].id,pg.sections.at(-2).id);
  assert.equal(pg.sections[0].text,'original');assert.equal(pg.sections[0].locked,true);
});
test('draft import rejects a stale page, oversized rows and overflow atomically',()=>{
  const s=m.series('demo'),doc={series:[s]},pg=s.pages[0];
  const rows=[{position:1,text:'ok'},{position:2,text:'x'.repeat(1000001)}];
  assert.throws(()=>m.importPrompts(doc,s,pg,rows,true));
  assert.equal(s.pages.length,1);
  assert.ok(m.validPrompt('🌟'.repeat(1000000)));
  rows[1].text='ok';
  assert.throws(()=>m.importPrompts(doc,s,m.page(),rows,false));
  pg.sections.length=249;
  assert.throws(()=>m.importPrompts(doc,s,pg,rows,false));
  assert.equal(pg.sections.length,249);
  doc.extra='x'.repeat(8*1024*1024);
  assert.throws(()=>m.importPrompts(doc,s,pg,rows,true));
  assert.equal(s.pages.length,1);
});
test('bounded scene fields',()=>{
  for(const key of ['text','shot','dialogue']){
    for(const v of ['x'.repeat(32001),'a\0b',{}])assert.throws(()=>m.sceneText({[key]:v}));
  }
});
test('late attachments are scoped to the originating chat',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  let finish,chat={};
  const S={s:{}},ctx={S,window:{addEventListener(){}},conversation:()=>chat,assistant(){}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/library.js'),'utf8'),ctx);
  const pending=ctx.attachFile({type:'text/plain',name:'sample',text:()=>new Promise(done=>finish=done)});
  chat={};finish('private');await pending;assert.equal(S.attachment,undefined);
});
test('prompt-craft reference trace is visible and stays bounded',()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  const ctx={};vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/assistant.js'),'utf8'),ctx);
  const summary={},pre={},container={hidden:true,querySelector:s=>s==='summary'?summary:pre};
  ctx.updateTrace(container,{refs:['director-core.md','moss-layout.md']});
  assert.equal(container.hidden,false);
  assert.match(summary.textContent,/参考卡 2 张/);
  assert.match(pre.textContent,/prompt-craft · moss-layout\.md/);
  const none={hidden:true,querySelector:s=>s==='summary'?{textContent:''}:{textContent:''}};
  ctx.updateTrace(none,{refs:[]});
  assert.equal(none.hidden,true);
});
test('grouped navigation keeps plugins independent',()=>{
  const src=['creative_studio','previz','gen','workflow','toolflow','lora','lora_hub','sample_extension'].map(key=>({key,title:key}));
  const result=directory(src);
  assert.deepEqual(result.map(g=>g.title),['工作流','创作','素材','插件']);
  assert.deepEqual(result[1].list.map(x=>x.key),['gen','creative_studio']);
  assert.deepEqual(result[3].list.map(x=>x.key),['sample_extension']);
  assert.equal(directory(src,'构图')[0].list[0].key,'previz');
  assert.equal(directory(src.slice(1))[1].list.some(x=>x.key==='previz'),true);
});

async function studioHarness(state={},workflow,host={}){
  const fs=require('node:fs'),vm=require('node:vm'),nodes=new Map();
  const node=tag=>({
    tag,children:[],classList:{contains(){return false;},toggle(){}},
    isConnected:true,setAttribute(){},before(){},after(){},showModal(){this.open=true;},close(){this.open=false;},
    prepend(...items){this.children.unshift(...items);},
    append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;}
  });
  const get=id=>{
    if(!nodes.has(id))nodes.set(id,node(id));
    return nodes.get(id);
  };
  const text=n=>typeof n==='string'?n:n.children.map(text).join(' ');
  const button=(id,label)=>get(id).children.find(n=>n.tag==='button'&&text(n)===label);
  const s=m.series('示例');s.pages[0].sections[0].text='sky';
  const h={get,text,button,calls:[],items:[],payloads:[],available:state.runAvailable};
  const ctx=vm.createContext({
    document:{body:node('body'),getElementById:get,createElement:node},
    window:{parent:{BridgeWorkshop:{workflow},...host},BridgeHelp:{button:()=>node('help')},addEventListener(){}},
    CreativeModel:m,StudioIcons:{},structuredClone,TextEncoder,
    settingsView(){},library(){},assistant(){},syncCharacterView(){},drawCharacterBoard(){},
    setTimeout(){},clearTimeout(){},confirm:()=>true,
    BridgeSDK:{
      BridgeChannel:class {
        on(){} post(name){h.calls.push(name);}
        async request(name){
          h.calls.push(name);
          if(name==='creative.inspect')return {params:{},slot:'positive',workflow:'demo',online:true};
        }
      },
      api:async(path,opts)=>{
        const op=path.split('/').at(-1);
        h.calls.push(op);
        if(op==='settings')return {};
        if(op==='state')return {rev:1,doc:{series:[s]},...state};
        if(op==='adapt')return workflow.list();
        if(op==='save')return {rev:JSON.parse(opts.body).rev+1};
        if(path==='/api/plugins')return {plugins:[{panels:[{id:'previz'}]}]};
        if(op==='availability')return {runAvailable:h.available};
        if(op==='plan')return {plan:structuredClone(h.plan),latest:h.plan?.id};
        if(op==='prepare'){
          h.plan=JSON.parse(opts.body);
          for(const item of h.plan.items)item.status='unsent';
          return structuredClone(h.plan);
        }
        if(op==='jobs')return h.jobs ? h.jobs(JSON.parse(opts.body)) : {items:h.items,plan:structuredClone(h.plan)};
        if(op==='submit'){
          const body=JSON.parse(opts.body);
          h.payloads.push(body);
          const result=await (h.result||{status:'queued'});
          if(body.plan)h.plan.items.find(item=>item.id===body.id).status=result.status;
          return result;
        }
        throw Error('unexpected call '+op);
      }
    }
  });
  for(const name of ['studio-tools.js','workflow.js','app.js']){
    vm.runInContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/'+name),'utf8'),ctx);
  }
  await new Promise(setImmediate);
  assert.ok(h.calls.includes('creative.ready'),text(get('editor')));
  return Object.assign(h,{ctx,S:vm.runInContext('S',ctx)});
}

test('workshop previews incoming content, preserves locked originals and sends the latest edit to the selected console',async()=>{
  let sent,finish;
  const workflow={available:()=>true,cursor:()=>null,take:()=>({title:'console A',workflow:'a',positive:'sun',negative:'red',
    params:{width:{name:'width',value:1024}}}),list:()=>new Promise(done=>finish=done),send:(doc,data)=>{sent=data;}};
  const h=await studioHarness({previzAvailable:false},workflow);
  const original=h.S.p;original.sections[0].locked=true;
  assert.equal(h.S.doc.series.length,1);
  const action=label=>h.get('body').children.flatMap(n=>n.children||[]).find(n=>n.tag==='button'&&h.text(n)===label);
  await action('新建系列').onclick();
  assert.equal(h.S.doc.series.length,2);
  assert.equal(original.sections[0].text,'sky');
  assert.equal(h.S.p.width,1024);
  assert.equal(h.S.p.negative,'red');
  const pending=h.button('actions','发到工作流').onclick();
  h.S.p.negative='blue';
  finish({items:[{id:'a',name:'A'},{id:'b',name:'B'}]});
  await pending;
  const select=h.get('body').children.find(n=>n.tag==='select');
  assert.equal(select.value,'a');
  select.value='b';
  await action('预览回填').onclick();
  assert.equal(sent.workflow,'b');assert.equal(sent.negative,'blue');assert.equal(sent.positive,'sun');
  assert.equal(h.payloads.length,0);
});

test('workshop weight form tracks source rows through deletion, rename and a new LoRA',async()=>{
  const h=await studioHarness({previzAvailable:false});
  const stack=['v1','v2','v3'].map(version=>({name:'ink',strength:.8,clipStrength:0,active:true,version}));
  let applied;
  h.ctx.BridgeSDK.api=async()=>({workflows:[]});
  h.ctx.BridgeSDK.BridgeChannel.prototype.request=async(action,data)=>{
    if(action==='creative.current')return {workflow:'wf'};
    if(action==='creative.inspect'){
      assert.ok(data.editStack);
      return {workflow:'wf',slot:'main',stackName:'moss',stack,ticket:'once'};
    }
    assert.equal(action,'creative.lora');applied=structuredClone(data);
  };
  await h.ctx.workflowPicker();
  function nodes(node=h.get('body')){return [node,...(node.children||[]).flatMap(nodes)];}
  const click=title=>nodes().find(n=>n.tag==='button'&&n.title===title).onclick();
  await click('移除 LoRA');
  await click('＋ LoRA');
  function set(placeholder,i,value){
    const input=nodes().filter(n=>n.placeholder===placeholder)[i];
    input.value=value;input.oninput();
  }
  set('strength',0,'0.125');set('LoRA 文件名',1,'other');set('LoRA 文件名',2,'new');
  await click('应用到当前草稿');
  assert.deepEqual(applied.origins,[1,null,null]);
  assert.deepEqual(applied.items[0],{...stack[1],strength:.125});
  assert.equal(applied.items[1].version,undefined);
  assert.equal(stack[2].name,'ink');
});

test('workshop group switch and duplicate triggers follow the source through deletion and rename',async()=>{
  const h=await studioHarness({previzAvailable:false});
  const group={stage:'moss',order:1,active:false,version:'grpmoss',
    source:{scope:'library',recipe_id:'history',version:'past',revision:2}};
  const rows=['one','two','three'].map(version=>({name:'ink',version,strength:.625,clipStrength:0,
    active:version!=='two',trigger:{enabled:true,words:[version],disabled:[]}}));
  let applied;
  h.ctx.BridgeSDK.api=async()=>({workflows:[]});
  h.ctx.BridgeSDK.BridgeChannel.prototype.request=async(action,data)=>{
    if(action==='creative.current')return {workflow:'wf'};
    if(action==='creative.inspect')return {workflow:'wf',slot:'main',stackName:'ink',stack:[],ticket:'once'};
    assert.equal(action,'creative.lora');applied=structuredClone(data);
  };
  function nodes(node=h.get('body')){return [node,...(node.children||[]).flatMap(nodes)];}
  const click=title=>nodes().find(n=>n.tag==='button'&&n.title===title).onclick();
  async function review(){
    h.ctx.reviewWorkflow({title:'History03',groups:[{name:'MOSS',manager:'ink',...group,rows}]});
    await click('在创作台编辑');
  }
  await review();
  await click('应用到当前草稿');
  assert.deepEqual(applied.group,group);
  assert.deepEqual(applied.items,rows);
  await review();
  const toggle=nodes().find(n=>n.tag==='label'&&h.text(n).includes('启用本组'));
  const box=toggle.children[0];assert.equal(box.checked,false);
  box.checked=true;await box.onchange();
  await click('移除 LoRA');
  const rename=nodes().filter(n=>n.placeholder==='LoRA 文件名')[1];
  rename.value='new';rename.oninput();
  await click('应用到当前草稿');
  assert.deepEqual(applied.group,{...group,active:true});
  assert.deepEqual(applied.items[0],rows[1]);
  assert.deepEqual(applied.items[1],{name:'new',strength:.625,clipStrength:0,active:true});
  assert.deepEqual(applied.origins,[null,null]);
  assert.equal(rows[2].trigger.words[0],'three');
  await h.ctx.workflowPicker([{name:'preset',strength:0,clip_strength:.4}]);
  await click('应用到当前草稿');
  assert.deepEqual(applied.group,{});
  assert.deepEqual(applied.items,[{name:'preset',strength:0,clipStrength:.4,active:true}]);
});

test('historical recipes distinguish groups, whole draft and opening the target alone',async()=>{
  const sent=[];
  const workflow={available:()=>true,cursor:()=>null,take:()=>null,list:()=>({items:[{id:'wf',name:'Example'}]}),
    send:(_,data)=>sent.push(structuredClone(data))};
  const h=await studioHarness({previzAvailable:false},workflow);loadStudioLibrary(h.ctx);
  h.S.consoleTarget='wf';
  const ref={scope:'s',recipe_id:'left',version:'old'};
  const record={...ref,snapshot:{negative:'neg',params:{steps:7},groups:[{stage:'moss',loras:[{name:'ink'}]}]}};
  const data=h.ctx.recipeWorkflow(record,'Same','text',5);
  async function send(label,verify){
    await h.ctx.workflowDestination(data,verify);
    await h.get('body').children.flatMap(n=>n.children||[]).find(n=>n.title===label).onclick();
  }
  await send('仅发送画风分组',()=>{throw Error('stale');});
  assert.equal(sent.length,0);
  await send('仅发送画风分组');await send('预览整稿与画风');await send('仅打开控制台');
  assert.deepEqual(sent[0].recipe,{...ref,revision:5});
  for(const key of ['positive','negative','params'])assert.equal(Object.hasOwn(sent[0],key),false);
  assert.deepEqual(sent[0].archive,sent[1].archive);
  assert.equal(sent[1].positive,'text');assert.equal(sent[1].negative,'neg');assert.equal(sent[1].params.steps,7);
  assert.deepEqual(sent[2],{workflow:'wf',open:true});
});

test('studio boot uses either boolean panel flag and only queries the catalog on older hosts',async()=>{
  for(const previzAvailable of [true,false,undefined]){
    const h=await studioHarness({previzAvailable});
    assert.equal(h.S.pre.available,previzAvailable!==false);
    assert.equal(h.calls.filter(x=>x==='plugins').length,previzAvailable===undefined?1:0);
  }
});

test('run can disappear and recover before preview and confirmation without blocking fill',async()=>{
  const h=await studioHarness({previzAvailable:false,runAvailable:false});
  h.calls.length=0;
  h.ctx.preview();
  const missing = h.button('actions','出图 · 缺少 run');
  assert.match(missing.title,/诊断.*重新检查/);
  await missing.onclick();
  assert.deepEqual(h.calls,['availability']);
  assert.match(h.get('toast').textContent,/run[.]submit.*插件与账号.*插件管理.*诊断/);
  assert.match(h.get('toast').textContent,/回填.*导出/);
  assert.doesNotMatch(h.get('toast').textContent,/启用 run/);
  await h.button('actions','写入创作台').onclick();
  assert.deepEqual(h.calls,['availability','creative.inspect','creative.fill']);
  h.available=true;
  await h.button('actions','出图 · 缺少 run').onclick();
  const commit=h.button('body','确认提交 1 页');
  h.available=false;
  await commit.onclick();
  assert.equal(h.payloads.length,0);
  assert.equal(commit.disabled,false);
  assert.match(h.get('dialogAlert').textContent,/run.submit/);
  h.available=true;
  await commit.onclick();
  assert.equal(commit.disabled,true);
  assert.equal(h.payloads.length,1);
  assert.equal(h.payloads[0].params.positive,'sky');
  assert.ok(h.button('actions','本页出图'));
});

test('batch preflight is per action and stops at a lost provider',async()=>{
  const h=await studioHarness({runAvailable:true});
  h.S.s.pages.push(m.duplicate(h.S.p));
  for(const p of h.S.s.pages)h.S.selection.add(p.id);
  await h.ctx.send(true);
  h.result={status:'failed',code:'capability_not_found'};
  await h.button('body','确认提交 2 页').onclick();
  assert.equal(h.calls.filter(x=>x==='availability').length,2);
  assert.equal(h.payloads.length,1);
  assert.match(h.get('dialogAlert').textContent,/1 页尚未发送/);
  assert.ok(h.button('actions','出图 · 缺少 run'));
});

test('closing drains edits made during a save and reopens the last revision',async()=>{
  const h=await studioHarness(),writes=[];
  let release;
  h.ctx.BridgeSDK.api=async(path,options)=>{
    assert.equal(path,'/api/creative_studio/save');
    const data=JSON.parse(options.body);
    writes.push(data);
    if(writes.length===1)await new Promise(resolve=>{release=resolve;});
    return {rev:data.rev+1};
  };
  const edit=value=>{h.S.p.sections[0].text=value;h.ctx.change();};
  edit('first');
  const saving=h.ctx.flush();
  edit('second');
  const closing=h.ctx.window.beforeCreativeClose();
  edit('last');
  release();
  await Promise.all([saving,closing]);
  assert.deepEqual(writes.map(w=>[w.rev,w.doc.series[0].pages[0].sections[0].text]),[[1,'first'],[2,'last']]);
  const reopened=await studioHarness({doc:writes.at(-1).doc,rev:h.S.rev});
  assert.equal(reopened.S.p.sections[0].text,'last');
  assert.equal(reopened.get('status').textContent,'已保存 · 3');
});

test('a failed close preserves the local copy and never overwrites a conflicting revision',async()=>{
  const h=await studioHarness();
  h.S.p.sections[0].text='local';h.ctx.change();
  let attempts=0;
  h.ctx.BridgeSDK.api=async()=>{
    attempts++;
    if(attempts===1)throw Error('offline');
    throw Object.assign(Error('工程已由其他窗口更新，请先导出当前副本'),{code:'conflict'});
  };
  await assert.rejects(h.ctx.window.beforeCreativeClose(),/offline/);
  await assert.rejects(h.ctx.window.beforeCreativeClose(),/工程已由其他窗口更新/);
  await assert.rejects(h.ctx.window.beforeCreativeClose(),/工程已由其他窗口更新/);
  assert.equal(attempts,2);
  assert.equal(h.get('status').textContent,'未保存');
  assert.match(h.get('toast').textContent,/请先导出当前副本/);
  assert.equal(h.S.p.sections[0].text,'local');
  assert.equal(h.S.rev,1);
});

test('closing during a confirmed batch leaves the original page sequence running exactly once',async()=>{
  const h=await studioHarness({runAvailable:true});
  h.S.s.pages.push(m.duplicate(h.S.p),m.duplicate(h.S.p));
  for(const pg of h.S.s.pages)h.S.selection.add(pg.id);
  await h.ctx.send(true);
  const api=h.ctx.BridgeSDK.api;
  let finishCheck,finishRecords;
  h.ctx.BridgeSDK.api=(path,options)=>path.endsWith('/availability')
    ?new Promise(resolve=>{finishCheck=resolve;}):api(path,options);
  h.jobs=()=>new Promise(resolve=>{finishRecords=resolve;});
  const receipts=[];
  h.result=new Promise(resolve=>receipts.push(resolve));
  const sending=h.button('body','确认提交 3 页').onclick();
  await assert.rejects(h.ctx.window.beforeCreativeClose(),/提交/);
  assert.equal(h.payloads.length,0);
  finishCheck({runAvailable:true});
  for(let page=1;page<=3;page++){
    await new Promise(setImmediate);
    assert.equal(h.payloads.length,page);
    await assert.rejects(h.ctx.window.beforeCreativeClose(),/提交/);
    if(page<3)h.result=new Promise(resolve=>receipts.push(resolve));
    receipts.shift()({status:'queued'});
  }
  await new Promise(setImmediate);
  await assert.rejects(h.ctx.window.beforeCreativeClose(),/提交/);
  finishRecords({items:[]});
  await sending;
  await h.ctx.window.beforeCreativeClose();
  assert.deepEqual(h.payloads.map(p=>p.page),Array.from(h.S.selection));
});

test('workshop previews each mapped negative, inherits blanks and rejects stale or unavailable targets',async()=>{
  const h=await studioHarness({runAvailable:true});
  const info={params:{avoid:'inherited',negative:'unrelated'},slot:'caption',workflow:'demo',online:true,
    negativeTarget:['avoid','2','exclude']};
  h.ctx.BridgeSDK.BridgeChannel.prototype.request=async()=>structuredClone(info);
  h.S.p.negative='first';
  h.S.s.pages.push({...m.duplicate(h.S.p),negative:'second'},{...m.duplicate(h.S.p),negative:'  '});
  for(const page of h.S.s.pages)h.S.selection.add(page.id);
  await h.ctx.send(true);
  const previews=h.get('body').children.filter(el=>el.tag==='pre').map(h.text);
  assert.deepEqual(previews.map(line=>JSON.parse(line.slice(line.indexOf('{'))).avoid),['first','second','inherited']);
  assert.match(previews[2],/avoid.*沿用创作台/);
  info.negativeTarget[1]='3';
  await h.button('body','确认提交 3 页').onclick();
  assert.equal(h.payloads.length,0);
  assert.match(h.get('dialogAlert').textContent,/重新预览/);
  h.S.selection.clear();
  info.negativeTarget=null;
  for(const generating of [false,true])await assert.rejects(h.ctx.send(generating),/反向提示词/);
  info.negativeTarget=['avoid','2','exclude'];
  await h.ctx.send(true);
  await h.button('body','确认提交 1 页').onclick();
  assert.deepEqual(h.payloads[0].params,{caption:'sky',avoid:'first',negative:'unrelated'});
  assert.deepEqual(h.payloads[0].negative_target,info.negativeTarget);
  for(const page of h.S.s.pages)h.S.selection.add(page.id);
  await h.ctx.send(true);
  await h.button('body','确认提交 3 页').onclick();
  assert.deepEqual(h.plan.negative_target,info.negativeTarget);
  assert.deepEqual(h.plan.params,info.params);
  assert.deepEqual(h.payloads.slice(1).map(item=>item.id),h.plan.items.map(item=>item.id));
});

test('restoring a workshop receipt follows its own mapping, including legacy receipts',async()=>{
  const h=await studioHarness();
  for(const [metadata,expected] of [[{negative_target:['avoid','2','exclude']},'recorded'],
      [{negative_slot:'avoid'},'recorded'],[{},'standard'],[{negative_target:null},'']]){
    h.items=[{...metadata,title:'saved',text:'scene',params:{avoid:'recorded',negative:'standard'},outputs:[]}];
    await h.ctx.jobsView();
    const line=h.get('body').children.find(el=>el.tag==='details');
    await line.children.find(el=>h.text(el)==='恢复为新页').onclick();
    assert.equal(h.S.p.negative,expected);
    assert.equal(h.S.p.sections[0].text,'scene');
  }
});

function resumeButton(h){
  function find(node){
    if(node.tag==='button'&&node.title.startsWith('续提未发'))return node;
    for(const child of node.children||[]){
      const match=find(child);
      if(match)return match;
    }
  }
  return find(h.get('body'));
}

for(const lost of [0,1,2])test('reopening after losing receipt '+lost+' keeps the original three page IDs',async()=>{
  const h=await studioHarness({runAvailable:true});
  h.S.s.pages.push(m.duplicate(h.S.p),m.duplicate(h.S.p));
  for(const pg of h.S.s.pages)h.S.selection.add(pg.id);
  const api=h.ctx.BridgeSDK.api;
  h.ctx.BridgeSDK.api=async(path,opts)=>{
    const result=await api(path,opts);
    if(path.endsWith(lost?'/submit':'/prepare')&&h.payloads.length===lost)throw Error('lost receipt');
    return result;
  };
  await h.ctx.send(true);
  const commit=h.button('body','确认提交 3 页');
  await Promise.all([commit.onclick(),commit.onclick()]);
  assert.equal(h.payloads.length,lost);
  assert.ok(h.button('body','核对出图记录'));
  const original=h.plan.items.map(item=>item.id);
  const reopened=await studioHarness({doc:h.S.doc,rev:h.S.rev,runAvailable:true});
  reopened.plan=structuredClone(h.plan);
  await reopened.ctx.jobsView();
  assert.equal(resumeButton(reopened).title,'续提未发 '+(3-lost)+' 页');
  for(const pg of reopened.S.s.pages)reopened.S.selection.add(pg.id);
  await reopened.ctx.send(true);
  assert.equal(reopened.button('body','确认提交 3 页'),undefined);
  const resume=resumeButton(reopened);
  await Promise.all([resume.onclick(),resume.onclick()]);
  const sent=h.payloads.concat(reopened.payloads);
  assert.deepEqual(sent.map(item=>item.id),original);
  assert.deepEqual(sent.map(item=>item.page),Array.from(h.S.selection));
  assert.equal(resumeButton(reopened),undefined);
  await reopened.ctx.send(true);
  await reopened.button('body','另画一组').onclick();
  assert.equal(reopened.plan.previous,h.plan.id);
  assert.equal(new Set(sent.concat(reopened.payloads.slice(-3)).map(item=>item.id)).size,6);
});

test('plan panel names the bound instance and keeps unbound legacy plans read only',async()=>{
  const h=await studioHarness({runAvailable:true});
  const item=(id,status)=>({id,page:h.S.p.id,title:id,status});
  h.plan={id:'legacy',workflow:'moss',mode:'写词',rev:h.S.rev,instance:null,older:null,
    items:[item('sent','queued'),item('waiting','unsent')]};
  await h.ctx.jobsView();
  assert.match(h.text(h.get('body')),/旧计划缺少原实例和工作流版本/);
  assert.match(h.text(h.get('body')),/waiting · 未发/);
  assert.equal(resumeButton(h),undefined);
  h.plan={...h.plan,id:'bound',instance:'local'};
  await h.ctx.jobsView();
  assert.match(h.text(h.get('body')),/· 实例 local/);
  assert.ok(resumeButton(h));
});

test('an unknown claim blocks continuation and an old revision directs the user to history',async()=>{
  const h=await studioHarness({runAvailable:true});
  h.S.s.pages.push(m.duplicate(h.S.p));
  for(const pg of h.S.s.pages)h.S.selection.add(pg.id);
  h.result={status:'uncertain'};
  await h.ctx.send(true);
  await h.button('body','确认提交 2 页').onclick();
  assert.match(h.text(h.get('body')),/待核对 1 · 未发 1/);
  assert.equal(resumeButton(h),undefined);
  h.plan.items[0].status='queued';
  await h.ctx.jobsView();
  const resume=resumeButton(h);
  h.plan.items[0].status='uncertain';
  await resume.onclick();
  assert.equal(h.payloads.length,1);
  h.S.rev++;
  await h.ctx.jobsView();
  assert.match(h.text(h.get('body')),/工程已变化/);
  assert.equal(resumeButton(h),undefined);
});

test('long job pages return to the previous offset after a short page',async()=>{
  const h=await studioHarness(),offsets=[];
  h.jobs=({offset})=>{
    offsets.push(offset);
    return {items:[{id:'j',params:{},outputs:[]}],next:offset?null:1};
  };
  await h.ctx.jobsView();
  await h.get('body').children.at(-1).children[0].onclick();
  await h.get('body').children.at(-1).children[0].onclick();
  assert.deepEqual(offsets,[0,1,0]);
});

test('unknown receipts link to jobs without retry and failed pages recheck run before retry',async()=>{
  const h=await studioHarness({runAvailable:false});
  h.items=[{id:'old',status:'uncertain'},{id:'checked',status:'uncertain',stamp:1711111110,stage:'receipt',last_checked_at:1711111111},
    {id:'fail',status:'failed'},{id:'retried',status:'failed',retry_id:'next'}]
    .map(j=>({title:'页面',params:{},outputs:[],...j}));
  await h.ctx.jobsView();
  const [old,checked,failed,retried]=h.get('body').children;
  assert.doesNotMatch(h.text(old),/最近核对|重试本页/);
  assert.match(h.text(checked),/提交时间.*本地记录 checked.*回执.*最近核对/);
  assert.doesNotMatch(h.text(retried),/重试本页/);
  await old.children.find(n=>h.text(n)==='打开任务中心').onclick();
  assert.equal(h.calls.at(-1),'creative.jobs');
  const retry=failed.children.find(n=>h.text(n)==='重试本页');
  await retry.onclick();
  assert.equal(h.payloads.length,0);
  assert.equal(retry.disabled,false);
  h.available=true;
  await retry.onclick();
  assert.equal(h.payloads.length,1);
  assert.equal(h.payloads[0].retry,'fail');
  assert.equal(retry.disabled,true);
});

test('receipt guidance supports old jobs and only shows known explanations',async()=>{
  const {jobAdvice}=(await studioHarness()).ctx;
  assert.equal(jobAdvice({status:'queued'}),'');
  assert.match(jobAdvice({status:'failed',code:'capability_not_found'}),/run/);
  assert.match(jobAdvice({status:'uncertain',code:'comfy_timeout'}),/超时/);
  assert.match(jobAdvice({status:'uncertain',code:'invalid_receipt'}),/任务编号/);
  for(const code of [undefined,'private','constructor']){
    const text=jobAdvice({status:'uncertain',code});
    assert.match(text,/任务中心/);
    assert.doesNotMatch(text,/private|constructor/);
  }
});

test('checked proposals and scenes stay independent when duplicating',()=>{
  const src=m.page();src.pending=[{text:'draft'}];src.scene={scene:{yaw:18}};
  const copy=m.duplicate(src);copy.scene.scene.yaw=24;
  assert.equal(copy.pending,undefined);assert.equal(src.scene.scene.yaw,18);
});
test('locking a selection preserves inline text through save, unlock and merge',async()=>{
  for(const [text,word] of [['{"caption":"red boat"}','boat'],['小船靠岸','船'],['a  b\nc','  b'],['a\r\nb','b']]){
    const h=await studioHarness(),page=h.S.p;
    page.sections=[m.section('正文',text),m.section('镜头','end')];
    h.ctx.editor();
    const [toolbar,area]=h.get('editor').children[1].children;
    area.value=text.replaceAll('\r\n','\n');
    area.selectionStart=area.value.indexOf(word);area.selectionEnd=area.selectionStart+word.length;
    await toolbar.children.find(b=>b.title==='锁定').onclick();
    assert.equal(page.sections[1].locked,true);
    assert.equal(page.sections[1].text,word);
    assert.equal(h.ctx.output(),text+'\nend');
    await h.get('editor').children[2].children[0].children.find(b=>b.title==='已锁定').onclick();
    await h.get('editor').children[0].children.find(b=>b.title==='合并').onclick();
    assert.equal(h.ctx.output(),text+'\nend');
  }
});
test('layout keeps source pixels across different page dimensions',()=>{
  const p={...m.page(),width:2048,height:1024,boxes:[m.rect(.15,.2,.45,.4)]};
  const j=m.layout({},p),other=m.page();
  Object.assign(other,m.importLayout(JSON.parse(JSON.stringify(j)),other));
  assert.deepEqual(m.layout({},other).items[0].bbox,[-307,-717,102,205]);
  assert.deepEqual([other.width,other.height],[2048,1024]);
});
test('layout coordinates and text',()=>{
  const p=m.page();p.boxes=[{...m.rect(64/1024,160/1536,384/1024,640/1536),label:'text',text:'雨'}];
  const j=m.layout(m.series('a'),p);assert.deepEqual(j.items[0].bbox,[-608,-448,32,-64]);
  assert.equal(j.items[0].text,'雨');
  assert.equal(m.importLayout(j,p).boxes[0].x,64/1024);
});
test('previz absolute coordinates only converted once',()=>{
  const pg=m.page();
  Object.assign(pg,m.importLayout({moss_draft_skeleton:{width:1024,height:1536,items:[{bbox:[64,160,448,800]}]}},pg));
  assert.deepEqual(m.layout({},pg).items[0].bbox,[-608,-448,32,-64]);
});
test('locked and stale changes fail closed',()=>{
  const p=m.page(),x=p.sections[0],proposal={section:x.id,original:'',text:'a'};
  x.locked=true;assert.throws(()=>m.apply(p,proposal));x.locked=false;m.apply(p,proposal);
  assert.throws(()=>m.apply(p,proposal));assert.equal(x.text,'a');
});
test('translations excluded from positive',()=>{
  const p=m.page();p.sections=m.splitSections('【人】traveler\n【景】station');p.sections[0].translation='旅客';
  assert.equal(m.positive({style:'ink'},p),'ink\ntraveler\nstation');
});
test('duplicate page has independent ids',()=>{
  const p=m.page(),p2=m.duplicate(p);
  assert.notEqual(p.id,p2.id);assert.notEqual(p.sections[0].id,p2.sections[0].id);
});
test('Penna wardrobe and archive',()=>{
  const r=m.penna([{Name:'test',Clothing:'coat','Clothing-2':'jacket'},{kind:'prompt',text:'abc'}]);
  assert.equal(r.characters[0].clothes.length,2);assert.equal(r.projects[0].pages[0].sections[0].text,'abc');
});
test('Penna manga tree',()=>{
  const src={pages:[{root:{axis:'x',ratio:0.4,first:{panel:'a'},second:{panel:'b'}},panels:[{id:'a',action:'wave'}]}]};
  const pg=m.penna([{kind:'manga',text:JSON.stringify(src)}]).projects[0].pages[0];
  assert.equal(pg.panels[0].w,.4);assert.equal(pg.panels[0].text,'wave');
});
test('spatial captions are opt-in, repeatable and follow canvas order',()=>{
  const p=m.page(),s={style:'rain'};
  const back={...m.rect(.1,.1,.6,.8),text:'girl',label:'character'};
  const front={...m.rect(.1,.1,.15,.2),label:'text',dialogue:'雨'};
  p.boxes=[back,{...m.rect(),hidden:true},front,m.rect(1.1,0,.2,.3)];
  const plain=m.layout(s,p);
  assert.equal(plain.items.length,2);
  assert.equal(plain.items[0].caption,'girl');
  p.autoSpatial=true;
  const before=structuredClone(p),j=m.layout(s,p);
  assert.equal(j.summary.caption,'rain\nRegion 3 covers Region 1 (upper left)');
  assert.match(j.items[0].caption,/^girl\nRegion 1: center, 48% of frame, frame-filling full shot, 80% of frame height, upper left covered by Region 3$/);
  assert.match(j.items[1].caption,/covers Region 1/);
  assert.equal(j.items[1].text,'雨');
  assert.deepEqual(m.layout(s,p),j);
  assert.deepEqual(p,before);
  p.boxes=[front,back];
  assert.equal(m.layout(s,p).summary.caption,'rain\nRegion 2 covers Region 1 (entire area)');
});
test('shot thresholds, manual framing, cropping and approximate intersections',()=>{
  for(const [h,shot] of [[.29,'long shot'],[.30,'full shot'],[.69,'full shot'],[.70,'frame-filling full shot']]){
    const {regions}=m.spatialNotes([{...m.rect(.3,.1,.3,h),label:'character'}]);
    assert.ok(regions[0].notes.includes(shot));
  }
  const ellipse={...m.rect(.25,.4,.5,.6),shape:'ellipse',label:'character'};
  const p={...m.page(),autoSpatial:true,boxes:[m.rect(),ellipse]};
  const j=m.layout({},p);
  assert.match(j.items[1].caption,/medium or close shot, 60% of frame height, cropped at bottom edge/);
  assert.match(j.summary.caption,/overlaps Region 1 .*bounding boxes/);
  ellipse.shot='close-up';
  assert.doesNotMatch(m.layout({},p).items[1].caption,/medium or close shot/);
});
test('touches and small overlaps stay quiet, dense descriptions are bounded',()=>{
  for(const x of [.4,.38])assert.deepEqual(m.spatialNotes([m.rect(0,0,.4,.5),m.rect(x,0,.4,.5)]).summary,[]);
  const dense=m.spatialNotes(Array.from({length:250},()=>m.rect()));
  assert.equal(dense.limited,true);
  assert.equal(dense.summary.length,64);
});
test('tagging resizes large images as PNG and keeps the chat preview separate',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  let closed=0;
  const calls=[],img={width:5000,height:2500,close(){closed++;}};
  let white=0;
  const ctx={window:{addEventListener(){}},createImageBitmap:async()=>img,
    el:()=>({getContext:()=>({drawImage(){},fillRect(){white++;}}),toDataURL(type){
      calls.push([type,this.width,this.height]);
      return 'data:'+type+';base64,'+(this.width>1536?'a'.repeat(6000000):'ok');
    }})};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/library.js'),'utf8'),ctx);
  assert.equal(await ctx.tagImage({}),'data:image/png;base64,ok');
  assert.equal(white,0);
  assert.equal(await ctx.previewImage({}),'data:image/jpeg;base64,ok');
  assert.equal(white,1);
  assert.deepEqual(calls,[['image/png',2048,1024],['image/png',1536,768],['image/jpeg',1536,768]]);
  assert.equal(closed,2);
});
const replies=require('../plugins/creative_studio/static/replies.js');
async function skillHarness(){
  const fs=require('node:fs'),vm=require('node:vm');
  const h=await studioHarness({global_skills:[{id:'g',title:'指南',text:'global'}],skill_version:2});
  const {ctx,S}=h;
  vm.runInContext(fs.readFileSync(require.resolve('../web/static/agent-bindings.js'),'utf8'),ctx);
  for(const file of ['skills.js','assistant.js'])
    vm.runInContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/'+file),'utf8'),ctx);
  ctx.assistant=()=>{};ctx.CreativeReplies=replies;
  ctx.setTimeout=(fn,delay)=>{if(delay===320)fn();};
  S.doc.characters=[];S.doc.skills=[{id:'p',title:'指南',text:'A'.repeat(13176)}];
  S.model='local';S.config={models:[{id:S.model}],enabled:true};S.lookup=true;S.craft=false;
  ctx.BridgeSDK.api=async(path,opts)=>{
    const op=path.split('/').at(-1),p=JSON.parse(opts.body);
    if(op==='estimate')return {tokens:123,skills:55,cards:3};
    if(op==='start'){h.payloads.push(p);return {id:'task'};}
    if(op==='poll')return {status:'done',text:h.reply};
    throw Error('unexpected call '+op);
  };
  return h;
}
async function costHarness(){
  const h=await skillHarness(),{ctx,S}=h;
  ctx.assistant=()=>{};ctx.change=()=>{};
  S.config={models:[{id:'m1',model:'demo',url:'http://127.0.0.1:1234/v1',
    effort:'default',template:false,context:8192,keyed:true,input_rate:2,output_rate:8}],
    memory:'',enabled:false,memory_version:0};
  S.model='m1';S.lookup=false;S.craft=false;S.fallback=false;S.side=false;S.preset='通用';
  S.drafts={};S.task=null;S.estimating=false;S.rev=1;
  S.s.chats=[{id:'chat-cost',title:'对话 1',messages:[]}];
  S.chat[S.s.id]='chat-cost';
  return h;
}
function loadStudioLibrary(ctx){
  const fs=require('node:fs'),vm=require('node:vm');
  Object.assign(ctx,{URLSearchParams,AbortController,AbortSignal});
  ctx.document.createElementNS=(_,tag)=>ctx.document.createElement(tag);
  vm.runInContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/library.js'),'utf8'),ctx);
}

async function assetPanel(){
  const sent=[],requests=[];
  const h=await studioHarness({}, {available:()=>true,cursor:()=>null,take:()=>null,
    list:()=>({items:[{name:'Demo',id:'demo'}]}),send:(_,data)=>sent.push(data)});
  const {ctx,S}=h;
  loadStudioLibrary(ctx);
  S.consoleTarget='demo';S.tool='素材';
  const rows=Array.from({length:161},(_,i)=>({id:String(i%80+1),seq:i+1,
    library_id:i<80?'a+b':i<160?'b':'c',library_name:i<80?'甲':i<160?'乙':'丙',
    preview:'marker-'+String(i+1).padStart(3,'0'),text:'正文 '+(i+1)+' & 后半段'}));
  const api=ctx.BridgeSDK.api;
  ctx.BridgeSDK.api=async(path,options)=>{
    const url=new URL(path,'http://localhost'),params=url.searchParams;
    const name=url.pathname.split('/').at(-1);
    if(!['libraries','entries','entry','styles','presets'].includes(name))return api(path,options);
    const request={name,...Object.fromEntries(params),signal:options.signal};
    requests.push(request);
    const override=h.intercept?.(request);
    if(override)return override;
    if(name==='libraries')return {libraries:['a+b','b','c'].map(id=>({id}))};
    if(name==='styles')return {items:[{title:'云',file:'cloud.md',positive:'mist'}]};
    if(name==='presets')return {items:[{name:request.type+' 本地'}]};
    if(name==='entry')return rows.find(r=>r.library_id===request.library&&r.id===request.id);
    const matches=rows.filter(r=>[r.text,r.preview].join(' ').includes(request.q||''));
    const start=Number(request.cursor||0),end=start+Number(request.limit);
    return {items:matches.slice(start,end).map(({text,...rest})=>rest),total:matches.length,
      next_cursor:end<matches.length?end:null};
  };
  const nodes=node=>[node,...(node.children||[]).flatMap(nodes)];
  const panel=()=>h.get('library').children.find(n=>n.className==='unified');
  const find=(label,root=panel())=>nodes(root).find(n=>n.tag==='button'&&n.title===label);
  const entries=()=>nodes(panel()).filter(n=>n.className==='line assetLine');
  const select=value=>{const type=nodes(panel()).find(n=>n.tag==='select');type.value=value;return type.onchange();};
  let timer;
  ctx.setTimeout=(fn,delay)=>{if(delay===250)timer=fn;return fn;};
  ctx.clearTimeout=fn=>{if(timer===fn)timer=null;};
  const search=value=>{
    const input=nodes(panel()).find(n=>n.type==='search');
    input.value=value;
    const result=input.oninput();
    return timer?timer():result;
  };
  ctx.library();await new Promise(setImmediate);
  return Object.assign(h,{requests,sent,panel,find,entries,search,select,
    action:label=>find(label,h.get('body')).onclick(),summary:()=>nodes(panel()).find(n=>n.className==='hint').textContent});
}

test('unified assets search the full extractor text, page by library and retain the chosen row',async()=>{
  const h=await assetPanel();
  const calls=()=>h.requests.filter(x=>x.name==='entries');
  assert.equal(calls().length,1);
  assert.equal(calls()[0].library,'a+b,b,c');
  assert.equal(calls()[0].limit,'80');
  assert.equal(h.entries().length,83);
  for(const q of ['marker-081','marker-161','正文 161 & 后半段']){
    await h.search(q);
    assert.equal(calls().at(-1).q,q);
    assert.deepEqual(h.entries().map(n=>n.title),[q==='marker-081'?q:'marker-161']);
  }
  await h.search('');
  assert.equal(h.entries().length,83);
  assert.equal(calls().at(-1).q,undefined);
  await h.search('marker-');
  const first=h.find('marker-001');
  const active=new Set();
  first.classList.toggle=(key,on)=>on?active.add(key):active.delete(key);
  await first.onclick();h.get('modal').close();
  const more='加载更多抽取器条目';
  const button=h.find(more);
  await Promise.all([button.onclick(),button.onclick()]);
  assert.equal(h.entries().length,160);
  assert.equal(h.find('marker-001'),first);
  assert.ok(active.has('active'));
  assert.match(h.text(h.find('marker-081')),/乙/);
  await h.find(more).onclick();
  assert.deepEqual(calls().slice(-2).map(x=>[x.q,x.cursor]),[['marker-','80'],['marker-','160']]);
  assert.equal(new Set(h.entries().map(n=>n.title)).size,161);
  assert.equal(h.find(more),undefined);
  await h.find('marker-161').onclick();
  assert.ok(!active.has('active'));
  assert.deepEqual(h.requests.filter(r=>r.name==='entry').map(x=>[x.library,x.id]),[['a+b','1'],['c','1']]);
  assert.match(h.text(h.get('body')),/正文 161/);
  assert.equal(h.requests.filter(r=>r.name==='presets').length,2);
  await h.select('提示词预设');await h.search('本地');
  assert.deepEqual(h.entries().map(n=>n.title),['prompt 本地']);
  await h.select('画风档案');await h.search('MIST');
  assert.match(h.entries()[0].title,/cloud.md/);
});

test('unified assets cancel superseded requests and retain a failed page for retry',async()=>{
  const h=await assetPanel();
  let finish;
  h.intercept=r=>r.q==='slow'?new Promise(resolve=>finish=resolve):null;
  const old=h.search('slow'),pending=h.requests.at(-1);
  await h.search('marker-081');
  assert.ok(pending.signal.aborted);
  finish({items:[{name:'stale'}]});await old;
  assert.deepEqual(h.entries().map(n=>n.title),['marker-081']);
  const cancelled=h.search('slow');
  await h.find('取消搜索').onclick();
  finish({items:[{name:'stale'}]});await cancelled;
  assert.match(h.summary(),/已取消/);
  await h.search('');
  h.intercept=r=>r.cursor?Promise.reject(Error('offline')):null;
  await h.find('加载更多抽取器条目').onclick();
  assert.equal(h.entries().length,83);
  assert.match(h.text(h.panel()),/offline/);
  h.intercept=r=>r.cursor?new Promise(resolve=>finish=resolve):null;
  const retry=h.find('重试').onclick(),page=h.requests.at(-1);
  assert.equal(page.cursor,'80');
  await h.find('取消加载').onclick();
  assert.ok(page.signal.aborted);
  finish({items:[{name:'stale'}]});await retry;
  assert.equal(h.entries().length,83);
  const late=h.find('加载更多抽取器条目').onclick();
  assert.equal(h.requests.at(-1).cursor,'80');
  await h.select('LoRA 预设');
  finish({items:[{name:'stale'}]});await late;
  assert.deepEqual(h.entries().map(n=>n.title),['lora 本地']);
  h.intercept=r=>r.name==='entries'?Promise.reject(Error('offline')):null;
  await h.select('');
  assert.match(h.summary(),/1 个来源未加载.*抽取器/);
  assert.equal(h.entries().length,3);
  h.intercept=r=>r.name==='entry'?new Promise(resolve=>finish=resolve):null;
  await h.find('刷新').onclick();
  const detail=h.find('marker-001').onclick(),request=h.requests.at(-1);
  h.S.tool='系列';h.ctx.library();
  assert.ok(request.signal.aborted);
  finish({id:'1',library_id:'a+b',text:'stale'});await detail;
  assert.ok(!h.get('modal').open);
});

test('overlapping pages keep the first occurrence per library and reject misrouted details',async()=>{
  const h=await assetPanel();
  h.intercept=r=>{
    if(r.cursor)return {items:[{id:'1',library_id:'a+b',preview:'again'},{id:'1',library_id:'b',preview:'same id'}]};
    if(r.name==='entry')return {id:'1',library_id:'a+b',text:'wrong'};
  };
  await h.find('加载更多抽取器条目').onclick();
  assert.equal(h.entries().length,84);
  assert.equal(h.find('again'),undefined);
  await h.find('same id').onclick();
  assert.ok(!h.get('modal').open);
  assert.match(h.get('toast').textContent,/条目已变化/);
});

test('unified assets narrow capped archives and send only the selected library entry to each destination',async()=>{
  const h=await assetPanel();
  h.intercept=r=>r.name==='styles'?{items:r.q?[{title:'later',file:'late.md'}]:
    Array.from({length:500},(_,i)=>({title:'风格'+i,file:i+'.md'}))}:null;
  await h.select('画风档案');await h.find('刷新').onclick();
  assert.match(h.summary(),/500.*关键词/);
  await h.search('later');
  assert.equal(h.requests.at(-1).q,'later');
  assert.equal(h.entries().length,1);
  h.intercept=null;
  await h.select('抽取器');
  for(const action of ['追加到正文','设为系列画风','存入本系列笔记','发到工作流']){
    await h.search('marker-081');
    await h.find('marker-081').onclick();
    await h.action(action);
    await new Promise(setImmediate);
  }
  await h.action('预览回填');
  const expected='正文 81 & 后半段';
  assert.equal(h.S.p.sections.at(-1).text,expected);
  assert.equal(h.S.s.style,expected);
  assert.equal(JSON.parse(h.S.s.notes).library_id,'b');
  assert.equal(h.sent[0].positive,expected);
});

test('creative extractor search sends case-insensitive mode on each page',async()=>{
  const h=await assetPanel();
  h.intercept=r=>{
    if(r.name!=='entries'||!r.q)return null;
    return r.cursor==='80'
      ?{items:[{id:'b',library_id:'lib-b',library_name:'乙',seq:2,preview:'Second Case'}],total:2,next_cursor:null}
      :{items:[{id:'a',library_id:'lib-a',library_name:'甲',seq:1,preview:'First Case'}],total:2,next_cursor:'80'};
  };
  await h.search('cAsE');
  let request=h.requests.at(-1);
  assert.deepEqual([request.q,request.ignore_case,request.limit],['cAsE','1','80']);
  assert.deepEqual(h.entries().map(n=>n.title),['First Case']);
  await h.find('加载更多抽取器条目').onclick();
  request=h.requests.at(-1);
  assert.deepEqual([request.q,request.cursor,request.ignore_case],['cAsE','80','1']);
  assert.deepEqual(h.entries().map(n=>n.title),['First Case','Second Case']);
  const entryRequests=h.requests.filter(x=>x.name==='entries').length;
  await h.select('提示词预设');
  await h.search('PROMPT 本地');
  assert.deepEqual(h.entries().map(n=>n.title),['prompt 本地']);
  assert.equal(h.requests.filter(x=>x.name==='entries').length,entryRequests);
});

test('late extractor details never replace another dialog or reopen after it closes',async()=>{
  const h=await assetPanel();
  const pending=[];
  h.intercept=r=>r.name==='entry'?new Promise(resolve=>pending.push({r,resolve})):null;
  let detail=h.find('marker-001').onclick();
  await new Promise(setImmediate);
  h.ctx.dialog('其他弹窗',h.ctx.el('p','','保留这个窗口'));
  pending.shift().resolve({library_id:'a+b',id:'1',text:'迟到正文 A'});
  await detail;
  assert.equal(h.get('caption').textContent,'其他弹窗');
  assert.match(h.text(h.get('body')),/保留这个窗口/);
  assert.doesNotMatch(h.text(h.get('body')),/迟到正文 A/);
  assert.equal(h.get('modal').open,true);
  h.get('modal').close();
  detail=h.find('marker-002').onclick();
  await new Promise(setImmediate);
  h.ctx.dialog('短暂弹窗',h.ctx.el('p','','关闭'));
  h.get('modal').close();
  pending.shift().resolve({library_id:'a+b',id:'2',text:'迟到正文 B'});
  await detail;
  assert.equal(h.get('modal').open,false);
  assert.doesNotMatch(h.text(h.get('body')),/迟到正文 B/);
  detail=h.find('marker-005').onclick();
  await new Promise(setImmediate);
  pending.shift().resolve({library_id:'a+b',id:'5',text:'正常详情 E'});
  await detail;
  assert.equal(h.get('modal').open,true);
  assert.match(h.text(h.get('body')),/正常详情 E/);
  h.get('modal').close();
  const earlier=h.find('marker-003').onclick();
  const later=h.find('marker-004').onclick();
  await new Promise(setImmediate);
  assert.equal(pending.length,2);
  pending[1].resolve({library_id:'a+b',id:'4',text:'稍后点击'});
  await later;
  pending[0].resolve({library_id:'a+b',id:'3',text:'更早点击'});
  await earlier;
  assert.equal(h.get('modal').open,true);
  assert.match(h.text(h.get('body')),/稍后点击/);
  assert.doesNotMatch(h.text(h.get('body')),/更早点击/);
});

test('aborted workflow detail stops before requesting the live draft or opening its picker',async()=>{
  const h=await studioHarness({}, {available:()=>false,cursor:()=>null,take:()=>null,list:()=>[],send:()=>{}});
  const api=h.ctx.BridgeSDK.api;
  let finishCatalog;
  h.ctx.BridgeSDK.api=async(path,...args)=>{
    if(path==='/api/workflows')return new Promise(resolve=>finishCatalog=resolve);
    return api(path,...args);
  };
  const first=new AbortController();
  const pending=h.ctx.workflowPicker(null,first.signal);
  first.abort();
  finishCatalog({workflows:[{id:'wf',name:'工作流'}]});
  await pending;
  assert.ok(!h.get('modal').open);
  let finishCurrent,catalogCalls=0;
  h.ctx.BridgeSDK.api=async path=>{
    assert.equal(path,'/api/workflows');
    catalogCalls++;
    return {workflows:[{id:'wf',name:'工作流'}]};
  };
  h.ctx.BridgeSDK.BridgeChannel.prototype.request=async action=>{
    assert.equal(action,'creative.current');
    return new Promise(resolve=>finishCurrent=resolve);
  };
  const second=new AbortController();
  const late=h.ctx.workflowPicker(null,second.signal);
  await new Promise(setImmediate);
  assert.equal(typeof finishCurrent,'function');
  second.abort();
  finishCurrent({workflow:'wf'});
  await late;
  assert.equal(catalogCalls,1);
  assert.ok(!h.get('modal').open);
});

test('material paging binds the search to its scope and rejects a different recipe revision or archive',async()=>{
  const {ctx}=await studioHarness();loadStudioLibrary(ctx);
  const calls=[];
  const ref={scope:'local',recipe_id:'left',version:'historical'};
  const groups=[{stage:'k2',active:false,loras:[{name:'ink',model_weight:.8,clip_weight:.3,active:true}]},
    {stage:'moss',loras:[{name:'ink',version:'b',active:false}]}];
  const item={...ref,snapshot:{groups,model:'base',model_version:'v2'}};
  let response={items:[item],scope:ref.scope,revision:7,counts:{recipe:26},next_cursor:'a+b/='};
  ctx.BridgeSDK.api=async url=>{calls.push(new URL(url,'https://example.invalid').searchParams);return response;};
  const first=await ctx.materialPage('recipe','ink & wash',{});
  response={...response,revision:8};
  await assert.rejects(ctx.materialPage('recipe','ink & wash',first.next),/索引已变化/);
  await assert.rejects(ctx.materialPage('recipe','ink & wash',first.position),/索引已变化/);
  assert.equal(calls[1].get('scope'),'local');assert.equal(calls[1].get('cursor'),'a+b/=');
  assert.deepEqual(JSON.parse(calls[1].get('filters')),{q:'ink & wash'});
  response={scope:'local',revision:7,item};
  assert.equal(await ctx.readRecipe(ref,7),item);
  assert.equal(calls.at(-1).get('version'),'historical');
  for(const bad of [{scope:'other'},{recipe_id:'right'},{version:'head'}]){
    response.item={...item,...bad};await assert.rejects(ctx.readRecipe(ref,7),/配方或来源/);
  }
  const {archive,recipe,positive}=ctx.recipeWorkflow(item,'同名','ink',7);
  assert.deepEqual(structuredClone(recipe),{...ref,revision:7});
  assert.equal(positive,'ink');
  assert.deepEqual(archive.archive_groups,groups);assert.equal(archive.archive_version,ref.version);
  assert.equal(archive.model_version,'v2');assert.equal(archive.scope,undefined);
  const old={library_id:'one',path:'a/twin.md',file:'twin.md',archive_version:'1'};
  response={items:[{...old,library_id:'two'},{...old,archive_version:'2'}]};
  await assert.rejects(ctx.checkArchive(old),/档案已变更/);
});

test('gallery does not downgrade denied reads and uses only exact originals for indexed selections',async()=>{
  const {ctx}=await studioHarness();loadStudioLibrary(ctx);
  const calls=[];
  ctx.BridgeSDK.api=async path=>{calls.push(path);throw Object.assign(Error('denied'),{status:403});};
  await assert.rejects(ctx.materialPage('gallery','',{}),/denied/);
  assert.deepEqual(calls,['/api/gallery/sources']);
  const one={scope:'left',relative:'twin.png',version:'1:2',kind:'image'};
  const sources=['left','right'].map(scope=>({scope,name:'Twin',available:true}));
  const a=ctx.imageChoice('gallery',one,{sources}),b=ctx.imageChoice('gallery',{...one,scope:'right'},{sources});
  assert.notEqual(a.label,b.label);assert.notEqual(a.thumb,b.thumb);
  const item={scope:'local',kind:'image',resource_id:'a+b',version:'sha',last_status:'offline',id:40};
  const choice=ctx.imageChoice('index',item,{scope:'local'});
  assert.match(choice.label,/原图离线/);assert.match(choice.thumb,/resource_id=a%2Bb&version=sha/);
  assert.throws(()=>ctx.imageChoice('index',item,{scope:'foreign'}),/索引/);
  const reads=[];
  ctx.fetch=async url=>{reads.push(url);return {ok:false,status:404};};
  ctx.BridgeSDK.api=async()=>({...item,version:'different'});
  await assert.rejects(ctx.originalImage(choice),/版本已变化/);
  ctx.BridgeSDK.api=async()=>({...item,variants:[{role:'preview',mime:'image/webp'}]});
  await assert.rejects(ctx.originalImage(choice),/原图离线/);assert.equal(reads.length,0);
  ctx.BridgeSDK.api=async()=>({...item,variants:[{role:'original',mime:'image/png'}]});
  await assert.rejects(ctx.originalImage(choice),/原图离线/);
  assert.deepEqual(reads,['/api/intake/assets/original?scope=local&resource_id=a%2Bb&version=sha']);
});

test('legacy image hosts page by offset and recheck the selected output before reading',async()=>{
  const {ctx}=await studioHarness();loadStudioLibrary(ctx);
  const row={scope:'main',relative:'old.png',mtime:1,size:100};
  const calls=[];
  ctx.BridgeSDK.api=async path=>{
    if(path==='/api/gallery/sources')throw Object.assign(Error('no route'),{status:404});
    calls.push(path);return {scope:'main',items:[{...row}],count:2};
  };
  const first=await ctx.materialPage('gallery','old',{});
  const last=await ctx.materialPage('gallery','old',first.next);
  assert.match(calls[1],/offset=1/);assert.equal(last.next,null);
  const choice=ctx.imageChoice('gallery',last.items[0],last);
  row.mtime++;
  await assert.rejects(ctx.originalImage(choice),/文件已变化/);
  assert.match(calls.at(-1),/file=old.png/);
});

test('tag refresh keeps manual edits and ignores results after switching away and back',async()=>{
  const {ctx,S,get,text}=await studioHarness();loadStudioLibrary(ctx);
  S.mode='反推';
  const source=S.image={name:'sample.png',models:['demo'],model:'demo',original:'png',resource:{scope:'a',resource_id:'b'},
    version:'old',metadata:{parameters:'manual'},result:{items:[{name:'sky',score:.6}],model:'demo'}};
  ctx.editor();
  const buttons=()=>get('editor').children.flatMap(n=>n.children||[]).filter(n=>n.tag==='button');
  const redo=()=>buttons().find(n=>text(n)==='重新打标').onclick();
  const requests=[];let finish;
  ctx.BridgeSDK.api=async(path,opts)=>{
    requests.push(JSON.parse(opts.body));return new Promise(done=>finish=done);
  };
  const pending=redo();
  assert.equal(requests[0].refresh,true);assert.deepEqual(requests[0].resource,source.resource);
  assert.equal(requests[0].version,'old');
  const pg=S.p;ctx.newPage();ctx.go(S.s,pg);
  finish({items:[{name:'late',score:1}]});await pending;
  assert.equal(source.result.items[0].name,'sky');assert.equal(source.busy,false);
  const second=redo();finish({items:[]});await second;
  assert.equal(source.result.items.length,0);assert.equal(source.metadata.parameters,'manual');
});

test('explicit vision redo preserves the chat attachment and drops a late result after changing images',async()=>{
  const {ctx,S,payloads}=await skillHarness();S.lookup=false;
  const image=S.image={name:'one.png',image:'jpeg',resource:{scope:'s',relative:'one.png'},version:'v1'};
  const attachment=S.attachment={name:'draft',text:'private draft'};
  const api=ctx.BridgeSDK.api;
  let finish;
  ctx.BridgeSDK.api=(path,opts)=>path.endsWith('/poll')?new Promise(done=>finish=done):api(path,opts);
  const pending=ctx.ask('vision','反推画面',undefined,undefined,false,{refresh:true,image});
  await new Promise(setImmediate);
  const [sent]=payloads;
  assert.equal(sent.refresh,true);assert.equal(sent.image,'jpeg');assert.equal(sent.version,'v1');
  assert.deepEqual(sent.resource,image.resource);assert.doesNotMatch(sent.prompt,/private draft/);
  S.image={name:'two.png'};finish({status:'done',text:'late'});await pending;
  assert.equal(S.attachment,attachment);assert.equal(ctx.conversation().messages.length,1);
  assert.equal(S.task,null);
});

test('translation refresh requires review and discards replies for edited or locked sections',async()=>{
  const h=await skillHarness(),{ctx,S,payloads}=h;S.lookup=false;
  const x=S.p.sections[0],selection={selectionStart:0,selectionEnd:3};
  x.translation='approved';h.reply='new';
  await ctx.assistSection(x,selection,true,true);
  assert.equal(payloads[0].refresh,true);assert.equal(x.translation,'approved');
  assert.equal(S.p.pending[0].text,'new');assert.equal(x.text,'sky');
  const api=ctx.BridgeSDK.api;
  ctx.BridgeSDK.api=(path,opts)=>{
    if(path.endsWith('/poll'))x.text='new draft';
    return api(path,opts);
  };
  await ctx.assistSection(x,selection,true);
  assert.equal('refresh' in payloads[1],false);assert.equal(S.p.pending.length,1);
  x.locked=true;await ctx.assistSection(x,selection,true,true);
  assert.equal(payloads.length,2);assert.equal(x.text,'new draft');
});

test('side chat keeps history, drafts, attachments and edits separate until explicit carry',async()=>{
  const h=await skillHarness(),{S,ctx}=h;
  S.s.chats.push({id:'main',messages:[{role:'user',content:'private'}]});
  S.attachment={name:'main',text:'private'};S.drafts.main='原稿';
  S.doc.skills.push({id:'a',title:'照明',mode:'auto',triggers:'夜景，sky',text:'lighting'},
    {id:'b',title:'停用',mode:'off',text:'off'});
  const original=JSON.stringify(S.doc);
  h.reply='<draft>[{"index":0,"text":"edit"}]</draft>';
  ctx.switchChat();await ctx.ask('chat','@指南 SKY @停用');
  const req=h.payloads[0];
  assert.deepEqual(req.skills,['project:p','project:a']);assert.deepEqual(req.history,[]);
  assert.equal(req.prompt,'@指南 SKY @停用');assert.ok(req.instruction.length<12000);
  assert.equal(req.lookup,false);assert.equal(req.include_memory,false);
  assert.equal(S.drafts.main,'原稿');assert.equal(S.sideChat.messages.length,2);
  ctx.switchChat(h.reply);
  assert.equal(S.drafts.main,'原稿\n'+h.reply);assert.equal(S.attachment.name,'main');
  assert.equal(JSON.stringify(S.doc),original);assert.equal(h.payloads.length,1);
});
test('skill draft uses only checked messages, previews before saving, and preserves unexpected output',async()=>{
  const h=await skillHarness(),{S,ctx,get}=h;
  S.fantasy=S.craft=true;S.attachment={name:'ignored',text:'private'};
  const messages=['ignored','private','selected'].map(content=>({content,role:'user'}));
  ctx.skillFromChat({messages});
  const [rows,buttons]=get('body').children;
  const toggle=rows.children[1].children[0].children[0];
  toggle.checked=false;await toggle.onchange();
  const draft={title:'名称',description:'适用',text:'正文'};
  h.reply=JSON.stringify({...draft,mode:'auto'});ctx.editSkill=item=>h.draft=JSON.parse(JSON.stringify(item));
  await buttons.children[1].onclick();
  const req=h.payloads[0];
  assert.equal(req.prompt,'我：selected');assert.deepEqual(req.history,[]);assert.deepEqual(req.skills,[]);
  assert.equal(req.include_memory,false);assert.equal(req.craft,false);assert.equal(req.lookup,false);
  assert.deepEqual(h.draft,draft);assert.equal(S.doc.skills.length,1);
  h.reply='plain text';await ctx.ask('skill','selected');assert.deepEqual(h.draft,{text:h.reply});
});
test('failed skill replacement preserves the original and allows retry or save as',async()=>{
  const {S,ctx,get}=await skillHarness();
  ctx.editSkill({title:'指南',text:'new'});
  const save=get('body').children.at(-1).children[0];
  await save.onclick();assert.equal(S.doc.skills[0].text.length,13176);assert.equal(save.disabled,false);
  ctx.BridgeSDK.api=async()=>({rev:S.rev+1});await save.onclick();
  assert.equal(S.doc.skills[0].id,'p');assert.equal(S.doc.skills[0].text,'new');
  ctx.confirm=()=>false;ctx.prompt=()=>'another';ctx.editSkill({title:'指南',text:'copy'});
  await get('body').children.at(-1).children[0].onclick();
  assert.equal(S.doc.skills.length,2);assert.equal(S.doc.skills[1].title,'another');
});
test('failed first send retains the main draft, its attachment and the temporary conversation',async()=>{
  const {S,ctx}=await skillHarness();
  S.lookup=false;S.drafts[S.s.id]='idea';S.attachment={name:'draft',text:'notes'};
  ctx.switchChat();S.sideChat.messages.push({role:'assistant',content:'carry'});ctx.switchChat('carry');
  const api=ctx.BridgeSDK.api;
  ctx.BridgeSDK.api=async(path,opts)=>{
    if(path.endsWith('/start'))throw Error('offline');
    return api(path,opts);
  };
  await ctx.ask('chat',S.drafts[S.s.id]);
  assert.equal(S.drafts[ctx.conversation().id],'idea\ncarry');assert.equal(S.attachment.name,'draft');
  ctx.switchChat();assert.equal(ctx.conversation().messages[0].content,'carry');
});
test('cross-panel drafts preview text only and preserve private attachments and locked sections',async()=>{
  const {ctx,S,get,button,payloads}=await skillHarness();
  const items=[{title:'Sample',text:'blue sky',reference:{url:'private'}}];
  S.p.sections[0].locked=true;
  S.drafts[S.s.id]='old';S.attachment={name:'notes',text:'private notes'};
  ctx.matchMedia=()=>({matches:false});get('assistant').querySelector=()=>null;
  await ctx.window.receivePanelData({target:'ai',items});
  assert.equal(S.drafts[S.s.id],'old');
  await button('body','追加到 AI 输入框').onclick();
  assert.equal(S.drafts[S.s.id],'old\nblue sky');
  assert.equal(S.attachment.name,'notes');
  await ctx.window.receivePanelData({target:'prompt',items});
  assert.equal(S.p.sections.length,3);
  await button('body','追加到正文').onclick();
  assert.equal(S.p.sections[0].text,'sky');assert.equal(S.p.sections.at(-1).text,'blue sky');
  assert.equal(S.p.sections.at(-1).title,'Sample');assert.deepEqual(payloads,[]);
});
test('the page and AI send distinct drafts to the test center after saving',async()=>{
  const deliveries=[];
  let loads=0;
  const host={agentBridgePanels:{list(){loads++;return [{id:'extractor'}];}},
    TestCenter:{open(data){deliveries.push(JSON.parse(JSON.stringify(data)));return true;}}};
  const {ctx,S,button,calls}=await studioHarness({},null,host);
  S.p.negative='noise';ctx.change();
  await button('actions','发到测试中心').onclick();
  assert.equal(calls.at(-1),'save');
  await ctx.testButton('idea').onclick();
  assert.deepEqual(deliveries,[{positive:'sky',negative:'noise'},{positive:'idea'}]);
  assert.equal(loads,1);
});
test('layout requests keep local metadata out and malformed replies preserve the reviewed canvas',async()=>{
  const h=await skillHarness(),{ctx,S,payloads}=h;
  S.lookup=false;
  const locked={...m.rect(),locked:true,text:'fixed',reference:'private'};
  const layer={...m.rect(),text:'sky'};
  S.p.boxes=[locked,layer];
  h.reply=JSON.stringify([{text:'fixed',x:0,y:0,w:1,h:1},{x:'missing'}]);
  await ctx.ask('layout','arrange');
  assert.deepEqual(S.p.boxes,[locked,layer]);
  assert.doesNotMatch(payloads[0].prompt,/private/);
  assert.match(payloads[0].prompt,/fixed/);
  h.reply=JSON.stringify([{text:'ignored',x:0,y:0,w:1,h:1},{text:'blue',x:.1,y:.1,w:.3,h:.4}]);
  await ctx.ask('layout','arrange');
  assert.equal(S.p.boxes[0],locked);assert.equal(S.p.boxes[1].text,'blue');
});
test('experimental text assistance confirms the destination, stops a running turn and never picks a fallback Agent',async()=>{
  const {ctx,S,payloads}=await skillHarness();
  const agent={id:'text',agent:'codex',model:'Codex'},endpoint={id:'vision',model:'test',url:'http://localhost:8123/v1'};
  const {ask}=ctx.window.BridgeAgentBindings;
  const calls=[];
  let allow=false,active=true;
  ctx.confirm=message=>{assert.match(message,/本机 Agent/);assert.match(message,/selected/);return allow;};
  ctx.setTimeout=fn=>fn();
  const post=async(route,body)=>{
    calls.push([route,body]);
    return route.endsWith('/start')?{id:'task'}:{status:'running'};
  };
  const options={model:agent,instruction:'summarize',prompt:'selected',active:()=>active,onProgress(){active=false;}};
  assert.equal(await ask(post,options),null);assert.equal(calls.length,0);
  allow=true;
  assert.equal(await ask(post,options),null);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0][1])),{models:['text'],confirm:true,craft:false,include_memory:false,
    instruction:'summarize',prompt:'selected'});
  assert.equal(calls.at(-1)[1].stop,true);
  ctx.confirm=()=>true;ctx.setTimeout=(fn,delay)=>{if(delay===320)fn();};
  S.lookup=false;S.fallback=true;S.config.models=[agent,endpoint];S.model=agent.id;
  S.attachment={name:'image',image:'sample'};
  await ctx.ask('chat','question');assert.equal(payloads.length,0);
  S.attachment=null;
  await ctx.ask('chat','question');assert.deepEqual(payloads[0].models,[agent.id]);
  S.model=endpoint.id;await ctx.ask('chat','question');assert.deepEqual(payloads[1].models,[endpoint.id]);
});
test('visual iteration accepts a test center draft and excludes text-only Agents before granting',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  const {get}=await studioHarness();
  const ctx=vm.createContext({window:{},document:{getElementById:get,createElement:get},structuredClone});
  vm.runInContext(fs.readFileSync(require.resolve('../web/static/agent-bindings.js'),'utf8'),ctx);
  const calls=[],draft={workflow:'trial',params:{steps:12},positive:'selected',negative:'',aim:'lighting'};
  const model={id:'vision',model:'test',url:'http://localhost:8123/v1'};
  const models=[{id:'text',agent:'dsh',model:'DSH'},model];
  const preview={workflow:'trial',target:['local'],version:'version',seeds:[{node:'1',value:'42'}],
    models:[],images:[],fields:[{key:'1.steps',value:12,label:'steps'}],fingerprint:'test'};
  let session={};
  ctx.URL=URL;ctx.Option=class{constructor(text,value){Object.assign(this,{text,value});}};
  const ui=name=>get('session'+name);
  ctx.api=async(path,opts)=>{
    const body=JSON.parse(opts.body);calls.push([path,body]);
    if(path.endsWith('/settings')){assert.deepEqual(body,{models_only:true});return {models};}
    if(body.op==='current')return session;
    if(body.op==='preview')return preview;
    if(body.op==='grant')return session={...preview,session:'trial',limit:1,rows:[]};
    if(body.op==='submit'){
      session.rows.push({status:'queued',prompt_id:'job',values:{'1.steps':12}});
      return session.rows[0];
    }
    if(body.op==='image')return {status:'ready',jpeg:'output'};
    if(path.endsWith('/start'))return {id:'score'};
    if(path.endsWith('/poll'))return {status:'done',text:JSON.stringify({score:90,note:'matched'})};
    if(body.op==='rate')return session={...session,finished:true,best:1};
    throw Error('unexpected call');
  };
  vm.runInContext(fs.readFileSync(require.resolve('../web/static/studio-session.js'),'utf8'),ctx);
  const file=new File(['mock'],'reference.png',{type:'image/png'});
  ctx.DataTransfer=class{files=[];items={add:file=>this.files.push(file)};};
  await ctx.window.BridgeStudioSession.open({...draft,file});
  assert.equal(ui('Ref').files[0],file);assert.equal(get('img').alt,file.name);
  assert.deepEqual(ui('Model').children.map(m=>m.value),['vision']);
  assert.equal(ui('Aim').value,'lighting');assert.match(ui('Scope').textContent,/trial/);
  const {aim,...data}=draft;
  assert.deepEqual(calls.find(([,b])=>b.op==='preview')[1],{op:'preview',...data});
  assert.equal(calls.length,3);
  ui('Model').value='vision';
  ui('Fields').querySelectorAll=()=>[{value:'1.steps'}];
  ctx.confirm=()=>false;await ui('Apply').onclick();assert.equal(calls.length,3);
  models.pop();await ui('Refresh').onclick();assert.equal(ui('Model').children[0].value,'');
  assert.match(ui('Model').children[0].text,/视觉模型/);
  ctx.confirm=()=>true;await ui('Apply').onclick();assert.equal(calls.length,6);
  assert.match(ui('Status').textContent,/视觉模型/);
  models.push(model);await ui('Refresh').onclick();
  ui('Model').value=model.id;ui('Limit').value='1';ui('Goal').value='80';
  ctx.setTimeout=fn=>fn();ctx.Image=class{width=320;height=320;async decode(){}};
  ctx.createImageBitmap=async()=>({width:64,height:128,close(){}});
  get('canvas').getContext=()=>({clearRect(){},drawImage(){}});
  get('canvas').toDataURL=()=>'data:image/jpeg;base64,thumbnail';
  await ui('Apply').onclick();await new Promise(setImmediate);
  assert.equal(session.finished,true,ui('Status').textContent);
  assert.equal(calls.find(([,b])=>b.op==='grant')[1].negative,'');
  const score=calls.find(([path])=>path.endsWith('/start'))[1];
  assert.deepEqual(score.models,['vision']);assert.equal(score.include_memory,false);
  assert.deepEqual(JSON.parse(score.prompt),{aim:'lighting',fields:preview.fields,scores:[null]});
  assert.deepEqual(calls.find(([,b])=>b.op==='rate')[1],{op:'rate',session:'trial',round:1,score:90,note:'matched'});
  assert.equal(calls.filter(([,b])=>b.op==='submit').length,1);
  get('img').remove=()=>{};
  ui('Dialog').close();ui('Dialog').onclose();
});
test('JSON draft parser respects quotes, escaped strings and markdown wrappers',()=>{
  const rows=[{index:0,text:'sky "}" [rain]'}];
  const raw='以下是改稿\n\x60\x60\x60json\n'+JSON.stringify(rows)+'\n\x60\x60\x60\n结束';
  assert.deepEqual(replies.json(raw),rows);
  assert.deepEqual(replies.json('<draft>'+raw+'</draft>'),rows);
  assert.deepEqual(replies.json('前言 [注] '+JSON.stringify(rows)+' 后记'),rows);
  for(const bad of ['plain','<draft>[1]', '[1,2'])assert.throws(()=>replies.json(bad));
});
test('section review filters locked and unselected changes',()=>{
  const base=[{id:'a',locked:true},{id:'b'},{id:'c'}];
  const raw=JSON.stringify({edits:base.map((x,index)=>({index,text:x.id}))});
  assert.deepEqual(replies.edits(raw,base,['a','c']),[{x:base[2],text:'c'}]);
  assert.throws(()=>replies.edits('[{"index":3,"text":"bad"}]',base));
});
test('last complete options only, bounded choices and groups',()=>{
  const parse=replies.options;
  assert.equal(parse('前言<options>海边'),null);
  assert.equal(parse('<options>a</options><options multi>b'),null);
  const items=Array.from({length:30},(_,i)=>'- 镜头'+i).join('\n');
  const single=parse('选一个<options>'+items+'</options>尾声');
  assert.equal(single.prose,'选一个尾声');
  assert.equal(single.groups[0].items.length,7);
  assert.equal(single.groups[0].items.at(-1),'让 AI 决定');
  assert.equal(parse('<options>1. 你定</options>').groups[0].items.length,1);
  assert.equal(parse('<options multi>'+items+'</options>').groups[0].items.length,12);
  assert.equal(parse('<options sections>fake</options>').mode,'sections');
  const form=parse('<options form>\n'+('# 光影\n'+items+'\n').repeat(10)+'</options>');
  assert.equal(form.groups.length,6);
  assert.equal(form.groups[0].items.length,5);
});
test('character aliases match whole English words and at most three cards',()=>{
  const actors=[{title:'Ann'},{title:'Emma',alias:'艾玛，Emilia'},{title:'星空'},{title:'旅人'},{title:'万物'}];
  assert.deepEqual(replies.actors(actors,'annual 艾玛 星空 旅人 万物'),actors.slice(1,4));
  assert.deepEqual(replies.actors(actors,'EMILIA'),[actors[1]]);
});

function previewHarness(){
  const fs=require('node:fs'),vm=require('node:vm'),buttons={},calls=[],added=[];
  const modal={open:false,close(){this.open=false;}};
  const ctx={S:{p:{sections:[]}},modal,window:{addEventListener(){},BridgeHelp:{button:()=>({dataset:{}})}},
    BridgeSDK:{api:async(path,options)=>{
      calls.push([path,JSON.parse(options.body)]);
      if(path.endsWith('/sources'))return ctx.catalog||{pools:[{id:'local',label:'Local'}]};
      return ctx.reply();
    }},
    btn:(label,click)=>buttons[label]={click,isConnected:true},hint:()=>({setAttribute(){}}),
    area:()=>({}),row:(...items)=>items,select:(opts,value,change)=>({value,change}),
    field:(value,title,change)=>({value,change}),
    dialog:(title,[source,info],seed,actions,status,text)=>{
      modal.open=true;Object.assign(ctx,{source,info,seed,status,text});
    },addText:t=>added.push(t)};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/library.js'),'utf8'),ctx);
  return {ctx,buttons,calls,added};
}

test('preview is opt-in and appends only the confirmed draw',async()=>{
  const {ctx,buttons,calls,added}=previewHarness();
  await ctx.promptPreview();
  const draw=buttons['抽取预览'],insert=buttons['追加到本页'];
  assert.equal(calls.length,1);
  ctx.reply=()=>({text:'sky',source:'pool',seed:0});
  ctx.seed.value='0';
  await draw.click();
  assert.deepEqual(calls[1],['/api/prompt/v1/preview',{source:'pool',pool:'local',seed:0}]);
  assert.equal(ctx.text.value,'sky');
  assert.deepEqual(added,[]);
  ctx.source.value='wardrobe';ctx.source.change();
  assert.equal(insert.disabled,true);
  assert.equal(ctx.text.value,'');
  ctx.reply=()=>({text:'forest',source:'wardrobe',seed:0});
  await draw.click();
  assert.deepEqual(calls[2][1],{source:'wardrobe',seed:0});
  insert.click();insert.click();
  assert.deepEqual(added,['forest']);
});

test('creative preview draws starred prompts without submitting or using a stale seed',async()=>{
  const {ctx,buttons,calls,added}=previewHarness();
  ctx.window.parent={agentBridgePanels:{list:()=>[{id:'intake'}]}};
  await ctx.promptPreview();
  ctx.seed.value='42';
  ctx.source.value='favorites';ctx.source.change();
  assert.equal(ctx.seed.hidden,true);
  ctx.reply=()=>({items:[{p:'lake',n:'mist',label:'sample'}]});
  await buttons['抽取预览'].click();
  assert.deepEqual(calls[1],['/api/intake/prompts/cards',{random:true,favorite:true}]);
  assert.deepEqual(added,[]);
  buttons['追加到本页'].click();
  assert.deepEqual(added,['lake']);
});

test('preview rejects unsafe seeds, recovers on error and ignores late replies',async()=>{
  const {ctx,buttons,calls,added}=previewHarness();
  await ctx.promptPreview();
  const draw=buttons['抽取预览'],insert=buttons['追加到本页'];
  ctx.seed.value='9007199254740992';
  await draw.click();
  assert.equal(calls.length,1);
  ctx.seed.value='';
  ctx.reply=()=>{throw Error('offline');};
  await draw.click();
  assert.equal(ctx.status.textContent,'offline');
  assert.equal(draw.disabled,false);
  let finish;
  ctx.reply=()=>new Promise(resolve=>finish=resolve);
  const pending=draw.click();
  ctx.S.p={sections:[]};
  finish({text:'late'});
  await pending;
  assert.equal(insert.disabled,true);
  insert.click();
  assert.deepEqual(added,[]);
});

test('creative preview uses declared single-draw sources without an installed wardrobe',async()=>{
  const {ctx,buttons,calls,added}=previewHarness();
  ctx.catalog={pools:[],sources:[{id:'index',capabilities:{single:false}},
    {id:'native',label:'原生搭配',hint:'本机',capabilities:{single:true}}]};
  await ctx.promptPreview();
  assert.equal(ctx.source.value,'native');
  assert.match(ctx.info.dataset.help,/本机/);
  ctx.reply=()=>({source:'native',seed:1,text:'a traveler'});
  await buttons['抽取预览'].click();
  assert.deepEqual(calls[1][1],{source:'native'});
  buttons['追加到本页'].click();
  assert.deepEqual(added,['a traveler']);
});

test('effort saves are serialized across models and failed writes retain the last saved value',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  const calls=[],notices=[],S={config:{models:[{id:'a',effort:'default'},{id:'b',effort:'off'}]}};
  let finish;
  const ctx={S,notify:t=>notices.push(t),api:async(op,{tune,effort})=>{
    calls.push([op,tune,effort]);
    if(calls.length===1)await new Promise(resolve=>finish=resolve);
    if(effort==='low')throw Error('offline');
    return {models:S.config.models.map(m=>m.id===tune?{...m,effort}:m)};
  }};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/assistant.js'),'utf8'),ctx);
  ctx.saveEffort('a','high');await Promise.resolve();
  ctx.saveEffort('a','medium');ctx.saveEffort('b','xhigh');
  const last=ctx.saveEffort('a','default');finish();await last;
  assert.deepEqual(calls,[['configure','a','high'],['configure','b','xhigh'],['configure','a','default']]);
  await ctx.saveEffort('b','low');
  assert.deepEqual(S.config.models.map(m=>m.effort),['default','xhigh']);
  assert.match(notices[0],/未保存/);
});
test('assistant traces separate provider, estimated and unknown costs',()=>{
  const fs=require('node:fs'),vm=require('node:vm'),ctx={};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/assistant.js'),'utf8'),ctx);
  const summary={},pre={},container={hidden:true,querySelector:s=>s==='summary'?summary:pre};
  ctx.updateTrace(container,{cost:{calls:2,currency:'CNY',provider_cost:0.3,
    estimated_cost:0.2,unknown_calls:1}});
  assert.equal(container.hidden,false);
  assert.match(summary.textContent,/费用/);
  assert.match(pre.textContent,/供应商实付 CNY 0\.3/);
  assert.match(pre.textContent,/用量推算 CNY 0\.2/);
  assert.match(pre.textContent,/费用未知 1 次/);
  ctx.updateTrace(container,{costError:'费用记录未能保存，请检查本地数据库'});
  assert.equal(container.hidden,false);
  assert.match(summary.textContent,/费用/);
  assert.match(pre.textContent,/费用记录未能保存/);
});
test('assistant handles legacy and full cost estimates and exposes fee controls safely',async()=>{
  const h=await costHarness(),{ctx,S}=h;
  const walk=root=>[root,...(root?.children||[]).flatMap(x=>typeof x==='object'?walk(x):[])];
  const noNull=root=>walk(root).forEach(node=>assert.ok(node!=null));
  const bodyNodes=()=>walk(h.get('body'));
  const by=(predicate,root=h.get('body'))=>walk(root).find(predicate);
  const apiOps=[];
  let estimateResponse={tokens:123,skills:55,cards:3};
  ctx.BridgeSDK.api=async(path,opts)=>{
    const op=path.split('/').at(-1);apiOps.push(op);
    if(op==='estimate')return structuredClone(estimateResponse);
    throw Error('unexpected call '+op);
  };

  await ctx.ask('chat','legacy estimate',undefined,undefined,true);
  noNull(h.get('body'));
  let dialogText=h.text(h.get('body'));
  assert.match(dialogText,/首轮文本约 123 token/);
  assert.doesNotMatch(dialogText,/首轮输入费用|undefined|NaN/);
  assert.equal(S.task,null);

  const budget={currency:'CNY',budget:20,calls:1,provider_calls:0,estimated_calls:1,
    unknown_calls:1,provider_cost:0,estimated_cost:0.25,known_cost:0.25,remaining:19.75,
    over_budget:0,reached:false,warning:'已达或超过预算：已知累计 CNY 0.25，预算 CNY 20',
    unknown_note:'1 次调用费用未知，未计入累计。',projected_cost:0.252,projected_reached:false,
    projected_warning:null};
  const taskCost={currency:'CNY',budget:null,calls:1,provider_calls:0,estimated_calls:1,
    unknown_calls:0,provider_cost:0,estimated_cost:0.002,known_cost:0.002,remaining:null,
    over_budget:null,reached:false,warning:null,unknown_note:null,input_tokens:1000,output_tokens:0};
  estimateResponse={tokens:1000,skills:0,cards:0,cost:{currency:'CNY',input_tokens:1000,
    input_rate:2,output_rate:8,estimated:0.002,status:'partial',output_unknown:true,
    unknown:['仅估算首轮输入，输出、图片和后续查询未计入'],budget}};
  await ctx.ask('chat','full estimate',undefined,undefined,true);
  noNull(h.get('body'));
  dialogText=h.text(h.get('body'));
  assert.match(dialogText,/首轮输入约 CNY 0\.002（1000 token，按 CNY 2\/百万）/);
  assert.match(dialogText,/费用未知项：仅估算首轮输入，输出、图片和后续查询未计入/);
  assert.match(dialogText,/累计已知 CNY 0\.25/);
  assert.match(dialogText,/费用未知 1 次/);
  assert.match(dialogText,/⚠ 已达或超过预算/);
  assert.equal(h.get('caption').textContent,'上下文用量 · demo');

  let confirmation='',startPayload=null,polls=0;
  ctx.confirm=value=>{confirmation=value;return true;};
  ctx.BridgeSDK.api=async(path,opts)=>{
    const op=path.split('/').at(-1),payload=JSON.parse(opts.body);apiOps.push(op);
    if(op==='estimate')return structuredClone(estimateResponse);
    if(op==='start'){startPayload=payload;return {id:'cost-task'};}
    if(op==='poll'){
      polls++;
      return {status:'done',text:'plain answer',model:'demo',rounds:1,thinking:'',lookups:[],
        refs:[],note:'',error:'',cost_error:'',calls:[],cost:taskCost,billing:budget};
    }
    throw Error('unexpected call '+op);
  };
  await ctx.ask('chat','send with cost preview');
  assert.match(confirmation,/首轮输入约 CNY 0\.002/);
  assert.match(confirmation,/累计已知 CNY 0\.25/);
  assert.match(confirmation,/⚠ 已达或超过预算/);
  assert.doesNotMatch(confirmation,/undefined|NaN/);
  assert.equal(startPayload.confirm,true);
  assert.deepEqual(startPayload.models,['m1']);
  assert.equal(polls,1);
  assert.match(S.s.chats[0].messages.at(-1).content,/plain answer/);
  assert.equal(S.task,null);

  const configCalls=[];
  S.config={models:[{id:'m1',model:'demo',url:'http://127.0.0.1:1234/v1',
    effort:'default',template:false,context:8192,keyed:true,input_rate:2,output_rate:8}],
    memory:'',enabled:false,memory_version:0,
    billing:{currency:'CNY',budget:20,calls:1,provider_cost:0,estimated_cost:0.25,
      unknown_calls:1,known_cost:0.25,remaining:19.75,over_budget:0,reached:false,
      warning:'已达或超过预算：已知累计 CNY 0.25，预算 CNY 20',
      unknown_note:'1 次调用费用未知，未计入累计。',
      recent:[{model:'demo',turn:1,fallback:false,cost_source:'estimated',usage_source:'provider',
        estimated_cost:0.25,currency:'CNY',input_tokens:1000,output_tokens:0}]}};
  ctx.BridgeSDK.api=async(path,opts)=>{
    const op=path.split('/').at(-1),payload=opts?.body?JSON.parse(opts.body):{};
    if(op==='configure'){
      configCalls.push(payload);
      if(payload.tune){
        Object.assign(S.config.models.find(item=>item.id===payload.tune),
          {input_rate:payload.input_rate,output_rate:payload.output_rate});
      }
      if(payload.billing)S.config.billing={...S.config.billing,...payload.billing};
      return structuredClone(S.config);
    }
    if(op==='settings')return structuredClone(S.config);
    throw Error('unexpected call '+op);
  };
  await ctx.settingsView();
  await new Promise(setImmediate);
  noNull(h.get('body'));
  let nodes=bodyNodes();
  const rateButton=()=>bodyNodes().find(node=>node.tag==='button'&&
    node.title==='设置输入和输出费率（每百万 token）');
  assert.ok(rateButton());
  assert.match(h.text(rateButton()),/费率 2 \/ 8 CNY/);
  assert.ok(nodes.some(node=>node.tag==='p'&&node.className==='budgetWarning'&&
    /已达或超过预算/.test(h.text(node))));
  assert.ok(nodes.some(node=>node.tag==='p'&&node.className==='billingUnknown'&&
    /1 次调用费用未知/.test(h.text(node))));
  const inputByPlaceholder=text=>bodyNodes().find(node=>node.tag==='input'&&
    node.placeholder===text);
  assert.equal(inputByPlaceholder('预算币种（ISO 三位，如 USD、CNY）').value,'CNY');
  assert.equal(inputByPlaceholder('币种预算（留空不设上限）').value,20);

  ctx.prompt=(()=>{const answers=['3','7'];return ()=>answers.shift();})();
  await rateButton().onclick();
  await new Promise(setImmediate);
  assert.deepEqual(configCalls.at(-1),{tune:'m1',input_rate:3,output_rate:7});
  noNull(h.get('body'));
  assert.match(h.text(rateButton()),/费率 3 \/ 7 CNY/);

  inputByPlaceholder('预算币种（ISO 三位，如 USD、CNY）').value='usd';
  inputByPlaceholder('币种预算（留空不设上限）').value='25.5';
  const save=bodyNodes().find(node=>node.tag==='button'&&node.title==='保存费用设置');
  assert.ok(save);
  await save.onclick();
  await new Promise(setImmediate);
  assert.deepEqual(configCalls.at(-1),{billing:{currency:'USD',budget:25.5}});
  noNull(h.get('body'));

  inputByPlaceholder('币种预算（留空不设上限）').value='';
  await bodyNodes().find(node=>node.tag==='button'&&node.title==='保存费用设置').onclick();
  await new Promise(setImmediate);
  assert.deepEqual(configCalls.at(-1),{billing:{currency:'USD',budget:null}});
  noNull(h.get('body'));
});

test('workflow chat locks changes while binding and drops a closed turn before its reply',async()=>{
  const vm=require('node:vm'),fs=require('node:fs');
  const nodes=[];
  function el(tag,cls='',text=''){
    const n={tag,className:cls,textContent:text,value:'',isConnected:true,children:[],
      append(...children){this.children.push(...children);},
      replaceChildren(...children){this.children=children;if(tag==='select')this.value=children[0]?.value||'';},
      add(option){this.children.push(option);},focus(){},setAttribute(){},classList:{toggle(){}},
      showModal(){this.open=true;},close(){this.open=false;this.onclose?.();}};
    nodes.push(n);
    return n;
  }
  const modal=el('dialog'),open=el('button');
  const document={createElement:el,getElementById:id=>id==='ac-chat'?open:modal};
  const starts=[],apiModel={id:'api',model:'configured',url:'http://localhost:1234/v1'};
  const bound={id:'bound',model:'Codex',agent:'codex'};
  let models=[apiModel],finishBinding,finishPoll;
  const api=async(path,options)=>{
    const data=JSON.parse(options.body);
    switch(path.split('/').at(-1)){
      case 'settings':return {models};
      case 'agents':return {agents:[{agent:'codex',name:'Codex',stamp:'ok',paths:['codex'],id:models.find(m=>m.agent)?.id}]};
      case 'configure':
        await new Promise(resolve=>finishBinding=resolve);
        models=data.remove?[apiModel]:[apiModel,bound];
        return {models};
      case 'start':starts.push(data);return {id:String(starts.length)};
      case 'poll':
        if(data.stop)return {status:'stopped'};
        return new Promise(resolve=>finishPoll=()=>resolve({status:'done',text:'late reply'}));
      default:throw Error('unexpected '+path);
    }
  };
  const window={BridgeSDK:{api},BridgeHelp:{button:()=>el('button','fieldHelp','?')}};
  const ctx=vm.createContext({window,document,URL,confirm:()=>true,Option:class {
    constructor(label,value){this.value=value;this.label=label;}
  }});
  for(const file of ['../web/static/agent-bindings.js','../plugins/toolflow/static/chat.js']){
    vm.runInContext(fs.readFileSync(require.resolve(file),'utf8'),ctx);
  }
  const button=(name,fn)=>Object.assign(el('button','',name),{onclick:fn});
  const state={id:'a',current:{version:'1'}};
  window.ToolflowChat.connect({state,el,line:()=>el('div'),button,select:()=>el('select'),fold:()=>el('details')});
  const next=()=>new Promise(setImmediate);
  const last=(tag,text)=>nodes.filter(n=>n.tag===tag&&(!text||n.textContent===text)).at(-1);
  open.onclick();await next();
  const panel=nodes.find(n=>n.className.includes('agent-bindings'));
  panel.open=true;panel.ontoggle();await next();
  for(const name of ['绑定','解绑']){
    const pending=last('button',name).onclick();
    const send=last('button','发送');
    assert.ok(send.disabled);
    assert.ok(last('select').disabled);
    last('textarea').value='premature';
    await send.onclick();
    assert.equal(starts.length,0);
    finishBinding();await pending;
    assert.equal(send.disabled,false);
    assert.equal(last('select').value,name==='绑定'?'bound':'api');
  }
  const ask=async text=>{
    last('textarea').value=text;
    const result=last('button','发送').onclick();
    await next();
    return {result};
  };
  const first=await ask('discard');
  const late=finishPoll;
  modal.close();open.onclick();await next();
  last('button','新对话').onclick();
  late();await first.result;
  const second=await ask('new chat');
  assert.equal(starts.at(-1).history.length,0);
  state.current={version:'2'};
  finishPoll();await second.result;
  assert.equal(last('textarea').value,'new chat');
});

const characterNodes=node=>[node,...(node.children||[]).filter(child=>child&&typeof child==='object').flatMap(characterNodes)];
const characterText=node=>typeof node==='string'?node:node.textContent??(node.children||[]).map(characterText).join(' ');
const characterPlain=value=>JSON.parse(JSON.stringify(value));
const characterFind=(root,predicate)=>characterNodes(root).find(predicate);
const characterButton=(root,label)=>characterFind(root,node=>node.tag==='button'&&characterText(node).trim()===label);
const characterTitled=(root,title)=>characterFind(root,node=>node.title===title);

async function characterHarness(seed={}){
  const fs=require('node:fs'),vm=require('node:vm');
  const h=await studioHarness(seed.doc?{doc:structuredClone(seed.doc)}:{}),{ctx,S,get}=h;
  Object.assign(ctx,{URLSearchParams,AbortController,AbortSignal});
  ctx.document.createElementNS=(_,tag)=>ctx.document.createElement(tag);
  const characters=fs.readFileSync(require.resolve('../plugins/creative_studio/static/characters.js'),'utf8');
  const charactersModule=await import('data:text/javascript;base64,'+Buffer.from(characters).toString('base64'));
  assert.equal(typeof charactersModule.mountCharacters,'function');
  const html=fs.readFileSync(require.resolve('../plugins/creative_studio/static/index.html'),'utf8');
  assert.doesNotMatch(html,/characters\.js/);
  const library=fs.readFileSync(require.resolve('../plugins/creative_studio/static/library.js'),'utf8');
  assert.match(library,/await import\('\.\/characters\.js'\)/);
  vm.runInContext(characters.replace(/^export\s+function mountCharacters/m,'function mountCharacters'),ctx);
  h.loads=0;h.loaderError=null;
  ctx.__loadCharacters=async()=>{
    h.loads++;
    if(h.loaderError){const error=h.loaderError;h.loaderError=null;throw error;}
    return {mountCharacters:ctx.mountCharacters};
  };
  vm.runInContext(library.replace("await import('./characters.js')",'await __loadCharacters()'),ctx);
  h.saves=[];h.failNextSave=false;h.toasts=[];h.confirms=[];
  const original=ctx.BridgeSDK.api;
  ctx.BridgeSDK.api=async(path,options)=>{
    if(!path.endsWith('/save'))return original(path,options);
    const payload=JSON.parse(options.body);
    h.saves.push(payload);
    await Promise.resolve();
    if(h.failNextSave){h.failNextSave=false;throw Error('save failed');}
    return {rev:payload.rev+1};
  };
  ctx.confirm=message=>{h.confirms.push(message);return true;};
  S.doc.characters??=[];S.doc.skills??=[];
  if(seed.characters)S.doc.characters=structuredClone(seed.characters);
  if(seed.expressions)S.doc.expressions=structuredClone(seed.expressions);
  const tick=()=>new Promise(setImmediate);
  const lib=()=>get('library'),body=()=>get('body'),modal=()=>get('modal');
  const inputs=()=>characterNodes(body()).filter(node=>node.tag==='input'||node.tag==='textarea');
  const selects=()=>characterNodes(body()).filter(node=>node.tag==='select');
  const field=placeholder=>characterFind(body(),node=>node.placeholder===placeholder);
  const alert=()=>get('dialogAlert').textContent||'';
  const toast=()=>get('toast').textContent;
  const visible=label=>characterButton(lib(),label);
  const titled=title=>characterTitled(lib(),title);
  const inModal=label=>characterButton(body(),label);
  S.tool='角色';
  await ctx.library();
  await tick();
  return Object.assign(h,{ctx,S,get,tick,lib,body,modal,inputs,selects,field,alert,toast,visible,titled,inModal});
}

test('character module loads on demand and expression edits cover overwrite, cancel, delete and undo',async()=>{
  const h=await characterHarness({characters:[{id:'old',title:'旧角色',traits:'银发',clothes:['旧衣']}]});
  assert.equal(h.loads,1);
  assert.equal(Object.hasOwn(h.S.doc,'expressions'),false);
  h.titled('旧角色').onclick();
  assert.equal(h.get('caption').textContent,'旧角色');
  assert.equal(h.selects().length,1);
  h.modal().close();
  const saveCount=label=>h.saves.filter(item=>item.label===label).length;

  h.visible('新建表情').onclick();
  let [name,text]=h.inputs();
  name.value='';text.value='gentle smile';
  await h.inModal('保存').onclick();
  assert.match(h.alert(),/请填写表情名称/);
  assert.equal(Object.hasOwn(h.S.doc,'expressions'),false);

  name.value='微笑';text.value='gentle smile';
  const firstSave=h.inModal('保存');
  await Promise.all([firstSave.onclick(),firstSave.onclick()]);
  await h.tick();
  assert.equal(h.S.doc.expressions.length,1);
  assert.deepEqual(characterPlain(h.S.doc.expressions[0]),{id:h.S.doc.expressions[0].id,title:'微笑',text:'gentle smile'});
  assert.equal(saveCount('新增表情'),1);
  assert.equal(h.modal().open,false);
  const faceId=h.S.doc.expressions[0].id;

  h.visible('新建表情').onclick();
  [name,text]=h.inputs();
  name.value=' 微笑 ';text.value='new smile';
  h.ctx.confirm=message=>{h.confirms.push(message);return false;};
  await h.inModal('保存').onclick();
  assert.equal(h.S.doc.expressions.length,1);
  assert.equal(h.S.doc.expressions[0].text,'gentle smile');
  assert.equal(h.modal().open,true);
  assert.equal(saveCount('更新表情'),0);
  h.ctx.confirm=message=>{h.confirms.push(message);return true;};
  await h.inModal('保存').onclick();
  await h.tick();
  assert.equal(h.S.doc.expressions.length,1);
  assert.equal(h.S.doc.expressions[0].id,faceId);
  assert.equal(h.S.doc.expressions[0].text,'new smile');
  assert.equal(saveCount('更新表情'),1);
  assert.match(h.confirms.at(-1),/覆盖已有表情/);

  await h.visible('撤销更新表情').onclick();
  await h.tick();
  assert.equal(h.S.doc.expressions[0].text,'gentle smile');
  assert.equal(saveCount('撤销更新表情'),1);

  h.titled('编辑表情微笑').onclick();
  [name,text]=h.inputs();
  name.value='不要保存';text.value='discard';
  h.get('close').onclick();
  assert.equal(h.modal().open,false);
  assert.deepEqual(characterPlain(h.S.doc.expressions[0]),{id:faceId,title:'微笑',text:'gentle smile'});

  h.ctx.confirm=message=>{h.confirms.push(message);return false;};
  h.titled('编辑表情微笑').onclick();
  await h.inModal('删除').onclick();
  assert.equal(h.S.doc.expressions.length,1);
  assert.equal(h.modal().open,true);
  h.ctx.confirm=()=>true;
  await h.inModal('删除').onclick();
  await h.tick();
  assert.deepEqual(characterPlain(h.S.doc.expressions),[]);
  await h.visible('撤销删除表情').onclick();
  await h.tick();
  assert.deepEqual(characterPlain(h.S.doc.expressions),[{id:faceId,title:'微笑',text:'gentle smile'}]);
});

test('character variants are editable, preserve fixed traits and apply only selected choices',async()=>{
  const actor={id:'hero',title:'岚',ip:'雾城',traits:'银色长发，绿瞳',clothes:['校服','斗篷'],lora:'',
    variants:{hair:['短发','双马尾'],age:['少女','成年'],accessories:['眼镜'],other:['持剑']}};
  const face={id:'smile',title:'微笑',text:'gentle smile'};
  const h=await characterHarness({characters:[actor],expressions:[face]});

  h.titled('编辑岚').onclick();
  let hair=h.field('发型，每行一项');
  assert.equal(hair.value,'短发\n双马尾');
  hair.value='短发\n\n双马尾\n短发';
  h.get('close').onclick();
  assert.deepEqual(characterPlain(h.S.doc.characters[0].variants.hair),['短发','双马尾']);

  h.titled('编辑岚').onclick();
  h.field('发型，每行一项').value='短发\n\n双马尾\n短发';
  h.field('装饰，每行一项').value='眼镜\n围巾\n眼镜';
  h.failNextSave=true;
  await h.inModal('保存').onclick();
  assert.deepEqual(characterPlain(h.S.doc.characters[0].variants.hair),['短发','双马尾']);
  assert.equal(h.modal().open,true);
  assert.equal(h.inModal('保存').disabled,false);
  h.saves.pop();
  await h.inModal('保存').onclick();
  await h.tick();
  assert.equal(h.modal().open,false);
  assert.equal(h.S.doc.characters[0].traits,'银色长发，绿瞳');
  assert.deepEqual(characterPlain(h.S.doc.characters[0].clothes),['校服','斗篷']);
  assert.deepEqual(characterPlain(h.S.doc.characters[0].variants),{hair:['短发','双马尾'],age:['少女','成年'],
    accessories:['眼镜','围巾'],other:['持剑']});

  h.titled('岚').onclick();
  let picks=h.selects();
  assert.equal(picks.length,6);
  picks[0].value='双马尾';await picks[0].onchange();
  picks[1].value='少女';await picks[1].onchange();
  picks[3].value='持剑';await picks[3].onchange();
  picks[4].value='斗篷';await picks[4].onchange();
  picks[5].value='smile';await picks[5].onchange();
  assert.equal(characterFind(h.body(),node=>node.tag==='pre').textContent,
    '岚, 银色长发，绿瞳, 双马尾, 少女, 持剑, 斗篷, gentle smile');
  h.modal().close();
  assert.equal(h.S.p.sections.length,3);

  h.titled('岚').onclick();
  assert.deepEqual(characterPlain(h.selects().map(node=>node.value)),['','','','','','']);
  picks=h.selects();
  for(const [index,value] of [[0,'双马尾'],[1,'少女'],[3,'持剑'],[4,'斗篷'],[5,'smile']]){
    picks[index].value=value;await picks[index].onchange();
  }
  const insert=h.inModal('插入本页');
  await Promise.all([insert.onclick(),insert.onclick()]);
  await h.tick();
  assert.equal(h.S.p.sections.length,4);
  const section=h.S.p.sections.at(-1);
  assert.equal(section.title,'角色 · 岚');
  assert.equal(section.text,'岚, 银色长发，绿瞳, 双马尾, 少女, 持剑, 斗篷, gentle smile');
  assert.deepEqual(characterPlain(section.characterUse),{id:'hero',hair:'双马尾',age:'少女',other:'持剑',clothes:'斗篷',expressionId:'smile'});
  assert.equal(Object.hasOwn(section.characterUse,'accessories'),false);
  assert.equal(Object.hasOwn(section,'expressionId'),false);
  assert.match(require('../plugins/creative_studio/static/model.js').positive(h.S.s,h.S.p),/双马尾.*gentle smile/);

  await h.visible('撤销插入角色').onclick();
  await h.tick();
  assert.equal(h.S.p.sections.length,3);

  h.titled('岚').onclick();
  picks=h.selects();
  for(const [index,value] of [[0,'双马尾'],[1,'少女'],[3,'持剑'],[4,'斗篷'],[5,'smile']]){
    picks[index].value=value;await picks[index].onchange();
  }
  await h.inModal('插入本页').onclick();
  await h.tick();
  const inserted=h.S.p.sections.at(-1),id=inserted.id;
  h.titled('岚').onclick();
  assert.equal(h.inModal('更新本页角色')!=null,true);
  h.selects()[0].value='短发';
  await h.selects()[0].onchange();
  await h.inModal('更新本页角色').onclick();
  await h.tick();
  assert.equal(h.S.p.sections.length,4);
  assert.equal(h.S.p.sections.at(-1).id,id);
  assert.match(h.S.p.sections.at(-1).text,/银色长发，绿瞳, 短发/);
  assert.equal(h.S.p.sections.at(-1).characterUse.hair,'短发');
});

test('character use reports missing sources safely and refuses to overwrite locked sections',async()=>{
  const actor={id:'hero',title:'岚',traits:'银发',clothes:['斗篷'],
    variants:{hair:['短发'],accessories:['眼镜']}};
  const face={id:'smile',title:'微笑',text:'gentle smile'};
  const h=await characterHarness({characters:[actor],expressions:[face]});
  h.titled('岚').onclick();
  let picks=h.selects();
  for(const [index,value] of [[0,'短发'],[1,'眼镜'],[2,'斗篷'],[3,'smile']]){
    picks[index].value=value;await picks[index].onchange();
  }
  await h.inModal('插入本页').onclick();
  await h.tick();
  const target=h.S.p.sections.at(-1);
  assert.deepEqual(characterPlain(target.characterUse),{id:'hero',hair:'短发',accessories:'眼镜',clothes:'斗篷',expressionId:'smile'});

  h.S.doc.characters[0].variants.hair=['双马尾'];
  delete h.S.doc.expressions;
  await h.ctx.library();
  assert.match(characterText(h.lib()),/本页引用的角色或表情已移除/);
  h.titled('岚').onclick();
  assert.ok(h.selects().some(node=>node.value==='短发'));
  assert.ok(h.selects().some(node=>node.value==='smile'));
  assert.ok(characterNodes(h.body()).some(node=>node.className==='hint'&&/发型.*已移除/.test(node.textContent)));
  assert.ok(characterNodes(h.body()).some(node=>node.className==='hint'&&/表情.*已移除/.test(node.textContent)));
  const before=JSON.stringify(target);
  await h.inModal('更新本页角色').onclick();
  assert.equal(JSON.stringify(target),before);
  assert.match(h.alert(),/已移除/);

  const missingHair=h.selects().find(node=>node.value==='短发');
  missingHair.value='双马尾';await missingHair.onchange();
  const missingFace=h.selects().find(node=>node.value==='smile');
  missingFace.value='';await missingFace.onchange();
  await h.inModal('更新本页角色').onclick();
  await h.tick();
  assert.deepEqual(characterPlain(h.S.p.sections.at(-1).characterUse),{id:'hero',hair:'双马尾',accessories:'眼镜',clothes:'斗篷'});
  assert.equal(Object.hasOwn(h.S.p.sections.at(-1).characterUse,'expressionId'),false);

  h.S.p.sections.at(-1).locked=true;
  h.titled('岚').onclick();
  picks=h.selects();
  picks[0].value='双马尾';await picks[0].onchange();
  const lockedText=h.S.p.sections.at(-1).text;
  await h.inModal('更新本页角色').onclick();
  assert.equal(h.S.p.sections.at(-1).text,lockedText);
  assert.equal(h.S.p.sections.at(-1).locked,true);

  h.S.doc.characters=[];
  await h.ctx.library();
  assert.match(characterText(h.lib()),/本页引用的角色或表情已移除/);
  assert.equal(h.S.p.sections.at(-1).text,lockedText);
});

test('expression one-click sections are independent, replaceable and scoped to the page',async()=>{
  const h=await characterHarness({expressions:[
    {id:'smile',title:'微笑',text:'gentle smile'},
    {id:'cry',title:'哭泣',text:'tears'}]});
  h.titled('应用表情 · 微笑').onclick();
  await h.tick();
  let section=h.S.p.sections.at(-1);
  assert.equal(h.S.p.sections.length,4);
  assert.equal(section.expressionId,'smile');
  assert.equal(section.title,'表情 · 微笑');
  assert.equal(section.text,'gentle smile');
  assert.equal(Object.hasOwn(section,'characterUse'),false);
  assert.match(require('../plugins/creative_studio/static/model.js').positive(h.S.s,h.S.p),/gentle smile/);
  assert.match(h.titled('应用表情 · 微笑').className,/active/);
  const sectionId=section.id;
  h.titled('应用表情 · 哭泣').onclick();
  await h.tick();
  section=h.S.p.sections.at(-1);
  assert.equal(h.S.p.sections.length,4);
  assert.equal(section.id,sectionId);
  assert.equal(section.expressionId,'cry');
  assert.equal(section.title,'表情 · 哭泣');
  assert.equal(section.text,'tears');

  section.title='自定义表情段';section.translation='old';
  await h.ctx.library();
  h.titled('应用表情 · 微笑').onclick();
  await h.tick();
  section=h.S.p.sections.at(-1);
  assert.equal(section.title,'自定义表情段');
  assert.equal(section.expressionId,'smile');
  assert.equal(Object.hasOwn(section,'translation'),false);

  section.text='manual edit';
  await h.ctx.library();
  h.ctx.confirm=message=>{h.confirms.push(message);return false;};
  h.titled('应用表情 · 哭泣').onclick();
  assert.equal(section.text,'manual edit');
  assert.equal(section.expressionId,'smile');
  h.ctx.confirm=()=>true;
  h.titled('应用表情 · 哭泣').onclick();
  await h.tick();
  section=h.S.p.sections.at(-1);
  assert.equal(section.text,'tears');
  assert.equal(section.expressionId,'cry');
  assert.match(h.confirms.at(-1),/确认用当前选择覆盖/);

  section.locked=true;
  const locked=JSON.stringify(section);
  await h.titled('应用表情 · 微笑').onclick();
  assert.equal(JSON.stringify(section),locked);
  section.locked=false;

  const second=require('../plugins/creative_studio/static/model.js').page('第二页');
  h.S.s.pages.push(second);
  const stale=h.titled('应用表情 · 微笑');
  h.ctx.go(h.S.s,second);
  await h.tick();
  await stale.onclick();
  assert.equal(second.sections.length,3);
  await h.ctx.library();
  h.titled('应用表情 · 微笑').onclick();
  await h.tick();
  assert.equal(second.sections.length,4);
  assert.equal(second.sections.at(-1).expressionId,'smile');
  assert.equal(h.S.s.pages[0].sections.at(-1).expressionId,'cry');

  delete h.S.doc.expressions;
  await h.ctx.library();
  assert.match(characterText(h.lib()),/本页引用的角色或表情已移除/);
  assert.equal(h.S.s.pages[0].sections.at(-1).text,'tears');
  assert.equal(second.sections.at(-1).text,'gentle smile');
});

test('creative prompt import carries section identities and rejects overflow atomically',()=>{
  const model=require('../plugins/creative_studio/static/model.js');
  const s=model.series('x'),page=s.pages[0],doc={series:[s]};
  model.importPrompts(doc,s,page,[{position:1,title:'角色 · 甲',text:'甲, 短发',
    characterUse:{id:'c1',hair:'短发',expressionId:'e1'}}],false);
  model.importPrompts(doc,s,page,[{position:2,title:'表情 · 笑',text:'smile',expressionId:'e1'}],false);
  assert.deepEqual(characterPlain(page.sections.at(-2).characterUse),{id:'c1',hair:'短发',expressionId:'e1'});
  assert.equal(Object.hasOwn(page.sections.at(-2),'expressionId'),false);
  assert.equal(page.sections.at(-1).expressionId,'e1');
  assert.equal(Object.hasOwn(page.sections.at(-1),'characterUse'),false);
  assert.match(model.positive(s,page),/甲, 短发/);

  const count=page.sections.length,bytes=value=>new TextEncoder().encode(JSON.stringify(value)).length;
  doc.extra='x'.repeat(8*1024*1024-bytes(doc)-20);
  assert.throws(()=>model.importPrompts(doc,s,page,[{position:3,title:'超限',text:'x'.repeat(256)}],false),/8 MiB/);
  assert.equal(page.sections.length,count);
});

test('reopened studio restores expression and character markers without losing page text',async()=>{
  const actor={id:'hero',title:'岚',traits:'银发',clothes:['斗篷'],variants:{hair:['短发']}};
  const face={id:'smile',title:'微笑',text:'gentle smile'};
  const h=await characterHarness({characters:[actor],expressions:[face]});
  h.titled('应用表情 · 微笑').onclick();
  await h.tick();
  h.titled('岚').onclick();
  h.selects()[0].value='短发';
  await h.selects()[0].onchange();
  await h.inModal('插入本页').onclick();
  await h.tick();
  await h.ctx.flush();
  const saved=characterPlain(h.S.doc);
  assert.equal(saved.series[0].pages[0].sections.at(-1).characterUse.hair,'短发');

  const reopened=await characterHarness({doc:saved});
  const page=reopened.S.p;
  assert.equal(page.sections.at(-1).characterUse.id,'hero');
  assert.equal(page.sections.at(-2).expressionId,'smile');
  assert.match(require('../plugins/creative_studio/static/model.js').positive(reopened.S.s,page),
    /gentle smile\n岚, 银发, 短发/);
  assert.match(reopened.titled('应用表情 · 微笑').className,/active/);
  reopened.titled('岚').onclick();
  assert.ok(reopened.inModal('更新本页角色'));
  assert.equal(reopened.selects()[0].value,'短发');
  reopened.modal().close();
  reopened.titled('编辑岚').onclick();
  assert.equal(reopened.field('发型，每行一项').value,'短发');
});

test('character LoRA links are opt-in on use, ride the inserted section and survive reopen',async()=>{
  const links=[{name:'set/hero.safetensors',strength:0.85,clipStrength:-0.1}];
  const actor={id:'hero',title:'岚',traits:'银发',clothes:[],lora:'旧备注留档',loraLinks:links};
  const h=await characterHarness({characters:[actor]});
  h.titled('岚').onclick();
  assert.match(characterText(h.body()),/LoRA 备注 · 旧备注留档/);
  let box=characterNodes(h.body()).find(node=>node.tag==='input'&&node.type==='checkbox');
  assert.equal(box.checked,true);
  box.checked=false;await box.onchange();
  await h.inModal('插入本页').onclick();
  await h.tick();
  const first=h.S.p.sections.at(-1);
  assert.equal(Object.hasOwn(first.characterUse,'loraLinks'),false);

  h.titled('岚').onclick();
  box=characterNodes(h.body()).find(node=>node.tag==='input'&&node.type==='checkbox');
  assert.equal(box.checked,false,'the existing page paragraph keeps its opted-out LoRA choice');
  box.checked=true;await box.onchange();
  await h.inModal('另插一段').onclick();
  await h.tick();
  const second=h.S.p.sections.at(-1);
  assert.deepEqual(characterPlain(second.characterUse.loraLinks),links);
  await h.ctx.flush();
  const reopened=await characterHarness({doc:characterPlain(h.S.doc)});
  assert.deepEqual(characterPlain(reopened.S.p.sections.at(-1).characterUse.loraLinks),links);
  assert.equal(Object.hasOwn(reopened.S.p.sections.at(-2).characterUse,'loraLinks'),false);
});

test('remote character LoRA review skips local compatibility evidence and asks for manual review',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  const source=fs.readFileSync(require.resolve('../plugins/creative_studio/static/character-loras.js'),'utf8')
    .replace(/^export\s+/gm,'');
  async function review({remote,state='available'}){
    let compatibility=0;
    const bridge={api:async(path,options)=>{
      const body=JSON.parse(options.body);
      if(path.endsWith('/character-loras'))return {
        instance:body.instance,scope:'scope-a',source:'comfy',remote,
        count:0,items:[],states:body.names.map(()=>state)};
      if(path.endsWith('/style-advice')){compatibility++;return {};}
      throw Error(path);
    }};
    const ctx={window:{BridgeWorkshop:{instance:()=> 'remote-a'},BridgeSDK:bridge}};
    vm.runInNewContext(source+'\nglobalThis.api={review};',ctx);
    const target={key:'moss',instance:'remote-a',label:'MOSS',stack:[],model:'base.safetensors'};
    const link={name:'set/hero.safetensors',strength:0.85,clipStrength:-0.1};
    const result=await ctx.api.review(target,[[link]],4);
    return {result,compatibility};
  }
  const remote=await review({remote:true});
  assert.equal(remote.compatibility,0);
  assert.match(remote.result.summary.join('\n'),/手动核对/);
  const local=await review({remote:false});
  assert.equal(local.compatibility,1);
  await assert.rejects(review({remote:true,state:'missing'}),/缺失/);
});

test('character version UI preserves drafts, shows differences, guards restore and supports undo',async()=>{
  const actor={id:'hero',title:'当前标题',oc:true,category:'',tags:[],formIds:[],traits:'固定特征',clothes:[],wardrobe:{sets:[]}};
  const other={id:'other',title:'另一位',oc:true,category:'',tags:[],formIds:[],traits:'',clothes:[],wardrobe:{sets:[]}};
  const h=await characterHarness({characters:[actor,other]});
  const baseApi=h.ctx.BridgeSDK.api,requests=[],confirms=[];
  let serverRev=1,restoreCalls=0,finishRestore;
  h.ctx.BridgeSDK.api=async(path,options)=>{
    const body=JSON.parse(options.body),op=path.split('/').at(-1);
    if(op==='character-history'){
      requests.push([op,body]);
      if(body.rev!==serverRev){const error=Error('工程已由其他窗口更新，请重新打开角色版本');error.code='conflict';throw error;}
      return {rev:serverRev,id:actor.id,items:[
        {rev:6,parent:5,stamp:1700000000,title:'当前角色阶段',name:'当前标题',current:true,summary:'0 套专属服装 · 0 张例图 · 0 条关联 LoRA'},
        {rev:4,parent:3,stamp:1699999000,title:'角色改名',name:'旧标题',current:false,summary:'0 套专属服装 · 0 张例图 · 0 条关联 LoRA'},
      ]};
    }
    if(op==='character-version'){
      requests.push([op,body]);
      return {rev:serverRev,version:body.version,actor:{...structuredClone(actor),title:'旧标题'},
        changes:[{field:'title',label:'名称',before:'旧标题',after:'当前标题'}],same:false};
    }
    if(op==='character-restore'){
      restoreCalls++;requests.push([op,body]);
      return new Promise(resolve=>{
        finishRestore=()=>{
          serverRev=body.rev+1;
          resolve({rev:serverRev,actor:{...structuredClone(actor),title:'旧标题'},unchanged:false});
        };
      });
    }
    if(op==='save'){
      const result=await baseApi(path,options);
      serverRev=Math.max(serverRev,result.rev);
      return result;
    }
    return baseApi(path,options);
  };
  h.titled('编辑当前标题').onclick();
  assert.ok(h.inModal('版本记录'));
  assert.ok(h.inModal('导出角色包'));
  assert.ok(h.inModal('导入角色包'));
  const name=h.field('名称');
  name.value='未保存草稿';name.oninput();
  await h.inModal('版本记录').onclick();
  assert.deepEqual(requests.at(-1),['character-history',{id:'hero',rev:1}]);
  assert.equal(h.get('caption').textContent,'角色版本 · 当前标题');
  assert.match(characterText(h.body()),/当前表单有未保存修改/);
  await characterTitled(h.body(),'查看版本 #4').onclick();
  assert.deepEqual(requests.at(-1),['character-version',{id:'hero',version:4,rev:1}]);
  assert.equal(h.get('caption').textContent,'版本差异 · #4');
  assert.match(characterText(h.body()),/该版本/);
  assert.match(characterText(h.body()),/旧标题/);
  assert.match(characterText(h.body()),/当前标题/);
  h.ctx.confirm=message=>{confirms.push(message);return false;};
  await h.inModal('恢复此版本').onclick();
  assert.equal(restoreCalls,0);
  assert.match(confirms.at(-1),/未保存的修改/);
  assert.equal(h.get('caption').textContent,'版本差异 · #4');
  await h.inModal('返回版本列表').onclick();
  await h.inModal('返回编辑').onclick();
  assert.equal(h.field('名称').value,'未保存草稿');

  h.ctx.confirm=message=>{confirms.push(message);return true;};
  await h.inModal('版本记录').onclick();
  await characterTitled(h.body(),'查看版本 #4').onclick();
  const restore=h.inModal('恢复此版本');
  const first=restore.onclick(),second=restore.onclick();
  await h.tick();
  assert.equal(restoreCalls,1);
  assert.equal(typeof finishRestore,'function');
  finishRestore();
  await Promise.all([first,second]);
  await h.tick();
  assert.equal(h.S.rev,2);
  assert.equal(h.S.doc.characters[0].title,'旧标题');
  assert.deepEqual(characterPlain(h.S.doc.characters[1]),other);
  assert.equal(h.modal().open,false);
  assert.equal(h.saves.length,0);
  assert.ok(confirms.some(message=>/恢复角色/.test(message)));
  await h.ctx.library();
  await h.tick();
  await h.visible('撤销恢复角色版本').onclick();
  await h.tick();
  assert.equal(h.saves.at(-1).label,'撤销恢复角色版本');
  assert.equal(h.saves.at(-1).doc.characters[0].title,'当前标题');

  h.ctx.confirm=()=>true;
  h.S.rev=serverRev+1;
  h.titled('编辑当前标题').onclick();
  await h.inModal('版本记录').onclick();
  assert.match(h.alert(),/工程已由其他窗口更新/);
});

test('character package import reviews missing resources, preserves drafts and accepts once',async()=>{
  const actor={id:'hero',title:'已有角色',oc:true,category:'',tags:[],formIds:[],traits:'',clothes:[],wardrobe:{sets:[]}};
  const h=await characterHarness({characters:[actor]});
  const baseApi=h.ctx.BridgeSDK.api,imports=[],confirms=[],pickers=[];
  let finishImport,confirmCalls=0;
  h.ctx.BridgeSDK.api=async(path,options)=>{
    const body=JSON.parse(options.body);
    if(!path.endsWith('/character-import'))return baseApi(path,options);
    imports.push(body);
    if(!body.confirm)return {rev:1,report:{
      format:'mimi-character-pack',version:1,
      source:{id:'old-source',title:'旧角色'},character:{title:'导入角色'},
      additions:{characters:1,privateSets:1,sharedCopies:0,publicSets:1,expressions:1,previews:2,loraLinks:1},
      missing:[{kind:'preview',label:'缺失例图',reason:'例图来源不可读'}],
      warnings:[{kind:'lora',label:'1 条关联 LoRA',reason:'请核对模型文件'}],
    }};
    confirmCalls++;
    return new Promise(resolve=>{finishImport=()=>resolve({
      rev:2,
      character:{id:'imported-new',title:'导入角色',oc:true,category:'',tags:[],formIds:[],traits:'',clothes:[],wardrobe:{sets:[]}},
      sharedWardrobe:[{id:'shared-new',title:'公共服装',category:'',tags:[],mode:'append',positive:'',negative:'',previews:[],views:[],styles:[]}],
      expressions:[{id:'expr-new',title:'微笑',text:'smile'}],
      report:{missing:[{kind:'preview',label:'缺失例图',reason:'例图来源不可读'}],warnings:[]},
    });});
  };
  h.ctx.pick=(accept,fn)=>pickers.push({accept,fn});
  h.titled('编辑已有角色').onclick();
  const name=h.field('名称');
  name.value='未保存草稿';name.oninput();
  h.ctx.confirm=message=>{confirms.push(message);return false;};
  await h.inModal('导入角色包').onclick();
  assert.equal(pickers.length,0);
  assert.match(confirms.at(-1),/离开当前表单/);
  h.ctx.confirm=message=>{confirms.push(message);return true;};
  await h.inModal('导入角色包').onclick();
  assert.equal(pickers.length,1);
  assert.match(pickers[0].accept,/\.character\.json/);
  const pack={format:'mimi-character-pack',version:1,character:{id:'old-source',title:'旧角色'}};
  const file=text=>({size:new TextEncoder().encode(text).byteLength,text:async()=>text});
  await pickers[0].fn(file(JSON.stringify(pack)));
  assert.equal(imports.length,1);
  assert.equal(imports[0].confirm,false);
  assert.equal(h.get('caption').textContent,'导入角色包预检');
  assert.match(characterText(h.body()),/缺失例图/);
  assert.match(characterText(h.body()),/1 条关联 LoRA/);
  await h.inModal('返回编辑').onclick();
  assert.equal(h.field('名称').value,'未保存草稿');

  await h.inModal('导入角色包').onclick();
  await pickers.at(-1).fn(file(JSON.stringify(pack)));
  assert.equal(imports.length,2);
  const accept=h.inModal('确认导入');
  const first=accept.onclick(),second=accept.onclick();
  assert.equal(accept.disabled,true);
  await h.tick();
  assert.equal(confirmCalls,1);
  assert.equal(imports.at(-1).confirm,true);
  finishImport();
  await Promise.all([first,second]);
  await h.tick();
  assert.equal(confirmCalls,1);
  assert.equal(h.S.rev,2);
  assert.equal(h.S.doc.characters.length,2);
  assert.equal(h.S.doc.characters[1].id,'imported-new');
  assert.equal(h.S.doc.sharedWardrobe.sets[0].id,'shared-new');
  assert.equal(h.S.doc.expressions[0].id,'expr-new');
  assert.equal(h.get('caption').textContent,'角色资料');
  assert.equal(h.field('名称').value,'导入角色');
  assert.equal(h.alert(),'');

  h.ctx.pick=(accept,fn)=>{pickers.push({accept,fn});};
  h.modal().close();
  h.titled('新建角色').onclick();
  await h.inModal('导入角色包').onclick();
  const before=imports.length;
  await assert.rejects(pickers.at(-1).fn(file('{bad json')),/不是有效的 JSON/);
  assert.equal(imports.length,before);
});

test('character package export hydrates external previews, reports missing media and enforces size',async()=>{
  const actor={id:'hero',title:'角色/甲',oc:true,category:'',tags:[],formIds:[],traits:'',clothes:[],wardrobe:{sets:[]}};
  const h=await characterHarness({characters:[actor]});
  const baseApi=h.ctx.BridgeSDK.api,exports=[],fetches=[],confirms=[],downloads=[];
  const refBytes=new Uint8Array([0x89,0x50,0x4e,0x47,1,2,3,4,5]);
  h.ctx.crypto=globalThis.crypto;h.ctx.btoa=globalThis.btoa;
  h.ctx.download=(name,text)=>downloads.push({name,text});
  h.ctx.fetch=async url=>{
    fetches.push(url);
    if(url.startsWith('/api/creative_studio/preview-file?'))
      return {ok:false,headers:{get:()=>''},arrayBuffer:async()=>new ArrayBuffer(0)};
    return {ok:true,headers:{get:()=> 'image/png'},arrayBuffer:async()=>refBytes.buffer.slice(0)};
  };
  const existingAsset={path:'previews/'+'1'.repeat(64)+'.png',type:'image/png',size:1,
    sha256:'1'.repeat(64),data:'AQ=='};
  const pack={
    format:'mimi-character-pack',version:1,
    character:{id:'hero',title:'角色/甲',wardrobe:{
      sets:[{id:'set-copy',title:'合成套装',previews:[
        {id:'asset-preview',asset:existingAsset.path},
        {id:'ref-preview',ref:{scope:'gallery',resource_id:'asset-one',version:'v1'}},
        {id:'work-preview',workRef:{work_id:'work-one',role:'preview',sha256:'a'.repeat(64)}},
      ]}],
      preset:{setId:'set-copy',previewId:'work-preview'},
    }},
    sharedWardrobe:[{id:'public-copy',title:'公共',previews:[
      {id:'shared-work',workRef:{work_id:'work-two',role:'preview',sha256:'b'.repeat(64)}},
    ]}],
    expressions:[],assets:[existingAsset],missing:[],dependencies:{},
  };
  h.ctx.BridgeSDK.api=async(path,options)=>{
    if(!path.endsWith('/character-export'))return baseApi(path,options);
    exports.push(JSON.parse(options.body));
    return structuredClone(pack);
  };
  h.titled('编辑角色/甲').onclick();
  const name=h.field('名称');
  name.value='未保存草稿';name.oninput();
  h.ctx.confirm=message=>{confirms.push(message);return false;};
  await h.inModal('导出角色包').onclick();
  assert.equal(exports.length,0);
  assert.equal(downloads.length,0);
  assert.match(confirms.at(-1),/未保存修改/);

  h.ctx.confirm=message=>{confirms.push(message);return true;};
  await h.inModal('导出角色包').onclick();
  assert.deepEqual(exports, [{id:'hero',rev:1}]);
  assert.equal(downloads.length,1);
  assert.equal(downloads[0].name,'角色_甲.character.json');
  assert.ok(fetches.includes('/api/intake/assets/preview?scope=gallery&resource_id=asset-one&version=v1&size=640'));
  assert.ok(fetches.some(url=>url.includes('/api/creative_studio/preview-file?')));
  assert.ok(confirms.some(message=>/2 项资源无法打包/.test(message)));
  const output=JSON.parse(downloads[0].text);
  assert.equal(output.assets.length,2);
  assert.ok(output.assets.some(item=>item.path!==existingAsset.path&&item.size===refBytes.length));
  assert.equal(output.character.wardrobe.sets[0].previews.length,2);
  assert.equal(Object.hasOwn(output.character.wardrobe.sets[0].previews[1],'ref'),false);
  assert.equal(Object.hasOwn(output.character.wardrobe.preset,'previewId'),false);
  assert.equal(output.sharedWardrobe[0].previews.length,0);
  assert.equal(output.missing.length,2);
  assert.equal(h.get('caption').textContent,'角色资料');
  assert.equal(h.field('名称').value,'未保存草稿');

  const huge=structuredClone(pack);
  huge.character.wardrobe.sets[0].previews=[];
  huge.sharedWardrobe=[];
  huge.assets=[{...existingAsset,data:'A'.repeat(12*1024*1024)}];
  h.ctx.BridgeSDK.api=async path=>{
    if(path.endsWith('/character-export'))return structuredClone(huge);
    throw Error('unexpected '+path);
  };
  downloads.length=0;confirms.length=0;
  await h.inModal('导出角色包').onclick();
  assert.equal(downloads.length,0);
  assert.match(h.alert(),/超过 12 MiB/);
});

test('character package export blocks missing resources beyond the pack limit',async()=>{
  const actor={id:'hero',title:'角色/甲',oc:true,category:'',tags:[],formIds:[],traits:'',clothes:[],wardrobe:{sets:[]}};
  const h=await characterHarness({characters:[actor]});
  const downloads=[];
  h.ctx.confirm=()=>true;
  h.ctx.download=(name,text)=>downloads.push({name,text});
  h.ctx.fetch=async()=>({ok:false,headers:{get:()=>''},arrayBuffer:async()=>new ArrayBuffer(0)});
  const tooManyMissing={
    format:'mimi-character-pack',version:1,
    character:{id:'hero',title:'角色/甲',wardrobe:{sets:[{
      id:'missing-set',title:'合成套装',
      previews:[{id:'missing-preview',workRef:{work_id:'missing-one',role:'preview',sha256:'c'.repeat(64)}}],
    }],preset:{setId:'missing-set',previewId:'missing-preview'}}},
    sharedWardrobe:[],assets:[],missing:Array.from({length:1000},(_,index)=>({
      kind:'form',label:'missing-'+index,reason:'缺失',
    })),
  };
  h.ctx.BridgeSDK.api=async path=>{
    if(path.endsWith('/character-export'))return structuredClone(tooManyMissing);
    throw Error('unexpected '+path);
  };
  h.titled('编辑角色/甲').onclick();
  await h.inModal('导出角色包').onclick();
  assert.equal(downloads.length,0);
  assert.ok(h.alert());
});

test('character package export blocks hydrated resources beyond the asset limit',async()=>{
  const actor={id:'hero',title:'角色/甲',oc:true,category:'',tags:[],formIds:[],traits:'',clothes:[],wardrobe:{sets:[]}};
  const h=await characterHarness({characters:[actor]});
  const downloads=[],refBytes=new Uint8Array([0x89,0x50,0x4e,0x47,1,2,3,4]);
  h.ctx.crypto=globalThis.crypto;h.ctx.btoa=globalThis.btoa;
  h.ctx.confirm=()=>true;
  h.ctx.download=(name,text)=>downloads.push({name,text});
  h.ctx.fetch=async()=>({ok:true,headers:{get:()=> 'image/png'},arrayBuffer:async()=>refBytes.buffer.slice(0)});
  const crypto=require('node:crypto');
  const assets=Array.from({length:1024},(_,index)=>{
    const sha256=crypto.createHash('sha256').update('existing-asset-'+index).digest('hex');
    return {path:'previews/'+sha256+'.png',type:'image/png',size:1,sha256,data:'AQ=='};
  });
  const tooManyAssets={
    format:'mimi-character-pack',version:1,
    character:{id:'hero',title:'角色/甲',wardrobe:{sets:[{
      id:'asset-set',title:'合成套装',
      previews:[{id:'extra-ref-preview',ref:{scope:'gallery',resource_id:'asset-one',version:'v1'}}],
    }]}},
    sharedWardrobe:[],expressions:[],assets,missing:[],dependencies:{},
  };
  h.ctx.BridgeSDK.api=async path=>{
    if(path.endsWith('/character-export'))return structuredClone(tooManyAssets);
    throw Error('unexpected '+path);
  };
  h.titled('编辑角色/甲').onclick();
  await h.inModal('导出角色包').onclick();
  assert.equal(downloads.length,0);
  assert.match(h.alert(),/1024|上限/);
});

test('character default choices save text outfits, opt out of linked LoRAs and guard replacement',async()=>{
  const links=[{name:'set/hero.safetensors',strength:0.8,clipStrength:-0.2}];
  const actor={id:'hero',title:'岚',traits:'银发',variants:{hair:['短发','长发']},clothes:['斗篷'],loraLinks:links};
  const h=await characterHarness({characters:[actor],expressions:[{id:'smile',title:'微笑',text:'gentle smile'}]});
  h.titled('岚').onclick();
  let picks=h.selects();
  for(const [index,value] of [[0,'长发'],[1,'斗篷'],[2,'smile']]){
    picks[index].value=value;await picks[index].onchange();
  }
  let box=characterNodes(h.body()).find(node=>node.tag==='input'&&node.type==='checkbox');
  box.checked=false;await box.onchange();
  await h.inModal('设为默认搭配').onclick();
  await h.tick();
  const saved=h.S.doc.characters[0].defaultChoice;
  assert.deepEqual(characterPlain(saved),{hair:'长发',clothes:'斗篷',expressionId:'smile',includeLoras:false});
  assert.equal(h.saves.at(-1).label,'设置默认搭配');
  assert.equal(h.modal().open,false);

  h.titled('岚').onclick();
  picks=h.selects();
  assert.equal(picks[0].value,'长发');
  assert.equal(picks[1].value,'斗篷');
  assert.equal(picks[2].value,'smile');
  box=characterNodes(h.body()).find(node=>node.tag==='input'&&node.type==='checkbox');
  assert.equal(box.checked,false,'a saved opt-out must not silently include linked LoRAs');
  await h.inModal('插入本页').onclick();
  await h.tick();
  const inserted=h.S.p.sections.at(-1);
  assert.deepEqual(characterPlain(inserted.characterUse),{id:'hero',hair:'长发',clothes:'斗篷',expressionId:'smile'});
  assert.equal(Object.hasOwn(inserted.characterUse,'loraLinks'),false);

  h.titled('岚').onclick();
  picks=h.selects();
  picks[0].value='短发';await picks[0].onchange();
  box=characterNodes(h.body()).find(node=>node.tag==='input'&&node.type==='checkbox');
  box.checked=true;await box.onchange();
  h.ctx.confirm=message=>{h.confirms.push(message);return false;};
  await h.inModal('设为默认搭配').onclick();
  await h.tick();
  assert.match(h.confirms.at(-1),/替换「岚」的默认搭配/);
  assert.equal(h.S.doc.characters[0].defaultChoice.hair,'长发');
  h.ctx.confirm=()=>true;
  await h.inModal('设为默认搭配').onclick();
  await h.tick();
  assert.deepEqual(characterPlain(h.S.doc.characters[0].defaultChoice),{hair:'短发',clothes:'斗篷',expressionId:'smile',includeLoras:true});
  assert.equal(Object.hasOwn(h.S.doc.characters[0].defaultChoice,'loraLinks'),false,
    'the default stores the opt-in; it reads the latest actor links when used');
});

test('character default choices reject removed sources and original roles route outfits to the wardrobe',async()=>{
  const stale={id:'stale',title:'旧源',traits:'银发',variants:{hair:['短发']},clothes:['斗篷'],
    defaultChoice:{hair:'已删发型',clothes:'旧斗篷',expressionId:'gone',includeLoras:false}};
  const h=await characterHarness({characters:[stale]});
  h.titled('旧源').onclick();
  assert.ok(h.selects().some(node=>node.value==='已删发型'));
  assert.ok(h.selects().some(node=>node.value==='gone'));
  assert.match(h.body().children.map(characterText).join(' '),/已移除/);
  const before=h.S.p.sections.length;
  await h.inModal('插入本页').onclick();
  assert.equal(h.S.p.sections.length,before);
  assert.match(h.alert(),/已移除/);
  await h.inModal('清除默认搭配').onclick();
  await h.tick();
  assert.equal(Object.hasOwn(h.S.doc.characters[0],'defaultChoice'),false);
  assert.equal(h.saves.at(-1).label,'清除默认搭配');

  const oc={id:'oc-a',title:'原创甲',oc:true,defaultChoice:{look:{setId:'set-a',styleId:'style-a',
    viewId:'view-a',previewId:'pv-a'},includeLoras:false}};
  const shared={id:'pub-a',title:'公共乙',oc:false,defaultChoice:{look:{scope:'shared',setId:'set-s',
    styleId:'style-s',previewId:'pv-s'},includeLoras:true}};
  const copy={id:'copy-a',title:'独立副本丙',oc:false,defaultChoice:{look:{scope:'shared',setId:'set-c',
    viewId:'view-c'},includeLoras:false}};
  const w=await characterHarness({characters:[oc,shared,copy]});
  const calls=[];
  w.ctx.openCloset=(...args)=>{calls.push(args);};
  for(const title of ['原创甲','公共乙','独立副本丙'])w.titled(title).onclick();
  assert.equal(calls.length,3);
  assert.equal(calls[0][0].id,'oc-a');
  assert.deepEqual(characterPlain(calls[0][2]),oc.defaultChoice.look);
  assert.equal(calls[0][3],undefined);
  assert.equal(calls[0][4],false);
  assert.equal(calls[1][0].id,'pub-a');
  assert.equal(calls[1][2].scope,'shared');
  assert.equal(calls[1][4],true);
  assert.equal(calls[2][0].id,'copy-a');
  assert.deepEqual(characterPlain(calls[2][2]),copy.defaultChoice.look);
  assert.equal(calls[2][4],false);
});

test('multi-character templates preserve order, dual weights, fragments and safe undo after sources vanish',async()=>{
  const aLinks=[{name:'cast/a.safetensors',strength:0.75,clipStrength:0.25}];
  const bLinks=[{name:'cast/b.safetensors',strength:1.1,clipStrength:-0.4}];
  const actors=[{id:'a',title:'甲',traits:'甲特征',clothes:[],loraLinks:aLinks},
    {id:'b',title:'乙',traits:'乙特征',clothes:['斗篷'],loraLinks:bLinks}];
  const h=await characterHarness({characters:actors});
  h.S.p.sections=[
    {id:'keep',title:'正文',text:'开头',locked:true},
    {id:'fa',title:'角色 · 甲',text:'甲, 手改正文',characterUse:{id:'a',hair:'长发',loraLinks:aLinks}},
    {id:'fb0',fragment:'joined',title:'角色 · 乙',text:'乙前',characterUse:{id:'b',negative:'随装反向',expressionId:'gone',loraLinks:bLinks}},
    {id:'fb1',fragment:'joined',text:'乙后'},
  ];
  await h.ctx.library();
  const saveTemplate=async name=>{
    h.visible('多人模板').onclick();
    h.field('多人模板名称').value=name;
    await h.inModal('保存本页角色').onclick();
    await h.tick();
  };
  await saveTemplate('第一组');
  assert.equal(h.S.doc.castTemplates.length,1);
  const first=structuredClone(characterPlain(h.S.doc.castTemplates[0]));
  assert.deepEqual(first.rows.map(row=>row.characterUse.id),['a','b'],'non-character sections are skipped and order is kept');
  assert.equal(first.rows[0].text,'甲, 手改正文');
  assert.equal(first.rows[1].text,'乙前乙后','partial-lock fragments are captured together');
  assert.deepEqual(first.rows[1].characterUse.loraLinks,bLinks);
  assert.equal(first.rows[1].characterUse.negative,'随装反向');
  assert.equal(first.rows[1].characterUse.expressionId,'gone');

  h.S.p.sections.find(section=>section.id==='fa').text='甲, 覆盖前';
  const savedBefore=h.saves.length;
  h.visible('多人模板').onclick();
  h.ctx.confirm=message=>{h.confirms.push(message);return false;};
  h.field('多人模板名称').value='第一组';
  await h.inModal('保存本页角色').onclick();
  assert.equal(h.saves.length,savedBefore,'cancel keeps the stored template and open dialog');
  assert.match(h.confirms.at(-1),/覆盖多人模板「第一组」/);
  h.ctx.confirm=()=>true;
  await h.inModal('保存本页角色').onclick();
  await h.tick();
  assert.equal(h.S.doc.castTemplates.length,1);
  assert.equal(h.S.doc.castTemplates[0].id,first.id);
  assert.equal(h.S.doc.castTemplates[0].rows[0].text,'甲, 覆盖前');
  assert.equal(h.saves.at(-1).label,'更新多人模板');

  h.S.p.sections.find(section=>section.id==='fa').text='甲, 第二组';
  await saveTemplate('第二组');
  assert.deepEqual(characterPlain(h.S.doc.castTemplates.map(item=>item.title)),['第一组','第二组']);
  assert.equal(h.S.doc.castTemplates[0].id,first.id);
  assert.equal(h.saves.at(-1).label,'新增多人模板');
  const beforeApply=h.S.p.sections.length;

  h.S.doc.characters=[];
  await h.ctx.library();
  h.visible('多人模板').onclick();
  assert.match(h.body().children.map(characterText).join(' '),/角色已移除，将按保存的快照插入/);
  await h.inModal('追加到本页').onclick();
  await h.tick();
  await h.ctx.flush();
  const appended=h.S.p.sections.slice(beforeApply);
  assert.equal(appended.length,2);
  assert.deepEqual(characterPlain(appended.map(section=>section.text)),['甲, 覆盖前','乙前乙后']);
  assert.deepEqual(characterPlain(appended[0].characterUse.loraLinks),aLinks);
  assert.deepEqual(characterPlain(appended[1].characterUse.loraLinks),bLinks);
  assert.equal(appended[1].characterUse.negative,'随装反向');
  assert.equal(h.saves.at(-1).label,'应用多人模板');
  const prior=h.saves.filter(item=>item.doc?.series?.[0]?.pages?.[0]);
  assert.ok(prior.some(item=>item.doc.series[0].pages[0].sections.length===beforeApply),
    'the preceding saved revision remains available as the history snapshot');

  const original=appended[0].text;
  appended[0].text='手改后不可覆盖';
  await h.visible('撤销应用多人模板').onclick();
  await h.tick();
  assert.equal(h.S.p.sections.length,beforeApply+2);
  assert.match(h.toast(),/已变化|已锁定/);
  appended[0].text=original;
  appended[1].locked=true;
  await h.visible('撤销应用多人模板').onclick();
  await h.tick();
  assert.equal(h.S.p.sections.length,beforeApply+2);
  assert.match(h.toast(),/已变化|已锁定/);
  appended[1].locked=false;
  await h.visible('撤销应用多人模板').onclick();
  await h.tick();
  assert.equal(h.S.p.sections.length,beforeApply);
});
