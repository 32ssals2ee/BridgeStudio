const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const {setImmediate: settle} = require('node:timers/promises');
const vm = require('node:vm');

class Element {
  children = [];
  classList = {toggle() {}};
  value = '';
  textContent = '';
  scrollTop = 0;
  clientHeight = 300;
  open = false;
  constructor(tagName = '') { this.tagName = tagName.toUpperCase(); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) {
    if (key === 'class') this.className = value;
    else if (key === 'open') this.open = true;
    else this[key] = value;
  }
  removeAttribute(key) {
    if (key === 'class') this.className = '';
    else if (key === 'open') this.open = false;
    else delete this[key];
  }
  showModal() { this.open = true; }
  close() { this.open = false; this.onclose?.(); }
  focus() { this.focused = true; }
  querySelector() { return null; }
  addEventListener() {}
  scrollIntoView() {}
  click() { return this.onclick(); }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
  button(label) {
    const found = this.all().find(child => child.onclick && child.textContent === label);
    assert.ok(found, '缺少按钮 ' + label);
    return found;
  }
}

const recipe = {scope:'S', recipe_id:'R', version:'v2', current_version:'v2', title:'水墨',
  favorite:false, versions:[], images:[], sources:[], related:[]};
const result = {scope:'S', revision:3, counts:{recipe:1, family:1, image:1}};

function mount(respond, sessionStorage = {getItem:() => null, removeItem() {}}) {
  const nodes = new Map();
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  }
  const views = byId('recipe-views');
  const tabs = ['image', 'recipe', 'family'].map(view => Object.assign(new Element(), {dataset:{view}}));
  views.querySelectorAll = () => tabs;
  const detail = byId('recipe-detail');
  detail.hidden = true;
  byId('recipe-filter').querySelector = () => new Element();
  const body = new Element('body');
  const document = {
    body,
    getElementById: byId,
    createElement: tag => new Element(tag),
    querySelectorAll: () => [],
    querySelector(selector) {
      if (selector === 'meta[name="intake-standalone"]') return null;
      assert.equal(selector, 'dialog.archive-preview[open]');
      return body.all().find(node => node.tagName === 'DIALOG' &&
        String(node.className || '').split(/\s+/).includes('archive-preview') && node.open) || null;
    },
  };
  const requests = [], drafts = [], errors = [];
  let filters;
  const context = vm.createContext({
    AbortController, AbortSignal, URLSearchParams,
    addEventListener(type, callback) { if (type === 'mimi:performance') this.performanceChange = callback; },
    document,
    sessionStorage,
    RecipeFilters:{mount(node, handlers) { filters = handlers; return {restore() {}, summary() {}}; }},
    RecipeDraft:{mount(node, item) { drafts.push(item); }, works() {}}, RecipeVariants:{mount() {}, diffText() {}},
  });
  context.window = context;
  context.parent = context;
  for (const name of ['app-core', 'app-styles', 'app-manage', 'recipe-browser']) {
    const source = readFileSync(join(__dirname, '../plugins/intake/static/' + name + '.js'), 'utf8');
    vm.runInContext(source, context, {filename:name + '.js'});
  }
  context.toast = (message, kind) => { if (kind === 'err') errors.push(message); };
  context.api = (path, options) => {
    const query = Object.fromEntries(new URL(path, 'https://example.test').searchParams);
    requests.push(query);
    return respond(query, options);
  };
  context.RecipeBrowser.init();
  return {views, tabs, filters, drafts, errors, requests, detail, byId, studioButton:context.studioButton,
    host:context.parent, grid:byId('recipe-grid'),
    pager:byId('recipe-pages'), search:byId('style-search'), reload:context.loadStyles,
    context:byId('recipe-context'), document, reopen:() => context.selectTab('styles')};
}

test('a late list response cannot overwrite newer search results', async () => {
  let finish, firstSignal;
  const ui = mount((query, {signal}) => {
    if (JSON.parse(query.filters).q) return {...result, items:[recipe]};
    firstSignal = signal;
    return new Promise(resolve => { finish = resolve; });
  });
  const pending = ui.reload();
  ui.search.value = '水墨';
  await ui.reload();
  assert.equal(firstSignal.aborted, true);
  finish({...result, items:[]});
  await pending;
  assert.ok(ui.grid.all().some(node => node.textContent === recipe.title));
  assert.equal(ui.grid.inert, false);
});

test('an interrupted iframe restore and missing comparison still reopen the selected version', async () => {
  const ref = {scope:'S', recipe_id:'R', version:'v2'};
  const stored = JSON.stringify({scope:'S', revision:3, view:'recipe', search:'水墨', sort:'newest', filters:{},
    pages:{}, selected:{recipe:ref}, open:true, compare:{...ref, recipe_id:'missing'}});
  const records = new Map([['intake.recipe.location', stored]]);
  const storage = {getItem:key => records.get(key) ?? null, removeItem:key => records.delete(key)};
  const respond = query => {
    if (query.recipe_id === 'missing') throw Error('版本不可用');
    return {...result, items:[recipe], item:recipe};
  };
  mount(respond, storage);
  const ui = mount(respond, storage);
  await ui.reload();
  assert.equal(ui.search.value, '水墨');
  assert.equal(ui.grid.children.length, 1);
  assert.equal(ui.drafts[0].version, 'v2');
});

test('keyboard view changes preserve page and scroll until filters change', async () => {
  const ui = mount(query => ({...result, items:[], next_cursor:query.cursor ? null : 'page-two'}));
  await ui.reload();
  await ui.pager.button('下一页').click();
  assert.equal(ui.pager.button('下一页').disabled, true);
  ui.grid.scrollTop = 153;
  ui.views.onkeydown({target:ui.tabs[1], key:'End', preventDefault() {}});
  await settle();
  assert.equal(ui.tabs[2].focused, true);
  assert.equal(ui.requests.at(-1).view, 'family');
  assert.equal(ui.requests.at(-1).cursor, undefined);
  ui.tabs[1].click();
  await settle();
  assert.equal(ui.requests.at(-1).cursor, 'page-two');
  assert.equal(ui.grid.scrollTop, 153);
  ui.filters.change({filters:{favorite:false}, sort:'oldest'});
  await settle();
  const query = ui.requests.at(-1);
  assert.equal(query.cursor, undefined);
  assert.equal(query.sort, 'oldest');
  assert.deepEqual(JSON.parse(query.filters), {favorite:false});
  assert.equal(ui.pager.button('上一页').disabled, true);
});

test('returning to the studio dismisses only an accepted prompt, and opening styles exits hidden modals', () => {
  const ui=mount(()=>({...result,items:[]}));
  const reader=ui.byId('prompt-reader'), editor=ui.byId('prompt-editor');
  for (const dialog of [reader,editor]) {
    dialog.open=true;
    dialog.close=()=>{dialog.open=false;};
  }
  const sent=[];
  ui.host.postMessage=message=>sent.push(message);
  ui.host.location={origin:'https://example.test'};
  const send=ui.studioButton('boat','');
  send.closest=()=>reader;
  send.click();
  assert.ok(reader.open);
  ui.host.beginBridgeEdit=()=> 'ticket';
  send.click();
  assert.equal(sent.length,1);
  assert.equal(reader.open,false);
  assert.equal(editor.open,true);
  reader.open=true;
  ui.reopen();
  assert.equal(reader.open,false);
  assert.equal(editor.open,false);
});

test('leaving generation closes an open archive preview while gen keeps it in frame mode', async () => {
  const ui = mount(() => ({...result, items:[]}));
  assert.equal(ui.host.MODE, 'frame');
  const preview = ui.document.createElement('dialog');
  preview.className = 'asset-info archive-preview';
  ui.document.body.append(preview);
  assert.equal(ui.document.querySelector('dialog.archive-preview[open]'), null);
  preview.showModal();
  assert.equal(ui.document.querySelector('dialog.archive-preview[open]'), preview);
  ui.host.genState.loaded = true;
  ui.host.selectTab('gen');
  assert.equal(preview.open, true);
  assert.equal(ui.document.querySelector('dialog.archive-preview[open]'), preview);
  ui.reopen();
  assert.equal(preview.open, false);
  assert.equal(ui.document.querySelector('dialog.archive-preview[open]'), null);
  await settle();
});

test('a parked browser picks up a workflow save in all views with one list request', async () => {
  let committed = false;
  const ui = mount(() => committed ? {...result, items:[recipe]} :
    {...result, revision:2, counts:{image:0, recipe:0, family:0}, items:[]});
  ui.search.value = '水墨';
  await ui.reload();
  assert.deepEqual(ui.tabs.map(tab => tab.textContent), ['图片 0', '配方 0', '画风族 0']);
  committed = true;
  ui.reopen();
  await settle();
  assert.equal(ui.requests.length, 2);
  assert.deepEqual(JSON.parse(ui.requests[1].filters), {q:'水墨'});
  assert.deepEqual(ui.tabs.map(tab => tab.textContent), ['图片 1', '配方 1', '画风族 1']);
  assert.equal(ui.grid.children.length, 1);
});

test('availability rechecks on panel return, instance reload and expired inventory cursor', async () => {
  const filters = {lora_status:'missing', status:'available'};
  const stored = JSON.stringify({scope:'S', revision:3, view:'recipe', search:'', sort:'newest', filters,
    pages:{recipe:{cursors:[null,'prior-instance'], top:25}}});
  let missing = true;
  const ui = mount(query => {
    if (query.cursor) throw Object.assign(Error('游标无效'), {code:'bad_param'});
    return {...result, items:missing ? [recipe] : [], item:recipe, next_cursor:missing ? 'inventory' : null};
  }, {getItem:() => stored});
  await ui.reload();
  assert.equal(ui.requests.length, 2);
  assert.equal(ui.requests.at(-1).cursor, undefined);
  assert.deepEqual(JSON.parse(ui.requests.at(-1).filters), filters);
  assert.equal(ui.grid.children.length, 1);
  missing = false;
  await ui.pager.button('下一页').click();
  assert.equal(ui.requests.at(-2).cursor, 'inventory');
  assert.equal(ui.requests.at(-1).cursor, undefined);
  assert.equal(ui.grid.children.length, 0);
  missing = true;
  ui.reopen();
  await settle();
  assert.equal(ui.grid.children.length, 1);
  assert.deepEqual(JSON.parse(ui.requests.at(-1).filters), filters);
  await ui.grid.children[0].click();
  const editor = new Element();
  ui.detail.append(editor);
  missing = false;
  ui.reopen();
  await settle();
  assert.equal(ui.grid.children.length, 0);
  assert.ok(ui.detail.children.includes(editor));
});

test('stack results retain a separately locatable current reference until reset', async () => {
  const filters = {relation:'stack', relative_to:'R', lora_status:'unknown'};
  const match = {...recipe, recipe_id:'M', title:'搭配'};
  const ui = mount(query => {
    if (!query.limit) return {...result, item:query.recipe_id === 'R' ? recipe : match};
    if (JSON.parse(query.filters).recipe_id) return {...result, items:[recipe]};
    return {...result, items:query.view === 'recipe' ? [match] : []};
  });
  ui.filters.change({filters, sort:'newest'});
  await settle();
  await ui.grid.children[0].click();
  await ui.detail.button('返回列表').click();
  await ui.tabs[2].click();
  assert.deepEqual(JSON.parse(ui.requests.at(-1).filters), filters);
  await ui.context.button('定位参照配方').click();
  assert.deepEqual(JSON.parse(ui.requests.at(-2).filters), {recipe_id:'R'});
  assert.deepEqual(ui.requests.at(-1), {view:'recipe', scope:'S', recipe_id:'R', version:'v2'});
  assert.deepEqual(ui.drafts.map(item => item.title), ['搭配','水墨']);
  ui.filters.change({filters:{}, sort:'newest', reset:true});
  await settle();
  assert.deepEqual(JSON.parse(ui.requests.at(-1).filters), {});
  assert.ok(!ui.context.all().some(node => node.textContent === '定位参照配方'));
});

test('an image bound to two versions waits for an explicit choice before offering a draft', async () => {
  const old = {...recipe, version:'v1'};
  const image = {scope:'S', resource_id:'I', version:'img', recipes:[recipe, old]};
  const ui = mount(query => {
    if (query.limit) return {...result, items:[image]};
    return {...result, item:query.view === 'image' ? image : old};
  });
  ui.tabs[0].click();
  await settle();
  await ui.grid.children[0].click();
  assert.equal(ui.drafts.length, 0);
  assert.equal(ui.requests.some(query => query.view === 'recipe'), false);
  await ui.detail.button('水墨 · v1').click();
  assert.deepEqual(ui.requests.at(-1), {view:'recipe', scope:'S', recipe_id:'R', version:'v1'});
  assert.deepEqual(ui.drafts.map(item => item.version), ['v1']);
});

test('family detail keeps the filtered variant and only admits known legacy thumbnail paths', async () => {
  const thumb='/api/intake/thumb?h='+'a'.repeat(40);
  const match={...recipe, family_id:'F', thumb_url:thumb+'&t='};
  const main={...match,recipe_id:'main',title:'主画风'};
  const family={scope:'S',family_id:'F',main,recipe:match,recipes:[main,match],recipe_count:2};
  const ui=mount(query=>{
    if (query.limit) return {...result,items:[family,{...family,recipe:{...match,thumb_url:'/api/other'}}]};
    if (query.view==='family') return {...result,item:{...family,recipe:main}};
    return {...result,item:match};
  });
  await ui.tabs[2].click();
  assert.deepEqual(ui.grid.all().filter(n=>n.src).map(n=>n.src),[thumb]);
  assert.ok(ui.grid.all().some(n=>n.textContent==='命中变种'));
  await ui.grid.children[0].click();
  assert.equal(ui.requests.at(-1).recipe_id,match.recipe_id);
  assert.equal(ui.drafts[0].title,match.title);
});

test('a rejected favorite restores controls and a retry refreshes the selected recipe', async () => {
  const writes = [];
  const ui = mount((query, {method, body}) => {
    if (method === 'POST') {
      writes.push(structuredClone(body));
      if (writes.length === 1) throw Error('写入被拒绝');
      return {...result, revision:4};
    }
    const item = {...recipe, favorite:writes.length === 2};
    return {...result, revision:item.favorite ? 4 : 3, items:[item], item};
  });
  await ui.reload();
  await ui.grid.children[0].click();
  await ui.detail.button('收藏配方').click();
  assert.deepEqual(ui.errors, ['写入被拒绝']);
  assert.equal(ui.views.inert, false);
  assert.equal(ui.search.disabled, false);
  assert.equal(ui.detail.button('收藏配方')['aria-pressed'], 'false');
  await ui.detail.button('收藏配方').click();
  const payload = {scope:'S', revision:3, action:'favorite', value:true,
    recipe:{scope:'S', recipe_id:'R', version:'v2'}};
  assert.deepEqual(writes, [payload, payload]);
  assert.equal(ui.detail.button('取消收藏配方')['aria-pressed'], 'true');
});

test('visual search uses the chosen recipe version and opens the linked historical snapshot', async () => {
  const anchor = {scope:'S', resource_id:'A', version:'a'};
  const pic = {scope:'S', resource_id:'B', version:'b'};
  const old = {...recipe, version:'v1', lora_count:0};
  const chosen = {...recipe, images:[{...pic, recipe_version:'v1'}, {...anchor, recipe_version:'v2'}]};
  const candidate = {...pic, recipes:[old], suggested:true, score:95, color:90, layout:100};
  const ui = mount(query => {
    if (query.view === 'visual') {
      return {...result, image:anchor, checked:2, skipped:0, items:[candidate], next_cursor:null};
    }
    if (query.limit) return {...result, items:[chosen]};
    if (query.view === 'image') return {...result, item:candidate};
    return {...result, item:query.version === 'v1' ? old : chosen};
  });
  await ui.reload();
  await ui.grid.children[0].click();
  assert.ok(!ui.requests.some(q => q.view === 'visual'));
  await ui.detail.button('查找相似图片').click();
  assert.deepEqual(ui.requests.at(-1), {view:'visual', ...anchor, limit:'24'});
  assert.ok(ui.detail.all().some(n => n.textContent === '视觉建议组 · 1 张 · 1 个配方版本'));
  await ui.detail.button('水墨 · 历史 · v1 · 无启用的 LoRA').click();
  assert.deepEqual(ui.requests.slice(-2), [{view:'image', ...pic}, {view:'recipe', scope:'S', recipe_id:'R', version:'v1'}]);
  assert.deepEqual(ui.drafts.map(row => row.version), ['v2', 'v1']);
});

test('visual batches pause for foreground work, resume, and drop late results on selection change', async () => {
  const a = {scope:'S', resource_id:'A', version:'a', recipes:[]};
  const b = {...a, resource_id:'B', version:'b', caption:'late match'};
  let finish, pending;
  const ui = mount((query, {signal}) => {
    if (query.view !== 'visual') return {...result, items:[a, b], item:query.resource_id === 'B' ? b : a};
    if (!query.cursor) return {...result, image:a, checked:1, skipped:1, items:[], next_cursor:'next'};
    pending = signal;
    return new Promise(resolve => { finish = () => resolve({...result, image:a, checked:1, skipped:0,
      items:[b], next_cursor:null}); });
  });
  ui.tabs[0].click();
  await settle();
  await ui.grid.children[0].click();
  ui.host.performanceChange({detail:{backgroundConcurrency:0}});
  await ui.detail.button('查找相似图片').click();
  assert.equal(ui.requests.at(-1).view, 'image');
  ui.host.performanceChange({detail:{backgroundConcurrency:1}});
  await ui.detail.button('查找相似图片').click();
  assert.equal(ui.requests.at(-1).limit, '4');
  const run = ui.detail.button('连续检索到末尾').click();
  assert.equal(ui.requests.at(-1).cursor, 'next');
  await ui.grid.children[1].click();
  assert.ok(pending.aborted);
  finish();
  await run;
  assert.ok(!ui.detail.all().some(node => node.textContent.includes('视觉建议组')));
  assert.ok(!ui.detail.all().some(node => node.textContent === '排除此相似图'));
});

test('a recipe without an indexed example at this version never searches another snapshot', async () => {
  const item = {...recipe, images:[{scope:'S', resource_id:'A', version:'a', recipe_version:'v1'}]};
  const ui = mount(() => ({...result, items:[item], item}));
  await ui.reload();
  await ui.grid.children[0].click();
  assert.ok(ui.detail.all().some(node => node.textContent.includes('此版本没有已索引例图')));
  assert.ok(!ui.detail.all().some(node => node.textContent === '查找相似图片'));
});

test('revoking a source between batches clears earlier matches and stale actions', async () => {
  const image = {scope:'S', resource_id:'A', version:'a', recipes:[]};
  const ui = mount(query => {
    if (query.view !== 'visual') return {...result, items:[image], item:image};
    if (query.cursor) throw Object.assign(Error('来源已停用'), {code:'bad_param'});
    return {...result, image, checked:1, skipped:0, next_cursor:'next', items:[{...image, resource_id:'B'}]};
  });
  ui.tabs[0].click();
  await settle();
  await ui.grid.children[0].click();
  await ui.detail.button('查找相似图片').click();
  assert.ok(ui.detail.button('排除此相似图'));
  await ui.detail.button('继续检索').click();
  assert.ok(ui.detail.all().some(node => node.textContent === '来源已停用'));
  assert.ok(!ui.detail.all().some(node => node.textContent === '排除此相似图'));
  assert.ok(ui.detail.button('刷新画风库'));
});
