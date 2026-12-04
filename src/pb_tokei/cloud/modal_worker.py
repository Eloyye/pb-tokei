"""The Modal App that runs Vision Tasks on a serverless GPU (ADR 0019).

The thin, Modal-only wrapper around `pb_tokei.vision_tasks.stored.run_stored_task`. Moving to
another platform rewrites this file and `modal_client.py`, nothing else. Modal imports this module
on deploy and again inside each container, so only the standard library and `modal` load at the
top. Deploy it with `pb-tokei cloud deploy`.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import modal

APP_NAME = "pb-tokei-vision"
WORKER_SECRET = "pb-tokei-worker-r2"
"""The Modal Secret holding the worker's own R2 key, as the `PB_TOKEI_R2_*` variables."""

GPU = "L4"
MAX_CONTAINERS = 4
IDLE_SECONDS = 60
"""How long an idle container waits for the next call, so one batch reuses warm containers."""

TASK_TIMEOUT_SECONDS = 300
"""About 3 times a 60-second Play Segment on a cold worker, measured in docs/cloud-gpu.md."""

_MODEL_DIR = "/models"
_MODEL_IDS = ("ustc-community/dfine-small-coco", "usyd-community/vitpose-plus-small")
"""Must equal the defaults in `pb_tokei.player_vision`; tests/test_cloud_gpu.py checks."""

_REPO = Path(__file__).resolve().parents[3]

image = (
    modal.Image.debian_slim(python_version="3.15")
    .uv_sync(str(_REPO), extra_options="--no-dev")
    .env({"PB_TOKEI_MODEL_CACHE_DIR": _MODEL_DIR, "HF_HUB_OFFLINE": "1"})
    .run_commands(
        "HF_HUB_OFFLINE=0 python -c 'import sys; from huggingface_hub import snapshot_download; "
        f'[snapshot_download(m, cache_dir="{_MODEL_DIR}") for m in sys.argv[1:]]\' '
        + " ".join(_MODEL_IDS)
    )
    .add_local_python_source("pb_tokei")
)

app = modal.App(APP_NAME)


@app.function(
    image=image,
    gpu=GPU,
    secrets=[modal.Secret.from_name(WORKER_SECRET)],
    max_containers=MAX_CONTAINERS,
    scaledown_window=IDLE_SECONDS,
    timeout=TASK_TIMEOUT_SECONDS,
)
def player_layer1(request: dict[str, Any], video_key: str) -> dict[str, Any]:
    """Runs one `player_layer1` request on the clip at `video_key`; returns the result key
    and measured GPU time."""
    from pb_tokei.cloud.r2 import R2Config, R2ObjectStore
    from pb_tokei.vision_tasks.request import TaskKind, VisionTaskRequest
    from pb_tokei.vision_tasks.stored import run_stored_task

    parsed = VisionTaskRequest.from_json(request)
    if parsed.task_kind is not TaskKind.PLAYER_LAYER1:
        raise ValueError(f"player_layer1 got a {parsed.task_kind.value} request")
    store = R2ObjectStore.from_config(R2Config.from_env())
    return run_stored_task(store, parsed, video_key, device=GPU).to_json()


@app.function(image=image, timeout=60)
def version() -> dict[str, Any]:
    """The deployed code's `WorkerVersion`. The app compares it with its own before submitting."""
    from pb_tokei.vision_tasks.stored import worker_version

    return worker_version().model_dump()
