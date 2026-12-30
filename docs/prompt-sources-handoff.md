# 维护提示词来源、批次与创作中心联动

入口在「测试中心 → 随机搭配」和「创作中心 → 资料库 → 素材」。用户操作见[插件与测试中心](features.md)。实现沿革见 [PR #14](https://github.com/LeafOwO/BridgeStudio/pull/14)。继续维护时以当前分支、实际 API 和合成测试为准，沿用 `extractor` 的 ID、索引、收藏、配置和历史。

## 选择入口与来源

- 进入「测试中心 → 随机搭配」，选择「原生搭配」，点「抽一条」。创作中心随机搭配也使用同一份单抽来源描述。`.\bin\comfyctl.cmd prompt sources` 和 `POST /api/prompt/v1/sources`（空对象）只读取描述，不访问衣橱。响应保留 `pools` 并增加 `sources[]`，每项含 `id/label/hint/status/capabilities`。只有显式传 `{"check":"wardrobe"}` 才检查 health、contract 和 roll-options；普通目录、缩略图和抽取仍按需访问。目录 `directory_id` 关联本机实例、地址和版本；新面板随选择发送，旧调用可省略。
- `prompt_native.py` 独立示例词库，9 字段、4 组、按字段种子和出现概率生成英文正向文本，支持基础室内/天气冲突处理。`SOURCES` 负责处理函数与允许字段，`_DESCRIPTORS` 声明展示和能力，索引仍走原接口。尚非运行时第三方插件注册。

- [服务](../py/agentbridge/services/prompt_sources.py) 中的 SOURCES 将来源 ID 映射到抽取函数和允许的附加参数。pool 复用 prompt.random_scene。wardrobe 经 ComfyClient 访问当前实例，只允许回环地址，关闭代理与重定向，抽词 `/roll` 单次响应上限 8 MiB。按上游 [V6 接口](https://github.com/lingdongbudong/Comfyui-Anima-Wardrobe-V6/blob/5b9ada45489056d6d0c971c9ec4228e38b9e17f2/__init__.py) 先查 health，再调用 roll。仅请求 sfw，关闭自动选角和场景，实际分级必须是整数 0。仍须人工审阅。
- [Web 路由](../plugins/prompt/plugin.py) 仅本机管理员同源访问，成功响应 no-store。不对 Agent 网关开放。POST /api/prompt/v1/sources 返回 pools 列表，POST /api/prompt/v1/preview 接收下方任一对象。CLI 与 Web 共用 preview，返回 source、seed、text、summary，衣橱另有 version 和 real_level。
- [界面](../plugins/creative_studio/static/library.js) 的 promptPreview 负责来源选择和迟到响应检查。保留原有 prompt random、prompt gen、batch gen 入口和基础工作流。后两者仍需另装旧引擎，不会自动改用本次适配器。

旧的统一索引使用原 `mix/preview` 和 `mix/submit`。生成来源 `native`、`pool`、`wardrobe`、`library` 和 `editor` 走 `draw-preview` 与 `draw-submit`。预览凭据按索引和生成接口分开校验。只有显式选择 `editor` 可提供正反向正文，其他来源仍在服务端抽取。未启用 `prompt` 时检查已启用的统一索引能否独立工作。

## 提示词库与后续合并

- 「素材 → 提示词库」与「测试中心 → 随机搭配 → 提示词库」共用本机检索。创作中心「资料库 → 素材 → 随机搭配」支持仅抽收藏。「管理词库与配方」按钮直达字段、角色、服装、规则和配方编辑器。
- 其他本机管理员插件可向 `intake` 调用 `prompt.library.search` 和 `prompt.library.random`。传 `q`、`favorite`、`lib`，检索另支持 `offset`、`limit`。返回 `items` 中的 `p` 和 `n` 分别是正、反向正文，旧 JSON 的名称已转为 `label`。仅在用户明确要求排队时用 `prompt.library.rerun` 传 `workflow`、`p`、`n` 和 `confirm: true`。其他参数沿用工作流默认值。
- 合并随机搭配改动时，先核对 `prompt_sources.py` 来源描述和能力，再同步 `bindMix` 与创作中心 `promptPreview`。实测单抽、锁定局部重抽、批次草稿恢复、重复提交保护和仅收藏抽取。库内现有正文由素材库提供，带种子的批量组合仍走原预览凭据。新实例在用户数据下的 `.state/extractor/library` 建库，已有库或显式指定的目录优先。

## 测试中心上下文

- 宿主保留 `#panel=extractor`。用 `window.TestCenter.open({positive,negative})` 带回文字，或传 `{styleAsset,scope}` 定位索引画风。素材中心发送 `{target,items}`，支持按字段加入原生词库、每项一组和参考图。切换面板时保留当前标签页的草稿、库与筛选、原生配方、衣橱选择和微调。原库失效或配方版本变化时须重新选择。切换实例后按目标重新加载。
- 面板传值走 `agentBridgePanels.open(id,payload)` 与目标文档的 `receivePanelData(payload)`。共用 iframe，载入完成前的消息等目标文档就绪后处理。普通导航继续用原 ID。实验和 AI 迭代从最终预览带入工作流、已映射参数和正反向正文，确认流程由对应的实验或会话入口处理。

## 原生词库与配方

入口仍为「测试中心 → 随机搭配 → 原生搭配」。不带 `recipe` 的调用继续使用原有 `prompt_native.py` 的内置词库和种子序列。选择自定义配方后交给 [prompt_library.py](../py/agentbridge/services/prompt_library.py) 处理。词库由本地用户编辑，初始值来自内置示例。没有外部节点、素材、代码或下载依赖。

- 本机管理员同源 POST `/api/prompt/v1/native-library`，空对象读取 `{book, revision}`，提交修改后的完整对象保存。实例数据目录下的 `prompt/native-library.json` 使用文件锁、版本冲突检查和原子替换。跨窗口旧版本不能覆盖。新路由均不开放网关能力。
- `fields` 按顺序保存 key、label、group、weight 和 options。主角 subject 与服装 coat 为固定字段，角色库、服装库是对应选项的编辑入口。每个选项有独立 key、显示名、纯文本正文和相对权重。共 2 至 16 个字段，每字段 1 至 256 项，正文最长 160 字，词库 JSON 上限 512 KiB。规则最多 128 条，配方最多 32 个。
- `rules` 的 field/option 为条件，target/value 为目标。空选项表示该字段非空，kind 为 require 或 exclude。未进入配方的字段视为空。配方以有序 slots 指定字段 key 和固定选项 fixed，空串为随机。按字段种子生成候选次序，结合出现权重和相对权重，最多尝试 8192 次赋值。冲突时报错，保留锁定值和局部重抽的空值。
- 单抽和 draw-preview 均可带 `recipe`、`revision` 和 `picks`，可指定当前配方内任意字段的有效选项。例如 `{"source":"native","recipe":"_all","picks":{"subject":"o1"},"seed":42,"tune":true}` 用于初始词库单抽。批量不带 tune，每批只解析一次词库。单抽锁定绑定实例、地址、词库版本和配方。旧批次可按已确认内容提交，词库变化后不能沿用旧配方重抽。CLI 可用 `.\bin\comfyctl.cmd prompt preview --source native --recipe portrait --seed 42`，实际键以编辑器为准。

## 衣橱目录、缩略图与分级

- 在「测试中心 → 随机搭配」选择衣橱 V6，可按需加载角色、场景和服装。角色按作品分组，场景按主题与季节分组，每页 24 条。确认选择会清空旧预览。服装可复制名称并查看全局启用状态，禁止通过任务切换全局服装。
- 本机管理员端点 POST /api/prompt/v1/directory，body 仅允许 kind 为 characters、scenes 或 outfits。每次打开或刷新读取对应目录，限制 4 MiB 和 12000 行，返回 id、label、group 和适用的 active / no_role。目录只返回文字字段，缩略图另行请求。
- 单抽和批量预览都支持可选字段 character（角色 tag）与 scene（场景 ID）。CLI 示例为 `.\bin\comfyctl.cmd prompt preview --source wardrobe --character TAG --scene ID --seed 42`，替换为本机目录的实际值。二者可单独省略。创作中心的单条快捷入口用于快速追加，指定搭配在工作台完成。
- 后端只信任服务端读取的目录，同批共用目录解析结果，跨批重新读取。只接受明确标为整数 0 的场景或服装。衣橱部分版本可能按场景升档，需要检查返回 level、report.real_level、state.n_canon 和 report.role_full。预览后不重新调用衣橱，历史可查看角色与场景标签。

- 在「测试中心 → 随机搭配 → Anima 衣橱 V6」按需打开目录。名称、ID、别名和分组支持空格分词联合检索。图卡默认纯文字，启用「显示本机缩略图」后才观察当前页可见卡片。刷新、检索、翻页、关闭都会丢弃旧图响应。缺图、图片异常或浏览器不支持可见性观察时仍能选文字卡片。服装卡点击可复制名称。
- [衣橱界面](../plugins/extractor/static/app-wardrobe.js) 通过同源本机管理员 POST `/api/prompt/v1/thumbnails` 提交 `{"kind":"scenes","ids":["sc_example"]}`，一次 1 至 6 个 ID。服务端重新读取目录，单独校验分级和缩略图标志，使用固定路径和受限文件名。单图最多 1 MiB、最长边 2048、最多 2097152 像素，只接受单帧 JPEG、PNG、WebP，重新编码为不超过 240×180 的 JPEG。无磁盘缓存，无上游图片随包。角色图可能由本机用户自定义，无法从目录判断画面，需人工核对。
- 原单角色 `character` 仍可用。多选用 `characters` 数组，最多 4 个唯一 tag，和单角色参数互斥。可跨页选择并确认，取消不改变原选择。CLI 可重复传 `--character`。多角色仅传目录 tag，以竖线连接成 selected_roles，禁用自动补位，逐项核对完整 role_full，触发词内部逗号保留。批量确认复用预览结果。

## 单抽、锁定与局部重抽

- 原生单抽默认开启微调。衣橱可勾选「启用衣橱字段微调」后单抽。服务端读取 contract、roll-options，仅开放两者均明确标记 max_level 为整数 0 的分组中的 select 字段，排除角色、人数和场景 ID。普通单抽不依赖这两个端点。[微调模块](../py/agentbridge/services/prompt_tuning.py) 只在内存保留最近 64 份、每份 15 分钟的可锁值，绑定活动实例、回环地址和版本。重启会清空。未抽到的字段可以调权，不能锁定。
- 单抽 `POST /api/prompt/v1/preview` 的请求示例为 `{"source":"wardrobe","tune":true,"seed":42}`。从 tuning.fields 取有值的字段 key，下一次请求中带 `"locks":{"id":"上次 tuning.id","fields":["字段键"]}`。对其他字段可传 `"weights":{"另一个字段键":1.5}`。两类各限 16 项。权重为 0 至 3 的有限数值。「重抽未锁字段」会替换组合种子。批量 draw-preview 复用 locks 和 weights，不接受 tune 或自填正文。修改设置需重新预览。
- V6 的 lock_fields 会跳过抽选，无法直接回填旧值。实现将锁定值设为选项权重 3，再核对返回 state 是否完全一致。如果场景覆盖、字段被裁切或实际分级异常，本次预览失败。重抽范围是未锁定字段，不支持直接编辑上游字段正文或全局服装。历史中记录生效的锁定值和请求权重，不保存快照凭据。

- 单抽 `preview` 增加 `source:native`。`tune:true` 返回 `tuning.id/fields/groups`；下一次局部重抽携带 `tune:true, reroll:{id,fields:[字段键]}`。服务端从快照取补集，不能直接提交旧值。显式锁与重抽不可重叠。保留空字段，遇到不可验证值、契约变化或过期直接报错。V6 的选项权重不保证命中，因此对可开放字段核验实际 state，最多保留 16 项，不保证非开放字段或整段正文不变。撤销在页面内保留首次与最近预览，最多 12 份，快照仍受服务端上限及 15 分钟 TTL 限制。

## 批量预览、编辑与提交

`POST /api/extractor/v1/mix/draw-preview` 接受如下示例。需本机管理员同源会话。

```json
{"workflow":"anima","source":"wardrobe","count":3,"seed":"42","no_style":true,"unique":true}
```

- `source=library` 复用 `prompt.library.search`，可带 `q/lib/favorite`。按组合种子抽取，同一批需要的每页读取一次。抽取后保存来源标识和正反向正文。
- `source=editor` 传 `rows`，每项含字符串 `positive` 和 `negative`。提供一项或与张数相同的列表。单项重复使用时须关闭去重。编辑稿的正文固定，仍能更换随机画风。
- `library` 和 `editor` 按正文、画风的顺序拼接反向词，整段相同时只保留一份。旧索引 `mix/preview` 优先采用画风反向词，画风反向为空时使用正文反向词。
- 本机管理员可用 `POST /api/extractor/v1/mix/style-preview` 抽取一份画风。批次预览传 `style_asset` 和 `style_scope` 可固定索引画风。分组画风按工作流中的管理器顺序映射，或传 `lora_slot` 合并到指定栈。提交仍按索引、目标和图摘要检查变更。

本地池用 source=pool 并加 pool 字段。预览返回 jobs 与一次性 preview_id。提交仅传 preview_id 和 confirm=true，需用户确认。抽取种子与采样种子独立。选去重时跳过合并画风前正文相同的条目，尝试次数和时间有限，未抽满时整批拒绝。预览阶段不会排队。

- 抽取正文和来源保存在进程内，最多保留 16 批生成预览，每批抽词 JSON 上限 4 MiB，15 分钟过期。提交复用原抽取结果，复算画风与工作流，检查摘要与活动实例，再走原有整批预检和逐项排队。历史记录已尝试的任务与预检失败项。回执不明或批内任务 ID 重复时以 `receipt_unknown` 停止，已排队数只计已核实的独立回执。待提交任务仅保留在内存中，中途失败不会自动重试，重投前先核对任务中心。

- `POST /api/extractor/v1/mix/draw-edit` 限本机管理员，同源。只接受 `{preview_id, action, indices}`，下标从 0 开始；动作 `prompt/style/lock/unlock/copy/remove/keep`，`discard` 仅用空数组。只编辑生成来源的快照，索引批次不可交叉使用。替换正文保留画风与采样种子；复制需允许重复，锁定只防止重抽。旧票据在成功交换后立即失效，操作失败不签发新票据，过期或并发消费后须重新预览。改设置时尝试撤销，关闭页面或网络断开时由服务端清理过期凭据。勾选部分行后先 keep，再明确 draw-submit；提交不重抽，保留整批预检、目标和图摘要检查，不自动补投。

## 保存、恢复与创作中心

- [mix.py](../plugins/extractor/mix.py) 的 POST `/api/extractor/v1/mix/draw-drafts` 限本机管理员同源。动作 list 只读摘要，save 接受 preview_id 和 indices（零起始，空数组表示整批），restore、texts、remove 只接受 action 和 id。由服务端从仍有效的生成预览取值，检查实例、摘要、行号及来源。统一索引仍用旧接口。已提交的历史记录不自动变成草稿。
- [mix_drafts.py](../plugins/extractor/mix_drafts.py) 用当前实例目录的 `extractor/mix-drafts.sqlite3` 保存原抽取、采样种子、画风标识、锁定状态、组合设置、最终正文及摘要。按实例和地址隔离，每目标最多 32 批，每份最多 8 MiB。显式保存，不写入临时微调令牌或预览票据，不自动删除旧草稿。草稿含私人正文，仅在本机管理。
- 恢复重算工作流与画风并比较原摘要，颁发新票据。恢复不重抽、不排队。原有字段锁令牌不可恢复，这类草稿禁用换正文。用户确认后仍走一次性 draw-submit、整批预检和最终图校验。草稿可重复恢复，重投前务必检查历史和实际队列。
- 创作中心「资料库 → 素材 → 批次草稿」从 texts 读取已保存的正向正文，勾选后按原顺序追加段落或逐条新建页面。即使画风或工作流变化也可取回文字。检查页数、段落数、工程大小、目标页及迟到响应，原稿保留，沿用现有版本与自动保存机制。

## 回归与故障定位

1. 在临时实例用内置词库固定种子，比较旧调用和显式自定义配方。覆盖必选和互斥冲突、固定值、空字段、过期版本和跨窗口并发保存。
2. 模拟 V6 的 health、目录和抽取响应，检查角色跨页多选、场景冲突、缩略图延迟返回、字段锁失效与 0 级校验。在窄屏和宽屏分别确认目录和操作可达。
3. 预览三条，编辑、保留两条并保存草稿。重启后恢复，逐条核对正文和种子，在创作中心分别试追加和分页。使用模拟队列验证整批预检、重复消费拒绝与部分提交的历史。真实衣橱和生成后端的结果另行记录。
4. 如需回退，先备份原生词库、草稿、历史和创作工程。还原配套接口与界面，核对旧索引和历史读取。旧版本无法恢复的预览可在升级前先取回正文。

```powershell
python -I -B -X utf8 tests/offline.py tests/test_prompt_sources.py
python -I -B -X utf8 tests/offline.py tests/test_mix.py
node --test tests/creative.test.cjs
python -I -B -X utf8 tests/run_release.py
```

- 无数据库迁移，不复制第三方代码、预设、图片或节点，不自动下载安装。对外发行前核对[上游条款](https://github.com/lingdongbudong/Comfyui-Anima-Wardrobe-V6/blob/5b9ada45489056d6d0c971c9ec4228e38b9e17f2/NOTICE.md)，确认专用客户端、展示和缓存许可范围。
