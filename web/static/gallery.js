let galleryVersion=0, gallerySearch;
async function loadGallery(reset=false, options){
  if(window.MediaShelf?.load){
    const handled=await window.MediaShelf.load(reset, undefined, false, options);
    if(handled!==false)return;
  }
  return loadGalleryLegacy(reset);
}

// Legacy output-only renderer. It remains the no-plugin / old-host fallback.
async function loadGalleryLegacy(reset=false){
  if(!reset&&$('#more').disabled)return;
  // Consume a video deep link once. Refresh/search must resume normal pagination.
  const jump=reset && galleryVersion===0 && window.BridgeAnnotations?.target?.();
  const video=jump?.type==='gallery' ? jump.parts : null;
  const version=++galleryVersion;$('#more').disabled=true;
  if(video) $('#more').hidden=true;
  const query=video ? new URLSearchParams({file:video[1],kind:'video',limit:2}) : new URLSearchParams({limit:24,offset:reset?0:state.galOffset,q:$('#galQuery').value.trim(),kind:$('#galKind').value,fav:$('#onlyFavorites').ariaPressed==='true'?'1':'0'});
  try{
    const d=await api('/api/images?'+query);
    if(version!==galleryVersion)return;
    const host=$('#gal');if(reset)host.replaceChildren();
    if(video){
      const [scope,relative]=video, item=d.items[0];
      if(!scope || d.scope!==scope || (item && item.scope!==scope))
        throw new Error('输出目录已切换或标识不匹配，请切回原输出目录后重新定位。');
      if(!relative || d.items.length!==1 || item.kind!=='video' || item.relative!==relative)
        throw new Error('标记的视频已移动或不存在，请刷新图库查看当前作品。');
    }
    for(const item of d.items){
      const figure=document.createElement('figure');
      const mediaUrl=(typeof safeMediaURL==='function')?safeMediaURL(item.url):item.url;
      if(!mediaUrl) continue;
      const media=document.createElement(item.kind==='video'?'video':'img');media.src=mediaUrl;
      if(media.tagName==='IMG'){
        media.alt=item.name;media.loading='lazy';media.tabIndex=0;
        media.onclick=()=>openViewer(mediaUrl,item.name);media.onkeydown=e=>{if(e.key==='Enter')media.click();};
      }else{media.controls=true;media.preload='metadata';}
      const bar=document.createElement('figcaption');
      const label=document.createElement('span');label.textContent=item.name;label.title=item.relative;
      const star=document.createElement('button');star.textContent=item.favorite?'★':'☆';star.title='切换收藏';
      star.onclick=async()=>{
        star.disabled=true;
        try{
          const data=await post('/api/images/favorite',{file:item.relative,enabled:!item.favorite});
          item.favorite=data.favorite;star.textContent=data.favorite?'★':'☆';
          if($('#onlyFavorites').ariaPressed==='true')loadGallery(true);
        }finally{star.disabled=false;}
      };
      bar.append(label);
      const notes = window.BridgeAnnotations;
      if(notes && d.scope){
        const tools=document.createElement('div');
        tools.className='gallery-notes';
        notes.mount(tools, {
          type:'gallery', id:notes.key(d.scope,item.relative), title:item.name,
          getText:async()=>{
            if(item.kind!=='image')return item.name;
            const meta=await post('/api/intake/scan',{path:item.path});
            const text=[meta.positive,meta.negative].filter(x=>typeof x==='string'&&x.trim()).join('\n');
            if(!text)throw new Error('这张图片没有可翻译的提示词');
            return text;
          },
          getFavorite:()=>item.favorite,
          onFavorite:async enabled=>{
            const saved=await post('/api/images/favorite',{file:item.relative,enabled,scope:d.scope});
            item.favorite=saved.favorite;
            if($('#onlyFavorites').ariaPressed==='true')loadGallery(true);
            return item.favorite;
          },
          onJump:()=>item.kind==='video'?media.focus():openImagePanel(item.relative)
        });
        figure.append(media,bar,tools);
      }else{bar.append(star);figure.append(media,bar);}
      if(item.kind==='image'){
        const inspect=document.createElement('button');inspect.textContent='详情';inspect.onclick=()=>openImagePanel(item.relative);
        const ref=document.createElement('button');ref.textContent='参考图';ref.onclick=()=>useReference(item.relative);bar.append(inspect,ref);
      }
      host.append(figure);
      if(video && media.getClientRects?.().length){
        media.focus({preventScroll:true});
        figure.scrollIntoView({block:'center'});
      }
    }
    state.galOffset=(reset?0:state.galOffset)+d.items.length;
    if(video){
      $('#galMeta').textContent=`已定位视频：${video[1]} · 刷新图库返回列表`;
      return;
    }
    $('#galMeta').textContent=d.count?`已显示 ${state.galOffset} / ${d.count}`:'没有匹配的作品';
    $('#more').hidden=state.galOffset>=d.count;
  }catch(e){if(version===galleryVersion)$('#galMeta').textContent=e.message;}
  finally{if(version===galleryVersion)$('#more').disabled=false;}
}
if (document.getElementById?.('shelfLightbox') && document.getElementById?.('tab-gal')) {
  $('#galQuery').oninput=()=>{clearTimeout(gallerySearch);gallerySearch=setTimeout(()=>loadGallery(true),220);};
  $('#galKind').onchange=()=>loadGallery(true);
  $('#onlyFavorites').onclick=e=>{e.currentTarget.ariaPressed=String(e.currentTarget.ariaPressed!=='true');loadGallery(true);};
}
function openViewer(url,name){
  return window.StudioImages?.open(url,name);
}

// Reuse the shelf in results, history and same-origin plugin panels. Preserve each panel's
// primary action (pick, inspect, edit) and add separate controls on image hover or focus.
(()=>{
  const panels = new WeakSet();
  let box = document.getElementById?.('shelfLightbox');
  const standalone = !box && window.location?.pathname?.startsWith('/plugin/');
  let opening = 0;
  async function prepare() {
    const {loadShelf} = await import('/static/library-viewer.js');
    box = await loadShelf();
  }
  const source = img => img.dataset.studioOriginal || img.currentSrc || img.src;
  const candidates = (doc, start) => {
    const group = start.closest('.actorGrid,.lookGrid,.lookStrip,.recipe-grid,.job-row,.mon-imgs,.style-grid,.gallery,.grid,.results,.gallery-grid,.grid-list,.job-list,dialog,section,main') || doc;
    const kind = scene(start);
    return Array.from(group.querySelectorAll('img')).filter(img=>eligible(img) && scene(img)===kind);
  };
  function scene(img){
    const explicit = img.closest('[data-viewer-scene]')?.dataset.viewerScene;
    if (explicit) return explicit;
    if (img.closest('.lookTile,.wardrobe,.lookStage')) return 'wardrobe';
    if (img.closest('.recipe-cover,.style-card,.style-grid')) return 'style';
    if (img.closest('.job-row,.mon-imgs,.resimg,.livepreview,.gen-image,.ac-viewer')) return 'task';
    if (img.closest('.materialList,.asset-original')) return 'material';
    if (img.closest('#tab-gen,.lm-cover,.param-slot')) return 'workspace';
    return img.ownerDocument.location.pathname.startsWith('/plugin/intake/') ? 'material' : 'plugin';
  }
  function eligible(img){
    if (!img || img.tagName !== 'IMG' || !source(img) || img.isConnected === false ||
        img.closest('#shelfLightbox,#gal,.masked,.mask-note,[hidden],[inert],[aria-hidden=true],.avatar,.logo,[data-no-preview],[data-masked=true],[data-allowed=false]')) return false;
    const rect = img.getBoundingClientRect();
    if (rect.width<=0 || rect.height<=0 || (Math.max(rect.width,rect.height)<28 && !img.closest('[data-viewer-scene]'))) return false;
    return !img.ownerDocument.defaultView.getComputedStyle(img).filter.includes('blur(');
  }
  function view(items,index=0,trigger=document.activeElement){
    if (standalone && !window.MediaShelf) {
      const ticket = ++opening;
      return prepare().then(()=>ticket===opening && trigger?.isConnected!==false && view(items,index,trigger));
    }
    if (!box || !items?.[index] || !window.ShelfViewer || !window.MediaShelf) return false;
    const rows = items.map(window.ShelfViewer.adapt);
    if (!rows[index]) return false;
    return window.MediaShelf.open(rows[index],rows.filter(Boolean),trigger);
  }
  function description(img){
    const title = img.dataset.name || img.alt || img.closest('button')?.title;
    const limited = img.closest('[data-no-compare]') || source(img).includes('/api/civitai_hub/preview?');
    return {title,scene:scene(img),src:source(img),thumb:img.currentSrc || img.src,
      capabilities:limited ? {compare:false,plugins:false} : undefined};
  }
  function fromImage(img, trigger){
    if (!eligible(img)) return false;
    trigger ||= img.closest('button,a,[tabindex]') || img;
    const data = description(img);
    if (img.dataset.workRef) {
      let selected, refs;
      try {
        selected = JSON.parse(img.dataset.workRef);
        refs = img.dataset.workRefs ? JSON.parse(img.dataset.workRefs) : [selected];
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        window.toast?.('预览引用已损坏，请刷新后再试');
        return false;
      }
      if (!selected?.work_id || !Array.isArray(refs)) return false;
      const index = refs.findIndex(ref=>ref?.work_id===selected.work_id && ref.sha256===selected.sha256 && ref.role===selected.role);
      if (index<0) return false;
      return view(refs.map(workRef=>({title:data.title,scene:data.scene,workRef})),index,trigger);
    }
    const album = img.studioAlbum;
    if (album?.items.length>1) {
      return view(album.items.map(row=>({...row,title:data.title,scene:data.scene})),album.index,trigger);
    }
    const group = candidates(img.ownerDocument,img).filter(other=>!other.dataset.workRef);
    return view(group.map(description),group.indexOf(img),trigger);
  }
  function item(url,name,index=0){
    const label = String(name || '图片 '+(index+1)).slice(0,150);
    return {external:true,previewOnly:true,kind:'image',source:'preview',name:label,relative:label,url};
  }
  function openLegacy(url,name){
    const src = safeMediaURL(url);
    if (!src) return;
    const stage = document.getElementById('shelfLightboxStage');
    const image = document.createElement('img');
    image.className = 'ms-original';
    image.alt = name || '图片';
    image.src = src;
    stage.replaceChildren(image);
    document.getElementById('shelfDetailName').textContent = image.alt;
    document.getElementById('shelfClose').onclick = () => box.close();
    box.classList.add('ms-legacy');
    box.onclose = () => {
      if (box.open) return;
      stage.replaceChildren();
      box.classList.remove('ms-legacy');
    };
    box.showModal();
  }
  function open(url,name,all){
    if (standalone && !window.MediaShelf) return view([{url,name,scene:'preview'}]);
    if (!box || box.open || !url) return;
    if (!window.MediaShelf) return openLegacy(url,name);
    if (window.ShelfViewer) {
      const rows=all?.length ? [...all] : [];
      let index=rows.findIndex(row=>row.url===url || row.src===url);
      if(index<0) index=rows.push({url,name,scene:'preview'})-1;
      return view(rows,index);
    }
    const rows = all?.length ? all : [item(url,name)];
    const current = rows.find(row=>row.url===url) || item(url,name);
    return window.MediaShelf.open(current,rows);
  }
  function install(doc){
    if((!box && !standalone) || !doc?.body || !doc.defaultView || !doc.addEventListener || panels.has(doc))return;
    panels.add(doc);
    let target, first;
    const bar=doc.createElement('div');
    bar.className='studio-image-tools';bar.hidden=true;
    const make=(label,action)=>{
      const button=doc.createElement('button');
      button.type='button';button.textContent=button.title=label;
      button.onclick=e=>{e.stopPropagation();e.preventDefault();if(eligible(target))action(target);};
      bar.append(button);return button;
    };
    function hide(){bar.hidden=true;target=null;}
    function inspect(img){
      if (window.ShelfViewer || standalone) { hide(); return fromImage(img); }
      const rows=candidates(doc,img).map((other,i)=>item(source(other),other.dataset.name||other.alt,i));
      const url=source(img);hide();open(url,img.alt,rows);
    }
    make('查看图片',inspect);
    const comparable = img => eligible(img) && description(img).capabilities?.compare !== false;
    const pair=make('对比',async img=>{
      if (!comparable(img)) return;
      if(!first || !comparable(first) || first===img){
        first=first===img?null:img; update();return;
      }
      const previous=first;
      first=null;hide();
      if (standalone && !window.MediaShelf) await prepare();
      if (!comparable(previous) || !comparable(img)) return;
      const rows=[previous,img].map((n,i)=>window.ShelfViewer ? window.ShelfViewer.adapt(description(n),i) : item(safeMediaURL(source(n)),n.alt,i));
      if (rows.every(row=>row?.url)) window.MediaShelf.compareImages(rows);
    });
    function update(){
      pair.hidden = !comparable(target) || (!standalone && !window.MediaShelf?.compareImages);
      pair.textContent=!first?'对比':first===target?'取消':'对比 B';
      pair.title=first?'已选 A 图，选择另一张进行对比':'选为对比 A 图';
      pair.setAttribute('aria-pressed',String(first===target));
    }
    function reveal(img){
      if (!eligible(img) || box?.open) return;
      if(first && !eligible(first))first=null;
      target=img;
      const parent=img.closest('dialog[open]')||doc.body;
      if(bar.parentNode!==parent)parent.append(bar);
      update();bar.hidden=false;
      const rect=img.getBoundingClientRect(),bounds=doc.documentElement;
      bar.style.left=Math.max(4,Math.min(bounds.clientWidth-bar.offsetWidth-5,rect.right-bar.offsetWidth-5))+'px';
      bar.style.top=Math.max(4,Math.min(bounds.clientHeight-bar.offsetHeight-5,rect.top+5))+'px';
    }
    doc.addEventListener('click',e=>{
      const img=e.target;
      if(e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !eligible(img))return;
      if(img.closest('.actorPortrait'))return;
      const library=img.closest('.lookTile,.lookStage,.recipe-cover,.style-card,.asset-original,.prompt-static,[data-viewer-click]');
      if(!library && (img.onclick || img.closest('button,a,input,label,[role=button],[draggable=true]')))return;
      e.preventDefault();e.stopPropagation();inspect(img);
    },true);
    doc.addEventListener('pointerover',e=>{
      if(bar.contains(e.target))return;
      if(eligible(e.target))reveal(e.target);else hide();
    },true);
    doc.addEventListener('focusin',e=>{
      if(bar.contains(e.target))return;
      const img=e.target.matches?.('img')?e.target:e.target.querySelector?.('img');
      if(eligible(img))reveal(img);else hide();
    });
    doc.addEventListener('keydown',e=>{
      if(e.key==='Escape'){first=null;hide();}
      if(e.key==='Enter'&&e.altKey&&eligible(target)){e.preventDefault();inspect(target);}
    });
    doc.addEventListener('scroll',hide,true);
    doc.defaultView.addEventListener('resize',hide);
    doc.defaultView.addEventListener('pagehide',()=>{
      first=null;hide();
      window.MediaShelf?.closeForDocument?.(doc);
    });
    doc.addEventListener('pointerdown',e=>{if(!bar.contains(e.target)) hide();},true);
  }
  window.StudioImages={install,open,view,fromImage};
  install(document);
})();

// Both shelf layouts have uniform rows. Spacers preserve the full scroll range
// even when the grid itself is the scroller.
(function (win) {
  'use strict';
  function ShelfGrid({grid, scroller, create, dispose, nearEnd, nearStart}) {
    const mounted = new Map();
    const positions = new WeakMap();
    const previews = pagePreviews();
    let items = [], columns = 1, pitch = 0, gap = 0, top = 0, frame, restore;
    let atStart = false, atEnd = false, suspended = false;
    function mount(index) {
      const position = {index, visible:true, previews};
      const card = create(items[index], index, position);
      positions.set(card, position);
      mounted.set(index, card);
      return card;
    }
    function spacer() {
      const space = document.createElement('div');
      space.setAttribute('aria-hidden','true');
      space.style.gridColumn = '1 / -1';
      return space;
    }
    const before = spacer(), after = spacer();
    function remove(index) {
      const card = mounted.get(index);
      dispose(card, items[index]);
      card.remove();
      mounted.delete(index);
    }
    function unmount() {
      if (frame != null) win.cancelAnimationFrame(frame);
      frame = null;
      for (const index of mounted.keys()) remove(index);
      grid.replaceChildren();
      previews.clear();
    }
    function clear() {
      unmount();
      items = []; top = pitch = scroller.scrollTop = 0;
      restore = null; atStart = atEnd = false;
    }
    function measure() {
      const style = win.getComputedStyle(grid);
      columns = style.gridTemplateColumns.trim().split(/\s+/).length;
      gap = parseFloat(style.rowGap) || 0;
      if (!mounted.size) {
        grid.append(mount(0));
      }
      // Computed height excludes transforms from density animations.
      const card = mounted.values().next().value;
      pitch = (parseFloat(win.getComputedStyle(card).height) || card.offsetHeight) + gap;
    }
    function render(position) {
      if (suspended || !items.length || !scroller.clientHeight) return;
      if (!pitch) measure();
      if (!pitch) return;
      if (restore) {
        position = (Math.floor(restore.index / columns) + restore.fraction) * pitch;
        restore = null;
      }
      const height = scroller.clientHeight;
      const rows = Math.ceil(items.length / columns);
      const y = Math.min(position, Math.max(0, rows * pitch - height));
      const start = Math.max(0, Math.floor(y / pitch) - 1);
      const end = Math.min(rows, Math.ceil((y + height) / pitch) + 1);
      const first = start * columns, last = Math.min(items.length, end * columns);
      for (const index of mounted.keys()) {
        if (index < first || index >= last) remove(index);
      }
      if (start) {
        before.style.height = start * pitch - gap + 'px';
        if (!before.parentNode) grid.prepend(before);
      } else before.remove();
      if (end < rows) {
        after.style.height = (rows - end) * pitch - gap + 'px';
        if (!after.parentNode) grid.append(after);
      } else after.remove();
      let next = end < rows ? after : null;
      for (let i = last - 1; i >= first; i--) {
        if (!mounted.has(i)) grid.insertBefore(mount(i), next);
        next = mounted.get(i);
        const position = positions.get(next);
        const rowTop = Math.floor(i / columns) * pitch;
        position.index = i;
        position.visible = rowTop < y + height && rowTop + pitch - gap > y;
      }
      if (scroller.scrollTop !== position) scroller.scrollTop = position;
      top = scroller.scrollTop;
      // Publish the cursor before requesting the next page.
      const page = items, length = items.length;
      const enteredStart = start <= 1 && !atStart && nearStart;
      const enteredEnd = end >= rows - 1 && !atEnd && nearEnd;
      atStart = start <= 1;
      atEnd = end >= rows - 1;
      if (enteredStart || enteredEnd) win.requestAnimationFrame(() => {
        if (suspended || items !== page || items.length !== length || !scroller.clientHeight) return;
        if (enteredStart && atStart) nearStart();
        if (enteredEnd && atEnd) nearEnd();
      });
    }
    function anchor() {
      if (!pitch) return restore;
      const position = !suspended && scroller.clientHeight ? scroller.scrollTop : top;
      const row = position / pitch;
      return {index:Math.floor(row) * columns, fraction:row % 1, columns};
    }
    function reflow() {
      if (suspended || !items.length || !scroller.clientHeight) return;
      restore ||= anchor();
      measure();
      render(top);
    }
    scroller.addEventListener?.('scroll', () => {
      if (suspended || !scroller.clientHeight || !items.length) return;
      top = scroller.scrollTop;
      if (frame != null) return;
      frame = win.requestAnimationFrame(() => { frame = null; render(top); });
    }, {passive:true});
    if (win.ResizeObserver) new win.ResizeObserver(reflow).observe(scroller);
    function append(page) {
      const first = items.length;
      for (const item of page) items.push(item);
      atEnd = false;
      if (suspended) return;
      if (win.getComputedStyle) render(first && scroller.clientHeight ? scroller.scrollTop : top);
      else for (let i = first; i < items.length; i++) grid.append(mount(i));
    }
    function reconcile(page, position, reindex) {
      // A streaming first page may reorder a small number of already-mounted
      // cards. Retain their actual nodes, in-flight requests and object URLs.
      const indices = new Map(page.map((item, i) => [item, i]));
      const keep = [];
      for (const [i, card] of mounted) {
        const next = indices.get(items[i]);
        if (next === undefined) remove(i);
        else keep.push([next, card, items[i]]);
      }
      if (!page.length) return clear();
      mounted.clear();
      keep.sort((a, b) => a[0] - b[0]);
      let next = after.parentNode ? after : null;
      for (let i = keep.length - 1; i >= 0; i--) {
        const [index, card, item] = keep[i];
        mounted.set(index, card);
        reindex(item, index);
        if (card.nextSibling !== next) grid.insertBefore(card, next);
        next = card;
      }
      items = page.slice();
      restore = position;
      atEnd = atStart = false;
      render(scroller.scrollTop);
    }
    return {
      clear, append, reflow, reconcile,
      suspend() {
        if (suspended) return;
        restore = anchor();
        suspended = true;
        unmount();
        pitch = 0;
      },
      resume() {
        if (!suspended) return;
        suspended = false;
        if (win.getComputedStyle) render(top);
        else for (let i = 0; i < items.length; i++) grid.append(mount(i));
      },
      set(page, position = 0) {
        clear();
        if (typeof position === 'number') top = position;
        else restore = position;
        append(page);
      },
      anchor,
      get top() { return top; },
      get columns() { return columns; },
      reveal(index) {
        if (!mounted.has(index)) render(Math.floor(index / columns) * pitch);
      }
    };
  }

  // Only compressed, versioned grid previews survive a scroll. An object URL
  // belongs to exactly one mounted image and is never retained by this cache.
  function pagePreviews() {
    const entries = new Map();
    const budget = 8 * 1024 * 1024;
    let bytes = 0, timer;
    function drop(url) {
      const entry = entries.get(url);
      if (!entry) return;
      bytes -= entry.blob.size;
      entries.delete(url);
    }
    function prune() {
      clearTimeout(timer);
      const now = Date.now();
      for (const [url, entry] of entries) {
        if (bytes <= budget && entries.size <= 96 && entry.expires > now) {
          timer = setTimeout(prune, entry.expires - now);
          return;
        }
        drop(url);
      }
    }
    return {
      get(url) {
        const entry = entries.get(url);
        if (entry?.expires > Date.now()) return entry.blob;
        drop(url);
      },
      put(url, blob) {
        drop(url);
        if (!blob?.size || blob.size > budget) return;
        entries.set(url, {blob, expires:Date.now() + 60000});
        bytes += blob.size;
        prune();
      },
      clear() {
        clearTimeout(timer);
        entries.clear();
        bytes = 0;
      }
    };
  }

  const pending = new WeakMap();
  const jobs = new Map();
  const queued = new Set();
  let fetching = 0, scheduled = false;
  function priority(request) {
    if (request.immediate) return 0;
    if (request.queue.strip) return 1;
    return request.queue.position?.visible === false ? 3 : 2;
  }
  function order(a, b) {
    return priority(a) - priority(b) ||
      (a.queue.position?.index ?? a.queue.index) - (b.queue.position?.index ?? b.queue.index);
  }
  function deliver(request, blob) {
    if (request.controller.signal.aborted || request.full) return;
    const {img, url, queue} = request;
    try {
      if (queue?.ref) queue.position?.previews?.put(url, blob);
      if (blob) img.src = request.src = URL.createObjectURL(blob);
      else img.onerror?.();
    } finally { request.finish(); }
  }
  function finishJob(job, blob) {
    if (jobs.get(job.url) === job) jobs.delete(job.url);
    queued.delete(job);
    for (const request of job.consumers) {
      request.job = null;
      deliver(request, blob);
    }
  }
  function retryVisible(job) {
    if (job.retried || ![...job.consumers].some(request => priority(request) < 3)) return false;
    // Keep the shared subscription, but release the disk slot while backing off.
    job.retried = true;
    job.retryTimer = setTimeout(() => {
      queued.add(job);
      schedule();
    }, 180);
    return true;
  }
  async function fetchGroup(group, cached) {
    const controller = new AbortController();
    const {signal} = controller;
    for (const job of group) {
      queued.delete(job);
      job.batch = {group, controller};
    }
    fetching++;
    let blobs = [], transient = false;
    try {
      if (cached) {
        const items = group.map(job => job.first.queue.ref);
        const result = await api('/api/gallery/thumb-check', {
          method:'POST', body:JSON.stringify({items}), signal, redirect:'error'
        });
        blobs = cached.map((blob, i) => result.readable[i] === true ? blob : null);
      } else blobs = [await imageBlob(group[0].url, signal)];
    } catch (error) {
      transient = !signal.aborted && !cached && (error.name === 'TypeError' || error.transient);
      // A failed authorization check must never fall back to the cached image.
      if (!signal.aborted && error.status === 404 && cached) {
        for (const job of group) {
          job.first.queue.position.previews.put(job.url, null);
          if (job.consumers.size) queued.add(job);
        }
      }
    } finally {
      fetching--;
      group.forEach((job, i) => {
        job.batch = null;
        if (queued.has(job) || (transient && retryVisible(job))) return;
        finishJob(job, blobs[i]);
      });
      schedule();
    }
  }
  function schedule() {
    if (scheduled || !queued.size) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      const ready = [...queued];
      for (const job of ready) job.first = [...job.consumers].sort(order)[0];
      ready.sort((a, b) => order(a.first, b.first));
      for (const job of ready) {
        if (!queued.has(job)) continue;
        if (job.retried && priority(job.first) === 3) {
          finishJob(job, null);
          continue;
        }
        const queue = job.first.queue;
        if (fetching >= queue.slots) break;
        const cache = queue.ref ? queue.position?.previews : null;
        const blob = cache?.get(job.url);
        if (!blob) {
          void fetchGroup([job]);
          continue;
        }
        const group = [job], cached = [blob];
        for (const other of ready) {
          if (group.length >= 8) break;
          if (other === job || !queued.has(other) || !other.first.queue.ref ||
              other.first.queue.position?.previews !== cache || priority(other.first) !== priority(job.first)) continue;
          const hit = cache.get(other.url);
          if (hit) { group.push(other); cached.push(hit); }
        }
        void fetchGroup(group, cached);
      }
    }, 0);
  }
  win.addEventListener?.('shelf:ready', schedule);
  function detach(request) {
    clearTimeout(request.timer);
    const {job} = request;
    if (!job) return;
    request.job = null;
    job.consumers.delete(request);
    if (job.consumers.size) return;
    clearTimeout(job.retryTimer);
    jobs.delete(job.url);
    queued.delete(job);
    if (job.batch?.group.every(item => !item.consumers.size)) job.batch.controller.abort();
  }
  let reading = 0;
  ShelfGrid.reading = () => reading > 0;
  function beginPreview(signal) {
    reading++;
    let complete = false;
    function done() {
      if (complete) return;
      complete = true;
      signal.removeEventListener('abort', done);
      if (!--reading) win.dispatchEvent(new CustomEvent('shelf:ready', {}));
    }
    signal.addEventListener('abort', done);
    return done;
  }
  ShelfGrid.release = img => {
    const request = pending.get(img);
    if (request) {
      detach(request);
      request.controller.abort();
      if (request.src) URL.revokeObjectURL(request.src);
      pending.delete(img);
    }
    img.onload = img.onerror = null;
    img.removeAttribute('src');
  };
  async function imageBlob(url, signal) {
    const response = await win.fetch(url, {signal, mode:'same-origin', redirect:'error'});
    if (!response.ok) {
      const error = Error('图片不可用');
      error.transient = response.status === 408 || response.status >= 500;
      if (response.status === 400) {
        const body = await response.json().catch(() => null);
        error.transient = ['io_error', 'storage_error'].includes(body?.error?.code);
      }
      throw error;
    }
    const blob = await response.blob();
    if (blob.size === 0) throw Object.assign(Error('图片为空'), {transient:true});
    return blob;
  }
  ShelfGrid.image = (img, url, immediate = false, queue = null) => {
    if (pending.has(img)) ShelfGrid.release(img);
    if (!win.fetch || /^(blob|data):/i.test(url)) { img.src = url; return; }
    const controller = new AbortController();
    const request = {img, url, immediate, queue, controller, finish:beginPreview(controller.signal)};
    pending.set(img, request);
    request.timer = setTimeout(() => {
      if (!queue) return imageBlob(url, controller.signal).then(
        blob => deliver(request, blob), () => deliver(request, null));
      let job = jobs.get(url);
      if (!job) {
        job = {url, consumers:new Set()};
        jobs.set(url, job);
        queued.add(job);
      }
      request.job = job;
      job.consumers.add(request);
      schedule();
    }, immediate || queue?.first ? 0 : 45);
  };
  // Keep a usable preview on screen if a referenced original has gone offline.
  ShelfGrid.original = async (img, url) => {
    const request = pending.get(img);
    if (!request) { img.src = url; return true; }
    const {signal} = request.controller;
    const finish = beginPreview(signal);
    const blob = await imageBlob(url, signal).finally(finish);
    if (signal.aborted) return false;
    const src = URL.createObjectURL(blob);
    try {
      const photo = new Image();
      photo.src = src;
      await photo.decode();
      if (signal.aborted) return false;
      request.full = true;
      detach(request);
      request.finish();
      if (request.src) URL.revokeObjectURL(request.src);
      img.src = request.src = src;
      return true;
    } finally {
      if (request.src !== src) URL.revokeObjectURL(src);
    }
  };
  win.ShelfGrid = ShelfGrid;
})(window);
