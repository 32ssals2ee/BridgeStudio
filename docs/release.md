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

使用独立空目录运行安装回归。末尾须传入至少一份已核实的旧版 Windows ZIP，可追加多份。测试在临时目录和进程私有注册表中调用确认按钮使用的计划，检查双版本并存、同名冲突、占用、降级、中断重试、升级、卸载与重装。验收机上另用干净的 Windows 账户检查界面、高 DPI、开始菜单和系统卸载入口。

```powershell
$previous = Read-Host '已核实的旧版便携 ZIP 路径'
$setupTests = Join-Path $out 'setup-tests'
New-Item -ItemType Directory -Path $setupTests -ErrorAction Stop | Out-Null
& $py -I -B -X utf8 tests/installer_smoke.py $setup $portableZip $setupTests $previous
if ($LASTEXITCODE) { throw '安装器验收失败' }
```

### 新装身份与旧便携转换验收

`installer_smoke.py` 在临时目录和进程私有注册表中调用确认按钮使用的计划，不写真实安装登记。请先核对旧包 ZIP 摘要，确认其原始清单摘要已列入 `portable-manifests.json`。

- **新装与并存**：确认默认独立安装目录为 `%LOCALAPPDATA%\Programs\MIMI Studio`，登记为 `LeafOwO.MIMIStudio`，快捷方式为 `MIMI Studio.lnk`，显示名为 `MIMI Studio`。同一账户已有 `LeafOwO.BridgeStudio` 时不得改动其登记、目录或快捷方式，新装选择重叠目录须拒绝。可执行文件 `Bridge Studio.exe`、卸载器 `卸载 Bridge Studio.exe` 及历史目录和协议名保持兼容。
- **旧便携转换**：只能对手选、明确确认且清单命中锁定官方摘要的备份副本执行。转换后核对程序清单，并确认 `config.json`、`.state`、其他实例、显式 `data_dir`、独立安装或显式卸载的可选插件状态及同目录个人文件保留。取消确认、非官方便携包、损坏清单、重叠目录和本地修改冲突都须停止且不覆盖原文件。
- **维护路径**：检查升级或修复、占用与中断重试、失败回滚、卸载和重装，以及两套登记各自的卸载入口。自动回归全通过后，再在干净的 Windows 账户实际检查标题为「MIMI Studio 安装程序」的界面、高 DPI、开始菜单、应用列表和卸载入口；私有注册表回归不能代替这项实机检查。不要在真实资料或已登记安装上做实验。

## 构建 QQ 可选包

在构建主程序的同一开发副本中分别打包。源码包、便携包和安装器只带 QQ 使用说明及文件摘要。两份 ZIP 和 `QQ-SHA256SUMS` 单独交付。解包后的完整回归通过 `--optional-dir` 核验同版收据和摘要，再在临时副本中还原测试输入。

```powershell
$qqPackages = Join-Path $out 'optional-qq'
New-Item -ItemType Directory -Path $qqPackages -ErrorAction Stop | Out-Null
$qqSums = foreach ($pluginId in 'qqcollect','qqinbox') {
    $zip = Join-Path $qqPackages "BridgeStudio-v0.33.1-$pluginId.zip"
    & $py -I -B -X utf8 tools/plugin_package.py build --plugin $pluginId --out $zip | Out-Host
    if ($LASTEXITCODE) { throw "构建失败 $pluginId" }
    $digest = Get-FileHash -LiteralPath $zip -Algorithm SHA256 -ErrorAction Stop
    $digest.Hash.ToLowerInvariant() + ' *' + (Split-Path -Leaf $zip)
}
$qqSums | Set-Content -LiteralPath (Join-Path $qqPackages 'QQ-SHA256SUMS') -Encoding ascii -ErrorAction Stop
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
& $py -I -B -X utf8 (Join-Path $src 'tests\run_release.py') --optional-dir $qqPackages
if ($LASTEXITCODE) { throw '解包源码回归失败' }
$env:BRIDGE_DESKTOP_SDK = $sdk
$env:BRIDGE_DESKTOP_RUNTIME = Join-Path $portable 'runtime'
$env:BRIDGE_DESKTOP_TEST_ROOT = $desktopTests
& (Join-Path $portable 'runtime\python.exe') -I -B -X utf8 (Join-Path $portable 'tests\run_release.py') --optional-dir $qqPackages
if ($LASTEXITCODE) { throw 'windows-full 测试失败' }
& $py -I -B -X utf8 (Join-Path $portable 'tests\maintenance_smoke.py') $portable $scratch
if ($LASTEXITCODE) { throw '维护夹具失败' }
```

`maintenance_smoke.py` 要求 Windows、完整可信的便携根和另一个已经存在的空测试目录。它在临时副本测试保留与恢复、票据重放、清单和占用、硬链接、联接点、互斥、备份冲突与中断。不要用真实安装目录做卸载实验。

## 单插件维护与回退

`tools/plugin_package.py` 用于已停机副本的官方单插件文件维护。开始前退出目标后台，备份插件目录、`.state/plugin_registry.json`、`config.json` 和相关私有资料。它不迁移配置、KV、数据库或外部资料，也不替代宿主管理页的安装登记。普通整包 ZIP 不是单插件包；核心组件随主程序维护。以下沿用构建节的 `$py` 和 `$out`，目标使用隔离副本。

### 构建独立可选 anima_tags 包

官方可选 `anima_tags` 包放进 `$out\optional`。三个必发附件仍是 `BridgeStudio-v0.33.1-source.zip`、`BridgeStudio-v0.33.1-win64.zip`、`BridgeStudio-v0.33.1-win64-setup.exe`，原附件名和主 `SHA256SUMS` 的三项范围不变。构建器只收集公开白名单内的 `plugins/anima_tags/`，并生成 `PLUGIN_PACKAGE.json` 收据。

```powershell
$optional = Join-Path $out 'optional'
if (Test-Path -LiteralPath $optional) { throw '请选新的独立可选包目录' }
New-Item -ItemType Directory -Path $optional -ErrorAction Stop | Out-Null
$package = Join-Path $optional 'BridgeStudio-v0.33.1-anima_tags.zip'
& $py -I -B -X utf8 tools/plugin_package.py build --plugin anima_tags --out $package
if ($LASTEXITCODE) { throw '可选包构建失败' }
$digest = Get-FileHash -LiteralPath $package -Algorithm SHA256 -ErrorAction Stop
$optionalSums = Join-Path $optional 'anima_tags-SHA256SUMS'
if (Test-Path -LiteralPath $optionalSums) { throw '独立校验和已存在' }
$digest.Hash.ToLowerInvariant() + ' *' + (Split-Path -Leaf $digest.Path) | Set-Content -LiteralPath $optionalSums -Encoding ascii -ErrorAction Stop
$recorded = (Get-Content -LiteralPath $optionalSums -Raw -Encoding ascii -ErrorAction Stop).Trim()
if ($recorded -ne ($digest.Hash.ToLowerInvariant() + ' *' + (Split-Path -Leaf $package))) {
    throw '可选包摘要不一致'
}
Get-Content -LiteralPath $optionalSums
```

把这份 ZIP 与独立的 `anima_tags-SHA256SUMS` 一起交付和核对，不写入只含三个必发附件的 `$out\SHA256SUMS`。收据只证明包内清单与公开发行规则一致，不能单独证明来源。

### 校验、装入与宿主装回

包校验核对公开清单、收据、逐文件摘要和宿主兼容性。先停机并准备隔离目标，再验证预演和实际结果。

```powershell
$target = Read-Host '隔离目标 Studio 根目录'
& $py -I -B -X utf8 tools/plugin_package.py verify --package $package --target $target
if ($LASTEXITCODE) { throw '插件校验失败' }
& $py -I -B -X utf8 tools/plugin_package.py install --package $package --target $target --dry-run
if ($LASTEXITCODE) { throw '安装预演失败' }
& $py -I -B -X utf8 tools/plugin_package.py install --package $package --target $target
if ($LASTEXITCODE) { throw '可选包装入失败' }
& $py -I -B -X utf8 tools/plugin_package.py verify --plugin anima_tags --target $target
if ($LASTEXITCODE) { throw '已安装可选包校验失败' }
```

`install` 在目录缺失时装入文件，在已有同版副本上先备份再同版重装；归属明确的改动文件会修复，清单外文件、目录链接或无法验证的收据会拒绝且不自动清理。同版调用 `upgrade` 会以退出码 2 拒绝。`verify --plugin` 校验已写入收据的安装目录，因此适用于经本工具安装、重装或升级后的副本；主程序随包带出的插件目录不含该收据。

宿主管理页的「装回」是另一条路径。需要先在「管理 → 设置 → 插件与账号 → 插件管理」确认停用影响，开启开发者模式后卸载；再从「已卸载」点「装回」，核对归档和版本。装回后保持关闭，须在「已安装」点「启用」。本地标签、人工校对、收藏、已接受资料与配方属于 `tag_library` 的私有资料，来源关闭、卸载、装回、升级或回滚后应继续从原离线入口读取，在线按钮则随来源状态显示。`tools/plugin_package.py` 不修改 `.state/plugin_registry.json`、`config.json` 的 `disabled_plugins` 或宿主维护的 `plugin_backups`，不能代替这条装回流程，也不能读取宿主管理页留下的回滚备份。[插件管理](plugin-management.md)

### 从已核验旧版升级与回滚

`upgrade` 只接受比目标当前版本更高的可信包。先准备一份正式发布并核对过摘要的旧版 `anima_tags` 包，以及已装入该旧版、已停机的隔离副本；不能改当前清单版本冒充旧包。下面先验证两份包和升级预演。

```powershell
$oldPackage = Read-Host '可信且版本较旧的 anima_tags 包'
$upgradeTarget = Read-Host '已装该旧版、已停机的隔离 Studio 根目录'
& $py -I -B -X utf8 tools/plugin_package.py verify --package $oldPackage --target $upgradeTarget
if ($LASTEXITCODE) { throw '旧版包校验失败' }
& $py -I -B -X utf8 tools/plugin_package.py verify --package $package --target $upgradeTarget
if ($LASTEXITCODE) { throw '可选包校验失败' }
& $py -I -B -X utf8 tools/plugin_package.py upgrade --package $package --target $upgradeTarget --dry-run
if ($LASTEXITCODE) { throw '升级预演失败' }
```

确认预演中的 `from_version`、`to_version` 和兼容性后执行升级，再核对安装目录：

```powershell
& $py -I -B -X utf8 tools/plugin_package.py upgrade --package $package --target $upgradeTarget
if ($LASTEXITCODE) { throw '可选包升级失败' }
& $py -I -B -X utf8 tools/plugin_package.py verify --plugin anima_tags --target $upgradeTarget
if ($LASTEXITCODE) { throw '升级后校验失败' }
```

实际升级或同版重装会留下工具管理的备份。若结果显示 `repair=true`，工具会另存损坏的原件，回滚列表会跳过这份备份。回滚默认取最新匹配备份，也可用 `--to-version` 指定版本；首次安装没有回退点，预演不会创建备份。备份校验失败或与当前宿主不兼容时应停止。

```powershell
& $py -I -B -X utf8 tools/plugin_package.py rollback --plugin anima_tags --target $upgradeTarget --dry-run
if ($LASTEXITCODE) { throw '回退预演失败' }
& $py -I -B -X utf8 tools/plugin_package.py rollback --plugin anima_tags --target $upgradeTarget
if ($LASTEXITCODE) { throw '可选包回退失败' }
& $py -I -B -X utf8 tools/plugin_package.py verify --plugin anima_tags --target $upgradeTarget
if ($LASTEXITCODE) { throw '回退后校验失败' }
```

回滚只切换插件程序，不还原插件私有资料，也不检查宿主管理页登记的 `data_version`。升级或回滚前另存当前资料，核对目标版本的数据格式；不兼容时恢复配套快照。宿主管理页的升级、回滚和最近三次备份属于另一套登记，仍按[插件管理](plugin-management.md)操作。

### 源码目录原位升级边界

`tools/upgrade.py --from-zip` 只适用于相同白名单的源码包，不是便携版迁移器；便携版转换走 Windows 安装器的显式手选与确认流程。升级前应核对独立 `SHA256SUMS` 并用 `--expect-sha256` 传入摘要。本地 `--source` 目录必须带 `MANIFEST.json`，否则需显式 `--allow-unverified`（不推荐）。白名单发生变化时使用新目录。

在隔离的 Windows 便携副本分别测试清单完整、清单缺失、缺少 `profile` 和 JSON 截断的情况。用同一份已核验的源码包分别预演（`--dry-run`）、正常升级及带 `--force` 升级，均应在备份和写入前拒绝。核对原文件摘要、配置、私有资料和目录列表。另用无清单的旧源码副本确认预演无写入、实际升级可完成。

## 记录验收结果

- 两个 profile 的最终行与预期相符且没有跳过；分别验证本机直连、LAN 和反代边界、图库与 Civitai 联合加载、前端和维护夹具。缺条件就明确列为未执行。
- 两个包无重复成员、路径逃逸、链接条目、用户数据或内部记录。校验 CRC、清单、逐件摘要和两包共有源码。断网打开根目录中文手册，检查目录跳转、AI 示例和许可证入口。
- 从解出的源码再构建源码归档，逐字节比较。Windows 重新编译可能改变 .NET 模块标识和绑定它的清单；逐件比较差异，不宣称 Windows ZIP 一定逐字节可复现。
- 独立保存并分发只含三个必发附件的 `SHA256SUMS`，核对第三方许可。若交付 `anima_tags` 可选包，另行保存和分发其 ZIP 与 `anima_tags-SHA256SUMS`，不混入主附件范围。保留旧包作为回退点，不把工作日志、临时目录或实际的配置混入 ZIP。以上测试不代表真实的外部账号、站点或标签 CDN 可用。
