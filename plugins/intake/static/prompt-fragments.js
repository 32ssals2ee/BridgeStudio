// Shared by the intake library and the main workflow editor.
(() => {
  const path = '/api/intake/prompts/fragments';
  const pageSize = 24;
  const categories = ['光影', '服装', '表情', '构图'];

  function element(tag, id, text) {
    const node = document.createElement(tag);
    if (id) node.id = id;
    if (text) node.textContent = text;
    return node;
  }

  function row(...children) {
    const group = element('div');
    group.className = 'row';
    group.append(...children);
    return group;
  }

  function button(id, label, action) {
    const control = element('button', id, label);
    control.type = 'button';
    control.className = 'btn';
    control.onclick = action;
    return control;
  }

  function categorySelect(id, label, all) {
    const select = element('select', id);
    select.setAttribute('aria-label', label);
    for (const value of all ? ['', ...categories] : categories) {
      const option = element('option', '', value || '全部分类');
      option.value = value;
      select.append(option);
    }
    return select;
  }

  function open({post, insert, hint, text = '', copy}) {
    if (document.getElementById('prompt-fragments-dialog')?.open) return;
    const dialog = element('dialog', 'prompt-fragments-dialog');
    dialog.className = 'asset-info';
    dialog.setAttribute('aria-labelledby', 'pf-title');
    const close = button('pf-close', '关闭', () => dialog.close());
    const title = element('h2', 'pf-title', '片段收藏');
    const category = categorySelect('pf-category', '筛选分类', true);
    const query = element('input', 'pf-query');
    query.type = 'search';
    query.placeholder = '搜索片段';
    query.setAttribute('aria-label', query.placeholder);
    query.maxLength = 256;
    const refresh = button('pf-refresh', '检索', () => load());
    const saveCategory = categorySelect('pf-save-category', '收藏分类', false);
    const draft = element('textarea', 'pf-save-text');
    draft.rows = 2;
    draft.placeholder = '输入要收藏的提示词片段';
    draft.setAttribute('aria-label', draft.placeholder);
    draft.value = text;
    const saveButton = button('pf-save', '保存片段', save);
    saveButton.className = 'btn primary';
    const list = element('div', 'pf-list');
    const status = element('div', 'pf-status');
    status.setAttribute('role', 'status');
    const prev = button('pf-prev', '上一页', () => load(offset - pageSize));
    const next = button('pf-next', '下一页', () => load(offset + pageSize));
    const target = element('div', 'pf-target', hint);
    dialog.append(row(title, close), target, row(saveCategory, draft, saveButton),
      row(category, query, refresh), row(status, prev, next), list);
    document.body.append(dialog);

    let scope, offset = 0, request = 0, saving = false;
    function itemRow(item) {
      const label = element('small', '', item.category);
      const content = element('pre', '', item.text);
      if (copy) return row(label, content, copy('复制', item.text, '片段'));
      const use = button('', '插入', () => {
        if (!dialog.open || saving || !list.contains(use)) return;
        try {
          const field = insert(item.text);
          dialog.close();
          field.focus();
        } catch (error) {
          status.textContent = error.message;
        }
      });
      use.disabled = !insert;
      return row(label, content, use);
    }

    async function load(start = 0, feedback = '') {
      if (saving) return;
      const turn = ++request;
      list.replaceChildren();
      prev.hidden = next.hidden = true;
      saveButton.disabled = true;
      status.textContent = feedback || '加载中…';
      try {
        const data = await post(path, {category:category.value, q:query.value, offset:start, limit:pageSize, scope});
        if (turn !== request || !dialog.open) return;
        if (!data.scope || (scope && data.scope !== scope)) throw Error('片段库已切换，请重新打开。');
        scope = data.scope;
        offset = start;
        list.replaceChildren(...data.items.map(itemRow));
        list.scrollTop = 0;
        prev.hidden = offset === 0;
        const end = offset + data.items.length;
        next.hidden = end >= data.total;
        const count = data.total ? (offset + 1) + '–' + end + ' / ' + data.total : '暂无匹配片段';
        status.textContent = [feedback, count].filter(Boolean).join(' · ');
        saveButton.disabled = false;
      } catch (error) {
        if (turn === request && dialog.open) status.textContent = [feedback, error.message].filter(Boolean).join(' · ');
      }
    }

    async function save() {
      if (saving || !scope || saveButton.disabled) return;
      if (!draft.value.trim() || Array.from(draft.value).length > 4096) {
        status.textContent = '请输入 1 至 4096 个字符。';
        draft.focus();
        return;
      }
      const controls = [saveButton, draft, saveCategory, query, category, refresh, prev, next, close];
      saving = true;
      for (const control of controls) control.disabled = true;
      list.inert = true;
      status.textContent = '保存中…';
      let saved;
      try {
        saved = await post(path + '/save', {scope, category:saveCategory.value, text:draft.value});
      } catch (error) {
        status.textContent = error.message;
        return;
      } finally {
        saving = false;
        list.inert = false;
        for (const control of controls) control.disabled = false;
      }
      if (!dialog.open) return;
      draft.value = query.value = '';
      category.value = saveCategory.value;
      await load(0, saved.created ? '已保存' : '已有相同片段');
    }

    category.onchange = () => load();
    query.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        load();
      }
    };
    dialog.oncancel = event => { if (saving) event.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    query.focus();
    load();
  }

  window.PromptFragments = {open};
  const library = document.getElementById('prompt-fragments');
  if (library) library.onclick = () => open({
    post:(url, body) => api(url, {method:'POST', body}), copy:copyButton
  });
})();
