# 独立进程插件与公开 SDK 1

第三方插件仍使用 API 2，由宿主在独立进程里导入、执行 setup 和处理请求。宿主仅允许发行清单中的官方模块使用同进程入口。目录名和清单 ID 要完全一致，填写 `group`、`trusted` 或 `execution: inprocess` 无法获得同进程权限。只加载已核实来源的 Python 代码。进程隔离用于回收故障，原生代码和直接系统调用仍拥有当前系统用户权限。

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

旧 API 2 的 JSON 能力、路由、相对导入和业务异常保留。依赖宿主配置、CLI、面板、静态页面、事件、同进程服务或钩子的第三方代码需要改用进程接口。宿主配置与凭据不会作为 SDK 参数发送。老版本 API 1 的随包 hello 仍由官方入口加载。

## 读取选定资源

在开发副本把 `examples/plugins/resource_demo` 复制到空缺的 `plugins/resource_demo` 并启用。示例在 `requires` 声明提供者 `intake`、能力 `asset.source` 和能力版本 1，在 `permissions.capabilities` 申请 `intake:asset.source`。[示例清单](../examples/plugins/resource_demo/manifest.json) · [读取入口](../examples/plugins/resource_demo/plugin.py)

本机管理员从当前库选中一条记录，把该记录的 `scope`、`resource_id` 和内容版本 `version` 三个字符串组成 `handle`。宿主调用 `plugins.call_capability('resource_demo.read', handle, plugin='resource_demo')`。插件调用 `ctx.call_capability('asset.source', handle, plugin='intake')['result']`。宿主按本次能力参数或路由 JSON 正文的顶层三字段核对选择，回调只接受原样传回的三字段。每次读取都要通过当前实例、会话、来源、依赖和权限检查。

结果包含原句柄、`storage`、`collections`、`tags`、`preview_ready` 以及脱敏的 `prompt` 和 `style` 元数据。内容版本陈旧返回 `asset_conflict`，库不匹配或记录不存在返回 `not_found`，句柄缺项返回 `bad_param`。调用者可重新选择后再提交。进程擅自换项、按整数编号或候选条件查询、附加文件路径均按越权处理。停用示例后，原记录仍可由资源服务读取。

## 运行词频示例

1. 在独立开发副本中，把 `plugins/hello/wordstats/` 复制到空缺的 `plugins/wordstats/`。确认清单的 `id` 与顶层目录同名。[示例清单](../plugins/hello/wordstats/manifest.json)
2. 启动该副本，打开「设置 → 插件管理」，确认 `wordstats` 已加载。在已登录的同源上下文向 `POST /api/wordstats/count` 发送下方 JSON，或由插件调用 `wordstats.count` 并指定提供方 `wordstats`。
3. 检查结果中 `total` 为 3、`unique` 为 2，`top` 中 `rain` 出现两次。此示例按中英文逗号和换行拆分，合并大小写与连续空白。`limit` 默认为 20，允许 1 至 100 的整数。

```json
{"text":"Rain，rain, night", "limit":2}
```

## 设置 worker 上限

| `worker` 字段 | 默认值和范围 | 示例值 |
|---|---|---|
| `startup_timeout` | 启动 5 秒，可设 0.05 至 60 秒 | 5 |
| `timeout` | 单次调用 30 秒，可设 0.05 至 3,600 秒 | 3 |
| `max_concurrency` | 并发槽默认 1 个，范围 1 至 16 | 2 |
| `max_failures` | 兼容旧清单的 1 至 100，进程故障首次即停用 | 3 |

## 恢复与对账

- 消息协议 v1 使用 UTF-8 单行 JSON，每帧上限 1 MiB，包含请求序号、私有快照及必要上下文。每次处理最多八次只读宿主调用，计入总时限。输入无效返回 bad_param，并发槽满返回 worker_busy。业务参数错误或取消用 `PluginError('cancelled', '用户取消')` 等明确表示，空候选可正常返回空数组。越权和协议错误会停用插件。
- 在临时实例复制[故障清单](../examples/plugins/fault_demo/manifest.json)和[故障入口](../examples/plugins/fault_demo/plugin.py)到 `plugins/fault_demo`。用同源本机管理员会话向 `POST /api/fault_demo/run` 发送 `{"mode":"exception"}`。可分别换成 timeout、crash、invalid、oversize、denied。每轮故障后先核对目录及日志，显式启用后再测下一项。发送空对象恢复正常调用，cancel 验证业务取消。
- 在 `GET /api/plugins` 查看 status、error 和 fault 的 stage/code。故障记录独立保存在全局 `.state/plugin_faults/<id>.json`。刷新、重启、升级和回滚均保留停用。修复后通过管理页或 `POST /api/plugins/enable` 提交 `{"id":"fault_demo"}`。重试成功才清除标记。需要只运行核心时，在启动宿主进程前设置环境变量 `AGENT_BRIDGE_CORE_ONLY=1`。诊断摘要的 missing_core 列出缺失的核心 ID。
- 修正原因后，本机管理员可在空闲时调用 `POST /api/meta/restart-worker`，正文为 `{"plugin":"wordstats"}`。核对 `reset` 后重试只读样本。接口沿用会话和来源校验。
- 进程重启会丢失内存状态。外部写入先按业务编号核对回执。ZIP 安装时可向 `install_local` 提供 expected_sha256 核对包摘要。宿主在新登记、加载和还原时核对目录摘要，旧登记在下次版本切换时补齐。回归命令为 `python -I -B -X utf8 tests/offline.py tests/test_plugin_isolation.py`。[插件诊断](plugin-management.md)
