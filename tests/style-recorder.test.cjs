const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {webcrypto} = require('node:crypto');

const script = fs.readFileSync(path.join(__dirname,
    '../companions/ComfyUI-BridgeStudio-Style-Recorder/web/recorder.js'), 'utf8').replace(/^import .*$/gm, '');

function setup() {
    const listeners = {}, copies = [];
    const app = { graph: {_nodes: []}, registerExtension(ext) { this.ext = ext; } };
    const api = {addEventListener(name, fn) { listeners[name] = fn; }};
    const document = {createElement() {
        return {style: {}, children: [], append(...children) { this.children.push(...children); }};
    }};
    const navigator = {clipboard: {async writeText(value) { copies.push(value); }}};
    vm.runInNewContext(script, {app, api, document, navigator, crypto: webcrypto});
    app.ext.setup();
    function open() {
        const identity = {name: 'panel_id', value: ''};
        const node = {comfyClass: 'BridgeStudioStyleRecorder', id: 10, size: [100, 50], widgets: [identity],
            computeSize() { return [300, 420]; }, setSize(size) { this.size = size; },
            addDOMWidget(name, type, root, options) {
                assert.equal(options.serialize, false);
                this.root = root;
                return {};
            }};
        app.graph = {_nodes: [node]};
        app.ext.nodeCreated(node);
        const [status, m, moss, k, k2] = node.root.children;
        assert.ok(identity.hidden);
        assert.equal(identity.value, '');
        return {status, moss, k2, copyM: m.children[0], all: m.children[1], copyK: k.children[0], id: identity.serializeValue()};
    }
    function emit(event, id, output) {
        if (output) output = {bridge_panel: [app.graph._nodes[0].widgets[0].serializeValue()], ...output};
        listeners[event]({detail: {prompt_id: id, node: '10', output}});
    }
    return {open, emit, copies};
}

const ink = {tag: '<lora:ink:-0.75:0>', fixed: false};
const fixed = {tag: '<lora:fast:0.5>', fixed: true};
const dual = {bridge_style: [{v: 1, moss: [ink, fixed, ink], k2: [ink]}]};

test('commit only the matching success, including a cached rerun and single side', async () => {
    const {open, emit, copies} = setup();
    const panel = open();
    emit('execution_start', 'A');
    emit('executed', 'A', dual);
    assert.equal(panel.moss.value, '');
    emit('execution_success', 'A');
    await panel.copyM.onclick();
    await panel.all.onclick();
    await panel.copyK.onclick();
    assert.deepEqual(copies, [[ink.tag, ink.tag].join(' '), [ink.tag, fixed.tag, ink.tag].join(' '), ink.tag]);
    emit('execution_start', 'B');
    assert.ok(panel.copyK.disabled && panel.copyM.disabled && panel.all.hidden);
    emit('executed', 'A', dual);
    emit('execution_error', 'A');
    emit('executed', 'B', {bridge_style: [{v: 1, moss: [], k2: [ink]}]});
    emit('execution_success', 'A');
    assert.equal(panel.k2.value, '');
    emit('execution_success', 'B');
    assert.equal(panel.k2.value, ink.tag);
    assert.equal(panel.moss.value, '');
    assert.ok(panel.copyM.disabled);
    emit('execution_start', 'C');
    emit('executed', 'C', dual);
    emit('execution_success', 'C');
    assert.equal(panel.moss.value, copies[0]);
});

test('late events, interruption, disconnect, multiple outputs and graph switches fail closed', () => {
    const {open, emit} = setup();
    const panel = open();
    for (const event of ['execution_error', 'execution_interrupted', 'reconnecting']) {
        emit('execution_start', event);
        emit('executed', event, dual);
        emit(event, event);
        emit('execution_success', event);
        assert.equal(panel.moss.value, '');
        assert.ok(panel.copyK.disabled);
    }
    emit('execution_start', 'list');
    emit('executed', 'list', {bridge_style: [...dual.bridge_style, ...dual.bridge_style]});
    emit('execution_success', 'list');
    assert.equal(panel.k2.value, '');
    assert.match(panel.status.textContent, /多组/);
    emit('execution_start', 'swapped');
    const replacement = open();
    emit('executed', 'swapped', dual);
    emit('execution_success', 'swapped');
    assert.equal(replacement.moss.value, '');
    emit('execution_start', 'queued');
    emit('executed', 'queued', {...dual, bridge_panel: [panel.id]});
    emit('execution_success', 'queued');
    assert.equal(replacement.moss.value, '');
    assert.equal(replacement.k2.value, '');
});
