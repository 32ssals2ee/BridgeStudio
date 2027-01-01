// 一次性生成计划和任务中心共用时间输入。派发由后台账本负责。
window.MimiBatchSchedule = (() => {
  const names = {front:'插队', high:'高优先级', normal:'普通优先级', low:'低优先级', preview:'自动补图'};
  const reasonLabels = {
    cancelled:'批次已取消', failed:'批次含失败任务', incomplete:'批次未全部成功',
    queue_busy:'等待队列空闲后释放模型', comfy_down:'等待实例恢复后释放模型',
    comfy_timeout:'等待实例响应', comfy_io:'实例连接异常', bad_queue:'等待核对实例队列',
    target_changed:'原实例不可用', forbidden:'原实例无访问权限',
    remote_not_allowed:'原实例未获远程访问权限', comfy_http_error:'实例拒绝了释放请求'
  };
  const pad = value => String(value).padStart(2,'0');
  function localTime(date){
    const day = [date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join('-');
    const clock = [pad(date.getHours()),pad(date.getMinutes())];
    if(date.getSeconds() || date.getMilliseconds()) clock.push(pad(date.getSeconds()));
    const fraction = date.getMilliseconds() ? '.' + String(date.getMilliseconds()).padStart(3,'0') : '';
    return day + 'T' + clock.join(':') + fraction;
  }

  function offset(date){
    const minutes = -date.getTimezoneOffset();
    return 'UTC' + (minutes < 0 ? '-' : '+') + pad(Math.floor(Math.abs(minutes)/60)) + ':' + pad(Math.abs(minutes)%60);
  }

  function instant(input){
    if(input.validity?.badInput) throw Error('请完整填写开始时间');
    const value = input.value;
    if(!value) return null;
    const date = new Date(value);
    if(!Number.isFinite(date.getTime()) || localTime(date) !== value.replace(/:00$/,match=>value.length===19 ? '' : match)){
      throw Error('请填写有效的本地日期和时间');
    }
    // 夏令时回拨可能让同一个墙钟时间对应两个时刻。
    const tomorrow = new Date(date.getTime() + 86400000);
    const delta = tomorrow.getTimezoneOffset() - date.getTimezoneOffset();
    if(delta > 0 && localTime(new Date(date.getTime() + delta*60000)) === localTime(date)){
      throw Error('该本地时间在时区切换时出现两次，请另选时间');
    }
    if(date.getTime() <= Date.now()) throw Error('请设置未来的开始时间');
    return date.toISOString();
  }

  function requestNotification(){
    try{
      const native = window.Notification || (typeof Notification === 'undefined' ? null : Notification);
      if(native?.permission === 'default' && typeof native.requestPermission === 'function'){
        const pending = native.requestPermission();
        if(pending && typeof pending.catch === 'function') pending.catch(()=>{});
      }
    }catch{ /* 通知权限不可用时仍保留页内提示。 */ }
  }

  function open(batch, commit, mode){
    const dialog = $('#batchPlanDialog'), start = $('#batchStart'), priority = $('#batchPriority');
    const submit = $('#batchPlanSubmit'), error = $('#batchPlanError');
    const notify = $('#batchNotify'), release = $('#batchReleaseModel');
    const target = $('#instanceSel')?.value;
    const workflow = state.wf;
    mode = mode || (batch ? 'schedule' : 'plan');
    const timing = mode !== 'after_complete';
    const after = mode !== 'schedule';
    const current = batch?.after_complete || {};
    $('#batchPlanTitle').textContent = mode === 'after_complete'
      ? '完成后操作 · ' + batch.batch_id.slice(0,8)
      : batch ? '安排待派发任务 · ' + batch.batch_id.slice(0,8) : '安排生成';
    $('#batchPriorityField').hidden = mode !== 'plan';
    $('#batchTimingFields').hidden = !timing;
    $('#batchAfterFields').hidden = !after;
    priority.value = batch?.priority || 'normal';
    start.value = batch?.scheduled_at ? localTime(new Date(batch.scheduled_at)) : '';
    notify.checked = !!current.notify;
    release.checked = !!current.release_model;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    function update(){
      const date = new Date(start.value);
      $('#batchZone').textContent = zone + ' · ' + offset(Number.isFinite(date.getTime()) ? date : new Date());
      $('#batchClearTime').hidden = !timing || (!start.value && !start.validity?.badInput);
      submit.textContent = mode === 'after_complete' ? '保存完成操作'
        : batch ? '保存时间' : (start.value ? '定时生成' : '加入队列');
      error.textContent = '';
    }
    start.oninput = update;
    $('#batchClearTime').onclick = ()=>{start.value='';update();start.focus();};
    $('#batchPlanCancel').onclick = ()=>dialog.close();
    submit.onclick = ()=>{
      if(!dialog.open) return;
      if(target !== $('#instanceSel')?.value || (mode === 'plan' && workflow !== state.wf)){
        error.textContent = '实例或工作流已变化，请关闭后重新安排';
        return;
      }
      if(mode === 'after_complete'){
        const fields = {notify:notify.checked === true, release_model:release.checked === true};
        dialog.close();
        if(fields.notify) requestNotification();
        return commit(fields);
      }
      let scheduled_at;
      try{scheduled_at = instant(start);}
      catch(e){error.textContent=e.message;toast(e.message);start.focus();return;}
      const plan = batch ? {scheduled_at} : {priority:priority.value};
      if(scheduled_at) plan.scheduled_at = scheduled_at;
      if(mode === 'plan'){
        const fields = {notify:notify.checked === true, release_model:release.checked === true};
        if(fields.notify || fields.release_model) plan.after_complete = fields;
        if(fields.notify) requestNotification();
      }
      dialog.close();
      return commit(plan);
    };
    update();
    dialog.showModal();
  }

  function bind(localAdmin, generate){
    const button = $('#batchPlan');
    button.hidden = !localAdmin();
    button.onclick = ()=>{
      if(!localAdmin()) return toast('请从本机管理员面板安排生成');
      if(state.sending || state.loading || !state.detail) return toast('请先等待工作流就绪');
      open(null, generate);
    };
  }

  function describe(batch){
    const parts = [];
    if(batch.priority && batch.priority !== 'normal') parts.push(names[batch.priority]);
    if(batch.scheduled_at){
      const date = new Date(batch.scheduled_at);
      parts.push('定时 ' + localTime(date).replace('T',' ') + ' ' + offset(date));
    }
    if(batch.queue_position) parts.push('等待第 ' + batch.queue_position + ' 位');
    return parts.filter(Boolean).join(' · ');
  }

  function describeCompletion(batch){
    const current = batch?.after_complete;
    if(!current || (!current.notify && !current.release_model)) return '';
    const parts = [];
    if(current.notify){
      if(current.notify_state === 'done') parts.push('完成通知已触发');
      else if(current.notify_state === 'skipped') parts.push('完成通知未发送');
      else parts.push('完成后通知');
    }
    if(current.release_model){
      const reason = current.reason ? (reasonLabels[current.reason] || current.reason) : '';
      switch(current.release_state){
        case 'done': parts.push('模型已释放'); break;
        case 'sending': parts.push('释放请求已发出，待核对'); break;
        case 'skipped': parts.push('未释放模型' + (reason ? '（' + reason + '）' : '')); break;
        case 'blocked': parts.push('释放受阻' + (reason ? '（' + reason + '）' : '')); break;
        case 'failed': parts.push('释放失败' + (reason ? '（' + reason + '）' : '')); break;
        case 'pending': parts.push(reason || '完成后释放模型'); break;
        default: parts.push('完成后释放模型');
      }
    }
    return parts.join(' · ');
  }

  function controls(batch, buttons, control){
    if(!Number.isSafeInteger(batch.schedule_version) || batch.priority === 'preview') return;
    const change = (action, fields)=>control(batch, action, {...fields,schedule_version:batch.schedule_version});
    const priority = taskElement('select','');
    priority.setAttribute('aria-label','调整待派发任务的优先级');
    for(const value of ['front','high','normal','low']){
      const option = taskElement('option','',names[value]);
      option.value = value;
      priority.append(option);
    }
    priority.value = batch.priority;
    priority.onchange = ()=>{
      const value = priority.value;
      priority.value = batch.priority;
      return change('priority',{priority:value});
    };
    const front = taskButton('插队','',()=>change('priority',{priority:'front'}));
    front.title = '排到待派发队首，保留定时和暂停设置';
    const time = taskButton(batch.scheduled_at ? '修改定时' : '定时开始','',()=>{
      open(batch, fields=>change('schedule',fields));
    });
    time.setAttribute('aria-haspopup','dialog');
    buttons.append(priority, front, time);
  }

  function completionControls(batch, buttons, control){
    const current = batch.after_complete;
    if(!current || !Number.isSafeInteger(current.version) || batch.cancel_requested) return;
    const button = taskButton('完成操作','',()=>open(batch, fields=>control(batch,'after_complete',{
      after_complete_version:current.version, ...fields
    }),'after_complete'));
    button.setAttribute('aria-haspopup','dialog');
    button.title = '配置完成后通知或释放模型，默认关闭';
    buttons.append(button);
  }

  function order(batches, target){
    const rank = batch => batch.target === target ? batch.queue_position ?? Infinity : Infinity;
    return batches.sort((a,b)=>rank(a)-rank(b));
  }
  return {bind,describe,describeCompletion,controls,completionControls,order};
})();
