# dermatome-mapper 仓库架构地图

2026-12-04。以下描述当前工作树的实现和边界。历史实现以 task.md 为索引，计划中的临床采集队列、报告和侧面接入见 clinical_workflow_audit_v21.md。

## 1. 代码入口与数据流

| 模块 | 文件与职责 |
|---|---|
| 小程序入口 | miniprogram/app.json 注册 select 为首屏、index 兼容入口、clinical 和 special 分包。config/environment.ts 决定开发、体验和正式功能，config/api.ts 与 servers.ts 解析 HTTPS 入口及隔离的开发回环 |
| 后端入口 | backend/app/main.py 注册 /api/v1 路由、生命周期、中间件、异常包络。services/access.py 是受控环境门，production_access.py 有独立路径筛选、微信换码、短期凭据和所有者传递 |
| 主图谱 | data/atlas/goran-2022-preview-v3/manifest.json、front.json、back.json 与登记来源文件是正背参考。人体轮廓来自 data/body/commons-template4-hands-v2.json。backend/app/services/atlas_service.py::load_dataset() 核对版本、摘要和医审标记 |
| 局部图谱 | services/{sole_atlas_service,axilla_atlas_service,axilla_provisional_service,axilla_schematic_service,perineum_schematic_service}.py 有各自数据和就绪门。local_atlas_service.py::load_local_dataset() 封装固定目录、摘要和视面绑定 |
| 几何计算 | schemas/evaluate.py 定义身份、点和几何，utils/geometry.py 校验有效区域及拓扑，services/body_intersection.py 单独裁剪，services/dermatome_matcher.py 负责 V4 |
| 离线 AI | ai/cli.py、preprocessing/image.py、inference/mobile_sam.py、inference/local_regions.py、segmentation.py、postprocessing/、export.py。离线导出含定向照片及候选资产，路径须私有 |
| 离线工具 | tools/lateral_atlas_builder/ 的 1_extract_anchors.py、2_build_lateral_atlas.py、3_qa_and_render.py 生成和校验 v2.1，预览干跑使用测试别名。tools/annotation_workspace/ 是本地 ISAT 工作区，准备、导出及 QA 脚本的数据仅私有留存 |
| 实验与部署 | experiments/mobilesam_lora/ 有训练和评估代码，weights、切分及对照图留在忽略目录。deployment/ 提供 Linux 环境锁、代理、systemd 与离线清理。测试无需启动线上部署 |

手动链路为画布 → 人体归一化标注 → 固定身份请求 → Shapely → 高亮结果。AI 链路为照片 → 定向照片坐标提示与候选 → 人工确认 → 重新放置到人体 → 同一 V4。查看结果时保留图谱来源、预览与医审标记。

## 2. HTTP，均以 /api/v1 开头

| 方法与路径 | 输入 | 输出与门槛 |
|---|---|---|
| GET /health | 无 | api/routes/health.py返回基本就绪，不加载 AI 权重 |
| GET /ready | 受控访问 | api/routes/health.py 检查资源和技术状态 |
| GET /atlas | 无 | api/routes/atlas.py 目前为 501 NOT_IMPLEMENTED |
| POST /access/exchange；POST/DELETE /access/session | 受控申请、撤销凭据 | api/routes/access.py，试用或受控测试 |
| POST /access/wechat | 小程序 wx.login 返回 code | production_access.py 中间件在正式入口处理，返回短期会话权限，映射到不透明所有者 |
| POST /evaluate | request_id、annotation_revision、Identity 和 lesions | 回显身份及版本，返回 lesions、views、candidates、面积比、coverage_status、source 审核信息及 warnings |
| POST /evaluate/body-intersection | view、模板与区域集身份、闭合人体 MultiPolygon | status 为 inside/partial/outside，source_area、intersection_area、outside_area、outside_area_ratio，裁剪 geometry 可空 |
| POST /ai/sessions | 开启会话 | session_id、session_token、expires_at。后续请求用 x-ai-session-key 和适用的正式身份凭据 |
| POST /ai/sessions/{sid}/photo | 单一 multipart file | photo_id、处理后 image 尺寸和定向摘要、expires_at |
| POST /ai/sessions/{sid}/segment | photo_id、request_id、prompt_revision、prompts、strategy | result_id、候选状态与面积、质量标记。可用 context_crop / full_image |
| POST /ai/sessions/{sid}/edit | 候选及确认相关版本、edit_revision、笔刷轨迹 | 修正后的候选，不再跑模型 |
| POST /ai/sessions/{sid}/confirm | photo_id、result_id、candidate_id、prompt_revision、edit_revision | 人工确认的照片空间 geometry 与 mask 摘要，可供本地放置 |
| GET /ai/sessions/{sid}/assets/{name} | 会话凭据，结果资产需 result_id | 白名单 PNG，响应 no-store/private |
| DELETE /ai/sessions/{sid} | 会话凭据 | 204，已有会话需核验所有者，无会话可幂等完成 |

View 白名单分三层。schemas/evaluate.py::View 是 front、back、sole-left/right、axilla-left/right、perineum-overview。BodyIntersectionRequest 较窄，仅 front/back。atlas_service.py 选择固定图谱后，dermatome_matcher.evaluate() 再限制图谱自身所注册的视面。Schema 未知视面为 422 VIEW_UNSUPPORTED，退役独立手掌为 410 VIEW_RETIRED，合法但与图谱不匹配为 409。侧面生成的 left_lateral_torso/right_lateral_torso 当前没有在业务 schema 和注册表生效。一般校验错误返回 error.code/message，参考匹配请求体上限 2 MiB。

### V4 不变量

- 身份含 template_id、template_version、geometry_id、region_set_id、atlas_id、atlas_version、atlas_content_sha256、body_content_sha256 和 coordinate_system。主图谱 region_set_id 来自人体视面，atlas_id 由加载器注册，不能假定所有字段在 manifest。
- 左上原点，X 向右、Y 向下。模板归一化人体坐标与照片定向归一化坐标各自独立。候选模型确认没有身体定位含义。
- 显式多边形必须闭环且拓扑有效。旧 vertices 兼容有效开放点序列，由多边形构造封边。匹配拒绝跨出人体的几何，预裁剪使用独立 API。孔洞和多片需保真。
- 每片覆盖 = 标注与所有候选 union 的交集，未覆盖 = 差集。每面按其标注 union 计算，避免重复。covered + uncovered 与标注面积在数值容差内一致。
- 候选按视面、类别、标签和解剖侧归并，比例分母是相同的标注面积。单候选比例不会超过 1，不同候选可能互相重叠。同面 union 与跨面去重职责分离。
- 输出单位是 normalized_template_area。0 命中、有未覆盖、多候选均可为有效结果，不能当成医学置信度。

## 3. AI 推理完整调用链

1. miniprogram/packages/clinical/utils/prepare-photo.ts 安全准备图像。miniprogram/services/ai.ts 创建会话、上传并下载定向照片。如果有正式在线身份，services/online-access.ts 提供 bearer。
2. backend/app/services/ai_boundary.py 检查特性门、体积和并发。api/routes/ai.py::auth() 验证会话密钥和所有者，upload() 解析 multipart。
3. services/ai_sessions.py::upload() 用私有会话保存临时上传；ai_image_input.py::prepare_upload_image() 校验静态 JPEG/PNG/WebP、像素、旋转、限幅与 alpha 合成。重建定向 RGB PNG 带摘要，原始 upload.bin 经 finally 删除。
4. segment() 读取定向 PNG，校验 photo_id 和 prompt_revision。首次调用 load_model()。默认权重路径从仓库根解析，ai/inference/mobile_sam.py 检查官方大小、blob，再 weights_only 加载 vit_t 和严格 state dict。后端启动不预载 Torch 或权重。
5. ai/segmentation.py::segment_image() 校验提示空间，inference/local_regions.py::predict_regions() 做整图或按整数裁剪逐区调用。MobileSAM.predict() 执行 set_image、编码、三候选解码、恢复尺寸，最后 reset_image()。请求之间当前没有 Embedding 缓存。
6. postprocessing/polygons.py 转轮廓保留孔洞与连通域，quality.py 标记提示冲突和面积风险，brush.py 提供不推理的画笔重放。AISessions._publish() 产出 PNG 与结果记录，再审 revision 后允许读取和确认。
7. AISessions 的 worker 锁串行模型实例，并用目录所有者锁避免多进程同时操作。AI_IDLE_SECONDS 默认 300 秒，活跃请求刷新，扫除与客户端 DELETE 并存。离线 CLI 默认单独运行，要明确提供模型与私有导出路径。

## 4. 小程序路由与状态

- pages/select/select.ts 负责正背人体选择、手工标注和图片辅助入口。components/body-canvas/ 负责 Canvas、视口、触摸及渲染。
- 手工进入 packages/clinical/pages/annotate/annotate.ts。state/annotation-session.ts 保存正背和修订号，utils/manual-annotation.ts 与 annotation-geometry.ts 处理编辑。clinical/state/matching-session.ts 计算快照与调用 services/api.ts，utils/matching-guards.ts 检查回显身份、候选与面积。
- 图片辅助进入 clinical/pages/ai-annotate，clinical/state/ai-session.ts 管理上传、提示、候选预览、画笔和确认、销毁。preparePlacement() 先从照片会话脱离本地几何，后异步清理原图会话。
- clinical/pages/placement/placement.ts 和 clinical/state/placement-session.ts 管理投放草稿及确认。utils/placement-geometry.ts 负责变换与校验。部分越界由用户确认裁剪，确认后提交标注会话与 V4。clinical/pages/result 兼容入口转向 annotate 的结果模式。
- packages/special/pages/special-parts → local-surface 页面。special/data/local-models.ts、local-surface-session.ts、local-surface-matching-session.ts 保持独立视面身份。结果使用相同几何服务和独立状态。
- 当前跨面显示在 utils/cross-view-reference.ts 及 annotate/placement/body-canvas。只是高度或候选联动，没有病例队列、持久报告或跨面面积去重。

## 5. 改动联动表

| 起点 | 同时检查 |
|---|---|
| schemas/evaluate.py 的字段和视面 | backend/app/main.py 的错误映射、atlas_service.py 的注册、body_intersection.py 的独立白名单、miniprogram/types/{dermatome,evaluate}.ts、services/api.ts、matching-guards.ts、docs/api.md |
| canonical 图谱或人体文件 | data/atlas 与 data/body 的摘要及版本 → scripts/sync_atlas.py 或 sync_matching_body.py → clinical 的 generated 文件；局部产物和 special 包也需对应版本 |
| 视面、解剖朝向或尺度 | body-models.ts、annotation-session.ts、clinical/state/placement-session.ts、body-canvas、placement-overlay、cross-view-reference.ts；前后独立，不能以镜像消除身份校验 |
| AI session、提示或响应 revision | schemas/ai.py、api/routes/ai.py、ai_sessions.py、miniprogram/types/ai.ts、services/ai.ts、clinical/state/ai-session.ts 与 placement-session.ts |
| 图片旋转、压缩与裁剪 | prepare-photo.ts、ai_image_input.py、ai/preprocessing/image.py、predict_regions()、photo-canvas 与 placement-geometry.ts；所有交界处需测镜像 EXIF 和尺寸 |
| 正式入口、新路径或参数 | config/{environment,api,servers}.ts、online-access.ts、production_access.py 正式白名单、AccessBoundary、部署 Nginx 规则、正式鉴权测试 |
| 上传和过期策略 | ai_limits.py、ai_boundary.py、ai_sessions.py、deployment/cleanup.py/systemd timer、客户端清理和隐私文档 |
| 视觉分区与侧面资源 | tools/lateral_atlas_builder/outputs 中统计轮廓与 visual_guides.json / context SVG 分离；接入须同时校验注册、前端分包和回归 |
