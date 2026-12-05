#!/bin/bash
set -euo pipefail
umask 077

repo="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
cd "$repo"
host=lab-server
remote=dermatome_mobilesam_v01
workspace=tools/annotation_workspace
dataset="$workspace/dataset"
experiment=experiments/mobilesam_lora
source=ai/models/MobileSAM-source
ssh_options=(-o BatchMode=yes -o ConnectTimeout=10 -o IPQoS=none)
transport='ssh -o BatchMode=yes -o ConnectTimeout=10 -o IPQoS=none'
remote_python="${1:?Pass an absolute remote interpreter path}"
if [[ ! "$remote_python" =~ ^/[A-Za-z0-9_./-]+$ ]]; then
    echo "Pass the absolute path to a CUDA-ready remote Python interpreter." >&2
    exit 2
fi

"$workspace/.venv/bin/python" "$workspace/scripts/3_qa_annotations.py"
mode="${2:-smoke}"
if [[ "$mode" = v01 ]]; then
    ssh "${ssh_options[@]}" "$host" bash -s -- "$remote" "$remote_python" "$experiment" <<'REMOTE_START'
set -euo pipefail
umask 077
cd "$HOME/$1"
test "$(stat -c %a .)" = 700
grep -q '^MERGE_PASS' runs/smoke/train.log
test -f runs/smoke/completed
sha256sum -c --quiet runs/smoke/input.sha256
mkdir runs/v01
sbatch --parsable --job-name=mobilesam_v01 --partition=gpu --gres=gpu:1 \
    --cpus-per-task=4 --mem=16G --time=06:00:00 \
    --output=runs/v01/train.log "$3/lab_job.sh" v01 "$2"
REMOTE_START
    exit
elif [[ "$mode" != smoke ]]; then
    echo "Expected smoke or v01." >&2
    exit 1
fi
ssh "${ssh_options[@]}" "$host" bash -s -- "$remote" "$remote_python" <<'REMOTE_SETUP'
set -euo pipefail
umask 077
directory="$HOME/$1"
test ! -L "$directory"
test -x "$2"
sinfo -h -p gpu -o '%P|%a|%G|%t'
if test -e "$directory"; then
    test -d "$directory" && test -O "$directory"
    test ! -e "$directory/runs/v01"
    test ! -e "$directory/runs/smoke"
fi
df -h "$HOME"
available=$(df -Pk "$HOME" | awk 'NR==2 {print $4}')
test "$available" -ge 2097152
mkdir -p "$directory"
chmod 700 "$directory"
deps="$directory/runtime/site-packages"
if ! PYTHONPATH="$deps" "$2" -c 'import timm; assert timm.__version__ == "1.0.15"' >/dev/null 2>&1; then
    mkdir -p "$deps"
    index_options=()
    if test -d "$directory/runtime/wheels"; then
        index_options=(--no-index --find-links "$directory/runtime/wheels")
    fi
    "$2" -m pip --disable-pip-version-check install --no-cache-dir --timeout 15 --retries 1 \
        "${index_options[@]}" \
        --only-binary=:all: --no-deps --target "$deps" \
        timm==1.0.15 huggingface-hub==0.31.4 safetensors==0.5.3
fi
REMOTE_SETUP

transfer="$(mktemp -d)"
trap 'rm -f "$transfer/paths" "$transfer/checksums"; rmdir "$transfer"' EXIT
{
    printf '%s\n' "$dataset/splits.json" "$source/weights/mobile_sam.pt" "$source/LICENSE"
    find "$dataset/images" -maxdepth 1 -type f -name '*.jpg' -print
    find "$dataset/masks" -maxdepth 1 -type f -name '*.png' -print
    find "$source/mobile_sam" -type f -name '*.py' -print
    printf '%s\n' "$experiment/"{dataset.py,model_lora.py,train.py,eval_compare.py,lab_job.sh}
} | LC_ALL=C sort > "$transfer/paths"
files=()
while IFS= read -r path; do
    [[ -f "$path" && ! -L "$path" ]]
    files+=("$path")
    shasum -a 256 "$path"
done < "$transfer/paths" > "$transfer/checksums"
rsync -avzR --timeout=30 --chmod=go-rwx -e "$transport" "${files[@]}" "$host:$remote/"
ssh "${ssh_options[@]}" "$host" "umask 077 && cd '$remote' && mkdir -p runs && mkdir runs/smoke && cat > runs/smoke/input.sha256 && sha256sum -c --quiet runs/smoke/input.sha256" < "$transfer/checksums"
ssh "${ssh_options[@]}" "$host" bash -s -- "$remote" "$remote_python" "$experiment" <<'REMOTE_TRAIN'
set -euo pipefail
umask 077
cd "$HOME/$1"
test "$(stat -c %a .)" = 700
sbatch --parsable --job-name=mobilesam_smoke --partition=gpu --gres=gpu:1 \
    --cpus-per-task=4 --mem=16G --time=00:30:00 \
    --output=runs/smoke/train.log "$3/lab_job.sh" smoke "$2"
REMOTE_TRAIN
