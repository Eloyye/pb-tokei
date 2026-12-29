"""What a `cloud` worker does with one job: run a Vision Task on a clip in object storage and
store the payload under its cache key (ADR 0019).

Vendor-neutral. The Modal wrapper in `pb_tokei.cloud.modal_worker` and the test fakes both call
`run_stored_task`, so a platform move rewrites only the wrapper.
"""

from __future__ import annotations

import math
import tempfile
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict

from pb_tokei.vision_tasks.platform import ObjectStore
from pb_tokei.vision_tasks.request import KindVersion, TaskKind, VisionTaskRequest
from pb_tokei.vision_tasks.worker import (
    TASK_KINDS,
    AnyBackend,
    cache_key,
    needs_inputs,
    prepare_vision_task,
    run_vision_task,
)


@dataclass(frozen=True)
class StoredTaskResult:
    result_key: str
    gpu_seconds: float | None = None
    device: str | None = None

    def to_json(self) -> dict[str, Any]:
        return {
            "result_key": self.result_key,
            "gpu_seconds": self.gpu_seconds,
            "device": self.device,
        }

    @classmethod
    def from_json(cls, data: Mapping[str, Any]) -> StoredTaskResult:
        raw_key = data["result_key"]
        if not isinstance(raw_key, str) or not raw_key:
            raise ValueError("StoredTaskResult.result_key must be a non-empty string")
        raw_seconds = data.get("gpu_seconds")
        gpu_seconds: float | None = None
        if isinstance(raw_seconds, int | float) and not isinstance(raw_seconds, bool):
            value = float(raw_seconds)
            if math.isfinite(value) and value > 0:
                gpu_seconds = value
        raw_device = data.get("device")
        device = raw_device.strip() if isinstance(raw_device, str) and raw_device.strip() else None
        return cls(
            result_key=raw_key,
            gpu_seconds=gpu_seconds,
            device=device if gpu_seconds is not None else None,
        )


class WorkerVersion(BaseModel):
    """What a worker computes, per Task Kind. A deployed worker is usable only if it equals
    `worker_version()` of the local code, because otherwise its payloads would not match a local
    run's. No kinds stands for a deployed worker too old to say what it computes."""

    model_config = ConfigDict(frozen=True)

    kinds: dict[TaskKind, KindVersion]


def worker_version() -> WorkerVersion:
    return WorkerVersion(kinds={kind: spec.version for kind, spec in TASK_KINDS.items()})


def result_key(request: VisionTaskRequest) -> str:
    return f"results/{request.task_kind.value}/{cache_key(request)}"


def inputs_key(request: VisionTaskRequest) -> str:
    """Where the app stores the inputs of a Task Kind that `needs_inputs`."""
    return f"inputs/{request.task_kind.value}/{cache_key(request)}"


def run_stored_task(
    store: ObjectStore,
    request: VisionTaskRequest,
    video_key: str,
    *,
    backend: AnyBackend | None = None,
    device: str | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> StoredTaskResult:
    """Runs `request` on the clip at `video_key` and writes the payload to `result_key(request)`.

    A payload already under that key is kept and reports `gpu_seconds=None`, so a retried job
    does no GPU work and never skews cost telemetry.
    """
    key = result_key(request)
    if store.exists(key):
        return StoredTaskResult(result_key=key, gpu_seconds=None, device=None)
    with tempfile.TemporaryDirectory(prefix="pb-tokei-task-") as tmp:
        video = Path(tmp) / "clip.mp4"
        video.write_bytes(store.get(video_key))
        inputs = store.get(inputs_key(request)) if needs_inputs(request.task_kind) else None
        if backend is None:
            prepare_vision_task(request)
        started = clock()
        payload = run_vision_task(request, video, inputs=inputs, backend=backend)
        elapsed = clock() - started
    store.put(key, payload)
    measured = elapsed if math.isfinite(elapsed) and elapsed > 0 else None
    return StoredTaskResult(
        result_key=key,
        gpu_seconds=measured,
        device=device if measured is not None else None,
    )
