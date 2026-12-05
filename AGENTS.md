# dermatome-mapper Agent 交接规范

## 1. 授权和开工

- 本文件是仓库默认工程规范。以当前用户明确授权的范围为准。
- 本项目提供人体区域标注、可选照片轮廓提取、参考图谱几何匹配。
- 图谱几何面积和模型候选仅用于对应功能，医生审核状态需如实呈现。
- 开工先读取本文件、task.md 的相关段落和任务直接涉及的契约文件。
- 检查 git status --short 和相关 diff，保留其他任务的修改和未跟踪文件。
- 以现有工作树建立基线。发现已有失败时记录原因和原始命令。
- 根目录通过 git rev-parse --show-toplevel 或脚本位置定位，引用路径时加引号。
- 禁止在可移植脚本、配置或文档中固化开发机绝对路径。
- 提交、推送、部署、送审、正式开关与服务器变更须有明确授权。

## 2. 实际技术栈

- 微信原生小程序使用 TypeScript、WXML、WXSS 和 Canvas 2D。
- 前端以 TypeScript 5.9.3 和微信 API typings 5.2.3 做本地静态验证。
- 前端自动测试通过 scripts/test_miniprogram.cjs 编译临时 JS 再运行 node:test。
- FastAPI、Uvicorn 和 Pydantic v2 提供 API。Python 依赖下限为 3.11。
- Shapely v2 承担几何验证、裁剪、并集与面积计算。
- 可选 AI 环境使用 MobileSAM vit_t、PyTorch、Pillow、NumPy 和 Shapely。
- 业务代码主数据流使用本地 JSON、内存状态与私有临时文件。
- 微信正式鉴权及 HTTPS 路由与开发／受控环境分开配置。

## 3. 目录职责和保护区

| 位置 | 职责 | 默认修改边界 |
|---|---|---|
| backend/app/ | API、访问控制、图谱加载与几何临时会话 | 须在授权范围内，联动契约、前端、测试和文档 |
| miniprogram/ | 原生页面、人体画布、状态、接口客户端 | 保持旧路由、分包边界和坐标合同 |
| ai/ | 可选的离线分割、图片预处理、模型和掩码后处理 | 生产模型及业务实现须单独授权 |
| data/atlas/、data/body/ | 版本化图谱、人体轮廓与发布摘要 | 原文件只读，新版本显式注册 |
| docs/research/ | 参考来源与图谱技术记录 | 原始来源保留及保留许可证 |
| tools/lateral_atlas_builder/ | v2.1 离线几何草案、审稿图和 SHA-256 | 工具产物独立于业务注册 |
| tools/annotation_workspace/ | 本地离线标注工作区与患者数据 | 私有，只按明确授权访问 |
| ai/models/、models/mobilesam/ | 生产基准来源、本地旧版模型库 | 权重只读，目录受 Git 保护 |
| experiments/mobilesam_lora/ | 隔离训练代码、模型注册库和私有评估 | 权重、输出、患者分组和图片禁止追踪 |
| deployment/ | 服务进程、代理、正式鉴权安装与清理 | 高危区，生产操作须明确授权 |
| tests/、backend/tests/、ai/tests/ | 前端、后端及分割回归 | 仅使用合成输入或经过许可的公共素材 |

- 不回滚用户已有改动，不用 git reset、git clean 或强制覆盖解决冲突。
- 公共 atlas fixture 可读。患者原图、标注、Mask、患者切分和权重只在授权范围内访问。
- 不将未审核、许可不明或人工示意图谱标为医学验证通过。
- 侧面草案的几何通过与医生审核分开记录。

## 4. 业务契约

- API 以 backend/app/main.py 和 backend/app/schemas/ 的实际合同为准。
- 修改字段时同步 miniprogram/types/、services/、响应守卫、docs/api.md 与测试。
- 错误包络为 error.code 和 error.message。校验失败不可回显完整输入。
- 不用成功响应代替推理失败、图谱不可用、无权限或非法坐标。
- 参考求交接受每个请求一套模板、图谱身份和摘要。
- 模板和图谱身份包含版本、geometryId、regionSetId 与内容 SHA-256。
- 同一图谱只接受已注册的视面，不能以客户端提供的路径读取文件。
- 身体坐标为 body_template_normalized_v1，左上原点，X 右、Y 下，范围 [0,1]。
- 照片坐标为 photo_oriented_normalized_v1，跨入人体必须经人工放置与验证。
- Canvas 视口、DPR、缩放和平移只用于显示，禁止当持久化坐标。
- 解剖左右以患者视角为准，前后和局部视图均属于独立平面。
- 显式 Polygon/MultiPolygon 在匹配时要求闭环、正面积、有效拓扑和身体内几何。
- 预裁剪路由独立。确认皮肤内保留、面积和回显合同后方可提交匹配。
- V4 按面做几何并集。分母为该片或该面标注并集面积。
- covered 与 uncovered 守恒。候选可重叠，候选百分比不直接相加。
- 不改变 JPEG/PNG 的 EXIF 定向、照片到 Mask 像素映射或弹窗确认边界。
- 参考结果保持医学审核状态、来源与许可字段。

## 5. 改图谱前的联动检查

1. 明确 source、license、医学审核、templateId、版本和视面。
2. 确认是否修改统计多边形。视觉引导线应保留为单独显示层。
3. 明确 canonical JSON、source-map、registration、manifest 与人体文件的摘要顺序。
4. 核对 backend/app/services/atlas_service.py 与对应 local-surface loader。
5. 核对 backend/app/schemas/evaluate.py 的 view 枚举和 body_intersection.py 的独立入口。
6. 同步小程序视图类型、模型注册、生成资源及 matching-guards.ts。
7. 验证左右朝向、遮挡、坐标失配、分包边界和旧客户端错误行为。
8. 原版正背、手足腋下会阴与侧面草案分开验收。
9. 光栅来源审阅、2D 拓扑测试以及医学审核分别记录。
10. 无显式写入授权时，生成器只允许运行 --check 或独立临时目录干跑。

## 6. AI 模型版本管理

- 新实验的官方基准封存于 experiments/mobilesam_lora/model_registry/v0.0_base/。
- 官方底模和 manifest 封存只读，校验内容，禁止就地覆盖。
- 每轮从同一官方基准重新训练。禁止在上一轮微调或合并权重上继续叠训。
- 新版本以 v0.x_<数据量>_<训练日期> 创建独立目录。
- 记录模型架构、来源、种子、权重 SHA-256、数据切分、评估范围和进入场景。
- 训练、验证与测试按患者分组。同一患者的全部图像应在同一分组。
- 继承 experiments/mobilesam_lora/fixed_test_patients_seed.json 的固定测试患者。
- 固定测试样本排除于训练、采样选择、阈值调优和模型挑选。
- 比较基准与微调时固定切分、提示、尺度和计算口径。
- 评估分别记录可追溯产物和匿名汇总，临床材料只留私有目录。
- active_isat_mobile_sam.pt 专供标注工作区，切换前核验 SHA-256。
- active_prod_mobile_sam.pt 与生产运行权重的使用范围分别确认。
- v0.1 只有本地预标用途，生产基准由现有运行合同校验。
- 严禁自动下载模型或把错误权重替换成近似模型。

## 7. 隐私与 Git

- 当任务明确要求保护数据时，先做 git check-ignore 和 git ls-files。
- 禁止读取、打印或上传任务未授权的病例、原图、Mask 或权重。
- 新测试在 tmp_path 中创建合成图片、假文件和随机假令牌。
- 生产照片临时保存在私有会话目录，EXIF 定向后重新编码后才能提供预览。
- 去除 EXIF 不会遮掉像素中的文字、脸部等身份信息。
- 日志只记录最少技术字段，禁止完整病例、请求体、令牌、原始图片或 embedding。
- 已追踪项不受 gitignore 保护。发现问题报告路径类别和范围，避免展示内容。
- 私有目录不得强制添加。禁止将文件复制到未忽略的新输出目录。
- 校验所需文件名规则时使用假路径和 Git 元数据，避免遍历真实患者产物。
- 不打印生产实际密钥、设备环境密钥和临时访问凭据。

## 8. 本地开发命令

在仓库根目录运行。离线回归使用已经安装的 ai/.venv 和 miniprogram/node_modules。
测试运行器将 Python 测试固定到本地 test 环境，逐项记录失败状态。

```sh
python3 -B tests/run_regression.py
python3 -B tests/run_regression.py --suite python
python3 -B tests/run_regression.py --suite miniprogram
python3 -B tests/run_regression.py --suite checks
PYTHONPATH="$PWD/backend:$PWD" ai/.venv/bin/python -B -m pytest -q -p no:cacheprovider tests/contracts
PYTHONPATH="$PWD/backend:$PWD" ai/.venv/bin/python -B -m pytest -q -p no:cacheprovider backend/tests/test_body_intersection.py backend/tests/test_evaluate_api.py
npm --prefix miniprogram run typecheck
npm --prefix miniprogram test
ai/.venv/bin/python -B scripts/check_atlas.py
ai/.venv/bin/python -B scripts/check_preview_atlas.py
ai/.venv/bin/python -B scripts/sync_atlas.py --check
ai/.venv/bin/python -B scripts/sync_matching_body.py --check
ai/.venv/bin/python -B scripts/check_miniprogram_packages.py --top 0
git diff --check
```

本机只绑定回环的 V4 服务。

```sh
PYTHONPATH="$PWD/backend:$PWD" DERMATOME_ENV=development ENABLE_REFERENCE_MATCHING=1 backend/.venv/bin/python -B -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
curl --fail http://127.0.0.1:8000/api/v1/health
```

- 有授权读取官方本地权重时，才用启动AI后端.command 启动真实推理服务。
- scripts/test_cloud_*.py 与公网测试脚本需显式授权，离线总入口不包含这些脚本。
- 图谱检查与分包估算不能代替微信原生编译、真机点击或临床审核。
- 目录内现有测试不得移除、放宽断言或降为跳过以掩盖失败。

## 9. 双模型文件交接

- 当收到 .ai_handoff/task.md 时，先阅读授权、目标、风险区域和验收标准。
- .ai_handoff/ 已从 Git 忽略。交接记录不得放入任何密钥、病例信息或复制权重。
- 任务完成后写 .ai_handoff/report.md，保持可快速接续。
- report.md 至少包含目标完成状态、精简验收摘要、修改文件列表。
- 列出独立复现命令、退出码、用例总数、耗时及未运行项目。
- 只记录产出图片的仓库相对路径。私密路径用可识别的目录级别替代个人编号。
- 报告已有工作树阻塞、遗留问题和下一步依赖。
- 常规进度遵守 task.md 只追加规则。范围明确排除 task.md 时，用本次授权报告留证。
- 命令、实测和真机结果分别标注 PASSED、FAILED 或 NOT_RUN。

## 10. 复核索引

- [全仓架构地图](docs/repo_architecture_map.md)
- [隐私、安全与稳定性体检](docs/security_and_stability_audit.md)
- [临床工作流审计](docs/clinical_workflow_audit_v21.md)
- [API 合同](docs/api.md)
- [图谱规范](docs/atlas-spec.md)
- [隐私约束](docs/privacy.md)
- [历史进度与已验证范围](task.md)
