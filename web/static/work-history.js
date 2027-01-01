// Only the operation reference survives reloads. Snapshots stay in the ledger.
(() => {
  'use strict';
  const labels = {accepted:'待派发', submitting:'投递中', submitted:'已投递', running:'运行中',
    completed:'已完成', failed:'失败', receipt_unknown:'回执待核对', cancelled:'已取消'};
  const actions = {branch:'工作流接力', reseed:'换种子', retry:'重试失败阶段'};
  const admin = () => window.agentBridgePanels?.ready() && window.agentBridgePanels.localAdmin();
  const works = data => post('/api/studio/works', data);
  const key = 'mimi.pendingRelay';
  const dialog = taskElement('dialog', 'work-history');
  const status = taskElement('div', 'work-message');
  const receipt = taskElement('div', 'row work-receipt');
  const body = taskElement('fieldset');
  const close = taskButton('关闭', '', () => dialog.close());
  let version = 0, busy = false;
  status.setAttribute('role', 'status');
  dialog.setAttribute('aria-label', '作品历史');
  dialog.append(line(taskElement('h2', '', '作品历史'), close), receipt, status, body);
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => {
    if (dialog.open) return;
    version++;
    body.replaceChildren();
    receipt.replaceChildren();
  };

  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle('bad', error);
  }
  function line(...items) {
    const row = taskElement('div', 'row');
    row.append(...items);
    return row;
  }
  function control(tag, name) {
    const item = taskElement(tag);
    item.setAttribute('aria-label', name);
    return item;
  }
  function checked() {
    if (!admin() || !dialog.open) throw Error('请在本机管理员面板重新打开历史');
  }
  function checkTarget(work) {
    checked();
    if (!work.target || $('#instanceSel').value !== work.target) throw Error('请先切回实例 ' + work.target);
  }
  async function run(action) {
    if (busy) return;
    busy = close.disabled = receipt.inert = body.disabled = true;
    message('处理中…');
    try {
      checked();
      await action();
    } catch (error) {
      if (dialog.open) message(error.message, true);
    } finally {
      busy = close.disabled = receipt.inert = body.disabled = false;
    }
  }
  const button = (title, action, cls = '') => taskButton(title, cls, () => run(action));
  function summary(item) {
    return [item.workflow, labels[item.status] || item.status, item.target,
      new Date(item.created * 1000).toLocaleString(), item.outputs?.[0]?.filename].filter(Boolean).join(' · ');
  }
  function link(item) {
    const entry = taskButton(summary(item), 'work-entry', () => detail(item.job_id));
    entry.append(taskElement('small', '', item.job_id));
    return entry;
  }
  async function navigate(request, render) {
    if (!admin() || !dialog.open) return;
    const turn = ++version;
    message('读取中…');
    body.replaceChildren();
    body.scrollTop = 0;
    try {
      const data = await works(request);
      if (turn !== version) return;
      checked();
      message('');
      return render(data);
    } catch (error) {
      if (turn !== version || !dialog.open) return;
      message(error.message, true);
      body.replaceChildren(taskButton('重新读取', '', () => navigate(request, render)), all());
    }
  }
  const all = () => taskButton('全部历史', '', () => list());
  function originals(items, reload) {
    const entries = items.flatMap(item => (item.originals || []).map(image => ({item,image})));
    const ready = entries.filter(entry => entry.image.src);
    const images = ready.map(({image}) => ({
      title:image.filename, src:image.src, work_id:image.work_id,
      readMetadata:async (full,signal) => {
        const result = await api('/api/studio/works',{method:'POST',signal,
          body:JSON.stringify({action:'metadata',work_id:image.work_id,full:!!full})});
        if (result.work_id !== image.work_id) throw Error('作品编号已变化，请重新打开');
        return result;
      }
    }));
    for (const entry of entries) {
      const {item,image} = entry;
      const row = line(taskButton(item.workflow + ' · ' + image.filename, '', () => detail(item.job_id)));
      if (image.src) {
        const trigger = button('打开原图', async () => {
          checkTarget(item);
          if (!window.StudioImages?.view) return window.StudioImages.open(image.src,image.filename);
          const viewer = await import('/static/library-viewer.js');
          checkTarget(item);
          if (trigger.isConnected) await viewer.openViewer(images,ready.indexOf(entry),trigger);
        });
        row.append(trigger);
      } else if (image.archive_pending) {
        row.append(button('尚未归档 · 重试',async () => {
          checkTarget(item);
          await post('/api/studio/originals',{action:'archive',job_id:item.job_id,output_index:image.output_index});
          checkTarget(item);
          return reload();
        }));
      } else row.append(taskElement('span','hint','原输出位置已变化'));
      body.append(row);
    }
  }
  function usage() {
    return navigate({action:'usage'}, result => {
      checkTarget(result);
      const names = {lora:'LoRA', character:'角色', wardrobe:'服装', resource:'素材'};
      const date = seconds => new Date(seconds * 1000).toLocaleString();
      body.append(line(taskElement('strong', '', '素材使用记录'), all(), taskButton('刷新', '', usage)),
        taskElement('p', 'hint', '从最近 16 个批次中查看当前实例的 ' + result.jobs +
          ' 件已完成任务（最多 64 件）。同一素材每件计一次，展开可查看最近 3 件作品。'));
      if (result.partial) body.append(taskElement('p', 'hint', '每类最多展示 12 项，缺失或过大的来源记录已略过。'));
      if (!result.items.length) body.append(taskElement('p', 'hint', '近期没有可核对的素材使用记录。'));
      let group;
      for (const item of result.items) {
        if (group !== item.kind) {
          group = item.kind;
          body.append(taskElement('strong', '', names[group]));
        }
        const section = taskElement('details');
        const owner = group === 'wardrobe' ? (item.scope ? '角色 ' + item.scope : '公共款') :
          group === 'resource' ? '库 ' + item.scope : '';
        const label = [item.name, owner, item.uses + ' 次', '最近 ' + date(item.last_used)].filter(Boolean).join(' · ');
        section.append(taskElement('summary', '', label));
        for (const job of item.jobs) {
          const title = [job.workflow, date(job.created), job.job_id].join(' · ');
          section.append(taskButton(title, 'work-entry', () => {
            if (result.target !== $('#instanceSel').value) return message('实例已切换，请刷新素材使用记录。', true);
            return detail(job.job_id);
          }));
        }
        body.append(section);
      }
    });
  }
  function list(filter = {}, previous = []) {
    return navigate({action:'list', ...filter}, ({items, next_cursor}) => {
      if (filter.output && items.length === 1 && !next_cursor && !previous.length) return detail(items[0].job_id);
      const tools = taskElement('form', 'row');
      const search = control('input', '搜索作品');
      search.type = 'search';
      search.placeholder = '工作流、文件名或任务编号';
      search.maxLength = 200;
      search.value = filter.q || '';
      tools.onsubmit = event => {
        event.preventDefault();
        const q = search.value.trim();
        return list(q ? {q} : {});
      };
      tools.append(search, taskElement('button', '', '搜索'), taskButton('素材使用记录', '', usage));
      if (filter.action === 'related') tools.replaceChildren(taskElement('strong','','关联原图'),all());
      else if (filter.output || filter.operation_id || filter.q) tools.append(all());
      body.append(tools);
      if (filter.output) body.append(taskElement('strong', '', filter.output.relative));
      if (filter.operation_id) body.append(taskElement('strong', '', '操作 ' + filter.operation_id));
      if (!items.length) body.append(taskElement('p', 'hint', '未找到对应的作品记录。'));
      const pages = line();
      if (previous.length) pages.append(taskButton('上一页', '', () => list(previous.at(-1), previous.slice(0, -1))));
      if (next_cursor) pages.append(taskButton('下一页', '', () => list({...filter, cursor:next_cursor}, [...previous, filter])));
      if (filter.action === 'related') originals(items,()=>list(filter,previous));
      else body.append(...items.map(link));
      body.append(pages);
    });
  }
  function detail(job_id) {
    return navigate({action:'detail', job_id}, item => {
      if (item.job_id !== job_id) throw Error('作品编号与请求不一致');
      const nav = line(all(), taskButton('同批次', '', () => list({operation_id:item.operation_id})),
        taskButton('刷新记录', '', () => detail(job_id)), taskButton('素材使用记录', '', usage));
      body.append(nav, taskElement('strong', '', summary(item)),
        taskElement('small', '', [job_id, item.prompt_id, item.code].filter(Boolean).join(' · ')));
      for (const warning of item.warnings || []) body.append(taskElement('div', 'work-warning', warning));
      if (item.origin?.job_id) {
        const parent = item.origin;
        const from = parent.output_index == null ? '' : ' · 产物 ' + (parent.output_index + 1);
        body.append(taskButton('来源 · ' + actions[parent.action] + from + ' · ' + parent.job_id, 'work-entry',
          () => detail(parent.job_id)));
      }
      if (item.children?.length) body.append(taskElement('strong', '', '后续阶段'), ...item.children.map(link));
      const controls = line(button('恢复草稿', () => restore(item)));
      if (item.status === 'failed') controls.append(button(actions.retry, () => relay(item, 'retry', {})));
      body.append(controls);
      for (const seed of item.seeds || []) {
        body.append(taskElement('code', '', '#' + seed.node + ' · ' + seed.key + ' = ' + seed.value));
      }
      if (item.status === 'completed') seedControls(item);
      if (item.originals?.length) originals([item],()=>detail(job_id));
      outputs(item);
      const {operation_id, graph_hash, mode, template_id} = item;
      for (const [title, value] of [['实际参数',item.params], ['抽取结果',item.draw], ['配方',item.recipe],
        ['模型',item.models], ['LoRA 组',item.loraDrafts], ['素材',item.materials], ['参考',item.references], ['选中项',item.selected],
        ['生成时的来源',item.sources], ['已入库',item.extracted], ['执行快照',{operation_id, graph_hash, mode, template_id}]]) {
        if (value == null || (typeof value === 'object' && !Object.keys(value).length)) continue;
        const section = taskElement('details');
        section.append(taskElement('summary', '', title), taskElement('pre', '', JSON.stringify(value, null, 2)));
        section.open = title === '实际参数';
        body.append(section);
      }
    });
  }
  function seedControls(item) {
    const fields = item.seed_fields;
    if (!(fields ?? item.seeds)?.length) {
      body.append(taskElement('div', 'hint', '此记录缺少可编辑的种子字段，请恢复草稿后调整。'));
      return;
    }
    const picker = control('select', '要修改的种子');
    if (fields?.length > 1) {
      for (const field of fields) {
        picker.add(new Option((field.label || field.key) + ' · #' + field.node + '.' + field.input, field.key));
      }
      body.append(picker);
    }
    const seed = control('input', '新种子');
    seed.inputMode = 'numeric';
    seed.value = randomSeed();
    body.append(line(seed, button('换种子生成', () => {
      const value = seed.value.trim();
      if (!/^[0-9]{1,20}$/.test(value) || BigInt(value) > 18446744073709551615n) throw Error('请输入无符号 64 位整数种子');
      const options = {seed:value};
      if (fields?.length > 1) options.seed_field = picker.value;
      return relay(item, 'reseed', options);
    })));
  }
  async function restore(item) {
    if (!item.workflow || state.wf !== item.workflow || state.detail?.id !== item.workflow) {
      throw Error('请先在创作台选定工作流 ' + item.workflow + '，再恢复此记录');
    }
    const draft = window.MimiDraft, preview = draft.snapshot(), current = window.DraftTools?.guard();
    const result = await works({action:'restore', job_id:item.job_id});
    checked();
    if (result.workflow !== preview.content.workflow || result.workflow !== item.workflow) throw Error('工作流已变化，请重新核对');
    // 已删除的来源也使用作品冻结的正文和引用。无抽取记录的作品清除上一份搭配。
    result.patch.draw = item.draw?.items?.length ? item.draw : null;
    let patch=result.patch;
    if (window.DraftTools) {
      if (!current()) throw Error('草稿或实例已变化，请重新预览');
      patch=await window.DraftTools.review('恢复作品参数',patch,result.warnings);
      if (!patch) return message('已取消恢复');
      checked();
      await draft.verifyPreview(preview);
      checked();
      if (!current()) throw Error('草稿或实例已变化，请重新预览');
    } else if (!confirm([...(result.warnings || []), '将这份作品的参数填入当前草稿？可撤销。'].join('\n'))) return message('已取消恢复');
    draft.apply(patch, preview);
    dialog.close();
    if ($('#shelfLightbox').open) window.MediaShelf.close();
    switchPage('gen');
    toast('已恢复草稿 · 可撤销');
  }
  function outputs(item) {
    const images = control('select', '选择正式图片');
    for (const [i, output] of item.outputs.entries()) {
      const path = [output.subfolder, output.filename].filter(Boolean).join('/');
      const row = line(taskElement('span', '', '产物 ' + (i + 1) + ' · #' + output.node + ' · ' + path));
      if (item.output_current && output.type === 'output' && ['image','video','audio'].includes(output.kind)) {
        row.append(button('在图库查看', () => {
          checkTarget(item);
          dialog.close();
          return openImagePanel(path);
        }));
      }
      body.append(row);
      if (item.status === 'completed' && output.type === 'output' && output.kind === 'image') {
        images.add(new Option((i + 1) + ' · ' + path, i));
        // When the history service supplies its multi-image viewer, it owns these actions.
        if (Array.isArray(item.originals)) continue;
        row.append(button('归档并查看原图', async () => {
          checkTarget(item);
          const originals = await import('/static/original-storage.js');
          const record = await originals.archive(item.job_id, i);
          checkTarget(item);
          message('原图已归档');
          if ($('#shelfLightbox').open) window.MediaShelf.close();
          const src = originals.imageURL(record);
          if (window.StudioImages.view) {
            return window.StudioImages.view([{src, title:output.filename, work_id:record.work_id}]);
          }
          return window.StudioImages.open(src, output.filename);
        }));
      }
    }
    if (images.options.length) {
      body.append(images);
      const slots = control('select', '接力图像输入');
      for (const {f} of activeImageSlots()) slots.add(new Option(f.label || f.key, f.key));
      if (slots.options.length) {
        const workflow = state.wf;
        body.append(line(taskElement('span', '', '接力至 ' + workflow), slots, button('接力生成', () => {
          if (workflow !== state.wf || state.loading || state.sending || !activeImageSlots().some(s => s.f.key === slots.value)) {
            throw Error('当前工作流或输入已变化，请刷新记录');
          }
          return relay(item, 'branch', {workflow, slot:slots.value, params:collectParams(true, slots.value),
            output_index:Number(images.value)});
        }, 'primary')));
      } else body.append(taskElement('div', 'hint', '要从此阶段接力，请先在创作台选择带图像输入的工作流。'));
    }
    if (item.status === 'completed' && window.agentBridgePanels.list().some(panel => panel.id === 'intake')) {
      const box = taskElement('div', 'work-import');
      box.append(button('提取入库', () => libraries(box, item, images)));
      body.append(box);
    }
  }
  async function libraries(box, item, images) {
    const [{libraries}, {scope}] = await Promise.all([api('/api/intake/libraries'), api('/api/intake/assets/scope')]);
    checked();
    const choices = libraries.filter(lib => lib.enabled !== false && ['prompt-json','style-md'].includes(lib.type));
    if (!choices.length || !scope) throw Error('请先启用提示词库或画风库');
    const checks = choices.map(lib => {
      const input = taskElement('input');
      input.type = 'checkbox';
      const label = taskElement('label', 'row');
      label.append(input, (lib.type === 'prompt-json' ? '提示词 · ' : '画风 · ') + (lib.name || lib.id));
      return {input, label, id:lib.id};
    });
    box.replaceChildren(...checks.map(c => c.label));
    const mode = control('select', 'LoRA 提取方式');
    if (Object.keys(item.loraDrafts || {}).length) {
      mode.add(new Option('按本次执行提取', 'execution'));
      mode.add(new Option('另存可编辑配方', 'editable'));
      const hint = taskElement('div', 'hint');
      mode.onchange = () => {
        hint.textContent = mode.value === 'editable'
          ? '保留可核对的 LoRA 分组顺序、整组和逐行开关、双权重与版本。无法核对的组仅保存执行值，入库后会列出。提示词和参数沿用本次执行。'
          : '按生成时生效的开关保存。整组停用时，组内各行均保存为停用。';
      };
      mode.onchange();
      box.append(line('LoRA 提取方式', mode), hint);
    }
    const include = taskElement('input');
    include.type = 'checkbox';
    if (images.options.length) {
      const label = taskElement('label', 'row');
      label.append(include, '附所选图片预览');
      box.append(label);
    }
    box.append(button('确认入库', async () => {
      const targets = checks.filter(c => c.input.checked).map(c => c.id);
      if (!targets.length) throw Error('请勾选目标库');
      const data = {action:'extract', job_id:item.job_id, scope, targets, confirm:true};
      if (mode.value === 'editable') data.group_mode = 'editable';
      if (include.checked) {
        checkTarget(item);
        data.output_index = Number(images.value);
      }
      const result = await works(data);
      checked();
      if (!result?.resource_id || !result.version || result.scope !== scope) throw Error('入库回执不完整，请刷新核对');
      const preview = include.checked && !result.preview_ready ? ' · 预览暂不可用' : '';
      box.textContent = (result.duplicate ? '库中已有' : '已入库') + ' · ' + result.resource_id + ' · ' + result.version + preview;
      for (const warning of result.warnings || []) box.append(taskElement('div', 'work-warning', warning));
      message('');
    }));
    message('');
  }

  function pending() {
    return JSON.parse(window.localStorage.getItem(key));
  }
  function clearPending(request) {
    if (pending()?.operation_id === request.operation_id) window.localStorage.removeItem(key);
    receipt.replaceChildren();
  }
  function showPending(request, missing = false) {
    receipt.replaceChildren('接力待核对 · ' + request.operation_id, button('核对接管', () => lookup(request)));
    if (missing) receipt.append(button('续接已上传阶段', async () => {
      checkTarget(request);
      if (!confirm('仅在原图片已有上传回执时，继续接管这次接力？')) return message('已取消续接');
      const {operation_id, target} = request;
      const result = await post('/api/studio/relay', {action:'resume', operation_id, target, confirm:true});
      return accept(request, result);
    }), button('结束核对', () => {
      if (confirm('后台尚未查到本次接力。若仍在处理，再次提交可能重复。确认结束核对？')) clearPending(request);
      message('');
    }));
  }
  function accept(request, result) {
    checked();
    if (!result?.batch_id || result.operation_id !== request.operation_id || result.target !== request.target ||
        result.items?.length !== 1 || !result.items[0].job_id || !Object.hasOwn(labels, result.items[0].status)) {
      throw Error('接力回执与原请求不一致，请核对');
    }
    clearPending(request);
    window.MimiJobs.restore().catch(error => toast('批次刷新失败 · ' + error.message));
    return detail(result.items[0].job_id);
  }
  async function lookup(request) {
    try {
      const batch = await api('/api/batches?operation_id=' + encodeURIComponent(request.operation_id), {cache:'no-store'});
      return accept(request, batch);
    } catch (error) {
      showPending(request, error.code === 'batch_not_found');
      throw error;
    }
  }
  async function relay(item, action, options) {
    checkTarget(item);
    const existing = pending();
    if (existing) {
      showPending(existing);
      throw Error('请先核对上一次接力');
    }
    let description = '仅重试此失败阶段';
    if (action === 'branch') description = '产物 ' + (options.output_index + 1) + ' → ' + options.workflow + ' · ' + options.slot;
    if (action === 'reseed') description = (options.seed_field || '新种子') + ' → ' + options.seed;
    if (!confirm([actions[action] + ' · ' + item.target, description, '确认提交给后台？'].join('\n'))) return message('已取消提交');
    if (action === 'branch') {
      const saved = await window.MimiDraft.save();
      if (!saved?.draft_id || !Number.isSafeInteger(saved.revision) || saved.revision < 1 || state.wf !== options.workflow) {
        throw Error('接力草稿未确认，请刷新核对');
      }
      options.draft_id = saved.draft_id;
      options.revision = saved.revision;
      if (window.MimiDraft.hasSources?.()) options.bind_sources = true;
    }
    checkTarget(item);
    const request = {operation_id:crypto.randomUUID(), target:item.target};
    if (pending()) throw Error('接力待核对，请重新打开作品历史');
    window.localStorage.setItem(key, JSON.stringify(request));
    showPending(request);
    try {
      const result = await post('/api/studio/relay', {action, job_id:item.job_id, ...options, ...request, confirm:true});
      return accept(request, result);
    } catch (error) {
      if (error.code === 'upload_unknown') throw error;
      if ([400,401,403,404,409,413,422,429].includes(error.status)) {
        clearPending(request);
        throw error;
      }
      // The POST may already have committed. Only a read can resolve an uncertain reply.
      return lookup(request);
    }
  }

  function open(load) {
    if (!admin() || dialog.open) return;
    if (!dialog.isConnected) document.body.append(dialog);
    dialog.showModal();
    receipt.replaceChildren();
    try {
      const request = pending();
      if (request) showPending(request);
    } catch (error) {
      receipt.textContent = '无法读取待核对操作 · ' + error.message;
    }
    return load();
  }
  window.MimiWorks = {
    related(identity) {
      if (!admin()) return;
      const shelf = $('#shelfLightbox');
      if (shelf?.open) shelf.close();
      return open(() => list({...identity, action:'related'}));
    },
    attach(box, {scope, relative}) {
      if (admin()) box.append(taskButton('作品历史与接力', '', () => open(() => list({output:{scope, relative}}))));
    }
  };
  const history = taskButton('作品历史', '', () => open(() => list()));
  history.setAttribute('aria-haspopup', 'dialog');
  $('#refreshQueue').after(history);
  function syncAdmin() {
    history.hidden = !admin();
    if (history.hidden && dialog.open) dialog.close();
  }
  // panel.js updates local identity before rebuilding the panel list.
  new MutationObserver(syncAdmin).observe($('#mobilePanels'), {childList:true});
  window.addEventListener('mimi:taskstatus', syncAdmin);
  syncAdmin();
  // jobs.js creates rows in the target's ontoggle. Attach after it runs, on the shared drawer/page node.
  $('#tab-queue').addEventListener('toggle', event => {
    const section = event.target;
    if (!section.open || !section.matches('.batch-row > details') || !admin()) return;
    section.addEventListener('toggle', () => {
      for (const row of section.querySelectorAll('.batch-item')) {
        const id = row.querySelector('code')?.textContent;
        if (id && !row.querySelector('.work-open')) {
          row.append(taskButton('生成记录', 'work-open', () => open(() => detail(id))));
        }
      }
    }, {once:true});
  }, true);
})();
