# 统一抽取与批次快照

## 从预览到确认

本机管理员在同源浏览器用 GET /api/extractor/v1/draw/providers 取得 data.providers。根据 kind、provider、id、version、fields 和 supports 生成选项。同名项需明确 provider。source 提供候选，strategy 从已筛选的候选中选择，engine 独立生成一套搭配。字段按 key 区分，可包含命名空间。

将以下 JSON 作为 POST /api/extractor/v1/draw/preview 请求体。draft_id 和 revision 来自当前创作草稿，draw_seed 与生图种子独立。省略 draw_seed 时服务生成并返回有效值，显式值为 0 至 9007199254740991 的整数。count 为 1 至 50，默认 1。

~~~json
{
  "draft_id":"d1", "revision":3, "draw_seed":15, "count":1,
  "sources":[{"provider":"extractor","id":"recipes","version":"1.0"}],
  "strategy":{"provider":"extractor","id":"family","version":"1.0"},
  "filters":{"lora_status":"complete"}, "scope":["style"],
  "exclude":[], "locked":[], "unique":true
}
~~~

成功时 data 返回 status 为 ok、ticket、draft_id、revision 及 result。result 包含 strategy_provider、strategy、strategy_version、draw_seed、count、items、warnings。每项记录从零开始的 position、field、provider、source_id、source_version、entry_id 和完整 text。resource 只保留 scope、resource_id、version。画风项另有 recipe 三字段版本引用、family_id 和选中的 snapshot。empty、cancelled、conflict 携带 message，保留原预览和草稿。组件缺失、版本改变、草稿冲突或票据失效时请重新选择并预览。

用户确认后 POST /api/extractor/v1/draw/apply，仅传 ticket、draft_id、revision。票据绑定本机浏览器会话、实例和草稿修订，最多保留 15 分钟。服务器复核当前权限、来源、配方与草稿版本后一次性返回原结果。页面须用预览前的 MimiDraft.snapshot() 再校验本地编辑状态，调用一次 MimiDraft.apply 并保存。切页或更换选择时丢弃迟到响应。预览与确认均不会排队。

同一绑定下，成功的新预览替换旧票据。过期、重放或迟到返回 stale_preview，草稿已保存新修订返回 draft_conflict。组件缺失、同名或版本不匹配分别返回 capability_not_found、capability_ambiguous、draw_version_conflict。已安装同名策略时，明确填写 provider，例如 {"provider":"extractor","id":"weighted","version":"1.0"}。

## 搭配、锁定和重抽

- 默认 family 在命中画风族中等概率选族再选配方。recipe 按配方等概率。weighted 使用候选权重乘以收藏系数和使用系数，收藏系数默认 3，使用系数为 1 + usage_weight × ln(1 + uses)。options.favorite_weight 和 usage_weight 可设为 0 至 1000，后者默认 1。画风来源使用[画风筛选](style-recipes.md)，同一配方的例图和别名只计一次。
- 每个来源可以独立指定 filters 和 mapping，例如 {"id":"closet","version":"1.0","mapping":{"outfit":"clothes"}}。scope 传映射后的语义字段。来源 filters 同名键覆盖公共筛选。exclude 可传 {"provider":"example","source_id":"closet","entry_id":"a"} 的数组，省略 provider 匹配所有同名来源。exclusive 传引用的分组数组，每组在一行最多选一个。候选的同名互斥标记也会生效。unique 默认开启，同一字段按提供者、来源、条目标识跨行去重。
- 局部重抽沿用原请求，增加 previous 为原 ticket，传新的 draw_seed。锁住角色只重抽衣服时设 locked 为 ["character"]，scope 为 ["clothes"]。加 position 可只改某一行。其余字段和行沿用原结果。仅当组件声明 reroll 时开放重抽。
- 整套引擎使用 engine 替代 sources 和 strategy。内置 native、pool、wardrobe、library 复用测试中心的原生搭配、提示词池、本机衣橱和提示词库，字段为 prompt，具体选择传 options，如 {"pool":"demo"}。原测试中心的编辑、草稿、预检及提交接口继续可用。

扩展来源每页最多 100 条。支持 sample 的来源按同一抽取种子分页，按字段收集候选。普通来源按游标读取，每个来源最多 64 页，超出时提示缩小范围。策略每次收到一个目标字段、至多 100 个已授权候选和来源版本引用。外部引擎局部重抽时 pinned 只含固定项的提供者、来源、版本、条目标识、字段和本次请求中的位置。插件按[独立进程协议](workers.md)校验请求和返回值。

## 受控调用与重试

CLI 用 comfyctl extractor draw providers 列出组件，用 comfyctl extractor draw preview --request 后跟同一 JSON 请求。AI 网关使用 provider 为 extractor 的 draw.providers 或 draw.preview，payload 与上述请求相同，沿用网关每次最多 32 项的限制。网关仅返回许可字段及文本、资源和配方版本引用。CLI 与 AI 直接取得抽取结果，浏览器确认票据仅由页面预览签发。

提交 /api/batches 或 batch.accept 时，把实际 result 写入每项 draw，工作流 params 填入相应的最终文本和生图参数。也可先保存 content.draw，由同一版本、同一工作流的草稿提供。单条结果可供整批，多条按 position 匹配，明确传入的单项结果优先。沿用原 operation_id 和原请求重试，后台从账本读取实际结果与执行图。来源卸载后可查作品文本和版本，重新抽取需要可用来源和新的操作 ID。
