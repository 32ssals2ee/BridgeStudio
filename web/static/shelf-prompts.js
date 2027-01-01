function excerpt(text) {
  if (!text) return '（空）';
  if (text.length > 80) return text.slice(0, 80) + '…';
  return text.trim() ? text : '（仅空白）';
}

function savedPrompt(item, name) {
  const value = item.manual?.[name] ?? item[name];
  if (item.manual?.[name] != null || item.manual_fields?.includes(name)) return '手动 ' + excerpt(value);
  if (item.metadata_pending) return '待解析';
  return '自动 ' + excerpt(value);
}

// Only explicit field overrides leave this dialog. Closing it cancels the edit.
export function choosePrompts({items, sourceName, errorFor, retry}) {
  const make = (tag, text) => {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    return element;
  };
  const dialog = make('dialog');
  dialog.className = 'ms-prompts';
  const form = make('form');
  const heading = make('h2', '批量补录提示词');
  heading.id = 'shelfPromptsTitle';
  dialog.setAttribute('aria-labelledby', heading.id);
  const preview = make('details');
  const list = make('ul');
  const entries = items.map(item => {
    const note = errorFor(item);
    const location = sourceName(item.scope) + ' / ' + item.relative;
    const entry = make('li', note ? location + ' · ' + note : location);
    list.append(entry);
    return entry;
  });
  preview.append(make('summary', '预览已选的 ' + items.length + ' 项作品'), list);
  form.append(heading, make('p', '勾选后留空会清空该字段。未勾选的字段保留原值或继续沿用自动值。'));
  if (retry) {
    const names = Object.keys(retry).map(name => name === 'positive' ? '正向词' : '负向词');
    form.append(make('p', '已填入上次失败的' + names.join('、') + '，请重新勾选要重试的字段。'));
    preview.open = true;
  }
  const fields = [];
  const apply = make('button');
  apply.type = 'submit';
  apply.className = 'primary';
  function update() {
    const chosen = fields.filter(field => field.check.checked);
    const clear = chosen.filter(field => !field.input.value).map(field => field.label);
    apply.disabled = !chosen.length;
    let action = '确认补录';
    if (clear.length) action = (clear.length === chosen.length ? '确认清空' : '确认补录并清空') + clear.join('、');
    apply.textContent = action + ' · ' + items.length + ' 项';
  }
  for (const [name, label] of [['positive','正向词'], ['negative','负向词']]) {
    const line = make('label');
    const check = make('input');
    check.type = 'checkbox';
    line.append(check, make('span', '覆盖' + label));
    const input = make('textarea');
    input.name = name;
    input.rows = 3;
    input.disabled = true;
    input.value = retry?.[name] ?? '';
    input.setAttribute('aria-label', label);
    input.placeholder = '勾选后留空表示清空' + label;
    const lines = entries.map((entry, i) => {
      const line = make('div');
      entry.append(line);
      return {line, before:label + ' · ' + savedPrompt(items[i], name)};
    });
    function previewField() {
      const after = input.value ? '覆盖为 ' + excerpt(input.value) : '清空';
      const change = check.checked ? ' → ' + after : ' · 保留';
      for (const {line, before} of lines) line.textContent = before + change;
      update();
    }
    check.onchange = () => {
      input.disabled = !check.checked;
      if (check.checked) input.focus();
      previewField();
    };
    input.oninput = previewField;
    fields.push({name, label, check, input});
    form.append(line, input);
    previewField();
  }
  const footer = make('footer');
  const cancel = make('button', '取消');
  cancel.type = 'button';
  cancel.onclick = () => dialog.close();
  footer.append(cancel, apply);
  form.append(preview, footer);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise(resolve => {
    let values;
    form.onsubmit = event => {
      event.preventDefault();
      if (apply.disabled || !dialog.open) return;
      values = {};
      for (const {name, check, input} of fields) {
        if (check.checked) values[name] = input.value;
      }
      dialog.close();
    };
    dialog.onclose = () => {
      dialog.remove();
      resolve(values);
    };
    dialog.showModal();
  });
}
