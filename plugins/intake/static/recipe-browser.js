/* 画风库 · 列表使用同一查询，详情始终按来源绑定的版本打开。 */
window.RecipeBrowser = (() => {
  'use strict';
  const path = '/api/intake/recipes';
  const titles = {image:'图片', recipe:'配方', family:'画风族'};
  const relations = {stack:'同栈不同搭配', weight:'权重变种', combination:'组合候选', similar:'相似推荐',
    candidate:'待确认', manual:'人工归组', derived:'派生', exact:'相同配方'};
  const status = {available:'可用', missing:'文件缺失', offline:'离线', modified:'文件已变化',
    moved:'已移动', denied:'无访问权限'};
  const grid = byId('recipe-grid'), detail = byId('recipe-detail');
  const views = byId('recipe-views'), filter = byId('recipe-filter'), browser = byId('recipe-browser');
  const context = byId('recipe-context'), pager = byId('recipe-pages');
  const buttons = [...views.querySelectorAll('[data-view]')];
  const ref = ({scope, recipe_id, version}) => ({scope, recipe_id, version});
  const imageRef = ({scope, resource_id, version}) => ({scope, resource_id, version});
  const same = (a, b) => !!a && !!b && a.scope === b.scope && a.recipe_id === b.recipe_id && a.version === b.version;
  const editable = item => !!item && item.version === item.current_version;
  const short = id => id?.slice(0, 9);
  const meta = text => el('div', 'recipe-meta', text);
  const actions = () => el('div', 'recipe-actions');
  const button = (label, click) => promptAction(label, click, 'btn tiny');
  const pageState = () => ({cursors:[null], top:0});
  let view = 'recipe', filters = {}, sort = 'newest', search = '', form;
  let scope, revision, pages = {}, rows = [], listing, reading, writing = false;
  let recipe, image, family, compare, selected, saved;
  let performancePolicy = window.MimiPerformance?.snapshot();

  function remember() {
    if (pages[view] && grid.clientHeight && !grid.inert && detail.hidden) {
      pages[view].top = grid.scrollTop;
    }
  }

  // 切换插件时宿主可能卸载面板，只保存导航状态与版本引用。
  const storageKey = 'intake.recipe.location';
  function storeLocation(data) {
    try {
      if (data) sessionStorage.setItem(storageKey, JSON.stringify(data));
      else sessionStorage.removeItem(storageKey);
    } catch (error) {
      if (error.name !== 'SecurityError' && error.name !== 'QuotaExceededError') throw error;
    }
  }

  function saveLocation() {
    if (!scope || saved) return;
    if (styleMode !== 'browse') return storeLocation(null);
    remember();
    if (!selected && !compare && !search && !Object.keys(filters).length && sort === 'newest' &&
        view === 'recipe' && !Object.values(pages).some(page => page.top || page.cursors.length > 1)) {
      return storeLocation(null);
    }
    storeLocation({scope, revision, view, search, sort, filters, pages, selected,
      compare:compare && ref(compare), open:!detail.hidden});
  }

  function loadLocation() {
    try {
      const data = JSON.parse(sessionStorage.getItem(storageKey));
      // 历史导航可能在第一份文档完成加载前重建 iframe，读取时保留上一次定位。
      if (data && Object.hasOwn(titles, data.view) && typeof data.scope === 'string' && data.filters &&
          data.pages && typeof data.search === 'string' && ['oldest','newest'].includes(data.sort)) return data;
    } catch (error) {
      if (error.name !== 'SecurityError' && !(error instanceof SyntaxError)) throw error;
    }
  }

  function init() {
    form = RecipeFilters.mount(filter, {selected:() => recipe, change:query => {
      saved = null;
      filters = query.filters;
      sort = query.sort;
      if (query.reset) styleSearch.value = '';
      filter.open = false;
      detail.hidden = true;
      pages = {};
      reload();
    }});
    saved = loadLocation();
    grid.onscroll = remember;
    views.hidden = false;
    for (const b of buttons) b.onclick = () => switchView(b.dataset.view);
    views.onkeydown = event => {
      const index = buttons.indexOf(event.target);
      if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = {Home:0, End:buttons.length - 1, ArrowLeft:index - 1, ArrowRight:index + 1};
      const b = buttons.at(next[event.key] % buttons.length);
      b.focus();
      b.click();
    };
    detail.onkeydown = event => {
      if (event.key === 'Escape' && !event.defaultPrevented) closeDetail();
    };
    window.addEventListener('pagehide', saveLocation);
    window.addEventListener('mimi:performance', event => { performancePolicy = event.detail; });
    enter();
  }

  function enter() {
    ++stylesSeq;
    setStyleMode('browse');
    stylesLoaded = false;
    filter.hidden = browser.hidden = false;
  }

  function leave() {
    remember();
    listing?.abort();
    reading?.abort();
    filter.hidden = browser.hidden = true;
    for (const b of buttons) b.setAttribute('aria-pressed', 'false');
    stylesLoaded = false;
  }

  function switchView(next) {
    if (writing) return;
    saved = null;
    if (styleMode !== 'browse') enter();
    else remember();
    updateSearch();
    view = next;
    return loadPage(pages[view] || pageState(), {follow:true});
  }

  function updateSearch() {
    if (search === styleSearch.value.trim()) return;
    saved = null;
    pages = {};
    detail.hidden = true;
    search = styleSearch.value.trim();
  }

  function refreshInventory() {
    if (writing) return;
    const keepDetail = !!selected && !context.inert && !detail.hidden;
    if (filters.lora_status) return reload({keepDetail});
    // 工作流等页面也能写入素材库。回到驻留页时复查当前页，保留筛选、游标和编辑中的变种。
    remember();
    return loadPage(pages[view] || pageState(), {fresh:true, keepDetail});
  }

  function openImage(item) {
    if (writing || !form) return toast('画风库暂不可用，请稍后重试', 'warn');
    saved = null;
    if (styleMode !== 'browse') enter();
    else remember();
    clearSelection();
    view = 'image';
    selected = {image:imageRef(item)};
    return loadPage(pageState(), {fresh:true, open:true});
  }

  function reload({keepDetail = false} = {}) {
    if (writing) return;
    remember();
    updateSearch();
    const page = firstPage();
    // 实例和文件清单可独立于画风库修订号变化。
    if (filters.lora_status) pages = {};
    return loadPage(page, {fresh:true, keepDetail});
  }

  function firstPage() {
    const page = pageState();
    if (pages[view]?.cursors.length === 1) page.top = pages[view].top;
    return page;
  }

  function markViews(counts) {
    for (const b of buttons) {
      const key = b.dataset.view;
      b.textContent = titles[key] + (counts ? ' ' + counts[key] : '');
      b.setAttribute('aria-pressed', String(view === key));
    }
    filter.querySelector('summary').textContent = form.summary(filters);
  }

  async function read(params, controller) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]);
    const data = await api(path + '?' + new URLSearchParams(params), {signal});
    if (controller.signal.aborted) throw Error('查询已取消');
    if (!data?.scope || !Number.isSafeInteger(data.revision) || (params.scope && data.scope !== params.scope)) {
      throw Error('画风库响应与当前范围不符，请刷新');
    }
    return data;
  }

  function clearSelection() {
    recipe = image = family = selected = null;
    detail.hidden = true;
    detail.replaceChildren();
  }

  async function loadPage(page, {fresh, follow, focus, open, refreshCompare, keepDetail} = {}) {
    listing?.abort();
    reading?.abort();
    const request = listing = new AbortController();
    stylesLoaded = true;
    markViews();
    grid.setAttribute('aria-busy', 'true');
    grid.inert = detail.inert = true;
    context.replaceChildren();
    pager.replaceChildren();
    setStatus(stylesStatus, '正在读取' + titles[view] + '…', 'busy');
    try {
      const query = {view, sort, limit:40, filters:JSON.stringify(search ? {...filters, q:search} : filters)};
      if (!fresh && scope) query.scope = scope;
      if (page.cursors.at(-1)) query.cursor = page.cursors.at(-1);
      const data = await read(query, request);
      if (request.signal.aborted) return;
      if (!Array.isArray(data.items) || !data.counts) throw Error('画风列表响应不完整');
      if (scope && scope !== data.scope) {
        clearSelection();
        compare = null;
        filters = {}; sort = 'newest'; search = styleSearch.value = '';
        form.restore();
        scope = data.scope;
        pages = {};
        return loadPage(pageState());
      }
      scope = data.scope;
      const changed = revision !== data.revision;
      if (changed) {
        pages = {};
        if (detail.hidden) recipe = image = family = null;
      }
      revision = data.revision;
      if (compare && (changed || refreshCompare)) {
        await restoreCompare(ref(compare), request);
        if (request.signal.aborted) return;
      }
      if (saved) {
        const bookmark = saved;
        if (bookmark.scope === scope) {
          ({view, filters, sort, search, selected} = bookmark);
          form.restore({filters, sort});
          styleSearch.value = search;
          if (bookmark.revision === revision && !filters.lora_status) pages = bookmark.pages;
          if (bookmark.compare) {
            await restoreCompare(bookmark.compare, request);
            if (request.signal.aborted) return;
          }
          detail.hidden = !bookmark.open;
          saved = null;
          return loadPage(pages[view] || pageState(), {follow:true, open:bookmark.open});
        }
        saved = null;
        storeLocation(null);
      }
      rows = data.items;
      pages[view] = page;
      grid.replaceChildren(...rows.map(card));
      if (view === 'recipe' && previewAvailable()) {
        const covers = rows.map((item,i) => ({root:grid.children[i].querySelector('.recipe-cover'),
          title:item.title, manual:!!(item.cover || item.thumb_url), target:{kind:'style', recipe:ref(item)}}));
        import('/plugin/creative_studio/preview-jobs.js').then(jobs => jobs.fillCovers(covers))
          .catch(error => { if (!request.signal.aborted) toast(errText(error), 'err'); });
      }
      grid.scrollTop = page.top;
      grid.inert = detail.inert = false;
      markViews(data.counts);
      setStatus(stylesStatus, rows.length ? '' : '没有匹配的' + titles[view] + '，可调整筛选或切换视图。', 'warn');
      renderPages(page, data.next_cursor);
      renderContext();
      if (focus) grid.focus();
      // 变种尚未另存时保留输入，应用前仍会按版本复查来源。
      const editing = keepDetail && detail.querySelector('fieldset.recipe-section');
      if (selected && (open ?? !detail.hidden) && (!keepDetail || (changed && !editing))) {
        await select(follow ? locate() : selected, false);
      } else if (selected && !recipe && selected.recipe) {
        const prior = selected;
        try {
          const item = await fetchItem('recipe', prior.recipe, request);
          if (prior !== selected || request.signal.aborted) return;
          recipe = item;
          renderContext();
        } catch (error) {
          if (request.signal.aborted || prior !== selected) return;
          toast('无法定位原配方 · ' + errText(error), 'warn');
        }
      }
      highlight();
    } catch (error) {
      if (request.signal.aborted) return;
      if (page.cursors.at(-1) && ['bad_param','asset_conflict'].includes(error.code)) {
        pages = {};
        toast('文件清单或查询已变化，已返回第一页。', 'warn');
        return loadPage(pageState(), {fresh:true, focus, keepDetail});
      }
      stylesLoaded = false;
      rows = [];
      pages = {};
      grid.replaceChildren();
      detail.hidden = true;
      setStatus(stylesStatus, '读取失败 · ' + errText(error), 'err');
      pager.replaceChildren(button('重新读取', reload), button('查看画风档案', () => setStyleMode('normal')));
    } finally {
      if (!request.signal.aborted) {
        grid.inert = detail.inert = false;
        grid.removeAttribute('aria-busy');
      }
    }
  }

  async function restoreCompare(identity, request) {
    try {
      const item = await fetchItem('recipe', identity, request);
      if (!request.signal.aborted) compare = item;
    } catch (error) {
      if (request.signal.aborted) return;
      compare = null;
      toast('无法恢复对照 · ' + errText(error), 'warn');
    }
  }

  function renderPages(page, next) {
    const prev = button('上一页', () => loadPage({cursors:page.cursors.slice(0, -1), top:0}, {focus:true}));
    const more = button('下一页', () => loadPage({cursors:[...page.cursors, next], top:0}, {focus:true}));
    prev.disabled = page.cursors.length < 2;
    more.disabled = !next;
    pager.append(prev, meta('第 ' + page.cursors.length + ' 页'), more);
  }

  function preview(asset, title, size, fallback) {
    const holder = el('span', 'recipe-cover');
    const legacy = asset ? '' : safePreviewUrl(fallback).replace(/&t=$/, '');
    const url = asset ? '/api/intake/assets/preview?' + new URLSearchParams({...imageRef(asset), ...(size && {size})}) :
      /^\/api\/intake\/thumb\?h=(?:[\da-f]{40}|[\da-f]{64})$/i.test(legacy) && legacy;
    if (!url) {
      holder.textContent = '暂无例图';
      return holder;
    }
    const img = el('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = title;
    img.onerror = () => {
      if (asset && !size) {
        size = 320;
        img.src = withToken(url + '&size=320');
      } else holder.textContent = '预览不可用';
    };
    img.src = withToken(url);
    holder.append(img);
    return holder;
  }

  function card(item) {
    const isImage = view === 'image', isFamily = view === 'family';
    const match = isFamily ? item.recipe : item;
    const title = isImage ? item.caption || item.recipes[0]?.title || '待识别图片' : match.title;
    const b = promptAction('', () => {
      remember();
      if (isImage) return select({image:imageRef(item)});
      if (isFamily) return select({family_id:item.family_id, recipe:ref(match)});
      return select({recipe:ref(item)});
    }, 'recipe-card');
    b.append(preview(isImage ? item : match.cover, '', 320, match.thumb_url),
      el('strong', '', (item.favorite ? '★ ' : '') + title));
    if (isImage) {
      b.append(meta(item.recipes.length + ' 个配方 · ' + (status[item.last_status] || '待核对')));
    } else {
      b.append(meta([match.model || '底模未知', match.style_words || match.artist].filter(Boolean).join(' · ')));
      b.append(meta(isFamily ? item.recipe_count + ' 个配方 · ' + item.image_count + ' 张例图' :
        match.lora_count + ' 个 LoRA · ' + match.image_count + ' 张例图 · ' + match.source_count + ' 个来源'));
      if (match.candidate) b.append(el('span', 'recipe-warn', '待确认'));
      if (isFamily && !same(item.main, match)) b.append(el('span', 'recipe-hit', '命中变种'));
    }
    return b;
  }

  function highlight() {
    const picked = selected?.recipe;
    rows.forEach((row, i) => {
      const hit = view === 'image' ? selected?.image?.resource_id === row.resource_id :
        view === 'recipe' ? picked?.recipe_id === row.recipe_id : (selected?.family_id || recipe?.family_id) === row.family_id;
      grid.children[i]?.setAttribute('aria-pressed', String(hit));
    });
  }

  function locate() {
    if (!selected) return null;
    const next = {...selected};
    if (view === 'family' && recipe?.family_id) next.family_id = recipe.family_id;
    if (view !== 'family') delete next.family_id;
    if (view === 'image' && !next.image && recipe?.images?.length) {
      const linked = recipe.images.find(row => row.recipe_version === recipe.version);
      if (linked) next.image = imageRef(linked);
    }
    return next;
  }

  async function fetchItem(kind, identity, request) {
    const data = await read({view:kind, ...identity}, request);
    const item = data.item;
    if (data.revision !== revision || !item || Object.entries(identity).some(([key, val]) => item[key] !== val)) {
      throw Error('库或版本已变化，请刷新后重新选择');
    }
    return item;
  }

  async function currentReference(id, request) {
    const data = await read({scope, view:'recipe', limit:1, filters:JSON.stringify({recipe_id:id})}, request);
    const item = data.items?.[0];
    if (data.revision !== revision || !item || item.scope !== scope || item.recipe_id !== id || !item.version) {
      throw Error('参照配方已变化，请刷新画风库');
    }
    return ref(item);
  }

  async function select(target, focus = true) {
    reading?.abort();
    const request = reading = new AbortController();
    detail.hidden = false;
    context.inert = true;
    detail.replaceChildren(button('返回列表', closeDetail), meta('正在读取详情…'));
    detail.scrollTop = 0;
    if (focus) detail.focus({preventScroll:true});
    try {
      if (target.relative_to) target = {recipe:await currentReference(target.relative_to, request)};
      const nextImage = target.image ? await fetchItem('image', target.image, request) : null;
      const nextFamily = target.family_id ? await fetchItem('family', {scope, family_id:target.family_id}, request) : null;
      let chosen = target.recipe;
      if (nextImage) {
        if (!chosen && nextImage.recipes.length === 1) chosen = nextImage.recipes[0];
        if (chosen && !nextImage.recipes.some(row => same(row, chosen))) {
          throw Error('例图关联已改变，请返回列表重新选择');
        }
      }
      const nextRecipe = chosen ? await fetchItem('recipe', ref(chosen), request) : null;
      if (request.signal.aborted) return;
      image = nextImage;
      family = nextFamily;
      recipe = nextRecipe;
      selected = {...target, recipe:recipe && ref(recipe)};
      highlight();
      renderContext();
      renderDetail();
      if (focus) detail.scrollIntoView({block:'nearest'});
    } catch (error) {
      if (request.signal.aborted) return;
      detail.replaceChildren(button('返回列表', closeDetail), el('div', 'recipe-warn', errText(error)),
        button('重试', () => select(target)), button('刷新列表', reload));
    } finally {
      if (reading === request) context.inert = false;
    }
  }

  function closeDetail() {
    reading?.abort();
    detail.hidden = true;
    grid.scrollTop = pages[view]?.top || 0;
    const previous = grid.querySelector('[aria-pressed=true]');
    (previous || grid).focus({preventScroll:true});
    if (previous) previous.scrollIntoView({block:'nearest'});
    renderContext();
  }

  function previewAvailable() {
    const panels=window.parent?.agentBridgePanels;
    return panels?.localAdmin?.() && panels.list?.().some(p=>p.id==='creative_studio') && window.parent.beginRecipeDraft;
  }

  async function previewJobs(selected) {
    try {
      const jobs=await import('/plugin/creative_studio/preview-jobs.js');
      const entries=selected.map(item=>({title:item.title,target:{kind:'style',recipe:ref(item)}}));
      jobs.openPreviews(entries,()=>window.parent.beginRecipeDraft(document).previewParams(),()=>reload({keepDetail:true}));
    } catch(error) { toast(errText(error),'err'); }
  }

  function renderContext() {
    context.inert = false;
    context.replaceChildren();
    const host = window.parent, panels = host?.agentBridgePanels;
    if (view==='recipe' && previewAvailable())context.append(button('本页补图',()=>previewJobs(rows)));
    if (panels?.localAdmin?.() && panels.list?.().some(p => p.id === 'extractor') && host.TestCenter?.open) {
      context.append(button('按筛选抽取', () => {
        if (writing || grid.inert || search !== styleSearch.value.trim()) return toast('请等画风库更新完成');
        const selected = search ? {...filters, q:search} : filters;
        if (!host.TestCenter.open({draw:{filters:selected}})) toast('请确认测试中心仍可用');
      }));
    }
    const reference = filters.relative_to;
    if (reference) context.append(button('定位参照配方', () => select({relative_to:reference})));
    const onReference = reference && recipe?.recipe_id === reference && editable(recipe) && !image && !family;
    if (detail.hidden && selected && !onReference) {
      context.append(button('定位 · ' + (recipe?.title || image?.caption || '已选对象'), () => select(locate())));
    }
    if (compare) {
      context.append(meta('对照 · ' + compare.title), button('移除对照', () => {
        compare = null;
        renderContext();
        if (recipe && !detail.hidden) renderDetail();
      }));
    }
    const tools = el('details', 'recipe-tools');
    const bar = actions();
    bar.append(writeButton('撤销上次整理', {action:'undo'}, '撤销本库最近一次收藏、关联、排除或归组操作？'),
      writeButton('同步旧档案', {action:'sync'}), writeButton('重建索引', {action:'rebuild'}, '重新读取旧档案并重建画风索引？'));
    tools.append(el('summary', '', '整理画风库'), bar);
    context.append(tools);
  }

  async function save(payload) {
    if (writing || grid.inert || !scope) throw Error('画风库正在更新，请稍后重试');
    if (search !== styleSearch.value.trim()) throw Error('搜索条件已变化，请等待列表更新');
    const page = firstPage();
    reading?.abort();
    writing = true;
    browser.inert = true;
    styleSearch.disabled = styleRefresh.disabled = true;
    filter.inert = views.inert = styleNormalBtn.disabled = styleDedupeBtn.disabled = true;
    let result;
    try {
      result = await api(path, {method:'POST', body:{...payload, scope, revision}});
      if (result.scope !== scope || !Number.isSafeInteger(result.revision) || result.revision < revision) {
        throw Error('写入结果待核对，请刷新画风库');
      }
      revision = result.revision;
      pages = {[view]:page};
    } catch (error) {
      setStatus(stylesStatus, errText(error) + ' · 请先刷新核对', 'err');
      throw error;
    } finally {
      writing = false;
      browser.inert = false;
      styleSearch.disabled = styleRefresh.disabled = false;
      filter.inert = views.inert = styleNormalBtn.disabled = styleDedupeBtn.disabled = false;
    }
    if (result.recipe) {
      selected = {recipe:ref(result.recipe)};
      view = 'recipe';
      toast('已另存变种', 'ok');
    } else if (payload.action === 'merge' || payload.action === 'split' || payload.action === 'undo') {
      if (selected?.recipe) selected = {recipe:selected.recipe};
      else if (selected?.family_id) clearSelection();
    }
    if (payload.action === 'unlink') selected = {image:payload.image};
    if (payload.action === 'link') selected = {image:payload.image, recipe:payload.recipe};
    if (payload.action === 'use') return;
    if (!result.recipe) toast(result.changed === false ? '已是当前状态' : '画风库已更新', 'ok');
    const refreshCompare = ['merge','split','undo','sync','rebuild'].includes(payload.action);
    await loadPage(result.recipe ? pageState() : page, {open:!!result.recipe || !detail.hidden, refreshCompare});
  }

  function writeButton(label, payload, question) {
    return button(label, async () => {
      if (writing || (question && !confirm(question))) return;
      try { await save(payload); }
      catch (error) { toast(errText(error), 'err'); }
    });
  }

  function favorite(kind, item) {
    const target = kind === 'family' ? {family_id:item.family_id} :
      kind === 'recipe' ? {recipe:ref(item)} : {image:imageRef(item)};
    const control = writeButton((item.favorite ? '取消收藏' : '收藏') + titles[kind],
      {action:'favorite', value:!item.favorite, ...target});
    control.setAttribute('aria-pressed', String(item.favorite));
    return control;
  }

  function visualCard(anchor, row) {
    const box = el('div', 'recipe-row');
    const open = promptAction('', () => select({image:imageRef(row)}), 'recipe-card');
    const title = row.caption || '图片 ' + short(row.resource_id);
    open.append(preview(row, title, row.preview_ready ? null : 320), el('strong', '', title),
      meta('相似度 ' + row.score + ' · 配色 ' + row.color + ' · 布局 ' + row.layout),
      meta((status[row.last_status] || '待核对') + ' · ' + short(row.version)));
    const bar = actions();
    box.append(open, bar);
    if (row.excluded) bar.append(meta('已略过排除的配方'));
    if (!row.recipes.length && !row.excluded) bar.append(meta('未关联配方'));
    for (const link of row.recipes) {
      if (link.missing) {
        bar.append(meta('配方版本缺失 · ' + short(link.version)));
        continue;
      }
      const label = [link.title, editable(link) ? '当前' : '历史', short(link.version),
        link.lora_count ? link.lora_count + ' 个 LoRA' : '无启用的 LoRA'].join(' · ');
      bar.append(button(label, () => select({image:imageRef(row), recipe:ref(link)})));
    }
    bar.append(writeButton('排除此相似图', {action:'exclude_visual', image:anchor, target:imageRef(row)},
      '从彼此的视觉结果中排除这两张图？可在整理菜单撤销。'));
    return box;
  }

  function visualNeighbors(pic) {
    const anchor = imageRef(pic), startRevision = revision;
    const box = el('section', 'recipe-section'), controls = actions(), results = el('div');
    const progress = meta('');
    progress.setAttribute('role', 'status');
    box.append(controls, progress, results);
    let cursor, checked = 0, skipped = 0, matches = [], found = 0;

    function renderCards(list) {
      const cards = el('div', 'recipe-examples');
      cards.append(...list.map(row => visualCard(anchor, row)));
      return cards;
    }

    function show(message = '') {
      controls.replaceChildren();
      if (cursor === undefined) controls.append(button('查找相似图片', () => run(false)));
      else if (cursor) controls.append(button('继续检索', () => run(false)), button('连续检索到末尾', () => run(true)));
      if (message) controls.append(el('span', 'recipe-warn', message));
      if (cursor === undefined) return;
      results.replaceChildren();
      const group = matches.filter(row => row.suggested);
      const versions = new Set(group.flatMap(row => row.recipes.filter(link => !link.missing)
        .map(link => link.recipe_id + '/' + link.version)));
      results.append(el('strong', '', '视觉建议组 · ' + group.length + ' 张 · ' + versions.size + ' 个配方版本'),
        meta(group.length ? '与所选例图配色和明暗布局接近，点配方查看对应版本。' : '暂未找到有配方且配色、布局都接近的图片。'));
      if (group.length) results.append(renderCards(group));
      const others = matches.filter(row => !row.suggested);
      if (others.length) results.append(el('strong', '', '其他相似图片'), renderCards(others));
    }

    function paused() {
      return document.hidden || browser.hidden || detail.hidden || box.isConnected === false ||
        byId('panel-styles').classList.contains?.('active') === false ||
        performancePolicy?.visible === false || performancePolicy?.backgroundConcurrency === 0;
    }

    function invalidate(message) {
      progress.textContent = '';
      results.replaceChildren();
      controls.replaceChildren(el('span', 'recipe-warn', message), button('刷新画风库', () => reload()));
    }

    async function run(continuous) {
      if (paused()) return show('当前已暂停后台处理，请稍后继续。');
      if (revision !== startRevision || scope !== anchor.scope) return invalidate('库已变化，请重新打开详情。');
      const request = reading = new AbortController();
      controls.replaceChildren(button('暂停检索', () => request.abort()), meta('正在比较例图…'));
      try {
        do {
          const limit = performancePolicy?.backgroundConcurrency === 1 ? 4 : 24;
          const data = await read({view:'visual', ...anchor, limit, ...(cursor && {cursor})}, request);
          if (paused()) return show('已暂停检索');
          if (revision !== startRevision || data.revision !== revision || scope !== anchor.scope ||
              Object.entries(anchor).some(([key, value]) => data.image?.[key] !== value)) {
            return invalidate('库或例图已变化，请刷新后重新选择');
          }
          cursor = data.next_cursor;
          checked += data.checked;
          skipped += data.skipped;
          found += data.items.length;
          const sorted = matches.concat(data.items).sort((a, b) => b.score - a.score);
          matches = sorted.filter(row => row.suggested).slice(0, 24)
            .concat(sorted.filter(row => !row.suggested).slice(0, 24));
          progress.textContent = '已检查 ' + checked + ' 张 · 跳过 ' + skipped + ' 张 · 相似 ' + found + ' 张' +
            (found > matches.length ? '，每组显示最接近的 24 张' : '') + (cursor ? '' : ' · 已完成');
        } while (continuous && cursor);
        show();
      } catch (error) {
        if (box.isConnected === false) return;
        if (request.signal.aborted) return show('已暂停检索');
        if (['asset_conflict', 'bad_param', 'forbidden', 'path_denied', 'not_found'].includes(error.code)) {
          return invalidate(errText(error));
        }
        show(errText(error));
      }
    }
    show();
    return box;
  }

  function renderImage() {
    const bar = actions();
    bar.append(favorite('image', image));
    if (image.last_status === 'available') {
      const current = image;
      bar.append(button('用此例图另存补录', () => supplementImage(current)));
    }
    if (compare && !image.recipes.some(row => row.recipe_id === compare.recipe_id)) {
      bar.append(writeButton('关联对照配方', {action:'link', image:imageRef(image), recipe:ref(compare)}));
    }
    detail.append(preview(image, image.caption || '画风例图', 640),
      meta([image.caption, status[image.last_status], image.storage === 'external' ? '外部引用' : '库内托管',
        image.created_at].filter(Boolean).join(' · ')), bar);
    detail.append(visualNeighbors(image));
    RecipeDraft.works(detail, {resource:imageRef(image)});
    if (!image.recipes.length) {
      detail.append(meta('尚未关联配方。可先把配方设为对照，再将它关联到本图。'));
      return;
    }
    const choose = actions();
    for (const row of image.recipes) {
      const b = button(row.title + ' · ' + short(row.version), () => select({image:imageRef(image), recipe:ref(row)}));
      b.setAttribute('aria-pressed', String(same(recipe, row)));
      choose.append(b);
    }
    detail.append(el('strong', '', image.recipes.length > 1 ? '选择这张图使用的配方' : '关联配方'), choose);
    if (recipe) choose.append(writeButton('解除此关联', {action:'unlink', image:imageRef(image), recipe:ref(recipe)},
      '解除此例图与所选配方的关联？'));
  }

  function relatedRow(row, member) {
    const block = el('div', 'recipe-row'), bar = actions();
    const match = same(recipe, row);
    const label = member && row.main ? '主配方' : relations[row.relation] || '族内成员';
    const b = button(row.title, () => select({recipe:ref(row), family_id:member ? family.family_id : undefined}));
    b.setAttribute('aria-pressed', String(match));
    bar.append(b, meta(label + (row.derived && row.relation !== 'derived' ? ' · 派生' : '')));
    if (!match) bar.append(button('对比', () => pin(row)));
    if (!member && editable(recipe)) {
      bar.append(writeButton('排除建议', {action:'exclude', recipe:ref(recipe), target:ref(row)}));
    }
    block.append(bar);
    const diff = RecipeVariants.diffText(row.diff);
    if (diff) block.append(meta(diff));
    return block;
  }

  async function pin(row) {
    reading?.abort();
    const request = reading = new AbortController();
    try {
      const other = await fetchItem('recipe', ref(row), request);
      if (request.signal.aborted) return;
      compare = other;
      renderContext();
      renderDetail();
    } catch (error) {
      if (!request.signal.aborted) toast(errText(error), 'err');
    }
  }

  function sources(item) {
    const group = el('details', 'recipe-section');
    group.append(el('summary', '', '例图 ' + item.images.length + ' · 来源 ' + item.sources.length));
    group.ontoggle = () => {
      if (!group.open || group.children.length > 1) return;
      const examples = el('div', 'recipe-examples');
      for (const pic of item.images) {
        const linked = {...ref(item), version:pic.recipe_version};
        const b = promptAction('', () => select({image:imageRef(pic), recipe:linked}), 'recipe-card');
        b.append(preview(pic, '查看例图', 320), meta('版本 ' + short(pic.recipe_version)));
        examples.append(b);
      }
      group.append(examples);
      for (const source of item.sources) {
        const box = el('div', 'recipe-row');
        const type = {asset:'资源库', manual:'手工配方', style:'工作流预设', 'intake-style':'画风档案'}[source.type];
        box.append(button(source.title + ' · ' + short(source.recipe_version), () =>
          select({recipe:{...ref(item), version:source.recipe_version}})));
        const info = [type, source.library_name, source.file, source.workflow, source.source, source.author,
          source.aliases, source.alias, source.note].flat().filter(value => typeof value === 'string' && value);
        box.append(meta([...new Set(info)].join(' · ')));
        if (source.thumb_url) box.append(preview(null, source.title, 320, source.thumb_url));
        group.append(box);
      }
    };
    return group;
  }

  function renderRecipe() {
    const item = recipe;
    const other = same(item, compare) ? null : compare;
    const heading = el('h2', '', item.title);
    heading.setAttribute('data-style-words', (item.snapshot?.style_words || '').slice(0,1600));
    const versions = el('select');
    versions.setAttribute('aria-label', '配方版本');
    for (const row of item.versions) {
      const label = [row.version === item.current_version ? '当前' : '历史', row.title, row.created_at, short(row.version)];
      versions.add(new Option(label.join(' · '), row.version, false, same(row, item)));
    }
    versions.onchange = () => select({recipe:{...ref(item), version:versions.value}});
    detail.append(heading, versions);
    if (item.candidate) detail.append(el('p', 'recipe-warn', '配方信息待确认，请核对模型版本、画风词和阶段。'));
    if (!editable(item)) detail.append(meta('正在查看历史版本，整理操作请切到当前版本。'));
    if (!image) {
      const pic = item.images.find(row => row.recipe_version === item.version);
      const legacy = item.sources.find(row => row.recipe_version === item.version)?.thumb_url;
      if (pic || legacy) detail.append(preview(pic, item.title, 640, legacy));
      detail.append(pic ? visualNeighbors(pic) : meta('此版本没有已索引例图，关联图片后可查找相似图。'));
    }
    const bar = actions();
    if (editable(item)) bar.append(favorite('recipe', item));
    if (editable(item) && previewAvailable())bar.append(button('补图与预览管理',()=>previewJobs([item])));
    if (!family && item.family_id) bar.append(button('查看画风族', () => switchView('family')));
    if (!same(compare, item)) bar.append(button('设为对照', () => pin(item)));
    detail.append(bar);
    RecipeDraft.mount(detail, item, {image, compare:other, onApplied:async () => {
      if (!editable(item)) return;
      try { await save({action:'use', recipe:ref(item)}); }
      finally { stylesLoaded = false; }
    }});
    if (!image) RecipeDraft.works(detail, {recipe:ref(item)});
    if (item.uses) detail.append(meta('使用 ' + item.uses + ' 次 · 最近 ' + item.last_used + ' UTC'));
    if (other) detail.append(meta('当前对照 · ' + other.title + ' · ' + short(other.version)));
    RecipeVariants.mount(detail, item, {compare:other, save});
    detail.append(sources(item));
    if (editable(item)) {
      const edit = actions();
      if (!item.main) edit.append(writeButton('设为主配方', {action:'main', recipe:ref(item)}));
      edit.append(writeButton('拆为独立族', {action:'split', recipe:ref(item)}, '从当前画风族拆出此配方？'));
      if (editable(other) && other.family_id !== item.family_id) {
        edit.append(writeButton('并入对照所在族', {action:'merge', recipe:ref(item), target:ref(other)},
          '将当前整个画风族并入「' + other.title + '」所在的族？'));
      }
      detail.append(edit);
    }
    if (item.related.length) {
      const list = el('details', 'recipe-section');
      list.append(el('summary', '', '相关配方与差异 · ' + item.related.length));
      list.ontoggle = () => {
        if (list.open && list.children.length === 1) list.append(...item.related.map(row => relatedRow(row, false)));
      };
      detail.append(list);
    }
  }

  function renderDetail() {
    detail.replaceChildren(button('返回列表', closeDetail));
    if (image) renderImage();
    if (family) {
      const bar = actions();
      bar.append(el('strong', '', '画风族 · ' + family.recipe_count + ' 个配方 · ' + family.image_count + ' 张例图'),
        favorite('family', family));
      const members = el('details', 'recipe-section');
      members.open = family.recipes.length <= 4;
      const current = family;
      members.append(el('summary', '', '主配方与变种差异'));
      members.ontoggle = () => {
        if (members.open && members.children.length === 1 && current === family) {
          members.append(...current.recipes.map(row => relatedRow(row, true)));
        }
      };
      detail.append(bar, members);
    }
    if (recipe) renderRecipe();
  }

  return {init, leave, reload, refreshInventory, openImage};
})();
