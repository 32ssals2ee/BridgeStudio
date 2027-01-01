(function(){
  const $=id=>document.getElementById(id);
  let dialog, list, query, category, status;
  async function request(path, options){ return api(path, options); }
  function ensure(){
    if(dialog) return;
    dialog=document.createElement('dialog'); dialog.className='asset-info'; dialog.id='prompt-fragments-dialog';
    const form=document.createElement('form'); form.method='dialog'; const title=document.createElement('h2'); title.textContent='提示词片段'; const close=document.createElement('button'); close.className='btn'; close.textContent='关闭'; form.append(title,close); dialog.append(form);
    const row=document.createElement('div'); row.className='row'; const select=document.createElement('select'); select.id='pf-category'; ['','光影','服装','表情','构图'].forEach(v=>{const o=document.createElement('option');o.value=v;o.textContent=v||'全部分类';select.append(o);}); const input=document.createElement('input'); input.id='pf-query'; input.type='search'; input.placeholder='搜索片段'; const refresh=document.createElement('button'); refresh.type='button'; refresh.className='btn'; refresh.id='pf-refresh'; refresh.textContent='检索'; row.append(select,input,refresh); dialog.append(row);
    const saveRow=document.createElement('div'); saveRow.className='row'; const saveSelect=document.createElement('select'); saveSelect.id='pf-save-category'; ['光影','服装','表情','构图'].forEach(v=>{const o=document.createElement('option');o.textContent=v;saveSelect.append(o);}); const saveText=document.createElement('textarea'); saveText.id='pf-save-text'; saveText.rows=2; saveText.maxLength=4096; saveText.placeholder='保存当前片段'; const saveButton=document.createElement('button'); saveButton.type='button'; saveButton.className='btn primary'; saveButton.id='pf-save'; saveButton.textContent='保存片段'; saveRow.append(saveSelect,saveText,saveButton); dialog.append(saveRow);
    const result=document.createElement('div'); result.id='pf-list'; const message=document.createElement('div'); message.id='pf-status'; message.setAttribute('role','status'); dialog.append(result,message);
    document.body.append(dialog); list=$('pf-list'); query=$('pf-query'); category=$('pf-category'); status=$('pf-status');
    $('pf-refresh').onclick=load; $('pf-save').onclick=save; query.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();load();}};
  }
  async function load(){
    status.textContent='加载中…';
    try{ const d=await request('/api/intake/prompts/fragments?q='+encodeURIComponent(query.value)+'&category='+encodeURIComponent(category.value)); list.replaceChildren(...d.items.map(item=>{const row=document.createElement('div'); row.className='row'; const text=document.createElement('pre'); text.textContent=item.text; const b=document.createElement('button'); b.className='btn'; b.type='button'; b.textContent='插入'; b.onclick=()=>window.PromptFragments?.insert(item.text); row.append(text,b); return row;})); status.textContent='已显示 '+d.items.length+' / '+d.total; }catch(e){status.textContent=e.message||'加载失败';}
  }
  async function save(){ const text=$('pf-save-text').value; if(!text.trim()) return; try{ const d=await request('/api/intake/prompts/fragments/save',{method:'POST',body:{category:$('pf-save-category').value,text}}); $('pf-save-text').value=''; status.textContent=d.created?'已保存':'已有相同片段'; load(); }catch(e){status.textContent=e.message||'保存失败';} }
  window.PromptFragments={open(){ensure(); dialog.showModal(); load();},insert:text=>{
    if(window.PromptFragmentEditor?.insert) return window.PromptFragmentEditor.insert(text);
    window.parent?.postMessage({type:'mimi.prompt-fragment',version:1,text},window.location.origin);
  }};
  document.addEventListener('DOMContentLoaded',()=>{ $('prompt-fragments')?.addEventListener('click',()=>window.PromptFragments.open()); });
})();
