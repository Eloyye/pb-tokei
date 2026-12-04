"""Task Kind registry and the one entry point both Compute Backends run (ADR 0019)."""

from __future__ import annotations

import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from pb_tokei.player_tracking import METHOD_VERSION as PLAYER_METHOD_VERSION
from pb_tokei.player_vision import DEFAULT_DETECTOR_MODEL_ID, DEFAULT_POSE_MODEL_ID, VisionBackend
from pb_tokei.vision_tasks import ball, player_layer1
from pb_tokei.vision_tasks.ball import BallBackend
from pb_tokei.vision_tasks.request import KindVersion, TaskKind, VisionTaskRequest


class _Run(Protocol):
    def __call__(
        self,
        request: VisionTaskRequest,
        video_path: Path,
        *,
        backend: VisionBackend | BallBackend | None = None,
        on_progress: Callable[[int, int], None] | None = None,
        cancel: threading.Event | None = None,
    ) -> bytes: ...


@dataclass(frozen=True)
class TaskKindSpec:
    """Everything code outside a Task Kind's module needs to know about it."""

    run: _Run
    cache_key: Callable[[VisionTaskRequest], str]
    prepare: Callable[[VisionTaskRequest], None]
    """Loads only this kind's models, before a `cloud` worker starts timing the run."""
    validate: Callable[[VisionTaskRequest, bytes], object]
    """Decodes a payload, raising `InvalidPayloadError` unless `request` produced it."""
    version: KindVersion
    """What this code computes by default, and what a deployed worker must match."""


TASK_KINDS: Mapping[TaskKind, TaskKindSpec] = {
    TaskKind.PLAYER_LAYER1: TaskKindSpec(
        run=player_layer1.run,
        cache_key=player_layer1.cache_key,
        prepare=player_layer1.prepare,
        validate=player_layer1.decode_payload,
        version=KindVersion(
            method_version=PLAYER_METHOD_VERSION,
            payload_version=player_layer1.PAYLOAD_VERSION,
            models={
                player_layer1.DETECTOR: DEFAULT_DETECTOR_MODEL_ID,
                player_layer1.POSE: DEFAULT_POSE_MODEL_ID,
            },
        ),
    ),
    TaskKind.BALL: TaskKindSpec(
        run=ball.run,
        cache_key=ball.cache_key,
        prepare=ball.prepare,
        validate=ball.decode_payload,
        version=KindVersion(
            method_version=ball.METHOD_VERSION,
            payload_version=ball.PAYLOAD_VERSION,
            models={ball.BALL: ball.DEFAULT_BALL_MODEL_ID},
        ),
    ),
}


def prepare_vision_task(request: VisionTaskRequest) -> None:
    TASK_KINDS[request.task_kind].prepare(request)


def run_vision_task(
    request: VisionTaskRequest,
    video_path: Path,
    *,
    backend: VisionBackend | BallBackend | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> bytes:
    """Runs `request` over `video_path`, whose first frame is `request.frame_offset`, and returns
    the Task Kind's payload. Without `backend`, uses this process's shared models. A `backend`
    must be the Task Kind's own kind of backend, or the run raises `TypeError`."""
    return TASK_KINDS[request.task_kind].run(
        request, video_path, backend=backend, on_progress=on_progress, cancel=cancel
    )


def cache_key(request: VisionTaskRequest) -> str:
    """The Task Kind's cache key for `request`'s payload."""
    return TASK_KINDS[request.task_kind].cache_key(request)
