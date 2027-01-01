# 插件开发与回归验证

## 官方可选插件与第三方插件的交付边界

核心维护公共 UI 和布局、资源索引与有界缓存、任务调度和通信、配置与数据、插件管理和版本化 SDK。内置核心模块随主程序维护。官方可选插件和第三方插件只在仓库独立提供下载，由用户选择安装、启用和更新。市场可复用仓库协议。源码发行包、便携包、安装器和核心升级均不得夹带可选实现、安装包、专用依赖或专属测试。QQ 群聊采集器、AstrBot 收件箱分别独立，LoRA 炼制按第三方插件交付。新增或归属未定的模块先登记用途、依赖、存档兼容性及归属决议，保留已确认功能和旧数据。

每个插件独立维护目录、安装包、依赖、私有数据、版本、升级、卸载、测试和发布流程。新清单须声明稳定 ID、名称、描述、作者、版本、入口、API 兼容范围、加载阶段、权限、必需服务与可选服务。旧清单按原协议解释。首次发现只读取必要元数据，默认关闭。保留用户已保存的选择。停维、缺包、缺依赖和版本不兼容均不得阻塞核心启动或升级。可选服务不可用只降级依赖该服务的操作。

通过通用服务接口申请能力、注册 UI、菜单、命令和任务。宿主对每次入库等操作核验权限和作用域。核心不得按扩展 ID、实现目录或私有地址导入、调用、轮询或分支。外部插件在隔离边界内按需加载。关闭时不得启动工作进程、扫描资料、轮询服务或加载模型。

宿主按插件跟踪注册及资源。停用、卸载或发现目录已移除时撤销入口、命令、监听与任务，默认保留私有数据。初始化失败、异常、超时或崩溃时撤销部分注册，清理进程、线程、监听、计时器、资源及无用缓存。仅停用故障插件，保留一次可诊断的状态和原因，限制重复日志与提示。跨重启保持隔离，等待用户修复后手动重试。核心界面、其他插件和无关生成任务须继续运行。

第三方插件使用 API 2 和 [进程 SDK 1](workers.md)。直接复制[最小调用示例](../examples/plugins/sdk_demo/plugin.py)及其[清单](../examples/plugins/sdk_demo/manifest.json)即可读取已授权的工作流整理信息。

以下保留旧 API 2 示例作为兼容测试。在独立开发副本创建 `plugins/textsize/`，将清单和入口分别保存为 UTF-8。示例提供文本计数能力和状态路由，无需 ComfyUI。随包的 [hello 示例](../plugins/hello/README.md)使用官方 API 1 兼容入口。第三方插件需要独立进程版 API 2。

## 将旧插件迁移到独立进程

1. 按[插件管理与恢复](plugin-management.md)备份原实例资料，在独立开发副本核对 API、插件 ID 和数据版本。旧清单省略 `api` 或声明 API 1 时，先取得作者适配版或迁移入口。只修改版本号或填写 `execution: inprocess` 无法恢复同进程接口。
2. 把计算逻辑从面板回调移到接收和返回 JSON 的处理器。只需本地能力或路由时可沿用下方 `textsize` 的注册方式。旧面板的开关和输入项可改成声明式 `settings`，参考[设置清单](../examples/plugins/tag_report/manifest.json)与[读取示例](../examples/plugins/tag_report/plugin.py)。同进程的静态页、交互面板、CLI、事件和钩子没有直接对应的进程接口。清单 `ui` 的位置声明也不会挂载页面。依赖这些交互时请先保留旧工程和匹配的资料副本，列出仍需宿主支持的操作。
3. 需要读取宿主数据时，按[SDK 1](workers.md)在 API 2 清单里声明 `sdk: 1`、依赖及对应权限。参照 `sdk_demo` 在处理器内调用指定提供方。读取选定素材参考 [resource_demo](../examples/plugins/resource_demo/plugin.py)，原样传递作用域、资源 ID 和版本。读取原私有键值需声明 `permissions.storage`，保持原插件 ID，按 `data_version` 验证兼容性。升级前在副本演练数据转换与还原。
4. 先验证只读样本、拒绝和取消，再试停用、重开与恢复。若显示「故障停用」，在「诊断」核对阶段和错误码，修复后点「重试」。确认目录只注册一次、资料可读，再发布适配包。[进程故障演练](workers.md)

## 修改既有功能前

1. **从使用者能观察的结果写测试**。记录入口、输入、预期结果和实际偏差。先在旧实现上看到断言因目标问题失败，再最小修改并用同一入口重跑。检查返回值、文件、事件、队列条数或页面状态。内部函数调用次数只有在它本身代表外部副作用或明确的性能约束时才适合做断言。
2. **核对调用方和已有数据**。沿界面、CLI、能力、工作流和存储路径找到实际使用者。抽取共用逻辑要有重复行为或多处共享的约束作依据。兼容分支写明服务的旧格式、调用方或合同，保留能代表旧数据的用例。新增抽象前先检查已有 API 能否表达同一语义。
3. **让失败可以定位**。在能恢复的地方捕获已知异常，保留错误类型、处理阶段和必要上下文。对外返回稳定错误码和可操作提示，对内按允许字段写脱敏日志。未知故障交给上层边界报告，清理失败也要有记录。空列表、默认值、成功状态各有业务含义，不能拿来掩盖读取失败。
4. **覆盖中断和并发**。写入前验证目标和版本，必要时用事务、锁或原子替换。涉及外部提交时保留可查的回执，超时先对账。测试重复请求、部分成功、旧回包、恢复路径和无权限拒绝，确认原有有效数据可继续使用。

## 清单 `plugins/textsize/manifest.json`

```json
{
  "id": "textsize",
  "name": "文本长度",
  "version": "1.0.0",
  "api": 2,
  "min_framework_version": "0.15.0",
  "entry": "plugin.py",
  "permissions": {},
  "description": "统计文本字符数"
}
```

- `id` 只能使用小写字母、数字、下划线和连字符，且必须等于目录名。
- `api` 大于宿主支持版本或 `min_framework_version` 高于当前版本时插件拒绝加载。
- 宿主将第三方入口放入独立进程。进程插件通过 JSON 能力与路由通信，旧清单省略 execution 时同样生效。需要跨插件调用时按 SDK 1 声明依赖和权限。

## 入口 `plugins/textsize/plugin.py`

```python
from agentbridge.output import CliError


def count(payload):
    text = payload.get("text") if isinstance(payload, dict) else None
    if not isinstance(text, str) or not text.strip():
        raise CliError("bad_param", "text 必须是非空字符串")
    return {"chars": len(text.strip())}


def setup(ctx):
    ctx.register_capability(
        "textsize.count",
        count,
        title="文本长度",
        kind="inventory",
        description="统计去掉首尾空白后的字符数",
    )
    ctx.register_route("GET", "/api/textsize/status", lambda query: {"online": True})
```

## 验证注册结果

启动开发副本，在已登录的浏览器中访问同源的 `/api/textsize/status`，检查返回的 `online` 是否为 `true`。在其他插件的处理函数中调用 `plugins.call_capability("textsize.count", {"text": " 雨夜 "}, plugin="textsize")["result"]`，结果应为 `{"chars": 2}`。使用前先 `from agentbridge import plugins`。

## 随包同进程模块的工作台面板

以下代码仅供发行清单内的同进程模块参考，示意如何挂载模块自己的 `static/index.html`。上面的第三方 `textsize` 示例到「验证注册结果」即可，进程 SDK 未提供这两个方法。

```python
    ctx.register_static("/plugin/textsize", "static")
    ctx.register_panel({"id": "textsize", "title": "文本长度", "order": 50})
```

## 路由、能力与权限

- 数据路由必须以 `/api/<插件 id>/` 开头，只支持 GET 和 POST；静态目录只能挂在 `/plugin/<插件 id>/` 下，面板 URL 固定为 `/plugin/<面板 id>/`。
- 能力名形如 `domain.verb`，`kind` 只能为 `source`、`sink`、`inventory` 或 `action`，`scope` 只能为 `any` 或 `local`。写入能力声明 `admin_only=True`，本地能力声明 `scope='local'`，路径参数放入 `path_keys`。
- 路由沿用宿主令牌、viewer 只读、管理员和来源校验；敏感本机写操作使用 `local_browser_only` 或 `browser_session_only` 标记处理器。不要自行解析 cookie 或信任请求体里的角色字段。
- 能力调用必须显式指定提供方；不要直接读取另一个插件的数据库、日志或私有状态。路径输入要限制在明确根目录，返回值只投影必要字段。跨窗口消息要核对来源、活动页面和票据；迟到或过期回包必须丢弃。
- 插件是可执行程序，独立进程不是安全沙箱；只加载可信源码。

## 运行隔离测试

在源码根目录执行下列离线回归。插件管理测试会将上面的两个文件复制到临时目录，验证 API 2 示例和 API 1 的 `hello` 能加载、调用、重载和关闭。

```powershell
python -I -B -X utf8 tests/offline.py tests/test_static_gates.py
python -I -B -X utf8 tests/offline.py tests/test_plugin_management.py
python -I -B -X utf8 tests/offline.py tests/test_merged_host.py
python -I -B -X utf8 tests/offline.py --plugin-discovery
python -I -B -X utf8 tests/offline.py --plugin-reverse
node --test tests/plugin-manage-ui.test.cjs
```

发布回归 `tests/run_release.py` 先分进程运行各模块，再用同一解释器按正序和逆序运行全部 `test_plugin*.py`，两轮都必须通过，测试总数只统计一次。测试夹具在模块或用例启动时创建临时应用，并在对应的清理阶段恢复环境变量、导入路径和宿主模块。

## 测量性能变化

要比较宿主开销，可在同一台机器的两个版本上使用同一份 `tests/bench_plugin_bus.py`，运行 `python -I -B -X utf8 tests/offline.py tests/bench_plugin_bus.py`。脚本在临时副本中注册探针，分别测量命中、未命中、指定提供方的简单调用和生成目录的耗时。每项报告七轮的中位数，单位为微秒。结果只反映本机宿主开销，不包含联网或模型推理时间，也不作为 CI 通过条件。

做性能改动前用同样的流程测一次基线。记录解释器、相同输入规模、冷启动或热缓存、重复次数和计量单位。对比优化前后的实测耗时和内存，保留波动范围。图库应分别测首次载入、快照命中、目录变化和切图，节点应分开测拖图预览与工作流执行。若只模拟了服务，报告模拟场景和实际测量项。断言通过或代码行数变化都无法替代实测结果。

## 管理公开文件和数据

可选插件在自己的仓库目录登记包内容及专属测试。仅内置模块和通用宿主测试在 `tools/source_release.py` 的 `PLUGINS` 和 `GROUPS` 登记随包文件，执行 `python -I -B -X utf8 tools/source_release.py --check`。测试用临时实例和合成素材。发布材料按允许清单逐项收集，截图先人工检查内容再登记摘要。配置、用户目录、原图、账号、真实日志、会话、队列和运行缓存都应排除。[发行检查](release.md)

输出给 API、网关、日志和报告的字段各自按用途列出，嵌套对象也要投影。若新增能力需要给本机助手使用，单独核对提供方、输入验证、输出投影、确认要求与权限拒绝测试。[Agent 协议](agent-gateway.md)

## 插件管理可选字段

`manifest.json` 除最小清单外还支持以下可选字段（设置页「插件管理」使用，详见[插件管理维护表](plugin-management.md)）：

- `description`：功能简介字符串；列表显示前 80 字符摘要，详情显示最多 300 字符；非字符串按空处理。
- `homepage`：插件库或项目页链接；仅允许 `http://` 或 `https://`、不含用户名密码、无空白和控制字符、长度不超过 300，否则忽略。
- `group` 为历史字段。核心分组与执行身份由宿主发行清单决定。
- `author`：可选作者名，最多 80 字符。

## 声明跨插件联动

在**调用方**的 `manifest.json` 中按操作添加可选的 `uses` 数组。下面的清单片段声明两种联动，第一项通过能力读取画风，第二项直接访问入库插件的 HTTP 路由。

```json
{
  "uses": [
    {"provider": "intake", "capability": "asset.source", "operation": "读取画风"},
    {"provider": "intake", "operation": "从图库导入图片"}
  ]
}
```

- `provider` 和 `operation` 必填。前者是提供方插件 ID，后者描述用户会失去的操作，清理后最多显示 80 个字符。
- 调用能力时填写完整的 `capability` 名称，最长 128 个字符。直接使用插件路由时可省略，宿主只检查提供方是否已加载。
- 宿主读取前 64 项，忽略格式错误、重复或指向自己的声明。声明用于管理页提示，不影响启动顺序，也不授予调用权限。

调用时仍须指定提供方。遇到 `capability_not_found` 时保留其他操作。核心提供方引导到插件管理的「诊断」，可选提供方按实际状态提示启用、装回或重试。用隔离副本模拟核心缺失，或关闭再启用可选提供方，检查功能恢复、同名能力仍选中指定提供方、路由和按钮只出现一次。

## 随包同进程模块的设置、任务、事件与诊断

以下为受信任同进程模块的宿主接口。第三方进程可用的子集及其权限见[进程 SDK](workers.md)。

- **声明式设置（K-08）**：`manifest.json` 可选 `settings` 数组；每项字段 `id/label/type/default/description/placeholder/options/min/max/step/integer/order/required/optional/warning/showWhen`，`type` 支持 `boolean/string/number/select/path/text/port`。设置保存在 `.state/plugin_settings/<id>.json`（不写 `config.json`）；插件内用 `ctx.settings.get(key)` / `get_all()` / `set(values)` / `on_change(fn)`。非法 schema 在加载时拒绝并进入诊断。
- **权限声明与门面（K-09）**：可选 `permissions` 字段；支持 `fs`（`read`/`write` 列表）、`http`（`https://host[:port]` 精确来源白名单）、`git`、`python`、`shell`、`storage`、`system`、`metrics`、`gallery`。新插件与第三方插件应显式声明，并通过 `ctx.facade.fs_read_bytes/fs_write/http_request/http_get_json/python_run/git/metrics/open_terminal/open_folder` 调用受控能力；未声明时高风险门面被拒绝并记入日志。兼容范围以 `permissions.py` 的 `TRUSTED_BUILTINS` 为准。门面只校验经它发起的调用。
- **任务与下载（K-06/K-05）**：`ctx.run_task(title, fn, cancellable=True)` 返回任务快照，`fn(handle)` 可调用 `handle.update(detail="…", progress=0..100)`、`handle.check_cancel()`、`handle.bind_process(proc)`；`ctx.enqueue_download(url, target_dir, filename, expected_sha256=…)` 只允许写入模型目录白名单，支持断点、暂停/继续/取消与校验。
- **服务与事件（K-11）**：`ctx.provide_service(name, obj)`、`ctx.consume_service(name, provider_plugin=None)`、`ctx.list_services()`；`ctx.emit("pluginId:event", payload)`（事件名必须以本插件 id 为前缀）与 `ctx.on("otherPlugin:event", fn)`，插件退役/重载时自动清理订阅与提供。
- **UI 贡献点（K-23）**：manifest 可选 `ui: {"titlebar":[{id,label,url,title?,order?}], "status":[...]}` 或运行期 `ctx.register_ui_slot(kind, item)`（`url` 只能指向 `/plugin/<id>/...`）；`ctx.register_drop({id,label,accept,url})` 登记拖入规则，`accept` 支持扩展名（`.json`）与 MIME（`text/plain`、`image/*`），`url` 必须属于 `/api/<id>/`。
- **本地插件包（K-21）**：`POST /api/plugins/install-local`（仅本机管理员；`{archive_base64, confirm:true, upgrade?:true}`）与 `POST /api/plugins/rollback`（`{id, confirm:true}`）；zip 需根目录含 `manifest.json`，严格拒绝链接/特殊文件/重复名/越界/超限，预装内置插件不可覆盖；已通过校验但加载失败时自动撤销安装或回滚上一版。
- **路由权限装饰**：对敏感插件路由设置 `handler.local_browser_only = True`（要求本机回环来源与同源浏览器请求）仍是最低要求；按接口所约定的确认字段核对写入意图，耗时操作使用 `ctx.run_task` 并提供进度和取消处理。
- **诊断**：`ctx.log(msg)` 写入每插件 300 条环形日志（自动脱敏凭据）；`GET /api/plugins/logs`、`POST /api/plugins/logs/clear`、`GET /api/plugins/diagnostics`、`POST /api/plugins/reload` 仅限本机管理员。
