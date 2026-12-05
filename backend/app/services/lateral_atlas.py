"""Fixed lateral draft registry. Display guides are loaded only for metadata."""
import hashlib
import json
import sys

from app.schemas.evaluate import Identity
from app.services.atlas_service import ROOT
from app.services.local_atlas_service import load_local_dataset

ATLAS_DIR = ROOT / "data/atlas/lateral-v2.1-draft"
ATLAS_ID = "lateral-torso-goran-bridge-draft-v2"
ATLAS_VERSION = "lateral-torso-goran-bridge-draft.2.1"
BODY_FILE = ATLAS_DIR / "lateral_torso-body.json"
RESOURCE_FILE = ATLAS_DIR / "lateral_torso-resource.json"
RESOURCE_KEY = "tools/lateral_atlas_builder/outputs/lateral_torso-resource.json"
BASIS = dict(templateId="neutral-lateral-torso-v1", templateVersion="0.2.1",
             geometryId="lateral-torso-waist-skin-v2.1", regionSetId="lateral-torso-seams-v2.1")
VIEWS = {"right_lateral_torso": "right", "left_lateral_torso": "left"}
INPUTS = [*(view + ".json" for view in VIEWS), "sources.json", "registration.json"]
SCHEMATIC = True


def content_hash(blobs):
    digest = hashlib.sha256()
    for name in INPUTS:
        digest.update(name.encode() + b"\0" + blobs[name] + b"\0")
    return digest.hexdigest()


def load(identity):
    return load_local_dataset(identity, sys.modules[__name__])


def metadata():
    manifest = json.loads((ATLAS_DIR / "manifest.json").read_bytes())
    identity = Identity(template_id=BASIS["templateId"], template_version=BASIS["templateVersion"],
                        geometry_id=BASIS["geometryId"], region_set_id=BASIS["regionSetId"],
                        atlas_id=ATLAS_ID, atlas_version=ATLAS_VERSION, coordinate_system="normalized_2d_top_left",
                        atlas_content_sha256=manifest["contentSHA256"],
                        body_content_sha256=hashlib.sha256(BODY_FILE.read_bytes()).hexdigest())
    load(identity)
    registration = json.loads((ATLAS_DIR / "registration.json").read_bytes())
    return {"identity": identity, "views": list(VIEWS), "manifest": manifest,
            "visual_guides": json.loads((ATLAS_DIR / "visual_guides.json").read_bytes()),
            **{key: registration[key] for key in ("body_y_mapping", "surface_scale", "cross_view_alignment")}}
