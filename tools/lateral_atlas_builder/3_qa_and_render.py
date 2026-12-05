import argparse
import itertools
import math
import os
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path
from statistics import mean
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image
from pydantic import ValidationError
from shapely.affinity import scale as reflect
from shapely.geometry import LineString, Point, box, shape
from shapely.ops import unary_union

from app.schemas.evaluate import BodyIntersectionRequest, EvaluateRequest, Identity
from app.services import body_intersection
from app.services.atlas_service import Dataset, load_dataset, valid_geometry
from app.services.dermatome_matcher import evaluate
from app.services.local_atlas_service import load_local_dataset
from app.utils.geometry import EvaluationError

from common import ATLAS_ID, ATLAS_VERSION, BASIS, HERE, INPUTS, LABELS, META, OUTPUT, RESOURCE_KEY, ROOT, VIEWS, content_hash, read, sha, write
from render import render


def topology(draft, registration):
    assert all(draft[key] == value for key, value in META.items())
    assert [item["labelId"] for item in draft["regions"]] == list(LABELS)
    assert draft["coordinateSystem"] == "normalized_2d_top_left"
    for feature in (draft, *draft["regions"]):
        source = feature["geometry"]
        assert source["type"] == "MultiPolygon"
        for polygon in source["coordinates"]:
            for ring in polygon:
                assert ring[0] == ring[-1]
                assert all(0 <= x <= 1 and 0 <= y <= 1 for x, y in ring)
    outer = valid_geometry(draft["geometry"])
    polygons = [valid_geometry(region["geometry"]) for region in draft["regions"]]
    assert all(item.is_valid and item.area > 0 and len(item.geoms) == 1 and not item.geoms[0].interiors
               and item.geoms[0].exterior.is_ccw and outer.covers(item) for item in polygons)
    for region, polygon in zip(draft["regions"], polygons):
        assert polygon.covers(Point(region["labelPoint"]["x"], region["labelPoint"]["y"]))
    adjacent = []
    maximum = 0.0
    for (first, region), (second, other) in itertools.combinations(enumerate(polygons), 2):
        intersection = region.intersection(other)
        maximum = max(maximum, intersection.area)
        assert intersection.area == 0.0
        if second - first == 1:
            curve = registration["seams"][second]["local_right_curve"]
            if draft["side"] == "left":
                curve = [(round(1-x, 12), y) for x, y in curve]
            reference = LineString(curve)
            assert abs(intersection.length - reference.length) < 1e-10
            assert intersection.hausdorff_distance(reference) < 1e-10
            adjacent.append(dict(pair=[LABELS[first], LABELS[second]], common_border=intersection.length))
        else:
            assert intersection.length == 0
    occupied = unary_union(polygons)
    missing, outside = outer.difference(occupied).area, occupied.difference(outer).area
    assert missing == outside == 0.0
    y0, y1 = draft["body_y_range"]
    mapping = draft["body_y_mapping"]
    assert mapping["offset"] == y0 and mapping["scale"] == y1-y0
    seam_error = max(abs(mapping["offset"] + mapping["scale"] * row["local_right_curve"][index][1] - row[f"{axis}_y"])
                     for row in registration["seams"] for index, axis in ((0, "back"), (-1, "front")))
    assert seam_error < 1e-11
    normalized_area = outer.area
    return dict(regions=len(polygons), single_contiguous=True, pair_count=len(polygons)*(len(polygons)-1)//2,
                maximum_pair_overlap=maximum, uncovered_area=missing, outside_area=outside,
                normalized_body_area=normalized_area,
                common_logical_area=normalized_area*draft["surface_scale"],
                max_anchor_body_y_projection_error=seam_error, adjacent_shared_borders=adjacent)


def slope_and_bands(audit, registration):
    fitted = audit["corrected_lateral_anchors"]
    seams = registration["seams"]
    assert len(seams) == len(LABELS) + 1 == 14
    assert [row["below"] for row in seams] == [*LABELS, None]
    widths = {}
    for edge in ("back", "front"):
        boundary_y = [seam[f"{edge}_y"] for seam in seams]
        assert boundary_y == fitted[f"{edge}_seams"]
        widths[edge] = [bottom - top for top, bottom in zip(boundary_y, boundary_y[1:])]
        assert all(width > 0 for width in widths[edge])
    deltas, angles = [], []
    width, height = registration["surface_scale_basis"]["lateral_canvas"]
    for seam in seams:
        assert seam["back_y"] <= seam["front_y"]
        delta = seam["front_y"] - seam["back_y"]
        assert math.isclose(delta, seam["delta_y"], abs_tol=1e-15)
        deltas.append(delta)
        points = seam["local_right_curve"]
        assert all(x0 < x1 and y0 <= y1 for (x0, y0), (x1, y1) in zip(points, points[1:]))
        (x0, y0), (x1, y1) = points[0], points[-1]
        angles.append(math.degrees(math.atan2((y1-y0)*height, (x1-x0)*width)))
    assert all(a <= b for a, b in zip(deltas, deltas[1:]))
    angle_changes = [b - a for a, b in zip(angles, angles[1:])]
    assert all(0 <= change <= 4 for change in angle_changes)
    ratios = {edge: [width / mean(values) for width in values] for edge, values in widths.items()}
    lower, upper = fitted["width_ratio_limits"]
    assert (lower, upper) == (.45, 1.60)
    assert all(lower <= ratio <= upper for values in ratios.values() for ratio in values)
    bands = {}
    for i, label in enumerate(LABELS):
        row = fitted["by_label"][label]
        assert all(math.isclose(row["band_width_ratio_to_mean"][edge], ratios[edge][i], abs_tol=1e-12)
                   for edge in ratios)
        bands[label] = row
    landmark_errors = {}
    for key, target in fitted["anterior_constraints"].items():
        a, b = target["seam_indices"]
        average = mean((seams[a]["front_y"], seams[b]["front_y"]))
        error = abs(average - target["body_y"])
        assert error < 1e-12
        landmark_errors[key] = error
    return dict(seam_count=len(seams), reverse_slope_count=sum(delta < 0 for delta in deltas),
                all_sampled_seams_monotone=True, min_delta_y=min(deltas), max_delta_y=max(deltas),
                posterior_to_anterior_chord_angles_degrees=angles,
                largest_adjacent_angle_change_degrees=max(angle_changes),
                width_ratio_limits=[lower, upper], observed_width_ratios={
                    edge: [min(values), max(values)] for edge, values in ratios.items()},
                anterior_proxy_fit_errors=landmark_errors, bands=bands)


def canonical_ring(polygon, mirrored=False):
    ring = [(round(1-x, 12) if mirrored else x, y) for x, y in list(polygon.exterior.coords)[:-1]]
    if mirrored:
        ring.reverse()
    first = ring.index(min(ring))
    return ring[first:] + ring[:first]


def geometry_payload(polygon):
    return dict(type="MultiPolygon", coordinateSpace="body_template_normalized_v1",
                coordinates=[[[dict(x=x, y=y) for x, y in polygon.exterior.coords]]])


def dry_run(drafts, folder=OUTPUT):
    body_file = folder / "lateral_torso-body.json"
    manifest = read(folder / "manifest.json")
    resource = folder / "lateral_torso-resource.json"
    assert manifest["contentSHA256"] == content_hash({name: (folder / name).read_bytes() for name in INPUTS})
    identity = Identity(
        template_id=BASIS["templateId"], template_version=BASIS["templateVersion"],
        geometry_id=BASIS["geometryId"], region_set_id=BASIS["regionSetId"],
        atlas_id=ATLAS_ID, atlas_version=ATLAS_VERSION, coordinate_system="normalized_2d_top_left",
        atlas_content_sha256=manifest["contentSHA256"], body_content_sha256=sha(body_file))
    config = SimpleNamespace(
        ATLAS_ID=ATLAS_ID, ATLAS_VERSION=ATLAS_VERSION, ATLAS_DIR=folder, BODY_FILE=body_file,
        BASIS=BASIS, INPUTS=INPUTS, VIEWS=VIEWS, RESOURCE_KEY=RESOURCE_KEY, RESOURCE_FILE=resource,
        content_hash=content_hash, SCHEMATIC=True)
    verified = load_local_dataset(identity, config)
    assert len(verified.regions) == 2*len(LABELS)
    try:
        load_dataset(identity)
    except EvaluationError as error:
        assert error.code == "ATLAS_NOT_FOUND"
    else:
        raise AssertionError("draft should not be in the existing production registry")

    body_aliases = {"right_lateral_torso": "front", "left_lateral_torso": "back"}
    mapped = read(body_file)
    mapped["views"] = {alias: mapped["views"][view] for view, alias in body_aliases.items()}
    result = {}
    with tempfile.TemporaryDirectory(prefix="qa-body-", dir=folder) as temporary:
        path = Path(temporary) / "test-body.json"
        write(path, mapped)
        with patch.object(body_intersection, "BODY_FILE", path):
            for view, alias in body_aliases.items():
                def on_side(geometry):
                    return reflect(geometry, xfact=-1, origin=(0.5, 0)) if drafts[view]["side"] == "left" else geometry
                lesion = on_side(box(.40, .46, .62, .81))
                partially_outside = on_side(box(.09, .49, .36, .71))
                params = dict(template_id=identity.template_id, template_version=identity.template_version,
                              geometry_id=identity.geometry_id, region_set_id=identity.region_set_id)
                try:
                    BodyIntersectionRequest(view=view, geometry=geometry_payload(lesion), **params)
                except ValidationError as error:
                    assert error.errors()[0]["loc"] == ("view",)
                else:
                    raise AssertionError("current BodyIntersectionRequest unexpectedly accepted the draft name")
                inside = body_intersection.clip_to_body(
                    BodyIntersectionRequest(view=alias, geometry=geometry_payload(lesion), **params))
                partial = body_intersection.clip_to_body(
                    BodyIntersectionRequest(view=alias, geometry=geometry_payload(partially_outside), **params))
                assert inside.status == "inside" and abs(inside.intersection_area-lesion.area) < 1e-12
                assert partial.status == "partial" and 0 < partial.outside_area_ratio < 1
                dataset = Dataset(identity, verified.manifest,
                                  tuple({**row, "view": alias} for row in verified.regions if row["view"] == view),
                                  {alias: verified.bodies[view]})
                request = EvaluateRequest(request_id="lateral-synthetic-qa", annotation_revision=0, identity=identity,
                                          lesions=[dict(id="synthetic", view=alias, geometry=inside.geometry)])
                match = evaluate(request, dataset).views[0]
                assert match.coverage_status == "full" and len(match.candidates) >= 3
                assert abs(sum(item.lesion_coverage_ratio for item in match.candidates)-1) < 1e-12
                result[view] = dict(local_loader="passed", runtime_alias=alias, clipping_inside=inside.status,
                                    partial_outside_ratio=partial.outside_area_ratio,
                                    clipped_normalized_area=inside.intersection_area,
                                    area_unit="normalized_template_area", covered_ratio=match.covered_ratio,
                                    candidates=[dict(label=item.label, normalized_area=item.intersection_area,
                                                     lesion_ratio=item.lesion_coverage_ratio) for item in match.candidates])
    return dict(status="passed", scope="in-process native backend dry-run",
                current_route_accepts_lateral_view_ids=False, registry_accepts_new_atlas_id=False,
                note="Existing request types are unchanged; test-only front/back aliases bind the draft body.", views=result)


def contour_checks(draft, baseline, registration):
    new = shape(draft["geometry"])
    old = shape(baseline["outlines"][draft["view"]])

    def edges(shell, y):
        x0, _, x1, _ = shell.intersection(LineString([(0, y), (1, y)])).bounds
        return x0, x1

    top, bottom = [registration["seams"][i]["local_right_curve"][-1][1] for i in (0, 3)]
    chest = [edges(new, top + (bottom-top)*i/64)[1] for i in range(65)]
    assert all(a < b for a, b in zip(chest, chest[1:]))
    assert all(x >= chest[0] + (chest[-1]-chest[0])*i/64 - 1e-12 for i, x in enumerate(chest))
    waist_change = edges(new, .68)[0] - edges(old, .68)[0]
    abdomen_change = edges(new, .76)[1] - edges(old, .76)[1]
    assert waist_change < 0 and abdomen_change < 0

    ring = draft["geometry"]["coordinates"][0][0][:-1]
    turns = []
    for point in (registration["seams"][-1]["local_right_curve"][0], registration["seams"][-1]["local_right_curve"][-1]):
        i = ring.index(point)
        before, after = ring[i-1], ring[(i+1) % len(ring)]
        def heading(a, b):
            return math.atan2((b[1]-a[1])*draft["logicalHeight"], (b[0]-a[0])*draft["logicalWidth"])
        turns.append(abs(math.degrees(math.remainder(heading(point, after)-heading(before, point), 2*math.pi))))
    assert max(turns) < 4
    return dict(upper_chest_outward=True, waist_back_x_change=waist_change, lower_abdomen_front_x_change=abdomen_change,
                l2_endpoint_turns_degrees=turns)


def presentation_checks(drafts, registration, backend):
    baseline = read(HERE / "baseline_v2/contours_and_anchors.json")
    assert sha(OUTPUT / "anchor_audit.json") == baseline["source_sha256"]["anchor_audit.json"]
    assert [[s["back_y"], s["front_y"]] for s in registration["seams"]] == baseline["anchors"]
    guides = read(OUTPUT / "visual_guides.json")
    assert guides["use"] == "display_only" and guides["atlasVersion"] == ATLAS_VERSION
    marks_right, marks_left = (guides["views"][view] for view in VIEWS)
    assert len(marks_right) == len(marks_left) == 6
    for right, left in zip(marks_right, marks_left):
        assert right["id"] == left["id"] and right["style"] == left["style"]
        assert left["points"] == [[round(1-x, 12), y] for x, y in right["points"]]
    body = read(OUTPUT / "lateral_torso-body.json")
    for view, draft in drafts.items():
        assert body["views"][view]["geometry"] == draft["geometry"]
        outline = shape(draft["geometry"])
        for mark in guides["views"][view]:
            if mark["style"] == "landmark":
                (x0, y0), (x1, y1) = mark["points"]
                assert y0 == y1 and (x1>x0) == (draft["side"] == "right")
                assert outline.boundary.distance(Point(x0, y0)) < 1e-11
        assert all("visual_guides" not in feature for feature in (draft, *draft["regions"], body["views"][view]))
        assert shape(draft["geometry"]).symmetric_difference(shape(baseline["outlines"][view])).area > 0
        for suffix in ("", "-context"):
            svg = ET.parse(OUTPUT / f"{view}{suffix}.svg")
            layer = svg.find(".//*[@id='visual_guides']")
            assert layer is not None and layer.attrib["pointer-events"] == "none"
            assert len(layer.findall("{*}polyline")) == len(guides["views"][view])
            assert len(layer.findall("{*}circle")) == 3 and not layer.findall("{*}polygon")
            shell = svg.find(".//*[@id='body_outline']")
            points = [tuple(map(float, p.split(","))) for p in shell.attrib["points"].split()]
            coords = draft["geometry"]["coordinates"][0][0]
            assert len(points) == len(coords)
            for (sx, sy), (x, y) in zip(points, coords):
                assert abs(sx - x*draft["logicalWidth"]) < 1e-8
                assert abs(sy - y*draft["logicalHeight"]) < 1e-8
    # Re-run the native loader, clipper and matcher with only their statistical inputs.
    with tempfile.TemporaryDirectory(prefix="qa-without-guides-", dir=OUTPUT) as tmp:
        folder = Path(tmp)
        for name in (*INPUTS, "manifest.json", "lateral_torso-body.json", "lateral_torso-resource.json"):
            shutil.copyfile(OUTPUT / name, folder / name)
        assert dry_run(drafts, folder) == backend
    return dict(v2_anchor_audit_sha256=baseline["source_sha256"]["anchor_audit.json"],
                identical_v2_seam_y_pairs=14, display_only_marks_per_view=len(marks_right),
                mirrored_guides=True, svg_shell_matches_body=True, backend_outputs_identical_without_guides=True,
                contour_refinements=contour_checks(drafts["right_lateral_torso"], baseline, registration))


def file_hashes(folder):
    return {path.name: sha(path) for path in sorted(folder.iterdir())
            if path.suffix in (".json", ".png", ".svg", ".txt") and path.is_file()}


def reproducibility():
    scripts = ("1_extract_anchors.py", "2_build_lateral_atlas.py", "3_qa_and_render.py")
    with tempfile.TemporaryDirectory(prefix="qa-rebuild-", dir=HERE) as temporary:
        independent = []
        for name in ("first", "second"):
            output = Path(temporary) / name
            env = {**os.environ, "LATERAL_ATLAS_OUTPUT": str(output), "PYTHONDONTWRITEBYTECODE": "1"}
            for script in scripts:
                result = subprocess.run([sys.executable, str(HERE / script)], cwd=ROOT, env=env,
                                        text=True, capture_output=True)
                if result.returncode:
                    raise RuntimeError(f"independent {name} run failed in {script}\n{result.stdout}{result.stderr}")
            independent.append(file_hashes(output))
        assert independent[0] == independent[1] == file_hashes(OUTPUT)
    return dict(status="passed", independent_runs=2, matching_sha256_file_count=len(independent[0]),
                evidence="reproducibility.sha256", scope="all JSON, SVG, PNG and text outputs before adding this proof")


def main():
    parser = argparse.ArgumentParser(description="Validate the lateral review atlas and generate its previews.")
    parser.add_argument("--verify-reproducibility", action="store_true",
                        help="rebuild twice in separate directories and compare all output SHA-256 hashes")
    check_reproducibility = parser.parse_args().verify_reproducibility
    audit = read(OUTPUT / "anchor_audit.json")
    for path, expected in audit["source_sha256"].items():
        assert sha(ROOT / path) == expected
    registration = read(OUTPUT / "registration.json")
    assert registration["source_anchor_audit_sha256"] == sha(OUTPUT / "anchor_audit.json")
    drafts = {view: read(OUTPUT / f"{view}.json") for view in VIEWS}
    slope = slope_and_bands(audit, registration)
    report = {view: topology(draft, registration) for view, draft in drafts.items()}
    right, left = drafts.values()
    for original, mirror in zip([right, *right["regions"]], [left, *left["regions"]]):
        original_polygon = shape(original["geometry"]).geoms[0]
        mirrored_polygon = shape(mirror["geometry"]).geoms[0]
        assert canonical_ring(original_polygon, mirrored=True) == canonical_ring(mirrored_polygon)
    mirrored_area_error = max(
        reflect(shape(a["geometry"]), xfact=-1, origin=(0.5, 0)).symmetric_difference(shape(b["geometry"])).area
        for a, b in zip([right, *right["regions"]], [left, *left["regions"]]))
    assert mirrored_area_error < 1e-12
    backend = dry_run(drafts)
    right_result, left_result = backend["views"].values()
    assert [row["label"] for row in right_result["candidates"]] == [row["label"] for row in left_result["candidates"]]
    assert all(math.isclose(a["lesion_ratio"], b["lesion_ratio"], abs_tol=1e-12)
               for a, b in zip(right_result["candidates"], left_result["candidates"]))
    isolation = presentation_checks(drafts, registration, backend)
    render(drafts, audit, registration)
    with Image.open(OUTPUT / "preview_v2_vs_v21_contour_diff.png") as image:
        image.verify()
    for name in ("preview_tri_view_alignment", "preview_clinical_review_right", "preview_clinical_review_left", *VIEWS):
        ET.parse(OUTPUT / f"{name}.svg")
        with Image.open(OUTPUT / f"{name}.png") as image:
            image.verify()
    qa_path = OUTPUT / "topology_qa_report.json"
    qa = dict(status="passed", presentation_checks=isolation, anatomy_model_checks=slope, views=report, mirror_exact_at_stored_precision=True,
              max_mirror_symmetric_difference_area=mirrored_area_error, backend_dry_run=backend,
              reproducibility=dict(status="not_run"))
    digest_path = OUTPUT / "reproducibility.sha256"
    digest_path.unlink(missing_ok=True)
    write(qa_path, qa)
    if check_reproducibility:
        qa["reproducibility"] = reproducibility()
        write(qa_path, qa)
        digest_path.write_text(
            "".join(f"{value}  {name}\n" for name, value in file_hashes(OUTPUT).items()), encoding="utf-8")
        print(f"PASSED: two independent builds match {qa['reproducibility']['matching_sha256_file_count']} SHA-256 values")
    for view, summary in report.items():
        print(f"{view}: {summary['regions']} valid partitions, overlap=0, uncovered=0")
        print("  backend ratios: " + ", ".join(f"{row['label']} {row['lesion_ratio']:.3%}"
                                              for row in backend["views"][view]["candidates"]))
    print("PASSED: 14 monotone seams, band widths, exact tiling, mirror, native loader, clipping and V4; previews validated")


if __name__ == "__main__":
    main()
