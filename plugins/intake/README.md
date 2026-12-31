# 画风档案库 · 保存图片、提示词与画风

只需临时查看或存入单个目标时，可直接使用[图库](../../docs/user.md)。要同时保存提示词和画风、指定资源标签或核对多库去重结果，请打开「素材 → 画风档案」。

## 确认一张图片

1. 点「选择文件」或拖入 PNG、JPG、WebP，单张最多 8 MiB。图库临时查看支持 11 MiB，超过 8 MiB 仅显示本地缩略图。文件较大时，可在允许的图库或输出目录内填写原图绝对路径，点「按路径解析」。
2. 在「解析结果」核对图片、正负词、模型组合、LoRA 名称与权重。核对本机清单时，缺项会提示，仍可保存。切换输入后重新扫描，临时上传标识只供对应图片确认。
3. 在「入库」选择提示词库分类和画风库分类，或点「两项跟随默认」。画风档案的 `slug` 留空时使用文件名，资源标签用逗号分隔。按用途选「提示词入库」「画风入库」或「两个都入库」。
4. 分别核对各库结果。按文件名或关键词找回条目，打开原图核对。旧 Markdown 档案卡片可生成[工作流配方](../style/README.md)。

## 和工作流互传画风

在 Studio 内打开「画风档案库」选项卡，搜索统一资源或旧 Markdown 档案。在卡片或「资源库」的画风详情点「发送到工作流总控」。选取一组或合并全部分组，再选目标工作流和管理器。旧档案中单列的未启用 LoRA 会作为末组导入，保留停用状态。

从专属控制台点「存入画风库」，按勾选顺序整理多组 LoRA，经「下一步」保存到已启用的画风库。新记录写入统一资源，可按返回的编号查找。通过「图片反查 → 保存到画风库」入库还会保存当前正负词和微型预览。需要原图时请用本页的「入库」。[控制台操作](../../docs/workflow-adaptation.md)

## 怎样识别重复记录

带原图的资源按原图内容的 SHA-256 去重。控制台存入的画风按档案内容和可选的微型预览去重。同一条资源可以由多个集合引用。先查目标集合引用，再查统一记录、索引和小预览。兼容 JSON 或 Markdown 导出失败时，核对已成功的步骤后再补导出。首次使用可在插件数据目录建默认库。更改存储位置后，外置文件需另行迁移。

## 可解析的内容

支持 ComfyUI、A1111 和 NovelAI V4/V5。PNG 可读取 `Comment`、iTXt 和 `stealth_pnginfo` / `stealth_pngcomp`（alpha 或 RGB 最低位，gzip/zlib 解压）。结果可包含正负词、NAI 角色提示词、模型名、步数、CFG、采样器、调度器、种子、尺寸和 LoRA 权重。收到 [BridgeShare](../../docs/bridge-share.md) 时请用 PNG 原文件核对解密标记。

## 接口与独立服务

图库和读图节点通过公开接口调用，开发时指定提供方 `intake`。独立服务 `standalone.py` 默认只监听回环并要求同源 JSON 请求。显式传 `--allow-remote` 绑定非回环时，需在外部实施访问控制，该独立服务没有内置账号认证。

### 登记、读取和跨库复用

本机管理员调用 `POST /api/intake/import` 时，已授权的图库和输出目录中的 `path` 默认按外部引用登记。指定 `storage: "managed"` 可在导入时托管原图。上传和临时图片走托管。插件继续用 `asset.contribute` 提交审核字段，保留原图的条件沿用图片审查和 `keep_original`。插件可用 `asset.source` 读取选定资源的元数据。

下面的 `get` 和 `post` 代表已通过宿主身份及同源校验、取出响应 `data` 的客户端调用。无生成参数的图片也可用 `external` 登记。集合名称仅用于关联，移出一个集合后仍可从其他集合读取。

```python
url = '/api/intake/assets'
item = post(url, {'action': 'external', 'path': 'frame.png', 'collections': ['favorites']})
ref = {k: item[k] for k in ('scope', 'resource_id', 'version')}
post(url, dict(ref, action='attach', collection='training'))
post(url, dict(ref, action='detach', collection='favorites'))
detail = get(url, ref)
images = get(url, {'scope': ref['scope'], 'collection': 'training'})['items']
status = post(url, dict(ref, action='status'))['status']
```

旧客户端继续使用整数 `id`。保存引用时一并保存 `resource_id` 和 `version`，跨请求附上原库的 `scope`。原图版本取完整文件摘要，文本版本取审核内容与预览的去重摘要。更改标签、集合、文件位置及托管方式保留原引用。按上述 `ref` 查询 `GET /api/intake/assets/original` 或 `/preview` 可获得经校验的图片字节。

列表的 `last_status` 是上次检测结果。对原图执行 `status` 核验当前内容，可返回 `available`、根目录离线 `offline`、文件缺失 `missing`、内容变更 `modified` 或授权失效 `denied`。旧位置失效时给 `status` 附上候选 `path`，匹配原版本后返回 `moved`。用 `post(url, dict(ref, action='relocate', path='renamed.png'))` 校验并更新位置。执行 `post(url, dict(ref, action='manage'))` 复制已核验的原图并保留源文件。

### 同步索引与恢复

首次用 `get(url + '/changes', {'limit': 100})` 读取变更，后续携带返回的 `scope` 和 `after=next_cursor`。每页最多 200 个资源。同一资源的多次变更合并为最新状态。按引用取详情更新本地索引，遇到 `deleted_at` 标记即移出可见结果，处理成功后保存游标。空页保留原游标。切库时按库分别保存进度。

首次打开 v1 索引会先在同目录生成 `*.v1-*.bak` 一致性备份，升级失败时事务回滚。恢复备份前停止写入，保留当前索引及配套日志文件的副本，把备份复制为新的索引文件并指向原对象目录。重新打开后重新同步索引。发布文件期间中断可重试原操作，写入端会清理上次暂存并核验、复用已发布的同内容文件。
