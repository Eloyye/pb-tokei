"""Background Camera Motion tracking service and HTTP response models for `pb-tokei annotate`."""

from __future__ import annotations

import hashlib
import json
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, Field

from pb_tokei import camera_motion
from pb_tokei.annotate.jobs import (
    ActiveJob,
    BackgroundJobState,
    ReorderTrackingIn,
    TrackingItemState,
    TrackingSegment,
)
from pb_tokei.annotate.suspended_jobs import SuspendedCameraMotion
from pb_tokei.calibration import (
    CourtMapping,
    Homography,
    Lens,
    Matrix,
    tracking_fit,
)
from pb_tokei.camera_motion import (
    CalibrationSpan,
    CameraMotionCache,
    FrameRange,
    SpanMotion,
    TrackingCancelledError,
    calibration_spans,
)
from pb_tokei.rally_log import Calibration, CameraView, MatchId, PlaySegment

MAX_FRAME_WINDOW = 10_000

_ACTIVE_STATES = (TrackingItemState.QUEUED, TrackingItemState.RUNNING)


class CameraMotionStatus(StrEnum):
    NO_VIDEO = "no_video"
    IDLE = "idle"
    TRACKING = "tracking"
    READY = "ready"
    ERROR = "error"


class UnmappedRangeOut(BaseModel):
    """An inclusive stretch of frames in a Play Segment that could not be registered."""

    start_frame: int
    end_frame: int
    camera_view: CameraView

    @classmethod
    def from_domain(cls, frame_range: FrameRange) -> UnmappedRangeOut:
        return UnmappedRangeOut(
            start_frame=frame_range.start_frame,
            end_frame=frame_range.end_frame,
            camera_view=frame_range.camera_view,
        )


class TrackCameraMotionIn(BaseModel):
    """Enqueues Camera Motion tracking for the listed Play Segments, or all calibrated ones."""

    segments: list[TrackingSegment] | None = None
    priority_frame: int | None = Field(default=None, ge=0)
    wait: bool = False


class CameraMotionItemOut(TrackingSegment):
    """One active or waiting item in the server-wide Camera Motion queue."""

    id: UUID
    match_id: UUID
    status: TrackingItemState


class CameraMotionSpanOut(TrackingSegment):
    """Camera Motion tracking status and registration summary for one Play Segment."""

    calibrated: bool
    tracked: bool
    status: TrackingItemState | Literal["pending"]
    item_id: UUID | None
    cancelling: bool
    error: str | None
    mapped_frames: int
    unmapped_frames: int
    unmapped_ranges: list[UnmappedRangeOut]


class CameraMotionOut(BaseModel):
    """Camera Motion tracking status, progress %, per-segment summaries, and queue."""

    status: CameraMotionStatus
    error: str | None
    progress: float = Field(
        description=(
            "Percent of frames processed for this Match's running item, or percent of its "
            "Play Segments tracked when it has no running item."
        )
    )
    tracked_spans: int
    total_spans: int
    unmapped_ranges: list[UnmappedRangeOut]
    spans: list[CameraMotionSpanOut]
    queue: list[CameraMotionItemOut]


class LensOut(BaseModel):
    """One-coefficient radial lens distortion about the frame centre (ADR 0011, ADR 0033).

    A court point maps through the frame's `court_to_image` matrix into the undistorted image,
    then appears in the frame at `c + (p - c) * s` with `c = (0.5, 0.5)`, where `s` solves
    `s * (1 + k1 * r^2 * s^2) = 1` for `r^2 = 4 * ((p.x - 0.5)^2 * aspect^2 + (p.y - 0.5)^2) /
    (aspect^2 + 1)`: the distance from the centre in half-diagonals, `aspect` being the frame's
    width over its height.
    """

    k1: float
    aspect: float

    @classmethod
    def from_domain(cls, lens: Lens) -> LensOut:
        return LensOut(k1=lens.k1, aspect=lens.aspect)


class CameraMotionFramesOut(BaseModel):
    """Per-frame court-to-image matrices across an inclusive frame window.

    Entry `i` corresponds to `start_frame + i`: `court_to_image[i]` is the 3×3 matrix when mapped,
    or null otherwise; `lens[i]` is the lens that bends that matrix's image into the frame, or
    null when there is none (draw it straight); `unmapped[i]` is True specifically when the frame
    is inside a tracked Play Segment span whose registration failed (so its positions are Unknown).
    """

    start_frame: int
    end_frame: int
    court_to_image: list[list[list[float]] | None]
    lens: list[LensOut | None]
    unmapped: list[bool]


@dataclass(eq=False)
class _MotionItem:
    match_id: MatchId
    video_path: Path
    segment: PlaySegment
    signature: str
    all_segments: tuple[PlaySegment, ...]
    calibrations: tuple[Calibration, ...]
    id: UUID = field(default_factory=uuid4)
    status: TrackingItemState = TrackingItemState.QUEUED
    error: str | None = None
    progress: float = 0.0
    cancel: threading.Event = field(default_factory=threading.Event)
    done: threading.Event = field(default_factory=threading.Event)

    def snapshot(self) -> CameraMotionItemOut:
        return CameraMotionItemOut(
            id=self.id,
            match_id=self.match_id,
            start_frame=self.segment.start_frame,
            end_frame=self.segment.end_frame,
            camera_view=self.segment.camera_view,
            status=self.status,
        )

    @property
    def label(self) -> str:
        return f"Camera motion ({self.segment.start_frame}-{self.segment.end_frame})"


def _make_fits_court(
    reg_map: Mapping[tuple[CameraView, int], dict[int, Matrix]],
) -> Callable[[Calibration], bool]:
    fits: dict[tuple[CameraView, int], bool] = {}

    def fits_court(cal: Calibration) -> bool:
        key = (cal.camera_view, cal.effective_from_frame)
        if key not in fits:
            fits[key] = tracking_fit(cal, reg_map.get(key)) is not None
        return fits[key]

    return fits_court


def _segment_signature(
    segment: PlaySegment,
    segments: Sequence[PlaySegment],
    calibrations: Sequence[Calibration],
) -> str:
    entries = []
    for span in calibration_spans([segment], calibrations):
        cal = span.calibration
        ref_seg_entry: tuple[int, int, str] | None = None
        if cal.has_off_reference_landmarks:
            ref_seg = next(
                (
                    s
                    for s in segments
                    if s.camera_view is cal.camera_view and s.contains(cal.reference_frame)
                ),
                None,
            )
            if ref_seg is not None:
                ref_seg_entry = (
                    ref_seg.start_frame,
                    ref_seg.end_frame,
                    ref_seg.camera_view.value,
                )
        entries.append(
            {
                "start_frame": span.start_frame,
                "end_frame": span.end_frame,
                "camera_view": span.camera_view.value,
                "effective_from_frame": cal.effective_from_frame,
                "reference_frame": cal.reference_frame,
                "landmarks": [
                    (lm.value, cal.landmarks[lm].x, cal.landmarks[lm].y, cal.landmarks[lm].frame)
                    for lm in sorted(cal.landmarks, key=lambda item: item.value)
                ],
                "ref_seg": ref_seg_entry,
            }
        )
    raw = json.dumps(entries, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def _build_span(
    segment: PlaySegment,
    *,
    calibrated: bool,
    tracked: bool,
    item: _MotionItem | None,
    mapped_frames: int,
    unmapped_frames: int,
    unmapped_ranges: list[UnmappedRangeOut],
) -> CameraMotionSpanOut:
    if not calibrated:
        return CameraMotionSpanOut(
            start_frame=segment.start_frame,
            end_frame=segment.end_frame,
            camera_view=segment.camera_view,
            calibrated=False,
            tracked=False,
            status="pending",
            item_id=None,
            cancelling=False,
            error=None,
            mapped_frames=0,
            unmapped_frames=0,
            unmapped_ranges=[],
        )
    active = item is not None and item.status in _ACTIVE_STATES
    if item is not None and active:
        status: TrackingItemState | Literal["pending"] = item.status
        item_id: UUID | None = item.id
        cancelling = item.status is TrackingItemState.RUNNING and item.cancel.is_set()
        error: str | None = None
    elif tracked:
        status = TrackingItemState.DONE
        item_id = None if item is None else item.id
        cancelling = False
        error = None
    elif item is not None and item.status is not TrackingItemState.DONE:
        status = item.status
        item_id = item.id
        cancelling = False
        error = item.error
    else:
        status = "pending"
        item_id = None
        cancelling = False
        error = None
    return CameraMotionSpanOut(
        start_frame=segment.start_frame,
        end_frame=segment.end_frame,
        camera_view=segment.camera_view,
        calibrated=True,
        tracked=tracked,
        status=status,
        item_id=item_id,
        cancelling=cancelling,
        error=error,
        mapped_frames=mapped_frames,
        unmapped_frames=unmapped_frames,
        unmapped_ranges=unmapped_ranges,
    )


class CameraMotionService:
    """One shared Camera Motion queue across Matches in a Rally Log (ADR 0017).

    Each item tracks one Play Segment on a single local worker thread and moves from queued to
    running, then to done, error, or cancelled. Completed spans are cached on disk beside the
    Rally Log without touching the database.
    """

    def __init__(self, cache_dir: Path) -> None:
        self._cache = CameraMotionCache(cache_dir)
        self._lock = threading.Lock()
        self._items: dict[MatchId, dict[PlaySegment, _MotionItem]] = {}
        self._waiting: list[_MotionItem] = []
        self._running: _MotionItem | None = None
        self._worker: threading.Thread | None = None
        self._paused = False
        self._closed = False

    def set_paused(self, paused: bool) -> None:
        with self._lock:
            self._paused = paused
            self._start_worker()

    def close(self) -> None:
        """Stops all work before a Rally Log switch and waits for the worker to finish.

        A cancelled item stops at its next check and caches nothing further. Spans finished before
        remain cached beside the old Rally Log, ready if it is opened again.
        """
        with self._lock:
            self._closed = True
            for item in self._waiting[:]:
                self._cancel_item(item)
            if self._running is not None:
                self._cancel_item(self._running)
            worker = self._worker
        if worker is not None:
            worker.join()

    def _cancel_item(self, item: _MotionItem) -> None:
        if item.status is TrackingItemState.QUEUED:
            self._waiting.remove(item)
            item.status = TrackingItemState.CANCELLED
            item.done.set()
        elif item.status is TrackingItemState.RUNNING:
            item.cancel.set()

    def _find_item(self, match_id: MatchId, item_id: UUID) -> _MotionItem:
        for item in self._items.get(match_id, {}).values():
            if item.id == item_id:
                return item
        raise KeyError(item_id)

    def cancel_match(self, match_id: MatchId) -> None:
        """Cancels and discards all Camera Motion items for `match_id`."""
        with self._lock:
            items = self._items.pop(match_id, {})
            for item in items.values():
                self._cancel_item(item)
            if self._running is not None and self._running.match_id == match_id:
                self._cancel_item(self._running)

    def cancel(self, match_id: MatchId, item_id: UUID) -> None:
        """Cancels one waiting or running Camera Motion item."""
        with self._lock:
            self._cancel_item(self._find_item(match_id, item_id))

    def reorder(self, match_id: MatchId, item_id: UUID, opts: ReorderTrackingIn) -> None:
        """Moves a waiting item among all waiting Camera Motion items across Matches."""
        with self._lock:
            item = self._find_item(match_id, item_id)
            if item.status is not TrackingItemState.QUEUED:
                raise ValueError("Only waiting Camera Motion items can be moved")
            if opts.relative_to == item_id:
                return
            target = None
            if opts.relative_to is not None:
                target = next(
                    (other for other in self._waiting if other.id == opts.relative_to), None
                )
                if target is None:
                    raise ValueError("The target Camera Motion item is no longer waiting")
            self._waiting.remove(item)
            index = (
                0 if target is None else self._waiting.index(target) + (opts.placement == "after")
            )
            self._waiting.insert(index, item)

    def reconcile(
        self,
        match_id: MatchId,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
    ) -> None:
        """Cancels and discards items whose Play Segment or effective Calibration changed."""
        signatures = {
            segment: _segment_signature(segment, segments, calibrations) for segment in segments
        }
        with self._lock:
            items = self._items.get(match_id, {})
            for segment in [
                seg for seg, item in items.items() if signatures.get(seg) != item.signature
            ]:
                self._cancel_item(items.pop(segment))
            if not items:
                self._items.pop(match_id, None)

    def _active_locked(self) -> list[_MotionItem]:
        running = [] if self._running is None else [self._running]
        return [item for item in running + self._waiting if not item.cancel.is_set()]

    def active_jobs(self) -> list[ActiveJob]:
        with self._lock:
            return [
                ActiveJob(
                    match_id=item.match_id,
                    label=item.label,
                    state=BackgroundJobState.RUNNING,
                    progress=round(item.progress, 1),
                    starts_over=True,
                )
                if item.status is TrackingItemState.RUNNING
                else ActiveJob(item.match_id, item.label, BackgroundJobState.QUEUED)
                for item in self._active_locked()
            ]

    def suspended_jobs(self) -> list[SuspendedCameraMotion]:
        with self._lock:
            return [
                SuspendedCameraMotion(
                    match_id=item.match_id,
                    start_frame=item.segment.start_frame,
                    end_frame=item.segment.end_frame,
                    camera_view=item.segment.camera_view,
                )
                for item in self._active_locked()
            ]

    @property
    def cache(self) -> CameraMotionCache:
        return self._cache

    def mapped_segments(
        self,
        video_path: Path | None,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
    ) -> int:
        """Counts Play Segments fully covered by Calibrations with working fits."""
        return len(self.mapped_play_segments(video_path, segments, calibrations))

    def mapped_play_segments(
        self,
        video_path: Path | None,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
    ) -> set[PlaySegment]:
        """Play Segments covered by working fits, using cached Landmark registrations only."""
        reg_map = self._cache.landmark_frame_to_ref(
            video_path, segments, calibrations, cached_only=True
        )
        fits_court = _make_fits_court(reg_map)
        mapped = set()
        for segment in segments:
            spans = calibration_spans([segment], calibrations)
            covered = sum(span.frame_count for span in spans)
            length = segment.end_frame - segment.start_frame + 1
            if covered == length and all(fits_court(s.calibration) for s in spans):
                mapped.add(segment)
        return mapped

    def calibrated_segments(
        self,
        video_path: Path | None,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        *,
        landmark_frame_to_ref: Mapping[tuple[CameraView, int], dict[int, Matrix]] | None = None,
    ) -> set[PlaySegment]:
        """Play Segments with at least one complete Calibration span."""
        reg_map = (
            self._cache.landmark_frame_to_ref(video_path, segments, calibrations)
            if landmark_frame_to_ref is None
            else landmark_frame_to_ref
        )
        fits_court = _make_fits_court(reg_map)
        calibrated: set[PlaySegment] = set()
        for segment in segments:
            spans = calibration_spans([segment], calibrations)
            if any(fits_court(s.calibration) for s in spans):
                calibrated.add(segment)
        return calibrated

    def _is_replaced(self, item: _MotionItem) -> bool:
        latest = self._items.get(item.match_id, {}).get(item.segment)
        return latest is not None and latest is not item

    def _queue_snapshot(self) -> list[CameraMotionItemOut]:
        queue: list[CameraMotionItemOut] = []
        if self._running is not None and not self._is_replaced(self._running):
            queue.append(self._running.snapshot())
        queue.extend(item.snapshot() for item in self._waiting)
        return queue

    def status(
        self,
        match_id: MatchId,
        video_path: Path | None,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
    ) -> CameraMotionOut:
        if video_path is None or not video_path.is_file():
            return CameraMotionOut(
                status=CameraMotionStatus.NO_VIDEO,
                error=None,
                progress=0.0,
                tracked_spans=0,
                total_spans=0,
                unmapped_ranges=[],
                spans=[],
                queue=[],
            )
        ordered = sorted(segments, key=lambda s: s.start_frame)
        reg_map = self._cache.landmark_frame_to_ref(video_path, ordered, calibrations)
        cached, _missing = self._cache.load_cached(
            video_path, ordered, calibrations, landmark_frame_to_ref=reg_map
        )
        cached_by_bounds = {(s.start_frame, s.end_frame): s for s in cached.spans}

        fits_court = _make_fits_court(reg_map)
        seg_facts: list[tuple[PlaySegment, str, bool, bool, int, int, list[UnmappedRangeOut]]] = []
        for segment in ordered:
            sig = _segment_signature(segment, ordered, calibrations)
            complete_spans = [
                span
                for span in calibration_spans([segment], calibrations)
                if fits_court(span.calibration)
            ]
            calibrated = bool(complete_spans)
            present_hits = [
                hit
                for span in complete_spans
                if (hit := cached_by_bounds.get((span.start_frame, span.end_frame))) is not None
            ]
            tracked = calibrated and len(present_hits) == len(complete_spans)
            mapped_frames = sum(hit.mapped_count for hit in present_hits)
            unmapped_frames = sum(hit.unmapped_count for hit in present_hits)
            ranges = [
                UnmappedRangeOut.from_domain(r)
                for hit in present_hits
                for r in hit.unmapped_ranges()
            ]
            seg_facts.append(
                (segment, sig, calibrated, tracked, mapped_frames, unmapped_frames, ranges)
            )

        with self._lock:
            items = self._items.get(match_id, {})
            queue = self._queue_snapshot()
            span_outs: list[CameraMotionSpanOut] = []
            running_item: _MotionItem | None = None
            for (
                segment,
                sig,
                calibrated,
                tracked,
                mapped_frames,
                unmapped_frames,
                ranges,
            ) in seg_facts:
                raw_item = items.get(segment)
                item = (
                    raw_item
                    if raw_item is not None
                    and raw_item.video_path == video_path
                    and raw_item.signature == sig
                    else None
                )
                if (
                    calibrated
                    and not tracked
                    and item is not None
                    and item.status is TrackingItemState.DONE
                ):
                    refreshed, refreshed_missing = self._cache.load_cached(
                        video_path, [segment], calibrations, landmark_frame_to_ref=reg_map
                    )
                    if not refreshed_missing and refreshed.spans:
                        tracked = True
                        mapped_frames = sum(hit.mapped_count for hit in refreshed.spans)
                        unmapped_frames = sum(hit.unmapped_count for hit in refreshed.spans)
                        ranges = [
                            UnmappedRangeOut.from_domain(r)
                            for hit in refreshed.spans
                            for r in hit.unmapped_ranges()
                        ]
                if calibrated and item is not None and item.status is TrackingItemState.RUNNING:
                    running_item = item
                span_outs.append(
                    _build_span(
                        segment,
                        calibrated=calibrated,
                        tracked=tracked,
                        item=item,
                        mapped_frames=mapped_frames,
                        unmapped_frames=unmapped_frames,
                        unmapped_ranges=ranges,
                    )
                )
            running_progress = None if running_item is None else running_item.progress

        all_unmapped = [r for span in span_outs for r in span.unmapped_ranges]

        tracked_count = sum(s.tracked for s in span_outs)
        total = len(span_outs)
        error = next((s.error for s in span_outs if s.error), None)
        if any(s.status in _ACTIVE_STATES for s in span_outs):
            state = CameraMotionStatus.TRACKING
        elif any(s.calibrated and s.status == "pending" for s in span_outs):
            state = CameraMotionStatus.IDLE
        elif any(s.status == TrackingItemState.ERROR for s in span_outs):
            state = CameraMotionStatus.ERROR
        else:
            state = CameraMotionStatus.READY

        if running_progress is not None:
            progress = round(running_progress, 1)
        elif total:
            progress = round(100.0 * tracked_count / total, 1)
        else:
            progress = 0.0

        return CameraMotionOut(
            status=state,
            error=error,
            progress=progress,
            tracked_spans=tracked_count,
            total_spans=total,
            unmapped_ranges=all_unmapped,
            spans=span_outs,
            queue=queue,
        )

    def enqueue(
        self,
        match_id: MatchId,
        video_path: Path,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        *,
        requested: Sequence[PlaySegment] | None = None,
        explicit: bool = False,
        landmark_frame_to_ref: Mapping[tuple[CameraView, int], dict[int, Matrix]] | None = None,
    ) -> list[threading.Event]:
        """Queues calibrated, uncached Play Segments for Camera Motion tracking.

        Reuses active non-cancelling items with a matching signature. When `explicit` is False,
        cancelled, errored, and cancelling items with the current signature are skipped so
        automatic polling does not re-queue them.
        """
        with self._lock:
            if self._closed:
                raise RuntimeError("Camera Motion queue is closed")

        all_segments = tuple(segments)
        all_calibrations = tuple(calibrations)
        signatures = {
            segment: _segment_signature(segment, all_segments, all_calibrations)
            for segment in all_segments
        }
        reg_map = (
            self._cache.landmark_frame_to_ref(video_path, all_segments, all_calibrations)
            if landmark_frame_to_ref is None
            else landmark_frame_to_ref
        )
        raw_requested = (
            sorted(all_segments, key=lambda s: s.start_frame) if requested is None else requested
        )
        unique_requested: list[PlaySegment] = []
        seen: set[PlaySegment] = set()
        for segment in raw_requested:
            if segment in seen or segment not in signatures:
                continue
            seen.add(segment)
            unique_requested.append(segment)

        _cached, missing = self._cache.load_cached(
            video_path, unique_requested, all_calibrations, landmark_frame_to_ref=reg_map
        )
        missing_bounds = {(span.start_frame, span.end_frame) for span, _ in missing}

        candidates = [
            segment
            for segment in unique_requested
            if any(
                (span.start_frame, span.end_frame) in missing_bounds
                for span in calibration_spans([segment], all_calibrations)
            )
        ]

        with self._lock:
            if self._closed:
                raise RuntimeError("Camera Motion queue is closed")
            items = self._items.setdefault(match_id, {})
            for seg in [
                seg
                for seg, existing in items.items()
                if existing.video_path != video_path or signatures.get(seg) != existing.signature
            ]:
                self._cancel_item(items.pop(seg))

            done: list[threading.Event] = []
            for segment in candidates:
                existing = items.get(segment)
                if existing is not None:
                    if existing.status in _ACTIVE_STATES and not existing.cancel.is_set():
                        done.append(existing.done)
                        continue
                    if existing.status is TrackingItemState.DONE:
                        _, refreshed_missing = self._cache.load_cached(
                            video_path, [segment], all_calibrations, landmark_frame_to_ref=reg_map
                        )
                        if not refreshed_missing:
                            continue
                    if not explicit and (
                        existing.status in (TrackingItemState.CANCELLED, TrackingItemState.ERROR)
                        or (
                            existing.status is TrackingItemState.RUNNING
                            and existing.cancel.is_set()
                        )
                    ):
                        continue
                item = _MotionItem(
                    match_id=match_id,
                    video_path=video_path,
                    segment=segment,
                    signature=signatures[segment],
                    all_segments=all_segments,
                    calibrations=all_calibrations,
                )
                items[segment] = item
                self._waiting.append(item)
                done.append(item.done)

            if not items:
                self._items.pop(match_id, None)
            self._start_worker()
            return done

    def _start_worker(self) -> None:
        if self._waiting and self._worker is None and not self._paused:
            self._worker = threading.Thread(target=self._run_queue, daemon=True)
            self._worker.start()

    def _run_queue(self) -> None:
        while True:
            with self._lock:
                if not self._waiting or self._paused:
                    self._worker = None
                    return
                item = self._waiting.pop(0)
                self._running = item
                item.status = TrackingItemState.RUNNING
            self._track_item(item)

    def _track_item(self, item: _MotionItem) -> None:
        tracked_spans: list[tuple[CalibrationSpan, Homography, SpanMotion]] = []
        error: str | None = None
        try:
            if not item.cancel.is_set():
                span_cals = list(
                    {
                        (span.camera_view, span.calibration.effective_from_frame): span.calibration
                        for span in calibration_spans([item.segment], item.calibrations)
                    }.values()
                )
                reg_map = self._cache.landmark_frame_to_ref(
                    item.video_path,
                    item.all_segments,
                    span_cals,
                    cancel=item.cancel,
                )
                _cached, missing = self._cache.load_cached(
                    item.video_path,
                    [item.segment],
                    item.calibrations,
                    landmark_frame_to_ref=reg_map,
                )
                total_frames = max(1, sum(span.frame_count for span, _ in missing))
                completed_before = 0
                for span, base in missing:
                    if item.cancel.is_set():
                        break
                    span_frames = span.frame_count

                    def on_progress(
                        done: int,
                        total: int,
                        *,
                        _offset: int = completed_before,
                        _span_frames: int = span_frames,
                    ) -> None:
                        span_done = (
                            done
                            if total == _span_frames
                            else round(_span_frames * done / max(1, total))
                        )
                        overall = min(total_frames, _offset + span_done)
                        with self._lock:
                            item.progress = 100.0 * overall / total_frames

                    tracked = camera_motion.track_span(
                        item.video_path,
                        span,
                        base,
                        cancel=item.cancel,
                        on_progress=on_progress,
                    )
                    tracked_spans.append((span, base, tracked))
                    completed_before += span_frames
                    with self._lock:
                        item.progress = 100.0 * completed_before / total_frames
        except TrackingCancelledError:
            pass
        except Exception as exc:
            error = str(exc) or type(exc).__name__

        self._commit_or_cancel(item, tracked_spans, error)

    def _commit_or_cancel(
        self,
        item: _MotionItem,
        tracked_spans: list[tuple[CalibrationSpan, Homography, SpanMotion]],
        error: str | None,
    ) -> None:
        with self._lock:
            if item.cancel.is_set():
                item.status = TrackingItemState.CANCELLED
            else:
                if error is None:
                    try:
                        for span, base, tracked in tracked_spans:
                            self._cache.put(item.video_path, span, base, tracked)
                    except Exception as exc:
                        error = str(exc) or type(exc).__name__
                item.status = TrackingItemState.DONE if error is None else TrackingItemState.ERROR
                item.error = error
            self._running = None
            item.done.set()

    def frames(
        self,
        video_path: Path | None,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        start_frame: int,
        end_frame: int,
    ) -> CameraMotionFramesOut:
        if start_frame < 0 or end_frame < start_frame:
            raise ValueError(f"Invalid frame range: {start_frame}-{end_frame}")
        if end_frame - start_frame + 1 > MAX_FRAME_WINDOW:
            raise ValueError(f"Frame window exceeds limit of {MAX_FRAME_WINDOW} frames")

        count = end_frame - start_frame + 1
        if video_path is None or not video_path.is_file():
            return CameraMotionFramesOut(
                start_frame=start_frame,
                end_frame=end_frame,
                court_to_image=[None] * count,
                lens=[None] * count,
                unmapped=[False] * count,
            )

        reg_map = self._cache.landmark_frame_to_ref(video_path, segments, calibrations)
        cached, _ = self._cache.load_cached(
            video_path, segments, calibrations, landmark_frame_to_ref=reg_map
        )
        mapping = CourtMapping(
            segments, calibrations, camera_motion=cached, landmark_frame_to_ref=reg_map
        )
        matrices: list[list[list[float]] | None] = []
        lenses: list[LensOut | None] = []
        unmapped: list[bool] = []
        for frame in range(start_frame, end_frame + 1):
            homography = mapping.at(frame) if cached.covers(frame) else None
            matrices.append(None if homography is None else _rows(homography.court_to_image))
            lenses.append(
                None
                if homography is None or homography.lens is None
                else LensOut.from_domain(homography.lens)
            )
            unmapped.append(cached.covers(frame) and homography is None)

        return CameraMotionFramesOut(
            start_frame=start_frame,
            end_frame=end_frame,
            court_to_image=matrices,
            lens=lenses,
            unmapped=unmapped,
        )


def _rows(matrix: Matrix) -> list[list[float]]:
    return [[float(v) for v in row] for row in matrix]
