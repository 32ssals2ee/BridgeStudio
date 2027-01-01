// Source adapters and optional modules for the media shelf. Layout never grants access to a source.
(function (win, doc) {
  'use strict';
  const el = id => doc.getElementById(id);
  const local = () => win.agentBridgePanels?.localAdmin?.() ?? win.StudioImages?.localAdmin === true;
  const assets = '/api/intake/assets';
  const text = value => typeof value === 'string' ? value : '';
  const list = value => Array.isArray(value) ? value : [];
  const sameWork = (a,b) => a?.work_id === b.work_id && a.role === b.role && a.sha256 === b.sha256;

  function fromRecord(record = {}) {
    if (!record) return {};
    const model = text(record.model) || text(record.model?.unet);
    const chain = list(record.model_chain);
    const models = chain.length ? chain.map((name,i) => ({stage:'阶段 ' + (i+1), name})) : model ? [{name:model}] : [];
    const groups = list(record.groups).flatMap(group => list(group.loras).map(row => ({
      ...row, stage:row.stage || group.stage, active:group.active === false ? false : row.active
    })));
    return {models, loras:groups.length ? groups : list(record.loras), words:text(record.style_words),
      name:text(record.style_name), stages:record.bridge_style};
  }

  async function snapshot(workRef, workId, full, signal) {
    const path = workRef ? '/api/creative_studio/previews' : '/api/studio/works';
    const target = workRef ? {workRef} : {work_id:workId};
    const data = await win.BridgeSDK.api(path, {method:'POST', signal,
      body:JSON.stringify({action:'metadata', ...target, full})});
    if (workRef ? !sameWork(data.workRef,workRef) : data.work_id !== workId) throw Error('作品版本不一致，请刷新后再试');
    return data;
  }

  function assetReader(ref) {
    return async (full,signal) => {
      const data = await win.BridgeSDK.api(assets+'?'+new URLSearchParams(ref), {signal});
      if (Object.entries(ref).some(([key,value]) => String(data[key]) !== String(value))) {
        throw Error('例图版本已变更，请刷新后再试');
      }
      if (full) return data;
      // Only use the extraction saved with this exact picture. Text cards and edited recipes are not history.
      const record = data.prompt || data.style;
      const captured = data.kind === 'image' && record && !record.example_image &&
        (record.bridge_style || ['comfyui','novelai','a1111','swarmui'].includes(record.source));
      return {style:captured ? fromRecord(record) : {}};
    };
  }

  function assetRef(url) {
    if (!url.startsWith(assets+'/')) return;
    const {pathname, searchParams:q} = new URL(url, win.location.href);
    if (![assets+'/preview',assets+'/original'].includes(pathname)) return;
    const scope = q.get('scope'), resource_id = q.get('resource_id'), version = q.get('version');
    if (scope && resource_id && version) return {scope,resource_id,version};
    if (scope && q.get('id')) return {scope,id:q.get('id')};
  }

  function adapt(entry, index) {
    if (!entry || entry.masked || entry.allowed === false || entry.capabilities?.allowed === false || entry.capabilities?.masked) return;
    const {workRef,work_id} = entry;
    let url = win.BridgeSDK.safeUrl(entry.src || entry.image || entry.url);
    let preview = win.BridgeSDK.safeUrl(entry.preview);
    const ref = entry.ref || assetRef(url);
    let readMetadata = entry.readMetadata;
    if (workRef) {
      if (!local() || !workRef.work_id || workRef.role !== 'formal_preview' || !workRef.sha256) return;
      const query = new URLSearchParams({work_id:workRef.work_id, role:workRef.role, sha256:workRef.sha256});
      url = '/api/creative_studio/preview-file?'+query;
      readMetadata = (full,signal) => snapshot(workRef,null,full,signal);
    } else if (work_id) {
      if (!local()) return;
      readMetadata ||= (full,signal) => snapshot(null,work_id,full,signal);
    } else if (ref && (local() || win.INTAKE_STANDALONE)) {
      if (!ref.scope || !(ref.id || ref.resource_id && ref.version)) return;
      const query = new URLSearchParams(ref);
      if (!url.startsWith(assets+'/original?')) preview = assets+'/preview?'+query+'&size=640';
      url = assets+'/original?'+query;
      readMetadata = assetReader(ref);
    } else if (ref) {
      // Only the already supplied preview may be shown. Don't promote it to the original.
      if (!url.startsWith(assets+'/preview?')) return;
      preview = '';
    }
    if (!url) return;
    const name = text(entry.title || entry.name).slice(0,180) || '图片 '+(index+1);
    const scene = entry.scene || (work_id ? 'history' : 'material');
    const permissions = entry.capabilities || {};
    const access = local() || !!win.INTAKE_STANDALONE && !!ref;
    const history = access && permissions.sidebar !== false && typeof readMetadata === 'function';
    const style = permissions.style !== false && (history || ['character','wardrobe','style','material','history'].includes(scene));
    const metadata = permissions.metadata !== false && history;
    const actions = typeof entry.actions === 'function' && permissions.actions !== false;
    const thumb = win.BridgeSDK.safeUrl(entry.thumb) || (workRef ? url+'&size=320' : preview || (entry.image && url));
    return {external:true, previewOnly:true, source:'preview', kind:'image', name, relative:name, url, preview, thumb,
      scene, record:!!ref && !work_id && !workRef, readMetadata:history ? readMetadata : null, actions:actions ? entry.actions : null,
      capabilities:{style,metadata,actions,sidebar:permissions.sidebar !== false,toolbar:permissions.toolbar !== false,
        plugins:local() && permissions.plugins !== false && permissions.sidebar !== false,
        thumbnails:permissions.thumbnails !== false, compare:permissions.compare !== false}};
  }

  function renderStyle(host, style, {node,button,highlight,copy}) {
    const missing = '未记录';
    const title = text(style?.name);
    const models = list(style?.models), rows = list(style?.loras);
    host.append(node('strong','ms-style-title',title || '画风名称未记录'));
    const stage = value => text(value) || (typeof value === 'number' ? '阶段 '+value : '阶段未记录');
    host.append(node('h4','','底模'));
    if (!models.length) host.append(node('span','hint',missing));
    for (const model of models) {
      const line = node('div','ms-model-line');
      line.append(node('span','hint',stage(model?.stage)),node('span','',text(model?.name) || missing));
      host.append(line);
    }
    host.append(node('h4','','LoRA'+(rows.length ? ' · '+rows.length : '')));
    if (!rows.length) host.append(node('span','hint',missing));
    for (const row of rows) {
      const line = node('div','ms-style-row');
      const model = row?.strength ?? row?.model_weight ?? row?.weight ?? missing;
      const clip = row?.clipStrength ?? row?.clip_weight ?? missing;
      line.append(node('span','',text(row?.name) || missing),
        node('small','hint',stage(row?.stage)+(row?.active === false ? ' · 已停用' : '')),
        node('span','ms-style-weight','模型 '+model+'   CLIP '+clip));
      host.append(line);
    }
    function words(label,raw) {
      const line = node('div','ms-line');
      line.append(node('h4','',label));
      const pre = node('pre','ms-style-words');
      if (raw) {
        line.append(button('复制原文','复制'+label+'原文',()=>copy(raw)));
        highlight(pre,raw);
        pre.tabIndex=0;
      } else pre.textContent = missing;
      host.append(line,pre);
    }
    words('画风提示词',text(style?.words));
    for (const side of ['moss','k2']) {
      const raw = text(style?.stages?.[side]);
      if (raw) words(side.toUpperCase()+' 画风',raw);
    }
  }

  function filmstrip(session, enabled, {show,node,button}) {
    const strip = el('shelfFilmstrip');
    strip.replaceChildren();
    strip.hidden = !enabled;
    if (!enabled) return;
    const scheduled = [];
    const start = Math.max(0,Math.min(session.index-4,session.items.length-9));
    for (let i=start;i<Math.min(session.items.length,start+9);i++) {
      const item = session.items[i];
      const tile = button('',item.name || '图片 '+(i+1),()=>show(i));
      tile.setAttribute('aria-current',String(i===session.index));
      const thumb = item.kind === 'image' && !item.checkSource && (item.thumb || item.preview);
      if (thumb) {
        const img = node('img');
        img.alt = '';
        img.onerror = () => tile.replaceChildren(String(i+1));
        const graded = thumb.startsWith('/api/gallery/thumb?');
        if (graded && win.ShelfGrid) {
          scheduled.push(img);
          win.ShelfGrid.image(img, thumb+'&size=320', false,
            {index:Math.abs(i-session.index), slots:2, strip:true});
        } else img.src = graded ? thumb+'&size=320' : thumb;
        tile.append(img);
      } else tile.textContent = String(i+1);
      strip.append(tile);
    }
    return () => scheduled.forEach(img => win.ShelfGrid.release(img));
  }

  function mount(session, item, controls) {
    const {node,button,show,close,refresh} = controls;
    const ui = win.StudioUI?.viewer;
    const scene = item.scene || (item.external ? 'preview' : 'gallery');
    const caps = item.capabilities || {};
    const details = !item.previewOnly && caps.details !== false;
    const gallery = !item.external && item.kind==='image' && !item.previewOnly;
    const capabilities = {...caps,plugins:local() && caps.sidebar !== false && caps.plugins !== false && (details || !!item.scene),
      thumbnails:session.items.length>1 && caps.thumbnails !== false};
    const context = {scene,capabilities};
    const plugins = capabilities.plugins ? ui?.modules(context) || [] : [];
    const modules = [];
    if (gallery ? caps.style !== false : caps.style) modules.push({id:'style',title:gallery || item.record ? '图片记录的画风' : '历史画风'});
    if (gallery ? caps.metadata !== false : caps.metadata) modules.push({id:'metadata',title:'完整元数据',collapsed:true});
    if (caps.actions) modules.push({id:'actions',title:'图片操作'});
    if (details) modules.push({id:'details',title:'作品详情'});
    modules.push(...plugins);
    capabilities.sidebar = caps.sidebar !== false && modules.length>0;
    const defaults = {order:modules.map(m=>m.id),hidden:[],collapsed:modules.filter(m=>m.collapsed).map(m=>m.id),
      sidebar:'right',toolbar:true,thumbnails:false,promptStyle:'color',openMode:'fit',wheel:'zoom'};
    const options = {scene,modules,defaults,capabilities};
    const layout = {...defaults,...ui?.resolve(options)};
    const box = el('shelfLightbox'), host = el('shelfModules'), configure = el('shelfCustomize');
    const visible = id => capabilities.sidebar && layout.sidebar!=='hidden' && !layout.hidden.includes(id) &&
      modules.some(m=>m.id===id);
    const enabled = id => visible(id) && !layout.collapsed.includes(id);
    const sidebar = modules.some(module=>visible(module.id));
    box.classList.toggle('ms-preview-only',!sidebar);
    box.classList.toggle('ms-left',layout.sidebar==='left');
    box.classList.toggle('ms-no-tools',caps.toolbar===false || !layout.toolbar);
    box.classList.toggle('ms-plain',layout.promptStyle==='plain');
    box.style.setProperty('--viewer-width',layout.width ? layout.width+'px' : 'clamp(312px,29vw,468px)');
    configure.hidden = !ui;
    configure.onclick = () => ui.customize({...options,trigger:configure});
    const releaseStrip = filmstrip(session,capabilities.thumbnails && layout.thumbnails,controls);
    const unsubscribe = ui?.subscribe(refresh);
    const requests = new Map();
    function stop(id) {
      requests.get(id)?.abort();
      requests.delete(id);
    }
    async function load(id,body) {
      stop(id);
      const request = new AbortController();
      requests.set(id,request);
      const {signal} = request;
      body.replaceChildren();
      try {
        if (id==='actions') return await item.actions(body,{show,close,signal,button,node,copy});
        const plugin = plugins.find(p=>p.id===id);
        if (plugin) {
          const dispose = plugin.mount(body,{...context,signal,index:session.index,title:item.name});
          if (typeof dispose==='function') signal.addEventListener('abort',dispose,{once:true});
          return;
        }
        const full = id==='metadata';
        let data;
        if (item.readMetadata) {
          body.textContent='正在读取…';
          data=await item.readMetadata(full,signal);
        } else if (gallery) {
          data=full ? item.auto : {style:fromRecord(item.auto)};
        }
        if (signal.aborted) return;
        body.replaceChildren();
        if (full) body.append(node('pre','ms-snapshot',data ? JSON.stringify(data,null,2) : '未记录完整元数据'));
        else renderStyle(body,data?.style,controls);
      } catch (error) {
        if (signal.aborted) return;
        body.replaceChildren(node('p','ms-error',error.message || '读取失败'),button('重试','重新读取',()=>load(id,body)));
      }
    }
    function render() {
      for (const id of layout.order) {
        if (!visible(id)) continue;
        const module = modules.find(m=>m.id===id);
        const section = node('details','ms-module');
        section.dataset.module=id;
        const body = node('div','ms-module-body');
        section.append(node('summary','',module.title),body);
        section.open=enabled(id);
        host.append(section);
        let opened=section.open;
        if (id==='details') {
          body.append(el('shelfModelInfo'),el('shelfDetailPanel'));
          if (opened) controls.renderFields(item);
        } else if (opened) void load(id,body);
        section.ontoggle=()=>{
          if (opened===section.open || !section.isConnected) return;
          opened=section.open;
          const collapsed=new Set(layout.collapsed);
          if (opened) collapsed.delete(id); else collapsed.add(id);
          layout.collapsed=[...collapsed];
          if (ui) return ui.update(options,{collapsed:layout.collapsed});
          if (id==='details') {
            if (opened) controls.renderFields(item);
          } else if (opened) void load(id,body);
          else { stop(id); body.replaceChildren(); }
        };
      }
    }
    return {layout,render,needsDetails:enabled('details') || gallery && (enabled('style') || enabled('metadata')),
      dispose(){
        unsubscribe?.();
        for (const id of requests.keys()) stop(id);
        // Retain the original nodes and their handlers for the next gallery item.
        if (details) el('shelfDetailScroll').append(el('shelfModelInfo'),el('shelfDetailPanel'));
        host.replaceChildren();
        configure.onclick=null;
        configure.hidden=true;
        releaseStrip?.();
        el('shelfFilmstrip').replaceChildren();
        el('shelfFilmstrip').hidden=true;
      }};
  }
  win.ShelfViewer={adapt,mount,assetReader,fromRecord};
})(window,document);
