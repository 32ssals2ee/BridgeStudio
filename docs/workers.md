# 独立进程插件与公开 SDK 1

第三方插件仍使用 API 2，由宿主在独立进程里导入、执行 setup 和处理请求。宿主仅允许发行清单中的官方模块使用同进程入口。目录名和清单 ID 要完全一致，填写 `group`、`trusted` 或 `execution: inprocess` 无法获得同进程权限。只加载已核实来源的 Python 代码。进程隔离用于回收故障，原生代码和直接系统调用仍拥有当前系统用户权限。

## 抽取扩展接入指南

静态词库只需清单和数据文件。新算法可以单独提供策略。已有搭配引擎可以用一个函数转换请求和结果。在源码包根目录运行以下命令。工具用临时实例装载指定扩展，结束后回收进程和调试数据。

```powershell
python -I -B -X utf8 tools/draw_author.py check examples/plugins/draw_pack
python -I -B -X utf8 tools/draw_author.py preview examples/plugins/draw_pack --limit 2
python -I -B -X utf8 tools/draw_author.py try examples/plugins/draw_pack --strategy examples/plugins/draw_pick --seed 15
python -I -B -X utf8 tools/draw_author.py try examples/plugins/draw_outfits --seed 15
python -I -B -X utf8 tools/draw_author.py pack examples/plugins/draw_pack draw_pack.zip
python -I -B -X utf8 tools/draw_author.py pack examples/plugins/draw_pick draw_pick.zip
python -I -B -X utf8 tools/draw_author.py pack examples/plugins/draw_outfits draw_outfits.zip
python -I -B -X utf8 tools/draw_author.py index draw_pick.zip
```

1. `check` 静态检查目录、清单、映射、文件边界和进程参数。首次 `preview` 构建索引并校验各行。示例前两项应为 s42 雾蓝和 s43 青灰。可加 `--q 雾` 搜索。一个插件有多个声明时用 `--id` 和 `--strategy-id` 指定。
2. `try` 试抽来源的一页，默认取 32 条，允许 1 到 100 条。省略策略时在该页等概率选一条。引擎直接接受种子。保持包版本、顺序、参数和种子一致，重跑核对实际选择。试抽只在临时实例中加载命令行给出的包，有强依赖的插件请在已启用依赖的开发副本联调。
3. `pack` 支持只读数据包和单入口代码模板。数据包会带上清单、映射文件和 API 2 安装器所需的空入口，宿主仅运行内置读取器。含其他依赖的代码扩展请自行把清单、入口和依赖打成 ZIP，再用 `index` 读取该包。打包和生成索引时只做静态校验。
4. 将 `pack` 输出的 `repository` 对象或 `index` 的整条输出加入[插件仓库](plugin-management.md)索引的 `packages` 数组，把同一个 ZIP 放在索引旁。刷新插件管理，检查抽取类型、支持的操作、版本和申请的权限。升级数据时同时递增插件版本和来源版本，重新生成条目。

### 接入第二个包

复制[示例清单](../examples/plugins/draw_pack/manifest.json)到新目录 `second_pack`，将顶层 `id` 改成目录名。保留 `provides` 中的 `draw.source.styles` 和 `draw` 内的 `id: styles`。把第一项的 `data` 替换为以下对象。

```json
{"file":"looks.json","mapping":{"entry_id":"sku","style":"tint"}}
```

在同目录创建 UTF-8 的 `looks.json`，写入 `[{"sku":"s42","tint":"浅绿"}]`。将上面命令的来源目录换成 `second_pack` 再预览、试抽、打包。两个包的来源和条目 ID 可以相同，提供者分别为 `draw_pack` 和 `second_pack`。只读挂载适用于新目录和安装后的包。数据文件、索引和用户私有设置各自独立。

- 映射左侧为语义字段，右侧为原始列名。支持 JSON 对象数组、带表头的 CSV 和逐行 TXT。TXT 的列名固定为 `text`。保留键为 `entry_id`、`category`、`tags`、`weight`。省略条目标识时从 1 开始按行编号，需跨版本定位时请给稳定 ID。标签用字符串数组或逗号、竖线分隔，权重范围 0 到 1000000，默认 1。
- 其余映射与 `fields` 一一对应，每个字段含 `key`、`type: text` 和可选 `label`。可同时映射 `outfit` 和 `demo.weather` 等最多 32 个字段。同一行共用条目标识，空白字段跳过。单条正文最多 8192 字符。JSON 文件最多 8 MiB，CSV 和 TXT 各 64 MiB，单源最多 25 万条候选。ZIP 另受安装器压缩后 8 MiB、解压后合计 64 MiB 限制。
- 来源按查询构建临时 SQLite 索引，单页候选正文及元数据合计至多 512 KiB。文件变化会重建，旧游标失效。进程退出时回收索引。提交到历史的内容使用保存的文本和来源版本。

### 从单包试抽到跨库重抽

在源码包根目录打开 `docs/draw-service.md` 的「双来源示例 · 保留角色，只换服装」。按示例从同一清单制作 CSV 角色包与 JSON 服装包，安装后用本机工作台的浏览器会话完成两次预览和一次确认。

清单的 `data.mapping` 将来源字段对应到原始列，如 `{"role":"hero"}`。预览请求的 `sources[].mapping` 将来源字段对应到结果字段，如 `{"role":"character"}`。锁定时填写结果字段 `character`。两个包可以有同名来源和同号条目，排除旧服装时请带上提供者、来源和条目标识。

### 注册代码扩展

复制[策略清单](../examples/plugins/draw_pick/manifest.json)和[策略入口](../examples/plugins/draw_pick/plugin.py)，或[引擎清单](../examples/plugins/draw_outfits/manifest.json)和[引擎入口](../examples/plugins/draw_outfits/plugin.py)。清单 `draw` 每项指定 `kind`、`id`、`protocol: 1`、独立的 `version` 字符串、`input`、`output`、`fields` 和 `supports`。能力名为 `draw.<kind>.<id>`，在 `provides` 声明版本 1。ID 以小写字母开头，后接小写字母、数字或下划线，最多 64 字符。宿主按插件 ID 绑定提供者。可选 `options` 用插件 settings 的表单描述。只登记实际支持的动作。

| 类型与输入输出 | 在 setup(ctx) 中注册 | 处理器契约 |
| --- | --- | --- |
| source · query → candidates | `ctx.register_draw('source', 'styles', search)` | 自定义来源从数据清单去掉 data 并提供入口。按 limit 和 cursor 返回 items、next_cursor，末页用空串。可声明 search 和 sample。 |
| strategy · candidates → selection | `ctx.register_draw('strategy', 'weighted', choose)` | 从请求 candidates 中原样选回条目，可附从零起的 position。可声明 draw、reroll 和 deterministic。 |
| engine · draft → selection | `ctx.register_draw('engine', 'outfits', draw)` | 将自己的引擎结果转为 items。只支持整套时仅声明 draw 等已实现的动作。 |

来源接收 `q`、`scope`、`filters`、`exclude`、`cursor` 和 `limit`。内置读取器支持正文搜索、分类精确匹配和全部标签匹配。排除项已按提供者和来源缩减为条目 ID。声明 `sample` 后可接收 `draw_seed`，用于稳定选择遍历起点，分页时保留种子和筛选条件。每次只传一页，游标按原值回传。

策略和引擎按[公共请求样例](contracts-v1.json)接收抽取种子、数量、范围、锁定、筛选和草稿修订等参数。策略每次最多接收 100 条已获准的候选。每项包含 `provider`、`source_id`、`source_version`、`entry_id`、`field` 和 `text`。来源和引擎只需提供后三项，宿主补齐前三项。可选 `resource` 仅含字符串 `scope`、`resource_id`、`version`，实际读取仍需授权。结果可带 `warnings`、`draw_seed` 和 `message`。无候选、用户取消、条件冲突分别返回空 items 和 `status` 值 `empty`、`cancelled`、`conflict`。非法回包在提交私有变更前触发故障停用。

外部策略请求超过 1 MiB 单帧上限时，宿主按候选原序分组，用独立的确定性子种子调用同一策略，再用原种子交给该策略复选。一次预览可能多次调用插件，每次只能从当次 `candidates` 中选择。依赖全体候选的算法可能得出与单轮不同的结果，预览的 `result.warnings` 会提示分组复选。确认时直接返回预览中最终选定的条目。

宿主本机管理员或本地 CLI 用 `plugins.draw_providers(kind=None)` 查看当前声明。示例调用为 `plugins.call_draw('source', 'styles', {'limit': 10}, provider='draw_pack', version='1.0')`。同名时必须指定提供者，版本不符返回 `draw_version_conflict`，关闭或卸载后返回 `capability_not_found`。第三方入口通过公开 SDK 注册，候选由调用方分页授权后随请求发送。

## 第一次调用

1. 在临时开发副本把 `examples/plugins/sdk_demo` 复制到空缺的 `plugins/sdk_demo`。也可把示例目录中的两个文件打成 ZIP，使用本机管理员的「安装本地插件包」。[清单](../examples/plugins/sdk_demo/manifest.json) · [入口](../examples/plugins/sdk_demo/plugin.py)
2. 启动副本或在管理页启用插件。在已登录同源窗口访问 `GET /api/sdk_demo/count`。空白实例应返回 `{"ok":true,"data":{"count":0},"error":null}`。它统计已有整理信息的工作流，数据通过宿主的 `workflow.meta` 查询。
3. 将导入限制在公开接口 `from agentbridge.sdk import Context, PluginError` 和本插件依赖。入口为 `def setup(ctx: Context)`。注册时使用 `ctx.register_capability('sdk_demo.count', count, version=1)` 和 `ctx.register_route('GET', '/api/sdk_demo/count', count)`。路由必须属于本插件。敏感写操作在注册前设置处理器 `local_browser_only = True`。

### 清单与授权

SDK 1 在 `api: 2` 基础上声明 `sdk: 1`。照示例填写作者、三段式插件版本和最低框架版本。执行方式默认 process。以下字段用空数组、空对象或 null 明示未使用的功能。

| 字段 | 含义 |
|---|---|
| requires、optional | 每条指定 provider、capability 和正整数 version，按提供者与能力版本精确匹配。强依赖缺项、循环或版本冲突阻止启用。弱依赖失效时目录显示 available 为 false。旧 uses 仅作联动提示 |
| provides | 能力名到版本号的映射，须与实际注册完全一致。旧能力默认版本 1。第三方使用独立命名空间，避免与官方能力重名 |
| permissions.capabilities | 字符串数组。每项还须出现在依赖中。宿主开放 `workflow:workflow.meta`、`intake:asset.libraries`、`intake:asset.source`、`gallery:gallery.list` 四个只读入口。宿主沿用调用方的角色、来源、实例和能力校验 |
| permissions.storage | true 时可用 `ctx.store.get/set/update/all`。宿主只在成功响应通过校验后原子合并本次变更。每插件每实例的 JSON 上限为 256 KiB |
| permissions.fs、permissions.http | 门面文件权限为 read、write 列表，写入仅限本插件私有目录，读取可含插件代码目录。HTTP 按精确来源列表检查每次请求和跳转。进程门面拒绝 shell、git、python 等高风险权限 |
| ui、data_version | ui 只声明本插件的 titlebar、status 位置。data_version 是私有数据格式的正整数版本。作者负责迁移，安装器拒绝回退到较旧的数据版本 |
| health、cleanup | 引用 provides 中的能力名或填 null。调用者可显式调用，故障回收由宿主完成，卸载保留私有数据 |

处理器调用 `ctx.call_capability('workflow.meta', {}, plugin='workflow')`，返回 `{plugin, name, result}`。使用稳定资源 ID 和版本、分页小对象或已提交的任务 ID。设置通过 `ctx.settings.get` 和 `get_all` 读取。临时文件写到 `ctx.temp_dir()`，每次请求结束清理。私有文件用 `ctx.facade.fs_write` 等门面管理，相对目录为实例下的 `.state/plugin_data/<id>`。门面文件和外部服务的成功写入独立提交。用户资源由资源服务管理。

旧 API 2 的 JSON 能力、路由、相对导入和业务异常保留。依赖宿主配置、CLI、面板、静态页面、事件、同进程服务或钩子的第三方代码需要改用进程接口。宿主配置与凭据不会作为 SDK 参数发送。随包 hello 仍由官方 API 1 入口加载。第三方 API 1 插件按[旧插件迁移步骤](plugin-dev.md)适配，并核对[原实例资料](plugin-management.md)。

## 按需启动与外部工具适配

在开发副本把 `examples/plugins/tag_report` 复制到空缺的 `plugins/tag_report` 并启用。在插件设置中切换「只统计收藏的工作流」。本机管理员或本地脚本调用 `plugins.call_capability('tag_report.top', {}, plugin='tag_report')['result']`，得到最多十个标签及次数。空白实例返回 `[]`。示例把已授权的 `workflow.meta` 结果转换为计数器输入。接入已有工具时，可在处理器内导入工具并转换参数与结果，设置由工作台渲染。[适配清单](../examples/plugins/tag_report/manifest.json) · [适配入口](../examples/plugins/tag_report/plugin.py)

- 纯数据抽取包自动按需启动。仅提供固定能力的 SDK 1 进程插件可声明 `"worker": {"on_demand": true}`。宿主从清单登记能力、依赖、设置和 UI 槽位。首次获准调用才启动进程，并在并发槽内复用。首次调用耗时包含启动和实际处理两部分。
- 每项 `provides` 用相同名称和版本调用 `ctx.register_capability`，指定 `scope='local', admin_only=True`，其他元数据用默认值。抽取扩展使用 `ctx.register_draw`，见[搭配引擎](../examples/plugins/draw_outfits/manifest.json)。需要动态路由、自定义能力说明或启动写入时，沿用 `sdk_demo` 的启动登记方式。
- 安装或更新并激活、手动重载和故障重试会先试运行并回收验证进程。每个新进程的登记都要与清单一致。额外路由、登记差异或 `setup` 提交私有存储变更会触发 `worker_changed`。升级验证失败保留原版，运行时故障停用对应插件。

## 读取选定资源

在开发副本把 `examples/plugins/resource_demo` 复制到空缺的 `plugins/resource_demo` 并启用。示例在 `requires` 声明提供者 `intake`、能力 `asset.source` 和能力版本 1，在 `permissions.capabilities` 申请 `intake:asset.source`。[示例清单](../examples/plugins/resource_demo/manifest.json) · [读取入口](../examples/plugins/resource_demo/plugin.py)

本机管理员从当前库选中一条记录，把该记录的 `scope`、`resource_id` 和内容版本 `version` 三个字符串组成 `handle`。宿主调用 `plugins.call_capability('resource_demo.read', handle, plugin='resource_demo')`。插件调用 `ctx.call_capability('asset.source', handle, plugin='intake')['result']`。宿主按本次能力参数或路由 JSON 正文的顶层三字段核对选择，回调只接受原样传回的三字段。每次读取都要通过当前实例、会话、来源、依赖和权限检查。

结果包含原句柄、`storage`、`collections`、`tags`、`preview_ready` 以及脱敏的 `prompt` 和 `style` 元数据。内容版本陈旧返回 `asset_conflict`，库不匹配或记录不存在返回 `not_found`，句柄缺项返回 `bad_param`。调用者可重新选择后再提交。进程擅自换项、按整数编号或候选条件查询、附加文件路径均按越权处理。停用示例后，原记录仍可由资源服务读取。

## 运行词频示例

1. 在独立开发副本中，把 `plugins/hello/wordstats/` 复制到空缺的 `plugins/wordstats/`。确认清单的 `id` 与顶层目录同名。[示例清单](../plugins/hello/wordstats/manifest.json)
2. 启动该副本，打开「管理 → 设置 → 插件与账号 → 插件管理」，确认 `wordstats` 已加载。在已登录的同源上下文向 `POST /api/wordstats/count` 发送下方 JSON，或由插件调用 `wordstats.count` 并指定提供方 `wordstats`。
3. 检查结果中 `total` 为 3、`unique` 为 2，`top` 中 `rain` 出现两次。此示例按中英文逗号和换行拆分，合并大小写与连续空白。`limit` 默认为 20，允许 1 至 100 的整数。

```json
{"text":"Rain，rain, night", "limit":2}
```

## 设置 worker 上限

| `worker` 字段 | 默认值和范围 | 示例值 |
|---|---|---|
| `on_demand` | SDK 1 固定能力可设为 true，纯数据包自动按需启动 | true |
| `startup_timeout` | 启动 5 秒，可设 0.05 至 60 秒 | 5 |
| `timeout` | 单次调用 30 秒，可设 0.05 至 3,600 秒 | 3 |
| `max_concurrency` | 并发槽默认 1 个，范围 1 至 16 | 2 |
| `max_failures` | 兼容旧清单的 1 至 100，进程故障首次即停用 | 3 |

## 恢复与对账

- 消息协议 v1 使用 UTF-8 单行 JSON，每帧上限 1 MiB，包含请求序号、私有快照及必要上下文。每次处理最多八次只读宿主调用，计入总时限。输入无效返回 bad_param，并发槽满返回 worker_busy。业务参数错误或取消用 `PluginError('cancelled', '用户取消')` 等明确表示，空候选可正常返回空数组。越权和协议错误会停用插件。
- 在临时实例复制[故障清单](../examples/plugins/fault_demo/manifest.json)和[故障入口](../examples/plugins/fault_demo/plugin.py)到 `plugins/fault_demo`。用同源本机管理员会话向 `POST /api/fault_demo/run` 发送 `{"mode":"exception"}`。可分别换成 timeout、crash、invalid、oversize、denied。每轮故障后先核对目录及日志，点「重试」恢复后再测下一项。发送空对象恢复正常调用，cancel 验证业务取消。
- 在 `GET /api/plugins` 查看 status、error 和 fault 的 stage/code。故障记录独立保存在全局 `.state/plugin_faults/<id>.json`。刷新、重启、升级和回滚均保留停用。修复后在插件管理「诊断」页点「重试」，或向 `POST /api/plugins/enable` 提交 `{"id":"fault_demo"}`。重试成功才清除标记。需要只运行核心时，在启动宿主进程前设置环境变量 `AGENT_BRIDGE_CORE_ONLY=1`。诊断摘要的 missing_core 列出缺失的核心 ID。
- 修正原因后，本机管理员可在空闲时调用 `POST /api/meta/restart-worker`，正文为 `{"plugin":"wordstats"}`。核对 `reset` 后重试只读样本。接口沿用会话和来源校验。
- 进程重启会丢失内存状态。外部写入先按业务编号核对回执。ZIP 安装时可向 `install_local` 提供 expected_sha256 核对包摘要。宿主在新登记、加载和还原时核对目录摘要，旧登记在下次版本切换时补齐。回归命令为 `python -I -B -X utf8 tests/offline.py tests/test_plugin_isolation.py`。[插件诊断](plugin-management.md)
