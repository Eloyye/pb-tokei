from __future__ import annotations

from collections.abc import Sequence

from pb_tokei.ball_labels import (
    BallLabel,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    Proposal,
)
from pb_tokei.ball_suspects import SuspectReason, failing_bulk_labels, tracker_suspects
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import BallPoint, SegmentBall

R = SuspectReason
MODEL = "ball-model"


def _flight(frame: int) -> BallPoint:
    """A ball crossing the picture at 0.02 of its width per frame."""
    return BallPoint(0.1 + 0.02 * frame, 0.3, 0.9)


def _segment(points: Sequence[BallPoint | None]) -> SegmentBall:
    return SegmentBall(0, len(points) - 1, MODEL, tuple(points), DeviceKind.CPU)


def _suspects(points: Sequence[BallPoint | None]) -> tuple[frozenset[SuspectReason], ...]:
    return tracker_suspects(_segment(points), CameraView.SIDELINE)


def test_a_ball_in_flight_is_suspect_only_where_its_track_starts_and_ends() -> None:
    suspects = _suspects([_flight(f) for f in range(30)])

    assert [f for f, reasons in enumerate(suspects) if reasons] == [0, 1, 28, 29]
    assert suspects[0] == {R.TRACK_SWITCH}


def test_a_decoy_run_in_the_middle_of_a_flight_is_suspect_on_every_frame() -> None:
    net_base = BallPoint(0.5, 0.85, 0.8)
    points = [net_base if 12 <= f <= 17 else _flight(f) for f in range(30)]

    suspects = _suspects(points)

    for frame in range(12, 18):
        assert {R.SHORT_TRACK, R.STATIONARY} <= suspects[frame], frame
    assert not any(suspects[3:10])


def test_a_long_decoy_track_that_jitters_around_one_spot_is_stationary_throughout() -> None:
    # The net base on PPA Worlds 2026 Sideline frames 4838-4858: 0.05 of jitter, 21 frames.
    jitter = [0.0, 0.04, 0.01, 0.05, 0.02, 0.0, 0.03]
    points = [
        BallPoint(0.48 + jitter[f % len(jitter)], 0.84, 0.8) if 10 <= f <= 30 else _flight(f)
        for f in range(45)
    ]

    suspects = _suspects(points)

    for frame in range(10, 31):
        assert R.STATIONARY in suspects[frame], frame
    assert not any(suspects[3:8])


def test_a_lone_jump_to_a_corner_is_dropped_by_the_tracker() -> None:
    points: list[BallPoint | None] = [_flight(f) for f in range(30)]
    points[15] = BallPoint(0.98, 0.98, 0.95)

    suspects = _suspects(points)

    assert R.DROPPED_BY_TRACKER in suspects[15]
    assert not any(suspects[3:14])


def test_a_still_proposal_too_short_for_layer_2_to_drop_is_stationary() -> None:
    still = BallPoint(0.5, 0.85, 0.8)
    suspects = _suspects([still] * 12)

    assert all(R.STATIONARY in reasons for reasons in suspects)


def test_frames_layer_2_bridges_without_a_detection_are_filled_in() -> None:
    points: list[BallPoint | None] = [_flight(f) for f in range(30)]
    points[14] = points[15] = None

    suspects = _suspects(points)

    assert suspects[14] == suspects[15] == {R.FILLED_IN}
    assert not any(suspects[3:14]) and not any(suspects[16:28])


def _label(frame: int, source: LabelSource, model: str = MODEL) -> BallLabel:
    point = ImagePoint(0.5, 0.5)
    return BallLabel(frame, LabelState.VISIBLE, point, source, Proposal(point, 0.9), model)


def test_only_bulk_labels_made_against_the_same_model_on_suspect_frames_fail() -> None:
    clip = LabelledClip(
        LabelClip(10, 14, CameraView.SIDELINE),
        (
            _label(10, LabelSource.BULK_ACCEPTED),
            _label(11, LabelSource.BULK_ACCEPTED),
            _label(12, LabelSource.CONFIRMED),
            _label(13, LabelSource.BULK_ACCEPTED, model="older-model"),
            _label(14, LabelSource.BULK_ACCEPTED),
        ),
    )
    doubted = frozenset({R.SHORT_TRACK})
    suspects = (frozenset(),) * 2 + (frozenset(), doubted, doubted, doubted, doubted)

    assert failing_bulk_labels(clip, 8, suspects, MODEL) == {11: doubted, 14: doubted}
