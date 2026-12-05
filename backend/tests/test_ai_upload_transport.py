"""In-process multipart regression with a counted ASGI receive stream."""
import asyncio
import json
from io import BytesIO

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app
from app.services import ai_boundary, ai_image_input

BOUNDARY = b"synthetic-upload"
PREFIX = (b"--" + BOUNDARY
          + b'\r\nContent-Disposition: form-data; name="file"; filename="synthetic.png"\r\n'
          b"Content-Type: image/png\r\n\r\n")
SUFFIX = b"\r\n--" + BOUNDARY + b"--\r\n"


@pytest.fixture
def session(tmp_path, monkeypatch):
    monkeypatch.setenv("DERMATOME_ENV", "test")
    monkeypatch.setenv("ENABLE_AI_SEGMENTATION", "1")
    monkeypatch.setenv("AI_TEMP_ROOT", str(tmp_path))
    with TestClient(app) as client:
        created = client.post("/api/v1/ai/sessions").json()
        sid = created["session_id"]
        yield client, f"/api/v1/ai/sessions/{sid}/photo", created["session_token"], tmp_path / "v5-ai-sessions" / sid


def send_asgi(path, token, chunks, declared=None, *, chunked=False):
    headers = [(b"content-type", b"multipart/form-data; boundary=" + BOUNDARY),
               (b"x-ai-session-key", token.encode())]
    if declared is not None:
        headers.append((b"content-length", str(declared).encode()))
    if chunked:
        headers.append((b"transfer-encoding", b"chunked"))
    scope = {"type": "http", "method": "POST", "path": path, "headers": headers, "query_string": b""}
    received, sent = [], []

    async def receive():
        i = len(received)
        assert i < len(chunks), "upload read beyond the intended request"
        received.append(i)
        return {"type": "http.request", "body": chunks[i], "more_body": i + 1 < len(chunks)}

    async def send(event):
        sent.append(event)

    asyncio.run(app(scope, receive, send))
    return sent[0]["status"], json.loads(sent[-1]["body"]), len(received)


def test_large_stream_is_decoded_from_one_memory_file(session, monkeypatch):
    _, path, token, folder = session
    rgb = np.random.default_rng(1).integers(0, 256, (1280, 1280, 3), dtype=np.uint8)
    out = BytesIO()
    Image.fromarray(rgb).save(out, format="PNG")
    data = out.getvalue()
    assert 4 * 1024**2 < len(data) < 6 * 1024**2
    original = ai_image_input.prepare_upload_image
    sources = []

    def inspect(source, **limits):
        assert not source._rolled
        assert not (folder / "upload.bin").exists()
        sources.append(source)
        return original(source, **limits)

    monkeypatch.setattr(ai_image_input, "prepare_upload_image", inspect)
    parts = [PREFIX, *(data[i:i+65536] for i in range(0, len(data), 65536)), SUFFIX]
    status, body, reads = send_asgi(path, token, parts, chunked=True)
    assert status == 200 and reads == len(parts)
    assert body["image"]["width"] == body["image"]["height"] == 1280
    assert len(sources) == 1 and sources[0].closed
    assert not (folder / "upload.bin").exists()
    with Image.open(folder / "photo.png") as image:
        np.testing.assert_array_equal(np.asarray(image), rgb)


def test_declared_oversize_rejects_without_reading(session, monkeypatch):
    _, path, token, _ = session
    monkeypatch.setattr(ai_boundary, "upload_limit", lambda: 4096)
    status, body, reads = send_asgi(path, token, [], declared=4097 + ai_boundary.MULTIPART_SLACK_BYTES)
    assert (status, reads) == (413, 0)
    assert body == {"error": {"code": "IMAGE_TOO_LARGE", "message": "请求文件或提示超出大小限制"}}


@pytest.mark.parametrize("declared", [None, 100])
def test_stream_oversize_stops_on_first_excess_chunk(session, monkeypatch, declared):
    _, path, token, folder = session
    monkeypatch.setattr(ai_boundary, "upload_limit", lambda: 4096)
    limit = 4096 + ai_boundary.MULTIPART_SLACK_BYTES
    parts = [PREFIX, b"x" * (limit - len(PREFIX)), b"x", SUFFIX]
    status, body, reads = send_asgi(path, token, parts, declared, chunked=declared is None)
    assert (status, reads) == (413, 3)
    assert body == {"error": {"code": "IMAGE_TOO_LARGE", "message": "请求文件或提示超出大小限制"}}
    assert not (folder / "photo.png").exists()
    assert not (folder / "upload.bin").exists()


@pytest.mark.parametrize("data", [b"", b"corrupt image"])
def test_empty_or_corrupt_photo_rejected(session, data):
    _, path, token, folder = session
    status, body, reads = send_asgi(path, token, [PREFIX, data, SUFFIX])
    assert (status, reads) == (422, 3)
    assert body == {"error": {"code": "INVALID_IMAGE", "message": "照片格式、大小或内容不符合要求，请更换照片"}}
    assert not (folder / "photo.png").exists()
