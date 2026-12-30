// Local administrator UI shared by Creative Studio and workflow tools.
(() => {
  'use strict';
  const requirements = {
    codex: '新版 codex exec · 使用默认登录，忽略个人配置文件',
    claude: '新版 Claude Code · 安全模式',
    agy: 'Antigravity CLI (agy) · 严格审批模式',
    zcode: '支持 app-server 的 ZCode CLI 或桌面版 · 桌面版需要 Node.js 24',
    dsh: '官方 npm 版 DSH 0.4+ · Node.js，单次启用 DSH 已有登录'
  };
  function label(model) {
    return model.model + (model.agent ? ' · 本机 Agent' : ' · ' + new URL(model.url).host);
  }
  function element(tag, text, cls) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  let mutation;
  function panel(api, changed, changing) {
    const details = element('details', '', 'agent-bindings ac-fold');
    const body = element('div');
    const status = element('div', '', 'hint');
    status.setAttribute('role', 'status');
    const list = element('div');
    const refresh = element('button', '重新检测');
    details.append(element('summary', '绑定本机 Agent'), body);
    body.append(element('small', '请在客户端先登录。仅发送文字，Agent 可能联网、使用账户额度并保留会话。'),
      list, status, refresh);
    let busy = false;
    async function load(agent) {
      if (busy || mutation) return;
      busy = true;
      list.inert = refresh.disabled = true;
      try {
        if (agent) {
          const message = agent.id ? '解绑 ' + agent.name + ' 并停止使用它的请求？' :
            '允许 Bridge Studio 通过下列本机程序发起文字对话？\n\n' + agent.paths.join('\n') +
            '\n\n' + requirements[agent.agent] + '。\n请核对程序来源。发送时该程序使用已有登录及自身服务，可能联网、计费并记录会话。';
          if (!confirm(message)) return;
          const action = agent.id ? {remove:agent.id} : {bind:agent.agent, stamp:agent.stamp, confirm:true};
          changing(true);
          status.textContent = agent.id ? '正在解绑…' : '正在绑定…';
          try {
            mutation = api('configure', {...action, models_only:true});
            const result = await mutation;
            const preferred = result.models.find(m => m.agent === agent.agent);
            changed(result.models, preferred?.id);
          } finally {
            mutation = null;
            changing(false);
          }
        }
        status.textContent = '正在检测可用程序…';
        const {agents} = await api('agents', {});
        list.replaceChildren();
        for (const item of agents) {
          const row = element('div', '', 'row');
          const title = element('span', item.name, 'grow');
          const action = element('button', item.id ? '解绑' : item.stamp ? '绑定' : '未找到');
          action.disabled = !item.id && !item.stamp;
          action.onclick = () => load(item);
          const detail = item.changed ? '安装已更改，请先解绑' : item.id ? '已绑定' : requirements[item.agent];
          row.append(title, element('small', detail, 'hint'), action);
          list.append(row);
        }
        status.textContent = agents.some(a => !a.stamp) ? '可将官方 CLI 加入 PATH 后重启面板再检测。' : '';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        busy = false;
        list.inert = refresh.disabled = false;
      }
    }
    details.ontoggle = () => { if (details.open) load(); };
    refresh.onclick = () => load();
    return details;
  }
  window.BridgeAgentBindings = {panel, label, ready:() => mutation};
})();
