(function () {
  const $ = (id) => document.getElementById(id);
  function syncDeveloperTabs() {
    let enabled = false;
    try { enabled = localStorage.getItem("bridge.interface.expert") === "on"; } catch {}
    for (const element of document.querySelectorAll(".developer-tool")) element.hidden = !enabled;
    if (!enabled && $("tab-link")?.classList.contains("active")) document.querySelector('[data-tab="adapt"]')?.click();
  }
  syncDeveloperTabs();
  window.addEventListener("storage", syncDeveloperTabs);
  const state = {ready:false, localAdmin:false, readOnly:true, caps:[], styleSinks:[]};
  const WRITE_IDS = ['style-load', 'style-save', 'invoke-go'];

  function setStatus(text, bad) {
    const el = $("status");
    el.textContent = text || "";
    el.style.color = bad ? "var(--err)" : "var(--dim)";
  }

  async function api(path, body) {
    const endpoint = "/api/toolflow/v1" + path;
    const init = {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    };
    if (window.BridgeSDK && typeof window.BridgeSDK.api === "function") {
      try {
        return await window.BridgeSDK.api(endpoint, init);
      } catch (e) {
        const code = e && e.code ? e.code : "";
        const hint = e && e.hint ? e.hint : "";
        throw new Error((code ? "[" + code + "] " : "") + ((e && e.message) || "请求失败") + (hint ? " — " + hint : ""));
      }
    }
    const r = await fetch(endpoint, init);
    const j = await r.json().catch(() => ({ ok: false, error: { message: "非 JSON 响应" } }));
    if (!j.ok) {
      const e = j.error || {};
      throw new Error((e.code ? "[" + e.code + "] " : "") + (e.message || "请求失败") + (e.hint ? " — " + e.hint : ""));
    }
    return j.data;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function pill(text) { return el("span", "pill", text); }

  // 写操作为什么被禁：viewer 与「角色未知」要分开说，别把未知显示成任何角色。
  function blockedReason() {
    return state.role === "viewer"
      ? "只读会话（viewer）不能执行写操作"
      : "角色未知，写操作未解锁";
  }

  // 角色探测 fail-closed：GET /api/me 返回当前会话角色；只有明确的 admin 才解锁写操作。
  // 401 / HTTP 异常 / 网络异常 / JSON 格式不符 → null（角色未知，按只读处理）。
  async function detectRole() {
    let r;
    try {
      r = await fetch("/api/me", {
        method: "GET", credentials: "same-origin", headers: { Accept: "application/json" },
      });
    } catch (e) {
      return null; // 网络异常：角色未知
    }
    if (!r || r.ok === false || (r.status && r.status !== 200)) return null;
    let j;
    try {
      j = await r.json();
    } catch (e) {
      return null; // 非 JSON 响应
    }
    if (!j || j.ok !== true || !j.data || typeof j.data !== "object") return null;
    const role = j.data.role;
    state.localAdmin = role === 'admin' && j.data.local_admin === true;
    if (role === "admin" || role === "viewer") return role;
    return null; // 未登录 / 未知角色
  }

  function applyReadOnly() {
    const readonly = state.readOnly;
    const why = blockedReason();
    document.body.classList.toggle("readonly", readonly);
    WRITE_IDS.forEach((id) => {
      const n = $(id);
      if (!n) return;
      n.disabled = readonly;
      n.title = readonly ? why : "";
    });
    const banner = $("ro-banner");
    if (banner) {
      banner.textContent = state.ready ? '专属控制台需要本机管理员权限。' : '正在读取会话…';
      banner.hidden = state.localAdmin;
    }
  }

  function showBox(id, obj) {
    const node = $(id);
    node.textContent = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  }

  async function loadCaps() {
    const data = await api("/capabilities");
    state.caps = data.capabilities || [];
    state.styleSinks = state.caps.filter((c) => c.name === "style.save");
    const host = $("cap-list");
    host.innerHTML = "";
    state.caps.forEach((c) => {
      const row = el("div", "item");
      row.appendChild(el("div", "grow", c.plugin + " · " + c.name + (c.admin_only ? " · admin" : "") +
        (c.scope === "local" ? " · local" : "")));
      row.appendChild(pill(c.kind));
      host.appendChild(row);
    });
    const ps = $("prompt-source");
    ps.innerHTML = "";
    state.caps.filter((c) => c.name === "prompt.list").forEach((c) => {
      const o = el("option", "", c.plugin);
      o.value = c.plugin;
      ps.appendChild(o);
    });
    const ss = $("style-source");
    ss.innerHTML = "";
    state.styleSinks.forEach((c) => {
      const o = el("option", "", c.plugin);
      o.value = c.plugin;
      ss.appendChild(o);
    });
  }

  let capsReady = false, pendingRequest;
  function loadTools() {
    if (capsReady) return;
    capsReady = true;
    loadCaps().catch(e => { capsReady = false; setStatus(e.message, true); });
  }
  function openWorkflow(data) {
    if (state.localAdmin) window.ToolflowAdapter.open(data.workflow);
  }
  let pendingImages;
  function receiveImages(files) {
    if (!state.ready) pendingImages = files;
    else if (files.length > 1 && state.localAdmin && $('tab-adapt').classList.contains('active')) {
      window.ToolflowAdapter.references(files);
    } else window.ToolflowImages.inspect(files, state.localAdmin);
  }
  window.addEventListener('message', e => {
    if (e.origin !== location.origin || e.source !== parent) return;
    if (e.data?.type === 'bridge.workflow.images' && Array.isArray(e.data.files)) {
      const files = e.data.files.filter(file => file instanceof File && window.ToolflowImages.isImage(file));
      if (files.length) receiveImages(files);
      return;
    }
    if (e.data?.type !== 'bridge.workflow') return;
    if (!state.ready) pendingRequest = e.data;
    else openWorkflow(e.data);
  });
  let promptVersion = 0;
  async function loadPromptSource() {
    try {
      const version = ++promptVersion;
      const plugin = $("prompt-source").value;
      const res = await api("/prompts?q=" + encodeURIComponent($("prompt-q").value || ""));
      if (version !== promptVersion) return;
      const host = $("prompt-items");
      host.innerHTML = "";
      const row = (res.providers || []).find((p) => p.plugin === plugin);
      const items = row && row.result ? (row.result.items || []) : [];
      items.forEach((it) => {
        const div = el("div", "item");
        div.appendChild(el("div", "grow", (it.n || it.i || "") + " · " + (it.length || 0) + " 字"));
        host.appendChild(div);
      });
    } catch (e) { setStatus(e.message, true); }
  }

  let styleListVersion = 0;
  async function loadStyles() {
    try {
      const version = ++styleListVersion;
      const plugin = $("style-source").value;
      const res = await api("/capabilities");
      const caps = res.capabilities || [];
      const p = caps.find((c) => c.name === "style.list" && c.plugin === plugin);
      if (!p) throw new Error("没有 style.list 提供者");
      const out = await api("/invoke", {
        capability: "style.list", plugin, payload: { limit: 20 },
      });
      if (version !== styleListVersion) return;
      const items = (out.result || {}).items || [];
      const host = $("style-items");
      host.innerHTML = "";
      items.forEach((it) => {
        const div = el("div", "item");
        const grow = el("div", "grow");
        grow.appendChild(el("div", "name", it.title || it.file || ""));
        grow.appendChild(el("div", "sub", (it.model || "") + " · " + (it.loras || []).length + " LoRA"));
        div.appendChild(grow);
        host.appendChild(div);
      });
    } catch (e) { setStatus(e.message, true); }
  }

  async function saveStyle() {
    try {
      const workflow = $('ac-select').value;
      if (!workflow) throw Error('请先在专属控制台选择工作流');
      const sink = $("style-source").value || (state.styleSinks[0] || {}).plugin;
      if (!sink) throw new Error("没有 style.save 提供者");
      const res = await api("/style/save", { id: workflow, sink_plugin: sink, title: workflow });
      showBox("invoke-result", res);
      setStatus("画风已入库：" + sink);
    } catch (e) { setStatus(e.message, true); }
  }

  async function invoke() {
    try {
      const payload = JSON.parse($("invoke-payload").value || "{}");
      const res = await api("/invoke", {
        capability: $("invoke-name").value.trim(),
        plugin: $("invoke-plugin").value.trim() || undefined,
        payload,
      });
      showBox("invoke-result", res);
    } catch (e) { setStatus(e.message, true); }
  }

  function bindTabs() {
    document.querySelectorAll(".tabs button").forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll(".tabs button").forEach((x) => x.classList.remove("active"));
        document.querySelectorAll(".tab").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        const adapt = b.dataset.tab === 'adapt';
        $('refresh').hidden = adapt;
        $('status').hidden = adapt;
        if (adapt) window.ToolflowAdapter.activate();
        else if (state.ready) loadTools();
        $("tab-" + b.dataset.tab).classList.add("active");
      };
    });
  }

  function bind() {
    bindTabs();
    $('refresh').onclick = () => { capsReady = false; loadTools(); };
    $('ac-add-workflow').onclick = () => $('ac-workflow-file').click();
    $('ac-workflow-file').onchange = event => {
      const file = event.target.files[0];
      if (file) parent.importStudioWorkflow(file);
      event.target.value = '';
    };
    $('ac-meta').onclick = () => $('ac-file').click();
    $('ac-file').onchange = () => {
      const files = Array.from($('ac-file').files);
      $('ac-file').value = '';
      if (files.length) receiveImages(files);
    };
    $("prompt-load").onclick = loadPromptSource;
    $("style-load").onclick = loadStyles;
    $("style-save").onclick = saveStyle;
    $("invoke-go").onclick = invoke;
  }

  async function boot() {
    // 先绑定界面再探测角色：角色请求失败/延迟时界面仍可操作，写按钮按只读禁用。
    state.readOnly = true;
    applyReadOnly();
    bind();
    state.role = await detectRole();
    state.ready = true;
    $('adapt-tab').hidden = !state.localAdmin;
    $('ac-add-workflow').hidden = !state.localAdmin || window === parent || !parent.importStudioWorkflow;
    // fail-closed：只有明确的 admin 才解锁写操作；viewer 与「角色未知」都按只读处理。
    state.readOnly = state.role !== "admin";
    applyReadOnly();
    const badge = $("role-badge");
    if (badge) {
      if (state.role === "admin") badge.textContent = "管理员";
      else if (state.role === "viewer") badge.textContent = "只读 viewer";
      else badge.textContent = "角色未知";
      badge.hidden = false;
    }
    $('ac-meta').disabled = !state.localAdmin;
    if (pendingRequest) openWorkflow(pendingRequest);
    else if (state.localAdmin) {
      const target = window.ToolflowCreative.requested();
      if (target) window.ToolflowAdapter.open(target);
      else $('adapt-tab').click();
    } else if (!$('tab-link').hidden) {
      document.querySelector('[data-tab="link"]').click();
    }
    if (pendingImages) {
      receiveImages(pendingImages);
      pendingImages = null;
    }
  }

  boot();
})();
