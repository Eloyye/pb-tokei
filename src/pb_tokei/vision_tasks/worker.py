"""Task Kind registry and the one entry point both Compute Backends run (ADR 0019)."""

from __future__ import annotations

import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from pb_tokei.player_tracking import METHOD_VERSION as PLAYER_METHOD_VERSION
from pb_tokei.player_vision import DEFAULT_DETECTOR_MODEL_ID, DEFAULT_POSE_MODEL_ID, VisionBackend
from pb_tokei.vision_tasks import ball, ball_events, player_layer1
from pb_tokei.vision_tasks.ball import AnyBallBackend
from pb_tokei.vision_tasks.ball_events import BallEventBackend
from pb_tokei.vision_tasks.request import KindVersion, TaskKind, VisionTaskRequest

type AnyBackend = VisionBackend | AnyBallBackend | BallEventBackend


class _Run(Protocol):
    def __call__(
        self,
        request: VisionTaskRequest,
        video_path: Path,
        *,
        backend: Any = None,
        on_progress: Callable[[int, int], None] | None = None,
        cancel: threading.Event | None = None,
    ) -> bytes: ...


class _RunOnInputs(Protocol):
    def __call__(
        self,
        request: VisionTaskRequest,
        video_path: Path,
        *,
        inputs: bytes,
        backend: Any = None,
        on_progress: Callable[[int, int], None] | None = None,
        cancel: threading.Event | None = None,
    ) -> bytes: ...


@dataclass(frozen=True)
class TaskKindSpec:
    """Everything code outside a Task Kind's module needs to know about it."""

    run: _Run | None
    """None for a kind that runs on more than the video, through `run_on_inputs`."""
    cache_key: Callable[[VisionTaskRequest], str]
    prepare: Callable[[VisionTaskRequest], None]
    """Loads only this kind's models, before a `cloud` worker starts timing the run."""
    validate: Callable[[VisionTaskRequest, bytes], object]
    """Decodes a payload, raising `InvalidPayloadError` unless `request` produced it."""
    version: KindVersion
    """What this code computes by default, and what a deployed worker must match."""
    run_on_inputs: _RunOnInputs | None = None
    """Runs a kind that also needs the inputs the app worked out and uploaded."""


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
            models=ball.served_models(),
        ),
    ),
    TaskKind.BALL_EVENTS: TaskKindSpec(
        run=None,
        run_on_inputs=ball_events.run,
        cache_key=ball_events.cache_key,
        prepare=ball_events.prepare,
        validate=ball_events.decode_payload,
        version=KindVersion(
            method_version=ball_events.METHOD_VERSION,
            payload_version=ball_events.PAYLOAD_VERSION,
            models=ball_events.served_models(),
        ),
    ),
}


def prepare_vision_task(request: VisionTaskRequest) -> None:
    TASK_KINDS[request.task_kind].prepare(request)


def run_vision_task(
    request: VisionTaskRequest,
    video_path: Path,
    *,
    inputs: bytes | None = None,
    backend: AnyBackend | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> bytes:
    """Runs `request` over `video_path`, whose first frame is `request.frame_offset`, and returns
    the Task Kind's payload. Without `backend`, uses this process's shared models. A `backend`
    must be the Task Kind's own kind of backend, or the run raises `TypeError`. `inputs` are for a
    Task Kind that `needs_inputs`."""
    spec = TASK_KINDS[request.task_kind]
    if spec.run_on_inputs is not None:
        if inputs is None:
            raise ValueError(f"A {request.task_kind.value} Vision Task needs its inputs")
        return spec.run_on_inputs(
            request,
            video_path,
            inputs=inputs,
            backend=backend,
            on_progress=on_progress,
            cancel=cancel,
        )
    assert spec.run is not None
    return spec.run(request, video_path, backend=backend, on_progress=on_progress, cancel=cancel)


def needs_inputs(kind: TaskKind) -> bool:
    """Whether `kind` runs on more than the video."""
    return TASK_KINDS[kind].run_on_inputs is not None


def cache_key(request: VisionTaskRequest) -> str:
    """The Task Kind's cache key for `request`'s payload."""
    return TASK_KINDS[request.task_kind].cache_key(request)
