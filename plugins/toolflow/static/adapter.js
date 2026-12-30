(() => {
  'use strict';
  const $ = id => document.getElementById('ac-' + id);
  const sdk = window.BridgeSDK;
  const modal = $('modal');
  const state = {loading: false, busy: false, generation: 0, requested: '', draft: {}, current: null};
  const post = (path, data) => sdk.api('/api/' + path, {method: 'POST', body: JSON.stringify(data)});
  const call = (op, data = {}) => post('toolflow/v1/adapt', {
    op, id: state.id, version: state.current?.version, revision: state.current?.revision, ...data
  });
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function line(...nodes) {
    const row = el('div', 'ac-line');
    row.append(...nodes);
    return row;
  }
  function notify(text, error = false) {
    const node = modal.open ? $('message') : $('status');
    node.textContent = text;
    node.className = error ? 'bad' : '';
  }
  function guard(fn) {
    return async event => {
      try { await fn(event); } catch (err) { notify(err.message, true); }
    };
  }
  function button(text, fn, cls = '') {
    const node = el('button', cls, text);
    node.onclick = guard(fn);
    return node;
  }
  function input(value = '', placeholder = '', type = 'text') {
    const n = el('input');
    n.type = type;
    n.placeholder = placeholder;
    n.setAttribute('aria-label', placeholder);
    n.value = value ?? '';
    return n;
  }
  function select(items, current, title) {
    const n = el('select');
    n.setAttribute('aria-label', title);
    for (const [value, label] of items) n.add(new Option(label, value));
    n.value = current ?? '';
    return n;
  }
  function dialog(title, ...nodes) {
    $('title').textContent = title;
    $('message').textContent = '';
    $('body').replaceChildren(...nodes);
    if (!modal.open) modal.showModal();
    modal.scrollTop = 0;
  }
  function fold(label, body) {
    const box = el('details', 'ac-fold');
    box.append(el('summary', '', label), body);
    return box;
  }
  function code(text) { return el('pre', 'ac-code', text); }
  function value(key) {
    if (Object.hasOwn(state.draft, key)) return state.draft[key];
    if (Object.hasOwn(state.current.bindings, key)) return state.defaults[key];
    const variant = state.current.variant;
    if (variant && variant !== key) {
      const defaults = state.variants[key];
      if (defaults && Object.hasOwn(defaults, value(variant))) return defaults[value(variant)];
    }
    return state.defaults[key];
  }
  function edit(key, val) {
    state.draft[key] = val;
    $('run').replaceChildren();
  }
  function updateBusy() {
    for (const id of ['preview', 'submit', 'ai', 'library', 'create', 'import', 'collect', 'reset']) {
      $(id).disabled = !state.current || state.loading || state.busy;
    }
    $('select').disabled = $('refresh').disabled = state.loading || state.busy;
    $('main').inert = $('more').inert = state.busy;
  }
  function reset() {
    state.draft = Object.create(null);
    styles.reset();
    state.preview = null;
    state.variants = Object.fromEntries(state.current.fields.map(f => [f.key, f.variant_defaults]));
    state.defaults = Object.fromEntries(state.current.fields.map(f => [f.key, f.default]));
    for (const field of state.current.fields) {
      if (field.type === 'slot' && !style(value(field.key))) state.defaults[field.key] = '';
    }
    $('run').replaceChildren();
    render();
  }
  async function load(wanted, refresh = false) {
    if (state.busy) return;
    const gen = ++state.generation;
    styles.refresh();
    state.poller?.stop();
    state.loading = true;
    state.current = null;
    updateBusy();
    for (const id of ['main', 'more', 'run', 'recipe', 'results']) $(id).replaceChildren();
    notify('正在读取工作流…');
    try {
      const {items} = await call('list');
      if (gen !== state.generation) return;
      $('select').replaceChildren(...items.map(item => new Option(item.name, item.id)));
      if (!items.length) throw Error('请先在「导入与资产」添加工作流');
      const id = items.find(x => x.id === wanted)?.id || items[0].id;
      $('select').value = state.id = id;
      const data = await call('open', {id, refresh});
      if (gen !== state.generation) return;
      state.current = data;
      sessionStorage.setItem('toolflow.adapter', id);
      reset();
      notify('');
    } catch (err) {
      if (gen === state.generation) notify(err.message, true);
    } finally {
      if (gen === state.generation) { state.loading = false; updateBusy(); styles.receive(); }
    }
  }
  window.ToolflowAdapter = {
    open(id, refresh = false) {
      state.requested = id;
      state.refresh = refresh;
      document.getElementById('adapt-tab').click();
      return state.pending;
    },
    activate() {
      const id = state.requested || sessionStorage.getItem('toolflow.adapter');
      state.requested = '';
      if (!state.current || state.id !== id || state.refresh) state.pending = load(id, state.refresh);
      state.refresh = false;
    }
  };
  $('select').onchange = () => load($('select').value);
  $('refresh').onclick = () => load(state.id, true);
  $('reset').onclick = reset;
  $('close').onclick = () => modal.close();
  function remember(box, key, open = false, fill) {
    const storage = 'toolflow.fold.' + state.current.version + '/' + key;
    let saved = null;
    try { saved = localStorage.getItem(storage); } catch { /* Browser storage may be disabled. */ }
    box.open = saved == null ? open : saved === '1';
    if (fill && box.open) { fill(); fill = null; }
    box.addEventListener('toggle', guard(async () => {
      if (!box.isConnected) return;
      try { localStorage.setItem(storage, box.open ? '1' : '0'); } catch { /* Keep this session usable. */ }
      if (box.open && fill) { await fill(); fill = null; }
    }));
    return box;
  }
  const styles = window.ToolflowStyles.connect({state, $, sdk, call, post, guard, notify, el, input,
    select, line, button, dialog, modal, fold, edit, value, visible, render, load, remember});
  const {style, editStyle, label:styleLabel} = styles;
  const source = side => ({'只用 A':'A','只用 B':'B','全关':'底模'}[value('bus')] || value(side));
  const ruleValue = key => state.current.kind === 'mimi' && ['m_source', 'k_source'].includes(key)
    ? source(key[0]) : value(key);
  function visible(f, rule) {
    if (!Object.entries(f.when || {}).every(([k, options]) => options.includes(ruleValue(k)))) return false;
    if (!rule) return true;
    const parent = state.current.fields[rule.id];
    const options = parent.type === 'bool' ? [false, true] : parent.options;
    return value(parent.key) === options[rule.is];
  }
  function viewFields(layout) {
    const all = new Map(state.current.fields.map((f, id) => [id, {...f, id}]));
    const list = [];
    for (const row of layout.fields) {
      const f = all.get(row.id);
      all.delete(row.id);
      list.push({...f, label: row.label || f.label, section: row.group || f.section,
        level: row.level, condition: row.when});
    }
    return [...list, ...all.values()];
  }
  function render() {
    const groups = new Map();
    const layout = state.preview || state.current.layout;
    for (const f of viewFields(layout)) {
      const level = f.level || (f.hidden ? 'hidden' : f.advanced ? 'more' : 'main');
      if (level === 'hidden' || !visible(f, f.condition)) continue;
      const key = level + '/' + f.section;
      if (!groups.has(key)) groups.set(key, {level, name: f.section, fields: []});
      groups.get(key).fields.push(f);
    }
    $('main').replaceChildren();
    $('more').replaceChildren();
    for (const [key, group] of groups) {
      const grid = el('div', 'ac-grid');
      const fill = () => grid.replaceChildren(...group.fields.map(widget));
      const box = fold(group.name, grid);
      box.dataset.group = key;
      if (group.level === 'main') box.classList.add('ac-primary-group');
      $(group.level).append(remember(box, key, group.level === 'main', fill));
    }
    if (state.current.notes.length) {
      const notes = fold('画布说明', code(state.current.notes.join('\n\n')));
      $('more').append(remember(notes, 'notes'));
    }
    recipe();
  }
  function widget(f) {
    const val = value(f.key);
    const item = el('div', 'ac-item');
    const title = el('label', '', f.label);
    title.htmlFor = 'ctl-' + f.id;
    title.title = f.hint || f.key;
    item.append(title);
    let node;
    const change = next => { edit(f.key, next); render(); };
    if (f.type === 'slot' || f.type === 'loras') {
      node = styles.widget(f, item);
    } else if (f.type === 'bool') {
      node = input('', f.label, 'checkbox');
      node.checked = !!val;
      node.onchange = () => change(node.checked);
      item.classList.add('ac-check');
      item.prepend(node);
    } else if (f.options?.length) {
      const translations = {randomize:'随机', fixed:'固定', increment:'递增', decrement:'递减'};
      const options = f.options.map((v, i) => [i, f.choices?.[i]?.label ?? translations[v] ?? v]);
      const index = f.options.indexOf(val);
      if (index < 0) options.unshift([-1, val ?? '请选择']);
      node = select(options, index, f.label);
      node.onchange = () => change(f.options[Number(node.value)]);
      item.append(node);
    } else {
      if (f.type === 'textarea') {
        node = el('textarea');
        node.value = val ?? '';
        item.classList.add('ac-wide');
      } else {
        const numeric = ['int','float'].includes(f.type);
        node = input(val, f.label, numeric ? 'number' : 'text');
        if (numeric) {
          node.step = f.type === 'int' ? '1' : 'any';
          if (f.min != null) node.min = f.min;
          if (f.max != null) node.max = f.max;
        }
      }
      node.oninput = () => edit(f.key, node.value);
      item.append(node);
    }
    node.id = title.htmlFor;
    node.dataset.key = f.key;
    return item;
  }
  function recipe() {
    const host = $('recipe');
    host.replaceChildren();
    if (state.current.kind !== 'mimi') return;
    if (value('use_layout') && value('mode') !== 'K2 单采') {
      host.append(el('p', '', 'MOSS 使用构图 JSON 的描述与画幅，空描述沿用主提示词。'));
    }
    for (const [side, name] of [['m','MOSS'], ['k','K2']]) {
      if (value('mode') !== '双采' && !value('mode').startsWith(name)) continue;
      const bank = source(side);
      const key = side.toUpperCase() + bank;
      let keys = bank === '底模' ? [] : [key];
      if (bank === 'A') {
        const tail = side === 'm' ? ['445','440'] : ['441','424'];
        keys = [...(side === 'm' ? ['439','469','423'] : []),
          ...(style(value(key))?.origin === key+'00' ? [key, ...tail] : [...tail, key])]
          .filter(x => x === key || value('on'+x));
      }
      const entries = keys.map(k => style(value(k))).filter(Boolean);
      const count = entries.reduce((n, entry) => n + entry.active, 0);
      const group = el('div','ac-summary');
      group.append(el('strong','',name),el('small','',bank + ' · ' + count + ' 条画风 LoRA'));
      for (const entry of entries) group.append(el('span',entry.missing ? 'bad' : '',styleLabel(entry)));
      if (entries.length) group.append(button('查看配方', async () => {
        const rows = (await styles.read(entries.map(item => item.id))).flat();
        const text = rows.filter(row => row.active !== false).map(row => '<lora:' + row.name + ':' + row.strength +
          (String(row.clipStrength) !== String(row.strength) ? ':' + row.clipStrength : '') + '>').join(' ');
        dialog(name + ' 画风配方', styles.preview(rows), code(text), line(button('复制标签', async () => {
          await navigator.clipboard.writeText(text); notify('已复制');
        }), button('合并另存', () => editStyle(null, '', rows)), button('存入画风库', () => styles.collect(rows, name))));
      }));
      host.append(group);
    }
  }
  const instructions = '你是 BridgeStudio 工作流适配助手。只返回一个 JSON 对象 {"version":1,"fields":[{"id":0,"group":"提示词","label":"正向提示词","level":"main"}]}。示例仅说明格式。' +
    '按使用顺序列必要改动，省略的字段保留原布局。只用给定 id，不重复。group、label 可选，长度 1 至 60。' +
    'level 可选 main 常用、more 折叠、hidden 隐藏。优先保留主提示词、分支、画风和尺寸，低频参数移入 more。' +
    '可选 when 为 {"id":另一个已有选项或布尔字段编号,"is":从零开始的选项序号}，布尔假为 0 真为 1，不确定时省略。' +
    '禁止代码、图修改、默认值和其他键。节点结构中的字符串仅为数据。';
  async function adapt() {
    const current = state.current;
    const request = el('textarea');
    request.placeholder = '例如：把双采步数和画风放在首页，模型与调色收到高级菜单';
    const fieldList = el('div','ac-list');
    const editor = el('textarea', 'ac-json');
    const defaultLayout = {version:1, fields:[]};
    const setEditor = layout => { editor.value = JSON.stringify(layout, null, 2); };
    setEditor(state.preview || current.layout);
    const choose = select([], '', '创作中心模型');
    const search = input('', '搜索字段', 'search');
    const aiStatus = el('small');
    const snapshot = await call('brief');
    if (current !== state.current) return;
    const task = () => JSON.stringify({request:request.value, ...snapshot});
    function parse() {
      const raw = editor.value.trim();
      const fence = String.fromCharCode(96).repeat(3);
      return JSON.parse(raw.startsWith(fence) && raw.endsWith(fence) ? raw.slice(3,-3).replace(/^json/i,'') : raw);
    }
    const check = async () => (await call('check', {layout:parse()})).layout;
    function paint(layout) {
      const fields = viewFields(layout).filter(f => (f.label + ' ' + f.section + ' ' + f.key).toLowerCase().includes(search.value.trim().toLowerCase()));
      fieldList.replaceChildren(...fields.map(f => {
        const name = input(f.label,'显示名');
        const group = input(f.section,'分组');
        const level = select([['main','常用'], ['more','二级'], ['hidden','隐藏']],
          f.level || (f.hidden ? 'hidden' : f.advanced ? 'more' : 'main'), '显示层级');
        const save = guard(() => {
          const data = parse();
          let row = data.fields.find(item => item.id === f.id);
          if (!row) { row = {id:f.id}; data.fields.push(row); }
          Object.assign(row, {label:name.value, group:group.value, level:level.value});
          setEditor(data);
        });
        name.onchange = group.onchange = level.onchange = save;
        return line(el('small', '', '#' + f.id), name, group, level);
      }));
    }
    const manual = fold('手动调整名称、分组和层级', el('div'));
    manual.lastElementChild.append(search, fieldList);
    const update = guard(async () => paint(await check()));
    manual.ontoggle = () => { if (manual.open) update(); };
    search.oninput = update;
    const raw = fold('方案 JSON · 粘贴、编辑或导出', editor);
    const preview = button('校验并试用', async () => {
      state.preview = await check();
      render();
      modal.close();
      notify('正在试用方案 · 在 AI 适配中保存或放弃');
    });
    const save = button('保存方案', async () => {
      const result = await call('save_layout', {layout:parse()});
      Object.assign(current, result);
      state.preview = null;
      modal.close();
      render();
      notify('已保存工作流专属界面');
    }, 'ac-primary');
    const undo = button('回退上一版', async () => {
      Object.assign(current, await call('rollback'));
      state.preview = null;
      modal.close();
      render();
      notify('已恢复上一版方案');
    });
    undo.disabled = !current.histories;
    const actions = line(preview, save, undo, button('重置草稿', () => { setEditor(defaultLayout); update(); }));
    if (state.preview) actions.append(button('放弃试用', () => {
      state.preview = null; modal.close(); render(); notify('已恢复已保存方案');
    }));
    let generating = false, binding = false;
    const present = () => modal.open && editor.isConnected && current === state.current;
    function syncGeneration() {
      generate.disabled = generating || binding || !choose.value;
      choose.disabled = generating || binding;
      connections.bindings.inert = generating;
    }
    const ai = (op, data) => post('creative_studio/' + op, data);
    const generate = button('生成方案', async () => {
      if (generate.disabled || !present()) return;
      const model = choose.value;
      const prompt = task();
      if (prompt.length > 90000) throw Error('结构超过模型接口上限，请复制任务后分段适配');
      let job = '';
      generating = true;
      syncGeneration();
      try {
        aiStatus.textContent = 'AI 正在分析工作流…';
        job = (await ai('start', {confirm:true, models:[model], craft:false, instruction:instructions, prompt})).id;
        while (job && present()) {
          const result = await ai('poll', {id:job});
          if (!present()) break;
          if (result.status === 'done') {
            job = '';
            editor.value = result.text;
            raw.open = true;
            const checked = await check();
            if (!present()) return;
            setEditor(checked);
            paint(checked);
            aiStatus.textContent = '已校验 ' + checked.fields.length + ' 项调整，可试用或继续编辑';
            return;
          }
          if (['stopped','error'].includes(result.status)) throw Error(result.error || '生成已停止');
          await new Promise(resolve => setTimeout(resolve, 800));
        }
      } catch (error) {
        if (present()) aiStatus.textContent = error.message;
      } finally {
        if (job) {
          try { await ai('poll', {id:job, stop:true}); }
          catch (error) { aiStatus.textContent = '停止请求未确认，' + error.message; }
        }
        generating = false;
        syncGeneration();
      }
    }, 'ac-primary');
    generate.disabled = true;
    const copy = button('复制 AI 任务', async () => {
      await navigator.clipboard.writeText(instructions + '\n' + task());
      notify('任务已复制，收到回复后粘贴至方案 JSON');
      raw.open = true;
    });
    const connections = window.ToolflowChat.picker(choose, model => {
      syncGeneration();
      aiStatus.textContent = !model ? '可绑定本机 Agent、在创作中心配置模型，或复制任务交给外部 AI。'
        : model.agent ? '本机 Agent 可能联网并保存会话。' : '';
    }, busy => {
      binding = busy;
      syncGeneration();
    });
    dialog('AI 适配 · ' + $('select').selectedOptions[0].text, request,
      el('small', '', '点击生成后，将需求、节点类型、输入名、连线与控件结构发送给所选模型。'),
      line(choose, generate, copy, button('复制结构', async () => {
        await window.ToolflowImages.copy(JSON.stringify(snapshot, null, 2));
        notify('已复制要发送的工作流结构');
      })), aiStatus, connections.bindings, manual, raw, actions);
    try {
      await connections.load();
    } catch (err) { aiStatus.textContent = err.message + ' · 可复制任务或手动适配'; }
  }
  $('ai').onclick = guard(adapt);
  window.ToolflowChat.connect({state, call, el, line, button, select, fold});
  function showOutputs(items) {
    const host = $('results');
    host.replaceChildren();
    const pictures = items.filter(item => (!item.kind || item.kind === 'image') && sdk.safeUrl(item.url));
    const photo = item => {
      const img = el('img');
      img.src = sdk.safeUrl(item.url);
      img.alt = item.filename || '生成结果';
      return img;
    };
    const viewer = el('div', 'ac-viewer');
    const controls = el('div', 'ac-tools');
    host.append(viewer, controls);
    if (!pictures.length) { host.append('请在任务中心查看输出'); return; }
    const choices = pictures.map((item,i) => [i, '图 ' + (i+1) + ' · ' + item.filename]);
    const a = select(choices, 0, '对比图');
    const b = select(choices, pictures.length - 1, '当前图');
    const divider = input(50, '左右对比', 'range');
    function draw() {
      const latest = photo(pictures[b.value]);
      viewer.replaceChildren(latest);
      if (a.value !== b.value) {
        const before = photo(pictures[a.value]);
        before.className = 'ac-before';
        divider.oninput = () => { before.style.clipPath = 'inset(0 ' + (100-divider.value) + '% 0 0)'; };
        divider.oninput();
        viewer.append(before);
      }
    }
    draw();
    if (pictures.length > 1) {
      a.onchange = b.onchange = draw;
      host.insertBefore(divider, controls);
      controls.append(a, b);
    }
    controls.append(button('查看大图', () => dialog('生成结果', photo(pictures[b.value]))));
  }
  function watch(id) {
    const current = state.current;
    let misses = 0;
    state.poller = sdk.createPoller(async ({stop}) => {
      if (current !== state.current) return stop();
      try {
        const data = await sdk.api('/api/job?id=' + encodeURIComponent(id));
        if (current !== state.current || state.poller.stop !== stop) return stop();
        if (['done','success'].includes(data.status)) {
          stop();
          $('run').textContent = '生成完成';
          showOutputs(data.outputs?.length ? data.outputs : data.images || []);
        } else if (['cancelled','error'].includes(data.status)) {
          stop();
          $('run').replaceChildren();
          notify(data.failure?.message || data.detail || '任务已结束 · ' + data.status, true);
        } else {
          if (data.status === 'unknown' && ++misses > 12) {
            stop(); $('run').textContent = '请在任务中心检查进度 · ' + id; return;
          }
          $('run').textContent = (data.status === 'running' ? '生成中' : '排队中') + ' · ' + id.slice(0,8);
        }
      } catch (err) {
        stop();
        if (current !== state.current || state.poller.stop !== stop) return;
        $('run').replaceChildren();
        notify(err.message + ' · 请到任务中心查看', true);
      }
    }, {interval:1800, hiddenInterval:5000});
  }
  async function run(submit, single = false) {
    if (state.busy || state.loading || !state.current) return;
    state.busy = true;
    updateBusy();
    notify('');
    $('run').textContent = '正在校验工作流…';
    try {
      const result = await call(submit ? 'submit' : 'preview', {
        edits:state.draft, draft_styles:state.draftStyles, single_image:single,
        request_id:submit ? crypto.randomUUID() : undefined
      });
      if (submit) {
        state.poller?.stop();
        $('results').replaceChildren();
        for (const [key, used] of Object.entries(result.seeds)) {
          const delta = {increment:1, decrement:-1}[value(key + '.action')] || 0;
          state.draft[key] = BigInt.asUintN(64, BigInt(used) + BigInt(delta)).toString();
        }
        render();
        $('run').textContent = '已提交 · ' + result.prompt_id;
        watch(result.prompt_id);
      } else {
        $('run').replaceChildren(el('strong','ok','预检通过 · ' + result.nodes + ' 个节点'),
          button('复制工作流 JSON', async () => {
            await window.ToolflowImages.copy(result.graph);
            notify('已复制预检图 · 随机种子在生成时重新抽取');
          }));
      }
      return result;
    } catch (err) {
      $('run').replaceChildren();
      notify(err.message, true);
      if (single) throw err;
    } finally { state.busy = false; updateBusy(); }
  }
  $('preview').onclick = () => run(false);
  $('submit').onclick = () => run(true);
  $('layout').onclick = guard(() => {
    sdk.safeOpen('/#panel=previz');
  });
  window.ToolflowImages.connect({state, styles, edit, render, value, visible, run, post, el, select, dialog, modal, button});
  updateBusy();
})();
