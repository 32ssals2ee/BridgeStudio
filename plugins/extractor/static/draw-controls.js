/* 抽取组件按发现结果生成，同名策略、来源与引擎分别保留提供者和版本。 */
'use strict';

window.drawControls = function(root, providers, {filters = {}, nativeOptions, change}) {
  const ref = ({id, provider, version}) => ({id, provider, version});
  const name = row => (row.title || row.id) + ' · ' + row.provider + '/' + row.id + ' @' + row.version;
  const fieldName = field => field.label ? field.label + '（' + field.key + '）' : field.key;
  const recipes = row => row.provider === 'extractor' && row.id === 'recipes';
  const grid = () => el('div', {class:'mix-grid'});
  const sources = providers.filter(row => row.kind === 'source');
  const defaults = sources.find(recipes) || sources[0];
  const sourceList = el('div');
  const mode = el('select', {dataset:{drawMode:''}});
  const settings = el('div');
  const modes = new Map();

  function search(parent, row) {
    if (!row.supports.includes('search') && !recipes(row)) return () => ({});
    // C01 的组合筛选只适用于画风配方。第三方库使用抽取协议中的 category 和 tags。
    let inherited = recipes(row) ? {...filters} : {};
    const controls = grid();
    function input(key, label, value, maxlength) {
      const node = el('input', {type:'text', value, maxlength, dataset:{drawFilter:key}});
      controls.append(el('label', {}, label, node));
      return node;
    }
    const query = input('q', '搜索', inherited.q || '', recipes(row) ? 2048 : 512);
    const category = !recipes(row) && input('category', '分类', '', 128);
    const tags = input('tags', '标签（逗号分隔）', '');
    delete inherited.q;
    const status = el('span', {class:'hint'});
    const count = Object.keys(inherited).length;
    if (count) status.textContent = '已沿用画风库的 ' + count + ' 项筛选';
    parent.append(controls, el('div', {class:'mix-tools'}, status,
      el('button', {class:'btn', type:'button', text:'清除此来源筛选', onclick() {
        inherited = {};
        status.textContent = query.value = tags.value = '';
        if (category) category.value = '';
        change();
      }})));
    return () => {
      const result = {...inherited};
      if (query.value.trim()) result.q = query.value.trim();
      if (category && category.value.trim()) result.category = category.value.trim();
      const labels = tags.value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean);
      if (labels.length) {
        if (recipes(row)) result.tags_all = [...new Set([...(result.tags_all || []), ...labels])];
        else result.tags = labels;
      }
      return result;
    };
  }

  function sourceControls(row) {
    const enabled = el('input', {type:'checkbox', checked:row === defaults,
      dataset:{drawSource:row.provider + ':' + row.id}});
    const body = el('div', {hidden:!enabled.checked});
    enabled.onchange = () => { body.hidden = !enabled.checked; };
    const fields = grid();
    const mapping = row.fields.map(field => {
      const input = el('input', {value:field.key, maxlength:64, dataset:{drawMap:field.key}});
      fields.append(el('label', {}, fieldName(field) + ' 映射到', input));
      return [field.key, input];
    });
    body.append(fields);
    const readFilters = search(body, row);
    sourceList.append(el('div', {class:'mix-section'}, el('label', {}, enabled, name(row)), body));
    return scope => {
      if (!enabled.checked) return null;
      const result = {...ref(row), mapping:{}, filters:readFilters()};
      for (const [key, input] of mapping) {
        const target = input.value.trim();
        if (!/^[a-z][a-z0-9_.:-]{0,63}$/.test(target)) {
          throw Error(key + ' 的目标字段需以小写字母开头，可用小写字母、数字和 _ . : -，最多 64 字。');
        }
        result.mapping[key] = target;
        scope.add(target);
      }
      return result;
    };
  }

  function optionControl(spec) {
    const attrs = {dataset:{drawOption:spec.id}, placeholder:spec.placeholder};
    if (spec.type === 'boolean') return el('input', {...attrs, type:'checkbox', checked:spec.default});
    if (spec.type === 'select') {
      const select = el('select', attrs, el('option', {value:'', text:'请选择'}));
      for (const option of spec.options) {
        const value = option.value ?? option;
        select.append(el('option', {value, text:option.label ?? value}));
      }
      select.value = spec.default ?? '';
      return select;
    }
    if (spec.type === 'number' || spec.type === 'port') {
      const port = spec.type === 'port';
      return el('input', {...attrs, type:'number', min:spec.min ?? (port ? 0 : null),
        max:spec.max ?? (port ? 65535 : null), step:spec.step ?? (port || spec.integer ? 1 : 'any'),
        value:spec.default ?? (port ? 0 : '')});
    }
    if (spec.type === 'text') return el('textarea', {...attrs, maxlength:4000, value:spec.default});
    return el('input', {...attrs, type:'text', maxlength:1024, value:spec.default});
  }

  function options(parent, schema) {
    const panel = grid();
    const controls = new Map();
    for (const spec of [...schema].sort((a, b) => (a.order ?? 1000) - (b.order ?? 1000))) {
      const input = optionControl(spec);
      const label = el('label', {}, spec.label + (spec.required ? '（必填）' : ''), input,
        spec.description && el('small', {text:spec.description}), spec.warning && el('small', {text:spec.warning}));
      panel.append(label);
      function value() {
        if (spec.type === 'boolean') return input.checked;
        if (!input.value) return undefined;
        return input.type === 'number' ? Number(input.value) : input.value;
      }
      controls.set(spec.id, {spec, input, label, value});
    }
    function refresh() {
      for (const {spec, label} of controls.values()) {
        const rule = spec.showWhen;
        if (rule) label.hidden = controls.get(rule.field).value() !== rule.equals;
      }
    }
    panel.oninput = panel.onchange = refresh;
    refresh();
    parent.append(panel);
    return () => {
      const result = {};
      for (const {spec, input, label, value} of controls.values()) {
        if (label.hidden) continue;
        const current = value();
        if (current === undefined && spec.required) throw Error('请填写' + spec.label);
        if (input.validity && !input.validity.valid) throw Error(spec.label + '：' + input.validationMessage);
        if (current !== undefined) result[spec.id] = current;
      }
      return result;
    };
  }

  function configure(row) {
    const node = el('div');
    const engine = row.kind === 'engine';
    if (engine && row.provider === 'extractor') {
      node.append(el('p', {class:'hint', text:'沿用「随机搭配」中' + row.title + '的配置。'}));
      return {node, read:() => ({engine:ref(row), scope:['prompt'], options:nativeOptions(row.id), filters:{}})};
    }
    const readOptions = options(node, row.options || []);
    if (!engine) return {node, read:() => ({strategy:ref(row), options:readOptions()})};
    const fields = el('div', {class:'mix-tools'}, '抽取字段');
    const selected = row.fields.map(field => {
      const input = el('input', {type:'checkbox', checked:true, value:field.key});
      fields.append(el('label', {}, input, fieldName(field)));
      return input;
    });
    node.append(fields);
    const readFilters = search(node, row);
    return {node, read() {
      const scope = selected.filter(item => item.checked).map(item => item.value);
      if (!scope.length) throw Error('请选择抽取字段。');
      return {engine:ref(row), scope, options:readOptions(), filters:readFilters()};
    }};
  }

  const readSources = sources.map(sourceControls);
  for (const row of providers) {
    if (row.kind === 'source' || (row.kind === 'strategy' && !sources.length)) continue;
    const value = [row.kind, row.provider, row.id].join(':');
    modes.set(value, {row});
    const prefix = row.kind === 'engine' ? '整套引擎 · ' : '组合策略 · ';
    mode.append(el('option', {value, text:prefix + name(row)}));
  }
  if (modes.has('strategy:extractor:family')) mode.value = 'strategy:extractor:family';
  function switchMode() {
    const selected = modes.get(mode.value);
    sourceList.hidden = selected?.row.kind !== 'strategy';
    if (!selected) {
      settings.replaceChildren(el('p', {text:'暂无可用的来源与策略或整套引擎。'}));
      return;
    }
    selected.controls ||= configure(selected.row);
    settings.replaceChildren(selected.controls.node);
  }
  mode.onchange = switchMode;
  switchMode();
  root.replaceChildren(el('div', {onchange:() => change(), oninput(event) {
    if (!['select-one', 'checkbox'].includes(event.target.type)) change();
  }}, el('label', {}, '抽取方式', mode), settings, sourceList));

  function read() {
    const selected = modes.get(mode.value);
    if (!selected) throw Error('请选择可用的抽取方式。');
    const request = selected.controls.read();
    if (request.engine) return request;
    const scope = new Set();
    const enabled = readSources.map(readSource => readSource(scope)).filter(Boolean);
    if (!enabled.length || enabled.length > 16) throw Error('请选择 1 到 16 个抽取来源。');
    if (scope.size > 32) throw Error('映射后的字段最多 32 个。');
    return {...request, sources:enabled, scope:[...scope]};
  }
  return {read, supports:key => !!modes.get(mode.value)?.row.supports.includes(key)};
};
