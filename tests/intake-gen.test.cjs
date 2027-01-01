// Offline classic-script tests for intake app-gen preview URL handling.
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const assert=require('node:assert/strict');
const test=require('node:test');
const source=readFileSync(join(__dirname,'../plugins/intake/static/app-gen.js'),'utf8');

test('scan badge distinguishes verified encryption from legacy and ordinary files', () => {
  const {scanLabel} = require('../plugins/intake/static/logic.js');
  for (const version of ['BS03', 'BS04', 'BS01', 'BS02', undefined, 'unknown']) {
    const meta = {ok:true, bridge_share_version:version, name:'demo_encrypted.png'};
    const suffix = ['BS03', 'BS04'].includes(version) ? ' · 已解密' :
      ['BS01', 'BS02'].includes(version) ? ' · 旧版未加密' : '';
    assert.equal(scanLabel(meta, 'ComfyUI'), 'ComfyUI' + suffix);
    assert.equal(scanLabel({...meta, ok:false}, 'ComfyUI'), 'ComfyUI');
  }
});

test('intake labels preserve JSON, independent conditions and ordinary prompts', () => {
  const {promptFields} = require('../plugins/intake/static/logic.js');
  for (const positive of [' {"negative":"keep"}', '[{"caption":"船"}]']) {
    assert.deepEqual(promptFields({positive}), [['提示词', positive]]);
    assert.deepEqual(promptFields({positive, negative:'blur'}), [['提示词', positive], ['独立负向条件', 'blur']]);
  }
  for (const positive of ['[sky:cloud:0.5]', 'a boat']) {
    assert.deepEqual(promptFields({positive, negative:'blur'}), [['正向提示词', positive], ['负向提示词', 'blur']]);
  }
});

class El {
  constructor(tag){
    this.tag=tag;this.className='';this.children=[];this.parentNode=null;
    this.attrs={};this.listeners={};this.disabled=false;this.title='';this._text='';
    this.src='';
  }
  appendChild(node){node.parentNode=this;this.children.push(node);return node;}
  append(...nodes){for(const node of nodes)this.appendChild(node);}
  removeChild(node){const i=this.children.indexOf(node);if(i>=0)this.children.splice(i,1);node.parentNode=null;}
  addEventListener(type,fn){(this.listeners[type]||(this.listeners[type]=[])).push(fn);}
  set textContent(value){this._text=String(value);this.children=[];}
  get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}
  set className(value){this._className=String(value);}
  get className(){return this._className||'';}
  all(){return [this,...this.children.flatMap(c=>c.all())];}
  buttons(label){return this.all().filter(e=>e.tag==='button'&&e.textContent===label);}
}

const ORIGIN='https://studio.invalid';
function harness(){
  const calls={toasts:[],previews:[],downloads:[]};
  const nodes = new Map();
  const el=(tag,className,text)=>{
    const node=new El(tag);
    if(className)node.className=className;
    if(text!=null)node.textContent=text;
    return node;
  };
  const context=vm.createContext({
    window:{BridgeHelp:{field:()=>null},addEventListener(){}},
    byId(id){
      if (!nodes.has(id)) nodes.set(id, new El('div'));
      return nodes.get(id);
    },
    el,URL,location:{origin:ORIGIN},
    baseName:value=>String(value||'').split('/').pop(),
    withToken:url=>String(url||''),
    safePreviewUrl:url=>{
      const raw=String(url||'').trim();
      if(!raw)return '';
      if(raw.startsWith('/'))return raw.startsWith('//')?'':raw;
      try{const parsed=new URL(raw,ORIGIN);return parsed.origin===ORIGIN?parsed.pathname+parsed.search:'';}
      catch(error){return '';}
    },
    document:{createElement:tag=>new El(tag)},
    toast:(message,kind)=>calls.toasts.push([message,kind]),
    openPreview:(...args)=>calls.previews.push(args),
    downloadViaFetch:(url,name)=>calls.downloads.push([url,name]),
    console,
  });
  vm.runInContext(source,context);
  return {context,calls};
}

test('progress only requests the percentage for the current generation', async () => {
  const {context} = harness();
  const requests = [];
  context.genState = {pollCount:0, pollSeq:1};
  context.api = async url => {
    requests.push(url);
    context.genState.pollSeq++;
    return {percent:30};
  };
  await context.pollGen(1, 'a&b');
  assert.deepEqual(requests, ['/api/progress?id=a%26b&preview=0']);
});

test('reopening a workflow recipe submits the ordered active rows with independent CLIP',()=>{
  const {context}=harness();
  const LOGIC=require('../plugins/intake/static/logic.js');
  Object.assign(context,{LOGIC,clear(){},genForm:new El('div'),genState:{}});
  context.renderGenForm({fields:[
    {key:'lora_stack',type:'loras',default:['ink:-0.75','ink:0.333'],default_items:[
      {name:'ink',strength:-0.75,clipStrength:0,active:true},
      {name:'off',strength:1,clipStrength:1,active:false},
      {name:'ink',strength:0.333,clipStrength:0.3335,active:true}
    ]},
    {key:'legacy',type:'loras',default:['ink:1']}
  ]});
  const params=context.collectGenParams();
  assert.equal(params.lora_stack,'<lora:ink:-0.75:0> <lora:ink:0.333:0.3335>');
  assert.equal(params.legacy,'ink:1');
});

test('intake keeps stage-only imports separate through scan, archive and generation',async()=>{
  const {context}=harness();
  const LOGIC=require('../plugins/intake/static/logic.js');
  const copied=[],posted=[];
  Object.assign(context,{LOGIC,IS_STANDALONE:false,MODE:'embedded',stageLabel:g=>g,
    api:async(path, options)=>{posted.push({path,...options.body});return {};},
    copyButton:(name,value)=>{
      const button=context.el('button','',name);
      button.onclick=()=>copied.push(value);
      return button;
    }});
  for(const script of ['app-ingest','app-styles']) {
    vm.runInContext(readFileSync(join(__dirname,'../plugins/intake/static/'+script+'.js'),'utf8'),context);
  }
  const ink={name:'ink',model_weight:-.3333,clip_weight:0};
  const groups=[{stage:'moss',loras:[ink,ink]},{stage:'k2',loras:[{...ink,clip_weight:1e-7}]}];
  const moss=LOGIC.groupText(groups[0]), k2=LOGIC.groupText(groups[1]);
  const view=context.buildScanView({bridge_style:{moss,k2},ok:true},'synthetic.png');
  view.buttons('复制 MOSS 画风')[0].onclick();
  assert.deepEqual(copied,['<lora:ink:-0.3333:0> <lora:ink:-0.3333:0>']);
  const item={groups,title:'test'};
  const card=context.styleCard(item);
  assert.equal(card.buttons('载入两组').length,1);
  assert.equal(card.buttons('载入 MOSS').length,1);
  assert.equal(card.buttons('载入 K2').length,1);
  assert.equal(card.buttons('生成配方').length,0);
  await card.buttons('生成 K2 配方')[0].listeners.click[0]();
  assert.equal(posted[0].path,'/api/style/from_archive');
  assert.equal(posted[0].loras.length,1);
  assert.equal(posted[0].loras[0].clip_weight,1e-7);
  const single=context.styleCard({title:'single',groups:[groups[0]],all_loras:[ink]});
  await single.buttons('生成配方')[0].listeners.click[0]();
  assert.equal(posted[1].loras.length,2);
  const params=LOGIC.buildRunParams(LOGIC.stageChoices(item)[1],{});
  assert.deepEqual(params,{lora_stack:'<lora:ink:-0.3333:0.0000001>'});
  Object.assign(context,{clear(){},genForm:new El('div'),genState:{}});
  context.renderGenForm({fields:[{key:'lora_stack',type:'loras',default_items:posted[0].loras.map(row=>({
    name:row.name,strength:row.model_weight,clipStrength:row.clip_weight,active:row.active
  }))}]});
  assert.equal(context.collectGenParams().lora_stack,params.lora_stack);
});

test('workflow transfer keeps the original archive separate from display groups and checks its revision',async()=>{
  const {context,calls}=harness();
  const sent=[];
  context.window.parent={beginWorkflowStyle(doc){
    assert.equal(doc,context.document);
    return data=>sent.push(structuredClone(data.archive));
  }};
  const row={name:'ink',active:true,model_weight:-.3333,clip_weight:0,version:'v1'};
  const old={title:'pair',groups:[{stage:'k2',loras:[row]}],inactive:[{...row,active:false}],all_loras:[row]};
  const complete={...old,archive_status:'complete',archive_version:'digest',model_version:'base-v',archive_groups:[
    {stage:'k2',active:true,loras:[row,{...row,active:false}]},
    {stage:'moss',active:false,loras:[row,row]}
  ]};
  const item={...complete,file:'pair.md',library_id:'local',path:'styles/pair.md'};
  let latest=item;
  Object.assign(context,{LOGIC:require('../plugins/intake/static/logic.js'),MODE:'embedded',IS_STANDALONE:false,
    stageLabel:g=>g,copyButton:()=>context.el('button'),URLSearchParams,errText:e=>e.message,
    api:async()=>({items:[latest]})});
  for(const script of ['app-styles','recipe-draft']) {
    vm.runInContext(readFileSync(join(__dirname,'../plugins/intake/static/'+script+'.js'),'utf8'),context);
  }
  context.RecipeDraft=context.window.RecipeDraft;
  const send=context.styleCard(item).buttons('发送到工作流总控')[0];
  latest={...item,archive_version:'other'};
  await send.onclick();
  assert.match(calls.toasts.at(-1)[0],/档案已变化/);
  assert.equal(sent.length,0);
  latest=item;
  await Promise.all([send.onclick(),send.onclick()]);
  assert.deepEqual(sent,[complete]);
  const conflict={...old,archive_status:'conflict',archive_version:'edited'};
  latest={...item,...conflict};
  await context.workflowStyleButton({...latest,model_version:undefined}).onclick();
  assert.deepEqual(sent.pop(),conflict);
  await context.workflowStyleButton(old).onclick();
  assert.deepEqual(sent.pop(),old);
  const handle={id:12,scope:'library'};
  const indexed={...handle,resource_id:'asset-12',version:'v2'};
  await context.workflowStyleButton({...indexed,style:{model_version:'base',positive:'private'}}).onclick();
  assert.deepEqual(sent.pop(),{...indexed,model_version:'base'});
  await context.workflowStyleButton(handle).onclick();
  assert.deepEqual(sent.pop(),handle);
});

test('manual save validates the selected library, keeps empty overrides and retries only on confirmation',async()=>{
  const {context}=harness();
  const posts=[], prompts=[], actions=new El('div');
  const scanState={name:'sky.png',bytes:'image',scope:'library',manual:()=>[]};
  const targetStyleLib={value:''};
  const button=()=>new El('button');
  Object.assign(context,{scanState,IS_STANDALONE:false,parent:context.window,targetStyleLib,
    libsOfType:()=>[{id:'styles',name:'Styles'}],slugInput:{value:'Sky'},ingestStatus:{},
    importCard:{querySelector:()=>actions},importResults:Object.assign(new El('div'),{scrollIntoView(){}}),
    importStyleBtn:button(),importPromptBtn:button(),importBothBtn:button(),
    setStatus:(node,text)=>{node.textContent=text;},errText:e=>e.message,
    confirm:text=>prompts.push(text)>1,
    api:async(path,{body})=>{
      posts.push({path,body:structuredClone(body)});
      if(posts.length===1)throw Error('interrupted');
      return {id:3,scope:'library',resource_id:'ref',version:'v1',duplicate:true};
    }});
  for(const script of ['app-ingest','app-styles']) {
    vm.runInContext(readFileSync(join(__dirname,'../plugins/intake/static/'+script+'.js'),'utf8'),context);
  }
  context.invalidateLibraries=()=>{};
  context.byId('manual-positive').value='boat';
  context.byId('manual-negative').value='';
  context.byId('manual-style').value='mist';
  context.byId('asset-tags').value='lake';
  const save=()=>context.doImport('style');
  await save();
  assert.match(context.byId('manual-status').textContent,/目标库/);
  targetStyleLib.value='styles';
  await save();
  assert.equal(posts.length,0);
  assert.match(prompts[0],/Styles.*styles/);
  await save();
  assert.match(context.byId('manual-status').textContent,/interrupted/);
  assert.equal(context.byId('manual-style').value,'mist');
  await Promise.all([save(),save()]);
  await save();
  assert.equal(posts.length,2);
  assert.deepEqual(posts[0],posts[1]);
  assert.deepEqual(posts[1],{path:'/api/intake/prompts/save',body:{targets:['styles'],scope:'library',
    slug:'Sky',positive:'boat',negative:'',style_words:'mist',tags:['lake'],groups:[],image_b64:'image',keep_original:false}});
  assert.match(context.byId('manual-status').textContent,/复用/);
});

test('prompt rerun retains a lost-receipt warning over reload and gates a second submit',async()=>{
  const storage=new Map(),calls=[];
  const run=async (confirm,api)=>{
    const {context}=harness();
    Object.assign(context,{IS_STANDALONE:false,confirm,promptsStatus:{},sessionStorage:{
      setItem:(k,v)=>storage.set(k,v),getItem:k=>storage.get(k),removeItem:k=>storage.delete(k)
    },setStatus:(_,message)=>calls.push(message),api});
    vm.runInContext(readFileSync(join(__dirname,'../plugins/intake/static/app-styles.js'),'utf8'),context);
    context.byId('prompt-workflow').value='graph';
    await context.rerunPrompt({p:'text',n:'avoid'},new El('button'));
  };
  await run(()=>assert.fail(),async()=>{throw Error('lost');});
  assert.match(calls.at(-1),/任务中心/);
  assert.equal(storage.size,1);
  let count=0;
  const submit=async(_,opts)=>{count++;assert.equal(opts.body.n,'avoid');return {prompt_id:'queued'};};
  await run(()=>false,submit);
  assert.equal(count,0);
  await run(()=>true,submit);
  assert.equal(count,1);
  assert.equal(storage.size,0);
});

test('imageRelPath keeps legacy /api/image paths and rejects new proxy/temp routes',()=>{
  const {context}=harness();
  assert.equal(context.imageRelPath({url:'/api/image?path=album%2Fpic.png'}),'album/pic.png');
  assert.equal(context.imageRelPath({url:'/api/image?path=album%2Fpic.png',type:'output'}),'album/pic.png');
  assert.equal(context.imageRelPath({type:'temp',url:'/api/job/file?type=temp&filename=a.png&subfolder=%2F','filename':'a.png'}),'');
  assert.equal(context.imageRelPath({type:'output',url:'/api/job/file?type=output&filename=missing.png&subfolder=no','filename':'missing.png','subfolder':'no'}),'');
  assert.equal(context.imageRelPath({url:'/api/progress/preview?id=abc&rev=1','filename':'a.png'}),'');
  assert.equal(context.imageRelPath({url:'https://comfy.invalid/view?filename=a.png&type=temp','path':'album/x.png'}),'album/x.png');
  assert.equal(context.imageRelPath({subfolder:'album',filename:'y.png'}),'album/y.png');
});

test('genImageCard renders temp preview URL and disables local import/download',()=>{
  const {context,calls}=harness();
  const url='/api/job/file?type=temp&filename=prev.png&subfolder=';
  const card=context.genImageCard({type:'temp',preview:true,filename:'prev.png',name:'prev.png',url});
  const nodes=card.all();
  const img=nodes.find(e=>e.tag==='img');
  assert.ok(img);
  assert.equal(img.src,url);
  assert.equal(card.buttons('导入画风库')[0].disabled,true);
  assert.equal(card.buttons('导入提示词库')[0].disabled,true);
  assert.equal(card.buttons('下载')[0].disabled,true);
  assert.match(card.buttons('导入画风库')[0].title,/无法导入\/下载/);
  const preview=card.buttons('预览')[0];
  preview.listeners.click[0]();
  assert.deepEqual(calls.previews.slice(),[[url,'prev.png','task',preview]]);
  assert.equal(calls.downloads.length,0);
});

test('genImageCard keeps local output path actions and rejects unsafe external URLs',()=>{
  const {context,calls}=harness();
  const card=context.genImageCard({filename:'pic.png',url:'/api/image?path=album%2Fpic.png'});
  const img=card.all().find(e=>e.tag==='img');
  assert.equal(img.src,'/api/image?path=album%2Fpic.png');
  assert.equal(card.buttons('导入画风库')[0].disabled,false);
  card.buttons('下载')[0].listeners.click[0]();
  assert.deepEqual(calls.downloads,[['/api/intake/export?kind=image&path=album%2Fpic.png','pic.png']]);
  const remote=context.genImageCard({name:'remote',url:'https://evil.invalid/x.png'});
  assert.equal(remote.all().find(e=>e.tag==='img'),undefined);
  remote.buttons('预览')[0].listeners.click[0]();
  assert.equal(calls.previews.length,0);
  assert.match(calls.toasts.at(-1)[0],/没有可用地址/);
});
