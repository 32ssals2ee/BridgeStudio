# Bridge Studio · 离线复现包

[返回审计报告](../README.md) · 网页版合成输出使用 `.observed.txt` 后缀。请将本目录复制到独立的短路径再运行，测试对象使用干净基线副本。

审计基线 `LeafOwO/BridgeStudio` 的 `4c33c92c42f70e50781c5b8e7a335b96cf46c867`。请在独立的、可写的开发副本和短路径测试目录运行，**不要指向日用安装或真实数据**。脚本取自本次审计，部分按该提交的测试夹具行号抽取，换版先核对。没有自动安装、生成、连接真实队列或向上游提交操作。

## 使用

Windows，已装上游依赖的 Python 3.14、Node 24；仅浏览器探针另需 Edge 与可被 Node 解析的 `playwright-core`。在本包解压目录运行，BRIDGE_QA_ROOT 选上游 Git 副本根目录（不是本包目录）。探针会写临时合成文件；creative 两步需按顺序运行，会更新同目录 JSON。保留原始日志时请在副本上复测。

```powershell
$env:BRIDGE_QA_ROOT=(Resolve-Path (Read-Host '独立的 Bridge Studio 上游开发副本')).Path
python -I -B -X utf8 storage/gallery_probe.py
python -I -B -X utf8 storage/probe.py original
python -I -B -X utf8 storage/probe.py scan
node creative/probe.cjs
python -I -B -X utf8 creative/store.py
python -I -B -X utf8 flow/disk.py
python -I -B -X utf8 flow/queue_probe.py
node flow/form_probe.cjs
node lifecycle/probe.cjs
```

**判断方法**：脚本针对旧版错误行为采证，并非修复后应全绿的测试。有些断言刻意断言旧故障；修复后按报告列出的不变量反向改断言。日志中 `<probes>` 等为路径脱敏占位。`flow/disk.py` 用真实任务缓存和上游 FakeClient；`queue_probe.py` 仅抽取函数做分支对照。浏览器探针使用合成目录、拦截请求，不证明真实后端返回了 404。图库脚本同步两次文件操作来稳定复现窗口，不推断实际频率。Windows 默认不区分大小写，其他文件系统可能无法复现路径别名。

## 覆盖记录

- `audit-new.csv` 原版；`audit-merged.csv` 模拟合入。测试文件引用列只做索引，**不是行覆盖率**；同一测试可引用多个插件。
- `*-summary.txt` 为标准发行测试输出；`*.jsonl` 每行是脚本或套件名、子进程是否正常返回、秒数。总数以 runner 最终汇总为准，不重复计入插件正反序。
- `profile.py` 从仓库外运行原版 runner 并记账，参数为仓库目录和新的空日志目录。Windows 路径较长时仅对 `test_workflow_adapter.py` 加长路径前缀。建议在短路径使用上游原始 `python -I -B -X utf8 tests/run_release.py`。`checks.jsonl` 为追加模式，每次请选择新目录。
