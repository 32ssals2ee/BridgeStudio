const $ = id => document.getElementById(id);
const canvas = $('canvas'), ctx = canvas.getContext('2d');
const source = document.createElement('canvas');
const palette = ['#465d74','#e7ad78','#598f91','#c87060','#abbf88','#806b8c','#e2c27b','#91afca'];
const modes = [...document.querySelectorAll('[data-mode]')];
let layers = [], selected = -1, mode = 'blocks', width = 0, height = 0;
let proof = null, pending = null, tone = null;
let returnedFromPicker;

function status(text, error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

// Same integer-first luma and white matte as the standalone observation view.
function tonalImage() {
  if (!tone) {
    const pixels = source.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const values = new Uint8ClampedArray(pixels.width * pixels.height);
    const data = pixels.data;
    for (let i = 0; i < data.length; i += 4) {
      const sum = 2126 * data[i] + 7152 * data[i + 1] + 722 * data[i + 2];
      values[i / 4] = Math.floor(sum / 10000);
    }
    tone = { pixels, values };
  }
  const { pixels, values } = tone, data = pixels.data;
  const limit = $('threshold').valueAsNumber;
  for (let i = 0; i < values.length; i++) {
    const v = mode === 'gray' ? values[i] : values[i] < limit ? 0 : 255;
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v;
  }
  return pixels;
}

function rect(layer) {
  const [x, y, r, b] = layer.box;
  return [x * canvas.width / width, y * canvas.height / height,
    (r - x) * canvas.width / width, (b - y) * canvas.height / height];
}

function paint() {
  if (!width) return;
  const w = canvas.width, h = canvas.height;
  if (mode === 'blocks') {
    ctx.fillStyle = '#f3ecdf';
    ctx.fillRect(0, 0, w, h);
    for (const layer of layers) {
      if (layer.hidden) continue;
      ctx.fillStyle = layer.color;
      ctx.fillRect(...rect(layer));
    }
  } else if (mode === 'original') ctx.drawImage(source, 0, 0);
  else ctx.putImageData(tonalImage(), 0, 0);
  const stroke = Math.max(1, Math.max(w, h) / 950);
  if ($('boxes').checked) {
    ctx.save();
    for (const i of [...layers.keys()].filter(i => i !== selected).concat(selected)) {
      const layer = layers[i];
      if (!layer || layer.hidden) continue;
      const box = rect(layer);
      ctx.lineWidth = 3 * stroke;
      ctx.strokeStyle = '#101826bb';
      ctx.strokeRect(...box);
      ctx.lineWidth = stroke;
      ctx.strokeStyle = i === selected ? '#ffdc77' : '#c4f3ff';
      ctx.strokeRect(...box);
    }
    ctx.restore();
  }
  if (proof) {
    const x = Math.round(w * $('split').valueAsNumber / 100);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, x, h);
    ctx.clip();
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(proof, 0, 0, w, h);
    ctx.restore();
    if (x > 0 && x < w) {
      ctx.fillStyle = '#101826'; ctx.fillRect(x - stroke * 2, 0, stroke * 4, h);
      ctx.fillStyle = '#fff'; ctx.fillRect(x - stroke, 0, stroke * 2, h);
    }
  }
}

function setMode(next) {
  const old = mode;
  mode = next;
  try { paint(); } catch (error) {
    mode = old;
    if (error.name !== 'SecurityError') throw error;
    status('浏览器不允许读取该预演的像素，无法转换明度。', true);
  }
  for (const button of modes) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  $('levels').hidden = mode !== 'binary';
}

function update() {
  const current = layers[selected];
  $('count').textContent = `${layers.filter(x => !x.hidden).length} / ${layers.length}`;
  $('hide').disabled = $('tint').disabled = !current;
  $('hide').checked = !!current?.hidden;
  $('name').textContent = current ? `#${selected + 1} · ${current.name}` : '没有可用的编译框';
  $('detail').textContent = '';
  if (current) {
    const [x, y, r, b] = current.box;
    $('tint').value = current.color;
    $('detail').textContent = `${r - x} × ${b - y} px · 框面积 ${((r - x) * (b - y) * 100 / width / height).toFixed(1)}%`;
  }
  layers.forEach((item, i) => {
    item.row.setAttribute('aria-pressed', String(i === selected));
    item.row.classList.toggle('off', item.hidden);
    item.row.firstElementChild.style.backgroundColor = item.color;
    item.row.lastElementChild.textContent = item.hidden ? '已隐藏' : `#${i + 1}`;
  });
  paint();
}

function select(index) {
  selected = index;
  update();
  layers[index].row.scrollIntoView({block:'nearest', inline:'nearest'});
}

function clearProof() {
  pending?.removeAttribute('src');
  pending = proof = null;
  $('compare').hidden = true;
  $('split').value = '50';
  status('只读快照 · 编译框非最终入模框');
}

export function show({image, layout, returnedFromPicker: onReturn}) {
  const {width:w, height:h, items} = layout;
  if (![w,h].every(v => Number.isSafeInteger(v) && v > 0) || !image?.width || !image.height || !Array.isArray(items))
    throw new Error('预演快照或画幅无效');
  const next = items.map((item, i) => {
    const box = item?.bbox;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite) || box[0] < 0 || box[1] < 0 || box[2] > w || box[3] > h || box[0] >= box[2] || box[1] >= box[3])
      throw new Error(`第 ${i + 1} 个编译框无效，请检查预演场景`);
    const name = String(item.name || item.text || item.type || `区域 ${i + 1}`);
    const row = document.createElement('button');
    row.dataset.index = String(i);
    const label = document.createElement('span'); label.textContent = name;
    row.append(document.createElement('i'), label, document.createElement('small'));
    row.title = [name, item.caption, item.text].filter(Boolean).join(' · ');
    row.onclick = () => select(i);
    const color = palette[i % palette.length];
    return {box:[...box], name, color, initial:color, hidden:false, row};
  });
  const scale = Math.min(1, 2048 / Math.max(w,h));
  source.width = Math.max(1, Math.round(w * scale));
  source.height = Math.max(1, Math.round(h * scale));
  const c = source.getContext('2d');
  c.fillStyle = 'white'; c.fillRect(0,0,source.width,source.height);
  c.drawImage(image,0,0,source.width,source.height);
  returnedFromPicker = onReturn;
  width = w; height = h; layers = next; selected = layers.length - 1;
  canvas.width = source.width; canvas.height = source.height;
  canvas.style.aspectRatio = `${w} / ${h}`;
  canvas.style.setProperty('--ratio', String(w / h));
  $('layers').replaceChildren(...layers.map(item => item.row).reverse());
  $('size').textContent = `${width} × ${height} px`;
  $('boxes').checked = false;
  $('threshold').value = $('value').textContent = '128';
  tone = null;
  clearProof();
  setMode('blocks'); update();
  if (!layers.length) setMode('original');
}

for (const button of modes) button.onclick = () => setMode(button.dataset.mode);
$('boxes').onchange = $('split').oninput = paint;
$('threshold').oninput = () => { $('value').textContent = $('threshold').value; paint(); };
$('tint').oninput = () => { layers[selected].color = $('tint').value; setMode('blocks'); update(); };
$('hide').onchange = () => { layers[selected].hidden = $('hide').checked; update(); };
$('reset').onclick = () => {
  for (const layer of layers) { layer.color = layer.initial; layer.hidden = false; }
  setMode('blocks'); update();
};
canvas.onclick = event => {
  const r = canvas.getBoundingClientRect();
  const x = (event.clientX - r.left) / r.width * width, y = (event.clientY - r.top) / r.height * height;
  if (proof && x < width * $('split').valueAsNumber / 100) return;
  const hits = [];
  layers.forEach(({box:[l,t,right,b], hidden}, i) => {
    if (!hidden && l <= x && x < right && t <= y && y < b) hits.unshift(i);
  });
  if (hits.length) select(hits[event.altKey ? (hits.indexOf(selected) + 1) % hits.length : 0]);
};
$('pick').onclick = () => $('file').click();
function restorePickerFocus() {
  if (returnedFromPicker) returnedFromPicker();
  else $('pick').focus({preventScroll:true});
}
$('file').oncancel = restorePickerFocus;
$('remove').onclick = () => { clearProof(); paint(); };
$('file').onchange = async () => {
  restorePickerFocus();
  const file = $('file').files[0]; $('file').value = '';
  if (!file || !width) return;
  pending?.removeAttribute('src'); pending = null;
  if (!['image/png','image/webp','image/jpeg'].includes(file.type) || file.size > 64 * 1024 * 1024)
    return status('请选择 64 MiB 以内的 PNG、JPEG 或 WebP 图片。', true);
  const image = new Image(), url = URL.createObjectURL(file);
  pending = image; status('正在读取本地图片…');
  try {
    image.src = url;
    await image.decode();
    if (pending !== image) return;
    if (Math.abs(image.naturalWidth * height / image.naturalHeight / width - 1) >= .002)
      return status('图片比例与画幅不符，请选择等比例成图。未替换原对照。', true);
    const copy = document.createElement('canvas');
    copy.width = canvas.width; copy.height = canvas.height;
    copy.getContext('2d').drawImage(image, 0, 0, copy.width, copy.height);
    proof = copy;
    $('split').value = '50'; $('compare').hidden = false;
    status('左侧成图 · 右侧预览，拖动滑条对照'); paint();
  } catch (error) {
    if (pending !== image) return;
    if (error.name !== 'EncodingError') throw error;
    status('无法解码图片，原对照未更改。', true);
  } finally {
    URL.revokeObjectURL(url);
    if (pending === image) pending = null;
  }
};
window.show = show;
