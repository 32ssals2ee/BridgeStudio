/* intake 前端 · 画风、去重、编辑与提示词 */
'use strict';

/* ---------------- 画风 ---------------- */

var notes = IS_STANDALONE ? null : window.BridgeAnnotations;
var words = item => [item?.positive,item?.negative].filter(Boolean).join(String.fromCharCode(10));
function assetTools(item) {
  if (!notes || !item.scope) return;
  return {type:'asset',id:notes.key(item.scope,item.id),title:'资源 #'+item.id,
    onJump:()=>showAsset(item.id,false,item.scope),getText:async()=>{
      const data = item.variants ? item : await api('/api/intake/assets?'+new URLSearchParams({id:item.id,scope:item.scope}));
      return [...new Set([words(data.prompt),words(data.style)].filter(Boolean))].join(String.fromCharCode(10));
    }};
}
async function jumpToNote() {
  const dest=notes?.target();
  if (!dest) return;
  const [library,key] = dest.parts;
  try {
    if (dest.type==='asset' && /^[1-9][0-9]*$/.test(key)) {
      selectTab('assets'); return await showAsset(Number(key),false,library);
    }
    if (!['prompt','intake-style'].includes(dest.type)) return;
    const item=await api('/api/intake/locate?'+new URLSearchParams({type:dest.type,library,key}));
    if (dest.type==='prompt') {
      ++promptsSeq; promptsLoaded=true; promptLibSelect.value=library;
      selectTab('prompts'); renderPrompts([item]);
      setStatus(promptsStatus,'已按标记定位 · 刷新返回列表','ok');
    } else {
      ++stylesSeq;
      setStyleMode('normal', [item]);
      selectTab('styles');
      setStatus(stylesStatus,'已按标记定位 · 刷新返回列表','ok');
    }
  } catch (e) { toast(errText(e),'err'); }
}

function workflowStyleButton(item) {
  const send = el('button', 'btn', '发送到工作流总控');
  send.type = 'button';
  send.onclick = async () => {
    if (send.disabled) return;
    send.disabled = true;
    try {
      const deliver = window.parent.beginWorkflowStyle?.(document);
      if (!deliver) throw Error('请在工作台中打开画风档案库');
      const keys = item.scope ? ['id','scope','resource_id','version'] :
        ['title','archive_status','archive_version','groups','inactive','all_loras'];
      if (!item.scope && item.archive_version) {
        await RecipeDraft.verifyArchive(item);
        if (item.archive_status === 'complete') keys.push('archive_groups');
      }
      const archive = Object.fromEntries(keys.filter(key => Object.hasOwn(item,key)).map(key => [key,item[key]]));
      const modelVersion = item.model_version || item.style?.model_version;
      if (modelVersion) archive.model_version = modelVersion;
      deliver({archive});
    } catch (error) { toast(errText(error), 'err'); }
    finally { send.disabled = false; }
  };
  return send;
}
function appendTestButton(actions, payload) {
  if (IS_STANDALONE || !window.parent?.TestCenter) return;
  actions.appendChild(promptAction('去测试中心', async () => {
    try {
      if (!await window.parent.TestCenter.open(payload)) toast('请在本机工作台启用测试中心', 'err');
    }
    catch (error) { toast(errText(error), 'err'); }
  }));
}
function indexedStyleCard(item) {
  const card = el('article', 'style-card');
  const main = el('div', 'style-main');
  const title = el('div', 'style-head');
  title.append(el('h2', 'style-title', item.slug || item.caption || '画风 #' + item.id),
    el('span', 'badge', '统一资源 · #' + item.id));
  const actions = el('div', 'style-actions');
  const view = el('button', 'btn', '查看画风');
  view.type = 'button';
  view.onclick = () => showAsset(item.id, false, item.scope);
  actions.append(view);
  appendTestButton(actions, {styleAsset:item.id, scope:item.scope});
  if (window.parent !== window) actions.append(workflowStyleButton(item));
  if (item.preview_ready) {
    const thumb = el('div', 'style-thumb');
    thumb.append(mini(item.id, item.scope));
    main.append(thumb);
  }
  main.append(title, el('div', 'style-meta', item.caption), actions);
  card.append(main);
  return card;
}
function styleCard(item) {
  if (item.scope) return indexedStyleCard(item);
  const embedded = MODE === 'embedded';
  const original = item;
  item = LOGIC.archiveStyle(item);
  var card = el('details', 'style-card');
  var summary = el('summary', '');

  var thumb = el('div', 'style-thumb');
  var thumbUrl = item && item.thumb_url ? String(item.thumb_url) : '';
  if (thumbUrl) {
    var img = document.createElement('img');
    img.alt = (item && (item.title || item.file)) || '画风样图';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = withToken(thumbUrl);
    img.addEventListener('error', function () {
      if (img.parentNode) img.parentNode.removeChild(img);
      thumb.appendChild(el('span', 'thumb-fallback', '缩略图加载失败'));
    });
    thumb.appendChild(img);
  } else {
    thumb.appendChild(el('span', 'thumb-fallback', '无样图'));
  }
  summary.appendChild(thumb);

  var main = el('div', 'style-main');
  var head = el('div', 'style-head');
  head.appendChild(el('h2', 'style-title', item && (item.title || item.file) ? (item.title || item.file) : '未命名画风'));
  if (item && item.library_name) head.appendChild(el('span', 'badge', String(item.library_name)));
  if (item && item.pinned) head.appendChild(el('span', 'badge pin', '置顶'));
  summary.appendChild(head);

  var metaRow = el('div', 'style-meta');
  metaRow.appendChild(el('span', 'meta-key', '底模'));
  metaRow.appendChild(el('span', 'meta-val', item && item.model ? item.model : '未标注'));
  summary.appendChild(metaRow);
  summary.appendChild(el('span', 'style-toggle', '分组与操作'));
  card.appendChild(summary);

  if (item && item.trigger) {
    var triggerRow = el('div', 'style-meta');
    triggerRow.appendChild(el('span', 'meta-key', '触发词'));
    triggerRow.appendChild(el('span', 'meta-val', String(item.trigger)));
    main.appendChild(triggerRow);
  }
  if (item && item.note) {
    var noteRow = el('div', 'style-meta');
    noteRow.appendChild(el('span', 'meta-key', '备注'));
    noteRow.appendChild(el('span', 'meta-val', String(item.note)));
    main.appendChild(noteRow);
  }

  var groups = item && Array.isArray(item.groups) ? item.groups : [];
  const choices = LOGIC.stageChoices(item);
  const separate = choices.length > 1;
  const tagsOnly = !item?.positive && !item?.negative && groups.length && groups.every(g => ['moss', 'k2'].includes(g.stage));
  if (!groups.length) main.appendChild(el('div', 'empty-inline', '没有可复制的 LoRA 组。'));
  groups.forEach(function (group, index) {
    var box = el('div', 'group');
    var groupHead = el('div', 'group-head');
    const stage = group.stage && group.stage !== 'unknown' ? stageLabel(group.stage) : '阶段待确认';
    groupHead.appendChild(el('span', 'group-stage', stage + (group.active === false ? ' · 整组停用' : '')));
    var groupActions = el('div', 'group-actions');
    groupActions.appendChild(copyButton('复制 LoRA 串', group && group.loras_text, 'LoRA 串', 'btn tiny'));
    groupActions.appendChild(copyButton('复制行列表', group && group.loras_rows, '行列表', 'btn tiny'));
    if (!IS_STANDALONE && groups.length > 1) {
      const label = separate ? group.stage.toUpperCase() : '第 ' + (index + 1) + ' 组';
      const choice = separate ? choices[index] : LOGIC.stageChoice(item,index);
      if (separate) {
        const save = el('button', 'btn tiny', '生成 ' + label + ' 配方');
        save.type = 'button';
        save.addEventListener('click', () => styleToRecipe({title:choice.title, all_loras:group.loras, groups:[group]}, save));
        groupActions.appendChild(save);
      }
      const use = el('button', 'btn tiny', '载入 ' + label);
      use.type = 'button';
      use.addEventListener('click', () => styleToGen(choice, use));
      groupActions.appendChild(use);
    }
    groupHead.appendChild(groupActions);
    box.appendChild(groupHead);
    if (group && group.loras_text) box.appendChild(el('div', 'group-preview', group.loras_text));
    main.appendChild(box);
  });

  var actions = el('div', 'style-actions');
  const archive = window.RecipeDraft?.archiveRef?.(item);
  if (archive && !IS_STANDALONE && window.parent?.MimiWorks?.related) {
    actions.appendChild(promptAction('查看关联原图',()=>window.parent.MimiWorks.related({recipe:archive})));
  }
  if (!tagsOnly) {
    if (item.positive || item.negative) appendTestButton(actions, {positive:item.positive, negative:item.negative});
    actions.appendChild(studioButton(item && item.positive, item && item.negative,window.RecipeDraft?.archiveRecipe?.(item)));
    actions.appendChild(copyButton('复制提示词', item && item.positive, '提示词', 'btn'));
    actions.appendChild(pushNodeButton({
      title: item && (item.title || item.file),
      positive: item && item.positive,
      negative: item && item.negative,
      lora_rows: groups[0] && groups[0].loras_text
    }, 'btn'));
  }
  var pinBtn = el('button', 'btn' + (item && item.pinned ? '' : ' ghost'), item && item.pinned ? '取消置顶' : '置顶');
  pinBtn.type = 'button';
  pinBtn.addEventListener('click', function () {
    pinStyle(item, pinBtn);
  });
  actions.appendChild(pinBtn);

  var editBtn = el('button', 'btn', '编辑');
  editBtn.type = 'button';
  editBtn.addEventListener('click', function () { openEdit(item); });
  actions.appendChild(editBtn);

  var exportBtn = el('button', 'btn', '导出 md');
  exportBtn.type = 'button';
  exportBtn.addEventListener('click', function () { exportStyleMd(item); });
  actions.appendChild(exportBtn);

  if (!separate || !IS_STANDALONE) {
    var genBtn = el('button', 'btn' + (IS_STANDALONE ? ' ghost' : ''), separate ? '载入两组' : '用于生图');
    genBtn.type = 'button';
    genBtn.addEventListener('click', function () { styleToGen(item, genBtn); });
    actions.appendChild(genBtn);
  }

  if (!IS_STANDALONE && !separate) {
    var recipeBtn = el('button', 'btn', '生成配方');
    recipeBtn.type = 'button';
    recipeBtn.title = '把这条画风档案存为当前默认工作流的工作流配方（参数快照）';
    recipeBtn.addEventListener('click', function () {
      const source = tagsOnly ? {title:item.title || item.file, all_loras:groups[0].loras, groups} : item;
      return styleToRecipe(source, recipeBtn);
    });
    actions.appendChild(recipeBtn);
  }
  if (embedded) actions.append(workflowStyleButton(original));
  if (item?.library_id && item.file) notes?.mount(actions,{type:'intake-style',
    id:notes.key(item.library_id,item.file),title:item.title||item.file,getText:()=>words(item)});
  main.appendChild(actions);

  card.appendChild(main);
  return card;
}

function renderStyles(items) {
  clear(styleList);
  stylesEmpty.hidden = items.length > 0;
  var fragment = document.createDocumentFragment();
  items.forEach(function (item) {
    fragment.appendChild(styleCard(item));
  });
  styleList.appendChild(fragment);
}

async function pinStyle(item, button) {
  if (!item || !item.file) return;
  button.disabled = true;
  var next = !item.pinned;
  try {
    await api('/api/intake/pin', { method: 'POST', body: { file: item.file, pinned: next } });
    toast(next ? '已置顶' : '已取消置顶', 'ok');
    await loadStyles();
  } catch (error) {
    toast('置顶失败：' + errText(error), 'err');
    button.disabled = false;
  }
}

async function styleToRecipe(item, button) {
  if (!item) return;
  if (item.groups?.some(group => group.active === false)) {
    return toast('单栈配方无法保留整组停用状态，请在工作台载入档案。','warn');
  }
  if (item.archive_status === 'complete' && item.groups.length === 1) {
    item = {...item, all_loras:item.groups[0].loras};
  }
  button.disabled = true;
  try {
    var loras = (item.all_loras || []).map(function (row) {
      return {
        name: row && row.name,
        model_weight: row && row.model_weight,
        clip_weight: row && row.clip_weight,
        active: !(row && row.active === false)
      };
    });
    var data = await api('/api/style/from_archive', {
      method: 'POST',
      body: {
        title: item.title || item.file || '画风档案',
        file: item.file || '',
        positive: item.positive || '',
        negative: item.negative || '',
        sampler: item.sampler || {},
        loras: loras
      }
    });
    var params = data && Array.isArray(data.params) && data.params.length ? ' · 参数 ' + data.params.join('/') : '';
    toast('已生成工作流配方「' + (data && data.name || '') + '」→ ' + (data && data.workflow || '') +
      '（LoRA ' + (data && data.lora_count || 0) + '）' + params, 'ok');
  } catch (error) {
    toast('生成配方失败：' + errText(error), 'err');
  } finally {
    button.disabled = false;
  }
}

async function loadStyles() {
  if (styleMode === 'browse') return RecipeBrowser.reload();
  var seq = ++stylesSeq;
  setStatus(stylesStatus, '加载画风…', 'busy');
  var query = styleSearch.value.trim();
  var url = '/api/intake/styles?limit=200' + (query ? '&q=' + encodeURIComponent(query) : '');
  try {
    const indexed = '/api/intake/assets?' + new URLSearchParams({kind:'style', limit:200, q:query});
    const [legacy, assets] = await Promise.allSettled([api(url), IS_STANDALONE ? null : api(indexed)]);
    if (seq !== stylesSeq) return;
    if (legacy.status === 'rejected' && !assets.value?.items?.length) throw legacy.reason;
    const data = legacy.value;
    var items = [...(assets.value?.items || []), ...(data?.items || [])];
    stylesItems = items;
    stylesLoaded = true;
    if (styleMode !== 'normal') return;
    renderStyles(items);
    if (assets.status === 'rejected') {
      setStatus(stylesStatus, '统一资源读取失败 · ' + errText(assets.reason), 'warn');
    } else if (!items.length && data && data.hint === 'vault_not_found') {
      setStatus(stylesStatus, '未找到 vault：先配置图库目录。', 'warn');
    } else {
      setStatus(stylesStatus, items.length ? '共 ' + items.length + ' 个画风档案' : '没有匹配的画风档案', items.length ? 'ok' : 'warn');
    }
  } catch (error) {
    if (seq !== stylesSeq) return;
    stylesLoaded = false;
    stylesItems = [];
    if (styleMode !== 'normal') return;
    clear(styleList);
    stylesEmpty.hidden = false;
    setStatus(stylesStatus, '画风加载失败：' + errText(error), 'err');
  }
}

/* ---------------- 画风去重：按 LoRA 名字集合分组，组内翻页 ---------------- */

function dedupeThumb(item) {
  var thumb = el('div', 'style-thumb dedupe-thumb');
  var url = item && item.thumb_url ? String(item.thumb_url) : '';
  if (url) {
    var img = document.createElement('img');
    img.alt = (item && (item.title || item.file)) ? String(item.title || item.file) : '画风样图';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = withToken(url);
    img.addEventListener('error', function () {
      if (img.parentNode) img.parentNode.removeChild(img);
      thumb.appendChild(el('span', 'thumb-fallback', '缩略图加载失败'));
    });
    thumb.appendChild(img);
  } else {
    thumb.appendChild(el('span', 'thumb-fallback', '无样图'));
  }
  return thumb;
}

function dedupeBlock(label, text, toastLabel) {
  var box = el('div', 'dedupe-block');
  var head = el('div', 'dedupe-block-head');
  head.appendChild(el('span', 'dedupe-label', label));
  head.appendChild(copyButton('复制', text, toastLabel, 'btn tiny'));
  box.appendChild(head);
  box.appendChild(el('pre', 'dedupe-pre', text ? String(text) : '（空）'));
  return box;
}

function dedupeStep(index, delta) {
  var group = dedupeState.groups[index];
  var total = group && Array.isArray(group.items) ? group.items.length : 0;
  if (!total) return;
  var current = dedupeState.pages[index] || 0;
  var next = Math.max(0, Math.min(total - 1, current + delta));
  if (next === current) return;
  dedupeState.pages[index] = next;
  renderDedupe();
}

function dedupeCard(group, index) {
  var items = group && Array.isArray(group.items) ? group.items : [];
  var pos = Math.min(dedupeState.pages[index] || 0, Math.max(0, items.length - 1));
  var item = items[pos] || {};

  var card = el('article', 'dedupe-card');
  card.setAttribute('data-dedupe', 'group');

  var head = el('div', 'dedupe-head');
  var count = el('span', 'dedupe-count', '重复 ' + items.length + ' 条');
  count.setAttribute('data-dedupe', 'count');
  head.appendChild(count);
  if (group && group.signature) {
    head.appendChild(el('span', 'pill dedupe-sig', String(group.signature).slice(0, 10)));
  }
  if (group && group.cross_library) {
    head.appendChild(el('span', 'pill dedupe-sig', '跨库重复'));
  }
  card.appendChild(head);

  var body = el('div', 'dedupe-body');
  body.appendChild(dedupeThumb(item));

  var main = el('div', 'dedupe-main');
  // 卡头固定写「重复 N 条」，翻页后靠这一行认人：标题 + 文件名（小字）。
  var nameRow = el('div', 'dedupe-meta');
  nameRow.appendChild(el('span', 'meta-key', '当前'));
  var nameVal = el('span', 'meta-val');
  var nameTitle = el('span', 'dedupe-title', item.title ? String(item.title) : '未命名画风');
  nameTitle.setAttribute('data-dedupe', 'title');
  var nameFile = el('span', 'dedupe-file', item.file ? String(item.file) : '');
  nameFile.setAttribute('data-dedupe', 'file');
  nameVal.appendChild(nameTitle);
  nameVal.appendChild(nameFile);
  nameRow.appendChild(nameVal);
  main.appendChild(nameRow);

  var modelRow = el('div', 'dedupe-meta');
  modelRow.appendChild(el('span', 'meta-key', '底模'));
  modelRow.appendChild(el('span', 'meta-val', item.model ? String(item.model) : '未标注'));
  main.appendChild(modelRow);

  var libRow = el('div', 'dedupe-meta');
  libRow.appendChild(el('span', 'meta-key', '所在库'));
  libRow.appendChild(el('span', 'meta-val', item.library_name ? String(item.library_name) : '未标注'));
  main.appendChild(libRow);

  var posRow = el('div', 'dedupe-meta');
  posRow.appendChild(el('span', 'meta-key', '进度'));
  var posText = el('span', 'meta-val dedupe-pos', '第 ' + (items.length ? pos + 1 : 0) + '/' + items.length + ' 条');
  posText.setAttribute('data-dedupe', 'pos');
  posRow.appendChild(posText);
  main.appendChild(posRow);

  main.appendChild(dedupeBlock('LoRA 串', item.loras_text, 'LoRA 串'));
  main.appendChild(dedupeBlock('权重行', item.loras_rows, '行列表'));
  for (const [label, text] of LOGIC.promptFields(item)) {
    if (text) main.appendChild(dedupeBlock(label, text, label));
  }
  body.appendChild(main);
  card.appendChild(body);

  var foot = el('div', 'dedupe-foot');
  var prev = el('button', 'btn tiny dedupe-prev', '‹ 上一条');
  prev.type = 'button';
  prev.setAttribute('data-dedupe', 'prev');
  if (index === 0) prev.id = 'dedupe-prev';
  prev.disabled = pos <= 0;
  prev.addEventListener('click', function () { dedupeStep(index, -1); });

  var next = el('button', 'btn tiny dedupe-next', '下一条 ›');
  next.type = 'button';
  next.setAttribute('data-dedupe', 'next');
  if (index === 0) next.id = 'dedupe-next';
  next.disabled = pos >= items.length - 1;
  next.addEventListener('click', function () { dedupeStep(index, 1); });

  foot.appendChild(prev);
  foot.appendChild(next);
  card.appendChild(foot);
  return card;
}

function renderDedupe() {
  clear(dedupeList);
  var groups = dedupeState.groups;
  if (!groups.length) {
    dedupeList.appendChild(el('div', 'empty-inline', '没有重复画风。'));
    return;
  }
  var fragment = document.createDocumentFragment();
  groups.forEach(function (group, index) {
    fragment.appendChild(dedupeCard(group, index));
  });
  dedupeList.appendChild(fragment);
}

async function loadDedupe() {
  var seq = ++dedupeState.seq;
  setStatus(stylesStatus, '扫描重复画风…', 'busy');
  try {
    var data = await api('/api/intake/dedupe', { method: 'POST', body: {} });
    if (seq !== dedupeState.seq) return;
    var groups = data && Array.isArray(data.groups) ? data.groups : [];
    dedupeState.groups = groups;
    dedupeState.pages = groups.map(function () { return 0; });
    dedupeState.stats = data || {};
    dedupeState.loaded = true;
    renderDedupe();
    if (styleMode !== 'dedupe') return;
    var total = Number(data && data.total) || 0;
    var skipped = Number(data && data.skipped) || 0;
    var dupItems = Number(data && data.dup_items) || 0;
    if (dedupeCount) {
      dedupeCount.textContent = '重复 ' + dupItems + ' 条 · ' + groups.length + ' 组';
      dedupeCount.hidden = false;
    }
    if (data && data.hint === 'vault_not_found') {
      setStatus(stylesStatus, '未找到 vault：先配置图库目录。', 'warn');
    } else if (!groups.length) {
      setStatus(stylesStatus, '没有重复画风（扫描 ' + total + ' 条，' + skipped + ' 条无 LoRA）。', 'ok');
    } else {
      setStatus(
        stylesStatus,
        groups.length + ' 组重复，共 ' + dupItems + ' 条（扫描 ' + total + ' 条，' + skipped + ' 条无 LoRA 跳过）',
        'ok'
      );
    }
  } catch (error) {
    if (seq !== dedupeState.seq || styleMode !== 'dedupe') return;
    dedupeState.loaded = false;
    dedupeState.groups = [];
    dedupeState.pages = [];
    dedupeState.stats = {};
    if (dedupeCount) dedupeCount.hidden = true;
    clear(dedupeList);
    dedupeList.appendChild(el('div', 'empty-inline', '去重扫描失败：' + errText(error)));
    setStatus(stylesStatus, '去重扫描失败：' + errText(error), 'err');
  }
}

function setStyleMode(mode, located) {
  if (styleMode === 'browse') RecipeBrowser.leave();
  if (located) {
    stylesLoaded = true;
    stylesItems = located;
  }
  styleMode = mode;
  var dedupe = styleMode === 'dedupe';
  styleList.hidden = mode !== 'normal';
  dedupeList.hidden = !dedupe;
  if (mode !== 'normal') stylesEmpty.hidden = true;
  if (dedupeCount) dedupeCount.hidden = !dedupe;
  if (styleDedupeBtn) {
    styleDedupeBtn.classList.toggle('active', dedupe);
    styleDedupeBtn.classList.toggle('ghost', !dedupe);
    styleDedupeBtn.setAttribute('aria-pressed', dedupe ? 'true' : 'false');
  }
  if (styleNormalBtn) {
    styleNormalBtn.classList.toggle('ghost', mode !== 'normal');
    styleNormalBtn.setAttribute('aria-pressed', String(mode === 'normal'));
  }
  if (mode === 'browse') return;
  if (dedupe) {
    // 每次点「去重」都强制重扫：库可能在别处改过，缓存失效时也要能手动刷新。
    loadDedupe();
    return;
  }
  if (stylesLoaded) {
    renderStyles(stylesItems);
    setStatus(
      stylesStatus,
      stylesItems.length ? '共 ' + stylesItems.length + ' 个画风档案' : '没有匹配的画风档案',
      stylesItems.length ? 'ok' : 'warn'
    );
  } else {
    loadStyles();
  }
}

/* ---------------- 编辑画风（标题 / 触发词 / 置顶 / 备注） ---------------- */

function openEdit(item) {
  if (!item || !item.file) {
    toast('这条画风没有文件名', 'warn');
    return;
  }
  editState.item = item;
  editFile.textContent = String(item.file);
  editTitle.value = item.title ? String(item.title) : '';
  editTrigger.value = item.trigger ? String(item.trigger) : '';
  editPinned.checked = !!item.pinned;
  editNote.value = item.note ? String(item.note) : '';
  setStatus(editStatus, '', '');
  editModal.hidden = false;
  try { editTitle.focus(); editTitle.select(); } catch (error) { /* 老浏览器没有 select */ }
}

function closeEdit() {
  editModal.hidden = true;
  editState.item = null;
}

async function saveEdit() {
  var item = editState.item;
  if (!item) {
    closeEdit();
    return;
  }
  var patch = {
    title: editTitle.value.trim(),
    trigger: editTrigger.value.trim(),
    pinned: editPinned.checked,
    note: editNote.value.trim()
  };
  editSave.disabled = true;
  setStatus(editStatus, '保存中…', 'busy');
  try {
    var data = await api('/api/intake/edit', { method: 'POST', body: { file: item.file, patch: patch } });
    var changed = data && Array.isArray(data.changed) ? data.changed : [];
    toast('已保存' + (changed.length ? '：' + changed.join(' / ') : '（无变化）'), 'ok');
    closeEdit();
    invalidateLibraries();
    await loadStyles();
  } catch (error) {
    setStatus(editStatus, '保存失败：' + errText(error), 'err');
  } finally {
    editSave.disabled = false;
  }
}

/* ---------------- 提示词 ---------------- */

const promptStar = byId('prompt-star'), promptMore = byId('prompt-more');
const promptFlow = byId('prompt-workflow'), promptEditor = byId('prompt-editor');
const promptApi = (name, body) => api('/api/intake/prompts/' + name, {method:'POST', body});
const favoritesOnly = () => promptStar.getAttribute('aria-pressed') === 'true';
let promptOffset = 0, rerunning = false;

function promptAction(label, run, cls='btn') {
  const button = el('button', cls, label);
  button.type = 'button';
  button.onclick = run;
  return button;
}

async function exampleData(file) {
  if (file.size > MAX_BYTES) throw Error('例图最大 8 MiB');
  return arrayBufferToBase64(await file.arrayBuffer());
}

function exampleButton(entry, scope) {
  const input = el('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp';
  const button = promptAction('', () => input.click(), 'prompt-cover');
  function paint() {
    button.title = entry.image_url ? '更换例图' : '添加例图';
    button.setAttribute('aria-label', button.title);
    button.replaceChildren(el('span','',entry.image_url ? '更换例图' : '＋ 添加例图'));
    if (!entry.image_url) return;
    const img = el('img');
    img.alt = '例图'; img.loading = 'lazy';
    img.src = withToken(entry.image_url);
    img.onerror = () => { img.remove(); button.textContent = '例图不可用 · 重新添加'; };
    button.prepend(img);
  }
  input.onchange = async () => {
    if (!input.files.length || button.disabled) return;
    button.disabled = true;
    try {
      const image_b64 = await exampleData(input.files[0]);
      const saved = await promptApi('example', {type:entry.type, key:entry.key, scope, image_b64});
      invalidateLibraries();
      entry.image_url = 'data:image/webp;base64,' + saved.preview;
      paint();
    } catch (error) { toast(errText(error),'err'); }
    finally { input.value=''; button.disabled=false; }
  };
  paint();
  return button;
}

function promptDetail(entry, scope) {
  const reader = byId('prompt-reader'), content = byId('prompt-detail');
  const actions = el('div','row');
  content.replaceChildren(el('pre','',entry.p));
  if (entry.image_url) {
    const image = el('img'); image.src=withToken(entry.image_url); image.alt='例图'; content.prepend(image);
  }
  actions.append(copyButton('复制正向',entry.p,'正向提示词','btn primary'));
  if (entry.n) {
    content.append(el('strong','','反向提示词'), el('pre','',entry.n));
    actions.append(copyButton('复制反向',entry.n,'反向提示词'));
  }
  actions.append(studioButton(entry.p, entry.n), pushNodeButton({title:entry.label,positive:entry.p,negative:entry.n}));
  if (entry.type === 'asset' && scope) actions.append(promptAction('查看关联资源', () => {
    reader.close();
    showAsset(entry.id, false, scope);
  }));
  content.append(actions);
  byId('prompt-reader-status').textContent = '';
  reader.showModal();
}

const pendingRerun = 'bridge.intake.rerun.pending';
const lostReceipt = '提交回执未确认，请先到任务中心核对，避免重复排队。';
async function rerunPrompt(entry, button) {
  if (rerunning) return;
  if (!promptFlow.value) return toast('请先选择重跑工作流','err');
  try {
    if (sessionStorage.getItem(pendingRerun) && !confirm(lostReceipt + '\n已核对并确认再次提交？')) return;
    sessionStorage.setItem(pendingRerun, '1');
  } catch (error) {
    if (!confirm('浏览器无法保存重跑状态，请核对任务中心后确认提交。')) return;
  }
  rerunning = button.disabled = true;
  button.textContent = '提交中…';
  let acknowledged = false;
  try {
    const data = await promptApi('rerun', {workflow:promptFlow.value,p:entry.p,n:entry.n,confirm:true});
    if (!data?.prompt_id) throw Error(lostReceipt);
    acknowledged = true;
    setStatus(promptsStatus, '已排队 · ' + data.prompt_id,'ok');
  } catch (error) {
    acknowledged = error.status >= 400 && error.status < 500 && error.code !== 'receipt_unknown';
    setStatus(promptsStatus, acknowledged ? errText(error) : lostReceipt, 'err');
  } finally {
    rerunning = button.disabled = false;
    button.textContent = '一键重跑';
    if (acknowledged) {
      try { sessionStorage.removeItem(pendingRerun); }
      catch (error) { toast('浏览器无法清除重跑标记，请以任务中心为准。', 'err'); }
    }
  }
}

function promptRow(entry, scope) {
  const row = el('article', 'prompt-row');
  const text = promptAction(entry.p, () => promptDetail(entry, scope), 'prompt-summary');
  text.title = '查看完整提示词';
  const actions = el('div','prompt-actions');
  actions.append(copyButton('复制提示词',entry.p,'提示词','btn primary'));
  appendTestButton(actions, {positive:entry.p, negative:entry.n});
  const tools = el('div','prompt-tools');
  if (!IS_STANDALONE && entry.key) {
    row.append(exampleButton(entry, scope));
    const opts = {type:entry.type,id:entry.key,title:entry.label,getText:()=>words({positive:entry.p,negative:entry.n})};
    if (entry.type === 'extractor') {
      opts.getFavorite = () => true;
      opts.onFavorite = async on => {
        const [library_id,entry_id] = JSON.parse(entry.key);
        const data = await api('/api/extractor/v1/favorite', {method:'POST',body:{library_id,entry_id,on}});
        return data.favorite;
      };
    }
    notes?.mount(tools,opts);
    actions.append(promptAction('一键重跑', e => {
      if (e.detail < 2) rerunPrompt(entry,e.currentTarget);
    }));
  } else {
    if (entry.image_url) {
      const img=el('img','prompt-static'); img.src=withToken(entry.image_url); img.alt='例图'; row.append(img);
    }
    actions.append(studioButton(entry.p,entry.n));
  }
  row.append(el('small','',entry.label || '#' + entry.i),text,tools,actions);
  return row;
}

function renderPrompts(items, scope, append=false) {
  if (!append) clear(promptList);
  for (const entry of items) {
    // Legacy JSON stores a name in n. Only catalog cards have a negative prompt.
    const card = entry.type ? entry : {...entry, label:entry.n, n:''};
    promptList.append(promptRow(card,scope));
  }
  promptsEmpty.hidden = promptList.childElementCount > 0;
}

function selectPromptLibrary(id) {
  promptSearch.value = '';
  promptLibSelect.value = promptLibSelect.dataset.manual = id;
  promptStar.setAttribute('aria-pressed','false');
  promptStar.textContent = '☆ 收藏';
  promptsLoaded = false;
}

async function loadPrompts({append=false, random=false}={}) {
  const seq = ++promptsSeq;
  promptMore.hidden = true;
  setStatus(promptsStatus, '加载提示词…', 'busy');
  const request = {q:promptSearch.value.trim(),lib:promptLibSelect.value,offset:append ? promptOffset : 0,limit:24};
  try {
    const data = IS_STANDALONE ? await api('/api/intake/prompts?' + new URLSearchParams(request)) :
      await promptApi('cards',{...request, favorite:favoritesOnly(), random});
    if (seq !== promptsSeq) return;
    renderPrompts(data.items,data.scope,append);
    promptOffset = request.offset + data.items.length;
    promptMore.hidden = random || promptOffset >= data.total;
    promptsLoaded = true;
    const message = random ? '随机抽取 1 条 · 刷新返回全部' : '已显示 ' + promptOffset + ' / ' + data.total + ' 条';
    setStatus(promptsStatus, [message, ...(data.warnings || [])].join(' · '), data.warnings?.length ? 'warn' : 'ok');
  } catch (error) {
    if (seq !== promptsSeq) return;
    promptsLoaded = false;
    if (!append) clear(promptList);
    setStatus(promptsStatus,errText(error),'err');
  }
}

async function preparePromptTools() {
  promptStar.hidden = IS_STANDALONE || !notes;
  if (IS_STANDALONE) return;
  byId('prompt-tools').hidden = false;
  const destination = byId('prompt-destination');
  promptStar.onclick = () => {
    promptStar.setAttribute('aria-pressed',String(!favoritesOnly()));
    promptStar.textContent = favoritesOnly() ? '★ 收藏' : '☆ 收藏';
    loadPrompts();
  };
  window.addEventListener('bridge:annotations-changed', ({detail}) => {
    if (!detail || detail.favorite !== false || !['extractor','asset','preset','prompt'].includes(detail.type)) return;
    if (favoritesOnly() || ['preset','extractor'].includes(detail.type)) loadPrompts();
  });
  byId('prompt-draw').onclick = () => loadPrompts({random:true});
  byId('prompt-ingest').onclick = () => { selectTab('ingest'); byId('dropzone').click(); };
  byId('prompt-new').onclick = () => {
    fillLibSelect(destination, promptLibs, 'prompt-json', '', '');
    if (!promptLibs.length) return toast('请先在设置里启用提示词库','err');
    destination.value = promptLibSelect.value || targetPromptLib.value || promptLibs[0].id;
    byId('prompt-feedback').textContent = '';
    promptEditor.showModal();
  };
  byId('prompt-cancel').onclick = () => promptEditor.close();
  byId('prompt-create').onsubmit = async e => {
    e.preventDefault();
    const save = byId('prompt-save');
    if (save.disabled) return;
    save.disabled = true;
    const body = {targets:[destination.value], positive:byId('prompt-positive').value,
      negative:byId('prompt-negative').value,tags:byId('prompt-labels').value.split(/[,，]/).map(t=>t.trim()).filter(Boolean)};
    try {
      const file = byId('prompt-image').files[0];
      if (file) body.image_b64 = await exampleData(file);
      const result = await promptApi('save',body);
      invalidateLibraries();
      promptEditor.close();
      byId('prompt-create').reset();
      selectPromptLibrary(body.targets[0]);
      toast(result.duplicate ? '已在提示词库中' : '已存入提示词库','ok');
      await loadPrompts();
    } catch (error) { byId('prompt-feedback').textContent = errText(error); }
    finally { save.disabled = false; }
  };
  try {
    const data = await api('/api/workflows');
    for (const wf of data.workflows) promptFlow.add(new Option(wf.name || wf.id, wf.id, false, wf.id===data.default));
  } catch (error) { toast('重跑工作流读取失败 · ' + errText(error),'err'); }
}

promptMore.onclick = () => loadPrompts({append:true});
