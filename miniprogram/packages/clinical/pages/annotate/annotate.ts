import {lateralMetadata,LATERAL_METADATA_FALLBACK} from "../../data/lateral-metadata";
import {LATERAL_REGIONS,LATERAL_SOURCE} from "../../data/lateral-atlas.generated";
import {buildPatientSummary,PatientDermatomeSummary} from "../../utils/patient-summary";
import type {LateralMetadata,VisualGuide} from "../../../../types/visual-guides";
import {canUseDeveloperTools} from "../../../../config/environment";
import { canMatchReference } from "../../../../config/development";
import { canUseAI } from "../../../../config/ai";
import { clearCrossViewGuide, extractOppositeHeightBands, referenceBandsFor, shiftHeightBands, HeightReferenceBand, setCrossViewGuide } from "../../../../utils/cross-view-reference";
import { matchingSession, coverageText, responseForView } from "../../state/matching-session";
import { annotationSession, SessionAction, sessionToken, completedAnnotations, hasAnnotationDraft } from "../../../../state/annotation-session";
import { AnnotationLayer, AnnotationPointEvent, AnnotationSession, AnnotationToken } from "../../../../types/annotation";
import { BODY_VIEWS, bodyViewLabel, isLateralView, LATERAL_VIEWS, LateralView, resolveBodyView, ClinicalView, DebugProbe, NormalizedRect, ViewportTransform } from "../../../../types/dermatome";
import { getBodyModel } from "../../../../data/clinical-body-models";

import { ATLAS_MANIFEST, ATLAS_REGIONS } from "../../data/atlas.generated";
import { AtlasLayer } from "../../../../types/atlas";
import { CandidateLabel, LabelRail, presentation, placeLabels, screenSide, sideName, stageHeight } from "../../../../utils/matching-presentation";
import { atlasFocusBounds } from "../../utils/atlas-view";
import { requestTiming } from "../../../../services/api";
import { EXPERIENCE } from "../../../../config/experience";
import {placementSession} from "../../state/placement-session";
import {consumePlacementView} from "../../state/placement-navigation";
interface PageLife { meta?:LateralMetadata; active:boolean; sequence:number; request:number; viewport?:ViewportTransform; viewportView?:ClinicalView; sceneKey?:string;
  layoutKey?:string; started?:number; metrics?:Record<string,unknown>; canvasRetryScene?:number }
const emptyRail=():LabelRail=>({items:[],height:0,overflow:false});
const lives=new WeakMap<object,PageLife>();
Page({
  data:{showHeightGuide:true,lateralSide:"left_lateral_torso" as LateralView,isLateral:false,sidePending:true,showVisualGuides:true,visualGuides:[] as readonly VisualGuide[],sideCount:0,totalCount:0,resultMode:false,loading:false,matchStatus:"idle",matchMessage:"",scope:"",selected:"",selectedName:"",selectedRatio:"",
    candidates:[] as CandidateLabel[],leftRail:emptyRail(),rightRail:emptyRail(),unspecified:[] as CandidateLabel[],
    scopes:[] as {id:string;name:string}[],atlas:null as AtlasLayer|null,referenceBands:[] as HeightReferenceBand[],focusBounds:null as NormalizedRect|null,
    stageHeight:360,retainedViewport:null as ViewportTransform|null,isRegionZoomed:false,editableAIId:"",editableAIName:"",openingPlacement:false,coveredText:"",uncoveredText:"",coverageStatus:"",hasCoverage:false,sceneId:0,sceneReady:false,
    overlayKey:"",motionEnabled:true,overlayMs:EXPERIENCE.overlayMs,feedbackMs:EXPERIENCE.feedbackMs,infoOpen:false,preparingView:false,
    aiAllowed:false,supplementTargets:[] as {view:ClinicalView;label:string}[],guideAdjustable:false,
    patientSummary:null as PatientDermatomeSummary|null,summaryTab:"patient" as "patient"|"view",
    guideConfirmMode:false,guideStep:"confirm" as "confirm"|"choose",guideTargetView:"back" as ClinicalView,guideTargetLabel:"背面",guideSourceLabel:"正面",guideOriginView:"front" as ClinicalView,guideOffsetY:0,
    showScopeChoices:false,showRegionChoices:false,resultSummary:"",
    debugAllowed:false,renderError:false,source:ATLAS_MANIFEST as Pick<typeof ATLAS_MANIFEST,"attribution"|"sourceTitle"|"sourceUrl"|"atlasVersion"|"coverageNote">,detailsMessage:"",performanceText:"",hasAIPlacement:false,matchingAllowed:false,matchingReady:false,openingResult:false,matchingMessage:"",sessionId:"",session:null as AnnotationSession|null,layer:null as AnnotationLayer|null,
    view:"front" as ClinicalView,phase:"editing",mode:"readonly",zoomRegion:"",entryRegionId:null as string|null,
    viewLabel:"正面",stateLabel:"准备中",pointCount:0,completedCount:0,frontCount:0,backCount:0,
    regions:[] as {id:string;label:string}[],selectedId:"",debugEnabled:false,debugText:"",
    dialogOpen:false,layoutRevision:0,error:"",message:"",modelLabel:""},
  onLoad(query:Record<string,string|undefined>) {
    lives.set(this,{active:true,sequence:0,request:0});
    if(!query.sessionId){this.setData({error:"缺少运行会话，请返回选择页重新开始"});return;}
    this.setData({sessionId:query.sessionId,resultMode:query.result==="1"});this.measureLayout();this.receivePlacementView();this.syncSession();
    if(query.result==="1" && canMatchReference())void this.viewMatches();
  },
  onShow() {
    const life=lives.get(this);if(life){life.active=true;life.sequence++;}
    this.setData({dialogOpen:false,openingResult:false,openingPlacement:false,preparingView:false});
    if(this.data.sessionId){if(!this.data.retainedViewport)this.measureLayout();this.receivePlacementView();this.syncSession();}
  },
  onHide() { const life=lives.get(this);if(life){life.active=false;life.sequence++;} matchingSession.cancelPending(); },
  onUnload() { matchingSession.cancelPending();lives.delete(this); /* 会话已逐操作写入内存，不在此清空或延迟保存。 */ },
  onResize(event?:{size:{windowHeight:number}}) {
    this.measureLayout(event?.size.windowHeight,true);
  },
  receivePlacementView(){
    const retained=consumePlacementView(this.data.sessionId,matchingSession.refresh().response?.request_id);
    if(retained&&annotationSession.snapshot()?.currentView===retained.view)this.setData({resultMode:true,guideConfirmMode:false,guideStep:"confirm",guideOffsetY:0,scope:"",selected:"",focusBounds:null,
      retainedViewport:retained.viewport,stageHeight:retained.viewport.viewportHeight,layoutRevision:this.data.layoutRevision+1});
  },
  measureLayout(windowHeight?:number,resize=false) {
    let height=windowHeight||600;try{height=windowHeight||wx.getWindowInfo().windowHeight||height;}catch{/* Canvas仍会校验真实尺寸。 */}
    const next=stageHeight(height);if(resize||next!==this.data.stageHeight)this.setData({stageHeight:next,layoutRevision:this.data.layoutRevision+1});
  },
  syncSession(message="") {
    const result=annotationSession.read(this.data.sessionId);
    if(!result.ok){this.setData({error:result.message,session:null,layer:null});return;}
    const s=result.session,view=s.currentView,current=s.views[view],draft=current.draft;
    const entryRegionId=draft?.navigation.entryRegionId ?? current.focusRegionId ?? this.data.entryRegionId;
    const validEntry=entryRegionId&&getBodyModel(view).regions.some(r=>r.id===entryRegionId)?entryRegionId:null;
    const allCompleted=completedAnnotations(s),hasAIPlacement=allCompleted.some(p=>p.geometry || p.source?.kind==="ai_assisted");
    const started=Date.now(),matching=matchingSession.refresh(),allowed=canMatchReference();
    const resultMode=this.data.resultMode,guideConfirmMode=this.data.guideConfirmMode;
    const response=allowed?responseForView(matching,view):null,show=resultMode && !guideConfirmMode && s.phase==="review" && !!response;
    const scopes=current.completed.map((p,i)=>({id:p.id,name:`标注${i+1}`}));
    const scope=scopes.some(p=>p.id===this.data.scope)?this.data.scope:"";
    const ai=current.completed.filter(p=>p.source?.kind==="ai_assisted"&&p.geometry);
    const target=resultMode?(scope?ai.find(p=>p.id===scope):ai.length===1?ai[0]:undefined):ai.find(p=>p.id===current.selectedId);
    const coverage=show?(scope?response?.lesions.find(c=>c.lesion_ids[0]===scope && c.view===view):response?.views.find(c=>c.view===view)):null;
    let selected=coverage?.candidates.some(c=>c.candidate_id===this.data.selected)?this.data.selected:"";
    let candidates:CandidateLabel[]=[],atlas:AtlasLayer|null=null,matchMessage=matching.status==="error"||matching.status==="stale"?matching.message:"";
    let matchStatus=matching.status;
    try {
      if(show&&response){const display=presentation(coverage?.candidates||[],isLateralView(view)?LATERAL_REGIONS:ATLAS_REGIONS,view,selected);candidates=display.labels;
        atlas={atlasVersion:response.identity.atlas_version,templateId:response.identity.template_id,templateVersion:response.identity.template_version,
          geometryId:response.identity.geometry_id,view,regions:display.regions,showLabels:false};}
    }catch(e){matchStatus="error";matchMessage=(e as Error).message;selected="";}
    const candidate=candidates.find(c=>c.id===selected),life=lives.get(this);
    const vp=life?.viewportView===view?life.viewport||null:null;
    const railHeight=this.data.stageHeight-44;
    const leftRail=placeLabels(candidates.filter(c=>screenSide(c.side,view)==="left"),railHeight,vp);
    const rightRail=placeLabels(candidates.filter(c=>screenSide(c.side,view)==="right"),railHeight,vp);
    // 几何失效改变overlayKey，组件立即丢弃旧颜色；返回编辑仍可淡出有效缓存。
    const overlayKey=[s.sessionId,response?.request_id||"none",view,scope,guideConfirmMode?"guide":""].join(":");
    const sceneKey=JSON.stringify([overlayKey,resultMode,guideConfirmMode,this.data.guideOffsetY,selected,s.revision,this.data.focusBounds,this.data.motionEnabled]);
    const changed=life?.sceneKey!==sceneKey;if(life)life.sceneKey=sceneKey;
    const resultSummary=matching.status==="loading"?"正在计算参考区域…":matching.status==="error"?"匹配失败，可重试":candidates.length?`找到 ${candidates.length} 个参考区域`:"暂无匹配结果";
    const frontCount=s.views.front.completed.length,backCount=s.views.back.completed.length;
    const sideCount=allCompleted.length-frontCount-backCount;
    const supplementTargets:{view:ClinicalView;label:string}[]=[];
    if(resultMode&&!guideConfirmMode&&s.phase==="review"&&allCompleted.length){
      if(!frontCount)supplementTargets.push({view:"front",label:"正面"});
      if(!backCount)supplementTargets.push({view:"back",label:"背面"});
      const missingSides=LATERAL_VIEWS.filter(side=>!s.views[side].completed.length);
      if(!isLateralView(view)){
        const side=missingSides.includes(this.data.lateralSide)?this.data.lateralSide:missingSides[0];
        if(side)supplementTargets.push({view:side,label:"侧面"});
      }else{
        for(const side of missingSides){
          if(side!==view)supplementTargets.push({view:side,label:bodyViewLabel(side)});
        }
      }
    }
    const wholeResp=matching.response?.identity.atlas_id===responseForView(matching,"front")?.identity.atlas_id?matching.response:null;
    const patientSummary=resultMode&&!guideConfirmMode&&s.phase==="review"&&matching.status==="ready"
      ? buildPatientSummary(s,wholeResp,matching.lateralResponse||null)
      : null;
    const mapping=(life?.meta||LATERAL_METADATA_FALLBACK).body_y_mapping;
    const originBands=guideConfirmMode?extractOppositeHeightBands(s,view,0,mapping,this.data.guideOriginView):[];
    const guideBands=guideConfirmMode&&!originBands.length?extractOppositeHeightBands(s,view,0,mapping):originBands;
    const guideSource=guideBands[0]?.sourceView;
    const guideAdjustable=!!guideSource;
    const referenceBands=guideConfirmMode
      ? (guideAdjustable&&this.data.guideOffsetY?shiftHeightBands(guideBands,this.data.guideOffsetY,view):guideBands)
      : (!resultMode && s.phase==="editing" ? referenceBandsFor(s,view,mapping) : []);
    const showScopeChoices=resultMode&&!guideConfirmMode&&scopes.length>1;
    const showRegionChoices=!resultMode&&!guideConfirmMode&&current.completed.length>1;
    const layoutKey=JSON.stringify([resultMode,guideConfirmMode,this.data.guideStep,candidates.length>0,current.completed.length===0,!!supplementTargets.length,!!patientSummary?.isMultiView,this.data.summaryTab,showScopeChoices,showRegionChoices,!!selected]);
    const layoutChanged=!!life&&life.layoutKey!==undefined&&life.layoutKey!==layoutKey;
    if(life)life.layoutKey=layoutKey;
    const patch={debugAllowed:canUseDeveloperTools(),...(!canUseDeveloperTools()?{debugEnabled:false}:{}),aiAllowed:canUseAI(),supplementTargets,patientSummary,guideAdjustable,guideSourceLabel:guideSource?bodyViewLabel(guideSource):"",referenceBands,editableAIId:target?.id||"",editableAIName:target?`调整图片标注 ${current.completed.indexOf(target)+1} 的位置`:"",hasAIPlacement,resultMode,matchingAllowed:allowed,matchingReady:matching.status==="ready",matchingMessage:"",error:"",session:s,view,phase:s.phase,viewLabel:bodyViewLabel(view),isLateral:isLateralView(view),...(isLateralView(view)?{lateralSide:view}:{}),
      layer:{...sessionToken(s),completed:show&&scope?current.completed.filter(p=>p.id===scope):current.completed,draft,
        selectedId:show?null:current.selectedId,fillMode:atlas?"outline" as const:"filled" as const},
      mode:!guideConfirmMode && s.phase==="editing" && draft?"draw":"readonly",zoomRegion:current.focusRegionId||"",
      entryRegionId:validEntry,pointCount:draft?.vertices.length||0,completedCount:current.completed.length,
      frontCount,backCount,sideCount,totalCount:allCompleted.length,source:isLateralView(view)?LATERAL_SOURCE:ATLAS_MANIFEST,
      selectedId:current.selectedId||"",regions:current.completed.map((p,i)=>({id:p.id,label:p.source?.kind==="ai_assisted"?`图片标注 ${i+1}`:`区域 ${i+1}`})),
      showScopeChoices,showRegionChoices,resultSummary,
      stateLabel:guideConfirmMode?(guideAdjustable&&this.data.guideStep==="confirm"?"高度参考对齐":"补充标注"):resultMode?"参考结果":s.phase==="review"?"确认范围":draft?"圈选范围":"标注管理",
      modelLabel:`${sessionToken(s).basis.templateId} / ${sessionToken(s).basis.templateVersion}`,message,
      loading:matching.status==="loading",matchStatus,matchMessage,scope,scopes,selected,candidates,atlas,overlayKey,
      selectedName:candidate?`${candidate.name} · ${sideName(candidate.side)}`:"",selectedRatio:candidate?.ratio||"",
      leftRail,rightRail,unspecified:candidates.filter(c=>screenSide(c.side,view)==="unspecified"),
      coveredText:coverage?coverageText(coverage.covered_ratio):"",uncoveredText:coverage?coverageText(coverage.uncovered_ratio):"",
      coverageStatus:coverage?.coverage_status||"",hasCoverage:!!coverage,
      sceneId:changed?this.data.sceneId+1:this.data.sceneId,
      layoutRevision:layoutChanged?this.data.layoutRevision+1:this.data.layoutRevision,
      sceneReady:changed && (!vp || !this.data.candidates.length && !!candidates.length)?false:this.data.sceneReady};
    // 不让提示、说明或重复sync再次发送未变的大型几何属性。
    const changedPatch:Record<string,unknown>={};
    for(const key of Object.keys(patch)){const value=(patch as Record<string,unknown>)[key];
      if(JSON.stringify((this.data as Record<string,unknown>)[key])!==JSON.stringify(value))changedPatch[key]=value;}
    const needsMapping=!isLateralView(view)&&sideCount>0&&!life?.meta;
    const loadGuides=(view!==this.data.view||!this.data.session||sideCount!==this.data.sideCount) && (isLateralView(view)||needsMapping);
    if(view!==this.data.view||!this.data.session){
      changedPatch.visualGuides=isLateralView(view)?(life?.meta||LATERAL_METADATA_FALLBACK).guides[view]:[];
    }
    if(Object.keys(changedPatch).length)this.setData(changedPatch);
    if(loadGuides)void this.loadVisualGuides(view);
    if(life && changed)life.metrics={...life.metrics,prepareMs:Date.now()-started};
  },
  act(action:SessionAction,token?:AnnotationToken) {
    const s=this.data.session;
    if(!lives.get(this)?.active || !s || this.data.error || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView)return;
    if(this.data.debugEnabled && !["focus","switch"].includes(action.type)) {
      this.setData({message:"请先关闭坐标调试，再继续标注操作"});return;
    }
    const result=annotationSession.dispatch(token||sessionToken(s),action);
    if(result.ok)this.syncSession();else this.setData({message:result.message});
  },
  onAnnotationPoint(event:WechatMiniprogram.CustomEvent<AnnotationPointEvent>) {
    const p=event.detail,s=this.data.session;
    if(!lives.get(this)?.active || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView || this.data.debugEnabled ||
      this.data.mode!=="draw" || !s || p.sessionId!==s.sessionId || p.view!==s.currentView || p.revision!==s.revision)return;
    if(p.status==="valid" && p.normalized)this.act({type:"add",point:p.normalized},p);
    else this.setData({message:p.status==="unavailable"?"画布位置正在更新，请重新轻触":"请轻触人体轮廓内的位置，不会吸附到边缘"});
  },
  undo() {this.act({type:"undo"});},
  closePolygon() {this.act({type:"close"});},
  newRegion() {this.act({type:"start"});},
  selectPolygon(event:WechatMiniprogram.TouchEvent) {
    if(this.data.mode==="draw" || this.data.phase==="review" || this.data.debugEnabled || this.data.dialogOpen || this.data.infoOpen)return;
    const id:unknown=event.currentTarget.dataset.id;if(typeof id==="string")this.act({type:"select",id});
  },
  /** 原生确认期间隐藏Canvas并阻止输入；迟到、隐藏或换revision的响应不再执行。 */
  ask(items:string[],choose:(index:number,token:AnnotationToken)=>void) {
    const s=this.data.session,life=lives.get(this);if(!s || !life?.active || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView)return;
    const token=sessionToken(s),sequence=++life.sequence;this.setData({dialogOpen:true});
    const current=()=>lives.get(this)===life && life.active && sequence===life.sequence;
    wx.showActionSheet({itemList:items,
      success:r=>{if(current()){this.setData({dialogOpen:false});choose(r.tapIndex,token);}},
      complete:()=>{if(current())this.setData({dialogOpen:false});}});
  },
  cancelDraft() {
    if(!this.data.pointCount){this.act({type:"cancel"});return;}
    this.ask(["继续绘制","放弃当前草稿（保留已完成区域）"],(index,token)=>{
      if(index===1)this.act({type:"cancel"},token);
    });
  },
  deleteSelected() {
    const s=this.data.session,life=lives.get(this),selected=this.data.regions.find(r=>r.id===this.data.selectedId);
    if(!s || !life?.active || !selected || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView || this.data.debugEnabled)return;
    const token=sessionToken(s),sequence=++life.sequence;
    this.setData({dialogOpen:true});
    const current=()=>lives.get(this)===life && life.active && sequence===life.sequence;
    wx.showModal({title:`删除${this.data.viewLabel} ${selected.label}？`,
      content:"仅删除这一片已完成区域，其他区域保持不变。",confirmText:"删除",confirmColor:"#ac5239",
      success:r=>{if(current()){this.setData({dialogOpen:false});if(r.confirm)this.act({type:"delete",id:selected.id},token);}},
      complete:()=>{if(current())this.setData({dialogOpen:false});}});
  },
  async loadVisualGuides(view:ClinicalView){
    const life=lives.get(this);
    try{
      const meta=await lateralMetadata();
      if(!life||lives.get(this)!==life||this.data.view!==view)return;
      life.meta=meta;
      if(isLateralView(view))this.setData({visualGuides:meta.guides[view],sidePending:meta.pendingReview});
      this.syncSession();
    }catch{
      if(!life||lives.get(this)!==life||this.data.view!==view)return;
      life.meta=LATERAL_METADATA_FALLBACK;
      if(isLateralView(view))this.setData({visualGuides:LATERAL_METADATA_FALLBACK.guides[view],sidePending:LATERAL_METADATA_FALLBACK.pendingReview});
      this.syncSession();
    }
  },
  switchSummaryTab(event:WechatMiniprogram.TouchEvent){
    const tab=event.currentTarget.dataset.tab;
    if((tab==="patient"||tab==="view")&&tab!==this.data.summaryTab){
      this.setData({summaryTab:tab});
      this.syncSession();
    }
  },
  toggleVisualGuides(){this.setData({showVisualGuides:!this.data.showVisualGuides});},
  toggleHeightGuide(){this.setData({showHeightGuide:!this.data.showHeightGuide});},
  switchView(event:WechatMiniprogram.TouchEvent) {
    const view=resolveBodyView(event.currentTarget.dataset.view,this.data.lateralSide);
    if(view)this.chooseView(view);
  },
  chooseView(view:ClinicalView) {
    if(this.data.dialogOpen || this.data.infoOpen)return;
    if(this.data.guideConfirmMode){
      if(this.data.isLateral&&isLateralView(view)&&view!==this.data.view)void this.enterGuideConfirm(view);
      return;
    }
    if(view===this.data.view){const life=lives.get(this);if(life && this.data.preparingView){life.sequence++;this.setData({preparingView:false});}return;}
    const switchTo=async(resolution?:"close"|"discard"|"preserve",token?:AnnotationToken)=>{
      const life=lives.get(this);if(!life)return;const seq=++life.sequence;
      this.setData({preparingView:true});
      const canvas=typeof this.selectComponent==="function"?this.selectComponent("#work-canvas"):null;
      const ready=canvas?.prepareView?await canvas.prepareView(view):true;
      if(lives.get(this)!==life || !life.active || life.sequence!==seq)return;
      this.setData({preparingView:false});
      if(!ready){this.setData({message:"另一面人体尚未就绪，请稍后重试"});return;}
      this.setData({scope:"",selected:"",debugText:"",focusBounds:null,retainedViewport:null,isRegionZoomed:false});this.act({type:"switch",view,resolution},token);
    };
    if(isLateralView(view)||this.data.isLateral){void switchTo("preserve");return;}
    if(this.data.pointCount)this.ask(["继续当前绘制","放弃草稿并切换","闭合有效区域后切换","保留草稿并切换"],(index,token)=>{
      if(index===1)switchTo("discard",token);else if(index===2)switchTo("close",token);else if(index===3)switchTo("preserve",token);
    });else switchTo();
  },
  fullBody() {if(!lives.get(this)?.active || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView)return;
    const canvas=typeof this.selectComponent==="function"?this.selectComponent("#work-canvas"):null;
    canvas?.resetCamera?.();this.setData({focusBounds:null,retainedViewport:null,isRegionZoomed:false});this.act({type:"focus",regionId:null});},
  focusEntry() {if(!lives.get(this)?.active || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView)return;
    this.setData({focusBounds:null,retainedViewport:null,isRegionZoomed:false});if(this.data.entryRegionId)this.act({type:"focus",regionId:this.data.entryRegionId});},
  finish() {
    if(this.data.debugEnabled || this.data.dialogOpen || this.data.infoOpen)return;
    if(!this.data.totalCount){this.setData({message:"至少闭合一片有效区域后才能完成标注"});return;}
    if(this.data.pointCount)this.ask(["继续绘制当前草稿","放弃草稿后完成标注","取消此次完成操作"],(index,token)=>{
      if(index===1)return this.reviewAndMatch(token,true);
    });else return this.reviewAndMatch();
  },
  /** 完成标注即进入结果；计算仍由现有 matchingSession 负责，不复制匹配逻辑。 */
  async reviewAndMatch(token?:AnnotationToken,discardDraft=false):Promise<void> {
    const life=lives.get(this),s=this.data.session;
    if(!life?.active || !s || this.data.debugEnabled || this.data.dialogOpen || this.data.infoOpen)return;
    const reviewed=annotationSession.dispatch(token||sessionToken(s),{type:"review",...(discardDraft?{discardDraft:true}:{})});
    if(!reviewed.ok){this.setData({message:reviewed.message});return;}
    this.syncSession();
    await this.viewMatches();
  },
  continueEditing() {const life=lives.get(this);if(!life?.active || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView)return;
    life.request++;matchingSession.cancelPending();
    this.setData({resultMode:false,selected:"",scope:""});this.act({type:"edit"});},
  backToEdit() {this.continueEditing();},
  finishFlow() {
    const life=lives.get(this);if(!life?.active || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView)return;
    const sequence=++life.sequence;this.setData({dialogOpen:true});
    const current=()=>lives.get(this)===life && life.active && sequence===life.sequence;
    wx.showModal({title:"结束本次标注",content:"将清空当前标注记录并返回初始页面，是否确认？",confirmText:"确认结束",confirmColor:"#165DFF",
      success:r=>{
        if(!current() || !r.confirm)return;
        life.request++;matchingSession.cancelPending();annotationSession.reset();placementSession.clear();matchingSession.refresh();
        wx.reLaunch({url:"/pages/select/select",fail:()=>wx.redirectTo({url:"/pages/select/select"})});
      },
      complete:()=>{if(current())this.setData({dialogOpen:false});}});
  },
  editAIPlacement(){
    const life=lives.get(this);if(!life?.active||this.data.loading||this.data.openingPlacement||this.data.dialogOpen||this.data.infoOpen||this.data.preparingView||this.data.debugEnabled)return;
    this.syncSession();if(!this.data.editableAIId)return;
    const opened=placementSession.edit(this.data.editableAIId);
    if(!opened.ok){this.setData({message:opened.message});return;}
    this.setData({openingPlacement:true});wx.navigateTo({url:`/packages/clinical/pages/placement/placement?draftId=${encodeURIComponent(opened.draft.id)}`,
      fail:()=>{if(lives.get(this)===life&&life.active)this.setData({openingPlacement:false,message:"放置页面未能打开，原标注保留"});}});
  },
  /** 阶段 1：触发补充另一面 → 翻转人体到目标面并进入“引导线高度确认态” */
  async enterGuideConfirm(targetView:ClinicalView){
    const life=lives.get(this),s=this.data.session;
    if(!life?.active||!s||this.data.loading||this.data.dialogOpen||this.data.infoOpen||this.data.preparingView||this.data.debugEnabled)return;
    const originView=this.data.guideConfirmMode?this.data.guideOriginView:s.currentView;
    if(s.currentView!==targetView){
      const seq=++life.sequence;
      this.setData({preparingView:true});
      const canvas=typeof this.selectComponent==="function"?this.selectComponent("#work-canvas"):null;
      const ready=canvas?.prepareView?await canvas.prepareView(targetView):true;
      if(lives.get(this)!==life||!life.active||life.sequence!==seq)return;
      this.setData({preparingView:false});
      if(!ready){this.setData({message:"另一面人体尚未就绪，请稍后重试"});return;}
      const switched=annotationSession.dispatch(sessionToken(s),{type:"switch",view:targetView});
      if(!switched.ok){this.setData({message:switched.message});return;}
    }
    this.setData({
      guideConfirmMode:true,guideStep:"confirm",guideTargetView:targetView,
      guideTargetLabel:bodyViewLabel(targetView),
      guideOriginView:originView,guideOffsetY:0,
      selected:"",scope:"",focusBounds:null,retainedViewport:null,isRegionZoomed:false,
    });
    this.syncSession();
  },
  openSupplementSheet(event:WechatMiniprogram.TouchEvent){
    const target=this.data.supplementTargets.find(option=>option.view===event.currentTarget.dataset.view);
    if(target)return this.enterGuideConfirm(target.view);
  },
  openCurrentViewGuide(){return this.enterGuideConfirm(this.data.view);},
  nudgeGuideUp(){if(!this.data.guideConfirmMode)return;const next=Math.max(-0.25,Number((this.data.guideOffsetY-0.015).toFixed(4)));this.setData({guideOffsetY:next});this.syncSession();},
  nudgeGuideDown(){if(!this.data.guideConfirmMode)return;const next=Math.min(0.25,Number((this.data.guideOffsetY+0.015).toFixed(4)));this.setData({guideOffsetY:next});this.syncSession();},
  resetGuideOffset(){if(!this.data.guideConfirmMode)return;this.setData({guideOffsetY:0});this.syncSession();},
  confirmGuideHeight(){
    if(!this.data.guideConfirmMode||!this.data.guideAdjustable)return;
    this.setData({guideStep:"choose"});
    this.syncSession();
  },
  rememberGuide(){
    const s=this.data.session,bands=this.data.referenceBands,targetView=this.data.guideTargetView;
    if(s&&bands.length)setCrossViewGuide({sessionId:s.sessionId,targetView,sourceView:bands[0].sourceView,
      bands,offsetY:this.data.guideAdjustable?this.data.guideOffsetY:0});
    else clearCrossViewGuide(targetView);
  },
  backToGuideConfirm(){if(!this.data.guideConfirmMode)return;this.setData({guideStep:"confirm"});this.syncSession();},
  cancelGuideConfirm(){
    const s=this.data.session,origin=this.data.guideOriginView;
    const life=lives.get(this);if(life)life.sequence++;
    clearCrossViewGuide(this.data.guideTargetView);
    if(s&&s.currentView!==origin){
      annotationSession.dispatch(sessionToken(s),{type:"switch",view:origin});
    }
    this.setData({preparingView:false,guideConfirmMode:false,guideStep:"confirm",guideOffsetY:0});
    this.syncSession();
  },
  /** 阶段 3A：选择手动标注 → 保留对侧面全部标注，带着已确认的蓝色引导线进入目标面手动圈选 */
  chooseGuideManual(){
    const targetView=this.data.guideTargetView;
    const life=lives.get(this),s=this.data.session;
    if(!life?.active||!s||this.data.dialogOpen||this.data.infoOpen||this.data.preparingView||this.data.debugEnabled)return;
    this.rememberGuide();
    life.request++;matchingSession.cancelPending();
    let current=s;
    if(current.phase==="review"){
      const edited=annotationSession.dispatch(sessionToken(current),{type:"edit"});
      if(!edited.ok){this.setData({message:edited.message});return;}
      current=edited.session;
    }
    if(current.currentView!==targetView){
      const switched=annotationSession.dispatch(sessionToken(current),{type:"switch",view:targetView});
      if(!switched.ok){this.setData({message:switched.message});return;}
      current=switched.session;
    }
    if(!current.views[targetView].draft){
      const started=annotationSession.dispatch(sessionToken(current),{type:"start"});
      if(!started.ok){this.setData({message:started.message});return;}
    }
    this.setData({guideConfirmMode:false,guideStep:"confirm",resultMode:false,selected:"",scope:"",focusBounds:null,retainedViewport:null,isRegionZoomed:false});
    this.syncSession();
  },
  /** 阶段 3B：选择拍照或上传图片 → 保留对侧面全部标注与 crossViewGuide，跳至 ai-annotate 补充模式 */
  chooseGuideAI(){this.rememberGuide();this.openPhoto(this.data.guideTargetView);},
  addPhoto(){this.openPhoto(this.data.view);},
  openPhoto(targetView:ClinicalView){
    const life=lives.get(this);if(!life?.active||this.data.loading||this.data.openingPlacement||this.data.dialogOpen||this.data.infoOpen||this.data.preparingView||this.data.debugEnabled)return;
    if(this.data.session&&hasAnnotationDraft(this.data.session)){this.setData({message:"请先处理已有草稿，再添加照片"});return;}
    if(!canUseAI()){this.setData({message:"当前环境未开启图片辅助标注，请使用手动标注"});return;}
    this.setData({openingPlacement:true});
    wx.navigateTo({url:`/packages/clinical/pages/ai-annotate/ai-annotate?view=${targetView}&supplement=1`,
      fail:()=>{if(lives.get(this)===life&&life.active)this.setData({openingPlacement:false,message:"照片标注页未能打开，已有标注仍保留"});}});
  },
  async viewMatches() {
    const s=this.data.session,life=lives.get(this);
    if(!life?.active || !canMatchReference() || this.data.loading || this.data.dialogOpen || this.data.infoOpen || this.data.preparingView || this.data.debugEnabled || !s)return;
    if(s.phase!=="review" || BODY_VIEWS.some(view=>s.views[view]?.draft)){this.setData({message:"请先完成标注并处理未闭合草稿"});return;}
    if(!completedAnnotations(s).length)return;
    clearCrossViewGuide();
    this.setData({resultMode:true,guideConfirmMode:false,guideStep:"confirm",guideOffsetY:0,selected:"",isRegionZoomed:false});this.syncSession();
    if(matchingSession.refresh().status==="ready")return;
    const sequence=++life.request,started=Date.now(),work=matchingSession.calculate();this.syncSession();await work;
    if(lives.get(this)!==life || !life.active || sequence!==life.request)return;
    const response=matchingSession.refresh().response,timing=requestTiming();
    life.metrics={requestAndValidationMs:Date.now()-started,...(response && timing?.requestId===response.request_id?{networkMs:timing.networkMs}:{})};this.syncSession();
  },
  calculate() {return this.viewMatches();},
  chooseCandidate(e:WechatMiniprogram.TouchEvent) {
    this.syncSession();const id:unknown=e.currentTarget.dataset.id;
    if(this.data.matchStatus!=="ready" || !this.data.resultMode || !this.data.sceneReady || this.data.preparingView ||
       this.data.infoOpen || typeof id!=="string" || !this.data.candidates.some(c=>c.id===id))return;
    const nextSelected=this.data.selected===id?"":id;
    this.setData({selected:nextSelected});
    this.syncSession();
  },
  showAll() {this.syncSession();if(!this.data.matchingAllowed || !this.data.resultMode || this.data.infoOpen || this.data.preparingView)return;
    this.setData({selected:""});this.syncSession();},
  chooseScope(e:WechatMiniprogram.TouchEvent) {
    this.syncSession();const id:unknown=e.currentTarget.dataset.id;
    if(typeof id!=="string" || this.data.preparingView || this.data.infoOpen || !this.data.matchingAllowed || !this.data.resultMode ||
      (id!=="" && !this.data.scopes.some(scope=>scope.id===id)))return;
    this.setData({scope:id,selected:""});this.syncSession();
  },
  focusSelected() {
    this.syncSession();
    if(!this.data.matchingAllowed || this.data.infoOpen || this.data.preparingView)return;
    if(this.data.isRegionZoomed){this.fullBody();return;}
    if(this.data.selected && this.data.atlas){
      this.setData({focusBounds:atlasFocusBounds(this.data.atlas.regions),retainedViewport:null,isRegionZoomed:true});
      this.syncSession();
    }
  },
  onViewportChange(e:WechatMiniprogram.CustomEvent<{view:ClinicalView;modelId:string;modelVersion:string;viewport:ViewportTransform}>) {
    const life=lives.get(this),d=e.detail,m=getBodyModel(this.data.view);if(!life?.active||d.view!==this.data.view||d.modelId!==m.id||d.modelVersion!==m.version)return;
    const changed=life.viewportView!==d.view || JSON.stringify(life.viewport)!==JSON.stringify(d.viewport);
    life.viewport=d.viewport;life.viewportView=d.view;
    const zoomOutReset=this.data.isRegionZoomed && d.viewport.zoom<=1.05;
    if(changed || zoomOutReset){const height=this.data.stageHeight-44,labels=this.data.candidates;
      this.setData({leftRail:placeLabels(labels.filter(c=>screenSide(c.side,this.data.view)==="left"),height,d.viewport),
        rightRail:placeLabels(labels.filter(c=>screenSide(c.side,this.data.view)==="right"),height,d.viewport),
        ...(zoomOutReset?{isRegionZoomed:false,focusBounds:null}:{})});}
  },
  onSceneReady(e:WechatMiniprogram.CustomEvent<{sceneId:number;view:ClinicalView}>) {
    const life=lives.get(this);
    if(life?.active && e.detail.sceneId===this.data.sceneId && e.detail.view===this.data.view){
      life.canvasRetryScene=-1;
      this.setData({sceneReady:true,renderError:false,...(this.data.message==="画布正在自动恢复…"?{message:""}:{})});
    }
  },
  onRenderError(e?:WechatMiniprogram.CustomEvent<{code?:string;sceneId?:number;view?:ClinicalView}>) {
    const life=lives.get(this),detail=e?.detail;
    if(!life?.active)return;
    // A queued failure from the previous matching scene must not blank the new
    // result. Canvas errors did not carry scene identity before this recovery
    // path was added, so legacy calls without a scene ID remain accepted.
    if((detail?.sceneId!==undefined && detail.sceneId!==this.data.sceneId) ||
      (detail?.view!==undefined && detail.view!==this.data.view))return;
    if(life.canvasRetryScene!==this.data.sceneId){
      life.canvasRetryScene=this.data.sceneId;
      this.setData({renderError:false,sceneReady:false,message:"画布正在自动恢复…"});
      wx.nextTick(()=>{
        if(lives.get(this)!==life || !life.active || life.canvasRetryScene!==this.data.sceneId)return;
        const canvas=typeof this.selectComponent==="function"?this.selectComponent("#work-canvas"):null;
        canvas?.refreshCanvas?.();
      });
      return;
    }
    this.setData({renderError:true,sceneReady:false,message:""});
  },
  onRenderStats(e:WechatMiniprogram.CustomEvent<Record<string,unknown>>) {
    const life=lives.get(this);if(!life?.active || e.detail.sceneId!==this.data.sceneId)return;
    // 说明关闭会恢复原生Canvas；同一场景的恢复重绘不能覆盖刚完成的过渡耗时。
    if(life.metrics?.sceneId===e.detail.sceneId && life.metrics.width===e.detail.width && life.metrics.height===e.detail.height)return;
    life.metrics={...life.metrics,...e.detail};if(this.data.infoOpen)this.updatePerformance();
  },
  updatePerformance() {const m=lives.get(this)?.metrics;this.setData({performanceText:m?JSON.stringify(m):"尚无本次绘制记录"});},
  openInfo() {this.setData({infoOpen:true,detailsMessage:""});this.updatePerformance();},
  closeInfo() {this.setData({infoOpen:false});},
  swallow() {},
  toggleMotion(e:WechatMiniprogram.CustomEvent<{value:boolean}>) {this.setData({motionEnabled:!e.detail.value});this.syncSession();},
  copySource(e:WechatMiniprogram.TouchEvent) {
    const urls:Record<string,string>={source:this.data.source.sourceUrl,backSource:"https://commons.wikimedia.org/wiki/File:Dermatomes_labeled,_male_back_3d-shaded.svg",license:"https://creativecommons.org/licenses/by-sa/4.0/",body:"https://commons.wikimedia.org/wiki/File:Human_body_with_blank_labels.svg",bodyLicense:"https://creativecommons.org/publicdomain/zero/1.0/"};
    const key=e.currentTarget.dataset.id,url=urls[key];if(!url)return;
    wx.setClipboardData({data:url,success:()=>this.setData({detailsMessage:"链接已复制，可粘贴到浏览器访问"}),fail:()=>this.setData({detailsMessage:"复制失败，可长按说明中的地址复制"})});
  },

  backToSelection() {
    const navigate=()=>{
      const pages=typeof getCurrentPages==="function"?getCurrentPages():[];
      let index=-1;for(let i=pages.length-2;i>=0;i--)if(pages[i].route==="pages/select/select"){index=i;break;}
      if(pages.length && index<0){wx.redirectTo({url:"/pages/select/select"});return;}
      wx.navigateBack({delta:index<0?1:pages.length-1-index,fail:()=>wx.redirectTo({url:"/pages/select/select"})});
    };
    if(this.data.dialogOpen)return;
    if(this.data.pointCount)this.ask(["保留草稿并返回选择页","放弃当前草稿后返回","继续编辑"],(index,token)=>{
      if(index===0)navigate();
      else if(index===1){const result=annotationSession.dispatch(token,{type:"cancel"});
        if(result.ok)navigate();else this.setData({message:result.message});}
    });else navigate();
  },
  toggleDebug(event:WechatMiniprogram.CustomEvent<{value:boolean}>) {
    if(!canUseDeveloperTools())return;
    if(!this.data.dialogOpen)this.setData({debugEnabled:event.detail.value,debugText:"",layoutRevision:this.data.layoutRevision+1});
  },
  onDebugProbe(event:WechatMiniprogram.CustomEvent<DebugProbe>) {
    const p=event.detail,s=this.data.session;
    if(!this.data.debugEnabled || this.data.dialogOpen || !s || p.view!==s.currentView ||
      p.modelId!==sessionToken(s).basis.templateId || p.modelVersion!==sessionToken(s).basis.templateVersion)return;
    this.setData({debugText:p.normalized?`标准坐标 ${p.normalized.x.toFixed(4)} / ${p.normalized.y.toFixed(4)}`:
      p.status==="unavailable"?"画布正在更新，请重试":"该位置不在人体内"});
  },
});
