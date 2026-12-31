# 后台批次服务 v1

服务接受[本地服务约定](contracts-v1.md)的有序请求。每批 1 至 50 项，每项传已注册的 workflow、params 和可选的 draw 结果。draft_id 与 revision 成对传入。target 填当前已注册实例 ID。操作 ID 由调用方生成并在首次调用前保存，接管响应丢失时用原 ID 查询或提交相同请求。主动重抽或更改输入时生成新 ID。

## 宿主调用

以下调用会向实例投递任务。使用[合成样本](contracts-v1.json)时，先在隔离环境注册 local 实例和 moss 工作流。请求入口沿用宿主的身份、来源、会话及写保护校验，服务校验 plugins.is_local_admin_context()。下例中的 request_context 供可信后台线程使用，外部请求使用宿主已验证的上下文。

~~~python
from agentbridge import plugins
from agentbridge.services import batch

with plugins.request_context('admin', '127.0.0.1'):
    request = {'operation_id': 'op1', 'target': 'local', 'draft_id': 'd1', 'revision': 3,
               'items': [{'workflow': 'moss', 'params': {'seed': 101}}]}
    accepted = batch.accept(request)
    op = accepted['operation_id']
    sent = batch.dispatch(op, limit=1)
    current = batch.reconcile(op)
    inputs = batch.get(op, include_inputs=True)
~~~

- 接入 POST /api/batches 时把请求体传给 batch.accept。整批落账后将返回值放入成功响应的 data，并唤醒后台派发。对同一操作 ID 比较规范化 JSON，忽略对象键顺序，保留数组顺序、值类型、目标、版本与抽取结果。冲突抛出 operation_conflict。错误使用 CliError 的 code、message、hint 与 run_api.http_status，冲突返回 409。
- GET /api/batches?operation_id=op1 调用 batch.get('op1')。默认返回状态摘要和有序子任务，含 job_id、prompt_id、状态、取消标记及产物引用。include_inputs=True 另取原请求、最终参数与执行图摘要，适用于管理员查阅。仅把阶段、稳定 ID 和错误码写入日志。AI 适配复用同一身份检查和方法。
- 在后台工作线程启动时调用 batch.recover()，之后定期调用或在唤醒时调用。返回本轮处理的未结束批次，每批先核对，再按顺序继续可派发项。多个进程竞争同一批次时，忙的一方返回 busy。需要分时调度时用 batch.dispatch(op, limit=1) 和 batch.reconcile(op)。网络等待均在写事务外，窗口可以在接管确认后释放。
- batch.pause(op) 持久暂停后续派发，batch.resume(op) 恢复派发资格，恢复后唤醒工作线程。batch.cancel(op) 请求取消整批，传 job_id 只取消一项。未发项直接进入 cancelled。在途项先记 cancel_requested，核实定向取消回执、已移出待执行队列或历史中断后才记 cancelled。若上游先完成，保留实际结果。上游缺少定向取消能力时，运行中任务继续等待终态。

## 恢复依据

全局状态目录下的 batches/ledger.sqlite3 持久化接管请求、实例 ID 与地址、经图片暂存和 before_run 处理的参数及执行图。旧 CLI 的 JSON 批次继续由 batch list、show 和 resume 管理。重启沿用冻结的执行图，原插件和工作流文件可离线。外部图片引用仍依赖原实例保留对应文件。切换实例后暂停新投递，核对只访问仍注册且获准的原地址。blocked 字段给出本轮阻塞原因，修复实例或连接后再调度。

投递先预检并提交 submitting 状态，再发送一次 /prompt，携带 extra_data.bridge_job_id。严格回执确立 prompt_id。预检拒绝或明确的上游拒绝记 failed。未确认回执或进程中断保留 receipt_unknown，后续只核对原实例的队列和最近 100 条历史。要求唯一的投递标记、有效任务号和匹配的执行图摘要。已有 prompt_id 时还可按号查询历史。缺证据时保留待核对，由用户决定后续操作。摘要用 finished 标明是否全部终结，counts 显示各状态数量。

## 离线验证

安装项目依赖后运行下列命令。测试使用临时工作流、隔离状态目录和回环模拟服务，包含 20 项批次的第 3 项上游已收但响应丢失，以及投递后子进程异常结束。

~~~powershell
python -B -X utf8 tests/offline.py tests/test_batch_ledger.py
~~~
