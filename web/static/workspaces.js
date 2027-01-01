/* One directory for built-in tabs and independently managed panel plugins. */
(function(root){
  'use strict';
  const sets=[
    ['工作流','toolflow',['workflow','toolflow','webui','queue']],
    ['创作','gen',['gen','creative_studio','extractor','previz']],
    ['素材','lora',['presets','prompts','tag_library','characters','intake','style','lora_hub','lora']],
    ['成品','gal',['gal','activity']],
    ['管理','gear',['set','stat','gallery','model_hub','civitai_hub','env_manager','node_manager','console']],
    ['插件','panel',['$plugins']]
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
    queue:'任务中心',stat:'运行状态'
  }));
  const words={gen:'创作台 生成 参数 预设 拖入 导入 LoRA 权重',toolflow:'导入 预检 JSON 联动',intake:'画风档案 参数配方 导入',prompts:'收藏提示词 例图 随机 重跑',gal:'收藏与标记 标签 筛选 排序 图片 文件夹 对比 分享 全屏 快捷键',stat:'ComfyUI 日志 显存 启动',queue:'任务记忆 进度 中断',tag_library:'画师与图鉴 服装 姿势 场景 角色',extractor:'提示词工作台 抽取器 提示词提取 智能搭配 随机跑图 画风 衣橱 LoRA 底模 参数对照 AI 迭代 实验档案',lora:'默认 LoRA 与预设 权重',creative_studio:'AI 对话 小说 分镜 漫画'};
  words.set='开发者 主题 动效 联动 渲染 界面 插件 实例';
  words.$plugins='插件与账号 安装 启用 停用 卸载 第三方扩展';
  words.workflow='登记 导入 配置';
  words.intake+=' 画风族 图片 例图 组合筛选 变种 对照生成';
  words.activity='创作日历 热力图 作品趋势 创作时段';
  words.characters='原创角色 OC 角色卡 人物 表情 服装 衣柜 形态';
  const groupTitle=key=>categories.get(key)?.title||'插件';
  function pluginKind(item){
    if(!item.optional)return '';
    if(item.official===true)return '官方可选插件';
    if(item.official===false)return '第三方可选插件';
    return '可选插件';
  }
  function directory(records,query='',{localAdmin=false}={}){
    const visible=records.filter(item=>!item.hidden&&(localAdmin===true||
      (!item.local_admin_only&&!['characters','$plugins'].includes(item.key))));
    const ids=new Set(visible.filter(x=>!x.button?.hidden).map(x=>x.key));
    const search=query.trim().toLowerCase();
    const groups=new Map(sets.map(([title,icon])=>[title,{title,icon,list:[]}]));
    for(const item of visible){
      const {key}=item;
      // The workflow default remains searchable when no editable LoRA is selected.
      if(item.button?.hidden&&!(search&&key==='lora'))continue;
      const title=groupTitle(key);
      const integrated=key==='annotations'||(key==='style'&&ids.has('intake'))||
        (!search&&key==='previz'&&ids.has('creative_studio'));
      const plugin=!!item.plugin_id;
      if(integrated&&!plugin)continue;
      if(search){
        const terms=[item.title,names.get(key),key,words[key],item.keywords,pluginKind(item)].join(' ');
        const pluginQuery=plugin&&'插件'.includes(search);
        if(!pluginQuery&&!title.includes(search)&&!terms.toLowerCase().includes(search))continue;
        groups.get(integrated||pluginQuery?'插件':title).list.push(item);
      }else{
        if(!integrated&&title!=='插件')groups.get(title).list.push(item);
        if(plugin||title==='插件')groups.get('插件').list.push(item);
      }
    }
    const rank=item=>categories.get(item.key)?.rank??categories.size;
    const pluginRank=item=>item.key==='$plugins'?0:item.service?2:1;
    for(const group of groups.values()){
      const order=group.title==='插件'?pluginRank:rank;
      group.list.sort((a,b)=>order(a)-order(b));
    }
    return [...groups.values()].filter(group=>group.list.length);
  }
  if(typeof module!=='undefined')module.exports={directory};
  if(!root?.document)return;
  const node=(tag,cls,txt='')=>{const n=document.createElement(tag);n.className=cls;n.textContent=txt;return n;};
  const symbol=name=>{
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use');
    svg.setAttribute('class','ico');svg.setAttribute('aria-hidden','true');use.setAttribute('href',name==='search'?'#st-search':'#bi-'+name);svg.append(use);return svg;
  };
  let nav,list,search,menu,phone,searchOpen=false,options=[],current,activePanel;
  let snapshot, localAdmin=false, preferences, store, filtered=false;
  const groups=query=>directory(options,query,{localAdmin});
  const compactNav=root.matchMedia('(max-width:900px)');
  const small=()=>compactNav.matches;
  const expandable=group=>group.list.length>1||group.title==='插件';
  const currentKey=title=>title==='插件'?activePanel:current;
  const dockButton=label=>[...phone.children].find(b=>b.getAttribute('aria-label')===label);
  const sectionFor=title=>[...list.children].find(section=>section.dataset.group===title);
  const titles=sets.map(([title])=>title);

  function readPreferences(raw){
    let saved;
    try{saved=JSON.parse(raw);}catch(error){
      if(!(error instanceof SyntaxError))throw error;
    }
    const collapsed=titles.filter(title=>saved?.collapsed?.[title]===true);
    return {
      collapsed:Object.fromEntries(collapsed.map(title=>[title,true])),
      pinned:titles.includes(saved?.pinned)||saved?.pinned===''?saved.pinned:'创作'
    };
  }
  function mergePreferences(before,ours,theirs){
    for(const title of titles){
      if(ours.collapsed[title]!==before.collapsed[title])theirs.collapsed[title]=ours.collapsed[title];
    }
    if(ours.pinned!==before.pinned)theirs.pinned=ours.pinned;
    return theirs;
  }
  function remember(title,open){
    if(small())preferences.pinned=open?title:'';
    else if(open)delete preferences.collapsed[title];
    else preferences.collapsed[title]=true;
    store?.save(preferences);
  }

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
    store=root.WorkbenchGrid?.layoutStore?.('bridge.interface.directory.v1',readPreferences,
      message=>{if(message)toast(message);},next=>{preferences=next;refreshTabs();},{merge:mergePreferences});
    preferences=store?.load()||readPreferences(null);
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
        const title=e.target.closest('.toolGroup')?.dataset.group||e.target.closest('.dockButton')?.getAttribute('aria-label');
        if(!finding&&titles.includes(title)&&(!small()||title===preferences.pinned))remember(title,false);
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
  function choose(x,fromPlugins=false){
    const searched=searchOpen||!!search.value;
    searchOpen=false;search.value='';
    if(!fromPlugins&&x.key==='previz'&&options.some(r=>r.key==='creative_studio')){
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
      b.dataset.group=group.title;
      if(group.list.some(x=>currentKey(group.title)===x.key))b.classList.add('selected');
      if(expandable(group)){
        const open=!searchOpen&&preferences.pinned===group.title;
        b.setAttribute('aria-controls',menu.id);b.setAttribute('aria-expanded',String(open));
        b.onclick=()=>{
          remember(group.title,!open);
          searchOpen=false;search.value='';refreshTabs();
          if(!open)(list.querySelector('.chosen')||list.querySelector('.toolEntry')||dockButton(group.title))?.focus();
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
  function pluginLight(owner){
    return root.StudioUI?.pluginStatus?.create?.(owner)||node('small','toolKind','已加载');
  }
  function paint(){
    list.replaceChildren();
    const needle=search.value.trim().toLowerCase();
    filtered=!!needle||searchOpen;
    const machine=document.getElementById('machineTrigger');
    if(needle&&machine&&!machine.hidden&&'本机性能 监控 显存 内存 gpu cpu'.includes(needle)){
      const b=node('button','toolHeading','本机性能');
      b.prepend(symbol('stat'));
      b.onclick=()=>{searchOpen=false;search.value='';refreshTabs();machine.click();};
      list.append(b);
    }
    const strip=small()&&!searchOpen;
    for(const [index,group] of groups(needle).entries()){
      if(strip&&(preferences.pinned!==group.title||!expandable(group)))continue;
      const plugins=group.title==='插件';
      const selected=currentKey(group.title);
      const contains=group.list.some(x=>selected===x.key);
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
      const mark=node('span','disclose','›');
      mark.setAttribute('aria-hidden','true');
      head.append(mark);
      head.setAttribute('aria-controls',region.id);
      head.onclick=()=>{
        const next=!section.classList.contains('expanded');
        reveal(section,next);
        if(!needle&&!searchOpen)remember(group.title,next);
      };
      reveal(section,!!needle||searchOpen||strip||!preferences.collapsed[group.title]);
      let serviceHeading=false;
      for(const x of group.list){
        if(x.service){
          if(!serviceHeading)content.append(node('div','toolServicesLabel','后台服务'));
          serviceHeading=true;
          const row=node('div','toolService',x.title);
          row.dataset.pluginId=x.plugin_id;
          row.append(pluginLight(x.plugin_id));
          content.append(row);
          continue;
        }
        const b=node('button','toolEntry',plugins?x.title:names.get(x.key)||x.title);
        b.title=x.title;b.dataset.key=x.key;
        if(x.optional)b.append(node('small','toolKind',pluginKind(x)));
        if(plugins&&x.plugin_id){
          b.dataset.pluginId=x.plugin_id;
          b.append(pluginLight(x.plugin_id));
        }
        if(x.key===selected){b.classList.add('chosen');b.setAttribute('aria-current','page');}
        b.onclick=()=>choose(x,plugins);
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
    const offset=sectionFor(preferences.pinned)?.querySelector('.toolEntries')?.scrollLeft||0;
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
  function updateOptions(panels,local,services){
    snapshot=panels;localAdmin=local;
    root.dispatchEvent?.(new CustomEvent('shelf:access'));
    nav.querySelector('button[data-tab="activity"]').hidden=!local;
    options=Array.from(nav.querySelectorAll('button[data-tab]'),b=>({key:b.dataset.tab,tab:b.dataset.tab,title:b.textContent.trim(),button:b}));
    options.push({key:'set',tab:'set',title:'设置'});
    if(local&&document.getElementById('pluginSettingsGroup')){
      options.push({key:'$plugins',tab:'set',title:'插件管理'});
    }
    for(const p of panels){
      if(p.hidden||((p.id==='creative_studio'||p.id==='gallery')&&!local))continue;
      options.push({key:p.id,plugin_id:p.plugin_id||p.id,title:p.title,keywords:p.keywords,optional:p.optional,official:p.official,local_admin_only:p.local_admin_only});
      if(p.id==='creative_studio' && local)options.push({key:'characters',title:'角色库'});
      if(p.id==='intake')options.push({key:'prompts',title:'提示词库'});
    }
    for(const service of services){
      options.push({key:'$service.'+service.id,plugin_id:service.id,title:service.title,service:true});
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
  }
  function markRoute(){
    for(const section of list.querySelectorAll('.toolGroup')){
      const key=currentKey(section.dataset.group);
      let contains=false;
      for(const button of section.querySelectorAll('.toolEntry')){
        const selected=button.dataset.key===key;
        contains ||= selected;
        if(selected===button.classList.contains('chosen'))continue;
        button.classList.toggle('chosen',selected);
        if(selected)button.setAttribute('aria-current','page');
        else button.removeAttribute('aria-current');
      }
      section.querySelector('.toolHeading').classList.toggle('selected',contains);
    }
    for(const button of phone.querySelectorAll('[data-group]')){
      const title=button.dataset.group;
      const selected=title==='插件'?options.some(item=>item.key===activePanel&&(item.plugin_id||item.key==='$plugins'))
        :title===groupTitle(current);
      button.classList.toggle('selected',selected);
    }
  }
  function selectRoute(active,rebuild=false){
    const previous=activePanel;
    current=active==='previz'&&options.some(x=>x.key==='creative_studio')?'creative_studio':active;
    if(current==='style'&&options.some(x=>x.key==='intake'))current='intake';
    if(current==='annotations')current='gal';
    if(current==='set'&&localAdmin&&document.getElementById('pluginSettingsGroup')?.getAttribute('aria-pressed')==='true'){
      current='$plugins';
    }
    activePanel=active==='set'?current:active;
    if(previous!==activePanel){
      search.value='';searchOpen=false;
    }
    if(rebuild||filtered!==!!(search.value.trim()||searchOpen))refreshTabs();
    else markRoute();
  }
  root.BridgeDirectory=function(panels,active,local,services=[]){
    if(!nav&&!mount())return;
    const changed=panels!==snapshot||local!==localAdmin;
    if(changed)updateOptions(panels,local===true,services);
    selectRoute(active,changed);
    const record=options.find(x=>x.key===active);
    workspaceShell.activate(active,names.get(active)||record?.title,localAdmin);
  };
  root.BridgeDirectory.refreshTabs=refreshTabs;
})(typeof window==='undefined'?null:window);
