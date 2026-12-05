#!/bin/bash
set -euo pipefail
umask 077
cd "$SLURM_SUBMIT_DIR"
test "$(stat -c %a .)" = 700
export TORCH_FORCE_WEIGHTS_ONLY_LOAD=1 PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1
export LC_ALL=C OMP_NUM_THREADS=2 MKL_NUM_THREADS=2
export PYTHONPATH="$PWD/runtime/site-packages"
experiment=experiments/mobilesam_lora
stage="$1"
python="$2"
printf 'job=%s node=%s SLURM_JOB_GPUS=%s CUDA_VISIBLE_DEVICES=%s\n' \
    "$SLURM_JOB_ID" "$SLURMD_NODENAME" "${SLURM_JOB_GPUS:-unknown}" "${CUDA_VISIBLE_DEVICES:-unknown}"
nvidia-smi --query-gpu=index,uuid,name,memory.free --format=csv
"$python" -u - <<'PYTHON'
import cv2, numpy, PIL, timm, torch, torchvision

assert torch.cuda.is_available()
torch.manual_seed(42)
result = torch.randn((16, 16), device="cuda").square().sum()
assert result.isfinite().item() and result.item() > 0
print("GPU_witness", torch.cuda.get_device_name(0), torch.__version__, torch.version.cuda)
print("dependencies", torchvision.__version__, timm.__version__, PIL.__version__, numpy.__version__, cv2.__version__)
PYTHON

if [[ "$stage" = smoke ]]; then
    "$python" -u "$experiment/train.py" --epochs 1 --run-dir runs/smoke --output-dir outputs/smoke
    touch runs/smoke/completed
elif [[ "$stage" = v01 ]]; then
    "$python" -u "$experiment/train.py" --run-dir runs/v01 --output-dir outputs &
    train_pid=$!
    trap 'kill "$train_pid" 2>/dev/null || true' TERM INT
    sleep 12
    nvidia-smi --query-compute-apps=gpu_uuid,pid,used_gpu_memory --format=csv | awk -F, -v pid="$train_pid" '$2+0 == pid'
    wait "$train_pid"
    "$python" -u "$experiment/eval_compare.py" --output-dir outputs
    touch runs/v01/completed
else
    exit 2
fi
