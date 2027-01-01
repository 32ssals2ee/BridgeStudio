const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../web/static/work-references.js'), 'utf8');
const wardrobeSource = readFileSync(
  join(__dirname, '../plugins/creative_studio/static/wardrobe.js'),
  'utf8',
);
const groupKey = 'loraDrafts';
const previewImage = 'data:image/png;base64,iVBORw0KGgo=';

const plain = value => JSON.parse(JSON.stringify(value));
const triple = ({scope, resource_id, version}) => ({scope, resource_id, version});
const recipeRef = ({scope, recipe_id, version}) => ({scope, recipe_id, version});
const material = (id, version) => ({
  scope: 'material',
  resource_id: id,
  version,
  last_status: 'ready',
});
const recipe = (id, version, title, styleWords, artist) => ({
  scope: 'style',
  recipe_id: id,
  version,
  title,
  snapshot: {style_words: styleWords, artist},
});
const row = (name, strength, clipStrength, active = true) => ({
  name,
  strength,
  clipStrength,
  active,
});

function workload(instance = 'instance-a') {
  const state = {instance};
  const document = {
    getElementById(id) {
      if (id !== 'instanceSel') return null;
      return {
        get value() {
          return state.instance;
        },
        set value(value) {
          state.instance = value;
        },
      };
    },
  };
  const window = {};
  vm.runInNewContext(source, {window, document}, {filename: 'work-references.js'});
  return {references: window.WorkReferences, state};
}

class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.className = '';
    this.value = '';
    this.text = '';
    this.classList = {add() {}};
  }

  get textContent() {
    return this.children.length
      ? this.children.map(child => typeof child === 'string' ? child : child.textContent).join('')
      : this.text;
  }

  set textContent(value) {
    this.children = [];
    this.text = String(value);
  }

  append(...items) {
    this.children.push(...items);
  }

  prepend(...items) {
    this.children.unshift(...items);
  }

  replaceChildren(...items) {
    this.children = [...items];
  }

  add(item) {
    this.children.push(item);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name];
  }
}

function wardrobeHarness(related) {
  class FakeOption extends FakeNode {
    constructor(text, value) {
      super('option');
      this.textContent = text;
      this.value = String(value);
    }
  }

  const head = new FakeNode('head');
  const document = {
    head,
    createElement: tag => new FakeNode(tag),
    querySelector: selector => selector === 'link[data-wardrobe]'
      ? head.children.find(node => node.tag === 'link' && Object.hasOwn(node.dataset, 'wardrobe'))
      : null,
  };
  const window = {parent: {MimiWorks: {related}}};
  const context = {document, Option: FakeOption, URLSearchParams, Math, window};
  vm.createContext(context);
  vm.runInContext(
    `${wardrobeSource.replace(/^export\s+/gm, '')}\nglobalThis.mountWardrobe=mountWardrobe;`,
    context,
  );
  return context.mountWardrobe;
}

function wardrobeButton(root) {
  const pending = [root];
  while (pending.length) {
    const node = pending.shift();
    if (node.tag === 'button' && node.textContent === '查看关联原图') return node;
    for (const child of node.children || []) {
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return null;
}

function outfit(id) {
  return {
    id,
    title: '套装',
    tags: [],
    mode: 'append',
    positive: '套装正文',
    previews: [{id: `${id}-preview`, image: previewImage}],
    styles: [{id: `${id}-style`, title: '变式', tags: [], mode: 'append', positive: '变式正文'}],
    views: [{id: `${id}-view`, title: '正面', mode: 'append', positive: '正面正文'}],
  };
}

test('recipe and image source replaces the previous recipe and prunes only managed resources', () => {
  const {references} = workload();
  const oldResource = material('old-resource', 'r1');
  const keepResource = material('unmanaged', 'r1');
  const newResource = material('new-resource', 'r2');
  const oldRecipe = recipe('style-old', 'r1', '旧配方', 'old words', 'old artist');
  const newRecipe = recipe('style-new', 'r2', '新配方', 'new words', 'new artist');
  const oldMoss = row('old-moss.safetensors', 0.8, 0.4);
  const newMoss = row('new-moss.safetensors', 0.6, 0.3);
  const links = {
    materials: [oldResource, keepResource, newResource],
    selected: recipeRef(newRecipe),
    applied: [{
      target: 'instance-a',
      resource: triple(oldResource),
      recipe: recipeRef(oldRecipe),
      fields: {prompt: 'old words', cfg: 7},
      groups: {moss: [oldMoss]},
    }],
  };

  references.bind(
    links,
    {
      params: {prompt: 'new words', cfg: 9},
      [groupKey]: {moss: {active: true, stack: [newMoss]}},
    },
    {recipe: newRecipe, image: newResource},
    'prompt',
    '',
  );

  assert.deepEqual(plain(links.applied), [{
    target: 'instance-a',
    resource: triple(newResource),
    recipe: recipeRef(newRecipe),
    fields: {prompt: 'new words', cfg: 9},
    groups: {moss: [newMoss]},
    name: '新配方',
    words: 'new words, new artist',
  }]);
  assert.deepEqual(links.materials, [keepResource, newResource]);
  assert.deepEqual(links.selected, recipeRef(newRecipe));
});

test('image source keeps unchanged prior field and LoRA contributions while clearing project links', () => {
  const {references} = workload();
  const image = material('reference', 'v3');
  const oldRecipe = recipe('style-old', 'r1', '旧配方', 'old words', 'old artist');
  const oldMoss = row('old-moss.safetensors', 0.8, 0.4);
  const oldK2 = row('old-k2.safetensors', 0.5, 0.25, false);
  const links = {
    wardrobe: {actorId: 'actor-a', rev: 3, look: {setId: 'set-a'}},
    character: {actorId: 'actor-a', rev: 3, target: 'instance-a'},
    creativePage: {page: 'page-a', rev: 3, target: 'instance-a'},
    selected: recipeRef(oldRecipe),
    materials: [image],
    applied: [{
      target: 'instance-a',
      recipe: recipeRef(oldRecipe),
      fields: {prompt: 'old words', seed: 9, negative: 'blur'},
      groups: {moss: [oldMoss], k2: [oldK2]},
    }],
  };

  references.bind(
    links,
    {params: {prompt: 'image prompt', negative: 'soft'}},
    {image},
    'prompt',
    '',
  );

  assert.equal(links.wardrobe, undefined);
  assert.equal(links.character, undefined);
  assert.equal(links.creativePage, undefined);
  assert.deepEqual(links.selected, recipeRef(oldRecipe));
  assert.deepEqual(plain(links.applied), [
    {
      target: 'instance-a',
      recipe: recipeRef(oldRecipe),
      fields: {seed: 9},
      groups: {moss: [oldMoss], k2: [oldK2]},
    },
    {
      target: 'instance-a',
      resource: triple(image),
      fields: {prompt: 'image prompt', negative: 'soft'},
      groups: {},
    },
  ]);
  assert.deepEqual(links.materials, [image]);
});

test('replacing one LoRA group preserves contributions from the other group', () => {
  const {references} = workload();
  const oldRecipe = recipe('style-old', 'r1', '旧配方', 'old words', 'old artist');
  const newRecipe = recipe('style-new', 'r2', '新配方', 'new words', 'new artist');
  const oldMoss = row('old-moss.safetensors', 0.8, 0.4);
  const oldK2 = row('old-k2.safetensors', 0.5, 0.25);
  const newMoss = row('new-moss.safetensors', 0.6, 0.3);
  const links = {
    applied: [{
      target: 'instance-a',
      recipe: recipeRef(oldRecipe),
      fields: {prompt: 'old words'},
      groups: {moss: [oldMoss], k2: [oldK2]},
    }],
  };

  references.bind(
    links,
    {
      params: {prompt: 'new words'},
      [groupKey]: {moss: {active: true, stack: [newMoss]}},
    },
    {recipe: newRecipe},
    'prompt',
    '',
  );

  assert.deepEqual(plain(links.applied), [
    {
      target: 'instance-a',
      recipe: recipeRef(oldRecipe),
      fields: {},
      groups: {k2: [oldK2]},
    },
    {
      target: 'instance-a',
      recipe: recipeRef(newRecipe),
      fields: {prompt: 'new words'},
      groups: {moss: [newMoss]},
      name: '新配方',
      words: 'new words, new artist',
    },
  ]);
});

test('appending leaves project links intact and records only the appended prompt words', () => {
  const {references} = workload();
  const oldRecipe = recipe('style-old', 'r1', '旧配方', 'old words', 'old artist');
  const newRecipe = recipe('style-new', 'r2', '新配方', 'new words', 'new artist');
  const oldMoss = row('old-moss.safetensors', 0.8, 0.4);
  const oldK2 = row('old-k2.safetensors', 0.5, 0.25);
  const appendedMoss = row('append.safetensors', 0.35, 0.2);
  const links = {
    wardrobe: {actorId: 'actor-a', rev: 3, look: {setId: 'set-a'}},
    character: {actorId: 'actor-a', rev: 3, target: 'instance-a'},
    creativePage: {page: 'page-a', rev: 3, target: 'instance-a'},
    applied: [{
      target: 'instance-a',
      recipe: recipeRef(oldRecipe),
      fields: {prompt: '原词', seed: 7},
      groups: {moss: [oldMoss], k2: [oldK2]},
    }],
  };

  references.bind(
    links,
    {
      params: {prompt: '原词, 画风词', seed: 42},
      [groupKey]: {moss: {append: true, active: true, stack: [appendedMoss]}},
    },
    {recipe: newRecipe},
    'prompt',
    '原词',
  );

  assert.deepEqual(links.wardrobe, {actorId: 'actor-a', rev: 3, look: {setId: 'set-a'}});
  assert.deepEqual(links.character, {actorId: 'actor-a', rev: 3, target: 'instance-a'});
  assert.deepEqual(links.creativePage, {page: 'page-a', rev: 3, target: 'instance-a'});
  assert.deepEqual(plain(links.applied), [
    {
      target: 'instance-a',
      recipe: recipeRef(oldRecipe),
      fields: {prompt: '原词'},
      groups: {moss: [oldMoss], k2: [oldK2]},
    },
    {
      target: 'instance-a',
      recipe: recipeRef(newRecipe),
      fields: {prompt: '画风词', seed: 42},
      groups: {moss: [appendedMoss]},
      name: '新配方',
      words: 'new words, new artist',
    },
  ]);
});

test('input versions replace the same upload reference and keep distinct uploads separate', () => {
  const {references, state} = workload();
  const v1 = {scope: 'intake', resource_id: 'image-a', version: 'v1', last_status: 'ready'};
  const v2 = {...v1, version: 'v2'};
  const links = {};

  assert.deepEqual(plain(references.resource(v1)), {
    scope: 'intake',
    resource_id: 'image-a',
    version: 'v1',
  });
  assert.equal(references.resource({scope: 'intake', resource_id: 'image-a'}), undefined);

  references.input(links, v1, 'upload-ref-1');
  assert.deepEqual(plain(links.applied), [{
    target: 'instance-a',
    resource: {scope: 'intake', resource_id: 'image-a', version: 'v1'},
    input: 'upload-ref-1',
  }]);

  references.input(links, v2, 'upload-ref-1');
  assert.deepEqual(plain(links.applied), [{
    target: 'instance-a',
    resource: {scope: 'intake', resource_id: 'image-a', version: 'v2'},
    input: 'upload-ref-1',
  }]);

  state.instance = 'instance-b';
  references.input(links, v2, 'upload-ref-2');
  assert.deepEqual(plain(links.applied), [
    {
      target: 'instance-a',
      resource: {scope: 'intake', resource_id: 'image-a', version: 'v2'},
      input: 'upload-ref-1',
    },
    {
      target: 'instance-b',
      resource: {scope: 'intake', resource_id: 'image-a', version: 'v2'},
      input: 'upload-ref-2',
    },
  ]);
});

test('explicit applied edits pass through and utility helpers stay stable', () => {
  const {references} = workload();
  const links = {
    applied: [{target: 'instance-a', resource: triple(material('kept', 'v1'))}],
    materials: [material('kept', 'v1')],
  };
  const original = structuredClone(links);
  references.bind(
    links,
    {applied: []},
    {recipe: recipe('ignored', 'r1', '忽略', 'ignored', 'ignored')},
    'prompt',
    '',
  );
  assert.deepEqual(plain(links), original);

  const plan = {
    workflow: 'anima',
    name: 'night',
    revision: 'rev-9',
    params: {style_words: 'glow'},
  };
  assert.deepEqual(plain(references.style(plan)), {
    recipe: {
      scope: 'workflow-style',
      recipe_id: '["anima","night"]',
      version: 'rev-9',
      title: 'night',
      snapshot: {style_words: 'glow'},
    },
  });
  assert.equal(references.style({...plan, work_version: 'work-7'}).recipe.version, 'work-7');

  const mixed = {
    wardrobe: {actorId: 'a'},
    character: {actorId: 'a'},
    creativePage: {page: 'p'},
    applied: [{target: 'instance-a'}],
    materials: [],
  };
  references.clearProject(mixed);
  assert.deepEqual(plain(mixed), {applied: [{target: 'instance-a'}], materials: []});
});

test('public and private wardrobe details reuse the shared related-originals entry', () => {
  const calls = [];
  const mountWardrobe = wardrobeHarness(identity => calls.push(plain(identity)));
  const privateOutfit = outfit('private-set');
  const privateActor = {
    id: 'oc-a',
    title: '专属角色',
    oc: true,
    clothes: [],
    wardrobe: {sets: [privateOutfit]},
  };
  const privateRoot = new FakeNode('div');
  mountWardrobe(privateRoot, {
    characters: [privateActor],
    expressions: [],
    actorId: 'oc-a',
    initial: {
      setId: 'private-set',
      styleId: 'private-set-style',
      viewId: 'private-set-view',
      previewId: 'private-set-preview',
    },
    actions: () => [],
  });
  const privateButton = wardrobeButton(privateRoot);
  assert.ok(privateButton);
  privateButton.onclick();
  assert.deepEqual(calls.at(-1), {
    wardrobe: {
      actorId: 'oc-a',
      look: {
        setId: 'private-set',
        styleId: 'private-set-style',
        viewId: 'private-set-view',
      },
    },
  });

  const publicSet = outfit('public-set');
  const sharedActor = {
    id: 'actor-a',
    title: '公共角色',
    oc: false,
    clothes: [],
    wardrobe: {sets: []},
    sharedWardrobe: {
      sets: [],
      links: [{setId: 'public-set'}],
    },
  };
  const sharedRoot = new FakeNode('div');
  mountWardrobe(sharedRoot, {
    characters: [sharedActor],
    expressions: [],
    actorId: 'actor-a',
    initial: {
      scope: 'shared',
      setId: 'public-set',
      styleId: 'public-set-style',
      viewId: 'public-set-view',
      previewId: 'public-set-preview',
    },
    sharedWardrobe: {sets: [publicSet]},
    actions: () => [],
  });
  const publicButton = wardrobeButton(sharedRoot);
  assert.ok(publicButton);
  publicButton.onclick();
  assert.deepEqual(calls.at(-1), {
    wardrobe: {
      actorId: 'actor-a',
      look: {
        scope: 'shared',
        setId: 'public-set',
        styleId: 'public-set-style',
        viewId: 'public-set-view',
      },
    },
  });
});
