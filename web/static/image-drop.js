// Route unclaimed file drops after the destination's own handlers have run.
(() => {
  'use strict';
  const image = file => file.type?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(file.name);
  const hasImage = transfer => Array.from(transfer.files || []).some(image) ||
    Array.from(transfer.items || []).some(item => item.kind === 'file' && image(item));
  const installed = new WeakSet();

  function receive(event, doc) {
    if (event.defaultPrevented || event.target.closest?.('input[type=file]')) return;
    const files = Array.from(event.dataTransfer?.files || []).filter(image);
    if (!files.length) return;
    event.preventDefault();
    const panels = window.agentBridgePanels;
    const frame = document.getElementById('panelFrame');
    if (doc !== document && (!panels.current() || doc.defaultView?.top !== window)) return;
    if (panels.current() === 'toolflow') {
      const target = frame.contentDocument;
      if (target?.documentElement.dataset.bridgePanel !== 'toolflow' ||
          new URL(target.URL).pathname !== frame.dataset.panelUrl) {
        toast('工作流工具台加载中，请稍后再拖入');
        return;
      }
      frame.contentWindow.postMessage({type:'bridge.workflow.images', files}, location.origin);
      return;
    }
    if (!window.openGalleryFiles) return toast('图库暂不可用，请刷新后重试');
    if (!document.getElementById('tab-gal').classList.contains('active') || panels.current()) {
      if (!panels.openTab('gal')) return toast('无法打开图库');
    }
    window.openGalleryFiles(files);
  }

  function installPanel(frame) {
    const doc = frame?.contentDocument;
    if (!doc || new URL(doc.URL).origin !== location.origin) return;
    install(doc);
  }

  function install(doc) {
    if (installed.has(doc)) return;
    installed.add(doc);
    const view = doc.defaultView;
    view.addEventListener('dragover', event => {
      if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
    view.addEventListener('drop', event => receive(event, doc));
    if (doc === document) return;
    // Some panels embed another same-origin picker. A navigation gets a new Document.
    doc.addEventListener('load', event => {
      if (event.target.tagName === 'IFRAME') installPanel(event.target);
    }, true);
    doc.querySelectorAll('iframe').forEach(installPanel);
  }

  window.StudioImageDrop = {installPanel, hasImage};
  install(document);
})();
