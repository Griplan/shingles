import json
import shutil

from fastapi.testclient import TestClient
import pytest
from shapely.geometry import box
from shapely.affinity import scale

from app.main import app
from app.services import lateral_atlas


def test_lateral_http_symmetry_and_display_isolation(tmp_path, monkeypatch):
    assets = tmp_path / "lateral"
    shutil.copytree(lateral_atlas.ATLAS_DIR, assets)
    monkeypatch.setattr(lateral_atlas, "ATLAS_DIR", assets)
    monkeypatch.setattr(lateral_atlas, "BODY_FILE", assets / "lateral_torso-body.json")
    monkeypatch.setattr(lateral_atlas, "RESOURCE_FILE", assets / "lateral_torso-resource.json")
    monkeypatch.setenv("DERMATOME_ENV", "test")
    monkeypatch.setenv("ENABLE_REFERENCE_MATCHING", "1")
    with TestClient(app) as client:
        meta = client.get("/api/v1/atlas/lateral-v2.1").json()
        identity = meta["identity"]
        assert set(meta["visual_guides"]["views"]) == set(lateral_atlas.VIEWS)
        assert meta["cross_view_alignment"]["front"]["mode"] == "body_y_mapping"
        assert meta["cross_view_alignment"]["back"]["mode"] == "dermatome_id"

        def measure(view):
            polygon = box(.4, .46, .62, .81)
            if view.startswith("left"):
                polygon = scale(polygon, xfact=-1, origin=(.5, 0))
            geometry = dict(type="MultiPolygon", coordinateSpace="body_template_normalized_v1",
                            coordinates=[[[dict(x=x, y=y) for x, y in polygon.exterior.coords]]])
            binding = {k: identity[k] for k in ("geometry_id", "region_set_id", "template_version", "template_id")}
            clip = client.post("/api/v1/evaluate/body-intersection", json=dict(**binding, view=view, geometry=geometry))
            assert clip.json()["status"] == "inside"
            request = dict(request_id="mirror", annotation_revision=1, identity=identity,
                           lesions=[dict(id="sample", view=view, geometry=clip.json()["geometry"])])
            response = client.post("/api/v1/evaluate", json=request)
            assert response.status_code == 200, response.text
            coverage = response.json()["views"][0]
            assert coverage["coverage_status"] == "full"
            assert coverage["covered_ratio"] == pytest.approx(1)
            assert coverage["common_canvas_area"] == pytest.approx(coverage["annotation_area"] * meta["surface_scale"])
            return clip.json(), coverage

        baseline = [measure(view) for view in lateral_atlas.VIEWS]
        ratios = [{c["label"]: c["lesion_coverage_ratio"] for c in coverage["candidates"]}
                  for _, coverage in baseline]
        assert len(ratios[0]) == 7 and ratios[0] == pytest.approx(ratios[1], abs=1e-10)
        guides = assets / "visual_guides.json"
        guides.write_text(json.dumps({"views": {}}))
        assert [measure(view) for view in lateral_atlas.VIEWS] == baseline
        guides.unlink()
        assert [measure(view) for view in lateral_atlas.VIEWS] == baseline
