# 维护者与 AI 助手的版本同步清单

本文用于准备 Bridge Studio 新版本。日常升级请用[用户升级指南](upgrade.md)。先核实目标版本、发布范围、当前提交和回退点。使用独立源码树，构建材料和产物放在源码外。

## 对齐版本与文档

以 `py/agentbridge/__init__.py` 为基准，表中的 `A.B.C` 代表目标宿主版本。保留旧版变更记录、历史协议版本和兼容测试中的版本值。

| 位置 | 要改什么 |
|---|---|
| `py/agentbridge/__init__.py` | `__version__ = "A.B.C"`（唯一基准） |
| `pyproject.toml` | `version = "A.B.C"` |
| `companions/desktop/Service.cs` | `const string Version = "A.B.C";` |
| `companions/desktop/Desktop.cs` | `[assembly: AssemblyVersion("A.B.C.0")]` |
| `README.md` | 标题、版本与下载徽章、发行标签及安装器链接、版本说明、插件和测试计数 |
| `CHANGELOG.md` | 顶部新增 `## A.B.C` 小节；`docs/README.md`/`README.md`/`CHANGELOG.md` 都必须含新版本字符串（发行检查硬性要求） |
| `docs/README.md` | 标题 `# Bridge Studio A.B.C 文档`；新增文档要加链接 |
| `FOR_AI.md` | 标题 `# 给本地 AI 的使用与维护指南 · Bridge Studio A.B.C` |
| `docs/quickstart.md` | 示例 ZIP 名与 `agent-bridge A.B.C` 输出 |
| `docs/maintenance.md` | 正常版本行 `agent-bridge A.B.C` |
| `docs/upgrade.md` | 安装器名称示例，核对历史便携清单链接 |
| `docs/release.md` | 构建示例里的两个 ZIP 文件名和安装器文件名 |
| `00-使用与维护手册.html`、`01-给AI的操作与维护指南.txt` | 由 `tools/build_manual.py` 重新生成，禁止只改一处 |

插件、伴随节点、协议和宿主各有版本。只有实际用到新宿主接口时才提高对应的 `min_framework_version`。修改插件数量或分组后，核对清单、速查表、文档目录和 README。按每个顶层 `plugins/<id>/manifest.json` 计数，独立安装的伴随程序和嵌套示例另列。

## 从变更文件核对发行范围

- 将随包新增文件登记到 `tools/source_release.py` 的 `GROUPS`，插件另登记 `PLUGINS`。服务模块、前端资源、测试和文档分别进入对应目录组。确认 HTML 实际引用了新增脚本。删除或合并功能时查找遗留路由、菜单、白名单、脚本引用及测试入口。
- 文档目录要有相对链接，新手册页面在 `tools/build_manual.py` 的 `PAGES` 里使用唯一键，保留既有章节锚点。手册仅支持约定的标题、列表、表格、代码围栏、行内代码、粗体和链接。表格后留空行。发行文档只链接包内公开资料和可信外部来源。
- 保持 `.gitattributes` 规定的换行方式。检查版本差异、公开截图和依赖许可。原图、用户路径、凭据、测试产物和内部交接资料排除在公开文件外。
- 安装器需要兼容新发布的旧便携版时，从已核验的正式 ZIP 读取 `BridgeStudio/MANIFEST.json` 原始字节摘要，按 ZIP 文件名登记。具体顺序见[发行指南](release.md)。

## 校验并更新阅读版

先做相关行为测试和静态检查，再按发行指南生成、审阅并同步两份手册。以下命令在源码根用已装依赖的 Python 执行。标准回归还需 Node.js。

```powershell
python -I -B -X utf8 tests/offline.py tests/test_static_gates.py
python -I -B -X utf8 tools/build_manual.py
python -I -B -X utf8 tools/source_release.py --check
python -I -B -X utf8 tests/run_release.py
```

1. 先检查 `standard` 末行的实际 Python、JS、syntax 计数和 `no skips`。将实测数据写入对应徽章和变更记录。手册包含变更记录，回填后重新生成、复查再构建。
2. `windows-full` 另需 `BRIDGE_DESKTOP_SDK`、`BRIDGE_DESKTOP_RUNTIME`、`BRIDGE_DESKTOP_TEST_ROOT`。保留各自 profile、运行环境、实际结果和未测范围。安装器和维护工具另有专用夹具。
3. 按[发行指南](release.md)创建源码 ZIP、Windows 便携 ZIP 和安装器，核验嵌入内容，分别解包验收并复建源码 ZIP。单独生成 `SHA256SUMS`。保留旧版本文件和对应提交用于回退。

## 发布与复查

按用户授权的发布范围检查 Git 工作树、提交、`vA.B.C` 标签和 GitHub Release。正式发行附件包括安装器、两个 ZIP 和 `SHA256SUMS`。记录最终提交、文件名、摘要、测试范围及剩余问题。发布后按附件名称与摘要重新核对。

设置页使用 `https://api.github.com/repos/LeafOwO/BridgeStudio/releases/latest` 查询正式发布。联网时验证显示版本、说明与下载地址；断网时检查「无法链接至 GitHub」提示和手动恢复。
