// Exercise the same workflow selector, desk, per-workflow archive and draft API as the main page.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scripts = ['workflow','desk','studio-edits'].map(name =>
  new vm.Script(readFileSync(join(__dirname,'../web/static',name+'.js'),'utf8'),{filename:name+'.js'}));
const ref = {scope:'example',resource_id:'r1',version:'v2'};
const record = (content={},revision=0,draft_id='main') => ({draft_id,revision,format_version:1,content});
const pause = () => new Promise(resolve=>setImmediate(resolve));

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

async function open(store,workflow='demo') {
  const elements = new Map(), callbacks = new Map(), timers = new Set();
  const state = {wf:null,detail:null};
  function el(id) {
    if(!elements.has(id)) elements.set(id,{
      id, dataset:{}, value:'', hidden:false, children:[], style:{}, classList:{contains:()=>false},
      append(child){this.children.push(child);}, close(){}, setAttribute(k,v){this[k]=v;},
      getAttribute(k){return this[k];}, querySelectorAll:()=>[], closest:()=>null,
      addEventListener(event,fn){callbacks.set(id+' '+event,fn);},
      set textContent(value){this.text=value;this.children=[];}, get textContent(){return this.text;}
    });
    return elements.get(id);
  }
  const fields = new Map();
  const document = {
    createElement:()=>el(Symbol()),addEventListener:(name,fn)=>callbacks.set(name,fn),
    querySelectorAll:selector=>{
      if(selector==='#params [data-k]') return [...fields.values()];
      if(selector==='[data-seed]') return [...fields.values()].filter(input=>'seed' in input.dataset);
      return [];
    }
  };
  const context = vm.createContext({
    state,document,$:el,structuredClone,esc:String,confirm:()=>true,updateSubmit(){},Blob,
    agentBridgePanels:{ready:()=>true,localAdmin:()=>true},
    addEventListener:(name,fn)=>callbacks.set(name,fn),toast(){},
    setTimeout:fn=>{timers.add(fn);return fn;},clearTimeout:fn=>timers.delete(fn),
    async api(path,options){
      if(path.startsWith('/api/workflows?id=')){
        const id = decodeURIComponent(path.split('=')[1]);
        if(id==='missing') throw Error('工作流不存在');
        return {id,prompt_slot:'text',fields:[{key:'text',type:'textarea'},{key:'negative',type:'textarea'},
          {key:'seed',type:'seed'},{key:'noise',type:'seed'},{key:'image',type:'image'},
          {key:'enabled',type:'bool'},{key:'layers',type:'loras',node:'1',input:'loras'}]};
      }
      if(path==='/api/studio/draft'){
        const {workflow,action} = JSON.parse(options.body);
        assert.equal(action,undefined);
        return {rev:0,fingerprint:'graph-'+workflow};
      }
      return store.api(path,options);
    }
  });
  context.window=context;
  for(const script of scripts) script.runInContext(context);
  // Only replace the HTML builder. Use actual switch, apply, collect and LoRA paths.
  context.renderParams = detail=>{
    fields.clear();
    for(const f of detail.fields.slice(2,-1)){
      const input=el(Symbol()); input.dataset.k=f.key;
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
  if(workflow) await context.selectWf(workflow);
  assert.equal(state.wf,workflow);
  function action(label){
    const button=el('#promptBox').children.at(-1).children.find(child=>child.textContent===label);
    assert.ok(button,label);
    return button.onclick();
  }
  return {context,state,el,fields,callbacks,timers,action,draft:context.MimiDraft};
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
