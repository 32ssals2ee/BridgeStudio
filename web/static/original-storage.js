// Loaded only from the storage settings or a work-history action.
const endpoint = '/api/studio/originals';
const labels = {default:'全局默认', character:'角色库', wardrobe:'服装库', style:'画风库', material:'素材库'};
const options = document.getElementById('originalOptions');
const refresh = document.getElementById('originalRefresh');
const status = document.getElementById('originalStatus');
let busy = false;

export function archive(job_id, output_index) {
  return post(endpoint, {action:'archive', job_id, output_index});
}

export function imageURL({work_id, sha256}) {
  return endpoint + '/file?' + new URLSearchParams({work_id, sha256});
}

function bytes(value) {
  if (value < 1024) return value + ' B';
  if (value < 1024 ** 2) return (value / 1024).toFixed(1) + ' KiB';
  if (value < 1024 ** 3) return (value / 1024 ** 2).toFixed(1) + ' MiB';
  return (value / 1024 ** 3).toFixed(2) + ' GiB';
}

function message(text, error = false) {
  status.classList.toggle('bad', error);
  status.textContent = text;
}

function row(...children) {
  const container = taskElement('div', 'row');
  container.append(...children);
  return container;
}

function change(body) {
  return api(endpoint, {method:'POST', body:JSON.stringify(body), timeout:0});
}

async function run(action) {
  if (busy) return;
  busy = refresh.disabled = options.inert = true;
  let changing = false;
  try {
    message('读取中…');
    const result = await action((progress = '正在保存并校验原图位置…') => {
      changing = true;
      message(progress);
    });
    if (result) render(result);
    message(result && changing ? '已更新原图存储' : '');
  } catch (error) {
    if (changing) {
      try {
        render(await post(endpoint, {action:'summary'}));
      } catch (refreshError) {
        message(error.message + ' · ' + refreshError.message, true);
        return;
      }
    }
    message(error.message, true);
  } finally {
    busy = refresh.disabled = options.inert = false;
  }
}

function editor({locations, revision, builtin}) {
  const form = taskElement('fieldset');
  const fields = {};
  form.append(taskElement('p', 'hint', '填写已有文件夹的完整路径。各库留空时使用全局默认位置，图片保存在所选目录下的 Bridge Originals 文件夹。'));
  for (const [key, title] of Object.entries(labels)) {
    const label = taskElement('label', 'row');
    const input = fields[key] = taskElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = locations[key];
    input.placeholder = key === 'default' ? '输入完整路径' : '跟随全局默认';
    label.append(taskElement('span', '', title), input);
    form.append(label);
  }
  const reset = taskButton('恢复内置目录', '', () => { fields.default.value = builtin; });
  const migrate = taskElement('input');
  migrate.type = 'checkbox';
  const option = taskElement('label', 'row');
  option.append(migrate, '同时迁移已归档的原图，保留旧副本');
  const save = taskButton('预览更改', 'primary', () => run(async start => {
    const next = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value.trim()]));
    const request = {locations:next, revision, migrate:migrate.checked};
    const plan = await post(endpoint, {action:'plan', ...request});
    const lines = Object.entries(next).filter(([key, value]) => value !== locations[key])
      .map(([key, value]) => labels[key] + ' → ' + (value || '跟随全局默认'));
    if (!lines.length && !plan.entries) throw Error('位置未变化，当前没有需要迁移的原图。');
    if (plan.entries) {
      lines.push('复制 ' + plan.entries + ' 张，约 ' + bytes(plan.bytes) + '。全部校验通过后切换位置，旧副本保留。');
      for (const drive of plan.drives) lines.push(drive.root + ' · 可用 ' + bytes(drive.free));
    } else {
      lines.push('新位置用于之后归档的作品。');
    }
    if (!confirm(lines.join('\n') + '\n确认保存？')) return;
    start();
    return change({action:'apply', ...request, plan:plan.plan, confirm:true});
  }));
  form.append(option, row(save, reset));
  return form;
}

function recovery({migration, revision}) {
  const box = taskElement('div');
  box.append(taskElement('h3', '', '原图迁移尚未完成'),
    taskElement('p', '', migration.entries + ' 张 · ' + bytes(migration.bytes) + ' · 现有原图仍从原位置读取。'),
    taskElement('p', 'hint', '继续迁移只处理上次确认的作品。期间新增的作品可在完成后再次勾选迁移。'));
  for (const [key, value] of Object.entries(migration.locations)) {
    if (value) box.append(taskElement('p', 'hint', labels[key] + ' → ' + value));
  }
  function button(action, label, prompt) {
    return taskButton(label, action === 'retry' ? 'primary' : '', () => run(async start => {
      if (!confirm(prompt)) return;
      start();
      return change({action, revision, confirm:true});
    }));
  }
  box.append(row(button('retry', '继续迁移', '重新校验已复制的原图，完成后切换位置？'),
    button('cancel', '取消迁移', '沿用原位置并保留已复制的文件？')));
  return box;
}

function render(snapshot) {
  document.getElementById('originalUsage').textContent = '实例 ' + snapshot.instance + ' · 已归档 ' +
    snapshot.entries + ' 张 · ' + bytes(snapshot.bytes);
  options.replaceChildren(snapshot.migration ? recovery(snapshot) : editor(snapshot));
  if (!snapshot.pending.length) return;
  options.append(taskElement('h3', '', '待归档作品'));
  for (const {job_id, output_index, error} of snapshot.pending) {
    const caption = job_id + ' · 第 ' + (output_index + 1) + ' 张';
    const line = row(taskElement('span', '', caption));
    if (!error) line.append(taskElement('span', 'hint', '等待后台归档'));
    else {
      const reason = error === 'version_conflict' ? '请核对是否有同名输出或原图内容已变化' : error;
      line.append(taskElement('span', 'hint', '归档失败 · ' + reason));
      line.append(taskButton('重试归档', '', () => run(async start => {
        start('正在重试归档…');
        await archive(job_id, output_index);
        return post(endpoint, {action:'summary'});
      })));
    }
    options.append(line);
  }
}

export function openSettings() {
  refresh.onclick = openSettings;
  return run(() => post(endpoint, {action:'summary'}));
}
