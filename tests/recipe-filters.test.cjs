const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../plugins/intake/static/recipe-filters.js'), 'utf8');

function mount() {
  const changes = [];
  const errors = [];
  const nodes = [];
  function el(tag, className = '', textContent = '') {
    const node = {
      tag, className, textContent, type: tag, value: '', children: [],
      appendChild(child) {
        if (typeof child !== 'string') child.parentNode = this;
        this.children.push(child);
      },
      append(...children) { children.forEach(child => this.appendChild(child)); },
      addEventListener(type, handler) { this[type] = handler; },
    };
    nodes.push(node);
    return node;
  }
  const window = {};
  vm.runInNewContext(source, {window, el, toast: message => errors.push(message), errText: error => error.message});
  const container = el('div');
  let selection = null;
  const filters = window.RecipeFilters.mount(container, {
    selected: () => selection,
    change: query => changes.push(structuredClone(query)),
  });
  const [form] = container.children;
  const fields = Object.fromEntries(nodes.filter(n => n.name).map(n => [n.name, n]));
  function dispatch(type) {
    let prevented = false;
    form[type]({preventDefault() { prevented = true; }});
    assert.ok(prevented);
  }
  return {
    fields, changes, errors, nodes, select(recipe) { selection = recipe; },
    read: () => structuredClone(filters.read()), restore: filters.restore, summary: filters.summary,
    submit: () => dispatch('submit'), reset: () => dispatch('reset'),
  };
}

test('library views share explicit filters without overwriting the outer search or scope', () => {
  const ui = mount();
  assert.deepEqual(ui.read(), {filters: {}, sort: 'newest'});
  const query = {sort: 'oldest', filters: {
    model: 'base', artist: 'ink', source: 'manual', collection: 'work', used_since: '2026-12-30 12:34:56',
    min_uses: 2, min_images: 0, max_images: 0, favorite: false, main: true, candidate: false,
    storage: 'external', status: 'missing', tags_all: ['A', 'B'], tags_any: ['C'], tags_none: ['D'],
    family_id: 'F', recipe_id: 'R', resource_id: 'I', loras_exact: [],
  }};
  ui.restore(query);
  assert.deepEqual(ui.changes, []);
  assert.equal(ui.fields.loras_exact.disabled, true);
  assert.equal(ui.fields.used_since.value, '2026-12-30T12:34:56');
  ui.submit();
  assert.deepEqual(ui.changes, [query]);
  ui.fields.used_since.value = '2026-12-30T12:34';
  assert.equal(ui.read().filters.used_since, '2026-12-30 12:34:00');
  ui.reset();
  assert.deepEqual(ui.changes[1], {filters: {}, sort: 'newest', reset: true});
  assert.equal(ui.fields.loras_exact.disabled, false);
  assert.equal(ui.fields.favorite.value, '');
});

test('LoRA filters preserve repeated names, two weight ranges, zeroes and small deltas', () => {
  const ui = mount();
  const values = {
    loras_all: ' A \n B ', loras_any: 'C\nA', loras_none: 'D', lora_count: '3', loras_exact: 'A\nB\n\nA',
    name: ' A ', model_min: '0', model_max: '0.700001', clip_min: '-0.3', clip_max: '1e-7',
  };
  for (const [key, value] of Object.entries(values)) ui.fields[key].value = value;
  ui.submit();
  const query = {sort: 'newest', filters: {
    loras_all: ['A', 'B'], loras_any: ['C', 'A'], loras_none: ['D'], lora_count: 3, loras_exact: ['A', 'B', 'A'],
    lora_weight: {name: 'A', model_min: 0, model_max: 0.700001, clip_min: -0.3, clip_max: 1e-7},
  }};
  assert.deepEqual(ui.changes, [query]);
  ui.reset();
  ui.restore(query);
  assert.deepEqual(ui.read(), query);
});

test('invalid combinations never submit a partial or broader query', () => {
  const ui = mount();
  const invalid = [
    {min_images: 2, max_images: 1}, {min_uses: -1}, {lora_count: 0.5},
    {lora_weight: {name: 'A'}}, {lora_weight: {model_min: 0}},
    {lora_weight: {name: 'A', clip_min: 0, clip_max: -0.1}}, {loras_any: Array(129).fill('A')},
  ];
  for (const filters of invalid) {
    ui.restore({filters});
    ui.submit();
  }
  assert.equal(ui.errors.length, invalid.length);
  assert.deepEqual(ui.changes, []);
  ui.restore({filters: {lora_count: 0}});
  ui.submit();
  assert.deepEqual(ui.changes[0].filters, {lora_count: 0});
});

test('a relation needs a reference and keeps it when a matching recipe is selected', () => {
  const ui = mount();
  const relation = ui.fields.relation;
  const label = ui.nodes.find(node => node.textContent === '未选择参照配方');
  const pin = ui.nodes.find(node => node.textContent === '以所选配方为参照');
  relation.value = 'weight';
  ui.submit();
  assert.equal(ui.changes.length, 0);
  assert.match(ui.errors[0], /参照/);
  ui.select({recipe_id: 'R', title: '原配方'});
  relation.change();
  assert.match(label.textContent, /原配方/);
  ui.select({recipe_id: 'R2', title: '变种'});
  for (const option of relation.children.slice(1)) {
    relation.value = option.value;
    relation.change();
    ui.submit();
    assert.deepEqual(ui.changes.at(-1).filters, {relation: option.value, relative_to: 'R'});
  }
  pin.click();
  assert.equal(ui.read().filters.relative_to, 'R2');
  ui.restore(ui.changes.find(query => query.filters.relation === 'weight'));
  assert.deepEqual(ui.read().filters, {relation: 'weight', relative_to: 'R'});
  assert.match(label.textContent, /R$/);
  relation.value = '';
  assert.deepEqual(ui.read().filters, {});
});

test('LoRA availability is independent of image status and includes a no-active-item filter', () => {
  const ui = mount();
  assert.deepEqual(ui.fields.lora_status.children.map(option => option.value), ['', 'complete', 'missing', 'unknown']);
  for (const value of ['complete', 'missing', 'unknown']) {
    ui.fields.status.value = 'available';
    ui.fields.lora_status.value = value;
    ui.submit();
    assert.deepEqual(ui.changes.at(-1).filters, {status:'available', lora_status:value});
  }
  const filters = {lora_count:0, lora_status:'complete'};
  ui.restore({filters});
  assert.deepEqual(ui.read().filters, filters);
  ui.reset();
  assert.deepEqual(ui.read().filters, {});
});

test('same stack pins a current recipe without inferring or replacing a name filter', () => {
  const ui = mount();
  const button = ui.nodes.find(node => node.tag === 'button' && node.textContent === '同栈不同搭配');
  assert.ok(ui.fields.relation.children.some(option => option.value === 'stack'));
  const recipe = {recipe_id:'R', current_version:'V', version:'old'};
  ui.select(recipe);
  button.click();
  assert.match(ui.errors[0], /当前版本/);
  ui.fields.relation.value = 'stack';
  ui.fields.relation.change();
  ui.submit();
  assert.deepEqual(ui.changes, []);
  ui.select({...recipe, version:'V'});
  button.click();
  const filters = {relation:'stack', relative_to:'R'};
  assert.deepEqual(ui.read().filters, filters);
  assert.equal(ui.summary({...filters, lora_status:'missing'}), '已用筛选 · 2 · LoRA 文件缺失 · 同栈不同搭配');
  ui.fields.loras_exact.value = 'B\nB';
  button.click();
  assert.deepEqual(ui.read().filters, {...filters, loras_exact:['B','B']});
  ui.restore({filters});
  ui.select({recipe_id:'match'});
  assert.deepEqual(ui.read().filters, filters);
  ui.reset();
  assert.deepEqual(ui.read().filters, {});
  assert.equal(ui.summary(ui.read().filters), '筛选与排序');
  assert.ok(ui.nodes.some(node => node.textContent === '未选择参照配方'));
});

test('copying active names uses the selected version and supports old flat stacks', () => {
  const ui = mount();
  const copy = ui.nodes.find(node => node.textContent === '填入所选配方的启用项');
  ui.restore({filters: {loras_exact: []}});
  ui.select({snapshot: {groups: [
    {loras: [{name: 'A, B'}, {name: 'off', active: false}]},
    {loras: [{name: 'A, B', active: true}, {name: 'C'}]},
  ]}});
  copy.click();
  assert.deepEqual(ui.read().filters, {loras_exact: ['A, B', 'A, B', 'C']});
  ui.select({snapshot: {loras: [{name: 'D'}, {name: 'off', active: 'False'}]}});
  copy.click();
  assert.deepEqual(ui.read().filters, {loras_exact: ['D']});
  ui.select({snapshot: {groups: []}});
  copy.click();
  assert.equal(ui.errors.length, 1);
  assert.deepEqual(ui.read().filters, {loras_exact: ['D']});
});
