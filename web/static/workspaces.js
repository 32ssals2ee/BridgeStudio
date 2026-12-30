/* One directory for built-in tabs and independently managed panel plugins. */
(function(root){
  'use strict';
  const sets=[
    ['创作','gen',['creative_studio','gen','previz']],
    ['测试中心','extractor',['extractor']],
    ['工作流','toolflow',['workflow','toolflow']],
    ['素材','gal',['tag_library','gal','intake','prompts','style']],
    ['模型','lora',['lora_hub','lora','civitai_hub']],
    ['采集','qqinbox',['qqcollect','qqinbox']],
    ['运行','stat',['queue','activity','stat']],
    ['更多','panel',[]]
  ];
  const names=new Map(Object.entries({
    activity:'创作统计',
    gen:'出图参数',creative_studio:'创作中心',previz:'构图预演',workflow:'工作流列表',toolflow:'工作流工具台',
    style:'参数配方',gal:'本地图库',tag_library:'素材中心',extractor:'测试中心',intake:'画风库',prompts:'提示词库',
    annotations:'收藏与标记',lora:'工作流默认 LoRA',lora_hub:'LoRA 模型库',civitai_hub:'Civitai',
    qqcollect:'群聊采集器',qqinbox:'AstrBot 收件箱',queue:'任务中心',stat:'运行状态'
  }));
  const words={gen:'创作台 生成 参数 预设 拖入 导入 LoRA 权重',toolflow:'导入 预检 JSON 联动',intake:'画风档案 参数配方 导入',prompts:'收藏提示词 例图 随机 重跑',gal:'收藏与标记 标签 筛选 排序 图片 文件夹 对比 分享 全屏 快捷键',stat:'ComfyUI 日志 显存 启动',queue:'任务记忆 进度 中断',qqcollect:'独立采集 QCE QQ',tag_library:'画师与图鉴 服装 姿势 场景 角色',extractor:'提示词工作台 抽取器 提示词提取 智能搭配 随机跑图 画风 衣橱 LoRA 底模 参数对照 AI 迭代 实验档案',lora:'默认 LoRA 与预设 权重',creative_studio:'AI 对话 小说 分镜 漫画'};
  function directory(records,query=''){
    const ids=new Set(records.map(x=>x.key));
    const search=query.trim().toLowerCase();
    return sets.map(([title,icon,keys])=>{
      const list=records.filter(x=>{
        if(x.key==='annotations'||(x.key==='style'&&ids.has('intake')))return false;
        if(!search && (x.button?.hidden || (x.key==='previz' && ids.has('creative_studio'))))return false;
        const belongs=keys.length?keys.includes(x.key):!sets.some(group=>group[2].includes(x.key));
        return belongs&&[title,x.title,names.get(x.key),x.key,words[x.key]].join(' ').toLowerCase().includes(search);
      }).sort((a,b)=>keys.indexOf(a.key)-keys.indexOf(b.key));
      return {title,icon,list};
    }).filter(g=>g.list.length);
  }
  words.activity='创作日历 热力图 作品趋势 创作时段';
  if(typeof module!=='undefined')module.exports={directory};
  if(!root?.document)return;
  const node=(tag,cls,txt='')=>{const n=document.createElement(tag);n.className=cls;n.textContent=txt;return n;};
  const symbol=name=>{
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use');
    svg.setAttribute('class','ico');svg.setAttribute('aria-hidden','true');use.setAttribute('href',name==='search'?'#st-search':'#bi-'+name);svg.append(use);return svg;
  };
  let nav,list,search,menu,expanded,phone,filter,opener,options=[],current;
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
    document.addEventListener('pointerdown',e=>{if(!nav.contains(e.target))close();});
    nav.addEventListener('keydown',e=>{
      if(e.key==='Escape'){
        const focus=opener || search;
        search.value='';close();paint();focus.focus();
      }else if(e.target===search && e.key==='ArrowDown'){
        e.preventDefault();list.querySelector('button')?.focus();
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
    close();search.value='';
    if(x.key==='previz'&&options.some(r=>r.key==='creative_studio')){
      window.BridgeWorkshop?.open('构图');return;
    }
    const bus=root.agentBridgePanels;
    if(x.tab)bus.openTab(x.tab);else bus.open(x.key);
  }
  function dock(){
    phone.replaceChildren();
    for(const group of directory(options)){
      const label = {测试中心:'测试',工作流:'流程'}[group.title] || group.title;
      const b=node('button','dockButton',label);b.prepend(symbol(group.icon));
      b.setAttribute('aria-label',group.title);
      if(group.list.some(x=>current===x.key))b.classList.add('selected');
      if(group.list.length>1){
        b.setAttribute('aria-controls',menu.id);b.setAttribute('aria-expanded','false');
        b.onclick=()=>showDirectory(b,group.title);
      }else b.onclick=()=>choose(group.list[0]);
      phone.append(b);
    }
    const all=node('button','dockButton','查找');all.prepend(symbol('search'));
    all.setAttribute('aria-controls',menu.id);all.setAttribute('aria-expanded','false');
    all.onclick=()=>showDirectory(all,null);phone.append(all);
  }
  function paint(){
    list.replaceChildren();
    const needle=search.value.trim().toLowerCase();
    if(needle) for(const [label, terms, id] of [
      ['设置','设置 开发者 主题 动效 联动 渲染 界面','headerSettings'],
      ['本机性能','性能 监控 显存 内存 gpu cpu','machineTrigger']
    ]){
      const dest=document.getElementById(id);
      if(!dest || dest.hidden || !terms.includes(needle))continue;
      const b=node('button','toolHeading',label);
      b.prepend(symbol(id==='machineTrigger'?'stat':'set'));
      b.onclick=()=>{close();search.value='';paint();dest.click();
        if(id==='headerSettings')document.querySelector('#settingsGroups button')?.click();};
      list.append(b);
    }
    for(const [index,group] of directory(options,search.value).entries()){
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
      for(const x of group.list){
        const b=node('button','toolEntry',names.get(x.key)||x.title);
        b.title=x.title;
        if(x.key===current){b.classList.add('chosen');b.setAttribute('aria-current','page');}
        b.onclick=()=>choose(x);
        content.append(b);
      }
    }
    if(!list.children.length)list.append(node('div','toolEmpty','无匹配工具'));
  }
  root.BridgeDirectory=function(panels,active,local){
    if(!nav&&!mount())return;
    const restoreFocus=nav.contains(document.activeElement);
    options=Array.from(nav.querySelectorAll('button[data-tab]'),b=>({key:b.dataset.tab,tab:b.dataset.tab,title:b.textContent.trim(),button:b}));
    for(const p of panels){
      if(p.id==='creative_studio'&&!local)continue;
      options.push({key:p.id,title:p.title});
      if(p.id==='intake')options.push({key:'prompts',title:'提示词库'});
    }
    if(!local)options=options.filter(x=>x.key!=='activity');
    current=active==='previz'&&options.some(x=>x.key==='creative_studio')?'creative_studio':active;
    if(current==='style'&&panels.some(p=>p.id==='intake'))current='intake';
    if(current==='annotations')current='gal';
    expanded=directory(options).find(g=>g.list.some(x=>x.key===current))?.title||'创作';
    search.value='';close();paint();dock();
    if(restoreFocus){
      const target=small()?phone.querySelector('.selected'):list.querySelector('[aria-current=page]');
      target?.focus({preventScroll:true});
    }
  };
  root.BridgeDirectory.refreshTabs=()=>{
    if(nav){paint();dock();}
  };
})(typeof window==='undefined'?null:window);
