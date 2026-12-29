"""Background tracking service and HTTP response models for `pb-tokei annotate`: one queue
for the Player Tracking (`player_layer1`), ball (`ball`) and ball event (`ball_events`) Task
Kinds."""

from __future__ import annotations

import itertools
import sys
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, Field

from pb_tokei import convert
from pb_tokei.annotate.cloud_tracking import (
    MAX_CLOUD_ITEMS,
    POLL_SECONDS,
    CloudCancelError,
    CloudDispatcher,
    CloudItemResult,
    CloudPhase,
    CloudServices,
    CloudStoppedError,
    SavedCloudJob,
    TaskCache,
    default_cloud_services,
)
from pb_tokei.annotate.jobs import (
    ActiveJob,
    BackgroundJobState,
)
from pb_tokei.annotate.jobs import (
    ReorderTrackingIn as ReorderTrackingIn,
)
from pb_tokei.annotate.jobs import (
    TrackingItemState as TrackingItemState,
)
from pb_tokei.annotate.jobs import (
    TrackingSegment as TrackingSegment,
)
from pb_tokei.annotate.layer2 import Layer2SolveOut, Layer2Solver, Layer2SolveState
from pb_tokei.annotate.suspended_jobs import SuspendedTracking
from pb_tokei.ball_event_scores import BallEventScoresCache
from pb_tokei.ball_tracking import BALL_CACHE_DIR_NAME, BALL_TRACKABLE_VIEWS, BallTrackingCache
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.cloud.cost import (
    DEFAULT_GPU,
    CloudBatchEstimate,
    CloudBatchRefusedError,
    CloudGuardrails,
    CloudRunRecord,
    estimate_batch,
    load_cloud_guardrails,
)
from pb_tokei.player_tracking import (
    DEFAULT_DETECTION_STRIDE,
    OPPOSITE_END_FLIP_Y_FT,
    MatchPlayerTracking,
    PlayerTrackingCache,
)
from pb_tokei.player_vision import (
    DEFAULT_DETECTOR_MODEL_ID,
    DEFAULT_POSE_MODEL_ID,
    DeviceKind,
    DevicePreference,
    VisionBackend,
    select_device,
)
from pb_tokei.rally_log import (
    AnchorKind,
    Calibration,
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
from pb_tokei.repeated_frames import DIR_NAME as REPEATED_FRAMES_DIR_NAME
from pb_tokei.repeated_frames import RepeatedFramesCache
from pb_tokei.vision_tasks import ball
from pb_tokei.vision_tasks.ball import AnyBallBackend, BallBackend
from pb_tokei.vision_tasks.platform import ComputeBackend
from pb_tokei.vision_tasks.player_layer1 import shared_backend
from pb_tokei.vision_tasks.request import TaskKind, sample_frames_for_segment
from pb_tokei.vision_tasks.worker import run_vision_task

MAX_PLAYER_FRAME_WINDOW = 2_000


class PlayerTrackingStatus(StrEnum):
    NO_VIDEO = "no_video"
    IDLE = "idle"
    TRACKING = "tracking"
    READY = "ready"
    ERROR = "error"


class PlayerAnchorIO(BaseModel):
    """One operator-placed anchor on a frame, in normalised image coordinates (0 to 1).

    `player_id` is null for an `ignore` anchor and set for every other kind.
    """

    frame: int = Field(ge=0)
    player_id: UUID | None
    kind: AnchorKind
    image_x: float = Field(ge=0, le=1)
    image_y: float = Field(ge=0, le=1)

    def to_domain(self) -> PlayerAnchor:
        return PlayerAnchor(
            frame=self.frame,
            player_id=None if self.player_id is None else PlayerId(self.player_id),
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


_TASK_KIND_FIELD = Field(
    default=TaskKind.PLAYER_LAYER1,
    description=(
        "What to track. Without segments, `player_layer1` takes every mapped Play Segment and "
        "`ball` every Main View and Sideline View Play Segment. `ball_events` takes those with "
        "both the ball and the Players tracked, and runs on cloud only."
    ),
)
_SEGMENTS_FIELD = Field(
    default=None,
    description=(
        "The Play Segments to track, playhead one first when listed. Omitted means every Play "
        "Segment the Task Kind can run on."
    ),
)


class CloudTrackEstimateIn(BaseModel):
    """Estimates cloud cost for the listed Play Segments, or all of the Task Kind's Play
    Segments when omitted."""

    segments: list[TrackingSegment] | None = _SEGMENTS_FIELD
    priority_frame: int | None = Field(default=None, ge=0)
    task_kind: TaskKind = _TASK_KIND_FIELD


class TrackPlayersIn(BaseModel):
    """Enqueues the listed Play Segments, or all of the Task Kind's Play Segments when segments
    is omitted."""

    segments: list[TrackingSegment] | None = _SEGMENTS_FIELD
    priority_frame: int | None = Field(default=None, ge=0)
    task_kind: TaskKind = _TASK_KIND_FIELD
    front: bool = Field(
        default=False, description="Put the requested work first in the waiting queue."
    )
    device: DevicePreference = "auto"
    backend: ComputeBackend = Field(
        default=ComputeBackend.LOCAL,
        description="The Compute Backend the new items run on. Cloud is never the default.",
    )
    wait: bool = False


_KIND_LABELS = {
    TaskKind.PLAYER_LAYER1: "Player tracking",
    TaskKind.BALL: "Ball tracking",
    TaskKind.BALL_EVENTS: "Contacts and bounces",
}

_ACTIVE_STATES = (TrackingItemState.QUEUED, TrackingItemState.RUNNING)


class TrackingItemOut(TrackingSegment):
    id: UUID
    match_id: UUID
    task_kind: TaskKind
    status: TrackingItemState
    backend: ComputeBackend
    phase: CloudPhase | None = Field(description="Where a running cloud item is.")


class TrackingSpanOut(TrackingSegment):
    """One Task Kind's tracking status for one Play Segment."""

    tracked: bool
    status: TrackingItemState | Literal["pending"]
    item_id: UUID | None
    backend: ComputeBackend | None = Field(description="The Compute Backend of `item_id`.")
    phase: CloudPhase | None = Field(description="Where an active cloud item is.")
    cancelling: bool
    error: str | None


class PlayerTrackingSpanOut(TrackingSpanOut):
    """Layer 1 tracking status for one Play Segment."""

    mapped: bool


class BallEventSpanOut(TrackingSpanOut):
    """Whether the learned contacts and bounces of one Play Segment have been found."""

    ready: bool = Field(
        description="Whether the ball and the Players are tracked here, which finding events needs."
    )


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
    ball_spans: list[TrackingSpanOut] = Field(
        description=(
            "Ball tracking status for each Main View and Sideline View Play Segment, "
            "in timeline order."
        )
    )
    ball_event_spans: list[BallEventSpanOut] = Field(
        description=(
            "Where the learned contacts and bounces are found, for the same Play Segments as "
            "`ball_spans`."
        )
    )
    ball_model: str = Field(description="The active ball model ID that `ball_spans` reflect.")
    ball_model_warning: str | None = Field(
        description=(
            "Warning when `ball_model.json` names an unknown model and the default is running."
        ),
    )
    queue: list[TrackingItemOut]
    solve: Layer2SolveOut = Field(
        description="The Layer 2 court solve the newest frames request asked for."
    )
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
    solve: Layer2SolveState = Field(
        description=(
            "`idle` when the frames are solved from the Match as it is now. Otherwise they are "
            "outdated while the solve runs or after it failed: the last solve's frames, or no "
            "positions or detections before one finishes."
        )
    )


@dataclass(eq=False)
class _TrackingItem:
    match_id: MatchId
    video_path: Path
    segment: PlaySegment
    preference: DevicePreference
    backend: ComputeBackend = ComputeBackend.LOCAL
    task_kind: TaskKind = TaskKind.PLAYER_LAYER1
    model: str | None = None
    id: UUID = field(default_factory=uuid4)
    created: int = field(default_factory=itertools.count().__next__)
    """Creation order across all items, so the latest of several can be picked."""
    status: TrackingItemState = TrackingItemState.QUEUED
    error: str | None = None
    device: DeviceKind | None = None
    progress: float = 0.0
    phase: CloudPhase | None = None
    video_sha256: str | None = None
    job: SavedCloudJob | None = None
    """The submitted cloud job, once there is one."""
    stopped: bool = False
    """The Rally Log is closing. Any submitted job stays saved for the next server."""
    cancel: threading.Event = field(default_factory=threading.Event)
    interrupt: threading.Event = field(default_factory=threading.Event)
    """Interrupts a cloud upload or wakes a waiting poll on cancel or stop."""
    done: threading.Event = field(default_factory=threading.Event)

    def snapshot(self) -> TrackingItemOut:
        return TrackingItemOut(
            id=self.id,
            match_id=self.match_id,
            task_kind=self.task_kind,
            start_frame=self.segment.start_frame,
            end_frame=self.segment.end_frame,
            camera_view=self.segment.camera_view,
            status=self.status,
            backend=self.backend,
            phase=self.phase,
        )

    @property
    def label(self) -> str:
        what = _KIND_LABELS[self.task_kind]
        where = " on cloud" if self.backend is ComputeBackend.CLOUD else ""
        return f"{what}{where} ({self.segment.start_frame}-{self.segment.end_frame})"


def _describe(exc: BaseException) -> str:
    return str(exc) or type(exc).__name__


def _span[S: TrackingSpanOut](
    cls: type[S],
    segment: PlaySegment,
    item: _TrackingItem | None,
    tracked: bool,
    **extra: object,
) -> S:
    """`segment`'s status for one Task Kind, from its latest item and whether its result is
    cached. A finished result outranks a later failed or cancelled retry."""
    active = item is not None and item.status in _ACTIVE_STATES
    if item is not None and active:
        status: TrackingItemState | Literal["pending"] = item.status
    elif tracked:
        status = TrackingItemState.DONE
    elif item is not None and item.status is not TrackingItemState.DONE:
        status = item.status
    else:
        status = "pending"
    return cls(
        start_frame=segment.start_frame,
        end_frame=segment.end_frame,
        camera_view=segment.camera_view,
        tracked=tracked,
        status=status,
        item_id=None if item is None else item.id,
        backend=None if item is None else item.backend,
        phase=item.phase if item is not None and active else None,
        cancelling=bool(
            item is not None and item.status is TrackingItemState.RUNNING and item.cancel.is_set()
        ),
        error=None if tracked or item is None else item.error,
        **extra,
    )


class PlayerTrackingService:
    """One shared tracking queue across Matches and Task Kinds (ADR 0017, ADR 0019).

    Items are keyed by Task Kind, Play Segment, and ball model, so a segment's player and
    per-model ball items queue, run and cancel independently. Local items of both kinds run on
    one worker, one at a time. Cloud items run on a separate dispatcher, up to
    `MAX_CLOUD_ITEMS` at once, alongside the local worker. Each backend keeps its own order.
    Layer 2 is solved in the background, one solve per Match, and a frames request never waits
    for it.
    """

    def __init__(
        self,
        cache_dir: Path,
        motion_cache: CameraMotionCache,
        *,
        backend_factory: Callable[[DevicePreference], VisionBackend] | None = None,
        ball_backend_factory: Callable[[DevicePreference], BallBackend] | None = None,
        cloud_factory: Callable[[], CloudServices] = default_cloud_services,
        poll_seconds: float = POLL_SECONDS,
        stride: int = DEFAULT_DETECTION_STRIDE,
        detector_model: str | None = None,
        pose_model: str | None = None,
        ball_cache_dir: Path | None = None,
        repeated_frames: RepeatedFramesCache | None = None,
    ) -> None:
        """`ball_cache_dir` defaults to `BALL_CACHE_DIR_NAME` beside `cache_dir`, and
        `repeated_frames` to a cache beside it too."""
        self._repeated_frames = repeated_frames or RepeatedFramesCache(
            cache_dir.parent / REPEATED_FRAMES_DIR_NAME
        )
        self._ball_cache_dir = (
            cache_dir.parent / BALL_CACHE_DIR_NAME if ball_cache_dir is None else ball_cache_dir
        )
        self._ball_caches: dict[str, BallTrackingCache] = {}
        self._ball_backend_factory = ball_backend_factory
        self._last_ball_model_warning: str | None = None
        self._ball_lock = threading.Lock()
        self.resolve_ball_model()
        self._cache = PlayerTrackingCache(
            cache_dir,
            stride=stride,
            detector_model=DEFAULT_DETECTOR_MODEL_ID if detector_model is None else detector_model,
            pose_model=DEFAULT_POSE_MODEL_ID if pose_model is None else pose_model,
        )
        self._layer2 = Layer2Solver(self._cache)
        self._motion_cache = motion_cache
        self._backend_factory = backend_factory
        self._lock = threading.Lock()
        self._cloud = CloudDispatcher(
            self._cache_for,
            self._lock,
            # The job log and clips folder stay in the player cache dir on purpose, so jobs
            # saved before the ball Task Kind existed still resume.
            jobs_dir=self._cache.cache_dir,
            factory=cloud_factory,
            poll_seconds=poll_seconds,
        )
        self._items: dict[
            MatchId, dict[tuple[TaskKind, PlaySegment, str | None], _TrackingItem]
        ] = {}
        self._waiting: dict[ComputeBackend, list[_TrackingItem]] = {b: [] for b in ComputeBackend}
        self._running: _TrackingItem | None = None
        self._cloud_running: list[_TrackingItem] = []
        self._worker: threading.Thread | None = None
        self._cloud_threads: set[threading.Thread] = set()
        self._default_device: DeviceKind | None = None
        self._paused = False
        self._closed = False
        self._resume_saved_jobs()

    @property
    def cache(self) -> PlayerTrackingCache:
        return self._cache

    def resolve_ball_model(self) -> ball.ResolvedBallModel:
        resolved = ball.resolve_ball_model()
        should_warn = False
        with self._ball_lock:
            if resolved.warning != self._last_ball_model_warning:
                self._last_ball_model_warning = resolved.warning
                should_warn = resolved.warning is not None
        if should_warn and resolved.warning is not None:
            print(resolved.warning, file=sys.stderr)
        return resolved

    def ball_cache_for(self, model: str | None = None) -> BallTrackingCache:
        if model is None:
            model = self.resolve_ball_model().model
        with self._ball_lock:
            cache = self._ball_caches.get(model)
            if cache is None:
                cache = BallTrackingCache(self._ball_cache_dir, model=model)
                self._ball_caches[model] = cache
            return cache

    @property
    def ball_cache(self) -> BallTrackingCache:
        return self.ball_cache_for()

    def event_scores_for(self, model: str | None = None) -> BallEventScoresCache:
        """The learned event scores on ball model `model`'s tracks."""
        return BallEventScoresCache(self.ball_cache_for(model), self._cache, self._repeated_frames)

    def _cache_for(self, task_kind: TaskKind, model: str | None = None) -> TaskCache:
        if task_kind is TaskKind.PLAYER_LAYER1:
            return self._cache
        if task_kind is TaskKind.BALL_EVENTS:
            return self.event_scores_for(model)
        return self.ball_cache_for(model)

    def _ball_model_for(self, task_kind: TaskKind) -> str | None:
        """The ball model a new item of `task_kind` runs, or runs on the tracks of."""
        return None if task_kind is TaskKind.PLAYER_LAYER1 else self.resolve_ball_model().model

    def _backend_for(
        self, task_kind: TaskKind, preference: DevicePreference, model: str | None
    ) -> VisionBackend | AnyBallBackend:
        if task_kind is TaskKind.PLAYER_LAYER1:
            return self._player_backend(preference)
        if task_kind is TaskKind.BALL_EVENTS:
            raise RuntimeError("Finding contacts and bounces runs on cloud only")
        if self._ball_backend_factory is not None:
            return self._ball_backend_factory(preference)
        assert model is not None
        return ball.shared_backend(preference, model)

    def tracked_segments(self, video_sha256: str | None, segments: Sequence[PlaySegment]) -> int:
        """How many Play Segments have Layer 1 detections cached. Only checks the files exist."""
        if video_sha256 is None:
            return 0
        return sum(self._cache.has(video_sha256, segment) for segment in segments)

    def _active_locked(self) -> list[_TrackingItem]:
        running = [] if self._running is None else [self._running]
        waiting = [item for backend in ComputeBackend for item in self._waiting[backend]]
        return [
            item for item in running + self._cloud_running + waiting if not item.cancel.is_set()
        ]

    def active_jobs(self) -> list[ActiveJob]:
        jobs: list[ActiveJob] = []
        with self._lock:
            for item in self._active_locked():
                running = item.status is TrackingItemState.RUNNING
                on_this_machine = running and item.backend is ComputeBackend.LOCAL
                jobs.append(
                    ActiveJob(
                        match_id=item.match_id,
                        label=item.label,
                        state=(
                            BackgroundJobState.RUNNING if running else BackgroundJobState.QUEUED
                        ),
                        progress=round(item.progress, 1) if on_this_machine else None,
                        starts_over=on_this_machine,
                    )
                )
        return jobs

    def suspended_jobs(self) -> list[SuspendedTracking]:
        with self._lock:
            return [
                SuspendedTracking(
                    match_id=item.match_id,
                    start_frame=item.segment.start_frame,
                    end_frame=item.segment.end_frame,
                    camera_view=item.segment.camera_view,
                    task_kind=item.task_kind,
                    backend=item.backend,
                    device=item.preference,
                )
                for item in self._active_locked()
                if item.job is None
            ]

    def set_paused(self, paused: bool) -> None:
        with self._lock:
            self._paused = paused
            self._start_workers()

    def close(self) -> None:
        """Stops all work before a Rally Log switch and waits for it.

        Cancels local items and interrupts cloud uploads. Any submission in flight records its
        job ID before returning. The next server for this Rally Log picks up saved jobs.
        """
        with self._lock:
            self._closed = True
            for backend in ComputeBackend:
                for item in self._waiting[backend][:]:
                    self._cancel_item(item)
            if self._running is not None:
                self._cancel_item(self._running)
            for item in self._cloud_running:
                item.stopped = True
                item.interrupt.set()
            threads = [self._worker, *self._cloud_threads]
        for thread in threads:
            if thread is not None:
                thread.join()
        self._layer2.close()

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

    def _player_backend(self, preference: DevicePreference) -> VisionBackend:
        if self._backend_factory is not None:
            return self._backend_factory(preference)
        return shared_backend(preference, self._cache.detector_model, self._cache.pose_model)

    def _queue_snapshot(self) -> list[TrackingItemOut]:
        """Local items, then cloud items: each backend's running items, then its waiting ones."""

        def current(item: _TrackingItem) -> bool:
            # A retried segment gets a waiting item while the previous one winds down.
            latest = self._items.get(item.match_id, {}).get(
                (item.task_kind, item.segment, item.model)
            )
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
        resolved = self.resolve_ball_model()
        ball_cache = self.ball_cache_for(resolved.model)
        event_scores = self.event_scores_for(resolved.model)
        with self._lock:
            items = self._items.get(match_id, {})
            queue = self._queue_snapshot()
            local_running = None
            any_running = False
            for (kind, _segment, _model), item in items.items():
                if kind is TaskKind.PLAYER_LAYER1 or item.video_path != video_path:
                    continue
                # Ball and event items keep the Match tracking, so its status is polled until they
                # finish.
                any_running = any_running or item.status in _ACTIVE_STATES
                if (
                    item.status is TrackingItemState.RUNNING
                    and item.backend is ComputeBackend.LOCAL
                ):
                    local_running = item

            def current(
                kind: TaskKind, segment: PlaySegment, model: str | None = None
            ) -> _TrackingItem | None:
                item = items.get((kind, segment, model))
                return item if item is not None and item.video_path == video_path else None

            def tracked(cache: TaskCache, segment: PlaySegment) -> bool:
                return video_sha256 is not None and cache.has(video_sha256, segment)

            ordered = sorted(segments, key=lambda seg: seg.start_frame)
            spans = []
            for segment in ordered:
                item = current(TaskKind.PLAYER_LAYER1, segment)
                if item is not None and item.status is TrackingItemState.RUNNING:
                    any_running = True
                    if item.backend is ComputeBackend.LOCAL:
                        local_running = item
                spans.append(
                    _span(
                        PlayerTrackingSpanOut,
                        segment,
                        item,
                        tracked(self._cache, segment),
                        mapped=segment in mapped,
                    )
                )
            ball_spans = [
                _span(
                    TrackingSpanOut,
                    segment,
                    current(TaskKind.BALL, segment, resolved.model),
                    tracked(ball_cache, segment),
                )
                for segment in ordered
                if segment.camera_view in BALL_TRACKABLE_VIEWS
            ]
            ball_event_spans = [
                _span(
                    BallEventSpanOut,
                    segment,
                    current(TaskKind.BALL_EVENTS, segment, resolved.model),
                    tracked(event_scores, segment),
                    ready=event_scores.ready(video_sha256, segment),
                )
                for segment in ordered
                if segment.camera_view in BALL_TRACKABLE_VIEWS
            ]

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
            ball_spans=ball_spans,
            ball_event_spans=ball_event_spans,
            ball_model=resolved.model,
            ball_model_warning=resolved.warning,
            queue=queue,
            solve=self._layer2.status(match_id),
        )

    def _runnable_segments_locked(
        self,
        match_id: MatchId,
        video_path: Path,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        task_kind: TaskKind,
        model: str | None,
    ) -> list[PlaySegment]:
        cache = self._cache_for(task_kind, model)
        items = self._items.get(match_id, {})
        runnable: list[PlaySegment] = []
        seen: set[PlaySegment] = set()
        for segment in segments:
            if segment in seen:
                continue
            seen.add(segment)
            if video_sha256 is not None and cache.has(video_sha256, segment):
                continue
            item = items.get((task_kind, segment, model))
            if (
                item is not None
                and item.video_path == video_path
                and item.status in _ACTIVE_STATES
                and not item.cancel.is_set()
            ):
                continue
            runnable.append(segment)
        return runnable

    def _cloud_estimate_locked(
        self,
        match_id: MatchId,
        video_path: Path,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        guardrails: CloudGuardrails,
        runs: Sequence[CloudRunRecord],
        task_kind: TaskKind,
        model: str | None,
    ) -> CloudBatchEstimate:
        cache = self._cache_for(task_kind, model)
        runnable = self._runnable_segments_locked(
            match_id, video_path, video_sha256, segments, task_kind, model
        )
        segment_frames = [
            len(sample_frames_for_segment(s.start_frame, s.end_frame, cache.stride))
            for s in runnable
        ]
        return estimate_batch(
            segment_frames,
            task_kind=task_kind,
            gpu=DEFAULT_GPU,
            runs=runs,
            models=dict(cache.models),
            method_version=cache.method_version,
            max_batch_cost_usd=guardrails.max_batch_cost_usd,
            max_concurrency=MAX_CLOUD_ITEMS,
            skipped_segments=max(0, len(segments) - len(runnable)),
        )

    def estimate_cloud_batch(
        self,
        match_id: MatchId,
        video_path: Path,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        task_kind: TaskKind = TaskKind.PLAYER_LAYER1,
    ) -> CloudBatchEstimate:
        guardrails = load_cloud_guardrails()
        runs = self._cloud.run_log.load()
        model = self._ball_model_for(task_kind)
        with self._lock:
            return self._cloud_estimate_locked(
                match_id, video_path, video_sha256, segments, guardrails, runs, task_kind, model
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
        task_kind: TaskKind = TaskKind.PLAYER_LAYER1,
    ) -> list[threading.Event]:
        """Queues `task_kind` items for segments in order on `backend`, reusing the ticket for
        active duplicates of the same kind on either backend.

        `video_sha256` only skips segments already tracked; with none, every segment is queued.
        The worker keys its result on the hash of the file as it is when it runs. Cloud batches
        exceeding the saved per-batch spending limit raise `CloudBatchRefusedError` with no
        override and leave the queue untouched.
        """
        cloud_inputs = (
            (load_cloud_guardrails(), self._cloud.run_log.load())
            if backend is ComputeBackend.CLOUD
            else None
        )
        model = self._ball_model_for(task_kind)
        cache = self._cache_for(task_kind, model)

        with self._lock:
            if self._closed:
                raise RuntimeError("Player Tracking queue is closed")
            if cloud_inputs is not None:
                guardrails, runs = cloud_inputs
                estimate = self._cloud_estimate_locked(
                    match_id, video_path, video_sha256, segments, guardrails, runs, task_kind, model
                )
                if estimate.refused:
                    raise CloudBatchRefusedError(estimate)
            items = self._items.setdefault(match_id, {})
            done = []
            for segment in reversed(segments) if front else segments:
                if video_sha256 is not None and cache.has(video_sha256, segment):
                    continue
                key = (task_kind, segment, model)
                item = items.get(key)
                if (
                    item is None
                    or item.video_path != video_path
                    or item.status not in _ACTIVE_STATES
                    or item.cancel.is_set()
                ):
                    if item is not None:
                        self._cancel_item(item)
                    item = _TrackingItem(
                        match_id,
                        video_path,
                        segment,
                        device,
                        backend,
                        task_kind=task_kind,
                        model=model,
                    )
                    items[key] = item
                    self._waiting[backend].append(item)
                if front and item.status is TrackingItemState.QUEUED:
                    waiting = self._waiting[item.backend]
                    waiting.remove(item)
                    waiting.insert(0, item)
                done.append(item.done)
            self._start_workers()
            return done

    def _start_workers(self) -> None:
        if self._closed or self._paused:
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
        fallback_ball_model: str | None = None
        with self._lock:
            for job in self._cloud.resume_jobs():
                segment = PlaySegment(job.start_frame, job.end_frame, job.camera_view)
                model: str | None = None
                if job.task_kind is not TaskKind.PLAYER_LAYER1:
                    models = job.request.get("models")
                    saved_model = models.get(ball.BALL) if isinstance(models, dict) else None
                    if isinstance(saved_model, str) and saved_model in ball.BALL_WEIGHTS:
                        model = saved_model
                    else:
                        if fallback_ball_model is None:
                            fallback_ball_model = self.resolve_ball_model().model
                        model = fallback_ball_model
                items = self._items.setdefault(MatchId(job.match_id), {})
                key = (job.task_kind, segment, model)
                if key in items:
                    continue
                item = _TrackingItem(
                    MatchId(job.match_id),
                    job.video_path,
                    segment,
                    "auto",
                    ComputeBackend.CLOUD,
                    task_kind=job.task_kind,
                    model=model,
                    status=TrackingItemState.RUNNING,
                    phase=CloudPhase.SUBMITTED,
                    video_sha256=job.video_sha256,
                    job=job,
                )
                if job.cancelling:
                    # The operator cancelled it before the restart: cancel it again.
                    item.cancel.set()
                items[key] = item
                self._start_cloud_thread(item)

    def cancel_match(self, match_id: MatchId) -> None:
        """Cancels queued and running items and the Layer 2 solve when a Match is deleted."""
        self.discard_changed_segments(match_id, ())
        self._layer2.forget(match_id)

    def retry_solve(self, match_id: MatchId) -> None:
        """Lets the next frames request start another Layer 2 solve when the last one failed."""
        self._layer2.retry(match_id)

    def discard_changed_segments(self, match_id: MatchId, segments: Sequence[PlaySegment]) -> None:
        """Keeps work of every Task Kind whose exact bounds and Camera View survived a Play
        Segment edit."""
        kept = set(segments)
        with self._lock:
            items = self._items.get(match_id, {})
            for key in [key for key in items if key[1] not in kept]:
                self._cancel_item(items.pop(key))
            if not items:
                self._items.pop(match_id, None)

    def _cancel_item(self, item: _TrackingItem) -> None:
        if item.status is TrackingItemState.QUEUED:
            self._waiting[item.backend].remove(item)
            item.status = TrackingItemState.CANCELLED
            item.done.set()
        elif item.status is TrackingItemState.RUNNING:
            item.cancel.set()
            item.interrupt.set()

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
                if not waiting or self._paused:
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

        cache = self._cache_for(item.task_kind, item.model)
        sha256: str | None = None
        payload: bytes | None = None
        error = None
        try:
            if not item.cancel.is_set():
                sha256 = convert.video_sha256(item.video_path)
                if not cache.has(sha256, item.segment):
                    backend = self._backend_for(item.task_kind, item.preference, item.model)
                    with self._lock:
                        item.device = backend.device
                        self._default_device = backend.device
                    payload = run_vision_task(
                        cache.request(sha256, item.segment),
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
                        cache.put(sha256, item.segment, payload)
                except Exception as exc:
                    error = str(exc) or type(exc).__name__
                item.status = TrackingItemState.DONE if error is None else TrackingItemState.ERROR
                item.error = error
            self._running = None
            item.done.set()

    # --- Cloud items -----------------------------------------------------------------------

    def _run_cloud_item(self, item: _TrackingItem) -> None:
        result = CloudItemResult(None)
        failure: Exception | None = None
        try:
            result = self._cloud.run(item)
        except CloudStoppedError:
            pass
        except Exception as exc:
            failure = exc

        with self._lock:
            try:
                self._finish_cloud_item(item, result, failure)
            except Exception as exc:
                item.status = TrackingItemState.ERROR
                item.error = _describe(exc)
            finally:
                # Always free the slot and wake waiters, or the cloud queue would stall.
                item.phase = None
                self._cloud.release(item)
                self._cloud_running.remove(item)
                self._cloud_threads.discard(threading.current_thread())
                if not self._cloud_running and not self._waiting[ComputeBackend.CLOUD]:
                    self._cloud.batch_done()
                self._start_workers()
                item.done.set()

    def _finish_cloud_item(
        self, item: _TrackingItem, result: CloudItemResult, failure: Exception | None
    ) -> None:
        if isinstance(failure, CloudCancelError):
            item.status = TrackingItemState.ERROR
            item.error = str(failure)
        elif item.cancel.is_set():
            # Whatever the job returned is discarded.
            self._cloud.settle_cancelled(item, failure)
            item.status = TrackingItemState.CANCELLED
        elif item.stopped:
            item.status = TrackingItemState.CANCELLED
        elif failure is not None:
            item.status = TrackingItemState.ERROR
            item.error = _describe(failure)
        else:
            if result.payload is not None and item.video_sha256 is not None:
                self._cache_for(item.task_kind, item.model).put(
                    item.video_sha256, item.segment, result.payload
                )
            if item.job is not None:
                self._cloud.forget(item.job.job_id)
            if result.run is not None:
                self._cloud.record_run(result.run)
            item.status = TrackingItemState.DONE

    def latest_layer2(
        self,
        match_id: MatchId,
        video_path: Path | None,
        video_sha256: str | None,
        roster: MatchRoster,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        player_anchors: Sequence[PlayerAnchor],
        team_ends: Sequence[TeamEnd],
    ) -> tuple[MatchPlayerTracking | None, str | None, Layer2SolveState]:
        """Latest Layer 2 Player Tracking and its key (when current), without waiting."""
        inputs, _reg_map, _motion = self._cache.resolve_layer2_inputs(
            video_path,
            video_sha256,
            roster,
            segments,
            calibrations,
            self._motion_cache,
            player_anchors,
            team_ends,
        )
        if not inputs.layer1_segments and not player_anchors:
            return None, None, Layer2SolveState.IDLE
        tracking, solve = self._layer2.latest(match_id, inputs)
        return tracking, inputs.key if solve is Layer2SolveState.IDLE else None, solve

    def frames(
        self,
        match_id: MatchId,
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
        """Layer 2 tracking for frames `[start_frame, end_frame]`, starting its solve in the
        background when it is not cached."""
        if start_frame < 0 or end_frame < start_frame:
            raise ValueError(f"Invalid frame range: {start_frame}-{end_frame}")
        if end_frame - start_frame + 1 > MAX_PLAYER_FRAME_WINDOW:
            raise ValueError(f"Frame window exceeds limit of {MAX_PLAYER_FRAME_WINDOW} frames")

        inputs, _reg_map, _motion = self._cache.resolve_layer2_inputs(
            video_path,
            video_sha256,
            roster,
            segments,
            calibrations,
            self._motion_cache,
            player_anchors,
            team_ends,
        )
        tracking, solve = self._layer2.latest(match_id, inputs)
        if tracking is None:
            tracking = MatchPlayerTracking(
                roster, (), anchors=player_anchors, effective_team_ends=team_ends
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
            solve=solve,
        )
