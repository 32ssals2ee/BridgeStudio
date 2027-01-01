// 切页、撤回与主创作草稿共用编辑快照。单个工作流的可选存档由 studio-edits.js 管理。
const drafts = new Map(), undoEdits = new Map();
let draftLocks = [], editControl, historyRevision=0;
let draftLinks = {}, scheduleDraft = () => {};
let workflowFingerprint, incomingFingerprint, draftSelection;
const draftFields=()=>[...document.querySelectorAll('#params [data-k]'),...document.querySelectorAll('#promptParts [data-k]')];
const fieldFor = key => draftFields().find(el=>el.dataset.k===key);
function setField(el,value){
  if(el.type==='checkbox') el.checked = value===true || value==='true' || value===1;
  else if(el.dataset.lookup)setLookupValue(el,value);
  else el.value = value ?? '';
}
function draft(){
  if(typeof syncActiveLoraDraft==='function') syncActiveLoraDraft();
  const controls=draftFields();
  return {positive:$('#positive').value, negative:$('#negative').value, emptyNegative:state.emptyNegative,
    fields:controls.map(el=>[el.dataset.k, el.type==='checkbox'?el.checked:el.value]),
    fixed:controls.filter(el=>el.dataset.fixed==='1').map(el=>el.dataset.k),
    fillLocks:[...draftLocks],
    sampler:[...document.querySelectorAll('#params .samplerTabs button')].findIndex(el=>el.getAttribute?.('aria-pressed')==='true'),
    copies:$('#copies').value,seedPlan:$('#seedPlan').value,links:structuredClone(draftLinks),
    target:state.loraTarget, stack:state.loraDirty ? structuredClone(state.loraStack) : null,
    loraActiveKey:state.loraActiveKey || null,
    autoTriggers:!!state.autoTriggers,components:{...state.componentChanges},
    loraDrafts:state.loraDrafts ? structuredClone(state.loraDrafts) : null};
}
function keepDraft(){
  // selectWf 异步读取完详情与存档后，在替换编辑器之前调用这里。
  if(draftSelection?.request===selection) draftSelection.checkPanel?.();
  if(state.loading && draftSelection?.request===selection && draftSelection.before!==JSON.stringify(draft())){
    throw Error('读取期间已有新编辑，请重新选择草稿');
  }
  if(state.wf && state.detail) drafts.set(state.wf,draft());
  scheduleDraft();
}
function applyDraft(data){
  state.autoTriggers=!!data.autoTriggers;
  state.componentChanges={...data.components};
  $('#positive').value=data.positive;
  $('#negative').value=data.negative;
  setEmptyNegative(data.emptyNegative);
  if(data.links) draftLinks=structuredClone(data.links);
  if(data.copies!=null) $('#copies').value=String(data.copies);
  if(data.seedPlan) $('#seedPlan').value=data.seedPlan;
  const controls=new Map(draftFields().map(el=>[el.dataset.k,el]));
  const variant=data.fields.find(([key])=>key===state.detail?.variant_field);
  if(variant && controls.has(variant[0])){
    const el=controls.get(variant[0]);
    if(!el.options || [...el.options].some(o=>o.value===String(variant[1]))) setField(el,variant[1]);
  }
  // 先按变体切换默认值，再恢复用户输入（包括恰好与原默认值相同的输入）。
  if(typeof applyVariantVisibility==='function' && state.detail) applyVariantVisibility(state.detail);
  for(const [key,val] of data.fields){
    const el=controls.get(key);
    if(el&&(el.dataset.lookup||!el.options||[...el.options].some(o=>o.value===String(val))))setField(el,val);
    if(el?.dataset.seed!==undefined && data.fixed){
      const fixed=data.fixed.includes(key);
      el.dataset.fixed=fixed?'1':'0';
      const lock=el.parentElement?.querySelector('.seedLock');
      if(lock){
        lock.textContent=fixed?'已固定':'随策略';
        lock.setAttribute('aria-pressed',String(fixed));
      }
    }
  }
  if(data.sampler>=0) document.querySelectorAll('#params .samplerTabs button')[data.sampler]?.click();
  if(typeof refreshImageSlots==='function') refreshImageSlots();
  if(data.loraDrafts && state.loraDrafts && state.loraDetail===state.detail){
    for(const [key,dr] of Object.entries(data.loraDrafts)){
      if(!Object.hasOwn(state.loraDrafts,key) || !dr || !Array.isArray(dr.stack)) continue;
      // 让未知组扩展跟随工作流缓存和撤销；节点映射只取当前编辑器。
      const group=state.loraDrafts[key];
      state.loraDrafts[key]={...loraExtensions(group),...structuredClone(dr),target:group.target,dirty:!!dr.dirty};
    }
    const visible=typeof visibleLoraFields==='function' ? visibleLoraFields(state.detail) : [];
    const want=visible.find(f=>f.key===data.loraActiveKey) || visible[0];
    if(want && typeof activateLoraField==='function'){
      state.loraActiveKey=null; state.loraStack=null; state.loraDirty=false; state.loraTarget=null;
      activateLoraField(want.key, state.detail);
    }
  }else if(data.stack && data.target===state.loraTarget && state.loraStack){
    state.loraStack=structuredClone(data.stack);state.loraDirty=true;renderLoraEditor();
  }
  window.StudioEdits?.render();
  scheduleDraft();
}
function restoreDraft(id){
  workflowFingerprint=incomingFingerprint?.id===id?incomingFingerprint.value:undefined;
  incomingFingerprint=null;
  if(drafts.has(id)) applyDraft(drafts.get(id));
  else if(drafts.size) draftLinks={};
  restoreLocks(drafts.get(id)?.fillLocks);
  showHistory();
  scheduleDraft();
}
function restoreLocks(value){
  draftLocks=Array.isArray(value) ? [...new Set(value.filter(key=>typeof key==='string'))] : [];
  const button=$('#draftLocks');
  if(button) button.textContent=draftLocks.length?'回填锁 · '+draftLocks.length:'回填锁';
}
function showHistory(){
  editControl=null;
  const history=undoEdits.get(state.wf);
  $('#undoDraft').disabled=!history?.past.length;
  const redo=$('#redoDraft');
  if(redo) redo.disabled=!history?.future.length;
}
// Only serialized draft data lives here. Limit both edit depth and total retained text across workflows.
function rememberEdit(history,stack,data){
  const entry=JSON.stringify(data);
  if(stack.at(-1)!==entry) stack.push(entry);
  if(stack.length>40) stack.shift();
  undoEdits.delete(state.wf);
  undoEdits.set(state.wf,history);
  let chars=0;
  for(const saved of undoEdits.values()){
    for(const text of [...saved.past,...saved.future]) chars+=text.length;
  }
  while(chars>4*1024*1024 || undoEdits.size>8){
    const [id,oldest]=undoEdits.entries().next().value;
    const list=oldest.past.length?oldest.past:oldest.future;
    if(list.length) chars-=list.shift().length;
    if(!oldest.past.length && !oldest.future.length) undoEdits.delete(id);
  }
  showHistory();
}
function saveUndo(data,control){
  if(control && control===editControl) return;
  const history=undoEdits.get(state.wf) || {past:[],future:[]};
  history.future.length=0;
  rememberEdit(history,history.past,data??draft());
  editControl=control;
  scheduleDraft();
}
function moveEdit(redo){
  if(!state.detail || state.loading || state.sending) return;
  const history=undoEdits.get(state.wf);
  const stack=redo?history?.future:history?.past;
  if(!stack?.length) return;
  const current=draft(), encoded=JSON.stringify(current);
  while(stack.at(-1)===encoded) stack.pop();
  if(!stack.length){
    if(!history.past.length && !history.future.length) undoEdits.delete(state.wf);
    return showHistory();
  }
  const previous=JSON.parse(stack.pop());
  rememberEdit(history,redo?history.past:history.future,current);
  historyRevision++;
  if(!previous.loraDrafts && !previous.stack && state.loraDirty) renderLoraMini(state.detail);
  applyDraft(previous);
  $('#validation').hidden=true;
}
function resetDesk(){
  delete draftLinks.draw;
  delete draftLinks.wardrobe;
  delete draftLinks.character;
  delete draftLinks.creativePage;
  state.autoTriggers=false;state.componentChanges={};
  renderParams(state.detail);renderLoraMini(state.detail);
}
showHistory();
$('#undoDraft').onclick=()=>moveEdit(false);
if($('#redoDraft')) $('#redoDraft').onclick=()=>moveEdit(true);
$('#clearDraft').onclick=()=>{
  if(!state.detail)return;
  saveUndo();$('#positive').value='';$('#negative').value='';setEmptyNegative();
  delete draftLinks.draw;
  delete draftLinks.wardrobe;
  delete draftLinks.character;
  delete draftLinks.creativePage;
  document.querySelectorAll('#promptParts textarea').forEach(el=>{ if(!el.closest('[hidden]'))el.value=''; });
};
$('#resetFields').onclick=()=>{
  if(!state.detail)return;
  const before=draft();
  saveUndo(before);
  const {positive,negative,emptyNegative}=before;
  state.componentChanges={};
  const parts=new Map([...document.querySelectorAll('#promptParts [data-k]')].map(el=>[el.dataset.k,el.value]));
  renderParams(state.detail);renderLoraMini(state.detail);
  $('#positive').value=positive;$('#negative').value=negative;setEmptyNegative(emptyNegative);
  document.querySelectorAll('#promptParts [data-k]').forEach(el=>{
    if(parts.has(el.dataset.k)) el.value=parts.get(el.dataset.k);
  });
};
function randomSeed(){return String(crypto.getRandomValues(new Uint32Array(1))[0]);}
$('#dimensions').onclick=e=>{
  const button=e.target.closest('button');if(!button)return;
  const w=fieldFor('width'), h=fieldFor('height');if(!w||!h)return;
  saveUndo();
  const area=(Number(w.value)*Number(h.value))||1024**2;
  if(button.id==='swapSize'){[w.value,h.value]=[h.value,w.value];return;}
  const [a,b]=button.dataset.ratio.split(':').map(Number);
  const round=(x,el)=>{const step=Number(el.step)>1?Number(el.step):8;return Math.round(x/step)*step;};
  w.value=round(Math.sqrt(area*a/b),w);h.value=round(Math.sqrt(area*b/a),h);
};
function switchPage(tab){
  const button=document.querySelector(`nav button[data-tab="${tab}"]`) || (tab==='set'?document.getElementById('headerSettings'):null);
  if(button) button.click();
}
function openPanelById(id){
  const panels=window.agentBridgePanels;
  if(!(panels && typeof panels.list==='function' && typeof panels.open==='function')) return toast('面板服务尚未就绪，请稍后重试');
  if(typeof panels.ready==='function' && !panels.ready()) return toast('插件列表尚未加载完成，请稍后重试');
  if(!panels.list().some(p=>p.id===id)) return toast('该插件未加载，请查看状态页');
  if(panels.open(id)===false) return toast('该插件未加载，请查看状态页');
}
$('#openQueue').onclick=()=>switchPage('queue');
$('#showOutputs').onclick=()=>switchPage('gal');
$('#flowAdapt').onclick=()=>sendToPanel('toolflow','ac-select',{type:'bridge.workflow',workflow:state.wf,adapt:true});
$('#toolEdit').onclick=()=>sendToPanel('toolflow','ac-select',{type:'bridge.workflow',workflow:state.wf});
function post(path,body={}){return api(path,{method:'POST',body:JSON.stringify(body)});}
async function studio(op,data){
  if(op!=='draft') return post('/api/studio/'+op,data);
  // selectWf 已通过 StudioEdits.read 读取当前图指纹。主草稿复用相同的版本判定。
  const request=selection;
  const record=await post('/api/studio/draft',data);
  if(request===selection) incomingFingerprint={id:data.workflow,value:record.fingerprint};
  return record;
}
// 主草稿只在主面板验证身份并完成首次工作流加载后启用。
window.MimiDraft=(()=>{
  'use strict';
  const isMap=value=>value!==null && typeof value==='object' && !Array.isArray(value);
  const links=['materials','references','selected','draw','wardrobe','character','creativePage','applied'];
  let previews=new WeakMap();
  let current, loading, writing, timer, status, initialized=false;
  let requested='main', generation=0, blocked, failedInput;
  function requireAdmin(){
    const panels=window.agentBridgePanels;
    if(!panels?.ready?.() || !panels.localAdmin?.()) throw Error('请从本机管理员主面板读取草稿');
  }

  function show(message,actions=[]){
    if(!status){
      status=document.createElement('div');
      status.className='row hint';
      status.setAttribute('role','status');
      $('#promptBox').append(status);
    }
    const archive=$('#draftStatus');
    if(archive?.textContent==='仅本页保留') archive.textContent='未另存工作流副本';
    const missing=[draftLinks.materials,draftLinks.references].some(list=>Array.isArray(list) &&
      list.some(ref=>['offline','missing','modified','denied'].includes(ref?.last_status)));
    if(missing) message+=' · 部分素材暂不可用，已保留引用';
    status.textContent=message;
    if(draftLinks.draw?.items?.length){
      const history=document.createElement('details'), heading=document.createElement('summary');
      heading.textContent='本次抽取 · 种子 '+draftLinks.draw.draw_seed;
      history.append(heading);
      history.ontoggle=()=>{
        if(!history.open || history.childElementCount>1) return;
        const draw=draftLinks.draw;
        if(!draw?.items?.length) return;
        const text=document.createElement('textarea');
        text.readOnly=true;text.rows=8;
        text.setAttribute('aria-label','已保存的抽取正文和来源');
        text.value=JSON.stringify(draw,null,2);
        history.append(text);
      };
      status.append(history);
    }
    for(const [label,action] of actions){
      const button=document.createElement('button');
      button.type='button';button.textContent=label;
      button.onclick=()=>action().catch(error=>toast(error.message));
      status.append(button);
    }
  }
  function report(error){
    const actions=[];
    if(blocked){
      actions.push(['重新读取',()=>recover(false)]);
      if(blocked.code!=='draft_format_unsupported') actions.push(['用本页保存',()=>recover(true)]);
    }else actions.push(['重试保存',()=>save()]);
    show('创作草稿未保存 · '+error.message,actions);
  }
  function unsafeNumber(value){
    return typeof value==='number' && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value));
  }
  function checkDocument(data,id){
    if(data?.draft_id!==id || !Number.isSafeInteger(data.revision) || data.revision<0 || !isMap(data.content)){
      throw Error('草稿回包无效，请重新读取');
    }
    if(data.format_version!==1) throw Object.assign(Error('请升级后读取此草稿，已保留原件'),{code:'draft_format_unsupported'});
    checkPrecision(data.content);
    return data;
  }
  function checkPrecision(content){
    // 浏览器对超出安全范围的 JSON 整数已丢失精度，不能把舍入值写回旧原件。
    JSON.stringify(content,(key,value)=>{
      if(unsafeNumber(value)){
        throw Object.assign(Error('草稿包含超出精度的数字，请使用十进制字符串'),{code:'draft_format_unsupported'});
      }
      return value;
    });
  }
  async function read(id){
    return checkDocument(await api('/api/draft?draft_id='+encodeURIComponent(id)),id);
  }
  function identity(){return {draft_id:current.draft_id,revision:current.revision};}
  function checkActive(turn){
    requireAdmin();
    if(blocked) throw blocked;
    if(!current || loading && loading!==turn || state.loading) throw Error('创作草稿尚未就绪，请稍后重试');
  }
  function stamp(){return JSON.stringify([generation,selection,historyRevision,state.wf,draft()]);}
  function changed(){return Error('创作草稿有变化，请核对后重试');}
  function imageKeys(){return new Set((state.detail?.fields||[]).filter(f=>f.type==='image').map(f=>f.key));}
  function checkReference(images,key,value){
    if(images.has(key) &&
       (typeof value!=='string' || /[:\\]|^\/|(?:^|\/)\.\.(?:\/|$)/.test(value.trim()))){
      throw Error('参考图只可保存相对引用，请先选图上传');
    }
  }
  function capture(){
    const base={...current.content}, wf=state.wf;
    // 撤回和工作流切换可移除关联，不能从上一份快照重新带回已清除的选择。
    for(const key of links) delete base[key];
    const local=draft();
    if(local.fillLocks.length) base.fillLocks=local.fillLocks;
    else delete base.fillLocks;
    if(!wf || !state.detail){
      if(base.workflow) throw Error('工作流已不可用，已保留原草稿');
      return {...base,positive:local.positive,negative:local.negative,
        copies:local.copies,seedPlan:local.seedPlan,...draftLinks};
    }
    const previous=base.workflow===wf?base:{};
    if(!base.workflow){delete base.positive;delete base.negative;}
    const images=imageKeys();
    const params={...previous.params};
    for(const [key,value] of local.fields){
      checkReference(images,key,value);
      params[key]=value;
    }
    const slot=state.detail.prompt_slot;
    if(slot) params[slot]=local.positive;
    if(!$('#negative').hidden || state.detail.fields?.some(f=>f.key==='negative')) params.negative=local.negative;
    const groups={...previous.loraDrafts};
    for(const [key,group] of Object.entries(local.loraDrafts||{})){
      checkedLoraStack(group.stack);
      // 旧文档保留未知扩展，但替换来源或撤销时不能把上次保存的版本和组开关带回来。
      groups[key]={...loraExtensions(groups[key]),...group};
    }
    return {...base,workflow:wf,fingerprint:workflowFingerprint,params,
      copies:local.copies,seedPlan:local.seedPlan,fixed:local.fixed,sampler:local.sampler,
      components:local.components,loraDrafts:groups,loraActiveKey:local.loraActiveKey,
      autoTriggers:local.autoTriggers,emptyNegative:local.emptyNegative,...local.links};
  }
  function restoreParams(local,params,partial=false){
    if(!isMap(params)) throw Error('草稿参数格式无效');
    const fields=new Map(local.fields);
    const images=imageKeys();
    const controls=new Map(draftFields().map(el=>[el.dataset.k,el]));
    for(const [key,value] of Object.entries(params)){
      const el=key===state.detail.prompt_slot?$('#positive'):key==='negative'?$('#negative'):controls.get(key);
      if(!el && !partial) continue; // 保留缺少映射的扩展参数，不投递给其他节点。
      if(!el || (partial && (el.disabled || el.hidden || el.closest?.('[data-fkey][hidden]') || el.dataset.fixed==='1'))){
        throw Error('当前工作流无法回填此字段，或字段已固定');
      }
      if(unsafeNumber(value)) throw Error('草稿参数超出精度，请使用十进制字符串');
      if(!['string','boolean','number'].includes(typeof value) ||
         (el.type==='number' && value!=='' && !Number.isFinite(Number(value))) ||
         (el.options && !el.dataset.lookup && ![...el.options].some(o=>o.value===String(value)))){
        throw Error('草稿参数与当前工作流选项不匹配，请核对来源');
      }
      checkReference(images,key,value);
      if(key===state.detail.prompt_slot) local.positive=String(value);
      else if(key==='negative') local.negative=String(value);
      else fields.set(key,el.dataset.seed!==undefined?String(value):value);
      if(partial && key===(state.detail.negative_slot||'negative')) local.emptyNegative=value===''?key:undefined;
    }
    local.fields=[...fields];
  }
  function restoreContent(content){
    const local=draft();
    local.links=Object.fromEntries(links.filter(key=>Object.hasOwn(content,key)).map(key=>[key,content[key]]));
    if(content.fixed!=null && (!Array.isArray(content.fixed)||content.fixed.some(key=>typeof key!=='string')) ||
       content.seedPlan!=null && !['fixed','random','step'].includes(content.seedPlan) ||
       content.copies!=null && !['string','number'].includes(typeof content.copies) ||
       content.components!=null && !isMap(content.components) ||
       content.loraDrafts!=null && !isMap(content.loraDrafts)) throw Error('草稿编辑状态无效');
    if(!content.workflow){
      draftLinks=local.links;
      for(const key of ['positive','negative','copies','seedPlan']){
        if(content[key]!=null) $('#'+key).value=String(content[key]);
      }
      return;
    }
    if(content.fingerprint && content.fingerprint!==workflowFingerprint) throw Error('工作流版本已变化，已保留原草稿');
    restoreParams(local,content.params??{});
    for(const key of ['copies','seedPlan','fixed','sampler','emptyNegative','components','loraActiveKey','autoTriggers']){
      if(Object.hasOwn(content,key)) local[key]=content[key];
    }
    for(const [key,group] of Object.entries(content.loraDrafts||{})){
      if(!Object.hasOwn(local.loraDrafts||{},key)) throw Error('工作流缺少原 LoRA 组，已保留草稿');
      checkedLoraStack(group?.stack);
      loraGroupMetadata(group);
      for(const item of group.stack){
        const t=item.trigger;
        if(t && ![t.words,t.disabled].every(a=>Array.isArray(a)&&a.every(word=>typeof word==='string'))){
          throw Error('草稿中的触发词无效');
        }
      }
      local.loraDrafts[key]=group;
    }
    applyDraft(local);
  }

  async function selectWorkflow(wf,turn,checkPanel){
    const guard=draftSelection={request:selection+1,before:JSON.stringify(draft()),checkPanel};
    try{await selectWf(wf);}
    finally{if(draftSelection===guard) draftSelection=null;}
    requireAdmin();
    if(turn!==generation || guard.request!==selection || state.loading) throw changed();
    if(state.wf!==wf || state.detail?.id!==wf) throw Error('草稿工作流暂不可用，已保留原件');
  }
  async function restore(data,turn,reset){
    const wf=data.content.workflow;
    if(wf!=null && (typeof wf!=='string' || !wf.trim())) throw Error('草稿工作流标识无效');
    const previous=state.wf, before=draft();
    if(wf && (wf!==state.wf || !state.detail)) await selectWorkflow(wf,turn);
    try{
      if(reset){
        if(state.detail) resetDesk();
        else{$('#positive').value='';$('#negative').value='';}
        $('#copies').value='1';$('#seedPlan').value='fixed';
      }
      restoreContent(data.content);
    }catch(error){
      if(previous && previous!==state.wf) await selectWorkflow(previous,turn);
      if(reset && state.detail) applyDraft(before);
      restoreLocks(before.fillLocks);
      if(reset && !state.detail) restoreContent({...before,...before.links});
      throw error;
    }
    if(reset){
      drafts.clear();undoEdits.clear();showHistory();
    }
    restoreLocks(data.content.fillLocks);
    // 同一工作流也可能换了草稿，作废旧窗口票据及仍在途的参考图、实验回填。
    selection++;
    current=data;
    blocked=null;
    renderTabs();
    show(data.revision?'已恢复创作草稿':'创作草稿将自动保存');
  }
  async function load(id,mode){
    requireAdmin();
    if(state.loading){
      if(draftSelection?.request!==selection) throw Error('请等待工作流加载完成');
      // selectWf 在任何界面写入前检查该代际，后一次打开请求优先。
      selection++;state.loading=false;updateSubmit();
      $('#flowTitle').textContent=state.detail?.name || state.wf || '选择工作流';
    }
    const switching=current && current.draft_id!==id;
    const turn=++generation;
    loading=turn;
    clearTimeout(timer);
    const before=stamp();
    try{
      if(current && !switching && !mode){
        // 打开另一草稿期间返回原 ID。此时编辑器仍属于原草稿，保留正在保存的输入。
        while(writing) await writing;
        if(turn!==generation) throw changed();
        return identity();
      }
      if(switching) await save({turn});
      if(turn!==generation) throw changed();
      const data=await read(id);
      requireAdmin();
      if(before!==stamp() || state.loading) throw changed();
      if(mode==='local'){
        current=data;blocked=null;
      }else await restore(data,turn,switching||mode==='remote');
      if(turn!==generation) throw changed();
      requested=id;
    }catch(error){
      if(turn===generation){
        if(switching && !blocked) show('切换草稿失败，已保留本页编辑 · '+error.message);
        else{
          requested=current?.draft_id||id;
          failedInput=before;blocked=error;report(error);
        }
      }
      throw error;
    }finally{
      if(turn===generation) loading=null;
    }
    if(mode==='local') return save();
    return identity();
  }
  async function recover(local){
    if(!confirm(local?'读取最新修订并用本页内容覆盖已保存的创作草稿？':'放弃本页修改并载入最新创作草稿？')) return;
    return load(requested,local?'local':'remote');
  }
  // Hidden tabs have no editor or timers. Only their labels and open state live in the browser.
  const tabKey='mimi.creation.tabs.v1';
  const activeTabKey=tabKey+'.active';
  let tabs, switchingTab=false;
  function lastOpenTab(){
    if(!window.localStorage) return 'main';
    const id=localStorage.getItem(activeTabKey);
    return id && readTabs().get(id)?.open ? id : 'main';
  }
  function readTabs(){
    const items=new Map([['main',{name:'主草稿',open:true}]]);
    const rows=JSON.parse(localStorage.getItem(tabKey) || '[]');
    if(!Array.isArray(rows)) throw Error('标签页记录格式无效');
    for(const row of rows){
      if(/^tab-[a-f0-9-]{36}$/.test(row?.id) && typeof row.name==='string'){
        items.set(row.id,{name:row.name.slice(0,40),open:row.open===true});
      }
    }
    return items;
  }
  function rememberTab(id,entry){
    const updated=readTabs();
    updated.set(id,entry);
    const rows=Array.from(updated,([id,value])=>({id,...value}));
    localStorage.setItem(tabKey,JSON.stringify(rows));
    tabs=updated;
  }
  async function switchTab(id,closeId){
    if(switchingTab) return;
    try{
      checkActive();
      switchingTab=true;
      renderTabs();
      if(!id){
        const name=prompt('新标签页名称','创作 '+tabs.size)?.trim();
        if(!name) return;
        id='tab-'+crypto.randomUUID();
        rememberTab(id,{name:name.slice(0,40),open:true});
      }else if(!tabs.get(id).open){
        rememberTab(id,{...tabs.get(id),open:true});
      }
      await ready(id);
      localStorage.setItem(activeTabKey,id);
      if(closeId) rememberTab(closeId,{...tabs.get(closeId),open:false});
    }catch(error){
      toast('标签页操作未完成 · '+error.message);
    }finally{
      switchingTab=false;
      renderTabs();
    }
  }
  function renderTabs(){
    const bar=$('#draftTabs');
    if(!bar || !current || bar.id!=='draftTabs') return;
    try{tabs ??= readTabs();}
    catch(error){bar.hidden=false;bar.textContent='标签页记录不可用 · '+error.message;return;}
    const active=current.draft_id;
    bar.replaceChildren();
    bar.hidden=false;
    function button(label,action){
      const node=document.createElement('button');
      node.type='button';node.textContent=label;node.title=label;
      node.disabled=switchingTab;node.onclick=action;
      bar.append(node);
      return node;
    }
    const closed=document.createElement('select');
    closed.setAttribute('aria-label','重开草稿');
    closed.add(new Option('重开草稿',''));
    for(const [id,entry] of tabs){
      if(!entry.open && id!==active){closed.add(new Option(entry.name,id));continue;}
      const tab=button(entry.name,()=>switchTab(id));
      tab.setAttribute('aria-pressed',String(active===id));
      if(active===id && id!=='main') button('关闭当前页',()=>switchTab('main',id));
    }
    button('＋ 新建',()=>switchTab());
    if(closed.options.length>1){
      closed.disabled=switchingTab;
      closed.onchange=()=>{if(closed.value) switchTab(closed.value);};
      bar.append(closed);
    }
    bar.querySelector('[aria-pressed="true"]')?.scrollIntoView({block:'nearest',inline:'nearest'});
  }
  async function ready(id){
    requireAdmin();
    const resume=id===undefined && !initialized;
    if(id===undefined){
      id=current?.draft_id || 'main';
      if(!initialized){
        try{id=lastOpenTab();}
        catch(error){toast('上次标签不可用 · '+error.message);}
      }
    }
    if(!initialized){
      initialized=true;
      if(window.TestCenter?.open){
        const button=document.createElement('button');
        button.type='button';button.id='openDraw';button.textContent='跨库抽取';
        button.onclick=event=>{
          // 打开只读预览不触发创作区的点击自动保存。
          event.stopPropagation();
          if(!window.agentBridgePanels.localAdmin() || !window.TestCenter.open({draw:{}})) toast('请确认本机管理员权限与测试中心可用');
        };
        $('#promptBox').append(button);
      }
      for(const event of ['input','change','click']){
        for(const selector of ['#tab-gen','#genbar']) $(selector).addEventListener(event,scheduleDraft);
      }
      window.addEventListener('pagehide',()=>flush(true));
      document.addEventListener('visibilitychange',()=>{if(document.hidden) flush(true);});
    }
    if(!loading && current?.draft_id===id){checkActive();return identity();}
    // 主面板的“重试”可重新读取首次失败的请求；本页有新输入时保留给用户选择。
    if(blocked && (current || failedInput!==stamp())) throw blocked;
    try{return await load(id);}
    catch(error){
      if(resume && !current && id!=='main' && blocked===error && failedInput===stamp()){
        toast('未能恢复上次标签，已保留原稿 · '+error.message);
        return load('main');
      }
      throw error;
    }
  }

  async function write(request,keepalive){
    const body=JSON.stringify(request);
    let data;
    try{
      data=await api('/api/draft',{method:'POST',body,keepalive:keepalive&&new Blob([body]).size<60000});
    }catch(error){
      if(error.code!=='draft_conflict') throw error;
      // 上次保存可能已成功但丢失回包。只认紧邻且内容完全相同的修订。
      data=await read(request.draft_id);
      if(data.revision!==request.revision+1 || JSON.stringify(data.content)!==JSON.stringify(request.content)) throw error;
    }
    checkDocument(data,request.draft_id);
    if(data.revision!==request.revision+1 || JSON.stringify(data.content)!==JSON.stringify(request.content)){
      throw Error('草稿保存结果不匹配，请重新核对');
    }
    current=data;
    show('创作草稿已保存');
  }
  async function confirmRevision(){
    const latest=await read(current.draft_id);
    if(latest.revision!==current.revision || JSON.stringify(latest.content)!==JSON.stringify(current.content)){
      throw Object.assign(Error('草稿已在其他窗口更新'),{code:'draft_conflict'});
    }
  }
  async function save({keepalive=false,automatic=false,turn}={}){
    checkActive(turn);
    clearTimeout(timer);
    const before=stamp(), owner=current.draft_id;
    try{
      // 同一在途写入可以有多个等待方，唤醒后重新检查先到者是否已开始下一修订。
      const joined=!!writing;
      while(writing) await writing;
      requireAdmin();
      if(before!==stamp() || state.loading) throw changed();
      const content=capture();
      const dirty=!current.revision || JSON.stringify(content)!==JSON.stringify(current.content);
      if(dirty || (!joined && !automatic)){
        const job=dirty ? write({...identity(),format_version:1,content},keepalive) : confirmRevision();
        writing=job.finally(()=>{writing=null;});
        await writing;
      }
      requireAdmin();
      if(before!==stamp() || state.loading) throw changed();
      return identity();
    }catch(error){
      if(owner===current.draft_id){
        if(['draft_conflict','draft_format_unsupported'].includes(error.code)) blocked=error;
        if(!automatic && (!loading || loading===turn)) report(error);
      }
      throw error;
    }
  }
  function flush(keepalive=false){
    if(!current || loading || blocked || state.loading) return;
    save({keepalive,automatic:true}).catch(error=>{if(!loading) report(error);});
  }
  scheduleDraft=()=>{
    if(!current || loading || blocked) return;
    clearTimeout(timer);
    timer=setTimeout(flush,550);
  };

  function snapshot(){
    checkActive();
    const copy=structuredClone({...identity(),format_version:1,content:capture()});
    previews.set(copy,{stamp:stamp(),revision:current.revision,detail:state.detail});
    return copy;
  }
  function recallLoras(groups,params){
    const detail=state.detail;
    if(!isMap(groups)) throw Error('LoRA 分组格式无效');
    const entries=Object.entries(groups);
    if(!entries.length) return {};
    if(!state.wf || detail?.id!==state.wf || state.loraDetail!==detail){
      throw Error('请先选择带有可用 LoRA 组的工作流');
    }
    const variant=currentVariant(detail), mode=detail.variant_field;
    if(mode && Object.hasOwn(params,mode) && String(params[mode])!==variant){
      throw Error('请先切换工作流模式，再重新预览 LoRA 组');
    }
    const targets=new Set(), editable=new Map();
    for(const field of visibleLoraFields(detail)){
      const target=loraTarget(field,variant);
      // 变体可能把不同字段重定向到同一个节点输入，落点判重不能包含字段键。
      const [key,node,input]=JSON.parse(target), slot=JSON.stringify([node,input]);
      if(targets.has(slot)) throw Error('当前 LoRA 组的映射重复，请核对工作流');
      targets.add(slot);
      if(!field.hidden && !loraFieldError(detail,{...field,node,input}) &&
         !detail.fields.some(other=>other!==field && other.key===key) && state.loraDrafts?.[key]?.target===target){
        editable.set(key,field);
      }
    }
    const updates={};
    for(const [key,group] of entries){
      if(!editable.has(key)) throw Error('当前 LoRA 组不可用或映射已变化，请重新预览');
      if(isMap(group) && Object.hasOwn(group,'append')){
        const current=state.loraDrafts[key];
        if(Object.keys(group).length!==1 || !Array.isArray(group.append) || !group.append.length)
          throw Error('请单独提供要追加的 LoRA');
        if(current.active===false || editable.get(key).lora_model_only)
          throw Error('请选择已启用且支持双权重的 LoRA 组');
        const additions=checkedLoraStack(group.append);
        if(current.stack.length+additions.length>128)throw Error('每组最多 128 条 LoRA');
        // 只继承编辑器内的版本、来源与触发词，外部追加不能构造这些元数据。
        for(const item of group.append){
          if(Object.hasOwn(item,'trigger') || Object.hasOwn(item,'version') ||
             unsafeNumber(item.strength) || unsafeNumber(item.clipStrength))throw Error('请核对追加的 LoRA 行');
        }
        updates[key]={...loraGroupMetadata(current),stack:[...current.stack,...additions],dirty:true};
        continue;
      }
      if(!isMap(group) || !Object.hasOwn(group,'stack') ||
         Object.keys(group).some(name=>name!=='stack' && !loraMetadataKeys.includes(name))) throw Error('LoRA 组格式无效');
      const stack=checkedLoraStack(group.stack);
      const metadata=loraGroupMetadata(group);
      // 旧作品只保存了执行栈，仍可按原目标恢复。跨组档案需要能编辑双权重的目标。
      if(editable.get(key).lora_model_only && stack.length &&
         (Object.keys(metadata).length || group.stack.some(row=>Object.hasOwn(row,'version')))){
        throw Error('目标 LoRA 组无法调节 CLIP 权重，请保留原档并选择双路加载器');
      }
      for(const [index,row] of group.stack.entries()){
        if(Object.hasOwn(row,'trigger') || unsafeNumber(row.strength) || unsafeNumber(row.clipStrength)){
          throw Error('LoRA 回填只接受名称、可保存的双权重、启用状态和版本');
        }
        if(Object.hasOwn(row,'version')) stack[index].version=row.version;
      }
      updates[key]={...metadata,stack,dirty:true};
    }
    return updates;
  }
  // 作品详情可能来自旧版单条结果，或来自一批中的某一行。只继承这一行。
  function singleDraw(value){
    const invalid=()=>Error('请提供一条完整的实际抽取结果');
    const hasText=(row,keys)=>isMap(row) && keys.every(k=>typeof row[k]==='string' && row[k].trim());
    if(!hasText(value,['strategy','strategy_version']) || 'ticket' in value || 'sources' in value ||
       ('engine' in value && value.engine!==true) || !Number.isSafeInteger(value.draw_seed) || value.draw_seed<0 ||
       !Array.isArray(value.items) || !value.items.length) throw invalid();
    const versioned='strategy_provider' in value || 'count' in value;
    const position=value.items[0]?.position;
    if(versioned && (!hasText(value,['strategy_provider']) || !Number.isSafeInteger(value.count) ||
       !Number.isSafeInteger(position) || position<0 || position>=value.count)) throw invalid();
    const fields=new Set();
    for(const item of value.items){
      if(!hasText(item,['source_id','source_version','entry_id','field','text'])) throw invalid();
      if(versioned && (!hasText(item,['provider']) || item.position!==position || fields.has(item.field))) throw invalid();
      if(!versioned && (item.position??0)!==0) throw invalid();
      fields.add(item.field);
      for(const kind of ['resource','recipe']){
        if(!(kind in item)) continue;
        const ref=item[kind];
        if(!hasText(ref,['scope',kind+'_id','version']) || Object.keys(ref).length!==3) throw invalid();
      }
    }
    checkPrecision(value);
    const draw=structuredClone(value);
    if(versioned && draw.count>1){
      draw.original_position=position;
      draw.count=1;
      for(const item of draw.items) item.position=0;
    }
    return draw;
  }
  function checkPreview(preview){
    checkActive();
    const original=previews.get(preview);
    if(!original || original.detail!==state.detail || original.revision!==current.revision ||
       original.stamp!==stamp() || writing || state.sending) throw changed();
  }
  async function verifyPreview(preview){
    checkPreview(preview);
    await confirmRevision();
    checkPreview(preview);
  }
  function preparePatch(patch,preview,source){
    checkPreview(preview);
    if(!isMap(patch) || !Object.keys(patch).length ||
       Object.keys(patch).some(k=>k!=='params' && k!=='loraDrafts' && !links.includes(k))){
      throw Error('只能回填参数、LoRA 组、素材、参考、选中项和抽取结果');
    }
    const before=draft();
    // 只替换指定组，其他行仍由 StudioEdits 按对象身份跟踪触发词。
    window.DraftTools?.checkLocks(patch);
    const local={...before,links:{...before.links},loraDrafts:{}};
    if(Object.hasOwn(patch,'params')){
      if(!state.detail) throw Error('请先选择工作流');
      restoreParams(local,patch.params,true);
      if(!window.WorkReferences && Object.hasOwn(patch.params,state.detail.prompt_slot))delete local.links.wardrobe;
    }
    if(Object.hasOwn(patch,'loraDrafts')) local.loraDrafts=recallLoras(patch.loraDrafts,patch.params??{});
    const projectKeys=['wardrobe','character','creativePage'];
    if(projectKeys.some(key=>patch[key]))window.WorkReferences?.clearProject(local.links);
    const project={};
    for(const key of links){
      if(!Object.hasOwn(patch,key)) continue;
      const value=patch[key];
      if(key==='applied'){
        if(!Array.isArray(value)||!value.every(isMap))throw Error('素材来源无效，请重新选择');
        local.links.applied=structuredClone(value);
        continue;
      }
      if(key==='character'||key==='creativePage'){
        if(!isMap(value)||!value[key==='character'?'actorId':'page']||!Number.isSafeInteger(value.rev))
          throw Error('创作工程来源无效，请重新选择');
        project[key]=structuredClone(value);
        continue;
      }
      if(key==='wardrobe'){
        if(!isMap(value)||!isMap(value.look)||!value.actorId||!value.look.setId||!Number.isSafeInteger(value.rev))
          throw Error('角色服装来源无效，请重新选衣');
        project.wardrobe=structuredClone(value);
        continue;
      }
      if(key==='draw'){
        if(value===null) delete local.links.draw;
        else local.links.draw=singleDraw(value);
        continue;
      }
      if(key==='selected'){
        const id=item=>typeof item==='string' || Number.isSafeInteger(item) || item===null;
        if(!id(value) && !(isMap(value) && Object.values(value).every(id))) throw Error('请提供选中项标识');
      }else if(!Array.isArray(value) || !value.every(ref=>isMap(ref) &&
        ['scope','resource_id','version'].every(k=>typeof ref[k]==='string'&&ref[k].trim()))){
        throw Error('请提供素材来源、资源标识与版本');
      }
      local.links[key]=key==='selected'?structuredClone(value):value.map(({scope,resource_id,version,last_status})=>{
        const ref={scope,resource_id,version};
        if(typeof last_status==='string') ref.last_status=last_status;
        return ref;
      });
    }
    window.WorkReferences?.bind(local.links,patch,source,state.detail?.prompt_slot,before.positive);
    Object.assign(local.links,project);
    return {before,local};
  }
  function apply(patch,preview,source){
    const {before,local}=preparePatch(patch,preview,source);
    // 撤销后内容可能完全相同，之前并发取得的预览也必须失效。
    previews=new WeakMap();
    if(state.detail){
      saveUndo(before);applyDraft(local);
    }else{
      draftLinks=local.links;scheduleDraft();
    }
    const result=snapshot();
    if(source?.recipe?.title) window.StudioCopilot?.style(source.recipe.title);
    return result;
  }
  // 参数配方的预览只属于发起操作的同源面板、实例和创作稿。
  let syncedStyle;
  window.beginStyleRecipe=(doc,workflow,instance)=>{
    const panels=window.agentBridgePanels, frame=$('#panelFrame'), host=$('#panelHost');
    const panelTurn=panels?.generation(), path='/plugin/style/';
    const picker=$('#instanceSel');
    function checkPanel(){
      requireAdmin();
      if(document.hidden || panels.current()!=='style' || panels.generation()!==panelTurn ||
         !host || host.hidden || !frame || frame.hidden || !doc || frame.contentDocument!==doc ||
         frame.dataset.panelUrl!==path || doc.URL!==location.origin+path || picker?.value!==instance || picker.disabled){
        throw Error('配方面板或实例已切换，请重新预览');
      }
    }
    checkPanel();
    const preview=snapshot(), same=state.wf===workflow;
    const visible=same ? visibleLoraFields(state.detail).filter(f=>!f.hidden && !f.lora_model_only) : [];
    const groups=visible.map(({key,label})=>({key,label,active:preview.content.loraDrafts[key]?.active!==false}));
    function patchFor(plan,target,content){
      const patch={params:plan.params};
      if(plan.has_stack){
        const group=content.loraDrafts?.[target];
        if(!group) throw Error('请选择当前可编辑的 LoRA 管理器');
        const metadata=loraGroupMetadata(group);
        delete metadata.version;
        delete metadata.source;
        patch.loraDrafts={[target]:{...metadata,stack:plan.lora}};
      }
      return patch;
    }
    function check(plan,target){
      checkPanel();
      if(plan && same){
        if(plan.has_stack && !groups.some(g=>g.key===target)) throw Error('请选择当前可编辑的 LoRA 管理器');
        preparePatch(patchFor(plan,target,preview.content),preview);
      }else checkPreview(preview);
    }
    async function finish(result,sync,undo=false){
      const plan=sync && !undo ? result : null;
      const target=plan?.target;
      check(plan,target);
      if(!same && !plan) return;
      const prior=draft(), oldUndo=undoEdits.get(workflow);
      const revert=undo && syncedStyle && syncedStyle.id===result.undo_id && syncedStyle.stamp===stamp();
      if(!result.dry_run && (result.changed!==false || !same)){
        // defaults 参与工作流指纹。先重读真实工作流，再恢复未涉及的本页编辑。
        const detail=state.detail;
        await selectWorkflow(workflow,generation,checkPanel);
        if(detail===state.detail) throw Error('工作流未刷新，请重新载入');
        if(same){
          const original=revert ? syncedStyle.before : structuredClone(prior);
          const touched=result.target || result.restored_target;
          // 在新默认值下保留旧稿的实际执行参数，主面板撤回时也要显式提交旧栈。
          const group=original.loraDrafts?.[touched];
          if(group && !revert) group.dirty=true;
          if(!revert && !original.negative && !original.emptyNegative){
            const negative=d=>d.fields.find(f=>f.key==='negative')?.default || '';
            if(negative(detail)!==negative(state.detail)){
              original.negative=negative(detail);
              if(!original.negative) original.emptyNegative='negative';
            }
          }
          applyDraft(original);
          restoreLocks(prior.fillLocks);
          if(revert){
            undoEdits.delete(workflow);
          }else if(oldUndo) undoEdits.set(workflow,oldUndo);
          showHistory();
        }
        checkPanel();
      }
      if(plan){
        const live=result.dry_run ? preview : snapshot();
        const patch=patchFor(plan,target,live.content);
        apply(patch,live,window.WorkReferences?.style(plan));
        if(target) activateLoraField(target,state.detail);
        if(result.undo_id && same) syncedStyle={id:result.undo_id,before:prior,stamp:stamp()};
        $('#validation').hidden=true;
      }
      await save();
      if(plan){
        checkPanel();
        panels.openTab('gen');
        if(target) $('#quickSections [data-jump="loraCard"]')?.click();
        toast('配方已填入创作草稿 · 可撤回');
      }
    }
    return {same,groups,check,finish};
  };
  const groups=typeof loraParams==='function'?{loraGroups:1,loraParams}:{};
  const hasSources=()=>!!(draftLinks.applied?.length || draftLinks.wardrobe || draftLinks.character || draftLinks.creativePage);
  return Object.freeze({ready,save:()=>save(),snapshot,apply,checkPreview,verifyPreview,hasSources,...groups});
})();

async function globalAction(op,question){
  if(!confirm(question))return;
  await post('/api/'+op);toast('请求已发送');refreshStatus();
  if($('#tab-queue').classList.contains('active')) refreshQueue();
}
const checkLabels={unknown_node:'节点未安装或已更名',broken_link:'上游连线失效',bad_node:'节点格式不正确',unexpected_input:'节点未声明这个输入',missing_node_type:'缺少节点类型',missing_class:'缺少节点类型',missing_node:'节点未安装',missing_input:'缺少输入',bad_option:'选项不可用',out_of_range:'数值超出范围',unknown_class:'节点类型不可用',missing_required:'缺少必填输入',invalid_choice:'选项不可用'};
$('#preflight').onclick=async()=>{
  if(!state.detail)return;
  const wf=state.wf, box=$('#validation');box.hidden=false;box.textContent='正在核对节点与输入…';
  globalThis.ComposerLayout?.reveal('resultCard');
  $('#preflight').disabled=true;
  try{
    const report=await studio('check',{workflow:wf,params:collectParams(true)});
    if(wf!==state.wf)return;
    box.className=report.valid?'good':'bad';
    box.textContent=[`已检查 ${report.checked_nodes}/${report.total_nodes} 个节点 · ${report.error_count} 错误 · ${report.warning_count} 提醒`,
      ...[...report.errors,...report.warnings].slice(0,8).map(x=>`#${x.node} ${x.class_type} ${x.input||x.field||''} · ${checkLabels[x.code]||x.code}`)].join('\n');
  }catch(e){if(wf===state.wf){box.className='bad';box.textContent=e.message;}}
  finally{updateSubmit(); if(wf===state.wf)box.scrollIntoView({block:'nearest'});}
};
async function useReference(file){
  const refs=activeImageSlots();
  if(!refs.length)return toast('先选择带有图像输入的工作流');
  const slot=await chooseImageSlot(refs,'把图库作品填入哪个输入？');
  if(!slot||!slot.input.isConnected)return;
  const live=imageSlotSnapshot(slot.input);
  if(!live())return;
  const data=await studio('reference',{file});
  if(!live())return toast('输入已变化，未填入参考图');
  fillImageSlot(slot.input,data.ref,mediaURL(file));
  switchPage('gen');toast('已填入 '+(slot.f.label||slot.f.key)+' · 可撤回');
}
// A cached iframe keeps the same WindowProxy across closes and navigations.
// Issue one ticket at the initiating click, not when the message is delivered.
let editTicket=null;
function activeEditPanel(doc){
  const panels=window.agentBridgePanels, id=panels?.current();
  const frame=$('#panelFrame'), host=$('#panelHost');
  if(!['intake','extractor'].includes(id) || document.hidden || !host || host.hidden ||
     !frame || frame.hidden || !doc || frame.contentDocument!==doc)return null;
  const path=`/plugin/${id}/`;
  if(frame.dataset.panelUrl!==path || doc.URL!==location.origin+path)return null;
  return {id,generation:panels.generation()};
}
// 预览只读。旧面板即使仍在缓存中，也不能消费新工作流的草稿修订。
window.beginDrawDraft=doc=>{
  const panels=window.agentBridgePanels, panel=activeEditPanel(doc), draft=window.MimiDraft;
  if(panel?.id!=='extractor' || !panels.localAdmin()) throw Error('请从本机管理员工作台打开测试中心');
  const detail=state.detail, workflow=state.wf, turn=selection, instance=$('#instanceSel')?.value;
  if(!workflow || detail?.id!==workflow || state.loading) throw Error('请先在创作台选择工作流');
  const preview=draft.snapshot(), variant=currentVariant(detail);
  const fields=detail.fields.filter(f=>!f.hidden && fieldVisibleInVariant(f,variant));
  const groups=visibleLoraFields(detail).filter(f=>!f.hidden && !f.lora_model_only);
  function check(){
    const live=activeEditPanel(doc);
    if(live?.id!=='extractor' || live.generation!==panel.generation || !panels.localAdmin() ||
       state.detail!==detail || selection!==turn || currentVariant(detail)!==variant ||
       $('#instanceSel')?.value!==instance || draft!==window.MimiDraft) throw Error('面板、工作流或实例已变化，请重新预览');
    draft.checkPreview(preview);
  }
  check();
  async function apply(patch){
    check();
    draft.apply(patch,preview);
    const saving=draft.save();
    panels.openTab('gen');
    try{await saving;toast('已填入创作草稿 · 可撤回');}
    catch(error){toast('已填入本页，请核对草稿保存状态 · '+error.message);}
  }
  return {workflow, draft_id:preview.draft_id, revision:preview.revision, content:preview.content,
    prompt:detail.prompt_slot, negative:detail.negative_slot || 'negative',
    fields:fields.map(({key,label,type})=>({key,label,type})),groups:groups.map(({key,label})=>({key,label})),
    loraGroups:draft.loraGroups,loraParams:draft.loraParams,check,apply};
};
window.beginBridgeEdit=doc=>{
  const panel=activeEditPanel(doc);
  if(!panel)return null;
  if(!state.detail || state.loading){toast('先在创作台选择工作流');return null;}
  const nonce=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  editTicket={...panel,doc,selection,workflow:state.wf,detail:state.detail,nonce,expires:Date.now()+30000,
    instance:$('#instanceSel')?.value};
  return nonce;
};
function receiveEdit(data){
  const ticket=editTicket;
  if(!ticket || data.ticket!==ticket.nonce)return;
  editTicket=null;
  const panel=activeEditPanel(ticket.doc);
  if(!panel || panel.id!==ticket.id || panel.generation!==ticket.generation ||
     ticket.selection!==selection || ticket.workflow!==state.wf || ticket.detail!==state.detail ||
     ticket.instance!==$('#instanceSel')?.value || Date.now()>=ticket.expires)return;
  transferEdit(data,ticket.id);
}
// mappedPrompts 校验提示词字段，图库还需核对当前模式实际写入的节点与控件。
function galleryNegativeWritable(detail,key,control){
  if(!control||control.hidden||control.disabled||control.dataset.fixed==='1'||
     control.closest?.('[data-fkey][hidden]'))return false;
  const fields=detail.fields.filter(f=>f.key===key);
  if(fields.length!==1)return false;
  const variant=currentVariant(detail);
  const target=f=>{
    const branch=variant&&f.targets?.[variant];
    return [String(branch?.node||f.node||''),branch?.input||f.input];
  };
  const [node,input]=target(fields[0]);
  if(!node||!input)return false;
  return !detail.fields.some(other=>{
    if(other===fields[0]||other.virtual||!fieldVisibleInVariant(other,variant))return false;
    const [otherNode,otherInput]=target(other);
    return node===otherNode&&input===otherInput;
  });
}
function transferEdit(data,source='gallery'){
  if(!state.detail||state.loading)return toast('先在创作台选择工作流');
  const fields=data.settings||{};
  const allowed=['width','height','steps','seed','cfg','sampler_name','scheduler','denoise'];
  const pairs=Object.entries(fields).filter(([k,v])=>{
    if(!allowed.includes(k)||v==null||v==='')return false;
    const el=fieldFor(k);
    return el && (!el.options || [...el.options].some(o=>o.value===String(v)));
  });
  const slot=state.detail.prompt_slot;
  const negative=source==='intake'?'negative':state.detail.negative_slot||'negative';
  let prompts;
  try{
    if(source==='gallery'){
      // 图库留空沿用当前草稿，测试中心可显式清空反向词。
      prompts=mappedPrompts({positive:data.positive||undefined,negative:data.negative?.trim()?data.negative:undefined});
    }else if(source==='extractor')prompts=mappedPrompts(data);
    else prompts={[slot]:data.positive||undefined,negative:data.negative||undefined};
  }catch(e){return toast(e.message);}
  const negField=negative==='negative'?$('#negative'):fieldFor(negative);
  if(source==='gallery'&&typeof prompts[negative]==='string'&&!galleryNegativeWritable(state.detail,negative,negField)){
    return toast('当前模式没有唯一可写的反向提示词字段，请核对工作流');
  }
  const pos=slot&&typeof prompts[slot]==='string';
  const neg=negField&&!negField.hidden&&typeof prompts[negative]==='string';
  const params=Object.fromEntries(pairs);
  if(pos)params[slot]=prompts[slot];
  if(neg)params[negative]=prompts[negative];
  if(source==='gallery' && window.DraftTools){
    return window.DraftTools.fromImage(data,params);
  }
  if(!pos&&!neg&&!pairs.length)return toast('与当前工作流没有匹配字段');
  try{window.DraftTools?.checkLocks({params});}
  catch(error){return toast(error.message);}
  saveUndo();if(pos)$('#positive').value=prompts[slot];
  if(neg){setField(negField,prompts[negative]);setEmptyNegative(prompts[negative]===''?negative:undefined);}
  for(const [k,v] of pairs){
    setField(fieldFor(k),v);
  }
  window.WorkReferences?.bind(draftLinks,{params},{image:data.resource,recipe:data.recipe},slot);
  switchPage('gen');toast('已填入匹配字段，未提交 · 可撤回');
}
// WindowProxy 在导航后可复用；票据同时绑定实际文档、面板代际和工作流选择代际。
let loraTicket=null;
function receiveLora(source,data){
  const panels=window.agentBridgePanels, frame=$('#panelFrame');
  const path='/plugin/lora_hub/';
  if(panels?.current()!=='lora_hub' || $('#panelHost').hidden || frame.dataset.panelUrl!==path ||
     !frame.contentDocument || frame.contentDocument.URL!==location.origin+path) return;
  if(data.type==='bridge.lora.lab'){
    const opened=panels.generation();
    if(data.source)window.LoRASweep.fromGallery(data.source,()=>panels.generation()===opened&&frame.contentDocument?.URL===location.origin+path)
      .catch(error=>toast(error.message));
    else window.LoRASweep.review(data.rows, data.instance);
    return;
  }
  const generation=panels.generation(), workflow=state.wf;
  const field=draftLoraField(state.detail);
  const variant=typeof currentVariant==='function' ? currentVariant(state.detail) : undefined;
  const reply=message=>source.postMessage(message,location.origin);
  let error='';
  if(!workflow || state.loading || state.sending || state.detail?.id!==workflow) error='请先在创作台选定工作流';
  else if(!field || !Array.isArray(state.loraStack) || state.loraTarget!==loraTarget(field, variant)) error='当前工作流缺少唯一可用的 LoRA 映射';
  else if(field.lora_model_only) error='原生节点不支持 CLIP 权重，请使用双路加载器';
  if(data.type==='bridge.lora.request'){
    loraTicket=null;
    if(error) return reply({type:'bridge.lora.ready',nonce:'',workflow,error});
    const nonce=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
    loraTicket={nonce,workflow,selection,generation,doc:frame.contentDocument,detail:state.detail,expires:Date.now()+30000};
    return reply({type:'bridge.lora.ready',nonce,workflow});
  }
  const ticket=loraTicket;
  const reject=error=>reply({type:'bridge.lora.result',ok:false,error});
  if(!ticket || ticket.nonce!==data.nonce) return reject('请求已失效，请重新发送');
  loraTicket=null;
  if(error) return reject(error);
  if(ticket.generation!==generation || ticket.doc!==frame.contentDocument || ticket.selection!==selection ||
     ticket.detail!==state.detail || ticket.workflow!==workflow || data.workflow!==workflow || Date.now()>=ticket.expires)
    return reject('页面或工作流已变化，或请求已过期');
  if(!['append','replace'].includes(data.mode) || Object.keys(data).some(k=>!['type','nonce','workflow','items','mode'].includes(k)))
    return reject('LoRA 消息格式无效');
  let stack;
  try{
    window.DraftTools?.checkLocks({loraDrafts:{[field.key]:true}});
    const incoming=checkedLoraStack(data.items,true);
    stack=data.mode==='append' ? state.loraStack.concat(incoming) : incoming;
    checkedLoraStack(stack);
  }catch(e){return reject(e.message);}
  saveUndo();
  state.loraStack=stack; state.loraDirty=true;
  renderLoraEditor(); $('#validation').hidden=true;
  switchPage('gen'); toast('LoRA 已填入草稿，未提交 · 可撤回');
  reply({type:'bridge.lora.result',ok:true});
}
window.addEventListener('message',e=>{
  if(e.origin!==location.origin || e.source!==$('#panelFrame').contentWindow)return;
  if(e.data?.type==='bridge.workflows.changed'){
    const frame=$('#panelFrame'),path='/plugin/toolflow/';
    if(window.agentBridgePanels?.current()==='toolflow'&&!frame.hidden&&!$('#panelHost').hidden&&
       frame.dataset.panelUrl===path&&frame.contentDocument?.URL===location.origin+path){
      loadWorkflows(null,true).catch(err=>toast('工作流列表更新失败：'+err.message));
    }
    return;
  }
  if(e.data?.type==='bridge.edit')receiveEdit(e.data);
  if(['bridge.lora.request','bridge.lora','bridge.lora.lab'].includes(e.data?.type)) receiveLora(e.source,e.data);
});
// Bind the delayed model resolution to the visible source document. The destination
// always opens a review dialog and requires an explicit target before saving.
window.beginWorkflowStyle=doc=>{
  const panels=window.agentBridgePanels, id=panels?.current(), frame=$('#panelFrame');
  const generation=panels?.generation(), path='/plugin/'+id+'/';
  const active=()=>!document.hidden && !$('#panelHost').hidden && !frame.hidden &&
    frame.contentDocument===doc && frame.dataset.panelUrl===path && doc.URL===location.origin+path &&
    panels.current()===id && panels.generation()===generation;
  if(!['lora_hub','intake'].includes(id) || !active())return null;
  const expires=Date.now()+30000;
  let delivered=false;
  return payload=>{
    if(delivered || Date.now()>=expires || !active())throw Error('来源面板已切换，请重新发送');
    const data=id==='lora_hub' ? {items:checkedLoraStack(payload.items,true),
      mode:payload.mode==='append'?'append':'replace',title:'LoRA 组合'} : {archive:payload.archive};
    delivered=true;
    sendToPanel('toolflow','ac-select',{type:'bridge.toolflow.style',...data});
  };
};
let panelRequest=0;
function sendToPanel(id,readyId,message){
  const version=++panelRequest;
  openPanelById(id);
  const frame=$('#panelFrame');
  const send=()=>{
    if(version!==panelRequest || window.agentBridgePanels?.current()!==id)return;
    frame.contentWindow.postMessage(message,location.origin);
  };
  if(frame.contentDocument?.readyState==='complete' && frame.contentDocument.getElementById(readyId))send();
  else frame.addEventListener('load',send,{once:true});
}
let galleryJump=0;
async function openImagePanel(file){
  const legacy=()=>openViewer('/api/image?path='+encodeURIComponent(file),file);
  if(!window.MediaShelf)return legacy();
  const jump=++galleryJump;
  switchPage('gal');
  const stamp=window.agentBridgePanels?.generation();
  try{
    const data=await api('/api/gallery/sources');
    const scope=data.items.find(x=>x.default)?.scope;
    if(!scope)throw new Error('未找到输出目录');
    const page=await api('/api/gallery/list?'+new URLSearchParams({scope,file,limit:1}));
    if(jump!==galleryJump || stamp!==window.agentBridgePanels?.generation())return;
    const item=page.items.find(row=>row.relative===file && row.scope===scope);
    if(!item)return toast('这张作品已移动或不存在');
    return window.MediaShelf.open(item);
  }catch(e){
    if(jump===galleryJump && stamp===window.agentBridgePanels?.generation())legacy();
  }
}
