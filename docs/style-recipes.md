# 画风配方、版本与画风族

本机管理员通过 `GET /api/intake/recipes` 浏览统一库，通过同一路径的 POST 保存版本、关联和整理结果。以下示例里的 get、post 使用宿主同源认证并取出响应的 data。原始资源、外部文件状态、旧分页和目录扫描见[资源索引](resource-catalog.md)。

## 读取和定位

~~~js
const path = '/api/intake/recipes';
const params = {view: 'family', sort: 'newest', limit: 40,
  filters: JSON.stringify({loras_all: ['A'], lora_weight: {name: 'A', clip_min: 0.5}})};
const first = await get(path + '?' + new URLSearchParams(params));
const {scope, revision, items, counts, next_cursor} = first;
if (next_cursor) {
  const next = await get(path + '?' + new URLSearchParams({...params, scope, cursor: next_cursor}));
}
~~~

- view 支持 image、recipe（默认）、family。sort 支持 newest 和 oldest，时间相同按稳定 ID 排序。limit 为 1 至 200，默认 40。首次查询可省 scope。翻页沿用范围、视图、排序与筛选，next_cursor 为 null 时结束。库修订号变化后从第一页重新取，避免人工改组使分页重复或漏项。
- counts.image、counts.recipe、counts.family 在同一快照内按筛选命中的不同对象计数。独立配方单独成族。无配方图片的 recipes 为空。无例图配方的 cover 为 null。带独立预览的文字资源可以作为例图。
- 图片项含 scope、resource_id、version、preview_ready、storage、last_status、favorite 和 recipes。每个关联都带实际的配方引用、title 和 family_id。多关联时请明确选择。图像预览沿用 /api/intake/assets/preview 的 scope、resource_id 和 version。
- 配方项含 scope、recipe_id、version、family_id、title、model、artist、style_words、candidate、main、favorite、lora_count、image_count、source_count、cover、thumb_url、uses 和 last_used。可选的旧图库缩略图地址放在 thumb_url。
- 族项含 scope、family_id、favorite、recipe_count、image_count、main 和 recipe。main 是全族主配方引用，recipe 是筛选后的代表卡片，优先选命中的主配方。若只有变种满足条件，展示该变种。按族枚举候选时分页读取 family，再带相同筛选与 family_id 读取 recipe，可避免例图数影响抽取。

详情使用同一路径，传 scope、view 及下表字段，读取 data.item。跨模块只传完整的三字段资源引用或配方引用，族 ID 与内容版本独立。

| view | 追加参数 | 详情 |
| --- | --- | --- |
| image | resource_id、version | 图片卡片和所有实际配方版本 |
| recipe | recipe_id、version | 该版本的 snapshot、source，当前头 current_version，历史 versions、来源 sources、例图 images 及建议 related。每张图的 recipe_version 标明关联时的版本 |
| family | family_id | 族卡片及 recipes，含各项与主配方的差异 |

## 筛选和关系

filters 使用 JSON 对象。沿用资源索引的 q、collection、model、source、storage、status、tags_all/any/none、loras_all/any/none/exact、lora_count 和 lora_weight。LoRA 条件只匹配该配方的启用项，精确组合筛选保留重复次数。额外条件如下。

| 字段 | 含义 |
| --- | --- |
| artist | 搜索画师或画风词 |
| favorite | 当前视图收藏状态，布尔值 |
| main、candidate | 是否主配方、是否信息待确认，布尔值 |
| min_images、max_images、min_uses | 配方的例图数与使用次数下限或上限，非负整数 |
| used_since | 最近使用时间下限，UTC，格式 YYYY-MM-DD HH:MM:SS |
| family_id、recipe_id、resource_id | 限定某族、配方或资源的命中关联 |
| lora_status | 当前配方依赖的本机 LoRA 文件状态，选 complete、missing 或 unknown。status 单独筛选例图资源状态 |
| relative_to、relation | 以指定配方 ID 的当前版本为参照，选 weight、stack、combination、similar、candidate 或 derived |

传入 `{"lora_status":"missing"}` 可找出至少一个启用项确认缺失的配方，即使其他项尚待确认。complete 表示所有启用项均能唯一定位，包含显式空栈的纯词配方和全部停用的配方，配合 lora_count 为 0 可单查这两类。unknown 表示没有已知缺项，但目录不可用、栈未记录、引用无效或有同名歧义。没有关联配方的图片不参与这三种筛选。

仅使用 lora_status 时，服务按请求读取一次当前实例的本机 LoRA 目录清单。可读的空目录表示没有文件。优先匹配相对路径，文件移动后可按唯一文件名定位。文件状态只核对可定位性，配方版本另行比较。切换实例、目录或增删文件后，请从第一页重新查询。

用 `{"relative_to":"配方ID","relation":"stack"}` 查同栈不同搭配。双方当前版本须完整，非空 LoRA 栈的分组、阶段、顺序、重复项、名称、版本和开关逐项相同，底模、底模版本、画师或画风词有差异。可同时改变权重，差值见参照配方详情的 related[].diff.weights。只调权重用 weight，版本待确认用 candidate。结果排除自身及手动排除的建议。loras_exact 仍按启用名称和次数查询。

明确的底模及版本、画风词、画师、分组、阶段、成员名及版本、重复次序、开关和两路权重决定精确身份。词已拆分且确实为空时写 style_words 空串。漏填、版本未知、未拆清的整段正向提示词仅作独立候选。纯词配方用空 groups。画风相同的不同作品保留各自的版本快照、别名、作者、备注和来源。人物、场景、种子和时间随作品保存。

同栈仅权重变化自动归为一族。相同底模和画风词、保序且只增或只减一至两项、共同成员至少占较大栈一半时提示组合候选。部分共同成员或词项可产生相似推荐。related 返回 relation、score 和 diff，含 added、removed、reordered、changes 和 weights。weights 以参照版本为起点给出 position、previous_position、model_delta 和 clip_delta。推荐只参与展示和筛选。

## 从例图找相似画风

在画风库打开图片，或在配方详情选择版本，点「查找相似图片」。配方默认用该版本的第一张已索引例图。要换图，展开「例图」并点选另一张。只有旧档案封面时，先登记或关联例图。无参数图也能检索。结果里的配方按钮打开该图实际关联的版本，多版本可分别查看。缺失版本会标明并停止跳转。

「视觉建议组」列出与所选图配色、明暗和色块布局都接近的例图及其配方版本。无 LoRA 的配方同样参与。无配方图片可在「其他相似图片」里打开。分数衡量画面接近程度，同色的不同画风也可能入组。查看建议只影响展示。用「排除此相似图」双向隐藏误配，或在「整理画风库」中撤销。原有配方排除也会过滤关联建议，「相关配方与差异」仍按成员和画风词等资料比较。

首批完成后可继续一批，或连续检索到末尾并随时暂停。视觉建议组和其他相似图片各保留已检查结果中最接近的 24 张。检索在本机按需处理，优先使用独立微型预览，历史图片可用分级预览。原目录离线时仍可用已有预览或特征，已停用来源和缺少可用图像的候选计入跳过数。特征使用空间管理中的 AI 缓存预算，清理后可重算。无需加载模型。

接口使用同一个 GET，传 view=visual、scope、resource_id、version。可传 limit，单批至多 24 张且受索引批量预算限制。返回 image、revision、checked、skipped、items、next_cursor。继续时携带同一例图引用与 cursor，库有变更时重新检索。每批按 score 降序返回至少 60 分的候选，color 表示配色，layout 表示布局。综合分至少 82、配色至少 75、布局至少 70 且有可查看配方时 suggested 为真。recipes 提供确切版本、current_version、family_id、lora_count 与 missing。

## 新建、修改和关联

~~~js
const snapshot = {
  model: 'base', model_version: '1', style_words: 'ink', artist: '',
  groups: [{stage: 'moss', loras: [
    {name: 'A', version: '1', active: true, model_weight: 0.7, clip_weight: 0.5}
  ]}],
  workflow: 'demo', params: {steps: 15}
};
const saved = await post(path, {action: 'create', scope, revision, title: '示例', snapshot});
const detail = await get(path + '?' + new URLSearchParams({view: 'recipe', ...saved.recipe}));
const images = await get(path + '?' + new URLSearchParams({view: 'image', scope, limit: 1}));
const [selected] = images.items;
if (selected) {
  const image = {scope, resource_id: selected.resource_id, version: selected.version};
  await post(path, {action: 'link', scope, revision: images.revision, recipe: saved.recipe, image});
}
~~~

每次写入传 scope 和最近响应的整数 revision。配方引用为 {scope, recipe_id, version}，图片引用为 {scope, resource_id, version}。写入后使用返回的 revision。asset_conflict 时刷新并核对版本。所有对象必须属于当前范围。

| action | 其他字段与效果 |
| --- | --- |
| create | title、snapshot。另存变种可在 snapshot.derived_from 传来源配方引用。相同请求复用版本 |
| update | 当前 recipe、完整 snapshot，可带 title。返回 recipe，新版本保留历次快照及旧图指向。与其他现存配方精确重复时提示冲突 |
| link、unlink | recipe、image。指定例图使用的配方版本或解除该关联 |
| favorite | value 为布尔值，只传 recipe、image 或 family_id 中的一种 |
| main、split | recipe。将其设为所在族主配方或拆至独立族 |
| merge、exclude | recipe、target。将前者所在族并入目标族，或双向排除这两个配方间的建议 |
| exclude_visual | image、target 均传图片引用。双向排除这两张图的视觉匹配，保留配方关联和分组 |
| undo | 撤销最近一次关联、收藏、排除或人工归类操作，可连续撤销 |
| use | recipe。记录一次实际使用和 UTC 时间 |
| sync、rebuild | 重新读取旧档案、已授权的工作流预设与收藏。rebuild 同时从持久资料重建自动索引 |

## 同步与恢复

初次读取和显式同步从已启用的旧 Markdown 库及本机授权的 style.snapshots 读取快照。后者通过 style 的 resolve_style 展开继承链，读取与实例 ID 来自同一份配置。缺少可选插件时可继续查看已经保存的快照。损坏或包含本机路径的预设由提供方标为 invalid_style，跳过该条。旧 Markdown 中未分阶段的禁用项标为 unknown。旧例图可通过资源扫描的 root=library 及 library 参数登记，同一 SHA-256 的原图自动关联。

统一资源入库（含 /api/intake/assets/style）后，查询按变更序列增量消费，写入与检查点在同一事务内，异常后可继续。回收站图片从列表隐藏，恢复后重现关联。手工调整、撤销记录和不可变快照与自动成员索引分表保存。重建在事务中完成，可继续用原引用读取历史版本。
