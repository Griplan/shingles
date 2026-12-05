"""Verify prospective private paths without opening files in those directories."""

from pathlib import Path
import subprocess


def test_git_ignores_sensitive_outputs_and_tracks_none_of_the_protected_paths():
    root = Path(__file__).resolve().parents[2]
    protected = [
        ".ai_handoff/task.md",
        "tools/annotation_workspace/raw_input/example.jpg",
        "tools/annotation_workspace/dataset/masks/example.png",
        "models/mobilesam/fixed_test_patients.json",
        "experiments/mobilesam_lora/fixed_test_patients_seed.json",
        "experiments/mobilesam_lora/diagnostics/error_overlays/example.png",
        "experiments/mobilesam_lora/model_registry/v0.1/splits.json",
        "experiments/mobilesam_lora/outputs/compare_vis/example.jpg",
        "tmp/clinical_exports/example.pdf",
        "tmp/patient_exports/example.png",
        "tmp/raw_input/example.jpg",
        "tmp/clinical_masks/example.png",
        "runtime/uploads/example.bin",
        "logs/example.txt",
        "tmp/example.log.1",
        "tmp/example.pt",
        "tmp/example.pth",
    ]
    result = subprocess.run(["git", "check-ignore", "--stdin"], input="\n".join(protected)+"\n",
                            cwd=root, text=True, capture_output=True, check=True)
    assert set(result.stdout.splitlines()) == set(protected)
    tracked = subprocess.run(["git", "ls-files", "--", ".ai_handoff", "tools/annotation_workspace",
                              "models/mobilesam", "experiments/mobilesam_lora/model_registry",
                              "experiments/mobilesam_lora/diagnostics", "*.pt", "*.pth",
                              ":(glob)**/clinical_raw/**", ":(glob)**/clinical_dataset/**",
                              ":(glob)**/raw_input/**", ":(glob)**/clinical_masks/**", "runtime", "logs",
                              ":(glob)**/clinical_exports/**", ":(glob)**/patient_exports/**",
                              ":(glob)**/compare_vis/**"], cwd=root, capture_output=True, check=True)
    assert not tracked.stdout, "A private-path or model-weight entry already exists in the Git index"
