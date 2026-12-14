import pytest

from pb_tokei.ball_tracking import solve_segment_ball
from pb_tokei.player_vision import DeviceKind
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import BallPoint, SegmentBall


@pytest.mark.parametrize("view", [CameraView.MAIN, CameraView.SIDELINE])
@pytest.mark.parametrize("gap", [0, 1])
def test_layer2_skips_a_confident_spike_when_the_ball_returns_to_its_path(
    view: CameraView, gap: int
) -> None:
    points: list[BallPoint | None] = [BallPoint(0.2 + i * 0.02, 0.5, 0.9) for i in range(7)]
    points[3] = BallPoint(0.26, 0.56, 0.99)
    if gap:
        points[4] = None
    solved = solve_segment_ball(
        SegmentBall(10, 16, "fake-ball", tuple(points), DeviceKind.CPU), camera_view=view
    )
    for i, point in enumerate(solved.points):
        assert point is not None and point.track_id == 1
        assert point.interpolated is (3 <= i <= 3 + gap)
        assert (point.x, point.y) == pytest.approx((0.2 + i * 0.02, 0.5))


@pytest.mark.parametrize("view", [CameraView.MAIN, CameraView.SIDELINE])
def test_layer2_keeps_the_same_displacement_when_a_hit_changes_direction(view: CameraView) -> None:
    points = tuple(
        BallPoint(0.2 + i * 0.02, y, 0.99)
        for i, y in enumerate((0.50, 0.50, 0.50, 0.56, 0.62, 0.68))
    )
    solved = solve_segment_ball(
        SegmentBall(10, 15, "fake-ball", points, DeviceKind.CPU), camera_view=view
    )
    assert all(p is not None and p.track_id == 1 and not p.interpolated for p in solved.points)


def test_layer2_weak_motion_evidence_does_not_override_a_detection() -> None:
    points = (
        BallPoint(0.20, 0.50, 0.60),
        BallPoint(0.22, 0.50, 0.60),
        BallPoint(0.24, 0.56, 0.99),
        BallPoint(0.26, 0.50, 0.90),
    )
    solved = solve_segment_ball(SegmentBall(0, 3, "fake-ball", points, DeviceKind.CPU))
    point = solved.point_at(2)
    assert point is not None and not point.interpolated
    assert point.y == pytest.approx(0.56)


def test_an_uncertain_return_cannot_overrule_a_detection() -> None:
    points = (
        BallPoint(0.10, 0.4, 0.9),
        BallPoint(0.12, 0.4, 0.9),
        BallPoint(0.14, 0.46, 0.99),
        BallPoint(0.16, 0.4, 0.55),
        BallPoint(0.18, 0.4, 0.95),
        BallPoint(0.20, 0.4, 0.95),
    )
    solved = solve_segment_ball(SegmentBall(40, 45, "fake-ball", points, DeviceKind.CPU))
    at_turn = solved.point_at(42)
    assert at_turn is not None and not at_turn.interpolated
    recovered = solved.point_at(44)
    assert recovered is not None and recovered.track_id == at_turn.track_id


@pytest.mark.parametrize(
    "tail",
    [
        [],
        [None] * 5 + [BallPoint(0.28, 0.4, 0.95)],
        [BallPoint(0.16, 0.46, 0.95), BallPoint(0.18, 0.4, 0.95)],
    ],
)
def test_terminal_late_or_repeated_deviation_is_not_an_isolated_spike(tail):
    points = (
        BallPoint(0.1, 0.4, 0.95),
        BallPoint(0.12, 0.4, 0.95),
        BallPoint(0.14, 0.46, 0.99),
        *tail,
    )
    solved = solve_segment_ball(
        SegmentBall(0, len(points) - 1, "fake-ball", points, DeviceKind.CPU)
    )
    point = solved.point_at(2)
    assert point is not None and not point.interpolated and point.y == 0.46
