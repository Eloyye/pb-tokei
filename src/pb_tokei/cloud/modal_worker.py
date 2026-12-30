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
BALL_TIMEOUT_SECONDS = 600
"""For every ball model, sized for the slowest: about 3 times a 60-second Play Segment (3,600
frames) at `cost.OVERLAP_GPU_SECONDS_PER_FRAME`. Worked out from that figure, as the full job hasn't
been timed with overlapping windows."""

_MODEL_DIR = "/models"
"""The model cache. The image bakes the player models; a ball model's weights are fetched there on
first use, through `ball.ensure_weights` and the worker's R2 key."""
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
    return _run(request, video_key, "player_layer1")


@app.function(
    image=image,
    gpu=GPU,
    secrets=[modal.Secret.from_name(WORKER_SECRET)],
    max_containers=MAX_CONTAINERS,
    scaledown_window=IDLE_SECONDS,
    timeout=BALL_TIMEOUT_SECONDS,
)
def ball(request: dict[str, Any], video_key: str) -> dict[str, Any]:
    """Runs one `ball` request on the clip at `video_key`; returns the result key and measured
    GPU time."""
    return _run(request, video_key, "ball")


@app.function(
    image=image,
    gpu=GPU,
    secrets=[modal.Secret.from_name(WORKER_SECRET)],
    max_containers=MAX_CONTAINERS,
    scaledown_window=IDLE_SECONDS,
    timeout=TASK_TIMEOUT_SECONDS,
)
def ball_events(request: dict[str, Any], video_key: str) -> dict[str, Any]:
    """Runs one `ball_events` request on the clip at `video_key` and the inputs the app stored;
    returns the result key and measured GPU time."""
    return _run(request, video_key, "ball_events")


def _run(request: dict[str, Any], video_key: str, kind: str) -> dict[str, Any]:
    """Runs `request` if it is of the function's Task Kind `kind`."""
    from pb_tokei.cloud.r2 import R2Config, R2ObjectStore
    from pb_tokei.vision_tasks.request import TaskKind, VisionTaskRequest
    from pb_tokei.vision_tasks.stored import run_stored_task

    parsed = VisionTaskRequest.from_json(request)
    if parsed.task_kind is not TaskKind(kind):
        raise ValueError(f"{kind} got a {parsed.task_kind.value} request")
    store = R2ObjectStore.from_config(R2Config.from_env())
    return run_stored_task(store, parsed, video_key, device=GPU).to_json()


@app.function(image=image, timeout=60)
def version() -> dict[str, Any]:
    """The deployed code's `WorkerVersion`. The app compares it with its own before submitting."""
    from pb_tokei.vision_tasks.stored import worker_version

    return worker_version().model_dump()
