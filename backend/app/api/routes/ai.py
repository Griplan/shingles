"""Development-only capability sessions. Tokens are headers, never query strings."""
import asyncio
from fastapi import APIRouter, Request
from fastapi.responses import Response
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartParser
from app.schemas.ai import PrewarmRequest, SessionCreated, PhotoUploaded, SegmentRequest, SegmentResponse, ConfirmRequest, ConfirmedPhoto, EditRequest, EditedCandidate
from app.services.ai_limits import MAX_UPLOAD_BYTES
from app.services.ai_sessions import AIError, TIMEOUT, InferenceTicket

router=APIRouter(prefix='/ai/sessions',tags=['ai-development'])
def runtime(request):
    service=getattr(request.app.state,'ai_sessions',None)
    if service is None: raise AIError('AI_UNAVAILABLE','当前后端未配置AI运行环境，仍可使用手动标注',503)
    return service

def owner(request):
    return request.scope.get("production_principal") or request.scope.get("trial_principal")

def auth(request,sid):
    service=runtime(request);token=request.headers.get('x-ai-session-key','')
    with service.lock:
        s=service.sessions.get(sid)
        if s is None or s.get('owner_id')!=owner(request):
            raise AIError('AI_SESSION_GONE','照片会话无效或已过期，请重新上传',410)
        service.get(sid,token)
    return service,token

@router.post('',response_model=SessionCreated)
def create(request:Request): return runtime(request).create(owner(request))

class InMemoryPhotoForm(MultiPartParser):
    # A zero threshold keeps the SpooledTemporaryFile in memory. The ASGI
    # boundary caps the complete multipart stream before it reaches the parser.
    spool_max_size = 0
    max_file_size = 0  # Starlette versions predating spool_max_size.


@router.post('/{sid}/photo', response_model=PhotoUploaded)
async def upload(sid: str, request: Request):
    service, token = auth(request, sid)
    try:
        content_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
        if content_type != "multipart/form-data":
            raise AIError("INVALID_IMAGE", "请上传单张图片")
        form = await InMemoryPhotoForm(request.headers, request.stream(), max_files=1,
                                       max_fields=0, max_part_size=MAX_UPLOAD_BYTES).parse()
        try:
            file = form.get("file")
            if len(form) != 1 or not isinstance(file, UploadFile):
                raise AIError("INVALID_IMAGE", "请上传单张图片")
            if file.size is not None and file.size > MAX_UPLOAD_BYTES:
                raise AIError("IMAGE_TOO_LARGE", "照片超过当前服务大小限制", 413)
            return await run_in_threadpool(service.upload, sid, token, file.file)
        finally:
            await form.close()
    except AIError:
        raise
    except ImportError:
        raise AIError("AI_UNAVAILABLE", "AI上传依赖未安装，仍可使用手动标注", 503) from None
    except Exception:
        raise AIError("INVALID_IMAGE", "无法读取照片，请检查文件格式和大小") from None


@router.post('/{sid}/segment',response_model=SegmentResponse)
async def segment(sid:str,payload:SegmentRequest,request:Request):
    service,token=auth(request,sid)
    return await run_inference(service, service.segment, sid, token, payload)


@router.post('/{sid}/prewarm')
async def prewarm(sid: str, payload: PrewarmRequest, request: Request):
    service, token = auth(request, sid)
    return await run_inference(service, service.prewarm, sid, token, payload)


async def run_inference(service, method, sid, token, payload):
    if not service.admission.acquire(blocking=False):
        raise AIError("AI_BUSY", "正在处理图片，请稍后重试", 429)
    ticket = InferenceTicket(TIMEOUT)

    def work():
        try:
            ticket.check()
            return method(sid, token, payload, ticket)
        finally:
            service.admission.release()

    try:
        future = asyncio.get_running_loop().run_in_executor(None, work)
    except BaseException:
        service.admission.release()
        raise
    try:
        return await asyncio.wait_for(asyncio.shield(future), TIMEOUT)
    except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
        ticket.cancelled.set()
        future.add_done_callback(lambda done: None if done.cancelled() else done.exception())
        if isinstance(exc, asyncio.CancelledError):
            raise
        raise AIError("AI_TIMEOUT", "图片处理超时，请稍后重试", 504) from None


@router.post('/{sid}/confirm',response_model=ConfirmedPhoto)
def confirm(sid:str,payload:ConfirmRequest,request:Request):
    service,token=auth(request,sid);return service.confirm(sid,token,payload)

@router.post('/{sid}/edit',response_model=EditedCandidate)
async def edit(sid:str,payload:EditRequest,request:Request):
    service,token=auth(request,sid)
    try:
        return await asyncio.wait_for(asyncio.to_thread(service.edit,sid,token,payload),TIMEOUT)
    except asyncio.TimeoutError:
        # Full history + revision makes a retry idempotent even if the worker finished.
        raise AIError('AI_TIMEOUT','修正处理超时，请重试本次修正',504) from None

@router.get('/{sid}/assets/{name}')
def asset(sid:str,name:str,request:Request,result_id:str|None=None):
    service,token=auth(request,sid)
    return Response(service.asset(sid,token,name,result_id),media_type='image/png',headers={
        'Cache-Control':'no-store, private','X-Content-Type-Options':'nosniff'})

@router.delete('/{sid}',status_code=204)
def delete(sid:str,request:Request):
    service=runtime(request)
    with service.lock:
        if sid in service.sessions:
            service,token=auth(request,sid);service.delete(sid,token)
    return Response(status_code=204)
