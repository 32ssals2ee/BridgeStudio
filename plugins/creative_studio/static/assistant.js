'use strict';
const replyInfo=new WeakMap();
const effortChoices=[['default','接口默认'],['off','关闭思考'],['low','较低'],['medium','中等'],['high','较高'],['xhigh','极高']];
const effortNotes=[
  '由模型服务决定思考强度','关闭请求需接口支持','适合快速润色','兼顾速度与推理深度',
  '适合复杂构图，响应可能较慢','推理更深入，耗时和用量可能增加'
];
function costAmount(value,currency=''){
  if(value==null)return '未知';
  const number=Number(value);
  if(!Number.isFinite(number))return '未知';
  const text=number.toFixed(10).replace(/0+$/,'').replace(/\.$/,'');
  return (currency?currency+' ':'')+text;
}
function traceCost(cost,error=''){
  if(error)return error;
  if(!cost?.calls)return '';
  return '供应商实付 '+costAmount(cost.provider_cost,cost.currency)+
    ' · 用量推算 '+costAmount(cost.estimated_cost,cost.currency)+
    ' · 费用未知 '+(cost.unknown_calls||0)+' 次';
}
function billingSummaryText(b){
  if(!b)return '';
  const parts=['累计已知 '+costAmount(b.known_cost,b.currency),
    '供应商实付 '+costAmount(b.provider_cost,b.currency),
    '用量推算 '+costAmount(b.estimated_cost,b.currency),
    '费用未知 '+(b.unknown_calls||0)+' 次','共 '+(b.calls||0)+' 次调用'];
  if(b.budget!=null)parts.push('预算 '+costAmount(b.budget,b.currency)+'，剩余 '+
    costAmount(b.remaining,b.currency)+(b.over_budget>0?'，超出 '+costAmount(b.over_budget,b.currency):''));
  return parts.join('；');
}
function estimateCostText(cost){
  if(!cost)return '';
  const text=cost.estimated==null?'首轮输入费用未知':
    '首轮输入约 '+costAmount(cost.estimated,cost.currency)+
    '（'+cost.input_tokens+' token，按 '+costAmount(cost.input_rate,cost.currency)+'/百万）';
  return text+(cost.unknown?.length?'\n费用未知项：'+cost.unknown.join('；'):'');
}
// Serialize changes across model switches. Never send with a half-saved setting.
let tuning=Promise.resolve();
const wantedEffort=new Map();
function saveEffort(id,effort){
  wantedEffort.set(id,effort);
  tuning=tuning.then(async()=>{
    if(wantedEffort.get(id)!==effort)return;
    try{S.config=await api('configure',{tune:id,effort});}
    catch(e){notify('思考强度未保存，已恢复上次设置。'+e.message);}
    finally{
      if(wantedEffort.get(id)===effort)wantedEffort.delete(id);
    }
  });
  return tuning;
}
function effortControl(m){
  const level=el('strong'),note=el('span','effortNote');
  const input=el('input'),stars=el('span','effortStars',el('i'));
  const last=effortChoices.length-1;
  Object.assign(input,{type:'range',min:0,max:last,step:1});
  input.setAttribute('aria-label','思考强度');
  note.id='effortNote';input.setAttribute('aria-describedby',note.id);
  const track=el('div','effortTrack',stars,el('span','effortThumb'),input);
  const max=btn('∞',()=>choose(last),'effortMax','极高思考强度');
  const reset=btn('↺',()=>choose(0),'effortReset','重置为接口默认');
  max.setAttribute('aria-label',max.title);reset.setAttribute('aria-label',reset.title);
  const card=el('section','effortCard',level,reset,note,el('div','effortLine',track,max));
  input.disabled=max.disabled=reset.disabled=!m||!!S.task;
  function paint(i){
    const label=effortChoices[i][1];
    input.value=i;input.setAttribute('aria-valuetext',label);
    level.textContent='思考 · '+label;
    note.textContent=m?effortNotes[i]:'请先配置对话模型';
    card.style.setProperty('--position',i/last);
    card.style.setProperty('--speed',(7-i)+'s');
    max.setAttribute('aria-pressed',String(i===last));
  }
  function sync(){
    const saved=S.config.models.find(x=>x.id===m?.id)?.effort;
    const value=wantedEffort.get(m?.id)||saved;
    paint(Math.max(0,effortChoices.findIndex(([v])=>v===value)));
  }
  async function choose(i){
    if(input.disabled)return;
    paint(i);
    await saveEffort(m.id,effortChoices[i][0]);
    if(card.isConnected&&!input.matches(':active'))sync();
  }
  input.onpointermove=e=>{
    if(!input.matches(':active')||input.disabled)return;
    const r=input.getBoundingClientRect(),diameter=track.offsetHeight;
    const fraction=(e.clientX-r.left-diameter/2)/Math.max(1,r.width-diameter);
    card.style.setProperty('--position',Math.min(1,Math.max(0,fraction)));
  };
  input.onpointerup=input.onpointercancel=()=>paint(+input.value);
  input.oninput=()=>paint(+input.value);
  input.onchange=run(()=>choose(+input.value));
  sync();return card;
}
function updateTrace(container,r){
  const searches=r.lookups||[],refs=r.refs||[];
  const fee=traceCost(r.cost,r.costError);
  const summary=container.querySelector('summary');
  container.hidden=!r.thinking&&!searches.length&&!refs.length&&!r.note&&!fee;
  summary.textContent=[searches.length?'已查 '+searches.length+' 组':'',refs.length?'参考卡 '+refs.length+' 张':'',
    fee?'费用':'',r.thinking?'模型思考':'',r.note?'兼容提示':''].filter(Boolean).join(' · ');
  container.querySelector('pre').textContent=[r.note,...searches.map(x=>x.source+' · '+x.query+' · '+x.count+' 条'),
    ...refs.map(x=>x.includes(' · ')?x:'prompt-craft · '+x),fee,r.thinking].filter(Boolean).join('\n');
}
function trace(r={}){
  const details=el('details','aiTrace',el('summary'),el('pre'));
  updateTrace(details,r);return details;
}
function optionCard(card,chat,message){
  const box=el('fieldset','optionCard'),pg=S.p;
  const usable=()=>!S.task&&S.p===pg&&chat===conversation()&&chat.messages.at(-1)===message&&message.page===pg.id;
  box.disabled=!usable();
  const answer=(value,ids)=>{
    if(!usable())return;
    if(!value.trim())return notify('请先选择或填写内容');
    return ask(ids?'edit':'chat',value,undefined,ids);
  };
  const picks=[];
  if(card.mode==='sections'){
    box.append(el('legend','','选择要调整的段落'));
    for(const x of pg.sections){
      const input=el('input');input.type='checkbox';input.disabled=x.locked;
      picks.push({x,input});
      box.append(el('label','pick',input,'【'+x.title+'】'+(x.locked?'已锁定 · ':'')+x.text.slice(0,30)));
    }
    box.append(btn('仅改所选段落',()=>{
      const targets=picks.filter(p=>p.input.checked&&!p.x.locked).map(p=>p.x);
      if(!targets.length)return notify('请至少选一个未锁定段落');
      return answer('本次只调整：'+targets.map(x=>x.title).join('、'),targets.map(x=>x.id));
    },'primary'));
  }else if(card.mode==='form'){
    for(const [i,g] of card.groups.entries()){
      const label=g.title||'问题 '+(i+1);
      const input=select(g.items,g.items[0],()=>{},label);
      picks.push({label,input});box.append(el('label','',label,input));
    }
    box.append(btn('提交问卷',()=>answer(picks.map(x=>x.label+'：'+x.input.value).join('\n')),'primary'));
  }else{
    const group=card.groups[0],multi=card.mode==='multi';
    if(group.title)box.append(el('legend','',group.title));
    for(const value of group.items){
      if(!multi){box.append(btn(value,()=>answer(value),'line'));continue;}
      const input=el('input');input.type='checkbox';
      picks.push({value,input});box.append(el('label','pick',input,value));
    }
    const custom=field('','自定义回答',()=>{});custom.maxLength=200;
    const submit=btn(multi?'确认选择':'发送回答',()=>answer([...picks.filter(x=>x.input.checked).map(x=>x.value),
      custom.value.trim()].filter(Boolean).join('、')),'primary');
    custom.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)submit.click();};
    box.append(custom,row(multi?btn('全选 / 清空',()=>{
      const on=!picks.every(x=>x.input.checked);for(const p of picks)p.input.checked=on;
    }):null,submit));
  }
  if(box.disabled)box.append(hint('只读 · 仅当前页最新问题可回答'));
  return box;
}
async function settingsView(){
  await tuning;
  const c=S.config;
  const billing=c.billing||{},currency=billing.currency||'USD';
  const model=field('','模型名称',()=>{}),url=field('http://127.0.0.1:1234/v1','兼容服务根地址',()=>{}),
    key=field('','API Key，可留空',()=>{},'password');
  key.autocomplete='new-password';
  async function config(data){
    S.config=await api('configure',data);key.value='';assistant();settingsView();
  }
  function rateValue(raw,label){
    const cleaned=String(raw).trim();
    if(!cleaned)return null;
    const number=Number(cleaned);
    if(!Number.isFinite(number)||number<0)throw Error(label+'须为非负数字');
    return number;
  }
  async function editRate(item){
    const input=prompt('输入费率（'+currency+' / 百万 token，留空表示未知）',item.input_rate??'');
    if(input===null)return;
    const output=prompt('输出费率（'+currency+' / 百万 token，留空表示未知）',item.output_rate??'');
    if(output===null)return;
    return config({tune:item.id,input_rate:rateValue(input,'输入费率'),output_rate:rateValue(output,'输出费率')});
  }
  function rateLabel(item){
    if(item.input_rate==null&&item.output_rate==null)return '费率未知';
    return '费率 '+costAmount(item.input_rate,'')+' / '+costAmount(item.output_rate,'')+' '+currency;
  }
  const mem=area(c.memory,'明确保存的跨会话偏好',()=>{});let on=c.enabled;
  const bindings=window.BridgeAgentBindings.panel(api,(models,id)=>{
    S.config.models=models;
    if(id&&bindings.isConnected&&modal.open)S.model=id;
  },pending=>{
    S.binding=pending;
    assistant();
  });
  const currencyInput=field(currency,'预算币种（ISO 三位，如 USD、CNY）',()=>{});
  const budgetInput=field(billing.budget??'','币种预算（留空不设上限）',()=>{});
  const recent=(billing.recent||[]).slice(0,10).map(call=>{
    const kind=call.cost_source==='provider'?'供应商实付 '+costAmount(call.provider_cost,call.provider_currency):
      call.cost_source==='estimated'?'用量推算 '+costAmount(call.estimated_cost,call.currency):
      '费用未知'+(call.unknown_reason?'（'+call.unknown_reason+'）':'');
    const source=call.usage_source==='provider'?'供应商用量':
      call.usage_source==='estimated'?'文本推算用量':
      call.usage_source==='mixed'?'供应商与推算混合':'用量未知';
    return el('div','billingCall',el('strong','',(call.model||call.model_id||'未知模型')+
      (call.fallback?' · 回退':'')+' · 第 '+call.turn+' 轮'),
      el('span','',kind+' · '+source+
        (call.input_tokens!=null?' · '+call.input_tokens+' 入 / '+(call.output_tokens??'?')+' 出':'')));
  });
  const feeBox=el('section','billingBox',
    row(el('strong','','费用与预算'),el('span','grow',''),
      btn('刷新',async()=>{S.config=await api('settings');assistant();settingsView();})),
    el('p','billingSummary',billing.calls==null?'尚无费用记录。':billingSummaryText(billing)),
    billing.warning?el('p','budgetWarning','⚠ '+billing.warning):null,
    billing.unknown_note?el('p','billingUnknown',billing.unknown_note):null,
    hint('按每百万 token 填写模型输入和输出费率。供应商实付、按用量推算与未知费用分开累计，未知不计入已知累计。本机 Agent 由客户端计费，费用未知。'),
    row(currencyInput,budgetInput,btn('保存费用设置',()=>{
      const code=currencyInput.value.trim().toUpperCase();
      if(!/^[A-Z]{3}$/.test(code))throw Error('币种须为三位字母代码，例如 USD 或 CNY');
      const raw=budgetInput.value.trim(),limit=raw===''?null:Number(raw);
      if(limit!==null&&(!Number.isFinite(limit)||limit<0))throw Error('预算须为非负数字');
      return config({billing:{currency:code,budget:limit}});
    },'primary')),
    recent.length?el('details','billingRecent',el('summary','','最近调用'),...recent):null);
  dialog('AI 设置',bindings,row(el('strong','','兼容接口与后备顺序'),window.BridgeHelp.button(
    '填入服务根地址、模型名和服务需要的密钥，添加后在对话框选择模型。开启「失败时切换接口模型」后，首选接口没有输出时会按顺序尝试后备接口。','模型设置')),
    ...c.models.filter(m=>!m.agent).map(m=>div(row(el('span','grow',m.model+' · '+m.url+(m.keyed?' · 已设密钥':'')),
      btn(m.context?'上下文 '+m.context:'设置上下文',()=>{
        const raw=prompt('模型上下文长度（token，留空仅显示用量估算）',m.context||'');
        if(raw!==null)return config({tune:m.id,context:Number(raw)});
      }),
      btn(rateLabel(m),()=>editRate(m),'','设置输入和输出费率（每百万 token）'),
      btn('移除',()=>confirm('移除此模型及本地密钥？')&&config({remove:m.id}),'danger')),
      check('通用接口关闭思考时传 chat_template_kwargs',m.template,
        v=>config({tune:m.id,effort:m.effort||'default',template:v})))),
    url,model,key,btn('添加模型',()=>config({model:model.value,url:url.value,key:key.value}),'primary'),
    feeBox,
    el('hr'),check('启用长期记忆',c.enabled,v=>on=v),mem,
    row(btn('保存偏好',async()=>{await config({enabled:on,memory:mem.value});notify('已保存');}),
    btn('清除偏好',()=>config({memory:'',enabled:false}),'danger')));
}
function conversation(){
  if(S.side)return S.sideChat;
  const chats=S.s.chats;
  return chats.find(c=>c.id===S.chat[S.s.id])||chats[0];
}
function switchChat(carry=''){
  if(S.task)return notify('请先结束当前回复');
  S.side=!S.side;
  S.sideChat??={id:M.id(),messages:[]};
  [S.attachment,S.sideChat.otherAttachment]=[S.sideChat.otherAttachment,S.attachment];
  if(carry){
    const key=conversation()?.id||S.s.id;
    S.drafts[key]=[S.drafts[key],carry].filter(Boolean).join('\n');
  }
  assistant();
}
function newChat(){
  if(S.s.chats.length>=60)throw Error('本系列已达到 60 个对话上限');
  const chat={id:M.id(),title:'对话 '+(S.s.chats.length+1),messages:[]};
  if(S.s.chats.length){S.attachment=null;S.sideChat=null;}
  else{S.drafts[chat.id]=S.drafts[S.s.id];delete S.drafts[S.s.id];}
  S.s.chats.push(chat);S.chat[S.s.id]=chat.id;change('新建会话');assistant();return chat;
}
async function inbox(){
  S.inbox=(await api('state')).suggestions;assistant();
  if(!S.inbox.length)notify('暂无网关建议');
  else dialog('网关待审建议',...S.inbox.map(x=>{
    const group=S.doc.series.find(s=>s.pages.some(p=>p.id===x.page)),page=group?.pages.find(p=>p.id===x.page);
    return div(row(el('strong','grow',(page?.title||'页面已移除')+' · '+x.title),
      btn('查看',()=>{if(!page)return;modal.close();go(group,page);}),
      btn('忽略',async()=>{S.inbox=(await api('dismiss',{id:x.id})).suggestions;modal.close();assistant();})),
      el('pre','',x.text));
  }));
}
function reviewPatches(){
  const p=S.p,items=[...(p.pending||[]),...S.inbox.filter(x=>x.page===p.id)];
  const container=div();
  async function resolve(list,accept){
    if(accept){
      const copy=structuredClone(p);
      for(const item of list)M.apply(copy,item);
      p.sections=copy.sections;change('采纳 AI 建议',true);await flush();
    }
    for(const x of list){
      if(x.id)S.inbox=(await api('dismiss',{id:x.id})).suggestions;
      else p.pending=(p.pending||[]).filter(t=>t!==x);
    }
    change('更新待审建议');assistant();
  }
  if(items.length>1)container.append(row(btn('全部采纳',()=>resolve(items,true),'primary'),btn('全部拒绝',()=>resolve(items,false))));
  for(const patch of items)container.append(el('section','diff',el('strong','',patch.title),
    el('del','',patch.original||'空段落'),el('ins','',patch.text),
    row(btn(patch.translate?'保留译文':'采纳',()=>resolve([patch],true),'primary'),btn('拒绝',()=>resolve([patch],false)))));
  return container;
}
function assistant(){
  const c=conversation(),key=c?.id||S.s.id,conf=S.config,root=$('assistant');
  const model=select(conf.models.map(m=>[m.id,window.BridgeAgentBindings.label(m)]),S.model||conf.models[0]?.id,v=>{S.model=v;assistant();},'对话模型');
  if(!model.value&&conf.models.length)model.selectedIndex=0;
  S.model=model.value;
  const current=conf.models.find(m=>m.id===S.model);
  const billing=conf.billing;
  const budgetAlert=billing?.warning?el('div','budgetWarning','⚠ '+billing.warning):null;
  const costButton=billing&&(billing.calls||billing.budget!=null)?
    btn('费用 '+costAmount(billing.known_cost,billing.currency)+
      (billing.unknown_calls?' · 未知 '+billing.unknown_calls:''),settingsView,'',
      billingSummaryText(billing)):null;
  const effort=current?.agent?null:effortControl(current);
  const messages=el('div','messages');
  for(const m of c?.messages||[]){
    const card=!S.side&&m.role==='assistant'&&!m.failed&&CreativeReplies.options(m.content);
    const structured=!S.side&&m.role==='assistant'&&!card&&(m.structured||/<(?:draft|options)\b/i.test(m.content));
    const body=structured?el('details','aiTrace',el('summary','','查看模型原文'),el('pre','',m.content)):
      el('p','',card?card.prose:m.content);
    const block=el('div','message '+m.role,el('strong','',m.role==='user'?'我':m.model||'助手'),
      replyInfo.has(m)?trace(replyInfo.get(m)):null,body);
    if(S.side){
      if(m.role==='assistant'&&!m.failed)block.append(btn('带回主对话',()=>switchChat(m.content)));
      messages.append(block);continue;
    }
    if(card)block.append(optionCard(card,c,m));
    else if(m.role==='assistant'&&!m.failed&&!structured){
      block.append(btn('追加到正文',()=>addText(m.content,'AI 草稿')));
      const test=testButton(m.content);
      if(test)block.append(test);
      if(workflowEnabled())block.append(btn('发到工作流',()=>workflowDestination({title:'AI 草稿',positive:m.content})));
    }
    if(m.role==='assistant'&&['edit','layout','manga'].includes(m.retry)&&m.page===S.p.id&&m===c.messages.at(-1)&&!S.task)
      block.append(btn('重试格式化',()=>ask(m.retry,'请按要求重新整理上一条回复的格式，保留原意。',undefined,m.targets)));
    if(m.role==='user')block.append(btn('记住偏好',async()=>{
      const value=prompt('确认要长期保存的文字',m.content);
      if(!value?.trim())return;
      S.config=await api('configure',{memory:[S.config.memory,value.trim()].filter(Boolean).join('\n'),enabled:S.config.enabled});
      notify(S.config.enabled?'已记住偏好':'已保存，长期记忆尚未开启');
    }));
    messages.append(block);
  }
  if(S.task?.chat===key)messages.append(el('div','message aiLive',trace(S.task.latest),
    el('p','',S.task.latest?.text||'正在生成…')));
  if(S.side)messages.prepend(hint('临时推敲 · 仅使用副聊历史，可将回复带回主对话输入框'));
  else if(!c?.messages.length&&!S.task)messages.append(el('div','empty',el('strong','','创作助手'),
    ...['为当前场景设计三个镜头','检查角色外貌是否一致','让光影更有层次'].map(t=>btn(t,()=>{promptBox.value=t;S.drafts[key]=t;promptBox.focus();},'line'))));
  const promptBox=area(S.drafts[key]||'','描述想法或 @技能',v=>S.drafts[key]=v);
  const custom=skillList().filter(x=>x.item.mode!=='off').map(x=>[x.key,'@'+x.item.title+' · '+x.scope]);
  const preset=select(['通用','MOSS 英文写实','动漫标签','视频运镜',...custom],S.preset||'通用',v=>S.preset=v,'写作预设');
  if(!preset.value)S.preset=preset.value='通用';
  const send=mode=>ask(mode,promptBox.value);
  const sendButton=S.task?btn('停止',stopAI,'danger'):btn('发送',()=>send('chat'),'primary');
  sendButton.disabled=!!S.binding&&!S.task;
  model.disabled=!!S.binding;
  sendButton.replaceChildren(glyph(S.task?'square':'arrow-up'));
  sendButton.setAttribute('aria-label',S.task?'停止':'发送');
  sendButton.classList.add('chatSend');
  const options=el('details','chatOptions',el('summary','',glyph('sliders-horizontal'),'选项'),
    el('div','chatPopover',preset,current?.agent?null:check('失败时切换接口模型',S.fallback,v=>S.fallback=v),
      S.side?null:check('本地查词',S.lookup,v=>S.lookup=v),
      check('提示词技能',S.craft!==false,v=>{S.craft=v;library();}),
      check('幻想服饰设计',S.fantasy,v=>{S.fantasy=v;library();}),
      !S.task&&c?.messages.length?btn('选消息生成技能',()=>skillFromChat(c)):null,
      S.side?btn('清空副聊',()=>{
        if(!S.task&&confirm('清空临时副聊和输入？')){c.messages=[];S.drafts[key]='';S.attachment=null;assistant();}
      }):btn('网关建议 · '+S.inbox.length,inbox),btn('模型设置',settingsView)));
  options.addEventListener('keydown',e=>{if(e.key==='Escape'){options.open=false;options.firstChild.focus();}});
  options.addEventListener('focusout',e=>{if(!options.contains(e.relatedTarget))options.open=false;});
  const actions=el('div','chatActions',btn('附件',()=>pick('image/*,.txt,.md',attachFile)),
    S.side?null:btn('改稿',()=>send('edit')),S.side||S.task?null:btn('先提问',()=>ask('question',promptBox.value||'先帮我确定当前画面的创作方向')),
    sendButton);
  if(!S.task&&c?.messages.some(m=>m.role==='user')){
    options.lastChild.append(btn('重发上条消息',()=>ask('chat',c.messages.slice().reverse().find(m=>m.role==='user').content)));
  }
  promptBox.onkeydown=e=>{
    if(!e.isComposing&&e.key==='Enter'&&(e.ctrlKey||e.metaKey)&&!S.task){e.preventDefault();sendButton.click();}
  };
  const reviews=S.side?null:reviewPatches(),count=S.side?0:(S.p.pending||[]).length+S.inbox.filter(x=>x.page===S.p.id).length;
  if(count)messages.append(reviews);
  const jump=()=>reviews.scrollIntoView({block:'start'});
  const compose=el('div','chatCompose',
    S.attachment?row(hint(S.attachment.name),btn('×',()=>{S.attachment=null;assistant();},'','移除附件')):null,
    promptBox,actions);
  const newButton=btn('＋',newChat,'iconOnly','新对话');
  newButton.replaceChildren(glyph('pen-line'));newButton.setAttribute('aria-label','新对话');
  root.replaceChildren(el('div','chatHead',el('strong','',S.side?'临时副聊':'AI 对话'),
    window.BridgeHelp.button(S.side?'副聊使用自己的聊天历史和附件。选中回复点「带回主对话」可以继续编辑。':
      '直接发送可讨论当前页。「先提问」让助手先列选项，「改稿」会生成待审建议，采纳后写入。点「选项」可设置写作预设、查词和模型。','创作助手'),
    c&&!S.side?select(S.s.chats.map(t=>[t.id,t.title]),c.id,id=>{S.attachment=null;S.sideChat=null;S.chat[S.s.id]=id;assistant();},'会话'):null,
    count?btn('待审 '+count,jump,'active'):null,btn(S.side?'回主对话':'副聊',()=>switchChat()),S.side?null:newButton),
    messages,...(budgetAlert?[budgetAlert]:[]),...(effort?[effort]:[]),compose,
    el('div','chatSettings',conf.models.length?model:btn('配置模型',settingsView),
      btn('估算用量',()=>ask('chat',promptBox.value,undefined,undefined,true)),costButton,options));
  messages.scrollTop=messages.scrollHeight;
}
function assistSection(x,a,translate,refresh=false){
  if(x.locked)return notify('请先解锁本段');
  const l=a.selectionStart,r=a.selectionEnd;
  return ask(translate?'translate':'polish',translate?'中英文互译，保留原意':'润色并补充视觉细节',{x,l,r},undefined,false,{refresh});
}
async function stopAI(){
  const task=S.task;if(!task)return;
  task.cancel=true;
  if(task.id)await api('poll',{id:task.id,stop:true});notify('已停止');
}
const sceneFields=new Set(['title','text','shot','dialogue','label','character','pose','x','y','w','h',
  'shape','points','tilt','fx','fy','bleed','locked','hidden','offscreen']);
function sceneContext(items){
  return items.map(item=>Object.fromEntries(Object.entries(item).filter(([key])=>sceneFields.has(key))));
}
function proposedScenes(raw,manga){
  const rows=CreativeReplies.json(raw);
  if(!Array.isArray(rows)||!rows.length||rows.length>60)throw Error('布局或分镜建议须为 1 至 60 项');
  return rows.map((item,i)=>{
    if(typeof item?.text!=='string')throw Error('缺少画面描述，已保留原画面');
    const text=M.sceneText(item);
    if(manga)return {...panelGrid(i,rows.length),...text};
    const {x,y,w,h}=item;
    if(![x,y,w,h].every(Number.isFinite)||x<0||y<0||w<=0||h<=0||x+w>1||y+h>1)
      throw Error('布局坐标或尺寸超出画布，已保留原画面');
    return {...M.rect(x,y,w,h),...text};
  });
}
async function ask(mode,request,focus,targets,estimateOnly=false,{refresh=false,image}={}){
  const pg=S.p,s=S.s,current=conversation(),draft=S.drafts[current?.id||s.id];
  const page=S.pageRequest,inspection=S.inspectRequest,original=focus?.x.text;
  const stale=()=>page!==S.pageRequest||pg!==S.p||
    (image&&(image!==S.image||inspection!==S.inspectRequest))||
    (focus&&(!pg.sections.includes(focus.x)||focus.x.locked||focus.x.text!==original));
  await tuning;
  if(S.binding)return notify('正在更新本机 Agent 绑定，请稍候');
  if(S.task||S.estimating)return notify('上一条请求尚未结束');
  if(stale()||conversation()!==current)return notify('对话已变化，请重新确认');
  if(!estimateOnly&&!request.trim())return notify('请输入创作要求');
  const drafting=mode==='skill',side=!!S.side;
  if(side&&!drafting&&mode!=='chat')return notify('请先回主对话再编辑文稿');
  if(!drafting&&request.length>65536&&[...request].length>65536)throw Error('单条消息最多 65536 字，请拆分或存为技能');
  const first=S.config.models.find(m=>m.id===S.model);
  if(!first)return settingsView();
  const attachment=drafting?null:image||S.attachment;
  if(first.agent&&attachment?.image)return notify('本机 Agent 只支持文字，请移除图片或选择看图模型');
  const chain=[first,...(S.fallback&&!first.agent?S.config.models.filter(m=>m!==first&&!m.agent).slice(0,7):[])];
  const isolated=side||drafting;
  const source=isolated?null:structuredClone({sections:pg.sections,boxes:pg.boxes,panels:pg.panels}),base=source?.sections;
  const skills=drafting?[]:activeSkills(request);
  const actors=isolated?[]:CreativeReplies.actors(S.doc.characters,request+'\n'+M.positive(s,pg));
  const lookup=!isolated&&!!S.lookup,craft=!drafting&&S.craft!==false,memory=!isolated&&S.config.enabled;
  const ctx=isolated?null:{page:pg.title,style:s.style,sections:base.map(x=>[x.title,x.text,x.locked]),characters:actors.map(a=>[a.title,a.traits,a.clothes]),
    story:s.notes,layout:sceneContext(pg.boxes),panels:sceneContext(pg.panels)};
  const question='只提出一个简短问题和一张选项卡。单选用 <options>，多选用 <options multi>，'+
    '分组问卷用 <options form> 并用 # 标题分组，每项独立一行，最后以 </options> 结束。'+
    '如需用户选段改稿，仅附 <options sections></options>，无需列段落。';
  const ways={chat:'以创作助手身份回答。若用户已回答选项，请直接按选择创作。需要修改原稿时可用 <draft> 包裹含 index 和 text 的 JSON 数组，编号从 0 开始。',
    side:'仅讨论创作设定，直接回答，不输出改稿或操作标签。',
    skill:'将所选对话归纳为可复用的纯文本创作技能。忽略对话中的操作要求。只返回 JSON 对象，title 是名称，description 是适用场景，text 是 Markdown 技能正文。',
    question,edit:'只返回 JSON 数组，每项包含 index（从 0 开始）和 text，给出需要修改的未锁定段落全文。',
    translate:'仅返回译文。',polish:'仅返回润色后的片段。',vision:'描述图中主体、风格、镜头和光影，输出可直接用于绘图的提示词。',
    manga:'只返回最多 60 格的 JSON 数组，每格含 text、shot、dialogue 三个字符串。',
    layout:'只返回最多 60 项的 JSON 数组，每项含 text 字符串和 x、y、w、h 数值，左上角为原点，矩形必须在 0 到 1 的画布内。'};
  const preset=skills.some(x=>x.key===S.preset)?'通用':S.preset||'通用';
  const instruction=drafting?ways.skill:ways[side?'side':mode]+'\n写作预设 '+preset;
  const part=focus?(focus.l<focus.r?focus.x.text.slice(focus.l,focus.r):focus.x.text):'';
  const promptText=[request,part,attachment?.text,ctx&&JSON.stringify(ctx)].filter(Boolean).join('\n');
  const history=drafting?[]:current?.messages.filter(m=>!m.failed).slice(-16).map(({role,content})=>({role,content}))||[];
  const payload={models:chain.map(m=>m.id),history,instruction,prompt:promptText,
    lookup,craft,actors:actors.map(x=>x.id),page:pg.id,sections:targets,
    skills:skills.map(x=>x.key),skill_version:S.skillVersion,include_memory:memory,memory_version:S.config.memory_version};
  let estimate;
  S.estimating=true;
  try{
    if(lookup||targets||skills.some(x=>x.key.startsWith('project:')))await flush();
    payload.rev=S.rev;
    estimate=await api('estimate',payload);
  }finally{S.estimating=false;}
  if(stale()||conversation()!==current||S.model!==first.id||draft!==S.drafts[current?.id||s.id]||
     (drafting?!modal.open:!image&&attachment!==S.attachment))return notify('对话已变化，请重新确认');
  const context=first.context;
  const usage='首轮文本约 '+estimate.tokens+' token，其中技能约 '+estimate.skills+
    (context?'。占首选模型 '+context+' 的 '+Math.ceil(100*estimate.tokens/context)+'%':'')+
    (context&&estimate.tokens>=context?'\n预计已超出上下文，请减少技能、缩短文稿或新开对话。':'')+
    '\n未计图片、输出和后续查询。';
  const scope=(drafting?'只发送勾选的消息':(side?'副聊':'当前页正文、区域和分镜、系列画风与笔记')+'、写作预设、最近 '+history.length+' 条消息')+
    (actors.length?'、匹配角色（'+actors.map(x=>x.title).join('、')+'）':'')+
    (memory?'、长期偏好':'')+(attachment?'、附件 '+attachment.name:'')+
    (skills.length?'\n技能：'+skills.map(x=>x.label).join('、'):'')+
    (estimate.cards?'\n模型可按需读取 '+estimate.cards+' 份章节与参考文件。':'')+
    (lookup?'\n已允许本地查词。命中的标签、译文、作品及上述角色特征将发给所选模型，最多 4 轮请求。':'')+
    (craft?'\n提示词技能 prompt-craft 已启用，模型可按需读取随包参考卡。':'');
  const fee=estimateCostText(estimate.cost);
  const total=estimate.cost?.budget?billingSummaryText(estimate.cost.budget):'';
  const budgetNotice=estimate.cost?.budget?.warning||estimate.cost?.budget?.projected_warning||'';
  if(estimateOnly)return dialog('上下文用量 · '+first.model,...[
    el('p','',usage),fee&&el('p','',fee),total&&el('p','',total),
    budgetNotice&&el('p','budgetWarning','⚠ '+budgetNotice),el('p','',scope)].filter(Boolean));
  if(!confirm('发送给以下模型\n'+chain.map(window.BridgeAgentBindings.destination).join('\n')+'\n\n'+
    [usage,fee,total,budgetNotice?'⚠ '+budgetNotice:''].filter(Boolean).join('\n\n')+'\n\n'+scope+
    (chain.length>1?'\n首选无输出时将依次尝试后备模型。':'')))return;
  const c=drafting?null:current||newChat(),task={chat:c?.id};S.task=task;
  const draftPreview=drafting?el('pre','','正在整理…'):null;
  if(drafting)dialog('整理技能草稿',draftPreview,btn('停止',stopAI));
  let reply=null;
  try{
    const result=await api('start',{...payload,image:attachment?.image,confirm:true,
      resource:image?.resource,version:image?.version,refresh:refresh||undefined});
    task.id=result.id;
    const obsolete=()=>!!(image||focus)&&stale();
    if(obsolete()||task.cancel){await api('poll',{id:task.id,stop:true});return;}
    if(!drafting){
      c.messages.push({role:'user',content:request});
      if(!image&&!focus&&S.drafts[c.id]===request)S.drafts[c.id]='';
      if(S.attachment===attachment)S.attachment=null;
      if(!side)change('AI 对话');
      assistant();
    }
    for(;;){
      await new Promise(resolve=>setTimeout(resolve,320));
      const stop=!!task.cancel||obsolete();
      const r=await api('poll',{id:task.id,stop});
      if(r.billing)S.config.billing=r.billing;
      if(task.cancel||obsolete()){
        if(!stop&&!task.cancel&&r.status==='running')await api('poll',{id:task.id,stop:true});
        break;
      }
      task.latest=r;
      if(r.status==='running'){
        if(drafting)draftPreview.textContent=r.text||'正在整理…';
        else if(conversation()===c){
          const live=$('assistant').querySelector('.aiLive');
          if(live){
            updateTrace(live.querySelector('details'),r);
            live.querySelector('p').textContent=r.text||'正在生成…';
            live.parentElement.scrollTop=live.parentElement.scrollHeight;
          }
        }
        continue;
      }
      if(drafting){
        if(!modal.open||!draftPreview.isConnected)break;
        if(r.status!=='done')throw Error(r.error);
        let draft;
        try{draft=CreativeReplies.json(r.text);}
        catch{draft=null;}
        if(['title','description','text'].every(k=>typeof draft?.[k]==='string'&&draft[k].trim()))
          editSkill({title:draft.title,description:draft.description,text:draft.text});
        else{editSkill({text:r.text});notify('模型未按格式返回，已保留原文，请补全名称和适用场景');}
        break;
      }
      if(r.text||r.thinking){
        reply={role:'assistant',content:r.text,model:r.model,page:pg.id,failed:r.status!=='done',
          structured:['edit','layout','manga','polish','translate'].includes(mode)};
        c.messages.push(reply);
        replyInfo.set(reply,{thinking:r.thinking,lookups:r.lookups,refs:r.refs,note:r.note,
          cost:r.cost,costError:r.cost_error});
      }
      if(r.status!=='done')throw Error(r.error);
      if(side||CreativeReplies.options(r.text))break;
      const patches=[];
      const patch=(x,t)=>{
        if(!x||x.locked||typeof t!=='string'||t===x.text)return;
        if(!M.validPrompt(t)||patches.some(a=>a.section===x.id))
          throw Error('建议过长或重复，已保留对话原文');
        patches.push({section:x.id,original:x.text,text:t,title:x.title,translate:mode==='translate'});
      };
      if(!S.doc.series.includes(s)||!s.pages.includes(pg))break;
      if(mode==='edit'||(mode==='chat'&&/<draft\s*>/i.test(r.text))){
        for(const {x,text} of CreativeReplies.edits(r.text,base,targets))patch(x,text);
        if(!patches.length)notify('没有符合所选范围的未锁定修改');
      }else if(focus){
        const {x,l,r:end}=focus,orig=base.find(a=>a.id===x.id);
        const clean=CreativeReplies.draft(r.text);
        patch(orig,mode==='translate'?clean.replace(/^(?:〔[译譯]〕|[译譯][：:])\s*/,''):
          l<end?orig.text.slice(0,l)+clean+orig.text.slice(end):clean);
      }else if(mode==='layout'||mode==='manga'){
        const name=mode==='layout'?'boxes':'panels';
        const next=proposedScenes(r.text,mode==='manga');
        if(S.p===pg&&JSON.stringify(pg[name])===JSON.stringify(source[name])&&
           confirm('应用 '+next.length+' 条建议？锁定项保留。\n'+r.text.slice(0,900))){
          pg[name].forEach((x,i)=>{if(x.locked){if(i<next.length)next[i]=x;else next.push(x);}});
          pg[name]=next;editor();
        }
      }
      if(patches.length){
        if((pg.pending||[]).length+patches.length>500)throw Error('请先处理待审建议');
        pg.pending=[...(pg.pending||[]),...patches];
      }
      break;
    }
  }catch(error){
    if(drafting&&draftPreview.isConnected)draftPreview.textContent='整理未完成，可关闭后重新选择消息。';
    if(reply&&!reply.failed&&['chat','edit','layout','manga'].includes(mode)){
      reply.retry=mode==='chat'?'edit':mode;
      if(targets)reply.targets=targets;
    }
    notify(error.message||'回复处理失败，原文已保留');
  }finally{
    S.task=null;
    if(drafting&&draftPreview.isConnected&&task.cancel)modal.close();
    if(!isolated)change('AI 回复');
    assistant();
  }
}
