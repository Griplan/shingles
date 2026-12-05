from bisect import bisect_right
from functools import lru_cache
from math import sqrt

from shapely.geometry import LineString, Polygon

from common import ATLAS_ID, ATLAS_VERSION, BASIS, INPUTS, LABELS, META, OUTPUT, RESOURCE_KEY, ROOT, SOURCE, VIEWS, content_hash, multi, read, sha, write


WIDTH = 160
PROFILES = {
    "back": [(0, .255), (.075, .238), (.24, .15), (.36, .154), (.53, .199),
             (.655, .234), (.73, .224), (.84, .16), (.90, .166), (1, .19)],
    "front": [(0, .648), (.09, .706), (.18, .746), (.29, .79), (.37, .787),
              (.51, .766), (.63, .779), (.76, .796), (.87, .785), (.95, .754), (1, .68)],
}
COLORS = ("#b9dce4", "#c9dfcb", "#eddfb6", "#edcfc3", "#dacde7", "#bdd9e8",
          "#bedfd3", "#e9e2b9", "#edcfce", "#d3d1e9", "#c5dde9", "#bddfc9", "#eddfbd")
SOURCE_ID = "lateral-goran-proxy-bridge-v2"
NOTICE = "正面模板代理点与背面近脊柱参考经约束后生成的侧面示意。分区及参考线待医学审核。"


def smoothstep(value):
    return value * value * (3 - 2 * value)


def parameter(side, y):
    # The anterior hip turns horizontally into the cut at its lowest point.
    return 1 - sqrt(1 - y) if side == "front" else y


@lru_cache(maxsize=2)
def cubic_profile(side):
    knots = PROFILES[side]
    t = [parameter(side, y) for y, _ in knots]
    x = [value for _, value in knots]
    h = [b-a for a, b in zip(t, t[1:])]
    secants = [(b-a)/step for a, b, step in zip(x, x[1:], h)]
    tangents = [secants[0]]
    for i, (first, second) in enumerate(zip(secants, secants[1:])):
        if first * second <= 0:
            tangents.append(0.)
        else:
            w1, w2 = 2*h[i+1] + h[i], h[i+1] + 2*h[i]
            tangents.append((w1 + w2)/(w1/first + w2/second))
    tangents.append(secants[-1])
    return t, x, tangents


def profile(side, y):
    t, x, tangents = cubic_profile(side)
    value = parameter(side, y)
    i = min(len(t)-2, max(0, bisect_right(t, value)-1))
    span = t[i+1] - t[i]
    u = (value-t[i])/span
    result = (x[i] + (x[i+1]-x[i])*smoothstep(u)
              + span*u*(1-u)*((1-u)*tangents[i]-u*tangents[i+1]))
    return round(result, 12)


def bezier(controls, count=128):
    points = []
    for i in range(count+1):
        u = i/count
        weights = ((1-u)**3, 3*u*(1-u)**2, 3*u*u*(1-u), u**3)
        points.append(tuple(round(sum(w*v for w, v in zip(weights, axis)), 12) for axis in zip(*controls)))
    return points


def hip_cut(back_y, front_y):
    back_x = profile("back", back_y)
    front_x = profile("front", front_y)
    dy = (front_y-back_y)*.33
    tangent = (profile("back", back_y+.00001)-profile("back", back_y-.00001))/.00002
    return bezier([(back_x, back_y), (back_x + tangent*dy, back_y+dy),
                   (front_x-.085, front_y), (front_x, front_y)])


def bridge(back_y, front_y, shoulder=False):
    points = []
    for step in range(129):
        u = step / 128
        # Localize the rise near the anterior axillary fold on the upper cut.
        t = u**2 * (2-u) if shoulder else u
        y = round(back_y + (front_y - back_y) * smoothstep(t), 12)
        back_x, front_x = profile("back", y), profile("front", y)
        x = round(back_x + (front_x - back_x) * u, 12)
        points.append((x, y))
    if any(first[0] >= second[0] for first, second in zip(points, points[1:])):
        raise ValueError("boundary is not monotone in x")
    return points


def edge(side, top, bottom):
    if not top < bottom:
        raise ValueError(f"unordered {side} seam")
    samples = [step / 512 for step in range(513)]
    # Resolve the near-horizontal anterior tangent by also sampling in curve parameter.
    if side == "front" and bottom == 1:
        samples.extend(1-(k/256)**2 for k in range(32))
    levels = sorted({top, bottom, *(y for y in samples if top < y < bottom)})
    return [(profile(side, y), y) for y in levels]


def ring(ceiling, floor, anterior, posterior):
    return Polygon([*ceiling, *anterior[1:-1], *reversed(floor), *reversed(posterior[1:-1])])


def guide_marks(body, boundaries, landmarks, low, span):
    back, front = boundaries[0][0], boundaries[0][-1]
    hip = boundaries[-1][0]
    # Open strokes use the torso transform, including the display margins above/below the cut.
    shoulder = bezier([back, (.27, -.042), (.369, -.039), (.395, -.084)], 32)
    shoulder += bezier([shoulder[-1], (.408, -.1065), (.416, -.127), (.422, -.137)], 24)[1:]
    marks = [
        dict(id="shoulder_upper_arm", style="extension", points=shoulder),
        dict(id="anterior_upper_arm", style="extension",
             points=bezier([front, (.594, -.003), (.575, -.07), (.573, -.135)], 48)),
        dict(id="posterior_upper_hip", style="extension",
             points=bezier([hip, (hip[0]-.01, hip[1]+.043), (.132, .954), (.171, 1.017)], 48)),
    ]
    for key in ("nipple_line", "umbilicus_level", "iliac_crest_waist"):
        y = round((landmarks[key]["body_y"] - low) / span, 12)
        x = round(body.intersection(LineString([(0, y), (1, y)])).bounds[2], 12)
        marks.append(dict(id=key, style="landmark", points=[(x, y), (round(x+.035, 12), y)]))
    return marks


def svg(path, width, height, ring_points, marks, view_box):
    def points(coords):
        return " ".join(f"{x*width:.9f},{y*height:.9f}" for x, y in coords)

    lines = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view_box}" role="img">',
             '<title>Raised-arm lateral torso · review draft v2.1</title>',
             f'<polygon id="body_outline" points="{points(ring_points)}" fill="#f5e6d9" stroke="#354558" stroke-width=".6"/>',
             '<g id="visual_guides" fill="none" pointer-events="none" stroke-linecap="round">']
    for mark in marks:
        landmark = mark["style"] == "landmark"
        style = 'stroke="#638999" stroke-width=".45"' if landmark else 'stroke="#a2b3ba" stroke-width=".45" stroke-dasharray="1.3 1.3"'
        lines.append(f'<polyline id="{mark["id"]}" points="{points(mark["points"])}" {style}/>')
        if landmark:
            x, y = mark["points"][0]
            lines.append(f'<circle cx="{x*width:.9f}" cy="{y*height:.9f}" r=".72" fill="#638999"/>')
    path.write_text("\n".join([*lines, "</g>", "</svg>", ""]), encoding="utf-8")


def mirrored(polygon):
    return Polygon([(round(1 - x, 12), y) for x, y in polygon.exterior.coords])


def main():
    audit = read(OUTPUT / "anchor_audit.json")
    for path, expected in audit["source_sha256"].items():
        if sha(ROOT / path) != expected:
            raise ValueError("source data changed after anchor extraction; rerun stage 1")
    corrected = audit["corrected_lateral_anchors"]
    seams = [corrected["back_seams"], corrected["front_seams"]]
    low, high = min(column[0] for column in seams), max(column[-1] for column in seams)
    span = high - low
    height = 900 * span
    scale = WIDTH / 400 * span
    local = [[round((y - low) / span, 12) for y in column] for column in seams]
    boundaries = [bridge(back, front, shoulder=index == 0)
                  for index, (back, front) in enumerate(zip(local[0][:-1], local[1][:-1]))]
    boundaries.append(hip_cut(local[0][-1], local[1][-1]))
    posterior = [edge("back", a, b) for a, b in zip(local[0], local[0][1:])]
    anterior = [edge("front", a, b) for a, b in zip(local[1], local[1][1:])]
    combine_edges = lambda pieces: pieces[0] + [point for piece in pieces[1:] for point in piece[1:]]
    body = ring(boundaries[0], boundaries[-1], combine_edges(anterior), combine_edges(posterior))
    regions = []
    for index, label in enumerate(LABELS):
        cell = ring(boundaries[index], boundaries[index+1], anterior[index], posterior[index])
        clipped = cell.intersection(body)
        if clipped.geom_type != "Polygon" or not clipped.is_valid or clipped.interiors or clipped.area <= 0:
            raise ValueError(f"invalid partition for {label}")
        regions.append(clipped)
    assert body.is_valid
    metadata = dict(
        body_y_range=[low, high],
        body_y_mapping=dict(scale=span, offset=low,
                            local_to_body="y_body = offset + scale * y_local",
                            body_to_local="y_local = (y_body - offset) / scale",
                            alignment="direct linear drawing-height alignment with registered front view"),
        cross_view_alignment=dict(
            front=dict(mode="body_y_mapping", description="正面与侧面按同一全身归一化 Y 高度线性对齐。"),
            back=dict(mode="dermatome_id", description="背面保留原图 2D 透视，跨面按皮节编号高亮；近脊柱高度仅供审稿追溯。"),
        ),
        surface_scale=scale,
        surface_scale_basis=dict(kind="logical_template_area_proxy", source_canvas=[400, 900],
                                 lateral_canvas=[WIDTH, height], formula="(lateral_width * lateral_height) / (400 * 900)",
                                 physical_calibration=False),
        anatomical_bounds=dict(anterior="anterior_axillary_line", posterior="posterior_axillary_line",
                              convention="draft ownership seams, no cross-view deduplication performed",
                              source_views_must_be_seam_clipped_before_area_sum=True),
    )
    base_manifest = read(SOURCE / "manifest.json")
    attribution = "Goran_tek-en / Wikimedia Commons / CC BY-SA 4.0；正背面注册参考区用于锚点提取与审计，侧面分界为新增示意插值。"
    manifest = dict(**BASIS, **META, atlasId=ATLAS_ID, atlasVersion=ATLAS_VERSION,
                    sourceTitle=base_manifest["sourceTitle"] + " · lateral bridge draft",
                    sourceUrl=base_manifest["sourceUrl"], attribution=attribution, license="CC BY-SA 4.0",
                    sourceLicenseStatus="verified", technicalValidationStatus="passed_offline_geometry",
                    coverageNote=NOTICE)
    body_output = dict(**BASIS, coordinateSystem="normalized_2d_top_left", views={})
    resource = dict(**BASIS, **metadata, logicalWidth=WIDTH, logicalHeight=height,
                    coordinateSystem="normalized_2d_top_left", views={},
                    source=dict(title=manifest["sourceTitle"], license=manifest["license"], attribution=attribution))
    right_marks = guide_marks(body, boundaries, audit["landmarks"], low, span)
    guides = dict(atlasVersion=ATLAS_VERSION, coordinateSystem="normalized_2d_top_left",
                  display_bounds=[0, -.15, 1, 1.04], use="display_only", views={})
    for view, side in VIEWS.items():
        mirror = side == "left"
        outline = mirrored(body) if mirror else body
        marks = [{**mark, "points": [(round(1-x, 12) if mirror else x, y) for x, y in mark["points"]]}
                 for mark in right_marks]
        guides["views"][view] = marks
        aligned = "anterior_left_posterior_right" if mirror else "posterior_left_anterior_right"
        body_output["views"][view] = dict(**BASIS, side=side, geometry=multi(outline))
        resource["views"][view] = dict(anatomicalSide=side, body=multi(outline), orientation=aligned,
                                       imagePath=f"{view}.png", svgPath=f"{view}.svg", contextSvgPath=f"{view}-context.svg",
                                       visualGuidesPath="visual_guides.json")
        output = dict(**BASIS, **META, **metadata, atlasId=ATLAS_ID, atlasVersion=ATLAS_VERSION,
                      view=view, side=side, orientation=aligned, coordinateSystem="normalized_2d_top_left",
                      logicalWidth=WIDTH, logicalHeight=height, geometry=multi(outline), regions=[])
        for label, polygon, color in zip(LABELS, regions, COLORS):
            geom = mirrored(polygon) if mirror else polygon
            position = geom.representative_point()
            geometry = multi(geom)
            output["regions"].append(dict(
                **BASIS, **META, id=f"{view}-schematic-{label.lower()}", view=view, viewId=view,
                side=side, atlasId=ATLAS_ID, atlasVersion=ATLAS_VERSION, partitionType="schematic_region",
                labelId=label, sourceLabel=label, displayName=f"示意 {label}", color=color,
                geometry=geometry, polygonGeometry=geometry, labelPoint=dict(x=position.x, y=position.y),
                sourceRefs=[SOURCE_ID], sourcePathIndices=[], sourcePathId=None,
                productionStatus="offline_review_draft", derivation=NOTICE,
                registrationMethod="regularized_front_and_constrained_medial_back_monotone_bridge_and_shell_clip",
            ))
        write(OUTPUT / f"{view}.json", output)
        shell = output["geometry"]["coordinates"][0][0]
        svg(OUTPUT / f"{view}.svg", WIDTH, height, shell, marks, f"0 0 {WIDTH} {height:.12f}")
        x0, y0, x1, y1 = guides["display_bounds"]
        svg(OUTPUT / f"{view}-context.svg", WIDTH, height, shell, marks,
            f"{x0*WIDTH} {y0*height:.12f} {(x1-x0)*WIDTH} {(y1-y0)*height:.12f}")
    write(OUTPUT / "visual_guides.json", guides)
    write(OUTPUT / "lateral_torso-resource.json", resource)
    body_output["sourceSHA256"] = {RESOURCE_KEY: sha(OUTPUT / "lateral_torso-resource.json")}
    write(OUTPUT / "lateral_torso-body.json", body_output)
    write(OUTPUT / "sources.json", dict(
        boundarySystem="schematic_skin_partition", boundaryLicenseStatus="verified", sources=[dict(
            id=SOURCE_ID, purpose="artificial_partition_design", author="Goran_tek-en (source atlas); repository (bridge)",
            url=base_manifest["sourceUrl"], license="CC BY-SA 4.0", licenseStatus="verified",
            boundaryEvidence="Schematic interpolation from anterior template proxies and constrained reference to the medial back trace.",
        )]))
    write(OUTPUT / "registration.json", dict(
        **BASIS, **META, **metadata, status="passed_offline_geometry",
        source_sha256=audit["source_sha256"], source_anchor_audit_sha256=sha(OUTPUT / "anchor_audit.json"),
        seam_fusion="Regularized anterior seams fitted to four proxies and bounded monotone posterior drop using medial reference",
        seams=[dict(above=LABELS[i-1] if i else None, below=LABELS[i] if i < len(LABELS) else None,
                    back_y=seams[0][i], front_y=seams[1][i], delta_y=seams[1][i]-seams[0][i],
                    local_right_curve=curve)
               for i, curve in enumerate(boundaries)],
        design_profile=PROFILES, landmarks=audit["landmarks"],
    ))
    write(OUTPUT / "manifest.json", dict(**manifest, contentSHA256=content_hash(
        {name: (OUTPUT / name).read_bytes() for name in INPUTS})))
    print(f"13 partitions per side; body_y={low:.9f}..{high:.9f}; lateral canvas={WIDTH}×{height:.6f}; surface_scale={scale:.9f}")


if __name__ == "__main__":
    main()
