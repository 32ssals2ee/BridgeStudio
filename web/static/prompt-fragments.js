(function(){
  let active=null, ticket=0;
  function fields(){return [...document.querySelectorAll('#positive,#negative,#promptParts textarea[data-k]')];}
  function remember(el){if(!el || el.disabled || el.hidden || !el.isConnected) return; active={el,workflow:window.state?.wf,detail:window.state?.detail,selection:window.getSelection?.()?.toString(),start:el.selectionStart,end:el.selectionEnd,value:el.value,turn:++ticket};}
  function insert(text){ const a=active; if(!a || !a.el.isConnected || a.el.disabled || a.el.hidden || a.workflow!==window.state?.wf || a.detail!==window.state?.detail || a.value!==a.el.value) return window.toast?.('编辑目标已变化，请重新选择输入框'); const at=Math.max(0,Math.min(a.end ?? a.start ?? a.el.value.length,a.el.value.length)); saveUndo(); a.el.setRangeText(text,at,at,'end'); a.el.dispatchEvent(new Event('input',{bubbles:true})); a.el.focus(); active=null; }
  document.addEventListener('focusin',e=>{if(fields().includes(e.target)) remember(e.target);});
  window.PromptFragmentEditor={insert};
  window.addEventListener('message',e=>{
    if(e.origin!==window.location.origin || e.data?.type!=='mimi.prompt-fragment' || e.data.version!==1 || typeof e.data.text!=='string') return;
    insert(e.data.text);
  });
  document.addEventListener('DOMContentLoaded',()=>document.getElementById('promptFragmentOpen')?.addEventListener('click',()=>{ fields().find(el=>document.activeElement===el)?.focus(); window.PromptFragments?.open(); }));
})();
