const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const src = file => readFileSync(join(__dirname, '../web/static', file), 'utf8');
const html = src('index.html');
const plain = value => JSON.parse(JSON.stringify(value));
const seed = '18446744073709551615';
const image = {type:'output', kind:'image', node:'5', subfolder:'folder', filename:'work.png'};
const record = {job_id:'first', operation_id:'batch', workflow:'art', created:1000, target:'one', status:'completed',
  outputs:[{...image, kind:'video', filename:'movie.mp4'},image], output_current:true,
  params:{text:'<img>', seed}, seeds:[{node:'3', key:'noise_seed', value:seed}], warnings:['模型缺失'],
  recipe:{scope:'library', recipe_id:'r', version:'2'}, draw:{draw_seed:'89'}};
const accepted = request => ({operation_id:request.operation_id, target:request.target, batch_id:'new',
  items:[{job_id:'next',status:'accepted'}]});

class Element {
  children = [];
  attrs = {};
  dataset = {};
  classList = {toggle(){}};
  value = '';
  constructor(tag) { this.tag = tag; }
  set innerHTML(_) { throw Error('unsafe rendering'); }
  set textContent(text) { this.children = [String(text)]; }
  get textContent() { return this.children.map(n => n.textContent ?? n).join(''); }
  append(...items) { this.children.push(...items); }
  after(node) { this.nextElementSibling = node; }
  replaceChildren(...items) { this.children = items; }
  setAttribute(k, v) { this.attrs[k] = v; }
  add(option) { if (!this.value) this.value = option.value; this.append(option); }
  get options() { return this.children; }
  addEventListener(event, action) { this[event] = action; }
  showModal() { this.open = this.isConnected = true; }
  close() { this.open = false; this.onclose(); }
  all() { return [this, ...this.children.flatMap(node => node.all?.() || [])]; }
  querySelectorAll(selector) { return this.all().filter(node => node.tag === selector || '.' + node.className === selector); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  button(text) {
    const result = this.querySelectorAll('button').filter(b => b.textContent.includes(text));
    assert.equal(result.length, 1, 'button ' + text + ' · ' + this.textContent);
    return result[0];
  }
  field(name) { return this.all().find(el => el.attrs['aria-label'] === name); }
}

function harness(storage = new Map()) {
  const elements = new Map([...html.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map(m => [m[1], new Element('div')]));
  const $ = selector => elements.get(selector.slice(1));
  const document = {body:new Element('body'), getElementById:id => elements.get(id), createElement:tag => new Element(tag)};
  const h = {admin:true, confirm:true, calls:[], queries:[], applied:[], pages:[], storage, $, records:[record],
    detail:id => ({...record, job_id:id}), preview:{content:{workflow:'art'}}, patch:{params:record.params, loraDrafts:{group:{stack:[]}}},
    relay:accepted, save:async () => ({draft_id:'draft', revision:7})};
  const window = {agentBridgePanels:{ready:()=>true, localAdmin:()=>h.admin, list:()=>[{id:'intake'}]},
    addEventListener(name,fn){this[name]=fn;},
    localStorage:{getItem:k=>storage.get(k) ?? null, setItem:(k,v)=>storage.set(k,v), removeItem:k=>storage.delete(k)},
    MimiDraft:{snapshot:()=>h.preview, save:()=>h.save(), apply:(...args)=>h.applied.push(args)}};
  $('#instanceSel').value = 'one';
  const context = vm.createContext({window, document, $, state:{wf:'art',detail:{id:'art'}},
    MutationObserver:class {observe(){}}, Option:class {constructor(text,value){this.value=String(value);}},
    crypto:{randomUUID:()=> 'operation'}, randomSeed:()=> '123', confirm:()=>h.confirm, toast(){},
    activeImageSlots:()=>[{f:{key:'source'}}], collectParams:(validate,slot)=>({validate,slot}),
    switchPage:tab=>h.pages.push(tab), openImagePanel:path=>h.pages.push(path),
    async post(path,body){
      h.calls.push(plain(body));
      if (path === '/api/studio/relay') return h.relay(body);
      assert.equal(path, '/api/studio/works');
      if (body.action === 'list') return {items:h.records, next_cursor:body.cursor ? null : h.next};
      if (body.action === 'detail') return h.detail(body.job_id);
      if (body.action === 'restore') return {workflow:'art',patch:h.patch};
      if (body.action === 'extract') return {resource_id:'stored',scope:'s',version:'v',preview_ready:true,...h.receipt};
      if (body.action === 'usage') return typeof h.usageReply === 'function' ? h.usageReply(body) : h.usageReply;
      throw Error('Unexpected action');
    },
    async api(path){
      h.queries.push(path);
      if (path === '/api/intake/libraries') return {libraries:[{id:'style',type:'style-md'},
        {id:'disabled',type:'prompt-json',enabled:false},{id:'text',type:'prompt-json'}]};
      if (path === '/api/intake/assets/scope') return {scope:'s'};
      if (path === '/api/batches') return {batches:h.batches || []};
      if (path === '/api/batches?operation_id=operation') return h.lookup();
      throw Error('Unexpected path');
    }});
  for (const file of ['jobs.js','shelf-tools.js','work-history.js']) {
    assert.ok(html.includes('/static/' + file));
    vm.runInContext(src(file), context);
  }
  h.window = window;
  h.queue = $('#refreshQueue').nextElementSibling;
  h.box = document.body;
  h.click = text => h.box.button(text).onclick();
  h.shelf = (extra = {}) => {
    const root = $('#shelfExtraActions');
    root.replaceChildren();
    window['shelf:detail']({detail:{scope:'local',relative:'folder/work.png',kind:'image',...extra}});
    return root;
  };
  h.open = () => h.shelf().button('作品历史与接力').onclick();
  return h;
}

test('gallery scopes exact matches, preserves old tools and applies the original draft ticket once', async () => {
  const h = harness();
  assert.equal(h.shelf({external:true}).children.length,0);
  assert.equal(h.shelf({trash_id:3}).children.length,0);
  await h.open();
  assert.equal(h.$('#stickerOpen').hidden,false);
  assert.deepEqual(h.calls,[{action:'list',output:{scope:'local',relative:'folder/work.png'}},{action:'detail',job_id:'first'}]);
  for (const value of [seed,'模型缺失','<img>','draw_seed','recipe_id']) assert.ok(h.box.textContent.includes(value));
  h.confirm = false;
  await h.click('恢复草稿');
  assert.equal(h.applied.length,0);
  h.confirm = true;
  await h.click('恢复草稿');
  assert.equal(h.applied[0][0],h.patch);
  assert.equal(h.applied[0][0].draw,null);
  assert.equal(h.applied[0][1],h.preview);
  assert.deepEqual(h.pages,['gen']);
  assert.ok(h.calls.every(c=>!c.confirm));
});

test('work restore forwards the frozen draw without calling its provider', async () => {
  const h = harness();
  const {draw} = require('../docs/contracts-v1.json');
  h.detail = id => ({...record,job_id:id,draw:draw.result});
  await h.open();
  await h.click('恢复草稿');
  assert.deepEqual(plain(h.applied[0][0].draw),draw.result);
  assert.deepEqual(h.calls.map(call=>call.action),['list','detail','restore']);
});

test('queue paging, stale detail and non-admin rejection', async () => {
  const h = harness();
  h.admin = false;
  h.window['mimi:taskstatus']();
  assert.equal(h.queue.hidden,true);
  assert.equal(h.shelf().children.length,0);
  await h.queue.onclick();
  assert.equal(h.calls.length,0);
  h.admin = true;
  h.next = 'cursor';
  await h.queue.onclick();
  await h.click('下一页');
  assert.deepEqual(h.calls.at(-1),{action:'list',cursor:'cursor'});
  await h.click('上一页');
  let resolve;
  h.detail = () => new Promise(done => {resolve=done;});
  const delayed = h.click('first');
  await h.click('关闭');
  await h.queue.onclick();
  resolve(record);
  await delayed;
  assert.ok(!h.box.textContent.includes(seed));
});

test('real lazy batch rows enter history, retry sends only the failed stage and checks target', async () => {
  const h = harness();
  h.batches = [{batch_id:'b',operation_id:'op',status:'failed',target:'one',items:[{job_id:'failed',status:'failed'}]}];
  await h.window.MimiJobs.restore();
  const details = h.$('#queueNotice').nextElementSibling.querySelector('details');
  details.open = true;
  details.matches = selector => selector === '.batch-row > details';
  h.$('#tab-queue').toggle({target:details});
  details.ontoggle();
  details.toggle();
  h.detail = id => ({...record,job_id:id,status:'failed',origin:{job_id:'original',action:'branch',output_index:1}});
  await details.button('生成记录').onclick();
  assert.deepEqual(h.calls[0],{action:'detail',job_id:'failed'});
  assert.ok(h.box.textContent.includes('来源 · 工作流接力 · 产物 2'));
  h.$('#instanceSel').value = 'other';
  await h.click('重试失败阶段');
  assert.equal(h.calls.length,1);
  h.$('#instanceSel').value = 'one';
  await h.click('重试失败阶段');
  assert.deepEqual(h.calls[1],{action:'retry',target:'one',operation_id:'operation',job_id:'failed',confirm:true});
  assert.deepEqual(h.calls[2],{action:'detail',job_id:'next'});
});

test('relay freezes slot and draft revision, avoids double click and recovers a lost response by GET', async () => {
  const h = harness();
  await h.open();
  h.relay = () => {throw Error('timeout');};
  h.lookup = () => accepted(h.calls[2]);
  const click = h.box.button('接力生成').onclick;
  await Promise.all([click(),click()]);
  assert.deepEqual(h.calls[2],{action:'branch',job_id:'first',output_index:1,workflow:'art',slot:'source',
    params:{validate:true,slot:'source'},draft_id:'draft',revision:7,target:'one',operation_id:'operation',confirm:true});
  assert.equal(h.calls.filter(c=>c.confirm).length,1);
  assert.equal(h.queries[0],'/api/batches?operation_id=operation');
  assert.equal(h.storage.size,0);
});

test('unresolved reseed persists only the operation reference and blocks replay after reload', async () => {
  const h = harness();
  await h.open();
  h.relay = h.lookup = () => {throw Error('offline');};
  h.box.field('新种子').value = '18446744073709551616';
  await h.click('换种子生成');
  assert.equal(h.calls.length,2);
  h.box.field('新种子').value = '18446744073709551614';
  await h.click('换种子生成');
  assert.equal(h.calls[2].seed,'18446744073709551614');
  assert.deepEqual(JSON.parse([...h.storage.values()][0]),{target:'one',operation_id:'operation'});
  const next = harness(h.storage);
  await next.open();
  await next.click('换种子生成');
  assert.equal(next.calls.length,2);
  next.lookup = () => accepted(h.calls[2]);
  await next.click('核对接管');
  assert.equal(next.storage.size,0);
  assert.deepEqual(next.calls.at(-1),{action:'detail',job_id:'next'});
});

test('resume from a durable upload receipt sends only the original operation and instance', async () => {
  const h = harness();
  await h.open();
  h.relay = h.lookup = () => {throw Error('offline');};
  await h.click('接力生成');
  const next = harness(h.storage);
  await next.open();
  next.lookup = () => {throw Object.assign(Error('missing'), {code:'batch_not_found'});};
  await next.click('核对接管');
  await next.click('续接已上传阶段');
  assert.deepEqual(next.calls.at(-2),{action:'resume',operation_id:'operation',target:'one',confirm:true});
  assert.equal(next.storage.size,0);
});

test('editable seed mapping controls availability and only sends a field key for multiple choices', async () => {
  const h = harness();
  const fields = [];
  h.detail = id => ({...record,job_id:id,seed_fields:fields});
  await h.open();
  assert.ok(!h.box.textContent.includes('换种子生成'));
  assert.ok(h.box.textContent.includes('请恢复草稿后调整'));
  fields.push({key:'first',label:'初采',node:'3',input:'noise_seed'});
  await h.click('刷新记录');
  assert.equal(h.box.field('要修改的种子'),undefined);
  await h.click('换种子生成');
  assert.deepEqual(h.calls[3],{action:'reseed',job_id:'first',target:'one',operation_id:'operation',seed:'123',confirm:true});
  fields.push({key:'second',label:'精修',node:'4',input:'seed'});
  await h.click('刷新记录');
  const field = h.box.field('要修改的种子');
  assert.deepEqual(field.options.map(option=>option.value),['first','second']);
  field.value = 'second';
  await h.click('换种子生成');
  assert.equal(h.calls.at(-2).seed_field,'second');
});

test('only chosen enabled libraries receive content, and the image is explicitly opted in', async () => {
  const h = harness();
  h.detail = () => ({...record,output_current:false});
  await h.open();
  assert.ok(!h.box.textContent.includes('在图库查看'));
  await h.click('提取入库');
  assert.equal(h.box.field('LoRA 提取方式'),undefined);
  await h.click('确认入库');
  assert.equal(h.calls.length,2);
  const checks = h.box.querySelectorAll('input').filter(input => input.type === 'checkbox');
  assert.equal(checks.length,3);
  checks[1].checked = checks[2].checked = true;
  await h.click('确认入库');
  assert.deepEqual(h.calls[2],{action:'extract',job_id:'first',scope:'s',targets:['text'],confirm:true,output_index:1});
  assert.ok(h.box.textContent.includes('已入库 · stored · v'));
});

test('work extraction defaults to actual switches and reports editable group fallback alongside the receipt', async () => {
  for (const editable of [false,true]) {
    const h = harness();
    h.detail = () => ({...record,loraDrafts:{ink:{stack:[]},k2:{stack:[]}}});
    await h.open();
    await h.click('提取入库');
    const mode = h.box.field('LoRA 提取方式');
    assert.equal(mode.value,'execution');
    assert.match(h.box.textContent,/各行均保存为停用/);
    if (editable) {
      mode.value = 'editable';
      mode.onchange();
      assert.match(h.box.textContent,/整组和逐行开关/);
      h.receipt = {duplicate:true,warnings:['ink 缺少对应草稿修订，仅保存 LoRA 执行值']};
    }
    h.box.querySelectorAll('input').find(input=>input.type==='checkbox').checked = true;
    await h.click('确认入库');
    const request = {action:'extract',job_id:'first',scope:'s',targets:['style'],confirm:true};
    if (editable) request.group_mode = 'editable';
    assert.deepEqual(h.calls.at(-1),request);
    if (editable) assert.match(h.box.textContent,/库中已有 · stored · v.*ink 缺少对应草稿修订，仅保存 LoRA 执行值/);
  }
});

test('multiple matching rows require explicit selection; list, parent, child and output navigation use their own IDs', async () => {
  const h = harness();
  h.records = [record, {...record,job_id:'other'}];
  h.detail = id => ({...record, job_id:id, origin:{job_id:'before',action:'reseed'}, children:[{...record,job_id:'child'}]});
  await h.open();
  assert.equal(h.calls.length,1);
  await h.click('other');
  await h.click('来源');
  await h.click('child');
  assert.deepEqual(h.calls.slice(1).map(call=>call.job_id),['other','before','child']);
  await h.click('同批次');
  assert.deepEqual(h.calls.at(-1),{action:'list',operation_id:'batch'});
  await h.click('first');
  const view = h.box.querySelectorAll('button').filter(b=>b.textContent==='在图库查看');
  await view[1].onclick();
  assert.deepEqual(h.pages,['folder/work.png']);
});

test('declined or rejected branch stays editable; unknown upload blocks further writes', async () => {
  const h = harness();
  await h.open();
  h.confirm = false;
  await h.click('接力生成');
  assert.equal(h.calls.length,2);
  h.confirm = true;
  h.relay = () => {throw Object.assign(Error('rejected'), {status:403});};
  await h.click('接力生成');
  assert.equal(h.storage.size,0);
  assert.equal(h.queries.length,0);
  h.relay = () => {throw Object.assign(Error('uncertain'), {status:400,code:'upload_unknown'});};
  await h.click('接力生成');
  await h.click('接力生成');
  assert.equal(h.storage.size,1);
  assert.equal(h.calls.filter(call=>call.confirm).length,2);
  h.lookup = () => {throw Object.assign(Error('missing'), {code:'batch_not_found'});};
  await h.click('核对接管');
  assert.equal(h.storage.size,1);
  await h.click('结束核对');
  assert.equal(h.storage.size,0);
});

test('material usage loads on demand, renders each kind and scope, and opens recent jobs', async () => {
  const h = harness();
  h.usageReply = {target:'one',jobs:3,partial:false,items:[
    {kind:'lora',scope:'',name:'folder/style.safetensors',uses:3,last_used:1030,jobs:[
      {job_id:'lora-new',workflow:'art',created:1030},
      {job_id:'lora-mid',workflow:'art',created:1020},
      {job_id:'lora-old',workflow:'art',created:1010},
    ]},
    {kind:'character',scope:'creative',name:'actor-a',uses:1,last_used:1040,jobs:[
      {job_id:'char-new',workflow:'portrait',created:1040},
    ]},
    {kind:'wardrobe',scope:'',name:'shared-set',uses:2,last_used:1020,jobs:[
      {job_id:'shared-new',workflow:'art',created:1020},
      {job_id:'shared-old',workflow:'art',created:1010},
    ]},
    {kind:'wardrobe',scope:'actor-a',name:'private-set',uses:1,last_used:1010,jobs:[
      {job_id:'private-old',workflow:'art',created:1010},
    ]},
    {kind:'resource',scope:'material',name:'asset-1',uses:2,last_used:1020,jobs:[
      {job_id:'asset-new',workflow:'art',created:1020},
      {job_id:'asset-old',workflow:'art',created:1010},
    ]},
  ]};
  await h.open();
  assert.deepEqual(h.calls.map(call => call.action), ['list','detail']);
  assert.ok(h.calls.every(call => call.action !== 'usage'));

  await h.click('素材使用记录');
  assert.deepEqual(h.calls.at(-1), {action:'usage'});
  const text = h.box.textContent;
  assert.match(text, /素材使用记录/);
  assert.match(text, /从最近 16 个批次中查看当前实例的 3 件已完成任务（最多 64 件）/);
  assert.match(text, /同一素材每件计一次，展开可查看最近 3 件作品/);
  assert.doesNotMatch(text, /每类最多展示 12 项/);
  for (const value of [
    'LoRA','folder/style.safetensors','3 次','角色','actor-a','服装','shared-set','公共款',
    'private-set','角色 actor-a','素材','asset-1','库 material','2 次',
  ]) assert.ok(text.includes(value), value);
  const sections = h.box.querySelectorAll('details');
  assert.equal(sections.length, 5);
  assert.match(sections[0].children[0].textContent, /folder\/style\.safetensors.*3 次.*最近 /);
  assert.equal(sections[0].querySelectorAll('button').length, 3);
  for (const value of ['lora-new','lora-mid','lora-old','art']) {
    assert.ok(sections[0].textContent.includes(value), value);
  }

  await h.click('lora-new');
  assert.deepEqual(h.calls.at(-1), {action:'detail',job_id:'lora-new'});
  await h.click('素材使用记录');
  assert.deepEqual(h.calls.at(-1), {action:'usage'});
  h.$('#instanceSel').value = 'other';
  await h.box.button('lora-mid').onclick();
  assert.ok(h.box.textContent.includes('实例已切换，请刷新素材使用记录。'));
  assert.deepEqual(h.calls.at(-1), {action:'usage'});
});

test('material usage reports empty, partial and failure states and retries in place', async () => {
  const h = harness();
  await h.open();
  h.usageReply = {target:'one',jobs:0,partial:false,items:[]};
  await h.click('素材使用记录');
  assert.ok(h.box.textContent.includes('近期没有可核对的素材使用记录。'));
  assert.ok(!h.box.textContent.includes('每类最多展示 12 项'));

  h.usageReply = {target:'one',jobs:16,partial:true,items:[
    {kind:'resource',scope:'material',name:'item<&>',uses:16,last_used:1000,jobs:[
      {job_id:'last-job',workflow:'art',created:1000},
    ]},
  ]};
  await h.click('刷新');
  assert.ok(h.box.textContent.includes('当前实例的 16 件已完成任务'));
  assert.ok(h.box.textContent.includes('每类最多展示 12 项，缺失或过大的来源记录已略过。'));
  assert.ok(h.box.textContent.includes('item<&>'));

  h.usageReply = () => {throw Error('账本暂不可读');};
  await h.click('刷新');
  assert.ok(h.box.textContent.includes('账本暂不可读'));
  h.usageReply = {target:'one',jobs:1,partial:false,items:[
    {kind:'lora',scope:'',name:'recovered.safetensors',uses:1,last_used:1100,jobs:[
      {job_id:'recovered-job',workflow:'art',created:1100},
    ]},
  ]};
  await h.click('重新读取');
  assert.ok(h.box.textContent.includes('recovered.safetensors'));
  assert.ok(!h.box.textContent.includes('账本暂不可读'));
  assert.equal(h.calls.at(-1).action,'usage');
});

test('late material usage response cannot overwrite a closed or newer history view', async () => {
  const h = harness();
  await h.open();
  let release;
  h.usageReply = () => new Promise(resolve => {release = resolve;});
  const pending = h.click('素材使用记录');
  await h.click('关闭');
  await h.queue.onclick();
  release({target:'one',jobs:1,partial:false,items:[
    {kind:'lora',scope:'',name:'stale.safetensors',uses:1,last_used:1,jobs:[]},
  ]});
  await pending;
  assert.ok(!h.box.textContent.includes('stale.safetensors'));
  assert.deepEqual(h.calls.at(-1), {action:'list'});
});
