(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const endpoint = '/api/gallery/storage';
  const MiB = 1024 ** 2;
  const units = {gallery_bytes: MiB, assets_bytes: MiB, ai_bytes: MiB, index_batch: 1, trash_days: 1};
  const paths = {asset_index: '索引文件', original_image_dir: '原图目录', preview_dir: '预览目录'};
  const controls = byId('controls');
  const dialog = byId('review');
  const confirm = byId('confirm');
  const refresh = byId('refresh');
  let snapshot;
  let busy = false;

  function el(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function size(bytes) {
    if (!Number.isFinite(bytes)) return '未知';
    const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
    const value = Number((bytes / 1024 ** unit).toFixed(2));
    return value + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
  }

  function count(entries) {
    return Number.isFinite(entries) ? entries.toLocaleString('zh-CN') + ' 项' : '数量未知';
  }

  function status(message, error = false) {
    byId('status').textContent = message;
    byId('status').dataset.error = String(error);
  }

  async function run(message, task) {
    if (busy || dialog.open || (!snapshot && task !== load)) return;
    const focused = document.activeElement;
    busy = true;
    refresh.disabled = controls.disabled = true;
    status(message);
    try {
      await task();
    } catch (error) {
      if (error.status === 409 || error.code === 'timeout') snapshot = null;
      status([error.message, error.hint, '请刷新统计后再试。'].filter(Boolean).join(' '), true);
    } finally {
      busy = false;
      refresh.disabled = false;
      controls.disabled = !snapshot;
      if (dialog.open) {
        dialog.onclose = () => {
          if (!busy) focused?.focus();
        };
      } else if (!snapshot || !focused?.isConnected) {
        refresh.focus();
      } else if (document.activeElement === document.body) {
        focused.focus();
      }
    }
  }

  function post(action, data = {}) {
    return window.BridgeSDK.api(endpoint, {
      method: 'POST', timeout: 600000, body: JSON.stringify({action, revision: snapshot.revision, ...data})
    });
  }

  function meter(used, total) {
    const bar = el('progress');
    bar.max = total;
    bar.value = used;
    bar.setAttribute('aria-hidden', 'true');
    return bar;
  }

  function driveCard(drive) {
    const card = el('article');
    card.append(el('b', drive.label), el('span', '可用 ' + size(drive.free) + ' / 共 ' + size(drive.total)));
    if (Number.isFinite(drive.free) && drive.total > 0) card.append(meter(drive.free, drive.total));
    if ('required' in drive) card.append(el('p', '预计需要 ' + size(drive.required)));
    return card;
  }

  function categoryRow(item) {
    const row = el('div');
    const releasable = Number.isFinite(item.reclaimable) && '可回收 ' + size(item.reclaimable);
    const note = el('small', [item.partial && '仅部分统计', item.note, releasable].filter(Boolean).join(' · '));
    if (item.partial) note.className = 'warning';
    row.append(el('b', item.label), el('span', size(item.bytes)), el('span', count(item.entries)), note);
    return row;
  }

  function cacheCard(cache) {
    const card = el('article');
    const usage = el('span', size(cache.bytes) + ' / 预算 ' + size(cache.budget_bytes));
    card.append(el('b', cache.label), usage);
    if (Number.isFinite(cache.bytes) && Number.isFinite(cache.budget_bytes)) {
      if (cache.bytes > cache.budget_bytes) usage.className = 'warning';
      if (cache.budget_bytes > 0) card.append(meter(cache.bytes, cache.budget_bytes));
    }
    card.append(el('p', count(cache.entries) + ' · 数据库 ' + size(cache.database_bytes)));
    const releasable = el('p', '可释放量 ' + (cache.can_clean ? '待预览' : size(cache.entries === 0 ? 0 : null)));
    card.append(releasable);
    const button = el('button', cache.can_clean ? '预览清理' : '暂不可清理');
    button.disabled = !cache.can_clean;
    button.setAttribute('aria-label', cache.label + ' · ' + button.textContent);
    button.onclick = () => run('正在检查可重建项…', () => planCache(cache, releasable));
    card.append(button);
    return card;
  }

  function trainingCard(item) {
    const card = el('article');
    const button = el('button', item.can_clean ? '预览清理' : '暂不可清理');
    button.disabled = !item.can_clean;
    button.setAttribute('aria-label', item.label + ' · ' + button.textContent);
    button.onclick = () => run('正在核对训练临时文件…', async () => {
      const category = item.key;
      const plan = await post('plan', {category});
      const lines = [
        el('p', '仅清理已结束任务的输入副本和运行缓存，预计释放 ' + size(plan.bytes) + '。'),
        el('p', '保留原图、数据集、标注、配置、快照、训练环境和结果。')
      ];
      if (plan.plan) lines.push(el('p', '计划有效期 ' + plan.expires_in + ' 秒。'));
      review(item.label + ' · 清理预览', lines, '确认清理', plan.bytes > 0 && plan.plan &&
        (() => save('clear', {category, plan: plan.plan, confirm: true})));
    });
    card.append(el('b', item.label), el('span', '可回收 ' + size(item.reclaimable)), el('p', item.note), button);
    return card;
  }

  async function load(message = '', saved = '') {
    const previous = snapshot;
    snapshot = null;
    const data = await window.BridgeSDK.api(endpoint);
    byId('instance').textContent = data.instance;
    byId('drives').replaceChildren(...data.drives.map(driveCard));
    byId('categories').replaceChildren(...data.categories.map(categoryRow));
    const cards = data.caches.map(cacheCard);
    const training = data.categories.find(item => item.key === 'training');
    if (Number.isFinite(training?.bytes)) cards.push(trainingCard(training));
    byId('caches').replaceChildren(...cards);
    byId('duplicates').replaceChildren();
    byId('trash').textContent = '到期仅提醒复核，保留原件。待复核 ' + count(data.trash_due);
    // A write refreshes all statistics but should keep edits in the other form.
    const sameInstance = saved && previous?.instance === data.instance;
    for (const [key, unit] of Object.entries(units)) {
      if (sameInstance && saved !== 'budgets' && previous.budgets[key] === data.budgets[key]) continue;
      byId(key).value = data.budgets[key] / unit;
    }
    byId('locations').hidden = !data.locations;
    byId('locationHint').textContent = data.locations
      ? '请填写绝对路径。切换位置不会移动现有文件，切换索引后可能看到不同的素材库。'
      : '当前实例无法读取素材存储位置。';
    for (const key of Object.keys(paths)) {
      if (sameInstance && saved !== 'location_apply' && previous.locations?.[key] === data.locations?.[key]) continue;
      byId(key).value = data.locations?.[key] || '';
    }
    controls.hidden = false;
    snapshot = data;
    status(message);
  }

  async function save(action, data, message) {
    const result = await post(action, data);
    if (action === 'clear') {
      message = '已移除 ' + size(result.removed_bytes) + ' 缓存数据。';
      if (result.compaction_pending) message += '数据库暂时无法压缩，空页可供后续写入。';
    }
    try {
      await load(message, action);
    } catch (error) {
      status(message + ' 刷新失败，请重新刷新统计。' + error.message, true);
    }
  }

  function review(title, lines, label, apply) {
    byId('reviewTitle').textContent = title;
    byId('details').replaceChildren(...lines);
    byId('cancel').textContent = apply ? '取消' : '关闭';
    confirm.hidden = !apply;
    confirm.textContent = label;
    confirm.onclick = () => {
      if (!dialog.open || !apply) return;
      dialog.onclose = null;
      dialog.close();
      return run('正在应用变更…', apply);
    };
    status('');
    dialog.showModal();
  }

  async function planCache(cache, releasable) {
    const category = cache.key;
    const plan = await post('plan', {category});
    releasable.textContent = '上次预览可释放 ' + size(plan.bytes);
    const lines = [
      el('p', '可清理 ' + count(plan.entries) + '，预计释放 ' + size(plan.bytes) + '。'),
      el('p', '保留受保护的 ' + count(plan.protected_entries) + '。')
    ];
    if (plan.entries > 0) lines.push(el('p', '计划有效期 ' + plan.expires_in + ' 秒。清理后将按需重建。'));
    review(cache.label + ' · 清理预览', lines, '确认清理', plan.entries > 0 && plan.plan &&
      (() => save('clear', {category, plan: plan.plan, confirm: true})));
  }

  async function planLocations() {
    const locations = Object.fromEntries(Object.keys(paths).map(key => [key, byId(key).value.trim()]));
    const plan = await post('location_plan', {locations});
    const lines = [el('p', '仅切换位置，不会移动现有文件。请核对以下目标路径。')];
    for (const [key, label] of Object.entries(paths)) {
      lines.push(el('div', label + ' · ' + locations[key]));
    }
    lines.push(...plan.drives.map(driveCard), ...plan.notes.map(note => el('p', note)));
    if (!plan.can_apply) lines.push(el('p', '当前方案无法应用，请调整目标路径。'));
    review('存储位置变更', lines, '确认切换', plan.can_apply && plan.plan &&
      (() => save('location_apply', {locations, plan: plan.plan, confirm: true}, '已切换存储位置。')));
  }

  async function analyze() {
    const output = byId('duplicates');
    output.replaceChildren();
    const data = await post('duplicates');
    const summary = '已扫描 ' + count(data.scanned) + '，跳过 ' + count(data.skipped) + '，显示 ' + data.groups.length + ' 组重复内容。';
    output.append(el('p', summary + (data.truncated ? '仅展示部分结果。' : '')));
    for (const group of data.groups) {
      const details = el('details');
      const list = el('ul');
      list.append(...group.items.map(name => el('li', name)));
      details.append(el('summary', count(group.items) + ' · 每项 ' + size(group.bytes) + ' · ' + group.digest.slice(0, 12)), list);
      output.append(details);
    }
    status('');
  }

  refresh.onclick = () => run('正在统计空间占用…', load);
  byId('cancel').onclick = () => dialog.close();
  byId('analyze').onclick = () => run('正在读取文件并分析重复内容…', analyze);
  byId('locations').onsubmit = event => {
    event.preventDefault();
    return run('正在检查各磁盘可用空间…', planLocations);
  };
  byId('budgets').onsubmit = event => {
    event.preventDefault();
    const budgets = Object.fromEntries(Object.entries(units).map(([key, unit]) => [key, Number(byId(key).value) * unit]));
    return run('正在保存预算…', () => save('budgets', {budgets}, '已保存预算。'));
  };
  refresh.onclick();
})();
