// 设置页插件管理（IIFE，避免与基准经典脚本顶层词法重名；不使用 innerHTML）。
(function () {
  'use strict';

  var state = {
    catalog: [],
    repository: [],
    repositoryError: '',
    view: 'installed',
    upload: [],
    localAdmin: false,
    catalogLoaded: false,
    filter: '',
    loadError: '',
    loadSeq: 0,
    logSeq: 0,
    missingCore: [],
    diagnosticError: '',
    loading: false,
    busy: false,
    stopping: null,
    lastFocus: null,
    pendingFocus: null
  };

  function byId(id) { return document.getElementById(id); }

  function node(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function nameOf(item) { return (item && (item.name || item.id)) || ''; }

  function writesBlocked() {
    return state.busy || state.loading || !state.localAdmin || !!state.loadError;
  }

  function isCore(item) { return item.core === true || item.group === 'core'; }

  function sourceLabel(item) {
    switch (item.source) {
      case 'bundled': return '随应用预装';
      case 'official': return '官方扩展';
      case 'local': return '本地插件包';
      case 'repository': return '插件仓库';
      default: return '来源未记录';
    }
  }

  function compatibility(item) {
    if (item.compatible === false) return '不兼容';
    return item.compatible === true ? '兼容' : '兼容性未知';
  }

  function permissionText(perm) {
    if (perm?.trusted) return '内置可信（不拦截）';
    if (!perm?.declared) return '未声明（按最严格处理）';
    var p = perm.permissions || {};
    var parts = [];
    if (p.fs?.includes('read')) parts.push('文件读取');
    if (p.fs?.includes('write')) parts.push('文件写入');
    if (Array.isArray(p.http) && p.http.length) parts.push('联网 ' + p.http.join('、'));
    if (Array.isArray(p.capabilities)) parts.push(...p.capabilities);
    if (p.storage) parts.push('插件私有存储');
    ['git', 'python', 'shell', 'system', 'metrics', 'gallery'].forEach(function (k) { if (p[k]) parts.push(k); });
    return parts.join('、') || '无特权';
  }

  function drawDetails(item) {
    if (!Array.isArray(item.draw) || !item.draw.length) return [];
    var types = {source: '抽取来源', strategy: '抽取策略', engine: '抽取引擎'};
    var actions = {search: '搜索', sample: '抽样', draw: '抽取', reroll: '局部重抽', deterministic: '固定种子复现'};
    var lines = item.draw.map(function (entry) {
      var ops = entry.supports.map(key => Object.hasOwn(actions, key) ? actions[key] : key);
      var label = types[entry.kind] + ' ' + entry.id + ' v' + entry.version + ' · 协议 ' + entry.protocol;
      return ops.length ? label + ' · ' + ops.join('、') : label;
    });
    lines.push('宿主 ≥ ' + item.min_framework_version + ' · API ' + item.api + ' · SDK ' + item.sdk);
    lines.push('所需权限 · ' + permissionText(item.permissions));
    return lines;
  }

  const labels = {
    running:'运行中', loaded:'已加载', disabled:'已禁用', stopping:'停止中', removed:'已卸载',
    faulted:'故障', quarantined:'已隔离', waiting:'等待服务', blocked:'依赖阻塞', rejected:'包被拒',
    incompatible:'不兼容', fallback:'旧版运行中（重载失败）', close_failed:'停止失败', unknown:'状态未知'
  };
  function lifecycle(item) {
    if (state.stopping === item || item.lifecycle === 'stopping') return 'stopping';
    if (window.StudioUI?.pluginStatus) return window.StudioUI.pluginStatus.lifecycle(item);
    if (item.status === 'removed') return 'removed';
    if (item.close_failed) return 'close_failed';
    if (item.fallback) return 'fallback';
    if (item.fault || item.worker?.disabled || item.reason === 'worker') return 'quarantined';
    if (item.reason === 'version' || item.compatible === false) return 'incompatible';
    if (item.reason === 'manifest') return 'rejected';
    if (item.reason === 'dependency') return 'blocked';
    if (item.reason === 'service') return 'waiting';
    if (item.lifecycle === 'running' || item.lifecycle === 'loaded') return item.worker?.active > 0 ? 'running' : 'loaded';
    if (item.lifecycle && Object.hasOwn(labels,item.lifecycle)) return item.lifecycle;
    if (item.status === 'disabled') return 'disabled';
    if (item.status === 'loaded') return item.worker?.active > 0 ? 'running' : 'loaded';
    return 'faulted';
  }
  function reasonText(item) {
    const missing = (item.dependencies || []).filter(dep => dep.available === false);
    const reasons = missing.map(dep => (dep.required === false ? '可选服务不可用' : '缺少必需服务') + ' · ' +
      [dep.provider,dep.capability,dep.version].filter(Boolean).join(' / '));
    if (item.error) reasons.unshift(item.error);
    if (item.fault) reasons.push([item.fault.stage,item.fault.code].filter(Boolean).join(' · '));
    if (reasons.length) return reasons.join('；');
    return {
      rejected:'请核对插件包来源、文件完整性和清单', incompatible:'请更换与当前宿主兼容的版本',
      waiting:'服务尚未就绪，恢复后可手动重试', blocked:'请先恢复必需依赖',
      quarantined:'插件进程异常，修复后可手动重试', faulted:'请查看插件日志，修复后重试',
      stopping:'正在回收插件资源', disabled:'手动启用后可用'
    }[lifecycle(item)] || '';
  }
  function needsAttention(item) {
    return item.error || item.degraded || !['running','loaded','disabled','removed','stopping'].includes(lifecycle(item)) ||
      item.dependencies?.some(dep => dep.required && !dep.available);
  }
  function statusLabel(item) { return labels[lifecycle(item)]; }

  function statusClass(item) {
    if (needsAttention(item)) return 'pm-error';
    return ['running','loaded'].includes(lifecycle(item)) ? 'pm-loaded' : 'pm-disabled';
  }

  function openExternal(url) {
    if (window.BridgeSDK && typeof window.BridgeSDK.safeOpen === 'function') {
      window.BridgeSDK.safeOpen(url, { allowExternal: true });
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function actionButton(label, aria, cls, action, item) {
    var btn = node('button', cls || '', label);
    btn.type = 'button';
    btn.setAttribute('aria-label', aria);
    var write = action !== 'view' && action !== 'homepage';
    btn.disabled = write && writesBlocked();
    btn.onclick = function () {
      if (btn.disabled) return;
      if (action === 'view') return showDetail(item, btn);
      if (action === 'homepage') return openExternal(item.homepage);
      if (action === 'settings') return showSettings(item);
      runAction(action, item);
    };
    return btn;
  }

  // 同一操作可能需要多项能力，按插件与操作合并，避免在确认框中重复列出。
  function impactLines(item) {
    var groups = new Map();
    if (!Array.isArray(item.impacts)) return [];
    item.impacts.forEach(function (impact) {
      if (!impact || !impact.plugin || !impact.operation) return;
      if (!groups.has(impact.plugin)) {
        var label = impact.name && impact.name !== impact.plugin ? impact.name + ' (' + impact.plugin + ')' : impact.plugin;
        groups.set(impact.plugin, { label: label, operations: new Set() });
      }
      groups.get(impact.plugin).operations.add(impact.operation);
    });
    return Array.from(groups.values(), function (g) {
      return g.label + ' · ' + Array.from(g.operations).join('、');
    });
  }

  function impactNotice(item) {
    var lines = impactLines(item);
    if (!lines.length) return '';
    var more = lines.length > 10 ? '\n另有 ' + (lines.length - 10) + ' 个插件，完整列表请点「查看」。' : '';
    return '\n\n以下操作可能受影响\n• ' + lines.slice(0, 10).join('\n• ') + more;
  }

  function confirmFor(action, item) {
    var name = nameOf(item);
    if (action === 'uninstall' || action === 'archive') {
      var data = action === 'archive' ? '当前实例的插件私有数据也将单独归档，装回后需另行恢复。' : '保留插件私有数据。';
      return '卸载「' + name + '」？插件目录将移入 plugins-removed 归档，装回后保持关闭。' + data + impactNotice(item);
    }
    if (action === 'restore') {
      return '从本地归档装回「' + name + '」？装回后请在「已安装」中手动启用。';
    }
    if (action === 'rollback') {
      return '将「' + name + '」从 v' + item.version + ' 回滚到 v' + item.previous_version + '？仅回滚插件程序。' + impactNotice(item);
    }
    if (action === 'install-repository') {
      var title = (item.update ? '更新' : '安装') + '仓库插件「' + item.id + '」至 v' + item.version + '？请核对来源与包摘要。';
      return [title, ...drawDetails(item), 'SHA-256 ' + item.sha256].join('\n');
    }
    if (action === 'disable') {
      return '关闭「' + name + '」？关闭后当前实例会立即停止加载它，相关入口与其他插件的联动会失效，可随时在此页重新启用。' + impactNotice(item);
    }
    return '';
  }

  function setBusy(value) {
    state.busy = !!value;
    render();
  }

  function refreshCatalog() {
    var seq = ++state.loadSeq;
    state.loading = true;
    render();
    return api('/api/plugins', { timeout: 8000 }).then(function (data) {
      if (seq !== state.loadSeq) return false;
      if (!data || typeof data !== 'object' || !Array.isArray(data.catalog)) {
        throw new Error('插件列表返回格式不正确');
      }
      state.catalog = data.catalog;
      window.StudioUI?.pluginStatus?.sync(state.catalog);
      state.repository = Array.isArray(data.repository) ? data.repository : [];
      state.repositoryError = data.repository_error || '';
      state.localAdmin = data.local_admin === true;
      state.missingCore = state.localAdmin
        ? state.missingCore.filter(id => !state.catalog.some(item => item.id === id)) : [];
      if (!state.localAdmin) {
        state.diagnosticError = '';
        for (var id of ['pluginLogBox', 'pluginDiagHint', 'pluginSettingsBox']) {
          var element = byId(id);
          if (element) element.textContent = '';
        }
      }
      state.catalogLoaded = true;
      state.loadError = '';
      return data;
    }).catch(function (e) {
      if (seq !== state.loadSeq) return false;
      state.loadError = '读取插件信息失败：' + (e && e.message ? e.message : String(e));
      return false;
    }).then(function (ok) {
      if (seq === state.loadSeq) {
        state.loading = false;
        render();
      }
      return seq === state.loadSeq && ok;
    });
  }

  function load() {
    if (state.busy || state.loading) return Promise.resolve(false);
    return refreshCatalog().then(function (snapshot) {
      if (snapshot) {
        if (Array.isArray(snapshot.panels)) window.agentBridgePanels?.refresh?.(snapshot);
        try { refreshPluginLogs(); } catch (e) { /* 日志面板可选 */ }
        try { loadPluginSettings(); } catch (e) { /* 设置面板可选 */ }
      }
      return !!snapshot;
    });
  }

  function reloadCatalog() {
    return refreshCatalog().then(Boolean);
  }

  async function refreshAfterChange(packageChanged) {
    // 启停后只取一次目录。共享本轮结果，独立刷新仍会重新查询。
    var snapshot = await refreshCatalog();
    if (snapshot) {
      if (packageChanged || state.catalog.some(item => item.settings_count)) loadPluginSettings();
      else if (byId('pluginSettingsBox')) byId('pluginSettingsBox').textContent = '';
      if (packageChanged) refreshPluginLogs();
    }
    // 两个视图互相独立，任一个刷新失败都不影响管理结果。
    await Promise.allSettled([
      Promise.resolve().then(() => window.agentBridgePanels?.refresh?.(snapshot)),
      Promise.resolve().then(() => typeof loadExtras === 'function' && loadExtras(snapshot))
    ]);
  }

  function packageToast(label, res, displayName) {
    var warnings = (res.warnings || []).map(function (w) {
      return w === 'leftover_staging' ? '留下临时目录，请查看排障说明' : w;
    });
    var message = label + ' ' + (displayName || res.id) + (res.version ? ' v' + res.version : '');
    if (res.loaded === false && !res.removed) message += '（未加载，请在「已安装」按状态选择「启用」或「重试」）';
    toast([message].concat(warnings).join('，'));
  }

  async function runAction(action, item) {
    if (writesBlocked()) return;
    var message = confirmFor(action, item);
    if (message && !window.confirm(message)) return;
    var body = { id: item.id };
    if (action === 'archive') {
      closeDetail(byId('pluginDetailDialog'));
      body.archive_data = true;
      action = 'uninstall';
    }
    var packageAction = {
      uninstall: '已卸载', restore: '已装回', rollback: '已回滚',
      'install-repository': item.update ? '已更新' : '已安装'
    }[action];
    if (packageAction) body.confirm = true;
    if (action === 'install-repository') {
      body.version = item.version;
      body.sha256 = item.sha256;
      body.upgrade = item.update === true;
    }
    if (action === 'disable' || action === 'uninstall') {
      state.stopping = item;
      window.StudioUI?.pluginStatus?.sync(state.catalog.map(row => row === item ? {...row, lifecycle:'stopping'} : row));
    }
    setBusy(true);
    try {
      var res = await api('/api/plugins/' + action, { method: 'POST', body: JSON.stringify(body) });
      if (action === 'reload') {
        if (res && res.fallback) toast('重载失败，仍在使用旧版本，请查看错误');
        else if (res && res.loaded === false) toast('重载失败：' + (res.error || '请查看日志与错误'));
        else toast('已重载 ' + nameOf(item));
      } else if (action === 'enable') {
        if (res && res.loaded === false) toast('加载失败，请查看错误后重试');
        else if (res && res.fallback === true) toast('重试失败，仍在使用旧版本，请查看错误');
        else toast('已启用 ' + nameOf(item));
      } else if (action === 'disable') {
        toast('已关闭 ' + nameOf(item));
      } else {
        packageToast(packageAction, res, nameOf(item));
        state.view = action === 'uninstall' ? 'removed' : 'installed';
      }
      await refreshAfterChange(!!packageAction);
    } catch (e) {
      toast(e && e.message ? e.message : String(e));
      await refreshAfterChange(false);
    } finally {
      if (state.stopping) window.StudioUI?.pluginStatus?.sync(state.catalog);
      state.stopping = null;
      state.pendingFocus = { itemId: item.id, action: action };
      setBusy(false);
    }
  }

  function restoreDetailFocus() {
    var focus = state.lastFocus;
    state.lastFocus = null;
    if (focus && focus.isConnected && typeof focus.focus === 'function') focus.focus();
  }

  function closeDetail(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === 'function') {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
      restoreDetailFocus();
    }
  }

  function appendKV(host, label, value) {
    var row = node('div', 'kv');
    row.appendChild(node('span', '', label));
    row.appendChild(node('span', '', value === '' || value === null || value === undefined ? '—' : value));
    host.appendChild(row);
  }

  function showDetail(item, trigger) {
    var dialog = byId('pluginDetailDialog');
    var title = byId('pluginDetailTitle');
    var body = byId('pluginDetailBody');
    if (!dialog || !title || !body) return;
    state.lastFocus = trigger || null;
    title.textContent = nameOf(item);
    while (body.firstChild) body.removeChild(body.firstChild);
    appendKV(body, '名称', nameOf(item));
    appendKV(body, 'ID', item.id);
    appendKV(body, '版本', item.version || '—');
    appendKV(body, '来源', sourceLabel(item));
    if (item.sha256) appendKV(body, '包 SHA-256', item.sha256);
    if (item.archive) appendKV(body, '程序归档', 'plugins-removed/' + item.archive);
    if (item.data_archive) appendKV(body, '私有数据归档', 'plugin-data-removed/' + item.data_archive);
    appendKV(body, '兼容性', compatibility(item));
    if (item.previous_version) appendKV(body, '上个版本', item.previous_version);
    if (window.StudioUI?.pluginStatus) {
      const row = node('div', 'kv');
      row.appendChild(node('span', '', '状态'));
      row.appendChild(window.StudioUI.pluginStatus.create(item.id));
      body.appendChild(row);
    } else appendKV(body, '状态', statusLabel(item));
    if (reasonText(item)) appendKV(body, '原因', reasonText(item));
    appendKV(body, '简介', item.description || item.summary || '（无简介）');
    appendKV(body, '作者', item.author || '—');
    appendKV(body, '分组', isCore(item) ? '核心底座模块' : '扩展工作台');
    if (isCore(item)) appendKV(body, '核心保护', '随主程序维护。旧版的关闭、卸载记录不再阻止核心组件加载。');
    if (item.official === false && item.api === 1 && item.status !== 'removed') {
      appendKV(body, '旧插件迁移', '请核对清单。若为旧版，请备份原实例资料，向作者获取 API 2 独立进程版。迁移步骤见手册「插件开发」。');
    }
    appendKV(body, 'API 版本', item.api);
    appendKV(body, '最低框架版本', item.min_framework_version || '—');
    if (item.execution) appendKV(body, '执行方式', item.execution === 'process' ? '独立进程' : '同进程');
    appendKV(body, '命令 / 路由 / 能力 / 钩子',
      (item.commands || 0) + ' / ' + (item.routes || 0) + ' / ' + (item.capabilities || 0) + ' / ' + (item.hooks || 0));
    var panels = Array.isArray(item.panels) ? item.panels : [];
    appendKV(body, '面板', panels.length ? panels.map(function (p) { return (p.title || p.id) + ' (' + p.id + ')'; }).join('、') : '—');
    impactLines(item).forEach(function (line) { appendKV(body, '停用影响', line); });
    if (Array.isArray(item.dependencies)) {
      item.dependencies.forEach(function (dep) {
        if (!dep || !dep.provider || !dep.operation) return;
        var source = dep.provider + (dep.capability ? ' / ' + dep.capability : '');
        var label = dep.required === false ? '可选依赖' : '功能依赖';
        if (!dep.available) label = dep.required === false ? '缺少可选依赖' : '缺少依赖';
        appendKV(body, label, dep.operation + ' · ' + source);
      });
    }
    var w = item.worker;
    if (w) {
      appendKV(body, '进程状态',
        (w.disabled ? '已停用' : '活跃 ' + w.active + '/' + w.max_concurrency) + ' · 连续失败 ' + (w.failures || 0) + ' 次');
    }
    if (item.fault) appendKV(body, '故障阶段与代码', item.fault.stage + ' · ' + item.fault.code);
    var perm = item.permissions;
    if (perm && typeof perm === 'object') {
      appendKV(body, '权限', permissionText(perm));
    }
    if (item.permission_warning) appendKV(body, '权限提醒', item.permission_warning);
    if (item.settings_count) appendKV(body, '声明式设置', item.settings_count + ' 项');
    if (!isCore(item) && !['removed','stopping'].includes(lifecycle(item)) && state.localAdmin) {
      var archive = '卸载并归档私有数据';
      body.appendChild(actionButton(archive, archive + ' ' + nameOf(item), 'danger expert-only', 'archive', item));
    }
    if (item.homepage) {
      var row = node('div', 'row');
      row.appendChild(actionButton('插件库', '打开 ' + nameOf(item) + ' 的插件库', '', 'homepage', item));
      body.appendChild(row);
    }
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function renderRow(item) {
    var row = node('div', 'plugin-manage-row');
    row.dataset.pluginId = item.id;
    var main = node('div', 'plugin-manage-main');
    main.appendChild(node('span', 'plugin-manage-name', nameOf(item)));
    var info = [item.id, item.version && 'v' + item.version, sourceLabel(item)];
    if (item.compatible != null) info.push(compatibility(item));
    main.appendChild(node('span', 'hint', info.filter(Boolean).join(' · ')));
    var badge = window.StudioUI?.pluginStatus?.create(item.id) || node('span', 'pm-badge ' + statusClass(item), statusLabel(item));
    main.appendChild(badge);
    row.appendChild(main);
    if (item.summary) row.appendChild(node('div', 'plugin-manage-desc hint', item.summary));
    const phase = lifecycle(item), reason = reasonText(item);
    if (reason) row.appendChild(node('div', needsAttention(item) ? 'plugin-manage-error' : 'hint', reason));
    if (isCore(item) && item.status === 'error') {
      row.appendChild(node('div', 'hint', '请查看错误，排除故障后点「重试」。缺少程序文件时，请备份资料并修复主程序。'));
    }
    if (item.status === 'removed') {
      row.appendChild(node('div', 'hint', item.can_restore ? '可从本地归档装回' : '本地归档不可用，可从插件仓库或本地包重新安装。'));
    }
    var actions = node('div', 'plugin-manage-actions');
    var nm = nameOf(item);
    actions.appendChild(actionButton('查看', '查看 ' + nm, '', 'view', item));
    if (phase === 'stopping') {
      row.appendChild(actions);
      return row;
    }
    if (item.settings_count && item.status === 'loaded') actions.appendChild(actionButton('设置', '设置 ' + nm, '', 'settings', item));
    if (phase === 'removed') {
      if (item.can_restore && !isCore(item)) actions.appendChild(actionButton('装回', '装回 ' + nm, 'primary', 'restore', item));
    } else if (phase === 'disabled') {
      actions.appendChild(actionButton('启用', '启用 ' + nm, 'primary', 'enable', item));
    } else if (['loaded','running','fallback','close_failed'].includes(phase)) {
      if (item.close_failed && !isCore(item)) actions.appendChild(actionButton('重试关闭', '重试关闭 ' + nm, 'danger', 'disable', item));
      else if (item.fallback) actions.appendChild(actionButton('重试加载', '重试加载 ' + nm, 'primary', 'enable', item));
      else actions.appendChild(actionButton('重载', '重载 ' + nm, '', 'reload', item));
    } else if (!['rejected','incompatible'].includes(phase)) {
      actions.appendChild(actionButton('重试', '重试 ' + nm, 'primary', 'enable', item));
    }
    if (!isCore(item) && item.status !== 'removed') {
      if (item.status !== 'disabled' && !item.close_failed && !item.fallback) {
        actions.appendChild(actionButton('关闭', '关闭 ' + nm, '', 'disable', item));
      }
      if (item.previous_version) actions.appendChild(actionButton('回滚', '回滚 ' + nm + ' 到 v' + item.previous_version, '', 'rollback', item));
      actions.appendChild(actionButton('卸载', '卸载 ' + nm, 'danger expert-only', 'uninstall', item));
    }
    if (item.homepage) actions.appendChild(actionButton('插件库', '打开 ' + nm + ' 的插件库', '', 'homepage', item));
    row.appendChild(actions);
    return row;
  }

  function repositoryRow(item, installed) {
    var row = node('div', 'plugin-manage-row');
    row.dataset.pluginId = item.id;
    var main = node('div', 'plugin-manage-main');
    var versions = 'v' + item.version;
    if (item.update && installed?.version) versions = 'v' + installed.version + ' → ' + versions;
    main.appendChild(node('span', 'plugin-manage-name', item.id));
    const origin = item.official === true ? '官方扩展 ID' : item.official === false ? '社区扩展' : '来源未记录';
    main.appendChild(node('span', 'hint', versions + ' · ' + origin));
    main.appendChild(node('span', item.compatible ? 'pm-badge pm-loaded' : 'pm-badge pm-error', compatibility(item)));
    row.appendChild(main);
    if (item.metadata_error) row.appendChild(node('div', 'plugin-manage-error', item.metadata_error));
    drawDetails(item).forEach(line => row.appendChild(node('div', 'hint', line)));
    row.appendChild(node('div', 'pm-digest hint', 'SHA-256 ' + item.sha256));
    if (item.installed && !item.update) {
      var current = installed?.version ? '已安装 v' + installed.version : '已安装';
      main.appendChild(node('span', 'pm-badge', current));
    } else if (item.compatible && !(installed && isCore(installed))) {
      var actions = node('div', 'plugin-manage-actions');
      var label = item.update ? '更新' : '安装';
      var button = actionButton(label, label + ' ' + item.id + ' v' + item.version, 'primary', 'install-repository', item);
      if (state.repositoryError) button.disabled = true;
      actions.appendChild(button);
      row.appendChild(actions);
    }
    return row;
  }

  function renderViews(box, focusView) {
    var installed = state.catalog.filter(item => item.status !== 'removed');
    var views = [
      ['installed', '已安装', installed],
      ['removed', '已卸载', state.catalog.filter(item => item.status === 'removed')],
      ['updates', '可用更新', state.repository.filter(item => item.update && item.compatible)],
      ['repository', '插件仓库', state.repository],
      ['issues', '诊断', installed.filter(needsAttention)]
    ];
    var controls = node('div', 'pm-views');
    box.appendChild(controls);
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', '插件列表');
    var active;
    views.forEach(function ([key, label, entries]) {
      var count = entries.length + (key === 'issues' ? state.missingCore.length : 0);
      var btn = node('button', '', label + '（' + count + '）');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(key === state.view));
      btn.onclick = function () {
        state.view = key;
        render(true);
      };
      controls.appendChild(btn);
      if (key === state.view) {
        active = entries;
        if (focusView) btn.focus();
      }
    });
    return active;
  }

  function render(focusView) {
    var box = byId('pluginManageBox');
    var hint = byId('pluginManageHint');
    var refreshBtn = byId('pluginManageRefresh');
    if (refreshBtn) refreshBtn.disabled = state.busy || state.loading;
    state.upload.forEach(el => { el.disabled = writesBlocked(); });
    if (hint) {
      if (!state.catalogLoaded) {
        hint.textContent = '';
      } else {
        var loaded = 0, disabled = 0, error = 0;
        state.catalog.forEach(function (it) {
          const phase = lifecycle(it);
          if (['loaded','running','fallback'].includes(phase)) loaded += 1;
          else if (phase === 'disabled') disabled += 1;
          else if (phase !== 'removed' && phase !== 'stopping') error += 1;
        });
        var base = '已加载 ' + loaded + ' · 已禁用 ' + disabled + ' · 加载失败 ' + error;
        if (!state.localAdmin) base += '。当前会话只读，仅本机管理员可管理插件。';
        hint.textContent = base;
      }
    }
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    var entries = state.catalogLoaded ? renderViews(box, focusView) : [];
    if (state.loadError) {
      var err = node('div', 'pm-error-banner', state.loadError + (state.catalogLoaded && state.catalog.length ? '（列表可能过期，请刷新重试）' : ''));
      err.setAttribute('role', 'status');
      box.appendChild(err);
    }
    if (!state.catalogLoaded) {
      state.pendingFocus = null;
      if (state.loading || !state.loadError) box.appendChild(node('div', 'hint', '加载中…'));
      return;
    }
    if (state.repositoryError) {
      var warning = node('div', 'pm-error-banner', '插件仓库：' + state.repositoryError);
      warning.setAttribute('role', 'status');
      box.appendChild(warning);
    }
    var term = (state.filter || '').trim().toLowerCase();
    var diagnosticError = state.view === 'issues' && state.diagnosticError;
    if (diagnosticError) box.appendChild(node('div', 'pm-error-banner', diagnosticError));
    var missing = state.view === 'issues' ? state.missingCore.filter(id => id.includes(term)) : [];
    if (missing.length) {
      box.appendChild(node('div', 'pm-error-banner', '核心组件未列出：' + missing.join('、') +
        '。请先刷新列表。若仍缺失，请退出后台服务、备份资料并修复主程序，重开后再检查。'));
    }
    var items = entries.filter(function (item) {
      if (!term) return true;
      return [item.name, item.id, item.summary, item.description, statusLabel(item), reasonText(item)].join(' ').toLowerCase().indexOf(term) >= 0;
    });
    if (!items.length) {
      state.pendingFocus = null;
      if (missing.length || diagnosticError || state.loadError) return;
      var empty = {
        installed: '没有插件。', removed: '没有已卸载的插件。', updates: '没有可用更新。',
        repository: '插件仓库暂无条目。', issues: '当前没有插件异常。'
      };
      box.appendChild(node('div', 'hint', term ? '没有匹配的插件。' : empty[state.view]));
      return;
    }
    if (state.view === 'repository' || state.view === 'updates') {
      var installed = new Map(state.catalog.filter(p => p.status !== 'removed').map(p => [p.id, p]));
      items.forEach(item => box.appendChild(repositoryRow(item, installed.get(item.id))));
    } else {
      [false, true].forEach(function (core) {
        var rows = items.filter(item => isCore(item) === core);
        if (!rows.length) return;
        var title = core ? '核心底座模块' : '扩展工作台';
        box.appendChild(node('div', 'hint pm-group-title', title + '（' + rows.length + '）'));
        rows.forEach(item => box.appendChild(renderRow(item)));
      });
    }
    if (state.pendingFocus) {
      var pending = state.pendingFocus;
      state.pendingFocus = null;
      var row = null;
      for (var i = 0; i < box.children.length; i++) {
        if (box.children[i].dataset && box.children[i].dataset.pluginId === pending.itemId) {
          row = box.children[i];
          break;
        }
      }
      var target = null;
      if (row) {
        var wanted = pending.action === 'disable' ? '启用' : (pending.action === 'enable' ? '关闭' : null);
        var buttons = row.children.length ? row.children[row.children.length - 1] : null;
        if (wanted && buttons && buttons.children) {
          for (var j = 0; j < buttons.children.length; j++) {
            if (buttons.children[j].textContent === wanted) { target = buttons.children[j]; break; }
          }
        }
        if (!target && buttons && buttons.children && buttons.children.length) target = buttons.children[0];
      }
      if (!target && refreshBtn) target = refreshBtn;
      if (target && typeof target.focus === 'function' && !target.disabled) target.focus();
    }
  }

  // ---- 插件日志 / 声明式设置 / 本地插件包（K-10 / K-08 / K-21） ----
  function refreshPluginLogs() {
    var box = byId('pluginLogBox');
    if (!box || !state.localAdmin) return;
    var seq = ++state.logSeq;
    var catalog = state.catalog;
    function current() { return seq === state.logSeq && catalog === state.catalog && state.localAdmin; }
    var filter = byId('pluginLogFilter');
    if (filter && filter.options) {
      var previous = filter.value;
      filter.replaceChildren(node('option', '', '全部插件'));
      filter.firstChild.value = '';
      state.catalog.forEach(function (item) {
        var opt = document.createElement('option');
        opt.value = item.id; opt.textContent = nameOf(item) + ' (' + item.id + ')';
        filter.appendChild(opt);
      });
      if (state.catalog.some(item => item.id === previous)) filter.value = previous;
    }
    var plugin = filter ? filter.value : '';
    api('/api/plugins/logs?limit=120' + (plugin ? '&plugin=' + encodeURIComponent(plugin) : ''), { timeout: 6000 }).then(function (data) {
      if (!current() || !data || !Array.isArray(data.items)) return;
      box.textContent = data.items.length ? data.items.map(function (it) {
        return new Date((it.ts || 0) * 1000).toLocaleTimeString() + ' [' + it.level + '] [' + it.plugin + '/' + it.category + '] ' + it.message + (it.detail ? '\n  ' + it.detail : '');
      }).join('\n') : '（没有插件日志）';
    }).catch(function (e) {
      if (current()) box.textContent = '读取失败：' + (e && e.message ? e.message : String(e));
    });
    api('/api/plugins/diagnostics', { timeout: 6000 }).then(function (diag) {
      var hint = byId('pluginDiagHint');
      if (!current()) return;
      if (!diag) throw Error('诊断结果为空');
      // 有目录的故障项已有「查看 / 重试」。缺少目录的核心组件只提示修复主程序。
      var missing = (diag.missing_core || []).filter(id => !catalog.some(item => item.id === id));
      if (state.diagnosticError || missing.join() !== state.missingCore.join()) {
        state.diagnosticError = '';
        state.missingCore = missing;
        render();
      }
      if (!hint) return;
      var pkgs = diag.packages || {};
      var names = Object.keys(pkgs);
      hint.textContent = names.length ? ('本地安装记录：' + names.map(function (k) {
        var p = pkgs[k] || {};
        return k + ' v' + (p.version || '?') + (p.previous && p.previous.length ? '（可回滚）' : '');
      }).join('、')) : '暂无插件包安装记录。';
    }).catch(function (e) {
      var hint = byId('pluginDiagHint');
      if (!current()) return;
      state.missingCore = [];
      state.diagnosticError = '读取诊断失败，请刷新重试：' + e.message;
      if (hint) hint.textContent = state.diagnosticError;
      render();
    });
  }

  let settingsRead;
  async function showSettings(item) {
    if (writesBlocked() || !state.catalog.includes(item)) return;
    await settingsRead;
    if (writesBlocked() || !state.catalog.includes(item)) return;
    const entry = Array.from(byId('pluginSettingsBox')?.children || []).find(row => row.dataset.pluginId === item.id);
    if (!entry) return toast('设置暂不可用，请刷新插件列表');
    entry.scrollIntoView?.({block:'center'});
    entry.focus({preventScroll:true});
  }

  function loadPluginSettings() {
    var box = byId('pluginSettingsBox');
    if (!box || !state.localAdmin) return;
    const catalog = state.catalog;
    const current = () => state.localAdmin && catalog === state.catalog;
    box.textContent = '读取设置中…';
    settingsRead = api('/api/plugin-settings', { timeout: 6000 }).then(function (data) {
      if (!current()) return;
      if (!Array.isArray(data?.plugins)) throw Error('设置列表格式无效');
      box.textContent = '';
      if (!data.plugins.length) {
        box.appendChild(node('div', 'hint', '当前没有插件声明 settings。'));
        return;
      }
      data.plugins.forEach(function (plugin) {
        var wrap = node('div', 'plugin-settings-item');
        wrap.dataset.pluginId = plugin.id;
        wrap.tabIndex = -1;
        wrap.appendChild(node('strong', '', (plugin.name || plugin.id) + '（' + plugin.id + '）'));
        var inputs = {};
        (plugin.schema || []).forEach(function (field) {
          var line = node('div', 'ps-field');
          var label = node('label', '', field.label || field.id);
          line.appendChild(label);
          var input;
          if (field.type === 'boolean') {
            input = node('input'); input.type = 'checkbox'; input.checked = !!plugin.values[field.id];
          } else if (field.type === 'select') {
            input = node('select');
            (field.options || []).forEach(function (opt) {
              var o = node('option', '', opt.label || opt.value); o.value = opt.value; input.appendChild(o);
            });
            input.value = plugin.values[field.id] != null ? String(plugin.values[field.id]) : '';
          } else if (field.type === 'text') {
            input = node('textarea'); input.rows = 3; input.value = plugin.values[field.id] != null ? String(plugin.values[field.id]) : '';
          } else {
            input = node('input');
            input.type = field.type === 'number' || field.type === 'port' ? 'number' : 'text';
            if (field.type === 'number' || field.type === 'port') {
              if (field.min != null) input.min = field.min;
              if (field.max != null) input.max = field.max;
              if (field.step != null) input.step = field.step;
            }
            input.value = plugin.values[field.id] != null ? String(plugin.values[field.id]) : '';
          }
          input.setAttribute('aria-label', field.label || field.id);
          line.appendChild(input);
          if (field.description) line.appendChild(node('div', 'hint', field.description));
          if (field.warning) line.appendChild(node('div', 'ps-warning', field.warning));
          inputs[field.id] = { input: input, field: field };
          wrap.appendChild(line);
        });
        var save = node('button', 'primary', '保存设置'); save.type = 'button';
        save.onclick = async function () {
          if (!current() || writesBlocked() || save.disabled) return;
          save.disabled = true;
          var values = {};
          Object.keys(inputs).forEach(function (key) {
            var entry = inputs[key], field = entry.field, input = entry.input;
            if (field.type === 'boolean') values[key] = !!input.checked;
            else if (field.type === 'number' || field.type === 'port') {
              var num = Number(input.value);
              values[key] = (field.integer || field.type === 'port') ? Math.trunc(num) : num;
            } else values[key] = input.value;
          });
          try {
            await api('/api/plugin-settings', { method: 'POST', body: JSON.stringify({ id: plugin.id, values: values }) });
            toast('已保存 ' + (plugin.name || plugin.id) + ' 的设置');
          } catch (e) { toast(e && e.message ? e.message : String(e)); }
          finally { save.disabled = false; }
        };
        wrap.appendChild(save);
        box.appendChild(wrap);
      });
    }).catch(function (e) {
      if (current()) box.textContent = '读取插件设置失败：' + (e && e.message ? e.message : String(e));
    });
  }

  function bindPackageInstall() {
    var btn = byId('pluginPackageInstall');
    var fileInput = byId('pluginPackageFile');
    if (!btn || !fileInput) return;
    var upgrade = node('button', '', '升级本地插件');
    upgrade.type = 'button';
    btn.parentNode.appendChild(upgrade);
    state.upload = [btn, fileInput, upgrade];
    state.upload.forEach(el => { el.disabled = true; });
    btn.onclick = () => install(false);
    upgrade.onclick = () => install(true);

    async function install(replace) {
      if (writesBlocked()) return;
      var file = fileInput.files && fileInput.files[0];
      if (!file) { toast('请选择 .zip 插件包'); return; }
      var action = replace ? '升级本地插件' : '安装本地插件包';
      var detail = replace ? '将替换同一 ID 的受管插件，请核对来源和版本。' : '仅安装新插件，请确认包的来源可信。';
      if (!window.confirm(action + '「' + file.name + '」？' + detail)) return;
      setBusy(true);
      try {
        var body = { archive_base64: await fileToBase64(file), confirm: true };
        if (replace) body.upgrade = true;
        var res = await api('/api/plugins/install-local', { method: 'POST', body: JSON.stringify(body) });
        packageToast(res.upgraded ? '已升级' : '已安装', res);
        fileInput.value = '';
        state.view = 'installed';
        await refreshAfterChange(true);
        state.pendingFocus = { itemId: res.id, action: 'install-local' };
      } catch (e) {
        toast(e && e.message ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    }
  }

  function bind() {
    var refreshBtn = byId('pluginManageRefresh');
    if (refreshBtn) refreshBtn.onclick = function () { load(); };
    var filter = byId('pluginManageFilter');
    if (filter) filter.oninput = function () { state.filter = filter.value || ''; render(); };
    var logRefresh = byId('pluginLogRefresh');
    if (logRefresh) logRefresh.onclick = function () { refreshPluginLogs(); };
    var logFilter = byId('pluginLogFilter');
    if (logFilter) logFilter.onchange = function () { refreshPluginLogs(); };
    var logClear = byId('pluginLogClear');
    if (logClear) logClear.onclick = async function () {
      if (!window.confirm('清空插件日志？')) return;
      try {
        var f = byId('pluginLogFilter');
        await api('/api/plugins/logs/clear', { method: 'POST', body: JSON.stringify(f && f.value ? { plugin: f.value } : {}) });
        refreshPluginLogs();
      } catch (e) { toast(e && e.message ? e.message : String(e)); }
    };
    bindPackageInstall();
    var dialog = byId('pluginDetailDialog');
    var closeBtn = byId('pluginDetailClose');
    if (dialog) {
      if (closeBtn) closeBtn.onclick = function () { closeDetail(dialog); };
      if (typeof dialog.addEventListener === 'function') {
        dialog.addEventListener('cancel', function (ev) {
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          closeDetail(dialog);
        });
        dialog.addEventListener('close', restoreDetailFocus);
        dialog.addEventListener('click', function (ev) {
          if (ev && ev.target === dialog) closeDetail(dialog);
        });
      }
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  window.agentBridgePluginManage = {
    load: load,
    refresh: load,
    reloadCatalog: reloadCatalog,
    render: render,
    _state: state
  };
})();
