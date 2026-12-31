# MIMI Studio 本地服务约定 v1

[合成请求与响应](contracts-v1.json) 定义服务边界及可复用的联调样本。示例 ID 为占位值，测试应替换为实际分配值。样本仅展示必需的投影，响应可增加字段。实施期间按宿主已注册能力发现可用入口。保留既有 POST /api/run、GET /api/job、run.submit 与插件 API 2 行为。新增批次与草稿接口限本机 admin，沿用宿主身份、来源和写保护校验。内部服务复用同一授权与实例校验，错误沿用 ok/data/error 和 code/message/hint，日志仅含阶段、稳定标识和脱敏原因。

## 资源、草稿与抽取

- scope 标识资源库，resource_id 为库内稳定、不透明的字符串，version 指明不可混用的内容版本。根资源记录另含 storage，取值为 managed 或 external。抽取结果、批次接管和重试中的 resource 只保存同一组 `{scope, resource_id, version}`，重开后可原样交给 SDK。文件位置由资源服务管理。集合按引用关联。外部文件不可用保留记录，重新定位须核实版本。旧 asset_id 在原接口继续有效。按 view（image、recipe、family）、filters、sort、cursor、limit 查询，先筛选再折叠，返回 items、counts、next_cursor。以稳定 ID 作为同序次键，版本与手动归类独立保存。
- 进程 SDK 1 读取选定资源须声明并获准 `intake:asset.source`（能力版本 1）。宿主按当前实例和本机管理员授权核验本次调用选定的 `{scope, resource_id, version}`。回调仅接受这三个字符串，返回同一版本的公开元数据，排除整数编号、候选列表与磁盘路径。版本冲突返回 `asset_conflict`，跨库或缺失返回 `not_found`。见[进程插件示例](workers.md)。
- GET /api/draft?draft_id=d1 读取，POST /api/draft 按 revision 比较后保存，首次为 0，成功返回递增版本，过期返回 409 draft_conflict 并保留编辑。format_version 独立版本化，保留未知扩展，遇到更新格式保护原件。草稿保存与批次确认相互独立。
- 通过宿主登记 source、strategy、engine，按提供者、稳定 ID、协议、字段和 supports 发现。来源条目按 source_id 与 entry_id 区分。预览不修改草稿，确认应用前校验权限、锁定项及修订号。无候选、取消、筛选冲突是业务结果。抽取种子 draw_seed 与生图 seed 独立，实际选项及文本随批次冻结，卸载后可读。单纯重试沿用原结果，主动重抽用新操作 ID。
- 第三方代码由独立进程经版本化消息调用声明且获准的能力。核心身份由宿主认定。崩溃、超时、越权、协议错误、超限须隔离、回收、撤销未提交结果、脱敏记录并持久停用对应插件。插件私有数据、缓存和已提交用户资源分开管理。

## 接管与恢复

POST /api/batches 一次登记有序 items。target 是已注册实例的稳定标识，由宿主解析并绑定实际目标。示例中的 local 代表测试实例。对同一 operation_id 原子比较规范化输入，重复请求返回同一批次当前状态，输入变化返回 409 operation_conflict。保存输入版本、最终参数、工作流或执行图快照、抽取结果与投递目标，整批持久化成功后才可返回 accepted。GET /api/batches?operation_id=op1 供接管响应丢失及重开查询。不得因实例切换改投。

子任务用 job_id 追踪。accepted → submitting → submitted（可靠 prompt_id）→ running → completed 或 failed。投递前先持久化 submitting，中断或不明结果转 receipt_unknown。只在原实例有可靠证据时核对，缺证据保留待核对，禁止自动重投。批次摘要要能区分待核对和已结束，允许单项独立进展。pause 只暂停后续派发，resume 只继续可安全投递项，cancel_requested 与实际 cancelled 分开记录。网络操作在写事务外。

## 窗口与服务

后台拥有任务、回执、持久草稿和单一托盘，桌面拥有窗口与尚未保存的编辑。首次关闭主窗口按 ask 询问，可记忆 tray、background、exit、smart，设置可重置为 ask。取消保留窗口及原偏好。关窗请求串行，重复请求复用在途结果。保存失败、接管未确认时保留窗口，先按操作 ID 核实。接管确认后的单项 receipt_unknown 由后台保管，不阻止释放。纯后台释放主窗口、子窗口与嵌入页，重开连接原服务并恢复草稿和队列。最小化与明确退出分别处理，退出前确认在途任务影响。标准、生图优先、纯后台与独立的软件渲染设置分开管理。
