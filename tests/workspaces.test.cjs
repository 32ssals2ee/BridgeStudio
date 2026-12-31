'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {directory} = require('../web/static/workspaces.js');

const html = readFileSync(join(__dirname, '..', 'web', 'static', 'index.html'), 'utf8');
const workspaces = ['工作流', '创作', '素材', '成品', '管理'];
const panels = (...ids) => ids.map(key => ({key, title:key}));
const groupKeys = group => group.list.map(item => item.key);
const keys = groups => groups.flatMap(groupKeys);
const titles = groups => groups.map(group => group.title);

test('core tabs reach all five workspaces even before plugin discovery', () => {
  const nav = html.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/)[1];
  const tabs = [...nav.matchAll(/<button\b[^>]*\bdata-tab="([^"]+)"[^>]*>/g)].map(([tag, key]) => {
    assert.ok(html.includes('id="tab-' + key + '"'), 'missing tab for ' + key);
    return {key, tab:key, button:{hidden:/\shidden\b/.test(tag)}};
  });
  assert.ok(html.includes('id="headerSettings"'));
  tabs.push({key:'set', tab:'set', title:'设置'});
  const groups = directory(tabs);
  assert.deepEqual(titles(groups), workspaces);
  const primary = ['workflow', 'gen', 'presets', 'gal', 'set'];
  assert.deepEqual(groups.map(group => group.list[0].key), primary);
  assert.deepEqual(groupKeys(groups[4]), ['set', 'stat']);
  const capabilities = [{plugin:'gen', name:'training.start'}];
  assert.deepEqual(directory(tabs, '', {capabilities, localAdmin:true}), groups);
  assert.equal(keys(groups).includes('lora'), false);
  assert.ok(keys(directory(tabs, '预设')).includes('lora'));
});

test('panel registration order cannot change primary navigation or duplicate integrated views', () => {
  const records = panels('custom_tool', 'activity', 'queue', 'style', 'model_hub', 'extractor',
    'prompts', 'tag_library', 'toolflow', 'gal', 'intake', 'annotations', 'lora_hub', 'set', 'workflow');
  const groups = directory(records);
  assert.deepEqual(titles(groups), workspaces);
  assert.deepEqual(groupKeys(groups[0]), ['workflow', 'toolflow', 'queue']);
  assert.deepEqual(groupKeys(groups[1]), ['extractor']);
  assert.deepEqual(groupKeys(groups[2]).sort(), ['intake', 'lora_hub', 'prompts', 'tag_library']);
  assert.deepEqual(groupKeys(groups[3]), ['gal', 'activity']);
  assert.deepEqual(groupKeys(groups[4]).sort(), ['custom_tool', 'model_hub', 'set']);
  assert.deepEqual(keys(directory(records, '  CUSTOM_TOol  ')), ['custom_tool']);
  assert.deepEqual(keys(directory(records, '日历')), ['activity']);
  assert.deepEqual(directory(records, 'unknown tool'), []);
  const remaining = records.filter(item => !['intake', 'prompts', 'custom_tool'].includes(item.key));
  assert.ok(keys(directory(remaining)).includes('style'));
  assert.deepEqual(directory(remaining, 'custom_tool'), []);
});

test('training requires a registered panel owned by a local training provider and follows refreshes', () => {
  const records = panels('forge', 'forge.dataset', 'forge_extra', 'training');
  const capabilities = [
    {plugin:'forge', name:'training.start'},
    {plugin:'forge', name:'training.progress'},
    {plugin:'forge_extra', name:'training_notes.list'},
    {plugin:'absent', name:'training.start'}
  ];
  const local = {capabilities, localAdmin:true};
  for (const snapshot of [{capabilities}, {capabilities, localAdmin:false},
    {capabilities, localAdmin:'false'}, {localAdmin:true}]) {
    const ordinary = directory(records, '', snapshot);
    assert.deepEqual(titles(ordinary), ['管理']);
    assert.deepEqual(keys(ordinary).sort(), records.map(item => item.key).sort());
  }
  const groups = directory(records, '', local);
  assert.deepEqual(titles(groups), ['管理', '炼制']);
  assert.deepEqual(groupKeys(groups[0]).sort(), ['forge_extra', 'training']);
  assert.deepEqual(groupKeys(groups[1]).sort(), ['forge', 'forge.dataset']);
  assert.deepEqual(keys(directory(records, '炼制', local)).sort(), ['forge', 'forge.dataset']);
  assert.deepEqual(directory(records.slice(2), '炼制', local), []);
  assert.deepEqual(directory(records, '炼制', {localAdmin:true, capabilities:[]}), []);
});
