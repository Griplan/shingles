import {lateralMetadata,LATERAL_METADATA_FALLBACK} from "../../data/lateral-metadata";
import type {LateralMetadata,VisualGuide} from "../../../../types/visual-guides";
import {placementSession} from "../../state/placement-session";
import {annotationSession,sessionToken} from "../../../../state/annotation-session";
import {matchingSession} from "../../state/matching-session";
import {intersectLesionWithBody} from "../../../../services/api";
import {AnnotationLayer} from "../../../../types/annotation";
import {BODY_VIEWS,bodyViewLabel,isLateralView,LateralView,resolveBodyView,ClinicalView,NormalizedPoint,NormalizedRect,ViewportTransform} from "../../../../types/dermatome";
import {PlacementTransform} from "../../../../types/placement";
import {getBodyModel} from "../../../../data/clinical-body-models";
import {placementBounds} from "../../../../utils/placement-geometry";
import {fitBodyViewport,focusViewport} from "../../../../utils/coordinate";
import {canPlaceAI} from "../../../../config/ai";
import {canMatchReference} from "../../../../config/development";
import {canUseDeveloperTools} from "../../../../config/environment";
import {retainPlacementView} from "../../state/placement-navigation";
import {clearCrossViewGuide,referenceBandsFor,shiftHeightBands,HeightReferenceBand} from "../../../../utils/cross-view-reference";

type SliderKind="scale"|"angle";
type OverlayState="ready"|"waiting"|"error";
interface SupplementOption {view:ClinicalView;label:string;placed:boolean;buttonText:string}
interface Life {id:string;owner:number;active:boolean;sequence:number;timer:ReturnType<typeof setInterval>|null;labels:ReturnType<typeof setTimeout>|null;
  meta?:LateralMetadata; heightOffset:number;
  overlayWatchdog:ReturnType<typeof setTimeout>|null;overlayAttempts:number;drag:PlacementTransform|null;slider:SliderKind|null;cancelledSlider:SliderKind|null}
const OVERLAY_WATCHDOG_MS=8000,OVERLAY_WAITING_MESSAGE="正在准备标注轮廓…";
const OVERLAY_RETRY_MESSAGE="标注轮廓正在自动恢复显示…";
function trace(event:string,detail:Record<string,unknown>={}):void {
  if(canUseDeveloperTools())console.info(`[placement] ${event}`,detail);
}
function imageStyle(model:ReturnType<typeof getBodyModel>,viewport:ViewportTransform):string {
  return `left:${viewport.offsetX}px;top:${viewport.offsetY}px;width:${model.logicalWidth*viewport.scale}px;height:${model.logicalHeight*viewport.scale}px;`;
}
function fallbackStageSize():{width:number;height:number}|null {
  try {
    const api=wx as unknown as {
      getWindowInfo?:()=>{windowWidth?:number;windowHeight?:number};
      getSystemInfoSync?:()=>{windowWidth?:number;windowHeight?:number};
    };
    const info=api.getWindowInfo?.()??api.getSystemInfoSync?.();
    const windowWidth=Number(info?.windowWidth),windowHeight=Number(info?.windowHeight);
    if(![windowWidth,windowHeight].every(value=>Number.isFinite(value)&&value>0))return null;
    // Mirrors placement.wxss. Wide screens use the P9 5:3 split; ordinary
    // phones keep the 50vh stage bounded to 220–620 CSS pixels.
    const wide=windowWidth>=680&&windowHeight>=520;
    const pageWidth=Math.min(1120,windowWidth),contentWidth=wide?pageWidth-32:windowWidth-56*(windowWidth/750);
    const width=wide?(contentWidth-16)*0.52:contentWidth;
    const height=wide?Math.min(740,windowHeight-128):Math.min(620,Math.max(220,windowHeight*0.58));
    return width>32&&height>32?{width,height}:null;
  } catch {
    return null;
  }
}
function unrefTimer(timer:ReturnType<typeof setTimeout>):void {
  (timer as unknown as {unref?:()=>void}).unref?.();
}
const lives=new WeakMap<object,Life>();
Page({
 data:{showHeightGuide:true,heightAdjustable:false,heightOffset:0,
  lateralSide:"left_lateral_torso" as LateralView,isLateral:false,sidePending:true,showVisualGuides:true,visualGuides:[] as readonly VisualGuide[],draftId:"",context:"",view:"front" as ClinicalView,zoomRegion:"",regionId:null as string|null,focusBounds:null as NormalizedRect|null,layoutRevision:0,interactionKey:"",
  viewport:null as ViewportTransform|null,preparedReady:false,transform:null as PlacementTransform|null,
  layer:null as AnnotationLayer|null,referenceBands:[] as readonly HeightReferenceBand[],scalePercent:100,angle:0,confirmed:false,editingSaved:false,calculating:false,dragging:false,valid:false,needsClip:false,error:"",message:"",dialog:false,opening:false,overlayReady:false,
  savedViewCount:0,plannedViewCount:1,placedSummaryText:"",supplementOptions:[] as SupplementOption[],
  initialReady:false,overlayWaiting:false,overlayFault:false,bodyFallbackVisible:false,bodyImagePath:"",bodyImageStyle:"",revision:0},
 onLoad(query:Record<string,string>){
  if(!canPlaceAI()){this.setData({error:"当前版本暂未开放图片轮廓放置，请返回手动标注"});return;}
  const owner=placementSession.acquire(query.draftId||"");
  const life:Life={id:query.draftId||"",owner:owner||0,active:true,sequence:0,timer:null,labels:null,heightOffset:0,overlayWatchdog:null,overlayAttempts:0,
    drag:null,slider:null,cancelledSlider:null};lives.set(this,life);
  if(owner===null){this.setData({error:"本次放置已失效，请返回照片页重新确认"});return;}
  trace("load",{draftId:life.id,owner});
  this.setData({draftId:life.id,interactionKey:`${life.id}:${owner}`});this.syncDraft(true);
  life.timer=setInterval(()=>{if(life.active)this.checkCurrent();},5000);
 },
 onShow(){const life=lives.get(this);if(!life)return;life.active=true;life.sequence++;life.drag=null;trace("show",{layoutRevision:this.data.layoutRevision});
  this.setData({dragging:false,opening:false,calculating:false,layoutRevision:this.data.layoutRevision+1},()=>this.ensureViewport());
  this.finishAdjustment();this.checkCurrent();this.refreshHeightGuide();this.guardExit();},
 onHide(){const life=lives.get(this);if(life){trace("hide",{overlayReady:this.data.overlayReady,initialReady:this.data.initialReady});this.finishAdjustment();life.active=false;life.sequence++;life.drag=null;}if(this.data.calculating)matchingSession.cancelPending();},
 onUnload(){const life=lives.get(this);if(life){this.finishAdjustment();this.cancelLabels();life.active=false;if(life.timer)clearInterval(life.timer);this.clearOverlayWatchdog();placementSession.release(life.id,life.owner);}if(this.data.calculating)matchingSession.cancelPending();lives.delete(this);},
 onResize(){
  this.cancelLabels();const life=lives.get(this);if(!life?.active)return;
  const previous=placementSession.read(life.id,life.owner);
  const interrupted=!!life.drag||(previous.ok&&previous.draft.validation.code==="ADJUSTING");
  life.drag=null;
  if(life.slider)life.cancelledSlider=life.slider;
  life.slider=null;
  this.setData({viewport:null,overlayReady:false,dragging:false,bodyFallbackVisible:false,layoutRevision:this.data.layoutRevision+1},()=>this.ensureViewport());
  if(interrupted){placementSession.cancelAdjustment(life.id,life.owner);this.syncDraft();}
 },
 onPageScroll(){this.selectComponent("#placement-preview")?.invalidateLayout();this.finishAdjustment();},
 guardExit(){try{if(this.data.confirmed)wx.disableAlertBeforeUnload();else wx.enableAlertBeforeUnload({message:"位置尚未确认，离开后可从照片页继续本次调整；关闭小程序会丢失草稿。"});}catch{/* 自定义返回仍提供明确选择。 */}},
 checkCurrent(){const life=lives.get(this);if(!life)return false;const r=placementSession.read(life.id,life.owner);
  if(!r.ok){this.setData({error:r.message,valid:false,dragging:false});return false;}return true;},
 syncDraft(initial=false){
  const life=lives.get(this);if(!life)return;const r=placementSession.read(life.id,life.owner);
  if(!r.ok){this.setData({error:r.message,valid:false});return;}
  const d=r.draft,region=d.regionId?getBodyModel(d.view).regions.find(x=>x.id===d.regionId):null,s=annotationSession.read(d.token.sessionId);
  const model=getBodyModel(d.view);
  // Keep the formal annotation unchanged until confirmation, but show the edited shape only once.
  const completed=s.ok?s.session.views[d.view].completed.filter(p=>d.phase!=="adjusting"||p.id!==d.editTarget?.id):[];
  const layer:AnnotationLayer|null=s.ok?{...sessionToken(s.session),view:d.view,completed,
   draft:null,selectedId:s.session.views[d.view].selectedId}:null;
  const changedView=this.data.view!==d.view;
  if(changedView)life.heightOffset=0;
  const savedViews=s.ok?BODY_VIEWS.filter(v=>s.session.views[v].completed.length>0):[];
  const plannedViewCount=savedViews.includes(d.view)?savedViews.length:savedViews.length+1;
  const placedSummaryText=savedViews.length?`已放置：${savedViews.map(bodyViewLabel).join(" · ")}`:"";
  const supplementOrder:ClinicalView[]=isLateralView(d.view)
   ? (["front","back",d.view==="left_lateral_torso"?"right_lateral_torso":"left_lateral_torso"] as ClinicalView[])
   : (["left_lateral_torso","right_lateral_torso",d.view==="front"?"back":"front"] as ClinicalView[]);
  const supplementOptions:SupplementOption[]=d.editTarget?[]:supplementOrder.map(v=>{
   const label=bodyViewLabel(v),placed=savedViews.includes(v);
   return {view:v,label,placed,buttonText:placed?`${label} · 已放`:label};
  });
  const common={view:d.view,isLateral:isLateralView(d.view),...(isLateralView(d.view)?{lateralSide:d.view}:{}),regionId:d.regionId,context:`${bodyViewLabel(d.view)} · ${region?`${region.name}（初始提示）`:"自由放置"}`,
   transform:d.transform,scalePercent:Math.round(d.transform.scale*100),angle:d.transform.rotationDegrees,
   confirmed:d.phase==="confirmed",valid:d.validation.ok,needsClip:d.validation.code==="OUTSIDE_BODY",
   error:"",message:d.clip?`已使用有效人体交集，越界部分 ${(d.clip.outsideAreaRatio*100).toFixed(1)}%`:(d.validation.message||""),
   revision:d.revision,layer,overlayReady:this.data.revision===d.revision?this.data.overlayReady:false,
   savedViewCount:savedViews.length,plannedViewCount,placedSummaryText,supplementOptions,
   bodyImagePath:model.visual.imagePath||""};
  if(initial)this.setData({...common,editingSaved:!!d.editTarget,preparedReady:!!d.prepared,zoomRegion:"",focusBounds:null},
    ()=>this.ensureViewport());
  else this.setData(common,()=>this.ensureViewport(false));
  this.refreshHeightGuide();
  if(changedView||initial)void this.loadVisualGuides(d.view);
  if(d.phase==="confirmed")this.guardExit();
 },
  async loadVisualGuides(view:ClinicalView){
   const life=lives.get(this),session=annotationSession.snapshot();
   const lateral=isLateralView(view);
   this.setData({visualGuides:lateral?(life?.meta||LATERAL_METADATA_FALLBACK).guides[view]:[],
    ...(lateral?{sidePending:(life?.meta||LATERAL_METADATA_FALLBACK).pendingReview}:{})});
   if(!life||(!lateral&&(!session||!BODY_VIEWS.some(side=>isLateralView(side)&&session.views[side].completed.length))))return;
   try{
    const meta=await lateralMetadata();
    if(lives.get(this)!==life||this.data.view!==view)return;
    life.meta=meta;
    if(lateral)this.setData({visualGuides:meta.guides[view],sidePending:meta.pendingReview});
    this.refreshHeightGuide();
   }catch{
    if(lives.get(this)!==life||this.data.view!==view)return;
    life.meta=LATERAL_METADATA_FALLBACK;
    if(lateral)this.setData({visualGuides:LATERAL_METADATA_FALLBACK.guides[view],sidePending:LATERAL_METADATA_FALLBACK.pendingReview});
    this.refreshHeightGuide();
   }
  },
  refreshHeightGuide(){
   const life=lives.get(this),session=annotationSession.snapshot();
   if(!life||!session)return;
   const view=this.data.view;
   const mapping=(life.meta||LATERAL_METADATA_FALLBACK).body_y_mapping;
   const bands=referenceBandsFor(session,view,mapping);
   const adjustable=bands.length>0;
   const offset=adjustable?life.heightOffset:0;
   const referenceBands=offset?shiftHeightBands(bands,offset,view):bands;
   if(JSON.stringify(this.data.referenceBands)!==JSON.stringify(referenceBands)||
     this.data.heightAdjustable!==adjustable||this.data.heightOffset!==offset)
    this.setData({referenceBands,heightAdjustable:adjustable,heightOffset:offset});
  },
  toggleHeightGuide(){this.setData({showHeightGuide:!this.data.showHeightGuide});},
  nudgeHeightGuide(event:WechatMiniprogram.TouchEvent){
   const life=lives.get(this),direction=event.currentTarget.dataset.direction;
   if(!life?.active||!this.data.heightAdjustable||this.data.dragging||this.data.calculating)return;
   if(direction==="reset")life.heightOffset=0;
   else if(direction==="up"||direction==="down")
    life.heightOffset=Math.max(-.25,Math.min(.25,life.heightOffset+(direction==="up"?-.015:.015)));
   this.refreshHeightGuide();
  },
  toggleVisualGuides(){this.setData({showVisualGuides:!this.data.showVisualGuides});},
  publishViewport(model:ReturnType<typeof getBodyModel>,viewport:ViewportTransform,force=false){
   const life=lives.get(this);if(!life?.active)return;
   const style=imageStyle(model,viewport),same=JSON.stringify(viewport)===JSON.stringify(this.data.viewport);
   if(!force&&same&&this.data.bodyImagePath===model.visual.imagePath&&this.data.bodyFallbackVisible){
    this.wakeOverlay();return;
   }
   life.overlayAttempts=0;
   this.setData({viewport,bodyFallbackVisible:true,bodyImagePath:model.visual.imagePath||"",bodyImageStyle:style,
    overlayReady:false,error:"",overlayWaiting:false,overlayFault:false},()=>{this.armOverlayWatchdog();this.wakeOverlay();});
  },
  ensureViewport(force=true,attempt=0){
   const life=lives.get(this);if(!life?.active)return;
   try{
    this.createSelectorQuery().select(".body-canvas-slot").fields({size:true}).exec((results:unknown[])=>{
     if(lives.get(this)!==life||!life.active)return;
     const stage=results[0] as {width?:number;height?:number}|undefined,width=Number(stage?.width),height=Number(stage?.height);
     let measuredWidth=width,measuredHeight=height;
     if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0){
      if(attempt<6){setTimeout(()=>this.ensureViewport(force,attempt+1),20+attempt*30);return;}
      const fallback=fallbackStageSize();
      if(!fallback){trace("viewport-unavailable",{width,height,attempt});return;}
      measuredWidth=fallback.width;measuredHeight=fallback.height;
     }
     const r=placementSession.read(life.id,life.owner);if(!r.ok){this.setData({error:r.message,valid:false});return;}
     const model=getBodyModel(r.draft.view);
     const base=fitBodyViewport(measuredWidth,measuredHeight,model);
     const viewport=this.data.focusBounds?focusViewport(base,this.data.focusBounds):base;
     trace("viewport",{width:measuredWidth,height:measuredHeight,view:model.view,focus:!!this.data.focusBounds,zoomRegion:this.data.zoomRegion,fallback:measuredWidth!==width||measuredHeight!==height});
     this.publishViewport(model,viewport,force);
    });
   }catch(error){
    trace("viewport-error",{message:(error as Error).message});
    const fallback=fallbackStageSize();const r=placementSession.read(life.id,life.owner);
    if(fallback&&r.ok){
     const model=getBodyModel(r.draft.view),base=fitBodyViewport(fallback.width,fallback.height,model);
     const viewport=this.data.focusBounds?focusViewport(base,this.data.focusBounds):base;
     this.publishViewport(model,viewport,force);
    }
   }
  },
  onViewport(e:WechatMiniprogram.CustomEvent<{view:ClinicalView;modelId:string;modelVersion:string;viewport:ViewportTransform}>){
   const life=lives.get(this);if(!life?.active||!this.checkCurrent())return;
   const model=getBodyModel(this.data.view),d=e.detail;
   if(d.view!==model.view||d.modelId!==model.id||d.modelVersion!==model.version)return;
   this.publishViewport(model,d.viewport);
  },
  bodyRenderError(){
   // Placement no longer owns a body Canvas. Keep this compatibility handler
   // for queued events from a previous hot-reload build, but recover by
   // reusing the stable local body image and re-measuring only the fixed slot.
   trace("legacy-body-error",{viewport:!!this.data.viewport});
   this.clearOverlayWatchdog();
   this.setData({error:"",overlayReady:false,overlayWaiting:false,overlayFault:false,bodyFallbackVisible:false},
     ()=>this.ensureViewport(true));
  },
  wakeOverlay(){wx.nextTick(()=>{const life=lives.get(this);if(life?.active)this.selectComponent("#placement-preview")?.wake();});},
  onOverlayReady(e:WechatMiniprogram.CustomEvent<{key:string;revision:number;layoutRevision?:number;viewportKey:string;viewport?:ViewportTransform|null;ready:boolean;status?:OverlayState}>){const detail=e.detail,
   status:OverlayState=detail.status||(detail.ready?"ready":"error");
  trace("overlay",{status,revision:detail.revision,pageRevision:this.data.revision,layoutRevision:detail.layoutRevision,pageLayoutRevision:this.data.layoutRevision,hasViewport:!!detail.viewport});
  const life=lives.get(this);
  // layoutRevision is a transient scheduling generation. A frame can be
  // queued before onShow advances that generation and still be the exact
  // viewport the user is looking at. Rejecting it leaves the page waiting for
  // a duplicate event forever. The stable interaction key and placement
  // revision identify the content; the rendered viewport identifies the
  // geometry. A genuinely stale frame still fails the viewport comparison.
  if(!life?.active||detail.key!==this.data.interactionKey||detail.revision!==this.data.revision)return;
  if(status==="waiting"){if(!this.data.initialReady&&!this.data.overlayWaiting)this.setData({overlayWaiting:true});return;}
  if(status==="ready"){
   const frameViewport=detail.viewport||(detail.viewportKey&&detail.viewportKey!=="null"?JSON.parse(detail.viewportKey) as ViewportTransform:null);
   if(!frameViewport||JSON.stringify(frameViewport)!==JSON.stringify(this.data.viewport))return;
   this.clearOverlayWatchdog();life.overlayAttempts=0;
   this.setData({overlayReady:true,initialReady:true,overlayWaiting:false,overlayFault:false,error:"",
     ...(this.data.message===OVERLAY_WAITING_MESSAGE||this.data.message==="标注轮廓暂时无法显示，请返回照片页重试"?{message:""}:{})});
   return;
  }
  if(!this.data.initialReady&&life.overlayAttempts<1){
   life.overlayAttempts++;
   this.clearOverlayWatchdog();
   this.setData({error:"",message:OVERLAY_RETRY_MESSAGE,overlayWaiting:true,overlayFault:false},
     ()=>{this.selectComponent("#placement-preview")?.retry();this.armOverlayWatchdog();});
   return;
  }
  this.clearOverlayWatchdog();
  if(!this.data.initialReady)this.setData({error:"人体或标注轮廓加载失败，请重试",overlayWaiting:false,overlayFault:true});
  else this.setData({overlayReady:false,overlayWaiting:false,overlayFault:true,message:"标注轮廓暂时无法显示，请点击“重试显示”"});
 },
 clearOverlayWatchdog(){const life=lives.get(this);if(life?.overlayWatchdog!==null&&life){clearTimeout(life.overlayWatchdog as ReturnType<typeof setTimeout>);life.overlayWatchdog=null;}},
  armOverlayWatchdog(){const life=lives.get(this);if(!life?.active||!this.data.viewport||this.data.initialReady||life.overlayWatchdog!==null)return;
  life.overlayWatchdog=setTimeout(()=>{life.overlayWatchdog=null;if(!life.active||this.data.initialReady)return;
   if(life.overlayAttempts<1){life.overlayAttempts++;this.setData({error:"",overlayWaiting:true,overlayFault:false,message:OVERLAY_RETRY_MESSAGE});
    this.selectComponent("#placement-preview")?.retry();this.armOverlayWatchdog();return;}
   this.setData({error:"人体或标注轮廓加载超时，请重试",overlayWaiting:false,overlayFault:true});
  },OVERLAY_WATCHDOG_MS);unrefTimer(life.overlayWatchdog);
 },
 retryOverlay(){const life=lives.get(this);if(!life?.active)return;this.clearOverlayWatchdog();
  this.setData({error:"",message:this.data.initialReady?"正在重新绘制标注轮廓…":OVERLAY_WAITING_MESSAGE,overlayFault:false,overlayWaiting:true});
  this.selectComponent("#placement-preview")?.retry();life.overlayAttempts=0;this.armOverlayWatchdog();
 },
 cancelLabels(){const life=lives.get(this);if(life&&life.labels!==null){clearTimeout(life.labels);life.labels=null;}},
 updateLabels(){const life=lives.get(this);if(!life||life.labels!==null)return;
  life.labels=setTimeout(()=>{life.labels=null;if(lives.get(this)!==life||!life.active)return;const r=placementSession.read(life.id,life.owner);
   if(r.ok)this.setData({scalePercent:Math.round(r.draft.transform.scale*100),angle:r.draft.transform.rotationDegrees});},100);
 },
 finishAdjustment(){this.cancelLabels();const life=lives.get(this);if(!life?.active)return;const r=placementSession.read(life.id,life.owner);
  if(r.ok&&r.draft.phase==="adjusting"&&r.draft.validation.code==="ADJUSTING"){
   placementSession.update(life.id,life.owner,r.draft.transform,true);this.syncDraft();
  }life.drag=null;if(this.data.dragging)this.setData({dragging:false});
 },
 update(transform:PlacementTransform,complete:boolean){const life=lives.get(this);if(!life?.active||this.data.confirmed||this.data.error)return;
  const r=placementSession.update(life.id,life.owner,transform,complete);
  if(!r.ok){this.setData({message:r.message,valid:false});return;}
  if(complete){this.cancelLabels();this.syncDraft();return;}
  if(this.data.valid||this.data.overlayReady||this.data.message)this.setData({valid:false,overlayReady:false,message:""});
  const overlay=this.selectComponent("#placement-preview");
  if(overlay)overlay.previewTransform(r.draft.transform,r.draft.revision,this.data.interactionKey);
  // Percentage/angle text is throttled; dragging needs no page-state bridge at all.
  if(!life.drag)this.updateLabels();
 },
onDrag(e:WechatMiniprogram.CustomEvent<{key:string;phase:string;delta:NormalizedPoint;transform?:PlacementTransform}>){
  const life=lives.get(this);if(!life?.active||e.detail.key!==this.data.interactionKey||this.data.dialog||this.data.confirmed)return;
  const r=placementSession.read(life.id,life.owner);if(!r.ok){this.setData({error:r.message,valid:false});return;}
  if(e.detail.phase==="start"){life.drag=r.draft.transform;this.setData({dragging:true,valid:false});return;}
  const start=life.drag;if(!start)return;
  if(e.detail.phase==="cancel"){life.drag=null;this.setData({dragging:false});this.update(r.draft.transform,true);return;}
  const delta=e.detail.delta;if(!delta||![delta.x,delta.y].every(Number.isFinite))return;
  const complete=e.detail.phase==="end";
  const transform=e.detail.transform||{...start,translation:{x:start.translation.x+delta.x,y:start.translation.y+delta.y}};
  if(complete){life.drag=null;if(this.data.dragging)this.setData({dragging:false});}
  this.update(transform,complete);
 },
 scaleChanging(e:WechatMiniprogram.CustomEvent<{value:number}>){this.slider("scale",e.detail.value,false);},
 scaleChanged(e:WechatMiniprogram.CustomEvent<{value:number}>){this.slider("scale",e.detail.value,true);},
 angleChanging(e:WechatMiniprogram.CustomEvent<{value:number}>){this.slider("angle",e.detail.value,false);},
 angleChanged(e:WechatMiniprogram.CustomEvent<{value:number}>){this.slider("angle",e.detail.value,true);},
 startSlider(){const life=lives.get(this);if(life)life.cancelledSlider=null;},
 slider(kind:SliderKind,value:number,complete:boolean){const life=lives.get(this);if(!life?.active||this.data.dialog||life.cancelledSlider===kind)return;
  const r=placementSession.read(life.id,life.owner);if(!r.ok){this.setData({message:r.message});return;}
  life.slider=complete?null:kind;
  this.update({...r.draft.transform,...(kind==="scale"?{scale:value/100}:{rotationDegrees:value})},complete);},
 reset(){const life=lives.get(this);if(!life?.active||this.data.confirmed||this.data.dialog)return;
  const r=placementSession.reset(life.id,life.owner);if(r.ok)this.syncDraft();else this.setData({message:r.message});},
 toggleFocus(){if(this.data.dragging||this.data.dialog)return;this.finishAdjustment();const r=placementSession.read(this.data.draftId,lives.get(this)?.owner);
  const bounds=r.ok?placementBounds(r.draft.geometry):this.data.focusBounds;
  this.setData({viewport:null,overlayReady:false,bodyFallbackVisible:false,zoomRegion:"",focusBounds:this.data.focusBounds?null:bounds,layoutRevision:this.data.layoutRevision+1},
    ()=>this.ensureViewport());},
 async chooseView(view:ClinicalView){const life=lives.get(this);if(!life?.active||this.data.dialog||this.data.dragging||this.data.confirmed||this.data.editingSaved||this.data.calculating||view===this.data.view)return;
  this.finishAdjustment();const r=placementSession.switchView(life.id,life.owner,view);
  if(!r.ok){this.setData({message:r.message});return;}
  this.setData({viewport:null,overlayReady:false,bodyFallbackVisible:false,focusBounds:null,layoutRevision:this.data.layoutRevision+1},
    ()=>this.ensureViewport());this.syncDraft();
 },
 switchView(event:WechatMiniprogram.TouchEvent){const view=resolveBodyView(event.currentTarget.dataset.view,this.data.lateralSide);if(view)void this.chooseView(view);},
 async useBodyIntersection(){
  const life=lives.get(this);if(!life?.active)return false;const r=placementSession.read(life.id,life.owner);if(!r.ok){wx.showToast({title:r.message||"草稿已失效",icon:"none"});this.setData({message:r.message});return false;}
  const d=r.draft,target=d.transform.target,sequence=life.sequence;
  const current=()=>lives.get(this)===life&&life.active&&life.sequence===sequence;
  const clipped=await intersectLesionWithBody({view:d.view,template_id:target.templateId,template_version:target.templateVersion,
    geometry_id:target.geometryId,region_set_id:target.regionSetId,geometry:d.rawGeometry});
  if(!current())return false;
  if(clipped.status==="outside"||!clipped.geometry){const msg="标注轮廓完全位于人体外，请移动回有效皮肤范围";this.setData({message:msg});wx.showToast({title:msg,icon:"none"});return false;}
  if(clipped.status==="inside"){
   const msg="人体边界检查结果不一致，请重新调整位置后再试";this.setData({message:msg});wx.showToast({title:msg,icon:"none"});return false;
  }
  const accepted=await new Promise<boolean>(resolve=>wx.showModal({title:"仅保留人体内的范围？",content:`当前范围有 ${(clipped.outside_area_ratio*100).toFixed(1)}% 位于人体外。确认后将保留人体内的标注范围，原始调整参数仍可继续修改。`,cancelText:"继续调整",confirmText:"保留人体内",success:value=>resolve(value.confirm),fail:()=>resolve(false)}));
  if(!accepted||!current())return false;
  const applied=placementSession.applyBodyIntersection(life.id,life.owner,clipped.geometry,clipped.outside_area_ratio);
  if(!applied.ok){this.setData({message:applied.message});wx.showToast({title:applied.message,icon:"none"});return false;}return true;
 },
 async commitCurrentDraft(current:()=>boolean):Promise<{ok:true;sessionId:string;view:ClinicalView}|{ok:false}>{
  const life=lives.get(this);if(!life)return {ok:false};
  if(!this.data.confirmed&&this.data.needsClip){
   const ok=await this.useBodyIntersection();
   if(!ok||!current())return {ok:false};
   this.finishAdjustment();this.syncDraft();
  }
  // Commit is atomic/idempotent. A retry reads the saved body annotation, never inserts again.
  const r=this.data.confirmed?placementSession.read(life.id,life.owner):placementSession.confirm(life.id,life.owner);
  if(!r.ok){this.setData({message:r.message,valid:false});wx.showToast({title:r.message,icon:"none"});return {ok:false};}
  clearCrossViewGuide(r.draft.view);
  matchingSession.refresh();this.syncDraft();
  return {ok:true,sessionId:r.draft.token.sessionId,view:r.draft.view};
 },
 onTapSupplementView(event:WechatMiniprogram.TouchEvent){
  const target=event.currentTarget.dataset.view as ClinicalView|undefined;
  if(!target||target===this.data.view||!BODY_VIEWS.includes(target)||this.data.editingSaved)return;
  return this.saveCurrentAndSupplement(target);
 },
 /** 保存当前面到患者会话但不触发计算，直接以 redirectTo 进入下一面选图（防止 10 层页面栈溢出）。 */
 async saveCurrentAndSupplement(targetView:ClinicalView){
  const life=lives.get(this);
  if(!life?.active||this.data.dialog||this.data.dragging||this.data.calculating||this.data.opening||this.data.error)return;
  if(!this.data.confirmed&&((!this.data.valid&&!this.data.needsClip)||!this.data.viewport||!this.data.overlayReady))return;
  const sequence=life.sequence,current=()=>lives.get(this)===life&&life.active&&life.sequence===sequence;
  this.setData({opening:true,message:""});
  try{
   const committed=await this.commitCurrentDraft(current);
   if(!committed.ok||!current())return;
   const url=`/packages/clinical/pages/ai-annotate/ai-annotate?view=${encodeURIComponent(targetView)}&supplement=1`;
   try{wx.disableAlertBeforeUnload();}catch{}
   wx.redirectTo({
    url,
    fail:()=>{if(current())this.setData({opening:false,message:"补充标注页面未能打开，当前面已保存"});},
   });
  }catch(e){
   const msg=(e as Error)?.message||"保存当前位置失败，请重试；已有标注已保留";
   if(current()){this.setData({message:msg,opening:false});wx.showToast({title:msg,icon:"none"});}
  }
 },
 async confirmAndCalculateAll(){
  const life=lives.get(this);if(!life?.active||this.data.dialog||this.data.dragging||this.data.calculating||this.data.opening||this.data.error)return;
  if(!this.data.confirmed&&((!this.data.valid&&!this.data.needsClip)||!this.data.viewport||!this.data.overlayReady))return;
  const sequence=life.sequence,current=()=>lives.get(this)===life&&life.active&&life.sequence===sequence;
  this.setData({calculating:true,message:""});
  let shouldOpen=false;
  try{
   const committed=await this.commitCurrentDraft(current);
   if(!committed.ok||!current())return;
   const s=annotationSession.read(committed.sessionId);
   if(!s.ok){this.setData({message:s.message});wx.showToast({title:s.message,icon:"none"});return;}
   const focused=annotationSession.dispatch(sessionToken(s.session),{type:"focus",regionId:this.data.zoomRegion||null});
   const review=focused.ok&&focused.session.phase!=="review"?annotationSession.dispatch(sessionToken(focused.session),{type:"review"}):focused;
   if(!review.ok){this.setData({message:review.message});wx.showToast({title:review.message,icon:"none"});return;}
   if(!canMatchReference()){this.setData({message:"位置已保存，当前环境未开启参考图谱计算"});return;}
   if(matchingSession.refresh().status!=="ready")await matchingSession.calculate();
   if(!current())return;
   const matched=matchingSession.refresh();
   if(matched.status!=="ready"||!matched.response){const msg=matched.message||"计算未完成，已保存范围保留，可重试";this.setData({message:msg});wx.showToast({title:msg,icon:"none"});return;}
   if(this.data.viewport)retainPlacementView({sessionId:s.session.sessionId,requestId:matched.response.request_id,
    view:this.data.view,viewport:this.data.viewport,regionId:this.data.zoomRegion});
   shouldOpen=true;
  }catch(e){
   const msg=(e as Error)?.message||"确认位置失败，请重试；已有标注已保留";
   if(current()){this.setData({message:msg});wx.showToast({title:msg,icon:"none"});}
  }finally{
   if(current())this.setData({calculating:false});
  }
  if(shouldOpen)this.openAnnotations(true);
 },
 confirmPosition(){return this.confirmAndCalculateAll();},
 viewAnnotations(){this.openAnnotations(false);},
 openAnnotations(result:boolean){const life=lives.get(this);if(!life?.active||!this.data.confirmed||this.data.opening||this.data.calculating)return;
  const r=placementSession.read(life.id,life.owner);if(!r.ok){this.setData({error:r.message});return;}
  this.setData({opening:true});
  const fallback=()=>wx.redirectTo({url:`/packages/clinical/pages/annotate/annotate?sessionId=${encodeURIComponent(r.draft.token.sessionId)}${result?"&result=1":""}`,
   fail:()=>{if(lives.get(this)===life&&life.active)this.setData({opening:false,message:"标注页面未能打开，已保存范围仍保留"});}});
  const pages=typeof getCurrentPages==="function"?getCurrentPages():[];
  const norm=(route?:string)=>(route||"").replace(/^\//,"");
  if(result&&norm(pages[pages.length-2]?.route)==="packages/clinical/pages/annotate/annotate")wx.navigateBack({delta:1,fail:fallback});
  else if(result&&norm(pages[pages.length-3]?.route)==="packages/clinical/pages/annotate/annotate")wx.navigateBack({delta:2,fail:fallback});
  else fallback();
 },
 backPhoto(){const life=lives.get(this);if(!life?.active||this.data.dialog)return;
  this.finishAdjustment();
  const leave=()=>{try{wx.disableAlertBeforeUnload();}catch{}placementSession.discard(life.id,life.owner);wx.navigateBack({fail:()=>wx.redirectTo({url:"/pages/select/select"})});};
  if(this.data.confirmed||this.data.error){leave();return;}
  const sequence=++life.sequence;this.setData({dialog:true});wx.showModal({title:"放弃本次放置？",content:this.data.editingSaved?"已保存的原标注和原计算结果会保留。":"已确认的照片轮廓和其他标注会保留。",cancelText:"继续调整",confirmText:"放弃返回",
   success:r=>{if(lives.get(this)===life&&life.active&&life.sequence===sequence&&r.confirm)leave();},
   complete:()=>{if(lives.get(this)===life)this.setData({dialog:false});}});
 },
});
