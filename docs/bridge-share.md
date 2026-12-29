# BridgeShare · 源文件下载与加密

**这是公开仓库共享密钥，不是保密交付。** 普通 PNG 文本工具只看到提示词（NL 正向或完整 JSON）。任何拿到仓库的人都能解密，也可以重新封装，所以校验通过不等于作者可信。不要放入私人密钥、账号信息或不愿公开的节点。请遵守作品、依赖和仓库许可。

## 第一次试用：从保存到找回

1. **生成时保存**：安装[ComfyUI 保存与读图节点](../companions/ComfyUI-Image-Meta-Inspector/README.md)，将「保存图像 · BridgeStudio」接到 VAE 解码后。默认只保存普通 PNG；改选「普通 + 加密」可同时留档和分享。已有普通 ComfyUI PNG 则直接在 Image Meta Inspector 里点「下载加密源文件」，不用重新生成。
2. **发送原文件**：双份保存时，选择同级 `BridgeStudio` 子目录里以 `_encrypted.png` 结尾的那份。不要发普通留档，也不要用截图或清除元数据的副本。普通文本工具应只显示 NL 正向词或完整 JSON。
3. **接收并核对**：直接在 Studio 的画风档案库选择 PNG，核对提示词、LoRA 权重和种子。也可在 ComfyUI 的 Image Meta Inspector 选同一文件，看到「已解密」后点「查看只读配方」。不自动运行工作流。
4. **按需入库**：选择目标库、加一个便于查找的资源标签，确认入库后到「资源库」按标签检索并打开核对。节点扫描若被拒绝，改用本机 Studio 面板选文件，不必修改访问权限。

## 本地版本记录

| Git 标签 | 图片协议 | 变更 |
| --- | --- | --- |
| BS-v0.3.1 | 写 BS03/04，读 BS01–04 | 新节点默认只保存普通源文件，保留已有工作流的选择 |
| BS-v0.3.0 | 写 BS03/04，读 BS01–04 | 新增独立保存节点，默认双份、来源检查与批量保存 |
| BS-v0.2.3 | 写 BS03/04，读 BS01–04 | 读图、源文件下载、BridgeStudio 分区，连接状态独立显示 |
| BS-v0.2.2 | 写 BS03/04，读 BS01–04 | JSON 单页、NL 双页；拒绝不确定分支和已置零的提示词 |
| BS-v0.2.1 | 写 BS03，读 BS01–03 | 本地一键下载，独立预览配方，不触发发布 |
| BS-v0.2.0 | 写 BS03，读 BS01–03 | 普通/加密双下载、自动解密标记、仓库密钥 BSKEY001、便携依赖锁 |
| BS-v0.1.1 | 写 BS02，读 BS01–02 | 拒绝推测正向、多采样器误配、超长正向和可能改变显示的色彩信息 |
| BS-v0.1.0 | 写 BS02，读 BS01–02 | 公开正向、完整配方预览、采集读取 |

上游 BridgeStudio 0.21.8 和 Inspector 3.7 的版本独立保留。应用版本变化不要求换协议；换密钥时新增唯一 8 字节标识并保留旧键，禁止复用标识替换旧值。分支自定义密钥请使用独立标识。没有远程取钥或密码尝试。

## 操作

识别到有效的 JSON 对象或数组时，只展示「提示词」。完整 JSON 内的所有字段都会明文保留，包括内嵌的 negative 或 LoRA 等内容。BS04 需 v0.2.2 或更高版本解密，旧 BS03 图片无需重新导出。NL 仍显示正负两个分页。节点输出顺序及采集内部字段保持兼容。

在 [Image Meta Inspector](../companions/ComfyUI-Image-Meta-Inspector/README.md) 中选择带 ComfyUI API `prompt` 的普通 PNG。独立节点需在 ComfyUI 的 Python 环境安装 `cryptography`（实测 46.0.3、49.0.0），升级后重启该实例并刷新页面。旧版便携运行时未包含此依赖，须使用新版。缺少依赖时不降级写明文。

- **下载普通源文件**：原始字节，包含原有元数据；不做隐私清理。
- **下载加密源文件**：点击直接下载新 PNG。对外发送前可单独点「预览配方」，核对断开节点、备注、资源名和自定义输入。不覆盖原图，不自动上传，不执行工作流。导出时也会检查嵌套 JSON 中的常见敏感字段，但不能保证识别所有隐私。普通图转分享时，必须有可识别的保存节点，且所有保存和预览输出都能追溯到同一活动采样器和实际提示词。若不同分支的图像来源无法确认，请回到原工作流，直接在目标分支用 BridgeStudio 保存节点导出。公开词最多 16,384 字符。仅有草稿、推测词或 UI 工作流不支持加密。
- 已封装的图自动解析，只读查看配方。BS01/02 不是加密图。原图没有画布工作流时只还原 API 图。不要运行来源不明的工作流。
- 手动收图可传 PNG 原图或文件；QQ 自动采集仅筛选图片消息，不采附件，跳过长边不超过 768 像素的图，另有图结构和元数据限制。截图、压缩、转码或清除元数据可能导致无法还原。

## 线格式

- 单帧 8 位 RGB/RGBA PNG，最多 16,000,000 像素、8 MiB、8192 块。源 `prompt` 和可选 `workflow` 为 JSON 对象，接受 tEXt、zTXt、iTXt。透明键、动画、ICC、显式色彩标记（如 gAMA、sRGB）、EXIF 等不支持。加密导出保留 IHDR、连续 IDAT、IEND，不重编码像素。
- IHDR 后、首个 IDAT 前存一个未压缩 iTXt（NL 为 `Positive Prompt`，JSON 为 `Prompt`，空语言及翻译关键字，UTF-8）及一个 `brSg` 块。不另写明文负向、LoRA、`prompt`、`workflow` 或 `parameters`。
- `brSg` 负载：`BS03` 或 `BS04`（ASCII 4 字节）+ `key_id`（8 字节）+ 每次新生成的随机 nonce（12 字节）+ 密文 + GCM 标签（16 字节）。AES-256-GCM 的附加认证数据为前述 24 字节头 + 原始 IHDR 数据 13 字节 + 提示词 UTF-8 字节。密文对应单个 zlib 流；先验证再解压。负载 ≤ 1 MiB，展开 ≤ 2 MiB。未知标识、标签错误、拼接流或数据不一致均拒绝。
- UTF-8 JSON：`prompt` 完整 API 图、`workflow` UI 图或 null、`pixels` 逐行 RGB/RGBA 原始字节 SHA-256 小写十六进制、`ihdr` 13 字节头数据的小写十六进制、BS03 的 `positive` 或 BS04 的 `prompt_text` 与公开提示词完全相同。节点最多 2048 个，拒绝重复键。
- 兼容 BS02：版本 + 原始 JSON 的 SHA-256（32 字节）+ zlib 流。BS01 结构相似但 JSON 只有 `prompt`、`workflow`、`pixels`，公开正向须匹配一个 CLIPTextEncode 文本。

主实现 [agentbridge](../py/agentbridge/bridge_share.py) 与[节点副本](../companions/ComfyUI-Image-Meta-Inspector/bridge_share.py) 同步分发，测试检查一致性。运行 `python -I -B -X utf8 tests/run_release.py` 进行完整离线回归。
