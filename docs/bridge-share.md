# BridgeShare：用一张 PNG 交流配方

这是公开格式，不是加密、访问控制、数字签名或作者认证。普通 PNG 文本查看器能读到正向词；任何实现本协议的软件都能读出压缩块的**全部**内容。无需登录、密钥或联网。使用者仍需遵守作品和模型许可。

## 使用

在 [Image Meta Inspector](../companions/ComfyUI-Image-Meta-Inspector/README.md) 选择带 ComfyUI API `prompt` 的原始 PNG。点击「社区配方」，检查完整内容，确认后下载新文件。不会替换原图。不支持只含 UI 工作流、截图、私有加密图或再次封装社区图。原图没有 `workflow` 时只保留 API 图，不虚构画布布局。

已分享的 PNG 可通过同一个「社区配方」按钮只读查看完整图数据。新版节点安装后需重启 ComfyUI 并刷新页面。当前只导出可从唯一活动采样器追踪到正向词的图；多采样器、仅有推测文本或编辑器草稿的图仍能本地查看，但不支持导出。公开正向词上限为 16,384 字符；采集还受图结构和总元数据等限制。

**先审再发。** 包括断开的节点、备注、提示词、资源名和自定义节点输入。常见凭据、网址或本机路径会阻止导出，但自动检查不能保证识别所有隐私信息。请在源工作流清理后再试。不要把不可信配方直接运行。导入社区图片只做解析，不会安装节点、访问图内网址、执行任务或自动写入库。

手动收图可发送 PNG 原图或文件附件。QQ 自动采集仅筛选图片消息，不采文件附件，且跳过长边不超过 768 像素的图。避免截图、转码或清洗元数据。若保留正向词但丢失社区块，无法据此还原原配方。QQ 不同客户端与中转服务可能有不同表现。

## 线格式

- 单帧 PNG，8 位 RGB 或 RGBA，最多 16,000,000 像素、8 MiB、8192 块。只保留 IHDR、IDAT、IEND；不重新编码像素。源图的透明键、动画、ICC、显式色彩标记（如 gAMA、sRGB）、EXIF 等不支持，其他附加信息不会复制。标准输入 `prompt` 和可选 `workflow` 均为 JSON 对象，接受 tEXt、zTXt、iTXt。
- 导出在 IHDR 后、首个 IDAT 前放置一个未压缩 iTXt（关键字 `Positive Prompt`，语言和翻译关键字为空，UTF-8）及一个私有辅助块 `brSg`。不写明文 `prompt`、`workflow`、`parameters`、负向或 LoRA 表。
- `brSg` 数据 = ASCII `BS02`（4 字节）+ 解压前所对应的原始 JSON 字节的 SHA-256（32 字节二进制）+ 单个 zlib 流。块负载 ≤ 1 MiB，展开 ≤ 2 MiB。校验 PNG CRC、数量、边界、流结束和 JSON 重复键。不得拼接第二条流。
- JSON 为 UTF-8：`prompt` 为完整 API 节点图，`workflow` 为 UI 图或 null，`pixels` 是逐行、无填充的 RGB/RGBA 字节 SHA-256 小写十六进制，`ihdr` 是 IHDR 13 字节的小写十六进制，`positive` 与公开正向词完全相同。节点上限 2048。摘要用于检测意外损坏，不证明数据来源。
- 兼容最初的 `BS01` RGB 试验图：只含 `prompt`、`workflow`、`pixels`，外部正向词须匹配图中一个 CLIPTextEncode 文本。未知版本、像素或摘要不一致不作为有效分享图。

## 开发验证

主实现位于 [agentbridge](../py/agentbridge/bridge_share.py)，[独立节点副本](../companions/ComfyUI-Image-Meta-Inspector/bridge_share.py) 随整个插件目录安装，不依赖 Studio 服务。修改时同步两份；离线测试检查一致性。`encode(raw, positive)` 返回新 PNG；`decode(raw)` 对普通图返回 None，对有效样本返回配方，对损坏的社区图抛出 ValueError。`as_tags` 将其交给已有解析器；不把整个图塞进可执行入口。

```sh
python -I -B -X utf8 tests/offline.py tests/test_bridge_share.py
python -I -B -X utf8 tests/run_release.py
```
