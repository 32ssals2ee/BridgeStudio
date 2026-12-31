/* 统一抽取只产生候选。确认时取原票据，按选中行回填一次。 */
'use strict';

function drawRules(exclude, exclusive) {
  function reference(value) {
    const [provider, source_id, ...key] = value.trim().split('/');
    if (!provider || !source_id || !key.join('/')) throw Error('请用 提供者/来源/条目 填写规则。');
    return {provider, source_id, entry_id:key.join('/')};
  }
  const lines = value => value.split(/\r?\n/).filter(line => line.trim());
  return {exclude:lines(exclude).map(reference), exclusive:lines(exclusive).map(line => {
    const group = line.split(/[,，]/).map(reference);
    if (group.length < 2) throw Error('每组互斥至少需要两个条目。');
    return group;
  })};
}

function drawRow(result, position) {
  const items = result.items.filter(row => row.position === position);
  if (!items.length) throw Error('请先选择搭配。');
  // 与作品历史一样，取原位置的完整一行，由草稿统一适配到新批次。
  return {...result, items};
}

function drawGroups(snapshot) {
  // 旧提示词快照的顶层 loras 没有阶段，需要用户指定目标。
  if (!snapshot) return [];
  if (snapshot.groups) return snapshot.groups;
  return snapshot.loras?.length ? [{loras:snapshot.loras}] : [];
}

function drawPatch(draft, draw, targets, replace) {
  const {content, prompt, negative} = draft;
  const params = {}, texts = new Map(), groups = {}, materials = [...(content.materials || [])];
  function append(key, value) {
    if (!value) return;
    if (!key || typeof content.params[key] !== 'string') throw Error('工作流缺少对应的文本输入，请先核对映射。');
    if (!texts.has(key)) texts.set(key, []);
    texts.get(key).push(value);
  }
  const patch = {params, draw};
  for (const item of draw.items) {
    const {snapshot, resource, recipe, field} = item;
    if (resource) materials.push(resource);
    if (recipe) {
      if (!snapshot) throw Error('请重新抽取带有版本快照的画风。');
      if (content.selected?.resource_id) materials.push(content.selected);
      const prior = content.selected;
      patch.selected = {...(prior && typeof prior === 'object' && !prior.resource_id ? prior : {}), ...recipe};
      // 只有标题的配方也可带 LoRA，条目显示名不能当作画风词。
      const words = [...new Set([snapshot.style_words, snapshot.artist].filter(Boolean))].join(', ');
      append(draft.fields.some(f => f.key === 'style_words') ? 'style_words' : prompt, words);
      for (const [order, group] of drawGroups(snapshot).entries()) {
        const key = targets[order];
        if (key === null) continue;
        if (!key || Object.hasOwn(groups, key)) throw Error('请为每组 LoRA 选择不同的目标或明确跳过。');
        if (draft.loraGroups !== 1) throw Error('创作台无法保留 LoRA 组开关和版本，请更新后再试。');
        if (!group.loras.length && group.active === false) throw Error('停用组缺少成员，请保留原档并跳过此组。');
        const stack = group.loras.map(row => ({name:row.name, strength:row.model_weight,
          clipStrength:row.clip_weight ?? row.model_weight, active:row.active !== false, ...(row.version && {version:row.version})}));
        const update = {order, stack, version:recipe.version};
        if (group.stage) update.stage = group.stage;
        if (typeof group.active === 'boolean') update.active = group.active;
        draft.loraParams(update);
        groups[key] = update;
      }
    } else {
      const exact = draft.fields.find(f => f.key === field && f.type === 'textarea');
      const key = field === 'negative' ? negative : field === 'prompt' ? prompt : exact?.key || prompt;
      append(key, item.text);
    }
    append(negative, item.negative);
  }
  for (const [key, parts] of texts) {
    const before = replace ? '' : content.params[key];
    if (/^\s*[[{]/.test(before)) throw Error('结构化文本不能直接追加，请检查目标后选择替换。');
    params[key] = [before, ...parts].filter(Boolean).join(', ');
  }
  if (Object.keys(groups).length) patch.loraDrafts = groups;
  if (!texts.size && !patch.loraDrafts && !draw.items.some(item => item.resource)) {
    throw Error('没有可应用的文本或 LoRA 组。');
  }
  if (materials.length) {
    const identity = ({scope,resource_id,version}) => JSON.stringify([scope,resource_id,version]);
    const seen = new Set();
    patch.materials = materials.filter(ref => {
      const key = identity(ref);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  return patch;
}

window.bindCrossDraw = function(nativeOptions) {
  const status = $('#drawStatus'), results = $('#drawResults'), controls = $('#drawControls');
  const preview = $('#drawPreview'), count = $('#drawCount'), seed = $('#drawSeed');
  const exclude = $('#drawExclude'), exclusive = $('#drawExclusive'), unique = $('#drawUnique');
  const button = (text, onclick) => el('button', {class:'btn', type:'button', text, onclick});
  let generation = 0, options, filters, active, position, busy;
  const locked = new Set();

  function report(message, error=false) {
    status.textContent = message;
    status.className = error ? 'mix-error' : 'hint';
  }
  function pending(value) {
    busy = results.inert = value;
    preview.disabled = value || !options || !!locked.size;
  }
  function reset() {
    generation++;
    active = null;
    locked.clear();
    position = 0;
    results.replaceChildren();
    pending(false);
    report('预览后选一条填入创作草稿。');
  }
  count.oninput = unique.onchange = reset;
  for (const input of [seed, exclude, exclusive]) {
    input.oninput = () => {
      if (busy) reset();
      if (active) report('新条件将在下次预览或重抽时生效。');
    };
  }
  function change() {
    reset();
    exclude.value = exclusive.value = '';
  }
  async function open(data) {
    filters = data?.filters;
    options = null;
    change();
    count.disabled = unique.disabled = true;
    controls.replaceChildren();
    const turn = generation;
    report('正在读取可用来源…');
    try {
      const {providers} = await request('draw/providers');
      if (turn !== generation) return;
      if (filters && !providers.some(row => row.provider === 'extractor' && row.id === 'recipes')) {
        throw Error('画风来源不可用，请确认画风库仍已加载。');
      }
      options = window.drawControls(controls, providers, {filters, nativeOptions, change});
      count.disabled = unique.disabled = false;
      reset();
    } catch (error) {
      if (turn === generation) report(error.message + ' · 请刷新来源。', true);
    }
  }
  $('#drawReload').onclick = () => open({filters});

  function addRule(key, group) {
    const input = group ? exclusive : exclude;
    const separator = group && input.value.trim() ? ', ' : '\n';
    input.value = input.value ? input.value + separator + key : key;
    $('#drawRules').open = true;
    report('规则将在下次预览或重抽时生效。');
  }
  function render() {
    const {draft, data:{result}} = active;
    const row = drawRow(result, position);
    const reroll = options.supports('reroll');
    const heading = [result.strategy_provider + '/' + result.strategy + ' @' + result.strategy_version,
      '抽取种子 ' + result.draw_seed, draft.workflow + ' · 草稿修订 ' + draft.revision];
    results.replaceChildren(el('div', {class:'hint', text:heading.join(' · ')}));
    if (result.count > 1) {
      const select = el('select', {id:'drawPosition', onchange() { position = Number(select.value); render(); }});
      const titles = Array.from({length:result.count}, () => []);
      for (const item of result.items) titles[item.position].push(item.text.slice(0,32));
      titles.forEach((parts, i) => select.add(new Option((i+1) + ' · ' + parts.join(' / '), i, false, i === position)));
      results.append(el('label', {}, '应用哪条搭配', select));
    }
    const targets = [], rerolls = new Map();
    const unlocked = () => row.items.map(item => item.field).filter(key => !locked.has(key));
    const rowTools = el('div', {class:'mix-tools'});
    for (const item of row.items) {
      const key = [item.provider,item.source_id,item.entry_id].join('/');
      const tools = el('div', {class:'mix-tools'}, el('h3', {text:item.field}));
      if (reroll) {
        const lock = el('input', {type:'checkbox', checked:locked.has(item.field), onchange() {
          if (lock.checked) locked.add(item.field);
          else locked.delete(item.field);
          pending(false);
          rerolls.get(item.field).hidden = lock.checked;
          rowTools.hidden = !unlocked().length;
        }});
        tools.append(el('label', {}, lock, '锁定此字段（所有行）'));
        const rerollOne = button('只重抽此项', () => draw([item.field], position));
        rerollOne.hidden = lock.checked;
        rerolls.set(item.field,rerollOne);
        tools.append(rerollOne);
      }
      const info = el('details', {}, el('summary', {text:key + ' @' + item.source_version}),
        el('pre', {text:JSON.stringify(item,null,2)}), el('div', {class:'mix-tools'},
          button('加入排除', () => addRule(key,false)), button('加入末组互斥', () => addRule(key,true))));
      results.append(tools, el('pre', {class:'mix-caption', text:item.text}), info);
      if (item.negative) results.append(el('pre', {text:'反向 · ' + item.negative}));
      for (const group of drawGroups(item.snapshot)) {
        const select = el('select', {onchange:update});
        select.add(new Option('选择目标组',''));
        for (const field of draft.groups) {
          const exact = group.loras.length > 0 && group.stage !== 'unknown' && field.key === group.stage;
          select.add(new Option(field.label || field.key, field.key, false, exact));
        }
        select.add(new Option('跳过此组',''));
        const label = (group.stage || '阶段待确认') + (group.active === false ? ' · 整组停用' : '') +
          (group.loras.length ? ' · ' + group.loras.length + ' 条 → ' : ' · 清空目标 → ');
        results.append(el('label', {}, label, select));
        targets.push(select);
      }
    }
    if (reroll) {
      if (row.items.length > 1) rowTools.append(button('重抽本行未锁字段', () => draw(unlocked(),position)));
      if (result.count > 1) rowTools.append(button('重抽各行未锁字段', () => draw(unlocked())));
      rowTools.hidden = !unlocked().length;
      results.append(rowTools);
    }
    const replace = el('input', {type:'checkbox', onchange:update});
    const summary = el('pre', {class:'mix-caption', id:'drawPatch'});
    const apply = button('确认填入创作草稿', confirmRow);
    apply.id = 'drawApply';
    apply.classList.add('btn-primary');
    results.append(el('label', {}, replace, '替换命中的文本字段（默认追加）'), summary, apply);
    function update() {
      try {
        const keys = targets.map(node => node.selectedIndex === node.length-1 ? null : node.value);
        const patch = drawPatch(draft, row, keys, replace.checked);
        active.patch = patch;
        summary.textContent = Object.entries(patch.params).map(([key,value]) => key + ' → ' + value)
          .concat(Object.entries(patch.loraDrafts || {}).map(([key,g]) => key + ' → ' +
            (g.active === false ? '整组停用 · ' : '') + g.stack.map(r => (r.active ? '' : '停用 ') + r.name + ' ' + r.strength + '/' + r.clipStrength).join(', '))).join('\n');
        apply.disabled = false;
      } catch (error) {
        active.patch = null;
        summary.textContent = error.message;
        apply.disabled = true;
      }
    }
    update();
  }

  function fail(error) {
    const invalid = ['CAPABILITY_NOT_FOUND','CAPABILITY_AMBIGUOUS','DRAW_VERSION_CONFLICT','ASSET_CONFLICT',
      'DRAFT_CONFLICT','STALE_PREVIEW','FORBIDDEN','UNAUTHORIZED'].includes(error.code);
    if (invalid) reset();
    report(error.message + (invalid ? ' · 请刷新来源并重新预览。' : ''), true);
  }
  async function draw(scope, index) {
    if (busy || !options || (!scope && locked.size)) return;
    const turn = ++generation;
    pending(true);
    try {
      const draft = scope ? active.draft : parent.beginDrawDraft(document);
      draft.check();
      const {draft_id,revision} = draft;
      const body = {...options.read(), draft_id, revision, unique:unique.checked, count:Number(count.value),
        ...drawRules(exclude.value, exclusive.value)};
      if (!Number.isInteger(body.count) || body.count < 1 || body.count > 50) throw Error('请抽取 1 到 50 条搭配。');
      if (seed.value.trim()) {
        if (!/^\d+$/.test(seed.value.trim()) || !Number.isSafeInteger(Number(seed.value))) throw Error('抽取种子须为 0 到 9007199254740991 的整数。');
        body.draw_seed = Number(seed.value);
      }
      if (scope) Object.assign(body, {scope, previous:active.data.ticket, locked:[...locked], position:index});
      report('正在抽取…');
      const data = await request('draw/preview', {body});
      if (turn !== generation) return;
      draft.check();
      if (['empty','cancelled','conflict'].includes(data.status)) {
        report(data.message || '没有符合条件的候选，请调整条件。', true);
        return;
      }
      if (data.status !== 'ok' || !data.ticket || data.draft_id !== draft_id || data.revision !== revision ||
          data.result?.count !== body.count || !data.result.items?.length) throw Error('预览与当前请求不匹配，请重新预览。');
      if (!scope) position = 0;
      active = {data, draft};
      render();
      const hint = seed.value.trim() && options.supports('reroll') ? '更换种子或留空可随机重抽。' : '确认后可在创作台继续编辑。';
      report(data.result.warnings?.join('\n') || hint);
    } catch (error) {
      if (turn === generation) fail(error);
    } finally {
      if (turn === generation) pending(false);
    }
  }
  async function confirmRow() {
    if (busy || !active?.patch) return;
    const turn = ++generation;
    const {draft, data, patch} = active;
    pending(true);
    try {
      draft.check();
      report('正在核对来源和草稿…');
      const {ticket,draft_id,revision} = data;
      const reply = await request('draw/apply', {body:{ticket,draft_id,revision}});
      if (turn !== generation) return;
      if (reply.status !== 'ok' || reply.ticket !== ticket || reply.draft_id !== draft_id || reply.revision !== revision ||
          JSON.stringify(reply.result) !== JSON.stringify(data.result)) throw Error('确认结果与预览不匹配');
      draft.check();
      await draft.apply(patch);
      if (turn !== generation) return;
      reset();
      report('已确认本次搭配。');
    } catch (error) {
      if (turn !== generation) return;
      reset();
      report(error.message.includes('重新预览') ? error.message : error.message + ' · 请重新预览。', true);
    }
  }
  preview.onclick = () => draw();
  return {open, leave:reset};
};
