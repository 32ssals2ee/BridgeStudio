// Desktop: only opaque, short-lived tickets cross the WebView boundary.
// Browser: dragstart is synchronous. Never fall back to a URL or a partial batch.
(() => {
  'use strict';
  const trusted = () => window === window.top && location.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) &&
    ['/', '/index.html'].includes(location.pathname) && !document.hidden;
  const bridge = window === window.top && window.chrome?.webview;
  const bound = new WeakMap();
  let doc = '', current, lastCopy, suppressClick, noticeTimer;
  const holdMs = 450;
  const mode = () => window.MediaShelf?.exportMode?.() || 'original';

  function notify(text) {
    const overlay = document.getElementById('shelfDragStatus');
    if (overlay && document.getElementById('shelfLightbox')?.open) {
      overlay.textContent = text;
      overlay.hidden = false;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { overlay.hidden = true; }, 2700);
      return;
    }
    if (typeof window.toast === 'function') window.toast(text);
    else {
      const status = document.getElementById('galMeta');
      if (status) status.textContent = text;
    }
  }

  function reset() {
    if (!current) return;
    current.controller.abort();
    clearTimeout(current.timer);
    clearTimeout(current.hold);
    current.element.removeAttribute('data-export-ready');
    current = null;
  }
  window.addEventListener('blur', reset);
  for (const event of ['pagehide', 'pointerup', 'pointercancel', 'dragend'])
    window.addEventListener(event, reset, true);
  document.addEventListener('visibilitychange', reset);
  window.addEventListener('pointerdown', () => { suppressClick = null; }, true);
  window.addEventListener('click', e => {
    if (suppressClick && e.detail && within(suppressClick, e.target)) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
    suppressClick = null;
  }, true);
  window.addEventListener('pointermove', e => {
    const drag = current;
    if (!drag || !e.isTrusted || drag.id !== e.pointerId) return;
    if (e.buttons !== 1) return reset();
    if (!drag.hold) return;
    const distance = Math.hypot(e.clientX-drag.x, e.clientY-drag.y);
    // Start before the browser's drag threshold if the mouse moves slowly.
    // A quick move in the viewer or a selection still means pan or marquee.
    if (drag.onMove && distance >= 3) drag.onMove();
    else if (distance >= 5) reset();
  }, true);
  window.addEventListener('keydown', e => {
    if (current && e.key === 'Escape') {
      suppressClick = current.element.parentElement;
      reset();
    }
  }, true);
  window.addEventListener('shelf:export-mode', reset);

  function describe(item) {
    const {scope, relative, version, kind, size, name} = item;
    if (![scope, version].every(s => typeof s === 'string' && s.trim() && s.length <= 256 &&
        !/[/\x5c\x00-\x1f\x7f]/.test(s)) || typeof relative !== 'string' || relative.length > 2048 ||
        /[:\x5c\x00-\x1f\x7f]/.test(relative) || relative.split('/').some(p => !p || /[. ]$/.test(p)) ||
        !['image','video'].includes(kind) || !Number.isSafeInteger(size) || size < 0 ||
        name !== relative.split('/').pop() || !/\.(png|jpe?g|gif|bmp|webp|mp4|webm|mov|mkv)$/i.test(name))
      throw new Error('invalid media');
    // Rebuild the URL from the identity; never fetch an item-provided path or URL.
    return {key:{scope, relative, version}, name, kind, size};
  }

  function within(element, target) {
    return target === element || !!element?.contains?.(target);
  }

  // A card's media is inside its action button. Only that media's own target
  // (including a target nested inside it) may pass the button guard. The
  // lightbox media has no button ancestor and therefore remains draggable.
  function mediaFrameException(element, target) {
    const frame = element?.parentElement;
    return /^(IMG|VIDEO)$/.test(element?.tagName || '') && within(element, target) &&
      frame?.tagName === 'BUTTON' && frame.classList?.contains('ms-frame');
  }

  function blockedControl(element, target) {
    const control = target?.closest?.('a,button,input,textarea,select,[contenteditable=true]');
    return !!control && !mediaFrameException(element, target);
  }

  function selection(item, getSelected) {
    const source = describe(item);
    const selected = getSelected?.() ?? [];
    if (!Array.isArray(selected)) throw new Error('invalid selection');
    const hasSource = selected.some(x => x.scope === source.key.scope && x.relative === source.key.relative);
    if (!hasSource) return [source];
    if (selected.length > 64) throw new Error('too many files');
    const rows = selected.map(describe);
    const keys = rows.map(row => JSON.stringify(row.key));
    if (!keys.includes(JSON.stringify(source.key)) || new Set(keys).size !== keys.length)
      throw new Error('stale or duplicate selection');
    return rows;
  }

  function validSelection(drag) {
    if (drag !== current) return false;
    const rows = drag.selection();
    if (rows && JSON.stringify(rows) === drag.snapshot) return true;
    reset();
    notify(rows ? '拖放选择已变化，请重新拖动。' : '拖放选择无效，最多选择 64 个文件。');
    return false;
  }

  async function webFiles(rows, drag) {
    const files = [];
    const {signal} = drag.controller;
    // Bound the live File set; the desktop path never buffers media bytes.
    if (rows.reduce((sum, row) => sum + row.size, 0) > 128 * 1024 * 1024) throw new Error('too large');
    for (const {key, size, name, kind} of rows) {
      if (!validSelection(drag)) return;
      const response = await fetch('/api/gallery/file?' + new URLSearchParams(key), {
        signal, credentials:'same-origin', redirect:'error', cache:'no-store', mode:'same-origin'
      });
      if (response.status !== 200 || response.headers.get('Content-Length') !== String(size))
        throw new Error('stale media');
      const blob = await response.blob();
      if (blob.size !== size || !blob.type.startsWith(kind + '/')) throw new Error('media mismatch');
      files.push(new File([blob], name, {type:blob.type}));
    }
    return files;
  }

  function failed(drag, error) {
    if (current !== drag) return;
    reset();
    notify(drag.mode === 'original' ? '文件准备失败，请刷新图库或减少选择后重试。' :
      '已取消拖出 · ' + (error.message || '分享副本生成失败'));
  }

  async function deliver(drag) {
    if (drag !== current || !trusted() || !drag.element.isConnected || !drag.rows || !drag.press ||
        drag.doc !== doc || drag.mode !== mode() || drag.sent) return;
    if (!validSelection(drag)) return;
    // Tickets expire after six seconds. Request one only when the mouse actually moves.
    drag.sent = true;
    const press = drag.press;
    try {
      const result = await fetch('/api/desktop/gallery-ticket', {
        method:'POST', credentials:'same-origin', mode:'same-origin', redirect:'error', signal:drag.controller.signal,
        headers:{'Content-Type':'application/json'}, cache:'no-store',
        body:JSON.stringify({document:drag.doc, items:drag.rows.map(row => row.key)})
      });
      if (!result.ok) {
        if (drag.mode !== 'original') window.MediaShelf.clearShareCache();
        throw Error('文件已变化，请重试');
      }
      const reply = await result.json();
      if (!reply.ok || !/^[0-9a-f]{64}$/.test(reply.data?.ticket)) throw Error('文件准备失败');
      if (drag !== current || !trusted() || !drag.element.isConnected || doc !== drag.doc ||
          press !== drag.press || drag.mode !== mode() || !validSelection(drag)) return;
      lastCopy = press;
      bridge.postMessage('shelf-copy ' + press + ' ' + reply.data.ticket);
    } catch (error) {
      failed(drag,error);
    }
  }
  if (bridge) bridge.addEventListener('message', e => {
    if (typeof e.data !== 'string') return;
    const m = /^shelf-(ready|arm|failed) ([0-9a-f]{32})$/.exec(e.data);
    if (!m) return;
    if (m[1] === 'ready') { reset(); doc = m[2]; }
    if (m[1] === 'arm' && current && !current.hold && !current.press && doc && trusted()) {
      current.press = m[2];
      if (current.onMove) current.onMove();
      else deliver(current);
    }
    if (m[1] === 'failed' && m[2] === lastCopy) notify('拖放未完成，请刷新图库后重试。');
  });

  async function prepare(drag, rows) {
    const signal = drag.controller.signal;
    if (drag.mode !== 'original') {
      const prepared = new Map();
      for (const [index, row] of rows.entries()) {
        if (!validSelection(drag) || mode() !== drag.mode) return;
        if (row.kind !== 'image') throw Error('分享模式只支持静态图片');
        const source = {...row.key, kind:row.kind, name:row.name, size:row.size};
        if (rows.length > 1) notify('正在准备分享副本 ' + (index+1) + ' / ' + rows.length);
        const copy = await window.MediaShelf.shareFor(source,drag.mode);
        if (copy?.scope !== drag.mode || copy.kind !== 'image') throw Error('分享副本类型不符');
        prepared.set(copy.relative,describe(copy));
      }
      if (signal.aborted || mode() !== drag.mode) return;
      rows = [...prepared.values()];
    }
    if (bridge) {
      if (!drag.doc) throw new Error('桌面服务尚未就绪');
      drag.rows = rows;
      deliver(drag);
    } else {
      try { drag.files = await webFiles(rows, drag); }
      catch (error) {
        if (!signal.aborted && drag.mode !== 'original') window.MediaShelf.clearShareCache();
        throw error;
      }
    }
    if (drag === current && drag.intent && !drag.sent && validSelection(drag)) {
      drag.element.setAttribute('data-export-ready', '');
      const label = {original:'原图',share:'无数据副本',encrypted:'加密配方'}[drag.mode];
      notify(label + '已就绪 · 可拖出 ' + rows.length + ' 个文件');
    }
  }

  window.bindShelfDrag = function bindShelfDrag(element, item, getSelected) {
    bound.get(element)?.();
    const oldDraggable = element.getAttribute('draggable');
    element.setAttribute('data-shelf-drag', '');
    element.draggable = !bridge;
    function down(e) {
      reset();
      if (!trusted() || !element.isConnected || !e.isTrusted || !e.isPrimary || e.pointerType !== 'mouse' ||
          e.button !== 0 || e.buttons !== 1 || blockedControl(element, e.target)) return;
      const preview = element.closest?.('#shelfLightboxStage');
      // In a browser dragstart is synchronous. Avoid writing a copy on a plain click to preview.
      const needsCopy = !bridge && mode() !== 'original' && item.scope !== mode();
      const waitForHold = !e.altKey && (preview || element.closest?.('.ms-selecting') || needsCopy);
      if (waitForHold && item.kind !== 'image') return;
      // Snapshot at press, but report invalid selections only once the drag starts.
      const readSelection = () => {
        try { return selection(item, preview ? null : getSelected); }
        catch { return null; }
      };
      const rows = readSelection();
      const drag = current = {element, doc, mode:mode(), id:e.pointerId, x:e.clientX, y:e.clientY,
        selection:readSelection, snapshot:JSON.stringify(rows),
        intent:!!(!bridge || waitForHold || e.altKey), controller:new AbortController()};
      function begin() {
        if (current !== drag || !trusted() || !element.isConnected || drag.mode !== mode() || !validSelection(drag)) return;
        clearTimeout(drag.hold);
        drag.hold = drag.onMove = null;
        if (drag.intent) {
          suppressClick = element.parentElement;
          window.MediaShelf?.beginExport?.(drag.id);
        }
        if (drag.mode !== 'original') notify('正在生成分享副本，请保持按住');
        prepare(drag, rows).catch(error => failed(drag,error));
      }
      drag.timer = setTimeout(() => {
        if (current !== drag) return;
        reset();
        if (!drag.sent) notify('拖出超时，请重试或减少选择。');
      }, 60000);
      if (waitForHold || (!bridge && !e.altKey)) {
        drag.hold = setTimeout(begin, holdMs);
        if (!waitForHold) drag.onMove = begin;
      } else if (bridge && !drag.intent) drag.onMove = begin;
      else begin();
    }
    function start(e) {
      const drag = current;
      const dt = e.dataTransfer;
      if (bridge || !e.isTrusted || !trusted() || !element.isConnected || drag?.element !== element ||
          !drag.files || drag.mode !== mode() || !dt?.items) {
        e.preventDefault();
        if (!bridge && drag?.element === element && e.isTrusted) {
          if (!drag.hold || drag.onMove) notify('文件还未就绪，请重新按住鼠标，等就绪后再拖动。');
          reset();
        }
        return;
      }
      if (!validSelection(drag)) return e.preventDefault();
      try {
        dt.clearData();
        dt.items.clear();
        dt.effectAllowed = 'copy';
        for (const file of drag.files) {
          if (!dt.items.add(file)) throw new Error('unsupported File drop');
        }
      } catch {
        e.preventDefault();
        notify('当前浏览器不支持文件拖放。');
      } finally { reset(); }
    }
    element.addEventListener('pointerdown', down);
    element.addEventListener('dragstart', start, true);
    function unbind() {
      if (bound.get(element) !== unbind) return;
      if (current?.element === element) reset();
      element.removeEventListener('pointerdown', down);
      element.removeEventListener('dragstart', start, true);
      element.removeAttribute('data-shelf-drag');
      if (oldDraggable === null) element.removeAttribute('draggable');
      else element.setAttribute('draggable', oldDraggable);
      bound.delete(element);
    }
    bound.set(element, unbind);
    return unbind;
  };
})();
