/* 原生词库只编辑本机副本。单抽和批次请求只带已保存的标识和版本。 */
'use strict';

function bindNative(api, changed) {
  const editor = $('#nativeEditor'), body = $('#nativeBody'), message = $('#nativeMessage');
  const recipe = $('#nativeRecipe'), picks = $('#nativePicks'), status = $('#nativeStatus');
  const open = $('#nativeOpen'), save = $('#nativeSave'), cancel = $('#nativeCancel');
  const key = () => 'k' + crypto.randomUUID().replaceAll('-', '');
  const button = (text, onclick, extra={}) => el('button', {class:'btn', type:'button', text, onclick, ...extra});
  const bar = (...items) => el('div', {class:'mix-tools'}, ...items);
  const grid = (...items) => el('div', {class:'native-grid'}, ...items);
  const hint = text => el('p', {class:'hint', text});
  const option = () => ({key:key(), label:'', text:'', weight:1});
  let current, draft, tab, active, selectedRecipe, stale, serial=0, saving=false;

  function select(title, list, value, fn) {
    const node = el('select', {'aria-label':title, onchange:() => fn(node.value)});
    for (const [id, label] of list) node.add(new Option(label, id));
    node.value = value;
    return el('label', {}, title, node);
  }
  function input(title, object, name, max=48) {
    const number = name === 'weight';
    const node = el('input', {type:number?'number':'text', value:object[name], 'aria-label':title,
      ...(number ? {min:0, max, step:'any'} : {maxlength:max})});
    node.oninput = () => { object[name] = number ? (node.value === '' ? null : Number(node.value)) : node.value; };
    return el('label', {}, title, node);
  }
  function remove(list, item) {
    return button('移除', () => { list.splice(list.indexOf(item), 1); render(); });
  }
  function move(list, item, delta) {
    const i = list.indexOf(item), j = i + delta;
    return button(delta < 0 ? '上移' : '下移', () => {
      list.splice(i, 1); list.splice(j, 0, item); render();
    }, {disabled:j < 0 || j >= list.length});
  }
  function choose(notify=true) {
    stale = null;
    picks.replaceChildren();
    $('#nativeChoice').hidden = !recipe.value;
    if (recipe.value && current) {
      const slots = current.book.recipes.find(r => r.key === recipe.value)?.slots || current.book.fields;
      for (const slot of slots) {
        const f = current.book.fields.find(x => x.key === slot.key);
        const entries = f.options.filter(x => x.weight > 0).map(x => [x.key,x.label]);
        const node = select(f.label, [['','随机'], ...entries], slot.fixed || '', changed);
        const field = node.querySelector('select');
        field.dataset.pick = f.key;
        if (slot.fixed) field.dataset.fixed = 'yes';
        field.disabled = !!slot.fixed;
        picks.append(node);
      }
    }
    if (notify) changed();
  }
  function fill(value) {
    recipe.replaceChildren(new Option('内置搭配 · 9 个字段',''), new Option('我的词库 · 全部字段','_all'));
    for (const r of current.book.recipes) recipe.add(new Option(r.label, r.key));
    recipe.value = value;
    choose(!!value);
  }
  async function load(previous='_all') {
    const id = ++serial;
    current = null;
    recipe.replaceChildren(new Option('内置搭配 · 9 个字段',''));
    picks.replaceChildren();
    status.textContent = '正在读取本机词库…';
    open.disabled = true;
    try {
      const data = await api('native-library', {});
      if (id !== serial) return;
      current = data;
      fill(previous === '_all' || data.book.recipes.some(r => r.key === previous) ? previous : '');
      status.textContent = '';
    } catch (err) {
      if (id === serial) status.textContent = err.message + ' · 可继续用内置搭配';
    } finally {
      if (id === serial) open.disabled = false;
    }
  }
  recipe.onchange = () => choose();
  function options() {
    if (stale) return stale;
    if (!recipe.value || !current) return {};
    const values = {};
    for (const node of picks.querySelectorAll('select')) if (node.value) values[node.dataset.pick] = node.value;
    return {recipe:recipe.value, revision:current.revision, picks:values};
  }
  function restore(saved) {
    if (saved.revision && saved.revision !== current?.revision) {
      stale = saved;
      const missing = new Option('原词库已变化，请重新选择配方', '', false, true);
      missing.disabled = true;
      recipe.add(missing);
      picks.replaceChildren();
      $('#nativeChoice').hidden = true;
      return false;
    }
    recipe.value = saved.recipe || '';
    choose(false);
    for (const node of picks.querySelectorAll('select')) node.value = saved.picks[node.dataset.pick] || '';
    return true;
  }
  function fieldChoices() {
    return draft.fields.map(f => [f.key, f.label || '未命名字段']);
  }
  function optionChoices(id, any) {
    const f = draft.fields.find(x => x.key === id);
    return [['', any], ...f.options.map(o => [o.key, o.label || '未命名选项'])];
  }
  function editField() {
    const fields = draft.fields, f = fields.find(x => x.key === active);
    if (tab === '字段') {
      body.append(bar(select('选择字段',fieldChoices(),active,v => { active=v; render(); }),
        button('新增字段', () => {
          active = key();
          fields.push({key:active, label:'新字段', group:'其他', weight:1, options:[option()]});
          render();
        }, {disabled:fields.length>=16}), move(fields,f,-1), move(fields,f,1)));
    }
    const special = ['subject','coat'].includes(active);
    const refs = (id, opt) => draft.rules.some(r => (r.field === id && (!opt || r.option === opt)) ||
      (r.target === id && (!opt || r.value === opt))) ||
      draft.recipes.some(r => r.slots.some(s => s.key === id && (!opt || s.fixed === opt)));
    if (!special) body.append(button('删除字段', () => {
      if (refs(active)) { message.textContent='请先移除引用该字段的规则和配方槽位'; return; }
      fields.splice(fields.indexOf(f), 1);
      active=fields[0].key; render();
    }));
    body.append(grid(input('字段名',f,'label'),input('分组',f,'group'),input('出现权重',f,'weight',3)),
      bar(el('strong',{text:'选项 · '+f.options.length}), window.BridgeHelp.button(
        '字段权重 1 表示 80% 出现，0 关闭随机抽取。选项按相对权重抽取，0 停用。指定和固定值优先。','字段及选项权重'),
      button('添加选项', () => {
        f.options.push(option()); render();
        body.querySelector('.native-option:last-child input')?.focus();
      }, {disabled:f.options.length>=256})));
    for (const o of f.options) {
      const row = el('div', {class:'native-option'}, input('名称',o,'label'),input('提示词正文',o,'text',160),
        input('相对权重',o,'weight',100),button('移除',() => {
          if (refs(active,o.key)) { message.textContent='请先移除引用该选项的规则或固定值'; return; }
          f.options.splice(f.options.indexOf(o),1); render();
        }, {disabled:f.options.length===1}));
      body.append(row);
    }
  }
  function editRules() {
    body.append(bar(button('添加规则',() => {
        draft.rules.push({field:draft.fields[0].key, option:'', kind:'require', target:draft.fields[1].key, value:''});
        render(); body.scrollTop=body.scrollHeight;
      },{disabled:draft.rules.length>=128}), window.BridgeHelp.button(
        '当指定选项出现时，目标必须匹配或必须排除。「任意值」指该字段有内容。所有规则同时生效。','搭配规则')));
    for (const r of draft.rules) {
      const side = (label,name,opt) => grid(select(label, fieldChoices(), r[name], v => {
        r[name]=v; r[opt]=''; render();
      }),select(label+'选项',optionChoices(r[name],'任意值'),r[opt],v => { r[opt]=v; }));
      body.append(el('div',{class:'native-rule'},side('当','field','option'),
        bar(select('关系',[['require','必须搭配'],['exclude','互斥']],r.kind,v => { r.kind=v; }),remove(draft.rules,r)),
        side('目标','target','value')));
    }
  }
  function editRecipes() {
    const list = draft.recipes;
    const r = list.find(x => x.key === selectedRecipe) || list[0];
    selectedRecipe = r?.key;
    body.append(bar(r && select('模板配方',list.map(x => [x.key,x.label]),r.key,v => { selectedRecipe=v; render(); }),
      button('新建配方',() => {
        selectedRecipe=key();
        list.push({key:selectedRecipe,label:'新配方',prefix:'',suffix:'',separator:', ',
          slots:[{key:draft.fields[0].key,fixed:''}]}); render();
      },{disabled:list.length>=32}),r && remove(list,r)));
    if (!r) return;
    body.append(grid(input('配方名称',r,'label'),select('分隔符',[[', ','逗号'],['\n','换行'],[' · ','间隔号'],[' ','空格']],
      r.separator,v => { r.separator=v; })),grid(input('前缀',r,'prefix',160),input('后缀',r,'suffix',160)),
      bar(hint('配方键 '+r.key),window.BridgeHelp.button('按槽位顺序拼接非空内容。固定选项会覆盖字段出现概率。','模板配方')));
    const available = fieldChoices().filter(([k]) => !r.slots.some(s => s.key===k));
    if (available.length) body.append(select('添加槽位',[['','选择字段…'],...available],'',v => {
      if (v) { r.slots.push({key:v,fixed:''}); render(); }
    }));
    for (const s of r.slots) {
      const f = draft.fields.find(x => x.key === s.key);
      body.append(bar(select(f.label,optionChoices(s.key,'随机'),s.fixed,v => { s.fixed=v; }),
        move(r.slots,s,-1),move(r.slots,s,1),r.slots.length>1 && remove(r.slots,s)));
    }
  }
  function render() {
    body.replaceChildren(); message.textContent='';
    $('#nativeTabs').replaceChildren(...['字段','角色库','服装库','搭配规则','模板配方'].map(name =>
      button(name,() => {
        tab=name;
        if (name==='角色库') active='subject';
        if (name==='服装库') active='coat';
        render(); body.scrollTop=0;
      },{'aria-pressed':String(tab===name)})));
    if (tab==='模板配方') editRecipes();
    else if (tab==='搭配规则') editRules();
    else editField();
  }
  async function manage(kind, label, items) {
    if (!current) await load(recipe.value);
    if (!current) { toast(status.textContent); return; }
    draft=structuredClone(current.book); active=draft.fields[0].key; tab='字段';
    selectedRecipe=recipe.value;
    if (items) {
      active = ({character:'subject', scene:'place', camera:'shot'})[kind] || kind;
      let field = draft.fields.find(f => f.key === active);
      if (!field) {
        if (draft.fields.length >= 16) return toast('已达 16 个字段，请先整理词库');
        field = {key:active, label, group:'素材', weight:1, options:[]};
        draft.fields.push(field);
      }
      for (const item of items) {
        if (field.options.some(o => o.text === item.text)) continue;
        if (field.options.length >= 256) return toast('选项超过 256，请减少选择数量');
        field.options.push({...option(), label:item.title || item.text, text:item.text});
      }
      selectedRecipe = '_all';
    }
    render(); editor.showModal(); body.scrollTop=0;
    if (items) body.querySelector('.native-option:last-child input')?.focus();
  }
  open.onclick = () => manage();
  cancel.onclick = () => editor.close();
  editor.oncancel = e => { if (saving) e.preventDefault(); };
  save.onclick = async () => {
    if (saving) return;
    saving=save.disabled=cancel.disabled=body.inert=$('#nativeTabs').inert=true;
    try {
      current=await api('native-library',{revision:current.revision,book:draft});
      const value = current.book.recipes.some(r => r.key===selectedRecipe) ? selectedRecipe : '_all';
      fill(value); editor.close(); status.textContent='已保存到本机，当前使用 '+recipe.selectedOptions[0].text;
    } catch (err) { message.textContent=err.message; }
    finally { saving=save.disabled=cancel.disabled=body.inert=$('#nativeTabs').inert=false; }
  };
  return {load, options, restore, manage};
}
