'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const snapshot = {
  instance: 'local',
  revision: 'r1',
  locations: {default: '/base', character: '', wardrobe: '', style: '', material: ''},
  builtin: '/builtin',
  entries: 0,
  bytes: 0,
  pending: [],
  migration: null,
};

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.type = '';
    this.checked = false;
    this.disabled = false;
    this.inert = false;
    this.onclick = null;
    this.classes = new Map();
    this.classList = {
      toggle: (name, active) => this.classes.set(name, Boolean(active)),
    };
  }

  set innerHTML(_value) {
    throw Error('unexpected innerHTML write');
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes) {
    this.children = nodes;
  }

  all() {
    return [this, ...this.children.flatMap(child => child.all ? child.all() : [])];
  }

  button(text) {
    const matches = this.all().filter(node => node.tag === 'button' && node.textContent === text);
    assert.equal(matches.length, 1, `button ${text} · ${this.text}`);
    return matches[0];
  }

  get text() {
    return String(this.textContent) + this.children.map(child => child.text || '').join(' ');
  }
}

function loadModule(source) {
  const executable = source.replace(/\bexport function /g, 'function ')
    + '\nglobalThis.__original = {archive, imageURL, openSettings};\n';
  return executable;
}

function harness(initial) {
  const elements = new Map();
  for (const id of ['originalOptions', 'originalRefresh', 'originalStatus', 'originalUsage']) {
    elements.set(id, new Element('div'));
  }
  const calls = [];
  const replies = initial === undefined ? [] : [initial];
  const confirmations = [];
  const confirms = [];
  const document = {
    getElementById: id => elements.get(id),
    createElement: tag => new Element(tag),
  };
  const request = async (pathName, body) => {
    calls.push({path: pathName, body: JSON.parse(JSON.stringify(body))});
    assert.equal(pathName, '/api/studio/originals');
    const next = replies.shift();
    if (next instanceof Error) throw next;
    assert.ok(next, 'unexpected API request');
    return typeof next === 'function' ? next(body) : next;
  };
  const context = vm.createContext({
    document,
    URLSearchParams,
    Promise,
    console,
    confirm: text => {
      confirmations.push(text);
      return confirms.length ? confirms.shift() : true;
    },
    post: (pathName, body) => request(pathName, body),
    api: (pathName, options = {}) => request(pathName, JSON.parse(options.body)),
    taskElement: (tag, className, text) => {
      const node = new Element(tag);
      node.className = className || '';
      if (text != null) node.textContent = text;
      return node;
    },
    taskButton: (text, className, click) => {
      const node = new Element('button');
      node.type = 'button';
      node.className = className || '';
      node.textContent = text;
      node.onclick = click;
      return node;
    },
  });
  const source = loadModule(read('web/static/original-storage.js'));
  vm.runInContext(source, context);
  return {options: elements.get('originalOptions'), refresh: elements.get('originalRefresh'),
    status: elements.get('originalStatus'), usage: elements.get('originalUsage'),
    module: context.__original, calls, replies, confirmations, confirms};
}

test('archive posts only identifiers and image URL encodes both values', async () => {
  const h = harness();
  h.replies.push({work_id: 'job:2', job_id: 'job', output_index: 2, library: 'default', sha256: 'abc 123'});
  const record = await h.module.archive('job', 2);
  assert.equal(record.work_id, 'job:2');
  assert.deepEqual(h.calls, [{path: '/api/studio/originals',
    body: {action: 'archive', job_id: 'job', output_index: 2}}]);
  assert.equal(h.module.imageURL(record),
    '/api/studio/originals/file?work_id=job%3A2&sha256=abc+123');
});

test('settings render, review and apply the exact edited locations', async () => {
  const h = harness(snapshot);
  await h.module.openSettings();
  assert.deepEqual(h.calls[0].body, {action: 'summary'});
  assert.match(h.usage.textContent, /实例 local.*0 张.*0 B/);
  assert.match(h.options.text, /全局默认.*角色库.*服装库.*画风库.*素材库/);
  const inputs = h.options.all().filter(node => node.type === 'text');
  assert.equal(inputs.length, 5);
  inputs[0].value = ' /new ';
  inputs[1].value = '/characters';
  inputs[4].value = '/materials';
  const migrate = h.options.all().find(node => node.type === 'checkbox');
  migrate.checked = true;
  h.replies.push(
    {plan: 'plan-1', entries: 2, bytes: 2048, drives: [{root: '/new', free: 4096}]},
    {...snapshot, revision: 'r2', entries: 2, bytes: 2048,
      locations: {default: '/new', character: '/characters', wardrobe: '', style: '', material: '/materials'}},
  );
  await h.options.button('预览更改').onclick();
  const expectedLocations = {default: '/new', character: '/characters', wardrobe: '', style: '', material: '/materials'};
  assert.deepEqual(h.calls, [
    {path: '/api/studio/originals', body: {action: 'summary'}},
    {path: '/api/studio/originals', body: {action: 'plan', revision: 'r1', migrate: true, locations: expectedLocations}},
    {path: '/api/studio/originals', body: {action: 'apply', revision: 'r1', migrate: true,
      locations: expectedLocations, plan: 'plan-1', confirm: true}},
  ]);
  assert.match(h.confirmations[0], /复制 2 张.*2\.0 KiB.*旧副本保留/);
  assert.match(h.confirmations[0], /\/new.*可用 4\.0 KiB/);
  assert.match(h.usage.textContent, /已归档 2 张.*2\.0 KiB/);
  assert.equal(h.status.textContent, '已更新原图存储');
});

test('double click is guarded and failed apply refreshes summary without losing the error', async () => {
  const h = harness(snapshot);
  await h.module.openSettings();
  const inputs = h.options.all().filter(node => node.type === 'text');
  inputs[0].value = '/next';
  h.replies.push(
    {plan: 'plan-2', entries: 0, bytes: 0, drives: []},
    new Error('目标磁盘已满'),
    {...snapshot, revision: 'r2', entries: 3, locations: {...snapshot.locations, default: '/next'}},
  );
  const button = h.options.button('预览更改');
  const first = button.onclick();
  const second = button.onclick();
  await Promise.all([first, second]);
  assert.equal(h.calls.filter(call => call.body.action === 'plan').length, 1);
  assert.equal(h.calls.filter(call => call.body.action === 'apply').length, 1);
  assert.equal(h.calls.at(-1).body.action, 'summary');
  assert.match(h.status.textContent, /目标磁盘已满/);
  assert.equal(h.status.classes.get('bad'), true);
  assert.match(h.usage.textContent, /已归档 3 张/);
});

test('migration recovery and failed archive retry use explicit revision and confirmation', async () => {
  const migration = {entries: 2, bytes: 4096,
    locations: {default: '/old', character: '', wardrobe: '', style: '', material: ''}};
  const recovery = harness({...snapshot, revision: 'r7', migration});
  const h = recovery;
  await h.module.openSettings();
  assert.equal(h.options.all().filter(node => node.type === 'text').length, 0);
  assert.match(h.options.text, /原图迁移尚未完成.*2 张.*4\.0 KiB.*仍从原位置读取/);
  assert.match(h.options.text, /全局默认 → \/old/);
  h.replies.push({...snapshot, revision: 'r8'});
  await h.options.button('继续迁移').onclick();
  assert.deepEqual(h.calls.at(-1).body, {action: 'retry', revision: 'r7', confirm: true});
  assert.match(h.confirmations[0], /重新校验/);

  const cancel = harness({...snapshot, revision: 'r7', migration});
  await cancel.module.openSettings();
  cancel.replies.push({...snapshot, revision: 'r8'});
  await cancel.options.button('取消迁移').onclick();
  assert.deepEqual(cancel.calls.at(-1).body, {action: 'cancel', revision: 'r7', confirm: true});

  const pending = harness({...snapshot, revision: 'r9', pending: [
    {job_id: '<img src=x>', output_index: 2, error: 'disk_error'},
  ]});
  await pending.module.openSettings();
  assert.match(pending.options.text, /&lt;|<img src=x>.*第 3 张/);
  pending.replies.push(
    {work_id: '<img src=x>:2', sha256: 'abc'},
    {...snapshot, revision: 'r9', pending: [], entries: 1},
  );
  await pending.options.button('重试归档').onclick();
  assert.deepEqual(pending.calls.at(-2).body, {
    action: 'archive', job_id: '<img src=x>', output_index: 2,
  });
  assert.deepEqual(pending.calls.at(-1).body, {action: 'summary'});
});

test('settings, history and styles wire the guarded entry points', () => {
  const index = read('web/static/index.html');
  const settings = read('web/static/settings.js');
  const history = read('web/static/work-history.js');
  const css = read('web/static/shell.css');
  assert.match(index, /id="originalStorage"/);
  assert.match(settings, /\['原图存储', \['originalStorage'\]\]/);
  assert.match(settings, /import\('\/static\/original-storage\.js'\)/);
  assert.match(history, /if \(item\.status === 'completed' && output\.type === 'output' && output\.kind === 'image'\)/);
  assert.match(history, /归档并查看原图/);
  assert.match(history, /checkTarget\(item\)/);
  assert.match(history, /originals\.archive\(item\.job_id, i\)/);
  assert.match(history, /originals\.imageURL\(record\)/);
  assert.match(history, /StudioImages\.view\(\[\{src, title:output\.filename, work_id:record\.work_id\}\]\)/);
  assert.match(history, /StudioImages\.open\(src, output\.filename\)/);
  assert.match(css, /#originalStorage/);
});
