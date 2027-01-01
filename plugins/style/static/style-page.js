/* 工作流配方（参数快照）独立页：从 index.html 外置，满足 CSP script-src 'self'。 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var state = { items: [], workflows: [], current: {}, filter: '', q: '', undo: [] };

  function toast(msg, bad) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.toggle('bad', !!bad);
    t.classList.add('on');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove('on'); }, 2600);
  }

  function api(path, opts) {
    if (window.BridgeSDK && typeof window.BridgeSDK.api === 'function') {
      return window.BridgeSDK.api(path, opts || {});
    }
    return fetch(path, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, opts || {}))
      .then(function (res) {
        return res.json().then(function (j) {
          if (!res.ok || !j.ok) {
            var e = new Error((j.error && j.error.message) || ('HTTP ' + res.status));
            e.hint = j.error && j.error.hint;
            throw e;
          }
          return j.data;
        });
      });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  const notes = window.BridgeAnnotations;
  if (window.parent !== window && window.parent?.agentBridgePanels?.list().some(p=>p.id==='intake')) {
    $('backToStyles').hidden = false;
    $('backToStyles').onclick = () => parent.agentBridgePanels.open('intake');
  }
  let jump = notes?.target();
  let listRequest=0;
  function load() {
    const request=++listRequest;
    return api('/api/style/list').then(function (d) {
      if(request!==listRequest) return;
      state.items = d.items || [];
      state.workflows = d.workflows || [];
      state.current = d.current || {};
      state.instance = d.instance_id;
      state.undo = d.undo || [];
      $('btnUndo').disabled = !state.undo.length;
      render();
      if (jump?.type === 'style') {
        const card = Array.from($('grid').children).find(node => node.dataset.name === jump.parts[0]);
        if (card) { card.classList.add('an-focus'); card.scrollIntoView({block:'center'}); }
        else toast('原配方不存在或已改名', true);
        jump = null;
      }
    }).catch(function (e) {
      if(request===listRequest) toast('加载失败：' + e.message, true);
    });
  }

  function render() {
    var q = state.q.toLowerCase();
    var rows = state.items.filter(function (it) {
      if (state.filter && it.workflow !== state.filter) return false;
      if (!q) return true;
      return (String(it.name) + ' ' + String(it.workflow) + ' ' + (it.param_keys || []).join(','))
        .toLowerCase().indexOf(q) >= 0;
    });

    $('count').textContent = state.items.length + ' 条配方';
    $('empty').hidden = rows.length > 0;
    $('empty').textContent = state.items.length ? '未找到匹配的参数配方' : '暂无参数配方';

    var chips = [''].concat(state.workflows).map(function (w) {
      var on = state.filter === w;
      return '<div class="chip' + (on ? ' active' : '') + '" data-wf="' + esc(w) + '">' +
        esc(w || '全部') + '</div>';
    }).join('');
    $('wfChips').innerHTML = chips;
    Array.prototype.forEach.call($('wfChips').children, function (c) {
      c.onclick = function () { state.filter = c.dataset.wf; render(); };
    });

    $('grid').innerHTML = rows.map(function (it) {
      var cur = (state.current[it.workflow] || []).indexOf(it.name) >= 0;
      var params = (it.param_keys || []).join(' · ');
      return '<div class="card' + (cur ? ' cur' : '') + '" data-name="' + esc(it.name) + '">' +
        (cur ? '<span class="tag">栈匹配</span>' : '') +
        '<p class="nm">' + esc(it.name) + '</p>' +
        '<div class="meta"><span>▸ <b>' + esc(it.workflow || '未绑定') + '</b></span>' +
        '<span>LoRA <b>' + (it.lora_count == null ? '?' : it.lora_count) + '</b></span></div>' +
        (params ? '<div class="params">' + esc(params) + '</div>' : '') +
        (it.error ? '<div class="params" style="color:var(--err, #ffb3b3)">' + esc(it.error) + '</div>' : '') +
        '</div>';
    }).join('');

    Array.prototype.forEach.call($('grid').children, function (card) {
      card.onclick = function () { use(card.dataset.name); };
      const name = card.dataset.name;
      const item = state.items.find(row => row.name === name);
      card.tabIndex = 0;
      card.oncontextmenu = event => window.StudioActions?.show(event, card, [
        ['预览应用方案', card],
        ['复制画风名', async () => {
          try { await navigator.clipboard.writeText(name); toast('画风名已复制'); }
          catch { toast('无法写入剪贴板', true); }
        }],
        ['查看关联原图', card.querySelector('.related-work')]
      ]);
      if (item?.work_version && window.parent?.MimiWorks?.related) {
        const link = document.createElement('button');
        link.type = 'button';
        link.textContent = '查看关联原图';
        link.className = 'related-work';
        link.onclick = event => {
          event.stopPropagation();
          const recipe_id = JSON.stringify([item.workflow,name]);
          window.parent.MimiWorks.related({recipe:{scope:'workflow-style',recipe_id,version:item.work_version}});
        };
        card.append(link);
      }
      notes?.mount(card,{type:'style',id:notes.key(name),title:name,
        getText:async () => (await api('/api/style/text?name=' + encodeURIComponent(name))).text,
        onJump:() => card.scrollIntoView({block:'center'})});
    });
  }

  const applyDialog=$('applyDialog'), target=$('applyTarget'), sync=$('syncParent');
  const draftButton=$('applyDraft'), defaultsButton=$('applyDefaults'), status=$('applyState');
  const embedded=window.parent!==window && typeof parent.beginStyleRecipe==='function';
  sync.parentElement.hidden=!embedded;
  sync.checked=embedded;
  draftButton.hidden=!embedded;
  let review, busy=false;

  function post(action,body){
    return api('/api/style/'+action,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...body,instance_id:state.instance})});
  }
  function editor(workflow){
    return embedded ? parent.beginStyleRecipe(document,workflow,state.instance) : null;
  }
  function options(select,groups){
    select.replaceChildren();
    if(groups.length!==1) select.add(new Option(groups.length?'请选择管理器':'无可用管理器',''));
    for(const {key,label,active} of groups){
      const title=label && label!==key ? label+' · '+key : key;
      select.add(new Option(title+(active===false?'（本组已停用）':''),key));
    }
  }
  function refreshActions(error=''){
    const {plan,desk}=review;
    const canWrite=!plan.has_stack || plan.targets.some(g=>g.key===target.value);
    const canFill=desk?.same && (!plan.has_stack || desk.groups.some(g=>g.key===target.value));
    draftButton.disabled=busy || !canFill;
    defaultsButton.disabled=busy || !canWrite || (sync.checked && desk?.same && !canFill);
    if(error) status.textContent=error;
    else if(plan.has_stack && !target.value){
      status.textContent=target.options.length>1?'请选择要替换的组，其他组保留。':'没有可用的双权重管理器，请核对工作流。';
    }else if(!canWrite) status.textContent='此管理器仅可用于当前草稿。';
    else if(desk && !desk.same) status.textContent='配方绑定了其他工作流。同步时会切换工作流。';
    else if(desk && !canFill) status.textContent='当前草稿未显示此组。请核对模式，或取消同步后只改默认值。';
    else status.textContent='';
  }
  target.onchange=sync.onchange=()=>refreshActions();
  async function use(name){
    if(busy) return;
    busy=true;
    try{
      const workflow=state.items.find(item=>item.name===name)?.workflow;
      const desk=editor(workflow);
      const plan=await post('use',{name,dry_run:true});
      if(plan.workflow!==workflow) throw Error('配方绑定已变化，请刷新后核对');
      desk?.check();
      review={plan,desk};
      $('applyHeading').textContent=plan.name+' · '+plan.workflow;
      const lines=plan.chain.length>1?['继承顺序  '+plan.chain.join(' → ')]:[];
      for(const [key,value] of Object.entries(plan.params)) lines.push(key+'  '+String(value));
      if(plan.has_stack){
        lines.push(plan.lora.length?'LoRA · 模型 / CLIP':'清空所选 LoRA 组');
        for(const row of plan.lora){
          lines.push((row.active?'':'停用 · ')+row.name+'  '+row.strength+' / '+row.clipStrength);
        }
      }
      $('applyDetails').textContent=lines.join('\n');
      $('targetLine').hidden=!plan.has_stack;
      const choices=new Map(plan.targets.map(g=>[g.key,g]));
      for(const group of desk?.groups || []) choices.set(group.key,group);
      options(target,[...choices.values()]);
      applyDialog.showModal();
    }catch(error){toast(error.message,true);}
    finally{busy=false;if(applyDialog.open) refreshActions();}
  }
  function guard(dialog,cancel){
    dialog.oncancel=event=>{if(busy) event.preventDefault();};
    cancel.onclick=()=>{if(!busy) dialog.close();};
  }
  guard(applyDialog,$('applyCancel'));
  async function commit(draftOnly){
    if(busy) return;
    const {plan,desk}=review, fill=draftOnly || sync.checked;
    const key=plan.has_stack ? target.value : null;
    busy=true;
    refreshActions();
    target.disabled=sync.disabled=true;
    let written=false, message='';
    try{
      desk?.check(fill ? plan : null,key);
      const result=await post('use',{name:plan.name,revision:plan.revision,
        target:draftOnly ? undefined : key,dry_run:draftOnly});
      written=!!result.changed;
      if(draftOnly) result.target=key;
      await desk?.finish(result,fill);
      applyDialog.close();
      if(!draftOnly) toast(written?'已修改工作流默认值':'默认值已与配方一致');
    }catch(error){
      message=(written?'工作流默认值已修改，可在此撤销。同步未完成。':'')+error.message;
    }finally{
      if(written || message) await load();
      busy=false;
      target.disabled=sync.disabled=false;
      if(applyDialog.open) refreshActions(message);
    }
  }
  draftButton.onclick=()=>commit(true);
  defaultsButton.onclick=()=>commit(false);

  const undoDialog=$('undoDialog'), undoWorkflow=$('undoWorkflow');
  guard(undoDialog,$('undoCancel'));
  function undo(){
    if(busy || !state.undo.length) return;
    undoWorkflow.replaceChildren(...state.undo.map(r=>new Option(r.workflow+' · '+r.name,r.workflow)));
    if(state.undo.length>1) undoWorkflow.prepend(new Option('请选择要撤销的工作流','',true,true));
    $('undoState').textContent='同步后如有新编辑，将保留当前草稿。';
    undoDialog.showModal();
  }
  $('undoConfirm').onclick=async()=>{
    const entry=state.undo.find(r=>r.workflow===undoWorkflow.value);
    if(!entry || busy) return;
    busy=true;
    try{
      const desk=editor(entry.workflow);
      desk?.check();
      const result=await post('undo',entry);
      undoDialog.close();
      await desk?.finish(result,false,true);
      toast('已撤销 '+entry.workflow+' 的默认值切换');
    }catch(error){
      if(undoDialog.open) $('undoState').textContent=error.message;
      else toast('已撤销默认值，草稿刷新失败：'+error.message,true);
    }finally{await load();busy=false;}
  };

  $('search').addEventListener('input', function (e) { state.q = e.target.value.trim(); render(); });
  $('btnRefresh').onclick = load;
  const modal=$('recipeDialog'), wf=$('recipeWorkflow'), save=$('recipeSave'), notice=$('recipeState');
  const source=$('recipeSource');
  let rev=0;
  wf.onchange=async()=>{
    const generation=++rev;
    save.disabled=true;notice.textContent='正在读取参数…';$('recipeFields').replaceChildren();
    $('sourceLine').hidden=true;
    source.replaceChildren();
    try{
      const data=await api('/api/workflows?id='+encodeURIComponent(wf.value));
      if(generation!==rev)return;
      const managers=data.fields.filter(f=>f.type==='loras' && !f.hidden && !f.virtual &&
        !f.lora_draft_error && !f.lora_model_only && (!f.variants?.length || f.variants.includes(data.default_variant)));
      $('sourceLine').hidden=!managers.length;
      options(source,managers);
      const fields=(data.fields||[]).filter(f=>!f.virtual && !f.hidden && !f.stale && !['image','loras','seed'].includes(f.type) &&
        f.default!=null && f.default!=='' && typeof f.default!=='object');
      for(const f of fields){
        const tag=document.createElement('label'),input=document.createElement('input');
        input.type='checkbox';input.value=f.key;input.checked=!['text','textarea'].includes(f.type);
        tag.append(input,document.createTextNode(f.label||f.key));$('recipeFields').append(tag);
      }
      save.disabled=!fields.length && !managers.length;
      notice.textContent=save.disabled?'没有可保存的默认参数':'';
    }catch(e){if(generation===rev)notice.textContent=e.message;}
  };
  $('newRecipe').onclick=async()=>{
    modal.showModal();$('recipeName').value='';notice.textContent='正在加载…';save.disabled=true;
    try {
      const data=await api('/api/workflows');
      wf.replaceChildren(...data.workflows.map(w=>new Option(w.name||w.id,w.id)));
      if(data.default)wf.value=data.default;
      if(!wf.value)wf.selectedIndex=0;
      if(wf.value) await wf.onchange();else notice.textContent='暂无工作流';
    }catch(e){notice.textContent=e.message;}
  };
  $('recipeCancel').onclick=()=>modal.close();
  save.onclick=async()=>{
    const name=$('recipeName').value.trim(),keys=Array.from($('recipeFields').querySelectorAll('input:checked'),el=>el.value);
    if(!name || (!keys.length && !source.value)){notice.textContent='请填写名称并选择参数';return;}
    if(!$('sourceLine').hidden && !source.value){notice.textContent='请选择要读取的管理器';return;}
    if(state.items.some(s=>s.name===name)&&!confirm('覆盖同名配方？'))return;
    save.disabled=true;
    try{
      await post('save',{name,workflow:wf.value,keys,target:source.value || undefined});
      modal.close();state.filter=state.q=$('search').value='';await load();toast('配方已保存');
    }catch(e){notice.textContent=e.message;}
    finally{save.disabled=false;}
  };
  $('btnUndo').onclick = undo;
  load();
})();
