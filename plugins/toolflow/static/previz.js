// Scene v1 carries a frozen description. Only explicit image choices request PNGs.
(() => {
  'use strict';
  const {channels,destinations,sizeEdits,layoutEdits,withCamera,promptText,spatialPrompt} = window.ToolflowPrevizMapping;
  const modes = {...channels,layout:'BBox 布局',camera:'镜头提示词'};
  const send = (target,action,fields = {}) => target.postMessage({type:'mimi.previz',version:1,action,...fields},location.origin);
  const isImage = mode => Object.hasOwn(channels,mode);
  const validText = value => typeof value === 'string' && value.length <= 16384;

  function validate({scene,id}) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !validText(scene?.camera) ||
        scene.output && !Object.hasOwn(modes,scene.output)) throw Error('构图来源无效');
    const {width,height,items,bbox_format,bbox_coord_space} = scene.layout || {};
    if (![width,height].every(n => Number.isInteger(n) && n >= 16 && n <= 4096) ||
        bbox_format !== 'xyxy' || bbox_coord_space !== 'abs' || !Array.isArray(items) || items.length > 192) {
      throw Error('构图画幅或坐标格式无效');
    }
    const ids = new Set();
    for (const item of items) {
      if (typeof item?.sourceId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.sourceId) || ids.has(item.sourceId) ||
          !['object','character','text'].includes(item.label) || !validText(item.name) ||
          !validText(item.caption) || !validText(item.text ?? '') || !Array.isArray(item.bbox) ||
          item.bbox.length !== 4 || item.bbox.some((v,i) => !Number.isInteger(v) || v < 0 || v > (i%2 ? height : width))) {
        throw Error('请核对构图对象与区域坐标');
      }
      ids.add(item.sourceId);
    }
  }

  function connect(helpers) {
    const {state,$,sdk,call,tools,activeFields,el,button,input,line,select,guard,dialog,modal,notify,value} = helpers;
    const frame = document.querySelector('#tab-previz iframe');
    const tab = document.getElementById('previz-tab');
    const consoleTab = document.getElementById('adapt-tab');
    const embedded = parent !== window;
    let enabled = false, active = !embedded, session, repeat;
    const draft = window.ToolflowSceneDraft.connect({...helpers,accepted(job) {
      state.poller?.stop();
      $('run').replaceChildren();
      notify('后台已接管 · ' + job.batch_id.slice(0,8));
      if (embedded) send(parent,'accepted',job);
    }});
    $('scene-job').onclick = guard(async () => {
      const job = state.sceneJob;
      if (embedded) return send(parent,'locate',job);
      const batch = await sdk.api('/api/batches?operation_id=' + encodeURIComponent(job.operation_id));
      const item = batch.items[0];
      notify([batch.status,item.prompt_id,...item.outputs.map(o=>o.filename)].filter(Boolean).join(' · '));
    });
    $('undo-scene').onclick = guard(draft.undo);
    $('layout').onclick = () => { if (enabled) tab.click(); };

    function finish(action, message) {
      if (!session) return;
      const {source,id,pictures,urls,form} = session;
      session = null;
      for (const row of pictures.values()) row.reject?.(Error('构图发送已取消'));
      for (const url of urls) URL.revokeObjectURL(url);
      if (form?.isConnected && modal.open) modal.close();
      send(source,action,{id,message,repeat:action === 'done'});
    }
    function availability(on, inView) {
      enabled = on;
      active = inView;
      if (!on || !active) finish('cancel','构图页面已切换，请重新发送');
      tab.hidden = $('layout').hidden = !enabled;
      if (frame.hasAttribute('src')) {
        send(frame.contentWindow,'availability',{enabled});
        if (!enabled) {
          if (tab.classList.contains('active')) consoleTab.click();
          frame.removeAttribute('src');
        }
      }
    }
    function picture(job,mode) {
      if (job !== session || !isImage(mode)) throw Error('构图已失效');
      if (!job.pictures.has(mode)) {
        const row = {};
        row.promise = new Promise((resolve,reject) => {
          const timer = setTimeout(() => row.reject(Error('构图渲染超时，请重试')),30000);
          row.resolve = blob => { clearTimeout(timer); resolve(blob); };
          row.reject = error => { clearTimeout(timer); job.pictures.delete(mode); reject(error); };
          send(job.source,'render',{id:job.id,mode});
        });
        job.pictures.set(mode,row);
      }
      return job.pictures.get(mode).promise;
    }
    function rendered({mode,error,blob}) {
      const row = session.pictures.get(mode);
      if (!row) return;
      if (!(blob instanceof Blob) || blob.type !== 'image/png' || !blob.size || blob.size > 8 * 1024 * 1024) {
        row.reject(Error(validText(error) ? error : '请提供不超过 8 MiB 的构图 PNG'));
      } else row.resolve(blob);
    }
    async function upload(job,files,live) {
      if (!files.length) return;
      const {scope} = await sdk.api('/api/intake/assets/scope');
      for (const file of files) {
        live();
        const {mode} = file;
        const blob = await picture(job,mode);
        const row = job.pictures.get(mode);
        live();
        if (!row.upload || row.upload.resource.scope !== scope) {
          const png = await window.ToolflowImages.read(blob);
          live();
          const result = await call('scene_upload',{mode,png,scope,target:state.current.target});
          if (!result.ref || result.resource?.scope !== scope || !result.resource.resource_id || !result.resource.version) {
            throw Error('图片登记或上传回执无效');
          }
          row.upload = result;
        }
        Object.assign(file,row.upload);
      }
    }
    async function offer(source,data) {
      const {id,scene,quick} = data;
      if (session?.id === id && session.source === source) return;
      if (session || modal.open || state.busy) return send(source,'cancel',{id,message:'请先完成当前操作'});
      const job = session = {source,id,pictures:new Map(),urls:[]};
      try {
        validate(data);
        if (source === parent) consoleTab.click();
        await state.pending;
        if (session !== job) return;
        if (!state.current || state.loading) throw Error('请先在专属控制台选择工作流');
        if (state.pendingReceipt || state.scenePending) throw Error('请先在控制台核对上次提交回执');
        await draft.save();
        if (session === job) return openForm(job,scene,quick === true);
      } catch (error) {
        if (session === job) finish('cancel',error.message);
        notify(error.message,true);
      }
    }
    async function closeCheck(id) {
      try {
        if (session && !state.busy) throw Error('请先确认或取消构图填入');
        await draft.beforeClose();
        if (session || state.busy || state.loading || state.scenePending) throw Error('请先核对提交状态');
        const pending = helpers.pendingWorkflows();
        if (pending.length) throw Error('请在工作流工具台核对提交回执 · ' + pending.join('、'));
        send(parent,'saved',{id,ok:true});
      } catch (error) {
        notify(error.message,true);
        send(parent,'saved',{id,ok:false,message:error.message});
      }
    }
    function receive({source,origin,data}) {
      if (origin !== location.origin || data?.type !== 'mimi.previz' || data.version !== 1) return;
      if (source === parent && embedded) {
        if (data.action === 'availability') return availability(data.enabled === true,data.active === true);
        if (data.action === 'save') return closeCheck(data.id);
      } else if (source === frame.contentWindow && frame.getAttribute('src') === '/plugin/previz/' &&
          source.location.pathname === '/plugin/previz/') {
        if (data.action === 'ready') return send(source,'availability',{enabled});
      } else return;
      if (!enabled || !active) return;
      if (data.action === 'offer') return offer(source,data);
      if (!session || session.id !== data.id || session.source !== source) return;
      if (data.action === 'rendered') rendered(data);
      if (data.action === 'cancel') finish('cancel');
    }
    function start() {
      window.addEventListener('message',receive);
      if (embedded) send(parent,'ready');
      else sdk.api('/api/capabilities').then(({capabilities}) => availability(capabilities.some(c =>
        c.plugin === 'previz' && c.name === 'previz.scene.validate'),true)).catch(error => notify(error.message,true));
    }
    function openForm(job,scene,quick) {
      const current = state.current, branch = draft.branch(), check = draft.freeze();
      const targets = destinations(current,activeFields(),tools(),value,state.id);
      const last = current.scene?.branch === branch ? current.scene : null;
      const {width,height,items} = scene.layout;
      const form = job.form = el('div','tf-send');
      const heading = $('select').selectedOptions[0]?.text || state.id;
      form.append(el('strong','',[heading,branch,width+' × '+height].filter(Boolean).join(' · ')));
      const grid = el('div','tf-send-grid'), routes = el('div','tf-send-routes');
      const image = el('img','tf-scene-preview');
      image.hidden = true;
      grid.append(routes,image);
      form.append(grid);
      let previewing;
      async function preview(mode) {
        previewing = mode;
        const blob = await picture(job,mode);
        if (job !== session || previewing !== mode) return;
        const row = job.pictures.get(mode);
        if (!row.url) job.urls.push(row.url = URL.createObjectURL(blob));
        image.alt = channels[mode];
        image.src = row.url;
        image.hidden = false;
      }
      const choices = [];
      for (const [mode,title] of Object.entries(modes)) {
        const slots = targets[mode];
        if (!slots.length) continue;
        const prior = last?.routes?.[mode];
        const auto = slots.length === 1 && !slots[0].manual ? slots[0].key : '';
        const destination = slots.find(slot => slot.key === prior)?.key || auto;
        const pick = select([['','请选择目标节点'],...slots.map(s=>[s.key,s.label])],destination,title+'目标');
        const use = input('',title,'checkbox');
        const suggested = mode === 'layout' ? items.length > 0 : mode !== 'bbox' && (mode !== 'camera' || !choices.length);
        use.checked = scene.output && !quick ? mode === scene.output : last ? !!prior : !!auto && suggested;
        const label = el('label');
        label.append(use,title);
        const row = line(label,pick);
        if (isImage(mode)) row.append(button('预览',() => preview(mode)));
        const toggle = () => {
          if (use.checked && isImage(mode) && pick.value) {
            for (const other of choices) {
              if (other.mode !== mode && isImage(other.mode) && other.pick.value === pick.value) other.use.checked = false;
            }
          }
          refresh();
        };
        pick.onchange = () => { use.checked = true; toggle(); };
        use.onchange = toggle;
        choices.push({mode,title,use,pick,slots});
        routes.append(row);
      }
      if (!choices.length) throw Error('当前分支没有可写的图片、布局或正向提示词');
      if (scene.output && !targets[scene.output].length) form.append(el('small','bad','当前分支没有兼容的'+modes[scene.output]+'输入'));
      const sync = input('','同步分辨率','checkbox');
      sync.checked = last?.sync ?? false;
      const label = el('label');
      label.append(sync,'同步分辨率');
      const sizes = targets.sizes.map(s=>[s.node,'#'+s.node+(s.ratio ? ' · 比例与百万像素' : ' · 宽高')]);
      const size = select([['','选择尺寸节点'],...sizes],last?.size || (sizes.length === 1 ? sizes[0][0] : ''),'尺寸节点');
      const hint = el('small'), warning = el('small','bad');
      const camera = el('textarea');
      camera.setAttribute('aria-label','镜头提示词');
      camera.value = last?.cameraSource === scene.camera ? last.camera : scene.camera;
      const details = el('div','tf-send-regions');
      const summary = el('textarea');
      summary.setAttribute('aria-label','全局描述');
      summary.placeholder = '全局描述';
      const primary = targets.camera[0]?.key;
      const main = primary ? String(value(primary) || '') : '';
      summary.value = last?.main === main ? last.caption : promptText(main);
      details.append(el('strong','','区域描述 · '+items.length),summary);
      const regions = items.map((item,index) => {
        const previous = last?.regions?.find(r => r.sourceId === item.sourceId && r.name === item.name && r.original === item.text);
        const type = select([['object','物体'],['character','人物'],['text','文字']],previous?.label || item.label,'区域类型 '+(index+1));
        const caption = input(previous?.caption ?? (item.caption || item.name),'区域描述 '+(index+1));
        const text = input(previous?.text ?? item.text,'画面文字 '+(index+1));
        type.onchange = () => { text.hidden = type.value !== 'text'; };
        type.onchange();
        const number = el('span','',item.number != null ? '#'+item.number : '2D');
        number.title = item.name;
        details.append(line(number,type,caption,text));
        return () => ({sourceId:item.sourceId,name:item.name,original:item.text,
          label:type.value,caption:caption.value,text:text.value,bbox:item.bbox});
      });
      const selected = mode => {
        const row = choices.find(r=>r.mode === mode && r.use.checked);
        return row?.slots.find(s=>s.key === row.pick.value);
      };
      const useSize = () => targets.sizes.find(s=>s.node === size.value);
      const mimi = current.kind === 'mimi';
      function refresh() {
        const spec = selected('layout');
        sync.disabled = !sizes.length && spec?.kind !== 'moss' && !spec?.edit_size;
        size.hidden = !sizes.length || mimi && !!spec;
        size.disabled = !sync.checked && spec?.kind !== 'prompt';
        hint.textContent = sync.checked && !sync.disabled ? '使用构图画幅，比例节点按倍数对齐' : '保留节点画幅，图片按构图尺寸发送';
        warning.textContent = spec?.upstream ? '上游连接了 bboxes，更新时可能重置画框。' :
          spec?.linked_characters ? '人物编号由上游控制，请核对。' : '';
        warning.hidden = !warning.textContent;
        camera.hidden = !selected('camera');
        details.hidden = !spec;
      }
      sync.onchange = size.onchange = refresh;
      form.append(line(label,size),hint,warning,camera,details);
      refresh();
      function layout() {
        if (!items.length || !summary.value.trim()) throw Error('请添加区域并填写全局描述');
        const boxes = regions.map((read,i) => {
          const {label,caption,text,bbox} = read();
          if (!caption.trim() || label === 'text' && !text.trim()) throw Error('请填写区域 '+(i+1)+' 描述和文字');
          if (bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) throw Error('区域 '+(i+1)+' 太小，请调整构图');
          return {label,caption,bbox,...(label === 'text' ? {text} : {})};
        });
        return {width,height,summary:{canvas:'single',caption:summary.value},items:boxes};
      }
      details.append(button('复制 BBox',async () => {
        await window.ToolflowImages.copy(spatialPrompt(layout(),width,height));
        notify('已复制 BBox 正向提示词');
      }));
      function plan() {
        const edits = Object.create(null), files = [], routes = {};
        for (const {mode,title,use} of choices) {
          if (!use.checked) continue;
          const slot = selected(mode);
          if (!slot) throw Error('请为'+title+'选择目标节点');
          routes[mode] = slot.key;
          if (!isImage(mode)) continue;
          if (files.some(row=>row.key === slot.key)) throw Error('同一节点只能接收一张图片');
          files.push({mode,key:slot.key});
        }
        if (!Object.keys(routes).length) throw Error('请至少选择一种输出');
        const spec = selected('layout'), prompt = selected('camera');
        const resize = sync.checked && !sync.disabled;
        if (!size.hidden && (resize || spec?.kind === 'prompt') && !useSize()) throw Error('请选择对应的尺寸节点');
        if (resize && !size.hidden) Object.assign(edits,sizeEdits(useSize(),targets.byKey,width,height));
        if (prompt && !camera.value.trim()) throw Error('请填写镜头提示词');
        const combined = prompt && spec && (mimi || spec.key === prompt.key || spec.prompt === prompt.key);
        if (prompt && !combined) {
          const raw = String(value(prompt.key) || '');
          if (raw.trim().startsWith('{')) throw Error('请同时选择 BBox 布局，以保留 JSON 正向词');
          edits[prompt.key] = withCamera(raw,camera.value.trim());
        }
        if (spec) {
          const data = layout();
          if (combined) data.summary.caption = withCamera(data.summary.caption,camera.value.trim());
          Object.assign(edits,layoutEdits(spec,value,data,resize,useSize(),mimi));
        }
        return {edits,scene:{version:1,branch,width,height,routes,files,sync:resize,size:size.value,
          cameraSource:scene.camera,camera:camera.value,caption:summary.value,main:edits[primary] ?? main,
          regions:regions.map(read=>read()),layoutSource:spec?.kind || null}};
      }
      const signature = () => JSON.stringify([state.id,current.version,current.revision,branch,state.draft,state.draftStyles,
        choices.filter(c=>c.use.checked).map(c=>[c.mode,c.pick.value]),sync.checked,size.value,
        selected('layout') && [summary.value,regions.map(read=>{
          const {sourceId,name,label,caption,text} = read();
          return [sourceId,name,label,caption,text];
        }).sort(([a],[b])=>a.localeCompare(b))]]);
      function live(checkDraft = true) {
        if (!active || !enabled || session !== job || !form.isConnected || !modal.open) throw Error('发送已取消');
        if (checkDraft) check();
      }
      async function deliver(submitNow) {
        if (state.busy) return;
        live();
        const planned = plan();
        modal.inert = true;
        try {
          await draft.exclusive(async () => {
            live();
            notify(planned.scene.files.length ? '正在登记构图图片…' : '正在保存草稿…');
            await upload(job,planned.scene.files,live);
            for (const row of planned.scene.files) planned.edits[row.key] = row.ref;
            await draft.apply({...planned,submitNow,live});
          });
          if (session !== job) return;
          repeat = {source:job.source,key:signature()};
          const message = submitNow ? '后台已接管 · 可查看构图任务' : '已填入，可在专属控制台撤回';
          finish('done',message);
          notify(message);
        } catch (error) {
          if (session === job && current.scene === planned.scene) {
            finish('cancel',error.message);
            consoleTab.click();
          }
          throw error;
        } finally { modal.inert = false; }
      }
      const actions = line(button('取消',()=>modal.close()),button('仅填入',()=>deliver(false)),
        button('发送并生图',()=>deliver(true),'ac-primary'));
      dialog('发送到工作流',form,actions);
      modal.addEventListener('close',() => { if (session === job) finish('cancel'); },{once:true});
      if (quick && repeat?.source === job.source && repeat.key === signature()) return guard(() => deliver(true))();
    }
    return {start,draft};
  }
  window.ToolflowPreviz = {connect};
})();
