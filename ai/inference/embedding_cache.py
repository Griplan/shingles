"""Process-local feature storage. A request stages new features until publication."""
from collections import OrderedDict
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import os
import threading
import time

current_batch = ContextVar("embedding_batch", default=None)


def image_key(rgb, model):
    digest = hashlib.sha256()
    for value in (model["weights_sha256"], model["source_commit"], str(rgb.shape)):
        digest.update(value.encode() + b"\0")
    digest.update(memoryview(rgb).cast("B"))
    return digest.hexdigest()


class EmbeddingCache:
    def __init__(self, max_entries=16, ttl_seconds=600, clock=time.monotonic):
        self.capacity = max_entries
        self.ttl = ttl_seconds
        self.clock = clock
        self.entries = OrderedDict()
        self.lock = threading.RLock()

    @classmethod
    def configured(cls):
        enabled = os.getenv("AI_EMBEDDING_CACHE_ENABLED", "1") == "1"
        return cls(int(os.getenv("AI_EMBEDDING_MAX_ENTRIES", "16")) if enabled else 0,
                   int(os.getenv("AI_EMBEDDING_TTL_SECONDS", "600")))

    def expire(self):
        with self.lock:
            now = self.clock()
            for key in [k for k, (expiry, _) in self.entries.items() if expiry <= now]:
                del self.entries[key]

    def get(self, key):
        with self.lock:
            self.expire()
            if key in self.entries:
                self.entries.move_to_end(key)
                return self.entries[key][1]

    def store(self, entries):
        with self.lock:
            for key, value in entries.items():
                if self.capacity <= 0 or self.ttl <= 0:
                    return
                self.entries[key] = (self.clock() + self.ttl, value)
                self.entries.move_to_end(key)
                while len(self.entries) > self.capacity:
                    self.entries.popitem(last=False)

    def clear(self):
        with self.lock:
            self.entries.clear()

    @contextmanager
    def batch(self, hint=None):
        batch = FeatureBatch(self, hint)
        token = current_batch.set(batch)
        try:
            yield batch
        finally:
            batch.pending.clear()
            current_batch.reset(token)


class FeatureBatch:
    def __init__(self, cache, hint):
        self.cache = cache
        self.hint = hint
        self.pending = {}
        self.hits = []

    def prepare(self, model, rgb):
        key = image_key(rgb, model.metadata)
        p = model.predictor
        features = self.cache.get(key) if self.hint in (None, key) else None
        self.hits.append(features is not None)
        if features is None:
            p.set_image(rgb, image_format="RGB")
            if self.cache.capacity > 0 and self.cache.ttl > 0:
                self.pending[key] = (p.features, tuple(p.original_size), tuple(p.input_size))
        else:
            p.features, p.original_size, p.input_size = features
            p.is_image_set = True
        return key
