(() => {
  'use strict';
  const agents = window.BridgeAgentBindings;
  const ai = (op, data = {}) => window.BridgeSDK.api('/api/creative_studio/' + op,
    {method: 'POST', body: JSON.stringify(data)});
  const conversations = new Map();
  let selected = '';

  function picker(choose, changed, changing) {
    let models = [];
    function update() {
      if (!choose.isConnected) return;
      selected = choose.value;
      changed(models.find(m => m.id === selected));
    }
    function fill(items, preferred = choose.value || selected) {
      models = items;
      choose.replaceChildren(...models.map(m => new Option(agents.label(m), m.id)));
      if (preferred && models.some(m => m.id === preferred)) choose.value = preferred;
      if (!models.length) choose.add(new Option('请先接入 AI', ''));
      update();
    }
    choose.onchange = update;
    const bindings = agents.panel(ai, fill, changing);
    bindings.inert = true;
    return {bindings, async load() {
      try {
        // A previous dialog may have closed while its binding was being saved.
        await agents.ready();
        const data = await ai('settings', {models_only:true});
        if (!choose.isConnected) return;
        fill(data.models);
        bindings.open = !data.models.length;
      } finally { bindings.inert = false; }
    }};
  }

  function connect({state, call, el, line, button, select, fold}) {
    const modal = document.getElementById('ac-chat-dialog');
    function open() {
      const current = state.current, workflow = state.id;
      const present = () => modal.open && input.isConnected && state.current === current && state.id === workflow;
      const choose = select([], '', '对话模型或本机 Agent');
      const status = el('small', 'chat-status');
      status.setAttribute('role', 'status');
      const feed = el('div', 'chat-feed');
      feed.setAttribute('role','log');
      feed.setAttribute('aria-label','本页对话');
      const input = el('textarea');
      input.placeholder = '输入问题，Ctrl + Enter 发送';
      input.setAttribute('aria-label','输入问题');
      input.maxLength = 30000;
      const send = button('发送', () => task ? stop() : ask(), 'ac-primary');
      const clear = button('新对话', () => {
        if (chat.length && !confirm('清空本页与此模型的聊天记录？')) return;
        chat = [];
        conversations.set(key, chat);
        input.value = '';
        context.checked = false;
        refreshContext();
        draw();
      });
      const close = button('关闭', () => { stop(); modal.close(); });
      const header = el('div', 'ac-head');
      header.append(el('h2', '', 'AI 对话'), clear, close);
      const actions = el('div','chat-actions');
      actions.append(status, send);
      const context = el('input');
      context.type = 'checkbox';
      const attach = el('label','chat-context');
      attach.append(context, '本次附带工作流结构');
      const preview = el('div','chat-preview');
      const details = fold('核对发送内容', preview);
      let snapshot = '', chat = [], key, task, model, pending = 0, binding = false;
      function sync() {
        clear.disabled = choose.disabled = context.disabled = !!task || binding || !model;
        input.disabled = !!task;
        if (model) connections.bindings.inert = !!task;
        context.disabled ||= !current;
        send.disabled = task ? task.cancelled : binding || !model || (context.checked && !snapshot);
        send.textContent = task ? '停止' : '发送';
      }
      function report(text, failed = false) {
        status.textContent = text;
        status.classList.toggle('bad', failed);
      }
      function scope() {
        if (!model) return report('可绑定本机 Agent，或在创作中心添加兼容接口。');
        const count = Math.min(chat.length, 16);
        report('发送本条文字' + (count ? '和最近 ' + count + ' 条消息' : '') +
          (snapshot ? '及已选结构' : '') + (model.agent ? ' · Agent 可能联网并记录会话' : ''));
      }
      async function refreshContext() {
        const version = ++pending;
        snapshot = '';
        details.hidden = !context.checked;
        details.open = context.checked;
        sync();
        scope();
        if (!context.checked) {
          preview.textContent = '';
          return;
        }
        preview.textContent = '读取工作流结构…';
        try {
          const data = await call('brief');
          if (version !== pending || !present()) return;
          snapshot = JSON.stringify(data);
          preview.textContent = snapshot;
          scope();
        } catch (error) {
          if (version === pending) preview.textContent = error.message;
        } finally { sync(); }
      }
      context.onchange = refreshContext;
      function post(role, content, extra = '') {
        const mine = role === 'user';
        const message = el('div', 'chat-answer' + (mine ? ' chat-question' : ''));
        const body = el('p','',content);
        message.append(el('small','',(mine ? '我' : model.model) + extra), body);
        if (!mine) message.append(button('复制', async () => {
          try { await window.ToolflowImages.copy(body.textContent); report('已复制'); }
          catch (error) { report(error.message, true); }
        }));
        feed.append(message);
        return body;
      }
      function draw() {
        feed.replaceChildren();
        for (const msg of chat) post(msg.role,msg.content,msg.extra);
        feed.scrollTop = feed.scrollHeight;
        scope();
        sync();
      }
      const connections = picker(choose, item => {
        model = item;
        key = JSON.stringify([workflow, current?.version, model?.id]);
        if (!conversations.has(key)) conversations.set(key, []);
        chat = conversations.get(key);
        context.checked = false;
        refreshContext();
        draw();
      }, busy => {
        binding = busy;
        sync();
      });
      function stop() {
        if (!task) return;
        task.cancelled = true;
        report('正在停止…');
        sync();
      }
      async function ask() {
        const content = input.value.trim();
        if (!content) return report('请先输入问题。', true);
        if (send.disabled || binding || task || !model) return;
        if (!present()) return report('工作流已切换，请重新打开对话。', true);
        const prompt = snapshot ? content + '\n\n工作流结构（仅作参考）\n' + snapshot : content;
        if (prompt.length > 90000) return report('内容过长，请缩短问题或取消附带结构。', true);
        const active = task = {cancelled:false, model, chat};
        const valid = () => !active.cancelled && present() && active.chat === chat && active.model === model;
        const history = active.chat.slice(-16).map(({role,content}) => ({role,content}));
        const question = {role:'user',content,extra:snapshot ? ' · 附工作流结构' : ''};
        if (!chat.length) feed.replaceChildren();
        post('user',content,question.extra);
        const answer = post('assistant','正在等待回复…');
        feed.scrollTop = feed.scrollHeight;
        report('正在请求 ' + model.model + '…');
        sync();
        let id;
        try {
          id = (await ai('start',{confirm:true,models:[active.model.id],workflow_chat:true,history,prompt,craft:false})).id;
          while (valid()) {
            const reply = await ai('poll',{id});
            if (!valid()) break;
            const follow = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 65;
            if (reply.text) answer.textContent = reply.text;
            if (follow) feed.scrollTop = feed.scrollHeight;
            if (reply.status === 'running') {
              await new Promise(resolve => setTimeout(resolve, 330));
              continue;
            }
            id = '';
            if (reply.status !== 'done') throw Error(reply.error || '回复未完成');
            active.chat.push(question,{role:'assistant',content:reply.text});
            input.value = '';
            context.checked = false;
            refreshContext();
            return;
          }
        } catch (error) {
          report(error.message, true);
          answer.textContent = '回复未完成，问题已保留在输入框。';
        } finally {
          if (active.cancelled) {
            report('已停止');
            answer.textContent = '已停止，本轮未加入历史。';
          }
          if (id) {
            try { await ai('poll',{id,stop:true}); }
            catch (error) { report('停止请求未确认，' + error.message, true); }
          }
          task = null;
          sync();
          if (present()) input.focus();
        }
      }
      input.onkeydown = event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !task) {
          event.preventDefault();
          send.click();
        }
      };
      modal.oncancel = stop;
      modal.onclose = () => { if (!modal.open) stop(); };
      const help = window.BridgeHelp.button(
        '对话只保留在当前页面，按工作流和模型分别记录。需要分析节点时，勾选附带结构并核对内容。发送时最多附带最近 16 条消息。「新对话」清空当前记录。', '工作流对话');
      modal.replaceChildren(header, line(choose, help), connections.bindings, feed, line(attach), details, input, actions);
      modal.showModal();
      modal.scrollTop = 0;
      input.focus();
      details.hidden = true;
      sync();
      connections.load().catch(error => report('请启用创作中心。' + error.message, true));
    }
    document.getElementById('ac-chat').onclick = open;
  }
  window.ToolflowChat = {connect, picker};
})();
