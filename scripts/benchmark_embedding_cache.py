"""CPU cold/hot full-image segmentation benchmark on a deterministic synthetic image."""
from statistics import median
from time import perf_counter

import numpy as np

from ai.inference.embedding_cache import EmbeddingCache
from ai.preprocessing.image import PreparedImage
from ai.segmentation import segment_image
from app.services.ai_sessions import load_model


def measure(model, photo, cache, left):
    prompts = {"coordinate_space": "photo_oriented_pixels_v1", "points": [], "box": [left, 30, 150, 130]}
    with cache.batch() as batch:
        start = perf_counter()
        result = segment_image(photo, prompts, model=model, strategy="full_image")
        cache.store(batch.pending)
        return (perf_counter() - start) * 1000, result.masks, batch.hits


def main():
    rgb = np.random.default_rng(42).integers(0, 256, (192, 256, 3), dtype=np.uint8)
    photo = PreparedImage(rgb, {"width": 256, "height": 192})
    start = perf_counter()
    model = load_model()
    print(f"model load: {(perf_counter()-start)*1000:.1f} ms")
    cold, hot = [], []
    for _ in range(3):
        cache = EmbeddingCache()
        elapsed, _, hits = measure(model, photo, cache, 30)
        assert hits == [False]
        cold.append(elapsed)
        elapsed, masks, hits = measure(model, photo, cache, 40)
        _, reference, _ = measure(model, photo, EmbeddingCache(0), 40)
        assert hits == [True] and np.array_equal(masks, reference)
        hot.append(elapsed)
    for label, samples in (("cold", cold), ("hot", hot)):
        print(f"{label}: {[round(x,1) for x in samples]} ms, median {median(samples):.1f} ms")


if __name__ == "__main__":
    main()
