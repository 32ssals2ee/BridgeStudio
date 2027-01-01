// Plugin entry point. The host owns the single media shelf, including keyboard and focus handling.
function owner() {
  let host = window;
  while (host.parent !== host && host.parent.location.origin === location.origin) host = host.parent;
  return host.StudioImages || window.StudioImages;
}

export async function openViewer(items, index = 0, trigger = document.activeElement) {
  const studio = owner();
  if (!studio) throw Error('图片查看器尚未就绪，请刷新重试');
  return studio.view(items, index, trigger);
}

export function openImage(image, trigger = image) {
  const studio = owner();
  if (!studio) throw Error('图片查看器尚未就绪，请刷新重试');
  return studio.fromImage(image, trigger);
}
