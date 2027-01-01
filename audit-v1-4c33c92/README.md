# Bridge Studio v1｜工程可靠性与发行审计

**结论：建议先处理 6 组高优先级问题再正式发版。** 最应当先挡住的是图库把两张图重命名成一张、创作中心把段落串写后显示已保存、归档把另一张图绑定到旧任务。三者都能给用户成功信号，不能靠多点一次保存或重试解决。此处按故障根因归组，不按复现步骤计数。

- 主基线：[rebuild/v1 · 4c33c92](https://github.com/LeafOwO/BridgeStudio/commit/4c33c92c42f70e50781c5b8e7a335b96cf46c867)，含 #146；对照：[PR #138](https://github.com/LeafOwO/BridgeStudio/pull/138) 头 `f783f9c`，本地合并树 `9b78fb397b64afa7baace70ba0ea7d3295a12d70`。**下列问题均能在不含 #138 的原版复现**。不能据此认定插件引入这些问题，也不能据此保证插件没有别的问题。
- 首次发现于 `d1f143f`，使用独立合成数据在主基线重放。之后 [029a544](https://github.com/LeafOwO/BridgeStudio/commit/029a544644c09d41aec4602c4ef5f72a9bcdb79e) 合入片段收藏，已补测相关 JS 57 项、Python 27 项、发行清单、合并预检及导航焦点；不是该提交的又一次全量回归。行号均对应主基线。
- 范围：全仓清单、标准发行套件、源码及插件包重建，重点路径另用合成并发、磁盘、前端及浏览器探针。不是逐行证明、渗透测试、实机出图或完整桌面发版认证。没有向真实服务提交任务，未修改上游。证据包内 `README.md` 给出重放命令。

## 一、优先阻断的 6 组问题

### P1-01 图库同名并发操作覆盖文件｜真实文件系统，确定性调度

[extra.py:276–320](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/plugins/gallery/extra.py#L276-L320) · `storage/gallery_probe.py` 和同名日志。

两个请求分别将红图和蓝图重命名为同一目标，屏障只控制执行顺序，让双方都先检查目标不存在，再依次执行真实写入。**双方 success=1，两个源文件均消失，目标只有蓝图**。复制场景也是双方成功、目标只有一份，但复制源仍在。不是在真实用户图库随机复现，也不推断发生频率。

先检查存在性再用可覆盖的 `os.replace` / `copy2` 不是原子拒绝。重命名评估复用 `folders._move_no_replace`；复制用同卷独立临时文件，校验后无覆盖发布。验收：两名竞争者必须一胜一冲突，失败方保留源，赢家字节不再变化。修复前避免同一目标多端批量操作。

### P1-02 创作中心局部锁定会串写并保存｜前端 VM + 原版 SQLite

[app.js:224–243](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/plugins/creative_studio/static/app.js#L224-L243) · `creative/probe.cjs` 的 lock-race，`creative/store.py` 的 lockAfter。

在 Alpha 中选 lp，延迟保存响应，点锁定后立即下移。移动完是 Beta、Alpha；旧回调却按原下标替换，结果 A、lp、ha、Alpha，Beta 消失。UI 显示已保存。再将前后两份合成文档交真实 Store，修订号 2→3，重读正向文本为 **AlphaAlpha**。前端和数据库分段验证，非真实网络端到端。

锁定前保存页、段 ID、原文本、选区和修订；等待后按身份重定位，依赖变化时放弃本次操作。验收覆盖延迟保存期间下移、删除、换页、编辑，其他段内容及顺序不得被旧回调覆盖。

### P1-03 Windows 原图归档可能取错作品｜NTFS + 真实任务账本与归档

[batch_ledger.py:118–133](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/py/agentbridge/services/batch_ledger.py#L118-L133) · [original_storage.py:174–226](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/py/agentbridge/services/original_storage.py#L174-L226) · `storage/probe.py original`。

两笔待归档任务先后写 `Été.png` 与 `été.png`。测试盘 `samefile=True`，SQLite 的 lower 键却不同。将第一笔归档，实际文件响应等于第二张 PNG，不等于第一张。完全同名普通任务对照正确返回 `version_conflict`。上游读取以本地合成目录代替。

以实际输出卷的路径等价关系排查别名冲突，迁移并重建已有索引；不能确认归属时拒绝绑定。不要给所有远端一律强制小写。验收包含 Unicode 大小写、区分大小写卷、历史记录迁移和同名覆盖。修复前建议每次输出采用全局唯一、无大小写歧义的文件名。

### P1-04 复制页拿到旧镜头，关闭前检查可能漏掉最新预演｜双 VM

[创作中心 app.js:105–135](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/plugins/creative_studio/static/app.js#L105-L135) · [预演 app.js:2022–2062](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/plugins/previz/static/app.js#L2022-L2062) · `creative/results.json` 前两项。

镜头 yaw=44 后立刻复制，原页最终收到 44，副本场景为空、引擎回到 18。另一组 yaw=37，周期上报前调用关闭检查返回 true，父页场景仍为空，没有发起保存；触发下一次定时回调后才收到 37。**确认的是关闭检查提前放行，不是已证明所有桌面关窗都会丢稿。**

复制、关闭先向当前子页发 flush，等待匹配页和请求的快照确认，再克隆或保存父稿。异常或超时不要放行；不要靠固定睡眠。验收包含首次编辑、已有旧稿、快速跨页和迟到应答。

### P1-05 重跑未完成任务可能跨实例｜真实缓存 + 模拟客户端

[queue_memory.py:56–64](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/py/agentbridge/services/queue_memory.py#L56-L64) · [重跑流程:620–722](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/py/agentbridge/services/queue_memory.py#L620-L722) · `flow/disk.py` 的 switch 及 `flow/queue_probe.py`。

共享同一任务缓存。模拟 A 正运行 old，在 A 重跑正确跳过；更换为空队列 B 后执行重跑，B 收到一次模拟提交，原记录主 ID 改为 rerun-1。**不是切实例就自动发送**，需要触发重跑。两客户端模拟未覆盖真实实例切换界面。

记录写入时绑定实例 ID 与规范目标，查询和认领均核对；无归属旧缓存应让用户确认，跨实例重跑明确另建记录。验收：同实例活跃跳过，不同实例不得静默重投。

### P1-06 取消完成后重跑仍可覆盖取消状态｜真实缓存 + 双线程

[queue_memory.py:572–586](https://github.com/LeafOwO/BridgeStudio/blob/4c33c92c42f70e50781c5b8e7a335b96cf46c867/py/agentbridge/services/queue_memory.py#L572-L586) 及 636–674 · `flow/disk.py` 的 cancel。

在重跑线程查询历史时暂停，另一线程成功标记取消并从缓存读回 cancelled。恢复重跑，仍发生一次模拟提交，磁盘状态回到 queued、ID 变 rerun-1。测试使用上游 MemoryTests 的临时缓存、FakeClient，没有真实队列操作。

在文件锁内按期望版本、ID、未完成状态原子认领；取消或终态已发生则停止。认领后的取消要有明确反馈。验收：本例提交数应为 0，最终状态 cancelled。

## 二、其他可复现问题

| 编号 | 现象与证据 | 主基线定位 | 修复验收要点 |
|---|---|---|---|
| P2-01 | 同名不同 ID 的两个框再转区域，red/blue 变 red/red。creative：same-title | plugins/creative_studio/static/studio-tools.js:110–123、model.js:134–146 | 传递稳定 sourceId，以身份关联；同名旧稿不得盲配第一项。 |
| P2-02 | 合并段落仍有文本，角色关联的 LoRA 数 1→0，无提示。creative：merge-role | plugins/creative_studio/static/app.js:212–216、348、408 | 保留结构化角色引用，不能保留时提前确认或禁止。 |
| P2-03 | 256 字页名复制后 261 字；251 个标题自动拆成 253 段。真实 Store 两次均拒绝，修订仍为 2。creative：after、splitAfter | 同上 app.js:133–135、216–219；workspace.py:272–281、319–335 | 创建副本前给后缀留空间；分段超过 250 先提示、不替换原稿。未观察到旧稿被覆盖。 |
| P2-04 | 等待转运行期间清空仍回 removed:1，旧定向取消也回 cancelled。flow：queue_probe | plugins/queue/web_api.py:365–375；py/agentbridge/services/queue.py:77–131 | 区分请求数、确认数和仍运行数；不涉及独立的 cancel_pending。 |
| P2-05 | dual→moss 预设显式 seed 正好等于旧默认，795073221152557 被改为 204783239721160。flow：form_probe | web/static/presets-lora.js:349–378、workflow.js:427–437 | 先切模式，再写显式字段；对比最终 collectParams。 |
| P2-06 | 依次应用 A、B，响应 B→A，下拉显示 B，表单和采集值却为 A。flow：form_probe | web/static/presets-lora.js:301–303、349–384 | 按操作序号丢弃迟到的回填；持久默认项同步串行化。未实测服务端最终默认值。 |
| P2-07 | 创作中心被缓存后启用预演仍无入口；停用后仍有入口，模拟 404，已有嵌套帧仍可见。lifecycle：probe | web/static/panel.js:706–728；plugins/creative_studio/static/app.js:553–559、studio-tools.js:72–94 | 在目录变化时同步依赖可用性，保留父稿，卸载无效子帧；再次启用可重建。这里停用的是 previz，不是 #138。 |
| P2-08 | EXIF 方向 6 的 JPEG，采集微图 120×60，大预览 60×120。storage：probe scan | plugins/intake/intake_core/resources.py:69–80、asset_previews.py:22–32 | 统一在缩放前按 EXIF 转向，旧微图失效重建。 |
| P3-01 | 异步返回 training.status 后，键盘焦点从角色库跳回创作台，Enter 打开 gen。lifecycle：probe | web/static/workspaces.js:225–255 | 按重绘前焦点 key 恢复；原项消失才回退。 |
| P3-02 | 重跑失败详情被随后刷新清空，只留短时数量。flow：form_probe | web/static/jobs.js:1116、1255–1257、1276–1280 | 保留失败详情至关闭或下一次操作。 |

表单与队列旧接口为原函数加合成输入；导航为真实 Edge、宿主脚本与合成插件目录；不可将这些结果外推为生产发生率。

## 三、不列入上面 16 组的观察

- 合成 preview 使用同一输出路径也可覆盖待归档作品；真实命名规则是否允许碰撞未确认。
- 模拟历史显式 status_str=cancelled 时任务记忆仍尝试重跑；标准客户端中断不一定给出该字符串。应先拿实际协议样本核实。
- 同一内容在另一授权根目录仍存在时，原路径移走后扫描仍为 missing。可能是跨根不自动迁移的设计，建议提供人工确认候选。复制中断注入未命中 Windows 快速路径，未列为缺陷。

## 四、覆盖与复测

| 口径 | 原版 4c33c92 | 原版 + #138 |
|---|---:|---:|
| Git 跟踪文件 / 开发测试输入文件 | 868 / 866 | 874 / 872 |
| 主源码包文件（不含自身清单） | 843 | 849 |
| 随包插件 / 单独发布 QQ 插件 | 34 / 2 | 35 / 2 |
| Python 测试 | 1,758 | 1,759 |
| JS 测试 | 767 | 768 |
| 标准测试合计，均无跳过 | **2,525** | **2,527** |
| JS 语法检查 | 120 | 121 |
| 插件发现正序 / 逆序，未重复计数 | 86 / 86 | 86 / 86 |

Windows、Python 3.14.7、Node 24.9.0。两版共用相同隔离配置，运行上游 standard 模式，外部记录器计时；仅为工作流适配套件加 Windows 长路径前缀，不改断言和离线规则。每版 164 个测试文件；逐文件计时和汇总见复现包。旧基线因磁盘不足中断的运行不纳入统计。[上游主基线 CI](https://github.com/LeafOwO/BridgeStudio/actions/runs/53136753160/job/164545233395) 亦通过。**绿灯和缺陷并不矛盾**：并发交错、回调顺序、文件别名是额外探针覆盖的条件。

两版离线手册检查、源码包校验、解压重建相同；QQ 两个独立包分别构建，跨版本对照摘要相同。解压后按收据还原测试输入，逐文件比对 Git 内容零差异；开发输入未纳入的两项是 docs 下 plugin-coordination-handoff.md 和 prompt-sources-handoff.md，未判为运行缺件。主包 SHA-256：

- 原版 `d80c832d88911e36af2108ee694cc1140e416557712ce6dc01c46aa18b394b09`
- 合入 `53d8f517e5c44c6adc8d40c47582eb80f1e6542b68139f71b0f73ad23f5f62bc`

#138 正常文本合并，12 文件。合入版额外用真实隔离宿主和 Edge 复查：原生二维加三维共五层、明度和本地对照、返回场景一致、插件停用旧入口、空场景、退化框、资源失败后恢复、模拟父页切页清除旧对照。首次边界测试在异步挂载前读取 DOM，修正本地等待条件后通过，未改产品。新 QQ 插件拆包与 #138 的随包可停用模式不同，是否改成独立分发应另由维护者决定。

**范围缺口**：没有逐行人工审阅每个文件，矩阵中的测试引用不代表覆盖率。未做真实 ComfyUI、QQ 服务、出图、跨盘断电、安装器、完整 WebView2 桌面生命周期、macOS/Linux、自然回收长时间耐久；没有把 standard 当成 windows-full。建议维护者先为 P1 各项加入反向回归断言，再单独验收真实环境。

## 五、提交前补验

在 [aa4a9ea（含 #143）](https://github.com/LeafOwO/BridgeStudio/commit/aa4a9eafb1829ece9833427be0d7088130e4699b) 单独重跑 P1-01，重命名仍为双方成功、两源消失、仅留下蓝图；复制双方成功，原件保留。其他条目仍按上文固定基线解读。

[离线复现材料与测试矩阵](./evidence/README.md) · 仅用于评审，不是产品安装包。
