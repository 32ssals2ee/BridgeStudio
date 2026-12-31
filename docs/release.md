# 发行指南 · 源码包、Windows 便携包与安装器

这是给开发维护人员的说明。普通用户升级、换机或恢复，请先读[日常维护](maintenance.md)。发行目录只放公开源码、归档、独立校验和与脱敏证据。不要在正式使用的 Studio、素材库或运行中的 ComfyUI 目录里做构建和测试。

## 公开白名单与构建依赖

`tools/source_release.py` 用 `GROUPS` 和 `PLUGINS` 明确列出公开文件。新文档、静态资源或测试放进目录并不会自动进包；先在对应组登记，再验证两个 ZIP。源码档顶层为 `agent-bridge`，Windows 档为 `BridgeStudio`。后者在同一套公开文件上增加锁定的 Python、依赖、桌面组件和维护程序。以各自 `MANIFEST.json` 的 `files` 为准，清单不把自己计入文件数。

`tools/runtime-win64.json` 固定 Windows 运行时与包文件摘要；`companions/desktop/build.py` 固定 SDK 材料。`tools/portable.py` 先构建桌面，再由 `companions/desktop/build_removal.py` 将清单模板嵌入卸载器，最后写含实际卸载器摘要的清单。直接修改发布 ZIP 或把一份 EXE 换到另一份包中都会破坏对应关系。独立核验整个 ZIP 的 SHA-256，清单本身不证明发行来源。

## 修改前后检查

1. 确认包版本、来源摘要、修改边界和回退点。开发副本不含账号、配置、缓存、生产媒体、工作流或 API 密钥。先用最小合成输入复现并保留失败原因。
2. 改一项功能就补充对应正常、拒绝和恢复测试。新增插件先看[插件开发](plugin-dev.md)和[独立进程](workers.md)。注册面板、开放网关能力和允许外部请求是不同的决定。
3. 检查相关操作说明、快捷入口、AI 协议与离线手册。更新 Markdown 时同步离线 HTML 和纯文本副本，检查相对链接和中文文件名。维护根目录入口与构建白名单，不让文档只存在于仓库外。
4. 修改版本时一起核对 `py/agentbridge/__init__.py`、`pyproject.toml`、桌面程序集和后台版本、文档标题、变更记录与归档名。不要仅按同名 ZIP 判断版本，须按独立校验和区分。

## 同步手册并跑开发检查

在已装项目依赖的独立开发环境，从仓库根打开 PowerShell。执行针对本次修改的行为测试，再单独运行静态门禁。完整发行回归也会执行该套件。涉及性能时保留同机、同样本的基线和复测数据。[开发与测量](plugin-dev.md)

```powershell
python -I -B -X utf8 tests/offline.py tests/test_static_gates.py
if ($LASTEXITCODE) { throw '静态检查失败' }
$review = Join-Path $env:TEMP ('bridge-docs-' + [guid]::NewGuid())
python -I -B -X utf8 tools/build_manual.py --out $review
if ($LASTEXITCODE) { throw '生成手册失败' }
```

打开候选 HTML 检查目录和章节链接，在纯文本版核对命令。确认后同步回源码根。`PAGES` 指定章节和稳定锚点，`FOR_AI.md` 与 `docs/agent-gateway.md` 组成助手指南。Markdown 变更和最终测试计数回填后均需复查。

```powershell
Copy-Item -LiteralPath (Join-Path $review '00-使用与维护手册.html') -Destination . -ErrorAction Stop
Copy-Item -LiteralPath (Join-Path $review '01-给AI的操作与维护指南.txt') -Destination . -ErrorAction Stop
python -I -B -X utf8 tools/build_manual.py
if ($LASTEXITCODE) { throw '手册与正文不一致' }
```

## 准备 Windows 构建环境

Windows x64，固定的 CPython 3.14.7 x64 构建环境、与锁文件完全相符的运行时和 `packages` 树、Node.js、可用 WebP 的 Pillow、.NET Framework 4.8 编译器和锁定版本的平铺 WebView2 SDK。启动普通面板不要求 Node.js。不要把缺失的依赖从任意日用实例拷来绕过校验。

在可信源码根新开 PowerShell，使用同一窗口依次执行。本例需要预先准备好路径；输入路径时不带引号，使用短的本机 NTFS 路径。输出选一个已存在、位于源码外的空目录。命令若报错即停止，不能把前一次的产物当作本次结果。

```powershell
$pythonHome = Read-Host '固定 Python 运行时目录'
$py = Join-Path $pythonHome 'python.exe'
$packages = Join-Path $pythonHome 'packages'
$sdk = Read-Host '已核验的平铺 WebView2 SDK 目录'
$out = Read-Host '源码外独立空目录'
$sourceZip = Join-Path $out 'BridgeStudio-v0.33.1-source.zip'
$portableZip = Join-Path $out 'BridgeStudio-v0.33.1-win64.zip'
$setup = Join-Path $out 'BridgeStudio-v0.33.1-win64-setup.exe'
& $py -I -B -X utf8 tools/build_manual.py
if ($LASTEXITCODE) { throw '请同步离线手册' }
& $py -I -B -X utf8 tools/source_release.py --check
if ($LASTEXITCODE) { throw '源码白名单检查失败' }
& $py -I -B -X utf8 tests/run_release.py
if ($LASTEXITCODE) { throw 'standard 测试失败' }
```

确认标准回归末行包含 `no skips` 和 `profile standard`。如需更新测试数字，按[版本同步清单](ai-upgrade.md)修改对应资料并重新核对手册和白名单，确保构建输入就是验收版本。

## 构建并核对三个发行附件

继续使用上节变量。若需要支持旧版便携包原位升级，请先按下一节登记正式发布过的清单摘要，完成源码校验后再构建。

```powershell
& $py -I -B -X utf8 tools/source_release.py --out $sourceZip
if ($LASTEXITCODE) { throw '源码归档失败' }
& $py -I -B -X utf8 tools/portable.py --python-home $pythonHome --packages $packages --webview-sdk $sdk --out $portableZip --setup $setup
if ($LASTEXITCODE) { throw '便携构建失败' }
& $py -I -B -X utf8 tools/verify_release.py $sourceZip $portableZip
if ($LASTEXITCODE) { throw '归档核验失败' }
$check = Start-Process -FilePath $setup -ArgumentList '--verify' -Wait -PassThru -WindowStyle Hidden
if ($check.ExitCode) { throw '安装包核验失败' }
$digests = Get-FileHash -Algorithm SHA256 -Path $sourceZip,$portableZip,$setup -ErrorAction Stop
$sums = Join-Path $out 'SHA256SUMS'
if (Test-Path -LiteralPath $sums) { throw '请选空的发行目录' }
$digests | ForEach-Object {
    $_.Hash.ToLowerInvariant() + ' *' + (Split-Path -Leaf $_.Path)
} | Set-Content -LiteralPath $sums -Encoding ascii -ErrorAction Stop
Get-Content -LiteralPath $sums
```

单独交付源码时，可从可信的同版本源码树执行 `python -I -B -X utf8 tools/verify_release.py <源码包路径>` 核对源码与清单。只传一个参数不验证 Windows 便携包。对外发布两个包时仍须按上面的双参数命令验收。

## Windows 安装器

`--setup` 可选。编译器只内嵌刚从公开白名单和运行时锁生成的完整 ZIP。`--verify` 离线核对内嵌 ZIP 与逐文件摘要，退出码应为 0。它无法证明安装器来源，上传前还需独立核对发行文件。使用 `BridgeStudio-v版本号-win64-setup.exe` 命名，并与 ZIP 一起列入 `SHA256SUMS`。设置页只优先选择匹配发布标签、名称和下载地址的安装器。

发布下一版前，把已正式发布且核对过 ZIP 摘要的旧 Windows 包中 `BridgeStudio/MANIFEST.json` 的原始字节 SHA-256，按 ZIP 文件名加入 `companions/desktop/portable-manifests.json`。只登记可信的官方包，不从用户目录取清单。安装版另用当前账户上次安装时写入的摘要识别，单靠本地登记不能移除新清单以外的旧文件。不要把本次构建的摘要写回本次源码。

使用独立空目录运行安装回归。最后一个参数可列出多份已核实的旧版 Windows ZIP。测试在临时目录和进程私有注册表中调用确认按钮使用的计划，检查双版本并存、同名冲突、占用、降级、中断重试、升级、卸载与重装。验收机上另用干净的 Windows 账户检查界面、高 DPI、开始菜单和系统卸载入口。

```powershell
$previous = Read-Host '已核实的旧版便携 ZIP 路径'
$setupTests = Join-Path $out 'setup-tests'
New-Item -ItemType Directory -Path $setupTests -ErrorAction Stop | Out-Null
& $py -I -B -X utf8 tests/installer_smoke.py $setup $portableZip $setupTests $previous
if ($LASTEXITCODE) { throw '安装器验收失败' }
```

## 在两个新解包目录验收

先独立核对交付归档和可信来源。把两个已验证的 ZIP 解压到不同空目录。以下命令使用上节的变量，临时目录与便携根分离。三个 `BRIDGE_DESKTOP_` 变量必须一起提供；不用它们时应是 standard，提供完整条件时应显示 windows-full。只在当前测试窗口设置这些变量，完成后关闭这个窗口。

```powershell
$unpack = Join-Path $out 'check'
if (Test-Path -LiteralPath $unpack) { throw '请换新的验收目录' }
New-Item -ItemType Directory -Path $unpack -ErrorAction Stop | Out-Null
Expand-Archive -LiteralPath $sourceZip -DestinationPath (Join-Path $unpack 'src') -ErrorAction Stop
Expand-Archive -LiteralPath $portableZip -DestinationPath (Join-Path $unpack 'win') -ErrorAction Stop
$src = Join-Path $unpack 'src\agent-bridge'
$portable = Join-Path $unpack 'win\BridgeStudio'
$scratch = Join-Path $unpack 'scratch'
$desktopTests = Join-Path $unpack 'desktop-tests'
New-Item -ItemType Directory -Path $scratch,$desktopTests -ErrorAction Stop | Out-Null
& $py -I -B -X utf8 (Join-Path $src 'py\main.py') --version
if ($LASTEXITCODE) { throw '源码版本检查失败' }
& (Join-Path $portable 'runtime\python.exe') -I -B -X utf8 (Join-Path $portable 'py\main.py') --version
if ($LASTEXITCODE) { throw '便携版本检查失败' }
$rebuilt = Join-Path $unpack 'rebuilt-source.zip'
& $py -I -B -X utf8 (Join-Path $src 'tools\source_release.py') --out $rebuilt
if ($LASTEXITCODE) { throw '源码重建失败' }
if ((Get-FileHash $rebuilt).Hash -ne (Get-FileHash $sourceZip).Hash) { throw '源码重建摘要不一致' }
& $py -I -B -X utf8 (Join-Path $src 'tests\run_release.py')
if ($LASTEXITCODE) { throw '解包源码回归失败' }
$env:BRIDGE_DESKTOP_SDK = $sdk
$env:BRIDGE_DESKTOP_RUNTIME = Join-Path $portable 'runtime'
$env:BRIDGE_DESKTOP_TEST_ROOT = $desktopTests
& (Join-Path $portable 'runtime\python.exe') -I -B -X utf8 (Join-Path $portable 'tests\run_release.py')
if ($LASTEXITCODE) { throw 'windows-full 测试失败' }
& $py -I -B -X utf8 (Join-Path $portable 'tests\maintenance_smoke.py') $portable $scratch
if ($LASTEXITCODE) { throw '维护夹具失败' }
```

`maintenance_smoke.py` 要求 Windows、完整可信的便携根和另一个已经存在的空测试目录。它在临时副本测试保留与恢复、票据重放、清单和占用、硬链接、联接点、互斥、备份冲突与中断。不要用真实安装目录做卸载实验。

## 单插件维护与回退

先确认插件 ID、宿主 API、插件版本和来源。停止目标副本写入，保存插件源码及其配置、KV、数据库和外部数据。下例只验证和预演，目标使用测试副本。普通整包 ZIP 不是单插件包。

```powershell
$package = Read-Host '可信的单插件包文件'
$target = Read-Host '隔离目标 Studio 根目录'
& $py -I -B -X utf8 tools/plugin_package.py verify --package $package --target $target
if ($LASTEXITCODE) { throw '插件校验失败' }
& $py -I -B -X utf8 tools/plugin_package.py upgrade --package $package --target $target --dry-run
```

若已存在可用回退点，可在相同环境通过 `tools/plugin_package.py rollback` 的 `--plugin`、`--target`、`--dry-run` 参数核对回退计划。预演不是实施，版本不兼容或数据格式不可回退时改用匹配快照。`tools/upgrade.py --from-zip` 只适用于相同白名单的源码包，不是便携版迁移器；升级前应核对独立 `SHA256SUMS` 并用 `--expect-sha256` 传入摘要。本地 `--source` 目录必须带 `MANIFEST.json`，否则需显式 `--allow-unverified`（不推荐）。白名单发生变化时使用新目录。

## 记录验收结果

- 两个 profile 的最终行与预期相符且没有跳过；分别验证本机直连、LAN 和反代边界、图库与 Civitai 联合加载、前端和维护夹具。缺条件就明确列为未执行。
- 两个包无重复成员、路径逃逸、链接条目、用户数据或内部记录。校验 CRC、清单、逐件摘要和两包共有源码。断网打开根目录中文手册，检查目录跳转、AI 示例和许可证入口。
- 从解出的源码再构建源码归档，逐字节比较。Windows 重新编译可能改变 .NET 模块标识和绑定它的清单；逐件比较差异，不宣称 Windows ZIP 一定逐字节可复现。
- 独立保存并分发 `SHA256SUMS`，核对第三方许可。保留旧包作为回退点，不把工作日志、临时目录或实际的配置混入 ZIP。以上测试不代表真实的外部账号或站点可用。
