(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const assets = '/api/intake/assets';
  const ref = ({scope, resource_id, version}) => ({scope, resource_id, version});
  const key = item => new URLSearchParams(ref(item)).toString();
  const label = item => [item.scope, item.resource_id, item.version].join(' · ');
  const numeric = ['epochs', 'rank', 'learning_rate', 'resolution'];
  const picked = new Set();
  let state, dataset, usage, searchPage, poller, batch, pendingStart;
  let dirty = false, syncing = 0, left = false;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function notify(message, error = false) {
    $('notice').textContent = message;
    $('notice').className = error ? 'error' : '';
  }
  function action(run) {
    return async () => {
      if ($('controls').disabled) return;
      if (!state && run !== initialize) {
        notify('请先刷新状态与环境。', true);
        return;
      }
      $('controls').disabled = true;
      notify('处理中…');
      try {
        await run();
        if ($('notice').textContent === '处理中…') notify('');
      } catch (error) {
        notify([error.message, error.hint].filter(Boolean).join(' · '), true);
      } finally {
        $('controls').disabled = false;
      }
    };
  }
  function button(text, run) {
    const node = element('button', text);
    node.onclick = action(run);
    return node;
  }
  function post(path, data, timeout) {
    return BridgeSDK.api('/api/' + path, {method:'POST', body:JSON.stringify(data), timeout});
  }
  function training(op, data = {}) {
    const payload = ['state', 'status', 'usage'].includes(op) ? {} : {instance:state.instance, ...data};
    return post('training/' + op, payload, op === 'register' ? 240000 : undefined);
  }
  const creative = (op, data = {}) => post('creative_studio/' + op, data);

  function publish({instance, active}) {
    if (!instance || typeof active !== 'boolean') return;
    let host = window;
    try {
      if (window.parent.location.origin === location.origin) host = window.parent;
    } catch (error) {
      if (error.name !== 'SecurityError') throw error;
    }
    host.dispatchEvent(new host.CustomEvent('mimi:trainingstatus', {detail:{instance, active}}));
  }
  function updateChoices() {
    const selected = $('sets').value || dataset?.id;
    $('sets').replaceChildren(...state.sets.map(set => new Option(
      set.name + ' · v' + set.revision + ' · 已确认 ' + set.confirmed + '/' + set.count, set.id)));
    if (state.sets.some(set => set.id === selected)) $('sets').value = selected;
    const backend = state.backend;
    $('backend').textContent = [backend.enabled ? '' : '在工作台「插件设置」中开启本机训练并保存。',
      backend.reason || (backend.available ? '本机训练环境可用' : '')].filter(Boolean).join(' ');
    const base = $('base').value;
    const bases = backend.bases.map(name => new Option(name, name));
    $('base').replaceChildren(new Option('请选择 checkpoint', ''), ...bases);
    setBase(base);
    const arch = $('arch').value;
    $('arch').replaceChildren(...backend.arches.map(name => new Option(name.toUpperCase(), name)));
    if (arch) $('arch').value = arch;
    $('start').disabled = state.active || !backend.available || state.jobs.some(job => job.state === 'receipt_unknown');
  }
  function setBase(base) {
    if (base && !state.backend.bases.includes(base)) $('base').append(new Option('缺失 · ' + base, base));
    $('base').value = base;
  }
  async function checkActive() {
    const seq = syncing;
    const current = await training('status');
    if (left || syncing !== seq) return;
    if (current.instance !== state.instance) {
      poller?.stop();
      throw Error('实例已切换，请重开炼制面板。');
    }
    if (!current.active || state.jobs.some(job => job.state === 'preparing' || job.state === 'submitting')) {
      await refresh();
    } else {
      publish(current);
      $('sync').textContent = '';
    }
  }
  async function refresh() {
    const seq = ++syncing;
    const next = await training('state');
    if (left || seq !== syncing) return;
    if (state && next.instance !== state.instance) throw Error('实例已切换，请重开炼制面板。');
    state = next;
    if (pendingStart && state.jobs.some(job => job.operation_id === pendingStart.operation_id)) pendingStart = null;
    publish(state);
    $('instance').textContent = state.instance;
    $('sync').textContent = '';
    updateChoices();
    renderJobs();
    if (state.active && !poller) {
      poller = BridgeSDK.createPoller(checkActive, {interval:4000, hiddenInterval:15000,
        onError:error => { $('sync').textContent = '状态核对失败 · ' + error.message; }});
    } else if (!state.active) {
      poller?.stop();
      poller = null;
    }
  }
  function summarize() {
    const count = dataset.items.filter(item => item.confirmed).length;
    $('count').textContent = '已确认 ' + count + ' / ' + dataset.items.length;
    $('revision').textContent = (dataset.id ? '版本 ' + dataset.revision : '新数据集') + (dirty ? ' · 未保存' : '');
  }
  function changed() {
    dirty = true;
    summarize();
  }
  function edit(data, retainSelection = false) {
    dataset = data || {id:'', name:'', revision:0, items:[],
      config:{base:'', arch:'sd15', epochs:5, rank:16, learning_rate:0.0001, resolution:512}};
    dirty = false;
    if (!retainSelection) picked.clear();
    $('name').value = dataset.name;
    $('arch').value = dataset.config.arch;
    setBase(dataset.config.base);
    for (const field of numeric) $(field).value = dataset.config[field];
    $('items').replaceChildren(...dataset.items.map(itemRow));
    summarize();
  }
  function requireSaved() {
    if (!dataset.id || dirty) throw Error('请先保存数据集、标注与训练配置。');
  }
  function validNumber(id) {
    const input = $(id);
    const value = Number(input.value);
    const step = input.step === 'any' ? 0 : Number(input.step || 1);
    if (!input.value || !Number.isFinite(value) || value < Number(input.min) || value > Number(input.max) ||
        (step && Math.abs((value - input.min) / step - Math.round((value - input.min) / step)) > 1e-8)) {
      throw Error('请检查数值范围与步长。');
    }
    return value;
  }
  async function save() {
    const config = {base:$('base').value, arch:$('arch').value};
    for (const id of numeric) config[id] = validNumber(id);
    const items = dataset.items.map(item => ({...ref(item), caption:item.caption, confirmed:item.confirmed}));
    const saved = await training('save', {id:dataset.id, revision:dataset.revision,
      name:$('name').value.trim(), config, items});
    edit(saved, true);
    notify('已保存 ' + saved.name);
    await refresh();
    $('sets').value = saved.id;
  }
  function thumbnail(item) {
    const image = element('img');
    image.alt = '图片预览';
    image.loading = 'lazy';
    image.onerror = () => { image.alt = '预览不可用'; };
    image.src = assets + '/preview?' + key(item) + '&size=320';
    const preview = button('', () => {
      const original = element('img');
      original.alt = '原图加载中';
      original.onerror = () => { original.alt = '原图不可用，请核对版本和离线状态。'; };
      original.src = assets + '/original?' + key(item);
      const viewer = $('viewer');
      viewer.replaceChildren(button('关闭原图', () => viewer.close()), element('p', label(item)), original);
      viewer.onclose = () => viewer.replaceChildren();
      viewer.showModal();
    });
    preview.title = '查看此版本的原图';
    preview.append(image);
    return preview;
  }
  function itemRow(item) {
    const row = element('article');
    const body = element('div', '', 'grow');
    const choose = element('input');
    choose.type = 'checkbox';
    choose.checked = picked.has(key(item));
    choose.onchange = () => choose.checked ? picked.add(key(item)) : picked.delete(key(item));
    const title = element('label');
    title.append(choose, ' ' + label(item));
    const text = element('textarea');
    text.setAttribute('aria-label', '人工标注 ' + label(item));
    text.placeholder = '输入标签或说明';
    text.maxLength = 4096;
    text.value = item.caption;
    const confirmed = element('input');
    confirmed.type = 'checkbox';
    confirmed.checked = item.confirmed;
    confirmed.onchange = () => { item.confirmed = confirmed.checked; changed(); };
    text.oninput = () => {
      item.caption = text.value;
      confirmed.checked = false;
      confirmed.onchange();
    };
    const approval = element('label');
    approval.append(confirmed, ' 确认标注');
    body.append(title, text);
    const actions = element('div', '', 'row');
    actions.append(approval);
    if (item.suggestion) {
      body.append(element('small', '建议 · ' + item.provider), element('p', item.suggestion));
      actions.append(button('采用建议', () => {
        if (text.value && !confirm('用建议替换当前标注并重新审核？')) return;
        text.value = item.suggestion;
        text.oninput();
      }));
    }
    actions.append(button('移出', () => {
      if (!confirm('将此图及标注移出当前数据集？')) return;
      picked.delete(key(item));
      dataset.items.splice(dataset.items.indexOf(item), 1);
      row.remove();
      changed();
    }));
    body.append(actions);
    row.append(thumbnail(item), body);
    return row;
  }
  async function collections() {
    const {collections} = await BridgeSDK.api(assets + '/facets');
    const previous = $('collection').value;
    $('collection').replaceChildren(new Option('全部集合', ''), ...collections.map(name => new Option(name, name)));
    if (collections.includes(previous)) $('collection').value = previous;
  }
  async function search(more) {
    const page = more ? searchPage : {q:$('query').value.trim(), collection:$('collection').value, direct:$('direct').checked, offset:0};
    const params = page.direct ? new URLSearchParams({q:page.q, limit:51, offset:page.offset}) :
      new URLSearchParams({view:'image', limit:50});
    const filters = {};
    if (page.q) filters.q = page.q;
    if (page.collection) filters.collection = page.collection;
    if (page.direct && page.collection) params.set('collection', page.collection);
    if (!page.direct && Object.keys(filters).length) params.set('filters', JSON.stringify(filters));
    if (page.scope) params.set('scope', page.scope);
    if (page.cursor) params.set('cursor', page.cursor);
    const result = await BridgeSDK.api(assets + '?' + params);
    if (!result.scope || (page.scope && page.scope !== result.scope)) throw Error('素材库已变化，请重新查找。');
    if (!more && !page.direct && !result.items.length && !result.next_cursor) {
      $('direct').checked = true;
      return search(false);
    }
    const images = page.direct ? result.items.slice(0, 50).filter(item => item.has_original) : result.items;
    if (images.some(item => item.scope !== result.scope || !item.resource_id || !item.version ||
        (!page.direct && item.kind !== 'image'))) throw Error('图片索引已变化，请重新查找。');
    searchPage = {...page, scope:result.scope, cursor:result.next_cursor, offset:page.offset + 50};
    if (!more) $('library').replaceChildren();
    for (const image of images) {
      const row = element('article');
      const body = element('div', image.slug || image.caption || '图片', 'grow');
      body.append(element('p', label(image)));
      row.append(thumbnail(image), body, button('加入', () => {
        if (dataset.items.some(item => key(item) === key(image))) throw Error('此版本已在数据集中。');
        if (dataset.items.length >= 2000) throw Error('每个数据集最多 2000 张图片。');
        const item = {...ref(image), caption:'', confirmed:false};
        dataset.items.push(item);
        $('items').append(itemRow(item));
        changed();
      }));
      $('library').append(row);
    }
    $('more').hidden = page.direct ? result.items.length <= 50 : !result.next_cursor;
    if (!images.length) notify($('more').hidden ? '没有匹配的库内图片。' : '这页没有原图，请加载更多。');
  }
  let models = [];
  function showModel() {
    const remote = !!models[$('model').value]?.id;
    $('thresholds').hidden = remote;
    $('contextField').hidden = !remote;
  }
  async function loadModels() {
    const [local, remote] = await Promise.allSettled([
      creative('models'), creative('settings', {models_only:true})
    ]);
    models = (local.value?.items || []).map(name => ({model:name}));
    models.push(...(remote.value?.models || []).filter(model => !model.agent));
    $('model').replaceChildren(...models.map((model, index) => new Option(
      model.id ? BridgeAgentBindings.label(model) : '本机 WD14 · ' + model.model, String(index))));
    showModel();
    const errors = [local, remote].filter(x => x.status === 'rejected').map(x => x.reason.message);
    if (errors.length) notify(errors.join(' · '), true);
    else if (!models.length) notify('请在创作中心配置 WD14 或视觉模型。');
  }
  async function attachment(item) {
    const res = await fetch(assets + '/original?' + key(item), {cache:'no-store', signal:batch.signal});
    if (!res.ok) throw Error('读取原图失败，请核对资源版本及离线状态。');
    const image = await createImageBitmap(await res.blob());
    try {
      // Like creative_studio/tagImage, retain alpha, reduce pixels and omit original metadata.
      const canvas = element('canvas');
      for (let size = 2048; size >= 512; size = Math.floor(size * 0.75)) {
        const factor = Math.min(1, size / Math.max(image.width, image.height));
        canvas.width = Math.max(1, Math.round(image.width * factor));
        canvas.height = Math.max(1, Math.round(image.height * factor));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        const png = canvas.toDataURL('image/png');
        if (png.startsWith('data:image/png;base64,') && png.length <= 22 + Math.ceil(4194304 / 3) * 4) return png;
      }
      throw Error('无法将图片转成 4 MiB 以内的 PNG。');
    } finally { image.close(); }
  }
  async function vision(model, image, context) {
    const current = await creative('settings', {models_only:true});
    if (!current.models.some(m => m.id === model.id && m.model === model.model && m.url === model.url)) {
      throw Error('模型已变化，请重新读取并核对。');
    }
    batch.signal.throwIfAborted();
    const {id} = await creative('start', {models:[model.id], confirm:true, image, craft:false,
      instruction:'逐图标注训练素材。只输出逗号分隔的标签，统一角色和风格用词。',
      prompt:context || '请为这张图打标。'});
    const reply = await BridgeAgentBindings.reply(post, id, () => !batch.signal.aborted);
    batch.signal.throwIfAborted();
    return reply.trim();
  }
  async function localTags(model, image, general, character) {
    const result = await creative('inspect', {image, model:model.model, device:'cpu'});
    const skip = $('skipBackground').checked && result.has_transparency;
    return result.items.filter(tag => tag.score >= (tag.character ? character : general))
      .map(tag => tag.name).filter(name => !skip || !/^(white|black|gray|grey|simple|transparent)_background$/i.test(name))
      .join(', ');
  }
  async function suggest() {
    requireSaved();
    const model = models[$('model').value];
    if (!model) throw Error('请先读取并选择打标模型。');
    const selected = $('range').value === 'picked';
    const targets = dataset.items.filter(item => !item.confirmed && (selected ? picked.has(key(item)) : !item.suggestion));
    if (!targets.length) throw Error('当前范围没有待打标图片。');
    const context = $('context').value.trim();
    const general = model.id ? null : validNumber('general');
    const character = model.id ? null : validNumber('character');
    const destination = model.id ? BridgeAgentBindings.destination(model) : '本机 WD14 · ' + model.model;
    const scope = model.id ? '逐张发送 PNG 和共用说明：' + (context || '无') : '普通 / 角色阈值 ' + general + ' / ' + character;
    if (!confirm([destination, dataset.name + ' · ' + (selected ? '勾选未确认图（替换建议）' : '无建议的未确认图') +
      ' · ' + targets.length + ' 张', scope, '生成建议并逐张保存？'].join('\n'))) return;
    batch = new AbortController();
    $('stop').hidden = false;
    let done = 0;
    try {
      for (const item of targets) {
        batch.signal.throwIfAborted();
        notify('打标 ' + (done + 1) + '/' + targets.length + ' · ' + label(item));
        const status = await training('status');
        if (status.instance !== state.instance) throw Error('实例已变化，请重开面板。');
        const image = await attachment(item);
        batch.signal.throwIfAborted();
        const suggestion = model.id ? await vision(model, image, context) : await localTags(model, image, general, character);
        batch.signal.throwIfAborted();
        if (!suggestion) throw Error('未产生标签，请检查模型输出或调整阈值。');
        const provider = ((model.id ? '视觉模型 · ' : 'WD14 · ') + model.model).slice(0, 160);
        dataset = await training('suggest', {id:dataset.id, revision:dataset.revision,
          ref:ref(item), suggestion, provider});
        done++;
      }
      notify('已保存 ' + done + ' 张建议，请逐张审核。');
    } catch (error) {
      notify('已保存 ' + done + ' 张建议 · ' + (error.name === 'AbortError' ? '已停止' : error.message), true);
    } finally {
      batch = null;
      $('stop').hidden = true;
      edit(dataset);
      await refresh();
    }
  }
  const statuses = {preparing:'准备中', submitting:'提交中', running:'训练中', receipt_unknown:'回执待核对',
    completed:'已完成', failed:'失败', cancelled:'已取消'};
  async function submit(op, data) {
    try {
      await training(op, {...data, confirm:true});
    } finally {
      await refresh();
    }
  }
  function describe(data) {
    const config = data.config;
    return [data.name + ' · v' + data.revision, data.items.length + ' 张图片', config.base,
      config.arch, config.epochs + ' 轮', '秩 ' + config.rank, '学习率 ' + config.learning_rate, config.resolution + ' px'].join(' · ');
  }
  async function snapshot(job) {
    const data = await training('snapshot', {operation_id:job.operation_id});
    const view = $('snapshot');
    const title = element('div', '', 'row');
    title.append(element('strong', '训练快照 · ' + describe(data)), button('关闭快照', () => {
      view.hidden = true;
      view.replaceChildren();
    }));
    view.replaceChildren(title, element('small', '任务 ' + job.operation_id));
    for (const item of data.items) {
      const row = element('article');
      const body = element('div', '', 'grow');
      body.append(element('small', label(item)), element('p', item.caption));
      row.append(thumbnail(item), body);
      view.append(row);
    }
    view.hidden = false;
    view.scrollTop = 0;
    view.scrollIntoView({block:'nearest'});
  }
  function renderJobs() {
    const rows = state.jobs.map(job => {
      const row = element('article');
      const header = element('div', '', 'row');
      const title = job.name + ' · v' + job.revision;
      header.append(element('strong', title), element('span', statuses[job.state] || job.state),
        element('span', new Date(job.created * 1000).toLocaleString()), button('查看快照', () => snapshot(job)));
      const command = (op, title, message) => button(title, async () => {
        if (confirm(message)) await submit(op, {operation_id:job.operation_id});
      });
      if (['preparing', 'submitting', 'running'].includes(job.state)) {
        header.append(job.cancel_requested ? element('span', '取消中') : command('cancel', '取消训练', '取消 ' + title + ' 的训练？'));
      }
      if (job.state === 'receipt_unknown') {
        header.append(command('resolve', '核对进程', '请先核对本机训练进程。确认 ' + title + ' 的进程已停止并将任务标记为失败？'));
      }
      if (job.state === 'completed' && !job.registered && job.sha256) {
        header.append(command('register', '核对并安装', title + '\nSHA-256 ' + job.sha256 + '\n确认通过 LoRA 中心安装，并将结果、数据集配置和已确认标签登记到素材库？'));
      } else if (job.registered && !job.recorded) {
        header.append(command('register', '补登记到素材库', title + '\n确认补登记已安装结果、数据集配置和已确认标签？保留当前集合关联。'));
      }
      row.append(header, element('small', '任务 ' + job.operation_id));
      if (job.reason) row.append(element('p', job.reason));
      if (job.sha256) row.append(element('p', 'SHA-256 ' + job.sha256));
      if (job.registered) row.append(element('p', '已安装 · ' + job.registered));
      if (job.collection) row.append(element('p', '素材集合 · ' + job.collection));
      return row;
    });
    $('jobs').replaceChildren(...rows);
    if (!rows.length) $('jobs').textContent = '暂无训练记录';
  }
  async function start() {
    requireSaved();
    if (!dataset.items.length || dataset.items.some(item => !item.confirmed)) throw Error('请先逐图确认标注并保存。');
    const config = dataset.config;
    if (!state.backend.bases.includes(config.base)) throw Error('请选择可用底模并保存。');
    if (!confirm('开始本机训练？\n' + describe(dataset))) return;
    // Keep the same submission key if the server accepted the request but the response was lost.
    if (pendingStart?.id !== dataset.id || pendingStart.revision !== dataset.revision) {
      pendingStart = {id:dataset.id, revision:dataset.revision, operation_id:crypto.randomUUID().replaceAll('-', '')};
    }
    await submit('start', pendingStart);
    pendingStart = null;
  }
  function showUsage(data) {
    usage = data;
    $('size').textContent = data.entries + ' 项 · 占用 ' + data.bytes + ' 字节 · 可释放 ' + data.reclaimable + ' 字节';
    $('clear').disabled = !data.reclaimable;
  }
  function canDiscard() {
    return !dirty || confirm('放弃尚未保存的修改？');
  }
  $('open').onclick = action(async () => {
    if (!$('sets').value) throw Error('请先新建数据集。');
    if (canDiscard()) edit(await training('read', {id:$('sets').value}));
  });
  $('newSet').onclick = action(() => { if (canDiscard()) edit(); });
  for (const id of ['name', 'base', 'arch', ...numeric]) $(id).oninput = changed;
  $('save').onclick = action(save);
  $('search').onclick = action(() => search(false));
  $('collections').onclick = action(collections);
  $('collection').onchange = $('direct').onchange = $('search').onclick;
  $('more').onclick = action(() => search(true));
  $('models').onclick = action(loadModels);
  $('model').onchange = showModel;
  $('suggest').onclick = action(suggest);
  $('stop').onclick = () => batch?.abort();
  $('start').onclick = action(start);
  $('usage').onclick = action(async () => showUsage(await training('usage')));
  $('clear').onclick = action(async () => {
    if (confirm('清理 ' + usage.reclaimable + ' 字节可释放缓存？')) {
      showUsage(await training('clear', {revision:usage.revision, confirm:true}));
    }
  });
  async function initialize() {
    await refresh();
    if (!dataset) edit();
  }
  $('refresh').onclick = action(initialize);
  window.addEventListener('pagehide', () => {
    left = true;
    batch?.abort();
    poller?.stop();
    poller = null;
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      left = false;
      $('refresh').onclick();
    }
  });
  $('refresh').onclick();
})();
