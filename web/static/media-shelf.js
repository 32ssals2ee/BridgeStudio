/* Main gallery. All reads and writes go through the host, never through a library path. */
(function (win, doc) {
  'use strict';
  const el = id => doc.getElementById(id);
  const box = el('shelfLightbox');
  const tab = box?.dataset.standalone ? null : el('tab-gal'), grid = tab && el('gal');
  if (!box || (tab && !grid)) return;
  const base = '/api/gallery/', limit = 48, maxBatch = 100;
  const key = ({scope, relative, trash_id}) => JSON.stringify(
    trash_id == null ? [scope, relative] : [scope, relative, trash_id]);
  const ref = ({scope, relative, version, trash_id}) => ({scope, relative, version,
    ...(trash_id != null ? {trash_id} : {})});
  const hasId = value => typeof value === 'string' && !!value.trim();
  const versioned = item => item.kind !== 'json' && !item.external &&
    hasId(item.scope) && hasId(item.relative) && hasId(item.version);
  const read = (name, args, signal) => api(base + name + (args ? '?' + new URLSearchParams(args) : ''),
    {cache:'no-store', signal});
  const selected = new Map(), errors = new Map(), cards = new Map(), loaded = new Map();
  let rowsInstance = '';
  let firstOffset = 0, resume;
  let rows = [], sources = [], count = 0, offset = 0, more = false, trash = false;
  let initialized = false, legacy = false, first = true, annotations = false;
  let listRequest, detailRequest, busy = false, refreshDue = false, filterKey = '', snapshot = '';
  let filling, resumeFill = false, thumbnailMedium, deferredOrder = false;
  let recentWatch, watchFactory, outputDue = false, outputTimer;
  let session, current, preview, zoom = 1, tagTimer, confirmState = null;
  let viewer;
  const FALLBACK_SHORTCUTS = {Numpad4: 'prev', Numpad6: 'next', Numpad8: 'zoomIn', Numpad2: 'zoomOut', Delete: 'delete'};
  function shortcutAction(event) {
    const api = win.GalleryShortcuts;
    if (api && typeof api.actionForEvent === 'function') return api.actionForEvent(event);
    if (event.ctrlKey || event.altKey || event.metaKey) return '';
    const code = event.code || (typeof event.key === 'string' ? event.key : '');
    return FALLBACK_SHORTCUTS[code] || '';
  }
  function shortcutLabel(id) {
    const api = win.GalleryShortcuts;
    if (api && typeof api.displayFor === 'function') {
      const text = api.displayFor(id);
      return text === '未设置' ? '' : text;
    }
    return {prev: '小键盘 ←', next: '小键盘 →', zoomIn: '小键盘 ↑', zoomOut: '小键盘 ↓', delete: 'Delete'}[id] || '';
  }
  function applyShortcutTitles() {
    if (tab) for (const choice of el('shelfScores').children) {
      if (choice.value === '0') continue;
      const shortcut = shortcutLabel('rate' + choice.value);
      choice.title = '评 ' + choice.value + ' 分' + (shortcut ? '（' + shortcut + '）' : '');
      choice.setAttribute('aria-label', choice.title);
    }
    for (const [id, action, base] of [
      ['shelfPrev', 'prev', '上一项'], ['shelfNext', 'next', '下一项'],
      ['shelfZoomIn', 'zoomIn', '放大'], ['shelfZoomOut', 'zoomOut', '缩小'],
      ['shelfZoomReset', 'zoomReset', '适应窗口'], ['shelfDetailRecycle', 'delete', '移入回收站'],
    ]) {
      const node = el(id), key = shortcutLabel(action);
      if (node) node.title = key ? `${base}（${key}）` : base;
    }
  }
  function confirmParts() {
    return {box: el('shelfConfirm'), text: el('shelfConfirmText'), ok: el('shelfConfirmOk'), cancel: el('shelfConfirmCancel')};
  }
  function closeConfirm(accepted) {
    if (!confirmState) return;
    const pending = confirmState; confirmState = null;
    for (const node of pending.inert || []) {
      try { node.removeAttribute('inert'); } catch (_) { /* detached */ }
    }
    confirmParts().box.hidden = true;
    const restore = pending.restore;
    pending.resolve(!!accepted);
    if (restore && typeof restore.focus === 'function') { try { restore.focus(); } catch (_) {} }
  }
  function askRecycle(item) {
    if (!item || busy || listRequest || !versioned(item) || item.trash_id != null) return Promise.resolve(false);
    if (confirmState) closeConfirm(false);
    const parts = confirmParts();
    parts.text.textContent = `将「${label(item)}」移入回收站？按回车确认，Esc 取消。`;
    parts.box.hidden = false;
    const inert = [];
    const view = parts.box.parentElement;
    if (view) for (const child of view.children) {
      if (child === parts.box || typeof child.setAttribute !== 'function') continue;
      child.setAttribute('inert', ''); inert.push(child);
    }
    const previous = doc.activeElement;
    return new Promise(resolve => {
      confirmState = {item, resolve, restore: previous && typeof previous.focus === 'function' ? previous : null, inert};
      parts.ok.onclick = () => closeConfirm(true);
      parts.cancel.onclick = () => closeConfirm(false);
      if (typeof parts.ok.focus === 'function') parts.ok.focus();
    });
  }
  const message = err => err?.message || String(err || '操作未完成');
  const active = () => tab?.classList.contains('active') && !tab.closest('main')?.hidden;
  let generating = false, away = false, outputRevision;
  const instance = el('instanceSel') || {value:''};
  let loadEnabled = false, loadDirty = false, loadInstance, loadTimer, loadRequest, loadUnknown = false;
  let performancePolicy = win.MimiPerformance?.snapshot();
  function indexLimit(foreground = false) {
    if (doc.hidden || away || performancePolicy?.visible === false || performancePolicy?.backgroundConcurrency === 0 || win.state?.sending) return 0;
    if (filling && !foreground) return 0;
    if (generating || loadRequest || (loadInstance && loadInstance === instance.value)) return foreground ? 1 : 0;
    return loadUnknown || performancePolicy?.backgroundConcurrency === 1 ? 4 : 200;
  }
  const wakeIndex = () => win.dispatchEvent(new CustomEvent('shelf:ready', {}));
  function outputChanged() {
    win.dispatchEvent(new CustomEvent('shelf:outputchange', {}));
  }
  win.addEventListener('mimi:performance', ({detail}) => { performancePolicy = detail; syncWatch(); wakeIndex(); });
  win.addEventListener('pageshow', () => {
    if (!away) return;
    away = false;
    checkResourceLoad();
    resumeWindow();
    wakeIndex();
  });
  win.addEventListener('mimi:taskstatus', ({detail}) => {
    if (typeof detail?.active !== 'boolean' || generating === detail.active) return;
    generating = detail.active;
    if (!generating && !detail.error) outputChanged();
    if (!generating) refreshOutput();
    wakeIndex();
  });
  // Use the workspace's authorized discovery. A panel event supersedes an older status read.
  const mayReadLoad = () => loadEnabled && win.agentBridgePanels?.localAdmin() && instance.value && !doc.hidden && !away;
  function stopLoadRead() {
    clearTimeout(loadTimer);
    loadRequest?.abort();
    loadRequest = null;
    loadDirty = false;
  }
  function setResourceLoad(detail) {
    if (!detail?.instance || detail.instance !== instance.value || typeof detail.active !== 'boolean') return false;
    stopLoadRead();
    loadUnknown = false;
    loadInstance = detail.active ? detail.instance : null;
    if (loadInstance && mayReadLoad()) loadTimer = setTimeout(checkResourceLoad, 30000);
    wakeIndex();
    return true;
  }
  async function checkResourceLoad() {
    if (!mayReadLoad() || loadRequest) return;
    clearTimeout(loadTimer);
    const request = loadRequest = new AbortController();
    const expected = instance.value;
    const deadline = setTimeout(() => request.abort(), 8000);
    try {
      const detail = await api('/api/resource-load',{signal:request.signal});
      if (loadRequest !== request || expected !== instance.value) return;
      if (loadDirty) return;
      if (!setResourceLoad(detail)) throw Error('资源负载与当前实例不匹配');
    } catch (error) {
      if (loadRequest !== request) return;
      if ([401,403,404].includes(error.status)) return resourceLoad(false);
      loadUnknown = true;
      if (loadInstance === expected && mayReadLoad()) {
        loadTimer = setTimeout(checkResourceLoad, 30000);
      } else loadInstance = null;
      console.warn('无法核对资源负载，已限制索引负载。', error.message);
    } finally {
      clearTimeout(deadline);
      if (loadRequest === request) {
        loadRequest = null;
        if (loadDirty) {
          loadDirty = false;
          checkResourceLoad();
        }
        wakeIndex();
      }
    }
  }
  function refreshResourceLoad() {
    if (!mayReadLoad()) return;
    if (loadRequest) { loadDirty = true; return; }
    checkResourceLoad();
  }
  const watchInstance = new win.MutationObserver(refreshResourceLoad);
  function resourceLoad(enabled) {
    if (enabled && loadEnabled) return refreshResourceLoad();
    if (!enabled && !loadEnabled) return;
    if (loadEnabled) watchInstance.disconnect();
    stopLoadRead();
    loadEnabled = enabled;
    loadInstance = null;
    loadUnknown = false;
    if (enabled) {
      watchInstance.observe(instance, {childList:true});
      checkResourceLoad();
    }
    wakeIndex();
  }
  doc.addEventListener('change', event => {
    if (event.target === instance) {
      rowsInstance = '';
      if (session) close();
      resourceLoad(false);
      if (filling || recentWatch) leave();
    }
  });
  win.addEventListener('mimi:resourceload', ({detail}) => {
    if (loadEnabled && win.agentBridgePanels?.localAdmin()) setResourceLoad(detail);
  });
  const label = item => item.name || item.relative?.split('/').pop() || '未命名作品';
  const canMark = item => !trash && !item.external && item.scope && item.relative &&
    annotations && typeof win.BridgeAnnotations?.mount === 'function';
  function node(tag, cls, text) {
    const out = doc.createElement(tag);
    if (cls) out.className = cls;
    if (text != null) out.textContent = text;
    return out;
  }
  function button(text, title, action) {
    const out = node('button', 'ms-button', text);
    out.type = 'button'; out.title = title; out.setAttribute('aria-label', title);
    out.onclick = action;
    return out;
  }
  function status(text, error = false) {
    const out = el('shelfNotice');
    out.title = ''; out.textContent = text; out.classList.toggle('ms-error', error);
  }
  function detailStatus(text, error = false) {
    const out = el('shelfDetailStatus');
    out.textContent = text; out.classList.toggle('ms-error', error);
  }
  function info(item) {
    const size = Number(item.size), date = new Date(item.mtime * 1000);
    return [size >= 1048576 ? (size / 1048576).toFixed(1) + ' MB' : size > 0 ? Math.ceil(size / 1024) + ' KB' : '',
      item.mtime && Number.isFinite(+date) ? date.toLocaleDateString('zh-CN') : ''].filter(Boolean).join(' · ');
  }
  function validMedia(url) {
    if (!url) return '';
    if (/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(url)) return url;
    try {
      const parsed = new URL(url, location.href);
      if (['http:', 'https:'].includes(parsed.protocol) && parsed.origin === location.origin) return url;
      if (parsed.protocol === 'blob:') return url;
    } catch (_) { /* No navigable fallback for malformed media. */ }
    return '';
  }
  const originals = new WeakMap();
  function media(item, large, index, position) {
    if (item.kind === 'json') return node('span','ms-json',large ? item.relative : '{ JSON }');
    const video = item.kind === 'video';
    const out = node(video ? 'video' : 'img', large ? 'ms-original' : 'ms-thumb');
    if (video) {
      out.muted = out.defaultMuted = out.playsInline = true;
      out.setAttribute('muted', ''); out.setAttribute('playsinline', '');
      out.controls = large; out.loop = !large; out.preload = 'metadata';
    } else {
      out.alt = label(item); out.loading = large ? 'eager' : 'lazy'; out.decoding = 'async';
    }
    const url = validMedia(item.url);
    const thumb = validMedia(item.thumb);
    const graded = !video && thumb.startsWith(base + 'thumb?');
    const preview = graded ? thumb + '&size=' + (large ? 640 : 320) :
      validMedia(large ? item.preview : item.thumb);
    out.onerror = () => {
      out.hidden = true;
      if (out.parentNode) out.parentNode.dataset.unavailable = large && preview && url ?
        '预览不可用，点 1:1 查看原图' : '无法预览';
    };
    if (url && video && !large && visibility) out.dataset.src = url;
    else if (!video && preview) {
      if (large) originals.set(out, {url});
      else if (graded) {
        // Keep the card's background and accessible button label until decode succeeds.
        out.style.opacity = '0';
        out.onload = () => { out.style.opacity = ''; };
      }
      const queue = graded ? {
        get slots() { return thumbnailMedium === 'ssd' && indexLimit(true) > 4 ? 4 : 2; },
        index:index ?? 0, first:!!filling && index < limit, position,
        ref:position && versioned(item) ? ref(item) : undefined
      } : null;
      win.ShelfGrid.image(out, preview, large, queue);
    } else if (url && item.checkSource) {
      const controller = new AbortController();
      disposers.set(out, () => controller.abort());
      item.checkSource(controller.signal).then(() => {
        if (!controller.signal.aborted) out.src = url;
      }, () => out.onerror?.());
    } else if (url) out.src = url;
    else out.hidden = true;
    return out;
  }
  // Binding is per element (not per reusable stage). The integrator owns temporary blob URLs.
  const disposers = new WeakMap();
  function drag(out, item) {
    if (typeof win.bindShelfDrag !== 'function') return;
    const dispose = win.bindShelfDrag(out, item, () => item.external ? [] : [...selected.values()]);
    if (typeof dispose === 'function') disposers.set(out, dispose);
  }
  function stopPreview() {
    if (!preview) return;
    preview.pause(); try { preview.currentTime = 0; } catch (_) {} preview = null;
  }
  function prime(video) {
    if (!video.dataset.src) return;
    video.src = video.dataset.src; delete video.dataset.src;
  }
  const visibility = typeof win.IntersectionObserver === 'function' ? new win.IntersectionObserver(entries => {
    for (const {target, isIntersecting} of entries) {
      if (isIntersecting && target.isConnected) prime(target);
      else if (target === preview) stopPreview();
    }
  }) : null;
  function release(out) {
    if (!out) return;
    disposers.get(out)?.(); disposers.delete(out);
    if (out.tagName === 'IMG') {
      out.onerror = out.onload = null;
      originals.delete(out);
      win.ShelfGrid.release(out);
    }
    if (out.tagName === 'VIDEO') {
      if (out === preview) stopPreview();
      visibility?.unobserve(out); out.pause(); out.onerror = null; out.removeAttribute('src'); out.load();
    }
  }
  function hover(frame, video) {
    visibility?.observe(video);
    frame.onpointerenter = event => {
      if (selecting || event.pointerType === 'touch' || box.open || doc.hidden || !active()) return;
      stopPreview(); prime(video); preview = video; video.muted = true;
      video.play()?.catch(() => { /* Native controls are available in the lightbox. */ });
    };
    frame.onpointerleave = frame.onpointercancel = () => { if (preview === video) stopPreview(); };
  }
  function favoriteButton(item) {
    const star = button('', '收藏', () => favorite(item, !item.favorite));
    star.classList.add('ms-star');
    paintStar(star, item);
    return star;
  }
  function paintStar(star, item) {
    star.textContent = item.favorite ? '★' : '☆';
    star.title = item.favorite ? '取消收藏' : '收藏';
    star.setAttribute('aria-label', star.title); star.setAttribute('aria-pressed', String(!!item.favorite));
  }
  function mountNotes(host, item, badge) {
    if (!canMark(item)) return false;
    const notes = win.BridgeAnnotations;
    const options = {
      type:'gallery', id:notes.key(item.scope, item.relative), title:label(item), badge,
      getText:() => ['positive','negative'].map(k => effective(item, k)).filter(Boolean).join('\n')
    };
    if (versioned(item) && !badge) {
      options.getFavorite = () => !!item.favorite;
      options.onFavorite = async enabled => {
        if (!await favorite(item, enabled)) throw new Error(errors.get(key(item)) || '收藏未完成');
        return !!item.favorite;
      };
    }
    if (item.annotation) options.item = {...item.annotation, favorite:!badge && item.favorite};
    try { notes.mount(host, options); }
    catch (_) { host.replaceChildren(); return false; }
    return true;
  }
  function paintDetailFavorite(item) {
    const notes = el('shelfDetailNotes');
    if (!notes || typeof notes.querySelectorAll !== 'function') return;
    for (const button of notes.querySelectorAll('button')) {
      if (button.classList?.contains('ms-star')) { paintStar(button, item); continue; }
      const pressed = button.getAttribute && button.getAttribute('aria-pressed');
      if (pressed == null || (button.textContent !== '★' && button.textContent !== '☆')) continue;
      button.textContent = item.favorite ? '★' : '☆';
      button.title = item.favorite ? '取消收藏' : '收藏';
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-pressed', String(!!item.favorite));
    }
  }
  function toggleFavoriteCurrent() {
    const item = current;
    if (!item || busy || !versioned(item)) return;
    const notes = el('shelfDetailNotes');
    const buttons = notes && typeof notes.querySelectorAll === 'function' ? [...notes.querySelectorAll('button')] : [];
    const star = buttons.find(button => {
      const pressed = button.getAttribute && button.getAttribute('aria-pressed');
      return pressed != null && (button.textContent === '★' || button.textContent === '☆');
    });
    if (star && typeof star.click === 'function' && !star.disabled) { star.click(); return; }
    void favorite(item, !item.favorite);
  }
  async function recycleCurrent() {
    const item = current;
    if (!item || busy || listRequest) return;
    if (!versioned(item) || item.trash_id != null) { detailStatus('当前作品不可移入回收站', true); return; }
    const accepted = await askRecycle(item);
    if (!accepted || current !== item) return;
    const ok = await runBatch('recycle', [item], {confirmed: true});
    if (!ok && current === item) detailStatus(errors.get(key(item)) || '移入回收站未完成', true);
  }
  function paintRating(item) {
    const score = item.rating || 0;
    const card = cards.get(key(item));
    if (card?.score && sameVersion(item, card.item)) {
      card.score.textContent = score ? score + ' 分' : '';
      card.score.hidden = !score;
    }
    if (!sameVersion(item, current) || session?.external) return;
    el('shelfScore').textContent = score ? score + ' 分' : '未评分';
    el('shelfPosition').dataset.rating = el('shelfScore').textContent;
    for (const choice of el('shelfScores').children) {
      choice.setAttribute('aria-pressed', String(Number(choice.value) === score));
    }
  }
  async function rateCurrent(rating) {
    const item = current, visit = session, request = detailRequest;
    if (!tab || !item || !visit || visit.external || pair || item.previewOnly || !versioned(item) || visit.instance !== instance.value ||
        item.trash_id != null || busy || listRequest || !el('shelfReroll').hidden) return;
    const advance = rating && el('shelfAutoNext').checked;
    const next = advance && visit.items[visit.index + 1];
    const ok = await runBatch('rate', [item], {rating, instance:visit.instance});
    if (!ok || visit !== session || current !== item || request !== detailRequest || visit.instance !== instance.value) return;
    if (next && visit.items[visit.index + 1] === next) await show(visit.index + 1);
    else if (advance && !next) detailStatus('已评 ' + rating + ' 分 · 已到本组最后一项');
    else detailStatus(rating ? '已评 ' + rating + ' 分' : '已清除评分');
  }
  if (tab) for (const score of [1, 2, 3, 4, 5, 0]) {
    const title = score ? '评 ' + score + ' 分' : '清除评分';
    const choice = button(score || '清除', title, () => rateCurrent(score));
    choice.value = String(score);
    el('shelfScores').append(choice);
  }
  function runShortcut(id) {
    if (!session) return false;
    if (id === 'fullscreen') { fullscreen(!immersive); return true; }
    if (pair && !['zoomIn','zoomOut','zoomReset','close'].includes(id)) return false;
    if (id === 'prev') { if (session.index > 0) void show(session.index - 1); return true; }
    if (id === 'next') { if (session.index < session.items.length - 1) void show(session.index + 1); return true; }
    if (id === 'zoomIn' || id === 'zoomOut' || id === 'zoomReset') {
      if (el('shelfZoom').hidden) return false;
      el(id === 'zoomIn' ? 'shelfZoomIn' : id === 'zoomOut' ? 'shelfZoomOut' : 'shelfZoomReset').click();
      return true;
    }
    if (current?.previewOnly && ['favorite','delete'].includes(id)) return false;
    if (/^rate[1-5]$/.test(id)) { void rateCurrent(Number(id.at(-1))); return true; }
    if (id === 'favorite') { toggleFavoriteCurrent(); return true; }
    if (id === 'delete') { void recycleCurrent(); return true; }
    if (id === 'close') { escape(); return true; }
    return false;
  }
  let selecting = false, bulkOpen = false, restoreTools = false, marquee = null;
  let failedPrompts;
  const results = el('shelfResults');
  const view = tab && win.ShelfGrid({grid, scroller:results, create:createCard,
    dispose(figure, item) {
      const id = key(item);
      release(cards.get(id)?.media);
      cards.delete(id);
    },
    nearEnd() { if (more && !marquee && active()) void load(false); },
    nearStart() { if (firstOffset && !marquee && active()) void load(false, null, true); }
  });
  const stackButton = el('shelfStacks');
  const stackKey = origin => 'mimi.gallery.stacks.v1.' + origin;
  let stackOwner, stackMode = false, stacks, stackView;
  const displayed = () => stackView?.visible ?? rows;
  function restoreStacks(origin) {
    if (stackOwner === origin) return;
    stackOwner = origin;
    stacks = null;
    try { stackMode = win.localStorage?.getItem(stackKey(origin)) === '1'; }
    catch { stackMode = false; }
  }
  function saveStacks(enabled) {
    stackMode = enabled;
    try { localStorage.setItem(stackKey(stackOwner), enabled ? '1' : '0'); }
    catch { status('堆叠设置仅在本页生效。'); }
  }
  function pageAnchor() {
    const anchor = view.anchor();
    if (!anchor || !stackView) return anchor;
    return {...anchor, index:rows.indexOf(stackView.visible[anchor.index])};
  }
  function regroup(anchor, appending = false) {
    const item = anchor && rows[anchor.index];
    const previous = stackView;
    stackView = stackMode && !trash && stacks ? stacks.groupRows(rows, versioned) : null;
    const visible = displayed();
    // Keep mounted thumbnails when a page merely extends the existing stacks.
    if (appending && previous && stackView && previous.visible.every((row, i) =>
      visible[i] === row && previous.covers.has(row) === stackView.covers.has(row))) {
      view.append(visible.slice(previous.visible.length));
      return;
    }
    const cover = stackView?.hidden.get(item) || item;
    view.set(visible, item ? {...anchor, index:visible.indexOf(cover)} : 0);
  }
  function toggleGroup(item) {
    const group = stackView?.covers.get(item);
    if (busy || listRequest || !group || stackOwner !== instance.value) return;
    const anchor = pageAnchor();
    if (!stacks.toggle(group)) status('展开状态仅在本页生效。');
    regroup(anchor);
    summary();
    cards.get(key(item))?.toggle?.focus({preventScroll:true});
  }
  if (stackButton) stackButton.onclick = () => {
    if (busy || listRequest || trash || !active()) return;
    restoreStacks(instance.value);
    if (!stackMode) return refreshMetadata({enableStacks:true, edited:true, keepFailures:true});
    const anchor = pageAnchor();
    saveStacks(false);
    regroup(anchor);
    summary();
  };
  function showTools(show) {
    el('shelfTools').hidden = !show;
    el('shelfToolsToggle').setAttribute('aria-expanded', String(show));
  }
  const menu = el('shelfMenu'), trigger = el('shelfMoreTools');
  const menuOpen = () => menu?.hidePopover && menu.matches(':popover-open');
  function anchorMenu() {
    const r = trigger.getBoundingClientRect();
    menu.style.setProperty('--menu-top', Math.round(r.bottom + 6) + 'px');
    menu.style.setProperty('--menu-right', Math.round(win.innerWidth - r.right) + 'px');
  }
  menu?.addEventListener?.('beforetoggle', e => { if (e.newState === 'open') anchorMenu(); });
  menu?.addEventListener?.('click', e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    menu.hidePopover?.();
    if (btn.id === 'shelfTrash') showTools(false);
  }, true);
  win.addEventListener('resize', () => { if (menuOpen()) anchorMenu(); });
  if (tab) {
    el('shelfToolsToggle').onclick = () => showTools(el('shelfTools').hidden);
    el('shelfBatchToggle').onclick = () => { bulkOpen = !bulkOpen; syncSelection(); };
    el('shelfSelectMode').onclick = () => setSelecting(!selecting);
  }
  function setSelecting(value) {
    if (busy) return;
    finishMarquee(false);
    if (selecting !== value) {
      if (value) {
        restoreTools = !el('shelfTools').hidden;
        showTools(false);
      } else if (restoreTools) showTools(true);
    }
    selecting = value;
    bulkOpen = false;
    if (!value) selected.clear();
    stopPreview();
    syncSelection();
    if (!value && outputDue) scheduleOutput();
  }
  function syncCard(card, id) {
    const mode = selecting || trash;
    const checked = !!sameVersion(card.item, selected.get(id));
    card.check.hidden = !mode || !versioned(card.item);
    if (card.frame && versioned(card.item)) {
      card.frame.title = (mode ? '选择 ' : '查看 ') + label(card.item);
      card.frame.setAttribute('aria-label',card.frame.title);
      if (mode) card.frame.setAttribute('aria-pressed',String(checked));
      else card.frame.removeAttribute('aria-pressed');
    }
    card.check.checked = checked; card.check.disabled = busy || !versioned(card.item);
    card.figure.classList.toggle('ms-selected', card.check.checked);
    card.error.textContent = selected.has(id) && !checked ? '原选择已换版，请重新选择' : errors.get(id) || '';
    if (card.star) card.star.disabled = busy;
    if (card.restore) card.restore.disabled = busy;
    const group = stackView?.covers.get(card.item);
    if (group) {
      if (!card.toggle) {
        card.toggle = button('', '同批图片 · 仅统计已加载的作品', () => toggleGroup(card.item));
        card.toggle.className = 'ms-stack-toggle';
        card.figure.append(card.toggle);
      }
      card.toggle.setAttribute('aria-expanded', String(group.expanded));
      const picked = selecting && !group.expanded && group.items.filter(item => sameVersion(item, selected.get(key(item)))).length;
      card.toggle.disabled = busy || !!listRequest;
      card.toggle.textContent = (group.expanded ? '收起' : '展开') + ' · ' + group.items.length + ' 张' +
        (picked ? ' · 已选 ' + picked : '');
      card.toggle.setAttribute('aria-label', card.toggle.textContent + '，同批图片');
    } else if (card.toggle) {
      card.toggle.remove();
      card.toggle = null;
    }
    card.error.title = card.error.textContent;
  }
  function syncSelection() {
    if (failedPrompts && failedPrompts.origin !== instance.value) selected.clear();
    if (failedPrompts && !sameSelection(failedPrompts.refs)) {
      for (const item of failedPrompts.refs) {
        if (!sameVersion(item, selected.get(key(item)))) errors.delete(key(item));
      }
      failedPrompts = null;
    }
    const mode = selecting || trash;
    if (stackButton) {
      stackButton.disabled = busy || !!listRequest;
      stackButton.setAttribute('aria-pressed', String(stackMode));
    }
    el('shelfInspire').disabled = busy || !!listRequest || !!filling || !!inspiration || mode;
    el('shelfSelectHelp').textContent = (selected.size === 1 ? '再选一张图片即可对比' : '点图或拖框选择') + ' · Alt 或长按拖出';
    el('shelfExport').hidden = trash;
    grid.classList.toggle('ms-selecting', mode);
    el('shelfSelectMode').hidden = trash;
    el('shelfSelectMode').disabled = busy;
    el('shelfSelectMode').textContent = selecting ? '退出选择' : '选择';
    el('shelfSelectMode').setAttribute('aria-pressed', String(selecting));
    el('shelfSelection').hidden = !mode;
    el('shelfSelectHelp').hidden = trash;
    el('shelfBatchMove').hidden = trash;
    el('shelfBatchMove').disabled = busy || !!listRequest || !selected.size;
    el('shelfBatchToggle').hidden = trash;
    el('shelfBatchToggle').setAttribute('aria-expanded', String(bulkOpen));
    el('shelfClearSelection').disabled = busy || !selected.size;
    el('shelfMoveFolder').hidden = trash || el('shelfSource').value === '*';
    el('shelfMoveFolder').disabled = busy || !!listRequest || !snapshot;
    el('shelfCompare').hidden = trash;
    el('shelfCompare').disabled = busy || (selecting && (selected.size !== 2 ||
      [...selected.values()].some(item => item.kind !== 'image')));
    el('shelfCompare').textContent = '双图对比' + (selected.size ? ' · ' + selected.size : '');
    el('shelfCompare').classList.toggle('primary', selected.size === 2 && !el('shelfCompare').disabled);
    el('shelfFileTools').hidden = trash;
    for (const [id, card] of cards) syncCard(card, id);
    el('shelfBulkBar').hidden = !mode || !(trash || bulkOpen);
    el('shelfSelectedCount').textContent = `已选 ${selected.size} / ${maxBatch}`;
    const visible = displayed();
    el('shelfSelectAll').disabled = busy || !visible.some(versioned);
    const all = selected.size && (selected.size === maxBatch || visible.every(i => !versioned(i) || sameVersion(i, selected.get(key(i)))));
    el('shelfSelectAll').textContent = all ? '取消全选' : stackView ? '全选已展示' : '全选已加载';
    el('shelfBatchRestore').hidden = !trash;
    el('shelfNormalActions').hidden = trash;
    el('shelfBulkBar').disabled = busy || !!listRequest || !selected.size;
    el('shelfBatchTags').hidden = !annotations;
    el('shelfTagControls').hidden = !annotations;
    el('shelfDetailRecycle').disabled = busy || !!listRequest;
    el('shelfRate').disabled = busy || !!listRequest;
    el('shelfFilters').disabled = busy;
    el('shelfDateReset').disabled = busy;
    el('shelfSourceRemove').disabled = !sources.some(s => s.scope === el('shelfSource').value && !s.default);
    el('more').disabled = !!listRequest || busy;
    win.StudioCopilot?.contextChanged('gal');
  }
  function choose(item, checked) {
    if (busy || !versioned(item)) return;
    if (!checked) selected.delete(key(item));
    else if (selected.size >= maxBatch && !selected.has(key(item))) status('每次最多操作 100 项，请先处理当前选择。', true);
    else {
      errors.delete(key(item));
      selected.set(key(item), item);
    }
    syncSelection();
  }
  function paintTags(card) {
    card.tags.textContent = (card.item.tags || []).map(t => '#' + t).join('  ');
    card.tags.title = card.tags.textContent;
  }
  function paintPromptPreview(card) {
    const {relative, positive, negative, missing_positive} = card.item;
    const lines = [relative];
    if (card.badge) {
      const details = [evidence(card.item)];
      if (missing_positive) details.push('缺有效正向词');
      card.badge.textContent = card.badge.title = details.join(' · ');
      lines.push(card.badge.title);
    }
    if (positive) lines.push('正向词 · ' + positive.slice(0, 320));
    if (negative) lines.push('负向词 · ' + negative.slice(0, 320));
    card.name.title = lines.join('\n');
  }
  function evidence(item) {
    if (item.metadata_pending) return '待解析';
    if (item.metadata_pending === false && !item.source) return '未识别元数据';
    const labels = item.families?.length ? item.families : [item.family].filter(Boolean);
    if (labels.length) return labels.join(' → ');
    const source = item.auto?.source || item.source;
    const model = item.model || item.auto?.model;
    if (model) return model.replace(/\.(?:safetensors|gguf|ckpt)$/i,'');
    return ({comfyui:'ComfyUI',novelai:'NAI',a1111:'A1111'})[source] || source || '未识别来源';
  }
  // Keep the original text (including escaping, spaces and delimiters) intact for selection/copy.
  function highlight(host, text) {
    host.textContent = text;
    if (!doc.createDocumentFragment || text.length > 65536 || !/[,，:{}[\]<>]/.test(text)) return;
    const fragment = doc.createDocumentFragment();
    const tokens = /\s*(?:artist|character|copyright|series|画师|角色|作品):[^,\n，|()[\]{}<>:]{1,160}|<(?:(?:lyco|lora|embedding):)[^<>\r\n]{1,300}>|(?:[ \t]*-?\d+(?:\.\d+)?::|::|:\s*-?\d+(?:\.\d+)?(?=\)))|[()[\]{}]|[,，\n|]|[^,，\n|()[\]{}<>:]+|./giu;
    let count = 0;
    for (const match of text.matchAll(tokens)) {
      if (++count > 6000) return;
      const t = match[0], v = t.trim();
      let type = '';
      if (/^</.test(v) && v.endsWith('>')) type = 'lora';
      else if (/^(?:-?[\d.]*::|:\s*-?\d|[()[\]{}])/.test(v)) type = 'weight';
      else if (/^(?:artist|by |画师|作者|style of )/i.test(v)) type = 'artist';
      else if (/^(?:角色:|作品:|character:|copyright:|series:)/i.test(v)) type = 'subject';
      else if (/^(?:character|copyright|series|[0-9]+(?:girls?|boys?|others?)|solo|duo|multiple girls)\b/i.test(v)) type = 'subject';
      else if (/^(?:masterpiece|best quality|very aesthetic|highres|absurdres|rating|year|high quality|low quality|bad anatomy|general|safe)\b/i.test(v)) type = 'quality';
      else if (/^(?:blue|red|black|white|green|brown|long|short|blonde|pink|purple|silver)[ _](?:hair|eyes|dress|skirt|shirt)\b/i.test(v)) type = 'trait';
      else if (/^[,，|]$/.test(v)) type = 'separator';
      if (type) fragment.append(node('span','ms-token-'+type,t)); else fragment.append(t);
    }
    host.replaceChildren(fragment);
  }
  function createCard(item, index, position) {
    const id = key(item);
    const figure = node('figure', 'ms-card');
    const check = node('input','ms-check'); check.type = 'checkbox'; check.hidden = !versioned(item);
    check.setAttribute('aria-label', '选择 ' + label(item)); check.onchange = () => choose(item, check.checked);
    const card = {item, figure, check, tags:node('span','ms-tags'), error:node('div','ms-error')};
    if (!trash) {
      const frame = button('', '查看 ' + label(item), e => {
        if (versioned(item) && (selecting || e.ctrlKey || e.metaKey)) {
          if (!selecting) setSelecting(true);
          choose(item, !check.checked);
        }
        else return open(item, displayed());
      });
      card.frame = frame; frame.className = 'ms-frame';
      if (item.kind === 'image') figure.oncontextmenu = event => win.StudioActions?.show(event, figure, [
        [selecting && versioned(item) ? (check.checked ? '取消选择' : '选择图片') : '查看图片', frame],
        [card.star?.title, card.star],
        [card.toggle?.textContent, card.toggle]
      ]);
      frame.dataset.index = index;
      card.media = media(item, false, index, position); frame.append(card.media);
      if (item.kind === 'video') {
        hover(frame, card.media);
        frame.append(node('span','ms-play','▶  视频'));
      }
      if (card.media.hidden) frame.dataset.unavailable = '无法预览';
      // Insert first so the drag guard can verify the media's real direct frame parent.
      if (item.source || item.metadata_pending != null) {
        card.badge = node('span','ms-evidence');
        frame.append(card.badge);
      }
      figure.append(frame); if (item.kind !== 'json') drag(card.media, item);
    }
    const caption = node('figcaption','ms-caption');
    card.name = node('strong','ms-title',label(item));
    paintPromptPreview(card);
    const meta = node('div','ms-meta');
    const data = node('span','ms-data',trash ? item.relative : info(item)); data.title = item.relative;
    meta.append(data);
    if (!trash) {
      if (versioned(item)) {
        card.score = node('span', 'ms-rating', item.rating ? item.rating + ' 分' : '');
        card.score.hidden = !item.rating;
        meta.append(card.score);
      }
      const mark = node('span','ms-mark'); mountNotes(mark, item, true); meta.append(mark);
      if (versioned(item)) { card.star = favoriteButton(item); meta.append(card.star); }
    } else if (versioned(item) && item.trash_id != null) {
      card.restore = button('恢复', '恢复 ' + label(item), () => runBatch('restore', [item]));
      meta.append(card.restore);
    }
    paintTags(card); caption.append(card.name, meta, card.tags, card.error);
    figure.append(check, caption);
    cards.set(id, card);
    syncCard(card, id);
    return figure;
  }
  // Keep the coordinates crossed during auto-scroll, without retaining detached DOM.
  function paintMarquee() {
    const m = marquee;
    m.frame = null;
    const r = results.getBoundingClientRect();
    const old = results.scrollTop;
    if (m.y < r.top + 24) results.scrollTop -= 14;
    else if (m.y > r.bottom - 24) results.scrollTop += 14;
    const y = m.startY - results.scrollTop;
    const left = Math.max(r.left, Math.min(m.x0, m.x)), right = Math.min(r.right, Math.max(m.x0, m.x));
    const top = Math.min(y, m.y), bottom = Math.max(y, m.y);
    Object.assign(m.overlay.style,{left:left+'px',top:Math.max(top,r.top)+'px',width:(right-left)+'px',
      height:Math.max(0,Math.min(r.bottom,bottom)-Math.max(r.top,top))+'px'});
    m.next = new Map(m.initial);
    m.overflow = false;
    for (const [id, card] of cards) {
      if (m.bounds.has(id) || !versioned(card.item)) continue;
      const {left,right,top,bottom} = card.figure.getBoundingClientRect();
      m.bounds.set(id, {left,right,top:top+results.scrollTop,bottom:bottom+results.scrollTop});
    }
    for (const [id,rect] of m.bounds) {
      const hit = left < rect.right && right > rect.left && top + results.scrollTop < rect.bottom &&
        bottom + results.scrollTop > rect.top;
      if (hit && !m.next.has(id)) {
        if (m.next.size < maxBatch) m.next.set(id,loaded.get(id));
        else m.overflow = true;
      }
    }
    for (const [id, card] of cards) {
      const checked = !!sameVersion(card.item, m.next.get(id));
      if (card.check.checked !== checked) {
        card.check.checked = checked;
        card.figure.classList.toggle('ms-selected',card.check.checked);
      }
    }
    el('shelfSelectedCount').textContent = `已选 ${m.next.size} / ${maxBatch}`;
    if (results.scrollTop !== old) m.frame = win.requestAnimationFrame(paintMarquee);
  }
  function finishMarquee(commit) {
    const m = marquee;
    if (!m) return;
    if (m.frame != null) win.cancelAnimationFrame(m.frame);
    marquee = null;
    if (!m.overlay) return;
    m.overlay.remove();
    if (commit) {
      selected.clear();
      for (const [id,item] of m.next) selected.set(id,item);
      if (m.overflow) status('每次最多操作 100 项，已保留前 100 项。', true);
    }
    syncSelection();
  }
  grid?.addEventListener?.('pointerdown', e => {
    if (!selecting || trash || busy || listRequest || e.altKey || e.button !== 0 ||
        e.pointerType !== 'mouse' || e.target.closest('input,.ms-caption,.ms-json,.ms-stack-toggle')) return;
    // Keep the image's pointerdown for long press. A quick drag still draws the selection.
    if (e.target.tagName !== 'IMG') e.stopPropagation();
    if (!e.target.draggable || e.target.tagName !== 'IMG') e.preventDefault();
    marquee = {id:e.pointerId,x0:e.clientX,y0:e.clientY,startY:e.clientY+results.scrollTop};
  }, true);
  if (tab) grid.onpointermove = e => {
    const m = marquee;
    if (!m || m.id !== e.pointerId) return;
    if (!(e.buttons & 1)) return finishMarquee(false);
    m.x = e.clientX; m.y = e.clientY;
    if (!m.overlay) {
      if (Math.hypot(m.x-m.x0,m.y-m.y0) < 5) return;
      grid.setPointerCapture(m.id);
      m.initial = new Map(selected);
      m.bounds = new Map();
      m.overlay = node('div','ms-marquee');
      doc.body.append(m.overlay);
    }
    if (m.frame == null) m.frame = win.requestAnimationFrame(paintMarquee);
  };
  if (tab) grid.onpointerup = e => {
    if (marquee?.id !== e.pointerId) return;
    if (marquee.overlay) {
      if (marquee.frame != null) win.cancelAnimationFrame(marquee.frame);
      marquee.x = e.clientX; marquee.y = e.clientY;
      paintMarquee();
    }
    finishMarquee(true);
  };
  if (tab) grid.onpointercancel = grid.onlostpointercapture = e => {
    if (marquee?.id === e.pointerId) finishMarquee(false);
  };
  win.addEventListener('pointerup', () => finishMarquee(false));
  win.addEventListener('blur', () => finishMarquee(false));
  function clearGrid() {
    finishMarquee(false);
    rowsInstance = '';
    view.clear(); loaded.clear(); rows = []; stackView = null;
  }
  function rememberPosition() {
    const anchor = pageAnchor();
    if (anchor && rows.length) resume = {signature:filterKey, ...anchor, index:firstOffset + anchor.index};
  }
  function summary() {
    const total = filling ? '正在更新…' : count;
    el('galMeta').textContent = (trash ? '回收站' : '作品') + `  ${rows.length} / ${total}` +
      (stackView?.covers.size ? ' · ' + stackView.covers.size + ' 组' : '');
    el('more').hidden = !more || trash;
    el('shelfEmpty').hidden = !!filling || rows.length > 0;
    el('shelfEmpty').textContent = trash ? '回收站为空' : '暂无匹配作品，试试其他目录或筛选条件';
    syncSelection();
  }
  function modes() {
    if (!tab.classList.contains('ms-active')) showTools(false);
    tab.classList.add('ms-active');
    grid.classList.toggle('ms-trash', trash);
    el('shelfDateChip').hidden = trash || !period;
    el('shelfTrash').setAttribute('aria-pressed', String(trash));
    el('shelfTrash').textContent = trash ? '返回作品' : '回收站';
    el('shelfFilters').hidden = el('galQuery').hidden = trash;
    el('shelfSourceAdd').hidden = trash;
    el('shelfSourceRemove').hidden = trash;
    if (trash) el('shelfFolderForm').hidden = true;
  }
  function setSources(items, preferred) {
    const picker = el('shelfSource');
    sources = items;
    picker.replaceChildren();
    const all = node('option','','全部目录');
    all.value = '*'; picker.append(all);
    for (const src of sources) {
      const opt = node('option','',src.name + (src.default ? ' · 默认' : '') + (src.available === false ? ' · 离线' : ''));
      opt.value = src.scope; picker.append(opt);
    }
    // Offline registrations can still be removed.
    const chosen = sources.find(s => s.scope === preferred);
    picker.value = preferred === '*' || (!chosen && !sources.some(s => s.default && s.available)) ? '*' :
      (chosen || sources.find(s => s.default) || sources[0])?.scope || '*';
  }
  async function changeSource(action) {
    if (busy || legacy || listRequest) return;
    const scope = el('shelfSource').value, path = el('shelfPath').value.trim();
    if (action === 'add' && !path) { el('shelfPath').focus(); return; }
    if (action === 'remove') {
      const src = sources.find(s => s.scope === scope);
      if (!src || src.default || !win.confirm(`移除「${src.name}」的登记？不会删除目录或文件。`)) return;
    }
    busy = true; syncSelection();
    let saved = false, preferred = '';
    try {
      const data = await post(base + 'source', action === 'add' ? {action,path} : {action,scope});
      saved = true; preferred = data?.scope || '';
      el('shelfPath').value = ''; el('shelfFolderForm').hidden = true;
    } catch (err) { status(message(err), true); }
    finally { busy = false; syncSelection(); }
    if ((saved || refreshDue) && active()) await load(true, saved ? preferred : undefined);
    else refreshOutput();
  }
  let folder = '', folderMediaCount = 0;
  function directoryBar(children) {
    const bar = el('shelfFolders');
    bar.replaceChildren();
    if (trash || el('shelfSource').value === '*') return;
    const go = path => { folder = path; load(true); };
    const parts = folder.split('/').filter(Boolean);
    bar.append(button('根目录','根目录',() => go('')));
    parts.forEach((part,i) => bar.append(button('› ' + part,part,() => go(parts.slice(0,i+1).join('/')))));
    if (parts.length) bar.append(button('↑','上一级',() => go(parts.slice(0,-1).join('/'))));
    for (const child of children || []) {
      const b = button(child.name + ' · ' + child.count, child.name, () => go([...parts,child.name].join('/')));
      b.className = 'ms-child'; bar.append(b);
    }
  }
  if (tab) el('shelfRename').onclick = async () => {
    const scope = el('shelfSource').value, src = sources.find(s => s.scope === scope);
    if (!src) return status('请先选择一个目录。', true);
    const label = win.prompt('目录别名',src.name)?.trim();
    if (!label) return;
    try { await post(base+'source',{action:'rename',scope,label}); await load(true,scope); }
    catch(e) { status(message(e),true); }
  };
  const markSwitches = {marked:'shelfMarked', tagged:'shelfTagged', noted:'shelfNoted'};
  const choices = {color:'shelfColor', tone:'shelfTone', match:'shelfMatch', sort:'shelfSort',
    missing:'shelfMissing', rating:'shelfRating'};
  const pressed = id => el(id).getAttribute('aria-pressed') === 'true';
  if (tab) for (const id of ['shelfMeta', ...Object.values(markSwitches)]) {
    el(id).onclick = () => {
      if (id === 'shelfMeta' && !pressed(id) && el('shelfMissing').value !== 'positive') el('shelfMissing').value = '';
      el(id).setAttribute('aria-pressed', String(!pressed(id)));
      return load(true);
    };
  }
  if (tab) for (const id of Object.values(choices)) el(id).onchange = () => {
    if (id !== 'shelfMissing') return load(true);
    if (['pending','unrecognized'].includes(el(id).value)) el('shelfMeta').setAttribute('aria-pressed','false');
    return refreshMetadata();
  };
  if (tab) el('shelfClassify').onclick = () => {
    const panel = el('shelfCriteria');
    panel.hidden = !panel.hidden;
    el('shelfClassify').setAttribute('aria-expanded', String(!panel.hidden));
  };
  if (tab) el('shelfNotes').onclick = () => win.agentBridgePanels.open('annotations');
  function clearFilters() {
    for (const id of ['onlyFavorites', 'shelfMeta', ...Object.values(markSwitches)]) el(id).setAttribute('aria-pressed','false');
    for (const id of ['galKind', 'shelfFamily', ...Object.values(choices)]) el(id).selectedIndex = 0;
    el('shelfTag').value = el('shelfExcludeTag').value = el('galQuery').value = '';
  }
  if (tab) el('shelfReset').onclick = () => {
    clearFilters();
    showPeriod(null);
    return load(true);
  };
  function classification() {
    const active = {};
    el('shelfRating').disabled = el('galKind').value === 'json';
    if (el('shelfRating').disabled) el('shelfRating').value = '';
    el('shelfTone').disabled = ['video','json'].includes(el('galKind').value);
    if (el('shelfTone').disabled) el('shelfTone').value = '';
    for (const [name,id] of Object.entries(markSwitches)) if (pressed(id)) active[name] = '1';
    for (const [name,id] of Object.entries(choices)) {
      const value = el(id).value;
      if (value && value !== 'all' && value !== 'recent') active[name] = value;
    }
    return active;
  }
  if (tab) el('shelfFamily').onchange = () => load(true);
  let period = null;
  function showPeriod(dates) {
    period = dates;
    el('shelfDateChip').hidden = !period;
    if (period) el('shelfDates').textContent = period.date_from === period.date_to ? period.date_from :
      period.date_from + ' 至 ' + period.date_to;
  }
  function openPeriod({scope, kind, date_from, date_to}) {
    if (legacy || busy) return false;
    // A statistics drilldown covers the whole source, including its subfolders.
    trash = false;
    first = false;
    folder = '';
    clearFilters();
    el('galKind').value = kind;
    showPeriod({date_from, date_to, source:scope || '*'});
    modes();
    return win.agentBridgePanels.openTab('gal');
  }
  if (tab) el('shelfDateReset').onclick = () => {
    showPeriod(null);
    el('galQuery').focus();
    return load(true);
  };
  function filters() {
    const chosen = el('shelfSource').value;
    const scope = chosen === '*' ? '' : chosen;
    if (trash) return {scope};
    const excluded = el('shelfExcludeTag').value.trim();
    return {scope, ...(scope ? {folder} : {}),
      ...(period ? {date_from:period.date_from, date_to:period.date_to} : {}),
      ...(el('shelfMeta').getAttribute('aria-pressed') === 'true' ? {meta:'1'} : {}),
      ...classification(),
      ...(el('shelfFamily').value ? {family:el('shelfFamily').value} : {}),
      ...(excluded ? {exclude_tag:excluded} : {}),
      q:el('galQuery').value.trim(), kind:el('galKind').value,
      fav:pressed('onlyFavorites') ? '1' : '0', tag:el('shelfTag').value.trim()};
  }
  const searchModule = () => import('/static/shelf-search.js');
  const searches = el('shelfSearches');
  if (tab) searches.onclick = async () => {
    if (legacy || busy || trash || listRequest || !active()) return;
    const origin = instance.value;
    const ready = () => active() && !busy && !trash && !listRequest && origin === instance.value;
    searches.disabled = true;
    try {
      const {showSearch} = await searchModule();
      if (!ready()) return;
      showSearch({instance:origin, filter:filters(), node, button, apply({query, plan}) {
        if (!ready()) return status('图库已切换，请重新选择。', true);
        if (typeof gallerySearch !== 'undefined') clearTimeout(gallerySearch);
        if (plan) return load(true, undefined, false, {plan});
        el('galQuery').value = query;
        return load(true);
      }});
    } catch (error) { status('无法打开搜索历史 · ' + message(error), true); }
    finally { searches.disabled = false; }
  };
  const planChoices = {kind:'galKind', family:'shelfFamily', ...choices};
  const planSwitches = {fav:'onlyFavorites', meta:'shelfMeta', ...markSwitches};
  function planFilters(plan, available) {
    if ((plan.scope && typeof plan.folder !== 'string') || (!plan.scope && plan.folder != null) ||
        typeof plan.kind !== 'string' || typeof plan.tag !== 'string' || !['0','1'].includes(plan.fav)) {
      throw Error('智能收藏夹已损坏，请重新保存。');
    }
    if (plan.scope && !available.some(src => src.scope === plan.scope && src.available !== false)) {
      throw Error('智能收藏夹来源已移除或离线，已保留当前视图。');
    }
    const filter = {scope:plan.scope};
    const names = ['folder','date_from','date_to','q','tag','exclude_tag', ...Object.keys(planChoices), ...Object.keys(planSwitches)];
    for (const name of names) {
      const value = plan[name];
      if (value == null) continue;
      const options = planChoices[name] && el(planChoices[name]).options;
      if (typeof value !== 'string' || (options && !Array.from(options).some(opt => opt.value === value)) ||
          (planSwitches[name] && !['0','1'].includes(value))) throw Error('智能收藏夹已损坏，请重新保存。');
      filter[name] = value;
    }
    return filter;
  }
  function applyPlan(filter, available) {
    clearFilters();
    setSources(available, filter.scope || '*');
    folder = filter.folder || '';
    showPeriod(filter.date_from ? {date_from:filter.date_from, date_to:filter.date_to} : null);
    for (const [name, id] of Object.entries(planChoices)) if (filter[name]) el(id).value = filter[name];
    for (const [name, id] of Object.entries(planSwitches)) el(id).setAttribute('aria-pressed', String(filter[name] === '1'));
    el('galQuery').value = filter.q;
    el('shelfTag').value = filter.tag || '';
    el('shelfExcludeTag').value = filter.exclude_tag || '';
  }
  let inspiration, lastPick;
  if (tab) el('shelfInspire').onclick = async () => {
    if (legacy || busy || listRequest || inspiration || selecting || trash || !active() || box.open) return;
    const filter = filters(), signature = JSON.stringify([trash,filter]);
    if (signature !== filterKey) return status('筛选已变化，请等待列表更新。');
    if (!snapshot) return status('请先刷新图库，再抽取图片。', true);
    const origin = instance.value, generation = snapshot;
    const request = inspiration = new AbortController();
    const valid = () => !request.signal.aborted && generation === snapshot && origin === instance.value &&
      active() && !doc.hidden && !away && !selecting && !trash && !busy && !box.open &&
      signature === JSON.stringify([trash,filters()]);
    const page = offset => {
      if (!valid()) throw Error('筛选已变化');
      return read('list', {...filter, image_pool:1, snapshot:generation, offset, limit:1, index_batch:0}, request.signal);
    };
    syncSelection();
    const indicator = '正在抽取图片…';
    status(indicator);
    try {
      const {sampleImage} = await searchModule();
      const item = await sampleImage(page, generation, lastPick, sameVersion);
      if (!valid()) return;
      if (!item) return status('当前筛选下没有图片。');
      if (!versioned(item) || (filter.scope && item.scope !== filter.scope)) throw Error('图片来源或版本已变化');
      const local = loaded.get(key(item));
      if (local && !sameVersion(item, local)) throw Error('作品已换版');
      status('');
      if (await open(local || item)) lastPick = ref(item);
    } catch (err) {
      if (valid()) status(message(err) + '，请刷新图库后重试。', true);
    } finally {
      if (el('shelfNotice').textContent === indicator) status('');
      inspiration = null;
      syncSelection();
    }
  };
  function endPage() {
    filling?.abort();
    filling = null;
    inspiration?.abort();
    snapshot = ''; more = false; el('more').hidden = true;
  }
  function stopWatch() {
    clearTimeout(outputTimer);
    outputDue = false;
    recentWatch?.stop();
    recentWatch = null;
  }
  function refreshOutput() {
    clearTimeout(outputTimer);
    if (!outputDue || !recentWatch || !active() || doc.hidden || away) return;
    if (recentWatch.instance !== instance.value || filterKey !== JSON.stringify([trash, filters()])) return;
    if (filling || listRequest || busy || session || selecting || marquee || generating || results.scrollTop ||
        grid.contains(doc.activeElement) || doc.querySelector('dialog[open]')) return;
    outputDue = false;
    void load(true, undefined, false, {automatic:true});
  }
  function scheduleOutput() {
    clearTimeout(outputTimer);
    outputTimer = setTimeout(refreshOutput, 250);
  }
  function syncWatch() {
    if (!watchFactory || !active() || doc.hidden || away || trash || !instance.value ||
        performancePolicy?.visible === false || performancePolicy?.backgroundConcurrency === 0) return stopWatch();
    const filter = filters();
    if (!simpleRecent(filter) || (filter.scope && !sources.some(s => s.default && s.scope === filter.scope))) {
      return stopWatch();
    }
    if (recentWatch?.instance === instance.value) return;
    stopWatch();
    recentWatch = watchFactory(instance.value, api, () => {
      outputDue = true;
      scheduleOutput();
    }, error => status('图库自动更新中断 · ' + message(error), true));
  }
  results?.addEventListener?.('scroll', () => {
    if (outputDue && !results.scrollTop) refreshOutput();
  }, {passive:true});
  grid?.addEventListener?.('focusout', () => { if (outputDue) scheduleOutput(); });
  doc.addEventListener('close', refreshOutput, true);
  function refreshMetadata(options = {}) {
    return load(true, undefined, false, {snapshot, ...options});
  }
  function simpleRecent(filter) {
    return !filter.folder && filter.kind !== 'json' && filter.fav !== '1' &&
      Object.entries(filter).every(([name, value]) => !value || ['scope','kind','fav'].includes(name));
  }
  function addRows(items) {
    const page = [];
    for (const item of items) {
      const id = key(item);
      if (loaded.has(id)) continue;
      loaded.set(id, item);
      if (sameVersion(item, selected.get(id))) selected.set(id, item);
      page.push(item);
    }
    return page;
  }
  function showChunk(data, args, provisional) {
    if (data.warning) status(data.warning, true);
    if (!data.items?.length) return;
    if (data.items.some(item => !versioned(item) || (args.scope && item.scope !== args.scope))) {
      throw Error('目录或版本不匹配。');
    }
    thumbnailMedium = data.medium;
    annotations = data.annotations !== false;
    if (provisional || data.order) {
      if (busy || selecting || session || results.scrollTop || grid.contains(doc.activeElement)) {
        deferredOrder = true;
        return;
      }
      if (deferredOrder) return;
      const latest = provisional || new Map(loaded);
      for (const item of data.items) latest.set(key(item), item);
      const ordered = data.order ? data.order.map(parts => latest.get(JSON.stringify(parts))).filter(Boolean) :
        [...latest.values()];
      if (provisional) {
        provisional.clear();
        for (const item of ordered) provisional.set(key(item), item);
        for (const item of rows) {
          if (ordered.length >= limit) break;
          if (!provisional.has(key(item))) ordered.push(item);
        }
      }
      finishWindow(ordered, null);
      summary();
      return;
    }
    const page = addRows(data.items);
    rows.push(...page);
    view.append(page);
    syncWindowDetail(rows);
    summary();
  }
  function syncWindowDetail(visible) {
    if (!session || session.external) return;
    const index = visible.indexOf(session.items[session.index]);
    if (index < 0) return;
    session.index = index;
    session.items = visible.slice();
    el('shelfPrev').disabled = index === 0;
    el('shelfNext').disabled = index === visible.length - 1;
    el('shelfPosition').textContent = `${index + 1} / ${visible.length}`;
  }
  function finishWindow(incoming, anchor, retained) {
    const currentAnchor = pageAnchor();
    const pinned = currentAnchor && rows[currentAnchor.index];
    const focused = grid.contains(doc.activeElement) ? doc.activeElement : null;
    rows = incoming.map(item => {
      const previous = loaded.get(key(item));
      if (!sameVersion(item, previous)) return item;
      // A detail or local edit can have newer, unabridged values than the list.
      if (previous.auto || previous.manual) {
        previous.batch_id = item.batch_id;
        return previous;
      }
      return Object.assign(previous, item, {favorite:previous.favorite, tags:previous.tags,
        annotation:previous.annotation, rating:previous.rating});
    });
    if (retained) {
      const valid = new Set([...retained, ...rows.map(item => [item.scope, item.relative, item.version])]
        .map(parts => JSON.stringify(parts)));
      const expired = item => item && loaded.has(key(item)) &&
        !valid.has(JSON.stringify([item.scope, item.relative, item.version]));
      for (const [id, item] of selected) {
        if (expired(item) && !errors.has(id)) selected.delete(id);
      }
      if (pair?.items.some(expired) || (session && !session.external && expired(session.items[session.index]))) close();
    }
    loaded.clear();
    addRows(rows);
    stackView = stackMode && stacks ? stacks.groupRows(rows, versioned) : null;
    const visible = displayed();
    const desired = currentAnchor?.index ? pinned : anchor && rows[Math.max(0, anchor.index - firstOffset)];
    const position = visible.indexOf(stackView?.hidden.get(desired) || desired);
    const restore = position < 0 ? null : {...(desired === pinned ? currentAnchor : anchor), index:position};
    view.reconcile(visible, restore, (item, index) => {
      const card = cards.get(key(item));
      card.frame.dataset.index = index;
      paintPromptPreview(card);
    });
    if (focused?.isConnected) focused.focus({preventScroll:true});
    if (session && !session.external) {
      const item = session.items[session.index];
      syncWindowDetail(visible.includes(item) ? visible : [item, ...visible]);
    }
  }
  async function load(reset = true, preferred, prepend = false, refresh = {}) {
    if (legacy) return false;
    // A filter can change before its debounced search fires.
    if (!reset && filterKey !== JSON.stringify([trash, filters()])) reset = true;
    const plan = refresh.plan;
    const origin = instance.value;
    let sourceInstance = origin;
    const priorView = plan && JSON.stringify([trash,filters()]);
    const previousSnapshot = snapshot;
    const previousFilter = filterKey && JSON.parse(filterKey)[1];
    if (busy && !refresh.keepFailures) { refreshDue ||= reset; return true; }
    if (reset) resumeFill = false;
    if (reset && filling) endPage();
    if (reset && !plan && !refresh.automatic) {
      prepend = false;
      rememberPosition();
      if (!refresh.enableStacks) endPage();
    }
    if (!reset && (listRequest || trash || (prepend ? !firstOffset || !snapshot : !more))) return true;
    clearTimeout(tagTimer); refreshDue = false;
    listRequest?.abort();
    const request = listRequest = new AbortController();
    const {signal} = request;
    const jump = first && reset && win.BridgeAnnotations?.target?.();
    if (['vault','upload'].includes(jump?.type)) win.openShelfNote?.(jump);
    const target = jump?.type === 'gallery' && jump.parts?.length === 2 ? jump.parts : null;
    first = false;
    if (preferred || target) folder = '';
    const original = preferred ?? period?.source ?? el('shelfSource').value;
    const oldFocus = session;
    el('more').disabled = true;
    grid.setAttribute('aria-busy','true');
    if (initialized) syncSelection();
    let locating = false, available, stackWarning, streamInstance, switchKind = false;
    try {
      restoreStacks(origin);
      const grouping = stackButton && !trash && !target && (stackMode || refresh.enableStacks);
      if (grouping && !stacks) {
        try {
          const {createStacks} = await import('/static/shelf-stacks.js');
          if (signal.aborted || instance.value !== origin) return true;
          stacks = createStacks(origin);
        } catch (err) {
          if (signal.aborted || instance.value !== origin) return true;
          stackMode = false;
          stackWarning = '同批堆叠加载失败，可点按重试 · ' + message(err);
          if (refresh.enableStacks) { status(stackWarning, true); return true; }
        }
      }
      if (reset) {
        const data = await read('sources', null, signal);
        if (signal.aborted) return true;
        if (!Array.isArray(data?.items)) throw Error('目录接口不可用');
        sourceInstance = data.instance ?? origin;
        if (data.recent_stream === 1 && win.ReadableStream && win.TextDecoder && view.reconcile) {
          streamInstance = data.instance;
          if (instance.value && instance.value !== streamInstance) throw Error('实例已切换，请刷新图库。');
        }
        if (refresh.keepFailures && original && original !== '*' && !data.items.some(item => item.scope === original)) {
          throw Error('来源目录已移除，请重新选择目录。');
        }
        if (!plan && period?.source && original !== '*' && !data.items.some(item => item.scope === original)) {
          el('shelfDateChip').hidden = false;
          locating = true;
          throw Error('来源目录已移除，请清除日期筛选后刷新图库。');
        }
        available = data.items;
        if (!plan) {
          setSources(available, target?.[0] || original);
          if (period) period.source = null;
          modes();
        }
      }
      const filter = plan ? planFilters(plan, available) : filters();
      let signature = JSON.stringify([trash,filter]);
      if (target) {
        const [scope, relative] = target;
        locating = true;
        if (!scope || !relative || filter.scope !== scope) throw Error('来源目录已切换或未登记，无法定位作品。');
      }
      // A restored view can start deep in a fresh snapshot. Load its neighbours
      // directly and page backwards on demand instead of replaying every page.
      const anchor = reset && !target && !plan && resume?.signature === signature ? resume : null;
      // Start each block on a complete row so prepending it keeps the same column.
      const columns = anchor?.columns || view.columns;
      const block = Math.ceil(limit / columns) * columns;
      const start = anchor && !trash ? Math.max(0, Math.floor(anchor.index / block) - 1) * block : 0;
      const pageStart = prepend ? Math.max(0, firstOffset - block) : offset;
      const pageSize = prepend ? firstOffset - pageStart + 1 : limit;
      const args = trash ? filter : target ? {scope:target[0], file:target[1], offset:0, limit:2} :
        {...filter, offset:reset ? start : pageStart,
          limit:anchor?.index >= limit ? limit * 3 : pageSize, ...(!reset && snapshot ? {snapshot} : {})};
      const budget = indexLimit(true);
      if (grouping && stacks) {
        args.stacks = '1';
        if (refresh.enableStacks && rows.length <= 200 && signature === filterKey) {
          args.offset = firstOffset;
          args.limit = Math.max(limit, rows.length);
        }
      }
      if (!trash && !target && (refresh.rescan || refresh.build)) args.refresh = '1';
      if (!trash && !target && refresh.snapshot && original === (filter.scope || '*')) args.snapshot = refresh.snapshot;
      switchKind = streamInstance && previousSnapshot && !trash && !target && !plan && !args.refresh &&
        !refresh.snapshot && previousFilter && filter.scope === previousFilter.scope && filter.kind !== previousFilter.kind &&
        simpleRecent(filter) && simpleRecent(previousFilter);
      if (switchKind) args.snapshot = previousSnapshot;
      if (!trash && budget < 64) args.index_batch = budget;
      if (args.rating && !(args.q || args.family || args.meta || args.tone || args.missing)) args.index_batch = 0;
      // Keep membership stable between pages. Only a deliberate build drains the pending view.
      if (!trash && (switchKind || refresh.edited || (args.missing && (!reset || args.missing === 'pending')))) args.index_batch = 0;
      if (!trash && refresh.build) args.index_batch = Math.min(64, budget);
      // Another request can change membership between pages of a metadata or color filter.
      const overlap = !reset && !prepend && (args.tone || args.missing || args.rating) && args.offset > 0;
      const query = overlap ? {...args, offset:offset - 1, limit:limit + 1} : args;
      const stream = streamInstance && !trash && !target && !plan && !args.snapshot && !refresh.build &&
        simpleRecent(filter) && active() && !doc.hidden && !away;
      let data;
      if (stream) {
        const {readRecent, watchRecent} = await import('/static/shelf-recent.js');
        if (signal.aborted || signature !== JSON.stringify([trash,filters()])) return true;
        watchFactory = watchRecent;
        syncWatch();
        if (refresh.automatic && (session || selecting || results.scrollTop || grid.contains(doc.activeElement))) {
          outputDue = true;
          return true;
        }
        const provisional = refresh.automatic && rowsInstance === streamInstance && signature === filterKey && rows.length ? new Map() : null;
        if (!provisional) clearGrid();
        rowsInstance = streamInstance;
        if (refresh.automatic) endPage();
        deferredOrder = false;
        if ((!refresh.keepFailures && !failedPrompts) || signature !== filterKey) { selected.clear(); errors.clear(); }
        filterKey = signature;
        firstOffset = args.offset;
        offset = count = folderMediaCount = 0;
        directoryBar([]);
        status('');
        el('shelfPendingBuild').hidden = true;
        initialized = true;
        listRequest = null;
        filling = request;
        grid.removeAttribute('aria-busy');
        summary();
        data = await readRecent(args, streamInstance, signal, packet => {
          if (signal.aborted) return;
          if (!active() || (instance.value && instance.value !== streamInstance) ||
              signature !== JSON.stringify([trash,filters()])) return request.abort();
          showChunk(packet, args, provisional);
        });
        if (signal.aborted || filling !== request || (instance.value && instance.value !== streamInstance)) return true;
      } else data = await read(trash ? 'trash' : 'list', query, signal);
      if (!stream && reset && args.offset && !signal.aborted && data?.count <= args.offset && data.snapshot) {
        args.offset = 0;
        data = await read('list', {...args, snapshot:data.snapshot}, signal);
      }
      // Bound the wait even when a rare color is missing from a large catalog.
      let previous = Infinity;
      for (let batches = 1; batches < 4 && reset && !trash && args.tone && !args.missing && data.snapshot; batches++) {
        if (indexLimit() < 64 || data.count >= limit || !(data.pending > 0 && data.pending < previous) || signal.aborted || !active()) break;
        previous = data.pending;
        status('正在分析画面主色 · 剩余 ' + previous + ' 张');
        data = await read('list', {...args, snapshot:data.snapshot}, signal);
      }
      if (signal.aborted || (!stream && grouping && instance.value !== origin)) return true;
      if (plan) {
        if (origin !== instance.value || priorView !== JSON.stringify([trash,filters()])) return true;
      } else if (signature !== JSON.stringify([trash,filters()])) { endPage(); return true; }
      if (args.snapshot && data?.snapshot !== args.snapshot) throw Error('图库快照已变化');
      if (!Array.isArray(data?.items)) throw Error('作品列表不可用');
      if (reset && !trash && data.output_revision) {
        if (outputRevision && outputRevision !== data.output_revision) outputChanged();
        outputRevision = data.output_revision;
      }
      initialized = true;
      if (target && (data.items.length !== 1 || data.items[0].scope !== target[0] ||
          data.items[0].relative !== target[1] || !['image','video'].includes(data.items[0].kind))) {
        throw Error('标记的作品已移动或不存在，请刷新图库。');
      }
      // A fixed page can return an identity-only slot for a replaced original.
      const incoming = data.items.filter(item => !item.unavailable).map(item => ({...item}));
      if (overlap && (!incoming.length || !rows.length || key(incoming.shift()) !== key(rows.at(-1)))) return load(true);
      if (args.scope && incoming.some(item => hasId(item.scope) && item.scope !== args.scope)) throw Error('目录不匹配，请刷新后重试。');
      if (prepend && (incoming.length + (data.unavailable || 0) !== pageSize || !sameVersion(rows[0], incoming.pop()) ||
          incoming.some(item => loaded.has(key(item))))) throw Error('图库快照已变化');
      if (reset) {
        if (plan) {
          applyPlan(filter, available);
          signature = JSON.stringify([trash,filters()]);
        }
        if (stream) filling = null;
        else {
          thumbnailMedium = data.medium;
          clearGrid();
          rowsInstance = sourceInstance;
          if ((!refresh.keepFailures && !failedPrompts) || signature !== filterKey) { selected.clear(); errors.clear(); }
          status('');
        }
        if (refresh.enableStacks) saveStacks(true);
        resume = null;
        firstOffset = Number(data.offset ?? args.offset ?? 0);
        directoryBar(data.folders);
        folderMediaCount = data.folder_media_count || 0;
        filterKey = signature;
        snapshot = !trash && !target && typeof data.snapshot === 'string' ? data.snapshot : '';
        if (session === oldFocus && session?.refreshPending) session.refreshPending = false;
      }
      annotations = !trash && data.annotations !== false;
      const criteria = ['tag','meta','missing','noted','color','tone','sort','family','rating'].filter(key => filter[key]);
      if (annotations && filter.exclude_tag) criteria.push('exclude_tag');
      el('shelfClassify').textContent = '分类与筛选' + (criteria.length ? ' · ' + criteria.length : '') + ' ▾';
      el('shelfNotes').hidden = !annotations;
      for (const id of ['shelfMarked','shelfTagged','shelfNoted','shelfColor','shelfTag','shelfMatch','shelfExcludeTag']) {
        el(id).disabled = !annotations;
      }
      const page = stream ? [] : addRows(incoming);
      count = data.count ?? loaded.size;
      const position = prepend || stackView ? pageAnchor() : null;
      if (prepend) {
        const focused = grid.contains(doc.activeElement) && displayed()[Number(doc.activeElement?.dataset?.index)];
        firstOffset = args.offset;
        rows = page.concat(rows);
        regroup({...position, index:(position?.index || 0) + page.length});
        if (focused) cards.get(key(focused))?.frame?.focus({preventScroll:true});
      } else {
        offset = data.next_offset ?? Number(data.offset ?? args.offset ?? 0) + data.items.length;
        more = !target && !trash && !!data.more && (incoming.length > 0 || !!data.unavailable);
        if (stream) finishWindow(incoming, anchor, data.retained);
        else {
          rows.push(...page);
          if (anchor) regroup({...anchor, index:Math.max(0, anchor.index - firstOffset)});
          else if (args.stacks) regroup(position, !reset);
          else view.append(page);
        }
      }
      if (data.stack_warning || stackWarning) status(data.stack_warning || stackWarning, true);
      if (data.unavailable) status(`本页有 ${data.unavailable} 项已变化或不可读，已跳过。`, true);
      el('shelfPendingBuild').hidden = trash || !!target || !(data.pending > 0);
      const indexing = args.tone ? '继续分析主色' : '继续构建索引';
      el('shelfPendingBuild').textContent = `${indexing} · ${data.pending || 0} 项待提取`;
      summary();
      if (reset && !trash && !target && !refresh.edited && filter.q && origin === instance.value) {
        searchModule().then(module => module.rememberQuery(origin, filter.q))
          .catch(() => status('搜索历史暂时不可用。', true));
      }
      if (target && session === oldFocus && !doc.hidden && active()) {
        status('已定位 ' + target[1] + ' · 刷新图库返回列表');
        void open(rows[0], rows);
      }
      return true;
    } catch (err) {
      if (signal.aborted) return true;
      if (request === filling) {
        filling = null;
        if (pair || (session && !session.external)) close();
        endPage(); clearGrid(); selected.clear(); errors.clear(); count = offset = 0; summary();
        status(message(err), true);
        return true;
      }
      if (plan) { status(message(err), true); return true; }
      if (!trash && /快照|snapshot|stale|重新加载|已过期/i.test(message(err))) {
        if (refresh.snapshot || switchKind) {
          return load(true, undefined, false, {...refresh, snapshot:'', rescan:true});
        }
        endPage(); status('图库快照已失效，请刷新图库后再继续。', true); return true;
      }
      if (!initialized && !locating && (!sources.length || /not.found|404|不可用|没有这个路由|forbidden|权限|只读|管理员/i.test(message(err)))) {
        // The caller resumes the old /api/images renderer. Never reinterpret a failed scope lookup.
        legacy = true; tab.classList.remove('ms-active'); el('more').hidden = false; return false;
      }
      if (reset && (target || filterKey !== JSON.stringify([trash,filters()]))) {
        clearGrid(); selected.clear(); errors.clear(); more = false; count = offset = 0; summary();
      }
      status(message(err), true); return true;
    } finally {
      if (request === filling) { filling = null; summary(); }
      if (!filling && !listRequest && !signal.aborted) wakeIndex();
      if (request === listRequest) {
        listRequest = null; grid.removeAttribute('aria-busy'); el('more').disabled = false;
        wakeIndex();
        if (!legacy) syncSelection();
      }
      if (!signal.aborted) { syncWatch(); refreshOutput(); }
    }
  }

  // Commit only acknowledged rows. Keep the exact failed version selected, including after recycling.
  function removeCard(item) {
    if (!loaded.delete(key(item))) return;
    count = Math.max(0, count - 1); offset = Math.max(0, offset - 1);
  }
  function applySuccess(item, action, options) {
    const card = cards.get(key(item));
    if (action === 'rate') {
      for (const target of [item, loaded.get(key(item)), current]) {
        if (sameVersion(item, target) && !target.external) target.rating = options.rating;
      }
      paintRating(item);
      if (el('shelfRating').value && session) session.refreshRating = true;
      return;
    }
    if (action === 'prompts') {
      const draft = manualDrafts.get(manualKey(item));
      if (draft) {
        for (const name of Object.keys(options)) delete draft[name];
        if (!Object.keys(draft).length) manualDrafts.delete(manualKey(item));
      }
      for (const target of new Set([item, loaded.get(key(item)), current])) {
        if (!sameVersion(item, target) || target.external) continue;
        Object.assign(target, options);
        target.manual = {...target.manual, ...options};
        if ('positive' in options) target.missing_positive = !target.metadata_pending && !options.positive.trim();
      }
      if (card && sameVersion(item, card.item)) paintPromptPreview(card);
      if (sameVersion(item, current) && !current.external) renderFields(current);
      return;
    }
    if (action === 'recycle' || action === 'restore') {
      if (current && key(current) === key(item)) close();
      removeCard(item); return;
    }
    if (action === 'favorite') {
      item.favorite = options.enabled;
      if (card?.star) paintStar(card.star, item);
      if (current === item) paintDetailFavorite(item);
      if (!item.favorite && filters().fav === '1') removeCard(item);
    } else {
      const old = item.tags || [], {mode, tags} = options;
      item.tags = mode === 'add' ? [...new Set([...old, ...tags])] : mode === 'remove' ? old.filter(t => !tags.includes(t)) : tags.slice();
      if (item.annotation) item.annotation.tags = item.tags;
      if (card) paintTags(card);
      refreshMarkFilters();
    }
  }
  async function runBatch(action, items, options = {}) {
    if (busy || listRequest || !items.length || items.length > maxBatch || items.some(item =>
      !versioned(item) || (action === 'restore') !== (item.trash_id != null))) return false;
    const {confirmed, ...payload} = options;
    const origin = instance.value;
    if (action === 'recycle' && !confirmed && !win.confirm(`将 ${items.length} 项移入回收站？可从当前目录的回收站恢复。`)) return false;
    busy = true; syncSelection();
    const needsRefresh = (more || firstOffset > 0 || filling) && (action === 'recycle' || action === 'restore');
    if (action === 'recycle' || action === 'restore') endPage();
    const failures = [];
    try {
      let result, problem;
      try { result = await post(base + 'batch', {action, items:items.map(ref), ...payload}); }
      catch (err) { problem = message(err); }
      if (action === 'rate' && origin !== instance.value) return false;
      if (action === 'prompts' && (!selecting || !active() || origin !== instance.value)) {
        refreshDue = active();
        return false;
      }
      items.forEach((item, i) => {
        const id = key(item), receipt = result?.results?.[i];
        if (receipt?.ok === true) {
          errors.delete(id); selected.delete(id); applySuccess(item, action, options);
        } else {
          errors.set(id, receipt?.error || problem || '未收到逐项结果，请刷新核实');
          failures.push(item.relative + ' · ' + errors.get(id));
          if (selected.size < maxBatch) selected.set(id, item);
        }
      });
      if (['recycle','restore'].includes(action) && items.some((item, i) => result?.results?.[i]?.ok &&
          sources.some(src => src.default && src.scope === item.scope))) outputChanged();
      const failed = failures.length;
      if (action === 'prompts') {
        failedPrompts = failed ? {origin, refs:selection().map(ref), updates:options} : null;
      }
      const hint = action === 'prompts' ? '失败项已保留，可在补录窗口核对' : '请查看卡片提示';
      const text = failed ? `${items.length - failed} 项完成，${failed} 项失败 · ${hint}` : `已完成 ${items.length} 项`;
      const notice = el('shelfNotice');
      let refreshError = '';
      const refreshPrompts = action === 'prompts' && selecting && (filters().missing || filters().q);
      const refreshRatings = action === 'rate' && !session && el('shelfRating').value;
      if ((refreshPrompts || refreshRatings) && active() && failed < items.length) {
        status('正在更新筛选结果…');
        await refreshMetadata({edited:true, keepFailures:true});
        if (!active() || (refreshPrompts && !selecting) || listRequest || instance.value !== origin) return !failed;
        if (notice.classList.contains('ms-error')) refreshError = ' · 筛选刷新失败：' + notice.textContent;
      }
      const feedback = action === 'prompts' && failed ? ' · ' + failures[0] : '';
      status(text + feedback + refreshError + (needsRefresh ? ' · 刷新图库后可继续加载' : ''), !!failed || !!refreshError);
      if (failures.length) notice.title = failures.join('\n');
      if (current && items.includes(current)) detailStatus(errors.get(key(current)) || text, !!failed);
      return !failed;
    } finally {
      if (rows.length !== loaded.size) {
        const anchor = pageAnchor();
        rows = rows.filter(item => loaded.has(key(item)));
        if (stackView) regroup(anchor);
        else view.set(rows, view.top);
      }
      busy = false; summary();
      if (refreshDue && !failures.length && active()) load(true);
      else refreshOutput();
    }
  }
  const favorite = (item, enabled) => runBatch('favorite', [item], {enabled});
  const selection = () => [...selected.values()];
  function tagSelected() {
    const mode = el('shelfTagMode').value;
    const tags = [...new Set(el('shelfTags').value.split(/[,，]/).map(t => t.trim()).filter(Boolean))];
    if (!tags.length && mode !== 'set') return status('请先输入标签。', true);
    if (mode === 'set' && !win.confirm(tags.length ? '覆盖所选作品的全部标签？' : '清空所选作品的全部标签？')) return;
    return runBatch('tags', selection(), {mode,tags});
  }

  // Keep the original extraction independent of overrides. Empty is a real override; null inherits.
  const effective = (item, name) => item.manual?.[name] ?? item[name] ?? item.auto?.[name] ?? '';
  const original = (item, name) => item.auto?.original?.[name] ?? item.auto?.[name] ?? item[name] ?? '';
  const manualDrafts = new Map();
  const manualKey = item => JSON.stringify([item.scope, item.relative, item.version]);
  function manualFor(item) {
    if (!item || current !== item || !session || !box.open || busy || !versioned(item) || item.trash_id != null) return null;
    const fields = {};
    for (const name of ['positive', 'negative']) {
      if (el('shelf-override-' + name).checked) fields[name] = el('shelf-manual-' + name).value;
    }
    return fields;
  }
  function rememberManual() {
    if (!current || !versioned(current)) return;
    const values = {};
    for (const name of ['positive', 'negative']) {
      values[name] = {enabled:el('shelf-override-' + name).checked, text:el('shelf-manual-' + name).value};
    }
    manualDrafts.set(manualKey(current), values);
  }
  const settings = item => item.settings ?? item.auto?.settings ?? {};
  function draft(item) {
    const raw = settings(item), fields = typeof raw === 'object' ? {...raw} : {};
    if (fields.seed_text != null) fields.seed = String(fields.seed_text);
    if (typeof fields.seed === 'number' && !Number.isSafeInteger(fields.seed)) delete fields.seed;
    if (!fields.sampler_name && typeof fields.sampler === 'string') fields.sampler_name = fields.sampler;
    const prompt = name => item.manual?.[name] ?? original(item, name);
    return {positive:prompt('positive'), negative:prompt('negative'), settings:fields};
  }
  async function loadCover(host, info) {
    if (!host.isConnected) return;
    const img = node('img');
    img.alt = '';
    const adjacent = async () => {
      if (!host.isConnected) return;
      host.replaceChildren();
      host.textContent = '无图';
      try {
        const {image} = await post('/api/lora_hub/model-preview', {rel:info.rel});
        if (!host.isConnected || !/^data:image\/(webp|png|jpeg);base64,/i.test(image)) return;
        img.onerror = () => { host.textContent = '无图'; };
        img.src = image;
        host.replaceChildren(img);
      } catch (err) { host.title = message(err); }
    };
    const url = win.loraPreviewUrl?.(info);
    if (!url) return adjacent();
    img.onerror = adjacent;
    img.src = url;
    host.replaceChildren(img);
  }
  async function renderLoras(rows = []) {
    const host = el('shelfLoras');
    host.replaceChildren();
    host.hidden = !rows.length;
    if (host.hidden) return;
    const title = node('strong', 'ms-label', 'LoRA · ' + rows.length);
    const list = node('div', 'ms-stack');
    host.append(title, list);
    const cards = rows.map(row => {
      const card = node('div', 'ms-lora');
      const cover = node('span', 'ms-cover', '无图');
      const name = node('div', 'ms-name', row.name);
      const model = row.model_weight ?? row.strength ?? row.weight;
      const clip = row.clip_weight ?? row.clipStrength;
      const weight = node('span', 'ms-weight', model ?? '—');
      weight.title = '模型权重';
      if (row.stage) weight.append(node('small', '', String(row.stage).toUpperCase()));
      if (clip != null && clip !== model) weight.append(node('small', '', 'CLIP ' + clip));
      card.append(cover, name, weight);
      list.append(card);
      return {cover, name};
    });
    const names = rows.map(row => row.name);
    const key = JSON.stringify(names);
    const view = session;
    try {
      if (view.stack?.key !== key) view.stack = {key, request:post(base + 'lora-info', {names})};
      const {items} = await view.stack.request;
      if (!list.isConnected) return;
      const pending = [];
      items.forEach((info, i) => {
        const {name, cover} = cards[i];
        if (info.warning) return name.append(node('small', '', info.warning));
        name.textContent = info.model_name || info.name;
        name.title = info.rel;
        if (info.model_name && info.model_name !== info.name) name.append(node('small', '', info.name));
        pending.push({cover,info});
      });
      async function next() {
        while (list.isConnected && pending.length) {
          const {cover, info} = pending.shift();
          await loadCover(cover, info);
        }
      }
      await Promise.all([next(), next(), next()]);
    } catch (err) {
      if (view.stack?.key === key) view.stack = null;
      title.append(node('small', '', '预览不可用'));
      title.title = message(err);
    }
  }
  function renderFields(item) {
    const editing = versioned(item) && !item.external;
    el('shelfEditFields').hidden = !editing;
    const reroll = el('shelfRerollOpen');
    reroll.hidden = !editing || trash || item.trash_id != null || !['image','video'].includes(item.kind) || !win.ShelfReroll;
    reroll.onclick = () => {
      if (current !== item || !session || busy || reroll.hidden || !box.open) return;
      return win.ShelfReroll.open(ref(item), item.kind);
    };
    el('shelfDetailReference').hidden = item.capabilities?.reference === false || item.external || !item.default || item.kind !== 'image' ||
      !/\.(png|jpe?g|webp)$/i.test(item.relative) || typeof useReference !== 'function';
    el('shelfDetailTransfer').hidden = typeof transferEdit !== 'function';
    const panels = win.agentBridgePanels;
    el('shelfDetailTest').hidden = !win.TestCenter || !panels?.localAdmin?.() ||
      !panels.list().some(panel => panel.id === 'extractor') ||
      !(effective(item,'positive') || effective(item,'negative'));
    const modelInfo = el('shelfModelInfo');
    const workflow = item.workflow_name || item.auto?.workflow_name || item.workflow_match || item.auto?.workflow_match;
    const models = item.auto?.model_chain?.join(' → ') || item.auto?.model || item.model;
    modelInfo.replaceChildren(node('strong','',evidence(item)));
    if (models) modelInfo.append(node('span','',models));
    const recipe = item.auto?.bridge_style;
    if (recipe) {
      for (const side of ['moss','k2']) {
        for (const suffix of ['', '_all']) {
          const text = recipe[side + suffix];
          if (!text) continue;
          const label = '复制 ' + side.toUpperCase() + (suffix ? ' 含固定加速' : ' 画风');
          modelInfo.append(button(label, label, () => copy(text)));
        }
      }
    }
    if (workflow) modelInfo.append(node('span','',(item.workflow_name ? '工作流 · ' : '匹配 · ') + workflow));
    modelInfo.hidden = false;
    void renderLoras(item.auto?.loras);
    const unsaved = editing && manualDrafts.get(manualKey(item));
    if (unsaved) detailStatus('已恢复未保存的补录');
    el('shelfDetailSource').textContent = item.metadata_pending ? '待解析' :
      item.auto?.warning || item.auto?.source || item.source || '未识别元数据';
    for (const name of ['positive','negative']) {
      const text = effective(item, name), automatic = original(item, name);
      highlight(el('shelf-' + name), text || '（空）');
      el('shelf-copy-' + name).disabled = !text;
      highlight(el('shelf-auto-' + name), automatic || '（未提取）');
      const field = el('shelf-manual-' + name), enabled = el('shelf-override-' + name);
      enabled.checked = unsaved?.[name]?.enabled ?? (editing && item.manual?.[name] != null);
      field.value = unsaved?.[name]?.text ?? (enabled.checked ? item.manual[name] : '');
      field.disabled = !enabled.checked; field.placeholder = enabled.checked ? '留空保存为空文本' : '未勾选时沿用自动值';
    }
    const data = settings(item);
    const parameters = {...data};
    if (item.auto?.model) parameters.model = item.auto.model;
    if (item.auto?.loras?.length) parameters.loras = item.auto.loras;
    if (recipe) parameters.bridge_style = recipe;
    el('shelfDetailSettings').textContent = typeof data === 'string' ? data : JSON.stringify(parameters, null, 2);
    el('shelfDetailNotes').replaceChildren();
    if (!item.external && !mountNotes(el('shelfDetailNotes'), item, false) && editing) {
      const star = favoriteButton(item);
      star.onclick = async () => { if (await favorite(item, !item.favorite)) paintStar(star, item); };
      el('shelfDetailNotes').append(star);
    }
    el('shelfDetailRecycle').hidden = !editing;
    el('shelfExtraActions').replaceChildren();
    el('shelfDetailPanel').hidden = false;
    win.dispatchEvent(new CustomEvent('shelf:detail', {detail:item}));
  }
  function sameVersion(a,b) {
    return b && a.scope === b.scope && a.relative === b.relative && a.version === b.version;
  }
  function sameSelection(refs) {
    return refs.length === selected.size && refs.every(item => sameVersion(item, selected.get(key(item))));
  }
  async function saveEdit(clear) {
    const item = current;
    if (busy || !item || !versioned(item)) return;
    const body = ref(item);
    for (const k of ['positive','negative']) body[k] = !clear && el('shelf-override-' + k).checked ? el('shelf-manual-' + k).value : null;
    const turn = session;
    let saved = false;
    busy = true; syncSelection(); el('shelfEditFields').disabled = true;
    try {
      const data = await post(base + 'edit', body);
      if (!versioned(data) || key(data) !== key(item)) throw Error('返回的作品不匹配，请刷新后核对。');
      manualDrafts.delete(manualKey(item));
      Object.assign(item, data);
      const card = cards.get(key(item));
      if (card && card.item === item) paintPromptPreview(card);
      saved = true;
      if (session === turn && current === item) {
        renderFields(item); detailStatus(clear ? '已恢复自动值' : '补录已保存');
      }
    } catch (err) {
      if (current === item && session === turn) detailStatus(message(err), true);
      else status(message(err), true);
    } finally {
      busy = false; syncSelection(); el('shelfEditFields').disabled = false;
      if (active() && refreshDue) await load(true);
      else if (active() && saved && (filters().missing || filters().q)) await refreshMetadata({edited:true});
      else refreshOutput();
    }
  }
  async function copy(value) {
    const item = current;
    if (!value) return;
    try {
      if (win.navigator.clipboard?.writeText) await win.navigator.clipboard.writeText(value);
      else {
        const field = node('textarea','ms-clipboard'); field.value = value; box.append(field);
        try { field.select(); if (!doc.execCommand('copy')) throw Error('复制失败'); }
        finally { field.remove(); }
      }
      if (item === current) detailStatus('已复制');
    } catch (_) { if (item === current) detailStatus('复制失败，请选中文字手动复制。', true); }
  }

  function clearStage() {
    viewer?.dispose();
    viewer = null;
    pointer = null;
    el('previewExport').hidden = el('previewExportInfo').hidden = el('shelfDragStatus').hidden = true;
    if (confirmState) closeConfirm(false);
    win.ShelfReroll?.clear();
    cancelWipe();
    el('shelfDiffToggle').hidden = true;
    el('shelfDiffToggle').setAttribute('aria-expanded','false');
    if (compareFlash) { clearInterval(compareFlash); compareFlash = null; }
    var diffBox = el('shelfCompareDiff'); if (diffBox) { diffBox.hidden = true; diffBox.replaceChildren(); }
    el('shelfRerollOpen').onclick = null;
    const stage = el('shelfLightboxStage');
    if (tab) el('shelfRate').hidden = true;
    delete el('shelfPosition').dataset.rating;
    release(stage.firstElementChild); stage.replaceChildren(); delete stage.dataset.unavailable;
    el('shelfExtraActions').replaceChildren(); el('shelfDetailNotes').replaceChildren();
    el('shelfLoras').replaceChildren();
    el('shelfModelInfo').replaceChildren();
    el('shelfModelInfo').hidden = true;
    for (const id of ['shelfDetailSettings','shelfDetailSource','shelfDetailStatus','shelfDetailPath',
      'shelf-positive','shelf-negative','shelf-auto-positive','shelf-auto-negative']) el(id).textContent = '';
    for (const name of ['positive','negative']) {
      el('shelf-manual-'+name).value = '';
      el('shelf-override-'+name).checked = false;
    }
    for (const id of ['shelfDetailReference','shelfDetailTransfer','shelfDetailTest','shelfDetailRecycle']) el(id).hidden = true;
    el('shelfDetailPanel').hidden = true; current = null;
  }
  const stageView = el('shelfLightboxStage');
  function originalReady(photo) {
    const source = originals.get(photo);
    if (!source) return true;
    // A zoom, copy and editor activation can all be waiting on the same decode.
    source.loading ||= loadOriginal(photo, source);
    return source.loading;
  }
  async function loadOriginal(photo, source) {
    try {
      if (!source.url) throw Error('原图不可用');
      const ready = await win.ShelfGrid.original(photo, source.url);
      if (!ready || source !== originals.get(photo)) return false;
      originals.delete(photo);
      photo.hidden = false;
      delete photo.parentElement.dataset.unavailable;
      return true;
    } catch (_) {
      if (originals.get(photo) === source) {
        source.loading = null;
        detailStatus('原图不可用，请检查来源是否在线或刷新后重试。', true);
      }
      return false;
    }
  }
  // The editor reads and decodes the stage image synchronously on activation.
  el('stickerOpen')?.addEventListener?.('click', async event => {
    const photo = stageView.firstElementChild;
    if (!originals.has(photo)) return;
    event.stopImmediatePropagation();
    if (await originalReady(photo) && photo === stageView.firstElementChild && !el('stickerDialog').open) {
      el('stickerOpen').click();
    }
  }, true);
  let immersive = false, pointer = null, dx = 0, dy = 0, pair = null, compareFlash = null;
  function fullscreen(value) {
    immersive = value;
    box.classList.toggle('ms-full', value);
    el('shelfFullscreen').textContent = value ? '退出全屏' : '全屏';
    stageView.focus();
  }
  function pixelZoom(img, pane) {
    return img?.naturalWidth && pane.clientWidth && pane.clientHeight ?
      Math.max(img.naturalWidth / pane.clientWidth, img.naturalHeight / pane.clientHeight) : 1;
  }
  function activatePane(event) {
    if (!pair?.side || pointer) return;
    const next = pair.panes.findIndex(pane => pane.contains(event.target));
    if (next < 0 || next === pair.index) return;
    pair.index = next;
    const view = pair.views[next];
    ({zoom,dx,dy} = view);
    pair.actual = view.actual;
    showZoom(pixelZoom(pair.images[next], pair.panes[next]));
  }
  function viewPhotos(image) {
    return pair && pair.single < 0 && (!pair.side || pair.linked) ? pair.images : [image];
  }
  function placePhoto(photo, view, animate) {
    photo.style.transition = animate ? 'transform var(--motion-fast) var(--ease)' : 'none';
    photo.style.transform = 'translate(-50%, -50%) translate3d(' + view.dx + 'px,' + view.dy + 'px,0) scale(' + view.zoom + ')';
  }
  function positionPhotos(animate) {
    const image = pair ? pair.images[pair.index] : stageView.firstElementChild;
    if (!image || image.tagName !== 'IMG') return;
    if (!pair && image.naturalWidth && image.naturalHeight && stageView.clientWidth && stageView.clientHeight) {
      // object-fit:contain can leave letterboxing on either axis. Bound the visible pixels, not the img box.
      const factor = zoom / pixelZoom(image, stageView);
      const clamp = (value, viewport, size) => {
        const edge = Math.abs(size - viewport) / 2 + Math.min(size, viewport) * .12;
        return Math.max(-edge, Math.min(edge, value));
      };
      dx = clamp(dx, stageView.clientWidth, image.naturalWidth * factor);
      dy = clamp(dy, stageView.clientHeight, image.naturalHeight * factor);
    }
    for (const photo of viewPhotos(image)) {
      // At 1:1 the two panes share the pan but have distinct native pixel ratios.
      const view = pair?.side ? pair.views[pair.images.indexOf(photo)] : {};
      view.zoom = pair?.actual ? pixelZoom(photo, photo.parentElement) : zoom;
      view.actual = pair?.actual;
      view.dx = dx;
      view.dy = dy;
      placePhoto(photo, view, animate);
    }
  }
  function showZoom(ratio) {
    el('shelfZoomReset').textContent = zoom === 1 && !pair?.actual ? '适应' : Math.round(zoom / ratio * 100) + '%';
  }
  function scale(next, event, actualPixels = false) {
    const img = pair ? pair.images[pair.index] : stageView.firstElementChild;
    if (!img || img.tagName !== 'IMG') return;
    const pane = pair ? pair.panes[pair.index] : stageView;
    const ratio = pixelZoom(img, pane);
    const minimum = pair ? Math.min(.1, ratio) : Math.min(.75, zoom);
    const factor = actualPixels ? ratio : Math.max(minimum, next);
    if (!Number.isFinite(factor)) return;
    if (next === 1 && !event) dx = dy = 0;
    else {
      const rect = (pair && event?.target?.closest?.('.ms-pane') || pane).getBoundingClientRect?.();
      const x = rect && event ? event.clientX - rect.left - rect.width / 2 : 0;
      const y = rect && event ? event.clientY - rect.top - rect.height / 2 : 0;
      dx = x - (x - dx) * (factor / zoom);
      dy = y - (y - dy) * (factor / zoom);
    }
    zoom = factor;
    positionPhotos(!pointer);
    showZoom(ratio);
  }
  let actualSize = false;
  function upgradePhotos() {
    const image = pair ? pair.images[pair.index] : stageView.firstElementChild;
    for (const photo of viewPhotos(image)) {
      if (!originals.has(photo)) continue;
      void originalReady(photo);
    }
  }
  function actual() {
    actualSize = true;
    upgradePhotos();
    if (pair) pair.actual = true;
    dx = dy = 0;
    scale(1, null, true);
  }
  function fit() {
    actualSize = false;
    if (pair) pair.actual = false;
    scale(1);
  }
  function changeZoom(next, event) {
    actualSize = false;
    if (pair) pair.actual = false;
    if (next > 1) upgradePhotos();
    scale(next,event);
  }
  if (win.ResizeObserver) {
    new win.ResizeObserver(() => {
      if (!pair && box.open) {
        if (actualSize) zoom = pixelZoom(stageView.firstElementChild,stageView);
        positionPhotos(false);
      }
    }).observe(stageView);
  }
  stageView.ondblclick = e => {
    if (e.target.tagName === 'VIDEO' || e.target.closest?.('button,input')) return;
    activatePane(e);
    if (zoom === 1 && !pair?.actual) actual(); else fit();
  };
  stageView.onpointerdown = e => {
    if (pointer || e.button !== 0 || e.altKey || el('shelfZoom').hidden || e.target.closest('button,input')) return;
    activatePane(e);
    if (pair && !pair.line.hidden && (!pair.follow || zoom === 1) && Math.abs(e.clientX - pair.line.getBoundingClientRect().left) < 22) {
      pointer = {id:e.pointerId, wipe:true};
    } else {
      pointer = {id:e.pointerId, x:e.clientX-dx, y:e.clientY-dy};
    }
    if (!e.target.draggable || e.target.tagName !== 'IMG') e.preventDefault();
    stageView.setPointerCapture(e.pointerId);
  };
  let wipeFrame = null, wipeX = 0;
  function cancelWipe() {
    if (wipeFrame != null) win.cancelAnimationFrame(wipeFrame);
    wipeFrame = null;
  }
  function queueWipe(x) {
    wipeX = x;
    if (wipeFrame != null) return;
    wipeFrame = win.requestAnimationFrame(() => {
      wipeFrame = null;
      if (!pair || pair.line.hidden) return;
      const rect = stageView.getBoundingClientRect();
      if (rect.width) {
        pair.slider.value = Math.min(100,Math.max(0,100*(wipeX-rect.left)/rect.width));
        pair.slider.oninput();
      }
    });
  }
  stageView.onpointermove = e => {
    if (!pointer && pair?.follow && !pair.line.hidden && e.pointerType==='mouse' && !e.target.closest?.('.ms-pair-tools')) {
      queueWipe(e.clientX);
    }
    if (!pointer || pointer.id !== e.pointerId) return;
    if (pointer.wipe && pair) {
      queueWipe(e.clientX);
    } else if (!pointer.wipe) {
      dx = e.clientX-pointer.x; dy = e.clientY-pointer.y;
      positionPhotos(false);
      pointer.x = e.clientX - dx;
      pointer.y = e.clientY - dy;
    }
  };
  stageView.onpointerup = stageView.onpointercancel = stageView.onlostpointercapture = e => {
    if (pointer?.id === e.pointerId) pointer = null;
  };

  async function copyCanvas(canvas) {
    if (!navigator.clipboard?.write || !win.ClipboardItem) throw Error('需要本机安全页面和剪贴板权限');
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw Error('转为 PNG 失败');
    await navigator.clipboard.write([new win.ClipboardItem({'image/png': blob})]);
  }

  async function copyPhoto(photo) {
    await photo.decode();
    if (photo.naturalWidth * photo.naturalHeight > 32000000) throw Error('原图超过 3200 万像素');
    const canvas = doc.createElement('canvas');
    canvas.width = photo.naturalWidth; canvas.height = photo.naturalHeight;
    canvas.getContext('2d').drawImage(photo, 0, 0);
    return copyCanvas(canvas);
  }

  el('shelfCopyImage').onclick = async () => {
    const photo = stageView.firstElementChild;
    try {
      if (photo?.tagName !== 'IMG') throw Error('图片不可用');
      if (!await originalReady(photo) || photo !== stageView.firstElementChild) return;
      await copyPhoto(photo);
      if (photo === stageView.firstElementChild) detailStatus('已复制图片');
    } catch (error) {
      if (photo === stageView.firstElementChild) detailStatus('复制失败 · ' + error.message, true);
    }
  };

  function startCompare(source) {
    const items = Array.isArray(source) ? [...source] : selection();
    if (items.some(i=>!allowed(i) || i.capabilities?.compare===false)) return;
    if (items.length !== 2 || items.some(i => i.kind !== 'image')) {
      status('请勾选两张图片，目前已选 ' + items.length + ' 项。', true); return;
    }
    if (session) close();
    clearStage();
    const panes = items.map(() => node('div', 'ms-pane'));
    const images = items.map(item => media(item,true));
    for (const photo of images) photo.onload = () => {
      if (pair?.images !== images) return;
      if (!pair.side) {
        if (pair.actual) scale(1, null, true);
        return;
      }
      // An original can finish loading after a pan, an unlock or a pane switch.
      const index = images.indexOf(photo), view = pair.views[index];
      if (!view.actual) return;
      view.zoom = pixelZoom(photo, panes[index]);
      if (index === pair.index) zoom = view.zoom;
      placePhoto(photo, view, false);
    };
    const line = node('span','ms-wipe'), slider = node('input','ms-slider');
    slider.type = 'range'; slider.step = '0.01'; slider.value = 50;
    pair = {items,panes,images,line,slider,side:false,single:-1,follow:true,index:0,mode:'wipe'};
    slider.onkeydown = e => {
      const delta = {ArrowLeft:-1,ArrowDown:-1,ArrowRight:1,ArrowUp:1}[e.key];
      if (!delta) return;
      e.preventDefault();
      slider.value = Number(slider.value) + delta * (e.shiftKey ? 10 : 1);
      slider.oninput();
    };
    session = {items,index:0,external:true,trigger:doc.activeElement};
    box.classList.add('ms-compare');
    const values = {wipe:50,blend:50};
    const amount = node('span','ms-blend-amount');
    slider.oninput = () => {
      cancelWipe();
      if (slider.hidden) return;
      const value = Number(slider.value);
      values[pair.mode] = value;
      if (pair.mode === 'blend') {
        panes[1].style.opacity = String(value / 100);
        amount.textContent = 'B ' + Math.round(value) + '%';
      } else {
        line.style.transform = 'translate3d(' + value + '%,0,0)';
        panes[1].style.clipPath = 'inset(0 0 0 ' + value + '%)';
      }
    };
    const modes = [['wipe','擦除'],['blend','叠化'],['side','并排'],['flash','闪切'],['a','A'],['b','B']];
    const actions = modes.map(([mode,name]) => button(name,
      mode === 'flash' ? '每 0.6 秒交替显示 A / B' : name+'视图', () => {
        pair.mode = pair.mode === mode ? 'wipe' : mode;
        draw();
      }));
    const follow = button('锁定位置','跟随鼠标或锁定分割位置',() => {
      cancelWipe();
      pair.follow = !pair.follow;
      paintFollow();
    });
    function paintFollow() {
      follow.textContent = pair.follow ? '锁定位置' : '跟随鼠标';
      follow.setAttribute('aria-pressed',String(pair.follow));
    }
    const link = button('联动', '联动两侧缩放和平移', () => {
      pair.linked = !pair.linked;
      link.setAttribute('aria-pressed', String(pair.linked));
      if (!pair.linked) return;
      if (pair.actual || zoom > 1) upgradePhotos();
      positionPhotos(false);
    });
    const diff = el('shelfCompareDiff'), toggle = el('shelfDiffToggle');
    toggle.hidden = items.some(i => i.external || !versioned(i));
    toggle.onclick = () => {
      if (toggle.hidden || pair?.items !== items) return;
      if (diff.hidden) renderCompareDiff(items[0],items[1]);
      else diff.hidden = true;
      toggle.setAttribute('aria-expanded',String(!diff.hidden));
    };
    const swap = button('⇄','交换 A 和 B',() => {
      items.reverse(); images.reverse();
      const failures = panes.map(pane => pane.dataset.unavailable).reverse();
      panes.forEach((pane, index) => {
        if (failures[index]) pane.dataset.unavailable = failures[index];
        else delete pane.dataset.unavailable;
      });
      draw();
      if (!diff.hidden) renderCompareDiff(items[0],items[1]);
    });
    function draw() {
      cancelWipe();
      if (compareFlash) { clearInterval(compareFlash); compareFlash = null; }
      const mode = pair.mode;
      const blend = mode === 'blend', wipe = mode === 'wipe';
      pair.side = mode === 'side';
      if (!pair.side) pair.linked = false;
      link.hidden = !pair.side;
      link.setAttribute('aria-pressed', String(pair.linked));
      pair.single = ['a','b'].indexOf(mode);
      pair.index = Math.max(0,pair.single);
      pair.views = panes.map(()=>({zoom:1,dx:0,dy:0,actual:false}));
      actions.forEach((b,i)=>b.setAttribute('aria-pressed',String(mode === modes[i][0])));
      panes.forEach((pane,i) => {
        const label = (i ? 'B · ' : 'A · ') + items[i].relative;
        const title = node('span','ms-compare-name',label); title.title = label;
        images[i].draggable = false;
        Object.assign(images[i].style,{width:'100%',height:'100%',transform:'translate(-50%, -50%)',
          position:'absolute',left:'50%',top:'50%'});
        pane.hidden = mode === 'flash' ? i !== 0 : pair.single >= 0 && pair.single !== i;
        pane.style.clipPath = pane.style.opacity = '';
        pane.style.willChange = i === 1 && wipe ? 'clip-path' : '';
        pane.replaceChildren(images[i],title);
      });
      if (mode === 'flash') {
        compareFlash = setInterval(() => { for (const pane of panes) pane.hidden = !pane.hidden; },600);
      }
      stageView.classList.toggle('side',pair.side);
      line.hidden = follow.hidden = !wipe;
      slider.hidden = !wipe && !blend;
      amount.hidden = !blend;
      paintFollow();
      slider.value = values[mode] ?? 50;
      slider.setAttribute('aria-label',blend ? 'B 图不透明度' : '分割位置');
      slider.oninput(); fit();
    }
    el('shelfDetailName').textContent = '双图对比';
    const controls = node('div','ms-line ms-pair-tools');
    controls.append(...actions,swap,follow,slider,amount,link);
    el('shelfZoom').hidden = false;
    stageView.append(...panes,line,controls);
    box.showModal(); draw(); stageView.focus();
  }
  async function renderCompareDiff(a, b) {
    const owner = pair;
    const request = owner.diffRequest = {};
    var host = el('shelfCompareDiff');
    if (!host) return;
    host.hidden = false;
    host.replaceChildren();
    host.append(node('div', 'hint', '正在比较已解析参数…'));
    try {
      var data = await post(base + 'diff', { a: ref(a), b: ref(b) });
      if (pair !== owner || request !== owner.diffRequest) return;
      if (filters().missing === 'pending') session.refreshPending = true;
      host.replaceChildren();
      if (!data.fields?.length) {
        host.append(node('div', 'hint', '两张图都没有可比较的生成参数。'));
        return;
      }
      var head = node('div', 'ms-line');
      head.append(node('strong', '', '参数差异 · ' + data.changed + ' 项不同'));
      var onlyDiff = true;
      var table = node('table');
      var tbody = doc.createElement('tbody');
      var fill = function () {
        tbody.replaceChildren();
        var rows = onlyDiff ? (data.fields || []).filter(function (f) { return f.changed; }) : (data.fields || []);
        if (!rows.length) {
          var tr = node('tr');
          var td = node('td', '', onlyDiff ? '已解析字段没有差异。' : '（没有已解析字段）');
          td.colSpan = 3; tr.append(td); tbody.append(tr); return;
        }
        rows.forEach(function (f) {
          var tr = node('tr', f.changed ? 'changed' : '');
          tr.append(node('td', '', f.label || f.key), node('td', '', f.a || '—'), node('td', '', f.b || '—'));
          tbody.append(tr);
        });
      };
      var toggle = button('仅看差异', '在仅看差异与全部字段间切换', function () {
        onlyDiff = !onlyDiff;
        toggle.textContent = onlyDiff ? '仅看差异' : '显示全部';
        fill();
      });
      var thead = node('tr');
      thead.append(node('th', '', '字段'), node('th', '', 'A'), node('th', '', 'B'));
      table.append(thead, tbody);
      head.append(toggle);
      host.append(head, table);
      fill();
    } catch (e) {
      if (pair !== owner || request !== owner.diffRequest) return;
      host.replaceChildren(node('div', 'hint', '参数差异读取失败：' + (e && e.message ? e.message : String(e))));
    }
  }
  if (tab) el('shelfCompare').onclick = () => {
    if (!selecting) return setSelecting(true);
    startCompare();
  };
  if (tab) el('shelfClearSelection').onclick = () => { selected.clear(); syncSelection(); };
  doc.addEventListener('keydown', e => {
    // The navigation drawer can rebuild its buttons before Escape bubbles to the document.
    if (e.defaultPrevented || e.isComposing || !active() || menuOpen() || box.open || busy ||
        doc.querySelector?.('dialog[open]') || e.composedPath?.().some(node => node.tagName === 'NAV')) return;
    if (e.key === 'Escape' && selecting) {
      e.preventDefault();
      if (marquee) finishMarquee(false); else setSelecting(false);
      return;
    }
    const visible = displayed();
    if (!visible.length || trash || e.altKey || e.ctrlKey || e.metaKey ||
        e.target.isContentEditable || /^(INPUT|SELECT|TEXTAREA|VIDEO)$/.test(e.target.tagName)) return;
    const remove = !e.repeat && shortcutAction(e) === 'delete';
    if (!remove && !['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.code)) return;
    const frames = [...grid.querySelectorAll('.ms-frame')];
    if (!frames.length) return;
    const index = frames.includes(doc.activeElement) ? Number(doc.activeElement.dataset.index) : -1;
    // Each button is positioned relative to its own figure. Compare the grid items themselves.
    const firstRow = frames[0].parentElement.offsetTop;
    const nextRow = frames.findIndex(frame => frame.parentElement.offsetTop !== firstRow);
    const cols = nextRow < 0 ? frames.length : nextRow;
    const move = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-cols, ArrowDown:cols, Home:-visible.length, End:visible.length}[e.code];
    if (move != null) {
      e.preventDefault();
      const next = Math.max(0,Math.min(visible.length-1,index < 0 && e.code !== 'End' ? 0 : index+move));
      view.reveal(next);
      cards.get(key(visible[next]))?.frame?.focus();
    } else if (remove && index >= 0) {
      e.preventDefault();
      const item = visible[index];
      open(item,visible).then(ok => { if (ok && current === item) void recycleCurrent(); });
    }
  });
  async function show(index, configuring = false) {
    if (!session || index < 0 || index >= session.items.length) return false;
    if (session.instance !== instance.value) { close(); return false; }
    if (confirmState) closeConfirm(false);
    detailRequest?.abort();
    const request = detailRequest = new AbortController();
    const item = session.items[index]; session.index = index;
    const previousMode = viewer?.layout.openMode;
    if (!configuring && viewer) win.StudioUI?.viewer.close();
    clearStage(); stopPreview();
    win.StudioCopilot?.contextChanged('gal');
    el('shelfModelInfo').hidden = true;
    el('shelfPrev').disabled = index === 0;
    el('shelfNext').disabled = index === session.items.length - 1;
    el('shelfPosition').textContent = `${index + 1} / ${session.items.length}`;
    el('shelfPosition').setAttribute('aria-live', 'polite');
    el('shelfDetailName').textContent = label(item);
    el('shelfDetailPath').textContent = [item.relative,info(item)].filter(Boolean).join(' · ');
    const stage = el('shelfLightboxStage'), original = media(item, true);
    box.classList.toggle('ms-preview-only', !!item.previewOnly);
    viewer = win.ShelfViewer?.mount(session,item,{node,button,highlight,copy,show,close,renderFields,
      refresh:()=>{ if (!request.signal.aborted) void show(index,true); }});
    stage.append(original);
    if (versioned(item) || listed.includes(item)) drag(original, item);
    else if (item.kind === 'image') original.draggable = false;
    el('previewExport').hidden = !versioned(item) || item.kind !== 'image';
    updateExportInfo();
    el('shelfCopyImage').hidden = item.kind !== 'image';
    if (original.hidden) stage.dataset.unavailable = '无法预览';
    el('shelfZoom').hidden = item.kind !== 'image';
    if (item.kind === 'image') original.onload = () => {
      if (stage.firstElementChild !== original) return;
      if (actualSize) scale(1, null, true);
      else if (zoom !== 1) scale(zoom);
      else positionPhotos(false);
    };
    fit();
    const opening = !box.open;
    if (opening) box.showModal();
    const mode = viewer?.layout.openMode;
    if (opening || (configuring && mode !== previousMode)) {
      if (mode === 'fullscreen' || immersive) fullscreen(mode === 'fullscreen');
    }
    if (mode === 'actual' && item.kind === 'image') actual();
    el('shelfDetailScroll').scrollTop = 0;
    if (item.kind === 'video' && !doc.hidden) original.play()?.catch(() => {});
    detailStatus('');
    if (!session.external && (versioned(item) || item.kind === 'json') && (!viewer || viewer.needsDetails)) {
      detailStatus('正在提取作品信息…');
      try {
        const data = await read('detail', ref(item), request.signal);
        if (request.signal.aborted) return false;
        if (!sameVersion(item, data)) throw Error('文件版本或来源已变更，请刷新图库。');
        if (filters().missing === 'pending' && data.metadata_pending === false) session.refreshPending = true;
        Object.assign(item, data); detailStatus('');
        const card = cards.get(key(item));
        if (card?.item === item) paintPromptPreview(card);
      } catch (err) {
        if (!request.signal.aborted) detailStatus(message(err), true);
        return false;
      }
    }
    if (request.signal.aborted) return false;
    current = item;
    if (tab && !session.external && !item.previewOnly && versioned(item)) {
      el('shelfRate').hidden = false;
      paintRating(item);
    }
    win.StudioCopilot?.contextChanged('gal');
    if (viewer) viewer.render();
    else if (!item.previewOnly) renderFields(item);
    return true;
  }
  function allowed(row) {
    return row && row.trash_id == null && !row.masked && row.allowed !== false &&
      !row.capabilities?.masked && row.capabilities?.allowed !== false;
  }
  function canMatchFiles() {
    const panels = win.agentBridgePanels;
    return rowsInstance && rowsInstance === instance.value && active() && !doc.hidden && !away &&
      !legacy && !trash && !box.open && !busy && !listRequest && !win.BridgeSDK?.isAuthLost?.() &&
      panels?.localAdmin?.() && panels.list().some(panel => panel.id === 'gallery');
  }
  function searchableImage(item) {
    return allowed(item) && versioned(item) && item.kind === 'image' && !item.previewOnly &&
      !item.unavailable && !errors.has(key(item));
  }
  // Keep identifiers only. The command palette must not retain a released gallery window.
  function filenameMatch(origin, index, id, version, label) {
    return {label, run() {
      if (!canMatchFiles() || rowsInstance !== origin) return;
      const item = loaded.get(id);
      if (searchableImage(item) && item.version === version && displayed()[index] === item) {
        return open(item, displayed().slice(Math.max(0, index - limit), index + limit + 1));
      }
    }};
  }
  function filenameMatches(term) {
    const needle = term.trim().normalize().toLowerCase();
    if (!needle || !canMatchFiles()) return [];
    const items = displayed(), matches = [];
    const start = Math.max(0, view.anchor()?.index || 0);
    const budget = Math.min(items.length, 160);
    for (let offset = 0; offset < budget && matches.length < 12; offset++) {
      const index = (start + offset) % items.length;
      const item = items[index];
      if (!searchableImage(item)) continue;
      const filename = item.relative.split(/[\\/]/).pop();
      if (filename.normalize().toLowerCase().includes(needle)) {
        matches.push(filenameMatch(rowsInstance, index, key(item), item.version, filename));
      }
    }
    return matches;
  }
  function open(item, items, trigger = doc.activeElement) {
    if (!allowed(item) || (!tab && !item.previewOnly)) return Promise.resolve(false);
    if (session) close();
    const external = item.external === true;
    // Keep adapter-specific fields and identities. Never promote adjacent external rows to gallery records.
    const list = Array.isArray(items) ? items.filter(row => allowed(row) && (external || !row.external)) : [];
    let index = list.indexOf(item);
    if (index < 0) index = list.findIndex(row => key(row) === key(item) && (!external || row.source === item.source));
    if (index < 0) index = list.push(item) - 1;
    else list[index] = item;
    session = {external, items:external ? list.map(row => row.external === true ? row : {...row,external:true}) : list,
      index, trigger, instance:instance.value};
    return show(index);
  }
  function close() {
    const refreshPending = session?.refreshPending;
    const refreshRating = session?.refreshRating;
    const trigger = session?.trigger;
    if (viewer) win.StudioUI?.viewer.close();
    detailRequest?.abort(); session = null;
    box.classList.remove('ms-preview-only');
    for (const name of ['ms-left','ms-plain','ms-no-tools']) box.classList.remove(name);
    if (immersive) fullscreen(false);
    if (pair) {
      pair.images.forEach(release); pair = null;
      box.classList.remove('ms-compare'); stageView.classList.remove('side');
    }
    clearStage(); stopPreview();
    if (box.open) box.close();
    if (trigger?.isConnected) trigger.focus?.({preventScroll:true});
    // Opening a detail (or comparing parameters) can resolve several pending files in one visit.
    if ((refreshRating || refreshPending) && !busy && !listRequest && active() && !doc.hidden && !away &&
        (refreshRating || filters().missing === 'pending')) {
      return refreshMetadata({edited:true, keepFailures:true});
    }
    if (outputDue) scheduleOutput();
  }
  function leave() {
    resumeFill = false;
    stopWatch();
    lastPick = null;
    close(); clearTimeout(tagTimer); if (typeof gallerySearch !== 'undefined') clearTimeout(gallerySearch);
    listRequest?.abort();
    if (!legacy) endPage();
    if (legacy) { grid.querySelectorAll('video').forEach(release); return; }
    if (selecting && restoreTools) showTools(true);
    rememberPosition();
    selecting = bulkOpen = false; clearGrid(); selected.clear(); errors.clear(); syncSelection();
  }
  if (tab) bindGalleryControls();
  function bindGalleryControls() {
    el('shelfSource').onchange = () => { folder = ''; return load(true); };
    el('shelfSourceAdd').onclick = () => {
      const form = el('shelfFolderForm'); form.hidden = !form.hidden;
      if (!form.hidden) el('shelfPath').focus();
    };
    el('shelfFolderForm').onsubmit = e => { e.preventDefault(); return changeSource('add'); };
    el('shelfSourceRemove').onclick = () => changeSource('remove');
    for (const id of ['shelfTag','shelfExcludeTag']) {
      el(id).oninput = () => { clearTimeout(tagTimer); tagTimer = setTimeout(() => load(true), 240); };
    }
    el('shelfTrash').onclick = () => { setSelecting(false); trash = !trash; modes(); return load(true); };
    el('shelfPendingBuild').onclick = () => load(true, undefined, false, {build:true});
    let densityFrame;
    el('shelfDensity').oninput = e => {
      const width = e.target.value + 'px';
      if (densityFrame) win.cancelAnimationFrame(densityFrame);
      densityFrame = win.requestAnimationFrame(() => {
        densityFrame = null;
        const visible = [];
        if (doc.documentElement.dataset.motion === 'on' && active()) {
          const viewport = results.getBoundingClientRect();
          for (const {figure} of cards.values()) {
            const before = figure.getBoundingClientRect();
            if (before.top >= viewport.bottom || visible.length >= 80) continue;
            if (before.bottom > viewport.top) visible.push({figure,before});
          }
        }
        // Batch the new bounds before starting animations to avoid a layout flush per card.
        const animations = visible.flatMap(({figure}) => figure.getAnimations?.() || []);
        for (const animation of animations) if (animation.id === 'density') animation.cancel();
        grid.style.setProperty('--ms-width',width);
        view.reflow();
        for (const item of visible) item.after = item.figure.getBoundingClientRect();
        for (const {figure,before,after} of visible) {
          if (after.width) figure.animate?.([{translate:(before.left-after.left)+'px '+(before.top-after.top)+'px',
            scale:String(before.width/after.width),transformOrigin:'top left'},{translate:'0 0',scale:'1',transformOrigin:'top left'}],
            {id:'density',duration:190,easing:'cubic-bezier(.2,.8,.3,1)'});
        }
      });
    };
    el('shelfSelectAll').onclick = () => {
      const all = displayed().filter(versioned);
      if (!trash) selecting = true;
      if (selected.size === maxBatch || all.every(i => sameVersion(i, selected.get(key(i))))) selected.clear();
      else {
        for (const item of all) { if (selected.size === maxBatch) break; selected.set(key(item),item); }
        if (all.length > maxBatch) status('一次最多选择 100 项，已选前 100 项。');
      }
      syncSelection();
    };
    el('shelfBatchFavorite').onclick = () => runBatch('favorite', selection(), {enabled:true});
    el('shelfBatchUnfavorite').onclick = () => runBatch('favorite', selection(), {enabled:false});
    el('shelfAutoNext').onchange = () => stageView.focus({preventScroll:true});
    el('shelfBatchRating').onchange = event => {
      const value = event.target.value;
      event.target.value = '';
      if (value !== '') return runBatch('rate', selection(), {rating:Number(value), instance:instance.value});
    };
    el('shelfBatchTags').onclick = tagSelected;
    const promptButton = el('shelfBatchPrompts');
    promptButton.onclick = async () => {
      if (promptButton.disabled || busy || listRequest || !selecting || trash || !selected.size) return;
      const items = selection(), refs = items.map(ref), origin = instance.value;
      const unchanged = () => active() && !doc.hidden && !away && instance.value === origin && selecting && !trash &&
        !busy && !listRequest && sameSelection(refs) && items.every(item => versioned(item) && item === selected.get(key(item)));
      promptButton.disabled = true;
      try {
        const {choosePrompts} = await import('/static/shelf-prompts.js');
        if (!unchanged()) return status('所选作品已变化，请重新核对。', true);
        const retry = failedPrompts && failedPrompts.origin === origin ? failedPrompts.updates : undefined;
        const updates = await choosePrompts({items, retry, errorFor:item => errors.get(key(item)),
          sourceName:scope => sources.find(src => src.scope === scope)?.name || scope});
        if (!updates) return;
        if (!unchanged()) return status('所选作品已变化，请重新核对。', true);
        return await runBatch('prompts', items, updates);
      } catch (error) { status('批量补录未完成 · ' + message(error), true); }
      finally { promptButton.disabled = false; }
    };
    el('shelfBatchRecycle').onclick = () => runBatch('recycle', selection());
    el('shelfBatchRestore').onclick = () => runBatch('restore', selection());
    async function batchFileAction(action) {
      const items = selection().filter(versioned);
      if (!items.length) { status('请先选择作品。', true); return; }
      const payload = { action: action, items: items.map(ref), confirm: true };
      if (action === 'rename') {
        if (items.length !== 1) { status('重命名一次只能选一个文件。', true); return; }
        payload.new_name = (el('shelfBatchNewName').value || '').trim();
        if (!payload.new_name) { status('请填写新文件名（含扩展名）。', true); return; }
      } else {
        payload.target_rel = (el('shelfBatchTarget').value || '').trim();
      }
      const labelText = action === 'copy' ? '复制' : '重命名';
      if (!win.confirm('确认' + labelText + '所选 ' + items.length + ' 个文件？目标同名文件会被拒绝覆盖。')) return;
      try {
        const res = await post(base + 'files', payload);
        const failed = (res.results || []).filter(function (r) { return !r.ok; });
        status(labelText + '完成：成功 ' + res.success + '，失败 ' + res.failed + (failed.length ? '（' + (failed[0].error || failed[0].code) + '）' : ''), res.failed > 0);
        if (res.success > 0) {
          if (items.some((item, i) => res.results[i]?.ok && item.default)) outputChanged();
          await load(true);
        }
      } catch (e) { status(message(e), true); }
    }
    const moveDialog = el('shelfMove'), moveSource = el('shelfMoveSource'), movePath = el('shelfMovePath');
    let movePlan, browseId = 0;
    async function browseTarget(path) {
      const id = ++browseId, bar = el('shelfMoveFolders');
      movePath.value = path;
      bar.replaceChildren();
      el('shelfMoveStatus').textContent = '';
      if (path) {
        bar.append(button('根目录','返回目标根目录',() => browseTarget('')),
          button('↑ 上一级','返回上一级',() => browseTarget(path.split('/').slice(0,-1).join('/'))));
      }
      try {
        const data = await post(base+'destinations',{scope:moveSource.value, folder:path});
        if (id !== browseId || !moveDialog.open) return;
        for (const child of data.folders) {
          bar.append(button(child,'进入 '+child,() => browseTarget([path,child].filter(Boolean).join('/'))));
        }
      } catch (e) { if (id === browseId) el('shelfMoveStatus').textContent = message(e); }
    }
    function planMove(whole) {
      if (busy || listRequest || trash || moveDialog.open) return;
      const scope = filters().scope;
      const source = sources.find(s => s.scope === scope);
      if (whole && (!source || !snapshot || !folderMediaCount)) return status('当前目录没有可移动的图片或视频。',true);
      const items = selection().filter(versioned);
      if (!whole && !items.length) return;
      movePlan = whole ? {scope,folder,snapshot,count:folderMediaCount} : {items:items.map(ref)};
      el('shelfMoveTitle').textContent = whole ? '转移整个目录' : '移动所选';
      el('shelfMoveSummary').textContent = whole ?
        `「${source.name}/${folder}」下全部 ${folderMediaCount} 个图片和视频，含子目录及未加载项，忽略筛选。` +
        (folder ? '保留本级文件夹及子目录结构。' : '保留子目录结构。') + '其他文件及空目录保留在原处。' :
        `将所选 ${items.length} 个文件直接移入目标目录。`;
      moveSource.replaceChildren();
      for (const src of sources.filter(s => s.available !== false)) {
        const opt = node('option','',src.name);
        opt.value = src.scope; moveSource.append(opt);
      }
      if (source) moveSource.value = scope;
      if (whole && !folder) {
        const other = sources.find(s => s.scope !== scope && s.available !== false);
        if (other) moveSource.value = other.scope;
      }
      moveDialog.showModal();
      return browseTarget('');
    }
    moveSource.onchange = () => browseTarget('');
    movePath.oninput = () => { ++browseId; el('shelfMoveFolders').replaceChildren(); };
    el('shelfBatchMove').onclick = () => planMove(false);
    el('shelfMoveFolder').onclick = () => planMove(true);
    el('shelfMoveCancel').onclick = () => moveDialog.close();
    el('shelfMoveForm').onsubmit = async e => {
      e.preventDefault();
      if (busy || !movePlan || !moveDialog.open) return;
      const payload = {...movePlan,action:'move',confirm:true,target_scope:moveSource.value,target_rel:movePath.value.trim()};
      busy = true; syncSelection();
      ++browseId;
      moveDialog.close(); movePlan = null;
      status('正在移动，请等待完成…');
      let res;
      try {
        res = await api(base+'files',{method:'POST',body:JSON.stringify(payload),timeout:0});
      } catch (err) { status(message(err),true); }
      finally { busy = false; syncSelection(); }
      if (!res) return refreshOutput();
      const output = sources.find(src => src.default)?.scope;
      if (res.success && output && (payload.target_scope === output || payload.scope === output ||
          payload.items?.some((item, i) => item.scope === output && res.results[i]?.ok))) outputChanged();
      if (active() && (res.success || refreshDue)) {
        await load(true);
        if (payload.items && res.failed && selecting) {
          for (const [i,r] of res.results.entries()) {
            const item = loaded.get(key(r));
            if (r.ok || !item || item.version !== payload.items[i]?.version) continue;
            selected.set(key(r),item);
            errors.set(key(r),r.error);
          }
          syncSelection();
        }
      }
      const failed = (res.results || []).filter(r => !r.ok);
      const first = failed[0];
      status(`移动完成 · 成功 ${res.success}，未移动 ${res.failed}` +
        (first ? ' · '+first.relative+'（'+first.error+'）' : ''), !!res.failed);
      el('shelfNotice').title = failed.map(r => r.relative+' · '+r.error).join('\n');
    };
    if (el('shelfBatchCopy')) el('shelfBatchCopy').onclick = () => batchFileAction('copy');
    if (el('shelfBatchRename')) el('shelfBatchRename').onclick = () => batchFileAction('rename');
  }
  el('shelfDetailRecycle').onclick = () => current && versioned(current) && runBatch('recycle',[current]);
  el('shelfDetailSave').onclick = () => saveEdit(false);
  el('shelfDetailClear').onclick = () => saveEdit(true);
  for (const name of ['positive','negative']) {
    el('shelf-manual-' + name).oninput = rememberManual;
    el('shelf-override-' + name).onchange = e => {
      rememberManual();
      const field = el('shelf-manual-' + name);
      field.disabled = !e.target.checked;
      field.placeholder = field.disabled ? '未勾选时沿用自动值' : '留空保存为空文本';
      if (!field.disabled) field.focus();
    };
    el('shelf-copy-' + name).onclick = () => current && copy(effective(current,name));
  }
  el('shelfCopyAuto').onclick = () => current && copy(['positive','negative'].map(name => original(current,name)).filter(Boolean).join('\n\n'));
  el('shelfCopySettings').onclick = () => copy(el('shelfDetailSettings').textContent);
  el('shelfDetailTransfer').onclick = () => {
    if (!current || current.previewOnly || busy || typeof transferEdit !== 'function') return;
    const data = draft(current);
    if (current.source === 'asset') data.resource = win.WorkReferences?.resource(current);
    close(); transferEdit(data);
  };
  el('shelfDetailTest').onclick = () => {
    if (!current || busy || el('shelfDetailTest').hidden) return;
    const {positive,negative} = draft(current);
    if (win.TestCenter.open({positive,negative})) close();
    else detailStatus('请检查测试中心是否启用及本机管理员权限。',true);
  };
  el('shelfDetailReference').onclick = () => {
    if (!current || current.external || !current.default || el('shelfDetailReference').hidden) return;
    const file = current.relative; close(); return useReference(file);
  };
  el('shelfPrev').onclick = () => session && show(session.index - 1);
  el('shelfNext').onclick = () => session && show(session.index + 1);
  el('shelfZoomIn').onclick = () => changeZoom(zoom + .25);
  el('shelfZoomOut').onclick = () => changeZoom(zoom - .25);
  el('shelfZoomReset').onclick = fit;
  el('shelfFullscreen').onclick = () => fullscreen(!immersive);
  el('shelfActual').onclick = actual;
  stageView.onwheel = e => {
    if (el('shelfZoom').hidden || e.target?.tagName === 'INPUT' || !e.deltaY) return;
    e.preventDefault();
    activatePane(e);
    if (viewer?.layout.wheel === 'page') {
      if (!session.wheelUntil || e.timeStamp >= session.wheelUntil) {
        session.wheelUntil = e.timeStamp + 140;
        void show(session.index + Math.sign(e.deltaY));
      }
      return;
    }
    if (viewer?.layout.wheel === 'scroll' && !e.ctrlKey) {
      dx -= e.deltaX || 0;
      dy -= e.deltaY * (e.deltaMode ? 20 : 1);
      positionPhotos(false);
      return;
    }
    changeZoom(zoom * Math.exp(-Math.sign(e.deltaY) * Math.min(.25, Math.abs(e.deltaY)*(e.deltaMode ? .08 : .002))), e);
  };
  el('shelfClose').onclick = close;
  const escape = () => { if (immersive) fullscreen(false); else if (!win.ShelfReroll?.back()) close(); };
  box.oncancel = e => {
    e.preventDefault();
    if (confirmState) { closeConfirm(false); return; }
    escape();
  };
  box.onclose = () => { if (!box.open && session) close(); };
  box.onclick = e => { if (e.target === box) close(); };
  box.onkeydown = e => {
    if (!session || e.isComposing) return;
    if (confirmState) {
      const parts = confirmParts();
      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation?.();
        const order = [parts.cancel, parts.ok];
        const at = order.indexOf(e.target);
        const next = e.shiftKey
          ? order[at <= 0 ? order.length - 1 : at - 1]
          : order[at < 0 || at === order.length - 1 ? 0 : at + 1];
        if (next && typeof next.focus === 'function') next.focus();
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation?.(); closeConfirm(false); return; }
      if (e.key === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault(); e.stopPropagation?.();
        closeConfirm(e.target !== parts.cancel);
        return;
      }
      return;
    }
    if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); if (!e.repeat) escape(); return; }
    if (/^(INPUT|SELECT|TEXTAREA|VIDEO)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    const action = shortcutAction(e);
    if (!action) {
      if (e.ctrlKey || e.metaKey || e.altKey) {
        if (e.key === 'Enter' && !el('shelfReroll').hidden) e.preventDefault();
      }
      return;
    }
    e.preventDefault();
    if (e.repeat && action !== 'zoomIn' && action !== 'zoomOut') return;
    runShortcut(action);
  };
  function pauseWindow() {
    stopWatch();
    view?.suspend?.();
    if (!filling) return;
    resumeFill = true;
    rememberPosition();
    endPage();
    clearGrid();
  }
  function resumeWindow() {
    if (!doc.hidden && !away) view?.resume?.();
    syncWatch();
    if (resumeFill && !doc.hidden && !away && active()) void load(true, undefined, false, {keepFailures:true});
  }
  doc.addEventListener('visibilitychange', () => {
    if (doc.hidden) { stopLoadRead(); pauseWindow(); close(); }
    else { checkResourceLoad(); resumeWindow(); }
  });
  win.addEventListener('pagehide', () => { away = true; stopLoadRead(); pauseWindow(); wakeIndex(); close(); });
  win.addEventListener('bridge:unauthorized', tab ? leave : close);
  applyShortcutTitles();
  win.addEventListener('bridge:shortcuts-changed', applyShortcutTitles);
  function refreshMarkFilters() {
    const {marked, tagged, noted, tag, exclude_tag, color} = filters();
    if (!(marked || tagged || noted || tag || exclude_tag || color)) return;
    clearTimeout(tagTimer);
    tagTimer = setTimeout(() => { if (active()) load(true); }, 180);
  }
  win.addEventListener('bridge:annotations-changed', ({detail}) => {
    if (detail?.type !== 'gallery') return;
    const apply = item => {
      if (!item || JSON.stringify([item.scope, item.relative]) !== detail.id) return;
      item.annotation = {...item.annotation, ...detail};
      if (Array.isArray(detail.tags)) item.tags = detail.tags;
      if (typeof detail.favorite === 'boolean') item.favorite = detail.favorite;
      const card = cards.get(key(item));
      if (card) {
        if (Array.isArray(detail.tags)) paintTags(card);
        if (typeof detail.favorite === 'boolean' && card.star) paintStar(card.star, item);
      }
      if (current === item && typeof detail.favorite === 'boolean') paintDetailFavorite(item);
    };
    apply(current);
    apply(loaded.get(detail.id));
    refreshMarkFilters();
  });
  win.addEventListener('blur', stopPreview);
  if (tab) {
    const observer = new win.MutationObserver(() => {
      if (!active()) return leave();
      // Direct gallery links can load before the instance picker receives its options.
      if (stackOwner === '' && instance.value) {
        restoreStacks(instance.value);
        syncWatch();
        if (stackMode && !trash) void refreshMetadata({edited:true, keepFailures:true});
      }
    });
    observer.observe(tab, {attributes:true, attributeFilter:['class']});
    observer.observe(tab.closest('main'), {attributes:true, attributeFilter:['hidden']});
    observer.observe(instance, {childList:true});
  }
  const copies = new Map(), chosenCopies = new Map();
  let exportMode = 'original', listed = [], shareJob = 0, listGeneration = 0;
  const shareEnabled = () => exportMode !== 'original';
  const listScope = () => exportMode === 'encrypted' ? 'encrypted' : 'share';
  function updateExportInfo() {
    if (!tab) return;
    const encrypted = exportMode === 'encrypted';
    el('shelfExportInfo').hidden = !encrypted;
    const info = el('previewExportInfo');
    info.hidden = el('previewExport').hidden;
    info.textContent = '直接拖动平移 · Alt 或长按拖出' + (encrypted ? ' · ' + el('shelfExportInfo').textContent : '');
  }
  function setExportMode(mode, generate = false) {
    if (!['original','share','encrypted'].includes(mode)) return;
    win.dispatchEvent(new CustomEvent('shelf:export-mode', {detail:mode}));
    el('shelfDragStatus').hidden = true;
    const previous = listScope();
    exportMode = mode;
    el('shelfExport').value = el('previewExport').value = mode;
    el('cleanShare').checked = mode === 'share';
    el('encryptedShare').checked = mode === 'encrypted';
    el('makeShares').hidden = !shareEnabled();
    el('makeShares').disabled = false;
    shareJob++;
    el('shareProgress').textContent = el('shareProgress').title = '';
    updateExportInfo();
    listGeneration++;
    const refresh = !el('sharePanel').hidden && previous !== listScope();
    if (refresh) {
      el('sharePanel').hidden = true;
      el('shareList').setAttribute('aria-expanded','false');
    }
    if (generate && shareEnabled()) return createCopies();
    if (refresh) return listCopies();
  }
  function shareFor(item, mode) {
    if (item.scope === mode) return Promise.resolve(item);
    if (item.kind !== 'image') throw Error('分享副本仅支持静态图片');
    const id = JSON.stringify([mode,item.scope,item.relative,item.version]);
    if (!copies.has(id)) {
      const request = post(base+'copies', {...ref(item), mode}).then(row => {
        if (row?.scope !== mode || row.kind !== 'image') throw Error('分享副本类型不符');
        return row;
      }).catch(error => {
        if (copies.get(id) === request) copies.delete(id);
        throw error;
      });
      copies.set(id,request);
    }
    return copies.get(id);
  }
  function beginExport(id) {
    if (marquee?.id === id) finishMarquee(false);
    if (pointer?.id === id) {
      pointer = null;
      if (stageView.hasPointerCapture?.(id)) stageView.releasePointerCapture(id);
    }
  }
  async function listCopies(append = false) {
    const panel = el('sharePanel'), host = el('shareGrid');
    const generation = ++listGeneration, scope = listScope();
    try {
      const result = await read('copies',{scope,offset:append ? listed.length : 0});
      if (generation !== listGeneration) return;
      panel.hidden = false;
      el('shareList').setAttribute('aria-expanded','true');
      if (!append) {
        listed = []; chosenCopies.clear();
        for (const img of host.querySelectorAll('img')) release(img);
        host.replaceChildren();
      }
      el('sharePath').onclick = () => copy(result.directory);
      el('shareTotal').textContent = (scope === 'encrypted' ? '加密配方' : '无数据副本') + ' · ' + result.count;
      for (const item of result.items) {
        item.external = true; item.source = scope;
        const frame = button('',item.name,() => open(item,listed));
        frame.className = 'ms-frame';
        const image = media(item,false);
        const row = node('div','ms-share-card'), check = node('input','ms-check');
        check.type = 'checkbox'; check.setAttribute('aria-label','选择分享副本 ' + item.name);
        check.onchange = () => check.checked ? chosenCopies.set(item.name,item) : chosenCopies.delete(item.name);
        frame.append(image); row.append(frame,check); host.append(row);
        const dispose = win.bindShelfDrag?.(image,item,() => [...chosenCopies.values()]);
        if (dispose) disposers.set(image,dispose);
        listed.push(item);
      }
      el('moreShares').hidden = listed.length >= result.count;
    } catch(e) { if (generation === listGeneration) el('shareProgress').textContent = message(e); }
  }
  async function createCopies() {
    if (el('makeShares').disabled || !shareEnabled()) return;
    const items = selection(), out = el('shareProgress'), mode = exportMode;
    if (!items.length) { out.textContent = '尚未选择图片'; return listCopies(); }
    const job = ++shareJob;
    el('makeShares').disabled = true;
    let success = 0;
    const failed = [];
    try {
      for (const [index,item] of items.entries()) {
        if (job !== shareJob) return;
        out.textContent = '正在生成 ' + (index+1) + ' / ' + items.length;
        try {
          await shareFor(item,mode);
          success++;
        } catch(error) { failed.push(label(item) + ' · ' + message(error)); }
      }
      if (job !== shareJob) return;
      out.textContent = '已处理 ' + success + ' 张' + (failed.length ? '，失败 ' + failed.length + ' 张 · ' + failed[0] : '');
      out.title = failed.join('\n');
      await listCopies();
    } finally { if (job === shareJob) el('makeShares').disabled = false; }
  }
  function closeForDocument(source) {
    if (session?.trigger?.ownerDocument === source) close();
  }
  if (!tab) {
    win.MediaShelf = {open,close,closeForDocument,compareImages:startCompare};
    return;
  }
  el('shelfExport').onchange = el('previewExport').onchange = e => setExportMode(e.target.value);
  el('cleanShare').onchange = () => setExportMode(el('cleanShare').checked ? 'share' : 'original', true);
  el('encryptedShare').onchange = () => setExportMode(el('encryptedShare').checked ? 'encrypted' : 'original', true);
  el('makeShares').onclick = createCopies;
  el('moreShares').onclick = () => listCopies(true);
  el('shareList').onclick = () => {
    if (el('sharePanel').hidden) return listCopies();
    listGeneration++;
    el('sharePanel').hidden = true;
    el('shareList').setAttribute('aria-expanded','false');
  };
  win.MediaShelf = {load, open, close, closeForDocument, manualFor, indexLimit, resourceLoad, refreshResourceLoad, copyCanvas, exportMode:() => exportMode, shareFor, beginExport,
    clearShareCache:() => copies.clear(), compareImages:startCompare};
  win.MediaShelf.openPeriod = openPeriod;
  win.MediaShelf.filenameMatches = filenameMatches;
  win.MediaShelf.assistantSelection = () => {
    if (!active() || trash || confirmState || busy || listRequest) return [];
    const items = pair ? pair.items : session ? [current] : selection();
    return items.filter(item => allowed(item) && versioned(item) && item.kind === 'image' && !item.previewOnly &&
      !errors.has(key(item)) && (!cards.has(key(item)) || sameVersion(item,cards.get(key(item)).item)))
      .slice(0, 4).map(item => ({...ref(item),name:label(item),positive:effective(item,'positive').slice(0,2400)}));
  };
  win.MediaShelf.assistantDetails = async refs => {
    return Promise.all(refs.map(async item => {
      const data = await read('detail', ref(item));
      if (!sameVersion(item,data) || !allowed(data) || !versioned(data) || data.kind !== 'image') {
        throw Error('图库作品已变更，请重新选择');
      }
      return {名称:label(data),版本:data.version,正向词:effective(data,'positive').slice(0,2400)};
    }));
  };
})(window, document);
