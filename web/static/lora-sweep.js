// One open experiment, plus the most recent receipt while this page stays loaded.
(()=>{
  'use strict';
  const ui=id=>document.getElementById('sweep'+id);
  const dialog=ui('Dialog'), entry=ui('Entry'), weights=ui('Weights');
  const mode=ui('Mode');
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
  function parseWeights(text){
    const parts=text.trim().split(/[\s,，、]+/);
    const values=parts.map(Number);
    if(parts.some(x=>!/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(x))||values.length<2||values.length>8||
       !values.every(Number.isFinite)||(mode.value==='model'&&new Set(values).size!==values.length))
      throw Error('请输入 2 至 8 个不同的数值，用逗号或空格分隔');
    return values.sort((a,b)=>a-b);
  }
  function capture(index,values){
    const experiment={mode:mode.value||'model',index,weights:values};
    if(baseline)return {...baseline.plan,...experiment};
    const key=state.loraActiveKey, d=state.detail;
    const field=visibleLoraFields(d).find(f=>f.key===key);
    if(!field||state.loading||state.loraTarget!==loraTarget(field,currentVariant(d)))
      throw Error('当前 LoRA 组已变化，请重新打开对照');
    const stack=checkedLoraStack(state.loraStack);
    if(!stack[index]?.active)throw Error('请选择已启用的 LoRA');
    const params=collectParams(true);
    if(d.prompt_slot&&!params[d.prompt_slot]&&!params.__studio_words?.length)throw Error('请先填写画面描述');
    params[key]=stack;
    return {workflow:state.wf,params,key,...experiment};
  }
  function matches(item){
    const p=item.plan;
    return item.selection===selection&&item.instance===$('#instanceSel')?.value&&
      JSON.stringify(p)===JSON.stringify(capture(p.index,p.weights));
  }
  function setBusy(value){
    busy=value;
    weights.disabled=value||mode.value==='off';
    for(const id of ['Preview','Submit','Mode','Entry','New','Refresh'])ui(id).disabled=value;
  }
  function clearSheet(){
    ui('Export').hidden=true;
    ui('Canvas').width=0;
  }
  function reset(){
    analysisRun=null;
    ui('Review').hidden=true;
    weights.disabled=mode.value==='off';
    ui('Base').textContent=baseline?.caption||'';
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
    const key=view.fields.find(f=>f.type==='lora_stack')?.key || (fields.length===1&&fields[0].key);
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
    start({plan:{workflow,key,params:{...original,[key]:rows}},index,caption,url});
  }
  function start(source=null){
    if(busy||state.sending)return;
    baseline=source;
    mode.value=baseline?'scan':'model';
    reset();entry.replaceChildren();
    const stack=baseline?baseline.plan.params[baseline.plan.key]:state.loraStack;
    (stack||[]).forEach((x,i)=>{
      if(x.active)entry.add(new Option((i+1)+' · '+x.name,String(i)));
    });
    if(baseline)entry.value=String(baseline.index);
    if(!entry.options.length){
      if(dialog.open)status('请先在当前组启用一个 LoRA',true);
      else toast('请先在当前组启用一个 LoRA');
      return;
    }
    if(!dialog.open)dialog.showModal();
  }
  function summary(item){
    const s=item.summary;
    if(item.archive){
      ui('Summary').hidden=false;
      ui('Summary').textContent='实测档案 · '+s.instance;
      return;
    }
    const p=item.plan, stack=p.params[p.key];
    const lines=[s.workflow+' · '+s.instance+' · '+s.name+' · #'+s.node,
      p.mode==='off'?s.weights.map(label=>label+' · 关闭 '+stack[Number(label.slice(1))-1].name).join('\n'):
      (p.mode==='linked'?'联动 ':'模型 ')+s.original+' → '+s.weights.join(' / ')+'　·　原 CLIP '+(s.clip??'未连接'),
      '固定种子　'+s.seeds.map(x=>'#'+x.node+' = '+x.value).join('　')];
    if(s.images.length)lines.push('图片　'+s.images.map(x=>'#'+x.node+' '+x.ref).join('　'));
    ui('Summary').textContent=lines.join('\n');ui('Summary').hidden=false;
  }
  async function inspect(){
    if(busy||state.sending)return;
    reset();
    const rev=revision;
    try{
      if(entry.value==='')throw Error('请先启用要测试的 LoRA');
      const plan=capture(Number(entry.value),mode.value==='off'?[]:parseWeights(weights.value));
      const item={plan,selection,baseline,instance:$('#instanceSel')?.value};
      setBusy(true);status('正在逐项核对最终工作流…');
      item.summary=await call({action:'preview',plan});
      if(rev!==revision||!dialog.open)return;
      if(!matches(item))throw Error('草稿已变化，请重新预览');
      preview=item;summary(item);
      status('已核对实验变量。提交前会检查整批节点、模型与输入。');
      ui('Submit').hidden=false;
      ui('Submit').textContent='整批预检并提交 '+item.summary.weights.length+' 个任务';
    }catch(e){if(rev===revision)status(e.message,true);}
    finally{setBusy(false);}
  }
  function apply(item,weight){
    try{
      if(state.sending||!matches(item))throw Error('创作台已变化，为避免覆盖，请手动填写权重 '+weight);
      saveUndo();
      state.loraStack[item.plan.index].strength=weight;
      if(item.plan.mode==='linked')state.loraStack[item.plan.index].clipStrength=weight;
      state.loraDirty=true;renderLoraEditor();keepDraft();
      dialog.close();toast('模型权重已填入草稿 · 可撤回');
    }catch(e){status(e.message,true);}
  }
  const effects=['更喜欢','线条清晰','色彩鲜明','柔和','细节丢失','出现伪影'];
  function snapshot(item,row){
    const p=item.plan, target=p.mode==='off'?Number(row.weight.slice(1))-1:p.index;
    const recipe=[];
    p.params[p.key].forEach((entry,i)=>{
      if(!entry.active)return;
      let {strength,clipStrength}=entry;
      if(i===target){
        strength=p.mode==='off'?0:row.weight;
        if(['linked','off'].includes(p.mode))clipStrength=strength;
      }
      recipe.push({name:entry.name.replaceAll('\\','/'),strength,clipStrength});
    });
    return {recipe,job:row.prompt_id,label:row.label,workflow:p.workflow,star:false,
      seed:item.summary.seeds.map(s=>s.value).join(' / '),effects:[],scene:'',summary:''};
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
    save.onclick=async()=>{
      if(row.saving)return;
      row.saving=save.disabled=true;
      try{
        const result=await post('lora_hub/record',{instance:item.summary.instance,revision:row.version||0,record});
        row.version=result.revision;
        if(viewing===item)status('已保存 '+row.label+' · 可在 LoRA 中心的实测档案检索');
      }catch(e){if(viewing===item)status(e.message,true);}
      finally{row.saving=save.disabled=false;}
    };
    card.append(scene,tags,save);
  }
  function review(rows,instance){
    if(busy||dialog.open||!Array.isArray(rows)||!rows.length||rows.length>20)return;
    const receipt={rows:rows.map(({record,revision})=>({record,version:revision,label:record.label,
      prompt_id:record.job,status:'queued'}))};
    const item={archive:true,receipt,summary:{instance}};
    reset();dialog.showModal();showReceipt(item);refresh(item,true);
  }
  window.LoRASweep={fromGallery,review};
  function comments(item){
    return item.receipt.rows.map((row,i)=>{
      const tags=effects.filter(tag=>row.record?.effects.includes(tag));
      return tags.length?'样本 '+(i+1)+' · '+tags.join('、'):'';
    }).filter(Boolean).join('\n');
  }
  let analysisRun;
  ui('AI').onclick=async()=>{
    const item=viewing, excerpt=comments(item);
    if(!excerpt)return status('请先勾选至少一项效果评价',true);
    try{
      const result=await post('creative_studio/settings',{});
      if(viewing!==item)return;
      if(!result.models.length)throw Error('请先在创作中心添加模型');
      ui('Model').replaceChildren(...result.models.map(m=>new Option(m.model+' · '+new URL(m.url).host,m.id)));
      ui('Excerpt').textContent=excerpt;ui('Reply').textContent='';ui('Review').hidden=false;
    }catch(e){if(viewing===item)status(e.message,true);}
  };
  ui('Stop').onclick=()=>{analysisRun=null;};
  ui('Send').onclick=async()=>{
    const item=viewing, prompt=ui('Excerpt').textContent;
    if(!prompt||prompt!==comments(item))return status('评价已变，请重新核对发送内容',true);
    const run=analysisRun={};
    ui('Send').disabled=ui('AI').disabled=true;
    try{
      const task=await post('creative_studio/start',{models:[ui('Model').value],confirm:true,craft:false,
        include_memory:false,instruction:'仅简要归纳用户勾选的评价，按样本编号总结，不推断其他特征。',prompt});
      for(;;){
        await new Promise(resolve=>setTimeout(resolve,500));
        const stop=analysisRun!==run||viewing!==item;
        const result=await post('creative_studio/poll',{id:task.id,stop});
        if(stop||analysisRun!==run||viewing!==item)break;
        if(result.error)throw Error(result.error);
        ui('Reply').textContent=result.text;
        if(result.status!=='running'){
          if(prompt===comments(item)){
            for(const row of item.receipt.rows)if(row.record?.effects.length)row.record.summary=result.text.slice(0,4096);
            status('归纳完成，点击各样本的「存入实测档案」一并保存');
          }else status('评价已变化，本次总结仅供查看');
          break;
        }
      }
    }catch(e){if(viewing===item)status(e.message,true);}
    finally{ui('Send').disabled=ui('AI').disabled=false;}
  };
  function showReceipt(item){
    viewing=item;ui('Form').hidden=true;ui('Actions').hidden=false;
    summary(item);ui('Rows').replaceChildren();clearSheet();
    const receipt=item.receipt;
    status(receipt.message||'每项展示首张图片。勾选两张对比，勾选 2 至 4 张制作拼图。',!!receipt.message);
    const rows=item.baseline?[item.original??={url:item.baseline.url,status:'done',label:'A · 基准'},...receipt.rows]:receipt.rows;
    for(const row of rows){
      const card=document.createElement('article'), head=document.createElement('label');
      const check=document.createElement('input'), info=document.createElement('small');
      check.type='checkbox';check.checked=!!row.selected;check.disabled=!row.url;
      check.onchange=()=>{row.selected=check.checked;clearSheet();buttons();};
      row.label??=item.plan.mode==='off'?row.weight+' · 关闭':(item.plan.mode==='linked'?'联动 ':'模型权重 ')+row.weight;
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
        fill.type='button';fill.textContent='回填此权重';fill.onclick=()=>apply(item,row.weight);
        card.append(image);
        if(row.prompt_id)annotate(item,row,card);
        if(!item.archive&&!item.baseline&&item.plan.mode!=='off')card.append(fill);
      }else if(row.record)annotate(item,row,card);
      ui('Rows').append(card);
    }
    buttons();
  }
  const selected=()=>[viewing.original,...viewing.receipt.rows].filter(Boolean).filter(r=>r.selected&&r.url);
  function buttons(){
    const count=selected().length;
    ui('Compare').disabled=count!==2||!window.MediaShelf?.compareImages;
    ui('Sheet').disabled=count<2||count>4;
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
    if(rows.length<2||rows.length>4)return;
    if(rows.some(r=>!r.image.naturalWidth))return status('请等待图片加载完成，或刷新结果',true);
    const canvas=ui('Canvas'), cols=rows.length===4?2:rows.length;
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
  ui('Open').onclick=ui('New').onclick=()=>start();
  ui('Recent').onclick=()=>{
    if(!recent||busy)return;
    baseline=recent.baseline;reset();showReceipt(recent);dialog.showModal();refresh(recent,true);
  };
  ui('Close').onclick=()=>dialog.close();
  dialog.onclose=()=>{baseline=null;reset();};
  dialog.oncancel=e=>{if(busy)e.preventDefault();};
  ui('Preview').onclick=inspect;ui('Submit').onclick=submit;
  mode.onchange=entry.onchange=weights.oninput=reset;
  ui('Refresh').onclick=()=>refresh(viewing,true);
  ui('Compare').onclick=()=>window.MediaShelf.compareImages(selected().map(r=>({
    kind:'image',external:true,relative:r.label,url:r.url
  })));
  ui('Sheet').onclick=sheet;
  ui('Download').onclick=()=>{
    ui('Canvas').toBlob(blob=>{
      if(!blob)return status('拼图生成失败，请重试',true);
      const a=document.createElement('a');
      a.href=URL.createObjectURL(blob);a.download='BridgeStudio-LoRA.png';a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    },'image/png');
  };
  document.addEventListener('visibilitychange',()=>{if(viewing&&!document.hidden)schedule(viewing);});
})();
