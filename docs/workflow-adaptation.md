# 工作流适配 · 从 ComfyUI 画布到可预检的参数表

在独立副本保留原始工作流和一份已知输入。先明确要保留的输出、分支和可编辑项。只需导入时可直接使用[工作流工具台](../plugins/toolflow/README.md)。需要调整第三方依赖或字段时，按下列顺序逐项验证。

## 识别格式并核对实际输出链

1. UI 画布通常包含 `nodes`、`links` 和 `definitions`。API 图按节点 ID 索引，每项含 `class_type` 和 `inputs`。UI 图先检查 `definitions.subgraphs`、旁路 `mode=4`、静音与路由状态。在 ComfyUI 打开目标分支，保存当前状态。
2. 从 `SaveImage` 或指定输出沿 VAE 解码回到采样器，分别追溯 `positive`、`negative`、`latent` 和 `model`。记录共享编码器、外接噪声、种子、LoRA 链和图像输入。多输出图要逐条检查。遇到选择器或阻断器时按启用状态核实，无法判明时保留原图并列出待确认节点。
3. 按类名检查 `nodes.py`、`comfy_extras/` 和官方模板。`properties.cnr_id == "comfy-core"` 可作线索，`/object_info/<Class>` 只表明目标实例注册了该类。列出第三方来源、实际输入及版本。
4. 最小文生图优先用核心节点。保留专用业务功能时，在描述文件列出依赖的包和用途。替换、折叠或移除节点时记录影响，例如自动增强、布局、共享种子或显存清理。对照改造前后的实际参数和输出。

## 工作流在 Bridge Studio 里由什么组成

- **描述文件** `workflows/<id>.json`：`id`、`name`、`description`、`api_file`、`prompt_slot`、`fields`、`defaults`、`checkpoint_hint` 等；可选 `api_variants` + `variant_field` + `default_variant` 表示多模式图，`api_file` 为默认图。
- **图形文件** `<id>.api.json`：ComfyUI **API 格式**，顶层是 `{"节点id": {"class_type": "...", "inputs": {...}}}`；多模式时另有 `api_variants` 指向的图形文件（命名如 `<id>.moss.api.json`，`load_all` 会自动跳过 `.api.` 文件不当作工作流描述）。
- **字段扩展属性**：`section` 面板分组、`choices: [{value,label}]` 带标签下拉、`hidden` 不显示、`advanced` 收进高级折叠、`variants: [...]` 只在对应模式生效、`targets: {模式: {node,input}}` 同一字段在不同模式写入不同节点、`virtual: true` 仅本地选路不写图（如 `run_mode`）。
- **目录优先级**：`workflows/_builtin/`（随包发布，升级会覆盖） < `workflows/`（用户层） < `workflows/custom/`（自定义覆盖层，优先级最高）。想改内置工作流时复制到 `custom/` 并保持同名 `id`，不要直接改 `_builtin` 里的文件。
- 内置工作流位于 `workflows/_builtin/`，当前随包提供 `moss`、`anima`、`krea2` 三个核心节点最小文生图工作流，以及 `mimi_moss_k2`（MIMI · MOSS+K2 日用整理版，去除个人 LoRA 信息，依赖 ComfyUI-KJNodes / ComfyUI-Easy-Use 并留下载地址）与 `mimi_moss_k2_native`（同功能全 ComfyUI 原生节点版，零自定义节点依赖）；设置向导和本机扫描会把它们作为「框架基础工作流」一并列出。

## 节点兼容目录与多模式工作流

- **节点兼容目录** `py/agentbridge/node_catalog.py` 随框架发布：登记第三方/前端/工具节点的来源包、`frontend`（不进入 API 图）、`hidden`（不当自动字段）、`output`（输出根）、`open_inputs` / `dynamic_inputs`（预检允许的动态输入）、`passthrough`（分析穿透）与 `zeroed`（条件置零）。目前已登记 MIMI 工作流涉及的 rgthree（Fast Groups Bypasser/Muter、Any Switch、Power Lora Loader、Image Comparer）、Easy-Use（anythingIndexSwitch、blocker、cleanGpuUsed）、ImpactInt、LoraManager、JoinStringMulti、ResolutionSelector、VRAMCleanup、SESQUI 等；新增第三方节点类型时优先在目录补充一条，而不是在各模块散落类名判断。
- **前端分组节点**：`Fast Groups Bypasser/Muter (rgthree)` 只控制画布上其他节点的 bypass/mute，转换时跳过；`resolve_link` 对 bypass 节点做同类型输入透传。导入前请在 ComfyUI 中把分组开关切到目标状态，转换结果反映当前状态。
- **输出可达性剪枝**：转换先从 `SaveImage`/`PreviewImage` 等输出节点反向收集可达节点，再生成 API 图；画布上孤立或被前端分组静音的辅助节点不会混入，也不会因其断链阻断导入。
- **分析器字段推断**：穿透 `ConditioningZeroOut`/`ConditioningCombine`/`VRAMCleanup`/`easy blocker` 等节点；经过 `ConditioningZeroOut` 的负向词标记 `zeroed` 并隐藏（不生成 `negative` 字段）；识别 `ResolutionSelector`（`aspect_ratio`/`megapixels`/`multiple`）、多采样阶段（`moss_`/`k2_` 前缀）、UNet/CLIP/VAE 加载器、保存前缀、门开关与活跃 LoRA 栈字段；被旁路/静音或内部编号节点写入 `prompts.hidden` 供面板统计。
- **多模式图**：`mimi_moss_k2` 与 `mimi_moss_k2_native` 都有 `dual`（双采）/`moss`（MOSS 单采）/`k2`（K2 单采）三张图，由虚拟字段 `run_mode` 选择；字段用 `variants` + `targets` 在不同模式指向对应采样器（如 `moss_steps` 双采指向节点 16、单采指向节点 555）。运行时 `registry.load_graph(spec, params)` 按所选变体加载图，`apply_values` 跳过非当前模式的默认值并拒绝显式传入的非当前模式字段。批量与工具台运行同样按变体加载。
- **内置 MIMI 的两份规范版**：`mimi_moss_k2` 保留 ComfyUI-KJNodes 的 `JoinStringMulti` 与 ComfyUI-Easy-Use 的 `easy cleanGpuUsed` / `easy blocker` 保存门，描述与 `custom_nodes` 中附带下载地址（https://github.com/kijai/ComfyUI-KJNodes 、https://github.com/yolain/ComfyUI-Easy-Use ）；`mimi_moss_k2_native` 去掉全部自定义节点（`StringConcatenate` 替换提示词拼接、直接保存、无显存清理门），只使用 `nodes` / `comfy_extras` 核心节点。两份都不含任何个人 LoRA 名称、权重或触发词。
## 按用途处理依赖

下表用于制作精简模板。对用户指定保留的功能，先检查能否通过核心节点表达同等行为。无法等价替换时保留依赖和专用变体，或在 `workflows/custom/` 单独维护。

| 情况 | 典型节点/来源 | 处理方式 | 注意 |
|---|---|---|---|
| 可替换为字面量或核心节点 | SeedNode、rgthree `Seed (rgthree)`、`PrimitiveStringMultiline`、`PrimitiveBoolean`、`Text Multiline`、`Int`、`PrimitiveInt`、`PrimitiveFloat` | 删除节点，把值写进下游节点的输入，或映射成 `seed`/`text`/`int`/`float` 字段 | 原来被连线占用的输入要先解除连线；不要让字段去覆盖一个仍被连线绑定的输入 |
| 可折叠为字段 | `ResolutionSelector`、`ComfyMathExpression`、`JoinStringMulti`、`StringConcatenate`、质量前缀拼接 | 直接改成 `width`/`height`（16 的倍数）或把前缀并入正向提示词字段；需要单独控制时拆成独立 `text` 字段 | 折叠后检查默认值是否与原始表达式结果一致 |
| 可选中单一分支 | `Fast Groups Bypasser`、`Switch any`、`ComfySwitchNode`、`BooleanBasic`、`rgthree Context`、`Context Big` | 直接按启用的分支重连；bypass/静音节点删除；Context 的内容直接接到下游输入 | 固定模式时只选实际生效的分支。需要切换模式时保留独立变体 |
| LoRA 栈 | `Lora Loader (LoraManager)`、各类 `*Lora*` 第三方加载器 | 基础工作流**不放 LoRA**；如需可选 LoRA，使用核心 `LoraLoader`/`LoraLoaderModelOnly` 链，或在 `fields` 中声明 `type: "loras"` 并确认落点可安全覆盖 | `loras` 字段会写入数组或触发原生加载链重建；多个 LoRA 节点、复杂权重或第三方前端节点不要硬套 |
| 只负责 UI/展示 | `PreviewImage`、`Image Comparer`、`PreviewAny`、`Note`、`MarkdownNote`、`BilingualPromptInspector`、翻译节点 | 只在确认不再需要此输出时移除 | `PreviewImage` 是核心预览节点。需保存原图时保留 `SaveImage`，预览可用任务输出与 `/api/job/file` |
| LLM / 翻译 / 随机提示词节点 | `llama_cpp_*`、`TextGenerate`、`AnimaV5RandomPrompt`、`BilingualPromptInspector` | 删除；正向提示词改为创作台输入 | 不要在基础工作流里调用模型或外部服务；提示词增强交给用户/AI 在提交前完成 |
| 性能/显存/加速补丁 | `VRAMCleanup`、`cleanGpuUsed`、`easy cleanGpuUsed`、`Spectrum`、`TeaCache`、SageAttention/加速器节点、`XB_*` | 基础工作流删除；这些是硬件/环境相关优化 | 需要极限优化时另建高级工作流并标明硬件前提 |
| 专用业务节点 | MOSS 布局/编辑器节点、Anima Wardrobe/人物规则节点、ControlNet/姿势/参考图特殊节点、视频合成包（VHS 等） | 不要塞进基础文生图；核心能力支持的参考图/视频字段才保留 | 只能作为明确依赖第三方或有输入素材要求的高级工作流；预检失败时不要反复重试，先列缺失节点 |

## 写入 fields 与 defaults

- **定位实际字面量**。沿连线找到持有原始值的节点。例如 `KSampler.seed` 若来自 SeedNode，应映射上游或先将目标改为字面量。移除 `ResolutionSelector` 后要补齐尺寸输入。旁路节点需按数据类型透传，删除后再查悬空引用。
- **检查主提示词**。`prompt_slot` 对应可编辑文本字段，通常是 `positive`。沿正向编码器追到实际文本源，可能经过字符串拼接或质量前缀。用已知短句检查最终图中哪个节点变化。置零的反向分支没有可写负向词。
- **定义字段**。`key` 使用 `^[A-Za-z_][A-Za-z0-9_]*$`，各键唯一。普通字段的 `node` 和 `input` 必须存在。模型下拉用 `type: "select"` 与 `lookup: [节点ID, 输入名]` 动态取值。参考图可分别映射 `LoadImage` 和 `LoadImageMask`；`RandomNoise` 直连 `SamplerCustomAdvanced` 时核实外接种子，共用来源只映射一次。
- **核对默认值**。基础模板的宽高用 `int`，步长 16；种子用 `seed`。模型、CLIP 类型、尺寸、批量、步数、CFG、SLG、采样器、调度器和反向词与对应模板对齐。`defaults` 的键须在 `fields` 内。公开描述、提示与文件名应排除私人路径和资源。

## 核对三个最小模板

下表记录随包模板的基准值。`EmptyFlux2LatentImage`、`SkipLayerGuidanceDiTSimple`、`ConditioningZeroOut` 和 `CLIPLoader` 的 `moss_image` / `krea2` 类型需要支持它们的 ComfyUI 核心版本。早期核对环境为 ComfyUI 0.42.0。遇到 `missing_node_type` 或 `bad_option` 时先查实际节点与下拉选项。

| id | 模型（官方文件名） | 采样设置 | 结构备注 |
|---|---|---|---|
| `moss` | `diffusion_models/moss_image_sft_int8_convrot.safetensors`；`text_encoders/qwen3.5_9b_w4a8_gptq.safetensors`（`moss_image`）；`vae/flux2-vae_small.safetensors` | `steps=25`、`cfg=2.5`、`er_sde`、`simple`、`denoise=1`；SLG `single_layers="22"`、`start=0`、`end=0.5`；1024×1024、batch 1 | `EmptyFlux2LatentImage` + `SkipLayerGuidanceDiTSimple`；正常推荐分辨率倍数为 16；官方更慢档为 50 步 / CFG 3 / euler |
| `anima` | `diffusion_models/anima-base-v1.0.safetensors`；`text_encoders/qwen_3_06b_base.safetensors`（`stable_diffusion`）；`vae/qwen_image_vae.safetensors` | `steps=30`、`cfg=4`、`er_sde`、`simple`、`denoise=1`；1024×1024、batch 1 | `EmptyLatentImage` + 双 `CLIPTextEncode`；负向默认质量词来自官方蓝图 |
| `krea2` | `diffusion_models/krea2_turbo_fp8_scaled.safetensors`；`text_encoders/qwen3vl_4b_fp8_scaled.safetensors`（`krea2`）；`vae/qwen_image_vae.safetensors` | `steps=8`、`cfg=1`、`euler`、`simple`、`denoise=1`；1024×1024、batch 1 | `EmptyLatentImage`；负向经 `ConditioningZeroOut` 复用正向条件（Turbo 不需要负向提示词）；蓝图里的可选 LoRA/提示词增强不进入基础版 |

模型文件名不同（例如本机使用 int8 版本或子目录放置）时：不要改内置默认值去迁就一台机器；在创作台对应模型下拉中选实际文件即可，或在 `workflows/custom/` 复制一份单独改默认值并注释清楚。

## 从离线检查到真实预检

1. 解析描述文件和每个变体，检查文件名、ID、`api_file`、`prompt_slot`、`fields`、`defaults` 及节点连接。比对输出根、隐含的重复加载器、已隐藏项和实际生效的分支。
2. 在项目根先离线查看字段。授权连接目标 ComfyUI 后，去掉 `--offline` 获取动态选项。下例使用临时参数文件，只做预检。

```powershell
.\bin\comfyctl.cmd wf show anima --offline
.\bin\comfyctl.cmd wf show anima
$sample = Join-Path $env:TEMP ('bridge-params-' + [guid]::NewGuid() + '.json')
Set-Content -LiteralPath $sample -Encoding utf8 -Value '{"positive":"smoke test"}'
.\bin\comfyctl.cmd wf validate anima --params-file $sample
```

在 Windows 使用 `--params-file` 可避免命令解释器处理引号的差异，另可使用 `--json-params`。实际模型名不同时用测试参数覆盖。对两个 MIMI 模板分别预检 `dual`、`moss` 和 `k2`，每次将参数文件替换为单个模式，例如 `{"run_mode":"moss"}`。

获得生成授权后，用较低步数与支持的尺寸跑一次小样，记录任务编号和结果。共享模板改动还需核对 `tests/test_builtin_workflows.py` 的节点、ID 和默认值断言，同步使用说明、变更记录与离线手册，再执行[发行检查](release.md)。

交接时列出输入格式、保留的节点包、变更及其语义、每个模式的预检结果、实跑范围和未验证项。原图、模型私有名称与参数文件留在隔离环境。
