(() => {
  let page, panel, launcher, task = {};
  const shelf = document.getElementById('shelfLightbox');
  function position() {
    if (!launcher) return;
    const host = shelf?.open && page?.route === 'gal' ? shelf.querySelector('.ms-view') || shelf : document.body;
    const toolbar = host === document.body && page?.route === 'gal'
      ? document.querySelector('#tab-gal .ms-heading') : null;
    const buttonHost = toolbar || host;
    if (launcher.parentNode !== buttonHost) buttonHost.append(launcher);
    if (panel && panel.box.parentNode !== host) host.append(panel.box);
    panel?.contextChanged();
  }
  // A modal gallery makes controls outside its own top layer inert.
  if (shelf) new MutationObserver(position).observe(shelf, {attributes:true, attributeFilter:['open']});
  function activate(route, label, local) {
    page = local ? {route, label:label || route} : null;
    if (!launcher && local) {
      launcher = document.createElement('button');
      launcher.type = 'button';
      launcher.className = 'copilot-launcher';
      launcher.textContent = 'AI 助手';
      launcher.setAttribute('aria-expanded','false');
      launcher.onclick = async () => {
        launcher.disabled = true;
        try {
          const {mount} = await import('/static/copilot-panel.js');
          if (page && window.agentBridgePanels.localAdmin()) {
            panel ??= mount(launcher);
            position();
            panel.toggle(page, task);
          }
        } catch (error) { toast(error.message); }
        finally { launcher.disabled = false; }
      };
    }
    if (launcher) launcher.hidden = !local;
    panel?.activate(page, task);
    position();
  }
  function contextChanged(route) {
    if (route === page?.route) panel?.contextChanged();
  }
  function record(samples, id) {
    if (!page || !id || !samples.length || !window.agentBridgePanels.localAdmin()) return;
    import('/static/copilot-preferences.js').then(({learn}) => {
      if (page && window.agentBridgePanels.localAdmin() && id === document.getElementById('instanceSel').value) {
        learn(id,samples);
      }
    }).catch(() => toast('助手偏好记录失败，请检查本机存储'));
  }
  function style(title) {
    if (typeof title === 'string' && title.trim()) {
      record([['画风',title.trim().slice(0,100)]],document.getElementById('instanceSel').value);
    }
  }
  function batch(id, items) {
    const {width,height,sampler_name,steps} = items[0]?.params || {};
    const samples = [['批量',items.length + ' 张']];
    const positiveInteger = value => (typeof value === 'number' || typeof value === 'string') &&
      Number.isSafeInteger(Number(value)) && Number(value) > 0;
    if (positiveInteger(width) && positiveInteger(height)) {
      samples.push(['画幅',width + ' × ' + height]);
    }
    if (positiveInteger(steps)) samples.push(['步数',String(steps)]);
    if (sampler_name) samples.push(['采样器',sampler_name]);
    record(samples,id);
  }
  window.addEventListener('mimi:taskstatus', event => {
    task = event.detail;
    if (page) panel?.contextChanged(task);
  });
  window.addEventListener('bridge:unauthorized', () => activate(null,null,false));
  window.StudioCopilot = {activate, contextChanged, style, batch};
})();
