"""Run the repository's offline regression suites, preserving every exit status."""

import argparse
import os
from pathlib import Path
import shlex
import subprocess
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
PYTHON = "ai/.venv/bin/python"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", choices=("all", "python", "miniprogram", "checks"), default="all")
    options = parser.parse_args()
    env = {**os.environ, "DERMATOME_ENV": "test", "ENABLE_REFERENCE_MATCHING": "1",
           "ENABLE_AI_SEGMENTATION": "0", "PYTHONDONTWRITEBYTECODE": "1",
           "PYTHONPATH": os.pathsep.join(map(str, (ROOT / "backend", ROOT)))}
    suites = {
        "python": [[PYTHON, "-B", "-m", "pytest", "-q", "-p", "no:cacheprovider",
                    "backend/tests", "ai/tests", "tests/contracts"]],
        "miniprogram": [["npm", "--prefix", "miniprogram", "run", "typecheck"],
                        ["npm", "--prefix", "miniprogram", "test"]],
        "checks": [[PYTHON, "-B", "scripts/check_project.py"],
                   [PYTHON, "-B", "scripts/check_atlas.py"],
                   [PYTHON, "-B", "scripts/sync_atlas.py", "--check"],
                   [PYTHON, "-B", "scripts/sync_matching_body.py", "--check"],
                   [PYTHON, "-B", "scripts/check_preview_atlas.py"],
                   [PYTHON, "-B", "scripts/check_miniprogram_packages.py", "--top", "0"],
                   ["git", "diff", "--check"]],
    }
    statuses = []
    for key in suites if options.suite == "all" else (options.suite,):
        for command in suites[key]:
            print(f"\n$ {shlex.join(command)}", flush=True)
            start = perf_counter()
            try:
                code = subprocess.run(command, cwd=ROOT, env=env, check=False).returncode
            except OSError as error:
                print(f"Could not start: {error}", flush=True)
                code = 127
            statuses.append(code)
            print(f"[{key}] exit={code}, elapsed={perf_counter()-start:.2f}s", flush=True)
    return 1 if any(statuses) else 0


if __name__ == "__main__":
    raise SystemExit(main())
