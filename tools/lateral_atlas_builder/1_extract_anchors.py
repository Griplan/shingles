import statistics

import numpy as np
from shapely.geometry import LineString, shape
from shapely.ops import unary_union

from common import BODY, LABELS, OUTPUT, ROOT, SOURCE, parts, read, sha, write


TOP_SEARCH = 0.235
BOTTOM = 0.533
INSET = 0.009
MEDIAL_X = {"left": 0.425, "right": 0.575}
MIN_WIDTH_RATIO = 0.45
MAX_WIDTH_RATIO = 1.60
FRONT_CURVATURE_WEIGHT = 5.0
FRONT_WIDTH_WEIGHT = 2.0
BASE_DROP = 0.006
DROP_CAP = 0.029
DROP_PROGRESS_EXPONENT = 0.90


def edge_x(segment, y):
    (x0, y0), (x1, y1) = segment
    return x0 + (x1 - x0) * ((y - y0) / (y1 - y0))


def central_flank(body, left):
    edges = []
    for polygon in parts(body, "Polygon"):
        for ring in (polygon.exterior, *polygon.interiors):
            for start, end in zip(ring.coords, list(ring.coords)[1:]):
                if start[1] != end[1]:
                    edges.append(tuple(sorted((start, end), key=lambda point: point[1])))
    levels = sorted({TOP_SEARCH, BOTTOM, *(y for edge in edges for _, y in edge if TOP_SEARCH < y < BOTTOM)})
    selected = []
    for lower, upper in zip(levels, levels[1:]):
        y = (lower + upper) / 2
        hits = sorted((edge_x(edge, y), edge) for edge in edges if edge[0][1] < y < edge[1][1])
        central = next((pair for pair in zip(hits[::2], hits[1::2]) if pair[0][0] < 0.5 < pair[1][0]), None)
        if central is None:
            raise ValueError(f"no midline torso shell at y={y}")
        x, boundary = central[0 if left else 1]
        selected.append((lower, upper, x, boundary))
    # Search upwards from the hip until the torso is joined to the outer arm.
    visible = []
    for lower, upper, x, boundary in reversed(selected):
        if abs(x - 0.5) >= 0.22:
            break
        visible.append(((edge_x(boundary, lower), lower), (edge_x(boundary, upper), upper)))
    if not visible:
        raise ValueError("no arm-separated torso contour")
    ordered = list(reversed(visible))
    return [ordered[0][0], *(edge[1] for edge in ordered)]


def intervals(geometry):
    spans = sorted([line.bounds[1], line.bounds[3]] for line in parts(geometry, "LineString") if line.length > 0)
    merged = []
    for first, last in spans:
        if merged and first - merged[-1][1] <= 1e-12:
            merged[-1][1] = max(last, merged[-1][1])
        else:
            merged.append([first, last])
    return merged


def analyze_view(document, body, side):
    view = document["view"]
    left = (view, side) in {("front", "right"), ("back", "left")}
    visible = central_flank(body, left)
    direction = 1 if left else -1
    split_y = visible[0][1]
    x0 = visible[0][0] + direction * INSET
    proxy = [(x0, TOP_SEARCH), *((x + direction * INSET, y) for x, y in visible)]
    source_edge, trace = LineString(visible), LineString(proxy)
    if trace.difference(body).length > 1e-10:
        raise ValueError(f"inset anchor trace leaves the source body on {view}/{side}")
    available = {}
    for region in document["regions"]:
        if region["side"] == side and region["labelId"].startswith(("T", "L")):
            available.setdefault(region["labelId"], []).append(region)
    measured = {}
    for label, regions in sorted(available.items()):
        geometry = unary_union([shape(region["geometry"]) for region in regions])
        cast = intervals(trace.intersection(geometry))
        direct = intervals(source_edge.intersection(geometry))
        if not cast and not direct:
            continue
        record = dict(proxy_intervals=cast, visible_edge_intervals=direct,
                      source_region_ids=[region["id"] for region in regions],
                      source_refs=sorted({ref for region in regions for ref in region["sourceRefs"]}),
                      source_path_indices=sorted({idx for region in regions for idx in region.get("sourcePathIndices", [])}))
        if cast:
            dominant = max(cast, key=lambda span: span[1] - span[0])
            record.update(y_top=dominant[0], y_bottom=dominant[1],
                          anchor_kind=(
                              "upper_occluded_inboard_proxy" if dominant[1] <= split_y
                              else "visible_flank_inboard_proxy" if dominant[0] >= split_y
                              else "crosses_visibility_transition"))
        measured[label] = record
    for label in LABELS:
        if "y_top" not in measured.get(label, {}):
            raise ValueError(f"required label {label} has no projected anchor on {view}/{side}")
    return dict(anatomical_side=side, screen_edge="left" if left else "right",
                first_visible_flank_y=split_y, visible_trace=visible, projection_trace=proxy, labels=measured)


def contiguous_seams(intervals):
    return [intervals[LABELS[0]][0], *[
        statistics.mean((intervals[above][1], intervals[below][0]))
        for above, below in zip(LABELS, LABELS[1:])
    ], intervals[LABELS[-1]][1]]


def back_medial(document):
    measured = {}
    for side, x in MEDIAL_X.items():
        trace = LineString([(x, TOP_SEARCH), (x, BOTTOM)])
        spans = {}
        for label in LABELS:
            selected = [shape(region["geometry"]) for region in document["regions"]
                        if region["side"] == side and region["labelId"] == label]
            candidates = intervals(trace.intersection(unary_union(selected)))
            if not candidates:
                raise ValueError(f"missing medial back interval for {side}/{label}")
            spans[label] = max(candidates, key=lambda item: item[1]-item[0])
        measured[side] = dict(x=x, intervals=spans, seams=contiguous_seams(spans))
    average = [statistics.mean(values) for values in zip(*(part["seams"] for part in measured.values()))]
    return dict(sides=measured, mean_seams=average)


def fit_front(raw, references):
    basis = np.eye(len(raw))
    first = np.diff(basis, axis=0)
    second = np.diff(first, axis=0)
    # Penalize height changes and uneven bands while exactly retaining the four anterior proxies.
    quadratic = (basis + FRONT_CURVATURE_WEIGHT * np.einsum("ki,kj->ij", second, second)
                 + FRONT_WIDTH_WEIGHT * np.einsum("ki,kj->ij", first, first))
    ideal = np.full(len(LABELS), (raw[-1]-raw[0])/len(LABELS))
    linear = np.array(raw) + FRONT_WIDTH_WEIGHT * (first.T @ ideal)
    rows, targets = [], []
    for item in references.values():
        above, below = item["seam_indices"]
        rows.append((basis[above]+basis[below])/2)
        targets.append(item["body_y"])
    constraints = np.stack(rows)
    system = np.block([[quadratic, constraints.T], [constraints, np.zeros((len(rows), len(rows)))]])
    fitted = np.linalg.solve(system, np.r_[linear, targets])[:len(raw)]
    if np.max(np.abs(constraints @ fitted - targets)) >= 1e-12:
        raise ValueError("anterior landmark constraint missed")
    return fitted


def corrected_anchors(fused, medial, front_document):
    def label_y(label):
        return statistics.mean(region["labelPoint"]["y"] for region in front_document["regions"]
                               if region["labelId"] == label and region["side"] in ("left", "right"))

    anterior = {}
    for key, label, title in (("nipple_line", "T4", "乳头线 (T4)"),
                              ("xiphoid_level", "T6", "剑突水平 (T6)"),
                              ("umbilicus_level", "T10", "脐水平 (T10)")):
        index = LABELS.index(label)
        anterior[key] = dict(label=title, body_y=label_y(label), seam_indices=[index, index+1],
                             method=f"exact front band midpoint fit to Goran {label} labelPoint mean, anatomical proxy")
    lower = LABELS.index("L1")
    anterior["t12_l1_transition"] = dict(label="髂嵴至腹股沟上缘 (T12/L1)", seam_indices=[lower, lower],
                                        body_y=statistics.mean((label_y("T12"), label_y("L1"))),
                                        method="exact front seam fit to midpoint of T12/L1 labelPoint means, design proxy")
    source_front = contiguous_seams({label: fused[label]["front"] for label in LABELS})
    front = fit_front(source_front, anterior)
    # Bring the rise in slightly earlier to account for widening at the chest.
    position = np.linspace(0, 1, len(front)) ** DROP_PROGRESS_EXPONENT
    smooth = position * position * (3 - 2*position)
    target_drop = front - np.array(medial["mean_seams"])
    numerator = float(np.dot(smooth, target_drop - BASE_DROP))
    denominator = float(np.dot(smooth, smooth))
    # Fit a bounded smoothstep amplitude; its rise changes gently and never reverses.
    fitted_amplitude = numerator/denominator
    amplitude = min(DROP_CAP, max(0, fitted_amplitude))
    drop = BASE_DROP + amplitude*smooth
    back = front-drop
    widths = {"back": np.diff(back), "front": np.diff(front)}
    ratios = {axis: values / values.mean() for axis, values in widths.items()}
    if any(not (MIN_WIDTH_RATIO <= values.min() <= values.max() <= MAX_WIDTH_RATIO)
           for values in ratios.values()):
        raise ValueError("regularized bands fall outside width limits")
    partitions = {}
    for index, label in enumerate(LABELS):
        front_span, back_span = front[index:index+2], back[index:index+2]
        partitions[label] = dict(back=back_span.tolist(), front=front_span.tolist(),
                                delta_front_minus_back=float(drop[index:index+2].mean()),
                                endpoint_delta_front_minus_back=drop[index:index+2].tolist(),
                                band_width_ratio_to_mean={axis: float(values[index]) for axis, values in ratios.items()})
    landmarks = {
        "axillary_fold": dict(label="腋窝下缘", body_y=float(front[:2].mean()),
                              method="raised-arm design proxy using corrected front T2 band midpoint"),
        "nipple_line": anterior["nipple_line"],
        "umbilicus_level": anterior["umbilicus_level"],
        "iliac_crest_waist": dict(label="髂嵴 (L1)", body_y=float(front[lower:lower+2].mean()),
                                   method="corrected L1 midpoint, review proxy; not the L1 sensory testing point"),
    }
    return dict(
        by_label=partitions, front_seams=front.tolist(), back_seams=back.tolist(), delta_y=drop.tolist(),
        anterior_constraints=anterior, raw_front_seams=source_front,
        width_ratio_limits=[MIN_WIDTH_RATIO, MAX_WIDTH_RATIO],
        method=dict(front_width_weight=FRONT_WIDTH_WEIGHT, front_curvature_weight=FRONT_CURVATURE_WEIGHT,
                    back="least-squares fit to medial trace with bounded monotone smoothstep",
                    base_drop=BASE_DROP, maximum_extra_drop=DROP_CAP,
                    drop_progress_exponent=DROP_PROGRESS_EXPONENT,
                    unconstrained_extra_drop=fitted_amplitude, fitted_extra_drop=amplitude),
    ), landmarks


def main():
    views = read(BODY)["views"]
    documents = {view: read(SOURCE / f"{view}.json") for view in ("back", "front")}
    measured = {view: {side: analyze_view(documents[view], shape(views[view]["geometry"]), side)
                       for side in ("right", "left")} for view in documents}
    fused = {}
    for label in LABELS:
        axes = {view: [statistics.mean(measured[view][side]["labels"][label][axis]
                                      for side in ("left", "right")) for axis in ("y_top", "y_bottom")]
                for view in documents}
        fused[label] = dict(back=axes["back"], front=axes["front"],
                            delta_front_minus_back=statistics.mean(axes["front"]) - statistics.mean(axes["back"]),
                            endpoint_delta_front_minus_back=[front - back for front, back in zip(axes["front"], axes["back"])])
    medial = back_medial(documents["back"])
    corrected, landmarks = corrected_anchors(fused, medial, documents["front"])
    lines = []
    for label, row in corrected["by_label"].items():
        ratios = row["band_width_ratio_to_mean"]
        lines.append(f"{label:>3}  back {row['back'][0]:.6f}–{row['back'][1]:.6f}   front "
                     f"{row['front'][0]:.6f}–{row['front'][1]:.6f}   Δ(mid) {row['delta_front_minus_back']:+.6f}"
                     f"   W back/front {ratios['back']:.1%}/{ratios['front']:.1%}")
    inputs = [BODY, *(SOURCE / filename for filename in ("front.json", "back.json", "manifest.json"))]
    audit = dict(coordinateSystem="normalized_2d_top_left", source_canvas=[400, 900],
                 source_sha256={str(path.relative_to(ROOT)): sha(path) for path in inputs},
                 settings=dict(top_search=TOP_SEARCH, crop_bottom=BOTTOM, inward_offset_x=INSET,
                               blend="arithmetic mean of anatomical left and right"),
                 raw_goran_outer_anchors=dict(views=measured, sides_fused=fused),
                 raw_goran_back_medial_anchors=medial,
                 corrected_lateral_anchors=corrected, landmarks=landmarks)
    write(OUTPUT / "anchor_audit.json", audit)
    lines.extend(f"{item['label']} Y={item['body_y']:.6f} (proxy)" for item in landmarks.values())
    summary = "\n".join(lines) + "\n"
    (OUTPUT / "anchor_console.txt").write_text(summary, encoding="utf-8")
    print(summary, end="")


if __name__ == "__main__":
    main()
