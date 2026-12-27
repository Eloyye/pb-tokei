"""Ball Layer 2 tracks, event queries, and HTTP response models for `pb-tokei annotate`."""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, Field

from pb_tokei.annotate.layer2 import Layer2SolveState
from pb_tokei.ball_events import (
    BallEvent,
    BallEventKind,
    BounceEvent,
    ContactEvent,
    FramePlayerLookup,
    NetCrossingDirection,
    NetCrossingEvent,
    SolvedBallEvents,
    detect_ball_events,
)
from pb_tokei.ball_tracking import BallTrackingCache, SolvedBallSegment
from pb_tokei.camera_motion import CameraMotionCache
from pb_tokei.rally_log import Calibration, PlaySegment

MAX_BALL_FRAME_WINDOW = 2_000


class BallTrackingFrameOut(BaseModel):
    """One Layer 2 ball position on a frame, with optional ground-plane court coordinates."""

    frame: int
    x: float
    y: float
    confidence: float
    interpolated: bool
    court_x: float | None
    court_y: float | None
    track_id: int


class BallTrackingFramesOut(BaseModel):
    """Windowed Layer 2 ball points across an inclusive frame range."""

    start_frame: int
    end_frame: int
    frames: list[BallTrackingFrameOut]
    model: str | None = Field(
        description=(
            "The ball model ID whose detections produced these frames, or null when no "
            "segment in the window is tracked."
        ),
    )


class ContactBallEventOut(BaseModel):
    """A detected paddle or body contact event on a frame."""

    kind: Literal[BallEventKind.CONTACT] = BallEventKind.CONTACT
    frame: int
    confidence: float
    x: float
    y: float
    hitter_id: UUID | None
    hitter_confidence: float


class BounceBallEventOut(BaseModel):
    """A detected ground bounce event on a frame, with court landing coordinates."""

    kind: Literal[BallEventKind.BOUNCE] = BallEventKind.BOUNCE
    frame: int
    confidence: float
    x: float
    y: float
    court_x: float
    court_y: float


class NetCrossingBallEventOut(BaseModel):
    """A detected ball crossing over the net plane on a frame."""

    kind: Literal[BallEventKind.NET_CROSSING] = BallEventKind.NET_CROSSING
    frame: int
    confidence: float
    x: float
    y: float
    direction: NetCrossingDirection


BallEventOut = Annotated[
    ContactBallEventOut | BounceBallEventOut | NetCrossingBallEventOut,
    Field(discriminator="kind"),
]


class BallTrackingEventsOut(BaseModel):
    """Detected ball contacts, bounces, and net crossings across tracked Main View segments."""

    events: list[BallEventOut]
    player_solve: Layer2SolveState
    model: str | None = Field(
        description=(
            "The ball model ID whose detections produced these events, or null when no "
            "Main View segment is tracked."
        ),
    )


class BallFlightFrameOut(BaseModel):
    """The ball on one frame: the court point directly below it, and its height."""

    frame: int
    x: float = Field(description="Court feet from the centreline, directly below the ball.")
    y: float = Field(description="Court feet from the net, directly below the ball.")
    height: float = Field(description="Feet above the court.")
    error_ft: float = Field(description="The likely error of the court point, in feet.")


class BallFlightEventOut(BaseModel):
    """A contact or bounce that starts or ends a flight."""

    kind: Literal["contact", "bounce"]
    frame: int
    x: float
    y: float
    height: float
    error_ft: float
    hitter_id: UUID | None = Field(description="The Player who made a contact, when known.")
    recorded: bool = Field(description="Whether a recorded Shot fixes this event's frame.")


class BallFlightsOut(BaseModel):
    """The ball's fitted 3D path through one Main View Play Segment. Frames the fit can't support
    are left out."""

    start_frame: int
    end_frame: int
    frames: list[BallFlightFrameOut]
    events: list[BallFlightEventOut]
    player_solve: Layer2SolveState
    model: str | None = Field(
        description="The ball model whose detections were fitted, or null when none are cached."
    )


def _event_out(event: BallEvent) -> BallEventOut:
    match event:
        case ContactEvent():
            return ContactBallEventOut(
                frame=event.frame,
                confidence=event.confidence,
                x=event.image_point.x,
                y=event.image_point.y,
                hitter_id=event.hitter_id,
                hitter_confidence=event.hitter_confidence,
            )
        case BounceEvent():
            return BounceBallEventOut(
                frame=event.frame,
                confidence=event.confidence,
                x=event.image_point.x,
                y=event.image_point.y,
                court_x=event.court_point.x,
                court_y=event.court_point.y,
            )
        case NetCrossingEvent():
            return NetCrossingBallEventOut(
                frame=event.frame,
                confidence=event.confidence,
                x=event.image_point.x,
                y=event.image_point.y,
                direction=event.direction,
            )


class BallTrackingService:
    """Serves windowed Layer 2 ball tracks and detected ball events with bounded in-memory LRUs."""

    def __init__(
        self,
        ball_cache: Callable[[], BallTrackingCache],
        motion_cache: CameraMotionCache,
        *,
        max_cached_segments: int = 16,
    ) -> None:
        self._ball_cache = ball_cache
        self._motion_cache = motion_cache
        self._max_cached_segments = max(0, max_cached_segments)
        self._lock = threading.Lock()
        self._lru: OrderedDict[str, SolvedBallSegment] = OrderedDict()
        self._events_lru: OrderedDict[str, SolvedBallEvents] = OrderedDict()

    def _get_cached(self, key: str) -> SolvedBallSegment | None:
        with self._lock:
            hit = self._lru.get(key)
            if hit is not None:
                self._lru.move_to_end(key)
            return hit

    def _put_cached(self, key: str, solved: SolvedBallSegment) -> None:
        if self._max_cached_segments <= 0:
            return
        with self._lock:
            self._lru[key] = solved
            self._lru.move_to_end(key)
            while len(self._lru) > self._max_cached_segments:
                self._lru.popitem(last=False)

    def _get_cached_events(self, key: str) -> SolvedBallEvents | None:
        with self._lock:
            hit = self._events_lru.get(key)
            if hit is not None:
                self._events_lru.move_to_end(key)
            return hit

    def _put_cached_events(self, key: str, solved: SolvedBallEvents) -> None:
        if self._max_cached_segments <= 0:
            return
        with self._lock:
            self._events_lru[key] = solved
            self._events_lru.move_to_end(key)
            while len(self._events_lru) > self._max_cached_segments:
                self._events_lru.popitem(last=False)

    def has_tracked_segments(
        self, video_sha256: str | None, segments: Sequence[PlaySegment]
    ) -> bool:
        """Whether any Main View Play Segment has Layer 1 ball tracking cached."""
        cache = self._ball_cache()
        return bool(cache.tracked_main_segments(video_sha256, segments))

    def frames(
        self,
        video_path: Path | None,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        start_frame: int,
        end_frame: int,
    ) -> BallTrackingFramesOut:
        """Layer 2 ball points for `[start_frame, end_frame]` across tracked Main View and Sideline
        View Play Segments."""
        if start_frame < 0 or end_frame < start_frame:
            raise ValueError(f"Invalid frame range: {start_frame}-{end_frame}")
        if end_frame - start_frame + 1 > MAX_BALL_FRAME_WINDOW:
            raise ValueError(f"Frame window exceeds limit of {MAX_BALL_FRAME_WINDOW} frames")

        cache = self._ball_cache()
        tracked = [
            seg
            for seg in cache.tracked_segments(video_sha256, segments)
            if seg.end_frame >= start_frame and seg.start_frame <= end_frame
        ]
        if not tracked or video_sha256 is None:
            return BallTrackingFramesOut(
                start_frame=start_frame, end_frame=end_frame, frames=[], model=None
            )

        reg_map, motion = self._motion_cache.load_cached_with_registrations(
            video_path, segments, calibrations
        )

        frames_out: list[BallTrackingFrameOut] = []
        loaded_any = False
        for seg in tracked:
            l2_key = cache.layer2_key(video_sha256, seg, calibrations, motion, reg_map)
            solved = self._get_cached(l2_key)
            if solved is None:
                solved = cache.load_or_solve_segment(
                    video_sha256,
                    seg,
                    calibrations,
                    motion,
                    reg_map,
                )
                if solved is None:
                    continue
                self._put_cached(l2_key, solved)
            loaded_any = True

            lo = max(start_frame, seg.start_frame)
            hi = min(end_frame, seg.end_frame)
            for frame in range(lo, hi + 1):
                pt = solved.point_at(frame)
                if pt is None:
                    continue
                frames_out.append(
                    BallTrackingFrameOut(
                        frame=frame,
                        x=pt.x,
                        y=pt.y,
                        confidence=pt.confidence,
                        interpolated=pt.interpolated,
                        court_x=None if pt.court_point is None else pt.court_point.x,
                        court_y=None if pt.court_point is None else pt.court_point.y,
                        track_id=pt.track_id,
                    )
                )

        return BallTrackingFramesOut(
            start_frame=start_frame,
            end_frame=end_frame,
            frames=frames_out,
            model=cache.model if loaded_any else None,
        )

    def events(
        self,
        video_path: Path | None,
        video_sha256: str | None,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        *,
        player_tracking: FramePlayerLookup | None = None,
        player_layer2_key: str | None = None,
        player_solve: Layer2SolveState = Layer2SolveState.IDLE,
    ) -> BallTrackingEventsOut:
        """Detected ball events across all tracked Main View Play Segments.

        Caches results on disk and in the bounded in-memory LRU only when `player_solve` is
        `IDLE`; while a Player Layer 2 solve is running or failed, runs as a non-caching
        pass-through so stale player data is never cached under a current key.
        """
        cache = self._ball_cache()
        tracked = cache.tracked_main_segments(video_sha256, segments)
        if not tracked or video_sha256 is None:
            return BallTrackingEventsOut(events=[], player_solve=player_solve, model=None)

        reg_map, motion = self._motion_cache.load_cached_with_registrations(
            video_path, segments, calibrations
        )
        can_cache = player_solve is Layer2SolveState.IDLE and (
            player_tracking is None or player_layer2_key is not None
        )

        events_out: list[BallEventOut] = []
        loaded_any = False
        for seg in tracked:
            l2_key = cache.layer2_key(video_sha256, seg, calibrations, motion, reg_map)
            if can_cache:
                ev_key = cache.events_key(seg, l2_key, player_layer2_key)
                solved_events = self._get_cached_events(ev_key)
                if solved_events is None:
                    solved_events = cache.load_or_detect_events(
                        video_sha256,
                        seg,
                        calibrations,
                        motion,
                        reg_map,
                        player_tracking=player_tracking,
                        player_layer2_key=player_layer2_key,
                        solved_ball=self._get_cached(l2_key),
                        ball_layer2_key=l2_key,
                    )
                    if solved_events is None:
                        continue
                    self._put_cached_events(ev_key, solved_events)
            else:
                solved_ball = self._get_cached(l2_key)
                if solved_ball is None:
                    solved_ball = cache.load_or_solve_segment(
                        video_sha256,
                        seg,
                        calibrations,
                        motion,
                        reg_map,
                    )
                    if solved_ball is None:
                        continue
                    self._put_cached(l2_key, solved_ball)
                solved_events = detect_ball_events(solved_ball, player_tracking)
            loaded_any = True

            events_out.extend(_event_out(ev) for ev in solved_events.events)

        return BallTrackingEventsOut(
            events=events_out,
            player_solve=player_solve,
            model=cache.model if loaded_any else None,
        )
