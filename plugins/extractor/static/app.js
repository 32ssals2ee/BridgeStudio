/* extractor 前端 · 事件绑定与启动入口 */
'use strict';

/* ---------------- 事件 ---------------- */

var bound = false;

function bindMix() {
  const open=$('#mixOpen'), dialog=$('#mixBox'), form=$('#mixForm');
  if (!open || !dialog || S.mode!=='plugin' || !S.canWrite) return;
  open.hidden=false;
  const library=$('#drawLibrary'), shortcuts=$('#drawSources');
  library.hidden = false;
  library.onclick = async () => {
    library.disabled = open.disabled = true;
    try { await native.manage(); }
    finally { library.disabled = open.disabled = false; }
  };
  const msg=$('#mixStatus'), jobs=$('#mixJobs'), submit=$('#mixSubmit'), preview=$('#mixPreview');
  let ticket=null, generation=0, sending=false;
  const history=$('#mixHistory'), historyStatus=$('#mixHistoryStatus'), refresh=$('#mixRefresh');
  function labelFor(job){
    const origin=job.sources?.prompt;
    const prompt=job.prompt_asset!=null?'提示词 #'+job.prompt_asset:
      (providers.get(origin?.source)?.label||origin?.source||'本地池')+' · 种子 '+origin?.seed;
    return prompt+' × '+(job.style_asset!=null?'画风 #'+job.style_asset:'工作流默认');
  }
  function appendDraft(box,text){
    box.appendChild(el('pre',{class:'mix-caption',text}));
    box.appendChild(el('button',{class:'btn',type:'button',text:'追加到新增草稿',onclick:()=>{
      if(sending)return;
      const draft=$('#composeText');
      draft.value=[draft.value,text].filter(Boolean).join('\n');
      draft.dispatchEvent(new Event('input',{bubbles:true}));
      dialog.close();$('#composer').hidden=false;draft.focus();
    }}));
  }
  function details(job, title, expanded) {
    const scope=job.scope;
    const box=el('details'), summary=el('summary', {text:title});
    box.open=expanded;
    box.appendChild(summary);
    if (job.batch) {
      const time=job.time ? new Date(job.time*1000).toLocaleString() : '';
      box.appendChild(el('div',{class:'hint',text:`${time} · ${job.workflow} · 组合种子 ${job.seed} · 批次 ${job.batch}`}));
      if (job.prompt_id) box.appendChild(el('div',{class:'mix-queued',text:'prompt_id '+job.prompt_id}));
      if (job.error || job.message) box.appendChild(el('div',{class:'mix-error',text:[job.error,job.message].filter(Boolean).join(' · ')}));
    }
    if(job.positive){
      const origin=job.sources?.prompt||{};
      box.appendChild(el('div',{class:'hint',text:[origin.version&&('V'+origin.version),origin.selection?.character?.label,origin.selection?.characters?.map(x=>x.label).join('、'),origin.selection?.scene?.label,origin.summary].filter(Boolean).join(' · ')}));
      const settings=origin.selection;
      if(settings?.locked||settings?.weights){
        const info=Object.entries(settings.locked||{}).map(([k,v])=>k+' = '+v)
          .concat(Object.entries(settings.weights||{}).map(([k,v])=>k+' × '+v));
        if(info.length)box.appendChild(el('div',{class:'hint',text:'微调 · '+info.join(' · ')}));
      }
      appendDraft(box,job.positive);
    }
    if (job.sources) {
      for (const [role,label] of [['prompt','提示词'],['style','画风']]) {
        const source=job.sources[role];
        if (!source) continue;
        if(job[role+'_asset']==null) {
          if(role==='prompt'&&source.library)box.appendChild(el('div',{class:'hint',text:'提示词池 · '+source.library}));
          continue;
        }
        const filters=[source.library || '全部库',source.tag && '标签 '+source.tag,source.slug,source.source];
        const meta=[(source.collections || []).join(' / '),(source.tags || []).join(' / '),(source.models || []).join(' / ')];
        box.appendChild(el('div',{class:'hint',text:label+'来源：'+filters.concat(meta).filter(Boolean).join(' · ')}));
      }
    }
    if (notes && scope) {
      for (const [role,label] of [['prompt','提示词'],['style','画风']]) {
        const id=job[role+'_asset'];
        if (!id) continue;
        const slot=el('div',{text:label+' #'+id+' '}); box.appendChild(slot);
        const info={type:'asset',id:notes.key(scope,id),title:label+' #'+id};
        notes.mount(slot,{...info,getText:async()=>{
          const data=await notes.request('/api/intake/assets?'+new URLSearchParams({id,scope}));
          return [data[role]?.positive,data[role]?.negative].filter(Boolean).join(String.fromCharCode(10));
        }});
        slot.appendChild(notes.link('定位来源',notes.destination(info)));
      }
    } else if (notes && job.batch && !job.positive) {
      box.appendChild(el('div',{class:'hint',text:'旧批次没有索引标识，未关联当前库。'}));
    }
    if (job.workflow_models && job.workflow_models.length) {
      box.appendChild(el('div',{class:'hint',text:'工作流模型：'+job.workflow_models.join(' / ')}));
    }
    const params=el('pre',{text:job.params ? JSON.stringify(job.params,null,2) : '旧记录未保存参数'});
    if(job.positive)box.appendChild(el('details',{},el('summary',{text:'工作流参数'}),params));
    else box.appendChild(params);
    return box;
  }
  let historyRequest=0;
  async function loadBatches() {
    const id=++historyRequest;
    refresh.disabled=true;
    historyStatus.textContent='读取中…';
    try {
      const data=await request('mix/history?limit=50');
      if (id!==historyRequest) return;
      history.replaceChildren();
      historyStatus.textContent=data.items.length ? `最近 ${data.items.length} 条，按记录时间倒序` : '暂无随机批次。';
      for (const row of data.items) {
        const state=row.phase==='preflight' ? '预检失败 · 整批未提交' : (row.status==='queued' ? '已排队' : '提交失败');
        const position=row.total ? `${row.position}/${row.total}` : row.position;
        const title=`${state} · 第 ${position} 项 · ${labelFor(row)}`;
        const box=details(row,title,false);
        if (row.status==='failed') box.className='mix-error';
        history.appendChild(box);
      }
    } catch (e) {
      if (id===historyRequest) {
        history.replaceChildren();
        historyStatus.textContent='读取批次历史失败：'+e.message;
      }
    } finally { if(id===historyRequest)refresh.disabled=false; }
  }
  refresh.onclick=loadBatches;
  const provider=$('#mixProvider'), pool=$('#mixPool'), style=$('#mixStyle'), single=$('#mixSingle');
  const wf=$('#mixWf'), defaultStyle=new Option('保留工作流默认值','');
  const editBar=$('#mixEdit'), probe=$('#mixProbe');
  let loading=false, drawing=false, indexReady=false, session=0, providers=new Map(), draws=[];
  let promptError='';
  const currentSource=()=>providers.get(provider.value);
  function clearResults(){
    editBar.hidden=true;editBar.replaceChildren();jobs.replaceChildren();
    ticket=null;submit.disabled=true;
  }
  function discard(id){
    request('mix/draw-edit',{body:{preview_id:id,action:'discard',indices:[]}}).catch(()=>{});
  }
  function reset(){
    if(ticket?.generated)discard(ticket.id);
    generation++;clearResults();
    msg.textContent='预览不会排队。确认后先核对整批节点、模型和 LoRA。';msg.className='';
  }
  function sync(){
    wardrobe.sync(drawing||sending||loading);
    native.sync(drawing||sending||loading);
    $('#nativeControls').hidden=provider.value!=='native';
    if(shortcuts)for(const b of shortcuts.children){
      b.disabled=drawing||sending||loading;
      b.setAttribute('aria-pressed',String(b.value===provider.value));
    }
    const generated=provider.value!=='index', local=provider.value==='pool';
    const cards = provider.value === 'library';
    $('#mixLibrary').hidden = !cards;
    $('#mixBatch').hidden = $('#mixSeedRow').hidden = cards;
    if(generated&&!defaultStyle.parentNode){style.prepend(defaultStyle);style.selectedIndex=0;}
    if(!generated&&defaultStyle.parentNode)defaultStyle.remove();
    $('#mixIndex').hidden=generated;
    const desc=currentSource(), caps=desc?.capabilities||{};
    $('#wardSelectors').hidden=!caps.characters;
    $('#mixTuning').hidden=!caps.locks;
    probe.hidden=provider.value!=='wardrobe';
    for(const b of form.querySelectorAll('#wardSelectors button,#mixTuning button,#mixProbe'))b.disabled=drawing||sending||loading;
    $('#mixPoolRow').hidden=!local;
    $('#mixStyleFields').hidden=generated&&style.selectedIndex===0;
    $('#mixUniqueLabel').textContent=generated?'抽取正文不重复':'本批组合不重复';
    single.hidden = !cards && !caps.single;
    const missing=local&&!pool.value;
    const busyNow=loading||drawing||sending;
    single.disabled=busyNow||missing||single.hidden;
    preview.disabled=busyNow||missing||!wf.value||(generated?!caps.batch:!indexReady);
    $('#mixSeed').disabled=busyNow||(generated&&!caps.seed);
    const hints={missing:'未安装或未加载',disabled:'当前实例不可用',ready:'可用',timeout:'连接超时',
      unchecked:'尚未检查',offline:'连接失败',incompatible:'版本或接口不兼容',empty:'没有可用的池'};
    if (cards) {
      $('#mixHelp').textContent = '按条件随机抽取一条，预览后可以追加到草稿。';
      return;
    }
    $('#mixHelp').textContent=generated
      ?[hints[desc?.status],desc?.version,desc?.detail,desc?.hint].filter(Boolean).join(' · ')
      :[indexReady?'从统一资源库选择提示词和画风。':'统一资源库不可用。',promptError].filter(Boolean).join(' ');

  }
  function busy(value){
    drawing=value;
    for(const field of form.querySelectorAll('input,select'))field.disabled=value||sending;
    sync();
  }
  function onTune(){
    if(ticket||!draws.length)reset();
    sync();
  }
  form.oninput=e=>{if(e.target.closest('#wardFields'))onTune();else{reset();sync();}};
  form.onchange=form.oninput;
  dialog.onclose=()=>{if(!sending){session++;reset();}};
  const promptApi=(name,body)=>window.BridgeSDK.api('/api/prompt/v1/'+name,{method:'POST',body:JSON.stringify(body)});
  const wardrobe=bindWardrobe(promptApi,reset,partial=>draw(true,true,partial),onTune);
  const native=bindNative(promptApi,()=>{draws=[];wardrobe.clearTuning();reset();});
  function forget(){draws=[];wardrobe.clear();}
  provider.onchange=forget;
  $('#wardTune').addEventListener('change',()=>{draws=[];});
  $('#wardReset').addEventListener('click',()=>{draws=[];});
  probe.onclick=async()=>{
    const current=session;
    forget();busy(true);msg.textContent='正在检查衣橱接口…';
    try{
      const data=await promptApi('sources',{check:'wardrobe'});
      if(current!==session)return;
      providers=new Map(data.sources.map(x=>[x.id,x]));
      msg.textContent='已检查连接，未抽取或提交。';
    }catch(err){if(current===session)msg.textContent=err.message;}
    finally{if(current===session)busy(false);}
  };

  open.onclick=()=>openMix();
  async function openMix(){
    if(sending){dialog.showModal();return;}
    const current=++session;
    $('#mixForm').scrollTop = 0;
    forget();dialog.showModal();loadBatches();
    wf.replaceChildren();style.replaceChildren();pool.replaceChildren();$('#mixPrompt').replaceChildren();
    for(const w of S.workflows)wf.add(new Option(w.name||w.id,w.id,false,w.id===S.wfId));
    loading=true;indexReady=false;busy(false);
    const [index,local]=await Promise.allSettled([request('mix/sources'),promptApi('sources',{})]);
    if(current!==session)return;
    defaultStyle.remove();
    if(index.status==='fulfilled'&&Array.isArray(index.value?.libraries)){
      indexReady=true;
      for(const [node,type] of [[$('#mixPrompt'),'prompt-json'],[style,'style-md']]){
        node.add(new Option('全部已入库资源',''));
        for(const lib of index.value.libraries.filter(x=>x.type===type&&x.enabled!==false))
          node.add(new Option(lib.name,lib.id));
      }
    }
    if(local.status==='fulfilled'&&Array.isArray(local.value?.pools))for(const item of local.value.pools)pool.add(new Option(item.label,item.id));
    const previous=provider.value;
    providers=new Map((local.value?.sources||[]).map(x=>[x.id,x]));
    promptError=local.status==='rejected'?'提示词插件不可用，请检查是否已启用及本机权限。':'';
    provider.replaceChildren(new Option('统一资源库','index'));
    for(const desc of providers.values())if(desc.id!=='index')provider.add(new Option(desc.label,desc.id));
    if (indexReady) provider.add(new Option('提示词库','library'));
    if (providers.has(previous) || (indexReady && previous === 'library')) provider.value=previous;
    if(shortcuts){
      shortcuts.replaceChildren();
      const labels = new Map([['index','统一资源库'],['native','原生搭配'],['wardrobe','Anima 衣橱'],['pool','本地池']]);
      for(const {value:id, text} of provider.options){
        const label = labels.get(id) || text;
        shortcuts.appendChild(el('button',{type:'button',value:id,class:'btn',text:label,onclick:()=>{
          if(provider.disabled||provider.value===id)return;
          provider.value=id;provider.dispatchEvent(new Event('change',{bubbles:true}));
        }}));
      }
    }
    loading=false;sync();
    if(providers.get('native')?.capabilities.recipes) void native.load();
    loadDrafts();
    if(!wf.value)msg.textContent='批量跑图需要工作流。原生搭配、本地池和衣橱可单独抽词。';
  };
  function showDraw(){
    const {item,source}=draws.at(-1);
    reset();
    if(item.tuning)wardrobe.showTuning(item.tuning,source);
    msg.textContent=['抽词种子 '+item.seed,item.version&&('V'+item.version),item.summary].filter(Boolean).join(' · ');
    if(draws.length>1){
      const previous=draws.at(-2).item;
      const changes=fieldChanges(previous.tuning,item.tuning);
      jobs.appendChild(el('div',{class:'mix-diff',text:changes.join('\n')||'可核验字段未变化'}));
      jobs.appendChild(el('details',{},el('summary',{text:'重抽前 · 种子 '+previous.seed}),el('pre',{text:previous.text})));
      const restore=original=>{
        if(drawing||sending)return;
        if(original)draws.length=1;else draws.pop();
        $('#mixSeed').value=String(draws.at(-1).item.seed);
        showDraw();sync();
      };
      jobs.appendChild(el('div',{class:'mix-tools'},
        el('button',{class:'btn',text:'撤销重抽',onclick:()=>restore(false)}),
        el('button',{class:'btn',text:'恢复首次预览',onclick:()=>restore(true)})));
    }
    appendDraft(jobs,item.text);
  }
  const draftApi=body=>request('mix/draw-drafts',{body});
  let draftRequest=0;
  async function loadDrafts(){
    const id=++draftRequest, list=$('#mixDrafts'), current=session;
    const live=()=>id===draftRequest&&current===session;
    try{
      const {items}=await draftApi({action:'list'});
      if(!live())return;
      list.replaceChildren();
      if(!items.length)list.append(el('p',{class:'hint',text:'暂无已保存的批次。'}));
      for(const item of items){
        const label=[new Date(item.created*1000).toLocaleString(),providers.get(item.source)?.label||item.source,
          item.workflow,item.count+' 条'].join(' · ');
        async function use(action){
          if(!live()||sending||drawing||loading)return;
          if(action==='remove'&&!confirm('删除这份批次草稿？已导入的文稿和历史不会改变。'))return;
          const previous=submit.disabled;
          busy(true);submit.disabled=true;
          try{
            const data=await draftApi({action,id:item.id});
            if(current!==session){if(data.preview_id)discard(data.preview_id);return;}
            if(action==='restore'){
              forget();showBatch(data,true,true);
              msg.scrollIntoView({block:'center'});
            }else{submit.disabled=previous;loadDrafts();}
          }catch(error){
            if(current===session){submit.disabled=previous;msg.textContent=error.message;}
          }finally{if(current===session)busy(false);}
        }
        list.append(el('div',{class:'mix-tools'},el('strong',{text:label}),
          el('button',{class:'btn',text:'恢复预览',onclick:()=>use('restore')}),
          el('button',{class:'btn',text:'删除草稿',onclick:()=>use('remove')})));
      }
    }catch(error){if(live())list.textContent=error.message;}
  }
  $('#draftRefresh').onclick=loadDrafts;
  function showBatch(data,generated,restored=false){
    clearResults();ticket={id:data.preview_id,generated};submit.disabled=false;
    const editable=generated&&data.editing;
    if(restored)jobs.append(el('p',{class:'mix-diff',text:'已恢复 · '+data.workflow+' · '+(providers.get(data.editing.source)?.label||data.editing.source)+
      '。确认会再次提交这批内容，请先核对历史。左侧设置只用于新预览。'+(data.editing.frozen?' 原锁定凭据未保存，不能重抽正文。':'')}));
    const checks=[];
    for(const [i,j] of data.jobs.entries()){
      const detail=details(j,(i+1)+'. '+labelFor(j),i===0);
      if(!editable){jobs.appendChild(detail);continue;}
      const check=el('input',{type:'checkbox','aria-label':'选择第 '+(i+1)+' 项'});
      checks.push(check);
      const loras=Object.values(j.params).filter(Array.isArray).flat().filter(x=>x?.name)
        .map(x=>x.name+' × '+x.strength);
      const line=[j.locked&&'已锁定',j.duplicate&&'重复正文','采样种子 '+j.sample_seed,...loras].filter(Boolean).join(' · ');
      jobs.appendChild(el('section',{class:'mix-item'},el('label',{},check,' '+line),detail));
    }
    msg.textContent=data.jobs.length+' 张 · 组合种子 '+data.seed+' · 未提交，预览 15 分钟有效';
    if(!editable)return;
    editBar.hidden=false;
    const count=el('strong');
    const save=el('button',{class:'btn',onclick:async()=>{
      if(!ticket||drawing||sending)return;
      const current=session,id=generation,ref=ticket,indices=selected();
      busy(true);submit.disabled=true;
      for(const c of [...checks,...editBar.querySelectorAll('button')])c.disabled=true;
      try{
        await draftApi({action:'save',preview_id:ref.id,indices});
        if(current!==session||id!==generation)return;
        loadDrafts();
        msg.textContent='已保存 '+(indices.length||checks.length)+' 条。可在创作中心 → 资料库 → 素材 → 批次草稿中导入。';
      }catch(error){if(current===session&&id===generation)msg.textContent=error.message;}
      finally{
        if(current===session&&id===generation){
          for(const c of [...checks,...editBar.querySelectorAll('button')])c.disabled=false;
          const note=msg.textContent;
          update();msg.textContent=note;
          busy(false);
        }
      }
    }});
    const selected=()=>checks.flatMap((c,i)=>c.checked?[i]:[]);
    function update(){
      const n=selected().length;
      count.textContent='已选 '+n+' / '+checks.length;
      save.textContent=n?'保存所选为草稿':'保存整批为草稿';
      submit.disabled=n>0 && n<checks.length;
      for(const button of editBar.querySelectorAll('[data-action]'))button.disabled=!n;
      if(submit.disabled)msg.textContent='可直接保存所选草稿。只提交所选项请先点「仅保留所选」。';
      else msg.textContent=checks.length+' 张 · 组合种子 '+data.seed+' · 确认将提交当前整批';
    }
    for(const c of checks)c.onchange=update;
    function selectAll(){const value=selected().length!==checks.length;for(const c of checks)c.checked=value;update();}
    editBar.append(count,el('button',{class:'btn',text:'全选 / 清空',onclick:selectAll}),save);
    const actions={prompt:'重抽正文',style:'只换画风',lock:'锁定',unlock:'解锁',copy:'复制',remove:'删除',keep:'仅保留所选'};
    for(const [action,text] of Object.entries(actions)){
      if(action==='style'&&data.editing.no_style)continue;
      if(action==='copy'&&data.editing.unique)continue;
      if(action==='prompt'&&data.editing.frozen)continue;
      const button=el('button',{class:'btn',text,dataset:{action},onclick:async()=>{
        if(!ticket||drawing||sending)return;
        const indices=selected();if(!indices.length)return;
        const current=session,id=generation,ref=ticket;
        busy(true);submit.disabled=true;msg.textContent='正在更新选中项…';
        for(const c of [...checks,...editBar.querySelectorAll('button')])c.disabled=true;
        try{
          const next=await request('mix/draw-edit',{body:{preview_id:ref.id,action,indices}});
          if(current===session&&id===generation)showBatch(next,true,restored);else discard(next.preview_id);
        }catch(err){
          if(current===session&&id===generation){
            for(const c of [...checks,...editBar.querySelectorAll('button')])c.disabled=false;
            update();msg.textContent=err.message;
          }
        }finally{if(current===session)busy(false);}
      }});
      editBar.appendChild(button);
    }
    update();
  }
  async function draw(onlyText,reroll=false,partial=false){
    if(sending||drawing||loading)return;
    const cards = provider.value === 'library';
    if (cards && !onlyText) return;
    if(!reroll||ticket)reset();
    const id=++generation, current=session;
    const generated=provider.value!=='index', seed=reroll?'':$('#mixSeed').value.trim();
    if(!cards&&generated&&seed&&(!/^\d{1,16}$/.test(seed)||!Number.isSafeInteger(Number(seed)))){
      msg.textContent='种子须为 0 到 9007199254740991 的整数，或留空。';return;
    }
    const source={source:provider.value};
    if(provider.value==='pool')source.pool=pool.value;
    if(provider.value==='native')Object.assign(source,native.options());
    if(currentSource()?.capabilities.locks)Object.assign(source,wardrobe.options(onlyText));
    if(partial){
      source.reroll=wardrobe.partial();
      if(!source.reroll.fields.length){msg.textContent='请勾选要重抽的字段或选择整段。';return;}
    }
    busy(true);msg.textContent='正在抽取，请稍候…';
    try{
      if (cards) {
        const query = {random:true, q:$('#mixQuery').value.trim(), favorite:$('#mixStarred').checked};
        const data = await window.BridgeSDK.api('/api/intake/prompts/cards', {
          method:'POST', body:JSON.stringify(query)
        });
        if (id !== generation) return;
        const item = data.items[0];
        msg.textContent = [item.label, ...data.warnings].join(' · ');
        appendDraft(jobs,item.p);
        if (item.n) jobs.appendChild(el('p',{class:'hint',text:'反向提示词 · '+item.n}));
      } else if(onlyText){
        if(seed)source.seed=Number(seed);
        const item=await promptApi('preview',source);
        if(id!==generation)return;
        if(!reroll||!item.tuning)draws=[];
        if(reroll){
          $('#mixSeed').value=String(item.seed);
          if(draws.length)draws.at(-1).source=source;
        }
        draws.push({item,source});
        if(draws.length>12)draws.splice(1,1);
        showDraw();
      }else{
        const body={workflow:wf.value,count:Number($('#mixCount').value),seed,
          style_library:style.value,style_tag:$('#mixSt').value.trim(),unique:$('#mixUnique').checked,
          include_style_text:$('#mixText').checked};
        if(generated){
          Object.assign(body,source,{no_style:style.selectedIndex===0});
          if(body.no_style)body.style_tag='';
        }else Object.assign(body,{prompt_library:$('#mixPrompt').value,prompt_tag:$('#mixPt').value.trim()});
        const data=await request(generated?'mix/draw-preview':'mix/preview',{body});
        if(id!==generation){if(generated)discard(data.preview_id);return;}
        showBatch(data,generated);
      }
      if(window.innerWidth<=630)msg.scrollIntoView({block:'center'});
    }catch(e){if(id===generation){msg.className='mix-error';msg.textContent=e.message;}}
    finally{if(current===session)busy(false);}
  }
  single.onclick=()=>draw(true);
  form.onsubmit = event => {
    event.preventDefault();
    if (provider.value === 'library') return draw(true);
    if (!preview.disabled) return draw(false);
  };
  submit.onclick=async()=>{
    if(!ticket||sending||drawing||submit.disabled)return;
    editBar.hidden=true;
    for(const c of jobs.querySelectorAll('.mix-item>label input'))c.disabled=true;
    sending=true;sync();single.disabled=true;submit.disabled=true;preview.disabled=true;const ref=ticket;ticket=null;
    for(const field of form.querySelectorAll('input,select'))field.disabled=true;
    msg.textContent='正在预检和提交，请勿重复操作…';
    try{
      const data=await request(ref.generated?'mix/draw-submit':'mix/submit',{body:{preview_id:ref.id,confirm:true}});
      const failed=data.items.find(r=>r.status==='failed');
      msg.textContent=`已排队 ${data.queued}/${data.total} 张`+(failed?` · 第 ${failed.position} 项停止：${failed.message}`:'');
      if(failed)msg.className='mix-error';
      if(data.items.some(r=>r.history_error))msg.textContent+=' · 部分历史写入失败';
    }catch(e){
      msg.className='mix-error';msg.textContent=e.message;
    }finally{
      for(const field of form.querySelectorAll('input,select'))field.disabled=false;
      sending=false;sync();loadBatches();
    }
  };
}

function bind() {
  if (bound) return;
  bindMix();
  bound = true;
  var scanFilter = $('#scanFilter');
  if (scanFilter) scanFilter.addEventListener('input', renderScanFiles);

  document.addEventListener('click', function (ev) {
    if (ev.target instanceof Element && ev.target.classList.contains('modal')) {
      ev.target.hidden = true;
      syncScrollLock();
      return;
    }
    var target = ev.target instanceof Element ? ev.target.closest('[data-act]') : null;
    if (!target) {
      if (ev.target === $('#drawerMask')) closePreview();
      return;
    }
    var act = target.dataset.act;
    if (act === 'select-entry') {
      selectEntry(target.dataset.id);
    } else if (act === 'favorite-entry') {
      ev.stopPropagation();
      toggleFavorite(target.dataset.id);
    } else if (act === 'switch-lib') {
      switchLibrary(target.dataset.lib, ev.ctrlKey || ev.metaKey || ev.shiftKey);
    } else if (act === 'toggle-multi') {
      S.multi = !S.multi;
      if (S.multi) {
        if (!S.libIds.length && S.libId) S.libIds = [S.libId];
      } else {
        // 关掉多选必须收回成单库，否则列表/导出仍混着多个库，和按钮状态不一致
        var keep = S.libId || S.libIds[0] || '';
        S.libIds = keep ? [keep] : [];
        S.libId = keep;
        if (S.selected) closePreview();
        S.selected = null;
        S.selectedText = '';
        S.entries = [];
        S.nextCursor = null;
        S.cursorStack = [];
        loadEntries(true);
      }
      renderLibraries();
      savePrefs();
    } else if (act === 'select-all-libs') {
      S.multi = true;
      S.libIds = S.libraries.map(function (lib) { return String(lib.id); });
      S.libId = S.libIds[0] || '';
      S.multi = true;
      renderLibraries();
      savePrefs();
      loadEntries(true);
    } else if (act === 'toggle-compose') {
      var c = $('#composer');
      c.hidden = !c.hidden;
      if (!c.hidden) $('#composeText').focus();
    } else if (act === 'cancel-compose') {
      $('#composer').hidden = true;
    } else if (act === 'close-preview') {
      closePreview();
    } else if (act === 'studio') {
      if (!S.selectedText) return toast('请先选择条目');
      const ticket = parent.beginBridgeEdit?.(document);
      if (ticket) parent.postMessage({type:'bridge.edit', ticket, positive:S.selectedText}, location.origin);
    } else if (act === 'copy') {
      copySelected();
    } else if (act === 'favorite') {
      toggleFavorite();
    } else if (act === 'more') {
      if (S.mode === 'offline') return;
      loadEntries(false);
    } else if (act === 'reload') {
      location.reload();
    } else if (act === 'reload-entries') {
      loadEntries(true);
    } else if (act === 'open-settings') {
      renderSettings();
      openModal('#modalSettings');
    } else if (act === 'close-settings') {
      closeModal('#modalSettings');
    } else if (act === 'save-settings') {
      saveSettings();
    } else if (act === 'save-data-root') {
      saveDataRoot();
    } else if (act === 'open-history') {
      openModal('#modalHistory');
      loadHistory();
    } else if (act === 'close-history') {
      closeModal('#modalHistory');
    } else if (act === 'history-refresh') {
      loadHistory();
    } else if (act === 'history-open') {
      openHistoryEntry(target.dataset.id, target.dataset.lib);
    } else if (act === 'open-import') {
      openImport();
    } else if (act === 'close-import') {
      closeModal('#modalImport');
    } else if (act === 'scan-dirs') {
      scanDirs();
    } else if (act === 'import-submit') {
      submitImport();
    } else if (act === 'export') {
      exportLibrary();
    } else if (act === 'migrate') {
      migrate();
    } else if (act === 'open-tag-picker') {
      if (typeof openTagPicker === 'function') openTagPicker();
    } else if (act === 'close-tag-picker') {
      if (typeof closeTagPicker === 'function') closeTagPicker();
    }
  });

  document.addEventListener('keydown', function (ev) {
    if (ev.target.closest?.('dialog[open]')) return;
    if (ev.key === 'Escape' && closeTopLayer()) ev.preventDefault();
    var t = ev.target;
    if (t && t.classList && t.classList.contains('entry') && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      selectEntry(t.dataset.id);
    }
  });

  var filter = $('#filter');
  var timer = null;
  filter.addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      S.query = filter.value.trim();
      if (S.mode === 'offline') renderEntries();
      else loadEntries(true, entriesQuery());
    }, 140);
  });

  $('#scope').addEventListener('change', function (ev) {
    S.scope = ev.target.value;
    if (S.mode === 'offline') renderEntries();
    else if (S.scope !== 'all' && S.scope !== 'favorites') renderEntries(); // 卷过滤只作用于已加载页
    else loadEntries(true, entriesQuery());
  });

  $('#composeText').addEventListener('input', function (ev) {
    setText($('#composeCount'), ev.target.value.length + ' 字');
  });

  $('#composer').addEventListener('submit', function (ev) {
    ev.preventDefault();
    saveEntry();
  });

  $('#sendForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    sendCurrent();
  });

  $('#demoToggle').addEventListener('change', function (ev) {
    S.demoEnabled = !!ev.target.checked;
    savePrefs();
    rebuildFreeEntries();
    renderEntries();
  });

  // 记住角色 / 种子 / 档案（只存本机偏好，不传服务端）
  document.addEventListener('change', function (ev) {
    var t = ev.target;
    if (!t || !t.dataset || !t.dataset.key) return;
    var k = t.dataset.key;
    if (k === '__character') storeSet('extractor.character', t.value);
    else if (k === '__slot_seed') storeSet('extractor.slot_seed', Number(t.value) || 0);
    else if (k === '__slot_profile') storeSet('extractor.slot_profile', t.value);
    else if (k === '__aspect') { S.aspectValue = t.value; savePrefs(); }
    else if (k === 'workflow') { S.wfId = t.value; savePrefs(); renderWorkflowSelect(); }
  });

  window.addEventListener('beforeunload', function () { clearTimeout(S.sendTimer); });
  window.addEventListener('resize', syncScrollLock);
}

async function switchLibrary(id, additive) {
  id = String(id || '');
  if (!id) return;
  var multi = S.multi || !!additive;
  if (multi) {
    S.multi = true;
    var index = S.libIds.indexOf(id);
    if (index >= 0) {
      if (S.libIds.length <= 1) return;  // 至少保留一个库
      S.libIds.splice(index, 1);
    } else {
      S.libIds.push(id);
    }
    S.libId = S.libIds[0] || '';
  } else {
    if (id === S.libId && S.libIds.length === 1) return;
    S.libIds = [id];
    S.libId = id;
  }
  if (S.selected) closePreview();
  S.selected = null;
  S.selectedText = '';
  S.entries = [];
  S.nextCursor = null;
  S.cursorStack = [];
  S.scope = 'all';
  S.query = '';
  $('#filter').value = '';
  renderLibraries();
  savePrefs();
  if (S.mode === 'offline') {
    rebuildFreeEntries();
    renderEntries();
  } else {
    await loadEntries(true);
  }
}

/* ---------------- 走起 ---------------- */

var jump=notes?.target();
async function jumpEntry([library,id]) {
  if (!S.libraries.some(l=>String(l.id)===library)) throw new Error('原提示词库不存在');
  const q=encodeURIComponent(library);
  const item=await request('entry?library='+q+'&id='+encodeURIComponent(id));
  if (item.id!==id || item.library_id!==library) throw new Error('来源条目不匹配');
  S.libIds=[library]; S.libId=library; S.scope='all'; S.query='';
  $('#filter').value=''; renderLibraries(); renderScopeOptions();
  await loadEntries(true);
  if (!S.entries.some(e=>e.id===id)) {
    // Detail does not carry favorite. Read the source's favorite pages rather than guessing.
    let cursor=0;
    do {
      const page=await request('entries?library='+q+'&limit=200&favorite=1&cursor='+cursor);
      item.favorite=page.items.some(e=>e.id===id);
      cursor=page.next_cursor;
    } while (!item.favorite && cursor);
    S.entries=C.upsertEntry(S.entries,item);
    syncFavorites([item]);
  }
  S.textCache[id]=item.text; await selectEntry(id);
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
