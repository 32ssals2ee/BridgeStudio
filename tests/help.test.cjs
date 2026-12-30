'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const read = name => readFileSync(join(__dirname, '..', name), 'utf8');

function harness() {
  const events = {};
  const listen = (key, fn) => { events[key] = fn; };
  let tip, checkSize;
  function element() {
    return {
      dataset:{}, attrs:{}, style:{}, clientHeight:96, scrollHeight:600, scrollTop:0,
      setAttribute(key, value) { this.attrs[key] = value; },
      removeAttribute(key) { delete this.attrs[key]; },
      closest(selector) { return selector === 'dialog' ? this.dialog : this; },
      matches(selector) { return selector.includes('.fieldHelp') || (selector === ':focus-visible' && this.focusVisible); },
      contains(node) { return this === node; },
      getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; },
      getBoundingClientRect() { return {left:288, top:160, bottom:179, width:304, height:96}; },
      append(node) { tip = node; node.host = this; },
      remove() { tip = null; }
    };
  }
  const window = {addEventListener:listen};
  const document = {addEventListener:listen, createElement:element, body:element()};
  class ResizeObserver {
    constructor(fn) { checkSize = fn; }
    observe() {}
    disconnect() { checkSize = null; }
  }
  vm.runInNewContext(read('web/static/help.js'), {
    document, window, ResizeObserver, innerWidth:320, innerHeight:190, setTimeout, clearTimeout
  });
  const fire = (type, target, extra) => events[type]({target, preventDefault(){}, stopPropagation(){}, ...extra});
  return {...window.BridgeHelp, document, fire, tip:() => tip, resize:() => checkSize(), element};
}

test('workflow notes and parameter guidance share a single plain-text tooltip', () => {
  const h = harness();
  const node = h.field({key:'custom', input:'clip_name2', label:'编码器', hint:'<b>节点 8</b>'});
  assert.equal(node.type, 'button');
  assert.equal(node.attrs['aria-label'], '编码器说明');
  assert.equal(node.textContent, '?');
  assert.equal(h.field({key:'mode'}), null);
  assert.match(h.field({key:'mode'}, 'mimi').dataset.help, /MOSS.*K2/);
  h.fire('pointerover', node, {pointerType:'mouse'});
  assert.equal(h.tip().attrs.role, 'tooltip');
  assert.match(h.tip().textContent, /^<b>节点 8<\/b>\n\n.*提示词编码/);
  assert.equal(h.tip().id, node.attrs['aria-describedby']);
  assert.equal(h.tip().style.left, '8px');
  assert.equal(h.tip().style.top, '58px');
  h.fire('scroll', h.tip());
  assert.ok(h.tip());
  h.fire('scroll', h.element());
  assert.equal(h.tip(), null);
  assert.equal(node.attrs['aria-describedby'], undefined);
});

test('touch toggles help, outside presses close it and hidden fields release it', () => {
  const h = harness();
  const node = h.button('示例', '参数');
  h.fire('pointerover', node, {pointerType:'touch'});
  assert.ok(!h.tip());
  h.fire('focusin', node);
  h.fire('click', node);
  assert.equal(h.tip().textContent, '示例');
  h.fire('click', node);
  assert.ok(!h.tip());
  h.fire('click', node);
  h.fire('pointerdown', h.element());
  assert.ok(!h.tip());
  h.fire('click', node);
  node.hidden = true;
  h.resize();
  assert.ok(!h.tip());
});

test('keyboard help follows the focused button through automatic scrolling and closes when it leaves view', () => {
  const h = harness();
  const node = h.button('说明', '参数');
  node.focusVisible = true;
  h.document.activeElement = node;
  h.document.elementFromPoint = () => node;
  h.fire('focusin', node);
  assert.equal(h.tip().style.top, '58px');
  node.getBoundingClientRect = () => ({left:20, top:14, bottom:33, width:19, height:19});
  h.fire('scroll', h.document.body);
  assert.equal(h.tip().style.top, '39px');
  h.document.elementFromPoint = () => null;
  h.fire('scroll', h.document.body);
  assert.equal(h.tip(), null);
});

test('modal help supports keyboard scrolling, Escape, focus changes and dialog closure', () => {
  const h = harness();
  const node = h.button('说明', '字段');
  node.dialog = h.element();
  h.fire('focusin', node);
  assert.equal(h.tip().host, node.dialog);
  h.fire('keydown', node, {key:'PageDown'});
  assert.equal(h.tip().scrollTop, 96);
  let prevented = false;
  h.fire('keydown', node, {key:'Escape', preventDefault(){ prevented = true; }});
  assert.equal(prevented, true);
  assert.ok(!h.tip());
  h.fire('focusin', node);
  h.fire('focusout', node, {relatedTarget:h.element()});
  assert.ok(!h.tip());
  h.fire('click', node);
  h.fire('close', node.dialog);
  assert.ok(!h.tip());
});
