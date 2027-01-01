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
  assert.deepEqual(directory(tabs, '', {localAdmin:true}), groups);
  assert.equal(keys(groups).includes('lora'), false);
  assert.ok(keys(directory(tabs, '预设')).includes('lora'));
});

test('panel registration order cannot change primary navigation or duplicate integrated views', () => {
  const records = panels('custom_tool', 'activity', 'queue', 'style', 'model_hub', 'extractor',
    'prompts', 'tag_library', 'toolflow', 'gal', 'intake', 'annotations', 'lora_hub', 'set', 'workflow');
  const groups = directory(records);
  assert.deepEqual(titles(groups), [...workspaces, '插件']);
  assert.deepEqual(groupKeys(groups[0]), ['workflow', 'toolflow', 'queue']);
  assert.deepEqual(groupKeys(groups[1]), ['extractor']);
  assert.deepEqual(groupKeys(groups[2]).sort(), ['intake', 'lora_hub', 'prompts', 'tag_library']);
  assert.deepEqual(groupKeys(groups[3]), ['gal', 'activity']);
  assert.deepEqual(groupKeys(groups[4]).sort(), ['model_hub', 'set']);
  assert.deepEqual(groupKeys(groups[5]), ['custom_tool']);
  assert.deepEqual(keys(directory(records, '  CUSTOM_TOol  ')), ['custom_tool']);
  assert.deepEqual(keys(directory(records, '日历')), ['activity']);
  assert.deepEqual(directory(records, 'unknown tool'), []);
  const remaining = records.filter(item => !['intake', 'prompts', 'custom_tool'].includes(item.key));
  assert.ok(keys(directory(remaining)).includes('style'));
  assert.deepEqual(directory(remaining, 'custom_tool'), []);
});

test('generic plugin metadata controls directory visibility, authorization, search and sorting', () => {
  const records = [
    {key:'forge', title:'Forge Workshop', optional:true, official:false, keywords:'铸造 样本 配方'},
    {key:'forge_official', title:'Official Forge', optional:true, official:true, keywords:'稳定 发行'},
    {key:'forge_generic', title:'Generic Forge', optional:true, keywords:'通用 扩展'},
    {key:'forge.canvas', title:'Forge Canvas', button:{hidden:true}, keywords:'不应出现'},
    {key:'forge_hidden', title:'Hidden Workspace', hidden:true, keywords:'铸造'},
    {key:'forge_extra', title:'Forge Diagnostics', keywords:'测量 对照'},
    {key:'forge.admin', title:'Forge Admin', keywords:'内部 诊断', local_admin_only:true},
    {key:'characters', title:'角色库'},
    {key:'$plugins', title:'插件管理'},
  ];
  const ordinary = directory(records);
  const restricted = directory(records, '', {localAdmin:false});
  const multi = directory(records, '', {localAdmin:true});
  for (const groups of [ordinary, restricted]) {
    assert.deepEqual(titles(groups), ['插件']);
    assert.deepEqual(groupKeys(groups[0]), ['forge', 'forge_official', 'forge_generic', 'forge_extra']);
    assert.deepEqual(keys(directory(records, '第三方可选')), ['forge']);
    assert.deepEqual(keys(directory(records, '官方可选')), ['forge_official']);
    assert.deepEqual(keys(directory(records, '稳定')), ['forge_official']);
    assert.deepEqual(keys(directory(records, '通用')), ['forge_generic']);
    assert.deepEqual(keys(directory(records.filter(item => item.key === 'forge_generic'), '可选插件')), ['forge_generic']);
    assert.deepEqual(keys(directory(records, '铸造')), ['forge']);
    assert.deepEqual(keys(directory(records, '对照')), ['forge_extra']);
    assert.deepEqual(directory(records, '内部'), []);
    assert.deepEqual(directory(records, '不应出现'), []);
  }
  assert.deepEqual(titles(multi), ['素材', '插件']);
  assert.deepEqual(groupKeys(multi[1]), ['$plugins', 'forge', 'forge_official', 'forge_generic', 'forge_extra', 'forge.admin']);
  assert.deepEqual(keys(directory(records, '第三方可选', {localAdmin:true})), ['forge']);
  assert.deepEqual(keys(directory(records, '官方可选', {localAdmin:true})), ['forge_official']);
  assert.deepEqual(keys(directory(records, '诊断', {localAdmin:true})), ['forge.admin']);

  const refreshed = records
    .filter(item => item.key !== 'forge_extra')
    .map(item => item.key === 'forge' ? {...item, title:'Renamed Workshop', keywords:'更新 元数据'} : item);
  assert.deepEqual(directory(refreshed, '对照', {localAdmin:true}), []);
  assert.deepEqual(keys(directory(refreshed, '更新', {localAdmin:true})), ['forge']);
  assert.deepEqual(groupKeys(directory(refreshed, '', {localAdmin:true})[1]),
    ['$plugins', 'forge', 'forge_official', 'forge_generic', 'forge.admin']);
});

test('integrated admin-only entries follow authorization and unavailable panels stay hidden', () => {
  const records = [
    {key:'characters', title:'角色库'},
    {key:'$plugins', title:'插件管理'},
    {key:'neutral', title:'Neutral Workspace', local_admin_only:false},
  ];
  assert.deepEqual(keys(directory(records, '', {localAdmin:'true'})), ['neutral']);
  const admin = directory(records, '', {localAdmin:true});
  assert.deepEqual(titles(admin), ['素材', '插件']);
  assert.deepEqual(keys(admin), ['characters', '$plugins', 'neutral']);
  assert.deepEqual(directory(records.map(item => item.key === 'neutral' ? {...item, hidden:true} : item),
    '', {localAdmin:true}).flatMap(groupKeys), ['characters', '$plugins']);
});

test('loaded plugin panels mirror into the plugin group with owner ids and headless services stay non-interactive', () => {
  const tabs = ['workflow','gen','presets','gal','activity','stat','queue','set'].map(key => ({key, title:key}));
  const apps = ['toolflow','creative_studio','intake','style','previz','gallery','annotations','webui','node_manager']
    .map(key => ({key, plugin_id:key, title:key}));
  const records = [
    ...tabs,
    {key:'$plugins', title:'插件管理'},
    {key:'characters', title:'角色库'},
    {key:'prompts', title:'提示词库'},
    ...apps,
    {key:'$service.status', plugin_id:'status', title:'状态服务', service:true},
  ];
  const groups = directory(records, '', {localAdmin:true});
  assert.deepEqual(titles(groups), [...workspaces, '插件']);
  const plugin = groups.find(group => group.title === '插件');
  assert.equal(plugin.list[0].key, '$plugins');
  for (const item of apps) {
    assert.ok(plugin.list.some(row => row.key === item.key && row.plugin_id === item.key), item.key);
  }
  assert.equal(plugin.list.at(-1).service, true);
  assert.equal(plugin.list.at(-1).plugin_id, 'status');
  assert.equal(keys(groups.filter(group => group.title === '素材')).includes('style'), false);
  assert.equal(keys(groups.filter(group => group.title === '成品')).includes('annotations'), false);
  assert.equal(groups.find(group => group.title === '工作流').list.find(row => row.key === 'webui').plugin_id, 'webui');

  const search = directory(records, '插件', {localAdmin:true}).find(group => group.title === '插件');
  assert.deepEqual(search.list.map(row => row.key),
    ['$plugins', 'toolflow', 'creative_studio', 'intake', 'style', 'previz', 'gallery',
      'annotations', 'webui', 'node_manager', '$service.status']);
});

test('plugin mirrors keep original workspace routes and search falls back to their inline purpose', () => {
  const records = [
    ...['gen','presets','gal'].map(key => ({key, title:key})),
    ...['creative_studio','intake','style','previz','gallery','annotations']
      .map(key => ({key, plugin_id:key, title:key})),
  ];
  const all = directory(records, '', {localAdmin:true});
  assert.equal(groupKeys(all.find(group => group.title === '创作')).includes('previz'), false);
  assert.equal(groupKeys(all.find(group => group.title === '素材')).includes('style'), false);
  assert.equal(groupKeys(all.find(group => group.title === '成品')).includes('annotations'), false);
  const mirror = all.find(group => group.title === '插件');
  assert.deepEqual(mirror.list.map(row => row.key),
    ['creative_studio','intake','style','previz','gallery','annotations']);

  const composition = directory(records, '构图', {localAdmin:true});
  assert.deepEqual(titles(composition), ['创作']);
  assert.deepEqual(groupKeys(composition[0]), ['previz']);
  const parameter = directory(records, '参数', {localAdmin:true});
  assert.deepEqual(groupKeys(parameter.find(group => group.title === '素材')), ['intake']);
  assert.deepEqual(groupKeys(parameter.find(group => group.title === '插件')), ['style']);
  const favorite = directory(records, '收藏', {localAdmin:true});
  assert.deepEqual(groupKeys(favorite.find(group => group.title === '插件')), ['annotations']);
});
