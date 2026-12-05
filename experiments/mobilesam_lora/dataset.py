import hashlib
import json
from pathlib import Path
import re

import cv2
import numpy as np
from PIL import Image, ImageEnhance
import torch
from torch.utils.data import Dataset


IMAGE_NAME = re.compile(r"(P[0-9]{3,})_[0-9a-f]{24}\.jpg")
PARTITIONS = ("train", "val", "test")
IMAGE_SIZE = 1024


def validated_splits(root):
    document = json.loads((root / "splits.json").read_text(encoding="utf-8"))
    if document["status"] != "ready":
        raise ValueError("splits.json failed the readiness gate")
    patient_owner, seen = {}, set()
    for split in PARTITIONS:
        patients = set()
        for row in document[split]["samples"]:
            filename = Path(row["image"]).name
            identity = IMAGE_NAME.fullmatch(filename)
            if (
                not identity or row["patient_id"] != identity[1]
                or row["image"] != f"images/{filename}"
                or row["mask"] != f"masks/{Path(filename).stem}.png"
                or filename in seen
                or patient_owner.setdefault(identity[1], split) != split
            ):
                raise ValueError("invalid, duplicate or cross-patient split record")
            for field in ("image", "mask"):
                path = root / row[field]
                if path.is_symlink() or not path.is_file():
                    raise ValueError("split input is not a regular local file")
            patients.add(identity[1])
            seen.add(filename)
        if not patients or sorted(document[split]["patients"]) != sorted(patients):
            raise ValueError(f"incorrect patient roster for {split}")
    return document


def mask_components(mask, minimum=50):
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    return labels, [index for index in range(1, count) if stats[index, cv2.CC_STAT_AREA] >= minimum]


def prompt_box(mask, rng):
    height, width = mask.shape
    x, y, box_width, box_height = cv2.boundingRect(mask)
    if not box_width or not box_height:
        raise ValueError("cannot build a box for an empty target")
    dx, dy = rng.uniform(-0.2, 0.2, size=2)
    padding = rng.uniform(0.05, 0.2, size=4)
    # Keep the prompted target inside the jittered box.
    return np.array([
        max(0, min(x, x + (dx - padding[0]) * box_width)),
        max(0, min(y, y + (dy - padding[1]) * box_height)),
        min(width, max(x + box_width, x + box_width * (1 + dx + padding[2]))),
        min(height, max(y + box_height, y + box_height * (1 + dy + padding[3]))),
    ], dtype=np.float32)


def augment(image, mask, rng):
    height, width = mask.shape
    matrix = cv2.getRotationMatrix2D((width / 2, height / 2), rng.uniform(-15, 15), rng.uniform(0.90, 1.10))
    transformed = cv2.warpAffine(mask, matrix, (width, height), flags=cv2.INTER_NEAREST)
    if transformed.any():
        image = cv2.warpAffine(image, matrix, (width, height), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101)
        mask = transformed
    if rng.random() < 0.5:
        image, mask = image[:, ::-1], mask[:, ::-1]
    adjusted = Image.fromarray(image)
    for enhancer in (ImageEnhance.Color, ImageEnhance.Brightness, ImageEnhance.Contrast):
        adjusted = enhancer(adjusted).enhance(rng.uniform(0.84, 1.16))
    return np.asarray(adjusted), np.ascontiguousarray(mask)


class ClinicalDataset(Dataset):
    def __init__(self, root, split, seed=42):
        self.root = root.resolve()
        self.split = split
        self.samples = validated_splits(self.root)[split]["samples"]
        self.seed = seed
        self.epoch = 0

    def __len__(self):
        return len(self.samples)

    def __getitem__(self, index):
        row = self.samples[index]
        filename = Path(row["image"]).name
        stable_seed = hashlib.sha256(f"{self.seed}:{self.epoch}:{filename}".encode()).digest()[:8]
        rng = np.random.default_rng(int.from_bytes(stable_seed, "little"))
        with Image.open(self.root / row["image"]) as handle:
            image = np.array(handle.convert("RGB"))
        with Image.open(self.root / row["mask"]) as handle:
            mask_raw = np.asarray(handle)
            if handle.mode != "L" or not np.isin(mask_raw, (0, 255)).all():
                raise ValueError("invalid binary mask data")
            mask = (mask_raw == 255).astype(np.uint8)
        if image.shape[:2] != mask.shape or not mask.any():
            raise ValueError("invalid image/mask pair")
        if self.split == "train":
            labels, candidates = mask_components(mask)
            if len(candidates) > 1 and rng.random() < 0.5:
                mask = (labels == rng.choice(candidates)).astype(np.uint8)
            image, mask = augment(image, mask, rng)
        box = prompt_box(mask, rng)
        height, width = mask.shape
        scale = IMAGE_SIZE / max(height, width)
        resized_height, resized_width = int(height * scale + 0.5), int(width * scale + 0.5)
        resized = np.array(Image.fromarray(image).resize(
            (resized_width, resized_height), Image.Resampling.BILINEAR
        ))
        resized_box = box * np.array([resized_width / width, resized_height / height] * 2, dtype=np.float32)
        return {
            "name": filename, "image": torch.from_numpy(resized).permute(2, 0, 1),
            "box": torch.from_numpy(resized_box), "original_box": box,
            "target": torch.from_numpy(mask), "original": image,
        }
