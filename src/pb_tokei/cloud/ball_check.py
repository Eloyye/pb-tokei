"""`pb-tokei cloud ball-check`: one real Play Segment through the cloud worker's `ball` task, for
each ball model given. Nothing runs on this machine: models are compared with each other, not with
a local run. Manual only. It never runs in CI.
"""

from __future__ import annotations

import math
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

from pb_tokei.cloud.clips import upload_play_segment
from pb_tokei.cloud.cost import DEFAULT_GPU, GPU_PRICE_PER_SECOND_USD
from pb_tokei.cloud.smoke import run_cloud_job
from pb_tokei.convert import video_sha256
from pb_tokei.vision_tasks.ball import (
    BALL_WEIGHTS,
    METHOD_VERSION,
    BallPoint,
    SegmentBall,
    ball_request,
    decode_payload,
)
from pb_tokei.vision_tasks.platform import ComputePlatform, JobState, ObjectStore
from pb_tokei.vision_tasks.stored import result_key

MAX_FRAMES = 3600
"""One minute at 60 fps: enough to see a model work, and a few cents at most."""

AGREE_PX = 10.0
"""Two models agree on a frame when both find the ball within this many source pixels."""


class BallCheckError(RuntimeError):
    """A cloud job did not succeed, or returned the wrong frames."""


@dataclass(frozen=True)
class ModelRun:
    model: str
    seconds: float
    """Wall time from submit to finish, cold start included."""
    gpu_seconds: float | None
    device: str | None
    points: tuple[BallPoint | None, ...]

    @property
    def found(self) -> int:
        return sum(p is not None for p in self.points)

    @property
    def cost_usd(self) -> float | None:
        if self.gpu_seconds is None:
            return None
        return self.gpu_seconds * GPU_PRICE_PER_SECOND_USD[DEFAULT_GPU]


@dataclass(frozen=True)
class Agreement:
    both: int
    """Frames where both models found the ball."""
    close: int
    """Of those, frames where they are within `AGREE_PX`."""
    largest_px: float


def agreement(
    a: Sequence[BallPoint | None], b: Sequence[BallPoint | None], width: int, height: int
) -> Agreement:
    """How two models' points for the same frames compare, in source pixels."""
    distances = [
        math.hypot((p.x - q.x) * width, (p.y - q.y) * height)
        for p, q in zip(a, b, strict=True)
        if p is not None and q is not None
    ]
    return Agreement(
        both=len(distances),
        close=sum(d <= AGREE_PX for d in distances),
        largest_px=max(distances, default=0.0),
    )


def run_ball_check(
    video: Path,
    start_frame: int,
    end_frame: int,
    models: Sequence[str],
    *,
    store: ObjectStore,
    platform: ComputePlatform,
    clips_dir: Path,
    on_status: Callable[[str], None] = print,
    poll_seconds: float = 2.0,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> list[ModelRun]:
    """Uploads frames `start_frame..end_frame` of a converted video and runs the `ball` task on
    them in the cloud once per model, in order, each fresh rather than from a stored result."""
    if not models:
        raise ValueError("Give at least one ball model")
    if unknown := [m for m in models if m not in BALL_WEIGHTS]:
        raise ValueError(f"Unknown ball model: {', '.join(unknown)}")
    if not 0 <= start_frame <= end_frame:
        raise ValueError(f"Frames {start_frame}-{end_frame} are not a range")
    if (frames := end_frame - start_frame + 1) > MAX_FRAMES:
        raise ValueError(f"{frames} frames is over the check's limit of {MAX_FRAMES}")

    on_status(f"Uploading frames {start_frame}-{end_frame}…")
    clip = upload_play_segment(store, video, start_frame, end_frame, clips_dir)
    sha = video_sha256(video)
    runs = []
    for model in models:
        request = ball_request(
            sha,
            start_frame,
            end_frame,
            model=model,
            method_version=METHOD_VERSION,
            frame_offset=clip.frame_offset,
        )
        store.delete(result_key(request))
        on_status(f"Running {model} on the cloud worker…")
        job = run_cloud_job(
            platform, request, clip.key, poll_seconds=poll_seconds, sleep=sleep, clock=clock
        )
        status = job.status
        if status.state is not JobState.SUCCEEDED:
            raise BallCheckError(
                f"The {model} job {status.state.value}: {status.error or 'no details'}"
            )
        result: SegmentBall = decode_payload(request, platform.fetch(job.job_id))
        if len(result.points) != frames:
            raise BallCheckError(f"{model} returned {len(result.points)} frames, not {frames}")
        runs.append(
            ModelRun(
                model=model,
                seconds=job.seconds,
                gpu_seconds=status.metrics.gpu_seconds if status.metrics else None,
                device=status.metrics.device if status.metrics else None,
                points=result.points,
            )
        )
    return runs
