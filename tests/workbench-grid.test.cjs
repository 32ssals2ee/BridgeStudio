const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {columns, readLayout, mergeRows, project, pack, relocate, resize, resizedRows} = require('../web/static/workbench-grid.js');

function check(rows, count) {
  const height = pack(rows, count);
  for (const row of rows) {
    assert.ok(row.x >= 0 && row.x + row.w <= count);
    assert.ok(row.y >= 0 && row.y + row.h <= height);
    for (const other of rows) {
      if (other === row || row.x >= other.x + other.w || other.x >= row.x + row.w) continue;
      assert.ok(row.y + row.h + 12 <= other.y || other.y + other.h + 12 <= row.y);
    }
  }
  return height;
}

const cards = [
  {id:'prompt', w:8, x:0, medium:{w:6, x:0}},
  {id:'output', w:4, x:8, medium:{w:6, x:6}},
  {id:'seed', w:6, medium:{x:0}},
  {id:'style', w:6, medium:{x:6}}
];

function measured(width, saved = []) {
  const rows = project(cards, saved, width);
  rows.forEach((row, i) => { row.h = [322, 104, 65, 43][i]; });
  check(rows, columns(width));
  return rows;
}

test('natural heights compact independently and extra narrow cards fill the shortest column', () => {
  const rows = measured(920);
  assert.deepEqual(rows.map(({x,w,y}) => [x,w,y]), [[0,8,0], [8,4,0], [0,6,334], [6,6,334]]);
  rows[0].h = 42;
  assert.equal(check(rows, 12), 159);
  assert.equal(rows[2].y, 54);
  const narrow = [...rows.slice(0, 2), {id:'small', w:4, h:100}];
  narrow[0].h = 450;
  check(narrow, 12);
  assert.equal(narrow[2].x, 8);
  assert.equal(narrow[2].y, 116);
  assert.equal(pack([], 12), 0);
});

test('breakpoints refer to the container, and minimum pixel widths round up to the next track', () => {
  assert.deepEqual([319,519,520,779,780,1380].map(columns), [1,1,6,6,12,12]);
  assert.deepEqual(measured(520).map(row => row.w), [3,3,3,3]);
  assert.deepEqual(measured(385).map(row => row.w), [1,1,1,1]);
  assert.deepEqual(measured(780).map(row => row.w), [8,4,6,6]);
  const [row] = project([{id:'p', x:11, w:2, minPx:310}], [], 850);
  assert.equal(row.w, 5);
  assert.equal(row.x, 7);
});

test('move previews exchange equal lanes and insert above or below unequal heights without changing the origin', () => {
  const rows = measured(660);
  const original = structuredClone(rows);
  const exchanged = relocate(rows, rows[0], 3, 0);
  check(exchanged, 6);
  assert.equal(exchanged.find(row => row.id === 'prompt').x, 3);
  assert.equal(exchanged.find(row => row.id === 'output').x, 0);
  const down = relocate(rows, rows[0], 0, 330);
  check(down, 6);
  const seed = down.find(row => row.id === 'seed');
  assert.equal(seed.y, 0);
  const prompt = down.find(row => row.id === 'prompt');
  assert.equal(prompt.y, seed.h + 12);
  const up = relocate(down, prompt, 0, 0);
  check(up, 6);
  assert.equal(up.find(row => row.id === 'prompt').y, 0);
  assert.deepEqual(rows, original);
});

test('a wide console card and its narrow neighbour stay together above unrelated stacked rows', () => {
  const rows = Array.from({length:4}, (_, index) => ({id:'left' + index, x:0, w:8, h:326}));
  rows.push({id:'side', x:8, w:4, h:180});
  check(rows, 12);
  const moved = relocate(rows, rows[0], 4, 2);
  check(moved, 12);
  assert.deepEqual(moved.slice(0, 2).map(({id, x, y}) => [id, x, y]), [['side',0,0], ['left0',4,0]]);
  assert.equal(moved[2].y, 338);
});

test('a tall card can be dropped between two short cards using their headers', () => {
  const rows = [570,50,50,50].map((h, id) => ({id, h, x:0, w:1}));
  check(rows, 1);
  const moved = relocate(rows, rows[0], 0, rows[1].y);
  check(moved, 1);
  assert.deepEqual(moved.map(row => row.id), [1,0,2,3]);
});

test('resizing clamps to card and viewport bounds and preserves automatic height on a horizontal gesture', () => {
  const [first, second] = measured(920);
  const narrow = resize(first, 12, -20, 0, 322);
  assert.equal(narrow.w, first.min);
  assert.equal(narrow.height, null);
  assert.equal(resize(first, 12, 20, 3, 322).height, 346);
  assert.equal(resize(first, 12, 20, -99, 322).height, 80);
  assert.equal(resize(second, 12, 20, 0, 104).w, 12 - second.x);
  const wider = resize(second, 12, -3, 0, 104, 'left');
  assert.deepEqual([wider.x, wider.w], [5, 7]);
  const result = resizedRows([first, second], second, wider);
  check(result, 12);
  assert.equal(result[0].id, second.id);
  assert.equal(result[1].y, 116);
  assert.equal(first.y, 0);
});

test('persisted geometry round trips separately by breakpoint and retains temporarily absent cards', () => {
  const rows = measured(1080);
  const saved = mergeRows([], rows);
  const next = mergeRows(saved, [{...rows[2], height:185}, rows[0], rows[3]]);
  assert.deepEqual(next.map(row => row.id), ['seed', 'output', 'prompt', 'style']);
  assert.deepEqual(next[1], saved[1]);
  const state = readLayout(JSON.stringify({version:1, hidden:['output'], views:{12:next, 1:mergeRows([], measured(370))}}));
  assert.deepEqual(state.views[12], next);
  assert.deepEqual(state.hidden, ['output']);
  assert.equal(project(cards, state.views[12], 1100)[0].height, 185);
  assert.equal(project(cards, state.views[1], 370)[0].height, null);
  assert.deepEqual(Object.keys(next[0]), ['id','x','w','height']);
});

test('old and malformed browser values fall back to defaults and mixed records salvage valid cards', () => {
  const empty = {version:1, hidden:[], views:{}};
  for (const raw of [null, '', '[]', 'null', '{', '{"version":2}', '{"version":1,"views":false}']) {
    assert.deepEqual(readLayout(raw), empty);
  }
  const raw = {version:1, hidden:['x','x',null,2], views:{6:[
    null, {id:'x',x:0,w:-1}, {id:'y',x:1,w:6}, {id:'z',x:false,w:3},
    {id:'__proto__', x:0, w:6, height:999999}, {id:'__proto__', x:1, w:1}
  ]}};
  const recovered = readLayout(JSON.stringify(raw));
  assert.deepEqual(recovered.hidden, ['x']);
  assert.deepEqual(recovered.views[6], [{id:'__proto__', x:0, w:6, height:4096}]);
});

test('all lanes remain disjoint through repeated drag, resize, save and reload', () => {
  for (const width of [318, 520, 710, 780, 1320]) {
    const count = columns(width);
    let rows = measured(width);
    for (let i = 0; i < 36; i++) {
      const picked = rows[i % rows.length];
      const x = (i * 5) % (count - picked.w + 1);
      rows = relocate(rows, picked, x, (i * 31) % 490);
      rows[0] = resize(rows[0], count, i % 3 - 1, i % 4 - 2, rows[0].h);
      check(rows, count);
      rows = measured(width, mergeRows([], rows));
    }
  }
});

function browser(storage, initialKey = 'test') {
  class Element extends EventTarget {
    constructor() {
      super();
      this.children = [];
      this.dataset = {};
      this.style = {setProperty(){}, removeProperty(){}};
      const classes = new Set();
      this.classList = {
        add: name => classes.add(name), remove: name => classes.delete(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
        contains: name => classes.has(name)
      };
    }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    get clientWidth() { return this.width ?? 920; }
    get offsetHeight() { return 70; }
    getBoundingClientRect() { return {top:0, left:0}; }
    setAttribute(name, value) { this[name] = value; }
    focus() {}
    matches() { return false; }
    setPointerCapture(id) { this.captured = id; }
    hasPointerCapture(id) { return this.captured === id; }
    releasePointerCapture() { this.captured = null; }
    scrollIntoView() {}
    pointer(type, x) {
      this.dispatchEvent(Object.assign(new Event(type), {pointerId:1, clientX:x, clientY:16}));
    }
  }
  class Observer { observe() {} disconnect() {} }
  const node = () => new Element();
  const window = Object.assign(new EventTarget(), {localStorage:storage, BridgeHelp:{button:node}, innerHeight:740});
  const document = {createElement:node, scrollingElement:node()};
  const source = fs.readFileSync(require.resolve('../web/static/workbench-grid.js'), 'utf8');
  vm.runInNewContext(source, {
    window, document, AbortController, DOMException, ResizeObserver:Observer, MutationObserver:Observer,
    requestAnimationFrame: () => 1, cancelAnimationFrame() {}
  });
  const host = node(), toolbar = node();
  const items = cards.map(item => ({...item, label:item.id, node:node()}));
  const mount = (key = initialKey) => window.WorkbenchGrid.mount(host, {toolbar, items, key});
  const api = mount();
  toolbar.children[0].onclick();
  const tile = () => host.children[0];
  const handle = () => tile().children[0].children[0];
  const hide = () => tile().children[0].children[1].onclick();
  return {window, host, toolbar, mount, api, tile, handle, hide, items, node};
}

function control(toolbar, className) {
  return toolbar.children.find(node => String(node.className).split(/\s+/).includes(className));
}

function tileFor(host, id) {
  return host.children.find(node => node.dataset.wbId === id);
}

function layoutSnapshot(host) {
  return Object.fromEntries(cards.map(({id}) => {
    const tile = tileFor(host, id);
    return [id, {
      left:tile.style.left,
      top:tile.style.top,
      width:tile.style.width,
      height:tile.children[1].style.height,
      hidden:tile.classList.contains('wb-hidden')
    }];
  }));
}

test('named layouts snapshot each breakpoint, reset independently and survive workflow and module changes', () => {
  const key = 'bridge.workbench.v1/test';
  const views = {};
  for (const count of [1,6,12]) views[count] = [{id:'prompt', x:0, w:count, height:100+count}];
  const legacy = JSON.stringify({version:1, hidden:['output'], views});
  const data = new Map([[key, legacy]]);
  const {window, host, toolbar, mount, tile, hide, items, node} = browser({
    getItem:id=>data.get(id), setItem:(id, raw)=>data.set(id, raw)
  });
  const controls = () => toolbar.children.find(node=>node.className === 'wb-presets').children;
  const saved = () => JSON.parse(data.get(key));
  assert.equal(data.get(key), legacy);
  const [picker, name, store] = controls();
  name.value = '  工作  区 ';
  store.onclick();
  assert.equal(picker.value, '工作  区');
  const [snapshot] = saved().presets;
  assert.deepEqual(snapshot.hidden, ['output']);
  for (const count of [1,6,12]) assert.deepEqual(snapshot.views[count][0], views[count][0]);
  hide();
  assert.deepEqual(saved().presets, [snapshot]);
  const before = data.get(key);
  window.confirm = () => false;
  store.onclick();
  assert.equal(data.get(key), before);
  toolbar.children[2].onclick();
  assert.deepEqual(saved().views, {});
  assert.deepEqual(saved().presets, [snapshot]);
  mount('other');
  assert.equal(controls()[0].disabled, true);
  items.splice(1,1);
  items.push({...items[0], id:'added', node:node()});
  const api = mount();
  const [choice, input, save, remove] = controls();
  choice.value = snapshot.name;
  choice.onchange();
  assert.deepEqual(saved().hidden, []);
  assert.equal(host.children[items.length-1].classList.contains('wb-hidden'), false);
  for (const [width,count] of [[360,1],[600,6],[1000,12]]) {
    host.width = width;
    api.refresh();
    assert.equal(tile().children[1].style.height, (100+count)+'px');
  }
  assert.deepEqual(saved().presets, [snapshot]);
  hide();
  window.confirm = () => true;
  save.onclick();
  assert.deepEqual(saved().presets[0].hidden, ['prompt']);
  input.value = '__proto__';
  save.onclick();
  window.confirm = () => false;
  remove.onclick();
  assert.equal(saved().presets.length, 2);
  window.confirm = () => true;
  remove.onclick();
  assert.deepEqual(saved().presets.map(p=>p.name), [snapshot.name]);
  assert.ok(tile().classList.contains('wb-hidden'));
});

test('malformed presets are isolated and a concurrent edit wins over a stale confirmation', () => {
  const valid = {name:'一', hidden:['prompt'], views:{6:[null]}};
  let raw = JSON.stringify({version:1, presets:[null, {}, {name:'x',views:3}, valid]});
  const {window, toolbar, tile} = browser({getItem:()=>raw, setItem:(key,data)=>{raw=data;}});
  const [picker, name, save] = toolbar.children[3].children;
  assert.equal(picker.children.length, 2);
  name.value = '一';
  const next = JSON.stringify({version:1, hidden:['prompt'], presets:[{...valid,name:'二'}]});
  window.confirm = () => {raw = next; return true;};
  save.onclick();
  assert.equal(raw, next);
  assert.equal(picker.children[1].value, '二');
  assert.ok(tile().classList.contains('wb-hidden'));
  assert.match(toolbar.children.at(-1).textContent, /其他窗口/);
});

test('a disabled or full browser store keeps hidden fields connected through a redraw and recovers on the next successful save', () => {
  for (const name of ['SecurityError', 'QuotaExceededError']) {
    const values = new Map();
    let readable = name !== 'SecurityError';
    const storage = {
      getItem(key) {
        if (!readable) throw new DOMException('disabled', 'SecurityError');
        return values.get(key);
      },
      setItem() { throw new DOMException('unavailable', name); }
    };
    const {mount, hide, tile, items, toolbar} = browser(storage);
    hide();
    const [,input,save] = toolbar.children[3].children;
    input.value = '临时';
    save.onclick();
    const api = mount();
    assert.equal(toolbar.children[3].children[0].children[1].value, '临时');
    assert.equal(tile().classList.contains('wb-hidden'), true);
    assert.equal(tile().children[1].children[0], items[0].node);
    assert.ok(!tile().hidden);
    assert.match(toolbar.children.at(-1).textContent, /仅本次/);
    storage.setItem = (key, raw) => values.set(key, JSON.parse(raw));
    readable = true;
    api.reveal('prompt');
    assert.equal(tile().classList.contains('wb-hidden'), false);
    assert.deepEqual([...values.values()][0].hidden, []);
    assert.deepEqual([...values.values()][0].presets[0].hidden, ['prompt']);
    assert.equal(toolbar.children.at(-1).textContent, '');
  }
});

test('pointer cancellation, escape, lost capture and redraw roll back; a completed drop survives reopening', () => {
  const data = new Map();
  const {window, host, mount, handle, tile, toolbar} = browser({
    getItem:key => data.get(key), setItem:(key, value) => data.set(key, value)
  });
  function drag() {
    const button = handle();
    button.onpointerdown({currentTarget:button, clientX:30, clientY:16, button:0, pointerId:1, isPrimary:true});
    button.pointer('pointermove', 330);
    assert.ok(host.classList.contains('wb-dragging'));
    return button;
  }
  for (const type of ['pointercancel','lostpointercapture','Escape','remount']) {
    const button = drag();
    if (type === 'Escape') window.dispatchEvent(Object.assign(new Event('keydown'), {key:'Escape'}));
    else if (type === 'remount') mount();
    else button.pointer(type, 330);
    button.pointer('pointerup', 330);
    assert.equal(host.classList.contains('wb-dragging'), false);
    assert.equal(data.size, 0);
    assert.equal(tile().style.left, '0px');
  }
  drag().pointer('pointerup', 330);
  assert.equal(data.size, 1);
  const position = tile().style.left;
  assert.notEqual(position, '0px');
  mount('other');
  assert.equal(tile().style.left, '0px');
  mount();
  assert.equal(tile().style.left, position);
  toolbar.children[2].onclick();
  assert.equal(tile().style.left, '0px');
});

test('focus mode shows one full-width natural module without touching saved layout, presets or hidden list', () => {
  const key = ['bridge', 'workbench', 'v1'].join('.') + '/test';
  const saved = {
    version:1, hidden:['output'],
    views:{12:[{id:'prompt', x:0, w:8, height:120}, {id:'seed', x:8, w:4, height:null}]},
    presets:[{name:'工作', hidden:['output'], views:{12:[{id:'prompt', x:0, w:8, height:120}]}}]
  };
  const data = new Map([[key, JSON.stringify(saved)]]);
  const {host, toolbar, mount, items} = browser({
    getItem:id=>data.get(id), setItem:(id, raw)=>data.set(id, raw)
  });
  const picker = toolbar.children[4];
  const exit = toolbar.children[5];
  toolbar.children[0].onclick();
  assert.equal(host.classList.contains('wb-editing'), false);
  const tile = id => host.children.find(node => node.dataset.wbId === id);
  const visible = () => [...host.children].filter(node => node.dataset.wbId && !node.classList.contains('wb-hidden'));
  assert.equal(tile('output').classList.contains('wb-hidden'), true);
  const hiddenOption = picker.children.find(option => option.value === 'output');
  assert.equal(hiddenOption.disabled, false);
  picker.value = 'output';
  picker.onchange();
  assert.equal(host.classList.contains('wb-focused'), true);
  assert.equal(host.dataset.wbFocus, 'output');
  assert.deepEqual(visible().map(node => node.dataset.wbId), ['output']);
  assert.equal(tile('output').classList.contains('wb-hidden'), false);
  assert.equal(tile('output').style.left, '0px');
  assert.equal(tile('output').style.width, '920px');
  assert.equal(tile('output').style.height, '210px');
  assert.equal(host.style.height, '210px');
  const body = tile('output').children[1];
  assert.equal(body.classList.contains('wb-fixed'), false);
  assert.equal(body.style.height, '');
  assert.equal(toolbar.children[0].hidden, true);
  assert.equal(toolbar.children[2].hidden, true);
  assert.equal(toolbar.children[3].hidden, true);
  assert.equal(picker.hidden, false);
  assert.equal(exit.hidden, false);
  assert.equal(data.get(key), JSON.stringify(saved));
  exit.onclick();
  assert.equal(host.classList.contains('wb-focused'), false);
  assert.equal(host.dataset.wbFocus, '');
  assert.equal(tile('output').classList.contains('wb-hidden'), true);
  assert.equal(toolbar.children[0].hidden, false);
  assert.equal(toolbar.children[3].hidden, true);
  assert.equal(exit.hidden, true);
  assert.equal(picker.value, '');
  assert.equal(data.get(key), JSON.stringify(saved));
  // A reveal from a shortcut or preset while focused only redirects the temporary view.
  picker.value = 'prompt';
  picker.onchange();
  const api = mount();
  assert.equal(host.dataset.wbFocus, 'prompt');
  api.reveal('seed');
  assert.equal(host.dataset.wbFocus, 'seed');
  assert.deepEqual(visible().map(node => node.dataset.wbId), ['seed']);
  assert.equal(data.get(key), JSON.stringify(saved));
  api.reveal('output');
  assert.equal(host.dataset.wbFocus, 'output');
  assert.equal(data.get(key), JSON.stringify(saved));
  // Removing a focused module is a target disappearance and falls back to normal layout.
  items.splice(1, 1);
  mount();
  assert.equal(host.classList.contains('wb-focused'), false);
  assert.equal(host.dataset.wbFocus, '');
  assert.equal(data.get(key), JSON.stringify(saved));
});

test('focus survives same-key remount, resets on workflow change, and drops inactive or missing targets', () => {
  const data = new Map();
  const {host, toolbar, mount, items} = browser({
    getItem:id=>data.get(id), setItem:(id, raw)=>data.set(id, raw)
  });
  const picker = () => toolbar.children[4];
  toolbar.children[0].onclick();
  assert.equal(host.classList.contains('wb-editing'), false);
  const tile = id => host.children.find(node => node.dataset.wbId === id);
  const focus = id => { picker().value = id; picker().onchange(); };
  focus('prompt');
  assert.equal(host.dataset.wbFocus, 'prompt');
  mount('test');
  assert.equal(host.classList.contains('wb-focused'), true);
  assert.equal(host.dataset.wbFocus, 'prompt');
  assert.equal(tile('prompt').style.width, '920px');
  assert.equal(tile('prompt').classList.contains('wb-hidden'), false);
  assert.equal(host.classList.contains('wb-editing'), false);
  assert.equal(picker().hidden, false);
  assert.equal(toolbar.children[0].hidden, true);
  const other = mount('other');
  assert.equal(host.classList.contains('wb-focused'), false);
  assert.equal(host.dataset.wbFocus, '');
  focus('prompt');
  items[0].node.style.display = 'none';
  other.refresh();
  assert.equal(host.classList.contains('wb-focused'), false);
  assert.equal(picker().children.find(option => option.value === 'prompt').disabled, true);
  assert.equal(picker().children.find(option => option.value === 'prompt').hidden, true);
  items[0].node.style.display = '';
  other.refresh();
  focus('prompt');
  assert.equal(host.dataset.wbFocus, 'prompt');
  toolbar.children[0].onclick();
  assert.equal(host.classList.contains('wb-editing'), true);
  assert.equal(picker().hidden, true);
  assert.equal(toolbar.children[3].hidden, false);
  toolbar.children[0].onclick();
  assert.equal(picker().hidden, false);
  assert.equal(data.size, 0);
});

test('a preset saved while a module is hidden restores default lane order at 1, 6 and 12 columns', () => {
  const data = new Map();
  const {host, toolbar, api} = browser({
    getItem:key => data.get(key),
    setItem:(key, raw) => data.set(key, raw)
  }, 'params/default-order');
  host.width = 1280;
  api.refresh();
  tileFor(host, 'prompt').children[0].children[1].onclick();
  const [picker, name, save] = control(toolbar, 'wb-presets').children;
  name.value = '工作';
  save.onclick();
  control(toolbar, 'wb-reset').onclick();
  for (const [width, count] of [[360, 1], [600, 6], [1280, 12]]) {
    picker.value = '工作';
    picker.onchange();
    host.width = width;
    api.refresh();
    const chip = control(toolbar, 'wb-shelf').children.find(node => node.textContent === 'prompt');
    assert.ok(chip, count + ' 栏应保留隐藏模块的恢复入口');
    chip.onclick();
    const prompt = tileFor(host, 'prompt');
    const output = tileFor(host, 'output');
    const seed = tileFor(host, 'seed');
    const style = tileFor(host, 'style');
    assert.equal(prompt.style.top, '0px', count + ' 栏恢复后提示词不应漂移到末尾');
    assert.equal(prompt.style.left, '0px');
    const stride = (width + 12) / count;
    if (count === 12) {
      assert.equal(output.style.top, '0px');
      assert.equal(output.style.left, (8 * stride) + 'px');
      assert.equal(seed.style.top, '222px');
      assert.equal(style.style.top, '222px');
    } else if (count === 6) {
      assert.equal(output.style.top, '0px');
      assert.equal(output.style.left, (3 * stride) + 'px');
      assert.equal(seed.style.top, '222px');
      assert.equal(seed.style.left, '0px');
      assert.equal(style.style.top, '222px');
      assert.equal(style.style.left, (3 * stride) + 'px');
    } else {
      assert.equal(output.style.top, '222px');
      assert.equal(seed.style.top, '444px');
      assert.equal(style.style.top, '666px');
    }
  }
});

test('moving visible cards at another breakpoint does not lose a hidden card slot', () => {
  for (const [width, count, key] of [[360, 1, 'ArrowDown'], [600, 6, 'ArrowLeft'], [1280, 12, 'ArrowLeft']]) {
    const data = new Map();
    const {host, toolbar, api} = browser({
      getItem:id => data.get(id),
      setItem:(id, raw) => data.set(id, raw)
    }, 'params/hidden-slot-' + count);
    host.width = 1280;
    api.refresh();
    tileFor(host, 'prompt').children[0].children[1].onclick();
    host.width = width;
    api.refresh();
    tileFor(host, 'output').children[0].children[0].onkeydown({
      key, preventDefault(){}, stopPropagation(){}
    });
    const chip = control(toolbar, 'wb-shelf').children.find(node => node.textContent === 'prompt');
    chip.onclick();
    assert.equal(tileFor(host, 'prompt').style.top, '0px', count + ' 栏修改其他卡片后隐藏项不应漂移');
    assert.equal(tileFor(host, 'prompt').style.left, '0px');
  }
});

test('hiding another module at another breakpoint keeps the earlier hidden module slot', () => {
  for (const [width, count] of [[360, 1], [600, 6]]) {
    const data = new Map();
    const {host, toolbar, api} = browser({
      getItem:id => data.get(id),
      setItem:(id, raw) => data.set(id, raw)
    }, 'params/multi-hidden-' + count);
    host.width = 1280;
    api.refresh();
    tileFor(host, 'prompt').children[0].children[1].onclick();
    host.width = width;
    api.refresh();
    tileFor(host, 'output').children[0].children[1].onclick();
    const chip = control(toolbar, 'wb-shelf').children.find(node => node.textContent === 'prompt');
    chip.onclick();
    assert.equal(tileFor(host, 'prompt').style.top, '0px', count + ' 栏再次隐藏后前一项不应漂移');
    assert.equal(tileFor(host, 'prompt').style.left, '0px');
  }
});

test('a legacy preset that omitted a hidden module restores it to its natural slot', () => {
  const key = 'params/legacy-hidden-preset';
  const storageKey = ['bridge', 'workbench', 'v1'].join('.') + '/' + key;
  const legacy = JSON.stringify({
    version:1,
    hidden:[],
    views:{},
    presets:[{
      name:'旧工作',
      hidden:['prompt'],
      views:{12:[
        {id:'output', x:8, w:4, height:null},
        {id:'seed', x:0, w:6, height:null},
        {id:'style', x:6, w:6, height:null}
      ]}
    }]
  });
  const data = new Map([[storageKey, legacy]]);
  const {host, toolbar} = browser({
    getItem:id => data.get(id), setItem:(id, raw) => data.set(id, raw)
  }, key);
  host.width = 1280;
  const [picker] = control(toolbar, 'wb-presets').children;
  picker.value = '旧工作';
  picker.onchange();
  const chip = control(toolbar, 'wb-shelf').children.find(node => node.textContent === 'prompt');
  chip.onclick();
  assert.equal(tileFor(host, 'prompt').style.top, '0px');
  assert.equal(tileFor(host, 'prompt').style.left, '0px');
  assert.equal(tileFor(host, 'output').style.top, '0px');
  assert.equal(tileFor(host, 'seed').style.top, '222px');
  assert.equal(tileFor(host, 'style').style.top, '222px');
});

test('a keyboard-fixed height survives hiding and restoring a named preset at each breakpoint', () => {
  for (const [width, count] of [[360, 1], [600, 6], [1280, 12]]) {
    const data = new Map();
    const {host, toolbar, api} = browser({
      getItem:key => data.get(key),
      setItem:(key, raw) => data.set(key, raw)
    }, 'params/fixed-height-' + count);
    host.width = width;
    api.refresh();
    const resize = tileFor(host, 'prompt').children[2].children[2];
    resize.onkeydown({key:'ArrowDown', preventDefault(){}, stopPropagation(){}});
    assert.equal(tileFor(host, 'prompt').children[1].style.height, '86px');
    const expected = layoutSnapshot(host);
    tileFor(host, 'prompt').children[0].children[1].onclick();
    const [picker, name, save] = control(toolbar, 'wb-presets').children;
    name.value = '固定高度';
    save.onclick();
    control(toolbar, 'wb-reset').onclick();
    picker.value = '固定高度';
    picker.onchange();
    const chip = control(toolbar, 'wb-shelf').children.find(node => node.textContent === 'prompt');
    chip.onclick();
    assert.deepEqual(layoutSnapshot(host), expected, count + ' 栏恢复应保持键盘设置的高度');
  }
});

test('a hidden fixed-height module keeps its explicit lane order and size through preset save, reset and reveal', () => {
  const key = 'params/fixed-height-order';
  const views = {
    1:[
      {id:'output', x:0, w:1, height:180},
      {id:'style', x:0, w:1, height:null},
      {id:'prompt', x:0, w:1, height:140},
      {id:'seed', x:0, w:1, height:null}
    ],
    6:[
      {id:'seed', x:0, w:3, height:120},
      {id:'prompt', x:3, w:3, height:160},
      {id:'output', x:0, w:3, height:null},
      {id:'style', x:3, w:3, height:200}
    ],
    12:[
      {id:'prompt', x:4, w:8, height:150},
      {id:'output', x:0, w:4, height:90},
      {id:'seed', x:0, w:12, height:null},
      {id:'style', x:8, w:4, height:220}
    ]
  };
  const storageKey = ['bridge', 'workbench', 'v1'].join('.') + '/' + key;
  const data = new Map([[storageKey, JSON.stringify({version:1, hidden:[], views})]]);
  const {host, toolbar, api} = browser({
    getItem:id => data.get(id), setItem:(id, raw) => data.set(id, raw)
  }, key);
  const expected = {};
  for (const [width, count] of [[360,1], [600,6], [1280,12]]) {
    host.width = width;
    api.refresh();
    expected[count] = layoutSnapshot(host);
  }
  host.width = 1280;
  api.refresh();
  tileFor(host, 'prompt').children[0].children[1].onclick();
  const [picker, name, save] = control(toolbar, 'wb-presets').children;
  name.value = '固定高度';
  save.onclick();
  control(toolbar, 'wb-reset').onclick();
  for (const [width, count] of [[360,1], [600,6], [1280,12]]) {
    picker.value = '固定高度';
    picker.onchange();
    host.width = width;
    api.refresh();
    assert.equal(tileFor(host, 'prompt').classList.contains('wb-hidden'), true);
    const chip = control(toolbar, 'wb-shelf').children.find(node => node.textContent === 'prompt');
    chip.onclick();
    assert.deepEqual(layoutSnapshot(host), expected[count], count + ' 栏恢复应保持原顺序和固定高度');
  }
});

test('a store that becomes writable before it is readable refuses to overwrite existing presets', () => {
  const key = 'params/write-only-recovery';
  const storageKey = ['bridge', 'workbench', 'v1'].join('.') + '/' + key;
  const original = JSON.stringify({
    version:1,
    hidden:['output'],
    views:{12:[{id:'prompt', x:0, w:8, height:120}]},
    presets:[{name:'工作', hidden:['output'], views:{12:[{id:'prompt', x:0, w:8, height:120}]}}]
  });
  const values = new Map([[storageKey, original]]);
  let readable = false;
  let writable = false;
  let writes = 0;
  const storage = {
    getItem(id) {
      if (!readable) throw new DOMException('blocked', 'SecurityError');
      return values.get(id);
    },
    setItem(id, raw) {
      writes++;
      if (!writable) throw new DOMException('blocked', 'SecurityError');
      values.set(id, raw);
    }
  };
  const {toolbar, mount, hide} = browser(storage, key);
  const api = mount(key);
  hide();
  const [, name, save] = control(toolbar, 'wb-presets').children;
  name.value = '临时';
  save.onclick();
  const recovered = mount(key);
  writable = true;
  const attempts = writes;
  recovered.reveal('prompt');
  assert.equal(values.get(storageKey), original);
  assert.equal(writes, attempts);
  assert.match(control(toolbar, 'wb-notice').textContent, /仅本次|无法.*保存/);
});

test('first read failure preserves stored presets and merges a newly named preset after recovery', () => {
  const key = 'params/read-recovery';
  const storageKey = ['bridge', 'workbench', 'v1'].join('.') + '/' + key;
  const saved = {
    version:1,
    hidden:['output'],
    views:{12:[{id:'prompt', x:0, w:8, height:120}]},
    presets:[{name:'工作', hidden:['output'], views:{12:[{id:'prompt', x:0, w:8, height:120}]}}]
  };
  const original = JSON.stringify(saved);
  const values = new Map([[storageKey, original]]);
  let available = false;
  const storage = {
    getItem(id) {
      if (!available) throw new DOMException('blocked', 'SecurityError');
      return values.get(id);
    },
    setItem(id, raw) {
      if (!available) throw new DOMException('blocked', 'SecurityError');
      values.set(id, raw);
    }
  };
  const {host, toolbar, mount, hide} = browser(storage, key);
  const first = mount(key);
  hide();
  const [, name, save] = control(toolbar, 'wb-presets').children;
  name.value = '临时';
  save.onclick();
  assert.match(control(toolbar, 'wb-notice').textContent, /仅本次/);
  const recovered = mount(key);
  available = true;
  recovered.reveal('prompt');
  const merged = JSON.parse(values.get(storageKey));
  assert.deepEqual(merged.presets.map(entry => entry.name).sort(), ['临时', '工作'].sort());
  assert.deepEqual(merged.presets.find(entry => entry.name === '工作'), saved.presets[0]);
  assert.deepEqual(merged.presets.find(entry => entry.name === '临时').hidden, ['prompt']);
  assert.deepEqual(merged.hidden, saved.hidden);
  assert.deepEqual(merged.views, saved.views);
  assert.equal(tileFor(host, 'output').classList.contains('wb-hidden'), true);
  assert.equal(tileFor(host, 'prompt').classList.contains('wb-hidden'), false);
  assert.deepEqual(control(toolbar, 'wb-presets').children[0].children.map(option => option.value), ['', '工作', '临时']);
  assert.match(control(toolbar, 'wb-notice').textContent, /其他窗口/);
});

test('storage events cannot throw while local storage access is blocked', () => {
  const key = 'params/blocked-storage-event';
  const storageKey = ['bridge', 'workbench', 'v1'].join('.') + '/' + key;
  const {window, toolbar} = browser({
    getItem:() => null, setItem() {}
  }, key);
  Object.defineProperty(window, 'localStorage', {
    configurable:true,
    get() { throw new DOMException('blocked', 'SecurityError'); }
  });
  window.dispatchEvent(Object.assign(new Event('storage'), {
    key:storageKey, newValue:null, storageArea:{}
  }));
  assert.match(control(toolbar, 'wb-notice').textContent, /仅本次|无法.*保存/);
});

test('an unsaved write failure cannot overwrite a layout another window stored meanwhile', () => {
  const key = 'params/failed-then-external';
  const storageKey = ['bridge', 'workbench', 'v1'].join('.') + '/' + key;
  const values = new Map();
  let writable = true;
  const storage = {
    getItem:id => values.get(id),
    setItem(id, raw) {
      if (!writable) throw new DOMException('full', 'QuotaExceededError');
      values.set(id, raw);
    }
  };
  const {window, host, toolbar, api} = browser(storage, key);
  writable = false;
  tileFor(host, 'prompt').children[0].children[1].onclick();
  assert.match(control(toolbar, 'wb-notice').textContent, /仅本次/);
  const external = JSON.stringify({
    version:1, hidden:['output'], views:{12:[{id:'prompt', x:0, w:8, height:120}]}, presets:[]
  });
  values.set(storageKey, external);
  window.dispatchEvent(Object.assign(new Event('storage'), {
    key:storageKey, newValue:external, storageArea:storage
  }));
  assert.equal(tileFor(host, 'prompt').classList.contains('wb-hidden'), true);
  writable = true;
  api.reveal('prompt');
  assert.equal(values.get(storageKey), external);
  assert.match(control(toolbar, 'wb-notice').textContent, /其他窗口/);
  assert.equal(tileFor(host, 'output').classList.contains('wb-hidden'), true);
});

test('a same-named preset that could not be read initially is overwritten only after confirmation', () => {
  for (const allow of [false, true]) {
    const key = 'params/same-name-' + allow;
    const storageKey = ['bridge', 'workbench', 'v1'].join('.') + '/' + key;
    const original = JSON.stringify({
      version:1,
      hidden:['output'],
      views:{12:[{id:'prompt', x:0, w:8, height:120}]},
      presets:[{name:'工作', hidden:['output'], views:{12:[{id:'prompt', x:0, w:8, height:120}]}}]
    });
    const values = new Map([[storageKey, original]]);
    let available = false;
    const storage = {
      getItem(id) {
        if (!available) throw new DOMException('blocked', 'SecurityError');
        return values.get(id);
      },
      setItem(id, raw) {
        if (!available) throw new DOMException('blocked', 'SecurityError');
        values.set(id, raw);
      }
    };
    const {window, toolbar, mount, hide} = browser(storage, key);
    mount(key);
    hide();
    const [, name, save] = control(toolbar, 'wb-presets').children;
    name.value = '工作';
    save.onclick();
    const recovered = mount(key);
    available = true;
    let asked = 0;
    window.confirm = () => { asked++; return allow; };
    recovered.reveal('prompt');
    assert.ok(asked > 0, '恢复后遇到同名预设必须先确认');
    if (!allow) {
      assert.equal(values.get(storageKey), original);
    } else {
      const parsed = JSON.parse(values.get(storageKey));
      assert.deepEqual(parsed.presets.map(entry => entry.name), ['工作']);
      assert.deepEqual(parsed.presets[0].hidden, ['prompt']);
    }
  }
});

test('a stale window reloads the external layout with a conflict notice and clean storage events refresh', () => {
  const key = 'params/cross-window';
  const storageKey = ['bridge', 'workbench', 'v1'].join('.') + '/' + key;
  const initial = JSON.stringify({
    version:1, hidden:[], views:{12:[{id:'prompt', x:0, w:8, height:120}]}, presets:[]
  });
  let raw = initial;
  const {window, host, toolbar, api} = browser({
    getItem:() => raw, setItem:(id, next) => {raw = next;}
  }, key);
  const external = JSON.stringify({
    version:1,
    hidden:['output'],
    views:{12:[{id:'prompt', x:4, w:8, height:130}]},
    presets:[{name:'外部', hidden:[], views:{}}]
  });
  raw = external;
  tileFor(host, 'prompt').children[0].children[1].onclick();
  assert.equal(raw, external);
  assert.match(control(toolbar, 'wb-notice').textContent, /其他窗口/);
  assert.equal(tileFor(host, 'output').classList.contains('wb-hidden'), true);
  assert.equal(tileFor(host, 'prompt').classList.contains('wb-hidden'), false);
  const third = JSON.stringify({
    version:1,
    hidden:['seed'],
    views:{12:[{id:'prompt', x:0, w:12, height:140}]},
    presets:[{name:'第三窗', hidden:[], views:{}}]
  });
  raw = third;
  window.dispatchEvent(Object.assign(new Event('storage'), {
    key:storageKey, newValue:third, storageArea:window.localStorage
  }));
  api.refresh();
  assert.equal(tileFor(host, 'seed').classList.contains('wb-hidden'), true);
  assert.equal(tileFor(host, 'prompt').classList.contains('wb-hidden'), false);
  assert.equal(control(toolbar, 'wb-notice').textContent, '');
});
