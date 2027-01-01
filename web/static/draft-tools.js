// The editor owns one live draft. These controls reuse its snapshots and patch validation.
window.DraftTools=(()=>{
  'use strict';
  const fields=()=>state.detail?.fields || [];
  function group(field){
    const {key,type,section,sampler_index}=field;
    if(type==='loras') return 'LoRA · '+(field.label||key)+' ('+key+')';
    if(key===state.detail.prompt_slot || key==='negative' || key===state.detail.negative_slot) return '提示词';
    if(type==='image') return '参考图';
    if(sampler_index) return 'K'+sampler_index+' 采样';
    if(section) return section;
    if(['width','height','batch_size'].includes(key)) return '画幅与尺寸';
    if(type==='seed' || ['sampler','sampler_name','scheduler','steps','cfg','denoise'].includes(key)) return '采样';
    return '其他参数';
  }
  function locked(key){
    if(!draftLocks.length) return false;
    const field=fields().find(f=>f.key===key);
    return field && draftLocks.includes(group(field));
  }
  function checkLocks(patch){
    if(!draftLocks.length) return;
    const keys=[...Object.keys(patch.params||{}),...Object.keys(patch.loraDrafts||{})];
    const hit=keys.find(locked);
    if(hit) throw Error('「'+group(fields().find(f=>f.key===hit))+'」已锁定，请取消该组或在创作台解锁');
  }
  function guard(){
    const detail=state.detail, turn=selection, instance=$('#instanceSel')?.value;
    const revision=historyRevision, before=JSON.stringify(draft());
    return ()=>!state.loading && !state.sending && detail===state.detail && turn===selection &&
      revision===historyRevision && instance===$('#instanceSel')?.value && before===JSON.stringify(draft());
  }
  function chooser(title,description){
    const dialog=taskElement('dialog','draft-review');
    dialog.setAttribute('aria-label',title);
    const body=taskElement('div','draft-list'), bar=taskElement('div','row');
    const cancel=taskButton('取消','',()=>dialog.close());
    dialog.append(taskElement('h2','',title),taskElement('div','hint',description),body,bar);
    bar.append(cancel);
    document.body.append(dialog);
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    return {dialog,body,bar};
  }
  function checkbox(host,label,checked,disabled=false){
    const row=taskElement('label'), box=taskElement('input');
    box.type='checkbox';box.checked=checked;box.disabled=disabled;
    row.append(box,taskElement('span','',label));host.append(row);
    return box;
  }
  $('#draftLocks').onclick=event=>{
    event.stopPropagation();
    if(!state.detail || state.loading || state.sending) return toast('请先选好工作流');
    const current=guard(), variant=currentVariant(state.detail);
    const groups=new Set(fields().filter(f=>!f.hidden && fieldVisibleInVariant(f,variant)).map(group));
    const {dialog,body,bar}=chooser('回填锁','勾选后，回填时保留本组当前值。仍可手动编辑、撤销和恢复默认。');
    const choices=new Map();
    for(const name of new Set([...groups,...draftLocks])){
      choices.set(name,checkbox(body,name+(groups.has(name)?'':' · 其他模式'),draftLocks.includes(name)));
    }
    bar.append(taskButton('全部解锁','',()=>{for(const box of choices.values()) box.checked=false;}),
      taskButton('确定','primary',()=>{
        dialog.close();
        if(!current()) return toast('草稿已变化，请重新设置回填锁');
        restoreLocks([...choices.keys()].filter(name=>choices.get(name).checked));
        scheduleDraft();
      }));
    dialog.showModal();
  };

  // Store the first value in a native editing gesture, including select and number spinner input.
  const fieldValues=new WeakMap();
  const valueOf=el=>el.type==='checkbox'?el.checked:el.value;
  const isField=el=>el.matches?.('#positive,#negative,#copies,#seedPlan,#params [data-k],#promptParts [data-k]');
  function remember({target}){
    if(isField(target)) fieldValues.set(target,valueOf(target));
  }
  function entered({target}){
    if(!state.detail || target===editControl) return;
    // Capture before the row's handler writes the slider/number value into the LoRA stack.
    if(target.closest?.('#loraMini .lm-weights')) return saveUndo(undefined,target);
    if(!isField(target)) return;
    const previous=fieldValues.get(target);
    if(previous===undefined || previous===valueOf(target)) return;
    const before=draft();
    if(target.dataset.k){
      const pair=before.fields.find(([key])=>key===target.dataset.k);
      if(!pair) return;
      pair[1]=previous;
    }else before[target.id]=previous;
    saveUndo(before,target);
  }
  for(const selector of ['#tab-gen','#genbar']){
    const host=$(selector);
    host.addEventListener('focusin',remember);
    host.addEventListener('pointerdown',remember);
    host.addEventListener('beforeinput',remember);
    host.addEventListener('input',entered,true);
    host.addEventListener('change',event=>{remember(event); editControl=null;});
    host.addEventListener('focusout',({target})=>{fieldValues.delete(target);editControl=null;});
  }

  function previewRows(patch){
    const variant=currentVariant(state.detail), slots=new Map(fields().map(f=>[f.key,f]));
    const controls=new Map(draftFields().map(el=>[el.dataset.k,el]));
    controls.set(state.detail.prompt_slot,$('#positive'));
    controls.set('negative',$('#negative'));
    const rows=[];
    for(const kind of ['params','loraDrafts']){
      for(const [key,value] of Object.entries(patch[kind]||{})){
        const field=slots.get(key), el=controls.get(key), lora=kind==='loraDrafts';
        let reason='';
        if(!field || field.hidden || !fieldVisibleInVariant(field,variant)) reason='当前模式不可用';
        else if(locked(key)) reason='已锁定';
        else if(lora){
          if(!Object.hasOwn(state.loraDrafts||{},key)) reason='缺少 LoRA 组';
        }else if(!el || el.disabled || el.hidden) reason='不可编辑';
        else if(el.dataset.fixed==='1') reason='种子已固定';
        else if(key===state.detail.variant_field && String(value)!==variant) reason='请先手动切换模式';
        else if(el.options && ![...el.options].some(o=>!o.dataset?.missing && o.value===String(value))) reason='选项不可用';
        else if(!['number','boolean','string'].includes(typeof value)) reason='格式无效';
        else if(el.type==='number' && value!=='' && !Number.isFinite(Number(value))) reason='数值无效';
        else if(typeof value==='number' && Number.isInteger(value) && !Number.isSafeInteger(value)) reason='精度不足';
        const old=lora?state.loraDrafts?.[key]:el && valueOf(el);
        const display=data=>{
          if(!lora || !data) return String(data??'')||'（空）';
          const {stack=[],...meta}=data;
          const values=stack.map(item=>[item.active?'启用':'停用',item.name,item.strength,'/',item.clipStrength,item.version].join(' '));
          const caption=[meta.active===false?'本组停用':'本组启用',meta.stage,meta.version].filter(Boolean).join(' · ');
          return [caption,...values].join('\n');
        };
        const label=field?.label||key;
        rows.push({key,kind,label,reason,group:field?group(field):'未匹配',before:display(old),after:display(value)});
      }
    }
    return rows;
  }
  function partialPatch(rows,patch){
    const changes={};
    for(const kind of ['params','loraDrafts']){
      const entries=rows.filter(r=>r.kind===kind).map(r=>[r.key,patch[kind][r.key]]);
      if(entries.length) changes[kind]=Object.fromEntries(entries);
    }
    if(Object.hasOwn(changes.params||{},state.detail.prompt_slot)){
      for(const key of ['draw','wardrobe','character','creativePage']){
        if(Object.hasOwn(patch,key)) changes[key]=patch[key];
      }
    }
    // Preserve attribution of untouched slots and import only the selected historic fields.
    if(patch.applied){
      const links=structuredClone(draftLinks);
      window.WorkReferences.bind(links,changes,null,state.detail.prompt_slot);
      const selected=(values,kind)=>Object.fromEntries(Object.entries(values||{}).filter(([key])=>Object.hasOwn(changes[kind]||{},key)));
      const applied=links.applied||[];
      for(const row of patch.applied){
        const fields=selected(row.fields,'params'), groups=selected(row.groups,'loraDrafts');
        if(Object.keys(fields).length || Object.keys(groups).length) applied.push({...row,fields,groups});
      }
      changes.applied=applied;
    }
    return changes;
  }
  async function review(title,patch,warnings=[]){
    const current=guard(), rows=previewRows(patch);
    if(!rows.length) throw Error('与当前工作流没有匹配字段');
    const history=Object.hasOwn(patch,'draw');
    const hint=history?'全选会一并恢复作品来源。只选部分时，其他参数沿用当前草稿。':'只修改勾选的草稿参数，可撤销。';
    const {dialog,body,bar}=chooser(title,[...warnings,hint].join('\n'));
    const groups=new Map();
    const submit=taskButton('应用所选','primary',()=>dialog.close('apply'));
    const picked=()=>rows.filter(row=>row.box.checked && !row.box.disabled);
    function refresh(){
      const count=picked().length;
      submit.disabled=!count;
      submit.textContent=history && count===rows.length?'完整恢复':'应用所选 · '+count;
      for(const {toggle,choices} of groups.values()){
        const checked=choices.filter(box=>box.checked).length;
        toggle.checked=checked>0 && checked===choices.length;
        toggle.indeterminate=checked>0 && checked<choices.length;
        toggle.disabled=!choices.length;
      }
    }
    for(const row of rows){
      if(!groups.has(row.group)){
        const host=taskElement('section'), choices=[];
        const toggle=checkbox(host,row.group,true);
        toggle.onchange=()=>{for(const box of choices) box.checked=toggle.checked;refresh();};
        groups.set(row.group,{host,toggle,choices});body.append(host);
      }
      const {host,choices}=groups.get(row.group);
      const label=row.label+(row.reason?' · '+row.reason:'');
      const box=row.box=checkbox(host,label,!row.reason,!!row.reason);
      if(!row.reason) choices.push(box);
      box.onchange=refresh;
      const values=taskElement('div','draft-values');
      values.append(taskElement('span','',row.before===row.after?'当前相同':row.before),taskElement('span','',row.after));
      host.append(values);
    }
    const all=checked=>{for(const row of rows) row.box.checked=checked && !row.box.disabled;refresh();};
    bar.append(taskButton('全选','',()=>all(true)),taskButton('全不选','',()=>all(false)),submit);
    refresh();
    await new Promise(resolve=>{dialog.onclose=resolve;dialog.showModal();});
    if(dialog.returnValue!=='apply') return;
    if(!current()) throw Error('草稿或实例已变化，请重新预览');
    const selected=picked();
    return selected.length===rows.length?patch:partialPatch(selected,patch);
  }
  async function fill(title,params,source){
    const admin=window.agentBridgePanels?.localAdmin?.();
    const selected=await review(title,{params});
    if(!selected) return;
    const api=window.MimiDraft;
    if(admin!==window.agentBridgePanels?.localAdmin?.()) throw Error('工作台权限已变化，请重新预览');
    if(admin){
      const current=guard();
      const preview=api.snapshot();
      await api.verifyPreview(preview);
      if(!current()) throw Error('草稿或实例已变化，请重新预览');
      api.apply(selected,preview,source);
    }else{
      // Non-admin panels can edit their own visible controls but have no local draft service.
      checkLocks(selected);
      const controls=new Map(draftFields().map(el=>[el.dataset.k,el]));
      controls.set(state.detail.prompt_slot,$('#positive'));controls.set('negative',$('#negative'));
      saveUndo();
      for(const [key,value] of Object.entries(selected.params)){
        setField(controls.get(key),value);
        if(key===(state.detail.negative_slot||'negative')) setEmptyNegative();
      }
      window.WorkReferences?.bind(draftLinks,selected,source,state.detail.prompt_slot);
      window.StudioEdits?.render();
    }
    $('#validation').hidden=true;
    switchPage('gen');toast('已填入所选参数 · 可撤销');
  }
  async function chooseStage(stages){
    const current=guard();
    const {dialog,body}=chooser('选择采样侧','旧图只记录了一套采样参数。选择填入哪一侧，再核对差异。');
    let selected;
    for(const stage of stages){
      body.append(taskButton(stage,'',()=>{selected=stage;dialog.close();}));
    }
    body.append(taskButton('跳过采样参数','',()=>{selected=null;dialog.close();}));
    await new Promise(resolve=>{dialog.onclose=resolve;dialog.showModal();});
    if(!current()) throw Error('草稿或实例已变化，请重新预览');
    return selected;
  }
  async function fromImage(data,params){
    try{
      const settings=data.settings||{};
      // An exact stage key wins. Never broadcast a single generic seed to multiple stages.
      const variant=currentVariant(state.detail);
      const visible=fields().filter(f=>!f.hidden && fieldVisibleInVariant(f,variant));
      const sampling=['steps','seed','sampler_name','scheduler','cfg','denoise'];
      const generic=f=>f.type==='seed'?'seed':f.input;
      const has=key=>Object.hasOwn(settings,key) && settings[key]!=null && settings[key]!=='';
      const candidates=visible.filter(f=>sampling.includes(generic(f)) && has(generic(f)));
      const stages=new Set(candidates.map(group));
      let stage;
      if(stages.size>1){
        stage=await chooseStage(stages);
        if(stage===undefined) return;
        for(const field of candidates) delete params[field.key];
      }
      for(const field of visible){
        const key=generic(field);
        if(!sampling.includes(key)) continue;
        if(field.key!==key && has(field.key) && !(field.key==='sampler' && has('sampler_name'))) params[field.key]=settings[field.key];
        else if(has(key) && (stage===undefined || group(field)===stage)){
          const targets=candidates.filter(f=>generic(f)===key && group(f)===group(field));
          if(targets.length===1) params[field.key]=settings[key];
        }
      }
      await fill('从图库填入',params,{image:data.resource,recipe:data.recipe});
    }catch(error){toast(error.message);}
  }
  $('#promptPresetReview').onclick=async event=>{
    event.stopPropagation();
    const name=$('#promptPresetSel').value;
    if(!name || !state.detail || state.loading || state.sending) return toast('先选择工作流和预设');
    const current=guard();
    try{
      const {preset}=await api('/api/presets?type=prompt&name='+encodeURIComponent(name));
      if(!current() || name!==$('#promptPresetSel').value) throw Error('草稿或预设已变化，请重新预览');
      if(preset.workflow && preset.workflow!==state.wf) throw Error('请先切换至对应工作流');
      const params={...preset.params};
      if(state.detail.prompt_slot && typeof preset.positive==='string') params[state.detail.prompt_slot]=preset.positive;
      if(typeof preset.negative==='string' && !$('#negative').hidden) params.negative=preset.negative;
      await fill('填入预设 · '+name,params);
    }catch(error){toast(error.message);}
  };
  return Object.freeze({checkLocks,locked,guard,review,fromImage,hasLocks:()=>draftLocks.length>0});
})();
