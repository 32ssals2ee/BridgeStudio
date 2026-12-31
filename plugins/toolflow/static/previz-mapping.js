// Adapted from LeafOwO/BridgeStudio PR #62 (CC BY-NC 4.0). Resolve targets from active input tools.
(() => {
  'use strict';
  const commonJS = typeof module !== 'undefined' && module.exports;
  const layouts = commonJS ? require('./layout.js') : window.ToolflowLayout;
  const images = commonJS ? require('./image-review.js') : window.ToolflowImages;
  const channels = {standard:'透视参考图', depth:'深度图', lineart:'线稿', normal:'法线图', bbox:'编号框截图'};
  const controlChannels = ['depth','lineart','normal'];

  function controlMode(name) {
    const text = String(name || '').toLowerCase();
    if (/openpose|dwpose|canny|scribble|segmentation|inpaint|softedge|tile|\bpose\b|姿势/.test(text)) return 'other';
    if (/depth|深度/.test(text)) return 'depth';
    if (/line[ _-]?art|线稿/.test(text)) return 'lineart';
    if (/normal|法线/.test(text)) return 'normal';
    return '';
  }

  function imageTargets(slots, value) {
    const targets = Object.fromEntries(Object.keys(channels).map(key => [key,[]]));
    for (const slot of slots) {
      if (slot.role === 'mask') continue;
      const controls = slot.controls || [];
      const modes = new Set(controls.map(c => c.preprocessor ? 'standard' : controlMode(c.key ? value(c.key) : c.name)));
      if (modes.has('other') || modes.size > 1) continue;
      const processor = controls.find(c => c.preprocessor)?.preprocessor;
      const mode = controls.length ? [...modes][0] : controlMode(slot.hint);
      if (mode === 'other') continue;
      const control = controls.length || slot.label.includes('控制图');
      const generic = !control && !/底图|参考图/.test(slot.label);
      const manual = generic || (control && !mode);
      let label = slot.label;
      if (processor) label += ' → ' + processor + ' 预处理';
      if (manual) label += ' · 请核对类型';
      const candidate = manual ? {...slot,label,manual:true} : {...slot,label};
      if (mode) {
        targets[mode].push(candidate);
      } else {
        if (!control) {
          targets.standard.push(candidate);
          targets.bbox.push(candidate);
        }
        if (manual) for (const name of controlChannels) targets[name].push(candidate);
      }
    }
    return targets;
  }

  function destinations(current, fields, tools, value, id) {
    const byKey = new Map(fields.map(field => [field.key,field]));
    const mimi = current.kind === 'mimi';
    const variant = current.variant && value(current.variant);
    const k2 = variant === 'k2' || (mimi && value('mode') === 'K2 单采');
    const prompts = new Map();
    function addPrompt({key,node,title}) {
      const field = byKey.get(key);
      if (!['textarea','string','text'].includes(field?.type)) return;
      prompts.set(key,{key,label:(node ? '#' + node + ' · ' : '') + (title || field.label || key)});
    }
    if (current.prompt_slot) addPrompt({key:current.prompt_slot});
    for (const prompt of tools.prompts || []) addPrompt(prompt);
    const camera = [...prompts.values()];
    const layout = [];
    const names = {moss:'MOSS 布局',kj:'KJ 提示词',core:'区域框'};
    for (const spec of tools.layouts || []) {
      if (k2 || !Object.hasOwn(names,spec.kind)) continue;
      if (mimi ? !byKey.has('use_layout') : !byKey.has(spec.key)) continue;
      if (spec.kind !== 'moss' && (!byKey.has(spec.width) || !byKey.has(spec.height))) continue;
      if (spec.kind === 'kj' && spec.mode && value(spec.mode) === 'always' &&
          (spec.linked_import || spec.imported && value(spec.imported))) continue;
      layout.push({...spec,prompt:byKey.has(spec.prompt) ? spec.prompt : null,label:'#' + spec.node + ' · ' + names[spec.kind]});
    }
    const native = id === 'moss' || /^mimi_moss_k2(_native)?$/.test(id) && variant === 'moss';
    const models = fields.filter(f => ['unet_name','ckpt_name','diffusion_model'].includes(f.input || f.key));
    const mossModel = models.length ? models.every(f => /moss/i.test(value(f.key))) : native;
    if (!mimi && !k2 && variant !== 'dual' && mossModel) {
      for (const prompt of native ? camera.slice(0,1) : camera) {
        layout.push({...prompt,kind:'prompt',label:prompt.label + ' · BBox 正向词'});
      }
    }
    const sizes = (tools.sizes || []).filter(s => s.ratio ? byKey.has(s.ratio) && byKey.has(s.megapixels) :
      byKey.has(s.width) && byKey.has(s.height));
    const inputs = (tools.images || []).filter(slot => byKey.get(slot.key)?.type === 'image');
    return {camera,layout,sizes,byKey,...imageTargets(inputs,value)};
  }

  // ResolutionSelector counts 1024² pixels per MP and rounds half units to even.
  const megapixel = 1024 ** 2;
  const ratioPattern = /^(\d+):(\d+)\b/;
  function sizeEdits(target, fields, width, height) {
    const edits = {};
    function set(key, raw) {
      const field = fields.get(key);
      const next = images.matchOption(field,raw);
      if (next === undefined) throw Error((field.label || key) + ' 不支持当前画幅，请调整分辨率');
      edits[key] = next;
    }
    if (target.ratio) {
      const gcd = (a,b) => b ? gcd(b,a % b) : a;
      const unit = gcd(width,height);
      const equivalent = fields.get(target.ratio).options?.find(option => {
        const ratio = String(option).match(ratioPattern);
        return ratio && width * ratio[2] === height * ratio[1];
      });
      set(target.ratio,equivalent ?? (width / unit) + ':' + (height / unit));
      set(target.megapixels,width * height / megapixel);
    } else {
      set(target.width,width);
      set(target.height,height);
    }
    return edits;
  }

  function outputSize(size, value, layout, sync) {
    if (!size) return layout;
    if (!size.ratio) return sync ? layout : {width:Number(value(size.width)),height:Number(value(size.height))};
    const multiple = Number(size.multiple ? value(size.multiple) ?? 8 : 8);
    function align(pixels) {
      const units = pixels / multiple;
      const floor = Math.floor(units);
      return (units - floor === 0.5 && floor % 2 === 0 ? floor : Math.round(units)) * multiple;
    }
    if (sync) return {width:align(layout.width),height:align(layout.height)};
    const ratio = String(value(size.ratio)).match(ratioPattern);
    if (!ratio || !Number(ratio[1]) || !Number(ratio[2])) throw Error('请检查工作流画幅比例');
    const scale = Math.sqrt(value(size.megapixels) * megapixel / (ratio[1] * ratio[2]));
    return {width:align(ratio[1] * scale),height:align(ratio[2] * scale)};
  }

  function spatialPrompt(layout, width, height) {
    if (![width,height].every(n => Number.isInteger(n) && n > 0)) throw Error('请检查当前工作流画幅');
    const x = n => Math.round(n * width / layout.width) - Math.floor(width / 2);
    const y = n => Math.round(n * height / layout.height) - Math.floor(height / 2);
    const items = layout.items.map(({label,caption,text,bbox}) => {
      const [left,top,right,bottom] = bbox;
      const box = [y(top),x(left),y(bottom),x(right)];
      if (box[0] >= box[2] || box[1] >= box[3]) throw Error('缩放后区域过小，请调整画框');
      return {label,caption,bbox:box,...(label === 'text' ? {text} : {})};
    });
    return JSON.stringify({width,height,summary:layout.summary,items,bbox_coord_space:'abs_centralized',bbox_format:'yxyx'});
  }

  function layoutEdits(spec, value, layout, sync = false, size, mimi) {
    if (spec.kind === 'prompt') {
      if (value('quality_prefix')) throw Error('发送 BBox 正向词前请清空外部质量前缀');
      const {width,height} = outputSize(size,value,layout,sync);
      return {[spec.key]:spatialPrompt(layout,width,height)};
    }
    const targetSize = mimi && !sync && !value('use_layout') && size ? outputSize(size,value,layout,false) : null;
    const {edits} = layouts.fromCreative(spec,value,layout,{syncSize:sync,targetSize});
    if (mimi) edits.use_layout = true;
    if (spec.prompt) edits[spec.prompt] = layout.summary.caption;
    return edits;
  }

  function withCamera(text, camera) {
    const lines = text.split('\n').filter(line => !line.startsWith('[Camera & Perspective Reference] Projection:'));
    const base = lines.join('\n');
    return base.includes(camera) ? base : [base,camera].filter(Boolean).join('\n');
  }

  function promptText(raw) {
    if (!raw.trim().startsWith('{')) return raw;
    try { return JSON.parse(raw).summary?.caption ?? raw; }
    catch { return raw; } // Freeform text may begin with a brace.
  }

  const mapping = {channels,destinations,sizeEdits,outputSize,spatialPrompt,layoutEdits,withCamera,promptText};
  if (commonJS) module.exports = mapping;
  else window.ToolflowPrevizMapping = mapping;
})();
