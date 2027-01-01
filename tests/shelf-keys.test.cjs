'use strict';
// Synthetic DOM only: verifies gallery shortcut defaults, customization and settings capture.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const src = name => readFileSync(join(__dirname, '..', 'web', 'static', name), 'utf8');
const html = src('index.html');

class Element {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase(); this.id = id; this.textContent = ''; this.value = '';
    this.type = ''; this.disabled = false; this.className = ''; this.children = [];
    this.parentElement = null; this.attributes = {}; this.onclick = null;
    const classes = new Set();
    this.classList = {
      toggle: (name, on) => { if (on === undefined) { if (classes.has(name)) classes.delete(name); else classes.add(name); }
        else if (on) classes.add(name); else classes.delete(name); },
      contains: name => classes.has(name),
    };
  }
  append(...items) { for (const item of items) { item.parentElement = this; this.children.push(item); } }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  contains(node) { for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true; return false; }
  click() { if (!this.disabled && this.onclick) return this.onclick({target: this, preventDefault() {}}); }
  focus() { this.focused = true; }
  querySelectorAll(selector) {
    if (!selector.startsWith('button')) return [];
    const out = [];
    const walk = node => { for (const child of node.children) { if (child.tagName === 'BUTTON') out.push(child); walk(child); } };
    walk(this);
    return out;
  }
  find(pred, out = []) {
    for (const child of this.children) { if (pred(child)) out.push(child); out = child.find ? child.find(pred, out) : out; }
    return out;
  }
}

function harness(saved = null) {
  const store = new Map(saved == null ? [] : [['bridge.gallery.shortcuts.v1', saved]]);
  const localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
  const ids = {};
  for (const [, tag, id] of html.matchAll(/<(\w+)\b[^>]*?\bid="([^"]+)"/g)) ids[id] = new Element(tag, id);
  const docListeners = {};
  const winListeners = {};
  const doc = {
    getElementById: id => ids[id] || null,
    createElement: tag => new Element(tag),
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { const list = docListeners[type] || []; const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); },
  };
  const context = {
    document: doc, localStorage, URLSearchParams, JSON, Set, Map,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
    dispatchEvent(event) { for (const fn of winListeners[event.type] || []) fn(event); },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(src('shelf-keys.js'), context, {filename: 'shelf-keys.js'});
  const press = (event, capture = true) => {
    for (const fn of [...(docListeners[capture ? 'keydown' : 'keydown'] || [])]) fn({preventDefault() {}, stopPropagation() {}, isComposing: false, ...event});
  };
  return {api: context.GalleryShortcuts, doc, docListeners, winListeners, store, press, ids};
}

test('default bindings are numpad arrows and Delete, labels are readable, other actions stay unbound', () => {
  const h = harness(), api = h.api;
  assert.deepEqual({...api.keys()}, {
    prev: 'Numpad4', next: 'Numpad6', zoomIn: 'Numpad8', zoomOut: 'Numpad2',
    favorite: '', delete: 'Delete', zoomReset: 'Digit0', fullscreen: 'KeyG', close: '',
    rate1: 'Digit1', rate2: 'Digit2', rate3: 'Digit3', rate4: 'Digit4', rate5: 'Digit5',
  });
  assert.equal(api.label('Numpad4'), '小键盘 ←');
  assert.equal(api.label('Numpad6'), '小键盘 →');
  assert.equal(api.label('Numpad8'), '小键盘 ↑');
  assert.equal(api.label('Numpad2'), '小键盘 ↓');
  assert.equal(api.label('Delete'), 'Delete');
  assert.equal(api.label(''), '未设置');
  assert.equal(api.label('Ctrl+KeyF'), 'Ctrl + F');
  assert.equal(api.displayFor('favorite'), '未设置');
  assert.equal(api.displayFor('prev'), '小键盘 ←');
  assert.equal(api.actionForEvent({code: 'Numpad4', key: 'ArrowLeft'}), 'prev');
  assert.equal(api.actionForEvent({code: 'Numpad6', key: '6'}), 'next');
  assert.equal(api.actionForEvent({code: 'Delete', key: 'Delete'}), 'delete');
  assert.equal(api.actionForEvent({code: 'Numpad4', ctrlKey: true}), '');
  assert.equal(api.actionForEvent({key: 'Numpad2'}), 'zoomOut');
  assert.equal(api.actionForEvent({code: 'KeyG'}), 'fullscreen');
  assert.equal(api.actionForEvent({code:'ArrowRight'}), 'next');
  assert.equal(api.actionForEvent({code:'ArrowDown'}), 'zoomOut');
});

test('custom bindings validate, persist, conflict-check and reset cleanly', () => {
  const h = harness(), api = h.api, events = [];
  h.winListeners['bridge:shortcuts-changed'] = [e => events.push(e.detail)];
  const ok = api.setKey('favorite', 'KeyF');
  assert.equal(ok.ok, true); assert.equal(ok.combo, 'KeyF');
  assert.equal(api.keyFor('favorite'), 'KeyF');
  assert.equal(api.actionForEvent({code: 'KeyF'}), 'favorite');
  assert.ok(JSON.parse(h.store.get('bridge.gallery.shortcuts.v1')).keys.favorite === 'KeyF');
  assert.equal(events.length, 1);
  const conflict = api.setKey('zoomReset', 'KeyF');
  assert.equal(conflict.ok, false); assert.equal(conflict.reason, 'conflict'); assert.match(conflict.message, /收藏/);
  assert.equal(api.keyFor('zoomReset'), 'Digit0');
  assert.equal(api.setKey('close', 'Escape').reason, 'reserved');
  assert.equal(api.setKey('close', '').reason, 'invalid');
  assert.equal(api.clearKey('prev'), true);
  assert.equal(api.keyFor('prev'), '');
  assert.equal(api.actionForEvent({code: 'Numpad4'}), '');
  api.resetDefaults();
  assert.equal(h.store.has('bridge.gallery.shortcuts.v1'), false);
  assert.equal(api.keyFor('prev'), 'Numpad4');
  assert.equal(api.keyFor('favorite'), '');

  // A second load reads the saved map; malformed entries and duplicates are ignored.
  const saved = harness(JSON.stringify({version: 1, keys: {favorite: 'KeyG', zoomReset: 'Delete', close: 'Bogus+', prev: 'Escape'}}));
  assert.equal(saved.api.keyFor('favorite'), 'KeyG');
  assert.equal(saved.api.keyFor('delete'), 'Delete');
  assert.equal(saved.api.keyFor('zoomReset'), 'Digit0');
  assert.equal(saved.api.keyFor('prev'), 'Numpad4');
  const broken = harness('{bad json');
  assert.equal(broken.api.keyFor('prev'), 'Numpad4');
});

test('settings card renders rows, records keys, cancels capture and clears or resets rows', () => {
  const h = harness(), api = h.api;
  const host = h.ids.galleryShortcutList, status = h.ids.shortcutStatus, reset = h.ids.shortcutReset;
  const rows = () => host.children;
  assert.equal(rows().length, 14);
  const rowFor = label => rows().find(row => row.children[0].children[0].textContent === label);
  const keyButton = label => rowFor(label).children[1];
  assert.equal(keyButton('上一张').textContent, '小键盘 ←');
  assert.equal(keyButton('下一张').textContent, '小键盘 →');
  assert.equal(keyButton('放大').textContent, '小键盘 ↑');
  assert.equal(keyButton('缩小').textContent, '小键盘 ↓');
  assert.equal(keyButton('移入回收站').textContent, 'Delete');
  assert.equal(keyButton('收藏 / 取消收藏').textContent, '未设置');
  for (let score = 1; score <= 5; score++) {
    assert.equal(keyButton('评 ' + score + ' 分').textContent, String(score));
    assert.equal(rowFor('评 ' + score + ' 分').children[2].disabled, false);
  }
  assert.equal(rowFor('上一张').children[2].disabled, false);
  assert.equal(rowFor('收藏 / 取消收藏').children[2].disabled, true);

  // Capture a new key for favorite.
  keyButton('收藏 / 取消收藏').click();
  assert.match(status.textContent, /按下新的快捷键/);
  assert.equal(keyButton('收藏 / 取消收藏').textContent, '请按键…（Esc 取消）');
  h.press({key: 'F', code: 'KeyF'});
  assert.equal(api.keyFor('favorite'), 'KeyF');
  assert.match(status.textContent, /已把「收藏 \/ 取消收藏」设为 F/);
  assert.equal(keyButton('收藏 / 取消收藏').textContent, 'F');

  // Duplicate key is rejected and leaves both actions unchanged.
  keyButton('适应窗口').click();
  h.press({key: 'F', code: 'KeyF'});
  assert.match(status.textContent, /已用于/);
  assert.equal(api.keyFor('zoomReset'), 'Digit0');
  assert.equal(keyButton('适应窗口').textContent, '请按键…（Esc 取消）');

  // Esc cancels an active capture without changing bindings.
  h.press({key: 'Escape', code: 'Escape'});
  assert.equal(api.keyFor('zoomReset'), 'Digit0');
  assert.match(status.textContent, /已取消/);
  assert.equal(keyButton('适应窗口').textContent, '0');

  // Clicking elsewhere also cancels; Esc is reserved while recording.
  keyButton('关闭查看器').click();
  h.press({key: 'Escape', code: 'Escape', ctrlKey: false});
  assert.match(status.textContent, /已取消/);
  keyButton('关闭查看器').click();
  for (const fn of h.docListeners.click || []) fn({target: new Element('div')});
  assert.match(status.textContent, /已取消/);

  // Clear one row, then reset all defaults.
  rowFor('上一张').children[2].click();
  assert.equal(api.keyFor('prev'), '');
  assert.equal(keyButton('上一张').textContent, '未设置');
  assert.equal(rowFor('上一张').children[2].disabled, true);
  reset.click();
  assert.equal(api.keyFor('prev'), 'Numpad4');
  assert.equal(api.keyFor('favorite'), '');
  assert.equal(typeof reset.onclick, 'function');
});

test('rating defaults use Digit1 to Digit5 without taking Numpad or modifier shortcuts', () => {
  const h = harness(), api = h.api;
  const existingNumpad = {2: 'zoomOut', 4: 'prev'};
  for (let score = 1; score <= 5; score++) {
    assert.equal(api.keyFor('rate' + score), 'Digit' + score);
    assert.equal(api.label('Digit' + score), String(score));
    assert.equal(api.actionForEvent({code: 'Digit' + score, key: String(score)}), 'rate' + score);
    assert.equal(api.actionForEvent({code: 'Numpad' + score, key: String(score)}), existingNumpad[score] || '');
    assert.equal(api.actionForEvent({code: 'Digit' + score, ctrlKey: true}), '');
    assert.equal(api.actionForEvent({code: 'Digit' + score, altKey: true}), '');
  }
  assert.equal(api.actionForEvent({code: 'Digit0', key: '0'}), 'zoomReset');
  assert.equal(api.actionForEvent({code: 'KeyG', key: 'g'}), 'fullscreen');
});

test('rating bindings conflict with original actions and release their default digit when cleared', () => {
  const h = harness(), api = h.api;
  assert.equal(api.setKey('prev', 'Digit4').reason, 'conflict');
  assert.equal(api.keyFor('prev'), 'Numpad4');
  assert.equal(api.setKey('favorite', 'Digit3').reason, 'conflict');
  assert.equal(api.keyFor('favorite'), '');
  assert.equal(api.setKey('rate2', 'Numpad4').reason, 'conflict');
  assert.equal(api.keyFor('rate2'), 'Digit2');
  assert.equal(api.setKey('rate2', 'KeyF').ok, true);
  assert.equal(api.actionForEvent({code: 'KeyF', key: 'f'}), 'rate2');
  assert.equal(api.actionForEvent({code: 'Digit2'}), '');
  assert.equal(api.setKey('favorite', 'Digit2').ok, true);
  assert.equal(api.actionForEvent({code: 'Digit2'}), 'favorite');
  api.resetDefaults();
  assert.equal(api.actionForEvent({code: 'Digit2'}), 'rate2');
  assert.equal(api.keyFor('favorite'), '');
  assert.equal(api.setKey('rate1', 'Ctrl+Digit1').reason, 'reserved');
  assert.equal(api.setKey('rate1', 'Escape').reason, 'reserved');
});

test('legacy saved shortcuts gain rating defaults and duplicate repair keeps one valid owner', () => {
  const old = harness(JSON.stringify({version: 1, keys: {prev: 'KeyQ', favorite: 'KeyF'}}));
  assert.equal(old.api.keyFor('prev'), 'KeyQ');
  assert.equal(old.api.keyFor('favorite'), 'KeyF');
  for (let score = 1; score <= 5; score++) assert.equal(old.api.keyFor('rate' + score), 'Digit' + score);

  const duplicate = harness(JSON.stringify({version: 1, keys: {
    prev: 'Digit1', rate1: 'Digit1', zoomIn: 'Digit1', rate2: 'KeyZ', delete: '',
  }}));
  assert.equal(duplicate.api.keyFor('prev'), 'Digit1');
  assert.equal(duplicate.api.keyFor('rate1'), '');
  assert.equal(duplicate.api.keyFor('zoomIn'), 'Numpad8');
  assert.equal(duplicate.api.keyFor('rate2'), 'KeyZ');
  assert.equal(duplicate.api.keyFor('delete'), '');
});

test('rating settings capture conflicts, cancel and reset independently', () => {
  const h = harness(), api = h.api;
  const rowFor = label => h.ids.galleryShortcutList.children.find(row =>
    row.children[0].children[0].textContent === label);
  const keyButton = label => rowFor(label).children[1];
  keyButton('评 5 分').click();
  assert.equal(keyButton('评 5 分').focused, true);
  h.press({key: '1', code: 'Digit1'});
  assert.match(h.ids.shortcutStatus.textContent, /已用于「评 1 分」/);
  assert.equal(api.keyFor('rate5'), 'Digit5');
  h.press({key: 'Escape', code: 'Escape'});
  assert.match(h.ids.shortcutStatus.textContent, /已取消/);
  keyButton('评 4 分').click();
  h.press({key: 'r', code: 'KeyR'});
  assert.equal(api.keyFor('rate4'), 'KeyR');
  assert.equal(keyButton('评 4 分').textContent, 'R');
  rowFor('评 4 分').children[2].click();
  assert.equal(api.keyFor('rate4'), '');
  assert.equal(keyButton('评 4 分').textContent, '未设置');
  h.ids.shortcutReset.click();
  assert.equal(api.keyFor('rate4'), 'Digit4');
  assert.equal(api.keyFor('rate1'), 'Digit1');
});

test('rating digits and workbench shortcuts coexist without cross-group conflicts', () => {
  const h = harness(), api = h.api;
  if (typeof api.workbenchAction !== 'function') return;
  assert.equal(api.workbenchAction({code: 'Digit1', key: '1'}), '');
  assert.equal(api.actionForEvent({code: 'KeyK', ctrlKey: true}), '');
  assert.equal(api.setKey('favorite', 'Ctrl+KeyK').reason, 'conflict');
  assert.equal(api.setKey('gen', 'Digit2').reason, 'invalid');
  assert.equal(api.setKey('gen', 'Alt+Digit2').ok, true);
  assert.equal(api.keyFor('rate2'), 'Digit2');
  assert.equal(api.actionForEvent({code: 'Digit2'}), 'rate2');
  assert.equal(api.workbenchAction({code: 'Digit2', altKey: true}), 'gen');
});

test('reserved keys are rejected and blur/navigation cancels capture without hijacking input', () => {
  const h = harness(), api = h.api;
  for (const combo of ['Tab', 'Enter', 'Space', 'Ctrl+KeyW', 'Ctrl+KeyR', 'Alt+ArrowLeft', 'F5']) {
    const result = api.setKey('close', combo);
    assert.equal(result.ok, false, combo);
    assert.equal(result.reason, 'reserved', combo);
  }
  assert.equal(api.setKey('close', 'Delete').reason, 'conflict');
  const status = h.ids.shortcutStatus, host = h.ids.galleryShortcutList;
  const keyButton = label => host.children.find(row => row.children[0].children[0].textContent === label).children[1];
  keyButton('收藏 / 取消收藏').click();
  assert.equal(keyButton('收藏 / 取消收藏').focused, true);
  for (const fn of h.winListeners.blur || []) fn({type: 'blur'});
  assert.match(status.textContent, /已取消设置/);
  assert.equal(keyButton('收藏 / 取消收藏').textContent, '未设置');
  h.press({key: 'F', code: 'KeyF'});
  assert.equal(api.keyFor('favorite'), '');

  keyButton('收藏 / 取消收藏').click();
  h.doc.hidden = true;
  for (const fn of h.docListeners.visibilitychange || []) fn({type: 'visibilitychange'});
  assert.match(status.textContent, /已取消设置/);
  h.doc.hidden = false;
  h.press({key: 'F', code: 'KeyF'});
  assert.equal(api.keyFor('favorite'), '');

  keyButton('收藏 / 取消收藏').click();
  for (const fn of h.winListeners.popstate || []) fn({type: 'popstate'});
  assert.match(status.textContent, /已取消设置/);
  h.press({key: 'F', code: 'KeyF'});
  assert.equal(api.keyFor('favorite'), '');
});

test('workbench shortcuts require modifiers, persist, resolve aliases and reject cross-group conflicts', () => {
  const h = harness(), api = h.api;
  const press = (code, mods = {}) => ({code, key: code.startsWith('Key') ? code.slice(3).toLowerCase() : '',
    ctrlKey:false, altKey:false, metaKey:false, shiftKey:false, ...mods});
  assert.equal(api.workbenchAction(press('KeyK', {ctrlKey:true})), 'palette');
  assert.equal(api.workbenchAction(press('KeyK', {metaKey:true})), 'palette');
  assert.equal(api.workbenchAction(press('KeyK', {ctrlKey:true, altKey:true})), '');
  assert.equal(api.keyFor('gen'), '');
  assert.equal(api.setKey('gen', 'KeyG').reason, 'invalid');
  assert.equal(api.setKey('gen', 'Ctrl+Digit1').reason, 'reserved');
  assert.equal(api.setKey('gen', 'Ctrl+KeyU').ok, true);
  assert.equal(api.workbenchAction(press('KeyU', {ctrlKey:true})), 'gen');
  assert.equal(api.setKey('queue', 'Alt+KeyQ').ok, true);
  assert.equal(api.setKey('gal', 'Ctrl+Alt+KeyG').ok, true);
  assert.equal(api.workbenchAction(press('KeyQ', {altKey:true})), 'queue');
  assert.equal(api.workbenchAction(press('KeyG', {ctrlKey:true, altKey:true})), 'gal');
  const stored = JSON.parse(h.store.get(api.storageKey)).keys;
  assert.equal(stored.gen, 'Ctrl+KeyU');
  assert.equal(stored.queue, 'Alt+KeyQ');
  assert.equal(stored.gal, 'Ctrl+Alt+KeyG');

  assert.equal(api.setKey('queue', 'Ctrl+KeyU').reason, 'conflict');
  assert.equal(api.keyFor('gen'), 'Ctrl+KeyU');
  assert.equal(api.keyFor('queue'), 'Alt+KeyQ');
  assert.equal(api.setKey('favorite', 'ArrowLeft').reason, 'conflict');
  assert.equal(api.setKey('favorite', 'Meta+KeyK').reason, 'conflict');
  assert.equal(api.setKey('palette', 'Meta+KeyK').ok, true);
  assert.equal(api.workbenchAction(press('KeyK', {ctrlKey:true})), '');
  assert.equal(api.workbenchAction(press('KeyK', {metaKey:true})), 'palette');
  assert.equal(api.setKey('favorite', 'Meta+KeyK').reason, 'conflict');
  api.resetDefaults();
  assert.equal(h.store.has(api.storageKey), false);
  assert.equal(api.keyFor('palette'), 'Ctrl+KeyK');
  assert.equal(api.keyFor('gen'), '');
  assert.equal(api.actionForEvent({...press('Numpad4'), target:{tagName:'INPUT'}}), '');
  assert.equal(api.actionForEvent({...press('Numpad4'), isComposing:true}), '');
});

test('workbench settings render capture, reject conflicts and reset with the shared card', () => {
  const h = harness(), api = h.api;
  const host = h.ids.workbenchShortcutList;
  const status = h.ids.shortcutStatus;
  const rowFor = label => host.children.find(row => row.children[0].children[0].textContent === label);
  const rows = () => host.children;
  assert.equal(rows().length, 4);
  assert.equal(rowFor('命令与索引搜索').children[1].textContent, 'Ctrl + K');
  assert.match(rowFor('命令与索引搜索').children[0].children[1].textContent, /⌘ \+ K/);
  assert.equal(rowFor('打开创作台').children[1].textContent, '未设置');
  assert.equal(rowFor('打开创作台').children[2].disabled, true);

  rowFor('打开创作台').children[1].click();
  assert.match(status.textContent, /按下新的快捷键/);
  assert.equal(rowFor('打开创作台').children[1].focused, true);
  h.press({key:'G', code:'KeyG', altKey:true});
  assert.equal(api.keyFor('gen'), 'Alt+KeyG');
  assert.equal(rowFor('打开创作台').children[1].textContent, 'Alt + G');

  rowFor('打开任务中心').children[1].click();
  h.press({key:'G', code:'KeyG', altKey:true});
  assert.match(status.textContent, /已用于/);
  assert.equal(api.keyFor('queue'), '');
  h.press({key:'Q', code:'KeyQ'});
  assert.match(status.textContent, /需要搭配 Ctrl、Alt 或 ⌘/);
  assert.equal(api.keyFor('queue'), '');

  rowFor('打开创作台').children[2].click();
  assert.equal(api.keyFor('gen'), '');
  assert.equal(rowFor('打开创作台').children[1].textContent, '未设置');
  h.ids.shortcutReset.click();
  assert.equal(api.keyFor('palette'), 'Ctrl+KeyK');
  assert.equal(rowFor('命令与索引搜索').children[1].textContent, 'Ctrl + K');
});

test('settings markup and header gear entry are wired in index.html', () => {
  assert.match(html, /id="headerSettings"[^>]*aria-label="打开设置"/);
  assert.match(html, /<symbol id="bi-gear"/);
  assert.match(html, /id="shortcutCard"[\s\S]*?id="shortcutReset"[\s\S]*?id="workbenchShortcutList"[\s\S]*?id="galleryShortcutList"[\s\S]*?id="shortcutStatus"/);
  assert.doesNotMatch(html, /<button data-tab="set"/);
  assert.match(html, /<script src="\/static\/shelf-keys\.js" defer><\/script>/);
  assert.match(html, /id="shelfConfirm"[\s\S]*?id="shelfConfirmOk"[\s\S]*?回车确认/);
});
