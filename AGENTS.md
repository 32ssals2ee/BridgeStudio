# Bridge Studio 开发约束

1. 先找实际入口和调用方。用临时实例、合成文件和模拟服务，从 CLI、HTTP、插件能力或界面复现问题。先看旧实现因目标行为失败，再验证返回值、文件、队列或页面。写操作按风险覆盖拒绝、中断、重复提交与恢复。
2. 沿现有路径改动。复用已有的校验、事务、锁和错误协议，删掉被替代的分支、导入、监听和测试夹具。只在输入边界校验确有来源的坏数据。每条兼容路径都要能指向真实调用方或旧格式及其合成样本。
3. 在能恢复的位置捕获具体异常。未知错误向上抛，宿主隔离插件等边界要报告阶段和脱敏原因。禁止用空结果、假成功或无声重试掩盖故障。清理失败须保留原始错误。
4. 改热路径先测基线。同机、同输入复测冷启动与缓存命中，记录规模、次数、耗时分布及相关内存或 I/O。检查缓存失效与并发写入。插件调度可运行 `python -I -B -X utf8 tests/offline.py tests/bench_plugin_bus.py`。
5. 只提交本次需要的公开文件。禁止提交真实配置、令牌、素材、提示词、日志、用户路径或运行状态。检查暂存区和发布白名单；隐私检查只报告文件、行号与类别。新增随包文件在 `tools/source_release.py` 登记。

在开发副本运行受影响的行为测试和以下检查。增量命令比较 Git 跟踪的 Python 源码，先暂存新增文件。本地检查未提交修改用 `HEAD`，检查一批提交时换成改动前的提交。离线源码包可直接运行静态套件。发布前按 [发行指南](docs/release.md) 验收。

```powershell
python -I -B -X utf8 tests/offline.py tests/test_static_gates.py
python -I -B -X utf8 tests/offline.py tests/test_static_gates.py --base HEAD
python -I -B -X utf8 tools/source_release.py --check
```
