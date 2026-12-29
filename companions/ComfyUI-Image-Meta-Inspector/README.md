# Image Meta Inspector 3.8 · 保存与读图

**只想看收到的图？** 打开 BridgeStudio → 画风档案库 → 选择文件，选未压缩转发的 PNG 原文件。解析不等于入库，核对后再选库确认。不需要安装 ComfyUI 节点。

**在 ComfyUI 里用？** 一个组件提供两个节点。安装后双击画布搜索 `BridgeStudio`：

- **新图**：将「保存图像 · BridgeStudio」接到 VAE 解码后，默认只留普通图。需要分享再选「普通 + 加密」。
- **已有图**：在 `Image Meta Inspector` 选普通 ComfyUI PNG，点「下载加密源文件」；选加密 PNG 则自动解密，点「查看只读配方」。本地保存和读取无需配置 Studio 连接。

拖图、粘贴或切换图片时，面板只读提示词、LoRA 名称与权重、采样参数等元数据。预览中的 LoRA 路径取自图片。

执行工作流时，节点按图片引用核对 ComfyUI 本地的 LoRA 和底模。原有工作流可直接运行。第 6 项「LoRA 串(路径)」优先使用本地相对路径，第 11 项「缺失模型」逐行列出缺项，第 12 项「完整报告」包含核对结果与路径。清单读取失败时，请查看报告中的解析备注。

在 BridgeStudio 图库解析或扫描入库时，系统会用 Studio 的清单核对已启用的 LoRA。有缺项时仍可确认入库。

### 安装到 ComfyUI

将仓库 `companions/ComfyUI-Image-Meta-Inspector` 整个目录复制到 ComfyUI 的 `custom_nodes`。加密与解密需要在运行该 ComfyUI 的 Python 环境安装 `cryptography`，例如在该环境执行 `python -m pip install cryptography`。仅更新 Studio 不会更新外部节点。

已有同名安装先备份，保持 Python 文件与 `web` 子目录同版，避免同时加载两个副本。保存工作后在空闲时重启该实例，刷新画布。若搜索别名不可用，请分别搜索 `Image Meta Inspector` 和 `保存图像 · BridgeStudio`。

本组件为 Bridge Studio 项目原创并随仓库分发，遵循仓库根目录的 [CC BY-NC 4.0 许可](../../LICENSE)：独立转发时请保留署名 **LeafOwO**、来源仓库链接 `https://github.com/LeafOwO/BridgeStudio`、许可链接与修改说明；禁止商业使用。

选择图片后可解析元数据并在本地分类。可粘贴或拖入图片直接作为输入，也可复制当前原图；解析支持 MOSS Layout / Flux3 / Ideogram4 等自定义提示词节点的离线还原、结构化布局 JSON 保留、`widgets_values_named` 工作流和常见 LoRA 加载器与栈字段。点「打开 Studio」优先唤起当前实例的桌面窗口，没有窗口时用系统浏览器打开画风档案库。新版 Studio 仅监听回环且启用本机自动登录时无需填写令牌。显式关闭自动登录或开放网络监听时仍需验证。连接后先临时扫描，核对图片和目标集合，再明确确认写入。切换图片后重新扫描，不沿用旧的确认结果。连不上时先检查实例、端口、登录和 `intake` 插件状态；不要把访问令牌存进共享工作流。节点面板路由默认只接受本机回环同源请求，Studio 地址也限制为本机回环（如确需局域网可在受控环境设置 `IMAGE_META_INSPECTOR_ALLOW_REMOTE=1` 并自行加访问控制）。

### 保存图像 · BridgeStudio（BridgeStudioSaveImage）

将 VAE 解码或分块解码的 IMAGE 接到本节点，不必再并联原生 SaveImage。新节点默认只保存「普通源文件」。可选「加密源文件」或「普通 + 加密」，已有工作流沿用已选模式。无需连接 Studio。选择「普通 + 加密」时一次采样、每张保存两份，预览加密版。例：前缀 `album/画稿` → `output/album/画稿_00001_.png` 和 `output/album/BridgeStudio/画稿_00001_encrypted.png`。支持 `%batch_num%`，已有文件不覆盖。BridgeStudio 子目录专供加密版。

只分享 `_encrypted.png`。加密只认当前图像可追溯到唯一活动采样器的生成配方，不读取 LoadImage 文件里的配方；旧图请用读图节点。禁用元数据、无法确认来源或超出协议限制时，仅加密模式不写普通图；双份模式保留普通图（禁用元数据时不附配方），从失败张起停止加密，批次结束报错并列出数量。磁盘或目录错误会中断保存。

### BridgeShare v0.3.1 · 源文件加密

节点从上到下分为本地读图、源文件下载和 BridgeStudio。前两项不要求连接 Studio 服务；只有使用资源库功能才需要配置连接。

BS03/04 需要在 ComfyUI 所用 Python 环境安装 `cryptography`（实测 46.0.3、49.0.0）。在本机同源页面选择 `input` 内的 ComfyUI PNG（含 `prompt`，`workflow` 可选；8 位 RGB/RGBA、最多 8 MiB、16,000,000 像素）。「下载普通源文件」原样保存，包含全部原有元数据。「下载加密源文件」把 NL 正向词或完整 JSON（含全部内嵌字段）写入公开文本字段，其余配方用仓库共享密钥加密。预览取自原图，不使用粘贴或面板改写内容。点击直接下载，不覆盖、不上传；可单独点「预览配方」核对内容。仅支持唯一活动采样器且能追踪提示词的原图。选入 BS03/04 自动解密，BS01/02 标为旧版，均可只读查看，不执行工作流。详见[协议与版本记录](../../docs/bridge-share.md)。

**分享文件会公开整个配方，不只是提示词。** 任何人都能读取负向词、模型、节点输入、工作流及其中的备注等隐私。自动检查会拦截部分路径、网址和凭据，但不能替代人工审核；不确定就取消。格式校验不证明作者身份，也不意味着工作流可信。

更新 Studio 不会改动已安装的节点。维护时同时更新 Python 和前端，保留注册名、输出顺序以及旧工作流可读取的字段。
