# AstrBot 采集适配器 1.1.0

用于与 Studio 同机运行的 AstrBot `>=4.30.4,<5`，平台为 `aiocqhttp`。通过 AstrBot 的本地插件安装方式加载整个 `astrbot_plugin_studio_inbox` 目录，确认其中有 `main.py`、`bridge.py`、`_conf_schema.json` 和 `metadata.yaml`。

## 与 Studio 配对

在[群聊采集箱](../../plugins/qqinbox/README.md)打开「连接设置」，先生成专用密钥，再在 AstrBot 中逐项配置。

| 字段 | 要求 |
|---|---|
| `allowed_groups` | 与 Studio 允许群一致，1 至 64 项，完整十进制群号，无前导零或通配符。默认空列表，空值或格式错误时停用。 |
| `port` | 与采集箱一致，默认 18796，范围 1024 至 65535。连接地址固定为 `127.0.0.1`。 |
| `secret` | Studio 生成的 64 位小写十六进制专用密钥。留空时停用。管理员登录令牌单独保管。 |
| `cache_root` | 可留空，仅接收内存或内嵌图片。需要缓存时指定无链接的专用本机绝对目录，避免使用用户主目录。 |

保存后在 Studio 点「开启采集」，用允许群中新出现的测试文字核对待审箱。适配器只处理新事件，不发送聊天回复。停用时核对两端状态，按需轮换专用密钥。

## 核对事件版本

1.1.0 起，带签名的事件包含发送者数字 QQ 字段 `sender`，供黑名单与特别关心过滤。`text`、`image_b64` 和 `unavailable` 每条只带其中之一。旧接收器可能拒绝新增字段，请同时更新适配器和配套采集箱。

## 许可

本组件为 Bridge Studio 项目原创并随仓库分发，遵循仓库根目录的 [CC BY-NC 4.0 许可](../../LICENSE)：独立分发时请保留署名 **LeafOwO**、来源仓库链接 `https://github.com/LeafOwO/BridgeStudio`、许可链接与修改说明；禁止商业使用。
