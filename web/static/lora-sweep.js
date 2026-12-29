// One open experiment, plus the most recent receipt while this page stays loaded.
(()=>{
  'use strict';
  const ui=id=>document.getElementById('sweep'+id);
  const dialog=ui('Dialog'), entry=ui('Entry'), weights=ui('Weights');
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
       !values.every(Number.isFinite)||new Set(values).size!==values.length)
      throw Error('请输入 2 至 8 个不同的数值，用逗号或空格分隔');
    return values.sort((a,b)=>a-b);
  }
  function capture(index,values){
    const key=state.loraActiveKey, d=state.detail;
    const field=visibleLoraFields(d).find(f=>f.key===key);
    if(!field||state.loading||state.loraTarget!==loraTarget(field,currentVariant(d)))
      throw Error('当前 LoRA 组已变化，请重新打开对照');
    const stack=checkedLoraStack(state.loraStack);
    if(!stack[index]?.active)throw Error('请选择已启用的 LoRA');
    const params=collectParams(true);
    if(d.prompt_slot&&!params[d.prompt_slot]&&!params.__studio_words?.length)throw Error('请先填写画面描述');
    params[key]=stack;
    return {workflow:state.wf,params,key,index,weights:values};
  }
  function matches(item){
    const p=item.plan;
    return item.selection===selection&&item.instance===$('#instanceSel')?.value&&
      JSON.stringify(p)===JSON.stringify(capture(p.index,p.weights));
  }
  function setBusy(value){
    busy=value;
    for(const id of ['Preview','Submit','Entry','Weights','New','Refresh'])ui(id).disabled=value;
  }
  function clearSheet(){
    ui('Export').hidden=true;
    ui('Canvas').width=0;
  }
  function reset(){
    revision++;preview=null;viewing=null;clearTimeout(timer);
    ui('Summary').hidden=ui('Submit').hidden=ui('Actions').hidden=true;
    ui('Form').hidden=false;
    ui('Rows').replaceChildren();clearSheet();status();
  }
  function start(){
    if(busy||state.sending)return;
    reset();entry.replaceChildren();
    (state.loraStack||[]).forEach((x,i)=>{
      if(x.active)entry.add(new Option((i+1)+' · '+x.name,String(i)));
    });
    if(!entry.options.length){
      if(dialog.open)status('请先在当前组启用一个 LoRA',true);
      else toast('请先在当前组启用一个 LoRA');
      return;
    }
    if(!dialog.open)dialog.showModal();
  }
  function summary(s){
    const lines=[s.workflow+' · '+s.instance+' · '+s.name+' · #'+s.node,
      '模型 '+s.original+' → '+s.weights.join(' / ')+'　·　CLIP '+(s.clip??'未连接'),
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
      const plan=capture(Number(entry.value),parseWeights(weights.value));
      const item={plan,selection,instance:$('#instanceSel')?.value};
      setBusy(true);status('正在逐项核对最终工作流…');
      item.summary=await call({action:'preview',plan});
      if(rev!==revision||!dialog.open)return;
      if(!matches(item))throw Error('草稿已变化，请重新预览');
      preview=item;summary(item.summary);
      status('已核对，只有所选模型权重可变。提交前会检查整批节点、模型与输入。');
      ui('Submit').hidden=false;
      ui('Submit').textContent='整批预检并提交 '+plan.weights.length+' 个任务';
    }catch(e){if(rev===revision)status(e.message,true);}
    finally{setBusy(false);}
  }
  function apply(item,weight){
    try{
      if(state.sending||!matches(item))throw Error('创作台已变化，为避免覆盖，请手动填写权重 '+weight);
      saveUndo();
      state.loraStack[item.plan.index].strength=weight;
      state.loraDirty=true;renderLoraEditor();keepDraft();
      dialog.close();toast('模型权重已填入草稿 · 可撤回');
    }catch(e){status(e.message,true);}
  }
  function showReceipt(item){
    viewing=item;ui('Form').hidden=true;ui('Actions').hidden=false;
    summary(item.summary);ui('Rows').replaceChildren();clearSheet();
    const receipt=item.receipt;
    status(receipt.message||'每项展示首张图片。勾选两张对比，勾选 2 至 4 张制作拼图。',!!receipt.message);
    for(const row of receipt.rows){
      const card=document.createElement('article'), head=document.createElement('label');
      const check=document.createElement('input'), info=document.createElement('small');
      check.type='checkbox';check.checked=!!row.selected;check.disabled=!row.url;
      check.onchange=()=>{row.selected=check.checked;clearSheet();buttons();};
      head.append(check,'模型权重 '+row.weight);
      info.textContent=(row.status==='done'&&!row.url?'已完成，暂无图片':labels[row.status]||'待核对')+
        (row.prompt_id?' · '+row.prompt_id:'');
      card.append(head,info);
      if(row.url){
        const image=document.createElement('img');
        image.alt='模型权重 '+row.weight;image.src=row.url;
        image.onerror=()=>{info.textContent='图片暂不可用 · '+row.prompt_id;};
        row.image=image;
        const fill=document.createElement('button');
        fill.type='button';fill.textContent='回填此权重';fill.onclick=()=>apply(item,row.weight);
        card.append(image,fill);
      }
      ui('Rows').append(card);
    }
    buttons();
  }
  const selected=()=>viewing.receipt.rows.filter(r=>r.selected&&r.url);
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
          ||ui('Rows').children.length!==before.length)showReceipt(item);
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
    const w=800,h=800,label=66;
    canvas.width=cols*w;canvas.height=Math.ceil(rows.length/cols)*(h+label);
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#151a21';ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle='#f4f6fa';ctx.font='500 30px sans-serif';ctx.textAlign='center';
    rows.forEach(({image,weight},i)=>{
      const x=i%cols*w,y=Math.floor(i/cols)*(h+label);
      const scale=Math.min((w-24)/image.naturalWidth,(h-24)/image.naturalHeight);
      const dw=scale*image.naturalWidth,dh=scale*image.naturalHeight;
      ctx.drawImage(image,x+(w-dw)/2,y+(h-dh)/2,dw,dh);
      ctx.fillText('模型权重  '+weight,x+w/2,y+h+36);
    });
    ui('Export').hidden=false;ui('Export').scrollIntoView({block:'nearest'});
  }
  ui('Open').onclick=start;
  ui('New').onclick=start;
  ui('Recent').onclick=()=>{
    if(!recent||busy)return;
    reset();showReceipt(recent);dialog.showModal();refresh(recent,true);
  };
  ui('Close').onclick=()=>dialog.close();
  dialog.onclose=()=>{reset();};
  dialog.oncancel=e=>{if(busy)e.preventDefault();};
  ui('Preview').onclick=inspect;ui('Submit').onclick=submit;
  entry.onchange=weights.oninput=reset;
  ui('Refresh').onclick=()=>refresh(viewing,true);
  ui('Compare').onclick=()=>window.MediaShelf.compareImages(selected().map(r=>({
    kind:'image',external:true,relative:'模型权重 '+r.weight,url:r.url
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
