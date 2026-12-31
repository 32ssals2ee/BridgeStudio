(() => {
  'use strict';
  const isImage = file => file.type?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(file.name);
  const seedOf = sampler => sampler.seed_text || (Number.isSafeInteger(sampler.seed) ? String(sampler.seed) : '');
  const cleanPrompt = text => (text || '').replace(/<lora:[^<>]+>/gi, '').trim();
  function groupsOf(meta) {
    const groups = meta.groups?.length ? meta.groups : [{loras:meta.loras}];
    return groups.map(group => ({
      stage:group.stage, unet:group.unet, active:group.active, version:group.version,
      rows:(group.loras || []).map(row => ({
        name:row.name, strength:row.model_weight ?? 1,
        ...(typeof row.version === 'string' ? {version:row.version} : {}),
        ...(typeof row.origin === 'string' ? {origin:row.origin} : {}),
        clipStrength:row.clip_weight ?? row.model_weight ?? 1, active:row.active !== false
      }))
    }));
  }

  function matchOption(field, raw) {
    if (raw == null || raw === '') return;
    const options = field.options || [];
    if (options.length) {
      const normalized = v => String(v).trim().toLowerCase().replaceAll('\\', '/');
      const match = options.find(option => normalized(option) === normalized(raw));
      if (match !== undefined) return match;
      if (field.input === 'aspect_ratio') {
        return options.find(option => String(option).split(/\s+/)[0] === raw);
      }
      return;
    }
    if (field.type === 'seed') {
      if (/^\d{1,20}$/.test(raw) && BigInt(raw) < 2n ** 64n) return String(raw);
      return;
    }
    if (['text','textarea','string'].includes(field.type)) return String(raw);
    if (!['float','int'].includes(field.type)) return;
    const number = Number(raw);
    if (!Number.isFinite(number) || (field.type === 'int' && !Number.isSafeInteger(number))) return;
    if (field.min != null && number < field.min || field.max != null && number > field.max) return;
    if (field.type === 'int' && field.step > 0) {
      const ticks = (number - (field.default || field.min || 0)) / field.step;
      if (Math.abs(ticks - Math.round(ticks)) > 1e-6) return;
    }
    return number;
  }

  function parameters(meta, fields) {
    const sampler = meta.sampler || {};
    const [width, height] = meta.size || [];
    const gcd = (a, b) => b ? gcd(b, a % b) : a;
    const divisor = width && height && gcd(width, height);
    const raw = {width:width || null, height:height || null, seed:seedOf(sampler), steps:sampler.steps, cfg:sampler.cfg,
      sampler:sampler.sampler, scheduler:sampler.scheduler, denoise:sampler.denoise,
      unet:meta.model?.unet, clip:meta.model?.clip, vae:meta.model?.vae,
      aspect_ratio:divisor ? (width / divisor) + ':' + (height / divisor) : ''};
    const aliases = {noise_seed:'seed', sampler_name:'sampler', unet_name:'unet', ckpt_name:'unet',
      clip_name:'clip', vae_name:'vae'};
    const edits = Object.create(null), used = new Set();
    for (const field of fields) {
      const input = field.input || field.key;
      const name = aliases[input] || input;
      if (!Object.hasOwn(raw, name) || used.has(name)) continue;
      // The image parser returns the first sampling pass. Never spill into a later pass.
      used.add(name);
      if (['unet','clip','vae'].includes(name) && !field.options?.length) continue;
      const val = matchOption(field, raw[name]);
      if (val === undefined) continue;
      edits[field.key] = val;
      const action = field.key + '.action';
      if (name === 'seed' && fields.some(f => f.key === action && f.options?.includes('fixed'))) edits[action] = 'fixed';
    }
    return edits;
  }

  function mimiStacks(groups, mode, fields, edits) {
    const sides = mode === '双采' ? ['m','k'] : [mode === 'K2 单采' ? 'k' : 'm'];
    const stacks = [];
    edits.bus = '分侧';
    const targets = groups.map((g, index) => {
      if (g.target === 'skip') return '';
      if (g.target) return g.target;
      if (g.stage === 'moss') return 'm';
      if (['krea','k2'].includes(g.stage)) return 'k';
      if (groups.length === 1) return 'mk';
      return index ? 'k' : 'm';
    });
    for (const side of sides) {
      const rows = groups.flatMap((group, index) => targets[index].includes(side) ? group.rows : []);
      edits[side] = rows.length ? 'B' : '底模';
      if (!rows.length) continue;
      const field = fields.find(f => f.key === side.toUpperCase() + 'B' && f.type === 'slot');
      if (!field) throw Error('当前工作流缺少独立画风槽');
      stacks.push({field, rows});
    }
    if (!stacks.length && groups.some(group => group.rows.length)) throw Error('图片画风与当前采样模式不符，请调整分组目标或采样模式');
    return stacks;
  }

  function genericStacks(groups, fields) {
    const managers = fields.filter(f => f.type === 'loras');
    const incoming = groups.filter(g => g.rows.length && g.target !== 'skip');
    if (incoming.length && !managers.length) throw Error('当前工作流没有可用的 LoRA 管理器，可单独应用提示词');
    if (incoming.length > managers.length) throw Error('图片画风组数超过管理器数量，请在分组中跳过多余的画风');
    return managers.map((field, index) => ({field, rows:incoming[index]?.rows || []}));
  }

  function plan(current, fields, mode, data, action) {
    if (action === 'parameters') {
      const edits = parameters(data, fields);
      if (!Object.keys(edits).length) throw Error('没有匹配当前工作流的生成参数');
      return {edits, stacks:[]};
    }
    const mimi = current.kind === 'mimi';
    const positive = cleanPrompt(data.positive), negative = cleanPrompt(data.negative);
    const hasStyles = data.groups.some(group => group.rows.length && group.target !== 'skip');
    const edits = Object.create(null);
    const assign = (key, raw) => {
      if (current.fields.some(f => f.key === key)) edits[key] = raw;
    };
    if (action !== 'styles') {
      const text = fields.filter(f => ['text','textarea','string'].includes(f.type));
      const positiveKeys = mimi ? ['76.value'] : [current.prompt_slot, 'positive', 'prompt'];
      const main = positiveKeys.map(key => text.find(f => f.key === key)).find(Boolean);
      if (positive && !main) throw Error('当前工作流缺少主提示词字段，请先配置字段映射');
      if (positive) {
        edits[main.key] = positive;
        if (mimi) {
          assign('293.value', '');
          for (const key of ['on305','on467','use_layout']) assign(key, false);
        }
      }
      if (mimi && (negative || positive)) {
        for (const [key, zero] of [['26.text','on475'],['454.text','on474']]) {
          assign(key, negative);
          assign(zero, !negative);
        }
      } else if ((positive || negative) && text.some(f => f.key === 'negative' && f !== main)) {
        edits.negative = negative;
      }
      if (!Object.keys(edits).length && (!hasStyles || action === 'prompts')) throw Error('没有可应用的提示词');
    }
    const single = action === 'single';
    let stacks = [];
    if (action === 'styles' && !hasStyles) throw Error('请先选择画风组');
    if (action !== 'prompts' && (hasStyles || single)) {
      const groups = hasStyles ? data.groups : [];
      stacks = mimi ? mimiStacks(groups, mode, current.fields, edits) : genericStacks(groups, fields);
    }
    if (single) {
      for (const f of fields) {
        if (f.input !== 'batch_size' && !/^(batch|batch_size)(_[0-9]+)?$/.test(f.key)) continue;
        const count = matchOption(f, 1);
        if (count === undefined) throw Error('当前批量无法设为 1，请检查工作流');
        edits[f.key] = count;
      }
      if (mimi) {
        assign('save302', false);
        assign('compare', false);
      }
    }
    return {edits, stacks};
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {isImage, groupsOf, plan, matchOption, parameters};
    return;
  }

  const $ = id => document.getElementById('ac-' + id);
  const review = $('review'), host = $('inspect');
  const inDesk = () => document.getElementById('tab-adapt').classList.contains('active');
  async function copy(data) {
    const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    try { await navigator.clipboard.writeText(text); }
    catch { throw Error('复制失败，请允许浏览器访问剪贴板'); }
  }
  function read(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  function connect({state, styles, edit, render, value, visible, run, post, el, select, dialog, modal, button}) {
    let sequence = 0, locked = false, lastRun = 0;
    const status = el('div','ir-status');
    status.setAttribute('role', 'status');
    function say(message, fail = false) {
      status.classList.toggle('bad', fail);
      status.textContent = message;
    }
    function picture(file, data) {
      const img = el('img','ir-image');
      const kind = data.startsWith('/9j/') ? 'jpeg' : data.startsWith('UklGR') ? 'webp' : 'png';
      img.src = 'data:image/' + kind + ';base64,' + data;
      img.alt = file.name;
      const dismiss = el('button','','清除');
      dismiss.onclick = () => {
        sequence++;
        review.hidden = true;
        host.replaceChildren();
      };
      const caption = el('div','ir-row');
      caption.append(el('small','', file.name), dismiss);
      if (window.ToolflowCreative.available()) {
        caption.append(button('发到创作中心', () => window.ToolflowCreative.image(file)));
      }
      host.replaceChildren(img, caption, status);
    }
    function display(file, data, meta, ticket) {
      const groups = groupsOf(meta);
      const title = file.name.replace(/\.[^.]+$/, '');
      const name = title.slice(0, 60);
      const sampler = meta.sampler || {}, model = meta.model || {};
      const actions = el('div','ir-row ir-actions');
      const params = el('dl','ir-params');
      const details = [['尺寸',meta.size?.join(' × ')], ['种子',seedOf(sampler)], ['步数',sampler.steps],
        ['CFG',sampler.cfg], ['采样器',sampler.sampler], ['调度器',sampler.scheduler], ['降噪',sampler.denoise],
        ['模型',model.unet], ['CLIP',model.clip], ['VAE',model.vae]];
      for (const [label, item] of details) {
        if (item != null && item !== '') params.append(el('dt','',label), el('dd','',item));
      }
      async function activate() {
        if (state.busy || state.loading) throw Error('工作流繁忙，请稍后重试');
        if (!inDesk()) {
          const id = document.getElementById('ac-select').value || state.id;
          if (!id) throw Error('请先在专属控制台选择工作流');
          await window.ToolflowAdapter.open(id);
          if (!inDesk() || state.id !== id) throw Error('目标工作流已切换，请重新选择');
        }
        if (!state.current || state.busy || state.loading) throw Error('请先在专属控制台加载工作流');
      }
      function control(label, fn, cls = '') {
        const b = el('button', cls, label);
        b.onclick = async event => {
          if (locked || event.detail > 1) return;
          locked = true;
          host.inert = true;
          try {
            await activate();
            if (ticket === sequence && b.isConnected) await fn();
          } catch (err) {
            if (ticket === sequence) say(err.message, true);
          } finally {
            locked = false;
            host.inert = false;
          }
        };
        return b;
      }
      function prompt(label, source) {
        const block = el('div','ir-prompt');
        const input = el('textarea');
        input.value = source || '';
        input.setAttribute('aria-label', label);
        input.rows = label === '正向提示词' ? 4 : 2;
        const copyText = el('button','','复制');
        copyText.onclick = async () => {
          try { await copy(input.value); say('已复制' + label); }
          catch (err) { say(err.message, true); }
        };
        const row = el('div','ir-row');
        row.append(el('strong','', label), copyText);
        block.append(row, input);
        host.append(block);
        return input;
      }
      const hasStyles = groups.some(g => g.rows.length);
      const hasPrompts = !!(cleanPrompt(meta.positive) || cleanPrompt(meta.negative));
      if (!hasStyles && !hasPrompts && (meta.ok === false || !params.childElementCount)) {
        say('图片未包含可识别的生成信息');
        return;
      }
      say('');
      host.append(actions);
      const positive = prompt('正向提示词', meta.positive);
      const negative = prompt('负向提示词', meta.negative);
      const snapshot = () => ({positive:positive.value, negative:negative.value, image_b64:data});
      async function apply(action) {
        if (action === 'single' && Date.now() - lastRun < 750) return;
        if (action === 'single' && state.pendingReceipt) throw Error('请先在专属控制台核对上次提交回执');
        const fields = state.current.fields.filter(f => visible(f));
        const {edits, stacks} = plan(state.current, fields, value('mode'),
          {...meta, ...snapshot(), groups}, action);
        for (const [key, next] of Object.entries(edits)) edit(key, next);
        for (const stack of stacks) styles.applyDraft(stack.field, stack.rows, name);
        render();
        if (action === 'single') {
          lastRun = Date.now();
          say('正在校验并提交…');
          const result = await run(true, true);
          if (ticket === sequence && result) say('已提交 · ' + result.prompt_id);
          return;
        }
        const labels = {prompts:'提示词', styles:'画风', both:'提示词和画风', parameters:'生成参数'};
        const matches = action === 'parameters' ? fields.filter(f => Object.hasOwn(edits, f.key)).map(f => f.label) : [];
        say('已应用到当前草稿 · ' + (matches.length ? matches.join('、') : labels[action]));
      }
      if (hasPrompts || hasStyles) {
        const label = hasStyles && hasPrompts ? '用图中提示词和画风跑一张' : hasStyles ? '用图中画风跑一张' : '用图中提示词跑一张';
        const single = control(label, () => apply('single'), 'ir-single ac-primary');
        single.title = '按当前工作流提交一次，批量设为 1，替换原画风。采样参数需单独应用。';
        actions.append(single);
        actions.append(control('用提示词', () => apply('prompts')));
        if (hasStyles) actions.append(control('用画风', () => apply('styles')), control('一起用', () => apply('both')));
      }
      for (const [index, group] of groups.entries()) {
        if (!group.rows.length) continue;
        const stage = {moss:'MOSS', krea:'K2', k2:'K2'}[group.stage] || ('第 ' + (index + 1) + ' 组');
        const block = el('section','ir-group');
        const list = el('div');
        const displayRows = () => list.replaceChildren(styles.preview(group.rows));
        const target = select([['','自动匹配'],['m','MOSS'],['k','K2'],['mk','两侧'],['skip','跳过']], '', '双采目标 · ' + stage);
        target.title = 'MIMI 使用独立 B 库，通用工作流按分组顺序填入管理器';
        target.onchange = () => { group.target = target.value; };
        const row = el('div','ir-row');
        row.append(el('strong','',stage + ' · LoRA'), target);
        block.append(row);
        if (group.unet) block.append(el('small','',group.unet));
        displayRows();
        const tools = el('div','ir-row');
        tools.append(control('编辑 LoRA', () => {
          const draft = structuredClone(group.rows);
          const done = button('更新图片画风', () => {
            if (!draft.length || draft.some(item => !item.name.trim())) throw Error('请填写 LoRA 名称，或在分组目标中跳过整组');
            group.rows = draft;
            displayRows();
            modal.close();
          }, 'ac-primary');
          dialog('编辑图片画风 · ' + stage, ...styles.editorRows(draft), done);
        }), control('存为预设', () => styles.importRows(group.rows, name, {...snapshot(), group})));
        block.append(list, tools);
        host.append(block);
      }
      if (hasStyles) host.append(control('保存到画风库', () => {
        const selected = groups.filter(g => g.target !== 'skip');
        return styles.collect(structuredClone(selected), name, snapshot());
      }));
      if (params.childElementCount) {
        host.append(el('strong','','生成参数'), params, control('应用匹配的参数', () => apply('parameters')));
      }
    }
    async function inspect(files, allowed) {
      const ticket = ++sequence;
      review.hidden = false;
      review.open = true;
      host.replaceChildren(status);
      say('正在解析…');
      review.scrollIntoView({block:'start'});
      try {
        if (!allowed) throw Error('请在本机管理员会话中使用图片反查');
        if (files.length !== 1) throw Error('每次请拖入一张图片');
        const file = files[0];
        if (!/^(image\/(png|jpeg|webp))$/i.test(file.type) && !/\.(png|jpe?g|webp)$/i.test(file.name)) {
          throw Error('请选择 PNG、JPEG 或 WebP 图片');
        }
        if (!file.size || file.size > 8 * 1024 * 1024) throw Error('图片大小应在 1 字节至 8 MiB 之间');
        const data = await read(file);
        if (ticket !== sequence) return;
        picture(file, data);
        const meta = await post('intake/scan', {temporary:true, name:file.name, data_b64:data});
        if (ticket === sequence) display(file, data, meta, ticket);
      } catch (err) {
        if (ticket === sequence) say(err.message, true);
      }
    }
    window.ToolflowImages.inspect = inspect;
  }
  window.ToolflowImages = {isImage, connect, copy, matchOption, parameters, read};
})();
