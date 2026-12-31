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
  replaceChildren(...nodes) {
    for (const child of this.children) child.isConnected=false;
    this.children=nodes;
  }
  setAttribute(k,v) { this[k]=v; }
  before() {}
  after() {}
  focus() {}
  closest() { return null; }
  addEventListener() {}
  all() { return [this,...this.children.flatMap(child=>child.all())]; }
}
function page(source=recipe(),options={}) {
  const nodes = new Map(), calls=[], notices=[], reads=[], sweeps=[], writes=[];
  const $ = key => {
    if(!nodes.has(key)) nodes.set(key,new Element(key));
    return nodes.get(key);
  };
  const origin='http://localhost', doc={URL:origin+'/plugin/intake/'};
  $('#panelFrame').contentDocument=doc;
  $('#panelFrame').dataset.panelUrl='/plugin/intake/';
  const fields=[{key:'text',type:'textarea'},{key:'negative',type:'textarea'},{key:'seed',type:'seed'},
    {key:'steps',type:'int'},slot('moss'),slot('k2')];
  const content={workflow:'demo',params:{text:'my character',negative:'current',seed:'77',steps:'10'},
    loraDrafts:{moss:{stack:[]},k2:{stack:[]}},selected:{material:'ref'},fixed:[],seedPlan:'fixed',materials:[]};
  const draft={draft_id:'main',revision:7,content};
  const previews=new WeakSet();
  const host = vm.createContext({$,location:{origin},structuredClone,URL,URLSearchParams,clearTimeout:stub,setTimeout:stub,
    document:{addEventListener:stub,querySelectorAll:()=>[],querySelector:()=>null},addEventListener:stub,
    state:{wf:'demo',detail:{id:'demo',prompt_slot:'text',fields}},BridgeHelp:{button:stub},toast:text=>notices.push(text),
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
    api:async path=>{
      const params=Object.fromEntries(new URL(path,origin).searchParams);
      reads.push(params);
      if(params.view==='image') return {item:structuredClone(options.image)};
      const item=[source,options.compare].find(r=>r && r.recipe_id===params.recipe_id && r.version===params.version);
      assert.ok(item);
      return {item:structuredClone(item)};
    }});
  intake.window=intake;
  vm.runInContext(read('plugins/intake/static/recipe-draft.js'),intake);
  intake.RecipeDraft.mount(root,source,options);
  const find = name => root.all().find(el=>el.tag==='button' && el.textContent===name);
  const click = name => {
    const button=find(name);
    assert.ok(button,name+' · '+root.all().map(el=>el.textContent).join(' '));
    assert.ok(!button.disabled,name);
    return button.onclick();
  };
  return {host,intake,doc,root,click,find,content,fields,reads,sweeps,writes,calls,notices};
}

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
