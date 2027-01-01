# 维护插件联动和提交回执

本文供仓库维护者定位宿主与插件之间的行为。用户操作见[插件管理](plugin-management.md)和[创作中心](../plugins/creative_studio/README.md)。设计沿革见 [PR #15](https://github.com/LeafOwO/BridgeStudio/pull/15)。实际接口和能力目录以当前检出为准。

## 定位问题

先在隔离副本确定复现路径。需要验证能力不可用时，从管理页临时关闭提供方，记录操作提示和恢复后的结果。用合成数据与模拟 ComfyUI，保留工作树中他人未提交的修改。

| 变更 | 代码入口 | 维护时应保留的行为 |
| --- | --- | --- |
| 测试隔离、任务回执与核对 · `b7246d9` | [平台夹具](../tests/test_plugin_platform.py)、[任务记录](../plugins/creative_studio/jobs.py)、[出图界面](../plugins/creative_studio/static/app.js) | 在模块开始时创建夹具，成对恢复环境、模块与导入路径。相同本地 ID 只提交一次。 |
| 能力索引、影响提示与目录复用 · `66c0861` | [宿主](../py/agentbridge/plugins.py)、[目录](../py/agentbridge/plugin_catalog.py)、[插件管理页](../web/static/plugin-manage.js) | 启停、重载、卸载和恢复时同步发布索引。只复用处理函数的参数个数，每次调用仍检查权限。 |
| 兼容性与发布回归 · `0a5dd4a` | [开发指南](plugin-dev.md)、[管理测试](../tests/test_plugin_management.py)、[发布运行器](../tests/run_release.py) | 新插件使用 API 2，旧 API 1 示例仅在开发仓库中保留。测试直接复制开发指南中的示例，调整示例时同步核对测试和离线手册。 |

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
4. 为新联动补充[合并宿主回归](../tests/test_merged_host.py)。覆盖提供方关闭、重新启用、重载、同名提供方和无关操作。用当前清单的 `uses` 与目录逐项对照，动态关系需单独验证。

## 故障核对

- **画风档案库**。关闭 `intake` 前，检查测试中心、LoRA 中心、Civitai 中心、群聊采集箱和群聊采集器的受影响操作。恢复后检查这五个入口和面板是否重复注册。
- **出图**。关闭 `run` 后应仍能编辑、保存、回填和导出。重新启用后再次点击出图即可重新检查。轻量查询为本机管理员接口 `POST /api/creative_studio/availability`，确认前仍要检查，批量中途丢失提供方时停止后续页面。
- **回执未知**。先用提交时间、工作流和本地记录 ID 定位记录，再打开任务中心人工确认队列和历史。没有有效 `prompt_id` 时不能精确查询后端历史，禁止自动重发。只有实际查询成功才更新 `last_checked_at`。并发查询不得覆盖终态或 `retry_id`。旧记录原样保留。

## 自动化验证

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

插件同进程正逆序用于发现夹具泄漏，两轮各自都应与独立套件的用例总数一致。目录生成和能力查找优化可用 `python -I -B -X utf8 tests/offline.py tests/bench_plugin_bus.py` 实测。基线和修改版使用同一份脚本交替运行，记录七轮中位数、重复次数与环境。指标只覆盖宿主层，网络和 GPU 生成需分开测量。

## 集成检查与回退

在隔离浏览器检查启停确认框、未保存草稿、面板恢复和任务中心跳转。对提供方关闭、旧版回退、批次中断、重载失败及迟到响应分别核对状态与可重试范围。使用真实 ComfyUI、GPU、外部账号或 Windows 桌面时，在验收记录中标明实际环境和覆盖范围。

回退前确定实际引入行为的提交和后续依赖，在单独分支撤销相应改动并运行上方回归。保留工作区、配置和 SQLite 记录。恢复宿主后刷新浏览器，核对原任务和历史，再决定是否重试。
