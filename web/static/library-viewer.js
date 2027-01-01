// Plugin entry point. The host owns the single media shelf, including keyboard and focus handling.
function owner() {
  let host = window;
  try {
    while (host.parent && host.parent !== host && host.parent.location.origin === location.origin) host = host.parent;
  } catch (error) {
    if (error.name !== 'SecurityError') throw error;
  }
  return host.StudioImages || window.StudioImages;
}

let ready;
async function install() {
  if (!owner()) await import('/static/gallery.js');
  owner().install(document);
}

// A nested panel delegates to the same-origin shell. An independently opened plugin
// only needs the event bindings until a user actually opens a picture.
if (window.location?.pathname?.startsWith('/plugin/')) ready = install();

function stylesheet(file) {
  const href = '/static/'+file+'.css';
  if (document.querySelector('link[href="'+href+'"]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  document.head.append(link);
}

async function initialize() {
  const response = await fetch('/static/index.html',{mode:'same-origin',redirect:'error'});
  if (!response.ok) throw Error('无法加载图片查看器，请刷新后重试');
  const html = await response.text();
  const start = html.indexOf('<dialog id="shelfLightbox"');
  const end = html.indexOf('</dialog>',start);
  if (start<0 || end<0) throw Error('缺少媒体架，请更新主程序');
  const template = new DOMParser().parseFromString(html.slice(start,end+9),'text/html');
  const box = document.importNode(template.getElementById('shelfLightbox'),true);
  box.dataset.standalone = 'true';
  const studio = window.StudioImages;
  if (!window.INTAKE_STANDALONE) {
    const account = await window.BridgeSDK.api('/api/me');
    studio.localAdmin = account.local_admin === true;
    window.BridgeSDK.onUnauthorized(()=>{ studio.localAdmin=false; });
  }
  if (html.includes('src="/static/studio-ui.js"')) {
    stylesheet('studio-ui');
    if (!window.WorkbenchGrid) await import('/static/workbench-grid.js');
    await import('/static/studio-ui.js');
  }
  stylesheet('theme');
  stylesheet('media-shelf');
  stylesheet('library-viewer');
  await Promise.all([import('/static/shelf-keys.js'),import('/static/shelf-viewer.js')]);
  document.body.append(box);
  try {
    await import('/static/media-shelf.js');
    if (!window.MediaShelf) throw Error('图片查看器初始化失败');
    return box;
  } catch (error) {
    box.remove();
    throw error;
  }
}

let loading;
export function loadShelf() {
  loading ||= initialize().catch(error=>{
    loading = null;
    throw error;
  });
  return loading;
}

export async function openViewer(items, index = 0, trigger = document.activeElement) {
  await ready;
  const studio = owner();
  if (!studio) throw Error('图片查看器尚未就绪，请刷新重试');
  return studio.view(items, index, trigger);
}

export function openImage(image, trigger = image) {
  const studio = owner();
  if (!studio && ready) return ready.then(()=>owner().fromImage(image, trigger));
  if (!studio) throw Error('图片查看器尚未就绪，请刷新重试');
  return studio.fromImage(image, trigger);
}
