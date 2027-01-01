// source extracts executed verbatim in an isolated VM with in-memory synthetic controls only
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const read=(file,a,b)=>fs.readFileSync(path.join(process.env.BRIDGE_QA_ROOT,'web/static/'+file+'.js'),'utf8').split(/\r?\n/).slice(a-1,b).join('\n');
const logs=[];const controls={};const $=k=>controls[k]??={value:'',dataset:{},children:[],replaceChildren(){}};
const mode={dataset:{k:'run_mode'},value:'dual'},seed={type:'text',dataset:{k:'moss_seed',seed:'',vdefault:'795073221152557'},value:'795073221152557',closest:()=>null};
const wrapper={dataset:{fkey:'moss_seed'},querySelector:()=>seed};
const fields=[{key:'run_mode'},{key:'moss_seed',type:'seed',variants:['dual','moss'],variant_defaults:{dual:795073221152557,moss:204783239721160}},{key:'positive',type:'textarea'}];
const state={detail:{id:'test',prompt_slot:'positive',fields,variant_field:'run_mode'},wf:'test'};
const doc={hidden:false,querySelectorAll:sel=>({'#params [data-k]':[mode,seed],'#params [data-fkey]':[wrapper],'[data-seed]':[seed]})[sel]||[]};
const ctx=vm.createContext({state,$,window:{},document:doc,visibleLoraFields:()=>[],refreshImageSlots(){},toast:x=>logs.push(x),confirm:()=>true,clearTimeout(){},setTimeout(){},jobPerformance:{visible:()=>true,snapshot:()=>({mode:'balanced'})},batchJobs:{refresh(){},signal(){}},studio:async k=>k==='queue'?{pending:[],running:[]}:{items:[]},renderTasks(){},jobButtons(){},api:async()=>({enabled:true,items:[],unfinished:1}),post:async()=>({failed:[{prompt_id:'demo',message:'mock rejection'}],reran:[],skipped:0})});
const run=x=>vm.runInContext(x,ctx);
run([read('workflow',112,124),read('workflow',411,514),read('desk',5,11),read('presets-lora',299,385),read('jobs',1097,1131),read('jobs',1139,1285),'let queueVersion=0,queueActive=true,queueTimer;'].join('\n'));
(async()=>{
 await run('refreshMemory();');await run('rerunMemory()');assert.match(logs.at(-1),/失败 1 条/);assert.equal($('#memoryNotice').hidden,true);assert.equal($('#memoryNotice').textContent,'');console.log('partial failure after awaited refresh:',logs.at(-1),$('#memoryNotice'));
 const req=[];ctx.api=(p,opts)=>p==='/api/presets'?new Promise(resolve=>req.push(resolve)):Promise.resolve(state.detail);
 $('#promptPresetSel').value='A';const a=run("applyPreset('prompt')");$('#promptPresetSel').value='B';const b=run("applyPreset('prompt')");req[1]({preset:{positive:'B'}});await b;req[0]({preset:{positive:'A'}});await a;
 assert.equal($('#positive').value,'A');console.log('A then B, resolve B then A:',{selected:$('#promptPresetSel').value,field:$('#positive').value,submittedParam:run('collectParams(true)').positive});
 const c=run("applyPreset('prompt')");req[2]({preset:{positive:'test',params:{run_mode:'moss',moss_seed:'795073221152557'}}});await c;
 const got=run('collectParams(true)');console.log('explicit preset seed equals previous variant default',{expected:'795073221152557',actual:got.moss_seed});assert.equal(got.moss_seed,'204783239721160');
})().catch(e=>{console.error(e);process.exitCode=1});
