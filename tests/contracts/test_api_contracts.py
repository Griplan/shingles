"""In-process HTTP contracts using public atlas geometry and in-memory test images."""

from hashlib import sha256
from io import BytesIO
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from shapely.geometry import box

from app.main import app
from app.schemas.evaluate import Identity
from app.services import atlas_service


@pytest.fixture
def client(tmp_path, monkeypatch):
    for key, value in {
        "DERMATOME_ENV": "test",
        "ENABLE_REFERENCE_MATCHING": "1",
        "ENABLE_AI_SEGMENTATION": "1",
        "AI_TEMP_ROOT": str(tmp_path),
    }.items():
        monkeypatch.setenv(key, value)
    with TestClient(app) as http:
        def must_not_load():
            pytest.fail("Invalid requests must be rejected before model loading")
        app.state.ai_sessions.model_factory = must_not_load
        yield http


@pytest.fixture(scope="module")
def identity():
    manifest = json.loads((atlas_service.ATLAS_DIR / "manifest.json").read_bytes())
    body_bytes = atlas_service.BODY_FILE.read_bytes()
    body = json.loads(body_bytes)
    return {
        "template_id": manifest["templateId"],
        "template_version": manifest["templateVersion"],
        "geometry_id": manifest["geometryId"],
        "region_set_id": body["views"]["front"]["regionSetId"],
        "atlas_id": atlas_service.ATLAS_ID,
        "atlas_version": manifest["atlasVersion"],
        "atlas_content_sha256": manifest["contentSHA256"],
        "body_content_sha256": sha256(body_bytes).hexdigest(),
        "coordinate_system": "normalized_2d_top_left",
    }


def multi(polygon):
    return {"type": "MultiPolygon", "coordinateSpace": "body_template_normalized_v1",
            "coordinates": [[[{"x": x, "y": y} for x, y in polygon.exterior.coords]]]}


def evaluate_body(identity, view, geometry):
    return {"identity": identity, "request_id": "contract", "annotation_revision": 0,
            "lesions": [{"id": "synthetic", "view": view, "geometry": geometry}]}


def assert_error(response, status, code):
    assert response.status_code == status
    data = response.json()
    assert set(data) == {"error"}
    assert set(data["error"]) == {"code", "message"}
    assert data["error"]["code"] == code
    assert data["error"]["message"]


@pytest.mark.parametrize("view", ["right_lateral_torso", "FRONT", "palm-left"])
def test_view_validation_runs_before_atlas_loading(client, identity, view):
    request = evaluate_body(identity, view, multi(box(.45, .25, .46, .26)))
    status, code = (410, "VIEW_RETIRED") if view.startswith("palm") else (422, "VIEW_UNSUPPORTED")
    assert_error(client.post("/api/v1/evaluate", json=request), status, code)


@pytest.mark.parametrize("view", ["right_lateral_torso", "sole-left", "perineum-overview"])
def test_body_intersection_has_its_own_view_allowlist(client, identity, view):
    keys = ("template_id", "template_version", "geometry_id", "region_set_id")
    payload = {key: identity[key] for key in keys}
    payload.update(view=view, geometry=multi(box(.45, .25, .46, .26)))
    assert_error(client.post("/api/v1/evaluate/body-intersection", json=payload), 422, "VIEW_UNSUPPORTED")


@pytest.mark.parametrize("case,code", [
    ("empty_outer", "INVALID_INPUT"),
    ("empty_ring", "INVALID_INPUT"),
    ("outside_unit_square", "INVALID_INPUT"),
    ("outside_body", "INVALID_ANNOTATION"),
    ("open_ring", "INVALID_ANNOTATION"),
])
def test_explicit_geometry_rejects_ambiguous_rings(client, identity, case, code):
    geometry = multi(box(.45, .25, .46, .26))
    if case == "empty_outer":
        geometry["coordinates"] = []
    elif case == "empty_ring":
        geometry["coordinates"] = [[[]]]
    elif case == "outside_unit_square":
        geometry = multi(box(-.01, .2, .1, .25))
    elif case == "outside_body":
        geometry = multi(box(.001, .001, .02, .02))
    else:
        geometry["coordinates"][0][0][-1] = {"x": .445, "y": .246}
    assert_error(client.post("/api/v1/evaluate", json=evaluate_body(identity, "front", geometry)), 422, code)


@pytest.mark.parametrize("view", ["front", "back"])
def test_real_atlas_identity_and_normalized_mass_balance(client, identity, view):
    dataset = atlas_service.load_dataset(Identity(**identity))
    region = next(row for row in dataset.regions if row["view"] == view and row["shape"].area > .001)
    point = region["shape"].intersection(dataset.bodies[view]).representative_point()
    polygon = box(point.x-.00001, point.y-.00001, point.x+.00001, point.y+.00001)
    response = client.post("/api/v1/evaluate", json=evaluate_body(identity, view, multi(polygon)))
    assert response.status_code == 200
    result = response.json()
    assert result["identity"] == identity
    assert result["area_unit"] == "normalized_template_area"
    assert result["source"]["medical_review_status"] == "pending"
    for row in (*result["lesions"], *result["views"]):
        assert row["view"] == view
        assert row["annotation_area"] == pytest.approx(polygon.area, abs=1e-16)
        assert row["covered_area"] + row["uncovered_area"] == pytest.approx(polygon.area, abs=1e-16)
        assert row["covered_ratio"] + row["uncovered_ratio"] == pytest.approx(1)
        assert any(region["id"] in item["region_ids"] for item in row["candidates"])
        for item in row["candidates"]:
            assert item["lesion_coverage_ratio"] == pytest.approx(item["intersection_area"] / polygon.area)


def photo_session(client):
    response = client.post("/api/v1/ai/sessions")
    assert response.status_code == 200
    session = response.json()
    return f"/api/v1/ai/sessions/{session['session_id']}", {"x-ai-session-key": session["session_token"]}


@pytest.mark.parametrize("blob", [b"", b"synthetic-not-an-image", b"\xff\xd8\xff"])
def test_rejected_photo_never_creates_asset_and_can_retry(client, blob):
    path, headers = photo_session(client)
    response = client.post(path+"/photo", headers=headers, files={"file": ("fake.jpg", blob, "image/jpeg")})
    assert_error(response, 422, "INVALID_IMAGE")
    folder = app.state.ai_sessions.root / path.rsplit("/", 1)[-1]
    assert not (folder / "upload.bin").exists()
    assert not (folder / "photo.png").exists()
    assert upload_synthetic(client, path, headers)["image"]["width"] == 16


def upload_synthetic(client, path, headers):
    buffer = BytesIO()
    Image.new("RGB", (16, 12), "#ffffff").save(buffer, "PNG")
    response = client.post(path+"/photo", headers=headers, files={"file": ("synthetic.png", buffer.getvalue(), "image/png")})
    assert response.status_code == 200
    return response.json()


@pytest.mark.parametrize("patch", [
    {"xMin": -.01}, {"xMax": 1.01}, {"xMin": .8}, {"yMin": .9}, {"yMax": .2},
])
def test_invalid_segment_box_is_rejected_without_inference(client, patch):
    path, headers = photo_session(client)
    photo = upload_synthetic(client, path, headers)
    payload = {"photo_id": photo["photo_id"], "request_id": "contract", "prompt_revision": 0,
               "prompts": {"coordinate_space": "photo_oriented_normalized_v1",
                           "box": {"xMin": .2, "yMin": .2, "xMax": .7, "yMax": .8, **patch}}}
    assert_error(client.post(path+"/segment", headers=headers, json=payload), 422, "INVALID_INPUT")


@pytest.mark.parametrize("missing", ["photo_id", "request_id", "prompt_revision", "prompts"])
def test_missing_segment_field_has_stable_error(client, missing):
    path, headers = photo_session(client)
    photo = upload_synthetic(client, path, headers)
    payload = {"photo_id": photo["photo_id"], "request_id": "contract", "prompt_revision": 0,
               "prompts": {"coordinate_space": "photo_oriented_normalized_v1",
                           "box": {"xMin": .2, "yMin": .2, "xMax": .7, "yMax": .8}}}
    del payload[missing]
    assert_error(client.post(path+"/segment", headers=headers, json=payload), 422, "INVALID_INPUT")
