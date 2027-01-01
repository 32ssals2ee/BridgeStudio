# 独立插件仓库

按需下载与主程序版本配套的单个 ZIP。[仓库索引](downloads/index.json)列出插件 ID、版本、最低宿主版本、包名和 SHA-256。点击下表文件名，在仓库文件页选择「Download raw file」后核对发布方、版本和摘要。

| 下载文件 | 来源 | 用途 |
| --- | --- | --- |
| [training.zip](downloads/training.zip) | 第三方 | LoRA 炼制与打标，使用本实例已有的训练环境 |
| [anima_tags.zip](downloads/anima_tags.zip) | 官方可选 | 按需导入 Anima 标签快照 |
| [qqcollect.zip](downloads/qqcollect.zip) | 官方可选 | 独立群聊采集器 |
| [qqinbox.zip](downloads/qqinbox.zip) | 官方可选 | AstrBot 收件箱 |

## 手动安装和升级

1. 本机管理员打开「插件管理」，选择下载的 ZIP，点「安装本地插件包」。也可将索引和下载的包放在全局状态目录 `.state/plugin_repository/`，刷新仓库后选择相应版本。
2. 核对权限和来源，确认安装。首次安装默认关闭。在「已安装」中点「启用」，按需打开对应面板或功能。炼制的「启用本机训练」需要单独设置，每次启动任务都需确认数据集版本。环境布局见[炼制说明](plugins/training/README.md)。
3. 更新时用「升级本地插件」或仓库升级。程序按插件 ID 记录旧版本，支持在「插件管理」选择可用回滚版本。受审面板还需匹配当前宿主的文件摘要。遇到不兼容或校验失败时，取回与当前宿主配套的包。卸载默认保留实例资料，重新安装后可继续使用。

## 构建和发布

在包含 `optional/plugins/` 的完整开发仓库根目录运行。输出目录必须是尚未使用的新路径，其父目录须已存在。

```powershell
python -I -B -X utf8 tools/plugin_package.py repository --out plugin_repository
```

将生成的 `index.json` 和四个 ZIP 作为独立仓库文件发布。需要单独构建或检查某个版本时，可在另一个空位置执行以下命令。

```powershell
python -I -B -X utf8 tools/plugin_package.py build --plugin training --out training.zip
python -I -B -X utf8 tools/plugin_package.py verify --package training.zip
Get-FileHash -Algorithm SHA256 training.zip
```

包内 `PLUGIN_PACKAGE.json` 包含版本与逐文件摘要。宿主使用受信发行清单核对 `tools/optional-plugins.json`，再校验完整载荷。发布新版本须先审查插件内容和权限，更新对应文件摘要，再构建配套的主程序与插件仓库。专属回归位于 `optional/tests/`。炼制的 Python 和前端入口分别是 `test_training.py` 和 `training.test.cjs`，使用独立临时实例和合成素材。
