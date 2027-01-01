import {features,resolveLook} from './wardrobe.js';

// Own every record in the new tree. Expression and indexed image sources stay references.
export function copyOutfit(source,look) {
  const outfit=structuredClone(source);
  const ids=new Map();
  function rekey(layer) {
    if(layer.id) {
      ids.set(layer.id,M.id());
      layer.id=ids.get(layer.id);
    }
    for(const photo of layer.previews || []) {
      ids.set(photo.id,M.id());
      photo.id=ids.get(photo.id);
    }
  }
  rekey(outfit);
  for(const view of outfit.views || [])rekey(view);
  for(const style of outfit.styles || []) {
    rekey(style);
    for(const row of style.views || []) {
      row.viewId=ids.get(row.viewId);
      rekey(row);
    }
  }
  const selection={setId:outfit.id};
  for(const key of ['styleId','viewId','previewId']) {
    if(ids.has(look[key]))selection[key]=ids.get(look[key]);
  }
  return {outfit,selection};
}

function withLink(actor,setId,link) {
  const closet=actor.sharedWardrobe || {};
  const links=(closet.links || []).filter(row=>row.setId!==setId);
  if(link)links.push(link);
  return {...closet,links};
}

export function manageShared(command,choice,context) {
  const {actor,outfit,look,link}=choice;
  const {save,create}=context;
  switch(command) {
    case 'link':
      return save(actor,withLink(actor,outfit.id,{setId:outfit.id}),'关联公共款',look,'link');
    case 'unlink':
      if(!confirm('解除「'+actor.title+'」与「'+outfit.title+'」的关联？此角色的局部覆盖也会移除，已穿戴的正文保留。'))return;
      return save(actor,withLink(actor,outfit.id,null),'解除关联',look,'link');
    case 'override':
      return editOverride(choice,context);
    case 'copy':
      if(link?.override && !confirm('复制公共原款到「'+actor.title+'」的独立副本？局部覆盖继续随原关联使用。'))return;
      return saveCopy(actor,choice,save,'saved');
    case 'transfer':
      return transfer(choice,context);
    case 'extract':
      return extract(choice,context);
    case 'publish':
      if(confirm('将整套「'+outfit.title+'」另存为公共款？所有角色都能看到变种、视角、随装外观和预览图。请核对后保存。'))
        create(copyOutfit(outfit,look).outfit);
      return;
  }
}

function saveCopy(destination,choice,save,tab) {
  const {outfit,selection}=copyOutfit(choice.outfit,choice.look);
  const wardrobe=tab==='oc'?destination.wardrobe:destination.sharedWardrobe;
  const sets=[...(wardrobe?.sets || []),outfit];
  if(tab==='saved')selection.scope='shared';
  return save(destination,{...wardrobe,sets},'复制套装',selection,tab);
}

function transfer(choice,{root,doc,current,save,back}) {
  const others=doc.characters.filter(item=>item!==choice.actor);
  if(!others.length)throw Error('请先新建另一张角色卡');
  const menu=select([['','请选择目标角色'],...others.map(item=>[item.id,
    [item.title,item.category,item.oc?'OC · 专属衣柜':'普通角色 · 独立副本'].filter(Boolean).join(' · ')])],
    '',()=>{},'目标角色');
  const form=el('div','lookDetail',el('strong','','复制「'+choice.outfit.title+'」给其他角色'),
    hint('整套复制变种、视角、随装外观与预览。目标角色可单独编辑。'),menu);
  const submit=btn('确认复制',async()=>{
    if(form.inert || !form.isConnected)return;
    current();
    const target=others.find(item=>item.id===menu.value);
    if(!target)throw Error('请选择目标角色');
    form.inert=true;
    try {await saveCopy(target,choice,save,target.oc?'oc':'saved');}
    finally {form.inert=false;}
  },'primary');
  form.append(row(btn('返回选衣',back),submit));
  root.replaceChildren(form);
}

function extract({outfit,prompts},{root,back,create}) {
  const positive=area(prompts.positive,'通用正向词');
  const negative=area(prompts.negative,'通用反向词');
  const copy=async input=>{
    if(!input.value.trim())throw Error('请先填写要复制的内容');
    await navigator.clipboard.writeText(input.value);
    notify('已复制');
  };
  const save=()=>{
    if(!positive.value.trim() && !negative.value.trim())throw Error('请先填写通用词');
    create({id:M.id(),title:outfit.title,positive:positive.value,negative:negative.value});
  };
  root.replaceChildren(el('div','lookDetail',el('strong','','提取通用词 · '+outfit.title),
    hint('只提取当前款式与视角合成的服装正反向词。请手动删去词内的角色专属描述。'),
    el('label','','正向',positive),el('label','','反向',negative),
    row(btn('返回选衣',back),btn('复制正向',()=>copy(positive)),btn('复制反向',()=>copy(negative)),
      btn('存为公共款',save,'primary'))));
}

function editOverride({actor,outfit,link,look},{root,doc,current,save,back}) {
  const draft={mode:'append',...link?.override};
  const form=el('div','lookDetail',el('strong','',actor.title+' · '+outfit.title+' · 局部覆盖'),
    hint('仅此角色生效，应用于全部变种和视角。保存后自动关联，未指定的字段跟随公共原款。'));
  const preview=el('pre','');
  const expressions=doc.expressions || [];
  function wardrobe(override) {
    const next={setId:outfit.id};
    if(override)next.override=override;
    return withLink(actor,outfit.id,next);
  }
  const selection={scope:'shared',setId:outfit.id};
  for(const key of ['styleId','viewId','previewId'])if(look[key])selection[key]=look[key];
  function update() {
    const owner={...actor,sharedWardrobe:wardrobe(draft)};
    const result=resolveLook(owner,selection,expressions,doc.sharedWardrobe);
    preview.textContent=[result.positive,result.negative && '反向 · '+result.negative,
      result.missing.length && '待重选 · '+result.missing.join('、')].filter(Boolean).join('\n');
  }
  form.append(select([['append','追加到服装词'],['replace','替换选中的服装词']],draft.mode,value=>{
    draft.mode=value;
    update();
  },'局部提示词合并方式'));
  function option(key,label,input) {
    input.hidden=!Object.hasOwn(draft,key);
    const toggle=check(label,!input.hidden,enabled=>{
      input.hidden=!enabled;
      if(enabled)draft[key]=input.value;
      else delete draft[key];
      update();
    });
    toggle.classList.add('lookToggle');
    return el('div','lookOption',toggle,input);
  }
  const setValue=key=>value=>{draft[key]=value;update();};
  const fields=el('div','lookOptions');
  for(const [key,label] of [['positive','正向'],['negative','反向']]) {
    fields.append(option(key,label,area(draft[key],'局部'+label+'词',setValue(key))));
  }
  for(const [key,label] of Object.entries(features)) {
    fields.append(option(key,label,field(draft[key],'局部'+label+'（留空移除）',setValue(key))));
  }
  const faces=[['','不使用'],...expressions.map(face=>[face.id,face.title])];
  if(draft.expressionId && !expressions.some(face=>face.id===draft.expressionId))faces.push([draft.expressionId,'已移除 · 请重选']);
  fields.append(option('expressionId','表情',select(faces,draft.expressionId || '',setValue('expressionId'),'局部表情')));
  async function commit(clear) {
    if(form.inert || !form.isConnected)return;
    current();
    if(!clear) {
      if(Object.keys(draft).length===1)throw Error('请选择要覆盖的服装词或外观');
      if(draft.expressionId && !expressions.some(face=>face.id===draft.expressionId))throw Error('请重新选择表情');
    }
    form.inert=true;
    try {await save(actor,wardrobe(clear?null:draft),clear?'清除局部覆盖':'保存局部覆盖',selection,'link');}
    finally {form.inert=false;}
  }
  form.append(fields,hint('勾选后留空可移除外观或清空替换项。预览使用当前款式与视角。'),preview,
    row(btn('返回选衣',back),link?.override && btn('清除局部覆盖',()=>commit(true)),btn('保存局部覆盖',()=>commit(false),'primary')));
  update();
  root.replaceChildren(form);
}
