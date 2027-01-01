'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../plugins/gallery/static', name), 'utf8');
const html = read('index.html');
const script = read('storage.js');
const MiB = 1024 ** 2;
const budgets = {gallery_bytes: MiB, assets_bytes: 0, ai_bytes: 64 * MiB, index_batch: 25, trash_days: 10};
const locations = {asset_index: '/sample/db.sqlite3', original_image_dir: '/sample/photos', preview_dir: '/sample/thumbs'};
const snapshot = {
  revision: 'r1', instance: 'demo', budgets, locations, trash_due: 2,
  drives: [{label: 'A', free: MiB, total: MiB * 2}],
  categories: [{label: '外部引用', bytes: null, entries: null, partial: true, note: '<img src=x>'}],
  caches: [
    {key: 'gallery', label: '图库', entries: 4, bytes: 200, database_bytes: 500, budget_bytes: MiB, can_clean: true},
    {key: 'ai', label: 'AI', entries: null, bytes: null, database_bytes: null, budget_bytes: 64 * MiB, can_clean: false}
  ]
};

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.open = false;
    this.textContent = '';
  }
  setAttribute(name, value) { this[name] = value; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  showModal() { this.open = true; }
  close() { this.open = false; this.onclose?.(); }
  focus() {}
  get text() { return this.textContent + this.children.map(child => child.text).join(''); }
  submit() { return this.onsubmit({preventDefault() {}}); }
}

async function panel(data = snapshot) {
  const nodes = {};
  for (const [, tag, id] of html.matchAll(/<(\w+) [^>]*?\bid="([^"]+)"/g)) nodes[id] = new Element(tag);
  const document = {getElementById: id => nodes[id], createElement: tag => new Element(tag)};
  const calls = [];
  const replies = [data];
  const api = async (url, options) => {
    assert.equal(url, '/api/gallery/storage');
    if (options) assert.equal(options.method, 'POST');
    calls.push(options ? JSON.parse(options.body) : 'get');
    const next = replies.shift();
    if (next instanceof Error) throw next;
    assert.ok(next, 'unexpected request');
    return next;
  };
  vm.runInNewContext(script, {window: {BridgeSDK: {api}}, document});
  await new Promise(resolve => setImmediate(resolve));
  return {nodes, calls, replies, preview: () => nodes.caches.children[0].children.at(-1).onclick()};
}

test('renders partial data, unavailable services and content groups as text', async () => {
  const {nodes, replies, calls} = await panel({...snapshot, locations: null, trash_due: null});
  assert.equal(nodes.controls.disabled, false);
  assert.equal(nodes.locations.hidden, true);
  assert.match(nodes.categories.text, /未知.*部分统计.*<img src=x>/);
  assert.match(nodes.trash.text, /数量未知/);
  assert.equal(nodes.caches.children[1].children.at(-1).disabled, true);
  replies.push({groups: [{digest: 'abc', items: ['<b>sample</b>', 'other'], bytes: 20}], scanned: 2, skipped: 1, truncated: true});
  await nodes.analyze.onclick();
  assert.match(nodes.duplicates.text, /跳过 1 项.*部分结果.*20 B.*<b>sample<\/b>/);
  assert.deepEqual(calls, ['get', {action: 'duplicates', revision: 'r1'}]);
});

test('clean requires a current, nonempty single-category plan and explicit confirmation', async () => {
  const {nodes, calls, replies, preview} = await panel();
  const plan = {plan: 'p', entries: 3, bytes: 150, protected_entries: 1, expires_in: 60};
  replies.push({...plan, entries: 0}, plan, {...plan, plan: 'new'}, {removed_bytes: 150}, {...snapshot, revision: 'r2'});
  await preview();
  assert.equal(nodes.confirm.hidden, true);
  nodes.cancel.onclick();
  await preview();
  assert.match(nodes.details.text, /150 B.*保护的 1 项.*60 秒/);
  assert.match(nodes.caches.text, /上次预览可释放 150 B/);
  nodes.cancel.onclick();
  await nodes.confirm.onclick();
  assert.equal(calls.length, 3);
  await Promise.all([preview(), preview()]);
  assert.equal(nodes.review.open, true);
  await Promise.all([nodes.confirm.onclick(), nodes.confirm.onclick()]);
  assert.deepEqual(calls.slice(3), [
    {action: 'plan', category: 'gallery', revision: 'r1'},
    {action: 'clear', category: 'gallery', revision: 'r1', plan: 'new', confirm: true}, 'get'
  ]);
  assert.match(nodes.status.text, /已移除 150 B/);
  replies.push(plan);
  await preview();
  assert.equal(calls.at(-1).revision, 'r2');
});

test('training preview uses fresh reclaimable bytes and requires confirmation before clearing', async () => {
  const item = {key: 'training', provider: true, label: '训练临时文件', entries: 3, bytes: 100,
    reclaimable: 60, can_clean: true, note: '输入副本与运行缓存。'};
  const {nodes, calls, replies} = await panel({...snapshot, categories: [item]});
  assert.match(nodes.categories.text, /训练临时文件.*100 B.*3 项.*可回收 60 B/);
  const button = () => nodes.caches.children.at(-1).children.at(-1);
  const plan = {plan: 'fresh', bytes: 42, expires_in: 120};
  replies.push({bytes: 0, plan: null}, plan, plan, {removed_bytes: 42},
    {...snapshot, categories: [{...item, can_clean: false, reclaimable: 0}]});
  await button().onclick();
  assert.equal(nodes.confirm.hidden, true);
  nodes.cancel.onclick();
  await button().onclick();
  assert.match(nodes.details.text, /已结束.*42 B.*原图.*标注.*结果.*120 秒/);
  nodes.cancel.onclick();
  await nodes.confirm.onclick();
  assert.equal(calls.length, 3);
  await button().onclick();
  await Promise.all([nodes.confirm.onclick(), nodes.confirm.onclick()]);
  assert.deepEqual(calls.slice(3), [
    {action: 'plan', category: 'training', revision: 'r1'},
    {action: 'clear', category: 'training', revision: 'r1', plan: 'fresh', confirm: true}, 'get'
  ]);
  assert.match(nodes.status.text, /已移除 42 B/);
  assert.equal(button().disabled, true);
});

test('location changes require a viable plan and use exactly the reviewed paths', async () => {
  const {nodes, calls, replies} = await panel();
  const plan = {plan: 'move', drives: [{label: 'B', free: 100, total: 200, required: 150}], notes: ['空间不足']};
  replies.push({...plan, can_apply: false}, {...plan, can_apply: true, notes: [], drives: []}, {}, snapshot);
  nodes.preview_dir.value = '/next';
  await nodes.locations.submit();
  assert.equal(nodes.confirm.hidden, true);
  assert.match(nodes.details.text, /不会移动.*150 B.*空间不足/);
  nodes.cancel.onclick();
  await nodes.locations.submit();
  nodes.preview_dir.value = '/changed';
  await nodes.confirm.onclick();
  const target = {...locations, preview_dir: '/next'};
  assert.deepEqual(calls.slice(2), [
    {action: 'location_plan', revision: 'r1', locations: target},
    {action: 'location_apply', revision: 'r1', locations: target, plan: 'move', confirm: true}, 'get'
  ]);
});

test('budget submission converts MiB and preserves unsaved location edits', async () => {
  const {nodes, calls, replies} = await panel();
  const next = {...budgets, gallery_bytes: 65536 * MiB, index_batch: 1};
  replies.push({}, {...snapshot, budgets: next});
  nodes.preview_dir.value = '/edited';
  nodes.gallery_bytes.value = '65536';
  nodes.index_batch.value = '1';
  await nodes.budgets.submit();
  assert.deepEqual(calls, ['get', {action: 'budgets', revision: 'r1', budgets: next}, 'get']);
  assert.equal(nodes.preview_dir.value, '/edited');
});

test('conflict or lost refresh blocks stale actions until an explicit refresh succeeds', async () => {
  const {nodes, replies, calls} = await panel();
  replies.push(Object.assign(new Error('版本冲突'), {status: 409}), snapshot, {}, new Error('网络错误'), snapshot);
  await nodes.budgets.submit();
  assert.match(nodes.status.text, /版本冲突.*刷新/);
  assert.equal(nodes.controls.disabled, true);
  await nodes.budgets.submit();
  assert.equal(calls.length, 2);
  await nodes.refresh.onclick();
  await nodes.budgets.submit();
  assert.match(nodes.status.text, /已保存预算.*刷新失败.*网络错误/);
  assert.equal(nodes.controls.disabled, true);
  assert.equal(nodes.refresh.disabled, false);
  await nodes.refresh.onclick();
  assert.equal(nodes.controls.disabled, false);
  assert.equal(calls.length, 6);
});
