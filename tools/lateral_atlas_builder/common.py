import hashlib
import json
import os
from pathlib import Path

from shapely.geometry import MultiPolygon, mapping
from shapely.geometry.polygon import orient


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUTPUT = Path(os.environ.get("LATERAL_ATLAS_OUTPUT", HERE / "outputs")).resolve()
if not OUTPUT.is_relative_to(HERE) or OUTPUT == HERE:
    raise ValueError("atlas outputs must stay in a subdirectory of the builder")
SOURCE = ROOT / "data/atlas/goran-2022-preview-v3"
BODY = ROOT / "data/body/commons-template4-hands-v2.json"
LABELS = tuple(f"T{n}" for n in range(2, 13)) + ("L1", "L2")
VIEWS = {"right_lateral_torso": "right", "left_lateral_torso": "left"}
BASIS = dict(templateId="neutral-lateral-torso-v1", templateVersion="0.2.1",
             geometryId="lateral-torso-waist-skin-v2.1", regionSetId="lateral-torso-seams-v2.1")
ATLAS_ID = "lateral-torso-goran-bridge-draft-v2"
ATLAS_VERSION = "lateral-torso-goran-bridge-draft.2.1"
META = dict(atlasType="SCHEMATIC", reviewStatus="NOT_MEDICALLY_VALIDATED",
            intendedUse="INTERACTIVE_SIMULATION", sourceType="ARTIFICIALLY_CONSTRUCTED",
            medicalReviewStatus="pending", mappingEnabled=False)
INPUTS = [*(view + ".json" for view in VIEWS), "sources.json", "registration.json"]
RESOURCE_KEY = "tools/lateral_atlas_builder/outputs/lateral_torso-resource.json"


def read(path):
    return json.loads(path.read_bytes())


def write(path, document):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def content_hash(blobs):
    digest = hashlib.sha256()
    for name in INPUTS:
        digest.update(name.encode() + b"\0" + blobs[name] + b"\0")
    return digest.hexdigest()


def multi(polygon):
    return mapping(MultiPolygon([orient(polygon, sign=1.0)]))


def parts(geometry, kind):
    if geometry.is_empty:
        return []
    if geometry.geom_type == kind:
        return [geometry]
    return [piece for child in getattr(geometry, "geoms", ()) for piece in parts(child, kind)]
