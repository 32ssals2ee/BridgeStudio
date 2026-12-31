// ---------- 导航 ----------
function activateStudioTab(tab) {
  $('main').scrollTop = 0;
  watchQueue(tab === 'queue' || !$('#taskDrawer').hidden);
  if (tab === 'lora' && state.defaultLoraWorkflows && !state.loraWf) openDefaultLora();
  if (tab === 'gal') loadGallery(true);
  if (tab === 'stat') loadExtras();
  if (tab === 'activity') window.CreationStats.load();
  if (tab === 'set') { loadConfig(); loadDev(); feLoadWfList(); loadUpdate(); window.agentBridgePluginManage?.load(); window.GalleryShortcuts?.renderSettings?.(); }
}

$('#copies').before(window.BridgeHelp.button('一次提交 1 到 20 个独立任务。每次都会生成工作流设置的每批张数。','生成次数'));
$('#seedPlan').after(window.BridgeHelp.button('固定会复用种子，随机会为每次任务换种子，逐张递增会从当前种子开始每次加一。标为「已固定」的节点沿用原值。','种子策略'));
$('#go').onclick=generate;
$('#stop').onclick=()=>globalAction('interrupt','中断 ComfyUI 正在执行的任务？这可能包括其他客户端提交的任务。');
$('#more').onclick=()=>loadGallery(false);
$('#loraFind').onclick=searchLora;
$('#loraAddBtn').onclick=searchLoraToAdd;
$('#loraAddSearch').onkeydown=e=>{ if(e.key==='Enter') searchLoraToAdd(); };
$('#loraPresetApply').onclick=()=>applyPreset('lora');
$('#loraPresetSave').onclick=()=>savePreset('lora');
$('#loraPresetDel').onclick=()=>deletePreset('lora');
$('#loraPresetExport').onclick=()=>exportPreset('lora');
$('#loraPresetImport').onclick=()=>$('#loraPresetFile').click();
$('#loraPresetFile').onchange=()=>importPreset('lora');
$('#promptPresetApply').onclick=()=>applyPreset('prompt');
$('#promptPresetSave').onclick=()=>savePreset('prompt');
$('#promptPresetDel').onclick=()=>deletePreset('prompt');
$('#promptPresetExport').onclick=()=>exportPreset('prompt');
$('#promptPresetImport').onclick=()=>$('#promptPresetFile').click();
$('#promptPresetFile').onchange=()=>importPreset('prompt');
$('#loraSearch').addEventListener('keydown',e=>{ if(e.key==='Enter') searchLora(); });



$('#chooseSetup').onclick = openSetup;
$('#galRefresh').onclick = ()=>loadGallery(true);
document.addEventListener('keydown',e=>{
  if(e.key==='Enter' && (e.ctrlKey||e.metaKey) && !e.isComposing && !e.repeat &&
     $('#tab-gen').classList.contains('active') && !e.defaultPrevented && !e.target.closest('nav,#taskDrawer') &&
     !document.querySelector('.setup-mask.on,.share-mask.on,body.panel-open,dialog[open]')){
    e.preventDefault(); $('#go').click();
  }
});
refreshStatus();
loadPresets('prompt',null);
// 空安装可以直接管理资源；配置工作流时再打开目录选择器。
const initialWorkflows = loadWorkflows().catch(e=>toast(e.message)).finally(() => {
  checkSetup();
});

// panel.js publishes each accepted plugin snapshot and also calls us on every route change.
const syncWorkspaceStartup = (() => {
  const notice = $('#workspaceNotice'), retry = $('#workspaceRetry');
  let session;
  function report(message, action) {
    notice.textContent = message;
    retry.hidden = !action;
    retry.onclick = action || null;
  }
  async function refreshIdentity() {
    report('正在读取插件列表…');
    const ok = await window.agentBridgePanels.refresh();
    if (!ok && !window.agentBridgePanels.ready()) report('未能读取插件列表，无法确认工作台权限。', refreshIdentity);
  }
  const pending = setTimeout(() => {
    if (!window.agentBridgePanels?.ready()) report('插件列表尚未就绪，等待确认工作台权限。', refreshIdentity);
  }, 8000);

  async function restore(current) {
    if (session !== current || current.busy) return;
    current.busy = true;
    report('');
    let step = '加载工作流';
    try {
      await initialWorkflows;
      if (session !== current) return;
      if (!current.draftReady) {
        if (current.reloadWorkflows && !state.loading) await loadWorkflows(null, true);
        if (session !== current) return;
        // An empty installation is ready too. selectWf reports detail failures via toast.
        current.reloadWorkflows = !state.defaultLoraWorkflows || (!state.detail && !!$('#wfChips .chip'));
        if (current.reloadWorkflows || state.loading) {
          throw Error('请先完成工作流加载');
        }
        if (!window.MimiDraft && !window.MimiJobs) return;
        step = '恢复草稿';
        if (!window.MimiDraft?.ready) throw Error('草稿服务尚未就绪');
        await window.MimiDraft.ready();
        if (session !== current) return;
        current.draftReady = true;
      }
      step = '恢复任务';
      if (!window.MimiJobs?.restore) throw Error('任务服务尚未就绪');
      await window.MimiJobs.restore();
    } catch (error) {
      if (session === current) report(step + '失败：' + error.message, () => restore(current));
    } finally {
      current.busy = false;
    }
  }
  return () => {
    const panels = window.agentBridgePanels;
    if (!panels?.ready()) return;
    clearTimeout(pending);
    if (panels.localAdmin() !== true) {
      session = null;
      report('');
      return;
    }
    if (session) return;
    report('');
    session = {busy:false, draftReady:false};
    return restore(session);
  };
})();
