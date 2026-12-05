# 隐私、安全与稳定性体检

2026-12-04。范围为当前本地工作树中的业务源码、测试入口、部署模板、Git 文件名元数据和公共图谱合同。测试使用合成图片、假文件和 Mock。线上配置、日志、运行进程内存、真实患者素材和权重内容未纳入检查。

## 1. 优先整改清单

| 编号 | 优先级 | 证据 | 影响和下一阶段验收 |
|---|---|---|---|
| H1 | 高 | backend/app/services/ai_boundary.py:35–68、backend/app/api/routes/ai.py:31–42、backend/app/services/ai_image_input.py:62–113、deployment/dermatome.service:26–28 | 请求分块被累积并拼接，multipart 后又整文件读取。入口限额为 50 MiB，服务允许两项并行进入中间件。JPEG 有 draft 缩图，PNG/WebP 解码的峰值仍可能受源尺寸影响。CPU 内存与模型驻留叠加时有逼近 1536 MiB 进程上限的风险。后续以受控容量的流式／有界落盘替代重复整包副本，分别压测各格式峰值 RSS、并发恢复和临时文件清理。静态风险，未做大图峰值压测 |
| H2 | 高 | backend/app/api/routes/ai.py:44–64、backend/app/services/ai_sessions.py:137–159、162–214、249–306 | wait_for 超时会让请求返回，已有推理线程仍会执行并持有单 worker 锁，直至 finally 释放。上传解码和 PNG 写出在会话全局锁内，慢任务可阻塞会话校验、删除和清扫。分割有操作 ID 和 deadline 防止过期结果发布，编辑有修订号保证重试幂等。后续用合成慢模型验证超时后 worker 恢复时间、取消后结果丢弃、等待时可以清理别的会话。若需硬取消，单独评估可重启的隔离执行进程 |
| H3 | 高 | backend/app/services/ai_sessions.py:45–77、86–102、117–125、141–159；deployment/cleanup.py:8–26；deployment/dermatome-cleanup.timer:2–6 | upload.bin 在完成 EXIF 剥离前包含原始字节，正常完成或抛错由 finally 删除。进程异常终止时依赖进程重启或外部清理。进程内期限可由操作续期，外部 timer 为五分钟周期加运行调度，并写死部署路径。实际数据驻留时间受进程状态和部署路径一致性影响。后续为原始暂存文件设置独立短期限，统一在位／离线根目录和清理规则，演练异常退出、权限失败、读取续期与重启清理 |

### 其余风险

| 等级 | 证据 | 影响和建议 |
|---|---|---|
| 中 | ai/inference/mobile_sam.py:86–104，ai/inference/local_regions.py:8–14 | 推理 finally 清空 predictor；当前无跨请求 embedding，模型常驻属于设计。框架 allocator 留存需以重复请求观察，当前无实际显存泄漏证据。reset_image 自身异常会盖过先前错误。考虑单独保护清理及统一错误归类 |
| 中 | backend/app/services/ai_sessions.py:132–160、217–243 | scope 级私有目录挡住同机普通访问。发布过程中若失败会尝试回收结果目录，外部清扫的持久化状态有大小上限。可再验磁盘满、断写、关闭中请求和重启恢复。客户端复制到本地几何后再异步删除照片 |
| 中 | backend/app/main.py:55–75，deployment/dermatome.service:18，miniprogram/services/ai.ts:28–39 | API 响应不回显完整请求。部署模板禁用 Uvicorn access log，客户端大多用受控错误文本。运行平台或反向代理仍可能记录路径、上游异常栈或访问元数据。生产日志及聚合配置未审，部署验收检查请求体、会话 ID、令牌的脱敏及保留周期 |
| 中 | backend/pyproject.toml:5–24，deployment/requirements-linux-cpu.lock:6–30，ai/requirements.txt:1–10 | Linux 生产有锁定，AI 环境使用固定关键依赖，前端有 npm 锁。后端开发依赖仍为版本范围，不同本地安装可能改变 Pydantic 校验和 Shapely 几何表现；建议单独维护可比的开发测试环境清单 |
| 中 | backend/app/services/ai_sessions.py:33–45，deployment/dermatome.service:11–18，deployment/cleanup.py:26 | 默认业务目录由源码位置解析；注入相对 AI_CHECKPOINT 或 AI_TEMP_ROOT 依赖启动目录。/srv 固定路径属于部署约定，迁移须同步服务、清理及环境配置。离线演练建议使用临时根，不调用部署入口 |
| 中 | tests/miniprogram/placement-geometry.test.cjs:173–183 | 一项复杂几何回归依赖 Git 忽略目录下历史合成 JSON。当前环境可读取该合成证据，干净克隆可能缺失。建议另将最小合成几何固化到 tests fixtures，由独立授权迁移 |
| 低 | tools/lateral_atlas_builder/render.py:12、32 | 绘图依赖 macOS 系统黑体的固定位置，Linux 或字体缺失时无法渲染。建议显式字体配置和环境记录，分别验证几何与 PNG 字节摘要 |
| 低 | miniprogram/packages/clinical/utils/prepare-photo.ts:103 | 日志为数据类型标记，未发现打印照片字节。后续新增诊断日志时使用事件类型及大小桶，排除照片路径、标识及完整 payload |

## 2. 隐私、图像与 Git 验证

- EXIF/GPS 流程由 backend/app/services/ai_image_input.py:83–113 读取方向并重建 RGB，backend/app/services/ai_sessions.py:154–159 以新图像保存 PNG，未传原 EXIF。尺寸、方向枚举和定向像素摘要仍随会话使用。剥离元数据无法隐藏照片像素里的身份信息。
- 图片 GET 由 backend/app/api/routes/ai.py:19–26、66–70 核验所有者、会话密钥及私有响应，具体资产名及结果 ID 由 ai_sessions.py:335–347 限定。会话与上传功能不是临床永久档案。
- .gitignore 补齐根 .ai_handoff、独立 raw_input、clinical_masks、clinical_exports、patient_exports、compare_vis、运行时和轮转日志。保留 annotation_workspace、实验模型注册库、私有诊断结果及权重扩展名规则。
- tests/contracts/test_private_artifact_paths.py 通过 Git 元数据查询检查假路径与索引。所检查私有路径、.pt 和 .pth 未见已追踪条目。任意改名、其他目录和既有 Git 历史需要分别审计。避免用全局图片扩展名误屏蔽公共模板和已知合成 fixture。
- 本轮没有用真实患者素材、生产权重加载、线上流量或生产日志验证风险。避免把源码推断写成已经发生的隐私事件。

## 3. 回归验收记录

从仓库根目录运行。无网络集成请求，模型测试用假文件及 Mock。已安装本地 ai/.venv、前端 node_modules 与 Git。Python 运行用 DERMATOME_ENV=test、ENABLE_REFERENCE_MATCHING=1，测试需要 AI 时临时启用，并把会话根放到 tmp_path。会阴加载的两条直接测试需要参考匹配开关。未设置时基线 346 通过、2 失败，按测试合同设置后原有 348 项通过。

```sh
python3 -B tests/run_regression.py
python3 -B tests/run_regression.py --suite python
PYTHONPATH="$PWD/backend:$PWD" ai/.venv/bin/python -B -m pytest -q -p no:cacheprovider backend/tests/test_body_intersection.py backend/tests/test_evaluate_api.py
npm --prefix miniprogram run typecheck
npm --prefix miniprogram test
```

| 验证 | 结果 |
|---|---|
| Python 全量，backend/tests、ai/tests、tests/contracts | 原有 348 + 新增 34 = 382 通过，pytest 29.76 秒，运行器计时 30.21 秒。新增覆盖两套视面枚举、参考图谱身份与面积、空或开放的显式环、坏图拒绝后重试、提示错误包络、模型可信路径与输出、Git 防护 |
| 原后端 28 项专门回归 | 28 通过，15.31 秒，已计入 Python 全量 |
| 小程序 typecheck、正式 Node 回归入口、分包检查 | 工作树已有 TS2345，placement.ts:56、96–106 将只读 referenceBands 赋给可变数组型页面 data。类型检查及前端测试编译阶段退出 2。分包检查同样依赖前置编译 |
| 前端运行时诊断 | 临时诊断使用 TypeScript 不检查类型的转译，运行同一 Node 测试列表得 425 通过、3 失败，Node 计时 9.25 秒。ai-matching-flow.test.cjs:37–86 和 placement-flow.test.cjs:88–109 的路径中暴露 wx.showToast 缺失。该诊断不替代正式编译验收 |
| 静态与图谱 | check_project、check_atlas、sync_atlas --check、sync_matching_body --check、check_preview_atlas 以及 Git diff --check 通过 |

前端编译与运行时问题已在增加测试前复现。零业务改动授权下保留原测试断言和 TypeScript 严格检查。全仓通过状态仍由该发布阻塞决定。

## 4. 定向整改验证（2026-12-05）

- 放置页只读消费 `referenceBands`，页面状态采用只读数组。正式 Node 测试先复现 425 项通过、3 项失败。两份测试夹具补齐 `wx.showToast`、等待异步确认并恢复全局桩，断言超时、完全越界和离线提示。
- H1 上传请求在 ASGI 层按实际接收字节限流，声明超限时零读取返回原 413 错误。multipart 使用单个内存文件，Pillow 直接解码该文件，完成后立即关闭。测试覆盖 4.695 MiB 合成 PNG、分块超限立即停止、低报请求长度、空文件和坏图。图片仍在方向校正后才生成会话 PNG。
- `scripts/benchmark_upload_memory.py` 以相同合成图和 64 KiB ASGI 分块对比基线 `b7a4c3e` 与整改工作区，每次包含解析、解码和 PNG 写出。Darwin arm64、Python 3.12.14，预跑一轮后测三轮。Python 堆峰值中位数从 **59.433 MiB（负载的 12.66 倍）** 降至 **14.625 MiB（3.11 倍）**，下降 **75.4%**。该指标为 `tracemalloc` 可见分配峰值，进程 RSS 与线上并发峰值需用独立数据测量。
- `python3 -B tests/run_regression.py` 退出 **0**，总耗时 **43.66 秒**。Python **396 项通过**（原 390 项加 6 项上传回归），Node **427 项通过**、0 跳过。TypeScript、分包、静态、图谱与 Git diff 检查均通过。
