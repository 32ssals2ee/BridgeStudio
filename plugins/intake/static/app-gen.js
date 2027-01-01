/* intake 前端 · 生图与画风资源检查 */
'use strict';

/* ---------------- 生图 ---------------- */

function loraFieldText(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    var parts = value.map(function (row) {
      if (row === null || row === undefined) return '';
      if (typeof row === 'string') return row;
      if (typeof row === 'object') {
        if (Array.isArray(row.__value__)) return '';
        if (!row.name) return '';
        var weight = row.strength === null || row.strength === undefined ? '1' : String(row.strength);
        return String(row.name) + ':' + weight;
      }
      return String(row);
    });
    return parts.filter(Boolean).join(', ');
  }
  if (typeof value === 'object' && Array.isArray(value.__value__)) return loraFieldText(value.__value__);
  return String(value);
}

function renderGenForm(detail) {
  clear(genForm);
  resetGenUndo();
  genState.fields = [];
  var fields = detail && Array.isArray(detail.fields) ? detail.fields : [];
  if (!fields.length) {
    genForm.appendChild(el('div', 'empty-inline', '这个工作流没有可填的参数。'));
    return;
  }

  fields.forEach(function (field) {
    var key = field && field.key ? String(field.key) : '';
    if (!key) return;
    var type = String(field.type || 'text');
    var value = field.default ?? (key === detail.variant_field ? detail.default_variant : undefined);
    var wrap = el('div', 'gen-field');
    var labelText = String(field.label || key) + (field.stale ? '（图里残留值）' : '');
    var label = el('div', 'field-label', labelText);
    var help = window.BridgeHelp.field(field);
    if (help) label.append(' ', help);
    wrap.appendChild(label);

    var control;
    if (type === 'textarea') {
      control = document.createElement('textarea');
      control.rows = key === 'positive' || key === 'negative' ? 4 : 2;
      control.value = value === null || value === undefined ? '' : String(value);
      control.spellcheck = false;
    } else if (type === 'loras') {
      control = document.createElement('textarea');
      control.rows = 3;
      control.spellcheck = false;
      control.placeholder = '<lora:名:模型权重:CLIP权重> 或 名:权重,名:权重';
      if (!field.virtual && Array.isArray(field.default_items)) {
        const loras = field.default_items.map(row => ({
          name: row.name, model_weight: row.strength, clip_weight: row.clipStrength, active: row.active
        }));
        control.value = LOGIC.groupText({loras});
      } else {
        control.value = loraFieldText(value);
      }
    } else if (type === 'int' || type === 'float' || type === 'seed') {
      control = document.createElement('input');
      // 64 位 seed 超出 JS Number 安全整数范围：seed 用文本输入，保留原始十进制字符串。
      control.type = type === 'seed' ? 'text' : 'number';
      if (type === 'seed') control.inputMode = 'numeric';
      control.step = field.step !== undefined && field.step !== null ? String(field.step) : (type === 'float' ? '0.1' : '1');
      if (field.min !== undefined && field.min !== null) control.min = String(field.min);
      if (field.max !== undefined && field.max !== null) control.max = String(field.max);
      control.value = value === null || value === undefined ? '' : String(value);
    } else if (type === 'select') {
      var options = Array.isArray(field.options) ? field.options.map(value => ({value})) : [];
      if (Array.isArray(field.choices) && field.choices.length) options = field.choices;
      var current = value === null || value === undefined ? '' : String(value);
      if (options.length) {
        control = document.createElement('select');
        options.forEach(function (opt) {
          var node = el('option', null, String(opt.label ?? opt.value));
          node.value = String(opt.value);
          control.appendChild(node);
        });
        if (current && !options.some(opt => String(opt.value) === current)) {
          var extraOpt = el('option', null, current);
          extraOpt.value = current;
          control.insertBefore(extraOpt, control.firstChild);
        }
        control.value = current;
      } else {
        control = document.createElement('input');
        control.type = 'text';
        control.value = current;
        control.spellcheck = false;
        control.placeholder = 'ComfyUI 离线，手填模型名';
      }
    } else if (type === 'bool') {
      control = document.createElement('input');
      control.type = 'checkbox';
      control.checked = !!value;
    } else {
      control = document.createElement('input');
      control.type = 'text';
      control.value = value === null || value === undefined ? '' : String(value);
      control.spellcheck = false;
    }

    control.id = 'gen-f-' + key;
    wrap.appendChild(control);
    genForm.appendChild(wrap);
    const entry = {key, type, control, field, wrap};
    wrap.hidden = !!field.hidden;
    if (type === 'loras') {
      const toggle = el('label','check');
      entry.enabled = el('input');
      entry.enabled.type = 'checkbox';
      entry.enabled.checked = true;
      toggle.append(entry.enabled, el('span','', '启用整组 · ' + key));
      wrap.append(toggle, el('div','hint','每行可写一个 LoRA。行首加 # 停用，删除 # 恢复。'));
    }
    genState.fields.push(entry);
  });
  const mode = genState.fields.find(entry => entry.key === detail.variant_field);
  if (mode) {
    const sync = () => {
      for (const entry of genState.fields) {
        const {field,wrap} = entry;
        entry.inactive = !!field.variants?.length && !field.variants.map(String).includes(mode.control.value);
        wrap.hidden = !!field.hidden || entry.inactive;
      }
    };
    mode.control.addEventListener('change', sync);
    sync();
  }
}

async function loadWorkflowDetail(id) {
  const request = {};
  genState.request = request;
  genState.detail = null;
  genState.fields = [];
  resetGenUndo();
  clear(genForm);
  genWorkflowPill.textContent = '';
  if (!id) {
    setStatus(genStatus, '没有可用工作流。', 'warn');
    return;
  }
  setStatus(genStatus, '加载工作流参数…', 'busy');
  try {
    var detail = await api('/api/workflows?id=' + encodeURIComponent(id));
    if (request !== genState.request || id !== genWorkflow.value) return;
    if (detail?.id !== id) throw Error('工作流已变化，请刷新');
    genState.detail = detail;
    genWorkflowPill.textContent = detail.name || id;
    renderGenForm(genState.detail);
    var description = detail && detail.description ? String(detail.description) : '';
    setStatus(genStatus, description || '参数已载入，可以点「生成」。', 'ok');
  } catch (error) {
    if (request !== genState.request) return;
    genState.detail = null;
    genState.fields = [];
    clear(genForm);
    setStatus(genStatus, '工作流参数加载失败：' + errText(error), 'err');
  }
}

async function loadWorkflows() {
  setStatus(genStatus, '加载工作流列表…', 'busy');
  var data;
  try {
    data = await api('/api/workflows');
  } catch (error) {
    genState.loaded = false;
    setStatus(genStatus, '工作流列表加载失败：' + errText(error), 'err');
    return;
  }
  var list = data && Array.isArray(data.workflows) ? data.workflows : [];
  genState.workflows = list;
  genState.loaded = true;

  var keep = genWorkflow.value;
  clear(genWorkflow);
  if (!list.length) {
    await loadWorkflowDetail('');
    setStatus(genStatus, '框架没有配置任何工作流。', 'warn');
    return;
  }
  list.forEach(function (row) {
    var id = row && row.id ? String(row.id) : '';
    if (!id) return;
    var label = row.name ? String(row.name) : id;
    if (row.default === true) label += '（默认）';
    var option = el('option', null, label);
    option.value = id;
    genWorkflow.appendChild(option);
  });
  var pick = '';
  if (keep && list.some(function (row) { return row && String(row.id) === keep; })) pick = keep;
  else if (data && data.default) pick = String(data.default);
  else pick = String(list[0].id || '');
  genWorkflow.value = pick;
  await loadWorkflowDetail(pick);
}

function ensureWorkflows() {
  if (genState.pending) return genState.pending;
  if (genState.loaded) return Promise.resolve();
  genState.pending = loadWorkflows().then(function (value) {
    genState.pending = null;
    return value;
  }, function (error) {
    genState.pending = null;
    throw error;
  });
  return genState.pending;
}

function readGenField(entry) {
  var control = entry.control;
  if (entry.type === 'bool') return control.checked;
  var raw = String(control.value === null || control.value === undefined ? '' : control.value).trim();
  if (entry.type === 'loras') {
    if (!entry.enabled.checked) return [];
    if (!raw && !entry.target) return undefined;
    // 数组中的每行仍由 registry.parse_lora_specs 解析。空数组显式覆盖默认栈。
    const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    if (entry.field.virtual || lines.length !== 1) return lines;
    return lines[0];
  }
  if (raw === '') return undefined;
  if (entry.type === 'seed') {
    if (!/^-?\d+$/.test(raw)) return undefined;
    // 安全整数内仍发 number；超过 2^53 保留字符串，由后端 int() 精确解析。
    var safe = Number(raw);
    return Number.isSafeInteger(safe) ? safe : raw;
  }
  if (entry.type === 'int') {
    var intValue = Number(raw);
    return isFinite(intValue) ? Math.trunc(intValue) : undefined;
  }
  if (entry.type === 'float') {
    var floatValue = Number(raw);
    return isFinite(floatValue) ? floatValue : undefined;
  }
  return raw;
}

function collectGenParams() {
  var params = {};
  genState.fields.forEach(function (entry) {
    if (entry.wrap.hidden) return;
    var value = readGenField(entry);
    if (value === undefined) return;
    params[entry.key] = value;
  });
  return params;
}

function showProgress(percent, text) {
  genProgressWrap.hidden = false;
  var safe = Math.max(0, Math.min(100, Number(percent) || 0));
  genProgress.style.width = safe + '%';
  genProgressText.textContent = String(text || (safe + '%'));
}

function hideProgress() {
  genProgressWrap.hidden = true;
  genProgress.style.width = '0%';
  genProgressText.textContent = '0%';
}

function jobErrorText(job) {
  var bits = [];
  if (job && job.detail) bits.push(String(job.detail));
  var failure = job && job.failure;
  if (failure && typeof failure === 'object') {
    if (failure.exception_message) bits.push(String(failure.exception_message));
    else if (failure.summary) bits.push(String(failure.summary));
    else if (failure.node_type || failure.node_id) {
      bits.push('节点 ' + String(failure.node_type || '') + (failure.node_id ? '（' + failure.node_id + '）' : ''));
    }
  } else if (failure) {
    bits.push(String(failure));
  }
  if (job && job.hint) bits.push(String(job.hint));
  return bits.filter(Boolean).join(' / ') || '未知原因';
}

function imageRelPath(item) {
  if (!item) return '';
  if (item.type === 'temp' || item.preview === true) return '';
  var url = item.url ? String(item.url) : '';
  if (url) {
    try {
      var parsed = new URL(url, location.origin);
      if (parsed.origin === location.origin) {
        if (parsed.pathname === '/api/image') {
          var value = parsed.searchParams.get('path');
          if (value) return value;
        }
        return '';
      }
    } catch (error) {
      /* 继续用字段兜底 */
    }
  }
  if (item.path) return String(item.path);
  var sub = item.subfolder ? String(item.subfolder).replace(/^\/+|\/+$/g, '') : '';
  var file = item.filename ? String(item.filename) : '';
  if (file) return sub ? sub + '/' + file : file;
  return '';
}

async function importPath(path, targets, button) {
  if (!path) {
    toast('没有可导入的路径', 'warn');
    return;
  }
  if (button) button.disabled = true;
  try {
    var data = await api('/api/intake/import', { method: 'POST', body: { path: path, targets: targets } });
    if (data.asset) {
      const status = LOGIC.archiveStatus(data);
      invalidateLibraries();
      return toast(status.message, status.kind);
    }
    var results = data && Array.isArray(data.results) ? data.results : [];
    var addedCount = results.filter(function (row) {
      return row && row.ok && !row.skipped && !row.updated;
    }).length;
    var dup = results.filter(function (row) { return row && row.duplicate; })[0];
    var changed = results.filter(function (row) { return row && row.updated; })[0];
    if (addedCount) {
      toast('已导入' + targetLabel(targets[0]) + '（' + addedCount + ' / ' + results.length + '）', 'ok');
      invalidateLibraries();
    } else if (changed) {
      toast(changed.message || '已存在，仅补上缺失样图', 'warn');
      invalidateLibraries();
    } else if (dup) {
      toast(dup.message || '与现有库完全一致，已跳过录入', 'warn');
    } else {
      var first = results[0] || {};
      toast('导入失败：' + (first.error || '没有成功的目标'), 'err');
    }
  } catch (error) {
    toast('导入失败：' + errText(error), 'err');
  } finally {
    if (button) button.disabled = false;
  }
}

function genImageCard(item) {
  var rel = imageRelPath(item);
  var name = item && (item.name || item.filename)
    ? String(item.name || item.filename)
    : (rel ? baseName(rel) : '图片');
  var rawUrl = item && item.url ? String(item.url) : '';
  var url = rel ? '/api/image?path=' + encodeURIComponent(rel)
    : (rawUrl && typeof safePreviewUrl === 'function' ? safePreviewUrl(rawUrl) : rawUrl);
  var noLocalHint = '临时预览或远端输出没有本地路径，无法导入/下载';

  var card = el('article', 'gen-image');
  var thumb = el('div', 'gen-thumb');
  if (url) {
    var img = document.createElement('img');
    img.alt = name;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = withToken(url);
    img.addEventListener('error', function () {
      if (img.parentNode) img.parentNode.removeChild(img);
      thumb.appendChild(el('span', 'thumb-fallback', '预览加载失败'));
    });
    thumb.appendChild(img);
  } else {
    thumb.appendChild(el('span', 'thumb-fallback', '无预览'));
  }
  card.appendChild(thumb);

  var main = el('div', 'gen-image-main');
  main.appendChild(el('div', 'gen-image-name', name));
  if (rel) main.appendChild(el('div', 'gen-image-path', rel));

  var actions = el('div', 'style-actions');
  var styleBtn = el('button', 'btn primary', '导入画风库');
  styleBtn.type = 'button';
  if (!rel) { styleBtn.disabled = true; styleBtn.title = noLocalHint; }
  styleBtn.addEventListener('click', function () { importPath(rel, ['style'], styleBtn); });
  actions.appendChild(styleBtn);

  var promptBtn = el('button', 'btn', '导入提示词库');
  promptBtn.type = 'button';
  if (!rel) { promptBtn.disabled = true; promptBtn.title = noLocalHint; }
  promptBtn.addEventListener('click', function () { importPath(rel, ['prompt'], promptBtn); });
  actions.appendChild(promptBtn);

  var previewBtn = el('button', 'btn', '预览');
  previewBtn.type = 'button';
  previewBtn.addEventListener('click', function () {
    if (!url) { toast('这张图没有可用地址', 'warn'); return; }
    openPreview(withToken(url), name, 'task', previewBtn);
  });
  actions.appendChild(previewBtn);

  var downloadBtn = el('button', 'btn', '下载');
  downloadBtn.type = 'button';
  if (!rel) { downloadBtn.disabled = true; downloadBtn.title = noLocalHint; }
  downloadBtn.addEventListener('click', function () {
    if (!rel) { toast('这张图没有可用路径', 'warn'); return; }
    downloadViaFetch('/api/intake/export?kind=image&path=' + encodeURIComponent(rel), name);
  });
  actions.appendChild(downloadBtn);

  main.appendChild(actions);
  card.appendChild(main);
  return card;
}

function finishGen(message, kind, badge) {
  genState.running = false;
  genState.pollSeq += 1;            /* 让在途轮询失效 */
  clearTimeout(genState.timer);
  genState.timer = 0;
  genRun.disabled = false;
  genResultStatus.textContent = badge || (kind === 'err' ? '失败' : (kind === 'warn' ? '中断' : '完成'));
  setStatus(genStatus, message, kind);
}

function schedulePoll(seq, promptId) {
  clearTimeout(genState.timer);
  if (window.BridgeSDK && window.BridgeSDK.isAuthLost && window.BridgeSDK.isAuthLost()) {
    finishGen('登录已过期，请重新登录。', 'err');
    return;
  }
  genState.timer = setTimeout(function () { pollGen(seq, promptId); }, document.hidden ? 15000 : POLL_INTERVAL);
}

async function pollGen(seq, promptId) {
  if (seq !== genState.pollSeq) return;
  genState.pollCount += 1;

  try {
    var progressInfo = await api('/api/progress?id=' + encodeURIComponent(promptId) + '&preview=0');
    if (seq !== genState.pollSeq) return;
    var percent = progressInfo && isFinite(Number(progressInfo.percent)) ? Number(progressInfo.percent) : 0;
    var stateText = progressInfo && progressInfo.state ? String(progressInfo.state) : 'unknown';
    var nodeText = progressInfo && progressInfo.node ? String(progressInfo.node) : '';
    showProgress(percent, percent.toFixed(1) + '% · ' + stateText + (nodeText ? ' · ' + nodeText : ''));
  } catch (error) {
    /* 进度是尽力而为的展示，失败不影响终态判定 */
  }

  var job = null;
  try {
    job = await api('/api/job?id=' + encodeURIComponent(promptId));
  } catch (error) {
    if (seq !== genState.pollSeq) return;
    if (error && (error.status === 401 || error.code === 'unauthorized')) {
      finishGen('登录已过期，请重新登录。', 'err');
      return;
    }
    if (error.code === 'comfy_down' || error.status === 503) {
      hideProgress();
      finishGen('ComfyUI 离线：' + errText(error), 'err');
      return;
    }
    schedulePoll(seq, promptId);
    return;
  }
  if (seq !== genState.pollSeq) return;

  var status = job && job.status ? String(job.status) : 'unknown';
  if (status === 'done') {
    var images = job && Array.isArray(job.images) ? job.images : [];
    showProgress(100, '100%');
    genState.running = false;
    genState.pollSeq += 1;
    clearTimeout(genState.timer);
    genState.timer = 0;
    genRun.disabled = false;
    genResultStatus.textContent = images.length ? '完成 · ' + images.length + ' 张' : '完成（无图）';
    setStatus(genStatus, images.length ? '生成完成：可导入画风库 / 提示词库，或预览、下载。' : '任务完成但没有返回图片。', images.length ? 'ok' : 'warn');
    clear(genResultBody);
    if (!images.length) {
      genResultBody.appendChild(el('div', 'empty-inline', '没有返回图片。'));
      return;
    }
    images.forEach(function (row) { genResultBody.appendChild(genImageCard(row)); });
    return;
  }
  if (status === 'error') {
    hideProgress();
    finishGen('生成失败：' + jobErrorText(job), 'err');
    return;
  }
  if (status === 'cancelled') {
    hideProgress();
    finishGen('任务已取消。', 'warn');
    return;
  }

  genResultStatus.textContent = status === 'running' ? '生成中' : (status === 'queued' ? '排队中' : '等待中');
  setStatus(genStatus, '任务 ' + status + '（第 ' + genState.pollCount + ' 次轮询）', 'busy');
  if (genState.pollCount >= POLL_LIMIT) {
    hideProgress();
    finishGen('轮询超时（约 10 分钟），任务可能仍在跑：' + promptId, 'warn');
    return;
  }
  schedulePoll(seq, promptId);
}

async function runGen() {
  if (genState.running) return;
  if (styleCheckBusy) return setStatus(genStatus, '正在核对画风，请稍后生成。', 'warn');
  var workflow = genWorkflow.value;
  if (!workflow) {
    setStatus(genStatus, '先选一个工作流。', 'warn');
    return;
  }
  if (genState.detail?.id !== workflow || !genState.fields.length || genState.pending) {
    setStatus(genStatus, '工作流参数还没载入，稍后再点生成。', 'warn');
    return;
  }
  if (genState.fields.some(entry => !entry.wrap.hidden && entry.target && entry.target !== genLoraTarget(entry.field))) {
    return setStatus(genStatus, '工作流模式切换后 LoRA 目标已变化，请切回原模式或重新载入。', 'warn');
  }
  var params = collectGenParams();

  genState.running = true;
  genState.pollCount = 0;
  genState.promptId = '';
  genState.pollSeq += 1;
  var seq = genState.pollSeq;
  genRun.disabled = true;
  clear(genResultBody);
  genResultStatus.textContent = '提交中';
  showProgress(0, '提交中…');
  setStatus(genStatus, '提交生成任务…', 'busy');

  var data;
  try {
    data = await api('/api/run', { method: 'POST', body: { workflow: workflow, params: params } });
  } catch (error) {
    hideProgress();
    finishGen('提交失败：' + errText(error), 'err', '失败');
    return;
  }
  var promptId = data && data.prompt_id ? String(data.prompt_id) : '';
  if (!promptId) {
    hideProgress();
    finishGen('提交成功但没拿到 prompt_id。', 'err', '失败');
    return;
  }
  genState.promptId = promptId;
  genResultStatus.textContent = '排队中';
  setStatus(genStatus, '已提交：' + promptId + '，正在轮询进度…', 'ok');
  pollGen(seq, promptId);
}

function genLoraTarget(field) {
  const detail = genState.detail;
  const mode = genState.fields.find(entry => entry.key === detail.variant_field);
  const target = field.targets?.[mode?.control.value || detail.default_variant];
  const node = String(target?.node || field.node || '').trim();
  const input = target?.input || field.input;
  if (!node || !['loras','lora_name'].includes(input) || field.lora_draft_error) return '';
  return JSON.stringify([node,input]);
}

function genGroupText(group) {
  return group.stack.map(row => {
    if (!row.name?.trim() || /[:<>\r\n]/.test(row.name) || !Number.isFinite(row.strength) || !Number.isFinite(row.clipStrength)) {
      throw Error('画风中的 LoRA 名称或权重无法写入，请核对档案。');
    }
    const tag = LOGIC.groupText({loras:[{
      name:row.name, model_weight:row.strength, clip_weight:row.clipStrength
    }]});
    return (row.active ? '' : '# ') + tag;
  }).join('\n');
}

function genSnapshot(entry) {
  return {value:entry.control.value, enabled:entry.enabled?.checked, target:entry.target};
}

function writeGenField(entry, {value,enabled,target}) {
  const control = entry.control;
  if (control.options && !Array.from(control.options).some(option => option.value === value)) {
    const option = el('option','',value);
    option.value = value;
    control.append(option);
  }
  control.value = value;
  if (entry.enabled) {
    entry.enabled.checked = enabled;
    entry.target = target;
  }
}

function resetGenUndo() {
  genState.undoStyle = null;
  clear(byId('gen-style-advice'));
  byId('gen-undo-style').hidden = true;
}

function undoGenStyle() {
  const changes = genState.undoStyle;
  if (!changes || styleCheckBusy) return;
  if (changes.some(({entry,after}) => entry.wrap.hidden || (after.target && after.target !== genLoraTarget(entry.field)))) {
    return setStatus(genStatus,'请切回载入画风时的模式再撤回。','warn');
  }
  if (changes.some(({entry,after}) => JSON.stringify(genSnapshot(entry)) !== JSON.stringify(after)) &&
      !window.confirm('已编辑载入的字段。撤回会还原这些字段，继续吗？')) return;
  for (const {entry,before} of changes) writeGenField(entry,before);
  resetGenUndo();
  setStatus(genStatus,'已撤回画风载入。','ok');
}

// 直开页用当前表单承接与嵌入页相同的档案补丁，不写入宿主创作草稿。
function beginGenArchive(item) {
  const {detail, fields:entries} = genState;
  if (!detail || genState.pending || detail.id !== genWorkflow.value) throw Error('请先载入工作流参数。');
  const visible = entries.filter(entry => !entry.wrap.hidden);
  const byKey = new Map(visible.map(entry => [entry.key,entry]));
  if (new Set(entries.map(entry => entry.key)).size !== entries.length) throw Error('工作流存在重复字段，请核对后再载入。');
  const prompt = detail.prompt_slot || 'positive', negative = detail.negative_slot || 'negative';
  const groups = [], targets = new Set();
  for (const entry of entries) {
    const {field,key,type} = entry;
    if (type !== 'loras' || entry.inactive) continue;
    const target = genLoraTarget(field);
    if (target && targets.has(target)) throw Error('当前 LoRA 组的目标重复，请核对工作流。');
    targets.add(target);
    if (field.hidden || field.lora_model_only || !target || !key.trim() ||
        (field.virtual && !key.startsWith('studio_loras_')) ||
        ['__proto__','prototype','constructor','negative',prompt,negative].includes(key)) continue;
    groups.push({key,label:field.label && field.label !== key ? field.label + ' · ' + key : key});
  }
  if (item.groups.some(group => group.loras.length) && !groups.length) {
    throw Error('当前模式没有可用的双路 LoRA 目标组，请核对工作流。');
  }
  if (prompt === negative && (item.positive || item.negative)) throw Error('正向和负向指向同一字段，请核对工作流。');
  const snapshot = () => JSON.stringify(entries.map(entry => [genSnapshot(entry),entry.control.checked]));
  const before = snapshot();
  const view = genState.view;
  const current = () => view === genState.view && entries === genState.fields && detail === genState.detail && !genState.pending &&
    detail.id === genWorkflow.value && byId('panel-gen').classList.contains('active') && before === snapshot();
  const fixed = visible.filter(entry => !['text','textarea','string'].includes(entry.type)).map(entry => entry.key);
  function applyArchive({params,loraDrafts = {}}) {
    if (!current()) throw Error('生图表单已变化，请重新载入画风。');
    const changes = [];
    for (const [key,value] of Object.entries(params)) {
      const entry = byKey.get(key);
      if (!entry || !['text','textarea','string','select'].includes(entry.type)) throw Error('无法写入字段 · ' + key);
      changes.push({entry, before:genSnapshot(entry), after:{value}});
    }
    for (const [key,group] of Object.entries(loraDrafts)) {
      if (!groups.some(field => field.key === key)) throw Error('LoRA 目标组已变化，请重新载入。');
      const entry = byKey.get(key);
      if (entry.field.virtual && group.stack.length > 128) throw Error('每个临时 LoRA 组最多支持 128 行。');
      const after = {value:genGroupText(group), enabled:group.active !== false, target:genLoraTarget(entry.field)};
      changes.push({entry, before:genSnapshot(entry), after});
    }
    for (const {entry,after} of changes) writeGenField(entry,after);
    genState.undoStyle = changes;
    clear(byId('gen-style-advice'));
    byId('gen-undo-style').hidden = false;
    setStatus(genStatus, '画风已载入 · ' + styleLabel(item) + ' → ' + changes.map(c => c.entry.key).join(' / '), 'ok');
  }
  return {form:true, workflow:detail.id, prompt, negative, groups, fields:visible.map(entry => entry.field),
    advice:byId('gen-style-advice'), model:detail.model_slot,
    params:collectGenParams(), fixed, loraGroups:1, current, applyArchive,
    reportError:message => setStatus(genStatus,message,'err'),
    cancel:() => setStatus(genStatus,'已取消本次画风载入。','warn')};
}

/* ---------------- 画风本地资源检查 / 替换弹窗 ---------------- */

function styleLabel(item) {
  return String((item && (item.title || item.file)) || '画风');
}

async function fetchStyleCheck(item) {
  var file = item && item.file ? String(item.file) : '';
  var path = item && item.path ? String(item.path) : '';
  if (!file && !path) return null;
  var query = 'file=' + encodeURIComponent(file);
  if (path) query += '&path=' + encodeURIComponent(path);
  return api('/api/intake/style-check?' + query);
}

function closeStyleCheck(result) {
  if (styleCheckModal) styleCheckModal.hidden = true;
  var resolve = styleCheckState.resolve;
  styleCheckState = { item: null, check: null, resolve: null };
  if (resolve) resolve(result || { action: 'cancel' });
}

function styleCheckRow(kind, name, meta, candidates, skipValue, skipLabel) {
  var row = el('div', 'style-check-row');
  row.setAttribute('data-kind', kind);
  row.setAttribute('data-name', name || '');
  row.appendChild(el('div', 'style-check-name', name || '（未命名）'));
  if (meta) row.appendChild(el('div', 'style-check-meta', meta));

  var select = document.createElement('select');
  var skip = el('option', null, skipLabel);
  skip.value = skipValue;
  select.appendChild(skip);
  (candidates || []).forEach(function (value) {
    var option = el('option', null, String(value));
    option.value = String(value);
    select.appendChild(option);
  });
  if (candidates && candidates.length) select.value = String(candidates[0]);
  else select.value = skipValue;
  row.appendChild(select);
  if (!candidates || !candidates.length) {
    row.appendChild(el(
      'div',
      'style-check-meta',
      kind === 'model' ? '本地没有可替换底模，可保留当前值。' : '本地没有可替换 LoRA，可跳过该项。'
    ));
  }
  return row;
}

function openStyleCheck(item, check) {
  styleCheckState.item = item;
  styleCheckState.check = check;
  if (styleCheckFile) styleCheckFile.textContent = String(item.file || '');
  if (styleCheckIntro) {
    styleCheckIntro.textContent = '画风「' + styleLabel(item) + '」有 ' + String(check.missing_count || 0)
      + ' 项本地缺失。逐项选择替换，或点「不使用该画风」保持当前参数不变。';
  }
  clear(styleCheckBody);
  (check.missing_loras || []).forEach(function (row) {
    var weight = row.model_weight === null || row.model_weight === undefined
      ? '' : ('权重 ' + String(row.model_weight));
    styleCheckBody.appendChild(styleCheckRow(
      'lora', row.name, weight, row.candidates, '__skip__', '不使用（跳过该 LoRA）'
    ));
  });
  if (check.model_checked && !check.model_local) {
    styleCheckBody.appendChild(styleCheckRow(
      'model', check.model, '底模本地缺失', check.model_candidates, '__keep__', '保留工作流当前底模'
    ));
  }
  if (styleCheckStatus) {
    var notes = [];
    if (!check.checked) {
      notes.push('本地清单不可用，未做检查。');
    } else {
      if (!check.lora_checked && check.active_lora_count) notes.push('LoRA 清单不可用，未检查 LoRA');
      if (check.model && !check.model_checked) notes.push('底模清单不可用，未检查底模');
    }
    styleCheckStatus.textContent = notes.join('；');
  }
  if (styleCheckModal) styleCheckModal.hidden = false;
  styleCheckCancel?.focus();
  return new Promise(function (resolve) {
    styleCheckState.resolve = resolve;
  });
}

function applyStyleCheckDecisions() {
  var decisions = { loras: Object.create(null), model: '' };
  var rows = styleCheckBody ? styleCheckBody.querySelectorAll('.style-check-row') : [];
  Array.prototype.forEach.call(rows, function (row) {
    var select = row.querySelector('select');
    if (!select) return;
    var value = String(select.value || '');
    if (row.getAttribute('data-kind') === 'model') decisions.model = value;
    else decisions.loras[row.getAttribute('data-name') || ''] = value;
  });
  closeStyleCheck({ action: 'apply', decisions: decisions });
}

function styleWithDecisions(item, decisions) {
  var choices = (decisions && decisions.loras) || Object.create(null);
  var groups = (item.groups || []).map(function (group) {
    var rows = [];
    (group.loras || []).forEach(function (row) {
      var pick = group.active === false || row.active === false ? null : choices[row.name];
      if (pick === '__skip__') return;
      var copy = {};
      Object.keys(row).forEach(function (key) { copy[key] = row[key]; });
      if (pick && pick !== '__keep__' && pick !== row.name) {
        copy.name = pick;
        delete copy.version;
      }
      rows.push(copy);
    });
    var next = {};
    Object.keys(group).forEach(function (key) { next[key] = group[key]; });
    next.loras = rows;
    return next;
  });
  var out = {};
  Object.keys(item).forEach(function (key) { out[key] = item[key]; });
  out.groups = groups;
  return out;
}

function findModelField(currentModel, replacement) {
  const keys = ['unet','model','ckpt','checkpoint','model_name','base_model'];
  const fields = genState.fields.filter(entry => entry.type === 'select' && !entry.wrap.hidden);
  const models = fields.filter(entry => keys.includes(entry.key.toLowerCase()) ||
    Array.from(entry.control.options || []).some(option => option.value === replacement ||
      (currentModel && option.value === currentModel)));
  if (models.length > 1) throw Error('当前工作流有多个底模，请先明确主模型映射。');
  return models[0];
}

async function previewArchive(item, source) {
  const embedded = MODE === 'embedded';
  if (embedded && !window.parent.beginRecipeDraft) throw Error('请从本机管理员工作台打开画风库');
  const draft = embedded ? window.parent.beginRecipeDraft(document) : beginGenArchive(item);
  const active = () => draft.current() && (!source || source.isConnected &&
    !source.closest('[hidden], details:not([open]), .panel:not(.active)'));
  let check, warning, replacement;
  try {
    check = await fetchStyleCheck(item);
  } catch (error) {
    warning = '本地资源检查失败，请核对后再应用 · ' + errText(error);
  }
  if (!active()) {
    if (!embedded) setStatus(genStatus,'生图表单已变化，请重新载入画风。','warn');
    return;
  }
  // 检查接口返回整份档案。单独载入时只询问所选阶段，同名行沿用一次选择。
  const names = new Set(item.groups.filter(group => group.active !== false)
    .flatMap(group => group.loras.filter(row => row.active !== false).map(row => row.name)));
  if (!warning && ((!check?.lora_checked && names.size) || (item.model && !check?.model_checked))) {
    warning = '本地清单不完整，请核对所用模型和 LoRA。';
  }
  if (check?.has_missing) {
    const missing = check.missing_loras.filter(row => names.delete(row.name));
    const count = missing.length + (check.model_checked && !check.model_local ? 1 : 0);
    if (count) {
      const result = await openStyleCheck(item, {...check,missing_loras:missing,missing_count:count});
      if (result.action !== 'apply' || !active()) {
        if (!embedded) setStatus(genStatus,'已取消本次画风载入。','warn');
        return;
      }
      item = styleWithDecisions(item, result.decisions);
      if (result.decisions.model !== '__keep__') replacement = result.decisions.model;
      if (!embedded && replacement) draft.model = findModelField(check.model,replacement)?.key;
    }
  }
  await RecipeDraft.archive(draft, item, replacement, warning);
}

async function applyStyleWithCheck(item, source) {
  if (!item || styleCheckBusy) return;       // 在途请求 / 弹窗打开中：不重复发起
  styleCheckBusy = true;
  try {
    if (IS_STANDALONE) return toast('独立模式不支持生图（没有框架 / ComfyUI）','warn');
    if (MODE === 'frame') setStatus(genStatus,'请核对画风和目标字段。','');
    await previewArchive(item,source);
  } catch (error) {
    if (MODE === 'embedded') toast(errText(error),'err');
    else setStatus(genStatus,errText(error),'err');
  } finally {
    styleCheckBusy = false;
  }
}

async function styleToGen(item, source) {
  if (IS_STANDALONE) {
    toast('独立模式不支持生图（没有框架 / ComfyUI）', 'warn');
    return;
  }
  if (MODE === 'embedded') return applyStyleWithCheck(item, source);
  selectTab('gen');
  if (!genState.loaded || genState.pending) await ensureWorkflows();
  if (!genState.loaded || !byId('panel-gen').classList.contains('active')) return;
  await applyStyleWithCheck(item);
}

async function openStylePicker() {
  try {
    const data = await api('/api/intake/styles?limit=200');
    genStyles = data.items.map(LOGIC.archiveStyle).flatMap(item => {
      const stages = LOGIC.stageChoices(item);
      return stages.length > 1 ? [item,...stages] : stages;
    });
  } catch (error) {
    setStatus(genStatus, '画风加载失败：' + errText(error), 'err');
    return;
  }
  clear(genStyleSelect);
  if (!genStyles.length) {
    setStatus(genStatus, '画风库为空：先入库一张带元数据的图。', 'warn');
    return;
  }
  genStyles.forEach(function (item, index) {
    var label = String(item.title || item.file || ('画风 ' + (index + 1)));
    if (item.model) label += ' · ' + String(item.model);
    var option = el('option', null, label);
    option.value = String(index);
    genStyleSelect.appendChild(option);
  });
  genStyleSelect.hidden = false;
  genStyleApply.hidden = false;
  setStatus(genStatus, '选一个画风，点「载入选中画风」。', '');
}

async function applyPickedStyle() {
  var index = Number(genStyleSelect.value);
  var item = genStyles[index];
  if (!item) {
    setStatus(genStatus, '没有选中画风。', 'warn');
    return;
  }
  await applyStyleWithCheck(item);
  genStyleSelect.hidden = true;
  genStyleApply.hidden = true;
}
