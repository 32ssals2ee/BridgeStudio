# 独立进程插件

容易阻塞、崩溃或需要隔离依赖的功能可用 API 2 的 `"execution":"process"`。进程插件通过可序列化的 JSON 能力和路由交互。只传必要的小对象，文件句柄、数据库连接和宿主回调保留在各自进程。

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
| `max_failures` | 连续失败默认 3 次，范围 1 至 100 | 3 |

## 恢复与对账

- `worker_busy` 先查活跃槽数和插件状态。`worker_timeout` 区分启动与调用阶段。`worker_disabled` 核对是否已卸载或达到连续失败阈值。`worker_changed` 需要重新发现变更后的注册信息。
- 修正原因后，本机管理员可在空闲时调用 `POST /api/meta/restart-worker`，正文为 `{"plugin":"wordstats"}`。核对 `reset` 后重试只读样本。接口沿用会话和来源校验。
- 进程重启可丢失内存状态。涉及外部写入时先按业务编号查询或去重。独立进程仍受当前系统身份控制，CPU、内存及子进程树需另行管理。[插件诊断](plugin-management.md)
