(() => {
  'use strict';
  const stages = [['unknown','阶段待确认'], ['moss','MOSS'], ['k2','K2']];
  function stageOf(stage) {
    const key = String(stage).toLowerCase();
    return key === 'krea' ? 'k2' : ['moss','k2'].includes(key) ? key : 'unknown';
  }
  function sourceFields(source, fields) {
    return Object.fromEntries(fields.filter(key => typeof source[key] === 'string').map(key => [key,source[key]]));
  }
  const rowSource = row => sourceFields(row, ['version','origin']);
  function archiveGroup(group) {
    return {...sourceFields(group, ['version','unet']), stage:stageOf(group.stage), active:group.active,
      loras:group.rows.map(row => ({name:row.name, ...rowSource(row), model_weight:Number(row.strength),
        clip_weight:Number(row.clipStrength ?? row.strength), active:row.active !== false}))};
  }
  function unpack(style, legacy) {
    const complete = style.archive_status === 'complete' && style.archive_version && Array.isArray(style.archive_groups);
    const source = complete ? style.archive_groups : style.groups || [];
    const groups = source.map(group => ({...sourceFields(group, ['version','unet']),
      stage:stageOf(group.stage), active:group.active, rows:(group.loras || []).map(row => ({
        name:row.name, ...rowSource(row), strength:row.model_weight ?? 1,
        clipStrength:row.clip_weight ?? row.model_weight ?? 1, active:row.active !== false
      }))}));
    if (legacy && !complete) {
      const disabled = style.inactive || (style.all_loras || []).filter(row => row.active === false);
      if (disabled.length) groups.push({stage:'unknown', rows:disabled.map(row => ({name:row.name,
        ...rowSource(row), strength:row.model_weight ?? 1, clipStrength:row.clip_weight ?? row.model_weight ?? 1,
        active:false}))});
    }
    return {groups, uncertain:legacy && !complete};
  }
  function connect(helpers) {
    const {state, $, sdk, call, post, guard, notify, el, input, select, wrapChoice, line, button,
      dialog, modal, fold, edit, value, visible, render, load, remember} = helpers;
    const loras = window.ToolflowLoras.connect(helpers);
    const preview = loras.preview;
    const clone = rows => structuredClone(rows || []);
    const managers = () => state.current.fields.filter(f => f.type === 'slot' || f.type === 'loras');
    const selected = field => field.type === 'slot' ? value(field.key) : state.picked[field.key];
    const style = id => state.current.styles.find(item => item.id === id) || state.draftInfo[id];
    function label(item) {
      let title = item.name;
      if (item.missing) title += ' · 缺失 ' + item.missing + ' 条';
      if (item.ambiguous) title += ' · 同名待选 ' + item.ambiguous + ' 条';
      if (item.unverified) title += ' · 清单未核实';
      return title;
    }
    const stats = rows => ({count:rows.length, active:rows.filter(row => row.active !== false).length});
    const counts = item => '共 ' + item.count + ' 条 · 启用 ' + item.active + ' 条';
    const slotLabel = item => item.id + ' · ' + label(item) + ' · ' + counts(item);
    const stacks = new Map();
    let pending, undo;
    function reset() {
      undo = null;
      $('undo-styles').hidden = true;
      stacks.clear();
      state.draftStyles = Object.create(null);
      state.draftInfo = Object.create(null);
      state.picked = Object.assign(Object.create(null), state.current.bindings);
    }
    async function read(keys) {
      const current = state.current, revision = current.revision;
      const missing = [...new Set(keys.filter(id => id && !stacks.has(id) && !state.draftStyles[id]))];
      if (missing.length) {
        const {rows} = await call('stacks', {styles:missing});
        if (state.current !== current || current.revision !== revision) throw Error('画风已变化，请重新选择');
        missing.forEach((key, i) => stacks.set(key, rows[i]));
      }
      return keys.map(id => clone(state.draftStyles[id] || stacks.get(id)));
    }
    function applyDraft(field, rows, name, group) {
      const key = 'draft_' + field.key;
      // The runner only knows row switches. Keep the independent switches in the editable draft.
      const execution = group?.active === false ? rows.map(row => ({...row, active:false})) : clone(rows);
      delete state.draftInfo[key];
      if (field.type === 'loras') {
        delete state.picked[field.key];
        if (group) state.draftInfo[key] = {group};
        edit(field.key, execution);
      } else {
        state.draftStyles[key] = execution;
        state.draftInfo[key] = {id:key, bank:'draft', name:(name || field.label) + ' · 临时',
          ...stats(execution), group, origin:style(state.defaults[field.key])?.origin};
        edit(field.key, key);
      }
    }
    function draftGroup(field) {
      if (!field || !(field.key in state.draft)) return;
      const key = 'draft_' + field.key;
      if (field.type === 'slot' ? value(field.key) !== key : selected(field)) return;
      return state.draftInfo[key]?.group;
    }
    function managerGroup(rows, field, key) {
      const saved = draftGroup(field);
      if (saved) return structuredClone(saved);
      const slot = style(key);
      const owner = field || managers().find(f => f.key === (slot?.bank === 'layer' ? key : slot?.bank));
      const active = owner ? visible(owner) && (!!field || selected(owner) === key) : undefined;
      return {stage:stageOf(owner?.stage), active, version:state.current.version, rows};
    }
    async function exportGroups(fields) {
      const slots = fields.map(field => field.type === 'slot' ? selected(field) : '');
      const stacks = await read(slots);
      const groups = fields.map((field,i) => {
        const rows = slots[i] ? stacks[i] : clone(value(field.key));
        return {manager:field.key, selection:selected(field), name:field.label, ...managerGroup(rows, field, slots[i])};
      });
      // An archive can be ordered K2 then MOSS even when the form renders MOSS first.
      const ordered = groups.filter(group => Number.isInteger(group.order)).sort((a,b) => a.order - b.order);
      let next = 0;
      return groups.map(group => Number.isInteger(group.order) ? ordered[next++] : group);
    }
    async function apply(field, key) {
      if (field.type === 'slot') edit(field.key, key);
      else if (key) {
        const [rows] = await read([key]);
        edit(field.key, rows);
        state.picked[field.key] = key;
      } else {
        delete state.draft[field.key];
        state.picked[field.key] = state.current.bindings[field.key];
        $('run').replaceChildren();
      }
      modal.close();
      render();
    }
    async function change(op, data) {
      const current = state.current;
      const result = await call(op, data);
      if (state.current !== current) throw Error('工作流已切换，请重新打开画风管理');
      stacks.delete(result.style);
      Object.assign(current, result);
      for (const field of managers()) {
        const key = field.key;
        state.defaults[key] = field.default = result.slot_defaults[key];
        if (key === data.target || (op !== 'save_style' && selected(field) === result.style)) {
          delete state.draft[key];
          state.picked[key] = result.bindings[key];
        } else if (field.type === 'loras' && selected(field) === result.style && key in state.draft) {
          edit(key, clone(data.rows));
        }
      }
      $('run').replaceChildren();
      render();
    }
    function widget(field, item) {
      item.classList.add('ac-wide');
      if (field.type === 'slot' && field.bank !== 'layer') item.classList.add('ac-bank');
      const key = selected(field) || '';
      const choices = state.current.styles.filter(row => row.id === key || row.bank === 'user' ||
        (field.bank !== 'layer' && row.bank === field.bank && row.count) ||
        (field.bank === 'layer' && row.id === field.key));
      if (state.draftInfo[key]) choices.unshift(style(key));
      const current = field.type === 'loras' ? value(field.key) || [] : null;
      const summary = current ? stats(current) : style(key);
      const empty = current ? (field.key in state.draft && !key ? '临时组合' : '当前管理器') + ' · ' + counts(summary) : '不加载画风';
      const options = choices.map(row => [row.id, label(row) + ' · ' + counts(row)]);
      const node = select([['', empty], ...options], key, field.label);
      node.onchange = guard(() => apply(field, node.value));
      item.append(line(node, button('编辑', () => editStyle(field, key)), button('选择', () => library(field))));
      if (summary?.count) {
        const host = el('div');
        const box = fold('已选 LoRA · ' + counts(summary), host);
        remember(box, 'stack/' + field.key, false, guard(async () => {
          const rows = current || (await read([key]))[0];
          host.replaceChildren(preview(rows));
        }));
        item.append(box);
      }
      return node;
    }
    function library(field = null) {
      const query = input('', '搜索画风或编号', 'search');
      const bank = select([['all','全部'], ['user','我的预设'], ['MA','MOSS A'], ['MB','MOSS B'],
        ['KA','K2 A'], ['KB','K2 B'], ['layer','叠加层']], 'all', '分库');
      const list = el('div','ac-list');
      const empty = input('', '显示空槽', 'checkbox');
      const show = el('label');
      show.append(empty, ' 空槽');
      function paint() {
        const rows = [];
        for (const row of state.current.styles) {
          if (!empty.checked && !row.count && !row.edited) continue;
          if (bank.value !== 'all' && row.bank !== bank.value) continue;
          if (!(row.id + ' ' + row.name).toLowerCase().includes(query.value.trim().toLowerCase())) continue;
          const name = el('span', row.missing || row.ambiguous ? 'ac-grow bad' : 'ac-grow', label(row));
          const entry = line(name, el('small', '', counts(row)),
            button('编辑', () => editStyle(field, row.id)));
          if (field) entry.append(button('使用', () => apply(field, row.id), 'ac-primary'));
          rows.push(entry);
        }
        list.replaceChildren(...(rows.length ? rows : [el('p', '', '没有匹配的画风')]));
      }
      query.oninput = bank.onchange = empty.onchange = paint;
      const restore = el('div');
      if (state.current.recover.length) {
        const choice = select(state.current.recover.map(id => [id, id]), state.current.recover[0], '恢复管理器');
        restore.append(fold('恢复原始管理器', line(choice, button('恢复', async () => {
          await change('restore', {style:choice.value});
          library(field);
        }))));
      }
      dialog(field ? '为「' + field.label + '」选画风' : '画风管理',
        line(query, bank, show, window.BridgeHelp.button(
          '勾选后也列出尚未填入 LoRA 的槽位。可按分库和编号查找，点「编辑」填入组合。', '空槽')),
        line(button('新增预设', () => editor([], '', {field})),
          button('从画风库导入', () => browse(field))), restore, list);
      paint();
    }
    function destinations(field, key) {
      const result = [];
      for (const slot of state.current.styles) {
        if (slot.bank === 'user') continue;
        const target = slot.bank === 'layer' ? slot.id : slot.bank;
        const match = managers().find(f => f.key === target);
        if (!match) continue;
        result.push({field:match, id:slot.id, count:slot.count,
          label:(slot.count ? '' : '空槽 · ') + slotLabel(slot)});
      }
      for (const f of managers()) {
        if (f.type !== 'loras') continue;
        const summary = stats(value(f.key) || []);
        result.push({field:f, id:'manager/' + f.key, count:summary.count,
          label:(summary.count ? '' : '空槽 · ') + f.label + ' · ' + f.key + ' · ' + counts(summary)});
      }
      result.sort((a,b) => Number(!!a.count) - Number(!!b.count));
      const found = result.find(row => row.id === key) || result.find(row => row.field.key === field?.key && !row.count)
        || result.find(row => row.field === field || row.field.key === field?.key);
      if (found) result.splice(0, 0, ...result.splice(result.indexOf(found), 1));
      return result;
    }
    async function editStyle(field, key, customRows) {
      const preset = style(key);
      const saved = draftGroup(field);
      if (saved && (selected(field) || '') === (key || '') && !customRows) {
        return review([structuredClone(saved)], preset?.name || field.label, {field});
      }
      const rows = customRows || (key ? (await read([key]))[0] : field?.type === 'loras' ? value(field.key) : []);
      const group = managerGroup(rows, field && selected(field) === key ? field : null, key);
      editor(rows, preset?.name || '', {field, key:preset?.bank === 'draft' ? '' : key, meta:{group}});
    }
    function importRows(rows, name = '', meta = {}) {
      editor(rows, name, {incoming:true, meta});
    }
    function editor(rows, title, {field, key = '', incoming = false, meta = {}} = {}) {
      const stack = clone(rows), name = input(title, '画风名称');
      const choices = destinations(field, key);
      const preset = style(key);
      const standalone = preset?.bank === 'user' && field?.type !== 'loras';
      const selectedId = standalone ? '' : choices[0]?.id || '';
      const target = select([...choices.map(x => [x.id, x.label]), ['', '仅存为本工作流预设']], selectedId, '目标管理器或空槽');
      const dest = () => choices.find(x => x.id === target.value);
      const hint = el('small');
      const mode = select([['replace','替换'],['append','追加']], meta.mode || 'replace', '写入方式');
      mode.hidden = !incoming;
      const workflow = select([...$('select').options].map(o => [o.value, o.text]), state.id, '目标工作流');
      workflow.onchange = guard(async () => {
        await load(workflow.value);
        if (!state.current || state.id !== workflow.value) throw Error($('status').textContent || '目标工作流已变化');
        importRows(stack, name.value, {...meta, check:meta.guardDraft?.(), mode:mode.value});
      });
      const persist = button('保存并设为默认', () => save('target'), 'ac-primary');
      const draft = button('仅本次应用', () => save('draft'));
      target.onchange = mode.onchange = () => {
        const to = dest();
        const manager = to?.field || field;
        mode.disabled = !to;
        draft.hidden = !manager;
        persist.textContent = to ? '保存并设为默认' : key ? '保存修改' : '保存预设';
        hint.textContent = to ? '重开工作流时「' + to.field.label + '」默认使用此画风。' : '保存在本工作流的「我的预设」中。';
        if (to && !visible(to.field)) hint.textContent += '当前分支未启用该管理器，切换对应来源或开关后生效。';
      };
      target.onchange();
      async function save(action) {
        if (actions.inert) return;
        const to = dest(), manage = to?.field || field;
        const copy = action === 'copy';
        const slot = to?.field.type === 'slot' ? to.id : '';
        const sameManager = field && field.key === to?.field.key && (!incoming || key);
        const overwrite = slot || (preset?.bank === 'user' && (!to || sameManager) ? key : '');
        const append = incoming && mode.value === 'append' && to && !copy;
        if (action === 'target' && to?.count && key !== to.id && !sameManager && !append &&
          !confirm('替换「' + to.label + '」中的 LoRA 并设为默认？')) return;
        actions.inert = true;
        try {
          if (meta.verify) await meta.verify();
          const base = !append ? [] : slot ? (await read([slot]))[0] : value(to.field.key) || [];
          if (meta.check) {
            if (!modal.open || !actions.isConnected) return;
            meta.check();
          }
          const combined = [...base, ...stack];
          validate(combined);
          if (action === 'draft') {
            if (meta.check && meta.group && !append) {
              return applyGroups([{field:manage, group:{...meta.group, rows:combined}}], name.value, meta);
            }
            applyDraft(manage, combined, name.value);
            render();
          } else {
            const targetKey = copy ? field?.key : to?.field.key;
            await change('save_style', {style:copy ? '' : overwrite, copy_from:key || slot,
              name:name.value, rows:combined, target:targetKey || ''});
          }
          modal.close();
          notify((action === 'draft' ? '已应用临时画风' : '已保存画风') + ' · ' + name.value);
        } finally { actions.inert = false; }
      }
      const actions = line(button('返回画风管理', () => library(field)), draft, persist);
      if (key || choices.length) actions.append(button('另存为预设', () => save('copy')));
      actions.append(button('存入画风库', () => collect([{...meta.group, rows:stack}], name.value, {...meta,
        back:() => editor(stack, name.value, {field, key, incoming, meta})})));
      if (key) actions.append(button('删除画风', async () => {
        if (!confirm('删除「' + title + '」？')) return;
        await change('delete', {style:key});
        library(field);
      }, 'bad'));
      dialog(incoming ? '导入工作流画风' : key || field ? '编辑画风' : '新增画风',
        ...(incoming ? [line(el('small', '', '目标工作流'), workflow)] : []),
        line(el('small', '', '目标管理器'), target, mode, window.BridgeHelp.button(
          '选一个空槽可保留已有组合。「仅本次应用」用于临时试用，「保存并设为默认」会在重开这个工作流时自动使用。需要跨工作流复用时，请存入画风库。', '画风保存方式')),
        hint, name, ...loras.editor(stack), actions);
      wrapChoice(target);
      if (incoming) wrapChoice(workflow);
    }
    function validate(rows) {
      if (rows.length > 1000) throw Error('合并画风最多 1000 条 LoRA');
      for (const row of rows) {
        if (!row.name?.trim()) throw Error('请填写 LoRA 名称');
        for (const weight of [row.strength, row.clipStrength ?? row.strength]) {
          if (!String(weight).trim() || !Number.isFinite(Number(weight))) throw Error('请填写有效的双权重');
        }
      }
    }
    function groupPanel(group, index, refresh) {
      const stage = select(stages, stageOf(group.stage), '阶段 · ' + (index + 1));
      const enabled = select([['','组开关待确认'], ['on','整组启用'], ['off','整组停用']],
        group.active == null ? '' : group.active ? 'on' : 'off', '组开关 · ' + (index + 1));
      stage.onchange = () => { group.stage = stage.value; };
      enabled.onchange = () => { group.active = enabled.value ? enabled.value === 'on' : undefined; };
      const editRows = button('编辑第 ' + (index + 1) + ' 组', () => {
        const rows = clone(group.rows);
        dialog('编辑分组', ...loras.editor(rows), line(button('取消', refresh), button('更新分组', () => {
          validate(rows);
          group.rows = rows;
          refresh();
        }, 'ac-primary')));
      });
      const block = el('section','ac-style-group');
      block.append(line(el('strong', '', '第 ' + (index + 1) + ' 组'), stage, enabled, editRows));
      if (group.version) {
        const version = el('small', '', '来源版本 · ' + group.version);
        version.title = group.version;
        block.append(version);
      }
      if (group.source?.recipe_id) {
        const {scope, recipe_id, version} = group.source;
        block.append(el('small', '', '配方 · ' + [scope, recipe_id, version].join(' / ')));
      }
      block.append(fold('组内开关 · ' + counts(stats(group.rows)), preview(group.rows)));
      return block;
    }
    async function collect(groups, title = '', meta = {}) {
      validate(groups.flatMap(group => group.rows));
      if (!groups.some(group => group.rows.length)) throw Error('请先添加 LoRA');
      const [data, {scope}] = await Promise.all([sdk.api('/api/intake/libraries'), sdk.api('/api/intake/assets/scope')]);
      const libraries = data.libraries.filter(x => x.enabled && x.type === 'style-md');
      if (!libraries.length) throw Error('请在画风档案库的设置中启用画风库');
      const name = input(title, '画风名称');
      const target = select(libraries.map(x => [x.id, x.name]), libraries.find(x => x.default)?.id || libraries[0].id, '目标画风库');
      const save = button('保存到画风库', async () => {
        if (save.disabled) return;
        if (!name.value.trim()) throw Error('请输入画风名称');
        validate(groups.flatMap(group => group.rows));
        save.disabled = true;
        try {
          const source = groups[0].source;
          const same = source?.version && groups.every(group => group.source?.version === source.version);
          const payload = {scope, targets:[target.value], slug:name.value, groups:groups.map(archiveGroup),
            ...sourceFields(same ? source : meta,['model','model_version']),
            positive:meta.positive || '', negative:meta.negative || ''};
          if (meta.image_b64) payload.image_b64 = meta.image_b64;
          const saved = await post('intake/assets/style', payload);
          modal.close();
          notify((saved.duplicate ? '画风已在库中' : '已保存至画风档案库') + ' · ' + target.selectedOptions[0].text + ' · #' + saved.id);
        } finally { save.disabled = false; }
      }, 'ac-primary');
      const list = el('div', 'ac-list');
      const details = [];
      if (meta.positive || meta.negative) details.push(fold('随画风保存的提示词', el('p', '', [meta.positive, meta.negative].filter(Boolean).join('\n'))));
      if (meta.image_b64) details.push(el('small', '', '将同时保存图片预览'));
      function show() {
        list.replaceChildren(...groups.map((group,i) => groupPanel(group,i,show)));
        dialog('存入画风库', name, line(el('small', '', '画风档案库 · 统一资源'), target), ...details, list,
          line(...(meta.back ? [button('返回选择', meta.back)] : []), save));
      }
      show();
    }
    function selectManagers() {
      const search = input('', '搜索管理器、分库或画风', 'search');
      const list = el('div', 'ac-list'), summary = el('div', 'ac-list');
      const records = [], chosen = new Map();
      const selectedSlots = new Set();
      for (const field of managers()) {
        const key = selected(field);
        if (field.type === 'slot' && !key) continue;
        const row = style(key);
        const summary = field.type === 'slot' ? row : stats(value(field.key) || []);
        if (!summary) continue;
        if (row && (field.key === row.id || field.key === row.bank)) selectedSlots.add(key);
        records.push({id:'field/' + field.key, label:field.label + ' · ' + (row ? label(row) : field.key) + ' · ' + counts(summary),
          key:field.type === 'slot' ? key : '', field});
      }
      for (const row of state.current.styles) {
        if (!selectedSlots.has(row.id)) records.push({id:row.id, label:slotLabel(row), key:row.id});
      }
      const save = button('下一步', async () => {
        const rows = [...chosen.values()];
        const stacks = await read(rows.map(row => row.key));
        const groups = rows.map(({field,key},i) => managerGroup(key ? stacks[i] : clone(value(field.key)), field, key));
        await collect(groups, '', {back:show});
      }, 'ac-primary');
      function paint() {
        const filtered = records.filter(row => row.label.toLowerCase().includes(search.value.trim().toLowerCase()));
        list.replaceChildren(...filtered.map(row => {
          const box = input('', row.label, 'checkbox');
          box.checked = chosen.has(row.id);
          box.onchange = () => {
            if (box.checked) chosen.set(row.id, row);
            else chosen.delete(row.id);
            order();
          };
          const label = el('label', 'ac-line');
          label.append(box, el('span', 'ac-grow', row.label));
          return label;
        }));
        if (!filtered.length) list.append(el('small', '', '没有包含 LoRA 的管理器'));
      }
      function order() {
        save.disabled = !chosen.size;
        save.textContent = '下一步 · 已选 ' + chosen.size + ' 组';
        const entries = [...chosen.entries()];
        summary.replaceChildren(...entries.map(([,row], i) => {
          function move(delta) {
            const pair = entries.splice(i, 1)[0];
            entries.splice(i + delta, 0, pair);
            chosen.clear();
            entries.forEach(([id, entry]) => chosen.set(id, entry));
            order();
          }
          const up = button('↑', () => move(-1)), down = button('↓', () => move(1));
          up.disabled = i === 0;
          down.disabled = i + 1 === entries.length;
          return line(el('span', 'ac-grow', (i + 1) + ' · ' + row.label), up, down);
        }));
      }
      function show() {
        dialog('选择 LoRA 管理器', line(search, window.BridgeHelp.button(
          '勾选一个或多个管理器，用下方箭头调整顺序。画风按此顺序合并，保留分组、重复项和停用项。点「下一步」预览并选择目标画风库。', '合并管理器')),
          list, summary, line(save));
      }
      search.oninput = paint;
      show();
      paint();
      order();
    }
    const undoKey = 'workshop/undo';
    function stamp(changes) {
      return JSON.stringify(changes.map(({prop,id}) => state[prop][id]));
    }
    function restoreUndo(record = state.draftInfo[undoKey]) {
      if (!record || !Array.isArray(record.changes)) return;
      const {changes, applied, revision} = record;
      const current = state.current;
      const allowed = new Set();
      for (const field of current.fields) {
        allowed.add('draft/' + field.key);
        allowed.add('draftInfo/recipe/' + field.key);
        if (field.type === 'slot' || field.type === 'loras') {
          allowed.add('picked/' + field.key);
          allowed.add('draftStyles/draft_' + field.key);
          allowed.add('draftInfo/draft_' + field.key);
        }
      }
      if (changes.some(change => !['draft','draftInfo','draftStyles','picked'].includes(change?.prop) ||
          !allowed.has(change.prop + '/' + change.id))) return;
      if (revision !== current.revision || applied !== stamp(changes)) return;
      undo = () => {
        if (current !== state.current || current.revision !== revision || applied !== stamp(changes)) {
          throw Error('管理器已变化，已保留当前编辑');
        }
        for (const {prop,id,before} of changes) {
          if (before === undefined) delete state[prop][id];
          else state[prop][id] = before;
        }
        delete state.draftInfo[undoKey];
        $('run').replaceChildren();
        helpers.changed();
        render();
      };
      $('undo-styles').hidden = false;
    }
    function applyGroups(assignments, name, meta) {
      const edits = meta.edits?.() || {}, recipe = meta.recipe;
      if (!assignments.length && !Object.keys(edits).length) throw Error('请选择要载入的组或回填字段');
      const keys = new Set();
      for (const {field, group} of assignments) {
        if (!field || !visible(field)) throw Error('请逐组确认目标管理器，或选择跳过');
        if (keys.has(field.key)) throw Error('同一管理器只能接收一组，请调整目标或明确合并为单栈');
        if (field.stage && group.stage !== 'unknown' && stageOf(field.stage) !== group.stage) throw Error('阶段与目标不一致，请核对后调整阶段');
        if (group.active == null) throw Error('请先确认组开关');
        validate(group.rows);
        keys.add(field.key);
      }
      const changes = [];
      for (const key of Object.keys(edits)) {
        changes.push({prop:'draft', id:key, before:state.draft[key]});
        changes.push({prop:'draftInfo', id:'recipe/'+key, before:state.draftInfo['recipe/'+key]});
      }
      for (const key of keys) {
        for (const prop of ['draft','picked','draftStyles','draftInfo']) {
          const id = prop === 'draft' || prop === 'picked' ? key : 'draft_' + key;
          changes.push({prop, id, before:state[prop][id]});
        }
      }
      for (const [key,next] of Object.entries(edits)) {
        edit(key, next);
        state.draftInfo['recipe/'+key] = {source:recipe};
      }
      for (const {field, group} of assignments) applyDraft(field, group.rows, name, structuredClone(group));
      const record = {changes, applied:stamp(changes), revision:state.current.revision};
      delete state.draftInfo[undoKey];
      if (meta.check) state.draftInfo[undoKey] = record;
      restoreUndo(record);
      modal.close();
      render();
      notify('已临时载入 ' + assignments.length + ' 组画风' + (recipe ? ' · 配方版本 ' + recipe.version : ''));
    }
    $('undo-styles').onclick = guard(() => {
      undo();
      undo = null;
      $('undo-styles').hidden = true;
    });
    function review(groups, name, meta) {
      const available = managers().filter(field => visible(field) && (!meta.fields || meta.fields.has(field.key)));
      const uniqueStages = new Set(groups.map(group => group.stage));
      for (const stage of uniqueStages) {
        if (groups.filter(group => group.stage === stage).length > 1) uniqueStages.delete(stage);
      }
      const targets = groups.map((group,i) => {
        const matches = available.filter(f => stageOf(f.stage) === group.stage && f.bank !== 'layer');
        const unique = group.stage !== 'unknown' && uniqueStages.has(group.stage) && matches.length === 1;
        const original = available.find(f => f.key === meta.managers?.[i]);
        const target = original || (groups.length === 1 && meta.field ? meta.field : unique ? matches[0] : null);
        return select([['','请选择管理器'], ['skip','跳过'], ...available.map(f => [f.key, f.label + ' · ' + f.key])],
          target?.key || '', '目标管理器 · ' + (i + 1));
      });
      const single = select([['','选择单栈导入方式'], ...groups.map((g,i) => [i,'仅第 ' + (i+1) + ' 组']),
        ...(groups.length > 1 ? [['all','合并全部管理器']] : [])], '', '导入分组');
      function useSingle() {
        meta.check?.();
        if (!single.value) throw Error('请选择一组或明确合并');
        const chosen = single.value === 'all' ? groups : [groups[Number(single.value)]];
        if (meta.check && chosen.some(g => g.active == null)) throw Error('请先确认组开关');
        if (chosen.some(g => g.active === false)) throw Error('单栈无法保留整组停用，请按组载入或先明确启用');
        const group = chosen.length === 1 ? chosen[0] : undefined;
        editor(chosen.flatMap(g => g.rows), name, {field:meta.field, incoming:true,
          meta:{group, check:meta.check, guardDraft:meta.guardDraft, verify:meta.verify, recipe:meta.recipe}});
      }
      function show() {
        const list = el('div','ac-list');
        groups.forEach((group,i) => {
          const block = groupPanel(group,i,show);
          block.append(line(el('small','','替换到'), targets[i]));
          list.append(block);
        });
        function commit() {
          meta.check?.();
          const selected = groups.flatMap((group,i) => targets[i].value === 'skip' ? [] :
            [{group, field:available.find(f => f.key === targets[i].value)}]);
          applyGroups(selected, name, meta);
        }
        async function verifyAndApply() {
          if (apply.disabled) return;
          apply.disabled = true;
          try {
            await meta.verify();
            if (modal.open && apply.isConnected) commit();
          } finally { apply.disabled = false; }
        }
        const apply = button(meta.check ? '仅本次应用' : '按组临时载入', meta.verify ? verifyAndApply : commit, 'ac-primary');
        const hint = meta.uncertain ? '旧档案不完整或已变更，停用行的原阶段和顺序待确认。请核对分组。' :
          '逐组选择当前分支的管理器，跳过的组不改动目标。';
        const actions = line(apply);
        if (groups.length) actions.append(button('另存到画风库', () => collect(groups, name, {...meta, back:show})));
        dialog(name, ...(meta.details || []), ...(groups.length ? [el('small',meta.uncertain ? 'bad' : '', hint), list] : []),
          actions, ...(groups.length ? [line(single, button('选择目标管理器', useSingle))] : []));
      }
      show();
    }
    async function importArchive(item, field, meta = {}) {
      const current = state.current, revision = current.revision;
      const params = new URLSearchParams({id:item.id, scope:item.scope});
      if (item.resource_id && item.version) {
        params.set('resource_id', item.resource_id);
        params.set('version', item.version);
      }
      const resource = item.scope ? await sdk.api('/api/intake/assets?' + params) : null;
      if (current !== state.current || revision !== current.revision) throw Error('工作流已变化，请重新选择画风');
      if (item.scope && item.version && resource.version !== item.version) throw Error('画风版本已变化，请重新选择');
      const style = resource ? resource.style : item;
      if (!style) throw Error('资源没有画风');
      const {groups, uncertain} = unpack(style, !resource);
      if (!groups.some(group => group.rows.length)) throw Error('画风中没有 LoRA，请选择其他画风');
      const version = resource?.version || style.archive_version;
      groups.forEach((group, order) => {
        group.order = order;
        const source = meta.recipe || {scope:item.scope, resource_id:resource?.resource_id, version};
        group.source = {...source,
          ...sourceFields(style,['model','model_version'])};
        if (!group.version && version && !meta.recipe) group.version = version;
      });
      review(groups, style.slug || style.title || style.file || '画风',
        {field, uncertain, ...sourceFields(style,['model','model_version']), ...meta});
    }
    async function browse(field = null) {
      const query = input('', '搜索画风或 LoRA', 'search');
      const list = el('div', 'ac-list');
      const libraries = (await sdk.api('/api/intake/libraries')).libraries.filter(x => x.enabled && x.type === 'style-md');
      const origin = select([['', '全部画风库'], ...libraries.map(x => [x.id, x.name])], '', '来源画风库');
      let seq = 0;
      async function paint(offset = 0) {
        const gen = ++seq;
        const q = query.value.trim(), collection = origin.value;
        const params = new URLSearchParams({kind:'style', q, collection, offset, limit:41});
        const [assets, legacy] = await Promise.all([sdk.api('/api/intake/assets?' + params),
          offset ? {} : sdk.api('/api/intake/styles?' + new URLSearchParams({q, limit:500}))]);
        if (seq !== gen || !list.isConnected) return;
        if (!offset) list.replaceChildren();
        const old = (legacy.items || []).filter(item => !collection || item.library_id === collection);
        for (const item of [...assets.items.slice(0,40), ...old]) {
          const title = el('span', 'ac-grow', item.slug || item.title || item.caption || item.file || '画风 #' + item.id);
          title.append(el('small', '', item.scope ? '统一资源 · #' + item.id : item.library_name));
          const entry = line(title, button('导入', () => importArchive(item, field)));
          const url = item.preview_ready ? '/api/intake/assets/preview?' + new URLSearchParams({id:item.id, scope:item.scope}) : item.thumb_url;
          if (url) {
            const thumb = el('img', 'ac-thumb');
            thumb.loading = 'lazy';
            thumb.alt = '';
            thumb.src = url;
            entry.prepend(thumb);
          }
          list.append(entry);
        }
        if (assets.items.length > 40) {
          const more = button('更多画风', async () => { more.remove(); await paint(offset + 40); });
          list.append(more);
        }
        if (!list.childElementCount) list.append(el('small', '', '没有匹配的画风'));
      }
      let timer;
      query.oninput = () => { clearTimeout(timer); timer = setTimeout(guard(() => paint()), 250); };
      origin.onchange = guard(() => paint());
      dialog('从画风库导入', line(query, origin), list);
      await paint();
    }
    function receive() {
      if (!pending || !state.current || state.busy || state.loading) return;
      const data = pending;
      pending = null;
      if (data.archive) guard(() => importArchive(data.archive))();
      else importRows(data.items, data.title, {mode:data.mode});
    }
    window.addEventListener('message', event => {
      if (window.parent === window || event.source !== parent || event.origin !== location.origin ||
        event.data?.type !== 'bridge.toolflow.style') return;
      pending = event.data;
      if (state.current) {
        document.getElementById('adapt-tab').click();
        receive();
      }
    });
    $('library').onclick = () => library();
    $('create').onclick = () => editor([], '');
    $('import').onclick = guard(() => browse());
    $('collect').onclick = selectManagers;
    return {widget, style, label, applyDraft, read, editorRows:loras.editor, editStyle, importRows, importArchive,
      collect, preview, exportGroups, review, restoreUndo, tags:loras.tags, reset, receive, refresh:loras.refresh};
  }
  window.ToolflowStyles = {connect};
})();
