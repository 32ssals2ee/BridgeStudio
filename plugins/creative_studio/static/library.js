'use strict';
function library(){
  S.cancelAssetSearch?.();
  delete S.cancelAssetSearch;
  const box=$('library'),s=S.s;
  box.replaceChildren(row(el('strong','grow','资料库'),btn('导入',()=>pick('.json',importFile)),
    btn('导出',()=>download('Bridge-创作工程.json',JSON.stringify(S.doc,null,2)))),
    el('div','subtabs',...['系列','角色','技能','素材'].map(t=>btn(t,()=>{S.tool=t;library();},t===S.tool?'active':''))));
  if(S.tool==='素材'){
    const panels=window.parent.agentBridgePanels;
    for(const {id,title} of panels?.list()||[]){
      if(id==='extractor'||id==='tag_library')box.append(btn(title,async()=>{
        await flush();panels.open(id);
      },'line'));
    }
    box.append(btn('随机搭配',promptPreview,'line'),btn('批次草稿',promptDrafts,'line'),btn('选择素材标签',tagsView,'line'),btn('图库选图',galleryView,'line'),
      btn('画风配方与档案',()=>materialPicker(false),'line'),unifiedAssets(),
      btn('导入创作台正文',async()=>{
        const info=await bridge.request('creative.inspect',{});addText(info.params[info.slot]||'','创作台');
      },'line'));
    return;
  }
  if(S.tool==='技能')return skillLibrary(box);
  if(S.tool==='角色'){
    const root=el('div','characterLibrary');
    box.append(root);
    return loadCharacters(root);
  }
  const list=el('div','list'),arr=S.doc.series;
  function draw(q=''){
    list.replaceChildren();
    const sorted=[...arr].sort((a,b)=>Number(!!a.archived)-Number(!!b.archived));
    for(const x of sorted.filter(x=>[x.title,x.alias,x.ip,x.notes,x.text,...(x.pages||[]).map(pg=>pg.title+' '+M.positive(x,pg))].join(' ').toLowerCase().includes(q.toLowerCase()))){
      const entry=btn((x.archived?'存档 · ':'')+x.title,()=>go(x),'line '+(x===s?'active':''));
      entry.prepend(glyph('folder-open'));entry.append(el('span','counter',x.pages.length));
      list.append(entry);
    }
  }
  draw();
  box.append(row(field('','搜索系列',draw),btn('＋',newSeries,'','新建系列')),list,
    row(btn('重命名',()=>{const t=prompt('系列名称',s.title);if(t){s.title=t;change('系列名称',true);}}),
      btn(s.archived?'取消归档':'归档',()=>{s.archived=!s.archived;change('系列归档',true);})),
    el('strong','sub','系列画风'),area(s.style,'共用画风',v=>{s.style=v;change('画风');}),
    el('strong','sub','设定与笔记'),area(s.notes,'世界观、人物或剧情',v=>{s.notes=v;change('笔记');}),
    btn('全选页面',()=>{S.selection=new Set(s.pages.map(p=>p.id));drawPages();preview();}),
    btn('清除选择',()=>{S.selection.clear();drawPages();preview();}));
}
// Both routes live in the same retained frame. Hiding the editor keeps its live forms and canvas.
function syncCharacterView(){
  const open=window.frameElement?.dataset.libraryView==='characters';
  if(open===!!S.characterView)return;
  S.characterView=open;
  const board=$('characterBoard');
  board.hidden=!open;
  $('shell').hidden=open;
  document.querySelector('body > header').hidden=open;
  if(open){
    S.assetDetail?.abort();
    drawCharacterBoard();
  }else{
    board.replaceChildren();
  }
}
function drawCharacterBoard(){
  const board=$('characterBoard');
  const root=el('div','characterManager');
  if(!board.hidden){
    board.replaceChildren(root);
    loadCharacters(root,true);
  }
}
async function loadCharacters(root,fullPage=false){
  root.replaceChildren(hint('正在读取角色库…'));
  try{
    const {mountCharacters}=await import('./characters.js');
    if(root.isConnected)mountCharacters(root,fullPage);
  }catch(error){
    if(root.isConnected)root.replaceChildren(hint('角色库加载失败：'+error.message),btn('重试',()=>loadCharacters(root,fullPage)));
  }
}
async function importFile(f){
  if(f.size>8388608)throw Error('文件超过 8 MiB');
  const data=JSON.parse(await f.text());
  if(data?.version===1&&Array.isArray(data.series)){
    if(!confirm('将本地工程切换为导入的工程？可从版本记录恢复，锁定内容受保护。'))return;
    await flush();const r=await api('save',{doc:data,rev:S.rev,label:'导入工程'});install({...r,doc:data});return;
  }
  const {projects,characters}=M.penna(data);
  const names=new Set([...S.doc.characters,...S.doc.series].map(x=>x.title));
  const duplicates=[...projects,...characters].filter(x=>names.has(x.title));
  if(!confirm('将新增 '+characters.length+' 个角色、'+projects.length+' 个系列。同名 '+duplicates.length+' 项将另存。\n图片路径不会导入。斜线、灯光和人偶参数可能简化，保留源布局文本。'))return;
  for(const x of duplicates)x.title+=' · 导入';
  await flush();const doc=structuredClone(S.doc);
  doc.series.push(...projects);doc.characters.push(...characters);
  const {rev}=await api('save',{rev:S.rev,doc,label:'导入 Penna'});install({doc,rev});
  if(projects.length)go(projects[0]);else {S.tool='角色';library();}
}
async function promptDrafts(){
  const pg=S.p, series=S.s;
  const request=body=>BridgeSDK.api('/api/extractor/v1/mix/draw-drafts',{method:'POST',body:JSON.stringify(body)});
  const root=div(hint('正在读取本机草稿…'));
  dialog('导入批次草稿',root);
  const live=()=>modal.open&&root.isConnected&&S.p===pg&&S.s===series;
  let revision=0;
  try{
    const {items}=await request({action:'list'});
    if(!live())return;
    if(!items.length){
      root.replaceChildren(hint('暂无草稿。先在测试中心 → 随机搭配中预览并保存批次。'));
      return;
    }
    const list=div(),actions=row();
    const picker=select(items.map(x=>[x.id,[new Date(x.created*1000).toLocaleString(),x.workflow,x.source,
      x.count+' 条'].join(' · ')]),items[0].id,load,'选择批次草稿');
    root.replaceChildren(row(picker,window.BridgeHelp.button(
      '勾选要导入的正向正文。可以把每条作为一个段落追加到本页，或逐条新建页面。原稿和系列画风会保留，导入只编辑文稿。','批次草稿')),actions,list);
    async function load(id){
      const version=++revision;
      actions.replaceChildren();list.replaceChildren(hint('正在载入…'));
      let texts;
      try{({texts}=await request({action:'texts',id}));}
      catch(e){if(live()&&version===revision)list.replaceChildren(hint(e.message));return;}
      if(!live()||version!==revision)return;
      const rows=texts.map((text,i)=>({text,position:i+1,selected:true}));
      const insert=asPages=>{
        if(!live()||version!==revision)return;
        if(conflict)throw Error('请先解决工程版本冲突');
        const dest=M.importPrompts(S.doc,series,pg,rows.filter(x=>x.selected),asPages);
        revision++;modal.close();S.mode='写词';S.selection.clear();
        go(series,dest);change('导入批次草稿');
      };
      const count=hint('');
      function update(){count.textContent='已选 '+rows.filter(x=>x.selected).length+' / '+rows.length;}
      function draw(){
        list.replaceChildren(...rows.map(x=>div(check('第 '+x.position+' 条',x.selected,v=>{x.selected=v;update();}),
          el('pre','',x.text))));
        update();
      }
      actions.append(count,btn('全选 / 清空',()=>{
        const value=rows.some(x=>!x.selected);for(const x of rows)x.selected=value;draw();
      }),btn('追加到本页',()=>insert(false)),btn('逐条新建页面',()=>insert(true),'primary'));
      draw();
    }
    await load(picker.value);
  }catch(e){if(live())root.replaceChildren(hint('请检查测试中心是否已启用及本机权限。'+e.message));}
}
async function promptPreview(){
  const page=S.p;
  const request=(op,data)=>BridgeSDK.api('/api/prompt/v1/'+op,{method:'POST',body:JSON.stringify(data)});
  const hasLibrary = window.parent?.agentBridgePanels?.list().some(p => p.id === 'intake');
  let catalog;
  try { catalog = await request('sources',{}); }
  catch (error) {
    if (!hasLibrary) throw Error('提示词插件不可用，请检查启用状态：' + error.message);
    catalog = {pools:[],sources:[],warning:error.message};
  }
  const {pools,sources=[{id:'wardrobe',label:'Anima 衣橱 V6',capabilities:{single:true}}]}=catalog;
  if(S.p!==page||modal.open)return;
  const quick=sources.filter(x=>x.id!=='pool'&&x.capabilities.single);
  const options=[...pools.map((p,i)=>[String(i),'本地池 · '+p.label]),...quick.map(x=>[x.id,x.label])];
  if (hasLibrary) options.push(['library','提示词库'],['favorites','提示词库 · 仅收藏']);
  if (!options.length) throw Error('暂无可用的单抽来源');
  const source=select(options,options[0][0],reset,'提示词来源');
  const seed=field('','抽词种子，留空随机',reset);
  seed.inputMode='numeric';
  const info=window.BridgeHelp.button('','随机搭配'),status=hint(''),text=area('','预览结果');
  text.readOnly=true;text.rows=7;
  status.setAttribute('aria-live','polite');
  let result=null;
  function reset(){
    result=null;insert.disabled=true;text.value='';status.textContent='';
    seed.hidden=['library','favorites'].includes(source.value);
    if (seed.hidden) {
      info.dataset.help = '从现有提示词库随机抽取一条正向提示词。';
      if (catalog.warning) status.textContent = '其他来源加载失败 · ' + catalog.warning;
      return;
    }
    const note=quick.find(x=>x.id===source.value)?.hint||'从本地提示词池抽取，保留原有占位符。';
    info.dataset.help=note+'\n\n种子留空会随机抽取，也可以填入整数复用一次搭配。先抽取预览，再点「追加到本页」插入新段落。';
  }
  const insert=btn('追加到本页',()=>{
    if(!result||!modal.open||!insert.isConnected)return;
    if(S.p!==page)throw Error('当前页面已切换，请重新预览');
    if(page.sections.length>=250)throw Error('本页段落已满');
    const item=result;
    result=null;modal.close();
    addText(item.text,item.source==='library'?'提示词库':quick.find(x=>x.id===item.source)?.label||'随机池');
  },'primary');
  const draw=btn('抽取预览',async()=>{
    reset();
    const library = ['library','favorites'].includes(source.value);
    const data=library ? {random:true, favorite:source.value==='favorites'} : quick.some(x=>x.id===source.value)?{source:source.value}:{source:'pool',pool:pools[Number(source.value)].id};
    if(!library && seed.value.trim()){
      if(!/^\d+$/.test(seed.value.trim())||!Number.isSafeInteger(Number(seed.value))){
        status.textContent='请填写非负安全整数，或留空随机抽取';return;
      }
      data.seed=Number(seed.value);
    }
    draw.disabled=seed.disabled=source.disabled=true;
    status.textContent='正在抽取…';
    try{
      const item = library ? (await BridgeSDK.api('/api/intake/prompts/cards', {
        method:'POST',body:JSON.stringify(data)
      })).items[0] : await request('preview',data);
      if(!modal.open||!draw.isConnected||S.p!==page)return;
      if(library){
        result={text:item.p,source:'library'};text.value=item.p;
        status.textContent=item.label;insert.disabled=false;return;
      }
      result=item;text.value=item.text;
      status.textContent=[item.version&&('V'+item.version),'抽词种子 '+item.seed,item.summary].filter(Boolean).join(' · ');
      insert.disabled=false;
    }catch(error){
      status.textContent=error.message;
    }finally{
      draw.disabled=seed.disabled=source.disabled=false;
    }
  });
  reset();
  dialog('随机搭配',row(source,info),seed,row(draw,insert),status,text);
}

function tagsView(){
  const frame=el('iframe'),ticket=M.id();
  frame.src='/plugin/tag_library/?picker=extractor&ticket='+ticket;
  function receive(e){
    if(!modal.open||!frame.isConnected||e.origin!==location.origin||e.source!==frame.contentWindow||
      e.data?.type!=='bridge.taglibrary.pick'||e.data.ticket!==ticket||!Array.isArray(e.data.tags))return;
    addText(e.data.tags.join(', '),'图鉴');modal.close();
  }
  window.addEventListener('message',receive);modal.addEventListener('close',()=>window.removeEventListener('message',receive),{once:true});
  dialog('素材中心 · 选择标签',frame);
}
const archivePath='/api/intake/styles',recipePath='/api/intake/recipes',imageIndex='/api/intake/assets';
const materialURL=(path,params)=>path+'?'+new URLSearchParams(params);
const shortKey=value=>String(value||'').slice(0,10);
const archiveLabel=it=>[it.library_name||it.library_id,it.path||it.file,shortKey(it.archive_version)].filter(Boolean).join(' · ');
function assetRead(path,params,signal){
  // BridgeSDK only installs its default timeout if the caller supplies no signal.
  const request=signal&&AbortSignal.any([signal,AbortSignal.timeout(45000)]);
  return BridgeSDK.api(params?materialURL(path,params):path,{signal:request});
}
async function assetSource(name,{q='',library,cursor,signal}={}){
  if(name==='画风档案'){
    const data=await assetRead(archivePath,{q,limit:500},signal);
    if(data.hint)throw Error('画风库未连接');
    return {limited:data.items.length===500,items:data.items.map(it=>({...it,name:it.title+' · '+archiveLabel(it)}))};
  }
  if(name==='抽取器'){
    if(!library){
      const {libraries}=await assetRead('/api/extractor/v1/libraries',null,signal);
      library=libraries.map(x=>x.id).join(',');
      if(!library||signal?.aborted)return {items:[],total:0};
    }
    const params={limit:80,library};
    if(q){
      params.q=q;
      params.ignore_case=1;
    }
    if(cursor!=null)params.cursor=cursor;
    const page=await assetRead('/api/extractor/v1/entries',params,signal);
    return {...page,library};
  }
  return assetRead('/api/presets',{type:name==='LoRA 预设'?'lora':'prompt'},signal);
}
async function checkArchive(it){
  const {items}=await BridgeSDK.api(materialURL(archivePath,{q:it.file,limit:500}));
  const matches=items.filter(x=>x.library_id===it.library_id&&x.path===it.path&&x.file===it.file);
  const [found]=matches;
  if(matches.length!==1||!it.archive_version||found.archive_version!==it.archive_version||
     found.archive_status!==it.archive_status||JSON.stringify(found.archive_groups)!==JSON.stringify(it.archive_groups))
    throw Error('画风档案已变更或离线，请刷新后重新选择');
}
async function readRecipe({scope,recipe_id,version},revision,signal){
  const data=await BridgeSDK.api(materialURL(recipePath,{view:'recipe',scope,recipe_id,version}),{signal});
  const item=data.item;
  if(!scope||!recipe_id||!version||data.scope!==scope||data.revision!==revision||
     item?.scope!==scope||item.recipe_id!==recipe_id||item.version!==version||!item.snapshot)
    throw Error('配方或来源已变化，请刷新后重新选择');
  return item;
}
function recipeWorkflow(item,title,positive,revision){
  const {loras,model,model_version,params,negative}=item.snapshot;
  const groups=item.snapshot.groups??(Array.isArray(loras)?[{stage:'unknown',loras}]:[]);
  if(!Array.isArray(groups)||groups.some(group=>!Array.isArray(group?.loras)))
    throw Error('画风分组格式待确认，请先核对配方');
  const {scope,recipe_id,version}=item;
  const data={title,positive,negative,params,recipe:{scope,recipe_id,version,revision}};
  if(!groups.some(group=>group.loras.length))return data;
  // Toolflow interprets a top-level scope as an asset reference, not a recipe.
  return {...data,archive:{title,model,model_version,archive_groups:groups,archive_version:version,archive_status:'complete'}};
}
function materialActions({title,record,positive,style,workflow,verify}){
  const page=S.p,series=S.s,generation=S.pageRequest;
  const actions=row();
  function recipe(words){
    const {scope,recipe_id,version,title}=record;
    if(scope && recipe_id && version)return {scope,recipe_id,version,title,words};
  }
  function updateSeries(key,value,label){
    const patch={[key]:value};
    if(key==='style')patch.styleRecipe=recipe(value);
    const doc={...S.doc,series:S.doc.series.map(s=>s===series?{...s,...patch}:s)};
    if(new TextEncoder().encode(JSON.stringify(doc)).length>8*1024*1024)throw Error('导入后工程超过 8 MiB，请先清理内容');
    Object.assign(series,patch);modal.close();change(label,true);
  }
  let pending=false;
  const action=(label,apply)=>btn(label,async()=>{
    if(pending)return;
    pending=true;
    try{
      if(verify)await verify();
      if(!modal.open||!actions.isConnected||S.pageRequest!==generation||page!==S.p||series!==S.s)return;
      if(conflict)throw Error('请先解决工程版本冲突');
      return await apply();
    }finally{pending=false;}
  });
  if(positive)actions.append(action('追加到正文',()=>{
    M.importPrompts(S.doc,series,page,[{title:[...title].slice(0,256).join(''),text:positive,recipe:recipe(positive)}],false);
    S.mode='写词';modal.close();change('导入素材',true);
  }));
  if(style)actions.append(action('设为系列画风',()=>{
    if(!M.validPrompt(style))throw Error('画风超过 100 万字');
    updateSeries('style',style,'系列画风');
  }));
  if(workflowEnabled())actions.append(action('发到工作流',workflow));
  actions.append(action('存入本系列笔记',()=>{
    const notes=series.notes+'\n'+JSON.stringify(record);
    if([...notes].length>32000)throw Error('系列笔记最多 32000 字');
    updateSeries('notes',notes,'记录素材');
  }));
  return actions;
}
async function assets(name,it,signal){
  const page=S.pageRequest;
  const type=name==='LoRA 预设'?'lora':'prompt';
  let d=it;
  const current=()=>!signal?.aborted&&page===S.pageRequest;
  try{
    if(name==='抽取器'){
      if(!it.library_id||it.id==null)throw Error('缺少条目来源，请刷新后重新选择');
      d=await assetRead('/api/extractor/v1/entry',{library:it.library_id,id:it.id},signal);
      if(d.library_id!==it.library_id||d.id!==it.id)throw Error('抽取器条目已变化，请刷新后重新选择');
    }
    if(name.endsWith('预设'))d=(await assetRead('/api/presets',{type,name:it.name},signal)).preset;
  }catch(error){
    if(current())throw error;
    return;
  }
  if(!current())return;
  const archive=name==='画风档案';
  const value=d.positive||d.prompt||d.text||d.content||d.entry?.text||d.prompt_text||d.trigger||d.style_words||'';
  if(type==='lora'&&Array.isArray(d.items)&&!workflowEnabled())return workflowPicker(d.items,signal);
  const title=archive?[name,archiveLabel(it),it.title].join(' · '):name;
  dialog(name,hint(title),el('pre','',JSON.stringify(d,null,2)),materialActions({title,record:d,positive:value,
    style:value,verify:archive?()=>checkArchive(it):null,
    workflow:()=>workflowDestination(workflowAsset(name,it,d,value))}),
    ...(type==='lora'?[btn('在创作台编辑',()=>workflowPicker(d.items))]:[]));
}
function recipeDetail(item,revision,open){
  const {scope,recipe_id,version,snapshot}=item;
  const title=['画风配方',shortKey(recipe_id),shortKey(version),item.title].join(' · ');
  const versions=select(item.versions.map(v=>[v.version,[v.version===item.current_version?'当前':'历史',v.title,
    v.created_at,shortKey(v.version)].join(' · ')]),version,v=>open({scope,recipe_id,version:v}),'配方版本');
  const words=[...new Set([snapshot.style_words,snapshot.artist].filter(v=>typeof v==='string'&&v.trim()))].join(', ');
  const positive=[snapshot.positive,words,snapshot.trigger].find(v=>typeof v==='string'&&v.trim());
  const detail=el('div','materialDetail',el('strong','',title),versions);
  const sources=item.sources.filter(x=>x.recipe_version===version);
  for(const x of sources.length?sources:[item.source]){
    const kind={asset:'资源库',manual:'手工配方',style:'工作流预设','intake-style':'画风档案'}[x.type];
    detail.append(hint([kind,x.library_name,x.file,x.workflow,x.source].filter(Boolean).join(' · ')));
  }
  if(item.candidate)detail.append(hint('候选配方，请核对模型、画风词和阶段'));
  const record={scope,recipe_id,version,title:item.title,snapshot};
  if(window.parent?.MimiWorks?.related)detail.append(btn('查看关联原图',()=>
    window.parent.MimiWorks.related({recipe:{scope,recipe_id,version}})));
  const verify=async()=>{
    const latest=await readRecipe(item,revision);
    if(JSON.stringify(latest.snapshot)!==JSON.stringify(snapshot))throw Error('配方内容已变化，请重新选择');
  };
  detail.append(materialActions({title,record,positive,style:words||positive,
    workflow:()=>workflowDestination(recipeWorkflow(item,title,positive,revision),verify),verify}),
    el('pre','',JSON.stringify(snapshot,null,2)));
  return detail;
}

const imageIssues={offline:'原图离线',missing:'原图缺失',modified:'原图已修改',moved:'原图已移动',denied:'原图无访问权限'};
function imageChoice(kind,item,page){
  const {scope,relative,resource_id,version}=item;
  if(page.legacy){
    if(!relative||scope!==page.scope)throw Error('输出目录已变化，请刷新');
    const thumb=materialURL('/api/image',{path:relative});
    return {ref:{scope,relative},title:relative,label:'默认输出 · 兼容模式',thumb,legacy:item};
  }
  if(!scope||!version||item.kind!=='image')throw Error('图片缺少来源或版本，请刷新');
  if(kind==='index'){
    if(scope!==page.scope||!resource_id)throw Error('资源索引已变化，请刷新');
    const ref={scope,resource_id,version};
    const title=item.slug||item.caption||'资源 #'+item.id;
    const label=[item.storage==='external'?'外部引用':'库内托管',shortKey(resource_id),shortKey(version),imageIssues[item.last_status]].filter(Boolean).join(' · ');
    return {ref,title,label,thumb:materialURL(imageIndex+'/preview',{...ref,size:320})};
  }
  if(!relative)throw Error('图片缺少相对路径');
  const ref={scope,relative,version};
  const source=page.sources.find(x=>x.scope===scope);
  if(!source)throw Error('图库来源已变化，请刷新');
  return {ref,title:relative,label:source.name+' · '+shortKey(scope),thumb:materialURL('/api/gallery/thumb',{...ref,size:320})};
}
async function originalImage({ref,title,label,legacy,thumb},signal){
  const {scope,resource_id,relative,version}=ref;
  let url=materialURL('/api/gallery/file',ref),name=relative;
  if(legacy){
    const data=await BridgeSDK.api(materialURL('/api/images',{kind:'image',file:relative,limit:1}),{signal});
    const [fresh]=data.items;
    if(data.scope!==scope||fresh?.relative!==relative||fresh.size!==legacy.size||fresh.mtime!==legacy.mtime)
      throw Error('默认输出或文件已变化，请重新选择');
    url=thumb;
  }else if(resource_id){
    const data=await BridgeSDK.api(materialURL(imageIndex,ref),{signal});
    if(data.scope!==scope||data.resource_id!==resource_id||data.version!==version||data.kind!=='image')
      throw Error('资源版本已变化，请刷新');
    const original=data.variants.find(v=>v.role==='original');
    const ext={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[original?.mime];
    if(!ext)throw Error(imageIssues[data.last_status]||'没有可用的 PNG、JPEG 或 WebP 原图');
    name='资源-'+data.id+'.'+ext;
    url=materialURL(imageIndex+'/original',ref);
  }
  const response=await fetch(url,{signal,cache:'no-store'});
  if(!response.ok)throw Error(response.status===403?'原图无访问权限':'原图离线、缺失或版本已变化，请刷新后重试');
  const blob=await response.blob();
  return {file:new File([blob],name,{type:blob.type}),origin:label+' · '+title,
    resource:resource_id?{scope,resource_id}:{scope,relative},version};
}
async function materialPage(kind,q,position,signal){
  const limit=24,offset=position.offset||0;
  const get=(path,params)=>BridgeSDK.api(materialURL(path,params),{signal});
  if(kind==='archive'){
    const data=position.archives||await get(archivePath,{q,limit:500});
    if(data.hint)throw Error('画风库未连接');
    const total=data.items.length;
    return {items:data.items.slice(offset,offset+limit),total,position:{offset,archives:data},
      next:offset+limit<total?{offset:offset+limit,archives:data}:null,
      note:total===500?'已达档案查询上限，请按文件名或关键词缩小范围':''};
  }
  if(kind==='gallery'){
    let sources;
    if(!position.legacy){
      try{sources=await BridgeSDK.api('/api/gallery/sources',{signal});}
      catch(e){if(position.snapshot||e.status!==404)throw e;}
    }
    // Only a host without the multi-source API may use the older output list.
    if(!sources){
      const data=await get('/api/images',{kind:'image',q,limit,offset});
      if(position.scope&&position.scope!==data.scope)throw Error('输出目录已变化，请刷新');
      const end=offset+data.items.length;
      return {...data,legacy:true,total:data.count,position:{legacy:true,scope:data.scope,offset},
        next:end<data.count?{legacy:true,scope:data.scope,offset:end}:null};
    }
    const offline=sources.items.filter(x=>x.available===false).map(x=>x.name);
    let data;
    try{data=await get('/api/gallery/list',{kind:'image',q,limit,...position});}
    catch(e){
      if(offline.length)throw Error('来源离线 · '+offline.join('、')+'。请重新连接或切换到已索引图片');
      throw e;
    }
    if(!data.snapshot||position.snapshot&&position.snapshot!==data.snapshot)throw Error('图库已变化，请刷新');
    return {items:data.items,sources:sources.items,total:data.count,position:{offset,snapshot:data.snapshot},
      next:data.more?{offset:offset+data.items.length,snapshot:data.snapshot}:null,
      note:[offline.length?'来源离线 · '+offline.join('、'):'',data.pending?data.pending+' 项待提取，可再次搜索':''].filter(Boolean).join(' · ')};
  }
  const recipe=kind==='recipe',view=recipe?'recipe':'image';
  const params={view,limit,filters:JSON.stringify(q?{q}:{})};
  if(position.scope)params.scope=position.scope;
  if(position.cursor)params.cursor=position.cursor;
  const data=await get(recipe?recipePath:imageIndex,params);
  if(!data.scope||position.scope&&position.scope!==data.scope||position.revision!=null&&position.revision!==data.revision)
    throw Error('索引已变化，请刷新');
  const current={scope:data.scope,revision:data.revision,cursor:position.cursor};
  return {...data,total:data.counts[recipe?'recipe':'total'],position:current,
    next:data.next_cursor?{...current,cursor:data.next_cursor}:null};
}
function galleryView(){return materialPicker(true);}
function materialPicker(images,onReference){
  const page=S.pageRequest,root=el('div','unified'),content=div(),status=hint('');
  const sources=images?[['gallery','图库 · 全部来源'],['index','已索引图片']]:[['recipe','画风配方'],['archive','画风档案']];
  if(onReference)sources.splice(0,1);
  const source=select(sources,sources[0][0],search,'资料来源');
  const query=field('',images?'搜索文件名或提示词':'搜索名称或画风词',()=>{},'search');
  query.className='grow';query.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)search();};
  status.setAttribute('role','status');
  root.append(row(source,query,btn('搜索',search)),status,content);
  if(onReference)onReference.root.replaceChildren(btn('返回服装编辑',()=>{
    request?.abort();
    onReference.back();
  }),root);
  else dialog(images?'图库选图':'画风配方与档案',root);
  let request,term;
  // A queued close event may arrive after the next picker has already opened.
  modal.addEventListener('close',()=>{
    if(!modal.open||!root.isConnected)request?.abort();
  },{once:true});
  async function load(fn){
    request?.abort();request=new AbortController();
    const {signal}=request;
    const live=()=>!signal.aborted&&modal.open&&root.isConnected&&page===S.pageRequest;
    status.textContent='正在读取…';
    try{await fn(signal,live);}
    catch(e){if(live())status.textContent=e.message;}
  }
  function search(){
    term=query.value.trim();
    query.placeholder=source.value==='index'?'搜索提示词、模型或 LoRA':images?'搜索文件名或提示词':'搜索名称或画风词';
    query.setAttribute('aria-label',query.placeholder);
    return show({},[]);
  }
  function show(position,previous){
    const kind=source.value;
    content.replaceChildren();
    return load(async(signal,live)=>{
      const data=await materialPage(kind,term,position,signal);
      if(!live())return;
      const list=el('div','materialList'+(images?' gallery':'')),nav=row();
      const count=data.items.length?'第 '+(previous.length+1)+' 页 · 共 '+data.total+' 项':'暂无匹配记录';
      const summary=[count,data.note].filter(Boolean).join(' · ');
      const back=()=>{request.abort();content.replaceChildren(nav,list);status.textContent=summary;};
      function open(ref){
        content.replaceChildren(btn('返回列表',back));
        return load(async(signal,active)=>{
          const item=await readRecipe(ref,data.revision,signal);
          if(!active())return;
          status.textContent='';content.append(recipeDetail(item,data.revision,open));
        });
      }
      function choose(choice){
        if(onReference){
          if(!modal.open||!root.isConnected||page!==S.pageRequest)return;
          request.abort();
          return onReference.back(choice.ref);
        }
        return load(async(signal,active)=>{
          const before=S.inspectRequest;
          const selected=await originalImage(choice,signal);
          if(!active()||before!==S.inspectRequest)return;
          modal.close();await run(inspectImage)(selected.file,selected);
        });
      }
      for(const item of data.items){
        if(images){
          if(item.relative&&!/\.(png|jpe?g|webp)$/i.test(item.relative))continue;
          const choice=imageChoice(kind,item,data),img=el('img');
          img.loading='lazy';img.alt='';img.src=choice.thumb;
          const button=btn('',()=>choose(choice),'',choice.label+' · '+choice.title);
          button.append(img,choice.title,hint(choice.label));list.append(button);
        }else if(kind==='recipe'){
          if(item.scope!==data.scope||!item.recipe_id||!item.version)throw Error('配方来源已变化，请刷新');
          const button=btn(item.title,()=>open(item));
          button.append(hint([item.model,item.style_words,shortKey(item.recipe_id),shortKey(item.version)].filter(Boolean).join(' · ')));
          list.append(button);
        }else{
          const button=btn(item.title,()=>assets('画风档案',item));button.append(hint(archiveLabel(item)));list.append(button);
        }
      }
      if(previous.length)nav.append(btn('上一页',()=>show(previous.at(-1),previous.slice(0,-1))));
      if(data.next)nav.append(btn('下一页',()=>show(data.next,[...previous,data.position])));
      status.textContent=summary;content.replaceChildren(nav,list);
      if(data.items.length&&!list.children.length)list.append(hint('本页没有可用的 PNG、JPEG 或 WebP 图片'));
    });
  }
  return search();
}
function dataURL(f){
  return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(f);});
}
function scaledCanvas(img,size,white=false){
  const c=el('canvas'),k=Math.min(1,size/Math.max(img.width,img.height));
  c.width=Math.max(1,Math.round(img.width*k));c.height=Math.max(1,Math.round(img.height*k));
  const ctx=c.getContext('2d');
  if(white){ctx.fillStyle='white';ctx.fillRect(0,0,c.width,c.height);}
  ctx.drawImage(img,0,0,c.width,c.height);
  return c;
}
async function previewImage(f,size=1536){
  const img=await createImageBitmap(f);
  try{return scaledCanvas(img,size,true).toDataURL('image/jpeg',.87);}
  finally{img.close();}
}
async function tagImage(f){
  const img=await createImageBitmap(f);
  try{
    // Preserve alpha while staying under the existing attachment limit.
    for(let size=2048;size>=512;size=Math.floor(size*.75)){
      const png=scaledCanvas(img,size).toDataURL('image/png');
      if(png.startsWith('data:image/png;base64,')&&png.length<=Math.ceil(4*1024*1024/3)*4+22)return png;
    }
    throw Error('图片无法转换为打标用 PNG');
  }finally{img.close();}
}
async function attachFile(f){
  const s=S.s,chat=conversation(),seq=S.fileRequest=(S.fileRequest||0)+1;
  let attachment;
  if(f.type.startsWith('image/'))attachment={name:f.name,image:await previewImage(f)};
  else {if(f.size>40000)throw Error('文本附件过大');attachment={name:f.name,text:await f.text()};}
  if(s!==S.s||chat!==conversation()||seq!==S.fileRequest)return;
  S.attachment=attachment;assistant();
}
async function inspectImage(f,{origin,resource,version}={}){
  const seq=S.inspectRequest=(S.inspectRequest||0)+1;
  const mode=S.mode;
  if(S.image?.busy){S.image.busy=false;editor();}
  const img=await createImageBitmap(f);
  const useOriginal=f.size<4100000&&img.width*img.height<=24000000&&/^image\/(png|jpeg|webp)$/.test(f.type);
  let image;
  try{image=scaledCanvas(img,1536,true).toDataURL('image/jpeg',.87);}
  finally{img.close();}
  if(seq!==S.inspectRequest||S.mode!==mode)return;
  const current={name:f.name,image,file:f,small:!useOriginal,origin,resource,version};
  S.image=current;S.mode='反推';render();
  const live=()=>seq===S.inspectRequest&&S.image===current;
  try{
    if(useOriginal){
      const original=await dataURL(f);
      if(!live())return;
      current.original=original;
      const result=await api('inspect',{image:original});
      if(!live())return;
      current.metadata=result.metadata;
    }
  }catch(e){if(live())current.warning=e.message;}
  if(!live())return;
  try{
    const data=await api('models');
    if(live())current.models=data.items;
  }catch(e){if(live())current.modelError=e.message;}
  if(live()&&S.mode==='反推')editor();
}
function visionView(root){
  const source=S.image;
  root.append(row(btn('导入图片',()=>pick('image/*',inspectImage),'primary'),btn('从图库选择',galleryView)));
  const drop=el('div','drop',source?source.origin||source.name:'拖入或粘贴图片');
  drop.ondragover=e=>e.preventDefault();drop.ondrop=run(e=>{e.preventDefault();return inspectImage(e.dataTransfer.files[0]);});
  root.append(drop);if(!source)return;
  const img=el('img','photo');img.src=source.image;
  const attachment={name:source.name,image:source.image};
  const analyze=refresh=>{
    if(S.side)return notify('请先回主对话再反推');
    return ask('vision','反推画面',undefined,undefined,false,{refresh,image:source});
  };
  root.append(img,row(btn('视觉模型反推',()=>analyze(false)),btn('重新反推',()=>analyze(true)),
    btn('添加到对话',()=>{S.fileRequest=(S.fileRequest||0)+1;S.attachment=attachment;assistant();})));
  if(workflowEnabled())root.append(row(btn('工作流反查',()=>workflowImage(source.file)),
    btn('用作参考图',()=>workflowImage(source.file,true))));
  if(source.small)root.append(hint('未提取原图元数据，打标时会单独转换为 PNG'));
  if(source.warning)root.append(hint(source.warning));
  for(const [k,v] of Object.entries(source.metadata||{})){
    const box=area(v,'原图参数',text=>source.metadata[k]=text);
    root.append(el('strong','sub',k),box,btn('加入文稿',()=>addText(box.value,'原图参数')));
  }
  const model=select(source.models||[],source.model,v=>source.model=v,'本地打标模型');
  const device=select([['cpu','CPU'],['auto','自动选择'],['cuda','CUDA'],['dml','DirectML']],S.tagDevice||'cpu',v=>S.tagDevice=v,'打标设备');
  async function tag(refresh){
    if(source.busy)return;
    const seq=S.inspectRequest;
    const live=()=>seq===S.inspectRequest&&S.image===source;
    source.busy=true;source.model=model.value;start.disabled=redo.disabled=model.disabled=device.disabled=true;
    start.textContent='打标中…';
    try{
      const input=source.original||await tagImage(source.file);
      if(!live())return;
      const result=await api('inspect',{image:input,model:model.value,device:device.value,
        resource:source.resource,version:source.version,refresh});
      if(live())source.result={...result,model:model.value,device:device.value};
    }catch(e){
      if(live())throw e;
    }finally{
      if(live()){
        source.busy=false;
        if(S.mode==='反推')editor();
      }
    }
  }
  const start=btn(source.busy?'打标中…':'运行打标',()=>tag(false)),redo=btn('重新打标',()=>tag(true));
  start.disabled=redo.disabled=model.disabled=device.disabled=!!source.busy;
  const guide=window.BridgeHelp.button(
    '把 WD14 的 model.onnx 和配套的 selected_tags.csv 放在 .state/creative_studio/models/模型名/ 下，运行环境需安装 numpy 和 onnxruntime。打标后可分别调整普通标签和角色标签的置信阈值，数值越大，保留的标签越少。','本地打标');
  root.append(row(el('strong','sub','本地打标'),guide),source.models?.length?row(model,device,start,redo):
    hint(source.modelError||(source.models?'未检测到 WD14。':'正在读取模型列表…')));
  if(source.result){
    const result=source.result;
    const fallback=['cuda','dml'].includes(result.device)&&result.provider_used==='CPUExecutionProvider';
    root.append(hint(result.model+' · '+result.provider_used+(fallback?'（所选设备不可用，已改用 CPU）':'')+
      (result.has_transparency?' · 检测到透明像素':'')));
    const tags=div(),chosen=new Set(),controls=row();
    const filters=source.filters??={general:.35,character:.85,skipBackground:false,excluded:new Set()};
    function filter(){
      chosen.clear();tags.replaceChildren();
      for(const t of result.items){
        if(t.score<(t.character?filters.character:filters.general))continue;
        if(result.has_transparency&&filters.skipBackground&&/^(white|black|gray|grey|simple|transparent)_background$/i.test(t.name))continue;
        const enabled=!filters.excluded.has(t.name);
        if(enabled)chosen.add(t.name);
        tags.append(check(t.name+' '+t.score.toFixed(2),enabled,on=>{
          if(on){filters.excluded.delete(t.name);chosen.add(t.name);}
          else{filters.excluded.add(t.name);chosen.delete(t.name);}
        }));
      }
    }
    if(result.has_transparency)controls.append(check('排除常见背景标签',filters.skipBackground,v=>{filters.skipBackground=v;filter();}));
    for(const [key,label] of [['general','普通'],['character','角色']]){
      const a=field(filters[key],label+'置信阈值',v=>{filters[key]=+v;filter();},'range');
      a.min=0;a.max=1;a.step=.01;a.value=filters[key];controls.append(hint(label),a);
    }
    filter();root.append(controls,tags,btn('加入选中标签',()=>addText([...chosen].join(', '),'反推标签')));
  }
}
window.addEventListener('paste',e=>{
  if(S.mode==='反推'&&!modal.open&&e.clipboardData.files.length)run(inspectImage)(e.clipboardData.files[0]);
});
