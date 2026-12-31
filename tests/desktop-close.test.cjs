const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const desktop = join(__dirname, '..', 'companions', 'desktop');
const source = readFileSync(join(desktop, 'Desktop.cs'), 'utf8');
const origin = 'http://127.0.0.1:49123';
const tick = () => new Promise(resolve => setImmediate(resolve));

function page(options = {}) {
  const sent = [], calls = [];
  const window = {
    chrome: {webview: {postMessage: message => sent.push(message)}},
    location: {origin, pathname: '/', ...options.location},
    MimiDraft: {async save() { calls.push('save'); return {draft_id:'main', revision:3}; }},
    MimiJobs: {async beforeClose() { calls.push('jobs'); return {accepted:true, active:false}; }},
  };
  window.window = window;
  window.top = options.frame ? {} : window;
  const run = () => {
    const code = readFileSync(join(desktop, 'before-close.js'), 'utf8');
    vm.runInNewContext(code + "('" + origin + "', 'challenge')", window);
  };
  return {window, sent, calls, run};
}

test('a close uses the service tray and waits for the main document before release', () => {
  assert.equal(source.includes('new NotifyIcon'), false);
  assert.match(source, /await ConfirmPage/);
  assert.match(source, /service.Detach/);
  assert.match(source, /service.Exit/);
});

test('only the local top-level panel can acknowledge a close', async () => {
  for (const options of [{frame:true}, {location:{origin:origin+'0'}},
      {location:{pathname:'/plugin/studio/'}}, {location:{pathname:'/login'}}]) {
    const p = page(options);
    p.run();
    await tick();
    assert.deepEqual(p.calls, []);
    assert.deepEqual(p.sent, []);
  }
});

test('save and handoff run in order, including an accepted unknown receipt', async () => {
  for (const active of [false, true]) {
    const p = page({location:{pathname:'/index.html'}});
    let saved, accepted;
    p.window.MimiDraft.save = () => new Promise(resolve => { saved = resolve; });
    p.window.MimiJobs.beforeClose = () => new Promise(resolve => { accepted = resolve; });
    p.run();
    assert.equal(accepted, undefined);
    saved({draft_id:'main', revision:2});
    await tick();
    assert.deepEqual(p.sent, []);
    accepted({accepted:true, active, status:'receipt_unknown'});
    await tick();
    assert.deepEqual(p.sent, ['close-result challenge ' + (active ? 'active' : 'idle')]);
  }
});

test('unavailable APIs, rejected saves, invalid answers and unconfirmed handoffs fail closed', async () => {
  for (const change of [
    w => { delete w.MimiDraft; }, w => { delete w.MimiJobs; },
    w => { w.MimiDraft.save = async () => { throw Error('conflict'); }; },
    w => { w.MimiDraft.save = async () => ({draft_id:'',revision:1}); },
    w => { w.MimiDraft.save = async () => ({draft_id:'main',revision:-1}); },
    w => { w.MimiJobs.beforeClose = async () => { throw Error('lost'); }; },
    w => { w.MimiJobs.beforeClose = async () => ({accepted:false,active:true}); },
    w => { w.MimiJobs.beforeClose = async () => ({accepted:true}); },
  ]) {
    const p = page();
    change(p.window);
    p.run();
    await tick();
    assert.deepEqual(p.sent, ['close-result challenge failed']);
    assert.equal(p.calls.includes('jobs'), false);
  }
});
