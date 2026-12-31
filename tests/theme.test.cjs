'use strict';
// Synthetic DOM and media queries only. No browser, network or user data.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const read = name => readFileSync(join(__dirname, '..', 'web', 'static', name), 'utf8');
const origin = 'https://studio.invalid';
const key = 'bridge.studio.theme';
const starKey = key + '.star';

function panelDoc(url = origin + '/plugin/viewer/') {
  const links = new Map();
  return {
    URL: url, links, documentElement: { dataset: {} },
    head: {
      querySelector(selector) { return links.get(selector); },
      appendChild(link) { links.set(`link[data-bridge-style="${link.dataset.bridgeStyle}"]`, link); }
    },
    createElement(tag) { assert.equal(tag, 'link'); return { dataset: {} }; }
  };
}

function harness(saved, systemLight = false, disabled = false, brand) {
  const root = { dataset: {} }, meta = {}, handlers = {}, changes = [];
  const picker = () => ({ addEventListener(type, fn) { this[type] = fn; } });
  const controls = { themePicker: picker(), toolbarTheme: picker() };
  const frame = { dataset: { panelUrl: '/plugin/viewer/' }, contentDocument: panelDoc() };
  const store = new Map(saved == null ? [] : [[key, saved]]);
  if (brand?.saved) store.set(starKey, brand.saved);
  const localStorage = {
    getItem(k) { if (disabled) throw Error('disabled'); return store.get(k); },
    setItem(k,v) { if (disabled) throw Error('disabled'); store.set(k,v); }
  };
  const light = { matches: systemLight, addEventListener(type, fn) { this[type] = fn; } };
  const window = {
    ...brand?.timers,
    matchMedia(query) { assert.equal(query, '(prefers-color-scheme: light)'); return light; },
    addEventListener(type, fn) { handlers[type] = fn; },
    dispatchEvent(event) { if (event.type === 'bridge:themechange') changes.push(event.detail); }
  };
  const document = {
    documentElement: root, readyState: 'loading',
    querySelector(selector) { return selector === 'meta[name="theme-color"]' ? meta : brand?.nodes[selector]; },
    createElement: brand?.create,
    createElementNS: (_, tag) => brand.create(tag),
    getElementById(id) { return id === 'panelFrame' ? frame : controls[id]; },
    addEventListener(type, fn) { handlers[type] = fn; }
  };
  const context = { window, document, localStorage, location: { origin }, URL, Date: brand?.clock || Date,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } } };
  vm.runInNewContext(read('theme.js'), context, { filename: 'theme.js' });
  return { api:window.BridgeTheme, root, meta, controls, frame, store, localStorage, light, handlers, changes, document };
}

function workbench(saved, disabled = false) {
  const elements = [], timers = new Map();
  let time = new Date(2026, 11, 31, 23, 30);
  class Clock extends Date {
    constructor(value = time) { super(value); }
  }
  function create(tag) {
    const node = {
      tag, children: [], attrs: {}, classes: new Set(),
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      setAttribute(name, value) { this.attrs[name] = value; },
      addEventListener(type, fn) { this[type] = fn; },
      style: { setProperty(name, value) { this[name] = value; } }
    };
    node.classList = {
      add: name => node.classes.add(name),
      toggle: (name, on) => on ? node.classes.add(name) : node.classes.delete(name)
    };
    elements.push(node);
    return node;
  }
  const header = create('svg'), card = create('div');
  card.querySelector = () => create('label');
  const h = harness('ink', false, disabled, {
    saved, create, clock: Clock, nodes: { 'header .brand > svg': header, '.theme-card': card },
    timers: {
      setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
      clearTimeout(fn) { timers.delete(fn); }
    }
  });
  return {
    ...h, header, elements, timers,
    input: type => elements.find(node => node.type === type),
    choose: value => elements.find(node => node.value === value).change(),
    task: detail => h.handlers['mimi:taskstatus']({detail}),
    advance(ms) { time = new Date(+time + ms); }
  };
}

test('clean URL first, resolve theme before CSS; annotations is a classic ordered defer script', () => {
  const html = read('index.html');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ['app','tab-gen','positive','negative','result','go','stop','panelHost','panelFrame','themePicker','toolbarTheme']) assert.ok(ids.includes(id), id);
  const theme = html.indexOf('<script src="/static/theme.js"></script>');
  assert.ok(html.indexOf('history.replaceState') >= 0 && html.indexOf('history.replaceState') < theme && theme < html.indexOf('<link'));
  for (const css of ['/static/theme.css','/static/jobs.css','/plugin/annotations/annotations.css']) assert.ok(html.includes(`href="${css}"`));
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)];
  const names = scripts.map(m => m[1]);
  const index = names.indexOf('/plugin/annotations/annotations.js');
  assert.ok(index > 0);
  assert.equal(names[index-1], '/static/core.js');
  assert.equal(names[index+1], '/static/status.js');
  for (const name of ['/static/gallery.js','/static/presets-lora.js']) assert.ok(index < names.indexOf(name));
  assert.match(scripts[index][0], /\bdefer\b/);
  assert.doesNotMatch(scripts[index][0], /\b(?:module|async)\b/i);
});

test('bootstrap remembers a mode before DOMContentLoaded, then both native pickers stay synchronized', () => {
  const h = harness('dusk');
  assert.equal(h.api.get(), 'dusk');
  assert.equal(h.root.dataset.theme, 'dusk');
  assert.equal(h.meta.content, '#2c2037');
  h.handlers.DOMContentLoaded();
  const {themePicker, toolbarTheme} = h.controls;
  assert.equal(toolbarTheme.value, 'dusk');
  toolbarTheme.value = 'porcelain'; toolbarTheme.change();
  assert.equal(themePicker.value, 'porcelain');
  assert.equal(h.store.get(key), 'porcelain');
  themePicker.value = 'ink'; themePicker.change();
  assert.equal(toolbarTheme.value, 'ink');
  assert.equal(h.api.set('not-a-theme'), false);
  assert.equal(h.api.get(), 'ink');
  assert.equal(h.store.get(key), 'ink');
  assert.equal(h.changes.at(-1).theme, 'ink');
});

test('system follows OS changes, explicit modes do not; storage events never write back', () => {
  const h = harness('unknown', true);
  assert.equal(h.api.get(), 'system');
  assert.equal(h.root.dataset.theme, 'porcelain');
  h.light.matches = false; h.light.change();
  assert.equal(h.root.dataset.theme, 'ink');
  assert.equal(h.root.dataset.themeMode, 'system');
  assert.equal(h.api.set('dusk'), true);
  h.light.matches = true; h.light.change();
  assert.equal(h.root.dataset.theme, 'dusk');
  h.handlers.storage({key:'unrelated', newValue:'ink'});
  assert.equal(h.api.get(), 'dusk');
  h.handlers.storage({key, newValue:'ink'});
  assert.equal(h.root.dataset.theme, 'ink');
  assert.equal(h.store.get(key), 'dusk');
  h.handlers.storage({key, newValue:null});
  assert.equal(h.api.get(), 'system');
  assert.equal(h.root.dataset.theme, 'porcelain');
});

test('blocked storage still allows in-page mode changes', () => {
  const h = harness(null, false, true);
  assert.equal(h.api.get(), 'system');
  assert.equal(h.api.set('porcelain'), true);
  assert.equal(h.root.dataset.theme, 'porcelain');
  assert.equal(h.store.size, 0);
});

test('header and previews use independent gradient IDs, with a separate star and saved custom color', () => {
  const h = workbench();
  h.handlers.DOMContentLoaded();
  const marks = h.elements.filter(el => el.tag === 'svg');
  const ids = new Set();
  assert.equal(marks.length, 5);
  for (const mark of marks) {
    const [defs, rear, front, outline, fill] = mark.children;
    const [fenrir, mimi] = defs.children;
    for (const gradient of defs.children) ids.add(gradient.attrs.id);
    assert.equal(rear.attrs.fill, 'url(#' + fenrir.attrs.id + ')');
    assert.equal(front.attrs.fill, 'url(#' + mimi.attrs.id + ')');
    assert.equal(fenrir.children[0].attrs['stop-color'], 'var(--fenrir-start)');
    assert.equal(mimi.children[1].attrs['stop-color'], 'var(--mimi-end)');
    assert.notEqual(rear.attrs.d, front.attrs.d);
    assert.equal(outline.attrs['fill-rule'], 'evenodd');
    assert.ok(outline.attrs.d.endsWith(fill.attrs.d));
    assert.equal(outline.attrs.stroke, undefined);
  }
  assert.equal(ids.size, marks.length * 2);
  const [, hero, small] = marks;
  assert.notEqual(hero.children[3].attrs.d, small.children[3].attrs.d);
  assert.equal(h.header.children[3].attrs.d, small.children[3].attrs.d);
  h.choose('custom');
  const input = h.input('color');
  input.value = '#aBcDeF'; input.input();
  h.choose('theme');
  assert.equal(h.header.style['--star-color'], 'var(--accent)');
  h.api.set('dusk');
  h.choose('custom');
  const reopened = workbench(h.store.get(starKey));
  reopened.handlers.DOMContentLoaded();
  assert.equal(reopened.header.style['--star-color'], '#aBcDeF');
  assert.equal(reopened.input('color').hidden, false);
  assert.equal(reopened.store.get(starKey), h.store.get(starKey));
});

test('each star control patches the latest preferences without losing nested extensions', () => {
  const initial = { mode:'custom', color:'#3266cc', feedback:false, extraFuture:{mode:7} };
  const h = workbench(JSON.stringify(initial));
  h.handlers.DOMContentLoaded();
  const feedback = h.input('checkbox');
  feedback.checked = true;
  feedback.change();
  assert.deepEqual(JSON.parse(h.store.get(starKey)), {...initial, feedback:true});

  // Another tab can write before its storage event reaches this document.
  const latest = {...initial, extraFuture:{mode:8, nested:[null, {enabled:true}]}, other:'kept'};
  h.store.set(starKey, JSON.stringify(latest));
  h.choose('time');
  assert.deepEqual(JSON.parse(h.store.get(starKey)), {...latest, mode:'time'});
  assert.equal(feedback.checked, false);
  h.choose('custom');
  const color = h.input('color');
  color.value = '#a4b5c6';
  color.input();
  assert.deepEqual(JSON.parse(h.store.get(starKey)), {...latest, color:color.value});
  assert.equal(h.store.get(key), 'ink');

  const reopened = workbench(h.store.get(starKey));
  reopened.handlers.DOMContentLoaded();
  assert.equal(reopened.header.style['--star-color'], color.value);
  assert.equal(reopened.input('checkbox').checked, false);
  assert.equal(reopened.store.get(starKey), h.store.get(starKey));
});

test('star display defaults do not replace missing or unsupported values on an unrelated edit', () => {
  const samples = [
    ['{', {}], ['null', {}], ['42', {}], ['"old"', {}], ['[1,2]', {}],
    ['{"mode":"next","color":"url(#x)"}', {mode:'next', color:'url(#x)'}],
    ['{"color":"#123456"}', {color:'#123456'}]
  ];
  for (const [raw, original] of samples) {
    const h = workbench(raw);
    h.handlers.DOMContentLoaded();
    assert.equal(h.store.get(starKey), raw);
    const feedback = h.input('checkbox');
    feedback.checked = false;
    feedback.change();
    assert.deepEqual(JSON.parse(h.store.get(starKey)), {...original, feedback:false});
  }
});

test('a failed write keeps local edits for the next save alongside the latest extensions', () => {
  const h = workbench('{"mode":"custom","color":"#3266cc","future":1}');
  h.handlers.DOMContentLoaded();
  const write = h.localStorage.setItem;
  h.localStorage.setItem = () => { throw Error('quota'); };
  h.choose('time');
  assert.equal(h.timers.size, 1);
  assert.equal(JSON.parse(h.store.get(starKey)).mode, 'custom');
  h.localStorage.setItem = write;
  h.store.set(starKey, '{"mode":"custom","color":"#123456","future":2}');
  const feedback = h.input('checkbox');
  feedback.checked = false;
  feedback.change();
  assert.deepEqual(JSON.parse(h.store.get(starKey)), {mode:'time', color:'#123456', future:2, feedback:false});
  assert.equal(h.elements.find(el => el.attrs.role === 'status').hidden, true);
});

test('task replay, error priority, opt-out and completion never overwrite star preferences', () => {
  const saved = JSON.stringify({mode:'custom', color:'#567abc', feedback:true});
  const h = workbench(saved);
  h.task({active:true, error:false, progress:0.45});
  h.handlers.DOMContentLoaded();
  const empty = () => h.header.style['--star-empty'];
  assert.equal(empty(), '55%');
  h.task({active:true, error:false});
  assert.equal(empty(), '100%');
  h.task({active:true, error:true, progress:0.2});
  assert.equal(empty(), '0%');
  assert.ok(h.header.classes.has('mimi-error'));
  assert.equal(h.store.get(starKey), saved);
  const feedback = h.input('checkbox');
  feedback.checked = false; feedback.change();
  assert.equal(empty(), '100%');
  assert.ok(!h.header.classes.has('mimi-error'));
  h.task({active:true, error:false, progress:1});
  assert.equal(empty(), '100%');
  feedback.checked = true; feedback.change();
  assert.equal(empty(), '0%');
  h.task({active:false, error:false});
  assert.equal(empty(), '100%');
  assert.equal(h.header.style['--star-color'], '#567abc');
  assert.equal(h.store.get(starKey), saved);
});

test('local time schedules just the next boundary and refreshes after background suspension', () => {
  const h = workbench();
  h.handlers.DOMContentLoaded();
  assert.equal(h.timers.size, 0);
  h.choose('time');
  const hour = 3600000, night = h.header.style['--star-color'];
  assert.deepEqual([...h.timers.values()], [6.5 * hour]);
  h.advance(6.5 * hour);
  h.timers.keys().next().value();
  const morning = h.header.style['--star-color'];
  assert.notEqual(morning, night);
  assert.deepEqual([...h.timers.values()], [4 * hour]);
  h.document.hidden = true; h.handlers.visibilitychange();
  assert.equal(h.timers.size, 0);
  h.advance(7 * hour);
  h.task({active:true, error:true});
  assert.ok(!h.header.classes.has('mimi-error'));
  h.document.hidden = false; h.handlers.visibilitychange();
  assert.ok(h.header.classes.has('mimi-error'));
  assert.notEqual(h.header.style['--star-color'], morning);
  assert.deepEqual([...h.timers.values()], [4 * hour]);
  h.choose('classic');
  assert.equal(h.timers.size, 0);
});

test('bad values, blocked storage and remote clears preserve a usable theme panel', () => {
  const h = workbench('{', true);
  h.handlers.DOMContentLoaded();
  const base = h.header.style['--star-color'];
  h.choose('theme');
  assert.equal(h.header.style['--star-color'], 'var(--accent)');
  assert.equal(h.elements.find(el => el.attrs.role === 'status').hidden, false);
  for (const value of ['{', '{"mode":"custom","color":"url(#x)"}', '{"mode":"__proto__"}']) {
    h.handlers.storage({key:starKey, newValue:value});
    assert.equal(h.header.style['--star-color'], base);
  }
  h.handlers.storage({key:starKey, newValue:'{"mode":"custom","color":"#445599"}'});
  assert.equal(h.header.style['--star-color'], '#445599');
  h.handlers.storage({key:null, newValue:null});
  assert.equal(h.header.style['--star-color'], base);
  assert.equal(h.store.get(starKey), '{');
});

test('cached and replaced plugin documents get precisely two links, without re-navigation', () => {
  const {api,frame} = harness('ink');
  const doc = frame.contentDocument;
  assert.equal(api.applyFrame(frame), true);
  assert.deepEqual(doc.documentElement.dataset, {bridgePanel:'viewer', theme:'ink'});
  const links = [...doc.links.values()];
  assert.deepEqual(links.map(link => link.href), [origin+'/static/theme.css',origin+'/static/theme-panel.css']);
  api.set('dusk');
  assert.equal(doc.documentElement.dataset.theme, 'dusk');
  assert.deepEqual([...doc.links.values()], links);
  frame.contentDocument = panelDoc();
  assert.equal(api.applyFrame(frame), true);
  assert.equal(frame.contentDocument.links.size, 2);
  assert.equal(frame.contentDocument.documentElement.dataset.theme, 'dusk');
  api.set('ink');
  assert.equal(doc.documentElement.dataset.theme, 'dusk');
});

test('foreign, stale, detached and inaccessible frame documents are skipped', () => {
  const {api,frame} = harness('ink');
  for (const url of ['https://other.invalid/plugin/viewer/',origin+'/plugin/other/',origin+'/login','about:blank']) {
    frame.contentDocument = panelDoc(url);
    assert.equal(api.applyFrame(frame), false);
    assert.equal(frame.contentDocument.links.size, 0);
    assert.deepEqual(frame.contentDocument.documentElement.dataset, {});
  }
  frame.contentDocument = null;
  assert.equal(api.applyFrame(frame), false);
  assert.equal(api.applyFrame({get contentDocument() { throw Error('cross-origin'); }}), false);
});

function luminance(hex) {
  const rgb = Buffer.from(hex.slice(1),'hex');
  return [0.2126,0.7152,0.0722].reduce((sum, weight, i) => {
    const v = rgb[i] / 255;
    return sum + weight * (v <= 0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4);
  },0);
}

test('all three palettes cover the shared tokens with at least 4.5:1 text contrast', () => {
  const css = read('theme.css');
  const palettes = [...css.matchAll(/data-theme="(\w+)"\]\s*\{([^}]+)\}/g)];
  assert.deepEqual(palettes.map(m=>m[1]), ['ink','porcelain','dusk']);
  for (const [,mode,rules] of palettes) {
    const vars = Object.fromEntries([...rules.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/gi)].map(([,k,v]) => [k,luminance(v)]));
    for (const k of ['line','focus']) assert.ok(k in vars);
    const pairs = [['accent','accent-soft'],['on-accent','accent'],['on-accent','accent2']];
    for (const bg of ['bg','panel','panel2','card','field']) for (const fg of ['fg','dim','accent','err','ok','warn']) pairs.push([fg,bg]);
    for (const [a,b] of pairs) {
      const ratio = (Math.max(vars[a],vars[b])+.05)/(Math.min(vars[a],vars[b])+.05);
      assert.ok(ratio >= 4.5, `${mode} ${a}/${b}: ${ratio}`);
    }
  }
});

test('motion respects accessibility settings; glass surfaces, no continuous animations or polling', () => {
  const css = ['theme.css','theme-panel.css','studio.css','panel.css','desk.css'].map(read).join('\n');
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /animation:none!important/);
  assert.match(css, /backdrop-filter:\s*blur\(/);
  assert.match(css, /prefers-reduced-transparency/);
  assert.doesNotMatch(css, /\binfinite\b/);
  assert.doesNotMatch(read('theme.js'), /setInterval|requestAnimationFrame|postMessage/);
  assert.doesNotMatch(read('theme-panel.css'), /--tap\s*:/);
});

test('panel load and retained-document hooks coexist with original generation and message checks', () => {
  const panel = read('panel.js'), desk = read('desk.js');
  assert.match(panel, /addEventListener\('load',[^}]*generation\+\+;[^}]*BridgeTheme\?\.applyFrame/);
  assert.match(panel, /BridgeTheme\?\.applyFrame\(state.frame\);\s*host.hidden = false/);
  assert.match(desk, /e.origin!==location.origin/);
  assert.match(desk, /e.source!==\$\('#panelFrame'\).contentWindow/);
  assert.match(desk, /ticket.generation!==generation/);
});

test('gallery without optional annotations keeps favorite, inspect and reference actions', async () => {
  const elements = new Map();
  const createElement = tag => ({ tagName:tag.toUpperCase(), value:'', children:[], append(...items){this.children.push(...items);}, replaceChildren(...items){this.children=items;} });
  function $(id) { if (!elements.has(id)) elements.set(id,createElement('div')); return elements.get(id); }
  const context = { window:{}, document:{createElement}, $, state:{galOffset:0}, URLSearchParams,
    api: async () => ({ scope:'sample',count:1,items:[{kind:'image',name:'test',relative:'test.png',url:'/demo'}] }) };
  await vm.runInNewContext(read('gallery.js')+'\nloadGallery(true)',context);
  const bar = $('#gal').children[0].children[1];
  const buttons = bar.children.filter(el=>el.tagName==='BUTTON');
  assert.equal(buttons.length,3);
  assert.ok(buttons.every(el=>typeof el.onclick==='function'));
});
