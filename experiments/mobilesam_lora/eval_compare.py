import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
import torch

from dataset import ClinicalDataset
from model_lora import CHECKPOINT, HERE, SOURCE, load_model
from train import DATASET, average, scores, seed_all, validation_mask


def comparison(sample, masks, measured):
    original = Image.fromarray(sample["original"])
    original.thumbnail((380, 330), Image.Resampling.LANCZOS)
    sx, sy = original.width / sample["target"].shape[1], original.height / sample["target"].shape[0]
    x0, y0, x1, y1 = sample["original_box"]
    boxed = original.copy()
    ImageDraw.Draw(boxed).rectangle((x0 * sx, y0 * sy, x1 * sx, y1 * sy), outline="#ffe539", width=2)
    panels = [boxed]
    for mask in masks:
        layer = Image.fromarray(np.asarray(mask, dtype=np.uint8) * 90).resize(original.size, Image.Resampling.NEAREST)
        panels.append(Image.composite(Image.new("RGB", original.size, "#ff3154"), original, layer))
    caption = [
        "Image + box", "Ground truth",
        f"MobileSAM | Dice {measured['baseline']['dice']:.3f}",
        f"LoRA v0.1 | Dice {measured['lora']['dice']:.3f}",
    ]
    canvas = Image.new("RGB", (4 * 396, 380), "#17202b")
    draw = ImageDraw.Draw(canvas)
    for index, panel in enumerate(panels):
        left = index * 396
        draw.text((left + 8, 8), caption[index], fill="white")
        canvas.paste(panel, (left + (396 - panel.width) // 2, 32))
    return canvas


@torch.inference_mode()
def evaluate(options):
    seed_all(options.seed)
    device = torch.device(options.device)
    baseline = load_model(options.checkpoint, options.source).to(device)
    adapted = load_model(options.output_dir / "best_merged_mobile_sam.pt", options.source).to(device)
    results = {"seed": options.seed, "averaging": "macro per image", "prompt": "fixed jittered union box"}
    for split in ("val", "test"):
        directory = options.output_dir / "compare_vis" / split
        directory.mkdir(parents=True, exist_ok=True)
        examples = []
        for sample in ClinicalDataset(options.dataset, split, options.seed):
            predictions = {
                "baseline": validation_mask(baseline, sample, device),
                "lora": validation_mask(adapted, sample, device),
            }
            target = sample["target"].bool()
            measured = {name: scores(mask, target) for name, mask in predictions.items()}
            comparison(sample, [target, *predictions.values()], measured).save(directory / sample["name"], quality=91)
            examples.append({"filename": sample["name"], **measured})
        reference = average([example["baseline"] for example in examples])
        improved = average([example["lora"] for example in examples])
        results[split] = {
            "images": len(examples), "baseline": reference, "lora": improved,
            "delta": {key: improved[key] - reference[key] for key in reference},
            "per_image": examples,
        }
        print(f"{split}: baseline Dice={reference['dice']:.6f}, LoRA Dice={improved['dice']:.6f}", flush=True)
    (options.output_dir / "eval_summary.json").write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", type=Path, default=DATASET)
    parser.add_argument("--source", type=Path, default=SOURCE)
    parser.add_argument("--checkpoint", type=Path, default=CHECKPOINT)
    parser.add_argument("--output-dir", type=Path, default=HERE / "outputs")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--device", default="cuda")
    evaluate(parser.parse_args())
