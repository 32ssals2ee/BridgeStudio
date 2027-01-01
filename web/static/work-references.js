// Keep attribution next to the editable draft so undo and workflow switching restore both.
(() => {
  'use strict';
  const target = () => document.getElementById('instanceSel')?.value;
  function resource(item) {
    if (!item?.scope || !item.resource_id || !item.version) return;
    const {scope, resource_id, version} = item;
    return {scope, resource_id, version};
  }
  function same(left, right) {
    return left.scope === right?.scope && left.version === right.version &&
      (left.resource_id ? left.resource_id === right.resource_id : left.recipe_id === right.recipe_id);
  }
  function clearProject(links) {
    delete links.wardrobe;
    delete links.character;
    delete links.creativePage;
  }
  function bind(links, patch, source, slot, before) {
    const params = patch.params || {}, groups = patch.loraDrafts || {};
    const prompt = params[slot];
    const append = before && typeof prompt === 'string' && prompt.startsWith(before + ', ');
    if (Object.hasOwn(params, slot) && !append) clearProject(links);
    if (patch.applied) return;
    const prior = links.applied || [];
    const next = [];
    for (const row of prior) {
      const fields = {...row.fields}, retained = {...row.groups};
      for (const key of Object.keys(params)) {
        if (key !== slot || !append) delete fields[key];
      }
      for (const [key, group] of Object.entries(groups)) {
        if (!group.append) delete retained[key];
      }
      if (row.input || Object.keys(fields).length || Object.keys(retained).length) {
        next.push({...row, fields, groups:retained});
      }
    }
    const recipe = source?.recipe;
    const image = resource(source?.image) || resource(recipe?.source);
    if (recipe || image) {
      const row = {target:target(), fields:{...params}, groups:{}};
      if (image) row.resource = image;
      if (recipe) {
        const {scope, recipe_id, version, title, snapshot} = recipe;
        row.recipe = {scope, recipe_id, version};
        row.name = title || '';
        row.words = [...new Set([snapshot?.style_words, snapshot?.artist].filter(Boolean))].join(', ');
      }
      if (append) row.fields[slot] = prompt.slice(before.length + 2);
      for (const [key, group] of Object.entries(groups)) {
        if (group.active !== false && group.stack?.length) {
          row.groups[key] = group.stack.map(({name, active, strength, clipStrength}) =>
            ({name, active:active !== false, strength, clipStrength}));
        }
      }
      next.push(row);
    }
    if (prior.length && links.materials) {
      links.materials = links.materials.filter(ref => !prior.some(row => same(ref, row.resource)) ||
        next.some(row => same(ref, row.resource)));
    }
    if (links.selected?.recipe_id && prior.some(row => same(links.selected, row.recipe)) &&
        !next.some(row => same(links.selected, row.recipe))) delete links.selected;
    if (next.length) links.applied = next;
    else delete links.applied;
  }
  function input(links, item, ref) {
    const image = resource(item);
    if (!image || !ref) return;
    const rows = (links.applied || []).filter(row => row.input !== ref);
    links.applied = [...rows, {target:target(), resource:image, input:ref}];
  }
  function style(plan) {
    return {recipe:{scope:'workflow-style', recipe_id:JSON.stringify([plan.workflow, plan.name]),
      version:plan.work_version || plan.revision, title:plan.name, snapshot:plan.params}};
  }
  window.WorkReferences = Object.freeze({bind, input, resource, style, clearProject});
})();
