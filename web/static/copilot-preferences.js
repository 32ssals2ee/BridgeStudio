// Keep only bounded counts and explicit corrections, never full requests or prompt history.
const profiles = new Map();
const categories = ['画风','画幅','采样器','步数','批量'];
const keyFor = id => JSON.stringify(['mimi','assistant-preferences',1,id]);
const valid = value => typeof value === 'string' && value.trim() && value.length <= 100;
const ranked = rows => rows.sort((a,b) => b.count - a.count || b.used - a.used).slice(0,24);

function decode(raw) {
  let data;
  try { data = JSON.parse(raw); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {enabled:false,rows:[],damaged:true};
  }
  const rows = Array.isArray(data?.rows) ? data.rows.filter(row => categories.includes(row?.kind) &&
    valid(row.value) && valid(row.label) && Number.isSafeInteger(row.count) && row.count > 0 &&
    Number.isSafeInteger(row.used)) : [];
  return {enabled:data?.enabled === true,rows:ranked(rows)};
}

function profile(id) {
  if (profiles.has(id)) return profiles.get(id);
  const item = {notice:'', changed:null};
  const store = window.WorkbenchGrid.layoutStore(keyFor(id),decode,message => {
    item.notice = message.replace('布局','偏好');
  },next => {
    item.data = next;
    item.changed?.();
  });
  item.data = store.load();
  item.save = next => {
    if (store.save(next) && item.data !== next) {
      item.data = next;
      item.changed?.();
    }
  };
  profiles.set(id,item);
  return item;
}

export function learn(id, samples) {
  const item = profile(id);
  if (!item.data.enabled) return;
  const rows = structuredClone(item.data.rows);
  for (const [kind,value] of samples) {
    if (!categories.includes(kind) || !valid(value)) continue;
    const row = rows.find(entry => entry.kind === kind && entry.value === value);
    if (row) {
      row.count++;
      row.used = Date.now();
    } else rows.push({kind,value,label:value,count:1,used:Date.now()});
  }
  item.save({enabled:true,rows:ranked(rows)});
}

export function preferences(id) {
  if (!id) return [];
  const {data} = profile(id);
  if (!data.enabled) return [];
  const chosen = [];
  for (const kind of categories) {
    const row = data.rows.find(entry => entry.kind === kind);
    if (row) chosen.push(kind + ' · ' + row.label);
  }
  return chosen;
}

export function settings(host, id, changed) {
  if (!id) {
    host.textContent = '实例就绪后可设置自动偏好';
    return () => {};
  }
  const item = profile(id);
  const element = (tag,text) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  function draw() {
    const {data} = item;
    const toggle = element('input');
    toggle.type = 'checkbox';
    toggle.checked = data.enabled;
    toggle.onchange = () => item.save({enabled:toggle.checked,rows:data.rows});
    const label = element('label');
    label.append(toggle,'自动学习并在提问时附上偏好');
    host.replaceChildren(label,element('small','仅在本机按实例统计已载入的画风名和已接管的生成设置。每类引用最常用的一项。'));
    if (data.damaged || item.notice) host.append(element('p',item.notice || '偏好记录损坏，学习已暂停，重新开启将重置记录。'));
    for (const row of data.rows) {
      const line = element('div');
      line.className = 'copilot-row';
      const title = element('span',row.kind + ' · ' + row.label + '（' + row.count + ' 次）');
      title.className = 'grow';
      const edit = element('button','纠正'), remove = element('button','删除');
      edit.onclick = () => {
        const label = prompt('纠正「' + row.value + '」的偏好描述，限 100 字',row.label)?.trim();
        if (label == null) return;
        if (!valid(label)) return toast('请填写 1 到 100 字的描述');
        item.save({...data,rows:data.rows.map(entry => entry === row ? {...row,label} : entry)});
      };
      remove.onclick = () => item.save({...data,rows:data.rows.filter(entry => entry !== row)});
      line.append(title,edit,remove);
      host.append(line);
    }
    if (data.rows.length) {
      const clear = element('button','清空学习记录');
      clear.onclick = () => {
        if (confirm('清空本实例的全部偏好与纠正记录？')) item.save({enabled:data.enabled,rows:[]});
      };
      host.append(clear);
    } else if (data.enabled) host.append(element('div','尚无使用记录'));
  }
  item.changed = () => { draw(); changed(); };
  draw();
  return () => { item.changed = null; };
}
