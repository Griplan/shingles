"""Exercise MobileSAM wrapper behavior with fake runtime modules and bytes."""

from contextlib import nullcontext
import hashlib
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest

from ai.errors import SegmentationError
from ai.inference import mobile_sam


@pytest.fixture
def runtime(monkeypatch, tmp_path):
    blob = b"synthetic fixture, no model tensors"
    checkpoint = tmp_path / "checkpoint-fixture.bin"
    checkpoint.write_bytes(blob)
    state = object()
    torch = SimpleNamespace(set_num_threads=Mock(), load=Mock(return_value=state), __version__="test-double")
    model = Mock()
    factory = Mock(return_value=model)
    predictor = Mock()
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "mobile_sam", SimpleNamespace(
        SamPredictor=predictor, sam_model_registry={"vit_t": factory},
    ))
    monkeypatch.setattr(mobile_sam, "WEIGHT_BYTES", len(blob))
    monkeypatch.setattr(mobile_sam, "WEIGHT_GIT_BLOB",
                        hashlib.sha1(f"blob {len(blob)}".encode()+b"\x00"+blob).hexdigest())
    return checkpoint, torch, model, factory, predictor, state


def test_loader_validates_and_loads_explicit_path_using_weights_only(runtime):
    path, torch, model, factory, predictor, state = runtime
    wrapper = mobile_sam.MobileSAM(path, threads=2)
    torch.set_num_threads.assert_called_once_with(2)
    factory.assert_called_once_with(checkpoint=None)
    torch.load.assert_called_once_with(path, map_location="cpu", weights_only=True)
    model.load_state_dict.assert_called_once_with(state, strict=True)
    model.to.assert_called_once_with(device="cpu")
    model.eval.assert_called_once_with()
    predictor.assert_called_once_with(model)
    assert wrapper.metadata["weights_sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.mark.parametrize("case,code", [
    ("missing", "MODEL_LOAD_FAILED"), ("wrong_size", "MODEL_CHECKSUM_MISMATCH"),
    ("same_size_wrong_digest", "MODEL_CHECKSUM_MISMATCH"),
])
def test_loader_refuses_unverified_file_before_deserialization(runtime, case, code):
    path, torch, _, factory, _, _ = runtime
    if case == "missing":
        path = path.with_name("missing.bin")
    elif case == "wrong_size":
        path.write_bytes(b"x")
    else:
        path.write_bytes(b"x" * path.stat().st_size)
    with pytest.raises(SegmentationError) as error:
        mobile_sam.MobileSAM(path)
    assert error.value.code == code
    torch.load.assert_not_called()
    factory.assert_not_called()


@pytest.fixture
def fake_predictor():
    predictor = Mock(input_size=(768, 1024))
    wrapper = mobile_sam.MobileSAM.__new__(mobile_sam.MobileSAM)
    wrapper.device = "cpu"
    wrapper.torch = SimpleNamespace(inference_mode=nullcontext)
    wrapper.predictor = predictor
    return wrapper, predictor, np.zeros((12, 16, 3), dtype=np.uint8)


PROMPTS = {"points": [[3, 2, 1]], "box": [1, 1, 8, 9]}


def test_prediction_keeps_original_height_and_width_and_returns_bool(fake_predictor):
    model, predictor, rgb = fake_predictor
    raw = np.zeros((2, 12, 16), dtype=np.uint8)
    raw[1, 2, 3] = 255
    predictor.predict.return_value = raw, np.array([.1, .6]), None
    masks, scores, timings, transform = model.predict(rgb, PROMPTS)
    np.testing.assert_array_equal(masks, raw != 0)
    assert masks.dtype == np.bool_ and masks.shape == (2, 12, 16)
    assert scores.tolist() == [.1, .6]
    assert transform["original_hw"] == [12, 16]
    assert timings["inference_seconds"] >= 0
    assert predictor.set_image.call_args.kwargs == {"image_format": "RGB"}
    predictor.reset_image.assert_called_once_with()


@pytest.mark.parametrize("case,code", [
    ("wrong_shape", "MODEL_OUTPUT_INVALID"), ("nonfinite_score", "MODEL_OUTPUT_INVALID"),
    ("backend_failure", "INFERENCE_FAILED"),
])
def test_invalid_prediction_is_typed_and_always_resets(fake_predictor, case, code):
    model, predictor, rgb = fake_predictor
    if case == "backend_failure":
        predictor.predict.side_effect = RuntimeError("synthetic internal detail")
    elif case == "wrong_shape":
        predictor.predict.return_value = np.zeros((1, 16, 12)), np.array([.4]), None
    else:
        predictor.predict.return_value = np.zeros((1, 12, 16)), np.array([np.nan]), None
    with pytest.raises(SegmentationError) as error:
        model.predict(rgb, PROMPTS)
    assert error.value.code == code
    assert "synthetic internal detail" not in str(error.value)
    predictor.reset_image.assert_called_once_with()
