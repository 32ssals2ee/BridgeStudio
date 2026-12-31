/* 画风详情 · 对比选定版本，调整只写入派生快照。 */
window.RecipeVariants = (() => {
  'use strict';

  const labels = {model:'底模', model_version:'底模版本', artist:'画师', style_words:'画风词'};
  const state = active => active === true ? '启用' : active === false ? '停用' : '开关未知';
  const value = text => text == null || text === '' ? '未记录' : String(text);

  function memberFields(row) {
    if (row.model_weight == null && typeof row.strength === 'number') {
      const {strength, ...member} = row;
      return {...member, model_weight:strength};
    }
    return row;
  }

  // 早期提示词直接带 loras 和模型对象，缺少的版本、开关及 CLIP 权重保留未知状态。
  function fields(snapshot) {
    const data = {...snapshot};
    if (data.model && typeof data.model === 'object') {
      const {unet, clip, vae} = data.model;
      data.model = unet || '';
      if (clip != null) data.clip ??= clip;
      if (vae != null) data.vae ??= vae;
    }
    if (!data.groups && Array.isArray(data.loras)) {
      data.groups = [{loras:data.loras}];
      delete data.loras;
    }
    // 索引允许保留旧格式候选。结构异常时仅供查阅，避免另存时漏掉未知成员。
    data.groups ??= [];
    if (!Array.isArray(data.groups) || data.groups.some(group => !Array.isArray(group?.loras) ||
        group.loras.some(row => !row || typeof row !== 'object' || Array.isArray(row)))) return null;
    data.groups = data.groups.map(group => ({...group, loras:group.loras.map(memberFields)}));
    return data;
  }

  function snapshotView(data, title) {
    const box = el('section', 'recipe-section');
    box.append(el('strong', '', title), el('div', 'recipe-meta',
      '底模 ' + value(data.model) + ' · 版本 ' + value(data.model_version)));
    if (data.artist) box.append(el('div', 'recipe-meta', '画师 ' + data.artist));
    box.append(el('div', 'recipe-meta', '画风词 ' + (data.style_words === '' ? '无' : value(data.style_words))));
    if (data.trigger) box.append(el('div', 'recipe-meta', '触发词 ' + data.trigger));
    if (!data.groups.length) box.append(el('div', 'recipe-meta', '无 LoRA'));
    let position = 0;
    data.groups.forEach((group, index) => {
      const block = el('div', 'group');
      block.append(el('strong', 'group-stage', (index + 1) + ' · ' + stageLabel(group.stage)
        + (group.active === false ? ' · 整组停用' : '')));
      if (group.unet) block.append(el('div', 'group-unet', group.unet));
      for (const member of group.loras) {
        const row = el('div', 'lora-row');
        row.append(el('span', 'nm', '#' + (++position) + ' ' + value(member.name) + ' · 版本 ' + value(member.version)),
          el('span', 'st', state(member.active)),
          el('span', 'wt', '模型 ' + value(member.model_weight) + ' / CLIP ' + value(member.clip_weight)));
        block.append(row);
      }
      box.append(block);
    });
    return box;
  }

  // 历史版本间没有 related.diff。对齐 JSON 十进制有效位，避免浮点相减产生尾差。
  function delta(before, after) {
    if (!Number.isFinite(before) || !Number.isFinite(after)) return null;
    const parts = [before, after].map(number => {
      const [digits, exponent = 0] = String(number).split('e');
      return {integer:BigInt(digits.replace('.', '')), scale:(digits.split('.')[1] || '').length - exponent};
    });
    const scale = Math.max(0, parts[0].scale, parts[1].scale);
    const [left, right] = parts.map(part => part.integer * 10n ** BigInt(scale - part.scale));
    const difference = right - left;
    if (!scale) return String(difference);
    const digits = String(difference < 0n ? -difference : difference).padStart(scale + 1, '0');
    const fraction = digits.slice(-scale).replace(/0+$/, '');
    return (difference < 0n ? '-' : '') + digits.slice(0, -scale) + (fraction ? '.' + fraction : '');
  }

  function members(data) {
    const result = [];
    for (const group of data.groups) {
      for (const row of group.loras) result.push({...row, stage:group.stage, position:result.length});
    }
    return result;
  }

  function historicalDiff(left, right) {
    const before = members(left);
    const queues = new Map();
    const key = row => JSON.stringify([row.name, row.version, row.stage, row.active]);
    for (const row of before) {
      const id = key(row);
      if (!queues.has(id)) queues.set(id, []);
      queues.get(id).push(row);
    }
    const used = new Set();
    const added = [], weights = [];
    let reordered = false, previous = -1;
    for (const row of members(right)) {
      const old = queues.get(key(row))?.shift();
      if (!old) {
        added.push(row);
        continue;
      }
      used.add(old);
      if (old.position < previous) reordered = true;
      previous = old.position;
      if (old.model_weight !== row.model_weight || old.clip_weight !== row.clip_weight) {
        weights.push({name:row.name, position:row.position, previous_position:old.position,
          model_delta:delta(old.model_weight, row.model_weight), clip_delta:delta(old.clip_weight, row.clip_weight)});
      }
    }
    return {added, removed:before.filter(row => !used.has(row)), weights, reordered};
  }

  function signed(amount) {
    if (amount == null) return '未知';
    return (Number(amount) > 0 ? '+' : '') + amount;
  }

  function diffText(diff) {
    if (!diff) return '';
    const lines = (diff.changes || []).map(key => (labels[key] || '阶段分组') + '变化');
    if (diff.reordered) lines.push('加载顺序变化');
    for (const [action, rows] of [['移除', diff.removed], ['新增', diff.added]]) {
      for (const row of rows || []) {
        lines.push(action + ' #' + (row.position + 1) + ' ' + stageLabel(row.stage) + ' ' + value(row.name)
          + '（版本 ' + value(row.version) + '，' + state(row.active) + '）');
      }
    }
    for (const row of diff.weights || []) {
      const from = row.previous_position === row.position ? '' : '#' + (row.previous_position + 1) + ' → ';
      lines.push(from + '#' + (row.position + 1) + ' ' + value(row.name)
        + ' · 模型 ' + signed(row.model_delta) + ' / CLIP ' + signed(row.clip_delta));
    }
    return lines.join(' · ');
  }

  function comparison(recipe, other, left, right) {
    const known = recipe.related?.find(row => row.scope === other.scope &&
      row.recipe_id === other.recipe_id && row.version === other.version);
    const diff = known?.diff || historicalDiff(left, right);
    const changes = Object.keys(labels).filter(key => left[key] !== right[key]);
    // 同名阶段之间移动成员时，阶段名序列和扁平栈都可能相同。
    const stageChanged = left.groups.length !== right.groups.length || left.groups.some((group, i) => {
      const target = right.groups[i];
      return group.stage !== target.stage || group.active !== target.active || (!diff.added?.length && !diff.removed?.length &&
        group.loras.length !== target.loras.length);
    });
    if (stageChanged) changes.push('stages');
    return diffText({...diff, changes}) || '已记录的画风字段相同';
  }

  function field(parent, title, initial, tag = 'input') {
    const label = el('label', '', title);
    const input = el(tag);
    if (tag === 'input') input.type = 'text';
    if (tag === 'select') {
      for (const [id, text] of [['','开关未知'], ['true','启用'], ['false','停用']]) {
        const option = el('option', '', text);
        option.value = id;
        input.append(option);
      }
    }
    input.value = initial == null ? '' : String(initial);
    label.append(input);
    parent.append(label);
    return input;
  }

  function weight(input, name) {
    const raw = input.value.trim();
    if (!raw) return undefined;
    const number = Number(raw);
    const underflow = number === 0 && /[1-9]/.test(raw.split(/e/i)[0]);
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(number) || underflow) {
      input.focus();
      throw Error(name + '需要有限的十进制数');
    }
    return number;
  }

  // 移动已有控件，保留未完成的输入和同名成员各自的记录。
  function ordered(parent, items, name, render, create) {
    const list = el('div');
    const readers = new WeakMap();
    const add = promptAction('添加' + name, () => append(create()).focus(), 'btn tiny');
    parent.append(list, add);
    function append(item) {
      const box = el('div', 'group');
      const actions = el('div', 'recipe-actions');
      const up = promptAction('上移', () => {
        if (box.previousElementSibling) list.insertBefore(box, box.previousElementSibling);
        up.focus();
      }, 'btn tiny');
      const down = promptAction('下移', () => {
        if (box.nextElementSibling) list.insertBefore(box.nextElementSibling, box);
        down.focus();
      }, 'btn tiny');
      actions.append(up, down, promptAction('移除' + name, () => {
        box.remove();
        add.focus();
      }, 'btn tiny'));
      const controls = el('div', 'recipe-fields');
      box.append(controls, actions);
      readers.set(box, render(box, controls, item));
      list.append(box);
      return controls.querySelector('input');
    }
    items.forEach(append);
    return () => Array.from(list.children, box => readers.get(box)());
  }

  function memberEditor(_box, controls, row) {
    const name = field(controls, 'LoRA 名称', row.name);
    const version = field(controls, 'LoRA 版本', row.version);
    const model = field(controls, '模型权重', row.model_weight);
    const clip = field(controls, 'CLIP 权重', row.clip_weight);
    const active = field(controls, '状态', row.active, 'select');
    return () => {
      if (!name.value.trim()) {
        name.focus();
        throw Error('请填写 LoRA 名称，或移除该成员');
      }
      const item = {...row, name:name.value.trim(), model_weight:weight(model, '模型权重'),
        clip_weight:weight(clip, 'CLIP 权重'), active:active.value ? active.value === 'true' : undefined};
      if (version.value !== String(row.version ?? '')) item.version = version.value.trim();
      return item;
    };
  }

  function groupEditor(box, controls, group) {
    const stage = field(controls, '阶段', group.stage);
    const active = field(controls, '整组状态', group.active, 'select');
    const read = ordered(box, group.loras, '成员', memberEditor,
      () => ({active:true, model_weight:1, clip_weight:1}));
    return () => {
      const next = {...group, loras:read()};
      if (active.value) next.active = active.value === 'true';
      else delete next.active;
      if (stage.value !== (group.stage ?? '')) next.stage = stage.value.trim();
      return next;
    };
  }

  function groupFields(parent, groups) {
    return ordered(parent, groups, '阶段', groupEditor, () => ({loras:[]}));
  }

  function editor(recipe, data, save) {
    const form = el('fieldset', 'recipe-section');
    const fields = el('div', 'recipe-fields');
    const title = field(fields, '变种名称', (recipe.title || '画风') + ' · 变种');
    const inputs = {};
    for (const [key, text] of Object.entries(labels)) {
      inputs[key] = field(fields, text, data[key], ['style_words', 'artist'].includes(key) ? 'textarea' : 'input');
    }
    form.append(fields);
    const read = groupFields(form, data.groups);
    const feedback = el('div', 'recipe-warn');
    feedback.setAttribute('role', 'alert');
    const submit = promptAction('另存变种', async () => {
      if (form.disabled) return;
      feedback.textContent = '';
      try {
        if (!title.value.trim()) throw Error('请填写变种名称');
        const snapshot = {...data, groups:read()};
        // 旧作品可能用 JSON 数字记录 64 位种子，浏览器读取时已无法保证精确。
        JSON.stringify(snapshot, (key, value) => {
          if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
            throw Error('原始数值超出精度，请先核对来源 · ' + key);
          }
          return value;
        });
        for (const [key, input] of Object.entries(inputs)) {
          if (input.value !== (data[key] ?? '')) snapshot[key] = input.value;
        }
        if (!snapshot.style_words?.trim() && !snapshot.artist?.trim() && !snapshot.groups.some(g => g.loras.length)) {
          throw Error('请填写画风词、画师或 LoRA 成员');
        }
        const {scope, recipe_id, version} = recipe;
        snapshot.derived_from = {scope, recipe_id, version};
        form.disabled = true;
        await save({action:'create', title:title.value.trim(), snapshot});
      } catch (error) {
        feedback.textContent = '另存失败 · ' + errText(error);
        toast(feedback.textContent, 'err');
        form.disabled = false;
      }
    }, 'btn primary');
    const actions = el('div', 'recipe-actions');
    actions.append(submit);
    form.append(actions, feedback);
    return form;
  }

  function expandable(title, content) {
    const details = el('details', 'recipe-section');
    details.append(el('summary', '', title));
    details.ontoggle = () => {
      if (details.open && details.children.length === 1) details.append(content());
    };
    return details;
  }

  function mount(container, recipe, {compare, save}) {
    const data = fields(recipe.snapshot);
    if (data) container.append(snapshotView(data, '配方快照'));
    else container.append(el('div', 'recipe-warn', '无法识别 LoRA 分组，请查看原始快照。'));
    if (compare && data) {
      const other = fields(compare.snapshot);
      if (other) container.append(el('strong', '', '差异 · ' + recipe.title + ' → ' + compare.title),
        el('div', 'recipe-meta', comparison(recipe, compare, data, other)), snapshotView(other, '对照快照'));
      else container.append(el('div', 'recipe-warn', '无法识别对照配方的 LoRA 分组。'));
    }
    container.append(expandable('原始快照', () => el('pre', 'dedupe-pre', JSON.stringify(recipe.snapshot, null, 2))));
    if (data) container.append(expandable('调整组合', () => editor(recipe, data, save)));
  }

  return {mount, diffText, groupFields};
})();
