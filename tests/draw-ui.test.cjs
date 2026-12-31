const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const vm = require('node:vm');
const {draw} = require('../docs/contracts-v1.json');
const plain = value => JSON.parse(JSON.stringify(value));
const result = {...draw.result, count:1, strategy_provider:'example',
  items:[{...draw.result.items[0],provider:'example',position:0}]};
const reply = {status:'ok', ticket:'one', draft_id:'d1', revision:3, result};

class Element {
  children = [];
  classList = {add() {}};
  constructor(tag, attrs, ...children) {
    Object.assign(this, {tag,value:'',dataset:{}}, attrs);
    this.append(...children);
  }
  append(...nodes) {
    this.children.push(...nodes);
    if (this.tag === 'select' && !this.value) this.value = this.children[0]?.value || '';
  }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  all() { return [this, ...this.children.flatMap(node => node instanceof Element ? node.all() : [])]; }
}
function mount() {
  const controls = new Map();
  const $ = id => {
    if (!controls.has(id)) controls.set(id, new Element('div'));
    return controls.get(id);
  };
  $('#drawCount').value = '1';
  $('#drawSeed').value = '0';
  $('#drawUnique').checked = true;
  const draft = {draft_id:'d1', revision:3, workflow:'art', prompt:'positive', negative:'negative',
    fields:[], groups:[], content:{params:{positive:'before',negative:'fog',seed:'777'}},
    check(){ if (this.stale) throw Error('草稿有变化'); }, apply:patch => applied.push(plain(patch))};
  const calls = [], applied = [], responses = [];
  const context = vm.createContext({$, document:{}, parent:{beginDrawDraft:() => draft},
    el:(...args) => new Element(...args),
    async request(path, {body}={}) {
      if (path === 'draw/providers') return draw;
      calls.push([path,plain(body)]);
      return responses.shift() || structuredClone(reply);
    }});
  context.window = context;
  for (const name of ['draw-controls','app-draw']) {
    const file = join(__dirname,'../plugins/extractor/static',name+'.js');
    vm.runInContext(readFileSync(file,'utf8'),context,{filename:name});
  }
  const panel = context.bindCrossDraw();
  const find = fn => [...controls.values()].flatMap(n=>n.all()).find(fn);
  const apply = () => find(n=>n.id === 'drawApply')?.onclick();
  const preview = () => $('#drawPreview').onclick();
  return {panel, $, context, draft, calls, applied, responses, apply, preview, find};
}

test('versioned discovery, mapped selection, zero seed, rules and a single ticket redemption',async()=>{
  const h = mount();
  await h.panel.open();
  h.find(n=>n.dataset.drawMap === 'style').value = 'clothes';
  h.$('#drawExclude').value = 'example/styles/x';
  h.$('#drawExclusive').value = 'one/styles/a, two/styles/a';
  await h.preview();
  const body = h.calls[0][1];
  assert.deepEqual(body.sources,[{provider:'example',id:'styles',version:'1.0',filters:{},mapping:{style:'clothes'}}]);
  assert.equal(body.draw_seed,0);
  assert.deepEqual(body.scope,['clothes']);
  assert.equal(body.exclude[0].entry_id,'x');
  assert.deepEqual(body.exclusive[0].map(ref=>ref.provider),['one','two']);
  assert.equal(h.applied.length,0);
  await Promise.all([h.apply(),h.apply()]);
  assert.deepEqual(h.calls.slice(1),[['draw/apply',{draft_id:'d1',revision:3,ticket:'one'}]]);
  assert.deepEqual(h.applied,[{params:{positive:'before, sample'},materials:[result.items[0].resource],draw:result}]);
});

test('locked fields and original preview survive empty, cancelled and conflicting rerolls',async()=>{
  const h = mount();
  await h.panel.open();
  const pair = {...result,items:[...result.items,{...result.items[0],field:'outfit',entry_id:'s43'}]};
  h.responses.push({...reply,result:pair});
  await h.preview();
  const lock = h.$('#drawResults').all().find(n=>n.type==='checkbox');
  lock.checked=true;
  lock.onchange();
  for (const status of ['empty','cancelled','conflict']) {
    h.responses.push({status,message:status});
    await h.find(n=>n.text==='只重抽此项' && !n.hidden).onclick();
    const body = h.calls.at(-1)[1];
    assert.deepEqual(body.locked,['style']);
    assert.deepEqual(body.scope,['outfit']);
    assert.equal(body.previous,'one');
    assert.equal(body.position,0);
    assert.equal(h.$('#drawStatus').textContent,status);
    assert.equal(lock.checked,true);
  }
  h.responses.push({...reply,result:pair});
  await h.apply();
  assert.deepEqual(h.applied[0].draw,pair);
});

test('changing to a whole engine drops the pending preview and hides reroll actions',async()=>{
  const h = mount();
  await h.panel.open();
  let finish;
  h.responses.push(new Promise(resolve=>{finish=resolve;}));
  const pending = h.preview();
  const mode = h.find(node=>'drawMode' in node.dataset);
  mode.value='engine:example:outfits';
  mode.onchange();
  h.$('#drawControls').children[0].onchange();
  finish(reply);
  await pending;
  assert.equal(h.$('#drawResults').children.length,0);
  await h.preview();
  assert.equal(h.calls.at(-1)[1].engine.id,'outfits');
  assert.equal(h.find(n=>n.text==='只重抽此项'),undefined);
});

test('late, changed, missing and rejected confirmations cannot edit the draft', async()=>{
  for (const kind of ['leave','edit','result','gone','network']) {
    const h = mount();
    await h.panel.open();
    await h.preview();
    let finish, fail;
    h.responses.push(new Promise((resolve,reject)=>{finish=resolve;fail=reject;}));
    const pending = h.apply();
    if (kind==='leave') h.panel.leave();
    if (kind==='edit') h.draft.stale=true;
    if (kind==='gone' || kind==='network') fail(Error(kind));
    else finish(kind==='result' ? {...reply,result:{...result,draw_seed:2}} : reply);
    await pending;
    assert.deepEqual(h.applied,[]);
    assert.equal(h.$('#drawResults').children.length,0);
  }
});

test('style mapping uses explicit targets and independent row and group switches, never a title as text',()=>{
  const {context,draft}=mount();
  const recipe={scope:'library',recipe_id:'r',version:'v3'};
  const member={name:'Ink',version:'v1',model_weight:.8,clip_weight:-.25,active:true};
  const snapshot={groups:[{active:false,loras:[member,{...member,active:false}]}]};
  const chosen={...result,items:[{...result.items[0],recipe,snapshot}]};
  const patch=keys=>context.drawPatch(draft,chosen,keys,false);
  assert.throws(()=>patch(['']),/目标/);
  assert.throws(()=>patch(['moss']),/组开关/);
  draft.loraGroups=1;
  draft.loraParams=group=>assert.equal(group.active,false);
  const applied=plain(patch(['moss']));
  assert.deepEqual(applied.selected,recipe);
  assert.deepEqual(applied.params,{});
  assert.deepEqual(applied.loraDrafts.moss,{active:false,order:0,version:'v3',
    stack:[true,false].map(active=>({name:'Ink',active,strength:.8,clipStrength:-.25,version:'v1'}))});
  snapshot.style_words='aqua';
  assert.equal(patch([null]).params.positive,'before, aqua');
  draft.content.params.positive='{}';
  assert.throws(()=>patch([null]),/结构化/);
  chosen.items[0].snapshot={loras:[{name:'Ink',model_weight:.6}]};
  draft.loraParams=group=>assert.equal(group.stack[0].clipStrength,.6);
  assert.throws(()=>patch([]),/目标/);
  assert.deepEqual(plain(patch(['moss']).params),{});
});
