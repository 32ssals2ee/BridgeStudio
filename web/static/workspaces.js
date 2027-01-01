/* One directory for built-in tabs and independently managed panel plugins. */
(function(root){
  'use strict';
  const sets=[
    ['工作流','toolflow',['workflow','toolflow','webui','queue']],
    ['创作','gen',['gen','creative_studio','extractor','previz']],
    ['素材','lora',['presets','prompts','tag_library','characters','intake','style','lora_hub','lora']],
    ['成品','gal',['gal','activity']],
    ['管理','gear',['set','stat','gallery','model_hub','civitai_hub','env_manager','node_manager','console']],
    ['插件','panel',['$plugins','training','qqcollect','qqinbox']]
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
  words.$plugins='插件与账号 安装 启用 停用 卸载 第三方扩展';
  words.qqinbox='QQ 群聊 AstrBot';
  words.workflow='登记 导入 配置';
  words.intake+=' 画风族 图片 例图 组合筛选 变种 对照生成';
  words.activity='创作日历 热力图 作品趋势 创作时段';
  words.characters='原创角色 OC 角色卡 人物 表情 服装 衣柜 形态';
  const isTraining=cap=>cap?.plugin && /^training[.].+/.test(cap.name);
  const groupTitle=key=>categories.get(key)?.title||'插件';
  function directory(records,query='',{capabilities=[],localAdmin=false}={}){
    const ids=new Set(records.filter(x=>!x.hidden&&!x.button?.hidden).map(x=>x.key));
    const search=query.trim().toLowerCase();
    const providers=new Set();
    if(localAdmin===true){
      for(const cap of capabilities)if(isTraining(cap))providers.add(cap.plugin);
    }
    const groups=new Map(sets.map(([title,icon])=>[title,{title,icon,list:[]}]));
    for(const item of records){
      const {key}=item;
      if(item.hidden||key==='annotations'||(key==='style'&&ids.has('intake')))continue;
      if(localAdmin!==true&&['characters','qqcollect','qqinbox','$plugins'].includes(key))continue;
      // The workflow default remains searchable when no editable LoRA is selected.
      if(item.button?.hidden&&!(search&&key==='lora'))continue;
      if(!search&&key==='previz'&&ids.has('creative_studio'))continue;
      const training=providers.has(key.split('.')[0]);
      if(key==='training'&&!training)continue;
      const title=groupTitle(key);
      if(search){
        const terms=[title,item.title,names.get(key),key,words[key],training&&title==='插件'?'LoRA 炼制 打标 第三方可选插件':''].join(' ');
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
  let nav,list,search,menu,phone,expanded='',searchOpen=false,options=[],current;
  let snapshot, localAdmin=false, capabilities=[];
  const groups=query=>directory(options,query,{capabilities,localAdmin});
  const compactNav=root.matchMedia('(max-width:900px)');
  const small=()=>compactNav.matches;
  const expandable=group=>group.list.length>1||group.title==='插件';
  const dockButton=label=>[...phone.children].find(b=>b.getAttribute('aria-label')===label);
  const sectionFor=title=>[...list.children].find(section=>section.dataset.group===title);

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
    // Only the search overlay is transient. The narrow group strip occupies its own row.
    const closeOutside=e=>{
      if(searchOpen&&!nav.contains(e.target)){
        searchOpen=false;search.value='';refreshTabs();
      }
    };
    document.addEventListener('pointerdown',closeOutside);
    document.addEventListener('focusin',closeOutside);
    document.getElementById('settingsGroups')?.addEventListener('click',()=>{
      if(current==='set'||current==='$plugins')selectRoute('set');
    });
    nav.addEventListener('keydown',e=>{
      if(e.key==='Escape'&&!e.isComposing){
        e.preventDefault();
        const finding=searchOpen||!!search.value||e.target===search;
        const title=e.target.closest('.toolGroup')?.dataset.group||e.target.closest('.dockButton')?.getAttribute('aria-label')||expanded;
        if(!finding)expanded='';
        searchOpen=false;search.value='';refreshTabs();
        const target=small()?dockButton(finding?'查找':title)
          :finding?search:sectionFor(title)?.querySelector('.toolHeading');
        target?.focus();
      }else if(e.target===search && (e.key==='ArrowDown'||e.key==='Enter')&&!e.isComposing){
        e.preventDefault();
        const first=search.value.trim()
          ? list.querySelector(':scope > button, .expanded .toolEntry')
          : list.querySelector('button');
        if(e.key==='Enter'&&search.value.trim())first?.click();
        else first?.focus();
      }
    });
    compactNav.addEventListener('change',()=>{
      searchOpen=false;search.value='';refreshTabs();
    });
    return true;
  }
  function choose(x){
    const searched=searchOpen||!!search.value;
    searchOpen=false;search.value='';
    expanded=groupTitle(x.key);
    if(x.key==='previz'&&options.some(r=>r.key==='creative_studio')){
      refreshTabs();root.BridgeWorkshop?.open('构图');return;
    }
    if(x.tab==='set'){
      const pluginGroup=document.getElementById('pluginSettingsGroup');
      if(x.key==='$plugins')pluginGroup?.click();
      else if(searched||pluginGroup?.getAttribute('aria-pressed')==='true')document.querySelector('#settingsGroups button')?.click();
    }
    const bus=root.agentBridgePanels;
    if(x.tab)bus.openTab(x.tab);else bus.open(x.key);
  }
  function dock(){
    phone.replaceChildren();
    if(!small())return;
    for(const group of groups()){
      const b=node('button','dockButton',group.title);b.prepend(symbol(group.icon));
      b.setAttribute('aria-label',group.title);
      if(group.list.some(x=>current===x.key))b.classList.add('selected');
      if(expandable(group)){
        const open=!searchOpen&&expanded===group.title;
        b.setAttribute('aria-controls',menu.id);b.setAttribute('aria-expanded',String(open));
        b.onclick=()=>{
          expanded=open?'':group.title;
          searchOpen=false;search.value='';refreshTabs();
          if(!open)(list.querySelector('.chosen')||list.querySelector('.toolEntry'))?.focus();
        };
      }else b.onclick=()=>choose(group.list[0]);
      phone.append(b);
    }
    const all=node('button','dockButton','查找');all.prepend(symbol('search'));
    all.setAttribute('aria-label','查找');
    all.setAttribute('aria-controls',menu.id);all.setAttribute('aria-expanded',String(searchOpen));
    all.onclick=()=>{
      searchOpen=!searchOpen;search.value='';refreshTabs();
      if(searchOpen)search.focus();
    };
    phone.append(all);
  }
  function reveal(section,active){
    section.classList.toggle('expanded',active);
    const toggle=section.querySelector('.toolHeading');
    if(toggle.hasAttribute('aria-controls'))toggle.setAttribute('aria-expanded',String(active));
    const items=section.querySelector('.toolRegion');
    items.inert=!active;
    items.setAttribute('aria-hidden',String(!active));
  }
  function paint(){
    list.replaceChildren();
    const needle=search.value.trim().toLowerCase();
    const machine=document.getElementById('machineTrigger');
    if(needle&&machine&&!machine.hidden&&'本机性能 监控 显存 内存 gpu cpu'.includes(needle)){
      const b=node('button','toolHeading','本机性能');
      b.prepend(symbol('stat'));
      b.onclick=()=>{searchOpen=false;search.value='';refreshTabs();machine.click();};
      list.append(b);
    }
    const strip=small()&&!searchOpen;
    for(const [index,group] of groups(needle).entries()){
      if(strip&&(expanded!==group.title||!expandable(group)))continue;
      const contains=group.list.some(x=>current===x.key);
      const head=node('button','toolHeading',group.title);
      head.prepend(symbol(group.icon));
      if(contains)head.classList.add('selected');
      const section=node('div','toolGroup');
      const region=node('div','toolRegion');
      const content=node('div','toolEntries');
      section.dataset.group=group.title;
      region.id='tool-region-'+index;
      region.append(content);
      section.append(head,region);list.append(section);
      if(!expandable(group)&&!needle&&!small()){
        if(contains)head.setAttribute('aria-current','page');
        head.onclick=()=>choose(group.list[0]);
        continue;
      }
      const mark=node('span','disclose','›');
      mark.setAttribute('aria-hidden','true');
      head.append(mark);
      head.setAttribute('aria-controls',region.id);
      head.onclick=()=>{
        const next=!section.classList.contains('expanded');
        if(needle||searchOpen)return reveal(section,next);
        if(next&&current==='gal'&&group.list[0].tab==='gen')return choose(group.list[0]);
        expanded=next?group.title:'';
        for(const other of list.querySelectorAll('.toolGroup'))reveal(other,other===section&&next);
      };
      reveal(section,!!needle||searchOpen||expanded===group.title);
      for(const x of group.list){
        const b=node('button','toolEntry',names.get(x.key)||x.title);
        b.title=x.title;b.dataset.key=x.key;
        if(x.key==='training')b.append(node('small','toolKind','第三方可选插件'));
        if(x.key===current){b.classList.add('chosen');b.setAttribute('aria-current','page');}
        b.onclick=()=>choose(x);
        content.append(b);
      }
    }
    const pinned=strip&&!!list.children.length;
    nav.classList.toggle('directoryOpen',searchOpen);
    nav.classList.toggle('directoryPinned',pinned);
    menu.inert=strip&&!pinned;
    if(!strip&&!list.children.length)list.append(node('div','toolEmpty','无匹配工具'));
  }
  function refreshTabs(){
    if(!nav)return;
    const focus=document.activeElement;
    const dockLabel=phone.contains(focus)&&focus.getAttribute('aria-label');
    const inList=list.contains(focus);
    const previousGroup=inList&&focus.closest('.toolGroup')?.dataset.group;
    const offset=sectionFor(expanded)?.querySelector('.toolEntries')?.scrollLeft||0;
    paint();dock();
    if(small()&&!searchOpen){
      const entries=list.querySelector('.expanded .toolEntries');
      if(entries)entries.scrollLeft=offset;
    }
    if(dockLabel||inList||(focus===search&&small()&&!searchOpen)){
      const group=sectionFor(previousGroup);
      const entry=group?.classList.contains('expanded')&&[...group.querySelectorAll('.toolEntry')].find(b=>b.dataset.key===focus.dataset.key);
      const heading=small()&&!searchOpen?dockButton(previousGroup):group?.querySelector('.toolHeading');
      const target=dockButton(dockLabel)||entry||heading||
        list.querySelector('.expanded [aria-current=page], .toolHeading[aria-current=page]');
      const fallback=small()&&!searchOpen?dockButton('查找'):search;
      (target||fallback)?.focus();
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
    if(capabilities.length)refreshTabs();
  }
  function updateOptions(panels,local){
    snapshot=panels;localAdmin=local;capabilities=[];
    root.MediaShelf?.trainingAvailable?.(false);
    root.dispatchEvent?.(new CustomEvent('shelf:access'));
    nav.querySelector('button[data-tab="activity"]').hidden=!local;
    options=Array.from(nav.querySelectorAll('button[data-tab]'),b=>({key:b.dataset.tab,tab:b.dataset.tab,title:b.textContent.trim(),button:b}));
    options.push({key:'set',tab:'set',title:'设置'});
    if(local&&document.getElementById('pluginSettingsGroup')){
      options.push({key:'$plugins',tab:'set',title:'插件管理'});
    }
    for(const p of panels){
      if(p.hidden||((p.id==='creative_studio'||p.id==='gallery')&&!local))continue;
      options.push({key:p.id,title:p.title});
      if(p.id==='creative_studio' && local)options.push({key:'characters',title:'角色库'});
      if(p.id==='intake')options.push({key:'prompts',title:'提示词库'});
    }
    if(!local)options=options.filter(x=>x.key!=='activity');
    const ids=new Set(panels.filter(p=>!p.hidden).map(p=>p.id));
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
  function selectRoute(active){
    const previous=current;
    current=active==='previz'&&options.some(x=>x.key==='creative_studio')?'creative_studio':active;
    if(current==='style'&&options.some(x=>x.key==='intake'))current='intake';
    if(current==='annotations')current='gal';
    if(current==='set'&&localAdmin&&document.getElementById('pluginSettingsGroup')?.getAttribute('aria-pressed')==='true'){
      current='$plugins';
    }
    if(previous!==current){
      search.value='';searchOpen=false;
      if(!previous||groupTitle(previous)!==groupTitle(current))expanded=groupTitle(current);
    }
    refreshTabs();
  }
  root.BridgeDirectory=function(panels,active,local){
    if(!nav&&!mount())return;
    if(panels!==snapshot||local!==localAdmin)updateOptions(panels,local===true);
    selectRoute(active);
    const record=options.find(x=>x.key===active);
    workspaceShell.activate(active,names.get(active)||record?.title,localAdmin);
  };
  root.BridgeDirectory.refreshTabs=refreshTabs;
})(typeof window==='undefined'?null:window);
