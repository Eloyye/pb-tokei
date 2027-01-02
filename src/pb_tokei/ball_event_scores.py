"""The learned contact and bounce scores of Play Segments, cached beside the Rally Log, and the
events they give (ADR 0035)."""

from __future__ import annotations

import math
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from pb_tokei.ball_colour import METHOD_VERSION as COLOUR_VERSION
from pb_tokei.ball_event_crops import crop_centres
from pb_tokei.ball_event_model import MARKS, build_event_track, pick_events
from pb_tokei.ball_events import FramePlayerLookup, player_in_reach_at
from pb_tokei.ball_flight import BallFlightEventKind, LikelyEvent
from pb_tokei.ball_hidden_path import HiddenBallPoint, hidden_path
from pb_tokei.ball_labels import BallMark
from pb_tokei.ball_tracking import (
    BALL_TRACKABLE_VIEWS,
    LAYER2_METHOD_VERSION,
    BallTrackingCache,
    SolvedBallSegment,
    solve_layer1,
)
from pb_tokei.player_tracking import PlayerTrackingCache
from pb_tokei.rally_log import CourtPoint, PlayerId, PlaySegment
from pb_tokei.repeated_frames import METHOD_VERSION as REPEATED_FRAMES_VERSION
from pb_tokei.repeated_frames import RepeatedFramesCache
from pb_tokei.state import atomic_write_bytes
from pb_tokei.vision_tasks import ball_events
from pb_tokei.vision_tasks.ball import BALL
from pb_tokei.vision_tasks.ball_events import (
    EVENT_MODELS,
    EVENTS,
    METHOD_VERSION,
    SegmentEventScores,
    event_model_for,
)
from pb_tokei.vision_tasks.request import InvalidPayloadError, TaskKind, VisionTaskRequest

MIN_LIKELY_SCORE = 0.15
"""Lowest score at which a peak is still evidence of an event. Below it, 1 in 20 are real."""

_ODDS_FROM_SCORE = {BallMark.CONTACT: (1.9, -0.9), BallMark.BOUNCE: (2.0, -0.4)}
"""The log odds that a peak is a real event, as a line (slope, offset) in those of its score. Fitted
to `ball-events/pickleball-v1`'s held-out scores of 264 Label Clips, each scored by networks that
never saw its tournament. `pickleball-v2`'s held-out scores give nearly the same lines."""


class NotReadyForEventsError(RuntimeError):
    """A Play Segment without the ball and Player tracking its events are found from."""


class BallEventScoresCache:
    """`ball_events` payloads per Play Segment, for one ball model's tracks."""

    def __init__(
        self,
        balls: BallTrackingCache,
        players: PlayerTrackingCache,
        repeated_frames: RepeatedFramesCache,
        *,
        model: str | None = None,
    ) -> None:
        """`model` is the event model, unless given the one that suits the ball model."""
        self._balls = balls
        self._players = players
        self._repeated_frames = repeated_frames
        self._model = model or event_model_for(balls.model)

    @property
    def task_kind(self) -> TaskKind:
        return TaskKind.BALL_EVENTS

    @property
    def cache_dir(self) -> Path:
        return self._balls.cache_dir

    @property
    def stride(self) -> int:
        return 1

    @property
    def model(self) -> str:
        return self._model

    @property
    def models(self) -> Mapping[str, str]:
        return {EVENTS: self._model, BALL: self._balls.model}

    @property
    def worker_models(self) -> Mapping[str, str]:
        return ball_events.served_models()

    @property
    def method_version(self) -> int:
        return METHOD_VERSION

    @property
    def _reads_coloured_tracks(self) -> bool:
        return ball_events.EVENT_MODELS[self._model].reads_coloured_tracks

    def request(self, video_sha256: str, segment: PlaySegment) -> VisionTaskRequest:
        """The `ball_events` Vision Task for `segment`. Its inputs name the tracks and the methods
        that turn them into what the networks read, so nothing has to be solved to find a cached
        result."""
        return ball_events.ball_events_request(
            video_sha256,
            segment.start_frame,
            segment.end_frame,
            model=self._model,
            ball_model=self._balls.model,
            inputs={
                "ball": self._balls.layer1_key(video_sha256, segment),
                "players": self._players.layer1_key(video_sha256, segment),
                "ball_solver": str(LAYER2_METHOD_VERSION),
                "repeated_frames": str(REPEATED_FRAMES_VERSION),
                "camera_view": segment.camera_view.value,
            }
            | ({"ball_colour": str(COLOUR_VERSION)} if self._reads_coloured_tracks else {}),
        )

    def _path(self, video_sha256: str, segment: PlaySegment) -> Path:
        key = ball_events.cache_key(self.request(video_sha256, segment))
        return self.cache_dir / f"ball_event_scores_{key}.npz"

    def ready(self, video_sha256: str | None, segment: PlaySegment) -> bool:
        """Whether `segment` has the ball and Player tracking its events are found from."""
        return (
            video_sha256 is not None
            and segment.camera_view in BALL_TRACKABLE_VIEWS
            and self._balls.has(video_sha256, segment)
            and self._players.has(video_sha256, segment)
        )

    def has(self, video_sha256: str, segment: PlaySegment) -> bool:
        return self._path(video_sha256, segment).is_file()

    def get(self, video_sha256: str, segment: PlaySegment) -> SegmentEventScores | None:
        """The cached scores for `segment`, or None if missing or invalid."""
        try:
            return ball_events.decode_payload(
                self.request(video_sha256, segment),
                self._path(video_sha256, segment).read_bytes(),
            )
        except OSError, InvalidPayloadError:
            return None

    def put(self, video_sha256: str, segment: PlaySegment, payload: bytes) -> None:
        atomic_write_bytes(self._path(video_sha256, segment), payload, prefix=".ball-event-scores-")

    def inputs(self, video_path: Path, video_sha256: str, segment: PlaySegment) -> bytes:
        """What the networks read besides the footage. Reads the video for repeated frames, and for
        the ball's colour if the networks learned from it, unless they are cached."""
        layer1 = self._balls.get(video_sha256, segment)
        people = self._players.get_layer1(video_sha256, segment)
        if layer1 is None or people is None:
            raise NotReadyForEventsError(
                "Track the ball and the Players on this Play Segment before finding its events"
            )
        repeats = self._repeated_frames.in_segments(video_path, video_sha256, [segment])
        colours = (
            self._balls.colours(video_path, video_sha256, segment)
            if self._reads_coloured_tracks
            else None
        )
        solved = solve_layer1(layer1, camera_view=segment.camera_view, colours=colours)
        return ball_events.encode_inputs(build_event_track(solved, people, repeats[segment]))


@dataclass(frozen=True)
class LearnedEvent:
    """A contact or bounce the networks found, at the ball's place on that frame."""

    mark: BallMark
    frame: int
    score: float
    x: float
    y: float
    court_point: CourtPoint | None
    """Where a bounce landed. In a short gap in the track it comes from the interpolated ball. None
    for a contact, without a Calibration, or where the track has no ball at all."""
    hitter_id: PlayerId | None = None
    hitter_confidence: float = 0.0
    hidden_path: tuple[HiddenBallPoint, ...] = ()
    """Where the ball probably went while a contact hid it. Empty where the track shows it."""


def learned_events(
    scores: SegmentEventScores,
    solved: SolvedBallSegment,
    player_tracking: FramePlayerLookup | None = None,
    repeated_frames: Collection[int] = (),
) -> tuple[LearnedEvent, ...]:
    """The contacts and bounces in `scores`, in frame order. Where the ball is lost, which is
    common at a hit near the camera, a contact is placed where the paths either side meet. Without
    enough track for that, and at a bounce, the event goes between the positions either side."""
    centres = crop_centres(build_event_track(solved, None, ()))
    if centres is None:
        return ()
    found: list[LearnedEvent] = []
    for channel, (mark, threshold) in enumerate(
        zip(MARKS, EVENT_MODELS[scores.model].thresholds, strict=True)
    ):
        column = scores.scores[:, channel]
        for frame in pick_events(column, scores.start_frame, threshold):
            row = frame - scores.start_frame
            x, y = (float(v) for v in np.clip(centres[row], 0, 1))
            hidden = hidden_path(solved, frame, repeated_frames) if mark is BallMark.CONTACT else ()
            at_contact = next((point for point in hidden if point.frame == frame), None)
            if at_contact is not None:
                x, y = at_contact.x, at_contact.y
            hitter_id, hitter_confidence = (
                player_in_reach_at(frame, x, y, player_tracking)
                if mark is BallMark.CONTACT
                else (None, 0.0)
            )
            tracked = solved.point_at(frame)
            court_point = (
                None if tracked is None or mark is not BallMark.BOUNCE else tracked.court_point
            )
            found.append(
                LearnedEvent(
                    mark,
                    frame,
                    float(column[row]),
                    x,
                    y,
                    court_point,
                    hitter_id,
                    hitter_confidence,
                    hidden,
                )
            )
    return tuple(sorted(found, key=lambda event: (event.frame, MARKS.index(event.mark))))


def likely_events(scores: SegmentEventScores) -> tuple[LikelyEvent, ...]:
    """Every contact and bounce the networks may have seen, for the Flights to weigh. Unlike
    `learned_events` it keeps the doubtful ones, since the ball's path can confirm them."""
    found: list[LikelyEvent] = []
    for channel, mark in enumerate(MARKS):
        column = scores.scores[:, channel]
        slope, offset = _ODDS_FROM_SCORE[mark]
        for frame in pick_events(column, scores.start_frame, MIN_LIKELY_SCORE):
            score = min(float(column[frame - scores.start_frame]), 0.999)
            odds = slope * math.log(score / (1 - score)) + offset
            probability = round(1 / (1 + math.exp(-odds)), 4)
            found.append(LikelyEvent(BallFlightEventKind(mark.value), frame, probability))
    return tuple(sorted(found, key=lambda event: (event.frame, event.kind)))


def ready_segments(
    scores: BallEventScoresCache, video_sha256: str | None, segments: Sequence[PlaySegment]
) -> set[PlaySegment]:
    return {segment for segment in segments if scores.ready(video_sha256, segment)}
