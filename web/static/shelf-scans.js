// Loaded on demand. The server owns the scan queue and the sync cursor.
export function mountScans({api, dialog, browse, visible, reading}) {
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

  function allowed() {
    const panels = window.agentBridgePanels;
    return panels?.ready() && panels.localAdmin() && ['intake','gallery'].every(id => panels.list().some(p => p.id === id));
  }
  function current() {
    return binding && binding.instance === instance.value && allowed();
  }
  function limit() {
    if (document.hidden || reading() || gallery.getAttribute('aria-busy') === 'true' || window.ShelfGrid.reading()) return 0;
    if ([...result.querySelectorAll('img.resimg')].some(img => !img.complete && img.getClientRects().length)) return 0;
    return window.MediaShelf.indexLimit();
  }
  function summary(batch) {
    return [batch.offline && '目录离线', '已查看 ' + batch.visited, '新增 ' + batch.imported,
      '跳过 ' + batch.skipped, '已同步 ' + batch.synced].filter(Boolean).join(' · ');
  }
  function render() {
    targets.disabled = start.disabled = verify.disabled = !!job;
    pause.disabled = !job;
    pause.textContent = paused ? '继续' : '暂停';
    const waiting = paused ? (inFlight ? '本批结束后暂停' : '已暂停') : !limit() ? '等待前台任务' : '';
    const phase = job?.sync ? '同步索引' : job?.full ? '全量核对' : '增量扫描';
    const text = job ? [phase, waiting, summary(job)].filter(Boolean).join(' · ') : message;
    if (status.textContent !== text) status.textContent = text;
  }
  function schedule() {
    clearTimeout(timer);
    if (!job) return;
    render();
    if (paused || inFlight || !current()) return;
    const budget = limit();
    if (budget) timer = setTimeout(run, budget > 4 ? 300 : 1200);
  }
  function begin(full, library, automatic = false) {
    if (job || !current()) return;
    job = {full, library, automatic, visited:0, imported:0, skipped:0, synced:0};
    targets.value = library;
    schedule();
  }
  function changed() {
    if (!auto.checked || !current()) return;
    if (!job) begin(false, '', true);
    else if (job.started || job.library) outputDue = true;
  }
  function finish(text) {
    job = null;
    paused = false;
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
      if (page.scope !== binding.scope || typeof page.done !== 'boolean' || typeof sync?.done !== 'boolean' ||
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
        const hold = paused;
        finish('本轮完成 · ' + summary(batch));
        if (outputDue && auto.checked) {
          outputDue = false;
          paused = hold;
          begin(false, '', true);
        }
      }
    } catch (error) {
      if (job !== batch) return;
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
  pause.onclick = () => { paused = !paused; schedule(); };
  auto.onchange = () => {
    if (auto.checked) {
      if (job?.automatic) paused = false;
      else changed();
    } else {
      outputDue = false;
      if (job?.automatic) paused = true;
    }
    schedule();
  };
  dialog.querySelector('[data-show]').onclick = () => { dialog.close(); browse(); };
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  instance.addEventListener('change', () => {
    opening?.abort();
    clearTimeout(timer);
    binding = null;
    auto.checked = outputDue = false;
    finish('实例已切换。');
    dialog.close();
  });
  window.addEventListener('shelf:outputchange', changed);
  window.addEventListener('shelf:ready', schedule);
  document.addEventListener('visibilitychange', schedule);
  result.addEventListener('load', schedule, true);
  result.addEventListener('error', schedule, true);
  new MutationObserver(schedule).observe(result, {childList:true});
  // Some submitters only update the shared submit control, without a job event.
  new MutationObserver(schedule).observe(document.getElementById('go'), {attributes:true,attributeFilter:['disabled']});
  for (const event of ['pointerdown','keydown','input','wheel','scroll']) {
    document.addEventListener(event, schedule, {capture:true,passive:true});
  }
  async function open() {
    if (opening || dialog.open) return;
    if (!allowed()) throw Error('请在本机管理员工作台启用图库与图片入库。');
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
        auto.checked = outputDue = false;
        finish('索引范围已变化，请重新选择。');
      }
      binding = {instance:selected, scope:host.scope};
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
  return {open, schedule};
}
