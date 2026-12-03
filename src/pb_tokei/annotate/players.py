"""Background Player Tracking service and HTTP response models for `pb-tokei annotate`."""

from __future__ import annotations

import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from enum import StrEnum
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, Field

from pb_tokei import convert
from pb_tokei.annotate.cloud_tracking import (
    MAX_CLOUD_ITEMS,
    POLL_SECONDS,
    CloudJobLog,
    CloudPhase,
    CloudServices,
    CloudSetupError,
    SavedCloudJob,
    default_cloud_services,
    worker_mismatch,
)
from pb_tokei.annotate.jobs import ActiveJob, BackgroundJobState
from pb_tokei.calibration import CourtMapping
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.cloud.clips import clip_frame_offset, clip_key
from pb_tokei.player_tracking import (
    DEFAULT_DETECTION_STRIDE,
    OPPOSITE_END_FLIP_Y_FT,
    PlayerTrackingCache,
)
from pb_tokei.player_vision import (
    DEFAULT_DETECTOR_MODEL_ID,
    DEFAULT_POSE_MODEL_ID,
    DeviceKind,
    DevicePreference,
    PlayerTrackingCancelledError,
    VisionBackend,
    select_device,
)
from pb_tokei.rally_log import (
    AnchorKind,
    Calibration,
    CameraView,
    Certainty,
    MatchId,
    MatchRoster,
    PlayerAnchor,
    PlayerId,
    PlaySegment,
    TeamEnd,
    TeamId,
    Zone,
)
from pb_tokei.vision_tasks.platform import ComputeBackend, JobState, JobStatus
from pb_tokei.vision_tasks.player_layer1 import (
    DETECTOR,
    PAYLOAD_VERSION,
    POSE,
    InvalidPayloadError,
    decode_payload,
    shared_backend,
)
from pb_tokei.vision_tasks.request import VisionTaskRequest
from pb_tokei.vision_tasks.stored import WorkerVersion, result_key
from pb_tokei.vision_tasks.worker import run_vision_task

MAX_PLAYER_FRAME_WINDOW = 2_000
_MAX_POLL_FAILURES = 5


class PlayerTrackingStatus(StrEnum):
    NO_VIDEO = "no_video"
    IDLE = "idle"
    TRACKING = "tracking"
    READY = "ready"
    ERROR = "error"


class PlayerAnchorIO(BaseModel):
    """One operator-placed Player anchor on a frame, in normalised image coordinates (0 to 1)."""

    frame: int = Field(ge=0)
    player_id: UUID
    kind: AnchorKind
    image_x: float = Field(ge=0, le=1)
    image_y: float = Field(ge=0, le=1)

    def to_domain(self) -> PlayerAnchor:
        return PlayerAnchor(
            frame=self.frame,
            player_id=PlayerId(self.player_id),
            kind=self.kind,
            image_x=self.image_x,
            image_y=self.image_y,
        )

    @classmethod
    def from_domain(cls, anchor: PlayerAnchor) -> PlayerAnchorIO:
        return PlayerAnchorIO(
            frame=anchor.frame,
            player_id=anchor.player_id,
            kind=anchor.kind,
            image_x=anchor.image_x,
            image_y=anchor.image_y,
        )


class TeamEndIO(BaseModel):
    """Which Team plays at the near end (y < 0, Main View camera end) from a frame onward."""

    effective_from_frame: int = Field(ge=0)
    near_team_id: UUID

    def to_domain(self) -> TeamEnd:
        return TeamEnd(
            effective_from_frame=self.effective_from_frame,
            near_team_id=TeamId(self.near_team_id),
        )

    @classmethod
    def from_domain(cls, team_end: TeamEnd) -> TeamEndIO:
        return TeamEndIO(
            effective_from_frame=team_end.effective_from_frame,
            near_team_id=team_end.near_team_id,
        )


class TrackingSegment(BaseModel):
    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=0)
    camera_view: CameraView


class TrackPlayersIn(BaseModel):
    """Enqueues one Play Segment, or all mapped Play Segments when segment is omitted."""

    segment: TrackingSegment | None = None
    priority_frame: int | None = Field(default=None, ge=0)
    front: bool = Field(
        default=False, description="Put the requested work first in the waiting queue."
    )
    device: DevicePreference = "auto"
    backend: ComputeBackend = Field(
        default=ComputeBackend.LOCAL,
        description="The Compute Backend the new items run on. Cloud is never the default.",
    )
    wait: bool = False


class ReorderTrackingIn(BaseModel):
    """Places a waiting item before or after another waiting item of the same Compute Backend,
    or at the front of that backend's waiting items."""

    relative_to: UUID | None = None
    placement: Literal["before", "after"] = "before"


class TrackingItemState(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    DONE = "done"
    ERROR = "error"
    CANCELLED = "cancelled"


_ACTIVE_STATES = (TrackingItemState.QUEUED, TrackingItemState.RUNNING)


class TrackingItemOut(TrackingSegment):
    id: UUID
    match_id: UUID
    status: TrackingItemState
    backend: ComputeBackend
    phase: CloudPhase | None = Field(description="Where a running cloud item is.")


class PlayerTrackingSpanOut(TrackingSegment):
    """Layer 1 tracking status for one Play Segment."""

    tracked: bool
    mapped: bool
    status: TrackingItemState | Literal["pending"]
    item_id: UUID | None
    backend: ComputeBackend | None = Field(description="The Compute Backend of `item_id`.")
    phase: CloudPhase | None = Field(description="Where an active cloud item is.")
    cancelling: bool
    error: str | None


class PlayerTrackingOut(BaseModel):
    """Player Tracking status, progress %, active device badge, and per-segment spans."""

    status: PlayerTrackingStatus
    error: str | None
    device: DeviceKind | None
    progress: float = Field(
        description=(
            "Percent of samples processed for this Match's running item, or percent of its "
            "Play Segments tracked when it has no running item."
        )
    )
    tracked_segments: int
    total_segments: int
    spans: list[PlayerTrackingSpanOut]
    queue: list[TrackingItemOut]
    opposite_end_flip_y_ft: float = OPPOSITE_END_FLIP_Y_FT


class TrackedPlayerOut(BaseModel):
    """One Player's resolved court position, Zone, and Settled fact on one frame."""

    player_id: UUID
    position_x: float | None
    position_y: float | None
    position_certainty: Certainty
    zone: Zone | None
    settled: bool | None
    settled_certainty: Certainty
    image_x: float | None
    image_y: float | None
    bbox: list[float] | None
    anchor_kind: AnchorKind | None


class FrameDetectionOut(BaseModel):
    """One kept court-area person detection on a frame (for Monitor boxes and anchor clicks)."""

    x1: float
    y1: float
    x2: float
    y2: float
    foot_x: float
    foot_y: float
    score: float
    ankles_visible: bool
    feet_cropped: bool
    court_x: float | None
    court_y: float | None
    player_id: UUID | None


class PlayerTrackingFrameOut(BaseModel):
    """Resolved Player positions and visible detections for one frame."""

    frame: int
    near_team_id: UUID | None
    players: list[TrackedPlayerOut]
    detections: list[FrameDetectionOut]


class PlayerTrackingFramesOut(BaseModel):
    """Windowed per-frame detections and resolved Player positions, Zones, and Settled facts."""

    start_frame: int
    end_frame: int
    frames: list[PlayerTrackingFrameOut]


@dataclass(eq=False)
class _TrackingItem:
    match_id: MatchId
    video_path: Path
    segment: PlaySegment
    preference: DevicePreference
    backend: ComputeBackend = ComputeBackend.LOCAL
    id: UUID = field(default_factory=uuid4)
    status: TrackingItemState = TrackingItemState.QUEUED
    error: str | None = None
    device: DeviceKind | None = None
    progress: float = 0.0
    phase: CloudPhase | None = None
    video_sha256: str | None = None
    job: SavedCloudJob | None = None
    """The submitted cloud job, once there is one."""
    stopped: bool = False
    """A Rally Log switch stopped polling this item's job without cancelling it."""
    cancel: threading.Event = field(default_factory=threading.Event)
    wake: threading.Event = field(default_factory=threading.Event)
    """Ends a cloud item's wait between polls early, on cancel or stop."""
    done: threading.Event = field(default_factory=threading.Event)

    def snapshot(self) -> TrackingItemOut:
        return TrackingItemOut(
            id=self.id,
            match_id=self.match_id,
            start_frame=self.segment.start_frame,
            end_frame=self.segment.end_frame,
            camera_view=self.segment.camera_view,
            status=self.status,
            backend=self.backend,
            phase=self.phase,
        )

    @property
    def label(self) -> str:
        where = " on cloud" if self.backend is ComputeBackend.CLOUD else ""
        return f"Player tracking{where} ({self.segment.start_frame}-{self.segment.end_frame})"


class _StoppedError(Exception):
    """A cloud item stopped polling for a Rally Log switch. Its job keeps running."""


class PlayerTrackingService:
    """One shared Player Tracking queue across Matches (ADR 0017, ADR 0019).

    Local items run on one worker, one at a time. Cloud items run on a separate dispatcher, up to
    `MAX_CLOUD_ITEMS` at once, alongside the local worker. Each backend keeps its own order.
    Layer 2 is solved on demand.
    """

    def __init__(
        self,
        cache_dir: Path,
        motion_cache: CameraMotionCache,
        *,
        backend_factory: Callable[[DevicePreference], VisionBackend] | None = None,
        cloud_factory: Callable[[], CloudServices] = default_cloud_services,
        poll_seconds: float = POLL_SECONDS,
        stride: int = DEFAULT_DETECTION_STRIDE,
        detector_model: str | None = None,
        pose_model: str | None = None,
    ) -> None:
        self._cache = PlayerTrackingCache(
            cache_dir,
            stride=stride,
            detector_model=DEFAULT_DETECTOR_MODEL_ID if detector_model is None else detector_model,
            pose_model=DEFAULT_POSE_MODEL_ID if pose_model is None else pose_model,
        )
        self._motion_cache = motion_cache
        self._backend_factory = backend_factory
        self._cloud_factory = cloud_factory
        self._cloud: CloudServices | None = None
        self._cloud_lock = threading.Lock()
        self._worker_verdict: tuple[str | None] | None = None
        """The version check's result for the current cloud batch, or None until checked."""
        self._poll_seconds = poll_seconds
        self._jobs = CloudJobLog(cache_dir)
        self._lock = threading.Lock()
        self._items: dict[MatchId, dict[PlaySegment, _TrackingItem]] = {}
        self._waiting: dict[ComputeBackend, list[_TrackingItem]] = {b: [] for b in ComputeBackend}
        self._running: _TrackingItem | None = None
        self._cloud_running: list[_TrackingItem] = []
        self._worker: threading.Thread | None = None
        self._cloud_threads: set[threading.Thread] = set()
        self._default_device: DeviceKind | None = None
        self._closed = False
        self._resume_saved_jobs()

    @property
    def cache(self) -> PlayerTrackingCache:
        return self._cache

    def tracked_segments(self, video_sha256: str | None, segments: Sequence[PlaySegment]) -> int:
        """How many Play Segments have Layer 1 detections cached. Only checks the files exist."""
        if video_sha256 is None:
            return 0
        return sum(self._cache.has_layer1(video_sha256, segment) for segment in segments)

    def active_jobs(self) -> list[ActiveJob]:
        jobs: list[ActiveJob] = []
        with self._lock:
            running = [] if self._running is None else [self._running]
            for item in running + self._cloud_running:
                if not item.cancel.is_set():
                    jobs.append(
                        ActiveJob(
                            match_id=item.match_id,
                            label=item.label,
                            state=BackgroundJobState.RUNNING,
                        )
                    )
            for backend in ComputeBackend:
                for item in self._waiting[backend]:
                    if not item.cancel.is_set():
                        jobs.append(
                            ActiveJob(
                                match_id=item.match_id,
                                label=item.label,
                                state=BackgroundJobState.QUEUED,
                            )
                        )
        return jobs

    def close(self) -> None:
        """Stops all work before a Rally Log switch and waits for it.

        Cancels local items and cloud items not yet submitted. Submitted cloud jobs keep running:
        polling stops, and the next server for this Rally Log picks them up from the saved jobs.
        """
        with self._lock:
            self._closed = True
            for backend in ComputeBackend:
                for item in self._waiting[backend][:]:
                    self._cancel_item(item)
            if self._running is not None:
                self._cancel_item(self._running)
            for item in self._cloud_running:
                if item.job is None:
                    self._cancel_item(item)
                else:
                    item.stopped = True
                    item.wake.set()
            threads = [self._worker, *self._cloud_threads]
        for thread in threads:
            if thread is not None:
                thread.join()

    def _detected_device(self) -> DeviceKind | None:
        if self._default_device is not None:
            return self._default_device
        if self._backend_factory is not None:
            try:
                backend = self._backend_factory("auto")
                self._default_device = backend.device
                return self._default_device
            except Exception:
                return None
        try:
            self._default_device = select_device("auto")
        except Exception:
            return None
        return self._default_device

    def _get_backend(self, preference: DevicePreference) -> VisionBackend:
        if self._backend_factory is not None:
            return self._backend_factory(preference)
        return shared_backend(preference, self._cache.detector_model, self._cache.pose_model)

    def _queue_snapshot(self) -> list[TrackingItemOut]:
        """Local items, then cloud items: each backend's running items, then its waiting ones."""

        def current(item: _TrackingItem) -> bool:
            # A retried segment gets a waiting item while the previous one winds down.
            latest = self._items.get(item.match_id, {}).get(item.segment)
            return latest is None or latest is item

        local = [] if self._running is None else [self._running]
        groups = (
            (local, ComputeBackend.LOCAL),
            (self._cloud_running, ComputeBackend.CLOUD),
        )
        queue: list[TrackingItemOut] = []
        for running, backend in groups:
            queue.extend(item.snapshot() for item in running if current(item))
            queue.extend(item.snapshot() for item in self._waiting[backend])
        return queue

    def status(
        self,
        match_id: MatchId,
        video_path: Path | None,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        mapped: set[PlaySegment],
    ) -> PlayerTrackingOut:
        with self._lock:
            items = self._items.get(match_id, {})
            queue = self._queue_snapshot()
            local_running = None
            any_running = False
            spans = []
            for segment in sorted(segments, key=lambda seg: seg.start_frame):
                item = items.get(segment)
                if item is not None and item.video_path != video_path:
                    item = None
                if item is not None and item.status is TrackingItemState.RUNNING:
                    any_running = True
                    if item.backend is ComputeBackend.LOCAL:
                        local_running = item
                tracked = video_sha256 is not None and self._cache.has_layer1(video_sha256, segment)
                if item is not None and item.status in _ACTIVE_STATES:
                    segment_status = item.status
                elif tracked:
                    segment_status = TrackingItemState.DONE
                elif item is not None and item.status is not TrackingItemState.DONE:
                    segment_status = item.status
                else:
                    segment_status = "pending"
                active = item is not None and item.status in _ACTIVE_STATES
                spans.append(
                    PlayerTrackingSpanOut(
                        start_frame=segment.start_frame,
                        end_frame=segment.end_frame,
                        camera_view=segment.camera_view,
                        tracked=tracked,
                        mapped=segment in mapped,
                        status=segment_status,
                        item_id=None if item is None else item.id,
                        backend=None if item is None else item.backend,
                        phase=item.phase if item is not None and active else None,
                        cancelling=bool(
                            item is not None
                            and item.status is TrackingItemState.RUNNING
                            and item.cancel.is_set()
                        ),
                        error=None if tracked or item is None else item.error,
                    )
                )

            tracked_count = sum(span.tracked for span in spans)
            total = len(spans)
            error = next((span.error for span in spans if span.error), None)
            progress = 100.0 * tracked_count / total if total else 0.0
            device = self._default_device
            if video_path is None:
                state = PlayerTrackingStatus.NO_VIDEO
            elif any_running or any(s.status == TrackingItemState.QUEUED for s in spans):
                state = PlayerTrackingStatus.TRACKING
                if local_running is not None:
                    progress = local_running.progress
                    device = local_running.device or device
            elif error is not None:
                state = PlayerTrackingStatus.ERROR
            elif total and tracked_count == total:
                state = PlayerTrackingStatus.READY
            else:
                state = PlayerTrackingStatus.IDLE
        return PlayerTrackingOut(
            status=state,
            error=error,
            device=device or self._detected_device(),
            progress=round(progress, 1),
            tracked_segments=tracked_count,
            total_segments=total,
            spans=spans,
            queue=queue,
        )

    def enqueue(
        self,
        match_id: MatchId,
        video_path: Path,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        *,
        device: DevicePreference,
        front: bool = False,
        backend: ComputeBackend = ComputeBackend.LOCAL,
    ) -> list[threading.Event]:
        """Queues segments in order on `backend`, reusing the ticket for active duplicates on
        either backend.

        `video_sha256` only skips segments already tracked; with none, every segment is queued.
        The worker keys its result on the hash of the file as it is when it runs.
        """
        with self._lock:
            if self._closed:
                raise RuntimeError("Player Tracking queue is closed")
            items = self._items.setdefault(match_id, {})
            done = []
            for segment in reversed(segments) if front else segments:
                if video_sha256 is not None and self._cache.has_layer1(video_sha256, segment):
                    continue
                item = items.get(segment)
                if (
                    item is None
                    or item.video_path != video_path
                    or item.status not in _ACTIVE_STATES
                    or item.cancel.is_set()
                ):
                    if item is not None:
                        self._cancel_item(item)
                    item = _TrackingItem(match_id, video_path, segment, device, backend)
                    items[segment] = item
                    self._waiting[backend].append(item)
                if front and item.status is TrackingItemState.QUEUED:
                    waiting = self._waiting[item.backend]
                    waiting.remove(item)
                    waiting.insert(0, item)
                done.append(item.done)
            self._start_workers()
            return done

    def _start_workers(self) -> None:
        if self._closed:
            return
        if self._waiting[ComputeBackend.LOCAL] and self._worker is None:
            self._worker = threading.Thread(target=self._run_queue, daemon=True)
            self._worker.start()
        waiting = self._waiting[ComputeBackend.CLOUD]
        while waiting and len(self._cloud_running) < MAX_CLOUD_ITEMS:
            item = waiting.pop(0)
            item.status = TrackingItemState.RUNNING
            item.phase = CloudPhase.UPLOADING
            self._start_cloud_thread(item)

    def _start_cloud_thread(self, item: _TrackingItem) -> None:
        self._cloud_running.append(item)
        thread = threading.Thread(
            target=self._run_cloud_item, args=(item,), name="player-tracking-cloud", daemon=True
        )
        self._cloud_threads.add(thread)
        thread.start()

    def _resume_saved_jobs(self) -> None:
        """Polls the jobs a previous server for this Rally Log submitted, instead of submitting
        them again. Every saved job is resumed, even past `MAX_CLOUD_ITEMS`: it is already on the
        GPU platform."""
        with self._lock:
            for job in self._jobs.load():
                segment = PlaySegment(job.start_frame, job.end_frame, job.camera_view)
                items = self._items.setdefault(MatchId(job.match_id), {})
                if segment in items:
                    continue
                item = _TrackingItem(
                    MatchId(job.match_id),
                    job.video_path,
                    segment,
                    "auto",
                    ComputeBackend.CLOUD,
                    status=TrackingItemState.RUNNING,
                    phase=CloudPhase.SUBMITTED,
                    video_sha256=job.video_sha256,
                    job=job,
                )
                items[segment] = item
                self._start_cloud_thread(item)

    def cancel_match(self, match_id: MatchId) -> None:
        """Cancels queued and running items when a Match is deleted."""
        self.discard_changed_segments(match_id, ())

    def discard_changed_segments(self, match_id: MatchId, segments: Sequence[PlaySegment]) -> None:
        """Keeps work whose exact bounds and Camera View survived a Play Segment edit."""
        with self._lock:
            items = self._items.get(match_id, {})
            removed = items.keys() - set(segments)
            for segment in removed:
                self._cancel_item(items.pop(segment))
            if not items:
                self._items.pop(match_id, None)

    def _cancel_item(self, item: _TrackingItem) -> None:
        if item.status is TrackingItemState.QUEUED:
            self._waiting[item.backend].remove(item)
            item.status = TrackingItemState.CANCELLED
            item.done.set()
        elif item.status is TrackingItemState.RUNNING:
            item.cancel.set()
            item.wake.set()

    def _find_item(self, match_id: MatchId, item_id: UUID) -> _TrackingItem:
        for item in self._items.get(match_id, {}).values():
            if item.id == item_id:
                return item
        raise KeyError(item_id)

    def cancel(self, match_id: MatchId, item_id: UUID) -> None:
        with self._lock:
            self._cancel_item(self._find_item(match_id, item_id))

    def reorder(self, match_id: MatchId, item_id: UUID, opts: ReorderTrackingIn) -> None:
        """Moves a waiting item among the waiting items of its own Compute Backend."""
        with self._lock:
            item = self._find_item(match_id, item_id)
            if item.status is not TrackingItemState.QUEUED:
                raise ValueError("Only waiting Player Tracking items can be moved")
            if opts.relative_to == item_id:
                return
            waiting = self._waiting[item.backend]
            target = None
            if opts.relative_to is not None:
                target = next((other for other in waiting if other.id == opts.relative_to), None)
                if target is None:
                    raise ValueError(
                        f"The target Player Tracking item is no longer waiting on "
                        f"{item.backend.value}"
                    )
            waiting.remove(item)
            index = 0 if target is None else waiting.index(target) + (opts.placement == "after")
            waiting.insert(index, item)

    def _run_queue(self) -> None:
        while True:
            with self._lock:
                waiting = self._waiting[ComputeBackend.LOCAL]
                if not waiting:
                    self._worker = None
                    return
                item = waiting.pop(0)
                self._running = item
                item.status = TrackingItemState.RUNNING
            self._track_item(item)

    def _track_item(self, item: _TrackingItem) -> None:
        def on_progress(done: int, total: int) -> None:
            with self._lock:
                item.progress = 100.0 * done / total

        sha256: str | None = None
        payload: bytes | None = None
        error = None
        try:
            if not item.cancel.is_set():
                sha256 = convert.video_sha256(item.video_path)
                if not self._cache.has_layer1(sha256, item.segment):
                    backend = self._get_backend(item.preference)
                    with self._lock:
                        item.device = backend.device
                        self._default_device = backend.device
                    payload = run_vision_task(
                        self._cache.layer1_request(sha256, item.segment),
                        item.video_path,
                        backend=backend,
                        on_progress=on_progress,
                        cancel=item.cancel,
                    )
        except Exception as exc:
            error = str(exc) or type(exc).__name__

        # Make the cancellation check and atomic cache write one transition. Once published,
        # the item is done, even if a cancellation request was waiting for this lock.
        with self._lock:
            if item.cancel.is_set():
                item.status = TrackingItemState.CANCELLED
            else:
                try:
                    if sha256 is not None and payload is not None:
                        self._cache.put_layer1(sha256, item.segment, payload)
                except Exception as exc:
                    error = str(exc) or type(exc).__name__
                item.status = TrackingItemState.DONE if error is None else TrackingItemState.ERROR
                item.error = error
            self._running = None
            item.done.set()

    # --- Cloud dispatcher -------------------------------------------------------------------

    def _run_cloud_item(self, item: _TrackingItem) -> None:
        payload: bytes | None = None
        error = None
        try:
            payload = self._cloud_payload(item)
        except _StoppedError:
            pass
        except Exception as exc:
            error = str(exc) or type(exc).__name__

        with self._lock:
            job = item.job
            if item.cancel.is_set():
                # Whatever the job returned is discarded.
                item.status = TrackingItemState.CANCELLED
                if job is not None:
                    self._jobs.remove(job.job_id)
            elif item.stopped:
                item.status = TrackingItemState.CANCELLED
            else:
                try:
                    if payload is not None and item.video_sha256 is not None:
                        self._cache.put_layer1(item.video_sha256, item.segment, payload)
                        if job is not None:
                            self._jobs.remove(job.job_id)
                except Exception as exc:
                    error = str(exc) or type(exc).__name__
                item.status = TrackingItemState.DONE if error is None else TrackingItemState.ERROR
                item.error = error
            item.phase = None
            self._cloud_running.remove(item)
            self._cloud_threads.discard(threading.current_thread())
            if not self._cloud_running and not self._waiting[ComputeBackend.CLOUD]:
                # The next batch checks the worker again and reads the cloud settings afresh.
                self._worker_verdict = None
                self._cloud = None
            self._start_workers()
            item.done.set()

    def _cloud_payload(self, item: _TrackingItem) -> bytes | None:
        """Runs one cloud item through upload, submit, poll and fetch. Returns the payload to
        cache, or None if Layer 1 was already cached locally."""
        if item.cancel.is_set():
            return None
        if item.video_sha256 is None:
            item.video_sha256 = convert.video_sha256(item.video_path)
        sha256 = item.video_sha256
        request = self._cache.layer1_request(sha256, item.segment)
        key = result_key(request)
        if item.job is not None and item.job.result_key != key:
            # Saved by an older version of this app. Its result lands under its old key in the
            # store. Submitting anew is the operator's call, since cloud is never implicit.
            self._jobs.remove(item.job.job_id)
            raise RuntimeError(
                "This cloud job was submitted by an older version of pb-tokei. Track the Play "
                "Segment again."
            )
        if self._cache.has_layer1(sha256, item.segment):
            if item.job is not None:
                self._jobs.remove(item.job.job_id)
            return None
        cloud = self._cloud_services()

        if item.job is None:
            saved = self._jobs.find(key)
            if saved is not None:
                with self._lock:
                    item.job = saved
                    item.phase = CloudPhase.SUBMITTED
            elif cloud.store.exists(key):
                self._set_phase(item, CloudPhase.FETCHING)
                return self._checked(request, cloud.store.get(key))
            else:
                self._check_worker(cloud)
                self._submit(item, cloud, request, key)

        job = item.job
        assert job is not None
        request = VisionTaskRequest.from_json(job.request)
        status = self._poll_until_finished(item, cloud, job.job_id)
        if status.state is JobState.FAILED:
            self._jobs.remove(job.job_id)
            raise RuntimeError(f"The cloud job failed: {status.error or 'no details'}")
        if status.state is JobState.CANCELLED:
            self._jobs.remove(job.job_id)
            raise RuntimeError("The cloud job was cancelled on the GPU platform.")
        self._set_phase(item, CloudPhase.FETCHING)
        try:
            return self._checked(request, cloud.platform.fetch(job.job_id))
        except InvalidPayloadError:
            self._jobs.remove(job.job_id)
            raise

    def _submit(
        self, item: _TrackingItem, cloud: CloudServices, request: VisionTaskRequest, key: str
    ) -> None:
        """Uploads the Play Segment's clip unless it is in the store already, then submits the
        job and saves its id before the item counts as submitted."""
        segment = item.segment
        sha256 = request.video_sha256
        clip_key_ = clip_key(sha256, segment.start_frame, segment.end_frame)
        if cloud.store.exists(clip_key_):
            frame_offset = clip_frame_offset(segment.start_frame)
        else:
            clips_dir = self._cache.cache_dir / "clips"
            clip = cloud.upload(
                cloud.store,
                item.video_path,
                segment.start_frame,
                segment.end_frame,
                clips_dir,
                cancel=item.cancel,
            )
            # The clip is in the store now. Keep only the cache, not a copy of the footage.
            clip.path.unlink(missing_ok=True)
            clip_key_, frame_offset = clip.key, clip.frame_offset
        if item.cancel.is_set():
            raise PlayerTrackingCancelledError("Player Tracking job was cancelled")
        request = replace(request, frame_offset=frame_offset)
        job_id = cloud.platform.submit(request, clip_key_)
        job = SavedCloudJob(
            job_id=job_id,
            result_key=key,
            match_id=item.match_id,
            video_path=item.video_path,
            video_sha256=sha256,
            start_frame=segment.start_frame,
            end_frame=segment.end_frame,
            camera_view=segment.camera_view,
            request=request.to_json(),
        )
        self._jobs.add(job)
        with self._lock:
            item.job = job
            item.phase = CloudPhase.SUBMITTED

    def _poll_until_finished(
        self, item: _TrackingItem, cloud: CloudServices, job_id: str
    ) -> JobStatus:
        """Polls until the job finishes. Cancelling the item cancels the job. Stopping leaves it
        running. A few failed polls in a row end the item with an error, keeping the saved job
        so tracking the Play Segment again resumes it."""
        failures = 0
        while True:
            if item.cancel.is_set():
                cloud.platform.cancel(job_id)
                raise PlayerTrackingCancelledError("Player Tracking job was cancelled")
            if item.stopped:
                raise _StoppedError
            try:
                status = cloud.platform.poll(job_id)
                failures = 0
            except Exception:
                failures += 1
                if failures >= _MAX_POLL_FAILURES:
                    raise
            else:
                if status.state.finished:
                    return status
                if status.state is JobState.RUNNING:
                    self._set_phase(item, CloudPhase.RUNNING)
            item.wake.wait(self._poll_seconds)

    def _set_phase(self, item: _TrackingItem, phase: CloudPhase) -> None:
        with self._lock:
            item.phase = phase

    def _cloud_services(self) -> CloudServices:
        with self._cloud_lock:
            if self._cloud is None:
                self._cloud = self._cloud_factory()
            return self._cloud

    def _check_worker(self, cloud: CloudServices) -> None:
        """Refuses to submit to a deployed worker that would not compute what a local run does.
        Checked once per cloud batch, since each check may start a container."""
        with self._cloud_lock:
            if self._worker_verdict is None:
                expected = WorkerVersion(
                    method_version=self._cache.method_version,
                    payload_version=PAYLOAD_VERSION,
                    models={DETECTOR: self._cache.detector_model, POSE: self._cache.pose_model},
                )
                self._worker_verdict = (worker_mismatch(cloud.deployed_version(), expected),)
            (mismatch,) = self._worker_verdict
        if mismatch is not None:
            raise CloudSetupError(mismatch)

    @staticmethod
    def _checked(request: VisionTaskRequest, payload: bytes) -> bytes:
        decode_payload(request, payload)
        return payload

    def frames(
        self,
        video_path: Path | None,
        video_sha256: str | None,
        roster: MatchRoster,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        player_anchors: Sequence[PlayerAnchor],
        team_ends: Sequence[TeamEnd],
        start_frame: int,
        end_frame: int,
    ) -> PlayerTrackingFramesOut:
        """Solves (or loads cached) Layer 2 tracking for frames `[start_frame, end_frame]`."""
        if start_frame < 0 or end_frame < start_frame:
            raise ValueError(f"Invalid frame range: {start_frame}-{end_frame}")
        if end_frame - start_frame + 1 > MAX_PLAYER_FRAME_WINDOW:
            raise ValueError(f"Frame window exceeds limit of {MAX_PLAYER_FRAME_WINDOW} frames")

        reg_map = (
            self._motion_cache.landmark_frame_to_ref(video_path, segments, calibrations)
            if video_path is not None and video_path.is_file()
            else {}
        )
        motion = (
            self._motion_cache.load_cached(
                video_path, segments, calibrations, landmark_frame_to_ref=reg_map
            )[0]
            if video_path is not None and video_path.is_file()
            else None
        )
        mapping = CourtMapping(
            segments, calibrations, camera_motion=motion, landmark_frame_to_ref=reg_map
        )
        tracking = self._cache.load_or_solve(
            video_sha256=video_sha256,
            roster=roster,
            segments=segments,
            calibrations=calibrations,
            court_mapping=mapping,
            camera_motion=motion,
            player_anchors=player_anchors,
            team_ends=team_ends,
        )

        frames_out: list[PlayerTrackingFrameOut] = []
        for f in range(start_frame, end_frame + 1):
            fs = tracking.frame_state(f)
            players_out = [
                TrackedPlayerOut(
                    player_id=p.id,
                    position_x=None if st.position.value is None else st.position.value.x,
                    position_y=None if st.position.value is None else st.position.value.y,
                    position_certainty=st.position.certainty,
                    zone=st.zone,
                    settled=st.settled.value,
                    settled_certainty=st.settled.certainty,
                    image_x=None if st.image_point is None else st.image_point.x,
                    image_y=None if st.image_point is None else st.image_point.y,
                    bbox=None if st.bbox is None else list(st.bbox),
                    anchor_kind=st.anchor_kind,
                )
                for p in roster.players
                for st in (fs.players[p.id],)
            ]
            dets_out = [
                FrameDetectionOut(
                    x1=d.x1,
                    y1=d.y1,
                    x2=d.x2,
                    y2=d.y2,
                    foot_x=d.foot_x,
                    foot_y=d.foot_y,
                    score=d.score,
                    ankles_visible=d.ankles_visible,
                    feet_cropped=d.feet_cropped,
                    court_x=d.court_x,
                    court_y=d.court_y,
                    player_id=d.player_id,
                )
                for d in fs.detections
            ]
            frames_out.append(
                PlayerTrackingFrameOut(
                    frame=f,
                    near_team_id=fs.near_team_id,
                    players=players_out,
                    detections=dets_out,
                )
            )
        return PlayerTrackingFramesOut(
            start_frame=start_frame,
            end_frame=end_frame,
            frames=frames_out,
        )
