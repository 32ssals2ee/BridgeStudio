# 工作流工具台 · 导入、映射和预检

在「创作 → 出图参数」点「工作流工具台」。已在 ComfyUI 调通的工作流，建议先导出原件留存。API JSON 描述提交图，可离线分析。UI JSON 含画布布局，转换时需连接目标 ComfyUI 读取 `/object_info`。

## 选择内置模板

| `workflows/_builtin/` 中的 ID | 适用情况 |
|---|---|
| `moss`、`anima`、`krea2` | MOSS-Image、Anima 或 Krea-2 Turbo 的最小文生图模板，只用核心节点。 |
| `mimi_moss_k2` | MIMI 日用版，可选双采、MOSS 单采或 K2 单采。需 [ComfyUI-KJNodes](https://github.com/kijai/ComfyUI-KJNodes) 与 [ComfyUI-Easy-Use](https://github.com/yolain/ComfyUI-Easy-Use)。 |
| `mimi_moss_k2_native` | 同一流程的原生版，用核心 `StringConcatenate` 拼接质量前缀。 |

模板按官方文件名引用模型。若本机命名不同，在创作台下拉框选择实际文件。`workflows/custom/` 中同名 ID 优先于内置模板。

## 导入 JSON

1. 在「导入与资产 → 导入工作流」选择单个文件、拖到卡片、粘贴 JSON，或在本机填写路径。单文件上限 20 MiB。需要多选时使用首次设置向导，可勾选扫描结果或拖入多个文件，每轮最多 200 个。
2. 从文件导入时，ID 可留空让程序根据文件名生成。点「预览（不写入）」，检查「分析结果」中的可调字段、已隐藏不可调项、提示词、LoRA 和其他资产。
3. 若有 `missing_classes`，对照 ComfyUI 启动日志和缺失类检查节点。`unsupported` 表示转换有未支持的结构，需核对复杂子图、路由和自定义节点。`duplicate` 表示已有相同登记，先查现有工作流。
4. 点「导入并写入」。需要保留原配置时改名导入副本，明确需要替换时才勾选「覆盖同名 id」。已有工作流沿用原字段映射，重新分析后先对照输入再套用预设。

「扫描本机」会查找框架基础工作流、ComfyUI 的 `user/default/workflows`、其他用户配置和旧版 `workflows/`。未配置 `comfy_dir` 时还会尝试常用或已检测位置。向导会在常用目录及 Downloads、Desktop、Documents 下限时查找。可手填 ComfyUI 根目录后点「扫描此目录」。

工作流目录扫描预算为 2,000 个文件、32 MiB、4,000 个目录、32 层和 4 秒。触顶时列表可能不完整，可直接选文件。扫描结果缓存 45 秒，目录修改时间变化时会提前失效。

## 修正字段再运行

- 在「设置 → 界面与操作」开启「开发者模式」，回到工作流工具台的「提示词与参数 → 字段与默认值」，核对 `fields` 数组和 `defaults` 对象。`node` 指向 API 图中的节点 ID，`input` 指向输入名。检查正负词、模型、参考图、多个采样器和 LoRA 栈所在分支。已连线输入应追溯到可调上游。
- 「保存 fields」和「保存 defaults」分别写入映射和默认值。开发时使用宿主工作流事务接口。[工作流适配与字段规范](../../docs/workflow-adaptation.md)
- 在「运行与预检」检查最终参数，再回创作台生成一张，到任务中心按编号核对输出。分享前检查绝对路径、正文、备注和外部资源引用。[用户手册](../../docs/user.md)
