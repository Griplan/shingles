# 左右侧腰腹图谱 v2.1 与 MobileSAM 缓存对接及合并验收单

分支 `feat/lateral-v21-and-embedding-cache`，基线 `4b2b87e`。侧面适用范围为左右躯干 T2–L2，每侧 13 区。此次注册供既有参考匹配开关下使用，图谱继续携带 pending、SCHEMATIC、CC BY-SA 4.0、来源与归属。部署包必须包含数据目录与 Python 模块。

## 图谱与小程序

所有请求使用现有 HTTPS API 基址及既有身份凭据。下例中的 `api(method, path, data?, headers?)` 代表现有请求包装，返回解包后的 JSON，非成功响应保留 HTTP 状态和 `error.code`。操作员受控入口按原配置，正式入口带 `Authorization: Bearer <短期凭据>`。服务端继续检查 `ENABLE_REFERENCE_MATCHING` 和 `ENABLE_AI_SEGMENTATION`。正式 Nginx 模板的两条新增路径仍经过身份中间件。上线须按院方配置验证代理路由。

```js
const meta = await api("GET", "/api/v1/atlas/lateral-v2.1")
const {identity, body_y_mapping, cross_view_alignment, visual_guides} = meta
const view = "right_lateral_torso" // 另一侧用 left_lateral_torso
const yFront = body_y_mapping.offset + body_y_mapping.scale * 0.5
// 用同一画布变换渲染 visual_guides.views[view] 内各折线的 points。
// style 为 extension 或 landmark。display_bounds 包含画布外延伸段。
// 正面按 yFront 联动；背面按 cross_view_alignment.back.mode 对照候选 label。
// 侧面背景、皮节多边形可随客户端发布，资源摘要须匹配 identity。
const points = [[.40,.46],[.62,.46],[.62,.81],[.40,.81],[.40,.46]]
const geometry = {type:"MultiPolygon", coordinateSpace:"body_template_normalized_v1",
                  coordinates:[[points.map(([x,y]) => ({x,y}))]]}
const {template_id, template_version, geometry_id, region_set_id} = identity
const clip = await api("POST", "/api/v1/evaluate/body-intersection",
  {view, template_id, template_version, geometry_id, region_set_id, geometry})
// outside 提示重放；partial 展示 outside_area_ratio，医护确认后才送匹配。
if (clip.status === "inside") {
  const result = await api("POST", "/api/v1/evaluate", {
    request_id:"lateral-demo-1", annotation_revision:1, identity,
    lesions:[{id:"demo", view, geometry:clip.geometry}]
  })
  const summary = result.views[0]
  // summary.candidates 按视图、标签和解剖侧归并。
  // summary.common_canvas_area = summary.annotation_area * meta.surface_scale。
}
```

两个侧面 ID 均使用下划线，无正背别名。匹配坐标及裁剪面积仍以单个侧面局部归一化平面为准。`surface_scale` 约 0.105036806，换算所得面积仅用于共同逻辑画布。跨视图重复拍摄需另行去重。正面高度反算为 `(yFront-offset)/scale`；背面按节段标识高亮。视觉线可超出局部画布，只在显示层绘制。元数据请求独立于旧 `GET /atlas`。技术注册不改变医审状态。

## 预热、改框与错误处理

1. 用 `POST /api/v1/ai/sessions` 取得 session_id 与 session_token。将单张照片以 multipart 字段 `file` 上传至 `/api/v1/ai/sessions/{sid}/photo`，带 `x-ai-session-key` 及原有 Bearer。仅在照片上传成功、用户尚未开始交互、无其他分割在途时发起一次预热。
2. 下例使用上传回包 photo_id。先前的分割、人工修边、确认、资产下载和删除会话调用仍可沿用。

```js
const path = "/api/v1/ai/sessions/" + session.session_id
const headers = {"x-ai-session-key":session.session_token}
const warm = await api("POST", path+"/prewarm", {photo_id:photo.photo_id}, headers)
// warm = {image_key: "<64 位摘要>", cache_hit: false, elapsed_ms: ...}
const result = await api("POST", path+"/segment", {
  photo_id:photo.photo_id, request_id:"box-2", prompt_revision:2,
  image_key:warm.image_key, strategy:"full_image",
  prompts:{coordinate_space:"photo_oriented_normalized_v1",
          points:[], box:{xMin:.2,yMin:.2,xMax:.7,yMax:.8}}
},headers)
// result 含原有 result_id、candidates 等字段，embedding_cache_hit 指全部模型调用命中。
```

| 服务响应 | 客户端动作 |
| --- | --- |
| 429 AI_BUSY | 预热直接跳过。保留用户最新框选，交互请求在短暂退避后重试一次，仍忙则显示重试按钮。忽略旧 revision 的回包。 |
| 429 RATE_LIMITED | 按 Retry-After 等待；期间停止自动预热。 |
| 503 AI_UNAVAILABLE / SERVICE_UNAVAILABLE | 提示服务暂不可用，保留草稿，允许手动标注或稍后重试。 |
| 504 AI_TIMEOUT | 保留提示，待用户重试。旧工作线程退出前执行位仍占用，新的请求可收到 AI_BUSY。 |
| 410 AI_SESSION_GONE / 409 PHOTO_MISMATCH | 重新建会话或核对当前照片。403 表示身份或功能开关不满足。 |

图片 key 只作提示。服务端始终由已鉴权会话读取方向校正的 RGB，按实际输入字节、尺寸、权重及模型代码版本计算键。整图预热配合 full_image 可在连续改框时跳过 image_encoder。默认 context_crop 保留原效果，裁剪窗口变化会改变编码输入；相同裁剪可自动复用，跨裁剪不会借用整图特征。省略 key 自动查找，错误 key 按实际图重新计算。

| 环境变量 | 默认 | 用途 |
| --- | --- | --- |
| AI_EMBEDDING_CACHE_ENABLED | 1 | 0 关闭跨请求缓存，分割执行原始编码和解码 |
| AI_EMBEDDING_MAX_ENTRIES | 16 | 单推理进程容量，超额回收最久未使用的特征 |
| AI_EMBEDDING_TTL_SECONDS | 600 | 从成功写入起计时，读取验证期限，周期清扫回收无人访问的过期条目 |

缓存只驻留进程内，存特征张量及尺寸。恢复特征后仍重新编码提示并解码 Mask。候选完成并通过截止时间和状态检查后才发布新特征，停服清空缓存。HTTP 提交执行器前非阻塞取得执行位，后台线程独占 Predictor，finally 释放。超时返回和底层计算退出是不同事件，永久挂起的原生调用需进程级恢复。运行期上线前按医院机器内存调节条数。

## 原始上传与运维

应用直接用有界上传字节解码，校验格式、尺寸、EXIF 方向后只写重新编码的 PNG。生成的临时 PNG 在同会话内完成后替换，异常退出后仍由会话清理机制管理。multipart 网络栈仍可能使用系统临时文件。此次消除的是会话目录中的持久原始副本 upload.bin。

启动时取得根目录所有者锁后扫描合法的 32 位小写十六进制会话子目录，移除遗留的 upload.bin。持锁说明旧写入者已经退出，即使其他会话状态仍在有效期，也可清除此原始副本。清扫跳过符号链接会话目录，日志只含删除计数。停用 AI 时，也仅在目录无主时清扫。离线 cleanup.py 与服务共用删除函数和 owner-lock；正在运行的服务持锁时定时器退出。定时器按五分钟调度，同时清除到期会话。部署时在 service.env 中显式给主进程和清理服务配置同一绝对 AI_TEMP_ROOT，两个进程看到的子目录均为 v5-ai-sessions。使用临时目录做恢复演练，勿在临床数据目录手动运行测试。

## 图谱定稿及合并步骤

1. 医生记录签审人、日期、适用范围、两侧各节段与体位；按独立版本封存批准的 JSON 与归属。技术预览保留原始医审标记。若正式医学用途或版本常量改变，另行审核并注册新版本。
2. 边界微调保持既有模板身份时，在暂存目录替换左右侧 JSON。维持 view、side、实例 ID、来源、闭环与有效皮肤内包含关系。如变更体表几何，同步生成 body/resource 和来源摘要。约定排序为右侧、左侧、sources、registration；manifest 的 contentSHA256 取各文件名 UTF-8 + NUL + 原文件字节 + NUL 顺次拼接后的 SHA-256。视觉引导不进入此摘要。完整发布整个版本目录，刷新客户端元数据，旧摘要请求应返回 409。
3. 在预发布环境运行侧面 HTTP 镜像测试、完整回归、合成图推理基准，核对允许改变的边界与医生签审记录。旧正背面、特殊局部视图、鉴权和原有分割契约全部纳入回归。
4. 准备合并时复查变更清单、数据资产哈希及受保护路径；需全仓验收通过后走代码审查，由获授权维护者合入 main。小程序类型错误仍是本次合并验收阻塞项。

## 可复现验收

```sh
python3 -B tests/run_regression.py
PYTHONPATH="$PWD/backend:$PWD:$PWD/ai/models/MobileSAM-source" AI_DEVICE=cpu ai/.venv/bin/python -B scripts/benchmark_embedding_cache.py
git diff --check
```

CPU、官方 MobileSAM vit_t、单张固定种子 256×192 合成 RGB、固定模型驻留，三轮各清空缓存后测完整分割，第二次改框，计入轮廓后处理。模型首次加载 1574.3 ms。三轮冷推理 624.7 / 561.3 / 592.2 ms，中位 592.2 ms。三轮热推理 72.6 / 71.3 / 62.3 ms，中位 71.3 ms。热结果与同一新框关闭缓存的结果逐像素一致。未计上传、网络或真机渲染。

| 验收项 | 分支实测 |
| --- | --- |
| Python 总回归 | 382 项基线＋8 项新增，390 passed，pytest 30.10 秒。 |
| 几何 | 左右同形镜像输入均全覆盖、7 个标签占比在浮点容差内相等。替换和移除视觉线后，裁剪与匹配数值逐项不变。 |
| 缓存、并发、超时 | 验证 prewarm 冷热、自动查找、错误 key 回退、关闭、LRU、TTL、并发键和值、输入尺寸和模型隔离。两种慢任务分别被挂起，504 已返回时新分割与预热均为 429；放行后无迟到结果、无新特征，后续分割恢复 200。 |
| 上传 | 模拟解码异常时输入为内存字节，无原始暂存；在慢任务返回后检查目录。启动与离线清理在合成有效会话中均删除旧暂存并保留会话。 |
| 全仓入口 | 总退出 1。小程序 typecheck、Node 测试的前置编译、分包检查各退出 2。placement.ts 第 104、106 行把只读 referenceBands 传给可变数组。其余静态／图谱／摘要检查和 git diff --check 通过。 |

## 修改与新增文件

以下路径相对仓库根目录。


### 修改

- `ai/inference/mobile_sam.py`
- `backend/app/api/routes/ai.py`
- `backend/app/api/routes/atlas.py`
- `backend/app/api/routes/evaluate.py`
- `backend/app/main.py`
- `backend/app/schemas/ai.py`
- `backend/app/schemas/evaluate.py`
- `backend/app/services/ai_boundary.py`
- `backend/app/services/ai_image_input.py`
- `backend/app/services/ai_sessions.py`
- `backend/app/services/atlas_service.py`
- `backend/app/services/body_intersection.py`
- `backend/app/services/local_atlas_service.py`
- `backend/app/services/production_access.py`
- `backend/tests/test_ai_idle_lifecycle.py`
- `deployment/cleanup.py`
- `deployment/dermatome-cleanup.service`
- `docs/api.md`
- `docs/compliance/wechat-review/https-release-readiness/nginx-final-release.conf`
- `task.md`

### 新增

- `ai/inference/embedding_cache.py`
- `ai/tests/test_embedding_service.py`
- `backend/app/services/lateral_atlas.py`
- `backend/app/services/upload_cleanup.py`
- `backend/tests/test_lateral_v21.py`
- `data/atlas/lateral-v2.1-draft/lateral_torso-body.json`
- `data/atlas/lateral-v2.1-draft/lateral_torso-resource.json`
- `data/atlas/lateral-v2.1-draft/left_lateral_torso.json`
- `data/atlas/lateral-v2.1-draft/manifest.json`
- `data/atlas/lateral-v2.1-draft/registration.json`
- `data/atlas/lateral-v2.1-draft/right_lateral_torso.json`
- `data/atlas/lateral-v2.1-draft/sources.json`
- `data/atlas/lateral-v2.1-draft/visual_guides.json`
- `docs/merge_checklist_lateral_v21_cache.md`
- `scripts/benchmark_embedding_cache.py`

## 小程序三视图工作区

选择、放置和结果共用「正面 / 背面 / 侧面」入口。侧面保留上一次选中的左侧或右侧，首次进入为左侧。确认放置后保存标注、执行匹配并展示结果。结果页上方提供尚待补充的其他视面，可手动圈选或使用目标角度的新照片。左右腰腹分别记录，进入侧面后可切换左右。每张补拍照片独立分割并建立放置草稿。确认前用视图选项切换同一张待放置照片时，各面分别恢复试放的位置、缩放和角度。

结果页对正背与左右侧面分别使用全身图谱、腰腹图谱的注册身份发起 V4 请求。两组各自校验图谱摘要和区域实例，当前画布只显示该面的标注、皮节和覆盖比例。侧面底图与皮节几何随小程序发布，后端更新边界时需同步更新客户端资源及对应摘要。侧面固定引导线由元数据接口下发。病灶高度带读取最近一次可用的已确认来源面，并保持该面各病灶的独立高度范围。正背面沿用可手动微调的全身高度带，正面到侧面用 `(y_front - offset) / scale`，侧面到正面用 `offset + scale * y_lateral`。使用元数据中的比例与偏移并裁剪到目标模板范围。背面与侧面仅有皮节编号对应，跳过连续高度投影。两个参考图层的开关仅控制 Canvas 绘制。
