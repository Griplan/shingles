import asyncio
from contextlib import asynccontextmanager
from fastapi.responses import JSONResponse
from app.services.ai_limits import MULTIPART_SLACK_BYTES, SWEEP_SECONDS
from app.services.ai_sessions import AIError, enabled, AISessions
from app.services.access import controlled, upload_limit
from app.services.production_access import ProductionIdentity

@asynccontextmanager
async def lifespan(app):
    app.state.ai_sessions=None
    app.state.trial_access=None
    app.state.production_identity=ProductionIdentity.from_environment() if controlled() else None
    if controlled():
        from app.services.trial_access import TrialAccess
        app.state.trial_access=TrialAccess()
    stop=asyncio.Event();task=None
    if enabled():
        try: app.state.ai_sessions=AISessions()
        except (OSError,ImportError): pass  # Optional service failure must not disable manual matching.
        if app.state.ai_sessions:
            async def sweep():
                while not stop.is_set():
                    try: await asyncio.wait_for(stop.wait(),SWEEP_SECONDS)
                    except asyncio.TimeoutError:
                        try: await asyncio.to_thread(app.state.ai_sessions.sweep)
                        except OSError: pass  # Retry next scan; do not lose the cleanup loop.
            task=asyncio.create_task(sweep())
    else:
        from app.services.ai_sessions import session_root
        from app.services.upload_cleanup import sweep_when_unowned
        sweep_when_unowned(session_root())
    try: yield
    finally:
        stop.set()
        if task: await task
        if app.state.ai_sessions: app.state.ai_sessions.close()

class AIBoundary:
    def __init__(self,app):self.app=app;self.uploads=asyncio.Semaphore(2)
    async def __call__(self,scope,receive,send):
        if scope['type']!='http' or not scope['path'].startswith('/api/v1/ai/'):
            return await self.app(scope,receive,send)
        async def reject(code,message,status):
            await JSONResponse({'error':{'code':code,'message':message}},status_code=status,
                               headers={'Cache-Control':'no-store'})(scope,receive,send)
        if not enabled(): return await reject('AI_DISABLED','AI仅开放开发测试；请使用手动标注',403)
        # No cookies, public file mounts, redirects or third-party image URLs.
        async def private_send(message):
            if message['type']=='http.response.start':
                message['headers']=[*message.get('headers',[]),(b'cache-control',b'no-store, private')]
            await send(message)
        if scope['method'] not in ('POST','PUT'):
            return await self.app(scope,receive,private_send)
        photo_upload = scope["path"].endswith("/photo")
        limit = (upload_limit() + MULTIPART_SLACK_BYTES if photo_upload
                 else 256 * 1024 if scope["path"].endswith("/edit") else 16384)
        too_large = AIError("IMAGE_TOO_LARGE", "请求文件或提示超出大小限制", 413)
        declared = dict(scope.get("headers", [])).get(b"content-length", b"")
        if declared.isdigit():
            # Compare significant digit counts before int() to bound conversion.
            digits = declared.lstrip(b"0")
            if len(digits) > len(str(limit)) or int(digits or b"0") > limit:
                return await reject(too_large.code, too_large.message, too_large.status)

        # Reject excess parallel uploads instead of holding their bodies indefinitely.
        if self.uploads.locked():
            return await reject("AI_BUSY", "服务繁忙，请稍后重试", 429)

        async with self.uploads:
            size = 0

            async def bounded_receive():
                nonlocal size
                message = await receive()
                if message["type"] == "http.request":
                    size += len(message.get("body", b""))
                    if size > limit:
                        raise too_large
                return message

            if photo_upload:
                return await self.app(scope, bounded_receive, private_send)

            # Typed JSON routes must receive the size error before FastAPI parses
            # their bodies. Their small budgets allow bounded buffering here.
            chunks = []
            try:
                while True:
                    message = await bounded_receive()
                    if message["type"] == "http.disconnect":
                        return
                    chunks.append(message.get("body", b""))
                    if not message.get("more_body", False):
                        break
            except AIError:
                return await reject(too_large.code, too_large.message, too_large.status)

            body = b"".join(chunks)
            chunks.clear()
            consumed = False

            async def replay():
                nonlocal consumed
                if not consumed:
                    consumed = True
                    return {"type": "http.request", "body": body, "more_body": False}
                return await receive()

            await self.app(scope, replay, private_send)
