// Image Meta Inspector 前端粘贴/拖入与图片类型白名单的离线检查（PR #9 审计修复）。
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = join(__dirname, '..');
const source = readFileSync(join(root, 'companions/ComfyUI-Image-Meta-Inspector/web/image_meta_inspector.js'), 'utf8');

class FakeFormData {
  constructor() {
    this.entries = [];
  }
  append(...args) {
    this.entries.push(args);
  }
}

function loadRuntime({nodes = []} = {}) {
  const uploads = [];
  const api = {
    addEventListener() {},
    fetchApi(path, init) {
      uploads.push({path, init});
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({name: 'uploaded.png', subfolder: ''}),
      });
    },
  };
  const app = {
    graph: {_nodes: nodes},
    canvas: {},
    registerExtension(ext) { this.extension = ext; },
    workflowManager: {},
  };
  const context = {
    console,
    api,
    app,
    setTimeout: () => 0,
    clearTimeout: () => {},
    URL,
    URLSearchParams,
    TextEncoder,
    FormData: FakeFormData,
    document: {
      getElementById: () => null,
      createElement: () => ({style: {}, appendChild() {}, addEventListener() {}}),
      head: {appendChild() {}},
    },
  };
  context.window = context;
  context.globalThis = context;
  context.addEventListener = () => {};
  context.open = () => {};
  context.HTMLElement = class HTMLElement {};
  context.HTMLInputElement = class HTMLInputElement extends context.HTMLElement {};
  context.HTMLTextAreaElement = class HTMLTextAreaElement extends context.HTMLElement {};
  vm.createContext(context);
  // 浏览器端是 ES module；离线测试只剥掉两个 import 并用上面的 app/api 桩。
  const code = source
    .replace(/^import .*$/gm, '')
    .replace(/import\.meta\.url/g, '"https://example.invalid/imi.js"')
    .replace(/await import\(url\.href\);?/g, 'await Promise.resolve();');
  vm.runInContext(code, context);
  const runtime = context.__imiRuntime;
  assert.ok(runtime, 'runtime mounted');
  return {context, runtime, app, api, uploads};
}

function makeNode(id, type = 'ImageMetaInspector') {
  const calls = [];
  const widget = {
    name: 'image',
    value: '',
    options: {values: []},
    callback(path) {
      calls.push(path);
    },
  };
  const node = {
    id,
    type,
    widgets: [widget],
    isUploading: false,
    onWidgetChanged(...args) {
      calls.push(args);
    },
    __calls: calls,
    widget,
  };
  return node;
}

function fileEntry(file) {
  return {
    clipboardData: {
      items: [{kind: 'file', getAsFile: () => file}],
      files: [],
      getData: () => '',
    },
  };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

test('save labels leave native SaveImage, API keys and saved selections intact', async () => {
  const {app} = loadRuntime();
  class Save { onNodeCreated() { this.widgets = [{name:'filename_prefix'}, {name:'mode', value:'普通 + 加密'}]; } }
  class Native {}
  await app.extension.beforeRegisterNodeDef(Native, {name:'SaveImage'});
  assert.equal(Native.prototype.onNodeCreated, undefined);
  await app.extension.beforeRegisterNodeDef(Save, {name:'BridgeStudioSaveImage'});
  const node = new Save();
  node.onNodeCreated();
  assert.deepEqual(node.widgets, [{name:'filename_prefix', label:'文件名前缀'}, {name:'mode', label:'保存方式', value:'普通 + 加密'}]);
});

test('isImageFile only accepts well-known bitmap types and extensions', () => {
  const {runtime} = loadRuntime();
  for (const [name, type] of [
    ['a.png', 'image/png'], ['a.jpg', 'image/jpeg'], ['a.jpeg', 'image/jpeg'],
    ['a.webp', 'image/webp'], ['a.gif', 'image/gif'], ['a.bmp', 'image/bmp'],
  ]) {
    assert.equal(runtime.isImageFile({name, type}), true, `${name} ${type}`);
  }
  assert.equal(runtime.isImageFile({name: 'a.svg', type: 'image/svg+xml'}), false);
  assert.equal(runtime.isImageFile({name: 'a.png', type: 'image/svg+xml'}), false);
  assert.equal(runtime.isImageFile({name: 'a.txt', type: 'text/plain'}), false);
  assert.equal(runtime.isImageFile({name: 'a.svg', type: ''}), false);
  assert.equal(runtime.isImageFile({name: 'no-type.bmp', type: ''}), true);
  assert.equal(runtime.isImageFile(null), false);
});

test('pasteTargetNode follows current > hovered > selected priority and never steals other image nodes', () => {
  const a = makeNode('1');
  const b = makeNode('2');
  const other = {id: '3', type: 'LoadImage', imgs: ['x.png']};
  const {runtime, app, context} = loadRuntime({nodes: [a, b, other]});

  app.canvas = {current_node: other, selected_nodes: {1: a, 2: b}};
  assert.equal(runtime.pasteTargetNode(), null);

  app.canvas = {current_node: a, selected_nodes: {2: b}};
  assert.equal(runtime.pasteTargetNode(), a);

  app.canvas = {current_node: null, selected_nodes: {1: a, 2: b}};
  assert.equal(runtime.pasteTargetNode(), b);

  // 通过节点表面 pointerenter 设置悬停优先级
  const listeners = {};
  a.__imiWrap = {
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
  };
  runtime.bindNodeSurface(a);
  listeners.pointerenter();
  app.canvas = {current_node: null, selected_nodes: {2: b}};
  assert.equal(runtime.pasteTargetNode(), a);
  listeners.pointerleave();
  assert.equal(runtime.pasteTargetNode(), b);
  // 确认绑定只在 canvas 等全局对象上，不需要 document 也可工作
  assert.ok(context.HTMLInputElement);
});

test('handlePaste uploads the clipboard image with ComfyUI input form fields', async () => {
  const node = makeNode('1');
  const {runtime, app, uploads, context, api} = loadRuntime({nodes: [node]});
  app.canvas = {current_node: node, selected_nodes: {}};
  const file = {name: 'shot.png', type: 'image/png'};
  const event = Object.assign(fileEntry(file), {
    defaultPrevented: false,
    target: null,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {},
  });
  runtime.handlePaste(event);
  await flush();
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.__imiHandled, true);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].path, '/upload/image');
  assert.equal(uploads[0].init.method, 'POST');
  assert.ok(uploads[0].init.body instanceof FakeFormData);
  const fields = uploads[0].init.body.entries;
  assert.deepEqual(fields[0], ['image', file, 'shot.png']);
  assert.deepEqual(fields[1], ['type', 'input']);
  assert.equal(node.widget.value, 'uploaded.png');
  assert.deepEqual(node.widget.options.values, ['uploaded.png']);
  assert.ok(node.__calls.includes('uploaded.png'));
  assert.ok(api);
  assert.ok(context);
});

test('handlePaste yields to editable inputs containing text and ignores SVG images', async () => {
  const node = makeNode('1');
  const {runtime, app, uploads, context} = loadRuntime({nodes: [node]});
  app.canvas = {current_node: node, selected_nodes: {}};
  const input = Object.assign(new context.HTMLInputElement(), {type: 'text', isContentEditable: false});
  const file = {name: 'shot.png', type: 'image/png'};
  const textEvent = Object.assign(fileEntry(file), {
    defaultPrevented: false,
    target: input,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {},
  });
  textEvent.clipboardData.getData = (kind) => (kind === 'text/plain' ? 'hello' : '');
  runtime.handlePaste(textEvent);
  await flush();
  assert.equal(textEvent.defaultPrevented, false);
  assert.equal(uploads.length, 0);

  // 剪贴板里只有 SVG：不是支持的位图，完全不接管
  const svgEvent = Object.assign(fileEntry({name: 'x.svg', type: 'image/svg+xml'}), {
    defaultPrevented: false,
    target: null,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {},
  });
  runtime.handlePaste(svgEvent);
  await flush();
  assert.equal(svgEvent.defaultPrevented, false);
  assert.equal(uploads.length, 0);

  // 可编辑控件但没有纯文本时仍允许粘贴图片
  const emptyTextEvent = Object.assign(fileEntry(file), {
    defaultPrevented: false,
    target: input,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {},
  });
  runtime.handlePaste(emptyTextEvent);
  await flush();
  assert.equal(emptyTextEvent.defaultPrevented, true);
  assert.equal(uploads.length, 1);
});

test('a late image upload never overwrites a newer selection or a replaced graph', async () => {
  for (const action of ['selection', 'graph', 'widget']) {
    const node = makeNode('1');
    const {runtime, app, api} = loadRuntime({nodes: [node]});
    app.canvas.current_node = node;
    let finish, captures = 0;
    app.workflowManager.activeWorkflow = {changeTracker: {captureCanvasState() { captures++; }}};
    api.fetchApi = () => new Promise(resolve => { finish = resolve; });
    runtime.handlePaste({...fileEntry({name: 'old.png', type: 'image/png'}), preventDefault() {}});
    assert.equal(node.isUploading, true);
    if (action === 'selection') node.widget.value = 'new.png';
    if (action === 'graph') app.graph = {_nodes: [makeNode('1')]};
    if (action === 'widget') node.widgets = [makeNode('2').widget];
    finish({ok: true, json: async () => ({name: 'old.png'})});
    await flush();
    assert.equal(node.widget.value, action === 'selection' ? 'new.png' : '', action);
    assert.deepEqual(node.widget.options.values, []);
    assert.equal(node.__calls.length, 0);
    assert.equal(captures, 0);
    assert.equal(node.isUploading, false);
  }
});

test('prompt tabs switch between NL, raw JSON and legacy reports without stale copies', async () => {
  const node = makeNode('1');
  node.addDOMWidget = () => ({});
  node.widgets.push({name: 'positive_view'}, {name: 'negative_view'});
  const {runtime, api, context} = loadRuntime({nodes: [node]});
  let read, copied;
  context.AbortController = AbortController;
  context.setTimeout = fn => { read = fn; };
  context.navigator = {clipboard: {async writeText(text) { copied = text; }}};
  context.document.createElement = tag => ({
    tag, children: [], style: {}, append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); }, setAttribute(key, value) { this[key] = value; },
    addEventListener(name, fn) { this['on' + name] = fn; },
    set textContent(value) { this.children = []; this.text = value; },
    get textContent() { return this.text; },
  });
  runtime.mount(node);
  const button = label => [...node.__imiTabs.children, ...node.__imiTools.children].find(el => el.textContent === label);
  async function select(image, report) {
    node.widget.value = image;
    api.fetchApi = async () => ({ok: true, json: async () => ({ok: true, ...report})});
    runtime.onWidgetChanged(node, 'image');
    await read();
  }
  async function check(label, text) {
    assert.match(button(label).className, /active/);
    assert.equal(node.__imiBody.children[0].textContent, text);
    assert.equal(button(`复制${label}`).title, `复制「${label}」全文`);
    await button(`复制${label}`).onclick();
    assert.equal(copied, text);
    assert.equal(node.__imiStatus.textContent, `已复制「${label}」`);
  }
  await select('nl.png', {prompt_kind: 'nl', positive: 'sun', negative: 'rain'});
  button('负向提示词').onclick();
  await check('负向提示词', 'rain');
  const raw = '  {\n "items" : [], "caption": "<鸟>"\n}\n';
  await select('json.png', {prompt_kind: 'json', positive: raw, negative: 'unused'});
  assert.equal(button('正向提示词'), undefined);
  assert.equal(button('负向提示词'), undefined);
  await check('提示词', raw);
  await select('legacy.png', {metadata: {prompt_kind: 'json'}, positive: 'old', negative: 'blur'});
  assert.equal(button('提示词'), undefined);
  await check('正向提示词', 'old');
  button('负向提示词').onclick();
  await check('负向提示词', 'blur');

  context.crypto = {subtle: {digest: async () => Uint8Array.of(1)}};
  runtime.onExecuted(node, {request_signature: ['01'], sections: [JSON.stringify({
    prompt_kind: 'json', positive: raw, bridge_share: 'BS04',
  })]});
  await flush();
  assert.equal(button('负向提示词'), undefined);
  assert.equal(node.__imiDownloads.encrypted.disabled, true);
  await check('提示词', raw);
});

test('mounted download row respects report format, keeps recipes read-only and resets on selection', async () => {
  const node = makeNode('1');
  node.widget.value = 'dir/source.png [input]';
  node.addDOMWidget = () => ({});
  const {runtime, api, context} = loadRuntime({nodes: [node]});
  const calls = [], downloads = [];
  let dialog, read, format;
  context.AbortController = AbortController;
  context.setTimeout = fn => { read = fn; };
  context.document.body = {appendChild(el) { dialog = el; }};
  context.document.createElement = tag => ({
    tag, children: [], style: {}, append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); }, setAttribute() {},
    addEventListener(name, fn) { this['on' + name] = fn; }, showModal() {}, remove() {},
    close(value) { this.returnValue = value; this.onclose(); },
    click() { downloads.push(this.download); URL.revokeObjectURL(this.href); },
  });
  api.fetchApi = async (path, init) => {
    if (path === '/image_meta_inspector/report') return {ok: true, json: async () => ({
      ok: true, overview: 'report', bridge_share: format, metadata: {bridge_share: 'BS03'},
    })};
    calls.push([path, init.method, JSON.parse(init.body)]);
    return {ok: true, json: async () => ({shared: true, preview: 'full recipe'}),
      blob: async () => new Blob(['png'], {type: 'image/png'})};
  };
  runtime.mount(node);
  await read();
  const {original, encrypted, label, recipe} = node.__imiDownloads;
  const [, , tools, share, studio] = node.__imiWrap.children;
  const [heading, row, info, warning] = share.children;
  assert.match(warning.textContent, /任何人.*不保留.*普通原件/);
  assert.equal(heading.children[0].textContent, '源文件下载');
  const guide = heading.children[1];
  assert.equal(guide.textContent, '如何分享？');
  guide.onclick();
  assert.match(dialog.children[1].textContent, /保存图像 · BridgeStudio/);
  assert.match(dialog.children[3].textContent, /画风档案库/);
  assert.deepEqual(calls, []);
  dialog.children.at(-1).onclick();
  dialog = null;
  assert.deepEqual(info.children, [label, recipe]);
  assert.equal(tools.children.at(-1).textContent, '重新读取');
  assert.equal(studio.children[0].children[0].textContent, 'BridgeStudio');
  assert.deepEqual(studio.children[1].children.map(b => b.textContent), ['打开 Studio ↗', '扫描入库']);
  assert.notEqual(node.__imiConnection, node.__imiStatus);
  assert.equal(studio.children[0].children.at(-1).textContent, '连接设置');
  assert.equal(runtime.version, '3.8');
  const previousFetch = api.fetchApi, opened=[];
  let activated = true;
  context.open = url => opened.push(url);
  api.fetchApi = async (path,init) => {
    assert.equal(path,'/image_meta_inspector/framework');
    assert.equal(JSON.parse(init.body).action,'open');
    return {ok:true,json:async()=>({ok:true,data:{activated}})};
  };
  await studio.children[1].children[0].onclick();
  assert.deepEqual(opened,[]);
  activated=false;
  await studio.children[1].children[0].onclick();
  assert.deepEqual(opened,['http://127.0.0.1:8196/#panel=intake']);
  api.fetchApi = previousFetch;
  assert.deepEqual(row.children.map(b => b.textContent), ['下载普通源文件', '下载加密源文件']);
  assert.equal(recipe.hidden, false);
  assert.equal(label.textContent, '提示词可见 · BridgeStudio 解密');
  assert.equal(original.disabled, false);
  await original.onclick();
  assert.deepEqual(calls, [['/image_meta_inspector/share', 'POST', {image: node.widget.value, action: 'original'}]]);
  assert.deepEqual(downloads, ['source.png']);
  for (format of ['BS04', 'BS03', 'BS01', 'BS02']) {
    node.widget.value = format + '.png';
    runtime.onWidgetChanged(node, 'image');
    assert.equal(label.textContent, '提示词可见 · BridgeStudio 解密');
    await read();
    assert.equal(label.textContent, ['BS04', 'BS03'].includes(format) ? '已解密 · 可查看配方' : `旧版 · ${format}`);
    assert.equal(original.disabled, true);
    assert.equal(encrypted.disabled, true);
    assert.equal(recipe.hidden, false);
    await original.onclick();
    const task = recipe.onclick();
    await flush();
    assert.equal(dialog.children.length, 4);
    assert.equal(dialog.children[2].textContent, 'full recipe');
    dialog.children[3].onclick();
    await task;
  }
  assert.deepEqual(calls.slice(1).map(c => c[2].action), ['preview', 'preview', 'preview', 'preview']);
  assert.deepEqual(downloads, ['source.png']);
});

test('one click encrypts locally; preview is optional and changing selection cancels download', async () => {
  for (const action of ['preview', 'accept', 'changed', 'shared']) {
    const node = makeNode('1');
    node.widget.value = 'original.png';
    const {runtime, context, api} = loadRuntime({nodes: [node]});
    const calls = [], downloads = [];
    let dialog;
    context.document.body = {appendChild(el) { dialog = el; }};
    context.document.createElement = tag => ({
      tag, children: [], appendChild(child) { this.children.push(child); }, setAttribute() {},
      addEventListener(name, fn) { this['on' + name] = fn; }, showModal() {}, remove() {},
      close(value) { this.returnValue = value; this.onclose(); },
      click() { downloads.push(this.download); URL.revokeObjectURL(this.href); },
    });
    api.fetchApi = async (path, init) => {
      assert.equal(path, '/image_meta_inspector/share');
      assert.equal(init.mode, 'same-origin');
      calls.push(JSON.parse(init.body));
      return {ok: true, json: async () => ({preview: '<private>', content_id: 'id', shared: action === 'shared'}),
              blob: async () => new Blob(['png'], {type: 'image/png'})};
    };
    assert.equal(calls.length, 0);
    const view = action === 'shared' || action === 'preview';
    const task = runtime.exportShare(node, view ? 'recipe' : 'encrypted');
    if (action === 'changed') node.widget.value = 'other.png';
    await flush();
    assert.deepEqual(calls, [{image: 'original.png', action: view ? 'preview' : 'encrypted'}]);
    if (view) {
      assert.match(dialog.children[1].textContent, action === 'shared' ? /仅展示数据/ : /仓库密钥公开.*不保密/);
      assert.equal(dialog.children[2].textContent, '<private>');
      assert.equal(dialog.children.length, 4);
      dialog.children[3].onclick();
    } else assert.equal(dialog, undefined);
    await task;
    if (action === 'accept') {
      assert.match(downloads[0], /^BridgeShare-\d+_encrypted\.png$/);
    } else {
      assert.equal(calls.length, 1);
      assert.equal(downloads.length, 0);
    }
  }
});

test('node drop handler accepts bitmap files and rejects SVG', async () => {
  const node = makeNode('1');
  const {runtime, uploads} = loadRuntime({nodes: [node]});
  const listeners = {};
  node.__imiWrap = {
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
  };
  runtime.bindNodeSurface(node);
  const svgDrop = {
    dataTransfer: {files: [{name: 'x.svg', type: 'image/svg+xml'}], types: ['Files']},
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  listeners.drop(svgDrop);
  await flush();
  assert.equal(svgDrop.defaultPrevented, undefined);
  assert.equal(uploads.length, 0);

  const pngDrop = {
    dataTransfer: {files: [{name: 'pic.png', type: 'image/png'}], types: ['Files']},
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  listeners.drop(pngDrop);
  await flush();
  assert.equal(pngDrop.defaultPrevented, true);
  assert.equal(uploads.length, 1);
  assert.equal(node.widget.value, 'uploaded.png');
  const file = {name: 'pic.png', size: 87654, type: 'image/png'};
  node.widget.options.values.push('pic.png', 'pic (1).png', 'pic (2).png', 'pic (3).png');
  listeners.drop({...pngDrop, dataTransfer: {files: [file]}});
  await flush();
  assert.deepEqual(uploads[1].init.body.entries, [['image', file, 'pic_87654B.png'], ['type', 'input']]);
});
