# 左右侧腰腹皮节桥接草案 v2.1

每侧 13 区，覆盖 T2–T12、L1、L2。图谱 ID 为 `lateral-torso-goran-bridge-draft-v2`，版本为 `lateral-torso-goran-bridge-draft.2.1`，模板版本为 `0.2.1`，发布状态为 `offline_review_draft`，医学审核为 `pending`，`mappingEnabled=false`。分界来自模板锚点与几何约束。真实侧面分布、体位变化和个体差异待临床审核。

## 数据契约与来源

| 读取位置 | 用途 |
| --- | --- |
| `data/atlas/goran-2022-preview-v3/{front,back}.json` 及 `manifest.json` | Goran 注册底图、皮节实例、来源及版本。源导出使用 `commons-neutral-v1 / 4.0.1` |
| `data/body/commons-template4-hands-v2.json` | 正背面 400×900 逻辑画布的有效皮肤、多片轮廓和局部孔洞 |
| `data/atlas/perineum-schematic-v1/`、`data/body/perineum-{resource,v1}.json` | 局部示意图谱、资源轮廓与 body 导出范式 |
| `backend/app/services/{atlas_service,local_atlas_service,body_intersection,dermatome_matcher}.py`、`backend/app/schemas/evaluate.py` | 固定身份和摘要、几何加载、裁剪、V4 覆盖比例与请求限制 |

元数据沿用 `view`/`side`、`atlasId`/`atlasVersion`、`templateId`/`templateVersion`/`geometryId`/`regionSetId` 与 `regions[]`。每个区域独立保存 `id`、`labelId`、`sourceLabel`、`partitionType`、`sourceRefs`、色值、标签点与 `geometry`。实例 ID 与节段标签是不同字段。源图组合标签按原样记入审计，无拆分；新分区标为 `schematic_region`，保留 `Tn`/`Ln` 作为参考标识。

坐标为左上原点 `normalized_2d_top_left`，X 向右、Y 向下，均在 `[0,1]`。文件几何使用 GeoJSON `MultiPolygon` 的 `[多边形][环][顶点][x,y]`，显式首尾闭合，外环数值方向为正，有孔时方向反转。本草案各区都是单片、无孔。API 的标注载荷另用 `coordinateSpace=body_template_normalized_v1` 和 `{x,y}` 点对象。轮廓 SVG 以逻辑画布为 `viewBox`；`lateral_torso-resource.json` 提供局部视图朝向与资源路径，`lateral_torso-body.json` 提供后端轮廓和资源校验。

## 锚点和假设

`anchor_audit.json` 中的 `raw_goran_outer_anchors` 保存四条按视图和解剖侧区分的可见外缘与内移 0.009 的投影线，以及各源区与两条线相交的区间。对垂臂遮挡的上胸，投影线从腋部朝上延长至搜索上限。每节取投影线上 Y 跨度最长的连续段，将解剖左右两侧求均值，再把相邻节段端点取均值作为源分界参考。V1 的原始背面外缘读数保留供审计。V2 后缘另以 `x=0.425 / 0.575` 切原始背面皮节多边形，保存在 `raw_goran_back_medial_anchors`。

`corrected_lateral_anchors` 保存全部 14 条拟合分界和每节带宽。前缘最小化对原始投影的偏移、带宽偏差和相邻带宽突变，并用等式锁定四个模板代理位置。T4 乳头线、T6 剑突、T10 脐水平分别取对应正面皮节标签点左右平均，约束到各带中点。T12/L1 接缝锁定在这两节正面标签点的中间位置。前三个名称参照 [ISNCSCI 2019 感觉检查点](https://pmc.ncbi.nlm.nih.gov/articles/PMC8152171/)，其坐标来自 Goran 注册图。T12/L1 接缝和审稿图上的髂嵴线是本草案的模板代理位置。

后缘用左右平均的近脊柱截线拟合正面到后缘的落差。令分界序号为 `i=0…13`，`u=(i/13)^0.90`，`delta_y=0.006 + a(3u²−2u³)`，其中 `a` 是约束在 `[0, 0.029]` 的最小二乘拟合幅度。本版取到上限 `0.029`，确保源图背面外缘下坠不会逆转侧面方向。Y 向下递增，`y_back=y_front−delta_y`，正差对应背高前低。用侧面逻辑尺寸计算的分界弦角从 4.728° 平滑增加至 20.796°，相邻分界最大角度增量为 2.081°。

右侧图后背朝左、前胸朝右，左侧轮廓和分区逐顶点镜像。v2.1 使用带共享切线的分段三次 Hermite 插值，前缘使用参数 `t=1−√(1−y)` 描述近髋水平切线。T2–T4 前侧向外微凸，腰窝内收与下腹外凸的幅度均减小。L2 下缘采用与后缘切线相接的三次 Bézier 曲线，前端以水平切线闭合。每条分界采样为 128 段，相邻分区共享采样点。v2 的双侧原始轮廓、14 对 Y 锚点和源文件摘要保存在 `baseline_v2/contours_and_anchors.json`。对比图直接读取这份快照。

每侧的三条姿态延伸线和三个前缘地标短标尺单独存放在 `outputs/visual_guides.json`。它们使用与人体相同的坐标变换，延伸到原画布上下留白的点可超出 Y 的 0–1 范围。配准 SVG 使用原逻辑视框，`*-context.svg` 使用该文件中的 `display_bounds` 展示完整虚线。两个 SVG 均以独立 `visual_guides` 分组绘制，只读叠加采用 `pointer-events="none"`。后端读取单独的 body 和分区文件。质检在独立目录移除引导资料后重新运行原加载器、裁剪与 V4 匹配，逐值核对双侧结果。

审稿图保留四条水平辅助线。腋窝下缘取修正后前缘 T2 带中点，乳头和脐采用已锁定的 T4/T10 代理，髂嵴取修正后前缘 L1 带中点。三视图中，蓝色虚线连接相同 Y，紫灰软线连接背面近脊柱参考与侧面对应分界。

## 跨面高度与面积

全身归一化裁切区间为 `[0.251563451, 0.514155466]`，取后侧 T2 上界和前侧 L2 下界。设 `span=0.262592015`，则 `y_body=y_min+span*y_local`，逆映射 `y_local=(y_body−y_min)/span`。`cross_view_alignment` 规定正面按 `body_y_mapping` 与侧面联动。背面的 2D 透视仍沿用源图，推荐按 `dermatome_id` 高亮，近脊柱坐标用于审稿追溯。

`surface_scale=(160×(900×span))/(400×900)=0.105036806`。每侧逻辑画布为 `160×236.332813`，示意皮肤区域为 `0.545841432×0.105036806=0.057333441`，以 400×900 为共同逻辑画布面积基准。侧面宽度 160 为设计值，体表 cm² 尚未校准。V4 候选比例是候选交集面积除以标注多边形面积。跨视图合并仍需按 `anatomical_bounds` 裁切或进行注册去重。

## 运行及审核资料

从仓库根目录运行。复用现有 Python 环境，不安装或修改运行环境。

```sh
export PYTHONDONTWRITEBYTECODE=1
ai/.venv/bin/python tools/lateral_atlas_builder/1_extract_anchors.py
ai/.venv/bin/python tools/lateral_atlas_builder/2_build_lateral_atlas.py
PYTHONPATH="$PWD/backend" ai/.venv/bin/python tools/lateral_atlas_builder/3_qa_and_render.py --verify-reproducibility
(cd tools/lateral_atlas_builder/outputs && shasum -a 256 -c reproducibility.sha256)
```

2026-12-03 在 macOS Python 3.12.14、NumPy 2.1.3、Shapely 2.1.2、Pillow 11.1.0、Pydantic 2.14.1 及系统黑体下验证。两次独立完整生成的 24 个输出文件逐个 SHA-256 一致。14 条分界全部单调向前下倾，后缘带宽为均值的 68.6%–148.2%，前缘为 64.9%–133.5%。每侧 13 个合法单连通区、78 对重叠面积均为 0，未覆盖与越界面积均为 0，镜像在存储精度下逐顶点一致。

新旧对比图见 `outputs/preview_v2_vs_v21_contour_diff.png`。其余生成文件在 `outputs/`。查看 `anchor_audit.json`、`topology_qa_report.json`、两个 `*_lateral_torso.json`、`preview_tri_view_alignment.{png,svg}`、`preview_clinical_review_{right,left}.{png,svg}`。

测试原样调用固定局部图谱加载器，并通过进程内测试 body 和 `front`/`back` 别名实际运行裁剪及 V4 匹配。当前生产 Schema 和固定注册表明确拒绝新的侧面 ID，API 接入还需要经审核单独增加 View、版本绑定、数据注册、前端视图资源和面积策略。

双侧镜像合成标注均获得 100% 图谱面积覆盖和相同的 7 个候选比例，另测试了贴片部分越界时的裁剪。原版后端 `test_body_intersection.py` 和 `test_evaluate_api.py` 共 28 项回归通过。

来源衍生资料沿用 Goran_tek-en / Wikimedia Commons / CC BY-SA 4.0，正背参考数据及配准沿用仓库本地已有版本。审稿图标明新增侧面轮廓和插值，未引用患者图片。
