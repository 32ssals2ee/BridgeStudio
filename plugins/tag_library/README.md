# 素材中心 · 建库、选材和回填

左栏可切换画师、角色、服装、姿势、场景、镜头与构图和自定义词库，或进入分类图鉴、Anima 衣橱、姿势参考图。窄屏可左右滑动分类。首次打开主词库为空，可先浏览「姿势 → 3D 姿势」等预演素材，或打开「导入与管理」建库。导入后可离线检索，画风库、提示词库沿用各自的管理入口。

单击卡片跨分类多选，双击复制。星标收藏保存在当前浏览器，最近使用保留当前标签页的 40 项，按实例和读写权限分开。记录保存选中时的文本和引用，图片仍从本机图库按需读取。

## 选择数据源

| 需要的内容 | 「导入与管理」中的入口 | 操作 |
|---|---|---|
| 画师、作品和角色等社区标签 | Anima 在线 / Anima 离线 | 下载或选择本机快照，按名称补缺。 |
| 自有标签、译文、裁决或第三方词库 | 自定义词库 | 选择文本或填写本机路径，设置分类、同名处理与字段映射，预演后导入。 |
| 独立衣橱预设 | 衣橱 JSON | 预演并确认替换衣橱数据包。 |
| 姿势参考图与 3D 扩展 | 已有库 | 在构图预演中登记或移除 AI Pose Gallery 中文版目录、管理扩展包，返回素材中心后刷新。 |
| 标签库索引 | 已有库 | 查看库规模和状态，按需重建索引。 |

## Anima 社区标签库

本机管理员可直接在「素材中心 → 导入与管理 → Anima 离线」合并指定版本的本机文件，路径见第 4 步。需要后台下载时，在「设置 → 插件管理」安装并启用支持指定版本的在线标签来源。请只启用一个提供 `tag_snapshot.read` 版本 1 的来源。素材中心只在发起下载时调用来源，缺少服务或存在多个来源时可继续离线导入。安装步骤见[插件管理与恢复](../../docs/plugin-management.md)。

关闭、卸载或更新来源后，素材中心（`tag_library`）仍可检索已合并的标签，保留个人分类、校对记录、收藏和配方。下载或合并中切换来源会取消尚未提交的在线导入。重新启用后可重试。

1. 打开「素材中心 → 导入与管理 → Anima 在线」，选择「下载并合并」。下载的是 [freedumb2000/anima-tagger-artifacts](https://huggingface.co/datasets/freedumb2000/anima-tagger-artifacts) 公开数据集的 `tags.sqlite`，约 30 MiB，可能包含成人标签。数据集页面标注 CC0-1.0，原始数据来源见其说明。下载由本地后台发起，无需账号，不会发送搜索词和本地图片。
2. 下载后校验字节数和 SHA-256，按名称保留已有标签，在一个事务中补充缺少的标签并重建索引。数据库只导入名称、类别和热度。失败或取消时事务回滚。临时文件自动清理。重复导入同一版本不会复制已有词条。
3. 「全部标签」每页 60 条，支持画师、角色、作品、通用、元标签及全部。画师默认带 @ 复制，可在选择前取消勾选。原始快照实测 273,009 条，其中 125,560 条画师、84,486 条角色、16,986 条作品、45,389 条通用和 588 条元标签。未附中文翻译、画师示例图或细分风格分类。内容来自社区，模型不一定认识每个标签。
4. 下载超时可展开「代理与离线导入」，填写本机 HTTP 代理端口再重试。也可另行下载[同一版本文件](https://huggingface.co/datasets/freedumb2000/anima-tagger-artifacts/resolve/3819f8341e6675df3b0034bcdab37b0de9f6c56e/tags.sqlite)，放入数据目录的 `.state/tag_library/imports/`，输入该文件的绝对路径后点击「校验并合并离线文件」。请勿覆盖正在使用的主库。
5. 锁定修订 `3819f8341e6675df3b0034bcdab37b0de9f6c56e`，大小 31,338,496 字节，SHA-256 为 `4ec8f9a7e70956b00d892a8105bf421a519d9b86e8fb17ce333010b69dedebd4`。本功能只下载标签文件。衣橱 JSON 预设有单独的导入入口和许可。

## 搜索结果与校对状态

- 服装、姿势、场景和构图优先读取已有图鉴分类，未细分的通用标签用图鉴检索词匹配。需要更细的条件时，进入「分类图鉴」选择分组和子分类。
- 五类取数：总榜缓存、画师名单、版权角色（`character_copyrights` 与搜索别名/`_3rd`/括号消歧）、作品/长尾/总览卡精确取数、通用名称搜索（FTS5 + trigram，短词回退 LIKE；prefix/token/suffix）。
- 卡片：分类徽标、已校对徽标、画师画风徽标、显示名（有效译文优先，乱码回退 `name.replace(/_/g, ' ')`）、post_count、双击复制、单击多选；池内过滤与子分类快筛。
- 校对状态：按标签批量读取最新裁决（`/review-states`），`decision-intact` 才显示已校对；点击查看 `/decision` 详情（9 种状态、空字段显示未记录/未填写）。
- 动态分类与长尾：无预置子分类的大类按热度取前 80；作品卡整卡返回；长尾卡按归一化拼写聚合。
- 排名缓存：游戏/番剧总榜按 UTC 日期缓存与尝试刷新；`/ranking/refresh` 仅管理员可调用。

## 导入本机标签与译文

所有导入均写入 `TAG_LIBRARY_HOME`（默认框架 `.state/tag_library/`）下的 `tags.sqlite`，源文件只读、不修改：

| 格式 | 说明 |
|---|---|
| `qianhui-tags-sqlite` | 千绘 `tags.sqlite` / 兼容库：读取 `tags`、`tag_translations` 全列（含 `classification_revision`、`classification_decision_id`、`artist_style`、`card_group`、`character_work`）、裁决表与 6 张静态表。 |
| `danbooru-dictionary` | 读取 `danbooru_tags` 与 `danbooru_tag_localizations`（按 `zh-CN`/`zh`/`zh-TW`、`manual`、`kind`、`confidence` 取首条译文）。 |
| JSON | 千绘数组/单对象、字段别名 JSON，或插件快照 `{schema_version:1, tags, translations, decisions?, static?}`。 |
| CSV / TSV / TXT | 带表头 CSV/TSV、无表头纯数字首列 CSV（默认 `ID,Name,PostCount,Category,Translated,TranslatedCategory`）、每行一个标签的 TXT。 |

- 字段映射适用于 JSON、带表头的 CSV / TSV。比如源表有 `word,zh,uses` 三列，依次在「标签或提示词」「中文或显示名」「热度」填入对应列名。可另填类别编号和图鉴分类。预演显示前 6 条样例、文件内重复数及预计增量。
- 合并按标签原名匹配，同一文件的重复标签取第一条，外部编号撞到其他名称时分配新编号。界面默认保留已有标签，可选更新热度和类别。API 参数为 `duplicates: "keep"` 或 `"update"`，省略时沿用更新行为。译文 `ON CONFLICT(tag_name) DO NOTHING` 保留已有全列；裁决 `INSERT OR IGNORE`；源静态表按主键 upsert 并清理已知废弃项（`character_copyrights` 4 个旧键与 ZWJ 异常分类项），不改种子版本。
- 替换：需要 `confirm_replace: true`；先备份到 `backups/tags-<UTC>-<rand>.sqlite`，单事务清空并导入；同时保留/补齐静态种子并重建 FTS。
- 占位译文判定：`source != 'identity' && normalize(name) == normalize(translated)` 丢弃；`identity` 保留；空译文丢弃；分类缺失归一化为 `general`。
- 后台任务：导入应用与重建索引走单活动任务（阶段 `backup`/`reading`/`writing`/`indexing`/`done`）；可用 `/jobs?id=` 轮询、`/jobs/cancel` 取消；任务结果不包含源绝对路径。仅管理员可读写；`/import-path` 与 `/reindex` 仅本机管理员浏览器会话可用，路径限制为 `.state/tag_library/imports` 与配置 `tag_library_import_roots`。

## Anima 外部词库（本地导入，不随包）

本插件保留对 `anima-wardrobe-v4/pools@N`（以及旧副本 `anima-moss/pools@1` 等）格式的兼容：用户可把本地合法副本通过「导入与管理 → 衣橱 JSON」或 CLI 导入到自己的 `tags.sqlite`，之后获得完整的浏览/筛选/多选/复制/发送到测试中心/picker 回填/canon 预设展开体验。**真实词库数据与上游源码不随本插件或框架仓库/发行包分发**；插件只提供上游链接与导入引导。

- 作者：灵冻不冻（lingdongbudong）
- 上游仓库：https://github.com/lingdongbudong/Comfyui-Anima-Wardrobe-V6
- 许可证：PolyForm Strict License 1.0.0
- NOTICE：https://github.com/lingdongbudong/Comfyui-Anima-Wardrobe-V6/blob/main/NOTICE.md

上游 V6 自 2026-11-24 起采用 PolyForm Strict 1.0.0：禁止商业使用、二次包装/再分发、移除或篡改署名来源链接；允许个人非商业使用与修改自用。词库含 18+ 内容。商业、衍生或转载请联系原作者取得许可；本插件与上游无隶属或背书关系。旧本地副本许可可能不同（仓库声明此前版本为 GPL-3.0，而本地 V4 副本自带 MIT LICENSE、本地 MOSS 副本根目录无 LICENSE），请按各自副本的 LICENSE/README 核对，本插件不默认任何旧副本许可。

导入方式：从上游项目 `presets/anima_v4_pools.json` 下载，或选择本地节点副本中的同格式 JSON（≤4MB），通过「导入与管理 → 衣橱 JSON」预演后确认导入（覆盖前有前端二段提示），或执行 CLI `.\bin\comfyctl.cmd tag_library import <path>`先预演，核对后加 `--apply` 写入（自动识别 Anima JSON，无需 `--confirm-replace`）。导入后替换当前 Anima 单行数据包，不影响标签/译文/裁决/排名缓存；API 不返回 `source_path`，`source_file` 仅保留 basename，`source_sha256` 为插件对导入 JSON 字节计算的 SHA-256，`source_meta_sha256` 仅在上游值匹配十六进制时保留。

**canon 预设展开说明**：`preset` 字段的 `value` 由本插件独立 clean-room 实现，按导入 JSON 中 `canon[preset]` 对象的原始键序遍历，跳过 `n_canon` 与空值，按逗号拆分、去首尾空白、小写、按首次出现去重保序并以 `, ` 连接。该顺序是插件自己的展示/复制格式，可能与上游节点生成文本的顺序不同、不保证逐字一致；需要上游节点原始输出请使用上游节点。空 `value` 选项（占位）保留展示卡片但不可选/复制/发送；缺失 canon 预设时回退 raw 并标记 `preset_missing` 与导入警告。

## 使用所选素材

- 在本机工作台选择用途，再点「使用所选」。测试中心可接收正向、负向、画师等字段，或将每项作为一组批次。字段草稿可进一步加入随机词库并保存。单选姿势参考图可直接带入测试中心的参考图入口。
- 同时选择一个 3D 姿势、一个场景、一个镜头和一张参考图，或其中任意几项，即可在构图预演中应用。
- 发往创作中心时核对文本后追加到正文或 AI 草稿。通过编辑器内的选择器打开时，点「加入编辑框」回填。选择器校验同源、来源窗口和 ticket，去空去重后最多 200 项，每项最多 256 个字符。
- 「存到词库」调用测试中心的 `prompt.save`，确认目标库与文本后保存，已有条目返回原编号。

## AI 选材

本机管理员可选择已配置的模型。自然语言检索只发送需求文字，点击建议关键词后在本地检索。整理搭配使用已选的最多 60 项，推荐组合使用当前筛选结果前 30 项。发送前可核对模型和文本，除需求外仅提供候选编号、名称与标签文字。关闭窗口可停止。推荐结果按候选编号匹配，确认后才会更新选区。

## 路由、能力与 CLI

- Web 路由前缀 `/api/tag_library/v1/`：GET `status`、`search`、`structure`、`subcategories`、`tags`、`review-states`、`decision`、`anima`、`extractor/libraries`、`jobs`（仅管理员）；POST `ranking/refresh`、`send-to-extractor`、`import`、`import-path`（本机管理员）、`reindex`（本机管理员）、`jobs/cancel`（均管理员且可写）。所有 JSON 响应使用统一 `{ok, data, error}` 信封，错误含 `code`/`message`/`hint`，按 `bad_param/unsupported_db/bad_file/confirmation_required=400`、`forbidden/read_only/path_denied=403`、`not_found=404`、`busy=409`、`limit_exceeded=413`、`extractor_unavailable=503`、`extractor_failed=502`、`write_failed/internal_error=500` 映射。
- `GET /api/tag_library/v1/anima-tags` 返回当前会话能否发起下载（`hf_online`）。`status` 同时返回本地是否已合并指定版本（`hf_ready`）。本机管理员可向同一路径 POST `{}` 或 `{"proxy_port":7890}` 启动下载，来源不可用时返回 503 `source_unavailable`。POST `{"path":"文件绝对路径"}` 直接启动离线校验，沿用相同的任务查询和取消入口。
- 能力总线：注册 `tag_library.search`、`tag_library.stats`、`tag_library.structure`（均为只读 `source`）；**不注册 `import_text`**，不加入 Agent 网关 POLICY/CHILDREN，`bin/agent.cmd` 不能调用本插件能力（返回 `capability_not_exposed`）。
- CLI：`.\bin\comfyctl.cmd tag_library status`、`search <query> [--category] [--card] [--limit] [--offset] [--match-mode]`、`import <path> [--format auto] [--mode merge|replace] [--confirm-replace] [--apply]`；默认 dry-run，自动识别 Anima JSON（同步执行），标签替换需 `--confirm-replace`；输出 JSON 或 `--human`。

## 写入限制和冲突处理

- 仅本机可信环境使用；`/import-path` 与 `/reindex` 需要本机管理员浏览器会话并校验 `local_browser_only`。路径导入拒绝 NUL、相对路径、越界目录、非常规文件、源为数据库自身/锁文件；`.db` 只读打开并有 2GB 上限，文本 8MB，Anima 4MB。
- 读取请求不加全局锁（WAL 快照）；写路径使用统一 `write_guard`（进程内非重入锁 + 跨进程 `import.lock`）与 `_job_lock` 的 `active_job_id`/`sync_writer` 状态机：同一时刻只允许一个标签导入/重建任务或同步写入（Anima 导入、排名刷新），冲突返回 409 `busy`。标签替换前自动备份；失败/取消回滚并保留旧库；任务元数据保留 20 个/10 分钟，不含绝对路径。
- 页面使用严格 CSP，所有 DOM 通过 `textContent`/DOM API 渲染，不使用 `innerHTML`、内联脚本、`window.open` 或访问 `parent.document`/`parent.state`。
- 仓库与发行包内仅含千绘的分类结构（taxonomy）与静态种子（seed）数据，不含任何 Anima 真实词库数据或上游源码；测试全部使用自造合成 fixture。
