/* intake 前端 · 分区初始化、事件绑定与统一资源 */
'use strict';

/* ---------------- 分区切换 / 初始化 ---------------- */

var assetPage=0, assetSeq=0;
function mini(id, scope) {
  const image=el('img'); image.loading='lazy'; image.alt='资源预览';
  image.src=withToken('/api/intake/assets/preview?'+new URLSearchParams({id,scope}));
  image.onerror=()=>image.replaceWith(el('div','asset-empty','预览不可用'));
  return image;
}
var detailSeq = 0;
byId('asset-info').addEventListener('close', () => {
  ++detailSeq;
  clear(byId('asset-body'));
});

function assetActions(item, trash, dialog, body) {
  const row = el('div', 'row');
  const id = item.id;
  row.append(copyButton('复制完整 JSON', JSON.stringify(item, null, 2), '资源 JSON'));
  body.append(row);
  if (trash) return;
  const example = item.style?.example_image || item.prompt?.example_image;
  const withImage = (item.preview_ready || example) && item.resource_id && item.version;
  if (withImage && canSupplement()) {
    row.append(promptAction('用此例图另存补录', () => {
      dialog.close();
      supplementImage(item);
    }));
    if (item.style || item.prompt?.groups?.length) row.append(promptAction('查看关联画风', () => {
      dialog.close();
      selectTab('styles', example || item);
    }));
  }
  const manualStyle = item.style?.source === 'text' && (item.style.style_words || item.style.groups?.length);
  if (MODE === 'embedded' && (item.prompt || item.style) && (!manualStyle || item.style.positive || item.style.negative)) {
    const send = el('button', 'btn primary', manualStyle ? '只送回提示词' : '送回创作台');
    send.onclick = () => {
      const ticket = window.parent.beginBridgeEdit?.(document);
      if (!ticket) return;
      const {scope,resource_id,version} = item;
      window.parent.postMessage({...LOGIC.studioMessage(item), ticket, resource:{scope,resource_id,version}}, location.origin);
      dialog.close();
    };
    row.append(send);
  }
  if (!item.variants.some(v => v.role === 'original')) return;
  const view = el('button', 'btn', '查看原图');
  const photo = el('img', 'asset-original');
  photo.alt = '资源 #' + id + ' 原图';
  photo.hidden = true;
  photo.referrerPolicy = 'no-referrer';
  view.onclick = () => {
    photo.hidden = !photo.hidden;
    view.textContent = photo.hidden ? '查看原图' : '收起原图';
    if (!photo.hidden && !photo.hasAttribute('src')) {
      view.disabled = true;
      view.textContent = '正在读取原图…';
      photo.onload = () => { view.disabled = false; view.textContent = '收起原图'; };
      photo.onerror = () => {
        photo.hidden = true;
        photo.removeAttribute('src');
        view.disabled = false;
        view.textContent = '重试原图';
        if (dialog.open && photo.isConnected) toast('原图不可用，请检查资源和存储位置。', 'err');
      };
      photo.src = withToken('/api/intake/assets/original?' + new URLSearchParams({id,scope:item.scope}));
    }
  };
  row.append(view);
  body.append(photo);
}

function tagEditor(item, body, seq) {
  const row = el('div', 'row');
  const input = el('input');
  input.type = 'text';
  input.setAttribute('aria-label', '资源标签，逗号分隔');
  input.placeholder = '标签以逗号分隔，留空清除';
  input.value = item.tags.join(', ');
  const save = el('button', 'btn', '保存标签');
  save.onclick = async () => {
    const tags = input.value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    try {
      save.disabled = true;
      await api('/api/intake/assets', {method:'POST', body:{action:'tags', id:item.id, scope:item.scope, tags}});
      if (seq !== detailSeq) return;
      loadAssets();
      await showAsset(item.id, false, item.scope);
      if (seq+1 === detailSeq) toast('标签已保存', 'ok');
    } catch (e) {
      if (seq === detailSeq) toast(errText(e), 'err');
    } finally { save.disabled = false; }
  };
  row.append(input, save);
  body.append(row);
}

function collectionRecord(record) {
  const {dataset, result, position, count} = record;
  const {base, arch, epochs, rank, learning_rate, resolution} = dataset.config;
  const details = el('details');
  const amount = position ? '第 ' + position + ' / ' + count + ' 张' : '训练时 ' + count + ' 张';
  details.append(el('summary', '', '炼制结果 · ' + dataset.name + ' · v' + dataset.revision + ' · ' + amount));
  if (position) details.append(dedupeBlock('本图已确认标签', record.caption, '已确认标签'));
  details.append(dedupeBlock('登记模型', result.name, '模型名'),
    dedupeBlock('结果 SHA-256', result.version, '结果 SHA-256'),
    dedupeBlock('训练配置', [base, arch, epochs + ' 轮', 'Rank ' + rank, '学习率 ' + learning_rate,
      resolution + ' px'].join(' · '), '训练配置'),
    dedupeBlock('数据集编号', dataset.id, '数据集编号'),
    dedupeBlock('任务编号', record.operation_id, '任务编号'));
  return details;
}

function assetFields(item, body) {
  const data = item.prompt || item.style || {};
  const groups = data.groups || [];
  const blocks = groups.length && groups.every(g => ['moss', 'k2'].includes(g.stage))
    ? groups.map(g => [g.stage.toUpperCase(), LOGIC.groupText(g)])
    : [['LoRA', groups.map(LOGIC.groupText).filter(Boolean).join(' ')]];
  for (const [label, text] of [...LOGIC.promptFields(data), ...blocks]) {
    body.append(dedupeBlock(label, text, label));
  }
  const params = el('div', 'asset-params');
  if (item.style?.style_words) params.append(dedupeBlock('画风词', item.style.style_words, '画风词'));
  const settings = LOGIC.studioMessage(item).settings;
  const original = item.variants.find(v => v.role === 'original');
  for (const [label,value] of [['种子 Seed',settings.seed], ['模型',data.model], ['CLIP',data.clip], ['VAE',data.vae],
    ['宽',settings.width], ['高',settings.height], ['步数',settings.steps], ['CFG',settings.cfg],
    ['采样器',settings.sampler_name], ['调度器',settings.scheduler], ['降噪',settings.denoise],
    ['来源',data.source], ['画风名',item.style?.slug], ['集合',item.collections.join(', ')],
    ['标签',item.tags.join(', ')], ['原图 SHA-256',original?.sha256]]) {
    if (value != null && value !== '') params.append(dedupeBlock(label, String(value), label));
  }
  body.append(params, dedupeBlock('采样参数', JSON.stringify(data.sampler || {}, null, 2), '采样参数'));
  const details = el('details');
  details.append(el('summary','','全部已保存信息'), el('pre','', JSON.stringify(item,null,2)));
  body.append(details);
}

async function showAsset(id, trash, scope='') {
  const seq = ++detailSeq, dialog = byId('asset-info'), body = byId('asset-body');
  const feedback = byId('asset-feedback');
  byId('asset-title').textContent = '资源 #' + id;
  clear(body);
  setStatus(feedback, '正在读取…', 'busy');
  if (!dialog.open) {
    // Shared by the resource grid, archive tab and annotation links.
    document.body.append(dialog);
    dialog.showModal();
  }
  dialog.scrollTop = 0;
  try {
    if (!scope) throw new Error('缺少索引标识，请刷新资源列表。');
    const item = LOGIC.exactAsset(await api('/api/intake/assets?id='+id+'&trash='+Number(trash)+'&scope='+encodeURIComponent(scope)));
    if (seq !== detailSeq || !dialog.open) return;
    setStatus(feedback, '');
    if (item.scope !== scope) throw new Error('资源索引已切换，请刷新资源列表。');
    assetActions(item, trash, dialog, body);
    if (!trash && !IS_STANDALONE && window.parent?.MimiWorks?.related && item.resource_id && item.version) {
      const {resource_id,version} = item;
      body.append(promptAction('查看关联原图',()=>window.parent.MimiWorks.related({resource:{scope,resource_id,version}})));
    }
    if (!trash && item.style?.groups?.length && !IS_STANDALONE && window.parent !== window) {
      body.append(workflowStyleButton(item));
    }
    if (!trash && item.scope) notes?.mount(body,assetTools(item));
    const example = item.style?.example_image || item.prompt?.example_image;
    if (!trash && example) {
      const photo = el('img');
      photo.alt = '关联例图';
      photo.src = withToken('/api/intake/assets/preview?' + new URLSearchParams({...example,size:320}));
      photo.onerror = () => photo.replaceWith(el('p','hint','关联例图已变化或不可用。'));
      body.append(el('p','hint','引用已有例图版本，原件保留在来源处。'), photo);
    } else if (!item.has_original) {
      body.append(el('p', 'hint', item.preview_ready ? '仅保存微型预览，未保存原图。' : '纯文字资源，无原图。'));
    }
    if (item.preview_ready && !trash) body.append(mini(id,item.scope));
    if (!trash) tagEditor(item, body, seq);
    for (const record of item.registrations || []) body.append(collectionRecord(record));
    assetFields(item, body);
    const change = el('button','btn',trash?'恢复资源':'移入回收站');
    body.append(change);
    change.onclick = async () => {
      try {
        change.disabled = true;
        await api('/api/intake/assets',{method:'POST',body:{id,scope:item.scope,action:trash?'restore':'trash'}});
        if (seq === detailSeq) {
          dialog.close();
          stylesLoaded = false;
          if (byId('tab-styles').getAttribute('aria-selected') === 'true') loadStyles();
          else loadAssets();
        }
      } catch (e) {
        change.disabled = false;
        if (seq === detailSeq) setStatus(feedback, errText(e), 'err');
      }
    };
  } catch (e) { if (seq === detailSeq) setStatus(feedback, errText(e), 'err'); }
}
async function loadAssets() {
  const seq=++assetSeq, grid=byId('asset-list'), status=byId('asset-status'), trash=byId('asset-trash').checked;
  const collection=byId('asset-collection');
  const registration=byId('asset-registration');
  clear(registration);
  const q=new URLSearchParams({q:byId('asset-query').value.trim(),tag:byId('asset-tag').value.trim(),
    collection:collection.value,trash:trash?'1':'0',limit:25,offset:assetPage*24});
  setStatus(status,'读取中…','busy'); clear(grid);
  try {
    const [data,facets]=await Promise.all([api('/api/intake/assets?'+q),api('/api/intake/assets/facets')]);
    if(seq!==assetSeq) return;
    if (data.registration) registration.append(collectionRecord(data.registration));
    collection.replaceChildren(new Option('全部集合',''));
    for(const key of facets.collections) collection.add(new Option(key,key,false,key===q.get('collection')));
    for(const x of data.items.slice(0,24)) {
      const btn=el('button');btn.type='button';btn.onclick=()=>showAsset(x.id,trash,x.scope);
      const empty = trash ? '回收站' : (x.has_original ? '暂无预览' : '纯文字');
      btn.appendChild(x.preview_ready&&!trash?mini(x.id,x.scope):el('div','asset-empty',empty));
      btn.appendChild(el('small','hint','#'+x.id+(x.has_prompt?' · 提示词':'')+(x.has_style?' · 画风':'')+
        (x.preview_ready&&!x.has_original?' · 仅预览':'')));
      btn.appendChild(el('span','',x.caption||x.slug||'无正文'));
      if (!trash && x.scope) notes?.mount(btn,{...assetTools(x),badge:true});
      grid.appendChild(btn);
    }
    byId('asset-prev').disabled=!assetPage;byId('asset-next').disabled=data.items.length<=24;
    setStatus(status,data.items.length?'第 '+(assetPage+1)+' 页 · 点击查看详情':'暂无匹配资源。','ok');
  } catch(e) { if(seq===assetSeq) setStatus(status,errText(e),'err'); }
}
byId('asset-search').onsubmit=e=>{e.preventDefault();assetPage=0;loadAssets();};
byId('asset-prev').onclick=()=>{assetPage=Math.max(0,assetPage-1);loadAssets();};
byId('asset-next').onclick=()=>{assetPage++;loadAssets();};
byId('asset-trash').onchange=()=>{assetPage=0;loadAssets();};
function selectTab(name, image) {
  if (MODE === 'frame' && name !== 'gen') genState.view = {};
  if (byId('asset-info').open) byId('asset-info').close();
  if (name !== 'prompts') {
    for (const dialog of [byId('prompt-reader'), promptEditor]) {
      if (dialog.open) dialog.close();
    }
  }
  if (MODE === 'embedded' || name !== 'gen') {
    if (styleCheckBusy && styleCheckState.resolve) closeStyleCheck({action:'cancel'});
    document.querySelector('dialog.archive-preview[open]')?.close();
  }
  const title = {prompts:'提示词库', styles:'画风库', assets:'资源库', ingest:'素材入库'};
  byId('material-title').textContent = title[name] || '素材';
  if (parent !== window && (name === 'styles' || name === 'prompts')) {
    parent.agentBridgePanels?.libraryView?.(document, name);
  }
  if(name==='assets'){assetPage=0;loadAssets();}
  if (IS_STANDALONE && name === 'gen') name = 'ingest';
  tabButtons.forEach(function (button) {
    var active = button.getAttribute('data-tab') === name;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
    button.setAttribute('tabindex', active ? '0' : '-1');
  });
  panels.forEach(function (panel) {
    panel.classList.toggle('active', panel.id === 'panel-' + name);
  });
  if (name === 'styles') {
    if (image) {
      RecipeBrowser.openImage(image);
    } else if (styleMode === 'dedupe') {
      if (!dedupeState.loaded) loadDedupe();
    } else if (!stylesLoaded) {
      loadStyles();
    } else if (styleMode === 'browse') {
      RecipeBrowser.refreshInventory();
    }
  }
  if (name === 'prompts' && !promptsLoaded) loadPrompts();
  if (name === 'settings' && !settingsLoaded) loadSettings();
  if (name === 'gen' && !IS_STANDALONE && !genState.loaded) {
    ensureWorkflows().catch(function () { /* 错误已写进 gen-status */ });
  }
  if (name === 'gal' && !galState.loaded) loadGallery(true);
}

function debounce(fn, wait) {
  var timer = 0;
  return function () {
    clearTimeout(timer);
    timer = setTimeout(fn, wait);
  };
}

function wire() {
  tabButtons.forEach(function (button, index) {
    button.addEventListener('click', function () {
      selectTab(button.getAttribute('data-tab'));
    });
    button.addEventListener('keydown', function (event) {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (button.hidden) return;
      event.preventDefault();
      var step = event.key === 'ArrowRight' ? 1 : -1;
      var next = tabButtons[(index + step + tabButtons.length) % tabButtons.length];
      next.focus();
      selectTab(next.getAttribute('data-tab'));
    });
  });

  var dragDepth = 0;
  dropzone.addEventListener('dragenter', function (event) {
    event.preventDefault();
    dragDepth += 1;
    dropzone.classList.add('over');
  });
  dropzone.addEventListener('dragover', function (event) {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  dropzone.addEventListener('dragleave', function (event) {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropzone.classList.remove('over');
  });
  dropzone.addEventListener('drop', function (event) {
    event.preventDefault();
    event.stopPropagation();
    dragDepth = 0;
    dropzone.classList.remove('over');
    var transfer = event.dataTransfer;
    if (transfer && transfer.files && transfer.files.length) handleFile(transfer.files[0]);
  });
  dropzone.addEventListener('click', function (event) {
    if (event.target && event.target.closest && event.target.closest('button')) return;
    fileInput.click();
  });
  dropzone.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    fileInput.click();
  });
  pickBtn.addEventListener('click', function (event) {
    event.stopPropagation();
    fileInput.click();
  });
  fileInput.addEventListener('change', function () {
    var file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (file) handleFile(file);
  });

  pathBtn.addEventListener('click', function () {
    var value = pathInput.value.trim();
    if (!value) {
      setStatus(ingestStatus, '请先填图库 / 输出目录内的图片路径。', 'warn');
      pathInput.focus();
      return;
    }
    doScan({ path: value }, baseName(value));
  });
  pathInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      pathBtn.click();
    }
  });

  if (importPromptBtn) importPromptBtn.addEventListener('click', function () { doImport('prompt'); });
  if (importStyleBtn) importStyleBtn.addEventListener('click', function () { doImport('style'); });
  if (importBothBtn) importBothBtn.addEventListener('click', function () { doImport('both'); });


  styleRefresh.addEventListener('click', function () {
    if (styleMode === 'dedupe') loadDedupe();
    else loadStyles();
  });
  styleSearch.addEventListener('input', debounce(function () {
    if (styleMode === 'dedupe') {
      stylesLoaded = false;
      return setStyleMode('normal');
    }
    loadStyles();
  }, 280));
  if (styleDedupeBtn) {
    styleDedupeBtn.addEventListener('click', function () { setStyleMode('dedupe'); });
  }
  if (styleNormalBtn) {
    styleNormalBtn.addEventListener('click', function () { setStyleMode('normal'); });
  }
  promptRefresh.addEventListener('click', loadPrompts);
  if (settingsRefreshBtn) settingsRefreshBtn.addEventListener('click', loadSettings);
  if (settingsDefaultsBtn) settingsDefaultsBtn.addEventListener('click', fillDefaultPaths);
  if (settingsSaveBtn) settingsSaveBtn.addEventListener('click', saveSettings);
  if (settingsCrossDedupe) {
    // 这是行为开关，改完立即落盘，避免用户以为「勾了就等于生效」
    settingsCrossDedupe.addEventListener('change', function () { saveSettings(); });
  }
  if (libraryAdd) libraryAdd.addEventListener('click', addLibraryFromForm);
  for (const [sel, key] of [[targetPromptLib,'intake.target.prompt'], [targetStyleLib,'intake.target.style']]) {
    sel.addEventListener('change', () => {
      if (scanState.handoff?.select === sel) {
        delete scanState.handoff;
        setStatus(byId('manual-status'), '');
      }
      sel.dataset.manual = sel.value;
      storeSet(key, sel.value);
      describeTargets();
    });
  }
  byId('follow-defaults').onclick = () => {
    if (scanState.handoff) setStatus(byId('manual-status'), '');
    delete scanState.handoff;
    targetPromptLib.dataset.manual = targetStyleLib.dataset.manual = '';
    storeSet('intake.target.prompt', '');
    storeSet('intake.target.style', '');
    applyLibraryData(libraryData);
  };
  promptSearch.addEventListener('input', debounce(loadPrompts, 280));
  if (promptLibSelect) {
    promptLibSelect.addEventListener('change', function () {
      promptLibSelect.dataset.manual = promptLibSelect.value;
      promptsLoaded = false;
      loadPrompts();
    });
  }

  genRefresh.addEventListener('click', function () {
    genState.loaded = false;
    ensureWorkflows().catch(function () { /* 错误已写进 gen-status */ });
  });
  genWorkflow.addEventListener('change', function () {
    loadWorkflowDetail(genWorkflow.value);
  });
  genFromStyle.addEventListener('click', openStylePicker);
  byId('gen-undo-style').addEventListener('click', undoGenStyle);
  genStyleApply.addEventListener('click', applyPickedStyle);
  if (styleCheckApply) styleCheckApply.addEventListener('click', applyStyleCheckDecisions);
  if (styleCheckSkip) {
    styleCheckSkip.addEventListener('click', function () {
      closeStyleCheck({ action: 'skip' });
    });
  }
  if (styleCheckCancel) {
    styleCheckCancel.addEventListener('click', function () {
      closeStyleCheck({ action: 'cancel' });
    });
  }
  if (styleCheckModal) {
    styleCheckModal.addEventListener('click', function (event) {
      if (event.target === styleCheckModal) closeStyleCheck({ action: 'cancel' });
    });
    styleCheckModal.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeStyleCheck({ action: 'cancel' });
      }
    });
  }
  genReset.addEventListener('click', function () {
    renderGenForm(genState.detail);
    setStatus(genStatus, '已还原为工作流默认值。', 'ok');
  });
  genRun.addEventListener('click', runGen);
  if (IS_STANDALONE) {
    genFromStyle.disabled = true;
    genRun.disabled = true;
    genReset.disabled = true;
  }

  galRefresh.addEventListener('click', function () { loadGallery(true); });
  galMore.addEventListener('click', function () { loadGallery(false); });

  editSave.addEventListener('click', saveEdit);
  editCancel.addEventListener('click', closeEdit);
  editModal.addEventListener('click', function (event) {
    if (event.target === editModal) closeEdit();
  });
  editModal.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeEdit();
    } else if (event.key === 'Enter' && event.target && event.target.tagName === 'INPUT') {
      event.preventDefault();
      saveEdit();
    }
  });

  authCopy.addEventListener('click', function () {
    copyText(tokenizedUrl(), '带 token 的地址');
  });
  authClose.addEventListener('click', function () {
    authBanner.hidden = true;
  });
}

async function bootstrap() {
  if (!LOGIC) {
    connDot.className = 'dot off';
    libMeta.textContent = 'logic.js 未加载';
    setStatus(ingestStatus, '前端逻辑模块 /plugin/intake/logic.js 未加载，页面功能不可用。', 'err');
    return;
  }
  try {
    var data;
    try {
      data = await api('/api/intake/libraries?full=1');
    } catch (error) {
      // 只读账号拿不到带路径的完整库清单：退回精简版，库管理区显示只读提示
      if (error.status === 403) data = await api('/api/intake/libraries');
      else throw error;
    }
    applyLibraryData(data);
    connDot.className = 'dot on';
  } catch (error) {
    connDot.className = 'dot off';
    if (error.status === 401 || error.code === 'unauthorized') {
      libMeta.textContent = '未授权（需要 token）';
    } else {
      libMeta.textContent = '连接失败';
      toast('库列表加载失败：' + errText(error), 'err');
    }
  }
}
