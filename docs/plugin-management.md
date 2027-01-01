# 插件管理 · 启停、安装与恢复

## 可选插件的安装与故障处理规范

内置核心模块随主程序维护。官方可选插件与第三方插件从仓库按需下载，分别安装和更新。首次发现默认关闭，在详情核对版本、来源、权限、必需及可选服务后手动启用。旧安装沿用已保存的选择。卸载或删除程序目录后撤销注册，保留用户数据。缺包或停维时仍可升级主程序。

管理页统一显示名称、版本、状态、原因及可用的设置、启停、卸载和修复后手动重试操作。故障项留在管理页，隐藏或禁用其业务入口。

| 状态 | 含义与操作 |
| --- | --- |
| 运行中、已加载 | 分别表示正在工作、已就绪。可以查看设置或停用。 |
| 已禁用、停止中 | 已关闭或正在回收资源。等待停止完成后再操作。 |
| 等待服务、依赖阻塞 | 检查服务可用性及必需依赖。缺少可选服务时其余功能仍可用。 |
| 包被拒、不兼容 | 核对包来源、完整性和 API 范围，取得兼容版本。 |
| 故障、已隔离 | 查看失败原因和诊断，修复后手动重试。宿主不得自动循环重启插件。 |

打开「管理 → 设置 → 插件与账号 → 插件管理」，按名称或 ID 筛选插件，点「查看」核对 ID、版本、执行方式、错误和停用影响。已登录用户可查目录，启停、重载和安装等操作需要本机管理员。安装和卸载前先备份插件目录与个人数据。

## 核心组件缺失或加载失败

升级后，「核心底座模块」随主程序维护。即使旧配置 `config.json` 的 `disabled_plugins` 或全局 `.state/plugin_registry.json` 的 `removed` 里有 `run`、`annotations` 等核心 ID，宿主仍会尝试加载有效的核心目录。核心组件受保护，不能在这里关闭、卸载或用插件包替换。可选扩展仍按原记录保持关闭或已卸载。

1. 本机管理员点「刷新」，在「诊断」查找组件 ID。以出图为例，筛选 `run`。若有「出图」条目，点「查看」核对错误、版本与依赖，必要时展开「插件日志与诊断」。排除故障后点「重试」。显示「旧版运行中」时点「重试加载」。
2. 若提示「核心组件未列出」、入口文件缺损，或已加载却仍缺少所需能力，先保存文稿并核对在途任务，按[停机与备份](maintenance.md)退出后台并备份资料。安装版运行同版或新版可信安装器，选择「升级或修复」。便携版用完整发行包在新目录验证后迁入备份副本。源码版先预演升级。[分版本操作步骤](upgrade.md)
3. 重开原实例，在「已安装」核对组件状态。返回创作中心再点出图按钮，确认能打开预览。已提交的页面先到「工作流 → 任务中心」对账，回执未知时保留记录，避免重复提交。

## 可选扩展的临时关闭和恢复

1. 在详情中检查受影响的操作。宿主保护生图、资源与系统核心，拒绝关闭、卸载或用第三方 ZIP 覆盖。扩展的影响列表来自已加载插件的 `uses`、`requires` 和 `optional` 声明。
2. 点「关闭」后观察面板和目标操作，确认无关插件仍可用。关闭状态写入 `config.json` 的 `disabled_plugins`，重启仍生效。要恢复时点「启用」，再从原入口重复一次只读操作。
3. 「加载失败」先核对清单、依赖和入口，修正后点「重试」。显示「旧版运行中」时旧上下文仍在提供服务，修复后点「重试加载」。若显示「停止失败」，先查占用，再点「重试关闭」。

## 安装、更新与回滚

1. 在「插件仓库」核对 ID、版本、兼容性与 ZIP 的 SHA-256。选「安装」，或在「可用更新」中确认升级。安装后在「已安装」点「查看」，核对来源、权限和依赖，再试用原入口。
2. 已有 ZIP 时，选择文件后点「安装本地插件包」。替换同名受管插件用「升级本地插件」。社区包需使用独立 ID 和 API 2，根目录或唯一顶层文件夹包含 `manifest.json`。宿主用独立进程运行社区插件。
3. 已启用插件试载失败时，宿主撤销代码切换。需要返回上一版时，核对「回滚」显示的目标版本后确认。宿主保留最近三次升级的回滚记录，校验备份后恢复程序。目标版的 `data_version` 低于已登记版本时，先处理私有资料兼容问题。

普通 ZIP 上限 8 MiB，解压总量最多 64 MiB，条目最多 2,000 个，规范路径最多 240 字符。链接、加密、重名、特殊或越界条目会被拒绝。

官方可选包由 `tools/plugin_package.py` 生成，含 `PLUGIN_PACKAGE.json` 和 `files/`。宿主根据内置名单识别官方 ID，核对收据、兼容性及文件清单，逐项比对安装根 `MANIFEST.json` 登记的 SHA-256。单独发行的 QQ 扩展通过同一清单核验 `tools/optional-plugins.json` 和包内每个文件。首次安装新发行版本前，先取得包含对应清单的可信主程序。仓库标签与包内声明均不能授予官方身份。核心组件随主程序维护。

### 安装群聊采集器或采集箱

按用途选择与当前发行版配套的官方 ZIP。读取 QCE 历史记录用 `qqcollect`，接收同机 AstrBot 新消息用 `qqinbox`。两者可以分别安装。用本机管理员登录，在「插件管理」选择 ZIP 并点「安装本地插件包」。在「已安装」核对执行方式为独立进程，显示「已关闭」时点「启用」。

首次调用时启动对应进程。已开启自动增量的采集器会随实例恢复调度。采集箱每次重启后需要重新配对，关闭、重载或卸载前先处理内存中的待审项。进程意外退出或超时时，宿主停用该扩展。在「查看」核对故障阶段和代码，排除原因后点「重试」。

升级沿用原实例状态目录下的 `qqcollect/` 和 `qqinbox/`。默认卸载保留原位资料。如果选择归档私有资料，按下节的停机恢复步骤把归档里的同名目录放回原实例。

## 卸载与装回
- 在「设置 → 常规 → 界面与操作」开启「开发者模式」。返回插件管理核对停用影响，点「卸载」并确认。默认保留私有资料。选「卸载并归档私有数据」时，程序和当前实例的私有资料分别归档。请在「已卸载」详情记下归档名称。
- 在「已卸载」点「装回」。宿主核对卸载时记录的目录摘要和版本，装回后保持关闭。归档缺失或校验失败时，改用可信 ZIP 或仓库重新安装。回到「已安装」点「启用」，检查原有操作和数据。
- 如需恢复单独归档的私有资料，先[停止服务](maintenance.md)，核对原实例和数据版本，备份现有文件。将 `plugin-data-removed/<归档名>/` 内的 `plugins/<id>.json`、`plugin_settings/<id>.json` 和 `plugin_data/<id>/` 按原相对路径恢复到该实例的状态目录，再启动服务。装回及回滚只切换程序。共享资源和其他实例的资料独立保存。

## 找回旧插件和个人资料

- **先找资料**。记录插件 ID、版本、原实例和数据目录。默认实例在 `.state/`，其他实例在 `.state/instances/<实例 ID>/`。停机备份上面列出的三处私有资料和插件自行选择的其他目录。加载失败或故障停用时先保留原件。若「已卸载」有归档，装回前记下程序和资料两个归档名。旧版只留下 `plugins-removed/` 目录、缺少卸载登记时，管理页无法自动列出它，请保留目录副本，按清单核对 ID 和版本并向作者索取兼容包。
- **认清旧接口**。在「查看」核对 API 版本和执行方式。第三方 API 1 包需要作者迁移到 API 2。旧面板即使改为 API 2，仍可能因使用同进程接口在初始化阶段失败。看到 `start` 和 `worker_init` 时请同时核对入口、依赖和注册代码。[旧插件迁移与示例](plugin-dev.md)
- **换装和复核**。先在隔离副本试用同 ID、兼容原数据版本的适配包。已托管的插件用「升级本地插件」。手工放入的旧目录需停机备份并移出插件目录，再安装经过核实的包。确认已保留原实例资料后，按界面的「重试」或「启用」恢复，先只读核对原有设置和一条记录。若安装已撤销，先核对「已安装」中的版本，再重新安装修正包。程序回滚与资料还原分开操作。

## 配置离线插件仓库

在全局状态目录 `.state/plugin_repository/` 放入本地 ZIP 和 UTF-8 的 `index.json`。将下例中的摘要替换为实际 ZIP 的 64 位十六进制 SHA-256，刷新插件管理。

```json
{"version":1,"packages":[{"id":"sample","version":"1.2.0","api":2,"min_framework_version":"0.33.1","file":"sample.zip","sha256":"<ZIP 的 SHA-256>"}]}
```

索引最大 1 MiB、最多 1,024 项，同一 ID 与版本的组合必须唯一。`min_framework_version` 可省略。`file` 只接受同目录 ZIP 文件名。浏览时只读取索引，管理员确认后才重新核对版本、摘要和实际包内容。索引损坏时可在管理页查看错误，修正后刷新。

抽取扩展请用[抽取作者工具](workers.md)从 ZIP 生成索引条目。条目包含最低宿主版本、API、SDK、权限和 `draw` 数组，数组每项列出类型、ID、版本、协议和支持的操作。「插件仓库」「可用更新」及确认框会展示这些声明。当前支持 API 2、SDK 1 和抽取协议 1。旧索引中省略 `draw` 的条目沿用原安装流程。声明无效时对应条目会提示原因，安装时声明与清单不符会中止，请核对包并重新生成条目。

## 排障

| 症状 | 原因与处理 |
|---|---|
| 关闭后提示「停止插件失败」 | 进程插件子进程未能关闭；会话或文件句柄仍占用。保留现场，点「重试关闭」；必要时重启服务后再卸载 |
| 卸载提示无法移出目录 | 目标被后台线程或外部程序占用；停止占用后重试，或先关闭插件再重启服务；失败时配置、运行时与目录保持一致 |
| 归档出现 `leftover_staging` 警告 | 跨卷移动已完成，归档完整，活动插件目录下残留隐藏的 `.<id>.removed-*` 临时目录；确认无进程占用后手工清理 |
| 启用后显示「加载失败」 | manifest 无法读取、id 与目录名不一致、入口或初始化错误；查看错误后修复文件并点「重试」 |
| 旧版运行中（重载失败） | 刷新失败时保留旧上下文；修复插件后点「重试加载」，成功才发布新代码，失败保留旧版 |
| 只读账号看不到操作按钮 | 查看与插件库可读，关闭/启用/卸载限本机管理员，卸载另需开启开发者模式 |
| 反代或局域网访问被拒绝 | 管理操作要求来源为本机回环且管理员；反向代理把远程请求转到回环会被视作本机来源，这是既有架构边界，请只在本机可信环境使用 |
| 升级后目录里有文件，可选扩展仍显示已卸载 | 宿主保留可选扩展的显式卸载记录。要恢复使用，请在「已卸载」装回，或重新安装通过校验的包 |

## 操作权限与结果

| 动作 | 生效范围 | 权限 | 可逆性 |
|---|---|---|---|
| 查看 | 只读展示完整简介、版本、作者、分组、最低框架版本、执行方式、命令/路由/能力/钩子数、面板、worker 状态、清洗后的错误信息 | 已登录用户（只读账号可查看） | — |
| 插件库 | 打开 manifest 中可选 `homepage` 链接（仅 http/https，经安全外链打开） | 已登录用户 | — |
| 关闭 | 写入 `config.json` 的 `disabled_plugins`，立即定向退役并移出该插件；下次启动也不加载 | 本机管理员（管理员角色且来源为回环地址） | 点「启用」 |
| 启用 / 重试 | 从 `disabled_plugins` 移除并定向加载目标目录；错误插件或新目录未加载项显示「重试」；旧版回退项显示「重试加载」 | 本机管理员 | 可选扩展可点「关闭」 |
| 重试关闭 | 上次停止失败（`close_failed`）时再次尝试停止并退役该插件 | 本机管理员 | 停止成功后转为关闭状态 |
| 卸载 | 退役目标、关闭并归档程序，按选择归档当前实例私有资料 | 本机管理员，明确确认 | 在「已卸载」装回 |
| 重载 | 退役旧上下文并从同目录重新激活，清理旧路由/面板/能力/事件订阅 | 本机管理员 | 再次重载或还原代码 |
| 本地包或仓库安装 | 核对 ZIP、清单、来源和兼容性，安装到 `plugins/<id>/`，登记版本与摘要 | 本机管理员，确认安装或升级 | 有历史记录时可回滚 |
| 装回 | 验证归档并恢复插件目录，保留关闭状态 | 本机管理员，明确确认 | 再次卸载 |
| 回滚插件包 | 按 `.state/plugin_registry.json` 的上一版本备份恢复 | 本机管理员；`confirm: true` | 再次安装新版 |
| 插件日志/诊断 | 查看每插件环形日志（自动脱敏）、加载错误分类、本地包注册表 | 本机管理员 | 清空日志或重载插件 |

## 代码位置

| 位置 | 作用 |
|---|---|
| `py/agentbridge/config.py` | `DEFAULTS["disabled_plugins"]`；写入时始终赋新列表 |
| `py/agentbridge/plugins.py` | 文本与链接清洗、路径与有界 manifest 校验、定向加载/退役、启停/卸载、归档移动、`snapshot()` / `catalog()`、`is_local_admin_context()` |
| `py/agentbridge/plugin_catalog.py` | 插件目录与按操作展示的联动信息 |
| `py/agentbridge/plugin_packages.py` | 安装、卸载登记、归档、装回与回滚 |
| `py/agentbridge/plugin_receipt.py`、`py/agentbridge/plugin_repository.py` | 官方收据、发行摘要与本地只读索引 |
| `py/agentbridge/worker.py` | 进程插件关闭加固（并发互斥、失败重试、pending worker 跟踪、atexit 注册时机） |
| `web/server.py` | `GET /api/plugins` 目录投影、管理 POST 路由、错误体/权限/413 文案 |
| `web/static/plugin-manage.js` | 设置页插件管理卡片、详情弹窗、动作与请求序列控制 |
| `web/static/panel.js` | 面板列表稳健刷新（`refresh()` / `ready()` 导出、旧入口清理、空列表处理） |
| `web/static/settings.js`、`web/static/desk.js` | 按宿主目录分组，显示面板与操作入口 |
| `py/agentbridge/permissions.py` | CORE_PLUGINS 保护核心，OFFICIAL_PLUGINS 决定同进程资格，TRUSTED_BUILTINS 保留旧门面权限 |
| 测试 | `tests/test_plugin_management.py`、`tests/plugin-manage-ui.test.cjs` 与既有回归套件 |

## Manifest 可选字段

| 字段 | 类型 | 规则 |
|---|---|---|
| `description` | string | 插件简介；管理页列表截取前 80 字符作摘要，详情显示最多 300 字符；非字符串按空处理 |
| `homepage` | string | 可选插件库或项目页，仅允许 http 或 https、无用户名密码、无空白和控制字符、长度不超过 300；非法值按空忽略 |
| `group` | string | 历史分组提示，第三方 ZIP 声明核心会被拒绝 |
| `author` | string | 可选作者名，最多 80 字符；非字符串按空处理 |
| `uses` | array | 调用方按操作声明 `provider` 与 `operation`，通过能力联动时填写 `capability`。直接依赖插件路由可省略能力名。详见[插件开发说明](plugin-dev.md) |
| `permissions` | object | 进程 SDK 支持 `capabilities`、`fs`、`http` 与 `storage`，详见[授权范围](workers.md) |
| `settings` | array | 可选声明式设置 schema（字段见 `docs/plugin-dev.md`）；非法 schema 在加载时报错并进入诊断 |
| `ui` | object | 可选 UI 贡献点：`titlebar` / `status` 数组，每项 `{id,label,url,title?,order?}`，`url` 限本插件 `/plugin/<id>/` |

目录接口 `GET /api/plugins` 的已安装项含 `permissions`、`permission_warning`、`settings_count`、`ui_slots` 和 `drops`。本机管理员还可查看 `source`、`sha256`、`compatible`、`previous_version`，以及 `status: removed` 项的 `can_restore` 和归档名。顶层 `repository` 列出本地候选，读取失败时返回 `repository_error`。

已加载插件的 `dependencies` 列出本插件声明的联动。每项的 `available` 表示指定提供方已注册该能力。若 `capability` 为空字符串，只检查提供方是否已加载。提供方的 `impacts` 列出会受关闭影响的调用方 ID（`plugin`）、名称（`name`）、操作（`operation`）及能力名（`capability`）。权限和具体输入仍在调用时校验。

## HTTP 接口

| 方法与路径 | 权限 | 请求体 | 成功响应 data | 主要错误 |
|---|---|---|---|---|
| `GET /api/plugins` | 已登录用户（保留旧字段 `plugins/local_admin/panels/errors`，新增 `catalog`） | 无 | 目录、摘要、面板与错误列表 | 401（未登录）；只读账号看到脱敏错误且无 trace |
| `POST /api/plugins/disable` | 本机管理员 | `{"id": "<plugin-id>"}` | `{"id","enabled":false,"loaded":false}` | 400 参数错误；403 非本机管理员或只读账号；404 插件不存在；500 停止失败 |
| `POST /api/plugins/enable` | 本机管理员 | `{"id": "<plugin-id>"}` | `{"id","enabled":true,"loaded":bool,"fallback":bool}` | 同上；`loaded:false` 表示加载失败；`fallback:true` 表示重试失败仍用旧版；`close_failed` 时返回 500 |
| `POST /api/plugins/uninstall` | 本机管理员 | `{"id":"<plugin-id>","confirm":true,"archive_data"?:bool}` | `{"id","removed":true,"archive","data_archive","warnings":[]}`，默认 `data_archive` 为空 | 400 参数错误、403、404、500 移动或登记失败 |
| `POST /api/plugins/restore` | 本机管理员 | `{"id":"<plugin-id>","confirm":true}` | `{"id","version","restored":true,"loaded":false}` | 归档缺失、摘要或身份不符 |
| `POST /api/plugins/install-repository` | 本机管理员 | `{"id","version","sha256","confirm":true,"upgrade"?:bool}` | 与本地安装一致 | 索引变化、摘要不符、版本过旧或不兼容 |
| `POST /api/plugins/reload` | 本机管理员 | `{"id": "<plugin-id>"}` | `{"id","loaded":bool,"version":"…","error"?}` | 已关闭或不存在的插件返回错误 |
| `POST /api/plugins/install-local` | 本机管理员 | `{"archive_base64":"…","confirm":true,"upgrade"?:bool}` | `{"id","version","installed":true,"upgraded":bool,"loaded":bool,"warnings":[]}` | 非法 ZIP、来源或清单不符、覆盖核心、加载失败 |
| `POST /api/plugins/rollback` | 本机管理员 | `{"id":"<plugin-id>","confirm":true}` | `{"id","version","rolled_back":true,"loaded":bool}` | 无历史版本、备份校验失败或数据版本不兼容 |
| `GET /api/plugins/logs` | 本机管理员（回环） | 查询 `plugin` / `level` / `category` / `limit` | `{"items":[…],"stats":{…}}` | 403 非本机管理员 |
| `POST /api/plugins/logs/clear` | 本机管理员（回环） | `{"plugin"?: "<id>"}` | `{"cleared":n}` | 403 |
| `GET /api/plugins/diagnostics` | 本机管理员（回环） | 无 | 未加载的核心 ID（`missing_core`）、错误分类、日志统计、本地包注册表、UI 槽位/拖入计数 | 403 |
| `GET /api/plugin-settings` | 已登录用户 | 可选 `id` 查询 | 单个或全部声明 settings 插件的 schema 与有效值 | 400/404 |
| `POST /api/plugin-settings` | 本机管理员（回环） | `{"id","values":{…}}` 或 `{"id","reset":true,"keys"?:[…]}` | 更新后的 schema 与有效值 | 类型/范围/必填校验失败 |
| `GET /api/ui-slots`、`GET /api/plugin_drops` | 已登录用户 | 无 | 当前已加载插件贡献的槽位与拖入规则 | — |

写接口统一要求：管理员角色 + 回环来源（非空 remote）；保留既有 Host、Origin、Referer 与 Cookie 校验；请求体上限 64 KiB，超出返回 413 且文案按 KB/MB 自适应（`/api/plugins/install-local` 的 `archive_base64` 例外，上限 12 MiB 对应最大 8 MiB 压缩包）。

## 配置与状态文件

| 项目 | 规则 |
|---|---|
| `config.json` 的 `disabled_plugins` | 数组；只由插件管理通过 `config.update()` 写入新列表；不通过 `/api/config` 修改；记录已关闭和已卸载的插件 ID |
| 归档目录 | 默认实例使用 `.state/`，其他实例使用 `.state/instances/<实例 ID>/`。程序归档在其下的 `plugins-removed/<id>-UTC时间戳/`，单独归档的资料在 `plugin-data-removed/` 下 |
| 插件登记 | 全局 `.state/plugin_registry.json` 跨实例共享。`packages` 记录受管版本、来源和历史，`removed` 记录已卸载 ID、归档与所属实例 |
| 升级与重装 | 源码升级保留显式卸载与独立托管的官方扩展。即使同名目录重新出现，宿主也按卸载登记跳过该扩展，直至确认装回或重装 |
| Git 工作区运行 | 在源码树直接卸载插件会让 git 显示目录删除；不要提交该删除，恢复使用归档目录或 git 检出 |
| 配置并发 | 所有配置写入使用 `config.update()` 单次原子修改；禁止在 mutate 内调用 registry 或 workflow_store；`/api/config` 先校验默认工作流再更新 |

## 生命周期与联动

下表为可选扩展的操作。核心组件随主程序维护，可查看详情并按状态重载或重试。

| 状态 | 代码加载 | 能力/路由/面板/钩子 | 管理页按钮 |
|---|---|---|---|
| 已加载 | 加载并可执行 | 全部注册 | 查看、重载、关闭、卸载、插件库（有主页时） |
| 已关闭 | 不加载、不执行 | 全部移除 | 查看、启用、卸载、插件库 |
| 故障停用 | 修复并重试成功后恢复 | 全部移除 | 查看、重试、卸载、插件库 |
| 已卸载 | 跳过发现 | 全部移除 | 查看、装回（归档可用时） |
| 加载失败 | 未加载 | 无 | 查看、重试、关闭、卸载、插件库 |
| 旧版运行中（重载失败） | 旧上下文继续服务 | 旧能力保留 | 查看、重试加载、卸载、插件库 |
| 停止失败 | 旧上下文保留，错误标记 close_failed | 旧能力可能降级 | 查看、重试关闭、卸载、插件库 |

强依赖离线时，宿主同时撤销依赖它的入口。恢复提供方后再按状态重试或启用依赖方。弱依赖在目录标为不可用，无关插件继续工作。第三方进程故障显示为「故障停用」，查看详情的错误阶段和错误码，修复后点「重试」。[故障演练与恢复](workers.md)

## 测试与回归命令

在源码根使用本机可运行的 Python 解释器（示例为 `python`）：

```powershell
python -I -B -X utf8 tests/offline.py tests/test_plugin_management.py
python -I -B -X utf8 tests/offline.py --plugin-discovery
python -I -B -X utf8 tests/offline.py --plugin-reverse
node --test tests/plugin-manage-ui.test.cjs
python -I -B -X utf8 tests/run_release.py
python -I -B -X utf8 tools/source_release.py --check
```

同进程合跑可发现模块之间的环境、导入缓存和临时目录相互干扰。`tests/run_release.py` 则为每个套件单独创建副本和进程。两种方式均应零跳过。新增测试文件需同时登记到 `tools/source_release.py` 的 `GROUPS` 白名单。`tests/test_plugin_management.py` 支持环境变量 `PM_TEST_SHUFFLE` 进行随机顺序验证，发布运行器会过滤 `PM_TEST_` 前缀环境变量。

## 新插件扩展清单

1. 在 `plugins/<id>/manifest.json` 中填写 `id`、`name`、`version`、`api`、`entry`、简短 `description`，可选 `homepage`、`group`、`author`。
2. 按[插件开发说明](plugin-dev.md)实现 `plugin.py` 的 `setup(ctx)` 与注册项。
3. 把清单、源码与测试登记到 `tools/source_release.py` 的 `PLUGINS` 与 `GROUPS` 白名单。
4. 运行 `tests/run_release.py` 与 `tools/source_release.py --check`；在设置页确认能看到该插件、简介和分组。
5. 如需验证管理功能，在测试中覆盖关闭后能力移除、重新启用恢复以及服务端联动降级。
