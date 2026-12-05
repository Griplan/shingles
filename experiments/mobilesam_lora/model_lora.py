from pathlib import Path
import sys
import tempfile

import torch
from torch import nn


HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
SOURCE = REPO / "ai/models/MobileSAM-source"
CHECKPOINT = SOURCE / "weights/mobile_sam.pt"


def registry(source=SOURCE):
    source = source.resolve()
    if not (source / "mobile_sam").is_dir():
        raise FileNotFoundError(source)
    sys.path.insert(0, str(source))
    import mobile_sam

    if not Path(mobile_sam.__file__).resolve().is_relative_to(source):
        raise ImportError("mobile_sam was imported from the wrong source directory")
    return mobile_sam.sam_model_registry


def load_model(checkpoint, source=SOURCE):
    model = registry(source)["vit_t"]()
    state = torch.load(checkpoint, map_location="cpu", weights_only=True)
    model.load_state_dict(state, strict=True)
    return model.eval()


class LoRALinear(nn.Module):
    def __init__(self, base, rank, alpha, dropout):
        super().__init__()
        self.base = base
        self.a = nn.Linear(base.in_features, rank, bias=False)
        self.b = nn.Linear(rank, base.out_features, bias=False)
        self.dropout = nn.Dropout(dropout)
        self.scale = alpha / rank
        nn.init.zeros_(self.b.weight)

    def forward(self, inputs):
        return self.base(inputs) + self.b(self.a(self.dropout(inputs))) * self.scale


def adapt(model, rank=4, alpha=8, dropout=0.05):
    if rank < 1 or alpha <= 0 or not 0 <= dropout < 1:
        raise ValueError("invalid LoRA hyperparameters")
    model.requires_grad_(False)
    layers = [
        (name, layer) for name, layer in model.image_encoder.named_modules()
        if isinstance(layer, nn.Linear) and name.endswith((".attn.qkv", ".attn.proj"))
    ]
    if not layers:
        raise ValueError("TinyViT attention linears were not found")
    for name, layer in layers:
        parent, attribute = name.rsplit(".", 1)
        setattr(model.image_encoder.get_submodule(parent), attribute, LoRALinear(layer, rank, alpha, dropout))
    model.mask_decoder.requires_grad_(True)
    return len(layers)


def training_modes(model, enabled):
    model.eval()
    model.mask_decoder.train(enabled)
    for module in model.image_encoder.modules():
        if isinstance(module, LoRALinear):
            module.train(enabled)


def predict_logits(model, image, box, device):
    inputs = image.to(device, non_blocking=True)
    embedding = model.image_encoder(model.preprocess(inputs).unsqueeze(0))
    with torch.no_grad():
        sparse, dense = model.prompt_encoder(None, box.to(device).reshape(1, 4), None)
        position = model.prompt_encoder.get_dense_pe()
    masks, _ = model.mask_decoder(embedding, position, sparse, dense, multimask_output=False)
    return masks


@torch.no_grad()
def export_merged_mobilesam_checkpoint(model, destination, checkpoint=CHECKPOINT, source=SOURCE):
    destination.parent.mkdir(parents=True, exist_ok=True)
    state = {name: value.detach().cpu() for name, value in model.state_dict().items()}
    for name, layer in model.named_modules():
        if isinstance(layer, LoRALinear):
            base = state.pop(f"{name}.base.weight")
            matrix_a = state.pop(f"{name}.a.weight")
            matrix_b = state.pop(f"{name}.b.weight")
            state[f"{name}.weight"] = (base.float() + (matrix_b.float() @ matrix_a.float()) * layer.scale).to(base.dtype)
            if layer.base.bias is not None:
                state[f"{name}.bias"] = state.pop(f"{name}.base.bias")
    official = torch.load(checkpoint, map_location="cpu", weights_only=True)
    if state.keys() != official.keys() or any(
        state[name].shape != baseline.shape or state[name].dtype != baseline.dtype
        for name, baseline in official.items()
    ):
        raise ValueError("merged checkpoint does not match the official key/shape/dtype structure")
    if any(not tensor.isfinite().all() for tensor in state.values()):
        raise ValueError("merged checkpoint contains non-finite values")
    with tempfile.NamedTemporaryFile(dir=destination.parent, suffix=".pt") as handle:
        torch.save(state, handle)
        handle.flush()
        checked = registry(source)["vit_t"](checkpoint=handle.name).eval()
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as output:
            output_path = Path(output.name)
            handle.seek(0)
            output.write(handle.read())
        output_path.replace(destination)
    return checked
