const byId = id => document.getElementById(id);
export const instance = () => byId('instanceSel')?.value || '';

function activeDocument(plugin) {
  const frame = byId('panelFrame'), path = '/plugin/' + plugin + '/';
  if (window.agentBridgePanels.current() === plugin && frame && !frame.hidden && !byId('panelHost')?.hidden &&
      frame.dataset.panelUrl === path && frame.contentDocument?.URL === location.origin + path) {
    return frame.contentDocument;
  }
}

function library(route, facts) {
  const doc = activeDocument('intake');
  if (!doc) return;
  if (route === 'prompts') {
    facts.提示词 = doc.querySelector('#prompt-reader[open] #prompt-detail pre')?.textContent.slice(0,4000);
    return;
  }
  const detail = doc.getElementById('recipe-detail');
  const heading = detail?.querySelector('h2[data-style-words]');
  if (heading?.getClientRects().length && !detail.inert) {
    facts.画风 = heading.textContent.slice(0,160);
    facts.版本 = detail.querySelector('select[aria-label="配方版本"]')?.value;
    facts.画风词 = heading.dataset.styleWords;
  }
  const opened = Array.from(doc.querySelectorAll('details.style-card[open] .style-title'))
    .filter(node => node.getClientRects().length).slice(0,6);
  if (opened.length) facts.展开的档案 = opened.map(node => node.textContent.slice(0,160));
}

export function reference(page) {
  const facts = {页面:page.label};
  let refs = [];
  switch (page.route) {
    case 'gal':
      refs = window.MediaShelf?.assistantSelection?.() || [];
      facts.选图 = refs.map(item => ({名称:item.name,版本:item.version,正向词:item.positive}));
      break;
    case 'gen':
      if (state.detail && !state.loading) {
        facts.工作流 = byId('flowTitle')?.textContent;
        facts.正向词 = byId('positive')?.value.slice(0,4000);
        facts.画风词 = fieldFor('style_words')?.value?.slice(0,1600);
      }
      break;
    case 'intake': case 'prompts':
      library(page.route, facts);
      break;
    case 'characters': {
      const doc = activeDocument('creative_studio');
      facts.角色 = doc?.querySelector('dialog[open] .actorPortrait')?.title?.replace(/^查看图片 · /,'');
      break;
    }
    case 'creative_studio': {
      const doc = activeDocument('creative_studio');
      facts.当前页 = doc?.querySelector('#pages .active')?.textContent?.slice(0,160);
      break;
    }
    case 'toolflow':
      facts.工作流 = activeDocument('toolflow')?.getElementById('ac-select')?.selectedOptions[0]?.textContent;
      break;
  }
  return {facts, refs, instance:instance()};
}

export async function resolveReference(source) {
  if (source.instance !== instance()) throw Error('参考所属实例已变化，请解除锁定后重新选择');
  const facts = {...source.facts};
  if (source.refs.length) {
    const details = await window.MediaShelf.assistantDetails(source.refs);
    if (source.resolved && JSON.stringify(details) !== JSON.stringify(source.facts.选图)) {
      throw Error('参考图提示词已变化，请重新核对');
    }
    facts.选图 = details;
  }
  if (source.instance !== instance()) throw Error('实例已切换，请重新核对');
  return {...source, facts, resolved:true};
}

export function suggestion(route, facts, task) {
  switch (route) {
    case 'gal':
      if (facts.选图?.length > 1) return '比较所选图片的提示词，提炼共同的构图和光影';
      return facts.选图?.length ? '根据所选图的提示词，给出一个查找相似构图的图库关键词' : '帮我把想找的画面概括成一个图库搜索词';
    case 'gen':
      if (!facts.工作流) return '根据我的创作目标，建议如何选择工作流';
      if (task.error) return '上次任务出现异常，下一步先核对哪些生成参数？';
      if (task.active) return '当前正在生成，建议下一轮只调整一个变量做对比';
      return facts.正向词 ? '保留主体，优化光影和构图，只输出正向提示词' : '为这个工作流构思一组正向提示词';
    case 'queue': case 'stat':
      if (task.error) return '任务异常时，如何核对回执并避免重复提交？';
      return task.active ? '如何检查当前任务进度和资源占用？' : '帮我列出下一批出图前的检查项';
    case 'characters': return facts.角色 ? '为这个角色设计三个表情与动作' : '帮我设计一个角色的固定特征和可变特征';
    case 'intake': return facts.画风 || facts.展开的档案 ? '为选中的画风推荐场景和光照，输出提示词' : '怎样挑选与当前底模匹配的画风？';
    case 'prompts': return facts.提示词 ? '精简这条提示词，保留人物特征和构图' : '帮我把画面描述整理为可复用的提示词';
    case 'toolflow': return '列出这个工作流出图前需要核对的参数';
    default: return '结合当前页面和参考，建议下一步创作操作';
  }
}

export function draftTarget() {
  const slot = state.detail?.prompt_slot, draft = window.MimiDraft;
  if (!slot || !draft || !instance() || !state.wf || state.detail.id !== state.wf || state.sending || state.loading) return null;
  const preview = draft.snapshot();
  if (preview.content.workflow !== state.wf) throw Error('创作草稿与当前工作流不匹配');
  return {draft, preview, slot, instance:instance(), workflow:state.wf, variant:currentVariant(state.detail)};
}

export async function applyReply(target, text, facts, active) {
  const {draft, preview, slot, workflow, variant} = target;
  function check() {
    if (!active() || !window.agentBridgePanels.localAdmin() || draft !== window.MimiDraft ||
        instance() !== target.instance || state.wf !== workflow || !state.detail ||
        slot !== state.detail.prompt_slot || variant !== currentVariant(state.detail)) {
      throw Error('页面、实例或工作流已切换，请重新核对');
    }
    draft.checkPreview(preview);
  }
  check();
  const label = [target.instance, workflow, preview.draft_id, '修订 ' + preview.revision].join(' · ');
  const source = [facts.页面, facts.画风, facts.版本, facts.角色, facts.工作流,
    ...(facts.选图 || []).map(item => item.名称 + ' · ' + item.版本)].filter(Boolean).join(' · ');
  if (!confirm('替换创作台正向词？\n发送时参考 · ' + source + '\n目标 · ' + label +
      '\n原文\n' + (preview.content.params[slot] || '（空）') + '\n新内容\n' + text)) return false;
  check();
  // Reuse the draft's server revision check for concurrent edits in another window.
  const live = await window.BridgeSDK.api('/api/instances');
  if (live.active !== target.instance) throw Error('后台实例已变化，请刷新后核对草稿');
  check();
  await draft.verifyPreview(preview);
  check();
  draft.apply({params:mappedPrompts({positive:text,positiveSlot:slot})},preview);
  return true;
}
