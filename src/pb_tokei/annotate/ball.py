"""Ball Layer 2 tracks, event queries, and HTTP response models for `pb-tokei annotate`."""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal, cast
from uuid import UUID

from pydantic import BaseModel, Field

from pb_tokei.annotate.flow import KeyedGraph, key_of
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


class HiddenBallPointOut(BaseModel):
    """An estimated ball position on a frame where a hit hides the ball."""

    frame: int
    x: float
    y: float


class ContactBallEventOut(BaseModel):
    """A detected paddle or body contact event on a frame."""

    kind: Literal[BallEventKind.CONTACT] = BallEventKind.CONTACT
    frame: int
    confidence: float
    x: float
    y: float
    hitter_id: UUID | None
    hitter_confidence: float
    hidden_path: list[HiddenBallPointOut] = Field(
        description=(
            "The estimated ball on each frame around a learned contact that hides it, in frame "
            "order. Empty where the ball track shows the contact."
        )
    )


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
    ball_solve: Layer2SolveState = Field(
        description=(
            "`solving` while the ball's colour is still being read from the footage of some Play "
            "Segments. Their events may move once it is known."
        )
    )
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
        ball_solve=Layer2SolveState.IDLE,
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
                hidden_path=[],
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
            hidden_path=[
                HiddenBallPointOut(frame=p.frame, x=p.x, y=p.y) for p in event.hidden_path
            ],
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


@dataclass(frozen=True)
class _BallInputs:
    """What one video's Layer 2 ball tracks are solved from."""

    cache: BallTrackingCache
    video_path: Path | None
    video_sha256: str
    calibrations: Sequence[Calibration]
    motion: CameraMotion | None
    registrations: Mapping[tuple[CameraView, int], Mapping[int, Matrix]] | None

    def key(self, segment: PlaySegment) -> str:
        return self.cache.layer2_key(
            self.video_sha256,
            segment,
            self.calibrations,
            self.motion,
            self.registrations,
            video_path=self.video_path,
        )

    def solve(self, segment: PlaySegment) -> SolvedBallSegment | None:
        return self.cache.load_or_solve_segment(
            self.video_sha256,
            segment,
            self.calibrations,
            self.motion,
            self.registrations,
            video_path=self.video_path,
        )


class _SegmentGraphs:
    """What is worked out about one Play Segment's ball, and what each result came from.

    The Flights have their own graph, so that nothing else waits while they are fitted.
    """

    def __init__(self) -> None:
        self.track = KeyedGraph({"path": ("ball",), "events": ("ball", "players", "repeats")})
        self.flight = KeyedGraph({"flights": ("ball", "players", "repeats", "shots", "likely")})
        self._lock = threading.Lock()
        self._unsaved: FramePlayerLookup | None = None
        self._unsaved_count = 0

    def unsaved_players_key(self, player_tracking: FramePlayerLookup | None) -> str:
        """A key for tracking that has no key of its own. The same object gets the same key until
        another is given."""
        if player_tracking is None:
            return "unsaved"
        with self._lock:
            if player_tracking is not self._unsaved:
                self._unsaved = player_tracking
                self._unsaved_count += 1
            return f"unsaved {self._unsaved_count}"


@dataclass(frozen=True)
class _SegmentEvents:
    """One Play Segment's events, in frame order, and whether its contacts and bounces are
    learned."""

    events: list[BallEventOut]
    learned: bool


COLOUR_WAIT_SECONDS = 2.0
"""How long the first request for a Match's events waits for the ball's colours. Short Matches are
done by then, and long ones take a minute or two."""


class _ColourReader:
    """Reads the ball's colours in the background, so that a long Match's events needn't wait."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._reads: dict[tuple[str, str], threading.Thread] = {}
        self._unreadable: set[tuple[str, str, PlaySegment]] = set()
        self._closing = threading.Event()

    def close(self) -> None:
        self._closing.set()

    def unread(
        self,
        cache: BallTrackingCache,
        video_path: Path | None,
        video_sha256: str,
        segments: Sequence[PlaySegment],
    ) -> frozenset[PlaySegment]:
        """The `segments` whose colours are still being read. Starts reading them if need be."""

        def left() -> frozenset[PlaySegment]:
            return frozenset(
                seg
                for seg in segments
                if (cache.model, video_sha256, seg) not in self._unreadable
                and not cache.has_colours(video_sha256, seg)
            )

        if video_path is None or not video_path.is_file() or not (waiting := left()):
            return frozenset()
        todo = [seg for seg in segments if seg in waiting]
        with self._lock:
            running = self._reads.get((cache.model, video_sha256))
            if self._closing.is_set() or (running is not None and running.is_alive()):
                return waiting
            thread = threading.Thread(
                target=self._read,
                args=(cache, video_path, video_sha256, todo),
                name="ball-colours",
                daemon=True,
            )
            self._reads[cache.model, video_sha256] = thread
            thread.start()
        thread.join(COLOUR_WAIT_SECONDS)
        return left()

    def _read(
        self,
        cache: BallTrackingCache,
        video_path: Path,
        video_sha256: str,
        segments: Sequence[PlaySegment],
    ) -> None:
        for segment in segments:
            if self._closing.is_set():
                return
            colours = None
            try:
                colours = cache.colours(video_path, video_sha256, segment)
            finally:
                if colours is None:
                    # Not tried again, or the page would keep asking for it.
                    self._unreadable.add((cache.model, video_sha256, segment))


class BallTrackingService:
    """Serves windowed Layer 2 ball tracks, detected ball events and the ball's Flights, holding
    the results of the Play Segments used last."""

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
        self._colours = _ColourReader()
        self._max_graphs = max(0, max_cached_segments)
        self._graphs_lock = threading.Lock()
        self._graphs: OrderedDict[tuple[str, PlaySegment], _SegmentGraphs] = OrderedDict()

    def close(self) -> None:
        self._colours.close()

    def _segment_graphs(self, video_sha256: str, segment: PlaySegment) -> _SegmentGraphs:
        key = (video_sha256, segment)
        with self._graphs_lock:
            graphs = self._graphs.setdefault(key, _SegmentGraphs())
            self._graphs.move_to_end(key)
            while len(self._graphs) > self._max_graphs:
                self._graphs.popitem(last=False)
            return graphs

    def has_tracked_segments(
        self, video_sha256: str | None, segments: Sequence[PlaySegment]
    ) -> bool:
        """Whether any Main View or Sideline View Play Segment has Layer 1 ball tracking cached."""
        return bool(self._ball_cache().tracked_segments(video_sha256, segments))

    def _solved_ball(
        self, inputs: _BallInputs, segment: PlaySegment, key: str
    ) -> SolvedBallSegment | None:
        """The segment's Layer 2 ball track under `key`, or None when the ball isn't tracked."""
        graphs = self._segment_graphs(inputs.video_sha256, segment)
        return graphs.track.evaluate("path", {"ball": key}, lambda: inputs.solve(segment))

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
        inputs = _BallInputs(cache, video_path, video_sha256, calibrations, motion, reg_map)

        frames_out: list[BallTrackingFrameOut] = []
        loaded_any = False
        for seg in tracked:
            solved = self._solved_ball(inputs, seg, inputs.key(seg))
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
        Camera View, and from the event rules on other Main View Play Segments. Play Segments whose
        ball colours are still being read in the background use the track solved without them.

        Saves the rules' results on disk only when `player_solve` is `IDLE`. While a Player Layer 2
        solve is running or failed, they are held in memory for that Player tracking alone, so stale
        player data is never saved under a current key.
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
        used = [seg for seg in tracked if seg in scored or seg in main]
        # The rules leave repeated frames out, and so do the paths behind learned contacts.
        repeats = self._repeated_frames.in_segments(video_path, video_sha256, used)
        unread = self._colours.unread(cache, video_path, video_sha256, used)
        # Without the video, so that only colours already read are used.
        inputs = _BallInputs(cache, None, video_sha256, calibrations, motion, reg_map)

        def rule_events(seg: PlaySegment, l2_key: str) -> SolvedBallEvents | None:
            graphs = self._segment_graphs(video_sha256, seg)
            keys = {"ball": l2_key, "repeats": key_of(sorted(repeats[seg]))}
            if can_cache:
                # Looked up out here, since the graph is locked while it computes the events.
                held_ball = graphs.track.held("path", {"ball": l2_key})
                return graphs.track.evaluate(
                    "events",
                    keys | {"players": player_layer2_key or "none"},
                    lambda: cache.load_or_detect_events(
                        video_sha256,
                        seg,
                        calibrations,
                        motion,
                        reg_map,
                        player_tracking=player_tracking,
                        player_layer2_key=player_layer2_key,
                        solved_ball=cast("SolvedBallSegment | None", held_ball),
                        ball_layer2_key=l2_key,
                        repeated_frames=repeats[seg],
                    ),
                )
            solved_ball = self._solved_ball(inputs, seg, l2_key)
            if solved_ball is None:
                return None
            return graphs.track.evaluate(
                "events",
                keys | {"players": graphs.unsaved_players_key(player_tracking)},
                lambda: detect_ball_events(solved_ball, player_tracking, repeats[seg]),
            )

        def segment_events(seg: PlaySegment) -> _SegmentEvents | None:
            """The events of `seg`, or None where neither the networks nor the rules give any."""
            scores = scored.get(seg)
            is_main = seg.camera_view is CameraView.MAIN
            if scores is None and not is_main:
                return None
            l2_key = inputs.key(seg)
            rules = rule_events(seg, l2_key) if is_main else None
            from_rules = () if rules is None else rules.events
            solved = None if scores is None else self._solved_ball(inputs, seg, l2_key)
            if scores is None or solved is None:
                if rules is None:
                    return None
                return _SegmentEvents([_event_out(event) for event in from_rules], learned=False)
            learned = [
                _learned_event_out(event)
                for event in learned_events(scores, solved, player_tracking, repeats[seg])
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
            ball_solve=Layer2SolveState.SOLVING if unread else Layer2SolveState.IDLE,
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

        Saves like `events`: on disk only when `player_solve` is `IDLE`. Until then the same Player
        tracking gives the same Flights, so a client that polls doesn't fit them again.
        """
        cache = self._ball_cache()
        no_flights = BallFlightsOut(
            start_frame=segment.start_frame,
            end_frame=segment.end_frame,
            frames=[],
            events=[],
            player_solve=player_solve,
            model=None,
        )
        if video_sha256 is None or not cache.has(video_sha256, segment):
            return no_flights
        reg_map, motion = self._motion_cache.load_cached_with_registrations(
            video_path, segments, calibrations
        )
        inputs = _BallInputs(cache, video_path, video_sha256, calibrations, motion, reg_map)
        ball_key = inputs.key(segment)
        ball = self._solved_ball(inputs, segment, ball_key)
        if ball is None:
            return no_flights

        repeats = self._repeated_frames.in_segments(video_path, video_sha256, (segment,))[segment]
        scores_cache = None if self._event_scores is None else self._event_scores()
        scores = None if scores_cache is None else scores_cache.get(video_sha256, segment)
        likely = None if scores is None else likely_events(scores)

        def solve() -> SolvedBallFlights:
            mapping = CourtMapping(
                (segment,), calibrations, camera_motion=motion, landmark_frame_to_ref=reg_map
            )
            return solve_ball_flights(
                ball, mapping, player_tracking, recorded, repeated_frames=repeats, likely=likely
            )

        def load_or_solve() -> SolvedBallFlights:
            saved_as = cache.flights_key(
                segment,
                ball_key,
                player_layer2_key,
                recorded,
                repeated_frames=repeats,
                likely=likely,
            )
            found = cache.get_flights(saved_as, segment)
            if found is None:
                found = solve()
                cache.put_flights(saved_as, found)
            return found

        graphs = self._segment_graphs(video_sha256, segment)
        can_cache = _can_cache(player_solve, player_tracking, player_layer2_key)
        flights = graphs.flight.evaluate(
            "flights",
            {
                "ball": ball_key,
                "players": (player_layer2_key or "none")
                if can_cache
                else graphs.unsaved_players_key(player_tracking),
                "repeats": key_of(sorted(repeats)),
                "shots": key_of(*recorded),
                "likely": key_of(likely),
            },
            load_or_solve if can_cache else solve,
        )
        assert flights is not None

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
