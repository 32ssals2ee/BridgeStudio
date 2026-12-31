/* Synchronous, after URL cleanup and before the first stylesheet. */
(function () {
  'use strict';
  const key = 'bridge.studio.theme';
  const starKey = key + '.star';
  const classic = '#f56b91';
  const starModes = { classic: '经典', theme: '跟随主题', time: '本地时间', custom: '自定义' };
  const modes = ['ink', 'porcelain', 'dusk', 'system'];
  const chrome = { ink: '#101c23', porcelain: '#fcfcfa', dusk: '#2c2037' };
  const root = document.documentElement;
  const meta = document.querySelector('meta[name="theme-color"]');
  const light = window.matchMedia?.('(prefers-color-scheme: light)');
  let mode, theme;
  const pickers = [];
  let star = starDisplay(parseStarRecord(read(starKey)));
  let pendingStar = {};
  let task = { active: false, error: false };
  let timeBoundary, settings;
  const marks = [];

  function read(name) {
    try { return localStorage.getItem(name); } catch { return null; }
  }

  function parseStarRecord(value) {
    let saved;
    try { saved = JSON.parse(value || 'null'); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  }

  function starDisplay(saved) {
    return {
      mode: typeof saved.mode === 'string' && Object.hasOwn(starModes, saved.mode) ? saved.mode : 'classic',
      color: typeof saved.color === 'string' && /^#[0-9a-f]{6}$/i.test(saved.color) ? saved.color : classic,
      feedback: saved.feedback !== false
    };
  }

  function svgElement(tag, attributes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
  }

  function drawMark(svg, compact) {
    // The rear right leg is narrower to keep the gap open below the crossing.
    const fenrir = 'M4 229L80 24Q82 18 88 18H111L149 128L201 39Q204 34 209 34H224L256 229H216L185 114L151 204H134L96 110L54 229Z';
    const mimi = 'M60 252L134 49Q136 43 142 43H164L204 151L256 64Q259 59 264 59H284L324 252H274L256 144L202 228H187L149 134L112 252Z';
    // A cutout instead of a stroke preserves the four needle tips at any scale.
    const sparkle = compact
      ? 'M356 1C368 45 371 48 415 60C371 72 368 75 356 129C344 75 341 72 297 60C341 48 344 45 356 1Z'
      : 'M356 1C364 49 367 52 415 60C367 68 364 71 356 129C348 71 345 68 297 60C345 52 348 49 356 1Z';
    const cutout = 'M356 34Q361 55 382 60Q361 65 356 89Q351 65 330 60Q351 55 356 34Z';
    // Keep each SVG self-contained, including when the settings page is hidden.
    const defs = svgElement('defs', {});
    function layer(name, contour) {
      const id = 'mimi-' + name + '-' + marks.length;
      const gradient = svgElement('linearGradient', { id, x1: '22%', y1: '0%', x2: '71%', y2: '100%' });
      gradient.append(
        svgElement('stop', { offset: '0%', 'stop-color': 'var(--' + name + '-start)' }),
        svgElement('stop', { offset: '100%', 'stop-color': 'var(--' + name + '-end)' })
      );
      defs.append(gradient);
      return svgElement('path', { d: contour, fill: 'url(#' + id + ')' });
    }
    svg.setAttribute('viewBox', '0 0 416 264');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('mimi-mark');
    const outline = svgElement('path', { d: sparkle + cutout, fill: 'currentColor', 'fill-rule': 'evenodd' });
    const fill = svgElement('path', { d: cutout, fill: 'currentColor', class: 'mimi-fill' });
    svg.replaceChildren(defs, layer('fenrir', fenrir), layer('mimi', mimi), outline, fill);
    marks.push(svg);
    return svg;
  }

  function renderTask() {
    if (document.hidden || !marks.length) return;
    const error = star.feedback && task.error;
    const active = star.feedback && task.active;
    const known = Number.isFinite(task.progress);
    const progress = active && known ? Math.min(1, Math.max(0, task.progress)) : 0;
    const percent = Math.round(progress * 100);
    let label = '';
    if (error) label = '任务出错';
    else if (active) label = known ? '任务进度 ' + percent + '%' : '任务进行中';
    for (const svg of marks) {
      svg.classList.toggle('mimi-error', error);
      svg.style.setProperty('--star-empty', (error ? 0 : 100 - percent) + '%');
    }
    if (settings) settings.status.textContent = label;
  }

  // Subscribe before the deferred jobs script can restore the current batch.
  window.addEventListener('mimi:taskstatus', ({ detail }) => {
    if (typeof detail?.active !== 'boolean' || typeof detail.error !== 'boolean') return;
    task = { active: detail.active, error: detail.error, progress: detail.progress };
    if (star.feedback) renderTask();
  });

  function renderStar() {
    if (timeBoundary !== undefined) window.clearTimeout(timeBoundary);
    timeBoundary = undefined;
    if (!marks.length || document.hidden) return;
    let color = classic;
    let hint = '固定暖粉色';
    if (star.mode === 'theme') {
      color = 'var(--accent)';
      hint = '随界面主题使用强调色';
    } else if (star.mode === 'time') {
      const now = new Date();
      const periods = [
        [6, '夜间', '#ac8bef'], [10, '清晨', '#ff9975'], [17, '白天', '#179fce'],
        [20, '傍晚', '#f08c52'], [30, '夜间', '#ac8bef']
      ];
      const [end, name, shade] = periods.find(([hour]) => now.getHours() < hour);
      color = shade;
      hint = name + ' · 下次切换 ' + String(end % 24).padStart(2, '0') + ':00';
      const next = new Date(now);
      next.setHours(end, 0, 0, 0);
      timeBoundary = window.setTimeout(renderStar, next - now);
    } else if (star.mode === 'custom') {
      color = star.color;
      hint = star.color.toUpperCase();
    }
    for (const svg of marks) svg.style.setProperty('--star-color', color);
    if (settings) {
      for (const radio of settings.radios) radio.checked = radio.value === star.mode;
      settings.custom.hidden = star.mode !== 'custom';
      settings.custom.value = star.color;
      settings.hint.textContent = hint;
      settings.feedback.checked = star.feedback;
    }
    renderTask();
  }

  function updateStar(change) {
    pendingStar = { ...pendingStar, ...change };
    try {
      // A newer tab may have written extensions before its storage event arrives.
      const saved = { ...parseStarRecord(localStorage.getItem(starKey)), ...pendingStar };
      localStorage.setItem(starKey, JSON.stringify(saved));
      star = starDisplay(saved);
      pendingStar = {};
      settings.warning.hidden = true;
    } catch {
      star = { ...star, ...change };
      settings.warning.hidden = false;
    }
    renderStar();
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function brandSettings(card) {
    const preview = element('div', 'mimi-preview');
    const logo = drawMark(svgElement('svg', { class: 'mimi-hero' }), false);
    const title = element('strong', '', 'MIMI ');
    title.append(element('b', '', 'Studio'));
    const sizes = element('div', 'mimi-sizes');
    for (const size of [16, 24, 36]) {
      sizes.append(drawMark(svgElement('svg', { width: size, height: size }), true), element('span', '', size + ' px'));
    }
    const layers = element('div', 'mimi-layers');
    layers.append(element('span', '', '芬里尔 · 后层'), element('span', '', '米米 · 前层'));
    preview.append(logo, title, layers, sizes);

    const controls = element('div', 'mimi-controls');
    const group = element('fieldset', 'mimi-modes');
    group.append(element('legend', '', '星芒颜色'));
    const radios = [];
    for (const [value, name] of Object.entries(starModes)) {
      const radio = element('input');
      radio.type = 'radio';
      radio.name = 'mimiStar';
      radio.value = value;
      radio.addEventListener('change', () => updateStar({ mode: value }));
      const label = element('label');
      label.append(radio, element('span', '', name));
      group.append(label);
      radios.push(radio);
    }
    const detail = element('div', 'mimi-detail');
    const custom = element('input');
    custom.type = 'color';
    custom.setAttribute('aria-label', '自定义星芒颜色');
    custom.addEventListener('input', () => updateStar({ color: custom.value }));
    const hint = element('span');
    detail.append(custom, hint);
    const toggle = element('label', 'preference mimi-feedback');
    const feedback = element('input');
    feedback.type = 'checkbox';
    feedback.setAttribute('role', 'switch');
    feedback.addEventListener('change', () => updateStar({ feedback: feedback.checked }));
    const status = element('span', 'mimi-status');
    toggle.append('任务状态反馈', status, feedback);
    const warning = element('div', 'hint', '浏览器无法保存，星芒设置仅在本页生效。');
    warning.setAttribute('role', 'status');
    warning.hidden = true;
    controls.append(card.querySelector('label[for="themePicker"]'), document.getElementById('themePicker'),
      group, detail, toggle, element('div', 'hint', '星芒随进度填满，出错时变红，结束后恢复。'), warning);
    const panel = element('div', 'mimi-brand');
    panel.append(preview, controls);
    card.append(panel);
    return { radios, custom, hint, feedback, status, warning };
  }

  // A retained WindowProxy can point at a different document after navigation.
  // Check the live document, not just the initial src or the requested URL.
  function applyFrame(frame) {
    try {
      const doc = frame?.contentDocument;
      const expected = frame?.dataset.panelUrl;
      if (!doc?.head || !expected) return false;
      const url = new URL(doc.URL);
      const match = /^\/plugin\/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})\//.exec(url.pathname);
      if (!match || url.origin !== location.origin || url.pathname !== expected) return false;
      if (!doc.documentElement.dataset.bridgePanel && frame.parentElement?.getAttribute('aria-busy') === 'true') {
        doc.documentElement.dataset.panelPreparing = 'true';
      }
      doc.documentElement.dataset.bridgePanel = match[1];
      window.StudioImages?.install(doc);
      doc.documentElement.dataset.theme = theme;
      if (root.dataset.expert) doc.documentElement.dataset.expert = root.dataset.expert;
      if (root.dataset.motion) doc.documentElement.dataset.motion = root.dataset.motion;
      if (match[1] === 'toolflow') {
        for (const element of doc.querySelectorAll('.developer-tool')) element.hidden = root.dataset.expert !== 'on';
      }
      for (const file of ['theme', 'theme-panel']) {
        if (doc.head.querySelector(`link[data-bridge-style="${file}"]`)) continue;
        const link = doc.createElement('link');
        link.rel = 'stylesheet';
        link.dataset.bridgeStyle = file;
        link.href = location.origin + '/static/' + file + '.css';
        doc.head.appendChild(link);
      }
      return true;
    } catch { return false; } // inaccessible, detached or mid-navigation
  }

  function render(next) {
    const resolved = next === 'system' ? (light?.matches ? 'porcelain' : 'ink') : next;
    if (mode === next && resolved === theme) return;
    mode = next;
    theme = resolved;
    root.dataset.theme = theme;
    root.dataset.themeMode = mode;
    if (meta) meta.content = chrome[theme];
    for (const picker of pickers) picker.value = mode;
    applyFrame(document.getElementById('panelFrame'));
    window.dispatchEvent(new CustomEvent('bridge:themechange', { detail: { mode, theme } }));
  }

  function set(next) {
    if (!modes.includes(next)) return false;
    try { localStorage.setItem(key, next); } catch { /* private mode: remember in this page */ }
    render(next);
    return true;
  }

  function bind() {
    for (const id of ['themePicker', 'toolbarTheme']) {
      const picker = document.getElementById(id);
      if (!picker) continue;
      pickers.push(picker);
      picker.value = mode;
      picker.addEventListener('change', () => set(picker.value));
    }
    const header = document.querySelector('header .brand > svg');
    if (header) drawMark(header, true);
    const card = document.querySelector('.theme-card');
    if (card) settings = brandSettings(card);
    document.addEventListener('visibilitychange', renderStar);
    renderStar();
  }

  window.BridgeTheme = Object.freeze({ get: () => mode, set, applyFrame });
  const saved = read(key);
  render(modes.includes(saved) ? saved : 'system');
  const follow = () => { if (mode === 'system') render('system'); };
  if (light?.addEventListener) light.addEventListener('change', follow);
  else light?.addListener?.(follow);
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) render(modes.includes(event.newValue) ? event.newValue : 'system');
    if (event.key === starKey || event.key === null) {
      pendingStar = {};
      star = starDisplay(parseStarRecord(event.newValue));
      if (settings) settings.warning.hidden = true;
      renderStar();
    }
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, { once: true });
  else bind();
})();
