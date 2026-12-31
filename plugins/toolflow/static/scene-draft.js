// The workflow configuration revision and the editable draft revision are independent.
(() => {
  'use strict';
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  function connect({state, sdk, call, value, notify, render, updateBusy, accepted}) {
    let saved, writing, operation, timer;
    const identity = () => ({workflow:state.id, target:state.current.target,
      version:state.current.version, revision:state.current.revision});
    const branch = () => state.current.kind === 'mimi' ? value('mode') :
      state.current.variant ? value(state.current.variant) : null;
    const snapshot = () => ({...identity(), edits:state.draft, draft_styles:state.draftStyles,
      info:state.draftInfo, picked:state.picked, preview:state.preview, uploads:state.current.uploads,
      scene:state.current.scene, undo:state.current.sceneUndo, pending:state.scenePending, last:state.sceneJob});
    const stamp = () => JSON.stringify([identity(),branch(),state.draft,state.draftStyles,state.preview]);
    function freeze() {
      const current = state.current, revision = saved.revision, initial = stamp();
      return () => {
        if (current !== state.current || revision !== saved.revision || initial !== stamp()) {
          throw Error('工作流、分支或草稿已变化，请重新发送');
        }
      };
    }
    async function read(id) {
      const doc = await sdk.api('/api/draft?draft_id=' + encodeURIComponent(id));
      if (doc?.draft_id !== id || doc.format_version !== 1 || !Number.isSafeInteger(doc.revision) ||
          doc.revision < 0 || !doc.content || typeof doc.content !== 'object') throw Error('工作流草稿格式无效');
      return doc;
    }
    function restore(doc) {
      saved = doc;
      const content = doc.content;
      state.scenePending = content.pending || null;
      state.sceneJob = content.last || null;
      if (!doc.revision) return;
      if (!Object.entries(identity()).every(([key,val]) => content[key] === val)) {
        notify('工作流配置已更新，请核对后重新填入',true);
        return;
      }
      state.current.scene = content.scene;
      state.current.sceneUndo = content.undo;
      const thumbnails = new Map();
      for (const row of content.scene?.files || []) {
        const {scope,resource_id,version} = row.resource;
        thumbnails.set(row.ref,'/api/intake/assets/preview?' + new URLSearchParams({scope,resource_id,version}));
      }
      return {...content,styles:content.draft_styles,thumbnails};
    }
    async function write(changes = {}) {
      const content = JSON.parse(JSON.stringify({...saved.content,...snapshot(),...changes}));
      if (same(content,saved.content)) return saved;
      const document = {...saved, content};
      let result;
      try {
        result = await call('scene_save',{target:content.target, document});
      } catch (error) {
        if (error.status && error.status < 500 && !['internal_error','draft_conflict'].includes(error.code)) throw error;
        // A disconnected POST may have committed. Never advance past a different writer.
        result = await read(document.draft_id);
        if (result.revision !== document.revision + 1 || !same(result.content,content)) throw error;
      }
      if (result?.draft_id !== document.draft_id || result.revision !== document.revision + 1) {
        throw Error('保存回执不匹配，请重载核对');
      }
      saved = result;
      if (content.scene) {
        try { window.localStorage?.setItem('toolflow.lastScene',state.id); }
        catch { notify('草稿已保存，重开时请手动选择工作流'); }
      }
      return result;
    }
    async function save() {
      clearTimeout(timer);
      if (writing) await writing;
      if (!state.current || !saved || state.scenePending) return;
      if ((!saved.revision || saved.content.revision !== state.current.revision) &&
          !Object.keys(state.draft).length && !state.preview && !state.current.scene) return;
      const before = stamp();
      writing = write().finally(() => { writing = null; });
      await writing;
      if (stamp() !== before) throw Error('保存期间有新编辑，请再次保存');
    }
    function changed() {
      clearTimeout(timer);
      if (!state.busy && !state.loading && !state.scenePending) {
        timer = setTimeout(() => save().catch(error => notify(error.message,true)),800);
      }
    }
    async function exclusive(fn) {
      if (operation || state.busy || state.loading || !state.current) throw Error('工作流正忙，请稍后重试');
      clearTimeout(timer);
      state.busy = true;
      updateBusy();
      operation = Promise.resolve().then(async () => {
        await writing;
        return fn();
      });
      try { return await operation; }
      finally { operation = null; state.busy = false; updateBusy(); }
    }
    function check(batch, id) {
      if (batch?.operation_id !== id || batch.target !== state.current.target || !batch.batch_id ||
          batch.items?.length !== 1 || batch.items[0].workflow !== state.id || !batch.items[0].job_id) {
        throw Error('构图接管回执不匹配');
      }
      return batch;
    }
    async function submit(recover, retry = false) {
      const id = state.scenePending;
      const lookup = async () => check(await sdk.api('/api/batches?operation_id=' + encodeURIComponent(id)),id);
      let result;
      if (recover) {
        try { result = await lookup(); }
        catch (error) {
          if (!retry || error.code !== 'batch_not_found') throw error;
        }
      }
      if (!result) {
        try {
          result = check(await call('scene_submit',{target:state.current.target, operation_id:id,
            draft_id:saved.draft_id, draft_revision:saved.revision}),id);
        } catch (error) {
          if (error.status >= 400 && error.status < 500 && error.code &&
              !['internal_error','batch_busy','ledger_error','operation_conflict'].includes(error.code)) {
            await write({pending:null});
            state.scenePending = null;
            throw error;
          }
          try { result = await lookup(); }
          catch (missing) { throw Error('接管待核对 · ' + id + ' · ' + missing.message); }
        }
      }
      const last = {operation_id:id,batch_id:result.batch_id};
      await write({pending:null,last});
      state.scenePending = null;
      state.sceneJob = last;
      accepted(last);
      return result;
    }
    async function apply({edits,scene,submitNow,live}) {
      const previous = Object.entries(edits).map(([key,next]) => ({key,next,
        before:value(key),edited:Object.hasOwn(state.draft,key)}));
      const undo = {branch:branch(),previous,scene:state.current.scene || null};
      const next = {...state.draft,...edits};
      const uploads = [...new Set([...scene.files.map(row=>row.ref),...(state.current.uploads || [])])];
      const pending = submitNow ? crypto.randomUUID() : null;
      live();
      const before = stamp();
      await write({edits:next,scene,undo,uploads,pending});
      // The POST may have crossed a cancellation. No batch has been requested yet.
      try {
        live(false);
        if (stamp() !== before) throw Error('保存期间草稿已变化，已保留当前编辑，请重载核对');
      } catch (error) {
        await write({pending:null});
        throw error;
      }
      state.scenePending = pending;
      Object.assign(state.draft,edits);
      Object.assign(state.current,{scene,sceneUndo:undo,uploads});
      state.current.thumbnails ??= new Map();
      for (const {ref,resource} of scene.files) {
        state.current.thumbnails.set(ref,'/api/intake/assets/preview?' + new URLSearchParams(resource));
      }
      render();
      if (pending) return submit(false);
    }
    function undo() {
      return exclusive(async () => {
        const record = state.current.sceneUndo;
        if (!record || state.scenePending || record.branch !== branch() ||
            record.previous.some(row => !same(value(row.key),row.next))) {
          throw Error('分支或构图字段已变化，无法整组撤回');
        }
        const edits = {...state.draft};
        for (const row of record.previous) {
          if (row.edited) edits[row.key] = row.before;
          else delete edits[row.key];
        }
        const before = stamp();
        await write({edits,scene:record.scene,undo:null});
        if (stamp() !== before) throw Error('撤回期间出现新编辑，请重新核对');
        state.draft = Object.assign(Object.create(null),edits);
        state.current.scene = record.scene;
        state.current.sceneUndo = null;
        render();
        notify('已撤回构图填入');
      });
    }
    function generate() {
      return exclusive(async () => {
        if (state.scenePending) return submit(true,true);
        if (state.current.scene.branch !== branch()) throw Error('已切换分支，请重新发送构图或恢复参数');
        const pending = crypto.randomUUID();
        await write({pending});
        state.scenePending = pending;
        return submit(false);
      });
    }
    async function beforeClose() {
      await state.pending;
      await operation;
      if (state.busy || state.loading) throw Error('控制台仍在工作');
      if (state.scenePending) await exclusive(() => submit(true));
      await save();
    }
    return {read,restore,save,changed,freeze,branch,exclusive,apply,undo,generate,beforeClose,
      recover:() => exclusive(() => submit(true))};
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = {connect};
  else window.ToolflowSceneDraft = {connect};
})();
