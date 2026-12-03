#!/usr/bin/env bash
# Installs the locked Python environment for CI, with the CPU build of the locked torch version.
#
# On Linux the lock resolves torch to its CUDA build, which pulls about 3 GB of nvidia-*, cuda-*
# and triton wheels. CI has no GPU and no test needs them, so skip them. Later `uv run` calls
# need UV_NO_SYNC=1, or uv puts the CUDA build back.
set -euo pipefail
cd "$(dirname "$0")/../.."

skip=(--no-install-package torch)
for package in $(sed -nE 's/^name = "((nvidia|cuda)-[a-z0-9-]+|triton)"$/\1/p' uv.lock); do
  skip+=(--no-install-package "$package")
done
uv sync --locked "${skip[@]}"

torch_version=$(sed -n '/^name = "torch"$/{n;s/^version = "\(.*\)"$/\1/p;}' uv.lock)
uv pip install --no-deps --index-url https://download.pytorch.org/whl/cpu "torch==$torch_version"
