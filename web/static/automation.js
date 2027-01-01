// Loaded next to jobs.js. Only the visible task center drives refresh.
window.MimiAutomation = (() => {
  'use strict';
  const labels = {generate:'生成 · 当前工作流', idle:'等待队列空闲', prompt:'提示词池 · 随机抽词',
    images:'检查正式图片数', tags:'检查词数 · 需启用 wordstats', upscale:'放大 2 倍 · PNG',
    organize:'按流程整理副本', favorite:'图库 · 收藏上一步图片'};
  const states = {ready:'待执行', waiting:'等待批次', failed:'失败', skipped:'已跳过',
    completed:'已完成', cancelled:'已停止', confirm:'缺少模型 · 等待确认'};
  const reasons = {target_changed:'请切回原实例并核对地址', queue_busy:'等待队列空闲',
    capability_not_found:'请启用对应插件', capability_failed:'插件调用失败',
    image_missing:'没有正式图片', stale_preview:'工作流已变化，请重新加入生成步骤',
    receipt_unknown:'回执待核对', submitted:'已投递', running:'运行中', accepted:'待派发',
    not_local:'需要本机实例', too_large:'请检查文件大小，二倍放大仅支持 800 万像素以内的静态图片',
    FileNotFoundError:'找不到文件，请检查原文件和目录是否仍在原位置',
    version_conflict:'原文件、目录或资源清单已变化',
    path_denied:'请核对文件夹位置和权限', too_many_files:'监听目录最多支持一万张图片',
    flow_backlog:'已有 8 项待处理，完成或停止后自动继续监听',
    bad_param:'请核对流程参数和模型清单', comfy_down:'无法连接原实例',
    paused:'已暂停', workflow_validation_failed:'工作流预检未通过，请检查原实例连接和工作流节点'};
  const panel = $('#automation'), saved = $('#savedFlows'), kind = $('#flowKind');
  const target = () => $('#instanceSel')?.value;
  const admin = () => window.agentBridgePanels?.localAdmin?.() && !window.BridgeSDK?.isAuthLost?.();
  const call = body => post('/api/batch/flow',body);
  const message = value => { $('#flowNotice').textContent = value; };
  const choice = (value,text) => new Option(text,value);
  const receiptKey = 'mimi.pendingFlow';
  let flows = [], steps = [], bound, busy = false, reading, last = '', draftId;
  const selected = () => flows.find(flow=>flow.flow_id === saved.value);

  function title(step){
    if(step.kind === 'generate') return '生成 · ' + step.workflow + (step.file_slot ? ' · 监听 → ' + step.file_slot : '');
    if(step.kind === 'prompt') return '抽词 · ' + step.pool;
    if(step.kind === 'tags') return '至少 ' + step.minimum + ' 个不同词条';
    if(step.kind === 'images') return '至少 ' + step.minimum + ' 张正式图片';
    return labels[step.kind];
  }
  function summary(){
    const flow = selected();
    for(const id of ['runFlow','copyFlow','removeFlow']) $('#'+id).disabled = !flow;
    const listens = !!flow?.steps.some(step=>step.file_slot);
    $('#runFlow').hidden = listens;
    $('#flowWatch').hidden = !listens;
    if(listens){
      const root = $('#flowRoot');
      if(root.dataset.flow !== flow.flow_id || flow.watch_id) root.value = flow.root || '';
      root.dataset.flow = flow.flow_id;
      root.disabled = !!flow.watch_id;
      $('#toggleWatch').textContent = flow.watch_id ? '停止监听' : '启用监听';
      $('#watchState').textContent = reasons[flow.reason] || flow.reason || (flow.watch_id ? '监听中' : '未启用');
    }
    $('#flowSummary').textContent = flow ? flow.steps.map(title).join(' → ') : '从下方组合并保存第一个流程。';
  }
  function edit(){
    draftId = undefined;
    if(!steps.length) bound = undefined;
    $('#flowSteps').replaceChildren(...steps.map((step,i)=>{
      const row = taskElement('li','');
      row.append(taskElement('span','',(i+1) + '. ' + title(step)));
      if(i) row.append(taskButton('上移','',()=>{
        steps.splice(i-1,0,...steps.splice(i,1));
        edit();
      }));
      row.append(taskButton('移除','',()=>{ steps.splice(i,1); edit(); }));
      return row;
    }));
  }
  function resourceChoices(run){
    const section = taskElement('fieldset','');
    section.append(taskElement('legend','','仅替换本次运行的模型'),
      taskElement('p','hint','候选来自原实例同一加载器，按文件名相似度排序。请核对模型版本和兼容性。'));
    const controls = [];
    for(const item of run.proposal.missing){
      const label = taskElement('label','row',item.class_type + ' · ' + item.slot_key + ' · ' + item.name + ' → ');
      const select = taskElement('select','');
      select.append(choice('',item.candidates.length ? '请选择同一加载器的候选' : '没有候选，请先补齐模型'));
      for(const name of item.candidates) select.append(choice(name,name));
      controls.push({key:item.slot_key,select});
      label.append(select);
      section.append(label);
    }
    const button = taskButton('确认替换并继续','primary',()=>{
      if(run.target !== target()) return message('请先切回原实例');
      const replacements = Object.fromEntries(controls.map(({key,select})=>[key,select.value]));
      send({action:'confirm',run_id:run.run_id,version:run.version,confirm:true,
        proposal_id:run.proposal.proposal_id,replacements});
    });
    button.disabled = true;
    section.onchange = ()=>{ button.disabled = controls.some(({select})=>!select.value); };
    section.append(button,taskButton('重新检查原资源','',()=>send({action:'recheck',run_id:run.run_id,version:run.version})));
    return section;
  }
  function showRun(run){
    const row = taskElement('article','batch-row');
    const info = [run.name,run.target,run.file,states[run.state],
      Math.min(run.position+1,run.total) + '/' + run.total,labels[run.kind],reasons[run.reason] || run.reason];
    row.append(taskElement('strong','',info.filter(Boolean).join(' · ')));
    const details = taskElement('details','');
    details.append(taskElement('summary','batch-info','运行记录 · ' + run.run_id.slice(0,8)));
    for(const item of [...run.history,run]){
      if(item !== run){
        details.append(taskElement('p','batch-info',[labels[item.kind],item.result,item.operation_id].filter(Boolean).join(' · ')));
      }
      for(const change of item.replacements || []){
        details.append(taskElement('p','batch-info',change.slot + ' · ' + change.original + ' → ' + change.selected));
      }
    }
    if(run.operation_id) details.append(taskElement('code','batch-info',run.operation_id));
    row.append(details);
    const control = action=>send({action,run_id:run.run_id,version:run.version});
    if(run.state === 'confirm') row.append(resourceChoices(run));
    if(run.state === 'failed') row.append(taskButton('重试当前步骤','',()=>control('retry')));
    if(['failed','ready','waiting','confirm'].includes(run.state)){
      row.append(taskButton('停止流程','danger',()=>control('cancel')));
    }
    return row;
  }
  function pendingRun(){
    const raw = localStorage.getItem(receiptKey);
    if(!raw) return null;
    let value;
    try{ value = JSON.parse(raw); }catch{}
    if(value?.action !== 'run' || typeof value.flow_id !== 'string' || !value.flow_id ||
       typeof value.run_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.run_id)){
      localStorage.removeItem(receiptKey);
      throw Error('本机运行编号损坏，请先核对已接管的运行记录');
    }
    return {action:'run',flow_id:value.flow_id,run_id:value.run_id};
  }
  function clearReceipt(id){
    if(pendingRun()?.run_id === id) localStorage.removeItem(receiptKey);
  }
  async function recoverReceipt(data,request){
    const pending = pendingRun();
    if(!pending) return;
    const id = pending.run_id;
    const receipt = await call({action:'lookup',run_id:id});
    if(!admin() || reading !== request || pendingRun()?.run_id !== id) return;
    if(receipt.flow_id === pending.flow_id){
      clearReceipt(id);
      return message('已核对运行记录 · ' + id);
    }
    message('运行待核对 · ' + id);
    if(data.flows.some(flow=>flow.flow_id === pending.flow_id)){
      $('#flowNotice').append(taskButton('按原编号重试','',()=>send(pending,()=>clearReceipt(id))));
    }
    $('#flowNotice').append(taskButton('结束核对','',()=>{
      clearReceipt(id);
      message('已结束核对');
    }));
  }
  async function refresh(){
    panel.hidden = !admin();
    if(panel.hidden || !panel.open || busy || reading) return;
    imageOptions();
    const request = reading = call({action:'list'});
    try{
      const data = await request;
      if(!admin() || reading !== request) return;
      const key = JSON.stringify(data);
      if(key !== last) render(data,key);
      await recoverReceipt(data,request);
    }catch(error){if(reading === request) message(error.message);}
    finally{if(reading === request) reading = null;}
  }
  function render(data,key){
    const previous = saved.value;
    flows = data.flows;
    saved.replaceChildren(...flows.map(flow=>choice(flow.flow_id,flow.name+' · '+flow.target)));
    if(flows.some(flow=>flow.flow_id === previous)) saved.value = previous;
    summary();
    const container = $('#flowRuns');
    const existing = new Map([...container.children].map(node=>[node.dataset.key,node]));
    const nodes = data.runs.map(run=>{
      const rowKey = JSON.stringify([run.run_id,run.version,run.reason]);
      if(existing.has(rowKey)) return existing.get(rowKey);
      const node = showRun(run);
      node.dataset.key = rowKey;
      return node;
    });
    if(nodes.length !== container.children.length || nodes.some((node,i)=>node !== container.children[i])){
      container.replaceChildren(...nodes);
    }
    last = key;
  }
  async function send(body,done){
    if(busy || !admin()) return;
    busy = true;
    reading = null;
    panel.inert = true;
    message('');
    try{
      const result = await call(body);
      if(!result?.accepted) throw Error('未确认操作，请刷新流程记录');
      done?.();
      last = '';
    }catch(error){
      if(body.action === 'run' && error.status >= 400 && error.status < 500) clearReceipt(body.run_id);
      message(error.message);
    }
    finally{
      panel.inert = false;
      busy = false;
      await refresh();
    }
  }
  function run(){
    if(busy) return;
    const flow = selected();
    if(!flow || flow.target !== target()) return message('请切回流程绑定的实例');
    try{
      if(pendingRun()) return refresh();
      const request = {action:'run',flow_id:flow.flow_id,run_id:crypto.randomUUID()};
      localStorage.setItem(receiptKey,JSON.stringify(request));
      send(request,()=>clearReceipt(request.run_id));
    }catch(error){message('无法保存运行编号 · ' + error.message);}
  }
  function imageOptions(){
    const slot = $('#flowImageSlot');
    const variant = currentVariant(state.detail);
    const fields = (state.detail?.fields || []).filter(f=>f.type === 'image' && !f.hidden &&
      fieldVisibleInVariant(f,variant));
    slot.hidden = kind.value !== 'generate' || !fields.length;
    const key = JSON.stringify([target(),state.wf,variant,fields.map(f=>f.key)]);
    if(key === slot.dataset.key) return;
    slot.dataset.key = key;
    slot.replaceChildren(choice('','使用出图页图片'),...fields.map(f=>choice(f.key,'文件触发 → ' + (f.label || f.key))));
  }
  async function options(){
    imageOptions();
    $('#flowThreshold').hidden = !['tags','images'].includes(kind.value);
    $('#flowUnit').textContent = kind.value === 'images' ? '张正式图片' : '个不同词条';
    const pool = $('#flowPool');
    pool.hidden = kind.value !== 'prompt';
    if(!pool.hidden){
      pool.replaceChildren();
      try{
        const result = await call({action:'pools'});
        pool.replaceChildren(...result.pools.filter(p=>p.count).map(p=>choice(p.id,p.label || p.id)));
        if(!pool.value) message('请先在提示词插件添加词池');
      }catch(error){message('提示词插件 · ' + error.message);}
    }
  }
  function add(){
    try{
      message('');
      if(!target() || (bound && bound !== target())) throw Error('请核对当前实例');
      const step = {kind:kind.value};
      if(step.kind === 'generate'){
        if(!state.detail || state.loading) throw Error('请先在出图页选好工作流');
        const previous = $('#flowImageSlot').value;
        imageOptions();
        if(previous !== $('#flowImageSlot').value) throw Error('工作流已切换，请重新选择图片槽');
        step.workflow = state.wf;
        const slot = $('#flowImageSlot').value;
        if(slot) step.file_slot = slot;
        step.params = structuredClone(collectParams(false,slot));
      }
      if(step.kind === 'prompt'){
        step.pool = $('#flowPool').value;
        if(!step.pool) throw Error('请选择提示词池');
      }
      if(['tags','images'].includes(step.kind)) step.minimum = Number($('#flowMinimum').value);
      bound = target();
      steps.push(step);
      edit();
    }catch(error){message(error.message);}
  }
  function save(){
    const name = $('#flowName').value.trim();
    if(!name || !steps.length || target() !== bound) return message('请填写名称、加入步骤并核对实例');
    draftId ??= crypto.randomUUID();
    const entries = steps.map(s=>s.source ? {source:s.source,position:s.position} : s);
    send({action:'save',flow_id:draftId,name,target:bound,steps:entries},()=>{
      saved.selectedIndex = -1;
      $('#flowName').value = '';
      steps = [];
      edit();
    });
  }
  function copy(){
    const flow = selected();
    if(!flow || flow.target !== target() || (bound && bound !== target())) return message('请先切回原实例');
    bound = flow.target;
    steps.push(...flow.steps.map((step,position)=>({...step,source:flow.flow_id,position})));
    edit();
    $('#flowEditor').open = true;
  }
  panel.ontoggle = refresh;
  saved.onchange = summary;
  kind.replaceChildren(...Object.entries(labels).map(([id,name])=>choice(id,name)));
  kind.onchange = options;
  $('#flowName').oninput = ()=>{ draftId = undefined; };
  $('#addStep').onclick = add;
  $('#saveFlow').onclick = save;
  $('#copyFlow').onclick = copy;
  $('#toggleWatch').onclick = ()=>{
    const flow = selected();
    if(!flow) return;
    if(flow.watch_id) return send({action:'unwatch',watch_id:flow.watch_id});
    if(flow.target !== target()) return message('请切回流程绑定的实例');
    send({action:'watch',flow_id:flow.flow_id,root:$('#flowRoot').value.trim()});
  };
  $('#runFlow').onclick = event=>{ if(event.detail < 2) run(); };
  $('#removeFlow').onclick = ()=>{
    if(selected() && confirm('移除已保存流程？已有运行记录会保留。')) send({action:'archive',flow_id:saved.value});
  };
  return {refresh};
})();
