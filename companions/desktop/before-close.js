// Invoked only by the main WebView. The one-use challenge stays in this call,
// never in a window property or a broadcast to frame/message listeners.
(async (origin, challenge) => {
  const trusted = () => window === top && location.origin === origin &&
    (location.pathname === '/' || location.pathname === '/index.html');
  if (!trusted()) return;
  const bridge = window.chrome.webview;
  const reply = bridge.postMessage.bind(bridge);
  let result = 'failed';
  try {
    const draft = await window.MimiDraft.save();
    if (!trusted() || typeof draft?.draft_id !== 'string' || !draft.draft_id.trim() ||
        !Number.isSafeInteger(draft.revision) || draft.revision < 0) return;
    const jobs = await window.MimiJobs.beforeClose();
    if (trusted() && jobs?.accepted === true && typeof jobs.active === 'boolean')
      result = jobs.active ? 'active' : 'idle';
  } catch {
    // Only return a stable result. The page owns the save and submission details.
    result = 'failed';
  } finally {
    reply('close-result ' + challenge + ' ' + result);
  }
})
