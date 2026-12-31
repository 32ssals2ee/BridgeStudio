# 安装与首次启动

已有旧版先[退出托盘后台并备份](maintenance.md)，再按[升级指南](upgrade.md)选择升级或迁移。从 [GitHub Releases](https://github.com/LeafOwO/BridgeStudio/releases) 取得所需附件和同一版本的 `SHA256SUMS`。下表是已发布的 Bridge Studio v0.33.1 附件。安装独立版时，请核对安装器标题为「MIMI Studio 安装程序」。

| 附件 | 适用场景 | 解压或安装后的入口 |
|---|---|---|
| `BridgeStudio-v0.33.1-win64-setup.exe` | Windows x64 日常使用，按当前用户安装 | 开始菜单中的 Bridge Studio |
| `BridgeStudio-v0.33.1-win64.zip` | 便携使用或单独试用 | `BridgeStudio` 目录下的 `Bridge Studio.exe` 或 `启动面板.cmd` |
| `BridgeStudio-v0.33.1-source.zip` | 用自己的 Python 环境运行、开发或测试 | `agent-bridge` 目录下的 `py/main.py` |

在下载目录打开 PowerShell，按文件名逐项核对 SHA-256。摘要不符时重新核对下载来源和版本。

```powershell
Get-FileHash -Algorithm SHA256 .\BridgeStudio-v0.33.1-*
```

## 安装 Windows 版

1. **安装包**。双击安装器，点「立即安装」。MIMI Studio 默认安装到 `%LOCALAPPDATA%\Programs\MIMI Studio`，开始菜单和「已安装的应用」中显示为「MIMI Studio」。与 Bridge Studio 并存时，请为两者各选一个独立目录。**便携包**。完整解压到新的本机可写 NTFS 目录，保持 EXE、`runtime`、`desktop` 和 `MANIFEST.json` 同处一份副本。维护工具需要本机目录，避开网络共享、压缩包内部和目录联接。
2. 在程序根目录运行下方版本命令，应显示 `agent-bridge 0.33.1`。Windows 包自带 Python。安装器和桌面程序需要 .NET Framework 4.8，桌面窗口还需要 Microsoft Edge WebView2 Evergreen Runtime。
3. 共享电脑或使用反向代理的用户先按下一节设置登录。个人电脑可从开始菜单打开。独立版沿用 `Bridge Studio.exe` 和 `卸载 Bridge Studio.exe` 文件名，双击前请核对所在目录。想用系统浏览器时，选择 `启动面板.cmd`。同一实例只启动一次。

```powershell
.\runtime\python.exe -I -B -X utf8 py/main.py --version
```

## 选择登录方式

默认只监听本机回环。直连网页来自回环、`Host` 为 `127.0.0.1`、`localhost` 或 `[::1]` 且端口与实际监听一致时，页面默认建立管理员会话。本机直连的 Image Meta Inspector 3.8 在此条件下也能探测、扫描、入库、管理标签和唤起桌面。普通 API 客户端需要认证。

**共享电脑或反向代理**请在首次启动前于实例根目录创建 `config.json`，已有文件只改对应字段。运行中更改配置需完全退出 Studio 再启动。若本机代理去掉转发标记并重写为匹配的回环 Host，服务端可能把代理视作本机直连。

```json
{
  "local_auto_login": false
}
```

首次启动缺少可用身份时，Studio 会将新管理员 token 写入该实例的 `config.json`。需要显式登录时在本机查看并保管令牌。终端输出只用于核对地址和端口。[隐私与认证](../SECURITY.md)

## 确认打开的是哪一份 Studio

桌面端从所在目录读取 `config.json`，默认在本目录的 `.state` 中保存资料，浏览数据放在 `.state/desktop/WebView2`。同时启动两个版本时，先在其中一份的 `config.json` 设置不同的 `web_port`，例如 `{"web_port": 8197}`。已有配置只改该字段。为各自的 `data_dir` 选用独立位置，避免两个后台写入同一份库。

- 默认网页地址为 `http://127.0.0.1:8196/`。改过端口时以 `config.json` 的 `web_port`、前台启动终端或桌面服务状态中的 `port=` 为准。桌面窗口本身不显示端口。
- 在 Windows 包根的 PowerShell 运行 `& '.\Bridge Studio.exe' --status | Out-Host` 检查桌面服务。首次关窗会询问并记住选择。右键托盘图标可修改关窗行为、恢复询问或退出后台服务。[桌面服务和托盘](../companions/desktop/README.md)
- 浏览器可直接打开包根 `00-使用与维护手册.html`。想先体验本地功能，请把一张保留参数的测试图拖进「图库」，打开详情，核对后关闭。确认需要保存时再选库入库。[从一张图开始](user.md)

## 第一次连接 ComfyUI

1. 在 ComfyUI 中跑通一个简单工作流，记下实际地址、模型名和输出目录。常用地址为 `http://127.0.0.1:8188/`。Studio 的 `8196` 端口用于管理界面。
2. 打开首次设置或「创作 → 出图参数 → 配置工作流」。扫描常用位置，或输入包含 `main.py` 和 `comfy/` 的目录后点「扫描此目录」。若目标未出现，直接选择文件。
3. 可以选内置模板，也可在工作流工具台勾选、输入路径、粘贴或拖入 JSON。先点「预览（不写入）」，核对提示词槽、模型、参考图和种子，再点「导入并写入」。UI 画布图需要在线读取 `/object_info`。[格式、模板与扫描范围](../plugins/toolflow/README.md)
4. 在创作台选中工作流，检查实际模型名，把次数和每批张数设为 1。点「预检」，处理缺失项。需要实际出图时再点「生成」。在「任务中心」记录编号并核对输出文件。[缺模型、空库和回执排障](troubleshooting.md)

## 局域网访问

桌面入口固定回环监听。确需局域网访问时，在实例 `config.json` 设置 `"web_host": "0.0.0.0"`，按可信网段收紧 `web_allowed_cidrs`。用 `启动面板.cmd` 或 `py/main.py web` 启动，从另一台设备使用终端打印的局域网地址和实际端口登录。非回环监听下网页和节点均需验证。

Windows 防火墙需要放行时，核对端口后用管理员 PowerShell 执行 `.\tools\harden_firewall.ps1 -Apply`，另行检查原有规则。HTTP 明文传输，服务仅用于受信网络。

## 从源码运行

需要 Python 3.10+。在源码根目录运行以下命令。`requirements.txt` 包含 `requests`、`Pillow` 与 `cryptography`，Windows 以外系统改用虚拟环境的 `bin/python`。

```powershell
python -m venv .venv
$py = '.\.venv\Scripts\python.exe'
& $py -m pip install -r requirements.txt
& $py -I -B -X utf8 py/main.py --version
& $py -I -B -X utf8 py/main.py web --host 127.0.0.1 --open
```

关闭网页后，前台服务仍在运行。停机时回到对应终端结束该服务。完整标准回归还需 Node.js，桌面构建和 Windows 验收另需配套环境。[发行说明](release.md)
