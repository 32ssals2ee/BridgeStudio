function performanceSettings(){
  const cpu = $('#cpuPreference');
  const label = taskElement('label','preference','资源模式');
  const select = document.createElement('select');
  select.id = 'performanceMode';
  select.append(new Option('标准','standard'),new Option('生图优先','priority'));
  label.append(select);
  const note = taskElement('div','hint');
  note.id = 'performanceNote';
  select.setAttribute('aria-describedby',note.id);
  function render(){
    select.value = jobPerformance.snapshot().mode;
    note.textContent = select.value === 'priority'
      ? '保留采样进度，缩小图库索引批次。需要时在创作台点「查看中间预览」。'
      : '创作台自动显示生成中的预览。可在进度条下关闭。';
  }
  select.onchange = () => {
    jobPerformance.select(select.value);
    try { localStorage.setItem(jobPerformance.key,select.value); }
    catch { toast('当前页面已切换，资源模式未保存'); }
  };
  window.addEventListener('mimi:performance',render);
  render();
  cpu.before(label,note);
  const background = taskButton('进入纯后台','',()=>{
    hint.textContent = '请在桌面端关闭主窗口时选「释放界面，进入纯后台」。已记住其他操作时，先从托盘右键菜单的「关闭主窗口时」恢复询问。';
  });
  background.id = 'studioBackground';
  const hint = taskElement('div','hint',window.bridgeNativeComfy === true
    ? '支持此操作的桌面端会保存草稿、核对任务并释放窗口，仅本次生效。可从托盘重新打开。'
    : '纯后台仅支持桌面主窗口。请在桌面端操作，之后可从托盘重新打开。');
  hint.id = 'backgroundNote';
  hint.setAttribute('role','status');
  background.setAttribute('aria-describedby',hint.id);
  const row = taskElement('div','preference','桌面窗口');
  row.append(background);
  cpu.before(row,hint);
  $('#cpuNotice').textContent = '仅影响桌面界面，下次打开桌面窗口时生效';
  // WorkbenchGrid replaces the toolbar chips on hide, restore and workflow changes.
  const syncLayout = () => {
    jobPerformance.update();
    syncMonitorVisibility();
    if(!showMonitorImages()) $('#monitor .mon-imgs')?.replaceChildren();
  };
  const layoutObserver = new MutationObserver(syncLayout);
  layoutObserver.observe($('#composerTools'),{childList:true,subtree:true});
  layoutObserver.observe($('#composerGrid'),{attributes:true,attributeFilter:['data-wb-focus']});
  syncLayout();
  $('#panelHost').addEventListener('load',event=>{
    if(event.target.matches('iframe.panel-frame')) jobPerformance.notifyPanel(event.target);
  },true);
}

(() => {
  const root = document.documentElement;
  const control = (id, key, initial) => {
    const input = document.getElementById(id);
    const stored = 'bridge.interface.'+key;
    function apply(on) {
      input.checked = on;
      root.dataset[key] = on?'on':'off';
      window.BridgeTheme?.applyFrame(document.getElementById('panelFrame'));
    }
    let pref;
    try { pref=localStorage.getItem(stored); } catch {}
    apply(pref==null ? initial : pref==='on');
    input.onchange=()=>{
      apply(input.checked);
      try{ localStorage.setItem(stored,root.dataset[key]); } catch{toast('当前页面已切换，偏好未保存');}
    };
    window.addEventListener('storage',e=>{if(e.key===stored)apply(e.newValue==='on');});
  };
  control('expertMode','expert',false);
  const motion = document.getElementById('motionMode');
  const motionKey = 'bridge.interface.motion';
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  function syncMotion(value) {
    motion.value = ['on','off'].includes(value) ? value : 'system';
    const enabled = motion.value === 'system' ? !reduce.matches : motion.value === 'on';
    root.dataset.motion = enabled ? 'on' : 'off';
    motion.options[0].textContent = reduce.matches ? '跟随系统（关闭）' : '跟随系统（开启）';
    window.BridgeTheme?.applyFrame(document.getElementById('panelFrame'));
  }
  let savedMotion;
  try { savedMotion = localStorage.getItem(motionKey); } catch {}
  syncMotion(savedMotion);
  motion.onchange = () => {
    syncMotion(motion.value);
    try { localStorage.setItem(motionKey,motion.value); } catch { toast('本页已切换，无法保存偏好'); }
  };
  reduce.addEventListener('change',()=>syncMotion(motion.value));
  window.addEventListener('storage', e=>{if(e.key===motionKey)syncMotion(e.newValue);});
  if(window.MimiPerformance) performanceSettings();
  if(!['localhost','127.0.0.1','[::1]'].includes(location.hostname)) return;
  const cpuMode=$('#cpuMode');
  const rendering=body=>api('/api/status/renderer',{method:'POST',body:JSON.stringify(body)});
  rendering({}).then(data=>{
    cpuMode.checked=data.cpu;
    $('#cpuPreference').hidden=false;
    cpuMode.onchange=async()=>{
      cpuMode.disabled=true;
      try {
        const result=await rendering({cpu:cpuMode.checked});
        cpuMode.checked=result.cpu;
        $('#cpuNotice').textContent='已保存，下次打开桌面窗口时生效';
      } catch(error) {cpuMode.checked=!cpuMode.checked;toast(error.message);}
      finally{cpuMode.disabled=false;}
    };
  }).catch(()=>{});
  const dialog=$('#machinePanel'), trigger=$('#machineTrigger'), charts=$('#machineCharts');
  const gpuSelect=$('#machineGpuSelect');
  const gpuKey='bridge.health.gpu';
  let pinnedGpu=0;
  try{ pinnedGpu=Math.max(0, parseInt(localStorage.getItem(gpuKey)||'0',10)||0); }catch{}
  const samples = [];
  let paused=false, busy=false, timer;
  if(gpuSelect){
    gpuSelect.value=String(pinnedGpu);
    gpuSelect.onchange=()=>{
      pinnedGpu=Math.max(0, parseInt(gpuSelect.value,10)||0);
      try{ localStorage.setItem(gpuKey,String(pinnedGpu)); }catch{}
      refresh();
    };
  }
  const pct=(a,b)=>a!=null&&b>0?100*a/b:null;
  const amount=(n,scale)=> (n/scale).toFixed(1)+' GB';
  const pair=(item,scale)=>item?.total && item.used!=null ? amount(item.used,scale)+' / '+amount(item.total,scale):'不可用';
  const percent=n=>n==null?'不可用':Math.round(n)+'%';
  function plot(title, key, description, color){
    const end=samples.at(-1), value=end[key];
    const coords=[];
    const span=Math.max(2500,end.time-samples[0].time);
    let prev=null;
    for(const row of samples){
      if(row[key]==null){prev=null;continue;}
      const x=(1-(end.time-row.time)/span)*400, y=64-Math.min(100,Math.max(0,row[key]))*.59;
      coords.push((prev==null?'M':'L')+x.toFixed(2)+' '+y.toFixed(2));prev=row;
    }
    const meter=document.createElement('section');
    meter.className='meter';
    meter.style.setProperty('--ink-line','var(--'+color+')');
    const add=(to,tag,text='')=>{
      const node=document.createElement(tag);node.textContent=text;to.append(node);return node;
    };
    const head=add(meter,'div');
    add(head,'h3',title);add(head,'strong',percent(value));
    const bar=add(meter,'div');bar.className='usage-line';
    add(bar,'i').style.width=Math.min(100,Math.max(0,value||0))+'%';
    const svg=(to,tag,props)=>{
      const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
      for(const [name,value] of Object.entries(props)) node.setAttribute(name,String(value));
      to.append(node);return node;
    };
    const graph=svg(meter,'svg',{viewBox:'0 0 400 68',preserveAspectRatio:'none',role:'img','aria-label':title+' '+percent(value)});
    svg(graph,'path',{class:'ticks',d:'M0 5H400 M0 34H400 M0 64H400'});
    svg(graph,'path',{class:'trace',d:coords.join(' ')});
    if(value!=null) svg(graph,'circle',{cx:398,cy:64-value*.59,r:2.5});
    add(meter,'span',description);
    return meter;
  }
  function render(data){
    const now=Date.now();
    const gpus=Array.isArray(data.gpus)?data.gpus:[];
    if(gpuSelect){
      const prev=gpuSelect.options.length;
      if(prev!==gpus.length){
        gpuSelect.replaceChildren();
        gpus.forEach((item,idx)=>{
          const opt=document.createElement('option');
          opt.value=String(idx);
          opt.textContent='GPU '+idx+' · '+(item.name||'');
          gpuSelect.append(opt);
        });
      }
      gpuSelect.hidden=gpus.length<=1;
      if(gpus.length) gpuSelect.value=String(Math.min(gpus.length-1,pinnedGpu));
    }
    const gpu=gpus.length?gpus[Math.min(gpus.length-1,pinnedGpu)]:undefined;
    const row={time:now,cpu:data.cpu,ram:pct(data.memory?.used,data.memory?.total),gpu:gpu?.usage,
      vram:pct(gpu?.used,gpu?.total),disk:pct(data.disk?.used,data.disk?.total)};
    samples.push(row);
    while(samples[0].time<now-120000) samples.shift();
    $('#machineClock').nextElementSibling.textContent='最近 '+ Math.max(1,Math.round((now-samples[0].time)/1000))+' 秒';
    trigger.hidden=false;
    $('#cpuBrief').textContent='CPU '+(row.cpu==null?'…':percent(row.cpu));
    $('#gpuBrief').textContent=gpu?'GPU '+percent(row.gpu)+(row.vram!=null?' 显存'+percent(row.vram):''):'内存 '+percent(row.ram);
    const warn=(row.gpu!=null&&row.gpu>=90)||(row.vram!=null&&row.vram>=90)||(row.ram!=null&&row.ram>=95);
    trigger.classList.toggle('warn',!!warn);
    trigger.title=warn?'本机性能（显存或占用偏高）':'本机性能';
    const rows=[plot('CPU','cpu',(data.cores||'?')+' 个逻辑处理器','accent'),
                plot('内存','ram',pair(data.memory,1073741824),'accent2')];
    if(gpu) rows.push(plot('GPU','gpu',gpu.name+(gpu.temp!=null?' · '+gpu.temp+' °C':''),'ok'),
                      plot('显存','vram',pair(gpu,1024),'warn'));
    rows.push(plot('磁盘','disk',pair(data.disk,1073741824),'dim'));
    charts.replaceChildren(...rows);
    $('#machineClock').textContent='更新于 '+new Date(now).toLocaleTimeString();
  }
  function schedule(){
    clearTimeout(timer);
    if(visible && !paused)
      timer=setTimeout(refresh,dialog.open||samples.length<2?2100:10000);
  }
  async function refresh(){
    if(busy || paused || !visible) return;
    busy=true;
    try{
      const data=await api('/api/status/metrics',{cache:'no-store',timeout:5500});
      if (!paused) render(data);
    }catch{
      $('#machineClock').textContent='暂时无法读取';
      $('#cpuBrief').textContent='离线';$('#gpuBrief').textContent='';
      trigger.classList.remove('warn');
    }finally{busy=false;schedule();}
  }
  trigger.onclick=()=>{dialog.showModal();refresh();};
  $('#machineClose').onclick=()=>dialog.close();
  dialog.onclick=e=>{if(e.target===dialog)dialog.close();};
  dialog.onclose=schedule;
  $('#machinePause').onclick=e=>{
    paused=!paused;e.currentTarget.textContent=paused?'继续':'暂停';
    if(paused){clearTimeout(timer);$('#machineClock').textContent='已暂停';}
    else refresh();
  };
  let visible = !document.hidden;
  window.addEventListener('mimi:performance',({detail})=>{
    if(visible === detail.visible) return;
    visible = detail.visible;
    if(visible) refresh();
    else clearTimeout(timer);
  });
  refresh();
})();

// Native Ctrl +/- and pinch zoom remain in charge of sizing. Animate only the visual transition.
(()=>{
  let dpr=window.devicePixelRatio,animation;
  window.addEventListener('resize',()=>{
    const previous=dpr;dpr=window.devicePixelRatio;
    if(previous===dpr||document.documentElement.dataset.motion!=='on'||document.querySelector('dialog[open]'))return;
    const main=document.querySelector('#app>main');
    animation?.cancel();
    animation=main?.animate?.([{scale:String(Math.max(.95,Math.min(1.05,previous/dpr))),opacity:.87},{scale:'1',opacity:1}],
      {duration:185,easing:'cubic-bezier(.2,.8,.25,1)'});
  });
})();

// The queue route and drawer share one set of task controls and event handlers.
function workspaceDrawer() {
  const drawer = $('#taskDrawer'), toggle = $('#openQueue'), close = $('#drawerClose');
  const queue = $('#tab-queue'), next = queue.nextElementSibling;
  function setOpen(open, fullPage = false) {
    if (open) drawer.append(queue);
    else next.before(queue);
    queue.classList.toggle('active', open || fullPage);
    drawer.hidden = close.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) drawer.scrollTop = 0;
  }
  toggle.onclick = () => {
    setOpen(drawer.hidden);
    watchQueue(!drawer.hidden);
    if (!drawer.hidden) window.BridgePlatformUI?.refreshBackground();
    (drawer.hidden ? toggle : close).focus({preventScroll:true});
  };
  close.onclick = () => toggle.click();
  return (active, changed) => {
    const fullPage = active === 'queue';
    toggle.hidden = fullPage;
    if (drawer.hidden || !changed) {
      queue.classList.toggle('active', fullPage || !drawer.hidden);
      return;
    }
    setOpen(false, fullPage);
    // In-panel changes such as switching the library view can bypass openTab.
    if (window.agentBridgePanels?.current()) watchQueue(false);
  };
}

const workspaceShell = (() => {
  const routeDrawer = workspaceDrawer();
  const compact = window.matchMedia('(max-width:1190px)');
  const context = $('#workspaceContext'), toggle = $('#contextToggle');
  const chips = $('#wfChips'), presets = $('#promptPresetSel');
  const observer = new MutationObserver(renderContext);
  let active, title, localAdmin;

  function showContext(open) {
    context.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) renderContext();
    else observer.disconnect();
  }
  compact.addEventListener('change', () => showContext(!compact.matches));
  toggle.onclick = () => {
    showContext(context.hidden);
    if (!context.hidden) $('#contextClose').focus({preventScroll:true});
  };
  $('#contextClose').onclick = () => {
    showContext(false);
    toggle.focus({preventScroll:true});
  };
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open],.setup-mask.on,.share-mask.on')) return;
    if (!context.hidden && (context.contains(event.target) || compact.matches)) $('#contextClose').click();
    else if (!$('#taskDrawer').hidden) $('#drawerClose').click();
  });

  function itemButton(label, info, action) {
    const button = document.createElement('button');
    button.type = 'button';
    const name = document.createElement('strong'), detail = document.createElement('span');
    name.textContent = label;
    detail.textContent = info;
    button.append(name, detail);
    button.onclick = action;
    return button;
  }
  function openEditor() {
    window.agentBridgePanels.openTab('gen');
    $('main').focus({preventScroll:true});
  }
  function renderWorkflows() {
    if (active !== 'workflow') return;
    const query = $('#workspaceFilter').value.trim().toLowerCase();
    const items = [];
    for (const chip of chips.querySelectorAll('.chip')) {
      const id = chip.dataset.id, name = chip.firstChild.textContent || id;
      if (!(name + ' ' + id).toLowerCase().includes(query)) continue;
      const details = [id, ...Array.from(chip.querySelectorAll('.badge'), badge => badge.textContent)];
      const button = itemButton(name, details.join(' · '), () => {
        openEditor();
        if (state.wf !== id || state.loading) selectWf(id);
      });
      if (state.wf === id) button.setAttribute('aria-current', 'true');
      items.push(button);
    }
    $('#workflowList').replaceChildren(...items);
    $('#workflowMatches').textContent = items.length ? '' : query ? '没有匹配的工作流' : $('#wfHint').textContent || '正在加载工作流…';
  }
  function editPresets() {
    openEditor();
    presets.closest('details').open = true;
    window.ComposerLayout.reveal('promptPresets');
    presets.scrollIntoView({block:'center'});
    presets.focus({preventScroll:true});
  }
  function renderPresets() {
    if (active !== 'presets') return;
    const query = $('#presetFilter').value.trim().toLowerCase();
    const items = [];
    for (const option of presets.options) {
      if (!option.value || !option.textContent.toLowerCase().includes(query)) continue;
      const detail = option.textContent.slice(option.value.length + ' · '.length) || '通用';
      items.push(itemButton(option.value, detail, () => {
        option.selected = true;
        presets.dispatchEvent(new Event('change', {bubbles:true}));
        editPresets();
      }));
    }
    $('#presetList').replaceChildren(...items);
    const first = presets.options[0];
    $('#presetMatches').textContent = items.length ? '' : first?.value ? '没有匹配的预设' : first?.textContent || '正在加载预设…';
  }
  $('#workspaceSetup').onclick = openSetup;
  $('#workspaceImport').onclick = () => $('#flowImport').click();
  $('#workspacePresets').onclick = editPresets;
  $('#workspaceFilter').oninput = renderWorkflows;
  $('#presetFilter').oninput = renderPresets;
  const workflowObserver = new MutationObserver(renderWorkflows);
  workflowObserver.observe(chips, {childList:true, subtree:true, attributeFilter:['aria-pressed']});
  workflowObserver.observe($('#wfHint'), {childList:true});
  new MutationObserver(renderPresets).observe(presets, {childList:true});

  function renderContext() {
    if (!active || context.hidden) return;
    const actions = [];
    function action(label, run) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.onclick = () => {
        if (compact.matches) showContext(false);
        run();
      };
      actions.push(button);
    }
    const page = (label, tab) => action(label, () => window.agentBridgePanels.openTab(tab));
    // Observe just the data used on the open page, including selections changed by the host.
    observer.disconnect();
    function source(id) {
      const element = document.getElementById(id);
      observer.observe(element, {childList:true});
      return element;
    }
    const text = id => source(id).textContent.trim();
    let heading = title, name, info = [];
    switch (active) {
      case 'workflow':
      case 'gen':
      case 'presets':
        heading = active === 'gen' ? '当前草稿' : '当前工作流';
        name = text('activeName');
        info = [state.wf, text('wfDesc')];
        if (active !== 'gen') action('打开创作台', openEditor);
        if (active !== 'workflow') page('切换工作流', 'workflow');
        if (active !== 'presets') page('选择提示词预设', 'presets');
        if (state.detail) {
          info.push('提示词 · ' + text('promptTarget'), 'LoRA · ' + text('loraCount'));
          if (!$('#toolEdit').hidden) action('在工作流工具台编辑', () => $('#toolEdit').click());
          action('工作流串联', () => $('#chainOpen').click());
        }
        break;
      case 'gal':
        name = source('shelfSource').selectedOptions[0]?.textContent || '作品';
        info = [text('galMeta')];
        const count = text('shelfSelectedCount');
        if (!$('#shelfSelection').hidden) {
          info.push(count);
          const selected = document.querySelectorAll('#gal .ms-selected');
          if (selected.length === 1) {
            name = selected[0].querySelector('.ms-title').textContent;
            info.push(selected[0].querySelector('.ms-data').textContent);
          }
          if (!$('#shelfCompare').hidden && !$('#shelfCompare').disabled) action('双图对比', () => $('#shelfCompare').click());
        }
        action('搜索作品', () => $('#galQuery').focus());
        if (localAdmin) page('查看创作统计', 'activity');
        break;
      case 'activity':
        name = text('activityRange');
        info = [text('activityStatus'), text('activityAverage')];
        page('打开图库', 'gal');
        break;
      case 'lora':
        name = text('loraTargetName');
        info = [text('defaultLoraHint'), text('savedState')];
        action('返回创作台', openEditor);
        break;
      case 'set':
      case 'stat':
      case 'queue':
        heading = '当前实例';
        name = source('instanceSel').selectedOptions[0]?.textContent || 'ComfyUI';
        info = [source('hdr').innerText];
        if (active === 'queue') info.push(text('memoryMeta'));
        if (active !== 'stat') page('运行状态', 'stat');
        if (active !== 'set') page('打开设置', 'set');
        if (active !== 'queue') page('任务中心', 'queue');
        break;
      default:
        heading = '插件面板';
        name = title || active;
        info = ['当前工作流 · ' + text('activeName')];
        action('返回创作台', openEditor);
        page('打开图库', 'gal');
    }
    $('#contextTitle').textContent = heading;
    $('#contextName').textContent = name;
    $('#contextInfo').textContent = info.filter(Boolean).join('\n');
    const host = $('#contextActions');
    if (host.dataset.route !== active || host.childElementCount !== actions.length ||
        actions.some((button, i) => button.textContent !== host.children[i].textContent)) {
      host.dataset.route = active;
      host.replaceChildren(...actions);
    }
  }
  function activate(route, label, local) {
    window.StudioCopilot?.activate(route, label, local);
    const changed = route !== active;
    if(changed && window.MimiPerformance) jobPerformance.activate(route);
    routeDrawer(route, changed);
    if (changed && compact.matches) showContext(false);
    active = route;
    title = label;
    localAdmin = local;
    if (changed) context.scrollTop = 0;
    renderWorkflows();
    renderPresets();
    renderContext();
    syncWorkspaceStartup();
  }
  showContext(!compact.matches);
  return {activate};
})();
