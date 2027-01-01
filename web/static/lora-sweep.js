// One open experiment, plus the most recent receipt while this page stays loaded.
(()=>{
  'use strict';
  const ui=id=>document.getElementById('sweep'+id);
  const dialog=ui('Dialog');
  const post=(path,data)=>api('/api/'+path,{method:'POST',body:JSON.stringify(data)});
  let baseline=null;
  const call=body=>api('/api/studio/sweep',{method:'POST',body:JSON.stringify(body),timeout:180000});
  const labels={pending:'未提交',sending:'发送中',queued:'已排队',running:'生成中',done:'已完成',
    error:'生成失败',cancelled:'已取消',unknown:'待核对'};
  let preview=null, recent=null, viewing=null, revision=0, busy=false, timer;
  function status(message='',bad=false){
    ui('Status').textContent=message;
    ui('Status').classList.toggle('bad',bad);
  }
  const titles={strength:'模型权重',scan:'模型权重扫描',linked:'MODEL + CLIP 联动',off:'逐项关闭',
    file:'LoRA 文件',combo:'LoRA 组合',model:'底模',prompt:'正向提示词',negative:'反向提示词',
    steps:'步数',cfg:'CFG',denoise:'降噪强度',sampler_name:'采样器',scheduler:'调度器',
    start_at_step:'起始步',end_at_step:'结束步'};
  const defaults={strength:'0.4, 0.6, 0.8',scan:'0.4, 0.6, 0.8',linked:'0.4, 0.6, 0.8',
    steps:'16, 24, 32',cfg:'4, 6, 8',denoise:'0.5, 0.75, 1',start_at_step:'0, 4, 8',end_at_step:'12, 16, 20'};
  const isLora=kind=>['strength','scan','linked','off','file','combo'].includes(kind);
  const isPrompt=kind=>kind==='prompt'||kind==='negative';
  const short=text=>String(text).replace(/\s+/g,' ').slice(0,110);
  let preset={}, models;
  function choices(select,entries){
    select.replaceChildren();
    for(const [value,label] of entries)select.add(new Option(label,value));
  }
  function sourceStack(field){
    const key=field.key;
    const params=baseline?.plan.params||preset.params;
    if(params)return params[key]??parseLoraDefault(field);
    return key===state.loraActiveKey?state.loraStack:state.loraDrafts?.[key]?.stack;
  }
  function slots(kind){
    const detail=state.detail, variant=currentVariant(detail);
    if(isLora(kind)){
      const groups=visibleLoraFields(detail).filter(f=>!baseline||f.key===baseline.plan.key);
      return groups.flatMap(field=>{
        const key=field.key;
        const stack=sourceStack(field);
        const prefix=groups.length>1?(field.label||key)+' · ':'';
        const rows=(stack||[]).map((row,index)=>({key,index,node:field.node,
          label:prefix+(index+1)+' · '+row.name,active:row.active!==false})).filter(row=>row.active);
        if(['off','combo'].includes(kind)&&rows.length)return [{...rows[0],label:field.label||key,rows}];
        return rows;
      });
    }
    return (detail.fields||[]).filter(f=>!f.hidden&&!f.virtual&&fieldVisibleInVariant(f,variant)).map(f=>{
      const target=f.targets?.[variant];
      return {...f,node:target?.node||f.node,input:target?.input||f.input};
    }).filter(f=>{
      if(isPrompt(kind)){
        const negative=f.key===detail.negative_slot||/^negative(?:_|$)/.test(f.key);
        return ['textarea','text','string'].includes(f.type)&&negative===(kind==='negative')&&
          (negative||f.key===detail.prompt_slot||f.key===preset.positiveSlot||f.section==='提示词'||/^(positive|prompt)(?:_|$)/.test(f.key));
      }
      return f.input===kind;
    });
  }
  function readAxis(editor,params){
    const kind=editor.mode.value, field=editor.fields[editor.entry.value];
    if(!field)throw Error('请明确选择 '+titles[kind]+' 的工作流槽位');
    const key=field.key, raw=editor.weights.value.trim();
    const axis={kind,key,values:[]};
    if(isLora(kind)){
      const group=visibleLoraFields(state.detail).find(f=>f.key===key);
      const target=key===state.loraActiveKey?state.loraTarget:state.loraDrafts?.[key]?.target;
      if(!group||(!baseline&&target!==loraTarget(group,currentVariant(state.detail))))
        throw Error('当前 LoRA 组已变化，请重新打开对照');
      params[key]=checkedLoraStack(params[key]??sourceStack(group));
      axis.index=field.index;
      if(!params[key][field.index]?.active)throw Error('请选择已启用的 LoRA');
    }
    if(kind==='off')return axis;
    if(Object.hasOwn(defaults,kind)){
      const parts=raw.split(/[\s,，、]+/);
      if(parts.some(x=>!/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(x)))throw Error('请输入有限数值，以逗号或空格分隔');
      axis.values=parts.map(Number);
      if(isLora(kind))axis.values.sort((a,b)=>a-b);
    }else{
      const separator=isPrompt(kind)&&raw.includes('\n\n')?/\r?\n\s*\r?\n/:/\r?\n/;
      axis.values=raw.split(separator).map(v=>v.trim()).filter(Boolean);
      if(kind==='combo')axis.values=axis.values.map(line=>{
        if(line==='0')return [];
        if(!/^\d+(?:\s*\+\s*\d+)*$/.test(line))throw Error('每行一个组合，如 1 + 3');
        return line.split('+').map(n=>Number(n)-1);
      });
    }
    const values=axis.values;
    if(values.length<2||values.length>8||(!['scan','linked'].includes(kind)&&new Set(values).size!==values.length))
      throw Error(titles[kind]+' 需要 2 至 8 个不同候选');
    return axis;
  }
  function editor(suffix){
    const get=id=>ui(id+suffix);
    const mode=get('Mode'),entry=get('Entry'),weights=get('Weights'),pick=get('Pick'),search=get('Search');
    const list=get('Choices'), add=get('Add'), hint=get('Hint');
    const control={mode,entry,weights,fields:[]};
    const entries=Object.entries(titles).map(([key,label])=>[key,isLora(key)&&!label.includes('LoRA')?'LoRA · '+label:label]);
    if(suffix)entries.unshift(['','关闭 · 仅比较 X 轴']);
    choices(mode,entries);
    let generation=0, delayed;
    function options(values){
      choices(list,values.map(v=>[v,v]));
      add.disabled=!values.length;
      if(!values.length)list.add(new Option('暂无候选，可手动输入',''));
    }
    async function searchFiles(){
      const request=++generation;
      try{
        const result=await api('/api/lora-list?limit=40&offset=0&grep='+encodeURIComponent(search.value.trim()));
        if(request===generation)options(result.items.map(loraSearchName));
      }catch(e){if(request===generation)status(e.message,true);}
    }
    search.oninput=()=>{clearTimeout(delayed);delayed=setTimeout(searchFiles,300);};
    add.onclick=()=>{
      const value=list.value;
      if(!value||weights.value.split('\n').includes(value))return;
      weights.value=[weights.value.trim(),value].filter(Boolean).join('\n');reset();
    };
    function targetChanged(){
      reset();
      const kind=mode.value, field=control.fields[entry.value];
      hint.textContent='';pick.hidden=true;
      if(!kind)return;
      if(!field){
        hint.textContent=control.fields.length?'请明确选择目标槽位':isLora(kind)?'请先在创作台选择 LoRA 组并启用模型。':'当前模式没有可用映射，请核对字段。';
        return;
      }
      if(field.rows){
        hint.textContent=field.rows.map(r=>r.label).join('\n')+'\n'+(kind==='off'?'每次将一项的权重归零。':'未选项权重归零。0 表示全部关闭。');
      }else if(['scan','linked'].includes(kind))hint.textContent='自动跳过重复档位和原权重。';
      const canPick=['model','file','sampler_name','scheduler'].includes(kind);
      pick.hidden=!canPick;
      if(!canPick)return;
      search.hidden=kind!=='file';
      if(kind==='file'){search.value='';options([]);searchFiles();}
      else options(field.options||[...(fieldFor(field.key)?.options||[])].map(o=>o.value));
    }
    async function configure(initial={}){
      reset();clearTimeout(delayed);
      const kind=mode.value, request=++generation;
      get('Candidates').hidden=!kind||kind==='off';
      get('Target').hidden=!kind;
      get('Label').textContent=kind==='combo'?'每行一个组合，如 1 + 3':Object.hasOwn(defaults,kind)?'候选值 · 逗号分隔':
        isPrompt(kind)?'每行一个候选，多行文本用空行分隔':'每行一个候选';
      const separator=Object.hasOwn(defaults,kind)?', ':isPrompt(kind)?'\n\n':'\n';
      weights.value=initial.values?.join(separator)??defaults[kind]??'';
      const params=baseline?.plan.params||preset.params;
      const seeded=preset.positive??(params?params[state.detail.prompt_slot]:$('#positive').value);
      if(kind==='prompt'&&!weights.value&&seeded)weights.value=seeded;
      hint.textContent='';entry.replaceChildren();pick.hidden=true;control.fields=[];
      if(!kind)return;
      let fields;
      if(kind==='model'){
        hint.textContent='正在核对 Checkpoint 和 UNet…';
        try{
          models??=post('studio/components',{workflow:state.wf,variant:currentVariant(state.detail)});
          const result=await models;
          if(request!==generation)return;
          fields=result.items.filter(f=>['ckpt_name','unet_name'].includes(f.input));
        }catch(e){if(request===generation){models=null;hint.textContent=e.message;}return;}
      }else fields=slots(kind);
      control.fields=fields;
      const multi=fields.length>1&&(!isLora(kind)||fields.some(f=>f.key!==fields[0].key));
      if(multi)entry.add(new Option('请选择目标节点',''));
      fields.forEach((field,i)=>{
        const label=isLora(kind)?field.label:(field.loader||field.label||field.key)+' · #'+field.node+'.'+field.input;
        entry.add(new Option(label,String(i)));
      });
      const selected=fields.findIndex(f=>(initial.index===undefined||f.index===initial.index)&&
        (initial.slot==null||f.key===initial.slot||String(f.node)===String(initial.slot))&&
        (initial.slot!=null||initial.index!==undefined||!multi));
      if(selected>=0)entry.value=String(selected);
      else entry.value='';
      targetChanged();
    }
    mode.onchange=()=>configure();entry.onchange=targetChanged;weights.oninput=reset;
    control.configure=configure;
    control.cancel=()=>{generation++;clearTimeout(delayed);};
    return control;
  }
  const x=editor(''),y=editor('Y');
  function capture(){
    if(!state.detail||state.loading||preset.workflow!==state.wf||currentVariant(state.detail)!==preset.variant)
      throw Error('工作流或模式已变化，请重新打开实验');
    const slot=state.detail.prompt_slot, prompts=mappedPrompts(preset);
    const params={...(baseline?.plan.params||preset.params||collectParams(true)),...prompts};
    const axes=[readAxis(x,params)];
    if(y.mode.value)axes.push(readAxis(y,params));
    if(slot&&!params[slot]?.trim()&&!params.__studio_words?.length&&!axes.some(a=>a.key===slot))throw Error('请先填写画面描述');
    return {plan:{workflow:state.wf,params,axes},prompts};
  }
  function matches(item){
    return !state.loading&&item.selection===selection&&item.instance===$('#instanceSel')?.value&&
      item.workflow===state.wf&&item.draft===draftState(item);
  }
  function setBusy(value){
    busy=value;
    for(const id of ['Preview','Submit','Axis','AxisY','New','Refresh','StartOver'])ui(id).disabled=value;
  }
  function clearSheet(){
    ui('Export').hidden=true;
    ui('Canvas').width=0;
  }
  function reset(){
    analysisRun=null;
    ui('Review').hidden=true;
    ui('Base').textContent=baseline?.caption||[preset.params&&Object.keys(preset.params).length?'基准 · 已带入测试中心参数':'',
      typeof preset.positive==='string'&&'正向 · '+(preset.positive||'空'),
      typeof preset.negative==='string'&&'反向 · '+(preset.negative||'空')].filter(Boolean).join('\n');
    ui('Axis').hidden=ui('AxisY').hidden=ui('Preview').hidden=false;
    ui('StartOver').hidden=true;
    ui('Design').hidden=!Object.hasOwn(defaults,x.mode.value);
    revision++;preview=null;viewing=null;clearTimeout(timer);
    ui('Summary').hidden=ui('Submit').hidden=ui('Actions').hidden=true;
    ui('Form').hidden=false;
    ui('Rows').replaceChildren();clearSheet();status();
  }
  async function fromGallery(item,active){
    if(busy||state.sending||dialog.open)throw Error('请先结束当前操作');
    const {scope,relative,version,target}=item;
    const workflow=state.wf, generation=selection;
    if(!workflow||state.loading)throw Error('请先在创作台选择匹配的工作流');
    const view=await post('gallery/reroll/prepare',{source:{scope,relative,version},workflow});
    if(!active()||selection!==generation||dialog.open||state.sending)return;
    if(view.blocked)throw Error(view.blocked);
    const fields=visibleLoraFields(state.detail);
    const mapped=view.fields.filter(f=>f.type==='lora_stack');
    if(mapped.length>1)throw Error('原图包含多个 LoRA 组，请在创作台选择目标组发起对照');
    const key=mapped[0]?.key || (fields.length===1&&fields[0].key);
    const original=view.original;
    const stack=original[key]||view.unmapped.loras;
    if(!key||!fields.some(f=>f.key===key)||!stack?.length||view.defaults.length||
      !view.fields.some(f=>f.type==='seed'&&original[f.key]!=null))
      throw Error('缺少原始参数或无法唯一定位 LoRA 组，请先核对工作流与原图');
    const rows=checkedLoraStack(stack.map(x=>({...x,active:true})));
    if(item.members){
      const ordered=names=>JSON.stringify(names.map(name=>name.replaceAll(String.fromCharCode(92),'/')).sort());
      if(ordered(item.members)!==ordered(rows.map(x=>x.name)))
        throw Error('原图的模型相对路径与组合不符，请核对同名文件');
    }
    const index=target?rows.findIndex(x=>x.name.replaceAll('\\','/')===target):0;
    if(index<0)throw Error('原图没有完整匹配的模型相对名，请核对同名文件');
    const unused=Object.keys(view.unmapped).filter(k=>k!=='loras');
    const caption=['基准 · '+relative, ...view.warnings,
      unused.length?'未映射 · '+unused.join('、'):''].filter(Boolean).join('\n');
    if((unused.length||view.mode==='mapped')&&!confirm(caption+'\n使用已映射参数和当前工作流的其余设置？'))return;
    const url='/api/gallery/file?'+new URLSearchParams({scope,relative,version});
    await start({}, {plan:{workflow,key,params:{...original,[key]:rows}},index,caption,url});
  }
  async function start(options={}, source=null){
    if(busy||state.sending)return;
    const workflow=options.workflow||state.wf;
    if(workflow&&workflow!==state.wf&&!state.loading)await selectWf(workflow);
    const variant=currentVariant(state.detail);
    if(!workflow||!state.detail||state.loading||state.wf!==workflow)
      return toast('请先在创作台选择工作流 '+(workflow||''));
    const params={...options.params};
    const requested=params[state.detail.variant_field];
    if(requested!=null&&String(requested)!==variant)return toast('请先在创作台切换到对应模式 '+requested);
    for(const field of visibleLoraFields(state.detail)){
      const rows=params[field.key];
      if(Array.isArray(rows))params[field.key]=rows.map(row=>({name:row.name,active:row.active!==false,
        strength:Number(row.strength??1),clipStrength:Number(row.clipStrength??row.strength??1)}));
    }
    baseline=source;models=null;
    preset={...options,params:options.params&&params,workflow,variant,group:state.loraActiveKey};
    x.mode.value=source?'scan':options.axis==='disable'?'off':options.axis||'strength';
    y.mode.value='';
    reset();
    if(!dialog.open)dialog.showModal();
    await Promise.all([x.configure(source||options),y.configure()]);
  }
  function label(axis,value){
    if(axis.kind==='off')return '关闭 L'+(value+1);
    if(axis.kind==='combo')return value.length?'组合 '+value.map(i=>i+1).join('+'):'全部关闭';
    const title=axis.kind==='model'?(axis.input==='ckpt_name'?'Checkpoint':'UNet'):titles[axis.kind];
    return title+' '+short(value);
  }
  function pointLabel(item,index,privateText=false){
    const [horizontal,vertical]=item.summary.axes;
    const cols=horizontal.values.length;
    function describe(axis,i){
      const value=axis.values[i];
      if(isPrompt(axis.kind))return titles[axis.kind]+' '+(i+1)+(privateText?'':' · '+short(value));
      const name=vertical?.kind===horizontal.kind?'#'+axis.node+' ':'';
      return name+label(axis,value);
    }
    const first=describe(horizontal,index%cols);
    return vertical?first+' · '+describe(vertical,Math.floor(index/cols)):first;
  }
  function summary(item){
    const s=item.summary;
    ui('Summary').hidden=false;
    if(item.archive){ui('Summary').textContent='实测档案 · '+s.instance;return;}
    const lines=[s.workflow+' · '+s.instance+' · '+s.cells.length+' 个任务'];
    s.axes.forEach((axis,i)=>{
      const target=axis.name?axis.name+' · 原 MODEL '+axis.original+' / CLIP '+(axis.originalClip??'未连接'):
        axis.input+' · 原值 '+axis.original;
      const stack=item.plan.params[axis.key];
      const rows=['off','combo'].includes(axis.kind)?stack.map((r,j)=>r.active?'L'+(j+1)+' '+r.name:'').filter(Boolean):[];
      const values=axis.values.map(value=>isPrompt(axis.kind)?value:label(axis,value));
      lines.push((i?'Y':'X')+' · '+titles[axis.kind]+' · #'+axis.node+' '+target,
        ...rows,values.join(isPrompt(axis.kind)?'\n—\n':' / '));
    });
    lines.push('固定种子　'+s.seeds.map(x=>'#'+x.node+' = '+x.value).join('　'));
    if(s.images.length)lines.push('图片　'+s.images.map(x=>'#'+x.node+' '+x.ref).join('　'));
    ui('Summary').textContent=lines.join('\n');
    const details=document.createElement('details'), title=document.createElement('summary'), raw=document.createElement('pre');
    title.textContent='基准参数';raw.textContent=JSON.stringify(item.plan.params,null,2);
    details.append(title,raw);ui('Summary').append(details);
  }
  function draftState(item){
    // 图库与档案自带基准参数，当前草稿只用于防止回填覆盖后续编辑。
    return JSON.stringify(item.complete?draft():[collectParams(true),state.loraActiveKey,state.loraStack]);
  }
  async function inspect(replay=null){
    if(busy||state.sending)return;
    reset();
    const rev=revision;
    try{
      const {plan,prompts}=replay||capture();
      if(replay){
        ui('Axis').hidden=ui('AxisY').hidden=ui('Preview').hidden=ui('Design').hidden=true;
        ui('StartOver').hidden=false;
        ui('Base').textContent='档案复现 · 核对整批参数与最终工作流';
      }
      if(state.wf!==plan.workflow)throw Error('请先在创作台选择工作流 '+plan.workflow);
      const complete=!!(baseline||replay||preset.params);
      const item={plan,prompts,complete,selection,baseline,preset,replay,workflow:state.wf,instance:$('#instanceSel')?.value};
      item.draft=draftState(item);
      setBusy(true);status('正在逐项核对最终工作流…');
      item.summary=await call({action:'preview',plan});
      if(rev!==revision||!dialog.open)return;
      if(!matches(item)||item.summary.instance!==item.instance)throw Error('草稿或实例已变化，请重新预览');
      if(!Array.isArray(item.summary.cells))throw Error('请同步更新 Bridge Studio 主程序和实验面板');
      const hashes=item.summary.cells.map(c=>c.hash);
      if(replay&&JSON.stringify(replay.hashes)!==JSON.stringify(hashes))throw Error('工作流或最终参数已变，无法复现原实验');
      item.hashes=hashes;
      preview=item;summary(item);
      status('已核对实验变量。提交前会检查整批节点、模型与输入。');
      ui('Submit').hidden=false;
      ui('Submit').textContent='整批预检并提交 '+hashes.length+' 个任务';
    }catch(e){if(rev===revision)status(e.message,true);}
    finally{setBusy(false);}
  }
  function apply(item,index){
    let previous;
    try{
      if(state.sending||!matches(item))throw Error('创作台已变化，请手动填写选定的参数');
      const cell=item.summary.cells[index];
      const values={...(item.complete?item.plan.params:item.prompts),...cell.changes};
      const slot=state.detail.prompt_slot;
      const merged=cell.mergedPrompt??item.summary.mergedPrompt;
      if(slot&&merged!=null&&(item.complete||item.plan.axes.some(a=>a.kind==='file')))values[slot]=merged;
      if(item.complete && window.DraftTools?.hasLocks()) throw Error('整套回填会重置草稿，请先在创作台解除回填锁');
      window.DraftTools?.checkLocks({params:values});
      // 档案、图库和批次未指定的参数沿用工作流默认，不叠加当前草稿。
      if(item.complete){
        if(values.__studio_words&&merged==null)throw Error('无法还原触发词，请更新主程序后重试');
        previous=draft();
        resetDesk();
        const variant=state.detail.variant_field;
        if(variant&&values[variant]!=null){
          setField(fieldFor(variant),values[variant]);
          applyVariantVisibility(state.detail);
        }
      }
      const updates=[];
      for(const [key,value] of Object.entries(values)){
        if(key==='__studio_words')continue;
        if(key.startsWith('studio_component_')){updates.push(()=>{state.componentChanges[key]=value;});continue;}
        if(visibleLoraFields(state.detail).some(f=>f.key===key)){
          const active=key===state.loraActiveKey, draft=state.loraDrafts?.[key];
          const current=active?state.loraStack:draft?.stack;
          if(!current)throw Error('请先核对 LoRA 组 '+key);
          const stack=checkedLoraStack(value).map((row,i)=>{
            const before=current[i];
            if(before?.trigger&&before.name===row.name)row.trigger=before.trigger;
            else if(state.autoTriggers)window.StudioEdits.seed(row,[],false);
            return row;
          });
          updates.push(()=>{
            if(active){state.loraStack=stack;state.loraDirty=true;}
            else{draft.stack=stack;draft.dirty=true;}
          });
          continue;
        }
        const field=key===slot?$('#positive'):key==='negative'?$('#negative'):fieldFor(key);
        if(!field||field.hidden||field.closest?.('[data-fkey][hidden]')||field.options&&![...field.options].some(o=>o.value===String(value)))
          throw Error('当前工作流无法回填 '+key+'，请检查模式与选项');
        updates.push(()=>setField(field,value));
      }
      const negative=state.detail.negative_slot||'negative';
      if(Object.hasOwn(values,negative))updates.push(()=>setEmptyNegative(values[negative]===''?negative:undefined));
      saveUndo(previous);
      for(const update of updates)update();
      renderLoraEditor();keepDraft();
      previous=null;
      dialog.close();switchPage('gen');toast('已填入选定参数 · 可撤回');
    }catch(e){
      if(previous)applyDraft(previous);
      status(e.message,true);
    }
  }
  const effects=['更喜欢','线条清晰','色彩鲜明','柔和','细节丢失','出现伪影'];
  function snapshot(item,row){
    const p=item.plan, changes=item.summary.cells[row.index].changes;
    const groups=new Set(p.axes.filter(a=>isLora(a.kind)).map(a=>a.key));
    const [group=item.preset.group]=groups;
    const stack=groups.size>1?[]:changes[group]||p.params[group]||[];
    const recipe=stack.filter(x=>x.active).map(({name,strength,clipStrength})=>({name:name.replaceAll('\\','/'),strength,clipStrength}));
    return {recipe,job:row.prompt_id,label:pointLabel(item,row.index,true),workflow:p.workflow,star:false,
      seed:item.summary.seeds.map(s=>s.value).join(' / '),effects:[],scene:'',summary:''};
  }
  function saved(item,row){
    return {row:row.index,plan:item.plan,hashes:item.hashes};
  }
  function annotate(item,row,card){
    const record=row.record??=snapshot(item,row);
    const scene=document.createElement('input'), tags=document.createElement('div');
    scene.type='text';scene.placeholder='场景，如人像';scene.maxLength=128;scene.value=record.scene;
    scene.oninput=()=>{record.scene=scene.value.trim();};
    tags.className='sweepLine';
    for(const tag of ['★ 代表作',...effects]){
      const label=document.createElement('label'), box=document.createElement('input');
      box.type='checkbox';box.checked=tag.startsWith('★')?record.star:record.effects.includes(tag);
      box.onchange=()=>{
        if(tag.startsWith('★'))record.star=box.checked;
        else record.effects=box.checked?[...record.effects,tag]:record.effects.filter(x=>x!==tag);
      };
      label.append(box,tag);tags.append(label);
    }
    const save=document.createElement('button');save.textContent='存入实测档案';
    const restore=document.createElement('input'), option=document.createElement('label');
    restore.type='checkbox';restore.checked=!!(row.includePlan??record.experiment);
    restore.onchange=()=>{row.includePlan=restore.checked;};
    option.append(restore,'含整批参数及提示词，用于复现');
    save.onclick=async()=>{
      if(row.saving)return;
      row.saving=save.disabled=true;
      try{
        if(!item.archive){
          if(restore.checked)record.experiment=saved(item,row);
          else delete record.experiment;
        }
        const result=await post('lora_hub/record',{instance:item.summary.instance,revision:row.version||0,record});
        row.version=result.revision;
        if(viewing===item)status('已保存 '+row.label+' · 可在 LoRA 中心的实测档案检索');
      }catch(e){if(viewing===item)status(e.message,true);}
      finally{row.saving=save.disabled=false;}
    };
    card.append(scene,tags);
    if(!item.archive)card.append(option);
    if(item.archive&&record.experiment){
      const replay=document.createElement('button');replay.textContent='复现整批 · 先预览';
      replay.onclick=()=>{
        if(record.workflow!==state.wf||item.summary.instance!==$('#instanceSel')?.value)
          return status('请先选择原实例和工作流 '+record.workflow,true);
        baseline=null;preset={};
        inspect(record.experiment);
      };
      card.append(replay);
    }
    card.append(save);
  }
  function review(rows,instance){
    if(busy||dialog.open||!Array.isArray(rows)||!rows.length||rows.length>20)return;
    const receipt={rows:rows.map(({record,revision})=>({record,version:revision,label:record.label,
      prompt_id:record.job,status:'queued'}))};
    const item={archive:true,receipt,summary:{instance}};
    reset();dialog.showModal();showReceipt(item);refresh(item,true);
  }
  window.LoRASweep={fromGallery,review,open:options=>start(options),
    archive:()=>sendToPanel('lora_hub','recordQuery',{type:'bridge.lora.archive'})};
  function comments(item){
    return item.receipt.rows.map((row,i)=>{
      const tags=effects.filter(tag=>row.record?.effects.includes(tag));
      return tags.length?'样本 '+(i+1)+' · '+tags.join('、'):'';
    }).filter(Boolean).join('\n');
  }
  let analysisRun;
  async function prepareAI(kind){
    const item=viewing, excerpt=item?comments(item):'';
    const axis=item?.plan?.axes[0]?.kind||x.mode.value;
    if(kind==='review'&&!excerpt)return status('请先勾选至少一项效果评价',true);
    if(kind!=='review'&&!Object.hasOwn(defaults,axis))return status('请把 X 轴切换为数值参数',true);
    const rev=revision;
    try{
      const result=await post('creative_studio/settings',{models_only:true});
      if(rev!==revision||viewing!==item)return;
      const available=window.BridgeAgentBindings.fill(ui('Model'),result.models);
      const design=kind!=='review';
      const values=kind==='next'?item.summary.axes[0].values.join(', '):x.weights.value;
      const levels=item?.summary.axes?.[0].values;
      const samples=kind==='next'?item.receipt.rows.map((row,i)=>'样本 '+(i+1)+' · X = '+levels[i%levels.length]).join('\n'):'';
      const context=design?['调整 X 轴 · '+titles[axis], '当前候选 · '+values,samples,excerpt].filter(Boolean).join('\n'):excerpt;
      ui('Goal').hidden=!design;ui('Goal').value='';
      ui('Send').disabled=!available.length;ui('Send').textContent=design?'生成候选':'发送评价';
      ui('Excerpt').textContent=context;ui('Reply').textContent='';ui('Review').hidden=false;
      ui('Review').scrollIntoView({block:'nearest'});
      ui('Send').onclick=async()=>{
        if(item&&excerpt!==comments(item))return status('评价已变，请重新核对发送内容',true);
        const run=analysisRun={};
        const active=()=>analysisRun===run&&viewing===item&&rev===revision;
        const rule=['steps','start_at_step','end_at_step'].includes(axis)?'非负整数':axis==='denoise'?'0 到 1 的数值':'有限数值';
        const instruction=design?'根据目标只建议 X 轴候选。只返回含 2 至 8 个不同'+rule+'的 JSON 数组。':
          '仅简要归纳用户勾选的评价，按样本编号总结，不推断其他特征。';
        ui('Send').disabled=ui('AI').disabled=ui('Next').disabled=ui('Design').disabled=true;
        try{
          const result=await window.BridgeAgentBindings.ask(post,{model:available.find(m=>m.id===ui('Model').value),
            instruction,prompt:design?context+'\n目标 · '+ui('Goal').value:context,active,
            onProgress:r=>{ui('Reply').textContent=r.text;}});
          if(!active()||result===null)return;
          ui('Reply').textContent=result;
          if(item&&excerpt!==comments(item))return status('评价已变化，本次结果仅供查看');
          if(design){
            let proposed;
            try{proposed=JSON.parse(result);}catch{throw Error('建议格式无效，需要纯数字数组');}
            if(!Array.isArray(proposed)||proposed.length<2||proposed.length>8||new Set(proposed).size!==proposed.length||
              proposed.some(n=>!Number.isFinite(n)||Math.abs(n)>Number.MAX_SAFE_INTEGER||
                (!isLora(axis)&&n<0)||(axis==='denoise'&&n>1)||(axis.includes('step')&&!Number.isInteger(n))))
              throw Error('候选超出参数范围或有重复，请修改目标后重试');
            if(item){
              if(!matches(item))throw Error('草稿已变化，请新建对照');
              await start({...item.preset,params:item.replay?.plan.params||item.preset.params,axis},item.baseline);
              for(const [i,a] of item.plan.axes.entries()){
                const edit=i?y:x;edit.mode.value=a.kind;
                await edit.configure({slot:a.key,index:a.index,values:a.kind==='combo'?a.values.map(g=>g.map(v=>v+1).join('+')||'0'):a.values});
              }
            }
            x.weights.value=proposed.join(', ');reset();status('已填入 X 轴候选，请核对并预览参数');
          }else{
            for(const row of item.receipt.rows)if(row.record?.effects.length)row.record.summary=result.slice(0,4096);
            status('归纳完成，点击各样本的「存入实测档案」一并保存');
          }
        }catch(e){if(active())status(e.message,true);}
        finally{ui('Send').disabled=ui('AI').disabled=ui('Next').disabled=ui('Design').disabled=false;}
      };
    }catch(e){if(viewing===item)status(e.message,true);}
  }
  ui('AI').onclick=()=>prepareAI('review');
  ui('Design').onclick=()=>prepareAI('design');
  ui('Next').onclick=()=>prepareAI('next');
  ui('Stop').onclick=()=>{analysisRun=null;};
  function showReceipt(item){
    viewing=item;ui('Form').hidden=true;ui('Actions').hidden=false;
    ui('Next').hidden=!!(item.archive||item.replay||!Object.hasOwn(defaults,item.plan.axes[0].kind));
    ui('JSON').disabled=!item.receipt.rows.length;
    summary(item);ui('Rows').replaceChildren();clearSheet();
    const receipt=item.receipt;
    status(receipt.message||'每项展示首张图片。勾选两张对比，勾选 2 至 12 张制作拼图。',!!receipt.message);
    receipt.rows.forEach((row,index)=>{
      row.index=index;
      row.label??=pointLabel(item,index);
    });
    const rows=item.baseline?[item.original??={url:item.baseline.url,status:'done',label:'A · 基准'},...receipt.rows]:receipt.rows;
    for(const row of rows){
      const card=document.createElement('article'), head=document.createElement('label');
      const check=document.createElement('input'), info=document.createElement('small');
      check.type='checkbox';check.checked=!!row.selected;check.disabled=!row.url;
      check.onchange=()=>{row.selected=check.checked;clearSheet();buttons();};
      head.append(check,row.label);
      info.textContent=(row.status==='done'&&!row.url?'已完成，暂无图片':labels[row.status]||'待核对')+
        (row.prompt_id?' · '+row.prompt_id:'');
      card.append(head,info);
      if(row.url){
        const image=document.createElement('img');
        image.alt=row.label;image.src=row.url;
        image.onerror=()=>{info.textContent='图片暂不可用 · '+row.prompt_id;};
        row.image=image;
        const fill=document.createElement('button');
        fill.type='button';fill.textContent='选为最佳并回填';fill.onclick=()=>apply(item,row.index);
        card.append(image);
        if(row.prompt_id)annotate(item,row,card);
        if(!item.archive&&row.prompt_id)card.append(fill);
      }else if(row.record)annotate(item,row,card);
      ui('Rows').append(card);
    }
    buttons();
  }
  const selected=()=>[viewing.original,...viewing.receipt.rows].filter(Boolean).filter(r=>r.selected&&r.url);
  function buttons(){
    const count=selected().length;
    ui('Compare').disabled=count!==2||!window.MediaShelf?.compareImages;
    ui('Sheet').disabled=count<2||count>12;
  }
  // ComfyUI 从队列移到历史记录时，短时间内两边都可能查不到。
  // 只复查已有任务号的条目。提交回执不明的条目不能重发。
  function shouldPoll(row){
    return row.prompt_id&&(['running','queued'].includes(row.status)||
      (row.status==='unknown'&&(row.misses||0)<10));
  }
  function schedule(item){
    clearTimeout(timer);
    if(viewing!==item||!dialog.open||document.hidden)return;
    if(item.uncertain||item.receipt.rows.some(shouldPoll)){
      timer=setTimeout(()=>refresh(item),3500);
    }
  }
  async function refresh(item,manual=false){
    if(!item||busy||item.reading||viewing!==item)return;
    if(item.summary.instance!==$('#instanceSel')?.value)return status('实例已变化，请切回原实例',true);
    const recovering=item.uncertain;
    item.reading=true;
    try{
      if(item.uncertain){
        item.receipt=await call({action:'status',ticket:item.summary.ticket});
        item.uncertain=['preview','checking','sending'].includes(item.receipt.state);
        if(item.uncertain)item.receipt.message='正在核对提交回执，请勿重复提交';
      }
      const before=item.receipt.rows.map(row=>[row.status,row.url]);
      await Promise.all(item.receipt.rows.map(async row=>{
        if(!row.prompt_id||(!manual&&!shouldPoll(row)))return;
        if(manual)row.misses=0;
        try{
          const result=await api('/api/job?id='+encodeURIComponent(row.prompt_id));
          row.status=result.status==='success'?'done':(result.status||'unknown');
          const image=(result.outputs||[]).find(x=>x.kind==='image'&&x.url)||result.images?.[0];
          if(row.status==='done'&&image?.url){
            const url=new URL(image.url,location.origin);
            if(url.origin===location.origin&&['/api/image','/api/job/file'].includes(url.pathname))
              row.url=url.pathname+url.search;
          }
        }catch(e){
          if(row.status==='done'&&row.url)return;
          row.status='unknown';
          if(e.status===401||e.status===403)row.misses=10;
        }
        row.misses=row.status==='unknown'?(row.misses||0)+1:0;
      }));
      if(viewing===item&&dialog.open){
        if(manual||recovering||before.some(([s,u],i)=>s!==item.receipt.rows[i].status||u!==item.receipt.rows[i].url)
          ||ui('Rows').children.length!==before.length+Number(!!item.baseline))showReceipt(item);
        schedule(item);
      }
    }catch(e){
      if(viewing===item)status('无法核对回执，请在任务中心确认，不要重复提交。'+e.message,true);
    }finally{item.reading=false;}
  }
  async function submit(){
    const item=preview;
    if(!item||busy||state.sending)return;
    preview=null;ui('Submit').hidden=true;
    try{
      if(!matches(item))throw Error('工作流或草稿已变化，请重新预览');
    }catch(e){status(e.message,true);return;}
    setBusy(true);state.sending=true;ui('Close').disabled=true;updateSubmit();
    status('正在预检并依次提交，请勿重复操作…');
    try{
      item.receipt=await call({action:'submit',confirm:true,ticket:item.summary.ticket,plan:item.plan});
    }catch(e){
      if(e.status>=400&&e.status<500){status(e.message,true);return;}
      item.uncertain=true;
      item.receipt={rows:[],message:'连接中断，请刷新回执或在任务中心确认。请勿重复提交。'};
    }finally{
      setBusy(false);state.sending=false;ui('Close').disabled=false;updateSubmit();
    }
    recent=item;ui('Recent').hidden=false;
    showReceipt(item);schedule(item);
  }
  function sheet(){
    const rows=selected();
    if(rows.length<2||rows.length>12)return;
    if(rows.some(r=>!r.image.naturalWidth))return status('请等待图片加载完成，或刷新结果',true);
    const regular=!viewing.archive&&viewing.summary.axes.length===2&&rows.length===viewing.receipt.rows.length&&!viewing.original?.selected;
    const canvas=ui('Canvas'), cols=regular?viewing.summary.axes[0].values.length:rows.length<4?rows.length:Math.ceil(Math.sqrt(rows.length));
    const w=800,h=800,rowHeight=h+66;
    canvas.width=cols*w;canvas.height=Math.ceil(rows.length/cols)*rowHeight;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#151a21';ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle='#f4f6fa';ctx.font='500 30px sans-serif';ctx.textAlign='center';
    rows.forEach(({image,label},i)=>{
      const x=i%cols*w,y=Math.floor(i/cols)*rowHeight;
      const scale=Math.min((w-24)/image.naturalWidth,(h-24)/image.naturalHeight);
      const dw=scale*image.naturalWidth,dh=scale*image.naturalHeight;
      ctx.drawImage(image,x+(w-dw)/2,y+(h-dh)/2,dw,dh);
      ctx.fillText(label.replace('模型权重 ','模型权重  '),x+w/2,y+h+36,w-24);
    });
    ui('Export').hidden=false;ui('Export').scrollIntoView({block:'nearest'});
  }
  ui('Open').onclick=ui('New').onclick=ui('StartOver').onclick=()=>start();
  ui('JSON').onclick=()=>{
    const {archive,summary,plan,receipt}=viewing;
    const rows=receipt.rows.map(({status,prompt_id,label,record})=>({status,prompt_id,label,record}));
    const data=archive?{instance:summary.instance,rows}:{instance:summary.instance,plan,rows,
      seeds:summary.seeds,images:summary.images,axes:summary.axes,cells:summary.cells};
    if(!confirm('导出实验记录？文件可能包含完整提示词、参数、模型相对路径与评价。'))return;
    const link=document.createElement('a');link.download='BridgeStudio-Experiment.json';
    link.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
  };
  ui('Recent').onclick=()=>{
    if(!recent||busy)return;
    baseline=recent.baseline;preset=recent.preset;reset();showReceipt(recent);dialog.showModal();refresh(recent,true);
  };
  ui('Close').onclick=()=>dialog.close();
  dialog.onclose=()=>{x.cancel();y.cancel();baseline=null;preset={};reset();};
  dialog.oncancel=e=>{if(busy)e.preventDefault();};
  ui('Preview').onclick=()=>inspect();ui('Submit').onclick=submit;
  ui('Refresh').onclick=()=>refresh(viewing,true);
  ui('Compare').onclick=()=>window.MediaShelf.compareImages(selected().map(r=>({
    kind:'image',external:true,relative:r.label,url:r.url
  })));
  ui('Sheet').onclick=sheet;
  ui('Download').onclick=()=>{
    ui('Canvas').toBlob(blob=>{
      if(!blob)return status('拼图生成失败，请重试',true);
      const a=document.createElement('a');
      a.href=URL.createObjectURL(blob);a.download='BridgeStudio-Experiment.png';a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    },'image/png');
  };
  document.addEventListener('visibilitychange',()=>{if(viewing&&!document.hidden)schedule(viewing);});
})();
