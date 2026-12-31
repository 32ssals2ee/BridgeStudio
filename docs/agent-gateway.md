# Agent 标准流协议 v1

在应用根启动可信本机进程。网关通过标准输入输出交换 UTF-8 JSON。Windows 入口优先使用包内运行时，源码环境可直接执行 `python -I -B -X utf8 plugins/agent_gateway/plugin.py --help`。去掉 `--help` 后即可读取请求。

## 从清单到调用

```powershell
.\bin\agent.cmd --help
.\bin\agent.cmd --list
'{"id":"plugins-1","op":"call","provider":"meta","name":"system.plugins","payload":{}}' | .\bin\agent.cmd
```

1. `help` 查看协议与限制，`list` 返回 `data.providers` 和 `data.capabilities`。这两种请求仅带 `id` 与 `op`。按 `provider`、`name` 匹配提供方与能力，检查 `exposed`、`access`、`scope`、`admin_only` 和 `confirm_required`。`inputs` 中的 `!` 表示必填。
2. `call` 指定提供方、能力名和声明允许的 `payload`。策略白名单控制具体组合，返回值按字段过滤。写入 `write`、提交 `submit`、取消 `cancel` 和外发 `outbound` 都要求逐条在请求顶层设置布尔值 `"confirm":true`。权限和授权范围仍由实际调用决定。
3. 收到响应先匹配 `id`。成功时 `ok=true`、`error=null`，核对 `data.provider`、`data.name` 和 `data.result`。预检继续看 `valid`、`errors` 与 `warnings`，提交继续查任务编号。失败读取 `error.code` 和 `error.hint`。

## 后台批次接管与查询

可信本机程序通过独立标准流调用 `batch.accept`。先确认整批有序任务，分配一个可持久保存的 `operation_id`，将 `target` 填为当前回环实例的 ID。下例假设实例为 `local`，已注册的 `moss` 工作流支持 `seed`。每个任务提供 `workflow`、`params`，可附 `draw` 抽取结果。引用已保存草稿时一起填写 `draft_id` 和 `revision`。执行图由宿主根据已注册的工作流构建。

```jsonl
{"id":"submit","op":"call","provider":"batch","name":"batch.accept","confirm":true,"payload":{"operation_id":"op1","target":"local","items":[{"workflow":"moss","params":{"seed":101}}]}}
{"id":"check","op":"call","provider":"batch","name":"batch.get","payload":{"operation_id":"op1"}}
```

`accepted` 表示整批已持久化，后台服务运行时负责投递。标准流进程退出后，仍可凭原 `operation_id` 在原实例查询。`data.result` 返回批次标识、状态、暂停及取消请求、结束标志、状态计数、`progress.total` 与 `progress.done`，以及每项的 `job_id`、状态、取消请求和已知的 `prompt_id`。`receipt_unknown` 表示回执待核对，保留原批次，避免再次投递。

接管响应丢失时先调用 `batch.get`。核实需要重试后，沿用原操作 ID 和完整输入可取回同一批次。`batch_busy` 时稍后再查，`batch_not_found` 时核对操作 ID，`operation_conflict` 时核对原输入。每次调用都会重新校验实例和上游地址，遇到 `target_changed` 请切回原实例及地址。旧 `batch.list` 查询旧批量出图记录。

## 受限会话与风格迭代

在本机「创作 → 创作台」选定工作流，在底栏选择「固定种子」，再点「风格迭代与 Agent」。也可打开「创作 → 测试中心 → 随机搭配」，填写画面描述后点「AI 迭代」，带入已选工作流、测试草稿和一张风格参考图。反向提示词留空会清空工作流对应字段，批次或历史中省略的参数沿用工作流默认值。打开后先核对实例、工作流版本、模型、参考图和种子，评分用的参考图可在本机预览或更换。

勾选 1 至 8 个允许调整的参数，可选原生文本编码器的提示词、采样参数、原生 LoRA 文件或双权重。勾选文件时逐槽填写 1 至 12 个可替换的相对文件名，每行一个，按 ComfyUI 中的名称填写。模型或 Agent 只能从该槽的原文件和候选列表中选择。首轮按原稿生成，后续每轮调整一项。每次授权允许提交 1 至 12 个任务，有效期一小时。仅支持本机回环 ComfyUI。

- **风格迭代**。在创作中心配置的兼容接口中选一个支持看图的模型，再选参考图并填写目标。本机绑定的 Agent 只处理文字。确认发送后，视觉模型每轮收到参考图与本轮首张正式输出的并排缩略图、目标、已勾选的参数和评分序列。达到目标、用完额度或连续三轮未提高时结束。点「查看参数和任务号」可复查最佳轮。关闭面板会停止推进，重开后按「继续」，刷新页面后需重选参考图和模型。
- **外部 Agent**。确认后复制一次性显示的密钥。为受信任的本机程序单独启动 `bin/agent.cmd --session`，通过标准输入逐行发送 JSON。每行带 id 和 key。该进程只接受下列三种操作，按已确认的范围和额度运行。

| op | 参数 | 返回与操作 |
|---|---|---|
| `status` | 无 | 读取 fields、limit、paused、finished、rows。fields 只含授权字段，文件候选在 choices 中。 |
| `submit` | round 从 1 开始递增 | 首轮只填 round。后续另带 `change` 对象，按 fields 提供 key 和新的 value。 |
| `image` | 已提交的 round | pending 时稍后再查，ready 时读取 jpeg 的 Base64 缩略图。查到 ready 方可提交下一轮。 |

以下各行需依次发送，`KEY` 在进程内替换成获授权的密钥。每步核对 `ok` 与 `data`。示例第二轮要求 `status` 返回的 `fields` 含 `3.steps`，当前值与 18 不同，额度至少两轮，且上一轮的 `image` 已返回 `ready`。

```jsonl
{"id":"check","op":"status","key":"KEY"}
{"id":"baseline","op":"submit","key":"KEY","round":1}
{"id":"first-output","op":"image","key":"KEY","round":1}
{"id":"candidate","op":"submit","key":"KEY","round":2,"change":{"key":"3.steps","value":18}}
```

实例切换或工作流版本变化后须重新授权。暂停期间外部进程可查 `status`，恢复后可继续取图和提交。撤销或签发新密钥后旧密钥失效，已入队的任务仍可在任务中心查看。提交超时、任务号重复或回执标为 `unknown` 时先查状态和任务中心。每轮在向 ComfyUI 发送前占用一次额度，重复提交同一轮会被拒绝。会话草稿、参数与评价存放在本机状态目录，撤销、替换或过期后下次访问时清除。

## 帧、批次与限制

| 模式 | 输入 | 响应 |
|---|---|---|
| 单次 | 一个 JSON 对象，写完关闭标准输入 | 一个对象 |
| 数组 | 同一帧 1 至 32 条，批内 ID 唯一 | 按次序逐项执行并返回数组，单项失败后其他项仍可能生效 |
| `--jsonl` | 每行一个对象，每进程最多 4,096 行 | 每行一条并刷新输出，逐行读取 |

单帧输入最多 256 KiB，响应最多 128 KiB，数组整包共用上限。ID 可用 1 至 64 个字母、数字、下划线、点、冒号或连字符，或绝对值不超过 `2^53-1` 的整数。建议使用无私人信息的短字符串。

`payload` 深度上限 10，总节点数最多 4,096，单对象最多 128 个键，单数组最多 256 项，单段文本最多 32,768 字符。特定能力有更小限制，例如 `annotations.translate` 正文最多 6,000 字符。命令正常返回 0，请求错误返回 1，命令行参数错误返回 2。数组和 JSONL 需分别检查每项。

## 网络与创作建议

`read` 描述操作类型，查询队列或预检可能联网。需要 ComfyUI 的能力仅接受当前实例的本机回环上游。翻译会把选定正文交给外部服务。素材中心的标签可以通过本机面板或 `.\bin\comfyctl.cmd tag_library search coat --limit 8` 查询。

`creative_studio` 提供 `creative.catalog` 和 `creative.page` 读取目录与页面。`creative.suggest` 仅建立待审建议，提交 `id`、`section`、`original` 和 `text`，附顶层确认。锁定段和过期原文会被拒绝。采纳、模型调用和页面出图在创作面板完成。[创作中心示例](../plugins/creative_studio/README.md)

## 错误与恢复

| `error.code` | 处理 |
|---|---|
| `invalid_json`、`duplicate_id` | 核对 UTF-8、重复键、数组 ID 与消息结构。 |
| `bad_param`、`input_too_large` | 对照清单检查必填输入、类型、长度和帧大小，拆分查询。 |
| `capability_not_exposed`、`capability_not_found` | 前者是策略未开放，后者检查目标插件和能力注册。 |
| `confirmation_required`、`forbidden`、`not_local` | 检查实际授权、顶层确认、角色和目标服务。 |
| `gateway_unavailable` | 检查包根、运行时、入口插件和加载错误。 |
| `output_too_large`、`invalid_result`、`capability_failed` | 读取可缩小页；写入可能已经生效，先核对原记录。 |
| `comfy_timeout`、`uncertain` | 标记结果未知，按 `prompt_id`、时间和工作流查原任务。 |

网关调用者和插件代码应受信任。公开报告只列最少的错误码和阶段，保留实际请求及响应在受控环境内。
