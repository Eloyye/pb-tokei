"""Tests for placing a Calibration's Landmarks from the network's peaks and the painted lines."""

from __future__ import annotations

import math
import time
from collections.abc import Callable

import cv2
import numpy as np
import pytest
from court_render import (
    SYN_H,
    SYN_W,
    court_peaks,
    lens_distort_frame,
    lens_image,
    make_court_world_canvas,
    no_peaks,
    panning_camera,
    render_camera_frame,
)
from test_calibration import MAIN, Camera

from pb_tokei.calibration import fit_landmarks
from pb_tokei.landmark_detection import LandmarkDetection, detect_landmarks
from pb_tokei.rally_log import CameraView, ImagePoint, Landmark

# The panning Sideline View camera stands beside the left sideline; this one stands beside the
# right sideline, looking back across the court.
RIGHT_SIDELINE = Camera(position=(22.0, 4.0, 11.0), target=(-1.5, 0.0, 0.0), fov=64.0)


def _frame(camera: Camera, **distractors: bool) -> np.ndarray:
    canvas, court_to_canvas = make_court_world_canvas(**distractors)
    frame, _ = render_camera_frame(canvas, court_to_canvas, camera)
    return frame


def _detect(
    frame: np.ndarray,
    view: CameraView,
    peaks: np.ndarray,
    *,
    hints: dict[Landmark, ImagePoint] | None = None,
    prior: dict[Landmark, ImagePoint] | None = None,
) -> LandmarkDetection:
    detection = detect_landmarks(frame, peaks=peaks, view=view, hints=hints or {}, prior=prior)
    assert detection is not None, "no court found"
    groups = [set(detection.placed), set(detection.out_of_shot), set(detection.expected)]
    assert sorted(lm for group in groups for lm in group) == sorted(Landmark)
    return detection


def _errors_ft(camera: Camera, points: dict[Landmark, ImagePoint]) -> dict[Landmark, float]:
    """How far each point is from its own Landmark on the court, through the camera's mapping."""
    truth = fit_landmarks(camera.clicks())
    assert truth is not None
    errors = {}
    for landmark, point in points.items():
        court = truth.to_court(point)
        assert court is not None
        target = landmark.court_point
        errors[landmark] = math.hypot(court.x - target.x, court.y - target.y)
    return errors


def _well_inside(camera: Camera, landmark: Landmark, margin: float = 0.1) -> bool:
    p = landmark.court_point
    pixel = camera.pixel(p.x, p.y)
    if pixel is None:
        return False
    x, y = pixel[0] / 1920, pixel[1] / 1080
    return margin <= x <= 1 - margin and margin <= y <= 1 - margin


def _outside(camera: Camera, landmark: Landmark) -> bool:
    p = landmark.court_point
    return not camera.in_frame(p.x, p.y)


@pytest.mark.parametrize("lookalikes", [False, True])
def test_places_all_twelve_main_view_landmarks_on_their_crossings(lookalikes: bool) -> None:
    # The lookalikes are white lines where the net tape and the foot of the back wall run.
    detection = _detect(_frame(MAIN, lookalikes=lookalikes), CameraView.MAIN, court_peaks(MAIN))

    assert set(detection.placed) == set(Landmark)
    errors = _errors_ft(MAIN, dict(detection.placed))
    assert max(errors.values()) < 0.25, errors


@pytest.mark.parametrize("t", [-1.0, 0.0, 1.0])
def test_sideline_view_places_landmarks_in_shot_and_marks_the_rest_out_of_shot(t: float) -> None:
    camera = panning_camera(t)
    detection = _detect(_frame(camera), CameraView.SIDELINE, court_peaks(camera))

    assert {lm for lm in Landmark if _outside(camera, lm)} <= detection.out_of_shot
    assert {lm for lm in Landmark if _well_inside(camera, lm)} <= set(detection.placed)
    errors = _errors_ft(camera, dict(detection.placed))
    assert max(errors.values()) < 0.25, errors


def test_a_landmark_a_player_stands_on_is_left_where_the_court_fit_expects_it() -> None:
    camera = panning_camera(0.5)
    frame = _frame(camera)
    covered = camera.image(0.0, -7.0)  # near kitchen centre
    centre = (round(covered.x * SYN_W), round(covered.y * SYN_H))
    cv2.circle(frame, centre, 45, (60, 40, 30), -1)

    detection = _detect(frame, CameraView.SIDELINE, court_peaks(camera))

    assert Landmark.NEAR_KITCHEN_CENTRE in detection.expected
    assert _errors_ft(camera, dict(detection.expected))[Landmark.NEAR_KITCHEN_CENTRE] < 0.5
    assert Landmark.NEAR_KITCHEN_RIGHT in detection.placed


def test_places_landmarks_through_a_distorting_lens() -> None:
    k1 = 0.08
    camera = panning_camera(0.5)
    detection = _detect(
        lens_distort_frame(_frame(camera), k1), CameraView.SIDELINE, court_peaks(camera, k1=k1)
    )

    assert len(detection.placed) >= 6
    for landmark, point in detection.placed.items():
        seen = lens_image(camera, landmark.court_point.x, landmark.court_point.y, k1)
        off_px = math.hypot((point.x - seen.x) * SYN_W, (point.y - seen.y) * SYN_H)
        assert off_px < 1.0, (landmark, off_px)


@pytest.mark.parametrize("t", [0.0, 1.0])
def test_far_kitchen_landmarks_stay_on_the_line_beside_a_kitchen_logo(t: float) -> None:
    # The logo's straight white edge runs 1 ft short of the far kitchen line, parallel to it.
    camera = panning_camera(t)
    detection = _detect(_frame(camera, kitchen_logo=True), CameraView.SIDELINE, court_peaks(camera))

    far_kitchen = {
        lm: p for lm, p in detection.placed.items() if lm.value.startswith("far_kitchen")
    }
    assert len(far_kitchen) >= 2
    errors = _errors_ft(camera, far_kitchen)
    assert max(errors.values()) < 0.25, errors


def _noise() -> np.ndarray:
    return np.random.default_rng(1).integers(0, 255, (SYN_H, SYN_W, 3), dtype=np.uint8)


def _crowd() -> np.ndarray:
    rng = np.random.default_rng(2)
    frame = np.full((SYN_H, SYN_W, 3), (45, 55, 65), dtype=np.uint8)
    for _ in range(300):
        centre = (int(rng.integers(0, SYN_W)), int(rng.integers(0, SYN_H)))
        colour = tuple(int(c) for c in rng.integers(60, 255, size=3))
        cv2.circle(frame, centre, int(rng.integers(2, 30)), colour, -1)
    return frame


def _replay_with_scorebug() -> np.ndarray:
    """A close-up with no court, under the broadcast's white-bordered scorebug."""
    frame = _crowd()
    cv2.rectangle(frame, (8, 8), (150, 72), (20, 20, 20), -1)
    cv2.rectangle(frame, (8, 8), (150, 72), (235, 235, 235), 2)
    cv2.putText(frame, "PBTV 1-0", (18, 46), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (250, 250, 250), 2)
    return frame


@pytest.mark.parametrize("make_frame", [_noise, _crowd, _replay_with_scorebug])
def test_finds_no_court_where_there_is_none(make_frame: Callable[[], np.ndarray]) -> None:
    found = detect_landmarks(
        make_frame(), peaks=no_peaks(), view=CameraView.MAIN, hints={}, prior=None
    )
    assert found is None


def test_a_court_whose_lines_are_not_there_is_only_expected() -> None:
    # The network is sure of a court, but no painted line backs it.
    detection = _detect(_crowd(), CameraView.MAIN, court_peaks(MAIN))

    assert not detection.placed
    assert set(detection.expected) == set(Landmark)
    assert max(_errors_ft(MAIN, dict(detection.expected)).values()) < 1.0


def test_an_unsure_network_and_no_lines_make_no_court() -> None:
    peaks = court_peaks(MAIN, score=0.25)
    assert (
        detect_landmarks(_crowd(), peaks=peaks, view=CameraView.MAIN, hints={}, prior=None) is None
    )


def test_a_court_named_from_the_other_end_is_turned_round() -> None:
    # The court looks the same turned 180 degrees, so the network may name it from either end.
    detection = _detect(_frame(MAIN), CameraView.MAIN, court_peaks(MAIN)[::-1])

    assert max(_errors_ft(MAIN, dict(detection.placed)).values()) < 0.25


def test_sideline_view_assumes_the_camera_beside_the_left_sideline() -> None:
    detection = _detect(_frame(RIGHT_SIDELINE), CameraView.SIDELINE, court_peaks(RIGHT_SIDELINE))

    # Every placed point is on a court crossing, but named as if seen from the other side.
    errors = _errors_ft(RIGHT_SIDELINE, dict(detection.placed))
    assert min(errors.values()) > 10.0


def test_one_click_on_the_frame_turns_the_sideline_view_round() -> None:
    clicked = Landmark.FAR_KITCHEN_CENTRE
    hint = RIGHT_SIDELINE.clicks([clicked])[clicked]

    detection = _detect(
        _frame(RIGHT_SIDELINE),
        CameraView.SIDELINE,
        court_peaks(RIGHT_SIDELINE),
        hints={clicked: hint},
    )

    errors = _errors_ft(RIGHT_SIDELINE, dict(detection.placed))
    assert len(errors) >= 4
    assert max(errors.values()) < 0.25, errors


def test_an_earlier_sideline_calibration_turns_the_court_round() -> None:
    prior = RIGHT_SIDELINE.clicks()

    detection = _detect(
        _frame(RIGHT_SIDELINE), CameraView.SIDELINE, court_peaks(RIGHT_SIDELINE), prior=prior
    )

    errors = _errors_ft(RIGHT_SIDELINE, dict(detection.placed))
    assert max(errors.values()) < 0.25, errors


def test_four_clicks_find_a_court_the_network_misses() -> None:
    hints = MAIN.clicks(
        [
            Landmark.NEAR_BASELINE_LEFT,
            Landmark.NEAR_BASELINE_RIGHT,
            Landmark.FAR_BASELINE_LEFT,
            Landmark.FAR_BASELINE_RIGHT,
        ],
        noise_px=4.0,
    )

    detection = _detect(_frame(MAIN), CameraView.MAIN, no_peaks(), hints=hints)

    assert set(detection.placed) == set(Landmark)
    errors = _errors_ft(MAIN, dict(detection.placed))
    assert max(errors.values()) < 0.25, errors


def test_detects_a_1080p_frame_within_its_time_budget() -> None:
    canvas, court_to_canvas = make_court_world_canvas()
    frame, _ = render_camera_frame(canvas, court_to_canvas, panning_camera(0.0), size=(1920, 1080))

    peaks = court_peaks(panning_camera(0.0))
    # The best of three, so a busy CI runner's hiccup doesn't count against it.
    timings = []
    for _ in range(3):
        start = time.perf_counter()
        detection = detect_landmarks(
            frame, peaks=peaks, view=CameraView.SIDELINE, hints={}, prior=None
        )
        timings.append(time.perf_counter() - start)
        assert detection is not None

    assert min(timings) < 1.5, timings
