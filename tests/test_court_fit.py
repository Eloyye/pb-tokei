"""Tests for fitting the court to the Landmark network's peaks and to the painted tape."""

from __future__ import annotations

import cv2
import numpy as np
import pytest
from court_render import (
    court_peaks,
    lens_distort_frame,
    make_court_world_canvas,
    no_peaks,
    panning_camera,
    render_camera_frame,
)
from test_calibration import MAIN, Camera

from pb_tokei.calibration import Lens
from pb_tokei.court_fit import COURT, BroadcastLens, Polished, fit_peaks, polish, project

ASPECT = 16 / 9


def _truth(camera: Camera) -> np.ndarray:
    points = [camera.pixel(x, y) for x, y in COURT]
    return np.array([(np.nan, np.nan) if p is None else p for p in points]) / [1920, 1080]


def _off_px(court_to_image: np.ndarray, lens: Lens, camera: Camera) -> np.ndarray:
    """How far each Landmark in shot is from the truth, in pixels of a 1920-wide frame."""
    truth = _truth(camera)
    shown = np.all((truth > 0) & (truth < 1), axis=1)
    off = (project(court_to_image, lens, COURT) - truth) * [1920, 1080]
    return np.hypot(*off[shown].T)


def _frame(camera: Camera) -> np.ndarray:
    canvas, court_to_canvas = make_court_world_canvas()
    return render_camera_frame(canvas, court_to_canvas, camera, size=(1920, 1080))[0]


def test_peaks_that_disagree_with_the_rest_are_dropped() -> None:
    peaks = court_peaks(MAIN)
    peaks[0, 0, :2] = (0.9, 0.1)
    peaks[7, 0, :2] = (0.1, 0.9)

    fit = fit_peaks(peaks, ASPECT)

    assert fit is not None and fit.confident
    assert _off_px(fit.court_to_image, Lens(0.0, ASPECT), MAIN).max() < 15


def test_a_landmarks_second_peak_is_used_when_its_first_is_wrong() -> None:
    peaks = court_peaks(MAIN)
    peaks[:3, 1] = peaks[:3, 0]
    peaks[:3, 0] = (0.5, 0.05, 0.95)

    fit = fit_peaks(peaks, ASPECT)

    assert fit is not None
    assert _off_px(fit.court_to_image, Lens(0.0, ASPECT), MAIN).max() < 15


def test_scattered_or_mirrored_peaks_give_no_sure_court() -> None:
    mirrored = court_peaks(MAIN)
    mirrored[..., 0] = 1 - mirrored[..., 0]

    scattered = fit_peaks(no_peaks(), ASPECT)
    assert scattered is None or not scattered.confident
    assert fit_peaks(mirrored, ASPECT) is None


@pytest.mark.parametrize("camera", [MAIN, panning_camera(0.0), panning_camera(1.0)])
def test_polishing_moves_a_rough_court_onto_the_tape(camera: Camera) -> None:
    rough = fit_peaks(court_peaks(camera, off_px=10.0), ASPECT)
    assert rough is not None

    polished = polish(_frame(camera), rough.court_to_image)

    assert polished is not None and polished.backed
    assert _off_px(polished.court_to_image, polished.lens, camera).max() < 1.5


def test_polishing_finds_the_lens() -> None:
    camera, k1 = panning_camera(0.5), 0.08
    rough = fit_peaks(court_peaks(camera, k1=k1), ASPECT)
    assert rough is not None

    polished = polish(lens_distort_frame(_frame(camera), k1), rough.court_to_image)

    assert polished is not None and polished.backed
    assert polished.lens.k1 == pytest.approx(k1, abs=0.02)


def _polished_through(lens: BroadcastLens) -> Polished:
    """The court polished on a frame seen through `lens`, checked to lie on the truth."""
    camera, size = panning_camera(0.5), np.array([1920, 1080])
    xs, ys = np.meshgrid(np.arange(1920), np.arange(1080))
    source = lens.undistort(np.column_stack([xs.ravel(), ys.ravel()]) / size) * size
    grid = source.reshape(1080, 1920, 2).astype(np.float32)
    frame = cv2.remap(_frame(camera), grid[..., 0], grid[..., 1], cv2.INTER_LINEAR)
    truth = lens.distort(_truth(camera))
    peaks = np.zeros((12, 1, 3))
    shown = np.all((truth > 0) & (truth < 1), axis=1)
    peaks[shown, 0] = np.column_stack([truth[shown], np.full(shown.sum(), 0.9)])
    rough = fit_peaks(peaks, ASPECT)
    assert rough is not None

    polished = polish(frame, rough.court_to_image)

    assert polished is not None and polished.backed
    found = project(polished.court_to_image, polished.lens, COURT)
    assert np.hypot(*((found - truth)[shown] * size).T).max() < 2
    return polished


def test_polishing_follows_a_lens_of_two_terms() -> None:
    _polished_through(BroadcastLens(0.18, ASPECT, k2=-0.13))


def test_the_lens_centre_moves_only_when_the_tape_insists() -> None:
    centred = _polished_through(BroadcastLens(0.1, ASPECT, k2=0.02)).lens
    off_centre = _polished_through(BroadcastLens(-0.05, ASPECT, k2=0.02, centre=(0.5, 0.0))).lens

    assert isinstance(centred, BroadcastLens) and isinstance(off_centre, BroadcastLens)
    assert centred.centre == (0.5, 0.5)
    assert off_centre.centre[1] < 0.2


def test_a_lens_undoes_itself() -> None:
    lens = BroadcastLens(0.18, ASPECT, k2=-0.13, centre=(0.52, 0.4))
    points = np.random.default_rng(0).uniform(0, 1, (50, 2))

    np.testing.assert_allclose(lens.distort(lens.undistort(points)), points, atol=1e-4)


def test_a_court_off_the_tape_is_not_backed() -> None:
    frame = _frame(MAIN)
    # The near baseline is painted over, so nothing fixes the near end of the court.
    ends = (_truth(MAIN)[[0, 2]] * [1920, 1080]).round().astype(int)
    cv2.line(frame, ends[0].tolist(), ends[1].tolist(), (180, 95, 30), 30)
    rough = fit_peaks(court_peaks(MAIN), ASPECT)
    assert rough is not None

    polished = polish(frame, rough.court_to_image)

    assert polished is None or not polished.backed
