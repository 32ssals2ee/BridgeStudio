/* 画风库 → 当前创作草稿与测试中心。版本、草稿及分组在同一次预览中确定。 */
window.RecipeDraft = (() => {
  'use strict';
  const known = value => typeof value === 'string' && !/^(?:|\?|unknown|n\/a|未知|未识别)$/i.test(value.trim());
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const refMatches = (a, b) => a?.scope === b.scope && a.recipe_id === b.recipe_id && a.version === b.version;
  const missing = '配方或模型版本待确认，请先核对来源';

  function manualEntry(recipe) {
    const {source, snapshot} = recipe;
    if (!recipe.candidate || source?.source !== 'text' || source.scope !== recipe.scope || snapshot?.source !== 'text') return false;
    if (source.type === 'manual') return source.editable_groups === true;
    return source.type === 'asset' && known(source.resource_id) && known(source.version) &&
      (typeof snapshot.style_words === 'string' || snapshot.groups?.length > 0);
  }

  function validate(recipe, image, manual = false) {
    const data = recipe.snapshot;
    if (![recipe.scope, recipe.recipe_id, recipe.version].every(known) || !Array.isArray(data?.groups)) throw Error(missing);
    if (manual) {
      const source = recipe.source;
      if (!manualEntry(recipe) || !recipe.sources?.some(row => row.recipe_version === recipe.version &&
        row.type === source.type && row.source === 'text' && row.scope === recipe.scope &&
        (source.type === 'manual' || (row.resource_id === source.resource_id && row.version === source.version)))) {
        throw Error('补录来源已变化，请刷新后重试');
      }
    } else if (recipe.candidate || !known(data.model) || !known(data.model_version) ||
        typeof data.style_words !== 'string') throw Error(missing);
    for (const group of data.groups) {
      if ((!manual && !known(group.stage)) || (group.active != null && typeof group.active !== 'boolean') ||
        !Array.isArray(group.loras) || group.loras.some(row =>
        !known(row.name) || (!manual && !known(row.version)) || typeof row.active !== 'boolean' ||
        !Number.isFinite(row.model_weight) || !Number.isFinite(row.clip_weight))) throw Error(missing);
    }
    if (image && (image.scope !== recipe.scope || !known(image.version) || !known(image.resource_id) ||
        !image.recipes?.some(ref => refMatches(ref, recipe)))) throw Error('请选择这张图关联的具体配方版本');
  }

  async function verify(recipe, image, manual = false) {
    const {scope, recipe_id, version} = recipe;
    const read = query => api('/api/intake/recipes?' + new URLSearchParams({scope, ...query}));
    const {item} = await read({view:'recipe', recipe_id, version});
    if (!refMatches(item, recipe) || !equal(item.snapshot, recipe.snapshot)) throw Error('配方版本已变化，请刷新后重试');
    if (manual && !equal(item.source, recipe.source)) throw Error('补录来源已变化，请刷新后重试');
    if (!image) return validate(item, null, manual);
    const result = await read({view:'image', resource_id:image.resource_id, version:image.version});
    if (result.item?.version !== image.version || result.item.resource_id !== image.resource_id) {
      throw Error('例图版本已变化，请刷新后重试');
    }
    validate(item, result.item, manual);
    return result.item;
  }

  function promptWithStyle(prompt, words) {
    if (!words || prompt === words || prompt.endsWith(', ' + words)) return prompt;
    if (/^\s*[[{]/.test(prompt)) throw Error('结构化提示词需要独立的画风词字段');
    return [prompt, words].filter(Boolean).join(', ');
  }

  function modelFields(draft) {
    return draft.fields.filter(f => f.key === draft.model ||
      ['ckpt_name','checkpoint_name','unet_name','diffusion_model','model_name'].includes(f.input));
  }

  function modelField(draft) {
    const models = draft.model ? draft.fields.filter(f => f.key === draft.model) : modelFields(draft);
    if (models.length > 1) throw Error('当前工作流有多个底模，请先明确主模型映射');
    return models[0]?.key;
  }

  function styleWords(data) {
    return [...new Set([data.style_words, data.artist].filter(Boolean))].join(', ');
  }

  function style(draft, data) {
    const params = {};
    const words = styleWords(data);
    const model = modelField(draft);
    if (model) params[model] = data.model;
    if (draft.fields.some(f => f.key === 'style_words')) params.style_words = words;
    else if (words) {
      if (!draft.prompt || typeof draft.params[draft.prompt] !== 'string') throw Error('当前工作流缺少可用的正向提示词');
      params[draft.prompt] = promptWithStyle(draft.params[draft.prompt], words);
    }
    if (!words && !data.groups.length) throw Error('该版本没有可应用的画风词或 LoRA 分组');
    return params;
  }

  function exactSeed(value) {
    if (!(Number.isSafeInteger(value) || typeof value === 'string') || !/^\d{1,20}$/.test(value) || BigInt(value) >= 2n ** 64n) {
      throw Error('无法精确还原采样种子，请核对原始记录');
    }
    return String(value);
  }

  function restore(draft, data) {
    if (data.workflow !== draft.workflow) throw Error('请先在创作台选择原工作流，再恢复整份草稿');
    const fields = new Map(draft.fields.map(field => [field.key, field]));
    const params = {};
    const seeds = draft.fields.filter(f => f.type === 'seed').map(f => f.key);
    const original = {...data.params};
    const model = modelField(draft);
    if (model) original[model] ??= data.model;
    if (fields.has('style_words')) original.style_words ??= data.style_words;
    if (seeds.length === 1) {
      const key = seeds[0];
      original[key] = data.seed_text ?? original[key] ?? original.seed ?? data.seed;
      if (key !== 'seed') delete original.seed;
    }
    for (const [key, value] of Object.entries(original)) {
      const target = key === 'positive' ? draft.prompt : key === 'negative' ? draft.negative : key;
      const field = fields.get(target);
      if (!field || field.type === 'loras' || Object.hasOwn(params, target) ||
          !['string','number','boolean'].includes(typeof value) ||
          (typeof value === 'number' && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw Error('原稿参数无法安全映射到当前工作流 · ' + key);
      }
      params[target] = field.type === 'seed' ? exactSeed(value) : value;
    }
    if (!draft.prompt || !fields.has(draft.prompt) || !seeds.length || seeds.some(key => !Object.hasOwn(params, key))) {
      throw Error('原稿缺少已映射的正向提示词或精确种子');
    }
    const parts = [data.character, data.clothing, data.scene, !fields.has('style_words') && data.style_words, data.artist].filter(Boolean);
    params[draft.prompt] ??= data.positive ?? (data.character && parts.join(', '));
    if (typeof params[draft.prompt] !== 'string' || !params[draft.prompt].trim()) throw Error('原稿未保留角色或正向提示词');
    if (data.negative != null && fields.has(draft.negative)) params[draft.negative] ??= data.negative;
    for (const key of [...draft.fixed, draft.variantField].filter(Boolean)) {
      if (!Object.hasOwn(params,key)) continue;
      if (String(params[key]) !== String(draft.params[key])) throw Error('固定项或工作流模式不同，请先核对 · ' + key);
      delete params[key];
    }
    if (draft.seedPlan === 'random' && seeds.some(key => !draft.fixed.includes(key))) {
      throw Error('请先在创作台将随机种子策略改为固定');
    }
    return params;
  }

  function mapGroups(box, draft, data, version, orders, optional = false) {
    if (!optional && data.groups.length > draft.groups.length) throw Error('当前工作流没有足够的可见双路 LoRA 组');
    const grouped = draft.loraGroups === 1;
    const selects = data.groups.map(({stage, loras, active}, index) => {
      if (active === false && !grouped) throw Error('当前创作台无法保留整组停用状态，请更新后重试');
      const certain = known(stage) && !['legacy','conflict'].includes(data.archive_status);
      const position = (orders?.[index] ?? index) + 1;
      const label = el('label', '', '第 ' + position + ' 组 · ' + (known(stage) ? stage : '阶段待确认')
        + (active === false ? ' · 整组停用' : '') + (loras.length ? ' → ' : ' · 清空 '));
      const select = el('select');
      const choices = [{key:'', label:'选择目标组'}, ...draft.groups];
      if (optional) choices.push({key:'', label:'跳过此组'});
      for (const {key, label} of choices) {
        const option = el('option', '', label || key);
        option.value = key;
        select.append(option);
      }
      const exact = draft.groups.find(field => field.key === stage);
      const suggested = exact?.key || (draft.groups.length === 1 ? draft.groups[0].key : '');
      const canSuggest = draft.form ? draft.groups.length === 1 : certain;
      select.value = canSuggest ? suggested : '';
      // 保留空管理器的顺序和开关，只有主动选定目标时才清空现有栈。
      if (optional && !loras.length) select.selectedIndex = select.children.length - 1;
      label.append(select);
      box.append(label);
      return select;
    });
    const skipped = select => optional && select.selectedIndex === select.children.length - 1;
    function read() {
      if (!selects.length) return {};
      const result = {};
      selects.forEach((select, index) => {
        if (skipped(select)) return;
        const key = select.value;
        if (!draft.groups.some(group => group.key === key) || Object.hasOwn(result, key)) {
          throw Error('请为每组 LoRA 选择不同的目标组');
        }
        const group = data.groups[index];
        const stack = group.loras.map(row => {
          const entry = {name:row.name, active:row.active, strength:row.model_weight, clipStrength:row.clip_weight};
          if (grouped && known(row.version)) entry.version = row.version;
          return entry;
        });
        const update = {stack};
        if (grouped) {
          if (typeof group.active === 'boolean') update.active = group.active;
          if (known(group.stage)) update.stage = group.stage;
          if (known(group.version)) update.version = group.version;
          else if (known(version)) update.version = version;
          if (!['legacy','conflict'].includes(data.archive_status)) update.order = orders?.[index] ?? index;
        }
        result[key] = update;
      });
      const slots = selects.map(select => select.value).filter(Boolean);
      return slots.length ? {loraDrafts:result, slots} : {};
    }
    const bindings = selects.map((select, index) => ({
      select, order:orders?.[index] ?? index, group:data.groups[index], skipped:() => skipped(select)
    }));
    return {read, bindings};
  }

  function advise(container, data, draft, params, mapping, title) {
    if (!window.StyleAdvice) {
      container.append(el('div','recipe-meta','画风检查信息不足，请核对底模和 LoRA。'));
      return;
    }
    return window.StyleAdvice.mount(container, data, draft, params, mapping.bindings, modelFields(draft), title);
  }

  // 测试中心的组合轴按行号归零未选成员，保留两组的独立 MODEL / CLIP 权重。
  function compareAxis(draft, left, right, patch, slots) {
    if (left.model !== right.model || left.model_version !== right.model_version ||
        !equal(left.groups.map(g => g.stage),right.groups.map(g => g.stage))) {
      throw Error('请选用相同底模版本和相同阶段的配方');
    }
    const changed = left.groups.map((g,i) => i).filter(i => !equal(left.groups[i],right.groups[i]));
    const other = style(draft, right);
    const textKey = Object.hasOwn(patch.params, 'style_words') ? 'style_words' : draft.prompt;
    const values = [patch.params[textKey], other[textKey]].map(value => value ?? draft.params[textKey]);
    if (!changed.length) {
      if (values[0] === values[1]) throw Error('两个版本的画风相同');
      if (values.some(value => !value?.trim() || /\n\s*\n/.test(value))) throw Error('对照提示词需要非空且不含空段');
      return {axis:'prompt',slot:textKey,positiveSlot:textKey,values};
    }
    if (changed.length !== 1 || values[0] !== values[1]) throw Error('对照实验每次可比较一组 LoRA 或一项画风词差异');
    const i = changed[0], slot = slots[i];
    if (left.groups[i].active === false || right.groups[i].active === false) {
      throw Error('参加对照的目标组已停用，请先核对两侧的组开关');
    }
    const before = left.groups[i].loras, after = right.groups[i].loras;
    for (const row of before) {
      if (after.some(other => other.name === row.name && other.version !== row.version)) {
        throw Error('两个配方的同名 LoRA 版本不同，请核对本机模型');
      }
    }
    const edits = before.map((row,i)=>i).filter(i=>!equal(before[i],after[i]));
    if (before.length === after.length && edits.length === 1) {
      const index = edits[0], a = before[index], b = after[index];
      if (a.active && a.model_weight !== b.model_weight && equal({...a, model_weight:b.model_weight}, b)) {
        return {axis:'strength',slot,index,values:[a.model_weight,b.model_weight]};
      }
    }
    const stack = [];
    const combinations = [before,after].map(rows => {
      const indices = [];
      for (const row of rows.filter(item => item.active)) {
        const entry = {name:row.name,active:true,strength:row.model_weight,clipStrength:row.clip_weight};
        const existing = stack.findIndex((item, index) => index >= (indices.at(-1) || 0) && equal(entry, item));
        indices.push(existing < 0 ? stack.push(entry) : existing + 1);
      }
      return indices.join('+') || '0';
    });
    if (combinations[0] === combinations[1]) throw Error('两个版本的启用组合相同');
    if (stack.length > 12) throw Error('组合对照最多支持 12 个启用槽位');
    patch.loraDrafts[slot] = {stack};
    return {axis:'combo',slot,values:combinations};
  }

  function button(label, onclick, primary=false) {
    const node = el('button', primary ? 'btn primary' : 'btn', label);
    node.type = 'button';
    node.onclick = onclick;
    return node;
  }

  // 作品按具体资源或配方的版本查找。多个作品即使风格相同也需要单独选择。
  function works(container, identity) {
    const review = el('div');
    const request = body => api('/api/studio/works', {method:'POST', body});
    let current;
    function reset() {
      current = null;
      review.replaceChildren();
    }
    async function load(body, render) {
      const ticket = current = {};
      const active = () => current === ticket && review.isConnected && !review.closest('[hidden], [inert], .panel:not(.active)');
      review.replaceChildren(el('div','recipe-meta','读取作品…'), button('取消', reset));
      try {
        const draft = window.parent.beginRecipeDraft(document);
        const result = await request(body);
        if (!active()) return;
        const actions = el('div','recipe-actions');
        review.replaceChildren(actions);
        render(result, actions, draft, active);
        actions.append(button('取消', reset));
      } catch (error) {
        if (!active()) return;
        const message = error.status === 404 ? '作品或历史服务不可用' : errText(error);
        review.replaceChildren(el('div','recipe-warn',message));
      }
    }
    function showPatch({workflow, patch, warnings}, actions, draft, active) {
      if (workflow !== draft.workflow) throw Error('请先在创作台选择原工作流 · ' + workflow);
      if (!patch?.params) throw Error('作品缺少可恢复的参数');
      const preview = el('pre','dedupe-pre',JSON.stringify(patch,null,2));
      actions.append(el('strong','', '恢复作品 · ' + workflow));
      for (const warning of warnings || []) actions.append(el('div','recipe-warn',warning.message || warning));
      actions.append(preview, button('确认恢复作品', () => {
        if (!active()) return;
        reset();
        try { draft.apply(patch); }
        catch (error) { review.append(el('div','recipe-warn',errText(error))); }
      },true));
    }
    function list(cursor) {
      const query = {action:'list', ...identity};
      if (cursor) query.cursor = cursor;
      return load(query, ({items, next_cursor}, actions) => {
        if (!items.length) actions.append(el('div','recipe-meta','此版本暂无关联作品'));
        for (const item of items) {
          const date = item.created && new Date(item.created * 1000).toLocaleString();
          const label = [date, item.workflow, item.outputs?.[0]?.filename, item.job_id].filter(Boolean).join(' · ');
          actions.append(button(label, () => load({action:'restore',job_id:item.job_id},showPatch)));
        }
        if (next_cursor) actions.append(button('下一页作品', () => list(next_cursor)));
      });
    }
    if (!IS_STANDALONE && window.parent.beginRecipeDraft) {
      if (window.parent.MimiWorks?.related) {
        container.append(button('查看关联原图', () => window.parent.MimiWorks.related(identity)));
      }
      container.append(button('从关联作品恢复', () => list()), review);
    }
  }

  function previewHeader(form, heading, draft) {
    const seeds = draft.fields.filter(f => f.type === 'seed').map(f => f.key + ' ' + draft.params[f.key]);
    const context = draft.form ? '生图表单' : '草稿修订 ' + draft.revision;
    form.append(el('strong','', heading + ' · ' + draft.workflow + ' · ' + context),
      el('div','recipe-meta','当前正向 · ' + (draft.params[draft.prompt] || '空')),
      el('div','recipe-meta','当前种子 · ' + (seeds.join(' / ') || '工作流默认')));
  }

  function archiveRef(item) {
    if (!item.library_id || !item.file || !item.archive_version) return;
    return {scope:'intake-style', recipe_id:JSON.stringify([item.library_id,item.file]), version:item.archive_version};
  }
  function archiveRecipe(item) {
    const ref = archiveRef(item);
    const {style_words, artist} = item;
    if (ref) return {...ref,title:item.title,snapshot:{style_words,artist}};
  }
  async function verifyArchive(item) {
    const query = new URLSearchParams({q:item.file,limit:200});
    const {items} = await api('/api/intake/styles?' + query);
    const matches = items.filter(row => row.file === item.file && row.library_id === item.library_id && row.path === item.path);
    const latest = matches[0];
    if (matches.length !== 1 || latest.archive_version !== item.archive_version ||
        latest.archive_status !== item.archive_status ||
        (item.archive_status === 'complete' && !equal(latest.archive_groups,item.archive_groups))) {
      throw Error('画风档案已变化或不可用，请刷新后重新预览');
    }
  }

  function archivePrompts(dialog, draft, item, replacement, manual = false) {
    const params = {}, prompts = [];
    if (replacement) {
      const key = modelField(draft);
      if (!key) throw Error('当前工作流没有可替换的底模字段');
      params[key] = replacement;
      dialog.append(el('div','recipe-meta','底模 → ' + replacement));
    }
    const options = [
      {key:draft.prompt,label:'正向',value:item.positive},
      {key:draft.negative,label:'负向',value:item.negative},
    ];
    const words = styleWords(item);
    if (words) {
      const slot = draft.fields.some(field => field.key === 'style_words') ? 'style_words' : draft.prompt;
      options.push({key:slot,label:'画风词',value:words,append:slot === draft.prompt});
    }
    for (const {key,label,value,append} of options) {
      const clear = manual && key === draft.negative && value === '';
      if (!clear && (!value || (value === draft.params[key] && !(manual && append)))) continue;
      const row = el('label','check'), use = el('input');
      use.type = 'checkbox';
      use.disabled = !key || !draft.fields.some(f => f.key === key) || draft.fixed.includes(key);
      use.checked = !clear && !use.disabled;
      if (key === draft.negative) dialog.append(el('div','recipe-meta','当前负向 · ' + (draft.params[key] || '空或工作流默认')));
      const action = clear ? '清空当前内容' : append ? '追加到正向' : '替换为档案内容';
      row.append(use, el('span','',label + (use.disabled ? '字段未映射或已固定' : action)));
      dialog.append(row,el('pre','dedupe-pre',value || '（空）'));
      prompts.push({key,use,value,append});
    }
    return {params,prompts};
  }

  function selectedPrompts(base, prompts, draft) {
    const params = {...base};
    for (const {key,use,value,append} of prompts) {
      if (!use.checked) continue;
      params[key] = append ? promptWithStyle(params[key] ?? draft.params[key] ?? '',value) : value;
    }
    return params;
  }

  // 按原阶段逐行映射，避免使用去重后的 all_loras 或清空跳过的组。
  function archiveGroups(dialog, fields, draft, item, optional = false) {
    const groups = [], orders = [];
    item.groups.forEach((group,index) => {
      const canMapEmpty = optional && draft.loraGroups === 1 && typeof group.active === 'boolean';
      if (!group.loras.length && !canMapEmpty) {
        if (group.active === false) throw Error('停用组缺少成员，请保留原档并单独载入其他组');
        return;
      }
      orders.push(item.sourceIndex ?? index);
      groups.push({...group, loras:group.loras.map(row => ({...row,active:row.active !== false,
        clip_weight:row.clip_weight ?? row.model_weight}))});
    });
    if (groups.length) dialog.append(el('div','recipe-meta','只替换所选目标组，其他组和种子沿用当前草稿。'));
    if (draft.form && groups.length && draft.groups.length > 1) {
      dialog.append(el('div','recipe-warn','当前模式有多个 LoRA 目标组，请为每组选择对应字段。'));
    }
    if (!draft.form && groups.some(group => !known(group.stage))) {
      dialog.append(el('div','recipe-warn','档案缺少阶段信息，请手动选择目标组。'));
    }
    if (groups.length < item.groups.length) dialog.append(el('div','recipe-warn','空组或已全部跳过的组沿用当前草稿。'));
    const mapped = mapGroups(fields,draft,{groups,archive_status:item.archive_status},item.archive_version,orders,optional);
    groups.forEach((group,index) => {
      const lines = group.loras.map(row => [row.active ? '启用' : '停用',row.name,row.version,
        '模型 ' + row.model_weight,'CLIP ' + row.clip_weight].filter(Boolean).join(' · '));
      fields.children[index].append(el('pre','dedupe-pre',lines.join('\n')));
    });
    return mapped;
  }

  function archive(draft, item, replacement, warning) {
    const dialog = el('dialog','asset-info archive-preview');
    dialog.setAttribute('aria-label','画风档案预览');
    previewHeader(dialog, item.title || item.file, draft);
    if (warning) dialog.append(el('div','recipe-warn',warning));
    if (item.archive_status === 'conflict') dialog.append(el('div','recipe-warn',
      '档案与分组记录不匹配，仅显示旧档案可读内容。请核对原序，手动选择目标组。'));
    else if (item.archive_status !== 'complete' && item.groups.length) dialog.append(el('div','recipe-warn',
      '旧档案的组开关和停用行原序待确认，请核对阶段与目标组。'));
    if (item.archive_version) dialog.append(el('div','recipe-meta','档案版本 · ' + item.archive_version));
    if (item.archive_status === 'complete' && draft.loraGroups !== 1 && item.groups.length) {
      dialog.append(el('div','recipe-warn','当前创作台只能载入各行和权重，无法保存来源版本与组序。'));
    }
    if (item.inactive?.length) dialog.append(el('div','recipe-warn',
      '档案中有 ' + item.inactive.length + ' 条停用记录未标明原分组，仅载入有分组的行。'));
    const {params:base,prompts} = archivePrompts(dialog,draft,item,replacement);
    const fields = el('div','recipe-fields');
    const mapped = archiveGroups(dialog,fields,draft,item);
    // 独立表单只有唯一落点且来源完整时沿用一键载入。其余情况先核对再写入。
    if (draft.form && draft.groups.length === 1 && item.archive_status === 'complete' &&
        item.groups.length === 1 && item.groups[0].loras.length && !warning && !replacement &&
        prompts.every(({use}) => !use.disabled)) {
      const {loraDrafts} = mapped.read();
      const params = selectedPrompts(base,prompts,draft);
      return verifyArchive(item).then(() => {
        draft.applyArchive({params,loraDrafts});
        if (draft.advice) advise(draft.advice,item,draft,params,mapped,'载入时的画风检查');
      });
    }
    const advice = advise(dialog,item,draft,base,mapped);
    const status = el('div','recipe-warn'), bar = el('div','recipe-actions');
    status.setAttribute('role','alert');
    const confirm = button('确认应用', async () => {
      if (!dialog.open || confirm.disabled) return;
      let params, target;
      try {
        target = mapped.read();
        params = selectedPrompts(base,prompts,draft);
        if (!target.slots && !Object.keys(params).length) throw Error('没有可应用的变化，请核对分组和提示词');
      } catch (error) {
        status.textContent = errText(error);
        return;
      }
      const patch = {params};
      if (target.loraDrafts) patch.loraDrafts = target.loraDrafts;
      confirm.disabled = fields.inert = true;
      for (const {use} of prompts) use.disabled = true;
      try {
        if (item.archive_version) await verifyArchive(item);
        if (!dialog.open) return;
        dialog.close('confirmed');
      } catch (error) {
        if (!dialog.open) return;
        dialog.close('failed');
        return (draft.reportError || toast)(errText(error),'err');
      }
      try {
        draft.applyArchive(patch, target.slots?.[0], archiveRecipe(item));
        if (advice && draft.advice) draft.advice.replaceChildren(advice);
      }
      catch (error) { (draft.reportError || toast)(errText(error),'err'); }
    },true);
    bar.append(confirm,button('取消',()=>dialog.close()));
    dialog.append(fields,status,bar);
    document.body.append(dialog);
    dialog.showModal();
    return new Promise(resolve => {
      dialog.onclose = () => {
        if (!dialog.returnValue) draft.cancel?.();
        dialog.remove();
        resolve();
      };
    });
  }

  function mount(container, recipe, {image, compare, onApplied}={}) {
    const actions = el('div','recipe-actions'), review = el('div');
    container.append(actions,review);
    const manual = manualEntry(recipe);
    const data = recipe.snapshot;
    let current;
    const fail = error => {
      const text = errText(error);
      review.replaceChildren(el('div','recipe-warn',text));
      toast(text,'err');
    };
    function begin(mode) {
      current = null;
      const comparing = mode === 'compare', restoring = mode === 'restore';
      try {
        validate(recipe,image,manual);
        if (comparing) {
          validate(compare);
          if (compare.scope !== recipe.scope) throw Error('请选择同一库内的配方');
        }
        if (IS_STANDALONE || !window.parent.beginRecipeDraft) throw Error('请从本机管理员工作台打开画风库');
        const draft = window.parent.beginRecipeDraft(document);
        const form = el('section','recipe-section');
        const heading = mode === 'manual' ? '使用手补内容' : comparing ? '对照生成' : restoring ? '恢复整份草稿' : '应用画风';
        previewHeader(form, heading, draft);
        const fields = el('div','recipe-fields');
        let mapped, params, prompts, picture = image;
        if (manual) {
          form.append(el('div','recipe-warn','手动登记，沿用当前工作流、底模和种子。请核对未记录的版本与分组。'));
          const content = mode === 'manual' ? data : {style_words:data.style_words};
          prompts = archivePrompts(form,draft,content,null,true).prompts;
          mapped = archiveGroups(form,fields,draft,{groups:data.groups,archive_version:recipe.version},true);
          if (recipe.source.type === 'asset') {
            const source = recipe.source.image || recipe.source;
            picture ||= recipe.images.find(row => row.recipe_version === recipe.version &&
              row.resource_id === source.resource_id && row.version === source.version);
            if (recipe.source.image && !picture) throw Error('原例图已变化或解除关联，请核对来源后重试');
          }
        } else {
          params = restoring ? restore(draft, data) : style(draft,data);
          form.append(el('div','recipe-meta',restoring ? '以下字段会替换当前编辑' : '沿用当前角色、场景与种子'));
          for (const [key,value] of Object.entries(params)) {
            form.append(el('div','recipe-meta',key + ' → ' + (value === '' ? '空' : value)));
          }
          if (comparing) form.append(el('div','recipe-meta','对照版本 · ' + compare.title + ' · ' + compare.version));
          mapped = mapGroups(fields,draft,data,recipe.version);
        }
        advise(form,data,draft,params,mapped,comparing ? '原画风检查' : '画风检查');
        if (comparing) {
          const bindings = mapped.bindings.map((binding,index) => ({...binding,group:compare.snapshot.groups[index]}));
          if (bindings.every(binding => binding.group)) {
            advise(form,compare.snapshot,draft,params,{bindings},'对照画风检查');
          }
        }
        const bar = el('div','recipe-actions');
        const confirm = button(comparing ? '打开对照实验' : restoring ? '确认恢复' : '确认应用', async () => {
          if (current !== form || confirm.disabled) return;
          const active = () => current === form && form.isConnected && !form.closest('[hidden], [inert], .panel:not(.active)');
          try {
            const {loraDrafts, slots} = mapped.read();
            if (manual) {
              params = selectedPrompts({},prompts,draft);
              if (!slots && !Object.keys(params).length) throw Error('请选择要应用的补录字段');
            }
            const patch = {params};
            if (loraDrafts) patch.loraDrafts = loraDrafts;
            const axis = comparing && compareAxis(draft,data,compare.snapshot,patch,slots);
            confirm.disabled = fields.inert = true;
            for (const {use} of prompts || []) use.disabled = true;
            const [source] = await Promise.all([verify(recipe,picture,manual), comparing && verify(compare)]);
            if (!active()) return;
            current = null;
            if (comparing) await draft.compare(patch,axis);
            else if (manual) draft.applyArchive(patch,slots?.[0],recipe,source);
            else draft.apply(patch, recipe, source);
            review.replaceChildren();
          } catch (error) {
            if (current && !active()) return;
            if (!confirm.disabled) return toast(errText(error),'err');
            current = null;
            fail(error);
            return;
          }
          if (!comparing) {
            try { await onApplied?.(); }
            catch (error) { fail(Error('草稿已应用，使用记录未更新 · ' + errText(error))); }
          }
        },true);
        bar.append(confirm,button('取消',()=>{ current=null; review.replaceChildren(); }));
        if (fields.children.length) form.append(fields);
        form.append(bar);
        current = form;
        review.replaceChildren(form);
        confirm.focus();
      } catch (error) { fail(error); }
    }
    if (manual) {
      if (data.style_words || data.groups?.length) actions.append(button('应用画风',()=>begin('style'),true));
      if (recipe.source.type === 'asset' && (data.positive || data.negative || data.negative === '')) {
        actions.append(button('使用手补内容',()=>begin('manual')));
      }
      actions.append(el('span','recipe-meta','手动登记 · 可选字段填入当前草稿'));
      return;
    }
    actions.append(button('应用画风',()=>begin('style'),true),button('恢复整份草稿',()=>begin('restore')));
    if (compare) actions.append(button('对照生成',()=>begin('compare')));
  }
  return {mount, works, archive, verifyArchive, archiveRef, archiveRecipe};
})();
