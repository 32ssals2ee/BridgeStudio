/* 工作台命令面板。只在用户选择索引搜索时读取一批文本摘要。 */
(function (root, doc) {
  'use strict';
  function filterCommands(commands, query) {
    var text = String(query || '').trim().toLowerCase();
    var list = Array.isArray(commands) ? commands : [];
    if (!text) return list.slice();
    var words = text.split(/\s+/).filter(Boolean);
    return list.filter(function (cmd) {
      var hay = ((cmd.label || '') + ' ' + (cmd.group || '') + ' ' + (cmd.id || '')).toLowerCase();
      return words.every(function (w) { return hay.indexOf(w) >= 0; });
    });
  }
  function clickIf(id) {
    var node = doc && doc.getElementById ? doc.getElementById(id) : null;
    if (node && typeof node.click === 'function') { node.click(); return true; }
    return false;
  }
  function switchTab(tab) {
    var btn = doc && doc.querySelector ? doc.querySelector('[data-tab="' + tab + '"]') : null;
    if (btn && typeof btn.click === 'function') { btn.click(); return true; }
    return false;
  }
  function refreshCurrentPanel() {
    var frame = doc && doc.getElementById ? doc.getElementById('panelFrame') : null;
    if (frame && frame.src && frame.style && frame.style.display !== 'none') {
      try { frame.contentWindow.location.reload(); return true; } catch (e) { /* ignore */ }
    }
    var active = doc && doc.querySelector ? doc.querySelector('main > section.active') : null;
    if (active) {
      var refresh = active.querySelector('button[id*="Refresh"], button[id$="Refresh"], button[id*="Reload"]');
      if (refresh) { refresh.click(); return true; }
    }
    return false;
  }
  function staticCommands() {
    var out = [
      { id: 'nav-gen', group: '导航', label: '打开创作台', run: function () { switchTab('gen'); } },
      { id: 'nav-queue', group: '导航', label: '打开任务中心', run: function () { switchTab('queue'); } },
      { id: 'nav-gal', group: '导航', label: '打开图库', run: function () { switchTab('gal'); } },
      { id: 'open-settings', group: '导航', label: '打开设置', run: function () { clickIf('headerSettings'); } },
      { id: 'open-machine', group: '工具', label: '查看本机性能', run: function () { clickIf('machineTrigger'); } },
      { id: 'refresh-panel', group: '工具', label: '刷新当前面板', run: function () { refreshCurrentPanel(); } },
      { id: 'open-comfy', group: '工具', label: '打开 ComfyUI 原生界面', run: function () { var btn = doc && doc.querySelector ? doc.querySelector('[data-panel="webui"],[data-panel-id="webui"]') : null; if (btn) btn.click(); } }
    ];
    if (doc && doc.querySelectorAll) {
      var library = doc.querySelector('nav [data-panel="lora_hub"]');
      if (library) out.push({ id: 'nav-lora_hub', group: '导航', label: '打开 LoRA 模型库', run: function () { library.click(); } });
      var navs = doc.querySelectorAll('nav [data-tab]');
      for (var i = 0; i < navs.length; i++) {
        var tab = navs[i].getAttribute('data-tab');
        if (!tab || navs[i].hidden || out.some(function (c) { return c.id === 'nav-' + tab; })) continue;
        out.push({ id: 'nav-' + tab, group: '导航', label: '切换：' + (navs[i].textContent || tab).trim(), run: (function (t) { return function () { switchTab(t); }; })(tab) });
      }
      for (const chip of doc.querySelectorAll('#wfChips .chip')) {
        const id = chip.dataset.id;
        if (!id || chip.disabled) continue;
        out.push({id:'workflow-' + id, group:'工作流', label:chip.firstChild?.textContent || id, run() {
          if (chip.isConnected && !chip.disabled && chip.dataset.id === id && switchTab('gen')) chip.click();
        }});
      }
    }
    return out;
  }

  var ui = null, commands = [], filtered = [], index = 0;
  let search, request;

  function canSearch() {
    const panels = root.agentBridgePanels;
    return !doc.hidden && !root.BridgeSDK?.isAuthLost?.() && root.openIndexedImage && panels?.localAdmin?.() &&
      panels.list().some(panel => panel.id === 'intake');
  }

  function galleryMatches(term) {
    const matches = root.MediaShelf?.filenameMatches?.(term) || [];
    return matches.map(({label, run}) => ({group:'当前图库', label, run}));
  }

  function clearSearch() {
    request?.abort();
    request = search = null;
    ui.status.textContent = '';
  }

  async function searchIndex(term, page) {
    if (request || !canSearch()) return;
    const instance = doc.getElementById('instanceSel')?.value;
    if (page && (search !== page || page.instance !== instance)) return refilter();
    const budget = root.MediaShelf?.indexLimit?.(true);
    const limited = budget <= 4 || root.MimiPerformance?.snapshot()?.backgroundConcurrency === 1 || root.state?.sending;
    const limit = limited ? 24 : 160;
    const params = new URLSearchParams({view:'image', indexed_only:1, limit, filters:JSON.stringify({q:term})});
    if (page) {
      params.set('scope', page.scope);
      params.set('cursor', page.cursor);
    }
    const read = request = new AbortController();
    ui.status.textContent = '正在检索已索引图片…';
    filtered = page ? [] : galleryMatches(term);
    index = 0;
    renderList();
    try {
      const result = await root.BridgeSDK.api('/api/intake/assets?' + params, {signal:read.signal, cache:'no-store'});
      if (read.signal.aborted) return;
      if (!canSearch() || instance !== doc.getElementById('instanceSel')?.value) return refilter();
      if (result.indexed_only !== true || !result.scope || (page && page.scope !== result.scope) ||
          !Array.isArray(result.items) || result.items.length > 12 || !Number.isInteger(result.scanned) ||
          result.scanned < result.items.length || result.scanned > limit) throw Error('索引结果已变化，请重新搜索。');
      const current = search = {instance, scope:result.scope, cursor:result.next_cursor, scanned:(page?.scanned || 0)+result.scanned};
      filtered = page ? [] : galleryMatches(term);
      for (const row of result.items) {
        filtered.push({group:'已索引图片', label:row.slug || row.caption || row.resource_id, run() {
          if (canSearch() && instance === doc.getElementById('instanceSel')?.value) root.openIndexedImage(row, current.scope);
        }});
      }
      if (current.cursor) filtered.push({group:'索引', label:'继续查找更早的图片', keepOpen:true, run:()=>searchIndex(term, current)});
      ui.status.textContent = current.scanned ? '从新到旧已检索 ' + current.scanned + ' 张 · 本页匹配 ' + result.items.length + ' 张' :
        '图片索引中暂无图片，请到图库 → 索引管理 → 增量扫描 / 续扫。';
    } catch (error) {
      if (read.signal.aborted) return;
      if (!canSearch() || instance !== doc.getElementById('instanceSel')?.value) return refilter();
      ui.status.textContent = error.message || '无法读取图片索引';
      filtered = galleryMatches(term);
      filtered.push({group:'索引', label:'重新搜索', keepOpen:true, run:()=>searchIndex(term)});
    } finally {
      if (read === request) {
        request = null;
        renderList();
      }
    }
  }

  function close() {
    if (!ui || ui.overlay.style.display === 'none') return;
    clearSearch();
    ui.overlay.style.display = 'none';
    filtered = [];
    ui.list.replaceChildren();
    ui.input.value = '';
    ui.previousFocus?.focus({preventScroll:true});
    ui.previousFocus = null;
  }
  function renderList() {
    if (!ui) return;
    ui.list.replaceChildren();
    if (!filtered.length && !ui.status.textContent) {
      var empty = doc.createElement('div');
      empty.className = 'cp-empty';
      empty.textContent = '没有匹配的命令';
      ui.list.append(empty);
      return;
    }
    filtered.slice(0, 40).forEach(function (cmd, i) {
      var row = doc.createElement('div');
      row.className = 'cp-row' + (i === index ? ' on' : '');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', i === index ? 'true' : 'false');
      var group = doc.createElement('span');
      group.className = 'cp-group';
      group.textContent = cmd.group || '';
      var label = doc.createElement('span');
      label.textContent = cmd.label || cmd.id;
      row.append(group, label);
      row.onclick = function () { if (filtered[i] === cmd) runCommand(i); };
      ui.list.append(row);
      if (i === index) row.scrollIntoView?.({block:'nearest'});
    });
  }
  function refilter() {
    if (!ui) return;
    clearSearch();
    const term = ui.input.value.trim();
    filtered = filterCommands(commands, term).slice(0, 40);
    if (term) filtered.unshift(...galleryMatches(term));
    if (term && canSearch()) {
      filtered.splice(Math.min(3, filtered.length), 0, {group:'索引', label:'搜索已索引图片中的“' + term + '”',
        keepOpen:true, run:()=>searchIndex(term)});
    }
    filtered = filtered.slice(0,40);
    index = 0;
    renderList();
  }
  function runCommand(i) {
    var cmd = filtered[i];
    if (!cmd) return;
    if (!cmd.keepOpen) close();
    try { if (typeof cmd.run === 'function') cmd.run(); } catch (e) { /* 命令失败不影响界面 */ }
  }
  function ensureUI() {
    if (ui || !doc || !doc.createElement) return ui;
    var overlay = doc.createElement('div');
    overlay.className = 'cp-overlay';
    overlay.style.display = 'none';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', '命令面板');
    var box = doc.createElement('div');
    box.className = 'cp-box';
    var input = doc.createElement('input');
    input.type = 'search';
    input.className = 'cp-input';
    input.placeholder = '搜索命令、工作流、当前图库文件名或已索引图片…';
    input.maxLength = 256;
    input.setAttribute('aria-label', '搜索命令');
    var list = doc.createElement('div');
    list.className = 'cp-list';
    list.setAttribute('role', 'listbox');
    const status = doc.createElement('div');
    status.className = 'cp-empty';
    status.setAttribute('role','status');
    box.append(input, list, status);
    overlay.append(box);
    overlay.addEventListener('mousedown', function (ev) {
      if (ev.target === overlay) { ev.preventDefault(); close(); }
    });
    input.addEventListener('input', refilter);
    input.addEventListener('keydown', function (ev) {
      if (ev.isComposing) return;
      if (ev.key === 'ArrowDown') { ev.preventDefault(); index = Math.max(0, Math.min(filtered.length - 1, index + 1)); renderList(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); index = Math.max(0, index - 1); renderList(); }
      else if (ev.key === 'Enter') { ev.preventDefault(); runCommand(index); }
      else if (ev.key === 'Escape') { ev.preventDefault(); close(); }
    });
    doc.body.append(overlay);
    ui = { overlay, input, list, status };
    return ui;
  }
  function open() {
    if (ensureUI() === null) return;
    clearSearch();
    if (ui.overlay.style.display === 'none') ui.previousFocus = doc.activeElement;
    commands = staticCommands();
    const session = commands;
    if (typeof fetch === 'function') {
      fetch('/api/instances', { credentials: 'same-origin', cache: 'no-store' }).then(function (res) { return res.json(); }).then(function (payload) {
        var data = payload && payload.data ? payload.data : null;
        if (session !== commands || ui.overlay.style.display === 'none' || !Array.isArray(data?.instances)) return;
        data.instances.forEach(function (inst) {
          if (!inst || !inst.id) return;
          commands.push({
            id: 'instance-' + inst.id, group: '实例',
            label: '切换到实例：' + (inst.name || inst.id) + (inst.id === data.active ? '（当前）' : ''),
            run: function () {
              fetch('/api/instances', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'switch', id: inst.id })
              }).then(function (r) { if (r.ok) setTimeout(function () { location.reload(); }, 200); });
            }
          });
        });
        if (!search && !request && !ui.status.textContent) refilter();
      }).catch(function () { /* 忽略：仅静态命令可用 */ });
    }
    ui.overlay.style.display = 'flex';
    ui.input.value = '';
    filtered = commands.slice(0,40);
    index = 0;
    renderList();
    ui.input.focus();
  }
  if (root && typeof doc !== 'undefined' && doc && doc.addEventListener) {
    doc.addEventListener('visibilitychange', () => { if (doc.hidden) close(); });
    root.addEventListener?.('shelf:access', close);
    root.addEventListener?.('bridge:unauthorized', close);
    doc.getElementById?.('instanceSel')?.addEventListener?.('change', close);
    doc.addEventListener('keydown', function (ev) {
      if (ev.defaultPrevented || ev.repeat || ev.isComposing || doc.hidden) return;
      const action = root.GalleryShortcuts?.workbenchAction?.(ev) ??
        ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key?.toLowerCase() === 'k' ? 'palette' : '');
      if (!action || doc.querySelector?.('dialog[open],.setup-mask.on,.share-mask.on')) return;
      var target = ev.target;
      var tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
      if (target && target !== ui?.input && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].indexOf(tag) >= 0)) return;
      if (action !== 'palette') {
        if (target === ui?.input || !['gen','queue','gal'].includes(action)) return;
        ev.preventDefault();
        switchTab(action);
        return;
      }
      if (root.matchMedia && root.matchMedia('(max-width: 720px)').matches) return;
      ev.preventDefault();
      if (ui && ui.overlay.style.display !== 'none') close(); else open();
    });
  }
  root.BridgeCommandPalette = { filterCommands: filterCommands, staticCommands: staticCommands, open: open, close: close };
})(typeof window !== 'undefined' ? window : globalThis, typeof document !== 'undefined' ? document : undefined);
