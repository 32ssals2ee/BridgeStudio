(() => {
  'use strict';
  function connect({call, post, el, line, button, input, guard}) {
    const relative = name => name.trim().replaceAll('\\', '/');
    const modelKey = name => relative(name).replace(/\.(safetensors|pt|ckpt|bin)$/i, '');
    const text = value => Array.isArray(value) ? value.join(' · ') : String(value || '');
    let catalog;
    function inventory() {
      if (catalog) return catalog;
      const pending = call('loras').then(({items, verified, warning}) => {
        const paths = new Map(), names = new Map();
        function add(index, key, item) {
          if (!index.has(key)) index.set(key, []);
          index.get(key).push(item);
        }
        for (const item of items) {
          item.query = [item.rel, item.model_name, item.tags, item.base_model, item.trigger_words]
            .map(text).join(' ').toLowerCase();
          item.warning = !verified ? '清单未核实' : item.available ? '' : '当前实例缺失';
          if (verified && !item.available) continue;
          const key = modelKey(item.rel).toLowerCase();
          add(paths, key, item);
          add(names, key.split('/').pop(), item);
        }
        function lookup(name) {
          const key = modelKey(name).toLowerCase();
          const invalid = key.includes(':') || key.split('/').some(part => !part || part === '.' || part === '..');
          if (invalid) return {name, warning:'请填写相对文件名'};
          let matches;
          if (key.includes('/')) {
            const path = relative(name).toLowerCase();
            for (const prefix of ['', 'models/loras/', 'loras/']) {
              if (!key.startsWith(prefix)) continue;
              matches = paths.get(key.slice(prefix.length));
              if (!matches) continue;
              const exact = matches.filter(item => item.rel.toLowerCase() === path.slice(prefix.length));
              if (exact.length) matches = exact;
              break;
            }
          }
          matches ??= names.get(key.split('/').pop()) || [];
          if (matches.length === 1) return matches[0];
          if (!verified) return {name, warning:'清单未核实'};
          return {name, warning:matches.length ? '同名，请选完整路径' : '当前实例缺失'};
        }
        return {items, lookup, warning};
      }).catch(error => {
        if (catalog === pending) catalog = null;
        throw error;
      });
      catalog = pending;
      return catalog;
    }
    async function tags(rows) {
      const index = await inventory();
      return rows.filter(row => row.active !== false).map(row => {
        const item = index.lookup(row.name);
        const name = item.available ? modelKey(item.rel) : row.name;
        const clip = row.clipStrength ?? row.strength;
        return '<lora:' + name + ':' + row.strength + (String(clip) !== String(row.strength) ? ':' + clip : '') + '>';
      }).join(' ');
    }

    // Limit sidecar decodes while scrolling through a large collection.
    const thumbs = new Map(), queue = [];
    let requests = 0;
    function pump() {
      while (requests < 3 && queue.length) {
        const {host, item} = queue.shift();
        if (!host.isConnected) continue;
        requests++;
        let fetch = thumbs.get(item.rel);
        if (!fetch) {
          fetch = post('lora_hub/model-preview', {rel:item.rel}).catch(() => ({}));
          thumbs.set(item.rel, fetch);
          if (thumbs.size > 160) thumbs.delete(thumbs.keys().next().value);
        }
        fetch.then(({image}) => {
          if (host.isConnected && /^data:image\/(webp|png|jpeg);base64,/i.test(image)) {
            const img = el('img');
            img.alt = item.name;
            img.src = image;
            host.replaceChildren(img);
          }
        }).finally(() => { requests--; pump(); });
      }
    }
    const observer = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (!target.isConnected || isIntersecting) observer.unobserve(target);
        if (!isIntersecting || !target.isConnected) continue;
        const item = target.model;
        const fallback = () => { queue.push({host:target, item}); pump(); };
        let path = text(item.preview);
        if (path.includes('?')) path = new URLSearchParams(path.split('?')[1]).get('path') || '';
        if (!path || /^(?:[a-z]+:|[\\/])/i.test(path)) { fallback(); continue; }
        const img = el('img');
        img.alt = item.name;
        img.onerror = () => { target.textContent = '无图'; fallback(); };
        img.src = '/api/lora-preview?path=' + encodeURIComponent(path);
        target.replaceChildren(img);
      }
    }, {rootMargin:'100px'});
    function cover(item) {
      const box = el('span', 'ac-thumb', '无图');
      if (item.rel) {
        box.model = item;
        observer.observe(box);
      }
      return box;
    }
    function detail(item) {
      const modal = el('dialog', 'ac-lora-detail');
      modal.onclose = () => modal.remove();
      modal.append(line(el('strong', 'ac-grow', item.model_name || item.name), button('关闭', () => modal.close())), cover(item));
      const meta = el('dl');
      const size = item.size && (item.size / 1048576).toFixed(1) + ' MiB';
      for (const [label, data] of [['状态', item.warning], ['相对文件名', item.rel || item.name], ['底模', item.base_model],
        ['文件大小', size], ['标签', item.tags], ['触发词', item.trigger_words], ['备注', item.note]]) {
        if (text(data)) meta.append(el('dt', '', label), el('dd', '', text(data)));
      }
      modal.append(meta);
      document.body.append(modal);
      modal.showModal();
    }
    function identify(row, item = null) {
      const host = el('div', 'ac-identify');
      function display(model) {
        const title = el('span', 'ac-model', row.name || '未命名 LoRA');
        if (model.model_name && model.model_name !== row.name) title.append(el('small', '', model.model_name));
        if (model.available && modelKey(row.name) !== modelKey(model.rel)) {
          title.append(el('small', '', '匹配到 ' + model.rel));
        }
        if (model.warning && row.active !== false) title.append(el('small', 'bad', model.warning));
        const open = button('', () => detail(model), 'ac-model-link');
        open.title = '查看 LoRA 详情';
        open.append(cover(model), title, el('small', '', '详情'));
        host.replaceChildren(open);
      }
      if (item) display(item);
      else {
        host.textContent = row.name;
        inventory().then(index => {
          if (host.isConnected) display(index.lookup(row.name));
        }).catch(() => display({name:row.name, warning:'清单读取失败'}));
      }
      return host;
    }
    function preview(rows) {
      const list = el('div', 'ac-lora-list');
      for (const row of rows) {
        const weights = (row.active === false ? '停用 · ' : '') + '模型 ' + row.strength + ' / CLIP ' + (row.clipStrength ?? row.strength);
        list.append(line(identify(row), el('small', '', weights)));
      }
      if (!rows.length) list.append(el('small', '', '空管理器'));
      return list;
    }

    function editor(rows) {
      const list = el('div', 'ac-stack'), matches = el('div', 'ac-lora-list ac-hits');
      const find = input('', '搜索本机 LoRA、底模、标签或触发词', 'search');
      const status = el('small'), cancel = button('取消替换', () => replace(null));
      let replacing = null, sequence = 0;
      function replace(row) {
        replacing = row;
        cancel.hidden = !row;
        status.textContent = row ? '替换「' + row.name + '」，沿用双权重和启用状态' : '';
        find.value = '';
        matches.replaceChildren();
        sequence++;
        if (row) { find.focus(); guard(() => search())(); }
      }
      function choose(name) {
        const row = replacing || {strength:1, clipStrength:1, active:true};
        if (row.name !== name) { delete row.version; delete row.origin; }
        row.name = name;
        if (!replacing) rows.push(row);
        if (replacing) replace(null);
        paint();
        const selected = list.children[rows.indexOf(row)];
        if (!name) selected.querySelector('input[type=text]').focus();
        else selected.scrollIntoView({block:'nearest'});
      }
      async function search(offset = 0) {
        const seq = ++sequence;
        const query = find.value.toLowerCase().trim();
        matches.textContent = '正在读取本机 LoRA…';
        const index = await inventory();
        if (seq !== sequence) return;
        const found = index.items.filter(item => item.query.includes(query));
        matches.replaceChildren();
        if (index.warning) matches.append(el('small', 'bad', index.warning));
        if (!found.length) matches.append(el('small', '', '没有匹配的本机 LoRA'));
        const page = 20;
        for (const item of found.slice(offset, offset + page)) {
          const name = item.rel;
          const row = identify({name}, item);
          matches.append(line(row, button(replacing ? '换成此项' : '添加', () => choose(name))));
        }
        if (found.length > page) {
          const prev = button('上页', () => search(offset - page));
          const next = button('下页', () => search(offset + page));
          prev.disabled = !offset;
          next.disabled = offset + page >= found.length;
          matches.append(line(prev, el('small', '', offset + 1 + ' / ' + found.length), next));
        }
        matches.scrollTop = 0;
      }
      function paint() {
        list.replaceChildren(...rows.map((row, index) => {
          const group = el('div', 'ac-lora-edit');
          const checked = input('', '启用', 'checkbox');
          checked.checked = row.active !== false;
          checked.onchange = () => { row.active = checked.checked; };
          const name = input(row.name, 'LoRA 名称');
          const head = line(checked, identify(row), button('替换', () => replace(row)));
          name.oninput = () => {
            delete row.version;
            delete row.origin;
            row.name = name.value;
            head.children[1].replaceWith(identify(row));
          };
          const values = line();
          for (const [key, label] of [['strength','模型'], ['clipStrength','CLIP']]) {
            const weight = input(row[key] ?? row.strength, label + '权重', 'number');
            weight.step = 'any';
            weight.oninput = () => { row[key] = weight.value; };
            values.append(el('small', '', label), weight);
          }
          function move(offset) {
            const next = index + offset;
            [rows[index], rows[next]] = [rows[next], rows[index]];
            paint();
            list.children[next].scrollIntoView({block:'nearest'});
          }
          const up = button('↑', () => move(-1)), down = button('↓', () => move(1));
          up.disabled = index === 0;
          down.disabled = index === rows.length - 1;
          values.append(up, down, button('移除', () => {
            if (replacing === row) replace(null);
            rows.splice(index, 1);
            paint();
          }));
          group.append(head, line(name), values);
          return group;
        }));
      }
      find.oninput = guard(() => search());
      replace(null);
      paint();
      return [line(find, button('搜索本机', () => search()), button('添加一行', () => choose(''))),
        line(status, cancel), matches, list];
    }
    return {editor, preview, tags, refresh() { catalog = null; thumbs.clear(); }};
  }
  window.ToolflowLoras = {connect};
})();
