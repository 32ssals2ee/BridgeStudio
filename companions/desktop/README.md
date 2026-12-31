# Windows x64 桌面与后台

Windows 包自带 Python 运行时。桌面主程序使用 .NET Framework 4.8 和 Microsoft Edge WebView2 Evergreen Runtime。从开始菜单选择「MIMI Studio」或双击对应目录中的 `Bridge Studio.exe` 打开工作台，渲染异常可退出后用 `--cpu` 尝试软件渲染。

## 选择启动方式

| 启动方式 | 重新打开 | 退出 |
|---|---|---|
| 开始菜单或 `Bridge Studio.exe` | 单击托盘图标或再次打开主程序，恢复窗口或连接原后台 | 托盘右键或「设置 → 维护 → 退出后台服务」 |
| `Bridge Studio.exe --start` | 仅启动后台，单击托盘图标打开桌面工作台 | 托盘右键或确认是 `background` 后使用 `--stop` |
| `启动面板.cmd` 或 `bin\comfyctl-web.cmd` | 默认带 `--tray`，在终端核对地址 | 回到启动终端或使用托盘菜单 |

不同目录的副本各有自己的后台、托盘和 WebView2 数据。并行运行时请分别设置 `config.json` 的 `web_port`，并使用独立数据目录。桌面固定回环监听，网页脚本遵循 `config.json` 的 `web_host`。手动运行 `py/main.py web` 时可加 `--tray`。托盘仅在 Windows 生效，后台图标可在任务栏设置中显示，图标初始化失败时可从浏览器访问实际端口。右键「打开程序所在目录」可确认副本。

## 关闭主窗口

第一次点 × 时选择并记住关窗行为。右键托盘图标，在「关闭主窗口时」里可以改选或选择「恢复询问（默认）」。取消会保留窗口和原设置。最小化只收起窗口到任务栏。

- 挂起到托盘会隐藏窗口，保留页面以便快速恢复。
- 纯后台会释放主窗口、工具窗口和嵌入页。单击托盘图标重新连接同一个服务，工作台会恢复草稿和任务记录。
- 完全退出会停止后台服务。有未结束任务时还需确认。停止派发后，已交给 ComfyUI 的任务仍可能继续执行。
- 智能判断会在有未结束任务时进入纯后台，空闲时完全退出。

工作台先保存草稿并确认后台已接管提交。保存失败、接管未确认或超时会保留窗口，请核对任务记录后重试。后台已接管的待核对回执可在恢复窗口后查看。托盘菜单可查看任务进度、暂停后续派发或恢复派发。

## 查状态和端口

在 Windows 包根打开 PowerShell，运行只读查询。

```powershell
& '.\Bridge Studio.exe' --status | Out-Host
$LASTEXITCODE
```

`desktop` 或 `background` 会带进程号和端口。`stopped`（3）时还需检查前台脚本，`conflict`（4）时核实服务归属和权限。模型生成任务由 ComfyUI 执行，停机前先核对队列。[停机和备份](../../docs/maintenance.md)

## 打开 ComfyUI 与拖出图片

在顶栏选择本机实例，点「ComfyUI」打开独立页签。启动中可按批次查看日志，服务就绪后重新检测。切回工作台会保留画布，关闭页签后服务继续运行。网页版或远程实例使用浏览器打开。

在图库按 Alt 拖动或长按约 0.45 秒拖出文件。选择原图、无数据副本或 BridgeShare 后，等副本就绪再松手。多选拖出最多 64 项。[图库操作](../../docs/user.md)

## 维护程序与构建

包根的 `卸载 Bridge Studio.exe` 是独立 x64 .NET Framework 4.8 WinForms 工具，可离线运行，无需 Python、WebView 或提权。安装版从「已安装的应用」卸载，重新运行安装器可修复。便携版可预览后移走或恢复已核验程序文件。[卸载、恢复与票据用法](../../docs/upgrade.md)

在独立 Windows x64 构建目录使用 .NET Framework 4.8 编译器。`tools/portable.py` 先准备公开源码和桌面组件，再由 `companions/desktop/build_removal.py` 绑定清单并编译卸载器。用可信渠道的 `SHA256SUMS` 核验发布附件。[构建、测试与发行](../../docs/release.md)
