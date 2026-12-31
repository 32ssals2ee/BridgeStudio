// Path discovery shares a generation with the workflow wizard. Editing or closing
// invalidates every outstanding response, including a native folder picker.
let setupScanSeq = 0;
let setupChecked = false;
let pendingPaths = null;
let loraEdited = false;
let setupScanning = false;

function pathRequest(action, fields = {}){
  return api('/api/setup/paths', {method:'POST', timeout:action === 'pick' ? 0 : 12000,
    body:JSON.stringify({action, ...fields})});
}

async function checkSetup(){
  if(setupChecked || setupScanSeq) return;
  setupChecked = true;
  if(new URLSearchParams(location.search).get('setup') === '1') return openSetup();
  const seq = ++setupScanSeq;
  const notice = $('#pathNotice');
  const status = $('#pathStatus');
  const review = $('#pathReview');
  const dismiss = $('#pathDismiss');
  review.onclick = () => openSetup();
  dismiss.onclick = () => {
    ++setupScanSeq;
    notice.hidden = true;
  };
  try{
    const s = await api('/api/setup/status');
    if(seq !== setupScanSeq || !s.needs_setup || !s.instance) return;
    status.textContent = '正在检测本机 ComfyUI…';
    dismiss.textContent = '取消检测';
    notice.hidden = false;
    const found = await pathRequest('discover');
    if(seq !== setupScanSeq) return;
    if(found.skip){ notice.hidden = true; return; }
    if(found.selected && !found.truncated && found.comfy_dirs.length === 1){
      notice.hidden = true;
      await pathRequest('fill', {path:found.selected, revision:found.revision});
      if(seq !== setupScanSeq) return;
      toast('已配置 ComfyUI，可在设置中修改路径');
      refreshStatus();
      return;
    }
    pendingPaths = found;
    dismiss.textContent = '稍后';
    status.textContent = pathPrompt(found);
  }catch(error){
    if(seq !== setupScanSeq) return;
    status.textContent = '路径检测失败，' + error.message;
    dismiss.textContent = '稍后';
    notice.hidden = false;
  }
}

function pathPrompt(result){
  const count = result.comfy_dirs.length;
  if(result.truncated) return '检测已达上限，请选定具体安装目录。';
  if(!count) return '未找到 ComfyUI，请选择安装目录或便携包。';
  if(count > 1) return '找到 ' + count + ' 个 ComfyUI，请选择一个。';
  return '已识别安装目录';
}

function clearSetupPaths(){
  ++setupScanSeq;
  setupScanning = false;
  setupState.picked = null;
  setupState.revision = undefined;
  setupState.wfs = [];
  setupState.selected.clear();
  setupState.defaultPath = '';
  setupState.defaultId = '';
  setupState.scanTruncated = false;
  $('#wfList').textContent = '';
  $('#wfMeta').textContent = '';
  $('#wfCount').textContent = '0';
  $('#defaultWf').value = '';
  $('#comfyList').textContent = '';
  $('#derivedPaths').hidden = true;
  $('#loraInfo').textContent = '';
  $('#comfyStatus').textContent = '';
  $('#cancelDetection').hidden = true;
  $('#detectComfy').disabled = false;
  $('#comfyManualScan').disabled = false;
  $('#loraScan').disabled = false;
  $('#setupMsg').textContent = '';
}

function closeSetup(){
  clearSetupPaths();
  $('#setup').classList.remove('on');
}

function showPaths(result){
  const dirs = result.comfy_dirs || [];
  setupState.dirs = dirs;
  setupState.revision = result.revision;
  setupState.picked = dirs.length === 1 && !result.truncated ? dirs[0].path : null;
  if(!dirs.length && result.configured && !$('#comfyManual').value){
    $('#comfyManual').value = result.configured;
  }
  $('#comfyStatus').textContent = pathPrompt(result);
  const list = $('#comfyList');
  for(const item of dirs){
    if(setupState.picked) break;
    const button = document.createElement('button');
    button.type = 'button';
    button.style.cssText = 'display:block;text-align:left;white-space:normal;overflow-wrap:anywhere;width:100%;margin-top:8px';
    button.textContent = item.path;
    button.onclick = () => {
      $('#comfyManual').value = item.path;
      return scanSetup(item.path);
    };
    list.appendChild(button);
  }
  if(!setupState.picked) return;
  $('#comfyManual').value = setupState.picked;
  if(!loraEdited) $('#loraManual').value = result.lora_override || '';
  const loras = result.loras || {};
  const lines = [
    ...(loras.models || []).map(row => row.label + ' · ' + row.root + (row.shared ? '（只读）' : '') + (row.exists ? '' : '（未找到）')),
    ...(result.workflow_roots || []).map(path => '工作流 · ' + path),
    ...(loras.roots || []).map(row => 'LoRA · ' + row.path + '（' + row.count + ' 个）'),
  ];
  if(result.paths) lines.push('输入 · ' + result.paths.input_dir, '输出 · ' + result.paths.output_dir);
  $('#pathDetails').textContent = lines.join(String.fromCharCode(10));
  $('#derivedPaths').hidden = !lines.length;
}

function bindPathControls(){
  const manual = $('#comfyManual');
  const lora = $('#loraManual');
  manual.oninput = clearSetupPaths;
  $('#cancelDetection').onclick = () => {
    clearSetupPaths();
    $('#comfyStatus').textContent = '已取消，可重新检测或填写路径。';
  };
  $('#detectComfy').onclick = () => {
    manual.value = '';
    return scanSetup('', true);
  };
  $('#pickComfy').onclick = async () => {
    if(setupScanning) clearSetupPaths();
    const seq = ++setupScanSeq;
    $('#pickComfy').disabled = true;
    $('#cancelDetection').hidden = true;
    $('#comfyStatus').textContent = '请在系统窗口选择文件夹。';
    try{
      const choice = await pathRequest('pick');
      if(seq !== setupScanSeq) return;
      if(!choice.path){ $('#comfyStatus').textContent = '已取消选择'; return; }
      manual.value = choice.path;
      await scanSetup(choice.path);
    }catch(error){
      if(seq === setupScanSeq) $('#comfyStatus').textContent = error.message;
    }finally{
      $('#pickComfy').disabled = false;
    }
  };
  lora.oninput = () => {
    loraEdited = true;
    $('#derivedPaths').hidden = true;
    $('#loraInfo').textContent = lora.value.trim() ? '保存时会核对手动目录。' : '保存后将恢复自动目录。';
  };
  $('#loraScan').onclick = () => scanSetup(manual.value.trim() || setupState.picked || '');
  $('#loraAuto').onclick = () => {
    lora.value = '';
    lora.oninput();
    if(setupState.picked) return $('#loraScan').onclick();
  };
}
