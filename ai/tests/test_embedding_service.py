from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from hashlib import sha256
import threading
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from ai.inference.embedding_cache import EmbeddingCache
from ai.inference.mobile_sam import MobileSAM
from ai.tests.test_service import payload, start
from app.main import app


class Predictor:
    def __init__(self):
        self.encodes = 0
        self.started = threading.Event()
        self.release = threading.Event()
        self.release.set()

    def set_image(self, rgb, image_format):
        self.started.set()
        assert self.release.wait(5)
        self.encodes += 1
        self.features = rgb[:, :, 0] > 128
        self.original_size = self.input_size = rgb.shape[:2]

    def predict(self, **kwargs):
        return np.stack([self.features]*3), np.array([.8,.7,.6]), None

    def reset_image(self):
        self.features = None


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setenv("AI_TEMP_ROOT", str(tmp_path))
    monkeypatch.setenv("ENABLE_AI_SEGMENTATION", "1")
    monkeypatch.setenv("DERMATOME_ENV", "test")
    model = MobileSAM.__new__(MobileSAM)
    model.device = "cpu"
    model.metadata = dict(weights_sha256="synthetic", source_commit="test")
    model.predictor = Predictor()
    model.torch = type("Torch", (), {"inference_mode": staticmethod(nullcontext)})
    with TestClient(app) as client:
        service = app.state.ai_sessions
        service.model_factory = lambda: model
        url, headers, photo = start(client)
        yield client, service, model.predictor, url, headers, photo


def test_prewarm_and_reuse(api):
    client, service, predictor, url, headers, photo = api
    def warm():
        return client.post(url+"/prewarm", headers=headers, json={"photo_id":photo["photo_id"]}).json()
    def segment(key=None):
        request = dict(payload(photo), strategy="full_image", image_key=key)
        response = client.post(url+"/segment", headers=headers, json=request)
        assert response.status_code == 200, response.text
        mask = (service.root/photo["session_id"]/"result"/"candidate-0-mask.png").read_bytes()
        return sha256(mask).digest(), response.json()["embedding_cache_hit"]
    first = warm()
    assert not first["cache_hit"] and warm()["cache_hit"]
    hot, hit = segment(first["image_key"])
    assert hit and predictor.encodes == 1
    assert segment("invalid") == (hot, False)
    assert segment() == (hot, True)
    service.embeddings = EmbeddingCache(0)
    assert segment() == (hot, False)
    assert segment() == (hot, False)


def test_lru_ttl_and_concurrent_keys():
    now = [0]
    cache = EmbeddingCache(2, 5, lambda: now[0])
    cache.store({"a":1, "b":2})
    assert cache.get("a") == 1
    cache.store({"c":3})
    assert cache.get("b") is None
    now[0] = 5
    cache.expire()
    assert not cache.entries
    def exercise(key):
        cache.store({key:key})
        assert cache.get(key) in (None,key)
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(exercise, range(100)))
    assert len(cache.entries) == 2


@pytest.mark.parametrize("slow", ["segment", "prewarm"])
def test_timeout_busy_discard_recover(api, monkeypatch, slow):
    from app.api.routes import ai
    client, service, predictor, url, headers, photo = api
    bodies = {"segment":dict(payload(photo),strategy="full_image"), "prewarm":{"photo_id":photo["photo_id"]}}
    def send(op):
        return client.post(url+"/"+op, headers=headers, json=bodies[op])
    predictor.release.clear()
    monkeypatch.setattr(ai, "TIMEOUT", .15)
    try:
        with ThreadPoolExecutor(1) as pool:
            pending = pool.submit(send, slow)
            assert predictor.started.wait(1)
            assert pending.result(timeout=1).status_code == 504
            for name in bodies:
                busy = send(name)
                assert busy.status_code == 429 and busy.json()["error"]["code"] == "AI_BUSY"
    finally:
        predictor.release.set()
    deadline = time.monotonic()+1
    while service.admission.locked() and time.monotonic() < deadline:
        time.sleep(.005)
    assert not service.embeddings.entries
    folder = service.root/photo["session_id"]
    assert not (folder/"result").exists() and not (folder/"upload.bin").exists()
    assert service.sessions[photo["session_id"]]["result"] is None
    monkeypatch.setattr(ai,"TIMEOUT",5)
    assert send("segment").status_code == 200


def test_failed_decode_has_no_raw_temporary_file(api, monkeypatch):
    from app.services import ai_image_input
    from ai.errors import SegmentationError
    client, service, _, _, _, _ = api
    record = client.post("/api/v1/ai/sessions").json()
    folder = service.root / record["session_id"]
    sources = []
    def reject(source, **limits):
        assert source.seekable() and source.read() == b"synthetic"
        assert not source._rolled and not (folder / "upload.bin").exists()
        sources.append(source)
        raise SegmentationError("INVALID_IMAGE", "synthetic")
    monkeypatch.setattr(ai_image_input, "prepare_upload_image", reject)
    r = client.post("/api/v1/ai/sessions/" + record["session_id"] + "/photo",
                    headers={"x-ai-session-key":record["session_token"]},
                    files={"file":("sample.png", b"synthetic")})
    assert r.status_code == 422 and not (folder/"upload.bin").exists()
    assert len(sources) == 1 and sources[0].closed


def test_input_and_model_version_bind_cache_keys():
    from ai.inference.embedding_cache import image_key
    a = np.zeros((32,16,3), dtype=np.uint8)
    b = a.copy()
    b[0,0] = 255
    model = dict(source_commit="1", weights_sha256="a")
    keys = [image_key(a,model), image_key(b,model), image_key(a.reshape(16,32,3),model),
            image_key(a,dict(model,weights_sha256="b"))]
    assert len(set(keys)) == 4
