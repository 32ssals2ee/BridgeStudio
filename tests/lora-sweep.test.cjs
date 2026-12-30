const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const test=require('node:test');
const vm=require('node:vm');

class Element {
  constructor(){this.hidden=false;this.value='';this.children=[];this.options=[];this.classList={toggle(){}};}
  append(...items){this.children.push(...items);}
  add(opt){this.options.push(opt);if(!this.value)this.value=opt.value;}
  replaceChildren(){this.value='';this.children=[];this.options=[];}
  showModal(){this.open=true;}
  close(){this.open=false;this.onclose();}
  scrollIntoView(){}
}
function setup(){
  const els=new Map(), sent=[], jobs=[], draws=[], labels=[], applied=[];
  function ui(id){
    if(!els.has(id))els.set(id,new Element());
    return els.get(id);
  }
  const state={wf:'test',detail:{prompt_slot:'positive',fields:[{key:'positive',type:'textarea'},{key:'negative',type:'textarea'}]},loraActiveKey:'stack',loraTarget:'slot',loraStack:[
    {name:'first.safetensors',strength:.7,clipStrength:.2,active:false},
    {name:'ink.safetensors',strength:.5,clipStrength:0,active:true}]};
  const document={addEventListener(){},getElementById:id=>ui(id.slice(5)),createElement:tag=>{
    const el=new Element();if(tag==='img'){el.naturalWidth=600;el.naturalHeight=400;}return el;
  }};
  const ctx={state,document,selection:1,URL,URLSearchParams,confirm:()=>true,location:{origin:'https://example.invalid'},window:{MediaShelf:{
    compareImages:rows=>applied.push(rows)}},$:()=>({value:'desk'}),Option:class{constructor(_,value){this.value=value;}},
    visibleLoraFields:()=>[{key:'stack'}],loraTarget:()=>'slot',currentVariant:()=>'dual',fieldVisibleInVariant:()=>true,
    checkedLoraStack:items=>structuredClone(items),collectParams:()=>({positive:'sky',seed:'18446744073709551615'}),
    draft:()=>({stack:state.loraStack}),saveUndo:()=>applied.push('undo'),renderLoraEditor:()=>applied.push('render'),keepDraft:()=>applied.push('draft'),
    clearTimeout(){},setTimeout(){},toast(){},updateSubmit(){},switchPage(){},setEmptyNegative:key=>state.emptyNegative=key,
    api:async(path,opts)=>{
      if(path.startsWith('/api/job?')){
        jobs.push(path);
        return {status:'done',outputs:[{kind:'image',url:'/api/image?path='+jobs.length+'.png'}]};
      }
      assert.equal(path,'/api/studio/sweep');
      const body=JSON.parse(opts.body);sent.push(body);
      if(body.action==='preview'){
        const {axes,params}=body.plan;
        const axis=axes[0], stack=params[axis.key];
        const cells=axis.values.map((v,i)=>{
          const value=stack?.map?stack.map((r,n)=>n===axis.index?{...r,strength:v}:r):v;
          return {hash:String(i).repeat(64),changes:{[axis.key]:value}};
        });
        return {ticket:'proof',workflow:'test',instance:'desk',cells,
          axes:axes.map(a=>({...a,original:.5,originalClip:0,node:'3',name:stack?.[a.index]?.name})),
          seeds:[{node:'n',value:params.seed}],images:[]};
      }
      return {state:'queued',rows:[{weight:0,prompt_id:'zero',status:'queued'},{weight:.6,prompt_id:'six',status:'queued'}]};
    }};
  ui('Canvas').getContext=()=>({fillRect(){},drawImage(...args){draws.push(args);},fillText(...args){labels.push(args);}});
  ctx.mappedPrompts=vm.runInNewContext(readFileSync(join(__dirname,'../web/static/workflow.js'),'utf8')+'\nmappedPrompts',{state,document});
  for(const file of ['agent-bindings.js','lora-sweep.js'])vm.runInNewContext(readFileSync(join(__dirname,'../web/static/'+file),'utf8'),ctx);
  ui('Open').onclick();ui('Weights').value='.6，0';
  return {ui,state,ctx,sent,jobs,draws,labels,applied};
}

test('gallery experiments keep source seed and exact LoRA path without changing draft',async()=>{
  const {ui,sent,state,ctx}=setup();
  ui('Dialog').close();
  const send=ctx.api, source={scope:'out',relative:'image.png',version:'v1'};
  const name='folder/ink.safetensors';
  const original={seed:'18446744073709551615',positive:'picture',stack:[{name,strength:.3,clipStrength:0}]};
  ctx.api=async(path,opts)=>{
    if(path!=='/api/gallery/reroll/prepare')return send(path,opts);
    assert.deepEqual(JSON.parse(opts.body),{source,workflow:'test'});
    return {mode:'exact',fields:[{key:'stack',type:'lora_stack'},{key:'seed',type:'seed'}],
      original,params:{...original,seed:'99'},unmapped:{},defaults:[],warnings:[]};
  };
  const open=target=>ctx.window.LoRASweep.fromGallery({...source,target},()=>true);
  await assert.rejects(open('other/ink.safetensors'),/同名/);
  await assert.rejects(ctx.window.LoRASweep.fromGallery({...source,members:['other/ink.safetensors']},()=>true),/同名/);
  await open(name);
  await ui('Preview').onclick();
  assert.deepEqual(sent[0].plan.params,{...original,stack:[{...original.stack[0],active:true}]});
  assert.equal(sent[0].plan.axes[0].kind,'scan');
  await ui('Submit').onclick();
  assert.equal(ui('Rows').children.length,3);
  assert.equal(state.loraStack[1].strength,.5);
});

test('archive review sends checked labels only after explicit AI confirmation',async()=>{
  const {ui,ctx}=setup();
  ui('Dialog').close();
  const calls=[];
  ctx.setTimeout=fn=>fn();
  ctx.api=async(path,options)=>{
    if(path.startsWith('/api/job?'))return {status:'done',outputs:[]};
    calls.push([path,JSON.parse(options.body)]);
    if(path.endsWith('/settings'))return {models:[{agent:'codex',model:'local',id:'example'}]};
    if(path.endsWith('/start'))return {id:'one'};
    return {status:'done',text:'归纳结果'};
  };
  const record={job:'record-id',scene:'private-scene',label:'test',summary:'previous',effects:['柔和']};
  ctx.window.LoRASweep.review([{record,revision:1}],'desk');
  await ui('AI').onclick();
  assert.deepEqual(calls,[['/api/creative_studio/settings',{models_only:true}]]);
  ui('Model').value='example';
  await ui('Send').onclick();
  assert.equal(calls[1][1].prompt,'样本 1 · 柔和');
  assert.equal(calls[1][1].craft,false);
  assert.doesNotMatch(JSON.stringify(calls),/private-scene|record-id|previous/);
  assert.equal(record.summary,'归纳结果');
});

test('replay restores absent fields, dirty stacks, triggers and components as a unit with undo',async()=>{
  const {ctx,state,ui}=setup();
  ui('Dialog').close();
  const fields={};
  ctx.$=id=>fields[id]??={value:'',style:{},dataset:{},querySelectorAll:()=>[]};
  ctx.$('#instanceSel').value='desk';
  const steps={value:'50',type:'number',dataset:{k:'steps'}};
  ctx.document.querySelectorAll=s=>s==='#params [data-k]'?[steps]:[];
  ctx.window.addEventListener=()=>{};
  ctx.structuredClone=structuredClone;ctx.esc=String;
  for(const f of ['workflow','desk'])vm.runInNewContext(readFileSync(join(__dirname,'../web/static/'+f+'.js'),'utf8'),ctx);
  ctx.switchPage=()=>{};
  ctx.renderParams=()=>{ctx.$('#negative').value='';ctx.setEmptyNegative();steps.value='15';};
  state.detail.fields.push({key:'stack',type:'loras',input:'loras',node:'3'},{key:'steps',type:'int'});
  ctx.renderLoraMini(state.detail);
  ctx.$('#positive').value='Y';ctx.$('#negative').value='DIFFERENT';
  state.loraStack=[{name:'old.pt',strength:.5,clipStrength:.5,active:true,trigger:{enabled:true,words:['old'],disabled:[]}}];
  state.loraDirty=state.autoTriggers=true;
  state.componentChanges={studio_component_1:'other.pt'};
  const before=structuredClone(ctx.draft());
  const send=ctx.api;
  ctx.api=async(path,opts)=>{
    const result=await send(path,opts);
    if(result.cells&&JSON.parse(opts.body).plan.params.__studio_words)result.mergedPrompt='X, ink';
    return result;
  };
  const replay=async(params)=>{
    const plan={workflow:'test',params,axes:[{key:'steps',kind:'steps',values:[12,24]}]};
    const experiment={plan,hashes:['0'.repeat(64),'1'.repeat(64)]};
    ctx.window.LoRASweep.review([{record:{job:'previous',workflow:'test',label:'archive',effects:[],experiment}}],'desk');
    await new Promise(setImmediate);
    ui('Rows').children[0].children.find(b=>b.textContent?.startsWith('复现')).onclick();
    await new Promise(setImmediate);
    await ui('Submit').onclick();await ui('Refresh').onclick();
    ui('Rows').children[1].children.at(-1).onclick();
  };
  await replay({positive:'X'});
  assert.deepEqual(structuredClone(ctx.collectParams(true)),{positive:'X',steps:24});
  assert.equal(state.autoTriggers,false);assert.equal(state.loraStack.length,0);
  assert.deepEqual(structuredClone(state.componentChanges),{});
  ctx.$('#undoDraft').onclick();
  assert.deepEqual(structuredClone(ctx.draft()),before);
  await replay({positive:'X',negative:'',__studio_words:['ink']});
  assert.deepEqual(structuredClone(ctx.collectParams(true)),{positive:'X, ink',negative:'',steps:24});
  ctx.$('#undoDraft').onclick();
  assert.deepEqual(structuredClone(ctx.draft()),before);
  await replay({positive:'X',missing:42});
  assert.match(ui('Status').textContent,/无法回填/);
  assert.deepEqual(structuredClone(ctx.draft()),before);
});

test('center explicit blanks replace old desk prompts in preview and backfill, omitted values use desk',async()=>{
  const {ctx,ui,state,sent}=setup();
  const fields={positive:{value:'LEGACY'},negative:{value:'LEGACY'},bad:{value:'LEGACY'}};
  ctx.$=id=>fields[id.slice(1)]||{value:'desk'};
  ctx.fieldFor=key=>fields[key];
  ctx.setField=(field,value)=>field.value=value;
  ctx.collectParams=()=>({positive:fields.positive.value,negative:fields.negative.value});
  await ui('Preview').onclick();
  assert.equal(sent[0].plan.params.negative,'LEGACY');
  const open=async opts=>{
    if(ui('Dialog').open)ui('Dialog').close();
    await ctx.window.LoRASweep.open({workflow:'test',...opts});
    await ui('Preview').onclick();
  };
  await open({positive:'',negative:''});
  assert.equal(sent.length,1);assert.match(ui('Status').textContent,/请先填写/);
  await open({axis:'prompt',values:['first','second'],positive:'',negative:''});
  assert.deepEqual(sent.at(-1).plan.params,{positive:'',negative:''});
  await open({positive:'CENTER',negative:''});
  assert.equal(sent.at(-1).plan.params.negative,'');
  assert.equal(fields.negative.value,'LEGACY');
  await ui('Submit').onclick();await ui('Refresh').onclick();
  ui('Rows').children[0].children.at(-1).onclick();
  assert.deepEqual([fields.positive.value,fields.negative.value],['CENTER','']);
  assert.equal(state.emptyNegative,'negative');
  state.detail.fields.pop();fields.negative.hidden=true;
  ctx.collectParams=()=>({positive:'desk'});
  await open({positive:'no mapping',negative:''});
  assert.equal(Object.hasOwn(sent.at(-1).plan.params,'negative'),false);
  await open({positive:'no mapping',negative:'unexpected'});
  assert.match(ui('Status').textContent,/反向提示词槽位/);
  state.detail.fields.push({key:'bad',type:'text'});
  state.detail.negative_slot='bad';
  await open({positive:'custom',negativeSlot:'bad',negative:''});
  assert.equal(sent.at(-1).plan.params.bad,'');
});

test('center presets choose a stage explicitly and preserve two axes and custom negative slot',async()=>{
  const {ctx,state,ui,sent}=setup();
  ui('Dialog').close();
  ctx.fieldVisibleInVariant=()=>true;
  state.detail.negative_slot='bad';
  state.detail.fields=[{key:'positive',type:'textarea'},{key:'steps_1',input:'steps',node:'a'},{key:'steps_2',input:'steps',node:'b'},
    {key:'bad',node:'c',type:'textarea',input:'text'}];
  await ctx.window.LoRASweep.open({workflow:'test',axis:'steps',values:[14,18],positive:'dawn',
    negativeSlot:'bad',negative:'none',params:{stack:[{name:'first.pt',strength:.2,clipStrength:0}]}});
  ui('ModeY').value='negative';await ui('ModeY').onchange();ui('WeightsY').value='blur\nnoise';
  await ui('Preview').onclick();
  assert.equal(sent.length,0);assert.match(ui('Status').textContent,/槽位/);
  ui('Entry').value='1';ui('Entry').onchange();
  await ui('Preview').onclick();
  assert.deepEqual(sent[0].plan.axes,[{key:'steps_2',kind:'steps',values:[14,18]},
    {key:'bad',kind:'negative',values:['blur','noise']}]);
  assert.deepEqual(sent[0].plan.params,{positive:'dawn',bad:'none',
    stack:[{name:'first.pt',strength:.2,clipStrength:0,active:true}]});
  assert.equal(state.loraStack[1].strength,.5);
});

test('numeric AI design requires confirmation and cannot replace another edit or submit',async()=>{
  const {ui,ctx,sent}=setup();
  const posts=[];let response='[0.2,0.4]';
  ctx.setTimeout=fn=>fn();
  ctx.api=async(path,options)=>{
    const data=JSON.parse(options.body);posts.push(data);
    if(path.endsWith('/settings'))return {models:[{agent:'codex',model:'local',id:'agent'}]};
    if(path.endsWith('/start'))return {id:'one'};
    return {status:'done',text:response};
  };
  await ui('Design').onclick();ui('Model').value='agent';
  ctx.confirm=()=>false;
  await ui('Send').onclick();assert.equal(posts.length,1);
  ctx.confirm=()=>true;
  await ui('Send').onclick();assert.equal(ui('Weights').value,'0.2, 0.4');
  assert.equal(posts[1].include_memory,false);
  response='{"workflow":"other"}';
  await ui('Design').onclick();ui('Model').value='agent';await ui('Send').onclick();
  assert.match(ui('Status').textContent,/范围/);
  response='[0.3,0.6]';
  const pending=ui('Send').onclick();ui('Weights').value='0,1';ui('Weights').oninput();
  await pending;assert.equal(ui('Weights').value,'0,1');
  assert.equal(posts.at(-1).stop,true);
  assert.equal(sent.length,0);
});

test('preview preserves independent seeds, zero clip and original stack index',async()=>{
  const {ui,sent,state}=setup();
  await ui('Preview').onclick();
  assert.equal(sent.length,1);assert.equal(sent[0].action,'preview');
  assert.deepEqual(sent[0].plan.axes[0].values,[0,.6]);
  assert.equal(sent[0].plan.axes[0].index,1);assert.equal(state.loraStack[1].strength,.5);
  assert.match(ui('Summary').textContent,/18446744073709551615/);
  assert.match(ui('Summary').textContent,/CLIP 0/);
  await Promise.all([ui('Submit').onclick(),ui('Submit').onclick()]);
  assert.equal(sent.length,2);assert.equal(sent[1].confirm,true);
  assert.equal(sent[1].ticket,'proof');assert.equal(state.sending,false);
});

test('invalid, duplicate, stale and edited previews never submit',async()=>{
  const {ui,sent,ctx}=setup();
  for(const value of ['1,1','0','bad, 0','0,1,2,3,4,5,6,7,8']){
    ui('Weights').value=value;await ui('Preview').onclick();
  }
  assert.equal(sent.length,0);
  ui('Weights').value='0, 0.8';await ui('Preview').onclick();
  ui('Weights').oninput();await ui('Submit').onclick();
  await ui('Preview').onclick();ctx.selection++;await ui('Submit').onclick();
  assert.deepEqual(sent.map(x=>x.action),['preview','preview']);
});

test('timeout queries the receipt without submitting the same plan again',async()=>{
  const {ui,ctx,sent}=setup();
  await ui('Preview').onclick();
  const send=ctx.api;
  ctx.api=async(path,opts)=>{
    const result=await send(path,opts);
    if(JSON.parse(opts.body).action==='submit')throw Error('timeout');
    return {state:'stopped',message:'待核对',rows:[{weight:0,status:'unknown'},{weight:.6,status:'pending'}]};
  };
  await ui('Submit').onclick();await ui('Refresh').onclick();
  assert.deepEqual(sent.map(x=>x.action),['preview','submit','status']);
  assert.match(ui('Status').textContent,/待核对/);
  assert.equal(ui('Rows').children.length,2);
});

test('compare and render labeled PNG preview, then fill only model strength with undo',async()=>{
  const {ui,state,draws,labels,applied,jobs}=setup();
  await ui('Preview').onclick();await ui('Submit').onclick();await ui('Refresh').onclick();
  assert.equal(jobs.length,2);
  for(const card of ui('Rows').children){
    const check=card.children[0].children[0];check.checked=true;check.onchange();
  }
  assert.equal(ui('Compare').disabled,false);ui('Compare').onclick();
  assert.equal(applied.shift()[0].url,'/api/image?path=1.png');
  ui('Sheet').onclick();assert.equal(draws.length,2);
  assert.deepEqual(draws.map(draw=>draw.slice(1).map(Math.round)),[[12,141,776,517],[812,141,776,517]]);
  assert.deepEqual(labels,[['模型权重  0',400,836,776],['模型权重  0.6',1200,836,776]]);
  ui('Rows').children[0].children.at(-1).onclick();
  assert.equal(state.loraStack[1].strength,0);assert.equal(state.loraStack[1].clipStrength,0);
  assert.equal(state.loraStack[0].strength,.7);assert.deepEqual(applied,['undo','render','draft']);
});

test('four archived samples render the second row below the label strip',async()=>{
  const {ui,ctx,draws,labels}=setup();
  ui('Dialog').close();
  const rows=['A','B','C','D'].map(label=>({record:{label,job:label,effects:[]},revision:1}));
  ctx.window.LoRASweep.review(rows,'desk');
  await new Promise(setImmediate);
  for(const card of ui('Rows').children){
    const check=card.children[0].children[0];check.checked=true;check.onchange();
  }
  ui('Sheet').onclick();
  assert.equal(ui('Canvas').height,1732);
  assert.deepEqual(draws.map(row=>Math.round(row[2])),[141,141,1007,1007]);
  assert.deepEqual(labels.map(row=>row[2]),[836,836,1702,1702]);
});

test('a changed draft blocks backfill from a previous receipt',async()=>{
  const {ui,state,applied}=setup();
  await ui('Preview').onclick();await ui('Submit').onclick();await ui('Refresh').onclick();
  state.loraStack[1].clipStrength=.9;
  ui('Rows').children[0].children.at(-1).onclick();
  assert.deepEqual(applied,[]);assert.match(ui('Status').textContent,/手动填写/);
});

test('brief missing jobs recover automatically, repeated misses pause until manual refresh',async()=>{
  const {ui,ctx,sent}=setup();
  let timer=null, checks=0;
  ctx.setTimeout=fn=>{timer=fn;};
  ctx.clearTimeout=()=>{timer=null;};
  await ui('Preview').onclick();await ui('Submit').onclick();
  const query=ctx.api;
  ctx.api=async path=>{
    if(path.endsWith('zero')&&++checks<=10)return {status:'unknown'};
    if(path.endsWith('six')&&checks===1)throw Error('temporary');
    return query(path);
  };
  await timer();
  assert.match(ui('Rows').children[1].children[1].textContent,/待核对/);
  await timer();
  assert.match(ui('Rows').children[1].children[1].textContent,/已完成/);
  for(let i=2;i<10;i++)await timer();
  assert.equal(timer,null);
  await ui('Refresh').onclick();
  assert.match(ui('Rows').children[0].children[1].textContent,/已完成/);
  assert.deepEqual(sent.map(x=>x.action),['preview','submit']);
});

test('sweep validates missing model options before preview or confirmation',async()=>{
  const {ui,ctx,sent}=setup();
  const collect=ctx.collectParams;
  ctx.collectParams=validate=>{if(validate)throw Error('主模型不可用');return collect();};
  await ui('Preview').onclick();
  assert.equal(sent.length,0);
  assert.match(ui('Status').textContent,/主模型不可用/);
  ctx.collectParams=collect;
  await ui('Preview').onclick();
  ctx.collectParams=validate=>{if(validate)throw Error('主模型不可用');return collect();};
  await ui('Submit').onclick();
  assert.deepEqual(sent.map(x=>x.action),['preview']);
});

test('sweep displays images for the success terminal state',async()=>{
  const {ui,ctx}=setup();
  await ui('Preview').onclick();await ui('Submit').onclick();
  ctx.api=async()=>({status:'success',outputs:[{kind:'image',url:'/api/image?path=ok.png'}]});
  await ui('Refresh').onclick();
  const row=ui('Rows').children[0];
  assert.match(row.children[1].textContent,/已完成/);
  assert.equal(row.children[2].src,'/api/image?path=ok.png');
});
