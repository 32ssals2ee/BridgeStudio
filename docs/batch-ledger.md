# 后台批次服务 v1

服务接受[本地服务约定](contracts-v1.md)的有序请求。每批 1 至 50 项，每项传已注册的 workflow、params 和可选的 draw 结果。draft_id 与 revision 成对传入。target 填当前已注册实例 ID。操作 ID 由调用方生成并在首次调用前保存，接管响应丢失时用原 ID 查询或提交相同请求。主动重抽或更改输入时生成新 ID。

## 面板与能力入口

面板通过本机管理员会话调用。宿主校验来源、回环地址、Host 与写请求的同源 Origin。成功响应读取 data，失败读取 error.code、message 和 hint。

| 面板请求 | batch 插件能力 | 数据 |
| --- | --- | --- |
| POST /api/batches | batch.accept | 请求体为有序接管请求。整批落账后返回摘要并唤醒工作线程。 |
| GET /api/batches?operation_id=op1 | batch.get | 返回对应批次摘要。能力参数为仅含 operation_id 的对象。 |
| GET /api/batches | batch.recent | batches 包含最近 20 批和全部未结束批次，去重并按接管时间倒序排列。能力可传 limit，0 至 100，0 只取未结束批次。 |
| POST /api/batches/control | batch.control | 请求体提供 operation_id 和 action，支持 pause、resume、cancel、priority、schedule、after_complete。priority 另传 priority=front/high/normal/low，schedule 另传带时区的未来 scheduled_at，传 null 清除定时。after_complete 另传 after_complete_version、notify、release_model。调度修改携带摘要中的 schedule_version。仅 cancel 可加 job_id 指定一项。返回本地登记后的摘要。 |

摘要包含批次标识、目标实例、paused、finished、状态计数 counts 和有序 items。带调度的批次还返回 priority、scheduled_at、schedule_version 与 queue_position。每个摘要还返回 after_complete，包含 notify、release_model、version、state、notify_state、release_state、reason、notified_at 和 released_at；没有配置记录的旧批次返回关闭状态和 version 0。progress.total 为项数，progress.done 合计 completed、cancelled 与 failed。子任务包含 job_id、状态、取消标记、已确认的 prompt_id 和产物引用。接管时按规范化 JSON 比较原请求，忽略对象键顺序，保留数组顺序、值类型、目标、版本与抽取结果。输入冲突返回 409 operation_conflict。

可信本机 AI 通过[标准流网关](agent-gateway.md)确认后接管，凭操作 ID 查询精简摘要。网关逐次检查当前回环实例和原始地址，后台按同一账本调度。batch.list 继续读取旧 CLI 记录。

## 宿主调用

使用[合成样本](contracts-v1.json)时，先在隔离环境注册 local 实例和 moss 工作流。下例中的 request_context 供可信后台线程使用，面板请求使用宿主已验证的上下文。

~~~python
from agentbridge import plugins
from agentbridge.services import batch

with plugins.request_context('admin', '127.0.0.1'):
    request = {'operation_id': 'op1', 'target': 'local', 'draft_id': 'd1', 'revision': 3,
               'items': [{'workflow': 'moss', 'params': {'seed': 101}}]}
    accepted = batch.accept(request)
    op = accepted['operation_id']
    current = batch.get(op)
    inputs = batch.get(op, include_inputs=True)
~~~

- batch.get 的 include_inputs=True 供本机管理员在服务内查阅原请求、最终参数和执行图摘要。面板与网关使用默认摘要。
- 受信适配器对单项任务固定 run_api.submission_target()，用 run_api.prepare_graph 或 prepare_submission 生成执行图。在同一实例预检、复核目标后调用 batch.accept_prepared(request, prepared)。请求须带 draft_id、revision 和原始单项参数，可附场景快照。重试按原请求取回首次冻结的图与参数。面板与网关只接受由宿主展开的工作流请求。
- Web 服务启动后由持有 worker.lock 的宿主调用 batch.recover()，接管、恢复和取消时唤醒，并定期检查其他进程的登记。每批先核对再按顺序继续可派发项。网络等待均在写事务外，窗口可以在接管确认后释放。宿主停止时在发送前检查停止信号，在途请求继续登记回执，线程结束时释放所有权。
- batch.pause(op) 持久暂停后续派发，batch.resume(op) 恢复派发资格。面板控制通过 batch.cancel(op, defer=True) 登记取消，传 job_id 只取消一项。未发项直接进入 cancelled。在途项先记 cancel_requested，后台核实定向取消回执、已移出待执行队列或历史中断后才记 cancelled。若上游先完成，保留实际结果。上游缺少定向取消能力时，运行中任务继续等待终态。
- 新创作批次可以按 front、high、normal、low 排列，并用带时区的 scheduled_at 延迟到指定绝对时间。等待位次只计算同一实例和地址中已到时、未暂停的待派发批次。调度修改使用 schedule_version 做并发校验，已投递项目不会被撤回或重复发送。
- 每个批次可在接管请求中带显式 `after_complete: {notify, release_model}`，两项都是布尔值且默认关闭；不带该字段的旧请求保持原行为。未结束且未请求取消的批次也可通过 `action=after_complete`、摘要中的 `after_complete_version` 和两个布尔值调整配置，版本不符或已终结返回 version_conflict。
- 后台 worker 在全部子任务终结后触发通知标记。释放模型只在所有子任务均为 completed、批次未请求取消、原实例仍注册同地址且权限复核通过、该实例当前队列为空时执行。配置和执行均保留原实例及原地址，不会因当前活动实例切换而改投。配置关闭、取消、失败、未全部成功或原实例/权限失效时保留可见跳过、受阻或失败原因。
- 释放模型复用 `status.release_models` 入口，并在发请求前以事务把状态从 pending 写为 sending。成功后记 done；网络或上游失败记 failed。进程在 sending 中断时保留“待核对”，重启不自动重发，防止重复释放。通知状态完成后由本机管理员任务中心触发一次页内提示和已授权的系统通知，通知时间戳与本地已见记录用于跨刷新去重。
- 可信宿主托盘可直接调用 batch.tray_summary()、batch.tray_pause()、batch.tray_resume()。后两项批量控制未结束批次。三者返回 active、paused、remaining、receipt_unknown，依次为未结束批次、其中已暂停批次、未结束子任务和待核对回执的数量。

## 恢复依据

全局状态目录下的 batches/ledger.sqlite3 持久化接管请求、实例 ID 与地址、经图片暂存和 before_run 处理的参数及执行图。旧 CLI 的 JSON 批次继续由 batch list、show 和 resume 管理。重启沿用冻结的执行图，原插件和工作流文件可离线。外部图片引用仍依赖原实例保留对应文件。切换实例后暂停新投递，核对只访问仍注册且获准的原地址。blocked 字段给出本轮阻塞原因，修复实例或连接后再调度。

投递先预检并提交 submitting 状态，再发送一次 /prompt，携带 extra_data.bridge_job_id。严格回执确立 prompt_id。预检拒绝或明确的上游拒绝记 failed。未确认回执或进程中断保留 receipt_unknown，后续只核对原实例的队列和最近 100 条历史。要求唯一的投递标记、有效任务号和匹配的执行图摘要。已有 prompt_id 时还可按号查询历史。缺证据时保留待核对，由用户决定后续操作。摘要用 finished 标明是否全部终结，counts 显示各状态数量。

## 离线验证

安装项目依赖后运行下列命令。测试使用临时工作流、隔离状态目录和回环模拟服务，包含 20 项批次的第 3 项上游已收但响应丢失，以及投递后子进程异常结束。

~~~powershell
python -B -X utf8 tests/offline.py tests/test_batch_ledger.py
python -B -X utf8 tests/offline.py tests/test_batch_prepared.py
python -B -X utf8 tests/offline.py tests/test_batch_http.py
python -B -X utf8 tests/offline.py tests/test_batch_worker.py
python -B -X utf8 tests/offline.py tests/test_batch_gateway.py
~~~
