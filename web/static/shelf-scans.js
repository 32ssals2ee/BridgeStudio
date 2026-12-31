// Loaded on demand. The server owns the scan queue and the sync cursor.
export function mountScans({api, dialog, browse, visible, reading, scanPreference}) {
  const assets = '/api/intake/assets';
  const instance = document.getElementById('instanceSel');
  const gallery = document.getElementById('gal');
  const result = document.getElementById('result');
  const targets = dialog.querySelector('select');
  const auto = dialog.querySelector('input');
  const status = dialog.querySelector('p');
  const start = dialog.querySelector('[data-start]');
  const verify = dialog.querySelector('[data-full]');
  const pause = dialog.querySelector('[data-pause]');
  let binding, opening, timer, job, message = '增量扫描会跳过未变的文件。关闭面板后继续，隐藏窗口时暂停。';
  let paused = false, inFlight = false, outputDue = false;
  let watch, retry, restoring, restoreTimer, away = false, denied = false;

  function allowed() {
    const panels = window.agentBridgePanels;
    return !denied && panels?.ready() && panels.localAdmin() && ['intake','gallery'].every(id => panels.list().some(p => p.id === id));
  }
  function current() {
    return binding && binding.instance === instance.value && allowed();
  }
  function limit() {
    if (away || document.hidden || reading() || gallery.getAttribute('aria-busy') === 'true' || window.ShelfGrid.reading()) return 0;
    if ([...result.querySelectorAll('img.resimg')].some(img => !img.complete && img.getClientRects().length)) return 0;
    return window.MediaShelf.indexLimit();
  }
  function summary(batch) {
    return [batch.offline && '目录离线', '已查看 ' + batch.visited, '新增 ' + batch.imported,
      '跳过 ' + batch.skipped, '已同步 ' + batch.synced].filter(Boolean).join(' · ');
  }
  function render() {
    targets.disabled = start.disabled = verify.disabled = !!job;
    pause.disabled = !job && !auto.checked;
    pause.textContent = paused ? '继续' : '暂停';
    let waiting = !limit() ? '等待前台任务' : '';
    if (retry) waiting = '连接中断，稍后续扫';
    if (paused) waiting = inFlight ? '本批结束后暂停' : '已暂停';
    const phase = job?.sync ? '同步索引' : job?.full ? '全量核对' : '增量扫描';
    let text = paused ? '已暂停' : message;
    if (job) text = [phase, waiting, summary(job)].filter(Boolean).join(' · ');
    if (status.textContent !== text) status.textContent = text;
  }
  function remember() {
    if (!binding || instance.value !== binding.instance) return;
    try {
      if (auto.checked) {
        const value = {scope:binding.scope, paused, pending:!!job?.automatic};
        localStorage.setItem(scanPreference(), JSON.stringify(value));
      } else localStorage.removeItem(scanPreference());
    } catch { message = '浏览器无法保存自动更新设置。'; }
  }
  function notify(client, action) {
    const body = JSON.stringify({client:client.id, instance:client.instance, action});
    return api('/api/gallery/watch', {method:'POST',body,keepalive:action === 'release',timeout:8000});
  }
  function release() {
    if (!watch) return;
    clearTimeout(watch.timer);
    notify(watch, 'release').catch(() => {}); // A disconnected client also expires on the server.
    watch = null;
  }
  function eligible() {
    return auto.checked && !paused && current() && !away && !document.hidden && window.MediaShelf.indexLimit() > 0;
  }
  function transient(error) {
    if ([401,403,404].includes(error.status)) return false;
    return error.status >= 500 || ['busy','gallery_io','unavailable'].includes(error.code) ||
      error.name === 'AbortError' || error.name === 'TypeError';
  }
  async function check(client) {
    if (client !== watch) return;
    if (!eligible()) return release();
    try {
      const page = await notify(client, 'check');
      if (client !== watch) {
        notify(client, 'release').catch(() => {});
        return;
      }
      if (!eligible()) return release();
      if (!page?.revision) throw Error('目录通知响应无效。');
      if (page.revision !== client.revision) {
        client.revision = page.revision;
        changed();
      }
      client.timer = setTimeout(() => check(client), page.offline ? 30000 : 10000);
    } catch (error) {
      if (client !== watch) return;
      if (transient(error)) {
        client.timer = setTimeout(() => check(client), 30000);
        message = '目录通知中断，稍后重试。';
      } else {
        release();
        auto.checked = outputDue = false;
        message = '自动更新中断 · ' + error.message;
        if ([401,403,404].includes(error.status)) return reset(message);
        if (job?.automatic) {
          clearTimeout(timer);
          clearTimeout(retry);
          retry = job = null;
        }
      }
      render();
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (!eligible()) release();
    else if (!watch) {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join('');
      watch = {id, instance:binding.instance};
      check(watch);
    }
    if (!job) return;
    render();
    if (paused || inFlight || !current() || retry) return;
    const budget = limit();
    if (budget) timer = setTimeout(run, budget > 4 ? 300 : 1200);
  }
  function begin(full, library, automatic = false) {
    if (job || !current()) return;
    job = {full, library, automatic, visited:0, imported:0, skipped:0, synced:0};
    if (automatic) remember();
    targets.value = library;
    schedule();
  }
  function changed() {
    if (!auto.checked || paused || !current()) return;
    if (!job) begin(false, '', true);
    else if (job.started || job.library) outputDue = true;
  }
  function finish(text) {
    job = null;
    if (!auto.checked) paused = false;
    message = text;
    render();
  }
  async function run() {
    const batch = job;
    const budget = limit();
    if (!budget || paused || !batch || inFlight || !current()) return;
    inFlight = true;
    batch.started = true;
    const body = {...binding, limit:budget};
    if (batch.sync) body.action = 'sync';
    else {
      Object.assign(body, {action:'scan', full:batch.full, background:true, root:batch.library ? 'library' : 'output'});
      if (batch.library) body.library = batch.library;
    }
    try {
      const page = await api(assets, {method:'POST',body:JSON.stringify(body)});
      if (batch !== job || !current()) return;
      const sync = batch.sync ? page : page.sync;
      if (page?.scope !== binding.scope || typeof page.done !== 'boolean' || typeof sync?.done !== 'boolean' ||
          (!batch.sync && page.full !== batch.full)) throw Error('索引响应不匹配，请重新打开索引管理。');
      if (!batch.sync) {
        batch.visited += page.processed + page.checked;
        batch.imported += page.imported;
        batch.skipped += page.skipped;
        batch.offline = page.offline;
        batch.sync = page.done;
      }
      batch.synced += sync.processed;
      if (batch.sync && sync.done) {
        finish('本轮完成 · ' + summary(batch));
        if (outputDue && auto.checked) {
          outputDue = false;
          begin(false, '', true);
        } else if (batch.automatic && auto.checked) remember();
      }
    } catch (error) {
      if (job !== batch) return;
      if (auto.checked && batch.automatic && transient(error)) {
        retry = setTimeout(() => { retry = null; schedule(); }, 30000);
        return;
      }
      auto.checked = outputDue = false;
      finish('扫描中断 · ' + error.message);
    } finally {
      inFlight = false;
      schedule();
    }
  }
  start.onclick = () => begin(false, targets.value);
  verify.onclick = () => {
    if (!job && window.confirm('全量核对会重新读取所选目录的全部图片，可能耗时较长。开始或继续核对？')) begin(true, targets.value);
  };
  pause.onclick = () => {
    paused = !paused;
    if (auto.checked) remember();
    render();
    schedule();
  };
  auto.onchange = () => {
    if (auto.checked) {
      if (!job || job.automatic) paused = false;
    } else {
      outputDue = false;
      if (job?.automatic) paused = true;
      clearTimeout(retry);
      retry = null;
      if (!job) paused = false;
    }
    remember();
    render();
    schedule();
  };
  dialog.querySelector('[data-show]').onclick = () => { dialog.close(); browse(); };
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  function reset(text) {
    opening?.abort();
    restoring?.abort();
    clearTimeout(restoreTimer);
    clearTimeout(timer);
    clearTimeout(retry);
    retry = null;
    release();
    binding = null;
    auto.checked = outputDue = false;
    finish(text);
    dialog.close();
  }
  instance.addEventListener('change', () => reset('实例已切换。'));
  window.addEventListener('bridge:unauthorized', () => {
    denied = true;
    reset('请重新登录。');
  });
  window.addEventListener('storage', event => {
    if (!current() || (event.key !== null && event.key !== scanPreference())) return;
    const saved = preference(binding);
    auto.checked = !!saved;
    if (!saved) outputDue = false;
    if (saved) paused = saved.paused === true;
    else if (!job || job.automatic) paused = !!job;
    render();
    schedule();
  });
  function visibilityChanged() {
    if (document.hidden || away) {
      clearTimeout(restoreTimer);
      restoring?.abort();
    } else if (!binding) restore();
    schedule();
  }
  window.addEventListener('pagehide', () => { away = true; visibilityChanged(); });
  window.addEventListener('pageshow', () => { away = false; visibilityChanged(); });
  window.addEventListener('shelf:outputchange', changed);
  window.addEventListener('shelf:ready', schedule);
  document.addEventListener('visibilitychange', visibilityChanged);
  result.addEventListener('load', schedule, true);
  result.addEventListener('error', schedule, true);
  new MutationObserver(schedule).observe(result, {childList:true});
  // Some submitters only update the shared submit control, without a job event.
  new MutationObserver(schedule).observe(document.getElementById('go'), {attributes:true,attributeFilter:['disabled']});
  for (const event of ['pointerdown','keydown','input','wheel','scroll']) {
    document.addEventListener(event, schedule, {capture:true,passive:true});
  }
  function preference(host) {
    try {
      const value = JSON.parse(localStorage.getItem(scanPreference()));
      if (value?.scope === host.scope && typeof value.paused === 'boolean') return value;
    } catch { return null; }
  }
  function bind(host) {
    binding = {instance:host.instance, scope:host.scope};
    const saved = preference(host);
    auto.checked = !!saved;
    paused = saved?.paused === true;
    // The persisted B01 queue might already have enumerated a changed directory.
    outputDue = saved?.pending === true;
  }
  async function restore() {
    if (!allowed() || (binding && !current())) return reset('实例或权限已变化。');
    if (binding || opening || restoring || !instance.value || document.hidden || away) return;
    clearTimeout(restoreTimer);
    try { if (!localStorage.getItem(scanPreference())) return; } catch { return; }
    restoring = new AbortController();
    const {signal} = restoring;
    const timeout = setTimeout(() => restoring?.abort(), 8000);
    try {
      const host = await api(assets + '/scope',{signal,cache:'no-store'});
      if (signal.aborted || binding || !allowed() || !host.scope || host.instance !== instance.value) return;
      bind(host);
      schedule();
    } catch (error) {
      if (transient(error) && !opening && !document.hidden && !away && allowed()) {
        restoreTimer = setTimeout(restore, 30000);
      }
    } finally {
      clearTimeout(timeout);
      restoring = null;
    }
  }
  async function open() {
    if (opening || dialog.open) return;
    if (!allowed()) throw Error('请在本机管理员工作台启用图库与图片入库。');
    clearTimeout(restoreTimer);
    restoring?.abort();
    const selected = instance.value;
    opening = new AbortController();
    const {signal} = opening;
    try {
      const [host, registry] = await Promise.all([
        api(assets + '/scope',{signal,cache:'no-store'}), api('/api/intake/libraries',{signal,cache:'no-store'})
      ]);
      if (signal.aborted || !visible() || !allowed()) return;
      if (!host.scope || !selected || selected !== host.instance || selected !== instance.value) throw Error('实例已变化，请刷新后重试。');
      if (binding && (binding.instance !== selected || binding.scope !== host.scope)) {
        reset('索引范围已变化，请重新选择。');
      }
      if (!binding) bind(host);
      const previous = job?.library ?? targets.value;
      targets.replaceChildren(new Option('当前实例输出目录',''));
      for (const lib of registry.libraries) {
        if (lib.type === 'style-md' && lib.enabled !== false) targets.add(new Option('画风库 · ' + (lib.name || lib.id),lib.id));
      }
      if (previous && [...targets.options].some(option => option.value === previous)) targets.value = previous;
      else if (job?.library) {
        auto.checked = outputDue = false;
        finish('原画风库已停用，请重新选择。');
      }
      render();
      dialog.showModal();
      schedule();
    } finally { opening = null; }
  }
  return {open, schedule, restore};
}
