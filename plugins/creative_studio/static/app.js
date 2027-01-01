'use strict';
const M=CreativeModel,$=id=>document.getElementById(id),modal=$('modal');
const bridge=new BridgeSDK.BridgeChannel(window.parent);
const testCenter=window.parent.agentBridgePanels?.list().some(p=>p.id==='extractor')&&window.parent.TestCenter;
const S={rev:0,doc:null,mode:'写词',selection:new Set(),config:{models:[]},picked:null,inbox:[],drafts:{},pending:{},chat:{},tool:'系列'};
let dirty=false,saving=null,delay,toastTime,reason='编辑',conflict=false;
let submissions=0;
const run=fn=>async(...args)=>{try{return await fn(...args);}catch(e){notify(e.message||String(e));}};
function el(tag,cls='',...children){
  const n=document.createElement(tag);n.className=cls;
  for(const c of children.flat())if(c!=null&&c!==false)n.append(c);
  return n;
}
const div=(...a)=>el('div','',...a),row=(...a)=>el('div','row',...a),hint=t=>el('span','hint',t);
function btn(t,fn,cls='',title=t){
  const b=el('button',cls,t);b.title=title;b.type='button';b.onclick=run(fn);dressButton(b,t,title);return b;
}
function field(value,placeholder,fn,type='text'){
  const a=el(type==='area'?'textarea':'input');
  if(type!=='area')a.type=type;
  a.value=value??'';a.placeholder=placeholder;a.setAttribute('aria-label',placeholder);
  a.oninput=()=>fn(a.value,a);return a;
}
const area=(v,h,f=()=>{})=>field(v,h,f,'area');
function select(options,value,fn,label='选择'){
  const a=el('select');a.setAttribute('aria-label',label);
  for(const item of options){
    const [v,t]=Array.isArray(item)?item:[item,item];
    const op=el('option','',t);op.value=v;a.append(op);
  }
  if(value!=null) a.value=value;
  a.onchange=run(()=>fn(a.value));return a;
}
function check(title,value,fn){
  const box=el('input');box.type='checkbox';box.checked=!!value;box.onchange=run(()=>fn(box.checked));
  return el('label','row',box,title);
}
function notify(t){
  if(modal.open){
    let alert=$('dialogAlert');
    if(!alert){alert=el('div','dialogAlert');alert.id='dialogAlert';$('body').prepend(alert);}
    alert.textContent=t;return;
  }
  $('toast').hidden=false;$('toast').textContent=t;clearTimeout(toastTime);
  toastTime=setTimeout(()=>$('toast').hidden=true,5000);
}
function dialog(t,...nodes){
  // A pending library detail must not replace a newer dialog, even after it closes.
  S.assetDetail?.abort();
  $('caption').textContent=t;$('body').replaceChildren(...nodes);
  if(!modal.open)modal.showModal();
}
$('close').onclick=()=>modal.close();
function download(filename,value){
  const a=el('a');a.download=filename;
  a.href=URL.createObjectURL(value instanceof Blob?value:new Blob([value],{type:'application/json'}));
  a.click();setTimeout(()=>URL.revokeObjectURL(a.href),6000);
}
function pick(accept,fn){
  const f=el('input');f.type='file';f.accept=accept;
  f.onchange=run(async()=>{if(f.files[0]) await fn(f.files[0]);});f.click();
}
const api=(op,p={})=>BridgeSDK.api('/api/creative_studio/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
const status=t=>$('status').textContent=t;
function change(label='编辑',rerender=false){
  dirty=true;reason=label;status('保存中');clearTimeout(delay);delay=setTimeout(run(flush),650);
  if(rerender)render();else preview();
}
async function flush(){
  clearTimeout(delay);
  while(saving)await saving;
  if(conflict)throw conflict;
  if(!dirty)return;
  const payload={doc:S.doc,rev:S.rev,label:reason};
  saving=api('save',payload).then(r=>{
    if(!Number.isSafeInteger(r?.rev)||r.rev<payload.rev)throw Error('未能确认工程保存版本');
    S.rev=r.rev;status(dirty?'保存中':'已保存 · '+S.rev);
  }).catch(e=>{
    dirty=true;
    if(e.code==='conflict')conflict=e;
    status('未保存');throw e;
  }).finally(()=>saving=null);
  dirty=false;
  await saving;
  if(dirty)await flush();
}
// Keep a library edit in its dialog until the versioned project save succeeds.
async function saveProjectList(doc,key,previous,items,label){
  await flush();
  if(saving||dirty||doc!==S.doc||doc[key]!==previous)throw Error('工程资料已变化，请重新打开');
  const rev=S.rev;
  saving=api('save',{doc:{...doc,[key]:items},rev,label}).then(result=>{
    if(!Number.isSafeInteger(result?.rev)||result.rev<rev)throw Error('未能确认工程保存版本');
    if(doc!==S.doc||S.rev!==rev)throw Error('工程已切换，请重新打开');
    if(items===undefined)delete doc[key];
    else doc[key]=items;
    S.rev=result.rev;
    status(dirty?'保存中':'已保存 · '+S.rev);
  }).catch(error=>{
    if(error.code==='conflict'&&doc===S.doc)conflict=error;
    throw error;
  }).finally(()=>saving=null);
  await saving;
}
window.beforeCreativeClose=async()=>{
  try{
    if(submissions)throw Error('创作中心正在提交出图，请等待提交结束后再关闭');
    await flush();
    if(submissions||saving||dirty)throw Error('创作中心仍在保存或提交，请稍后再关闭');
    return true;
  }catch(e){notify(e.message);throw e;}
};
window.addEventListener('beforeunload',e=>{if(dirty||saving||submissions){e.preventDefault();e.returnValue='';}});
function go(s,p){
  if(S.s!==s||S.p!==(p||s.pages[0])){
    S.pageRequest=(S.pageRequest||0)+1;
    S.fileRequest=(S.fileRequest||0)+1;
    S.inspectRequest=(S.inspectRequest||0)+1;
    if(S.image){
      S.image.busy=false;
      if(!S.image.models&&!S.image.modelError)S.image=null;
    }
  }
  if(S.s!==s){S.attachment=null;S.side=false;S.sideChat=null;}
  S.s=s;S.p=p||s.pages[0];S.picked=null;
  if(!s.pages.some(x=>S.selection.has(x.id)))S.selection.clear();
  render();
}
function newSeries(){
  const title=prompt('系列名称','新系列');if(!title)return;
  const s=M.series(title);S.doc.series.push(s);go(s);change('新建系列');
}
function newPage(copy=false){
  const s=S.s,pg=copy?M.duplicate(S.p):M.page('第 '+(s.pages.length+1)+' 页');
  s.pages.push(pg);go(s,pg);change('新增页面');
}
function move(arr,index,delta){
  const j=index+delta;if(j<0||j>=arr.length)return;
  arr.splice(j,0,arr.splice(index,1)[0]);change('调整顺序',true);
}
function draggable(node,arr,index){
  node.draggable=true;
  node.ondragstart=e=>{S.drag={arr,index};e.dataTransfer.setData('text/plain',String(index));};
  node.ondragover=e=>{if(S.drag?.arr===arr)e.preventDefault();};
  node.ondrop=e=>{if(S.drag?.arr===arr){e.preventDefault();move(arr,S.drag.index,index-S.drag.index);S.drag=null;}};
  node.ondragend=()=>S.drag=null;
}
function pageMenu(){
  const s=S.s,p=S.p;
  const name=field(p.title,'页面名称',v=>{p.title=v;change('重命名');drawPages();});
  const dest=select(S.doc.series.map(t=>[t.id,t.title]),s.id,()=>{});
  dialog('页面管理',name,row(btn('复制本页',()=>{modal.close();newPage(true);}),btn('删除本页',()=>{
    if(s.pages.length<2 || [...p.sections,...p.boxes,...p.panels].some(x=>x.locked))throw Error('请保留一页并先解锁内容');
    if(confirm('确认移除此页？')){s.pages.splice(s.pages.indexOf(p),1);modal.close();go(s);change('删除页面');}
  },'danger')),row(dest,btn('移入此系列',()=>{
    if(dest.value===s.id || s.pages.length<2)return notify('需要不同系列，且当前系列至少留一页');
    const to=S.doc.series.find(x=>x.id===dest.value);s.pages.splice(s.pages.indexOf(p),1);to.pages.push(p);
    modal.close();go(to,p);change('移动页面');
  })));
}
function drawPages(){
  const s=S.s;
  const tabs=s.pages.map((p,i)=>{
    const b=btn(p.title||'未命名',e=>{
      if(e.ctrlKey||e.metaKey){S.selection.has(p.id)?S.selection.delete(p.id):S.selection.add(p.id);drawPages();preview();}
      else go(s,p);
    },(p===S.p?'active ':'')+(S.selection.has(p.id)?'checked':''));
    b.ondblclick=pageMenu;draggable(b,s.pages,i);return b;
  });
  $('pages').replaceChildren(...tabs,btn('＋',()=>newPage(),'','新建页面'),btn('···',pageMenu,'','管理当前页面'));
}
function addText(t,title='补充'){
  if(!M.validPrompt(t))return notify('正文无效或超过 100 万字');
  if(!t.trim())return;
  S.p.sections.push(M.section(title,t));S.mode='写词';change('添加段落',true);
}
function testButton(positive){
  if(!testCenter)return null;
  return btn('发到测试中心',async()=>{
    if(S.task)throw Error('请先结束当前 AI 对话');
    const page=S.p;
    await flush();
    if(page!==S.p)throw Error('页面已变化，请重新选择');
    const data=positive==null?{positive:M.positive(S.s,page),negative:M.negative(page)}:{positive};
    if(!testCenter.open(data))throw Error('请检查测试中心是否已启用');
  });
}
function output(){
  if(S.mode==='区域')return JSON.stringify(M.layout(S.s,S.p),null,2);
  if(S.mode==='分镜')return storyboard(S.s,S.p);
  return M.positive(S.s,S.p);
}
function preview(){
  if(!S.p)return;
  $('preview').textContent=output()||'最终提示词';
  const count=S.s.pages.filter(p=>S.selection.has(p.id)).length;
  const generate=S.runAvailable===false
    ?btn('出图 · 缺少 run',()=>send(true),'danger','到「设置 → 插件与账号 → 插件管理 → 诊断」检查 run，修复后点击重新检查')
    :btn(count?'选中出图 · '+count:'本页出图',()=>send(true),'primary');
  const test=S.mode==='写词'&&testButton();
  $('actions').replaceChildren(btn('工作流',()=>workflowPicker()),btn('复制',async()=>{await navigator.clipboard.writeText(output());notify('已复制');}),
    btn('导出',()=>download(S.p.title+(S.mode==='区域'?'.json':'.txt'),output())),
    ...(test?[test]:[]),
    ...(workflowEnabled()?[btn('发到工作流',()=>workflowDestination())]:[]),
    btn('写入创作台',()=>send(false)),generate);
}
function editor(){
  const pg=S.p,root=$('editor');root.replaceChildren();
  if(S.mode==='区域'||S.mode==='分镜')return drawCanvas(root,S.mode==='分镜');
  if(S.mode==='反推')return visionView(root);
  root.append(row(el('strong','grow','正向提示词'),btn('＋ 分段',()=>{pg.sections.push(M.section());change('新建段落',true);}),
    btn('合并',()=>{
      if(pg.sections.some(x=>x.locked))throw Error('请先解锁各段');
      pg.negative=M.negative(pg);
      pg.sections=[M.section('正文',M.paragraphs(pg.sections).join('\n'))];change('合并段落',true);
    }),btn('自动分段',()=>{
      if(pg.sections.some(x=>x.locked))throw Error('请先解锁各段');
      pg.sections=pg.sections.flatMap(x=>!x.characterUse && /^【/m.test(x.text)?M.splitSections(x.text):[x]);change('分段',true);
    })));
  pg.sections.forEach((x,i)=>{
    const a=area(x.text,'输入'+x.title+'描述…',v=>{x.text=v;delete x.translation;change();});
    a.readOnly=x.locked;
    const title=field(x.title,'段名',v=>{x.title=v;change();});title.disabled=x.locked;
    const tools=row(title,btn('↑',()=>move(pg.sections,i,-1),'','上移'),btn('↓',()=>move(pg.sections,i,1),'','下移'),
      btn(x.locked?'已锁定':'锁定',async()=>{
        await flush();
        let l=a.selectionStart,r=a.selectionEnd;
        // textarea 把导入稿中的 CRLF 视为一个字符，切片时用原文偏移。
        if(a.value!==x.text){
          for(const match of x.text.matchAll(/\r\n/g)){
            if(match.index<l)l++;
            if(match.index<r)r++;
          }
        }
        if(!x.locked&&l<r&&(l||r<x.text.length)){
          const parts=[x.text.slice(0,l),x.text.slice(l,r),x.text.slice(r)].map((text,index)=>({
            ...M.section(x.title,text),fragment:x.fragment||x.id,locked:index===1
          })).filter(v=>v.text);
          if(pg.sections.length-1+parts.length>250)throw Error('局部锁定后将超过 250 段，请先合并段落');
          if(x.characterUse)parts.find(part=>part.locked).characterUse=x.characterUse;
          pg.sections.splice(i,1,...parts);
        }else x.locked=!x.locked;
        change('更新锁定',true);await flush();
      },x.locked?'active':''),btn('润色',()=>assistSection(x,a,false)),btn('翻译',()=>assistSection(x,a,true)),
      btn('重新翻译',()=>assistSection(x,a,true,true),'retranslate','跳过缓存重新翻译，结果待审'),
      btn('×',()=>{if(x.locked||pg.sections.length<2)return notify('保留一段并先解锁');
        pg.sections.splice(i,1);change('删除段落',true);},'','删除段落'));
    draggable(tools,pg.sections,i);
    const box=el('section','segment',tools,a);
    if(x.translation)box.append(el('div','translation',x.translation));
    root.append(box);
  });
  root.append(el('strong','sub','反向提示词'),area(pg.negative,'留空时沿用创作台设置',v=>{pg.negative=v;change();}));
  for(const section of pg.sections){
    const use=section.characterUse;
    if(use?.loraLinks?.length)root.append(hint(section.title+' · 关联 LoRA'),
      el('pre','',use.loraLinks.map(item=>item.name+' · 模型 '+item.strength+' / CLIP '+item.clipStrength).join('\n')));
    if(use?.look && use.negative)root.append(hint(section.title+' · 随装反向'),el('pre','',use.negative));
  }
}
function render(){
  $('modes').replaceChildren(...['写词',...(S.pre?.available?['构图']:[]),'区域','分镜','反推'].map(t=>btn(t,()=>switchMode(t),S.mode===t?'active':'')));
  syncSceneDesk();
  drawPages();library();editor();assistant();preview();
  if(S.characterView)drawCharacterBoard();
}
async function revisions(){
  await flush();const data=await api('history');
  dialog('版本记录',...data.items.map(x=>btn('#'+x.id+'  ←  '+x.parent+'    '+x.title+'    '+new Date(x.stamp*1000).toLocaleString(),async()=>{
    if(confirm('切回这个版本？现有记录将保留。')){
      const r=await api('save',{restore:x.id,rev:S.rev});modal.close();install(r);
    }
  },x.id===S.rev?'active line':'line')));
}
function storyboard(s,p){
  const rows=p.panels.filter(x=>!x.hidden);
  if(p.rtl)rows.reverse();
  return [M.positive(s,p),...rows.map((x,i)=>[i+1,x.shot,x.character,x.text,x.dialogue].filter(Boolean).join(' '))].join('\n');
}
function pageContent(s,p,mode){
  const layout=mode==='区域'?JSON.stringify(M.layout(s,p)):null;
  const prompt=mode==='分镜'?storyboard(s,p):null;
  return {layout,prompt};
}
async function checkRun(){
  const {runAvailable}=await api('availability');
  if(typeof runAvailable!=='boolean')throw Error('无法确认出图插件状态，请重试');
  if(runAvailable!==S.runAvailable){S.runAvailable=runAvailable;preview();}
  if(!runAvailable)throw Error('出图核心 run.submit 不可用。请到「设置 → 插件与账号 → 插件管理 → 诊断」检查 run，修复后再点出图。仍可编辑、回填或导出文稿。');
}
async function submitPage(payload){
  const result=await api('submit',payload);
  if(result.code==='capability_not_found'){S.runAvailable=false;preview();}
  return result;
}
async function confirmedSubmission(button,submit){
  if(button.disabled||submissions)return;
  button.disabled=true;
  submissions++;
  try{
    try{await checkRun();}catch(e){button.disabled=false;throw e;}
    await submit();
  }finally{submissions--;}
}
function pageNegative(page,info){
  const value=M.negative(page);
  if(!value.trim())return '';
  if(!info.negativeTarget)throw Error(page.title+' · 当前模式没有唯一可写的反向提示词字段，请核对工作流');
  return value;
}
function planPanel(plan){
  const count=status=>plan.items.filter(item=>item.status===status).length;
  const unsent=count('unsent'),unknown=count('uncertain'),failed=count('failed');
  const received=plan.items.length-unsent-unknown-failed;
  const summary='已接收 '+received+' · 待核对 '+unknown+' · 未发 '+unsent+(failed?' · 提交失败 '+failed:'');
  const controls=row(btn('刷新回执',()=>reviewPlan(plan.id)));
  if(unknown)controls.append(btn('打开任务中心',()=>bridge.request('creative.jobs',{})));
  else if(unsent&&plan.rev===S.rev&&plan.instance!==null){
    const resume=btn('续提未发 '+unsent+' 页',()=>confirmedSubmission(resume,()=>resumePlan(plan.id,resume)),'primary');
    controls.prepend(resume);
  }
  if(plan.older)controls.append(btn('上一组',()=>reviewPlan(plan.older)));
  const instance=plan.instance?' · 实例 '+plan.instance:'';
  return div(el('strong','',plan.workflow+' · '+plan.mode+' · 工程 #'+plan.rev+instance),div(summary),
    el('details','',el('summary','','查看页序与回执'),...plan.items.map((item,i)=>
      div((i+1)+' · '+item.title+' · '+(item.status==='unsent'?'未发':jobLabel(item.status))+' · '+(item.prompt_id||item.id)))),
    unsent&&plan.instance!==null&&plan.rev!==S.rev?hint('工程已变化，请先从历史切回版本 #'+plan.rev+' 再续提。'):null,
    unknown?hint('请先到任务中心核对未知任务，再刷新回执。'):null,
    plan.instance===null?hint('旧计划缺少原实例和工作流版本。请先核对已发页，再单独选择未发页重新预览。'):
      unsent?hint('续提沿用确认时的实例、工作流和参数，只发送未发页。'):null,controls);
}
async function reviewPlan(id){
  const {plan}=await api('plan',{id});
  dialog('核对出图计划',planPanel(plan),btn('出图记录',()=>jobsView()));
}
async function resumePlan(id,button){
  try{
    await flush();
    const {plan}=await api('plan',{id});
    if(plan.rev!==S.rev)throw Error('工程已变化，请核对原版本');
    if(plan.items.some(item=>item.status==='uncertain'))return await reviewPlan(id);
    const info=await bridge.request('creative.inspect',{});
    if(info.workflow!==plan.workflow)throw Error('请先切回工作流 '+plan.workflow);
    if(!info.online)throw Error('ComfyUI 离线，请稍后续提');
    await submitPlan(plan,true);
  }catch(e){button.disabled=false;notify(e.message+'，请先核对出图记录');}
}
const pageLinks=page=>page.sections.flatMap(section=>section.characterUse?.loraLinks || []);
async function submitPlan(plan,resuming=false){
  const {rev,workflow,mode}=plan;
  const pending=plan.items.filter(item=>item.status==='unsent');
  const series=S.doc.series.find(s=>s.pages.some(p=>p.id===plan.items[0].page));
  const pages=new Map(series?.pages.map(page=>[page.id,page]));
  if(resuming){
    const groups=[];
    for(const {page} of pending){
      if(!pages.has(page))throw Error('原页面不存在，请核对工程版本');
      groups.push(pageLinks(pages.get(page)));
    }
    if(groups.some(links=>links.length)){
      const {recheck,uniqueNames}=await import('./character-loras.js');
      await recheck({instance:plan.instance,rev,names:uniqueNames(groups)});
    }
  }
  for(const [i,item] of pending.entries()){
    if(dirty||saving||S.rev!==rev)throw Error('工程已变化，已停止提交');
    const page=pages.get(item.page);
    if(!page)throw Error('原页面不存在，请核对工程版本');
    const result=await submitPage({plan:plan.id,id:item.id,page:item.page,rev,workflow,
      ...pageContent(series,page,mode),confirm:true});
    $('body').append(div(item.title+' · '+jobLabel(result.status)));
    if(result.code==='capability_not_found'||result.status==='uncertain'){
      await jobsView();
      const remaining=pending.length-i-1;
      const reason=result.status==='uncertain'?'回执未知，请先核对':'出图插件 run 不可用';
      notify(reason+'，已停止提交。'+(remaining?'后续 '+remaining+' 页尚未发送。':''));
      return;
    }
  }
  await jobsView();
}
async function fillCharacter(info,payload,links,current,question){
  const rev=S.rev;
  const messages=[question];
  let tools,review;
  if(links?.length){
    tools=await import('./character-loras.js');
    review=await tools.review(info.characterLoras,[links],rev);
    messages.push(...review.summary,...review.plans[0].messages);
  }
  current();
  if(!confirm(messages.join('\n')))return false;
  if(review){
    await tools.recheck(review);
    current();
    if(rev!==S.rev || dirty || saving || conflict)throw Error('工程已更新，请重新核对角色');
    payload.characterLoras={additions:review.plans[0].additions};
  }
  await bridge.request('creative.fill',{ticket:info.ticket,...payload});
  return true;
}
async function send(generating){
  await flush();const rev=S.rev;
  if(generating)await checkRun();
  const pg=S.p,s=S.s,mode=S.mode;
  const chosen=generating?s.pages.filter(p=>S.selection.has(p.id)):[];
  const pages=chosen.length?chosen:[pg];
  const groups=pages.map(pageLinks);
  const characterLoras=groups.some(links=>links.length);
  const info=await bridge.request('creative.inspect',characterLoras?{characterLoras}:{});
  function current(){
    if(pg!==S.p || s!==S.s || mode!==S.mode || S.rev!==rev || dirty || saving || conflict)
      throw Error('页面或工程已变化，请重新预览');
  }
  current();
  const params=structuredClone(info.params),wf=info.workflow;
  if(mode==='区域'&&params.quality_prefix)throw Error('发送布局前请在创作台清空外部质量前缀');
  if(!generating){
    const negative=pageNegative(pg,info);
    const note=negative?'反向提示词 → '+info.negativeTarget[0]:'反向提示词沿用创作台设置';
    const linked=s.styleRecipe || pg.sections.some(part=>part.characterUse || part.recipe);
    const source=linked?{creativePage:{page:pg.id,rev}}:{};
    return fillCharacter(info,{text:output(),negative,...source},groups[0],current,
      '将当前内容写入 '+wf+' 的本次草稿？\n'+note);
  }
  if(!info.online)throw Error('ComfyUI 离线，当前可以保存、回填或导出文稿');
  let tools,review,models;
  if(characterLoras){
    tools=await import('./character-loras.js');
    review=await tools.review(info.characterLoras,groups,rev);
    current();
    models={scope:review.scope,target:info.characterLoras.target,stack:info.characterLoras.stack,
      additions:review.plans.map(item=>item.additions)};
  }
  const plan=pages.map((p,index)=>{
    const {layout,prompt}=pageContent(s,p,mode);
    const value=layout||prompt||M.positive(s,p);
    if(!value.trim())throw Error(p.title+' 没有可用的提示词');
    const args={...params,[info.slot]:value};
    if(models?.additions[index].length)args[models.target[0]]=[...models.stack,...models.additions[index]];
    if(layout)delete args.__studio_words;
    const negative=pageNegative(p,info);
    if(negative)args[info.negativeTarget[0]]=negative;
    return {page:p.id,rev,workflow:wf,params:args,negative_target:info.negativeTarget,
      layout,prompt,title:p.title,confirm:true};
  });
  const history=plan.length>1?await api('plan',{pages:plan.map(item=>item.page)}):{};
  current();
  const repeat=history.plan;
  const commit=btn(repeat?'另画一组':'确认提交 '+plan.length+' 页',()=>confirmedSubmission(commit,async()=>{
    try{
      await flush();if(S.rev!==rev)throw Error('请重新预览');
      if(review)await tools.recheck(review);
      const now=await bridge.request('creative.inspect',characterLoras?{characterLoras}:{});
      if(review && JSON.stringify(now.characterLoras)!==JSON.stringify(info.characterLoras))throw Error('角色 LoRA 组或实例已切换，请重新预览');
      if(now.workflow!==wf||now.slot!==info.slot||JSON.stringify(now.negativeTarget)!==JSON.stringify(info.negativeTarget)||
         JSON.stringify(now.applied)!==JSON.stringify(info.applied) ||
         JSON.stringify(now.params)!==JSON.stringify(params))throw Error('创作台已变化，请重新预览');
      const sources=info.applied?.length?{applied:info.applied}:{};
      if(plan.length>1){
        const group=await api('prepare',{id:M.id(),previous:history.latest,workflow:wf,rev,mode,params,...sources,
          negative_target:info.negativeTarget,items:plan.map(({page})=>({id:M.id(),page})),models,confirm:true});
        return await submitPlan(group);
      }
      const result=await submitPage({...plan[0],id:M.id(),models,...sources});
      await jobsView();
      if(result.code==='capability_not_found')notify('出图插件 run 不可用，已停止提交。');
    }catch(e){
      notify(e.message+'，请先核对出图记录');
      $('body').append(btn('核对出图记录',()=>jobsView(),'primary'));
    }
  }),repeat?'':'primary');
  dialog('出图确认 · '+wf,...(repeat?[planPanel(repeat)]:[]),
    hint(repeat?'另画一组会重新提交以下全部页面。':'按页序提交，使用下列参数。真实节点和模型尚未验证。'),
    ...(review?[el('pre','',review.summary.join('\n'))]:[]),
    ...plan.map((x,i)=>{
      const field=x.negative_target?.[0];
      const source=M.negative(pages[i]).trim()?'本页':'沿用创作台设置';
      const note=field?' · 反向提示词 → '+field+'（'+source+'）':'';
      const remarks=review?.plans[i].messages || [];
      return el('pre','',[x.title+note,...remarks,JSON.stringify(x.params,null,2)].join('\n'));
    }),commit);
}
const jobReasons=new Map([
  ['comfy_timeout','提交超时'],['comfy_down','与 ComfyUI 的连接异常'],
  ['comfy_http_error','ComfyUI 响应异常'],['capability_failed','出图能力调用异常'],
  ['invalid_receipt','回执缺少有效的任务编号'],['submit_unknown','提交时发生异常']
]);
function jobAdvice(job){
  if(job.status==='failed' && job.code==='capability_not_found')
    return '出图能力不可用，请在插件管理中检查 run。';
  if(job.status!=='uncertain')return '';
  const reason=jobReasons.get(job.code)||'未确认是否已入队';
  return reason+'。请先在任务中心核对队列和历史，避免重复提交。';
}
const jobLabel=k=>({queued:'已排队',uncertain:'回执未知，请先核对',failed:'未提交',error:'失败',done:'已完成',cancelled:'已取消'})[k]||k;
async function jobsView(offset=0,previous=[]){
  const {items,next,plan}=await api('jobs',{offset});
  dialog('出图记录',...(plan?[planPanel(plan)]:[]),...items.map(j=>{
    const advice=jobAdvice(j);
    const line=el('details','',el('summary','',j.title+'  ·  '+jobLabel(j.status)+'  ·  '+j.workflow+'   #'+j.rev),
      Number.isFinite(j.stamp)?hint('提交时间 '+new Date(j.stamp*1000).toLocaleString()):null,
      hint('本地记录 '+j.id),
      advice?div(advice):null,
      j.status==='uncertain'&&j.stage?hint(j.stage==='receipt'?'核对提交回执时未能确认任务编号':'提交时未能确认结果'):null,
      Number.isFinite(j.last_checked_at)?hint('最近核对 '+new Date(j.last_checked_at*1000).toLocaleString()):null,
      el('pre','',JSON.stringify(j.params,null,2)));
    if(j.status==='uncertain')line.append(btn('打开任务中心',()=>bridge.request('creative.jobs',{})));
    if(j.prompt_id||j.ledger_operation)line.append(hint(j.prompt_id||j.ledger_operation),btn('更新结果',async()=>{await api('refresh',{id:j.id});await jobsView(offset,previous);}));
    if(!j.retry_id&&['failed','error'].includes(j.status)){
      const retry=btn('重试本页',async()=>{
        if(!confirm('确认使用原参数再次提交？'))return;
        await confirmedSubmission(retry,async()=>{
          if(j.character_target?.names?.length){
            try{
              const {recheck}=await import('./character-loras.js');
              await recheck(j.character_target);
            }catch(error){retry.disabled=false;throw error;}
          }
          await submitPage({id:M.id(),retry:j.id,confirm:true});await jobsView();
        });
      });
      line.append(retry);
    }
    for(const path of j.outputs){const a=el('a','line',path);a.href='/api/image?path='+encodeURIComponent(path);a.target='_blank';a.rel='noopener';
      if(/\.(png|jpe?g|webp|gif)$/i.test(path))a.onclick=e=>{
        if(e.ctrlKey||e.metaKey||window===parent)return;
        try{if(parent.StudioImages){e.preventDefault();parent.StudioImages.open(a.href,path);}}catch{}
      };
      line.append(a);
      if(workflowEnabled()&&/\.(png|jpe?g|webp)$/i.test(path))line.append(btn('工作流反查',()=>workflowResult(path,j.workflow)));
    }
    const positive=j.text||j.params.positive||'';
    const key=j.negative_target?.[0]||j.negative_slot||'negative';
    const negative=j.negative_target===null?'':j.params[key]||'';
    if(workflowEnabled())line.append(btn('复用到工作流',()=>workflowDestination({workflow:j.workflow,title:j.title,
      positive,negative,params:j.params})));
    line.append(btn('恢复为新页',()=>{
      modal.close();
      const p=M.page(j.title+' · 记录');
      p.sections=[M.section('当时的提示词',positive)];
      p.negative=negative;
      S.s.pages.push(p);S.mode='写词';go(S.s,p);change('恢复出图稿');
    }));
    return line;
  }),!items.length?hint('暂无记录'):div(),row(
    previous.length?btn('上一页',()=>jobsView(previous.at(-1),previous.slice(0,-1))):null,
    next?btn('下一页',()=>jobsView(next,[...previous,offset])):null));
}
function install(r){
  S.doc=r.doc;S.rev=r.rev;S.inbox=r.suggestions||S.inbox;S.selection.clear();
  if(r.global_skills){S.globalSkills=r.global_skills;S.skillVersion=r.skill_version;}
  S.preset='通用';
  if(typeof r.runAvailable==='boolean')S.runAvailable=r.runAvailable;
  go(S.doc.series.find(s=>!s.archived)||S.doc.series[0]);status('已保存 · '+S.rev);
}
async function boot(){
  const [config,data]=await Promise.all([api('settings'),api('state')]);
  S.config=config;await discoverCreativeTools(data);install(data);
  bridge.on('bridge.library',()=>syncCharacterView());
  syncCharacterView();
  window.resumeWorkflow=run(receiveWorkflow);
  bridge.post('creative.ready',{});
  $('commands').replaceChildren(btn('资料',()=>document.body.classList.toggle('toggleLeft')),
    btn('历史',revisions),btn('出图记录与续提',()=>jobsView()),btn('AI',()=>document.body.classList.toggle('toggleRight')),
    btn('设置',settingsView));
  if(!S.characterView)await window.resumeWorkflow();
}
window.addEventListener('keydown',e=>{
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();run(flush)();}
});
const ready=boot().catch(e=>{status('未连接');$('editor').append(hint(e.message),btn('重试',()=>location.reload()));});
window.receivePanelData=run(async({target,items})=>{
  await ready;
  if(!S.doc||!['ai','prompt'].includes(target)||!Array.isArray(items)||!items.length||
     items.some(x=>!M.validPrompt(x?.text)||!x.text.trim()))throw Error('请重新选择有效的素材文字');
  const rows=items.map(({text,title})=>({text,title:String(title||'素材').slice(0,256)}));
  const text=rows.map(x=>x.text).join('\n'),page=S.p,chat=conversation();
  const addToChat=target==='ai';
  dialog('核对素材 · '+(addToChat?(S.side?'临时副聊':'AI 对话'):page.title),el('pre','',text),
    btn(addToChat?'追加到 AI 输入框':'追加到正文',()=>{
      if(S.p!==page||chat!==conversation())throw Error('页面或对话已变化，请重新选择');
      if(addToChat){
        const key=chat?.id||S.s.id;
        const draft=[S.drafts[key],text].filter(Boolean).join('\n');
        if(draft.length>65536&&[...draft].length>65536)throw Error('消息超过 65536 字，请减少所选素材');
        S.drafts[key]=draft;showChat();
      }else{
        if(conflict)throw Error('请先解决工程版本冲突');
        M.importPrompts(S.doc,S.s,page,rows,false);
        S.mode='写词';modal.close();change('导入素材',true);
      }
    },'primary'));
});
