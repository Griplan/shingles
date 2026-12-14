const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {aiTransport,AIRequestError,sanitizeUserMessage,SAFE_FALLBACK_ERROR}=require(path.join(process.env.DERMATOME_BUILD_DIR,'services/ai.js'));
const formal=require('./formal-auth-fixtures.cjs');
function harness(){const calls=[],removed=[];const sid='a'.repeat(32),photo='b'.repeat(32);const image={width:100,height:80,oriented_rgb_sha256:'c'.repeat(64)};
 global.wx={getAccountInfoSync:()=>({miniProgram:{envVersion:'develop'}}),getSystemInfoSync:()=>({platform:'devtools'}),login:formal.login,
 request:formal.wrapRequest(o=>{calls.push(o);o.success({statusCode:o.method==='DELETE'?204:200,data:{session_id:sid,session_token:'secret',expires_at:12345}}) }),
 uploadFile:o=>{calls.push(o);o.success({statusCode:200,data:JSON.stringify({session_id:sid,photo_id:photo,image,expires_at:12345})})},
 downloadFile:o=>{calls.push(o);o.success({statusCode:200,tempFilePath:'temp.png'})},getImageInfo:o=>o.success(image),getFileSystemManager:()=>({unlink:o=>removed.push(o.filePath)})};return {calls,removed};}
test('upload normalized photo download carries secret only in header and deletes cache',async()=>{
 const {calls,removed}=harness();const s=await aiTransport.open('local.jpg');assert.equal(s.localPhoto,'temp.png');
 assert.match(calls[0].url,/\/api\/v1\/ai\/sessions$/);assert.equal(calls[0].header.authorization,'Bearer '+formal.FORMAL_TOKEN);
 assert.equal(calls[1].header['x-ai-session-key'],'secret');assert.equal(calls[2].header['x-ai-session-key'],'secret');assert.ok(calls.every(x=>!x.url.includes('secret')));
 aiTransport.forget(s.localPhoto);assert.deepEqual(removed,['temp.png']);await aiTransport.remove(s);assert.equal(calls.at(-1).method,'DELETE');
});
test('upload mismatch removes new session and never yields photo',async()=>{
 const {calls}=harness();wx.getImageInfo=o=>o.success({width:1,height:1});await assert.rejects(aiTransport.open('local.jpg'),/尺寸不一致/);assert.equal(calls.at(-1).method,'DELETE');
});
test('unconfigured formal endpoint fails safely without uploading',async t=>{const servers=require(path.join(process.env.DERMATOME_BUILD_DIR,'config/servers.js')),old=servers.SERVERS;servers.SERVERS={formalBaseUrl:''};t.after(()=>{servers.SERVERS=old});
 const {calls}=harness();wx.getSystemInfoSync=()=>({platform:'ios'});await assert.rejects(aiTransport.open('local.jpg'),/当前测试服务/);assert.equal(calls.length,0);
 wx.getSystemInfoSync=()=>({platform:'devtools'});wx.getAccountInfoSync=()=>({miniProgram:{envVersion:'release'}});await assert.rejects(aiTransport.open('local.jpg'));assert.equal(calls.length,0);
});
test('network timeout and expired asset explicitly fail, never fake masks',async()=>{
 const {calls}=harness();wx.request=o=>o.fail({errMsg:'request:fail timeout'});await assert.rejects(aiTransport.open('local.jpg'),/超时/);
 harness();const s=await aiTransport.open('local.jpg');wx.downloadFile=o=>o.success({statusCode:410,tempFilePath:'expired.png'});await assert.rejects(aiTransport.asset(s,'candidate-0','r'),/过期/);
});

test('prewarm and segment use the existing authenticated photo session and exact request fields',async t=>{
 const wxBefore=Object.getOwnPropertyDescriptor(global,'wx');
 t.after(()=>{if(wxBefore)Object.defineProperty(global,'wx',wxBefore);else delete global.wx;});
 const {calls}=harness(),s=await aiTransport.open('local.jpg');
 const key='6'.repeat(64);
 wx.request=formal.wrapRequest(o=>{
  calls.push(o);
  const data=o.url.endsWith('/prewarm')?{image_key:key,cache_hit:false,elapsed_ms:14}:{embedding_cache_hit:true};
  o.success({statusCode:200,data});
 });
 assert.equal((await aiTransport.prewarm(s)).image_key,key);
 assert.match(calls.at(-1).url,new RegExp('/api/v1/ai/sessions/'+s.session_id+'/prewarm$'));
 assert.equal(calls.at(-1).method,'POST');
 assert.equal(calls.at(-1).header['x-ai-session-key'],s.session_token);
 assert.equal(calls.at(-1).header.authorization,'Bearer '+formal.FORMAL_TOKEN);
 assert.deepEqual(calls.at(-1).data,{photo_id:s.photo_id});
 const prompts={coordinate_space:'photo_oriented_normalized_v1',points:[],box:{xMin:.2,yMin:.3,xMax:.6,yMax:.7}};
 assert.equal((await aiTransport.segment(s,prompts,2,'r2','full_image',key)).embedding_cache_hit,true);
 assert.deepEqual(calls.at(-1).data,{photo_id:s.photo_id,prompts,prompt_revision:2,request_id:'r2',strategy:'full_image',image_key:key});
 await aiTransport.segment(s,prompts,3,'r3','context_crop',key);
 assert.equal(Object.hasOwn(calls.at(-1).data,'image_key'),false);
 aiTransport.forget(s.localPhoto);
});

test('backend AI error codes and raw AI/model messages are sanitized to neutral user text',async()=>{
 const sensitiveRe=/(?:^|[^a-z0-9_])ai(?:$|[^a-z0-9_])|人工智能|大模型|深度合成|深度学习|AIGC|MobileSAM|模型|算法|智能/i;
 for(const raw of ['当前后端未配置AI运行环境','AI上传依赖未安装','模型预热未完成','AI仅开放开发测试','智能分割失败']){
  assert.equal(sanitizeUserMessage(raw),SAFE_FALLBACK_ERROR);
  assert.equal(new AIRequestError(503,'AI_UNAVAILABLE',raw).message,SAFE_FALLBACK_ERROR);
 }
 assert.equal(sanitizeUserMessage('当前处理较忙，请稍后重试'),'当前处理较忙，请稍后重试');
 harness();const s=await aiTransport.open('local.jpg');
 const prompts={coordinate_space:'photo_oriented_normalized_v1',points:[],box:{xMin:.2,yMin:.3,xMax:.6,yMax:.7}};
 for(const [status,code,msg] of [
  [403,'AI_DISABLED','AI仅开放开发测试；请使用手动标注'],
  [503,'AI_UNAVAILABLE','当前后端未配置AI运行环境，仍可使用手动标注'],
  [429,'AI_BUSY','AI 正在处理中'],
  [504,'AI_TIMEOUT','AI 模型超时'],
  [409,'PHOTO_EXISTS','请为新照片建立新会话'],
  [404,'ASSET_NOT_FOUND','预览图片已失效'],
  [500,'UNKNOWN_NEW_CODE','未知AI内部错误'],
 ]){
  wx.request=formal.wrapRequest(o=>o.success({statusCode:status,data:{error:{code,message:msg}}}));
  await assert.rejects(aiTransport.segment(s,prompts,1,'r_err'),err=>{
   assert.equal(sensitiveRe.test(err.message),false,`leaked sensitive term in: ${err.message}`);
   return true;
  });
 }
 aiTransport.forget(s.localPhoto);
});
