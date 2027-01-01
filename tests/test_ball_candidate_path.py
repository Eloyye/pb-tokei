import pytest

from pb_tokei.ball_candidate_path import choose_path, surest_along
from pb_tokei.ball_tracking import solve_layer1
from pb_tokei.vision_tasks.ball import BallPoint, DeviceKind, SegmentBall

MAX_GAP_FRAMES = 5
THRESHOLD = 0.25

type Peaks = list[BallPoint]


def ball(frame: int, confidence: float = 0.7) -> BallPoint:
    """A ball going right at 0.01 image widths a frame."""
    return BallPoint(0.3 + 0.01 * frame, 0.5, confidence)


def surest_first(*peaks: BallPoint) -> Peaks:
    return sorted(peaks, key=lambda p: p.confidence, reverse=True)


def choose(candidates: list[Peaks], current: list[BallPoint | None] | None = None) -> list:
    path = choose_path(
        candidates,
        current or [None] * len(candidates),
        max_gap_frames=MAX_GAP_FRAMES,
        min_confidence=0.05,
    )
    return surest_along(candidates, path, max_gap_frames=MAX_GAP_FRAMES, min_confidence=THRESHOLD)


def solve(candidates: list[Peaks]) -> list[tuple[float, float] | None]:
    segment = SegmentBall.from_candidates(
        100, 99 + len(candidates), "fake-ball", candidates, THRESHOLD, DeviceKind.CPU
    )
    return [None if p is None else (p.x, p.y) for p in solve_layer1(segment).points]


def test_a_surer_paddle_beside_the_ball_does_not_take_the_path() -> None:
    paddle = {f: BallPoint(ball(f).x, 0.42, 0.55) for f in range(10, 15)}
    candidates = [
        surest_first(ball(f, 0.35), paddle[f]) if f in paddle else [ball(f)] for f in range(25)
    ]
    assert candidates[12][0] == paddle[12]

    assert choose(candidates) == [ball(f, 0.35 if f in paddle else 0.7) for f in range(25)]
    assert solve(candidates) == [(ball(f).x, ball(f).y) for f in range(25)]


def test_a_sharp_turn_at_a_hit_is_followed() -> None:
    there = [ball(f) for f in range(12)]
    back = [BallPoint(there[-1].x - 0.02 * f, 0.5 - 0.01 * f, 0.7) for f in range(1, 13)]

    assert choose([[p] for p in there + back]) == there + back


@pytest.mark.parametrize("on_ball", [True, False])
def test_a_near_tie_keeps_the_current_choice(on_ball: bool) -> None:
    other = [BallPoint(0.3 + 0.01 * f, 0.8, 0.5) for f in range(12)]
    mine = [ball(f, 0.5) for f in range(12)]

    kept = mine if on_ball else other
    assert choose([[a, b] for a, b in zip(mine, other, strict=True)], list(kept)) == kept


def test_a_sure_detection_is_kept_when_the_track_ends_before_its_motion_shows() -> None:
    # Hong Kong: the ball jumps in the last two pictures, leaving faint echoes behind.
    start = [BallPoint(0.47, 0.486, 0.8) for _ in range(10)]
    jumped = [BallPoint(0.479, 0.516, 0.84), BallPoint(0.48, 0.517, 0.89)]
    echoes = [BallPoint(0.471, 0.481, 0.29), BallPoint(0.472, 0.478, 0.08)]
    candidates = [[p] for p in start] + [list(both) for both in zip(jumped, echoes, strict=True)]

    current: list[BallPoint | None] = [*start, *jumped]
    assert choose(candidates, current) == current


def test_repeated_pictures_keep_the_sure_ball_over_its_faint_echoes() -> None:
    # Each picture shows twice, and the detector leaves a faint echo where the ball is going.
    sure = [ball(2 * (f // 2)) for f in range(24)]
    candidates = [surest_first(sure[f], ball(f + 1, 0.15)) for f in range(24)]

    assert choose(candidates) == sure


def test_the_path_starts_again_after_a_long_gap() -> None:
    later = [BallPoint(0.8, 0.2 + 0.01 * f, 0.6) for f in range(10)]
    candidates = [[ball(f)] for f in range(10)] + [[]] * 20 + [[p] for p in later]

    assert choose(candidates) == [ball(f) for f in range(10)] + [None] * 20 + later


@pytest.mark.parametrize("candidates", [[], [[]] * 4])
def test_no_peaks_give_no_path(candidates: list[Peaks]) -> None:
    assert choose(candidates) == [None] * len(candidates)


def test_a_jump_further_than_the_ball_can_go_splits_the_track() -> None:
    far = [BallPoint(0.9, 0.1 + 0.005 * f, 0.7) for f in range(10)]
    segment = SegmentBall.from_candidates(
        0,
        19,
        "fake-ball",
        [[ball(f)] for f in range(10)] + [[p] for p in far],
        THRESHOLD,
        DeviceKind.CPU,
    )
    points = solve_layer1(segment).points

    assert all(p is not None for p in points)
    assert len({p.track_id for p in points[:10] if p}) == 1
    assert len({p.track_id for p in points if p}) == 2
