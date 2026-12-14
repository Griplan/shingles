const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const load=file=>require(path.join(process.env.DERMATOME_BUILD_DIR,file));
const formal=require('./formal-auth-fixtures.cjs');
const {AnnotationSessionStore,annotationSession,sessionToken}=load('state/annotation-session.js');
const {PlacementSessionStore,placementSession}=load('packages/clinical/state/placement-session.js');
const {MatchingSessionStore,matchingSession,responseForView}=load('packages/clinical/state/matching-session.js');
const {LATERAL_IDENTITY}=load('data/lateral-body.generated.js');
const {LATERAL_REGIONS}=load('packages/clinical/data/lateral-atlas.generated.js');
const {ATLAS_REGIONS}=load('packages/clinical/data/atlas.generated.js');
const {parseLateralMetadata}=load('packages/clinical/data/lateral-metadata.js');
const {drawVisualGuides}=load('components/body-canvas/visual-guide-render.js');
const {getBodyModel}=load('data/clinical-body-models.js');
const {fitViewport,focusViewport,panViewport}=load('utils/coordinate.js');
const {extractOppositeHeightBands,drawHeightReferenceBands,referenceBandsFor}=load('utils/cross-view-reference.js');
const {syntheticPhoto}=require('./placement-fixtures.cjs');

const left='left_lateral_torso',right='right_lateral_torso';
const atlasFile=name=>JSON.parse(fs.readFileSync(path.join(__dirname,'../../data/atlas/lateral-v2.1-draft',name+'.json')));
const registration=atlasFile('registration');
const metadata={
 identity:LATERAL_IDENTITY,manifest:atlasFile('manifest'),visual_guides:atlasFile('visual_guides'),
 surface_scale:registration.surface_scale,body_y_mapping:registration.body_y_mapping,cross_view_alignment:registration.cross_view_alignment,
};
const event=view=>({currentTarget:{dataset:{view}}});
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const frontBackTriangle=[[.48,.30],[.52,.30],[.50,.33]];
const sideTriangle=[[.47,.46],[.54,.46],[.51,.54]];
function act(store,action){
 const r=store.dispatch(sessionToken(store.snapshot()),action);
 assert.ok(r.ok,r.message);
 return r.session;
}
function draw(store){
 if(!store.snapshot().views[store.snapshot().currentView].draft)act(store,{type:'start'});
 const view=store.snapshot().currentView;
 for(const [x,y] of (view===left||view===right?sideTriangle:frontBackTriangle))act(store,{type:'add',point:{x,y}});
 act(store,{type:'close'});
}
function reply(req) {
 const side=req.identity.atlas_id===LATERAL_IDENTITY.atlas_id,regions=side?LATERAL_REGIONS:ATLAS_REGIONS;
 const coverage=(view,ids)=>{
  const r=regions.find(region=>region.view===view);
  const regionIds=regions.filter(a=>a.view===view && a.partitionType===r.partitionType && a.labelId===r.labelId && a.side===r.side).map(a=>a.id);
  return {view,lesion_ids:ids,annotation_area:.01,covered_area:.01,uncovered_area:0,covered_ratio:1,uncovered_ratio:0,coverage_status:'full',
   ...(side?{common_canvas_area:.01*metadata.surface_scale}:{}),
   candidates:[{view,candidate_id:r.id,region_ids:regionIds,partition_type:r.partitionType,label:r.labelId,display_name:r.displayName||r.labelId,
    side:r.side,intersection_area:.01,lesion_coverage_ratio:1}]};
 };
 const views=[...new Set(req.lesions.map(l=>l.view))];
 return {request_id:req.request_id,annotation_revision:req.annotation_revision,identity:req.identity,
  method:'manual_annotation_reference_geometry',area_unit:'normalized_template_area',
  source:{preview:true,medical_review_status:'pending',attribution:'Synthetic test',coverage_note:'Synthetic test',
   ...(side?{atlas_type:'SCHEMATIC',review_status:'NOT_MEDICALLY_VALIDATED',intended_use:'INTERACTIVE_SIMULATION',
    source_type:'ARTIFICIALLY_CONSTRUCTED',disclaimer:'Synthetic test'}:{})},warnings:[],
  lesions:req.lesions.map(l=>coverage(l.view,[l.id])),views:views.map(v=>coverage(v,req.lesions.filter(l=>l.view===v).map(l=>l.id)))};
}
const pagesByTest=new WeakMap();
function openPage(t,name){
 if(!pagesByTest.has(t)){
  const original={Page:global.Page,wx:global.wx,getCurrentPages:global.getCurrentPages},pages=[];
  pagesByTest.set(t,pages);
  t.after(()=>{
   try{
    for(const page of pages.reverse())page.onUnload();
    placementSession.clear();annotationSession.reset();matchingSession.refresh();
   }finally{
    for(const [key,value] of Object.entries(original)){if(value===undefined)delete global[key];else global[key]=value;}
   }
  });
 }
 const requests=[],routes=[];
 let definition;
 global.Page=d=>{definition=d;};
 const file=`packages/clinical/pages/${name}/${name}.js`;
 delete require.cache[require.resolve(path.join(process.env.DERMATOME_BUILD_DIR,file))];
 load(file);
 global.getCurrentPages=()=>[];
 global.wx={
  getAccountInfoSync:()=>({miniProgram:{envVersion:'develop'}}),getSystemInfoSync:()=>({platform:'devtools'}),
  getWindowInfo:()=>({windowWidth:375,windowHeight:700}),login:formal.login,nextTick:fn=>queueMicrotask(fn),
  enableAlertBeforeUnload(){},disableAlertBeforeUnload(){},showToast(){},
  redirectTo:o=>routes.push(o.url),navigateTo:o=>routes.push(o.url),navigateBack:o=>routes.push(o.delta),
  request:formal.wrapRequest(o=>{
   requests.push(o);
   const data=o.url.endsWith('/atlas/lateral-v2.1')?metadata:o.url.endsWith('/body-intersection')?
    {method:'body_intersection_v1',status:'outside',source_area:.1,intersection_area:0,outside_area:.1,outside_area_ratio:1,geometry:null}:reply(o.data);
   o.success({statusCode:200,data});
  }),
 };
 const p={data:structuredClone(definition.data),setData(patch,cb){Object.assign(this.data,patch);cb?.();},
  createSelectorQuery:()=>({select(){return this;},fields(){return this;},exec(cb){cb([{width:370,height:420}]);}}),
  selectComponent:()=>null};
 for(const [key,value] of Object.entries(definition))if(typeof value==='function')p[key]=value.bind(p);
 pagesByTest.get(t).push(p);
 return {p,requests,routes};
}
test('packaged lateral body and atlas match the published per-side geometry and identity',()=>{
 const body=atlasFile('lateral_torso-body');
 for(const view of [left,right]){
  const model=getBodyModel(view),published=atlasFile(view);
  assert.equal(model.view,view);
  assert.equal(model.id,body.templateId);
  assert.equal(model.geometryId,body.geometryId);
  assert.equal(model.logicalHeight,published.logicalHeight);
  assert.deepEqual(model.hitOutline,body.views[view].geometry.coordinates[0][0].map(([x,y])=>({x:x*model.logicalWidth,y:y*model.logicalHeight})));
  assert.deepEqual(LATERAL_REGIONS.filter(r=>r.view===view).map(r=>[r.id,r.geometry]),
   published.regions.map(r=>[r.id,r.polygonGeometry]));
 }
});
test('placement restores each view draft independently and only confirms the chosen plane',()=>{
 const annotations=new AnnotationSessionStore(),store=new PlacementSessionStore(annotations);
 const opened=store.open(syntheticPhoto(100,true),'front',null,()=>true);
 assert.ok(opened.ok,opened.message);
 const id=opened.draft.id,owner=store.acquire(id);
 const front={...opened.draft.transform,scale:.75,rotationDegrees:12};
 assert.ok(store.update(id,owner,front,true).ok);
 const l=store.switchView(id,owner,left);
 assert.ok(l.ok,l.message);
 const leftTransform={...l.draft.transform,scale:.6,rotationDegrees:-8};
 assert.ok(store.update(id,owner,leftTransform,true).ok);
 assert.equal(store.switchView(id,owner,right).draft.transform.target.view,right);
 assert.deepEqual(store.switchView(id,owner,'front').draft.transform,front);
 assert.deepEqual(store.switchView(id,owner,left).draft.transform,leftTransform);
 assert.ok(store.confirm(id,owner).ok);
 assert.equal(annotations.snapshot().views[left].completed[0].view,left);
 assert.equal(annotations.snapshot().views.front.completed.length,0);
 assert.equal(annotations.snapshot().views[right].completed.length,0);
});
function placePhoto(t,view,id=view){
 const {p,routes,requests}=openPage(t,'placement');
 const source=syntheticPhoto(100,true);
 Object.assign(source,{session_id:`session-${id}`,photo_id:`photo-${id}`,result_id:`result-${id}`});
 const draft=placementSession.open(source,view,null,()=>true);
 assert.ok(draft.ok,draft.message);
 assert.ok(placementSession.detachSource(draft.draft.id).ok);
 p.onLoad({draftId:draft.draft.id});
 p.onOverlayReady({detail:{key:p.data.interactionKey,revision:p.data.revision,viewport:p.data.viewport,ready:true}});
 assert.equal(p.data.overlayReady,true);
 return {p,routes,requests,source};
}
async function firstResult(t,initial){
 const placed=placePhoto(t,initial);
 await placed.p.confirmPosition();
 assert.match(placed.routes.at(-1),/result=1$/);
 assert.deepEqual(placed.requests.filter(o=>o.url.endsWith('/evaluate')).map(o=>o.data.lesions.map(l=>l.view)),[[initial]]);
 const session=annotationSession.snapshot();
 const result=openPage(t,'annotate');
 result.p.onLoad({sessionId:session.sessionId,result:'1'});
 result.p.onShow();
 assert.equal(result.p.data.matchStatus,'ready');
 assert.equal(result.p.data.view,initial);
 assert.deepEqual(result.p.data.layer.completed,session.views[initial].completed);
 return result;
}
for(const [initial,target,labels] of [
 ['front','back',['背面','侧面']],['front',left,['背面','侧面']],['back',right,['正面','侧面']],['back','front',['正面','侧面']],
 [left,'front',['正面','背面','右侧腰腹']],[right,'back',['正面','背面','左侧腰腹']],
]){
 test(`result on ${initial} supplements ${target} with a new photo and updates both results`,async t=>{
  const {p,routes}=await firstResult(t,initial);
  const saved=p.data.session.views[initial].completed[0],sid=p.data.sessionId;
  assert.deepEqual(p.data.supplementTargets.map(o=>o.label),labels);
  await p.openSupplementSheet(event(target===right?left:target));
  if(target===right)p.switchView(event(right));
  await flush();
  assert.equal(p.data.view,target);
  assert.equal(p.data.guideTargetView,target);
  assert.equal(p.data.guideConfirmMode,true);
  assert.ok(p.data.referenceBands.length>0);
  assert.equal(p.data.guideAdjustable,true);
  const adjustable=p.data.guideAdjustable;
  if(adjustable){
   const before=p.data.referenceBands[0].minY;
   p.nudgeGuideDown();
   near(p.data.referenceBands[0].minY,Math.min(.99,before+.015));
   p.confirmGuideHeight();
  }
  const bands=p.data.referenceBands;
  p.chooseGuideAI();
  assert.match(routes[0],new RegExp('/ai-annotate\\?view='+target+'&supplement=1$'));
  p.onHide();
  const supplement=placePhoto(t,target);
  await flush();
  assert.deepEqual(supplement.p.data.referenceBands,bands);
  global.getCurrentPages=()=>['annotate','ai-annotate','placement'].map(n=>({route:`packages/clinical/pages/${n}/${n}`}));
  await supplement.p.confirmPosition();
  assert.deepEqual(supplement.routes,[2]);
  p.onShow();
  assert.equal(p.data.sessionId,sid);
  assert.equal(p.data.guideConfirmMode,false);
  assert.equal(p.data.matchStatus,'ready');
  assert.equal(p.data.view,target);
  assert.equal(p.data.hasCoverage,true);
  assert.equal(p.data.layer.completed[0].source.photo.photo_id,supplement.source.photo_id);
  p.switchView(event(initial));
  assert.equal(p.data.layer.completed[0],saved);
  assert.equal(p.data.hasCoverage,true);
  assert.ok(p.data.candidates.length);
 });
}
test('side selector, cancel and manual supplement keep the original result and independently fill the missing side',async t=>{
 const {p}=await firstResult(t,'front');
 const original=p.data.session.views.front.completed[0],cached=matchingSession.refresh().response;
 await p.openSupplementSheet(event(left));
 p.switchView(event(right));
 await flush();
 assert.equal(p.data.guideTargetLabel,'右侧腰腹');
 p.cancelGuideConfirm();
 assert.equal(p.data.view,'front');
 assert.equal(p.data.resultMode,true);
 assert.equal(matchingSession.refresh().response,cached);
 assert.equal(p.data.layer.completed[0],original);
 await p.openSupplementSheet(event(right));
 await flush();
 assert.equal(p.data.view,right);
 assert.ok(p.data.referenceBands.length);
 assert.equal(p.data.referenceBands[0].sourceView,'front');
 p.chooseGuideManual();
 assert.equal(p.data.mode,'draw');
 assert.equal(p.data.referenceBands[0].sourceView,'front');
 for(const [x,y] of sideTriangle)p.onAnnotationPoint({detail:{...sessionToken(p.data.session),status:'valid',normalized:{x,y}}});
 p.closePolygon();
 await p.finish();
 assert.equal(p.data.matchStatus,'ready');
 assert.equal(p.data.layer.completed.length,1);
 assert.deepEqual(p.data.supplementTargets.map(o=>o.view),['back',left]);
 p.switchView(event('front'));
 assert.equal(p.data.layer.completed[0],original);
 assert.deepEqual(p.data.supplementTargets.map(o=>o.view),['back',left]);
 p.switchView(event(left));
 assert.equal(p.data.completedCount,0);
 await p.openCurrentViewGuide();
 assert.equal(p.data.guideTargetView,left);
 assert.equal(p.data.guideConfirmMode,true);
 p.chooseGuideManual();
 assert.equal(p.data.mode,'draw');
 const savedRight=p.data.session.views[right].completed[0];
 for(const [x,y] of sideTriangle)p.onAnnotationPoint({detail:{...sessionToken(p.data.session),status:'valid',normalized:{x,y}}});
 p.closePolygon();
 await p.finish();
 assert.equal(p.data.hasCoverage,true);
 assert.equal(p.data.layer.completed[0].view,left);
 p.switchView(event(right));
 assert.equal(p.data.layer.completed[0],savedRight);
 assert.equal(p.data.hasCoverage,true);
 p.switchView(event('front'));
 assert.equal(p.data.layer.completed[0],original);
 assert.deepEqual(p.data.supplementTargets.map(o=>o.view),['back']);
});
test('manual editor preserves a front draft while switching across both lateral orientations',async t=>{
 const {p}=openPage(t,'annotate');
 const {session}=annotationSession.open('front',null);
 act(annotationSession,{type:'add',point:{x:.5,y:.46}});
 const draft=annotationSession.snapshot().views.front.draft;
 p.onLoad({sessionId:session.sessionId});
 p.switchView(event('lateral'));assert.equal(p.data.view,left);
 p.switchView(event(right));assert.equal(p.data.view,right);
 p.switchView(event('back'));p.switchView(event('lateral'));assert.equal(p.data.view,right);
 p.switchView(event('front'));
 assert.equal(p.data.pointCount,1);
 assert.deepEqual(p.data.session.views.front.draft,draft);
 assert.deepEqual(p.data.visualGuides,[]);
 await flush();
 assert.deepEqual(p.data.visualGuides,[],'late lateral data cannot repaint front');
});
test('guide metadata projects real extension points and landmarks, with missing and invalid layers ignored',()=>{
 const side=parseLateralMetadata(metadata);
 assert.equal(side.pendingReview,true);
 assert.equal(side.cross_view_alignment.back.mode,'dermatome_id');
 assert.equal(side.body_y_mapping.scale,registration.body_y_mapping.scale);
 assert.deepEqual(side.guides[left],metadata.visual_guides.views[left]);
 const noGuides=parseLateralMetadata({...metadata,manifest:{medicalReviewStatus:'reviewed'},visual_guides:undefined});
 assert.equal(noGuides.pendingReview,false);
 assert.deepEqual(Object.values(noGuides.guides),[[],[]]);
 const operations=[];
 const ctx={
  save(){},restore(){},setLineDash(v){operations.push(['dash',...v]);},beginPath(){},stroke(){},
  moveTo(x,y){operations.push(['move',x,y]);},lineTo(x,y){operations.push(['line',x,y]);},
  measureText(){return {width:20};},fillText(label){operations.push(['text',label]);},
 };
 const vp=fitViewport(300,400,getBodyModel(left));
 drawVisualGuides(ctx,vp,side.guides[left]);
 const extension=side.guides[left][0].points[1];
 assert.ok(extension[1]<0);
 assert.deepEqual(operations[2],['line',vp.offsetX+extension[0]*(vp.logicalWidth*vp.scale),vp.offsetY+extension[1]*(vp.logicalHeight*vp.scale)]);
 assert.ok(operations.some(op=>op[0]==='text'&&op[1]==='脐水平'));
 operations.length=0;
 drawVisualGuides(ctx,vp,[]);
 assert.deepEqual(operations,[]);
});
test('placement metadata toggle does not change transforms, geometry or body intersection input',async t=>{
 const {p,requests}=openPage(t,'placement');
 const draft=placementSession.open(syntheticPhoto(100,true),left,null,()=>true);
 assert.ok(draft.ok,draft.message);
 p.onLoad({draftId:draft.draft.id});await flush();
 assert.equal(p.data.showVisualGuides,true);
 assert.equal(p.data.visualGuides.length,6);
 const before=placementSession.read(draft.draft.id).draft;
 await p.useBodyIntersection();
 p.toggleVisualGuides();assert.equal(p.data.showVisualGuides,false);
 assert.equal(placementSession.read(draft.draft.id).draft,before);
 await p.useBodyIntersection();
 const clips=requests.filter(r=>r.url.endsWith('/body-intersection')).map(r=>r.data);
 assert.equal(clips.length,2);
 assert.deepEqual(clips[0],clips[1]);
 assert.equal(clips[0].view,left);
 assert.deepEqual(clips[0].geometry,before.rawGeometry);
 p.toggleVisualGuides();assert.equal(p.data.showVisualGuides,true);
 await p.chooseView('back');
 assert.equal(p.data.isLateral,false);
 assert.deepEqual(p.data.visualGuides,[]);
});
test('results submit two real identity groups and reuse one canvas for all four views',async t=>{
 const {p,requests}=openPage(t,'annotate');
 const {session}=annotationSession.open('front',null);
 for(const view of ['front','back',left,right]){
  act(annotationSession,{type:'switch',view});
  draw(annotationSession);
 }
 act(annotationSession,{type:'review'});
 p.onLoad({sessionId:session.sessionId});
 await p.calculate();
 assert.equal(p.data.matchStatus,'ready',p.data.matchMessage);
 const evals=requests.filter(r=>r.url.endsWith('/evaluate')).map(r=>r.data);
 assert.deepEqual(evals.map(e=>e.lesions.map(l=>l.view)),[['front','back'],[left,right]]);
 assert.deepEqual(evals[1].identity,LATERAL_IDENTITY);
 for(const e of evals)assert.doesNotMatch(JSON.stringify(e),/visual_guides|cross_view_alignment/);
 for(const [requested,expected] of [['front','front'],['back','back'],['lateral',right],[left,left],[right,right]]){
  p.switchView(event(requested));
  assert.equal(p.data.view,expected);
  assert.equal(p.data.atlas.view,expected);
  assert.deepEqual(p.data.layer.completed.map(l=>l.view),[expected]);
  assert.ok(p.data.atlas.regions.every(r=>r.view===expected));
 }
 const store=new MatchingSessionStore(()=>annotationSession.snapshot(),async r=>reply(r));
 await store.calculate();
 assert.equal(responseForView(store.refresh(),left).identity.atlas_id,LATERAL_IDENTITY.atlas_id);
 assert.equal(responseForView(store.refresh(),'front').identity.atlas_id,evals[0].identity.atlas_id);
});

test('each confirmed photo immediately matches every saved view in the same session',async t=>{
 const old=new Map();
 let sid;
 for(const [index,view] of ['front','back',left,right].entries()){
  const {p,requests,routes,source}=placePhoto(t,view);
  await flush();
  if(view===left)assert.equal(p.data.referenceBands[0].sourceView,'back','back shares whole-body vertical axis with lateral');
  if(view===right)assert.equal(p.data.referenceBands[0].sourceView,'back','left does not imply a right-side match');
  await p.confirmPosition();
  const s=annotationSession.snapshot();
  sid??=s.sessionId;
  assert.equal(s.sessionId,sid);
  const evaluated=requests.filter(o=>o.url.endsWith('/evaluate')).map(o=>o.data);
  assert.deepEqual(evaluated.flatMap(e=>e.lesions.map(l=>l.view)),['front','back',left,right].slice(0,index+1));
  assert.match(routes.at(-1),/result=1$/);
  for(const [savedView,annotation] of old)assert.equal(s.views[savedView].completed[0],annotation);
  const annotation=s.views[view].completed[0];
  assert.equal(annotation.view,view);
  assert.equal(annotation.source.photo.session_id,source.session_id);
  assert.equal(annotation.source.transform.target.view,view);
  old.set(view,annotation);
  if(index===3){
   const result=openPage(t,'annotate').p;
   result.onLoad({sessionId:sid,result:'1'});
   for(const v of ['front','back',left,right]){result.switchView(event(v));assert.deepEqual(result.data.supplementTargets,[]);}
   assert.equal(new Set([...old.values()].map(a=>a.source.photo.session_id)).size,4);
   assert.deepEqual(evaluated.map(e=>e.lesions.map(l=>l.view)),[['front','back'],[left,right]]);
   assert.deepEqual(evaluated.flatMap(e=>e.lesions.map(l=>l.id)),[...old.values()].map(a=>a.id));
   assert.match(routes.at(-1),/result=1$/);
  }
 }
});

test('single side can finish directly and re-editing preserves its annotation ID',async t=>{
 const {p,requests}=placePhoto(t,left);
 await p.confirmPosition();
 const saved=annotationSession.snapshot().views[left].completed[0];
 assert.deepEqual(requests.filter(o=>o.url.endsWith('/evaluate')).map(o=>o.data.lesions.map(l=>l.view)),[[left]]);
 const editor=openPage(t,'placement').p;
 const edit=placementSession.edit(saved.id);
 assert.ok(edit.ok,edit.message);
 editor.onLoad({draftId:edit.draft.id});
 editor.angleChanged({detail:{value:12}});
 editor.onOverlayReady({detail:{key:editor.data.interactionKey,revision:editor.data.revision,viewport:editor.data.viewport,ready:true}});
 await editor.confirmPosition();
 const s=annotationSession.snapshot(),updated=s.views[left].completed[0];
 assert.equal(s.views[left].completed.length,1);
 assert.equal(updated.id,saved.id);
 assert.ok(updated.confirmedRevision>saved.confirmedRevision);
 assert.notDeepEqual(updated.geometry,saved.geometry);
 assert.equal(matchingSession.refresh().status,'ready');
 assert.deepEqual(responseForView(matchingSession.refresh(),left).views[0].lesion_ids,[saved.id]);
});

function heightFixture(entries){
 const views=Object.fromEntries(['front','back',left,right].map(view=>[view,{completed:[],draft:null}]));
 for(const [view,id,min,max,confirmedRevision] of entries){
  views[view].completed.push({view,id,confirmedRevision,ring:[{x:.5,y:min},{x:.6,y:max},{x:.5,y:min}]});
 }
 return {sessionId:'height-test',views};
}
function near(measured,expected){assert.ok(Math.abs(measured-expected)<1e-12,`${measured} vs ${expected}`);}
const mapping=registration.body_y_mapping;
test('height lines use the published inverse and forward mapping with clipping across front and back',()=>{
 const bounds=[mapping.offset,mapping.offset+mapping.scale];
 const f=heightFixture([['front','below',.65,.85,9],['front','clip',.2,.35,5],['front','middle',.36,.42,4],['back','old-back',.31,.45,2]]);
 const bands=extractOppositeHeightBands(f,left,0,mapping);
 assert.deepEqual(bands.map(b=>[b.id,b.sourceView]),[['clip','front'],['middle','front']]);
 assert.equal(bands[0].minY,0);
 near(bands[0].maxY,(.35-bounds[0])/mapping.scale);
 near(bands[1].minY,(.36-bounds[0])/mapping.scale);
 assert.equal(extractOppositeHeightBands(f,left,0,mapping),bands,'immutable snapshots reuse the cached group');
 assert.deepEqual(extractOppositeHeightBands(f,left),[]);
 const backRecent=heightFixture([['front','clip',.2,.35,5],['back','recent-back',.31,.45,10]]);
 const backBands=extractOppositeHeightBands(backRecent,left,0,mapping);
 assert.deepEqual(backBands.map(b=>[b.id,b.sourceView]),[['recent-back','back']]);
 near(backBands[0].minY,(.31-bounds[0])/mapping.scale);
 near(backBands[0].maxY,(.45-bounds[0])/mapping.scale);
 const beyond=heightFixture([['front','outside',bounds[1]+.01,.9,1]]);
 assert.deepEqual(extractOppositeHeightBands(beyond,left,0,mapping),[]);
 const atEdge=heightFixture([['front','edge',.1,bounds[0],1]]);
 assert.deepEqual(extractOppositeHeightBands(atEdge,left,0,mapping),[]);
 const other=heightFixture([[left,'old-left',.2,.4,3],['back','old-back',.3,.4,2],[right,'right',.5,.8,6]]);
 const chosen=extractOppositeHeightBands(other,'front',0,mapping);
 assert.deepEqual(chosen.map(b=>b.id),['right']);
 near(chosen[0].minY,bounds[0]+.5*mapping.scale);
 near(chosen[0].maxY,bounds[0]+.8*mapping.scale);
 assert.deepEqual(extractOppositeHeightBands(other,right,0,mapping).map(b=>b.id),['old-back']);
 const onlySides=heightFixture([[left,'only-left',.2,.4,3]]);
 assert.deepEqual(extractOppositeHeightBands(onlySides,right,0,mapping),[]);
 const changed={...other,views:{...other.views,[left]:{completed:[{...other.views[left].completed[0],confirmedRevision:7}]}}};
 assert.equal(referenceBandsFor(changed,'front',mapping)[0].sourceView,left);
});

test('height line positions follow the viewport and preserve the full-body manual offset',()=>{
 const session=heightFixture([['front','source',.30,.34,1]]);
 const [band]=extractOppositeHeightBands(session,'back',.015);
 near(band.minY,.315);near(band.maxY,.355);
 const model=getBodyModel('back'),base=fitViewport(360,420,model),zoom=focusViewport(base,{x:.30,y:.2,width:.4,height:.45});
 const views=[base,zoom,panViewport(zoom,10,16)];
 const lines=[];
 const ctx={save(){},restore(){},setLineDash(){},beginPath(){},fillRect(){},stroke(){},fillText(){},
  moveTo(x,y){lines.push(y);},lineTo(){}};
 for(const viewport of views){
  lines.length=0;drawHeightReferenceBands(ctx,viewport,model,[band]);
  assert.equal(lines.length,2);
  near(lines[0],viewport.offsetY+band.minY*model.logicalHeight*viewport.scale);
  near(lines[1],viewport.offsetY+band.maxY*model.logicalHeight*viewport.scale);
 }
});

test('a front supplement projects the latest confirmed lateral geometry while photo drag leaves its guide fixed',async t=>{
 const source=placePhoto(t,left).p;
 await source.confirmPosition();
 const saved=annotationSession.snapshot().views[left].completed[0];
 const target=placePhoto(t,'front').p;
 await flush();
 const bands=target.data.referenceBands;
 assert.equal(bands.length,1);
 assert.equal(bands[0].sourceView,left);
 const allY=saved.geometry.coordinates.flatMap(poly=>poly[0].map(point=>point.y));
 near(bands[0].minY,mapping.offset+mapping.scale*Math.min(...allY));
 const moved={...target.data.transform,translation:{x:target.data.transform.translation.x+.01,y:.50}};
 target.update(moved,true);
 assert.deepEqual(target.data.referenceBands,bands);
 target.toggleHeightGuide();
 assert.equal(target.data.showHeightGuide,false);
 assert.deepEqual(placementSession.read(target.data.draftId).draft.transform,moved);
 assert.equal(annotationSession.snapshot().views[left].completed[0],saved);
});

test('landmark labels sit beyond the outer end of the tick, never over the torso or lesion', () => {
  const side = parseLateralMetadata(metadata);
  const placed = [];
  const ctx = {
    save() {}, restore() {}, setLineDash() {}, beginPath() {}, stroke() {}, moveTo() {}, lineTo() {},
    measureText() { return { width: 24 }; },
    fillText(label, x, y) { placed.push({ label, x, y, font: ctx.font, fill: ctx.fillStyle }); },
  };
  for (const view of [left, right]) {
    placed.length = 0;
    const vp = fitViewport(360, 420, getBodyModel(view));
    drawVisualGuides(ctx, vp, side.guides[view]);
    const w = vp.logicalWidth * vp.scale;
    assert.deepEqual(placed.map(p => p.label).sort(), ['脐水平', '胸部前缘', '髂嵴／腰线'].sort());
    for (const p of placed) {
      const guide = side.guides[view].find(g => g.style === 'landmark' && ({ nipple_line: '胸部前缘', umbilicus_level: '脐水平', iliac_crest_waist: '髂嵴／腰线' })[g.id] === p.label);
      const first = guide.points[0], last = guide.points[guide.points.length - 1];
      const startX = vp.offsetX + first[0] * w, endX = vp.offsetX + last[0] * w;
      const outward = last[0] < first[0] ? -1 : 1;
      // Text box [x, x+24] must not intersect the tick's skin-side start.
      if (outward < 0) assert.ok(p.x + 24 <= startX, `${view} ${p.label}`);
      else assert.ok(p.x >= startX, `${view} ${p.label}`);
      assert.ok(p.x >= 2 && p.x + 24 <= vp.viewportWidth - 2);
      assert.equal(p.font, '9px sans-serif');
      assert.match(p.fill, /^rgba\(/);
      void endX;
    }
  }
});
