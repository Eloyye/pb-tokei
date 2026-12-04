"""Task Kind registry and the one entry point both Compute Backends run (ADR 0019)."""

from __future__ import annotations

import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from pb_tokei.player_vision import VisionBackend
from pb_tokei.vision_tasks import player_layer1
from pb_tokei.vision_tasks.request import TaskKind, VisionTaskRequest


class _Run(Protocol):
    def __call__(
        self,
        request: VisionTaskRequest,
        video_path: Path,
        *,
        backend: VisionBackend | None = None,
        on_progress: Callable[[int, int], None] | None = None,
        cancel: threading.Event | None = None,
    ) -> bytes: ...


@dataclass(frozen=True)
class TaskKindSpec:
    run: _Run
    cache_key: Callable[[VisionTaskRequest], str]
    prepare: Callable[[VisionTaskRequest], None] | None = None


TASK_KINDS: Mapping[TaskKind, TaskKindSpec] = {
    TaskKind.PLAYER_LAYER1: TaskKindSpec(
        run=player_layer1.run,
        cache_key=player_layer1.cache_key,
        prepare=player_layer1.prepare,
    ),
}


def prepare_vision_task(request: VisionTaskRequest) -> None:
    prepare = TASK_KINDS[request.task_kind].prepare
    if prepare is not None:
        prepare(request)


def run_vision_task(
    request: VisionTaskRequest,
    video_path: Path,
    *,
    backend: VisionBackend | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
) -> bytes:
    """Runs `request` over `video_path`, whose first frame is `request.frame_offset`, and returns
    the Task Kind's payload. Without `backend`, uses this process's shared models."""
    return TASK_KINDS[request.task_kind].run(
        request, video_path, backend=backend, on_progress=on_progress, cancel=cancel
    )


def cache_key(request: VisionTaskRequest) -> str:
    """The Task Kind's cache key for `request`'s payload."""
    return TASK_KINDS[request.task_kind].cache_key(request)
