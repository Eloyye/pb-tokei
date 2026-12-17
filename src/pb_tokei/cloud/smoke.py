"""`pb-tokei cloud smoke`: one real Play Segment through the cloud worker, checked against a local
run of the same request (ADR 0019). Manual only. It never runs in CI.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path

from pb_tokei.cloud.clips import upload_play_segment
from pb_tokei.convert import video_sha256
from pb_tokei.player_tracking import DEFAULT_DETECTION_STRIDE, METHOD_VERSION
from pb_tokei.player_vision import (
    DEFAULT_DETECTOR_MODEL_ID,
    DEFAULT_POSE_MODEL_ID,
    RawDetection,
    VisionBackend,
)
from pb_tokei.vision_tasks.platform import ComputePlatform, JobState, JobStatus, ObjectStore
from pb_tokei.vision_tasks.player_layer1 import (
    SegmentDetections,
    decode_payload,
    player_layer1_request,
)
from pb_tokei.vision_tasks.request import VisionTaskRequest
from pb_tokei.vision_tasks.stored import result_key
from pb_tokei.vision_tasks.worker import run_vision_task

MIN_IOU = 0.9
"""Two detections of one frame are the same person when their boxes overlap this much."""

MIN_MATCH_RATE = 0.95
"""A GPU and a laptop round fp16 differently, so a detection scored near the threshold may appear
on one side only. Anything below this rate is a real difference."""


class SmokeError(RuntimeError):
    """The cloud job did not succeed."""


@dataclass(frozen=True)
class FinishedJob:
    job_id: str
    status: JobStatus
    seconds: float
    """Wall time from submit to finish, cold start included."""


def run_cloud_job(
    platform: ComputePlatform,
    request: VisionTaskRequest,
    video_key: str,
    *,
    poll_seconds: float,
    sleep: Callable[[float], None],
    clock: Callable[[], float],
) -> FinishedJob:
    """Submits `request` and polls until it finishes, for the manual cloud checks. The caller
    decides what a failed job means."""
    started = clock()
    job = platform.submit(request, video_key)
    while not (status := platform.poll(job)).state.finished:
        sleep(poll_seconds)
    return FinishedJob(job, status, clock() - started)


@dataclass(frozen=True)
class DetectionComparison:
    local: int
    remote: int
    matched: int
    max_box_error: float
    """Largest coordinate difference between matched boxes, in normalised image units."""

    @property
    def match_rate(self) -> float:
        return self.matched / max(self.local, self.remote, 1)

    @property
    def passed(self) -> bool:
        return self.match_rate >= MIN_MATCH_RATE


@dataclass(frozen=True)
class SmokeResult:
    remote_seconds: float
    """From submit until the job finished, so it includes any cold start."""
    comparison: DetectionComparison


def compare_detections(local: SegmentDetections, remote: SegmentDetections) -> DetectionComparison:
    """Pairs each frame's detections greedily by IoU (at least `MIN_IOU`) and counts the pairs."""
    if local.sample_frames != remote.sample_frames:
        raise ValueError("The runs sampled different frames")
    matched = 0
    max_error = 0.0
    for frame in local.sample_frames:
        mine, theirs = local.detections.get(frame, ()), remote.detections.get(frame, ())
        pairs = sorted(
            ((_iou(a, b), i, j) for i, a in enumerate(mine) for j, b in enumerate(theirs)),
            reverse=True,
        )
        used_mine: set[int] = set()
        used_theirs: set[int] = set()
        for iou, i, j in pairs:
            if iou < MIN_IOU:
                break
            if i in used_mine or j in used_theirs:
                continue
            used_mine.add(i)
            used_theirs.add(j)
            matched += 1
            max_error = max(max_error, _box_error(mine[i], theirs[j]))
    return DetectionComparison(
        local=sum(len(d) for d in local.detections.values()),
        remote=sum(len(d) for d in remote.detections.values()),
        matched=matched,
        max_box_error=max_error,
    )


def run_smoke(
    video: Path,
    start_frame: int,
    end_frame: int,
    *,
    store: ObjectStore,
    platform: ComputePlatform,
    clips_dir: Path,
    local_backend: VisionBackend | None = None,
    on_status: Callable[[str], None] = print,
    poll_seconds: float = 2.0,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> SmokeResult:
    """Uploads frames `start_frame..end_frame` of a converted video, runs `player_layer1` on them
    in the cloud, then runs the same request locally on the whole video and compares."""
    on_status(f"Uploading frames {start_frame}-{end_frame}…")
    clip = upload_play_segment(store, video, start_frame, end_frame, clips_dir)
    request = player_layer1_request(
        video_sha256(video),
        start_frame,
        end_frame,
        stride=DEFAULT_DETECTION_STRIDE,
        detector_model=DEFAULT_DETECTOR_MODEL_ID,
        pose_model=DEFAULT_POSE_MODEL_ID,
        method_version=METHOD_VERSION,
        frame_offset=clip.frame_offset,
    )
    store.delete(result_key(request))

    on_status("Running on the cloud worker…")
    run = run_cloud_job(
        platform, request, clip.key, poll_seconds=poll_seconds, sleep=sleep, clock=clock
    )
    remote_seconds, status = run.seconds, run.status
    if status.state is not JobState.SUCCEEDED:
        raise SmokeError(f"The cloud job {status.state.value}: {status.error or 'no details'}")
    remote = decode_payload(request, platform.fetch(run.job_id))
    on_status(f"Cloud job finished in {remote_seconds:.1f} s. Running locally…")

    local_request = replace(request, frame_offset=0)
    local = decode_payload(
        local_request, run_vision_task(local_request, video, backend=local_backend)
    )
    return SmokeResult(remote_seconds, compare_detections(local, remote))


def _iou(a: RawDetection, b: RawDetection) -> float:
    w = min(a.x2, b.x2) - max(a.x1, b.x1)
    h = min(a.y2, b.y2) - max(a.y1, b.y1)
    if w <= 0 or h <= 0:
        return 0.0
    inter = w * h
    union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter
    return inter / union if union > 0 else 0.0


def _box_error(a: RawDetection, b: RawDetection) -> float:
    return max(abs(a.x1 - b.x1), abs(a.y1 - b.y1), abs(a.x2 - b.x2), abs(a.y2 - b.y2))
