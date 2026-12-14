import {apiBaseUrl} from "../config/api";
import {AI_CONFIG,canUseAI} from "../config/ai";
import {onlineHeaders,invalidateOnlineAccess} from "./online-access";
import {PhotoTransport,PhotoSession,PhotoResult,PhotoPrompts,ConfirmedPhoto,EditedCandidate,PhotoPrewarm} from "../types/ai";
const ERRORS:Record<string,string>={AI_DISABLED:"当前版本暂未开放图片辅助标注",AI_UNAVAILABLE:"图片处理服务尚未就绪，仍可返回手动标注",
 TRIAL_ACCESS_REQUIRED:"测试连接已失效，请重试",ACCESS_UNAVAILABLE:"当前测试服务暂不可用，请稍后重试",
 ACCESS_DENIED:"测试连接未完成，请重试",ACCESS_CAPACITY:"当前测试会话已满，请稍后重试",
 INVITATION_INVALID:"测试邀请码无效或已过期，请重新获取",PUBLIC_TEST_DISABLED:"当前测试服务暂不可用",
 RATE_LIMITED:"操作过于频繁，请稍后重试",SERVICE_UNAVAILABLE:"图片处理服务暂时停用，请稍后重试或返回手动标注",
 AI_SESSION_GONE:"照片已过期，请重新上传",AI_BUSY:"当前处理较忙，请稍后重试",AI_CAPACITY:"临时照片会话已满，请稍后重试",
 AI_TIMEOUT:"轮廓提取超时，可重试或改用手动标注",STALE_RESULT:"结果已失效，请重新提取",PHOTO_MISMATCH:"照片已更换，请重新提取",
 PHOTO_EXISTS:"请为新照片重新开始标注",ASSET_NOT_FOUND:"预览图片已失效，请重新提取",
 IMAGE_TOO_LARGE:"服务器拒绝了照片大小，请重新选择或裁剪后重试",INVALID_DIMENSIONS:"服务器不支持该照片尺寸，请重新选择或裁剪后重试",
 UNSUPPORTED_FORMAT:"请使用静态JPEG、PNG或WebP图片",INVALID_IMAGE:"照片损坏或格式不支持，请更换照片",
 AI_IMAGE_TOO_LARGE:"服务器拒绝了照片大小，请重新选择或裁剪后重试",AI_IMAGE_INVALID:"照片损坏或格式不支持，请更换照片",
 AI_SESSION_EXPIRED:"照片已过期，请重新上传",AI_SESSION_NOT_FOUND:"照片会话已失效，请重新上传",
 AI_SEGMENT_TIMEOUT:"轮廓提取超时，可重试或改用手动标注",AI_SEGMENT_FAILED:"轮廓提取未完成，请重试或改用手动标注",
 INVALID_INPUT:"提示格式不合法，请重置提示",
 INVALID_CANDIDATE:"候选为空或轮廓无效，请重新提取",RESULT_TOO_COMPLEX:"轮廓过于复杂，请缩小目标或调整提示",OUT_OF_MEMORY:"内存不足，请换较小照片重试",
 BRUSH_LIMIT:"本次修正过长，请使用更短的笔画",INVALID_BRUSH:"笔画无效，请重新涂画",INVALID_STRATEGY:"多个局部范围请使用局部提取"};
const SENSITIVE_TEXT_RE=/(?:^|[^a-z0-9_])ai(?:$|[^a-z0-9_])|人工智能|大模型|深度合成|深度学习|AIGC|MobileSAM|模型|算法|智能/i;
export const SAFE_FALLBACK_ERROR="轮廓提取未完成，请重试或改用手动标注";
export function sanitizeUserMessage(text:unknown,fallback=SAFE_FALLBACK_ERROR):string {
 const value=typeof text==="string"?text.trim():"";
 if(!value||SENSITIVE_TEXT_RE.test(value))return fallback;
 return value;
}
export class AIRequestError extends Error {
 constructor(readonly status:number|null,readonly code:string,message:string){super(sanitizeUserMessage(message));}
}
function failure(status:number,data:unknown):AIRequestError {
 const err=(data as {error?:{code?:unknown;message?:unknown}})?.error;
 const raw=err?.code;
 const code=typeof raw==="string"?raw:"";
 const mapped=ERRORS[code]||(status===413?ERRORS.IMAGE_TOO_LARGE:
  status===502||status===503?"图片处理服务暂不可用，请稍后重试或返回手动标注":
  `图片处理请求未完成（${status}），可以重试或返回手动标注`);
 const message=sanitizeUserMessage(mapped,SAFE_FALLBACK_ERROR);
 return new AIRequestError(status,code,message);
}
function network(e:{errMsg?:string}):Error {
 return /timeout|timed out/i.test(e.errMsg||"")?
  new AIRequestError(null,"AI_TIMEOUT","轮廓提取超时，可重试或改用手动标注"):
  new Error("当前网络连接失败，请稍后重试或返回手动标注");
}
function base(){if(!canUseAI())throw new Error(ERRORS.AI_DISABLED);return apiBaseUrl()+"/api/v1/ai/sessions";}
async function request<T>(path:string,method:"POST"|"DELETE",data:unknown,key=""):Promise<T>{
 const url=base()+path,authorization=await onlineHeaders();
 return new Promise((resolve,reject)=>{
 const headers:Record<string,string>={"content-type":"application/json","x-ai-session-key":key,...authorization};
 wx.request({url,method,data:data as Record<string,unknown>,timeout:AI_CONFIG.timeoutMs,header:headers,
 success:r=>{if(r.statusCode===401&&headers.authorization)invalidateOnlineAccess(headers.authorization);
  if(r.statusCode>=200&&r.statusCode<300)resolve(r.data as T);else reject(failure(r.statusCode,r.data));},fail:e=>reject(network(e))});
});}
const downloads=new Set<string>();
function forget(path:string){if(!downloads.delete(path))return;wx.getFileSystemManager().unlink({filePath:path,fail:()=>{}});}
async function download(s:PhotoSession,name:string,resultId=""):Promise<string>{
 const authorization=await onlineHeaders();
 const headers:Record<string,string>={"x-ai-session-key":s.session_token,...authorization};
 const url=base()+`/${s.session_id}/assets/${name}`+(resultId?`?result_id=${encodeURIComponent(resultId)}`:"");
 return new Promise((resolve,reject)=>wx.downloadFile({url,timeout:AI_CONFIG.timeoutMs,header:headers,success:r=>{
  if(r.statusCode===401&&headers.authorization)invalidateOnlineAccess(headers.authorization);
  if(r.tempFilePath)downloads.add(r.tempFilePath);
  if(r.statusCode!==200){forget(r.tempFilePath);reject(failure(r.statusCode,r.statusCode===410?{error:{code:"AI_SESSION_GONE"}}:{}));return;}
  wx.getImageInfo({src:r.tempFilePath,success:info=>{
   if(info.width!==s.image.width||info.height!==s.image.height){forget(r.tempFilePath);reject(new Error("图片与照片尺寸不一致，请重新上传"));return;}resolve(r.tempFilePath);
  },fail:()=>{forget(r.tempFilePath);reject(new Error("图片预览无法读取，请重试"));}});
 },fail:e=>reject(network(e))}));
}
export const aiTransport:PhotoTransport={
 async open(path){
  const created=await request<{session_id:string;session_token:string;expires_at:number}>("","POST",{});
  if(!/^[a-f0-9]{32}$/.test(created.session_id)||typeof created.session_token!=="string"||!Number.isFinite(created.expires_at))throw new Error("照片会话响应无效");
  try{
   const authorization=await onlineHeaders();
   const headers:Record<string,string>={"x-ai-session-key":created.session_token,...authorization};
   const uploaded=await new Promise<{photo_id:string;image:PhotoSession["image"];session_id:string;expires_at:number}>((resolve,reject)=>wx.uploadFile({
    url:base()+`/${created.session_id}/photo`,filePath:path,name:"file",timeout:AI_CONFIG.timeoutMs,header:headers,
    success:r=>{if(r.statusCode===401&&headers.authorization)invalidateOnlineAccess(headers.authorization);let data:unknown;try{data=JSON.parse(r.data);}catch{reject(r.statusCode===413?failure(413,{}):new Error("上传响应无效，请重试"));return;}
     if(r.statusCode===200)resolve(data as never);else reject(failure(r.statusCode,data));},fail:e=>reject(network(e))}));
   if(uploaded.session_id!==created.session_id||!/^[a-f0-9]{32}$/.test(uploaded.photo_id)||!uploaded.image||
    !Number.isFinite(uploaded.image.width)||!Number.isFinite(uploaded.image.height)||uploaded.image.width<8||uploaded.image.height<8||
    !/^[a-f0-9]{64}$/.test(uploaded.image.oriented_rgb_sha256)||!Number.isFinite(uploaded.expires_at))throw new Error("照片响应无效，请重新上传");
   const session:PhotoSession={...created,...uploaded,localPhoto:""};session.localPhoto=await download(session,"photo.png");return session;
  }catch(e){try{await request(`/${created.session_id}`,"DELETE",{},created.session_token);}catch{/* TTL still applies; no image is persisted by the client. */}throw e;}
 },
 prewarm:s=>request<PhotoPrewarm>(`/${s.session_id}/prewarm`,"POST",{photo_id:s.photo_id},s.session_token),
 segment:(s:PhotoSession,p:PhotoPrompts,revision:number,id:string,strategy="context_crop",imageKey?:string)=>
  request<PhotoResult>(`/${s.session_id}/segment`,"POST",{
   photo_id:s.photo_id,prompts:p,prompt_revision:revision,request_id:id,strategy,
   ...(imageKey&&(strategy==="full_image"||!p.box)?{image_key:imageKey}:{}),
  },s.session_token),
 asset:(s,id,result,revision=0)=>download(s,`${id}${revision?'-edit-'+revision:''}-alpha.png`,result),
 edit:(s,r,id,revision,strokes)=>request<EditedCandidate>(`/${s.session_id}/edit`,"POST",{photo_id:s.photo_id,result_id:r.result_id,candidate_id:id,prompt_revision:r.prompt_revision,coordinate_space:r.coordinate_space,edit_revision:revision,strokes},s.session_token),
 confirm:(s,r,id,revision=0)=>request<ConfirmedPhoto>(`/${s.session_id}/confirm`,"POST",{photo_id:s.photo_id,result_id:r.result_id,candidate_id:id,prompt_revision:r.prompt_revision,edit_revision:revision},s.session_token),
 async remove(s){try{await request(`/${s.session_id}`,"DELETE",{},s.session_token);}catch(e){if((e as Error).message!==ERRORS.AI_SESSION_GONE)throw e;}},forget,
};
