// The picker lives in this document. No cached plugin frame can write to a draft.
(() => {
  const opener = document.getElementById('promptFragmentOpen');
  const fields = '#positive, #negative, #promptParts textarea[data-k]';
  const instance = () => document.getElementById('instanceSel')?.value;
  let target;

  function writable(el) {
    return el.isConnected && el.matches(fields) && !el.disabled && !el.readOnly && !el.closest('[hidden]') &&
      el.checkVisibility?.({visibilityProperty:true}) !== false;
  }

  function remember({target:el}) {
    if (!el.matches?.(fields)) return;
    target = null;
    if (!state.wf || !state.detail || state.loading) return;
    target = {el, value:el.value, workflow:state.wf, detail:state.detail,
      revision:selection, instance:instance(), variant:currentVariant(state.detail)};
  }

  function current(edit) {
    return edit && edit === target && !state.loading && edit.workflow === state.wf &&
      edit.detail === state.detail && edit.revision === selection && edit.instance === instance() &&
      edit.variant === currentVariant(state.detail) && edit.value === edit.el.value && writable(edit.el);
  }

  document.addEventListener('focusin', remember);
  document.addEventListener('input', event => {
    if (document.activeElement === event.target) remember(event);
  });
  document.addEventListener('change', ({target:el}) => {
    if (el.id === 'instanceSel' || (el.dataset?.k && el.dataset.k === state.detail?.variant_field)) target = null;
  });

  opener.onclick = () => {
    if (!window.PromptFragments) return toast('无法加载片段收藏，请检查素材插件并刷新页面。');
    const edit = target;
    if (!current(edit)) {
      target = null;
      return window.PromptFragments.open({post, hint:'插入前，请先在正文、反向或分段提示词中放置光标。'});
    }
    const {el} = edit;
    // Read the final selection after typing, arrow keys or a mouse drag, not at focus-in.
    const start = el.selectionStart, end = el.selectionEnd;
    window.PromptFragments.open({
      post, text:edit.value.slice(start, end), hint:'插入到 ' + el.getAttribute('aria-label'),
      insert(text) {
        if (!current(edit) || el.selectionStart !== start || el.selectionEnd !== end) {
          throw Error('编辑目标已变化，请关闭片段窗口并重新选择输入位置。');
        }
        target = null;
        saveUndo();
        el.setRangeText(text, end, end, 'end');
        el.dispatchEvent(new Event('input', {bubbles:true}));
        return el;
      }
    });
  };
})();
