// ---------- LoRA ----------
function loraWeightValue(value, fallback=0){
  if(value === '' || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function openDefaultLora(){
  return loadStack(state.defaultLoraWorkflows.has(state.wf) ? state.wf : null);
}

function showDefaultLoraEditor(visible){
  $('#defaultLoraEditor').hidden = !visible;
  $('#loraPresetApply').hidden = $('#loraPresetSave').hidden = !visible;
  $('#loraPresetApply').disabled = $('#loraPresetDel').disabled = true;
  $('#loraPresetSel').replaceChildren();
}

let stackRequest = 0;
async function loadStack(wf){
  const request = ++stackRequest;
  const current = () => request === stackRequest && wf === state.loraWf;
  const hint = $('#defaultLoraHint');
  const jump = $('#jumpInlineLora');
  state.loraWf = wf;
  state.stack = [];
  loraSearchSeq++;
  loraPresetRequest++;
  showDefaultLoraEditor(false);
  $('#loraResults').replaceChildren();
  $('#stack').replaceChildren();
  jump.hidden = !!wf;
  jump.onclick = () => {
    window.agentBridgePanels.openTab('gen');
    document.querySelector('[data-jump="loraCard"]')?.click();
  };
  document.querySelectorAll('#loraWfChips .chip').forEach(c=>{
    c.classList.toggle('active', c.dataset.id === wf);
    c.setAttribute('aria-pressed', String(c.dataset.id === wf));
  });
  if(!wf){
    hint.textContent = state.defaultLoraWorkflows.size
      ? '请选择要保存默认 LoRA 的工作流。'
      : '当前工作流仅支持在出图参数中临时调整 LoRA。已有预设可在下方管理。';
    if(!state.wf) hint.textContent = '添加支持默认 LoRA 的工作流后即可应用预设。';
    return loadPresets('lora', null);
  }
  const target = state.defaultLoraWorkflows?.get(wf) || wf;
  hint.textContent = '正在读取「' + target + '」的默认 LoRA…';
  await writes;
  if(!current()) return;
  let d;
  try{
    d = await api('/api/lora?wf=' + encodeURIComponent(wf));
  }catch(e){
    if(!current()) return;
    state.loraWf = null;
    hint.textContent = e.message;
    return loadPresets('lora', null);
  }
  if(!current()) return;
  writes = Promise.resolve(true);
  hint.textContent = '';
  $('#loraTargetName').textContent = target;
  $('#savedState').textContent = '修改后自动保存到此工作流';
  showDefaultLoraEditor(true);
  state.stack = (d.items||[]).map(x => {
    const strength = loraWeightValue(x.strength, 0);
    const clipSource = x.clipStrength !== undefined && x.clipStrength !== null ? x.clipStrength : x.strength;
    return {
      name: x.name,
      strength,
      clipStrength: loraWeightValue(clipSource, strength),
      active: x.active !== false
    };
  });
  renderStack();
  return loadPresets('lora', wf);
}

function renderStack(){
  const host = $('#stack');
  if(!Array.isArray(state.stack)) state.stack = [];
  $('#stackCount').textContent = state.stack.length + ' 个';
  if(!state.stack.length){ host.innerHTML = '<div class="hint">尚未添加默认 LoRA</div>'; return; }
  host.innerHTML = state.stack.map((it,i) =>
    `<div class="loraitem" draggable="true" data-i="${i}">
       <span class="drag" style="cursor:grab;color:var(--dim);padding:0 2px">⠿</span>
       <input type="checkbox" data-role="active" ${it.active?'checked':''} style="width:auto">
       <span class="nm" title="${esc(it.name)}" style="${it.active?'':'opacity:.45'}">${esc(it.name)}</span>
       <label class="st">Model<input type="number" data-role="strength" aria-label="Model 权重" value="${esc(it.strength ?? '')}" step="0.05" style="width:68px;display:block"></label>
       <label class="st">CLIP<input type="number" data-role="clipStrength" aria-label="CLIP 权重" value="${esc(it.clipStrength ?? '')}" step="0.05" style="width:68px;display:block"></label>
       <button class="x" data-role="del">✕</button>
     </div>`).join('');
  host.querySelectorAll('.loraitem').forEach(el => {
    const i = +el.dataset.i;
    el.querySelector('[data-role=active]').onchange = e => {
      state.stack[i].active = e.target.checked; renderStack(); saveStack();
    };
    for(const role of ['strength','clipStrength']){
      el.querySelector(`[data-role=${role}]`).onchange = e => {
        if(!setStackWeight(i, role, e.target.value)){
          e.target.value = String(state.stack[i][role] ?? '');
          return;
        }
        saveStack();
      };
    }
    el.querySelector('[data-role=del]').onclick = () => {
      state.stack.splice(i,1); renderStack(); saveStack();
    };
    el.ondragstart = e => { e.dataTransfer.setData('text/plain', String(i)); e.dataTransfer.effectAllowed='move'; };
    el.ondragover = e => { e.preventDefault(); el.style.borderColor='var(--accent)'; };
    el.ondragleave = () => { el.style.borderColor='transparent'; };
    el.ondrop = e => {
      el.style.borderColor='transparent';
      if(e.dataTransfer.files?.length) return;
      e.preventDefault();
      const from = +e.dataTransfer.getData('text/plain');
      if(isNaN(from) || from===i) return;
      const moved = state.stack.splice(from,1)[0];
      state.stack.splice(i,0,moved);
      renderStack(); saveStack();
    };
  });
}

function stackPayload(items){
  if(!Array.isArray(items)) throw new Error('LoRA 栈格式不正确');
  if(items.length > 128) throw new Error('LoRA 栈条数不合法（最多 128 条）');
  return items.map(it => {
    const strength = Number(it.strength);
    const clip = Number(it.clipStrength);
    if(!Number.isFinite(strength) || !Number.isFinite(clip)) throw new Error('LoRA 权重必须是有限数值');
    return {name: it.name, strength, clipStrength: clip, active: it.active !== false};
  });
}

function setStackWeight(i, role, raw){
  const item = state.stack && state.stack[i];
  if(!item) return false;
  const text = String(raw ?? '').trim();
  const n = text === '' ? NaN : Number(text);
  if(!Number.isFinite(n)){
    toast('LoRA 权重必须是有限数值');
    return false;
  }
  item[role] = n;
  return true;
}

let writes = Promise.resolve(true);
function saveStack(){
  const workflow = state.loraWf;
  if(!workflow) return Promise.resolve();
  let items;
  try{
    items = stackPayload(state.stack);
  }catch(e){
    $('#savedState').textContent = '未保存';
    toast(e.message);
    writes = writes.then(() => false);
    return writes;
  }
  const body = JSON.stringify({workflow, action:'stack', items});
  $('#savedState').textContent = '保存中…';
  const pending = writes.then(()=>api('/api/lora', {method:'POST', body}));
  const settled = pending.then(()=>{
    if(writes===settled && workflow===state.loraWf){
      $('#savedState').textContent = '已保存';
      if(workflow===state.wf && !state.loraDirty) refreshWfDetail();
    }
    return true;
  }, error=>{
    if(writes===settled && workflow===state.loraWf) $('#savedState').textContent = '未保存';
    toast(error.message);
    return false;
  });
  writes = settled;
  return settled;
}

let loraSearchSeq = 0;
async function searchLora(offset=0){
  if(!Number.isInteger(offset)) offset=0;
  const seq = ++loraSearchSeq;
  const g = $('#loraSearch').value.trim();
  let d;
  try{
    d = await api('/api/lora-list?grep=' + encodeURIComponent(g)+'&offset='+offset+'&limit=80');
  }catch(e){
    if(seq === loraSearchSeq) $('#loraResults').innerHTML = '<div class="hint">' + esc(e.message) + '</div>';
    return;
  }
  if(seq !== loraSearchSeq) return;
  const inStack = loraSearchKeys(state.stack);
  const items = (d.items||[]).slice(0, 80);
  $('#loraResults').innerHTML = items.map(i => {
    const name = loraSearchName(i);
    const has = inStack(name);
    return `<div class="loraitem">
      <span class="nm">${esc(i.name)}<div class="hint">${esc(i.dir||'')}</div></span>
      <button data-name="${esc(name)}" ${has?'disabled':''}>${has?'已在栈':'添加'}</button>
    </div>`;
  }).join('') || '<div class="hint">没找到</div>';
  loraPages($('#loraResults'),d.count||0,offset,80,searchLora);
  $('#loraResults').querySelectorAll('button[data-name]').forEach(b => {
    b.onclick = async () => {
      if(seq !== loraSearchSeq || !state.loraWf || b.disabled) return;
      if(state.stack.length >= 128) return toast('每组最多 128 条 LoRA');
      b.disabled = true;
      state.stack.push({name: b.dataset.name, strength: 0.7, clipStrength: 0.7, active: true});
      renderStack();
      const saved = await saveStack();
      if(seq !== loraSearchSeq) return;
      if(saved) toast('已添加 ' + b.dataset.name);
      await searchLora(offset);
    };
  });
}

// ---------- 预设 ----------
// Use the saved entry, never apply the preset just to see its translation.
let promptPresetRequest=0;
let loraPresetRequest=0;
let promptJumpHandled=false;
function attachPromptTools(items){
  const A=window.BridgeAnnotations, select=$('#promptPresetSel');
  if(!A || !select)return;
  let host=$('#promptNotes');
  if(!host){
    host=document.createElement('div');host.id='promptNotes';
    select.parentElement.after(host);
  }
  const render=()=>{
    // The option value is still the name for the native apply/delete APIs.
    const preset=items[select.selectedIndex];
    host.replaceChildren();host.hidden=!preset;
    if(!preset)return;
    const slot=document.createElement('div');host.append(slot);
    A.mount(slot,{
      type:'preset',id:A.key(preset.workflow||'',preset.name),title:preset.name,
      getText:async()=>{
        const d=await api('/api/presets?type=prompt&name='+encodeURIComponent(preset.name));
        if((d.preset?.workflow||'')!==(preset.workflow||''))throw new Error('预设已更新，请重新选择');
        return [d.preset.positive,d.preset.negative].filter(Boolean).join('\n');
      },onJump:()=>select.focus()
    });
  };
  select.onchange=render;
  // Resolve against the loaded records before mounting any tools, not by name in the DOM.
  const jump=!promptJumpHandled && A.target?.();
  if(jump?.type==='preset'){
    promptJumpHandled=true;
    const index=items.findIndex(p=>A.key(p.workflow||'',p.name)===jump.id);
    select.selectedIndex=index;
    if(index<0) toast('原预设已删除或所属工作流已变更，请重新选择');
    else {
      const details=select.closest('details');
      if(details) details.open=true;
      globalThis.ComposerLayout?.reveal('promptPresets');
      select.scrollIntoView({block:'center'});select.focus();
    }
  }
  render();
}

async function loadPresets(kind, wf){
  const requestId = kind==='prompt' ? ++promptPresetRequest : ++loraPresetRequest;
  const current = () => kind==='prompt' ? requestId===promptPresetRequest : requestId===loraPresetRequest;
  const sel = kind === 'lora' ? '#loraPresetSel' : '#promptPresetSel';
  const applySel = kind === 'lora' ? '#loraPresetApply' : '#promptPresetApply';
  try{
    const d = await api('/api/presets?type=' + kind + (wf ? '&wf=' + encodeURIComponent(wf) : ''));
    if(!current()) return;
    const items = d.items || [];
    $(sel).innerHTML = items.length
      ? items.map(p => `<option value="${esc(p.name)}">${esc(p.name)}${p.workflow?' · '+esc(p.workflow):''}</option>`).join('')
      : '<option value="">（没有预设）</option>';
    const applyBtn = $(applySel);
    if(applyBtn){
      const hasWf = wf === undefined || wf === null
        ? (typeof state !== 'undefined' && !!currentWf(kind))
        : !!wf;
      applyBtn.disabled = !items.length || !hasWf;
      if(kind==='prompt' && $('#promptPresetReview')) $('#promptPresetReview').disabled=applyBtn.disabled;
    }
    if(kind==='lora') $('#loraPresetDel').disabled = !items.length;
    if(kind==='prompt') attachPromptTools(items);
  }catch(e){
    if(!current()) return;
    $(sel).innerHTML = '<option value="">（加载失败）</option>';
    const applyBtn = $(applySel);
    if(applyBtn) applyBtn.disabled = true;
    if(kind==='prompt' && $('#promptPresetReview')) $('#promptPresetReview').disabled=true;
    if(kind==='lora') $('#loraPresetDel').disabled = true;
    if(kind==='prompt' && $('#promptNotes')) $('#promptNotes').replaceChildren();
  }
}

function currentWf(kind){ return kind === 'lora' ? state.loraWf : state.wf; }

async function writePreset(body){
  const post = () => api('/api/presets', {method:'POST', body:JSON.stringify(body)});
  if(body.type !== 'lora') return post();
  const editor = $('#defaultLoraEditor'), presets = $('#loraPresets');
  if(presets.inert) return;
  const request = stackRequest;
  editor.inert = presets.inert = true;
  try{
    // Both operations use the persisted stack, so wait for the last edit to reach the server.
    const saved = await writes;
    if(request !== stackRequest || body.workflow !== state.loraWf) return;
    if(!saved){
      toast('默认 LoRA 尚未保存，请重试修改或重新加载');
      return;
    }
    return await post();
  }finally{
    editor.inert = presets.inert = false;
  }
}

async function savePreset(kind){
  const wf = currentWf(kind);
  if(!wf) return toast('先选工作流');
  const name = window.prompt(kind === 'lora' ? 'LoRA 预设名：' : '提示词预设名：');
  if(!name) return;
  const body = {type: kind, action: 'save', name, workflow: wf};
  let temporaryLora = false;
  if(kind === 'prompt'){
    body.positive = $('#positive').value;
    body.negative = $('#negative').value;
    const p = collectParams();
    const slot = state.detail && state.detail.prompt_slot;
    if(slot) delete p[slot];
    delete p.negative;
    for(const key of Object.keys(p)){
      if(key==='__studio_words'||key.startsWith('studio_component_')){delete p[key];continue;}
      if(!key.startsWith('studio_loras_')) continue;
      temporaryLora = true;
      delete p[key];
    }
    body.params = p;
  }
  if(!await writePreset(body)) return;
  toast('已保存预设 ' + name + (temporaryLora ? ' · 未包含本次出图的临时 LoRA' : ''));
  await loadPresets(kind, currentWf(kind));
}

async function applyPreset(kind){
  const sel = kind === 'lora' ? '#loraPresetSel' : '#promptPresetSel';
  const name = $(sel).value;
  if(!name) return toast('没有可用的预设');
  const wf = currentWf(kind);
  if(!wf) return toast('先选工作流');
  if(kind==='prompt' && window.DraftTools?.hasLocks()) return toast('已有回填锁，请用「预览并填入」或先解锁');
  const check=kind==='prompt' && window.DraftTools?.guard();
  const r = await writePreset({type:kind, action:'apply', name, workflow:wf});
  if(!r) return;
  let warning = '';
  if(kind === 'lora'){
    if(state.loraWf===wf) await loadStack(wf);
    if(state.wf === wf){
      try{ await refreshWfDetail(); }catch(e){ /* 已应用；详情刷新失败不阻断 */ }
    }
  }else if(r.preset && state.wf === wf){
    if(check && !check()) return toast('默认值已写入，当前草稿有变化，请重新预览');
    if(typeof saveUndo==='function') saveUndo();
    $('#positive').value = r.preset.positive || '';
    $('#negative').value = r.preset.negative || '';
    globalThis.setEmptyNegative?.();
    Object.entries(r.preset.params || {}).forEach(([k,v]) => {
      const el = fieldFor(k);
      if(el) setField(el,v);
    });
    if(typeof applyVariantVisibility==='function' && state.detail) applyVariantVisibility(state.detail);
    try{
      const d = await api('/api/workflows?id=' + encodeURIComponent(wf));
      if(state.wf === wf && d && d.id === wf) {
        state.detail = d;
        if(state.loraDetail)state.loraDetail=d;
      }
      if(state.wf === wf && typeof applyVariantVisibility==='function') applyVariantVisibility(state.detail);
    }catch(e){
      warning = e.message;
    }
  }
  window.StudioEdits?.render();
  toast(warning ? `已应用 ${name}（刷新工作流详情失败：${warning}）` : `已应用 ${name}`);
}

async function deletePreset(kind){
  const sel = kind === 'lora' ? '#loraPresetSel' : '#promptPresetSel';
  const name = $(sel).value;
  if(!name) return toast('没有可删的预设');
  if(!window.confirm('删除预设「' + name + '」？')) return;
  await api('/api/presets', {method:'POST', body: JSON.stringify({type:kind, action:'delete', name})});
  toast('已删除');
  loadPresets(kind, currentWf(kind));
}

async function exportPreset(kind){
  const d = await api('/api/presets/export?type=' + kind);
  const blob = new Blob([JSON.stringify(d, null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = kind + '-presets-' + new Date().toISOString().slice(0,10) + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('已导出');
}

function importPreset(kind){
  const input = kind === 'lora' ? '#loraPresetFile' : '#promptPresetFile';
  const file = $(input).files[0];
  if(!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try{
      const parsed = JSON.parse(reader.result);
      const r = await api('/api/presets', {method:'POST', body: JSON.stringify({type:kind, action:'import', presets: parsed})});
      toast('导入 ' + (r.added||[]).length + ' 个');
      loadPresets(kind, currentWf(kind));
    }catch(e){ toast('导入失败：' + e.message); }
    $(input).value = '';
  };
  reader.readAsText(file);
}
async function refreshWfDetail(){
  if(!state.wf) return;
  const id=state.wf;
  const d=await api('/api/workflows?id='+encodeURIComponent(id));
  if(state.wf!==id || state.loraDirty) return;
  state.detail=d; renderLoraMini(d);
}

