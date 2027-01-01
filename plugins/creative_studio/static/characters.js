// Loaded by the classic creative studio scripts when the character tab opens.
const variantLabels = {hair:'发型', age:'年龄状态', accessories:'装饰', other:'其他特征'};
const undoByProject = new WeakMap();
const tagsOf = value=>[...new Set(value.split(/[,，、\n]/).map(x=>x.trim()).filter(Boolean))];
const searchable = actor=>[actor.title,actor.alias,actor.ip,actor.traits,actor.info,actor.category,...(actor.tags || [])];
const linkedModels = actor=>actor.loraLinks?.map(item=>item.name+' · 模型 '+item.strength+' / CLIP '+item.clipStrength).join('\n');
const CHARACTER_PACK_FORMAT='mimi-character-pack',CHARACTER_PACK_LIMIT=12*1024*1024;
const CHARACTER_PACK_ASSET_LIMIT=1024,CHARACTER_PACK_MISSING_LIMIT=1000;

function packLocalURL(path) {
  return typeof globalThis.withToken==='function' ? globalThis.withToken(path) : path;
}

function packPreviewURL(photo) {
  if(photo.ref) {
    const {scope,resource_id,version}=photo.ref;
    if(![scope,resource_id,version].every(value=>typeof value==='string'&&value))return null;
    return '/api/intake/assets/preview?'+new URLSearchParams({scope,resource_id,version,size:'640'});
  }
  if(photo.workRef) {
    const {work_id,role,sha256}=photo.workRef;
    if(![work_id,role,sha256].every(value=>typeof value==='string'&&value))return null;
    return '/api/creative_studio/preview-file?'+new URLSearchParams({work_id,role,sha256});
  }
  return null;
}

function packImageInfo(buffer) {
  const bytes=new Uint8Array(buffer);
  if(bytes.length>=8 && bytes[0]===0x89 && bytes[1]===0x50 && bytes[2]===0x4e && bytes[3]===0x47)
    return {type:'image/png',ext:'png'};
  if(bytes.length>=3 && bytes[0]===0xff && bytes[1]===0xd8 && bytes[2]===0xff)
    return {type:'image/jpeg',ext:'jpg'};
  if(bytes.length>=12 && bytes[0]===0x52 && bytes[1]===0x49 && bytes[2]===0x46 && bytes[3]===0x46 &&
     bytes[8]===0x57 && bytes[9]===0x45 && bytes[10]===0x42 && bytes[11]===0x50)
    return {type:'image/webp',ext:'webp'};
  return null;
}

function packBase64(buffer) {
  const bytes=new Uint8Array(buffer),parts=[];
  for(let at=0; at<bytes.length; at+=0x8000)
    parts.push(String.fromCharCode(...bytes.subarray(at,at+0x8000)));
  return btoa(parts.join(''));
}

async function packDigest(buffer) {
  const subtle=globalThis.crypto?.subtle;
  if(!subtle)throw Error('当前环境无法校验角色包例图，请更新工作台后重试');
  const digest=await subtle.digest('SHA-256',buffer);
  return [...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('');
}

async function hydrateCharacterPackage(pack) {
  const assets=new Map((pack.assets || []).map(asset=>[asset.path,asset]));
  const missing=[...(pack.missing || [])];
  async function convert(photo,caption) {
    if(!photo || typeof photo!=='object')
      return {missing:{kind:'preview',label:caption,reason:'例图格式无效'}};
    if(typeof photo.asset==='string') {
      if(assets.has(photo.asset))return {photo};
      return {missing:{kind:'preview',label:caption,reason:'角色包内缺少例图文件'}};
    }
    if(typeof photo.image==='string')return {photo};
    const source=packPreviewURL(photo);
    if(!source)return {missing:{kind:'preview',label:caption,reason:'例图来源缺失'}};
    try {
      const response=await fetch(packLocalURL(source),{credentials:'same-origin',cache:'no-store'});
      if(!response.ok)throw Error();
      const buffer=await response.arrayBuffer(),declared=(response.headers?.get?.('content-type') || '')
        .split(';')[0].trim();
      const info=packImageInfo(buffer) || ({
        'image/png':{type:'image/png',ext:'png'},
        'image/jpeg':{type:'image/jpeg',ext:'jpg'},
        'image/webp':{type:'image/webp',ext:'webp'}
      })[declared];
      if(!info || buffer.byteLength>749000)throw Error();
      const sha256=await packDigest(buffer),path='previews/'+sha256+'.'+info.ext;
      if(!assets.has(path))
        assets.set(path,{path,type:info.type,size:buffer.byteLength,sha256,data:packBase64(buffer)});
      const next={...photo,asset:path};
      delete next.ref;delete next.workRef;delete next.image;
      return {photo:next};
    } catch(error) {
      return {missing:{kind:'preview',label:caption,reason:'例图来源不可读或已移除'}};
    }
  }
  async function walk(value,path) {
    if(Array.isArray(value)) {
      for(const item of value)await walk(item,path);
      return;
    }
    if(!value || typeof value!=='object')return;
    const label=[...path];
    if(typeof value.title==='string' && value.title.trim())label.push(value.title.trim().slice(0,120));
    if(Array.isArray(value.previews)) {
      const converted=[];
      for(let at=0; at<value.previews.length; at+=4) {
        const batch=await Promise.all(value.previews.slice(at,at+4).map((photo,index)=>
          convert(photo,(label.join(' · ')||'角色例图')+' · 例图 '+(at+index+1))));
        converted.push(...batch);
      }
      value.previews=converted.filter(row=>row.photo).map(row=>row.photo);
      for(const row of converted)if(row.missing)missing.push(row.missing);
    }
    for(const [key,child] of Object.entries(value))if(key!=='previews')await walk(child,label);
  }
  await walk(pack.character,[]);
  for(const shared of pack.sharedWardrobe || [])await walk(shared,[]);
  const retained=new Set();
  function collect(value) {
    if(Array.isArray(value)){for(const item of value)collect(item);return;}
    if(!value || typeof value!=='object')return;
    if(Array.isArray(value.previews))
      for(const photo of value.previews)if(typeof photo?.id==='string')retained.add(photo.id);
    for(const [key,child] of Object.entries(value))if(key!=='previews')collect(child);
  }
  collect(pack.character?.wardrobe);
  const preset=pack.character?.wardrobe?.preset;
  if(preset && typeof preset==='object' && !retained.has(preset.previewId))delete preset.previewId;
  const look=pack.character?.defaultChoice?.look;
  if(look?.previewId) {
    collect(pack.character.sharedWardrobe);
    collect(pack.sharedWardrobe);
    if(!retained.has(look.previewId))delete look.previewId;
  }
  pack.assets=[...assets.values()].sort((left,right)=>left.path.localeCompare(right.path));
  const unique=[],seen=new Set();
  for(const item of missing) {
    const key=(item.kind || '')+'\n'+(item.label || '');
    if(!seen.has(key)){seen.add(key);unique.push(item);}
  }
  pack.missing=unique;
  if(pack.assets.length>CHARACTER_PACK_ASSET_LIMIT)
    throw Error('角色包例图超过 '+CHARACTER_PACK_ASSET_LIMIT+' 张上限，请减少例图后重试');
  if(pack.missing.length>CHARACTER_PACK_MISSING_LIMIT)
    throw Error('角色包缺失资源超过 '+CHARACTER_PACK_MISSING_LIMIT+' 条上限，请整理角色资料后重试');
  return pack;
}

function portrait(actor,large=false) {
  const frame=btn('',async()=>{
    const image=frame.querySelector('img');
    if(!image)return viewProfile(actor);
    const {openImage}=await import('/static/library-viewer.js');
    if(frame.isConnected && frame.contains(image))return openImage(image,frame);
  },large?'actorPortrait enlarged':'actorPortrait','查看图片 · '+actor.title);
  frame.dataset.viewerScene='character';
  frame.setAttribute('aria-label',frame.title);
  const fallback=()=>{
    const initial=[...(actor.title.trim() || '？')][0];
    frame.replaceChildren(el('span','actorInitial',initial),el('small','','暂无预览'));
  };
  fallback();
  if(/^data:image\/(png|jpeg|webp);base64,/.test(actor.image)) {
    const image=el('img');
    image.alt=actor.title;
    image.loading=large?'eager':'lazy';
    image.decoding='async';
    image.onerror=fallback;
    image.src=actor.image;
    frame.replaceChildren(image);
  } else if(actor.oc && actor.wardrobe?.preset) {
    const preset=actor.wardrobe.preset;
    import('./wardrobe.js').then(({resolveLook,previewNode})=>{
      if(!frame.isConnected || frame.querySelector('img[data-work-ref]'))return;
      const {images}=resolveLook(actor,preset,S.doc.expressions);
      const selected=images.find(item=>item.id===preset.previewId) || images[0];
      if(!selected)return;
      const image=previewNode(selected,actor.title,images);
      image.onerror=fallback;
      frame.replaceChildren(image);
    }).catch(fallback);
  }
  return frame;
}

function cardActions(actor) {
  const actions=row(btn('编辑',()=>editCharacter(actor),'','编辑 · '+actor.title),
    actor.oc?btn('服装',()=>openCloset(actor),'','服装 · '+actor.title):
      btn('公共搭配',()=>openCloset(actor),'','公共搭配 · '+actor.title),
    btn('用于创作',()=>useCharacter(actor),'primary','用于创作 · '+actor.title));
  actions.classList.add('actorActions');
  return actions;
}

function viewProfile(actor) {
  const profile=el('div','actorProfile',portrait(actor,true));
  if(actor.oc)profile.append(btn('补图与预览管理',async()=>{
    const jobs=await import('./preview-jobs.js');
    return jobs.openActors([actor],null,()=>{
      if(profile.isConnected)viewProfile(actor);
      if(S.characterView)drawCharacterBoard();
    });
  }));
  const fields=[['角色类型',actor.oc?'原创角色（OC）':'普通角色'],['分类',actor.category],['标签',actor.tags?.join('、')],
    ['别名',actor.alias],['所属作品',actor.ip],['简介',actor.info],['固定特征',actor.traits],
    ['关联 LoRA',linkedModels(actor)],['LoRA 备注',actor.lora]];
  for(const [label,value] of fields) {
    if(value)profile.append(el('div','actorFact',hint(label),el('span','',value)));
  }
  if(window.parent?.MimiWorks?.related)profile.append(btn('查看关联原图',()=>
    window.parent.MimiWorks.related({character:{actorId:actor.id}})));
  dialog(actor.title,profile,cardActions(actor));
  loadPortraits(profile,[actor]);
}

function loadPortraits(root,actors) {
  if(!window.BridgeSDK?.api || !actors.some(item=>item.oc))return;
  const entries=[...root.querySelectorAll('.actorPortrait')].slice(-actors.length).flatMap((frame,i)=>{
    const actor=actors[i];
    return actor?.oc ? [{target:{kind:'character',actorId:actor.id},root:frame,title:actor.title,
      manual:!!actor.image || !!actor.wardrobe?.preset?.previewId}] : [];
  });
  import('./preview-jobs.js').then(jobs=>jobs.fillCovers(entries)).catch(error=>{
    if(root.isConnected)root.title='自动预览读取失败 · '+error.message;
  });
}

function mountBoard(root,doc,page) {
  if(!document.getElementById('characterBoardStyle')) {
    const sheet=el('link');
    sheet.id='characterBoardStyle';
    sheet.rel='stylesheet';
    sheet.href='character-board.css';
    document.head.append(sheet);
  }
  const actors=doc.characters;
  const grid=el('div','actorGrid'),more=el('div','actorMore'),count=hint('');
  count.setAttribute('aria-live','polite');
  const undo=undoByProject.get(doc);
  const create=btn('新建角色',()=>editCharacter(),'primary');
  create.prepend(glyph('plus'));
  const previews=btn('批量补图',async()=>{
    const jobs=await import('./preview-jobs.js');
    return jobs.openActors(matches,null,()=>{
      const visible=matches.slice(0,offset);
      [...grid.querySelectorAll('.actorPortrait')].forEach((frame,i)=>frame.replaceWith(portrait(visible[i])));
      if(visible.length)loadPortraits(grid,visible);
    });
  });
  const header=el('div','actorHeader',el('h1','','角色库'),count,previews,
    undo && (!undo.page || undo.page===page)?btn('撤销'+undo.label,()=>undoAction(doc,undo)):null,
    btn('多人模板',castTemplates),btn('公共服装库',()=>openCloset(actors[0],null,null,'public')),btn('版本记录',revisions),create);
  const query=field('','搜索角色名、别名、作品或标签',filter,'search');
  const categories=[...new Set(actors.map(actor=>actor.category).filter(Boolean))];
  const tags=[...new Set(actors.flatMap(actor=>actor.tags || []))];
  const category=select([['','全部分类'],...categories],'',filter,'角色分类');
  const tag=select([['','全部标签'],...tags],'',filter,'角色标签');
  const types=el('div','subtabs');
  let type='all',matches=[],offset=0;
  for(const [key,title] of [['all','全部角色'],['oc','原创角色（OC）'],['other','普通角色']]) {
    const tab=btn(title,()=>{type=key;filter();});
    tab.dataset.type=key;
    types.append(tab);
  }
  const tools=el('div','actorFilter',types,el('label','actorSearch',glyph('search'),query),category,tag);
  root.replaceChildren(header,tools,grid,more);
  function reset() {
    type='all';
    query.value=category.value=tag.value='';
    filter();
  }
  function filter() {
    for(const tab of types.children) {
      const active=tab.dataset.type===type;
      tab.classList.toggle('active',active);
      tab.setAttribute('aria-pressed',String(active));
    }
    const term=query.value.trim().toLowerCase();
    matches=actors.filter(actor=>{
      if(type!=='all' && !!actor.oc!==(type==='oc'))return false;
      if(category.value && actor.category!==category.value)return false;
      if(tag.value && !actor.tags?.includes(tag.value))return false;
      return !term || searchable(actor).join(' ').toLowerCase().includes(term);
    });
    count.textContent=matches.length===actors.length?'共 '+actors.length+' 位':matches.length+' / '+actors.length+' 位';
    previews.disabled=!matches.some(actor=>actor.oc);
    offset=0;
    grid.replaceChildren();
    appendCards();
    if(!matches.length) {
      const empty=el('div','actorEmpty',glyph(actors.length?'search':'image'),
        el('h2','',actors.length?'没有匹配的角色':'还没有角色'),
        actors.length?btn('清除筛选',reset):btn('新建第一个角色',()=>editCharacter(),'primary'));
      grid.append(empty);
    }
  }
  function appendCards() {
    const batch=matches.slice(offset,offset+36);
    for(const actor of batch) {
      const open=btn('',()=>viewProfile(actor),'actorOpen','查看资料 · '+actor.title);
      open.setAttribute('aria-label',open.title);
      const info=el('div','actorLabel',el('strong','',actor.title),actor.oc?el('span','actorOC','OC'):null);
      const meta=el('div','actorMeta',actor.category || '未分类');
      for(const name of (actor.tags || []).slice(0,3))meta.append(el('span','',name));
      if(actor.tags?.length>3)meta.append(hint('+'+(actor.tags.length-3)));
      info.append(el('span','actorInfoLink','资料'));
      open.append(info,meta);
      const card=el('article','actorCard',portrait(actor),open,cardActions(actor));
      card.oncontextmenu=event=>window.StudioActions?.show(event,card,[
        ['查看资料',open], ...Array.from(card.querySelectorAll('.actorActions button'),button=>[button.textContent,button])
      ]);
      grid.append(card);
    }
    if(batch.length)loadPortraits(grid,batch);
    offset+=batch.length;
    more.replaceChildren();
    if(offset<matches.length)more.append(btn('加载更多角色',appendCards));
  }
  filter();
}

export function mountCharacters(root,fullPage=false) {
  const doc = S.doc, page = S.p;
  if(fullPage)return mountBoard(root,doc,page);
  const actors = el('div','list'), faces = el('div','list');
  const query = field('','搜索角色或表情',draw,'search');
  const categories = [...new Set(doc.characters.map(actor=>actor.category).filter(Boolean))];
  const category = categories.length ? select([['','全部角色分类'],...categories],'',draw,'角色分类') : null;
  const undo = undoByProject.get(doc);
  const available = undo && (!undo.page || undo.page === page);
  root.replaceChildren(
    row(query,btn('＋',()=>editCharacter(),'','新建角色')),
    btn('多人模板',castTemplates,'line'),
    btn('公共服装库',()=>openCloset(doc.characters[0],null,null,'public'),'line'),
    ...(category ? [category] : []),
    ...(available ? [btn('撤销'+undo.label,()=>undoAction(doc,undo))] : []),
    actors,
    el('div','row expressionHeader',el('strong','grow','表情库'),btn('新建表情',()=>editExpression())),
    faces
  );
  function draw() {
    const q = query.value.trim().toLowerCase();
    const appliedFace = page.sections.find(section=>section.expressionId);
    const matches = values => !q || values.join(' ').toLowerCase().includes(q);
    actors.replaceChildren();
    faces.replaceChildren();
    for(const actor of doc.characters) {
      if(category?.value && category.value!==actor.category)continue;
      if(!matches(searchable(actor)))continue;
      const entry = btn(actor.title,()=>{
        if(root.isConnected && page===S.p && doc===S.doc)useCharacter(actor);
      },'line grow');
      if(actor.ip)entry.append(hint(actor.ip));
      if(actor.category || actor.tags?.length)entry.append(hint([actor.category,...(actor.tags || [])].filter(Boolean).join(' · ')));
      actors.append(row(entry,actor.oc ? btn('服装',()=>openCloset(actor),'','服装 · '+actor.title) : null,
        btn('⋯',()=>editCharacter(actor),'','编辑'+actor.title)));
    }
    for(const face of doc.expressions || []) {
      if(!matches([face.title,face.text]))continue;
      const active = appliedFace?.expressionId===face.id && appliedFace.text===face.text;
      faces.append(row(btn(face.title,()=>{
        if(root.isConnected && page===S.p && doc===S.doc)applyExpression(face);
      },active?'line grow active':'line grow','应用表情 · '+face.title),btn('⋯',()=>editExpression(face),'','编辑表情'+face.title)));
    }
    if(!actors.children.length)actors.append(hint(q?'没有匹配的角色':'点 ＋ 新建角色'));
    if(!faces.children.length)faces.append(hint(q?'没有匹配的表情':'保存表情后，点名称即可应用到本页。'));
  }
  draw();
  const missing = page.sections.some(section=>{
    const use = section.characterUse;
    if(use && !doc.characters.some(actor=>actor.id===use.id))return true;
    const face = use?.expressionId || section.expressionId;
    return face && !doc.expressions?.some(item=>item.id===face);
  });
  if(missing)root.append(hint('本页引用的角色或表情已移除，原段落仍可编辑。'));
}

async function undoAction(doc,undo) {
  if(S.doc!==doc || undoByProject.get(doc)!==undo || (undo.page && S.p!==undo.page))
    throw Error('页面已切换，请重新打开角色库');
  if(conflict)throw Error('请先解决工程版本冲突');
  if(undo.busy)return;
  undo.busy = true;
  try {
    await undo.restore();
    if(undoByProject.get(doc)===undo)undoByProject.delete(doc);
    render();
  } finally {
    undo.busy = false;
  }
}

async function saveLibrary(doc,key,previous,items,label,anchor) {
  await saveProjectList(doc,key,previous,items,label);
  undoByProject.set(doc,{label,restore:()=>saveProjectList(doc,key,items,previous,'撤销'+label)});
  if(anchor.isConnected)modal.close();
  render();
}

function recordActions(key,original,build,extra=[],prepare) {
  const doc = S.doc, previous = doc[key];
  const kind = key==='characters'?'角色':'表情';
  const save = btn('保存',()=>commit(false),'primary');
  const remove = btn('删除',()=>commit(true),'danger');
  async function commit(deleting) {
    if(save.disabled || !modal.open || !save.isConnected)return;
    if(doc!==S.doc || previous!==doc[key])throw Error(kind+'库已变化，请重新打开');
    const items = [...(previous || [])];
    let index = items.indexOf(original);
    if(original && index<0)throw Error(kind+'已移除，请重新选择');
    let label;
    if(deleting) {
      if(!confirm('删除'+kind+'「'+original.title+'」？已插入的正文将保留。'))return;
      items.splice(index,1);
      if(key==='characters')syncForms(items,original.id,new Set());
      label = '删除'+kind;
    } else {
      if(prepare) {
        save.disabled = remove.disabled = true;
        try {await prepare();}
        finally {save.disabled = remove.disabled = false;}
        if(!save.isConnected || !modal.open || doc!==S.doc || previous!==doc[key])throw Error('角色库已变化，请重新打开');
      }
      const draft = build();
      draft.title = draft.title?.trim();
      if(!draft.title)throw Error('请填写'+kind+'名称');
      if([...draft.title].length>256)throw Error(kind+'名称最多 256 字');
      if(key==='expressions') {
        const duplicate = items.findIndex(item=>item!==original && item.title.trim().toLowerCase()===draft.title.toLowerCase());
        if(duplicate>=0) {
          if(original)throw Error('已有同名表情，请换一个名称');
          if(!confirm('覆盖已有表情「'+items[duplicate].title+'」？已插入的正文将保留。'))return;
          index = duplicate;
          draft.id = items[index].id;
        }
      }
      if(index<0)items.push(draft);
      else items[index] = draft;
      if(key==='characters' && draft.oc)syncForms(items,draft.id,new Set(draft.formIds));
      label = (index<0?'新增':'更新')+kind;
    }
    save.disabled = remove.disabled = true;
    try {
      await saveLibrary(doc,key,previous,items,label,save);
    } finally {
      save.disabled = remove.disabled = false;
    }
  }
  return row(...extra,save,original?remove:null);
}

function editExpression(face) {
  const name = field(face?.title,'表情名称',()=>{});
  const body = area(face?.text,'表情提示词');
  const actions = recordActions('expressions',face,()=>{
    const text = body.value.trim();
    if(!text)throw Error('请填写表情提示词');
    return {id:face?.id || M.id(),title:name.value,text};
  });
  dialog(face?'编辑表情':'新建表情',name,body,actions);
}

function syncForms(items,id,selected) {
  for(const [index,other] of items.entries()) {
    if(other.id===id || !!other.formIds?.includes(id)===selected.has(other.id))continue;
    const forms=new Set(other.formIds);
    if(selected.has(other.id))forms.add(id);
    else forms.delete(id);
    items[index]={...other,formIds:[...forms]};
  }
}

function editCharacter(actor) {
  const doc = S.doc;
  const draft = structuredClone(actor || {id:M.id(),clothes:[]});
  let draftDirty = false;
  const markDirty = ()=>{draftDirty = true;};
  const category = field(draft.category,'自定义角色分类',markDirty);
  const tags = field(draft.tags?.join('、'),'多标签，用逗号或顿号分隔',markDirty);
  const formIds = new Set(draft.formIds || []);
  for(const other of S.doc.characters)if(other.formIds?.includes(draft.id))formIds.add(other.id);
  const forms = el('details','',el('summary','','关联形态'));
  forms.ontoggle=()=>{
    if(!forms.open || forms.children.length>1)return;
    const others = S.doc.characters.filter(other=>other.oc && other.id!==draft.id);
    for(const other of others)forms.append(check(other.title,formIds.has(other.id),on=>{
      if(on)formIds.add(other.id);
      else formIds.delete(other.id);
      markDirty();
    }));
    if(!others.length)forms.append(hint('先为其他形态各建一张原创角色卡。'));
  };
  forms.hidden = !draft.oc;
  const oc = check('原创角色（OC）',draft.oc,on=>{draft.oc=on;forms.hidden=!on;markDirty();});
  const fields = [['title','名称'],['alias','别名'],['ip','所属作品'],['info','简介'],['traits','固定特征'],['lora','LoRA 备注（仅记录文字）']];
  const inputs = fields.map(([key,label])=>el('label','characterField',label,
    field(draft[key],label,value=>{draft[key]=value;markDirty();},key==='title'?'text':'area')));
  const choices = {};
  const variants = el('div','characterOptions');
  for(const [key,label] of Object.entries(variantLabels)) {
    const input = area((draft.variants?.[key] || []).join('\n'),label+'，每行一项',markDirty);
    choices[key] = input;
    variants.append(el('label','',label,input));
  }
  const outfits = area(draft.clothes.join('\n'),'服装，每行一套',markDirty);
  const originalOutfits = outfits.value;
  let loading = false;
  const thumbnail = el('img','actorThumb');
  thumbnail.alt='角色参考图';
  thumbnail.hidden=!draft.image;
  if(draft.image)thumbnail.src=draft.image;
  const attach = btn('添加参考图',()=>pick('image/*',async file=>{
    if(loading)return;
    loading = true;
    try {
      draft.image = await previewImage(file,320);
      markDirty();
      if(attach.isConnected && modal.open) {
        thumbnail.src=draft.image;
        thumbnail.hidden=false;
        notify('已附图');
      }
    } finally {
      loading = false;
    }
  }));
  const modelBox = el('div','characterLoras');
  let prepareLinks;
  modelBox.addEventListener?.('input',markDirty);
  modelBox.addEventListener?.('change',markDirty);
  modelBox.addEventListener?.('click',markDirty);
  async function loadModels() {
    const {editLinks}=await import('./character-loras.js');
    if(modelBox.isConnected && modal.open)prepareLinks=editLinks(modelBox,draft);
  }
  modelBox.append(btn('关联 LoRA',loadModels));
  const historyAction=actor?btn('版本记录',openCharacterHistory,'','角色版本记录'):null;
  const exportAction=actor?btn('导出角色包',exportCharacterPackage,'','导出角色包'):null;
  const importAction=btn('导入角色包',chooseCharacterPackage,'','导入角色包');
  const actions = recordActions('characters',actor,()=>{
    if(loading)throw Error('请等待参考图读取完成');
    const variants = {};
    for(const [key,input] of Object.entries(choices)) {
      const lines = input.value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
      if(lines.length)variants[key] = [...new Set(lines)];
    }
    // An imported Penna outfit can itself span several lines.
    const clothes = outfits.value===originalOutfits ? draft.clothes : outfits.value.split(/\r?\n/).filter(Boolean);
    const next = {...draft,clothes,variants};
    if(category.value || actor?.category)next.category = category.value.trim();
    if(tags.value || actor?.tags)next.tags = tagsOf(tags.value);
    if(formIds.size || actor?.formIds)next.formIds = [...formIds];
    if(next.oc && !next.wardrobe && clothes.length) {
      // Older imports sometimes combine a name and a multiline prompt in one entry.
      const sets = clothes.map(text=>{
        const name = text.split(/\r?\n| · /,1)[0].trim() || '旧版服装';
        return {id:M.id(),title:[...name].slice(0,256).join(''),positive:text};
      });
      next.wardrobe = {sets};
    }
    return next;
  },[thumbnail,attach,historyAction,exportAction,importAction],async()=>{
    if(!prepareLinks)return;
    modelBox.inert=true;
    try {await prepareLinks();}
    finally {modelBox.inert=false;}
  });
  const editorNodes=[el('div','characterOptions',...inputs.slice(0,4),el('label','','角色分类',category),el('label','','标签',tags)),oc,forms,inputs[4],
    el('strong','','可变特征'),hint('每行一个选项，调用角色时按需选择。'),variants,
    el('label','characterField','文字服装',outfits),modelBox,inputs[5],actions];
  let restoring=false;
  function showEditor() {
    dialog('角色资料',...editorNodes);
  }
  function renderCharacterHistory(items) {
    const list=el('div','list');
    for(const item of items) {
      const entry=btn('',()=>previewCharacterVersion(item),item.current?'line active':'line',
        '查看版本 #'+item.rev);
      entry.append(el('strong','','#'+item.rev+' · '+item.name),hint(item.summary || ''),
        hint((item.title || '修订')+' · '+new Date(item.stamp*1000).toLocaleString()));
      list.append(entry);
    }
    dialog('角色版本 · '+actor.title,
      hint(draftDirty?'当前表单有未保存修改，未计入版本；恢复版本前会再次确认。'
        :'按角色编号保留各阶段设定，恢复只替换此角色并生成新修订。'),
      ...(items.length?[list]:[hint('尚无其他角色版本。')]),
      row(btn('返回编辑',showEditor),btn('关闭',()=>modal.close())));
  }
  async function openCharacterHistory() {
    if(!actor)return;
    if(conflict)throw Error('请先解决工程版本冲突');
    await flush();
    if(S.doc!==doc || !doc.characters.includes(actor))throw Error('角色库已变化，请重新打开');
    const expected=S.rev;
    const data=await api('character-history',{id:actor.id,rev:expected});
    if(S.doc!==doc || S.rev!==expected || data.rev!==expected)
      throw Error('工程已变化，请重新打开角色版本');
    renderCharacterHistory(data.items || []);
  }
  async function previewCharacterVersion(item) {
    if(conflict)throw Error('请先解决工程版本冲突');
    await flush();
    if(S.doc!==doc || !doc.characters.includes(actor))throw Error('角色库已变化，请重新打开');
    const expected=S.rev;
    const data=await api('character-version',{id:actor.id,version:item.rev,rev:expected});
    if(S.doc!==doc || S.rev!==expected || data.rev!==expected)
      throw Error('工程已变化，请重新打开版本差异');
    const changes=data.changes || [],nodes=[hint('比较版本 #'+item.rev+' 与当前已保存角色。')];
    if(!changes.length)nodes.push(hint('该版本与当前角色设定一致。'));
    for(const change of changes) {
      const detail=el('details','');
      detail.open=true;
      detail.append(el('summary','',change.label),hint('该版本'),el('pre','',change.before || '未设置'),
        hint('当前'),el('pre','',change.after || '未设置'));
      nodes.push(detail);
    }
    dialog('版本差异 · #'+item.rev,...nodes,row(btn('返回版本列表',openCharacterHistory),
      data.same?null:btn('恢复此版本',()=>restoreCharacterVersion(item,data),'primary'),
      btn('关闭',()=>modal.close())));
  }
  async function restoreCharacterVersion(item,detail) {
    if(restoring)return;
    if(draftDirty && !confirm('恢复版本会放弃当前表单中未保存的修改。继续？'))return;
    if(!confirm('恢复角色「'+actor.title+'」到版本 #'+item.rev+'？将只替换此角色并生成新修订，其他角色和页面保持不变。'))return;
    if(conflict)throw Error('请先解决工程版本冲突');
    if(S.doc!==doc || !doc.characters.includes(actor))throw Error('角色库已变化，请重新打开');
    restoring=true;
    try {
      await flush();
      if(S.rev!==detail.rev)throw Error('工程已变化，请重新打开版本差异');
      const previous=doc.characters,index=previous.indexOf(actor);
      if(index<0)throw Error('角色不存在或已移除，请重新打开');
      const result=await api('character-restore',{id:actor.id,version:item.rev,rev:S.rev,confirm:true});
      if(S.doc!==doc || S.rev!==detail.rev)
        throw Error('工程已变化，恢复结果未写入当前窗口，请重新载入');
      const restored=structuredClone(result.actor);
      if(!restored || restored.id!==actor.id)throw Error('恢复结果中的角色编号不匹配');
      const items=[...previous];
      items[index]=restored;
      doc.characters=items;S.rev=result.rev;
      status('已保存 · '+S.rev);
      undoByProject.set(doc,{label:'恢复角色版本',
        restore:()=>saveProjectList(doc,'characters',items,previous,'撤销恢复角色版本')});
      modal.close();render();notify('已恢复角色版本 #'+item.rev);
    } finally {
      restoring=false;
    }
  }
  function chooseCharacterPackage() {
    if(draftDirty && !confirm('导入角色包会离开当前表单，尚未保存的修改不会写入。继续？'))return;
    pick('.character.json,.json,application/json',async file=>{
      if(file.size>CHARACTER_PACK_LIMIT)throw Error('角色包超过 12 MiB 上限');
      let pack;
      try {pack=JSON.parse(await file.text());}
      catch(error) {throw Error('角色包不是有效的 JSON 文件');}
      if(!pack || typeof pack!=='object' || pack.format!==CHARACTER_PACK_FORMAT || pack.version!==1)
        throw Error('角色包格式或版本不受支持');
      if(conflict)throw Error('请先解决工程版本冲突');
      await flush();
      const sourceDoc=S.doc,rev=S.rev;
      const preview=await api('character-import',{package:pack,rev,confirm:false});
      if(S.doc!==sourceDoc || S.rev!==rev)throw Error('工程已变化，请重新选择角色包');
      showImportReview(pack,preview.report,sourceDoc,rev);
    });
  }
  function showImportReview(pack,report,sourceDoc,rev) {
    const add=report.additions || {};
    const nodes=[
      el('div','',el('strong','','将导入角色「'+report.character.title+'」'),
        hint('原编号 '+(report.source.id || '—')+' · 导入时生成新编号，不覆盖现有角色'),
        hint('新增：'+(add.privateSets || 0)+' 套专属服装 · '+(add.sharedCopies || 0)+' 套独立副本 · '+
          (add.publicSets || 0)+' 个公共款 · '+(add.expressions || 0)+' 个表情 · '+
          (add.previews || 0)+' 张例图'))
    ];
    function notes(title,rows) {
      if(!rows?.length)return;
      const detail=el('details','');
      detail.open=true;
      detail.append(el('summary','',title+' · '+rows.length));
      for(const item of rows)
        detail.append(el('div','',(item.label || '资源')+(item.reason?' · '+item.reason:'')));
      nodes.push(detail);
    }
    notes('缺失或未随包携带的资源',report.missing);
    notes('导入提示',report.warnings);
    let busy=false;
    const accept=btn('确认导入',async()=>{
      if(busy)return;
      busy=true;accept.disabled=true;
      try {
        if(conflict)throw Error('请先解决工程版本冲突');
        await flush();
        if(S.doc!==sourceDoc || S.rev!==rev)throw Error('工程已变化，请重新选择角色包');
        const result=await api('character-import',{package:pack,rev,confirm:true});
        if(S.doc!==sourceDoc || S.rev!==rev)
          throw Error('工程已变化，导入结果未写入当前窗口，请重新载入');
        if(result.sharedWardrobe?.length) {
          sourceDoc.sharedWardrobe=sourceDoc.sharedWardrobe || {sets:[]};
          sourceDoc.sharedWardrobe.sets=sourceDoc.sharedWardrobe.sets || [];
          sourceDoc.sharedWardrobe.sets.push(...result.sharedWardrobe);
        }
        if(result.expressions?.length) {
          sourceDoc.expressions=sourceDoc.expressions || [];
          sourceDoc.expressions.push(...result.expressions);
        }
        sourceDoc.characters.push(result.character);
        S.rev=result.rev;dirty=false;status('已保存 · '+S.rev);
        modal.close();render();notify('已导入角色「'+result.character.title+'」');
        editCharacter(result.character);
      } finally {
        busy=false;accept.disabled=false;
      }
    },'primary');
    dialog('导入角色包预检',...nodes,row(btn('返回编辑',showEditor),accept));
  }
  async function exportCharacterPackage() {
    if(!actor)return;
    if(draftDirty && !confirm('当前表单有未保存修改，角色包将导出最近已保存版本。继续？'))return;
    if(conflict)throw Error('请先解决工程版本冲突');
    await flush();
    const sourceDoc=S.doc,rev=S.rev;
    const pack=await api('character-export',{id:actor.id,rev});
    if(S.doc!==sourceDoc || S.rev!==rev)throw Error('工程已变化，请重新导出角色包');
    await hydrateCharacterPackage(pack);
    if(S.doc!==sourceDoc || S.rev!==rev)throw Error('工程已变化，请重新导出角色包');
    if(pack.missing?.length) {
      const sample=pack.missing.slice(0,6).map(item=>
        '· '+(item.label || '资源')+(item.reason?'：'+item.reason:'')).join('\n');
      if(!confirm('有 '+pack.missing.length+' 项资源无法打包，将保留设定和衣柜并写入缺失清单：\n'+
        sample+(pack.missing.length>6?'\n…':'')+'\n继续导出？'))return;
    }
    const text=JSON.stringify(pack,null,2);
    if(new TextEncoder().encode(text).byteLength>CHARACTER_PACK_LIMIT)
      throw Error('角色包超过 12 MiB 上限，请减少例图后重试');
    const name=(actor.title || '角色').replaceAll('\\','_').replaceAll('/','_')
      .replace(/[<>:"|?*\x00-\x1f]/g,'_').slice(0,100) || '角色';
    download(name+'.character.json',text);
    notify('角色包已导出'+(pack.missing?.length?' · 缺资源 '+pack.missing.length+' 项':''));
  }
  showEditor();
  if(draft.loraLinks?.length)run(loadModels)();
}

function showWriting(label) {
  if(modal.open)modal.close();
  S.mode = '写词';
  if(S.characterView) {
    S.tool='角色';
    window.parent.agentBridgePanels.open('creative_studio');
  }
  change(label,true);
}

function castRows(page) {
  const rows=[];
  for(let index=0;index<page.sections.length;) {
    const first=page.sections[index++];
    const parts=[first];
    // A partial lock splits a paragraph. Only the locked fragment owns characterUse.
    while(first.fragment && page.sections[index]?.fragment===first.fragment)parts.push(page.sections[index++]);
    const owners=parts.filter(part=>part.characterUse);
    if(owners.length>1)throw Error('同一段落内有多个角色来源，请先拆分段落');
    if(owners.length) {
      const {title,characterUse}=owners[0];
      rows.push({title,characterUse,text:parts.map(part=>part.text).join('')});
    }
  }
  return rows;
}

function castTemplates() {
  const {doc,p:page,s:series}=S;
  const previous=doc.castTemplates;
  const templates=previous || [];
  const name=field('','多人模板名称',()=>{});
  const detail=div();
  const actors=new Map(doc.characters.map(actor=>[actor.id,actor.title]));
  const excerpt=value=>value.length>1200?value.slice(0,1200)+'…':value;
  function current() {
    if(!modal.open || !name.isConnected || doc!==S.doc || page!==S.p || series!==S.s || previous!==doc.castTemplates)
      throw Error('页面或模板已变化，请重新打开');
    if(conflict)throw Error('请先解决工程版本冲突');
  }
  async function commit(items,label) {
    if(detail.inert)return;
    detail.inert=true;
    save.disabled=true;
    try {await saveLibrary(doc,'castTemplates',previous,items,label,name);}
    finally {detail.inert=false;save.disabled=false;}
  }
  const save=btn('保存本页角色',()=>{
    current();
    const title=name.value.trim();
    if(!title || [...title].length>256)throw Error('请输入 1 至 256 字的模板名称');
    const rows=castRows(page);
    if(new Set(rows.map(row=>row.characterUse.id)).size<2)throw Error('请先在本页插入两个不同角色');
    if(rows.length>50 || rows.some(row=>!row.text.trim() || !M.validPrompt(row.text)))
      throw Error('最多保存 50 个角色段落，请检查各段正文');
    const items=[...templates];
    const index=items.findIndex(item=>item.title.trim().toLowerCase()===title.toLowerCase());
    if(index>=0 && !confirm('覆盖多人模板「'+items[index].title+'」？'))return;
    if(index<0 && items.length>=200)throw Error('本工程已保存 200 个多人模板，请先删除不用的模板');
    items[index<0?items.length:index]={id:items[index]?.id || M.id(),title,rows:structuredClone(rows)};
    return commit(items,index<0?'新增多人模板':'更新多人模板');
  });
  function apply(template) {
    current();
    const rows=structuredClone(template.rows);
    if(!M.validPrompt(M.negative({...page,sections:[...page.sections,...rows]})))throw Error('本页反向提示词总长度超限');
    M.importPrompts(doc,series,page,rows,false);
    const added=page.sections.slice(-rows.length);
    const snapshots=new Map(added.map(item=>[item.id,JSON.stringify(item)]));
    undoByProject.set(doc,{page,label:'应用多人模板',restore(){
      const current=page.sections.filter(item=>snapshots.has(item.id));
      if(current.length!==snapshots.size || current.some(item=>item.locked || JSON.stringify(item)!==snapshots.get(item.id)))
        throw Error('模板段落已变化或锁定，请在历史版本中查看原稿');
      if(current.length===page.sections.length)throw Error('请至少保留一段正文');
      page.sections=page.sections.filter(item=>!snapshots.has(item.id));
      change('撤销应用多人模板');
    }});
    showWriting('应用多人模板');
  }
  function preview(id) {
    const template=templates.find(item=>item.id===id);
    detail.replaceChildren();
    detail.append(row(btn('追加到本页',()=>apply(template),'primary'),btn('删除模板',()=>{
      current();
      if(confirm('删除多人模板「'+template.title+'」？'))return commit(templates.filter(item=>item!==template),'删除多人模板');
    },'danger')));
    for(const {title,text,characterUse} of template.rows) {
      const actor=actors.get(characterUse.id);
      detail.append(el('strong','',title),hint(actor || '角色已移除，将按保存的快照插入'),el('pre','',excerpt(text)));
      if(characterUse.negative)detail.append(el('pre','','反向 · '+excerpt(characterUse.negative)));
      if(characterUse.loraLinks?.length)detail.append(el('pre','',linkedModels(characterUse)));
    }
  }
  const picker=templates.length && select(templates.map(item=>[item.id,item.title]),templates[0].id,preview,'选择多人模板');
  if(picker)preview(picker.value);
  dialog('多人模板',hint('先在本页插入至少两个不同角色。模板按段落顺序保存当前正文、穿搭、随装反向和 LoRA 权重。'),
    row(name,save),picker || null,detail);
}

function insertSection(rowData,target,previousText,label) {
  const {doc,s:series,p:page} = S;
  if(conflict)throw Error('请先解决工程版本冲突');
  if(!M.validPrompt(rowData.text) || !rowData.text.trim())throw Error('请检查角色或表情提示词');
  const sections = page.sections;
  if(rowData.characterUse?.look) {
    const remaining = sections.filter(item=>item!==target);
    if(!M.validPrompt(M.negative({...page,sections:[...remaining,rowData]})))throw Error('本页反向提示词总长度超限');
  }
  let applied;
  if(target) {
    const index = sections.indexOf(target);
    if(index<0)throw Error('本页段落已变化，请重新选择');
    if(target.locked || target.fragment)throw Error('请先解锁段落或另插一段');
    if(previousText!==target.text && !confirm('段落或来源有改动，确认用当前选择覆盖「'+target.title+'」？'))return;
    applied = {...target,...rowData};
    if(applied.text!==target.text)delete applied.translation;
    M.checkProjectSize(doc,applied,target);
    sections[index] = applied;
  } else {
    M.importPrompts(doc,series,page,[rowData],false);
    applied = sections.at(-1);
  }
  const snapshot = JSON.stringify(applied);
  undoByProject.set(doc,{page,label,restore(){
    const current = page.sections;
    const index = current.findIndex(section=>section.id===applied.id);
    if(index<0 || current[index].locked || JSON.stringify(current[index])!==snapshot)
      throw Error('段落已变化或锁定，请在历史版本中查看原稿');
    if(target) {
      if(target.characterUse?.look && !M.validPrompt(M.negative({...page,sections:current.map(s=>s.id===applied.id?target:s)})))
        throw Error('本页反向提示词总长度超限');
      M.checkProjectSize(doc,target,applied);
      current[index] = target;
    } else {
      if(current.length===1)throw Error('请至少保留一段正文');
      current.splice(index,1);
    }
    change('撤销'+label);
  }});
  showWriting(label);
}

function applyExpression(face) {
  const faces = S.doc.expressions || [];
  if(!faces.includes(face))throw Error('表情已移除，请重新选择');
  const target = S.p.sections.find(section=>section.expressionId);
  if(target?.expressionId===face.id && target.text===face.text) {
    if(S.mode!=='写词')switchMode('写词');
    return;
  }
  const previous = faces.find(item=>item.id===target?.expressionId);
  const defaultTitle = item=>[...('表情 · '+item.title)].slice(0,256).join('');
  const title = target && (!previous || target.title!==defaultTitle(previous)) ? target.title : defaultTitle(face);
  insertSection({title,text:face.text,expressionId:face.id},target,previous?.text,'应用表情');
}

function characterText(actor,choice,faces) {
  const face = faces.find(item=>item.id===choice.expressionId);
  const traits = Object.keys(variantLabels).map(key=>choice[key]);
  return [actor.title,actor.traits,...traits,choice.clothes,face?.text].filter(Boolean).join(', ');
}

async function saveDefault(actor,choice,anchor) {
  const doc=S.doc, previous=doc.characters;
  const index=previous.indexOf(actor);
  if(index<0 || !modal.open || !anchor.isConnected)throw Error('角色资料已变化，请重新选择');
  if(choice && actor.defaultChoice && !confirm('替换「'+actor.title+'」的默认搭配？'))return;
  const items=[...previous];
  const updated={...actor};
  if(choice)updated.defaultChoice=structuredClone(choice);
  else delete updated.defaultChoice;
  items[index]=updated;
  const label=choice?'设置默认搭配':'清除默认搭配';
  await saveLibrary(doc,'characters',previous,items,label,anchor);
}

function useCharacter(actor,selected,initial) {
  const {doc,p:page,s:series} = S;
  const targets = page.sections.filter(section=>section.characterUse?.id===actor.id);
  const target = selected || targets.at(-1);
  const preset=actor.defaultChoice;
  const selection=initial ?? (target ? target.characterUse : preset);
  if(selection?.look && selection===preset && (actor.oc || selection.look.scope==='shared'))
    return openCloset(actor,target,selection.look,undefined,selection.includeLoras);
  const expressions = doc.expressions;
  const faces = expressions || [];
  const previous = target?.characterUse || {};
  const choice = {id:actor.id};
  const links=actor.loraLinks;
  function includeLinks(on) {
    if(on)choice.loraLinks=structuredClone(links);
    else delete choice.loraLinks;
  }
  const include=selection?.includeLoras ?? (!selection || !!selection.loraLinks?.length);
  if(links?.length)includeLinks(include);
  const inputs = el('div','characterOptions');
  const preview = el('pre','');
  const missing = new Set();
  const status = hint('');
  const picture = el('img','photo');
  if(/^data:image\/(png|jpeg|webp);base64,/.test(actor.image))picture.src = actor.image;
  function refresh() {
    preview.textContent = characterText(actor,choice,faces);
    status.hidden = !missing.size;
    status.textContent = missing.size ? [...missing].join('、')+'已移除，请重新选择或选「不使用」。' : '';
  }
  function option(key,label,options) {
    const saved = selection?.[key];
    if(!options.length && !saved)return;
    const values = [['','不使用'],...options];
    if(saved && !options.some(([value])=>value===saved)) {
      missing.add(label);
      values.push([saved,'已移除 · 请重选']);
    } else if(saved)choice[key] = saved;
    const picker = select(values,saved || '',value=>{
      if(value && !options.some(([id])=>id===value)) {
        delete choice[key];
        missing.add(label);
      } else {
        missing.delete(label);
        if(value)choice[key] = value;
        else delete choice[key];
      }
      refresh();
    },'本页'+label);
    inputs.append(el('label','',label,picker));
  }
  for(const [key,label] of Object.entries(variantLabels)) {
    option(key,label,(actor.variants?.[key] || []).map(text=>[text,text]));
  }
  option('clothes','服装',actor.clothes.map(text=>[text,text]));
  option('expressionId','表情',faces.map(item=>[item.id,item.title]));
  refresh();
  function checkChoice() {
    if(!modal.open || !preview.isConnected || doc!==S.doc || page!==S.p || series!==S.s ||
       !doc.characters.includes(actor) || expressions!==doc.expressions)
      throw Error('页面或角色资料已变化，请重新选择');
    if(conflict)throw Error('请先解决工程版本冲突');
    if(missing.size)throw Error(status.textContent);
    return characterText(actor,choice,faces);
  }
  function apply(update) {
    const text = checkChoice();
    if(update && target.text===text && JSON.stringify(previous)===JSON.stringify(choice)) {
      modal.close();
      if(S.characterView)window.parent.agentBridgePanels.open('creative_studio');
      if(S.mode!=='写词')switchMode('写词');
      return;
    }
    const title = update ? target.title : [...('角色 · '+actor.title)].slice(0,256).join('');
    insertSection({title,text,characterUse:{...choice}},update?target:null,
      characterText(actor,previous,faces),update?'切换角色特征':'插入角色');
  }
  function addNotes() {
    const text = checkChoice();
    const before = series.notes || '';
    const notes = [before,text].filter(Boolean).join('\n');
    if([...notes].length>32000)throw Error('系列笔记最多 32000 字');
    M.checkProjectSize(doc,notes,before);
    series.notes = notes;
    undoByProject.set(doc,{page,label:'加入系列设定',restore(){
      if(series.notes!==notes)throw Error('系列设定已变化，请在历史版本中查看原稿');
      series.notes = before;
      change('撤销加入系列设定');
    }});
    modal.close();
    change('角色设定',true);
  }
  const choose = targets.length>1 ? select(targets.map(section=>[section.id,
    '第 '+(page.sections.indexOf(section)+1)+' 段 · '+section.title]),target?.id,
    id=>useCharacter(actor,targets.find(section=>section.id===id)),'本页角色段落') : null;
  const summary = [actor.ip,actor.info].filter(Boolean).join(' · ');
  async function sendCharacter() {
    const text=checkChoice();
    await flush();
    const selected=choice.loraLinks;
    const character={actorId:actor.id,rev:S.rev,choice:{...choice}};
    const info=await bridge.request('creative.inspect',{characterLoras:!!selected});
    const sent=await fillCharacter(info,{text,negative:'',character},selected,()=>{
      if(character.rev!==S.rev || text!==checkChoice() || selected!==choice.loraLinks)throw Error('角色选择已变化，请重新确认');
    },'将「'+actor.title+'」写入 '+info.workflow+' 的本次草稿，替换正向正文？');
    if(sent && preview.isConnected)modal.close();
  }
  const actions = row(btn(actor.oc?'服装':'公共搭配',()=>openCloset(actor,target,undefined,undefined,!!choice.loraLinks)),
    target?btn('更新本页角色',()=>apply(true),'primary'):null,
    btn(target?'另插一段':'插入本页',()=>apply(false),target?'':'primary'),
    btn('送创作台',sendCharacter),btn('加入系列设定',addNotes),btn('编辑',()=>editCharacter(actor)));
  const defaults=row(btn('设为默认搭配',()=>{
    checkChoice();
    const {id,loraLinks,...features}=choice;
    return saveDefault(actor,{...features,includeLoras:!links?.length || !!loraLinks},preview);
  }),preset && btn('恢复默认搭配',()=>useCharacter(actor,target,preset)),
  preset && btn('清除默认搭配',()=>saveDefault(actor,null,preview)));
  const details = [picture.src && picture,summary && hint(summary),choose,
    selection===preset && preset?.look && hint('默认搭配需要原创角色的专属衣柜，请重选或清除默认搭配。'),
    previous.look && hint('此段已穿戴服装。点「'+(actor.oc?'服装':'公共搭配')+'」调整搭配，更新下方文字组合会卸下该套装。'),inputs,status,
    hint('本页提示词'),preview,links?.length && check('带入关联 LoRA',include,includeLinks),
    links?.length && el('pre','',linkedModels(actor)),actor.lora && hint('LoRA 备注 · '+actor.lora),defaults,actions];
  dialog(actor.title,...details.filter(Boolean));
}

async function openCloset(actor,target,initial,tab,includeLoras) {
  const {doc,p:page,s:series} = S;
  const previous = doc.characters, expressions = doc.expressions, library = doc.sharedWardrobe;
  const root = div(hint('正在打开衣柜…'));
  dialog('选衣与搭配',root);
  function release() {
    if(!modal.open && root.isConnected)root.remove();
  }
  modal.addEventListener('close',release,{once:true});
  let editor;
  try {editor = await import('./wardrobe-editor.js');}
  catch(error) {
    if(root.isConnected && modal.open)root.replaceChildren(hint(error.message),btn('重试',()=>openCloset(actor,target,initial,tab,includeLoras)));
    return;
  }
  if(!root.isConnected || !modal.open)return;
  function current() {
    if(doc!==S.doc || page!==S.p || series!==S.s || doc.characters!==previous || expressions!==doc.expressions ||
       doc.sharedWardrobe!==library || !modal.open || !root.isConnected || (actor && !previous.includes(actor)))
      throw Error('页面或角色库已变化，请重新选衣');
    if(conflict)throw Error('请先解决工程版本冲突');
  }
  current();
  async function save(original,wardrobe,label,selection,scope='oc') {
    current();
    const shared = scope==='public';
    const key = shared?'sharedWardrobe':'characters';
    const before = doc[key];
    let items = wardrobe, saved = original.id ? original : undefined;
    if(!shared) {
      const index = previous.indexOf(original);
      if(index<0 || (scope==='oc' && !original.oc))throw Error('请选择当前工程的角色');
      items = [...previous];
      saved = {...original,[scope==='oc'?'wardrobe':'sharedWardrobe']:wardrobe};
      items[index] = saved;
    }
    await saveProjectList(doc,key,before,items,label);
    undoByProject.set(doc,{label,restore:()=>saveProjectList(doc,key,items,before,'撤销'+label)});
    render();
    if(root.isConnected && modal.open && S.p===page && S.doc===doc) {
      modal.removeEventListener('close',release);
      await openCloset(saved,target,selection,scope==='link'?'public':scope);
      notify('已保存 · '+label);
    }
  }
  editor.openWardrobe(root,{doc,page,actor,target,initial,tab,includeLoras,current,save,insertSection,tagsOf,
    saveDefault:(item,choice)=>{current();return saveDefault(item,choice,root);},
    textChoice:(item,section,includeLoras)=>{
      current();
      const original=section?.characterUse || (item.defaultChoice?.look ? {} : item.defaultChoice);
      return useCharacter(item,section,{...original,includeLoras});
    }});
}
