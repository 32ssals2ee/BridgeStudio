/* Shared, offline workbench. Presets contain names and layout, never field values. */
(() => {
  'use strict';
  const GAP = 12;
  const STEP = 8;
  const MIN_HEIGHT = 80;
  const MAX_HEIGHT = 4096;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const columns = width => width >= 780 ? 12 : width >= 520 ? 6 : 1;
  const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w;
  const mounted = new WeakMap();
  const unsaved = new Map();

  function geometry(data, tiles) {
    const state = {hidden: [], views: {}};
    const known = id => typeof id === 'string' && (!tiles || tiles.has(id));
    if (Array.isArray(data.hidden)) state.hidden = [...new Set(data.hidden.filter(known))];
    for (const count of [1, 6, 12]) {
      const list = data.views?.[count];
      if (!Array.isArray(list)) continue;
      const seen = new Set();
      state.views[count] = [];
      for (const row of list) {
        if (!known(row?.id) || seen.has(row.id)) continue;
        if (!Number.isInteger(row.x) || !Number.isInteger(row.w) || row.x < 0 || row.w < 1 || row.x + row.w > count) continue;
        const height = Number.isInteger(row.height) ? clamp(row.height, MIN_HEIGHT, MAX_HEIGHT) : null;
        state.views[count].push({id: row.id, x: row.x, w: row.w, height});
        seen.add(row.id);
      }
    }
    return state;
  }

  function readLayout(raw) {
    let data;
    try { data = JSON.parse(raw); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (data?.version !== 1) return {version:1, hidden:[], views:{}};
    const state = {version:1, ...geometry(data)};
    if (Array.isArray(data.presets)) {
      const presets = new Map();
      for (const entry of data.presets) {
        const name = typeof entry?.name === 'string' && entry.name.trim();
        if (!name || !Array.isArray(entry.hidden) || !entry.views || typeof entry.views !== 'object' || Array.isArray(entry.views)) continue;
        presets.set(name, {name, ...geometry(entry)});
      }
      state.presets = [...presets.values()];
    }
    return state;
  }

  // Leave the slots of temporarily absent groups intact when another group moves.
  function mergeRows(previous, rows) {
    const ids = new Set(rows.map(row => row.id));
    const current = rows.map(({id, x, w, height}) => ({id, x, w, height}));
    let index = 0;
    const merged = previous.map(row => ids.has(row.id) ? current[index++] : row);
    return merged.concat(current.slice(index));
  }

  function project(items, saved, width) {
    const count = columns(width);
    const stride = (width + GAP) / count;
    const remaining = new Map(items.map(item => [item.id, item]));
    const rows = [];
    function add(item, row) {
      if (count === 6 && item.medium) item = {...item, ...item.medium};
      const min = Math.min(count, Math.max(Math.ceil((item.minW ?? 3) * count / 12),
        Math.ceil(((item.minPx ?? 240) + GAP) / stride)));
      const w = clamp(row?.w ?? Math.round((item.w ?? 12) * count / 12), min, count);
      const x = row?.x ?? (item.x == null ? null : Math.round(item.x * count / 12));
      rows.push({id: item.id, min, w, x: x == null ? null : clamp(x, 0, count - w), height: row?.height ?? null});
    }
    for (const row of saved) {
      if (remaining.has(row.id)) add(remaining.get(row.id), row);
      remaining.delete(row.id);
    }
    for (const item of remaining.values()) add(item);
    return rows;
  }

  // A column skyline keeps the vertical order compact as cards expand or collapse.
  function pack(rows, count) {
    const bottom = Array(count).fill(0);
    for (const row of rows) {
      let best = Infinity;
      for (let x = row.x ?? 0, end = row.x ?? count - row.w; x <= end; x++) {
        const y = Math.max(...bottom.slice(x, x + row.w));
        if (y < best) { best = y; row.x = x; }
      }
      row.y = best;
      bottom.fill(row.y + row.h + GAP, row.x, row.x + row.w);
    }
    return Math.max(0, ...bottom) - (rows.length ? GAP : 0);
  }

  function relocate(rows, origin, x, top) {
    const moving = {...origin, x};
    const peers = rows.filter(row => row.id !== origin.id).map(row => ({...row}));
    // Exchange lanes on a sideways move when a neighbour fits in the vacated space.
    const target = peers.find(row => overlap(row, moving) && !overlap(row, origin) &&
      row.w <= origin.w && top >= row.y - GAP && top < row.y + row.h);
    if (target && Math.abs(top - origin.y) < origin.h / 2) {
      const swapped = {...target, x: origin.x};
      if (!overlap(swapped, moving)) {
        const start = Math.min(rows.indexOf(origin), peers.indexOf(target));
        peers.splice(peers.indexOf(target), 1);
        peers.splice(start, 0, swapped, moving);
        return peers;
      }
    }
    // Follow the title instead of the bottom edge: a tall panel can pass several short cards at once.
    const down = x === origin.x && top > origin.y;
    let previousTop = origin.y;
    const index = peers.findIndex(row => {
      if (!overlap(row, moving)) return false;
      if (!down) return top < row.y + row.h / 2;
      if (row.y < origin.y) return false;
      const boundary = (row.y + previousTop) / 2;
      previousTop = Math.max(previousTop, row.y);
      return top < boundary;
    });
    peers.splice(index < 0 ? peers.length : index, 0, moving);
    return peers;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {readLayout, mergeRows, project, pack, relocate, columns, resize, resizedRows};
    return;
  }
  window.WorkbenchGrid = {mount, layoutStore, savePreset};

  function savePreset(state, preset) {
    const entries = state.presets || [];
    const index = entries.findIndex(entry => entry.name === preset.name);
    if (index >= 0 && !window.confirm('覆盖布局预设「' + preset.name + '」？')) return false;
    if (index < 0) entries.push(preset);
    else entries[index] = preset;
    state.presets = entries;
    return true;
  }

  // Both the grid and scene preferences keep an in-memory draft during storage failures.
  // undefined means we never saw the original record. null means the key was absent.
  function layoutStore(key, decode, notice, reload, {signal, merge} = {}) {
    let lastStored = unsaved.get(key)?.lastStored;
    const temporary = () => notice('布局仅本次有效，浏览器存储不可用');
    const unavailable = error => ['SecurityError', 'QuotaExceededError'].includes(error.name);
    function read() {
      const storage = window.localStorage;
      if (!storage) throw new DOMException('Storage unavailable', 'SecurityError');
      return storage.getItem(key) ?? null;
    }
    function load() {
      if (unsaved.has(key)) {
        temporary();
        return unsaved.get(key).state;
      }
      try {
        lastStored = read();
        notice('');
        return decode(lastStored);
      } catch (error) {
        if (!unavailable(error)) throw error;
        temporary();
        return decode(null);
      }
    }
    function conflict() {
      unsaved.delete(key);
      const stored = load();
      notice('布局已在其他窗口更新，请重新操作');
      reload(stored);
      return false;
    }
    function save(state) {
      let recovered = false;
      try {
        const current = read();
        const changed = current !== (lastStored ?? null);
        if (changed) {
          const stored = decode(current);
          if (merge) {
            state = merge(decode(lastStored ?? null), state, stored, lastStored === undefined);
            if (!state) return conflict();
          } else if (lastStored === undefined) {
            // Never replace a layout we could not see when editing. Carry over new presets.
            let added = false;
            for (const preset of state.presets || []) {
              if (savePreset(stored, preset)) added = true;
            }
            if (!added) return conflict();
            state = stored;
            recovered = true;
          } else return conflict();
          if (read() !== current) return conflict();
        }
        lastStored = current;
        const raw = JSON.stringify(state);
        window.localStorage.setItem(key, raw);
        lastStored = raw;
        unsaved.delete(key);
        notice(recovered ? '已保留其他窗口的布局并合并预设，请重新操作' : '');
        if (changed) reload(state);
      } catch (error) {
        if (!unavailable(error)) throw error;
        unsaved.set(key, {state, lastStored});
        temporary();
        reload(state);
      }
      return true;
    }
    window.addEventListener('storage', event => {
      if ((event.key !== key && event.key !== null) || unsaved.has(key)) return;
      try {
        if (event.storageArea && event.storageArea !== window.localStorage) return;
      } catch (error) {
        if (!unavailable(error)) throw error;
        temporary();
        return;
      }
      reload(load());
    }, {signal});
    return {load, save};
  }

  function resize(row, count, dx, dy, bodyHeight, edge) {
    const left = edge === 'left';
    const w = left ? clamp(row.w - dx, row.min, row.x + row.w) : clamp(row.w + dx, row.min, count - row.x);
    const x = left ? row.x + row.w - w : row.x;
    const height = dy ? clamp(bodyHeight + dy * STEP, MIN_HEIGHT, MAX_HEIGHT) : row.height;
    return {...row, x, w, height};
  }

  function resizedRows(rows, origin, next) {
    // Keep the active card above neighbours it grows into, including earlier DOM siblings.
    const index = rows.findIndex(row => row === origin ||
      (overlap(row, next) && row.y < origin.y + origin.h && origin.y < row.y + row.h));
    const others = rows.filter(row => row !== origin).map(row => ({...row}));
    others.splice(index, 0, next);
    return others;
  }

  function element(tag, name, text) {
    const node = document.createElement(tag);
    node.className = name;
    if (text) node.textContent = text;
    return node;
  }

  function button(name, text, title) {
    const node = element('button', name, text);
    node.type = 'button';
    node.title = title;
    node.setAttribute('aria-label', title);
    return node;
  }

  function mount(host, {key, toolbar, items}) {
    const previous = mounted.get(host);
    let editing = previous?.key === key && previous.editing;
    let focused = previous?.key === key ? previous.focused : '';
    previous?.destroy();
    const storageKey = 'bridge.workbench.v1/' + key;
    const tiles = new Map();
    const toggle = button('wb-edit', '', '调整布局');
    const focusPicker = element('select', 'wb-focus');
    focusPicker.setAttribute('aria-label', '专注模式');
    focusPicker.title = '选择一个模块临时铺满工作台';
    const prompt = element('option', '', '专注模式');
    prompt.value = '';
    prompt.disabled = true;
    focusPicker.append(prompt);
    const exitFocus = button('wb-exit-focus', '退出专注', '退出专注');
    const help = window.BridgeHelp.button('在「专注模式」里选择一个模块，临时隐藏其他模块。点「退出专注」恢复原布局。' +
      '点「调整布局」后，拖动模块标题移动位置，拖动左下角或右下角调整宽高，双击手柄恢复自动高度。' +
      '也可聚焦手柄后按方向键调整。按 Esc 取消本次拖动。点工具栏中的模块名称可恢复隐藏项。' +
      '输入名称另存当前工作流在各屏宽下的布局。选取预设即可切换，修改后再次另存才会更新预设。重置布局会保留预设。', '布局调整');
    const reset = button('wb-reset', '重置布局', '恢复所有屏幕尺寸的默认布局，并显示隐藏的模块');
    const shelf = element('div', 'wb-shelf');
    const presets = element('div', 'wb-presets');
    const picker = element('select', 'wb-picker');
    picker.setAttribute('aria-label', '切换布局预设');
    const name = element('input', 'wb-name');
    name.placeholder = '预设名称';
    name.setAttribute('aria-label', '布局预设名称');
    const store = button('wb-save', '另存', '将当前布局另存为预设');
    const remove = button('wb-delete', '删除', '删除选中的布局预设');
    presets.append(picker, name, store, remove);
    const notice = element('span', 'wb-notice');
    notice.setAttribute('role', 'status');
    const preview = element('div', 'wb-preview');
    preview.setAttribute('aria-hidden', 'true');
    const ruler = element('div', 'wb-ruler');
    ruler.setAttribute('aria-hidden', 'true');
    const life = new AbortController();
    const {signal} = life;
    let width = 0, count, stride, rows = [], drag, frame;
    const storage = layoutStore(storageKey, readLayout, text => { notice.textContent = text; }, next => {
      state = next;
      updatePresets();
      refresh();
    }, {signal});
    let state = storage.load();
    const save = () => storage.save(state);

    function updatePresets(selected = '') {
      const empty = element('option', '', '切换布局');
      empty.value = '';
      const choices = (state.presets || []).map(entry => {
        const option = element('option', '', entry.name);
        option.value = entry.name;
        return option;
      });
      picker.replaceChildren(empty, ...choices);
      picker.disabled = !choices.length;
      picker.value = name.value = selected;
      remove.disabled = !selected;
    }

    function changed() {
      picker.value = '';
      remove.disabled = true;
      save();
      refresh();
    }

    picker.onchange = () => {
      const preset = state.presets?.find(entry => entry.name === picker.value);
      remove.disabled = !preset;
      if (!preset) return;
      name.value = preset.name;
      Object.assign(state, geometry(preset, tiles));
      save();
      refresh();
    };
    store.onclick = () => {
      const title = name.value.trim();
      if (!title) { name.value = ''; name.focus(); return; }
      const preset = {name:title, ...geometry(state, tiles)};
      // Hidden tiles without saved geometry still occupy their natural slots on reveal.
      if (width && !preset.hidden.length) preset.views[count] = mergeRows(preset.views[count] || [], rows);
      if (savePreset(state, preset) && save()) updatePresets(title);
    };
    name.onkeydown = event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      store.click();
    };
    remove.onclick = () => {
      const title = picker.value;
      if (!title || !window.confirm('删除布局预设「' + title + '」？当前布局会保留。')) return;
      state.presets = state.presets.filter(entry => entry.name !== title);
      save();
      updatePresets();
    };

    function makeTile(item) {
      const {id, label, node} = item;
      const option = element('option', '', label);
      option.value = id;
      focusPicker.append(option);
      const tile = element('div', 'wb-tile');
      tile.dataset.wbId = id;
      const bar = element('div', 'wb-bar');
      const move = button('wb-move', '', '移动' + label + '（拖动或按方向键）');
      move.append(element('span', '', label));
      const hide = button('wb-hide', '隐藏', '隐藏' + label);
      const footer = element('div', 'wb-footer');
      const right = button('wb-resize', '', '从右下角调整' + label + '大小（拖动或按方向键，双击恢复自动高度）');
      const left = button('wb-resize wb-left', '', '从左下角调整' + label + '大小（拖动或按方向键，双击恢复自动高度）');
      const size = element('span', 'wb-size');
      const body = element('div', 'wb-body');
      bar.append(move, hide);
      body.append(node);
      footer.append(left, size, right);
      tile.append(bar, body, footer);
      tiles.set(id, {...item, tile, body, bar, footer, size, option});
      hide.onclick = () => {
        if (width && !focused) state.views[count] = mergeRows(state.views[count] || [], rows);
        state.hidden.push(id);
        changed();
      };
      for (const [control, edge] of [[move, null], [left, 'left'], [right, 'right']]) {
        control.onpointerdown = event => start(event, id, edge);
        control.onkeydown = event => adjust(event, id, edge);
        if (edge) control.ondblclick = () => autoHeight(id);
      }
      return tile;
    }

    function reveal(id) {
      if (!tiles.has(id) || signal.aborted) return;
      // Shortcuts and validation can target a card hidden in the saved layout.
      if (focused) {
        focused = id;
        refresh();
        return;
      }
      if (state.hidden.includes(id)) {
        // Older presets and edits at a different breakpoint may have recorded
        // only visible rows. Restore omitted slots without moving saved rows.
        for (const [tracks, saved] of Object.entries(state.views)) {
          if (!saved.length || saved.some(row => row.id === id)) continue;
          const known = new Set(saved.map(row => row.id));
          const size = Number(tracks) === count ? width : {1:360, 6:720, 12:1200}[tracks];
          const natural = project(items, [], size);
          for (const [index, row] of natural.entries()) {
            if (known.has(row.id) || !state.hidden.includes(row.id)) continue;
            saved.splice(index, 0, {id:row.id, x:row.x ?? 0, w:row.w, height:null});
          }
        }
        state.hidden = state.hidden.filter(key => key !== id);
        changed();
        return;
      }
      refresh();
    }

    function controls() {
      const chips = [];
      const visible = [];
      let available = false;
      for (const item of tiles.values()) {
        item.inactive = item.node.hidden || item.node.style.display === 'none';
        item.option.hidden = item.option.disabled = item.inactive;
        if (!item.inactive) available = true;
      }
      if (!tiles.has(focused) || tiles.get(focused).inactive) focused = '';
      focusPicker.disabled = !available;
      focusPicker.hidden = editing;
      focusPicker.value = focused;
      toggle.hidden = Boolean(focused);
      exitFocus.hidden = !focused;
      host.classList.toggle('wb-focused', Boolean(focused));
      if (host.dataset.wbFocus !== focused) host.dataset.wbFocus = focused;
      for (const item of tiles.values()) {
        const {id, label, tile} = item;
        const hidden = focused ? id !== focused : state.hidden.includes(id);
        // Workflow fields use closest('[hidden]') to decide which values to submit.
        tile.classList.toggle('wb-hidden', hidden || item.inactive);
        if (item.inactive) continue;
        if (!hidden) { visible.push(item); continue; }
        if (focused) continue;
        const chip = button('wb-chip', label, '恢复' + label);
        chip.onclick = () => {
          reveal(id);
          tile.scrollIntoView({block: 'nearest'});
        };
        chips.push(chip);
      }
      shelf.replaceChildren(...chips);
      return visible;
    }

    function place(node, row) {
      node.style.left = row.x * stride + 'px';
      node.style.top = row.y + 'px';
      node.style.width = row.w * stride - GAP + 'px';
      node.style.height = row.h + 'px';
    }

    function paint(layout) {
      // Set all widths first so measuring natural heights costs one layout pass.
      for (const row of layout) {
        const {tile, body, node, size} = tiles.get(row.id);
        tile.style.width = row.w * stride - GAP + 'px';
        const fixed = row.height && !node.matches('details:not([open])');
        const label = row.w + ' / ' + count + ' 栏 · ' + (fixed ? row.height + ' px' : '自动高度');
        if (editing && size.textContent !== label) size.textContent = label;
        body.classList.toggle('wb-fixed', Boolean(fixed));
        body.style.height = fixed ? row.height + 'px' : '';
      }
      for (const row of layout) {
        const {bar, body, footer} = tiles.get(row.id);
        row.h = bar.offsetHeight + body.offsetHeight + footer.offsetHeight;
      }
      const height = pack(layout, count);
      host.style.height = height + 'px';
      for (const row of layout) {
        const {tile} = tiles.get(row.id);
        place(tile, row);
        if (drag?.active && drag.origin.id === row.id) place(preview, row);
      }
      return height;
    }

    function refresh() {
      if (signal.aborted) return;
      if (drag) finish(false, false);
      host.classList.toggle('wb-editing', editing);
      toggle.textContent = editing ? '完成布局' : '调整布局';
      toggle.title = toggle.textContent;
      toggle.setAttribute('aria-label', toggle.textContent);
      toggle.setAttribute('aria-pressed', String(editing));
      reset.hidden = presets.hidden = !editing;
      const visible = controls();
      width = host.clientWidth;
      if (!width) return;
      count = columns(width);
      stride = (width + GAP) / count;
      host.style.setProperty('--wb-step', stride + 'px');
      // The temporary projection never enters the per-breakpoint geometry or presets.
      rows = focused ? [{id:focused, x:0, w:count, height:null}] : project(visible, state.views[count] || [], width);
      paint(rows);
    }

    function commit(layout) {
      state.views[count] = mergeRows(state.views[count] || [], layout);
      changed();
    }

    function autoHeight(id) {
      if (!rows.some(row => row.id === id && row.height)) return;
      commit(rows.map(row => row.id === id ? {...row, height: null} : row));
    }

    function adjust(event, id, sizing) {
      const {key} = event;
      if (drag || !editing) return;
      const row = rows.find(item => item.id === id);
      const {body} = tiles.get(id);
      if (sizing && (key === 'Enter' || key === ' ')) {
        event.preventDefault();
        autoHeight(id);
        return;
      }
      const dx = Number(key === 'ArrowRight') - Number(key === 'ArrowLeft');
      const dy = Number(key === 'ArrowDown') - Number(key === 'ArrowUp');
      if (!dx && !dy) return;
      event.preventDefault();
      event.stopPropagation();
      if (sizing) {
        const next = resize(row, count, dx, dy * 2, body.offsetHeight, sizing);
        commit(resizedRows(rows, row, next));
        return;
      }
      const x = clamp(row.x + dx, 0, count - row.w);
      if (dx && x === row.x) return;
      let top = row.y;
      if (dy) {
        const lane = rows.filter(peer => overlap(row, peer));
        const neighbor = lane[lane.indexOf(row) + dy];
        if (!neighbor) return;
        top = neighbor.y;
      }
      commit(relocate(rows, row, x, top));
      tiles.get(id).tile.scrollIntoView({block: 'nearest'});
    }

    function scrollParent() {
      for (let node = host.parentElement; node; node = node.parentElement) {
        if (/^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return node;
      }
      return document.scrollingElement;
    }

    function start(event, id, sizing) {
      if (drag || !editing || event.button !== 0 || !event.isPrimary) return;
      const origin = rows.find(item => item.id === id);
      if (!origin) return;
      const control = event.currentTarget;
      const {body, tile} = tiles.get(id);
      const rect = tile.getBoundingClientRect();
      control.setPointerCapture(event.pointerId);
      drag = {origin, sizing, control, tile, pointerId: event.pointerId, bodyHeight: body.offsetHeight,
        grabX: event.clientX - rect.left, grabY: event.clientY - rect.top,
        x: event.clientX, y: event.clientY, scroller: scrollParent(), life: new AbortController()};
      const options = {signal: drag.life.signal};
      function track(e) {
        drag.x = e.clientX;
        drag.y = e.clientY;
        if (!drag.active && Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY) >= 4) {
          drag.active = true;
          tile.classList.add('wb-active');
          host.classList.add('wb-dragging');
        }
      }
      control.addEventListener('pointermove', e => {
        if (e.pointerId !== drag.pointerId) return;
        track(e);
        if (drag.active && !drag.frame) drag.frame = requestAnimationFrame(update);
      }, options);
      control.addEventListener('pointerup', e => {
        if (e.pointerId !== drag.pointerId) return;
        track(e);
        finish(true);
      }, options);
      for (const type of ['pointercancel', 'lostpointercapture']) {
        control.addEventListener(type, e => { if (e.pointerId === drag.pointerId) finish(false); }, options);
      }
      window.addEventListener('blur', () => finish(false), options);
      window.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }, {...options, capture: true});
    }

    function update() {
      drag.frame = 0;
      const {scroller, y} = drag;
      const bounds = scroller === document.scrollingElement ? {top: 0, bottom: window.innerHeight} : scroller.getBoundingClientRect();
      const velocity = Math.max(0, y - bounds.bottom + 54) - Math.max(0, bounds.top + 54 - y);
      if (velocity) {
        const previous = scroller.scrollTop;
        scroller.scrollTop += clamp(velocity / 3, -22, 22);
        if (scroller.scrollTop !== previous) drag.frame = requestAnimationFrame(update);
      }
      previewLayout();
    }

    function previewLayout() {
      const {origin, tile, sizing, grabX, grabY, bodyHeight} = drag;
      const rect = host.getBoundingClientRect();
      const left = drag.x - rect.left - grabX;
      const top = drag.y - rect.top - grabY;
      if (sizing) {
        const dx = Math.round(left / stride) - origin.x;
        const dy = Math.round((top - origin.y) / STEP);
        const next = resize(origin, count, dx, dy, bodyHeight, sizing);
        drag.layout = resizedRows(rows, origin, next);
      } else {
        const x = clamp(Math.round(left / stride), 0, count - origin.w);
        drag.layout = relocate(rows, origin, x, top);
      }
      const height = paint(drag.layout);
      if (!sizing) {
        const target = drag.layout.find(row => row.id === origin.id);
        const tx = clamp(left, 0, (count - origin.w) * stride) - target.x * stride;
        const ty = clamp(top, 0, Math.max(0, height - origin.h)) - target.y;
        tile.style.transform = 'translate(' + tx + 'px,' + ty + 'px)';
      }
    }

    function finish(accept, repaint = true) {
      const {control, tile, life, pointerId, frame, active} = drag;
      life.abort();
      cancelAnimationFrame(frame);
      if (control.hasPointerCapture(pointerId)) control.releasePointerCapture(pointerId);
      if (accept && active) previewLayout();
      const layout = drag.layout;
      drag = null;
      tile.style.transform = '';
      tile.classList.remove('wb-active');
      host.classList.remove('wb-dragging');
      if (accept && active) commit(layout);
      else if (repaint && (active || width !== host.clientWidth)) refresh();
    }

    function destroy() {
      if (signal.aborted) return;
      if (drag) finish(false, false);
      life.abort();
      observer.disconnect();
      visibility.disconnect();
      cancelAnimationFrame(frame);
      host.replaceChildren();
      host.style.height = '';
      host.style.removeProperty('--wb-step');
      host.classList.remove('wb-grid', 'wb-editing', 'wb-focused');
      delete host.dataset.wbFocus;
      toolbar.replaceChildren();
      toolbar.classList.remove('wb-tools');
      mounted.delete(host);
    }

    host.classList.add('wb-grid');
    toolbar.classList.add('wb-tools');
    toolbar.replaceChildren(toggle, help, reset, presets, focusPicker, exitFocus, shelf, notice);
    updatePresets();
    host.replaceChildren(...items.map(makeTile), preview, ruler);
    // Layout-only actions must not schedule the editor's delegated draft saves.
    for (const type of ['click', 'input', 'change']) {
      focusPicker.addEventListener(type, event => event.stopPropagation());
    }
    exitFocus.addEventListener('click', event => event.stopPropagation());
    focusPicker.onchange = () => {
      focused = focusPicker.value;
      refresh();
    };
    exitFocus.onclick = () => {
      focused = '';
      refresh();
      focusPicker.focus();
    };
    toggle.onclick = () => { editing = !editing; refresh(); };
    reset.onclick = () => {
      state.hidden = [];
      state.views = {};
      name.value = '';
      changed();
    };
    // Observe a zero-height ruler so a synchronous content reflow cannot retrigger itself.
    const observer = new ResizeObserver(() => {
      if (host.clientWidth !== width) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          // A scrollbar may appear while resizing. Keep this gesture on its original tracks.
          if (!drag || !host.clientWidth) refresh();
        });
      } else if (width && !drag) paint(rows);
    });
    const visibility = new MutationObserver(records => {
      if (records.some(record => record.attributeName === 'open') ||
          [...tiles.values()].some(({node, inactive}) => inactive !== (node.hidden || node.style.display === 'none'))) refresh();
    });
    observer.observe(ruler);
    for (const {node} of items) {
      observer.observe(node, {box: 'border-box'});
      visibility.observe(node, {attributes: true, attributeFilter: ['hidden', 'style', 'open']});
    }
    mounted.set(host, {key, get editing() { return editing; }, get focused() { return focused; }, destroy});
    refresh();
    return {destroy, reveal, refresh};
  }
})();
