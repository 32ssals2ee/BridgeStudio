const test=require('node:test'),assert=require('node:assert/strict');
const m=require('../plugins/creative_studio/static/model.js');
const {directory}=require('../web/static/workspaces.js');
test('draft import appends selected sections or independent pages without changing locked content',()=>{
  const s=m.series('demo'),doc={series:[s]},pg=s.pages[0];
  pg.sections[0].text='original';pg.sections[0].locked=true;
  const rows=[{position:1,text:'line one'},{position:3,text:'line three'}];
  assert.equal(m.importPrompts(doc,s,pg,rows,false),pg);
  assert.deepEqual(pg.sections.slice(-2).map(x=>x.text),['line one','line three']);
  const destination=m.importPrompts(doc,s,pg,rows,true);
  assert.equal(destination,s.pages[1]);assert.equal(s.pages.length,3);
  assert.equal(m.positive(s,s.pages[2]),'line three');
  assert.notEqual(destination.sections[0].id,pg.sections.at(-2).id);
  assert.equal(pg.sections[0].text,'original');assert.equal(pg.sections[0].locked,true);
});
test('draft import rejects a stale page, oversized rows and overflow atomically',()=>{
  const s=m.series('demo'),doc={series:[s]},pg=s.pages[0];
  const rows=[{position:1,text:'ok'},{position:2,text:'x'.repeat(1000001)}];
  assert.throws(()=>m.importPrompts(doc,s,pg,rows,true));
  assert.equal(s.pages.length,1);
  assert.ok(m.validPrompt('🌟'.repeat(1000000)));
  rows[1].text='ok';
  assert.throws(()=>m.importPrompts(doc,s,m.page(),rows,false));
  pg.sections.length=249;
  assert.throws(()=>m.importPrompts(doc,s,pg,rows,false));
  assert.equal(pg.sections.length,249);
  doc.extra='x'.repeat(8*1024*1024);
  assert.throws(()=>m.importPrompts(doc,s,pg,rows,true));
  assert.equal(s.pages.length,1);
});
test('bounded scene fields',()=>{
  for(const key of ['text','shot','dialogue']){
    for(const v of ['x'.repeat(32001),'a\0b',{}])assert.throws(()=>m.sceneText({[key]:v}));
  }
});
test('late attachments are scoped to the originating chat',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  let finish,chat={};
  const S={s:{}},ctx={S,window:{addEventListener(){}},conversation:()=>chat,assistant(){}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/library.js'),'utf8'),ctx);
  const pending=ctx.attachFile({type:'text/plain',name:'sample',text:()=>new Promise(done=>finish=done)});
  chat={};finish('private');await pending;assert.equal(S.attachment,undefined);
});
test('prompt-craft reference trace is visible and stays bounded',()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  const ctx={};vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/assistant.js'),'utf8'),ctx);
  const summary={},pre={},container={hidden:true,querySelector:s=>s==='summary'?summary:pre};
  ctx.updateTrace(container,{refs:['director-core.md','moss-layout.md']});
  assert.equal(container.hidden,false);
  assert.match(summary.textContent,/参考卡 2 张/);
  assert.match(pre.textContent,/prompt-craft · moss-layout\.md/);
  const none={hidden:true,querySelector:s=>s==='summary'?{textContent:''}:{textContent:''}};
  ctx.updateTrace(none,{refs:[]});
  assert.equal(none.hidden,true);
});
test('grouped navigation keeps plugins independent',()=>{
  const src=['creative_studio','previz','gen','workflow','toolflow','lora','lora_hub','sample_extension'].map(key=>({key,title:key}));
  const result=directory(src);
  assert.deepEqual(result.map(g=>g.title),['创作','工作流','模型','更多']);
  assert.deepEqual(result[0].list.map(x=>x.key),['creative_studio','gen']);
  assert.equal(directory(src,'构图')[0].list[0].key,'previz');
  assert.equal(directory(src.slice(1))[0].list.some(x=>x.key==='previz'),true);
});

async function studioHarness(state={}){
  const fs=require('node:fs'),vm=require('node:vm'),nodes=new Map();
  const node=tag=>({
    tag,children:[],isConnected:true,classList:{contains(){return false;},toggle(){}},
    setAttribute(){},before(){},after(){},showModal(){this.open=true;},close(){this.open=false;},
    append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;}
  });
  const get=id=>{
    if(!nodes.has(id))nodes.set(id,node(id));
    return nodes.get(id);
  };
  const text=n=>typeof n==='string'?n:n.children.map(text).join(' ');
  const button=(id,label)=>get(id).children.find(n=>n.tag==='button'&&text(n)===label);
  const s=m.series('示例');s.pages[0].sections[0].text='sky';
  const h={get,text,button,calls:[],items:[],payloads:[],available:state.runAvailable};
  const ctx=vm.createContext({
    document:{body:node('body'),getElementById:get,createElement:node},
    window:{parent:{},addEventListener(){}},CreativeModel:m,StudioIcons:{},structuredClone,
    settingsView(){},library(){},assistant(){},setTimeout(){},clearTimeout(){},confirm:()=>true,
    BridgeSDK:{
      BridgeChannel:class {
        on(){} post(name){h.calls.push(name);}
        async request(name){
          h.calls.push(name);
          if(name==='creative.inspect')return {params:{},slot:'positive',workflow:'demo',online:true};
        }
      },
      api:async(path,opts)=>{
        const op=path.split('/').at(-1);
        h.calls.push(op);
        if(op==='settings')return {};
        if(op==='state')return {rev:1,doc:{series:[s]},...state};
        if(op==='save')return {rev:JSON.parse(opts.body).rev+1};
        if(path==='/api/plugins')return {plugins:[{panels:[{id:'previz'}]}]};
        if(op==='availability')return {runAvailable:h.available};
        if(op==='jobs')return h.jobs ? h.jobs(JSON.parse(opts.body)) : {items:h.items};
        if(op==='submit'){h.payloads.push(JSON.parse(opts.body));return h.result||{status:'queued'};}
        throw Error('unexpected call '+op);
      }
    }
  });
  for(const name of ['studio-tools.js','app.js']){
    vm.runInContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/'+name),'utf8'),ctx);
  }
  await new Promise(setImmediate);
  assert.ok(h.calls.includes('creative.ready'),text(get('editor')));
  return Object.assign(h,{ctx,S:vm.runInContext('S',ctx)});
}

test('studio boot uses either boolean panel flag and only queries the catalog on older hosts',async()=>{
  for(const previzAvailable of [true,false,undefined]){
    const h=await studioHarness({previzAvailable});
    assert.equal(h.S.pre.available,previzAvailable!==false);
    assert.equal(h.calls.filter(x=>x==='plugins').length,previzAvailable===undefined?1:0);
  }
});

test('run can disappear and recover before preview and confirmation without blocking fill',async()=>{
  const h=await studioHarness({previzAvailable:false,runAvailable:false});
  h.calls.length=0;
  h.ctx.preview();
  await h.button('actions','出图 · 缺少 run').onclick();
  assert.deepEqual(h.calls,['availability']);
  assert.match(h.get('toast').textContent,/run.submit/);
  await h.button('actions','写入创作台').onclick();
  assert.deepEqual(h.calls,['availability','creative.inspect','creative.fill']);
  h.available=true;
  await h.button('actions','出图 · 缺少 run').onclick();
  const commit=h.button('body','确认提交 1 页');
  h.available=false;
  await commit.onclick();
  assert.equal(h.payloads.length,0);
  assert.equal(commit.disabled,false);
  assert.match(h.get('dialogAlert').textContent,/run.submit/);
  h.available=true;
  await commit.onclick();
  assert.equal(commit.disabled,true);
  assert.equal(h.payloads.length,1);
  assert.equal(h.payloads[0].params.positive,'sky');
  assert.ok(h.button('actions','本页出图'));
});

test('batch preflight is per action and stops at a lost provider',async()=>{
  const h=await studioHarness({runAvailable:true});
  h.S.s.pages.push(m.duplicate(h.S.p));
  for(const p of h.S.s.pages)h.S.selection.add(p.id);
  await h.ctx.send(true);
  h.result={status:'failed',code:'capability_not_found'};
  await h.button('body','确认提交 2 页').onclick();
  assert.equal(h.calls.filter(x=>x==='availability').length,2);
  assert.equal(h.payloads.length,1);
  assert.match(h.get('dialogAlert').textContent,/1 页尚未发送/);
  assert.ok(h.button('actions','出图 · 缺少 run'));
});

test('long job pages return to the previous offset after a short page',async()=>{
  const h=await studioHarness(),offsets=[];
  h.jobs=({offset})=>{
    offsets.push(offset);
    return {items:[{id:'j',params:{},outputs:[]}],next:offset?null:1};
  };
  await h.ctx.jobsView();
  await h.get('body').children.at(-1).children[0].onclick();
  await h.get('body').children.at(-1).children[0].onclick();
  assert.deepEqual(offsets,[0,1,0]);
});

test('unknown receipts link to jobs without retry and failed pages recheck run before retry',async()=>{
  const h=await studioHarness({runAvailable:false});
  h.items=[{id:'old',status:'uncertain'},{id:'checked',status:'uncertain',stamp:1711111110,stage:'receipt',last_checked_at:1711111111},
    {id:'fail',status:'failed'},{id:'retried',status:'failed',retry_id:'next'}]
    .map(j=>({title:'页面',params:{},outputs:[],...j}));
  await h.ctx.jobsView();
  const [old,checked,failed,retried]=h.get('body').children;
  assert.doesNotMatch(h.text(old),/最近核对|重试本页/);
  assert.match(h.text(checked),/提交时间.*本地记录 checked.*回执.*最近核对/);
  assert.doesNotMatch(h.text(retried),/重试本页/);
  await old.children.find(n=>h.text(n)==='打开任务中心').onclick();
  assert.equal(h.calls.at(-1),'creative.jobs');
  const retry=failed.children.find(n=>h.text(n)==='重试本页');
  await retry.onclick();
  assert.equal(h.payloads.length,0);
  assert.equal(retry.disabled,false);
  h.available=true;
  await retry.onclick();
  assert.equal(h.payloads.length,1);
  assert.equal(h.payloads[0].retry,'fail');
  assert.equal(retry.disabled,true);
});

test('receipt guidance supports old jobs and only shows known explanations',async()=>{
  const {jobAdvice}=(await studioHarness()).ctx;
  assert.equal(jobAdvice({status:'queued'}),'');
  assert.match(jobAdvice({status:'failed',code:'capability_not_found'}),/run/);
  assert.match(jobAdvice({status:'uncertain',code:'comfy_timeout'}),/超时/);
  assert.match(jobAdvice({status:'uncertain',code:'invalid_receipt'}),/任务编号/);
  for(const code of [undefined,'private','constructor']){
    const text=jobAdvice({status:'uncertain',code});
    assert.match(text,/任务中心/);
    assert.doesNotMatch(text,/private|constructor/);
  }
});

test('checked proposals and scenes stay independent when duplicating',()=>{
  const src=m.page();src.pending=[{text:'draft'}];src.scene={scene:{yaw:18}};
  const copy=m.duplicate(src);copy.scene.scene.yaw=24;
  assert.equal(copy.pending,undefined);assert.equal(src.scene.scene.yaw,18);
});
test('locking a selection preserves inline text through save, unlock and merge',async()=>{
  for(const [text,word] of [['{"caption":"red boat"}','boat'],['小船靠岸','船'],['a  b\nc','  b'],['a\r\nb','b']]){
    const h=await studioHarness(),page=h.S.p;
    page.sections=[m.section('正文',text),m.section('镜头','end')];
    h.ctx.editor();
    const [toolbar,area]=h.get('editor').children[1].children;
    area.value=text.replaceAll('\r\n','\n');
    area.selectionStart=area.value.indexOf(word);area.selectionEnd=area.selectionStart+word.length;
    await toolbar.children.find(b=>b.title==='锁定').onclick();
    assert.equal(page.sections[1].locked,true);
    assert.equal(page.sections[1].text,word);
    assert.equal(h.ctx.output(),text+'\nend');
    await h.get('editor').children[2].children[0].children.find(b=>b.title==='已锁定').onclick();
    await h.get('editor').children[0].children.find(b=>b.title==='合并').onclick();
    assert.equal(h.ctx.output(),text+'\nend');
  }
});
test('layout keeps source pixels across different page dimensions',()=>{
  const p={...m.page(),width:2048,height:1024,boxes:[m.rect(.15,.2,.45,.4)]};
  const j=m.layout({},p),other=m.page();
  Object.assign(other,m.importLayout(JSON.parse(JSON.stringify(j)),other));
  assert.deepEqual(m.layout({},other).items[0].bbox,[-307,-717,102,205]);
  assert.deepEqual([other.width,other.height],[2048,1024]);
});
test('layout coordinates and text',()=>{
  const p=m.page();p.boxes=[{...m.rect(64/1024,160/1536,384/1024,640/1536),label:'text',text:'雨'}];
  const j=m.layout(m.series('a'),p);assert.deepEqual(j.items[0].bbox,[-608,-448,32,-64]);
  assert.equal(j.items[0].text,'雨');
  assert.equal(m.importLayout(j,p).boxes[0].x,64/1024);
});
test('previz absolute coordinates only converted once',()=>{
  const pg=m.page();
  Object.assign(pg,m.importLayout({moss_draft_skeleton:{width:1024,height:1536,items:[{bbox:[64,160,448,800]}]}},pg));
  assert.deepEqual(m.layout({},pg).items[0].bbox,[-608,-448,32,-64]);
});
test('locked and stale changes fail closed',()=>{
  const p=m.page(),x=p.sections[0],proposal={section:x.id,original:'',text:'a'};
  x.locked=true;assert.throws(()=>m.apply(p,proposal));x.locked=false;m.apply(p,proposal);
  assert.throws(()=>m.apply(p,proposal));assert.equal(x.text,'a');
});
test('translations excluded from positive',()=>{
  const p=m.page();p.sections=m.splitSections('【人】traveler\n【景】station');p.sections[0].translation='旅客';
  assert.equal(m.positive({style:'ink'},p),'ink\ntraveler\nstation');
});
test('duplicate page has independent ids',()=>{
  const p=m.page(),p2=m.duplicate(p);
  assert.notEqual(p.id,p2.id);assert.notEqual(p.sections[0].id,p2.sections[0].id);
});
test('Penna wardrobe and archive',()=>{
  const r=m.penna([{Name:'test',Clothing:'coat','Clothing-2':'jacket'},{kind:'prompt',text:'abc'}]);
  assert.equal(r.characters[0].clothes.length,2);assert.equal(r.projects[0].pages[0].sections[0].text,'abc');
});
test('Penna manga tree',()=>{
  const src={pages:[{root:{axis:'x',ratio:0.4,first:{panel:'a'},second:{panel:'b'}},panels:[{id:'a',action:'wave'}]}]};
  const pg=m.penna([{kind:'manga',text:JSON.stringify(src)}]).projects[0].pages[0];
  assert.equal(pg.panels[0].w,.4);assert.equal(pg.panels[0].text,'wave');
});
test('spatial captions are opt-in, repeatable and follow canvas order',()=>{
  const p=m.page(),s={style:'rain'};
  const back={...m.rect(.1,.1,.6,.8),text:'girl',label:'character'};
  const front={...m.rect(.1,.1,.15,.2),label:'text',dialogue:'雨'};
  p.boxes=[back,{...m.rect(),hidden:true},front,m.rect(1.1,0,.2,.3)];
  const plain=m.layout(s,p);
  assert.equal(plain.items.length,2);
  assert.equal(plain.items[0].caption,'girl');
  p.autoSpatial=true;
  const before=structuredClone(p),j=m.layout(s,p);
  assert.equal(j.summary.caption,'rain\nRegion 3 covers Region 1 (upper left)');
  assert.match(j.items[0].caption,/^girl\nRegion 1: center, 48% of frame, frame-filling full shot, 80% of frame height, upper left covered by Region 3$/);
  assert.match(j.items[1].caption,/covers Region 1/);
  assert.equal(j.items[1].text,'雨');
  assert.deepEqual(m.layout(s,p),j);
  assert.deepEqual(p,before);
  p.boxes=[front,back];
  assert.equal(m.layout(s,p).summary.caption,'rain\nRegion 2 covers Region 1 (entire area)');
});
test('shot thresholds, manual framing, cropping and approximate intersections',()=>{
  for(const [h,shot] of [[.29,'long shot'],[.30,'full shot'],[.69,'full shot'],[.70,'frame-filling full shot']]){
    const {regions}=m.spatialNotes([{...m.rect(.3,.1,.3,h),label:'character'}]);
    assert.ok(regions[0].notes.includes(shot));
  }
  const ellipse={...m.rect(.25,.4,.5,.6),shape:'ellipse',label:'character'};
  const p={...m.page(),autoSpatial:true,boxes:[m.rect(),ellipse]};
  const j=m.layout({},p);
  assert.match(j.items[1].caption,/medium or close shot, 60% of frame height, cropped at bottom edge/);
  assert.match(j.summary.caption,/overlaps Region 1 .*bounding boxes/);
  ellipse.shot='close-up';
  assert.doesNotMatch(m.layout({},p).items[1].caption,/medium or close shot/);
});
test('touches and small overlaps stay quiet, dense descriptions are bounded',()=>{
  for(const x of [.4,.38])assert.deepEqual(m.spatialNotes([m.rect(0,0,.4,.5),m.rect(x,0,.4,.5)]).summary,[]);
  const dense=m.spatialNotes(Array.from({length:250},()=>m.rect()));
  assert.equal(dense.limited,true);
  assert.equal(dense.summary.length,64);
});
test('tagging resizes large images as PNG and keeps the chat preview separate',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  let closed=0;
  const calls=[],img={width:5000,height:2500,close(){closed++;}};
  let white=0;
  const ctx={window:{addEventListener(){}},createImageBitmap:async()=>img,
    el:()=>({getContext:()=>({drawImage(){},fillRect(){white++;}}),toDataURL(type){
      calls.push([type,this.width,this.height]);
      return 'data:'+type+';base64,'+(this.width>1536?'a'.repeat(6000000):'ok');
    }})};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/library.js'),'utf8'),ctx);
  assert.equal(await ctx.tagImage({}),'data:image/png;base64,ok');
  assert.equal(white,0);
  assert.equal(await ctx.previewImage({}),'data:image/jpeg;base64,ok');
  assert.equal(white,1);
  assert.deepEqual(calls,[['image/png',2048,1024],['image/png',1536,768],['image/jpeg',1536,768]]);
  assert.equal(closed,2);
});
const replies=require('../plugins/creative_studio/static/replies.js');
async function skillHarness(){
  const fs=require('node:fs'),vm=require('node:vm');
  const h=await studioHarness({global_skills:[{id:'g',title:'指南',text:'global'}],skill_version:2});
  const {ctx,S}=h;
  for(const file of ['skills.js','assistant.js'])
    vm.runInContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/'+file),'utf8'),ctx);
  ctx.assistant=()=>{};ctx.CreativeReplies=replies;
  ctx.setTimeout=(fn,delay)=>{if(delay===320)fn();};
  S.doc.characters=[];S.doc.skills=[{id:'p',title:'指南',text:'A'.repeat(13176)}];
  S.model='local';S.config={models:[{id:S.model}],enabled:true};S.lookup=true;S.craft=false;
  ctx.BridgeSDK.api=async(path,opts)=>{
    const op=path.split('/').at(-1),p=JSON.parse(opts.body);
    if(op==='estimate')return {tokens:123,skills:55,cards:3};
    if(op==='start'){h.payloads.push(p);return {id:'task'};}
    if(op==='poll')return {status:'done',text:h.reply};
    throw Error('unexpected call '+op);
  };
  return h;
}
test('side chat keeps history, drafts, attachments and edits separate until explicit carry',async()=>{
  const h=await skillHarness(),{S,ctx}=h;
  S.s.chats.push({id:'main',messages:[{role:'user',content:'private'}]});
  S.attachment={name:'main',text:'private'};S.drafts.main='原稿';
  S.doc.skills.push({id:'a',title:'照明',mode:'auto',triggers:'夜景，sky',text:'lighting'},
    {id:'b',title:'停用',mode:'off',text:'off'});
  const original=JSON.stringify(S.doc);
  h.reply='<draft>[{"index":0,"text":"edit"}]</draft>';
  ctx.switchChat();await ctx.ask('chat','@指南 SKY @停用');
  const req=h.payloads[0];
  assert.deepEqual(req.skills,['project:p','project:a']);assert.deepEqual(req.history,[]);
  assert.equal(req.prompt,'@指南 SKY @停用');assert.ok(req.instruction.length<12000);
  assert.equal(req.lookup,false);assert.equal(req.include_memory,false);
  assert.equal(S.drafts.main,'原稿');assert.equal(S.sideChat.messages.length,2);
  ctx.switchChat(h.reply);
  assert.equal(S.drafts.main,'原稿\n'+h.reply);assert.equal(S.attachment.name,'main');
  assert.equal(JSON.stringify(S.doc),original);assert.equal(h.payloads.length,1);
});
test('skill draft uses only checked messages, previews before saving, and preserves unexpected output',async()=>{
  const h=await skillHarness(),{S,ctx,get}=h;
  S.fantasy=S.craft=true;S.attachment={name:'ignored',text:'private'};
  const messages=['ignored','private','selected'].map(content=>({content,role:'user'}));
  ctx.skillFromChat({messages});
  const [rows,buttons]=get('body').children;
  const toggle=rows.children[1].children[0].children[0];
  toggle.checked=false;await toggle.onchange();
  const draft={title:'名称',description:'适用',text:'正文'};
  h.reply=JSON.stringify({...draft,mode:'auto'});ctx.editSkill=item=>h.draft=JSON.parse(JSON.stringify(item));
  await buttons.children[1].onclick();
  const req=h.payloads[0];
  assert.equal(req.prompt,'我：selected');assert.deepEqual(req.history,[]);assert.deepEqual(req.skills,[]);
  assert.equal(req.include_memory,false);assert.equal(req.craft,false);assert.equal(req.lookup,false);
  assert.deepEqual(h.draft,draft);assert.equal(S.doc.skills.length,1);
  h.reply='plain text';await ctx.ask('skill','selected');assert.deepEqual(h.draft,{text:h.reply});
});
test('failed skill replacement preserves the original and allows retry or save as',async()=>{
  const {S,ctx,get}=await skillHarness();
  ctx.editSkill({title:'指南',text:'new'});
  const save=get('body').children.at(-1).children[0];
  await save.onclick();assert.equal(S.doc.skills[0].text.length,13176);assert.equal(save.disabled,false);
  ctx.BridgeSDK.api=async()=>({rev:S.rev+1});await save.onclick();
  assert.equal(S.doc.skills[0].id,'p');assert.equal(S.doc.skills[0].text,'new');
  ctx.confirm=()=>false;ctx.prompt=()=>'another';ctx.editSkill({title:'指南',text:'copy'});
  await get('body').children.at(-1).children[0].onclick();
  assert.equal(S.doc.skills.length,2);assert.equal(S.doc.skills[1].title,'another');
});
test('failed first send retains the main draft, its attachment and the temporary conversation',async()=>{
  const {S,ctx}=await skillHarness();
  S.lookup=false;S.drafts[S.s.id]='idea';S.attachment={name:'draft',text:'notes'};
  ctx.switchChat();S.sideChat.messages.push({role:'assistant',content:'carry'});ctx.switchChat('carry');
  const api=ctx.BridgeSDK.api;
  ctx.BridgeSDK.api=async(path,opts)=>{
    if(path.endsWith('/start'))throw Error('offline');
    return api(path,opts);
  };
  await ctx.ask('chat',S.drafts[S.s.id]);
  assert.equal(S.drafts[ctx.conversation().id],'idea\ncarry');assert.equal(S.attachment.name,'draft');
  ctx.switchChat();assert.equal(ctx.conversation().messages[0].content,'carry');
});
test('JSON draft parser respects quotes, escaped strings and markdown wrappers',()=>{
  const rows=[{index:0,text:'sky "}" [rain]'}];
  const raw='以下是改稿\n\x60\x60\x60json\n'+JSON.stringify(rows)+'\n\x60\x60\x60\n结束';
  assert.deepEqual(replies.json(raw),rows);
  assert.deepEqual(replies.json('<draft>'+raw+'</draft>'),rows);
  assert.deepEqual(replies.json('前言 [注] '+JSON.stringify(rows)+' 后记'),rows);
  for(const bad of ['plain','<draft>[1]', '[1,2'])assert.throws(()=>replies.json(bad));
});
test('section review filters locked and unselected changes',()=>{
  const base=[{id:'a',locked:true},{id:'b'},{id:'c'}];
  const raw=JSON.stringify({edits:base.map((x,index)=>({index,text:x.id}))});
  assert.deepEqual(replies.edits(raw,base,['a','c']),[{x:base[2],text:'c'}]);
  assert.throws(()=>replies.edits('[{"index":3,"text":"bad"}]',base));
});
test('last complete options only, bounded choices and groups',()=>{
  const parse=replies.options;
  assert.equal(parse('前言<options>海边'),null);
  assert.equal(parse('<options>a</options><options multi>b'),null);
  const items=Array.from({length:30},(_,i)=>'- 镜头'+i).join('\n');
  const single=parse('选一个<options>'+items+'</options>尾声');
  assert.equal(single.prose,'选一个尾声');
  assert.equal(single.groups[0].items.length,7);
  assert.equal(single.groups[0].items.at(-1),'让 AI 决定');
  assert.equal(parse('<options>1. 你定</options>').groups[0].items.length,1);
  assert.equal(parse('<options multi>'+items+'</options>').groups[0].items.length,12);
  assert.equal(parse('<options sections>fake</options>').mode,'sections');
  const form=parse('<options form>\n'+('# 光影\n'+items+'\n').repeat(10)+'</options>');
  assert.equal(form.groups.length,6);
  assert.equal(form.groups[0].items.length,5);
});
test('character aliases match whole English words and at most three cards',()=>{
  const actors=[{title:'Ann'},{title:'Emma',alias:'艾玛，Emilia'},{title:'星空'},{title:'旅人'},{title:'万物'}];
  assert.deepEqual(replies.actors(actors,'annual 艾玛 星空 旅人 万物'),actors.slice(1,4));
  assert.deepEqual(replies.actors(actors,'EMILIA'),[actors[1]]);
});

function previewHarness(){
  const fs=require('node:fs'),vm=require('node:vm'),buttons={},calls=[],added=[];
  const modal={open:false,close(){this.open=false;}};
  const ctx={S:{p:{sections:[]}},modal,window:{addEventListener(){}},
    BridgeSDK:{api:async(path,options)=>{
      calls.push([path,JSON.parse(options.body)]);
      if(path.endsWith('/sources'))return ctx.catalog||{pools:[{id:'local',label:'Local'}]};
      return ctx.reply();
    }},
    btn:(label,click)=>buttons[label]={click,isConnected:true},hint:()=>({setAttribute(){}}),
    area:()=>({}),row:()=>{},select:(opts,value,change)=>({value,change}),
    field:(value,title,change)=>({value,change}),
    dialog:(title,source,info,seed,actions,status,text)=>{
      modal.open=true;Object.assign(ctx,{source,seed,status,text});
    },addText:t=>added.push(t)};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/library.js'),'utf8'),ctx);
  return {ctx,buttons,calls,added};
}

test('preview is opt-in and appends only the confirmed draw',async()=>{
  const {ctx,buttons,calls,added}=previewHarness();
  await ctx.promptPreview();
  const draw=buttons['抽取预览'],insert=buttons['追加到本页'];
  assert.equal(calls.length,1);
  ctx.reply=()=>({text:'sky',source:'pool',seed:0});
  ctx.seed.value='0';
  await draw.click();
  assert.deepEqual(calls[1],['/api/prompt/v1/preview',{source:'pool',pool:'local',seed:0}]);
  assert.equal(ctx.text.value,'sky');
  assert.deepEqual(added,[]);
  ctx.source.value='wardrobe';ctx.source.change();
  assert.equal(insert.disabled,true);
  assert.equal(ctx.text.value,'');
  ctx.reply=()=>({text:'forest',source:'wardrobe',seed:0});
  await draw.click();
  assert.deepEqual(calls[2][1],{source:'wardrobe',seed:0});
  insert.click();insert.click();
  assert.deepEqual(added,['forest']);
});

test('preview rejects unsafe seeds, recovers on error and ignores late replies',async()=>{
  const {ctx,buttons,calls,added}=previewHarness();
  await ctx.promptPreview();
  const draw=buttons['抽取预览'],insert=buttons['追加到本页'];
  ctx.seed.value='9007199254740992';
  await draw.click();
  assert.equal(calls.length,1);
  ctx.seed.value='';
  ctx.reply=()=>{throw Error('offline');};
  await draw.click();
  assert.equal(ctx.status.textContent,'offline');
  assert.equal(draw.disabled,false);
  let finish;
  ctx.reply=()=>new Promise(resolve=>finish=resolve);
  const pending=draw.click();
  ctx.S.p={sections:[]};
  finish({text:'late'});
  await pending;
  assert.equal(insert.disabled,true);
  insert.click();
  assert.deepEqual(added,[]);
});

test('creative preview uses declared single-draw sources without an installed wardrobe',async()=>{
  const {ctx,buttons,calls,added}=previewHarness();
  ctx.catalog={pools:[],sources:[{id:'index',capabilities:{single:false}},
    {id:'native',label:'原生搭配',hint:'本机',capabilities:{single:true}}]};
  await ctx.promptPreview();
  assert.equal(ctx.source.value,'native');
  ctx.reply=()=>({source:'native',seed:1,text:'a traveler'});
  await buttons['抽取预览'].click();
  assert.deepEqual(calls[1][1],{source:'native'});
  buttons['追加到本页'].click();
  assert.deepEqual(added,['a traveler']);
});

test('effort saves are serialized across models and failed writes retain the last saved value',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  const calls=[],notices=[],S={config:{models:[{id:'a',effort:'default'},{id:'b',effort:'off'}]}};
  let finish;
  const ctx={S,notify:t=>notices.push(t),api:async(op,{tune,effort})=>{
    calls.push([op,tune,effort]);
    if(calls.length===1)await new Promise(resolve=>finish=resolve);
    if(effort==='low')throw Error('offline');
    return {models:S.config.models.map(m=>m.id===tune?{...m,effort}:m)};
  }};
  vm.runInNewContext(fs.readFileSync(require.resolve('../plugins/creative_studio/static/assistant.js'),'utf8'),ctx);
  ctx.saveEffort('a','high');await Promise.resolve();
  ctx.saveEffort('a','medium');ctx.saveEffort('b','xhigh');
  const last=ctx.saveEffort('a','default');finish();await last;
  assert.deepEqual(calls,[['configure','a','high'],['configure','b','xhigh'],['configure','a','default']]);
  await ctx.saveEffort('b','low');
  assert.deepEqual(S.config.models.map(m=>m.effort),['default','xhigh']);
  assert.match(notices[0],/未保存/);
});
