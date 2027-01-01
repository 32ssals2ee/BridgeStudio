// A dialog owns its review, operation IDs and polling. No project or workflow writes from this module.
const endpoint = '/api/creative_studio/previews';
const localURL = path => window.withToken ? window.withToken(path) : path;
const post = (body, path=endpoint) => BridgeSDK.api(localURL(path), {method:'POST', body:JSON.stringify(body)});
const statusText = {
  accepted:'等待空闲', submitting:'提交中', submitted:'已提交', running:'生成中',
  receipt_unknown:'回执待核对', collect:'保存预览中', done:'已保存', error:'保存失败', failed:'生成失败', cancelled:'已取消'
};
const fileURL = (ref, small=false) => localURL('/api/creative_studio/preview-file?' +
  new URLSearchParams({...ref, ...(small && {size:320})}));

function node(tag, cls, ...children) {
  const element = document.createElement(tag);
  element.className = cls;
  element.append(...children);
  return element;
}
const line = (...children) => node('div', 'pvLine', ...children);
const note = text => node('span', 'pvNote', text);
function button(title, fn, cls='') {
  const element = node('button', cls, title);
  element.type = 'button';
  element.onclick = fn;
  return element;
}
function choice(title, checked, change) {
  const input = node('input', '');
  input.type = 'checkbox';
  input.checked = checked;
  input.onchange = () => change(input.checked);
  return node('label', 'pvChoice', input, title);
}
function photo(ref, title, refs) {
  const image = node('img', '');
  image.alt = title;
  image.loading = 'lazy';
  image.decoding = 'async';
  image.dataset.workRef = JSON.stringify(ref);
  if(refs)image.dataset.workRefs = JSON.stringify(refs);
  image.dataset.studioOriginal = fileURL(ref);
  image.src = fileURL(ref, true);
  return image;
}

// Fetch only the visible page. Late replies must not replace the next page or another actor's clothes.
export async function fillCovers(entries) {
  for(let offset=0; offset<entries.length; offset+=50) {
    const page = entries.slice(offset, offset+50).filter(row => row.root.isConnected);
    if(!page.length)continue;
    const {albums} = await post({action:'covers', targets:page.map(row => row.target)});
    page.forEach(({root, title, manual, insert, large}, i) => {
      const {images,workRefs} = albums[i];
      if(!root.isConnected || !images.length || (manual && !images[0].locked))return;
      const image = photo(images[0].workRef, title, workRefs || images.map(item=>item.workRef));
      if(large)image.src=image.dataset.studioOriginal;
      image.dataset.viewerScene=page[i].target.kind;
      image.onerror=()=>image.replaceWith(note('预览不可用 · '+title));
      if(insert) {
        const old = root.querySelector('img');
        if(old)old.replaceWith(image);
        else root.prepend(image);
      } else root.replaceChildren(image);
    });
  }
}

export function wardrobeTarget(actor, look) {
  const keys = ['setId','styleId','viewId','scope'];
  const selection = Object.fromEntries(keys.filter(key => look[key]).map(key => [key, look[key]]));
  return {kind:'wardrobe', actorId:actor.id, look:selection};
}

export function actorEntries(actors, sharedWardrobe) {
  const entries = [];
  for(const actor of actors.filter(item => item.oc)) {
    entries.push({target:{kind:'character', actorId:actor.id}, title:actor.title});
    function outfit(set, shared) {
      const look = {setId:set.id};
      if(shared)look.scope = 'shared';
      const base = [actor.title, set.title].join(' · ');
      const add = (selection, title) => entries.push({target:wardrobeTarget(actor,selection),title});
      add(look,base);
      for(const style of set.styles || [])add({...look,styleId:style.id},base+' · '+style.title);
      for(const view of set.views || [])add({...look,viewId:view.id},base+' · '+view.title);
      for(const style of set.styles || []) {
        for(const override of style.views || []) {
          const view = set.views?.find(item => item.id===override.viewId);
          if(view)add({...look,styleId:style.id,viewId:view.id},[base,style.title,view.title].join(' · '));
        }
      }
    }
    for(const set of actor.wardrobe?.sets || [])outfit(set,false);
    for(const set of actor.sharedWardrobe?.sets || [])outfit(set,true);
    for(const link of actor.sharedWardrobe?.links || []) {
      const set = sharedWardrobe?.sets?.find(item => item.id===link.setId);
      if(set)outfit(set,true);
    }
  }
  return entries;
}

export async function openActors(actors, selection, refresh) {
  await flush();
  const rev = S.rev, doc = S.doc;
  const entries = selection ? [selection] : actorEntries(actors,doc.sharedWardrobe);
  return openPreviews(entries, async () => {
    const {workflow,params} = await bridge.request('creative.inspect',{});
    if(doc!==S.doc || rev!==S.rev || dirty || saving || conflict)throw Error('工程已变化，请重新打开补图');
    return {rev,workflow,params};
  }, () => {
    if(S.doc!==doc)return;
    if(refresh)refresh();
    else if(S.characterView)drawCharacterBoard();
  });
}

async function showImage(images, index, entry, trigger) {
  const items = images.map(({workRef}) => ({workRef,title:entry.title,scene:entry.target.kind}));
  let viewer;
  try {
    viewer = await import('/static/library-viewer.js');
  } catch(error) {
    if(!(error instanceof TypeError) || !window.parent.StudioImages?.open)throw error;
    if(trigger.isConnected)window.parent.StudioImages.open(fileURL(items[index].workRef),entry.title);
    return;
  }
  if(trigger.isConnected)await viewer.openViewer(items,index,trigger);
}

export function openPreviews(entries, inspect, onClose) {
  if(!document.getElementById('pvStyles')) {
    const css = node('link','');
    css.id = 'pvStyles';
    css.rel = 'stylesheet';
    css.href = '/plugin/creative_studio/preview-jobs.css';
    document.head.append(css);
  }
  const dialog = node('dialog','previewJobs');
  dialog.setAttribute('aria-label','补充预览图');
  const close = button('关闭',() => dialog.close());
  const heading = line(node('strong','','补充预览图'), close);
  heading.classList.add('pvHeading');
  const error = node('div','pvError');
  error.setAttribute('role','alert');
  const options = {includeMissing:true,includeExisting:false,mode:'append'};
  const mode = node('select','');
  mode.setAttribute('aria-label','已有自动预览');
  mode.add(new Option('追加预览','append'));
  mode.add(new Option('替换未锁定的自动预览','replace'));
  const controls = line(choice('缺图',true,v => change('includeMissing',v)),
    choice('已有图',false,v => change('includeExisting',v)), mode);
  mode.onchange = () => change('mode',mode.value);
  const albums = node('div','pvAlbums'), history = node('div','pvHistory');
  const review = node('div','pvReview'), pager = line(), status = note('正在读取预览…');
  const configure = node('div','pvConfigure',controls,pager);
  const plan = button('预览计划',() => perform(prepare),'pvPrimary');
  const refresh = button('刷新进度',() => perform(load));
  const actions = line(status,refresh,plan);
  const content = node('div','pvContent',configure,actions,error,review,albums,history);
  dialog.append(heading,content);
  document.body.append(dialog);
  dialog.showModal();
  let page=0, busy=false, timer, request=0, changed=false, selected=new Set(), previous='';
  let running=false;
  const available = () => dialog.open && dialog.isConnected;
  const current = () => entries.slice(page*50,page*50+50);
  function clear() {review.replaceChildren();error.textContent='';}
  function change(key,value) {options[key]=value;clear();}
  function trouble(problem) {
    if(available())error.textContent=problem.message || '补图操作失败，请刷新后重试';
  }
  async function perform(fn) {
    if(!available() || busy)return;
    busy = content.inert = true;
    error.textContent = '';
    clearTimeout(timer);
    try {await fn();}
    catch(problem) {trouble(problem);}
    finally {
      busy = content.inert = false;
      schedule();
    }
  }
  function pageControls() {
    const rows = current();
    selected=new Set(rows);
    pager.replaceChildren();
    if(entries.length>50) {
      function move(delta) {
        page+=delta;
        clear();pageControls();albums.replaceChildren();previous='';
        perform(load);
      }
      const back = button('上一页',()=>move(-1)), next = button('下一页',()=>move(1));
      back.disabled = !page;
      next.disabled = (page+1)*50>=entries.length;
      pager.append(back,note('第 '+(page+1)+' / '+Math.ceil(entries.length/50)+' 页 · 每批仅本页'),next);
    }
    if(rows.length>1)pager.append(button('全选 / 清空',()=>{
      selected = selected.size===rows.length ? new Set() : new Set(rows);
      for(const [index,box] of [...albums.querySelectorAll('input')].entries())box.checked=selected.has(rows[index]);
      clear();count();
    }));
  }
  function count() {
    status.textContent = '已选 '+selected.size+' / '+current().length+' 项';
    plan.disabled = !selected.size;
  }
  function drawAlbums(data) {
    const rows = current();
    const signature = JSON.stringify(data);
    if(previous===signature)return;
    previous=signature;
    albums.replaceChildren(...data.map(({images,busy:pending},index)=>{
      const entry = rows[index];
      const select = choice(entry.title,selected.has(entry),checked=>{
        if(checked)selected.add(entry);
        else selected.delete(entry);
        clear();count();
      });
      const summary=line(select,note(pending?'正在补图':images.length+' 张自动预览'));
      const group=node('div','pvAlbum',summary);
      if(images.length) {
        const strip=node('div','pvStrip');
        images.forEach(({workRef,locked},i)=>{
          const view=button('',()=>showImage(images,i,entry,view).catch(trouble),'pvImage');
          view.append(photo(workRef,entry.title));
          view.title='查看大图';
          function edit(label,action,disabled=false) {
            const control=button(label,()=>perform(async()=>{
              if(action==='remove' && !confirm('从「'+entry.title+'」移除这张自动预览？'))return;
              await post({action,workRef});
              changed=true;clear();await load();
            }));
            control.disabled=disabled;
            return control;
          }
          strip.append(node('div','pvTile',view,
            edit(locked?'解锁封面':'锁为封面',locked?'unpin':'pin'),
            line(edit('前移','earlier',i===0 || images[i-1].locked),edit('后移','later',locked || i===images.length-1),
              edit('移除','remove',locked))));
        });
        group.append(strip);
      }
      return group;
    }));
    count();
  }
  function drawHistory(batches) {
    const expanded=new Set([...history.querySelectorAll('details[open]')].map(row=>row.dataset.id));
    history.replaceChildren();
    if(!batches.length)return;
    history.append(node('strong','','补图记录'));
    for(const batch of batches) {
      const {items,operation_id} = batch;
      const done = items.filter(item=>item.preview_status==='done').length;
      const failures = items.filter(item=>['failed','error'].includes(item.preview_status)).length;
      const label = [new Date(batch.created*1000).toLocaleString(),done+' / '+items.length+' 已保存',
        failures && failures+' 项失败',batch.paused && '已暂停',batch.blocked].filter(Boolean).join(' · ');
      const detail=node('details','',node('summary','',label));
      detail.dataset.id=operation_id;
      detail.open=expanded.has(operation_id) || (!batch.finished && batches[0]===batch);
      function control(label,action) {
        return button(label,()=>perform(async()=>{
          if(action==='cancel' && !confirm('取消本批尚未完成的补图？'))return;
          await post({action,operation_id},'/api/batches/control');
          clear();await load();
        }));
      }
      if(!batch.finished && !batch.cancel_requested)detail.append(line(batch.paused ?
        control('继续补图','resume') : control('暂停','pause'),control('取消本批','cancel')));
      for(const item of items) {
        const state=item.preview_status;
        const row=line(note(item.title),node('span','',statusText[state] || state));
        if(item.code || item.preview_error)row.append(note(item.preview_error || item.code));
        if(item.cleanup==='retained')row.append(note('原输出已保留'));
        if(item.retried)row.append(note('已重试'));
        else if(['failed','cancelled','error'].includes(state))row.append(button(state==='error'?'重试保存':'重试',()=>perform(async()=>{
          await post({action:'retry',job_id:item.job_id,operation_id:crypto.randomUUID(),confirm:true});
          changed=true;clear();await load();
        })));
        detail.append(row);
      }
      history.append(detail);
    }
  }
  async function load() {
    clearTimeout(timer);
    const turn=++request;
    const data=await post({action:'list',targets:current().map(row=>row.target)});
    if(!available() || turn!==request)return;
    if(previous && previous!==JSON.stringify(data.albums))changed=true;
    drawAlbums(data.albums);
    drawHistory(data.batches);
    running=data.batches.some(batch=>(!batch.finished && !batch.paused) ||
      batch.items.some(item=>item.preview_status==='collect'));
  }
  function schedule() {
    clearTimeout(timer);
    if(!running || !available())return;
    timer=setTimeout(async()=>{
      if(busy || !available())return;
      if(!document.hidden && dialog.getClientRects().length) {
        try {await load();}
        catch(problem) {trouble(problem);running=false;}
      }
      schedule();
    },3000);
  }
  async function prepare() {
    clear();
    if(!options.includeMissing && !options.includeExisting)throw Error('请至少选择一种预览范围');
    if(!previous)throw Error('请先刷新进度，确认当前条目');
    const targets=current().filter(row=>selected.has(row)).map(row=>row.target);
    const settings=await inspect();
    const body={...settings,...options,targets};
    const result=await post({...body,action:'plan'});
    if(!available())return;
    const {items,skipped,token}=result;
    review.append(node('strong','',result.workflow+' · '+result.target+' · 待生成 '+items.length+' 项'),
      note('沿用创作台的工作流和采样参数，每项在队列空闲时生成。'));
    for(const item of items) {
      const label=[item.title,item.style,item.existing?'已有图':'缺图',item.replacing && '替换 '+item.replacing+' 张'].filter(Boolean);
      const detail=node('details','',node('summary','',label.join(' · ')),
        node('pre','',[item.positive,item.negative && '反向 · '+item.negative].filter(Boolean).join('\n')));
      detail.open=items.length===1;
      review.append(detail);
    }
    if(skipped.length)review.append(note('跳过 '+skipped.length+' 项 · '+[...new Set(skipped.map(x=>x.reason))].join('、')));
    if(!items.length)return;
    const operation=crypto.randomUUID();
    async function submit(trial) {
      const now=await inspect();
      if(!available())return;
      if(JSON.stringify(now)!==JSON.stringify(settings))throw Error('创作台已变化，请重新预览计划');
      let chosen=body, proof=token;
      if(trial && items.length>1) {
        const index=JSON.parse(previous).findIndex(album=>album.key===items[0].key);
        chosen={...body,targets:[current()[index].target]};
        const first=await post({...chosen,action:'plan'});
        if(!available())return;
        if(JSON.stringify(first.items[0])!==JSON.stringify(items[0]))throw Error('首项发生变化，请重新预览计划');
        proof=first.token;
      }
      await post({...chosen,action:'submit',token:proof,operation_id:operation,confirm:true});
      changed=true;clear();await load();
    }
    const run=line(button('试跑首项',()=>perform(()=>submit(true))));
    if(items.length>1)run.append(button('确认补图 '+items.length+' 项',()=>perform(()=>submit(false)),'pvPrimary'));
    review.append(run);
  }
  dialog.onclose=()=>{
    clearTimeout(timer);
    dialog.remove();
    if(changed)onClose?.();
  };
  pageControls();
  if(entries.some(entry=>entry.target.kind!=='style') && window.parent.agentBridgePanels?.list?.().some(p=>p.id==='intake')) {
    const picker=node('select','');
    picker.setAttribute('aria-label','补图画风');
    picker.add(new Option('沿用创作台画风',''));
    const lookup=node('input','');
    lookup.type='search';lookup.placeholder='按名称搜索画风';
    const search=button('查找画风',()=>perform(async()=>{
      const params=new URLSearchParams({view:'recipe',limit:50,filters:JSON.stringify(lookup.value.trim()?{q:lookup.value.trim()}:{})});
      const data=await BridgeSDK.api('/api/intake/recipes?'+params);
      picker.length=1;
      for(const {title,scope,recipe_id,version} of data.items)picker.add(new Option(title,JSON.stringify({scope,recipe_id,version})));
      picker.value='';delete options.recipe;clear();
      if(!data.items.length)error.textContent='没有匹配的画风';
    }));
    picker.onchange=()=>{clear();if(picker.value)options.recipe=JSON.parse(picker.value);else delete options.recipe;};
    configure.append(line(lookup,search,picker));
  }
  plan.disabled=true;
  load().then(schedule).catch(trouble);
  return dialog;
}
