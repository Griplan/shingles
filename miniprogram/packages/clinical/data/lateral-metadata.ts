import {LATERAL_IDENTITY} from "../../../data/lateral-body.generated";
import {LATERAL_METADATA_FALLBACK} from "../../../data/lateral-fallback";
import {fetchLateralMetadata} from "../../../services/api";
import {identityEqual} from "../../../utils/matching-guards";
import type {MatchingIdentity} from "../../../types/evaluate";
import type {LateralMetadata,VisualGuide} from "../../../types/visual-guides";

export {LATERAL_METADATA_FALLBACK};

function record(value:unknown):Record<string,unknown> {
  return value && typeof value==="object" ? value as Record<string,unknown> : {};
}
function finite(value:unknown):value is number {
  return typeof value==="number" && Number.isFinite(value);
}
function lines(value:unknown):VisualGuide[] {
  if(!Array.isArray(value))return [];
  return value.flatMap((item:unknown)=>{
    const {id,style,points}=record(item);
    if(typeof id!=="string" || (style!=="extension"&&style!=="landmark") || !Array.isArray(points) || points.length<2)return [];
    const path: [number,number][]=[];
    for(const point of points){
      if(!Array.isArray(point)||point.length!==2||!finite(point[0])||!finite(point[1]))return [];
      path.push([point[0],point[1]]);
    }
    return [{id,style,points:path}];
  });
}
export function parseLateralMetadata(raw:unknown):LateralMetadata {
  const {identity,manifest,body_y_mapping,surface_scale,cross_view_alignment,visual_guides}=record(raw);
  if(!identityEqual(identity as MatchingIdentity,LATERAL_IDENTITY))throw new Error("侧面图谱与本地资源版本不一致");
  const {scale,offset}=record(body_y_mapping);
  const {front,back}=record(cross_view_alignment);
  const f=record(front),b=record(back);
  if(!finite(scale)||scale<=0||!finite(offset)||!finite(surface_scale)||surface_scale<=0||
    f.mode!=="body_y_mapping"||b.mode!=="dermatome_id"||typeof f.description!=="string"||typeof b.description!=="string")
    throw new Error("侧面对齐信息无效");
  const guide=record(visual_guides);
  const views=guide.use==="display_only" && guide.atlasVersion===LATERAL_IDENTITY.atlas_version &&
    guide.coordinateSystem===LATERAL_IDENTITY.coordinate_system ? record(guide.views) : {};
  return {pendingReview:record(manifest).medicalReviewStatus==="pending",
    body_y_mapping:{scale,offset},surface_scale,
    cross_view_alignment:{front:{mode:f.mode,description:f.description},back:{mode:b.mode,description:b.description}},
    guides:{left_lateral_torso:lines(views.left_lateral_torso),right_lateral_torso:lines(views.right_lateral_torso)}};
}

let cached:Promise<LateralMetadata>|null=null;
export function resetLateralMetadataCache():void {cached=null;}
export function lateralMetadata(fetcher:()=>Promise<unknown>=fetchLateralMetadata):Promise<LateralMetadata> {
  if(fetcher!==fetchLateralMetadata){
    return fetcher().then(parseLateralMetadata).catch(error=>{
      console.warn("[lateral-metadata] fallback to bundled guides:", error instanceof Error ? error.message : String(error));
      return LATERAL_METADATA_FALLBACK;
    });
  }
  cached ??= fetchLateralMetadata().then(parseLateralMetadata).catch(error=>{
    cached=null;
    console.warn("[lateral-metadata] fallback to bundled guides:", error instanceof Error ? error.message : String(error));
    return LATERAL_METADATA_FALLBACK;
  });
  return cached;
}
