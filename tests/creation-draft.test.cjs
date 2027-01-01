// Exercise the same workflow selector, desk, per-workflow archive and draft API as the main page.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scripts = ['workflow','desk','draft-tools','studio-edits'].map(name =>
  new vm.Script(readFileSync(join(__dirname,'../web/static',name+'.js'),'utf8'),{filename:name+'.js'}));
const ref = {scope:'example',resource_id:'r1',version:'v2'};
const record = (content={},revision=0,draft_id='main') => ({draft_id,revision,format_version:1,content});
const pause = () => new Promise(resolve=>setImmediate(resolve));
class RuntimeEvent {
  constructor(type,options={}){
    this.type=type;this.bubbles=options.bubbles!==false;this.defaultPrevented=false;this.propagationStopped=false;
  }
  preventDefault(){this.defaultPrevented=true;}
  stopPropagation(){this.propagationStopped=true;}
}

function service(...records) {
  const documents = new Map(records.map(row=>[row.draft_id,row]));
  const writes = [];
  async function api(path,options) {
    const url = new URL(path,'http://localhost');
    assert.equal(url.pathname,'/api/draft');
    if(!options) {
      const id = url.searchParams.get('draft_id');
      return structuredClone(documents.get(id) || record({},0,id));
    }
    assert.equal(options.method,'POST');
    const body = JSON.parse(options.body);
    writes.push(body);
    if(body.revision!==(documents.get(body.draft_id)?.revision||0)) {
      throw Object.assign(Error('草稿已更新'),{status:409,code:'draft_conflict'});
    }
    const result = {...body,revision:body.revision+1};
    documents.set(result.draft_id,result);
    return structuredClone(result);
  }
  return {api,writes,documents};
}

async function open(store,workflow='demo',options={}) {
  const elements = new Map(), callbacks = new Map(), timers = new Set(), parts = new Map();
  const state = {wf:null,detail:null};
  const fragmentCalls = [];
  let fragmentScope = 'scope-workbench', fragmentRows = [
    {id:1,category:'光影',text:'暖橙侧光'},
    {id:2,category:'服装',text:'银白外套'}
  ];
  let document;
  function makeNode(key,tag='DIV') {
    const node = {
      _key:key,tagName:String(tag).toUpperCase(),dataset:{},value:'',hidden:false,disabled:false,
      readOnly:false,children:[],style:{},attributes:{},listeners:{},parentNode:null,
      ownerDocument:document,isConnected:true,open:false,inert:false,scrollTop:0,
      selectionStart:0,selectionEnd:0,type:'',checked:false,
      classList:{contains:()=>false,toggle(){},add(){},remove(){}},
      append(...children){
        for(const child of children){
          if(child && typeof child==='object')child.parentNode=this;
          this.children.push(child);
        }
      },
      appendChild(child){this.append(child);return child;},
      add(item){(this.options??=[]).push(item);},
      replaceChildren(...children){
        for(const child of this.children)if(child)child.parentNode=null;
        this.children=[];this.append(...children);
      },
      remove(){
        if(!this.parentNode)return;
        const index=this.parentNode.children.indexOf(this);
        if(index>=0)this.parentNode.children.splice(index,1);
        this.parentNode=null;this.isConnected=false;
      },
      contains(other){for(let cursor=other;cursor;cursor=cursor.parentNode)if(cursor===this)return true;return false;},
      showModal(){this.open=true;},
      close(value){
        this.open=false;
        if(value!==undefined)this.returnValue=String(value);
        if(typeof this.onclose==='function')this.onclose(value);
        for(const fn of this.listeners?.close||[])fn({type:'close',target:this});
      },
      focus(){document.activeElement=this;this.dispatchEvent(new RuntimeEvent('focusin',{bubbles:true}));},
      click(){if(!this.disabled&&typeof this.onclick==='function')return this.onclick({});},
      setAttribute(name,value){this.attributes[name]=String(value);if(name==='id')this.id=value;else this[name]=String(value);},
      getAttribute(name){return Object.hasOwn(this.attributes,name)?this.attributes[name]:(this[name]??null);},
      querySelector(selector){return selector==='[data-k]'?this.children.find(child=>child?.dataset?.k!==undefined)||null:null;},
      querySelectorAll(){return [];},
      matches(selector){
        const parts=String(selector).split(',').map(value=>value.trim());
        return (this.id&&parts.some(value=>value==='#'+this.id))||
          (this.tagName==='TEXTAREA'&&this.dataset.k!==undefined&&parts.some(value=>value.includes('textarea[data-k]')));
      },
      closest(selector){
        for(let cursor=this;cursor;cursor=cursor.parentNode){
          if(selector==='[hidden]'&&cursor.hidden)return cursor;
          if(selector==='[data-fkey]'&&cursor.dataset?.fkey!==undefined)return cursor;
        }
        return null;
      },
      addEventListener(type,fn){
        (this.listeners[type]||=([])).push(fn);
        if(typeof this._key==='string')callbacks.set(this._key+' '+type,fn);
      },
      dispatchEvent(event){
        if(!event.target)event.target=this;
        for(let cursor=this;cursor;){
          event.currentTarget=cursor;
          if(typeof cursor['on'+event.type]==='function')cursor['on'+event.type](event);
          for(const fn of cursor.listeners?.[event.type]||[])fn(event);
          if(!event.bubbles||event.propagationStopped||cursor===document)break;
          cursor=cursor.parentNode||cursor.ownerDocument;
        }
        return !event.defaultPrevented;
      },
      setRangeText(replacement,start,end,mode='preserve'){
        const value=String(this.value??''),from=Math.max(0,Math.min(start,value.length)),to=Math.max(from,Math.min(end,value.length));
        this.value=value.slice(0,from)+replacement+value.slice(to);
        const caret=from+replacement.length;
        this.selectionStart=mode==='start'||mode==='select'?from:caret;
        this.selectionEnd=mode==='start'?from:caret;
      },
      setSelectionRange(start,end=start){this.selectionStart=start;this.selectionEnd=end;},
      checkVisibility(){
        if(this.hidden||this.disabled||!this.isConnected)return false;
        for(let cursor=this.parentNode;cursor;cursor=cursor.parentNode){
          if(cursor.hidden||cursor.style?.display==='none'||cursor.style?.visibility==='hidden')return false;
        }
        return true;
      },
      set textContent(value){this.text=String(value);for(const child of this.children)if(child)child.parentNode=null;this.children=[];},
      get textContent(){return (this.text||'')+this.children.map(child=>typeof child==='string'?child:(child?.textContent||'')).join('');}
    };
    let idValue=typeof key==='string'?key.replace(/^#/,''):'';
    Object.defineProperty(node,'id',{
      get:()=>idValue,
      set:value=>{
        idValue=String(value||'');
        if(idValue){elements.set('#'+idValue,node);elements.set(idValue,node);}
      }
    });
    if(idValue){elements.set('#'+idValue,node);elements.set(idValue,node);}
    return node;
  }
  const parents={
    '#positive':'#tab-gen','#negative':'#tab-gen','#promptParts':'#params','#params':'#tab-gen',
    '#promptBox':'#tab-gen','#genbar':'#tab-gen','#undoDraft':'#promptBox','#clearDraft':'#promptBox',
    '#promptFragmentOpen':'#promptBox'
  };
  function el(id) {
    if(!elements.has(id)){
      const tag=id==='#positive'||id==='#negative'?'TEXTAREA':id==='#promptFragmentOpen'||id==='#undoDraft'?'BUTTON':'DIV';
      const node=makeNode(id,tag);elements.set(id,node);
      if(parents[id])node.parentNode=el(parents[id]);
    }
    return elements.get(id);
  }
  const fields = new Map();
  function descendants(node){
    return node.children.flatMap(child=>child&&typeof child==='object'?[child,...descendants(child)]:[]);
  }
  document = {
    listeners:{},activeElement:null,
    createElement:tag=>makeNode(Symbol(),tag),
    getElementById:id=>el('#'+id),
    addEventListener(name,fn){
      (document.listeners[name]||=([])).push(fn);
      callbacks.set(name,fn);
    },
    querySelectorAll:selector=>{
      if(selector==='#params [data-k]') return [...fields.values()];
      if(selector==='#promptParts [data-k]'||selector==='#promptParts textarea[data-k]') return [...parts.values()];
      if(selector==='#params [data-fkey]') return descendants(el('#params')).filter(node=>node.dataset.fkey!==undefined);
      if(selector==='#promptParts [data-fkey]') return descendants(el('#promptParts')).filter(node=>node.dataset.fkey!==undefined);
      if(selector==='#positive,#negative,#promptParts textarea[data-k]') return [el('#positive'),el('#negative'),...parts.values()];
      if(selector==='#params select[data-k="mode"]') return [fields.get('mode')].filter(Boolean);
      if(selector==='[data-seed]') return [...fields.values()].filter(input=>'seed' in input.dataset);
      return [];
    },
    querySelector(selector){return document.querySelectorAll(selector)[0]||null;}
  };
  document.body=el('#body');document.activeElement=document.body;
  const context = vm.createContext({
    state,document,location:{origin:'http://localhost'},$:el,structuredClone,esc:String,
    confirm:()=>true,updateSubmit(){},Blob,Event:RuntimeEvent,
    agentBridgePanels:{ready:()=>true,localAdmin:()=>true},
    addEventListener:(name,fn)=>callbacks.set(name,fn),toast(){},
    setTimeout:fn=>{timers.add(fn);return fn;},clearTimeout:fn=>timers.delete(fn),
    async api(path,options){
      if(path.startsWith('/api/workflows?id=')){
        const id = decodeURIComponent(path.split('=')[1]);
        if(id==='missing') throw Error('工作流不存在');
        const detail={id,prompt_slot:'text',fields:[{key:'text',type:'textarea'},{key:'negative',type:'textarea'},
          {key:'seed',type:'seed'},{key:'noise',type:'seed'},{key:'image',type:'image'},
          {key:'enabled',type:'bool'},{key:'layers',type:'loras',node:'1',input:'loras'}]};
        if(id==='dual'){
          detail.variant_field='run_mode';
          detail.fields.push({key:'run_mode',type:'select',default:'dual'},{key:'style_words',type:'textarea'},
            {key:'moss',type:'loras',node:'2',input:'loras',variants:['dual','moss']},
            {key:'k2',type:'loras',node:'3',input:'loras',variants:['dual','k2']});
        }
        if(id==='fragments'){
          detail.variant_field='mode';
          detail.fields.push({key:'mode',type:'select',default:'a',choices:[{value:'a'},{value:'b'}]},
            {key:'positive_part',type:'textarea',section:'提示词'},
            {key:'negative_part',type:'textarea',section:'提示词'},
            {key:'variant_part',type:'textarea',section:'提示词',variants:['a']});
        }
        return detail;
      }
      if(path==='/api/studio/draft'){
        const {workflow,action} = JSON.parse(options.body);
        assert.equal(action,undefined);
        return {rev:0,fingerprint:'graph-'+workflow};
      }
      if(path.startsWith('/api/intake/prompts/fragments')){
        const url=new URL(path,'http://localhost');
        const body=options?.body?JSON.parse(options.body):{};
        fragmentCalls.push({path:url.pathname,method:options?.method,body});
        if(url.pathname==='/api/intake/prompts/fragments/save'){
          if(body.scope!==fragmentScope)throw Error('提示词片段库已切换，请刷新。');
          const duplicate=fragmentRows.some(row=>row.text===body.text&&row.category===body.category);
          if(!duplicate)fragmentRows.push({id:fragmentRows.length+1,category:body.category,text:body.text});
          return {created:!duplicate,scope:fragmentScope,item:fragmentRows.at(-1)};
        }
        const query=String(body.q||'').toLowerCase(),category=String(body.category||'');
        const offset=Number(body.offset||0),limit=Number(body.limit||24);
        const matches=fragmentRows.filter(row=>(!category||row.category===category)&&
          (!query||row.text.toLowerCase().includes(query)));
        return {scope:fragmentScope,items:matches.slice(offset,offset+limit),total:matches.length,
          categories:['光影','服装','表情','构图']};
      }
      return store.api(path,options);
    }
  });
  context.Option=class Option{
    constructor(text='',value){this.text=String(text);this.value=value===undefined?String(text):String(value);}
  };
  context.taskElement=(tag,cls,text)=>{
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text!=null)node.textContent=text;
    return node;
  };
  context.taskButton=(text,cls,onclick)=>{
    const node=context.taskElement('button',cls,text);
    node.type='button';node.onclick=onclick;
    return node;
  };
  const localStore=new Map(Object.entries(options.storage||{}));
  context.localStorage={
    getItem:key=>localStore.has(key)?localStore.get(key):null,
    setItem:(key,value)=>localStore.set(key,String(value)),
    removeItem:key=>localStore.delete(key),
    clear:()=>localStore.clear(),
  };
  context.window=context;
  for(const script of scripts) script.runInContext(context);
  // Only replace the HTML builder. Use actual switch, apply, collect and LoRA paths.
  context.renderParams = detail=>{
    fields.clear();parts.clear(),el('#promptParts').replaceChildren();
    for(const f of detail.fields.slice(2)){
      if(f.type==='loras') continue;
      if(f.type==='textarea'&&f.section==='提示词'){
        const group=document.createElement('div');group.dataset.fkey=f.key;
        const input=document.createElement('textarea');input.dataset.k=f.key;
        group.append(input);el('#promptParts').append(group);parts.set(f.key,input);continue;
      }
      const input=document.createElement(f.type==='select'?'SELECT':f.type==='textarea'?'TEXTAREA':'INPUT');
      input.dataset.k=f.key;
      if(f.type==='select'){
        input.value=f.default;
        input.options=(f.choices||['dual','moss','k2'].map(value=>({value}))).map(row=>({...row}));
      }
      if(f.type==='seed') {
        input.dataset.seed='';input.value='1';
        const lock=el(f.key+'-lock');input.parentElement={querySelector:()=>lock};
      }
      if(f.type==='bool'){input.type='checkbox';input.checked=false;}
      fields.set(f.key,input);
    }
    el('#positive').value='default';el('#negative').value='';context.setEmptyNegative();
  };
  el('#copies').value='1';el('#seedPlan').value='fixed';
  el('#instanceSel').value='instance-a';
  if(options.fragments){
    new vm.Script(readFileSync(join(__dirname,'../plugins/intake/static/prompt-fragments.js'),'utf8'),
      {filename:'prompt-fragments-ui.js'}).runInContext(context);
    new vm.Script(readFileSync(join(__dirname,'../web/static/prompt-fragments.js'),'utf8'),
      {filename:'prompt-fragments.js'}).runInContext(context);
  }
  if(workflow) await context.selectWf(workflow);
  assert.equal(state.wf,workflow);
  function action(label){
    const button=el('#promptBox').children.at(-1).children.find(child=>child.textContent===label);
    assert.ok(button,label);
    return button.onclick();
  }
  return {context,state,el,fields,parts,callbacks,timers,action,draft:context.MimiDraft,document,fragmentCalls};
}

test('select a workflow, save an incomplete edit, reopen and retain seeds, images, selections and LoRA state',async()=>{
  const store=service(), a=await open(store);
  await assert.rejects(a.draft.save(),/就绪/);
  await a.draft.ready();
  await a.context.selectWf('paint');
  a.el('#positive').value=' fixture ';
  a.context.setEmptyNegative('negative');
  a.fields.get('seed').value='18446744073709551615';
  a.fields.get('noise').dataset.fixed='1';
  a.fields.get('enabled').checked=true;
  a.fields.get('image').value='refs/a.png';
  a.el('#copies').value='20';a.el('#seedPlan').value='step';
  a.state.loraStack.push({name:'sample.safetensors',strength:0.1,clipStrength:0,active:true,
    trigger:{enabled:true,words:['one','two'],disabled:['two']}});
  a.state.loraDirty=true;
  a.state.componentChanges={studio_component_1:'test'};
  const selected={material:'r1'};
  a.draft.apply({materials:[ref],references:[ref],selected},a.draft.snapshot());
  selected.material='changed';
  const [saved,duplicate]=await Promise.all([a.draft.save(),a.draft.save()]);
  assert.deepEqual({...saved},{draft_id:'main',revision:1});
  assert.deepEqual(saved,duplicate);
  assert.equal(store.writes.length,1);
  const b=await open(store);
  await b.draft.ready();
  assert.equal(b.state.wf,'paint');
  assert.equal(b.el('#positive').value,' fixture ');
  assert.equal(b.el('#seedPlan').value,'step');assert.equal(b.el('#copies').value,'20');
  assert.equal(b.fields.get('noise').dataset.fixed,'1');assert.equal(b.el('noise-lock')['aria-pressed'],'true');
  const params=structuredClone(b.context.collectParams(true));
  assert.equal(params.negative,'');assert.equal(params.image,'refs/a.png');assert.equal(params.enabled,true);
  assert.equal(params.seed,'18446744073709551615');assert.equal(params.layers[0].clipStrength,0);
  assert.deepEqual(params.__studio_words,['one']);
  assert.equal(b.state.componentChanges.studio_component_1,'test');
  const content=b.draft.snapshot().content;
  assert.deepEqual(content.materials,[ref]);assert.deepEqual(content.references,[ref]);
  assert.deepEqual(content.selected,{material:'r1'});
});

test('draws survive save, reopen, removal and undo, including legacy records and nonzero batch positions',async()=>{
  const store=service(), h=await open(store);
  await h.draft.ready();
  const legacy=structuredClone(require('../docs/contracts-v1.json').draw.result);
  const preview=h.draft.snapshot();
  const sample={...legacy,count:3,strategy_provider:'example',items:[{...legacy.items[0],position:2,provider:'pack'}]};
  for(const draw of [{...sample,ticket:'stale'}, {...sample,draw_seed:2**53},
    {...sample,items:[{...sample.items[0],resource:{scope:'s'}}]},
    {...sample,items:[...sample.items,{...sample.items[0],position:1}]}]){
    assert.throws(()=>h.draft.apply({draw,params:{text:'invalid'}},preview),/抽取结果/);
    assert.equal(h.el('#positive').value,'default');
  }
  h.draft.apply({draw:sample,params:{text:'chosen'}},preview);
  assert.throws(()=>h.draft.checkPreview(preview),/变化/);
  sample.items[0].text='edited elsewhere';
  await h.draft.save();
  const second=await open(store);
  await second.draft.ready();
  const frozen=second.draft.snapshot().content.draw;
  assert.equal(frozen.count,1);
  assert.equal(frozen.original_position,2);
  assert.deepEqual(frozen.items,[{...legacy.items[0],position:0,provider:'pack'}]);
  second.draft.apply({draw:null},second.draft.snapshot());
  await second.draft.save();
  assert.equal(second.draft.snapshot().content.draw,undefined);
  second.el('#undoDraft').onclick();
  assert.deepEqual(second.draft.snapshot().content.draw,frozen);
  second.draft.apply({draw:legacy},second.draft.snapshot());
  assert.deepEqual(second.draft.snapshot().content.draw,legacy);
});

test('autosave coalesces edits, retains unknown fields and is independent of the opt-in workflow archive',async()=>{
  const store=service(record({workflow:'demo',params:{seed:101,future:{x:5}},extension:{custom:true}},3));
  const h=await open(store);
  assert.equal(h.fields.get('seed').value,'1');
  await h.draft.ready();
  assert.equal(h.fields.get('seed').value,'101');
  for(const value of ['one','two']){
    h.el('#positive').value=value;
    h.callbacks.get('#tab-gen input')();
  }
  assert.equal(h.timers.size,1);assert.equal(store.writes.length,0);
  for(const timer of h.timers) timer();
  await pause();
  const body=store.writes[0];
  assert.equal(body.revision,3);assert.equal(body.content.params.text,'two');
  assert.deepEqual(body.content.extension,{custom:true});assert.deepEqual(body.content.params.future,{x:5});
  assert.equal(store.writes.length,1);
});

test('preview is detached, edits and locks invalidate old replies, invalid patches are atomic and valid patches can be undone',async()=>{
  const h=await open(service());await h.draft.ready();
  const pending=h.draft.snapshot();
  pending.content.params.text='external';
  assert.equal(h.el('#positive').value,'default');
  h.fields.get('noise').dataset.fixed='1';
  assert.throws(()=>h.draft.apply({params:{text:'late'}},pending),/变化/);
  const preview=h.draft.snapshot();
  assert.throws(()=>h.draft.apply({params:{text:'new',noise:'13'}},preview),/固定/);
  assert.throws(()=>h.draft.apply({params:{image:'../outside.png'}},preview),/相对/);
  assert.throws(()=>h.draft.apply({references:[{resource_id:'r1'}]},preview),/来源/);
  assert.throws(()=>h.draft.apply({params:{text:'new',unknown:'bad'}},preview));
  assert.equal(h.el('#positive').value,'default');
  h.draft.apply({params:{text:'approved'},materials:[ref]},preview);
  assert.equal(h.el('#positive').value,'approved');
  h.el('#undoDraft').onclick();
  assert.equal(h.el('#positive').value,'default');
  assert.equal(h.draft.snapshot().content.materials,undefined);
  assert.throws(()=>h.draft.apply({params:{text:'late'}},preview),/变化/);
});

const layer={name:'A.safetensors',strength:0.700001,clipStrength:0.5,active:true};
const muted={name:'B.safetensors',strength:0,clipStrength:-0.2,active:false};
const recipe={scope:'S',recipe_id:'R',version:'V'};

function sourceGroup(stage,order,active){
  const stack=Array.from({length:16},(_,i)=>({
    ...layer,version:stage+'-'+i,active:i%3!==1,strength:i/17,clipStrength:i<2?0:-i/19
  }));
  stack[15]={...stack[0]};
  return {stage,order,active,version:'archive-v2',stack};
}

test('dual groups keep independent switches, duplicate versions and precision through editing, undo and reopen',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  const moss=sourceGroup('MOSS',1,false),k2=sourceGroup('K2',0,true);
  const source=structuredClone({k2,moss});
  const applied=h.draft.apply({loraDrafts:source,selected:recipe},h.draft.snapshot());
  assert.equal(h.draft.loraGroups,1);
  for(const [key,group] of Object.entries(source)){
    const saved=applied.content.loraDrafts[key];
    assert.deepEqual(saved,{...group,target:saved.target,dirty:true});
  }
  const wire=group=>group.stack.map(({version,...row})=>({...row,active:group.active&&row.active}));
  assert.deepEqual(structuredClone(h.draft.loraParams(moss)),wire(moss));
  assert.deepEqual(structuredClone(h.context.collectParams(true).k2),wire(k2));
  assert.deepEqual(structuredClone(h.context.collectParams(true).moss),wire(moss));
  h.context.activateLoraField('moss',h.state.detail);
  const toggle=h.el('#loraGroupToggle');
  assert.equal(toggle['aria-checked'],'false');
  const controls={};
  h.el('#loraMini').querySelectorAll=()=>[{dataset:{i:'3'},querySelector:key=>controls[key]??={}}];
  h.context.renderLoraEditor();
  controls['[data-role=strength]'].oninput({target:{value:'0.87654321012345'}});
  controls['[data-role=active]'].onchange({target:{checked:false}});
  h.context.StudioEdits.seed(h.state.loraStack[0],['hidden'],true);
  const edited=h.draft.snapshot().content;
  assert.deepEqual(edited.loraDrafts.k2,applied.content.loraDrafts.k2);
  assert.equal(edited.loraDrafts.moss.stack[3].strength,0.87654321012345);
  assert.equal(edited.loraDrafts.moss.stack[3].active,false);
  assert.equal(edited.loraDrafts.moss.stack[0].active,true);
  assert.equal(h.context.collectParams(true).__studio_words,undefined);
  assert.deepEqual(source,{k2,moss});
  toggle.onclick();
  assert.equal(toggle['aria-checked'],'true');
  assert.deepEqual([...h.context.collectParams(true).__studio_words],['hidden']);
  assert.equal(h.context.collectParams(true).moss[3].active,false);
  h.el('#undoDraft').onclick();
  assert.deepEqual(h.draft.snapshot().content,edited);
  await h.draft.save();
  const next=await open(store);await next.draft.ready();
  assert.deepEqual(next.draft.snapshot().content,edited);
  assert.equal(next.el('#loraGroupToggle')['aria-checked'],'false');
  assert.ok(next.context.collectParams(true).moss.every(row=>!row.active));
  next.el('#loraGroupToggle').onclick();
  const params=structuredClone(next.context.collectParams(true));
  assert.deepEqual(params.k2,wire(k2));
  const expected=wire({...moss,active:true});
  expected[3].strength=0.87654321012345;expected[3].active=false;
  assert.deepEqual(params.moss,expected);
});

function workshopBridge(h){
  const ctx=h.context;
  let reply,admin=true;
  const child={location:{pathname:'/plugin/creative_studio/'},postMessage:m=>{reply=m;}};
  const frame={contentWindow:child};
  ctx.document.getElementById=id=>id==='panelFrame'?frame:h.el('#'+id);
  ctx.location={origin:'http://localhost'};
  ctx.crypto=require('node:crypto');
  Object.assign(ctx.agentBridgePanels,{current:()=> 'creative_studio',generation:()=>3,localAdmin:()=>admin});
  vm.runInContext(readFileSync(join(__dirname,'../web/static/creative-bridge.js'),'utf8'),ctx);
  async function message(action,body={}){
    reply=null;
    await h.callbacks.get('message')({source:child,origin:ctx.location.origin,data:{type:'bridge.request',action,...body}});
    return reply;
  }
  const inspect=async()=> (await message('creative.inspect',{editStack:true})).data;
  return {inspect,message,revoke:()=>{admin=false;}};
}

test('workshop fill writes the visible negative field or inherits it, with one undo and no partial edits',async()=>{
  const h=await open(service(),'dual');await h.draft.ready();
  const {context:ctx,state,fields}=h;
  const {inspect,message}=workshopBridge(h);
  ctx.agentBridgePanels.openTab=tab=>assert.equal(tab,'gen');
  const standard=state.detail.fields.find(f=>f.key==='negative');
  Object.assign(standard,{node:'1',input:'negative'});
  const neg=h.el('#negative');neg.value='standard';
  const fill=(ticket,negative)=>message('creative.fill',{ticket,text:'scene',negative});
  const info=await inspect();
  assert.deepEqual([...info.negativeTarget],['negative','1','negative']);
  assert.equal((await fill(info.ticket,'new')).ok,true);
  assert.equal(ctx.collectParams().negative,'new');
  h.el('#undoDraft').onclick();
  assert.equal(neg.value,'standard');

  state.detail.negative_slot='avoid';
  const field={key:'avoid',type:'text',node:'1',input:'exclude',variants:['dual','moss'],targets:{dual:{node:'2'}}};
  state.detail.fields.push(field);
  const custom=h.el('avoid');custom.dataset.k='avoid';custom.value='old';fields.set('avoid',custom);
  const current=await inspect();
  assert.deepEqual([...current.negativeTarget],['avoid','2','exclude']);
  assert.equal((await fill(current.ticket,'  ')).ok,true);
  assert.equal(custom.value,'old');
  h.el('#undoDraft').onclick();
  const {ticket}=await inspect();
  assert.equal((await fill(ticket,'updated')).ok,true);
  assert.equal(ctx.collectParams().avoid,'updated');
  assert.equal(ctx.collectParams().negative,'standard');
  assert.equal((await fill(ticket,'again')).ok,false);
  h.el('#undoDraft').onclick();
  assert.equal(custom.value,'old');
  const original=h.el('#positive').value;
  const stale=await inspect();
  fields.get('run_mode').value='k2';
  assert.equal((await fill(stale.ticket,'changed')).ok,false);
  assert.equal((await inspect()).negativeTarget,null);
  fields.get('run_mode').value='moss';
  assert.deepEqual([...(await inspect()).negativeTarget],['avoid','1','exclude']);
  for(const change of [{hidden:true},{virtual:true},{input:'negative'},{type:'seed'}]){
    const saved={...field};
    Object.assign(field,change);
    const inactive=await inspect();
    assert.equal(inactive.negativeTarget,null);
    assert.match((await fill(inactive.ticket,'rejected')).error,/反向/);
    for(const key of Object.keys(change))field[key]=saved[key];
  }
  assert.equal(h.el('#positive').value,original);
  assert.equal(custom.value,'old');
});

test('a reversed workshop group replaces only its target and remains bypassed after reopen',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  const {context:ctx,state}=h;
  const {inspect,message}=workshopBridge(h);
  h.draft.apply({loraDrafts:{k2:sourceGroup('k2',0,true),moss:sourceGroup('old',0,true)}},h.draft.snapshot());
  ctx.activateLoraField('moss',state.detail);
  ctx.StudioEdits.seed(state.loraStack[12],['old'],true);
  const before=h.draft.snapshot().content;
  const {stack,...group}=sourceGroup('moss',1,false);
  group.source={scope:'library',recipe_id:'history',version:'past',revision:3};
  stack[12].trigger={enabled:true,words:['SOURCE12','skip'],disabled:['skip']};
  stack[0].trigger={enabled:false,words:['SOURCE0'],disabled:[]};
  const patch={ticket:(await inspect()).ticket,group,items:stack,origins:stack.map(()=>null)};
  const apply=data=>message('creative.lora',{...patch,...data});
  assert.ok((await apply()).ok);
  const after=h.draft.snapshot().content;
  assert.deepEqual(after.loraDrafts.moss,{...group,stack,dirty:true,target:before.loraDrafts.moss.target});
  assert.deepEqual(after.loraDrafts.k2,before.loraDrafts.k2);
  assert.equal(h.el('#loraGroupToggle')['aria-checked'],'false');
  assert.equal((await apply()).ok,false);
  await h.draft.save();
  const next=await open(store);await next.draft.ready();
  assert.deepEqual(next.draft.snapshot().content,after);
  const params=next.context.collectParams(true);
  assert.equal(params.moss.length,16);
  assert.ok(params.moss.every(row=>!row.active&&Object.keys(row).length===4));
  assert.equal(params.k2.filter(row=>row.active).length,11);
  assert.equal(params.__studio_words,undefined);
  next.el('#loraGroupToggle').onclick();
  assert.deepEqual([...next.context.collectParams(true).__studio_words],['SOURCE12']);
  h.el('#undoDraft').onclick();
  assert.deepEqual(h.draft.snapshot().content,before);
  patch.ticket=(await inspect()).ticket;
  const field=state.detail.fields.find(f=>f.key==='moss');
  field.lora_model_only=true;
  assert.match((await apply()).error,/CLIP/);
  delete field.lora_model_only;
  for(const bad of [{group:{active:0}},{group:{source:{version:42}}},{group:{target:'k2'}},
    {origins:stack.map((_,i)=>i)},{items:[{...layer,trigger:{words:['x'],disabled:['y']}}],origins:[null]}]){
    assert.equal((await apply(bad)).ok,false);
    assert.deepEqual(h.draft.snapshot().content,before);
  }
  assert.ok((await apply({group:{},items:[layer],origins:[null]})).ok);
  assert.deepEqual(h.draft.snapshot().content.loraDrafts.moss,{stack:[layer],dirty:true,target:before.loraDrafts.moss.target});
});

test('workshop edits keep the exact duplicate row, guard the draft and survive undo and reopen',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  const {context:ctx,state}=h;
  const moss=sourceGroup('MOSS',1,false),k2=sourceGroup('K2',0,true);
  h.draft.apply({loraDrafts:{k2,moss}},h.draft.snapshot());
  ctx.activateLoraField('moss',state.detail);
  ctx.StudioEdits.seed(state.loraStack[0],['first'],true);
  ctx.StudioEdits.seed(state.loraStack[1],['second'],true);
  const before=h.draft.snapshot().content;
  const {inspect,message,revoke}=workshopBridge(h);
  const {ticket,stack}=await inspect();
  assert.equal(stack[1].version,'MOSS-1');
  const items=stack.slice(1);
  items[0].strength=0.375;
  const patch={ticket,items,origins:items.map((_,i)=>i+1)};
  assert.equal((await message('creative.lora',{...patch,origins:items.map(()=>1)})).ok,false);
  assert.deepEqual(h.draft.snapshot().content,before);
  assert.ok((await message('creative.lora',patch)).ok);
  assert.equal((await message('creative.lora',patch)).ok,false);
  const after=h.draft.snapshot().content;
  assert.deepEqual(after.loraDrafts.k2,before.loraDrafts.k2);
  assert.deepEqual(after.loraDrafts.moss.stack[0],{...before.loraDrafts.moss.stack[1],strength:0.375});
  assert.ok(ctx.collectParams(true).moss.every(r=>!r.active && !r.version && !r.trigger));
  await h.draft.save();
  const reopened=await open(store);await reopened.draft.ready();
  assert.deepEqual(reopened.draft.snapshot().content,after);
  h.el('#undoDraft').onclick();
  assert.deepEqual(h.draft.snapshot().content,before);
  patch.ticket=(await inspect()).ticket;
  state.loraStack[1].version='other';
  assert.equal((await message('creative.lora',patch)).ok,false);
  patch.ticket=(await inspect()).ticket;
  ctx.activateLoraField('k2',state.detail);
  assert.equal((await message('creative.lora',patch)).ok,false);
  patch.ticket=(await inspect()).ticket;
  revoke();
  assert.equal((await message('creative.lora',patch)).ok,false);
});

test('single group bypass overrides defaults without changing row switches or reviving old source metadata',async()=>{
  const store=service(),h=await open(store);await h.draft.ready();
  h.state.detail.fields.at(-1).default_items=[layer,muted];
  h.context.renderLoraMini(h.state.detail);
  assert.equal(h.context.collectParams(true).layers,undefined);
  h.el('#loraGroupToggle').onclick();
  assert.deepEqual(structuredClone(h.context.collectParams(true).layers),[{...layer,active:false},muted]);
  assert.deepEqual(structuredClone(h.state.loraStack),[layer,muted]);
  const group=sourceGroup('solo',0,true);
  h.draft.apply({loraDrafts:{layers:group}},h.draft.snapshot());await h.draft.save();
  const entry=store.documents.get('main');entry.content.loraDrafts.layers.extension={future:1};
  const next=await open(store);await next.draft.ready();
  next.draft.apply({loraDrafts:{layers:{stack:[muted]}}},next.draft.snapshot());
  await next.context.selectWf('dual');await next.draft.save();
  await next.context.selectWf('demo');
  await next.draft.save();
  const saved=store.documents.get('main').content.loraDrafts.layers;
  assert.deepEqual(saved.extension,{future:1});assert.deepEqual(saved.stack,[muted]);
  for(const key of ['version','stage','order'])assert.equal(saved[key],undefined);
  next.el('#undoDraft').onclick();
  assert.deepEqual(next.draft.snapshot().content.loraDrafts.layers,entry.content.loraDrafts.layers);
});

test('invalid group or row provenance rejects the whole recall before changing the editor',async()=>{
  const h=await open(service(),'dual');await h.draft.ready();
  const preview=h.draft.snapshot();
  for(const bad of [{active:0},{active:'false'},{order:-1},{order:1.1},{stage:' '},{version:null},
    {stack:[{...layer,version:42}]},{stack:[{...layer,version:''}]}]){
    assert.throws(()=>h.draft.apply({params:{text:'bad'},loraDrafts:{moss:{stack:[layer]},k2:{stack:[layer],...bad}}},preview),/LoRA/);
    assert.deepEqual(h.draft.snapshot(),preview);
  }
  assert.equal(h.el('#undoDraft').disabled,true);
});

test('batch row controls never enable a bypassed group and restore defaults can be undone',async()=>{
  const h=await open(service());await h.draft.ready();
  const group=sourceGroup('solo',0,false);
  h.draft.apply({loraDrafts:{layers:group}},h.draft.snapshot());
  const click=op=>h.el('#loraBatch').onclick({target:{dataset:{op}}});
  click('enable');
  assert.ok(h.state.loraStack.every(row=>row.active));
  assert.ok(h.context.collectParams(true).layers.every(row=>!row.active));
  const before=h.draft.snapshot();
  click('clear');
  assert.equal(h.state.loraStack.length,0);
  assert.equal(h.state.loraDrafts.layers.active,false);
  h.el('#undoDraft').onclick();assert.deepEqual(h.draft.snapshot(),before);
  click('restore');
  assert.equal(h.context.collectParams(true).layers,undefined);
  assert.equal(h.el('#loraGroupToggle')['aria-checked'],'true');
  h.el('#undoDraft').onclick();assert.deepEqual(h.draft.snapshot(),before);
});

test('a single-stage edit in a dual workflow leaves the other stage intact across modes and sessions',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  const k2=sourceGroup('K2',0,false),moss=sourceGroup('MOSS',1,true);
  const pair=h.draft.apply({loraDrafts:{moss,k2}},h.draft.snapshot());
  h.fields.get('run_mode').value='moss';h.context.applyVariantVisibility(h.state.detail);
  const single=h.draft.snapshot();
  assert.throws(()=>h.draft.apply({loraDrafts:{k2}},single),/LoRA/);
  moss.stack[4].clipStrength=0.123456789;
  h.draft.apply({loraDrafts:{moss}},single);
  assert.equal(h.context.collectParams(true).k2,undefined);
  await h.draft.save();
  const next=await open(store);await next.draft.ready();
  assert.equal(next.context.collectParams(true).moss[4].clipStrength,0.123456789);
  assert.equal(next.context.collectParams(true).k2,undefined);
  next.fields.get('run_mode').value='dual';next.context.applyVariantVisibility(next.state.detail);
  assert.deepEqual(next.draft.snapshot().content.loraDrafts.k2,pair.content.loraDrafts.k2);
  assert.ok(next.context.collectParams(true).k2.every(row=>!row.active));
});

test('a model-only target refuses a versioned dual-weight group and retains the source and current draft',async()=>{
  const h=await open(service(),'dual');await h.draft.ready();
  h.state.detail.fields.at(-1).lora_model_only=true;
  const source=sourceGroup('K2',1,false),preview=h.draft.snapshot();
  assert.throws(()=>h.draft.apply({loraDrafts:{moss:{stack:[layer]},k2:source}},preview),/CLIP/);
  assert.deepEqual(h.draft.snapshot(),preview);
  assert.deepEqual(source,sourceGroup('K2',1,false));
});

function recipePanel(h){
  const doc={URL:'http://localhost/plugin/style/'};
  h.context.location={origin:'http://localhost'};
  h.el('#instanceSel').value='local';
  h.el('#quickSections [data-jump="loraCard"]').click=()=>{};
  Object.assign(h.el('#panelFrame'),{contentDocument:doc,dataset:{panelUrl:'/plugin/style/'}});
  Object.assign(h.context.agentBridgePanels,{current:()=>'style',generation:()=>1,openTab:tab=>assert.equal(tab,'gen')});
  return ()=>h.context.beginStyleRecipe(doc,h.state.wf,'local');
}

test('parameter recipe only changes the chosen group, retaining its switch and the other stage through reopen',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  const begin=recipePanel(h);
  const groups={moss:sourceGroup('MOSS',0,true),k2:sourceGroup('K2',1,false)};
  h.draft.apply({loraDrafts:groups},h.draft.snapshot());await h.draft.save();
  const original=h.draft.snapshot().content;
  const plan={target:'k2',has_stack:true,lora:[layer,muted,layer],params:{style_words:'Ink'},dry_run:true};
  const desk=begin();
  assert.equal(desk.groups.find(g=>g.key==='k2').active,false);
  assert.throws(()=>desk.check(plan,'absent'),/管理器/);
  desk.check(plan,'k2');
  assert.deepEqual(h.draft.snapshot().content,original);
  await desk.finish(plan,true);
  const content=h.draft.snapshot().content;
  assert.deepEqual(content.loraDrafts.moss,original.loraDrafts.moss);
  assert.deepEqual(content.loraDrafts.k2.stack,plan.lora);
  assert.equal(content.loraDrafts.k2.active,false);
  assert.equal(content.loraDrafts.k2.version,undefined);
  assert.equal(content.loraActiveKey,'k2');
  assert.ok(h.context.collectParams(true).k2.every(row=>!row.active));
  const next=await open(store,'dual');await next.draft.ready();
  assert.deepEqual(next.draft.snapshot().content,content);
  h.el('#undoDraft').onclick();
  assert.deepEqual(h.draft.snapshot().content,original);
});

test('draw and parameter recipe share revision checks and preserve frozen sources through undo',async()=>{
  const store=service(), h=await open(store,'dual');
  await h.draft.ready();
  const doc={URL:'http://localhost/plugin/extractor/'};
  h.context.location={origin:'http://localhost'};
  h.el('#instanceSel').value='local';
  Object.assign(h.el('#panelFrame'),{contentDocument:doc,dataset:{panelUrl:'/plugin/extractor/'}});
  Object.assign(h.context.agentBridgePanels,{current:()=>'extractor',generation:()=>1,openTab:tab=>assert.equal(tab,'gen')});
  const draw=require('../docs/contracts-v1.json').draw.result;
  const selection=h.context.beginDrawDraft(doc);
  await selection.apply({draw,params:{text:'chosen'}});
  assert.throws(()=>selection.check(),/变化/);
  const original=h.draft.snapshot().content;
  const begin=recipePanel(h);
  const plan={target:'k2',has_stack:true,lora:[layer],params:{text:'ink'},dry_run:true};
  await begin().finish(plan,true);
  assert.deepEqual(store.documents.get('main').content.draw,draw);
  assert.equal(h.el('#positive').value,'ink');
  h.el('#undoDraft').onclick();
  assert.deepEqual(h.draft.snapshot().content,original);
  await h.draft.save();
  assert.deepEqual(store.documents.get('main').content.draw,draw);
});

test('default sync refreshes the workflow and desk undo submits the original stack over the new default',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  const begin=recipePanel(h);
  h.el('#positive').value='pilot';
  h.fields.get('seed').value='777';
  h.draft.apply({loraDrafts:{moss:sourceGroup('MOSS',0,false)}},h.draft.snapshot());
  await h.draft.save();
  const original=h.draft.snapshot().content;
  const api=h.context.api;
  h.context.api=async(path,options)=>{
    const result=await api(path,options);
    if(path==='/api/studio/draft') result.fingerprint='after';
    if(path.startsWith('/api/workflows?')) result.fields.at(-1).default_items=[layer];
    return result;
  };
  const plan={has_stack:true,target:'k2',lora:[layer],params:{text:'ink'},changed:true,undo_id:'one'};
  await begin().finish(plan,true);
  const saved=store.documents.get('main').content;
  assert.equal(saved.fingerprint,'after');
  assert.equal(saved.params.text,'ink');
  assert.equal(saved.params.seed,'777');
  assert.deepEqual(saved.loraDrafts.moss,original.loraDrafts.moss);
  h.el('#undoDraft').onclick();
  assert.deepEqual(structuredClone(h.context.collectParams(true).k2),[]);
  assert.equal(h.el('#positive').value,'pilot');
});

test('parameter recipe rejects stale tickets, pinned fields and late instance switches',async()=>{
  const h=await open(service());await h.draft.ready();
  const begin=recipePanel(h),plan={target:'layers',has_stack:true,lora:[layer],params:{text:'ink'},dry_run:true};
  h.fields.get('seed').dataset.fixed='1';
  assert.throws(()=>begin().check({...plan,params:{seed:1}},'layers'),/固定/);
  const edited=begin();h.el('#positive').value='new';
  await assert.rejects(edited.finish(plan,true),/变化/);
  const switched=begin();h.el('#instanceSel').value='elsewhere';
  await assert.rejects(switched.finish(plan,true),/实例/);
  h.el('#instanceSel').value='local';
  const hidden=begin();h.el('#panelHost').hidden=true;
  await assert.rejects(hidden.finish(plan,true),/面板/);
  assert.equal(h.el('#positive').value,'new');
  assert.equal(h.state.loraStack.length,0);
});

test('a style recall edits only requested groups, keeping order, duplicates and pinned inputs through one undo',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  h.fields.get('seed').value='18446744073709551615';h.fields.get('seed').dataset.fixed='1';
  h.el('#positive').value='character';
  const original={...layer,trigger:{enabled:true,words:['first'],disabled:[]}};
  h.state.loraStack.push(original);
  h.context.activateLoraField('k2',h.state.detail);
  const preview=h.draft.snapshot(),sibling=h.draft.snapshot();
  const moss=[layer,muted,{...layer,strength:0.7000000000001}];
  const patch=structuredClone({params:{style_words:'ink'},selected:recipe,
    loraDrafts:{moss:{stack:moss},k2:{stack:[muted]}}});
  const updated=h.draft.apply(patch,preview);
  patch.loraDrafts.moss.stack[0].strength=5;
  updated.content.loraDrafts.k2.stack.length=0;
  const params=structuredClone(h.context.collectParams(true));
  assert.deepEqual(params.moss,moss);assert.deepEqual(params.k2,[muted]);
  assert.equal(params.text,'character');assert.equal(params.seed,'18446744073709551615');
  assert.equal(params.style_words,'ink');assert.equal(params.layers,undefined);
  assert.deepEqual(params.__studio_words,['first']);
  assert.equal(h.state.loraDrafts.layers.stack[0],original);
  assert.equal(h.state.loraActiveKey,'k2');assert.equal(h.state.loraDirty,true);
  assert.equal(h.state.loraDrafts.moss.dirty,true);assert.deepEqual(updated.content.selected,recipe);
  assert.equal(h.timers.size,1);assert.equal(store.writes.length,0);
  h.el('#undoDraft').onclick();
  assert.deepEqual(h.draft.snapshot(),preview);assert.equal(h.el('#undoDraft').disabled,true);
  assert.throws(()=>h.draft.apply(patch,sibling),/变化/);
});

test('work parameters, a cleared group and a versioned reference survive desktop close and reopen',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  h.context.activateLoraField('moss',h.state.detail);
  h.state.loraStack.push({...layer});h.state.loraDirty=true;
  const patch={params:{text:'scene',run_mode:'dual',seed:'18446744073709551615',enabled:true},
    loraDrafts:{moss:{stack:[]},k2:{stack:[layer,muted]}},references:[ref],selected:{job_id:'work'}};
  const updated=h.draft.apply(patch,h.draft.snapshot());
  assert.deepEqual(structuredClone(h.context.collectParams(true).moss),[]);
  const replies=[];
  h.context.top=h.context;
  h.context.location={origin:'http://localhost',pathname:'/'};
  h.context.chrome={webview:{postMessage:value=>replies.push(value)}};
  h.context.MimiJobs={beforeClose:async()=>({accepted:true,active:false})};
  const close=vm.runInContext(readFileSync(join(__dirname,'../companions/desktop/before-close.js'),'utf8'),h.context);
  await close('http://localhost','challenge');
  assert.deepEqual(replies,['close-result challenge idle']);assert.equal(store.writes.length,1);
  const reopened=await open(store);await reopened.draft.ready();
  assert.equal(reopened.state.wf,'dual');assert.equal(reopened.state.loraActiveKey,'moss');
  const params=structuredClone(reopened.context.collectParams(true));
  assert.deepEqual(params.moss,[]);assert.deepEqual(params.k2,[layer,muted]);
  assert.equal(params.seed,patch.params.seed);assert.equal(params.enabled,true);
  assert.deepEqual(reopened.draft.snapshot().content,updated.content);
});

test('saving a recall then undoing restores the previous stacks and selection on disk',async()=>{
  const store=service(record({workflow:'dual',params:{text:'prior'},selected:'old',extension:{version:2}},3));
  const h=await open(store);await h.draft.ready();
  h.context.activateLoraField('moss',h.state.detail);
  const kept={...muted};
  h.state.loraStack.push(kept);h.state.loraDirty=true;
  const preview=h.draft.snapshot();
  h.draft.apply({selected:recipe,loraDrafts:{k2:{stack:[layer]}}},preview);
  assert.equal(h.state.loraStack[0],kept);assert.equal(h.state.loraDirty,true);
  assert.equal((await h.draft.save()).revision,4);
  assert.deepEqual(store.documents.get('main').content.loraDrafts.k2.stack,[layer]);
  h.el('#undoDraft').onclick();
  assert.equal((await h.draft.save()).revision,5);
  const reopened=await open(store);await reopened.draft.ready();
  assert.deepEqual(reopened.draft.snapshot().content,preview.content);
  assert.equal(reopened.context.collectParams(true).k2,undefined);
});

test('invalid cross-group patches preserve the prior undo, fields, links, stacks and ticket',async()=>{
  const store=service(),h=await open(store,'dual');await h.draft.ready();
  const preview=h.draft.apply({params:{text:'keep'},materials:[ref]},h.draft.snapshot());
  const valid={stack:[layer]};
  for(const invalid of [null,[],{missing:valid},{k2:null},{k2:{stack:'bad'}},{k2:{...valid,dirty:false}},
    {k2:{stack:[{...layer,clipStrength:Infinity}]}},{k2:{stack:[{...layer,active:0}]}},
    {k2:{stack:[{...layer,strength:Number.MAX_SAFE_INTEGER+1}]}},
    {k2:{stack:[{...layer,name:'../bad'}]}},{k2:{stack:Array(129).fill(layer)}},
    {k2:{stack:[{...layer,trigger:{enabled:true}}]}}]){
    const loraDrafts=invalid===null||Array.isArray(invalid)?invalid:{moss:valid,...invalid};
    assert.throws(()=>h.draft.apply({params:{text:'bad'},loraDrafts,materials:[]},preview),/LoRA/);
    assert.deepEqual(h.draft.snapshot(),preview);
  }
  for(const params of [{run_mode:'moss'},{seed:Number.MAX_SAFE_INTEGER+1}]){
    assert.throws(()=>h.draft.apply({params,loraDrafts:{k2:valid}},preview));
  }
  assert.throws(()=>h.draft.apply({loraDrafts:{moss:valid},references:[{}]},preview),/来源/);
  assert.deepEqual(h.draft.snapshot(),preview);assert.equal(store.writes.length,0);
  h.el('#undoDraft').onclick();assert.equal(h.el('#positive').value,'default');
  assert.equal(h.draft.snapshot().content.materials,undefined);
});

test('group mappings must still be visible, unique and bound to the current editor',async()=>{
  for(const change of [
    (h,f)=>{f.hidden=true;},(h,f)=>{f.variants=['k2'];},(h,f)=>{f.node='2';},
    (h,f)=>{f.targets={dual:{node:'2',input:'loras'}};h.context.renderLoraMini(h.state.detail);},
    (h,f)=>{f.targets={dual:{node:'4',input:'unmapped'}};h.context.renderLoraMini(h.state.detail);},
    (h,f)=>{f.lora_draft_error='unavailable';},(h,f)=>{f.node='retargeted';},
    h=>{h.state.loraDetail=null;},h=>{delete h.state.loraDrafts.k2;},
    h=>{h.state.detail.fields.push({key:'k2',type:'text'});}
  ]){
    const h=await open(service(),'dual');await h.draft.ready();
    change(h,h.state.detail.fields.find(f=>f.key==='k2'));
    const preview=h.draft.snapshot();
    assert.throws(()=>h.draft.apply({params:{text:'bad'},loraDrafts:{moss:{stack:[layer]},k2:{stack:[]}}},preview),/LoRA/);
    assert.deepEqual(h.draft.snapshot(),preview);assert.equal(h.el('#undoDraft').disabled,true);
  }
});

test('a late style reply cannot overwrite an edit, a save in progress, or a newer revision',async()=>{
  const store=service(),h=await open(store,'dual'),api=store.api;await h.draft.ready();
  const patch={loraDrafts:{k2:{stack:[layer]}}},old=h.draft.snapshot();
  h.state.loraDrafts.k2.stack.push({...muted});h.state.loraDrafts.k2.dirty=true;
  assert.throws(()=>h.draft.apply(patch,old),/变化/);
  const preview=h.draft.snapshot();let release;
  store.api=(...args)=>new Promise(resolve=>{release=()=>resolve(api(...args));});
  const saving=h.draft.save();
  assert.throws(()=>h.draft.apply(patch,preview),/变化/);
  release();await saving;
  assert.throws(()=>h.draft.apply(patch,preview),/变化/);
  assert.deepEqual(structuredClone(h.context.collectParams(true).k2),[muted]);
  assert.equal(store.writes.length,1);
});

test('two windows conflict, retain local input and require an explicit choice with a fresh revision',async()=>{
  const store=service(),a=await open(store),b=await open(store);
  await Promise.all([a.draft.ready(),b.draft.ready()]);
  a.el('#positive').value='one';await a.draft.save();
  b.el('#positive').value='two';
  await assert.rejects(b.draft.save(),{code:'draft_conflict'});
  assert.equal(b.el('#positive').value,'two');
  await assert.rejects(b.draft.save(),{code:'draft_conflict'});
  assert.equal(store.writes.length,2);
  await b.action('用本页保存');
  assert.equal(store.documents.get('main').content.params.text,'two');
  assert.equal(store.documents.get('main').revision,2);
  a.el('#positive').value='three';
  await assert.rejects(a.draft.save(),{code:'draft_conflict'});
  await a.action('重新读取');
  assert.equal(a.el('#positive').value,'two');
});

test('a response lost after commit can be reconciled, a failed save can be retried, and concurrent edits reject a stale submission',async()=>{
  const store=service(),h=await open(store),api=store.api;
  await h.draft.ready();
  store.api=async()=>{throw Error('保存失败');};
  await assert.rejects(h.draft.save(),/保存失败/);
  store.api=async(...args)=>{await api(...args);throw Error('回包丢失');};
  await assert.rejects(h.draft.save(),/回包丢失/);
  store.api=api;
  assert.equal((await h.draft.save()).revision,1);
  let release;
  store.api=(...args)=>new Promise(resolve=>{release=()=>resolve(api(...args));});
  h.el('#positive').value='sending';
  const inFlight=h.draft.save();
  h.el('#positive').value='later';
  release();
  await assert.rejects(inFlight,/变化/);
  assert.equal(h.el('#positive').value,'later');
  store.api=api;
  assert.equal((await h.draft.save()).revision,3);
  assert.equal(store.documents.get('main').content.params.text,'later');
});

test('new formats, changed graphs, missing sources and unsafe image references protect the original document',async()=>{
  for(const entry of [
    {...record({},1),format_version:2},record({workflow:'missing'},2),
    record({workflow:'demo',fingerprint:'retired'},2),
    record({workflow:'demo',params:{image:'C'+':/example.png'}},2),
    record({workflow:'demo',params:{seed:Number.MAX_SAFE_INTEGER+1}},2),
    record({workflow:'demo',loraDrafts:{layers:{stack:[layer],active:'false'}}},2),
    record({workflow:'demo',loraDrafts:{layers:{stack:[null]}}},2)
  ]){
    const store=service(entry),h=await open(store);
    await assert.rejects(h.draft.ready());
    await assert.rejects(h.draft.save());
    assert.equal(store.writes.length,0);assert.equal(h.el('#positive').value,'default');
  }
  const store=service(), h=await open(store);
  await h.draft.ready();
  h.fields.get('image').value='../example.png';
  await assert.rejects(h.draft.save(),/相对/);
  assert.equal(store.writes.length,0);
});

test('late reads cannot replace new edits or another draft and an explicit switch saves before clearing the page',async()=>{
  const store=service(record({workflow:'demo',params:{text:'remote'}},1));
  const api=store.api,h=await open(store);
  let release;
  store.api=(...args)=>new Promise(resolve=>{release=()=>resolve(api(...args));});
  const stale=h.draft.ready();
  store.api=api;
  await h.draft.ready('second');
  release();await assert.rejects(stale,/变化/);
  h.el('#positive').value='second edit';
  await h.draft.ready('main');
  assert.equal(store.documents.get('second').content.params.text,'second edit');
  assert.equal(h.el('#positive').value,'remote');
  await h.draft.ready('third');
  assert.equal(h.el('#positive').value,'default');
  const b=await open(store);
  store.api=(...args)=>new Promise(resolve=>{release=()=>resolve(api(...args));});
  const loading=b.draft.ready();
  b.el('#positive').value='my edit';
  release();await assert.rejects(loading,/变化/);
  assert.equal(b.el('#positive').value,'my edit');
});

test('three simultaneous saves serialize and coalesce the next revision while rejecting stale input',async()=>{
  const store=service(),h=await open(store),api=store.api;
  await h.draft.ready();
  const queue=[];
  store.api=(...args)=>new Promise(resolve=>queue.push(()=>resolve(api(...args))));
  h.el('#positive').value='one';
  const first=h.draft.save();
  h.el('#positive').value='two';
  const others=Promise.all([h.draft.save(),h.draft.save(),h.draft.save()]);
  assert.equal(queue.length,1);
  queue.shift()();await assert.rejects(first,/变化/);
  await pause();assert.equal(queue.length,1);
  queue.shift()();
  const results=await others;
  assert.deepEqual(results.map(x=>x.revision),[2,2,2]);
  assert.equal(store.writes.length,2);
});

test('superseding an active switch keeps the newest draft, failed switches preserve the original ID, fields and links',async()=>{
  const store=service(record({workflow:'demo',materials:[ref],params:{text:'previous'}},1),
    record({workflow:'demo',params:{text:'third'}},1,'third'),
    record({workflow:'demo',fingerprint:'stale'},1,'stale'),
    record({workflow:'paint',fingerprint:'stale'},1,'removed'));
  const h=await open(store),api=store.api;
  await h.draft.ready();
  await assert.rejects(h.draft.ready('stale'),/工作流版本/);
  assert.equal(h.el('#positive').value,'previous');
  assert.equal((await h.draft.ready()).draft_id,'main');
  await assert.rejects(h.draft.ready('removed'),/工作流版本/);
  assert.equal(h.state.wf,'demo');
  assert.equal(h.el('#positive').value,'previous');
  assert.deepEqual(h.draft.snapshot().content.materials,[ref]);
  let release;
  store.api=(path,...args)=>path.includes('second')?new Promise(resolve=>{release=()=>resolve(api(path,...args));}):api(path,...args);
  const obsolete=h.draft.ready('second');
  await pause();await h.draft.ready('third');
  release();await assert.rejects(obsolete,/变化/);
  assert.equal(h.el('#positive').value,'third');
  assert.equal(h.draft.snapshot().content.materials,undefined);
  assert.equal((await h.draft.save()).draft_id,'third');
  assert.deepEqual(store.documents.get('main').content.materials,[ref]);
});

test('cleared links stay cleared after saving, undo and reopening; empty installations keep resource references',async()=>{
  const store=service(),h=await open(store);
  await h.draft.ready();
  h.draft.apply({materials:[ref]},h.draft.snapshot());
  await h.draft.save();h.el('#undoDraft').onclick();await h.draft.save();
  assert.equal(store.documents.get('main').content.materials,undefined);
  const next=service(),empty=await open(next,null);
  await empty.draft.ready();
  empty.el('#positive').value='before installing a workflow';
  empty.draft.apply({references:[ref]},empty.draft.snapshot());
  await empty.draft.save();
  const reopened=await open(next,null);
  await reopened.draft.ready();
  assert.deepEqual(reopened.draft.snapshot().content.references,[ref]);
  assert.equal(reopened.el('#positive').value,'before installing a workflow');
});

test('an old or incomplete save response cannot acknowledge the current draft',async()=>{
  for(const response of [record({},0),record({},1,'different'),record({other:true},1)]){
    const store=service(),h=await open(store);
    await h.draft.ready();store.api=async()=>response;
    await assert.rejects(h.draft.save(),/回包|保存结果/);
    assert.equal(h.draft.snapshot().revision,0);
  }
});

test('a clean explicit save must still confirm its revision in the presence of another writer',async()=>{
  const store=service(),a=await open(store);
  await a.draft.ready();await a.draft.save();
  const b=await open(store);
  await b.draft.ready();b.el('#positive').value='changed elsewhere';await b.draft.save();
  await assert.rejects(a.draft.save(),{code:'draft_conflict'});
  assert.equal(a.el('#positive').value,'default');
  assert.equal(store.writes.length,2);
});

test('edits during workflow fetch or a newer switch prevent the old workflow from replacing current controls',async()=>{
  for(const edit of [true,false]){
    const store=service(record({workflow:'paint',params:{text:'stale'}},1,'panel'));
    const h=await open(store),api=h.context.api;
    await h.draft.ready();
    let release;
    h.context.api=(path,...args)=>path==='/api/workflows?id=paint'
      ?new Promise(resolve=>{release=()=>resolve(api(path,...args));}):api(path,...args);
    const late=h.draft.ready('panel');
    await pause();
    if(edit) h.el('#positive').value='keep this';
    else await h.draft.ready('newest');
    release();await assert.rejects(late);
    assert.equal(h.state.wf,'demo');
    assert.equal(h.el('#positive').value,edit?'keep this':'default');
    assert.equal(h.draft.snapshot().draft_id,edit?'main':'newest');
  }
});

test('admin initialization can retry a failed read and an identity change rejects an in-flight reply',async()=>{
  const store=service(record({workflow:'demo',params:{text:'stored'}},1)),h=await open(store);
  let admin=false;
  delete h.context.agentBridgePanels;
  await assert.rejects(h.draft.ready(),/管理员/);
  h.context.agentBridgePanels={ready:()=>true,localAdmin:()=>admin};
  await assert.rejects(h.draft.ready(),/管理员/);
  admin=true;
  const api=store.api;
  store.api=async()=>{throw Error('offline');};
  await assert.rejects(h.draft.ready(),/offline/);
  store.api=api;
  const reading=h.draft.ready();
  admin=false;await assert.rejects(reading,/管理员/);
  assert.equal(h.el('#positive').value,'default');
  admin=true;await h.draft.ready();
  assert.equal(h.el('#positive').value,'stored');
  admin=false;
  await assert.rejects(h.draft.save(),/管理员/);
  assert.throws(()=>h.draft.snapshot(),/管理员/);
  assert.equal(store.writes.length,0);
  admin=true;
  const saving=h.draft.save();
  admin=false;await assert.rejects(saving,/管理员/);
});

test('cross-area references retain version and unavailable status without storing image bytes or a local path',async()=>{
  const store=service(),h=await open(store);
  await h.draft.ready();
  h.draft.apply({references:[{...ref,last_status:'missing',path:'private',preview:'encoded'}]},h.draft.snapshot());
  await h.draft.save();
  const next=await open(store);
  await next.draft.ready();
  assert.deepEqual(next.draft.snapshot().content.references,[{...ref,last_status:'missing'}]);
  assert.match(next.el('#promptBox').children.at(-1).textContent,/已保留引用/);
});

function fragmentButton(root,label){
  const pending=[root];
  while(pending.length){
    const node=pending.shift();
    if(node.tagName==='BUTTON'&&node.textContent.trim()===label)return node;
    pending.push(...node.children.filter(child=>child&&typeof child==='object'));
  }
  return null;
}

const settleFragments=async()=>{for(let index=0;index<8;index++)await pause();};

async function openFragments(store=service()){
  const h=await open(store,'fragments',{fragments:true});
  await h.draft.ready();
  await settleFragments();
  return h;
}

async function flushDraft(h){
  for(const timer of [...h.timers]){
    h.timers.delete(timer);
    timer();
  }
  await pause();
  await pause();
}

test('workbench chooser prefills a selection, inserts at its end, and undo restores the saved draft',async()=>{
  const store=service(),h=await openFragments(store),original='头部选择尾部';
  h.el('#positive').value=original;
  h.el('#positive').setSelectionRange(2,4);
  h.el('#positive').focus();
  h.el('#promptFragmentOpen').click();
  await settleFragments();
  const dialog=h.document.getElementById('prompt-fragments-dialog');
  assert.ok(dialog&&dialog.open);
  assert.equal(h.document.getElementById('pf-save-text').value,'选择');
  assert.equal(h.fragmentCalls[0].path,'/api/intake/prompts/fragments');
  assert.equal(h.fragmentCalls[0].method,'POST');
  assert.equal(h.fragmentCalls[0].body.scope,undefined);
  const insert=fragmentButton(h.document.getElementById('pf-list'),'插入');
  assert.ok(insert&&!insert.disabled);
  insert.click();
  await pause();
  assert.equal(h.el('#positive').value,'头部选择暖橙侧光尾部');
  assert.equal(h.el('#positive').selectionStart,'头部选择暖橙侧光'.length);
  assert.equal(h.el('#positive').selectionEnd,h.el('#positive').selectionStart);
  assert.equal(h.el('#undoDraft').disabled,false);
  insert.click();
  assert.equal(h.el('#positive').value,'头部选择暖橙侧光尾部');
  await flushDraft(h);
  assert.equal(store.writes.at(-1).content.params.text,'头部选择暖橙侧光尾部');

  const reopened=await openFragments(store);
  assert.equal(reopened.el('#positive').value,'头部选择暖橙侧光尾部');
  h.el('#undoDraft').onclick();
  assert.equal(h.el('#positive').value,original);
  assert.equal(h.el('#undoDraft').disabled,true);
  await flushDraft(h);
  const afterUndo=await openFragments(store);
  assert.equal(afterUndo.el('#positive').value,original);
});

test('workbench chooser inserts into positive, negative, and prompt-part fields at the saved caret',async()=>{
  const h=await openFragments(),fragment='暖橙侧光';
  for(const [key,initial,start] of [
    ['positive','甲乙丙',1],['negative','左中右',2],
    ['positive_part','开头结尾',2],['negative_part','AB',0]
  ]){
    const field=key.startsWith('positive_part')||key==='negative_part'?h.parts.get(key):h.el('#'+key);
    assert.ok(field,key+' exists');
    field.value=initial;field.setSelectionRange(start,start);field.focus();
    h.el('#promptFragmentOpen').click();
    await settleFragments();
    const insert=fragmentButton(h.document.getElementById('pf-list'),'插入');
    assert.ok(insert&&!insert.disabled,key+' has an enabled insert action');
    insert.click();
    await pause();
    assert.equal(field.value,initial.slice(0,start)+fragment+initial.slice(start));
    assert.equal(field.selectionStart,start+fragment.length);
    assert.equal(field.selectionEnd,field.selectionStart);
    h.el('#undoDraft').onclick();
    assert.equal(field.value,initial);
  }
});

test('workbench fragments save selected text with the active scope',async()=>{
  const h=await openFragments();
  h.el('#positive').value='前缀；收藏我；后缀';
  h.el('#positive').setSelectionRange(3,6);
  h.el('#positive').focus();
  h.el('#promptFragmentOpen').click();
  await settleFragments();
  assert.equal(h.document.getElementById('pf-save-text').value,'收藏我');
  h.document.getElementById('pf-save-category').value='构图';
  h.document.getElementById('pf-save').click();
  await settleFragments();
  const save=h.fragmentCalls.find(call=>call.path==='/api/intake/prompts/fragments/save');
  assert.ok(save);
  assert.deepEqual(JSON.parse(JSON.stringify(save.body)),
    {scope:'scope-workbench',category:'构图',text:'收藏我'});
  assert.equal(h.document.getElementById('pf-save-text').value,'');
  assert.match(h.document.getElementById('pf-status').textContent,/保存|已有/);
});

test('workbench fragments browse without a target and reject stale, hidden, mode, instance and generation changes',async()=>{
  const browse=await openFragments();
  browse.el('#promptFragmentOpen').click();
  await settleFragments();
  assert.ok(browse.document.getElementById('prompt-fragments-dialog')?.open);
  assert.equal(browse.el('#positive').value,'default');
  const noTarget=fragmentButton(browse.document.getElementById('pf-list'),'插入');
  assert.equal(noTarget.disabled,true);
  noTarget.click();
  assert.equal(browse.el('#positive').value,'default');
  assert.match(browse.document.getElementById('pf-target').textContent,/先在正文/);

  async function refusal(key,mutate,expected='原值'){
    const h=await openFragments(),field=key==='variant_part'?h.parts.get(key):h.el('#'+key);
    field.value='原值';field.setSelectionRange(1,1);field.focus();
    h.el('#promptFragmentOpen').click();
    await settleFragments();
    const dialog=h.document.getElementById('prompt-fragments-dialog');
    const insert=fragmentButton(h.document.getElementById('pf-list'),'插入');
    assert.ok(insert&&!insert.disabled);
    mutate(h,field);
    insert.click();
    await pause();
    assert.equal(field.value,expected);
    if(dialog.open)assert.match(h.document.getElementById('pf-status').textContent,/变化|重新选择/);
  }

  await refusal('positive',(_h,field)=>{field.value='外部修改';},'外部修改');
  await refusal('positive',(_h,field)=>{field.disabled=true;});
  await refusal('positive',(_h,field)=>{field.hidden=true;});
  await refusal('positive',(_h,field)=>{field.readOnly=true;});
  await refusal('positive',(_h,field)=>{field.setSelectionRange(0,1);});
  await refusal('variant_part',(_h,field)=>{field.closest('[data-fkey]').hidden=true;});
  await refusal('variant_part',(_h,field)=>{field.closest('[data-fkey]').style.display='none';});
  await refusal('variant_part',h=>{h.fields.get('mode').value='b';});
  await refusal('positive',h=>{h.state.detail={...h.state.detail,id:'changed'};});
  await refusal('positive',h=>{h.state.wf='changed';});
  await refusal('positive',h=>{h.el('#instanceSel').value='instance-b';});
  await refusal('positive',h=>{vm.runInContext('selection++',h.context);});
  await refusal('positive',(_h,field)=>{field.remove();});
});

test('workbench has no cross-frame write listener for retired fragment messages',async()=>{
  const h=await openFragments();
  h.el('#positive').value='原值';
  h.el('#positive').setSelectionRange(1,1);
  h.el('#positive').focus();
  const listener=h.callbacks.get('message');
  if(listener)listener({origin:'http://localhost',source:{},data:{type:'mimi.prompt-fragment',version:1,text:'越权写入'}});
  assert.equal(h.el('#positive').value,'原值');
});

test('character LoRA rows append once, keep existing stack metadata and survive undo and reopen',async()=>{
  const store=service(),h=await open(store,'dual');
  await h.draft.ready();
  const moss=sourceGroup('MOSS',1,true),k2=sourceGroup('K2',0,false);
  moss.source={scope:'style',recipe_id:'hero',resource_id:'style-hero',version:'v1'};
  h.draft.apply({loraDrafts:{moss,k2}},h.draft.snapshot());
  h.context.activateLoraField('moss',h.state.detail);
  h.context.StudioEdits.seed(h.state.loraStack[0],['hero'],true);
  const before=h.draft.snapshot(),oldMoss=structuredClone(before.content.loraDrafts.moss);
  const oldK2=structuredClone(before.content.loraDrafts.k2);
  const rows=[
    {name:'set/a.safetensors',strength:0.85,clipStrength:-0.1,active:true},
    {name:'set/b.safetensors',strength:0.35,clipStrength:0.65,active:true}];
  const append=patch=>h.draft.apply(
    {loraDrafts:{moss:{append:patch}}},h.draft.snapshot());
  const saved=append(structuredClone(rows));
  const group=saved.content.loraDrafts.moss;
  assert.deepEqual(structuredClone(group.stack.slice(0,oldMoss.stack.length)),oldMoss.stack);
  assert.deepEqual(structuredClone(group.stack.slice(-rows.length)),rows);
  for(const key of ['active','stage','order','version','source','target'])
    assert.deepEqual(structuredClone(group[key]),oldMoss[key]);
  assert.deepEqual(structuredClone(saved.content.loraDrafts.k2),oldK2);
  assert.deepEqual(structuredClone(h.context.collectParams(true).k2),
    oldK2.stack.map(({version,trigger,...row})=>({...row,active:false})));
  assert.deepEqual(structuredClone(h.context.collectParams(true).moss.slice(-rows.length)),rows);
  h.el('#undoDraft').onclick();
  assert.deepEqual(h.draft.snapshot(),before);
  const replay=append(rows);
  await h.draft.save();
  const reopened=await open(store,'dual');
  await reopened.draft.ready();
  assert.deepEqual(reopened.draft.snapshot().content,replay.content);
});

test('character LoRA append rejects unusable targets and invalid rows without partial edits',async()=>{
  const row=name=>({name,strength:0.85,clipStrength:-0.1,active:true});
  async function prepare({disabled=false,full=false,modelOnly=false,hidden=false}={}){
    const store=service(),h=await open(store,'dual');
    await h.draft.ready();
    const moss=full?{stage:'MOSS',order:1,active:true,stack:Array.from({length:128},(_,i)=>({
      name:'old/'+i+'.safetensors',strength:i/128,clipStrength:-i/128,active:true}))}:
      sourceGroup('MOSS',1,!disabled);
    h.draft.apply({loraDrafts:{moss,k2:sourceGroup('K2',0,false)}},h.draft.snapshot());
    const field=h.state.detail.fields.find(item=>item.key==='moss');
    if(modelOnly)field.lora_model_only=true;
    if(hidden)field.hidden=true;
    return {h,before:h.draft.snapshot(),store};
  }
  const cases=[
    [{}, {nope:{append:[row('ok.safetensors')]}}],
    [{disabled:true},{moss:{append:[row('ok.safetensors')]}}],
    [{modelOnly:true},{moss:{append:[row('ok.safetensors')]}}],
    [{hidden:true},{moss:{append:[row('ok.safetensors')]}}],
    [{full:true},{moss:{append:[row('ok.safetensors')]}}],
    [{},{moss:{append:[row('../escape.safetensors')]}}],
    [{},{moss:{append:[{...row('ok.safetensors'),strength:Infinity}]}}],
    [{},{moss:{append:row('ok.safetensors')}}],
    [{},{moss:{append:[row('ok.safetensors')],stack:[]}}],
  ];
  for(const [options,groups] of cases){
    const {h,before,store}=await prepare(options);
    assert.throws(()=>h.draft.apply(
      {params:{text:'must-not-stick'},loraDrafts:groups},before),/LoRA/);
    assert.deepEqual(h.draft.snapshot(),before);
    assert.equal(store.writes.length,0);
  }
});

const dtFlush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve));
};
function dtNodes(node) {
  return node.children.flatMap(child => child && typeof child === 'object' ? [child, ...dtNodes(child)] : []);
}
function dtDialog(h, title, buttonPrefix) {
  return h.document.body.children.find(node => node.tagName === 'DIALOG' && node.open &&
    node.children.some(child => child.textContent === title) &&
    (!buttonPrefix || dtNodes(node).some(child => child.tagName === 'BUTTON' && child.textContent.startsWith(buttonPrefix))));
}
function dtClick(dialog, prefix) {
  const button = dtNodes(dialog).find(node => node.tagName === 'BUTTON' && node.textContent.startsWith(prefix));
  assert.ok(button, 'button ' + prefix);
  button.click();
}
function dtGesture(h, target, value) {
  target.dispatchEvent(new RuntimeEvent('focusin', {bubbles: true}));
  target.value = value;
  target.dispatchEvent(new RuntimeEvent('input', {bubbles: true}));
  target.dispatchEvent(new RuntimeEvent('change', {bubbles: true}));
}

test('fill locks reject indivisible apply and preview only applies unlocked rows', async () => {
  const h = await open(service(), 'paint');
  await h.draft.ready();
  h.context.restoreLocks(['提示词']);
  const before = h.draft.snapshot();
  assert.throws(() => h.draft.apply({params: {text: 'must-not-write'}}, before), /已锁定/);
  assert.notEqual(h.el('#positive').value, 'must-not-write');
  assert.equal(JSON.stringify(h.draft.snapshot()), JSON.stringify(before));

  h.fields.get('seed').dataset.fixed = '1';
  const pending = h.context.DraftTools.review('独立锁预览',
    {params: {text: 'blocked', seed: '99', noise: '88'}});
  await dtFlush();
  const dialog = dtDialog(h, '独立锁预览', '应用所选');
  assert.ok(dialog);
  const boxes = dtNodes(dialog).filter(node => node.tagName === 'INPUT');
  const textBox = boxes.find(box => box.parentNode?.textContent?.includes('text · 已锁定'));
  const seedBox = boxes.find(box => box.parentNode?.textContent?.includes('seed · 种子已固定'));
  const noiseBox = boxes.find(box => box.parentNode?.textContent?.includes('noise'));
  assert.equal(textBox.disabled, true);
  assert.equal(seedBox.disabled, true);
  assert.equal(noiseBox.disabled, false);
  assert.equal(noiseBox.checked, true);
  dtClick(dialog, '应用所选');
  assert.deepEqual(JSON.parse(JSON.stringify(await pending)), {params: {noise: '88'}});
});

test('fill locks survive draft save, workflow switch and undo without blocking manual edit', async () => {
  const store = service();
  const h = await open(store, 'paint');
  await h.draft.ready();
  h.context.restoreLocks(['提示词']);
  h.el('#positive').value = 'locked-value';
  await h.draft.save();
  const reopened = await open(store);
  await reopened.draft.ready();
  assert.equal(reopened.state.wf, 'paint');
  assert.equal(reopened.context.DraftTools.hasLocks(), true);
  assert.equal(reopened.context.DraftTools.locked('text'), true);
  assert.equal(reopened.el('#positive').value, 'locked-value');

  await reopened.context.selectWf('dual');
  await reopened.context.selectWf('paint');
  assert.equal(reopened.context.DraftTools.hasLocks(), true);
  const preview = reopened.draft.snapshot();
  assert.throws(() => reopened.draft.apply({params: {text: 'blocked-after-switch'}}, preview), /已锁定/);
  dtGesture(reopened, reopened.el('#positive'), 'manual-only');
  reopened.el('#undoDraft').click();
  assert.equal(reopened.context.DraftTools.hasLocks(), true);
  assert.equal(reopened.el('#positive').value, 'locked-value');
});

test('hand edits invalidate old previews and fixed seeds stay disabled in review', async () => {
  const h = await open(service(), 'paint');
  await h.draft.ready();
  const preview = h.draft.snapshot();
  h.el('#positive').value = 'manual-after-preview';
  await assert.rejects(h.draft.verifyPreview(preview), /变化/);
  h.fields.get('seed').dataset.fixed = '1';
  const pending = h.context.DraftTools.review('固定种子', {params: {seed: '77'}});
  await dtFlush();
  const dialog = dtDialog(h, '固定种子', '应用所选');
  assert.ok(dialog);
  const seedBox = dtNodes(dialog).find(node =>
    node.tagName === 'INPUT' && node.parentNode?.textContent?.includes('seed · 种子已固定'));
  assert.equal(seedBox.disabled, true);
  dtClick(dialog, '取消');
  assert.equal(await pending, undefined);
});

test('bounded history keeps 40 steps, evicts after 8 workflows and tolerates empty drafts', async () => {
  const h = await open(service(), 'paint');
  await h.draft.ready();
  const positive = h.el('#positive');
  for (let i = 1; i <= 45; i += 1) dtGesture(h, positive, 'v' + i);
  let undone = 0;
  while (!h.el('#undoDraft').disabled && undone < 50) {
    h.el('#undoDraft').click(); undone += 1;
  }
  assert.equal(undone, 40);
  assert.equal(positive.value, 'v5');
  let redone = 0;
  while (!h.el('#redoDraft').disabled && redone < 50) {
    h.el('#redoDraft').click(); redone += 1;
  }
  assert.equal(redone, 40);
  assert.equal(positive.value, 'v45');

  h.el('#positive').value = '';
  h.el('#negative').value = '';
  for (let i = 0; i < 3; i += 1) h.el('#clearDraft').click();
  while (!h.el('#undoDraft').disabled) h.el('#undoDraft').click();
  while (!h.el('#redoDraft').disabled) h.el('#redoDraft').click();
  for (let i = 1; i <= 9; i += 1) {
    h.context.state.wf = 'w' + i;
    h.context.showHistory();
    h.el('#positive').value = 'w' + i;
    h.context.saveUndo();
  }
  const available = {};
  for (let i = 1; i <= 9; i += 1) {
    h.context.state.wf = 'w' + i;
    h.context.showHistory();
    available[i] = !h.el('#undoDraft').disabled;
  }
  assert.equal(available[1], false);
  for (let i = 2; i <= 9; i += 1) assert.equal(available[i], true);
  h.context.state.wf = 'w9';
  h.context.showHistory();
  h.el('#undoDraft').click();
  h.el('#redoDraft').click();
});

test('continuous typing and range drags coalesce until change; redo clears on new edit', async () => {
  const h = await open(service(), 'paint');
  await h.draft.ready();
  const positive = h.el('#positive');
  dtGesture(h, positive, 'base');
  positive.dispatchEvent(new RuntimeEvent('focusin', {bubbles: true}));
  positive.value = 't1';
  positive.dispatchEvent(new RuntimeEvent('input', {bubbles: true}));
  positive.value = 't12';
  positive.dispatchEvent(new RuntimeEvent('input', {bubbles: true}));
  h.el('#undoDraft').click();
  assert.equal(positive.value, 'base');
  assert.equal(h.el('#redoDraft').disabled, false);
  h.el('#redoDraft').click();
  assert.equal(positive.value, 't12');
  dtGesture(h, positive, 'next');
  assert.equal(h.el('#redoDraft').disabled, true);

  h.state.loraActiveKey = 'layers';
  h.state.loraTarget = undefined;
  h.state.loraDirty = true;
  h.state.loraStack = [{name: 'drag.safetensors', strength: 1, clipStrength: 0, active: true}];
  const input = h.el('#tab-gen').listeners.input[0];
  const change = h.el('#tab-gen').listeners.change[0];
  const control = {type: 'range', value: '1', closest: selector => selector.includes('lm-weights') ? {} : null};
  input({target: control});
  control.value = '0.4'; h.state.loraStack[0].strength = 0.4; input({target: control});
  control.value = '0.6'; h.state.loraStack[0].strength = 0.6; input({target: control});
  change({target: control});
  input({target: control});
  control.value = '0.8'; h.state.loraStack[0].strength = 0.8; input({target: control});
  h.el('#undoDraft').click();
  assert.equal(h.state.loraStack[0].strength, 0.6);
  h.el('#undoDraft').click();
  assert.equal(h.state.loraStack[0].strength, 1);
  h.el('#redoDraft').click();
  assert.equal(h.state.loraStack[0].strength, 0.6);
  h.el('#redoDraft').click();
  assert.equal(h.state.loraStack[0].strength, 0.8);
});

test('old dual image side choice updates only selected stage and remains undoable', async () => {
  const h = await open(service(), 'dual');
  await h.draft.ready();
  h.state.detail.fields = [
    {key: 'text', type: 'textarea'},
    {key: 'negative', type: 'textarea'},
    {key: 'run_mode', type: 'select', default: 'dual'},
    {key: 'moss', type: 'loras', node: '2', input: 'loras', variants: ['dual', 'moss']},
    {key: 'k2', type: 'loras', node: '3', input: 'loras', variants: ['dual', 'k2']},
    {key: 'moss_seed', type: 'seed', input: 'seed', sampler_index: 1},
    {key: 'k2_seed', type: 'seed', input: 'seed', sampler_index: 2},
    {key: 'moss_steps', type: 'int', input: 'steps', sampler_index: 1},
    {key: 'k2_steps', type: 'int', input: 'steps', sampler_index: 2},
  ];
  h.context.renderParams(h.state.detail);
  h.fields.get('moss_seed').value = '1';
  h.fields.get('k2_seed').value = '1';
  const pending = h.context.DraftTools.fromImage(
    {resource: {scope: 'gallery', resource_id: 'old-image', version: 'v1'},
     settings: {seed: '42', steps: '20'}, recipe: null},
    {text: '旧图提示词'}
  );
  await dtFlush();
  const side = dtDialog(h, '选择采样侧', 'K1 采样');
  assert.ok(side);
  dtClick(side, 'K2 采样');
  await dtFlush();
  const review = dtDialog(h, '从图库填入', '应用所选');
  assert.ok(review);
  dtClick(review, '应用所选');
  await pending;
  assert.equal(String(h.fields.get('k2_seed').value), '42');
  assert.equal(String(h.fields.get('k2_steps').value), '20');
  assert.equal(String(h.fields.get('moss_seed').value), '1');
  assert.equal(String(h.fields.get('moss_steps').value), '');
  assert.equal(h.el('#positive').value, '旧图提示词');
  h.el('#undoDraft').click();
  assert.equal(String(h.fields.get('k2_seed').value), '1');
  assert.notEqual(h.el('#positive').value, '旧图提示词');
});

test('registered active tab reopens while closed tabs and legacy state fall back to main', async () => {
  const deskSource = readFileSync(join(__dirname, '..', 'web', 'static', 'desk.js'), 'utf8');
  const match = deskSource.match(/const tabKey\s*=\s*'([^']+)'/);
  assert.ok(match);
  const tabKey = match[1], activeKey = tabKey + '.active';
  const tabId = 'tab-11111111-1111-4111-8111-111111111111';
  const store = service();
  const h = await open(store, 'paint');
  await h.draft.ready();
  h.el('#positive').value = 'main-value';
  await h.draft.save();
  const main = store.documents.get('main');
  const content = structuredClone(main.content);
  content.params = {...(content.params || {}), text: 'tab-value'};
  store.documents.set(tabId, {...structuredClone(main), draft_id: tabId, content});

  const activeStorage = {
    [tabKey]: JSON.stringify([{id: tabId, name: 'Tab A', open: true}]),
    [activeKey]: tabId,
  };
  const resumed = await open(store, null, {storage: activeStorage});
  await resumed.draft.ready();
  assert.equal(resumed.el('#positive').value, 'tab-value');

  const closed = await open(store, null, {storage: {
    [tabKey]: JSON.stringify([{id: tabId, name: 'Tab A', open: false}]),
    [activeKey]: tabId,
  }});
  await closed.draft.ready();
  assert.equal(closed.el('#positive').value, 'main-value');

  const legacy = await open(store, null, {storage: {}});
  await legacy.draft.ready();
  assert.equal(legacy.el('#positive').value, 'main-value');
});
