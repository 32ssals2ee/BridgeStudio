// 一次性生成计划和任务中心共用时间输入。派发由后台账本负责。
window.MimiBatchSchedule = (() => {
  const names = {front:'插队', high:'高优先级', normal:'普通优先级', low:'低优先级', preview:'自动补图'};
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

  function open(batch, commit){
    const dialog = $('#batchPlanDialog'), start = $('#batchStart'), priority = $('#batchPriority');
    const submit = $('#batchPlanSubmit'), error = $('#batchPlanError');
    const target = $('#instanceSel')?.value;
    const workflow = state.wf;
    $('#batchPlanTitle').textContent = batch ? '安排待派发任务 · ' + batch.batch_id.slice(0,8) : '安排生成';
    $('#batchPriorityField').hidden = !!batch;
    priority.value = batch?.priority || 'normal';
    start.value = batch?.scheduled_at ? localTime(new Date(batch.scheduled_at)) : '';
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    function update(){
      const date = new Date(start.value);
      $('#batchZone').textContent = zone + ' · ' + offset(Number.isFinite(date.getTime()) ? date : new Date());
      $('#batchClearTime').hidden = !start.value && !start.validity?.badInput;
      submit.textContent = batch ? '保存时间' : (start.value ? '定时生成' : '加入队列');
      error.textContent = '';
    }
    start.oninput = update;
    $('#batchClearTime').onclick = ()=>{start.value='';update();start.focus();};
    $('#batchPlanCancel').onclick = ()=>dialog.close();
    submit.onclick = ()=>{
      if(!dialog.open) return;
      if(target !== $('#instanceSel')?.value || (!batch && workflow !== state.wf)){
        error.textContent = '实例或工作流已变化，请关闭后重新安排';
        return;
      }
      let scheduled_at;
      try{scheduled_at = instant(start);}
      catch(e){error.textContent=e.message;toast(e.message);start.focus();return;}
      const plan = batch ? {scheduled_at} : {priority:priority.value};
      if(scheduled_at) plan.scheduled_at = scheduled_at;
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

  function order(batches, target){
    const rank = batch => batch.target === target ? batch.queue_position ?? Infinity : Infinity;
    return batches.sort((a,b)=>rank(a)-rank(b));
  }
  return {bind,describe,controls,order};
})();
