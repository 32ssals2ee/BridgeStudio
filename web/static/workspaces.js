/* One directory for built-in tabs and independently managed panel plugins. */
(function(root){
  'use strict';
  const sets=[
    ['工作流','toolflow',['workflow','toolflow','queue']],
    ['创作','gen',['gen','characters','creative_studio','extractor','previz']],
    ['素材','lora',['presets','tag_library','intake','prompts','style','lora_hub','lora']],
    ['成品','gal',['gal','activity']],
    ['管理','gear',['set','stat','gallery','model_hub','civitai_hub']],
    ['炼制','panel',[]]
  ];
  const categories=new Map();
  for(const [title,,keys] of sets){
    keys.forEach((key,rank)=>categories.set(key,{title,rank}));
  }
  const names=new Map(Object.entries({
    activity:'创作统计',set:'设置',presets:'提示词预设',characters:'角色库',
    gen:'创作台',creative_studio:'创作中心',previz:'构图预演',workflow:'工作流列表',toolflow:'工作流工具台',
    style:'参数配方',gal:'本地图库',tag_library:'素材中心',extractor:'测试中心',intake:'画风库',prompts:'提示词库',
    annotations:'收藏与标记',lora:'工作流默认 LoRA',lora_hub:'LoRA 模型库',civitai_hub:'Civitai',
    qqcollect:'群聊采集器',qqinbox:'AstrBot 收件箱',queue:'任务中心',stat:'运行状态'
  }));
  const words={gen:'创作台 生成 参数 预设 拖入 导入 LoRA 权重',toolflow:'导入 预检 JSON 联动',intake:'画风档案 参数配方 导入',prompts:'收藏提示词 例图 随机 重跑',gal:'收藏与标记 标签 筛选 排序 图片 文件夹 对比 分享 全屏 快捷键',stat:'ComfyUI 日志 显存 启动',queue:'任务记忆 进度 中断',qqcollect:'独立采集 QCE QQ',tag_library:'画师与图鉴 服装 姿势 场景 角色',extractor:'提示词工作台 抽取器 提示词提取 智能搭配 随机跑图 画风 衣橱 LoRA 底模 参数对照 AI 迭代 实验档案',lora:'默认 LoRA 与预设 权重',creative_studio:'AI 对话 小说 分镜 漫画'};
  words.set='开发者 主题 动效 联动 渲染 界面 插件 实例';
  words.workflow='登记 导入 配置';
  words.intake+=' 画风族 图片 例图 组合筛选 变种 对照生成';
  words.activity='创作日历 热力图 作品趋势 创作时段';
  words.characters='原创角色 OC 角色卡 人物 表情 服装 衣柜 形态';
  const isTraining=cap=>cap?.plugin && /^training[.].+/.test(cap.name);
  function directory(records,query='',{capabilities=[],localAdmin=false}={}){
    const ids=new Set(records.map(x=>x.key));
    const search=query.trim().toLowerCase();
    const providers=new Set();
    if(localAdmin===true){
      for(const cap of capabilities)if(isTraining(cap))providers.add(cap.plugin);
    }
    const groups=new Map(sets.map(([title,icon])=>[title,{title,icon,list:[]}]));
    for(const item of records){
      const {key}=item;
      if(key==='annotations'||(key==='style'&&ids.has('intake')))continue;
      if(!search && (item.button?.hidden || (key==='previz'&&ids.has('creative_studio'))))continue;
      const training=providers.has(key.split('.')[0]);
      const title=categories.get(key)?.title || (training?'炼制':'管理');
      if(search){
        const terms=[title,item.title,names.get(key),key,words[key]].join(' ');
        if(!terms.toLowerCase().includes(search))continue;
      }
      groups.get(title).list.push(item);
    }
    const rank=item=>categories.get(item.key)?.rank ?? categories.size;
    for(const group of groups.values())group.list.sort((a,b)=>rank(a)-rank(b));
    return [...groups.values()].filter(group=>group.list.length);
  }
  if(typeof module!=='undefined')module.exports={directory};
  if(!root?.document)return;
  const node=(tag,cls,txt='')=>{const n=document.createElement(tag);n.className=cls;n.textContent=txt;return n;};
  const symbol=name=>{
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use');
    svg.setAttribute('class','ico');svg.setAttribute('aria-hidden','true');use.setAttribute('href',name==='search'?'#st-search':'#bi-'+name);svg.append(use);return svg;
  };
  let nav,list,search,menu,expanded,phone,filter,opener,options=[],current;
  let snapshot, localAdmin=false, capabilities=[];
  const groups=query=>directory(options,query,{capabilities,localAdmin});
  const compactNav=root.matchMedia('(max-width:900px)');
  const small=()=>compactNav.matches;
  function mount(){
    nav=document.querySelector('nav');
    if(!nav||!nav.append)return false;
    nav.classList.add('organized');
    menu=node('div','toolDirectory');
    menu.id='toolDirectory';
    list=node('div','toolList');search=node('input','toolSearch');
    search.type='search';search.placeholder='查找工具';search.setAttribute('aria-label','查找工具');
    search.oninput=()=>paint();
    const field=node('label','toolFind');
    field.append(symbol('search'),search);
    menu.append(field,list);
    phone=node('div','toolDock');
    nav.append(menu,phone);
    const closeOutside=e=>{if(opener&&!nav.contains(e.target))close();};
    document.addEventListener('pointerdown',closeOutside);
    document.addEventListener('focusin',closeOutside);
    nav.addEventListener('keydown',e=>{
      if(e.key==='Escape'){
        e.preventDefault();
        const focus=opener || search;
        search.value='';close();paint();focus.focus();
      }else if(e.target===search && (e.key==='ArrowDown'||e.key==='Enter')&&!e.isComposing){
        e.preventDefault();
        const first=search.value.trim()
          ? list.querySelector(':scope > button, .toolEntry:not([hidden])')
          : list.querySelector('button');
        if(e.key==='Enter'&&search.value.trim())first?.click();
        else first?.focus();
      }
    });
    compactNav.addEventListener('change',()=>{close();paint();dock();});
    return true;
  }
  function close(){
    nav.classList.remove('directoryOpen');
    menu.inert=small();
    opener?.setAttribute('aria-expanded','false');
    opener=null;
  }
  function showDirectory(button,title){
    const same=button===opener;
    close();
    if(same)return;
    opener=button;
    opener.setAttribute('aria-expanded','true');
    filter=title;search.value='';
    menu.inert=false;
    nav.classList.add('directoryOpen');paint();
    (title ? list.querySelector('.toolEntry') : search)?.focus();
  }
  function choose(x){
    const searched=!!search.value;
    close();search.value='';
    if(x.key==='previz'&&options.some(r=>r.key==='creative_studio')){
      window.BridgeWorkshop?.open('构图');return;
    }
    const bus=root.agentBridgePanels;
    if(x.tab)bus.openTab(x.tab);else bus.open(x.key);
    if(searched&&x.tab==='set')document.querySelector('#settingsGroups button')?.click();
  }
  function dock(){
    phone.replaceChildren();
    for(const group of groups()){
      const b=node('button','dockButton',group.title);b.prepend(symbol(group.icon));
      b.setAttribute('aria-label',group.title);
      if(group.list.some(x=>current===x.key))b.classList.add('selected');
      if(group.list.length>1){
        b.setAttribute('aria-controls',menu.id);b.setAttribute('aria-expanded','false');
        b.onclick=()=>showDirectory(b,group.title);
      }else b.onclick=()=>choose(group.list[0]);
      phone.append(b);
    }
    const all=node('button','dockButton','查找');all.prepend(symbol('search'));
    all.setAttribute('aria-label','查找');
    all.setAttribute('aria-controls',menu.id);all.setAttribute('aria-expanded','false');
    all.onclick=()=>showDirectory(all,null);phone.append(all);
  }
  function paint(){
    list.replaceChildren();
    const needle=search.value.trim().toLowerCase();
    const machine=document.getElementById('machineTrigger');
    if(needle&&!machine.hidden&&'本机性能 监控 显存 内存 gpu cpu'.includes(needle)){
      const b=node('button','toolHeading','本机性能');
      b.prepend(symbol('stat'));
      b.onclick=()=>{close();search.value='';paint();machine.click();};
      list.append(b);
    }
    for(const [index,group] of groups(needle).entries()){
      const contains=group.list.some(x=>current===x.key);
      if(small()&&filter&&filter!==group.title&&!search.value)continue;
      const open=!!search.value||expanded===group.title||small();
      const head=node('button','toolHeading',group.title);
      head.prepend(symbol(group.icon));
      if(contains)head.classList.add('selected');
      const section=node('div','toolGroup');
      const region=node('div','toolRegion');
      const content=node('div','toolEntries');
      section.dataset.group=group.title;
      region.id='tool-region-'+index;
      region.append(content);
      if(group.list.length>1){
        const mark=node('span','disclose','›');
        mark.setAttribute('aria-hidden','true');
        head.append(mark);
        head.setAttribute('aria-controls',region.id);
      }
      function reveal(section,active){
        section.classList.toggle('expanded',active);
        const toggle=section.querySelector('.toolHeading');
        if(toggle.hasAttribute('aria-controls')) toggle.setAttribute('aria-expanded',String(active));
        const items=section.querySelector('.toolRegion');
        items.inert=!active;
        items.setAttribute('aria-hidden',String(!active));
      }
      head.onclick=()=>{
        if(group.list.length===1)return choose(group.list[0]);
        if(current==='gal'&&group.list[0].tab==='gen'&&!small()&&!search.value){
          return choose(group.list[0]);
        }
        const next=!section.classList.contains('expanded');
        filter=null;expanded=next?group.title:'';
        for(const other of list.querySelectorAll('.toolGroup')){
          if(other===section) reveal(other,next);
          else if(!small()&&!search.value) reveal(other,false);
        }
      };
      section.append(head,region);list.append(section);
      reveal(section,open);
      if(!small()&&group.list.length===1&&!search.value){
        if(contains)head.setAttribute('aria-current','page');
        continue;
      }
      const extra=[];
      for(const [i,x] of group.list.entries()){
        const b=node('button','toolEntry',names.get(x.key)||x.title);
        b.title=x.title;b.dataset.key=x.key;
        if(x.key===current){b.classList.add('chosen');b.setAttribute('aria-current','page');}
        b.onclick=()=>choose(x);
        content.append(b);
        if(!needle&&group.list.length>5&&i>=4)extra.push(b);
      }
      if(extra.length){
        const more=node('button','toolEntry');
        const show=on=>{
          for(const b of extra)b.hidden=!on;
          more.textContent=on?'收起':'更多（'+extra.length+'）';
          more.setAttribute('aria-expanded',String(on));
        };
        more.onclick=()=>{
          show(extra[0].hidden);
          if(!extra[0].hidden)extra[0].focus();
        };
        show(extra.some(b=>b.dataset.key===current));
        content.append(more);
      }
    }
    if(!list.children.length)list.append(node('div','toolEmpty','无匹配工具'));
  }
  function refreshTabs(){
    if(!nav)return;
    const focus=document.activeElement;
    const needsFocus=phone.contains(focus)||list.contains(focus)||(small()&&!opener&&focus===search);
    const openLabel=opener?.getAttribute('aria-label');
    paint();dock();
    if(openLabel){
      opener=[...phone.children].find(b=>b.getAttribute('aria-label')===openLabel);
      if(opener)opener.setAttribute('aria-expanded','true');
      else close();
    }
    if(needsFocus){
      const target=small()&&!opener?phone.querySelector('.selected'):list.querySelector('.expanded [aria-current=page], .toolHeading[aria-current=page]');
      (target||search).focus({preventScroll:true});
    }
  }
  async function discover(panels){
    try{
      const result=await api('/api/capabilities');
      if(panels!==snapshot||!localAdmin)return;
      if(!Array.isArray(result.capabilities))throw Error('能力列表格式错误');
      capabilities=result.capabilities.filter(isTraining);
      root.MediaShelf?.trainingAvailable?.(capabilities.some(cap=>cap.plugin==='training'&&cap.name==='training.status'));
    }catch(error){
      if(panels===snapshot&&localAdmin)toast('插件能力读取失败：'+error.message);
      return;
    }
    if(groups().some(g=>g.title==='炼制')){
      if(!search.value&&!opener&&activeGroup()==='炼制')expanded='炼制';
      refreshTabs();
    }
  }
  const activeGroup=()=>groups().find(g=>g.list.some(x=>x.key===current))?.title||'创作';
  function updateOptions(panels,local){
    snapshot=panels;localAdmin=local;capabilities=[];
    root.MediaShelf?.trainingAvailable?.(false);
    root.dispatchEvent?.(new CustomEvent('shelf:access'));
    nav.querySelector('button[data-tab="activity"]').hidden=!local;
    options=Array.from(nav.querySelectorAll('button[data-tab]'),b=>({key:b.dataset.tab,tab:b.dataset.tab,title:b.textContent.trim(),button:b}));
    options.push({key:'set',tab:'set',title:'设置'});
    for(const p of panels){
      if((p.id==='creative_studio'||p.id==='gallery')&&!local)continue;
      options.push({key:p.id,title:p.title});
      if(p.id==='creative_studio' && local)options.push({key:'characters',title:'角色库'});
      if(p.id==='intake')options.push({key:'prompts',title:'提示词库'});
    }
    if(!local)options=options.filter(x=>x.key!=='activity');
    const ids=new Set(panels.map(p=>p.id));
    for(const id of ['studioCharacters','galleryCharacters','wardrobeOpen']){
      const entry=document.getElementById(id);
      if(entry)entry.hidden=!local||!ids.has('creative_studio');
    }
    document.getElementById('toolEdit').hidden=!local||!ids.has('toolflow');
    document.getElementById('feOpenToolflow').hidden=!ids.has('toolflow');
    const fragments=document.getElementById('promptFragmentOpen');
    if(fragments)fragments.hidden=!local||!ids.has('intake');
    for(const button of document.querySelectorAll('#loraCard [data-panel-open], #logQuestion [data-panel-open]')){
      const id=button.dataset.panelOpen;
      button.hidden=!ids.has(id)||(id==='creative_studio'&&!local);
    }
    if(local&&panels.length)discover(panels);
  }
  root.BridgeDirectory=function(panels,active,local){
    if(!nav&&!mount())return;
    if(panels!==snapshot||local!==localAdmin)updateOptions(panels,local===true);
    const previous=current;
    current=active==='previz'&&options.some(x=>x.key==='creative_studio')?'creative_studio':active;
    if(current==='style'&&panels.some(p=>p.id==='intake'))current='intake';
    if(current==='annotations')current='gal';
    if(previous!==current){search.value='';close();}
    expanded=activeGroup();
    refreshTabs();
    const record=options.find(x=>x.key===active);
    workspaceShell.activate(active,names.get(active)||record?.title,localAdmin);
  };
  root.BridgeDirectory.refreshTabs=refreshTabs;
})(typeof window==='undefined'?null:window);
