/* 三种视图共用同一个查询。关键词和库范围由浏览器维护。 */
window.RecipeFilters = (() => {
  'use strict';

  function mount(container, {change, selected}) {
    const form = el('form');
    const fields = {};
    const weightFields = {};
    let reference = null;

    function section(title, open = false) {
      const details = el('details', 'recipe-section');
      details.open = open;
      const grid = el('div', 'recipe-fields');
      details.append(el('summary', '', title), grid);
      form.appendChild(details);
      return grid;
    }

    function field(grid, key, label, type = 'text', options = {}) {
      const node = el(Array.isArray(type) ? 'select' : type === 'list' ? 'textarea' : 'input');
      if (Array.isArray(type)) {
        for (const [value, text] of type) {
          const option = el('option', '', text);
          option.value = value;
          node.appendChild(option);
        }
      } else if (type === 'list') {
        node.rows = 2;
        node.placeholder = '每行一项';
      } else {
        node.type = type;
        if (type === 'number') node.min = '0';
      }
      Object.assign(node, options);
      node.name = key;
      const wrapper = el('label', '', label);
      wrapper.appendChild(node);
      grid.appendChild(wrapper);
      const group = grid === weights ? weightFields : fields;
      group[key] = node;
      return node;
    }

    function button(title, type = 'button') {
      const node = el('button', type === 'submit' ? 'btn primary' : 'btn tiny', title);
      node.type = type;
      return node;
    }

    const base = section('基础筛选', true);
    const stack = section('LoRA 组合与文件状态');
    const weights = section('LoRA 权重');
    const variants = section('主配方与变种');
    const resources = section('资源与标签');
    const all = ['', '全部'];
    const availability = {complete:'文件完整', missing:'文件缺失', unknown:'无法确认'};
    field(base, 'sort', '入库时间', [['newest', '最新优先'], ['oldest', '最早优先']]);
    field(base, 'favorite', '当前视图收藏', [all, ['true', '已收藏'], ['false', '未收藏']]);
    field(base, 'model', '底模');
    field(base, 'artist', '画师或画风词');
    field(base, 'source', '来源');
    field(base, 'collection', '集合名或库 ID');
    field(base, 'min_uses', '最少使用次数', 'number');
    field(base, 'used_since', '最近使用起点（UTC）', 'datetime-local', {step: '1'});
    field(base, 'min_images', '最少例图数', 'number');
    field(base, 'max_images', '最多例图数', 'number', {placeholder: '0 表示无例图'});

    field(stack, 'loras_all', '全部包含', 'list');
    field(stack, 'loras_any', '包含任意', 'list');
    field(stack, 'loras_none', '排除', 'list');
    const exact = field(stack, 'loras_exact', '精确组合（保留重复）', 'list');
    field(stack, 'lora_count', '启用项数量', 'number');
    field(stack, 'lora_status', 'LoRA 文件状态', [all, ...Object.entries(availability)]);
    const empty = el('input');
    empty.type = 'checkbox';
    const emptyLabel = el('label', 'check');
    emptyLabel.append(empty, '无启用项');
    const copy = button('填入所选配方的启用项');
    const stackActions = el('div', 'recipe-actions');
    stackActions.append(emptyLabel, copy);
    stack.parentNode.appendChild(stackActions);
    stack.parentNode.appendChild(el('p', 'recipe-meta',
      '按当前实例核对启用项。确认缺一项即为缺失。清单不可用、引用无效或同名难辨时选“无法确认”。纯词和全停用配方计入完整，勾选“无启用项”可单查。'));
    empty.addEventListener('change', () => { exact.disabled = empty.checked; });
    copy.addEventListener('click', () => {
      const data = selected()?.snapshot;
      if (!data) return toast('请先选择一个配方。', 'warn');
      // 与 catalog._members 一致，旧档案的 loras 可能直接挂在快照上。
      const groups = Array.isArray(data.groups) && data.groups.length ? data.groups : [data];
      const names = [];
      for (const group of groups) {
        if (!Array.isArray(group?.loras)) continue;
        for (const row of group.loras) {
          if (typeof row?.name !== 'string') continue;
          const {active = true} = row;
          if (!active || /^(false|0|no|off)?$/i.test(String(active).trim())) continue;
          const name = row.name.trim();
          if (name) names.push(name);
        }
      }
      if (!names.length) return toast('该配方没有可匹配的启用项。', 'warn');
      if (names.length > 128) return toast('精确组合最多支持 128 项。', 'warn');
      empty.checked = false;
      exact.disabled = false;
      exact.value = names.join('\n');
    });

    field(weights, 'name', 'LoRA 名称');
    for (const [key, title] of [['model', '模型'], ['clip', 'CLIP']]) {
      field(weights, key + '_min', title + '权重下限', 'number', {min: '', step: 'any'});
      field(weights, key + '_max', title + '权重上限', 'number', {min: '', step: 'any'});
    }

    field(variants, 'main', '族内位置', [all, ['true', '仅主配方'], ['false', '仅非主配方']]);
    field(variants, 'candidate', '配方信息', [all, ['true', '待确认'], ['false', '完整']]);
    const relation = field(variants, 'relation', '与参照配方的关系', [all,
      ['stack', '同栈不同搭配'], ['weight', '权重变种'], ['combination', '组合变种'], ['similar', '相似画风'],
      ['derived', '衍生关系'], ['candidate', '待确认的关联']]);
    const refLabel = el('span', 'recipe-meta');
    const pin = button('以所选配方为参照');
    const sameStack = button('同栈不同搭配');
    sameStack.title = '以所选配方的当前版本为参照，查找其他底模、画师或画风词搭配';
    const refActions = el('div', 'recipe-actions');
    refActions.append(refLabel, pin, sameStack);
    variants.parentNode.appendChild(refActions);
    variants.parentNode.appendChild(el('p', 'recipe-meta',
      '同栈要求 LoRA 栈非空，名称、版本、分组、阶段、顺序、启停和重复项一致。查找底模、底模版本、画师或画风词不同的搭配。仅调权选“权重变种”，版本不明选“待确认的关联”。'));

    function showReference(recipe) {
      reference = recipe?.recipe_id ? {recipe_id:recipe.recipe_id, title:recipe.title,
        historical:recipe.version !== recipe.current_version} : null;
      refLabel.textContent = reference ? '参照当前版本 · ' + (reference.title || reference.recipe_id) : '未选择参照配方';
      refLabel.title = reference?.recipe_id || '';
    }

    pin.addEventListener('click', () => {
      const recipe = selected();
      if (!recipe?.recipe_id) return toast('请先选择一个配方。', 'warn');
      showReference(recipe);
    });
    sameStack.addEventListener('click', () => {
      const recipe = selected();
      if (!recipe?.recipe_id || !recipe.version || recipe.version !== recipe.current_version) {
        return toast('请先选择参照配方的当前版本。', 'warn');
      }
      showReference(recipe);
      relation.value = 'stack';
    });
    relation.addEventListener('change', () => {
      if (relation.value && !reference) showReference(selected());
    });

    field(resources, 'storage', '存储方式', [all, ['managed', '库内托管'], ['external', '外部引用']]);
    field(resources, 'status', '例图文件状态', [all, ['available', '可用'], ['missing', '缺失'],
      ['offline', '离线'], ['modified', '已修改'], ['moved', '已移动'], ['denied', '无访问权限']]);
    field(resources, 'tags_all', '包含全部标签', 'list');
    field(resources, 'tags_any', '包含任意标签', 'list');
    field(resources, 'tags_none', '排除标签', 'list');
    field(resources, 'resource_id', '资源 ID');
    field(resources, 'recipe_id', '配方 ID');
    field(resources, 'family_id', '画风族 ID');

    function readFields(nodes) {
      const result = {};
      for (const [key, node] of Object.entries(nodes)) {
        const value = node.value.trim();
        if (!value || node.disabled) continue;
        if (node.type === 'number') {
          const number = Number(value);
          if (!Number.isFinite(number)) throw new Error('请输入有效数值。');
          if (nodes === fields && (!Number.isSafeInteger(number) || number < 0)) {
            throw new Error('数量和次数需为非负整数。');
          }
          result[key] = number;
        } else if (node.type === 'datetime-local') {
          // SQLite 的 CURRENT_TIMESTAMP 使用 UTC，浏览器会省略整分钟的秒数。
          result[key] = value.replace('T', ' ') + (value.length === 16 ? ':00' : '');
        } else if (node.type === 'textarea') {
          result[key] = value.split('\n').map(name => name.trim()).filter(Boolean);
          if (result[key].length > 128) throw new Error('每组名称最多支持 128 项。');
        } else if (['favorite', 'main', 'candidate'].includes(key)) {
          result[key] = value === 'true';
        } else {
          result[key] = value;
        }
      }
      return result;
    }

    function read() {
      const {sort, ...filters} = readFields(fields);
      if (filters.min_images > filters.max_images) throw new Error('最少例图数不能超过最多例图数。');
      if (empty.checked) filters.loras_exact = [];
      const weight = readFields(weightFields);
      if (Object.keys(weight).length) {
        if (!weight.name || Object.keys(weight).length === 1) throw new Error('请填写 LoRA 名称和至少一个权重界限。');
        if (weight.model_min > weight.model_max || weight.clip_min > weight.clip_max) {
          throw new Error('权重下限不能超过上限。');
        }
        filters.lora_weight = weight;
      }
      if (filters.relation) {
        if (!reference) showReference(selected());
        if (!reference) throw new Error('请先选择一个参照配方。');
        if (filters.relation === 'stack' && reference.historical) {
          throw new Error('请切到当前版本，再以所选配方为参照。');
        }
        filters.relative_to = reference.recipe_id;
      }
      return {filters, sort};
    }

    function restore({filters = {}, sort = 'newest'} = {}) {
      const values = {...filters, sort, ...filters.lora_weight};
      if (values.used_since) values.used_since = values.used_since.replace(' ', 'T');
      for (const [key, node] of Object.entries({...fields, ...weightFields})) {
        const value = values[key];
        node.value = Array.isArray(value) ? value.join('\n') : String(value ?? '');
      }
      empty.checked = filters.loras_exact?.length === 0;
      exact.disabled = empty.checked;
      if (!reference || reference.recipe_id !== filters.relative_to) {
        showReference({recipe_id: filters.relative_to});
      }
    }

    function summary(filters) {
      const count = Object.keys(filters).length - (filters.relative_to ? 1 : 0);
      if (!count) return '筛选与排序';
      const labels = ['已用筛选', count];
      if (filters.lora_status) labels.push('LoRA ' + availability[filters.lora_status]);
      if (filters.relation === 'stack') labels.push('同栈不同搭配');
      return labels.join(' · ');
    }

    const actions = el('div', 'recipe-actions');
    actions.append(button('应用筛选', 'submit'), button('重置筛选', 'reset'));
    form.appendChild(actions);
    form.addEventListener('submit', event => {
      event.preventDefault();
      let query;
      try {
        query = read();
      } catch (error) {
        toast(errText(error), 'err');
        return;
      }
      change(query);
    });
    form.addEventListener('reset', event => {
      event.preventDefault();
      restore();
      change({...read(), reset: true});
    });
    restore();
    container.appendChild(form);
    return {read, restore, summary};
  }

  return {mount};
})();
