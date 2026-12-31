import math
from dataclasses import replace

import pytest

from pb_tokei.ball_tracking import SOLVER_PARAMS, BallSolverParams, solve_segment_ball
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


def _segment_from_candidates(
    candidates: list[list[BallPoint]], threshold: float, start: int = 0
) -> SegmentBall:
    primary = tuple(
        peaks[0] if peaks and peaks[0].confidence > threshold else None for peaks in candidates
    )
    return SegmentBall(start, start + len(candidates) - 1, "fake-ball", primary, DeviceKind.CPU)


def test_topk_strong_linking_picks_on_path_secondary_peak_behind_decoy() -> None:
    threshold = 0.20
    candidates: list[list[BallPoint]] = []
    for i in range(10):
        ball = BallPoint(0.20 + i * 0.02, 0.50, 0.70 if i not in (3, 4, 5) else 0.28)
        if i in (3, 4, 5):
            decoy = BallPoint(0.80, 0.20, 0.90)
            candidates.append([decoy, ball])
        else:
            candidates.append([ball])
    seg = _segment_from_candidates(candidates, threshold)

    single = solve_segment_ball(seg)
    assert all((pt := single.point_at(i)) is None or pt.interpolated for i in (3, 4, 5))

    topk_only = solve_segment_ball(
        seg,
        params=replace(SOLVER_PARAMS[CameraView.MAIN], hysteresis_min_confidence=math.inf),
        candidates=candidates,
        high_threshold=threshold,
    )
    for i in range(10):
        pt = topk_only.point_at(i)
        assert pt is not None and pt.track_id == 1 and not pt.interpolated
        assert (pt.x, pt.y) == pytest.approx((0.20 + i * 0.02, 0.50))


def test_hysteresis_bridges_long_sub_threshold_dropout_into_one_track() -> None:
    threshold = 0.20
    candidates = [
        [BallPoint(0.15 + i * 0.02, 0.50, 0.11 if 4 <= i <= 11 else 0.75)] for i in range(16)
    ]
    seg = _segment_from_candidates(candidates, threshold)

    single = solve_segment_ball(seg)
    p3 = single.point_at(3)
    p12 = single.point_at(12)
    assert p3 is not None and p12 is not None
    assert p3.track_id != p12.track_id
    assert all(single.point_at(i) is None for i in range(4, 12))

    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold)
    for i in range(16):
        pt = solved.point_at(i)
        assert pt is not None and pt.track_id == 1 and not pt.interpolated
        assert (pt.x, pt.y) == pytest.approx((0.15 + i * 0.02, 0.50))


def test_hysteresis_meets_at_sharp_bounce_apex_across_long_dropout() -> None:
    threshold = 0.20
    # Down-right into bounce apex at frame 7, then sharp V-bounce up-right.
    coords = [(0.15 + i * 0.02, 0.30 + i * 0.025) for i in range(8)] + [
        (0.15 + i * 0.02, 0.475 - (i - 7) * 0.025) for i in range(8, 15)
    ]
    candidates = [
        [BallPoint(x, y, 0.12 if 4 <= i <= 10 else 0.80)] for i, (x, y) in enumerate(coords)
    ]
    seg = _segment_from_candidates(candidates, threshold)

    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold)
    for i, (x, y) in enumerate(coords):
        pt = solved.point_at(i)
        assert pt is not None and pt.track_id == 1 and not pt.interpolated
        assert (pt.x, pt.y) == pytest.approx((x, y))


def test_hysteresis_fills_interior_gap_corner_without_linear_corner_cutting() -> None:
    threshold = 0.20
    # 3-frame interior gap (<= MAX_GAP_FRAMES) containing a sharp bounce at frame 4.
    coords = [(0.20 + i * 0.02, 0.30 + i * 0.03) for i in range(5)] + [
        (0.20 + i * 0.02, 0.42 - (i - 4) * 0.03) for i in range(5, 9)
    ]
    candidates = [
        [BallPoint(x, y, 0.12 if 3 <= i <= 5 else 0.80)] for i, (x, y) in enumerate(coords)
    ]
    seg = _segment_from_candidates(candidates, threshold)

    single_apex = solve_segment_ball(seg).point_at(4)
    assert single_apex is not None and single_apex.interpolated
    assert abs(single_apex.y - 0.42) > 0.04  # linear interpolation cuts the bounce corner

    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold)
    apex = solved.point_at(4)
    assert apex is not None and apex.track_id == 1 and not apex.interpolated
    assert (apex.x, apex.y) == pytest.approx((0.28, 0.42))


def test_hysteresis_rescues_two_short_strong_fragments_when_bridged() -> None:
    threshold = 0.20
    # Two 2-frame strong fragments (frames 0..1 and 9..10) separated by 7 weak frames.
    candidates = [
        [BallPoint(0.20 + i * 0.02, 0.50, 0.55 if i in (0, 1, 9, 10) else 0.11)] for i in range(11)
    ]
    seg = _segment_from_candidates(candidates, threshold)

    assert all(p is None for p in solve_segment_ball(seg).points)

    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold)
    for i in range(11):
        pt = solved.point_at(i)
        assert pt is not None and pt.track_id == 1 and not pt.interpolated


def test_a_track_of_only_unsure_detections_is_dropped() -> None:
    # A cap for frames 0..5 while the ball is hidden, then the ball itself from frame 20.
    cap = [[BallPoint(0.50 + i * 0.01, 0.30, 0.41)] for i in range(6)]
    ball = [[BallPoint(0.20 + i * 0.02, 0.60, 0.80 if i == 3 else 0.30)] for i in range(8)]
    candidates = [*cap, *([[]] * 14), *ball]
    seg = _segment_from_candidates(candidates, 0.20)

    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=0.20)
    assert all(solved.point_at(i) is None for i in range(20))
    # One sure detection keeps the unsure ones that join it.
    assert all(solved.point_at(i) is not None for i in range(20, 28))


@pytest.mark.parametrize(("best", "kept"), [(0.5, True), (0.49, False)])
def test_a_track_needs_one_detection_at_the_minimum_confidence(best: float, kept: bool) -> None:
    candidates = [[BallPoint(0.20 + i * 0.02, 0.60, best if i == 3 else 0.30)] for i in range(8)]
    seg = _segment_from_candidates(candidates, 0.20)
    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=0.20)
    assert [p is not None for p in solved.points] == [kept] * 8


@pytest.mark.parametrize(("sure", "kept"), [(0.80, True), (0.40, False)])
def test_an_unsure_track_is_kept_only_when_bridged_to_a_sure_one(sure: float, kept: bool) -> None:
    # Frames 0..3 and 12..15 are separate tracks until weak peaks bridge them.
    candidates = [
        [BallPoint(0.15 + i * 0.02, 0.50, 0.30 if i < 4 else 0.11 if i < 12 else sure)]
        for i in range(16)
    ]
    seg = _segment_from_candidates(candidates, 0.20)
    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=0.20)
    assert [p is not None for p in solved.points] == [kept] * 16


def test_hysteresis_never_bootstraps_sub_threshold_peaks_without_three_strong_anchors() -> None:
    threshold = 0.20
    # Only 2 strong points + 10 aligned weak points: must NOT survive (absent-frame safety).
    candidates = [[BallPoint(0.20 + i * 0.02, 0.50, 0.50 if i < 2 else 0.14)] for i in range(12)]
    seg = _segment_from_candidates(candidates, threshold)

    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold)
    assert all(p is None for p in solved.points)


def test_hysteresis_trims_dangling_gap_tip_caps_tail_and_ignores_weak_static_spots() -> None:
    threshold = 0.20
    tail_params = replace(SOLVER_PARAMS[CameraView.MAIN], hysteresis_max_tail_steps=2)

    # 1) Dangling dt=2 weak peak after exit must be trimmed while the strong track survives.
    cands_gap: list[list[BallPoint]] = [[BallPoint(0.20 + i * 0.02, 0.50, 0.80)] for i in range(5)]
    cands_gap.append([])  # frame 5 blank (exit)
    cands_gap.append([BallPoint(0.32, 0.50, 0.09)])  # stray dt=2 noise peak
    seg_gap = _segment_from_candidates(cands_gap, threshold)
    solved_gap = solve_segment_ball(
        seg_gap, params=tail_params, candidates=cands_gap, high_threshold=threshold
    )
    assert all(solved_gap.point_at(i) is not None for i in range(5))
    assert solved_gap.point_at(5) is None
    assert solved_gap.point_at(6) is None

    # 2) Unanchored weak tail is disabled by default (0) and capped when enabled (2).
    cands_tail = [[BallPoint(0.10 + i * 0.02, 0.50, 0.80 if i < 4 else 0.12)] for i in range(16)]
    seg_tail = _segment_from_candidates(cands_tail, threshold)
    no_tail = solve_segment_ball(seg_tail, candidates=cands_tail, high_threshold=threshold)
    assert all(no_tail.point_at(i) is not None for i in range(4))
    assert no_tail.point_at(4) is None

    solved_tail = solve_segment_ball(
        seg_tail, params=tail_params, candidates=cands_tail, high_threshold=threshold
    )
    assert all(solved_tail.point_at(i) is not None for i in range(6))
    assert solved_tail.point_at(6) is None

    # 3) Weak recurring static spot (0.30, 0.50) across 20 frames must not capture a weak tail
    #    while the real strong track 0..3 survives cleanly.
    static_pt = BallPoint(0.30, 0.50, 0.08)
    cands_static: list[list[BallPoint]] = [[static_pt] for _ in range(20)]
    for i in range(4):
        cands_static[i] = [BallPoint(0.22 + i * 0.02, 0.50, 0.80), static_pt]
    seg_static = _segment_from_candidates(cands_static, threshold)
    solved_static = solve_segment_ball(
        seg_static, params=tail_params, candidates=cands_static, high_threshold=threshold
    )
    assert all(solved_static.point_at(i) is not None for i in range(4))
    assert solved_static.point_at(4) is None
    assert all(
        pt is None or (pt.x, pt.y) != pytest.approx((0.30, 0.50)) for pt in solved_static.points
    )


def test_same_frame_doublet_peaks_do_not_form_false_static_spot() -> None:
    threshold = 0.20
    # Slow ball moving +0.002/frame across 20 frames with a same-frame doublet (+0.004 in x) on
    # every frame, dipping below threshold on frames 7..12. Same-frame doublets must NOT create
    # false multi-frame static spots that suppress sub-threshold bridging.
    candidates: list[list[BallPoint]] = []
    for i in range(20):
        x = 0.40 + i * 0.002
        conf = 0.12 if 7 <= i <= 12 else 0.80
        candidates.append([BallPoint(x, 0.50, conf), BallPoint(x + 0.004, 0.50, conf * 0.8)])
    seg = _segment_from_candidates(candidates, threshold)
    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold)
    for i in range(20):
        pt = solved.point_at(i)
        assert pt is not None and pt.track_id == 1 and not pt.interpolated
        assert pt.x == pytest.approx(0.40 + i * 0.002)


def test_secondary_background_track_never_wipes_out_split_primary_ball() -> None:
    threshold = 0.20
    # Real foreground ball (peak #1, conf=0.85) is occluded for 7 frames (6..12), splitting it
    # into two 6-frame halves (0..5 and 13..18). Meanwhile a moving background object sits as
    # peak #2 (conf=0.30) on all 19 frames — it must NEVER spawn a longer rival track that
    # deletes the real primary ball in overlap resolution.
    candidates: list[list[BallPoint]] = []
    for i in range(19):
        bg = BallPoint(0.75 + i * 0.005, 0.25, 0.30)
        if 6 <= i <= 12:
            candidates.append([BallPoint(0.90, 0.90, 0.10), bg])
        else:
            ball = BallPoint(0.15 + i * 0.02, 0.50, 0.85)
            candidates.append([ball, bg])
    seg = _segment_from_candidates(candidates, threshold)

    for params in (
        replace(SOLVER_PARAMS[CameraView.SIDELINE], hysteresis_min_confidence=math.inf),
        SOLVER_PARAMS[CameraView.SIDELINE],
    ):
        solved = solve_segment_ball(
            seg,
            camera_view=CameraView.SIDELINE,
            params=params,
            candidates=candidates,
            high_threshold=threshold,
        )
        for i in (*range(6), *range(13, 19)):
            pt = solved.point_at(i)
            assert pt is not None
            assert (pt.x, pt.y) == pytest.approx((0.15 + i * 0.02, 0.50))


def test_secondary_ghost_peak_does_not_hijack_primary_ball_at_sharp_turn() -> None:
    threshold = 0.20
    # Primary ball turns sharply down at frame 3 (hit/bounce), while a weaker peak #2 ghost
    # continues straight ahead. Primary-first linking must follow peak #1 around the turn.
    ball_coords = [
        (0.20, 0.50),
        (0.22, 0.50),
        (0.24, 0.50),
        (0.26, 0.55),
        (0.28, 0.60),
        (0.30, 0.65),
    ]
    candidates: list[list[BallPoint]] = [[BallPoint(x, y, 0.85)] for x, y in ball_coords]
    candidates[3].append(BallPoint(0.26, 0.50, 0.30))
    seg = _segment_from_candidates(candidates, threshold)

    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold)
    for i, (x, y) in enumerate(ball_coords):
        pt = solved.point_at(i)
        assert pt is not None and not pt.interpolated
        assert (pt.x, pt.y) == pytest.approx((x, y))


def test_hysteresis_replaces_misplaced_strong_spike_with_on_path_weak_ball() -> None:
    threshold = 0.20
    # Note confidences are 0.55 (< path_min_confidence 0.80), matching TrackNetV3 WBCE outputs.
    candidates: list[list[BallPoint]] = [[BallPoint(0.20 + i * 0.02, 0.50, 0.55)] for i in range(7)]
    candidates[3] = [
        BallPoint(0.26, 0.555, 0.45),  # misplaced strong peak within max_jump
        BallPoint(0.26, 0.50, 0.13),  # true ball below threshold right on path
    ]
    seg = _segment_from_candidates(candidates, threshold)

    single = solve_segment_ball(seg).point_at(3)
    assert single is not None and single.y == pytest.approx(0.555)

    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold).point_at(3)
    assert solved is not None and not solved.interpolated and solved.y == pytest.approx(0.50)


def test_hysteresis_does_not_flag_repeated_moving_crossings_as_static_spot() -> None:
    threshold = 0.20
    # 12 back-and-forth passes across (0.50, 0.50), 10 frames per pass (120 frames total).
    # Each pass crosses x=0.50 on exactly 1 frame (with weak confidence 0.12 on pass 11);
    # because the ball is moving, (0.50, 0.50) must NOT be treated as a static decoy.
    candidates: list[list[BallPoint]] = []
    for p in range(12):
        for k in range(10):
            x = 0.42 + k * 0.02 if p % 2 == 0 else 0.58 - k * 0.02
            conf = 0.12 if (p == 11 and k == 4) else 0.80
            candidates.append([BallPoint(x, 0.50, conf)])
    seg = _segment_from_candidates(candidates, threshold)
    solved = solve_segment_ball(seg, candidates=candidates, high_threshold=threshold)
    crossing = solved.point_at(11 * 10 + 4)
    assert crossing is not None and not crossing.interpolated
    assert (crossing.x, crossing.y) == pytest.approx((0.50, 0.50))


def test_viterbi_bridges_multi_frame_blind_holes_inside_long_gap() -> None:
    threshold = 0.20
    # Strong 0..3, blind 4..5, weak 6..10, blind 11..12, strong 13..16 (11-frame total gap).
    candidates: list[list[BallPoint]] = []
    for i in range(17):
        x = 0.15 + i * 0.02
        if i in (4, 5, 11, 12):
            candidates.append([])
        elif 6 <= i <= 10:
            candidates.append([BallPoint(x, 0.50, 0.11)])
        else:
            candidates.append([BallPoint(x, 0.50, 0.80)])
    seg = _segment_from_candidates(candidates, threshold)

    solved = solve_segment_ball(
        seg,
        params=replace(SOLVER_PARAMS[CameraView.MAIN], hysteresis_max_tail_steps=0),
        candidates=candidates,
        high_threshold=threshold,
    )
    for i in range(17):
        pt = solved.point_at(i)
        assert pt is not None and pt.track_id == 1
        assert pt.interpolated is (i in (4, 5, 11, 12))
        assert (pt.x, pt.y) == pytest.approx((0.15 + i * 0.02, 0.50))


def test_smooth_interior_gap_is_not_overwritten_by_off_line_weak_blob() -> None:
    threshold = 0.20
    # Smooth trajectory with 2-frame gap (frames 3..4) where a weak noise blob sits ~9 px off-line
    # (dy = 0.014, well outside 4 px hit radius). Linear interpolation must be preserved.
    candidates: list[list[BallPoint]] = [[BallPoint(0.20 + i * 0.02, 0.50, 0.80)] for i in range(8)]
    candidates[3] = [BallPoint(0.26, 0.514, 0.07)]
    candidates[4] = [BallPoint(0.28, 0.514, 0.07)]
    seg = _segment_from_candidates(candidates, threshold)

    solved = solve_segment_ball(
        seg,
        params=replace(SOLVER_PARAMS[CameraView.MAIN], hysteresis_max_tail_steps=0),
        candidates=candidates,
        high_threshold=threshold,
    )
    for f in (3, 4):
        pt = solved.point_at(f)
        assert pt is not None and pt.interpolated
        assert pt.y == pytest.approx(0.50)


def test_solve_segment_ball_validates_candidates_arguments() -> None:
    seg = SegmentBall(0, 2, "fake-ball", (None, None, None), DeviceKind.CPU)
    with pytest.raises(ValueError, match="high_threshold"):
        solve_segment_ball(seg, candidates=[[], [], []])
    with pytest.raises(ValueError, match="does not match segment length"):
        solve_segment_ball(seg, candidates=[[], []], high_threshold=0.2)


def _around_a_weak_stretch(
    weak: dict[int, tuple[float, float]],
) -> list[list[BallPoint]]:
    """A confident ball on frames 0-7, only the `weak` detections on 8-21, and a confident ball
    again from frame 22, moving 0.005 a frame."""
    frames: list[list[BallPoint]] = [[BallPoint(0.2 + i * 0.005, 0.4, 0.9)] for i in range(8)]
    frames += [[BallPoint(*weak[f], 0.1)] if f in weak else [] for f in range(8, 22)]
    return frames + [[BallPoint(0.36 + i * 0.005, 0.4, 0.9)] for i in range(8)]


def _solve_candidates(frames: list[list[BallPoint]], params: BallSolverParams | None = None):
    return solve_segment_ball(
        _segment_from_candidates(frames, 0.25),
        params=params,
        candidates=frames,
        high_threshold=0.25,
    )


def test_a_weak_stretch_that_carries_on_from_the_ball_is_kept_up_to_a_blind_gap() -> None:
    weak = {f: (0.2 + f * 0.005, 0.4) for f in range(8, 14)}
    frames = _around_a_weak_stretch(weak)

    solved = _solve_candidates(frames)

    for frame, (x, y) in weak.items():
        point = solved.point_at(frame)
        assert point is not None and not point.interpolated
        assert (point.x, point.y) == pytest.approx((x, y))
    before, joined, after = solved.point_at(7), solved.point_at(13), solved.point_at(22)
    assert before is not None and joined is not None and after is not None
    assert joined.track_id == before.track_id != after.track_id
    assert all(solved.point_at(f) is None for f in range(14, 22))


def test_a_weak_stretch_that_leads_into_the_ball_joins_the_track_after_it() -> None:
    weak = {f: (0.25 + f * 0.005, 0.4) for f in range(16, 22)}

    solved = _solve_candidates(_around_a_weak_stretch(weak))

    ids = [None if (p := solved.point_at(f)) is None else p.track_id for f in range(30)]
    before, after = ids[0], ids[29]
    assert before != after
    assert ids == [before] * 8 + [None] * 8 + [after] * 14


def test_a_weak_stretch_that_reaches_both_tracks_makes_them_one() -> None:
    step = (0.36 - 0.235) / 15
    frames = _around_a_weak_stretch({f: (0.235 + (f - 7) * step, 0.4) for f in range(8, 22)})

    # Without the Viterbi bridge, which would join a path this smooth first.
    no_bridge = replace(SOLVER_PARAMS[CameraView.MAIN], hysteresis_max_bridge_steps=0)
    solved = _solve_candidates(frames, no_bridge)

    points = [solved.point_at(f) for f in range(30)]
    assert len({p.track_id for p in points if p is not None}) == 1
    for point, (seen,) in zip(points, frames, strict=True):
        assert point is not None and not point.interpolated
        assert (point.x, point.y) == pytest.approx((seen.x, seen.y))


def test_two_weak_stretches_in_one_gap_each_join_their_own_side() -> None:
    leaving = {f: (0.2 + f * 0.005, 0.4) for f in range(8, 12)}
    arriving = {f: (0.25 + f * 0.005, 0.4) for f in range(18, 22)}

    solved = _solve_candidates(_around_a_weak_stretch(leaving | arriving))

    ids = [None if (p := solved.point_at(f)) is None else p.track_id for f in range(30)]
    before, after = ids[0], ids[29]
    assert before != after
    assert ids == [before] * 12 + [None] * 6 + [after] * 12


def test_a_weak_stretch_the_ball_would_have_to_jump_to_is_left_out() -> None:
    shoe = {f: (0.24 + (f - 8) * 0.004, 0.7) for f in range(8, 22)}

    solved = _solve_candidates(_around_a_weak_stretch(shoe))

    assert all(solved.point_at(f) is None for f in range(8, 22))


def test_a_weak_stretch_is_cut_where_it_jumps_from_the_ball_to_a_shoe() -> None:
    ball = {f: (0.2 + f * 0.005, 0.4) for f in range(8, 13)}
    shoe = {f: (0.27 + (f - 13) * 0.004, 0.47) for f in range(13, 22)}

    solved = _solve_candidates(_around_a_weak_stretch(ball | shoe))

    assert all(solved.point_at(f) is not None for f in ball)
    assert all(solved.point_at(f) is None for f in shoe)


def test_a_weak_stretch_with_no_ball_after_it_is_left_out() -> None:
    weak = {f: (0.2 + f * 0.005, 0.4) for f in range(8, 14)}

    solved = _solve_candidates(_around_a_weak_stretch(weak)[:22])

    assert all(solved.point_at(f) is None for f in range(8, 22))


def test_a_weak_stretch_that_starts_and_ends_far_from_the_ball_in_time_is_left_out() -> None:
    frames = _around_a_weak_stretch({f: (0.2 + f * 0.005, 0.4) for f in range(14, 17)})
    frames[17:17] = [[], []]

    solved = _solve_candidates(frames)

    assert all(solved.point_at(f) is None for f in range(8, 24))
