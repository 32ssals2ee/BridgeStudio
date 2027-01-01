# 作品历史与工作流接力

本机管理员可从任务中心的「作品历史」、展开批次后的「生成记录」或图库详情的「作品历史与接力」进入。按工作流、操作 ID、任务号或文件名搜索。图库按原输出目录和相对文件名查找，重名时核对实例、时间和任务号。每件作品可查看实际参数、种子、抽取结果、配方与素材版本、正式产物，以及来源和后续阶段。

- **恢复草稿**。先在创作台选好原工作流和模式，再打开作品并确认。恢复使用当前编辑快照，过期、固定或不可见字段由草稿编辑器整单拒绝。成功后可撤销，生成仍需另行确认。
- **换种子生成**。从已完成作品选择要改的种子。沿用原执行图，只修改选中的种子端口。种子使用十进制字符串，范围为 0 至 18446744073709551615。缺少可编辑映射时可恢复草稿后调整。
- **接力生成**。先在创作台选好下一工作流及参数，再从已完成阶段选择正式图片和下一阶段的图片输入。每次确认建立一个新阶段。回到中间阶段另选参数即可分支。失败时打开对应作品选择「重试失败阶段」，只重试该项，沿用冻结的输入与上传引用。
- **提取入库**。启用素材库后勾选提示词库、画风库或两者，可附所选图片预览。提示词和参数沿用本次执行。入库回执记录资源版本，素材库按内容去重。原片及其元数据留在原位置。
  - **按本次执行提取**（默认）。保存生成时实际生效的 LoRA 栈。整组关闭时，组内各行都记为关闭。
  - **另存可编辑配方**。有 LoRA 分组的作品可选。保留经核对的阶段、组序、整组开关、逐行开关、双权重，以及已有的组和行版本。缺少原草稿修订、映射变化或与执行栈不符时，回执会列出仅保存执行值的组。

在画风库打开副本，选择“应用画风”并确认目标组，即可在创作台重新启用整组。空组默认跳过，手动指定目标才会清空该组。

## 本机接口

使用面板的同源管理员会话调用 POST，读取响应的 data。错误沿用 code、message、hint。下例中的 ID 使用相应服务实际返回的值。

~~~js
const path = '/api/studio/works';
const recipe = {scope, recipe_id, version};
const page = await post(path, {action:'list', recipe, limit:30});
const {job_id} = page.items[0];
const work = await post(path, {action:'detail', job_id});
const preview = MimiDraft.snapshot();
const recall = await post(path, {action:'restore', job_id});
if (recall.workflow === preview.content.workflow && confirm([...recall.warnings, '恢复草稿？'].join('\n'))) {
  MimiDraft.apply(recall.patch, preview);
}
~~~

| /api/studio/works 操作 | 请求和响应 |
| --- | --- |
| list | 可传 q、operation_id、output（scope、relative）、resource（scope、resource_id、version）或 recipe（scope、recipe_id、version）。完整版本筛选后分页。limit 默认为 30，取 1 至 100。保持筛选条件并传 cursor 为上页 next_cursor，返回 null 时结束。 |
| detail | 传 job_id。摘要外提供 params、seeds、seed_fields、models、draw、recipe、materials、references、selected、loraDrafts、extracted、origin、children、warnings、mode、template_id、graph_hash。outputs 是正式产物，output_current 表示原实例与当前输出目录匹配。 |
| restore | 传 job_id，返回 workflow、patch 和 warnings。patch 中每个 LoRA 组使用 loraDrafts[字段名].stack，保留重复、次序、开关与模型和 CLIP 权重。 |
| extract | 传 job_id、当前素材 scope、目标库 ID 数组 targets 及 confirm 为 true。可选从零开始的 output_index 附上预览。group_mode 选 execution（默认）或 editable。返回 scope、resource_id、version、duplicate 和 preview_ready。editable 另返回 warnings 数组，列出分组核对提示。 |

向 /api/studio/relay 提交 action、job_id、operation_id、原实例 target 及 confirm 为 true。成功返回[后台批次摘要](batch-ledger.md)。

| 操作 | 额外输入 |
| --- | --- |
| branch | output_index、workflow、params、slot、draft_id、revision。使用已保存草稿的修订号，传当前参数，图片槽由服务端按原产物填写。 |
| reseed | seed，多种子工作流另传 seed_field，值取 seed_fields 中的 key。 |
| retry | 只接受已确认失败的阶段。重试再次失败时，从新的失败项继续。 |
| resume | 上传完成但接管中断时，仅传原 operation_id、target、action 和 confirm。服务从持久回执续接。 |

## 重开与核对

确认前生成操作 ID，同一请求重试沿用原 ID。输入改变须换新 ID，冲突返回 409 operation_conflict。重开后点「核对接管」，查询 GET /api/batches?operation_id=原操作ID。已接管的任务由后台核对队列与历史。投递未确认时保留 receipt_unknown。尚无批次时可用「续接已上传阶段」恢复已有上传回执的步骤。遇到 upload_unknown 先核对原实例的输入文件，服务会停止重复上传。

批次账本版本 2 按内容复用模板和字段映射。模板加输入差异能逐字节还原规范化执行图时保存差异，动态执行图则按内容保存整图。每次读取都核对摘要。旧账本的完整图继续可用，缺少历史映射时，仅对当前映射与原图、原参数可核对的字段提供回填。旧 CLI JSON 批次继续由 batch list、show、resume 管理，原两阶段 /api/studio/chain 预览和提交方式沿用原协议。

工作流、模型和来源不可用时仍可查看冻结记录。模型提示按本机已配置目录检查，执行前由原实例预检。图片引用依赖原实例保留文件。
