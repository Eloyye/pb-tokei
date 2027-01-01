import pytest

from pb_tokei.ball_candidate_path import choose_path, surest_along
from pb_tokei.ball_tracking import SOLVER_PARAMS, _choose_best_path, solve_layer1
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import BallPoint, DeviceKind, SegmentBall

PARAMS = SOLVER_PARAMS[CameraView.MAIN]
MAX_GAP_FRAMES = PARAMS.max_gap_frames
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
        max_step_per_frame=PARAMS.max_step_per_frame,
        max_gap_jump=PARAMS.max_gap_jump,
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


@pytest.mark.parametrize(("down", "reachable"), [(0.07, True), (0.09, False)])
def test_the_path_takes_no_step_the_solver_could_not_join(down: float, reachable: bool) -> None:
    # The solver allows 0.08 a frame in plain image coordinates, up and down as well as sideways.
    above = [BallPoint(0.3, 0.4, 0.7)] * 10
    below = [BallPoint(0.3, 0.4 + down, 0.7)] * 10

    path = choose([[p] for p in above + below])

    assert (path[9] is not None and path[10] is not None) == reachable


type Track = list[tuple[int, BallPoint]]


def best_path(
    accepted: list[Track],
    candidates: list[Peaks],
    static_spots: list[tuple[float, float]] | None = None,
) -> list[Track]:
    return _choose_best_path(accepted, candidates, 0, THRESHOLD, PARAMS, static_spots or [])


@pytest.mark.parametrize("past_limit", [0, 1])
def test_a_gap_is_filled_only_up_to_the_bridge_limit(past_limit: int) -> None:
    gap = PARAMS.hysteresis_max_bridge_steps + past_limit
    second = 10 + gap
    points = [BallPoint(0.2 + 0.005 * f, 0.5, 0.7) for f in range(second + 10)]
    tracks = [
        [(f, points[f]) for f in range(10)],
        [(f, points[f]) for f in range(second, len(points))],
    ]

    solved = best_path(tracks, [[p] for p in points])

    assert solved == ([list(enumerate(points))] if past_limit == 0 else tracks)


def test_a_detection_off_the_path_goes_only_when_the_path_passes_it_by() -> None:
    points = [ball(f) for f in range(20)]
    for f in (10, 19):
        points[f] = BallPoint(ball(f).x, 0.57, 0.2)
    assert [
        p for p in choose([[p] for p in points], list(points)) if p in (points[10], points[19])
    ] == []

    solved = best_path([list(enumerate(points))], [[p] for p in points])

    # Between two points of the path it was a paddle. At the end, nothing says so.
    assert solved == [[(f, p) for f, p in enumerate(points) if f != 10]]


@pytest.mark.parametrize("confidence", [0.2, 0.04])
def test_static_and_very_faint_peaks_are_never_chosen(confidence: float) -> None:
    points = [ball(f) for f in range(20)]
    weak = BallPoint(ball(10).x, 0.5, confidence)
    candidates = [[weak] if f == 10 else [p] for f, p in enumerate(points)]
    track = [(f, p) for f, p in enumerate(points) if f != 10]

    def chosen(static_spots: list[tuple[float, float]]) -> bool:
        return (10, weak) in best_path([track], candidates, static_spots)[0]

    assert chosen([]) == (confidence == 0.2)
    assert not chosen([(weak.x, weak.y)])


def test_a_track_splits_at_a_gap_too_long_to_join() -> None:
    gap = MAX_GAP_FRAMES + 1
    first = [(f, ball(f)) for f in range(10)]
    second = [(f, ball(f)) for f in range(10 + gap, 20 + gap)]
    candidates: list[Peaks] = [[] for _ in range(20 + gap)]
    for f, p in first + second:
        candidates[f] = [p]

    assert best_path([first + second], candidates) == [first, second]
