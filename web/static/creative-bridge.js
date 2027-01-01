/* Same-origin request channel for the active workshop only. */
(function(){
  'use strict';
  let ticket='', snapshot='', generation=-1, stackPreview, outfitPreview;
  function transferredTrigger(trigger){
    const words=list=>Array.isArray(list)&&list.length<=128&&list.every(word=>
      typeof word==='string'&&word.trim()&&word.length<=256&&!/[,，\r\n\0]/.test(word));
    if(!trigger||typeof trigger!=='object'||Object.keys(trigger).some(k=>!['enabled','words','disabled'].includes(k))||
       (trigger.enabled!==undefined&&typeof trigger.enabled!=='boolean')||!words(trigger.words)||!words(trigger.disabled)||
       trigger.disabled.some(word=>!trigger.words.includes(word)))throw Error('LoRA 触发词无效，请重新读取');
    return {enabled:trigger.enabled===true,words:[...trigger.words],disabled:[...trigger.disabled]};
  }
  const activeFrame=()=>document.getElementById('panelFrame');
  // 自定义反向槽在普通参数区或提示词分段中，标准槽使用专用控件。
  function negativeField(detail,variant){
    const key=detail.negative_slot||'negative';
    const fields=detail.fields.filter(f=>f.key===key);
    if(fields.length!==1||key===detail.prompt_slot)return null;
    const field=fields[0];
    if(field.hidden||field.virtual||!fieldVisibleInVariant(field,variant)||
       !['text','textarea','string'].includes(field.type||'text'))return null;
    const target=f=>{
      const branch=variant&&f.targets?.[variant];
      return [String(branch?.node||f.node||''),branch?.input||f.input];
    };
    const [node,port]=target(field);
    if(!node||!port||detail.fields.some(other=>{
      if(other===field||other.virtual||!fieldVisibleInVariant(other,variant))return false;
      const [otherNode,otherPort]=target(other);
      return node===otherNode&&port===otherPort;
    }))return null;
    const control=key==='negative'?document.getElementById('negative'):fieldFor(key);
    if(!control||control.hidden||control.disabled||control.dataset.fixed==='1'||
       control.closest('[data-fkey][hidden]'))return null;
    return {control,target:[key,node,port]};
  }
  function characterTarget(preview,instance){
    const detail=state.detail, key=state.loraActiveKey;
    const variant=currentVariant(detail), fields=visibleLoraFields(detail);
    const group=preview.content.loraDrafts?.[key];
    const field=fields.find(item=>item.key===key);
    if(!field || field.hidden || field.lora_model_only || field.lora_error || !group || group.active===false ||
       state.loraDetail!==detail || state.loraTarget!==loraTarget(field,variant) || group.target!==state.loraTarget)
      throw Error('请在创作台选择已启用且可调模型和 CLIP 双权重的 LoRA 组');
    const target=JSON.parse(state.loraTarget);
    const [,node,input]=target;
    if(loraFieldError(detail,{...field,node,input}) || fields.some(other=>{
      const [,n,port]=JSON.parse(loraTarget(other,variant));
      return field!==other && n===node && port===input;
    }))throw Error('LoRA 映射重复或不可用，请核对当前变体');
    const bases=detail.fields.filter(item=>!item.hidden && fieldVisibleInVariant(item,variant) &&
      ['ckpt_name','checkpoint_name','unet_name','diffusion_model','model_name'].includes(item.input));
    const base=bases.length===1?bases[0]:bases.find(item=>item.key===key+'_unet');
    const model=base && (preview.content.params[base.key] || base.default);
    return {instance,key,target,label:field.label||key,stack:checkedLoraStack(group.stack),
      model:typeof model==='string'?model:''};
  }
  function selectedInstance(){
    const picker=document.getElementById('instanceSel');
    return picker && !picker.disabled ? picker.value : '';
  }
  function characterPatch(preview,instance,additions){
    if(!instance || selectedInstance()!==instance)throw Error('实例已变化，请重新选择角色');
    const {key}=characterTarget(preview,instance);
    if(!Array.isArray(additions))throw Error('请重新确认角色 LoRA');
    return additions.length?{ loraDrafts:{[key]:{append:additions}} }:{};
  }
  function applyOutfit(preview,source,positive,negative,patch={}){
    const draft=window.MimiDraft;
    draft.checkPreview(preview);
    const target=negativeField(state.detail,currentVariant(state.detail));
    if(negative && !target)throw Error('当前模式没有唯一可写的反向提示词字段，请核对工作流');
    const last=preview.content.wardrobe;
    const restore=target && last?.negative && last.negative===target.control.value && last.slot===target.target[0];
    const before=restore?last.before:target?.control.value;
    const params=mappedPrompts({positive,negative:negative || (restore?before:undefined)});
    const wardrobe={...source};
    const targetId=document.getElementById('instanceSel')?.value;
    if(targetId)wardrobe.target=targetId;
    if(negative)Object.assign(wardrobe,{negative,before,slot:target.target[0]});
    draft.apply({params,wardrobe,...patch},preview);
    toast('已回填角色服装，可撤回');
  }
  const wardrobeOpen=document.getElementById('wardrobeOpen');
  if(wardrobeOpen)wardrobeOpen.onclick=async()=>{
    const bus=window.agentBridgePanels;
    if(wardrobeOpen.disabled || wardrobeOpen.hidden || !bus?.localAdmin?.())return;
    wardrobeOpen.disabled=true;
    const turn=bus.generation(), instance=document.getElementById('instanceSel')?.value;
    const current=()=>bus.localAdmin() && !wardrobeOpen.hidden && turn===bus.generation() &&
      !state.sending && !state.loading && instance===document.getElementById('instanceSel')?.value;
    const popup=document.createElement('dialog');
    try{
      if(!current() || !state.detail?.prompt_slot)throw Error('请先选择带有正向输入的工作流');
      const preview=window.MimiDraft.snapshot();
      const [module,data]=await Promise.all([import('/plugin/creative_studio/wardrobe.js'),post('/api/creative_studio/wardrobe')]);
      if(!current())throw Error('工作流或面板已变化，请重新选衣');
      const saved=preview.content.wardrobe;
      popup.className='plugin-detail-dialog';
      popup.setAttribute('aria-label','角色服装');
      const close=document.createElement('button'), root=document.createElement('div');
      close.type='button';close.textContent='关闭';close.onclick=()=>popup.close();
      popup.append(close,root);
      popup.onclose=()=>popup.remove();
      module.mountWardrobe(root,{...data,actorId:saved?.actorId,initial:saved?.look,
        actions:({actor,look,positive,negative,loraLinks})=>[{
          title:'穿戴到当前草稿',primary:true,async run(){
            const question=['写入 '+state.wf+' 的本次草稿？将替换正向正文和本次提供的反向词。'];
            let review,tools;
            if(loraLinks){
              tools=await import('/plugin/creative_studio/character-loras.js');
              review=await tools.review(characterTarget(preview,instance),[loraLinks],data.rev);
              question.push(...review.summary,...review.plans[0].messages);
            }
            if(!popup.open || !current())throw Error('工作流或面板已变化，请重新选衣');
            window.MimiDraft.checkPreview(preview);
            if(!confirm(question.join('\n')))return;
            if(review)await tools.recheck(review);
            else await post('/api/creative_studio/wardrobe',{rev:data.rev});
            if(!popup.open || !current())throw Error('工作流或面板已变化，请重新选衣');
            const patch=review?characterPatch(preview,instance,review.plans[0].additions):{};
            applyOutfit(preview,{actorId:actor.id,rev:data.rev,look},positive,negative,patch);
            popup.close();
          }
        }]});
      document.body.append(popup);
      popup.showModal();
    }catch(error){popup.remove();toast(error.message);}
    finally{wardrobeOpen.disabled=false;}
  };
  // A replaced workflow document needs a snapshot. A parked one still owns its live draft.
  const drafts=new Map();
  let transfer=null, cursor=null;
  function active(doc){
    const bus=window.agentBridgePanels;
    if(!doc||!bus?.localAdmin?.()||doc!==activeFrame()?.contentDocument)return '';
    const id=bus.current();
    if(!['toolflow','creative_studio'].includes(id)||doc.location.pathname!=='/plugin/'+id+'/')return '';
    return id;
  }
  const workflow={
    available(doc){
      const source=active(doc);
      if(!source)return false;
      const other=source==='toolflow'?'creative_studio':'toolflow';
      return window.agentBridgePanels.list().some(panel=>panel.id===other);
    },
    beforeOpen(dest,retained){
      transfer=null;
      const frame=activeFrame();
      if(dest!=='creative_studio'||active(frame?.contentDocument)!=='toolflow')return;
      const saved=frame.contentWindow.ToolflowCreative?.snapshot?.();
      if(!saved)return;
      if(!retained)drafts.set(saved.workflow,structuredClone(saved.draft));
      cursor={...cursor,workflow:saved.workflow};
    },
    send(doc,data,draft){
      const source=active(doc),bus=window.agentBridgePanels;
      if(!source)throw Error('请在本机管理员窗口重新打开面板');
      const dest=source==='toolflow'?'creative_studio':'toolflow';
      const copy=structuredClone({data,draft});
      if(!bus.open(dest))throw Error('目标插件不可用，请检查插件设置');
      if(source==='creative_studio')cursor=copy.draft;
      transfer={dest,generation:bus.generation(),data:copy.data};
    },
    cursor(doc){
      if(active(doc)!=='creative_studio')return null;
      const saved=cursor;
      cursor=null;
      return saved;
    },
    take(doc){
      if(!transfer||active(doc)!==transfer.dest)return null;
      const {generation,data}=transfer;
      transfer=null;
      // One load event can occur between open() and plugin initialization.
      return window.agentBridgePanels.generation()<=generation+1?data:null;
    },
    restore(doc,id){
      if(active(doc)!=='toolflow'||!drafts.has(id))return null;
      const draft=drafts.get(id);
      drafts.delete(id);
      return draft;
    }
  };
  let pending='';
  function deliver(){
    if(!pending||window.agentBridgePanels?.current()!=='creative_studio')return;
    activeFrame().contentWindow.postMessage({type:'creative.mode',mode:pending},location.origin);pending='';
  }
  window.BridgeWorkshop={workflow,instance:selectedInstance,open(mode){
    pending=mode;
    if(!window.agentBridgePanels?.open('creative_studio')){pending='';return false;}
    if(activeFrame()?.contentWindow.resumeWorkflow)deliver();
    return true;
  }};
  window.addEventListener('message',e=>{
    if(e.origin===location.origin&&e.source===activeFrame()?.contentWindow&&e.data?.type==='creative.ready')deliver();
  });
  window.addEventListener('message',async event=>{
    const bus=window.agentBridgePanels, m=event.data;
    const frame=activeFrame();
    if(!frame || !bus || bus.current()!=='creative_studio' || event.origin!==location.origin ||
       event.source!==frame.contentWindow || frame.contentWindow.location.pathname!=='/plugin/creative_studio/' ||
       m?.type!=='bridge.request' || !['creative.inspect','creative.fill','creative.choose','creative.lora','creative.current','creative.jobs'].includes(m.action)) return;
    function reply(data,error){
      event.source.postMessage({type:'bridge.reply',id:m.id,ok:!error,data,error},location.origin);
    }
    try {
      if(m.action==='creative.jobs'){
        if(!bus.openTab('queue'))throw Error('任务中心暂不可用，请检查队列插件');
        return reply({ok:true});
      }
      if(!bus.localAdmin?.())throw Error('请在本机管理员窗口重新打开面板');
      if(m.action==='creative.current')return reply({workflow:state.wf});
      if(state.loading||state.sending)throw Error('当前工作流正忙，请稍候');
      if(m.action==='creative.choose'){
        if(typeof m.workflow!=='string'||![...document.querySelectorAll('#wfChips .chip')].some(x=>x.dataset.id===m.workflow))
          throw Error('请刷新可用工作流');
        const gen=bus.generation();
        await selectWf(m.workflow);
        if(gen!==bus.generation()||bus.current()!=='creative_studio')return;
        if(state.wf!==m.workflow)throw Error('切换工作流失败');
        return reply({workflow:state.wf});
      }
      const slot=state.detail?.prompt_slot;
      const input=state.detail?.fields?.find(f=>f.key===slot);
      const variant=currentVariant(state.detail);
      if(!state.wf || !slot || !input || input.hidden || !fieldVisibleInVariant(input,variant) ||
        document.getElementById('positive').disabled) throw Error('请先在创作台选择有正向输入的工作流');
      const negative=negativeField(state.detail,variant);
      const negativeTarget=negative?.target||null;
      const instance=document.getElementById('instanceSel')?.value;
      const applied=typeof draftLinks!=='undefined'?draftLinks.applied:undefined;
      const params=collectParams(), current=JSON.stringify([state.wf,slot,variant,negativeTarget,params,instance,applied]);
      if(m.action==='creative.inspect'){
        const stack=state.loraStack?checkedLoraStack(state.loraStack):null;
        stackPreview=m.editStack ? window.MimiDraft.snapshot() : null;
        outfitPreview=m.wardrobe || m.characterLoras ? {draft:window.MimiDraft.snapshot(),
          instance:document.getElementById('instanceSel')?.value,characterLoras:!!m.characterLoras,doc:frame.contentDocument} : null;
        const characterLoras=m.characterLoras?characterTarget(outfitPreview.draft,outfitPreview.instance):undefined;
        stack?.forEach((row,i)=>{
          const {version}=state.loraStack[i];
          if(version)row.version=version;
        });
        ticket=crypto.randomUUID();snapshot=current;generation=bus.generation();
        return reply({ticket,workflow:state.wf,slot,params,online:typeof launcher!=='undefined'&&launcher.online,
          negative:!!negative,negativeTarget,...(applied?.length?{applied}:{}),
          stack,stackName:state.loraActiveKey,characterLoras});
      }
      if(!ticket || m.ticket!==ticket || snapshot!==current || generation!==bus.generation()) throw Error('创作台草稿有变化，请重新确认');
      if(m.action==='creative.lora'){
        window.MimiDraft.checkPreview(stackPreview);
        const fields=visibleLoraFields(state.detail),variant=currentVariant(state.detail);
        const f=fields.find(x=>x.key===state.loraActiveKey);
        if(!f||f.hidden||state.loraDetail!==state.detail||!Array.isArray(state.loraStack)||
           state.loraTarget!==loraTarget(f,variant)||state.loraDrafts?.[f.key]?.target!==state.loraTarget)
          throw Error('当前变体没有可编辑的 LoRA 栈');
        const [,node,inputName]=JSON.parse(state.loraTarget);
        if(loraFieldError(state.detail,{...f,node,input:inputName})||fields.some(other=>{
          const [,otherNode,otherInput]=JSON.parse(loraTarget(other,variant));
          return other!==f&&otherNode===node&&otherInput===inputName;
        }))throw Error('LoRA 映射重复或不可用，请核对当前变体');
        const entries=checkedLoraStack(m.items);
        window.DraftTools?.checkLocks({loraDrafts:{[f.key]:true}});
        if(!Array.isArray(m.origins)||m.origins.length!==entries.length)throw Error('请重新读取 LoRA 栈');
        let replacement;
        if(m.group!==undefined){
          if(!m.group||typeof m.group!=='object'||Array.isArray(m.group)||
             Object.keys(m.group).some(key=>!loraMetadataKeys.includes(key))||m.origins.some(index=>index!==null))
            throw Error('请重新读取 LoRA 分组');
          replacement=loraGroupMetadata(m.group);
          if(f.lora_model_only&&entries.length&&(Object.keys(replacement).length||m.items.some(row=>row.version)))
            throw Error('请选择能调节 CLIP 权重的 LoRA 组');
        }
        // Indices refer to the inspected stack, before deletions. New and renamed rows have no origin.
        const used=new Set();
        entries.forEach((item,i)=>{
          const index=m.origins[i], version=m.items[i].version;
          if(index===null){
            if(version)item.version=version;
            if(replacement&&Object.hasOwn(m.items[i],'trigger'))item.trigger=transferredTrigger(m.items[i].trigger);
            return;
          }
          const old=state.loraStack[index];
          if(!Number.isInteger(index)||used.has(index)||old?.name!==item.name||old.version!==version)
            throw Error('LoRA 来源有变化，请重新读取');
          used.add(index);
          if(old.version)item.version=old.version;
          if(old.trigger)item.trigger=structuredClone(old.trigger);
        });
        ticket='';stackPreview=null;
        saveUndo();
        if(replacement){
          const groups=state.loraDrafts;
          groups[f.key]={...loraExtensions(groups[f.key]),...replacement};
          renderLoraSelector(state.detail);
        }
        state.loraStack=entries;state.loraDirty=true;
        renderLoraEditor();keepDraft();return reply({ok:true});
      }
      ticket='';stackPreview=null;
      if(typeof m.text!=='string'||typeof m.negative!=='string') throw Error('提示词格式无效');
      const project={};
      if(m.character?.actorId)project.character={...m.character,target:instance};
      if(m.creativePage?.page)project.creativePage={...m.creativePage,target:instance};
      if(m.characterLoras || outfitPreview?.characterLoras){
        const preview=outfitPreview;
        outfitPreview=null;
        if(!preview?.characterLoras || !m.characterLoras || preview.doc!==frame.contentDocument)
          throw Error('角色或面板已变化，请重新确认');
        const patch=characterPatch(preview.draft,preview.instance,m.characterLoras.additions);
        if(m.wardrobe)applyOutfit(preview.draft,m.wardrobe,m.text,m.negative,patch);
        else {
          if(m.negative.trim() && !negative)throw Error('当前模式没有唯一可写的反向提示词字段，请核对工作流');
          const params=mappedPrompts({positive:m.text,negative:m.negative.trim()?m.negative:undefined});
          window.MimiDraft.apply({params,...project,...patch},preview.draft);
          toast('已回填本次草稿，可撤回');
        }
        reply({ok:true});bus.openTab('gen');return;
      }
      if(m.wardrobe){
        const preview=outfitPreview, turn=generation;
        outfitPreview=null;
        if(!preview || !Number.isSafeInteger(m.wardrobe.rev))throw Error('请重新确认服装来源');
        await post('/api/creative_studio/wardrobe',{rev:m.wardrobe.rev});
        if(turn!==bus.generation() || active(frame.contentDocument)!=='creative_studio' ||
           preview.instance!==document.getElementById('instanceSel')?.value)
          throw Error('工作流或面板已变化，请重新选衣');
        applyOutfit(preview.draft,m.wardrobe,m.text,m.negative);
        reply({ok:true});bus.openTab('gen');return;
      }
      outfitPreview=null;
      const replace=m.negative.trim()!=='';
      if(replace&&!negative)throw Error('当前模式没有唯一可写的反向提示词字段，请核对工作流');
      const prompts=mappedPrompts({positive:m.text,negative:replace?m.negative:undefined});
      if(Object.keys(project).length){
        window.MimiDraft.apply({params:prompts,...project},window.MimiDraft.snapshot());
        reply({ok:true});bus.openTab('gen');toast('已回填本次草稿，可撤回');return;
      }
      window.DraftTools?.checkLocks({params:prompts});
      saveUndo();
      if(typeof draftLinks!=='undefined'){
        delete draftLinks.wardrobe;
        window.WorkReferences?.bind(draftLinks,{params:prompts},null,slot);
      }
      document.getElementById('positive').value=prompts[slot];
      if(replace){
        setField(negative.control,prompts[negativeTarget[0]]);
        setEmptyNegative();
      }
      keepDraft();window.StudioEdits?.render(); reply({ok:true}); bus.openTab('gen'); toast('已回填本次草稿，可撤销');
    }catch(e){reply(null,e.message);}
  });
})();
