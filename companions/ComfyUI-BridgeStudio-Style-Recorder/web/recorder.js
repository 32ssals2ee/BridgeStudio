import { app } from '../../scripts/app.js';
import { api } from '../../scripts/api.js';

const kind = 'BridgeStudioStyleRecorder';
const panels = new WeakMap();
let running = null;

function update(node, status, recipe) {
    const panel = panels.get(node);
    if (!panel) return;
    panel.revision = (panel.revision || 0) + 1;
    panel.status.textContent = status;
    for (const side of ['moss', 'k2']) {
        const {field, copy, all} = panel[side];
        const rows = recipe?.[side] || [];
        const style = rows.filter(row => !row.fixed).map(row => row.tag).join(' ');
        const full = rows.map(row => row.tag).join(' ');
        field.onblur = null;
        field.value = style;
        copy.disabled = !style;
        copy.onclick = () => write(style, field, panel);
        all.hidden = style === full;
        all.onclick = () => write(full, field, panel);
    }
}

async function write(text, field, panel) {
    if (!text) return;
    const revision = panel.revision;
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        if (revision !== panel.revision) return;
        const old = field.value;
        field.value = text;
        field.select();
        if (!document.execCommand?.('copy')) {
            field.onblur = () => { field.value = old; field.onblur = null; };
            panel.status.textContent = '请按 Ctrl+C 手动复制';
            return;
        }
        field.value = old;
    }
    if (revision === panel.revision) panel.status.textContent = '已复制';
}

function eachRecorder(fn) {
    for (const node of (app.rootGraph ?? app.graph)?._nodes || []) {
        if (panels.has(node)) fn(node);
    }
}

function clear(status) {
    running = null;
    eachRecorder(node => update(node, status));
}

app.registerExtension({
    name: 'BridgeStudio.StyleRecorder',
    setup() {
        api.addEventListener('promptQueueing', () => {
            if (!running) clear('等待提交…');
        });
        api.addEventListener('execution_start', ({detail}) => {
            clear('等待本次出图…');
            running = {id: detail.prompt_id, nodes: new Map(), outputs: new Map()};
            eachRecorder(node => running.nodes.set(String(node.id), node));
        });
        api.addEventListener('executed', ({detail}) => {
            if (!running || running.id !== detail.prompt_id || !detail.output?.bridge_style) return;
            const node = running.nodes.get(String(detail.node));
            if (!node) return;
            const id = panels.get(node).id;
            if (id && detail.output.bridge_panel?.[0] !== id) return;
            running.outputs.set(node, detail.output);
        });
        api.addEventListener('execution_success', ({detail}) => {
            if (!running || running.id !== detail.prompt_id) return;
            eachRecorder(node => {
                if (running.nodes.get(String(node.id)) !== node) return;
                const output = running.outputs.get(node);
                const rows = output?.bridge_style;
                if (rows?.length === 1 && !output.bridge_warning?.length) {
                    const status = output.bridge_notice?.[0] || '已完成 · ' + running.id.slice(0, 8);
                    update(node, status, rows[0]);
                } else {
                    update(node, output?.bridge_warning?.[0] || (rows?.length ? '多组输出，请逐图查看 PNG' : '本次未执行'));
                }
            });
            running = null;
        });
        for (const event of ['execution_error', 'execution_interrupted']) {
            api.addEventListener(event, ({detail}) => {
                if (running && running.id === detail.prompt_id) clear('任务失败或中断');
            });
        }
        api.addEventListener('reconnecting', () => clear('连接中断'));
    },
    nodeCreated(node) {
        if (node.comfyClass !== kind) return;
        const root = document.createElement('div');
        root.style.cssText = 'display:grid;gap:5px;padding:6px;box-sizing:border-box;overflow:auto;color:var(--input-text);font:13px sans-serif';
        const panel = {status: document.createElement('span')};
        // A queued workflow can start after another graph reused the same numeric node ID.
        // serializeValue is API-only. The saved workflow widget stays empty.
        const identity = node.widgets?.find(widget => widget.name === 'panel_id');
        if (identity) {
            const bytes = crypto.getRandomValues(new Uint8Array(16));
            panel.id = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
            identity.hidden = true;
            identity.serializeValue = () => panel.id;
        }
        root.append(panel.status);
        for (const side of ['moss', 'k2']) {
            const row = document.createElement('div');
            const field = document.createElement('textarea');
            const copy = document.createElement('button');
            const all = document.createElement('button');
            row.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
            copy.type = all.type = 'button';
            field.readOnly = true;
            field.placeholder = side.toUpperCase() + ' · 空';
            field.style.cssText = 'box-sizing:border-box;width:100%;height:50px;resize:none;color:inherit;background:var(--comfy-input-bg)';
            copy.textContent = '复制 ' + side.toUpperCase() + ' 画风';
            all.textContent = '含固定加速';
            row.append(copy, all);
            root.append(row, field);
            panel[side] = {field, copy, all};
        }
        panels.set(node, panel);
        update(node, '等待出图');
        node.addDOMWidget('recipe', 'bridge_style', root, {serialize: false, getMinHeight: () => 225});
        node.setSize([Math.max(335, node.size[0]), node.computeSize()[1]]);
    },
});
