"""Trace Python allocations for an ASGI photo upload using a generated 4–6 MiB PNG."""
import asyncio
import os
from io import BytesIO
from statistics import median
from tempfile import TemporaryDirectory
import tracemalloc

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app

PREFIX = (b'--memory-bench\r\nContent-Disposition: form-data; name="file"; filename="synthetic.png"\r\n'
          b"Content-Type: image/png\r\n\r\n")
SUFFIX = b"\r\n--memory-bench--\r\n"
CHUNK_BYTES = 64 * 1024


def measure(client, payload):
    session = client.post("/api/v1/ai/sessions").json()
    path = f"/api/v1/ai/sessions/{session['session_id']}"
    key = session["session_token"]
    scope = {"type": "http", "method": "POST", "path": path + "/photo", "query_string": b"",
             "headers": [(b"content-type", b"multipart/form-data; boundary=memory-bench"),
                         (b"transfer-encoding", b"chunked"), (b"x-ai-session-key", key.encode())]}

    def frames():
        yield PREFIX
        for start in range(0, len(payload), CHUNK_BYTES):
            yield payload[start:start+CHUNK_BYTES]

    chunks = frames()
    status = None

    async def receive():
        chunk = next(chunks, None)
        return {"type": "http.request", "body": SUFFIX if chunk is None else chunk,
                "more_body": chunk is not None}

    async def send(event):
        nonlocal status
        if event["type"] == "http.response.start":
            status = event["status"]

    tracemalloc.start()
    try:
        asyncio.run(app(scope, receive, send))
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert status == 200, status
    assert client.delete(path, headers={"x-ai-session-key": key}).status_code == 204
    return peak


def main():
    rgb = np.random.default_rng(1).integers(0, 256, (1280, 1280, 3), dtype=np.uint8)
    out = BytesIO()
    Image.fromarray(rgb).save(out, format="PNG")
    payload = out.getvalue()
    with TemporaryDirectory(prefix="dermatome-upload-bench-") as root:
        os.environ.update(DERMATOME_ENV="test", ENABLE_AI_SEGMENTATION="1", AI_TEMP_ROOT=root)
        with TestClient(app) as client:
            measure(client, payload)  # Warm imports and codec initialization.
            peaks = [measure(client, payload) for _ in range(3)]
    print(f"payload: {len(payload) / 1024**2:.3f} MiB")
    print(f"peak: {[round(n/1024**2, 3) for n in peaks]} MiB")
    print(f"median: {median(peaks)/1024**2:.3f} MiB ({median(peaks)/len(payload):.2f}x payload)")


if __name__ == "__main__":
    main()
