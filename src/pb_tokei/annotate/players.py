"""Background Player Tracking service and HTTP response models for `pb-tokei annotate`."""

from __future__ import annotations

import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, Field

from pb_tokei import convert
from pb_tokei.annotate.jobs import ActiveJob, BackgroundJobState
from pb_tokei.calibration import CourtMapping
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.player_tracking import (
    DEFAULT_DETECTION_STRIDE,
    OPPOSITE_END_FLIP_Y_FT,
    PlayerTrackingCache,
    SegmentDetections,
    extract_segment_detections,
)
from pb_tokei.player_vision import (
    DEFAULT_DETECTOR_MODEL_ID,
    DEFAULT_POSE_MODEL_ID,
    DeviceKind,
    DevicePreference,
    TorchVisionBackend,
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

MAX_PLAYER_FRAME_WINDOW = 2_000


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
    wait: bool = False


class ReorderTrackingIn(BaseModel):
    """Places a waiting item before or after another waiting item, or at the front."""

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


class PlayerTrackingSpanOut(TrackingSegment):
    """Layer 1 tracking status for one Play Segment."""

    tracked: bool
    mapped: bool
    status: TrackingItemState | Literal["pending"]
    item_id: UUID | None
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
    id: UUID = field(default_factory=uuid4)
    status: TrackingItemState = TrackingItemState.QUEUED
    error: str | None = None
    device: DeviceKind | None = None
    progress: float = 0.0
    cancel: threading.Event = field(default_factory=threading.Event)
    done: threading.Event = field(default_factory=threading.Event)

    def snapshot(self) -> TrackingItemOut:
        return TrackingItemOut(
            id=self.id,
            match_id=self.match_id,
            start_frame=self.segment.start_frame,
            end_frame=self.segment.end_frame,
            camera_view=self.segment.camera_view,
            status=self.status,
        )


class PlayerTrackingService:
    """One Layer 1 inference worker across Matches, with Layer 2 solved on demand."""

    def __init__(
        self,
        cache_dir: Path,
        motion_cache: CameraMotionCache,
        *,
        backend_factory: Callable[[DevicePreference], VisionBackend] | None = None,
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
        self._lock = threading.Lock()
        self._items: dict[MatchId, dict[PlaySegment, _TrackingItem]] = {}
        self._waiting: list[_TrackingItem] = []
        self._running: _TrackingItem | None = None
        self._worker: threading.Thread | None = None
        self._backends: dict[DeviceKind, VisionBackend] = {}
        self._default_device: DeviceKind | None = None
        self._closed = False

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
            running = self._running
            if running is not None and not running.cancel.is_set():
                seg = running.segment
                jobs.append(
                    ActiveJob(
                        match_id=running.match_id,
                        label=f"Player tracking ({seg.start_frame}-{seg.end_frame})",
                        state=BackgroundJobState.RUNNING,
                    )
                )
            for item in self._waiting:
                if not item.cancel.is_set():
                    seg = item.segment
                    jobs.append(
                        ActiveJob(
                            match_id=item.match_id,
                            label=f"Player tracking ({seg.start_frame}-{seg.end_frame})",
                            state=BackgroundJobState.QUEUED,
                        )
                    )
        return jobs

    def close(self) -> None:
        """Cancels all work and waits for the current worker before a Rally Log switch."""
        with self._lock:
            self._closed = True
            for item in self._waiting[:]:
                self._cancel_item(item)
            if self._running is not None:
                self._cancel_item(self._running)
            worker = self._worker
        if worker is not None:
            worker.join()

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
        device = select_device(preference)
        with self._lock:
            existing = self._backends.get(device)
            if existing is not None:
                return existing
        backend = TorchVisionBackend(
            device=device.value,
            detector_model=self._cache.detector_model,
            pose_model=self._cache.pose_model,
        )
        with self._lock:
            self._backends[device] = backend
        return backend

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
            queue = [item.snapshot() for item in self._waiting]
            active = self._running
            if active is not None:
                latest = self._items.get(active.match_id, {}).get(active.segment)
                # A retried segment gets a waiting item while the previous batch winds down.
                if latest is None or latest is active:
                    queue.insert(0, active.snapshot())
            running = None
            spans = []
            for segment in sorted(segments, key=lambda seg: seg.start_frame):
                item = items.get(segment)
                if item is not None and item.video_path != video_path:
                    item = None
                if item is not None and item.status is TrackingItemState.RUNNING:
                    running = item
                tracked = video_sha256 is not None and self._cache.has_layer1(video_sha256, segment)
                if item is not None and item.status in _ACTIVE_STATES:
                    segment_status = item.status
                elif tracked:
                    segment_status = TrackingItemState.DONE
                elif item is not None and item.status is not TrackingItemState.DONE:
                    segment_status = item.status
                else:
                    segment_status = "pending"
                spans.append(
                    PlayerTrackingSpanOut(
                        start_frame=segment.start_frame,
                        end_frame=segment.end_frame,
                        camera_view=segment.camera_view,
                        tracked=tracked,
                        mapped=segment in mapped,
                        status=segment_status,
                        item_id=None if item is None else item.id,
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
            elif running is not None or any(s.status == TrackingItemState.QUEUED for s in spans):
                state = PlayerTrackingStatus.TRACKING
                if running is not None:
                    progress = running.progress
                    device = running.device or device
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
    ) -> list[threading.Event]:
        """Queues segments in order, reusing the ticket for active duplicates.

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
                    item = _TrackingItem(match_id, video_path, segment, device)
                    items[segment] = item
                    self._waiting.append(item)
                if front and item.status is TrackingItemState.QUEUED:
                    self._waiting.remove(item)
                    self._waiting.insert(0, item)
                done.append(item.done)
            if self._waiting and self._worker is None:
                self._worker = threading.Thread(target=self._run_queue, daemon=True)
                self._worker.start()
            return done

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
            self._waiting.remove(item)
            item.status = TrackingItemState.CANCELLED
            item.done.set()
        elif item.status is TrackingItemState.RUNNING:
            item.cancel.set()

    def _find_item(self, match_id: MatchId, item_id: UUID) -> _TrackingItem:
        for item in self._items.get(match_id, {}).values():
            if item.id == item_id:
                return item
        raise KeyError(item_id)

    def cancel(self, match_id: MatchId, item_id: UUID) -> None:
        with self._lock:
            self._cancel_item(self._find_item(match_id, item_id))

    def reorder(self, match_id: MatchId, item_id: UUID, opts: ReorderTrackingIn) -> None:
        with self._lock:
            item = self._find_item(match_id, item_id)
            if item.status is not TrackingItemState.QUEUED:
                raise ValueError("Only waiting Player Tracking items can be moved")
            if opts.relative_to == item_id:
                return
            target = None
            if opts.relative_to is not None:
                target = next(
                    (other for other in self._waiting if other.id == opts.relative_to), None
                )
                if target is None:
                    raise ValueError("The target Player Tracking item is no longer waiting")
            self._waiting.remove(item)
            index = (
                0 if target is None else self._waiting.index(target) + (opts.placement == "after")
            )
            self._waiting.insert(index, item)

    def _run_queue(self) -> None:
        while True:
            with self._lock:
                if not self._waiting:
                    self._worker = None
                    return
                item = self._waiting.pop(0)
                self._running = item
                item.status = TrackingItemState.RUNNING
            self._track_item(item)

    def _track_item(self, item: _TrackingItem) -> None:
        def on_progress(done: int, total: int) -> None:
            with self._lock:
                item.progress = 100.0 * done / total

        sha256: str | None = None
        detections: SegmentDetections | None = None
        error = None
        try:
            if not item.cancel.is_set():
                sha256 = convert.video_sha256(item.video_path)
                if not self._cache.has_layer1(sha256, item.segment):
                    backend = self._get_backend(item.preference)
                    with self._lock:
                        item.device = backend.device
                        self._default_device = backend.device
                    detections = extract_segment_detections(
                        item.video_path,
                        item.segment,
                        backend,
                        stride=self._cache.stride,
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
                    if sha256 is not None and detections is not None:
                        self._cache.put_layer1(sha256, item.segment, detections)
                except Exception as exc:
                    error = str(exc) or type(exc).__name__
                item.status = TrackingItemState.DONE if error is None else TrackingItemState.ERROR
                item.error = error
            self._running = None
            item.done.set()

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
