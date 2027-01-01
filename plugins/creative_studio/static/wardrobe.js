// Shared by the project editor and the workbench. No actor or image cache survives the dialog.
export const features = {hair:'发型',age:'年龄状态',accessories:'配饰',other:'其他特征'};
const byId = (items,id) => id && items?.find(item=>item.id===id);
const words = (...values) => values.filter(Boolean).join(', ');
const random = values => values[Math.floor(Math.random()*values.length)];

export function resolveLook(actor,look,expressions=[],sharedWardrobe) {
  const shared = look.scope==='shared';
  if(!shared && !actor?.oc)throw Error('请选择原创角色');
  const source = shared && byId(sharedWardrobe?.sets,look.setId);
  const owned = shared ? actor.sharedWardrobe : actor.wardrobe;
  const outfit = source || byId(owned?.sets,look.setId);
  const link = source && owned?.links?.find(item=>item.setId===source.id);
  const local = link?.override;
  const style = byId(outfit?.styles,look.styleId);
  const view = byId(outfit?.views,look.viewId);
  const override = view && style?.views?.find(item=>item.viewId===view.id);
  const missing = [];
  if(!outfit)missing.push('套装');
  if(look.styleId && !style)missing.push('变种');
  if(look.viewId && !view)missing.push('视角');
  const layers = [outfit,style,view,override,local].filter(Boolean);
  const prompts = {positive:'',negative:''};
  const appearance = {};
  const images = [];
  for(const layer of layers) {
    if(layer.mode!=='inherit') {
      for(const key of ['positive','negative']) {
        // A role may override just one side, even when replacing the composed words.
        if(layer===local && !Object.hasOwn(layer,key))continue;
        const value = layer[key]?.trim();
        prompts[key] = layer.mode==='replace' ? value || '' : words(prompts[key],value);
      }
    }
    for(const key of [...Object.keys(features),'expressionId']) {
      if(Object.hasOwn(layer,key))appearance[key] = layer[key];
    }
    images.unshift(...(layer.previews || []));
  }
  const traits = [];
  for(const [key,label] of Object.entries(features)) {
    const value = look[key] ?? appearance[key];
    if(look[key] && look[key]!==appearance[key] && !actor.variants?.[key]?.includes(value))missing.push(label);
    traits.push(value);
  }
  const expressionId = look.expressionId ?? appearance.expressionId;
  const face = byId(expressions,expressionId);
  if(expressionId && !face)missing.push('表情');
  const positive = words(actor.title,actor.traits,...traits,prompts.positive,face?.text);
  return {outfit,style,view,appearance,images,missing,positive,negative:prompts.negative,prompts,link};
}

export function previewNode(item,label,album=[item]) {
  const image = document.createElement('img');
  image.studioAlbum={items:album,index:album.indexOf(item)};
  image.title='查看图片 · '+label;
  image.loading = 'lazy';
  image.alt = label;
  image.onerror = ()=>image.replaceWith(node('span','hint','预览缺失 · '+label));
  if(item.workRef) {
    const {work_id,role,sha256}=item.workRef;
    image.dataset.workRef=JSON.stringify({work_id,role,sha256});
    const path='/api/creative_studio/preview-file?'+new URLSearchParams({work_id,role,sha256});
    image.src=globalThis.withToken ? globalThis.withToken(path) : path;
  } else if(item.ref) {
    const {scope,resource_id,version} = item.ref;
    const preview = '/api/intake/assets/preview?'+new URLSearchParams({scope,resource_id,version});
    // These are the index service's two existing read variants. The project only stores the source reference.
    image.sizes = 'auto';
    image.srcset = preview+'&size=320 320w, '+preview+'&size=640 640w';
    image.src = preview;
  } else if(/^data:image\/(jpeg|png|webp);base64,/.test(item.image))image.src = item.image;
  return image;
}

function node(tag,cls,...children) {
  const element = document.createElement(tag);
  element.className = cls;
  for(const child of children)if(child!=null)element.append(child);
  return element;
}
const line = (...items)=>node('div','lookLine',...items);
function button(text,action,cls='') {
  const element = node('button',cls,text);
  element.type = 'button';
  element.onclick = action;
  return element;
}
function dropdown(label,items,value,select) {
  const control = node('select','');
  for(const [id,title] of items)control.add(new Option(title,id));
  control.value = value;
  control.onchange = ()=>select(control.value);
  return node('label','',label,control);
}
function tile(title,photo,active,choose) {
  const item = button(title,choose,'lookTile');
  item.setAttribute('aria-pressed',String(active));
  if(photo)item.prepend(previewNode(photo,title));
  return item;
}
function options(values){return [...new Set(values.filter(Boolean))].map(name=>[name,name]);}

export function mountWardrobe(root,{characters,expressions=[],actorId,initial,actions,sharedWardrobe,tab,includeLoras}) {
  if(!document.querySelector('link[data-wardrobe]')) {
    const sheet = document.createElement('link');
    sheet.rel = 'stylesheet';
    sheet.dataset.wardrobe = '';
    sheet.href = '/plugin/creative_studio/wardrobe.css';
    document.head.append(sheet);
  }
  const actors = sharedWardrobe ? characters : characters.filter(actor=>actor.oc);
  if(!actors.length && tab!=='public') {
    root.replaceChildren(node('p','hint','请先在角色库新建角色和公共款，或为原创角色（OC）添加专属套装。'));
    return;
  }
  root.classList.add('wardrobe');
  const head = line(), tabs = line(), filters = line(), catalog = node('div','lookGrid'), detail = node('div','lookDetail');
  const more = line(), note = node('div','hint');
  const query = node('input','');
  query.type = 'search';
  query.placeholder = '搜索套装、变种或标签';
  query.setAttribute('aria-label',query.placeholder);
  query.oninput = ()=>{filter();};
  root.replaceChildren(head,tabs,filters,query,catalog,more,note,detail);
  let actor, sets, category, tag, look, limit, active, links, linkedOnly, includeLinks;
  const selectionFor = set=>active==='oc' ? {setId:set.id} : {scope:'shared',setId:set.id};
  const resolve = choice=>resolveLook(actor,choice,expressions,sharedWardrobe);
  function switchActor(next,saved,requested,include) {
    if(actor!==next) {
      const preset=next.defaultChoice;
      if(!saved && !requested && (next.oc || preset?.look?.scope==='shared')) {
        saved=preset?.look;
        include ??= preset?.includeLoras;
      }
      if(!saved && !requested)requested=active;
      includeLinks=include ?? !!next.loraLinks?.length;
    } else if(include!==undefined)includeLinks=include;
    actor = next;
    const copies = actor.sharedWardrobe?.sets || [];
    const catalogSets = sharedWardrobe?.sets || [];
    const sharedChoice = saved?.scope==='shared';
    const selectedTab = sharedChoice && byId(copies,saved.setId) ? 'saved' : 'public';
    active = requested || (sharedChoice ? selectedTab : 'oc');
    if(!sharedWardrobe)active='oc';
    if(active==='oc' && !actor.oc)active=catalogSets.length || !copies.length ? 'public' : 'saved';
    links = new Map(actor.sharedWardrobe?.links?.map(link=>[link.setId,link]));
    linkedOnly = false;
    sets = active==='oc' ? actor.wardrobe?.sets || [] : active==='saved' ? copies : catalogSets;
    category = tag = query.value = '';
    limit = 24;
    const compatible = sharedChoice ? active===selectedTab : active==='oc';
    const fallback = active==='oc' ? actor.wardrobe?.preset : {scope:'shared'};
    look = {...(compatible && saved ? saved : fallback)};
    if(!look.setId && sets.length)look = selectionFor(sets[0]);
    head.replaceChildren();
    if(actors.length)head.append(dropdown(sharedWardrobe?'试穿角色':'原创角色',
      actors.map(a=>[a.id,[a.title,a.category].filter(Boolean).join(' · ')]),actor.id,id=>switchActor(byId(actors,id))));
    else head.append(node('span','hint','先整理公共款。新建角色后即可试穿和关联。'));
    for(const other of actors) {
      if(actor.oc && other.oc && (actor.formIds?.includes(other.id) || other.formIds?.includes(actor.id)))
        head.append(button('形态 · '+other.title,()=>switchActor(other)));
    }
    tabs.replaceChildren();
    if(sharedWardrobe) {
      const sections = [['public','公共服装库']];
      if(actor.id)sections.push(['saved','独立副本']);
      if(actor.oc)sections.unshift(['oc','专属衣柜']);
      for(const [key,label] of sections) {
        const item=button(label,()=>switchActor(actor,null,key),'lookTab');
        item.setAttribute('aria-pressed',String(active===key));
        tabs.append(item);
      }
      if(active==='public' && links.size) {
        const linked=button('只看已关联 · '+links.size,()=>{
          linkedOnly=!linkedOnly;
          linked.setAttribute('aria-pressed',String(linkedOnly));
          filter();
        },'lookTab');
        linked.setAttribute('aria-pressed','false');
        tabs.append(linked);
      }
    }
    const records = sets.flatMap(set=>[set,...(set.styles || [])]);
    const categories = options(records.map(set=>set.category));
    const tags = options(records.flatMap(set=>set.tags || []));
    filters.replaceChildren(dropdown('服装分类',[['','全部分类'],...categories],'',value=>{
      category=value;filter();
    }),dropdown('标签',[['','全部标签'],...tags],'',value=>{tag=value;filter();}),
    button('随机搭配',shuffle));
    if(active==='oc' && actor.wardrobe?.preset)filters.append(button('恢复默认展示',()=>switchActor(actor,actor.wardrobe.preset)));
    const preset=actor.defaultChoice;
    if(preset?.look && (actor.oc || preset.look.scope==='shared'))filters.append(button('恢复默认搭配',()=>
      switchActor(actor,preset.look,undefined,preset.includeLoras)));
    refresh();
  }
  function matches(set,style) {
    if(linkedOnly && !links.has(set.id))return false;
    const tags = [...(set.tags || []),...(style?.tags || [])];
    const categories = [set.category,style?.category];
    return (!category || categories.includes(category)) && (!tag || tags.includes(tag)) &&
      [set.title,style?.title,...categories,...tags].join(' ').toLowerCase().includes(query.value.trim().toLowerCase());
  }
  function candidates() {
    return sets.filter(set=>matches(set) || set.styles?.some(style=>matches(set,style)));
  }
  function filter() {
    limit=24;
    const selected=byId(sets,look.setId);
    if(!selected || !matches(selected,byId(selected.styles,look.styleId))) {
      const set=candidates()[0];
      if(set)return chooseSet(set);
      look=active==='oc'?{}:{scope:'shared'};
    }
    refresh();
  }
  function chooseSet(set) {
    look=selectionFor(set);
    if(!matches(set))look.styleId=set.styles.find(style=>matches(set,style)).id;
    refresh();
  }
  function shuffle() {
    const set = random(candidates());
    if(!set){note.textContent='当前筛选下没有可搭配的服装。';return;}
    const style = random([null,...(set.styles || [])].filter(s=>matches(set,s)));
    const view = random(set.views || []);
    look = selectionFor(set);
    if(style)look.styleId = style.id;
    if(view)look.viewId = view.id;
    const {appearance} = resolve(look);
    for(const key of Object.keys(features)) {
      if(!Object.hasOwn(appearance,key) && actor.variants?.[key]?.length)look[key]=random(actor.variants[key]);
    }
    if(!Object.hasOwn(appearance,'expressionId') && expressions.length)look.expressionId=random(expressions).id;
    refresh();
  }
  function drawCatalog() {
    const choices = candidates();
    catalog.replaceChildren();
    const covers=[];
    const shared=look.scope==='shared';
    const owned=shared && actor.oc ? new Set([
      ...(actor.sharedWardrobe?.sets || []).map(set=>set.id),
      ...(actor.sharedWardrobe?.links || []).map(link=>link.setId)
    ]) : null;
    for(const set of choices.slice(0,limit)) {
      const preset=active==='oc' && actor.wardrobe?.preset;
      const cover=preset?.setId===set.id && resolve(preset).images;
      const image=byId(cover || [],preset?.previewId) || cover?.[0] || set.previews?.[0] ||
        set.styles?.find(item=>item.previews?.length && matches(set,item))?.previews[0] ||
        set.views?.find(item=>item.previews?.length)?.previews[0];
      const card=tile(set.title,image,look.setId===set.id,()=>chooseSet(set));
      const link=links.get(set.id);
      if(link)card.append(node('small','lookBadge',link.override?'已关联 · 局部覆盖':'已关联'));
      const metadata=[set.category,...(set.tags||[]),set.styles?.length && set.styles.length+' 个变种'].filter(Boolean);
      if(metadata.length)card.append(node('small','hint',metadata.join(' · ')));
      catalog.append(card);
      if(actor.oc && (!shared || owned.has(set.id))) {
        const selection=shared ? {setId:set.id,scope:'shared'} : {setId:set.id};
        covers.push({root:card,insert:true,title:set.title,manual:!!image,
          target:{kind:'wardrobe',actorId:actor.id,look:selection}});
      }
    }
    if(covers.length && globalThis.BridgeSDK?.api)import('./preview-jobs.js')
      .then(jobs=>jobs.fillCovers(covers)).catch(error=>{if(catalog.isConnected)note.textContent=error.message;});
    more.replaceChildren();
    if(choices.length>limit)more.append(button('加载更多',()=>{limit+=24;drawCatalog();}));
    const empty = {oc:'这张角色卡还没有套装。',public:'公共服装库还没有套装。',saved:'在公共服装库选择「独立复制」，即可单独编辑副本。'};
    note.textContent = choices.length?'':sets.length?'没有匹配的服装。':empty[active];
  }
  function refresh() {
    drawCatalog();
    drawDetail();
  }
  function drawDetail() {
    detail.replaceChildren();
    const result = resolve(look);
    const {outfit,style,view,images,missing,appearance} = result;
    if(!byId(images,look.previewId))delete look.previewId;
    const chosen = byId(images,look.previewId) || images[0];
    if(outfit) {
      const styles = node('div','lookGrid');
      for(const item of [null,...(outfit.styles || [])]) {
        if(!matches(outfit,item))continue;
        const active = (item?.id || '')===(look.styleId || '');
        styles.append(tile(item?.title || '原版',item?.previews?.[0] || outfit.previews?.[0],active,()=>{
          if(item)look.styleId = item.id;
          else delete look.styleId;
          delete look.previewId;
          drawDetail();
        }));
      }
      detail.append(node('strong','',outfit.title));
      if(outfit.styles?.length || look.styleId)detail.append(styles);
      if(outfit.views?.length || look.viewId) {
        const views = [['','通用'],...(outfit.views || []).map(v=>[v.id,v.title])];
        detail.append(dropdown('当前视角',views,look.viewId || '',id=>{
          if(id)look.viewId=id;
          else delete look.viewId;
          delete look.previewId;
          drawDetail();
        }));
      }
      const caption=[outfit.title,style?.title,view?.title].filter(Boolean).join(' · ');
      const stage=node('div','lookStage');
      if(chosen) {
        stage.append(previewNode(chosen,caption,images));
        if(images.length>1) {
          const strip=node('div','lookStrip');
          images.forEach((image,index)=>strip.append(tile('预览 '+(index+1),image,image===chosen,()=>{
            look.previewId=image.id;
            drawDetail();
          })));
          stage.append(strip);
        }
      }
      const automatic=actor.oc && (look.scope!=='shared' || result.link || byId(actor.sharedWardrobe?.sets,look.setId));
      if(chosen || automatic)detail.append(stage);
      if(automatic && globalThis.BridgeSDK?.api) {
        const currentActor=actor, selected={...look};
        import('./preview-jobs.js').then(jobs=>{
          if(!stage.isConnected)return;
          return jobs.fillCovers([{root:stage,title:caption,insert:true,large:true,manual:!!chosen,
            target:jobs.wardrobeTarget(currentActor,selected)}]);
        }).catch(error=>{if(stage.isConnected)note.textContent=error.message;});
      }
      const choices=node('div','lookOptions');
      function option(key,label,items,base) {
        if(!items.length && !appearance[key] && !look[key])return;
        // Select values are local control keys. Real appearance text can contain arbitrary punctuation.
        const values=[['base',base?'随服装 · '+base:'随服装'],['none','不使用'],...items.map(([,name],i)=>[String(i),name])];
        let current='base';
        if(Object.hasOwn(look,key))current=look[key]?String(items.findIndex(([id])=>id===look[key])):'none';
        choices.append(dropdown(label,values,current,value=>{
          if(value==='base')delete look[key];
          else look[key]=value==='none'?'':items[Number(value)][0];
          drawDetail();
        }));
      }
      for(const [key,label] of Object.entries(features)) {
        option(key,label,options(actor.variants?.[key] || []),appearance[key]);
      }
      option('expressionId','表情',expressions.map(f=>[f.id,f.title]),byId(expressions,appearance.expressionId)?.title);
      detail.append(choices);
      const legacy=style?.legacy || outfit.legacy;
      if(legacy)detail.append(node('small','hint','旧档编号 · '+legacy));
      detail.append(node('pre','',result.positive));
      if(result.negative)detail.append(node('pre','','反向 · '+result.negative));
      if(actor.loraLinks?.length) {
        const toggle=node('input','');
        toggle.type='checkbox';
        toggle.checked=includeLinks;
        toggle.onchange=()=>{includeLinks=toggle.checked;drawDetail();};
        detail.append(node('label','',toggle,'带入关联 LoRA'),node('pre','',actor.loraLinks.map(item=>
          item.name+' · 模型 '+item.strength+' / CLIP '+item.clipStrength).join('\n')));
      }
    }
    if(look.setId && missing.length)detail.append(node('div','hint',missing.join('、')+'已移除，请重新选择。'));
    const toolbar = line();
    const error = node('div','lookError');
    error.setAttribute('role','alert');
    const selection = {actor,look:{...look},tab:active,...result,loraLinks:includeLinks?actor.loraLinks:undefined};
    const groups = new Map();
    for(const {title,run,primary,edit,group} of actions(selection)) {
      const action = button(title,async()=>{
        if(action.disabled || root.inert || !action.isConnected)return;
        root.inert=true;
        try {await run();}
        catch(e) {error.textContent=e.message;}
        finally {root.inert=false;}
      },primary?'primary':'');
      action.disabled = !edit && (!actor.id || !outfit || !!missing.length);
      if(group && !groups.has(group)) {
        const items=line();
        groups.set(group,items);
        detail.append(node('details','lookManage',node('summary','',group),items));
      }
      (groups.get(group) || toolbar).append(action);
    }
    if(actor?.id && outfit && globalThis.window?.parent?.MimiWorks?.related) {
      const ids = Object.fromEntries(['scope','setId','styleId','viewId'].filter(k=>look[k]).map(k=>[k,look[k]]));
      toolbar.append(button('查看关联原图',()=>window.parent.MimiWorks.related({wardrobe:{actorId:actor.id,look:ids}})));
    }
    detail.append(error,toolbar);
  }
  const start=byId(actors,actorId);
  switchActor(start || actors[0] || {title:'',clothes:[]},start || !actors.length ? initial : null,tab,includeLoras);
}
