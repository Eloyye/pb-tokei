"""What a `cloud` worker does with one job: run a Vision Task on a clip in object storage and
store the payload under its cache key (ADR 0019).

Vendor-neutral. The Modal wrapper in `pb_tokei.cloud.modal_worker` and the test fakes both call
`run_stored_task`, so a platform move rewrites only the wrapper.
"""

from __future__ import annotations

import tempfile
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from pb_tokei.player_tracking import METHOD_VERSION
from pb_tokei.player_vision import DEFAULT_DETECTOR_MODEL_ID, DEFAULT_POSE_MODEL_ID, VisionBackend
from pb_tokei.vision_tasks.platform import ObjectStore
from pb_tokei.vision_tasks.player_layer1 import DETECTOR, PAYLOAD_VERSION, POSE
from pb_tokei.vision_tasks.request import VisionTaskRequest
from pb_tokei.vision_tasks.worker import cache_key, run_vision_task


class WorkerVersion(BaseModel):
    """What a worker computes. A deployed worker is usable only if it equals `worker_version()`
    of the local code, because otherwise its payloads would not match a local run's."""

    model_config = ConfigDict(frozen=True)

    method_version: int
    payload_version: int
    models: dict[str, str]


def worker_version() -> WorkerVersion:
    return WorkerVersion(
        method_version=METHOD_VERSION,
        payload_version=PAYLOAD_VERSION,
        models={DETECTOR: DEFAULT_DETECTOR_MODEL_ID, POSE: DEFAULT_POSE_MODEL_ID},
    )


def result_key(request: VisionTaskRequest) -> str:
    return f"results/{request.task_kind.value}/{cache_key(request)}"


def run_stored_task(
    store: ObjectStore,
    request: VisionTaskRequest,
    video_key: str,
    *,
    backend: VisionBackend | None = None,
) -> str:
    """Runs `request` on the clip at `video_key` and writes the payload to `result_key(request)`,
    which it returns. A payload already under that key is kept, so a retried job does no work."""
    key = result_key(request)
    if store.exists(key):
        return key
    with tempfile.TemporaryDirectory(prefix="pb-tokei-task-") as tmp:
        video = Path(tmp) / "clip.mp4"
        video.write_bytes(store.get(video_key))
        payload = run_vision_task(request, video, backend=backend)
    store.put(key, payload)
    return key
