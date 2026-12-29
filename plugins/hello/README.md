# Hello · 验证 API 1 插件

在开发副本根目录运行两次命令，观察同一实例的 `calls` 计数逐次增加。命令会写插件存储。

```powershell
python -I -B -X utf8 py/main.py hello --name demo
```

登录该副本后访问同源的 `GET /api/hello`，检查 `plugin`、`calls` 和 `message`。该路由只读取计数。入口还示范了 `register_static`、`before_run` 和 `after_run`。在插件管理页关闭后，原路由应退出注册，重新启用后可再次查询。

新插件请从[开发指南](../../docs/plugin-dev.md)的 API 2 `textsize` 示例开始。子目录 `wordstats` 是[独立进程示例](../../docs/workers.md)，宿主只自动发现顶层插件。
