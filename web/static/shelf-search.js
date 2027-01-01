// Store only the user's search conditions. Snapshots and version references are short-lived.
const memory = new Map();
const historyLimit = 30;
const keyFor = instance => 'mimi.gallery.search.v1.' + instance;
const term = value => typeof value === 'string' && value.trim() && value.length <= 512;

function read(instance) {
  const key = keyFor(instance);
  if (memory.has(key)) return memory.get(key);
  const state = {history:[], saved:[]};
  try {
    const data = JSON.parse(localStorage.getItem(key));
    if (!data) return state;
    if (Array.isArray(data.history)) state.history = data.history.filter(term).slice(0, historyLimit);
    if (Array.isArray(data.saved)) state.saved = data.saved.filter(entry => term(entry?.name) &&
      typeof entry.filter?.scope === 'string' && typeof entry.filter.q === 'string');
  } catch {
    // A damaged or inaccessible record should not prevent using the gallery.
    return state;
  }
  return state;
}

function write(instance, data) {
  const key = keyFor(instance);
  try {
    localStorage.setItem(key, JSON.stringify(data));
    memory.delete(key);
    return true;
  } catch {
    memory.set(key, data);
    return false;
  }
}

export function rememberQuery(instance, query) {
  if (!term(query)) return;
  const data = read(instance);
  if (data.history[0] === query) return;
  data.history = [query, ...data.history.filter(item => item !== query)].slice(0, historyLimit);
  write(instance, data);
}

// The first one-item page supplies both the total and the candidate at offset zero.
export async function sampleImage(page, snapshot, previous, sameVersion) {
  const first = await page(0);
  const total = first.count;
  if (first.snapshot !== snapshot || !Number.isSafeInteger(total) || total < 0) throw Error('图库快照已变化');
  if (!total) return null;
  async function at(offset) {
    const result = offset ? await page(offset) : first;
    const item = result.items?.[0];
    if (result.snapshot !== snapshot || result.count !== total || result.offset !== offset ||
        result.items?.length !== 1 || item?.kind !== 'image') throw Error('图片范围已变化');
    return item;
  }
  const offset = Math.floor(Math.random() * total);
  const item = await at(offset);
  if (total === 1 || !sameVersion(item, previous)) return item;
  // Conditional on a repeat, pick uniformly from all the other positions.
  const other = Math.floor(Math.random() * (total - 1));
  const next = await at(other < offset ? other : other + 1);
  if (sameVersion(next, previous)) throw Error('图片范围已变化');
  return next;
}

export function showSearch({instance, filter, apply, node, button}) {
  const dialog = node('dialog', 'ms-searches');
  dialog.setAttribute('aria-label','智能收藏夹与搜索历史');
  const form = node('form');
  const name = node('input');
  name.placeholder = '智能收藏夹名称';
  name.setAttribute('aria-label', name.placeholder);
  name.maxLength = 60;
  name.required = true;
  const save = node('button','primary','保存当前筛选');
  save.type = 'submit';
  form.append(name, save);
  const feedback = node('div','hint');
  feedback.setAttribute('role','status');
  const saved = node('div','ms-query-list');
  const history = node('div','ms-query-list');
  const clear = button('清空历史','清空搜索历史', () => {
    if (!window.confirm('清空当前实例的搜索历史？')) return;
    const data = read(instance);
    data.history = [];
    commit(data, '已清空搜索历史');
  });
  const header = (title, action) => {
    const row = node('header');
    row.append(node('h2','',title), action);
    return row;
  };
  dialog.append(header('智能收藏夹', button('关闭','关闭', () => dialog.close())), form, feedback, saved,
    header('最近搜索', clear), history);
  function commit(data, message) {
    const persisted = write(instance, data);
    feedback.textContent = persisted ? message : message + ' · 浏览器存储不可用，仅本页有效';
    render(data);
  }
  function entry(label, selection, remove) {
    const row = node('div');
    row.append(button(label, label, () => {
      dialog.close();
      return apply(selection);
    }), button('删除', '删除 ' + label, remove));
    return row;
  }
  function render(data) {
    saved.replaceChildren();
    history.replaceChildren();
    for (const plan of data.saved) {
      saved.append(entry(plan.name, {plan:plan.filter}, () => {
        if (!window.confirm('删除智能收藏夹「' + plan.name + '」？')) return;
        const latest = read(instance);
        latest.saved = latest.saved.filter(item => item.name !== plan.name);
        commit(latest, '智能收藏夹已删除');
      }));
    }
    for (const query of data.history) {
      history.append(entry(query, {query}, () => {
        const latest = read(instance);
        latest.history = latest.history.filter(value => value !== query);
        commit(latest, '已删除搜索记录');
      }));
    }
    clear.disabled = !data.history.length;
    if (!data.history.length) history.append(node('span','hint','暂无搜索记录'));
  }
  form.onsubmit = event => {
    event.preventDefault();
    const title = name.value.trim();
    if (!title) { feedback.textContent = '请填写智能收藏夹名称'; return; }
    const data = read(instance);
    const rest = data.saved.filter(entry => entry.name !== title);
    if (rest.length !== data.saved.length && !window.confirm('覆盖智能收藏夹「' + title + '」？')) return;
    data.saved = [{name:title, filter}, ...rest];
    name.value = '';
    commit(data, '已保存「' + title + '」');
  };
  render(read(instance));
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
