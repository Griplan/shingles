import argparse
import json
from pathlib import Path
import tempfile

from PIL import Image, ImageDraw
import torch

from eval_compare import evaluate
from model_lora import CHECKPOINT, SOURCE
from train import train


def test_synthetic(device):
    torch.set_num_threads(2)
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        for key in ("images", "masks"):
            (root / key).mkdir()
        splits = {"status": "ready"}
        for index, split in enumerate(("train", "val", "test"), 1):
            patient = f"P{index:03d}"
            stem = f"{patient}_{index:024x}"
            image = Image.new("RGB", (192, 144), "#c38e73")
            mask = Image.new("L", image.size)
            for bounds, shade in (((25, 30, 90, 100), "#962748"), ((120, 90, 140, 113), "#892941")):
                ImageDraw.Draw(image).ellipse(bounds, fill=shade)
                ImageDraw.Draw(mask).ellipse(bounds, fill=255)
            image.save(root / "images" / f"{stem}.jpg")
            mask.save(root / "masks" / f"{stem}.png")
            splits[split] = {"patients": [patient], "samples": [
                {"patient_id": patient, "image": f"images/{stem}.jpg", "mask": f"masks/{stem}.png"}
            ]}
        (root / "splits.json").write_text(json.dumps(splits))
        options = argparse.Namespace(
            dataset=root, source=SOURCE, checkpoint=CHECKPOINT, run_dir=root / "runs",
            output_dir=root / "outputs", epochs=1, patience=15, rank=4, alpha=8, dropout=0.05,
            lora_lr=1e-4, decoder_lr=5e-5, seed=42, device=device, fp32=device == "cpu",
        )
        assert train(options) == 1
        evaluate(options)
        summary = json.loads((options.output_dir / "eval_summary.json").read_text())
        assert summary["val"]["images"] == summary["test"]["images"] == 1
        assert len(list((options.output_dir / "compare_vis").rglob("*.jpg"))) == 2
        print("SYNTHETIC_SMOKE_PASS", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--device", default="cpu")
    test_synthetic(parser.parse_args().device)
