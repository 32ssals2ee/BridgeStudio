// Offline checks for first-run setup wizard scanning, path import and save messaging.
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = join(__dirname, '..');
const setupSrc = ['setup-paths.js','setup.js'].map(name => readFileSync(join(root, 'web/static', name), 'utf8')).join('\n');

function harness(){
  const elements = new Map();
  const apiCalls = [];
  let apiImpl = null;
  let timerCount = 0;
  function makeEl(id){
    return {
      id, value: '', checked: false, disabled: false, textContent: '', innerHTML: '',
      style: {}, dataset: {}, options: [], files: [], children: [], hidden: true,
      classList: {add(){}, remove(){}, toggle(){}},
      addEventListener(){}, appendChild(child){ this.children.push(child); }, querySelectorAll(){ return []; },
      querySelector(){ return null; }, focus(){}, click(){},
    };
  }
  function el(id){
    if(!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  }
  const context = {
    console, URL, URLSearchParams, Set, Map, Promise,
    esc: value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch])),
    setTimeout: () => { timerCount += 1; return timerCount; },
    clearTimeout: () => {},
    location: {search: '', href: 'http://localhost/'},
    document: {
      querySelector: sel => sel.startsWith('#') ? el(sel.slice(1)) : null,
      createElement: tag => makeEl(tag),
    },
    $: sel => sel.startsWith('#') ? el(sel.slice(1)) : null,
    api: async (path, opts = {}) => {
      apiCalls.push([path, opts]);
      if(apiImpl) return apiImpl(path, opts);
      return {};
    },
    toast: () => {},
    loadWorkflows: () => {},
    refreshStatus: () => {},
  };
  vm.createContext(context);
  vm.runInContext(setupSrc +
    '\nglobalThis.__setup = {setupState, scanSetup, importWfPath, saveSetup, renderWfImportResults, renderWfList, renderDefaultWf};', context);
  return {context, el, apiCalls, setApi(fn){ apiImpl = fn; }};
}

test('first launch fills only a unique root once, reopening skips discovery', async () => {
  let saved = '';
  const actions = [];
  for(const h of [harness(), harness()]){
    h.setApi(async (path, opts) => {
      if(path === '/api/setup/status') return {needs_setup: !saved, instance:'default'};
      assert.equal(path, '/api/setup/paths');
      const body = JSON.parse(opts.body);
      actions.push(body.action);
      if(body.action === 'discover') return {revision:'r', selected:'root', comfy_dirs:[{path:'root'}]};
      assert.deepEqual(body, {action:'fill', path:'root', revision:'r'});
      saved = body.path;
    });
    await Promise.all([h.context.checkSetup(), h.context.checkSetup()]);
    assert.equal(h.el('pathNotice').hidden, true);
  }
  assert.deepEqual(actions, ['discover','fill']);
});

test('cancelling a background lookup or editing a pending scan ignores late results', async () => {
  const h = harness();
  let finish;
  h.setApi(async path => {
    if(path === '/api/setup/status') return {needs_setup:true, instance:'default'};
    return new Promise(resolve => { finish = resolve; });
  });
  const pending = h.context.checkSetup();
  await new Promise(resolve => setImmediate(resolve));
  h.el('pathDismiss').onclick();
  finish({selected:'old', comfy_dirs:[{path:'old'}]});
  await pending;
  assert.equal(h.apiCalls.length, 2);
  for(const cancel of [true, false]){
    const scan = h.context.scanSetup('old');
    h.el('comfyManual').value = 'typed';
    if(cancel) h.el('cancelDetection').onclick();
    else h.el('comfyManual').oninput();
    finish({comfy_dirs:[{path:'old'}], workflows:[{path:'wrong'}]});
    await scan;
    assert.equal(h.context.__setup.setupState.picked, null);
    assert.equal(h.el('comfyManual').value, 'typed');
    assert.equal(h.context.__setup.setupState.wfs.length, 0);
  }
});

test('cancel releases manual scan immediately and the old request cannot finish its replacement', async () => {
  const h = harness();
  const pending = [];
  h.setApi(path => {
    if(path === '/api/workflows') return {workflows:[]};
    return new Promise(resolve => pending.push(resolve));
  });
  const button = h.el('comfyManualScan');
  h.el('comfyManual').value = 'first';
  const first = button.onclick();
  h.el('cancelDetection').onclick();
  assert.equal(button.disabled, false);
  h.el('comfyManual').value = 'corrected';
  const second = button.onclick();
  pending[0]({comfy_dirs:[{path:'first'}]});
  await first;
  assert.equal(button.disabled, true);
  assert.equal(h.context.__setup.setupState.picked, null);
  pending[1]({comfy_dirs:[{path:'corrected'}]});
  await second;
  assert.equal(button.disabled, false);
  assert.equal(h.context.__setup.setupState.picked, 'corrected');
});

test('an empty lookup can recover by folder choice and save the clicked root and revision', async () => {
  const h = harness();
  let submitted;
  h.setApi(async (path, opts) => {
    if(path === '/api/setup/status') return {needs_setup:true, instance:'default'};
    if(path === '/api/setup/paths') return JSON.parse(opts.body).action === 'pick'
      ? {path:'package'} : {comfy_dirs:[]};
    if(path === '/api/setup/scan?comfy_dir=package') return {comfy_dirs:[{path:'one'},{path:'two'}]};
    if(path === '/api/setup/scan?comfy_dir=two') return {
      comfy_dirs:[{path:'two'}], revision:'second', lora_override:'manual', workflows:[]};
    if(path === '/api/workflows') return {workflows:[]};
    if(path === '/api/setup/save') { submitted = JSON.parse(opts.body); return {imported:[]}; }
    throw Error('unexpected ' + path);
  });
  await h.context.checkSetup();
  assert.match(h.el('pathStatus').textContent, /未找到/);
  await h.el('pathReview').onclick();
  await h.el('pickComfy').onclick();
  assert.equal(h.context.__setup.setupState.picked, null);
  assert.equal(h.el('comfyList').children.length, 2);
  await h.el('comfyList').children[1].onclick();
  assert.equal(h.el('comfyManual').value, 'two');
  assert.equal(h.el('loraManual').value, 'manual');
  await h.context.saveSetup();
  assert.equal(submitted.comfy_dir, 'two');
  assert.equal(submitted.revision, 'second');
  assert.ok(!('lora_dir' in submitted) && !('lora_auto' in submitted));
});

test('manual LoRA changes survive a slow response and reset explicitly to automatic', async () => {
  const h = harness();
  const saved = [];
  let finish;
  h.setApi(async (path, opts) => {
    if(path === '/api/setup/scan') return new Promise(resolve => { finish = resolve; });
    if(path === '/api/setup/scan?comfy_dir=root&lora_auto=1') return {comfy_dirs:[{path:'root'}]};
    if(path === '/api/workflows') return {workflows:[]};
    if(path === '/api/setup/save') { saved.push(JSON.parse(opts.body)); return {imported:[]}; }
    throw Error('unexpected ' + path);
  });
  const pending = h.context.scanSetup('');
  h.el('loraManual').value = 'edited';
  h.el('loraManual').oninput();
  finish({comfy_dirs:[{path:'root'}], lora_override:'old'});
  await pending;
  await h.context.saveSetup();
  assert.equal(saved[0].lora_dir, 'edited');
  await h.el('loraAuto').onclick();
  await h.context.saveSetup();
  assert.equal(saved[1].lora_auto, true);
  assert.ok(!('lora_dir' in saved[1]));
});

test('toggling a workflow row refreshes default-workflow pending options and clears stale default', async () => {
  const h = harness();
  const s = h.context.__setup;
  s.setupState.picked = 'virtual-comfy';
  s.setupState.wfs = [{path: 'virtual-comfy/pending.json', name: 'pending', folder: '', nodes: 1, registered: false}];
  s.setupState.selected = new Set();
  s.setupState.defaultPath = '';
  h.setApi(async path => {
    if(path.startsWith('/api/workflows')) return {workflows: [], default: ''};
    throw new Error('unexpected ' + path);
  });
  const row = {
    dataset: {path: 'virtual-comfy/pending.json'},
    classList: {toggle(){}}, querySelector: () => null, onclick: null,
  };
  h.el('wfList').querySelectorAll = sel => sel === '.pick' ? [row] : [];
  const realDefault = s.renderDefaultWf;
  let defaultCalls = 0;
  h.context.renderDefaultWf = async () => { defaultCalls += 1; return realDefault(); };
  s.renderWfList();
  assert.equal(typeof row.onclick, 'function');
  row.onclick();
  assert.equal(defaultCalls, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.el('defaultWf').innerHTML, /待导入/);
  assert.match(h.el('defaultWf').innerHTML, /virtual-comfy\/pending\.json/);
  assert.equal(s.setupState.selected.size, 1);

  s.setupState.defaultPath = 'virtual-comfy/pending.json';
  row.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.setupState.selected.size, 0);
  assert.equal(s.setupState.defaultPath, '');
});

test('initial scan sets picked dir and renders counts from returned data', async () => {
  const h = harness();
  const s = h.context.__setup;
  h.setApi(async path => {
    if(path === '/api/setup/scan'){
      return {
        comfy_dirs: [{path: 'virtual-comfy', source: '磁盘扫描'}],
        workflows: [{path: 'virtual-comfy/workflows/demo.json', name: 'demo',
          folder: 'user/default/workflows', nodes: 2, registered: false}],
        workflows_truncated: false, workflows_scanned: 1, workflows_limit: 2000,
        loras: {exists: true, count: 3, dirs: []}, lora_loaders: [],
      };
    }
    if(path === '/api/workflows') return {workflows: [], default: ''};
    throw new Error('unexpected ' + path);
  });
  await s.scanSetup('');
  assert.equal(s.setupState.picked, 'virtual-comfy');
  assert.equal(s.setupState.wfs.length, 1);
  assert.match(h.el('setupMsg').textContent, /找到 1 个 ComfyUI、1 个工作流、3 个 LoRA/);
});

test('path import keeps success message after rescan and records the imported workflow', async () => {
  const h = harness();
  const s = h.context.__setup;
  let scanDir = null;
  let resultsRendered = 0;
  let defaultRendered = 0;
  h.context.scanSetup = async dir => {
    scanDir = dir;
    h.el('setupMsg').textContent = '找到 1 个 ComfyUI、32 个工作流、339 个 LoRA';
  };
  h.context.renderWfImportResults = () => { resultsRendered += 1; };
  h.context.renderDefaultWf = async () => { defaultRendered += 1; };
  h.setApi(async path => {
    assert.equal(path, '/api/setup/import');
    return {id: 'demo_id', name: 'Demo', nodes: 3, prompt_slot: null, notes: ['素材缺失']};
  });
  s.setupState.picked = 'virtual-comfy';
  s.setupState.selected = new Set();
  h.el('wfPath').value = 'external/demo.json';
  h.el('wfOverwrite').checked = false;
  h.el('loraLoader').value = '';
  await s.importWfPath();
  const msg = h.el('setupMsg').textContent;
  assert.match(msg, /已导入 Demo/);
  assert.match(msg, /找到 1 个 ComfyUI、32 个工作流、339 个 LoRA/);
  assert.equal(scanDir, 'virtual-comfy');
  assert.equal(resultsRendered, 1);
  assert.equal(defaultRendered, 1);
  assert.equal(s.setupState.defaultId, 'demo_id');
  assert.deepEqual(JSON.parse(JSON.stringify(s.setupState.pathImports)),
    [{id: 'demo_id', name: 'Demo', path: 'external/demo.json'}]);
  assert.equal(s.setupState.wfResults.length, 1);
  assert.equal(s.setupState.wfResults[0].ok, true);
  assert.ok(s.setupState.wfResults[0].lines.includes('无提示词槽位'));
  assert.ok(!s.setupState.selected.has('external/demo.json'));
});

test('save explains zero new imports when workflows were already path-imported', async () => {
  const h = harness();
  const s = h.context.__setup;
  s.setupState.picked = 'virtual-comfy';
  s.setupState.wfs = [];
  s.setupState.selected = new Set();
  s.setupState.pathImports = [{id: 'demo_id', name: 'Demo', path: 'external/demo.json'}];
  h.el('comfyManual').value = '';
  h.el('defaultWf').value = '';
  h.el('loraManual').value = '';
  h.el('loraLoader').value = '';
  h.el('wfOverwrite').checked = false;
  h.setApi(async (path, opts) => {
    if(path === '/api/setup/save'){
      assert.deepEqual(JSON.parse(opts.body).workflows, []);
      return {imported: []};
    }
    throw new Error('unexpected ' + path);
  });
  await s.saveSetup();
  const msg = h.el('setupMsg').textContent;
  assert.match(msg, /已保存。没有需要新导入的工作流/);
  assert.match(msg, /此前已通过路径导入 1 个：demo_id/);
  assert.ok(!/成功导入 0 个/.test(msg));
});

test('save reports skipped registered selection instead of zero-import wording', async () => {
  const h = harness();
  const s = h.context.__setup;
  s.setupState.picked = 'virtual-comfy';
  s.setupState.wfs = [{path: 'virtual-comfy/wf.json', id: 'wf', name: 'wf', registered: true}];
  s.setupState.selected = new Set(['virtual-comfy/wf.json']);
  s.setupState.pathImports = [];
  h.el('comfyManual').value = '';
  h.el('defaultWf').value = '';
  h.el('loraManual').value = '';
  h.el('loraLoader').value = '';
  h.el('wfOverwrite').checked = false;
  h.setApi(async (path, opts) => {
    if(path === '/api/setup/save'){
      assert.deepEqual(JSON.parse(opts.body).workflows, []);
      return {imported: []};
    }
    throw new Error('unexpected ' + path);
  });
  await s.saveSetup();
  const msg = h.el('setupMsg').textContent;
  assert.match(msg, /没有需要新导入的工作流（所选 1 个均已注册，无需重复导入）/);
  assert.ok(!/成功导入 0 个/.test(msg));
});

test('scan associates a saved default workflow id with its framework row', async () => {
  const h = harness(); const s = h.context.__setup;
  const fwPath = 'app/workflows/_builtin/moss.json';
  h.setApi(async path => {
    if(path.startsWith('/api/setup/scan')) return {
      comfy_dirs: [{path: 'virtual-comfy', source: '指定'}],
      workflows: [{path: fwPath, id: 'moss', name: 'MOSS 基础文生图', folder: '框架基础工作流',
        nodes: 10, registered: true, source: 'framework'}],
      workflows_truncated: false, workflows_scanned: 1, workflows_limit: 2000,
      loras: {exists: true, count: 0, dirs: []}, lora_loaders: [],
    };
    if(path.startsWith('/api/workflows')) return {default: 'moss', workflows: [
      {id: 'moss', name: 'MOSS 基础文生图', source: 'builtin', prompt_slot: 'positive'}]};
    if(path.startsWith('/api/net')) return {url: ''};
    return {};
  });
  await s.scanSetup('');
  assert.equal(s.setupState.defaultId, 'moss');
  assert.equal(s.setupState.defaultPath, fwPath);
  assert.match(h.el('wfList').innerHTML, /class="star on"/);
  assert.equal(s.setupState.selected.has(fwPath), false);
  s.setupState.selected = new Set([fwPath]);
  h.el('comfyManual').value = 'virtual-comfy';
  h.el('loraManual').value = ''; h.el('loraLoader').value = '';
  h.el('wfOverwrite').checked = false; h.el('defaultWf').value = 'moss';
  h.setApi(async (path, opts) => {
    if(path === '/api/setup/save') { assert.deepEqual(JSON.parse(opts.body).workflows, []); return {imported: []}; }
    if(path === '/api/config') return {};
    if(path.startsWith('/api/workflows')) return {default: 'moss', workflows: []};
    return {};
  });
  await s.saveSetup();
  assert.match(h.el('setupMsg').textContent, /框架内置 1 个/);
});

test('framework builtin scan rows are labeled and never sent as import candidates', async () => {
  const h = harness();
  const s = h.context.__setup;
  s.setupState.picked = 'virtual-comfy';
  s.setupState.wfs = [
    {path: 'app/workflows/_builtin/moss.json', id: 'moss', name: 'MOSS 基础文生图',
      folder: '框架基础工作流', nodes: 10, registered: true, source: 'framework'},
    {path: 'virtual-comfy/user/default/workflows/group/nested.json', id: 'nested', name: 'nested',
      folder: 'user/default/workflows/group', nodes: 2, registered: false, source: 'comfyui'},
  ];
  s.setupState.selected = new Set([
    'app/workflows/_builtin/moss.json',
    'virtual-comfy/user/default/workflows/group/nested.json',
  ]);
  s.setupState.pathImports = [];
  s.renderWfList();
  assert.match(h.el('wfList').innerHTML, /框架基础工作流.*框架内置.*已注册/);
  h.el('comfyManual').value = 'virtual-comfy';
  h.el('loraManual').value = '';
  h.el('loraLoader').value = '';
  h.el('wfOverwrite').checked = true;
  h.el('defaultWf').value = 'moss';
  let payload = null;
  h.setApi(async (path, opts) => {
    if(path === '/api/setup/save'){
      payload = JSON.parse(opts.body);
      return {imported: [{id: 'nested', path: 'virtual-comfy/user/default/workflows/group/nested.json'}]};
    }
    if(path === '/api/config') return {};
    if(path.startsWith('/api/workflows')) return {workflows: [], default: ''};
    return {};
  });
  await s.saveSetup();
  assert.ok(payload);
  assert.equal(payload.workflows.length, 1);
  assert.equal(payload.workflows[0].path, 'virtual-comfy/user/default/workflows/group/nested.json');
  assert.equal(s.setupState.defaultId, 'moss');
  assert.match(h.el('setupMsg').textContent, /已保存/);
});
