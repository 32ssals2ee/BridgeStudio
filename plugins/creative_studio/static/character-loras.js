// The same review runs in the creative panel and the workbench's outfit picker.
const path = name=>name.trim().replaceAll('\\','/');
const key = name=>path(name).toLowerCase();
const stem = name=>key(name).replace(/[.](safetensors|pt|ckpt|bin)$/,'');
const weights = row=>'模型 '+row.strength+' / CLIP '+row.clipStrength;
const issues = {missing:'缺失',ambiguous:'有同名文件'};

function instance() {
  const selected=(window.BridgeWorkshop || window.parent.BridgeWorkshop)?.instance?.();
  if(!selected)throw Error('实例正在切换或尚未就绪，请稍后重试');
  return selected;
}

async function catalog(request) {
  if(request.instance!==instance())throw Error('实例已切换，请重新选择 LoRA');
  const result=await window.BridgeSDK.api('/api/creative_studio/character-loras',{
    method:'POST',body:JSON.stringify(request)
  });
  if(result?.instance!==request.instance || instance()!==request.instance || !result.scope ||
     (request.scope && result.scope!==request.scope))throw Error('实例或模型目录已变化，请重新选择 LoRA');
  if(!Array.isArray(result.states) || result.states.length!==request.names.length ||
     !result.states.every(state=>state==='available'||Object.hasOwn(issues,state)))throw Error('LoRA 清单无效，请重试');
  return result;
}

export function editLinks(root,draft) {
  const links=draft.loraLinks || [];
  const rows=el('div','stackRows'),results=el('div','list'),note=hint('');
  const query=field('','搜索文件名或目录',()=>{turn++;page=null;results.replaceChildren();note.textContent='';},'search');
  const search=btn('查找 LoRA',()=>load(0));
  const statuses=new Map();
  const added=new Set();
  let turn=0, page, selection;
  function drawLinks() {
    rows.replaceChildren();
    for(const item of links) {
      const weight=(name,label)=>{
        const input=field(item[name],label,value=>item[name]=value===''?null:Number(value),'number');
        input.step='any';
        return el('label','',label,input);
      };
      const state=statuses.get(item.name);
      const name=el('div','grow',item.name,state&&issues[state]?el('div','danger',issues[state]+' · 请移除后重选'):null);
      rows.append(row(name,weight('strength','模型权重'),weight('clipStrength','CLIP 权重'),btn('移除',()=>{
        links.splice(links.indexOf(item),1);
        added.delete(item.name);
        if(!added.size)selection=null;
        drawLinks();drawResults();
      },'','移除 '+item.name)));
    }
  }
  function drawResults() {
    results.replaceChildren();
    if(!page)return;
    const {items,count,offset}=page;
    const selected=new Set(links.map(item=>key(item.name)));
    for(const {name,status} of items) {
      const linked=selected.has(key(name));
      const add=btn(linked?'已关联':status==='available'?'关联':'同名冲突',()=>{
        if(!add.isConnected || add.disabled)return;
        if(page.instance!==instance() || selection && selection!==page.scope)throw Error('实例已变化，请重新查找 LoRA');
        if(links.length>=128)throw Error('每个角色最多关联 128 条 LoRA');
        selection=page.scope;
        added.add(name);
        links.push({name,strength:1,clipStrength:1});
        drawLinks();drawResults();
      },'','关联 '+name);
      add.disabled=linked || status!=='available';
      results.append(row(el('span','grow',name),add));
    }
    if(count>items.length)results.append(row(offset>0?btn('上一页',()=>load(offset-40)):null,
      offset+items.length<count?btn('下一页',()=>load(offset+items.length)):null));
  }
  async function load(offset,checking=false) {
    const current=++turn;
    const names=links.map(item=>item.name);
    page=null;
    results.replaceChildren();
    note.textContent='正在核对当前实例的 LoRA…';
    try {
      const data=await catalog({instance:instance(),names,...(!checking?{query:query.value,offset}:{})});
      if(!root.isConnected || !modal.open || current!==turn)return;
      names.forEach((name,i)=>statuses.set(name,data.states[i]));
      drawLinks();
      note.textContent=data.source==='local'?'运行端清单不可用，已查本机目录。':'';
      if(!checking) {
        page={...data,offset};
        note.textContent+=data.count?'共 '+data.count+' 项':'没有匹配的 LoRA';
        drawResults();
      }
    } catch(error) {
      if(current===turn && root.isConnected && modal.open)note.textContent=error.message;
    }
  }
  query.onkeydown=run(event=>{if(event.key==='Enter')return load(0);});
  root.replaceChildren(el('strong','','关联 LoRA'),rows,row(query,search),note,results);
  drawLinks();
  if(links.length)load(0,true);
  return async()=>{
    if(links.some(item=>![item.strength,item.clipStrength].every(Number.isFinite)))throw Error('请填完模型和 CLIP 权重');
    if(selection)await recheck({instance:instance(),scope:selection,names:[...added]});
    if(links.length)draft.loraLinks=links;
    else delete draft.loraLinks;
  };
}

function merge(stack,links) {
  const additions=[],messages=[];
  for(const item of links) {
    const name=path(item.name);
    const previous=[...stack,...additions].find(old=>{
      const existing=key(old.name);
      if(existing===key(name) || existing===stem(name))return true;
      // An old workflow may store only a bare stem or filename.
      return !existing.includes('/') && (existing===stem(name).split('/').at(-1) || existing===key(name).split('/').at(-1));
    });
    if(previous) {
      messages.push(name+' 重复，保留 '+previous.name+'（'+weights(previous)+(previous.active?'':'，已停用')+'）');
      continue;
    }
    additions.push({name,strength:item.strength,clipStrength:item.clipStrength,active:true});
    let note=name+' · '+weights(item);
    if(Math.max(Math.abs(item.strength),Math.abs(item.clipStrength))>2)note+=' · 超出滑杆范围 −2 到 2';
    if(item.strength===0 && item.clipStrength===0)note+=' · 两路权重均为零';
    messages.push(note);
  }
  if(stack.length+additions.length>128)throw Error('带入后超过每组 128 条 LoRA，请调整当前组或角色关联');
  return {additions,messages};
}

async function compatibility(model,names) {
  if(!model)return '底模信息不足，请核对模型兼容性。';
  try {
    const data=await window.BridgeSDK.api('/api/intake/style-advice',{method:'POST',timeout:5000,
      body:JSON.stringify({models:[model],loras:names})});
    const base=data?.models?.[0];
    if(base?.name===model && base.family && data.loras?.length===names.length) {
      const lines=['底模 '+model+' · '+base.family];
      data.loras.forEach((entry,i)=>{
        if(entry?.name!==names[i] || !entry.family)lines.push(names[i]+' · 架构信息不足');
        else if(entry.family!==base.family)lines.push(names[i]+' · '+entry.family+'，与底模架构不兼容');
      });
      return lines.join('\n');
    }
  } catch(error) {
    if(error.code==='asset_conflict')throw error;
    return '底模兼容信息暂不可用，请核对 '+model;
  }
  return '底模 '+model+' 的架构信息不足。';
}

export function uniqueNames(groups) {
  return [...new Set(groups.flat().map(item=>path(item.name)))];
}

export async function review(target,groups,rev) {
  const names=uniqueNames(groups);
  if(!names.length)return;
  if(!target?.key)throw Error('请先在创作台选择已启用且可调模型和 CLIP 双权重的 LoRA 组');
  if(names.length>1000)throw Error('一次最多核对 1000 个不同的 LoRA，请分批选择页面');
  const plans=groups.map(links=>merge(target.stack,links));
  const data=await catalog({instance:target.instance,names,rev});
  const failures=names.flatMap((name,i)=>data.states[i]==='available'?[]:[name+' · '+issues[data.states[i]]]);
  if(failures.length)throw Error('请在角色资料中重新关联 LoRA，或只带入文字。'+failures.join('、'));
  const advice=data.remote?'当前使用远程实例，请手动核对运行端的模型兼容性。':await compatibility(target.model,names);
  if(instance()!==data.instance)throw Error('实例已切换，请重新选择 LoRA');
  const summary=['LoRA 组 · '+target.label+'（'+target.instance+'）',advice];
  if(data.source==='local')summary.push('运行端清单不可用，已核对本机目录。');
  return {scope:data.scope,instance:data.instance,rev,names,plans,summary};
}

export async function recheck({instance,scope,names,rev}) {
  const result=await catalog({instance,scope,names,rev});
  if(result.states.some(state=>state!=='available'))throw Error('关联 LoRA 已缺失或存在同名文件，请重新核对');
}
