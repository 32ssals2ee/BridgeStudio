// Independent editor snapshots; following a prompt only affects the submitted copy.
(() => {
  'use strict';
  const ui = name => document.getElementById('chain' + name);
  const dialog = ui('Dialog'), slot = ui('Slot'), follow = ui('Follow');
  const instance = () => $('#instanceSel')?.value;
  const request = (action, data) => studio('chain', {action, ...data});
  let first, preview, ticket, timer, revision = 0;

  function status(text, error = false) {
    ui('Status').textContent = text;
    ui('Status').classList.toggle('bad', error);
  }
  function capture(image = null, randomize = true) {
    if (state.loading || state.sending || !state.detail) throw Error('请先选好工作流');
    const params = collectParams(true, image);
    if (randomize && $('#seedPlan').value === 'random') {
      for (const el of activeSeedInputs()) {
        if (el.dataset.fixed !== '1') params[el.dataset.k] = randomSeed();
      }
    }
    return {workflow:state.wf, params:structuredClone(params)};
  }
  function changed() {
    revision++;
    preview = null;
    ui('Review').hidden = ui('Submit').hidden = true;
    status('');
    ui('Prompt').textContent = '本次二采正向正文\n' + (follow.checked ? first.text : $('#positive').value);
  }
  function open() {
    if (!dialog.open) dialog.showModal();
    if (ticket) return refresh();
    const allowed = !!first && first.instance === instance();
    ui('Setup').hidden = allowed;
    ui('Options').hidden = !allowed;
    ui('Overview').textContent = (allowed ? '一采 · ' + first.stage.workflow + ' → 二采 · ' : '当前工作流 · ') + (state.wf || '未选择');
    if (!allowed) return status(first ? '实例已切换，请重新记录一采。' : '');
    slot.replaceChildren();
    for (const {f} of activeImageSlots()) slot.add(new Option(f.label || f.key, f.key));
    follow.disabled = !first.text || !state.detail?.prompt_slot;
    if (follow.disabled) follow.checked = false;
    changed();
    ui('Preview').disabled = !slot.value;
    if (!slot.value) status('请关闭此窗口，切换到带参考图输入的二采工作流。');
  }
  ui('Capture').onclick = () => {
    try {
      const stage = capture();
      first = {stage, instance:instance(), text:stage.params[state.detail.prompt_slot] || ''};
      ui('Open').textContent = '串联二采';
      dialog.close();
      toast('已记录一采。切换工作流编辑二采，再点「串联二采」。', 5000);
    } catch (e) { status(e.message, true); }
  };
  ui('Reset').onclick = ui('New').onclick = () => {
    clearTimeout(timer);
    ticket = first = preview = null;
    follow.checked = false;
    ui('Open').textContent = '工作流串联';
    ui('New').hidden = ui('Refresh').hidden = ui('Cancel').hidden = ui('Review').hidden = ui('Submit').hidden = true;
    open();
  };
  slot.onchange = follow.onchange = changed;
  const current = () => JSON.stringify([instance(), selection, slot.value, follow.checked, $('#seedPlan').value, capture(slot.value, false)]);
  ui('Preview').onclick = async () => {
    changed();
    const rev = revision;
    try {
      const snapshot = current();
      const plan = {first:first.stage, second:capture(slot.value), slot:slot.value, follow:follow.checked};
      ui('Options').disabled = true;
      status('核对槽位与最终提示词…');
      const data = await request('preview', {plan});
      if (rev !== revision || !dialog.open) return;
      if (snapshot !== current() || (first.instance && data.instance !== first.instance)) throw Error('实例或草稿已变化，请重新预览');
      preview = {plan, snapshot, ticket:data.ticket};
      ui('Review').textContent = [data.instance + ' · ' + plan.first.workflow + ' → ' + plan.second.workflow,
        '首张正式输出 → ' + slot.value + ' · #' + data.node + '.image',
        ['一采正向', data.first, ...data.firstSettings].join('\n'),
        ['二采正向', data.second, ...data.secondSettings].join('\n')].join('\n\n');
      status('关闭窗口后串联仍会运行，可在任务中心停止后续步骤。已入队任务需在任务中心单独取消。');
      ui('Review').hidden = ui('Submit').hidden = false;
    } catch (e) { if (rev === revision) status(e.message, true); }
    finally { ui('Options').disabled = false; }
  };
  async function refresh(action = 'status', data = {}) {
    const rev = ++revision;
    clearTimeout(timer);
    ui('Refresh').disabled = true;
    try {
      const result = await request(action, {ticket, ...data});
      if (rev !== revision) return;
      const active = ['queued', 'running', 'preview'].includes(result.state);
      const message = result.state === 'preview' ? '提交待核对，请勿重复操作' : result.message || '请到任务中心核对';
      status([message, result.first && '一采 ' + result.first, result.second && '二采 ' + result.second].filter(Boolean).join('\n'),
        ['failed','expired'].includes(result.state));
      ui('Cancel').hidden = !active;
      ui('New').hidden = active;
      if (active && dialog.open) timer = setTimeout(() => refresh(), 2500);
    } catch (e) {
      if (rev !== revision) return;
      status('请先核对回执，勿重复提交。' + e.message, true);
      if (e.status === 400) {
        ui('New').hidden = false;
        ui('Cancel').hidden = true;
      }
    } finally { if (rev === revision) ui('Refresh').disabled = false; }
  }
  ui('Submit').onclick = () => {
    const item = preview;
    if (!item) return;
    try {
      if (current() !== item.snapshot) throw Error('草稿已变化，请重新预览');
    } catch (e) { changed(); status(e.message, true); return; }
    preview = null;
    ticket = item.ticket;
    ui('Submit').hidden = ui('Options').hidden = true;
    ui('Refresh').hidden = ui('Cancel').hidden = false;
    ui('Open').textContent = '串联回执';
    status('正在提交…');
    return refresh('submit', {plan:item.plan, confirm:true});
  };
  ui('Cancel').onclick = () => refresh('cancel');
  ui('Refresh').onclick = () => refresh();
  ui('Open').onclick = open;
  ui('Close').onclick = () => dialog.close();
  dialog.onclose = () => { clearTimeout(timer); revision++; };
})();
