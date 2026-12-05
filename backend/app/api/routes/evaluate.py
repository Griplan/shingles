"""V4 guarded reference matching; original atlas review state remains unchanged."""
from fastapi import APIRouter
from app.schemas.common import ErrorResponse
from app.schemas.evaluate import (
    BodyIntersectionRequest,
    BodyIntersectionResponse,
    EvaluateRequest,
    EvaluateResponse,
)
from app.services.body_intersection import clip_to_body
from app.services.atlas_service import load_dataset
from app.services.dermatome_matcher import evaluate

router=APIRouter(tags=['evaluate'])

@router.post('/evaluate',response_model=EvaluateResponse,response_model_exclude_none=True,responses={code:{'model':ErrorResponse} for code in (403,404,409,413,422,500,503)},summary='人工确认的人体标注与参考图谱几何匹配（仅显式启用的开发测试服务）')
def evaluate_annotations(payload: EvaluateRequest):
    from app.services import lateral_atlas
    from app.utils.geometry import EvaluationError
    if payload.identity.atlas_id != lateral_atlas.ATLAS_ID and any(
            lesion.view in lateral_atlas.VIEWS for lesion in payload.lesions):
        raise EvaluationError('VIEW_UNSUPPORTED', '当前图谱不支持侧面视图', 422)
    dataset=load_dataset(payload.identity)
    result=evaluate(payload,dataset)
    if dataset.manifest.get('atlasStatus')=='PROVISIONAL':
        result.source=result.source.model_copy(update={'atlas_status':'PROVISIONAL','uncertainty_level':'HIGH'})
        result.warnings.insert(0,dataset.manifest['coverageNote'])
    if dataset.manifest.get('atlasType')=='SCHEMATIC':
        result.source=result.source.model_copy(update={'atlas_type':'SCHEMATIC','review_status':'NOT_MEDICALLY_VALIDATED','intended_use':'INTERACTIVE_SIMULATION','source_type':'ARTIFICIALLY_CONSTRUCTED','disclaimer':dataset.manifest['coverageNote']})
        result.warnings.insert(0,dataset.manifest['coverageNote'])
    if payload.identity.atlas_id == lateral_atlas.ATLAS_ID:
        for coverage in [*result.lesions, *result.views]:
            coverage.common_canvas_area = coverage.annotation_area * dataset.manifest["surface_scale"]
    return result


@router.post(
    '/evaluate/body-intersection',
    response_model=BodyIntersectionResponse,
    responses={code:{'model':ErrorResponse} for code in (403,409,413,422,500,503)},
    summary='将标注轮廓与完整人体皮肤求一次精确交集',
)
def intersect_with_body(payload: BodyIntersectionRequest):
    return clip_to_body(payload)
