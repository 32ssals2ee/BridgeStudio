/* 宿主/插件增强 UI（IIFE）：工作流整理元数据（K-15）与 ComfyUI 原生入口按钮（K-14）。 */
(function () {
  'use strict';
  function el(id) { return document.getElementById(id); }
  function call(path, opts) {
    return fetch(path, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, opts || {})).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok || data.ok === false) throw new Error((data.error && data.error.message) || ('请求失败：' + res.status));
        return data.data;
      });
    });
  }
  function post(path, body) {
    return call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  function notify(msg, ms) {
    if (typeof window.toast === 'function') window.toast(msg, ms);
  }
  var metaCache = {};
  var filterFav = false;
  var filterTag = '';
  function applyFilter() {
    var query = el('workflowSearch').value.trim().toLowerCase();
    var chips = document.querySelectorAll('#wfChips .chip');
    var count = 0;
    for (var i = 0; i < chips.length; i++) {
      var chip = chips[i];
      var meta = metaCache[chip.getAttribute('data-id')] || {};
      var show = !filterFav || !!meta.favorite;
      if (show && filterTag) show = (meta.tags || []).indexOf(filterTag) >= 0;
      if (show && query) show = (chip.dataset.id + ' ' + chip.textContent).toLowerCase().includes(query);
      chip.hidden = !show;
      if (show) count++;
    }
    el('wfNoMatch').hidden = !chips.length || count > 0;
    el('wfFavFilter').setAttribute('aria-pressed', String(filterFav));
    el('wfTagFilter').setAttribute('aria-pressed', String(!!filterTag));
  }
  async function refreshMeta() {
    try {
      var data = await call('/api/workflow/meta');
      metaCache = (data && data.meta) || {};
      decorateChips();
    } catch (e) { /* ignore */ }
  }
  function decorateChips() {
    var fav = el('wfFavToggle');
    var active = metaCache[window.state.wf];
    var favorite = !!(active && active.favorite);
    fav.setAttribute('aria-pressed', String(favorite));
    fav.title = favorite ? '取消收藏' : '收藏工作流';
    var chips = document.querySelectorAll('#wfChips .chip');
    var hasOrder = false;
    for (var i = 0; i < chips.length; i++) {
      var chip = chips[i];
      var id = chip.getAttribute('data-id');
      var meta = metaCache[id] || {};
      var old = chip.querySelector('.wf-fav-star');
      if (meta.favorite && !old) {
        var star = document.createElement('span');
        star.className = 'badge wf-fav-star';
        star.textContent = '★';
        chip.appendChild(star);
      } else if (!meta.favorite && old) {
        old.remove();
      }
      var title = [];
      if (meta.tags && meta.tags.length) title.push('标签：' + meta.tags.join('、'));
      if (meta.note) title.push('备注：' + meta.note);
      if (meta.cover) title.push('封面：' + meta.cover);
      if (meta.order != null) {
        title.push('排序：' + meta.order);
        hasOrder = true;
      }
      if (chip.dataset.baseTitle === undefined) {
        chip.dataset.baseTitle = chip.title;
        chip.dataset.baseIndex = String(i);
      }
      chip.title = title.join('\n') || chip.dataset.baseTitle;
    }
    if (hasOrder) {
      // Preserve the host order for ties, including after a second edit. Only move nodes
      // when needed because the same observer handles list rebuilds and selection changes.
      var ordered = Array.from(chips).sort(function (a, b) {
        var left = metaCache[a.dataset.id]?.order ?? Infinity;
        var right = metaCache[b.dataset.id]?.order ?? Infinity;
        return left === right ? a.dataset.baseIndex - b.dataset.baseIndex : left - right;
      });
      if (ordered.some((chip, index) => chip !== chips[index])) el('wfChips').replaceChildren(...ordered);
    }
    applyFilter();
  }
  function ensureControls() {
    var box = el('wfMetaTools');
    var filters = el('wfFilters');
    if (!box || !filters) return;
    var buttons = [
      ['wfFavToggle', '收藏工作流', async function () {
        var id = window.state && window.state.wf;
        if (!id) { notify('先选择工作流', 2500); return; }
        var cur = metaCache[id] || {};
        try {
          var res = await post('/api/workflow/meta', { workflow: id, changes: { favorite: !cur.favorite } });
          metaCache[id] = (res && res.meta) || {};
          decorateChips();
          notify(metaCache[id].favorite ? '已收藏工作流' : '已取消收藏');
        } catch (e) { notify(e.message, 4000); }
      }],
      ['wfTagsEdit', '编辑标签', async function () {
        var id = window.state && window.state.wf;
        if (!id) { notify('先选择工作流', 2500); return; }
        var cur = metaCache[id] || {};
        var raw = window.prompt('标签（用逗号分隔，留空清除）', (cur.tags || []).join('，'));
        if (raw === null) return;
        var tags = raw.split(/[,，]/).map(function (x) { return x.trim(); }).filter(Boolean);
        try {
          var res = await post('/api/workflow/meta', { workflow: id, changes: { tags: tags } });
          metaCache[id] = (res && res.meta) || {};
          decorateChips();
          notify('标签已保存');
        } catch (e) { notify(e.message, 4000); }
      }],
      ['wfNoteEdit', '编辑备注', async function () {
        var id = window.state && window.state.wf;
        if (!id) { notify('先选择工作流', 2500); return; }
        var cur = metaCache[id] || {};
        var raw = window.prompt('备注（留空清除）', cur.note || '');
        if (raw === null) return;
        try {
          var res = await post('/api/workflow/meta', { workflow: id, changes: { note: raw } });
          metaCache[id] = (res && res.meta) || {};
          decorateChips();
          notify('备注已保存');
        } catch (e) { notify(e.message, 4000); }
      }],
      ['wfDepsExport', '导出依赖清单', async function () {
        var id = window.state && window.state.wf;
        if (!id) { notify('先选择工作流', 2500); return; }
        try {
          var dep = await call('/api/workflow/dependencies?id=' + encodeURIComponent(id));
          var text = dep.text || '';
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            notify('依赖清单已复制（' + dep.node_count + ' 个节点）');
          } else {
            window.prompt('复制依赖清单', text);
          }
        } catch (e) { notify(e.message, 4000); }
      }],
      ['wfCoverEdit', '编辑封面', async function () {
        var id = window.state && window.state.wf;
        if (!id) { notify('先选择工作流', 2500); return; }
        var cur = metaCache[id] || {};
        var raw = window.prompt('封面路径或 URL（留空清除）', cur.cover || '');
        if (raw === null) return;
        try {
          var res = await post('/api/workflow/meta', { workflow: id, changes: { cover: raw.trim() } });
          metaCache[id] = (res && res.meta) || {};
          decorateChips();
          notify(raw.trim() ? '封面已保存' : '封面已清除');
        } catch (e) { notify(e.message, 4000); }
      }],
      ['wfOrderEdit', '设置排序', async function () {
        var id = window.state && window.state.wf;
        if (!id) { notify('先选择工作流', 2500); return; }
        var cur = metaCache[id] || {};
        var raw = window.prompt('排序值（0–100000 的整数，较小者靠前）', cur.order != null ? String(cur.order) : '');
        if (raw === null) return;
        var text = raw.trim();
        if (!/^\d+$/.test(text)) { notify('排序值必须是非负整数', 3000); return; }
        var order = parseInt(text, 10);
        if (order < 0 || order > 100000) { notify('排序值必须在 0 到 100000 之间', 3000); return; }
        try {
          var res = await post('/api/workflow/meta', { workflow: id, changes: { order: order } });
          metaCache[id] = (res && res.meta) || {};
          decorateChips();
          notify('排序已保存：' + order);
        } catch (e) { notify(e.message, 4000); }
      }],
      ['wfTrash', '移入回收站', async function () {
        var id = window.state && window.state.wf;
        if (!id) { notify('先选择工作流', 2500); return; }
        if (typeof window.confirm === 'function' && !window.confirm('将工作流「' + id + '」移入备份回收站？')) return;
        try {
          var res = await post('/api/workflow/trash', { id: id, confirm: true });
          if (res && res.deleted === false) {
            var refs = Array.isArray(res.references) ? res.references : [];
            notify('该工作流仍被引用（' + refs.length + ' 处），未移入回收站', 4000);
          } else {
            notify('已移入备份回收站');
            delete metaCache[id];
            var load = window.loadWorkflows;
            if (typeof load === 'function') await load();
            await refreshMeta();
          }
        } catch (e) { notify(e.message, 4000); }
      }],
      ['wfFavFilter', '只看收藏', function () {
        filterFav = !filterFav;
        applyFilter();
      }],
      ['wfTagFilter', '按标签筛选', async function () {
        var raw = window.prompt('按标签筛选（留空清除筛选）', filterTag);
        if (raw === null) return;
        filterTag = raw.trim();
        var btn = el('wfTagFilter');
        if (btn) btn.textContent = filterTag ? ('按标签筛选：' + filterTag) : '按标签筛选';
        applyFilter();
      }]
    ];
    buttons.forEach(function (spec) {
      if (spec[0] === 'wfFavToggle') {
        el(spec[0]).onclick = spec[2];
        return;
      }
      var btn = document.createElement('button');
      btn.type = 'button'; btn.id = spec[0]; btn.textContent = spec[1];
      btn.onclick = spec[2];
      var target = btn.id === 'wfTagFilter' || btn.id === 'wfFavFilter' ? filters : box;
      target.appendChild(btn);
    });
    el('workflowSearch').oninput = applyFilter;
    box.addEventListener('click', function (event) {
      if (event.target.tagName !== 'BUTTON') return;
      el('flowManage').open = false;
      el('flowManage').querySelector('summary').focus();
    });
    var chips = el('wfChips');
    if (chips && typeof MutationObserver === 'function') {
      new MutationObserver(decorateChips).observe(chips, {
        childList: true, subtree: true, attributeFilter: ['aria-pressed']
      });
    }
    applyFilter();
    refreshMeta();
  }
  async function addComfyButton() {
    var session = document.querySelector('.studioSession');
    if (!session || el('openComfyUIBtn')) return;
    var status;
    try { status = await call('/api/webui/status'); } catch (e) { return; }
    if (!status || !status.url) return;
    var btn = document.createElement('button');
    btn.id = 'openComfyUIBtn';
    btn.type = 'button';
    btn.className = 'hbtn';
    btn.title = '打开当前实例的 ComfyUI 原生界面与启动日志';
    btn.textContent = 'ComfyUI';
    btn.onclick = function () {
      if (window.bridgeNativeComfy === true && status.loopback) {
        window.open('/plugin/webui/#desktop', '_blank', 'noopener,noreferrer');
      } else if (!window.agentBridgePanels || !window.agentBridgePanels.open('webui')) {
        window.open('/plugin/webui/', '_blank', 'noopener,noreferrer');
      }
    };
    session.insertBefore(btn, el('comfyAction') || null);
  }
  function init() {
    if (el('wfChips') || el('flowBar')) ensureControls();
    addComfyButton();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
