const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname,'../web/static/shelf-scans.js'),'utf8');

function harness(saved = new Map()) {
  const events = {}, controls = {}, timers = new Map(), writes = [], reads = [];
  const checks = [], polls = new Map();
  const localStorage = {getItem:key=>saved.get(key) ?? null,setItem:(key,value)=>saved.set(key,value),removeItem:key=>saved.delete(key)};
  const on = (name,fn) => { events[name] = fn; };
  const instance = {value:'local',addEventListener:on};
  const gallery = {getAttribute:()=>h.busy ? 'true' : null,addEventListener:on,
    querySelectorAll:()=>h.result ? [{complete:false,getClientRects:()=>[{}]}] : []};
  const targets = {value:'',replaceChildren(option){this.options = [option];},add(option){this.options.push(option);}};
  controls.select = targets;
  const button = key => controls[key] ||= {};
  const dialog = {querySelector:button,showModal(){this.open=true;},close(){this.open=false;}};
  const document = {addEventListener:on,getElementById:id=>id==='instanceSel' ? instance : gallery};
  const window = {addEventListener:on,confirm:()=>h.confirm,
    agentBridgePanels:{localAdmin:()=>h.admin,ready:()=>true,list:()=>[{id:'gallery'},{id:'intake'}]},
    ShelfGrid:{reading:()=>h.preview},MediaShelf:{indexLimit:()=>h.limit}};
  const h = {instance, targets, dialog, events, document, timers, writes, reads, admin:true, limit:200,
    host:{scope:'assets',instance:'local'}, start:button('[data-start]'), pause:button('[data-pause]'),
    full:button('[data-full]'), status:button('p'), auto:button('input'),
    async fire(){
      assert.equal(timers.size,1);
      const [timer] = timers.keys();
      timers.delete(timer);
      await timer.fn();
    },
    saved, checks, polls, revision:'initial',
    async poll(){
      assert.equal(polls.size,1);
      const [timer] = polls.keys();
      polls.delete(timer);
      await timer.fn();
    },
    async enable(){h.auto.checked=true;h.auto.onchange();await tick();},
    change:()=>events['shelf:outputchange'](),
    wake:()=>events['shelf:ready']()
  };
  const context = {document,window,AbortController,localStorage,crypto:require('node:crypto').webcrypto,
    MutationObserver:class {constructor(fn){h.submit=fn;} observe(){}},
    Option:class {constructor(label,value){this.value=value;}},
    setTimeout(fn,delay){const timer={fn,delay};(delay>=10000 ? polls : timers).set(timer,delay);return timer;},
    clearTimeout(timer){timers.delete(timer);polls.delete(timer);}};
  const mount = vm.runInNewContext(source.replace('export function','function')+'\nmountScans',context);
  const api = async (url,opts) => {
    if (opts.method==='POST') {
      const body=JSON.parse(opts.body);
      if (url==='/api/gallery/watch') {
        checks.push(body);
        if (body.action==='release') { assert.ok(opts.keepalive); return {released:true}; }
        return h.monitor?.(body) ?? {revision:h.revision,offline:h.offline};
      }
      assert.equal(url,'/api/intake/assets');
      writes.push(body);
      return h.respond?.(body) ?? result({full:body.full});
    }
    reads.push(url);
    if (url==='/api/intake/assets/scope') return h.host;
    assert.equal(url,'/api/intake/libraries');
    return {libraries:[{id:'ink',type:'style-md'},{id:'hidden',type:'style-md',enabled:false},{id:'text',type:'prompt-json'}]};
  };
  return Object.assign(h,mount({api,dialog,scanPreference:()=>instance.value,browse:()=>{h.shown=true;},visible:()=>!document.hidden,reading:()=>h.reading}));
}
const tick = () => new Promise(resolve=>setImmediate(resolve));
function result(fields={}) {
  return {scope:'assets',full:false,processed:1,checked:0,imported:1,skipped:0,done:true,sync:{done:true,processed:1},...fields};
}

test('scans only on request, merges changes, preserves pause across an outstanding batch and drains sync',async()=>{
  const h = harness();
  await h.open();
  assert.deepEqual(h.targets.options.map(o=>o.value),['','ink']);
  h.change(); h.wake();
  assert.equal(h.timers.size,0);
  await h.enable(); h.change(); h.change();
  let resolve;
  h.respond = () => new Promise(done=>{resolve=done;});
  const first=h.fire();
  h.wake(); h.change(); h.change(); h.pause.onclick();
  assert.equal(h.timers.size,0);
  resolve(result({done:false})); await first;
  assert.equal(h.timers.size,0);
  assert.match(h.status.textContent,/已暂停/);
  h.pause.onclick();
  h.respond = () => result({sync:{done:false,processed:1}});
  await h.fire();
  h.respond = () => ({scope:'assets',processed:2,done:true});
  await h.fire();
  h.respond = null;
  await h.fire();
  assert.deepEqual(h.writes.map(w=>w.action),['scan','scan','sync','scan']);
  assert.ok(h.writes.every(w=>w.instance==='local' && w.scope==='assets' && !w.full));
  assert.equal(h.reads.length,2);
  assert.equal(h.timers.size,0);
  h.dialog.querySelector('[data-show]').onclick();
  assert.ok(h.shown);
});

test('hidden, preview, list, submit and job pressure defer dispatch without polling',async()=>{
  const h=harness();
  await h.open();
  h.start.onclick();
  for (const key of ['preview','busy','reading','result']) {
    h[key]=true;
    await h.fire();
    assert.equal(h.timers.size,0);
    h[key]=false;
    h.wake();
  }
  h.document.hidden=true;h.events.visibilitychange();
  assert.equal(h.timers.size,0);
  h.limit=0;h.document.hidden=false;h.events.visibilitychange();
  assert.equal(h.timers.size,0);
  h.limit=4;h.submit();
  const first=[...h.timers.keys()][0];
  h.events.wheel(); h.events.input(); h.events.keydown();
  assert.equal(h.timers.has(first),false);
  assert.deepEqual([...h.timers.values()],[1200]);
  await h.fire();
  assert.equal(h.writes.length,1);
  assert.equal(h.writes[0].limit,4);
  assert.equal(h.timers.size,0);
});

test('turning off automatic updates suspends only automatic work',async()=>{
  const h = harness();
  await h.open();
  await h.enable();
  h.auto.checked=false;h.auto.onchange();
  assert.equal(h.timers.size,0);
  await h.enable();await h.fire();
  assert.equal(h.timers.size,0);
  h.start.onclick();
  h.auto.checked=false;h.auto.onchange();
  await h.fire();
  assert.equal(h.writes.length,2);
});

test('full verification requires confirmation, keeps the chosen library and stops on denial',async()=>{
  const h=harness();
  await h.open();
  h.targets.value='ink';h.full.onclick();
  assert.equal(h.timers.size,0);
  h.confirm=true;h.full.onclick();
  h.respond=()=>{throw Error('拒绝');};
  await h.fire();
  assert.deepEqual(h.writes[0],{scope:'assets',instance:'local',root:'library',library:'ink',full:true,limit:200,action:'scan',background:true});
  assert.match(h.status.textContent,/拒绝/);
  assert.equal(h.timers.size,0);
  h.respond=()=>result({scope:'another'});
  h.start.onclick();await h.fire();
  assert.match(h.status.textContent,/不匹配/);
  assert.equal(h.timers.size,0);
});

test('instance and permission changes fence pending work and late receipts',async()=>{
  const h=harness();
  h.admin=false;
  await assert.rejects(h.open(),/管理员/);
  assert.equal(h.reads.length,0);
  h.admin=true;h.host.instance='another';
  await assert.rejects(h.open(),/实例/);
  h.host.instance='local';
  await h.open(); await h.enable();
  let done;
  h.respond=()=>new Promise(resolve=>{done=resolve;});
  const read=h.fire();
  h.instance.value='new'; h.events.change();
  done(result({done:false})); await read;
  assert.equal(h.auto.checked,false);
  assert.equal(h.dialog.open,false);
  h.change();h.wake();
  assert.equal(h.timers.size,0);
  assert.equal(h.writes.length,1);
  assert.equal(h.checks.at(-1).action,'release');
  assert.equal(h.polls.size,0);
});

test('idle notifications stay cheap, coalesce during a scan and reconnect after offline',async()=>{
  const h=harness();
  await h.restore();
  assert.deepEqual(h.reads,[]);
  await h.open();
  assert.deepEqual(h.checks,[]);
  await h.enable(); await h.fire();
  for(let i=0;i<5;i++) await h.poll();
  assert.equal(h.writes.length,1);
  assert.equal(new Set(h.checks.map(body=>body.client)).size,1);
  assert.deepEqual([...h.polls.values()],[10000]);
  h.revision='external'; await h.poll();
  h.respond=()=>result({done:false});
  await h.fire();
  for(let i=0;i<20;i++) { h.revision=String(i); await h.poll(); }
  h.respond=null;
  await h.fire(); await h.fire();
  assert.equal(h.timers.size,0);
  assert.equal(h.writes.length,4);
  h.offline=true; h.revision='offline'; await h.poll(); await h.fire();
  assert.deepEqual([...h.polls.values()],[30000]);
  await h.poll(); assert.equal(h.timers.size,0);
  h.offline=false; h.revision='back'; await h.poll(); await h.fire();
  assert.equal(h.writes.length,6);
  assert.ok(h.writes.every(body=>body.background && !body.full && body.root==='output'));
});

test('reopen restores only an opted-in matching index and finishes interrupted enumeration',async()=>{
  const h=harness();
  await h.open(); await h.enable();
  h.respond=()=>result({done:false}); await h.fire();
  h.pause.onclick();
  const fresh=harness(h.saved);
  await fresh.restore();
  assert.equal(fresh.checks.length,0);
  await fresh.open();
  assert.equal(fresh.pause.textContent,'继续');
  fresh.pause.onclick(); await tick();
  await fresh.fire(); await fresh.fire();
  assert.equal(fresh.timers.size,0);
  const other=harness(h.saved);
  other.host.scope='changed'; await other.restore();
  assert.equal(other.checks.length,0);
  const restart=harness(h.saved);
  await restart.restore(); await tick(); await restart.fire();
  assert.equal(restart.writes.length,1);
  assert.deepEqual(restart.reads,['/api/intake/assets/scope']);
  assert.ok(!restart.dialog.open);
  fresh.auto.checked=false;fresh.auto.onchange();
  restart.events.storage({key:'local'});
  assert.equal(restart.checks.at(-1).action,'release');
  assert.equal(restart.polls.size,0);
  assert.equal(h.saved.size,0);
});

test('busy, hidden, page exit and authorization loss release the lease and fence late checks',async()=>{
  const h=harness();
  await h.open();
  let answer;
  h.monitor=()=>new Promise(resolve=>{answer=resolve;});
  await h.enable();
  h.limit=0; h.wake();
  assert.equal(h.checks.at(-1).action,'release');
  h.limit=4; h.monitor=null; h.wake(); await tick();
  const current=h.checks.at(-1);
  assert.notEqual(current.client,h.checks[0].client);
  answer({revision:'late'});await tick();
  assert.equal(h.checks.at(-1).client,h.checks[0].client);
  await h.fire(); assert.equal(h.writes[0].limit,4);
  h.document.hidden=true;h.events.visibilitychange();
  assert.equal(h.polls.size,0);
  assert.equal(h.checks.at(-1).client,current.client);
  h.document.hidden=false;h.events.visibilitychange();await tick();
  h.events.pagehide(); assert.equal(h.polls.size+h.timers.size,0);
  h.events.pageshow(); await tick(); await h.fire();
  h.admin=false; await h.restore();
  assert.equal(h.checks.at(-1).action,'release');
  assert.equal(h.polls.size+h.timers.size,0);
  h.admin=true;await h.restore(); await tick();
  h.events['bridge:unauthorized']();
  h.wake();assert.equal(h.polls.size+h.timers.size,0);
  assert.equal(h.auto.checked,false);
});

test('lost notification replies retry, and a permanent refusal stops automatic writes',async()=>{
  const h=harness();
  await h.open();
  h.monitor=()=>{throw new TypeError('offline');};
  await h.enable();
  assert.deepEqual([...h.polls.values()],[30000]);
  assert.equal(h.timers.size,0);
  h.monitor=null;await h.poll();await h.fire();
  h.monitor=()=>{throw Object.assign(Error('拒绝'),{status:403});};
  await h.poll();h.change();
  assert.equal(h.writes.length,1);
  assert.equal(h.polls.size+h.timers.size,0);
  assert.match(h.status.textContent,/拒绝/);
});

test('a failed automatic batch backs off and resumes without losing the user pause',async()=>{
  const h=harness();
  await h.open();await h.enable();
  h.respond=()=>{throw new TypeError('offline');};
  await h.fire();
  assert.match(h.status.textContent,/稍后续扫/);
  h.pause.onclick();
  assert.deepEqual([...h.polls.values()],[30000]);
  await h.poll();
  assert.equal(h.timers.size,0);
  h.respond=null;h.pause.onclick();await tick();
  await h.fire();
  assert.deepEqual(h.writes[1],h.writes[0]);
  await h.fire();
  assert.equal(h.timers.size,0);
  assert.match(h.status.textContent,/本轮完成/);
});
