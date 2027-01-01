(() => {
  let page, panel, launcher, task = {};
  const shelf = document.getElementById('shelfLightbox');
  function position() {
    if (!launcher) return;
    const host = shelf?.open && page?.route === 'gal' ? shelf : document.body;
    if (launcher.parentNode !== host) {
      host.append(launcher);
      if (panel) host.append(panel.box);
    }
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
  window.addEventListener('mimi:taskstatus', event => {
    task = event.detail;
    if (page) panel?.contextChanged(task);
  });
  window.addEventListener('bridge:unauthorized', () => activate(null,null,false));
  window.StudioCopilot = {activate, contextChanged};
})();
