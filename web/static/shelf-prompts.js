// Only explicit field overrides leave this dialog. Closing it cancels the edit.
export function choosePrompts({items, sourceName, errorFor}) {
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
  for (const item of items) {
    const note = errorFor(item);
    const location = sourceName(item.scope) + ' / ' + item.relative;
    list.append(make('li', note ? location + ' · ' + note : location));
  }
  preview.append(make('summary', '查看已选的 ' + items.length + ' 项作品'), list);
  form.append(heading, preview, make('p', '勾选后留空会清空该字段。未勾选的字段保留原值或继续沿用自动值。'));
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
    input.setAttribute('aria-label', label);
    input.placeholder = '勾选后留空表示清空' + label;
    check.onchange = () => {
      input.disabled = !check.checked;
      if (check.checked) input.focus();
      update();
    };
    input.oninput = update;
    fields.push({name, label, check, input});
    form.append(line, input);
  }
  const footer = make('footer');
  const cancel = make('button', '取消');
  cancel.type = 'button';
  cancel.onclick = () => dialog.close();
  footer.append(cancel, apply);
  form.append(footer);
  dialog.append(form);
  document.body.append(dialog);
  update();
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
