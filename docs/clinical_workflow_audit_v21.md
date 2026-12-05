# 临床 30 秒采集流程与 v2.1 侧面接入审计

2026-12-04。审计基于当前工作树中的小程序、FastAPI 和 AI 代码。点击数由页面绑定与状态流推导，耗时来自隔离的本机合成图测试。30 秒为下一版真机验收目标。

## 1. 当前临床链路与精简预算

当前首屏是 app.json 的 pages/select/select。AnnotationSessionStore 维护内存标注会话。最远可到 annotate 的参考匹配结果卡，病例列表、开案锁侧和报告导出仍需要实现。兼容 result 页面会重定向回 annotate。以下假设从首屏成功拍照且候选有效，排除系统授权和照片确认、初次登录、重试、候选微调、可选的拖动或缩放。

| 节点 | 医生操作 | 页面、函数和实际请求 |
|---|---:|---|
| 提取入口 | 1 点击 | select.startAI() → clinical/ai-annotate，传 front/back 与可选部位提示 |
| 拍摄 | 3 点击 | pickPhoto() → choosePhoto()，点击拍照、同意隐私、按系统快门。chooseMedia 一次接收一张 |
| 上传与显示 | 0 | preparePhoto() → AIPhotoFlow.replace() → aiTransport.open()，串行 POST /ai/sessions、POST /:sid/photo、GET /:sid/assets/photo.png |
| 提示与预览 | 1 拖拽 | onPrompt() → AIPhotoFlow.selectBox()/runSegment() → POST /:sid/segment，接着 GET /:sid/assets/:candidate-alpha.png（带 result_id）。换候选增加 GET，笔刷修正增加 /edit，可重新圈选 |
| 确认轮廓 | 1 点击 | ai-annotate.confirm() → POST /:sid/confirm。preparePlacement() 复制几何并 detachSource()，随后异步 DELETE /:sid |
| 放置 | 2 点击 | placeOnBody() → placement → confirmPosition()。部分越界另发 POST /evaluate/body-intersection 并增加一次裁剪确认。完全越界需先调整 |
| 参考结果 | 0 | matchingSession.calculate() → POST /evaluate，openAnnotations(true) 返回或重定向到 annotate 结果模式 |

这些接口均以 /api/v1 开头。正式鉴权冷启动可能多一次 wx.login 与 POST /access/wechat。单图基线 **7 点击 + 1 拖拽**，共 8 个业务 HTTP 请求（含异步删除）。手动画法为 select.startAnnotation() → annotate 新增／草稿 → 加顶点和闭合 → finish()/reviewAndMatch() → V4，点击数随顶点变化。

双视面从结果卡点击 openSupplementSheet()，enterGuideConfirm() 预载另一面，再确认高度并点 chooseGuideAI()，进入后一图的拍照、框选、确认和放置。补充一面增加 **9 点击 + 1 拖拽**。结束标注的 finishFlow() 会经确认清空会话，不能当作报告保存。

| 工作流 | 原流程 | 拟精简 | 拟议操作 |
|---|---:|---:|---|
| 单图到可审结果 | 7 点击 + 1 拖拽 | 5 点击 | 开案选侧、同意照片用途、快门、确认轮廓并自动进入放置、确认位置并计算 |
| 双图到可审结果 | 16 点击 + 2 拖拽 | 7 点击 | 开案选侧、同意、两次快门、一次批量复核确认两张已浏览的候选、接受两处独立放置 |
| 导出 | 当前无入口 | 另加 1 点击 | 用户主动将已确认的结果导出 |

- select.ts/.wxml 新增左／右开案入口，一次操作锁定患者解剖侧。病例状态持有 caseId、lockedLaterality、caseRevision、captureId、视面计划和每帧状态。左右与视面独立。改侧需显式复核，既有几何进入待核对状态。
- clinical 分包新增连续采集页和 app.json 路由。拟使用原生 camera 与 wx.createCameraContext().takePhoto()，当前本地微信 typings 有接口定义，设备行为待真机测试。首帧开始准备和上传即允许再按快门，拍完即可穿衣。初始限制为两个本地待上传帧、一个上传和一个后台待预热项。容量满时显示状态，退后台和取消要能清除临时照片。每帧各自持有 AIPhotoFlow，响应按病例、帧、photo_id 和 prompt_revision 绑定。
- 取景框映射顺序为相机预览裁剪与镜像 → 实际照片像素 → EXIF 旋转后的定向空间 → 客户端／服务端缩放 → photo_oriented_normalized_v1。按实际 cover 裁切计算，有效区域外禁止提交。50% oracle 外扩下 v0.1 的测试 Dice 0.464，整图仅 0.249。取景框适合触发待审核初稿。异常需要重圈、点修正或手动标注，队列中“批量确认”仍需逐图浏览。生产继续采用官方权重。新增验收必须包含偏心、小而分散、遮挡、无病灶和设备差异。
- 合并 ai-annotate.confirm() 与 placeOnBody() 的正常路径，保留 confirm 响应 → 本地草稿成功脱离 → 后台删除照片的事务顺序，失败时可从草稿继续。默认视面来自帧与病例侧别，医生可以在放置画布核对。导出单独构建匿名报告模型，含确认视面、人工修订、面积比例、图谱与产品版本及医审提示，原照片与未确认候选默认不随导出。

## 2. 分割路径、分段实测与缓存实现

### 代码链路

services/ai.ts 中的 aiTransport.open()/segment()/asset() 经 onlineHeaders() 取凭据。ProductionAccessBoundary 核对短期凭据并附所有者，api/routes/ai.py::auth() 同时核对所有者和 x-ai-session-key。AIBoundary 检查请求体与并发，upload() 读取 multipart 并调用 AISessions.upload()。后者用 ai_image_input.prepare_upload_image() 解码、旋转、缩放，再写定向 PNG 和 RGB 像素摘要。前端 prepare-photo.ts 将常规提交收敛至 8 MiB、300 万像素、长边 1920；服务端 50 MiB 接收上限与源像素上限独立。

AISessions.segment() 在单 worker 锁下读取 PNG，懒加载 load_model()，把归一化提示还原为定向像素。ai.segmentation.segment_image() → ai/inference/local_regions.py::predict_regions()。默认 context_crop 由框和前景点确定带 padding 的整数裁剪，最多 4 个局部框。每个裁剪调用 MobileSAM.predict() → set_image()（缩放／补边／image_encoder）→ prompt_encoder → mask_decoder → 恢复原大小 → reset_image()。现有请求间无 embedding。随后轮廓提取、候选排序与 AISessions._publish() 写 mask 和 alpha PNG。/confirm 确认候选几何，DELETE 清理会话。仓库部署配置是一进程，CPU 配额 100%，内存上限 1536 MiB。没有对线上发压测流量。

### 隔离合成图实测

Apple Silicon arm64 CPU 四线程，官方 MobileSAM，1280×960、25,000 B 合成 JPEG。用 FastAPI TestClient 走实际 multipart、上传准备、模型候选、预览读取和删除。冷态一次、暖态同框三次取中位数。计时子项有包含关系。

| 阶段 | 耗时 ms |
|---|---:|
| 建会话 | 5.3 |
| 上传路由总时长（含解码与写 PNG） | 21.5 |
| 上传中的安全解码／缩放 | 9.6 |
| 读取已处理照片 | 0.8 |
| 首次模型加载计时／冷态分割请求总耗时 | 1,084.2／2,421.7 |
| 暖态 set_image（含 resize 与 encoder） | 400.2 |
| 暖态 image_encoder.forward | 393.7 |
| 暖态 decode（含 prompt encoder 与掩码恢复） | 24.5 |
| 暖态 mask_decoder.forward | 21.5 |
| 暖态轮廓提取与质量处理 | 58.4 |
| 暖态分割 HTTP（含写出与发布） | 530.6 |
| 暖态候选预览下载 | 0.9 |
| 删除 | 1.2 |

上传与下载为进程内 ASGI，未计手机、真实吞吐、RTT 或 TLS。1 MiB 在 8 Mbit/s 链路上的单向纯传输约 1.05 秒，另计协议与等待。真机需要分段记录 prepare/upload/queue/encode/decode/polygon/publish/preview 的 p50/p95，另外记录病例起点至两个视面均可审阅的总耗时。复杂边界的轮廓和 PNG 耗时需另测。 [合成图证据](../experiments/mobilesam_lora/diagnostics/workflow_benchmark_synthetic.json)

### 后台预热接口改动

1. 在 backend/app/schemas/ai.py、api/routes/ai.py 增加受功能门保护的 POST /ai/sessions/{sid}/prewarm。参数 photo_id、request_id、strategy、box，沿用 bearer、会话密钥、所有者和大小限制。返回 ready／queued／busy 与 expires_at；相同键合并请求，客户端无需密集轮询。segment 缓存缺失或队列忙时正常计算。
2. 将 ai/inference/local_regions.py 的整数裁剪逻辑抽成共享函数，预热和实际推理共同使用。MobileSAM.predict() 拆成显式 encode_rgb() 和 decode_prompts()，以 features、original_size、input_size 作为只读快照。全图 embedding 仅服务全图输入；同图重圈导致 crop_xyxy 改变时重新编码，保持尺寸和坐标不变。
3. AISessions 增加进程内 LRU。键为 (principal, sid, photo_id, oriented_rgb_sha256, model_sha256, device, dtype, preprocess_version, actual_crop_xyxy)。全图使用实际整图矩形。建议按单调时间 **90 秒 TTL、32 MiB、最多 8 项、每病例最多 2 项**，受会话 300 秒闲置期限约束。实测 FP32 embedding 为 [1,256,64,64]、4 MiB；此预算不含原图、模型、PNG 与计算临时空间。FP32 等价性通过后再考虑降精度。
4. 保持单执行位，前台 segment 优先，仅允许一项后台待预热；同一执行位完成后才能让位，取消时弃用令牌并阻止较晚结果回填。删除、过期、换图、模型变更与重启应失效；不落盘、不跨会话复用。预算按实际张量字节及可释放内存实测。
5. services/production_access.py::POST_PATH、ai_boundary.py 和实验入口代理加入精确路由，继续校验所有者并限流。miniprogram/types/ai.ts、services/ai.ts 与新采集页加入预热合同与每帧状态。上传完成立即排队，遮挡拍摄或无照片时不预热。采集完成后允许手动修框，缓存命中由实际裁剪而非用户操作种类确定。

## 3. v2.1 图谱逐文件集成

图谱身份为 lateral-torso-goran-bridge-draft-v2 / lateral-torso-goran-bridge-draft.2.1，模板 neutral-lateral-torso-v1@0.2.1，几何 lateral-torso-waist-skin-v2.1，区域集 lateral-torso-seams-v2.1。当前医审为 pending，加载器与裁剪通过的是测试别名。接入顺序应先受控工程预览，再经医审、产品授权和发布验收。

| 生成文件 | 发布与读取 |
|---|---|
| manifest.json、registration.json、sources.json | 复制到独立版本化侧面目录，校验身份、许可、来源、审核状态和内容摘要 |
| left_lateral_torso.json、right_lateral_torso.json | 统计图谱，每侧 13 区，各自绑定独立视面与解剖侧 |
| lateral_torso-body.json | 后端只读裁剪数据；发布时重建 resource key 和 SHA-256 |
| lateral_torso-resource.json | 当前逻辑画布、方向、渲染资源路径、body_y_mapping、surface_scale、anatomical_bounds、cross_view_alignment |
| visual_guides.json、侧面 SVG 含 context 版、轮廓 PNG | 建议编译到相同分包。需要动态下发时使用固定版本／视面端点，独立校验视觉摘要与数据身份。扩展显示坐标不得进入统计几何或 hit-test |
| anchor_audit.json、topology_qa_report.json、reproducibility.sha256、审核图 | 保留验收与临床审稿证据 |

### 后端文件和入口

- schemas/evaluate.py 通用 View 增加 left_lateral_torso、right_lateral_torso，覆盖 Lesion、BodyIntersectionRequest、Coverage、Candidate。legacy 正背适配仍可用。main.py::invalid_request() 更新白名单提示。现有 /evaluate/body-intersection URL 可复用，关键阻塞是 View schema 与固定人体文件。
- services/atlas_service.py::load_dataset() 按侧面 atlas ID 加分支，新侧面服务仿照 perineum_schematic_service.py，使用 local_atlas_service.py::load_local_dataset() 固定 ATLAS_DIR、BODY_FILE、RESOURCE_FILE、INPUTS、VIEWS、BASIS、RESOURCE_KEY、SCHEMATIC。对 13 分区、镜像侧别、版本与图谱摘要强校验。routes/evaluate.py 保留来源标签与 SCHEMATIC 审核提示。
- services/body_intersection.py::clip_to_body() 现只读取 BODY_FILE。按受信 view + template/version/geometry/regionSet 绑定业务轮廓，禁止客户端给文件路径。body digest 如需加入裁剪合同，使用兼容可选字段或单独版本。每个 /evaluate 请求当前仅一个 Identity，主躯干与侧面要按身份分发，再在病例层聚合。
- routes/atlas.py 的 GET /atlas 现为 501。若使用网络下发，增加版本化只读元数据入口与视觉摘要，并精确更新 ProductionAccessBoundary 的 GET 白名单及代理路径。不嵌入统计 body，不从视觉图层推导轮廓。
- services/dermatome_matcher.py::evaluate() 继续按单面 union 与面积比例计算。病例汇总预留 caseLesionGroupId、surfaceId、anatomicalSide、sourceCaptureId、geometryIdentity、registrationVersion、seamOwnership、overlapStatus。可先人工关联跨面同病灶，按面展示、总面积留空。surface_scale=0.105036806 为逻辑单位面积换算，跨面去重需要经过审核的边界归属与注册投影。

### 小程序文件和入口

| 文件 | 需实施 |
|---|---|
| types/dermatome.ts、types/local-surface.ts、types/annotation.ts、types/placement.ts、types/evaluate.ts | 增加独立侧面类型与每视面身份。病例侧别与投放目标分开。保留现有 BodyView 对正背调用方的合同 |
| packages/special/data/local-models.ts、local-surface-canvas.ts | 先用 getLocalModel() 与局部画布做手动工程预览；clinical 分包通过共享生成配置获得资源，避免跨分包直接引用 |
| data/body-models.ts、components/body-canvas/body-canvas.ts、render.ts | 为临床工作台增加侧面模型入口，现 ensureImage() 会预载另一正背面，prepareView() 仅允许正背。侧面辅助线单独绘制并验证层隔离 |
| state/annotation-session.ts、packages/clinical/state/placement-session.ts | openPlacement/commitPlacement/dispatch 与 open/update/switchView/applyBodyIntersection/confirm 按目标视面绑定身份。现有 store 是单活动草稿，连拍需要病例／帧隔离，已确认原面几何保留 |
| utils/placement-geometry.ts、utils/cross-view-reference.ts | validatePlacementGeometry() 使用目标轮廓，重用像素与归一化反变换。extractOppositeHeightBands() 扩成来源→目标的选择器。正面→侧面 y_local=(y_body-0.251563451)/0.262592015，超出区间不画；背面↔侧面按皮节 ID 高亮。drawHeightReferenceBands() 继续只绘制参考 |
| packages/clinical/pages/annotate/、placement/、ai-annotate/ | 对接 switchView、enterGuideConfirm、chooseGuideAI、chooseView、useBodyIntersection、confirmPosition、preparePlacement。侧面姿态提示可视化，跨面投放每面重新确认 |
| packages/clinical/state/matching-session.ts、utils/matching-guards.ts、services/api.ts | snapshotKey() 当前只取 front/back 且绑定主模板。工作台按 identity 组装快照并分别发请求；checkedResponse() 允许侧面并检查示意状态，各组独立阻止迟到结果 |
| scripts/sync_atlas.py、sync_matching_body.py、check_miniprogram_packages.py、miniprogram/app.json | 新增独立侧面打包、身份摘要校验、资源与分包路由。验证主包、分包实际体积与微信原生编译 |

### 后续验收用例

- 后端 test_body_intersection.py、test_evaluate_api.py、test_ai_matching_integration.py、test_match_union_equivalence.py 新增真实视面 ID、左右身份、错版本 409、无效视图 422、部分／全部越界、含孔 MultiPolygon、同视面 union、禁止混身份、跨面重合标记。沿用 v2.1 原拓扑与镜像证据。
- test_ai_idle_lifecycle.py、test_ai_image_input.py、test_production_access.py 验证重复 ROI 只编码一次且掩码等价、变化 ROI 失效、模型和所有者隔离、TTL 与缓存字节限额、前台优先、超时后重试、会话删除、重启和旧客户端。
- annotation-session.test.cjs、placement-session.test.cjs、placement-flow.test.cjs、matching-session.test.cjs、canvas.test.cjs、ai-transport.test.cjs、prepare-photo.test.cjs、local-surface-ui.test.cjs 覆盖病例锁侧、折叠屏、前背侧切换、范围外隐去、镜像、方向、缩放反变换、显示层隔离、返回草稿、人工流程和脚底／腋下／会阴回归。
- 真机测拒绝权限、EXIF、快速连拍、重拍、断网续传、应用前后台切换与双图耗时。建议先打通采集队列和计时，再做缓存等价，最后走侧面手工工程预览、侧面 AI 放置和跨面汇总。

本轮本机复验包括 v2.1 现有 24 个输出文件 SHA-256，以及后端 test_body_intersection.py 和 test_evaluate_api.py 共 28/28 项。侧面真机交互、病例报告和预热属于下一阶段。
