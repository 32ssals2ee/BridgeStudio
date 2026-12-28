'use strict';
const CreativeReplies=(()=>{
  const optionTag=/<options(?:\s+(multi|sections|form))?\s*>/gi;
  const trim=s=>s.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/,'').trim().slice(0,200);
  function options(raw){
    const start=[...raw.matchAll(optionTag)].at(-1);
    if(!start)return null;
    const body=raw.slice(start.index+start[0].length),end=body.search(/<\/options\s*>/i);
    if(end<0)return null;
    const prose=(raw.slice(0,start.index)+body.slice(end).replace(/^<\/options\s*>/i,'')).trim();
    const mode=(start[1]||'single').toLowerCase();
    if(mode==='sections')return {mode,prose,groups:[]};
    const form=mode==='form',max=form?4:mode==='multi'?12:6;
    const groups=[];
    let group=null;
    for(const line of body.slice(0,end).split('\n')){
      if(/^\s*#/.test(line)){
        if(form)group=null;
        if(!group){
          if(groups.length===6)break;
          group={title:trim(line.replace(/^\s*#+/,'')),items:[]};
          groups.push(group);
        }
        continue;
      }
      const value=trim(line);
      if(!value)continue;
      if(!group){group={title:'',items:[]};groups.push(group);}
      if(group.items.length<max&&!group.items.includes(value))group.items.push(value);
    }
    const used=groups.filter(g=>g.items.length);
    if(!used.length)return null;
    if(mode!=='multi')for(const g of used){
      if(!g.items.some(x=>/^(?:让\s*)?(?:AI|你|自己)\s*(?:决定|定)$/i.test(x)))g.items.push('让 AI 决定');
    }
    return {mode,prose,groups:used};
  }
  function draft(raw){
    const match=raw.match(/<draft\s*>([\s\S]*?)<\/draft\s*>/i);
    if(!match&&/<draft\s*>/i.test(raw))throw Error('草稿未完整返回，已保留原文');
    return (match?match[1]:raw).trim();
  }
  function json(raw){
    const text=draft(raw);
    const fence=text.match(/\x60{3}(?:json)?\s*([\s\S]*?)\x60{3}/i);
    const s=fence?fence[1]:text;
    let start=-1,quoted=false,escape=false,depth=0;
    for(let i=0;i<s.length;i++){
      const c=s[i];
      if(quoted){
        if(escape)escape=false;
        else if(c==='\\')escape=true;
        else if(c==='"')quoted=false;
      }else if(c==='['||c==='{'){
        if(!depth)start=i;
        depth++;
      }else if(depth&&c==='"')quoted=true;
      else if(depth&&(c===']'||c==='}')&&!--depth){
        try{return JSON.parse(s.slice(start,i+1));}catch{/* skip a non-JSON heading */}
      }
    }
    throw Error('无法解析建议，已保留对话原文');
  }
  function edits(raw,base,selected){
    const data=json(raw);
    const rows=Array.isArray(data)?data:data?.edits??[data];
    if(!Array.isArray(rows)||!rows.length||rows.length>base.length)throw Error('建议数量无效，已保留原文');
    return rows.map(item=>{
      const x=base[item?.index];
      if(!Number.isInteger(item?.index)||!x||typeof item.text!=='string')throw Error('段落编号或内容无效，已保留原文');
      if(x.locked||(selected&&!selected.includes(x.id)))return null;
      return {x,text:item.text};
    }).filter(Boolean);
  }
  function actors(list,context){
    const lower=context.toLowerCase(),result=[];
    for(const actor of list){
      const names=[actor.title,...(actor.alias||'').split(/[,，、;；|\n]/)];
      if(names.some(raw=>{
        const name=raw.trim().toLowerCase();
        if(!name||name.length>256)return false;
        if(lower.includes('@'+name))return true;
        if(!/^[a-z0-9_ -]+$/.test(name))return name.length>=2&&lower.includes(name);
        if(name.length<3)return false;
        let start=0;
        while((start=lower.indexOf(name,start))>=0){
          if(!/[a-z0-9_]/.test(lower[start-1]||'')&&!/[a-z0-9_]/.test(lower[start+name.length]||''))return true;
          start++;
        }
        return false;
      }))result.push(actor);
      if(result.length===3)break;
    }
    return result;
  }
  return {options,draft,json,edits,actors};
})();
if(typeof module!=='undefined')module.exports=CreativeReplies;
