(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const original = () => el('shelfLightboxStage').firstElementChild;
  const tool = name => suffix => el(name + suffix);
  const search = tool('semantic'), sticker = tool('sticker');
  const dialog = search('Dialog'), editor = sticker('Dialog');
  const setting = name => search(name).value.trim();
  let image, run, scope, sourceName;

  window.addEventListener('shelf:detail', ({detail}) => {
    sticker('Open').hidden = search('Similar').hidden = detail.kind !== 'image';
    if (!detail.external && detail.trash_id == null && detail.scope && detail.relative) {
      window.MimiWorks?.attach(el('shelfExtraActions'), detail);
    }
  });
  function status(panel, message, error = false) {
    panel('Status').textContent = message;
    panel('Status').classList.toggle('bad', error);
  }
  function busy(on) {
    search('Options').disabled = on;
    search('Pause').hidden = !on || run?.action !== 'index';
    search('Pause').disabled = false;
  }
  function open() {
    const source = el('shelfSource');
    scope = source.value === '*' ? '' : source.value;
    sourceName = source.selectedOptions[0]?.textContent || '全部目录';
    search('Scope').textContent = sourceName + '（含子目录） · 使用本机 vLLM /v1/embeddings。构建时发送图片缩略图，搜索时发送描述或参考图缩略图。';
    busy(false);
    reference(null);
    dialog.showModal();
  }
  function reference(data, name = '') {
    image = data;
    search('Clear').hidden = !image;
    search('Query').disabled = !!image;
    search('Query').value = name;
    search('Results').replaceChildren();
    status(search, '');
  }
  function show(items) {
    for (const item of items) {
      const button = document.createElement('button'), photo = document.createElement('img');
      photo.src = safeMediaURL(item.thumb);
      photo.alt = item.name;
      button.title = item.relative;
      button.dataset.noPreview = '';
      button.append(photo, String(item.score) + ' · ' + item.name);
      button.onclick = () => {
        dialog.close();
        return window.MediaShelf.open(item, items);
      };
      search('Results').append(button);
    }
  }
  async function execute(action) {
    if (run) return;
    const job = run = {action};
    const body = {action, scope, port:Number(setting('Port')), model:setting('Model')};
    const call = () => api('/api/gallery/semantic', {method:'POST', body:JSON.stringify(body), timeout:60000});
    busy(true);
    search('Results').replaceChildren();
    status(search, '正在读取索引…');
    try {
      if (action === 'index') {
        let failed = 0, ready = 0, total = 0;
        do {
          const data = await call();
          if (run !== job) return;
          failed += data.failed.length;
          ready = data.ready ?? (ready + data.added);
          total = data.total ?? total;
          const phase = !data.more ? '已扫描' : job.paused ? '已暂停' : '构建中';
          status(search, phase + ' · 已建索引 ' + ready + ' / ' + total +
            (failed ? ' · 跳过 ' + failed + ' 张无法解码的图片' : ''));
          if (!data.more || job.paused) return;
          body.after = data.after;
          body.snapshot = data.snapshot;
        } while (run === job);
      } else if (action === 'search') {
        Object.assign(body, {query:image ? '' : setting('Query'), image, filter:setting('Filter')});
        const data = await call();
        if (run !== job) return;
        show(data.items);
        status(search, data.ready ? '已索引 ' + data.ready + ' 张 · 按余弦相似度显示 ' + data.items.length + ' 张' : '请先构建本目录向量索引。');
      } else {
        body.confirm = true;
        await call();
        if (run === job) status(search, '已清除此目录及模型的向量');
      }
    } catch (e) {
      if (run === job) status(search, e.message + (action === 'index' ? ' · 已保存进度，可继续构建。' : ''), true);
    } finally {
      if (run === job) { run = null; busy(false); }
    }
  }
  search('Open').onclick = open;
  async function chooseReference(photo) {
    const job = run = {action:'image'};
    busy(true);
    try {
      await photo.decode?.();
      const encoded = await imageThumbnail(photo, 320);
      if (run === job) reference(encoded.split(',')[1], photo.name || photo.alt || '已选择参考图');
    } catch (e) {
      if (run === job) status(search, '读取参考图失败 · ' + e.message, true);
    } finally {
      if (run === job) { run = null; busy(false); }
    }
  }
  search('Similar').onclick = () => { open(); return chooseReference(original()); };
  search('Pick').onclick = () => search('File').click();
  search('File').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    return chooseReference(file);
  };
  search('Clear').onclick = () => reference(null);
  search('Search').onclick = () => execute('search');
  search('Index').onclick = () => execute('index');
  search('Delete').onclick = () => {
    if (confirm('清除「' + sourceName + '」当前模型的向量索引？')) return execute('clear');
  };
  search('Pause').onclick = () => {
    run.paused = true;
    search('Pause').disabled = true;
    status(search, '当前批次结束后暂停…');
  };
  search('Close').onclick = () => dialog.close();
  dialog.onclose = () => {
    run = image = null;
    search('Results').replaceChildren();
  };


  const canvas = sticker('Canvas'), layers = [], layer = sticker('Layer');
  const scale = sticker('Scale'), rotation = sticker('Rotate');
  const current = () => layers[Number(layer.value)];
  let background, pointer, pendingFrame, session = 0;

  function draw() {
    if (pendingFrame) cancelAnimationFrame(pendingFrame);
    pendingFrame = null;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(background, 0, 0);
    for (const item of layers) {
      const size = item.scale / 100 * Math.min(canvas.width / item.bitmap.width, canvas.height / item.bitmap.height);
      ctx.save();
      ctx.translate(item.x, item.y);
      ctx.rotate(item.angle * Math.PI / 180);
      ctx.scale(size, size);
      ctx.drawImage(item.bitmap, -item.bitmap.width / 2, -item.bitmap.height / 2);
      ctx.restore();
    }
    sticker('Size').textContent = scale.value + '%';
    sticker('Angle').textContent = rotation.value + '°';
  }
  function select(index) {
    layer.replaceChildren(...layers.map((item, i) => new Option((i+1) + ' · ' + item.name, i)));
    layer.value = String(index);
    const item = current();
    sticker('Controls').disabled = !item;
    if (item) { scale.value = item.scale; rotation.value = item.angle; }
    status(sticker, item ? '在画布上拖动当前贴图' : '拖入透明 PNG 或 WebP，也可点「添加贴图」。');
    draw();
  }
  function add(item) {
    layers.push(item);
    select(layers.length - 1);
  }
  sticker('Open').onclick = async () => {
    const photo = original(), id = ++session;
    try {
      await photo.decode();
      if (id !== session || photo !== original()) return;
      if (photo.naturalWidth * photo.naturalHeight > 32000000) throw Error('原图超过 3200 万像素');
      const bitmap = await createImageBitmap(photo);
      if (id !== session || photo !== original()) { bitmap.close(); return; }
      background = bitmap;
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      select(-1);
      editor.showModal();
    } catch (e) {
      if (id !== session) return;
      release();
      el('shelfDetailStatus').textContent = '贴图打开失败 · ' + e.message;
    }
  };
  async function place(file) {
    const id = session;
    try {
      if (!file || !['image/png','image/webp'].includes(file.type)) throw Error('请选择 PNG 或 WebP 图片');
      const bitmap = await createImageBitmap(file);
      if (id !== session || !editor.open) { bitmap.close(); return; }
      if (bitmap.width * bitmap.height > 16000000) { bitmap.close(); throw Error('贴图超过 1600 万像素'); }
      add({bitmap, name:file.name, x:canvas.width / 2, y:canvas.height / 2, scale:25, angle:0});
    } catch (e) { if (id === session) status(sticker, e.message, true); }
  }
  sticker('Pick').onclick = () => sticker('File').click();
  sticker('File').onchange = e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) return place(file);
  };
  editor.ondragover = e => e.preventDefault();
  editor.ondrop = e => { e.preventDefault(); return place(e.dataTransfer.files[0]); };
  layer.onchange = () => select(Number(layer.value));
  sticker('Clone').onclick = () => {
    const item = current();
    add({...item, x:item.x + canvas.width * 0.04, y:item.y + canvas.height * 0.04});
  };
  sticker('Remove').onclick = () => {
    const [item] = layers.splice(Number(layer.value), 1);
    if (!layers.some(x => x.bitmap === item.bitmap)) item.bitmap.close();
    select(layers.length - 1);
  };
  scale.oninput = rotation.oninput = () => {
    Object.assign(current(), {scale:Number(scale.value), angle:Number(rotation.value)});
    draw();
  };
  canvas.onpointerdown = e => {
    if (!current() || e.button !== 0 || pointer) return;
    canvas.setPointerCapture(e.pointerId);
    pointer = {id:e.pointerId, item:current(), x:e.clientX, y:e.clientY};
  };
  canvas.onpointermove = e => {
    if (pointer?.id !== e.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    pointer.item.x += (e.clientX - pointer.x) * canvas.width / rect.width;
    pointer.item.y += (e.clientY - pointer.y) * canvas.height / rect.height;
    pointer.x = e.clientX; pointer.y = e.clientY;
    pendingFrame ??= requestAnimationFrame(draw);
  };
  canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = e => {
    if (pointer?.id === e.pointerId) {
      pointer = null;
      if (pendingFrame) draw();
    }
  };
  sticker('Copy').onclick = async () => {
    try { await window.MediaShelf.copyCanvas(canvas); status(sticker, '合成图已复制'); }
    catch (e) { status(sticker, e.message, true); }
  };
  sticker('Export').onclick = () => canvas.toBlob(blob => {
    if (!blob) return status(sticker, 'PNG 生成失败', true);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'BridgeStudio-sticker.png';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }, 'image/png');
  sticker('Close').onclick = () => editor.close();
  function release() {
    session++;
    if (pendingFrame) cancelAnimationFrame(pendingFrame);
    pendingFrame = null;
    for (const bitmap of new Set(layers.map(item => item.bitmap))) bitmap.close();
    background?.close();
    background = pointer = null;
    layers.length = 0;
    canvas.width = canvas.height = 1;
  }
  editor.onclose = release;
})();
