"""Ball Layer 2 tracks, event queries, and HTTP response models for `pb-tokei annotate`."""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, Field

from pb_tokei.annotate.layer2 import Layer2SolveState
from pb_tokei.ball_event_scores import (
    BallEventScoresCache,
    LearnedEvent,
    learned_events,
    likely_events,
)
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
from pb_tokei.ball_flight import (
    BallFlightEvent,
    RecordedShot,
    SolvedBallFlights,
    solve_ball_flights,
)
from pb_tokei.ball_labels import BallMark
from pb_tokei.ball_tracking import BallTrackingCache, SolvedBallSegment
from pb_tokei.calibration import CourtMapping, Matrix
from pb_tokei.camera_motion import CameraMotion, CameraMotionCache
from pb_tokei.rally_log import (
    Calibration,
    CameraView,
    Certainty,
    ContactKind,
    Fact,
    Game,
    PlaySegment,
    Shot,
)
from pb_tokei.repeated_frames import RepeatedFramesCache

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
    """A detected ground bounce event on a frame, with court landing coordinates. A learned bounce
    has none without a Calibration, or where the ball is lost."""

    kind: Literal[BallEventKind.BOUNCE] = BallEventKind.BOUNCE
    frame: int
    confidence: float
    x: float
    y: float
    court_x: float | None
    court_y: float | None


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
    """Ball contacts, bounces and net crossings across tracked Play Segments."""

    events: list[BallEventOut]
    player_solve: Layer2SolveState
    model: str | None = Field(
        description=(
            "The ball model ID whose detections produced these events, or null when there are "
            "no Play Segments to find them in."
        ),
    )
    event_model: str | None = Field(
        description=(
            "The learned event model behind the contacts and bounces of `learned_segments`, or "
            "null when it has run on none."
        )
    )
    learned_segments: int = Field(
        description="Play Segments whose contacts and bounces come from `event_model`."
    )
    rule_segments: int = Field(
        description="Main View Play Segments whose contacts and bounces come from the event rules."
    )


def no_ball_events(player_solve: Layer2SolveState = Layer2SolveState.IDLE) -> BallTrackingEventsOut:
    return BallTrackingEventsOut(
        events=[],
        player_solve=player_solve,
        model=None,
        event_model=None,
        learned_segments=0,
        rule_segments=0,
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
    """The ball's fitted 3D path through one Play Segment. Frames the fit can't support are
    left out."""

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


def _learned_event_out(event: LearnedEvent) -> BallEventOut:
    if event.mark is BallMark.CONTACT:
        return ContactBallEventOut(
            frame=event.frame,
            confidence=event.score,
            x=event.x,
            y=event.y,
            hitter_id=event.hitter_id,
            hitter_confidence=event.hitter_confidence,
        )
    return BounceBallEventOut(
        frame=event.frame,
        confidence=event.score,
        x=event.x,
        y=event.y,
        court_x=None if event.court_point is None else event.court_point.x,
        court_y=None if event.court_point is None else event.court_point.y,
    )


def _flight_event_out(event: BallFlightEvent) -> BallFlightEventOut:
    return BallFlightEventOut(
        kind=event.kind.value,
        frame=event.frame,
        x=event.point.x,
        y=event.point.y,
        height=event.point.height,
        error_ft=event.point.error_ft,
        hitter_id=event.hitter_id,
        recorded=event.recorded,
    )


def _observed[T](fact: Fact[T]) -> T | None:
    return fact.value if fact.certainty is Certainty.OBSERVED else None


def recorded_shots(games: Sequence[Game], segment: PlaySegment) -> tuple[RecordedShot, ...]:
    """What the operator observed of the Shots hit in `segment`, for the Flights to pass through."""
    recorded: list[RecordedShot] = []
    for rally in (rally for game in games for rally in game.rallies):
        for entry, following in zip(rally.entries, (*rally.entries[1:], None), strict=False):
            if not isinstance(entry, Shot):
                continue
            contact_frame = _observed(entry.contact_frame)
            if contact_frame is None or not segment.contains(contact_frame):
                continue
            # A volleyed Shot's landing is only where it would have bounced. Even an uncertain
            # Volley makes the landing too doubtful to fix a bounce.
            volleyed = (
                isinstance(following, Shot) and following.contact_kind.value is ContactKind.VOLLEY
            )
            recorded.append(
                RecordedShot(
                    contact_frame=contact_frame,
                    hitter_id=_observed(entry.hitter_id),
                    bounce_frame=_observed(entry.bounce_frame),
                    landing=None if volleyed else _observed(entry.landing),
                )
            )
    return tuple(sorted(recorded, key=lambda shot: shot.contact_frame))


def _can_cache(
    player_solve: Layer2SolveState,
    player_tracking: FramePlayerLookup | None,
    player_layer2_key: str | None,
) -> bool:
    """Whether a result that used `player_tracking` may be kept under its key. While a Player solve
    is running or failed, the tracking can be older than the key says."""
    return player_solve is Layer2SolveState.IDLE and (
        player_tracking is None or player_layer2_key is not None
    )


class _Lru[V]:
    """A bounded in-memory cache, safe to share between request threads."""

    def __init__(self, size: int) -> None:
        self._size = size
        self._lock = threading.Lock()
        self._items: OrderedDict[str, V] = OrderedDict()

    def get(self, key: str) -> V | None:
        with self._lock:
            hit = self._items.get(key)
            if hit is not None:
                self._items.move_to_end(key)
            return hit

    def put(self, key: str, value: V) -> None:
        with self._lock:
            self._items[key] = value
            self._items.move_to_end(key)
            while len(self._items) > self._size:
                self._items.popitem(last=False)


@dataclass(frozen=True)
class _SegmentEvents:
    """One Play Segment's events, in frame order, and whether its contacts and bounces are
    learned."""

    events: list[BallEventOut]
    learned: bool


class BallTrackingService:
    """Serves windowed Layer 2 ball tracks, detected ball events and the ball's Flights with bounded
    in-memory LRUs."""

    def __init__(
        self,
        ball_cache: Callable[[], BallTrackingCache],
        motion_cache: CameraMotionCache,
        repeated_frames: RepeatedFramesCache,
        *,
        event_scores: Callable[[], BallEventScoresCache] | None = None,
        max_cached_segments: int = 16,
    ) -> None:
        self._event_scores = event_scores
        self._ball_cache = ball_cache
        self._motion_cache = motion_cache
        self._repeated_frames = repeated_frames
        size = max(0, max_cached_segments)
        self._segments_lru: _Lru[SolvedBallSegment] = _Lru(size)
        self._events_lru: _Lru[SolvedBallEvents] = _Lru(size)
        self._flights_lru: _Lru[SolvedBallFlights] = _Lru(size)
        # Flights fitted while Players are being solved, with the older tracking they used.
        self._provisional_lru: _Lru[tuple[FramePlayerLookup | None, SolvedBallFlights]] = _Lru(size)
        self._flights_lock = threading.Lock()

    def has_tracked_segments(
        self, video_sha256: str | None, segments: Sequence[PlaySegment]
    ) -> bool:
        """Whether any Main View or Sideline View Play Segment has Layer 1 ball tracking cached."""
        return bool(self._ball_cache().tracked_segments(video_sha256, segments))

    def _solved_ball(
        self,
        cache: BallTrackingCache,
        video_sha256: str,
        segment: PlaySegment,
        calibrations: Sequence[Calibration],
        motion: CameraMotion | None,
        reg_map: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None,
        key: str,
    ) -> SolvedBallSegment | None:
        """The segment's Layer 2 ball track under `key`, or None when the ball isn't tracked."""
        solved = self._segments_lru.get(key)
        if solved is None:
            solved = cache.load_or_solve_segment(
                video_sha256, segment, calibrations, motion, reg_map
            )
            if solved is not None:
                self._segments_lru.put(key, solved)
        return solved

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
            solved = self._solved_ball(
                cache, video_sha256, seg, calibrations, motion, reg_map, l2_key
            )
            if solved is None:
                continue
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
        """Ball events across all tracked Play Segments.

        Contacts and bounces come from the learned event scores where they are cached, in either
        Camera View, and from the event rules on other Main View Play Segments.

        Caches the rules' results on disk and in the bounded in-memory LRU only when `player_solve`
        is `IDLE`; while a Player Layer 2 solve is running or failed, runs as a non-caching
        pass-through so stale player data is never cached under a current key.
        """
        cache = self._ball_cache()
        scores_cache = None if self._event_scores is None else self._event_scores()
        tracked = cache.tracked_segments(video_sha256, segments)
        if not tracked or video_sha256 is None:
            return no_ball_events(player_solve)
        scored = {
            seg: scores
            for seg in tracked
            if scores_cache is not None
            and (scores := scores_cache.get(video_sha256, seg)) is not None
        }

        reg_map, motion = self._motion_cache.load_cached_with_registrations(
            video_path, segments, calibrations
        )
        can_cache = _can_cache(player_solve, player_tracking, player_layer2_key)
        main = [seg for seg in tracked if seg.camera_view is CameraView.MAIN]
        repeats = self._repeated_frames.in_segments(video_path, video_sha256, main)

        def rule_events(seg: PlaySegment, l2_key: str) -> SolvedBallEvents | None:
            if not can_cache:
                solved_ball = self._solved_ball(
                    cache, video_sha256, seg, calibrations, motion, reg_map, l2_key
                )
                if solved_ball is None:
                    return None
                return detect_ball_events(solved_ball, player_tracking, repeats[seg])
            ev_key = cache.events_key(seg, l2_key, player_layer2_key, repeats[seg])
            found = self._events_lru.get(ev_key)
            if found is None:
                found = cache.load_or_detect_events(
                    video_sha256,
                    seg,
                    calibrations,
                    motion,
                    reg_map,
                    player_tracking=player_tracking,
                    player_layer2_key=player_layer2_key,
                    solved_ball=self._segments_lru.get(l2_key),
                    ball_layer2_key=l2_key,
                    repeated_frames=repeats[seg],
                )
                if found is not None:
                    self._events_lru.put(ev_key, found)
            return found

        def segment_events(seg: PlaySegment) -> _SegmentEvents | None:
            """The events of `seg`, or None where neither the networks nor the rules give any."""
            scores = scored.get(seg)
            is_main = seg.camera_view is CameraView.MAIN
            if scores is None and not is_main:
                return None
            l2_key = cache.layer2_key(video_sha256, seg, calibrations, motion, reg_map)
            rules = rule_events(seg, l2_key) if is_main else None
            from_rules = () if rules is None else rules.events
            solved = (
                None
                if scores is None
                else self._solved_ball(
                    cache, video_sha256, seg, calibrations, motion, reg_map, l2_key
                )
            )
            if scores is None or solved is None:
                if rules is None:
                    return None
                return _SegmentEvents([_event_out(event) for event in from_rules], learned=False)
            learned = [
                _learned_event_out(event)
                for event in learned_events(scores, solved, player_tracking)
            ]
            # The networks don't find net crossings, so those always come from the rules.
            crossings = [_event_out(e) for e in from_rules if isinstance(e, NetCrossingEvent)]
            return _SegmentEvents(
                sorted((*learned, *crossings), key=lambda event: event.frame), learned=True
            )

        found = [result for seg in tracked if (result := segment_events(seg)) is not None]
        learned_segments = sum(result.learned for result in found)
        return BallTrackingEventsOut(
            events=[event for result in found for event in result.events],
            player_solve=player_solve,
            model=cache.model if found else None,
            event_model=(
                scores_cache.model if scores_cache is not None and learned_segments else None
            ),
            learned_segments=learned_segments,
            rule_segments=len(found) - learned_segments,
        )

    def flights(
        self,
        video_path: Path | None,
        video_sha256: str | None,
        segment: PlaySegment,
        segments: Sequence[PlaySegment],
        calibrations: Sequence[Calibration],
        recorded: Sequence[RecordedShot],
        *,
        player_tracking: FramePlayerLookup | None = None,
        player_layer2_key: str | None = None,
        player_solve: Layer2SolveState = Layer2SolveState.IDLE,
    ) -> BallFlightsOut:
        """The ball's Flights on the Play Segment `segment`, one of `segments`.

        Where the event networks have scored the segment, the Flights weigh what they saw.

        Caches like `events`: on disk only when `player_solve` is `IDLE`. Until then the same
        Player tracking gives the same Flights, so a client that polls doesn't fit them again.
        """
        cache = self._ball_cache()
        ball = ball_key = None
        if video_sha256 is not None and cache.has(video_sha256, segment):
            reg_map, motion = self._motion_cache.load_cached_with_registrations(
                video_path, segments, calibrations
            )
            ball_key = cache.layer2_key(video_sha256, segment, calibrations, motion, reg_map)
            ball = self._solved_ball(
                cache, video_sha256, segment, calibrations, motion, reg_map, ball_key
            )
        if ball is None or ball_key is None:
            return BallFlightsOut(
                start_frame=segment.start_frame,
                end_frame=segment.end_frame,
                frames=[],
                events=[],
                player_solve=player_solve,
                model=None,
            )

        repeats = self._repeated_frames.in_segments(video_path, video_sha256, (segment,))[segment]
        scores_cache = None if self._event_scores is None else self._event_scores()
        scores = (
            None
            if scores_cache is None or video_sha256 is None
            else scores_cache.get(video_sha256, segment)
        )
        likely = None if scores is None else likely_events(scores)

        def solve() -> SolvedBallFlights:
            mapping = CourtMapping(
                (segment,), calibrations, camera_motion=motion, landmark_frame_to_ref=reg_map
            )
            return solve_ball_flights(
                ball, mapping, player_tracking, recorded, repeated_frames=repeats, likely=likely
            )

        # One solve at a time, so that a request for Flights already being solved waits for them.
        with self._flights_lock:
            key = cache.flights_key(
                segment,
                ball_key,
                player_layer2_key,
                recorded,
                repeated_frames=repeats,
                likely=likely,
            )
            if _can_cache(player_solve, player_tracking, player_layer2_key):
                flights = self._flights_lru.get(key)
                if flights is None:
                    flights = cache.get_flights(key, segment)
                    if flights is None:
                        flights = solve()
                        cache.put_flights(key, flights)
                    self._flights_lru.put(key, flights)
            else:
                provisional = self._provisional_lru.get(key)
                if provisional is None or provisional[0] is not player_tracking:
                    provisional = (player_tracking, solve())
                    self._provisional_lru.put(key, provisional)
                flights = provisional[1]

        return BallFlightsOut(
            start_frame=flights.start_frame,
            end_frame=flights.end_frame,
            frames=[
                BallFlightFrameOut(
                    frame=p.frame, x=p.x, y=p.y, height=p.height, error_ft=p.error_ft
                )
                for p in flights.points
            ],
            events=[_flight_event_out(event) for event in flights.events],
            player_solve=player_solve,
            model=cache.model,
        )
