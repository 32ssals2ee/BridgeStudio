'use strict';
const commandGlyphs=new Map(Object.entries({
  写词:'pen-line',构图:'box',区域:'frame',分镜:'panels-top-left',反推:'scan-eye',资料:'panel-left',AI:'panel-right',工作流:'workflow',
  设置:'settings-2',历史:'history',出图记录:'images',导入:'upload',导出:'download',复制:'copy',附件:'paperclip',
  '＋':'plus','×':'x','···':'ellipsis','⋯':'ellipsis','↑':'arrow-up','↓':'arrow-down',锁定:'lock-keyhole-open',已锁定:'lock-keyhole',
  翻译:'languages',润色:'wand-sparkles',重发:'rotate-ccw',停止:'square',发送:'send',改稿:'sparkles',重命名:'pencil',
  '＋ 分段':'plus',合并:'merge',拆分:'split',抽镜头:'dice-5',刷新:'refresh-cw',写入创作台:'bring-to-front',
  本页出图:'arrow-right',删除:'trash-2',图库选图:'image',导入图片:'upload',保存:'save',待审:'check',全屏:'maximize-2',退出全屏:'minimize-2',
  '3D 构图':'box',提取镜头:'camera',转区域:'frame',保存场景:'save',撤销:'undo-2',重做:'redo-2'
}));
const quietTools=new Set(['资料','AI','设置','历史','导入','导出','复制','＋','×','···','⋯','↑','↓','锁定','已锁定','附件','重发','重命名','刷新','全屏','退出全屏','撤销','重做']);
function glyph(name){
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('class','glyph');svg.setAttribute('aria-hidden','true');
  for(const [tag,attrs] of StudioIcons[name]||[]){
    const n=document.createElementNS(ns,tag);
    for(const [key,val] of Object.entries(attrs))n.setAttribute(key,val);
    svg.append(n);
  }
  return svg;
}
function dressButton(b,t,label){
  if(b.classList.contains('line'))return;
  const icon=commandGlyphs.get(t);
  if(!icon||!StudioIcons[icon])return;
  const titles={锁定:'锁定段落或选区',已锁定:'解锁段落',资料:'显示或隐藏资料',AI:'显示或隐藏对话',历史:'历史版本',设置:'AI 设置',附件:'添加附件'};
  b.setAttribute('aria-label',t);b.title=titles[t]||label;
  if(quietTools.has(t)||t==='润色'||t==='翻译'){b.classList.add('iconOnly');b.replaceChildren();}
  b.prepend(glyph(icon));
}
async function discoverCreativeTools(data){
  let available=data?.previzAvailable;
  if(typeof available!=='boolean'){
    const panels=await BridgeSDK.api('/api/plugins');
    available=(panels.panels||panels.plugins?.flatMap(v=>v.panels||[])||[]).some(x=>x.id==='previz');
  }
  S.pre={available,ticket:M.id(),ready:false};
  bridge.on('creative.mode',m=>{if(m.mode==='构图'&&S.pre.available)switchMode('构图');});
  installResize();
}
function installResize(){
  for(const [name,side] of [['left',1],['right',-1]]){
    const grip=el('div','sizer '+name);grip.setAttribute('role','separator');grip.tabIndex=0;
    const set=w=>document.body.style.setProperty('--'+name+'-size',M.clamp(w,195,435)+'px');
    grip.onpointerdown=e=>{
      const old=$(name).offsetWidth;
      grip.setPointerCapture(e.pointerId);
      grip.onpointermove=ev=>set(old+(ev.clientX-e.clientX)*side);
      grip.onlostpointercapture=()=>grip.onpointermove=null;
    };
    grip.ondblclick=()=>document.body.style.removeProperty('--'+name+'-size');
    grip.onkeydown=e=>{if(e.key==='ArrowRight'||e.key==='ArrowLeft')set($(name).offsetWidth+side*(e.key==='ArrowRight'?15:-15));};
    $(name)[name==='left'?'after':'before'](grip);
  }
}
function switchMode(t){
  if(S.mode==='构图'&&S.pre?.active)sceneRequest('scene.flush');
  S.mode=t;S.picked=null;render();
}
function sceneRequest(type,extra={}){
  const a=S.pre;
  if(!a.frame?.contentWindow||!a.ready)return;
  a.frame.contentWindow.postMessage({type,page:a.active,ticket:a.ticket,...extra},location.origin);
}
function loadScenePage(){
  const a=S.pre;
  if(!a.ready||a.loading||a.current===S.p)return;
  a.loading=S.p;
  a.frame.style.visibility='hidden';
  sceneRequest('scene.load',{page:S.p.id,project:S.p.scene||null});
}
function syncSceneDesk(){
  const active=S.mode==='构图',a=S.pre,desk=$('sceneDesk');
  document.body.classList.toggle('sceneMode',active);
  desk.hidden=!active;
  if(!active)return;
  if(!a.frame){
    const frame=el('iframe','integrated');a.frame=frame;
    frame.title='构图预演';
    frame.referrerPolicy='no-referrer';
    frame.src='/plugin/previz/?creative='+a.ticket;
    const fail=()=>{if(!a.ready&&S.mode==='构图')notify('构图预演不可用，请检查插件状态');};
    frame.onerror=fail;setTimeout(fail,7000);
    const capture=what=>{
      if(!a.ready||a.loading||a.current!==S.p)throw Error('正在载入本页场景');
      a.capture={what,page:S.p};
      sceneRequest('scene.capture',{width:S.p.width||1024,height:S.p.height||1536});
    };
    const full=btn('全屏',()=>{if(document.fullscreenElement)document.exitFullscreen();else return desk.requestFullscreen();});
    desk.append(row(hint('构图预演'),el('span','grow'),btn('保存场景',()=>sceneRequest('scene.flush')),
      btn('提取镜头',()=>capture('text')),btn('转区域',()=>capture('layout'),'primary'),full),frame);
  }
  loadScenePage();
}
window.addEventListener('message',e=>{
  const a=S.pre,m=e.data;
  if(!a?.frame||e.source!==a.frame.contentWindow||e.origin!==location.origin||m?.ticket!==a.ticket)return;
  if(m.type==='scene.ready'){a.ready=true;loadScenePage();return;}
  if(m.type==='scene.error'){a.loading=null;a.capture=null;a.current=null;notify('场景载入或转换失败，已保留原稿');return;}
  if(m.type==='scene.loaded'&&a.loading?.id===m.page){
    a.active=m.page;a.current=a.loading;a.loading=null;
    a.frame.style.visibility='visible';
    if(a.current!==S.p)loadScenePage();
    return;
  }
  if(m.page!==a.active||!a.current||!S.doc.series.some(s=>s.pages.includes(a.current)))return;
  if(m.type==='scene.save'&&m.project?.scene&&JSON.stringify(m.project)!==JSON.stringify(a.current.scene)){
    a.current.scene=m.project;change('构图预演');return;
  }
  if(m.type==='scene.layout'&&a.capture?.page===S.p&&a.current===S.p&&S.mode==='构图'){
    const {what}=a.capture;a.capture=null;
    if(what==='text')return addText(m.caption,'镜头');
    run(()=>{
      const incoming=M.importLayout(m.layout,S.p);
      const keep=S.p.boxes.filter(x=>!x.fromScene||x.locked);
      const boxes=incoming.boxes.filter(x=>!keep.some(k=>k.fromScene&&k.title===x.title));
      if(!boxes.length)throw Error('画面内没有可更新的区域');
      for(const x of boxes){
        const old=S.p.boxes.find(k=>k.fromScene&&k.title===x.title);
        x.fromScene=true;x.text=old?.text||x.text||x.title;
      }
      S.p.boxes=keep.concat(boxes);S.p.width=incoming.width;S.p.height=incoming.height;
      switchMode('区域');change('构图转区域');
    })();
  }
});
function unifiedAssets(){
  const sources=['抽取器','画风档案','提示词预设','LoRA 预设'];
  const root=el('div','unified'),status=hint(''),items=div(),footer=div();
  const cache=new Map();
  const titleOf=data=>String(data.name||data.title||data.preview||data.id);
  let library,request,timer;
  const filter=field('','检索名称、画风或关键词',value=>search(value.trim()?250:0),'search');
  filter.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)search();};
  const type=select([['','全部来源'],...sources],'',()=>search(),'素材来源');
  function cancel(){
    clearTimeout(timer);
    request?.abort();
  }
  S.cancelAssetSearch=cancel;
  function search(delay=0){
    cancel();
    request=new AbortController();
    const {signal}=request;
    const q=filter.value.trim(),names=type.value?[type.value]:sources;
    items.replaceChildren();
    footer.replaceChildren(btn('取消搜索',()=>{
      cancel();footer.replaceChildren();status.textContent='搜索已取消';
    }));
    status.textContent='正在读取…';
    if(delay)timer=setTimeout(()=>load(names,q,signal),delay);
    else return load(names,q,signal);
  }
  async function load(names,q,signal){
    const offline=[],seen=new Set(),first=[],needle=q.toLowerCase();
    let next,total,limited=false,selected;
    function add(name,data,title=titleOf(data)){
      let label=name;
      if(name==='抽取器'){
        const key=JSON.stringify([data.library_id,data.id]);
        if(seen.has(key))return;
        seen.add(key);
        label=[name,data.library_name||data.library_id,data.seq].filter(Boolean).join(' · ');
      }
      const button=btn(title,async()=>{
        if(signal.aborted)return;
        selected?.classList.toggle('active',false);
        selected=button;button.classList.toggle('active',true);
        S.assetDetail?.abort();
        const detail=new AbortController();
        S.assetDetail=detail;
        try{
          await assets(name,data,AbortSignal.any([signal,detail.signal]));
        }finally{
          if(S.assetDetail===detail)delete S.assetDetail;
        }
      },'line assetLine');
      button.append(hint(label));items.append(button);
    }
    function summary(){
      const notes=[items.children.length?items.children.length+' 项':'暂无匹配记录'];
      if(total!=null)notes.push('抽取器 '+seen.size+' / '+total);
      if(offline.length)notes.push(offline.length+' 个来源未加载：'+offline.join('、')+'，请检查连接后刷新');
      if(limited)notes.push('画风档案仅显示前 500 项，请按文件名或关键词缩小范围');
      status.textContent=notes.join(' · ');
      footer.replaceChildren();
      if(next!=null)footer.append(btn('加载更多抽取器条目',more,'line'));
    }
    async function more(){
      const cursor=next;
      if(cursor==null||signal.aborted)return;
      const pageRequest=new AbortController();
      const pageSignal=AbortSignal.any([signal,pageRequest.signal]);
      next=null;
      footer.replaceChildren(btn('取消加载',()=>{
        pageRequest.abort();next=cursor;summary();
      }));
      try{
        const page=await assetSource('抽取器',{q,library,cursor,signal:pageSignal});
        if(pageSignal.aborted)return;
        for(const data of page.items)add('抽取器',data);
        next=page.next_cursor;total=page.total;
        summary();
      }catch(error){
        if(pageSignal.aborted)return;
        next=cursor;
        footer.replaceChildren(hint('抽取器加载失败：'+error.message),btn('重试',more));
      }
    }
    // Only complete small sources can be filtered locally. A capped archive needs a new server query.
    await Promise.all(names.map(async name=>{
      try{
        let page=cache.get(name);
        const remote=name==='抽取器'||(name==='画风档案'&&q&&(!page||page.limited));
        if(!page||remote){
          page=await assetSource(name,{q:remote?q:'',library,signal});
          if(signal.aborted)return;
          if(name==='抽取器'){
            library=page.library;next=page.next_cursor;total=page.total;
          }else if(!remote)cache.set(name,page);
        }
        if(name==='画风档案')limited=page.limited;
        for(const data of page.items){
          const title=titleOf(data);
          if(!remote&&needle&&![title,data.positive,data.text,data.preview].join(' ').toLowerCase().includes(needle))continue;
          first.push({name,data,title});
        }
      }catch(error){if(!signal.aborted)offline.push(name);}
    }));
    if(signal.aborted)return;
    first.sort((a,b)=>a.title.localeCompare(b.title,'zh'));
    for(const {name,data,title} of first)add(name,data,title);
    summary();
  }
  function refresh(){cache.clear();library=undefined;return search();}
  status.setAttribute('role','status');
  root.append(filter,row(type,btn('刷新',refresh)),status,items,footer);
  search();
  return root;
}

async function workflowPicker(preset=null,signal){
  let catalog,current;
  try{
    catalog=await BridgeSDK.api('/api/workflows');
    if(signal?.aborted)return;
    current=await bridge.request('creative.current',{});
  }catch(error){
    if(signal?.aborted)return;
    throw error;
  }
  if(signal?.aborted)return;
  const editor=div(),listing=el('div','pickerList');
  const query=field('','按名称或标识筛选工作流',paint,'search');
  const pick=async wf=>{
    const result=await bridge.request('creative.choose',{workflow:wf.id},15000);
    current.workflow=result.workflow;paint();await draft();
  };
  function paint(){
    const q=query.value.trim().toLowerCase();
    listing.replaceChildren(...catalog.workflows.filter(w=>[w.id,w.name].join(' ').toLowerCase().includes(q))
      .map(w=>btn(w.name||w.id,()=>pick(w),'line '+(w.id===current.workflow?'active':''))));
  }
  async function draft(){
    editor.replaceChildren();
    const info=await bridge.request('creative.inspect',{editStack:true});
    editor.append(el('strong','sub',info.workflow),hint('  ·  '+info.slot));
    if(!Array.isArray(info.stack)){
      editor.append(div(hint('此工作流没有可调的 LoRA 栈')));return;
    }
    // A preset replaces the group. Only edits of the inspected stack refer to target row indices.
    const incoming=Array.isArray(preset)?{rows:preset}:preset;
    const group={};
    if(incoming){
      for(const key of ['active','stage','order','version']){
        if(incoming[key]!==undefined)group[key]=incoming[key];
      }
      const source=Object.fromEntries(Object.entries(incoming.source||{}).filter(([,v])=>v!=null&&v!==''));
      if(Object.keys(source).length)group.source=source;
      const order=Number.isInteger(group.order)?'第 '+(group.order+1)+' 组':'';
      const label=[incoming.name,order,group.version,source.scope,source.recipe_id||source.resource_id,source.version];
      editor.append(row(check('启用本组 LoRA',group.active!==false,on=>group.active=on),hint(label.filter(Boolean).join(' · '))));
    }
    const stack=(incoming?incoming.rows:info.stack).map((x,i)=>({origin:incoming?null:i,...(x.version?{version:x.version}:{}),
      ...(incoming&&x.trigger?{trigger:x.trigger}:{}),
      name:x.name||'',strength:Number(x.strength??1),
      clipStrength:Number(x.clipStrength??x.clip_strength??x.strength??1),active:x.active!==false}));
    const rows=el('div','stackRows');
    const refresh=()=>rows.replaceChildren(...stack.map((x,i)=>{
      const weight=k=>{const v=field(x[k],k,n=>x[k]=n===''?null:Number(n),'number');v.step='.1';return v;};
      const version=hint(x.version||'');
      const name=field(x.name,'LoRA 文件名',v=>{
        if(v===x.name)return;
        x.name=v;x.origin=null;delete x.version;delete x.trigger;version.textContent='';
      });
      return row(check('',x.active,on=>x.active=on),div(name,version),
        weight('strength'),weight('clipStrength'),btn('×',()=>{stack.splice(i,1);refresh();},'','移除 LoRA'));
    }));
    refresh();editor.append(el('p','',info.stackName+' · LoRA / 模型权重 / 文本权重'),rows,
      row(btn('＋ LoRA',()=>{stack.push({name:'',strength:1,clipStrength:1,active:true});refresh();}),
      btn('应用到当前草稿',async()=>{
        const items=stack.map(({origin,...item})=>item);
        const origins=stack.map(x=>x.origin??null);
        await bridge.request('creative.lora',{ticket:info.ticket,items,origins,...(incoming?{group}:{})});
        modal.close();notify('已更新本次出图的 LoRA 栈');
      },'primary')));
  }
  dialog('工作流与 LoRA',query,listing,editor);paint();
  if(current.workflow)await draft();
}
