/* 画风库 → 当前创作草稿与测试中心。版本、草稿及分组在同一次预览中确定。 */
window.RecipeDraft = (() => {
  'use strict';
  const known = value => typeof value === 'string' && !/^(?:|\?|unknown|n\/a|未知|未识别)$/i.test(value.trim());
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const refMatches = (a, b) => a?.scope === b.scope && a.recipe_id === b.recipe_id && a.version === b.version;
  const missing = '配方或模型版本待确认，请先核对来源';

  function validate(recipe, image) {
    const data = recipe.snapshot;
    if (![recipe.scope, recipe.recipe_id, recipe.version, data?.model, data?.model_version].every(known) ||
        recipe.candidate || !Array.isArray(data.groups) || typeof data.style_words !== 'string') throw Error(missing);
    for (const group of data.groups) {
      if (!known(group.stage) || !Array.isArray(group.loras) || group.loras.some(row =>
        !known(row.name) || !known(row.version) || typeof row.active !== 'boolean' ||
        !Number.isFinite(row.model_weight) || !Number.isFinite(row.clip_weight))) throw Error(missing);
    }
    if (image && (image.scope !== recipe.scope || !known(image.version) || !known(image.resource_id) ||
        !image.recipes?.some(ref => refMatches(ref, recipe)))) throw Error('请选择这张图关联的具体配方版本');
  }

  async function verify(recipe, image) {
    const {scope, recipe_id, version} = recipe;
    const read = query => api('/api/intake/recipes?' + new URLSearchParams({scope, ...query}));
    const {item} = await read({view:'recipe', recipe_id, version});
    if (!refMatches(item, recipe) || !equal(item.snapshot, recipe.snapshot)) throw Error('配方版本已变化，请刷新后重试');
    if (!image) return validate(item);
    const result = await read({view:'image', resource_id:image.resource_id, version:image.version});
    if (result.item?.version !== image.version || result.item.resource_id !== image.resource_id) {
      throw Error('例图版本已变化，请刷新后重试');
    }
    validate(item, result.item);
    return result.item;
  }

  function promptWithStyle(prompt, words) {
    if (!words || prompt === words || prompt.endsWith(', ' + words)) return prompt;
    if (/^\s*[[{]/.test(prompt)) throw Error('结构化提示词需要独立的画风词字段');
    return [prompt, words].filter(Boolean).join(', ');
  }

  function modelField(draft) {
    const models = draft.fields.filter(f => draft.model ? f.key === draft.model :
      ['ckpt_name','checkpoint_name','unet_name','diffusion_model','model_name'].includes(f.input));
    if (models.length > 1) throw Error('当前工作流有多个底模，请先明确主模型映射');
    return models[0]?.key;
  }

  function style(draft, data) {
    const params = {};
    const words = [...new Set([data.style_words, data.artist].filter(Boolean))].join(', ');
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

  function mapGroups(box, draft, data) {
    if (data.groups.length > draft.groups.length) throw Error('当前工作流没有足够的可见双路 LoRA 组');
    const selects = data.groups.map(({stage, loras}, index) => {
      const label = el('label', '', '第 ' + (index + 1) + ' 组 · ' + stage + (loras.length ? ' → ' : ' · 清空 '));
      const select = el('select');
      for (const {key, label} of [{key:'', label:'选择目标组'}, ...draft.groups]) {
        const option = el('option', '', label || key);
        option.value = key;
        select.append(option);
      }
      const exact = draft.groups.find(field => field.key === stage);
      select.value = exact?.key || (draft.groups.length === 1 ? draft.groups[0].key : '');
      label.append(select);
      box.append(label);
      return select;
    });
    return () => {
      if (!selects.length) return {};
      const result = {};
      selects.forEach((select, index) => {
        const key = select.value;
        if (!key || Object.hasOwn(result, key)) throw Error('请为每组 LoRA 选择不同的目标组');
        result[key] = {stack:data.groups[index].loras.map(row => ({name:row.name, active:row.active,
          strength:row.model_weight, clipStrength:row.clip_weight}))};
      });
      return {loraDrafts:result, slots:selects.map(select => select.value)};
    };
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
      container.append(button('从关联作品恢复', () => list()), review);
    }
  }

  function mount(container, recipe, {image, compare, onApplied}={}) {
    const actions = el('div','recipe-actions'), review = el('div');
    container.append(actions,review);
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
        validate(recipe,image);
        if (comparing) {
          validate(compare);
          if (compare.scope !== recipe.scope) throw Error('请选择同一库内的配方');
        }
        if (IS_STANDALONE || !window.parent.beginRecipeDraft) throw Error('请从本机管理员工作台打开画风库');
        const draft = window.parent.beginRecipeDraft(document);
        const data = recipe.snapshot;
        const params = restoring ? restore(draft, data) : style(draft,data);
        const form = el('section','recipe-section');
        const heading = comparing ? '对照生成' : restoring ? '恢复整份草稿' : '应用画风';
        const seeds = draft.fields.filter(f => f.type === 'seed').map(f => f.key + ' ' + draft.params[f.key]);
        form.append(el('strong','', heading + ' · ' + draft.workflow + ' · 草稿修订 ' + draft.revision),
          el('div','recipe-meta','当前正向 · ' + (draft.params[draft.prompt] || '空')),
          el('div','recipe-meta','当前种子 · ' + (seeds.join(' / ') || '工作流默认')),
          el('div','recipe-meta',restoring ? '以下字段会替换当前编辑' : '沿用当前角色、场景与种子'));
        for (const [key,value] of Object.entries(params)) {
          form.append(el('div','recipe-meta',key + ' → ' + (value === '' ? '空' : value)));
        }
        if (comparing) form.append(el('div','recipe-meta','对照版本 · ' + compare.title + ' · ' + compare.version));
        const fields = el('div','recipe-fields');
        const mapped = mapGroups(fields,draft,data);
        const bar = el('div','recipe-actions');
        const confirm = button(comparing ? '打开对照实验' : restoring ? '确认恢复' : '确认应用', async () => {
          if (current !== form || confirm.disabled) return;
          const active = () => current === form && form.isConnected && !form.closest('[hidden], [inert], .panel:not(.active)');
          try {
            const {loraDrafts, slots} = mapped();
            const patch = {params};
            if (loraDrafts) patch.loraDrafts = loraDrafts;
            const axis = comparing && compareAxis(draft,data,compare.snapshot,patch,slots);
            confirm.disabled = fields.inert = true;
            const [source] = await Promise.all([verify(recipe,image), comparing && verify(compare)]);
            if (!active()) return;
            current = null;
            if (comparing) await draft.compare(patch,axis);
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
    actions.append(button('应用画风',()=>begin('style'),true),button('恢复整份草稿',()=>begin('restore')));
    if (compare) actions.append(button('对照生成',()=>begin('compare')));
  }
  return {mount, works};
})();
