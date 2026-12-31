// 通过 intake 的实际经典脚本挂载配方详情，模拟详情页使用到的 DOM 操作。
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.text = '';
  }
  set textContent(text) { this.text = text; this.children = []; }
  get textContent() { return this.text + this.children.map(node => node.textContent).join(''); }
  setAttribute(key, value) { this[key] = value; }
  append(...children) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }
  remove() {
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  insertBefore(child, before) {
    child.remove();
    child.parent = this;
    this.children.splice(this.children.indexOf(before), 0, child);
  }
  get previousElementSibling() { return this.parent.children[this.parent.children.indexOf(this) - 1]; }
  get nextElementSibling() { return this.parent.children[this.parent.children.indexOf(this) + 1]; }
  focus() { this.focused = true; }
  all() { return [this, ...this.children.flatMap(node => node.all())]; }
  querySelector(tag) { return this.all().find(node => node.tag === tag); }
  find(tag, text, index = 0) {
    const found = this.all().filter(node => node.tag === tag && node.text === text)[index];
    assert.ok(found, tag + ' ' + text + ' #' + index);
    return found;
  }
  field(text, index) { return this.find('label', text, index).children[0]; }
  click(text, index) { return this.find('button', text, index).onclick(); }
  expand(text) {
    const details = this.find('summary', text).parent;
    details.open = true;
    details.ontoggle();
    return details;
  }
}

const member = {name:'A', version:'1', active:true, model_weight:0.7, clip_weight:0.5};
const reference = {scope:'S', recipe_id:'R', version:'old'};
function detail(loras = [], extra = {}) {
  const snapshot = {model:'base', model_version:'1', style_words:'ink', workflow:'demo',
    params:{seed:'18446744073709551615'}, groups:loras.length ? [{stage:'moss', loras}] : [], ...extra};
  return {...reference, title:'水墨', current_version:'new', snapshot};
}

function mount(recipe, compare = null, save) {
  const document = {createElement:tag => new Element(tag), getElementById:() => ({}), querySelectorAll:() => []};
  const context = vm.createContext({window:{}, document});
  for (const script of ['app-core', 'app-styles', 'recipe-variants']) {
    vm.runInContext(readFileSync(join(__dirname, '../plugins/intake/static/' + script + '.js'), 'utf8'), context);
  }
  const root = new Element('div');
  const sent = [], errors = [];
  context.toast = text => errors.push(text);
  const {mount, diffText} = context.window.RecipeVariants;
  mount(root, recipe, {compare, save:async payload => {
    sent.push(JSON.parse(JSON.stringify(payload)));
    await save?.(payload);
  }});
  return {root, diffText, sent, errors};
}

test('recipe details keep repeated stage members, inactive rows and full precision', () => {
  const recipe = detail([], {groups:[{stage:'moss', loras:[member, {...member, version:'2', active:false}]},
    {stage:'k2', loras:[{name:'B', model_weight:0.700001, clip_weight:0}]}]});
  const {root} = mount(recipe);
  assert.match(root.textContent, /MOSS 段#1 A · 版本 1启用.*#2 A · 版本 2停用/);
  assert.match(root.textContent, /K2 段#3 B · 版本 未记录开关未知模型 0.700001 \/ CLIP 0/);
  assert.equal(root.querySelector('input'), undefined);
  assert.deepEqual(JSON.parse(root.expand('原始快照').querySelector('pre').textContent), recipe.snapshot);
});

test('family and related diff summaries report signed weights, missing channels and changes', () => {
  const {diffText} = mount(detail());
  assert.equal(diffText(null), '');
  const text = diffText({changes:['model_version', 'style_words', 'artist', 'stages'], reordered:true,
    weights:[{previous_position:0, position:1, name:'A', model_delta:0.000001, clip_delta:null}],
    added:[{...member, stage:'k2', position:0}], removed:[{...member, stage:'moss', position:2}]});
  assert.match(text, /底模版本变化.*画风词变化.*画师变化.*阶段分组变化.*加载顺序变化/);
  assert.match(text, /移除 #3 MOSS 段 A.*新增 #1 K2 段 A/);
  assert.match(text, /#1 → #2 A · 模型 \+0\.000001 \/ CLIP 未知/);
});

test('exact related revision uses the supplied delta and legacy unreadable stacks remain viewable', () => {
  const recipe = detail([member]);
  const compare = {...detail([{...member, clip_weight:0.5000001}]), recipe_id:'R2'};
  recipe.related = [{...reference, recipe_id:'R2', diff:{weights:[{
    name:'A', position:0, previous_position:0, model_delta:0, clip_delta:1e-7
  }]}}];
  assert.match(mount(recipe, compare).root.textContent, /模型 0 \/ CLIP \+1e-7/);
  const old = detail([null]);
  const {root} = mount(old);
  assert.match(root.textContent, /无法识别 LoRA 分组/);
  assert.doesNotMatch(root.textContent, /调整组合/);
  assert.deepEqual(JSON.parse(root.expand('原始快照').querySelector('pre').textContent), old.snapshot);
});

test('history comparison ignores other revisions, matches repeated members by occurrence and stage', () => {
  const b = {...member, name:'B'};
  const recipe = detail([member, b, member]);
  const compare = detail([b, member, {...member, model_weight:0.700001, clip_weight:0.45}], {model_version:'2'});
  compare.recipe_id = 'different';
  recipe.related = [{scope:'S', recipe_id:compare.recipe_id, version:'later', diff:{}}];
  const {root} = mount(recipe, compare);
  assert.match(root.textContent, /底模版本变化.*加载顺序变化.*#3 A · 模型 \+0.000001 \/ CLIP -0.05/);
  assert.doesNotMatch(root.textContent, /新增|移除/);
  const different = detail([], {groups:[{stage:'k2', loras:[{...member, active:false, version:'2'}]}]});
  const changed = mount(detail([member]), different).root.textContent;
  assert.match(changed, /移除 #1 MOSS 段 A（版本 1，启用）.*新增 #1 K2 段 A（版本 2，停用）/);
});

test('comparison handles scientific notation, negative and missing weights and group boundaries', () => {
  const tiny = {...member, model_weight:1e-8, clip_weight:undefined};
  const changed = {...member, model_weight:-2e-8};
  const first = detail([], {groups:[{stage:'k2', loras:[tiny]}, {stage:'k2', loras:[member]}]});
  const second = detail([], {groups:[{stage:'k2', loras:[changed, member]}, {stage:'k2', loras:[]}]});
  const {root} = mount(first, second);
  assert.match(root.textContent, /阶段分组变化.*模型 -0\.00000003 \/ CLIP 未知/);
});

test('member and stage edits preserve extensions and derive from the viewed version', async () => {
  const source = detail([member, {...member, marker:7}], {workflow:{nodes:[1]}, note:'note'});
  const original = structuredClone(source);
  const {root, sent} = mount(source);
  const editor = root.expand('调整组合');
  editor.field('变种名称').value = '二号';
  editor.field('模型权重', 1).value = '-0.700001';
  editor.field('CLIP 权重', 1).value = '0';
  editor.field('状态', 1).value = 'false';
  editor.field('LoRA 版本', 1).value = '2';
  editor.click('上移', 2);
  assert.equal(editor.field('模型权重').value, '-0.700001');
  editor.click('添加成员');
  editor.click('移除成员', 2);
  editor.click('添加阶段');
  editor.field('阶段', 1).value = 'k2';
  editor.field('整组状态', 1).value = 'false';
  editor.click('添加成员', 1);
  editor.field('LoRA 名称', 2).value = 'C';
  editor.click('下移');
  await editor.click('另存变种');
  assert.deepEqual(sent, [{action:'create', title:'二号', snapshot:{...original.snapshot,
    derived_from:reference, groups:[{stage:'k2', active:false, loras:[{name:'C', active:true, model_weight:1, clip_weight:1}]},
      {stage:'moss', loras:[{...member, marker:7, version:'2', active:false, model_weight:-0.700001, clip_weight:0}, member]}]}}]);
  assert.deepEqual(source, original);
});

test('failed, concurrent and repeated save attempts keep edits and permit retry', async () => {
  let reject;
  const first = new Promise((resolve, fail) => { reject = fail; });
  const {root, sent, errors} = mount(detail([member]), null, () => sent.length === 1 ? first : undefined);
  const editor = root.expand('调整组合');
  for (const invalid of ['1e400', '1e-400']) {
    editor.field('模型权重').value = invalid;
    await editor.click('另存变种');
  }
  assert.equal(sent.length, 0);
  assert.match(errors[0], /模型权重/);
  editor.field('模型权重').value = '1e-7';
  const pending = editor.click('另存变种');
  await editor.click('另存变种');
  assert.equal(sent.length, 1);
  reject(Object.assign(Error('版本过期'), {hint:'请刷新'}));
  await pending;
  assert.match(errors[2], /版本过期（请刷新）/);
  assert.equal(root.expand('调整组合').field('模型权重').value, '1e-7');
  await editor.click('另存变种');
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(sent[1].snapshot.groups[0].loras[0].model_weight, 1e-7);
});

test('a derived version cannot silently round an unsafe numeric seed', async () => {
  const {root, sent, errors} = mount(detail([member], {params:{seed:2 ** 60}}));
  await root.expand('调整组合').click('另存变种');
  assert.equal(sent.length, 0);
  assert.match(errors[0], /精度/);
});

test('artist-only, word-only and legacy candidate recipes retain unknown fields', async () => {
  const {root, sent, errors} = mount(detail());
  assert.match(root.textContent, /无 LoRA/);
  const editor = root.expand('调整组合');
  editor.field('画风词').value = '';
  await editor.click('另存变种');
  assert.match(errors[0], /画风词/);
  editor.field('画师').value = 'pen';
  await editor.click('另存变种');
  assert.deepEqual(sent[0].snapshot.groups, []);
  assert.equal(sent[0].snapshot.artist, 'pen');
  const legacy = mount({...reference, snapshot:{model:{unet:'base', vae:'v'}, loras:[{name:'A', strength:0.6}]}});
  const form = legacy.root.expand('调整组合');
  form.field('画风词').value = 'ink';
  await form.click('另存变种');
  assert.deepEqual(legacy.sent[0].snapshot, {model:'base', vae:'v', style_words:'ink',
    groups:[{loras:[{name:'A', model_weight:0.6}]}], derived_from:reference});
});
