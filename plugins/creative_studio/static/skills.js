'use strict';
const skillModes=[['manual','手动 @'],['auto','关键词自动或 @'],['off','停用']];

function skillList(){
  return [...S.doc.skills.map(item=>({item,key:'project:'+item.id,scope:'本工程'})),
    ...(S.globalSkills||[]).map(item=>({item,key:'global:'+item.id,scope:'全局'}))];
}
function activeSkills(request){
  const enabled=skillList().filter(x=>x.item.mode!=='off');
  const picked=new Set();
  const lower=request.toLowerCase();
  for(const {item,key} of enabled){
    if(key===S.preset)picked.add(key);
    if(item.mode==='auto'&&item.triggers.split(/[,，、\n]/).some(t=>t.trim()&&lower.includes(t.trim().toLowerCase())))
      picked.add(key);
  }
  // Longest matching name wins. For names shared by both scopes the project takes precedence.
  enabled.sort((a,b)=>b.item.title.length-a.item.title.length);
  for(const match of request.matchAll(/@/g)){
    const found=enabled.find(x=>x.item.title&&request.startsWith(x.item.title,match.index+1));
    if(found)picked.add(found.key);
  }
  const selected=enabled.filter(x=>picked.has(x.key)).map(({key,item,scope})=>({key,
    label:scope+' · '+item.title+(item.text.length>6000?'（按章节）':'')}));
  if(S.fantasy)selected.push({key:'fantasy-design',label:'内置 · 幻想服饰设计'});
  return selected;
}
function skillLibrary(box){
  const list=el('div','list');
  function draw(query=''){
    list.replaceChildren();
    for(const {item,scope} of skillList()){
      if(![item.title,item.description,item.text].join(' ').toLowerCase().includes(query.toLowerCase()))continue;
      const mode=skillModes.find(x=>x[0]===(item.mode||'manual'))[1];
      const b=btn(item.title,()=>editSkill(item,scope),'line assetLine');
      b.append(hint(scope+' · '+mode+' · '+item.text.length+' 字'));
      list.append(b);
    }
  }
  async function preview(file){
    if(file.size>1048576)throw Error('技能文件超过 1 MiB');
    const data=(await dataURL(file)).split(',')[1];
    const result=await api('skill-preview',{name:file.name,data});
    if(list.isConnected&&!modal.open)editSkill(result);
  }
  const drop=btn('导入或拖入 MD / TXT / ZIP',()=>pick('.md,.txt,.zip',preview),'drop line');
  drop.ondragover=e=>e.preventDefault();
  drop.ondrop=run(e=>{
    e.preventDefault();
    if(e.dataTransfer.files.length!==1)throw Error('请一次拖入一个技能');
    return preview(e.dataTransfer.files[0]);
  });
  draw();
  box.append(row(field('','搜索技能',draw),btn('＋',()=>editSkill(),'','新建技能')),drop,list,
    el('strong','sub','内置技能 · 本次使用'),
    check('prompt-craft',S.craft!==false,v=>{S.craft=v;assistant();}),
    check('幻想服饰设计',S.fantasy,v=>{S.fantasy=v;assistant();}),
    btn('查看幻想服饰设计',async()=>{
      const item=await api('skill-preview',{builtin:'fantasy-design'});
      if(list.isConnected&&!modal.open)dialog(item.title,el('pre','',item.text),...skillReferences(item));
    }));
}
function skillReferences(item){
  return Object.entries(item.refs||{}).map(([name,content])=>el('details','',
    el('summary','',name+' · '+content.length+' 字'),el('pre','',content)));
}
function editSkill(seed={},scope){
  const doc=S.doc;
  const draft={id:scope?seed.id:M.id(),title:seed.title||'',text:seed.text||'',refs:seed.refs||{},
    description:seed.description||'',mode:seed.mode||'manual',triggers:seed.triggers||''};
  const destination=select(['本工程','全局'],scope||'本工程',()=>{},'保存范围');
  const title=field(draft.title,'技能名称',v=>draft.title=v);
  destination.disabled=!!scope;
  const triggers=field(draft.triggers,'匹配本次输入，多个关键词用逗号分隔',v=>draft.triggers=v);
  triggers.hidden=draft.mode!=='auto';
  const mode=select(skillModes,draft.mode,v=>{draft.mode=v;triggers.hidden=v!=='auto';},'使用方式');
  const count=hint('');
  function update(value){
    draft.text=value;
    count.textContent=value.length+' 字 · '+(value.length>6000?'按需读取章节':'随请求发送全文')+
      ' · '+Object.keys(draft.refs).length+' 个参考文件';
  }
  update(draft.text);
  const body=area(draft.text,'技能正文',update);body.rows=10;
  const save=btn('保存',()=>commit(false),'primary');
  const remove=btn('删除',()=>commit(true),'danger');
  async function commit(deleting){
    if(save.disabled)return;
    if(doc!==S.doc)throw Error('工程已切换，请重新打开技能');
    const global=destination.value==='全局';
    const items=[...(global?S.globalSkills:doc.skills)];
    if(deleting){
      if(!confirm('从'+scope+'删除「'+draft.title+'」？'))return;
      const index=items.indexOf(seed);
      if(index<0)throw Error('技能已变化，请重新打开');
      items.splice(index,1);
    }else{
      draft.title=draft.title.trim();
      if(!draft.title||!draft.text.trim())throw Error('请补全技能名称和正文');
      if(draft.mode==='auto'&&!draft.triggers.replace(/[,，、\s]/g,''))throw Error('请填写自动使用的关键词');
      const conflict=items.find(x=>x.title===draft.title&&x.id!==draft.id);
      let id=draft.id;
      if(conflict){
        if(scope)throw Error('已有同名技能，请修改名称');
        if(confirm(destination.value+'已有同名技能「'+draft.title+'」。确定替换，取消后可另存。'))id=conflict.id;
        else{
          const name=prompt('另存为',draft.title+' · 副本')?.trim();
          if(!name)return;
          if(items.some(x=>x.title===name))throw Error('名称重复，请换一个名称');
          title.value=draft.title=name;
        }
      }
      const index=items.findIndex(x=>x.id===id);
      if(index<0)items.push({...draft,id});
      else items[index]={...draft,id};
    }
    save.disabled=remove.disabled=true;
    try{
      if(global){
        const r=await api('global-skills',{skill_version:S.skillVersion,global_skills:items});
        S.globalSkills=items;S.skillVersion=r.skill_version;
      }else{
        await flush();
        if(doc!==S.doc)throw Error('工程已切换，请重新打开技能');
        saving=api('save',{doc:{...doc,skills:items},rev:S.rev,label:'更新工程技能'}).then(r=>{
          doc.skills=items;S.rev=r.rev;status(dirty?'保存中':'已保存 · '+S.rev);
        }).finally(()=>saving=null);
        await saving;
      }
      if(save.isConnected)modal.close();
      library();assistant();notify(deleting?'已删除技能':'已保存到'+destination.value+' · '+draft.title);
    }finally{save.disabled=remove.disabled=false;}
  }
  dialog(scope?'编辑技能':'预览技能草稿',row(destination,mode),triggers,
    title,area(draft.description,'适用场景',v=>draft.description=v),
    count,body,...skillReferences(draft),row(save,scope?remove:null));
}
function skillFromChat(chat){
  const rows=chat.messages.filter(m=>!m.failed&&m.content.trim());
  const picked=new Set(rows.slice(-2));
  function collect(){
    if(!picked.size)throw Error('请先勾选要整理的消息');
    return rows.filter(m=>picked.has(m)).map(m=>(m.role==='user'?'我':'助手')+'：'+m.content).join('\n\n');
  }
  dialog('选择对话内容',el('div','pickerList',...rows.map(m=>div(
    check(m.role==='user'?'我':'助手',picked.has(m),on=>on?picked.add(m):picked.delete(m)),el('pre','',m.content)))),
    row(btn('编辑所选原文',()=>editSkill({text:collect()})),btn('用模型整理成技能',()=>ask('skill',collect()),'primary')));
}
