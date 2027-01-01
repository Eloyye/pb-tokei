"""Where the ball is estimated to be while a hit hides it."""

from __future__ import annotations

from collections.abc import Collection, Mapping

import pytest

from pb_tokei.ball_hidden_path import MAX_HIDDEN_FRAMES, MIN_HIDDEN_FRAMES, hidden_path
from pb_tokei.ball_tracking import SolvedBallSegment, TrackedBallPoint

CONTACT = 120


def turning_ball(
    *,
    lost: Collection[int] = (),
    interpolated: Mapping[int, tuple[float, float]] | None = None,
    moved: Mapping[int, tuple[float, float]] | None = None,
    second_track_from: int | None = None,
) -> SolvedBallSegment:
    """A ball that comes down and right to (0.5, 0.7) at frame 120, then goes up and right."""
    line, moved = interpolated or {}, moved or {}

    def point(frame: int) -> TrackedBallPoint | None:
        if frame in lost and frame not in line:
            return None
        away = abs(frame - CONTACT)
        x, y = 0.5 + 0.01 * (frame - CONTACT), 0.7 - 0.02 * away
        x, y = line.get(frame, moved.get(frame, (x, y)))
        track = 2 if second_track_from is not None and frame >= second_track_from else 1
        return TrackedBallPoint(x, y, 0.9, frame in line, None, track)

    return SolvedBallSegment(100, 140, tuple(point(frame) for frame in range(100, 141)))


def test_the_path_runs_through_the_contact_and_joins_the_track_on_both_sides() -> None:
    path = hidden_path(turning_ball(lost=range(116, 123)), CONTACT)

    assert [point.frame for point in path] == list(range(116, 123))
    for point in path:
        assert point.x == pytest.approx(0.5 + 0.01 * (point.frame - CONTACT))
        assert point.y == pytest.approx(0.7 - 0.02 * abs(point.frame - CONTACT))


def test_it_replaces_the_tracks_own_straight_line() -> None:
    gap = range(117, 124)
    line = {frame: (0.5 + 0.01 * (frame - CONTACT), 0.62) for frame in gap}

    path = hidden_path(turning_ball(lost=gap, interpolated=line), CONTACT)

    assert {point.frame: point.y for point in path}[CONTACT] == pytest.approx(0.7)


def test_the_side_seen_nearer_the_contact_counts_for_more() -> None:
    # The path before the gap points 0.1 too low at the contact, from 12 frames away.
    low = {frame: (0.5 + 0.01 * (frame - CONTACT), 0.56) for frame in range(100, 109)}
    path = hidden_path(turning_ball(lost=range(109, 122), moved=low), CONTACT)
    contact = {point.frame: point for point in path}[CONTACT]
    assert contact.y == pytest.approx(0.7, abs=0.01)


def test_repeated_frames_are_not_taken_as_the_ball_standing_still() -> None:
    held = {113: (0.42, 0.54), 115: (0.44, 0.58)}
    solved = turning_ball(lost=range(116, 123), moved=held)
    path = hidden_path(solved, CONTACT, repeated_frames={113, 115})
    # Frame 115 repeats 114, which shows the ball, so there is nothing to estimate on it.
    assert path[0].frame == 116
    assert {point.frame: point.y for point in path}[CONTACT] == pytest.approx(0.7)


def test_a_contact_on_a_repeat_of_a_picture_with_the_ball_stays_there() -> None:
    solved = turning_ball(lost=range(121, 125), moved={CONTACT: (0.49, 0.68)})
    assert hidden_path(solved, CONTACT, repeated_frames={CONTACT}) == ()


def test_the_two_sides_can_be_different_tracks_but_a_side_is_carried_on_from_one() -> None:
    gap = range(117, 123)
    assert len(hidden_path(turning_ball(lost=gap, second_track_from=123), CONTACT)) == len(gap)
    # Only two detections of the track next to the gap.
    assert hidden_path(turning_ball(lost=gap, second_track_from=115), CONTACT) == ()


@pytest.mark.parametrize(
    ("lost", "estimated"),
    [
        (range(0), False),
        (range(CONTACT, CONTACT + MIN_HIDDEN_FRAMES - 1), False),
        (range(CONTACT, CONTACT + MIN_HIDDEN_FRAMES), True),
        (range(110, 110 + MAX_HIDDEN_FRAMES), True),
        (range(110, 111 + MAX_HIDDEN_FRAMES), False),
        (range(102, 122), False),
        (range(118, 141), False),
    ],
    ids=["seen", "short", "shortest", "longest", "long", "no track before", "no track after"],
)
def test_only_gaps_with_enough_track_either_side_are_estimated(
    lost: range, estimated: bool
) -> None:
    assert bool(hidden_path(turning_ball(lost=lost), CONTACT)) is estimated


def test_the_estimate_stays_in_the_picture() -> None:
    down = {frame: (0.5, 0.9 + 0.02 * (frame - 112)) for frame in range(100, 117)}
    path = hidden_path(turning_ball(lost=range(117, 130), moved=down), CONTACT + 2)
    assert path
    assert all(0 <= point.y <= 1 for point in path)
