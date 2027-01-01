// Adapt intake's read-only sources to the shelf. A drop is not an import.
(() => {
  'use strict';
  const tab = $('#tab-gal');
  const maxBytes = 11 * 1024 * 1024;
  const scanLimit = 8 * 1024 * 1024;
  const scanHint = '超过 8 MiB 的图片仅显示本地缩略图，无法反查。';
  const shelf = () => window.MediaShelf;
  const notes = window.BridgeAnnotations;
  let detailRequest, scans;
  const active = (signal, node) => !signal.aborted && node.isConnected &&
    (!node.closest || !node.closest('dialog') || node.closest('dialog').open) && visible();
  const action = (name, fn, signal) => {
    const el = document.createElement('button');
    el.type = 'button'; el.textContent = name;
    el.onclick = async () => {
      if (el.disabled || signal?.aborted) return;
      el.disabled = true;
      try { await fn(); } catch (e) { if (!signal?.aborted) toast(e.message); }
      finally { el.disabled = false; }
    };
    return el;
  };
  if (!tab || !shelf()) return;
  const ui = document.createElement('dialog');
  ui.className = 'shelf-library';
  ui.setAttribute('aria-labelledby', 'libraryTitle');
  ui.innerHTML = `<div class="row"><h2 id="libraryTitle">库内与临时图片</h2><button type="button" data-close>关闭</button></div>
    <div class="row"><select aria-label="查看来源"><option value="indexed">已索引图片</option><option value="all">全部库内图片</option><option value="vault">画风库</option><option value="upload">已上传</option><option value="temporary">临时查看</option></select>
    <input type="search" aria-label="筛选图片" maxlength="2048"><span class="hint" role="status"></span></div>
    <div class="library-grid" data-no-preview></div><div class="row" data-bottom></div>`;
  document.body.append(ui);
  ui.querySelector('[data-close]').onclick = closeLibrary;
  const picker = ui.querySelector('select'), query = ui.querySelector('input');
  const message = ui.querySelector('[role=status]'), grid = ui.querySelector('.library-grid');
  const lightbox = $('#shelfLightbox');
  const assets = '/api/intake/assets';
  const indexed = () => picker.value === 'indexed';
  const statusNames = {offline:'原图离线', missing:'原图缺失', modified:'原图已修改', moved:'原图已移动', denied:'原图无访问权限'};
  let request, renderTimer, resumeAt, first, suspended, instance;
  const comparisons = new Map();
  let scope, cursor, total, items = [], legacy = [], retry = false;
  const dropped = [];
  const say = value => { message.textContent = value; };
  const visible = () => tab.classList.contains('active') && !$('main').hidden && !document.hidden;
  // Close a pending import/inspection when navigation hides the gallery.
  if (typeof MutationObserver === 'function') {
    const leave = new MutationObserver(() => {
      if (!tab.classList.contains('active') || $('main').hidden) {
        closeLibrary();
      }
    });
    leave.observe(tab,{attributes:true,attributeFilter:['class']});
    leave.observe($('main'),{attributes:true,attributeFilter:['hidden']});
  }
  function cancelReads() {
    clearTimeout(renderTimer);
    request?.abort();
    request = null;
    scans?.schedule();
  }
  function closeLibrary() {
    cancelReads();
    suspended = null;
    first = null;
    resumeAt = null;
    view.clear();
    items = [];
    legacy = [];
    if (ui.open) ui.close();
  }
  ui.addEventListener('cancel', closeLibrary);
  ui.addEventListener('close', () => { if (!ui.open) closeLibrary(); });
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) {
      cancelReads();
      detailRequest?.abort();
      if (ui.open) {
        suspended ||= {focus:document.activeElement?.closest?.('.library-card')?.dataset.index};
        resumeAt ??= view.anchor() ?? grid.scrollTop;
        view.clear();
        picker.disabled = query.disabled = more.disabled = true;
      }
      for (const item of dropped) {
        if (item.url) URL.revokeObjectURL(item.url);
        item.url = '';
      }
      return;
    }
    if (!suspended || !ui.open || !visible()) return;
    const {signal} = request = new AbortController();
    try {
      const [host, registry] = await Promise.all([api('/api/instances', {signal}), api('/api/plugins', {signal})]);
      if (signal.aborted || !visible()) return;
      const enabled = new Set(registry.plugins.map(p => p.id));
      const expected = instance || $('#instanceSel')?.value;
      if ((expected && expected !== host.active) || !registry.local_admin || !enabled.has('gallery') ||
          (picker.value !== 'temporary' && !enabled.has('intake'))) {
        closeLibrary();
        return;
      }
      const {focus} = suspended;
      instance = host.active;
      suspended = request = null;
      picker.disabled = query.disabled = more.disabled = false;
      if (!items.length) return refresh();
      resumeLibrary();
      scans?.schedule();
      if (focus != null) grid.querySelector('[data-index="' + focus + '"] .library-detail')?.focus({preventScroll:true});
    } catch (error) {
      if (!signal.aborted) {
        request = null;
        scans?.schedule();
        say('暂时无法核对实例，请切回重试。' + error.message);
      }
    }
  });
  function resumeLibrary() {
    if (suspended || resumeAt == null || !ui.open || !visible()) return;
    const anchor = resumeAt;
    resumeAt = null;
    view.set(items, anchor);
    showCount();
  }
  lightbox.addEventListener('close', () => {
    if (lightbox.open) return;
    detailRequest?.abort();
    resumeLibrary();
  });
  const local = item => item.source === 'temporary';
  const previewOnly = item => local(item) && item.size > scanLimit;
  const file64 = async file => {
    if (file.size > maxBytes) throw new Error('入库解析每张图片最多 11 MiB。');
    return fileToBase64(file);
  };
  function toShelf(row) {
    if (!row.scope || !row.path || !['vault','upload'].includes(row.kind)) throw new Error('图片来源缺少标识。');
    return {external:true, name:row.name, source:row.kind, scope:row.scope, relative:row.path,
      kind:'image', size:row.size, mtime:row.mtime, url:'/api/intake/file?path='+encodeURIComponent(row.path)};
  }
  async function locate(item, signal) {
    const params = new URLSearchParams({type:item.source, library:item.scope, key:item.relative});
    const fresh = toShelf(await api('/api/intake/locate?' + params, {signal}));
    if (fresh.scope !== item.scope || fresh.relative !== item.relative || fresh.source !== item.source ||
        (item.external && (fresh.mtime !== item.mtime || fresh.size !== item.size))) {
      throw new Error('来源或图片已变化，请刷新。');
    }
    return fresh;
  }
  const reference = ({scope, resource_id, version}) => new URLSearchParams({scope, resource_id, version});
  function indexedItem(row, pageScope) {
    if (!pageScope || row.scope !== pageScope || !row.resource_id || !row.version || row.kind !== 'image') {
      throw new Error('资源索引或版本已变化，请刷新。');
    }
    return {external:true, source:'asset', kind:'image', name:row.slug || row.caption || '资源 #' + row.id,
      scope:row.scope, resource_id:row.resource_id, version:row.version, last_status:row.last_status};
  }
  async function readAsset(item, signal) {
    const ref = reference(item);
    const data = await api(assets + '?' + ref, {signal});
    if (data.scope !== item.scope || data.resource_id !== item.resource_id || data.version !== item.version) {
      throw new Error('资源索引或版本已变化，请刷新。');
    }
    const original = data.variants.find(v => v.role === 'original');
    const ext = {'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp'}[original?.mime];
    if (!ext) throw new Error('原图记录已变更，请刷新。');
    // The index does not expose file names. Keep the annotation ID shared with intake.
    const name = '资源-' + data.id + '.' + ext;
    const detail = {...item, name, relative:name, id:data.id, size:original.size, last_status:data.last_status,
      preview:assets + '/preview?' + ref + '&size=640', url:assets + '/original?' + ref};
    const meta = data.prompt || data.style || {};
    const model = data.style?.model || meta.model;
    return {detail, meta:{...meta, model:typeof model === 'string' ? model : model?.unet,
      size:meta.size?.length ? meta.size : [original.width,original.height]}};
  }
  async function scanItem(item, signal) {
    const detail = local(item) ? item : await locate(item, signal);
    const body = local(item) ? {temporary:true, name:item.name, data_b64:await file64(item.file)} : {path:item.relative};
    signal.throwIfAborted();
    const meta = await api('/api/intake/scan', {method:'POST', body:JSON.stringify({...body, gallery:true}), signal});
    return {detail, meta};
  }
  async function readItem(item) {
    cancelReads();
    if (previewOnly(item)) return say(scanHint);
    request = new AbortController();
    const {signal} = request;
    say('正在提取生成参数…');
    try {
      const {detail, meta} = await (item.source === 'asset' ? readAsset(item, signal) : scanItem(item, signal));
      if (signal.aborted || !visible()) return;
      const settings = {...meta.sampler};
      if (settings.seed_text!=null) settings.seed = settings.seed_text;
      if (settings.sampler) settings.sampler_name = settings.sampler;
      if (Array.isArray(meta.size) && meta.size[0] && meta.size[1]) [settings.width,settings.height]=meta.size;
      for (const key of ['width','height']) if (meta[key]) settings[key]=meta[key];
      const auto = {positive:meta.positive || '', negative:meta.negative || '', original:meta.original, settings,
        source:meta.source || meta.format || '', loras:meta.loras || (meta.groups || []).flatMap(group => group.loras || [])};
      if (item.source === 'asset') auto.model = meta.model || '';
      if (ui.open && !local(item) && resumeAt == null) {
        resumeAt = view.anchor() ?? grid.scrollTop;
        say('');
        view.clear();
      }
      await shelf().open({...detail, ...auto, auto, manual:{}, source:item.source, missingLoras:meta.missing_loras});
      if (local(item) && !signal.aborted) closeLibrary();
    } catch (error) {
      if (!signal.aborted && visible()) {
        if (!lightbox.open) resumeLibrary();
        say(error.message);
        toast(error.message);
      }
    } finally {
      if (!signal.aborted) {
        request = null;
        scans?.schedule();
      }
    }
  }
  window.openShelfNote = jump => {
    if (!visible() || !['vault','upload'].includes(jump.type) || jump.parts?.length !== 2) return;
    const [scope,relative] = jump.parts;
    return readItem({source:jump.type, scope, relative});
  };
  window.openIndexedImage = (row, scope) => {
    const panels = window.agentBridgePanels;
    if (!panels?.localAdmin?.() || !panels.list().some(panel=>panel.id==='intake')) return;
    const item = indexedItem(row, scope);
    if (!visible()) panels.openTab('gal');
    if (visible()) return readItem(item);
  };
  // Object URLs on mounted thumbnails expire when the virtual window moves.
  // Keep the filtered group's source identities for paging and comparison.
  function previewRow(item) {
    const row = {external:true, previewOnly:true, kind:'image', source:'preview',
      name:item.name, relative:item.name, url:item.url};
    if (item.source === 'asset') {
      const ref = reference(item);
      row.preview = assets + '/preview?' + ref + '&size=640';
      row.url = assets + '/original?' + ref;
    } else if (local(item)) {
      item.url ||= URL.createObjectURL(item.file);
      row.url = item.url;
    } else {
      row.checkSource = signal => locate(item, signal);
    }
    return row;
  }
  function quickView(item) {
    const index = items.indexOf(item);
    if (index < 0 || !ui.open || lightbox.open) return;
    cancelReads();
    showCount();
    const rows = items.map(previewRow);
    return shelf().open(rows[index], rows);
  }
  function paintChoice(button, item) {
    const text = !first ? '对比' : first === item ? '取消 A' : '对比 B';
    button.textContent = text;
    button.setAttribute('aria-label', (first ? text : '选为对比 A') + ' · ' + item.name);
    button.setAttribute('aria-pressed', String(first === item));
  }
  function compare(item) {
    if (!ui.open || lightbox.open || !items.includes(item)) return;
    const a = first;
    first = a ? null : item;
    comparisons.forEach(paintChoice);
    if (first) return say('已选 A · ' + item.name + '，请选择另一张图片');
    showCount();
    if (a === item) return;
    cancelReads();
    shelf().compareImages([previewRow(a), previewRow(item)]);
  }
  ui.addEventListener('keydown', event => {
    if (event.isComposing || event.defaultPrevented || lightbox.open) return;
    if (event.key === 'Escape' && first) {
      event.preventDefault();
      compare(first);
    } else if (event.key === 'Enter' && event.altKey && !event.ctrlKey && !event.metaKey) {
      const card = event.target.closest('.library-card') || grid.querySelector('.library-card:hover');
      if (!card) return;
      event.preventDefault();
      if (!event.repeat) card.querySelector('.library-preview').click();
    }
  });
  function createCard(item, index) {
    const card = document.createElement('div');
    card.className = 'library-card';
    card.setAttribute('data-index', String(index));
    if (local(item) && !item.url) item.url = URL.createObjectURL(item.file);
    const btn = action('', () => readItem(item));
    btn.className = 'library-detail';
    btn.setAttribute('aria-keyshortcuts', 'Alt+Enter');
    const img = new Image();
    img.alt = '';
    img.onerror = () => {
      const text = document.createElement('small');
      text.textContent = '预览不可用';
      img.hidden = true;
      img.after(text);
    };
    const label = document.createElement('span');
    const status = statusNames[item.last_status];
    label.textContent = status ? status + ' · ' + item.name : item.name;
    btn.title = previewOnly(item) ? item.name + ' · ' + scanHint : label.textContent;
    btn.append(img, label);
    const url = item.source === 'asset' ? assets + '/preview?' + reference(item) + '&size=320' : item.url;
    window.ShelfGrid.image(img, url);
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.textContent = '预览';
    preview.onclick = () => quickView(item);
    preview.className = 'library-preview';
    preview.title = '预览（Alt+Enter）';
    preview.setAttribute('aria-label', '预览 · ' + item.name);
    const pair = document.createElement('button');
    pair.type = 'button';
    pair.onclick = () => compare(item);
    comparisons.set(item, pair);
    paintChoice(pair, item);
    const tools = document.createElement('div');
    tools.className = 'library-tools';
    tools.append(preview, pair);
    card.append(btn, tools);
    return card;
  }
  const more = action('加载更多', fetchPage);
  const view = window.ShelfGrid({grid, scroller:grid, create:createCard,
    dispose:(card, item) => {
      comparisons.delete(item);
      window.ShelfGrid.release(card.firstElementChild.firstElementChild);
    },
    nearEnd:() => {
      if (indexed() && !more.hidden && !retry) fetchPage();
    }
  });
  function showCount() {
    if (picker.value === 'temporary') {
      more.hidden = true;
      return say(items.some(previewOnly) ? scanHint : `临时查看 ${items.length} 张 · 仅在点击入库后保存`);
    }
    const loaded = indexed() ? items.length : legacy.length;
    more.hidden = indexed() ? !cursor : loaded >= total;
    if (indexed()) return say(loaded ? `已载入 ${loaded} / ${total}` : '没有匹配的图片');
    say(`当前 ${items.length} 张 · 已载入 ${loaded} / ${total}`);
  }
  function matching(rows) {
    const term = query.value.trim().toLowerCase();
    return rows.filter(x => (picker.value==='all' || x.source===picker.value) && x.name.toLowerCase().includes(term));
  }
  async function indexedPage(signal) {
    const term = query.value.trim();
    const params = new URLSearchParams({view:'image', limit:100});
    if (term) params.set('filters', JSON.stringify({q:term}));
    if (scope) params.set('scope', scope);
    if (cursor) params.set('cursor', cursor);
    let page;
    try {
      page = await api(assets + '?' + params, {signal});
    } catch (error) {
      if (!scope && error.status === 404) return null;
      throw error;
    }
    // Older hosts ignore view and return the legacy asset search shape.
    if (!scope && !page.counts && Array.isArray(page.items) && !('next_cursor' in page)) return null;
    if (!page.scope || (scope && scope !== page.scope) || !page.counts || !('next_cursor' in page)) {
      throw new Error('资源索引已变化，请重新打开库内图片。');
    }
    if (!term && !scope && page.counts.total === 0 && !page.items.length) return null;
    return page;
  }
  async function fetchPage() {
    if (request || resumeAt != null || !ui.open || !visible()) return;
    request = new AbortController();
    const {signal} = request;
    say('正在读取图片…');
    try {
      const page = indexed() ? await indexedPage(signal) : null;
      if (signal.aborted) return;
      let next;
      if (page) {
        next = page.items.map(row => indexedItem(row, page.scope));
        scope = page.scope;
        cursor = page.next_cursor;
        total = page.counts.total;
      } else {
        if (indexed()) {
          picker.value = 'all';
          query.placeholder = '筛选已载入的图片';
        }
        const res = await api('/api/intake/gallery?limit=100&offset=' + legacy.length, {signal});
        if (signal.aborted) return;
        const rows = res.items.map(toShelf);
        legacy.push(...rows);
        total = res.total;
        next = matching(rows);
      }
      retry = false;
      more.textContent = '加载更多';
      if (items.length) view.append(next);
      else view.set(next);
      items.push(...next);
      showCount();
    } catch (error) {
      if (!signal.aborted) {
        retry = true;
        more.hidden = false;
        more.textContent = '重试';
        say(error.message);
      }
    } finally {
      if (!signal.aborted) {
        request = null;
        scans?.schedule();
      }
    }
  }
  function refresh(delay = false) {
    cancelReads();
    suspended = null;
    first = null;
    resumeAt = null;
    more.hidden = true;
    retry = false;
    more.textContent = '加载更多';
    view.clear();
    items = [];
    cursor = null;
    query.placeholder = indexed() ? '搜索提示词、画风、模型或 LoRA' : '筛选已载入的图片';
    function load() {
      if (indexed() || (picker.value !== 'temporary' && !legacy.length)) return fetchPage();
      items = matching(picker.value === 'temporary' ? dropped : legacy);
      view.set(items);
      showCount();
    }
    if (delay) renderTimer = setTimeout(load, 180);
    else return load();
  }
  function browse(temporary=false) {
    instance = $('#instanceSel')?.value;
    picker.disabled = query.disabled = more.disabled = false;
    if (!ui.open) ui.showModal();
    picker.value = temporary ? 'temporary' : 'indexed';
    query.value = '';
    scope = null;
    legacy = [];
    return refresh();
  }
  picker.onchange = () => {
    scope = null;
    if (indexed()) legacy = [];
    return refresh();
  };
  query.oninput = () => refresh(true);
  ui.querySelector('[data-bottom]').append(more, action('清空临时图片', () => {
    if (suspended) return;
    for (const item of dropped) URL.revokeObjectURL(item.url);
    dropped.length = 0;
    if (picker.value === 'temporary') refresh();
  }));
  const input=document.createElement('input'); input.type='file';input.multiple=true;input.accept='image/png,image/jpeg,image/webp';
  function addFiles(files, {inspectSingle = true} = {}) {
    const incoming = [...files].filter(file => file.size > 0 && (/\.(png|webp|jpe?g)$/i.test(file.name) ||
      /^image\/(png|jpeg|webp)$/i.test(file.type)) && file.size <= maxBytes);
    if (!incoming.length) return toast('请选择 PNG、JPEG 或 WebP，单张不超过 11 MiB。');
    const selected = incoming.slice(0, Math.max(0, 48-dropped.length));
    for (const file of selected) dropped.unshift({source:'temporary', external:true, kind:'image', name:file.name,
      file, size:file.size, scope:'temporary', relative:file.name, url:URL.createObjectURL(file)});
    browse(true);
    if (selected.length!==files.length) say('已跳过不支持、超过 11 MiB 或超过临时上限（48 张）的图片。' +
      (selected.some(file => file.size > scanLimit) ? scanHint : ''));
    else if (inspectSingle && selected.length === 1) readItem(dropped[0]);
  }
  window.openGalleryFiles = addFiles;
  window.addEventListener('paste', event => {
    if (event.defaultPrevented || !event.clipboardData || !visible() || suspended || lightbox.open ||
        window.agentBridgePanels?.current?.()) return;
    const path = event.composedPath?.() || [event.target];
    const editing = node => node?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(node?.tagName);
    if (editing(document.activeElement) || path.some(editing)) return;
    if (path.some(node => node.tagName === 'DIALOG' && node !== ui)) return;
    const files = window.StudioImageDrop?.imageFiles?.(event.clipboardData);
    if (!files?.length) return;
    event.preventDefault();
    // Clipboard contents stay local until the user explicitly opens a card for inspection.
    addFiles(files, {inspectSingle:false});
  });
  input.onchange=()=>{addFiles(input.files);input.value='';};
  for (const el of [tab,ui]) {
    el.addEventListener('dragover',e=>{if(e.dataTransfer?.types.includes('Files')) e.preventDefault();});
    el.addEventListener('drop',e=>{
      if (e.defaultPrevented || !e.dataTransfer?.files.length || !visible()) return;
      if (el === tab && window.StudioImageDrop) return;
      e.preventDefault();addFiles(e.dataTransfer.files);
    });
  }
  const libraryTools = $('#shelfLibraryTools');
  if (libraryTools) {
    const temporary = action('临时查看', () => input.click());
    temporary.title = '选择图片，或在图库直接粘贴截图和图片文件';
    libraryTools.append(action('库内图片', () => browse()), temporary);
  }
  const scanPreference = () => 'mimi.gallery.auto.' + $('#instanceSel').value;
  const loadScans = async () => {
    const {mountScans} = await import('/static/shelf-scans.js');
    if (!scans) {
      const dialog = document.createElement('dialog');
      dialog.className = 'shelf-scans';
      dialog.setAttribute('aria-labelledby','scanTitle');
      dialog.innerHTML = `<h2 id="scanTitle">索引管理</h2>
        <select aria-label="扫描目录"></select>
        <label><input type="checkbox"> 自动更新当前实例输出目录（在此浏览器记住，隐藏时暂停）</label>
        <p role="status"></p>
        <div><button data-start>增量扫描 / 续扫</button><button data-pause>暂停</button><button data-full>全量核对</button></div>
        <div><button data-show>查看已索引图片</button><button data-close>关闭</button></div>`;
      document.body.append(dialog);
      scans = mountScans({api, dialog, browse, visible, reading:() => !!request, scanPreference});
    }
    return scans;
  };
  const manageIndex = async () => {
    const index = await loadScans();
    if (visible()) return index.open();
  };
  async function restoreIndex() {
    if (scans) return scans.restore();
    if (!$('#instanceSel').value || !window.agentBridgePanels?.ready() || !window.agentBridgePanels.localAdmin()) return;
    try {
      if (!window.localStorage.getItem(scanPreference())) return;
      await (await loadScans()).restore();
    } catch (error) { console.warn('自动更新暂未恢复', error.message); }
  }
  window.addEventListener('shelf:access', restoreIndex);
  if (window.MutationObserver) new MutationObserver(restoreIndex).observe($('#instanceSel'), {childList:true});
  libraryTools?.append(action('索引管理', manageIndex));
  ui.querySelector('[data-bottom]').append(action('索引管理', manageIndex));
  const dataFor = item => ({positive:item.positive || '',negative:item.negative || '',settings:item.settings || {},
    model:item.auto?.model || '',loras:item.auto?.loras || []});
  function save(item, json) {
    const d = dataFor(item);
    const body=json ? JSON.stringify(d,null,2) : `正向提示词\n${d.positive}\n\n负向提示词\n${d.negative}\n\n参数\n${JSON.stringify(d.settings,null,2)}\n\nLoRA\n${JSON.stringify(d.loras)}`;
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob([body],{type:json?'application/json':'text/plain;charset=utf-8'}));
    a.download=item.name+(json?'.json':'.txt');a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  }
  async function importSource(item, signal) {
    if (local(item)) return {data_b64:await file64(item.file)};
    if (item.external && item.source !== 'asset') {
      await locate(item, signal);
      return {path:item.relative};
    }
    if (item.size>maxBytes) throw new Error('入库每张图片最多 11 MiB。');
    const res=await fetch(item.url,{cache:'no-store',signal});
    if (!res.ok) throw new Error('图片已变更或移除，请刷新。');
    return {data_b64:await file64(await res.blob())};
  }
  function showMissingLoras(warning, names) {
    warning.hidden = !names?.length;
    warning.textContent = warning.hidden ? '' : '本地缺少 LoRA：' + names.join('、');
  }
  async function chooseLibrary(item,box,signal,warning) {
    const host = $('#instanceSel')?.value;
    const current = () => active(signal,box) && host === $('#instanceSel')?.value;
    const {libraries,defaults}=await api('/api/intake/libraries',{signal});
    if (!current()) return;
    const choices=document.createElement('select');choices.setAttribute('aria-label','选择入库目标');
    const targets = new Map();
    for (const lib of libraries) {
      if(lib.enabled===false || !['prompt-json','style-md'].includes(lib.type)) continue;
      const type=lib.type==='prompt-json'?'提示词':'画风';
      targets.set(lib.id, lib.type === 'prompt-json' ? 'prompt' : 'style');
      choices.add(new Option(`${type} · ${lib.name||lib.id}${defaults?.[lib.type]===lib.id?'（默认）':''}`,lib.id));
    }
    if(!choices.options.length) throw new Error('请先在图片入库工作台启用提示词库或画风库。');
    const submit = (label, fn) => action(label, async () => {
      const id = choices.value;
      if (choices.disabled || !targets.has(id) || !current()) return;
      choices.disabled = true;
      try { await fn(id); }
      finally { choices.disabled = false; }
    }, signal);
    const send=submit('确认入库',async target=>{
      const source=await importSource(item,signal);
      if(!current() || target!==choices.value) return;
      const result=await post('/api/intake/import',{...source,targets:[target]});
      if (active(signal,box) && result.lora_checked) showMissingLoras(warning, result.missing_loras);
      const first=result.results?.[0];
      toast(first?.duplicate?'目标库已有该图片':first?.ok?'已导入所选库':first?.error||'入库未完成，请检查目标库');
    });
    const info=document.createElement('small'); info.textContent='导入原图及内嵌参数，图库补录不会改写原图。';
    box.replaceChildren(choices,send,info);
    if (item.external || item.trash_id != null || !item.version || !item.scope || !item.relative ||
        !/[.](png|jpe?g|webp)$/i.test(item.name) || typeof sendToPanel !== 'function') return;
    const {scope, relative, version} = item;
    const params = new URLSearchParams({scope,relative,version});
    box.insertBefore(submit('带补录去素材页确认', async id => {
      const manual = {...shelf().manualFor(item)};
      if (!Object.keys(manual).length) throw Error('请先勾选要带入的正向或负向补录。');
      if (item.size > scanLimit) throw Error('素材页仅支持 8 MiB 以内的图片。');
      const response = await fetch('/api/gallery/file?' + params, {cache:'no-store',mode:'same-origin',redirect:'error',signal});
      if (!response.ok) throw Error('图片已变更或移除，请刷新。');
      const blob = await response.blob();
      if (!current()) return;
      if (item.scope !== scope || item.relative !== relative || item.version !== version || id !== choices.value ||
          JSON.stringify(manual) !== JSON.stringify(shelf().manualFor(item))) throw Error('作品、补录或目标已变化，请重新确认。');
      if (!blob.size || blob.size > scanLimit || blob.size !== item.size || !['image/png','image/jpeg','image/webp'].includes(blob.type)) {
        throw Error('无法核对原图，请刷新后重试。');
      }
      const file = new File([blob],item.name,{type:blob.type});
      const panels = window.agentBridgePanels;
      if (!panels?.ready() || !panels.localAdmin() || !panels.list().some(panel => panel.id === 'intake')) {
        throw Error('请在本机管理员工作台启用图片入库。');
      }
      shelf().close();
      sendToPanel('intake','dropzone',{type:'bridge.material',file,target:targets.get(id),library_id:id,manual});
    }),info);
  }
  async function useAsInput(item, element, signal) {
    const slots = activeImageSlots();
    if (!slots.length || state.loading) throw new Error('请先在创作台选择带有图像输入的工作流。');
    const slot = await chooseImageSlot(slots,'把图库作品填入哪个输入？');
    if (!slot) return;
    const live = imageSlotSnapshot(slot.input);
    const current = () => live() && active(signal,element);
    if (!current()) return;
    if (item.size>maxBytes) throw new Error('参考图超过上传大小限制。');
    const file=local(item)?item.file:await fetch(item.url,{cache:'no-store',signal}).then(r=>{
      if(!r.ok) throw new Error('素材已移动或变更。');
      return r.blob();
    });
    const [data,preview]=await Promise.all([file64(file),imageThumbnail(file).catch(()=>'')]);
    if (!current()) return;
    const ref=await post('/api/upload',{filename:item.name,data});
    if (!current()) return toast('输入或详情已变化，未填入参考图。');
    fillImageSlot(slot.input,ref.ref,preview);
    if (item.source === 'asset' && window.WorkReferences) {
      window.WorkReferences.input(draftLinks,item,ref.ref);
      scheduleDraft();
    }
    element.closest('dialog')?.close();switchPage('gen');toast('已填入 '+(slot.f.label||slot.f.key)+' · 可撤回');
  }
  window.addEventListener('shelf:detail',({detail:item})=>{
    detailRequest?.abort();
    detailRequest = new AbortController();
    const {signal} = detailRequest;
    const el=$('#shelfExtraActions'); if(!el || !item) return;
    el.replaceChildren();
    if (item.source === 'asset' && window.MimiWorks?.related) {
      el.append(action('查看关联原图',()=>window.MimiWorks.related({resource:window.WorkReferences.resource(item)})));
    }
    if (item.external && !local(item) && notes) {
      const slot=document.createElement('div'); el.append(slot);
      const key = item.source === 'asset' ? item.id : item.relative;
      notes.mount(slot,{type:item.source,id:notes.key(item.scope,key),title:item.name,
        getText:async()=>[item.positive,item.negative].filter(Boolean).join('\n'),onJump:()=>readItem(item)});
    }
    el.append(action('导出 TXT',()=>save(item,false)),action('导出 JSON',()=>save(item,true)),
      action('推送到参数节点',async()=>{
        const d=dataFor(item);
        await post('/api/intake/push-node',{source:'gallery',title:item.name,fields:{positive:d.positive,negative:d.negative,
          settings:JSON.stringify(d.settings),extra_metadata:JSON.stringify(d)}});
        toast('已推送到 Image Meta Inspector');
      }));
    if(item.kind==='image') {
      if (item.source === 'asset' && statusNames[item.last_status]) {
        const status = document.createElement('small');
        status.textContent = statusNames[item.last_status];
        el.append(status);
      }
      const warning=document.createElement('small');
      showMissingLoras(warning, item.missingLoras);
      el.append(warning);
      if(!item.external && item.trash_id==null && item.version && item.auto?.loras?.length){
        el.append(action('以此图做 LoRA 实验',()=>window.LoRASweep.fromGallery(item,()=>active(signal,el))));
      }
      const box=document.createElement('div');
      if(!item.default && /\.(png|jpe?g|webp)$/i.test(item.name)) el.append(action('用作参考图',()=>useAsInput(item,box,signal),signal));
      box.append(action('选择入库目标',()=>chooseLibrary(item,box,signal,warning),signal));el.append(box);
    }
  });
})();
