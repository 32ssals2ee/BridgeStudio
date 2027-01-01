/* Layout preferences only. The host supplies the current capabilities and image data. */
(() => {
  'use strict';
  const {layoutStore, savePreset: putPreset} = window.WorkbenchGrid;
  const defaults = {sidebar:'right', width:360, toolbar:true, thumbnails:true,
    promptStyle:'color', openMode:'fit', wheel:'zoom'};
  const choices = {
    sidebar:['right', 'left', 'hidden'], promptStyle:['color', 'plain'],
    openMode:['fit', 'actual', 'fullscreen'], wheel:['zoom', 'page', 'scroll']
  };
  const flags = ['hidden', 'collapsed'];
  const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(id) &&
    !Object.hasOwn(Object.prototype, id);
  const sceneOf = options => validId(options.scene) ? options.scene : 'preview';
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const unique = list => [...new Set(list.filter(validId))];
  const listeners = new Set();
  const plugins = new Map();
  let panel, request = 0, retries = 0;
  let message = '', writing = false;

  function report(text) {
    message = text;
    if (panel) panel.showStatus();
    else if (text && typeof window.toast === 'function') window.toast(text);
  }

  function emit(refresh = true) {
    panel?.render();
    if (!refresh) return;
    for (const listener of [...listeners]) {
      try {
        const pending = listener();
        if (pending?.then) Promise.resolve(pending).catch(() => report('界面设置更新失败，请重新打开预览'));
      } catch { report('界面设置更新失败，请重新打开预览'); }
    }
  }

  // Per-module booleans let a scene show a globally hidden module without
  // pinning every other module to today's defaults. Also read flat v1 lists.
  function layout(input) {
    const result = {};
    if (!input || typeof input !== 'object') return result;
    if (Number.isFinite(input.width)) result.width = Math.min(640, Math.max(240, Math.round(input.width)));
    for (const key of ['toolbar', 'thumbnails']) {
      if (typeof input[key] === 'boolean') result[key] = input[key];
    }
    for (const [key, values] of Object.entries(choices)) {
      if (values.includes(input[key])) result[key] = input[key];
    }
    if (Array.isArray(input.order)) result.order = unique(input.order);
    for (const key of flags) {
      const value = input[key];
      if (Array.isArray(value)) result[key] = Object.fromEntries(unique(value).map(id => [id, true]));
      else if (value && typeof value === 'object') {
        result[key] = Object.fromEntries(Object.entries(value).filter(([id, flag]) => validId(id) && typeof flag === 'boolean'));
      }
    }
    return result;
  }

  function decode(raw) {
    let data;
    try { data = JSON.parse(raw); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      report('界面设置已损坏，暂用默认布局');
    }
    const result = {version:2, global:{}, scenes:Object.create(null), presets:[]};
    if (!data || typeof data !== 'object') return result;
    if (data.version > 2) {
      report('界面设置来自较新版本，本次调整仅在本页生效');
      return {...result, readOnly:true};
    }
    result.global = layout(data.global ?? data);
    for (const [id, scene] of Object.entries(data.scenes || {})) {
      if (validId(id)) result.scenes[id] = layout(scene);
    }
    const presets = new Map();
    if (Array.isArray(data.presets)) {
      for (const item of data.presets) {
        const name = typeof item?.name === 'string' && item.name.trim();
        const fields = layout(item);
        if (name && Object.keys(fields).length) presets.set(name, {name, ...fields});
      }
    }
    result.presets = [...presets.values()];
    return result;
  }

  // Rebase independent edits. Conflicting changes to one field or named preset
  // must be reviewed against the latest saved value before trying again.
  function merge(base, ours, theirs, recovering) {
    if (theirs.readOnly) return null;
    function apply(before, next, target, moduleFlags = true) {
      for (const key of new Set([...Object.keys(before), ...Object.keys(next)])) {
        if (same(before[key], next[key])) continue;
        if (moduleFlags && flags.includes(key)) {
          const values = target[key] || {};
          if (!apply(before[key] || {}, next[key] || {}, values, false)) return false;
          if (Object.keys(values).length) target[key] = values;
          else delete target[key];
          continue;
        }
        if (!recovering && !same(before[key], target[key]) && !same(next[key], target[key])) return false;
        if (Object.hasOwn(next, key)) target[key] = next[key];
        else delete target[key];
      }
      return true;
    }
    if (!apply(base.global, ours.global, theirs.global)) return null;
    for (const id of new Set([...Object.keys(base.scenes), ...Object.keys(ours.scenes)])) {
      const target = theirs.scenes[id] || {};
      if (!apply(base.scenes[id] || {}, ours.scenes[id] || {}, target)) return null;
      if (Object.keys(target).length) theirs.scenes[id] = target;
      else delete theirs.scenes[id];
    }
    if (recovering) {
      for (const entry of ours.presets) putPreset(theirs, entry);
    } else {
      const byName = record => Object.fromEntries(record.presets.map(entry => [entry.name, entry]));
      const saved = Object.assign(Object.create(null), byName(theirs));
      if (!apply(byName(base), byName(ours), saved, false)) return null;
      theirs.presets = Object.values(saved);
    }
    return theirs;
  }

  const store = layoutStore('bridge.ui.viewer', decode, report, next => {
    const changed = !same(state.global, next.global) || !same(state.scenes, next.scenes);
    state = next;
    if (!writing) emit(changed);
  }, {merge});
  let state = store.load();

  function persist(options, previous) {
    writing = true;
    try {
      if (state.readOnly) {
        report('界面设置来自较新版本，本次调整仅在本页生效');
        return false;
      }
      return store.save(state);
    } finally {
      writing = false;
      // Preset bookkeeping and edits masked by a scene override need only update
      // the settings dialog. Reopening the media would restart pending requests.
      emit(!!options && !same(previous, resolve(options)));
    }
  }

  function restricted(options) {
    const caps = options.capabilities || {};
    return caps.masked || caps.allowed === false || options.masked || options.allowed === false;
  }

  function available(options) {
    const modules = new Map();
    if (restricted(options) || options.capabilities?.sidebar === false) return modules;
    for (const item of options.modules || []) {
      if (!validId(item?.id) || item.enabled === false || item.allowed === false || item.masked) continue;
      if (options.capabilities?.[item.id] === false) continue;
      if (item.plugin && (options.capabilities?.plugins === false || !plugins.has(item.id))) continue;
      if (!modules.has(item.id)) modules.set(item.id, item);
    }
    return modules;
  }

  function resolve(options, scope = 'scene') {
    const modules = available(options);
    const local = scope === 'global' ? {} : state.scenes[sceneOf(options)] || {};
    const initial = layout(options.defaults);
    const result = {...defaults, ...initial, ...state.global, ...local};
    const order = (result.order || []).filter(id => modules.has(id));
    result.order = [...new Set([...order, ...modules.keys()])];
    for (const key of flags) {
      result[key] = result.order.filter(id => local[key]?.[id] ?? state.global[key]?.[id] ??
        initial[key]?.[id] ?? modules.get(id)[key] === true);
    }
    const caps = options.capabilities || {};
    if (restricted(options) || caps.sidebar === false) result.sidebar = 'hidden';
    if (caps.toolbar === false) result.toolbar = false;
    if (caps.thumbnails === false || restricted(options)) result.thumbnails = false;
    return result;
  }

  function update(options, patch, scope = 'scene') {
    if (restricted(options)) return false;
    const fields = layout(patch);
    const global = scope === 'global';
    const id = sceneOf(options);
    const target = global ? state.global : state.scenes[id] || {};
    const parent = resolve(options, 'global');
    const previous = resolve(options);
    const current = global ? parent : previous;
    const caps = options.capabilities || {};
    for (const key of Object.keys(defaults)) {
      if (!(key in fields) || caps[key] === false || (key === 'width' && caps.sidebar === false)) continue;
      if (!global && parent[key] === fields[key]) delete target[key];
      else target[key] = fields[key];
    }
    if (fields.order && current.order.length) {
      const known = new Set(current.order);
      const order = [...new Set([...fields.order.filter(key => known.has(key)), ...current.order])];
      // Keep the slots of disabled plugins when sorting the available modules.
      let index = 0;
      const all = (target.order || []).map(key => known.has(key) ? order[index++] : key);
      target.order = all.concat(order.slice(index));
      if (!global && same(order, parent.order) && target.order.length === order.length) delete target.order;
    }
    for (const key of flags) {
      if (!fields[key]) continue;
      const overrides = {...target[key]};
      for (const moduleId of current.order) {
        const on = fields[key][moduleId] === true;
        if (on === current[key].includes(moduleId)) continue;
        if (!global && on === parent[key].includes(moduleId)) delete overrides[moduleId];
        else overrides[moduleId] = on;
      }
      if (Object.keys(overrides).length) target[key] = overrides;
      else delete target[key];
    }
    if (!global) {
      if (Object.keys(target).length) state.scenes[id] = target;
      else delete state.scenes[id];
    }
    return persist(options, previous);
  }

  function reset(options, scope = 'scene') {
    const previous = resolve(options);
    if (scope === 'global') state.global = {};
    else delete state.scenes[sceneOf(options)];
    return persist(options, previous);
  }

  function savePreset(options, title, scope) {
    const name = typeof title === 'string' && title.trim();
    if (!name || restricted(options)) {
      report('请填写有效的预设名称');
      return false;
    }
    const preset = layout(resolve(options, scope));
    for (const key of Object.keys(defaults)) {
      if (options.capabilities?.[key] === false) delete preset[key];
    }
    if (options.capabilities?.sidebar === false) delete preset.width;
    return putPreset(state, {name, ...preset}) && persist();
  }

  function applyPreset(options, name, scope) {
    const entry = state.presets.find(item => item.name === name);
    if (!entry) {
      report('该预设已不存在，请重新选择');
      return false;
    }
    // A preset from a smaller scene has no opinion about extra modules in the
    // destination. In particular, applying it must never reveal a hidden plugin.
    if (!entry.order) return update(options, entry, scope);
    const included = new Set(entry.order);
    const current = resolve(options, scope);
    const available = new Set(current.order);
    const ordered = entry.order.filter(id => available.has(id));
    let index = 0;
    const patch = {...entry, order:current.order.map(id => included.has(id) ? ordered[index++] : id)};
    for (const key of flags) {
      if (!entry[key]) continue;
      patch[key] = current.order.filter(id => included.has(id) ? entry[key][id] : current[key].includes(id));
    }
    return update(options, patch, scope);
  }

  function removePreset(name) {
    const index = state.presets.findIndex(item => item.name === name);
    if (index < 0 || !window.confirm('删除布局预设「' + name + '」？当前布局会保留。')) return false;
    state.presets.splice(index, 1);
    return persist();
  }

  function permitted(entry, context) {
    const caps = context.capabilities || {};
    if (restricted(context) || caps.plugins === false || caps.sidebar === false || caps[entry.id] === false ||
        entry.enabled === false || !entry.scenes.includes(sceneOf(context))) return false;
    try {
      if (entry.allowed == null) return true;
      const allowed = entry.allowed(context);
      if (allowed?.then) Promise.resolve(allowed).catch(() => report('插件权限检查失败，已跳过该模块'));
      return allowed === true;
    } catch {
      report('插件权限检查失败，已跳过该模块');
      return false;
    }
  }

  function mountPlugin(entry, target, context) {
    const source = context.signal;
    const life = new AbortController();
    const {signal} = life;
    const scene = sceneOf(context);
    let cleanup;
    function release(fn) {
      if (typeof fn !== 'function') return;
      try { Promise.resolve(fn()).catch(() => report('插件卸载失败')); }
      catch { report('插件卸载失败'); }
    }
    function dispose() {
      if (signal.aborted) return;
      entry.active.delete(dispose);
      source?.removeEventListener('abort', dispose);
      life.abort();
      release(cleanup);
      target.replaceChildren();
    }
    function fail(stage) {
      if (signal.aborted) return;
      dispose();
      target.textContent = '插件' + stage + '失败';
      report(target.textContent);
    }
    function ready(fn) {
      if (signal.aborted) release(fn);
      else cleanup = fn;
    }
    function attach(module) {
      if (signal.aborted || !permitted(entry, context)) return dispose();
      try {
        const result = module.mount(target, {...context, scene, signal});
        if (result?.then) Promise.resolve(result).then(ready, () => fail('挂载'));
        else ready(result);
      } catch { fail('挂载'); }
    }
    if (source?.aborted || plugins.get(entry.id) !== entry || !permitted(entry, context)) return () => {};
    const view = resolve({...context, modules:[entry]});
    if (view.sidebar === 'hidden' || view.hidden.length || view.collapsed.length) return () => {};
    entry.active.add(dispose);
    source?.addEventListener('abort', dispose, {once:true});
    try {
      const module = entry.load({scene, signal});
      if (module?.then) Promise.resolve(module).then(attach, () => fail('加载'));
      else attach(module);
    } catch { fail('加载'); }
    return dispose;
  }

  function modules(context) {
    const items = [];
    for (const entry of plugins.values()) {
      if (!permitted(entry, context)) continue;
      const {id, title, hidden, collapsed} = entry;
      items.push({id, title, hidden, collapsed, plugin:true, mount(target, extra = {}) {
        if (!permitted(entry, context) || restricted(extra)) return () => {};
        const capabilities = {...context.capabilities, ...extra.capabilities};
        for (const [key, value] of Object.entries(context.capabilities || {})) {
          if (value === false) capabilities[key] = false;
        }
        return mountPlugin(entry, target, {...context, ...extra, scene:sceneOf(context), capabilities});
      }});
    }
    return items;
  }

  function register(definition = {}) {
    const {id, scenes, title, load} = definition || {};
    if (!validId(id) || !Array.isArray(scenes) || !scenes.length || !scenes.every(validId) ||
        typeof title !== 'string' || !title.trim() || typeof load !== 'function' || plugins.has(id) ||
        ['style','metadata','details','actions'].includes(id)) {
      report('插件模块登记失败，请检查名称、场景和重复标识');
      return () => {};
    }
    const entry = {...definition, active:new Set()};
    plugins.set(id, entry);
    panel?.syncModules();
    emit();
    return () => {
      if (plugins.get(id) !== entry) return;
      plugins.delete(id);
      for (const dispose of entry.active) dispose();
      panel?.syncModules();
      emit();
    };
  }

  function close() {
    request++;
    panel?.close();
    panel = null;
  }

  async function customize(options) {
    close();
    if (restricted(options)) return;
    const current = request;
    const suffix = retries ? '?retry=' + retries : '';
    try {
      const {openSettings} = await import('/static/studio-ui-panel.js' + suffix);
      if (current !== request || restricted(options)) return;
      panel = openSettings(viewer, options, () => {
        if (current === request) panel = null;
      });
    } catch {
      retries++;
      if (current === request) report('无法打开界面设置，请重试');
    }
  }

  const viewer = {
    resolve, update, reset, savePreset, applyPreset, removePreset, customize, close, modules, register,
    presetNames: () => state.presets.map(item => item.name),
    overrides: options => Object.keys(state.scenes[sceneOf(options)] || {}),
    notice: () => message,
    subscribe(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    }
  };
  // A single catalog and task snapshot serve the directory, settings and detail dialog.
  // Store neither task payloads nor references to menu nodes that may have been rebuilt.
  function pluginLights() {
    const labels = {
      running:'运行中', loaded:'已加载', disabled:'已禁用', stopping:'停止中', removed:'已卸载',
      faulted:'故障', quarantined:'已隔离', waiting:'等待服务', blocked:'依赖阻塞', rejected:'包被拒',
      incompatible:'不兼容', fallback:'旧版运行中（重载失败）', close_failed:'停止失败',
      queued:'排队中', cancelling:'取消中', unknown:'状态未知'
    };
    const catalog = new Map(), activity = new Map();
    const available = phase => phase === 'loaded' || phase === 'running';
    let epoch = 0;

    function lifecycle(item) {
      if (item.lifecycle === 'stopping') return 'stopping';
      if (item.status === 'removed') return 'removed';
      if (item.close_failed) return 'close_failed';
      if (item.fallback) return 'fallback';
      if (item.fault || item.worker?.disabled || item.reason === 'worker') return 'quarantined';
      if (item.reason === 'version' || item.compatible === false) return 'incompatible';
      if (item.reason === 'manifest') return 'rejected';
      if (item.reason === 'dependency') return 'blocked';
      if (item.reason === 'service') return 'waiting';
      if (item.lifecycle && !available(item.lifecycle) && Object.hasOwn(labels, item.lifecycle)) return item.lifecycle;
      if (item.status === 'disabled' || item.enabled === false) return 'disabled';
      if (item.status === 'error' || item.loaded === false) return 'faulted';
      if (available(item.lifecycle) || item.status === 'loaded' || item.loaded === true) {
        return item.worker?.active > 0 ? 'running' : 'loaded';
      }
      return 'unknown';
    }

    function paint(node) {
      const id = node.dataset.pluginLight;
      const phase = catalog.get(id) || 'unknown';
      const task = available(phase) && activity.get(id);
      const state = task?.status || phase;
      let text = labels[state];
      if (Number.isFinite(task?.progress)) text += ' ' + Math.round(task.progress) + '%';
      if (task?.count > 1) text += ' ×' + task.count;
      const tone = {running:'active', loaded:'ready', disabled:'off', removed:'off', unknown:'off',
        waiting:'wait', blocked:'wait', queued:'wait', stopping:'wait', cancelling:'wait'}[state] || 'error';
      if (node.title === text && node.dataset.tone === tone) return;
      node.dataset.tone = tone;
      node.title = node.textContent = text;
      node.setAttribute('aria-label', text);
    }
    function create(id, {compact = false} = {}) {
      const node = document.createElement('span');
      node.className = compact ? 'sui-light sui-light-compact' : 'sui-light';
      node.dataset.pluginLight = id;
      node.setAttribute('role', 'status');
      paint(node);
      return node;
    }
    const lights = () => document.querySelectorAll('.sui-light[data-plugin-light]');
    function repaint() {
      for (const node of lights()) paint(node);
    }
    function sync(items) {
      epoch++;
      catalog.clear();
      for (const item of Array.isArray(items) ? items : []) {
        if (validId(item?.id)) catalog.set(item.id, lifecycle(item));
      }
      for (const id of activity.keys()) if (!available(catalog.get(id))) activity.delete(id);
      if (!window.agentBridgePanels?.localAdmin?.()) activity.clear();
      repaint();
    }
    function ticket() {
      return {epoch, instance:document.getElementById('instanceSel')?.value};
    }
    function tasks(rows, request, instance) {
      const current = ticket();
      if (!request || request.epoch !== epoch) return;
      if (request.instance !== current.instance) return clear();
      if (document.hidden || !instance || current.instance !== instance || window.BridgeSDK?.isAuthLost?.() ||
          !window.agentBridgePanels?.localAdmin?.()) return clear();
      activity.clear();
      for (const row of Array.isArray(rows) ? rows.slice(0, 32) : []) {
        if (!available(catalog.get(row?.plugin)) || !['running','queued'].includes(row.status)) continue;
        const old = activity.get(row.plugin);
        const status = row.cancel_requested ? 'cancelling' : row.status;
        if (old && (old.status === 'running' || status !== 'running')) {
          old.count++;
          continue;
        }
        const progress = Number.isFinite(row.progress) && row.progress >= 0 && row.progress <= 100 ? row.progress : null;
        activity.set(row.plugin, {status, progress, count:(old?.count || 0) + 1});
      }
      repaint();
    }
    function clear() {
      epoch++;
      activity.clear();
      repaint();
    }
    window.addEventListener('bridge:unauthorized', () => { catalog.clear(); clear(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); });
    document.addEventListener('change', event => { if (event.target.id === 'instanceSel') clear(); });
    return {create, sync, tasks, ticket, refresh:repaint, lifecycle};
  }
  window.StudioUI = {viewer, notice:viewer.notice, pluginStatus:pluginLights()};
})();
