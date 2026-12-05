import argparse
from contextlib import nullcontext
import csv
import json
import math
from pathlib import Path
import random
import time

import cv2
import numpy as np
import torch
from torch.nn import functional as F

from dataset import ClinicalDataset
from model_lora import CHECKPOINT, HERE, REPO, SOURCE, adapt, export_merged_mobilesam_checkpoint, load_model, predict_logits, training_modes


DATASET = REPO / "tools/annotation_workspace/dataset"
METRICS = ("dice", "iou", "precision", "recall")


def scores(prediction, target):
    predicted = int(torch.count_nonzero(prediction))
    truth = int(torch.count_nonzero(target))
    intersection = int(torch.count_nonzero(prediction & target))
    return dict(
        dice=2 * intersection / max(1, predicted + truth),
        iou=intersection / max(1, predicted + truth - intersection),
        precision=intersection / max(1, predicted),
        recall=intersection / max(1, truth),
    )


def average(rows):
    return {key: sum(row[key] for row in rows) / len(rows) for key in METRICS}


def validation_mask(model, sample, device):
    logits = predict_logits(model, sample["image"], sample["box"], device)
    return model.postprocess_masks(
        logits.float(), tuple(sample["image"].shape[-2:]), tuple(sample["target"].shape)
    )[0, 0].cpu() > model.mask_threshold


def training_loss(model, sample, device, use_amp):
    with torch.autocast("cuda", dtype=torch.bfloat16) if use_amp else nullcontext():
        logits = predict_logits(model, sample["image"], sample["box"], device)
    input_size = tuple(sample["image"].shape[-2:])
    logits = model.postprocess_masks(logits.float(), input_size, input_size)
    target = sample["target"].to(device).float()[None, None]
    target = F.interpolate(target, input_size, mode="area")
    probability = logits.sigmoid()
    dice = (2 * (probability * target).sum() + 1) / (probability.sum() + target.sum() + 1)
    return 0.5 * F.binary_cross_entropy_with_logits(logits, target) + 0.5 * (1 - dice)


def seed_all(seed):
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    cv2.setNumThreads(1)


@torch.inference_mode()
def verify_merged_logits(model, merged, sample, device):
    def compare():
        original = predict_logits(model, sample["image"], sample["box"], device)
        exported = predict_logits(merged, sample["image"], sample["box"], device)
        torch.testing.assert_close(exported, original, atol=1e-3, rtol=1e-3)
        return float((exported - original).abs().max())

    if device.type != "cuda":
        return compare()
    previous = torch.backends.cuda.matmul.allow_tf32
    try:
        torch.backends.cuda.matmul.allow_tf32 = False
        with torch.backends.cudnn.flags(allow_tf32=False):
            return compare()
    finally:
        torch.backends.cuda.matmul.allow_tf32 = previous


def train(options):
    if options.epochs < 1 or options.patience < 1:
        raise ValueError("epochs and patience must be positive")
    seed_all(options.seed)
    device = torch.device(options.device)
    training = ClinicalDataset(options.dataset, "train", options.seed)
    validation = ClinicalDataset(options.dataset, "val", options.seed)
    model = load_model(options.checkpoint, options.source)
    layers = adapt(model, options.rank, options.alpha, options.dropout)
    model.to(device)
    adapters = [p for p in model.image_encoder.parameters() if p.requires_grad]
    decoder = list(model.mask_decoder.parameters())
    optimizer = torch.optim.AdamW([
        {"params": adapters, "lr": options.lora_lr},
        {"params": decoder, "lr": options.decoder_lr},
    ], weight_decay=0.01)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=options.epochs)
    use_amp = device.type == "cuda" and torch.cuda.is_bf16_supported() and not options.fp32
    gpu = torch.cuda.get_device_name(device) if device.type == "cuda" else "CPU"
    count = sum(p.numel() for p in adapters + decoder)
    print(f"device={device} ({gpu}) bf16={use_amp} train={len(training)} val={len(validation)} LoRA_layers={layers} trainable={count}", flush=True)
    options.run_dir.mkdir(parents=True, exist_ok=True)
    options.output_dir.mkdir(parents=True, exist_ok=True)
    config = {name: str(value) if isinstance(value, Path) else value for name, value in vars(options).items()}
    (options.run_dir / "run_config.json").write_text(json.dumps(config, indent=2) + "\n")
    best, best_epoch = -math.inf, 0
    generator = torch.Generator().manual_seed(options.seed)
    with (options.run_dir / "metrics.csv").open("w", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(("epoch", "train_loss", "val_dice", "val_iou"))
        for epoch in range(1, options.epochs + 1):
            started = time.monotonic()
            training.epoch = epoch
            training_modes(model, True)
            losses = []
            for order, index in enumerate(torch.randperm(len(training), generator=generator).tolist(), 1):
                sample = training[index]
                optimizer.zero_grad(set_to_none=True)
                loss = training_loss(model, sample, device, use_amp)
                if not torch.isfinite(loss):
                    raise FloatingPointError(f"non-finite loss at epoch {epoch} step {order}")
                loss.backward()
                torch.nn.utils.clip_grad_norm_(adapters + decoder, 1.0, error_if_nonfinite=True)
                optimizer.step()
                losses.append(float(loss.detach()))
                if epoch == 1 and (order == 1 or order % 10 == 0):
                    print(f"epoch={epoch} step={order}/{len(training)} loss={losses[-1]:.6f}", flush=True)
            scheduler.step()
            training_modes(model, False)
            with torch.inference_mode():
                measured = average([
                    scores(validation_mask(model, sample, device), sample["target"].bool())
                    for sample in validation
                ])
            mean_loss = sum(losses) / len(losses)
            writer.writerow((epoch, mean_loss, measured["dice"], measured["iou"]))
            handle.flush()
            print(f"epoch={epoch} train_loss={mean_loss:.6f} val_dice={measured['dice']:.6f} val_iou={measured['iou']:.6f} seconds={time.monotonic() - started:.1f}", flush=True)
            if measured["dice"] > best:
                best, best_epoch = measured["dice"], epoch
                checked = export_merged_mobilesam_checkpoint(
                    model, options.output_dir / "best_merged_mobile_sam.pt", options.checkpoint, options.source
                ).to(device)
                maximum_error = verify_merged_logits(model, checked, validation[0], device)
                del checked
                print(f"MERGE_PASS official state keys/shapes/dtypes + native load + logits equivalence max_abs={maximum_error:.6g}", flush=True)
            if epoch - best_epoch >= options.patience:
                print(f"early_stop epoch={epoch} best_epoch={best_epoch}", flush=True)
                break
    return best_epoch


def arguments():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", type=Path, default=DATASET)
    parser.add_argument("--source", type=Path, default=SOURCE)
    parser.add_argument("--checkpoint", type=Path, default=CHECKPOINT)
    parser.add_argument("--run-dir", type=Path, default=HERE / "runs/v01")
    parser.add_argument("--output-dir", type=Path, default=HERE / "outputs")
    parser.add_argument("--epochs", type=int, default=60)
    parser.add_argument("--patience", type=int, default=15)
    parser.add_argument("--rank", type=int, default=4)
    parser.add_argument("--alpha", type=float, default=8)
    parser.add_argument("--dropout", type=float, default=0.05)
    parser.add_argument("--lora-lr", type=float, default=1e-4)
    parser.add_argument("--decoder-lr", type=float, default=5e-5)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--device", default="cuda")
    parser.add_argument("--fp32", action="store_true")
    return parser.parse_args()


if __name__ == "__main__":
    train(arguments())
