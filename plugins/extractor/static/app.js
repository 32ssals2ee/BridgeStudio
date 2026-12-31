/* extractor 前端 · 事件绑定与启动入口 */
'use strict';

/* ---------------- 事件 ---------------- */

var bound = false;

let incoming;
window.receivePanelData = data => { incoming = data; };

function mixStage(stage) {
  return stage && stage !== 'unknown' ? String(stage).toUpperCase() : '阶段未知';
}

function mixWeight(name, model = 1, clip = model) {
  return name + ' × ' + model + ' / CLIP ' + clip;
}

function mixTargets(job) {
  const plan = job.lora_plan;
  if (!plan) return [];
  const {groups, targets} = plan;
  const merged = Object.keys(targets).length === 1 && groups.length > 1;
  function targetName(target) {
    const kinds = {chain:'原生 LoRA 链', virtual:'工作流虚拟栈'};
    const location = kinds[target.kind] || '节点 ' + target.node + '.' + target.input;
    const stage = mixStage(target.stage);
    const identity = [target.label, target.key, stage].filter(Boolean);
    return [...new Set(identity), location].join(' · ');
  }
  if (!groups.length) return [el('div', {class:'hint', text:'无 LoRA 分组 → ' + targetName(Object.values(targets)[0]) + ' · 写入空栈'})];
  let offset = 0;
  return groups.map((group, index) => {
    const target = targets[group.target];
    const source = '组 ' + (index + 1) + ' · ' + mixStage(group.stage) + (group.active ? '' : '（整组停用）');
    if (!target) return el('div', {class:'hint', text:source + ' · 未写入，沿用工作流'});
    const start = merged ? offset : 0;
    const rows = job.params[group.target].slice(start, start + group.count);
    offset += group.count;
    const conflict = group.match === 'conflict';
    const check = conflict ? '阶段冲突' : group.match === 'unknown' ? '阶段待核' : '';
    const action = group.count ? group.count + ' / ' + group.total + ' 行' :
      job.params[group.target].length ? '跳过' : '写入空栈';
    const destination = (merged ? '合并到 ' : '') + targetName(target);
    return el('div', {class:conflict ? 'mix-error' : 'hint', style:'overflow-wrap:anywhere', text:[check, source + ' → ' + destination, action,
      ...rows.map(row => mixWeight(row.name, row.strength, row.clipStrength))].filter(Boolean).join(' · ')});
  });
}

function bindMix() {
  if (S.mode !== 'plugin' || !S.canWrite) return;
  const views = $('#centerViews'), form = $('#mixForm'), records = $('#mixRecords');
  const msg = $('#mixStatus'), jobs = $('#mixJobs'), submit = $('#mixSubmit'), results = $('#mixResults');
  const editBar = $('#mixEdit'), wf = $('#mixWf'), pool = $('#mixPool'), style = $('#mixStyle');
  const review = $('#mixReview'), accept = $('#mixAccept');
  const prompts = $('#mixPrompt'), query = $('#mixQuery'), starred = $('#mixStarred'), tag = $('#mixPt');
  const single = $('#mixSingle'), mode = $('#mixMode'), seed = $('#mixSeed'), count = $('#mixCount');
  const positive = $('#mixPositive'), negative = $('#mixNegative'), target = $('#favoriteTarget');
  const history = $('#mixHistory'), historyStatus = $('#mixHistoryStatus'), refresh = $('#mixRefresh');
  const local = !parent.agentBridgePanels || parent.agentBridgePanels.localAdmin();
  const embedded = local && parent !== window && !!parent.agentBridgePanels;
  const providers = new Map();
  const button = (text, onclick) => el('button', {type:'button', class:'btn', text, onclick});
  const post = (url, body) => window.BridgeSDK.api(url, {method:'POST', body:JSON.stringify(body)});
  const promptApi = (action, body) => post('/api/prompt/v1/' + action, body);
  const draftApi = body => request('mix/draw-drafts', {body});
  const workflow = id => S.workflows.find(w => w.id === id);
  const text = () => ({positive:positive.value, negative:negative.value});
  let ticket, provider, pinned, working = false, indexReady = false, draws = [], references = [];
  const wardrobe = bindWardrobe(promptApi, reset, key => draw(true, true, key), reset);
  const native = bindNative(promptApi, forget);
  const kinds = {artist:'画师', character:'角色', coat:'服装', pose:'姿势', scene:'场景', camera:'镜头', reference:'参考图'};

  const crossDraw = embedded && parent.beginDrawDraft && window.bindCrossDraw?.(id => {
    const {source, ...options} = sourceOptions(false, id);
    return options;
  });
  if (crossDraw) $('#drawOpen').hidden = false;
  function view(name, draw) {
    if (name !== 'layout' && $('#preview').getAttribute('aria-hidden') === 'false') closePreview();
    for (const tab of views.children) {
      const selected = tab.dataset.view === name;
      tab.setAttribute('aria-pressed', String(selected));
      $('#' + tab.dataset.view).hidden = !selected;
    }
    $('.statusbar').hidden = $('#entryHistory').hidden = name !== 'layout';
    if (name === 'mixRecords') { loadDrafts(); loadBatches(); }
    if (crossDraw) {
      if (name === 'drawBox') crossDraw.open(draw);
      else crossDraw.leave();
    }
    window.scrollTo(0, 0);
  }
  views.hidden = $('#mixEntry').hidden = false;
  for (const tab of views.children) tab.onclick = () => view(tab.dataset.view);
  view(jump?.type === 'extractor' ? 'layout' : 'mixBox');

  function clearResults() {
    review.hidden = true;
    accept.onchange = null;
    accept.checked = accept.disabled = false;
    editBar.hidden = results.hidden = submit.disabled = true;
    editBar.replaceChildren(); jobs.replaceChildren(); ticket = null;
  }
  function reset() {
    if (ticket?.generated) {
      const body = {preview_id:ticket.id, action:'discard', indices:[]};
      request('mix/draw-edit', {body}).catch(error => toast('旧预览清理失败 · ' + error.message));
    }
    clearResults(); msg.textContent = ''; msg.className = '';
  }
  function forget() {
    draws = []; wardrobe.clearTuning(); reset();
    $('#mixUndo').disabled = $('#mixOriginal').disabled = true;
    $('#mixDiff').textContent = '';
  }
  function sync() {
    const desc = providers.get(provider), index = provider === 'index', usingDraft = mode.value !== 'draw';
    const unavailable = node => node.selectedOptions[0]?.disabled;
    const missing = !desc || (provider === 'pool' && (!pool.value || unavailable(pool))) ||
      ((index || provider === 'library') && unavailable(prompts)) || (provider === 'native' && unavailable($('#nativeRecipe')));
    for (const node of $('#drawSources').children) node.setAttribute('aria-pressed', String(node.value === provider));
    $('#mixIndex').hidden = !index && provider !== 'library';
    $('#mixPromptTag').hidden = !index;
    $('#mixLibrary').hidden = provider !== 'library';
    $('#nativeControls').hidden = $('#nativeOpen').hidden = provider !== 'native';
    $('#mixPoolRow').hidden = provider !== 'pool';
    $('#wardSelectors').hidden = $('#mixProbe').hidden = provider !== 'wardrobe';
    $('#wardToggle').hidden = provider !== 'wardrobe' || !desc?.capabilities.locks;
    $('#mixHelp').textContent = desc ? desc.detail || desc.hint : '原来源不可用，请重新选择。';
    single.hidden = index;
    single.disabled = missing;
    const requireStyle = index && !usingDraft;
    style.options[0].disabled = requireStyle;
    if (requireStyle && !style.selectedIndex && indexReady) style.selectedIndex = 1;
    $('#mixStyleFields').hidden = !style.selectedIndex;
    $('#mixStackRow').hidden = $('#mixStack').length < 3 && !unavailable($('#mixStack'));
    $('#mixRollStyle').disabled = unavailable(style);
    $('#mixFavorite').disabled = unavailable(target);
    $('#mixStudio').disabled = !positive.value.trim() && !negative.value.trim();
    $('#mixUniqueLabel').textContent = requireStyle ? '组合不重复' : '正文不重复';
    $('#mixPreview').disabled = !wf.value || unavailable(wf) || unavailable(style) ||
      (style.selectedIndex && unavailable($('#mixStack'))) || (usingDraft ? !positive.value.trim() : missing || (index && !indexReady));
    count.readOnly = mode.value === 'split';
    if (count.readOnly) count.value = rows().length;
  }
  async function run(work) {
    if (working) return;
    working = form.inert = results.inert = records.inert = views.inert = true;
    msg.className = '';
    try { await work(); }
    catch (error) {
      msg.textContent = error.message; msg.className = 'mix-error';
      if (!records.hidden || !msg.getClientRects().length || msg.getBoundingClientRect().top >= innerHeight) toast(error.message, 4200);
    } finally {
      working = form.inert = results.inert = records.inert = views.inert = false;
      sync();
      if (incoming) window.receivePanelData(incoming);
    }
  }
  function choose(id) {
    if (id === provider) return;
    forget(); wardrobe.clear(); provider = id;
    $('#wardTune').checked = id === 'native';
    mode.value = 'draw'; sync();
  }
  function stacks() {
    const picker = $('#mixStack');
    picker.replaceChildren(new Option('按分组顺序对应管理器', ''));
    for (const f of workflow(wf.value)?.fields || []) {
      if (f.type === 'loras') {
        const name = f.label && f.label !== f.key ? f.label + ' · ' + f.key : f.key;
        picker.add(new Option('合并到 ' + name, f.key));
      }
    }
  }
  form.oninput = event => {
    const node = event.target;
    if (node === target) { sync(); return; }
    if (node.classList.contains('field-pick')) return;
    reset();
    if (node === positive || node === negative) {
      if (mode.value !== 'split') mode.value = 'editor';
    } else if (node === wf) stacks();
    else if (node === style || node === $('#mixSt')) pinStyle(null);
    else if (node.closest('.mix-source')) mode.value = 'draw';
    sync();
  };
  $('#wardTune').addEventListener('change', forget);
  $('#wardReset').addEventListener('click', forget);
  $('#mixProbe').onclick = () => run(async () => {
    msg.textContent = '正在检查衣橱接口…';
    const data = await promptApi('sources', {check:'wardrobe'});
    const row = data.sources.find(x => x.id === 'wardrobe');
    if (!row.capabilities.locks) { $('#wardTune').checked = false; forget(); }
    providers.set('wardrobe', row);
    msg.textContent = row.detail || '已连接衣橱 · ' + row.version;
  });

  function pinStyle(sample) {
    pinned = sample;
    $('#mixRollStyle').textContent = sample ? '换一款画风' : '抽取并固定画风';
    const box = $('#styleSample');
    box.hidden = !sample;
    if (!sample) return;
    const item = sample.style;
    const groups = (item.groups || []).map((group, i) => {
      const rows = (group.loras || []).filter(row => row.active !== false);
      const label = '组 ' + (i + 1) + ' · ' + mixStage(group.stage);
      if (group.active === false) return label + '（整组停用）';
      return [label, ...rows.map(row => mixWeight(row.name, row.model_weight, row.clip_weight))].join(' · ');
    });
    box.replaceChildren(el('strong', {text:item.slug || '画风 #' + sample.id}),
      button('解除固定', () => { pinStyle(null); reset(); }),
      el('p', {text:[item.model, ...groups, item.positive,
        item.negative && '反向 · ' + item.negative].filter(Boolean).join(' · ')}));
  }
  const styleFilters = () => ({style_library:style.value, style_tag:$('#mixSt').value.trim()});
  $('#mixRollStyle').onclick = () => run(async () => {
    const body = styleFilters();
    if (pinned) body.exclude = pinned.id;
    const sample = await request('mix/style-preview', {body});
    if (!style.selectedIndex) { style.selectedIndex = 1; sync(); }
    reset(); pinStyle(sample);
  });

  function applyText(data) {
    reset(); view('mixBox');
    if (typeof data.positive === 'string') positive.value = data.positive;
    if (typeof data.negative === 'string') negative.value = data.negative;
    mode.value = 'editor'; sync();
  }
  function appendEntry(value) {
    if (!value.trim()) return toast('请先填写正向提示词');
    const draft = $('#composeText');
    draft.value = [draft.value,value].filter(Boolean).join('\n');
    draft.dispatchEvent(new Event('input', {bubbles:true}));
    view('layout'); $('#composer').hidden = false; draft.focus();
  }
  $('#mixEntry').onclick = () => { if (S.selectedText) applyText({positive:S.selectedText}); };
  $('#mixCompose').onclick = () => appendEntry(positive.value);
  $('#mixStudio').hidden = !embedded;
  $('#mixStudio').onclick = () => {
    const ticket = parent.beginBridgeEdit?.(document);
    if (ticket) parent.postMessage({type:'bridge.edit', ticket, positive:positive.value || undefined, negative:negative.value}, location.origin);
  };
  $('#mixFavorite').onclick = () => run(async () => {
    const saved = await post('/api/intake/prompts/save', {...text(), targets:[target.value]});
    try { await notes.update({type:'asset', id:notes.key(saved.scope, saved.id), favorite:true}); }
    catch (error) { throw Error('已入库，收藏失败 · ' + error.message); }
    toast('已收藏至 ' + target.selectedOptions[0].text);
  });

  const tools = $('#experimentTools');
  const options = new Map([...tools.children].map(b => [b.dataset.experiment, b.textContent]));
  function experiment(axis, data) {
    return run(async () => {
      if (axis === 'archive') return parent.LoRASweep.archive();
      const spec = workflow(data.workflow);
      if (typeof data.negative === 'string' && !spec?.fields.some(f => f.key === spec.negative_slot && f.key !== spec.prompt_slot)) {
        if (data.negative) throw Error('工作流没有对应的反向提示词字段。');
        delete data.negative;
      }
      if (axis === 'ai') {
        if (references.length > 1) throw Error('请保留一张用于迭代的参考图');
        if (references.length) {
          const response = await fetch(references[0].url, {mode:'same-origin', redirect:'error'});
          if (!response.ok) throw Error('参考图已不可用，请重新选择');
          const blob = await response.blob();
          data.file = new File([blob], references[0].title, {type:blob.type});
          if (parent.agentBridgePanels.current() !== 'extractor') return;
        }
        return parent.BridgeStudioSession.open(data);
      }
      return parent.LoRASweep.open({...data, axis, positiveSlot:spec?.prompt_slot, negativeSlot:spec?.negative_slot});
    });
  }
  tools.hidden = !embedded;
  for (const b of tools.children) b.onclick = () => experiment(b.dataset.experiment, {workflow:wf.value,...text()});
  if (embedded) {
    const panels = parent.agentBridgePanels;
    const has = key => panels.list().some(x => x.id === key);
    $('#materials').hidden = false;
    const bar = $('#materialKinds');
    if (has('tag_library')) for (const [kind,label] of Object.entries(kinds)) {
      bar.append(button(label, () => panels.open('tag_library', {kind})));
    }
    bar.append(button('本地图库', () => panels.openTab('gal')));
    if (has('intake')) bar.append(button('提示词库', () => panels.open('prompts')), button('画风库', () => panels.open('intake')));
  }

  function showReferences() {
    $('#mixReferences').replaceChildren(...references.map(ref => {
      const remove = button('移除 ' + ref.title, () => { references = references.filter(r => r !== ref); showReferences(); });
      remove.prepend(el('img', {src:ref.url, alt:'', loading:'lazy'}));
      return remove;
    }));
  }
  function restoreChoice(node, id, label) {
    if (!id) return;
    node.value = id;
    if (node.selectedIndex < 0) {
      const missing = new Option(label + '不可用，请重新选择', id, false, true);
      missing.disabled = true;
      node.add(missing);
    }
  }
  window.testCenterDraft = () => incoming?.draft || ({...text(), references, provider, pinned, workflow:wf.value,
    query:query.value, starred:starred.checked, prompt:prompts.value, promptTag:tag.value, target:target.value,
    style:style.selectedIndex ? style.value : null, styleTag:$('#mixSt').value, mode:mode.value,
    count:count.value, seed:seed.value, stack:$('#mixStack').value, pool:pool.value,
    unique:$('#mixUnique').checked, withText:$('#mixText').checked, recipe:native.options(),
    wardrobe:provider === 'wardrobe' ? wardrobe.selection() : null,
    tune:draws.at(-1)?.item.tuning ? {item:draws.at(-1).item, source:{...wardrobe.options(true), reroll:wardrobe.partial()}} : null});
  window.receivePanelData = data => {
    if (working) { incoming = data; return; }
    incoming = null;
    if (data.draw && crossDraw && !data.draft) return view('drawBox', data.draw);
    if (!data.draft || data.items || data.styleAsset || 'positive' in data || 'negative' in data) view('mixBox');
    run(async () => {
      const draft = data.draft;
      if (draft) {
        if (draft.provider) choose(draft.provider);
        positive.value = draft.positive; negative.value = draft.negative;
        count.value = draft.count; seed.value = draft.seed; mode.value = draft.mode;
        query.value = draft.query; starred.checked = draft.starred; tag.value = draft.promptTag;
        restoreChoice(prompts, draft.prompt, '原提示词库');
        restoreChoice(target, draft.target, '原收藏库');
        restoreChoice(wf, draft.workflow, '原工作流'); stacks();
        if (draft.style === '') style.selectedIndex = 1;
        else if (draft.style == null) style.selectedIndex = 0;
        else restoreChoice(style, draft.style, '原画风库');
        restoreChoice($('#mixStack'), draft.stack, '原 LoRA 栈');
        restoreChoice(pool, draft.pool, '原提示词池');
        $('#mixSt').value = draft.styleTag; $('#mixUnique').checked = draft.unique; $('#mixText').checked = draft.withText;
        references = draft.references; pinStyle(draft.pinned);
        const recipeReady = native.restore(draft.recipe);
        if (draft.wardrobe) wardrobe.restore(draft.wardrobe);
        if (draft.tune && (provider === 'native' ? recipeReady : draft.wardrobe)) {
          draws = [draft.tune]; wardrobe.showTuning(draft.tune.item.tuning, draft.tune.source);
          $('#nativeChoice').open = false;
        }
      }
      if (data.draw && crossDraw) return view('drawBox', data.draw);
      if ('positive' in data || 'negative' in data) applyText(data);
      if (data.items) {
        const items = data.items.filter(x => x.text).map(x => x.text);
        if (data.target === 'reference') for (const {reference, title} of data.items) {
          if (reference?.url?.startsWith('/api/previz/v1/refs/image?') && !references.some(x => x.url === reference.url)) {
            references.push({url:reference.url, title});
          }
        }
        const batch = data.target === 'batch', field = data.target === 'negative' ? negative : positive;
        if (batch) {
          const base = field.value.trim();
          field.value = items.map(item => [base,item].filter(Boolean).join(', ')).join('\n\n');
          mode.value = 'split';
        } else if (data.target !== 'reference' && items.length) {
          field.value = [field.value,...items].filter(Boolean).join(', ');
          if (field !== negative || mode.value !== 'split') mode.value = 'editor';
        }
        const label = kinds[data.target];
        $('#addToNative')?.remove();
        if (items.length && label && data.target !== 'reference' && providers.has('native')) {
          const add = button('加入随机词库 · ' + label, () => {
            choose('native'); native.manage(data.target, label, data.items);
          });
          add.id = 'addToNative'; $('#draftActions').append(add);
        }
      }
      showReferences(); reset();
      if (data.styleAsset) {
        const styleAsset = await request('mix/style-preview', {body:{style_asset:data.styleAsset, style_scope:data.scope}});
        style.selectedIndex = 1; $('#mixSt').value = ''; pinStyle(styleAsset);
      }
    });
  };

  function rows() {
    if (mode.value === 'editor') return [text()];
    return positive.value.split(/\r?\n\s*\r?\n/).filter(v => v.trim()).map(value => ({positive:value, negative:negative.value}));
  }
  function sourceOptions(onlyText, id=provider) {
    const source = {source:id};
    if (id === 'pool') source.pool = pool.value;
    if (id === 'native') Object.assign(source, native.options());
    if (id === 'library') Object.assign(source, {q:query.value.trim(), lib:prompts.value, favorite:starred.checked});
    if (id === 'native' || id === 'wardrobe') Object.assign(source, wardrobe.options(onlyText));
    return source;
  }
  function showDraw() {
    const {item, source} = draws.at(-1), before = draws.at(-2)?.item;
    reset();
    positive.value = item.text;
    if (item.negative != null) negative.value = item.negative;
    mode.value = 'editor';
    $('#nativeChoice').open = false;
    wardrobe.showTuning(item.tuning, source);
    $('#mixUndo').disabled = $('#mixOriginal').disabled = !before;
    const changes = before?.tuning && item.tuning ? fieldChanges(before.tuning, item.tuning).join(' · ') || '字段未变化' : '';
    $('#mixDiff').textContent = [item.seed != null && '抽词种子 ' + item.seed, item.version && 'V' + item.version, item.summary, changes].filter(Boolean).join(' · ');
  }
  function restoreDraw(size) {
    draws.length = size; seed.value = draws.at(-1).item.seed ?? '';
    showDraw(); sync();
  }
  $('#mixUndo').onclick = () => restoreDraw(draws.length - 1);
  $('#mixOriginal').onclick = () => restoreDraw(1);
  function draw(onlyText, reroll=false, partial=false) {
    return run(async () => {
      const value = reroll ? '' : seed.value.trim();
      const editor = !onlyText && mode.value !== 'draw';
      const source = editor ? {source:'editor',rows:rows()} : sourceOptions(onlyText);
      const generated = source.source !== 'index';
      if (generated && value && (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)))) {
        throw Error('种子须为 0 到 9007199254740991 的整数，或留空。');
      }
      if (partial) {
        source.reroll = wardrobe.partial(partial);
        if (!source.reroll.fields.length) throw Error('请勾选要重抽的字段或选择整段。');
      }
      msg.textContent = '正在抽取…';
      if (onlyText) {
        let item;
        if (provider === 'library') {
          const data = await post('/api/intake/prompts/cards', {random:true,q:source.q,lib:source.lib,favorite:source.favorite});
          const row = data.items[0];
          item = {text:row.p, negative:row.n, summary:[row.label,...data.warnings].join(' · ')};
        } else {
          if (value) source.seed = Number(value);
          item = await promptApi('preview', source);
        }
        if (reroll) seed.value = item.seed;
        if (draws.length) draws.at(-1).source = source;
        draws.push({item,source});
        if (draws.length > 12) draws.splice(1, 1);
        showDraw();
        if (innerWidth <= 760 && !reroll) $('.mix-editor').scrollIntoView({block:'start'});
      } else {
        const body = {workflow:wf.value, count:Number(count.value), seed:value, ...styleFilters(),
          unique:$('#mixUnique').checked, include_style_text:$('#mixText').checked};
        if (generated) Object.assign(body, source, {no_style:style.selectedIndex === 0});
        else Object.assign(body, {prompt_library:prompts.value, prompt_tag:tag.value.trim()});
        if (style.selectedIndex && $('#mixStack').value) body.lora_slot = $('#mixStack').value;
        if (pinned && style.selectedIndex) Object.assign(body, {style_asset:pinned.id, style_scope:pinned.scope});
        const result = await request(generated ? 'mix/draw-preview' : 'mix/preview', {body});
        reset(); showBatch(result, generated);
      }
    });
  }
  single.onclick = () => draw(true);
  form.onsubmit = event => { event.preventDefault(); if (!$('#mixPreview').disabled) draw(false); };

  function labelFor(job){
    const origin=job.sources?.prompt;
    const prompt=job.prompt_asset!=null?'提示词 #'+job.prompt_asset:
      (providers.get(origin?.source)?.label||(origin?.source==='editor'?'编辑稿':origin?.source)||'本地池')+' · 种子 '+origin?.seed;
    return prompt+' × '+(job.style_asset!=null?'画风 #'+job.style_asset:'工作流默认');
  }
  function details(job, title, expanded, id=job.workflow) {
    const box=el('details'), summary=el('summary', {text:title});
    box.open=expanded;
    box.appendChild(summary);
    const render = () => renderDetail(box,job,id);
    if (expanded) render(); else box.addEventListener('toggle',render,{once:true});
    return box;
  }
  function renderDetail(box, job, id) {
    const scope=job.scope;
    if (job.batch) {
      box.append(...mixTargets(job));
      const time=job.time ? new Date(job.time*1000).toLocaleString() : '';
      box.appendChild(el('div',{class:'hint',text:`${time} · ${job.workflow} · 组合种子 ${job.seed} · 批次 ${job.batch}`}));
      if (job.prompt_id) box.appendChild(el('div',{class:'mix-queued',text:'prompt_id '+job.prompt_id}));
      if (job.error || job.message) box.appendChild(el('div',{class:'mix-error',text:[job.error,job.message].filter(Boolean).join(' · ')}));
    }
    if(job.positive){
      const origin=job.sources?.prompt||{};
      box.appendChild(el('div',{class:'hint',text:[origin.version&&('V'+origin.version),origin.selection?.character?.label,origin.selection?.characters?.map(x=>x.label).join('、'),origin.selection?.scene?.label,origin.summary].filter(Boolean).join(' · ')}));
      const settings=origin.selection;
      if(settings?.locked||settings?.weights){
        const info=Object.entries(settings.locked||{}).map(([k,v])=>k+' = '+v)
          .concat(Object.entries(settings.weights||{}).map(([k,v])=>k+' × '+v));
        if(info.length)box.appendChild(el('div',{class:'hint',text:'微调 · '+info.join(' · ')}));
      }
      const negative = job.params?.[workflow(id)?.negative_slot || 'negative'];
      const draft = {positive:job.positive, negative:negative ?? ''};
      const bar = el('div',{class:'mix-tools'}, button('取回正文', () => {
        applyText(draft); style.selectedIndex = 0; pinStyle(null); sync(); positive.focus();
      }), button('追加到词条', () => appendEntry(job.positive)));
      if (embedded) for (const [axis,label] of options) {
        if (axis !== 'archive') bar.append(button(label, () => experiment(axis, {workflow:id, params:job.params, positive:job.positive, negative})));
      }
      box.append(el('strong',{text:'正向'}), el('pre', {class:'mix-caption', text:job.positive}),
        el('strong',{text:'反向'}), el('pre',{class:'mix-caption', text:negative == null ? '沿用工作流' : negative || '空'}), bar);
    }
    if (job.sources) {
      for (const [role,label] of [['prompt','提示词'],['style','画风']]) {
        const source=job.sources[role];
        if (!source) continue;
        if(job[role+'_asset']==null) {
          if(role==='prompt'&&source.library)box.appendChild(el('div',{class:'hint',text:'提示词池 · '+source.library}));
          continue;
        }
        const filters=[source.library || '全部库',source.tag && '标签 '+source.tag,source.slug,source.source];
        const meta=[(source.collections || []).join(' / '),(source.tags || []).join(' / '),(source.models || []).join(' / ')];
        box.appendChild(el('div',{class:'hint',text:label+'来源：'+filters.concat(meta).filter(Boolean).join(' · ')}));
      }
    }
    if (notes && scope) {
      for (const [role,label] of [['prompt','提示词'],['style','画风']]) {
        const id=job[role+'_asset'];
        if (!id) continue;
        const slot=el('div',{text:label+' #'+id+' '}); box.appendChild(slot);
        const info={type:'asset',id:notes.key(scope,id),title:label+' #'+id};
        notes.mount(slot,{...info,getText:async()=>{
          const data=await notes.request('/api/intake/assets?'+new URLSearchParams({id,scope}));
          return [data[role]?.positive,data[role]?.negative].filter(Boolean).join(String.fromCharCode(10));
        }});
        slot.appendChild(notes.link('定位来源',notes.destination(info)));
      }
    } else if (notes && job.batch && !job.positive) {
      box.appendChild(el('div',{class:'hint',text:'旧批次没有索引标识，未关联当前库。'}));
    }
    if (job.workflow_models && job.workflow_models.length) {
      box.appendChild(el('div',{class:'hint',text:'工作流模型：'+job.workflow_models.join(' / ')}));
    }
    const params=el('pre',{text:job.params ? JSON.stringify(job.params,null,2) : '旧记录未保存参数'});
    if(job.positive)box.appendChild(el('details',{},el('summary',{text:'工作流参数'}),params));
    else box.appendChild(params);
  }
  let historyRequest=0;
  async function loadBatches() {
    const id=++historyRequest;
    refresh.disabled=true;
    historyStatus.textContent='读取中…';
    try {
      const data=await request('mix/history?limit=50');
      if (id!==historyRequest) return;
      history.replaceChildren();
      historyStatus.textContent=data.items.length ? `最近 ${data.items.length} 条，按记录时间倒序` : '暂无随机批次。';
      for (const row of data.items) {
        const state = row.phase === 'preflight' ? '预检失败 · 整批未提交' : row.status === 'queued' ? '已排队' :
          row.error === 'receipt_unknown' ? '回执未确认 · 请核对任务中心' : '提交失败';
        const position=row.total ? `${row.position}/${row.total}` : row.position;
        const title=`${state} · 第 ${position} 项 · ${labelFor(row)}`;
        const box=details(row,title,false);
        if (row.status==='failed') box.className='mix-error';
        history.appendChild(box);
      }
    } catch (e) {
      if (id===historyRequest) {
        history.replaceChildren();
        historyStatus.textContent='读取批次历史失败：'+e.message;
      }
    } finally { if(id===historyRequest)refresh.disabled=false; }
  }
  refresh.onclick=loadBatches;

  let draftRequest = 0;
  async function loadDrafts() {
    const id = ++draftRequest, list = $('#mixDrafts');
    try {
      const {items} = await draftApi({action:'list'});
      if (id !== draftRequest) return;
      list.replaceChildren();
      if (!items.length) list.append(el('p', {class:'hint', text:'暂无已保存的批次。'}));
      for (const item of items) {
        const label = [new Date(item.created * 1000).toLocaleString(), providers.get(item.source)?.label || '编辑稿',
          item.workflow, item.count + ' 条'].join(' · ');
        function use(action) {
          if (id !== draftRequest || (action === 'remove' && !confirm('删除这份批次草稿？'))) return;
          run(async () => {
            const data = await draftApi({action,id:item.id});
            if (action === 'remove') return loadDrafts();
            view('mixBox'); reset(); showBatch(data, true, true);
          });
        }
        list.append(el('div',{class:'mix-tools'},el('strong',{text:label}),
          button('恢复预览', () => use('restore')), button('删除草稿', () => use('remove'))));
      }
    } catch (error) { if (id === draftRequest) list.textContent = error.message; }
  }
  $('#draftRefresh').onclick = loadDrafts;

  $('#mixAdjust').onclick = () => {
    const field = $('#mixStackRow').hidden || $('#mixStyleFields').hidden ? wf : $('#mixStack');
    accept.checked = false;
    submit.disabled = true;
    field.focus();
    field.scrollIntoView({block:'center'});
    msg.textContent = '请核对工作流、画风和 LoRA 栈后重新预览。';
  };
  function showBatch(data, generated, restored=false) {
    clearResults(); results.hidden = false;
    ticket = {id:data.preview_id, generated};
    const editable = generated && data.editing;
    const checks = [];
    const conflicts = [];
    for (const [i,job] of data.jobs.entries()) {
      const detail = details(job, (i + 1) + '. ' + labelFor(job), i === 0, data.workflow);
      const targets = mixTargets(job);
      if (job.lora_plan?.groups.some(group => group.match === 'conflict')) conflicts.push(i + 1);
      if (!editable) {
        jobs.append(targets.length ? el('section',{class:'mix-item'},...targets,detail) : detail);
        continue;
      }
      const check = el('input', {type:'checkbox', 'aria-label':'选择第 ' + (i + 1) + ' 项'});
      checks.push(check);
      const line = [job.locked && '已锁定', job.duplicate && '重复正文', '采样种子 ' + job.sample_seed].filter(Boolean).join(' · ');
      jobs.append(el('section',{class:'mix-item'},el('label',{},check,' ' + line),...targets,detail));
    }
    review.hidden = !conflicts.length;
    $('#mixConflict').textContent = conflicts.length ? '第 ' + conflicts.join('、') + ' 项阶段冲突。请核对下方的组与目标。' : '';
    const selected = () => checks.flatMap((c,i) => c.checked ? [i] : []);
    function updateSubmit(n) {
      const partial = n > 0 && n < checks.length;
      submit.disabled = !ticket || partial || (conflicts.length > 0 && !accept.checked);
      return partial;
    }
    if (conflicts.length) accept.onchange = () => updateSubmit(selected().length);
    updateSubmit(0);
    $('#mixSummary').textContent = [restored && '已恢复', data.workflow, data.jobs.length + ' 张', '组合种子 ' + data.seed,
      '15 分钟内有效', editable?.frozen && '正文固定', restored && conflicts.length > 0 && '返回调整时请重新核对表单中的工作流和画风来源'].filter(Boolean).join(' · ');
    results.scrollIntoView({block:'start'});
    if (!editable) return;
    editBar.hidden = false;
    const label = el('strong');
    function edit(action) {
      if (!ticket) return;
      const indices = selected();
      run(async () => {
        const body = {preview_id:ticket.id, action, indices};
        if (action === 'save') {
          await draftApi(body);
          toast('已保存 ' + (indices.length || checks.length) + ' 条到批次草稿');
        } else {
          const next = await request('mix/draw-edit', {body});
          showBatch(next, true, restored);
        }
      });
    }
    const save = button('', () => edit('save'));
    function update() {
      const n = selected().length;
      label.textContent = '已选 ' + n + ' / ' + checks.length;
      save.textContent = n ? '保存所选为草稿' : '保存整批为草稿';
      const partial = updateSubmit(n);
      for (const b of editBar.querySelectorAll('[data-action]')) b.disabled = !n;
      msg.textContent = partial ? '只提交所选项请先点「仅保留所选」。' : '确认后将提交当前整批。';
    }
    for (const c of checks) c.onchange = update;
    editBar.append(label, button('全选 / 清空', () => {
      const value = selected().length !== checks.length;
      for (const c of checks) c.checked = value;
      update();
    }), save);
    const actions = {prompt:'重抽正文',style:'只换画风',lock:'锁定',unlock:'解锁',copy:'复制',remove:'删除',keep:'仅保留所选'};
    for (const [action, label] of Object.entries(actions)) {
      if ((action === 'style' && editable.no_style) || (action === 'copy' && editable.unique) ||
          (action === 'prompt' && editable.frozen)) continue;
      const b = button(label, () => edit(action));
      b.dataset.action = action;
      editBar.append(b);
    }
    update();
  }
  submit.onclick = () => run(async () => {
    if (!ticket || submit.disabled) return;
    review.hidden = true;
    accept.disabled = true;
    editBar.hidden = true;
    for (const c of jobs.querySelectorAll('.mix-item>label input')) c.disabled = true;
    const ref = ticket;
    ticket = null; submit.disabled = true;
    msg.textContent = '正在预检和提交…';
    const body = {preview_id:ref.id, confirm:true};
    const data = await request(ref.generated ? 'mix/draw-submit' : 'mix/submit', {body});
    const failed = data.items.find(r => r.status === 'failed');
    msg.textContent = '已排队 ' + data.queued + '/' + data.total + ' 张';
    if (failed) { msg.className = 'mix-error'; msg.textContent += ' · 第 ' + failed.position + ' 项停止：' + failed.message; }
    if (data.items.some(r => r.history_error)) msg.textContent += ' · 部分历史写入失败';
    toast(msg.textContent, 4200);
  });

  const current = embedded && parent.TestCenter?.workflow();
  for (const w of S.workflows) wf.add(new Option(w.name || w.id,w.id,false,w.id === (workflow(current)?.id || S.wfId)));
  stacks(); style.add(new Option('工作流默认', ''));
  run(async () => {
    const [index, sources] = await Promise.allSettled([request('mix/sources'), local && promptApi('sources', {})]);
    indexReady = Array.isArray(index.value?.libraries);
    for (const item of sources.value?.pools || []) pool.add(new Option(item.label, item.id));
    for (const item of sources.value?.sources || []) providers.set(item.id, item);
    if (indexReady) {
      $('#mixRollStyle').hidden = !local;
      prompts.add(new Option('全部已入库提示词', ''));
      style.add(new Option('随机 · 全部画风', ''));
      for (const lib of index.value.libraries.filter(x => x.enabled !== false)) {
        if (lib.type === 'style-md') style.add(new Option('随机 · ' + lib.name, lib.id));
        if (lib.type === 'prompt-json') {
          prompts.add(new Option(lib.name, lib.id));
          target.add(new Option(lib.name, lib.id));
        }
      }
      if (local) providers.set('library', {label:'提示词库', hint:'按关键词或收藏筛选，组合种子用于批次。'});
      $('#mixFavorite').hidden = target.hidden = !local || !notes || !target.length;
    }
    providers.set('index', {label:'统一资源库', hint:indexReady ? '预览时按库和标签组合提示词与画风。' : '资源索引不可用 · ' + index.reason?.message});
    for (const id of ['native','library','pool','wardrobe','index']) {
      if (!providers.has(id)) continue;
      const b = button(providers.get(id).label, () => choose(id));
      b.value = id; $('#drawSources').append(b);
    }
    choose($('#drawSources').firstChild.value);
    if (providers.has('native')) await native.load();
    if (sources.status === 'rejected') msg.textContent = '抽词插件不可用 · ' + sources.reason.message;
    else if (!wf.value) msg.textContent = '单抽无需工作流。批量预览前请登记映射了正向提示词的工作流。';
  });
}

function bind() {
  if (bound) return;
  bindMix();
  bound = true;
  var scanFilter = $('#scanFilter');
  if (scanFilter) scanFilter.addEventListener('input', renderScanFiles);

  document.addEventListener('click', function (ev) {
    if (ev.target instanceof Element && ev.target.classList.contains('modal')) {
      ev.target.hidden = true;
      syncScrollLock();
      return;
    }
    var target = ev.target instanceof Element ? ev.target.closest('[data-act]') : null;
    if (!target) {
      if (ev.target === $('#drawerMask')) closePreview();
      return;
    }
    var act = target.dataset.act;
    if (act === 'select-entry') {
      selectEntry(target.dataset.id);
    } else if (act === 'favorite-entry') {
      ev.stopPropagation();
      toggleFavorite(target.dataset.id);
    } else if (act === 'switch-lib') {
      switchLibrary(target.dataset.lib, ev.ctrlKey || ev.metaKey || ev.shiftKey);
    } else if (act === 'toggle-multi') {
      S.multi = !S.multi;
      if (S.multi) {
        if (!S.libIds.length && S.libId) S.libIds = [S.libId];
      } else {
        // 关掉多选必须收回成单库，否则列表/导出仍混着多个库，和按钮状态不一致
        var keep = S.libId || S.libIds[0] || '';
        S.libIds = keep ? [keep] : [];
        S.libId = keep;
        if (S.selected) closePreview();
        S.selected = null;
        S.selectedText = '';
        S.entries = [];
        S.nextCursor = null;
        S.cursorStack = [];
        loadEntries(true);
      }
      renderLibraries();
      savePrefs();
    } else if (act === 'select-all-libs') {
      S.multi = true;
      S.libIds = S.libraries.map(function (lib) { return String(lib.id); });
      S.libId = S.libIds[0] || '';
      S.multi = true;
      renderLibraries();
      savePrefs();
      loadEntries(true);
    } else if (act === 'toggle-compose') {
      var c = $('#composer');
      c.hidden = !c.hidden;
      if (!c.hidden) $('#composeText').focus();
    } else if (act === 'cancel-compose') {
      $('#composer').hidden = true;
    } else if (act === 'close-preview') {
      closePreview();
    } else if (act === 'studio') {
      if (!S.selectedText) return toast('请先选择条目');
      const ticket = parent.beginBridgeEdit?.(document);
      if (ticket) parent.postMessage({type:'bridge.edit', ticket, positive:S.selectedText}, location.origin);
    } else if (act === 'copy') {
      copySelected();
    } else if (act === 'favorite') {
      toggleFavorite();
    } else if (act === 'more') {
      if (S.mode === 'offline') return;
      loadEntries(false);
    } else if (act === 'reload') {
      location.reload();
    } else if (act === 'reload-entries') {
      loadEntries(true);
    } else if (act === 'open-settings') {
      renderSettings();
      openModal('#modalSettings');
    } else if (act === 'close-settings') {
      closeModal('#modalSettings');
    } else if (act === 'save-settings') {
      saveSettings();
    } else if (act === 'save-data-root') {
      saveDataRoot();
    } else if (act === 'open-history') {
      openModal('#modalHistory');
      loadHistory();
    } else if (act === 'close-history') {
      closeModal('#modalHistory');
    } else if (act === 'history-refresh') {
      loadHistory();
    } else if (act === 'history-open') {
      openHistoryEntry(target.dataset.id, target.dataset.lib);
    } else if (act === 'open-import') {
      openImport();
    } else if (act === 'close-import') {
      closeModal('#modalImport');
    } else if (act === 'scan-dirs') {
      scanDirs();
    } else if (act === 'import-submit') {
      submitImport();
    } else if (act === 'export') {
      exportLibrary();
    } else if (act === 'migrate') {
      migrate();
    } else if (act === 'open-tag-picker') {
      if (typeof openTagPicker === 'function') openTagPicker();
    } else if (act === 'close-tag-picker') {
      if (typeof closeTagPicker === 'function') closeTagPicker();
    }
  });

  document.addEventListener('keydown', function (ev) {
    if (ev.target.closest?.('dialog[open]')) return;
    if (ev.key === 'Escape' && closeTopLayer()) ev.preventDefault();
    var t = ev.target;
    if (t && t.classList && t.classList.contains('entry') && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      selectEntry(t.dataset.id);
    }
  });

  var filter = $('#filter');
  var timer = null;
  filter.addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      S.query = filter.value.trim();
      if (S.mode === 'offline') renderEntries();
      else loadEntries(true, entriesQuery());
    }, 140);
  });

  $('#scope').addEventListener('change', function (ev) {
    S.scope = ev.target.value;
    if (S.mode === 'offline') renderEntries();
    else if (S.scope !== 'all' && S.scope !== 'favorites') renderEntries(); // 卷过滤只作用于已加载页
    else loadEntries(true, entriesQuery());
  });

  $('#composeText').addEventListener('input', function (ev) {
    setText($('#composeCount'), ev.target.value.length + ' 字');
  });

  $('#composer').addEventListener('submit', function (ev) {
    ev.preventDefault();
    saveEntry();
  });

  $('#sendForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    sendCurrent();
  });

  $('#demoToggle').addEventListener('change', function (ev) {
    S.demoEnabled = !!ev.target.checked;
    savePrefs();
    rebuildFreeEntries();
    renderEntries();
  });

  // 记住角色 / 种子 / 档案（只存本机偏好，不传服务端）
  document.addEventListener('change', function (ev) {
    var t = ev.target;
    if (!t || !t.dataset || !t.dataset.key) return;
    var k = t.dataset.key;
    if (k === '__character') storeSet('extractor.character', t.value);
    else if (k === '__slot_seed') storeSet('extractor.slot_seed', Number(t.value) || 0);
    else if (k === '__slot_profile') storeSet('extractor.slot_profile', t.value);
    else if (k === '__aspect') { S.aspectValue = t.value; savePrefs(); }
    else if (k === 'workflow') { S.wfId = t.value; savePrefs(); renderWorkflowSelect(); }
  });

  window.addEventListener('beforeunload', function () { clearTimeout(S.sendTimer); });
  window.addEventListener('resize', syncScrollLock);
}

async function switchLibrary(id, additive) {
  id = String(id || '');
  if (!id) return;
  var multi = S.multi || !!additive;
  if (multi) {
    S.multi = true;
    var index = S.libIds.indexOf(id);
    if (index >= 0) {
      if (S.libIds.length <= 1) return;  // 至少保留一个库
      S.libIds.splice(index, 1);
    } else {
      S.libIds.push(id);
    }
    S.libId = S.libIds[0] || '';
  } else {
    if (id === S.libId && S.libIds.length === 1) return;
    S.libIds = [id];
    S.libId = id;
  }
  if (S.selected) closePreview();
  S.selected = null;
  S.selectedText = '';
  S.entries = [];
  S.nextCursor = null;
  S.cursorStack = [];
  S.scope = 'all';
  S.query = '';
  $('#filter').value = '';
  renderLibraries();
  savePrefs();
  if (S.mode === 'offline') {
    rebuildFreeEntries();
    renderEntries();
  } else {
    await loadEntries(true);
  }
}

/* ---------------- 走起 ---------------- */

var jump=notes?.target();
async function jumpEntry([library,id]) {
  if (!S.libraries.some(l=>String(l.id)===library)) throw new Error('原提示词库不存在');
  const q=encodeURIComponent(library);
  const item=await request('entry?library='+q+'&id='+encodeURIComponent(id));
  if (item.id!==id || item.library_id!==library) throw new Error('来源条目不匹配');
  S.libIds=[library]; S.libId=library; S.scope='all'; S.query='';
  $('#filter').value=''; renderLibraries(); renderScopeOptions();
  await loadEntries(true);
  if (!S.entries.some(e=>e.id===id)) {
    // Detail does not carry favorite. Read the source's favorite pages rather than guessing.
    let cursor=0;
    do {
      const page=await request('entries?library='+q+'&limit=200&favorite=1&cursor='+cursor);
      item.favorite=page.items.some(e=>e.id===id);
      cursor=page.next_cursor;
    } while (!item.favorite && cursor);
    S.entries=C.upsertEntry(S.entries,item);
    syncFavorites([item]);
  }
  S.textCache[id]=item.text; await selectEntry(id);
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
