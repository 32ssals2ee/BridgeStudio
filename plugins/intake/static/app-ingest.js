/* intake 前端 · 入库：选择 / 拖拽 / 解析 / 提交 */
'use strict';

/* ---------------- 入库：选择 / 拖拽 / 解析 ---------------- */

function arrayBufferToBase64(buffer) {
  var bytes = new Uint8Array(buffer);
  var chunk = 0x8000;
  var binary = '';
  for (var i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

var scanVersion = 0, localPreview = '';
window.addEventListener('pagehide', function () { if (localPreview) { try { URL.revokeObjectURL(localPreview); } catch (e) {} localPreview = ''; } });
function beginScan(target) {
  if (scanState.saving) {
    toast('正在入库，请稍后再换图。', 'warn');
    return;
  }
  if (scanState.dirty && !scanState.saved && !confirm('换图会放弃尚未保存的补录，继续吗？')) return;
  if (scanState.handoff) {
    const {select} = scanState.handoff;
    delete scanState.handoff;
    const libs = select === targetPromptLib ? promptLibs : libsOfType('style-md', true);
    select.value = LOGIC.libraryChoice(libs, select.dataset.manual);
    describeTargets();
  }
  if (localPreview) URL.revokeObjectURL(localPreview);
  localPreview = '';
  if (scanState.manual) slugInput.value = byId('asset-tags').value = '';
  scanState = {meta:null};
  importBothBtn.classList.toggle('primary', !target);
  importStyleBtn.classList.toggle('primary', target === 'style');
  importPromptBtn.classList.toggle('primary', target === 'prompt');
  byId('manual-input').hidden = true;
  byId('manual-input').disabled = false;
  importCard.querySelector('.import-actions').hidden = false;
  setStatus(byId('manual-status'), '');
  for (const button of importButtons()) button.disabled = false;
  clear(importResults);
  scanCard.hidden = importCard.hidden = true;
  return ++scanVersion;
}

function handleFile(file, handoff = {}) {
  if (!file) return;
  const version = beginScan(handoff.target);
  if (!version) return;
  if (file.size > MAX_BYTES) {
    /* 清掉上一张的结果，避免用户误把旧结果显示成这张图的解析结果 */
    scanCard.hidden = true;
    importCard.hidden = true;
    clear(scanBody);
    clear(importResults);
    scanState = { meta: null, upload: '', path: '', name: '' };
    setStatus(
      ingestStatus,
      '文件 ' + fmtBytes(file.size) + ' 超过 8 MiB，无法解析。',
      'warn'
    );
    return;
  }
  setStatus(ingestStatus, '正在读取 ' + file.name + '（' + fmtBytes(file.size) + '）…', 'busy');
  var reader = new FileReader();
  reader.onload = function () {
    try {
      if (version !== scanVersion) return;
      const bytes = arrayBufferToBase64(reader.result);
      if (handoff.manual) {
        // 图库已按版本核对原件。这里只在本地预览，确认后才提交图片。
        if (!canSupplement()) return setStatus(ingestStatus, '请从本机管理员工作台补录。', 'warn');
        localPreview = URL.createObjectURL(file);
        scanState = {name:file.name, bytes};
        return prepareManual(handoff);
      }
      doScan({name:file.name, temporary:true, data_b64:bytes}, file.name, file, version);
    } catch (error) {
      setStatus(ingestStatus, '编码失败：' + (error && error.message ? error.message : error), 'err');
    }
  };
  reader.onerror = function () {
    if (version !== scanVersion) return;
    var reason = reader.error && reader.error.message ? reader.error.message : '未知错误';
    setStatus(ingestStatus, '读取文件失败：' + reason, 'err');
  };
  reader.readAsArrayBuffer(file);
}

async function doScan(body, displayName, file, version = beginScan()) {
  if (!version) return;
  scanCard.hidden = true;
  importCard.hidden = true;
  clear(scanBody);
  clear(importResults);
  scanState = { meta: null, upload: '', path: body.path ? String(body.path) : '', name: displayName || '' };
  setStatus(ingestStatus, '正在解析元数据…', 'busy');
  try {
    var meta = await api('/api/intake/scan', { method: 'POST', body: body });
    if (version !== scanVersion) return;
    if (file) {
      localPreview = URL.createObjectURL(file);
      scanState.bytes = body.data_b64;
    }
    scanState.meta = meta;
    scanState.upload = meta && meta.upload ? String(meta.upload) : '';
    renderScan(meta, scanState.name);
    if (meta && meta.ok) {
      setStatus(ingestStatus, '解析完成（' + sourceLabel(meta.source) + '）。确认目标后入库。', 'ok');
    } else if (file && meta && canSupplement()) {
      return prepareManual();
    } else {
      var warnings = meta && Array.isArray(meta.warnings) && meta.warnings.length
        ? '：' + meta.warnings.map(explainWarning).join(' / ')
        : '。';
      const help = canSupplement() ? '请用「选择文件」打开原图后手动补录。' : '';
      setStatus(ingestStatus, '未解析到可用元数据' + warnings + help, 'warn');
    }
  } catch (error) {
    if (version !== scanVersion) return;
    scanState = { meta: null, upload: '', path: '', name: '' };
    setStatus(ingestStatus, '解析失败：' + errText(error), 'err');
  }
}

function textBlock(label, text) {
  var value = String(text === null || text === undefined ? '' : text);
  var box = el('div', 'block');
  box.appendChild(el('div', 'block-label', label));
  var body = el('div', 'block-text', value || '（空）');
  if (!value) body.classList.add('empty');
  box.appendChild(body);
  if (value && value.length > 320) {
    body.classList.add('clamp');
    var toggle = el('button', 'link-btn', '展开');
    toggle.type = 'button';
    toggle.addEventListener('click', function () {
      var clamped = body.classList.toggle('clamp');
      toggle.textContent = clamped ? '展开' : '收起';
    });
    box.appendChild(toggle);
  }
  return box;
}

function kv(key, value) {
  var row = el('div', 'kv');
  row.appendChild(el('span', 'k', key));
  row.appendChild(el('span', 'v', value));
  return row;
}

function scanGroup(group) {
  var box = el('div', 'group');
  var head = el('div', 'group-head');
  head.appendChild(el('span', 'group-stage', stageLabel(group && group.stage)));
  if (group && group.unet) head.appendChild(el('span', 'group-unet', '底模 ' + group.unet));
  box.appendChild(head);

  var loras = group && Array.isArray(group.loras) ? group.loras : [];
  if (!loras.length) {
    box.appendChild(el('div', 'empty-inline', '本组没有 LoRA。'));
    return box;
  }
  loras.forEach(function (lora) {
    var active = !(lora && lora.active === false);
    var row = el('div', 'lora-row' + (active ? '' : ' inactive'));
    row.appendChild(el('span', 'nm', lora && lora.name ? lora.name : '未命名'));
    row.appendChild(el(
      'span',
      'wt',
      '模型 ' + fmtWeight(lora && lora.model_weight) + ' / CLIP ' + fmtWeight(lora && lora.clip_weight)
    ));
    if (!active) row.appendChild(el('span', 'st', '停用'));
    box.appendChild(row);
  });
  return box;
}

function explainWarning(value) {
  var messages = {
    negative_empty:'没有反向提示词', positive_empty:'没有正向提示词', no_text_chunk:'图片未包含可读的文本信息',
    no_metadata:'没有找到生成参数，可能已被分享平台移除', empty_file:'文件为空', no_sampler_node:'未找到采样器节点',
    no_model_node:'未找到模型节点', groups_empty:'未识别出模型组合', group_from_scan:'模型组合来自扫描结果，请核对',
    prompt_chunk_absent:'缺少提示词信息', prompt_chunk_unusable:'无法读取提示词信息', a1111_unmatched:'未匹配到 A1111 参数',
    model_chain_cycle:'模型节点存在循环', model_chain_depth_exceeded:'模型节点层级过深',
    text_budget_exceeded:'提示词内容超出读取上限', text_depth_exceeded:'提示词节点层级过深', text_cycle:'提示词节点存在循环'
  };
  return Object.prototype.hasOwnProperty.call(messages,value) ? messages[value] : value;
}

function appendWarnings(warnings, container) {
  var list = Array.isArray(warnings) ? warnings.filter(Boolean) : [];
  if (!list.length) return;
  var ul = el('ul', 'warn-list');
  list.forEach(function (warning) {
    ul.appendChild(el('li', null, explainWarning(warning)));
  });
  container.appendChild(ul);
}

/* 解析结果视图：入库与图库共用（只返回节点，不碰 DOM 引用）。 */
function buildScanView(meta, name) {
  var box = el('div', 'scan-view');
  if (!meta) {
    box.appendChild(el('div', 'notice', '没有可展示的解析结果。'));
    return box;
  }

  var fileRow = el('div', 'scan-file');
  fileRow.appendChild(el('span', 'name', name || '图片'));
  var size = Array.isArray(meta.size) ? meta.size : [0, 0];
  var details = [];
  if (size[0] && size[1]) details.push(size[0] + ' × ' + size[1]);
  if (meta.upload) details.push('已上传：' + meta.upload);
  if (details.length) fileRow.appendChild(el('span', 'size', details.join(' · ')));
  box.appendChild(fileRow);

  if (!meta.ok) {
    box.appendChild(el('div', 'notice', '没有解析到可用的 ComfyUI / A1111 元数据。'));
    appendWarnings(meta.warnings, box);
    return box;
  }

  if (meta.bridge_style) {
    for (const side of ['moss', 'k2']) {
      const style = meta.bridge_style[side], all = meta.bridge_style[side + '_all'];
      if (!style && !all) continue;
      const group = el('div', 'group');
      const title = side.toUpperCase();
      if (style) group.appendChild(copyButton('复制 ' + title + ' 画风', style, title));
      if (all) group.appendChild(copyButton('复制 ' + title + ' 含固定加速', all, title));
      group.appendChild(el('div', 'group-preview', style || all));
      box.appendChild(group);
    }
    appendWarnings(meta.warnings, box);
    return box;
  }
  for (const [label, text] of LOGIC.promptFields(meta)) box.appendChild(textBlock(label, text));

  var model = meta.model && typeof meta.model === 'object' ? meta.model : {};
  var modelBox = el('div', 'block');
  modelBox.appendChild(el('div', 'block-label', '底模 / 模型'));
  modelBox.appendChild(kv('底模', model.unet || '未标注'));
  if (model.clip) modelBox.appendChild(kv('CLIP', model.clip));
  if (model.vae) modelBox.appendChild(kv('VAE', model.vae));
  box.appendChild(modelBox);

  box.appendChild(el('div', 'section-title', 'LoRA（按 groups 分组）'));
  var groups = Array.isArray(meta.groups) ? meta.groups : [];
  if (!groups.length) box.appendChild(el('div', 'empty-inline', '未发现 LoRA。'));
  groups.forEach(function (group) {
    box.appendChild(scanGroup(group));
  });

  var sampler = meta.sampler && typeof meta.sampler === 'object' ? meta.sampler : {};
  var samplerBox = el('div', 'block');
  samplerBox.appendChild(el('div', 'block-label', '采样参数'));
  var samplerRows = [
    ['步数', sampler.steps],
    ['CFG', sampler.cfg],
    ['采样器', sampler.sampler],
    ['调度器', sampler.scheduler],
    ['种子', sampler.seed_text ?? sampler.seed],
    ['尺寸', size[0] && size[1] ? size[0] + ' × ' + size[1] : '']
  ];
  var shown = 0;
  samplerRows.forEach(function (pair) {
    var value = pair[1];
    if (value === null || value === undefined || value === '') return;
    samplerBox.appendChild(kv(pair[0], value));
    shown += 1;
  });
  if (!shown) samplerBox.appendChild(el('div', 'empty-inline', '未解析到采样参数。'));
  box.appendChild(samplerBox);

  appendWarnings(meta.warnings, box);
  return box;
}

function renderScan(meta, name) {
  if (!meta) return;
  scanCard.hidden = false;
  clear(scanBody);
  scanSource.textContent = LOGIC.scanLabel(meta, sourceLabel(meta.source));
  var thumbUrl = localPreview || String(meta.thumb_url || '');
  if (thumbUrl) {
    var preview = el('div', 'scan-preview');
    var previewImg = document.createElement('img');
    previewImg.alt = '解析预览';
    previewImg.loading = 'lazy';
    previewImg.src = localPreview || withToken(thumbUrl);
    preview.appendChild(previewImg);
    scanBody.appendChild(preview);
  }
  scanBody.appendChild(buildScanView(meta, name));

  if (!meta.ok) {
    importCard.hidden = true;
    return;
  }
  if (importPromptBtn) importPromptBtn.hidden = !!meta.bridge_style;
  if (importBothBtn) importBothBtn.hidden = !!meta.bridge_style;
  importCard.hidden = !!meta.bridge_style && !meta.groups.length;
}

/* ---------------- 入库：提交 ---------------- */

function renderImportResults(results) {
  clear(importResults);
  var list = Array.isArray(results) ? results : [];
  list.forEach(function (result) {
    var ok = !!(result && result.ok === true);
    var skipped = !!(result && result.skipped === true);
    var kind = ok ? (skipped ? 'warn' : 'ok') : 'err';
    var row = el('div', 'result-row ' + kind);
    row.appendChild(el('span', 'tgt', targetLabel(result && result.target)));
    var message;
    if (ok && result && result.duplicate) {
      message = result.message || '与库中已有内容完全一致，已跳过';
    } else if (ok && result && result.updated) {
      message = result.message || '已存在，仅补样图';
    } else if (ok && skipped) message = '已存在，跳过';
    else if (ok) message = '成功' + (result && result.path ? '：' + result.path : '');
    else message = '失败' + (result && result.error ? '：' + result.error : '');
    if (result.indexed) {
      const status = result.legacy_status;
      if (status === 'disabled') message = '已入库 · 兼容导出已关闭';
      else if (status === 'failed') message = '已入库 · 兼容导出' + message;
      else message = '已入库 · 兼容导出：' + message;
    }
    row.appendChild(el('span', 'msg', message));
    importResults.appendChild(row);
  });
}

function importTargets(kind) {
  var promptTarget = (targetPromptLib && targetPromptLib.value) || 'prompt';
  var styleTarget = (targetStyleLib && targetStyleLib.value) || 'style';
  if (kind === 'prompt') return [promptTarget];
  if (kind === 'style') return [styleTarget];
  return [promptTarget, styleTarget];
}

function importButtons() {
  return [importPromptBtn, importStyleBtn, importBothBtn];
}

function canSupplement() {
  return !IS_STANDALONE && (parent === window || parent.agentBridgePanels?.localAdmin?.());
}

function resourceLink(item, note = '') {
  importResults.append(promptAction('查看资源 #' + item.id + note, () => {
    selectTab('assets');
    showAsset(item.id, false, item.scope);
  }));
}

function supplementImage(item) {
  if (!beginScan()) return;
  selectTab('ingest');
  const {scope, resource_id, version} = item;
  scanState.image = item.style?.example_image || item.prompt?.example_image || {scope, resource_id, version};
  scanState.name = (item.style?.slug || item.caption || '已有例图').slice(0, 256);
  prepareManual({manual:item.prompt || item.style || {}});
}

function prepareManual({manual = {}, target, library_id} = {}) {
  const current = scanState;
  const existing = current.image;
  slugInput.value = byId('asset-tags').value = '';
  if (!current.meta) {
    const photo = el('img');
    photo.alt = current.name;
    photo.src = localPreview || withToken('/api/intake/assets/preview?' + new URLSearchParams({...existing, size:320}));
    const box = el('div','scan-preview');
    box.append(photo);
    scanBody.replaceChildren(box, el('div','scan-file',current.name));
    scanSource.textContent = existing ? '库内例图' : '图库补录';
    scanCard.hidden = false;
  }
  const prefilled = [];
  for (const [key, title] of [['positive','正向'], ['negative','负向']]) {
    const supplied = Object.hasOwn(manual, key) && typeof manual[key] === 'string';
    byId('manual-' + key).value = supplied ? manual[key] : '';
    if (supplied) prefilled.push(title + (manual[key] === '' ? '（空）' : ''));
  }
  if (target === 'prompt' || target === 'style') {
    const select = target === 'prompt' ? targetPromptLib : targetStyleLib;
    const id = typeof library_id === 'string' ? library_id : '';
    current.handoff = {select, id};
    select.value = id;
  }
  byId('manual-style').value = '';
  const groups = byId('manual-groups');
  groups.closest('details').open = false;
  clear(groups);
  current.manual = RecipeVariants.groupFields(groups, []);
  current.dirty = prefilled.length > 0;
  const note = existing ? '另存补录，关联所选例图版本，原记录保留。' : '仅保存去除元数据的例图预览，原件留在原处。';
  byId('manual-source').textContent = note + (prefilled.length ? ' 已带入' + prefilled.join('、') + '，请核对。' : '');
  byId('manual-input').hidden = importCard.hidden = importPromptBtn.hidden = importBothBtn.hidden = false;
  setStatus(ingestStatus, current.meta ? '未找到生成参数，可在下方手动补录。' : '请核对补录内容和目标库。', 'warn');
  if (current.handoff) describeTargets();
  current.scope = existing?.scope;
  if (!existing) {
    current.ready = api('/api/intake/assets/scope').then(({scope}) => {
      current.scope = scope;
    }).catch(error => {
      if (current === scanState) setStatus(byId('manual-status'), '读取资源库失败，入库时将重试 · ' + errText(error), 'err');
    });
  }
}

function manualTargets(kind) {
  const targets = [];
  if (kind !== 'style') targets.push(promptLibs.find(lib => lib.id === targetPromptLib.value));
  if (kind !== 'prompt') targets.push(libsOfType('style-md', true).find(lib => lib.id === targetStyleLib.value));
  if (targets.some(lib => !lib)) throw Error('请选择已启用的目标库。');
  return targets;
}

async function saveManual(kind) {
  const current = scanState;
  if (current.saving || current.saved) return;
  current.saving = true;
  importCard.inert = true;
  try {
    const groups = current.manual();
    for (const group of groups) {
      if (group.stage) group.stage = group.stage.toLowerCase();
      if (!group.loras.length) throw Error('请添加 LoRA 成员或移除空阶段。');
      if (group.loras.some(row => row.active == null || row.model_weight == null || row.clip_weight == null)) {
        throw Error('请核对每个 LoRA 的状态、模型和 CLIP 权重。');
      }
    }
    const positive = byId('manual-positive').value, negative = byId('manual-negative').value;
    const style_words = byId('manual-style').value;
    if (kind === 'prompt' && style_words.trim()) throw Error('保存画风词请选择「画风入库」或「两个都入库」。');
    if (kind !== 'style' && !positive.trim()) throw Error('提示词库需要正向正文，纯画风请选择「画风入库」。');
    if (!positive.trim() && !style_words.trim() && !groups.length) throw Error('请补充正向正文、画风词或 LoRA。');
    await current.ready;
    if (!current.scope) current.scope = (await api('/api/intake/assets/scope')).scope;
    const scope = current.scope;
    if (!scope || !canSupplement()) throw Error('请核对本机管理员权限和当前资源库。');
    const libraries = manualTargets(kind);
    const labels = libraries.map(lib => (lib.name || lib.id) + ' [' + lib.id + ']');
    setStatus(byId('manual-status'), '');
    const note = current.image ? '关联现有例图版本，另存一份。' : '只保存例图预览，不另存原件。';
    if (!confirm('将「' + current.name + '」的补录保存到 ' + labels.join('、') + '？\n' + note)) return;
    const body = {scope, targets:libraries.map(lib => lib.id), positive, negative, style_words, groups,
      slug:slugInput.value.trim() || current.name, tags:assetTags()};
    if (current.image) body.image = current.image;
    else Object.assign(body, {image_b64:current.bytes, keep_original:false});
    setStatus(ingestStatus, '正在保存补录…', 'busy');
    const result = await promptApi('save', body);
    current.saved = true;
    importCard.querySelector('.import-actions').hidden = true;
    invalidateLibraries();
    const message = (result.duplicate ? '复用已有记录 · ' : '已保存补录 · ') + labels.join('、');
    setStatus(ingestStatus, message + '。' + note, 'ok');
    setStatus(byId('manual-status'), message, 'ok');
    resourceLink(result);
    if (kind !== 'prompt' || groups.length) {
      importResults.append(promptAction('查看关联画风', () => selectTab('styles', current.image || result), 'btn primary'));
    }
    if (kind !== 'style') importResults.append(promptAction('查看提示词库', () => {
      selectPromptLibrary(body.targets[0]);
      selectTab('prompts');
    }));
    if (!groups.length && !style_words.trim()) importResults.append(studioButton(positive, negative));
    importResults.scrollIntoView({block:'nearest'});
  } catch (error) {
    setStatus(ingestStatus, '补录未完成，请核对后重试。', 'err');
    setStatus(byId('manual-status'), errText(error), 'err');
  } finally {
    current.saving = false;
    importCard.inert = false;
    byId('manual-input').disabled = current.saved === true;
    for (const btn of importButtons()) btn.disabled = current.saved === true;
  }
}

function assetTags() {
  return byId('asset-tags').value.split(/[,，]/).map(x => x.trim()).filter(Boolean);
}

async function doImport(kind) {
  if (scanState.manual) return saveManual(kind);
  if (scanState.saving) return;
  if (!scanState.meta || !scanState.meta.ok) {
    setStatus(ingestStatus, '没有可入库的解析结果，请先解析图片。', 'warn');
    return;
  }
  var targets = importTargets(kind);
  var body = { targets: targets, tags: assetTags() };
  const version = scanVersion;
  if (scanState.bytes) body.data_b64 = scanState.bytes;
  else if (scanState.upload) body.upload = scanState.upload;
  else if (scanState.path) body.path = scanState.path;
  else {
    setStatus(ingestStatus, '没有可入库的源文件，请重新解析。', 'err');
    return;
  }
  var slug = slugInput.value.trim();
  if (slug) body.slug = slug;

  scanState.saving = true;
  importButtons().forEach(function (btn) { if (btn) btn.disabled = true; });
  setStatus(ingestStatus, '正在入库…', 'busy');
  try {
    var data = await api('/api/intake/import', { method: 'POST', body: body });
    var results = data && Array.isArray(data.results) ? data.results : [];
    if (version !== scanVersion) return;
    var original = data && data.original;
    if (original) {
      results = results.concat([{
        target: 'original', ok: !!original.ok, skipped: !!original.skipped,
        path: original.path || '', error: original.error || ''
      }]);
    }
    renderImportResults(results);
    if (data.asset) {
      const note = data.asset.preview_ready ? '' : ' · 缺少 WebP 预览，可安装 Pillow 后重新导入';
      resourceLink(data.asset, note);
      const status = LOGIC.archiveStatus(data);
      setStatus(ingestStatus, status.message, status.kind);
      invalidateLibraries();
      if (kind === 'prompt' || kind === 'style') {
        const library = el('button', 'btn primary', kind === 'prompt' ? '查看提示词库' : '查看画风库');
        library.onclick = () => selectTab(kind === 'prompt' ? 'prompts' : 'styles');
        importResults.appendChild(library);
      }
      return;
    }
    var okCount = results.filter(function (result) { return result && result.ok; }).length;
    var addedCount = results.filter(function (result) {
      return result && result.ok && !result.skipped && !result.updated;
    }).length;
    var updatedCount = results.filter(function (result) {
      return result && result.ok && result.updated;
    }).length;
    var dupCount = results.filter(function (result) {
      return result && result.duplicate;
    }).length;
    if (!results.length) {
      setStatus(ingestStatus, '入库返回空结果。', 'warn');

    } else if (addedCount) {
      setStatus(ingestStatus, '入库完成：' + addedCount + ' / ' + results.length + ' 个目标写入'
        + (dupCount ? '，' + dupCount + ' 项与库中完全一致已跳过' : '') + '。', 'ok');
      invalidateLibraries();
      if (kind === 'style' || kind === 'both') {
        stylesLoaded = false;
        if (!data.asset && kind === 'style') selectTab('styles');
        await loadStyles();
      }
      if (kind === 'prompt' || kind === 'both') {
        promptsLoaded = false;
        if (!data.asset && kind === 'prompt') selectTab('prompts');
        await loadPrompts();
      }
    } else if (updatedCount) {
      setStatus(ingestStatus, '已存在，未重复录入；仅补上了 ' + updatedCount + ' 项缺失样图。', 'warn');
      invalidateLibraries();
    } else if (dupCount) {
      setStatus(ingestStatus, '未录入：' + dupCount + ' 项与库中已有内容完全一致。', 'warn');
      toast('与现有库完全一致，已跳过录入', 'warn');
    } else if (okCount) {
      setStatus(ingestStatus, '已存在，跳过（' + okCount + ' 项）。', 'warn');
    } else {
      setStatus(ingestStatus, '入库失败：所有目标都未成功。', 'err');
    }
  } catch (error) {
    setStatus(ingestStatus, '入库失败：' + errText(error), 'err');
  } finally {
    scanState.saving = false;
    importButtons().forEach(function (btn) { if (btn) btn.disabled = false; });
  }
}

/* 库内容变了：列表与画风缓存都失效，下次进 tab 重新拉。 */
function invalidateLibraries() {
  stylesLoaded = false;
  stylesItems = [];
  dedupeState.loaded = false;
  dedupeState.groups = [];
  dedupeState.pages = [];
  promptsLoaded = false;
  genStyles = [];
  galState.loaded = false;
}
