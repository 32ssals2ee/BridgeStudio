(() => {
  'use strict';
  const common = {
    steps:'采样迭代次数。步数越多通常越慢，优先使用模型推荐值。',
    cfg:'控制提示词对画面的影响。太高可能过饱和或失真，Turbo 模型通常用较低值。',
    sampler_name:'每一步如何去噪。对比不同算法时固定种子，配合模型推荐的调度器。',
    scheduler:'决定各步的噪声分布。即使步数和种子相同，改变调度器也会影响细节。',
    seed:'种子决定初始噪声。比较参数时固定种子，想探索不同构图时换一个种子。',
    image:'拖图片到输入框，或点选图。多选后核对目标节点，确认上传才会填入草稿。单独拖到控制台空白处可反查图片。',
    denoise:'重绘时去噪强度越高，变化通常越大。想保留原图构图可先尝试较低值。',
    start_at_step:'跳过此前的采样步骤。接续上一个采样器时，先核对它的结束步和总步数。',
    end_at_step:'在这一采样步停止。分段采样时，与下一段的起始步配合设置。',
    batch_size:'每个任务同时生成的张数。调高会增加显存占用，显存紧张时可分多次生成。',
    width:'图像宽度，以像素为单位。增大宽高会增加显存占用，请结合模型推荐分辨率调整。',
    height:'图像高度，以像素为单位。与宽度一起决定画幅，竖图的高度大于宽度。',
    filename_prefix:'保存文件时使用的名称前缀。可用子目录名加斜杠分组，例如 sketch/tea。',
    unet_name:'负责生成画面的扩散模型。请选与工作流、文本编码器和 VAE 匹配的版本。',
    ckpt_name:'主模型检查点，可能自带文本编码器和 VAE。不同模型架构通常不能混用。',
    clip_name:'把提示词编码为模型能理解的条件。请选择匹配主模型的编码器。',
    vae_name:'负责图像和潜空间之间的转换。版本不兼容可能导致偏色或解码失败。',
    loras:'整组 LoRA 按顺序加载。模型权重调节画面效果，CLIP 权重影响文本编码。仅作用于模型的加载器只使用模型权重。'
  };
  const mimi = {
    mode:'双采先运行 MOSS，再交给 K2 二采。单采只运行所选模型。切换后，画风、采样和保存选项随当前分支显示。',
    bus:'「分侧」可为 MOSS 和 K2 分别选择来源。「只用 A」或「只用 B」会统一两侧来源。「全关」让两侧都使用底模。',
    speed:'选择 MOSS 的 Spectrum 加速档位。可先关闭并固定种子，再逐档比较用时与细节。',
    slot:'点「选择」可跨分库挑选画风，点「编辑」修改本组 LoRA。仅启用的条目参与生成。',
    use_layout:'点「编辑画框」调整区域。也可在「构图预演」复制 MOSS JSON，开启后粘贴到布局框。MOSS 使用布局里的描述和画幅，描述为空时沿用主提示词。',
    compare:'额外预览应用 LUT 前的图像，方便对比调色效果。保存哪些结果由各分支的保存开关决定。',
    aspect_ratio:'决定宽高比。与百万像素数一起确定画幅，再按尺寸倍数对齐。',
    megapixels:'图像总像素数，以百万为单位。保持比例不变时，提高此值会同时增大宽和高。',
    multiple:'将宽高对齐到指定倍数。对齐后，实际像素数和比例会与目标略有差异。',
    lut_file:'选择调色用的查找表。可以打开「预览调色前的图像」比较同一张图应用前后的颜色。'
  };
  function button(text, label) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'fieldHelp';
    node.textContent = '?';
    node.dataset.help = text;
    node.setAttribute('aria-label', label ? label + '说明' : '查看说明');
    return node;
  }
  function field(f, kind) {
    const key = String(f.input || f.key).replace(/^clip_name\d+$/, 'clip_name');
    let guide;
    if (kind === 'mimi') {
      guide = mimi[key] || mimi[f.type];
      if (f.key === 'm' || f.key === 'k') guide = 'A 库可以叠加附加层，B 库使用所选画风。选「底模」会跳过这一侧的画风。';
      if (String(f.key).endsWith('.action')) guide = '固定会沿用当前种子，随机会在生成时重新抽取。递增或递减会在提交后把本节点的种子加一或减一。';
    }
    guide ||= common[key] || common[f.type] || common[f.key];
    const notes = new Set([f.hint, guide].filter(value => typeof value === 'string' && value.trim()));
    return notes.size ? button([...notes].join('\n\n'), f.label || f.key) : null;
  }
  window.BridgeHelp = {button, field};

  const selector = 'button.fieldHelp[data-help]';
  let anchor, tip, pinned, timer, observer;
  function hide() {
    clearTimeout(timer);
    if (!anchor) return;
    observer.disconnect();
    anchor.removeAttribute('aria-describedby');
    tip.remove();
    anchor = tip = null;
    pinned = false;
  }
  function position() {
    const rect = anchor.getBoundingClientRect();
    const view = window.visualViewport;
    const left = (view?.offsetLeft || 0) + 8;
    const top = (view?.offsetTop || 0) + 8;
    const right = left + (view?.width || innerWidth) - 16;
    const bottom = top + (view?.height || innerHeight) - 16;
    const above = rect.top - top - 6;
    const below = bottom - rect.bottom - 6;
    tip.style.maxWidth = 'min(23rem,' + Math.max(0, right - left) + 'px)';
    tip.style.maxHeight = Math.max(0, above, below) + 'px';
    const box = tip.getBoundingClientRect();
    const y = below >= box.height || below >= above ? rect.bottom + 6 : rect.top - box.height - 6;
    tip.style.left = Math.max(left, Math.min(rect.left - 12, right - box.width)) + 'px';
    tip.style.top = Math.max(top, Math.min(y, bottom - box.height)) + 'px';
  }
  function show(node) {
    clearTimeout(timer);
    if (anchor === node) return;
    hide();
    anchor = node;
    tip = document.createElement('div');
    tip.id = 'bridgeFieldTip';
    tip.className = 'fieldTip';
    tip.setAttribute('role', 'tooltip');
    tip.textContent = node.dataset.help;
    // A modal makes siblings inert. Keep the tip inside it and above its clipping region.
    tip.popover = 'manual';
    (node.closest('dialog') || document.body).append(tip);
    tip.showPopover?.();
    position();
    node.setAttribute('aria-describedby', tip.id);
    observer = new ResizeObserver(() => {
      if (anchor === node && !node.getClientRects().length) hide();
    });
    observer.observe(node);
  }
  document.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const node = event.target.closest(selector);
    if (node) show(node);
    else if (tip?.contains(event.target)) clearTimeout(timer);
  });
  document.addEventListener('pointerout', event => {
    if (!anchor || pinned || event.pointerType === 'touch') return;
    // Allow the pointer to cross the gap to read, select or scroll long text.
    if (anchor.contains(event.target) || tip.contains(event.target)) timer = setTimeout(hide, 150);
  });
  document.addEventListener('focusin', event => {
    if (event.target.matches(selector)) show(event.target);
    else if (!tip?.contains(event.target)) hide();
  });
  document.addEventListener('focusout', event => {
    if (event.target === anchor && !tip.contains(event.relatedTarget) && !tip.matches(':hover')) hide();
  });
  document.addEventListener('pointerdown', event => {
    if (anchor && !anchor.contains(event.target) && !tip.contains(event.target)) hide();
  }, true);
  document.addEventListener('click', event => {
    const node = event.target.closest(selector);
    if (!node) return;
    event.preventDefault();
    event.stopPropagation();
    if (anchor === node && pinned) return hide();
    show(node);
    pinned = true;
  }, true);
  window.addEventListener('keydown', event => {
    if (!anchor) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hide();
    } else if (event.target === anchor && tip.scrollHeight > tip.clientHeight) {
      const delta = {ArrowDown:32, ArrowUp:-32, PageDown:tip.clientHeight, PageUp:-tip.clientHeight}[event.key];
      if (delta) {
        event.preventDefault();
        tip.scrollTop += delta;
      }
    }
  }, true);
  document.addEventListener('scroll', event => {
    if (!anchor || event.target === tip) return;
    // Tab can scroll a newly focused button into view just after focusin.
    if (!pinned && document.activeElement === anchor && anchor.matches(':focus-visible')) {
      const rect = anchor.getBoundingClientRect();
      if (document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === anchor) {
        position();
        return;
      }
    }
    hide();
  }, true);
  document.addEventListener('close', hide, true);
  window.addEventListener('resize', hide);
  window.addEventListener('blur', hide);
  window.visualViewport?.addEventListener('resize', hide);
  window.visualViewport?.addEventListener('scroll', hide);
})();
