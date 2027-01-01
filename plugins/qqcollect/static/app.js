(function () {
  'use strict';
  var L = window.QQCollectLogic;
  var $ = function (id) { return document.getElementById(id); };

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function button(label, cls, title, handler) {
    var b = el('button', cls || '', label);
    b.type = 'button';
    if (title) b.title = title;
    if (handler) b.addEventListener('click', handler);
    return b;
  }
  function notify(message, isError) {
    var box = $('notices');
    var node = el('div', 'notice' + (isError ? ' error' : ''), message);
    box.appendChild(node);
    window.setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, isError ? 6500 : 3500);
  }
  function fail(err) { notify((err && err.message) || '操作失败', true); }

  async function api(path, body, signal) {
    var opts = { cache: 'no-store', credentials: 'same-origin' };
    if (signal) opts.signal = signal;
    if (body !== undefined) {
      opts.method = 'POST';
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(body);
    }
    var url = '/api/qqcollect/' + path;
    try {
      if (window.BridgeSDK && typeof window.BridgeSDK.api === 'function') {
        return await window.BridgeSDK.api(url, opts);
      }
      var res = await fetch(url, opts);
      var json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      if (!res.ok || !json || json.ok === false) {
        var err = new Error((json && json.error && json.error.message) || ('请求失败（HTTP ' + res.status + '）'));
        err.status = res.status;
        err.code = (json && json.error && json.error.code) || '';
        throw err;
      }
      return json.data;
    } catch (error) {
      if (signal && signal.aborted) {
        var aborted = new Error('请求已取消');
        aborted.name = 'AbortError';
        throw aborted;
      }
      if (error && (error.status === 401 || error.code === 'unauthorized'
          || ((error.status === 403 || error.code === 'forbidden') && path === 'status'))) {
        state.authStopped = true;
      }
      throw error;
    }
  }

  async function copyText(text, okMessage) {
    var value = String(text || '');
    if (!value) { notify('没有可复制的内容', true); return; }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value);
        notify(okMessage || '已复制');
        return;
      }
    } catch (e) { /* fallback below */ }
    try {
      var ta = el('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand && document.execCommand('copy');
      document.body.removeChild(ta);
      notify(ok ? (okMessage || '已复制') : '浏览器未允许自动复制，请手动 Ctrl+C', !ok);
    } catch (e) { notify('复制失败，请手动 Ctrl+C', true); }
  }

  var state = {
    status: null,
    tab: 'gallery',
    filters: { group: '', q: '', source: '', model: '', lora: '', from: '', to: '', sort: 'latest' },
    limit: 48, offset: 0, total: 0, items: [],
    selected: {}, batch: false,
    maskOn: true, badgesAlways: false,
    promptOffset: 0, promptTotal: 0, promptQ: '',
    workflowOffset: 0, workflowTotal: 0, workflowQ: '',
    fileGroup: '', fileQ: '', fileExt: '', fileMinMb: '', fileMaxMb: '', fileSort: 'latest', fileSpecial: false,
    files: [], fileOffset: 0, fileTotal: 0, fileLimit: 50, fileSelected: {},
    pending: { job: false, files: false, dl: false },
    ingest: null,
    run: { detail: null, targets: [], defaultId: '' },
    text: null,
    libraries: null,
    runTargets: null,
    timers: {},
    authStopped: false,
    statusSeq: 0, recipeSeq: 0, recipeOffset: 0, itemsSeq: 0,
  };

  function loadPrefs() {
    try {
      var prefs = JSON.parse(localStorage.getItem('qqcollect.prefs') || '{}');
      if (typeof prefs.maskOn === 'boolean') state.maskOn = prefs.maskOn;
      if (typeof prefs.badgesAlways === 'boolean') state.badgesAlways = prefs.badgesAlways;
    } catch (e) { /* ignore */ }
  }
  function savePrefs() {
    try { localStorage.setItem('qqcollect.prefs', JSON.stringify({ maskOn: state.maskOn, badgesAlways: state.badgesAlways })); } catch (e) { /* ignore */ }
  }

  function isNsfw(code) {
    var groups = (state.status && state.status.config && state.status.config.groups) || [];
    for (var i = 0; i < groups.length; i++) if (groups[i].code === code) return !!groups[i].nsfw;
    return false;
  }
  function groupName(code) {
    var groups = (state.status && state.status.config && state.status.config.groups) || [];
    for (var i = 0; i < groups.length; i++) if (groups[i].code === code) return groups[i].name || code;
    return code || '';
  }
  function running() {
    var job = state.status && state.status.job;
    return !!(job && (job.state === 'running' || job.state === 'cancelling'));
  }
  function busy() {
    if (running()) return true;
    var filesJob = state.status && state.status.files_job;
    var dlJob = state.status && state.status.file_download_job;
    return !!((filesJob && filesJob.state === 'running') || (dlJob && dlJob.state === 'running'));
  }

  // ---------- status & rendering shell ----------
  function renderStatus() {
    var s = state.status;
    if (!s) return;
    var pill = $('statusPill');
    pill.className = 'pill';
    var job = s.job || { state: 'idle' };
    if (job.state === 'running') { pill.textContent = '采集中'; pill.classList.add('on'); }
    else if (job.state === 'cancelling') { pill.textContent = '取消中'; pill.classList.add('warn'); }
    else if (job.state === 'error') { pill.textContent = '上次失败'; pill.classList.add('err'); }
    else if (job.state === 'cancelled') { pill.textContent = '已取消'; pill.classList.add('warn'); }
    else { pill.textContent = '空闲'; }
    $('startBtn').disabled = running() || !s.capabilities.intake;
    $('cancelBtn').hidden = !running();
    var c = s.counts || {};
    $('trashCount').textContent = c.trash ? '(' + c.trash + ')' : '';
    var notice = $('capNotice');
    var problems = [];
    if (!s.capabilities.intake) problems.push('需要启用「画风档案库（intake）」插件才能解析图片元数据与入库。');
    if (s.config_error) problems.push(s.config_error);
    if (!s.token_exists) problems.push('尚未找到可读的 QCE token 文件，请确认 QQChatExporter 已启动并检查设置里的 token 路径。');
    notice.hidden = problems.length === 0;
    notice.textContent = problems.join(' ');
    var box = $('jobBox');
    if (!job || job.state === 'idle') { box.hidden = true; }
    else {
      box.hidden = false;
      $('jobPhase').textContent = (job.state === 'running' || job.state === 'cancelling' ? '进行中：' : '') + (job.phase || job.state);
      var bits = [];
      if (job.mode) bits.push('模式 ' + job.mode);
      if (job.groups_total) bits.push('群 ' + (job.groups_done || 0) + '/' + job.groups_total);
      ['messages', 'image_candidates', 'prefix_passed', 'prefix_skipped', 'kept', 'no_metadata', 'duplicates',
        'prompts_added', 'workflows_added', 'too_large', 'failed', 'recheck_dropped'].forEach(function (k) {
        if (job[k]) bits.push(k + ' ' + job[k]);
      });
      if (job.error) bits.push('错误：' + job.error);
      $('jobCounts').textContent = bits.join(' · ');
      $('jobLogs').textContent = (s.logs || []).slice().reverse().join('\n');
    }
    renderGroupOptions();
    renderFileGroupOptions();
    renderFileJob();
    renderFileDownloadState();
    renderRunWorkflowOptions(s.config && s.config.run_workflow);
  }

  function renderFileGroupOptions() {
    var groups = (state.status && state.status.config && state.status.config.groups) || [];
    var select = $('fileGroupFilter');
    if (!select) return;
    var current = state.fileGroup;
    clear(select);
    select.appendChild(new Option('全部群', ''));
    groups.forEach(function (g) { select.appendChild(new Option(g.name + '（' + g.code + '）', g.code)); });
    if (groups.some(function (g) { return g.code === current; })) select.value = current;
    else { select.value = ''; state.fileGroup = ''; }
  }

  function renderFileJob() {
    var box = $('fileStatus');
    if (!box || !state.status) return;
    var fj = state.status.files_job || {};
    var dj = state.status.file_download_job || {};
    var bits = [];
    if (state.status.recovered_files) bits.push('已恢复下载记录 ' + state.status.recovered_files + ' 条');
    var labels = { running: '进行中', done: '完成', error: '失败', cancelled: '已取消' };
    if (fj.state && fj.state !== 'idle') {
      var text = '扫描：' + (labels[fj.state] || fj.state) + (fj.current ? ' · ' + fj.current : '') +
        (fj.groups_total ? ' · 群 ' + (fj.groups_done || 0) + '/' + fj.groups_total : '') +
        (fj.files ? ' · 文件 ' + fj.files : '') + (fj.new ? ' · 新增 ' + fj.new : '');
      if (fj.pages) text += ' · ' + fj.pages + ' 页 · 完整目录 ' + (fj.directories || 0);
      if (fj.error) text += ' · 错误：' + fj.error;
      if ((fj.errors || []).length) text += ' · ' + fj.errors[fj.errors.length - 1];
      bits.push(text);
    }
    if (dj.state && dj.state !== 'idle') {
      var text2 = '下载：' + (labels[dj.state] || dj.state) + (dj.current ? ' · ' + dj.current : '') + ' · ' +
        (dj.done || 0) + '/' + (dj.total || 0) + (dj.failed ? ' · 失败 ' + dj.failed : '');
      if (dj.error) text2 += ' · 错误：' + dj.error;
      bits.push(text2);
    }
    box.textContent = bits.join(' ｜ ');
    var cancelBtn = $('fileCancelBtn');
    if (cancelBtn) cancelBtn.disabled = !((fj.state === 'running') || (dj.state === 'running'));
  }

  function renderGroupOptions() {
    var groups = (state.status && state.status.config && state.status.config.groups) || [];
    var select = $('groupFilter');
    var current = state.filters.group;
    clear(select);
    select.appendChild(new Option('全部群', ''));
    groups.forEach(function (g) { select.appendChild(new Option(g.name + '（' + g.code + '）', g.code)); });
    if (groups.some(function (g) { return g.code === current; })) select.value = current;
    else { select.value = ''; state.filters.group = ''; }
  }

  function renderRunWorkflowOptions(preferred) {
    var select = $('cfgRunWorkflow');
    if (!select) return;
    var value = select.value || preferred || '';
    clear(select);
    select.appendChild(new Option('（未选择）', ''));
    var list = (state.runTargets && state.runTargets.workflows) || [];
    list.forEach(function (w) { select.appendChild(new Option((w.name || w.id) + '（' + w.id + '）', w.id)); });
    if (list.some(function (w) { return w.id === value; })) select.value = value;
    else if (preferred && list.some(function (w) { return w.id === preferred; })) select.value = preferred;
  }

  function renderStatusError(err) {
    var pill = $('statusPill');
    var forbidden = err && (err.status === 403 || err.code === 'forbidden');
    pill.className = 'pill err';
    pill.textContent = forbidden ? '无权限' : '加载失败';
    var notice = $('capNotice');
    notice.hidden = false;
    notice.textContent = forbidden
      ? '需要本机管理员会话才能使用群聊采集器；当前会话无权访问接口，请使用本机管理员打开或登录后刷新。'
      : ('加载状态失败：' + ((err && err.message) || '未知错误') + '。请稍后点「刷新」重试。');
    $('startBtn').disabled = true;
    $('cancelBtn').hidden = true;
    $('jobBox').hidden = true;
  }

  function jobState(status, kind) {
    if (!status) return undefined;
    var box = kind === 'job' ? status.job : kind === 'files' ? status.files_job : status.file_download_job;
    return box && box.state;
  }

  function adoptStatus(next, kind) {
    state.status = next;
    renderStatus();
    if (L.jobTerminal(jobState(next, kind))) {
      state.pending[kind] = false;
      if (kind === 'job') refreshActive().catch(fail);
      else if (state.tab === 'files') loadGroupFiles(true).catch(fail);
    } else {
      state.pending[kind] = true;
    }
    scheduleStatusPoll();
  }

  async function refreshStatus(force, retry) {
    if (retry) state.authStopped = false;
    if (state.authStopped) return;
    var seq = ++state.statusSeq;
    try {
      var prevJob = jobState(state.status, 'job');
      var prevFiles = jobState(state.status, 'files');
      var prevDl = jobState(state.status, 'dl');
      var s = await api('status');
      if (seq !== state.statusSeq) return;
      var nextJob = jobState(s, 'job');
      var nextFiles = jobState(s, 'files');
      var nextDl = jobState(s, 'dl');
      var ended = {
        job: L.jobEnded(prevJob, nextJob) || (state.pending.job && L.jobTerminal(nextJob)),
        files: L.jobEnded(prevFiles, nextFiles) || (state.pending.files && L.jobTerminal(nextFiles)),
        dl: L.jobEnded(prevDl, nextDl) || (state.pending.dl && L.jobTerminal(nextDl)),
      };
      if (L.jobTerminal(nextJob)) state.pending.job = false;
      if (L.jobTerminal(nextFiles)) state.pending.files = false;
      if (L.jobTerminal(nextDl)) state.pending.dl = false;
      state.status = s;
      renderStatus();
      if (force) await refreshActive();
      else {
        if (ended.job) await refreshActive();
        if ((ended.files || ended.dl) && state.tab === 'files') await loadGroupFiles(true);
      }
      scheduleStatusPoll();
    } catch (err) {
      renderStatusError(err);
      fail(err);
      scheduleStatusPoll();
    }
  }
  function scheduleStatusPoll() {
    if (state.authStopped) return;
    if (state.timers.status) clearTimeout(state.timers.status);
    state.timers.status = setTimeout(function () { refreshStatus(false); }, busy() ? 2500 : 15000);
  }

  async function refreshActive() {
    if (state.tab === 'prompts') return loadCandidates('prompt', true);
    if (state.tab === 'workflows') return loadCandidates('workflow', true);
    if (state.tab === 'recipes') return loadRecipes();
    if (state.tab === 'stats') return loadStats();
    if (state.tab === 'trash') return loadTrash();
    if (state.tab === 'files') return refreshFiles();
    await loadFacets();
    return loadItems(true);
  }

  // ---------- tabs ----------
  var tabs = Array.from(document.querySelectorAll('.tabs button[data-tab]'));
  var views = Array.from(document.querySelectorAll('.view'));
  function selectTab(name) {
    var active = tabs.find(function (tab) { return tab.dataset.tab === name; });
    var target = active.getAttribute('aria-controls');
    tabs.forEach(function (tab) {
      tab.setAttribute('aria-selected', String(tab === active));
      tab.tabIndex = tab === active ? 0 : -1;
    });
    views.forEach(function (view) { view.hidden = view.id !== target; });
    $(target).setAttribute('aria-labelledby', active.id);
  }
  function setTab(name) {
    if (name !== 'gallery') state.filters.recipe = '';
    $('recipeScope').hidden = !state.filters.recipe;
    state.tab = name;
    selectTab(name);
    refreshActive().catch(fail);
  }

  // ---------- gallery ----------
  async function loadFacets() {
    try {
      var data = await api('facets?group=' + encodeURIComponent(state.filters.group || ''));
      fillSelect('sourceFilter', '全部来源', data.sources || [], state.filters.source);
      fillSelect('modelFilter', '全部底模', data.models || [], state.filters.model);
      fillSelect('loraFilter', '全部 LoRA', data.loras || [], state.filters.lora);
    } catch (e) { /* facets optional */ }
  }
  function fillSelect(id, allLabel, rows, current) {
    var select = $(id);
    clear(select);
    select.appendChild(new Option(allLabel, ''));
    rows.forEach(function (row) {
      select.appendChild(new Option(row.value + '（' + row.count + '）', row.value));
    });
    select.value = rows.some(function (r) { return r.value === current; }) ? current : '';
    if (select.value === '') {
      if (id === 'sourceFilter') state.filters.source = '';
      if (id === 'modelFilter') state.filters.model = '';
      if (id === 'loraFilter') state.filters.lora = '';
    }
  }

  function filterParams(extraOffset) {
    var p = new URLSearchParams();
    var f = state.filters;
    if (f.group) p.set('group', f.group);
    if (f.recipe) p.set('recipe', f.recipe);
    if (f.q) p.set('q', f.q);
    if (f.source) p.set('source', f.source);
    if (f.model) p.set('model', f.model);
    if (f.lora) p.set('lora', f.lora);
    if (f.sort) p.set('sort', f.sort);
    if (f.from) p.set('from', String(new Date(f.from + 'T00:00:00').getTime()));
    if (f.to) p.set('to', String(new Date(f.to + 'T23:59:59').getTime()));
    if (state.tab === 'favorites') p.set('favorite', '1');
    if (state.tab === 'bookmarks') p.set('bookmarked', '1');
    if (state.tab === 'starred') p.set('special', '1');
    p.set('limit', String(state.limit));
    p.set('offset', String(extraOffset !== undefined ? extraOffset : state.offset));
    return p;
  }

  async function loadItems(reset) {
    var seq = ++state.itemsSeq;
    if (reset) state.offset = 0;
    $('galleryInfo').textContent = '加载中…';
    try {
      var data = await api('items?' + filterParams().toString());
      if (seq !== state.itemsSeq) return;
      state.items = data.items || [];
      state.total = data.total || 0;
      renderGrid();
      renderPager();
      $('galleryInfo').textContent = state.total ? ('共 ' + state.total + ' 张' + (state.tab === 'favorites' ? ' · 收藏' : state.tab === 'bookmarks' ? ' · 书签' : state.tab === 'starred' ? ' · 特别关心' : '')) : '暂无符合条件的图片';
    } catch (err) { $('galleryInfo').textContent = ''; fail(err); }
  }

  function renderPager() {
    var pages = L.pageCount(state.total, state.limit);
    var page = Math.floor(state.offset / state.limit) + 1;
    $('galleryPager').hidden = !state.total && !state.offset;
    $('pageInfo').textContent = '第 ' + page + ' / ' + pages + ' 页 · 共 ' + state.total + ' 张';
    $('prevBtn').disabled = state.offset <= 0;
    $('nextBtn').disabled = state.offset + state.limit >= state.total;
  }

  function thumbUrl(md5, kind) { return '/api/qqcollect/media?md5=' + encodeURIComponent(md5) + '&kind=' + (kind || 'thumb'); }

  function renderGrid() {
    var grid = $('grid');
    clear(grid);
    grid.classList.toggle('batch-mode', state.batch);
    grid.classList.toggle('badges-always', state.badgesAlways);
    if (!state.items.length) return;
    state.items.forEach(function (item, index) {
      var card = el('article', 'card' + (state.selected[item.md5] ? ' selected' : ''));
      card.dataset.md5 = item.md5;
      var box = el('input', 'select-box');
      box.type = 'checkbox';
      box.checked = !!state.selected[item.md5];
      box.setAttribute('aria-label', '选择图片 ' + item.md5);
      box.addEventListener('change', function () {
        if (box.checked) state.selected[item.md5] = true; else delete state.selected[item.md5];
        card.classList.toggle('selected', box.checked);
        renderBatchBar();
      });
      var wrap = button('', 'thumb-wrap', '', function (e) {
        openQQMedia(state.items.slice(), index, e.currentTarget);
      });
      wrap.setAttribute('aria-label', '预览图片 ' + (index + 1));
      var masked = state.maskOn && isNsfw(item.group_code);
      if (masked) card.classList.add('masked');
      var img = el('img');
      img.loading = 'lazy';
      img.alt = item.preview || item.md5;
      img.src = thumbUrl(item.md5, 'thumb');
      if (!masked) img.dataset.studioOriginal = thumbUrl(item.md5, 'original');
      img.addEventListener('error', function fallbackThumb() {
        img.removeEventListener('error', fallbackThumb);
        img.src = thumbUrl(item.md5, 'original');
      });
      wrap.appendChild(img);
      if (masked) wrap.appendChild(el('span', 'mask-note', '敏感群图片 · 点击查看'));
      var tools = el('div', 'card-tools');
      var fav = button(item.favorite ? '★' : '☆', item.favorite ? 'on' : '', item.favorite ? '取消收藏' : '收藏', function (e) {
        e.stopPropagation(); toggleFavorite(item);
      });
      var bm = button('', 'bookmark' + (item.bookmarked ? ' on' : ''), item.bookmarked ? '移除书签' : '加书签', function (e) {
        e.stopPropagation(); toggleBookmark(item);
      });
      fav.dataset.action = 'favorite';
      bm.dataset.action = 'bookmark';
      fav.setAttribute('aria-label', fav.title);
      bm.setAttribute('aria-label', bm.title);
      tools.appendChild(fav); tools.appendChild(bm);
      var body = el('div', 'card-body');
      var prompt = el('div', 'card-prompt', item.preview || '（无正向提示词）');
      var meta = el('div', 'card-meta chips');
      if (item.source) meta.appendChild(el('span', 'chip', item.source));
      if (item.starred) meta.appendChild(el('span', 'chip fav', '特别关心'));
      if (item.sender_qq) meta.appendChild(el('span', 'chip', 'QQ ' + item.sender_qq));
      if (item.model) meta.appendChild(el('span', 'chip', L.shortModel(item.model, 22)));
      (item.loras || []).slice(0, 3).forEach(function (name) { meta.appendChild(el('span', 'chip lora', name.replace(/^.*[\\/]/, ''))); });
      if ((item.loras || []).length > 3) meta.appendChild(el('span', 'chip', '+' + (item.loras.length - 3)));
      if (item.ingested_asset_id) meta.appendChild(el('span', 'chip', '已入库 #' + item.ingested_asset_id));
      var title = el('div', 'card-title', [item.sender || '未知', L.formatTime(item.msg_time), groupName(item.group_code)].filter(Boolean).join(' · '));
      body.appendChild(prompt); body.appendChild(meta); body.appendChild(title);
      card.appendChild(box); card.appendChild(wrap); card.appendChild(tools); card.appendChild(body);
      grid.appendChild(card);
    });
  }

  function renderBatchBar() {
    var bar = $('batchBar');
    bar.hidden = !state.batch;
    var count = Object.keys(state.selected).length;
    $('batchCount').textContent = '已选 ' + count + ' 张';
  }
  function selectedItems() {
    return state.items.filter(function (it) { return state.selected[it.md5]; });
  }
  function setBatch(on) {
    state.batch = on;
    if (!on) state.selected = {};
    $('batchToggle').setAttribute('aria-pressed', String(on));
    renderBatchBar();
    renderGrid();
  }

  function syncCardState(item) {
    var cards = document.querySelectorAll('#grid .card');
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (card.dataset.md5 !== item.md5) continue;
      var fav = card.querySelector('[data-action="favorite"]');
      var bm = card.querySelector('[data-action="bookmark"]');
      if (fav) {
        fav.textContent = item.favorite ? '★' : '☆';
        fav.classList.toggle('on', !!item.favorite);
        fav.title = item.favorite ? '取消收藏' : '收藏';
        fav.setAttribute('aria-label', fav.title);
      }
      if (bm) {
        bm.classList.toggle('on', !!item.bookmarked);
        bm.title = item.bookmarked ? '移除书签' : '加书签';
        bm.setAttribute('aria-label', bm.title);
      }
    }
  }

  async function toggleFavorite(item, quiet) {
    try {
      var enabled = !item.favorite;
      var res = await api('favorite', { md5: item.md5, enabled: enabled });
      item.favorite = !!res.favorite;
      state.items.forEach(function (x) { if (x.md5 === item.md5) x.favorite = item.favorite; });
      var warning = res.mirrored === false && res.reason
        ? ('已在本地收藏；未同步收藏与标记：' + res.reason) : '';
      if (warning && !quiet) notify(warning);
      syncCardState(item);
      if (state.tab === 'favorites') loadItems(true);
      return { ok: true, item: item, warning: warning };
    } catch (err) {
      if (!quiet) fail(err);
      return { ok: false, error: err };
    }
  }
  async function toggleBookmark(item, quiet) {
    try {
      var res = await api('bookmark', { md5: item.md5, enabled: !item.bookmarked });
      item.bookmarked = !!res.bookmarked;
      state.items.forEach(function (x) { if (x.md5 === item.md5) x.bookmarked = item.bookmarked; });
      syncCardState(item);
      if (state.tab === 'bookmarks') loadItems(true);
      return { ok: true, item: item };
    } catch (err) {
      if (!quiet) fail(err);
      return { ok: false, error: err };
    }
  }

  async function batchSet(field, enabled) {
    var list = selectedItems();
    if (!list.length) { notify('请先勾选图片', true); return; }
    try {
      for (var i = 0; i < list.length; i++) {
        var res = await api(field === 'favorite' ? 'favorite' : 'bookmark', { md5: list[i].md5, enabled: enabled });
        if (field === 'favorite') list[i].favorite = !!res.favorite; else list[i].bookmarked = !!res.bookmarked;
      }
      renderGrid();
      notify('已更新 ' + list.length + ' 张图片');
    } catch (err) { fail(err); }
  }
  async function batchDelete() {
    var list = selectedItems();
    if (!list.length) { notify('请先勾选图片', true); return; }
    if (!window.confirm('将选中的 ' + list.length + ' 张图片移入待删箱？可在「待删」中恢复。')) return;
    try {
      for (var i = 0; i < list.length; i++) await api('delete', { md5: list[i].md5 });
      state.selected = {};
      renderBatchBar();
      notify('已移入待删箱');
      await loadItems(true);
      await refreshStatus(false);
    } catch (err) { fail(err); }
  }
  async function batchCopyRecipes() {
    var list = selectedItems();
    if (!list.length) { notify('请先勾选图片', true); return; }
    try {
      var all = [];
      for (var i = 0; i < list.length; i += 6) {
        var chunk = list.slice(i, i + 6);
        var details = await Promise.all(chunk.map(function (it) {
          return api('item?md5=' + encodeURIComponent(it.md5));
        }));
        all = all.concat(details);
      }
      var text = L.joinRecipes(all);
      if (!text) { notify('选中图片没有可复制的配方', true); return; }
      copyText(text, '已复制 ' + all.length + ' 条完整配方');
    } catch (err) { fail(err); }
  }

  // ---------- unified viewer ----------
  function isQQDetail(item) {
    return !!(item && Object.prototype.hasOwnProperty.call(item, 'positive') &&
      item.meta && typeof item.meta === 'object');
  }

  function viewerAuthorized() {
    return !state.authStopped && !!state.status;
  }

  function needsMask(item) {
    if (!state.maskOn || !item) return false;
    if (!state.status) return true;
    return isNsfw(item.group_code);
  }

  function viewerTitle(item) {
    var title = [groupName(item.group_code), item.sender || '未知', L.formatTime(item.msg_time)]
      .filter(Boolean).join(' · ');
    return title || item.file || item.md5 || '群聊图片';
  }

  async function loadQQDetail(md5, signal) {
    var detail = await api('item?md5=' + encodeURIComponent(md5), undefined, signal);
    if (!detail || detail.md5 !== md5) throw new Error('图片记录不一致，请刷新后重试');
    return detail;
  }

  function qqStyle(detail) {
    var meta = detail.meta || {};
    var model = detail.model || meta.model || '';
    var models = model ? [{ name: model }] : [];
    var groups = Array.isArray(meta.groups) ? meta.groups : [];
    var loras = [];
    groups.forEach(function (group) {
      var rows = group && Array.isArray(group.loras) ? group.loras : [];
      rows.forEach(function (row) {
        if (!row || typeof row !== 'object' || !row.name) return;
        loras.push({
          name: row.name,
          stage: row.stage || (group && group.stage) || '',
          strength: row.strength != null ? row.strength : (row.model_weight != null ? row.model_weight : row.weight),
          clipStrength: row.clipStrength != null ? row.clipStrength : row.clip_weight,
          active: group && group.active === false ? false : row.active,
        });
      });
    });
    if (!loras.length && Array.isArray(detail.loras)) {
      detail.loras.forEach(function (row) {
        var name = typeof row === 'string' ? row : row && row.name;
        if (name) loras.push({ name: name });
      });
    }
    return { name: '', models: models, loras: loras, words: detail.positive || meta.positive || '' };
  }

  function viewerEntry(source, context) {
    var current = isQQDetail(source) ? source : Object.assign({}, source);
    var detailed = isQQDetail(source);
    var authorized = viewerAuthorized();
    var masked = needsMask(current) && !context.revealed[current.md5];
    async function getDetail(signal) {
      if (detailed) return current;
      var detail = await loadQQDetail(current.md5, signal);
      Object.assign(current, detail);
      var latest = state.items.find(function (row) { return row.md5 === current.md5; });
      if (latest) {
        current.favorite = latest.favorite;
        current.bookmarked = latest.bookmarked;
        current.ingested_asset_id = latest.ingested_asset_id;
      }
      detailed = true;
      return current;
    }
    return {
      title: viewerTitle(current),
      scene: 'plugin',
      src: thumbUrl(current.md5, 'original'),
      thumb: thumbUrl(current.md5, 'thumb'),
      masked: masked,
      allowed: authorized,
      capabilities: { style: authorized, metadata: authorized, actions: authorized },
      readMetadata: async function (full, signal) {
        var detail = await getDetail(signal);
        if (signal && signal.aborted) return null;
        return full ? detail : { style: qqStyle(detail) };
      },
      actions: function (host, controls) {
        return renderViewerActions(host, controls, current, getDetail, context);
      },
    };
  }

  function openOriginalFallback(item, error, context) {
    if (!item || !viewerAuthorized() ||
        (needsMask(item) && !(context && context.revealed[item.md5]))) return false;
    var reason = error && error.message ? '：' + error.message : '';
    var opened = null;
    try {
      opened = window.open(thumbUrl(item.md5, 'original'), '_blank', 'noopener');
    } catch (ignored) {
      opened = null;
    }
    notify(opened ? ('统一查看器暂不可用，已在新窗口打开原图' + reason)
      : ('统一查看器暂不可用' + reason + '，请稍后重试'), true);
    return !!opened;
  }

  async function openQQMedia(list, index, trigger, context) {
    if (!viewerAuthorized()) {
      notify('当前会话无权使用群聊采集器，请刷新或重新登录。', true);
      return false;
    }
    var raw = Array.isArray(list) ? list : [];
    var selected = raw[index];
    if (!selected || typeof selected.md5 !== 'string') return false;
    var items = raw.filter(function (item) { return item && typeof item.md5 === 'string'; });
    var targetIndex = items.indexOf(selected);
    if (targetIndex < 0) return false;

    var view = context && context.revealed ? context : { revealed: Object.create(null), album: items, trigger: null };
    if (!view.revealed) view.revealed = Object.create(null);
    view.album = items;
    var restore = trigger && trigger.isConnected !== false ? trigger : null;
    if (restore) view.trigger = restore;
    else if (view.trigger && view.trigger.isConnected === false) view.trigger = null;

    if (needsMask(selected) && !view.revealed[selected.md5]) {
      var accepted = typeof window.confirm === 'function' &&
        window.confirm('这张图片来自敏感群组，确认显示原图？');
      if (!accepted) return false;
      view.revealed[selected.md5] = true;
    }

    var entries = items.map(function (item) { return viewerEntry(item, view); });
    try {
      var viewer = await import('/static/library-viewer.js');
      if (restore && restore.isConnected === false) return false;
      var shown = await viewer.openViewer(entries, targetIndex, restore || undefined);
      if (shown === false) throw new Error('图片不可用或当前会话无权查看');
      return true;
    } catch (error) {
      if (restore && restore.isConnected === false) return false;
      return openOriginalFallback(selected, error, view);
    }
  }

  function renderViewerActions(host, controls, item, getDetail, context) {
    var signal = controls.signal;
    var node = controls.node;
    var button = controls.button;
    var status = node('div', 'hint', '');
    status.hidden = true;
    status.setAttribute('role', 'status');

    function setStatus(text, isError) {
      status.textContent = text || '';
      status.className = isError ? 'ms-error' : 'hint';
      status.hidden = !text;
    }

    function action(label, title, run) {
      var control = button(label, title, function () {});
      control.onclick = async function () {
        if (control.disabled || (signal && signal.aborted)) return;
        control.disabled = true;
        setStatus('');
        try {
          await run();
        } catch (error) {
          if (!(signal && signal.aborted)) setStatus((error && error.message) || '操作失败', true);
        } finally {
          if (!(signal && signal.aborted)) control.disabled = false;
        }
      };
      return control;
    }

    function copyFromDetail(label, title, pick, emptyMessage, loaded) {
      return action(label, title, async function () {
        var detail = await getDetail(signal);
        if (signal && signal.aborted) return;
        if (loaded) loaded(detail);
        var value = pick(detail);
        if (!value) {
          setStatus(typeof emptyMessage === 'function' ? emptyMessage(detail) : emptyMessage, true);
          return;
        }
        await controls.copy(value);
      });
    }

    var primary = node('div', 'ms-line');
    var secondary = node('div', 'ms-line');
    var labels = L.promptLabels(item.positive != null ? item.positive : (item.preview || ''), true);

    var favorite = action(item.favorite ? '★ 已收藏' : '☆ 收藏', item.favorite ? '取消收藏' : '收藏', async function () {
      var result = await toggleFavorite(item, true);
      if (signal && signal.aborted) return;
      if (!result.ok) {
        setStatus((result.error && result.error.message) || '收藏失败，请重试', true);
        return;
      }
      paintFavorite();
      if (result.warning) setStatus(result.warning, false);
    });
    function paintFavorite() {
      favorite.textContent = item.favorite ? '★ 已收藏' : '☆ 收藏';
      favorite.title = item.favorite ? '取消收藏' : '收藏';
      favorite.setAttribute('aria-label', favorite.title);
      favorite.classList.toggle('on', !!item.favorite);
    }
    paintFavorite();

    var bookmark = action(item.bookmarked ? '已加书签' : '加书签', item.bookmarked ? '移除书签' : '加书签', async function () {
      var result = await toggleBookmark(item, true);
      if (signal && signal.aborted) return;
      if (!result.ok) {
        setStatus((result.error && result.error.message) || '书签更新失败，请重试', true);
        return;
      }
      paintBookmark();
    });
    function paintBookmark() {
      bookmark.textContent = item.bookmarked ? '已加书签' : '加书签';
      bookmark.title = item.bookmarked ? '移除书签' : '加书签';
      bookmark.setAttribute('aria-label', bookmark.title);
      bookmark.classList.toggle('on', !!item.bookmarked);
    }
    paintBookmark();

    var ingest = action('快捷入库', '快捷入库', async function () {
      controls.close();
      await openIngest(item);
    });
    var run = action('一键跑图', '一键跑图', async function () {
      var detail = await getDetail(signal);
      if (signal && signal.aborted) return;
      controls.close();
      await openRun(detail);
    });
    primary.append(favorite, bookmark, ingest, run);

    var copyPositive, copyNegative;
    function paintCopyLabels(detail) {
      if (!copyPositive || !copyNegative) return;
      var current = L.promptLabels(detail.positive || '', true);
      copyPositive.textContent = '复制' + current[0];
      copyPositive.title = copyPositive.textContent;
      copyPositive.setAttribute('aria-label', copyPositive.title);
      copyNegative.textContent = '复制' + current[1];
      copyNegative.title = copyNegative.textContent;
      copyNegative.setAttribute('aria-label', copyNegative.title);
    }
    copyPositive = copyFromDetail('复制' + labels[0], '复制' + labels[0],
      function (detail) { return detail.positive || ''; },
      function (detail) { return '没有可复制的' + L.promptLabels(detail.positive || '', true)[0]; }, paintCopyLabels);
    copyNegative = copyFromDetail('复制' + labels[1], '复制' + labels[1],
      function (detail) { return detail.negative || ''; },
      function (detail) { return '没有可复制的' + L.promptLabels(detail.positive || '', true)[1]; }, paintCopyLabels);
    var copyRecipe = copyFromDetail('复制配方', '复制配方',
      L.recipeText, '没有可复制的配方');
    var copyTags = copyFromDetail('复制 LoRA 标签', '复制 LoRA 标签',
      L.loraTagsText, '没有可复制的 LoRA 标签');
    var annotations = node('a', '', '收藏与标记 ↗');
    annotations.href = '/plugin/annotations/?type=qqcollect';
    annotations.target = '_blank';
    annotations.rel = 'noopener noreferrer';
    var remove = button('移入待删', '移入待删箱', function () {});
    remove.classList.add('danger');
    remove.onclick = async function () {
      if (remove.disabled || (signal && signal.aborted)) return;
      remove.disabled = true;
      controls.close();
      if (!window.confirm('将这张图片移入待删箱？')) return;
      try {
        await api('delete', { md5: item.md5 });
        notify('已移入待删箱');
        await loadItems(true);
        await refreshStatus(false);
      } catch (error) {
        fail(error);
      }
    };
    secondary.append(copyPositive, copyNegative, copyRecipe, copyTags, annotations, remove);

    var similar = node('details', '');
    similar.hidden = true;
    var similarTitle = node('summary', '', '相似配方');
    var similarList = node('div', '');
    similar.append(similarTitle, similarList);
    host.append(primary, secondary, status, similar);

    if (!L.itemLoraNames(item).length) return;
    var params = new URLSearchParams();
    if (item.group_code) params.set('group', item.group_code);
    params.set('limit', '120');
    params.set('offset', '0');
    params.set('sort', 'latest');
    api('items?' + params.toString(), undefined, signal).then(function (data) {
      if (signal && signal.aborted) return;
      var pool = ((data && data.items) || []).concat([item]);
      var rows = L.similarItems(item, pool, 8);
      if (!rows.length) return;
      rows.forEach(function (candidate) {
        var label = (candidate.preview || candidate.md5 || '').slice(0, 70);
        var row = button('', label, function () {
          var album = [candidate].concat(context.album.filter(function (entry) { return entry.md5 !== candidate.md5; }));
          var restore = context.trigger && context.trigger.isConnected !== false ? context.trigger : null;
          openQQMedia(album, 0, restore, context);
        });
        row.style.cssText = 'display:flex;align-items:center;gap:8px;width:100%;justify-content:flex-start;text-align:start;margin-top:6px';
        var image = node('img');
        image.loading = 'lazy';
        image.alt = '';
        image.src = thumbUrl(candidate.md5, 'thumb');
        image.style.cssText = 'width:48px;height:48px;flex:none;object-fit:cover;border-radius:6px;background:var(--field)';
        row.replaceChildren(image, node('span', '', label));
        similarList.append(row);
      });
      similarTitle.textContent = '相似配方 · ' + rows.length;
      similar.hidden = false;
    }).catch(function (error) {
      if (signal && signal.aborted) return;
      similarList.replaceChildren(node('span', 'hint', '相似配方读取失败：' + ((error && error.message) || '未知错误')));
      similar.hidden = false;
    });
  }

  // ---------- ingest ----------
  async function getLibraries() {
    var data = await api('libraries');
    return (data && data.libraries) || [];
  }
  function updateLabels(prefix) {
    var labels = L.promptLabels($(prefix + 'Positive').value);
    $(prefix + 'PositiveLabel').textContent = labels[0];
    $(prefix + 'NegativeLabel').textContent = labels[1];
  }
  function ingestTargets() {
    return Array.from(document.querySelectorAll('#ingestTargets input[data-lib]:checked'), function (x) { return x.value; });
  }
  var styleTimer, styleRevision = 0;
  function checkStyle(delay) {
    var revision = ++styleRevision, dialog = state.ingest, warning = $('styleWarning');
    clearTimeout(styleTimer);
    warning.hidden = true;
    if (!dialog || !dialog.styleOnly) return;
    var targets = ingestTargets();
    if (!targets.length) return;
    styleTimer = setTimeout(async function () {
      try {
        var result = await api('ingest/preview', { md5: dialog.md5, targets: targets,
          positive: $('ingestPositive').value, negative: $('ingestNegative').value, model: $('ingestModel').value });
        if (revision !== styleRevision || state.ingest !== dialog || !result.style_match) return;
        warning.textContent = '所选画风库已有相同配方，仍可确认入库。';
        warning.hidden = false;
      } catch (e) { /* 查重提示不可用时仍可手动确认 */ }
    }, delay);
  }
  async function openIngest(item, candidate, styleOnly) {
    try {
      var libraries = await getLibraries();
      if (styleOnly) {
        libraries = libraries.filter(function (lib) { return lib.enabled !== false && lib.type === 'style-md'; });
        if (!libraries.length) return notify('请先在画风档案库中启用画风库。', true);
      }
      var preview;
      if (candidate) {
        preview = {
          positive: candidate.meta && candidate.meta.positive || candidate.content || '',
          negative: candidate.meta && candidate.meta.negative || '',
          model: candidate.meta && candidate.meta.model || '',
          groups: candidate.meta && candidate.meta.groups || [],
          sampler: candidate.meta && candidate.meta.sampler || {},
          size: candidate.meta && candidate.meta.size || [],
          reason: candidate.meta && candidate.meta.category || '',
        };
      } else {
        preview = await api('ingest/preview', { md5: item.md5 });
      }
      state.ingest = { mode: candidate ? 'prompt' : 'image', md5: item ? item.md5 : '', candidateId: candidate ? candidate.id : 0,
        meta: preview, styleOnly: !!styleOnly, open: true };
      $('ingestTitle').textContent = candidate ? ('提示词快捷入库 · #' + candidate.id) : ('快捷入库 · ' + item.md5.slice(0, 8));
      if (styleOnly) $('ingestTitle').textContent = '收藏画风 · ' + item.md5.slice(0, 8);
      $('ingestPositive').value = preview.positive || '';
      $('ingestNegative').value = preview.negative || '';
      $('ingestModel').value = preview.model || '';
      $('ingestSlug').value = '';
      $('ingestTags').value = '';
      $('ingestLoraInfo').textContent = 'LoRA：' + (L.flattenLoras(preview).map(L.loraLine).join('；') || '无');
      $('ingestKeep').disabled = !!candidate;
      $('ingestKeep').checked = !candidate && !styleOnly;
      $('ingestStatus').textContent = preview.reason ? ('识别：' + preview.reason) : '';
      var targets = $('ingestTargets');
      clear(targets);
      targets.appendChild(el('div', 'muted', libraries.length ? '选择目标库：' : '没有可用的目标库，请先在画风档案库中配置库。'));
      libraries.forEach(function (lib) {
        if (lib.enabled === false) return;
        var label = el('label', 'check');
        var cb = el('input'); cb.type = 'checkbox'; cb.value = String(lib.id || ''); cb.dataset.lib = '1';
        if (lib.default || (styleOnly && libraries.length === 1)) cb.checked = true;
        label.appendChild(cb);
        label.appendChild(el('span', '', (lib.name || lib.id) + '（' + (lib.type || '') + '）'));
        targets.appendChild(label);
      });
      updateLabels('ingest');
      checkStyle(0);
      if (!$('ingestDialog').open) $('ingestDialog').showModal();
    } catch (err) { fail(err); }
  }
  async function confirmIngest() {
    if (!state.ingest) return;
    var targets = ingestTargets();
    if (!targets.length) { $('ingestStatus').textContent = '请至少选择一个目标库。'; return; }
    var meta = state.ingest.meta || {};
    var tags = $('ingestTags').value.split(/[,，、;；\n]/).map(function (s) { return s.trim(); }).filter(Boolean);
    var payload = {
      targets: targets,
      positive: $('ingestPositive').value,
      negative: $('ingestNegative').value,
      model: $('ingestModel').value,
      slug: $('ingestSlug').value,
      tags: tags,
      groups: meta.groups || [],
      sampler: meta.sampler || {},
      size: meta.size || [],
    };
    $('ingestConfirm').disabled = true;
    $('ingestStatus').textContent = '正在入库…';
    try {
      var res;
      if (state.ingest.mode === 'prompt') {
        payload.id = state.ingest.candidateId;
        res = await api('prompts/ingest', payload);
        if (state.text && state.text.id === state.ingest.candidateId) state.text.ingested_asset_id = res.id;
      } else {
        payload.md5 = state.ingest.md5;
        payload.keep_original = $('ingestKeep').checked;
        res = await api('ingest', payload);
        var it = state.items.find(function (x) { return x.md5 === payload.md5; });
        if (it) it.ingested_asset_id = res.id;
      }
      $('ingestStatus').textContent = '已入库：统一资源 #' + res.id + (res.duplicate ? '（重复，复用已有）' : '') + (res.preview_ready ? ' · 预览已生成' : '');
      notify('已存入统一资源库 #' + res.id);
      renderGrid();
    } catch (err) {
      $('ingestStatus').textContent = '入库失败：' + (err.message || '未知错误');
    } finally {
      $('ingestConfirm').disabled = false;
    }
  }

  // ---------- batch ingest ----------
  async function openBatchIngest() {
    var list = selectedItems();
    if (!list.length) { notify('请先勾选图片', true); return; }
    try {
      var libraries = await getLibraries();
      $('batchIngestSlug').value = '';
      $('batchIngestTags').value = '';
      $('batchIngestKeep').checked = true;
      $('batchIngestStatus').textContent = '已选 ' + list.length + ' 张；每张图片使用各自的提示词、底模与 LoRA 元数据。';
      var targets = $('batchIngestTargets');
      clear(targets);
      targets.appendChild(el('div', 'muted', libraries.length ? '选择目标库：' : '没有可用的目标库，请先在画风档案库中配置库。'));
      libraries.forEach(function (lib) {
        if (lib.enabled === false) return;
        var label = el('label', 'check');
        var cb = el('input'); cb.type = 'checkbox'; cb.value = String(lib.id || ''); cb.dataset.lib = '1';
        if (lib.default) cb.checked = true;
        label.appendChild(cb);
        label.appendChild(el('span', '', (lib.name || lib.id) + '（' + (lib.type || '') + '）'));
        targets.appendChild(label);
      });
      if (!$('batchIngestDialog').open) $('batchIngestDialog').showModal();
    } catch (err) { fail(err); }
  }
  async function confirmBatchIngest() {
    var list = selectedItems();
    if (!list.length) { notify('请先勾选图片', true); return; }
    var targets = Array.prototype.slice.call(document.querySelectorAll('#batchIngestTargets input[data-lib]:checked')).map(function (x) { return x.value; });
    if (!targets.length) { $('batchIngestStatus').textContent = '请至少选择一个目标库。'; return; }
    var tags = $('batchIngestTags').value.split(/[,，、;；\n]/).map(function (s) { return s.trim(); }).filter(Boolean);
    $('batchIngestConfirm').disabled = true;
    $('batchIngestStatus').textContent = '正在批量入库…';
    try {
      var res = await api('ingest/batch', {
        md5s: list.map(function (it) { return it.md5; }),
        targets: targets,
        slug: $('batchIngestSlug').value,
        tags: tags,
        keep_original: $('batchIngestKeep').checked,
      });
      (res.results || []).forEach(function (row) {
        if (!row.ok) return;
        state.items.forEach(function (x) { if (x.md5 === row.md5) x.ingested_asset_id = row.id; });
      });
      var message = '完成：成功 ' + res.succeeded + ' 张' + (res.duplicates ? '（重复 ' + res.duplicates + '）' : '') + '，失败 ' + res.failed + ' 张。';
      if (res.failed) {
        var reasons = (res.results || []).filter(function (row) { return !row.ok; }).slice(0, 3)
          .map(function (row) { return row.md5.slice(0, 8) + '：' + row.error; });
        message += ' ' + reasons.join('；');
      }
      $('batchIngestStatus').textContent = message;
      notify('批量入库完成：成功 ' + res.succeeded + ' 张，失败 ' + res.failed + ' 张', !!res.failed);
      renderGrid();
      await refreshStatus(false);
    } catch (err) {
      $('batchIngestStatus').textContent = '批量入库失败：' + (err.message || '未知错误');
    } finally {
      $('batchIngestConfirm').disabled = false;
    }
  }

  // ---------- run ----------
  async function loadRunTargets() {
    if (state.runTargets) return state.runTargets;
    var data = await api('run/targets');
    state.runTargets = data;
    renderRunWorkflowOptions(data.default_run_workflow);
    return data;
  }
  async function openRun(item) {
    try {
      var data = await loadRunTargets();
      state.run.detail = item;
      var select = $('runWorkflow');
      clear(select);
      (data.workflows || []).forEach(function (w) {
        var opt = new Option((w.name || w.id) + '（' + w.id + '）' + (w.positive_field ? '' : ' · 无正向字段'), w.id);
        opt.disabled = !w.positive_field;
        select.appendChild(opt);
      });
      var preferred = data.default_run_workflow || '';
      if (!preferred || !(data.workflows || []).some(function (w) { return w.id === preferred && w.positive_field; })) {
        var first = (data.workflows || []).find(function (w) { return w.positive_field; });
        preferred = first ? first.id : '';
      }
      select.value = preferred;
      $('runPositive').value = item.positive || '';
      $('runNegative').value = item.negative || '';
      updateLabels('run');
      $('runSeed').value = 'keep';
      $('runStatus').textContent = data.run_available ? '' : '出图插件（run）未启用或不可用。';
      $('runConfirm').disabled = !data.run_available || !preferred;
      updateRunNote();
      if (!$('runDialog').open) $('runDialog').showModal();
    } catch (err) { fail(err); }
  }
  function currentRunTarget() {
    var id = $('runWorkflow').value;
    return ((state.runTargets && state.runTargets.workflows) || []).find(function (w) { return w.id === id; }) || null;
  }
  function updateRunNote() {
    var t = currentRunTarget();
    if (!t) { $('runNote').textContent = ''; return; }
    var notes = [];
    if (!t.positive_field) notes.push('该工作流没有可写的' + L.promptLabels($('runPositive').value)[0] + '字段，不能一键跑图。');
    if (!t.negative_field) notes.push(L.promptLabels($('runPositive').value)[1] === '独立负向条件' ? '该工作流没有独立负向条件字段。' : '该工作流没有负向提示词字段，负向词不会提交。');
    if (!t.seed_fields || !t.seed_fields.length) notes.push('该工作流没有种子字段，种子选项不会生效。');
    notes.push('可写字段：' + [t.positive_field, t.negative_field].concat(t.seed_fields || []).filter(Boolean).join(' / '));
    $('runNote').textContent = notes.join(' ');
    $('runConfirm').disabled = !t.positive_field || !(state.runTargets && state.runTargets.run_available);
  }
  async function confirmRun() {
    if (!state.run.detail) return;
    var wf = $('runWorkflow').value;
    if (!wf) { $('runStatus').textContent = '请选择工作流。'; return; }
    $('runConfirm').disabled = true;
    $('runStatus').textContent = '正在提交…';
    try {
      var res = await api('run', {
        md5: state.run.detail.md5, workflow: wf,
        positive: $('runPositive').value, negative: $('runNegative').value,
        seed_mode: $('runSeed').value,
      });
      $('runStatus').textContent = '已提交：' + (res.prompt_id || '') + '（' + (res.status || 'queued') + '）';
      notify('已提交到 ComfyUI：' + (res.prompt_id || ''));
    } catch (err) {
      $('runStatus').textContent = '提交失败：' + (err.message || '未知错误');
    } finally {
      updateRunNote();
    }
  }

  // ---------- prompts & workflows ----------
  async function loadCandidates(kind, reset) {
    var isPrompt = kind === 'prompt';
    var offsetKey = isPrompt ? 'promptOffset' : 'workflowOffset';
    var totalKey = isPrompt ? 'promptTotal' : 'workflowTotal';
    if (reset) state[offsetKey] = 0;
    var q = isPrompt ? $('promptSearch').value.trim() : $('workflowSearch').value.trim();
    var p = new URLSearchParams({ kind: kind, q: q, limit: '20', offset: String(state[offsetKey]) });
    try {
      var data = await api('prompts?' + p.toString());
      state[totalKey] = data.total || 0;
      renderCandidateList(kind, data.items || []);
      var pages = L.pageCount(data.total, 20);
      var page = Math.floor(state[offsetKey] / 20) + 1;
      if (isPrompt) {
        $('promptPage').textContent = '第 ' + page + ' / ' + pages + ' 页 · 共 ' + data.total + ' 条';
        $('promptPrev').disabled = state[offsetKey] <= 0;
        $('promptNext').disabled = state[offsetKey] + 20 >= data.total;
      } else {
        $('workflowPage').textContent = '第 ' + page + ' / ' + pages + ' 页 · 共 ' + data.total + ' 条';
        $('workflowPrev').disabled = state[offsetKey] <= 0;
        $('workflowNext').disabled = state[offsetKey] + 20 >= data.total;
      }
    } catch (err) { fail(err); }
  }
  function renderCandidateList(kind, items) {
    var host = $(kind === 'prompt' ? 'promptList' : 'workflowList');
    clear(host);
    if (!items.length) { host.appendChild(el('p', 'muted', kind === 'prompt' ? '暂无提示词候选。可在设置中开启「收集提示词」，或手动导入。' : '暂无工作流候选。')); return; }
    items.forEach(function (c) {
      var row = el('article', 'crow');
      var head = el('div', 'crow-head');
      head.appendChild(el('span', 'crow-title', (c.title || ('#' + c.id)).slice(0, 120)));
      head.appendChild(el('span', 'chip', c.kind === 'workflow' ? ('workflow · ' + (c.format || '')) : '提示词'));
      if (c.group_name || c.group_code) head.appendChild(el('span', 'chip', c.group_name || c.group_code));
      if (c.sender) head.appendChild(el('span', 'chip', c.sender));
      if (c.msg_time) head.appendChild(el('span', 'chip', L.formatTime(c.msg_time)));
      if (c.ingested_asset_id) head.appendChild(el('span', 'chip fav', '已入库 #' + c.ingested_asset_id));
      row.appendChild(head);
      if (c.preview) row.appendChild(el('div', 'crow-body', c.preview));
      var actions = el('div', 'crow-actions');
      actions.appendChild(button('查看', '', '', function () { openCandidate(c.id); }));
      actions.appendChild(button('删除', 'danger', '', async function () {
        if (!window.confirm('删除这个候选？不会影响图片。')) return;
        try { await api('prompts/delete', { id: c.id }); notify('已删除'); loadCandidates(kind, false); }
        catch (err) { fail(err); }
      }));
      row.appendChild(actions);
      host.appendChild(row);
    });
  }
  async function openCandidate(id) {
    try {
      var d = await api('prompt?id=' + encodeURIComponent(String(id)));
      state.text = d;
      $('textTitle').textContent = (d.kind === 'workflow' ? '工作流' : '提示词') + ' #' + d.id + ' · ' + (d.title || '');
      $('textPre').textContent = d.content || '';
      $('textStatus').textContent = '';
      $('textDownload').hidden = d.kind !== 'workflow';
      var caps = (state.status && state.status.capabilities) || {};
      $('textIngest').hidden = !(d.kind === 'prompt' && caps.intake);
      $('textExtractor').hidden = !(d.kind === 'prompt' && caps.extractor);
      if (!$('textDialog').open) $('textDialog').showModal();
    } catch (err) { fail(err); }
  }
  function downloadText() {
    if (!state.text || state.text.kind !== 'workflow') return;
    var blob = new Blob([state.text.content || ''], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = el('a');
    a.href = url;
    a.download = (state.text.title || ('workflow-' + state.text.id)).replace(/[\\/:*?"<>|]/g, '_') + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ---------- recipes & stats & trash ----------
  function showRecipe(r) {
    clearTimeout(state.timers.search);
    setBatch(false);
    state.filters = { group: state.filters.group, recipe: r.recipe_key, q: '', source: '', model: '',
      lora: '', from: '', to: '', sort: 'latest' };
    ['searchInput', 'sourceFilter', 'modelFilter', 'loraFilter', 'fromInput', 'toInput'].forEach(function (id) { $(id).value = ''; });
    $('sortSelect').value = 'latest';
    $('recipeName').textContent = r.model + ' · ' + (r.loras.join(' + ') || '无 LoRA');
    state.items = []; state.total = 0; state.offset = 0;
    renderGrid(); renderPager();
    setTab('gallery');
  }

  function recipeCard(r) {
    var row = el('article', 'crow');
    var head = el('div', 'crow-head');
    head.appendChild(el('strong', '', r.model));
    head.appendChild(el('span', 'chip', r.works + ' 张作品'));
    if (r.loras.length) head.appendChild(el('span', 'chip', r.variants + ' 种权重'));
    if (r.count > r.works) head.appendChild(el('span', 'chip fav', '另有 ' + (r.count - r.works) + ' 条同像素记录'));
    row.appendChild(head);
    var strip = el('div', 'recipe-strip');
    var selected = r.covers[0];
    var caption = el('div', 'muted');
    function choose(item) {
      selected = item;
      Array.from(strip.children).forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.md5 === item.md5)); });
      caption.textContent = '选中 ' + item.md5.slice(0, 8) + ' · ' + groupName(item.group_code) + (r.last_time ? ' · 本组最近 ' + L.formatTime(r.last_time) : '');
    }
    r.covers.forEach(function (item) {
      var b = button('', 'thumb-wrap', '选中样图 ' + item.md5.slice(0, 8), function () { choose(item); });
      b.dataset.md5 = item.md5;
      if (state.maskOn && isNsfw(item.group_code)) {
        b.textContent = '敏感群 · 已遮罩';
      } else {
        var img = el('img'); img.alt = b.title; img.loading = 'lazy'; img.src = thumbUrl(item.md5);
        b.appendChild(img);
      }
      strip.appendChild(b);
    });
    choose(selected);
    row.appendChild(strip); row.appendChild(caption);
    var chips = el('div', 'chips');
    r.loras.forEach(function (name) { var chip = el('span', 'chip lora', name); chip.title = name; chips.appendChild(chip); });
    if (!r.loras.length) chips.appendChild(el('span', 'chip', '无 LoRA'));
    row.appendChild(chips);
    var actions = el('div', 'crow-actions');
    actions.appendChild(button('收藏画风', 'primary', '复核选中样图的配方后入库', function () { openIngest(selected, null, true); }));
    actions.appendChild(button('查看全部 ' + r.count + ' 条', '', '', function () { showRecipe(r); }));
    actions.appendChild(button('复制配方', '', '复制选中样图的实际配方', async function () {
      try { var item = await api('item?md5=' + encodeURIComponent(selected.md5)); copyText(L.recipeText(item), '已复制选中样图配方'); }
      catch (err) { fail(err); }
    }));
    row.appendChild(actions);
    return row;
  }

  async function loadRecipes() {
    var host = $('recipesList'), seq = ++state.recipeSeq, offset = state.recipeOffset;
    $('recipeGroup').textContent = groupName(state.filters.group) || '全部群';
    $('recipePrev').disabled = $('recipeNext').disabled = true;
    $('recipePage').textContent = '第 ' + (1 + offset / 24) + ' 页';
    clear(host); host.appendChild(el('p', 'muted', '加载中…'));
    try {
      var rows = await api('recipes?group=' + encodeURIComponent(state.filters.group || '') + '&limit=25&offset=' + offset);
      if (seq !== state.recipeSeq) return;
      clear(host);
      $('recipePrev').disabled = !offset; $('recipeNext').disabled = rows.length <= 24;
      if (!rows.length) host.appendChild(el('p', 'muted', '暂无配方聚合。'));
      rows.slice(0, 24).forEach(function (r) { host.appendChild(recipeCard(r)); });
    } catch (err) { if (seq === state.recipeSeq) { clear(host); fail(err); } }
  }
  async function loadStats() {
    var host = $('statsBox');
    clear(host);
    try {
      var s = await api('stats?group=' + encodeURIComponent(state.filters.group || ''));
      function card(title, rows) {
        var c = el('section', 'stat-card');
        c.appendChild(el('h3', '', title));
        rows.forEach(function (r) {
          var line = el('div', 'stat-row');
          line.appendChild(el('span', '', r[0]));
          line.appendChild(el('span', '', r[1]));
          c.appendChild(line);
        });
        host.appendChild(c);
      }
      card('总览', [['图片', s.total], ['总大小', L.formatSize(s.total_size)]]);
      card('来源', (s.sources || []).map(function (r) { return [r.value, r.count]; }));
      card('LoRA', (s.loras || []).map(function (r) { return [r.value, r.count]; }));
      card('发送者 Top', (s.senders || []).map(function (r) { return [r.value, r.count]; }));
      card('按日', (s.days || []).map(function (r) { return [r.day, r.count]; }));
    } catch (err) { fail(err); }
  }
  async function loadTrash() {
    var host = $('trashList');
    clear(host);
    try {
      var data = await api('trash?group=' + encodeURIComponent(state.filters.group || ''));
      var items = data.items || [];
      if (!items.length) { host.appendChild(el('p', 'muted', '待删箱是空的。')); return; }
      items.forEach(function (t) {
        var row = el('article', 'crow');
        var head = el('div', 'crow-head');
        head.appendChild(el('strong', '', t.md5));
        head.appendChild(el('span', 'chip', t.group_name || t.group_code));
        head.appendChild(el('span', 'chip', t.sender || '未知'));
        if (t.sender_qq) head.appendChild(el('span', 'chip', 'QQ ' + t.sender_qq));
        head.appendChild(el('span', 'chip', L.formatTime(t.msg_time)));
        head.appendChild(el('span', 'chip', L.formatSize(t.size)));
        row.appendChild(head);
        var actions = el('div', 'crow-actions');
        actions.appendChild(button('恢复', 'primary', '', async function () {
          try { await api('restore', { md5: t.md5 }); notify('已恢复'); await loadTrash(); await refreshStatus(false); }
          catch (err) { fail(err); }
        }));
        row.appendChild(actions);
        host.appendChild(row);
      });
    } catch (err) { fail(err); }
  }

  // ---------- group files ----------
  async function refreshFiles() {
    await loadFileGroups();
    await loadGroupFiles(true);
  }
  async function loadFileGroups() {
    try {
      var data = await api('files/groups');
      var groups = data.groups || [];
      var configured = (state.status && state.status.config && state.status.config.groups) || [];
      var byCode = {};
      configured.forEach(function (g) {
        byCode[g.code] = { group_code: g.code, group_name: g.name || g.code, count: 0 };
      });
      groups.forEach(function (g) {
        var row = byCode[g.group_code] || { group_code: g.group_code, group_name: g.group_name || g.group_code, count: 0 };
        row.group_name = g.group_name || row.group_name;
        row.count = g.count || 0;
        byCode[g.group_code] = row;
      });
      var merged = configured.map(function (g) { return byCode[g.code]; }).concat(
        groups.filter(function (g) {
          return !configured.some(function (c) { return c.code === g.group_code; });
        }).map(function (g) { return byCode[g.group_code]; }));
      var select = $('fileGroupFilter');
      var current = state.fileGroup;
      clear(select);
      select.appendChild(new Option('全部群', ''));
      merged.forEach(function (g) {
        var label = (g.group_name || g.group_code) + (g.count ? '（' + g.count + '）' : '');
        select.appendChild(new Option(label, g.group_code));
      });
      if (merged.some(function (g) { return g.group_code === current; })) select.value = current;
      else { select.value = ''; state.fileGroup = ''; }
    } catch (e) { /* optional */ }
  }
  function selectedFileIds() {
    return Object.keys(state.fileSelected).map(function (k) { return Number(k); })
      .filter(function (n) { return Number.isInteger(n) && n > 0; });
  }
  function renderFileDownloadState() {
    var btn = $('fileDownloadBtn');
    if (!btn) return;
    var count = selectedFileIds().length;
    var job = state.status && state.status.file_download_job;
    var dlRunning = !!(job && job.state === 'running');
    btn.textContent = count ? ('下载所选（' + count + '）') : '下载所选';
    btn.disabled = !count || dlRunning;
  }
  async function loadGroupFiles(reset) {
    if (reset) state.fileOffset = 0;
    var p = new URLSearchParams();
    if (state.fileGroup) p.set('group', state.fileGroup);
    if (state.fileQ) p.set('q', state.fileQ);
    if (state.fileExt) p.set('ext', state.fileExt.replace(/^\./, ''));
    if (state.fileMinMb !== '') {
      var minMb = Number(state.fileMinMb);
      if (Number.isFinite(minMb) && minMb >= 0) p.set('min_size', String(Math.round(minMb * 1048576)));
    }
    if (state.fileMaxMb !== '') {
      var maxMb = Number(state.fileMaxMb);
      if (Number.isFinite(maxMb) && maxMb >= 0) p.set('max_size', String(Math.round(maxMb * 1048576)));
    }
    if (state.fileSort) p.set('sort', state.fileSort);
    if (state.fileSpecial) p.set('special', '1');
    p.set('limit', String(state.fileLimit));
    p.set('offset', String(state.fileOffset));
    try {
      var data = await api('files?' + p.toString());
      state.files = data.items || [];
      state.fileTotal = data.total || 0;
      renderFileList();
      var pages = L.pageCount(state.fileTotal, state.fileLimit);
      var page = Math.floor(state.fileOffset / state.fileLimit) + 1;
      $('filePageInfo').textContent = '第 ' + page + ' / ' + pages + ' 页 · 共 ' + state.fileTotal + ' 个文件';
      $('filePrevBtn').disabled = state.fileOffset <= 0;
      $('fileNextBtn').disabled = state.fileOffset + state.fileLimit >= state.fileTotal;
    } catch (err) { fail(err); }
  }
  function renderFileList() {
    var host = $('fileList');
    clear(host);
    if (!state.files.length) {
      host.appendChild(el('p', 'muted', state.fileTotal ? '没有符合筛选条件的群文件。' : '暂无群文件索引；先在设置里配置群与 OneBot 地址，再点「扫描群文件」。'));
      renderFileDownloadState();
      return;
    }
    var starred = (state.status && state.status.config && state.status.config.starred) || [];
    state.files.forEach(function (f) {
      var row = el('article', 'crow');
      var head = el('div', 'crow-head');
      var label = el('label', 'check');
      var cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!state.fileSelected[f.id];
      cb.setAttribute('aria-label', '选择群文件 ' + f.name);
      cb.addEventListener('change', function () {
        if (cb.checked) state.fileSelected[f.id] = true; else delete state.fileSelected[f.id];
        renderFileDownloadState();
      });
      label.appendChild(cb);
      head.appendChild(label);
      head.appendChild(el('strong', '', f.name));
      head.appendChild(el('span', 'chip', f.group_name || f.group_code));
      if (f.folder_path) head.appendChild(el('span', 'chip', f.folder_path));
      if (f.uploader_qq && starred.indexOf(f.uploader_qq) >= 0) head.appendChild(el('span', 'chip fav', '特别关心'));
      if (f.uploader_qq) head.appendChild(el('span', 'chip', 'QQ ' + f.uploader_qq));
      if (f.uploader_name) head.appendChild(el('span', 'chip', f.uploader_name));
      head.appendChild(el('span', 'chip', L.formatSize(f.size)));
      var stamp = f.upload_time || f.modify_time;
      if (stamp) head.appendChild(el('span', 'chip', L.formatTime(stamp)));
      if (f.downloaded) head.appendChild(el('span', 'chip fav', '已下载'));
      if (f.gone) head.appendChild(el('span', 'chip', '已失效'));
      row.appendChild(head);
      if (f.downloaded && f.downloaded_path) row.appendChild(el('div', 'crow-body', f.downloaded_path));
      host.appendChild(row);
    });
    renderFileDownloadState();
  }
  async function scanGroupFiles() {
    try {
      var body = state.fileGroup ? { group: state.fileGroup } : {};
      var status = await api('files/scan', body);
      notify('群文件扫描已开始');
      adoptStatus(status, 'files');
    } catch (err) { fail(err); }
  }
  async function downloadSelectedFiles() {
    var ids = selectedFileIds();
    if (!ids.length) { notify('请先勾选群文件', true); return; }
    if (ids.length > 20) { notify('一次最多下载 20 个群文件', true); return; }
    try {
      var status = await api('files/download', { ids: ids });
      notify('已开始下载 ' + ids.length + ' 个群文件');
      adoptStatus(status, 'dl');
    } catch (err) { fail(err); }
  }
  async function cancelFileJobs() {
    try {
      await api('files/cancel', {});
      notify('已请求取消群文件任务');
      await refreshStatus(false);
    } catch (err) { fail(err); }
  }

  // ---------- settings ----------
  function groupRow(group) {
    var row = el('div', 'group-row');
    var code = el('input'); code.type = 'text'; code.placeholder = '群号（数字）'; code.value = group && group.code || '';
    var name = el('input'); name.type = 'text'; name.placeholder = '显示名称'; name.value = group && group.name || '';
    code.inputMode = 'numeric';
    code.setAttribute('aria-label', '群号');
    name.setAttribute('aria-label', '群显示名称');
    var nsfwLabel = el('label', 'check');
    var nsfw = el('input'); nsfw.type = 'checkbox'; nsfw.checked = !!(group && group.nsfw);
    nsfwLabel.appendChild(nsfw); nsfwLabel.appendChild(el('span', '', '敏感'));
    var rm = button('移除', 'danger', '', function () { row.parentNode.removeChild(row); });
    row.appendChild(code); row.appendChild(name); row.appendChild(nsfwLabel); row.appendChild(rm);
    row._read = function () { return { code: code.value.trim(), name: name.value.trim(), nsfw: nsfw.checked }; };
    return row;
  }
  function renderGroupRows(groups) {
    var host = $('cfgGroups');
    clear(host);
    (groups || []).forEach(function (g) { host.appendChild(groupRow(g)); });
  }
  async function openSettings() {
    try { await loadRunTargets(); } catch (e) { /* optional */ }
    var s = state.status;
    var cfg = (s && s.config) || {};
    $('cfgQceUrl').value = cfg.qce_url || '';
    $('cfgOnebotUrl').value = cfg.onebot_url || '';
    $('cfgTokenFile').value = cfg.qce_token_file || '';
    $('cfgAuto').checked = !!cfg.auto_enabled;
    $('cfgInterval').value = cfg.auto_interval_minutes || 30;
    $('cfgCollectWorkflows').checked = cfg.collect_workflows !== false;
    $('cfgCollectPrompts').checked = !!cfg.collect_prompts;
    $('cfgKeywords').value = (cfg.prompt_keywords || []).join('，');
    $('cfgBlacklist').value = (cfg.blacklist || []).join('，');
    $('cfgStarred').value = (cfg.starred || []).join('，');
    renderRunWorkflowOptions(cfg.run_workflow || '');
    if (cfg.run_workflow) $('cfgRunWorkflow').value = cfg.run_workflow;
    renderGroupRows(cfg.groups || []);
    $('settingsStatus').textContent = '';
    if (!$('settingsDialog').open) $('settingsDialog').showModal();
  }
  async function saveSettings() {
    var rows = Array.prototype.slice.call(document.querySelectorAll('#cfgGroups .group-row')).map(function (r) { return r._read(); });
    if (rows.some(function (r) { return r.code && !/^[1-9][0-9]{0,19}$/.test(r.code); })) {
      $('settingsStatus').textContent = '群号必须是 1–20 位数字且首位不为 0；请修正后再保存。';
      return;
    }
    var interval = Number($('cfgInterval').value);
    if (!Number.isInteger(interval) || interval < 5 || interval > 1440) { $('settingsStatus').textContent = '自动间隔必须是 5–1440 的整数分钟。'; return; }
    var payload = {
      qce_url: $('cfgQceUrl').value.trim(),
      onebot_url: $('cfgOnebotUrl').value.trim(),
      qce_token_file: $('cfgTokenFile').value.trim(),
      groups: L.parseGroups(rows),
      auto_enabled: $('cfgAuto').checked,
      auto_interval_minutes: interval,
      collect_workflows: $('cfgCollectWorkflows').checked,
      collect_prompts: $('cfgCollectPrompts').checked,
      prompt_keywords: L.parseKeywords($('cfgKeywords').value),
      blacklist: L.parseQQList($('cfgBlacklist').value),
      starred: L.parseQQList($('cfgStarred').value),
      run_workflow: $('cfgRunWorkflow').value,
    };
    $('saveConfigBtn').disabled = true;
    $('settingsStatus').textContent = '正在保存…';
    try {
      var status = await api('config', payload);
      state.status = status;
      renderStatus();
      $('settingsStatus').textContent = '已保存';
      $('settingsDialog').close();
      notify('设置已保存');
      await refreshActive();
    } catch (err) {
      $('settingsStatus').textContent = '保存失败：' + (err.message || '未知错误');
    } finally { $('saveConfigBtn').disabled = false; }
  }

  // ---------- extractor ----------
  async function openExtractorDialog() {
    if (!state.text) return;
    $('extractorStatus').textContent = '正在读取抽取器库…';
    $('extractorConfirm').disabled = true;
    var sel = $('extractorLib');
    clear(sel);
    if (!$('extractorDialog').open) $('extractorDialog').showModal();
    try {
      var data = await api('extractor_libraries');
      var libs = (data.libraries || []).filter(function (l) { return l && l.id && l.enabled !== false; });
      libs.forEach(function (l) {
        sel.appendChild(new Option((l.name || l.id) + (l.type ? '（' + l.type + '）' : ''), String(l.id)));
      });
      if (!libs.length) {
        $('extractorStatus').textContent = '抽取器没有可用的提示词库，请先在抽取器终端配置库。';
        return;
      }
      $('extractorStatus').textContent = '选择目标库后保存正向提示词正文。';
      $('extractorConfirm').disabled = false;
    } catch (err) {
      $('extractorStatus').textContent = '读取抽取器库失败：' + (err.message || '未知错误');
    }
  }
  async function confirmExtractor() {
    if (!state.text) return;
    var libraryId = $('extractorLib').value;
    if (!libraryId) { $('extractorStatus').textContent = '请选择目标库。'; return; }
    $('extractorConfirm').disabled = true;
    $('extractorStatus').textContent = '正在保存…';
    var saved = false;
    try {
      var res = await api('prompts/save_extractor', { id: state.text.id, library_id: libraryId });
      saved = true;
      var message = '已保存到抽取器' + (res.library_id ? '（库 ' + res.library_id + '）' : '');
      $('extractorStatus').textContent = message;
      $('textStatus').textContent = message;
      window.setTimeout(function () { if ($('extractorDialog').open) $('extractorDialog').close(); }, 450);
    } catch (err) {
      $('extractorStatus').textContent = '保存失败：' + (err.message || '未知错误');
    } finally {
      if (!saved) $('extractorConfirm').disabled = false;
    }
  }

  // ---------- import ----------
  function openImport(kind) {
    $('importKind').value = kind || 'prompt';
    $('importText').value = '';
    $('importStatus').textContent = '';
    if (!$('importDialog').open) $('importDialog').showModal();
  }
  async function confirmImport() {
    var kind = $('importKind').value;
    var text = $('importText').value;
    if (!text.trim()) { $('importStatus').textContent = '请粘贴内容。'; return; }
    $('importConfirm').disabled = true;
    $('importStatus').textContent = '正在导入…';
    try {
      var res = await api('prompts/import', { kind: kind, text: text });
      $('importStatus').textContent = res.duplicate ? '已存在相同候选（#' + res.id + '）。' : ('已导入候选 #' + res.id);
      notify(res.duplicate ? '候选已存在' : '已导入');
      if ($('importDialog').open) $('importDialog').close();
      if (kind === 'workflow') loadCandidates('workflow', true); else loadCandidates('prompt', true);
    } catch (err) { $('importStatus').textContent = '导入失败：' + (err.message || '未知错误'); }
    finally { $('importConfirm').disabled = false; }
  }

  // ---------- start/cancel ----------
  async function startCollect() {
    var raw = $('startMode').value;
    var body = { mode: raw };
    if (raw.indexOf('days:') === 0) { body.mode = 'days'; body.days = Number(raw.slice(5)); }
    try {
      var status = await api('start', body);
      adoptStatus(status, 'job');
      notify('采集任务已开始');
    } catch (err) { fail(err); }
  }
  async function cancelCollect() {
    try {
      var status = await api('cancel', {});
      adoptStatus(status, 'job');
      notify('已请求取消');
    } catch (err) { fail(err); }
  }

  // ---------- events ----------
  function bind() {
    views.forEach(function (view) { view.setAttribute('role', 'tabpanel'); });
    tabs.forEach(function (tab, index) {
      var name = tab.dataset.tab;
      var view = 'view' + name.charAt(0).toUpperCase() + name.slice(1);
      tab.id = 'tab-' + name;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', $(view) ? view : 'viewGallery');
      tab.addEventListener('click', function () { setTab(name); });
      tab.addEventListener('keydown', function (e) {
        var next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        tabs[(next + tabs.length) % tabs.length].focus();
      });
    });
    selectTab(state.tab);
    $('refreshBtn').addEventListener('click', function () { state.runTargets = null; refreshStatus(true, true); });
    $('settingsBtn').addEventListener('click', function () { openSettings(); });
    $('startBtn').addEventListener('click', startCollect);
    $('cancelBtn').addEventListener('click', cancelCollect);

    $('groupFilter').addEventListener('change', function () {
      state.recipeOffset = 0; state.filters.group = this.value; state.offset = 0; loadFacets(); loadItems(true);
    });
    $('sourceFilter').addEventListener('change', function () { state.filters.source = this.value; state.offset = 0; loadItems(true); });
    $('modelFilter').addEventListener('change', function () { state.filters.model = this.value; state.offset = 0; loadItems(true); });
    $('loraFilter').addEventListener('change', function () { state.filters.lora = this.value; state.offset = 0; loadItems(true); });
    $('sortSelect').addEventListener('change', function () { state.filters.sort = this.value; state.offset = 0; loadItems(true); });
    $('fromInput').addEventListener('change', function () { state.filters.from = this.value; state.offset = 0; loadItems(true); });
    $('toInput').addEventListener('change', function () { state.filters.to = this.value; state.offset = 0; loadItems(true); });
    var search = $('searchInput');
    search.addEventListener('input', function () {
      clearTimeout(state.timers.search);
      state.timers.search = setTimeout(function () {
        state.filters.q = search.value.trim(); state.offset = 0; loadItems(true);
      }, 350);
    });
    $('clearFilters').addEventListener('click', function () {
      $('recipeScope').hidden = true; state.recipeOffset = 0; $('groupFilter').value = '';
      state.filters = { group: '', q: '', source: '', model: '', lora: '', from: '', to: '', sort: 'latest' };
      $('searchInput').value = ''; $('sourceFilter').value = ''; $('modelFilter').value = ''; $('loraFilter').value = '';
      $('sortSelect').value = 'latest'; $('fromInput').value = ''; $('toInput').value = '';
      renderGroupOptions();
      loadFacets(); loadItems(true);
    });
    $('maskToggle').checked = state.maskOn;
    $('maskToggle').addEventListener('change', function () { state.maskOn = this.checked; savePrefs(); renderGrid(); });
    $('badgeToggle').checked = state.badgesAlways;
    $('badgeToggle').addEventListener('change', function () { state.badgesAlways = this.checked; savePrefs(); renderGrid(); });
    $('batchToggle').addEventListener('click', function () { setBatch(!state.batch); });
    $('batchExit').addEventListener('click', function () { setBatch(false); });
    $('batchFavOn').addEventListener('click', function () { batchSet('favorite', true); });
    $('batchFavOff').addEventListener('click', function () { batchSet('favorite', false); });
    $('batchBmOn').addEventListener('click', function () { batchSet('bookmarked', true); });
    $('batchBmOff').addEventListener('click', function () { batchSet('bookmarked', false); });
    $('batchCopy').addEventListener('click', batchCopyRecipes);
    $('batchDelete').addEventListener('click', batchDelete);
    $('prevBtn').addEventListener('click', function () {
      if (state.offset <= 0) return; state.offset = Math.max(0, state.offset - state.limit); loadItems(false);
    });
    $('nextBtn').addEventListener('click', function () {
      if (state.offset + state.limit >= state.total) return; state.offset += state.limit; loadItems(false);
    });

    $('ingestPositive').addEventListener('input', function () { updateLabels('ingest'); });
    $('runPositive').addEventListener('input', function () { updateLabels('run'); updateRunNote(); });
    ['ingestPositive', 'ingestNegative', 'ingestModel'].forEach(function (id) {
      $(id).addEventListener('input', function () { checkStyle(450); });
    });
    $('ingestTargets').addEventListener('change', function () { checkStyle(0); });
    $('ingestDialog').addEventListener('close', function () { clearTimeout(styleTimer); ++styleRevision; });
    $('ingestConfirm').addEventListener('click', confirmIngest);
    $('ingestClose').addEventListener('click', function () { $('ingestDialog').close(); });
    $('batchIngest').addEventListener('click', openBatchIngest);
    $('batchIngestConfirm').addEventListener('click', confirmBatchIngest);
    $('batchIngestClose').addEventListener('click', function () { $('batchIngestDialog').close(); });
    $('runWorkflow').addEventListener('change', updateRunNote);
    $('runConfirm').addEventListener('click', confirmRun);
    $('runClose').addEventListener('click', function () { $('runDialog').close(); });
    $('importConfirm').addEventListener('click', confirmImport);
    $('importClose').addEventListener('click', function () { $('importDialog').close(); });
    $('importBtn').addEventListener('click', function () { openImport('prompt'); });
    $('importWorkflowBtn').addEventListener('click', function () { openImport('workflow'); });
    $('promptSearchBtn').addEventListener('click', function () { loadCandidates('prompt', true); });
    $('workflowSearchBtn').addEventListener('click', function () { loadCandidates('workflow', true); });
    $('promptSearch').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadCandidates('prompt', true); });
    $('workflowSearch').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadCandidates('workflow', true); });
    $('promptPrev').addEventListener('click', function () { state.promptOffset = Math.max(0, state.promptOffset - 20); loadCandidates('prompt', false); });
    $('promptNext').addEventListener('click', function () { if (state.promptOffset + 20 < state.promptTotal) { state.promptOffset += 20; loadCandidates('prompt', false); } });
    $('workflowPrev').addEventListener('click', function () { state.workflowOffset = Math.max(0, state.workflowOffset - 20); loadCandidates('workflow', false); });
    $('workflowNext').addEventListener('click', function () { if (state.workflowOffset + 20 < state.workflowTotal) { state.workflowOffset += 20; loadCandidates('workflow', false); } });
    $('recipesRefresh').addEventListener('click', loadRecipes);
    $('recipePrev').addEventListener('click', function () { state.recipeOffset = Math.max(0, state.recipeOffset - 24); loadRecipes(); });
    $('recipeNext').addEventListener('click', function () { state.recipeOffset += 24; loadRecipes(); });
    $('backRecipes').addEventListener('click', function () { setTab('recipes'); });
    $('trashRefresh').addEventListener('click', loadTrash);
    $('fileGroupFilter').addEventListener('change', function () {
      state.fileGroup = this.value; state.fileSelected = {}; loadGroupFiles(true);
    });
    $('fileSearch').addEventListener('input', function () {
      clearTimeout(state.timers.fileSearch);
      state.timers.fileSearch = setTimeout(function () {
        state.fileQ = $('fileSearch').value.trim(); loadGroupFiles(true);
      }, 350);
    });
    $('fileExt').addEventListener('change', function () {
      state.fileExt = $('fileExt').value.trim(); loadGroupFiles(true);
    });
    $('fileMinMb').addEventListener('change', function () {
      state.fileMinMb = $('fileMinMb').value.trim(); loadGroupFiles(true);
    });
    $('fileMaxMb').addEventListener('change', function () {
      state.fileMaxMb = $('fileMaxMb').value.trim(); loadGroupFiles(true);
    });
    $('fileSort').addEventListener('change', function () {
      state.fileSort = this.value; loadGroupFiles(true);
    });
    $('fileSpecial').addEventListener('change', function () {
      state.fileSpecial = this.checked; loadGroupFiles(true);
    });
    $('fileScanBtn').addEventListener('click', scanGroupFiles);
    $('fileDownloadBtn').addEventListener('click', downloadSelectedFiles);
    $('fileCancelBtn').addEventListener('click', cancelFileJobs);
    $('fileRefreshBtn').addEventListener('click', function () { refreshFiles().catch(fail); });
    $('filePrevBtn').addEventListener('click', function () {
      if (state.fileOffset <= 0) return;
      state.fileOffset = Math.max(0, state.fileOffset - state.fileLimit); loadGroupFiles(false);
    });
    $('fileNextBtn').addEventListener('click', function () {
      if (state.fileOffset + state.fileLimit >= state.fileTotal) return;
      state.fileOffset += state.fileLimit; loadGroupFiles(false);
    });

    $('settingsCloseBtn').addEventListener('click', function () { $('settingsDialog').close(); });
    $('saveConfigBtn').addEventListener('click', saveSettings);
    $('addGroupBtn').addEventListener('click', function () { $('cfgGroups').appendChild(groupRow({ code: '', name: '', nsfw: false })); });

    $('textCopy').addEventListener('click', function () { copyText(state.text && state.text.content || '', '已复制正文'); });
    $('textDownload').addEventListener('click', downloadText);
    $('textIngest').addEventListener('click', function () {
      if (state.text) openIngest(null, state.text);
    });
    $('textExtractor').addEventListener('click', openExtractorDialog);
    $('extractorConfirm').addEventListener('click', confirmExtractor);
    $('extractorClose').addEventListener('click', function () { $('extractorDialog').close(); });
    $('textDelete').addEventListener('click', async function () {
      if (!state.text) return;
      if (!window.confirm('删除这个候选？')) return;
      try {
        await api('prompts/delete', { id: state.text.id });
        $('textDialog').close();
        notify('候选已删除');
        if (state.tab === 'workflows') loadCandidates('workflow', false); else loadCandidates('prompt', false);
      } catch (err) { fail(err); }
    });
    $('textClose').addEventListener('click', function () { $('textDialog').close(); });
  }

  async function openFromHash() {
    var encoded = new URLSearchParams(window.location.hash.slice(1)).get('annotation');
    if (!encoded) return;
    var ref = null, parts = null;
    try { ref = JSON.parse(encoded); } catch (e) { return; }
    if (!ref || ref.type !== 'qqcollect' || typeof ref.id !== 'string') return;
    try { parts = JSON.parse(ref.id); } catch (e) { return; }
    if (!Array.isArray(parts) || parts.length !== 2) return;
    var md5 = String(parts[1]);
    if (!/^[0-9a-f]{32}$/.test(md5)) return;
    try {
      var detail = await api('item?md5=' + encodeURIComponent(md5));
      await openQQMedia([detail], 0, document.body);
    } catch (err) { notify('未找到该图片：' + (err.message || md5), true); }
  }

  function init() {
    loadPrefs();
    bind();
    refreshStatus(true).then(openFromHash);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
