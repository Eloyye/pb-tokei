"""Landmark detection: places a Camera View's Landmarks on one frame.

Part of Tracking (ADR 0001): Event Processing never reads this. Calibrating a Camera View means
clicking up to 12 Landmarks, and most of them sit where painted court lines cross. Detection finds
the court on one frame with no starting guess and places each Landmark it can see, for the operator
to adjust (ADR 0032):

1. **Find.** The Landmark network's peaks say where the court is, and `court_fit` refits it to its
   painted tape. A court the tape doesn't back is only expected, never placed.
2. **Orient.** The court looks the same turned 180°, and a camera never mirrors it, so the fit and
   its turn are the only candidates. Clicks on the frame decide, then an earlier Calibration of
   the view; else the Main View has the near baseline lower in the image and the Sideline View
   camera stands on the left sideline.
3. **Place.** Each Landmark is where straight lines fitted to its own two court lines' ridges near
   it cross, not where the court fit puts it, so a Calibration's leave-one-out errors still
   measure each Landmark against the others. A Landmark whose lines aren't seen near it is out of
   shot when the fit puts it outside the frame, and expected there otherwise.

Pure: pixels in, a value out.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

from pb_tokei.calibration import MIN_LANDMARKS, Lens, fit_landmarks
from pb_tokei.camera_motion import (
    _RIDGE_THRESHOLD,
    _normal_ridges,
    _normalise_h,
    _subpixel_offsets,
    _white_score,
)
from pb_tokei.court_fit import COURT, REFERENCE_WIDTH, fit_peaks, polish
from pb_tokei.court_fit import project as _project
from pb_tokei.rally_log import CameraView, ImagePoint, Landmark

if TYPE_CHECKING:
    from pb_tokei.calibration import Matrix


@dataclass(frozen=True)
class LandmarkDetection:
    """Where each of the 12 Landmarks is on one frame, as normalised image points.

    Every Landmark is in exactly one of the three. `placed` ones were found on their painted
    lines. `out_of_shot` ones lie outside the frame. `expected` ones lie inside it but their lines
    aren't seen there (a Player standing on them, say): the point is where the court fit puts
    them, for the operator to click.
    """

    placed: Mapping[Landmark, ImagePoint]
    out_of_shot: frozenset[Landmark]
    expected: Mapping[Landmark, ImagePoint]


# Placing, in pixels of a frame `REFERENCE_WIDTH` wide: each court line is sampled from
# `_PLACE_GAP_PX` to `_PLACE_REACH_PX` from the Landmark (skipping the blob where the lines cross),
# searched this far either side of where the fit puts it, and fitted to at least
# `_PLACE_MIN_SAMPLES` points within `_PLACE_INLIER_PX` of a straight line.
_PLACE_GAP_PX = 12.0
_PLACE_REACH_PX = 120.0
_PLACE_SEARCH_PX = 6.0
_PLACE_SAMPLES = 24
_PLACE_MIN_SAMPLES = 6
_PLACE_INLIER_PX = 2.0
# A Landmark the fit puts within this fraction of the frame of its edge is out of shot unless its
# lines are seen there.
_EDGE_MARGIN = 0.01

_ROTATE_180 = np.diag([-1.0, -1.0, 1.0])


def detect_landmarks(
    bgr: np.ndarray,
    *,
    view: CameraView,
    hints: Mapping[Landmark, ImagePoint],
    prior: Mapping[Landmark, ImagePoint] | None,
    peaks: np.ndarray | None,
) -> LandmarkDetection | None:
    """Finds the court on a BGR frame and places every Landmark in shot, or None if no court.

    `peaks` are the Landmark network's for this frame (`landmark_model.landmark_peaks`), or None
    without its weights: then only hints can find the court.

    `hints` are Landmarks the operator clicked on this frame: four or more say where the court is
    before the network does, and any decide which way round it is. `prior` are Landmarks of an
    earlier Calibration of the same Camera View, which decide it when there are no hints.
    """
    height, width = bgr.shape[:2]
    lens = Lens(0.0, width / height)
    hinted = fit_landmarks(hints) if len(hints) >= MIN_LANDMARKS else None
    seen = None if peaks is None else fit_peaks(peaks, width / height)
    courts = [] if hinted is None else [hinted.court_to_image]
    if seen is not None:
        courts.append(seen.court_to_image)
    for court in courts:
        polished = polish(bgr, court)
        if polished is not None and polished.backed:
            court, lens = polished.court_to_image, polished.lens
            court = _orient(court, lens, view=view, hints=hints, prior=prior)
            return _place(_white_score(bgr), court, lens)
    if hinted is None and (seen is None or not seen.confident):
        return None
    return _expect(_orient(courts[0], lens, view=view, hints=hints, prior=prior), lens)


def _expect(court_to_image: Matrix, lens: Lens) -> LandmarkDetection:
    """Every Landmark expected where a court without lines to back it puts it, or out of shot."""
    points = _project(court_to_image, lens, COURT)
    inside = np.all((points >= _EDGE_MARGIN) & (points <= 1 - _EDGE_MARGIN), axis=1)
    return LandmarkDetection(
        placed={},
        out_of_shot=frozenset(lm for lm, shown in zip(Landmark, inside, strict=True) if not shown),
        expected={
            lm: ImagePoint(float(p[0]), float(p[1]))
            for lm, p, shown in zip(Landmark, points, inside, strict=True)
            if shown
        },
    )


def _flank(width: int) -> int:
    """How far either side of a painted line its ridge is looked for, in a frame `width` px wide."""
    return max(3, round(10 * width / REFERENCE_WIDTH))


# --- Orient ---------------------------------------------------------------------------------


def _orient(
    court_to_image: Matrix,
    lens: Lens,
    *,
    view: CameraView,
    hints: Mapping[Landmark, ImagePoint],
    prior: Mapping[Landmark, ImagePoint] | None,
) -> Matrix:
    """The court fit, or its 180° turn, whichever way round the Landmarks' names say.

    Hints decide first, then the prior: the way round that puts their Landmarks nearer where they
    were clicked. Without either, the Main View camera is behind the near baseline, so it is lower
    in the image, and the Sideline View camera is beside the left sideline, so that is lower.
    """
    turned = _normalise_h(court_to_image @ _ROTATE_180)
    for points in (hints, prior or {}):
        if points:
            keep = _distance(court_to_image, lens, points) <= _distance(turned, lens, points)
            return court_to_image if keep else turned
    if view is CameraView.MAIN:
        near_and_far = np.array([[0.0, -22.0], [0.0, 22.0]])  # the baselines
    else:
        near_and_far = np.array([[-10.0, 0.0], [10.0, 0.0]])  # the sidelines
    near_y, far_y = _project(court_to_image, lens, near_and_far)[:, 1]
    return court_to_image if near_y > far_y else turned


def _distance(court_to_image: Matrix, lens: Lens, points: Mapping[Landmark, ImagePoint]) -> float:
    """Total distance from each Landmark's point to where the fit puts it."""
    court = np.array([[lm.court_point.x, lm.court_point.y] for lm in points])
    seen = np.array([[p.x, p.y] for p in points.values()])
    return float(np.nansum(np.hypot(*(_project(court_to_image, lens, court) - seen).T)))


# --- Place ----------------------------------------------------------------------------------


def _place(score: np.ndarray, court_to_image: Matrix, lens: Lens) -> LandmarkDetection:
    """Sorts the 12 Landmarks into placed, out of shot and expected on the full-size `score`."""
    height, width = score.shape
    size = np.array([width, height], dtype=np.float64)
    placed: dict[Landmark, ImagePoint] = {}
    expected: dict[Landmark, ImagePoint] = {}
    out_of_shot: set[Landmark] = set()
    for landmark in Landmark:
        court = landmark.court_point
        at = _project(court_to_image, lens, np.array([[court.x, court.y]]))[0]
        inside = bool(np.all(np.isfinite(at)) and np.all((at >= 0) & (at <= 1)))
        point = _crossing(score, court_to_image, lens, landmark, at * size) if inside else None
        if point is not None and np.all((point >= 0) & (point <= size)):
            placed[landmark] = ImagePoint(float(point[0] / width), float(point[1] / height))
        elif inside and np.all((at >= _EDGE_MARGIN) & (at <= 1 - _EDGE_MARGIN)):
            expected[landmark] = ImagePoint(float(at[0]), float(at[1]))
        else:
            out_of_shot.add(landmark)
    return LandmarkDetection(placed, frozenset(out_of_shot), expected)


def _crossing(
    score: np.ndarray,
    court_to_image: Matrix,
    lens: Lens,
    landmark: Landmark,
    predicted: np.ndarray,
) -> np.ndarray | None:
    """Where straight fits of a Landmark's two court lines near it cross, in frame pixels.

    None when either line has too little ridge near the Landmark, or the crossing is further from
    where the court fit puts it than the search reaches.
    """
    px = score.shape[1] / REFERENCE_WIDTH
    lines = []
    for direction in ((1.0, 0.0), (0.0, 1.0)):
        line = _local_line(score, court_to_image, lens, landmark, direction)
        if line is None:
            return None
        lines.append(line)
    x = np.cross(lines[0], lines[1])
    if abs(float(x[2])) < 1e-9:
        return None
    point = x[:2] / x[2]
    if float(np.hypot(*(point - predicted))) > 2 * _PLACE_SEARCH_PX * px:
        return None
    return point


def _painted(x: np.ndarray, y: np.ndarray, direction: tuple[float, float]) -> np.ndarray:
    """Whether court points are on paint, on a line across (direction `(1, 0)`) or along it."""
    if direction == (1.0, 0.0):
        return np.abs(x) <= 10.0
    on_sideline = np.isclose(np.abs(x), 10.0)
    return (np.abs(y) <= 22.0) & (on_sideline | (np.abs(y) >= 7.0))


def _local_line(
    score: np.ndarray,
    court_to_image: Matrix,
    lens: Lens,
    landmark: Landmark,
    direction: tuple[float, float],
) -> np.ndarray | None:
    """A straight line `(a, b, c)` in frame pixels fitted to one court line's ridge by a Landmark.

    The court line through the Landmark in `direction` is sampled where it is painted, between
    `_PLACE_GAP_PX` and `_PLACE_REACH_PX` from the Landmark, and the strongest ridge near each
    sample is found along the line's normal there (the lens bends the line, so normals come from
    the local tangent). None when fewer than `_PLACE_MIN_SAMPLES` ridge points fit one line.
    """
    height, width = score.shape
    size = np.array([width, height], dtype=np.float64)
    px = width / REFERENCE_WIDTH
    flank = _flank(width)
    court = landmark.court_point
    reach = np.arange(-8.0, 8.0001, 0.05)
    xs = court.x + reach * direction[0]
    ys = court.y + reach * direction[1]
    pts = _project(court_to_image, lens, np.column_stack([xs, ys])) * size
    centre = _project(court_to_image, lens, np.array([[court.x, court.y]]))[0] * size
    dist = np.hypot(*(pts - centre).T)
    near = _painted(xs, ys, direction) & np.all(np.isfinite(pts), axis=1)
    near &= (dist >= _PLACE_GAP_PX * px) & (dist <= _PLACE_REACH_PX * px)
    idx = np.flatnonzero(near)
    if len(idx) < _PLACE_MIN_SAMPLES:
        return None
    idx = idx[np.linspace(0, len(idx) - 1, min(_PLACE_SAMPLES, len(idx))).astype(np.intp)]
    ahead = np.column_stack([xs[idx] + 0.05 * direction[0], ys[idx] + 0.05 * direction[1]])
    tangent = _project(court_to_image, lens, ahead) * size - pts[idx]
    tangent /= np.maximum(np.hypot(*tangent.T), 1e-12)[:, None]
    nx, ny = -tangent[:, 1], tangent[:, 0]
    u0, v0 = pts[idx, 0], pts[idx, 1]
    radius = max(2, math.ceil(_PLACE_SEARCH_PX * px))
    ridge = _normal_ridges(score, u0, v0, nx, ny, search_radius=radius, flank=flank)
    best = np.argmax(ridge, axis=1)
    rows = np.arange(len(idx))
    ok = (ridge[rows, best] >= _RIDGE_THRESHOLD) & (best > 0) & (best < ridge.shape[1] - 1)
    if np.count_nonzero(ok) < _PLACE_MIN_SAMPLES:
        return None
    s = (best[ok] - radius) + _subpixel_offsets(ridge, rows[ok], best[ok])
    found = np.column_stack([u0[ok] + s * nx[ok], v0[ok] + s * ny[ok]])
    keep = np.ones(len(found), dtype=bool)
    line = np.zeros(3)
    for _ in range(3):  # fit, drop points off the line, refit
        if np.count_nonzero(keep) < _PLACE_MIN_SAMPLES:
            return None
        q = found[keep]
        mid = q.mean(axis=0)
        _, _, vt = np.linalg.svd(q - mid)
        line = np.array([vt[1, 0], vt[1, 1], -float(vt[1] @ mid)])
        keep = np.abs(found @ line[:2] + line[2]) <= _PLACE_INLIER_PX * px
    return line
