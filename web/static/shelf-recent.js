// Each line is one normal API envelope. Only the last line owns a page cursor.
export async function readRecent(args, instance, signal, display) {
  const body = {scope:args.scope || '', kind:args.kind || '', instance,
    offset:String(args.offset), limit:String(args.limit), index_batch:String(args.index_batch ?? 64)};
  if (args.stacks) body.stacks = '1';
  if (args.refresh) body.refresh = '1';
  const response = await fetch('/api/gallery/recent', {
    method:'POST', credentials:'same-origin', mode:'same-origin', cache:'no-store', redirect:'error',
    signal, headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
  });
  function failure(error) {
    if (response.status === 401 || error?.code === 'unauthorized') window.BridgeSDK.notifyUnauthorized(error?.message);
    return Object.assign(Error(error?.message || '图库加载中断，请刷新重试。'), {code:error?.code});
  }
  if (!response.ok) throw failure((await response.json()).error);
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream:true});
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const packet = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (!packet.ok) throw failure(packet.error);
        if (packet.data.page) return packet.data.page;
        display(packet.data);
      }
    }
    throw failure();
  } finally {
    reader.cancel().catch(() => {});
  }
}

// The existing output watch owns the native handle and the fallback reconciliation.
// Keep one lease for this visible gallery, even across paging and filter changes.
export function watchRecent(instance, api, changed, report) {
  const client = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  let timer, revision, stopped = false;
  const notify = action => api('/api/gallery/watch', {method:'POST', timeout:8000,
    keepalive:action === 'release', body:JSON.stringify({instance, client, action})});
  const release = () => notify('release').catch(() => {}); // Lease also expires after disconnect.
  async function check() {
    try {
      const result = await notify('check');
      if (stopped) return release();
      if (revision && result.revision !== revision) changed();
      revision = result.revision;
      timer = setTimeout(check, result.offline ? 15000 : 3000);
    } catch (error) {
      if (stopped) return;
      report(error);
      if (![401,403,404].includes(error.status)) timer = setTimeout(check, 15000);
    }
  }
  void check();
  return {instance, stop() { stopped = true; clearTimeout(timer); release(); }};
}
