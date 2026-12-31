# 资源索引与筛选

在本机管理员面板访问 `GET /api/intake/assets/scope` 取得当前库的 `scope`。维护请求都要带上它。切换实例或索引后重新取范围，从第一页开始。HTTP 的 JSON 结果在 `data` 内。

## 分页与筛选

使用 `GET /api/intake/assets`，或通过插件能力 `asset.list` 传同名字段。HTTP 将 `filters` 编码为单个 JSON 查询参数。带 `view`、`filters`、`sort` 或 `cursor` 即启用游标分页。旧的 `tag`、`q`、`collection`、`kind`、`trash`、`offset` 接口继续用于原列表。

```python
from agentbridge import plugins

query = {
    'view': 'image', 'sort': 'newest', 'limit': 40,
    'filters': {'tags_all': ['landscape', 'ink'], 'loras_any': ['wash', 'line']},
}
page = plugins.call_capability('asset.list', query)['result']
if page['items']:
    item = page['items'][0]
    ref = {key: item[key] for key in ('scope', 'resource_id', 'version')}
    snapshot = plugins.call_capability('asset.source', ref)['result']
if page['next_cursor']:
    query.update(scope=page['scope'], cursor=page['next_cursor'])
    following = plugins.call_capability('asset.list', query)['result']
```

- `view=image` 默认列出有原图的资源，含暂时离线的引用。`view=resource` 同时列出纯文本和只带预览的资源。回收站记录通过原列表的 `trash=1` 获取。
- `sort=newest` 或 `oldest` 按入库时间及稳定资源 ID 同向排序。每页 `limit` 为 1 至 200，默认 40。末页 `next_cursor` 为 `null`。续页沿用范围、视图、排序与筛选，可调整页长。修改条件先移除游标。
- 首次查询固定已入库 ID 的上界。后续新增从下一次首查可见。标签、集合、状态和回收操作即时生效，每页的 `counts` 与 `items` 取自同一事务。计数按筛选后、分页前的资源统计，给出 `total`、`images`、`texts`、`managed` 和 `external`。

多个筛选条件同时生效。模型、来源、标签、LoRA 名使用去首尾空白、Unicode NFC 规范化及大小写折叠后的值。

| filters 字段 | 匹配方式 |
| --- | --- |
| `tags_all`、`tags_any`、`tags_none` | 标签全部包含、包含任意、全部排除。名称数组各 1 至 128 项 |
| `loras_all`、`loras_any`、`loras_none` | 同上，限启用的 LoRA |
| `loras_exact`、`lora_count` | 精确名称组合保留重复项，忽略顺序，空数组匹配零个启用项。数量按启用项累计 |
| `lora_weight` | 对象包含 `name` 和至少一个含端点的界限 `model_min`、`model_max`、`clip_min`、`clip_max`。同一次启用加载须满足所有界限 |
| `collection`、`model`、`source` | 集合名区分大小写。底模和来源精确匹配 |
| `storage`、`status` | `managed` 或 `external`。最近核对结果为 `available`、`offline`、`missing`、`modified`、`moved` 或 `denied` |
| `q` | 正负提示词全文、画风名、模型、来源和 LoRA 名的字面子串，含 % 和 _ |

配方和画风族服务可用 `view=resource` 筛选候选，按上述引用取得完整 `style` 和 `prompt`，再按具体版本、阶段、顺序和原始权重判断归组。分组计数需要覆盖全部匹配项。`recipe` 和 `family` 视图在分组服务接入前返回 `bad_param`。

列表只给摘要。`preview_ready` 为真时，带上引用的三个字段请求 `GET /api/intake/assets/preview`。需要原图且 `has_original` 为真时请求 `GET /api/intake/assets/original`，服务在读取时核对内容版本。外部原图离线时仍可查看独立预览。

## 增量扫描与恢复

在本机管理员工作台打开「成品 → 本地图库 → 更多 → 索引管理」。可选当前输出目录或已启用的画风库，点击「增量扫描 / 续扫」继续已有进度。全量核对会重新读取图片，需要单独确认。若全量核对被中断，请选回原目录并再次确认全量核对。

「自动更新当前实例输出目录」默认关闭。开启后会先核对一次，生成结束或外部新增、替换、移动、删除文件时再分批更新。设置和暂停状态保存在当前浏览器，重开时核对实例和索引范围。关闭索引面板后仍可继续使用工作台。暂停、隐藏窗口、生成或训练时释放目录监听，恢复后补查。取消勾选可关闭自动更新，手动发起的扫描仍可继续。

Windows 在支持目录通知的本机磁盘上监听子目录，每 10 秒查看一次合并后的通知，空闲 6 小时做一次增量核对。通知不可用时检查根目录指纹，每 5 分钟补查子目录。离线时保留记录，每 30 秒检查是否重新接入。每批受「空间管理」的索引批量和工作台负载限制。通知只触发增量检查，保留原大小和时间戳的原位替换仍需全量核对。

### 调用扫描接口

在宿主的 `POST /api/intake/assets` 发送 JSON。将示例中的范围换为当前库的值。

```json
{"action":"scan","scope":"<scope>","root":"output","limit":40,"full":false}
```

- `root` 默认取当前实例的 `output`。指定 `root=library` 并传 `library` 库 ID 可扫描已启用的画风库图片目录。每批 `limit` 为 1 至 200，默认 40。按相同参数续调至 `done=true`，停止调用即可暂停。扫描由调用方在生成完成或定期核对时触发。
- 输出目录和画风库的 `images/` 下支持 PNG、JPEG 和 WebP。新原图登记为外部引用，识别出的生成参数放在 `prompt`。扫描按内容去重，已有标签、集合和编辑优先。需要把资源纳入某个集合时用原有的 `attach` 操作。
- 普通扫描按文件指纹跳过未变内容。需要核对保留了原时间和大小的替换时使用 `full=true`。离线时保留资源记录，重新接入后再扫。每批处理的图片数 `processed` 与核对数 `checked` 合计最多为 `limit`。目录按层枚举。查看 `offline`、`imported`、`unchanged`、`duplicates`、`relocated`、`skipped` 和按错误码汇总的 `errors`。
- 每次扫描后自动同步一批索引，结果在 `sync` 内。单独传 `{"action":"sync","scope":"<scope>","limit":200}` 消费存量和后续变更。返回本批 `processed`、已提交的变更序号 `after` 和 `done`。同一资源的连续修改合并为最新状态。失败后重试从已提交位置继续。
- 需要重建时仅首批用 `action=rebuild`，接着用 `sync` 至 `done=true`。两者每批默认 200 条，可调至 1 至 200。重建只重置查询摘要、LoRA 成员及消费进度。原图、提示词、预览、手动归类、扫描记录与对外变更流独立保存。
- 游标列表会按批补完积压的变更再查询，已有索引直接在同一读事务中统计和取页。大批量导入的调用方可先分批同步。扫描目录和读取原图由显式操作触发。

## 训练临时文件

在「管理 → 空间管理」查看训练临时文件的占用和可回收量。启用炼制插件且有权限时，可点击「预览清理」核对预计释放的空间，再点击「确认清理」。插件只清理已结束任务的输入副本与运行缓存，保留原图、数据集、标注、配置、快照、训练环境和结果。训练进行中请等待任务结束。计划过期、文件变化或清理中断时，刷新后重新预览。
