# Hello · API 1 兼容示例

`hello` 演示兼容 API 1 的命令、路由、钩子和插件存储。运行 `python -I -B -X utf8 py/main.py hello --name demo` 会增加本实例的调用计数；`GET /api/hello` 可读取状态。它不是无状态命令。

新插件请从[开发指南](../../docs/plugin-dev.md)复制 API 2 的 `textsize` 清单和入口。子目录 `wordstats` 演示独立进程，统计按逗号或换行拆分的文本。宿主不会自动加载该子目录。
