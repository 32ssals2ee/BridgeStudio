import {features, mountWardrobe, previewNode, resolveLook} from './wardrobe.js';

export function openWardrobe(root,{doc,page,actor,target,initial,current,save,insertSection,tagsOf}) {
  const expressions = doc.expressions || [];
  const targets = item=>page.sections.filter(s=>s.characterUse?.id===item.id);
  const previous = item=>targets(item).find(s=>s===target) || targets(item).at(-1);
  function browse(item,selection) {
    current();
    mountWardrobe(root,{characters:doc.characters,expressions,actorId:item.id,
      initial:selection || previous(item)?.characterUse.look,actions});
  }
  function actions(choice) {
    const {actor:item,outfit,style,view,look,positive,negative} = choice;
    const closet = item.wardrobe || {sets:[]};
    const last = previous(item);
    const available = targets(item);
    const controls = [];
    function add(title,run,edit=false,primary=false) {
      controls.push({title,run,edit,primary});
    }
    function wear(section) {
      current();
      const prior = section?.characterUse.look;
      const old = prior && resolveLook(item,prior,expressions);
      const text = old && !old.missing.length && old.negative===section.characterUse.negative ? old.positive : null;
      const title = section?.title || [...('角色 · '+item.title)].slice(0,256).join('');
      insertSection({title,text:positive,characterUse:{id:item.id,look,negative}},section,text,'穿戴服装');
    }
    if(item.oc && outfit && (choice.tab!=='public' || choice.link))add('补图与预览管理',async()=>{
      const jobs=await import('./preview-jobs.js');
      current();
      return jobs.openActors([item],{target:jobs.wardrobeTarget(item,look),
        title:[item.title,outfit.title,style?.title,view?.title].filter(Boolean).join(' · ')},()=>{
          if(root.isConnected)browse(item,look,choice.tab);
        });
    });
    if(available.length>1) {
      const picker = select(available.map(s=>[s.id,'第 '+(page.sections.indexOf(s)+1)+' 段 · '+s.title]),last.id,id=>{
        target=available.find(s=>s.id===id);
        browse(item);
      },'穿戴到角色段落');
      root.querySelector('.lookDetail').prepend(picker);
    }
    add(last?'穿戴到本页角色':'穿戴到本页',()=>wear(last),false,true);
    if(last)add('另插一段',()=>wear(null));
    add('送创作台',async()=>{
      current();
      await flush();
      current();
      const rev = S.rev;
      const info = await bridge.request('creative.inspect',{wardrobe:true});
      current();
      pageNegative({title:item.title,negative,sections:[]},info);
      if(!confirm('将「'+item.title+' · '+outfit.title+'」写入 '+info.workflow+' 的本次草稿？将替换正向正文和本次提供的反向词。'))return;
      if(rev!==S.rev || dirty || saving)throw Error('工程已更新，请重新选衣');
      await bridge.request('creative.fill',{ticket:info.ticket,text:positive,negative,
        wardrobe:{actorId:item.id,rev,look}});
      if(root.isConnected)modal.close();
    });
    add('设为默认展示',()=>save(item,{...closet,preset:look},'设置默认展示',look));
    if(closet.preset)add('清除默认',()=>{
      const updated = {...closet};
      delete updated.preset;
      return save(item,updated,'清除默认展示',look);
    },true);
    function edit(kind,create=false) {
      current();
      editLayer(root,choice,kind,create,{expressions,save,tagsOf,current,back:()=>browse(item,look)});
    }
    add('新建套装',()=>edit('set',true),true);
    if(outfit) {
      add('编辑套装',()=>edit('set'),true);
      add('添加变种',()=>edit('style',true),true);
      if(style)add('编辑变种',()=>edit('style'),true);
      add('添加视角',()=>edit('view',true),true);
      if(view)add('编辑视角',()=>edit('view'),true);
      if(style && view)add('变种视角词',()=>edit('override'),true);
    }
    return controls;
  }
  browse(actor,initial);
}

function editLayer(root,selection,kind,create,{expressions,save,tagsOf,current,back}) {
  const {actor,outfit,style,view,look} = selection;
  const closet = structuredClone(actor.wardrobe || {});
  const sets = closet.sets ||= [];
  const set = sets.find(s=>s.id===outfit?.id);
  const isOverride = kind==='override';
  const type = {set:'套装',style:'变种',view:'视角',override:'变种视角'}[kind];
  let rows,original;
  if(kind==='set') {
    rows=sets;
    original=set;
  } else if(kind==='style') {
    rows=set.styles ||= [];
    original=rows.find(s=>s.id===style?.id);
  } else if(kind==='view') {
    rows=set.views ||= [];
    original=rows.find(v=>v.id===view?.id);
  } else {
    rows=set.styles.find(s=>s.id===style.id).views ||= [];
    original=rows.find(v=>v.viewId===view.id);
  }
  if(create)original=null;
  const layer = original || (isOverride ? {viewId:view.id} : {id:M.id(),title:''});
  if(!original)rows.push(layer);
  const form = el('div','lookDetail');
  const label = (title,input)=>el('label','characterField',title,input);
  const input = (key,title)=>label(title,field(layer[key],title,value=>layer[key]=value));
  form.append(el('strong','',isOverride ? style.title+' · '+view.title : (create?'新建':'编辑')+type));
  if(!isOverride)form.append(input('title',type+'名称'));
  if(kind==='set' || kind==='style') {
    form.append(el('div','characterOptions',input('category','自定义服装分类'),
      label('标签',field(layer.tags?.join('、'),'用逗号或顿号分隔',value=>layer.tags=tagsOf(value))),
      input('legacy','旧档编号（仅供追溯）')));
  }
  const mode = select([['inherit','继承上层'],['append','追加到上层'],['replace','替换上层']],layer.mode || 'append',value=>{
    layer.mode=value;
    update();
  },'服装提示词合并方式');
  const positive = area(layer.positive,'服装正向词',value=>{layer.positive=value;update();});
  const negative = area(layer.negative,'服装反向词',value=>{layer.negative=value;update();});
  form.append(label('合并服装正负词',mode),hint('依次使用套装、变种、视角、变种视角。替换时空白项也会清空，角色固定特征始终保留。'),
    el('div','characterOptions',label('正向',positive),label('反向',negative)));
  if(create && kind==='set' && actor.clothes.length) {
    form.append(select([['','从文字服装填入…'],...actor.clothes.map((text,i)=>[String(i),text])],'',index=>{
      if(index==='')return;
      if(positive.value && !confirm('用选中的文字服装替换当前正向词？'))return;
      positive.value=layer.positive=actor.clothes[Number(index)];
      update();
    },'文字服装'));
  }
  const options = el('div','characterOptions');
  for(const [key,title] of Object.entries(features)) {
    const custom=field(layer[key],title+'提示词',value=>{layer[key]=value;update();});
    const values=actor.variants?.[key] || [];
    custom.hidden=!Object.hasOwn(layer,key);
    const picker=select([['inherit','继承'],['custom','自定义（留空则移除）'],...values.map((v,i)=>[String(i),v])],
      custom.hidden?'inherit':'custom',value=>{
        custom.hidden=value==='inherit';
        if(custom.hidden)delete layer[key];
        else layer[key]=custom.value=value==='custom'?custom.value:values[Number(value)];
        update();
      },title);
    options.append(el('div','',label(title,picker),custom));
  }
  const faceOptions=[['','继承'],['-','不使用'],...expressions.map(item=>['id:'+item.id,item.title])];
  if(layer.expressionId && !expressions.some(f=>f.id===layer.expressionId))faceOptions.push(['id:'+layer.expressionId,'已移除 · 请重选']);
  const value=Object.hasOwn(layer,'expressionId')?(layer.expressionId?'id:'+layer.expressionId:'-'):'';
  options.append(label('表情',select(faceOptions,value,id=>{
    if(!id)delete layer.expressionId;
    else layer.expressionId=id==='-'?'':id.slice(3);
    update();
  },'表情')));
  form.append(el('strong','','可变外观与表情'),options);
  const next = kind==='set' && create ? {setId:layer.id} : {...look};
  if(kind==='style')next.styleId=layer.id;
  if(kind==='view')next.viewId=layer.id;
  const preview = el('pre','');
  function update() {
    negative.disabled=positive.disabled=mode.value==='inherit';
    const {positive:text,negative:avoid,missing} = resolveLook({...actor,wardrobe:closet},
      {setId:next.setId,styleId:next.styleId,viewId:next.viewId},expressions);
    preview.textContent=[text,avoid && '反向 · '+avoid,missing.length?'待重选 · '+missing.join('、'):''].filter(Boolean).join('\n');
  }
  const gallery=el('div','lookGrid');
  let pending=false;
  function drawPhotos() {
    gallery.replaceChildren();
    for(const photo of layer.previews || []) {
      const remove=btn('移除',()=>{
        layer.previews=layer.previews.filter(p=>p!==photo);
        drawPhotos();
      });
      gallery.append(el('div','lookTile',previewNode(photo,type+'预览'),remove));
    }
  }
  function attach(photo) {
    current();
    if(!form.isConnected)return;
    const photos=layer.previews ||= [];
    if(photos.some(p=>photo.image ? photo.image===p.image : p.ref?.scope===photo.ref.scope &&
       p.ref.resource_id===photo.ref.resource_id && p.ref.version===photo.ref.version))throw Error('已添加此图');
    if(photos.length>=200)throw Error('每项最多 200 张预览');
    photos.push({id:M.id(),...photo});
    drawPhotos();
  }
  const local=btn('本地预览图',()=>pick('image/*',async file=>{
    if(pending || !form.isConnected)return;
    pending=true;
    try {
      const image=await previewImage(file);
      if(image.length>=1000000)throw Error('预览过大，请改用已索引图片或选择较小的图片');
      attach({image});
    } finally {pending=false;}
  }));
  const indexed=btn('已索引图片',()=>{
    if(pending)throw Error('请等待预览读取完成');
    return materialPicker(true,{root,back(ref){
      current();
      root.replaceChildren(form);
      if(ref)attach({ref});
    }});
  });
  form.append(row(el('strong','grow','预览图'),local,indexed),gallery,hint('组合预览'),preview);
  drawPhotos();
  update();
  const saveButton=btn('保存'+type,()=>commit(false),'primary');
  const removeButton=original && btn('删除'+type,()=>commit(true),'danger');
  function reconcile(choice,wardrobe) {
    if(!choice)return;
    const result=resolveLook({...actor,wardrobe},choice,expressions);
    if(!result.outfit)return;
    if(!result.style)delete choice.styleId;
    if(!result.view)delete choice.viewId;
    if(!result.images.some(photo=>photo.id===choice.previewId))delete choice.previewId;
    return choice;
  }
  async function commit(deleting) {
    if(saveButton.disabled || !form.isConnected)return;
    current();
    if(pending)throw Error('请等待预览读取完成');
    if(!deleting) {
      if(!isOverride) {
        layer.title=layer.title.trim();
        if(!layer.title)throw Error('请填写'+type+'名称');
      }
      if(layer.expressionId && !expressions.some(face=>face.id===layer.expressionId))throw Error('请重新选择表情');
      if(layer.category)layer.category=layer.category.trim();
    } else if(!confirm('删除'+type+'及其下属内容？已经穿戴的页面保留原文。'))return;
    // Work on a copy when removing children so a failed revision can be retried in place.
    const updated=deleting?structuredClone(closet):closet;
    if(deleting) {
      const parent=updated.sets.find(s=>s.id===set.id);
      if(kind==='set')updated.sets=updated.sets.filter(s=>s.id!==layer.id);
      if(kind==='style')parent.styles=parent.styles.filter(s=>s.id!==layer.id);
      if(kind==='view') {
        parent.views=parent.views.filter(v=>v.id!==layer.id);
        for(const child of parent.styles || []) {
          if(child.views)child.views=child.views.filter(v=>v.viewId!==layer.id);
        }
      }
      if(isOverride) {
        const parentStyle=parent.styles.find(s=>s.id===style.id);
        parentStyle.views=parentStyle.views.filter(v=>v.viewId!==layer.viewId);
      }
    }
    if(!reconcile(updated.preset,updated))delete updated.preset;
    const selected=reconcile({...next},updated);
    saveButton.disabled=form.inert=true;
    try {await save(actor,updated,(deleting?'删除':'保存')+type,selected);}
    finally {saveButton.disabled=form.inert=false;}
  }
  form.append(row(btn('返回选衣',back),saveButton,removeButton));
  root.replaceChildren(form);
}
