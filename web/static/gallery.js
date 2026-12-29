let galleryVersion=0, gallerySearch;
async function loadGallery(reset=false){
  if(window.MediaShelf?.load){
    const handled=await window.MediaShelf.load(reset);
    if(handled!==false)return;
  }
  return loadGalleryLegacy(reset);
}

// Legacy output-only renderer. It remains the no-plugin / old-host fallback.
async function loadGalleryLegacy(reset=false){
  if(!reset&&$('#more').disabled)return;
  // Consume a video deep link once. Refresh/search must resume normal pagination.
  const jump=reset && galleryVersion===0 && window.BridgeAnnotations?.target?.();
  const video=jump?.type==='gallery' ? jump.parts : null;
  const version=++galleryVersion;$('#more').disabled=true;
  if(video) $('#more').hidden=true;
  const query=video ? new URLSearchParams({file:video[1],kind:'video',limit:2}) : new URLSearchParams({limit:24,offset:reset?0:state.galOffset,q:$('#galQuery').value.trim(),kind:$('#galKind').value,fav:$('#onlyFavorites').ariaPressed==='true'?'1':'0'});
  try{
    const d=await api('/api/images?'+query);
    if(version!==galleryVersion)return;
    const host=$('#gal');if(reset)host.replaceChildren();
    if(video){
      const [scope,relative]=video, item=d.items[0];
      if(!scope || d.scope!==scope || (item && item.scope!==scope))
        throw new Error('输出目录已切换或标识不匹配，请切回原输出目录后重新定位。');
      if(!relative || d.items.length!==1 || item.kind!=='video' || item.relative!==relative)
        throw new Error('标记的视频已移动或不存在，请刷新图库查看当前作品。');
    }
    for(const item of d.items){
      const figure=document.createElement('figure');
      const mediaUrl=(typeof safeMediaURL==='function')?safeMediaURL(item.url):item.url;
      if(!mediaUrl) continue;
      const media=document.createElement(item.kind==='video'?'video':'img');media.src=mediaUrl;
      if(media.tagName==='IMG'){
        media.alt=item.name;media.loading='lazy';media.tabIndex=0;
        media.onclick=()=>openViewer(mediaUrl,item.name);media.onkeydown=e=>{if(e.key==='Enter')media.click();};
      }else{media.controls=true;media.preload='metadata';}
      const bar=document.createElement('figcaption');
      const label=document.createElement('span');label.textContent=item.name;label.title=item.relative;
      const star=document.createElement('button');star.textContent=item.favorite?'★':'☆';star.title='切换收藏';
      star.onclick=async()=>{
        star.disabled=true;
        try{
          const data=await post('/api/images/favorite',{file:item.relative,enabled:!item.favorite});
          item.favorite=data.favorite;star.textContent=data.favorite?'★':'☆';
          if($('#onlyFavorites').ariaPressed==='true')loadGallery(true);
        }finally{star.disabled=false;}
      };
      bar.append(label);
      const notes = window.BridgeAnnotations;
      if(notes && d.scope){
        const tools=document.createElement('div');
        tools.className='gallery-notes';
        notes.mount(tools, {
          type:'gallery', id:notes.key(d.scope,item.relative), title:item.name,
          getText:async()=>{
            if(item.kind!=='image')return item.name;
            const meta=await post('/api/intake/scan',{path:item.path});
            const text=[meta.positive,meta.negative].filter(x=>typeof x==='string'&&x.trim()).join('\n');
            if(!text)throw new Error('这张图片没有可翻译的提示词');
            return text;
          },
          getFavorite:()=>item.favorite,
          onFavorite:async enabled=>{
            const saved=await post('/api/images/favorite',{file:item.relative,enabled,scope:d.scope});
            item.favorite=saved.favorite;
            if($('#onlyFavorites').ariaPressed==='true')loadGallery(true);
            return item.favorite;
          },
          onJump:()=>item.kind==='video'?media.focus():openImagePanel(item.relative)
        });
        figure.append(media,bar,tools);
      }else{bar.append(star);figure.append(media,bar);}
      if(item.kind==='image'){
        const inspect=document.createElement('button');inspect.textContent='详情';inspect.onclick=()=>openImagePanel(item.relative);
        const ref=document.createElement('button');ref.textContent='参考图';ref.onclick=()=>useReference(item.relative);bar.append(inspect,ref);
      }
      host.append(figure);
      if(video && media.getClientRects?.().length){
        media.focus({preventScroll:true});
        figure.scrollIntoView({block:'center'});
      }
    }
    state.galOffset=(reset?0:state.galOffset)+d.items.length;
    if(video){
      $('#galMeta').textContent=`已定位视频：${video[1]} · 刷新图库返回列表`;
      return;
    }
    $('#galMeta').textContent=d.count?`已显示 ${state.galOffset} / ${d.count}`:'没有匹配的作品';
    $('#more').hidden=state.galOffset>=d.count;
  }catch(e){if(version===galleryVersion)$('#galMeta').textContent=e.message;}
  finally{if(version===galleryVersion)$('#more').disabled=false;}
}
$('#galQuery').oninput=()=>{clearTimeout(gallerySearch);gallerySearch=setTimeout(()=>loadGallery(true),220);};
$('#galKind').onchange=()=>loadGallery(true);
$('#onlyFavorites').onclick=e=>{e.currentTarget.ariaPressed=String(e.currentTarget.ariaPressed!=='true');loadGallery(true);};
function openViewer(url,name){
  return window.StudioImages?.open(url,name);
}

// Reuse the shelf in results, history and same-origin plugin panels. Preserve each panel's
// primary action (pick, inspect, edit) and add separate controls on image hover or focus.
(()=>{
  const panels = new WeakSet();
  const box = document.getElementById?.('shelfLightbox');
  const source = img => img.dataset.studioOriginal || img.currentSrc || img.src;
  const candidates = (doc, start) => {
    const group = start.closest('dialog,.gallery,.grid,.results,.gallery-grid,.style-grid,.grid-list,.job-list,section,main') || doc;
    return Array.from(group.querySelectorAll('img')).filter(img=>eligible(img) && img.getClientRects().length);
  };
  function eligible(img){
    if (!img || img.tagName !== 'IMG' || img.naturalWidth < 40 || !source(img) ||
        img.closest('#shelfLightbox,#gal,.masked,.mask-note,[hidden],[aria-hidden=true],.avatar,.logo,[data-no-preview]')) return false;
    const rect = img.getBoundingClientRect();
    return rect.width >= 46 && rect.height >= 40 && !img.ownerDocument.defaultView.getComputedStyle(img).filter.includes('blur(');
  }
  function item(url,name,index=0){
    const label = String(name || '图片 '+(index+1)).slice(0,150);
    return {external:true,previewOnly:true,kind:'image',source:'preview',name:label,relative:label,url};
  }
  function openLegacy(url,name){
    const src = safeMediaURL(url);
    if (!src) return;
    const stage = document.getElementById('shelfLightboxStage');
    const image = document.createElement('img');
    image.className = 'ms-original';
    image.alt = name || '图片';
    image.src = src;
    stage.replaceChildren(image);
    document.getElementById('shelfDetailName').textContent = image.alt;
    document.getElementById('shelfClose').onclick = () => box.close();
    box.classList.add('ms-legacy');
    box.onclose = () => {
      if (box.open) return;
      stage.replaceChildren();
      box.classList.remove('ms-legacy');
    };
    box.showModal();
  }
  function open(url,name,all){
    if (!box || box.open || !url) return;
    if (!window.MediaShelf) return openLegacy(url,name);
    const rows = all?.length ? all : [item(url,name)];
    const current = rows.find(row=>row.url===url) || item(url,name);
    return window.MediaShelf.open(current,rows);
  }
  function install(doc){
    if(!box || !doc?.body || !doc.defaultView || !doc.addEventListener || panels.has(doc))return;
    panels.add(doc);
    let target, first;
    const bar=doc.createElement('div');
    bar.className='studio-image-tools';bar.hidden=true;
    const make=(label,action)=>{
      const button=doc.createElement('button');
      button.type='button';button.textContent=button.title=label;
      button.onclick=e=>{e.stopPropagation();e.preventDefault();if(eligible(target))action(target);};
      bar.append(button);return button;
    };
    function hide(){bar.hidden=true;target=null;}
    function view(img){
      const rows=candidates(doc,img).map((other,i)=>item(source(other),other.dataset.name||other.alt,i));
      const url=source(img);hide();open(url,img.alt,rows);
    }
    make('预览',view);
    const pair=make('对比',img=>{
      if(!first || !eligible(first) || first===img){
        first=first===img?null:img; update();return;
      }
      const rows=[first,img].map((n,i)=>item(source(n),n.alt,i));
      first=null;hide();window.MediaShelf.compareImages(rows);
    });
    function update(){
      pair.hidden = !window.MediaShelf?.compareImages;
      pair.textContent=!first?'对比':first===target?'取消':'对比 B';
      pair.title=first?'已选 A 图，选择另一张进行对比':'选为对比 A 图';
      pair.setAttribute('aria-pressed',String(first===target));
    }
    function reveal(img){
      if (!eligible(img) || box.open) return;
      if(first && !eligible(first))first=null;
      target=img;
      const parent=img.closest('dialog[open]')||doc.body;
      if(bar.parentNode!==parent)parent.append(bar);
      update();bar.hidden=false;
      const rect=img.getBoundingClientRect(),bounds=doc.documentElement;
      bar.style.left=Math.max(4,Math.min(bounds.clientWidth-bar.offsetWidth-5,rect.right-bar.offsetWidth-5))+'px';
      bar.style.top=Math.max(4,Math.min(bounds.clientHeight-bar.offsetHeight-5,rect.top+5))+'px';
    }
    doc.addEventListener('pointerover',e=>{
      if(bar.contains(e.target))return;
      if(eligible(e.target))reveal(e.target);else hide();
    },true);
    doc.addEventListener('focusin',e=>{
      if(bar.contains(e.target))return;
      const img=e.target.matches?.('img')?e.target:e.target.querySelector?.('img');
      if(eligible(img))reveal(img);else hide();
    });
    doc.addEventListener('keydown',e=>{
      if(e.key==='Escape'){first=null;hide();}
      if(e.key==='Enter'&&e.altKey&&eligible(target)){e.preventDefault();view(target);}
    });
    doc.addEventListener('scroll',hide,true);
    doc.defaultView.addEventListener('resize',hide);
    doc.addEventListener('pointerdown',e=>{if(!bar.contains(e.target)) hide();},true);
  }
  window.StudioImages={install,open};
  install(document);
})();
