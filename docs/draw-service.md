# 统一抽取与批次快照

## 从预览到确认

本机管理员在同源浏览器用 GET /api/extractor/v1/draw/providers 取得 data.providers。根据 kind、provider、id、version、fields 和 supports 生成选项。同名项需明确 provider。source 提供候选，strategy 从已筛选的候选中选择，engine 独立生成一套搭配。字段按 key 区分，可包含命名空间。

将以下 JSON 作为 POST /api/extractor/v1/draw/preview 请求体。draft_id 和 revision 来自当前创作草稿，draw_seed 与生图种子独立。省略 draw_seed 时服务生成并返回有效值，显式值为 0 至 9007199254740991 的整数。count 为 1 至 50，默认 1。

~~~json
{
  "draft_id":"d1", "revision":3, "draw_seed":15, "count":1,
  "sources":[{"provider":"extractor","id":"recipes","version":"1.0"}],
  "strategy":{"provider":"extractor","id":"family","version":"1.0"},
  "filters":{"lora_status":"complete"}, "scope":["style"],
  "exclude":[], "locked":[], "unique":true
}
~~~

成功时 data 返回 status 为 ok、ticket、draft_id、revision 及 result。result 包含 strategy_provider、strategy、strategy_version、draw_seed、count、items、warnings。每项记录从零开始的 position、field、provider、source_id、source_version、entry_id 和完整 text。resource 只保留 scope、resource_id、version。画风项另有 recipe 三字段版本引用、family_id 和选中的 snapshot。empty、cancelled、conflict 携带 message，保留原预览和草稿。组件缺失、版本改变、草稿冲突或票据失效时请重新选择并预览。

用户确认后 POST /api/extractor/v1/draw/apply，仅传 ticket、draft_id、revision。票据绑定本机浏览器会话、实例和草稿修订，最多保留 15 分钟。服务器复核当前权限、来源、配方与草稿版本后一次性返回原结果。页面须用预览前的 MimiDraft.snapshot() 再校验本地编辑状态，调用一次 MimiDraft.apply 并保存。切页或更换选择时丢弃迟到响应。预览与确认均不会排队。

同一绑定下，成功的新预览替换旧票据。过期、重放或迟到返回 stale_preview，草稿已保存新修订返回 draft_conflict。组件缺失、同名或版本不匹配分别返回 capability_not_found、capability_ambiguous、draw_version_conflict。已安装同名策略时，明确填写 provider，例如 {"provider":"extractor","id":"weighted","version":"1.0"}。

## 搭配、锁定和重抽

- 默认 family 在命中画风族中等概率选族再选配方。recipe 按配方等概率。weighted 使用候选权重乘以收藏系数和使用系数，收藏系数默认 3，使用系数为 1 + usage_weight × ln(1 + uses)。options.favorite_weight 和 usage_weight 可设为 0 至 1000，后者默认 1。画风来源使用[画风筛选](style-recipes.md)，同一配方的例图和别名只计一次。
- 每个来源可以独立指定 filters 和 mapping，例如 {"id":"closet","version":"1.0","mapping":{"outfit":"clothes"}}。scope 传映射后的语义字段。来源 filters 同名键覆盖公共筛选。exclude 可传 {"provider":"example","source_id":"closet","entry_id":"a"} 的数组，省略 provider 匹配所有同名来源。exclusive 传引用的分组数组，每组在一行最多选一个。候选的同名互斥标记也会生效。unique 默认开启，同一字段按提供者、来源、条目标识跨行去重。
- 局部重抽沿用原请求，增加 previous 为原 ticket，传新的 draw_seed。锁住角色只重抽衣服时设 locked 为 ["character"]，scope 为 ["clothes"]。加 position 可只改某一行。其余字段和行沿用原结果。仅当组件声明 reroll 时开放重抽。
- 整套引擎使用 engine 替代 sources 和 strategy。内置 native、pool、wardrobe、library 复用测试中心的原生搭配、提示词池、本机衣橱和提示词库，字段为 prompt，具体选择传 options，如 {"pool":"demo"}。原测试中心的编辑、草稿、预检及提交接口继续可用。

扩展来源每页最多 100 条。支持 sample 的来源按同一抽取种子分页，按字段收集候选。普通来源按游标读取，每个来源最多 64 页，超出时提示缩小范围。策略每次收到一个目标字段、至多 100 个已授权候选和来源版本引用。外部引擎局部重抽时 pinned 只含固定项的提供者、来源、版本、条目标识、字段和本次请求中的位置。插件按[独立进程协议](workers.md)校验请求和返回值。

### 长正文与外部策略

数据包单条正文最多 8192 字符，来源每页候选正文与元数据合计最多 512 KiB。宿主可以合并多页或多个来源的候选。发给外部策略的整条 JSON 消息按 UTF-8 计，单帧上限为 1 MiB，包含元数据和进程上下文。

单帧能容纳时，策略一次选出一项。超帧时，宿主按原顺序分组，由同一策略在每组中选取，再用该策略从各组选出的条目中复选。预览回包的 `data.result.warnings` 会提示「候选超过单帧上限，已由同一策略分组选取后复选，结果可能与一次选取不同。」例如按权重抽取时，复选只能比较各组入选项的权重。需要一次比较全部候选时，请先缩小筛选范围，再预览并核对提示。

一次双来源实测中，两个数据包的单条正文分别为 4096 和 8192 个字符。宿主将合并后的 100 条候选分成两组交给外部策略，再复选一次。抽取种子为 `15`，最终选中条目 `99`，确认回包保留了预览中的完整正文。

## 双来源示例 · 保留角色，只换服装

在源码包根目录用 PowerShell 和项目的 Python 环境运行。示例从[只读数据包清单](../examples/plugins/draw_pack/manifest.json)生成两个独立目录和 ZIP。脚本会新建 `draw_demo`。若已有同名目录，请先换到干净的源码副本。两个包的插件版本均为 `1.0.0`，使用 API 2、SDK 1、抽取协议 1。请求中的 `version: '1.0'` 是抽取组件版本。

### 1. 建包并核对映射

| 数据文件 | 数据列 → 来源字段 | 请求映射 → 结果字段 |
| --- | --- | --- |
| cast.csv | hero → role | role → character |
| outfits.json | robe → outfit | outfit → clothes |

清单的 `data.mapping` 用来源字段查原始列，例如 `{"entry_id":"code","role":"hero"}`。预览的 `sources[].mapping` 用来源字段指定结果字段，例如 `{"role":"character"}`。`scope` 和 `locked` 都写结果字段。

~~~powershell
@'
import json
from pathlib import Path

root = Path("draw_demo")
root.mkdir()
template = Path("examples/plugins/draw_pack/manifest.json")

def make_pack(provider, filename, key, mapping, content):
    folder = root / provider
    folder.mkdir()
    manifest = json.loads(template.read_text(encoding="utf-8"))
    manifest.update(id=provider, name=provider)
    source = manifest["draw"][0]
    source.update(title=provider, fields=[{"key": key, "type": "text"}],
                  data={"file": filename, "mapping": mapping})
    (folder / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    (folder / filename).write_text(content, encoding="utf-8")

make_pack("demo_cast", "cast.csv", "role", {"entry_id":"code", "role":"hero"},
          "code,hero\na,pilot\nb,artist\n")
make_pack("demo_clothes", "outfits.json", "outfit", {"entry_id":"sku", "outfit":"robe"},
          json.dumps([{"sku":"a", "robe":"coat"}, {"sku":"b", "robe":"vest"}]))
'@ | python -I -B -X utf8 -
if ($LASTEXITCODE) { throw 'Sample creation failed' }
foreach ($id in 'demo_cast', 'demo_clothes') {
    python -I -B -X utf8 tools/draw_author.py check "draw_demo/$id"
    if ($LASTEXITCODE) { throw "check $id" }
    python -I -B -X utf8 tools/draw_author.py preview "draw_demo/$id" --limit 2
    if ($LASTEXITCODE) { throw "preview $id" }
    python -I -B -X utf8 tools/draw_author.py pack "draw_demo/$id" "draw_demo/$id.zip"
    if ($LASTEXITCODE) { throw "pack $id" }
}
~~~

两次 `preview` 应各返回两项，字段分别为 `role`、`outfit`。两个包都保留了来源 ID `styles` 和条目 ID `a`、`b`，靠插件 ID `provider` 区分。`try` 可以试抽单来源的一页。跨来源确认需要同一个本机浏览器会话。

### 2. 预览一组搭配

在独立测试实例启用「测试中心」。用本机管理员进入「管理 → 设置 → 插件与账号 → 插件管理」，依次[安装本地插件包](plugin-management.md) `draw_demo/demo_cast.zip` 和 `draw_demo/demo_clothes.zip`。刷新工作台，打开浏览器开发者工具，在工作台顶层页面的控制台按顺序执行以下三段。保持页面和实例不变。

示例读取独立草稿 `draw-demo` 的实际修订号，首次读取为 0。页面的 `BridgeSDK.api` 返回 HTTP 回包中的 `data`。两次预览都向 `POST /api/extractor/v1/draw/preview` 发送 JSON。

~~~js
const drawPath = '/api/extractor/v1/draw/';
const components = await BridgeSDK.api(drawPath + 'providers');
console.table(components.providers.filter(p =>
  ['demo_cast', 'demo_clothes'].includes(p.provider) ||
  (p.provider === 'extractor' && p.kind === 'strategy' && p.id === 'recipe')));
const {draft_id, revision} = await BridgeSDK.api('/api/draft?draft_id=draw-demo');
const postDraw = async (action, body) => {
  const data = await BridgeSDK.api(drawPath + action, {
    method: 'POST', body: JSON.stringify(body)
  });
  if (data.status !== 'ok') throw Error(data.status + ' · ' + data.message);
  return data;
};
const request = {
  draft_id, revision, draw_seed: 15, count: 1,
  sources: [
    {provider: 'demo_cast', id: 'styles', version: '1.0', mapping: {role: 'character'}},
    {provider: 'demo_clothes', id: 'styles', version: '1.0', mapping: {outfit: 'clothes'}}
  ],
  strategy: {provider: 'extractor', id: 'recipe', version: '1.0'},
  scope: ['character', 'clothes']
};
const first = await postDraw('preview', request);
console.table(first.result.items);
~~~

检查组件表中的两个来源及内置 `recipe` 策略。策略的 `supports` 包含 `reroll`。首轮 HTTP 回包中，`data.ticket` 在下一步作为 `previous`，`data.result.items` 中同一行的两项均为 `position: 0`。

### 3. 锁定角色，排除刚才的服装

换种子仍可能抽中原服装。为保证这次换装，从首轮结果提取服装的完整三字段引用加入 `exclude`。省略提供者会同时排除角色库里的同号条目。保留两个来源、版本和数量，`position` 从 0 开始。

~~~js
const itemAt = (preview, field) => preview.result.items.find(
  item => item.position === 0 && item.field === field);
const {provider, source_id, entry_id} = itemAt(first, 'clothes');
const reroll = {
  ...request, previous: first.ticket, draw_seed: 16, position: 0,
  locked: ['character'], scope: ['clothes'],
  exclude: [{provider, source_id, entry_id}]
};
const second = await postDraw('preview', reroll);
console.table(second.result.items);
if (JSON.stringify(itemAt(first, 'character')) !== JSON.stringify(itemAt(second, 'character')) ||
    itemAt(second, 'clothes').entry_id === entry_id) throw Error('请核对锁定项和排除条件');
~~~

### 4. 确认第二次结果

按以上样例运行时，两轮回包中 `source_id` 均为 `styles`，`source_version` 均为 `1.0`。下表是 `result.items` 的实测摘录，每格显示 `entry_id` 和 `text`。

| 字段 | 提供者 | 首轮种子 15 | 重抽种子 16 |
| --- | --- | --- | --- |
| character | demo_cast | b · artist | b · artist |
| clothes | demo_clothes | a · coat | b · vest |

核对角色、服装与来源版本后再执行。第二次成功预览会替换首张票据。向 `POST /api/extractor/v1/draw/apply` 只提交第二次回包的三个字段。

~~~js
const confirmed = await postDraw('apply', {
  ticket: second.ticket, draft_id: second.draft_id, revision: second.revision
});
console.table(confirmed.result.items);
~~~

`confirmed.result` 应与 `second.result` 一致。确认消耗票据，草稿修订号保持原值。要把文本写入创作台，按上文的草稿快照流程操作。

- 遇到 `empty`、`conflict`、`cancelled` 时按消息检查筛选、可选服装数量和锁定范围。先停止后续步骤，修正后再预览。
- HTTP 错误可从 SDK 抛出的 `error.code` 读取。遇到 `forbidden` 核对本机管理员会话，遇到 `capability_ambiguous` 核对提供者，遇到 `capability_not_found` 或 `draw_version_conflict` 重新查询组件和版本。遇到 `draft_conflict` 或 `stale_preview`，刷新工作台后从第 2 步重来。

## 受控调用与重试

CLI 用 comfyctl extractor draw providers 列出组件，用 comfyctl extractor draw preview --request 后跟首轮预览的 JSON 请求体。AI 网关使用 provider 为 extractor 的 draw.providers 或 draw.preview，payload 与首轮请求相同，沿用网关每次最多 32 项的限制。网关仅返回许可字段及文本、资源和配方版本引用。CLI 与 AI 直接取得抽取结果。使用 previous 局部重抽和票据确认时，请在同一个本机浏览器会话操作。

提交 /api/batches 或 batch.accept 时，把实际 result 写入每项 draw，工作流 params 填入相应的最终文本和生图参数。也可先保存 content.draw，由同一版本、同一工作流的草稿提供。单条结果可供整批，多条按 position 匹配，明确传入的单项结果优先。沿用原 operation_id 和原请求重试，后台从账本读取实际结果与执行图。来源卸载后可查作品文本和版本，重新抽取需要可用来源和新的操作 ID。
