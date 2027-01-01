/* 只读画风预览。依据来自本次映射、原始分组和当前实例的模型声明。 */
window.StyleAdvice = (() => {
  'use strict';
  const known = value => typeof value === 'string' && !/^(?:|\?|-|unknown|n\/a|none|null|未知|未识别|未标注)$/i.test(value.trim());
  const pathKey = name => name.trim().replaceAll('\\','/').toLowerCase();
  const relative = name => known(name) && name.length <= 1024 && !/[<>:"|?*\x00-\x1f]/.test(name) &&
    name.replaceAll('\\','/').split('/').every(part => part && !/[. ]$/.test(part) && part.length <= 255);
  const weight = row => '模型 ' + row.model_weight + ' / CLIP ' + row.clip_weight;

  function inspectGroup({group,order,select}, issues) {
    const label = '第 ' + (order + 1) + ' 组' + (known(group.stage) ? ' ' + group.stage : '');
    const rows = new Map();
    group.loras.forEach((row,index) => {
      if (row.active === false) return;
      const line = '第 ' + (index + 1) + ' 行';
      const name = row.name.trim();
      const {model_weight:model,clip_weight:clip} = row;
      let reason;
      if (!Number.isFinite(model) || !Number.isFinite(clip)) reason = '权重缺失或无效';
      else if (Math.abs(model) > 2 || Math.abs(clip) > 2) reason = '超出创作台滑杆范围 −2 到 2';
      else if (model === 0 && clip === 0) reason = '两路均为 0，启用后也没有权重';
      if (reason) issues.weights.push(label + ' ' + line + ' · ' + name + ' · ' + weight(row) + '，' + reason);
      const key = pathKey(name);
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push({line,row,name});
    });
    for (const members of rows.values()) {
      if (members.length < 2) continue;
      const where = label + ' · ' + members[0].name + ' · ';
      issues.duplicates.push(where + members.map(member => member.line).join('、') + ' 重复启用');
      const versions = new Set(members.map(({row}) => row.version).filter(known));
      if (versions.size > 1) {
        const lines = members.filter(({row}) => known(row.version)).map(({line,row}) => line + ' ' + row.version);
        issues.conflicts.push(where + '同名版本不同，' + lines.join('、'));
      }
      for (const [key,channel] of [['model_weight','模型'],['clip_weight','CLIP']]) {
        const up = members.find(({row}) => row[key] > 0);
        const down = members.find(({row}) => row[key] < 0);
        if (up && down) issues.conflicts.push(where + channel + ' 权重方向相反，' + up.line + ' ' + up.row[key]
          + ' 与' + down.line + ' ' + down.row[key] + ' 可能抵消');
      }
    }
    return {label, rows, group, target:select.value};
  }

  function baseFields(draft, fields, params) {
    // 旧表单有仅声明 key 的下拉框。这里的识别仅供提示，不参与回填。
    const targets = fields.length ? fields : draft.fields.filter(field => field.type === 'select' &&
      ['model','unet','ckpt','checkpoint','model_name','base_model'].includes(field.key));
    return targets.map(({key}) => ({key, current:draft.params[key], next:params[key] ?? draft.params[key]}));
  }

  function targetModel(draft, bases, key) {
    if (bases.length === 1) return bases[0];
    if (!key) return;
    // 多底模只用明确的目标名或虚拟组中唯一匹配的模型全名，不能按槽序或来源阶段推断。
    const slot = draft.groups.find(field => field.key === key);
    const matches = bases.filter(base => base.key === key + '_unet' ||
      (key.startsWith('studio_loras_') && known(base.current) && slot?.label?.startsWith(base.current + ' · #')));
    if (matches.length === 1) return matches[0];
  }

  function describe(name, evidence) {
    if (!evidence?.family) return name || '未记录';
    return name + '（' + evidence.family + '，' + (evidence.source === 'header' ? '文件头' : '底模声明') + '）';
  }

  function compatibility(data, draft, bases, groups, evidence, issues) {
    const models = new Map(evidence.models.map(row => [row.name,row]));
    const loras = new Map(evidence.loras.map(row => [row.name,row]));
    const context = [];
    const recorded = typeof data.model === 'object' ? data.model?.unet : data.model;
    // 从双采档案单独选一侧时，顶层 model 可能仅代表另一组。
    const archive = data.archive_status === 'complete' ? data.archive_groups : null;
    const perGroup = (archive || data.groups).some(group => known(group.unet));
    for (const {key,current,next} of bases) {
      const field = bases.length > 1 ? ' · ' + key : '';
      const change = current === next ? '' : ' → 应用后 ' + describe(next,models.get(next));
      context.push('当前底模' + field + ' · ' + describe(current,models.get(current)) + change);
    }
    if (!bases.length) issues.unknown.push('工作流未提供可识别的底模字段。');
    function compareBase(label, original, base) {
      const targetName = base?.next;
      const actual = models.get(targetName);
      const source = models.get(original);
      if (bases.length > 1 && !base) issues.unknown.push(label + ' · 多个底模，无法确认目标组对应的底模。');
      if (base && !actual?.family) {
        const reason = actual?.source === 'ambiguous' ? '有多个同名文件' : '缺少明确的架构声明';
        issues.unknown.push(label + ' · 目标底模 ' + (targetName || '未填写') + ' ' + reason);
      }
      if (!known(original)) issues.unknown.push(label + ' · 画风未记录原底模。');
      else if (!known(targetName) || pathKey(original) !== pathKey(targetName)) {
        const detail = label + ' · 画风记录 ' + describe(original,source);
        if (actual?.family && source?.family && source.family !== actual.family) {
          issues.incompatible.push(detail + ' 与目标底模 ' + describe(targetName,actual) + ' 的架构不同');
        } else if (!source?.family) issues.unknown.push(detail + '，无法确认原底模架构');
        else context.push(detail);
      }
      return actual;
    }
    if (!data.groups.length && !groups.length) {
      compareBase('画风',recorded,bases.length === 1 ? bases[0] : bases.find(base => base.key === draft.model));
    }
    for (const {label,group,rows,target} of groups) {
      const base = targetModel(draft,bases,target);
      const original = perGroup ? group.unet : recorded;
      const actual = compareBase(label,original,base);
      const unknown = [];
      for (const members of rows.values()) {
        const {name} = members[0];
        const info = loras.get(name);
        const position = members.map(member => member.line).join('、');
        if (!info?.family) {
          unknown.push(position + ' ' + name + (info?.source === 'ambiguous' ? '（同名文件）' : ''));
        } else if (actual?.family && info.family !== actual.family) {
          issues.incompatible.push(label + ' ' + position + ' · LoRA ' + describe(name,info) + ' 与目标底模 '
            + describe(base.next,actual) + ' 的架构不同');
        }
      }
      if (unknown.length) issues.unknown.push(label + ' · 以下 LoRA 缺少唯一的架构依据：' + unknown.join('、'));
    }
    return context;
  }

  function validRows(rows, names) {
    return Array.isArray(rows) && rows.length === names.length && rows.every((row,index) =>
      row?.name === names[index] && typeof row.family === 'string' &&
      (row.family ? ['header','label'].includes(row.source) : ['unknown','ambiguous'].includes(row.source)));
  }

  function section(box, title, lines, muted=false) {
    if (!lines.length) return;
    const block = el('details');
    block.open = !muted && lines.length <= 3;
    block.append(el('summary',muted ? 'recipe-meta' : 'recipe-warn',title + ' · ' + lines.length));
    const list = el('ul');
    for (const line of lines) list.append(el('li','',line));
    block.append(list);
    box.append(block);
  }

  function mount(container, data, draft, params={}, bindings, fields, title='画风检查') {
    const box = el('section','style-advice');
    box.setAttribute('aria-label',title);
    container.append(box);
    const bases = baseFields(draft,fields,params);
    const enabled = bindings.filter(({group}) => group.active !== false && group.loras.some(row => row.active !== false));
    const models = [data.model?.unet || data.model, ...bases.flatMap(base => [base.current,base.next]),
      ...enabled.map(({group}) => group.unet)];
    const names = enabled.flatMap(({group}) => group.loras.filter(row => row.active !== false).map(row => row.name.trim()));
    const unique = values => [...new Set(values.filter(relative))].slice(0,1000);
    const body = {models:unique(models),loras:unique(names)};
    let evidence = {models:[],loras:[]};
    let pending = !!(body.models.length || body.loras.length), failed = false;
    function render() {
      const issues = {duplicates:[], conflicts:[], weights:[], incompatible:[], unknown:[]};
      const groups = enabled.filter(binding => !binding.skipped()).map(binding => inspectGroup(binding,issues));
      const context = compatibility(data,draft,bases,groups,evidence,issues);
      box.replaceChildren(el('strong','',title));
      for (const line of context) box.append(el('div','recipe-meta',line));
      section(box,'重复 LoRA',issues.duplicates);
      section(box,'潜在冲突',issues.conflicts);
      section(box,'异常权重',issues.weights);
      if (pending) box.append(el('div','recipe-meta','正在核对底模和 LoRA 架构…'));
      else {
        if (failed) issues.unknown.unshift('本机模型资料暂时不可用，请重新预览。');
        section(box,'已知不兼容',issues.incompatible);
        section(box,'信息不足',issues.unknown,true);
        if (groups.length && !issues.incompatible.length && !issues.unknown.length) {
          box.append(el('div','recipe-meta','启用的 LoRA 与目标底模声明的架构一致。'));
        }
      }
    }
    for (const {select} of enabled) select.addEventListener('change',render);
    render();
    if (pending) {
      api('/api/intake/style-advice',{method:'POST',body}).then(result => {
        if (validRows(result?.models,body.models) && validRows(result?.loras,body.loras)) evidence = result;
        else failed = true;
      },() => { failed = true; }).then(() => {
        pending = false;
        if (box.isConnected && (!draft.current || draft.form || draft.current())) render();
      });
    }
    return box;
  }
  return {mount};
})();
