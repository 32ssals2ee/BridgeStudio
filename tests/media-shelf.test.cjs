'use strict';
// Execute the real ordered classic scripts with synthetic UI, media and host responses only.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
function src(name) {
  const code = readFileSync(join(__dirname, '..', 'web', 'static', name), 'utf8');
  if (name !== 'creation-stats.js') return code;
  // Mount the leaf module in the existing synthetic DOM without experimental VM modules.
  return code.replace('export function mountStats', 'function mountStats') +
    '\nwindow.CreationStats = mountStats({api, el:document.getElementById, reload:()=>CreationStats.load()});';
}
const html = src('index.html');
const parsed = [...html.matchAll(/<(\w+)\b([^>]*?\bid="([^"]+)"[^>]*)>/g)];
const plain = value => JSON.parse(JSON.stringify(value));
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => {resolve = done; reject = fail;});
  return {resolve,reject,promise};
}
class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.value = ''; this.textContent = ''; this.children = [];
    this.dataset = {}; this.attributes = {}; this.hidden = this.disabled = this.open = false;
    this.style = {setProperty(k,v) {this[k] = v;}};
    const classes = new Set();
    this.classList = {contains:k => classes.has(k), add:k => classes.add(k), remove:k => classes.delete(k),
      toggle:(k,v) => v ? classes.add(k) : classes.delete(k)};
    this.playCount = this.pauseCount = this.released = 0;
  }
  addEventListener(name,fn) {
    const key = 'on' + name, previous = this[key];
    if (!previous) { this[key] = fn; return; }
    if (previous === fn || previous.__listeners?.includes(fn)) return;
    const listeners = [...(previous.__listeners || [previous]), fn];
    const dispatch = event => { for (const listener of listeners) listener.call(this, event); };
    dispatch.__listeners = listeners;
    this[key] = dispatch;
  }
  set className(v) { for (const c of v.split(' ')) this.classList.add(c); }
  setAttribute(k,v) {this.attributes[k] = String(v);}
  getAttribute(k) {return this.attributes[k] ?? null;}
  removeAttribute(k) {delete this.attributes[k]; if (k === 'src') this.src = '';}
  get ariaPressed() {return this.getAttribute('aria-pressed');}
  set ariaPressed(v) {this.setAttribute('aria-pressed',v);}
  set selectedIndex(index) {this.value = this.children[index]?.value ?? '';}
  get firstElementChild() {return this.children[0] || null;}
  append(...items) {for (const item of items) {item.parentNode = item.parentElement = this; this.children.push(item);}}
  contains(target) {for (let node = target; node; node = node.parentElement) if (node === this) return true; return false;}
  insertBefore(item, next) {
    if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(child => child !== item);
    const index = next ? this.children.indexOf(next) : this.children.length;
    assert.notEqual(index, -1);
    item.parentNode = item.parentElement = this;
    this.children.splice(index, 0, item);
  }
  prepend(item) {this.insertBefore(item, this.firstElementChild);}
  replaceChildren(...items) {
    for (const child of this.children) {
      if (child.parentNode === this) child.parentNode = child.parentElement = null;
    }
    this.children.length = 0;
    this.append(...items);
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this);
    this.parentNode = this.parentElement = null;
  }
  showModal() {assert.equal(this.open,false); this.open = true;}
  close() {this.open = false; this.onclose?.();}
  click(options = {}) {if (!this.disabled) return this.onclick?.({target:this,currentTarget:this,...options});}
  toggle(checked) {this.checked = checked; return this.onchange?.({target:this});}
  focus() {this.focused = true;}
  play() {this.playCount++; return Promise.resolve();}
  pause() {this.pauseCount++;}
  load() {this.released++;}
  querySelectorAll(tag) {return this.children.flatMap(c => [...(c.tagName === tag.toUpperCase() ? [c] : []), ...c.querySelectorAll(tag)]);}
  querySelector(selector) {
    assert.equal(selector, 'button[tabindex="0"]');
    return this.querySelectorAll('button').find(item => item.tabIndex === 0);
  }
}
function row(relative = '子目录/a + #.png', patch = {}) {
  const kind = relative.endsWith('mp4') ? 'video' : 'image';
  return {scope:'A',relative,name:relative.split('/').pop(),version:'v-1',default:true,kind,
    url:'/file/' + encodeURIComponent(relative),thumb:'/preview',size:12345,mtime:42,
    favorite:false,tags:['夏日'],source:'comfyui',auto:{positive:'sky',negative:'noise',source:'comfyui'},
    positive:'sky',negative:'noise',manual:{},settings:{seed_text:'18446744073709551615',seed:1,steps:21},...patch};
}
function harness({items = [row(),row('video.mp4')], target, noNotes, withoutShelf, shortcuts = true, watch = false} = {}) {
  const ids = {}, events = {}, winEvents = {}, main = new Element('main');
  const store = new Map();
  const localStorage = {getItem:k => store.has(k) ? store.get(k) : null,
    setItem:(k,v) => store.set(k,String(v)), removeItem:k => store.delete(k)};
  for (const [,tag,attrs,id] of parsed) {
    const n = ids[id] = new Element(tag); n.id = id;
    n.hidden = /\shidden\b/.test(attrs); n.disabled = /\sdisabled\b/.test(attrs);
    if (attrs.includes('aria-pressed="false"')) n.ariaPressed = 'false';
  }
  const $ = id => {assert.ok(ids[id], 'Missing DOM ID '+id); return ids[id];};
  $('tab-activity').closest = () => main;
  $('tab-gal').classList.add('active'); $('tab-gal').closest = () => main;
  const log = {reads:[],writes:[],watches:[],refs:[],drafts:[],copies:[],drag:[],notes:[],details:[],released:[]};
  const h = {items, $, main, log, confirm:true, sources:[{scope:'A',name:'Output',default:true,available:true},
    {scope:'B',name:'Files',default:false,available:true}]};
  let fetchImpl;
  const doc = {body:new Element('body'),getElementById:$, querySelector:() => null,
    createElementNS:(_,tag) => new Element(tag), createElement:tag => new Element(tag),
    addEventListener:(type,fn) => {events[type] = fn;}};
  const context = {
    requestAnimationFrame:fn => {h.paint=fn;return 1;}, cancelAnimationFrame:()=>{h.paint=null;},
    document:doc, URL, URLSearchParams, AbortController, TextDecoder,
    ReadableStream:globalThis.ReadableStream, setTimeout, clearTimeout, localStorage,
    crypto:{getRandomValues(array) { for (let i = 0; i < array.length; i++) array[i] = (i + 17) & 255; return array; }},
    location:new URL('https://studio.invalid/?tab=gal'), state:{galOffset:0}, $:s => $(s.slice(1)),
    CustomEvent:class {constructor(type, init){this.type = type; this.detail = init.detail;}},
    MutationObserver:class {constructor(fn){h.observe=fn;} observe(){} disconnect(){}},
    addEventListener:(type,fn) => {winEvents[type] = fn;},
    dispatchEvent:e => {if (e.type === 'shelf:detail') log.details.push(e.detail); winEvents[e.type]?.(e);},
    confirm:() => h.confirm, navigator:{clipboard:{writeText:async text => log.copies.push(text)}},
    bindShelfDrag:(element, item, getItems) => {
      log.drag.push({element,item,getItems,parent:element.parentElement});
      return () => log.released.push(element);
    },
    transferEdit:data => log.drafts.push(plain(data)), useReference:file => log.refs.push(file),
    BridgeAnnotations:noNotes ? undefined : {target:() => target, key:(...parts) => JSON.stringify(parts), mount:(_,opts) => log.notes.push(opts)},
    api:async (url, opts) => {
      const u = new URL(url,context.location.href), name = u.pathname.split('/').pop();
      if (opts?.method === 'POST' && name === 'watch') {
        const payload = JSON.parse(opts.body || '{}');
        log.watches.push({payload, opts});
        if (h.watch) return h.watch(payload, opts);
        return {revision:'watch-r1', offline:false};
      }
      const q = Object.fromEntries(u.searchParams); log.reads.push({name,q,signal:opts?.signal});
      if (h.get) {const response = h.get(name,q); if (response !== undefined) return response;}
      if (name === 'sources') return {items:h.sources};
      if (name === 'list') {
        const filtered = h.items.filter(i => (!q.scope || i.scope === q.scope) && (!q.file || i.relative === q.file));
        return {items:filtered,count:filtered.length,more:false,pending:0,annotations:!noNotes};
      }
      if (name === 'detail') return h.items.find(i => i.scope === q.scope && i.relative === q.relative);
      if (name === 'trash') return {items:h.trash || [],count:h.trash?.length || 0};
      if (name === 'images') return {scope:'A',items:[row()],count:1};
      throw Error('Unexpected GET '+url);
    },
    post:async (url,body) => {
      const name = url.split('/').pop(); log.writes.push({name,...plain(body)});
      if (h.post) return h.post(name,body);
      if (name === 'batch') return {results:body.items.map(() => ({ok:true})),success:body.items.length,failed:0};
      throw Error('Unexpected POST '+url);
    },
    get fetch() { return h.fetch || fetchImpl; },
    set fetch(fn) { fetchImpl = fn; },
  };
  context.window = context;
  vm.createContext(context);
  const files = withoutShelf ? ['gallery.js'] : [...(shortcuts ? ['shelf-keys.js'] : []),
    'creation-stats.js','gallery.js','media-shelf.js'];
  // Run the on-demand dialog in the same DOM without requiring experimental VM modules.
  context.loadPrompts = async () => vm.runInContext(
    src('shelf-prompts.js').replace('export function', 'function') + '\n({choosePrompts})', context);
  let stacksModule;
  context.loadStacks = async () => stacksModule ??= vm.runInContext(
    src('shelf-stacks.js').replace('export function', 'function') + '\n({createStacks})', context);
  let recentModule;
  context.loadRecent = async () => recentModule ??= vm.runInContext(
    src('shelf-recent.js').replace('export async function', 'async function')
      .replace('export function', 'function') +
    `\n({readRecent${watch ? ',watchRecent' : ''}})`, context);
  let searches;
  context.loadSearch = async () => searches ??= vm.runInContext(
    '(() => {' + src('shelf-search.js').replaceAll('export ', '') +
    '\nreturn {rememberQuery, showSearch, sampleImage};})()', context);
  for (const f of files) {
    const code = src(f).replace("import('/static/shelf-prompts.js')", 'loadPrompts()')
      .replace("import('/static/shelf-search.js')", 'loadSearch()')
      .replace("import('/static/shelf-stacks.js')", 'loadStacks()')
      .replace("import('/static/shelf-recent.js')", 'loadRecent()');
    vm.runInContext(code,context,{filename:f});
  }
  return Object.assign(h,{doc,events,winEvents,context,storage:store,shortcuts:context.GalleryShortcuts,
    load:context.loadGallery,shelf:context.MediaShelf,
    card:i => $('gal').children[i], frame:i => $('gal').children[i].firstElementChild,
    key:(k,extra={}) => $('shelfLightbox').onkeydown({target:$('shelfClose'), key:k, preventDefault(){}, ...extra})});
}

function filenameHarness(items) {
  const h = harness({items}), {$} = h;
  $('instanceSel').value = 'local';
  $('shelfSource').value = 'A';
  $('shelfResults').clientHeight = 180;
  h.context.getComputedStyle = element => element === $('gal')
    ? {gridTemplateColumns:'90px 90px 90px 90px', rowGap:'10px'} : {height:'90px'};
  h.panels = {localAdmin:true, gallery:true};
  h.context.agentBridgePanels = {
    localAdmin:() => h.panels.localAdmin,
    list:() => h.panels.gallery ? [{id:'gallery'}] : [],
  };
  h.context.BridgeSDK = {isAuthLost:() => false};
  return h;
}

test('markup exposes both stable extension slots; classic scripts ordered; shelf uses only host requests', () => {
  const names = parsed.map(m => m[3]); assert.equal(names.length, new Set(names).size);
  const scripts = [...html.matchAll(/<script src="([^']+?)" defer>/g)].map(m => m[1]);
  assert.equal(scripts.indexOf('/static/media-shelf.js'), scripts.indexOf('/static/gallery.js')+1);
  for (const id of ['shelfLibraryTools','shelfExtraActions','shelfLightbox']) assert.ok(names.includes(id));
  assert.match(html,/href="\/static\/media-shelf.css"/);
  assert.doesNotMatch(src('media-shelf.js'),/\bfetch\s*\(|\/api\/(?:run|intake)|postMessage\(|innerHTML|shelfLibraryTools/);
});

test('assistant references use at most four current images and re-read details with version checks', async () => {
  const items = [
    row('a.png',{positive:'自动 A',manual:{positive:'手补 A'}}),
    row('b.png',{positive:'自动 B',manual:{positive:'手补 B'}}),
    row('c.png',{positive:'长'.repeat(3000)}),
    row('d.png',{positive:''}),
    row('e.png'), row('f.png'), row('video.mp4'),
    row('external.png',{external:true,source:'vault'}),
    row('masked.png',{masked:true}), row('unversioned.png',{version:''}),
    row('data.json',{kind:'json'}),
  ];
  const h = harness({items});
  await h.load(true);
  h.$('shelfSelectMode').click();
  const check = figure => {
    const pending=[figure];
    while(pending.length){
      const node=pending.shift();
      if(node?.type==='checkbox')return node;
      pending.push(...(node?.children||[]));
    }
  };
  for (const index of [0,1,2,3,4,5,7,8,9,10]) {
    const box=check(h.card(index));
    box.checked=true; box.onchange();
  }
  const refs=JSON.parse(JSON.stringify(h.shelf.assistantSelection()));
  assert.deepEqual(refs.map(item=>item.name), ['a.png','b.png','c.png','d.png']);
  assert.equal(refs[0].positive,'手补 A');
  assert.equal(refs[1].positive,'手补 B');
  assert.equal(refs[2].positive.length,2400);
  assert.equal(refs[3].positive,'');
  for (const item of refs) assert.deepEqual(Object.keys(item).sort(),
    ['name','positive','relative','scope','version']);

  const before=h.log.reads.filter(read=>read.name==='detail').length;
  const details=JSON.parse(JSON.stringify(await h.shelf.assistantDetails(refs)));
  assert.equal(h.log.reads.filter(read=>read.name==='detail').length-before,4);
  assert.deepEqual(details.map(item=>item.名称),['a.png','b.png','c.png','d.png']);
  assert.equal(details[0].正向词,'手补 A');
  assert.equal(details[2].正向词.length,2400);

  h.get=(name,q)=>name==='detail'?row(q.file,{version:'v2'}):undefined;
  await assert.rejects(()=>h.shelf.assistantDetails([refs[0]]),/已变更/);
  h.get=(name,q)=>name==='detail'?row(q.file,{allowed:false}):undefined;
  await assert.rejects(()=>h.shelf.assistantDetails([refs[0]]),/已变更/);

  const pair=harness({items:[row('one.png'),row('two.png')]});
  pair.shelf.compareImages([row('one.png'),row('two.png')]);
  assert.deepEqual(JSON.parse(JSON.stringify(pair.shelf.assistantSelection().map(item=>item.name))),
    ['one.png','two.png']);
});

function calendarHarness() {
  const h = harness();
  const daily = {'2023-12-31':21, '2024-01-01':2, '2024-02-29':3, '2024-12-30':4,
    '2024-12-31':5, '2025-01-01':1, '2025-01-06':99};
  const hours = {};
  for (const [date, count] of Object.entries(daily)) {
    hours[date] = Array(24).fill(0);
    hours[date][19] = count;
  }
  h.$('activityKind').value = 'image';
  h.$('shelfDateOpen').getBoundingClientRect = () => ({left:15,bottom:30});
  h.get = (name,q) => {
    if (name === 'list') return {items:h.items, snapshot:'p1', more:q.offset === '0', count:4};
    if (name === 'calendar') return {hours, today:'2025-01-05', snapshot:'p1'};
  };
  h.context.agentBridgePanels = {openTab(tab) {
    assert.equal(tab, 'gal');
    h.loading = h.load(true);
    return true;
  }};
  h.day = (key,grid='shelfHeatmap') => h.$(grid).children.find(cell=>cell.dataset.date === key);
  h.stats = h.context.CreationStats.load;
  return h;
}

test('creation statistics live under finished works, load independently, and drill down by day across pages', async () => {
  const {directory} = require('../web/static/workspaces.js');
  const group = directory([{key:'activity'}], '日历');
  assert.equal(group[0].title, '成品');
  assert.ok(html.split('id="tab-activity"')[1].split('</section>')[0].includes('shelfHeatmap'));
  assert.ok(!html.split('id="tab-gal"')[1].split('</section>')[0].includes('shelfCalendar'));
  const h = calendarHarness(), {$,log} = h;
  $('galQuery').value = 'lake'; $('shelfTag').value = 'sky'; $('shelfFamily').value = 'MOSS';
  $('shelfColor').value = 'red'; $('shelfMatch').value = 'any'; $('shelfSort').value = 'name';
  for (const id of ['onlyFavorites', 'shelfMeta', 'shelfMarked', 'shelfTagged', 'shelfNoted']) $(id).ariaPressed = 'true';
  await h.load(true);
  assert.deepEqual(log.reads.map(entry=>entry.name), ['sources','list']);
  await h.stats();
  assert.deepEqual(log.reads.at(-1).q, {scope:'',kind:'image'});
  const year = $('shelfCalendarYear'), grid = $('shelfHeatmap');
  assert.deepEqual(year.children.map(o=>o.value), ['', '2025','2024','2023']);
  assert.equal(grid.querySelectorAll('button').length,371);
  assert.equal(h.day('2025-01-06'), undefined);
  assert.equal(h.day('2025-01-05').getAttribute('aria-current'), 'date');
  year.value='2024'; year.onchange();
  assert.equal(grid.querySelectorAll('button').length,366);
  assert.equal(h.day('2023-12-31'),undefined);
  assert.deepEqual(['Total','Active','Peak','Run','BestDay'].map(id=>$('activity'+id).textContent),
    ['14','4','5','3 天','2024-12-31']);
  assert.equal($('activityDial').firstElementChild.firstElementChild.textContent,'19:00');
  assert.equal(h.day('2024-12-31').dataset.level, '4');
  h.day('2024-02-29').click(); await h.loading; await h.load(false);
  const page = log.reads.at(-1).q;
  assert.deepEqual([page.date_from,page.date_to,page.q,page.fav,page.kind,page.scope,page.snapshot,page.offset],
    ['2024-02-29','2024-02-29','','0','image','','p1','2']);
  for (const key of ['tag','family','color','sort','match','marked','tagged','noted','meta']) assert.ok(!page[key], key);
  assert.equal($('shelfDateChip').hidden,false);
  await $('shelfTrash').click();
  assert.equal($('shelfDateChip').hidden,true);
  assert.deepEqual(log.reads.at(-1).q,{scope:''});
  await $('shelfTrash').click();
  assert.equal($('shelfDateChip').hidden,false);
  await $('shelfDateReset').click();
  assert.equal($('shelfDateChip').hidden,true);
  assert.ok(!('date_from' in log.reads.at(-1).q));
});

test('trend points cover exact calendar periods and open the chosen source and media type', async () => {
  const h = calendarHarness(), {$,log} = h;
  $('activitySource').value='A'; $('activityKind').value='video';
  await h.stats();
  const points = () => $('activityChart').querySelectorAll('button');
  assert.equal(points().length,13);
  $('activityDay').click(); assert.equal(points().length,371);
  $('activityWeek').click(); assert.equal(points().length,53);
  points().at(-1).click(); await h.loading;
  const q = log.reads.at(-1).q;
  assert.deepEqual([q.scope,q.kind,q.date_from,q.date_to],['A','video','2024-12-30','2025-01-05']);
  assert.equal($('activitySlots').children[3].children[2].textContent,'100%');
});

test('month picker drafts survive month changes, support reverse ranges, reset after a third tap and cancel cleanly', async () => {
  const h = calendarHarness(), {$,log} = h;
  await h.stats();
  const picker = $('shelfDatePicker'), day = key=>h.day(key,'shelfDateDays');
  const open = () => picker.onbeforetoggle({newState:'open'});
  picker.hidePopover = () => {};
  open();
  assert.equal($('shelfDateDays').children.length,42);
  assert.ok(day('2025-01-06').disabled && day('2024-12-31').disabled && $('shelfDateClear').disabled);
  day('2025-01-04').click(); day('2025-01-04').click();
  assert.equal($('shelfDateDraft').textContent,'2025-01-04');
  $('shelfDatePrev').click(); day('2024-12-30').click();
  assert.equal($('shelfDateDraft').textContent,'2024-12-30 至 2025-01-04');
  day('2024-12-31').click(); assert.ok($('shelfDateApply').disabled);
  day('2024-12-31').click(); $('shelfDateNext').click(); day('2025-01-04').click();
  $('shelfDateApply').click();
  assert.equal($('activityTotal').textContent,'6');
  assert.equal($('activityDays').textContent,'共 5 天');
  assert.equal($('activityChart').querySelectorAll('button').length,5);
  assert.equal($('shelfCalendarYear').value,'custom');
  assert.equal(h.day('2025-01-01').ariaPressed,'true');
  $('activityView').click(); await h.loading;
  const q = log.reads.at(-1).q;
  assert.deepEqual([q.date_from,q.date_to],['2024-12-31','2025-01-04']);
  open(); day('2024-12-29').click(); $('shelfDateCancel').click(); open();
  assert.equal($('shelfDateDraft').textContent,'2024-12-31 至 2025-01-04');
  $('shelfDateClear').click();
  assert.equal($('activityRange').textContent,'日期范围');
});

test('late responses cannot replace a new source, and retrieval failures hide old statistics', async () => {
  const h = calendarHarness(), {$,log} = h, respond = h.get, slow = deferred();
  h.get = (name,q) => name === 'calendar' && !q.scope ? slow.promise : respond(name,q);
  const previous = h.stats(); await turn();
  const signal = log.reads.at(-1).signal;
  $('activitySource').value = 'B'; await $('activitySource').onchange();
  assert.ok(signal.aborted);
  slow.resolve({today:'2025-01-05', hours:{}}); await previous;
  assert.match(h.day('2025-01-01').getAttribute('aria-label'),/，1 件/);
  h.get = (name,q) => name === 'calendar' ? Promise.reject(Error('无法读取')) : respond(name,q);
  await h.stats();
  assert.ok($('activityData').hidden && $('activityView').disabled);
  assert.match($('activityStatus').textContent,/刷新/);
});

async function searches(h) {
  await h.$('shelfSearches').click();
  const dialog = h.doc.body.querySelectorAll('dialog').at(-1);
  assert.ok(dialog.open);
  const [heading, form, info, saved, historyHeading, history] = dialog.children;
  return {saved, history, info, clear:historyHeading.children[1], close:heading.children[1],
    save(name) { form.firstElementChild.value = name; form.onsubmit({preventDefault(){}}); }};
}

test('successful nonempty queries are recent, deduplicated, removable and instance-local', async () => {
  const h = harness(), {$} = h;
  $('instanceSel').value = 'one';
  h.get = (name,q) => {if (name === 'list' && q.q === 'failed') throw Error('offline');};
  for (const query of ['river','sky',' river ','failed','  ']) {
    $('galQuery').value = query;
    await h.load(true);
  }
  const ui = await searches(h);
  assert.deepEqual(ui.history.children.map(row=>row.firstElementChild.textContent), ['river','sky']);
  ui.history.firstElementChild.children[1].click();
  await ui.history.firstElementChild.firstElementChild.click();
  assert.equal($('galQuery').value,'sky');
  $('instanceSel').value = 'two';
  const other = await searches(h);
  assert.ok(other.clear.disabled); other.close.click();
  $('instanceSel').value = 'one';
  const again = await searches(h);
  assert.equal(again.history.children.length,1);
  h.confirm = false; again.clear.click(); assert.ok(!again.clear.disabled);
  h.confirm = true; again.clear.click(); assert.ok(again.clear.disabled);
});

test('named filters round-trip the exact subfolder, dates, marks, order and missing selector after restart', async () => {
  const h = calendarHarness(), {$} = h;
  h.get = (name,q) => name === 'list' ? {items:[row('sub/a.png')],folders:[{name:'sub',count:1}]} : undefined;
  h.shelf.openPeriod({scope:'A',kind:'image',date_from:'2024-01-01',date_to:'2024-01-31'});
  await h.loading;
  $('shelfFolders').children.at(-1).click(); await turn();
  $('galQuery').value = 'sky'; $('shelfTag').value = 'summer, spring'; $('shelfFamily').value = 'MOSS';
  $('shelfExcludeTag').value = 'draft,red';
  $('shelfColor').value = 'red'; $('shelfTone').value = 'blue'; $('shelfMatch').value = 'any';
  $('shelfMissing').value = 'positive'; $('shelfSort').value = 'oldest';
  $('shelfRating').value = '3';
  for (const id of ['onlyFavorites','shelfMeta','shelfMarked','shelfTagged','shelfNoted']) $(id).ariaPressed = 'true';
  await h.load(true);
  const expected = h.log.reads.at(-1).q;
  assert.equal(expected.folder,'sub');
  assert.equal(expected.exclude_tag,'draft,red');
  assert.equal(expected.rating,'3');
  const ui = await searches(h);
  ui.save('January'); ui.close.click();
  const reopened = harness();
  reopened.get = h.get;
  for (const [key,value] of h.storage) reopened.storage.set(key,value);
  await reopened.load(true);
  const next = await searches(reopened);
  reopened.confirm = false; next.save('January');
  await next.saved.firstElementChild.firstElementChild.click();
  assert.deepEqual(reopened.log.reads.at(-1).q,expected);
  assert.equal(reopened.$('shelfNotice').textContent,'');
  assert.equal(expected.date_from,'2024-01-01');
  assert.equal(reopened.$('shelfDates').textContent,'2024-01-01 至 2024-01-31');
  assert.equal(reopened.$('shelfRating').value,'3');
  await reopened.load(true);
  assert.deepEqual(reopened.log.reads.at(-1).q,expected);
  reopened.confirm = true;
  const edit = await searches(reopened); edit.save('January');
  assert.equal(edit.saved.children.length,1);
  edit.saved.firstElementChild.children[1].click(); assert.equal(edit.saved.children.length,0);
});

test('unavailable named sources preserve the current view and continuation, even with disabled storage', async () => {
  const h = harness(), {$,log} = h;
  h.storage.set('mimi.gallery.search.v1.', '{broken');
  $('shelfSource').value='B';
  h.get = (name,q) => name === 'list' ? {items:[row(q.offset+'.png',{scope:q.scope})],more:true,snapshot:q.scope} : undefined;
  await h.load(true);
  const ui = await searches(h);
  h.context.localStorage.setItem = () => {throw Error('denied');};
  ui.save('B'); assert.match(ui.info.textContent,/仅本页/); ui.close.click();
  $('shelfSource').value='A'; await $('shelfSource').onchange();
  const original=h.card(0);
  const get = h.get;
  h.get = (name,q) => { if (name === 'list') throw Error('source offline'); };
  const failed = await searches(h);
  await failed.saved.firstElementChild.firstElementChild.click();
  assert.equal(h.card(0),original);
  assert.equal($('shelfSource').value,'A');
  h.get = get;
  for (const removed of [false,true]) {
    if (removed) h.sources.pop(); else h.sources[1].available=false;
    const retry = await searches(h);
    await retry.saved.firstElementChild.firstElementChild.click();
    assert.equal(log.reads.at(-1).name,'sources');
    assert.match($('shelfNotice').textContent,/移除或离线/);
    assert.equal($('shelfSource').value,'A'); assert.equal(h.card(0),original);
  }
  await h.load(false); assert.equal(log.reads.at(-1).q.snapshot,'A');
});

test('excluded tags reset and are disabled and uncounted when annotations are absent', async () => {
  for (const noNotes of [false,true]) {
    const h = harness({noNotes}), {$,log} = h;
    $('shelfExcludeTag').value = ' red，blue ';
    await h.load(true);
    assert.equal(log.reads.at(-1).q.exclude_tag,'red，blue');
    assert.equal($('shelfExcludeTag').disabled,noNotes);
    assert.equal($('shelfClassify').textContent.includes(' · 1'),!noNotes);
    await $('shelfReset').click();
    assert.ok(!('exclude_tag' in log.reads.at(-1).q));
    assert.equal($('shelfExcludeTag').value,'');
  }
});

function inspirationHarness(count) {
  const h = harness();
  h.items = Array.from({length:count}, (_,i) => row('frame-' + i + '.png'));
  h.context.Math = Object.create(Math);
  h.context.Math.random = () => 0.9999;
  h.get = (name,q) => {
    if (name !== 'list') return;
    const offset = Number(q.offset);
    const items = q.image_pool ? h.items.slice(offset,offset+1) : [row('video.mp4'), ...h.items.slice(0,47)];
    return {snapshot:'pinned', items, offset, count:q.image_pool ? count : count+1, more:count>47};
  };
  return h;
}

test('inspiration reaches unloaded results, avoids repeats and keeps the original mixed list', async () => {
  const h = inspirationHarness(101), {$,log} = h;
  $('shelfExcludeTag').value = 'draft'; $('shelfMissing').value = 'unrecognized';
  await h.load(true);
  const initial = h.card(0);
  await $('shelfInspire').click();
  const pool = log.reads.filter(r => r.q.image_pool);
  assert.deepEqual(pool.map(r=>r.q.offset),['0','100']);
  for (const {q} of pool) {
    assert.deepEqual([q.snapshot,q.limit,q.index_batch,q.kind,q.folder,q.exclude_tag,q.missing],
      ['pinned','1','0','','','draft','unrecognized']);
  }
  assert.equal($('shelfDetailName').textContent,'frame-100.png');
  $('shelfClose').click();
  await $('shelfInspire').click();
  assert.equal($('shelfDetailName').textContent,'frame-99.png');
  assert.equal(log.writes.length,0);
  await log.notes.at(-1).onFavorite(true);
  assert.equal(log.writes.at(-1).items[0].relative,'frame-99.png');
  $('shelfDetailTransfer').click();
  assert.equal(log.drafts[0].positive,'sky');
  assert.equal(h.card(0),initial);
  assert.equal($('galMeta').textContent,'作品  48 / 102');
  assert.equal($('more').hidden,false);
});

test('inspiration handles empty, single, expired, replaced, changing and superseded image pools', async () => {
  const empty = inspirationHarness(0);
  await empty.load(true); await empty.$('shelfInspire').click();
  assert.match(empty.$('shelfNotice').textContent,/没有图片/);
  const only = inspirationHarness(1);
  await only.load(true);
  for (let i=0; i<2; i++) {
    await only.$('shelfInspire').click();
    assert.equal(only.$('shelfDetailName').textContent,'frame-0.png');
    only.$('shelfClose').click();
  }
  for (const change of ['expired','count','version','snapshot','video','filter','instance']) {
    const h = inspirationHarness(3), {$,log} = h, original = h.get;
    await h.load(true);
    h.get = (name,q) => {
      const data = original(name,q);
      if (name === 'list' && q.offset === '2') {
        if (change === 'expired') throw Error('快照已过期');
        if (change === 'count') data.count++;
        if (change === 'version') data.items = [row('frame-2.png',{version:'changed'})];
        if (change === 'snapshot') data.snapshot = 'other';
        if (change === 'video') data.items = [row('other.mp4')];
        if (change === 'filter') $('galQuery').value = 'another';
        if (change === 'instance') $('instanceSel').value = 'other';
      }
      return data;
    };
    await $('shelfInspire').click();
    assert.ok(!$('shelfLightbox').open,change);
    assert.equal(log.writes.length,0);
    if (!['filter','instance'].includes(change)) assert.match($('shelfNotice').textContent,/刷新/);
  }
});

test('missing metadata uses the current snapshot, explicit indexing and stable paging', async () => {
  const h = harness(), {$,log} = h;
  let snapshot = 'current';
  h.get = (name,q) => {
    if (name !== 'list') return;
    const next = q.limit === '49';
    const items = (next ? h.items : [h.items[0]]).map(item => ({...item, scope:q.scope}));
    return {items, count:2, pending:2, snapshot, more:!next};
  };
  await h.load(true);
  await $('shelfMeta').click();
  $('shelfMissing').value='pending'; await $('shelfMissing').onchange();
  assert.equal($('shelfMeta').ariaPressed,'false');
  const first=log.reads.at(-1).q;
  assert.deepEqual([first.snapshot,first.index_batch,first.missing],['current','0','pending']);
  await h.load(false);
  assert.equal(log.reads.at(-1).q.index_batch,'0');
  assert.equal($('galMeta').textContent,'作品  2 / 2');
  snapshot = 'rebuilt';
  const beforeBuild = log.reads.length;
  await $('shelfPendingBuild').click();
  assert.deepEqual(log.reads.slice(beforeBuild).map(entry => entry.name),['sources','list']);
  const build = log.reads.at(-1).q;
  assert.equal(build.refresh,'1');
  assert.deepEqual([build.snapshot,build.index_batch,build.missing],[undefined,'64','pending']);
  await h.load(false);
  assert.equal(log.reads.at(-1).q.snapshot,'rebuilt');
  $('shelfSource').value = 'B';
  await $('shelfSource').onchange();
  const switched = log.reads.at(-1).q;
  assert.deepEqual([switched.scope,switched.snapshot,switched.index_batch],['B',undefined,'0']);
  await h.load(true, {rescan:true});
  assert.equal(log.reads.at(-1).q.refresh,'1');
  assert.equal(log.reads.at(-1).q.snapshot,undefined);
  $('shelfMissing').value='unrecognized'; await $('shelfMissing').onchange();
  await $('shelfMeta').click();
  assert.equal(log.reads.at(-1).q.missing,undefined);
  $('shelfMissing').value='positive'; await $('shelfMissing').onchange();
  assert.equal(log.reads.at(-1).q.meta,'1');
  assert.equal(log.reads.at(-1).q.missing,'positive');
  await $('shelfReset').click();
  assert.equal(log.reads.at(-1).q.missing,undefined);
});

test('single save updates missing positive membership without closing the detail or parsing unrelated rows', async () => {
  const h=harness({items:[row('one.png',{positive:'',manual:{positive:''}})]}), {$,log}=h;
  $('shelfMissing').value='positive';
  h.get = (name,q) => {
    if (name !== 'list') return;
    const items=h.items.filter(item=>!item.positive);
    return {items,count:items.length,snapshot:'current'};
  };
  await h.load(true); await h.frame(0).click();
  h.post = (name,body) => Object.assign(h.items[0],{positive:body.positive,manual:{positive:body.positive}});
  $('shelf-manual-positive').value='blue sky';
  await $('shelfDetailSave').click();
  assert.equal(log.reads.at(-1).q.snapshot,'current');
  assert.equal(log.reads.at(-1).q.index_batch,'0');
  assert.equal($('galMeta').textContent,'作品  0 / 0');
  assert.ok($('shelfLightbox').open);
  assert.equal($('shelf-positive').textContent,'blue sky');
});

test('filters, continuation, pagination and source add/remove use only documented payloads', async () => {
  const h = harness(), {$,log} = h;
  h.get = (name,q) => name === 'list' ? {items:[row(q.offset+'.png',{scope:q.scope})],count:2,
    pending:3,annotations:true,more:q.offset === '0',offset:Number(q.offset)} : undefined;
  $('galKind').value = 'image'; $('onlyFavorites').ariaPressed = 'true'; $('galQuery').value = ' a+b & # '; $('shelfTag').value = ' 雨 ';
  await h.load(true);
  assert.deepEqual(log.reads[1].q,{scope:'A',folder:'',kind:'image',fav:'1',tag:'雨',q:'a+b & #',offset:'0',limit:'48'});
  assert.equal($('shelfPendingBuild').hidden,false); await h.load(false);
  assert.equal(log.reads.at(-1).q.offset,'1'); assert.equal($('gal').children.length,2);
  assert.equal($('more').hidden,true); await $('shelfPendingBuild').click(); assert.equal(log.reads.at(-1).q.offset,'0');
  h.post = () => ({scope:'B'}); $('shelfSourceAdd').click(); $('shelfPath').value = '  drive'+':/synthetic  ';
  await $('shelfFolderForm').onsubmit({preventDefault(){}});
  assert.deepEqual(log.writes[0],{name:'source',action:'add',path:'drive'+':/synthetic'});
  assert.equal($('shelfSource').value,'B'); h.confirm = false; await $('shelfSourceRemove').click(); assert.equal(log.writes.length,1);
  h.confirm = true; h.post = () => {h.sources = h.sources.filter(s => s.scope !== 'B'); return {};}; await $('shelfSourceRemove').click();
  assert.deepEqual(log.writes[1],{name:'source',action:'remove',scope:'B'}); assert.equal($('shelfSourceRemove').disabled,true);
});

test('gallery mark resolves by exact scope and name for images and videos, only once', async () => {
  for (const file of ['sub/测试&+ #.png','sub/短片.mp4']) {
    const item = row(file,{scope:'B',default:false});
    const h = harness({items:[row(file),item],target:{type:'gallery',parts:['B',file]}});
    await h.load(true); await turn();
    assert.deepEqual(h.log.reads[1].q,{file,scope:'B',offset:'0',limit:'2'});
    assert.deepEqual(h.log.reads[2].q,{scope:'B',relative:file,version:'v-1'});
    assert.equal(h.log.details[0].scope,'B'); assert.equal(h.$('shelfDetailReference').hidden,true);
    assert.equal(h.log.writes.length+h.log.drafts.length,0); h.shelf.close(); await h.load(true);
    assert.ok(!('file' in h.log.reads.at(-1).q));
  }
});

test('stale roots, wrong identities and failed detail never fall back to the wrong file', async () => {
  for (const kind of ['scope','relative','duplicated','missing-root','version']) {
    const h = harness({target:{type:'gallery',parts:[kind === 'missing-root'?'X':'A','a.png']},items:[row('a.png')]});
    h.get = name => {
      if (kind==='version' && name==='detail') return row('a.png',{version:'new'});
      if (name !== 'list' || kind==='version') return;
      return {items:kind === 'duplicated' ? [row('a.png'),row('a.png')] : [row('a.png',{[kind]:'wrong'})]};
    };
    await h.load(true); await turn();
    assert.equal(h.log.details.length,0,kind); assert.equal(h.log.reads.some(r => r.name==='images'),false);
    assert.equal(h.$('shelfDetailPanel').hidden,true);
    if (kind !== 'version') assert.equal(h.$('gal').children.length,0);
  }
});

test('external read-only paging keeps library IDs, blob URLs and extension slots without gallery operations', async () => {
  const h = harness(), {$,log} = h;
  const tools = new Element('button'); $('shelfLibraryTools').append(tools);
  const list = Object.freeze(['vault','upload','temporary'].map(source => Object.freeze(row('same.png',{
    external:true,source,url:source === 'temporary' ? 'blob:https://studio.invalid/demo' : '/image/'+source
  }))));
  h.context.addEventListener('shelf:detail', () => {
    assert.equal($('shelfExtraActions').children.length,0); $('shelfExtraActions').append(new Element('button'));
  });
  await h.shelf.open(list[1],list);
  assert.equal(log.details[0],list[1]); assert.equal($('shelfDetailReference').hidden,true);
  assert.equal($('shelfEditFields').hidden,true); assert.equal($('shelfDetailRecycle').hidden,true);
  $('shelfDetailReference').click(); await $('shelfDetailSave').click(); await $('shelfDetailRecycle').click();
  await $('shelfNext').click(); assert.equal($('shelfLightboxStage').firstElementChild.src,list[2].url);
  h.key('Numpad4'); h.key('Numpad4'); assert.equal(log.details.at(-1),list[0]);
  assert.equal(log.notes.length+log.writes.length+log.refs.length+log.reads.length,0);
  assert.equal($('shelfLibraryTools').firstElementChild,tools); h.key('Escape');
  assert.equal($('shelfExtraActions').children.length,0); assert.equal($('shelfLightbox').open,false);
});

test('hover, drag selection, full resolution, zoom, navigation and lifecycle dispose only owned media', async () => {
  const h = harness(), {$,log} = h; await h.load(true);
  const frame = h.frame(1), video = frame.firstElementChild;
  assert.equal(video.muted && video.playsInline && !video.controls,true);
  frame.onpointerenter({pointerType:'touch'}); assert.equal(video.playCount,0);
  frame.onpointerenter({pointerType:'mouse'}); assert.equal(video.playCount,1);
  frame.onpointerleave(); assert.equal(video.pauseCount,1);
  assert.ok(h.card(0).children[1].hidden);
  $('shelfSelectMode').click();
  assert.ok(!h.card(0).children[1].hidden);
  h.frame(0).click(); frame.click();
  assert.ok(!$('shelfLightbox').open);
  assert.equal(log.drag[0].getItems().length,2); assert.equal(log.drag[1].element,video);
  assert.equal(log.drag[0].parent, h.frame(0)); assert.equal(log.drag[1].parent, frame);
  $('shelfSelectMode').click();
  assert.equal(log.drag[0].getItems().length,0);
  assert.ok(h.card(0).children[1].hidden);
  assert.equal(h.frame(0).firstElementChild.src,'/preview'); await h.frame(0).click();
  const stage = $('shelfLightboxStage'), image = stage.firstElementChild;
  assert.equal(image.src,h.items[0].url); assert.equal(log.drag.at(-1).element,image);
  h.key('Numpad8'); assert.equal(image.style.transform.split('scale(').pop(),'1.25)');
  h.key('Numpad2'); assert.equal(image.style.transform.split('scale(').pop(),'1)');
  h.key('Numpad2'); assert.equal(image.style.transform.split('scale(').pop(),'0.75)');
  $('shelfZoomReset').click(); assert.equal(image.style.transform.split('scale(').pop(),'1)');
  await $('shelfNext').click(); const playing = stage.firstElementChild;
  assert.equal(playing.playCount,1); assert.ok(playing.controls); assert.equal(log.drag.at(-1).getItems().length,0);
  h.doc.hidden = true; h.events.visibilitychange(); assert.equal(playing.released,1); assert.equal(stage.firstElementChild,null);
  h.doc.hidden = false; await frame.click(); const last = stage.firstElementChild;
  h.main.hidden = true; h.observe(); assert.equal(last.released,1); assert.equal(video.released,1); assert.equal($('gal').children.length,0);
  assert.ok(log.released.includes(image)); assert.equal($('shelfLightbox').open,false);
});

test('tone pagination detects a shifted boundary after other images finish indexing', async () => {
  const h = harness(), {$} = h;
  $('shelfTone').value = 'red';
  const all = Array.from({length:100}, (_,i) => row(i + '.png'));
  let first = true;
  h.get = (name, q) => {
    if (name !== 'list') return;
    const list = first ? all.slice(36) : all;
    first = false;
    const offset = Number(q.offset), end = offset + Number(q.limit);
    return {items:list.slice(offset,end),offset,more:end < list.length,count:list.length,
      pending:100 - list.length,snapshot:'same'};
  };
  await h.load(true);
  for (let i = 0; i < 4 && !$('more').hidden; ++i) await h.load(false);
  assert.equal($('gal').children.length,100);
  assert.equal($('shelfPendingBuild').hidden,true);
});

test('original prompts retain tags for copy and transfer while an empty override wins', async () => {
  const original = {positive:'sky <lora:ink:.7>',negative:'noise <lyco:other:0>'};
  const h = harness({items:[row('ink.png',{auto:{positive:'sky',negative:'noise',original},manual:{negative:''}})]});
  const {$,log} = h;
  await h.load(true); await h.frame(0).click();
  assert.equal($('shelf-positive').textContent,'sky');
  assert.equal($('shelf-auto-positive').textContent,original.positive);
  assert.deepEqual({...h.shelf.manualFor(log.details.at(-1))},{negative:''});
  assert.equal(h.shelf.manualFor({...log.details.at(-1)}),null);
  await $('shelfCopyAuto').click();
  assert.deepEqual(log.copies,[original.positive+'\n\n'+original.negative]);
  $('shelfDetailTransfer').click();
  assert.equal(log.drafts[0].positive,original.positive);
  assert.equal(log.drafts[0].negative,'');
});

test('gallery keeps unsaved overrides per file version and clears stale LoRA cards', async () => {
  const loras = [{name:'ink',model_weight:-.6,clip_weight:0}];
  const h = harness({items:[row('one.png',{auto:{loras,positive:'sky'}}),row('two.png')]});
  const {$} = h, lookup = deferred();
  h.post = name => { assert.equal(name,'lora-info'); return lookup.promise; };
  await h.load(true);
  await h.frame(0).click();
  const stack = $('shelfLoras');
  assert.equal(stack.hidden,false);
  assert.equal(stack.querySelectorAll('small')[0].textContent,'CLIP 0');
  const enabled = $('shelf-override-positive'), field = $('shelf-manual-positive');
  enabled.checked = true;
  enabled.onchange({target:enabled});
  field.value = 'unsaved'; field.oninput();
  const first = h.log.details.at(-1);
  assert.deepEqual({...h.shelf.manualFor(first)},{positive:'unsaved'});
  await $('shelfNext').click();
  assert.equal(h.shelf.manualFor(first),null);
  lookup.resolve({items:[{name:'late'}]});
  await turn();
  assert.equal(stack.hidden,true);
  assert.equal(field.value,'');
  await $('shelfPrev').click();
  assert.equal(field.value,'unsaved');
  assert.equal(enabled.checked,true);
  $('shelfClose').click();
  h.items[0].version = 'v-2';
  await h.load(true);
  await h.frame(0).click();
  assert.equal(field.value,'');
  assert.deepEqual({...h.shelf.manualFor(h.log.details.at(-1))},{});
});

test('recorder buttons follow the current image and preserve tag order', async () => {
  const moss = '<lora:ink:-0.75:0> <lora:ink:0.333:0.3335>', k2 = '<lora:k:1>';
  const moss_all = '<lora:boost:1> ' + moss;
  const h = harness({items:[row('dual.png',{auto:{bridge_style:{moss,moss_all,k2}}}),
    row('single.png',{auto:{bridge_style:{moss:'',k2}}})]});
  await h.load(true);
  await h.frame(0).click();
  const buttons = () => h.$('shelfModelInfo').querySelectorAll('button');
  for (const btn of buttons()) await btn.click();
  assert.deepEqual(h.log.copies, [moss,moss_all,k2]);
  await h.frame(1).click();
  assert.equal(buttons().length, 1);
  await buttons()[0].click();
  assert.deepEqual(h.log.copies, [moss,moss_all,k2,k2]);
});

test('send only effective prompt fields to the enabled local test center', async () => {
  const h = harness({items:[row('one.png', {manual:{positive:'revised', negative:''}}),
    row('two.png', {manual:{positive:'',negative:''}})]});
  const {$, context} = h, received = [];
  let admin = false, accepted = false;
  context.agentBridgePanels = {localAdmin:()=>admin, list:()=>[{id:'extractor'}]};
  context.TestCenter = {open:payload=>{received.push(plain(payload));return accepted;}};
  await h.load(true); await h.frame(0).click();
  assert.equal($('shelfDetailTest').hidden,true);
  admin = true;
  await h.frame(1).click();
  assert.equal($('shelfDetailTest').hidden,true);
  await h.frame(0).click();
  assert.equal($('shelfDetailTest').hidden,false);
  $('shelfDetailTest').click();
  assert.equal($('shelfLightbox').open,true);
  accepted = true;
  $('shelfDetailTest').click();
  assert.equal($('shelfLightbox').open,false);
  assert.deepEqual(received.at(-1),{positive:'revised',negative:''});
  assert.equal(h.log.writes.length,0);
});

test('null vs empty overrides, copy, default reference and decimal seed transfer are explicit', async () => {
  const h = harness(), {$,log} = h; await h.load(true); await h.frame(0).click();
  assert.equal($('shelfDetailReference').hidden,false); assert.equal(log.writes.length+log.refs.length+log.drafts.length,0);
  h.post = (name,body) => {
    h.items[0] = {...row(),manual:{positive:body.positive,negative:body.negative},version:'v-2'};
    return h.items[0];
  };
  $('shelf-override-positive').toggle(true); $('shelf-manual-positive').value = '';
  await $('shelfDetailSave').click();
  assert.deepEqual(log.writes[0],{name:'edit',scope:'A',relative:h.items[0].relative,version:'v-1',positive:'',negative:null});
  assert.equal($('shelf-positive').textContent,'（空）'); assert.equal($('shelf-auto-positive').textContent,'sky');
  assert.equal($('shelf-negative').textContent,'noise'); await $('shelf-copy-negative').click();assert.deepEqual(log.copies,['noise']);
  await $('shelfDetailClear').click(); assert.equal(log.writes[1].version,'v-2'); assert.equal(log.writes[1].positive,null);
  $('shelfDetailTransfer').click(); assert.equal(log.drafts[0].positive,'sky');
  assert.equal(log.drafts[0].settings.seed,'18446744073709551615'); assert.equal($('shelfLightbox').open,false);
  await h.frame(0).click(); $('shelfDetailReference').click(); assert.deepEqual(log.refs,[h.items[0].relative]);
});

async function openPrompts(h) {
  const done = h.$('shelfBatchPrompts').click();
  await turn();
  const dialog = h.doc.body.querySelectorAll('dialog').at(-1);
  assert.ok(dialog?.open);
  const [cancel, apply] = dialog.querySelectorAll('button');
  return {dialog, done, cancel, apply, checks:dialog.querySelectorAll('input'), fields:dialog.querySelectorAll('textarea'),
    submit() { dialog.firstElementChild.onsubmit({preventDefault(){}}); return done; }};
}

test('batch prompts preview complete references only, cancel, guard stale intent and retry a failed import', async () => {
  const h = harness({items:[row('a.png'),row('unavailable.png',{version:''}),row('notes.json',{kind:'json'})]});
  const {$,log,context} = h;
  await h.load(true); $('shelfSelectMode').click(); $('shelfSelectAll').click(); $('shelfBatchToggle').click();
  const load = context.loadPrompts;
  context.loadPrompts = async () => {throw Error('offline');};
  await $('shelfBatchPrompts').click();
  assert.match($('shelfNotice').textContent,/offline/);
  context.loadPrompts = load;
  const first = await openPrompts(h);
  assert.deepEqual(first.dialog.querySelectorAll('li').map(node => node.textContent),['Output / a.png']);
  assert.ok(first.apply.disabled && first.fields.every(input => input.disabled));
  first.checks[0].toggle(true);
  assert.match(first.apply.textContent,/清空正向词/);
  first.cancel.click(); await first.done;
  assert.equal(h.doc.body.querySelectorAll('dialog').length,0);
  const next = await openPrompts(h);
  next.checks[1].toggle(true);
  $('shelfClearSelection').click();
  await next.submit();
  assert.match($('shelfNotice').textContent,/重新核对/);
  assert.equal(log.writes.length,0);
});

test('mixed prompt receipts refresh the filter and retry only the original failed versions', async () => {
  const h = harness({items:[row('a.png'),row('b.png'),row('c.png',{scope:'B'}),row('d.png')]}), {$,log} = h;
  $('shelfMissing').value = 'positive'; $('shelfSource').value = '*';
  let snapshot = 's1';
  h.get = (name,q) => {
    if (name !== 'list') return;
    if (q.snapshot && q.snapshot !== snapshot) throw Error('快照已失效');
    return {items:h.items,count:h.items.length,snapshot};
  };
  await h.load(true); $('shelfSelectMode').click(); $('shelfSelectAll').click();
  const first = await openPrompts(h);
  first.checks[0].toggle(true); first.fields[0].value = 'evening'; first.fields[0].oninput();
  first.checks[1].toggle(true); first.checks[1].toggle(false);
  assert.doesNotMatch(first.apply.textContent,/清空/);
  h.post = () => {
    h.items = [row('b.png',{version:'v-2'})]; snapshot = 's2'; h.sources.pop();
    return {results:[{ok:true},{ok:false,error:'版本已变化'},{ok:false,error:'来源已移除'},{ok:false,error:'文件缺失'}]};
  };
  await first.submit();
  assert.equal(log.writes[0].action,'prompts');
  assert.equal(log.writes[0].positive,'evening');
  assert.ok(!('negative' in log.writes[0]));
  assert.equal(log.reads.at(-2).name,'sources');
  assert.equal(log.reads.at(-1).q.index_batch,'0');
  assert.equal($('galMeta').textContent,'作品  1 / 1');
  assert.equal(h.card(0).children[1].checked,false);
  assert.match(h.card(0).children[2].children.at(-1).textContent,/换版/);
  assert.match($('shelfSelectedCount').textContent,/3 \/ 100/);
  assert.match($('shelfNotice').textContent,/1 项完成，3 项失败/);
  assert.match($('shelfNotice').title,/b.png · 版本已变化\nc.png · 来源已移除\nd.png · 文件缺失/);
  const retry = await openPrompts(h);
  assert.equal(retry.dialog.querySelectorAll('li').length,3);
  assert.match(retry.dialog.querySelectorAll('li')[1].textContent,/来源已移除/);
  retry.checks[1].toggle(true);
  h.post = () => {throw Error('offline');};
  await retry.submit();
  assert.deepEqual(log.writes[1],{name:'batch',action:'prompts',items:log.writes[0].items.slice(1),negative:''});
  h.frame(0).click();
  assert.equal(h.card(0).children[1].checked,true);
  assert.equal(log.drag.at(-1).getItems()[0].version,'v-2');
});

test('a failed filter reload reports the committed edit without repeating it or losing failed selections', async () => {
  const h = harness(), {$,log} = h;
  $('galQuery').value = 'sky';
  await h.load(true); $('shelfSelectAll').click();
  const edit = await openPrompts(h);
  edit.checks[1].toggle(true);
  const reload = deferred();
  h.post = () => ({results:[{ok:true},{ok:false,error:'文件缺失'}]});
  h.get = name => name === 'list' ? reload.promise : undefined;
  const done = edit.submit();
  await turn();
  await $('shelfBatchPrompts').click();
  assert.equal(h.doc.body.querySelectorAll('dialog').length,0);
  reload.resolve(Promise.reject(Error('offline')));
  await done;
  assert.equal(log.writes.length,1);
  assert.match($('shelfNotice').textContent,/1 项完成，1 项失败.*筛选刷新失败.*offline/);
  assert.equal(h.card(0).children[1].checked,false);
  assert.equal(h.card(1).children[1].checked,true);
});

test('batch prompt success updates card, detail and transfer, keeping the other unsaved field', async () => {
  const h = harness({items:[row('one.png')]}), {$,log} = h;
  await h.load(true); await h.frame(0).click();
  $('shelf-override-positive').toggle(true); $('shelf-manual-positive').value = 'old draft';
  $('shelf-override-negative').toggle(true); $('shelf-manual-negative').value = 'other draft';
  $('shelf-manual-negative').oninput();
  $('shelfSelectMode').click(); $('shelfSelectAll').click();
  const edit = await openPrompts(h);
  edit.checks[0].toggle(true); edit.fields[0].value = 'new value';
  await edit.submit();
  assert.match(h.card(0).children[2].firstElementChild.title,/new value/);
  assert.equal($('shelf-manual-positive').value,'new value');
  assert.equal($('shelf-manual-negative').value,'other draft');
  assert.equal($('shelf-positive').textContent,'new value');
  assert.equal($('shelf-auto-positive').textContent,'sky');
  assert.equal(log.reads.filter(r=>r.name === 'list').length,1);
  $('shelfDetailTransfer').click();
  assert.equal(log.drafts[0].positive,'new value');
  assert.equal(log.drafts[0].negative,'noise');
});

test('partial recycle/restore preserves failures with original versions and distinguishes duplicate trash names', async () => {
  const h = harness(), {$,log} = h; await h.load(true); $('shelfSelectAll').click();
  h.post = () => ({results:[{ok:true},{ok:false,error:'已变更'}],failed:1,success:1});
  h.confirm = false; await $('shelfBatchRecycle').click(); assert.equal(log.writes.length,0);
  h.confirm = true; await $('shelfBatchRecycle').click();
  assert.deepEqual(log.writes[0].items,h.items.map(({scope,relative,version}) => ({scope,relative,version})));
  assert.equal($('gal').children.length,1); assert.equal(h.card(0).children[1].checked,true);
  assert.equal(h.card(0).children[2].children.at(-1).textContent,'已变更');
  h.trash = [row('same.jpg',{trash_id:'t1'}),row('same.jpg',{trash_id:'t2'})]; await $('shelfTrash').click();
  assert.equal($('gal').children.length,2); assert.equal($('shelfNormalActions').hidden,true);
  $('shelfSelectAll').click(); await $('shelfBatchRestore').click();
  assert.deepEqual(log.writes[1].items.map(i => i.trash_id),['t1','t2']);
  assert.equal(h.card(0).firstElementChild.checked,true);
  h.post = () => ({results:[{ok:true}]}); await h.card(0).querySelectorAll('button')[0].click();
  assert.equal(log.writes.at(-1).items[0].trash_id,'t2'); assert.equal($('gal').children.length,0);
});

test('maximum 100, failed transport and incomplete ordered receipts never count as success', async () => {
  const h = harness({items:Array.from({length:101},(_,i) => row(i+'.jpg'))}), {$,log} = h;
  await h.load(true); $('shelfSelectAll').click(); h.post = () => {throw Error('offline');};
  await $('shelfBatchFavorite').click(); assert.equal(log.writes[0].items.length,100); assert.equal(log.writes[0].enabled,true);
  assert.equal(log.drag[0].getItems().length,100); assert.equal(h.card(100).children[1].checked,false);
  h.post = () => ({results:[{ok:true}]}); $('shelfTagMode').value = 'add'; $('shelfTags').value = '晴天, 天空，晴天';
  await $('shelfBatchTags').click(); assert.deepEqual(log.writes[1].tags,['晴天','天空']);
  assert.equal(log.drag[0].getItems().length,99); assert.equal(h.card(0).children[1].checked,false);
  assert.match(h.card(0).children[2].children[2].textContent,/夏日.*晴天/);
});

test('stale search/detail, close during a read and delayed save cannot replace current item', async () => {
  const h = harness(), {$,log} = h, a = deferred(), b = deferred(), c = deferred();
  h.get = (name,q) => name === 'list' && q.q === 'old' ? a.promise : undefined;
  $('galQuery').value = 'old'; const pending = h.load(true); await turn(); $('galQuery').value = ''; await h.load(true);
  a.resolve({items:[]}); await pending; assert.equal($('gal').children.length,2); assert.equal(log.reads[1].signal.aborted,true);
  h.get = (name,q) => name === 'detail' && q.relative.endsWith('png') ? b.promise : undefined;
  const first = h.frame(0).click(); await $('shelfNext').click(); b.resolve(row()); await first;
  assert.equal(log.details.length,1); assert.equal(log.details[0].kind,'video');
  h.post = () => c.promise; const save = $('shelfDetailSave').click(); await $('shelfPrev').click();
  c.resolve(row('video.mp4')); await save; assert.equal(log.details.at(-1).kind,'image');
  const d = deferred(); h.get = () => d.promise; const later = $('shelfNext').click(); h.shelf.close();
  d.resolve(row('video.mp4')); await later; assert.equal($('shelfLightbox').open,false); assert.equal(log.details.at(-1).kind,'image');
});

test('annotation identity, translation text and native favorite use scoped batch; optional plugin may be absent', async () => {
  const h = harness(); await h.load(true); await h.frame(0).click();
  const tools = h.log.notes.at(-1); assert.equal(tools.type,'gallery');
  assert.deepEqual(JSON.parse(tools.id),['A',h.items[0].relative]); assert.equal(await tools.getText(),'sky\nnoise');
  assert.equal(await tools.onFavorite(true),true); assert.equal(h.log.writes[0].action,'favorite');
  assert.equal(h.log.writes[0].items[0].version,'v-1');
  const old = harness({noNotes:true}); await old.load(true); await old.frame(0).click();
  assert.equal(old.log.notes.length,0); await old.$('shelfDetailNotes').firstElementChild.click();
  assert.equal(old.log.writes.length,1); assert.equal(old.$('shelfDetailReference').hidden,false);
});

test('legacy renderer survives either missing script or unavailable API', async () => {
  for (const withoutShelf of [true,false]) {
    const h = harness({withoutShelf,noNotes:true});
    h.context.safeMediaURL = url => url;
    h.get = name => {if (name === 'sources') throw Error('旧版只读');};
    await h.load(true); assert.equal(h.log.reads.at(-1).name,'images');
    assert.equal(h.$('tab-gal').classList.contains('ms-active'),false);
    assert.deepEqual(h.card(0).querySelectorAll('button').map(b=>b.textContent),['☆','详情','参考图']);
    await h.frame(0).click();
    assert.ok(h.$('shelfLightbox').open);
    assert.equal(h.$('shelfLightboxStage').firstElementChild.src, h.frame(0).src);
    h.$('shelfClose').click();
    assert.equal(h.$('shelfLightboxStage').firstElementChild, null);
  }
});

test('all folders can select identically named media without dropping either identity', async () => {
  const h = harness({items:[row('shared.png'),row('shared.png',{scope:'B',default:false})]});
  await h.load(true);
  const picker=h.$('shelfSource');
  assert.ok(picker.children.some(option=>option.textContent==='全部目录'));
  picker.value='*'; await picker.onchange();
  assert.equal(h.$('gal').children.length,2);
  h.$('shelfSelectAll').click(); await h.$('shelfBatchFavorite').click();
  assert.deepEqual(h.log.writes[0].items.map(it=>it.scope),['A','B']);
  assert.equal(h.$('shelfSourceRemove').disabled,true);
  await h.load(true); assert.equal(picker.value,'*');
});

test('gallery shortcuts navigate, zoom, favorite and delete only after Enter confirmation', async () => {
  const h = harness({noNotes:true}), {$,log} = h;
  const settle = async () => { for (let i = 0; i < 4; i++) await turn(); };
  await h.load(true);
  await h.frame(0).click();
  assert.equal($('shelfLightbox').open,true);
  h.key('Numpad6'); await settle();
  assert.equal(log.details.at(-1).kind,'video');
  h.key('Numpad4'); await settle();
  assert.equal(log.details.at(-1).kind,'image');
  // Unbound actions do nothing until the user records a key.
  h.key('KeyF',{code:'KeyF',key:'f'}); await settle();
  assert.equal(log.writes.length,0);
  const binding = h.shortcuts.setKey('favorite','KeyF');
  assert.equal(binding.ok,true); assert.equal(binding.combo,'KeyF');
  h.key('KeyF',{code:'KeyF'}); await settle();
  assert.deepEqual([log.writes.at(-1).action,log.writes.at(-1).enabled],[ 'favorite', true]);
  assert.equal($('shelfDetailNotes').firstElementChild.textContent,'★');
  h.key('KeyF',{code:'KeyF'}); await settle();
  assert.deepEqual([log.writes.at(-1).action,log.writes.at(-1).enabled],[ 'favorite', false]);
  assert.equal($('shelfDetailNotes').firstElementChild.textContent,'☆');
  // Delete opens the in-dialog confirmation; Escape cancels and Enter confirms.
  const before = log.writes.length;
  h.key('Delete',{code:'Delete'});
  assert.equal($('shelfConfirm').hidden,false);
  assert.match($('shelfConfirmText').textContent,/移入回收站/);
  h.key('Escape'); assert.equal($('shelfConfirm').hidden,true);
  assert.equal($('shelfLightbox').open,true); assert.equal(log.writes.length,before);
  h.key('Delete',{code:'Delete'});
  h.key('Enter'); await settle();
  assert.equal($('shelfConfirm').hidden,true);
  const recycle = log.writes.at(-1);
  assert.equal(recycle.action,'recycle'); assert.equal(recycle.confirmed,undefined);
  assert.equal(recycle.items.length,1); assert.equal($('shelfLightbox').open,false);
});

test('delete confirmation respects focus, Tab trap and cancel button', async () => {
  const h = harness({noNotes:true}), {$,log} = h;
  const settle = async () => { for (let i = 0; i < 4; i++) await turn(); };
  await h.load(true); await h.frame(0).click();
  const ok = $('shelfConfirmOk'), cancel = $('shelfConfirmCancel');
  h.key('Delete',{code:'Delete'});
  assert.equal($('shelfConfirm').hidden,false);
  assert.equal(ok.focused,true);
  // Tab cycles back to Cancel; Enter on Cancel must cancel, not recycle.
  h.key('Tab',{target:ok});
  assert.equal(cancel.focused,true);
  h.key('Enter',{target:cancel}); await settle();
  assert.equal($('shelfConfirm').hidden,true);
  assert.equal($('shelfLightbox').open,true);
  assert.equal(log.writes.length,0);
  // Clicking Cancel also cancels.
  h.key('Delete',{code:'Delete'}); cancel.click();
  assert.equal($('shelfConfirm').hidden,true);
  assert.equal(log.writes.length,0);
  // Enter on the focused OK button confirms.
  h.key('Delete',{code:'Delete'}); h.key('Enter',{target:ok}); await settle();
  assert.equal(log.writes.at(-1).action,'recycle');
  assert.equal(log.writes.at(-1).confirmed,undefined);
  assert.equal($('shelfLightbox').open,false);
});

test('annotation events synchronize the open detail favorite control', async () => {
  const h = harness({noNotes:true}), {$,log} = h;
  await h.load(true); await h.frame(0).click();
  assert.equal($('shelfDetailNotes').firstElementChild.textContent,'☆');
  h.winEvents['bridge:annotations-changed']({
    detail:{type:'gallery',id:JSON.stringify([h.items[0].scope,h.items[0].relative]),favorite:true,tags:['新']},
  });
  assert.equal($('shelfDetailNotes').firstElementChild.textContent,'★');
  assert.equal(log.writes.length,0);
});

test('external items ignore delete/favorite shortcuts but still page and zoom', async () => {
  const h = harness({noNotes:true}), {$,log} = h;
  const list = Object.freeze([row('a.png',{external:true,source:'vault'}),row('b.png',{external:true,source:'upload'})]);
  await h.shelf.open(list[0],list);
  assert.equal($('shelfDetailRecycle').hidden,true);
  h.key('Numpad6'); await turn();
  assert.equal(log.details.at(-1),list[1]);
  h.key('Delete',{code:'Delete'}); await turn();
  assert.equal($('shelfConfirm').hidden,true);
  assert.equal(log.writes.length,0);
});

test('fallback shortcut matching keeps defaults working without the customization script', async () => {
  const h = harness({noNotes:true,shortcuts:false}), {$,log} = h;
  await h.load(true); await h.frame(0).click();
  h.key('Numpad6'); await turn();
  assert.equal(log.details.at(-1).kind,'video');
  h.key('Numpad4'); await turn();
  assert.equal(log.details.at(-1).kind,'image');
});

test('rating detail buttons and shortcuts update one exact version without pixel reads or IME/external/failed advance', async () => {
  const items = [row('a.png',{rating:0}),row('b.png',{rating:0}),row('c.png',{rating:0})];
  const h = harness({items,noNotes:true}), {$,log} = h;
  const settle = async () => { for (let i = 0; i < 8; i++) await turn(); };
  const findNode = (root, predicate) => {
    const pending = [root];
    while (pending.length) {
      const node = pending.shift();
      if (predicate(node)) return node;
      pending.push(...(node?.children || []));
    }
    return null;
  };
  $('instanceSel').value = 'default';
  h.get = (name) => name === 'list'
    ? {items:items.slice(0,2),count:3,more:true,pending:0,annotations:false,snapshot:'group-snapshot'} : undefined;
  let failRating = false;
  h.post = (name, body) => {
    if (name !== 'batch' || body.action !== 'rate') throw Error('Unexpected POST ' + name);
    if (failRating) return {
      results:body.items.map(() => ({ok:false,code:'permission_denied',error:'评分被拒绝'})),
      success:0,failed:body.items.length,
    };
    for (const item of items) if (body.items.some(ref =>
      ref.scope === item.scope && ref.relative === item.relative && ref.version === item.version)) item.rating = body.rating;
    return {results:body.items.map(() => ({ok:true,rating:body.rating})),success:body.items.length,failed:0};
  };
  await h.load(true);
  assert.equal($('gal').children.length,2);
  await h.frame(0).click();
  await settle();
  assert.equal($('shelfRate').hidden,false);
  assert.equal($('shelfScore').textContent,'未评分');
  assert.deepEqual($('shelfScores').children.map(choice => choice.value),['1','2','3','4','5','0']);
  assert.equal($('shelfScores').children[0].title,'评 1 分（1）');
  assert.equal($('shelfScores').children[4].title,'评 5 分（5）');
  const detailReads = () => log.reads.filter(read => read.name === 'detail').length;
  const before = detailReads();
  await $('shelfScores').children[3].click();
  await settle();
  assert.deepEqual(log.writes.at(-1),{
    name:'batch',action:'rate',rating:4,instance:'default',
    items:[{scope:'A',relative:'a.png',version:'v-1'}],
  });
  assert.equal(items[0].rating,4);
  assert.equal($('shelfScore').textContent,'4 分');
  assert.equal($('shelfPosition').dataset.rating,'4 分');
  assert.equal($('shelfScores').children[3].ariaPressed,'true');
  assert.equal(detailReads(),before,'rating the open item must not reload metadata or original media');
  assert.equal(findNode(h.card(0), node => node.classList?.contains('ms-rating')).textContent,'4 分');

  const writes = log.writes.length;
  h.key('2',{code:'Digit2',isComposing:true});
  h.key('2',{code:'Digit2',target:Object.assign(new Element('input'),{tagName:'INPUT'})});
  await settle();
  assert.equal(log.writes.length,writes);

  $('shelfClose').click();
  const external = [row('vault.png',{external:true,source:'vault'}),row('upload.png',{external:true,source:'upload'})];
  await h.shelf.open(external[0],external);
  assert.equal($('shelfRate').hidden,true);
  h.key('3',{code:'Digit3'});
  await settle();
  assert.equal(log.writes.length,writes);
  $('shelfClose').click();

  await h.shelf.open(items[0],items.slice(0,2));
  await settle();
  $('shelfAutoNext').checked = true;
  failRating = true;
  const beforeFailure = detailReads();
  h.key('2',{code:'Digit2'});
  await settle();
  assert.equal(log.writes.at(-1).rating,2);
  assert.equal($('shelfPosition').textContent,'1 / 2');
  assert.equal(detailReads(),beforeFailure,'failed rating must not advance');
  assert.match($('shelfDetailStatus').textContent,/评分被拒绝/);

  failRating = false;
  h.key('3',{code:'Digit3'});
  await settle();
  assert.equal(log.writes.at(-1).rating,3);
  assert.equal($('shelfPosition').textContent,'2 / 2','auto-next stays inside the two loaded items');
  assert.equal(log.reads.at(-1).name,'detail');
  assert.equal(log.reads.at(-1).q.relative,'b.png');
  assert.equal(log.reads.filter(read => read.name === 'list').length,1,'rating/advance must not reload the catalog page');

  const atLast = detailReads();
  h.key('4',{code:'Digit4'});
  await settle();
  assert.equal($('shelfPosition').textContent,'2 / 2');
  assert.equal(detailReads(),atLast);
  assert.match($('shelfDetailStatus').textContent,/已到本组最后一项/);
});

test('batch rating uses exact refs, refreshes an active rating filter and supports clearing', async () => {
  const items = [row('a.png',{rating:5}),row('b.png',{rating:5}),row('c.png',{rating:5}),row('d.png',{rating:2})];
  const h = harness({items,noNotes:true}), {$,log} = h;
  const settle = async () => { for (let i = 0; i < 8; i++) await turn(); };
  $('instanceSel').value = 'default';
  h.get = (name,q) => {
    if (name !== 'list') return undefined;
    let found = items.filter(item => !q.scope || item.scope === q.scope);
    if (q.rating) {
      const minimum = Number(q.rating);
      found = found.filter(item => item.kind !== 'json' && (minimum === 0 ? !item.rating : item.rating >= minimum));
    }
    return {items:found,count:found.length,more:false,pending:0,annotations:false,snapshot:'rated-snapshot'};
  };
  h.post = (name, body) => {
    assert.equal(name,'batch');
    assert.equal(body.action,'rate');
    for (const item of items) {
      if (body.items.some(ref => ref.scope === item.scope && ref.relative === item.relative && ref.version === item.version)) {
        item.rating = body.rating;
      }
    }
    return {results:body.items.map(() => ({ok:true,rating:body.rating})),success:body.items.length,failed:0};
  };
  await h.load(true);
  $('shelfRating').value = '5';
  await $('shelfRating').onchange();
  assert.equal(log.reads.at(-1).q.rating,'5');
  assert.equal(log.reads.at(-1).q.index_batch,'0','rating pages stay on the physical snapshot without metadata draining');
  assert.equal($('gal').children.length,3);
  $('shelfSelectMode').click();
  const checkbox = figure => {
    const pending = [figure];
    while (pending.length) {
      const node = pending.shift();
      if (node?.type === 'checkbox') return node;
      pending.push(...(node?.children || []));
    }
    return null;
  };
  for (let index = 0; index < 3; index++) {
    const box = checkbox(h.card(index));
    box.checked = true;
    box.onchange();
  }
  $('shelfBatchRating').value = '3';
  await $('shelfBatchRating').onchange({target:$('shelfBatchRating')});
  await settle();
  assert.equal($('shelfBatchRating').value,'','rating selector resets after dispatch');
  const write = log.writes.at(-1);
  assert.deepEqual([write.action,write.rating,write.instance],['rate',3,'default']);
  assert.deepEqual(write.items.map(item => item.relative),['a.png','b.png','c.png']);
  assert.deepEqual(write.items.map(item => item.version),['v-1','v-1','v-1']);
  assert.equal(log.reads.at(-1).name,'list');
  assert.equal(log.reads.at(-1).q.rating,'5');
  assert.equal(log.reads.at(-1).q.snapshot,'rated-snapshot');
  assert.equal($('gal').children.length,0,'rated-down items leave the active minimum-score view');
  assert.deepEqual(items.map(item => item.rating),[3,3,3,2]);

  $('shelfRating').value = '';
  await $('shelfRating').onchange();
  assert.equal($('gal').children.length,4);
  const fourth = checkbox(h.card(3));
  fourth.checked = true;
  fourth.onchange();
  $('shelfBatchRating').value = '0';
  await $('shelfBatchRating').onchange({target:$('shelfBatchRating')});
  await settle();
  assert.equal(log.writes.at(-1).rating,0);
  assert.equal(items[3].rating,0);
  assert.equal(checkbox(h.card(3)).checked,false,'successful items leave the selection');
});

test('rating filter is disabled and cleared for JSON while remaining an indexed filter', async () => {
  const h = harness({items:[row('a.png',{rating:4}),row('data.json',{kind:'json',rating:0})]}), {$,log} = h;
  $('shelfRating').value = '4';
  await $('shelfRating').onchange();
  assert.equal(log.reads.at(-1).q.rating,'4');
  assert.equal(log.reads.at(-1).q.index_batch,'0');
  assert.equal($('shelfRating').disabled,false);
  assert.match($('shelfClassify').textContent,/ · 1/);
  $('galKind').value = 'json';
  await $('galKind').onchange();
  assert.equal($('shelfRating').disabled,true);
  assert.equal($('shelfRating').value,'');
  assert.ok(!('rating' in log.reads.at(-1).q));
});

test('single rating closes through the active minimum-score view without another media read', async () => {
  const items = [row('a.png',{rating:5}),row('b.png',{rating:5})];
  const h = harness({items,noNotes:true}), {$,log} = h;
  const settle = async () => { for (let i = 0; i < 10; i++) await turn(); };
  $('instanceSel').value = 'default';
  h.get = (name,q) => {
    if (name !== 'list') return undefined;
    const min = Number(q.rating || 0);
    const found = min ? items.filter(item => item.rating >= min) : items;
    return {items:found,count:found.length,more:false,pending:0,annotations:false,snapshot:'one-rating'};
  };
  h.post = (name,body) => {
    assert.equal(name,'batch');
    for (const item of items) if (body.items.some(ref => ref.relative === item.relative)) item.rating = body.rating;
    return {results:body.items.map(() => ({ok:true,rating:body.rating})),success:body.items.length,failed:0};
  };
  await h.load(true);
  $('shelfRating').value = '5';
  await $('shelfRating').onchange();
  assert.equal($('gal').children.length,2);
  await h.frame(0).click();
  await settle();
  const details = log.reads.filter(read => read.name === 'detail').length;
  h.key('3',{code:'Digit3'});
  await settle();
  assert.equal(log.reads.filter(read => read.name === 'detail').length,details);
  $('shelfClose').click();
  await settle();
  assert.equal(log.reads.at(-1).name,'list');
  assert.equal(log.reads.at(-1).q.rating,'5');
  assert.equal($('gal').children.length,1,'closed detail refreshes the active rating filter');
  assert.deepEqual(items.map(item => item.rating),[3,5]);
});
test('comparison follows pointer until locked and resets independent panes',()=>{
  const h=harness(), {$}=h;
  h.shelf.compareImages([row('a.png'),row('b.png')]);
  const stage=$('shelfLightboxStage'),[left,right,,tools]=stage.children;
  stage.getBoundingClientRect=()=>({left:0,width:400});
  const [wipe,blend,layout,,a,b,swap,follow,slider]=tools.children;
  assert.equal(wipe.ariaPressed,'true');
  assert.equal(follow.ariaPressed,'true');
  assert.equal($('shelfLightbox').classList.contains('ms-full'),false);
  stage.onpointermove({clientX:300,pointerType:'mouse',target:left});
  stage.onpointermove({clientX:100,pointerType:'mouse',target:left});
  assert.equal(+slider.value,50);
  h.paint();
  assert.equal(+slider.value,25);
  follow.click();
  stage.onpointermove({clientX:300,pointerType:'mouse',target:left});
  assert.equal(+slider.value,25);
  blend.click();
  assert.equal(right.style.clipPath,'');
  assert.equal(right.style.opacity,'0.5');
  assert.equal(follow.hidden,true);
  slider.value=84;slider.oninput();
  assert.equal(right.style.opacity,'0.84');
  wipe.click();
  assert.equal(+slider.value,25);
  assert.equal(right.style.opacity,'');
  assert.equal(right.style.clipPath,'inset(0 0 0 25%)');
  layout.click();
  stage.onwheel({target:right.firstElementChild,deltaY:-100,preventDefault(){}});
  assert.notEqual(right.firstElementChild.style.transform.split('scale(').pop(),'1)');
  assert.equal(left.firstElementChild.style.transform.split('scale(').pop(),'1)');
  stage.onwheel({target:left.firstElementChild,deltaY:50,preventDefault(){}});
  assert.notEqual(left.firstElementChild.style.transform,right.firstElementChild.style.transform);
  b.click();assert.ok(left.hidden&&!right.hidden&&slider.hidden);
  a.click();assert.ok(!left.hidden&&right.hidden);
  swap.click();assert.equal(left.firstElementChild.style.transform.split('scale(').pop(),'1)');
  h.shelf.close();
  h.shelf.compareImages([row('a.png'),row('b.png')]);
  assert.equal(+stage.children[3].children[8].value,50);
});

test('side comparison links the active view, pans from either pane, then unlocks without moving', () => {
  const h = harness(), {$} = h;
  const rows = [row('a.png'), row('b.png')];
  h.shelf.compareImages(rows);
  const stage = $('shelfLightboxStage'), [left,right,,tools] = stage.children;
  const [wipe,blend,side,flash,a,b,swap,follow] = tools.children;
  const link = tools.children.find(button => button.textContent === '联动');
  assert.ok(link?.hidden);
  side.click();
  assert.equal(link.hidden, false);
  assert.equal(link.ariaPressed, 'false');
  const transform = pane => pane.firstElementChild.style.transform;
  const wheel = pane => stage.onwheel({target:pane, deltaY:-50, preventDefault(){}});
  stage.setPointerCapture = () => {};
  function pan(pane, dx, dy) {
    pane.closest = () => null;
    stage.onpointerdown({target:pane, button:0, pointerId:5, clientX:0, clientY:0, preventDefault(){}});
    stage.onpointermove({pointerId:5, clientX:dx, clientY:dy});
    stage.onpointerup({pointerId:5});
  }
  wheel(right);
  pan(right, 32, -17);
  const original = transform(right);
  assert.notEqual(transform(left), original);
  link.click();
  assert.equal(link.ariaPressed, 'true');
  assert.equal(transform(left), original);
  pan(left, 4, 20);
  assert.match(transform(left), /translate3d\(36px,3px/);
  assert.equal(transform(right), transform(left));
  wheel(right);
  assert.equal(transform(right), transform(left));
  stage.ondblclick({target:left});
  assert.ok(transform(left).endsWith('translate3d(0px,0px,0) scale(1)'));
  assert.equal(transform(right), transform(left));
  $('shelfZoomIn').click();
  pan(right, 20, 11);
  const shared = transform(left);
  link.click();
  assert.equal(link.ariaPressed, 'false');
  assert.equal(transform(left), shared);
  assert.equal(transform(right), shared);
  pan(left, -20, -11);
  assert.ok(transform(left).endsWith('translate3d(0px,0px,0) scale(1.25)'));
  assert.equal(transform(right), shared);
  link.click();
  const photo = right.firstElementChild;
  swap.click();
  assert.equal(left.firstElementChild, photo);
  assert.equal(link.ariaPressed, 'true');
  wheel(left);
  assert.equal(transform(right), transform(left));
  h.context.setInterval = fn => {h.flash = fn; return 1;};
  h.context.clearInterval = () => {h.flash = null;};
  for (const control of [flash, a, b, blend, wipe]) {
    control.click();
    assert.equal(link.hidden, true);
    if (control === flash) {
      h.flash();
      assert.ok(left.hidden && !right.hidden);
    }
  }
  assert.equal(follow.hidden, false);
  side.click();
  assert.equal(link.ariaPressed, 'false');
  link.click();
  h.shelf.close();
  h.shelf.compareImages(rows);
  stage.children[3].children[2].click();
  assert.equal(stage.children[3].children.find(b => b.textContent === '联动').ariaPressed, 'false');
});

test('linked 1:1 loads each original and keeps per-image pixel scales through late decodes', async () => {
  const h = harness(), {$} = h, reads = [];
  h.context.ShelfGrid.original = async (photo, url) => { reads.push(url); return true; };
  h.shelf.compareImages(['a.png','b.png'].map(name => row(name, {thumb:'/api/gallery/thumb?file='+name})));
  const stage = $('shelfLightboxStage'), [left,right,,tools] = stage.children;
  const link = tools.children.find(b => b.textContent === '联动');
  tools.children[2].click();
  const a = left.firstElementChild, b = right.firstElementChild;
  for (const pane of [left,right]) Object.assign(pane, {clientWidth:400, clientHeight:500});
  Object.assign(a, {naturalWidth:800, naturalHeight:600});
  Object.assign(b, {naturalWidth:400, naturalHeight:1500});
  $('shelfActual').click();
  assert.equal(reads.length, 1);
  link.click();
  await turn();
  assert.equal(reads.length, 2);
  assert.ok(a.style.transform.endsWith('scale(2)'));
  assert.ok(b.style.transform.endsWith('scale(3)'));
  stage.setPointerCapture = () => {};
  right.closest = () => null;
  stage.onpointerdown({target:right, pointerId:3, button:0, clientX:1, clientY:1, preventDefault(){}});
  stage.onpointermove({pointerId:3, clientX:21, clientY:31});
  stage.onpointerup({pointerId:3});
  a.naturalWidth = 1600;
  a.onload();
  assert.ok(a.style.transform.endsWith('translate3d(20px,30px,0) scale(4)'));
  assert.ok(b.style.transform.endsWith('translate3d(20px,30px,0) scale(3)'));
  link.click();
  stage.onwheel({target:left, deltaY:-100, preventDefault(){}});
  assert.ok(a.style.transform.endsWith('scale(' + (4 * Math.exp(.2)) + ')'));
  assert.ok(b.style.transform.endsWith('scale(3)'));
  b.naturalHeight = 2000;
  b.onload();
  assert.ok(b.style.transform.endsWith('translate3d(20px,30px,0) scale(4)'));
});

test('selection keeps comparison and the current page in sync, workflow titles are independent of model family', async()=>{
  const h = harness({items:[row('a.png',{workflow_name:'双采样',families:['MOSS','K2']}),row('b.png')]});
  const {$} = h;
  await h.load(true);
  assert.equal(h.frame(0).children[1].textContent,'MOSS → K2');
  assert.equal(h.frame(1).children[1].textContent,'ComfyUI');
  $('shelfCompare').click();
  h.frame(0).click();h.frame(1).click();
  assert.equal($('shelfCompare').textContent,'双图对比 · 2');
  $('shelfCompare').click();
  assert.ok($('shelfLightbox').open);
  $('shelfFullscreen').click();
  assert.ok($('shelfLightbox').classList.contains('ms-full'));
  $('shelfLightbox').oncancel({preventDefault(){}});
  assert.ok(!$('shelfLightbox').classList.contains('ms-full'));
  h.shelf.close();
  $('shelfSelectAll').click();
  assert.equal($('shelfCompare').textContent,'双图对比');
  $('shelfSelectAll').click();
  await h.load(true);
  assert.equal($('shelfCompare').textContent,'双图对比');
});

test('grid arrows use figure rows and Escape dismisses gallery tools before selection', async () => {
  const h = harness({items:Array.from({length:6}, (_,i) => row(i+'.png'))});
  const {$,doc,events} = h;
  await h.load(true);
  const frames = $('gal').children.map((figure, i) => {
    figure.offsetTop = Math.floor(i / 3) * 240;
    const frame = h.frame(i);
    frame.offsetTop = 0;
    frame.focus = () => { doc.activeElement = frame; };
    return frame;
  });
  $('gal').querySelectorAll = selector => selector === '.ms-frame' ? frames : [];
  const press = code => events.keydown({key:code, code, target:doc.activeElement, preventDefault(){}});
  frames[1].focus();
  press('ArrowDown');
  assert.equal(doc.activeElement, frames[4]);
  press('ArrowUp');
  assert.equal(doc.activeElement, frames[1]);
  $('shelfSelectMode').click();
  frames[1].click();
  const menu = $('shelfMenu');
  menu.matches = selector => selector === ':popover-open' && menu.open;
  menu.hidePopover = () => { menu.open = false; };
  menu.open = true;
  press('Escape');
  assert.equal(frames[1].ariaPressed, 'true');
  menu.hidePopover();
  const search = new Element('input'), nav = new Element('nav');
  events.keydown({key:'Escape', target:search, composedPath:() => [search,nav,doc], preventDefault(){}});
  assert.equal(frames[1].ariaPressed, 'true');
  press('Escape');
  assert.equal($('shelfSelectMode').ariaPressed, 'false');
});

test('marquee covers intersecting thumbnails, cancel rolls back, normal mode leaves file drag alone', async()=>{
  const h=harness({items:[row('a.png'),row('b.png'),row('c.png')]});
  const {$}=h, grid=$('gal'), results=$('shelfResults');
  await h.load(true);
  results.scrollTop=80;
  results.getBoundingClientRect=()=>({left:0,right:400,top:0,bottom:400});
  grid.setPointerCapture=()=>{};
  for(let i=0;i<3;i++) h.card(i).getBoundingClientRect=()=>({left:100*i,right:100*i+95,top:10,bottom:140});
  let intercepted=0;
  const e={pointerId:1,button:0,buttons:1,pointerType:'mouse',target:{closest:()=>null},
    preventDefault(){},stopPropagation(){intercepted++},clientX:10,clientY:40};
  grid.onpointerdown(e);
  assert.equal(intercepted,0);
  $('shelfSelectMode').click();
  grid.onpointerdown(e);
  assert.equal(intercepted,1);
  const end={...e,clientX:135,clientY:80};
  grid.onpointermove(end);grid.onpointerup(end);
  assert.equal($('shelfCompare').textContent,'双图对比 · 2');
  assert.equal(h.card(2).children[1].checked,false);
  grid.onpointerdown(e);grid.onpointermove({...end,clientX:260});h.paint();
  assert.equal(h.card(2).children[1].checked,true);
  grid.onpointercancel(e);
  assert.equal(h.card(2).children[1].checked,false);
  assert.equal(h.doc.body.children.length,0);
  assert.equal($('shelfLightbox').open,false);
});

test('move dialog distinguishes selected refs from confirmed unfiltered folder snapshots', async()=>{
  const h=harness({items:[row('a.png')]});
  const {$}=h, payloads=[];
  const api=h.context.api;
  h.context.api=(url,opts)=>{
    if (!url.endsWith('/files')) return api(url,opts);
    payloads.push(JSON.parse(opts.body));
    return {success:1,failed:0,results:[]};
  };
  h.post=()=>({folders:['收纳']});
  h.get=name=>name==='list'?{items:h.items,count:1,snapshot:'page',folder_media_count:135}:undefined;
  await h.load(true);
  $('shelfSelectMode').click();h.frame(0).click();
  await $('shelfBatchMove').click();
  $('shelfMoveSource').value='B';await $('shelfMoveSource').onchange();
  await $('shelfMoveFolders').firstElementChild.click();
  assert.equal(payloads.length,0);
  await $('shelfMoveForm').onsubmit({preventDefault(){}});
  assert.deepEqual(payloads[0],{action:'move',confirm:true,target_scope:'B',target_rel:'收纳',
    items:[{scope:'A',relative:'a.png',version:'v-1'}]});
  await $('shelfMoveFolder').click();
  await $('shelfMoveForm').onsubmit({preventDefault(){}});
  assert.deepEqual(payloads[1],{action:'move',confirm:true,target_scope:'B',target_rel:'',
    scope:'A',folder:'',snapshot:'page',count:135});
});
test('preview pans at fit and below fit, leaving Alt-drag to file export', async () => {
  const h = harness(), {$} = h;
  await h.load(true);
  await h.frame(0).click();
  const stage = $('shelfLightboxStage'), image = stage.firstElementChild;
  const captures = [];
  stage.setPointerCapture = id => captures.push(id);
  const start = {pointerId:3, button:0, pointerType:'mouse', clientX:200, clientY:150,
    target:{closest:() => null}, preventDefault(){}};
  const end = {...start, clientX:280, clientY:110};
  stage.onpointerdown({...start, altKey:true});
  stage.onpointermove(end);
  assert.deepEqual(captures, []);
  assert.ok(image.style.transform.includes('translate3d(0px,0px,0)'));
  for (const factor of [1, 0.75]) {
    if (factor < 1) $('shelfZoomOut').click();
    stage.onpointerdown(start);
    stage.onpointercancel({...start, pointerId:4});
    stage.onpointermove(end);
    stage.onpointerup(end);
    image.onload?.();
    assert.equal(image.style.transform, 'translate(-50%, -50%) translate3d(80px,-40px,0) scale(' + factor + ')');
    $('shelfZoomReset').click();
    assert.ok(image.style.transform.endsWith('translate3d(0px,0px,0) scale(1)'));
  }
  assert.deepEqual(captures, [3, 3]);
});
test('preview clamps visible pixels, pans back immediately and zooms beyond 16x', async () => {
  const h = harness(), {$} = h;
  await h.load(true);
  await h.frame(0).click();
  const stage = $('shelfLightboxStage'), image = stage.firstElementChild;
  Object.assign(stage,{clientWidth:1000,clientHeight:800,setPointerCapture(){}});
  Object.assign(image,{naturalWidth:2000,naturalHeight:1000});
  const start = {pointerId:7,button:0,target:{closest:()=>null},clientX:0,clientY:0,preventDefault(){}};
  stage.onpointerdown(start);
  stage.onpointermove({...start,clientX:5000,clientY:-5000});
  assert.ok(image.style.transform.includes('translate3d(120px,-210px,0)'));
  stage.onpointermove({...start,clientX:4999,clientY:-4999});
  assert.ok(image.style.transform.includes('translate3d(119px,-209px,0)'));
  h.shelf.beginExport(7);
  stage.onpointermove(start);
  assert.ok(image.style.transform.includes('translate3d(119px,-209px,0)'));
  for (let i=0; i<10; i++) $('shelfZoomOut').click();
  assert.ok(image.style.transform.endsWith('scale(0.75)'));
  for (let i=0; i<100; i++) $('shelfZoomIn').click();
  assert.ok(image.style.transform.endsWith('scale(25.75)'));
  $('shelfZoomReset').click();
  image.naturalWidth = 100; image.naturalHeight = 50;
  $('shelfActual').click();
  assert.ok(image.style.transform.endsWith('scale(0.1)'));
});
test('gallery and preview use the same export mode, with separate versioned copies', async () => {
  const h = harness(), {$} = h;
  h.get = name => name === 'copies' ? {count:0,items:[]} : undefined;
  h.post = (name,body) => row('copy.png',{scope:body.mode});
  await h.load(true);
  $('shelfSelectMode').click();
  h.frame(0).click();
  await $('cleanShare').toggle(true);
  assert.equal(h.log.writes[0].mode,'share');
  assert.equal($('previewExport').value,'share');
  $('previewExport').value = 'encrypted';
  await $('previewExport').onchange({target:$('previewExport')});
  assert.equal($('shelfExport').value,'encrypted');
  assert.equal($('cleanShare').checked,false);
  assert.equal($('encryptedShare').checked,true);
  const item = h.items[0];
  assert.equal((await h.shelf.shareFor(item,'share')).scope,'share');
  await Promise.all([h.shelf.shareFor(item,'encrypted'),h.shelf.shareFor(item,'encrypted')]);
  await h.shelf.shareFor({...item,version:'v2'},'encrypted');
  assert.deepEqual(h.log.writes.map(x=>[x.mode,x.version]),[['share','v-1'],['encrypted','v-1'],['encrypted','v2']]);
  await $('encryptedShare').toggle(false);
  assert.equal(h.shelf.exportMode(),'original');
});
test('zoomed photo follows full pointer distance and stops on release',async()=>{
  const h=harness(),{$}=h;
  await h.load(true);await h.frame(0).click();
  const stage=$('shelfLightboxStage'),img=stage.firstElementChild;
  stage.setPointerCapture=()=>{};
  $('shelfZoomIn').click();
  const event={pointerId:3,button:0,pointerType:'mouse',clientX:200,clientY:150,
    target:{closest:()=>null},preventDefault(){}};
  stage.onpointerdown(event);
  stage.onpointermove({...event,clientX:330,clientY:220});
  assert.match(img.style.transform,/translate3d\(130px,70px,0\) scale\(1.25\)/);
  assert.equal(img.style.transition,'none');
  stage.onpointerup(event);
  stage.onpointermove(event);
  assert.match(img.style.transform,/translate3d\(130px,70px,0\)/);
});
test('image preview from another workspace never gets library actions',async()=>{
  const h=harness(),{$,log}=h;
  await h.context.StudioImages.open('/media/photo.png','photo.png');
  assert.ok($('shelfLightbox').classList.contains('ms-preview-only'));
  assert.equal(log.drag.length+log.notes.length+log.reads.length+log.writes.length,0);
  assert.ok($('shelfDetailPanel').hidden);
  h.key('Escape');
  assert.ok(!$('shelfLightbox').classList.contains('ms-preview-only'));
});

test('deep restore and reverse paging preserve the row, selection and annotations outside the DOM', async () => {
  const items = Array.from({length:384}, (_,i) => row(i+'.png'));
  const h = harness({items}), {$,context,log} = h;
  const grid = $('gal'), scroller = $('shelfResults');
  context.getComputedStyle = el => el === grid ?
    {gridTemplateColumns:'90px 90px 90px 90px 90px', rowGap:'10px'} : {height:'90px'};
  scroller.clientHeight = 180;
  const scroll = y => { scroller.scrollTop = y; scroller.onscroll(); h.paint(); };
  const cards = () => grid.children.filter(card => card.tagName === 'FIGURE');
  const find = name => cards().find(card => card.firstElementChild.title.endsWith(' ' + name));
  const page = q => {
    const offset = Number(q.offset), end = offset + Number(q.limit);
    return {items:items.slice(offset,end), count:items.length, offset, more:end < items.length, snapshot:'snap'};
  };
  h.get = (name,q) => name === 'list' ? page(q) : undefined;
  for (let i = 0; i < 6; ++i) await h.load(i === 0);
  assert.equal(cards().length, 15);
  const first = h.frame(0).firstElementChild;
  scroll(3925);
  assert.ok(log.released.includes(first));
  assert.equal(cards().length, 25);
  assert.ok(find('195.png'));
  h.main.hidden = true; h.observe();
  assert.equal(grid.children.length, 0);
  h.main.hidden = false; await h.load(true);
  assert.equal(log.reads.at(-1).q.offset, '100');
  assert.equal(scroller.scrollTop, 1925);
  assert.ok(find('195.png'));
  $('shelfSelectMode').click(); find('195.png').firstElementChild.click();
  scroll(0);
  assert.equal(find('195.png'), undefined);
  h.winEvents['bridge:annotations-changed']({detail:{type:'gallery', id:JSON.stringify(['A','195.png']), tags:['新版']}});
  h.paint(); await turn();
  assert.equal(log.reads.at(-1).q.snapshot, 'snap');
  assert.equal(log.reads.at(-1).q.offset, '50');
  assert.equal(scroller.scrollTop, 1000);
  scroll(2925);
  assert.ok(find('195.png').classList.contains('ms-selected'));
  assert.equal(find('195.png').children[2].children[2].textContent, '#新版');
  scroll(1000);
  await $('shelfBatchRecycle').click();
  assert.equal(log.writes.at(-1).items[0].relative, '195.png');
  scroll(2925);
  assert.equal(find('195.png'), undefined);
  assert.ok(find('196.png'));
  $('galQuery').value = 'changed'; await h.load(true);
  assert.equal(log.reads.at(-1).q.offset, '0');
  assert.equal(scroller.scrollTop, 0);
});

test('graded thumbnails never fall back to originals, zoom upgrades only the active detail', async () => {
  const thumb = '/api/gallery/thumb?scope=A&relative=art.png&version=v1';
  const h = harness({items:[row('art.png', {thumb}),row('other.png', {thumb:thumb.replace('art','other')})]});
  const {$,context} = h;
  await h.load(true);
  const card = h.frame(0).firstElementChild;
  assert.equal(card.src, thumb + '&size=320');
  card.onerror();
  assert.ok(card.hidden);
  assert.equal(card.src, thumb + '&size=320');
  await h.frame(0).click();
  const stage = $('shelfLightboxStage'), photo = stage.firstElementChild;
  assert.equal(photo.src, thumb + '&size=640');
  const pending = deferred(), reads = [];
  context.ShelfGrid.original = (img,url) => { reads.push(url); return pending.promise; };
  $('shelfZoomIn').click(); $('shelfActual').click();
  assert.deepEqual(reads,[h.items[0].url]);
  await $('shelfNext').click();
  pending.resolve(true); await turn();
  assert.equal(photo.src, '');
  assert.equal(stage.firstElementChild.src, h.items[1].thumb + '&size=640');
  context.ShelfGrid.original = async () => {throw Error('offline');};
  $('shelfActual').click(); await turn();
  assert.match($('shelfDetailStatus').textContent,/原图不可用/);
  assert.equal(stage.firstElementChild.src, h.items[1].thumb + '&size=640');
});

test('a failed detail preview keeps the original reachable by explicit 1:1', async () => {
  const thumb = '/api/gallery/thumb?scope=A&relative=art.png&version=v1';
  const h = harness({items:[row('art.png',{thumb})]});
  await h.load(true);
  await h.frame(0).click();
  const stage = h.$('shelfLightboxStage'), photo = stage.firstElementChild;
  photo.onerror();
  assert.ok(photo.hidden);
  assert.match(stage.dataset.unavailable,/1:1/);
  assert.equal(photo.src,thumb + '&size=640');
  h.$('shelfActual').click();
  await turn();
  assert.equal(photo.src,h.items[0].url);
  assert.equal(photo.hidden,false);
  assert.equal(stage.dataset.unavailable,undefined);
});

test('resource load requires local authorization and uses a boolean switch with read-only GET polling',async () => {
  const {shelf, context, $, doc, events, winEvents} = harness();
  const timers = new Map(), requests = [];
  $('instanceSel').value = 'local';
  context.setTimeout = (fn,ms) => { timers.set(fn,ms); return fn; };
  context.clearTimeout = fn => timers.delete(fn);
  let admin = false;
  context.agentBridgePanels = {localAdmin:()=>admin};
  context.api = (path, options) => {
    const reply = deferred();
    requests.push({path,options,reply});
    return reply.promise;
  };
  const signal = detail => winEvents['mimi:resourceload']({detail});
  shelf.resourceLoad(true);
  assert.equal(requests.length,0);
  assert.equal(shelf.indexLimit(),200);
  admin = true;
  shelf.resourceLoad(true);
  assert.equal(requests.length,1);
  const first = requests[0];
  assert.equal(first.path,'/api/resource-load');
  assert.deepEqual(Object.keys(first.options),['signal']);
  assert.equal(first.options.signal.aborted,false);
  assert.equal(shelf.indexLimit(),0);
  assert.equal(shelf.indexLimit(true),1);
  signal({instance:'other',active:true});
  signal({instance:'local',active:'true'});
  assert.equal(first.options.signal.aborted,false);
  first.reply.resolve({instance:'local',active:true});await turn();
  assert.deepEqual([...timers.values()],[30000]);
  assert.equal(shelf.indexLimit(),0);
  assert.equal(shelf.indexLimit(true),1);
  const [next] = timers.keys();
  next();
  assert.equal(requests.length,2);
  const second = requests[1];
  signal({instance:'local',active:false});
  assert.equal(second.options.signal.aborted,true);
  second.reply.resolve({instance:'local',active:true});await turn();
  assert.equal(shelf.indexLimit(),200);
  assert.equal(timers.size,0);
  signal({instance:'local',active:true});
  assert.equal(timers.size,1);
  assert.equal(shelf.indexLimit(),0);
  signal({instance:'local',active:false});
  assert.equal(timers.size,0);
  assert.equal(shelf.indexLimit(),200);
});

test('resource load handles authorization errors, recoverable failures and missing instances',async () => {
  for (const status of [401,403,404]) {
    const h = harness();
    const requests = [];
    h.$('instanceSel').value = 'local';
    h.context.agentBridgePanels = {localAdmin:()=>true};
    h.context.api = (path,options) => {
      requests.push({path,options});
      const error = Error('denied');
      error.status = status;
      return Promise.reject(error);
    };
    h.shelf.resourceLoad(true);
    await turn();
    assert.equal(requests.length,1);
    assert.equal(h.shelf.indexLimit(),200);
    h.winEvents['mimi:resourceload']({detail:{instance:'local',active:true}});
    h.doc.hidden = true; h.events.visibilitychange();
    h.doc.hidden = false; h.events.visibilitychange();
    await turn();
    assert.equal(requests.length,1);
  }

  const h = harness();
  const requests = [];
  h.$('instanceSel').value = '';
  h.context.agentBridgePanels = {localAdmin:()=>true};
  h.context.api = (path,options) => {
    const reply = deferred();
    requests.push({path,options,reply});
    return reply.promise;
  };
  h.shelf.resourceLoad(true);
  assert.equal(requests.length,0);
  h.$('instanceSel').value = 'local';
  h.shelf.refreshResourceLoad();
  assert.equal(requests.length,1);
  requests[0].reply.reject(Object.assign(Error('offline'),{status:503}));
  await turn();
  assert.equal(h.shelf.indexLimit(),4);
  h.doc.hidden = true; h.events.visibilitychange();
  h.doc.hidden = false; h.events.visibilitychange();
  assert.equal(requests.length,2);
  requests[1].reply.resolve({instance:'local',active:false});
  await turn();
  assert.equal(h.shelf.indexLimit(),200);
  assert.equal(h.doc.hidden,false);
});

test('resource load coalesces refreshes and cancels on hidden, pagehide, disable and instance changes',async () => {
  const h = harness();
  const {shelf, context, $, doc, events, winEvents} = h;
  const timers = new Map(), requests = [];
  $('instanceSel').value = 'local';
  context.setTimeout = (fn,ms) => { timers.set(fn,ms); return fn; };
  context.clearTimeout = fn => timers.delete(fn);
  context.agentBridgePanels = {localAdmin:()=>true};
  context.api = (path, options) => {
    const reply = deferred();
    requests.push({path,options,reply});
    return reply.promise;
  };
  const signal = detail => winEvents['mimi:resourceload']({detail});

  shelf.resourceLoad(true);
  shelf.refreshResourceLoad();
  shelf.refreshResourceLoad();
  assert.equal(requests.length,1);
  requests[0].reply.resolve({instance:'local',active:true});
  await turn();
  assert.equal(requests.length,2);
  requests[1].reply.resolve({instance:'local',active:false});
  await turn();
  assert.equal(shelf.indexLimit(),200);
  assert.equal(timers.size,0);

  signal({instance:'local',active:true});
  shelf.refreshResourceLoad();
  assert.equal(requests.length,3);
  doc.hidden = true; events.visibilitychange();
  assert.equal(requests[2].options.signal.aborted,true);
  requests[2].reply.resolve({instance:'local',active:true});
  await turn();
  doc.hidden = false; events.visibilitychange();
  assert.equal(requests.length,4);
  requests[3].reply.resolve({instance:'local',active:true});
  await turn();
  assert.equal(shelf.indexLimit(),0);
  assert.equal(timers.size,1);

  winEvents.pagehide();
  assert.equal(timers.size,0);
  winEvents.pageshow();
  assert.equal(requests.length,5);
  requests[4].reply.resolve({instance:'local',active:true});
  await turn();
  assert.equal(timers.size,1);
  const [poll] = timers.keys();
  poll();
  assert.equal(requests.length,6);
  shelf.resourceLoad(false);
  assert.equal(requests[5].options.signal.aborted,true);
  requests[5].reply.resolve({instance:'local',active:true});
  await turn();
  assert.equal(shelf.indexLimit(),200);
  assert.equal(timers.size,0);

  shelf.resourceLoad(true);
  assert.equal(requests.length,7);
  requests[6].reply.resolve({instance:'local',active:true});
  await turn();
  assert.equal(timers.size,1);
  $('instanceSel').value = 'other';
  events.change({target:$('instanceSel')});
  assert.equal(timers.size,0);
  assert.equal(shelf.indexLimit(),200);
  signal({instance:'local',active:true});
  assert.equal(timers.size,0);

  shelf.resourceLoad(true);
  assert.equal(requests.length,8);
  requests[7].reply.resolve({instance:'local',active:true});
  await turn();
  assert.equal(shelf.indexLimit(),4);
  shelf.refreshResourceLoad();
  assert.equal(requests.length,9);
  requests[8].reply.resolve({instance:'other',active:false});
  await turn();
  assert.equal(shelf.indexLimit(),200);
  assert.equal(timers.size,0);
});

test('output changes are distinct from stale pages, failed jobs and resource signals', async () => {
  const h = harness();
  const {winEvents, shelf, $, context} = h;
  let revision = 'one', changes = 0;
  h.get = name => name === 'list' ? {items:[],count:0,output_revision:revision} : undefined;
  winEvents['shelf:outputchange'] = () => changes++;
  $('instanceSel').value = 'local';
  await h.load(true);
  await h.load(true);
  assert.equal(changes,0);
  revision = 'two';
  await h.load(true);
  assert.equal(changes,1);
  winEvents['mimi:performance']({detail:{visible:true, backgroundConcurrency:1}});
  assert.equal(shelf.indexLimit(),4);
  const resource = (instance,active) => winEvents['mimi:resourceload']({detail:{instance,active}});
  context.agentBridgePanels = {localAdmin:()=>true};
  const originalApi = context.api;
  context.api = async () => ({instance:'local',active:false});
  shelf.resourceLoad(true);
  await turn();
  context.api = originalApi;
  resource('other', true);
  resource('local', 'false');
  assert.equal(shelf.indexLimit(),4);
  resource('local',true);
  assert.equal(shelf.indexLimit(),0);
  await h.load(true);
  assert.equal(h.log.reads.at(-1).q.index_batch,'1');
  resource('local',false);
  shelf.resourceLoad(false);
  const task = (active,error=false) => winEvents['mimi:taskstatus']({detail:{active,error}});
  task(true);
  assert.equal(shelf.indexLimit(),0);
  task(false,true);
  task(false);
  assert.equal(changes,1);
  task(true); task(false); task(false);
  assert.equal(changes,2);
  revision = 'three';
  await h.load(true);
  assert.equal(changes,3);
  assert.equal(shelf.indexLimit(),4);
  context.state.sending = true;
  assert.equal(shelf.indexLimit(),0);
  context.state.sending = false;
  winEvents.pagehide();
  assert.equal(shelf.indexLimit(),0);
  winEvents.pageshow();
  assert.equal(shelf.indexLimit(),4);
});

test('releasing a card cancels queued and in-flight preview reads and revokes only owned URLs', async () => {
  const {context} = harness(), grid = context.ShelfGrid;
  const timer = new Map(), requests = [], revoked = [];
  context.setTimeout = fn => { timer.set(fn,fn); return fn; };
  context.clearTimeout = fn => timer.delete(fn);
  context.URL = {createObjectURL:()=>'blob:preview',revokeObjectURL:url=>revoked.push(url)};
  const body = deferred();
  context.fetch = async (url, {signal}) => {
    requests.push({url, signal});
    return {ok:true, blob:()=>body.promise};
  };
  const img = new Element('img');
  grid.image(img,'/thumb');
  assert.equal(grid.reading(),true);
  grid.release(img);
  assert.equal(grid.reading(),false);
  assert.equal(timer.size, 0);
  grid.image(img,'/thumb');
  const loading = [...timer.keys()][0]();
  await turn(); grid.release(img);
  assert.ok(requests[0].signal.aborted);
  body.resolve('stale'); await loading;
  assert.equal(grid.reading(),false);
  assert.equal(img.src,'');
  grid.image(img,'/fresh'); await [...timer.keys()][0]();
  assert.equal(img.src,'blob:preview');
  grid.release(img); grid.image(img,'blob:temporary'); grid.release(img);
  assert.deepEqual(revoked,['blob:preview']);
});

function cardText(node) {
  return [node.textContent || '', ...node.children.map(cardText)].join(' ');
}

test('cards distinguish pending, unrecognized metadata and missing positive independently', async () => {
  const h = harness({items:[
    row('pending.png', {metadata_pending:true, missing_positive:false, auto:{}, manual:{},
      source:'', positive:'', negative:''}),
    row('unknown.png', {metadata_pending:false, missing_positive:true, auto:{}, manual:{},
      source:'', positive:'', negative:''}),
    row('manual.png', {metadata_pending:false, missing_positive:false, auto:{}, manual:{positive:'typed'},
      source:'', positive:'typed', negative:''}),
    row('cleared.png', {metadata_pending:false, missing_positive:true,
      auto:{source:'comfyui',positive:'sky',negative:'noise'},
      manual:{positive:''}, source:'comfyui', positive:'', negative:'noise'}),
    row('recognized.png', {metadata_pending:false, missing_positive:false,
      auto:{source:'comfyui',positive:'sky',negative:'noise'},
      manual:{}, source:'comfyui', positive:'sky', negative:'noise'}),
  ]});
  await h.load(true);
  const text = index => cardText(h.card(index));
  assert.match(text(0), /待解析/);
  assert.doesNotMatch(text(0), /未识别元数据|缺有效正向词/);
  assert.match(text(1), /未识别元数据/);
  assert.match(text(1), /缺有效正向词/);
  assert.match(text(2), /未识别元数据/);
  assert.doesNotMatch(text(2), /缺有效正向词/);
  assert.match(text(3), /缺有效正向词/);
  assert.doesNotMatch(text(3), /未识别元数据/);
  assert.doesNotMatch(text(4), /待解析|未识别元数据|缺有效正向词/);
});

test('closing a parsed pending item requeries the pending view without parsing unrelated rows', async () => {
  const pending = row('pending.png', {metadata_pending:true, missing_positive:false,
    auto:{}, manual:{}, source:'', positive:'', negative:''});
  const other = row('other.png', {metadata_pending:true, missing_positive:false,
    auto:{}, manual:{}, source:'', positive:'', negative:''});
  const h = harness({items:[pending, other]}), {$,log} = h;
  let parsed = false;
  h.get = (name, q) => {
    if (name === 'list') {
      assert.equal(q.missing, 'pending');
      const items = parsed ? [other] : [pending, other];
      return {items, count:items.length, pending:items.length, annotations:false, snapshot:'s1'};
    }
    if (name === 'detail') {
      parsed = true;
      return {...pending, metadata_pending:false, missing_positive:false,
        auto:{source:'comfyui',positive:'orchard',negative:''},
        manual:{}, source:'comfyui', positive:'orchard', negative:''};
    }
  };
  $('shelfMissing').value = 'pending';
  await h.load(true);
  assert.equal(log.reads.filter(read => read.name === 'list').length, 1);
  await h.frame(0).click();
  assert.equal(log.reads.filter(read => read.name === 'detail').length, 1);
  const listsBeforeClose = log.reads.filter(read => read.name === 'list').length;
  $('shelfClose').click();
  for (let i = 0; i < 8 && log.reads.filter(read => read.name === 'list').length === listsBeforeClose; i++) await turn();
  const lists = log.reads.filter(read => read.name === 'list');
  assert.equal(lists.length, 2);
  assert.deepEqual([lists[1].q.missing, lists[1].q.index_batch, lists[1].q.snapshot],
    ['pending', '0', 's1']);
  assert.equal(log.reads.filter(read => read.name === 'detail').length, 1);
  assert.equal(h.$('gal').children.length, 1);
  assert.match(cardText(h.card(0)), /待解析/);
});

test('comparison sends full refs and renders an explicit empty prompt difference', async () => {
  const h = harness({items:[
    row('a.png', {manual:{positive:''}, positive:''}),
    row('b.png', {manual:{positive:'harbour'}, positive:'harbour'}),
  ]}), {$,log} = h;
  await h.load(true);
  $('shelfSelectMode').click();
  h.frame(0).click();
  h.frame(1).click();
  $('shelfCompare').click();
  h.post = (name, body) => {
    assert.equal(name, 'diff');
    assert.deepEqual(plain(body), {
      a:{scope:'A', relative:'a.png', version:'v-1'},
      b:{scope:'A', relative:'b.png', version:'v-1'},
    });
    return {changed:1, fields:[
      {key:'positive', label:'正向提示词', a:'', b:'harbour', changed:true},
      {key:'negative', label:'反向提示词', a:'noise', b:'noise', changed:false},
    ]};
  };
  $('shelfDiffToggle').click();
  for (let i = 0; i < 5 && !cardText($('shelfCompareDiff')).includes('正向提示词'); i++) await turn();
  const content = cardText($('shelfCompareDiff'));
  assert.match(content, /参数差异 · 1 项不同/);
  assert.match(content, /正向提示词/);
  assert.match(content, /—/);
  assert.match(content, /harbour/);
  assert.doesNotMatch(content, /反向提示词/);
});

test('comparison distinguishes no parsed fields from identical parsed fields', async () => {
  const h = harness({items:[row('plain-a.png'), row('plain-b.png')]}), {$, log} = h;
  await h.load(true);
  const requests = [];
  const replies = [
    {changed:0, fields:[], identical:true, a:{parsed:true}, b:{parsed:true}},
    {changed:0, fields:[
      {key:'workflow_name', label:'工作流', a:'moss', b:'moss', changed:false},
      {key:'settings.steps', label:'设置 · steps', a:'20', b:'20', changed:false},
    ], identical:true, a:{parsed:true}, b:{parsed:true}},
  ];
  h.post = (name, body) => {
    assert.equal(name, 'diff');
    requests.push(plain(body));
    return replies.shift();
  };
  const diff = $('shelfCompareDiff'), toggle = $('shelfDiffToggle');
  h.shelf.compareImages([row('plain-a.png'), row('plain-b.png')]);
  assert.equal(toggle.hidden, false);
  toggle.click();
  for (let i = 0; i < 5 && !cardText(diff).includes('两张图都没有可比较'); i++) await turn();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    a:{scope:'A', relative:'plain-a.png', version:'v-1'},
    b:{scope:'A', relative:'plain-b.png', version:'v-1'},
  });
  assert.equal(diff.hidden, false);
  assert.equal(diff.children.length, 1);
  assert.equal(diff.children[0].classList.contains('hint'), true);
  assert.equal(diff.children[0].textContent, '两张图都没有可比较的生成参数。');
  assert.equal(diff.querySelectorAll('table').length, 0);

  h.shelf.close();
  h.shelf.compareImages([row('same-a.png'), row('same-b.png')]);
  toggle.click();
  for (let i = 0; i < 5 && !cardText(diff).includes('已解析字段没有差异'); i++) await turn();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], {
    a:{scope:'A', relative:'same-a.png', version:'v-1'},
    b:{scope:'A', relative:'same-b.png', version:'v-1'},
  });
  assert.match(cardText(diff), /参数差异 · 0 项不同/);
  assert.match(cardText(diff), /已解析字段没有差异/);
  assert.doesNotMatch(cardText(diff), /两张图都没有可比较/);
  assert.equal(diff.querySelectorAll('table').length, 1);
  const showAll = diff.querySelectorAll('button')[0];
  assert.equal(showAll.textContent, '仅看差异');
  showAll.click();
  assert.equal(showAll.textContent, '显示全部');
  assert.match(cardText(diff), /工作流 moss moss/);
  assert.match(cardText(diff), /设置 · steps 20 20/);
  assert.deepEqual(log.writes.map(write => write.name), ['diff', 'diff'],
    'comparison sends only read-only diff requests, without batch writes');
});

test('batch prompt preview keeps each item first line and shows field values with keep, override and clear', async () => {
  const h = harness({items:[
    row('a.png', {manual:{positive:'saved'}, manual_fields:['positive'],
      auto:{source:'comfyui',positive:'auto',negative:'noise'},
      positive:'saved', negative:'noise'}),
    row('b.png', {metadata_pending:true, missing_positive:false, manual_fields:[],
      auto:{}, manual:{}, source:'', positive:'', negative:''}),
  ]}), {$,log} = h;
  await h.load(true);
  $('shelfSelectMode').click();
  $('shelfSelectAll').click();
  const ui = await openPrompts(h);
  const rows = ui.dialog.querySelectorAll('li');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].textContent, 'Output / a.png');
  assert.equal(rows[1].textContent, 'Output / b.png');
  assert.ok(rows.every(row => row.children.length === 2 &&
    row.children.every(child => child.tagName === 'DIV')));
  assert.match(rows[0].children[0].textContent, /saved/);
  assert.match(rows[0].children[0].textContent, /保留/);
  assert.match(rows[0].children[1].textContent, /noise/);
  assert.match(rows[0].children[1].textContent, /保留/);
  assert.match(rows[1].children[0].textContent, /待解析/);
  assert.match(rows[1].children[0].textContent, /保留/);
  assert.ok(ui.apply.disabled && ui.fields.every(field => field.disabled));

  ui.checks[0].toggle(true);
  ui.fields[0].value = 'override';
  ui.fields[0].oninput();
  assert.match(rows[0].children[0].textContent, /覆盖为 override/);
  assert.match(rows[1].children[0].textContent, /覆盖为 override/);
  assert.match(rows[0].children[1].textContent, /保留/);

  ui.checks[1].toggle(true);
  assert.match(rows[0].children[1].textContent, /清空/);
  assert.match(ui.apply.textContent, /清空负向词/);
  ui.checks[0].toggle(false);
  assert.match(rows[0].children[0].textContent, /saved/);
  assert.match(rows[0].children[0].textContent, /保留/);
  assert.doesNotMatch(rows[0].children[0].textContent, /覆盖为 override/);
  assert.match(rows[0].children[1].textContent, /清空/);

  await ui.submit();
  assert.deepEqual(log.writes[0], {name:'batch', action:'prompts',
    items:[{scope:'A',relative:'a.png',version:'v-1'},{scope:'A',relative:'b.png',version:'v-1'}],
    negative:''});
  assert.ok(!('positive' in log.writes[0]));
  assert.doesNotMatch(src('shelf-prompts.js'), /\binnerHTML\b/);
});

test('failed prompt retry prefills submitted fields unchecked and can resend negative-only intent', async () => {
  const h = harness({items:[row('a.png'),row('b.png'),row('c.png'),row('d.png')]}), {$,log} = h;
  await h.load(true);
  $('shelfSelectMode').click();
  $('shelfSelectAll').click();
  const first = await openPrompts(h);
  first.checks[0].toggle(true);
  first.fields[0].value = 'evening';
  first.fields[0].oninput();
  first.checks[1].toggle(true);
  h.post = () => ({
    success:1, failed:3,
    results:[{ok:true},{ok:false,error:'版本已变化'},{ok:false,error:'来源已移除'},{ok:false,error:'文件缺失'}],
  });
  await first.submit();
  assert.deepEqual(log.writes[0], {name:'batch', action:'prompts',
    items:h.items.map(({scope,relative,version}) => ({scope,relative,version})),
    positive:'evening', negative:''});

  const retry = await openPrompts(h);
  const lines = retry.dialog.querySelectorAll('li');
  assert.equal(lines.length, 3);
  assert.match(lines[0].textContent, /^Output \/ b\.png · 版本已变化$/);
  assert.match(lines[1].textContent, /^Output \/ c\.png · 来源已移除$/);
  assert.match(lines[2].textContent, /^Output \/ d\.png · 文件缺失$/);
  assert.ok(retry.checks.every(check => !check.checked));
  assert.ok(retry.fields.every(field => field.disabled));
  assert.deepEqual(retry.fields.map(field => field.value), ['evening','']);
  assert.ok(retry.apply.disabled);
  assert.match(lines[0].children[0].textContent, /保留/);
  assert.match(lines[0].children[1].textContent, /保留/);
  retry.checks[0].toggle(true);
  assert.match(lines[0].children[0].textContent, /覆盖为 evening/);
  retry.checks[0].toggle(false);

  retry.checks[1].toggle(true);
  h.post = () => ({success:3, failed:0, results:[{ok:true},{ok:true},{ok:true}]});
  await retry.submit();
  assert.deepEqual(log.writes[1], {name:'batch', action:'prompts',
    items:log.writes[0].items.slice(1), negative:''});
  assert.ok(!('positive' in log.writes[1]));
  assert.equal($('shelfSelectedCount').textContent, '已选 0 / 100');
});

test('failed prompt retry input is isolated when the selected set changes', async () => {
  const h = harness({items:[row('a.png'),row('b.png'),row('c.png')]}), {$,log} = h;
  await h.load(true);
  $('shelfSelectMode').click();
  $('shelfSelectAll').click();
  const first = await openPrompts(h);
  first.checks[0].toggle(true);
  first.fields[0].value = 'evening';
  first.fields[0].oninput();
  h.post = () => ({success:1, failed:2,
    results:[{ok:true},{ok:false,error:'文件缺失'},{ok:false,error:'文件缺失'}]});
  await first.submit();
  assert.match($('shelfSelectedCount').textContent, /2 \/ 100/);
  h.frame(0).click();
  assert.match($('shelfSelectedCount').textContent, /3 \/ 100/);
  const changed = await openPrompts(h);
  assert.deepEqual(changed.fields.map(field => field.value), ['','']);
  assert.ok(changed.checks.every(check => !check.checked));
  assert.ok(changed.apply.disabled);
  changed.cancel.click();
  await changed.done;
  assert.equal(log.writes.length, 1);
});

test('prompt batch handles the 100 item cap, rejects non-string refs and retries only partial failures', async () => {
  const valid = Array.from({length:101}, (_, i) => row(`item-${String(i).padStart(3, '0')}.png`));
  const invalid = [
    row('numeric-version.png', {version:1}),
    row('numeric-scope.png', {scope:7}),
    row('numeric-relative.png', {relative:9}),
  ];
  const h = harness({items:[...invalid, ...valid]}), {$,log} = h;
  await h.load(true);
  $('shelfSource').value = '*';
  await h.load(true);
  $('shelfSelectMode').click();
  $('shelfSelectAll').click();
  assert.equal($('shelfSelectedCount').textContent, '已选 100 / 100');
  const first = await openPrompts(h);
  const preview = first.dialog.querySelectorAll('li');
  assert.equal(preview.length, 100);
  const previewText = cardText(first.dialog);
  assert.doesNotMatch(previewText, /numeric-(?:version|scope|relative)\.png/);
  assert.match(preview[0].textContent, /item-000\.png$/);
  assert.match(preview[99].textContent, /item-099\.png$/);
  assert.ok(preview.every(row => row.children.length === 2));
  first.checks[0].toggle(true);
  first.fields[0].value = 'night';
  first.fields[0].oninput();
  h.post = (name, body) => {
    assert.equal(name, 'batch');
    assert.equal(body.items.length, 100);
    assert.ok(body.items.every(item => typeof item.scope === 'string' &&
      typeof item.relative === 'string' && typeof item.version === 'string'));
    return {success:95, failed:5, results:body.items.map((_, i) =>
      i < 95 ? {ok:true} : {ok:false,error:'文件缺失'})};
  };
  await first.submit();
  assert.equal(log.writes[0].items.length, 100);
  assert.match($('shelfSelectedCount').textContent, /5 \/ 100/);

  const retry = await openPrompts(h);
  const failed = retry.dialog.querySelectorAll('li');
  assert.equal(failed.length, 5);
  assert.deepEqual(failed.map(line => line.textContent), [
    'Output / item-095.png · 文件缺失',
    'Output / item-096.png · 文件缺失',
    'Output / item-097.png · 文件缺失',
    'Output / item-098.png · 文件缺失',
    'Output / item-099.png · 文件缺失',
  ]);
  assert.equal(retry.fields[0].value, 'night');
  assert.ok(retry.checks.every(check => !check.checked));
  assert.ok(retry.apply.disabled);
  retry.cancel.click();
  await retry.done;
});

function classNodes(root, name) {
  const found = [];
  const visit = node => {
    if (node.classList?.contains(name)) found.push(node);
    for (const child of node.children || []) visit(child);
  };
  visit(root);
  return found;
}
function stackCards(h) {
  return h.$('gal').children.filter(node => node.classList.contains('ms-card'));
}
function stackTitles(h) {
  return stackCards(h).map(card => card.children[2].children[0].textContent);
}
function stackCard(h, title) {
  return stackCards(h).find(card => card.children[2].children[0].textContent === title);
}
function stackToggle(card) {
  return classNodes(card, 'ms-stack-toggle')[0];
}

test('stack switch loads on demand, reuses the snapshot, persists per instance and restores flat rows', async () => {
  const items = [
    row('a1.png', {batch_id:'batch-one'}),
    row('a2.png', {batch_id:'batch-one'}),
    row('solo.png', {batch_id:'batch-solo'}),
    row('free.png'),
    row('clip.mp4', {batch_id:'batch-one', kind:'video'}),
  ];
  const h = harness({items}), {$,log} = h;
  $('instanceSel').value = 'local';
  $('shelfSource').value = '*';
  h.get = (name, q) => name === 'list'
    ? {items:h.items, count:9, more:false, snapshot:'snap-1', annotations:true, pending:0}
    : undefined;
  let imports = 0;
  const loadStacks = h.context.loadStacks;
  h.context.loadStacks = async () => { imports++; return loadStacks(); };
  await h.load(true);
  let lists = log.reads.filter(read => read.name === 'list');
  assert.equal(lists.length, 1);
  assert.ok(!('stacks' in lists[0].q));
  assert.equal(imports, 0);
  assert.equal($('shelfStacks').ariaPressed, 'false');
  assert.deepEqual(stackTitles(h), items.map(item => item.name));
  assert.equal(classNodes($('gal'), 'ms-stack-toggle').length, 0);
  assert.match(src('media-shelf.js'), /import\('\/static\/shelf-stacks\.js'\)/);
  assert.doesNotMatch(html, /<script[^>]+shelf-stacks\.js/);

  await $('shelfStacks').click();
  lists = log.reads.filter(read => read.name === 'list');
  assert.equal(lists.length, 2);
  assert.equal(lists[1].q.stacks, '1');
  assert.equal(lists[1].q.snapshot, 'snap-1');
  assert.equal(lists[1].q.index_batch, '0');
  assert.equal(imports, 1);
  assert.equal(h.storage.get('mimi.gallery.stacks.v1.local'), '1');
  assert.equal($('shelfStacks').ariaPressed, 'true');
  assert.deepEqual(stackTitles(h), ['a1.png','solo.png','free.png','clip.mp4']);
  assert.equal(classNodes($('gal'), 'ms-stack-toggle').length, 1);
  assert.equal(stackToggle(stackCard(h, 'a1.png')).getAttribute('aria-expanded'), 'false');
  assert.equal($('galMeta').textContent, '作品  5 / 9 · 1 组');

  $('instanceSel').value = 'other';
  await h.load(true);
  lists = log.reads.filter(read => read.name === 'list');
  assert.ok(!('stacks' in lists.at(-1).q));
  assert.equal($('shelfStacks').ariaPressed, 'false');
  assert.deepEqual(stackTitles(h), items.map(item => item.name));
  assert.equal(classNodes($('gal'), 'ms-stack-toggle').length, 0);
  assert.equal(h.storage.get('mimi.gallery.stacks.v1.local'), '1');

  $('instanceSel').value = 'local';
  await h.load(true);
  lists = log.reads.filter(read => read.name === 'list');
  assert.equal(lists.at(-1).q.stacks, '1');
  assert.equal(imports, 2);
  assert.deepEqual(stackTitles(h), ['a1.png','solo.png','free.png','clip.mp4']);

  const reads = log.reads.length;
  await $('shelfStacks').click();
  assert.equal(log.reads.length, reads);
  assert.equal(h.storage.get('mimi.gallery.stacks.v1.local'), '0');
  assert.equal($('shelfStacks').ariaPressed, 'false');
  assert.deepEqual(stackTitles(h), items.map(item => item.name));
  assert.equal(classNodes($('gal'), 'ms-stack-toggle').length, 0);
  assert.equal($('galMeta').textContent, '作品  5 / 9');
});

test('stacked covers isolate detail, selection and favorite while scope and kind remain separate', async () => {
  const items = [
    row('a1.png', {batch_id:'one'}),
    row('x1.png', {scope:'B', batch_id:'one'}),
    row('b1.png', {batch_id:'two'}),
    row('a2.png', {batch_id:'one'}),
    row('x2.png', {scope:'B', batch_id:'one'}),
    row('b2.png', {batch_id:'two'}),
    row('a3.png', {batch_id:'one'}),
    row('a4.png', {batch_id:'one'}),
    row('solo.png', {batch_id:'solo'}),
    row('clip.mp4', {kind:'video', batch_id:'one'}),
    row('free.png'),
  ];
  const h = harness({items}), {$,log} = h;
  $('instanceSel').value = 'local';
  $('shelfSource').value = '*';
  h.get = (name, q) => name === 'list'
    ? {items:h.items, count:11, more:false, snapshot:'snap-2', annotations:true, pending:0}
    : undefined;
  await h.load(true);
  await $('shelfStacks').click();
  assert.deepEqual(stackTitles(h), ['a1.png','x1.png','b1.png','solo.png','clip.mp4','free.png']);
  assert.equal($('galMeta').textContent, '作品  11 / 11 · 3 组');
  assert.equal(stackToggle(stackCard(h, 'a1.png')).textContent, '展开 · 4 张');
  assert.equal(stackToggle(stackCard(h, 'x1.png')).textContent, '展开 · 2 张');
  assert.equal(stackToggle(stackCard(h, 'b1.png')).textContent, '展开 · 2 张');
  assert.equal(stackToggle(stackCard(h, 'clip.mp4')), undefined);
  assert.equal(stackToggle(stackCard(h, 'solo.png')), undefined);
  assert.equal(stackToggle(stackCard(h, 'free.png')), undefined);

  await h.frame(0).click();
  assert.equal(log.details.at(-1).relative, 'a1.png');
  assert.equal($('shelfPosition').textContent, '1 / 6');
  assert.equal(log.reads.filter(read => read.name === 'detail').length, 1);
  $('shelfClose').click();

  const star = classNodes(stackCard(h, 'a1.png'), 'ms-star')[0];
  await star.click();
  assert.deepEqual(plain(log.writes.at(-1)), {name:'batch', action:'favorite',
    items:[{scope:'A',relative:'a1.png',version:'v-1'}], enabled:true});
  assert.equal(classNodes(stackCard(h, 'a1.png'), 'ms-star')[0].textContent, '★');

  $('shelfSelectMode').click();
  h.frame(0).click();
  assert.equal($('shelfSelectedCount').textContent, '已选 1 / 100');
  assert.equal(stackCard(h, 'a1.png').children[1].checked, true);
  assert.equal(stackToggle(stackCard(h, 'a1.png')).textContent, '展开 · 4 张 · 已选 1');

  await stackToggle(stackCard(h, 'a1.png')).click();
  assert.deepEqual(stackTitles(h), ['a1.png','a2.png','a3.png','a4.png',
    'x1.png','b1.png','solo.png','clip.mp4','free.png']);
  assert.equal(stackToggle(stackCard(h, 'a1.png')).getAttribute('aria-expanded'), 'true');
  assert.equal(stackToggle(stackCard(h, 'a1.png')).textContent, '收起 · 4 张');
  assert.equal(stackCard(h, 'a1.png').children[1].checked, true);
  assert.equal(stackCard(h, 'a2.png').children[1].checked, false);
  assert.deepEqual(JSON.parse(h.storage.get('mimi.gallery.expanded.v1.local')),
    [JSON.stringify(['A','one'])]);

  stackCard(h, 'a2.png').children[0].click();
  assert.equal($('shelfSelectedCount').textContent, '已选 2 / 100');
  await stackToggle(stackCard(h, 'a1.png')).click();
  assert.deepEqual(stackTitles(h), ['a1.png','x1.png','b1.png','solo.png','clip.mp4','free.png']);
  assert.equal($('shelfSelectedCount').textContent, '已选 2 / 100');
  assert.equal(stackToggle(stackCard(h, 'a1.png')).textContent, '展开 · 4 张 · 已选 2');
  assert.equal(stackCard(h, 'a1.png').children[1].checked, true);

  $('shelfClearSelection').click();
  assert.equal(stackToggle(stackCard(h, 'a1.png')).textContent, '展开 · 4 张');
  $('shelfSelectAll').click();
  assert.equal($('shelfSelectedCount').textContent, '已选 6 / 100');
  assert.ok(stackCards(h).every(card => card.children[1].checked));
  await stackToggle(stackCard(h, 'a1.png')).click();
  assert.equal(stackCard(h, 'a1.png').children[1].checked, true);
  for (const title of ['a2.png','a3.png','a4.png']) {
    assert.equal(stackCard(h, title).children[1].checked, false);
  }
  assert.equal($('shelfSelectedCount').textContent, '已选 6 / 100');
  await stackToggle(stackCard(h, 'x1.png')).click();
  assert.equal(stackCard(h, 'x2.png').children[1].checked, false);
  assert.equal($('shelfSelectedCount').textContent, '已选 6 / 100');
  await stackToggle(stackCard(h, 'b1.png')).click();
  assert.equal(stackCard(h, 'b2.png').children[1].checked, false);
  assert.equal(stackCard(h, 'a1.png').children[1].checked, true);
  assert.equal($('shelfSelectedCount').textContent, '已选 6 / 100');
});

test('stack paging counts original works and expanded groups reopen per instance', async () => {
  const items = [
    row('a1.png', {batch_id:'one'}),
    row('a2.png', {batch_id:'one'}),
    row('solo.png'),
  ];
  const late = row('a3.png', {batch_id:'one'});
  const h = harness({items}), {$,log} = h;
  $('instanceSel').value = 'local';
  $('shelfSource').value = '*';
  h.get = (name, q) => {
    if (name !== 'list') return undefined;
    return q.offset === '3'
      ? {items:[late], count:4, more:false, snapshot:'snap-3', annotations:true, pending:0}
      : {items:h.items, count:4, more:true, snapshot:'snap-3', annotations:true, pending:0};
  };
  await h.load(true);
  await $('shelfStacks').click();
  assert.equal($('galMeta').textContent, '作品  3 / 4 · 1 组');
  await stackToggle(stackCard(h, 'a1.png')).click();
  assert.deepEqual(stackTitles(h), ['a1.png','a2.png','solo.png']);

  await h.load(false);
  const more = log.reads.filter(read => read.name === 'list').at(-1).q;
  assert.equal(more.offset, '3');
  assert.equal(more.snapshot, 'snap-3');
  assert.equal(more.stacks, '1');
  assert.deepEqual(stackTitles(h), ['a1.png','a2.png','a3.png','solo.png']);
  assert.equal($('galMeta').textContent, '作品  4 / 4 · 1 组');
  assert.equal(stackToggle(stackCard(h, 'a1.png')).textContent, '收起 · 3 张');

  const reopened = harness({items});
  reopened.$('instanceSel').value = 'local';
  reopened.$('shelfSource').value = '*';
  for (const [key, value] of h.storage) reopened.storage.set(key, value);
  reopened.get = (name, q) => {
    if (name !== 'list') return undefined;
    const list = q.offset === '3' ? [late] : reopened.items;
    return {items:list, count:4, more:q.offset !== '3', snapshot:'snap-3',
      annotations:true, pending:0};
  };
  await reopened.load(true);
  assert.equal(reopened.log.reads.filter(read => read.name === 'list').at(-1).q.stacks, '1');
  assert.deepEqual(stackTitles(reopened), ['a1.png','a2.png','solo.png']);
  await reopened.load(false);
  assert.deepEqual(stackTitles(reopened), ['a1.png','a2.png','a3.png','solo.png']);
  assert.equal(stackToggle(stackCard(reopened, 'a1.png')).getAttribute('aria-expanded'), 'true');

  reopened.$('instanceSel').value = 'other';
  await reopened.load(true);
  assert.ok(!('stacks' in reopened.log.reads.filter(read => read.name === 'list').at(-1).q));
  assert.deepEqual(stackTitles(reopened), ['a1.png','a2.png','solo.png']);
  assert.equal(classNodes(reopened.$('gal'), 'ms-stack-toggle').length, 0);
  assert.equal(reopened.$('shelfStacks').ariaPressed, 'false');

  reopened.$('instanceSel').value = 'local';
  await reopened.load(true);
  assert.deepEqual(stackTitles(reopened), ['a1.png','a2.png','solo.png']);
  await reopened.load(false);
  assert.deepEqual(stackTitles(reopened), ['a1.png','a2.png','a3.png','solo.png']);
  const reads = reopened.log.reads.length;
  await reopened.$('shelfStacks').click();
  assert.equal(reopened.log.reads.length, reads);
  assert.deepEqual(stackTitles(reopened), ['a1.png','a2.png','solo.png','a3.png']);
  assert.equal(classNodes(reopened.$('gal'), 'ms-stack-toggle').length, 0);
  assert.equal(reopened.storage.get('mimi.gallery.stacks.v1.local'), '0');
});

test('stack import failures retry, server warnings surface and disabled storage stays page-local', async () => {
  const items = [row('a1.png', {batch_id:'one'}), row('a2.png', {batch_id:'one'})];
  const h = harness({items}), {$,log} = h;
  $('instanceSel').value = 'local';
  $('shelfSource').value = '*';
  let warning = '';
  h.get = (name, q) => name === 'list'
    ? {items:h.items, count:2, more:false, snapshot:'snap-f', annotations:true, pending:0,
        ...(q.stacks && warning ? {stack_warning:warning} : {})}
    : undefined;
  await h.load(true);
  const loadStacks = h.context.loadStacks;
  h.context.loadStacks = async () => {throw Error('offline');};
  await $('shelfStacks').click();
  assert.equal(log.reads.filter(read => read.name === 'list').length, 1);
  assert.equal($('shelfStacks').ariaPressed, 'false');
  assert.match($('shelfNotice').textContent, /同批堆叠加载失败.*offline/);
  assert.equal(h.storage.get('mimi.gallery.stacks.v1.local'), undefined);

  h.context.loadStacks = loadStacks;
  await $('shelfStacks').click();
  assert.equal(log.reads.filter(read => read.name === 'list').at(-1).q.stacks, '1');
  assert.equal($('shelfStacks').ariaPressed, 'true');
  assert.equal(classNodes($('gal'), 'ms-stack-toggle').length, 1);
  warning = '批次账本暂不可用，本页图片单独显示。';
  await h.load(true);
  assert.equal($('shelfNotice').textContent, warning);

  const denied = harness({items});
  denied.$('instanceSel').value = 'local';
  denied.$('shelfSource').value = '*';
  denied.get = (name, q) => name === 'list'
    ? {items:denied.items, count:2, more:false, snapshot:'snap-d', annotations:true, pending:0}
    : undefined;
  denied.context.localStorage.getItem = () => {throw Error('denied');};
  denied.context.localStorage.setItem = () => {throw Error('denied');};
  await denied.load(true);
  await denied.$('shelfStacks').click();
  assert.equal(denied.$('shelfStacks').ariaPressed, 'true');
  assert.match(denied.$('shelfNotice').textContent, /堆叠设置仅在本页生效/);
  assert.equal(classNodes(denied.$('gal'), 'ms-stack-toggle').length, 1);
  await stackToggle(stackCard(denied, 'a1.png')).click();
  assert.match(denied.$('shelfNotice').textContent, /展开状态仅在本页生效/);
  assert.deepEqual(stackTitles(denied), ['a1.png','a2.png']);
  assert.equal(stackToggle(stackCard(denied, 'a1.png')).getAttribute('aria-expanded'), 'true');
});

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) return;
    await turn();
  }
  assert.fail('Timed out waiting for ' + label);
}

function controlledStream(signal) {
  const encoder = new TextEncoder();
  const chunks = [];
  let waiter = null, closed = false, cancelled = false;
  const abort = () => {
    closed = true;
    chunks.length = 0;
    if (!waiter) return;
    const pending = waiter;
    waiter = null;
    const error = Error('aborted');
    error.name = 'AbortError';
    pending.reject(error);
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, {once:true});
  const reader = {
    read() {
      if (chunks.length) return Promise.resolve(chunks.shift());
      if (closed) return Promise.resolve({done:true, value:undefined});
      return new Promise((resolve, reject) => { waiter = {resolve, reject}; });
    },
    cancel() { closed = true; cancelled = true; return Promise.resolve(); },
  };
  function push(data) {
    if (closed) return;
    const value = encoder.encode((typeof data === 'string' ? data : JSON.stringify(data)) + '\n');
    if (waiter) {
      const pending = waiter;
      waiter = null;
      pending.resolve({done:false, value});
    } else chunks.push({done:false, value});
  }
  function close() {
    closed = true;
    if (!waiter) return;
    const pending = waiter;
    waiter = null;
    pending.resolve({done:true, value:undefined});
  }
  return {response:{ok:true, status:200, body:{getReader:() => reader}},
    push, close, get cancelled() { return cancelled; }};
}

function streamPage(items, patch = {}) {
  return {ok:true, data:{page:{items, count:items.length, offset:0, more:false, pending:0,
    annotations:true, snapshot:'snap-stream', folders:[], folder_media_count:0, ...patch}}};
}

function streamItemPatch(patch = {}) {
  return {url:'', thumb:'', ...patch};
}

function streamRow(name, patch = {}) {
  return row(name, streamItemPatch(patch));
}

function cardFigures(h) {
  return h.$('gal').children.filter(node => node.tagName === 'FIGURE');
}

function cardTitles(h) {
  return cardFigures(h).map(card => card.children[2].children[0].textContent);
}

function findCard(h, title) {
  return cardFigures(h).find(card => card.children[2].children[0].textContent === title);
}

test('recent stream shows an interactive newest block before final sorting and retains live cards', async () => {
  const finalItems = [
    row('a.png', streamItemPatch({mtime:44})),
    row('b.png', streamItemPatch({mtime:43})),
    row('c.png', streamItemPatch({mtime:42})),
  ];
  const h = harness({items:finalItems}), {$,log} = h;
  $('instanceSel').value = 'local'; $('shelfSource').value = 'A';
  h.get = (name, q) => {
    if (name === 'sources') return {items:h.sources, recent_stream:1, instance:'local'};
    if (name === 'detail') return finalItems.find(item => item.relative === q.relative);
    if (name === 'list') return {items:[row('old.png', streamItemPatch({mtime:40}))], count:4,
      offset:3, more:false, pending:0, annotations:true, snapshot:'snap-stream',
      folders:[], folder_media_count:0};
  };
  const requests = [];
  h.fetch = async (url, options) => {
    const response = controlledStream(options.signal);
    requests.push({url, options, body:JSON.parse(options.body), response});
    return response.response;
  };
  const first = h.load(true);
  await waitFor(() => requests.length === 1, 'recent request');
  assert.equal(requests[0].url, '/api/gallery/recent');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.cache, 'no-store');
  assert.deepEqual(requests[0].body,
    {scope:'A', kind:'', instance:'local', offset:'0', limit:'48', index_batch:'64'});

  const earlyB = row('b.png', streamItemPatch({mtime:43}));
  const earlyA = row('a.png', streamItemPatch({mtime:44}));
  requests[0].response.push({ok:true, data:{items:[earlyB, earlyA], annotations:true, medium:'ssd'}});
  await waitFor(() => cardTitles(h).length === 2, 'first chunk');
  assert.deepEqual(cardTitles(h), ['b.png', 'a.png']);
  assert.equal($('galMeta').textContent, '作品  2 / 正在更新…');
  assert.equal($('shelfEmpty').hidden, true);

  const liveB = findCard(h, 'b.png');
  liveB.children[0].click();
  await waitFor(() => $('shelfLightbox').open && $('shelfDetailName').textContent === 'b.png',
    'early detail open');
  $('shelfClose').click();

  const star = liveB.children[2].children[1].children.find(node => node.classList.contains('ms-star'));
  assert.ok(star);
  star.click();
  await waitFor(() => log.writes.some(write => write.name === 'batch' && write.action === 'favorite') &&
    star.textContent === '★', 'favorite while streaming');
  assert.equal(star.textContent, '★');

  $('shelfSelectMode').click();
  liveB.children[0].click();
  assert.equal(liveB.children[1].checked, true);
  assert.equal($('shelfSelectedCount').textContent, '已选 1 / 100');

  requests[0].response.push({ok:true, data:{items:[row('c.png', streamItemPatch({mtime:42}))],
    annotations:true, medium:'ssd'}});
  await waitFor(() => cardTitles(h).length === 3, 'second chunk');
  assert.deepEqual(cardTitles(h), ['b.png', 'a.png', 'c.png']);
  assert.equal($('galMeta').textContent, '作品  3 / 正在更新…');
  requests[0].response.push(streamPage(finalItems, {count:4, more:true, offset:0}));
  requests[0].response.close();
  await first;

  assert.deepEqual(cardTitles(h), ['a.png', 'b.png', 'c.png']);
  assert.ok($('gal').children.includes(liveB), 'reconcile retains the mounted card node');
  assert.equal(findCard(h, 'b.png'), liveB);
  assert.equal(liveB.children[1].checked, true);
  assert.equal(liveB.children[2].children[1].children
    .find(node => node.classList.contains('ms-star')).textContent, '★');
  assert.equal($('shelfSelectedCount').textContent, '已选 1 / 100');
  assert.equal($('galMeta').textContent, '作品  3 / 4');

  await h.load(false);
  const continuation = log.reads.filter(read => read['name'] === 'list').at(-1);
  assert.equal(continuation.q.snapshot, 'snap-stream');
  assert.equal(continuation.q.offset, '3');
  assert.deepEqual(cardTitles(h), ['a.png', 'b.png', 'c.png', 'old.png']);
  assert.equal(requests.length, 1, 'continuation uses the established snapshot list route');
  assert.equal($('galMeta').textContent, '作品  4 / 4');
});

test('recent stream cancels stale chunks, reports terminal failures, and reopens cleanly', async () => {
  const needle = row('needle.png', streamItemPatch()), fresh = row('fresh.png', streamItemPatch());
  const h = harness({items:[needle, fresh]}), {$} = h;
  $('instanceSel').value = 'local'; $('shelfSource').value = 'A';
  h.get = (name, q) => {
    if (name === 'sources') return {items:h.sources, recent_stream:1, instance:'local'};
    if (name === 'detail') return [needle, fresh].find(item => item.relative === q.relative);
    if (name === 'list') return {items:[needle], count:1, offset:0, more:false, pending:0,
      annotations:true, snapshot:'filtered-snap', folders:[], folder_media_count:0};
  };
  const requests = [];
  h.fetch = async (url, options) => {
    const response = controlledStream(options.signal);
    requests.push({url, options, body:JSON.parse(options.body), response});
    return response.response;
  };

  const initial = h.load(true);
  await waitFor(() => requests.length === 1, 'initial recent request');
  requests[0].response.push({ok:true, data:{items:[streamRow('stale.png')], annotations:true, medium:'ssd'}});
  await waitFor(() => cardTitles(h).includes('stale.png'), 'stale hint visible before cancel');

  $('galQuery').value = 'needle';
  const filtered = h.load(true);
  await filtered;
  await initial;
  assert.equal(requests[0].options.signal.aborted, true);
  assert.deepEqual(cardTitles(h), ['needle.png']);
  requests[0].response.push({ok:true, data:{items:[streamRow('late.png')], annotations:true, medium:'ssd'}});
  await turn(); await turn();
  assert.deepEqual(cardTitles(h), ['needle.png']);

  $('galQuery').value = '';
  const failed = h.load(true);
  await waitFor(() => requests.length === 2, 'reopened stream');
  requests[1].response.push({ok:false, error:{code:'gallery_io', message:'目录暂不可用'}});
  requests[1].response.close();
  await failed;
  assert.deepEqual(cardTitles(h), []);
  assert.equal($('shelfEmpty').hidden, false);
  assert.match($('shelfNotice').textContent, /目录暂不可用/);

  const retry = h.load(true);
  await waitFor(() => requests.length === 3, 'retry stream');
  requests[2].response.push({ok:true, data:{items:[fresh], annotations:true, medium:'hdd'}});
  await waitFor(() => cardTitles(h).includes('fresh.png'), 'retry chunk');
  requests[2].response.push(streamPage([fresh]));
  requests[2].response.close();
  await retry;
  assert.deepEqual(cardTitles(h), ['fresh.png']);
  assert.equal($('shelfEmpty').hidden, true);
  assert.equal($('galMeta').textContent, '作品  1 / 1');
  assert.equal(requests[2].body.scope, 'A');
});

test('recent stream stays off for complex filters, old sources and unsupported browsers', async () => {
  const old = harness();
  let fetched = 0; old.fetch = async () => { fetched++; throw Error('unexpected stream'); };
  await old.load(true);
  assert.equal(fetched, 0);
  assert.equal(old.log.reads.at(-1).name, 'list');

  const legacyBrowser = harness();
  legacyBrowser.get = (name, q) => name === 'sources'
    ? {items:legacyBrowser.sources, recent_stream:1, instance:'local'} : undefined;
  delete legacyBrowser.context.ReadableStream;
  let unsupportedFetched = 0;
  legacyBrowser.fetch = async () => { unsupportedFetched++; throw Error('unexpected stream'); };
  await legacyBrowser.load(true);
  assert.equal(unsupportedFetched, 0);
  assert.equal(legacyBrowser.log.reads.at(-1).name, 'list');

  const complex = harness({items:[row('needle.png')]});
  complex.get = (name, q) => {
    if (name === 'sources') return {items:complex.sources, recent_stream:1, instance:'local'};
    if (name === 'list') return {items:complex.items, count:complex.items.length, offset:0, more:false,
      pending:0, annotations:true, snapshot:'complex', folders:[], folder_media_count:0};
  };
  let complexFetched = 0;
  complex.fetch = async () => { complexFetched++; throw Error('unexpected stream'); };
  complex.$('galQuery').value = 'needle';
  await complex.load(true);
  assert.equal(complexFetched, 0);
  assert.equal(complex.log.reads.at(-1).q.q, 'needle');
  complex.$('galQuery').value = '';
  complex.$('shelfMissing').value = 'positive';
  await complex.load(true);
  assert.equal(complexFetched, 0);
  assert.equal(complex.log.reads.at(-1).q.missing, 'positive');
});

test('recent medium and foreground budget choose bounded thumbnail slots', async () => {
  async function slotsFor(medium, sending = false) {
    const h = harness({items:[]}), {$} = h;
    $('instanceSel').value = 'local'; $('shelfSource').value = 'A';
    if (sending) h.context.state.sending = true;
    h.get = name => name === 'sources'
      ? {items:h.sources, recent_stream:1, instance:'local'} : undefined;
    const queues = [], saved = h.context.ShelfGrid.image;
    h.context.ShelfGrid.image = (img, url, immediate, queue) => queues.push({img, url, immediate, queue});
    const response = controlledStream();
    h.fetch = async () => response.response;
    const items = Array.from({length:5}, (_, i) => row(`slot-${i}.png`, {mtime:50-i,
      url:'', thumb:`/api/gallery/thumb?scope=A&relative=slot-${i}.png&version=v-1`}));
    const loading = h.load(true);
    await waitFor(() => h.log.reads.some(read => read.name === 'sources'), 'sources request');
    await waitFor(() => typeof h.context.loadRecent === 'function', 'recent module loader');
    await turn();
    response.push({ok:true, data:{items, annotations:true, medium}});
    await waitFor(() => queues.length === 5, 'thumbnail queue capture for ' + medium);
    response.push(streamPage(items));
    response.close();
    await loading;
    h.context.ShelfGrid.image = saved;
    return queues;
  }

  const ssd = await slotsFor('ssd');
  assert.deepEqual(ssd.map(entry => entry.queue.slots), [4, 4, 4, 4, 4]);
  assert.deepEqual(ssd.map(entry => entry.queue.index), [0, 1, 2, 3, 4]);
  assert.ok(ssd.every(entry => entry.queue.first));
  const hdd = await slotsFor('hdd');
  assert.deepEqual(hdd.map(entry => entry.queue.slots), [2, 2, 2, 2, 2]);
  const unknown = await slotsFor('unknown');
  assert.deepEqual(unknown.map(entry => entry.queue.slots), [2, 2, 2, 2, 2]);
  const foreground = await slotsFor('ssd', true);
  assert.deepEqual(foreground.map(entry => entry.queue.slots), [2, 2, 2, 2, 2]);
});

test('bounded thumbnail scheduler skips released queued cards and honors slot limits', async () => {
  const h = harness(), grid = h.context.ShelfGrid;
  const timers = new Map(), requests = [], revoked = [];
  let nextTimer = 0;
  h.context.setTimeout = (fn, delay = 0) => {
    const id = ++nextTimer;
    timers.set(id, {fn, delay, id});
    return id;
  };
  h.context.clearTimeout = id => timers.delete(id);
  h.context.URL = {createObjectURL:() => 'blob:slot', revokeObjectURL:url => revoked.push(url)};
  h.context.fetch = (url, {signal}) => new Promise(resolve => {
    requests.push({url, signal, resolve});
  });
  async function runNextTimer() {
    if (!timers.size) return false;
    const timer = [...timers.values()].sort((a, b) => a.delay - b.delay || a.id - b.id)[0];
    timers.delete(timer.id);
    timer.fn();
    await turn();
    return true;
  }
  async function settleTimers() {
    for (let guard = 0; guard < 100 && timers.size; guard++) await runNextTimer();
  }
  const images = Array.from({length:6}, () => new Element('img'));
  images.forEach((img, index) => grid.image(img, `/thumb/${index}`,
    false, {slots:2, index, first:false}));
  await settleTimers();
  assert.equal(grid.reading(), true);
  assert.deepEqual(requests.map(entry => entry.url), ['/thumb/0', '/thumb/1']);
  grid.release(images[4]);
  requests[0].resolve({ok:true, blob:async () => 'zero'});
  await turn(); await turn(); await turn();
  await settleTimers();
  assert.deepEqual(requests.map(entry => entry.url), ['/thumb/0', '/thumb/1', '/thumb/2']);
  requests[1].resolve({ok:true, blob:async () => 'one'});
  requests[2].resolve({ok:true, blob:async () => 'two'});
  await turn(); await turn(); await turn();
  await settleTimers();
  assert.deepEqual(requests.map(entry => entry.url),
    ['/thumb/0', '/thumb/1', '/thumb/2', '/thumb/3', '/thumb/5']);
  assert.equal(requests.some(entry => entry.url === '/thumb/4'), false);
  assert.equal(images[4].src, '');
  assert.equal(images[0].src, 'blob:slot');
});

test('recent order replacement removes displaced hints and keeps surviving mounted cards', async () => {
  const finalItems = [row('newest.png', streamItemPatch({mtime:52})),
    row('keep.png', streamItemPatch({mtime:50}))];
  const h = harness({items:finalItems}), {$} = h;
  $('instanceSel').value = 'local'; $('shelfSource').value = 'A';
  $('shelfResults').clientHeight = 180;
  h.context.getComputedStyle = element => element === $('gal')
    ? {gridTemplateColumns:'90px', rowGap:'10px'} : {height:'90px'};
  h.get = (name, q) => {
    if (name === 'sources') return {items:h.sources, recent_stream:1, instance:'local'};
    if (name === 'detail') return finalItems.find(item => item.relative === q.relative);
  };
  const requests = [];
  h.fetch = async (url, options) => {
    const response = controlledStream(options.signal);
    requests.push({url, options, response});
    return response.response;
  };
  const loading = h.load(true);
  await waitFor(() => requests.length === 1, 'recent request');
  requests[0].response.push({ok:true, data:{items:[
    row('displaced.png', streamItemPatch({mtime:41})),
    row('keep.png', streamItemPatch({mtime:50})),
  ], annotations:true, medium:'ssd'}});
  await waitFor(() => cardTitles(h).length === 2, 'provisional cards');
  const keepCard = findCard(h, 'keep.png');

  requests[0].response.push({ok:true, data:{
    items:[row('newest.png', streamItemPatch({mtime:52}))],
    order:[['A','newest.png'], ['A','keep.png']], annotations:true, medium:'ssd'}});
  await waitFor(() => cardTitles(h).join('|') === 'newest.png|keep.png', 'ordered replacement');
  assert.equal(findCard(h, 'keep.png'), keepCard);
  assert.equal(findCard(h, 'displaced.png'), undefined);
  assert.equal($('galMeta').textContent, '作品  2 / 正在更新…');

  requests[0].response.push(streamPage(finalItems, {offset:0}));
  requests[0].response.close();
  await loading;
  assert.deepEqual(cardTitles(h), ['newest.png', 'keep.png']);
  assert.equal(findCard(h, 'keep.png'), keepCard);
  assert.equal($('galMeta').textContent, '作品  2 / 2');
});

test('recent watcher detects output changes once, refreshes in place and releases on complex filters', async () => {
  const h = harness({watch:true}), {$} = h;
  $('instanceSel').value = 'local'; $('shelfSource').value = 'A';
  $('shelfResults').clientHeight = 180;
  h.context.getComputedStyle = element => element === $('gal')
    ? {gridTemplateColumns:'90px', rowGap:'10px'} : {height:'90px'};
  const timers = new Map();
  let timerId = 0, now = 0;
  h.context.setTimeout = (fn, delay = 0) => {
    const id = ++timerId;
    timers.set(id, {id, at:now + Math.max(0, delay), fn});
    return id;
  };
  h.context.clearTimeout = id => timers.delete(id);
  async function advance(delay) {
    const target = now + delay;
    for (;;) {
      const next = [...timers.values()].filter(timer => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      timers.delete(next.id);
      now = next.at;
      next.fn();
      await turn(); await turn();
    }
    now = target;
  }
  const requests = [];
  h.fetch = async (url, options) => {
    const response = controlledStream(options.signal);
    requests.push({url, options, response});
    return response.response;
  };
  let checks = 0;
  h.watch = async payload => {
    if (payload.action === 'release') return {released:true};
    checks++;
    return {revision:'rev-' + checks, offline:false};
  };
  const needle = row('needle.png', streamItemPatch({mtime:61}));
  h.get = (name, q) => {
    if (name === 'sources') return {items:h.sources, recent_stream:1, instance:'local'};
    if (name === 'detail') return [needle].find(item => item.relative === q.relative);
    if (name === 'list') return {items:[needle], count:1, offset:0, more:false, pending:0,
      annotations:true, snapshot:'watch-list', folders:[], folder_media_count:0};
  };

  const first = h.load(true);
  await waitFor(() => requests.length === 1, 'first recent request');
  const original = row('initial.png', streamItemPatch({mtime:60}));
  requests[0].response.push({ok:true, data:{items:[original], annotations:true, medium:'ssd'}});
  requests[0].response.push(streamPage([original], {snapshot:'watch-snap-1'}));
  requests[0].response.close();
  await first;
  await waitFor(() => h.log.watches.filter(entry => entry.payload.action === 'check').length === 1 &&
    timers.size > 0, 'initial watch check');
  const checkOne = h.log.watches.find(entry => entry.payload.action === 'check');
  assert.equal(checkOne.payload.instance, 'local');
  assert.match(checkOne.payload.client, /^[0-9a-f]{32}$/);
  assert.equal(checkOne.opts.keepalive, false);
  assert.deepEqual(cardTitles(h), ['initial.png']);

  await advance(3000);
  assert.equal(checks, 2);
  assert.equal(requests.length, 1, 'changed revision waits for the output debounce');
  await advance(250);
  await waitFor(() => requests.length === 2, 'watch-triggered refresh');
  const refreshed = row('refreshed.png', streamItemPatch({mtime:61}));
  requests[1].response.push({ok:true, data:{items:[refreshed], annotations:true, medium:'ssd'}});
  requests[1].response.push(streamPage([refreshed], {snapshot:'watch-snap-2'}));
  requests[1].response.close();
  await waitFor(() => cardTitles(h).join('|') === 'refreshed.png' &&
    $('galMeta').textContent === '作品  1 / 1', 'refresh result');
  assert.equal(h.log.watches.filter(entry => entry.payload.action === 'check').length, 2);

  $('galQuery').value = 'needle';
  await h.load(true);
  await waitFor(() => h.log.watches.some(entry => entry.payload.action === 'release'), 'watch release');
  const release = h.log.watches.find(entry => entry.payload.action === 'release');
  assert.deepEqual(release.payload, {instance:'local', client:checkOne.payload.client, action:'release'});
  assert.equal(release.opts.keepalive, true);
  assert.deepEqual(cardTitles(h), ['needle.png']);
  assert.equal(requests.length, 2, 'a filtered view uses the normal list route');
});

test('unavailable fixed-snapshot placeholders are not rendered and the server cursor continues', async () => {
  const first = row('first.png'), last = row('last.png');
  const h = harness({items:[first, last]}), {$,log} = h;
  $('galKind').value = 'image';
  const placeholder = {scope:'A', relative:'replaced.png', version:'v-old', unavailable:true};
  const pages = new Map([
    ['0', {items:[first], count:5, offset:0, next_offset:2, unavailable:1, more:true,
      pending:0, annotations:true, snapshot:'hole-snapshot', folders:[], folder_media_count:0}],
    ['2', {items:[placeholder], count:5, offset:2, next_offset:4, unavailable:2, more:true,
      pending:0, annotations:true, snapshot:'hole-snapshot', folders:[], folder_media_count:0}],
    ['4', {items:[last], count:5, offset:4, next_offset:5, unavailable:0, more:false,
      pending:0, annotations:true, snapshot:'hole-snapshot', folders:[], folder_media_count:0}],
  ]);
  h.get = (name, q) => {
    if (name === 'sources') return {items:h.sources};
    if (name === 'list') return pages.get(q.offset);
  };
  await h.load(true);
  assert.deepEqual(cardTitles(h), ['first.png']);
  assert.equal($('galMeta').textContent, '作品  1 / 5');
  assert.match($('shelfNotice').textContent, /1 项已变化或不可读/);
  assert.equal($('more').hidden, false);

  await h.load(false);
  assert.equal(log.reads.filter(read => read.name === 'list').at(-1).q.offset, '2');
  assert.deepEqual(cardTitles(h), ['first.png'], 'identity-only placeholder is removed before rendering');
  assert.equal($('galMeta').textContent, '作品  1 / 5');
  assert.match($('shelfNotice').textContent, /2 项已变化或不可读/);
  assert.equal($('more').hidden, false, 'an all-placeholder page still advances to the next cursor');

  await h.load(false);
  assert.equal(log.reads.filter(read => read.name === 'list').at(-1).q.offset, '4');
  assert.deepEqual(cardTitles(h), ['first.png', 'last.png']);
  assert.equal($('galMeta').textContent, '作品  2 / 5');
  assert.equal($('more').hidden, true);
});

test('gallery direct and complex lists use two thumbnail slots; SSD stream follows live pressure', async () => {
  async function directQueues(complex) {
    const items = Array.from({length:6}, (_, i) => row(`direct-${i}.png`, {
      mtime:50-i, url:'', thumb:`/api/gallery/thumb?scope=A&relative=direct-${i}.png&version=v-1`,
    }));
    const h = harness({items}), {$} = h;
    h.get = (name, q) => {
      if (name === 'sources') return {items:h.sources};
      if (name === 'list') return {items, count:items.length, offset:0, more:false,
        pending:0, annotations:true, snapshot:'direct'};
    };
    if (complex) $('galQuery').value = 'needle';
    const queues = [], saved = h.context.ShelfGrid.image;
    h.context.ShelfGrid.image = (img, url, immediate, queue) => { if (queue) queues.push(queue); };
    await h.load(true);
    h.context.ShelfGrid.image = saved;
    return queues;
  }
  for (const complex of [false, true]) {
    const queues = await directQueues(complex);
    assert.equal(queues.length, 6);
    assert.ok(queues.every(queue => queue.slots === 2));
    assert.deepEqual(plain(queues.map(queue => queue.ref)), Array.from({length:6}, (_, i) => ({
      scope:'A', relative:`direct-${i}.png`, version:'v-1',
    })));
  }

  const h = harness({items:[]}), {$} = h;
  $('instanceSel').value = 'local'; $('shelfSource').value = 'A';
  h.get = name => name === 'sources'
    ? {items:h.sources, recent_stream:1, instance:'local'} : undefined;
  const queues = [], saved = h.context.ShelfGrid.image;
  h.context.ShelfGrid.image = (img, url, immediate, queue) => { if (queue) queues.push(queue); };
  const response = controlledStream();
  h.fetch = async () => response.response;
  const items = Array.from({length:6}, (_, i) => row(`ssd-${i}.png`, {
    mtime:50-i, url:'', thumb:`/api/gallery/thumb?scope=A&relative=ssd-${i}.png&version=v-1`,
  }));
  const loading = h.load(true);
  await waitFor(() => h.log.reads.some(read => read.name === 'sources'), 'sources request');
  await waitFor(() => typeof h.context.loadRecent === 'function', 'recent module loader');
  await turn();
  response.push({ok:true, data:{items, annotations:true, medium:'ssd'}});
  await waitFor(() => queues.length === 6, 'SSD queues');
  response.push(streamPage(items));
  response.close();
  await loading;
  h.context.ShelfGrid.image = saved;
  assert.ok(queues.every(queue => queue.slots === 4));
  h.winEvents['mimi:taskstatus']({detail:{active:true}});
  assert.ok(queues.every(queue => queue.slots === 2), 'generation pressure drops new dispatch to 2');
  h.winEvents['mimi:taskstatus']({detail:{active:false}});
  assert.ok(queues.every(queue => queue.slots === 4), 'generation completion restores SSD 4');
  h.winEvents['mimi:performance']({detail:{visible:true, backgroundConcurrency:1}});
  assert.ok(queues.every(queue => queue.slots === 2), 'priority background budget drops dispatch to 2');
  h.winEvents['mimi:performance']({detail:{visible:true, backgroundConcurrency:4}});
  assert.ok(queues.every(queue => queue.slots === 4));
  h.context.state.sending = true;
  assert.ok(queues.every(queue => queue.slots === 2), 'foreground sending keeps two slots');
  h.context.state.sending = false;
  assert.ok(queues.every(queue => queue.slots === 4));
});

test('gallery thumbnail queue shares one read per URL and cancels only after the last consumer leaves', async () => {
  const h = harness(), grid = h.context.ShelfGrid;
  const timers = new Map(); let nextTimer = 0;
  h.context.setTimeout = (fn, delay = 0) => {
    const id = ++nextTimer;
    timers.set(id, {fn, delay, id});
    return id;
  };
  h.context.clearTimeout = id => timers.delete(id);
  let active = 0, peak = 0, nextBlob = 0;
  const requests = [], revoked = [];
  h.context.URL = {
    createObjectURL: () => `blob:thumb-${++nextBlob}`,
    revokeObjectURL: value => revoked.push(value),
  };
  h.context.fetch = (url, {signal}) => {
    let done = false;
    const record = {url, signal};
    active++; peak = Math.max(peak, active);
    const promise = new Promise((resolve, reject) => {
      const settle = () => { if (done) return false; done = true; active--; return true; };
      record.resolve = blob => {
        if (settle()) resolve({ok:true, blob:async () => blob});
      };
      signal.addEventListener('abort', () => {
        if (settle()) reject(Object.assign(new Error('aborted'), {name:'AbortError'}));
      }, {once:true});
    });
    requests.push(record);
    return promise;
  };
  async function runTimers() {
    for (let guard = 0; guard < 40 && timers.size; guard++) {
      const timer = [...timers.values()].sort((a, b) => a.delay - b.delay || a.id - b.id)[0];
      timers.delete(timer.id);
      timer.fn();
      await turn();
    }
  }
  const a = new Element('img'), b = new Element('img');
  grid.image(a, '/api/gallery/thumb?scope=A&relative=same.png&version=v1&size=320', false,
    {slots:2, index:0, first:true});
  grid.image(b, '/api/gallery/thumb?scope=A&relative=same.png&version=v1&size=320', false,
    {slots:2, index:1, first:true});
  await runTimers();
  assert.equal(requests.length, 1, 'same URL shares one network read');
  assert.equal(peak, 1);
  grid.release(a);
  assert.equal(requests[0].signal.aborted, false, 'removing one consumer must not cancel shared work');
  requests[0].resolve('shared');
  for (let i = 0; i < 8; i++) await turn();
  assert.equal(a.src, '');
  assert.equal(b.src, 'blob:thumb-1');
  assert.equal(grid.reading(), false);
  grid.release(b);
  assert.deepEqual(revoked, ['blob:thumb-1']);

  const c = new Element('img'), d = new Element('img');
  grid.image(c, '/api/gallery/thumb?scope=A&relative=orphan.png&version=v1&size=320', false,
    {slots:2, index:0, first:true});
  grid.image(d, '/api/gallery/thumb?scope=A&relative=orphan.png&version=v1&size=320', false,
    {slots:2, index:1, first:true});
  await runTimers();
  assert.equal(requests.length, 2);
  grid.release(c);
  assert.equal(requests[1].signal.aborted, false, 'one consumer still needs the shared read');
  grid.release(d);
  assert.equal(requests[1].signal.aborted, true, 'last consumer cancels shared work');
  for (let i = 0; i < 8; i++) await turn();
  await runTimers();
  assert.equal(c.src, '');
  assert.equal(d.src, '');
  assert.equal(nextBlob, 1, 'cancelled work never creates object URLs');
  assert.equal(grid.reading(), false);
});

test('gallery thumbnail queue dispatches visible previews before offscreen work within the slot budget', async () => {
  const h = harness(), grid = h.context.ShelfGrid;
  const timers = new Map(); let nextTimer = 0;
  h.context.setTimeout = (fn, delay = 0) => {
    const id = ++nextTimer;
    timers.set(id, {fn, delay, id});
    return id;
  };
  h.context.clearTimeout = id => timers.delete(id);
  h.context.URL = {createObjectURL:() => 'blob:priority', revokeObjectURL() {}};
  let active = 0, peak = 0;
  const requests = [];
  h.context.fetch = (url, {signal}) => {
    let done = false;
    const record = {url, signal};
    active++; peak = Math.max(peak, active);
    const promise = new Promise((resolve, reject) => {
      const settle = () => { if (done) return false; done = true; active--; return true; };
      record.resolve = blob => {
        if (settle()) resolve({ok:true, blob:async () => blob});
      };
      signal.addEventListener('abort', () => {
        if (settle()) reject(Object.assign(new Error('aborted'), {name:'AbortError'}));
      }, {once:true});
    });
    requests.push(record);
    return promise;
  };
  async function settleTimers() {
    for (let guard = 0; guard < 60; guard++) {
      if (!timers.size) return;
      const timer = [...timers.values()].sort((a, b) => a.delay - b.delay || a.id - b.id)[0];
      timers.delete(timer.id);
      timer.fn();
      await turn();
      if (!timers.size) await turn();
    }
  }
  const off = new Element('img'), firstVisible = new Element('img'), secondVisible = new Element('img');
  grid.image(off, '/offscreen', false,
    {slots:1, index:0, first:false, position:{index:0, visible:false}});
  grid.image(firstVisible, '/visible-1', false,
    {slots:1, index:1, first:false, position:{index:1, visible:true}});
  grid.image(secondVisible, '/visible-2', false,
    {slots:1, index:2, first:false, position:{index:2, visible:true}});
  const debounced = [...timers.values()];
  timers.clear();
  for (const timer of debounced) {
    timer.fn();
    await turn();
  }
  await settleTimers();
  assert.deepEqual(requests.map(entry => entry.url), ['/visible-1']);
  assert.equal(peak, 1);
  requests[0].resolve('one');
  for (let i = 0; i < 8; i++) await turn();
  await settleTimers();
  assert.deepEqual(requests.map(entry => entry.url), ['/visible-1', '/visible-2']);
  requests[1].resolve('two');
  for (let i = 0; i < 8; i++) await turn();
  await settleTimers();
  assert.deepEqual(requests.map(entry => entry.url), ['/visible-1', '/visible-2', '/offscreen']);
  assert.equal(peak, 1);
  requests[2].resolve('three');
  for (let i = 0; i < 8; i++) await turn();
  assert.equal(grid.reading(), false);
});

test('gallery live slot reduction lets started previews finish but caps new dispatch', async () => {
  const h = harness(), grid = h.context.ShelfGrid;
  const timers = new Map(); let nextTimer = 0;
  h.context.setTimeout = (fn, delay = 0) => {
    const id = ++nextTimer; timers.set(id, {fn, delay, id}); return id;
  };
  h.context.clearTimeout = id => timers.delete(id);
  h.context.URL = {createObjectURL: () => 'blob:live', revokeObjectURL: url => revoked.push(url)};
  let slotLimit = 4, active = 0, peak = 0;
  const requests = [], revoked = [];
  h.context.fetch = (url, {signal}) => {
    let done = false;
    const record = {url, signal, settled: () => done}; active++; peak = Math.max(peak, active);
    const pending = new Promise((resolve, reject) => {
      const finish = () => { if (done) return false; done = true; active--; return true; };
      record.resolve = blob => { if (finish()) resolve({ok:true, blob:async () => blob}); };
      signal.addEventListener('abort', () => {
        if (finish()) reject(Object.assign(new Error('aborted'), {name:'AbortError'}));
      }, {once:true});
    });
    requests.push(record);
    return pending;
  };
  async function runTimers() {
    for (let guard = 0; guard < 80; guard++) {
      await turn();
      if (!timers.size) return;
      const timer = [...timers.values()].sort((a, b) => a.delay - b.delay || a.id - b.id)[0];
      timers.delete(timer.id); timer.fn();
    }
  }
  const images = Array.from({length:8}, () => new Element('img'));
  images.forEach((img, index) => grid.image(img, `/live-${index}`, false, {
    get slots() { return slotLimit; }, index, first:true,
  }));
  await runTimers();
  assert.equal(requests.length, 4, 'SSD budget starts four requests');
  assert.equal(peak, 4);
  slotLimit = 2;
  requests[0].resolve('zero');
  for (let i = 0; i < 8; i++) await turn();
  await runTimers();
  assert.equal(requests.length, 4, 'dropping to two allows existing in-flight requests to finish');
  requests[1].resolve('one');
  for (let i = 0; i < 8; i++) await turn();
  await runTimers();
  assert.equal(requests.length, 4, 'no new dispatch while two requests remain in flight');
  requests[2].resolve('two');
  for (let i = 0; i < 8; i++) await turn();
  await runTimers();
  assert.equal(requests.length, 5, 'new dispatch resumes only below the reduced limit');
  assert.ok(peak <= 4);
  for (let guard = 0; guard < 10 && requests.some(record => !record.settled()); guard++) {
    requests.find(record => !record.settled()).resolve('remaining');
    for (let i = 0; i < 8; i++) await turn();
    await runTimers();
  }
  assert.equal(requests.length, 8);
  assert.equal(active, 0, 'all shared preview reads finish');
  assert.equal(grid.reading(), false);
  images.forEach(img => grid.release(img));
  assert.equal(revoked.length, 8, 'releasing the grid frees every preview object URL');
});

function thumbnailGridHarness(blobSize = 64) {
  const h = harness();
  const grid = new Element('div'), scroller = new Element('div');
  scroller.clientHeight = 390; scroller.scrollTop = 0;
  h.context.getComputedStyle = element => element === grid
    ? {gridTemplateColumns:'90px 90px 90px 90px', rowGap:'10px'} : {height:'190px'};
  const timers = new Map(); let nextTimer = 0, nextBlob = 0, activeUrls = 0, peakUrls = 0;
  h.context.setTimeout = (fn, delay = 0) => {
    const id = ++nextTimer; timers.set(id, {fn, delay, id}); return id;
  };
  h.context.clearTimeout = id => timers.delete(id);
  h.context.URL = {
    createObjectURL: () => {
      activeUrls++; peakUrls = Math.max(peakUrls, activeUrls); return `blob:page-${++nextBlob}`;
    },
    revokeObjectURL: () => { activeUrls--; },
  };
  const fresh = [], checks = [], cards = new Map(), errors = [], positions = [];
  const revoked = new Set();
  h.context.fetch = async (url, {signal}) => {
    assert.equal(signal.aborted, false);
    fresh.push(url);
    await turn();
    return {ok:true, blob:async () => ({size:blobSize, source:url})};
  };
  h.context.api = async (path, options = {}) => {
    assert.equal(path, '/api/gallery/thumb-check');
    assert.equal(options.method, 'POST');
    const items = JSON.parse(options.body).items;
    checks.push(items);
    return {readable: items.map(item => !revoked.has(item.relative))};
  };
  const view = h.context.ShelfGrid({
    grid, scroller,
    create(item, index, position) {
      positions.push(position);
      const card = new Element('figure'), image = new Element('img');
      image.onerror = () => errors.push(item.relative);
      card.media = image; card.append(image); cards.set(item.relative, image);
      h.context.ShelfGrid.image(image, item.thumb + '&size=320', false, {
        slots:2, index, first:index < 12, position,
        ref:{scope:item.scope, relative:item.relative, version:item.version},
      });
      return card;
    },
    dispose(card) { h.context.ShelfGrid.release(card.media); },
    nearEnd() {}, nearStart() {},
  });
  async function settle() {
    for (let guard = 0; guard < 600; guard++) {
      for (let i = 0; i < 4; i++) await turn();
      const ready = [...timers.values()].filter(timer => timer.delay < 1000);
      if (ready.length) {
        const timer = ready.sort((a, b) => a.delay - b.delay || a.id - b.id)[0];
        timers.delete(timer.id); timer.fn(); continue;
      }
      if (!h.context.ShelfGrid.reading()) return;
    }
    assert.fail('thumbnail queue did not settle');
  }
  function scrollTo(position) {
    scroller.scrollTop = position;
    scroller.onscroll({});
    assert.equal(typeof h.paint, 'function');
    const paint = h.paint; h.paint = null; paint();
  }
  const items = Array.from({length:24}, (_, i) => row(`img-${String(i).padStart(2, '0')}.png`, {
    mtime:100-i, url:'', thumb:`/api/gallery/thumb?scope=A&relative=img-${String(i).padStart(2, '0')}.png&version=v1`,
  }));
  return {h, grid, scroller, view, items, fresh, checks, cards, errors, positions, revoked,
    settle, scrollTo, activeUrls: () => activeUrls, peakUrls: () => peakUrls};
}

test('gallery rollback reuses page blobs only after batch permission recheck', async () => {
  const g = thumbnailGridHarness();
  g.view.set(g.items, 0);
  await g.settle();
  assert.equal(g.fresh.length, 12, 'first viewport fetches only visible and buffer rows');
  assert.equal(g.checks.length, 0);
  assert.equal(g.activeUrls(), 12);

  g.scrollTo(800);
  await g.settle();
  assert.equal(g.fresh.length, 24);
  assert.equal(g.checks.length, 0);
  assert.equal(g.activeUrls(), 12, 'offscreen object URLs were revoked');

  g.scrollTo(0);
  await g.settle();
  assert.equal(g.fresh.length, 24, 'rollback should reuse compressed page blobs');
  assert.equal(g.checks.length, 2, 'twelve cached images fit two batch checks of at most eight');
  assert.deepEqual(g.checks.flat().map(item => item.relative).sort(),
    g.items.slice(0, 12).map(item => item.relative).sort());
  assert.ok(g.checks.every(batch => batch.length <= 8));
  assert.ok(g.positions.some(position => position.visible === false));
  assert.ok(g.positions.some(position => position.visible === true));
  assert.equal(g.errors.length, 0);

  g.revoked.add('img-05.png');
  g.scrollTo(800);
  await g.settle();
  g.scrollTo(0);
  await g.settle();
  assert.equal(g.fresh.length, 24, 'revoked cached preview must not fall back to a fresh image');
  assert.ok(g.errors.includes('img-05.png'));
  assert.equal(Boolean(g.cards.get('img-05.png').src), false);
  assert.notEqual(g.cards.get('img-04.png').src, '');
  assert.equal(g.activeUrls(), 11);
});

test('gallery page preview cache enforces an 8 MiB ceiling on rollback reuse', async () => {
  const g = thumbnailGridHarness(3 * 1024 * 1024);
  g.view.set(g.items, 0);
  await g.settle();
  assert.equal(g.fresh.length, 12);
  assert.ok(g.peakUrls() >= 1);
  g.scrollTo(800);
  await g.settle();
  g.scrollTo(0);
  await g.settle();
  assert.equal(g.checks.length, 0, 'oversize aggregate cache must not retain the full prior page');
  assert.equal(g.fresh.length, 36, 'evicted rollback entries are fetched again instead of retained');
  assert.equal(g.activeUrls(), 12);
});

function thumbnailRetryHarness() {
  const h = harness(), grid = h.context.ShelfGrid;
  const timers = new Map();
  let nextTimer = 0, created = 0;
  h.context.setTimeout = (fn, delay = 0) => {
    const id = ++nextTimer;
    timers.set(id, {fn, delay, id});
    return id;
  };
  h.context.clearTimeout = id => timers.delete(id);
  h.context.URL = {
    createObjectURL: () => `blob:retry-${++created}`,
    revokeObjectURL() {},
  };
  const requests = [], errors = [];
  h.context.fetch = (url, {signal}) => new Promise((resolve, reject) => {
    const record = {url, signal, resolve, reject};
    requests.push(record);
    signal.addEventListener('abort', () => {
      record.aborted = true;
      reject(Object.assign(new Error('aborted'), {name: 'AbortError'}));
    }, {once: true});
  });
  async function flush() {
    for (let index = 0; index < 12; index++) await turn();
  }
  async function nextTimerStep() {
    await flush();
    if (!timers.size) return false;
    const timer = [...timers.values()].sort((a, b) => a.delay - b.delay || a.id - b.id)[0];
    timers.delete(timer.id);
    timer.fn();
    await flush();
    return true;
  }
  async function drain(limit = 40) {
    await flush();
    for (let guard = 0; guard < limit && timers.size; guard++) await nextTimerStep();
    await flush();
  }
  function response(record, status, body = {ok: false, error: {code: 'internal_error'}}) {
    record.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
      blob: async () => ({size: 0, type: 'image/webp'}),
    });
  }
  function blob(record, size = 32) {
    record.resolve({
      ok: true, status: 200,
      json: async () => ({ok: true}),
      text: async () => '',
      blob: async () => ({size, type: 'image/webp'}),
    });
  }
  function image(size = 320) {
    const img = new Element('img');
    img.onerror = () => errors.push(img);
    const position = {index: 0, visible: true};
    const url = `/api/gallery/thumb?scope=A&relative=g5roll_scroll_067_cobalt_halo.png&version=v1&size=${size}`;
    grid.image(img, url, size === 640, {
      slots: 2, index: 0, first: true, position,
      ref: {scope: 'A', relative: 'g5roll_scroll_067_cobalt_halo.png', version: 'v-1'},
    });
    return {img, position};
  }
  return {h, grid, timers, requests, errors, flush, nextTimerStep, drain, response, blob, image,
    created: () => created};
}

function trackWindowTimers(h) {
  const timers = new Set();
  h.context.setTimeout = (fn, delay = 0) => {
    let id;
    id = setTimeout(() => { timers.delete(id); fn(); }, delay);
    timers.add(id);
    return id;
  };
  h.context.clearTimeout = id => { timers.delete(id); clearTimeout(id); };
  return () => { for (const id of timers) clearTimeout(id); timers.clear(); };
}

test('gallery retries one visible graded thumbnail after transient network, gateway and empty failures', async () => {
  const cases = [
    ['network', 320, record => record.reject(new TypeError('Failed to fetch'))],
    ['503', 320, record => record.resolve({
      ok: false, status: 503, json: async () => ({ok: false, error: {code: 'unavailable'}}),
      text: async () => '{"ok":false,"error":{"code":"unavailable"}}', blob: async () => ({size: 0}),
    })],
    ['408', 320, record => record.resolve({
      ok: false, status: 408, json: async () => ({ok: false, error: {code: 'timeout'}}),
      text: async () => '{"ok":false,"error":{"code":"timeout"}}', blob: async () => ({size: 0}),
    })],
    ['400-io_error', 320, record => record.resolve({
      ok: false, status: 400, json: async () => ({ok: false, error: {code: 'io_error'}}),
      text: async () => '{"ok":false,"error":{"code":"io_error"}}', blob: async () => ({size: 0}),
    })],
    ['400-storage_error', 640, record => record.resolve({
      ok: false, status: 400, json: async () => ({ok: false, error: {code: 'storage_error'}}),
      text: async () => '{"ok":false,"error":{"code":"storage_error"}}', blob: async () => ({size: 0}),
    })],
    ['empty', 640, record => record.resolve({
      ok: true, status: 200, json: async () => ({ok: true}), text: async () => '',
      blob: async () => ({size: 0, type: 'image/webp'}),
    })],
  ];
  for (const [name, size, fail] of cases) {
    const t = thumbnailRetryHarness();
    const {img} = t.image(size);
    await t.drain();
    assert.equal(t.requests.length, 1, name + ' starts one thumbnail read');
    fail(t.requests[0]);
    await t.flush();
    assert.equal(t.errors.length, 0, name + ' keeps the tile recoverable before the retry');
    while (t.timers.size && t.requests.length < 2) await t.nextTimerStep();
    assert.equal(t.requests.length, 2, name + ' retries once in the same thumbnail queue');
    assert.equal(t.requests[1].url, t.requests[0].url, name + ' retries the same graded URL');
    t.blob(t.requests[1]);
    await t.drain();
    assert.equal(t.errors.length, 0, name + ' clears the transient failure');
    assert.equal(img.src, 'blob:retry-1');
    assert.equal(t.created(), 1);
    assert.equal(t.grid.reading(), false);
  }
});

test('gallery never retries non-transient thumbnail rejections or repeats a second transient failure', async () => {
  const rejected = [
    [401, {ok: false, error: {code: 'unauthorized'}}],
    [403, {ok: false, error: {code: 'forbidden'}}],
    [404, {ok: false, error: {code: 'not_found'}}],
    [409, {ok: false, error: {code: 'conflict'}}],
    [400, {ok: false, error: {code: 'bad_param'}}],
  ];
  for (const [status, body] of rejected) {
    const t = thumbnailRetryHarness();
    t.image();
    await t.drain();
    t.response(t.requests[0], status, body);
    await t.drain();
    assert.equal(t.requests.length, 1, status + ' must not retry');
    assert.equal(t.errors.length, 1);
    assert.equal(t.created(), 0);
    assert.equal(t.grid.reading(), false);
  }
  const twice = thumbnailRetryHarness();
  twice.image();
  await twice.drain();
  twice.response(twice.requests[0], 500);
  await twice.drain();
  assert.equal(twice.requests.length, 2, 'the first transient error earns exactly one retry');
  twice.response(twice.requests[1], 500);
  await twice.drain();
  assert.equal(twice.requests.length, 2, 'a failed retry is final');
  assert.equal(twice.errors.length, 1);
  assert.equal(twice.grid.reading(), false);
});

test('gallery clears a pending thumbnail retry on release and rechecks visibility before retrying', async () => {
  const released = thumbnailRetryHarness();
  const first = released.image();
  await released.drain();
  released.requests[0].reject(new TypeError('Failed to fetch'));
  await released.flush();
  released.grid.release(first.img);
  assert.equal(first.img.src, '');
  await released.drain();
  assert.equal(released.requests.length, 1, 'release clears the scheduled retry timer');
  assert.equal(released.errors.length, 0, 'a released tile must not show an error later');
  assert.equal(released.grid.reading(), false);

  const hidden = thumbnailRetryHarness();
  const second = hidden.image();
  await hidden.drain();
  hidden.requests[0].reject(new TypeError('Failed to fetch'));
  await hidden.flush();
  second.position.visible = false;
  await hidden.drain();
  assert.equal(hidden.requests.length, 1, 'a tile hidden before the retry fire time is not retried');
  assert.equal(hidden.errors.length, 1);
  assert.equal(hidden.grid.reading(), false);
});

test('gallery thumbnail rollback never bypasses a failing batch permission check with a fresh GET', async () => {
  const g = thumbnailGridHarness();
  g.view.set(g.items, 0);
  await g.settle();
  assert.equal(g.fresh.length, 12);
  g.scrollTo(800);
  await g.settle();
  const checks = g.checks.length;
  let batchCalls = 0;
  g.h.context.api = async (path, options) => {
    assert.equal(path, '/api/gallery/thumb-check');
    assert.equal(options.method, 'POST');
    batchCalls++;
    throw new TypeError('network unavailable');
  };
  g.scrollTo(0);
  await g.settle();
  assert.equal(g.fresh.length, 24, 'cached rollback must never silently fetch a fresh image');
  assert.ok(batchCalls >= 1);
  assert.equal(g.checks.length, checks, 'failed permission batches never reach readable=true');
  assert.equal(g.errors.length, 12);
  assert.equal(g.activeUrls(), 0);
});

test('gallery shared retry keeps one same-image read for remaining visible consumers', async () => {
  const t = thumbnailRetryHarness();
  const first = new Element('img'), second = new Element('img');
  const errors = [];
  first.onerror = () => errors.push('first');
  second.onerror = () => errors.push('second');
  const position = {index: 0, visible: true};
  const url = '/api/gallery/thumb?scope=A&relative=g5roll_scroll_067_cobalt_halo.png&version=v-1&size=320';
  const queue = index => ({slots: 2, index, first: true, position,
    ref: {scope: 'A', relative: 'g5roll_scroll_067_cobalt_halo.png', version: 'v-1'}});
  t.grid.image(first, url, false, queue(0));
  t.grid.image(second, url, false, queue(1));
  await t.drain();
  assert.equal(t.requests.length, 1, 'same URL uses one shared read');
  t.requests[0].reject(new TypeError('Failed to fetch'));
  await t.flush();
  assert.deepEqual(errors, [], 'one transient failure does not fail either shared consumer');
  t.grid.release(first);
  while (t.timers.size && t.requests.length < 2) await t.nextTimerStep();
  assert.equal(t.requests.length, 2, 'remaining visible consumer triggers one shared retry');
  assert.equal(t.requests[1].url, url);
  t.blob(t.requests[1]);
  await t.drain();
  assert.equal(first.src, '');
  assert.equal(second.src, 'blob:retry-1');
  assert.deepEqual(errors, []);
  assert.equal(t.created(), 1);
  assert.equal(t.grid.reading(), false);
});

test('gallery graded cards stay hidden with intact labels until load and hide after the final failure', async () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const item = row('g5roll_scroll_067_cobalt_halo.png', {
    mtime: 50, url: '',
    thumb: '/api/gallery/thumb?scope=A&relative=g5roll_scroll_067_cobalt_halo.png&version=v-1',
  });
  const h = harness({items: [item]});
  const clearMainTimers = trackWindowTimers(h);
  let created = 0;
  class DomURL extends URL {}
  DomURL.createObjectURL = () => `blob:dom-${++created}`;
  DomURL.revokeObjectURL = () => {};
  h.context.URL = DomURL;
  const requests = [];
  h.context.fetch = (url, {signal}) => new Promise((resolve, reject) => {
    const record = {url, signal, resolve};
    requests.push(record);
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})), {once: true});
  });
  await h.load(true);
  for (let i = 0; i < 100 && !requests.length; i++) await sleep(10);
  assert.equal(requests.length, 1);
  const frame = h.frame(0), img = frame.children.find(child => child.tagName === 'IMG');
  const alt = img.alt, label = frame.getAttribute('aria-label');
  assert.match(alt, /067/);
  assert.match(label, /067/);
  assert.equal(img.style.opacity, '0', 'the graded card waits off-opacity while loading');
  assert.equal(frame.dataset.unavailable, undefined, 'a pending image is not a broken placeholder');
  assert.equal(img.hidden, false);
  requests[0].resolve({
    ok: true, status: 200,
    blob: async () => ({size: 32, type: 'image/webp'}),
  });
  for (let i = 0; i < 100 && !img.src; i++) await sleep(10);
  assert.equal(img.src, 'blob:dom-1');
  assert.equal(img.style.opacity, '0', 'the blob URL is not revealed before decode');
  img.onload();
  assert.equal(img.style.opacity, '', 'decode reveals the card');
  assert.equal(img.alt, alt);
  assert.equal(frame.getAttribute('aria-label'), label);
  assert.equal(frame.dataset.unavailable, undefined);
  clearMainTimers();

  const failed = harness({items: [item]});
  const clearFailedTimers = trackWindowTimers(failed);
  let attempts = 0;
  class FailedURL extends URL {}
  FailedURL.createObjectURL = () => 'blob:never';
  FailedURL.revokeObjectURL = () => {};
  failed.context.URL = FailedURL;
  failed.context.fetch = async () => {
    attempts++;
    return {ok: false, status: 503, json: async () => ({ok: false, error: {code: 'unavailable'}})};
  };
  await failed.load(true);
  const failedFrame = failed.frame(0);
  for (let i = 0; i < 200 && !failedFrame.dataset.unavailable; i++) await sleep(10);
  const failedImage = failedFrame.children.find(child => child.tagName === 'IMG');
  assert.equal(attempts, 2, 'the card retries one transient failure before giving up');
  assert.equal(failedImage.hidden, true);
  assert.equal(failedImage.style.opacity, '0', 'a failed card never flashes a broken image');
  assert.equal(failedFrame.dataset.unavailable, '无法预览');
  assert.match(failedImage.alt, /067/, 'the accessible image label survives the final failure');
  assert.match(failedFrame.getAttribute('aria-label'), /067/);
  clearFailedTimers();
});

test('filenameMatches wraps from the viewport over loaded names and rechecks version and authorization', async () => {
  const items = Array.from({length:78}, (_, index) => row(`roll-${100 + index}.png`));
  items[2] = row('older-067.png');
  items[77] = row('newest-067.png');
  const h = filenameHarness(items);
  await h.load(true);
  h.$('shelfResults').scrollTop = 1900; // 4 columns x 100px rows: viewport begins at index 76

  const matches = h.shelf.filenameMatches('067');
  assert.deepEqual(Array.from(matches, match => match.label), ['newest-067.png', 'older-067.png']);
  await matches[0].run();
  assert.equal(h.$('shelfLightbox').open, true);
  assert.equal(h.$('shelfDetailName').textContent, 'newest-067.png');
  assert.equal(h.shelf.filenameMatches('067').length, 0, 'an open viewer hides local matches');
  h.$('shelfClose').click();

  const stale = h.shelf.filenameMatches('067')[0];
  items[77] = {...items[77], version:'changed-version'};
  await h.load(true);
  await stale.run();
  assert.equal(h.$('shelfLightbox').open, false, 'a stale version must not open');
  items[77] = {...items[77], version:'v-1'};
  await h.load(true);

  const denied = h.shelf.filenameMatches('067')[0];
  h.panels.localAdmin = false;
  assert.equal(h.shelf.filenameMatches('067').length, 0);
  await denied.run();
  assert.equal(h.$('shelfLightbox').open, false, 'revoked admin must not open');
  h.panels.localAdmin = true;

  h.$('instanceSel').value = 'other';
  assert.equal(h.shelf.filenameMatches('067').length, 0, 'another instance cannot reuse loaded names');
  h.$('instanceSel').value = 'local';
  h.panels.gallery = false;
  assert.equal(h.shelf.filenameMatches('067').length, 0, 'gallery must be enabled');
  h.panels.gallery = true;
  h.context.BridgeSDK.isAuthLost = () => true;
  assert.equal(h.shelf.filenameMatches('067').length, 0, 'lost authorization removes local matches');
  h.context.BridgeSDK.isAuthLost = () => false;

  h.$('tab-gal').classList.remove('active');
  assert.equal(h.shelf.filenameMatches('067').length, 0, 'leaving the gallery removes local matches');
  h.$('tab-gal').classList.add('active');
  h.trash = [row('hidden-067.png', {trash_id:'t1'})];
  await h.$('shelfTrash').click();
  assert.equal(h.shelf.filenameMatches('067').length, 0, 'trash mode never matches filenames');
});

test('filenameMatches uses leaf names casefold, caps at twelve and scans no more than 160 wrapped entries', async () => {
  const names = [
    row('OnlyParentMarker/Child-067.PNG', {name:'Parent label ignored'}),
    row('folder\\Mixed-067.PNG', {name:'Backslash leaf'}),
    row('folder/Other.PNG'),
  ];
  const h = filenameHarness(names);
  await h.load(true);
  assert.equal(h.shelf.filenameMatches('onlyparentmarker').length, 0, 'parent path must not match');
  assert.deepEqual(Array.from(h.shelf.filenameMatches('child-067'), match => match.label), ['Child-067.PNG']);
  assert.deepEqual(Array.from(h.shelf.filenameMatches('MIXED-067'), match => match.label), ['Mixed-067.PNG']);

  const many = filenameHarness(Array.from({length:20}, (_, index) =>
    row(`match-067-${String(index).padStart(2, '0')}.png`)));
  await many.load(true);
  assert.deepEqual(
    Array.from(many.shelf.filenameMatches('067'), match => match.label),
    Array.from({length:12}, (_, index) => `match-067-${String(index).padStart(2, '0')}.png`),
  );

  const windowed = Array.from({length:170}, (_, index) => row(`plain-${100 + index}.png`));
  windowed[5] = row('before-window-067.png');
  windowed[165] = row('after-window-067.png');
  const wide = filenameHarness(windowed);
  await wide.load(true);
  assert.deepEqual(Array.from(wide.shelf.filenameMatches('067'), match => match.label), ['before-window-067.png']);
  wide.$('shelfResults').scrollTop = 200; // viewport begins at index 8
  assert.deepEqual(Array.from(wide.shelf.filenameMatches('067'), match => match.label), ['after-window-067.png']);
});

test('filenameMatches works after a streaming recent page finishes', async () => {
  const finalItems = [
    row('stream-067.png', streamItemPatch({mtime:50})),
    row('stream-other.png', streamItemPatch({mtime:49})),
  ];
  const h = filenameHarness(finalItems);
  h.get = name => name === 'sources'
    ? {items:h.sources, recent_stream:1, instance:'local'} : undefined;
  const requests = [];
  h.fetch = async (url, options) => {
    const response = controlledStream(options.signal);
    requests.push({url, options, response});
    return response.response;
  };
  const loading = h.load(true);
  await waitFor(() => requests.length === 1, 'recent stream request');
  assert.equal(requests[0].url, '/api/gallery/recent');
  requests[0].response.push(streamPage(finalItems));
  requests[0].response.close();
  await loading;

  const matches = h.shelf.filenameMatches('067');
  assert.deepEqual(Array.from(matches, match => match.label), ['stream-067.png']);
  await matches[0].run();
  assert.equal(h.$('shelfLightbox').open, true);
  assert.equal(h.$('shelfDetailName').textContent, 'stream-067.png');
});

test('filename match opens the same full viewer range as a card and crosses the old 57 boundary', async () => {
  const items = Array.from({length:78}, (_, index) => row(`card-${100 + index}.png`));
  items[8] = row('g5roll_scroll_067_cobalt_halo.png');
  const h = filenameHarness(items);
  await h.load(true);

  await h.frame(8).click();
  assert.equal(h.$('shelfPosition').textContent, '9 / 78');
  h.$('shelfClose').click();

  h.$('shelfResults').scrollTop = 1900; // viewport begins at index 76; search wraps to index 8
  const matches = h.shelf.filenameMatches('067');
  assert.deepEqual(Array.from(matches, match => match.label), ['g5roll_scroll_067_cobalt_halo.png']);
  await matches[0].run();
  assert.equal(h.$('shelfLightbox').open, true);
  assert.equal(h.$('shelfPosition').textContent, '9 / 78');
  for (let step = 0; step < 49; step++) await h.$('shelfNext').onclick();
  assert.equal(h.$('shelfPosition').textContent, '58 / 78');
  assert.equal(h.$('shelfDetailName').textContent, 'card-157.png');
});
