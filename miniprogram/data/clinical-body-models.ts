import {BodyModelConfig, ClinicalView, PathCommand, isLateralView} from "../types/dermatome";
import {getBodyModel as getWholeBodyModel,validateBodyModel} from "./body-models";
import {LATERAL_IDENTITY,LATERAL_OUTLINES,LATERAL_SIZE} from "./lateral-body.generated";
import {decodeBase64} from "../utils/base64";

const lateralModels = new Map<ClinicalView, BodyModelConfig>();
export function getBodyModel(view: ClinicalView): BodyModelConfig {
  if (!isLateralView(view)) return getWholeBodyModel(view);
  const cached = lateralModels.get(view);
  if (cached) return cached;
  const {width: logicalWidth, height: logicalHeight} = LATERAL_SIZE;
  const bytes = decodeBase64(LATERAL_OUTLINES[view]);
  const points = new DataView(bytes.buffer);
  const hitOutline = Array.from({length: bytes.length / 16}, (_, index) => ({
    x: points.getFloat64(index * 16) * logicalWidth,
    y: points.getFloat64(index * 16 + 8) * logicalHeight,
  }));
  const outline: PathCommand[] = hitOutline.map(({x,y}, i) => [i ? "L" : "M", x, y]);
  outline.push(["Z"]);
  const {template_id:id, template_version:version, geometry_id:geometryId, region_set_id:regionSetId} = LATERAL_IDENTITY;
  const imagePath = `/assets/body/${view}.png`;
  const config: BodyModelConfig = {
    id, version, view, geometryId, logicalWidth, logicalHeight, regionSetId,
    regionGeometryId:geometryId, regions:[], hitOutline,
    visual:{id, view, geometryId, logicalWidth, logicalHeight, sourcePath:imagePath, imagePath,
      outline, details:[], shadows:[], palette:{edge:"#987e74",skin:"#eedfce",light:"#f5e9df",shade:"#ccad9a"}},
  };
  validateBodyModel(config);
  lateralModels.set(view, config);
  return config;
}
