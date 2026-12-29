# BridgeStudio 插件联动与回执处理交接

[PR #15](https://github.com/LeafOwO/BridgeStudio/pull/15) 基于 `b9a112f`，功能和测试提交截至 `0a5dd4a`。沿用 0.21.8 的 35 个顶层插件、能力接口和加载顺序。无需迁移数据库、清空任务记录或修改现有配置。本文件供仓库维护者使用，离线发行包中的操作说明见[插件管理](plugin-management.md)和[创作中心](../plugins/creative_studio/README.md)。

## 从哪里接手

在独立开发副本中先检查 `git status -sb`，获取最新的 `origin/main` 后从该分支开始后续开发。可用 `git merge-base --is-ancestor 0a5dd4a HEAD` 确认当前分支包含本次功能提交。操作前保留其他人的未提交修改。测试使用临时配置和合成数据，避免连接在用实例。

| 变更 | 代码入口 | 维护时应保留的行为 |
| --- | --- | --- |
| 测试隔离、任务回执与核对 · `b7246d9` | [平台夹具](../tests/test_plugin_platform.py)、[任务记录](../plugins/creative_studio/jobs.py)、[出图界面](../plugins/creative_studio/static/app.js) | 在模块开始时创建夹具，成对恢复环境、模块与导入路径。相同本地 ID 只提交一次。 |
| 能力索引、影响提示与目录复用 · `66c0861` | [宿主](../py/agentbridge/plugins.py)、[目录](../py/agentbridge/plugin_catalog.py)、[插件管理页](../web/static/plugin-manage.js) | 启停、重载、卸载和恢复时同步发布索引。只复用处理函数的参数个数，每次调用仍检查权限。 |
| 兼容性与发布回归 · `0a5dd4a` | [开发指南](plugin-dev.md)、[管理测试](../tests/test_plugin_management.py)、[发布运行器](../tests/run_release.py) | 新插件使用 API 2，保留 API 1 的 hello。测试直接复制开发指南中的示例，调整示例时同步核对测试和离线手册。 |

## 增加一项跨插件功能

1. 在调用方的 `manifest.json` 增加操作声明。例如创作中心提交出图依赖出图插件。

   ```json
   {
     "uses": [
       {"provider": "run", "capability": "run.submit", "operation": "提交页面出图任务"}
     ]
   }
   ```

2. 提供方和操作必填。直接使用路由或面板时可省略能力名，此时宿主只检查提供方是否加载。每份清单最多读取前 64 项。声明用于提示，不会授予权限、改变加载顺序或级联停用。动态选取提供方时仍需在执行前判断。
3. 调用能力时显式指定提供方，处理能力缺失和同名冲突。使用 `GET /api/plugins` 中的 `catalog[].dependencies` 检查可用性，核对提供方的 `impacts` 是否列出正确操作。正常启停后管理页、面板和状态卡共享同一份目录。高频路径只查所需能力，避免读取完整目录。
4. 为新联动补充[合并宿主回归](../tests/test_merged_host.py)。覆盖提供方关闭、重新启用、重载、同名提供方和无关操作。当前有 14 份清单声明 74 项联动，未声明的动态关系不会自动出现。

## 故障核对

- **画风档案库**。关闭 `intake` 前，检查提示词工作台、LoRA 中心、Civitai 中心、群聊采集箱和群聊采集器的受影响操作。恢复后检查这五个入口和面板是否重复注册。
- **出图**。关闭 `run` 后应仍能编辑、保存、回填和导出。重新启用后再次点击出图即可重新检查。轻量查询为本机管理员接口 `POST /api/creative_studio/availability`，确认前仍要检查，批量中途丢失提供方时停止后续页面。
- **回执未知**。先用提交时间、工作流和本地记录 ID 定位记录，再打开任务中心人工确认队列和历史。没有有效 `prompt_id` 时不能精确查询后端历史，禁止自动重发。只有实际查询成功才更新 `last_checked_at`。并发查询不得覆盖终态或 `retry_id`。旧记录原样保留。

## 验证与后续

从仓库根目录运行，使用已安装项目依赖的 Python 3.14 和 Node.js 24。

```powershell
python -I -B -X utf8 tests/offline.py --plugin-discovery
python -I -B -X utf8 tests/offline.py --plugin-reverse
python -I -B -X utf8 tests/offline.py tests/test_merged_host.py
python -I -B -X utf8 tests/offline.py tests/test_creative_studio.py
node --test tests/plugin-manage-ui.test.cjs tests/creative.test.cjs tests/bridge-sdk.test.cjs
python -I -B -X utf8 tools/build_manual.py
python -I -B -X utf8 tools/source_release.py --check
python -I -B -X utf8 tests/run_release.py
```

本地标准回归通过 1,024 项 Python、263 项 JavaScript 和 74 个脚本语法检查，零跳过。同进程正序连续三轮和逆序各 36/36。正逆序检查不重复计入总数。源码 ZIP 解压重建后哈希一致。

性能复测使用 `python -I -B -X utf8 tests/offline.py tests/bench_plugin_bus.py`。在基线和本分支用同一脚本交替运行三次，每次取七轮中位数，再取三次中位数。能力查找由 7.131 降至 1.838 微秒，简单调用由 13.685 降至 4.657 微秒，目录生成由 8.075 降至 2.438 毫秒。该基准不包含模型推理、业务网络和 GPU 出图。

下一轮优先在隔离浏览器中检查启停确认框、编辑恢复和任务中心跳转。真实 ComfyUI、GPU、外部账号以及 `windows-full` 尚未验证。若同时接入 [PR #14](https://github.com/LeafOwO/BridgeStudio/pull/14)，请用最新分支复查创作中心、手册和合并宿主测试。此前仅在 `c7bb30e` 上试合并过。

## 回退

从最新主分支单独建回退分支。核对 PR #15 的实际合并提交及其第一父提交后，用 `git revert -m 1 <合并提交 SHA>` 撤销这一版，经标准回归后提交回退 PR。更新运行副本时保留工作区、配置与 SQLite 记录，重启宿主并刷新浏览器。回退后旧界面缺少异常回执保护，重试前务必先核对任务中心。
